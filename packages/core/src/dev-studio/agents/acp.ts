/**
 * Generic keep-alive Agent Client Protocol (ACP, JSON-RPC 2.0 over stdio) connection shared by every
 * ACP-speaking CLI in `acp-registry.ts` (Antigravity `agy acp`, OpenCode `opencode acp`, Gemini `gemini --acp`,
 * Kimi `kimi acp`, Grok `grok agent stdio`, Cursor, Copilot, Qwen).
 *
 * Lifecycle:
 *   initialize → session/new | session/resume | session/load → [session/set_mode] → [session/set_model]
 *   → session/prompt per owner message.
 * Text and tools stream as `session/update`; `session/request_permission` runs through AX's shared policy
 * (`askPermission`) or auto-approves in owner bypass mode; stop sends `session/cancel`.
 *
 * Dialect adaptations informed by Orca (stablyai/orca, MIT: src/main/acp/acp-dialects/opencode-dialect.ts).
 */
import { isUncachedInputVendor } from '../../llm/price.js';
import { promptWithImages } from '../invocation.js';
import { lineDiff, normalizeTool } from '../parsers.js';
import type { RunEvent } from '../stream-parse.js';
import type { AcpVendor, DevRateLimitReading, DevTool, DevTurnUsage } from '../types.js';
import { acpSpecFor, resolveAcpBin, resolveAcpEnv, type AcpCliSpec } from './acp-registry.js';
import { jsonPaths } from './policy.js';
import { AX_TOOLS, type McpServerSpec } from './subsession-broker.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type PermissionDecision } from './types.js';
import { RpcError, RpcPeer, spawnWire, type WireFactory } from './wire.js';

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Extracts normalized token/cost usage from an ACP `usage_update` or `session/prompt` result payload. */
export function extractAcpUsage(raw: Record<string, unknown>): DevTurnUsage {
  const meta = rec(raw._meta);
  const u = rec(raw.usage ?? meta.usage ?? raw);
  const inputTokens = num(u.inputTokens) ?? num(u.input_tokens) ?? num(u.promptTokens) ?? num(u.prompt_tokens);
  const rawOut = num(u.outputTokens) ?? num(u.output_tokens) ?? num(u.completionTokens) ?? num(u.completion_tokens);
  const thinking = num(u.thoughtTokens) ?? num(u.thinking_tokens) ?? num(u.reasoningTokens) ?? num(u.reasoning_tokens);
  const outputTokens = rawOut !== undefined || thinking !== undefined ? (rawOut ?? 0) + (thinking ?? 0) : undefined;
  const cacheRead = num(u.cachedReadTokens) ?? num(u.cache_read_tokens) ?? num(u.cache_read_input_tokens) ?? num(u.cacheReadTokens);
  const cacheWrite = num(u.cachedWriteTokens) ?? num(u.cache_creation_tokens) ?? num(u.cache_creation_input_tokens) ?? num(u.cacheWriteTokens);
  const costObj = rec(raw.cost ?? meta.cost);
  const costUsd = num(costObj.amount) ?? num(raw.costUsd) ?? num(raw.total_cost_usd) ?? num(u.costUsd);
  const used = num(raw.used) ?? num(meta.used);
  const size = num(raw.size) ?? num(meta.size);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(thinking !== undefined && thinking > 0 ? { reasoningTokens: thinking } : {}),
    ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
    ...(used !== undefined && used > 0 ? { contextTokens: used } : {}),
    ...(size !== undefined && size > 0 ? { contextWindow: size } : {}),
  };
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    const r = rec(c);
    if (r.type === 'content') return str(rec(r.content).text);
    if (r.type === 'diff') return `${str(r.path)}\n${str(r.newText)}`;
    return str(r.text);
  }).filter(Boolean).join('\n');
}

/** ACP `diff` content blocks (oldText/newText per file) → changed lines. */
function acpDiff(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map(rec).filter((r) => r.type === 'diff').map((r) => lineDiff(str(r.oldText), str(r.newText), str(r.path))).filter(Boolean).join('\n');
}

function acpKind(kind: string): PermissionAsk['kind'] {
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'edit';
  if (kind === 'execute') return 'execute';
  if (kind === 'read' || kind === 'search') return 'read';
  if (kind === 'fetch') return 'fetch';
  return 'other';
}

