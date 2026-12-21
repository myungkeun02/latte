/**
 * Generic keep-alive Agent Client Protocol (ACP, JSON-RPC 2.0 over stdio) connection.
 */
import { isUncachedInputVendor } from '../../llm/price.js';
import { rec, str } from '../internal/json-store.js';
import { promptWithImages } from '../invocation.js';
import { lineDiff, normalizeTool } from '../parsers.js';
import type { RunEvent } from '../stream-parse.js';
import type { AcpVendor, DevRateLimitReading, DevTool, DevTurnUsage } from '../types.js';
import { acpSpecFor, resolveAcpBin, resolveAcpEnv, type AcpCliSpec } from './acp-registry.js';
import { jsonPaths } from './policy.js';
import { AX_TOOLS, type McpServerSpec } from './subsession-broker.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type PermissionDecision, type SteerResult } from './types.js';
import { RpcError, RpcPeer, spawnWire, type WireFactory } from './wire.js';

export const STEER_PROMPT_REQUIRED_GRACE_MS = 1_500;

const TRANSIENT_FAILURE_NOTICE_RE = /\b(?:rate[\s_-]*limit(?:ed|s)?|quota(?:\s+exceeded|\s+limit)?|too\s+many\s+requests|resource[\s_-]*exhausted|overloaded(?:_error)?|temporarily\s+unavailable|service\s+unavailable|capacity\s+limit|retrying\s+in\s+\d|api\s+error:\s*(?:429|503|529)|http\s*(?:429|503|529))\b/i;

/** Returns true when a short assistant chunk looks like a transient quota/rate-limit/retry notice. */
export function isTransientFailureNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return false;
  return TRANSIENT_FAILURE_NOTICE_RE.test(trimmed);
}

/**
 * Defers transient quota/error text chunks until we know whether the turn recovers or fails:
 * - If subsequent normal assistant output or tool calls arrive, buffered chunks flush as normal text.
 * - If the turn fails, `consumeFailure()` returns the deferred error text without polluting transcript deltas.
 */
export class ProvisionalFailureBuffer {
  private chunks: string[] = [];

  get hasPending(): boolean { return this.chunks.length > 0; }
  get pendingText(): string { return this.chunks.join(''); }

  pushEvent(ev: RunEvent): RunEvent[] {
    if (ev.kind === 'delta' && isTransientFailureNotice(ev.text)) {
      this.chunks.push(ev.text);
      return [];
    }
    if (ev.kind === 'delta' || ev.kind === 'tool') {
      const flushed = this.flush();
      return [...flushed, ev];
    }
    return [ev];
  }

  flush(): RunEvent[] {
    if (!this.chunks.length) return [];
    const text = this.chunks.join('');
    this.chunks = [];
    return [{ kind: 'delta', text }];
  }

  consumeFailure(): string | undefined {
    if (!this.chunks.length) return undefined;
    const text = this.chunks.join('').trim();
    this.chunks = [];
    return text || undefined;
  }

