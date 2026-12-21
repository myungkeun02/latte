/**
 * Pure transcript reducers for Claude Code, Codex, and Antigravity JSONL files.
 */
import { rec, str } from './internal/json-store.js';
import type { DevTool, DevTurn, DevTurnUsage, Vendor } from './types.js';

export type TranscriptKind = 'claude' | 'codex' | 'agy';

export interface UsageBucket {
  at: string; model: string; turns: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number;
}

export interface ScanState {
  kind: TranscriptKind; externalId: string; cwd: string; branch: string; remote: string; model: string;
  title: string; firstUser: string; createdAt: string; updatedAt: string; turnCount: number; lastLine: string;
  openRole: string; pathHint: string; entrypoint?: string; parentRef?: string; agentName?: string;
  sidechain?: boolean; derivedSubprocess?: boolean; entrypointInherited?: boolean;
  sawSdkTurn?: boolean; sawHumanTurn?: boolean; partial?: boolean; working?: boolean;
  lastEntryAt?: string; continuedIn?: string; usage?: DevTurnUsage;
  lastUsageMsgId?: string; lastUsageMsg?: { in: number; out: number; cr: number; cw: number };
  lastCodexTotal?: { in: number; out: number; cr: number; re: number };
  agyStepWatermark?: number; seenAgyTokenSteps?: number[]; usageBuckets?: Record<string, UsageBucket>;
}

const MAX_TEXT = 20_000, MAX_TOOL_IO = 2_000, MAX_DIFF = 12_000, MAX_DIFF_LINES = 400;
const INTERRUPTED_NOTE = '사용자가 중단했어요.';
const vendorOf: Record<TranscriptKind, Vendor> = { claude: 'claude', codex: 'codex', agy: 'agy' };
const oneLine = (s: string, n = 100): string => s.replace(/\s+/g, ' ').trim().slice(0, n);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const nonNeg = (v: unknown): number => Math.max(0, num(v) ?? 0);
const firstStr = (a: Record<string, unknown>, keys: readonly string[]): string => keys.map((k) => str(a[k])).find(Boolean) ?? '';
const withImages = (text: string, images: number): string => (images ? `${text}${text ? '\n' : ''}[이미지 ${images}개]` : text);

export const emptyState = (kind: TranscriptKind, externalId = ''): ScanState => ({
  kind, externalId, cwd: '', branch: '', remote: '', model: '', title: '', firstUser: '',
  createdAt: '', updatedAt: '', turnCount: 0, lastLine: '', openRole: '', pathHint: '',
});

type UsageDelta = { in: number; out: number; cr: number; cw: number; re?: number; contextTokens?: number; contextWindow?: number };

function applyUsage(target: DevTurnUsage, d: UsageDelta): void {
  if (d.in > 0) target.inputTokens = (target.inputTokens ?? 0) + d.in;
  if (d.out > 0) target.outputTokens = (target.outputTokens ?? 0) + d.out;
  if (d.cr > 0) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + d.cr;
  if (d.cw > 0) target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + d.cw;
  if ((d.re ?? 0) > 0) target.reasoningTokens = (target.reasoningTokens ?? 0) + (d.re ?? 0);
  if (d.contextTokens) target.contextTokens = d.contextTokens;
  if (d.contextWindow) target.contextWindow = d.contextWindow;
}

export class TurnBuilder {
  readonly turns: DevTurn[] | null;
  private toolIndex = new Map<string, DevTool>();
  constructor(readonly state: ScanState, keepTurns: boolean) { this.turns = keepTurns ? [] : null; }

