/**
 * Persistent Codex connection via `codex app-server` (JSON-RPC 2.0 over stdio).
 */
import { rec, str } from '../internal/json-store.js';
import { codexEffort, resolveCodexBin } from '../invocation.js';
import { normalizeTool, patchDiff } from '../parsers.js';
import type { RunEvent } from '../stream-parse.js';
import type { DevRateLimitReading, DevRateLimitWindow, DevTool, DevTurnUsage } from '../types.js';
import type { McpServerSpec } from './subsession-broker.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type PermissionDecision, type SelfTurnOpener, type SelfTurnSink } from './types.js';
import { RpcError, RpcPeer, spawnWire, type WireFactory } from './wire.js';

const MAX_IO = 2000, CODEX_INIT_TIMEOUT_MS = 30_000;
export const CODEX_INIT_COOLDOWN_MS = 5 * 60_000;
const codexInitCooldownUntil = new Map<string, number>();
const ITEM_TOOL: Record<string, string> = { commandExecution: 'command_execution', fileChange: 'file_change', mcpToolCall: 'mcp_tool_call', webSearch: 'web_search' };
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const codexCooldownKey = (bin: string, env?: Record<string, string | undefined>): string => {
  const pick = (k: 'CODEX_HOME' | 'HOME') => (env && Object.prototype.hasOwnProperty.call(env, k) ? (env[k] ?? '') : (process.env[k] ?? ''));
  return `${bin}\0${pick('CODEX_HOME')}\0${pick('HOME')}`;
};

export function resetCodexInitCooldown(): void { codexInitCooldownUntil.clear(); }

export function parseCodexRateLimitNotification(p: Record<string, unknown>, at = new Date().toISOString()): DevRateLimitReading | null {
  const rl = rec(p.rateLimits ?? p.rate_limits ?? p);
  const parseWin = (raw: unknown): { win: DevRateLimitWindow; durationMins?: number } | undefined => {
    const r = rec(raw), pct = num(r.usedPercent) ?? num(r.used_percent);
    if (pct === undefined) return undefined;
    const resets = num(r.resetsAt) ?? num(r.resets_at), durationMins = num(r.windowDurationMins) ?? num(r.window_minutes);
    return {
      win: { utilization: Math.max(0, Math.min(1, pct / 100)), ...(resets !== undefined && resets > 0 ? { resetsAt: resets > 1e12 ? Math.floor(resets / 1000) : resets } : {}) },
      ...(durationMins !== undefined && durationMins > 0 ? { durationMins } : {}),
    };
  };
  const [primary, secondary] = [parseWin(rl.primary), parseWin(rl.secondary)];
  if (!primary && !secondary) return null;
  let fiveHour: DevRateLimitWindow | undefined, sevenDay: DevRateLimitWindow | undefined;
  if (primary && secondary) {
    [fiveHour, sevenDay] = primary.durationMins !== undefined && secondary.durationMins !== undefined && primary.durationMins > secondary.durationMins ? [secondary.win, primary.win] : [primary.win, secondary.win];
  } else if (primary) { if (primary.durationMins !== undefined && primary.durationMins > 1440) sevenDay = primary.win; else fiveHour = primary.win; }
  else if (secondary) sevenDay = secondary.win;
  const maxUtil = Math.max(fiveHour?.utilization ?? 0, sevenDay?.utilization ?? 0);
  const disallowed = p.ordinaryUsageAllowed === false || p.ordinary_usage_allowed === false || rl.ordinaryUsageAllowed === false || rl.ordinary_usage_allowed === false;
  const status = disallowed || maxUtil >= 1 ? 'rejected' : maxUtil >= 0.85 ? 'allowed_warning' : 'allowed';
  return { vendor: 'codex', account: 'codex-cli', status, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), raw: rl, at };
}

