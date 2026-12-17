/**
 * Pure transcript reducers for the three desktop coding CLIs (no I/O, unit-tested with fixtures):
 *   - Claude Code  ~/.claude/projects/<proj>/<session>.jsonl
 *   - Codex        ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *   - Antigravity  ~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/transcript.jsonl
 *                  and ~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl
 *
 * Every reducer folds one parsed JSONL object at a time into a small serializable `ScanState` (summary: title, counts,
 * last line, cwd …) and, when asked, the full `DevTurn[]` transcript. The summary state is what the scanner caches per
 * file together with the byte offset it has read up to, so an append-only session file is only read once.
 */
import type { DevTool, DevTurn, DevTurnUsage, Vendor } from './types.js';

export type TranscriptKind = 'claude' | 'codex' | 'agy';

export interface UsageBucket {
  /** Newest parseable ISO timestamp folded into this UTC-hour + model bucket. */
  at: string;
  /** Normalized dev model id (e.g. `agy:gemini-4-neon-high`). */
  model: string;
  /** Count of model steps/turns folded into this bucket. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface ScanState {
  kind: TranscriptKind;
  externalId: string;
  cwd: string;
  branch: string;
  remote: string;
  /** dev model id, e.g. 'claude:opus', 'codex:gpt-6-astra', 'agy:gemini-4-neon-high'. */
  model: string;
  title: string;
  firstUser: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastLine: string;
  /** 'user' | 'assistant' | 'system' | '' — role of the open (last) turn, so assistant chunks merge into one turn. */
  openRole: string;
  /** Antigravity has no cwd: the first absolute path a tool touched. */
  pathHint: string;
  /** Claude Code `entrypoint` (cli, claude-desktop, sdk-cli…) / Codex `originator` (codex_exec, Codex Desktop…). */
  entrypoint?: string;
  /** Codex sub-agent thread: its parent thread id (session_meta.parent_thread_id). */
  parentRef?: string;
  /** Sub-agent nickname / role. */
  agentName?: string;
  /** Claude sub-agent transcripts (every line isSidechain): read them instead of skipping. */
  sidechain?: boolean;
  /** Claude Code: `derived-from` record indicates this session was spawned as a subprocess (e.g. `claude -p`). */
  derivedSubprocess?: boolean;
  /** Claude Code: `entrypointInherited === true` (`claude -p` launched inside Claude Desktop/CLI inheriting its entrypoint). */
  entrypointInherited?: boolean;
  /** Claude Code: at least one user turn had `turnOrigin === 'sdk'`. */
  sawSdkTurn?: boolean;
  /** Claude Code: at least one user turn had `turnOrigin === 'human'` or `'host_synthetic'`. */
  sawHumanTurn?: boolean;
  /** Only the head was read (an AX-internal run): counts are not complete. */
  partial?: boolean;
  /**
   * The transcript ends mid-turn (a message, a tool call or a tool result after the last answer text): the session
   * is still working when the transcript's newest entry is also fresh (`externalSummary`). False after an answer,
   * an interruption, `continued-in`, or `cost-state`.
   */
  working?: boolean;
  /** Newest parseable entry timestamp seen anywhere in the transcript (ISO string), including non-turn records. */
  lastEntryAt?: string;
  /** Claude Code: newer session id from a `continued-in` handoff record (cleared if the session later resumes). */
  continuedIn?: string;
  /** Aggregated token usage across the transcript (incrementally updated as lines arrive). */
  usage?: DevTurnUsage;
  /** Claude: last assistant message.id folded into `usage` (prevents double-counting multi-block lines). */
  lastUsageMsgId?: string;
  lastUsageMsg?: { in: number; out: number; cr: number; cw: number };
  /** Codex: last cumulative total_token_usage seen (for computing deltas across token_count lines). */
  lastCodexTotal?: { in: number; out: number; cr: number; re: number };
  /** Antigravity: highest contiguous step_index folded (high-watermark) plus out-of-order steps above it, bounding cache size. */
  agyStepWatermark?: number;
  seenAgyTokenSteps?: number[];
  /** Per-(UTC hour, model) usage buckets for accurate multi-day windowing, model splits, and turn counts. */
  usageBuckets?: Record<string, UsageBucket>;
}

const MAX_TEXT = 20_000;
/** The system note an interrupted Claude turn becomes. */
const INTERRUPTED_NOTE = '사용자가 중단했어요.';
const MAX_TOOL_IO = 2_000;

export function emptyState(kind: TranscriptKind, externalId = ''): ScanState {
  return {
    kind, externalId, cwd: '', branch: '', remote: '', model: '', title: '', firstUser: '',
    createdAt: '', updatedAt: '', turnCount: 0, lastLine: '', openRole: '', pathHint: '',
  };
}

const vendorOf: Record<TranscriptKind, Vendor> = { claude: 'claude', codex: 'codex', agy: 'agy' };

function oneLine(s: string, n = 100): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, n);
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function addUsageDelta(target: DevTurnUsage, d: { in: number; out: number; cr: number; cw: number; re?: number }): void {
  if (d.in > 0) target.inputTokens = (target.inputTokens ?? 0) + d.in;
  if (d.out > 0) target.outputTokens = (target.outputTokens ?? 0) + d.out;
  if (d.cr > 0) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + d.cr;
  if (d.cw > 0) target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + d.cw;
  if ((d.re ?? 0) > 0) target.reasoningTokens = (target.reasoningTokens ?? 0) + (d.re ?? 0);
}

/** Builds turns (optional) and keeps the summary counters in `state` consistent with them. */
export class TurnBuilder {
  readonly turns: DevTurn[] | null;
  private toolIndex = new Map<string, DevTool>();

