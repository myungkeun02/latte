/**
 * Turns the live JSON output of a coding CLI run into normalized run events:
 *   - claude `-p … --output-format stream-json --verbose --include-partial-messages`
 *   - codex  `exec --json`
 *   - agy    `--print … --output-format stream-json`
 * Lines are buffered across chunks; anything that is not a JSON object is ignored.
 */
import { normalizeTool } from './parsers.js';
import type { DevRateLimitReading, DevRateLimitWindow, DevTool, DevTurnUsage, Vendor } from './types.js';

export type RunEvent =
  | { kind: 'session'; id: string }
  | { kind: 'delta'; text: string }
  | { kind: 'tool'; tool: DevTool }
  | { kind: 'result'; text?: string; usage?: DevTurnUsage; isError?: boolean }
  | { kind: 'rate_limit'; reading: DevRateLimitReading }
  | { kind: 'error'; message: string };

const MAX_IO = 2_000;

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function clip(s: string, n = MAX_IO): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => str(rec(b).text)).filter(Boolean).join('\n');
}

export class StreamParser {
  private buf = '';
  private text = '';
  private sawDelta = false;
  /** claude: what the last model call filled (input + cache + output), the current context size. */
  private context?: number;
  /** claude: per-message usage deduplicated by message id, as fallback when a turn stops before `result`. */
  private msgUsage = new Map<string, { in: number; out: number; cr: number; cw: number }>();
  private anonIdx = 0;
  private tools = new Map<string, DevTool>();
  /** opencode: cumulative token/cost usage across all `step_finish` frames, emitted once in `end()`. */
  private opencodeUsage?: DevTurnUsage;

  constructor(readonly vendor: Vendor) {}

  /** The answer text accumulated so far. */
  get answer(): string {
    return this.text;
  }

  /** Usage accumulated from intermediate assistant messages (used if the turn aborts before `result`). */
  partialUsage(): DevTurnUsage | undefined {
    if (!this.msgUsage.size && !this.context) return undefined;
    let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
    for (const u of this.msgUsage.values()) {
      inputTokens += u.in + u.cr + u.cw;
      outputTokens += u.out;
      cacheReadTokens += u.cr;
      cacheWriteTokens += u.cw;
    }
    const out: DevTurnUsage = {
      ...(inputTokens > 0 ? { inputTokens } : {}),
      ...(outputTokens > 0 ? { outputTokens } : {}),
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(this.context ? { contextTokens: this.context } : {}),
    };
    return Object.keys(out).length ? out : undefined;
  }

