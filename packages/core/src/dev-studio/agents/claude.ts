/**
 * Claude Code kept alive: `claude -p --input-format stream-json --output-format stream-json --verbose
 * --include-partial-messages --permission-prompt-tool stdio …`. Each owner message is one `{"type":"user"}` line; the
 * answer streams back in the same stream-json the one-shot run printed (so StreamParser reads it), a `result` line
 * ends the turn — but only once the CLI has echoed our message back (`--replay-user-messages`, matched by uuid): the
 * CLI may first run a turn of its own (a background task's notification after a restart) whose `result` is not ours
 * (live 2026-12-06: that stray result closed the owner's turn at once and every later ask of it was refused). Such a turn
 * of its own (a background task finished after the owner's turn ended, and the CLI went on) is shown as an agent-started
 * turn through `onSelfTurn` (live 2026-12-09: it merged and deployed while the app showed the session idle). Permission asks arrive as `control_request {subtype:"can_use_tool"}` and are answered with a
 * `control_response`; stop is `control_request {subtype:"interrupt"}` (the process keeps the conversation).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEV_CHECK_TOOLS, promptWithImages, resolveClaudeBin } from '../invocation.js';
import { normalizeTool } from '../parsers.js';
import { parseClaudeRateLimitEvent, StreamParser } from '../stream-parse.js';
import type { DevRateLimitReading } from '../types.js';
import { jsonPaths, realOf } from './policy.js';
import { CLAUDE_AX_TOOLS } from './subsession-broker.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type SelfTurnOpener, type SelfTurnSink } from './types.js';
import { spawnWire, type Wire, type WireFactory } from './wire.js';

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EFFORT_RE = /^(low|medium|high|xhigh|max)$/;

export function claudeArgs(spec: AgentSpec): string[] {
  const editing = !spec.readOnly && !spec.plan;
  const bypass = editing && spec.bypass === true;
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
    '--model', spec.model.model, '--permission-mode', spec.plan ? 'plan' : spec.readOnly ? 'default' : bypass ? 'bypassPermissions' : 'acceptEdits', '--permission-prompt-tool', 'stdio'];
  if (bypass) args.push('--dangerously-skip-permissions');
  if (editing) args.push('--allowedTools', spec.mcp ? `${DEV_CHECK_TOOLS},${CLAUDE_AX_TOOLS}` : DEV_CHECK_TOOLS);
  // the owner's card for a proposal is the approval: the tool itself needs no permission prompt
  if (spec.mcp && editing) {
    const { name, command, args: mcpArgs, env } = spec.mcp;
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [name]: { type: 'stdio', command, args: mcpArgs, env } } }));
  }
  if (spec.resumeId && SESSION_ID_RE.test(spec.resumeId) && !spec.resumeId.startsWith('-')) {
    args.push('--resume', spec.resumeId);
    // a desktop-app session: continue in a copy, so the desktop app's own conversation never forks under it
    if (spec.forkSession) args.push('--fork-session');
  }
  if (spec.effort && EFFORT_RE.test(spec.effort)) args.push('--effort', spec.effort);
  if (spec.attachDir) args.push('--add-dir', spec.attachDir);
  if (spec.isolated) args.push('--strict-mcp-config');
  return args;
}

export const DEFAULT_CLAUDE_MANAGED_SETTINGS = '/Library/Application Support/ClaudeCode/managed-settings.json';

/**
 * Detects whether Claude CLI's own Seatbelt sandbox (`sandbox.enabled: true`) is configured in user, project,
 * or managed `.claude/settings*.json`, following Claude CLI precedence (later files override earlier ones).
 * Note: MDM plist profiles and `managed-settings.d/` are not parsed here; when enabled via settings JSON,
 * nested `sandbox-exec` fails with `sandbox_apply: Operation not permitted`, so `ClaudeConnection` reports
 * `canRewriteCommand: false` (confined bots fail closed; owner auto falls back cleanly).
 */