  constructor(readonly state: ScanState, keepTurns: boolean) {
    this.turns = keepTurns ? [] : null;
  }

  /** Records the newest parseable entry timestamp seen anywhere in the transcript (including non-turn records). */
  noteEntry(at: string): void {
    if (!at) return;
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return;
    const cur = this.state.lastEntryAt ? Date.parse(this.state.lastEntryAt) : NaN;
    if (!Number.isFinite(cur) || ms > cur) this.state.lastEntryAt = at;
  }

  private touch(at: string): void {
    if (!at) return;
    this.noteEntry(at);
    if (!this.state.createdAt) this.state.createdAt = at;
    if (!this.state.updatedAt || at > this.state.updatedAt) this.state.updatedAt = at;
  }

  private open(): DevTurn | undefined {
    return this.turns?.at(-1);
  }

  user(id: string, text: string, at: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.touch(at);
    if (!this.state.firstUser) this.state.firstUser = oneLine(clean, 72);
    this.state.turnCount += 1;
    this.state.openRole = 'user';
    this.state.working = true;
    delete this.state.continuedIn;
    this.state.lastLine = oneLine(clean);
    this.turns?.push({ id, role: 'user', text: clip(clean, MAX_TEXT), at, status: 'done' });
  }

  system(id: string, text: string, at: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.touch(at);
    this.state.turnCount += 1;
    this.state.openRole = 'system';
    // the owner stopped it: nothing runs any more
    if (clean === INTERRUPTED_NOTE) this.state.working = false;
    this.turns?.push({ id, role: 'system', text: clip(clean, 600), at, status: 'done' });
  }

  private ensureAssistant(id: string, at: string, model: string): DevTurn | undefined {
    if (this.state.openRole !== 'assistant') {
      this.state.turnCount += 1;
      this.state.openRole = 'assistant';
      const turn: DevTurn = { id, role: 'assistant', model: model || this.state.model, vendor: vendorOf[this.state.kind], text: '', at, status: 'done', tools: [] };
      this.turns?.push(turn);
      return turn;
    }
    const cur = this.open();
    if (cur) cur.at = at || cur.at;
    return cur;
  }

  assistantText(id: string, text: string, at: string, model = ''): void {
    const clean = text.trim();
    if (!clean) return;
    this.touch(at);
    const turn = this.ensureAssistant(id, at, model);
    this.state.working = false;
    delete this.state.continuedIn;
    this.state.lastLine = oneLine(clean);
    if (turn) turn.text = clip(turn.text ? `${turn.text}\n\n${clean}` : clean, MAX_TEXT);
  }

  toolUse(toolId: string, name: string, input: unknown, at: string, model = ''): void {
    this.touch(at);
    this.state.working = true;
    delete this.state.continuedIn;
    const turn = this.ensureAssistant(`t-${toolId}`, at, model);
    const tool = normalizeTool(this.state.kind, toolId, name, input);
    if (!this.state.pathHint && tool.pathHint) this.state.pathHint = tool.pathHint;
    if (!turn) {
      if (!this.state.lastLine) this.state.lastLine = oneLine(`${tool.name} ${tool.summary}`);
      return;
    }
    const t: DevTool = { id: tool.id, name: tool.name, summary: tool.summary, ...(tool.input ? { input: tool.input } : {}), ...(tool.diff ? { diff: tool.diff } : {}), status: 'running', textAt: turn.text.length };
    (turn.tools ??= []).push(t);
    this.toolIndex.set(toolId, t);
  }

  /** Records token usage delta into `state.usage`, optional hourly/model `usageBuckets`, and the currently open assistant turn (if kept). */
  recordUsage(d: {
    in: number;
    out: number;
    cr: number;
    cw: number;
    re?: number;
    contextTokens?: number;
    contextWindow?: number;
    at?: string;
    model?: string;
    countTurn?: boolean;
  }): void {
    const hasTokens = d.in > 0 || d.out > 0 || d.cr > 0 || d.cw > 0 || (d.re ?? 0) > 0;
    if (!hasTokens && !d.contextTokens && !d.contextWindow) return;
    const sUsage = (this.state.usage ??= {});
    addUsageDelta(sUsage, d);
    if (d.contextTokens) sUsage.contextTokens = d.contextTokens;
    if (d.contextWindow) sUsage.contextWindow = d.contextWindow;
    if (hasTokens && d.at) {
      const ms = Date.parse(d.at);
      if (Number.isFinite(ms)) {
        const atIso = new Date(ms).toISOString();
        const hourKey = atIso.slice(0, 13);
        const model = d.model || this.state.model || '';
        const key = `${hourKey}|${model}`;
        const buckets = (this.state.usageBuckets ??= {});
        const curBucket = buckets[key] ?? {
          at: atIso,
          model,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        };
        if (atIso > curBucket.at) curBucket.at = atIso;
        if (d.countTurn !== false) curBucket.turns += 1;
        curBucket.inputTokens += Math.max(0, d.in);
        curBucket.outputTokens += Math.max(0, d.out);
        curBucket.cacheReadTokens += Math.max(0, d.cr);
        curBucket.cacheWriteTokens += Math.max(0, d.cw);
        curBucket.reasoningTokens += Math.max(0, d.re ?? 0);
        buckets[key] = curBucket;
      }
    }
    const cur = this.open();
    if (cur && cur.role === 'assistant') {
      const tUsage = (cur.usage ??= {});
      addUsageDelta(tUsage, d);
      if (d.contextTokens) tUsage.contextTokens = d.contextTokens;
      if (d.contextWindow) tUsage.contextWindow = d.contextWindow;
    }
  }