  noteEntry(at: string): void {
    const ms = at ? Date.parse(at) : NaN;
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

  private open(): DevTurn | undefined { return this.turns?.at(-1); }

  user(id: string, text: string, at: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.touch(at);
    if (!this.state.firstUser) this.state.firstUser = oneLine(clean, 72);
    this.state.turnCount += 1; this.state.openRole = 'user'; this.state.working = true;
    delete this.state.continuedIn; this.state.lastLine = oneLine(clean);
    this.turns?.push({ id, role: 'user', text: clip(clean, MAX_TEXT), at, status: 'done' });
  }

  system(id: string, text: string, at: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.touch(at);
    this.state.turnCount += 1; this.state.openRole = 'system';
    if (clean === INTERRUPTED_NOTE) this.state.working = false;
    this.turns?.push({ id, role: 'system', text: clip(clean, 600), at, status: 'done' });
  }

  private ensureAssistant(id: string, at: string, model: string): DevTurn | undefined {
    if (this.state.openRole !== 'assistant') {
      this.state.turnCount += 1; this.state.openRole = 'assistant';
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
    this.state.working = false; delete this.state.continuedIn; this.state.lastLine = oneLine(clean);
    if (turn) turn.text = clip(turn.text ? `${turn.text}\n\n${clean}` : clean, MAX_TEXT);
  }

  toolUse(toolId: string, name: string, input: unknown, at: string, model = ''): void {
    this.touch(at);
    this.state.working = true; delete this.state.continuedIn;
    const turn = this.ensureAssistant(`t-${toolId}`, at, model);
    const tool = normalizeTool(this.state.kind, toolId, name, input);
    if (!this.state.pathHint && tool.pathHint) this.state.pathHint = tool.pathHint;
    if (!turn) { if (!this.state.lastLine) this.state.lastLine = oneLine(`${tool.name} ${tool.summary}`); return; }
    const t: DevTool = { id: tool.id, name: tool.name, summary: tool.summary, ...(tool.input ? { input: tool.input } : {}), ...(tool.diff ? { diff: tool.diff } : {}), status: 'running', textAt: turn.text.length };
    (turn.tools ??= []).push(t);
    this.toolIndex.set(toolId, t);
  }

  recordUsage(d: UsageDelta & { at?: string; model?: string; countTurn?: boolean }): void {
    const hasTokens = d.in > 0 || d.out > 0 || d.cr > 0 || d.cw > 0 || (d.re ?? 0) > 0;
    if (!hasTokens && !d.contextTokens && !d.contextWindow) return;
    applyUsage((this.state.usage ??= {}), d);
    if (hasTokens && d.at) {
      const ms = Date.parse(d.at);
      if (Number.isFinite(ms)) {
        const atIso = new Date(ms).toISOString(), model = d.model || this.state.model || '', key = `${atIso.slice(0, 13)}|${model}`;
        const buckets = (this.state.usageBuckets ??= {});
        const b = buckets[key] ?? { at: atIso, model, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
        if (atIso > b.at) b.at = atIso;
        if (d.countTurn !== false) b.turns += 1;
        b.inputTokens += Math.max(0, d.in); b.outputTokens += Math.max(0, d.out);
        b.cacheReadTokens += Math.max(0, d.cr); b.cacheWriteTokens += Math.max(0, d.cw);
        b.reasoningTokens += Math.max(0, d.re ?? 0);
        buckets[key] = b;
      }
    }
    const cur = this.open();
    if (cur?.role === 'assistant') applyUsage((cur.usage ??= {}), d);
  }

  linkSubagent(toolId: string, agentId: string): void {
    const t = this.toolIndex.get(toolId) ?? this.turns?.flatMap((x) => x.tools ?? []).find((x) => x.id === toolId);
    if (t) t.subagentId = agentId;
  }

  toolResult(toolId: string, output: string, isError: boolean): void {
    this.state.working = true; delete this.state.continuedIn;
    const t = this.toolIndex.get(toolId);
    if (!t) return;
    if (output) t.output = clip(output, MAX_TOOL_IO);
    t.status = isError ? 'error' : 'done';
    this.toolIndex.delete(toolId);
  }

  nextToolOutput(output: string): void {
    this.state.working = true;
    const first = this.toolIndex.entries().next();
    if (!first.done) this.toolResult(first.value[0], output, false);
  }

  finish(): void { for (const t of this.toolIndex.values()) t.status = 'done'; this.toolIndex.clear(); }
}

// ---- edit diffs & tool normalization ----

const SUBSESSION_TOOL = /(?:^|[._])propose_subsession$/, CONSULT_TOOL = /(?:^|[._])consult_agent$/;
const CLAUDE_SUMMARY_KEYS = ['file_path', 'command', 'pattern', 'path', 'url', 'query', 'description', 'prompt', 'notebook_path', 'skill'];
const AGY_SUMMARY_KEYS = ['CommandLine', 'Path', 'AbsolutePath', 'TargetFile', 'Query', 'Role', 'Message', 'focus', 'Prompt'];
const AGY_PATH_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'Cwd', 'DirectoryPath'];
const AGY_TOOL_MAP: Record<string, string> = {
  run_command: 'Bash', read_file: 'Read', edit_file: 'Edit', write_file: 'Write', list_dir: 'LS',
  grep_search: 'Grep', find_by_name: 'Glob', view_file: 'Read', replace_file_content: 'Edit',
  invoke_subagent: 'Agent', search_web: 'WebSearch', send_message: 'Message',
};
const CODEX_SHELL_TOOLS = new Set(['command_execution', 'exec', 'shell', 'local_shell_call', 'exec_command']);

function capDiff(lines: string[]): string {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) { if (out.length >= MAX_DIFF_LINES || size + l.length > MAX_DIFF) { out.push(' …'); break; } out.push(l); size += l.length + 1; }
  return out.join('\n');
}

export function lineDiff(oldText: string, newText: string, filePath?: string): string {
  const [a, b] = [oldText ? oldText.split('\n') : [], newText ? newText.split('\n') : []];
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const [am, bm] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  if (!am.length && !bm.length) return '';
  const out: string[] = [...(filePath ? [`@@ ${filePath}`] : []), ...a.slice(Math.max(0, head - 2), head).map((l) => ` ${l}`)];
  if (am.length * bm.length <= 40_000) {
    const [n, m] = [am.length, bm.length], dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = am[i] === bm[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    for (let i = 0, j = 0; i < n || j < m; ) {
      if (i < n && j < m && am[i] === bm[j]) { out.push(` ${am[i++]}`); j++; }
      else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) out.push(`-${am[i++]}`);
      else out.push(`+${bm[j++]}`);
    }
  } else out.push(...am.map((l) => `-${l}`), ...bm.map((l) => `+${l}`));
  out.push(...a.slice(a.length - tail, Math.min(a.length, a.length - tail + 2)).map((l) => ` ${l}`));
  return capDiff(out);
}

export function patchDiff(patch: string): string {
  const out: string[] = [];
  for (const l of patch.split('\n')) {
    const file = /^(?:\+\+\+ b\/(.+)|\*\*\* (?:Update|Add|Delete) File: (.+))$/.exec(l);
    if (file) { out.push(`@@ ${file[1] ?? file[2]}`); continue; }
    if (!/^(diff --git|index |--- |\+\+\+ |\*\*\* (Begin|End) Patch|@@)/.test(l) && /^[+\- ]/.test(l)) out.push(l);
  }
  return out.some((l) => l[0] === '+' || l[0] === '-') ? capDiff(out) : '';
}

const joinParts = (parts: string[], header?: string): string =>
  parts.length ? capDiff((header ? [`@@ ${header}`, ...parts] : parts).join('\n').split('\n')) : '';

function editDiff(kind: TranscriptKind, rawName: string, a: Record<string, unknown>, args: unknown): string {
  if (kind === 'claude') {
    const file = str(a.file_path) || str(a.notebook_path);
    if (rawName === 'Edit') return lineDiff(str(a.old_string), str(a.new_string), file);
    if (rawName === 'Write') return lineDiff('', str(a.content), file);
    return rawName === 'MultiEdit' && Array.isArray(a.edits) ? joinParts(a.edits.map((e) => lineDiff(str(rec(e).old_string), str(rec(e).new_string))).filter(Boolean), file) : '';
  }
  if (kind === 'codex') {
    if (typeof args === 'string') return patchDiff(args);
    return Array.isArray(a.changes) ? joinParts(a.changes.map((c) => {
      const r = rec(c), body = patchDiff(str(r.diff) || str(r.unified_diff));
      return !body ? '' : body.startsWith('@@ ') ? body : `@@ ${str(r.path)}\n${body}`;
    }).filter(Boolean)) : '';
  }
  const file = str(a.TargetFile) || str(a.AbsolutePath) || str(a.Path);
  if (rawName === 'write_to_file' || rawName === 'write_file') return lineDiff('', str(a.CodeContent) || str(a.Content), file);
  if (rawName === 'replace_file_content' || rawName === 'edit_file' || rawName === 'multi_replace_file_content') {
    const list = Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : Array.isArray(a.Edits) ? a.Edits : [a];
    return joinParts(list.map(rec).map((c) => lineDiff(str(c.TargetContent) || str(c.Target), str(c.ReplacementContent) || str(c.Replacement))).filter(Boolean), file);
  }
  return '';
}

const tryJson = (s: string): unknown => { const t = s.trim(); if (t[0] !== '{' && t[0] !== '[') return undefined; try { return JSON.parse(t); } catch { return undefined; } };
const blockText = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => str(rec(b).text)).filter(Boolean).join('\n') : '';

