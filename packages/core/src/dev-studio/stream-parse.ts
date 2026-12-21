/**
 * Normalizes live NDJSON output of coding CLIs (claude, codex, agy, opencode, gemini) into `RunEvent`s.
 */
import { rec, str } from './internal/json-store.js';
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
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const clip = (s: string, n = MAX_IO): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const pos = (n: number | undefined): number | undefined => (n !== undefined && n > 0 ? n : undefined);
const textOf = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => str(rec(b).text)).filter(Boolean).join('\n') : '';
const compactUsage = (u: Partial<Record<keyof DevTurnUsage, number | undefined>>): DevTurnUsage =>
  Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)) as DevTurnUsage;

export class StreamParser {
  private buf = '';
  private text = '';
  private sawDelta = false;
  private context?: number;
  private msgUsage = new Map<string, { in: number; out: number; cr: number; cw: number }>();
  private anonIdx = 0;
  private tools = new Map<string, DevTool>();
  private opencodeUsage?: DevTurnUsage;
  constructor(readonly vendor: Vendor) {}
  get answer(): string { return this.text; }

  partialUsage(): DevTurnUsage | undefined {
    if (!this.msgUsage.size && !this.context) return undefined;
    let i = 0, o = 0, cr = 0, cw = 0;
    for (const u of this.msgUsage.values()) { i += u.in + u.cr + u.cw; o += u.out; cr += u.cr; cw += u.cw; }
    const out = compactUsage({ inputTokens: pos(i), outputTokens: pos(o), cacheReadTokens: pos(cr), cacheWriteTokens: pos(cw), contextTokens: pos(this.context) });
    return Object.keys(out).length ? out : undefined;
  }