  feed(chunk: string): RunEvent[] {
    this.buf += chunk;
    const out: RunEvent[] = [];
    let nl = this.buf.indexOf('\n');
    while (nl >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) out.push(...this.line(line));
      nl = this.buf.indexOf('\n');
    }
    // a runaway line without newline must not grow forever
    if (this.buf.length > 4_000_000) this.buf = '';
    return out;
  }

  /** Flushes a final line without trailing newline, plus any accumulated multi-step usage (OpenCode). */
  end(): RunEvent[] {
    const rest = this.buf.trim();
    this.buf = '';
    const out = rest ? this.line(rest) : [];
    if (this.opencodeUsage && Object.keys(this.opencodeUsage).length) {
      out.push({ kind: 'result', usage: this.opencodeUsage });
      this.opencodeUsage = undefined;
    }
    return out;
  }

  private line(line: string): RunEvent[] {
    if (line[0] !== '{') return [];
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
    if (this.vendor === 'claude') return this.claude(obj);
    if (this.vendor === 'codex') return this.codex(obj);
    if (this.vendor === 'opencode') return this.opencode(obj);
    if (this.vendor === 'gemini') return this.gemini(obj);
    return this.agy(obj);
  }

  private delta(text: string): RunEvent[] {
    if (!text) return [];
    this.text += text;
    return [{ kind: 'delta', text }];
  }

  /** Starts a new paragraph when a fresh text block begins after earlier text. */
  private paragraph(): RunEvent[] {
    return this.text && !this.text.endsWith('\n\n') ? this.delta('\n\n') : [];
  }

  /** A plan the agent handed over in a tool call (claude ExitPlanMode in plan mode): shown as answer text. */
  planText(plan: string): RunEvent[] {
    return plan.trim() ? [...this.paragraph(), ...this.delta(plan.trim())] : [];
  }

  private upsert(id: string, patch: Partial<DevTool> & { name?: string }): RunEvent[] {
    const cur = this.tools.get(id) ?? { id, name: patch.name ?? 'tool', summary: '', status: 'running' as const, textAt: this.text.length };
    const next: DevTool = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as DevTool;
    this.tools.set(id, next);
    return [{ kind: 'tool', tool: { ...next } }];
  }

  private claude(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'system' && o.subtype === 'init' && str(o.session_id)) return [{ kind: 'session', id: str(o.session_id) }];
    if (type === 'rate_limit_event' && o.rate_limit_info) {
      const reading = parseClaudeRateLimitEvent(rec(o.rate_limit_info));
      if (!reading) return [];
      // Emit individual per-event reading; DevRunner.recordRateLimit handles in-memory window merging so DB persistence never re-stamps stale windows.
      return [{ kind: 'rate_limit', reading }];
    }
    if (type === 'stream_event') {
      const e = rec(o.event);
      if (e.type === 'content_block_start') {
        const block = rec(e.content_block);
        if (block.type === 'text') return this.paragraph();
        if (block.type === 'tool_use' && str(block.id)) return this.upsert(str(block.id), { name: str(block.name), status: 'running' });
        return [];
      }
      if (e.type === 'content_block_delta') {
        const d = rec(e.delta);
        if (d.type === 'text_delta' && typeof d.text === 'string') {
          this.sawDelta = true;
          return this.delta(d.text);
        }
      }
      return [];
    }
    if (type === 'assistant') {
      const out: RunEvent[] = [];
      const msg = rec(o.message);
      const mu = rec(msg.usage);
      const mIn = num(mu.input_tokens) ?? 0;
      const mCr = num(mu.cache_read_input_tokens) ?? 0;
      const mCw = num(mu.cache_creation_input_tokens) ?? 0;
      const mOut = num(mu.output_tokens) ?? 0;
      const ctx = mIn + mCr + mCw + mOut;
      if (ctx > 0) {
        if (!o.parent_tool_use_id) this.context = ctx;
        const mid = str(msg.id) || `anon-${++this.anonIdx}`;
        const prev = this.msgUsage.get(mid);
        this.msgUsage.set(mid, {
          in: Math.max(prev?.in ?? 0, mIn),
          out: Math.max(prev?.out ?? 0, mOut),
          cr: Math.max(prev?.cr ?? 0, mCr),
          cw: Math.max(prev?.cw ?? 0, mCw),
        });
      }
      const content = Array.isArray(msg.content) ? (msg.content as unknown[]) : [];
      for (const b of content) {
        const r = rec(b);
        if (r.type === 'text' && typeof r.text === 'string' && !this.sawDelta) out.push(...this.paragraph(), ...this.delta(r.text));
        if (r.type === 'tool_use' && str(r.id)) {
          const t = normalizeTool('claude', str(r.id), str(r.name), r.input);
          out.push(...this.upsert(t.id, { name: t.name, summary: t.summary, ...(t.input ? { input: t.input } : {}), ...(t.diff ? { diff: t.diff } : {}) }));
        }
      }
      return out;
    }
    if (type === 'user') {
      const out: RunEvent[] = [];
      const content = rec(o.message).content;
      if (Array.isArray(content)) {
        for (const b of content) {
          const r = rec(b);
          if (r.type === 'tool_result' && this.tools.has(str(r.tool_use_id))) {
            out.push(...this.upsert(str(r.tool_use_id), { output: clip(textOf(r.content)), status: r.is_error === true ? 'error' : 'done' }));
          }
        }
      }
      return out;
    }
    if (type === 'result') {
      const u = rec(o.usage);
      const windows = Object.values(rec(o.modelUsage)).map((m) => num(rec(m).contextWindow) ?? 0);
      const contextWindow = windows.length ? Math.max(...windows) : 0;
      const baseIn = num(u.input_tokens);
      const cacheRead = num(u.cache_read_input_tokens);
      const cacheWrite = num(u.cache_creation_input_tokens);
      const totalIn = baseIn !== undefined || cacheRead !== undefined || cacheWrite !== undefined
        ? (baseIn ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : undefined;
      return [{
        kind: 'result',
        ...(typeof o.result === 'string' ? { text: o.result } : {}),
        isError: o.is_error === true || (typeof o.subtype === 'string' && o.subtype !== 'success'),
        usage: {
          ...(totalIn !== undefined ? { inputTokens: totalIn } : {}),
          ...(num(u.output_tokens) !== undefined ? { outputTokens: num(u.output_tokens) } : {}),
          ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
          ...(num(o.total_cost_usd) !== undefined ? { costUsd: num(o.total_cost_usd) } : {}),
          ...(num(o.duration_ms) !== undefined ? { durationMs: num(o.duration_ms) } : {}),
          ...(this.context ? { contextTokens: this.context } : {}),
          ...(contextWindow > 0 ? { contextWindow } : {}),
        },
      }];
    }
    return [];
  }

  private codex(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'thread.started' && str(o.thread_id)) return [{ kind: 'session', id: str(o.thread_id) }];
    if (type === 'turn.completed') {
      const u = rec(o.usage);
      const cacheRead = num(u.cached_input_tokens);
      const reasoning = num(u.reasoning_output_tokens);
      return [{
        kind: 'result',
        usage: {
          ...(num(u.input_tokens) !== undefined ? { inputTokens: num(u.input_tokens) } : {}),
          ...(num(u.output_tokens) !== undefined ? { outputTokens: num(u.output_tokens) } : {}),
          ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
        },
      }];
    }
    if (type === 'turn.failed') return [{ kind: 'error', message: str(rec(o.error).message) || 'Codex 실행 실패' }];
    if (type === 'error') return [{ kind: 'error', message: str(o.message) || 'Codex 오류' }];
    if (type !== 'item.started' && type !== 'item.updated' && type !== 'item.completed') return [];
    const item = rec(o.item);
    const id = str(item.id);
    const itype = str(item.type);
    const done = type === 'item.completed';
    if (itype === 'agent_message') return done ? [...this.paragraph(), ...this.delta(str(item.text))] : [];
    if (itype === 'error') return [{ kind: 'error', message: str(item.message) }];
    if (itype === 'command_execution' || itype === 'file_change' || itype === 'mcp_tool_call' || itype === 'web_search') {
      const t = normalizeTool('codex', id, itype, item);
      const failed = str(item.status) === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
      const output = itype === 'command_execution' ? str(item.aggregated_output) : itype === 'mcp_tool_call' ? textOf(rec(item.result).content) : '';
      return this.upsert(id, {
        name: t.name, summary: t.summary, ...(t.input ? { input: t.input } : {}), ...(t.diff ? { diff: t.diff } : {}),
        ...(output ? { output: clip(output) } : {}),
        status: done ? (failed ? 'error' : 'done') : 'running',
      });
    }
    return [];
  }

  private agy(o: Record<string, unknown>): RunEvent[] {
    const ev = str(o.event);
    if (ev === 'init' && str(o.conversation_id)) return [{ kind: 'session', id: str(o.conversation_id) }];
    if (ev === 'step_update') {
      const s = rec(o.step_update);
      if (str(s.text_delta) && str(s.step_type) === 'agent_response') return this.delta(str(s.text_delta));
      const info = rec(s.tool_info);
      if (str(s.tool_name) || str(info.name)) {
        const id = `agy-${String(s.step_index ?? '')}`;
        const t = normalizeTool('agy', id, str(info.name) || str(s.tool_name), info.parameters);
        const err = rec(info.error);
        const state = str(s.state);
        return this.upsert(id, {
          name: t.name, summary: t.summary, ...(t.input ? { input: t.input } : {}), ...(t.diff ? { diff: t.diff } : {}),
          ...(str(err.message) ? { output: clip(str(err.message)) } : {}),
          status: str(err.message) ? 'error' : state === 'DONE' ? 'done' : 'running',
        });
      }
      return [];
    }
    if (ev === 'result') {
      const r = rec(o.result);
      const u = rec(r.usage);
      const secs = num(r.duration_seconds);
      const thinking = num(u.thinking_tokens);
      const rawOut = num(u.output_tokens);
      const outTotal = rawOut !== undefined || thinking !== undefined ? (rawOut ?? 0) + (thinking ?? 0) : undefined;
      const cacheRead = num(u.cache_read_tokens);
      const cacheWrite = num(u.cache_creation_tokens) ?? num(u.cache_write_tokens);
      return [{
        kind: 'result',
        ...(str(r.response) ? { text: str(r.response) } : {}),
        isError: !!str(r.status) && str(r.status) !== 'SUCCESS',
        usage: {
          ...(num(u.input_tokens) !== undefined ? { inputTokens: num(u.input_tokens) } : {}),
          ...(outTotal !== undefined ? { outputTokens: outTotal } : {}),
          ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
          ...(thinking !== undefined && thinking > 0 ? { reasoningTokens: thinking } : {}),
          ...(secs !== undefined ? { durationMs: Math.round(secs * 1000) } : {}),
        },
      }];
    }
    return [];
  }

  /** `opencode run --format json` NDJSON events (`text`, `tool_use`, `step_finish`, `error`). */
  private opencode(o: Record<string, unknown>): RunEvent[] {
    const out: RunEvent[] = [];
    const sid = str(o.sessionID) || str(o.sessionId) || str(o.session_id);
    if (sid) out.push({ kind: 'session', id: sid });
    const type = str(o.type);
    const part = rec(o.part);
    if (type === 'text') {
      const txt = str(part.text) || str(o.text);
      if (txt) out.push(...this.delta(txt));
      return out;
    }
    if (type === 'tool_use') {
      const id = str(part.callID) || str(part.id) || `oc-${this.tools.size + 1}`;
      const name = str(part.tool) || 'tool';
      const state = rec(part.state);
      const st = str(state.status);
      const input = state.input !== undefined ? JSON.stringify(state.input) : undefined;
      const output = typeof state.output === 'string' ? state.output : undefined;
      out.push(...this.upsert(id, {
        name,
        summary: str(state.title) || name,
        ...(input ? { input: clip(input) } : {}),
        ...(output ? { output: clip(output) } : {}),
        status: st === 'completed' ? 'done' : st === 'error' || st === 'failed' ? 'error' : 'running',
      }));
      return out;
    }
    if (type === 'step_finish') {
      const tok = rec(part.tokens);
      const cache = rec(tok.cache);
      const inputTokens = num(tok.input);
      const outputTokens = num(tok.output);
      const cacheReadTokens = num(cache.read);
      const cacheWriteTokens = num(cache.write);
      const reasoningTokens = num(tok.reasoning);
      const costUsd = num(part.cost);
      const acc = this.opencodeUsage ?? {};
      if (inputTokens !== undefined) acc.inputTokens = (acc.inputTokens ?? 0) + inputTokens;
      if (outputTokens !== undefined) acc.outputTokens = (acc.outputTokens ?? 0) + outputTokens;
      if (cacheReadTokens !== undefined && cacheReadTokens > 0) acc.cacheReadTokens = (acc.cacheReadTokens ?? 0) + cacheReadTokens;
      if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) acc.cacheWriteTokens = (acc.cacheWriteTokens ?? 0) + cacheWriteTokens;
      if (reasoningTokens !== undefined && reasoningTokens > 0) acc.reasoningTokens = (acc.reasoningTokens ?? 0) + reasoningTokens;
      if (costUsd !== undefined && costUsd > 0) acc.costUsd = Math.round(((acc.costUsd ?? 0) + costUsd) * 1_000_000) / 1_000_000;
      if (Object.keys(acc).length) this.opencodeUsage = acc;
      return out;
    }
    if (type === 'error') {
      out.push({ kind: 'error', message: str(rec(o.error).message) || str(o.message) || 'OpenCode 실행 실패' });
      return out;
    }
    return out;
  }

  /** `gemini -p ... --output-format stream-json` NDJSON events. */
  private gemini(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'init' && str(o.session_id)) return [{ kind: 'session', id: str(o.session_id) }];
    if (type === 'message' && str(o.role) === 'assistant' && str(o.content)) {
      return this.delta(str(o.content));
    }
    if (type === 'result') {
      const stats = rec(o.stats);
      const inputTokens = num(stats.input_tokens);
      const outputTokens = num(stats.output_tokens);
      const durationMs = num(stats.duration_ms);
      return [{
        kind: 'result',
        ...(str(o.response) ? { text: str(o.response) } : {}),
        isError: str(o.status) === 'error',
        usage: {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      }];
    }
    if (type === 'error') return [{ kind: 'error', message: str(o.message) || 'Gemini CLI 오류' }];
    return [];
  }
}