export function normalizeTool(kind: TranscriptKind, id: string, rawName: string, input: unknown): { id: string; name: string; summary: string; input?: string; pathHint?: string; diff?: string } {
  let name = rawName || 'tool', summary = '', inputText = '', pathHint: string | undefined;
  let args = typeof input === 'string' ? tryJson(input) ?? input : input;
  if (kind === 'agy' && args && typeof args === 'object' && !Array.isArray(args)) {
    args = Object.fromEntries(Object.entries(args as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('"') ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v]));
  }
  const a = rec(args), rawStr = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  if (kind === 'claude') { summary = firstStr(a, CLAUDE_SUMMARY_KEYS); inputText = rawStr; }
  else if (kind === 'codex') {
    if (CODEX_SHELL_TOOLS.has(rawName)) {
      name = 'Bash';
      const cmd = Array.isArray(a.command) ? a.command.map(String).join(' ') : str(a.command) || str(a.cmd) || (typeof args === 'string' ? args : '');
      summary = inputText = cmd.replace(/^\/bin\/(?:zsh|bash|sh) -l?c /, '');
    } else if (rawName === 'file_change' || rawName === 'apply_patch') {
      name = 'Edit';
      const changes = Array.isArray(a.changes) ? a.changes.map((c) => str(rec(c).path)).filter(Boolean) : [];
      summary = changes.join(', ') || (typeof args === 'string' ? (/\*\*\* (?:Update|Add|Delete) File: (\S+)/.exec(args)?.[1] ?? '') : '');
      inputText = rawStr;
    } else if (rawName === 'web_search') { name = 'WebSearch'; summary = str(a.query); }
    else if (rawName === 'mcp_tool_call') { name = `${str(a.server)}.${str(a.tool)}`.replace(/^\./, '') || 'mcp'; summary = oneLine(JSON.stringify(a.arguments ?? {}), 120); }
    else { summary = oneLine(rawStr, 120); inputText = rawStr; }
  } else {
    name = AGY_TOOL_MAP[rawName] ?? rawName;
    summary = firstStr(a, AGY_SUMMARY_KEYS); inputText = JSON.stringify(args ?? {});
    pathHint = AGY_PATH_KEYS.map((k) => str(a[k])).find((v) => v.startsWith('/'));
  }
  if (SUBSESSION_TOOL.test(name)) { name = 'propose_subsession'; summary = `하위 세션 제안: ${str(a.title) || str(rec(a.arguments).title)}`.replace(/: $/, ''); }
  else if (CONSULT_TOOL.test(name)) { name = 'consult_agent'; summary = `다른 AI에게 질문: ${str(a.ai) || str(rec(a.arguments).ai)}`.replace(/: $/, ''); }
  let diff = '';
  try { diff = editDiff(kind, rawName, a, args); } catch { /* no diff */ }
  return { id, name, summary: oneLine(summary, 160), ...(inputText ? { input: clip(inputText, MAX_TOOL_IO) } : {}), ...(pathHint ? { pathHint } : {}), ...(diff ? { diff } : {}) };
}