  /** Marks a tool call as the launch of a sub-agent (detail: `subagentId`, open with `&subagent=`). */
  linkSubagent(toolId: string, agentId: string): void {
    const t = this.toolIndex.get(toolId) ?? this.turns?.flatMap((x) => x.tools ?? []).find((x) => x.id === toolId);
    if (t) t.subagentId = agentId;
  }

  toolResult(toolId: string, output: string, isError: boolean): void {
    // the agent reads the result and goes on
    this.state.working = true;
    delete this.state.continuedIn;
    const t = this.toolIndex.get(toolId);
    if (!t) return;
    if (output) t.output = clip(output, MAX_TOOL_IO);
    t.status = isError ? 'error' : 'done';
    this.toolIndex.delete(toolId);
  }

  /** Antigravity: tool outputs come as separate steps in call order. */
  nextToolOutput(output: string): void {
    this.state.working = true;
    const first = this.toolIndex.entries().next();
    if (first.done) return;
    this.toolResult(first.value[0], output, false);
  }

  /** Marks leftover running tools done (a transcript read after the fact never streams their end). */
  finish(): void {
    for (const t of this.toolIndex.values()) t.status = 'done';
    this.toolIndex.clear();
  }
}

// ---- tool normalization ----

const SUBSESSION_TOOL = /(?:^|[._])propose_subsession$/;
const CONSULT_TOOL = /(?:^|[._])consult_agent$/;

// ---- edit diffs (shown as colored changed lines in the apps) ----

const MAX_DIFF = 12_000;
const MAX_DIFF_LINES = 400;

function capDiff(lines: string[]): string {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (out.length >= MAX_DIFF_LINES || size + l.length > MAX_DIFF) { out.push(' …'); break; }
    out.push(l);
    size += l.length + 1;
  }
  return out.join('\n');
}

/** Changed lines between two texts: common head/tail kept as up to 2 context lines, the middle as -/+ (LCS when small). */
export function lineDiff(oldText: string, newText: string, path?: string): string {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  if (!am.length && !bm.length) return '';
  const out: string[] = path ? [`@@ ${path}`] : [];
  for (const l of a.slice(Math.max(0, head - 2), head)) out.push(` ${l}`);
  if (am.length * bm.length <= 40_000) {
    // LCS table over the changed middle
    const n = am.length, m = bm.length;
    const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = am[i] === bm[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) { out.push(` ${am[i]}`); i++; j++; }
      else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) { out.push(`-${am[i]}`); i++; }
      else { out.push(`+${bm[j]}`); j++; }
    }
  } else {
    for (const l of am) out.push(`-${l}`);
    for (const l of bm) out.push(`+${l}`);
  }
  for (const l of a.slice(a.length - tail, Math.min(a.length, a.length - tail + 2))) out.push(` ${l}`);
  return capDiff(out);
}