  clear(): void { this.chunks = []; }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const firstNum = (o: Record<string, unknown>, ...keys: string[]): number | undefined => { for (const k of keys) { const n = num(o[k]); if (n !== undefined) return n; } return undefined; };
const pos = (n: number | undefined): number | undefined => (n !== undefined && n > 0 ? n : undefined);
const unquoteJson = (v: string): string => { if (v.startsWith('"')) { try { const u = JSON.parse(v); if (typeof u === 'string' && u) return u; } catch { /* raw */ } } return v; };

export function extractAcpUsage(raw: Record<string, unknown>): DevTurnUsage {
  const meta = rec(raw._meta), u = rec(raw.usage ?? meta.usage ?? raw);
  const inputTokens = firstNum(u, 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens');
  const rawOut = firstNum(u, 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens');
  const thinking = firstNum(u, 'thoughtTokens', 'thinking_tokens', 'reasoningTokens', 'reasoning_tokens');
  const outputTokens = rawOut !== undefined || thinking !== undefined ? (rawOut ?? 0) + (thinking ?? 0) : undefined;
  const fields: Partial<Record<keyof DevTurnUsage, number | undefined>> = {
    inputTokens, outputTokens,
    cacheReadTokens: pos(firstNum(u, 'cachedReadTokens', 'cache_read_tokens', 'cache_read_input_tokens', 'cacheReadTokens')),
    cacheWriteTokens: pos(firstNum(u, 'cachedWriteTokens', 'cache_creation_tokens', 'cache_creation_input_tokens', 'cacheWriteTokens')),
    reasoningTokens: pos(thinking),
    costUsd: pos(num(rec(raw.cost ?? meta.cost).amount) ?? firstNum(raw, 'costUsd', 'total_cost_usd') ?? num(u.costUsd)),
    contextTokens: pos(num(raw.used) ?? num(meta.used)),
    contextWindow: pos(num(raw.size) ?? num(meta.size)),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as DevTurnUsage;
}

const contentText = (content: unknown): string => Array.isArray(content)
  ? content.map((c) => { const r = rec(c); return r.type === 'content' ? str(rec(r.content).text) : r.type === 'diff' ? `${str(r.path)}\n${str(r.newText)}` : str(r.text); }).filter(Boolean).join('\n') : '';

const acpDiff = (content: unknown): string => Array.isArray(content)
  ? content.map(rec).filter((r) => r.type === 'diff').map((r) => lineDiff(str(r.oldText), str(r.newText), str(r.path))).filter(Boolean).join('\n') : '';

const acpKind = (k: string): PermissionAsk['kind'] =>
  k === 'edit' || k === 'delete' || k === 'move' ? 'edit' : k === 'execute' ? 'execute' : k === 'read' || k === 'search' ? 'read' : k === 'fetch' ? 'fetch' : 'other';

const STANDARD_TOOL_MAP: Readonly<Record<string, string>> = {
  bash: 'Bash', shell: 'Bash', run_command: 'Bash', execute: 'Bash', read: 'Read', read_file: 'Read', view_file: 'Read',
  edit: 'Edit', edit_file: 'Edit', apply_patch: 'Edit', patch: 'Edit', write: 'Write', write_file: 'Write',
  grep: 'Grep', glob: 'Glob', list: 'LS', webfetch: 'WebFetch', web_fetch: 'WebFetch', websearch: 'WebSearch', web_search: 'WebSearch', task: 'Agent',
};

const locationPaths = (locations: unknown): string[] => Array.isArray(locations) ? locations.map((loc) => str(rec(loc).path)).filter(Boolean) : [];

export class AcpTurnMapper {
  private text = '';
  private tools = new Map<string, DevTool>();
  usage: DevTurnUsage = {};
  constructor(private readonly cli: AcpCliSpec = acpSpecFor('agy')) {}
  get answer(): string { return this.text; }

  static tool(u: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'agy'): { raw: string; name: string; summary: string; input?: string; diff?: string } {
    const [args, raw] = [u.args ?? u.rawInput, str(u.name) || str(u.title) || 'tool'];
    if (argStyle === 'agy') {
      const n = normalizeTool('agy', str(u.toolCallId), raw, args);
      return { raw, name: n.name, summary: n.summary || str(u.title), ...(n.input ? { input: n.input } : {}), ...(n.diff ? { diff: n.diff } : {}) };
    }
    const parsed = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return args; } })() : args;
    const a = rec(parsed), loc0 = locationPaths(u.locations)[0];
    const summary = str(a.command) || str(a.cmd) || str(a.filePath) || str(a.file_path) || str(a.path) || str(a.pattern) || str(a.query) || str(a.url) || loc0 || str(u.title);
    const input = parsed !== undefined ? (typeof parsed === 'string' ? parsed : JSON.stringify(parsed)) : undefined;
    const diff = a.oldString !== undefined || a.newString !== undefined ? lineDiff(str(a.oldString), str(a.newString), str(a.filePath) || str(a.path) || loc0)
      : a.old_string !== undefined || a.new_string !== undefined ? lineDiff(str(a.old_string), str(a.new_string), str(a.file_path) || str(a.path)) : undefined;
    return { raw, name: STANDARD_TOOL_MAP[raw.toLowerCase()] ?? raw, summary: summary || str(u.title), ...(input ? { input: clipText(input, 2000) } : {}), ...(diff ? { diff } : {}) };
  }

  map(u: Record<string, unknown>): RunEvent[] {
    const kind = str(u.sessionUpdate);
    if (kind === 'agent_message_chunk') {
      const c = rec(u.content);
      if (c.type !== 'text' || !str(c.text)) return [];
      this.text += str(c.text);
      return [{ kind: 'delta', text: str(c.text) }];
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(u.toolCallId);
      if (!id) return [];
      const prev = this.tools.get(id), hasArgs = u.args !== undefined || u.rawInput !== undefined;
      const t = hasArgs || u.name !== undefined || (!prev && u.title !== undefined) ? AcpTurnMapper.tool(u, this.cli.argStyle ?? 'standard') : undefined;
      const status = str(u.status);
      const rawOut = u.rawOutput === undefined ? '' : this.cli.extractOutput ? this.cli.extractOutput(u.rawOutput) : typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput);
      const out = contentText(u.content) || rawOut, diff = t?.diff || prev?.diff || acpDiff(u.content);
      const tool: DevTool = {
        id, name: u.name !== undefined || !prev || prev.name === 'tool' ? (t?.name ?? prev?.name ?? 'tool') : prev.name,
        summary: (hasArgs ? t?.summary : undefined) || prev?.summary || t?.summary || '', textAt: prev?.textAt ?? this.text.length,
        ...(t?.input ? { input: t.input } : prev?.input ? { input: prev.input } : {}), ...(diff ? { diff } : {}),
        ...(out ? { output: clipText(out, 2000) } : prev?.output ? { output: prev.output } : {}),
        status: status === 'completed' ? 'done' : status === 'failed' ? 'error' : 'running',
      };
      this.tools.set(id, tool);
      return [{ kind: 'tool', tool: { ...tool } }];
    }
    if (kind === 'usage_update') {
      const [next, prev] = [extractAcpUsage(u), this.usage], acc: DevTurnUsage = { ...prev };
      for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
        const sum = (prev[k] ?? 0) + (next[k] ?? 0); if (sum > 0) acc[k] = sum;
      }
      if (next.costUsd !== undefined) acc.costUsd = next.costUsd;
      if (next.contextTokens !== undefined) acc.contextTokens = next.contextTokens;
      if (next.contextWindow !== undefined) acc.contextWindow = next.contextWindow;
      this.usage = acc;
    }
    return [];
  }
}

