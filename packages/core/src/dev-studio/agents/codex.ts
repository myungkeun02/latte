/**
 * Codex kept alive through the official `codex app-server` (JSON-RPC 2.0 over stdio, experimental in CLI 0.172):
 *   initialize → initialized → thread/start | thread/resume → turn/start per owner message.
 * Text streams as `item/agentMessage/delta`, tools as `item/started|completed`, the turn ends with `turn/completed`.
 * Commands run in the workspace-write sandbox (read-only for discussion turns) with `approvalPolicy: on-request`:
 * anything that needs more (network, outside the repo…) comes back as `item/*\/requestApproval` and goes to the owner.
 * Stop is `turn/interrupt`; the thread stays loaded for the next message.
 */
import { codexEffort, resolveCodexBin } from '../invocation.js';
import { normalizeTool, patchDiff } from '../parsers.js';
import type { RunEvent } from '../stream-parse.js';
import type { DevRateLimitReading, DevRateLimitWindow, DevTool, DevTurnUsage } from '../types.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type PermissionDecision, type SelfTurnOpener, type SelfTurnSink } from './types.js';
import type { McpServerSpec } from './subsession-broker.js';
import { RpcError, RpcPeer, spawnWire, type WireFactory } from './wire.js';

const MAX_IO = 2000;
const CODEX_INIT_TIMEOUT_MS = 30_000;
/** Negative cooldown after a live `codex app-server` initialize timeout so subsequent turns fall back to one-shot immediately. */
export const CODEX_INIT_COOLDOWN_MS = 5 * 60_000;

const codexInitCooldownUntil = new Map<string, number>();

function codexCooldownKey(bin: string, env?: Record<string, string | undefined>): string {
  const pick = (k: 'CODEX_HOME' | 'HOME') => (env && Object.prototype.hasOwnProperty.call(env, k) ? (env[k] ?? '') : (process.env[k] ?? ''));
  return `${bin}\0${pick('CODEX_HOME')}\0${pick('HOME')}`;
}