// ---- Claude Code ----

export const claudeModelId = (raw: string): string =>
  !raw || raw === '<synthetic>' ? '' : raw.includes('sonnet') ? 'claude:sonnet' : raw.includes('haiku') ? 'claude:haiku' : 'claude:opus';

export function classifyClaudeUser(text: string, origin = ''): { role: 'user' | 'system' | 'skip'; text: string } {
  const t = text.replace(/<(system-reminder|artifact-view-context)>[\s\S]*?<\/\1>/g, '').trim();
  if (!t) return { role: 'skip', text: '' };
  if (t.startsWith('<side-sessions-event>')) return { role: 'system', text: '하위 세션 상태 알림' };
  if (t.startsWith('<ci-monitor-event>')) return { role: 'system', text: 'PR 상태 알림' };
  if (origin === 'host_synthetic') return { role: 'system', text: t.startsWith('Background (from the session that started this one)') ? '다른 세션이 맡긴 작업으로 시작했어요.' : `앱 알림: ${oneLine(t, 200)}` };
  if (/^(?:<[a-z-]+\/>[\s\S]{0,800}?)?This session is being continued from a previous conversation/.test(t)) return { role: 'system', text: '이전 대화를 요약해 이어서 시작했어요.' };
  if (origin === 'peer' || t.startsWith('Another Claude session sent a message:')) {
    return { role: 'system', text: `다른 세션의 메시지: ${oneLine(t.replace(/^Another Claude session sent a message:\s*/, '').replace(/<\/?[a-z-]+(?:\s[^>]*)?>/g, ' '), 200)}` };
  }
  if (t.startsWith('<system-reminder>') || t.startsWith('Caveat:')) return { role: 'skip', text: '' };
  const cmd = /<command-name>([^<]{1,80})<\/command-name>/.exec(t);
  if (cmd) { const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim(); return { role: 'user', text: `${cmd[1]!.trim()}${args ? ` ${args}` : ''}` }; }
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) return { role: 'system', text: t.replace(/<\/?local-command-std(?:out|err)>/g, '').trim() };
  if (t.startsWith('<task-notification>')) return { role: 'system', text: /<summary>([\s\S]*?)<\/summary>/.exec(t)?.[1]?.trim() ?? '백그라운드 작업 알림' };
  if (t.startsWith('[Request interrupted')) return { role: 'system', text: INTERRUPTED_NOTE };
  return { role: 'user', text: t };
}