  feed(chunk: string): RunEvent[] {
    this.buf += chunk;
    const out: RunEvent[] = [];
    for (let nl = this.buf.indexOf('\n'); nl >= 0; nl = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) out.push(...this.line(line));
    }
    if (this.buf.length > 4_000_000) this.buf = '';
    return out;
  }

  end(): RunEvent[] {
    const rest = this.buf.trim(); this.buf = '';
    const out = rest ? this.line(rest) : [];
    if (this.opencodeUsage && Object.keys(this.opencodeUsage).length) { out.push({ kind: 'result', usage: this.opencodeUsage }); this.opencodeUsage = undefined; }
    return out;
  }

  private line(line: string): RunEvent[] {
    if (line[0] !== '{') return [];
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
    return this.vendor === 'claude' ? this.claude(obj) : this.vendor === 'codex' ? this.codex(obj) : this.vendor === 'opencode' ? this.opencode(obj) : this.vendor === 'gemini' ? this.gemini(obj) : this.agy(obj);
  }

  private delta(text: string): RunEvent[] { if (!text) return []; this.text += text; return [{ kind: 'delta', text }]; }
  private paragraph(): RunEvent[] { return this.text && !this.text.endsWith('\n\n') ? this.delta('\n\n') : []; }
  planText(plan: string): RunEvent[] { return plan.trim() ? [...this.paragraph(), ...this.delta(plan.trim())] : []; }

  private upsert(id: string, patch: Partial<DevTool> & { name?: string }): RunEvent[] {
    const cur = this.tools.get(id) ?? { id, name: patch.name ?? 'tool', summary: '', status: 'running' as const, textAt: this.text.length };
    const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as DevTool;
    this.tools.set(id, next);
    return [{ kind: 'tool', tool: { ...next } }];
  }

  private upsertNorm(kind: 'claude' | 'codex' | 'agy', id: string, rawName: string, input: unknown, extra: Partial<DevTool> = {}): RunEvent[] {
    const t = normalizeTool(kind, id, rawName, input);
    return this.upsert(t.id, { name: t.name, summary: t.summary, input: t.input, diff: t.diff, ...extra });
  }

  private claude(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'system' && o.subtype === 'init' && str(o.session_id)) return [{ kind: 'session', id: str(o.session_id) }];
    if (type === 'rate_limit_event' && o.rate_limit_info) { const r = parseClaudeRateLimitEvent(rec(o.rate_limit_info)); return r ? [{ kind: 'rate_limit', reading: r }] : []; }
    if (type === 'stream_event') {
      const e = rec(o.event);
      if (e.type === 'content_block_start') {
        const b = rec(e.content_block);
        if (b.type === 'text') return this.paragraph();
        if (b.type === 'tool_use' && str(b.id)) return this.upsert(str(b.id), { name: str(b.name), status: 'running' });
      } else if (e.type === 'content_block_delta') {
        const d = rec(e.delta);
        if (d.type === 'text_delta' && typeof d.text === 'string') { this.sawDelta = true; return this.delta(d.text); }
      }
      return [];
    }
    if (type === 'assistant') {
      const out: RunEvent[] = [], msg = rec(o.message), mu = rec(msg.usage);
      const [mIn, mCr, mCw, mOut] = [num(mu.input_tokens) ?? 0, num(mu.cache_read_input_tokens) ?? 0, num(mu.cache_creation_input_tokens) ?? 0, num(mu.output_tokens) ?? 0];
      if (mIn + mCr + mCw + mOut > 0) {
        if (!o.parent_tool_use_id) this.context = mIn + mCr + mCw + mOut;
        const mid = str(msg.id) || `anon-${++this.anonIdx}`, prev = this.msgUsage.get(mid);
        this.msgUsage.set(mid, { in: Math.max(prev?.in ?? 0, mIn), out: Math.max(prev?.out ?? 0, mOut), cr: Math.max(prev?.cr ?? 0, mCr), cw: Math.max(prev?.cw ?? 0, mCw) });
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        const r = rec(b);
        if (r.type === 'text' && typeof r.text === 'string' && !this.sawDelta) out.push(...this.paragraph(), ...this.delta(r.text));
        if (r.type === 'tool_use' && str(r.id)) out.push(...this.upsertNorm('claude', str(r.id), str(r.name), r.input));
      }
      return out;
    }
    if (type === 'user') {
      const out: RunEvent[] = [], content = rec(o.message).content;
      for (const b of Array.isArray(content) ? content : []) {
        const r = rec(b);
        if (r.type === 'tool_result' && this.tools.has(str(r.tool_use_id))) out.push(...this.upsert(str(r.tool_use_id), { output: clip(textOf(r.content)), status: r.is_error === true ? 'error' : 'done' }));
      }
      return out;
    }
    if (type === 'result') {
      const u = rec(o.usage), windows = Object.values(rec(o.modelUsage)).map((m) => num(rec(m).contextWindow) ?? 0);
      const [baseIn, cacheRead, cacheWrite] = [num(u.input_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens)];
      const inputTokens = baseIn !== undefined || cacheRead !== undefined || cacheWrite !== undefined ? (baseIn ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined;
      return [{
        kind: 'result', ...(typeof o.result === 'string' ? { text: o.result } : {}),
        isError: o.is_error === true || (typeof o.subtype === 'string' && o.subtype !== 'success'),
        usage: compactUsage({ inputTokens, outputTokens: num(u.output_tokens), cacheReadTokens: pos(cacheRead), cacheWriteTokens: pos(cacheWrite), costUsd: num(o.total_cost_usd), durationMs: num(o.duration_ms), contextTokens: pos(this.context), contextWindow: pos(windows.length ? Math.max(...windows) : 0) }),
      }];
    }
    return [];
  }

  private codex(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'thread.started' && str(o.thread_id)) return [{ kind: 'session', id: str(o.thread_id) }];
    if (type === 'turn.completed') {
      const u = rec(o.usage);
      return [{ kind: 'result', usage: compactUsage({ inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), cacheReadTokens: pos(num(u.cached_input_tokens)), reasoningTokens: pos(num(u.reasoning_output_tokens)) }) }];
    }
    if (type === 'turn.failed') return [{ kind: 'error', message: str(rec(o.error).message) || 'Codex 실행 실패' }];
    if (type === 'error') return [{ kind: 'error', message: str(o.message) || 'Codex 오류' }];
    if (type !== 'item.started' && type !== 'item.updated' && type !== 'item.completed') return [];
    const item = rec(o.item), [id, itype, done] = [str(item.id), str(item.type), type === 'item.completed'];
    if (itype === 'agent_message') return done ? [...this.paragraph(), ...this.delta(str(item.text))] : [];
    if (itype === 'error') return [{ kind: 'error', message: str(item.message) }];
    if (itype === 'command_execution' || itype === 'file_change' || itype === 'mcp_tool_call' || itype === 'web_search') {
      const failed = str(item.status) === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
      const output = itype === 'command_execution' ? str(item.aggregated_output) : itype === 'mcp_tool_call' ? textOf(rec(item.result).content) : '';
      return this.upsertNorm('codex', id, itype, item, { output: output ? clip(output) : undefined, status: done ? (failed ? 'error' : 'done') : 'running' });
    }
    return [];
  }

  private agy(o: Record<string, unknown>): RunEvent[] {
    const ev = str(o.event);
    if (ev === 'init' && str(o.conversation_id)) return [{ kind: 'session', id: str(o.conversation_id) }];
    if (ev === 'step_update') {
      const s = rec(o.step_update);
      if (str(s.text_delta) && str(s.step_type) === 'agent_response') return this.delta(str(s.text_delta));
      const info = rec(s.tool_info), rawName = str(info.name) || str(s.tool_name), errMsg = str(rec(info.error).message);
      return rawName ? this.upsertNorm('agy', `agy-${String(s.step_index ?? '')}`, rawName, info.parameters, { output: errMsg ? clip(errMsg) : undefined, status: errMsg ? 'error' : str(s.state) === 'DONE' ? 'done' : 'running' }) : [];
    }
    if (ev === 'result') {
      const r = rec(o.result), u = rec(r.usage), [secs, thinking, rawOut] = [num(r.duration_seconds), num(u.thinking_tokens), num(u.output_tokens)];
      return [{
        kind: 'result', ...(str(r.response) ? { text: str(r.response) } : {}),
        isError: !!str(r.status) && str(r.status) !== 'SUCCESS',
        usage: compactUsage({
          inputTokens: num(u.input_tokens), outputTokens: rawOut !== undefined || thinking !== undefined ? (rawOut ?? 0) + (thinking ?? 0) : undefined,
          cacheReadTokens: pos(num(u.cache_read_tokens)), cacheWriteTokens: pos(num(u.cache_creation_tokens) ?? num(u.cache_write_tokens)),
          reasoningTokens: pos(thinking), durationMs: secs !== undefined ? Math.round(secs * 1000) : undefined,
        }),
      }];
    }
    return [];
  }

  private opencode(o: Record<string, unknown>): RunEvent[] {
    const out: RunEvent[] = [], sid = str(o.sessionID) || str(o.sessionId) || str(o.session_id);
    if (sid) out.push({ kind: 'session', id: sid });
    const [type, part] = [str(o.type), rec(o.part)];
    if (type === 'text') { const txt = str(part.text) || str(o.text); if (txt) out.push(...this.delta(txt)); }
    else if (type === 'tool_use') {
      const [name, state] = [str(part.tool) || 'tool', rec(part.state)], st = str(state.status);
      out.push(...this.upsert(str(part.callID) || str(part.id) || `oc-${this.tools.size + 1}`, {
        name, summary: str(state.title) || name, input: state.input !== undefined ? clip(JSON.stringify(state.input)) : undefined,
        output: typeof state.output === 'string' ? clip(state.output) : undefined,
        status: st === 'completed' ? 'done' : st === 'error' || st === 'failed' ? 'error' : 'running',
      }));
    } else if (type === 'step_finish') {
      const tok = rec(part.tokens), cache = rec(tok.cache), acc = this.opencodeUsage ?? {};
      const entries: [keyof DevTurnUsage, number | undefined][] = [
        ['inputTokens', num(tok.input)], ['outputTokens', num(tok.output)],
        ['cacheReadTokens', pos(num(cache.read))], ['cacheWriteTokens', pos(num(cache.write))], ['reasoningTokens', pos(num(tok.reasoning))],
      ];
      for (const [k, v] of entries) if (v !== undefined) (acc as Record<string, number>)[k] = ((acc as Record<string, number>)[k] ?? 0) + v;
      const costUsd = pos(num(part.cost));
      if (costUsd !== undefined) acc.costUsd = Math.round(((acc.costUsd ?? 0) + costUsd) * 1_000_000) / 1_000_000;
      if (Object.keys(acc).length) this.opencodeUsage = acc;
    } else if (type === 'error') out.push({ kind: 'error', message: str(rec(o.error).message) || str(o.message) || 'OpenCode 실행 실패' });
    return out;
  }

  private gemini(o: Record<string, unknown>): RunEvent[] {
    const type = str(o.type);
    if (type === 'init' && str(o.session_id)) return [{ kind: 'session', id: str(o.session_id) }];
    if (type === 'message' && str(o.role) === 'assistant' && str(o.content)) return this.delta(str(o.content));
    if (type === 'result') {
      const s = rec(o.stats);
      return [{ kind: 'result', ...(str(o.response) ? { text: str(o.response) } : {}), isError: str(o.status) === 'error', usage: compactUsage({ inputTokens: num(s.input_tokens), outputTokens: num(s.output_tokens), durationMs: num(s.duration_ms) }) }];
    }
    return type === 'error' ? [{ kind: 'error', message: str(o.message) || 'Gemini CLI 오류' }] : [];
  }
}