/**
 * Merges multiple Claude `rate_limit_event` readings without dropping earlier unexpired windows.
 * Orders out-of-order inputs by `at` and carries windows from the older reading only when `resetsAt`
 * is still strictly in the future relative to the newer reading's `at`.
 */
export function mergeClaudeRateLimit(prev: DevRateLimitReading | undefined, next: DevRateLimitReading): DevRateLimitReading {
  if (!prev) return next;
  const prevMs = Date.parse(prev.at);
  const nextMs = Date.parse(next.at);
  const prevNewer = Number.isFinite(prevMs) && Number.isFinite(nextMs) ? prevMs > nextMs : prev.at > next.at;
  const [newer, older] = prevNewer ? [prev, next] : [next, prev];
  const newerMs = prevNewer ? prevMs : nextMs;
  const refMs = Number.isFinite(newerMs) ? newerMs : Date.now();
  const unexpired = (w: DevRateLimitWindow | undefined): DevRateLimitWindow | undefined =>
    w && typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > refMs ? w : undefined;
  // Take status/raw from the newer event so recovery after a transient rejected event is reflected immediately.
  const status = newer.status ?? older.status;
  const fiveHour = newer.fiveHour ?? unexpired(older.fiveHour);
  const sevenDay = newer.sevenDay ?? unexpired(older.sevenDay);
  return {
    ...newer,
    ...(status ? { status } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    raw: newer.raw,
  };
}

/** Parses a Claude `rate_limit_event.rate_limit_info` object into a normalized DevRateLimitReading. */
export function parseClaudeRateLimitEvent(info: Record<string, unknown>, at = new Date().toISOString()): DevRateLimitReading | null {
  const w = rec(info.unifiedWindows);
  const win = (raw: unknown): DevRateLimitWindow | undefined => {
    const r = rec(raw);
    const u = num(r.utilization);
    if (u === undefined) return undefined;
    const resets = num(r.resetsAt);
    return { utilization: u, ...(resets !== undefined && resets > 0 ? { resetsAt: resets } : {}) };
  };
  const topWin = win(info);
  const kind = str(info.rateLimitType);
  const fiveHour = win(w.five_hour) ?? (kind === 'five_hour' ? topWin : undefined);
  const sevenDay = win(w.seven_day) ?? (kind === 'seven_day' ? topWin : undefined);
  const status = str(info.status) || undefined;
  if (!fiveHour && !sevenDay && !status) return null;
  return {
    vendor: 'claude',
    ...(status ? { status } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    raw: info,
    at,
  };
}