/** A unified diff / apply_patch text → the same `@@ path` / -/+/space line form. */
export function patchDiff(patch: string): string {
  const out: string[] = [];
  for (const l of patch.split('\n')) {
    const file = /^(?:\+\+\+ b\/(.+)|\*\*\* (?:Update|Add|Delete) File: (.+))$/.exec(l);
    if (file) { out.push(`@@ ${file[1] ?? file[2]}`); continue; }
    if (/^(diff --git|index |--- |\+\+\+ |\*\*\* (Begin|End) Patch|@@)/.test(l)) continue;
    if (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ')) out.push(l);
  }
  return out.some((l) => l.startsWith('+') || l.startsWith('-')) ? capDiff(out) : '';
}

function editDiff(kind: TranscriptKind, rawName: string, a: Record<string, unknown>, args: unknown): string {
  if (kind === 'claude') {
    const file = str(a.file_path) || str(a.notebook_path);
    if (rawName === 'Edit') return lineDiff(str(a.old_string), str(a.new_string), file);
    if (rawName === 'Write') return lineDiff('', str(a.content), file);
    if (rawName === 'MultiEdit' && Array.isArray(a.edits)) {
      const parts = (a.edits as unknown[]).map((e) => lineDiff(str(rec(e).old_string), str(rec(e).new_string))).filter(Boolean);
      if (parts.length && file) parts.unshift(`@@ ${file}`);
      return parts.length ? capDiff(parts.join('\n').split('\n')) : '';
    }
    return '';
  }
  if (kind === 'codex') {
    if (typeof args === 'string') return patchDiff(args);
    if (Array.isArray(a.changes)) {
      const parts = (a.changes as unknown[]).map((c) => {
        const r = rec(c);
        const d = str(r.diff) || str(r.unified_diff);
        if (!d) return '';
        const body = patchDiff(d);
        if (!body) return '';
        return body.startsWith('@@ ') ? body : `@@ ${str(r.path)}\n${body}`;
      }).filter(Boolean);
      return parts.length ? capDiff(parts.join('\n').split('\n')) : '';
    }
    return '';
  }
  const file = str(a.TargetFile) || str(a.AbsolutePath) || str(a.Path);
  if (rawName === 'write_to_file' || rawName === 'write_file') return lineDiff('', str(a.CodeContent) || str(a.Content), file);
  if (rawName === 'replace_file_content' || rawName === 'edit_file' || rawName === 'multi_replace_file_content') {
    // agy names the pieces TargetContent/ReplacementContent (ReplacementChunks) or Target/Replacement (Edits)
    const list = Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : Array.isArray(a.Edits) ? a.Edits : [a];
    const chunks = (list as unknown[]).map(rec);
    const parts = chunks.map((c) => lineDiff(str(c.TargetContent) || str(c.Target), str(c.ReplacementContent) || str(c.Replacement))).filter(Boolean);
    if (parts.length && file) parts.unshift(`@@ ${file}`);
    return parts.length ? capDiff(parts.join('\n').split('\n')) : '';
  }
  return '';
}

const CLAUDE_SUMMARY_KEYS = ['file_path', 'command', 'pattern', 'path', 'url', 'query', 'description', 'prompt', 'notebook_path', 'skill'];

export function normalizeTool(kind: TranscriptKind, id: string, rawName: string, input: unknown): { id: string; name: string; summary: string; input?: string; pathHint?: string; diff?: string } {
  let name = rawName || 'tool';
  let summary = '';
  let inputText = '';
  let pathHint: string | undefined;
  let args = typeof input === 'string' ? tryJson(input) ?? input : input;
  if (kind === 'agy' && args && typeof args === 'object' && !Array.isArray(args)) {
    // agy transcripts keep every argument JSON-encoded ("\"/Users/…\"")
    args = Object.fromEntries(Object.entries(args as Record<string, unknown>).map(([k, v]) => {
      if (typeof v === 'string' && v.startsWith('"')) { try { return [k, JSON.parse(v)]; } catch { /* raw */ } }
      return [k, v];
    }));
  }
  const a = rec(args);
  if (kind === 'claude') {
    for (const k of CLAUDE_SUMMARY_KEYS) {
      if (typeof a[k] === 'string' && a[k]) { summary = a[k] as string; break; }
    }
    inputText = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  } else if (kind === 'codex') {
    if (rawName === 'command_execution' || rawName === 'exec' || rawName === 'shell' || rawName === 'local_shell_call' || rawName === 'exec_command') {
      name = 'Bash';
      const cmd = Array.isArray(a.command) ? (a.command as unknown[]).map(String).join(' ') : str(a.command) || str(a.cmd) || (typeof args === 'string' ? args : '');
      summary = cmd.replace(/^\/bin\/(?:zsh|bash|sh) -l?c /, '');
      inputText = summary;
    } else if (rawName === 'file_change' || rawName === 'apply_patch') {
      name = 'Edit';
      const changes = Array.isArray(a.changes) ? (a.changes as unknown[]).map((c) => str(rec(c).path)).filter(Boolean) : [];
      summary = changes.join(', ') || (typeof args === 'string' ? (/\*\*\* (?:Update|Add|Delete) File: (\S+)/.exec(args)?.[1] ?? '') : '');
      inputText = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    } else if (rawName === 'web_search') {
      name = 'WebSearch';
      summary = str(a.query);
    } else if (rawName === 'mcp_tool_call') {
      name = `${str(a.server)}.${str(a.tool)}`.replace(/^\./, '') || 'mcp';
      summary = oneLine(JSON.stringify(a.arguments ?? {}), 120);
    } else {
      summary = oneLine(typeof args === 'string' ? args : JSON.stringify(args ?? {}), 120);
      inputText = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    }
  } else {
    const map: Record<string, string> = { run_command: 'Bash', read_file: 'Read', edit_file: 'Edit', write_file: 'Write', list_dir: 'LS', grep_search: 'Grep', find_by_name: 'Glob', view_file: 'Read', replace_file_content: 'Edit', invoke_subagent: 'Agent', search_web: 'WebSearch', send_message: 'Message' };
    name = map[rawName] ?? rawName;
    summary = str(a.CommandLine) || str(a.Path) || str(a.AbsolutePath) || str(a.TargetFile) || str(a.Query) || str(a.Role) || str(a.Message) || str(a.focus) || str(a.Prompt) || '';
    inputText = JSON.stringify(args ?? {});
    for (const k of ['Path', 'AbsolutePath', 'TargetFile', 'Cwd', 'DirectoryPath']) {
      const v = str(a[k]);
      if (v.startsWith('/')) { pathHint = v; break; }
    }
  }
  // our own `ax` tool reads the same for every AI (mcp__ax__… / ax.… / mcp_ax_…), never as raw JSON. Codex names
  // every MCP call `mcp_tool_call`: its decoded `server.tool` above is what is matched.
  if (SUBSESSION_TOOL.test(name)) {
    name = 'propose_subsession';
    summary = `하위 세션 제안: ${str(a.title) || str(rec(a.arguments).title)}`.replace(/: $/, '');
  } else if (CONSULT_TOOL.test(name)) {
    name = 'consult_agent';
    summary = `다른 AI에게 질문: ${str(a.ai) || str(rec(a.arguments).ai)}`.replace(/: $/, '');
  }
  let diff = '';
  try { diff = editDiff(kind, rawName, a, args); } catch { /* no diff */ }
  return { id, name, summary: oneLine(summary, 160), ...(inputText ? { input: clip(inputText, MAX_TOOL_IO) } : {}), ...(pathHint ? { pathHint } : {}), ...(diff ? { diff } : {}) };
}

function tryJson(s: string): unknown {
  const t = s.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const r = rec(b);
      return typeof r.text === 'string' ? r.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

// ---- Claude Code ----

export function claudeModelId(raw: string): string {
  if (!raw || raw === '<synthetic>') return '';
  return raw.includes('sonnet') ? 'claude:sonnet' : raw.includes('haiku') ? 'claude:haiku' : 'claude:opus';
}

/**
 * Claude Code user text that is harness plumbing rather than something the owner typed. `origin` is the line's
 * `turnOrigin`: the desktop app marks what it writes itself (`host_synthetic`: side-session events, a side session's
 * brief), messages from other sessions (`peer`) and background-task notices (`task_notification`); only `human` (or
 * none, older CLIs) is the owner.
 */
export function classifyClaudeUser(text: string, origin = ''): { role: 'user' | 'system' | 'skip'; text: string } {
  // harness reminders and app context ride along inside real prompts: drop the blocks, keep what the owner typed
  const t = text.replace(/<(system-reminder|artifact-view-context)>[\s\S]*?<\/\1>/g, '').trim();
  if (!t) return { role: 'skip', text: '' };
  if (t.startsWith('<side-sessions-event>')) return { role: 'system', text: '하위 세션 상태 알림' };
  if (t.startsWith('<ci-monitor-event>')) return { role: 'system', text: 'PR 상태 알림' };
  if (origin === 'host_synthetic') {
    if (t.startsWith('Background (from the session that started this one)')) return { role: 'system', text: '다른 세션이 맡긴 작업으로 시작했어요.' };
    return { role: 'system', text: `앱 알림: ${oneLine(t, 200)}` };
  }
  // a compaction summary (sometimes after an app notice such as <artifact-content-authored-by-others/>)
  if (/^(?:<[a-z-]+\/>[\s\S]{0,800}?)?This session is being continued from a previous conversation/.test(t)) return { role: 'system', text: '이전 대화를 요약해 이어서 시작했어요.' };
  if (origin === 'peer' || t.startsWith('Another Claude session sent a message:')) {
    return { role: 'system', text: `다른 세션의 메시지: ${oneLine(t.replace(/^Another Claude session sent a message:\s*/, '').replace(/<\/?[a-z-]+(?:\s[^>]*)?>/g, ' '), 200)}` };
  }
  if (t.startsWith('<system-reminder>') || t.startsWith('Caveat:')) return { role: 'skip', text: '' };
  const cmd = /<command-name>([^<]{1,80})<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim();
    return { role: 'user', text: `${cmd[1]!.trim()}${args ? ` ${args}` : ''}` };
  }
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) {
    return { role: 'system', text: t.replace(/<\/?local-command-std(?:out|err)>/g, '').trim() };
  }
  if (t.startsWith('<task-notification>')) {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(t)?.[1]?.trim() ?? '백그라운드 작업 알림';
    return { role: 'system', text: summary };
  }
  if (t.startsWith('[Request interrupted')) return { role: 'system', text: INTERRUPTED_NOTE };
  return { role: 'user', text: t };
}