const STANDARD_TOOL_MAP: Readonly<Record<string, string>> = {
  bash: 'Bash',
  shell: 'Bash',
  run_command: 'Bash',
  execute: 'Bash',
  read: 'Read',
  read_file: 'Read',
  view_file: 'Read',
  edit: 'Edit',
  edit_file: 'Edit',
  apply_patch: 'Edit',
  patch: 'Edit',
  write: 'Write',
  write_file: 'Write',
  grep: 'Grep',
  glob: 'Glob',
  list: 'LS',
  webfetch: 'WebFetch',
  web_fetch: 'WebFetch',
  websearch: 'WebSearch',
  web_search: 'WebSearch',
  task: 'Agent',
};

function locationPaths(locations: unknown): string[] {
  if (!Array.isArray(locations)) return [];
  return locations.map((loc) => str(rec(loc).path)).filter(Boolean);
}

/** One ACP turn's `session/update`s → normalized run events (pure; unit-tested). */
export class AcpTurnMapper {
  private text = '';
  private tools = new Map<string, DevTool>();
  /** Cumulative step usage across ACP `usage_update` notifications in this turn. */
  usage: DevTurnUsage = {};

  constructor(private readonly cli: AcpCliSpec = acpSpecFor('agy')) {}

  get answer(): string { return this.text; }

  /** The tool a tool_call / permission refers to: normalized for display, plus the CLI's own name (`raw`). */
  static tool(u: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'agy'): { raw: string; name: string; summary: string; input?: string; diff?: string } {
    const args = u.args ?? u.rawInput;
    const raw = str(u.name) || str(u.title) || 'tool';
    if (argStyle === 'agy') {
      const n = normalizeTool('agy', str(u.toolCallId), raw, args);
      return { raw, name: n.name, summary: n.summary || str(u.title), ...(n.input ? { input: n.input } : {}), ...(n.diff ? { diff: n.diff } : {}) };
    }
    const parsed = typeof args === 'string' ? (() => { try { return JSON.parse(args); } catch { return args; } })() : args;
    const a = rec(parsed);
    const low = raw.toLowerCase();
    const mapped = STANDARD_TOOL_MAP[low] ?? raw;
    const summary = str(a.command) || str(a.cmd) || str(a.filePath) || str(a.file_path) || str(a.path) || str(a.pattern) || str(a.query) || str(a.url) || locationPaths(u.locations)[0] || str(u.title);
    const input = parsed !== undefined ? (typeof parsed === 'string' ? parsed : JSON.stringify(parsed)) : undefined;
    const diff = a.oldString !== undefined || a.newString !== undefined
      ? lineDiff(str(a.oldString), str(a.newString), str(a.filePath) || str(a.path) || locationPaths(u.locations)[0])
      : a.old_string !== undefined || a.new_string !== undefined
        ? lineDiff(str(a.old_string), str(a.new_string), str(a.file_path) || str(a.path))
        : undefined;
    return {
      raw,
      name: mapped,
      summary: summary || str(u.title),
      ...(input ? { input: clipText(input, 2000) } : {}),
      ...(diff ? { diff } : {}),
    };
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
      const prev = this.tools.get(id);
      const style = this.cli.argStyle ?? 'standard';
      const hasArgs = u.args !== undefined || u.rawInput !== undefined;
      const hasMeta = hasArgs || u.name !== undefined || (!prev && u.title !== undefined);
      const t = hasMeta ? AcpTurnMapper.tool(u, style) : undefined;
      const status = str(u.status);
      const rawOutText = this.cli.extractOutput && u.rawOutput !== undefined
        ? this.cli.extractOutput(u.rawOutput)
        : u.rawOutput !== undefined
          ? (typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput))
          : '';
      const out = contentText(u.content) || rawOutText;
      const diff = t?.diff || prev?.diff || acpDiff(u.content);
      const tool: DevTool = {
        id,
        name: (u.name !== undefined || !prev || prev.name === 'tool') ? (t?.name ?? prev?.name ?? 'tool') : prev.name,
        summary: (hasArgs ? t?.summary : undefined) || prev?.summary || t?.summary || '',
        textAt: prev?.textAt ?? this.text.length,
        ...(t?.input ? { input: t.input } : prev?.input ? { input: prev.input } : {}),
        ...(diff ? { diff } : {}),
        ...(out ? { output: clipText(out, 2000) } : prev?.output ? { output: prev.output } : {}),
        status: status === 'completed' ? 'done' : status === 'failed' ? 'error' : 'running',
      };
      this.tools.set(id, tool);
      return [{ kind: 'tool', tool: { ...tool } }];
    }
    if (kind === 'usage_update') {
      const next = extractAcpUsage(u);
      const prev = this.usage;
      const inSum = (prev.inputTokens ?? 0) + (next.inputTokens ?? 0);
      const outSum = (prev.outputTokens ?? 0) + (next.outputTokens ?? 0);
      const crSum = (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0);
      const cwSum = (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0);
      const reSum = (prev.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0);
      this.usage = {
        ...prev,
        ...(inSum > 0 ? { inputTokens: inSum } : {}),
        ...(outSum > 0 ? { outputTokens: outSum } : {}),
        ...(crSum > 0 ? { cacheReadTokens: crSum } : {}),
        ...(cwSum > 0 ? { cacheWriteTokens: cwSum } : {}),
        ...(reSum > 0 ? { reasoningTokens: reSum } : {}),
        ...(next.costUsd !== undefined ? { costUsd: next.costUsd } : {}),
        ...(next.contextTokens !== undefined ? { contextTokens: next.contextTokens } : {}),
        ...(next.contextWindow !== undefined ? { contextWindow: next.contextWindow } : {}),
      };
      return [];
    }
    return [];
  }
}

