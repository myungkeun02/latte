/**
 * Persistent Claude Code connection (`claude -p --input-format stream-json --output-format stream-json ...`).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rec } from '../internal/json-store.js';
import { DEV_CHECK_TOOLS, promptWithImages, resolveClaudeBin } from '../invocation.js';
import { normalizeTool } from '../parsers.js';
import { parseClaudeRateLimitEvent, StreamParser } from '../stream-parse.js';
import type { DevRateLimitReading } from '../types.js';
import { jsonPaths, realOf } from './policy.js';
import { CLAUDE_AX_TOOLS } from './subsession-broker.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type SelfTurnOpener, type SelfTurnSink } from './types.js';
import { spawnWire, type Wire, type WireFactory } from './wire.js';

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/, EFFORT_RE = /^(low|medium|high|xhigh|max)$/;
const PLAN_TOOLS = new Set(['Agent', 'Task', 'TodoWrite', 'WebSearch', 'WebFetch', 'ExitPlanMode']);
export const DEFAULT_CLAUDE_MANAGED_SETTINGS = '/Library/Application Support/ClaudeCode/managed-settings.json';

export function claudeArgs(spec: AgentSpec): string[] {
  const editing = !spec.readOnly && !spec.plan, bypass = editing && spec.bypass === true;
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
    '--model', spec.model.model, '--permission-mode', spec.plan ? 'plan' : spec.readOnly ? 'default' : bypass ? 'bypassPermissions' : 'acceptEdits', '--permission-prompt-tool', 'stdio',
  ];
  if (bypass) args.push('--dangerously-skip-permissions');
  if (editing) args.push('--allowedTools', spec.mcp ? `${DEV_CHECK_TOOLS},${CLAUDE_AX_TOOLS}` : DEV_CHECK_TOOLS);
  if (spec.mcp && editing) args.push('--mcp-config', JSON.stringify({ mcpServers: { [spec.mcp.name]: { type: 'stdio', command: spec.mcp.command, args: spec.mcp.args, env: spec.mcp.env } } }));
  if (spec.resumeId && SESSION_ID_RE.test(spec.resumeId) && !spec.resumeId.startsWith('-')) { args.push('--resume', spec.resumeId); if (spec.forkSession) args.push('--fork-session'); }
  if (spec.effort && EFFORT_RE.test(spec.effort)) args.push('--effort', spec.effort);
  if (spec.attachDir) args.push('--add-dir', spec.attachDir);
  if (spec.isolated) args.push('--strict-mcp-config');
  return args;
}

export function claudeCliSandboxEnabled(cwd?: string, home = os.homedir(), configDir = process.env.CLAUDE_CONFIG_DIR, managedPath: string | null = DEFAULT_CLAUDE_MANAGED_SETTINGS): boolean {
  const canon = (p: string) => { try { return fsSync.realpathSync.native(p); } catch { return path.resolve(p); } };
  const userDir = configDir || path.join(home, '.claude'), projectFiles: string[] = [];
  if (cwd) {
    const ancestors: string[] = [];
    for (let cur = canon(cwd); ; cur = path.dirname(cur)) { ancestors.push(cur); if (path.dirname(cur) === cur) break; }
    const resolvedUser = canon(userDir);
    for (const dir of ancestors.reverse()) {
      if (canon(path.join(dir, '.claude')) === resolvedUser) continue;
      projectFiles.push(path.join(dir, '.claude', 'settings.json'), path.join(dir, '.claude', 'settings.local.json'));
    }
  }
  let enabled = false;
  for (const p of [path.join(userDir, 'settings.json'), path.join(userDir, 'settings.local.json'), ...projectFiles, ...(managedPath ? [managedPath] : [])]) {
    try { const raw = JSON.parse(fsSync.readFileSync(p, 'utf8')) as { sandbox?: { enabled?: unknown } }; if (typeof raw?.sandbox?.enabled === 'boolean') enabled = raw.sandbox.enabled; } catch { /* missing */ }
  }
  return enabled;
}

const plansDir = () => path.join(os.homedir(), '.claude', 'plans');