/** Claude Code record types that represent live session activity/lifecycle (post-hoc metadata like custom-title/summary does not bump lastEntryAt). */
const CLAUDE_ACTIVITY_TYPES = new Set(['user', 'assistant', 'attachment', 'progress', 'system', 'continued-in', 'cost-state', 'queue-operation']);

export function reduceClaude(b: TurnBuilder, obj: Record<string, unknown>): void {
  const s = b.state;
  const skipSidechain = obj.isSidechain === true && !s.sidechain;
  if (typeof obj.sessionId === 'string' && obj.sessionId && !s.externalId) s.externalId = obj.sessionId;
  if (typeof obj.cwd === 'string' && obj.cwd) s.cwd = obj.cwd;
  if (typeof obj.gitBranch === 'string' && obj.gitBranch && obj.gitBranch !== 'HEAD') s.branch = obj.gitBranch;
  if (!skipSidechain) {
    if (typeof obj.entrypoint === 'string' && obj.entrypoint && !s.entrypoint) s.entrypoint = obj.entrypoint.slice(0, 40);
    if (obj.entrypointInherited === true) s.entrypointInherited = true;
  }
  const type = obj.type;
  const at = str(obj.timestamp);
  if (type === 'derived-from') {
    if (!skipSidechain && Array.isArray(obj.sessions) && obj.sessions.some((entry) => str(rec(entry).via) === 'subprocess')) {
      s.derivedSubprocess = true;
    }
    return;
  }
  if (!skipSidechain && typeof type === 'string' && CLAUDE_ACTIVITY_TYPES.has(type)) b.noteEntry(at);
  if (type === 'continued-in') {
    if (!skipSidechain) {
      // session was handed off to another session: work here is done
      s.working = false;
      const next = str(obj.continuedInSessionId).trim();
      if (next) s.continuedIn = next;
    }
    return;
  }
  if (type === 'cost-state') {
    // written on session exit/handoff (before or trailing after continued-in): never keeps working true
    if (!skipSidechain) s.working = false;
    return;
  }
  if (type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
    s.title = oneLine(obj.customTitle, 80);
    return;
  }
  if (type === 'summary' && typeof obj.summary === 'string' && !s.title) {
    s.title = oneLine(obj.summary, 80);
    return;
  }
  if (type === 'attachment') {
    const a = rec(obj.attachment);
    if (a.type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string') {
      const c = classifyClaudeUser(a.prompt);
      if (c.role === 'user') b.user(str(obj.uuid) || `cq-${s.turnCount}`, c.text, at);
    }
    return;
  }
  if (type !== 'user' && type !== 'assistant') return;
  if (obj.isSidechain === true && !s.sidechain) return;
  const msg = rec(obj.message);
  const id = str(obj.uuid) || `cc-${s.turnCount}`;
  if (type === 'user') {
    if (obj.isMeta === true) return;
    const origin = str(obj.turnOrigin);
    if (origin === 'sdk') s.sawSdkTurn = true;
    else if (origin === 'human' || origin === 'host_synthetic') s.sawHumanTurn = true;
    const content = msg.content;
    if (typeof content === 'string') {
      const c = classifyClaudeUser(content, str(obj.turnOrigin));
      if (c.role === 'user') b.user(id, c.text, at);
      else if (c.role === 'system') b.system(id, c.text, at);
      return;
    }
    if (!Array.isArray(content)) return;
    const texts: string[] = [];
    let images = 0;
    for (const block of content) {
      const r = rec(block);
      if (r.type === 'tool_result') {
        const out = typeof r.content === 'string' ? r.content : blockText(r.content);
        // a sub-agent (Agent/Task tool): the parent keeps one tool line pointing at the sub-agent transcript
        const agentId = str(rec(obj.toolUseResult).agentId);
        if (agentId) b.linkSubagent(str(r.tool_use_id), agentId);
        b.toolResult(str(r.tool_use_id), out, r.is_error === true);
      } else if (r.type === 'text' && typeof r.text === 'string') {
        texts.push(r.text);
      } else if (r.type === 'image') {
        images += 1;
      }
    }
    if (texts.length || images) {
      const c = classifyClaudeUser(texts.join('\n'), str(obj.turnOrigin));
      const withImages = images ? `${c.text}${c.text ? '\n' : ''}[이미지 ${images}개]` : c.text;
      if (c.role === 'user' || (c.role === 'skip' && images)) b.user(id, withImages, at);
      else if (c.role === 'system') b.system(id, c.text, at);
    }
    return;
  }
  // assistant
  const model = claudeModelId(str(msg.model));
  if (model) s.model = model;
  const content = Array.isArray(msg.content) ? msg.content : [];
  for (const block of content) {
    const r = rec(block);
    if (r.type === 'text' && typeof r.text === 'string') b.assistantText(id, r.text, at, model);
    else if (r.type === 'tool_use') b.toolUse(str(r.id) || `${id}-tool`, str(r.name), r.input, at, model);
  }
  const mu = rec(msg.usage);
  const mIn = Math.max(0, num(mu.input_tokens) ?? 0);
  const mOut = Math.max(0, num(mu.output_tokens) ?? 0);
  const mCr = Math.max(0, num(mu.cache_read_input_tokens) ?? 0);
  const mCw = Math.max(0, num(mu.cache_creation_input_tokens) ?? 0);
  if (mIn > 0 || mOut > 0 || mCr > 0 || mCw > 0) {
    const msgId = str(msg.id);
    const totalIn = mIn + mCr + mCw;
    const bucketAt = at || s.lastEntryAt || s.updatedAt;
    const bucketModel = model || s.model;
    if (msgId && s.lastUsageMsgId === msgId && s.lastUsageMsg) {
      const dCr = Math.max(0, mCr - s.lastUsageMsg.cr);
      const dCw = Math.max(0, mCw - s.lastUsageMsg.cw);
      const dIn = Math.max(0, totalIn - s.lastUsageMsg.in, dCr + dCw);
      const dOut = Math.max(0, mOut - s.lastUsageMsg.out);
      s.lastUsageMsg = {
        in: s.lastUsageMsg.in + dIn,
        out: s.lastUsageMsg.out + dOut,
        cr: s.lastUsageMsg.cr + dCr,
        cw: s.lastUsageMsg.cw + dCw,
      };
      if (dIn || dOut || dCr || dCw) {
        b.recordUsage({
          in: dIn,
          out: dOut,
          cr: dCr,
          cw: dCw,
          contextTokens: totalIn + mOut,
          ...(bucketAt ? { at: bucketAt } : {}),
          ...(bucketModel ? { model: bucketModel } : {}),
          countTurn: false,
        });
      }
    } else {
      if (msgId) {
        s.lastUsageMsgId = msgId;
        s.lastUsageMsg = { in: totalIn, out: mOut, cr: mCr, cw: mCw };
      }
      b.recordUsage({
        in: totalIn,
        out: mOut,
        cr: mCr,
        cw: mCw,
        contextTokens: totalIn + mOut,
        ...(bucketAt ? { at: bucketAt } : {}),
        ...(bucketModel ? { model: bucketModel } : {}),
      });
    }
  }
}