const CLAUDE_ACTIVITY_TYPES = new Set(['user', 'assistant', 'attachment', 'progress', 'system', 'continued-in', 'cost-state', 'queue-operation']);

export function reduceClaude(b: TurnBuilder, obj: Record<string, unknown>): void {
  const [s, skipSidechain, type, at] = [b.state, obj.isSidechain === true && !b.state.sidechain, obj.type, str(obj.timestamp)];
  if (str(obj.sessionId) && !s.externalId) s.externalId = str(obj.sessionId);
  if (str(obj.cwd)) s.cwd = str(obj.cwd);
  if (str(obj.gitBranch) && obj.gitBranch !== 'HEAD') s.branch = str(obj.gitBranch);
  if (!skipSidechain) {
    if (str(obj.entrypoint) && !s.entrypoint) s.entrypoint = str(obj.entrypoint).slice(0, 40);
    if (obj.entrypointInherited === true) s.entrypointInherited = true;
  }
  if (type === 'derived-from') { if (!skipSidechain && Array.isArray(obj.sessions) && obj.sessions.some((e) => str(rec(e).via) === 'subprocess')) s.derivedSubprocess = true; return; }
  if (!skipSidechain && typeof type === 'string' && CLAUDE_ACTIVITY_TYPES.has(type)) b.noteEntry(at);
  if (type === 'continued-in') { if (!skipSidechain) { s.working = false; const next = str(obj.continuedInSessionId).trim(); if (next) s.continuedIn = next; } return; }
  if (type === 'cost-state') { if (!skipSidechain) s.working = false; return; }
  if (type === 'custom-title' && str(obj.customTitle).trim()) { s.title = oneLine(str(obj.customTitle), 80); return; }
  if (type === 'summary' && str(obj.summary) && !s.title) { s.title = oneLine(str(obj.summary), 80); return; }
  if (type === 'attachment') {
    const a = rec(obj.attachment);
    if (a.type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string') {
      const c = classifyClaudeUser(a.prompt); if (c.role === 'user') b.user(str(obj.uuid) || `cq-${s.turnCount}`, c.text, at);
    }
    return;
  }
  if ((type !== 'user' && type !== 'assistant') || skipSidechain) return;
  const [msg, id] = [rec(obj.message), str(obj.uuid) || `cc-${s.turnCount}`];
  if (type === 'user') {
    if (obj.isMeta === true) return;
    const origin = str(obj.turnOrigin), content = msg.content;
    if (origin === 'sdk') s.sawSdkTurn = true;
    else if (origin === 'human' || origin === 'host_synthetic') s.sawHumanTurn = true;
    const emit = (raw: string, images = 0) => {
      const c = classifyClaudeUser(raw, origin);
      if (c.role === 'user' || (c.role === 'skip' && images)) b.user(id, withImages(c.text, images), at);
      else if (c.role === 'system') b.system(id, c.text, at);
    };
    if (typeof content === 'string') return emit(content);
    if (!Array.isArray(content)) return;
    const texts: string[] = []; let images = 0;
    for (const block of content) {
      const r = rec(block);
      if (r.type === 'tool_result') {
        const agentId = str(rec(obj.toolUseResult).agentId);
        if (agentId) b.linkSubagent(str(r.tool_use_id), agentId);
        b.toolResult(str(r.tool_use_id), blockText(r.content), r.is_error === true);
      } else if (r.type === 'text' && typeof r.text === 'string') texts.push(r.text);
      else if (r.type === 'image') images += 1;
    }
    if (texts.length || images) emit(texts.join('\n'), images);
    return;
  }
  const model = claudeModelId(str(msg.model));
  if (model) s.model = model;
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    const r = rec(block);
    if (r.type === 'text' && typeof r.text === 'string') b.assistantText(id, r.text, at, model);
    else if (r.type === 'tool_use') b.toolUse(str(r.id) || `${id}-tool`, str(r.name), r.input, at, model);
  }
  const mu = rec(msg.usage);
  const [mIn, mOut, mCr, mCw] = [nonNeg(mu.input_tokens), nonNeg(mu.output_tokens), nonNeg(mu.cache_read_input_tokens), nonNeg(mu.cache_creation_input_tokens)];
  if (!(mIn || mOut || mCr || mCw)) return;
  const [msgId, totalIn, bucketAt, bucketModel] = [str(msg.id), mIn + mCr + mCw, at || s.lastEntryAt || s.updatedAt, model || s.model];
  const meta = { contextTokens: totalIn + mOut, ...(bucketAt ? { at: bucketAt } : {}), ...(bucketModel ? { model: bucketModel } : {}) };
  if (msgId && s.lastUsageMsgId === msgId && s.lastUsageMsg) {
    const prev = s.lastUsageMsg, [dCr, dCw] = [Math.max(0, mCr - prev.cr), Math.max(0, mCw - prev.cw)];
    const [dIn, dOut] = [Math.max(0, totalIn - prev.in, dCr + dCw), Math.max(0, mOut - prev.out)];
    s.lastUsageMsg = { in: prev.in + dIn, out: prev.out + dOut, cr: prev.cr + dCr, cw: prev.cw + dCw };
    if (dIn || dOut || dCr || dCw) b.recordUsage({ in: dIn, out: dOut, cr: dCr, cw: dCw, ...meta, countTurn: false });
  } else {
    if (msgId) { s.lastUsageMsgId = msgId; s.lastUsageMsg = { in: totalIn, out: mOut, cr: mCr, cw: mCw }; }
    b.recordUsage({ in: totalIn, out: mOut, cr: mCr, cw: mCw, ...meta });
  }
}