function decodedArg(call: Record<string, unknown>, keys: readonly string[]): string {
  let args: unknown = call.args ?? call.rawInput;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  const obj = rec(args);
  for (const key of keys) {
    let v: unknown = obj[key];
    if (typeof v === 'string' && v.startsWith('"')) { try { v = JSON.parse(v); } catch { /* raw */ } }
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

/** Command line of an ACP execute tool call (supports both agy `CommandLine` and OpenCode/standard `command`/`cmd`). */
export function acpCommand(call: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'standard'): string {
  return argStyle === 'agy'
    ? decodedArg(call, ['CommandLine'])
    : decodedArg(call, ['command', 'cmd', 'CommandLine']);
}

/** Working directory of an ACP execute tool call (`Cwd` for agy, `cwd`/`workdir` for standard ACP). */
export function acpCwd(call: Record<string, unknown>, argStyle: 'agy' | 'standard' = 'standard'): string {
  return argStyle === 'agy'
    ? decodedArg(call, ['Cwd'])
    : decodedArg(call, ['cwd', 'workdir', 'Cwd']);
}

function isOurAxTool(rawName: string, mcp: McpServerSpec | undefined, cli: AcpCliSpec): boolean {
  if (!mcp) return false;
  const fmt = cli.mcpToolName ?? ((server: string, tool: string) => `mcp__${server}__${tool}`);
  return AX_TOOLS.some((tool) => rawName === fmt(mcp.name, tool));
}

export class AcpConnection implements AgentConnection {
  readonly vendor: AcpVendor;
  private readonly cli: AcpCliSpec;
  private peer?: RpcPeer;
  private _ref: string | undefined;
  private _alive = false;
  private turn?: { input: AgentTurnInput; mapper: AcpTurnMapper; cancelled: boolean };
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(vendor: AcpVendor, readonly spec: AgentSpec, private readonly factory: WireFactory = spawnWire) {
    this.vendor = vendor;
    this.cli = acpSpecFor(vendor);
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn; }

  async start(): Promise<void> {
    if ((this.spec.readOnly || this.spec.plan) && !this.cli.supportsReadOnly) {
      throw new Error(`${this.cli.label}는 읽기 전용·플랜 모드를 강제할 수 없어 실행을 차단했어요.`);
    }
    if (!this.spec.bypass && !this.spec.readOnly && !this.spec.plan && !this.cli.supportsAskMode) {
      throw new Error(`${this.cli.label}는 승인(Ask) 모드를 강제할 수 없어 기본 모드에서는 실행을 차단했어요. 전체 권한(bypass) 세션에서만 사용해 주세요.`);
    }
    const bin = resolveAcpBin(this.vendor);
    const args = this.cli.args(this.spec);
    const cliEnv = resolveAcpEnv(this.cli, this.spec);
    const env = cliEnv || this.spec.env
      // Registry security env keys (OPENCODE_PERMISSION, NO_BROWSER, scrubbed COPILOT_ALLOW_ALL) always take precedence.
      ? { ...(this.spec.env ?? {}), ...(cliEnv ?? {}) }
      : undefined;
    const wire = this.factory(bin, args, this.spec.cwd, env);
    const peer = new RpcPeer(wire);
    this.peer = peer;
    this._alive = true;
    let stderrTail = '';
    wire.onExit((_code, stderr) => { this._alive = false; stderrTail = stderr; });
    peer.onNotification((method, params) => {
      if (method !== 'session/update' || params.sessionId !== this._ref) return;
      const t = this.turn;
      if (!t) return; // history replayed by session/load
      for (const ev of t.mapper.map(rec(params.update))) t.input.onEvent(ev);
    });
    peer.onRequest = async (method, params) => {
      if (method === 'session/request_permission') return this.permission(params);
      throw new RpcError(-32601, `${method} is not supported by this client`);
    };
    try {
      const init = rec(await peer.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'ax-devstudio', title: 'AX Dev Studio', version: '1' },
      }, 30_000));
      const caps = rec(init.agentCapabilities);
      const extra = {
        mcpServers: this.spec.mcp && !this.spec.readOnly ? [acpMcpServer(this.spec.mcp)] : [],
        ...(this.spec.attachDir ? { additionalDirectories: [this.spec.attachDir] } : {}),
      };
      if (this.spec.resumeId) {
        const canResume = rec(caps.sessionCapabilities).resume !== undefined;
        await peer.call(canResume ? 'session/resume' : 'session/load', { sessionId: this.spec.resumeId, cwd: this.spec.cwd, ...extra }, 90_000);
        this._ref = this.spec.resumeId;
      } else {
        const res = rec(await peer.call('session/new', { cwd: this.spec.cwd, ...extra }, 90_000));
        this._ref = str(res.sessionId);
      }
      if (!this._ref) throw new Error('세션을 열지 못했어요.');
      if (this.cli.modes) {
        const modeId = this.spec.readOnly || this.spec.plan ? this.cli.modes.plan : this.cli.modes.default;
        try {
          await peer.call('session/set_mode', { sessionId: this._ref, modeId }, 30_000);
        } catch (e) {
          // Ignore -32601 Method Not Found only in normal mode; readOnly/plan must fail closed if the CLI cannot enter plan mode.
          if (this.spec.readOnly || this.spec.plan || !(e instanceof RpcError) || e.code !== -32601) throw e;
        }
      }
      if (this.spec.model.model) {
        try {
          await peer.call('session/set_model', { sessionId: this._ref, modelId: this.spec.model.model }, 30_000);
        } catch (e) {
          if (e instanceof RpcError && e.code === -32601) {
            try {
              await peer.call('session/set_config_option', { sessionId: this._ref, configId: 'model', value: this.spec.model.model }, 30_000);
            } catch (e2) {
              if (!(e2 instanceof RpcError) || e2.code !== -32601) throw e2;
            }
          } else {
            throw e;
          }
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
    const t = { input, mapper: new AcpTurnMapper(this.cli), cancelled: false };
    this.turn = t;
    this.lastUsed = Date.now();
    try {
      const res = rec(await peer.call('session/prompt', { sessionId: this._ref, prompt: [{ type: 'text', text: promptWithImages(input.text, input.images) }] }, 6 * 3600_000));
      const resUsage = extractAcpUsage(res);
      const baseUsage: DevTurnUsage = { ...t.mapper.usage, ...resUsage };
      // `contextTokens` includes cached tokens; for uncached-input vendors (`opencode`, `agy`), subtract cache tokens
      // in the fallback so `estimateUsd` does not double-bill cache hits as both fresh input and cache reads/writes.
      const fallbackInputTokens = baseUsage.inputTokens === undefined && baseUsage.contextTokens
        ? (isUncachedInputVendor(this.vendor)
          ? Math.max(0, baseUsage.contextTokens - (baseUsage.cacheReadTokens ?? 0) - (baseUsage.cacheWriteTokens ?? 0))
          : baseUsage.contextTokens)
        : undefined;
      const mergedUsage: DevTurnUsage = {
        ...baseUsage,
        ...(fallbackInputTokens !== undefined ? { inputTokens: fallbackInputTokens } : {}),
      };
      if (Object.keys(mergedUsage).length) {
        input.onEvent({ kind: 'result', usage: { ...mergedUsage, account: `${this.vendor}-cli` } });
      }
      const stop = str(res.stopReason);
      if (stop === 'cancelled' || t.cancelled) return { ok: false, cancelled: true };
      if (stop === 'refusal') return { ok: false, error: '모델이 이 요청을 거절했어요.' };
      return { ok: true };
    } catch (e) {
      if (Object.keys(t.mapper.usage).length) {
        input.onEvent({ kind: 'result', usage: { ...t.mapper.usage, account: `${this.vendor}-cli` }, isError: true });
      }
      return { ok: false, ...(t.cancelled ? { cancelled: true } : {}), error: clipText((e as Error).message, 1200) };
    } finally {
      if (this.turn === t) this.turn = undefined;
      this.lastUsed = Date.now();
    }
  }

  cancel(): void {
    if (!this.turn || !this._ref) return;
    this.turn.cancelled = true;
    this.peer?.notify('session/cancel', { sessionId: this._ref });
  }

  close(): void {
    this._alive = false;
    this.peer?.wire.close();
  }

  private async permission(p: Record<string, unknown>): Promise<unknown> {
    const options = Array.isArray(p.options) ? (p.options as unknown[]).map(rec) : [];
    const pick = (...kinds: string[]) => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
    const t = this.turn;
    if (!t || t.cancelled) return { outcome: { outcome: 'cancelled' } };
    const call = rec(p.toolCall);
    const style = this.cli.argStyle ?? 'standard';
    const n = AcpTurnMapper.tool(call, style);
    const cmd = acpCommand(call, style);
    const cwd = acpCwd(call, style);
    const locPaths = locationPaths(call.locations);
    // Extract paths from the unclipped raw tool arguments so large file contents cannot truncate filePath out of policy checks.
    // agy double-JSON-encodes string arg values (e.g. TargetFile: "\"/etc/passwd\""), so unquote them before workspace checks.
    const rawArgs = call.args ?? call.rawInput;
    const rawArgsText = rawArgs === undefined ? undefined : (typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs));
    const rawInputPaths = jsonPaths(rawArgsText ?? n.input) ?? [];
    const inputPaths = style === 'agy'
      ? rawInputPaths.map((p) => {
          if (p.startsWith('"') && p.endsWith('"')) {
            try {
              const u = JSON.parse(p);
              if (typeof u === 'string' && u) return u;
            } catch { /* raw */ }
          }
          return p;
        })
      : rawInputPaths;
    const mergedPaths = [...new Set([...locPaths, ...inputPaths])];
    const kind = acpKind(str(call.kind));
    const ask: PermissionAsk = {
      id: str(call.toolCallId) || `perm-${Date.now()}`,
      tool: n.name,
      title: n.summary || str(call.title) || n.name,
      ...(n.input || contentText(call.content) ? { detail: clipText(contentText(call.content) || n.input || '', 1500) } : {}),
      kind,
      ...(kind === 'execute' ? { canRewriteCommand: false } : {}),
      ...(mergedPaths.length ? { paths: mergedPaths } : {}),
      ...(cmd ? { command: cmd } : {}),
      ...(cwd ? { cwd } : {}),
    };
    const ours = !this.spec.readOnly && isOurAxTool(n.raw, this.spec.mcp, this.cli);
    const autoBypass = Boolean(this.spec.bypass && !this.spec.readOnly && !this.spec.plan && !this.cli.bypassFlag);
    const d: PermissionDecision = this.spec.readOnly
      ? 'deny'
      : ours
        ? 'allow'
        : this.spec.plan
          ? 'deny'
          : autoBypass
            ? 'allow_session'
            : await t.input.askPermission(ask).catch(() => 'deny' as const);
    if (t.cancelled) return { outcome: { outcome: 'cancelled' } };
    // Never wider than what the owner chose: "허용" is allow_once only; "이 세션 동안" may fall back to once.
    const opt = d === 'deny' ? pick('reject_once', 'reject_always') : d === 'allow_session' ? pick('allow_always', 'allow_once') : pick('allow_once');
    if (!opt) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: str(opt.optionId) } };
  }
}

/** An ACP stdio MCP server entry (env as name/value pairs). */
export function acpMcpServer(m: McpServerSpec): Record<string, unknown> {
  return { name: m.name, command: m.command, args: m.args, env: Object.entries(m.env).map(([name, value]) => ({ name, value })) };
}