export function mergeClaudeRateLimit(prev: DevRateLimitReading | undefined, next: DevRateLimitReading): DevRateLimitReading {
  if (!prev) return next;
  const [prevMs, nextMs] = [Date.parse(prev.at), Date.parse(next.at)];
  const prevNewer = Number.isFinite(prevMs) && Number.isFinite(nextMs) ? prevMs > nextMs : prev.at > next.at;
  const [newer, older] = prevNewer ? [prev, next] : [next, prev];
  const refMs = Number.isFinite(prevNewer ? prevMs : nextMs) ? (prevNewer ? prevMs : nextMs) : Date.now();
  const unexpired = (w: DevRateLimitWindow | undefined) => w && typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > refMs ? w : undefined;
  const [status, fiveHour, sevenDay] = [newer.status ?? older.status, newer.fiveHour ?? unexpired(older.fiveHour), newer.sevenDay ?? unexpired(older.sevenDay)];
  return { ...newer, ...(status ? { status } : {}), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), raw: newer.raw };
}

export function parseClaudeRateLimitEvent(info: Record<string, unknown>, at = new Date().toISOString()): DevRateLimitReading | null {
  const w = rec(info.unifiedWindows);
  const win = (raw: unknown): DevRateLimitWindow | undefined => {
    const r = rec(raw), u = num(r.utilization), resets = pos(num(r.resetsAt));
    return u === undefined ? undefined : { utilization: u, ...(resets !== undefined ? { resetsAt: resets } : {}) };
  };
  const [topWin, kind] = [win(info), str(info.rateLimitType)];
  const [fiveHour, sevenDay, status] = [win(w.five_hour) ?? (kind === 'five_hour' ? topWin : undefined), win(w.seven_day) ?? (kind === 'seven_day' ? topWin : undefined), str(info.status) || undefined];
  return fiveHour || sevenDay || status ? { vendor: 'claude', ...(status ? { status } : {}), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), raw: info, at } : null;
}