// ---- Codex ----

const CODEX_SKIP_USER = /^(<(environment_context|user_instructions|permissions|turn_aborted|user_shell_command|ide_context)|# AGENTS\.md instructions\b)/;

export function reduceCodex(b: TurnBuilder, obj: Record<string, unknown>): void {
  const [s, at] = [b.state, str(obj.timestamp)];
  b.noteEntry(at);
  let type = str(obj.type), p = rec(obj.payload);
  if (!obj.payload && (type === 'message' || type === 'function_call' || type === 'function_call_output')) { p = obj; type = 'response_item'; }
  if (type === 'session_meta') {
    if (str(p.id)) s.externalId = str(p.id);
    if (str(p.cwd)) s.cwd = str(p.cwd);
    const git = rec(p.git);
    if (str(git.branch)) s.branch = str(git.branch);
    if (str(git.repository_url)) s.remote = str(git.repository_url);
    if (str(p.timestamp)) { if (!s.createdAt) s.createdAt = str(p.timestamp); if (!at) b.noteEntry(str(p.timestamp)); }
    if (str(p.originator)) s.entrypoint = str(p.originator).slice(0, 40);
    const spawn = rec(rec(rec(p.source).subagent).thread_spawn), parent = str(p.parent_thread_id) || str(spawn.parent_thread_id);
    if (parent) { s.parentRef = parent; s.agentName = (str(p.agent_nickname) || str(spawn.agent_nickname) || str(p.agent_path) || 'subagent').slice(0, 80); }
    return;
  }
  if (type === 'turn_context') { if (str(p.model)) s.model = `codex:${str(p.model)}`; if (str(p.cwd) && !s.cwd) s.cwd = str(p.cwd); return; }
  if (type === 'event_msg' && str(p.type) === 'token_count') {
    const info = rec(p.info), [total, last, ctxWin] = [rec(info.total_token_usage), rec(info.last_token_usage), num(info.model_context_window)];
    const [tIn, tOut, tCr, tRe] = [num(total.input_tokens), num(total.output_tokens), nonNeg(total.cached_input_tokens), nonNeg(total.reasoning_output_tokens)];
    const bucketAt = at || s.lastEntryAt || s.updatedAt;
    const meta = { ...(ctxWin ? { contextWindow: ctxWin } : {}), ...(bucketAt ? { at: bucketAt } : {}), ...(s.model ? { model: s.model } : {}) };
    if (tIn !== undefined || tOut !== undefined) {
      const prev = s.lastCodexTotal ?? { in: 0, out: 0, cr: 0, re: 0 }, dCr = Math.max(0, tCr - prev.cr);
      const [dIn, dOut, dRe] = [Math.max(0, (tIn !== undefined ? Math.max(0, tIn) : prev.in) - prev.in, dCr), Math.max(0, (tOut !== undefined ? Math.max(0, tOut) : prev.out) - prev.out), Math.max(0, tRe - prev.re)];
      s.lastCodexTotal = { in: prev.in + dIn, out: prev.out + dOut, cr: prev.cr + dCr, re: prev.re + dRe };
      const ctxTokens = nonNeg(last.input_tokens) + nonNeg(last.output_tokens);
      if (dIn || dOut || dCr || dRe || ctxTokens || ctxWin) b.recordUsage({ in: dIn, out: dOut, cr: dCr, cw: 0, re: dRe, ...(ctxTokens > 0 ? { contextTokens: ctxTokens } : {}), ...meta });
    } else {
      const lCr = nonNeg(last.cached_input_tokens), [lIn, lOut, lRe] = [Math.max(nonNeg(last.input_tokens), lCr), nonNeg(last.output_tokens), nonNeg(last.reasoning_output_tokens)];
      if (lIn || lOut || lCr || lRe) b.recordUsage({ in: lIn, out: lOut, cr: lCr, cw: 0, re: lRe, contextTokens: lIn + lOut, ...meta });
    }
    return;
  }
  if (type !== 'response_item') return;
  const [pt, id] = [str(p.type), str(p.id) || `cx-${s.turnCount}`];
  if (pt === 'message') {
    const content = Array.isArray(p.content) ? p.content : [];
    if (p.role === 'user') {
      const parts: string[] = []; let images = 0;
      for (const block of content) {
        const r = rec(block);
        if ((r.type === 'input_text' || r.type === 'text') && typeof r.text === 'string' && !CODEX_SKIP_USER.test(r.text.trim())) parts.push(r.text);
        else if (r.type === 'input_image') images += 1;
      }
      const text = parts.join('\n').trim();
      if (text || images) b.user(id, withImages(text, images), at);
    } else if (p.role === 'assistant') b.assistantText(id, blockText(content), at);
  } else if (pt === 'function_call' || pt === 'custom_tool_call' || pt === 'local_shell_call') {
    b.toolUse(str(p.call_id) || id, pt === 'local_shell_call' ? 'local_shell_call' : str(p.name), pt === 'local_shell_call' ? rec(p.action) : (p.arguments ?? p.input), at);
  } else if (pt === 'function_call_output' || pt === 'custom_tool_call_output' || pt === 'local_shell_call_output') {
    const out = p.output, parsed = typeof out === 'string' ? rec(tryJson(out)) : {};
    const text = typeof parsed.output === 'string' ? parsed.output : typeof out === 'string' ? out : Array.isArray(out) ? blockText(out) : blockText(rec(out).content) || str(rec(out).output);
    const exit = rec(parsed.metadata).exit_code;
    b.toolResult(str(p.call_id), text, typeof exit === 'number' && exit !== 0);
  }
}

// ---- Antigravity ----

export function cleanAgyUser(text: string): string {
  const closed = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
  let inner = closed ? closed[1]! : text;
  if (!closed && text.includes('<USER_REQUEST>')) {
    inner = text.slice(text.indexOf('<USER_REQUEST>') + '<USER_REQUEST>'.length);
    for (const tag of ['<ADDITIONAL_METADATA>', '<USER_SETTINGS_CHANGE>', '</USER_REQUEST>']) { const idx = inner.indexOf(tag); if (idx >= 0) inner = inner.slice(0, idx); }
    inner = inner.replace(/<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*$/i, '');
  }
  return inner.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/g, '').trim();
}