function isPlanFile(p: string): boolean {
  const [abs, dir] = [path.resolve(p), plansDir()];
  try { if (fsSync.lstatSync(abs).isSymbolicLink()) return false; } catch { /* new file */ }
  return abs.startsWith(`${dir}${path.sep}`) && abs.endsWith('.md') && realOf(abs).startsWith(`${realOf(dir)}${path.sep}`);
}

function latestPlanFile(given: string | undefined, written: string | undefined, since: number): string {
  try {
    let file = given && isPlanFile(given) ? path.resolve(given) : written && isPlanFile(written) ? path.resolve(written) : '';
    if (!file) {
      const dir = plansDir();
      const recent = fsSync.readdirSync(dir).filter((n) => n.endsWith('.md') && isPlanFile(path.join(dir, n)))
        .map((n) => { try { return { n, m: fsSync.statSync(path.join(dir, n)).mtimeMs }; } catch { return { n, m: -1 }; } })
        .filter((x) => x.m >= since).sort((a, b) => b.m - a.m);
      if (recent[0]) file = path.join(dir, recent[0].n);
    }
    return file ? fsSync.readFileSync(file, 'utf8').slice(0, 20_000).trim() : '';
  } catch { return ''; }
}

const claudeKind = (tool: string): PermissionAsk['kind'] =>
  tool === 'Bash' ? 'execute' : /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) ? 'edit' : /^(Read|Glob|Grep|LS)$/.test(tool) ? 'read' : /^Web/.test(tool) ? 'fetch' : 'other';

function resultFromMsg(m: Record<string, unknown>, cancelled: boolean): AgentTurnResult {
  const isError = m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success');
  const text = typeof m.result === 'string' ? m.result : undefined;
  return cancelled ? { ok: false, cancelled: true, ...(text ? { text } : {}) } : { ok: !isError, ...(text ? { text } : {}), ...(isError ? { error: text || String(m.subtype ?? '실행 오류') } : {}) };
}

export class ClaudeConnection implements AgentConnection {
  readonly vendor = 'claude' as const;
  private wire?: Wire;
  private _ref: string | undefined;
  private _alive = false;
  private turn?: { input: AgentTurnInput; parser: StreamParser; resolve: (r: AgentTurnResult) => void; cancelled: boolean; startedAt: number; planFile?: string; uuid: string; seen: boolean };
  private self?: { sink?: SelfTurnSink; parser: StreamParser; cancelled: boolean };
  private tasks = new Set<string>();
  onSelfTurn?: SelfTurnOpener;
  onTasksChanged?: () => void;
  onRateLimit?: (reading: DevRateLimitReading) => void;
  private readonly nestedSandbox: boolean;
  lastUsed = Date.now();

  constructor(readonly spec: AgentSpec, private readonly factory: WireFactory = spawnWire, opts?: { home?: string; configDir?: string; managedSettingsPath?: string | null }) {
    this._ref = spec.resumeId;
    const home = opts?.home ?? (spec.env?.HOME || os.homedir());
    const configDir = opts && 'configDir' in opts ? opts.configDir : spec.env && 'CLAUDE_CONFIG_DIR' in spec.env ? spec.env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR;
    this.nestedSandbox = claudeCliSandboxEnabled(spec.cwd, home, configDir, opts && 'managedSettingsPath' in opts ? opts.managedSettingsPath : DEFAULT_CLAUDE_MANAGED_SETTINGS);
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn || !!this.self; }
  get pendingTasks(): number { return this.tasks.size; }

  async start(): Promise<void> {
    const wire = this.factory(resolveClaudeBin(), claudeArgs(this.spec), this.spec.cwd, this.spec.env);
    this.wire = wire; this._alive = true;
    let settled = false, resolveStart!: () => void, rejectStart!: (err: Error) => void;
    const startup = new Promise<void>((res, rej) => { resolveStart = res; rejectStart = rej; });
    const startErr = (code: number | null, stderr: string) => {
      const detail = (stderr || wire.stderr?.() || '').trim();
      return new Error(`Claude를 시작하지 못했어요${detail ? `: ${clipText(detail, 300)}` : code !== null ? ` (코드 ${code})` : '.'}`);
    };
    const ok = () => { if (!settled) { settled = true; resolveStart(); } };
    const fail = (code: number | null, stderr: string) => { if (!settled) { settled = true; rejectStart(startErr(code, stderr)); } };
    wire.onMessage((m) => this.handle(m));
    wire.onExit((code, stderr) => {
      this._alive = false; fail(code, stderr);
      if (this.tasks.size) { this.tasks.clear(); this.tasksChanged(); }
      this.settleInFlight(clipText(stderr.trim() || `Claude 프로세스가 끝났어요(코드 ${code ?? '?'}).`, 1200), false);
    });
    if (wire.onSpawn) wire.onSpawn(() => { setTimeout(() => { if (this._alive) ok(); }, 15).unref?.(); });
    const timer = setTimeout(() => { if (this._alive) ok(); else fail(null, wire.stderr?.() ?? ''); }, wire.onSpawn ? 5_000 : 10);
    timer.unref?.();
    try { await startup; } finally { clearTimeout(timer); }
    if (!this._alive) throw startErr(null, wire.stderr?.() ?? '');
  }

  prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    if (!this._alive || !this.wire) return Promise.resolve({ ok: false, error: 'Claude 프로세스가 없어요.' });
    if (this.turn) return Promise.resolve({ ok: false, error: '이미 실행 중이에요.' });
    this.lastUsed = Date.now();
    return new Promise((resolve) => {
      const uuid = crypto.randomUUID();
      this.turn = { input, parser: new StreamParser('claude'), resolve, cancelled: false, startedAt: Date.now(), uuid, seen: false };
      this.wire!.send({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text: promptWithImages(input.text, input.images) }] } });
    });
  }

  cancel(): void {
    if ((!this.turn && !this.self) || !this.wire) return;
    if (this.turn) this.turn.cancelled = true;
    if (this.self) this.self.cancelled = true;
    this.wire.send({ type: 'control_request', request_id: `int-${crypto.randomUUID().slice(0, 8)}`, request: { subtype: 'interrupt' } });
  }

  close(): void {
    this._alive = false;
    if (this.tasks.size) { this.tasks.clear(); this.tasksChanged(); }
    this.settleInFlight('Claude 연결이 닫혔어요.', true);
    this.wire?.close();
  }

  private settleInFlight(error: string, forceCancelled: boolean): void {
    const t = this.turn, s = this.self;
    if (t) { this.turn = undefined; const p = t.parser.partialUsage(); if (p) t.input.onEvent({ kind: 'result', usage: p, isError: true }); t.resolve({ ok: false, ...(forceCancelled || t.cancelled ? { cancelled: true } : {}), error }); }
    if (s) { const p = s.parser.partialUsage(); if (p) s.sink?.onEvent({ kind: 'result', usage: p, isError: true }); this.endSelf({ ok: false, ...(forceCancelled || s.cancelled ? { cancelled: true } : {}), error }); }
  }

  private tasksChanged(): void { try { this.onTasksChanged?.(); } catch { /* ignore */ } }

  private handle(m: Record<string, unknown>): void {
    const type = m.type;
    if (type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string') this._ref = m.session_id;
    if (type === 'rate_limit_event' && m.rate_limit_info) {
      const reading = parseClaudeRateLimitEvent(rec(m.rate_limit_info));
      if (reading) { if (this.spec.account) reading.account = this.spec.account; try { this.onRateLimit?.(reading); } catch { /* ignore */ } }
    }
    if (type === 'control_request') { void this.permission(m); return; }
    if (type === 'system' && typeof m.task_id === 'string') {
      const before = this.tasks.size;
      if (m.subtype === 'task_started') this.tasks.add(m.task_id);
      else if (m.subtype === 'task_notification' && m.status !== 'running' && m.status !== 'pending') this.tasks.delete(m.task_id);
      if (this.tasks.size !== before) this.tasksChanged();
    }
    const t = this.turn;
    if (t && type === 'user' && m.uuid === t.uuid) { t.seen = true; this.endSelf({ ok: true }); return; }
    const isErrorResult = type === 'result' && (m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success'));
    if (!t || (this.self && !t.seen) || (!t.seen && !t.cancelled && !isErrorResult)) { this.ownTurn(m); return; }
    for (const ev of t.parser.feed(`${JSON.stringify(m)}\n`)) t.input.onEvent(ev);
    if (type === 'result') { this.turn = undefined; this.lastUsed = Date.now(); t.resolve(resultFromMsg(m, t.cancelled)); }
  }

  private ownTurn(m: Record<string, unknown>): void {
    const type = m.type;
    if (!this.self) {
      const ev = rec(m.event).type;
      if (!((type === 'stream_event' && (ev === 'message_start' || ev === 'content_block_start' || ev === 'content_block_delta')) || type === 'assistant' || (type === 'user' && m.isReplay !== true))) return;
      let sink: SelfTurnSink | undefined; try { sink = this.onSelfTurn?.(); } catch { sink = undefined; }
      this.self = { parser: new StreamParser('claude'), cancelled: false, ...(sink ? { sink } : {}) };
    }
    const s = this.self; this.lastUsed = Date.now();
    if (type === 'user' && m.isReplay === true) return;
    if (s.sink) for (const ev of s.parser.feed(`${JSON.stringify(m)}\n`)) s.sink.onEvent(ev);
    if (type === 'result') this.endSelf(resultFromMsg(m, s.cancelled));
  }

  private endSelf(r: AgentTurnResult): void {
    const s = this.self; if (!s) return;
    this.self = undefined; this.lastUsed = Date.now();
    try { s.sink?.end(r); } catch { /* ignore */ }
  }

  private controlReply(requestId: unknown, response: Record<string, unknown>): void {
    this.wire?.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  private async permission(m: Record<string, unknown>): Promise<void> {
    const [req, requestId] = [rec(m.request), m.request_id];
    if (req.subtype !== 'can_use_tool') { this.wire?.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unsupported' } }); return; }
    const toolName = typeof req.tool_name === 'string' ? req.tool_name : 'tool', input = rec(req.input);
    const n = normalizeTool('claude', String(requestId), toolName, input), paths = jsonPaths(n.input), kind = claudeKind(toolName);
    let rewrittenCommand: string | undefined;
    const isBashStr = toolName === 'Bash' && typeof input.command === 'string';
    const ask: PermissionAsk = {
      id: String(requestId), tool: n.name, title: n.summary || (typeof req.description === 'string' ? req.description : toolName),
      ...(n.input ? { detail: clipText(n.input, 1500) } : {}), kind, ...(paths ? { paths } : {}),
      ...(isBashStr ? { command: input.command as string, ...(!this.nestedSandbox ? { canRewriteCommand: true, rewriteCommand: (cmd: string) => { rewrittenCommand = cmd; } } : { canRewriteCommand: false }) }
        : kind === 'execute' ? { canRewriteCommand: false } : {}),
    };
    const t = this.turn, asker = t ? t.input.askPermission : this.self?.sink?.askPermission;
    if (this.spec.plan) {
      if (toolName === 'ExitPlanMode' && t) {
        const plan = (typeof input.plan === 'string' ? input.plan.trim() : '') || latestPlanFile(typeof input.planFilePath === 'string' ? input.planFilePath : undefined, t.planFile, t.startedAt - 1000);
        if (plan) for (const ev of t.parser.planText(plan)) t.input.onEvent(ev);
        return this.controlReply(requestId, { behavior: 'deny', message: 'The plan was shown to the owner. Stop here and wait: the owner answers in the next message.' });
      }
      const planWrite = (toolName === 'Write' || toolName === 'Edit') && typeof input.file_path === 'string' && isPlanFile(input.file_path);
      if (ask.kind !== 'read' && ask.kind !== 'fetch' && !PLAN_TOOLS.has(toolName) && !planWrite) return this.controlReply(requestId, { behavior: 'deny', message: 'Plan mode: do not change or run anything yet. Write the plan and call ExitPlanMode.' });
      if (planWrite && t && !this.spec.readOnly) { t.planFile = String(input.file_path); return this.controlReply(requestId, { behavior: 'allow', updatedInput: input }); }
    }
    const decision = this.spec.readOnly || !asker ? 'deny' : await asker(ask).catch(() => 'deny' as const);
    const effectiveInput = decision !== 'deny' && rewrittenCommand !== undefined ? { ...input, command: rewrittenCommand } : input;
    this.controlReply(requestId, decision === 'deny'
      ? { behavior: 'deny', message: this.spec.readOnly ? '이 단계는 읽기 전용이에요.' : '사용자가 허락하지 않았어요.' }
      : { behavior: 'allow', updatedInput: effectiveInput });
  }
}