export class CodexTurnMapper {
  private text = '';
  private deltaItems = new Set<string>();
  private tools = new Map<string, DevTool>();
  private baseTotal?: { in: number; out: number; cr: number; re: number };
  private stepSum = { in: 0, out: 0, cr: 0, re: 0 };
  usage: DevTurnUsage = {};
  get answer(): string { return this.text; }
  private delta(t: string): RunEvent[] { if (!t) return []; this.text += t; return [{ kind: 'delta', text: t }]; }
  private paragraph(): RunEvent[] { return this.text && !this.text.endsWith('\n\n') ? this.delta('\n\n') : []; }

  map(method: string, p: Record<string, unknown>): RunEvent[] {
    if (method === 'item/agentMessage/delta') {
      const id = str(p.itemId), first = !this.deltaItems.has(id); this.deltaItems.add(id);
      return [...(first ? this.paragraph() : []), ...this.delta(str(p.delta))];
    }
    if (method === 'thread/tokenUsage/updated') {
      const tu = rec(p.tokenUsage), [last, total, ctxWin] = [rec(tu.last), rec(tu.total), num(tu.modelContextWindow)];
      const [lIn, lOut, lCr, lRe] = [num(last.inputTokens), num(last.outputTokens), num(last.cachedInputTokens) ?? num(last.cacheReadInputTokens), num(last.reasoningOutputTokens)];
      const [tIn, tOut, tCr, tRe] = [num(total.inputTokens), num(total.outputTokens), num(total.cachedInputTokens) ?? num(total.cacheReadInputTokens) ?? 0, num(total.reasoningOutputTokens) ?? 0];
      let [turnIn, turnOut, turnCr, turnRe] = [lIn, lOut, lCr, lRe];
      if (tIn !== undefined || tOut !== undefined) {
        this.baseTotal ??= { in: Math.max(0, (tIn ?? 0) - (lIn ?? 0)), out: Math.max(0, (tOut ?? 0) - (lOut ?? 0)), cr: Math.max(0, tCr - (lCr ?? 0)), re: Math.max(0, tRe - (lRe ?? 0)) };
        [turnIn, turnOut] = [Math.max(0, (tIn ?? 0) - this.baseTotal.in), Math.max(0, (tOut ?? 0) - this.baseTotal.out)];
        const [dCr, dRe] = [Math.max(0, tCr - this.baseTotal.cr), Math.max(0, tRe - this.baseTotal.re)];
        turnCr = dCr > 0 ? dCr : lCr; turnRe = dRe > 0 ? dRe : lRe;
      } else {
        this.stepSum.in += lIn ?? 0; this.stepSum.out += lOut ?? 0; this.stepSum.cr += lCr ?? 0; this.stepSum.re += lRe ?? 0;
        if (lIn !== undefined || this.stepSum.in > 0) turnIn = this.stepSum.in;
        if (lOut !== undefined || this.stepSum.out > 0) turnOut = this.stepSum.out;
        if (this.stepSum.cr > 0) turnCr = this.stepSum.cr;
        if (this.stepSum.re > 0) turnRe = this.stepSum.re;
      }
      const ctxTokens = (lIn ?? 0) + (lOut ?? 0);
      this.usage = {
        ...(turnIn !== undefined ? { inputTokens: turnIn } : {}), ...(turnOut !== undefined ? { outputTokens: turnOut } : {}),
        ...(turnCr !== undefined && turnCr > 0 ? { cacheReadTokens: turnCr } : {}), ...(turnRe !== undefined && turnRe > 0 ? { reasoningTokens: turnRe } : {}),
        ...(ctxTokens > 0 ? { contextTokens: ctxTokens } : {}), ...(ctxWin !== undefined && ctxWin > 0 ? { contextWindow: ctxWin } : {}),
      };
      return [];
    }
    if (method === 'error') return rec(p).willRetry === true ? [] : [{ kind: 'error', message: str(rec(p.error).message) || 'Codex 오류' }];
    if (method !== 'item/started' && method !== 'item/completed') return [];
    const item = rec(p.item), [id, type, done] = [str(item.id), str(item.type), method === 'item/completed'];
    if (type === 'agentMessage') return done && !this.deltaItems.has(id) ? [...this.paragraph(), ...this.delta(str(item.text))] : [];
    const raw = ITEM_TOOL[type];
    if (!raw || !id) return [];
    const n = normalizeTool('codex', id, raw, item), unq = /^'([\s\S]*)'$/.exec(n.summary);
    if (unq) { n.summary = unq[1]!; if (n.input === `'${unq[1]}'`) n.input = unq[1]; }
    const status = str(item.status), failed = status === 'failed' || status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
    const changes = type === 'fileChange' && Array.isArray(item.changes) ? item.changes : null;
    const output = type === 'commandExecution' ? str(item.aggregatedOutput) : changes ? changes.map((c) => str(rec(c).diff)).join('\n') : type === 'mcpToolCall' ? JSON.stringify(item.result ?? '') : '';
    const diff = n.diff || (changes ? patchDiff(changes.map((c) => `+++ b/${str(rec(c).path)}\n${str(rec(c).diff)}`).join('\n')) : '');
    const tool: DevTool = {
      textAt: this.text.length, ...(this.tools.get(id) ?? {}), id, name: n.name, summary: n.summary,
      ...(n.input ? { input: n.input } : {}), ...(diff ? { diff } : {}),
      ...(output && output !== '""' ? { output: clipText(output, MAX_IO) } : {}),
      status: done ? (failed ? 'error' : 'done') : 'running',
    };
    this.tools.set(id, tool);
    return [{ kind: 'tool', tool: { ...tool } }];
  }
}