function extractAgyStepUsage(obj: Record<string, unknown>): { in: number; out: number; cr: number; cw: number; re: number } | null {
  const u = rec(obj.usage);
  const uIn = num(u.input_tokens) ?? num(obj.input_tokens) ?? 0, uThink = num(u.thinking_tokens) ?? num(obj.thinking_tokens) ?? 0;
  const uOut = (num(u.output_tokens) ?? num(obj.output_tokens) ?? 0) + uThink, uCr = num(u.cache_read_tokens) ?? num(obj.cache_read_tokens) ?? 0;
  const uCw = num(u.cache_creation_tokens) ?? num(u.cache_write_tokens) ?? num(obj.cache_creation_tokens) ?? num(obj.cache_write_tokens) ?? 0;
  return uIn || uOut || uCr || uCw ? { in: uIn, out: uOut, cr: uCr, cw: uCw, re: uThink } : null;
}

function markAgyStepSeen(s: ScanState, step: number, hasStepIdx: boolean): boolean {
  if (!hasStepIdx) return true;
  const wm = s.agyStepWatermark ?? -1;
  if (step <= wm) return false;
  const seen = (s.seenAgyTokenSteps ??= []);
  if (step > (seen.at(-1) ?? -1)) seen.push(step);
  else { if (seen.includes(step)) return false; seen.push(step); seen.sort((a, b) => a - b); }
  let nextWm = wm, i = 0;
  while (i < seen.length && seen[i] === nextWm + 1) { nextWm++; i++; }
  if (i > 0) { s.agyStepWatermark = nextWm; seen.splice(0, i); }
  if (seen.length > 512) { const cut = seen.length - 256; s.agyStepWatermark = Math.max(s.agyStepWatermark ?? -1, seen[cut - 1]!); seen.splice(0, cut); }
  return true;
}