// ---- Codex ----

// Codex injects AGENTS.md as a user message (`# AGENTS.md instructions for <dir>`); it is context, not what the person typed
const CODEX_SKIP_USER = /^(<(environment_context|user_instructions|permissions|turn_aborted|user_shell_command|ide_context)|# AGENTS\.md instructions\b)/;

export function reduceCodex(b: TurnBuilder, obj: Record<string, unknown>): void {
  const s = b.state;
  const at = str(obj.timestamp);
  b.noteEntry(at);
  // rollout lines wrap items as {type, payload}; very old files have bare items.
  let type = str(obj.type);
  let p = rec(obj.payload);
  if (!obj.payload && (type === 'message' || type === 'function_call' || type === 'function_call_output')) {
    p = obj;
    type = 'response_item';
  }
  if (type === 'session_meta') {
    if (str(p.id)) s.externalId = str(p.id);
    if (str(p.cwd)) s.cwd = str(p.cwd);
    const git = rec(p.git);
    if (str(git.branch)) s.branch = str(git.branch);
    if (str(git.repository_url)) s.remote = str(git.repository_url);
    if (str(p.timestamp)) {
      if (!s.createdAt) s.createdAt = str(p.timestamp);
      if (!at) b.noteEntry(str(p.timestamp));
    }
    if (str(p.originator)) s.entrypoint = str(p.originator).slice(0, 40);
    const spawn = rec(rec(rec(p.source).subagent).thread_spawn);
    const parent = str(p.parent_thread_id) || str(spawn.parent_thread_id);
    if (parent) {
      s.parentRef = parent;
      s.agentName = (str(p.agent_nickname) || str(spawn.agent_nickname) || str(p.agent_path) || 'subagent').slice(0, 80);
    }
    return;
  }
  if (type === 'turn_context') {
    if (str(p.model)) s.model = `codex:${str(p.model)}`;
    if (str(p.cwd) && !s.cwd) s.cwd = str(p.cwd);
    return;
  }
  if (type === 'event_msg' && str(p.type) === 'token_count') {
    const info = rec(p.info);
    const total = rec(info.total_token_usage);
    const last = rec(info.last_token_usage);
    const ctxWin = num(info.model_context_window);
    const tIn = num(total.input_tokens);
    const tOut = num(total.output_tokens);
    const tCr = Math.max(0, num(total.cached_input_tokens) ?? 0);
    const tRe = Math.max(0, num(total.reasoning_output_tokens) ?? 0);
    const bucketAt = at || s.lastEntryAt || s.updatedAt;
    if (tIn !== undefined || tOut !== undefined) {
      const prev = s.lastCodexTotal ?? { in: 0, out: 0, cr: 0, re: 0 };
      const cur = {
        in: tIn !== undefined ? Math.max(0, tIn) : prev.in,
        out: tOut !== undefined ? Math.max(0, tOut) : prev.out,
        cr: tCr,
        re: tRe,
      };
      const dCr = Math.max(0, cur.cr - prev.cr);
      const dIn = Math.max(0, cur.in - prev.in, dCr);
      const dOut = Math.max(0, cur.out - prev.out);
      const dRe = Math.max(0, cur.re - prev.re);
      s.lastCodexTotal = {
        in: prev.in + dIn,
        out: prev.out + dOut,
        cr: prev.cr + dCr,
        re: prev.re + dRe,
      };
      const ctxTokens = Math.max(0, num(last.input_tokens) ?? 0) + Math.max(0, num(last.output_tokens) ?? 0);
      if (dIn || dOut || dCr || dRe || ctxTokens || ctxWin) {
        b.recordUsage({
          in: dIn,
          out: dOut,
          cr: dCr,
          cw: 0,
          re: dRe,
          ...(ctxTokens > 0 ? { contextTokens: ctxTokens } : {}),
          ...(ctxWin ? { contextWindow: ctxWin } : {}),
          ...(bucketAt ? { at: bucketAt } : {}),
          ...(s.model ? { model: s.model } : {}),
        });
      }
    } else {
      const lCr = Math.max(0, num(last.cached_input_tokens) ?? 0);
      const lIn = Math.max(0, num(last.input_tokens) ?? 0, lCr);
      const lOut = Math.max(0, num(last.output_tokens) ?? 0);
      const lRe = Math.max(0, num(last.reasoning_output_tokens) ?? 0);
      if (lIn || lOut || lCr || lRe) {
        b.recordUsage({
          in: lIn,
          out: lOut,
          cr: lCr,
          cw: 0,
          re: lRe,
          contextTokens: lIn + lOut,
          ...(ctxWin ? { contextWindow: ctxWin } : {}),
          ...(bucketAt ? { at: bucketAt } : {}),
          ...(s.model ? { model: s.model } : {}),
        });
      }
    }
    return;
  }
  if (type !== 'response_item') return;
  const pt = str(p.type);
  const id = str(p.id) || `cx-${s.turnCount}`;
  if (pt === 'message') {
    const role = str(p.role);
    const content = Array.isArray(p.content) ? p.content : [];
    if (role === 'user') {
      const parts: string[] = [];
      let images = 0;
      for (const block of content) {
        const r = rec(block);
        if ((r.type === 'input_text' || r.type === 'text') && typeof r.text === 'string') {
          if (!CODEX_SKIP_USER.test(r.text.trim())) parts.push(r.text);
        } else if (r.type === 'input_image') images += 1;
      }
      const text = parts.join('\n').trim();
      if (text || images) b.user(id, `${text}${images ? `${text ? '\n' : ''}[이미지 ${images}개]` : ''}`, at);
    } else if (role === 'assistant') {
      b.assistantText(id, blockText(content.map((c) => rec(c))), at);
    }
    return;
  }
  if (pt === 'function_call' || pt === 'custom_tool_call' || pt === 'local_shell_call') {
    const callId = str(p.call_id) || id;
    const input = pt === 'local_shell_call' ? rec(p.action) : (p.arguments ?? p.input);
    b.toolUse(callId, pt === 'local_shell_call' ? 'local_shell_call' : str(p.name), input, at);
    return;
  }
  if (pt === 'function_call_output' || pt === 'custom_tool_call_output' || pt === 'local_shell_call_output') {
    const out = p.output;
    let text = typeof out === 'string' ? out : Array.isArray(out) ? blockText(out) : blockText(rec(out).content) || str(rec(out).output);
    const parsed = typeof out === 'string' ? rec(tryJson(out)) : {};
    if (typeof parsed.output === 'string') text = parsed.output;
    const exit = rec(parsed.metadata).exit_code;
    b.toolResult(str(p.call_id), text, typeof exit === 'number' && exit !== 0);
  }
}

// ---- Antigravity ----

export function cleanAgyUser(text: string): string {
  const closed = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
  let inner: string;
  if (closed) {
    inner = closed[1]!;
  } else {
    const openIdx = text.indexOf('<USER_REQUEST>');
    if (openIdx >= 0) {
      // Long USER_INPUT lines in transcript.jsonl are middle-truncated (`<truncated N bytes>`),
      // which can cut out the closing </USER_REQUEST> tag. Strip the opening tag and trailing metadata.
      inner = text.slice(openIdx + '<USER_REQUEST>'.length);
      for (const tag of ['<ADDITIONAL_METADATA>', '<USER_SETTINGS_CHANGE>', '</USER_REQUEST>']) {
        const idx = inner.indexOf(tag);
        if (idx >= 0) inner = inner.slice(0, idx);
      }
      inner = inner.replace(/<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*$/i, '');
    } else {
      inner = text;
    }
  }
  return inner
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function extractAgyStepUsage(obj: Record<string, unknown>): { in: number; out: number; cr: number; cw: number; re: number } | null {
  // Real agy CLI transcripts place token counts at the top level of PLANNER_RESPONSE and CHECKPOINT lines;
  // legacy / synthetic fixtures may nest them under `obj.usage`. Check nested first, then fall back to top-level.
  const u = rec(obj.usage);
  const uIn = num(u.input_tokens) ?? num(obj.input_tokens) ?? 0;
  const uThink = num(u.thinking_tokens) ?? num(obj.thinking_tokens) ?? 0;
  const uOut = (num(u.output_tokens) ?? num(obj.output_tokens) ?? 0) + uThink;
  const uCr = num(u.cache_read_tokens) ?? num(obj.cache_read_tokens) ?? 0;
  const uCw = num(u.cache_creation_tokens) ?? num(u.cache_write_tokens) ?? num(obj.cache_creation_tokens) ?? num(obj.cache_write_tokens) ?? 0;
  if (!(uIn || uOut || uCr || uCw)) return null;
  return { in: uIn, out: uOut, cr: uCr, cw: uCw, re: uThink };
}

export function reduceAgy(b: TurnBuilder, obj: Record<string, unknown>): void {
  const s = b.state;
  const type = str(obj.type);
  const at = str(obj.created_at) || str(obj.timestamp);
  b.noteEntry(at);
  const hasStepIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index);
  const step = hasStepIdx ? (obj.step_index as number) : s.turnCount;
  if (type === 'USER_INPUT') {
    const text = cleanAgyUser(str(obj.content));
    if (text && !text.startsWith('<SYSTEM_MESSAGE>')) b.user(`agy-${step}`, text, at);
    return;
  }
  const markAgyStepSeen = (): boolean => {
    if (!hasStepIdx) return true;
    const wm = s.agyStepWatermark ?? -1;
    if (step <= wm) return false;
    const seen = (s.seenAgyTokenSteps ??= []);
    const tail = seen.length > 0 ? seen[seen.length - 1]! : -1;
    if (step > tail) {
      seen.push(step);
    } else {
      if (seen.includes(step)) return false;
      seen.push(step);
      seen.sort((a, b) => a - b);
    }
    // Compact contiguous prefix when steps arrive sequentially from wm + 1.
    let nextWm = wm;
    let i = 0;
    while (i < seen.length && seen[i] === nextWm + 1) {
      nextWm += 1;
      i += 1;
    }
    if (i > 0) {
      s.agyStepWatermark = nextWm;
      seen.splice(0, i);
    }
    // Deliberate bounded cap on sparse transcripts (non-token steps leave gaps) to keep scan-cache.json small.
    if (seen.length > 512) {
      const cut = seen.length - 256;
      s.agyStepWatermark = Math.max(s.agyStepWatermark ?? -1, seen[cut - 1]!);
      seen.splice(0, cut);
    }
    return true;
  };
  const bucketAt = at || s.lastEntryAt || s.updatedAt;
  if (type === 'PLANNER_RESPONSE') {
    const model = str(obj.model) ? `agy:${str(obj.model)}` : '';
    if (model) s.model = model;
    if (str(obj.content)) b.assistantText(`agy-${step}`, str(obj.content), at, model);
    const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    calls.forEach((c, i) => {
      const r = rec(c);
      b.toolUse(`agy-${step}-${i}`, str(r.name), r.args, at, model);
    });
    const tok = extractAgyStepUsage(obj);
    if (tok && markAgyStepSeen()) {
      b.recordUsage({ ...tok, ...(bucketAt ? { at: bucketAt } : {}), model: model || s.model });
    }
    return;
  }
  if (type === 'CHECKPOINT') {
    const model = str(obj.model) ? `agy:${str(obj.model)}` : s.model;
    const tok = extractAgyStepUsage(obj);
    if (tok && markAgyStepSeen()) {
      b.recordUsage({ ...tok, ...(bucketAt ? { at: bucketAt } : {}), model });
    }
    return;
  }
  // a sub-agent conversation starts with the parent's task as a system message (no USER_INPUT): show that task once
  if (type === 'SYSTEM_MESSAGE' && s.turnCount === 0) {
    const task = str(obj.content).replace(/^The following is a <SYSTEM_MESSAGE>[^\n]*\n?/, '').replace(/<\/?SYSTEM_MESSAGE>/g, '').trim();
    if (task) b.system(`agy-${step}`, task, at);
    return;
  }
  if (type === 'GENERIC' && obj.source === 'MODEL' && obj.status === 'DONE') {
    b.nextToolOutput(str(obj.content));
    return;
  }
  // legacy role/text shaped lines (earlier agy builds)
  const roleRaw = str(obj.role).toLowerCase();
  const text = str(obj.text) || (typeof obj.content === 'string' ? obj.content : '');
  if (roleRaw === 'user' && text) b.user(`agy-${step}`, cleanAgyUser(text), at);
  else if ((roleRaw === 'model' || roleRaw === 'assistant') && text) b.assistantText(`agy-${step}`, text, at);
}

export const REDUCERS: Record<TranscriptKind, (b: TurnBuilder, obj: Record<string, unknown>) => void> = {
  claude: reduceClaude,
  codex: reduceCodex,
  agy: reduceAgy,
};

/** Folds raw JSONL text into a state (+ turns). Lines that are not JSON objects are skipped. */
export function parseTranscript(kind: TranscriptKind, text: string, opts: { keepTurns?: boolean; state?: ScanState; externalId?: string } = {}): { state: ScanState; turns: DevTurn[] } {
  const state = opts.state ?? emptyState(kind, opts.externalId);
  const b = new TurnBuilder(state, opts.keepTurns !== false);
  feedLines(b, text);
  b.finish();
  return { state, turns: b.turns ?? [] };
}

export function feedLines(b: TurnBuilder, text: string): void {
  const reduce = REDUCERS[b.state.kind];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(t) as Record<string, unknown>; } catch { continue; }
    reduce(b, obj);
  }
}

/** The title shown for a transcript: an explicit title, else the first owner line. */
export function titleOf(state: ScanState, fallback: string): string {
  return state.title || state.firstUser || fallback;
}