function decodedArg(call: Record<string, unknown>, keys: readonly string[]): string {
  let args: unknown = call.args ?? call.rawInput;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  const obj = rec(args);
  for (const key of keys) { const v = obj[key]; if (typeof v === 'string' && v) return unquoteJson(v); }
  return '';
}

export const acpCommand = (call: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'standard'): string =>
  decodedArg(call, argStyle === 'agy' ? ['CommandLine'] : ['command', 'cmd', 'CommandLine']);

export const acpCwd = (call: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'standard'): string =>
  decodedArg(call, argStyle === 'agy' ? ['Cwd'] : ['cwd', 'workdir', 'Cwd']);

function isOurAxTool(rawName: string, mcp: McpServerSpec | undefined, cli: AcpCliSpec): boolean {
  if (!mcp) return false;
  const fmt = cli.mcpToolName ?? ((server: string, tool: string) => `mcp__${server}__${tool}`);
  return AX_TOOLS.some((tool) => rawName === fmt(mcp.name, tool));
}

interface ActiveAcpTurn {
  input: AgentTurnInput;
  mapper: AcpTurnMapper;
  failureBuffer: ProvisionalFailureBuffer;
  cancelled: boolean;
  updateSeq: number;
  onActivity?: () => void;
  onSettled?: () => void;
}