export function reduceAgy(b: TurnBuilder, obj: Record<string, unknown>): void {
  const [s, type, at] = [b.state, str(obj.type), str(obj.created_at) || str(obj.timestamp)];
  b.noteEntry(at);
  const hasStepIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index);
  const step = hasStepIdx ? (obj.step_index as number) : s.turnCount;
  if (type === 'USER_INPUT') { const text = cleanAgyUser(str(obj.content)); if (text && !text.startsWith('<SYSTEM_MESSAGE>')) b.user(`agy-${step}`, text, at); return; }
  const bucketAt = at || s.lastEntryAt || s.updatedAt;
  if (type === 'PLANNER_RESPONSE' || type === 'CHECKPOINT') {
    const model = str(obj.model) ? `agy:${str(obj.model)}` : '';
    if (type === 'PLANNER_RESPONSE') {
      if (model) s.model = model;
      if (str(obj.content)) b.assistantText(`agy-${step}`, str(obj.content), at, model);
      (Array.isArray(obj.tool_calls) ? obj.tool_calls : []).forEach((c, i) => { const r = rec(c); b.toolUse(`agy-${step}-${i}`, str(r.name), r.args, at, model); });
    }
    const tok = extractAgyStepUsage(obj);
    if (tok && markAgyStepSeen(s, step, hasStepIdx)) b.recordUsage({ ...tok, ...(bucketAt ? { at: bucketAt } : {}), model: model || s.model });
    return;
  }
  if (type === 'SYSTEM_MESSAGE' && s.turnCount === 0) {
    const task = str(obj.content).replace(/^The following is a <SYSTEM_MESSAGE>[^\n]*\n?/, '').replace(/<\/?SYSTEM_MESSAGE>/g, '').trim();
    if (task) b.system(`agy-${step}`, task, at);
    return;
  }
  if (type === 'GENERIC' && obj.source === 'MODEL' && obj.status === 'DONE') { b.nextToolOutput(str(obj.content)); return; }
  const [roleRaw, text] = [str(obj.role).toLowerCase(), str(obj.text) || str(obj.content)];
  if (roleRaw === 'user' && text) b.user(`agy-${step}`, cleanAgyUser(text), at);
  else if ((roleRaw === 'model' || roleRaw === 'assistant') && text) b.assistantText(`agy-${step}`, text, at);
}

export const REDUCERS: Record<TranscriptKind, (b: TurnBuilder, obj: Record<string, unknown>) => void> = { claude: reduceClaude, codex: reduceCodex, agy: reduceAgy };

export function parseTranscript(kind: TranscriptKind, text: string, opts: { keepTurns?: boolean; state?: ScanState; externalId?: string } = {}): { state: ScanState; turns: DevTurn[] } {
  const state = opts.state ?? emptyState(kind, opts.externalId), b = new TurnBuilder(state, opts.keepTurns !== false);
  feedLines(b, text); b.finish();
  return { state, turns: b.turns ?? [] };
}

export function feedLines(b: TurnBuilder, text: string): void {
  const reduce = REDUCERS[b.state.kind];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t[0] !== '{') continue;
    try { reduce(b, JSON.parse(t) as Record<string, unknown>); } catch { continue; }
  }
}

export const titleOf = (state: ScanState, fallback: string): string => state.title || state.firstUser || fallback;