/** Clears all live Codex initialize-timeout cooldowns (used by tests). */
export function resetCodexInitCooldown(): void {
  codexInitCooldownUntil.clear();
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const ITEM_TOOL: Record<string, string> = { commandExecution: 'command_execution', fileChange: 'file_change', mcpToolCall: 'mcp_tool_call', webSearch: 'web_search' };

/** Parses Codex `account/rateLimits/updated` notification or `account/rateLimits/read` response into DevRateLimitReading. */
export function parseCodexRateLimitNotification(p: Record<string, unknown>, at = new Date().toISOString()): DevRateLimitReading | null {
  const rl = rec(p.rateLimits ?? p.rate_limits ?? p);
  const parseWin = (raw: unknown): { win: DevRateLimitWindow; durationMins?: number } | undefined => {
    const r = rec(raw);
    const pct = num(r.usedPercent) ?? num(r.used_percent);
    if (pct === undefined) return undefined;
    const resets = num(r.resetsAt) ?? num(r.resets_at);
    const durationMins = num(r.windowDurationMins) ?? num(r.window_minutes);
    return {
      win: {
        utilization: Math.max(0, Math.min(1, pct / 100)),
        ...(resets !== undefined && resets > 0 ? { resetsAt: resets > 1e12 ? Math.floor(resets / 1000) : resets } : {}),
      },
      ...(durationMins !== undefined && durationMins > 0 ? { durationMins } : {}),
    };
  };
  const primary = parseWin(rl.primary);
  const secondary = parseWin(rl.secondary);
  if (!primary && !secondary) return null;
  let fiveHour: DevRateLimitWindow | undefined;
  let sevenDay: DevRateLimitWindow | undefined;
  if (primary && secondary) {
    // When both windows carry durations, put the shorter window (e.g. 300m = 5h) in fiveHour and longer (10080m = 7d) in sevenDay.
    if (primary.durationMins !== undefined && secondary.durationMins !== undefined && primary.durationMins > secondary.durationMins) {
      fiveHour = secondary.win;
      sevenDay = primary.win;
    } else {
      fiveHour = primary.win;
      sevenDay = secondary.win;
    }
  } else if (primary) {
    // Free/monthly-only plans report a single long window (e.g. 43200m = 30d) in primary; map > 24h windows to sevenDay.
    if (primary.durationMins !== undefined && primary.durationMins > 1440) sevenDay = primary.win;
    else fiveHour = primary.win;
  } else if (secondary) {
    sevenDay = secondary.win;
  }
  const maxUtil = Math.max(fiveHour?.utilization ?? 0, sevenDay?.utilization ?? 0);
  const disallowed = p.ordinaryUsageAllowed === false
    || p.ordinary_usage_allowed === false
    || rl.ordinaryUsageAllowed === false
    || rl.ordinary_usage_allowed === false;
  const status = disallowed || maxUtil >= 1 ? 'rejected' : maxUtil >= 0.85 ? 'allowed_warning' : 'allowed';
  return {
    vendor: 'codex',
    account: 'codex-cli',
    status,
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    raw: rl,
    at,
  };
}

/** One codex turn's notifications → normalized run events (pure; unit-tested). */
export class CodexTurnMapper {
  private text = '';
  private deltaItems = new Set<string>();
  private tools = new Map<string, DevTool>();
  private baseTotal?: { in: number; out: number; cr: number; re: number };
  private stepSum = { in: 0, out: 0, cr: 0, re: 0 };
  usage: DevTurnUsage = {};

  get answer(): string { return this.text; }

  private delta(t: string): RunEvent[] {
    if (!t) return [];
    this.text += t;
    return [{ kind: 'delta', text: t }];
  }
  private paragraph(): RunEvent[] {
    return this.text && !this.text.endsWith('\n\n') ? this.delta('\n\n') : [];
  }

  map(method: string, p: Record<string, unknown>): RunEvent[] {
    if (method === 'item/agentMessage/delta') {
      const id = str(p.itemId);
      const first = !this.deltaItems.has(id);
      this.deltaItems.add(id);
      return [...(first ? this.paragraph() : []), ...this.delta(str(p.delta))];
    }
    if (method === 'thread/tokenUsage/updated') {
      const tu = rec(p.tokenUsage);
      const last = rec(tu.last);
      const total = rec(tu.total);
      const lastIn = num(last.inputTokens);
      const lastOut = num(last.outputTokens);
      const lastCr = num(last.cachedInputTokens) ?? num(last.cacheReadInputTokens);
      const lastRe = num(last.reasoningOutputTokens);
      const ctxWin = num(tu.modelContextWindow);
      const totIn = num(total.inputTokens);
      const totOut = num(total.outputTokens);
      const totCr = num(total.cachedInputTokens) ?? num(total.cacheReadInputTokens) ?? 0;
      const totRe = num(total.reasoningOutputTokens) ?? 0;
      // Accumulate multi-step turn totals: prefer total deltas when cumulative totals are reported, else sum `last` steps.
      let turnIn = lastIn;
      let turnOut = lastOut;
      let turnCr = lastCr;
      let turnRe = lastRe;
      if (totIn !== undefined || totOut !== undefined) {
        if (!this.baseTotal) {
          this.baseTotal = {
            in: Math.max(0, (totIn ?? 0) - (lastIn ?? 0)),
            out: Math.max(0, (totOut ?? 0) - (lastOut ?? 0)),
            cr: Math.max(0, totCr - (lastCr ?? 0)),
            re: Math.max(0, totRe - (lastRe ?? 0)),
          };
        }
        turnIn = Math.max(0, (totIn ?? 0) - this.baseTotal.in);
        turnOut = Math.max(0, (totOut ?? 0) - this.baseTotal.out);
        const dCr = Math.max(0, totCr - this.baseTotal.cr);
        const dRe = Math.max(0, totRe - this.baseTotal.re);
        turnCr = dCr > 0 ? dCr : lastCr;
        turnRe = dRe > 0 ? dRe : lastRe;
      } else {
        this.stepSum.in += lastIn ?? 0;
        this.stepSum.out += lastOut ?? 0;
        this.stepSum.cr += lastCr ?? 0;
        this.stepSum.re += lastRe ?? 0;
        if (lastIn !== undefined || this.stepSum.in > 0) turnIn = this.stepSum.in;
        if (lastOut !== undefined || this.stepSum.out > 0) turnOut = this.stepSum.out;
        if (this.stepSum.cr > 0) turnCr = this.stepSum.cr;
        if (this.stepSum.re > 0) turnRe = this.stepSum.re;
      }
      const ctxTokens = (lastIn ?? 0) + (lastOut ?? 0);
      this.usage = {
        ...(turnIn !== undefined ? { inputTokens: turnIn } : {}),
        ...(turnOut !== undefined ? { outputTokens: turnOut } : {}),
        ...(turnCr !== undefined && turnCr > 0 ? { cacheReadTokens: turnCr } : {}),
        ...(turnRe !== undefined && turnRe > 0 ? { reasoningTokens: turnRe } : {}),
        ...(ctxTokens > 0 ? { contextTokens: ctxTokens } : {}),
        ...(ctxWin !== undefined && ctxWin > 0 ? { contextWindow: ctxWin } : {}),
      };
      return [];
    }
    if (method === 'error') return rec(p).willRetry === true ? [] : [{ kind: 'error', message: str(rec(p.error).message) || 'Codex 오류' }];
    if (method !== 'item/started' && method !== 'item/completed') return [];
    const item = rec(p.item);
    const id = str(item.id);
    const type = str(item.type);
    const done = method === 'item/completed';
    if (type === 'agentMessage') {
      // a message that never streamed (older servers): take its full text when it completes
      return done && !this.deltaItems.has(id) ? [...this.paragraph(), ...this.delta(str(item.text))] : [];
    }
    const raw = ITEM_TOOL[type];
    if (!raw || !id) return [];
    const n = normalizeTool('codex', id, raw, item);
    // `/bin/zsh -lc 'npm test'` → npm test
    const unq = /^'([\s\S]*)'$/.exec(n.summary);
    if (unq) { n.summary = unq[1]!; if (n.input === `'${unq[1]}'`) n.input = unq[1]; }
    const status = str(item.status);
    const failed = status === 'failed' || status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
    const output = type === 'commandExecution' ? str(item.aggregatedOutput)
      : type === 'fileChange' && Array.isArray(item.changes) ? (item.changes as unknown[]).map((c) => str(rec(c).diff)).join('\n')
        : type === 'mcpToolCall' ? JSON.stringify(item.result ?? '') : '';
    const diff = n.diff || (type === 'fileChange' && Array.isArray(item.changes)
      ? patchDiff((item.changes as unknown[]).map((c) => `+++ b/${str(rec(c).path)}\n${str(rec(c).diff)}`).join('\n')) : '');
    const tool: DevTool = {
      textAt: this.text.length,
      ...(this.tools.get(id) ?? {}), id, name: n.name, summary: n.summary, ...(n.input ? { input: n.input } : {}), ...(diff ? { diff } : {}),
      ...(output && output !== '""' ? { output: clipText(output, MAX_IO) } : {}),
      status: done ? (failed ? 'error' : 'done') : 'running',
    };
    this.tools.set(id, tool);
    return [{ kind: 'tool', tool: { ...tool } }];
  }
}

export class CodexConnection implements AgentConnection {
  readonly vendor = 'codex' as const;
  private peer?: RpcPeer;
  private _ref: string | undefined;
  private _alive = false;
  private turn?: { input: AgentTurnInput; mapper: CodexTurnMapper; turnId?: string; cancelled: boolean; resolve: (r: AgentTurnResult) => void };
  /** A turn the app-server started without our `turn/start` (shown as an agent-started turn), until its `turn/completed`. */
  private self?: { sink?: SelfTurnSink; mapper: CodexTurnMapper; turnId: string; cancelled: boolean };
  onSelfTurn?: SelfTurnOpener;
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(
    readonly spec: AgentSpec,
    private readonly factory: WireFactory = spawnWire,
    private readonly opts?: { initTimeoutMs?: number; cooldownMs?: number; now?: () => number },
  ) {}

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn || !!this.self; }

  async start(): Promise<void> {
    const nowFn = this.opts?.now ?? Date.now;
    const now = nowFn();
    const bin = resolveCodexBin();
    const cooldownKey = codexCooldownKey(bin, this.spec.env);
    const cooldownUntil = codexInitCooldownUntil.get(cooldownKey) ?? 0;
    if (now < cooldownUntil) {
      const remainSec = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
      throw Object.assign(new Error(`Codex를 시작하지 못했어요: initialize cooldown active (${remainSec}s left)`), { code: 'codex_cooldown' });
    }
    if (cooldownUntil > 0) codexInitCooldownUntil.delete(cooldownKey);
    const wire = this.factory(bin, ['app-server'], this.spec.cwd, this.spec.env);
    const peer = new RpcPeer(wire);
    this.peer = peer;
    this._alive = true;
    let stderrTail = '';
    wire.onExit((code, stderr) => {
      this._alive = false;
      stderrTail = stderr;
      const t = this.turn;
      if (t) {
        this.turn = undefined;
        t.resolve({ ok: false, ...(t.cancelled ? { cancelled: true } : {}), error: clipText(stderr.trim() || `Codex 프로세스가 끝났어요(코드 ${code ?? '?'}).`, 1200) });
      }
      this.endSelf({ ok: false, ...(this.self?.cancelled ? { cancelled: true } : {}), error: clipText(stderr.trim() || `Codex 프로세스가 끝났어요(코드 ${code ?? '?'}).`, 1200) });
    });
    peer.onNotification((method, params) => this.note(method, params));
    peer.onRequest = (method, params) => this.request(method, params);
    let initializing = true;
    try {
      await peer.call('initialize', { clientInfo: { name: 'ax-devstudio', title: 'AX Dev Studio', version: '1' }, capabilities: null }, this.opts?.initTimeoutMs ?? CODEX_INIT_TIMEOUT_MS);
      initializing = false;
      codexInitCooldownUntil.delete(cooldownKey);
      peer.notify('initialized');
      const common = {
        cwd: this.spec.cwd,
        sandbox: this.spec.readOnly ? 'read-only' : this.spec.bypass ? 'danger-full-access' : 'workspace-write',
        approvalPolicy: this.spec.bypass && !this.spec.readOnly ? 'never' : 'on-request',
        ...(this.spec.model.model ? { model: this.spec.model.model } : {}),
        ...(this.spec.mcp && !this.spec.readOnly ? { config: codexMcpConfig(this.spec.mcp) } : {}),
      };
      const res = rec(this.spec.resumeId
        ? await peer.call('thread/resume', { threadId: this.spec.resumeId, ...common, excludeTurns: true }, 60_000)
        : await peer.call('thread/start', common, 60_000));
      this._ref = str(rec(res.thread).id) || this.spec.resumeId;
      if (!this._ref) throw new Error('Codex가 대화를 열지 못했어요.');
    } catch (e) {
      const msg = (e as Error).message;
      if (initializing && /initialize timed out/i.test(msg)) {
        codexInitCooldownUntil.set(cooldownKey, nowFn() + (this.opts?.cooldownMs ?? CODEX_INIT_COOLDOWN_MS));
      }
      const detail = (stderrTail || wire.stderr?.() || '').trim();
      this.close();
      throw new Error(`Codex를 시작하지 못했어요: ${msg}${detail ? ` · ${detail.slice(0, 300)}` : ''}`);
    }
  }

  prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    const peer = this.peer;
    if (!this._alive || !peer || !this._ref) return Promise.resolve({ ok: false, error: 'Codex 프로세스가 없어요.' });
    if (this.turn) return Promise.resolve({ ok: false, error: '이미 실행 중이에요.' });
    this.lastUsed = Date.now();
    return new Promise((resolve) => {
      const t: NonNullable<CodexConnection['turn']> = { input, mapper: new CodexTurnMapper(), cancelled: false, resolve };
      this.turn = t;
      // images go as localImage inputs (codex reads them itself), not as paths in the text
      const items: unknown[] = [{ type: 'text', text: input.text, text_elements: [] }, ...input.images.map((p) => ({ type: 'localImage', path: p }))];
      peer.call<Record<string, unknown>>('turn/start', { threadId: this._ref, input: items, ...(this.spec.effort ? { effort: codexEffort(this.spec.effort) } : {}) }, 60_000).then(
        (r) => {
          t.turnId = str(rec(r.turn).id);
          if (t.cancelled && t.turnId) this.interrupt(t.turnId);
        },
        (e: Error) => {
          if (this.turn !== t) return;
          this.turn = undefined;
          resolve({ ok: false, error: `Codex가 턴을 시작하지 못했어요: ${e.message}` });
        },
      );
    });
  }

  cancel(): void {
    const s = this.self;
    if (s) { s.cancelled = true; this.interrupt(s.turnId); }
    const t = this.turn;
    if (!t) return;
    t.cancelled = true;
    if (t.turnId) this.interrupt(t.turnId);
  }

  private interrupt(turnId: string): void {
    this.peer?.call('turn/interrupt', { threadId: this._ref, turnId }, 15_000).catch(() => undefined);
  }

  close(): void {
    this._alive = false;
    const t = this.turn;
    if (t) {
      this.turn = undefined;
      t.resolve({ ok: false, cancelled: true, error: 'Codex 연결이 닫혔어요.' });
    }
    if (this.self) {
      this.endSelf({ ok: false, cancelled: true, error: 'Codex 연결이 닫혔어요.' });
    }
    this.peer?.wire.close();
  }

  private note(method: string, p: Record<string, unknown>): void {
    if (method === 'account/rateLimits/updated') {
      const reading = parseCodexRateLimitNotification(p);
      if (reading) {
        try { this.onRateLimit?.(reading); } catch { /* listener never breaks stream */ }
      }
      return;
    }
    if (p.threadId !== undefined && p.threadId !== this._ref) return;
    const t = this.turn;
    const self = this.self;
    const endId = method === 'turn/completed' ? str(rec(p.turn).id) : '';
    // the server's own turn takes the stream until its own end (an owner turn's end still goes to the owner turn)
    if (self && !(endId && endId !== self.turnId)) { this.selfNote(self, method, p); return; }
    if (!t) { if (!self) this.openSelf(method, p); return; }
    if (method === 'turn/completed') {
      const turn = rec(p.turn);
      if (t.turnId && str(turn.id) && str(turn.id) !== t.turnId) return;
      this.turn = undefined;
      this.lastUsed = Date.now();
      const status = str(turn.status);
      const usage = t.mapper.usage;
      if (Object.keys(usage).length) t.input.onEvent({ kind: 'result', usage });
      if (status === 'completed') t.resolve({ ok: true });
      else if (status === 'interrupted' || t.cancelled) t.resolve({ ok: false, cancelled: true });
      else t.resolve({ ok: false, error: str(rec(turn.error).message) || 'Codex 실행 실패' });
      return;
    }
    for (const ev of t.mapper.map(method, p)) t.input.onEvent(ev);
  }

  /** A `turn/started` while no owner turn runs: a turn the server started itself (shown as an agent-started turn). */
  private openSelf(method: string, p: Record<string, unknown>): void {
    const id = str(rec(p.turn).id);
    if (method !== 'turn/started' || !id) return;
    let sink: SelfTurnSink | undefined;
    try { sink = this.onSelfTurn?.(); } catch { sink = undefined; }
    this.self = { mapper: new CodexTurnMapper(), turnId: id, cancelled: false, ...(sink ? { sink } : {}) };
    this.lastUsed = Date.now();
  }

  private selfNote(s: NonNullable<CodexConnection['self']>, method: string, p: Record<string, unknown>): void {
    this.lastUsed = Date.now();
    if (method === 'turn/completed') {
      const turn = rec(p.turn);
      const status = str(turn.status);
      const usage = s.mapper.usage;
      if (Object.keys(usage).length) s.sink?.onEvent({ kind: 'result', usage });
      if (status === 'completed') this.endSelf({ ok: true });
      else if (status === 'interrupted' || s.cancelled) this.endSelf({ ok: false, cancelled: true });
      else this.endSelf({ ok: false, error: str(rec(turn.error).message) || 'Codex 실행 실패' });
      return;
    }
    if (s.sink) for (const ev of s.mapper.map(method, p)) s.sink.onEvent(ev);
  }

  private endSelf(r: AgentTurnResult): void {
    const s = this.self;
    if (!s) return;
    this.self = undefined;
    this.lastUsed = Date.now();
    try { s.sink?.end(r); } catch { /* the runner logs its own failures */ }
  }

  private async request(method: string, p: Record<string, unknown>): Promise<unknown> {
    const t = this.turn;
    const asker = t ? t.input.askPermission : this.self?.sink?.askPermission;
    const ask = async (a: PermissionAsk): Promise<PermissionDecision> => (this.spec.readOnly || !asker ? 'deny' : asker(a).catch(() => 'deny' as const));
    if (method === 'item/commandExecution/requestApproval') {
      const cmd = unwrapShellCommand(str(p.command));
      const d = await ask({ id: str(p.approvalId) || str(p.itemId), tool: 'Bash', title: cmd || '명령 실행', detail: clipText([cmd, p.cwd ? `위치: ${str(p.cwd)}` : '', p.reason ? `이유: ${str(p.reason)}` : ''].filter(Boolean).join('\n'), 1500), kind: 'execute', canRewriteCommand: false, ...(cmd ? { command: cmd } : {}), ...(str(p.cwd) ? { cwd: str(p.cwd) } : {}) });
      return { decision: d === 'allow' ? 'accept' : d === 'allow_session' ? 'acceptForSession' : 'decline' };
    }
    if (method === 'item/fileChange/requestApproval') {
      const d = await ask({ id: str(p.itemId), tool: 'Edit', title: str(p.grantRoot) ? `${str(p.grantRoot)} 쓰기` : '파일 변경', detail: clipText(str(p.reason), 1500), kind: 'edit' });
      return { decision: d === 'allow' ? 'accept' : d === 'allow_session' ? 'acceptForSession' : 'decline' };
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      // v1 requests (older servers)
      const cmd = Array.isArray(p.command) ? shellJoin((p.command as unknown[]).map(String)) : str(p.command);
      const exec = method === 'execCommandApproval';
      const d = await ask({ id: str(p.callId) || method, tool: exec ? 'Bash' : 'Edit', title: cmd || '파일 변경', detail: clipText(str(p.reason), 1500), kind: exec ? 'execute' : 'edit', ...(exec ? { canRewriteCommand: false } : {}), ...(exec && cmd ? { command: cmd } : {}), ...(str(p.cwd) ? { cwd: str(p.cwd) } : {}) });
      return { decision: d === 'allow' ? 'approved' : d === 'allow_session' ? 'approved_for_session' : 'denied' };
    }
    // our own tool asks the owner with its own card; any other MCP server's question is declined
    if (method === 'mcpServer/elicitation/request') return { action: this.spec.mcp && str(p.serverName) === this.spec.mcp.name ? 'accept' : 'decline' };
    // user-input questions, permission profiles, dynamic tools, auth refresh: not offered by this client
    throw new RpcError(-32601, `${method} is not supported by this client`);
  }
}

/** Unwraps `/bin/zsh -lc '...'` including POSIX `'\''` escapes without breaking quoted substrings inside. */
function unwrapShellCommand(raw: string): string {
  const stripped = raw.replace(/^\/bin\/(?:zsh|bash|sh) -l?c /, '');
  const m = /^'([\s\S]*)'$/.exec(stripped);
  if (!m) return stripped;
  const inner = m[1]!;
  // only unwrap when every internal single quote is POSIX-escaped (`'\''`), so `'a' 'b'` is left intact
  if (/^(?:[^']|'\\'')*$/.test(inner)) return inner.replace(/'\\''/g, "'");
  return stripped;
}

/** Joins an argv array into a single shell command string without dropping spaces/operators inside an argument. */
function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
}

/**
 * `config` overrides for thread/start and thread/resume: our stdio MCP server, with a tool timeout long enough for
 * the owner to answer the card (codex's default is 60 s).
 */
export function codexMcpConfig(m: McpServerSpec): Record<string, unknown> {
  return { mcp_servers: { [m.name]: { command: m.command, args: m.args, env: m.env, tool_timeout_sec: 900 } } };
}