export class AcpConnection implements AgentConnection {
  readonly vendor: AcpVendor;
  private readonly cli: AcpCliSpec;
  private peer?: RpcPeer;
  private _ref: string | undefined;
  private _alive = false;
  private _supportsSteering = false;
  private readonly steerGraceMs: number;
  private turn?: ActiveAcpTurn;
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(
    vendor: AcpVendor,
    readonly spec: AgentSpec,
    private readonly factory: WireFactory = spawnWire,
    opts?: { steerGraceMs?: number },
  ) {
    this.vendor = vendor;
    this.cli = acpSpecFor(vendor);
    this.steerGraceMs = opts?.steerGraceMs ?? STEER_PROMPT_REQUIRED_GRACE_MS;
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn; }
  get supportsSteering(): boolean { return this._supportsSteering; }

  async start(): Promise<void> {
    if ((this.spec.readOnly || this.spec.plan) && !this.cli.supportsReadOnly) throw new Error(`${this.cli.label}는 읽기 전용·플랜 모드를 강제할 수 없어 실행을 차단했어요.`);
    if (!this.spec.bypass && !this.spec.readOnly && !this.spec.plan && !this.cli.supportsAskMode) {
      throw new Error(`${this.cli.label}는 승인(Ask) 모드를 강제할 수 없어 기본 모드에서는 실행을 차단했어요. 전체 권한(bypass) 세션에서만 사용해 주세요.`);
    }
    const cliEnv = resolveAcpEnv(this.cli, this.spec);
    const env = cliEnv || this.spec.env ? { ...(this.spec.env ?? {}), ...(cliEnv ?? {}) } : undefined;
    const wire = this.factory(resolveAcpBin(this.vendor), this.cli.args(this.spec), this.spec.cwd, env);
    const peer = new RpcPeer(wire);
    this.peer = peer; this._alive = true;
    let stderrTail = '';
    wire.onExit((_code, stderr) => { this._alive = false; stderrTail = stderr; });
    peer.onNotification((method, params) => {
      if (method !== 'session/update' || params.sessionId !== this._ref || !this.turn) return;
      this.turn.updateSeq += 1;
      this.turn.onActivity?.();
      for (const rawEv of this.turn.mapper.map(rec(params.update))) {
        for (const ev of this.turn.failureBuffer.pushEvent(rawEv)) this.turn.input.onEvent(ev);
      }
    });
    peer.onRequest = async (method, params) => {
      if (method === 'session/request_permission') return this.permission(params);
      throw new RpcError(-32601, `${method} is not supported by this client`);
    };
    const isNotFound = (e: unknown) => e instanceof RpcError && e.code === -32601;
    try {
      const init = rec(await peer.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'ax-devstudio', title: 'AX Dev Studio', version: '1' } }, 30_000));
      this._supportsSteering = rec(rec(init._meta).steering).supported === true;
      const extra = { mcpServers: this.spec.mcp && !this.spec.readOnly ? [acpMcpServer(this.spec.mcp)] : [], ...(this.spec.attachDir ? { additionalDirectories: [this.spec.attachDir] } : {}) };
      if (this.spec.resumeId) {
        const method = rec(rec(init.agentCapabilities).sessionCapabilities).resume !== undefined ? 'session/resume' : 'session/load';
        await peer.call(method, { sessionId: this.spec.resumeId, cwd: this.spec.cwd, ...extra }, 90_000);
        this._ref = this.spec.resumeId;
      } else {
        this._ref = str(rec(await peer.call('session/new', { cwd: this.spec.cwd, ...extra }, 90_000)).sessionId);
      }
      if (!this._ref) throw new Error('세션을 열지 못했어요.');
      if (this.cli.modes) {
        const modeId = this.spec.readOnly || this.spec.plan ? this.cli.modes.plan : this.cli.modes.default;
        try { await peer.call('session/set_mode', { sessionId: this._ref, modeId }, 30_000); }
        catch (e) { if (this.spec.readOnly || this.spec.plan || !isNotFound(e)) throw e; }
      }
      if (this.spec.model.model) {
        try { await peer.call('session/set_model', { sessionId: this._ref, modelId: this.spec.model.model }, 30_000); }
        catch (e) {
          if (!isNotFound(e)) throw e;
          try { await peer.call('session/set_config_option', { sessionId: this._ref, configId: 'model', value: this.spec.model.model }, 30_000); }
          catch (e2) { if (!isNotFound(e2)) throw e2; }
        }
      }
    } catch (e) {
      this.close();
      throw new Error(`${this.cli.label}를 시작하지 못했어요: ${(e as Error).message}${stderrTail ? ` · ${stderrTail.trim().slice(0, 300)}` : ''}`);
    }
  }

  async prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    const peer = this.peer;
    if (!this._alive || !peer || !this._ref) return { ok: false, error: `${this.cli.label} 프로세스가 없어요.` };
    if (this.turn) return { ok: false, error: '이미 실행 중이에요.' };
    const t: ActiveAcpTurn = { input, mapper: new AcpTurnMapper(this.cli), failureBuffer: new ProvisionalFailureBuffer(), cancelled: false, updateSeq: 0 };
    this.turn = t; this.lastUsed = Date.now();
    try {
      const res = rec(await peer.call('session/prompt', { sessionId: this._ref, prompt: [{ type: 'text', text: promptWithImages(input.text, input.images) }] }, 6 * 3600_000));
      const base: DevTurnUsage = { ...t.mapper.usage, ...extractAcpUsage(res) };
      const fallbackIn = base.inputTokens === undefined && base.contextTokens
        ? (isUncachedInputVendor(this.vendor) ? Math.max(0, base.contextTokens - (base.cacheReadTokens ?? 0) - (base.cacheWriteTokens ?? 0)) : base.contextTokens) : undefined;
      const merged: DevTurnUsage = { ...base, ...(fallbackIn !== undefined ? { inputTokens: fallbackIn } : {}) };
      const stop = str(res.stopReason);
      const isFailure = stop === 'refusal' || stop === 'error';
      if (isFailure) {
        const provisional = t.failureBuffer.consumeFailure();
        if (Object.keys(merged).length) input.onEvent({ kind: 'result', usage: { ...merged, account: `${this.vendor}-cli` }, isError: true });
        return { ok: false, error: provisional ?? '모델이 이 요청을 거절했어요.' };
      }
      if (stop === 'cancelled' || t.cancelled) {
        t.failureBuffer.clear();
        if (Object.keys(merged).length) input.onEvent({ kind: 'result', usage: { ...merged, account: `${this.vendor}-cli` } });
        return { ok: false, cancelled: true };
      }
      for (const ev of t.failureBuffer.flush()) input.onEvent(ev);
      if (Object.keys(merged).length) input.onEvent({ kind: 'result', usage: { ...merged, account: `${this.vendor}-cli` } });
      return { ok: true };
    } catch (e) {
      const provisional = t.failureBuffer.consumeFailure();
      if (Object.keys(t.mapper.usage).length) input.onEvent({ kind: 'result', usage: { ...t.mapper.usage, account: `${this.vendor}-cli` }, isError: true });
      const errMsg = (e as Error).message;
      const combined = provisional && !errMsg.includes(provisional) ? `${errMsg}: ${provisional}` : errMsg;
      return { ok: false, ...(t.cancelled ? { cancelled: true } : {}), error: clipText(combined, 1200) };
    } finally {
      if (this.turn === t) this.turn = undefined;
      t.onSettled?.();
      this.lastUsed = Date.now();
    }
  }

  /**
   * Injects mid-turn guidance via ACP `_session/steering`.
   * Applies a 1.5s `promptRequired` grace window so if the active turn settles immediately without
   * absorbing the steer, the caller falls back cleanly to submitting a fresh `prompt()`.
   */
  async steer(input: AgentTurnInput): Promise<SteerResult> {
    const peer = this.peer;
    if (!this._alive || !peer || !this._ref || !this._supportsSteering) return 'unsupported';
    const activeTurn = this.turn;
    if (!activeTurn || activeTurn.cancelled) return 'promptRequired';

    const seqBefore = activeTurn.updateSeq;
    let res: Record<string, unknown>;
    try {
      res = rec(await peer.call('_session/steering', {
        sessionId: this._ref,
        prompt: [{ type: 'text', text: promptWithImages(input.text, input.images) }],
      }, 15_000));
    } catch (e) {
      if (e instanceof RpcError && e.code === -32601) {
        this._supportsSteering = false;
        return 'unsupported';
      }
      return 'promptRequired';
    }

    const status = str(res.status).toLowerCase();
    if (status === 'promptrequired' || status === 'prompt_required' || res.promptRequired === true || res.accepted === false) {
      return 'promptRequired';
    }
    if (this.turn !== activeTurn) {
      return activeTurn.updateSeq > seqBefore ? 'injected' : 'promptRequired';
    }
    if (activeTurn.updateSeq > seqBefore) return 'injected';

    return new Promise<SteerResult>((resolve) => {
      let done = false;
      const prevActivity = activeTurn.onActivity;
      const prevSettled = activeTurn.onSettled;
      const finish = (outcome: SteerResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (activeTurn.onActivity === onAct) activeTurn.onActivity = prevActivity;
        if (activeTurn.onSettled === onSet) activeTurn.onSettled = prevSettled;
        resolve(outcome);
      };
      const onAct = () => { prevActivity?.(); finish('injected'); };
      const onSet = () => { prevSettled?.(); finish(activeTurn.updateSeq > seqBefore ? 'injected' : 'promptRequired'); };
      activeTurn.onActivity = onAct;
      activeTurn.onSettled = onSet;
      const timer = setTimeout(() => finish(this.turn === activeTurn ? 'injected' : 'promptRequired'), this.steerGraceMs);
      timer.unref?.();
    });
  }

  cancel(): void { if (!this.turn || !this._ref) return; this.turn.cancelled = true; this.peer?.notify('session/cancel', { sessionId: this._ref }); }
  close(): void { this._alive = false; this.peer?.wire.close(); }

  private async permission(p: Record<string, unknown>): Promise<unknown> {
    const options = Array.isArray(p.options) ? p.options.map(rec) : [];
    const pick = (...kinds: string[]) => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
    const t = this.turn;
    if (!t || t.cancelled) return { outcome: { outcome: 'cancelled' } };
    const [call, style] = [rec(p.toolCall), this.cli.argStyle ?? 'standard'];
    const [n, cmd, cwd] = [AcpTurnMapper.tool(call, style), acpCommand(call, style), acpCwd(call, style)];
    const rawArgs = call.args ?? call.rawInput;
    const rawPaths = jsonPaths((rawArgs === undefined ? undefined : typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)) ?? n.input) ?? [];
    const mergedPaths = [...new Set([...locationPaths(call.locations), ...(style === 'agy' ? rawPaths.map(unquoteJson) : rawPaths)])];
    const kind = acpKind(str(call.kind)), detail = contentText(call.content) || n.input;
    const ask: PermissionAsk = {
      id: str(call.toolCallId) || `perm-${Date.now()}`, tool: n.name, title: n.summary || str(call.title) || n.name, kind,
      ...(detail ? { detail: clipText(detail, 1500) } : {}), ...(kind === 'execute' ? { canRewriteCommand: false } : {}),
      ...(mergedPaths.length ? { paths: mergedPaths } : {}), ...(cmd ? { command: cmd } : {}), ...(cwd ? { cwd } : {}),
    };
    const ours = !this.spec.readOnly && isOurAxTool(n.raw, this.spec.mcp, this.cli);
    const autoBypass = Boolean(this.spec.bypass && !this.spec.readOnly && !this.spec.plan && !this.cli.bypassFlag);
    const d: PermissionDecision = this.spec.readOnly ? 'deny' : ours ? 'allow' : this.spec.plan ? 'deny' : autoBypass ? 'allow_session' : await t.input.askPermission(ask).catch(() => 'deny' as const);
    if (t.cancelled) return { outcome: { outcome: 'cancelled' } };
    const opt = d === 'deny' ? pick('reject_once', 'reject_always') : d === 'allow_session' ? pick('allow_always', 'allow_once') : pick('allow_once');
    return opt ? { outcome: { outcome: 'selected', optionId: str(opt.optionId) } } : { outcome: { outcome: 'cancelled' } };
  }
}

export const acpMcpServer = (m: McpServerSpec): Record<string, unknown> =>
  ({ name: m.name, command: m.command, args: m.args, env: Object.entries(m.env).map(([name, value]) => ({ name, value })) });