const turnResult = (turn: Record<string, unknown>, cancelled: boolean): AgentTurnResult =>
  str(turn.status) === 'completed' ? { ok: true }
    : str(turn.status) === 'interrupted' || cancelled ? { ok: false, cancelled: true }
      : { ok: false, error: str(rec(turn.error).message) || 'Codex 실행 실패' };

export class CodexConnection implements AgentConnection {
  readonly vendor = 'codex' as const;
  private peer?: RpcPeer;
  private _ref: string | undefined;
  private _alive = false;
  private turn?: { input: AgentTurnInput; mapper: CodexTurnMapper; turnId?: string; cancelled: boolean; resolve: (r: AgentTurnResult) => void };
  private self?: { sink?: SelfTurnSink; mapper: CodexTurnMapper; turnId: string; cancelled: boolean };
  onSelfTurn?: SelfTurnOpener;
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(readonly spec: AgentSpec, private readonly factory: WireFactory = spawnWire, private readonly opts?: { initTimeoutMs?: number; cooldownMs?: number; now?: () => number }) {}
  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn || !!this.self; }

  async start(): Promise<void> {
    const nowFn = this.opts?.now ?? Date.now, [now, bin] = [nowFn(), resolveCodexBin()];
    const cooldownKey = codexCooldownKey(bin, this.spec.env), cooldownUntil = codexInitCooldownUntil.get(cooldownKey) ?? 0;
    if (now < cooldownUntil) throw Object.assign(new Error(`Codex를 시작하지 못했어요: initialize cooldown active (${Math.max(1, Math.ceil((cooldownUntil - now) / 1000))}s left)`), { code: 'codex_cooldown' });
    if (cooldownUntil > 0) codexInitCooldownUntil.delete(cooldownKey);
    const wire = this.factory(bin, ['app-server'], this.spec.cwd, this.spec.env), peer = new RpcPeer(wire);
    this.peer = peer; this._alive = true;
    let stderrTail = '', initializing = true;
    wire.onExit((code, stderr) => { this._alive = false; stderrTail = stderr; this.settleInFlight(clipText(stderr.trim() || `Codex 프로세스가 끝났어요(코드 ${code ?? '?'}).`, 1200), false); });
    peer.onNotification((method, params) => this.note(method, params));
    peer.onRequest = (method, params) => this.request(method, params);
    try {
      await peer.call('initialize', { clientInfo: { name: 'ax-devstudio', title: 'AX Dev Studio', version: '1' }, capabilities: null }, this.opts?.initTimeoutMs ?? CODEX_INIT_TIMEOUT_MS);
      initializing = false; codexInitCooldownUntil.delete(cooldownKey); peer.notify('initialized');
      const common = {
        cwd: this.spec.cwd, sandbox: this.spec.readOnly ? 'read-only' : this.spec.bypass ? 'danger-full-access' : 'workspace-write',
        approvalPolicy: this.spec.bypass && !this.spec.readOnly ? 'never' : 'on-request',
        ...(this.spec.model.model ? { model: this.spec.model.model } : {}), ...(this.spec.mcp && !this.spec.readOnly ? { config: codexMcpConfig(this.spec.mcp) } : {}),
      };
      const res = rec(this.spec.resumeId ? await peer.call('thread/resume', { threadId: this.spec.resumeId, ...common, excludeTurns: true }, 60_000) : await peer.call('thread/start', common, 60_000));
      this._ref = str(rec(res.thread).id) || this.spec.resumeId;
      if (!this._ref) throw new Error('Codex가 대화를 열지 못했어요.');
    } catch (e) {
      const msg = (e as Error).message, detail = (stderrTail || wire.stderr?.() || '').trim();
      if (initializing && /initialize timed out/i.test(msg)) codexInitCooldownUntil.set(cooldownKey, nowFn() + (this.opts?.cooldownMs ?? CODEX_INIT_COOLDOWN_MS));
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
      const items: unknown[] = [{ type: 'text', text: input.text, text_elements: [] }, ...input.images.map((p) => ({ type: 'localImage', path: p }))];
      peer.call<Record<string, unknown>>('turn/start', { threadId: this._ref, input: items, ...(this.spec.effort ? { effort: codexEffort(this.spec.effort) } : {}) }, 60_000).then(
        (r) => { t.turnId = str(rec(r.turn).id); if (t.cancelled && t.turnId) this.interrupt(t.turnId); },
        (e: Error) => { if (this.turn === t) { this.turn = undefined; resolve({ ok: false, error: `Codex가 턴을 시작하지 못했어요: ${e.message}` }); } },
      );
    });
  }

  cancel(): void {
    if (this.self) { this.self.cancelled = true; this.interrupt(this.self.turnId); }
    if (this.turn) { this.turn.cancelled = true; if (this.turn.turnId) this.interrupt(this.turn.turnId); }
  }

  private interrupt(turnId: string): void { this.peer?.call('turn/interrupt', { threadId: this._ref, turnId }, 15_000).catch(() => undefined); }
  close(): void { this._alive = false; this.settleInFlight('Codex 연결이 닫혔어요.', true); this.peer?.wire.close(); }

  private settleInFlight(error: string, forceCancelled: boolean): void {
    const t = this.turn;
    if (t) { this.turn = undefined; t.resolve({ ok: false, ...(forceCancelled || t.cancelled ? { cancelled: true } : {}), error }); }
    if (this.self) this.endSelf({ ok: false, ...(forceCancelled || this.self.cancelled ? { cancelled: true } : {}), error });
  }

  private note(method: string, p: Record<string, unknown>): void {
    if (method === 'account/rateLimits/updated') { const r = parseCodexRateLimitNotification(p); if (r) { try { this.onRateLimit?.(r); } catch { /* ignore */ } } return; }
    if (p.threadId !== undefined && p.threadId !== this._ref) return;
    const [t, self, endId] = [this.turn, this.self, method === 'turn/completed' ? str(rec(p.turn).id) : ''];
    const finish = (mapper: CodexTurnMapper, cancelled: boolean, onEvent: ((ev: RunEvent) => void) | undefined, done: (r: AgentTurnResult) => void) => {
      if (Object.keys(mapper.usage).length) onEvent?.({ kind: 'result', usage: mapper.usage });
      done(turnResult(rec(p.turn), cancelled));
    };
    if (self && !(endId && endId !== self.turnId)) {
      this.lastUsed = Date.now();
      if (method === 'turn/completed') finish(self.mapper, self.cancelled, self.sink?.onEvent, (r) => this.endSelf(r));
      else if (self.sink) for (const ev of self.mapper.map(method, p)) self.sink.onEvent(ev);
      return;
    }
    if (!t) {
      const id = str(rec(p.turn).id);
      if (method === 'turn/started' && id && !self) {
        let sink: SelfTurnSink | undefined; try { sink = this.onSelfTurn?.(); } catch { sink = undefined; }
        this.self = { mapper: new CodexTurnMapper(), turnId: id, cancelled: false, ...(sink ? { sink } : {}) }; this.lastUsed = Date.now();
      }
      return;
    }
    if (method === 'turn/completed') {
      if (t.turnId && endId && endId !== t.turnId) return;
      this.turn = undefined; this.lastUsed = Date.now();
      finish(t.mapper, t.cancelled, t.input.onEvent, t.resolve);
      return;
    }
    for (const ev of t.mapper.map(method, p)) t.input.onEvent(ev);
  }

  private endSelf(r: AgentTurnResult): void {
    const s = this.self; if (!s) return;
    this.self = undefined; this.lastUsed = Date.now();
    try { s.sink?.end(r); } catch { /* ignore */ }
  }

  private async request(method: string, p: Record<string, unknown>): Promise<unknown> {
    const asker = this.turn ? this.turn.input.askPermission : this.self?.sink?.askPermission;
    const ask = (a: PermissionAsk): Promise<PermissionDecision> => this.spec.readOnly || !asker ? Promise.resolve('deny') : asker(a).catch(() => 'deny' as const);
    const v2 = (d: PermissionDecision) => ({ decision: d === 'allow' ? 'accept' : d === 'allow_session' ? 'acceptForSession' : 'decline' });
    if (method === 'item/commandExecution/requestApproval') {
      const cmd = unwrapShellCommand(str(p.command));
      return v2(await ask({ id: str(p.approvalId) || str(p.itemId), tool: 'Bash', title: cmd || '명령 실행', kind: 'execute', canRewriteCommand: false, detail: clipText([cmd, p.cwd ? `위치: ${str(p.cwd)}` : '', p.reason ? `이유: ${str(p.reason)}` : ''].filter(Boolean).join('\n'), 1500), ...(cmd ? { command: cmd } : {}), ...(str(p.cwd) ? { cwd: str(p.cwd) } : {}) }));
    }
    if (method === 'item/fileChange/requestApproval') return v2(await ask({ id: str(p.itemId), tool: 'Edit', title: str(p.grantRoot) ? `${str(p.grantRoot)} 쓰기` : '파일 변경', detail: clipText(str(p.reason), 1500), kind: 'edit' }));
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      const [cmd, exec] = [Array.isArray(p.command) ? shellJoin(p.command.map(String)) : str(p.command), method === 'execCommandApproval'];
      const d = await ask({ id: str(p.callId) || method, tool: exec ? 'Bash' : 'Edit', title: cmd || '파일 변경', detail: clipText(str(p.reason), 1500), kind: exec ? 'execute' : 'edit', ...(exec ? { canRewriteCommand: false } : {}), ...(exec && cmd ? { command: cmd } : {}), ...(str(p.cwd) ? { cwd: str(p.cwd) } : {}) });
      return { decision: d === 'allow' ? 'approved' : d === 'allow_session' ? 'approved_for_session' : 'denied' };
    }
    if (method === 'mcpServer/elicitation/request') return { action: this.spec.mcp && str(p.serverName) === this.spec.mcp.name ? 'accept' : 'decline' };
    throw new RpcError(-32601, `${method} is not supported by this client`);
  }
}

function unwrapShellCommand(raw: string): string {
  const stripped = raw.replace(/^\/bin\/(?:zsh|bash|sh) -l?c /, ''), m = /^'([\s\S]*)'$/.exec(stripped);
  return m && /^(?:[^']|'\\'')*$/.test(m[1]!) ? m[1]!.replace(/'\\''/g, "'") : stripped;
}

const shellJoin = (argv: string[]): string => argv.map((a) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');

export const codexMcpConfig = (m: McpServerSpec): Record<string, unknown> =>
  ({ mcp_servers: { [m.name]: { command: m.command, args: m.args, env: m.env, tool_timeout_sec: 900 } } });