export function claudeCliSandboxEnabled(
  cwd?: string,
  home = os.homedir(),
  configDir = process.env.CLAUDE_CONFIG_DIR,
  managedPath: string | null = DEFAULT_CLAUDE_MANAGED_SETTINGS,
): boolean {
  const canonicalDir = (p: string): string => {
    try { return fsSync.realpathSync.native(p); } catch { return path.resolve(p); }
  };
  const userDir = configDir || path.join(home, '.claude');
  const projectDirs: string[] = [];
  if (cwd) {
    // Walk ancestors outermost -> innermost so closer project `.claude/settings*.json` overrides parent repo settings
    const ancestors: string[] = [];
    let cur = canonicalDir(cwd);
    for (;;) {
      ancestors.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    ancestors.reverse();
    const resolvedUserDir = canonicalDir(userDir);
    for (const dir of ancestors) {
      if (canonicalDir(path.join(dir, '.claude')) === resolvedUserDir) continue;
      projectDirs.push(path.join(dir, '.claude', 'settings.json'));
      projectDirs.push(path.join(dir, '.claude', 'settings.local.json'));
    }
  }
  const candidates = [
    path.join(userDir, 'settings.json'),
    path.join(userDir, 'settings.local.json'),
    ...projectDirs,
    ...(managedPath ? [managedPath] : []),
  ];
  let enabled = false;
  for (const p of candidates) {
    try {
      const raw = JSON.parse(fsSync.readFileSync(p, 'utf8')) as { sandbox?: { enabled?: unknown } };
      if (typeof raw?.sandbox?.enabled === 'boolean') enabled = raw.sandbox.enabled;
    } catch { /* missing or malformed settings */ }
  }
  return enabled;
}

/** Tools plan mode allows besides reads and fetches (they change nothing in the repo). */
const PLAN_TOOLS = new Set(['Agent', 'Task', 'TodoWrite', 'WebSearch', 'WebFetch', 'ExitPlanMode']);

function plansDir(): string {
  return path.join(os.homedir(), '.claude', 'plans');
}

function isPlanFile(p: string): boolean {
  const abs = path.resolve(p);
  const dir = plansDir();
  // a link (even a dangling one) could send a write elsewhere: plan files are plain files
  try { if (fsSync.lstatSync(abs).isSymbolicLink()) return false; } catch { /* not created yet */ }
  // a link inside the plans folder must not reach anything outside it
  return abs.startsWith(`${dir}${path.sep}`) && abs.endsWith('.md') && realOf(abs).startsWith(`${realOf(dir)}${path.sep}`);
}

/**
 * The plan Claude wrote to its plan file this turn (newer Claude Code passes the path; otherwise the file this turn
 * wrote; older ones only leave the newest file, which must have changed since the turn began).
 */
function latestPlanFile(given: string | undefined, written: string | undefined, since: number): string {
  try {
    let file = given && isPlanFile(given) ? path.resolve(given) : written && isPlanFile(written) ? path.resolve(written) : '';
    if (!file) {
      const dir = plansDir();
      const recent = fsSync.readdirSync(dir).filter((n) => n.endsWith('.md') && isPlanFile(path.join(dir, n)))
        .map((n) => { try { return { n, m: fsSync.statSync(path.join(dir, n)).mtimeMs }; } catch { return { n, m: -1 }; } })
        .filter((x) => x.m >= since)
        .sort((a, b) => b.m - a.m);
      if (recent[0]) file = path.join(dir, recent[0].n);
    }
    return file ? fsSync.readFileSync(file, 'utf8').slice(0, 20_000).trim() : '';
  } catch {
    return '';
  }
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function claudeKind(tool: string): PermissionAsk['kind'] {
  if (tool === 'Bash') return 'execute';
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) return 'edit';
  if (/^(Read|Glob|Grep|LS)$/.test(tool)) return 'read';
  if (/^Web/.test(tool)) return 'fetch';
  return 'other';
}

export class ClaudeConnection implements AgentConnection {
  readonly vendor = 'claude' as const;
  private wire?: Wire;
  private _ref: string | undefined;
  private _alive = false;
  private turn?: { input: AgentTurnInput; parser: StreamParser; resolve: (r: AgentTurnResult) => void; cancelled: boolean; startedAt: number; planFile?: string; uuid: string; seen: boolean };
  /** A turn the CLI runs on its own (no owner message), until its `result`; `sink` absent = nobody shows it. */
  private self?: { sink?: SelfTurnSink; parser: StreamParser; cancelled: boolean };
  /** Background tasks started (`task_started`) that have not reported their end (`task_notification`). */
  private tasks = new Set<string>();
  onSelfTurn?: SelfTurnOpener;
  onTasksChanged?: () => void;
  onRateLimit?: (reading: DevRateLimitReading) => void;
  /** Snapshot of Claude CLI's `sandbox.enabled` setting taken at connection startup (matches CLI startup behavior). */
  private readonly nestedSandbox: boolean;
  lastUsed = Date.now();

  constructor(
    readonly spec: AgentSpec,
    private readonly factory: WireFactory = spawnWire,
    opts?: { home?: string; configDir?: string; managedSettingsPath?: string | null },
  ) {
    this._ref = spec.resumeId;
    const home = opts?.home ?? (spec.env?.HOME || os.homedir());
    const configDir = opts && 'configDir' in opts
      ? opts.configDir
      : spec.env && 'CLAUDE_CONFIG_DIR' in spec.env ? spec.env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR;
    const managedPath = opts && 'managedSettingsPath' in opts ? opts.managedSettingsPath : DEFAULT_CLAUDE_MANAGED_SETTINGS;
    this.nestedSandbox = claudeCliSandboxEnabled(spec.cwd, home, configDir, managedPath);
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return !!this.turn || !!this.self; }
  get pendingTasks(): number { return this.tasks.size; }

  async start(): Promise<void> {
    const wire = this.factory(resolveClaudeBin(), claudeArgs(this.spec), this.spec.cwd, this.spec.env);
    this.wire = wire;
    this._alive = true;
    let startupSettled = false;
    let resolveStartup!: () => void;
    let rejectStartup!: (err: Error) => void;
    const startupPromise = new Promise<void>((resolve, reject) => {
      resolveStartup = resolve;
      rejectStartup = reject;
    });
    const finishStartupOk = () => {
      if (startupSettled) return;
      startupSettled = true;
      resolveStartup();
    };
    const finishStartupFail = (code: number | null, stderr: string) => {
      if (startupSettled) return;
      startupSettled = true;
      const detail = (stderr || wire.stderr?.() || '').trim();
      const suffix = detail ? `: ${clipText(detail, 300)}` : (code !== null ? ` (코드 ${code})` : '.');
      rejectStartup(new Error(`Claude를 시작하지 못했어요${suffix}`));
    };

    wire.onMessage((m) => this.handle(m));
    wire.onExit((code, stderr) => {
      this._alive = false;
      finishStartupFail(code, stderr);
      if (this.tasks.size) { this.tasks.clear(); this.tasksChanged(); }
      const error = clipText(stderr.trim() || `Claude 프로세스가 끝났어요(코드 ${code ?? '?'}).`, 1200);
      this.settleInFlight(error, false);
    });
    if (wire.onSpawn) {
      wire.onSpawn(() => {
        // Yield one short tick after OS spawn so immediate binary crash/bad-flag exit still surfaces with stderr.
        const t = setTimeout(() => {
          if (this._alive) finishStartupOk();
        }, 15);
        t.unref?.();
      });
      const fallback = setTimeout(() => {
        if (this._alive) finishStartupOk();
        else finishStartupFail(null, wire.stderr?.() ?? '');
      }, 5_000);
      fallback.unref?.();
      try {
        await startupPromise;
      } finally {
        clearTimeout(fallback);
      }
    } else {
      // Fake/test Wire without onSpawn: yield briefly so synchronous/microtask exit handlers run.
      const t = setTimeout(() => {
        if (this._alive) finishStartupOk();
        else finishStartupFail(null, wire.stderr?.() ?? '');
      }, 10);
      t.unref?.();
      try {
        await startupPromise;
      } finally {
        clearTimeout(t);
      }
    }
    if (!this._alive) {
      const detail = (wire.stderr?.() ?? '').trim();
      throw new Error(`Claude를 시작하지 못했어요${detail ? `: ${clipText(detail, 300)}` : '.'}`);
    }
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
    const t = this.turn;
    if (t) {
      this.turn = undefined;
      const partial = t.parser.partialUsage();
      if (partial) t.input.onEvent({ kind: 'result', usage: partial, isError: true });
      t.resolve({ ok: false, ...(forceCancelled || t.cancelled ? { cancelled: true } : {}), error });
    }
    const s = this.self;
    if (s) {
      const selfPartial = s.parser.partialUsage();
      if (selfPartial) s.sink?.onEvent({ kind: 'result', usage: selfPartial, isError: true });
      this.endSelf({ ok: false, ...(forceCancelled || s.cancelled ? { cancelled: true } : {}), error });
    }
  }

  private tasksChanged(): void {
    try { this.onTasksChanged?.(); } catch { /* a listener never breaks the stream */ }
  }

  private handle(m: Record<string, unknown>): void {
    const type = m.type;
    if (type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string') this._ref = m.session_id;
    if (type === 'rate_limit_event' && m.rate_limit_info) {
      const reading = parseClaudeRateLimitEvent(rec(m.rate_limit_info));
      if (reading) {
        if (this.spec.account) reading.account = this.spec.account;
        try { this.onRateLimit?.(reading); } catch { /* listener never breaks stream */ }
      }
    }
    if (type === 'control_request') { void this.permission(m); return; }
    if (type === 'system' && typeof m.task_id === 'string') {
      const before = this.tasks.size;
      if (m.subtype === 'task_started') this.tasks.add(m.task_id);
      // the end of a task (completed / failed / killed / stopped): progress updates keep it pending
      else if (m.subtype === 'task_notification' && m.status !== 'running' && m.status !== 'pending') this.tasks.delete(m.task_id);
      if (this.tasks.size !== before) this.tasksChanged();
    }
    const t = this.turn;
    // our message echoed back: from here on the stream is this turn's; before it, a turn the CLI ran on its own
    if (t && type === 'user' && m.uuid === t.uuid) {
      t.seen = true;
      // the CLI took our message up: whatever it ran on its own before is over
      this.endSelf({ ok: true });
      return;
    }
    const isErrorResult = type === 'result' && (m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success'));
    // while a self-turn is active before our message is echoed, all output (including its interrupted result) goes to it;
    // without an open self-turn, a pre-echo error result (e.g. invalid --resume) still settles our pending prompt
    if (!t || (this.self && !t.seen) || (!t.seen && !t.cancelled && !isErrorResult)) { this.ownTurn(m); return; }
    for (const ev of t.parser.feed(`${JSON.stringify(m)}\n`)) t.input.onEvent(ev);
    if (type === 'result') {
      this.turn = undefined;
      this.lastUsed = Date.now();
      const isError = m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success');
      const text = typeof m.result === 'string' ? m.result : undefined;
      if (t.cancelled) t.resolve({ ok: false, cancelled: true, ...(text ? { text } : {}) });
      else t.resolve({ ok: !isError, ...(text ? { text } : {}), ...(isError ? { error: text || String(m.subtype ?? '실행 오류') } : {}) });
    }
  }

  /**
   * Output while no owner turn owns the stream: a turn the CLI started itself. It opens on the first answer, tool or
   * tool result (task notices and echoes alone open nothing) and ends on its `result`, which never ends an owner turn.
   */
  private ownTurn(m: Record<string, unknown>): void {
    const type = m.type;
    if (!this.self) {
      // a new message, content or a tool result opens it; a stray trailing event (message_stop…) does not
      const ev = rec(m.event).type;
      const opens = (type === 'stream_event' && (ev === 'message_start' || ev === 'content_block_start' || ev === 'content_block_delta'))
        || type === 'assistant' || (type === 'user' && m.isReplay !== true);
      if (!opens) return;
      let sink: SelfTurnSink | undefined;
      try { sink = this.onSelfTurn?.(); } catch { sink = undefined; }
      this.self = { parser: new StreamParser('claude'), cancelled: false, ...(sink ? { sink } : {}) };
    }
    const s = this.self;
    this.lastUsed = Date.now();
    if (type === 'user' && m.isReplay === true) return;
    if (s.sink) for (const ev of s.parser.feed(`${JSON.stringify(m)}\n`)) s.sink.onEvent(ev);
    if (type === 'result') {
      const isError = m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success');
      const text = typeof m.result === 'string' ? m.result : undefined;
      if (s.cancelled) this.endSelf({ ok: false, cancelled: true, ...(text ? { text } : {}) });
      else this.endSelf({ ok: !isError, ...(text ? { text } : {}), ...(isError ? { error: text || String(m.subtype ?? '실행 오류') } : {}) });
    }
  }

  private endSelf(r: AgentTurnResult): void {
    const s = this.self;
    if (!s) return;
    this.self = undefined;
    this.lastUsed = Date.now();
    try { s.sink?.end(r); } catch { /* the runner logs its own failures */ }
  }

  private async permission(m: Record<string, unknown>): Promise<void> {
    const req = rec(m.request);
    const requestId = m.request_id;
    if (req.subtype !== 'can_use_tool') {
      // nothing else is expected from the CLI; answer so it never waits on us
      this.wire?.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unsupported' } });
      return;
    }
    const toolName = typeof req.tool_name === 'string' ? req.tool_name : 'tool';
    const input = rec(req.input);
    const n = normalizeTool('claude', String(requestId), toolName, input);
    const paths = jsonPaths(n.input);
    let rewrittenCommand: string | undefined;
    const kind = claudeKind(toolName);
    const isBashStr = toolName === 'Bash' && typeof input.command === 'string';
    const canRewrite = isBashStr && !this.nestedSandbox;
    const ask: PermissionAsk = {
      id: String(requestId), tool: n.name, title: n.summary || (typeof req.description === 'string' ? req.description : toolName),
      ...(n.input ? { detail: clipText(n.input, 1500) } : {}), kind,
      ...(paths ? { paths } : {}),
      ...(isBashStr ? {
        command: input.command as string,
        ...(canRewrite ? {
          canRewriteCommand: true,
          rewriteCommand: (cmd: string) => { rewrittenCommand = cmd; },
        } : { canRewriteCommand: false }),
      } : kind === 'execute' ? { canRewriteCommand: false } : {}),
    };
    const t = this.turn;
    // a turn the CLI runs on its own asks like an owner turn (an owner turn still waiting for its echo keeps the cards)
    const asker = t ? t.input.askPermission : this.self?.sink?.askPermission;
    if (this.spec.plan) {
      // plan mode: reading is fine; the finished plan is shown to the owner (it lives only in the tool input) and the
      // turn ends there; the owner says go (or switches the mode) in the next message. Nothing else runs.
      if (toolName === 'ExitPlanMode' && t) {
        const plan = (typeof input.plan === 'string' ? input.plan.trim() : '') || latestPlanFile(typeof input.planFilePath === 'string' ? input.planFilePath : undefined, t.planFile, t.startedAt - 1000);
        if (plan) for (const ev of t.parser.planText(plan)) t.input.onEvent(ev);
        this.wire?.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: 'The plan was shown to the owner. Stop here and wait: the owner answers in the next message.' } } });
        return;
      }
      // reading, searching the web, sub-agents and the plan file itself are part of planning
      const planWrite = (toolName === 'Write' || toolName === 'Edit') && typeof input.file_path === 'string' && isPlanFile(input.file_path);
      if (ask.kind !== 'read' && ask.kind !== 'fetch' && !PLAN_TOOLS.has(toolName) && !planWrite) {
        this.wire?.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: 'Plan mode: do not change or run anything yet. Write the plan and call ExitPlanMode.' } } });
        return;
      }
      if (planWrite && t && !this.spec.readOnly) {
        t.planFile = String(input.file_path);
        this.wire?.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'allow', updatedInput: input } } });
        return;
      }
    }
    // plan mode reads still go through the shared policy: secrets and odd paths ask the owner like in auto mode
    const decision = this.spec.readOnly || !asker ? 'deny' : await asker(ask).catch(() => 'deny' as const);
    const effectiveInput = decision !== 'deny' && rewrittenCommand !== undefined ? { ...input, command: rewrittenCommand } : input;
    const response = decision === 'deny'
      ? { behavior: 'deny', message: this.spec.readOnly ? '이 단계는 읽기 전용이에요.' : '사용자가 허락하지 않았어요.' }
      : { behavior: 'allow', updatedInput: effectiveInput };
    this.wire?.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }
}
