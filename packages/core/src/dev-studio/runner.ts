/**
 * Multi-model Dev Studio runner: runs prompts across Claude Code, Codex, Antigravity, OpenCode, Gemini CLI,
 * and direct API models inside the session repo with streaming deltas/tools, multi-agent turns, worktree forks,
 * cross-model reviews, live permissions/subsessions, and restart recovery. Prompt bodies are never logged.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { defaultAccountForVendor } from '../llm/accounts.js';
import { llmErrorKind } from '../llm/error-kind.js';
import { extractStructuredJson } from '../llm/gemini.js';
import { isApiVendor, runOpenAiCompat } from '../llm/openai-compat.js';
import { estimateKrw, KRW_PER_USD } from '../llm/price.js';
import type { ApiVendor } from '../llm/types.js';
import { maskSensitiveText } from '../lib/mask.js';
import { isAcpInstalled } from './agents/acp-registry.js';
import { ApiAgentConnection } from './agents/api-agent.js';
import { ApiChatConnection } from './agents/api-chat.js';
import { autoVerdict, type ApprovalMode, type PolicyContext } from './agents/policy.js';
import { warmSandboxExecAvailability } from './agents/policy-python-sandbox.js';
import { AgentPool, defaultConnectionFactory } from './agents/pool.js';
import type { AgentConnection, AgentSpec, AgentTurnResult, PermissionAsk, PermissionDecision, SelfTurnSink } from './agents/types.js';
import { killProcessGroup } from './agents/wire.js';
import { isImageAttachment, type AttachStore } from './attach.js';
import { DevBus } from './bus.js';
import { CollabRunner, type CollabExec } from './collab.js';
import { ConsultDesk } from './consult.js';
import { DevProjectStore, isCoordinatorCapableModel, isProjectMainSession, projectCoordinatorBlock, type DevStudioProject } from './dev-projects.js';
import { AUTO_FALLBACK_MIN_WAIT_MS, pickFallbackModel, suggestFallbackModel, type ClaudeAccountChoice, type DevAccountRouter } from './fallback.js';
import { defaultCoordinatorBlock, recommendOrchestrationRoles } from './harness.js';
import { isHubUnreachableError, type DevApiCaller } from './hub-api-proxy.js';
import { KeyedMutex, lruSet, oneLine, readJsonFile, rec } from './internal/json-store.js';
import { buildInvocation } from './invocation.js';
import { interruptedResumePrompt, isSessionResumable, LiveTurnJournal, MAX_RESUME_ATTEMPTS } from './live-journal.js';
import { devRateLimitKey } from './opencode-usage.js';
import { OrchestrationDesk } from './orchestration.js';
import { expandSlashCommand, loadRepoPluginManifest } from './plugin-manifest.js';
import type { PrCache } from './prs.js';
import {
  ExternalScanner, externalSummary, gitCmd, gitSnapshot, isAllowedRepoPath, listStudioSessions, loadStudioSession,
  mergeTurns, overlaySummary, saveStudioSession, sourceOfId, studioSummary,
} from './scanner.js';
import { mergeClaudeRateLimit, StreamParser, type RunEvent } from './stream-parse.js';
import { findMatchingChild, normalizeFeatureKey, SubsessionDesk, type FindReusableChildQuery } from './subsessions.js';
import { ASIDE_BROWSER_RULE, asideBrowserRule, buildAgentPath, hasAside, installedClis, toolsRule } from './tools-rule.js';
import { AUTO_CONTINUE_GRACE_MS, buildUsageLimitState, detectUsageLimit, usageLimitContinuePrompt } from './usage-limit.js';
import { buildDevUsageEvent, defaultDevAccount, DevUsageLedger, type DevUsageEvent } from './usage-rollup.js';
import { applyWorktreeSetup } from './worktree-setup.js';
import {
  devModels, isDirectApiModel, resolveDevModel, resolveSpokenDevModel,
  type DevApprovalMode, type DevBrowserShowHandler, type DevChildReportSender, type DevCleanupChildrenHandler,
  type DevEffort, type DevIssueRef, type DevModelOption, type DevOwnerAsk, type DevPermission, type DevQueuedMessage,
  type DevRateLimitReading, type DevReviewPayload, type DevSessionStatus, type DevSessionSummary,
  type DevSubsessionProposal, type DevTool, type DevTurn, type DevTurnUsage, type DevUsageLimitState,
  type DevWaitForCiHandler, type DevWorkerRole, type HostId, type StoredStudioSession, type Vendor,
} from './types.js';

const execFileAsync = promisify(execFile);
const RUN_TIMEOUT_MS = 20 * 60_000, RUN_HARD_CAP_MS = 4 * 60 * 60_000, REVIEW_TIMEOUT_MS = 6 * 60_000;
const CONTEXT_CHARS = 12_000, PERMISSION_TIMEOUT_MS = 10 * 60_000, QUEUE_MAX = 20, CANCEL_GRACE_MS = 15_000, MAX_TURN_ATTEMPTS = 5;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const ONE_SHOT_VENDORS = new Set<Vendor>(['claude', 'codex', 'agy']);
const ONE_SHOT_REVIEW_VENDORS = new Set<Vendor>(['claude', 'codex', 'agy', 'opencode', 'gemini']);
const REVIEW_LOCKFILE_EXCLUDES = [':!package-lock.json', ':!pnpm-lock.yaml', ':!yarn.lock', ':!bun.lockb', ':!bun.lock', ':!Cargo.lock', ':!Podfile.lock', ':!Package.resolved', ':!poetry.lock', ':!Gemfile.lock', ':!go.sum'];
const VENDOR_WORDS: Record<string, Vendor> = { claude: 'claude', codex: 'codex', agy: 'agy', gemini: 'agy', antigravity: 'agy', opencode: 'opencode', deepseek: 'deepseek', kimi: 'kimi', moonshot: 'kimi', grok: 'grok', cursor: 'cursor', copilot: 'copilot', qwen: 'qwen' };

const appError = (status: number, code: string, easy: string): Error => Object.assign(new Error(code), { status, code, easy });
const notFound = (easy = '세션을 찾지 못했어요.') => appError(404, 'not_found', easy);
const staleQueueErr = () => appError(409, 'stale_queue', '이미 실행됐거나 지워진 메시지예요.');
const queueFullErr = () => appError(409, 'queue_full', `대기 메시지는 ${QUEUE_MAX}개까지예요.`);
const shortId = (prefix: string, len = 8): string => `${prefix}-${crypto.randomUUID().slice(0, len)}`;
const sysTurn = (text: string, at = new Date().toISOString()): DevTurn => ({ id: shortId('s'), role: 'system', text, at, status: 'done' });
const isValidRef = (ref: string): boolean => BRANCH_RE.test(ref) && !ref.includes('..') && !ref.startsWith('-');
const spanText = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)}분` : `${Math.round(ms / 1000)}초`);
const failText = (why: string, text: string): string => (text ? `${text}\n\n실행 오류: ${why}` : `실행 오류: ${why || '응답이 비어 있어요.'}`);
const bypassFor = (mode: DevApprovalMode | undefined, confined: boolean | undefined): boolean => (mode ?? 'auto') === 'auto' && !confined;
const toolOutputText = (turn: DevTurn): string => (turn.tools ?? []).map((t) => [t.summary, t.output].filter(Boolean).join('\n')).filter(Boolean).join('\n').slice(0, 8000);

function summarizeTurnTools(tools: readonly DevTool[] | undefined): string | undefined {
  if (!tools?.length) return undefined;
  const done = tools.filter((t) => t.status === 'done').length;
  const err = tools.filter((t) => t.status === 'error').length;
  const items = tools.slice(-8).map((t) => `${t.name}(${t.status})${t.summary ? `:${oneLine(t.summary).slice(0, 60)}` : ''}`);
  return `${tools.length} tools (${done} done${err ? `, ${err} error` : ''}): ${items.join('; ')}`.slice(0, 600);
}

async function probeWorktreeHasDiff(
  repoPath: string | undefined,
  headBefore: string | undefined,
  turnDiffStat?: string,
): Promise<boolean | undefined> {
  if (turnDiffStat?.trim()) return true;
  if (!repoPath || !fsSync.existsSync(repoPath)) return undefined;
  const inGit = (await gitCmd(repoPath, ['rev-parse', '--is-inside-work-tree'], 3000).catch(() => '')).trim();
  if (inGit !== 'true') return undefined;
  if (headBefore !== undefined) {
    const headAfter = (await gitCmd(repoPath, ['rev-parse', '--verify', 'HEAD'], 3000).catch(() => '')).trim();
    if (headAfter && headAfter !== headBefore) return true;
  }
  const statusOut = (await gitCmd(repoPath, ['status', '--porcelain'], 3000).catch(() => '')).trim();
  if (statusOut.length > 0) return true;
  const diffStat = (await gitCmd(repoPath, ['diff', '--stat', 'HEAD'], 3000).catch(() => '')).trim();
  return diffStat.length > 0;
}

function pickTruthy<T extends object, K extends keyof T>(src: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const k of keys) if (src[k]) out[k] = src[k];
  return out;
}
function pickDefined<T extends object, K extends keyof T>(src: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

const ReviewOutSchema = z.object({
  verdict: z.enum(['approved', 'changes_requested', 'comment']),
  summary: z.string().min(1).max(1500),
  issues: z.array(z.object({ severity: z.enum(['high', 'medium', 'low']), file: z.string().max(240).optional(), detail: z.string().min(1).max(600) })).max(12).default([]),
});
const REVIEW_JSON_SCHEMA = (() => { const s = z.toJSONSchema(ReviewOutSchema) as Record<string, unknown>; delete s.$schema; return JSON.stringify(s); })();

export function agyCliHasConversation(home: string, id: string): boolean {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return true;
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  return !fsSync.existsSync(dir) || fsSync.existsSync(path.join(dir, `${id}.db`)) || fsSync.existsSync(path.join(dir, `${id}.pb`));
}

export function isStaleResume(text: string): boolean {
  return /trajectory not found|conversation not found|session not found|no conversation found|thread not found|no rollout found|could not find (the )?(session|conversation)/i.test(text);
}

// ---- CLI process ----

export interface SpawnCliResult { ok: boolean; stdout: string; stderr: string; code: number | null; aborted?: boolean }
export type CliInvoker = (bin: string, args: string[], opts: { cwd: string; timeoutMs: number; signal: AbortSignal; onStdout?: (chunk: string) => void; input?: string; env?: Record<string, string | undefined> }) => Promise<SpawnCliResult>;

export const defaultCliInvoker: CliInvoker = (bin, args, opts) =>
  new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: buildAgentPath(process.env.PATH, os.homedir()) };
    if (opts.env) for (const [k, v] of Object.entries(opts.env)) if (v === undefined) delete env[k]; else env[k] = v;
    if (!opts.cwd || !fsSync.existsSync(opts.cwd)) return resolve({ ok: false, stdout: '', stderr: '작업 폴더가 없어요.', code: null });
    if (opts.signal.aborted) return resolve({ ok: false, stdout: '', stderr: '사용자가 실행을 중지했어요.', code: null, aborted: true });
    const child = spawn(bin, args, { cwd: opts.cwd, env, stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    if (opts.input !== undefined && child.stdin) { child.stdin.on('error', () => undefined); child.stdin.end(opts.input); }
    let stdout = '', stderr = '', settled = false, killTimer: NodeJS.Timeout | undefined;
    const clearKill = () => { if (killTimer) { clearTimeout(killTimer); killTimer = undefined; } };
    const terminateGroup = () => { killProcessGroup(child, 'SIGTERM'); killTimer ??= setTimeout(() => { killProcessGroup(child, 'SIGKILL'); }, 3000); killTimer.unref?.(); };
    const finish = (res: SpawnCliResult) => { if (settled) return; settled = true; clearTimeout(timer); opts.signal.removeEventListener('abort', onAbort); resolve(res); };
    const onAbort = () => { terminateGroup(); finish({ ok: false, stdout, stderr: stderr || '사용자가 실행을 중지했어요.', code: null, aborted: true }); };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { terminateGroup(); finish({ ok: false, stdout, stderr: `${stderr}\n시간 초과(${Math.round(opts.timeoutMs / 1000)}초)`.trim(), code: null }); }, opts.timeoutMs);
    // Multibyte UTF-8 split across chunks decodes cleanly via Node's internal StringDecoder('utf8').
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (piece: string) => { stdout = (stdout + piece).slice(-400_000); opts.onStdout?.(piece); });
    child.stderr!.on('data', (piece: string) => { if (stderr.length < 40_000) stderr += piece; });
    child.on('error', (err) => { clearKill(); finish({ ok: false, stdout, stderr: err.message, code: null }); });
    child.on('close', (code) => { clearKill(); finish({ ok: code === 0, stdout, stderr, code }); });
  });

// ---- pure helpers ----

function openCodeFallbackFor(model: DevModelOption): DevModelOption | null {
  if (model.vendor === 'deepseek') return resolveDevModel('opencode:opencode-go/deepseek-v4.1-flash');
  return model.vendor === 'kimi' && model.model ? resolveDevModel('opencode:opencode-go/kimi-k3.1-pro') : null;
}

export function parseMentions(prompt: string, participants: string[]): { targets: string[]; prompt: string } {
  const targets: string[] = [];
  const add = (id: string) => { if (!targets.includes(id)) targets.push(id); };
  const stripped = prompt.replace(/(^|\s)@([A-Za-z][A-Za-z0-9._-]{1,40}:[A-Za-z0-9][A-Za-z0-9._/-]{0,120}|[A-Za-z가-힣][A-Za-z0-9가-힣._-]{1,80})(?=[.,!?]*(?:\s|$))/g, (whole, lead: string, word: string) => {
    const lower = word.toLowerCase().replace(/[.,!?]+$/, '');
    if (lower === 'gemini') {
      add(participants.find((id) => resolveDevModel(id).vendor === 'gemini') ?? participants.find((id) => resolveDevModel(id).vendor === 'agy') ?? resolveDevModel(isAcpInstalled('gemini') ? 'gemini' : 'agy').id);
      return lead;
    }
    const vendor = VENDOR_WORDS[lower];
    if (vendor) { add(participants.find((id) => resolveDevModel(id).vendor === vendor) ?? resolveDevModel(vendor).id); return lead; }
    const spoken = resolveSpokenDevModel(lower);
    if (spoken) { add(spoken.id); return lead; }
    const prefix = /^(claude|codex|agy|opencode|gemini|deepseek|kimi|grok|cursor|copilot|qwen):/.exec(lower);
    if (prefix) { const resolved = resolveDevModel(word); if (resolved.vendor === prefix[1]) { add(resolved.id); return lead; } }
    return whole;
  });
  return { targets, prompt: stripped.replace(/[ \t]{2,}/g, ' ').trim() };
}

function speaker(t: DevTurn): string {
  if (t.role === 'user') return '사용자';
  if (t.role === 'message') return `메시지 ← ${t.from?.title ?? '다른 세션'}`;
  if (t.role === 'review') return `검토 · ${t.model ?? ''}`;
  if (t.role === 'system') return '시스템';
  return t.model ? resolveDevModel(t.model).label : '에이전트';
}

function compactContextText(text: string): string {
  return text.replace(LANGUAGE_RULE, '').replace(WAIT_RULE, '').replace(ASIDE_BROWSER_RULE, '').replace(/\(Installed CLIs on this machine:[^)\n]+\)/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function transcriptContext(turns: DevTurn[], budget = CONTEXT_CHARS): string {
  const out: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (!t.text || t.status === 'running') continue;
    const cleaned = compactContextText(t.text);
    if (!cleaned) continue;
    const tools = t.tools?.length ? `\n(도구: ${t.tools.slice(0, 8).map((x) => `${x.name} ${x.summary}`.trim()).join(' · ')})` : '';
    const line = `[${speaker(t)}] ${cleaned.slice(0, 2500)}${tools}`;
    if (used + line.length > budget && out.length) break;
    out.unshift(line); used += line.length;
  }
  return out.join('\n\n');
}

export const LANGUAGE_RULE = '(Language: reply to the owner in Korean. Write anything meant only for another agent, such as a propose_subsession brief, in English.)';
export const WAIT_RULE = "(Background work: do not end your turn just to wait for background jobs, CI, deploys or another agent's review. Wait for them inside this turn (poll or block on them) and report the outcome. If you truly must stop before they finish, say exactly what is still running and what is left to do.)";
export const TOOLS_RULE = toolsRule(installedClis());

export function buildTurnPrompt(p: {
  contextTurns: DevTurn[]; model: DevModelOption; prompt: string; resumed: boolean;
  previous?: { label: string; text: string }; skipMessages?: boolean; tools?: string;
  browser?: string; projectBlock?: string; forceProjectBlock?: boolean;
}): string {
  const turns = p.skipMessages ? p.contextTurns.filter((t) => t.role !== 'message') : p.contextTurns;
  const prevTrimmed = p.previous?.text.trim() ?? '';
  let context = '';
  if (p.resumed) {
    let lastOwn = -1;
    const own = (t: DevTurn) => t.role === 'assistant' && t.model === p.model.id && t.collabRole !== 'consult';
    turns.forEach((t, i) => { if (own(t)) lastOwn = i; });
    const others = turns.slice(lastOwn + 1).filter((t) => (t.role !== 'user' || lastOwn >= 0) && !own(t) && (!prevTrimmed || t.text.trim() !== prevTrimmed));
    if (others.length && lastOwn >= 0) context = `그 사이 다른 참여자들의 대화:\n${transcriptContext(others, 8000)}`;
  } else if (turns.length) {
    const deduped = prevTrimmed ? turns.filter((t) => t.text.trim() !== prevTrimmed) : turns;
    if (deduped.length) context = `이 세션의 지금까지 대화(여러 AI가 함께 쓰는 공용 대화록):\n${transcriptContext(deduped)}`;
  }
  const trailing = p.resumed
    ? [LANGUAGE_RULE, ...(p.forceProjectBlock && p.projectBlock ? [p.projectBlock] : [])]
    : [p.browser ?? asideBrowserRule(hasAside()), LANGUAGE_RULE, WAIT_RULE, p.tools ?? TOOLS_RULE, ...(p.projectBlock ? [p.projectBlock] : [])];
  return [
    context, context ? '---' : '',
    p.previous ? `앞 단계 ${p.previous.label}의 답:\n${p.previous.text.slice(0, 8000)}\n\n위 답을 이어받아 처리하세요(검토·보완·구현).` : '',
    context || p.previous ? `새 지시:\n${p.prompt}` : p.prompt,
    ...trailing,
  ].filter(Boolean).join('\n\n');
}

export function shiftToolsForTrim(turn: DevTurn): void {
  const lead = turn.text.length - turn.text.trimStart().length;
  if (lead <= 0) return;
  for (const t of turn.tools ?? []) if (t.textAt !== undefined) t.textAt = Math.max(0, t.textAt - lead);
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || `task-${crypto.randomBytes(3).toString('hex')}`;
}

export function worktreeAddArgs(repoRoot: string, slug: string, branch: string, startPoint?: string): { worktreePath: string; args: string[] } {
  const worktreePath = path.join(repoRoot, '.ax-worktrees', slug);
  return { worktreePath, args: ['worktree', 'add', ...(startPoint ? ['--no-track'] : []), worktreePath, '-b', branch, ...(startPoint ? [startPoint] : [])] };
}

// ---- runner types ----

export interface RunnerDeps {
  axHome: string; userHome?: string; invoke?: CliInvoker; bus?: DevBus; attach?: AttachStore; scanner?: ExternalScanner;
  hostId?: HostId; extraRoots?: string[]; onChange?: (sessionId: string) => void; exec?: CollabExec;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
  onApprovalNeeded?: (sessionId: string) => void; agents?: AgentPool | false;
  onPermission?: (sessionId: string, permission: DevPermission) => void; onProposal?: (sessionId: string, proposal: DevSubsessionProposal) => void;
  permissionTimeoutMs?: number; cancelGraceMs?: number; usageLimitGraceMs?: number; journalFlushMs?: number;
  collabTimeouts?: Partial<Record<'discuss' | 'implement' | 'review' | 'test' | 'git' | 'push' | 'gh', number>>;
  onTurnUsage?: (event: DevUsageEvent) => void; onRateLimit?: (reading: DevRateLimitReading) => void;
  accountRouter?: DevAccountRouter; autoFallbackOnLimit?: boolean; readOnly?: boolean;
  providerKey?: (vendor: ApiVendor) => Promise<string | undefined>; apiCaller?: DevApiCaller;
  checkApiBudget?: (vendor: ApiVendor, signal?: AbortSignal) => Promise<boolean>;
  apiBaseUrl?: (vendor: ApiVendor) => string | undefined; apiDisabledReason?: string; fetch?: typeof fetch;
  codexEnabled?: boolean; availableModels?: () => readonly DevModelOption[]; browserShow?: DevBrowserShowHandler;
  projectStore?: DevProjectStore; archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  prCache?: PrCache; reportParent?: DevChildReportSender; cleanupChildren?: DevCleanupChildrenHandler;
  waitForCi?: DevWaitForCiHandler; stallThresholdMs?: number; stallRenotifyMs?: number; stallCheckIntervalMs?: number;
  runTimeoutMs?: number; resolveImageConfig?: () => Promise<{ apiKey?: string; model?: string }>;
}

export interface ActiveRun {
  status: DevSessionStatus; controller: AbortController; startedAt: number; lastActivityAt?: number;
  turn?: DevTurn; cwd?: string; side?: Set<DevTurn>;
  selfSide?: Set<{ turn: DevTurn; cwd: string; promote: (run: ActiveRun) => void }>;
  self?: boolean; steering?: boolean; reviewTurnId?: string; orchTask?: { runId: string; taskId: string }; busyMessage?: string;
}

export interface SendInput { sessionId: string; prompt: string; targets?: string[]; mode?: 'each' | 'relay'; images?: string[]; model?: string; repoPath?: string }

type LoadedSession = { summary: DevSessionSummary; turns: DevTurn[]; overlay: StoredStudioSession | null; externalId?: string };
type TurnStreamState = { resultText: string; errorText: string; sessionRef?: string };

export class DevRunner {
  readonly bus: DevBus;
  readonly scanner: ExternalScanner;
  readonly pending = new Set<Promise<unknown>>();
  readonly collab: CollabRunner;
  readonly agents?: AgentPool;
  readonly journal: LiveTurnJournal;
  readonly subsessions: SubsessionDesk;
  readonly orchestration: OrchestrationDesk;
  readonly consults: ConsultDesk;
  readonly usageLedger: DevUsageLedger;
  readonly projectStore: DevProjectStore;

  private readonly invoke: CliInvoker;
  private readonly userHome: string;
  private readonly active = new Map<string, ActiveRun>();
  private readonly mutex = new KeyedMutex();
  private readonly asks = new Map<string, { sessionId: string; perm: DevPermission; key: string | null; turn: DevTurn; settle: (d: PermissionDecision, state: DevPermission['state']) => void }>();
  private readonly approvalModes = new Map<string, DevApprovalMode>();
  private readonly pendingCliRotate = new Set<string>();
  private readonly sessionAllows = new Map<string, Set<string>>();
  private readonly inFlight = new Map<string, { sessionId: string; vendor: Vendor; ref: () => string | undefined }>();
  private readonly latestRateLimits = new Map<string, DevRateLimitReading>();
  private readonly queued = new Set<string>();
  private readonly paused = new Set<string>();
  private readonly draining = new Set<string>();
  private readonly queuedReviews = new Map<string, { sessionId: string; reviewTurnId: string }>();
  private readonly drainingReviews = new Map<string, string>();
  private readonly deleteGen = new Map<string, number>();
  private readonly usageLimitTimers = new Map<string, NodeJS.Timeout>();
  private static readonly DELETE_GEN_MAX = 2048;
  private recovered: Promise<void> = Promise.resolve();
  private archivedSessionsSource?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;

  constructor(readonly deps: RunnerDeps) {
    this.userHome = deps.userHome ?? os.homedir();
    this.invoke = deps.invoke ?? defaultCliInvoker;
    this.archivedSessionsSource = deps.archivedSessions;
    this.usageLedger = new DevUsageLedger(deps.axHome);
    this.projectStore = deps.projectStore ?? new DevProjectStore(path.join(deps.axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
    const liveOff = deps.readOnly === true || deps.agents === false || process.env.AX_DEV_LIVE_AGENTS === '0' || (deps.agents === undefined && deps.invoke !== undefined);
    if (!liveOff) {
      warmSandboxExecAvailability();
      const apiOpts = deps.providerKey || deps.apiCaller || deps.apiDisabledReason ? {
        factory: defaultConnectionFactory(undefined, {
          providerKey: deps.providerKey ?? (async () => undefined), ...pickDefined(deps, ['apiCaller', 'apiDisabledReason', 'fetch']),
          ...(deps.checkApiBudget ? { checkBudget: deps.checkApiBudget } : {}), ...(deps.apiBaseUrl ? { baseUrl: deps.apiBaseUrl } : {}),
        }),
      } : undefined;
      this.agents = deps.agents || new AgentPool(apiOpts);
    }
    if (this.agents) {
      this.agents.onSelfTurn = (owner, conn) => this.openSelfTurn(owner, conn);
      this.agents.onTasksChanged = (owner) => this.changed(owner);
      this.agents.onRateLimit = (_owner, reading) => this.recordRateLimit(reading);
    }
    this.bus = deps.bus ?? new DevBus();
    const devDir = path.join(deps.axHome, 'dev-studio');
    this.journal = new LiveTurnJournal(devDir, deps.journalFlushMs);
    if (!deps.readOnly) { this.recovered = this.recoverInterrupted(devDir); this.track(this.recovered); }
    this.scanner = deps.scanner ?? new ExternalScanner(this.userHome);
    this.collab = new CollabRunner(this);
    this.subsessions = new SubsessionDesk(this);
    if (!deps.readOnly) this.track(this.subsessions.startHydration());
    this.orchestration = new OrchestrationDesk(this);
    this.consults = new ConsultDesk(this);
  }

  get hostId(): HostId { return this.deps.hostId ?? 'server'; }
  rateLimits(): DevRateLimitReading[] { return [...this.latestRateLimits.values()]; }
  status(sessionId: string): DevSessionStatus { return this.active.get(sessionId)?.status ?? 'idle'; }
  liveTurn(sessionId: string): DevTurn | undefined { return this.active.get(sessionId)?.turn; }
  liveActivityAt(sessionId: string): number | undefined { const r = this.active.get(sessionId); return r ? (r.lastActivityAt ?? r.startedAt) : undefined; }
  runningSessionIds(): string[] { return [...this.active.keys()]; }
  touchActivity(sessionId: string): void { const r = this.active.get(sessionId); if (r) r.lastActivityAt = Date.now(); }
  runSignal(sessionId: string): AbortSignal | undefined { return this.active.get(sessionId)?.controller.signal; }
  sideTurns(sessionId: string): DevTurn[] { return [...(this.active.get(sessionId)?.side ?? [])]; }
  runCwd(sessionId: string): string | undefined { return this.active.get(sessionId)?.cwd; }
  isRunning(sessionId: string): boolean { return this.active.has(sessionId); }
  isBusy(sessionId: string): boolean { return this.active.has(sessionId) || this.draining.has(sessionId) || (this.agents?.hasBusy(sessionId) ?? false); }
  approvalModeOf(sessionId: string): DevApprovalMode | undefined { return this.approvalModes.get(sessionId); }
  backgroundTasks(sessionId: string): number { return this.agents?.pendingTasks(sessionId) ?? 0; }
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void { this.archivedSessionsSource = fn; }
  changed(sessionId: string): void { try { this.deps.onChange?.(sessionId); } catch { /* ignore */ } }
  setStatus(sessionId: string, status: DevSessionStatus): void { this.bus.emit(sessionId, { type: 'status', data: { sessionId, status } }); this.changed(sessionId); }
  withSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> { return this.mutex.withLock(sessionId, fn); }
  async idle(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending]); }
  stop(sessionId: string, reason?: 'steering'): boolean { const r = this.active.get(sessionId); if (!r) return false; r.controller.abort(reason); return true; }
  pendingPermissions(sessionId: string): DevPermission[] { return [...this.asks.values()].filter((a) => a.sessionId === sessionId).map((a) => ({ ...a.perm })); }
  availableModels(): readonly DevModelOption[] { return this.deps.availableModels?.() ?? devModels(this.deps.userHome, { codexEnabled: this.deps.codexEnabled !== false }); }
  checkRepo(repoPath: string): void { if (!repoPath || !isAllowedRepoPath(repoPath, this.userHome, this.deps.extraRoots ?? [])) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.'); }
  runDir(repoPath: string): string { this.checkRepo(repoPath); if (!fsSync.existsSync(repoPath)) throw appError(400, 'invalid_repo', '작업 폴더가 없어요.'); return repoPath; }
  async getProject(projectId: string | undefined): Promise<DevStudioProject | undefined> { return projectId ? this.projectStore.get(projectId).catch(() => undefined) : undefined; }
  runningCliIds(): string[] { return [...this.inFlight.values()].flatMap((r) => { const ref = r.ref(), id = ref ? `${r.vendor}:${ref}` : ''; return id && id !== r.sessionId ? [id] : []; }); }
  track(p: Promise<unknown>): void { const safe = p.catch((e) => { console.error(`[dev-studio] run failed: ${(e as Error)?.message ?? e}`); }); this.pending.add(safe); void safe.finally(() => this.pending.delete(safe)); }

  private emitTurn(sessionId: string, turn: DevTurn): void { this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn } }); }
  private emitPerm(sessionId: string, turnId: string, perm: DevPermission): void { this.bus.emit(sessionId, { type: 'permission', data: { sessionId, turnId, permission: { ...perm } } }); }
  private expireTurnAsks(turn: DevTurn): void { for (const [id, a] of this.asks) if (a.turn === turn) { a.settle('deny', 'expired'); this.asks.delete(id); } }
  private detachTurn(sessionId: string, turn: DevTurn, emit = true): void {
    const r = this.active.get(sessionId);
    if (r?.turn === turn) delete r.turn;
    r?.side?.delete(turn);
    if (emit) { const { mirrored: _m, ...pub } = turn; this.emitTurn(sessionId, pub); }
  }
  private overlayDefaults(loaded: LoadedSession, extra: Partial<Parameters<DevRunner['ensureOverlay']>[1]> = {}) {
    return { title: loaded.summary.title, repoPath: loaded.summary.repoPath, model: loaded.summary.model, externalId: loaded.externalId, participants: loaded.summary.participants, ...extra };
  }
  private updateStored(sessionId: string, fn: (s: StoredStudioSession) => boolean | void): Promise<boolean> {
    return this.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.deps.axHome, sessionId);
      if (!s || fn(s) === false) return false;
      await saveStudioSession(this.deps.axHome, s);
      return true;
    });
  }
  private withOverlay<T>(sessionId: string, loaded: LoadedSession, delGen: number, fn: (o: StoredStudioSession) => T, opts?: { defaults?: Partial<Parameters<DevRunner['ensureOverlay']>[1]>; notFoundMsg?: string }): Promise<T> {
    return this.withSession(sessionId, async () => {
      if ((this.deleteGen.get(sessionId) ?? 0) !== delGen) throw notFound(opts?.notFoundMsg);
      const overlay = await this.ensureOverlay(sessionId, this.overlayDefaults(loaded, opts?.defaults));
      const res = fn(overlay);
      await saveStudioSession(this.deps.axHome, overlay);
      return res;
    });
  }
  private async clearNeedsOwner(sessionId: string, loaded: LoadedSession, detail: string): Promise<void> {
    if (loaded.overlay?.collab?.status === 'needs_owner' && loaded.overlay.collab.stage !== 'approval') {
      await this.collab.resolveNeedsOwner(sessionId, { status: 'done', includeApproval: false, detail, reason: 'new_turn' }).catch(() => undefined);
    }
  }

  recordRateLimit(reading: DevRateLimitReading): void {
    const normalized: DevRateLimitReading = { ...reading, account: reading.account || defaultDevAccount(reading.vendor) };
    const key = devRateLimitKey(normalized), prev = this.latestRateLimits.get(key);
    this.latestRateLimits.set(key, prev && reading.vendor === 'claude' ? mergeClaudeRateLimit(prev, normalized) : normalized);
    try { this.deps.onRateLimit?.(normalized); } catch { /* telemetry never breaks turns */ }
  }
  private recordLimitHit(model: DevModelOption, account: string, hit: NonNullable<ReturnType<typeof detectUsageLimit>>, at: string): void {
    const resetsAt = Math.floor(hit.resetsAt.getTime() / 1000);
    this.recordRateLimit({ vendor: model.vendor, account, status: 'rejected', fiveHour: { utilization: 1, resetsAt }, raw: { source: 'dev-studio', kind: hit.kind, reason: hit.reason, resetsAt }, at });
  }
  recordTurnUsage(p: { sessionId: string; sessionTitle?: string; repoPath?: string; worktree?: boolean; turn: DevTurn; model: DevModelOption; account?: string; ok: boolean; errorText?: string }): void {
    const u = p.turn.usage;
    if (!u) return;
    const account = p.account || u.account || defaultDevAccount(p.model.vendor, p.model.model);
    const estKrw = (u.estKrw && u.estKrw > 0) ? u.estKrw
      : (u.costUsd && u.costUsd > 0) ? Math.round(u.costUsd * KRW_PER_USD * 100) / 100
      : estimateKrw(p.model.vendor, p.model.model || p.model.id, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens);
    p.turn.usage = { ...u, account, ...(estKrw > 0 ? { estKrw } : {}) };
    const ev = buildDevUsageEvent({
      id: `${this.hostId}:${p.turn.id}`, at: p.turn.at, host: this.hostId, sessionId: p.sessionId, vendor: p.model.vendor, model: p.model.id, account, ok: p.ok, usage: p.turn.usage, source: 'studio',
      ...pickTruthy(p, ['sessionTitle', 'repoPath']), ...(p.worktree !== undefined ? { worktree: p.worktree } : {}),
      ...(p.turn.collabRole ? { collabRole: p.turn.collabRole } : p.turn.role === 'review' ? { collabRole: 'review' } : {}),
      ...(!p.ok && p.errorText ? { errorKind: llmErrorKind(p.errorText) ?? undefined } : {}),
    });
    void this.usageLedger.record(ev).catch(() => undefined);
    try { this.deps.onTurnUsage?.(ev); } catch { /* telemetry never breaks turns */ }
  }
  async storeTurn(sessionId: string, turn: DevTurn): Promise<void> {
    await this.updateStored(sessionId, (s) => { s.turns.push(turn); s.updatedAt = turn.at; });
    this.emitTurn(sessionId, turn); this.changed(sessionId);
  }

  // ---- permissions ----

  answerPermission(sessionId: string, permissionId: string, decision: PermissionDecision): DevPermission | null {
    const a = this.asks.get(permissionId);
    if (!a || a.sessionId !== sessionId) return null;
    const d: PermissionDecision = decision === 'allow_session' && !a.key ? 'allow' : decision;
    if (d === 'allow_session' && a.key) { const set = this.sessionAllows.get(sessionId) ?? new Set<string>(); set.add(a.key); this.sessionAllows.set(sessionId, set); }
    a.settle(d, d === 'deny' ? 'denied' : 'allowed');
    return { ...a.perm };
  }

  private async policyFor(sessionId: string, cwd: string): Promise<{ mode: ApprovalMode; ctx: PolicyContext }> {
    const [stored, branch] = await Promise.all([
      loadStudioSession(this.deps.axHome, sessionId).catch(() => null),
      gitCmd(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000).then((b) => b.trim()).catch(() => ''),
    ]);
    const mode: ApprovalMode = stored?.approvalMode === 'ask' ? 'ask' : 'auto';
    return {
      mode,
      ctx: {
        cwd, home: this.userHome, ...(mode === 'auto' && !stored?.confined ? { anywhere: true } : {}),
        ...(stored?.confined ? { confined: true } : {}), ...(this.deps.attach ? { extraDirs: [this.deps.attach.dir] } : {}),
        ...(branch && branch !== 'HEAD' ? { branch } : {}),
      },
    };
  }

  private async askOwner(sessionId: string, turn: DevTurn, ask: PermissionAsk, signal: AbortSignal, policy?: { mode: ApprovalMode; ctx: PolicyContext }): Promise<PermissionDecision> {
    if (policy && ask.kind === 'execute' && /\bpush\b/.test(ask.command ?? ask.title)) {
      const dir = ask.cwd || policy.ctx.cwd, g = (args: string[]) => gitCmd(dir, args, 3000).then((b) => b.trim()).catch(() => '');
      const [branch, dest, remotePushCfg, pushDefault] = await Promise.all([
        g(['rev-parse', '--abbrev-ref', 'HEAD']), g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']),
        g(['config', '--get-regexp', '^remote\\..*\\.push$']), g(['config', '--get', 'push.default']),
      ]);
      const destBranch = dest.includes('/') ? dest.slice(dest.indexOf('/') + 1) : '';
      const known = branch && branch !== 'HEAD' && !remotePushCfg && pushDefault !== 'matching' ? (destBranch && destBranch !== branch ? destBranch : branch) : '';
      const { branch: _old, ...rest } = policy.ctx;
      policy = { ...policy, ctx: { ...rest, ...(known ? { branch: known } : {}) } };
    }
    if (signal.aborted) return 'deny';
    const perm: DevPermission = {
      id: shortId('p'), tool: ask.tool, title: ask.title.slice(0, 300),
      ...(ask.detail ? { detail: ask.detail.slice(0, 1500) } : {}), kind: ask.kind, state: 'pending', at: new Date().toISOString(),
    };
    const list = (turn.permissions ??= []);
    const pushPerm = () => { list.push(perm); if (list.length > 50) list.splice(0, list.length - 50); };
    const immediate = (decision: PermissionDecision, state: DevPermission['state'], patch?: Partial<DevPermission>): PermissionDecision => {
      Object.assign(perm, patch, { state }); pushPerm(); this.emitPerm(sessionId, turn.id, perm); return decision;
    };
    const baseKey = permissionKey({ ...perm, ...(ask.command !== undefined ? { command: ask.command } : {}) });
    let key = baseKey;
    const liveMode = this.approvalModes.get(sessionId) ?? policy?.mode, effectiveMode = ask.noApprovalCard && liveMode === 'ask' ? 'auto' : liveMode;
    if (policy && (effectiveMode === 'auto' || (effectiveMode === 'plan' && ask.kind !== 'edit' && ask.kind !== 'execute'))) {
      let v = autoVerdict(ask, policy.ctx), sandboxFallback = v.decision === 'ask' && v.sandboxUnavailable === true, appliedSandbox = false;
      const sandboxFail = (reason: string) => { sandboxFallback = true; v = { decision: 'ask', reason, sandboxUnavailable: true }; };
      if (v.decision === 'allow' && v.sandboxedCommand) {
        if (typeof ask.rewriteCommand === 'function') {
          try { ask.rewriteCommand(v.sandboxedCommand); appliedSandbox = true; } catch { sandboxFail('읽기 전용 파이썬 샌드박스를 적용하지 못했어요.'); }
        } else sandboxFail('읽기 전용 파이썬 샌드박스를 적용할 수 없는 실행 경로예요.');
      }
      if (v.decision === 'ask' && effectiveMode === 'auto' && !policy.ctx.confined) return immediate('allow', 'allowed', { auto: true, reason: sandboxFallback ? `${v.reason} (샌드박스 없이 실행됨)` : v.reason });
      if (v.decision === 'allow') return immediate('allow', 'allowed', { auto: true, ...(appliedSandbox ? { sandboxed: true } : {}) });
      perm.reason = v.reason; key = baseKey ? `${baseKey}|${v.reason}` : null;
    }
    if (key && this.sessionAllows.get(sessionId)?.has(key)) return immediate('allow', 'allowed', { forSession: true });
    if (policy?.ctx.confined || ask.noApprovalCard) {
      perm.reason ||= effectiveMode === 'plan' && (ask.kind === 'edit' || ask.kind === 'execute') ? '계획 모드에서는 파일 수정·명령 실행을 할 수 없어요.' : '자동 판정 정책을 불러오지 못했어요. 잠시 후 다시 시도하거나 파일 도구로 진행하세요.';
      try { ask.onDenyReason?.(perm.reason); } catch { /* notification only */ }
      return immediate('deny', 'denied', { auto: true });
    }
    pushPerm();
    return new Promise<PermissionDecision>((resolve) => {
      let done = false;
      const settle = (d: PermissionDecision, state: DevPermission['state']) => {
        if (done) return;
        done = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort); this.asks.delete(perm.id);
        perm.state = state; if (d === 'allow_session') perm.forSession = true;
        this.emitPerm(sessionId, turn.id, perm); this.changed(sessionId); resolve(d);
      };
      const onAbort = () => settle('deny', 'expired');
      const timer = setTimeout(() => settle('deny', 'expired'), this.deps.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS);
      timer.unref?.(); signal.addEventListener('abort', onAbort, { once: true });
      this.asks.set(perm.id, { sessionId, perm, key, turn, settle });
      this.emitPerm(sessionId, turn.id, perm); this.changed(sessionId);
      try { this.deps.onPermission?.(sessionId, { ...perm }); } catch { /* notification only */ }
    });
  }

  // ---- run slots, lifecycle & usage limits ----

  reserve(sessionId: string, status: DevSessionStatus, opts?: { busyMessage?: string }): ActiveRun {
    const existing = this.active.get(sessionId);
    if (existing) throw appError(409, 'busy', existing.busyMessage ?? '이 세션은 이미 실행 중이에요. 끝난 뒤 다시 시도하거나 중지해 주세요.');
    const startedAt = Date.now();
    const run: ActiveRun = { status, controller: new AbortController(), startedAt, lastActivityAt: startedAt, ...(opts?.busyMessage ? { busyMessage: opts.busyMessage } : {}) };
    this.active.set(sessionId, run);
    return run;
  }

  release(sessionId: string, run: ActiveRun): void {
    if (this.active.get(sessionId) === run) {
      this.active.delete(sessionId);
      const nextSide = run.selfSide ? [...run.selfSide][0] : undefined;
      if (nextSide) {
        run.selfSide!.delete(nextSide);
        const promoted: ActiveRun = {
          status: 'running', controller: new AbortController(), startedAt: Date.now(), turn: nextSide.turn, cwd: nextSide.cwd, self: true,
          ...(run.selfSide!.size ? { selfSide: run.selfSide, side: new Set([...run.selfSide!].map((x) => x.turn)) } : {}),
        };
        this.active.set(sessionId, promoted); nextSide.promote(promoted); return;
      }
    }
    if (!this.paused.has(sessionId) && this.queued.has(sessionId)) { const t = setTimeout(() => this.track(this.drain(sessionId)), 0); t.unref?.(); }
  }

  clearDeletedSession(sessionId: string): void {
    lruSet(this.deleteGen, sessionId, (this.deleteGen.get(sessionId) ?? 0) + 1, DevRunner.DELETE_GEN_MAX);
    this.queued.delete(sessionId); this.paused.delete(sessionId); this.drainingReviews.delete(sessionId);
    for (const [itemId, entry] of this.queuedReviews) if (entry.sessionId === sessionId) this.queuedReviews.delete(itemId);
    this.approvalModes.delete(sessionId); this.pendingCliRotate.delete(sessionId); this.sessionAllows.delete(sessionId);
  }

  /** Gracefully flushes journal/usage ledger/orchestration state, cancels timers, and closes live agents & broker. */
  async close(): Promise<void> {
    for (const t of this.usageLimitTimers.values()) clearTimeout(t);
    this.usageLimitTimers.clear();
    await this.journal.flush().catch(() => undefined);
    this.agents?.closeAll();
    this.subsessions.close();
    await Promise.all([this.usageLedger.flush().catch(() => undefined), this.orchestration.flush().catch(() => undefined)]);
  }

  cancelUsageLimitTimer(sessionId: string): void { const t = this.usageLimitTimers.get(sessionId); if (t) { clearTimeout(t); this.usageLimitTimers.delete(sessionId); } }
  async clearUsageLimit(sessionId: string): Promise<void> { this.cancelUsageLimitTimer(sessionId); await this.updateStored(sessionId, (o) => { if (!o.usageLimit) return false; delete o.usageLimit; }).catch(() => undefined); }

  scheduleUsageLimitContinue(sessionId: string, state: DevUsageLimitState): void {
    this.cancelUsageLimitTimer(sessionId);
    if (!state.autoContinue || state.attempts >= state.maxAttempts) return;
    const targetMs = Date.parse(state.resetsAt) + (this.deps.usageLimitGraceMs ?? AUTO_CONTINUE_GRACE_MS);
    if (!Number.isFinite(targetMs)) return;
    const timer = setTimeout(() => {
      this.usageLimitTimers.delete(sessionId);
      if (Date.now() < targetMs - 100) { this.scheduleUsageLimitContinue(sessionId, state); return; }
      this.track(this.autoContinueUsageLimit(sessionId));
    }, Math.max(25, Math.min(6 * 3600_000, targetMs - Date.now())));
    timer.unref?.(); this.usageLimitTimers.set(sessionId, timer);
  }

  private async autoContinueUsageLimit(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId) || this.paused.has(sessionId)) return;
    const state = await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId), u = o?.usageLimit;
      if (!o || !u || !u.autoContinue || u.attempts >= u.maxAttempts) return null;
      o.usageLimit = { ...u, attempts: u.attempts + 1, autoContinue: u.attempts + 1 < u.maxAttempts };
      await saveStudioSession(this.deps.axHome, o);
      return u;
    }).catch(() => null);
    if (!state) return;
    try { await this.send({ sessionId, prompt: usageLimitContinuePrompt(state), model: state.model }, { fromAutoContinue: true }); }
    catch (e) { if ((e as { code?: string })?.code !== 'busy') console.error(`[dev-studio] usage-limit auto-continue failed for ${sessionId}: ${(e as Error)?.message ?? e}`); }
  }

  stopByOwner(sessionId: string): boolean {
    this.cancelUsageLimitTimer(sessionId);
    const stopped = this.stop(sessionId);
    if (stopped && (this.queued.has(sessionId) || this.draining.has(sessionId))) this.paused.add(sessionId);
    void this.clearUsageLimit(sessionId);
    void this.orchestration.stopRun(sessionId).catch(() => undefined);
    return stopped;
  }

  // ---- message queue ----

  private async editQueue<T>(sessionId: string, fn: (q: DevQueuedMessage[], s: StoredStudioSession, ctl: { skipSave: () => void }) => T, opts?: { onSaved?: (result: T) => void; expectedDeleteGen?: number }): Promise<{ result: T; queue: DevQueuedMessage[]; saved: boolean }> {
    const out = await this.withSession(sessionId, async () => {
      if (opts?.expectedDeleteGen !== undefined && (this.deleteGen.get(sessionId) ?? 0) !== opts.expectedDeleteGen) throw notFound();
      const loaded = await this.load(sessionId);
      if (!loaded) throw notFound();
      const overlay = await this.ensureOverlay(sessionId, this.overlayDefaults(loaded)), q = overlay.queue ?? [];
      let skipSave = false;
      const result = fn(q, overlay, { skipSave: () => { skipSave = true; } });
      if (skipSave) return { result, queue: [...q], saved: false };
      if (q.length) overlay.queue = q; else delete overlay.queue;
      await saveStudioSession(this.deps.axHome, overlay);
      if (q.length) this.queued.add(sessionId); else this.queued.delete(sessionId);
      opts?.onSaved?.(result);
      return { result, queue: [...q], saved: true };
    });
    if (out.saved) { this.bus.emit(sessionId, { type: 'queue', data: { sessionId, queue: out.queue } }); this.changed(sessionId); }
    return out;
  }

  private mutateQueueItem(sessionId: string, id: string, fn: (q: DevQueuedMessage[], i: number) => void, onSaved?: () => void) {
    return this.editQueue(sessionId, (q) => { const i = q.findIndex((x) => x.id === id); if (i < 0) throw staleQueueErr(); fn(q, i); }, onSaved ? { onSaved } : undefined);
  }
  private wakeQueue(sessionId: string): void { if (!this.isRunning(sessionId) && !this.paused.has(sessionId) && this.queued.has(sessionId)) this.track(this.drain(sessionId)); }

  async enqueue(sessionId: string, input: Omit<DevQueuedMessage, 'id' | 'at'>): Promise<{ item: DevQueuedMessage; queue: DevQueuedMessage[] }> {
    const text = input.text.trim().slice(0, 20_000);
    if (!text) throw appError(400, 'invalid_input', '메시지를 적어 주세요.');
    const item: DevQueuedMessage = {
      id: shortId('q'), text, at: new Date().toISOString(),
      ...(input.images?.length ? { images: input.images.slice(0, 8) } : {}), ...(input.targets?.length ? { targets: input.targets.slice(0, 4) } : {}),
      ...(input.mode === 'relay' ? { mode: 'relay' as const } : {}), ...pickTruthy(input, ['model', 'repoPath', 'fromAgent', 'orchTask']),
    };
    const { queue } = await this.editQueue(sessionId, (q) => { if (q.length >= QUEUE_MAX) throw queueFullErr(); q.push(item); });
    if (!this.isBusy(sessionId)) this.track(this.drain(sessionId));
    return { item, queue };
  }

  async editQueued(sessionId: string, id: string, text: string): Promise<DevQueuedMessage[]> {
    const t = text.trim().slice(0, 20_000);
    if (!t) throw appError(400, 'invalid_input', '메시지를 적어 주세요.');
    const { queue } = await this.mutateQueueItem(sessionId, id, (q, i) => { q[i]!.text = t; delete q[i]!.error; });
    this.wakeQueue(sessionId); return queue;
  }

  async deleteQueued(sessionId: string, id: string): Promise<DevQueuedMessage[]> {
    const { queue } = await this.mutateQueueItem(sessionId, id, (q, i) => { q.splice(i, 1); }, () => { this.queuedReviews.delete(id); });
    this.wakeQueue(sessionId); return queue;
  }

  async runQueuedNow(sessionId: string, id: string): Promise<{ queue: DevQueuedMessage[]; interrupted: boolean }> {
    const { queue } = await this.mutateQueueItem(sessionId, id, (q, i) => { const [item] = q.splice(i, 1); delete item!.error; q.unshift(item!); });
    this.paused.delete(sessionId);
    const activeRun = this.active.get(sessionId);
    if (activeRun) activeRun.steering = true;
    const interrupted = this.stop(sessionId, 'steering');
    if (!interrupted) this.track(this.drain(sessionId));
    return { queue, interrupted };
  }

  async drain(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId) || this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    try { await this.drainOne(sessionId); } finally { this.draining.delete(sessionId); }
  }

  private async drainOne(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId)) return;
    const delGen = this.deleteGen.get(sessionId) ?? 0;
    const { result: popped } = await this.editQueue(sessionId, (q, _s, ctl) => {
      if (!q[0] || q[0].error) { ctl.skipSave(); return undefined; }
      const item = q.shift()!;
      return { item, reviewTurnId: item.reviewTurnId ?? this.queuedReviews.get(item.id)?.reviewTurnId };
    }, {
      expectedDeleteGen: delGen,
      onSaved: (res) => { if (!res) return; this.queuedReviews.delete(res.item.id); if (res.reviewTurnId) this.drainingReviews.set(sessionId, res.reviewTurnId); },
    }).catch(() => ({ result: undefined }));
    if (!popped) return;
    const { item: next, reviewTurnId } = popped;
    const requeue = (entry: DevQueuedMessage) => this.editQueue(sessionId, (q) => { q.unshift(entry); }, { expectedDeleteGen: delGen, onSaved: () => { if (reviewTurnId) this.queuedReviews.set(next.id, { sessionId, reviewTurnId }); } }).catch(() => undefined);
    try {
      if ((this.deleteGen.get(sessionId) ?? 0) !== delGen) return;
      await this.send(
        { sessionId, prompt: next.text, ...(next.images?.length ? { images: next.images } : {}), ...(next.targets?.length ? { targets: next.targets } : {}), ...pickTruthy(next, ['mode', 'model', 'repoPath']) },
        { fromQueue: true, ...pickTruthy(next, ['fromAgent', 'orchTask']), ...(reviewTurnId ? { reviewTurnId } : {}) },
      );
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'not_found' || (this.deleteGen.get(sessionId) ?? 0) !== delGen) return;
      if (code === 'busy' || code === 'aborted') { await requeue(next); return; }
      const easy = (e as { easy?: string }).easy ?? (e as Error)?.message ?? String(e);
      console.error(`[dev-studio] queued message not sent: ${(e as Error)?.message ?? e}`);
      if (next.orchTask) await this.orchestration.onChildTurnFinished(sessionId, { ok: false, text: String(easy).slice(0, 400), orchTask: next.orchTask }).catch(() => undefined);
      await requeue({ ...next, error: String(easy).slice(0, 200) });
    } finally {
      if (reviewTurnId && this.drainingReviews.get(sessionId) === reviewTurnId) this.drainingReviews.delete(sessionId);
    }
  }

  async resumeQueues(sessions: StoredStudioSession[]): Promise<void> {
    await this.recovered;
    for (const s of sessions) {
      const last = s.turns[s.turns.length - 1];
      if (last?.role === 'user' && !last.mirrored && !this.active.has(s.id)) await this.markCut(s.id, last.id).catch(() => undefined);
      if (s.queue?.length) {
        for (const item of s.queue) if (item.reviewTurnId) this.queuedReviews.set(item.id, { sessionId: s.id, reviewTurnId: item.reviewTurnId });
        this.queued.add(s.id); this.track(this.drain(s.id));
      }
      if (s.usageLimit?.autoContinue && s.usageLimit.attempts < s.usageLimit.maxAttempts && !this.active.has(s.id)) this.scheduleUsageLimitContinue(s.id, s.usageLimit);
    }
    await this.subsessions.resumePendingWakes().catch(() => undefined);
    await this.orchestration.recoverAfterRestart().catch(() => undefined);
  }

  private async markCut(sessionId: string, userTurnId: string): Promise<void> {
    await this.updateStored(sessionId, (o) => {
      const last = o.turns[o.turns.length - 1];
      if (!last || last.id !== userTurnId || this.active.has(sessionId)) return false;
      o.turns.push({ id: shortId('a'), role: 'assistant', at: new Date().toISOString(), status: 'error', interrupted: true, text: '실행기가 다시 시작돼서 이 메시지에 답하던 중에 끊겼어요. 이어서 하려면 다시 보내 주세요.' });
    });
    this.changed(sessionId);
  }

  async resumeInterrupted(sessionId: string, opts: { automated?: boolean } = {}): Promise<{ resumed: boolean; attempt: number }> {
    const delGen = this.deleteGen.get(sessionId) ?? 0, loaded = await this.load(sessionId);
    if (!loaded) throw notFound();
    if (this.isRunning(sessionId)) throw appError(409, 'busy', '이 세션은 이미 실행 중이에요.');
    if (!isSessionResumable(loaded.turns, loaded.overlay?.resumeAttempts ?? 0, MAX_RESUME_ATTEMPTS)) {
      throw appError(409, 'not_resumable', '재시작으로 끊겨 이어서 할 수 있는 턴이 아니거나 자동 재개 한도를 넘겼어요.');
    }
    const lastInterrupted = [...loaded.turns].reverse().find((t) => t.role === 'assistant' && t.collabRole !== 'consult');
    const attempt = await this.withOverlay(sessionId, loaded, delGen, (o) => (o.resumeAttempts = (o.resumeAttempts ?? 0) + 1));
    await this.send({ sessionId, prompt: interruptedResumePrompt(lastInterrupted) }, { fromResume: true, ...(opts.automated ? { fromAgent: true } : {}) });
    return { resumed: true, attempt };
  }

  // ---- session settings, overlays & queries ----

  private async updateSetting<T>(sessionId: string, fn: (s: StoredStudioSession) => void, value: T, rotate = false): Promise<T> {
    await this.editQueue(sessionId, (_q, s) => fn(s));
    if (rotate) {
      this.agents?.closeIdle(sessionId);
      if (this.isRunning(sessionId)) this.pendingCliRotate.add(sessionId); else this.subsessions.rotateCliTokens(sessionId);
    }
    this.changed(sessionId);
    return value;
  }

  async setApprovalMode(sessionId: string, mode: DevApprovalMode): Promise<DevApprovalMode> {
    await this.editQueue(sessionId, (_q, s) => { if (mode === 'auto') delete s.approvalMode; else s.approvalMode = mode; });
    this.approvalModes.set(sessionId, mode);
    this.agents?.closeIdle(sessionId);
    if (this.isRunning(sessionId)) this.pendingCliRotate.add(sessionId); else this.subsessions.rotateCliTokens(sessionId);
    this.changed(sessionId); return mode;
  }
  setEffort(sessionId: string, effort: DevEffort | undefined): Promise<DevEffort | undefined> {
    return this.updateSetting(sessionId, (s) => { if (effort) s.effort = effort; else delete s.effort; }, effort, true);
  }
  setPrFeedback(sessionId: string, enabled: boolean): Promise<boolean> {
    return this.updateSetting(sessionId, (s) => { if (enabled) s.prFeedback = true; else delete s.prFeedback; }, enabled);
  }
  setAutoOrchestrate(sessionId: string, enabled: boolean): Promise<boolean> {
    return this.updateSetting(sessionId, (s) => { s.autoOrchestrate = enabled; delete s.projectBlockHash; }, enabled);
  }

  async setProject(sessionId: string, projectId: string | null, opts?: { emit?: boolean }): Promise<string | null> {
    const saved = await this.withSession(sessionId, async () => {
      const loaded = await this.load(sessionId);
      if (!loaded) throw notFound();
      if (!projectId) {
        const existing = await loadStudioSession(this.deps.axHome, sessionId);
        if (!existing || (existing.projectId === undefined && existing.projectBlockHash === undefined)) return false;
        delete existing.projectId; delete existing.projectBlockHash; await saveStudioSession(this.deps.axHome, existing); return true;
      }
      const overlay = await this.ensureOverlay(sessionId, this.overlayDefaults(loaded, { createdAt: loaded.summary.createdAt ?? loaded.summary.updatedAt, updatedAt: loaded.summary.updatedAt }));
      if (overlay.projectId === projectId && overlay.projectBlockHash === undefined) return false;
      overlay.projectId = projectId; delete overlay.projectBlockHash; await saveStudioSession(this.deps.axHome, overlay); return true;
    });
    if (saved && opts?.emit !== false) this.changed(sessionId);
    return projectId;
  }

  async clearContext(sessionId: string): Promise<DevTurn> {
    const busyErr = () => appError(409, 'busy', '작업이 끝난 뒤에 다시 해 주세요.');
    if (this.isRunning(sessionId)) throw busyErr();
    const note = sysTurn('여기부터 새 대화로 시작해요. AI는 위 대화를 기억하지 않아요.');
    await this.editQueue(sessionId, (_q, s) => {
      if (this.isRunning(sessionId)) throw busyErr();
      const past = Object.entries(s.resume ?? {}).map(([v, id]) => `${v}:${id}`);
      for (const [key, id] of Object.entries(s.consults ?? {})) { const v = key.split('>')[1]?.split(':')[0]; if (v) past.push(`${v}:${id}`); }
      s.pastResume = [...new Set([...(s.pastResume ?? []), ...past])].slice(-50);
      s.resume = {}; s.consults = {}; delete s.projectBlockHash; delete s.usageLimit; delete s.resumeAttempts;
      s.clearedAt = note.at; s.turns.push(note); s.updatedAt = note.at;
      if (!s.copyOf && (s.source === 'claude-code' || s.source === 'antigravity')) s.copyOf = s.source === 'claude-code' ? 'claude-desktop' : 'antigravity';
    });
    this.cancelUsageLimitTimer(sessionId); this.agents?.closeIdle(sessionId); this.subsessions.rotateCliTokens(sessionId);
    await this.collab.resolveNeedsOwner(sessionId, { status: 'stopped', includeApproval: false, detail: '새 대화를 시작해 확인 필요 상태를 정리했어요.', reason: 'clear_context' }).catch(() => undefined);
    this.emitTurn(sessionId, note); this.changed(sessionId); return note;
  }

  private buildAgentSpec(p: {
    sessionId?: string; model: DevModelOption; cwd: string; readOnly: boolean; plan: boolean; mcp?: AgentSpec['mcp'];
    resumeId?: string; forkSession?: boolean; effort?: DevEffort; confined?: boolean; account?: string;
    env?: Record<string, string | undefined>; bypass?: boolean; chatOnly?: boolean;
  }): AgentSpec {
    return {
      model: p.model, cwd: p.cwd, readOnly: p.readOnly || (p.plan && p.model.vendor !== 'claude'),
      ...pickTruthy(p, ['sessionId', 'resumeId', 'chatOnly', 'effort', 'account', 'env', 'bypass']),
      ...(p.mcp && !p.plan ? { mcp: p.mcp } : {}),
      ...(p.plan && (p.model.vendor === 'claude' || isDirectApiModel(p.model)) ? { plan: true } : {}),
      ...(p.forkSession && p.resumeId ? { forkSession: true } : {}),
      ...(this.deps.attach ? { attachDir: this.deps.attach.dir } : {}), ...(p.confined ? { isolated: true } : {}),
    };
  }

  async warm(sessionId: string): Promise<boolean> {
    if (!this.agents || this.isRunning(sessionId)) return false;
    const loaded = await this.load(sessionId);
    if (!loaded) return false;
    const overlay = loaded.overlay, model = resolveDevModel(overlay?.model || loaded.summary.model);
    if (overlay?.workerRole === 'formalize') return false;
    if (model.vendor === 'agy' || model.vendor === 'deepseek' || model.vendor === 'kimi' || (model.vendor === 'codex' && this.deps.codexEnabled === false)) return false;
    const repoPath = overlay?.repoPath || loaded.summary.repoPath || '';
    if (!repoPath || !isAllowedRepoPath(repoPath, this.userHome, this.deps.extraRoots ?? []) || !fsSync.existsSync(repoPath)) return false;
    const resumeId = overlay ? overlay.resume?.[model.vendor] : loaded.externalId;
    if (!resumeId || (resumeId === loaded.externalId && model.vendor !== 'claude')) return false;
    const approvalMode = this.approvalModes.get(sessionId) ?? overlay?.approvalMode, plan = approvalMode === 'plan';
    const mcp = await this.subsessions.mcpFor(sessionId, false).catch(() => undefined);
    const env = mcp && !plan ? await this.subsessions.cliEnvFor(sessionId, { readOnly: false, confined: overlay?.confined === true || approvalMode === 'ask' }).catch(() => undefined) : undefined;
    if (this.isRunning(sessionId) || (this.approvalModes.get(sessionId) ?? overlay?.approvalMode) !== approvalMode) return false;
    try {
      await this.agents.acquire(sessionId, this.buildAgentSpec({ model, cwd: repoPath, readOnly: false, plan, mcp, resumeId, forkSession: resumeId === loaded.externalId, effort: overlay?.effort, confined: overlay?.confined, env, bypass: bypassFor(approvalMode, overlay?.confined) }), { warm: true });
      return true;
    } catch (e) { if ((e as { code?: string })?.code === 'codex_cooldown') return false; throw e; }
  }

  async saveProposal(sessionId: string, turnId: string, proposal: DevSubsessionProposal): Promise<void> {
    await this.updateStored(sessionId, (o) => {
      const t = o.turns.find((x) => x.id === turnId), i = t?.proposals?.findIndex((p) => p.id === proposal.id) ?? -1;
      if (!t || i < 0) return false;
      t.proposals![i] = { ...proposal };
    });
    this.changed(sessionId);
  }

  async saveOwnerAsk(sessionId: string, turnId: string, ask: DevOwnerAsk, opts: { silent?: boolean } = {}): Promise<void> {
    await this.updateStored(sessionId, (o) => {
      const copy = { ...ask }, registry = (o.ownerAsks ??= []), ri = registry.findIndex((a) => a.id === ask.id);
      if (ri >= 0) registry[ri] = copy; else registry.push(copy);
      if (registry.length > 100) { const keep = registry.filter((a) => a.state === 'pending'); o.ownerAsks = [...keep, ...registry.filter((a) => a.state !== 'pending').slice(-Math.max(0, 100 - keep.length))]; }
      for (const t of o.turns) { const i = t.ownerAsks?.findIndex((a) => a.id === ask.id) ?? -1; if (i >= 0) t.ownerAsks![i] = copy; }
      const t = turnId ? o.turns.find((x) => x.id === turnId) : undefined;
      if (t) { t.ownerAsks ??= []; if (!t.ownerAsks.some((a) => a.id === ask.id)) t.ownerAsks.push(copy); }
    });
    if (!opts.silent) this.changed(sessionId);
  }

  private closeStale(turns: DevTurn[]): DevTurn[] {
    const stale = (t: DevTurn) => t.proposals?.some((p) => p.state === 'pending' && !this.subsessions.isOpen(p.id));
    return turns.some(stale) ? turns.map((t) => (stale(t) ? { ...t, proposals: t.proposals!.map((p) => (p.state === 'pending' && !this.subsessions.isOpen(p.id) ? { ...p, state: 'expired' as const } : p)) } : t)) : turns;
  }

  async load(sessionId: string): Promise<LoadedSession | null> {
    await this.subsessions.ready();
    const overlay = await loadStudioSession(this.deps.axHome, sessionId);
    const ext = sessionId.startsWith('studio:') ? null : await this.scanner.transcript(sessionId);
    if (!ext && !overlay) return null;
    if (ext) {
      const base = externalSummary(ext.file, ext.state, this.userHome);
      const remoteUrl = typeof this.scanner.remoteUrl === 'function' ? await this.scanner.remoteUrl(sessionId).catch(() => undefined) : undefined;
      if (remoteUrl) base.remoteUrl = remoteUrl;
      return { summary: overlay ? overlaySummary(base, overlay) : base, turns: this.closeStale(mergeTurns(ext.turns, overlay?.turns ?? [], base.updatedAt)), overlay, externalId: ext.state.externalId || sessionId.slice(sessionId.indexOf(':') + 1) };
    }
    return { summary: studioSummary(overlay!), turns: this.closeStale(overlay!.turns), overlay };
  }

  async ensureOverlay(sessionId: string, defaults: { title: string; repoPath: string; model: string; externalId?: string; participants?: string[]; createdAt?: string; updatedAt?: string }): Promise<StoredStudioSession> {
    const existing = await loadStudioSession(this.deps.axHome, sessionId);
    if (existing) { if (defaults.repoPath && !existing.repoPath) existing.repoPath = defaults.repoPath; return existing; }
    if (sessionId.startsWith('studio:')) throw notFound();
    const updatedAt = defaults.updatedAt || new Date().toISOString(), source = sourceOfId(sessionId);
    const vendor: Vendor | undefined = source === 'claude-code' ? 'claude' : source === 'codex' ? 'codex' : source === 'antigravity' ? 'agy' : undefined;
    return {
      id: sessionId, source, ...(defaults.externalId ? { externalId: defaults.externalId } : {}), ...(vendor && defaults.externalId ? { resume: { [vendor]: defaults.externalId } } : {}),
      title: defaults.title, repoPath: defaults.repoPath, model: defaults.model, participants: defaults.participants ?? [defaults.model], createdAt: defaults.createdAt || updatedAt, updatedAt, turns: [],
    };
  }

  async imageRefs(ids: string[] | undefined): Promise<{ paths: string[]; refs: NonNullable<DevTurn['images']>; attachments: NonNullable<DevTurn['attachments']> }> {
    const paths: string[] = [], refs: NonNullable<DevTurn['images']> = [], attachments: NonNullable<DevTurn['attachments']> = [];
    if (!ids?.length || !this.deps.attach) return { paths, refs, attachments };
    for (const id of ids.slice(0, 8)) {
      const [meta, p] = await Promise.all([this.deps.attach.meta(id), this.deps.attach.pathOf(id)]);
      if (!meta || !p) continue;
      paths.push(p);
      const entry = { id, url: `dev/attach/${id}`, name: meta.name, contentType: meta.contentType, size: meta.size, kind: isImageAttachment(meta.contentType, meta.name) ? 'image' as const : 'file' as const };
      refs.push(entry); attachments.push(entry);
    }
    return { paths, refs, attachments };
  }

  async archivedSessionIds(): Promise<ReadonlySet<string>> {
    const out = new Set<string>(), prefix = `${this.hostId}/`;
    const add = (id: string) => { const t = id.trim(); if (!t) return; out.add(t); if (t.startsWith(prefix)) out.add(t.slice(prefix.length)); };
    if (this.archivedSessionsSource) { try { for (const id of await this.archivedSessionsSource()) add(id); } catch { /* best effort */ } return out; }
    const raw = await readJsonFile<{ archived?: unknown }>(path.join(this.deps.axHome, 'dev-studio', 'organize.json'));
    if (Array.isArray(raw?.archived)) for (const id of raw.archived) if (typeof id === 'string') add(id);
    return out;
  }

  isSessionArchived(session: StoredStudioSession, archivedIds: ReadonlySet<string>): boolean {
    if (archivedIds.has(session.id) || archivedIds.has(`${this.hostId}/${session.id}`)) return true;
    const extra = session as StoredStudioSession & { archived?: unknown; archivedAt?: unknown };
    return extra.archived === true || (typeof extra.archivedAt === 'string' && extra.archivedAt.trim().length > 0) || (typeof extra.archivedAt === 'number' && Number.isFinite(extra.archivedAt) && extra.archivedAt > 0);
  }

  async findReusableChild(query: FindReusableChildQuery): Promise<StoredStudioSession | undefined> {
    const [sessions, archivedIds] = await Promise.all([listStudioSessions(this.deps.axHome), this.archivedSessionIds()]);
    return findMatchingChild(sessions, query, (s) => this.isSessionArchived(s, archivedIds));
  }

  // ---- session creation & worktrees ----

  async create(input: {
    repoPath: string; prompt: string; models?: string[]; title?: string; images?: string[]; worktree?: boolean;
    branch?: string; baseRef?: string; branchPrefix?: string; parentId?: string; reportTo?: string; confined?: boolean;
    prFeedback?: boolean; autoOrchestrate?: boolean; issueRef?: DevIssueRef; fanoutId?: string; projectId?: string;
    background?: boolean; fromAgent?: boolean; feature?: string; workerRole?: DevWorkerRole; orchTask?: { runId: string; taskId: string };
  }): Promise<StoredStudioSession> {
    this.checkRepo(input.repoPath);
    const models = (input.models?.length ? input.models : ['claude:opus']).map((m) => resolveDevModel(m).id);
    const now = new Date().toISOString(), id = `studio:${crypto.randomUUID().slice(0, 12)}`, title = (input.title?.trim() || oneLine(input.prompt)).slice(0, 72) || '새 개발 세션';
    const feature = normalizeFeatureKey(input.feature);
    let repoPath = input.repoPath, branch: string | undefined = input.branch?.trim() || undefined;
    if (input.worktree) {
      const wt = await this.addWorktree(input.repoPath, input.branch, title, { fresh: input.confined === true, ...pickTruthy(input, ['baseRef', 'branchPrefix']) });
      repoPath = wt.worktreePath; branch = wt.branch;
    }
    const session: StoredStudioSession = {
      id, source: 'studio', title, repoPath, model: models[0]!, participants: [...new Set(models)],
      ...pickTruthy(input, ['parentId', 'worktree', 'confined', 'prFeedback', 'issueRef', 'fanoutId', 'projectId', 'background', 'workerRole']),
      ...(input.parentId && input.reportTo ? { reportTo: resolveDevModel(input.reportTo).id } : {}),
      ...(typeof input.autoOrchestrate === 'boolean' ? { autoOrchestrate: input.autoOrchestrate } : {}),
      ...(branch ? { branch } : {}), ...(feature ? { feature } : {}), createdAt: now, updatedAt: now, turns: [],
    };
    await saveStudioSession(this.deps.axHome, session); this.changed(id);
    await this.send({ sessionId: id, prompt: input.prompt, images: input.images }, pickTruthy(input, ['fromAgent', 'orchTask']));
    return (await loadStudioSession(this.deps.axHome, id)) ?? session;
  }

  async addWorktree(repoPath: string, branchIn: string | undefined, title: string, o: { fresh?: boolean; baseRef?: string; branchPrefix?: string } = {}): Promise<{ worktreePath: string; branch: string }> {
    this.checkRepo(repoPath);
    const common = (await gitCmd(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    let repoRoot = common.endsWith('/.git') ? path.dirname(common) : (await gitCmd(repoPath, ['rev-parse', '--show-toplevel'])).trim();
    try { if (fsSync.realpathSync(repoPath) === fsSync.realpathSync(repoRoot)) repoRoot = repoPath; } catch { /* keep git's */ }
    if (!repoRoot) throw appError(400, 'not_git', 'git 저장소가 아니에요.');
    this.checkRepo(repoRoot);
    const slug = `${slugify(title)}-${crypto.randomBytes(2).toString('hex')}`, prefix = o.branchPrefix?.trim().replace(/\/+$/, '');
    if (prefix && (prefix.length > 40 || !isValidRef(prefix) || prefix.startsWith('/'))) throw appError(400, 'invalid_branch', '브랜치 접두사를 확인해 주세요.');
    const branch = branchIn?.trim() || `${prefix || 'ax'}/${slug}`;
    if (!isValidRef(branch)) throw appError(400, 'invalid_branch', '브랜치 이름을 확인해 주세요.');
    let startPoint: string | undefined;
    if (o.baseRef?.trim()) {
      const ref = o.baseRef.trim();
      if (!isValidRef(ref)) throw appError(400, 'invalid_base_ref', '기준 브랜치(ref) 이름을 확인해 주세요.');
      if (!(await gitCmd(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim()) throw appError(400, 'invalid_base_ref', `기준 ref("${ref}")를 찾지 못했어요.`);
      startPoint = ref;
    } else if (o.fresh) startPoint = await this.freshBase(repoRoot);
    const { worktreePath, args } = worktreeAddArgs(repoRoot, slug, branch, startPoint);
    try { await execFileAsync('git', args, { cwd: repoRoot, timeout: 30_000 }); }
    catch (e) { throw appError(409, 'worktree_failed', `작업 트리를 만들지 못했어요: ${String((e as { stderr?: unknown }).stderr ?? '').trim().slice(0, 200)}`); }
    try {
      const exclude = path.join(common.endsWith('/.git') ? common : path.join(repoRoot, '.git'), 'info', 'exclude');
      const cur = await fs.readFile(exclude, 'utf8').catch(() => '');
      if (!cur.split('\n').includes('.ax-worktrees/')) { await fs.mkdir(path.dirname(exclude), { recursive: true }); await fs.appendFile(exclude, `${cur && !cur.endsWith('\n') ? '\n' : ''}.ax-worktrees/\n`); }
    } catch { /* cosmetic */ }
    await applyWorktreeSetup({ repoRoot, worktreePath, axHome: this.deps.axHome, allowCommands: !o.fresh }).catch(() => undefined);
    return { worktreePath, branch };
  }

  private async freshBase(repoRoot: string): Promise<string | undefined> {
    try { await execFileAsync('git', ['fetch', '--quiet', 'origin'], { cwd: repoRoot, timeout: 60_000 }); } catch { return undefined; }
    for (const ref of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
      try { const name = String((await execFileAsync('git', ['rev-parse', '--verify', '--quiet', '--abbrev-ref', ref], { cwd: repoRoot, timeout: 4000 })).stdout).trim(); if (name && name !== 'HEAD' && BRANCH_RE.test(name)) return name; } catch { /* next */ }
    }
    return undefined;
  }

  // ---- sending, streaming & turn execution ----

  async send(input: SendInput, opts: { fromReport?: boolean; fromQueue?: boolean; fromAutoContinue?: boolean; fromAgent?: boolean; fromResume?: boolean; reviewTurnId?: string; orchTask?: { runId: string; taskId: string } } = {}): Promise<void> {
    const manual = !opts.fromReport && !opts.fromAutoContinue && !opts.fromAgent;
    if (manual) { this.subsessions.ownerWrote(input.sessionId); this.cancelUsageLimitTimer(input.sessionId); if (!opts.fromQueue) this.paused.delete(input.sessionId); }
    const run = this.reserve(input.sessionId, 'running');
    if (opts.reviewTurnId) run.reviewTurnId = opts.reviewTurnId;
    if (opts.orchTask) { run.orchTask = opts.orchTask; this.orchestration.markTaskStarted(opts.orchTask); }
    try { await this.startSend(input, run, opts.fromReport === true, opts.fromAutoContinue === true, opts.fromAgent === true, opts.fromResume === true); }
    catch (e) { this.release(input.sessionId, run); throw e; }
  }

  private async startSend(input: SendInput, run: ActiveRun, fromReport = false, fromAutoContinue = false, fromAgent = false, fromResume = false): Promise<void> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0, loaded = await this.load(input.sessionId);
    if (!loaded) throw notFound();
    const repoPath = this.runDir(input.repoPath || loaded.summary.repoPath || '');
    const participants0 = loaded.overlay?.participants?.length ? loaded.overlay.participants : (loaded.summary.participants ?? [loaded.summary.model]);
    const mention = parseMentions(input.prompt, participants0);
    let targets = [...(input.targets ?? []), ...mention.targets].map((t) => resolveDevModel(t).id);
    if (!targets.length) targets = [resolveDevModel(input.model || loaded.overlay?.model || loaded.summary.model).id];
    targets = [...new Set(targets)].slice(0, 4);
    const mode = input.mode === 'relay' ? 'relay' : 'each', prompt = mention.prompt || input.prompt.trim();
    const { paths, refs, attachments } = await this.imageRefs(input.images);
    const controller = run.controller, manual = !fromReport && !fromAutoContinue && !fromAgent;
    if (manual) await this.clearNeedsOwner(input.sessionId, loaded, '새 대화가 이어져 확인 필요 상태를 정리했어요.');

    const userTurn = await this.withOverlay(input.sessionId, loaded, delGen, (overlay) => {
      if (controller.signal.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.');
      overlay.participants = [...new Set([...(overlay.participants ?? participants0), ...targets])];
      if (input.model && targets.length === 1) overlay.model = targets[0]!;
      if (manual) { delete overlay.usageLimit; if (!fromResume) delete overlay.resumeAttempts; }
      const now = new Date().toISOString();
      const turn: DevTurn = {
        id: shortId('u'), role: 'user', text: prompt, at: now, status: 'done',
        ...(refs.length ? { images: refs } : {}), ...(attachments.length ? { attachments } : {}),
        ...(fromReport ? { fromReport: true } : {}), ...(fromAgent || fromAutoContinue ? { automated: true } : {}),
      };
      const first = resolveDevModel(targets[0]);
      if (loaded.externalId && overlay.resume?.[first.vendor] === loaded.externalId && (first.vendor === 'codex' || (first.vendor === 'agy' && agyCliHasConversation(this.userHome, loaded.externalId)))) turn.mirrored = true;
      overlay.turns.push(turn); overlay.updatedAt = now;
      return turn;
    }, { defaults: { title: loaded.summary.title || prompt.slice(0, 72), repoPath, model: targets[0]!, participants: participants0 } });
    this.emitTurn(input.sessionId, userTurn); this.setStatus(input.sessionId, 'running');

    const clearedAt = loaded.overlay?.clearedAt, contextBefore = clearedAt ? loaded.turns.filter((t) => t.at > clearedAt) : loaded.turns;
    this.track((async () => {
      let previous: { label: string; text: string } | undefined, lastText = '', lastOk = true, lastAborted = false, lastTurnId: string | undefined, lastModelId: string | undefined, lastTurnToolText = '', lastTurnDiffStat: string | undefined;
      const lastTurnTools: DevTool[] = [];
      const headBefore = repoPath && fsSync.existsSync(repoPath)
        ? (await gitCmd(repoPath, ['rev-parse', '--verify', 'HEAD'], 3000).catch(() => '')).trim()
        : undefined;
      const pluginHit = manual && !fromResume && !loaded.overlay?.confined && prompt.startsWith('/') && !/^\/compact(\s|$)/.test(prompt) ? expandSlashCommand(loadRepoPluginManifest(repoPath), prompt) : { matched: false as const };
      const effectivePrompt = pluginHit.matched ? pluginHit.prompt : prompt;
      try {
        for (const target of targets) {
          if (controller.signal.aborted) break;
          const model = resolveDevModel(target), fresh = await this.load(input.sessionId), overlay = fresh?.overlay;
          const automatedRun = fromReport || fromAutoContinue || fromAgent || Boolean(loaded.summary.parentId || loaded.overlay?.parentId);
          const resumeModel = this.deps.apiDisabledReason && automatedRun ? (openCodeFallbackFor(model) ?? model) : model;
          const resumeId = overlay?.resume?.[resumeModel.vendor];
          const contextTurns = mode === 'relay' ? (fresh?.turns ?? contextBefore).filter((t) => t.id !== userTurn.id && (!clearedAt || t.at > clearedAt)) : contextBefore;
          const slash = model.vendor === 'claude' && !!resumeId && /^\/compact(\s|$)/.test(effectivePrompt);
          const { projectBlock, projectBlockHash, projectBlockStale } = await this.resolveProjectBlock(input.sessionId, model, loaded, fresh);
          const base = { contextTurns, model, prompt: effectivePrompt, ...(mode === 'relay' && previous ? { previous } : {}), ...(fromReport ? { skipMessages: true } : {}), ...(projectBlock ? { projectBlock } : {}) };
          const runPrompt = slash ? effectivePrompt : buildTurnPrompt({ ...base, resumed: !!resumeId, ...(projectBlockStale ? { forceProjectBlock: true } : {}) });
          const freshPrompt = resumeId ? buildTurnPrompt({ ...base, resumed: false }) : undefined;
          const res = await this.runOne(input.sessionId, model, runPrompt, {
            repoPath, controller, images: paths, resumeId, mirrored: !!resumeId && resumeId === loaded.externalId,
            ...(overlay?.workerRole === 'formalize' || (pluginHit.matched && pluginHit.command.readOnly) ? { readOnly: true } : {}),
            ...(freshPrompt ? { freshPrompt } : {}), ...(projectBlockHash && !slash ? { projectBlockHash } : {}), ...(automatedRun ? { automated: true } : {}),
          });
          lastText = res.text; lastOk = res.ok; lastAborted = res.aborted === true; lastTurnId = res.turn.id; lastModelId = model.id; lastTurnToolText = toolOutputText(res.turn);
          if (res.turn.tools?.length) lastTurnTools.push(...res.turn.tools);
          if (res.turn.diffStat) lastTurnDiffStat = res.turn.diffStat;
          if (res.ok) previous = { label: model.label, text: res.text };
        }
      } finally {
        this.subsessions.clearStatusNote(input.sessionId);
        if (this.pendingCliRotate.delete(input.sessionId)) { this.agents?.closeIdle(input.sessionId); this.subsessions.rotateCliTokens(input.sessionId); }
        this.release(input.sessionId, run);
        this.setStatus(input.sessionId, this.isRunning(input.sessionId) ? this.status(input.sessionId) : 'idle');
      }
      const isWakePrompt = /^\s*(?:\[CI (?:완료|대기 시간 초과)\]|(?:A|\d+)\s+sub-session\s+(?:report|update)s?\s+arrived)/i.test(prompt);
      const hasDiffChanges = await probeWorktreeHasDiff(repoPath, headBefore, lastTurnDiffStat).catch(() => undefined);
      const toolSummary = summarizeTurnTools(lastTurnTools);
      await this.afterTurnFinished(input.sessionId, {
        ok: lastOk, text: lastText, aborted: lastAborted, turnId: lastTurnId ?? run.turn?.id ?? shortId('turn'),
        orchTask: run.orchTask, modelId: lastModelId, skipCiDetect: fromReport,
        ciFallbackText: [lastTurnToolText, isWakePrompt ? '' : prompt].filter(Boolean).join('\n'),
        tools: lastTurnTools,
        ...(toolSummary ? { toolSummary } : {}),
        ...(hasDiffChanges !== undefined ? { hasDiffChanges } : {}),
      });
    })());
  }

  private async resolveProjectBlock(sessionId: string, model: DevModelOption, loaded: LoadedSession, fresh: LoadedSession | null) {
    const overlay = fresh?.overlay, source = overlay?.source ?? fresh?.summary.source ?? loaded.summary.source;
    const isRoot = !overlay?.parentId && !loaded.summary.parentId && !overlay?.confined && !loaded.summary.confined;
    if (!isRoot || !isCoordinatorCapableModel(model.id, { source }) || overlay?.autoOrchestrate === false) return { projectBlock: undefined, projectBlockHash: undefined, projectBlockStale: false };
    const project = overlay?.projectId ? await this.getProject(overlay.projectId) : undefined;
    const projectBlock = project
      ? (project.orchestration !== 'off' ? projectCoordinatorBlock(project, { isMain: isProjectMainSession(project, sessionId, this.hostId) }) : undefined)
      : defaultCoordinatorBlock(recommendOrchestrationRoles(this.availableModels()), { hasAside: hasAside() });
    const projectBlockHash = projectBlock ? crypto.createHash('sha256').update(projectBlock).digest('hex').slice(0, 16) : undefined;
    return { projectBlock, projectBlockHash, projectBlockStale: Boolean(projectBlockHash && overlay?.projectBlockHash?.[model.vendor] !== projectBlockHash) };
  }

  private async afterTurnFinished(
    sessionId: string,
    o: {
      ok: boolean; text: string; aborted: boolean; turnId: string;
      orchTask?: { runId: string; taskId: string }; modelId?: string; skipCiDetect?: boolean; ciFallbackText?: string;
      tools?: readonly DevTool[]; toolSummary?: string; hasDiffChanges?: boolean;
    },
  ): Promise<void> {
    const after = await loadStudioSession(this.deps.axHome, sessionId).catch(() => null), usageLimited = Boolean(after?.usageLimit?.autoContinue);
    const handledByOrch = await this.orchestration.onChildTurnFinished(sessionId, {
      ok: o.ok, text: o.text, aborted: o.aborted, usageLimited,
      ...(o.orchTask ? { orchTask: o.orchTask } : {}),
      ...(o.tools ? { tools: o.tools } : {}),
      ...(o.toolSummary ? { toolSummary: o.toolSummary } : {}),
      ...(o.hasDiffChanges !== undefined ? { hasDiffChanges: o.hasDiffChanges } : {}),
    }).catch(() => false);
    if (!handledByOrch) {
      if (o.ok) await this.subsessions.report(sessionId, o.text, o.turnId).catch(() => undefined);
      else if (!o.aborted && !usageLimited) await this.subsessions.reportFailure(sessionId, o.text, o.turnId).catch(() => undefined);
    }
    if (o.ok && !o.aborted && !usageLimited && !o.skipCiDetect && !after?.parentId && !after?.confined) {
      await this.subsessions.detectAndRegisterCiWaits(sessionId, o.text, { ...(o.modelId ? { model: o.modelId } : {}), ...(o.ciFallbackText ? { fallbackText: o.ciFallbackText } : {}) }).catch(() => undefined);
    }
    await this.subsessions.wake(sessionId).catch(() => undefined);
  }

  private streamInto(sessionId: string, turn: DevTurn, ev: Extract<RunEvent, { kind: 'delta' | 'tool' }>): void {
    this.touchActivity(sessionId); this.journal.touch(turn.id);
    if (ev.kind === 'delta') { turn.text += ev.text; this.bus.emit(sessionId, { type: 'delta', data: { sessionId, turnId: turn.id, text: ev.text } }); return; }
    const tools = (turn.tools ??= []), i = tools.findIndex((t) => t.id === ev.tool.id);
    if (i >= 0) tools[i] = ev.tool; else tools.push(ev.tool);
    if (tools.length > 300) tools.splice(0, tools.length - 300);
    this.bus.emit(sessionId, { type: 'tool', data: { sessionId, turnId: turn.id, tool: ev.tool } });
  }

  private applyTurnEvent(sessionId: string, turn: DevTurn, ev: RunEvent, state: TurnStreamState): void {
    if (ev.kind === 'delta' || ev.kind === 'tool') this.streamInto(sessionId, turn, ev);
    else if (ev.kind === 'session') state.sessionRef = ev.id;
    else if (ev.kind === 'result') { if (ev.text) state.resultText = ev.text; if (ev.usage && Object.keys(ev.usage).length) turn.usage = ev.usage; if (ev.isError) state.errorText ||= ev.text ?? ''; }
    else if (ev.kind === 'rate_limit') this.recordRateLimit(ev.reading);
    else if (ev.kind === 'error') state.errorText = ev.message;
  }

  private createTurnWatch(conn: AgentConnection, idleMs: number, onTimeout: (msg: string) => void, onForceEnd: (r: AgentTurnResult) => void, opts?: { hardCapMs?: number; isBusyCheck?: boolean }) {
    let idleTimer: NodeJS.Timeout | undefined, killTimer: NodeJS.Timeout | undefined, stopped = false;
    const cancel = () => {
      conn.cancel();
      killTimer ??= setTimeout(() => { if (stopped || (opts?.isBusyCheck && !conn.busy)) return; this.agents?.discard(conn); onForceEnd({ ok: false, cancelled: true, error: '에이전트가 멈추지 않아 프로세스를 닫았어요.' }); }, this.deps.cancelGraceMs ?? CANCEL_GRACE_MS);
      killTimer.unref?.();
    };
    const pause = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
    const arm = () => { pause(); idleTimer = setTimeout(() => { onTimeout(`시간 초과: ${spanText(idleMs)} 동안 아무 진행이 없어 멈췄어요.`); cancel(); }, idleMs); idleTimer.unref?.(); };
    const hardTimer = opts?.hardCapMs ? setTimeout(() => { onTimeout(`시간 초과: 한 턴은 최대 ${Math.round(opts.hardCapMs! / 3_600_000)}시간까지 실행해요.`); cancel(); }, Math.max(idleMs, opts.hardCapMs)) : undefined;
    hardTimer?.unref?.();
    return { arm, pause, cancel, clear: () => { stopped = true; pause(); if (hardTimer) clearTimeout(hardTimer); if (killTimer) clearTimeout(killTimer); } };
  }

  private finalizeTurnText(turn: DevTurn, o: { ok: boolean; aborted: boolean; steering: boolean; fallbackText: string; failReason: string }): void {
    shiftToolsForTrim(turn);
    let text = turn.text.trim() || o.fallbackText.trim();
    if (!o.ok && !o.steering) text = failText(o.aborted ? '사용자가 실행을 중지했어요.' : o.failReason.slice(0, 1200), text);
    turn.text = text || (o.steering ? '새 메시지로 전환했어요.' : '작업을 마쳤어요.');
  }

  private async completeTurn(turn: DevTurn, o: { ok: boolean; aborted: boolean; steering: boolean; started: number; cwd?: string; readOnly?: boolean; partialUsage?: DevTurnUsage }): Promise<void> {
    turn.status = o.ok || o.steering ? 'done' : 'error';
    if (!o.ok && o.aborted && !o.steering) turn.aborted = true;
    turn.at = new Date().toISOString();
    if (!turn.usage && o.partialUsage) turn.usage = o.partialUsage;
    turn.usage = { ...(turn.usage ?? {}), durationMs: turn.usage?.durationMs ?? Date.now() - o.started };
    for (const t of turn.tools ?? []) if (t.status === 'running') t.status = o.ok ? 'done' : 'error';
    if (!turn.tools?.length) delete turn.tools;
    const snap = o.cwd && !o.readOnly ? await gitSnapshot(o.cwd).catch(() => null) : null;
    if (snap?.diffStat) turn.diffStat = snap.diffStat;
  }

  private journalBegin(sessionId: string, turn: DevTurn): void {
    void this.recovered.then(() => { if (this.inFlight.has(turn.id) || turn.status === 'running') this.journal.begin(sessionId, turn); });
  }

  private async recoverInterrupted(devDir: string): Promise<void> {
    for (const { sessionId, turn } of await LiveTurnJournal.takeLeftovers(devDir)) {
      await this.updateStored(sessionId, (latest) => {
        if (latest.turns.some((t) => t.id === turn.id)) return false;
        latest.turns.push(turn);
        if (!latest.updatedAt || latest.updatedAt < turn.at) latest.updatedAt = turn.at;
      }).catch(() => undefined);
      this.changed(sessionId);
    }
  }

  private openSelfTurn(sessionId: string, conn: AgentConnection): SelfTurnSink {
    const model = conn.spec.model;
    const turn: DevTurn = { id: shortId('a'), role: 'assistant', model: model.id, vendor: model.vendor, text: '', at: new Date().toISOString(), status: 'running', tools: [], self: true };
    let run = this.active.get(sessionId), own: ActiveRun | undefined, hostRun: ActiveRun | undefined;
    let sideEntry: { turn: DevTurn; cwd: string; promote: (nextRun: ActiveRun) => void } | undefined;
    if (!run) { own = run = { status: 'running', controller: new AbortController(), startedAt: Date.now(), turn, cwd: conn.spec.cwd, self: true }; this.active.set(sessionId, run); }
    else { hostRun = run; (run.side ??= new Set()).add(turn); }
    let signal = run.controller.signal, ended = false, policy: ReturnType<DevRunner['policyFor']> | undefined;
    const started = Date.now(), state: TurnStreamState = { resultText: '', errorText: '' };
    const headBeforePromise = conn.spec.cwd && fsSync.existsSync(conn.spec.cwd)
      ? gitCmd(conn.spec.cwd, ['rev-parse', '--verify', 'HEAD'], 3000).then((s) => s.trim(), () => '')
      : Promise.resolve(undefined);
    const watch = this.createTurnWatch(conn, Math.max(this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS, this.subsessions.stallThreshold + 60_000), (msg) => { state.errorText ||= msg; }, (r) => sink.end(r));
    if (hostRun) {
      sideEntry = {
        turn, cwd: conn.spec.cwd,
        promote: (nextRun) => {
          if (ended) return;
          signal.removeEventListener('abort', watch.cancel); hostRun = undefined; own = nextRun; signal = nextRun.controller.signal;
          if (signal.aborted) watch.cancel(); else signal.addEventListener('abort', watch.cancel, { once: true });
          this.changed(sessionId);
        },
      };
      (hostRun.selfSide ??= new Set()).add(sideEntry);
    }
    if (signal.aborted) watch.cancel(); else signal.addEventListener('abort', watch.cancel, { once: true });
    this.touchActivity(sessionId); this.emitTurn(sessionId, { ...turn, tools: [] }); this.journalBegin(sessionId, turn);
    if (own) this.setStatus(sessionId, 'running'); else this.changed(sessionId);
    watch.arm();
    const sink: SelfTurnSink = {
      onEvent: (ev) => { if (ended) return; watch.arm(); this.touchActivity(sessionId); this.applyTurnEvent(sessionId, turn, ev, state); },
      askPermission: (ask) => {
        if (ended) return Promise.resolve('deny' as const);
        watch.pause(); policy ??= this.policyFor(sessionId, conn.spec.cwd);
        return policy.then((p) => this.askOwner(sessionId, turn, ask, signal, p)).finally(() => { if (!ended) watch.arm(); });
      },
      end: (r) => {
        if (ended) return;
        ended = true; watch.clear(); if (sideEntry) hostRun?.selfSide?.delete(sideEntry); signal.removeEventListener('abort', watch.cancel);
        this.track(this.finishSelfTurn(sessionId, turn, r, { own, signal, errorText: state.errorText, resultText: state.resultText, started, cwd: conn.spec.cwd, readOnly: conn.spec.readOnly, headBeforePromise }));
      },
    };
    return sink;
  }

  private async finishSelfTurn(sessionId: string, turn: DevTurn, r: AgentTurnResult, o: { own?: ActiveRun; signal: AbortSignal; errorText: string; resultText: string; started: number; cwd: string; readOnly: boolean; headBeforePromise?: Promise<string | undefined> }): Promise<void> {
    try {
      const aborted = o.signal.aborted || (r.cancelled === true && !o.errorText), steering = aborted && (o.signal.reason === 'steering' || o.own?.steering === true), ok = r.ok && !o.errorText;
      this.finalizeTurnText(turn, { ok, aborted, steering, fallbackText: r.text ?? o.resultText, failReason: o.errorText || r.error || '' });
      this.expireTurnAsks(turn);
      await this.subsessions.endTurn(turn, { closeCards: o.signal.aborted }).catch(() => undefined);
      await this.completeTurn(turn, { ok, aborted, steering, started: o.started, cwd: o.cwd, readOnly: o.readOnly });
      await this.updateStored(sessionId, (latest) => {
        this.recordTurnUsage({ sessionId, sessionTitle: latest.title, repoPath: latest.repoPath || o.cwd, worktree: latest.worktree, turn, model: resolveDevModel(turn.model), ok, ...(o.errorText ? { errorText: o.errorText } : {}) });
        latest.turns.push(turn); latest.updatedAt = turn.at;
      });
    } finally {
      this.journal.end(turn.id); this.detachTurn(sessionId, turn, false); this.emitTurn(sessionId, turn);
      if (o.own) { this.release(sessionId, o.own); this.setStatus(sessionId, this.isRunning(sessionId) ? this.status(sessionId) : 'idle'); } else this.changed(sessionId);
    }
    const headBefore = await o.headBeforePromise?.catch(() => undefined);
    const hasDiffChanges = await probeWorktreeHasDiff(o.cwd, headBefore, turn.diffStat).catch(() => undefined);
    const toolSummary = summarizeTurnTools(turn.tools);
    await this.afterTurnFinished(sessionId, {
      ok: turn.status === 'done', text: turn.text, aborted: turn.aborted === true, turnId: turn.id, modelId: turn.model,
      ciFallbackText: toolOutputText(turn),
      ...(turn.tools ? { tools: turn.tools } : {}),
      ...(toolSummary ? { toolSummary } : {}),
      ...(hasDiffChanges !== undefined ? { hasDiffChanges } : {}),
    });
  }

  private async appendFallbackWorkspaceState(repoPath: string, basePrompt: string): Promise<string> {
    try {
      const [st, stat] = await Promise.all([gitCmd(repoPath, ['status', '--short'], 3000).catch(() => ''), gitCmd(repoPath, ['diff', '--stat'], 3000).catch(() => '')]);
      const statusTrim = st.trim().slice(0, 2000), diffTrim = stat.trim().slice(0, 2000);
      return statusTrim || diffTrim
        ? [basePrompt, '[Workspace state before fallback — verify existing edits and continue without duplicating completed work:]', ...(statusTrim ? [`git status --short:\n${statusTrim}`] : []), ...(diffTrim ? [`git diff --stat:\n${diffTrim}`] : [])].join('\n\n')
        : basePrompt;
    } catch { return basePrompt; }
  }

  async runOne(
    sessionId: string, model: DevModelOption, prompt: string,
    opts: { repoPath: string; controller: AbortController; images: string[]; resumeId?: string; mirrored: boolean; freshPrompt?: string; readOnly?: boolean; keepResume?: boolean; extra?: Partial<DevTurn>; finalize?: (turn: DevTurn) => void; timeoutMs?: number; side?: boolean; automated?: boolean; projectBlockHash?: string },
  ): Promise<{ ok: boolean; text: string; sessionRef?: string; aborted?: boolean; turn: DevTurn }> {
    const automated = opts.automated === true || opts.side === true || opts.extra?.collabRole === 'consult';
    if (this.deps.apiDisabledReason && automated) {
      const fb = openCodeFallbackFor(model);
      if (fb) { console.error(`[dev-studio] automated ${model.vendor} request on this node uses ${fb.id} (API models run on the hub)`); model = fb; }
    }
    const turn: DevTurn = { id: shortId('a'), role: 'assistant', model: model.id, vendor: model.vendor, text: '', at: new Date().toISOString(), status: 'running', tools: [], ...(opts.extra ?? {}) };
    if (opts.mirrored) turn.mirrored = true;
    this.touchActivity(sessionId);
    const run = this.active.get(sessionId);
    if (run && !opts.side) { run.turn = turn; run.cwd = opts.repoPath; }
    if (run && opts.side) (run.side ??= new Set()).add(turn);
    this.emitTurn(sessionId, { ...turn, tools: [] });

    if (model.vendor === 'codex' && this.deps.codexEnabled === false) {
      turn.status = 'error'; turn.at = new Date().toISOString();
      turn.text = failText('이 노드에서는 Codex가 꺼져 있어요. Codex가 로그인된 노드에서 실행하거나 codex.enabled 설정을 확인해 주세요.', '');
      opts.finalize?.(turn);
      await this.updateStored(sessionId, (latest) => { latest.turns.push(turn); latest.updatedAt = turn.at; });
      this.detachTurn(sessionId, turn); this.changed(sessionId);
      return { ok: false, text: turn.text, turn };
    }

    let activeModel = model, parser = new StreamParser(activeModel.vendor), liveRef: () => string | undefined = () => undefined;
    const state: TurnStreamState = { resultText: '', errorText: '' };
    const apply = (events: ReturnType<StreamParser['feed']>) => { for (const ev of events) this.applyTurnEvent(sessionId, turn, ev, state); };
    this.inFlight.set(turn.id, { sessionId, vendor: activeModel.vendor, ref: () => liveRef() ?? state.sessionRef });
    this.journalBegin(sessionId, turn);

    const started = Date.now(), stored = await loadStudioSession(this.deps.axHome, sessionId).catch(() => null);
    let ok = false, aborted = false, resumeId = opts.resumeId, runPrompt = prompt;
    const plan = !opts.readOnly && !opts.keepResume && (this.approvalModes.get(sessionId) ?? stored?.approvalMode) === 'plan';
    if (plan && activeModel.vendor !== 'claude') {
      const planRule = '[계획 모드] 지금은 파일을 바꾸거나 명령을 실행하지 마세요. 필요한 곳을 읽고, 무엇을 어떤 순서로 바꿀지 단계별 계획만 적어 주세요. 주인이 확인한 뒤에 진행합니다.';
      runPrompt = `${planRule}\n\n${runPrompt}`;
      if (opts.freshPrompt) opts = { ...opts, freshPrompt: `${planRule}\n\n${opts.freshPrompt}` };
    }
    const forkSession = activeModel.vendor === 'claude' && !!resumeId && opts.mirrored;
    let copyNote: StoredStudioSession['copyOf'] | undefined = forkSession && !stored?.copyOf ? 'claude-desktop' : undefined;
    if (forkSession) { opts = { ...opts, mirrored: false }; delete turn.mirrored; }
    if (activeModel.vendor === 'agy' && resumeId && !agyCliHasConversation(this.userHome, resumeId)) {
      resumeId = undefined; runPrompt = opts.freshPrompt ?? prompt; delete turn.mirrored; opts = { ...opts, mirrored: false };
      if (!stored?.copyOf) copyNote = 'antigravity';
    }
    const triedClaudeAccounts = new Set<string>();
    const pickClaude = (exclude?: string[]) => this.deps.accountRouter?.pickClaudeAccount?.(exclude).catch(() => null) ?? Promise.resolve(null);
    let claudeChoice: ClaudeAccountChoice | null = activeModel.vendor === 'claude' ? await pickClaude() : null;
    let providerFallbackDone = false, fallbackNote: DevTurn | undefined, staleConn: AgentConnection | undefined;
    const isSteeringAbort = () => opts.controller.signal.reason === 'steering' || run?.steering === true;
    const abortLive = (conn: AgentConnection) => { aborted = true; if (!isSteeringAbort()) turn.text = failText('사용자가 실행을 중지했어요.', turn.text.trim()); if (opts.mirrored) this.agents?.discard(conn); };
    const resetAttempt = (nextPrompt: string, nextModel?: DevModelOption) => {
      if (staleConn) this.agents?.discard(staleConn);
      staleConn = undefined; resumeId = undefined; runPrompt = nextPrompt;
      if (nextModel) { activeModel = nextModel; turn.model = nextModel.id; turn.vendor = nextModel.vendor; this.inFlight.set(turn.id, { sessionId, vendor: nextModel.vendor, ref: () => liveRef() ?? state.sessionRef }); }
      turn.text = ''; turn.tools = []; delete turn.usage; delete turn.mirrored;
      state.errorText = ''; state.resultText = ''; state.sessionRef = undefined;
      liveRef = () => undefined; parser = new StreamParser(activeModel.vendor);
      this.emitTurn(sessionId, { ...turn, tools: [] });
    };

    for (let attempt = 0; attempt < MAX_TURN_ATTEMPTS; attempt++) {
      const accountEnv = activeModel.vendor === 'claude' && claudeChoice
        ? { CLAUDE_CONFIG_DIR: claudeChoice.configDir, ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: claudeChoice.oauthToken || undefined } : undefined;
      let live: { conn: AgentConnection; reused: boolean } | undefined, liveError: string | undefined;
      if (this.agents && !opts.controller.signal.aborted) {
        try {
          const mcp = await this.subsessions.mcpFor(sessionId, opts.readOnly === true);
          const curMode = this.approvalModes.get(sessionId) ?? stored?.approvalMode, directApi = isDirectApiModel(activeModel);
          const cliEnv = mcp && !plan && !directApi ? await this.subsessions.cliEnvFor(sessionId, { readOnly: opts.readOnly === true, confined: stored?.confined === true || curMode === 'ask' }) : undefined;
          const env = accountEnv || cliEnv ? { ...(accountEnv ?? {}), ...(cliEnv ?? {}) } : undefined;
          const chatOnly = directApi && (opts.extra?.collabRole === 'review' || opts.extra?.collabRole === 'consult');
          live = await this.agents.acquire(sessionId, this.buildAgentSpec({
            sessionId, model: activeModel, cwd: opts.repoPath, readOnly: opts.readOnly === true, plan, mcp, resumeId,
            chatOnly, forkSession, effort: stored?.effort, confined: stored?.confined, account: claudeChoice?.account, env,
            bypass: !opts.readOnly && bypassFor(curMode, stored?.confined),
          }));
        } catch (e) {
          liveError = (e as Error)?.message ?? String(e);
          console.error(`[dev-studio] live ${activeModel.vendor} agent ${ONE_SHOT_VENDORS.has(activeModel.vendor) ? 'unavailable, one-shot run instead' : 'failed'}: ${liveError}`);
        }
      }
      if (live && opts.controller.signal.aborted) {
        abortLive(live.conn);
      } else if (live) {
        const conn = live.conn, signal = opts.controller.signal;
        staleConn = conn; liveRef = () => conn.ref;
        const policy = await this.policyFor(sessionId, opts.repoPath);
        if (signal.aborted) { abortLive(conn); break; }
        let settled = false, forceEnd!: (r: AgentTurnResult) => void;
        const forced = new Promise<AgentTurnResult>((r) => { forceEnd = r; });
        const baseIdleMs = opts.timeoutMs ?? this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS;
        const idleMs = opts.timeoutMs ?? (stored?.parentId ? Math.max(baseIdleMs, this.subsessions.stallThreshold + 60_000) : baseIdleMs);
        const watch = this.createTurnWatch(conn, idleMs, (msg) => { state.errorText ||= msg; }, forceEnd, { hardCapMs: RUN_HARD_CAP_MS, isBusyCheck: true });
        signal.addEventListener('abort', watch.cancel, { once: true }); watch.arm();
        try {
          const effectivePrompt = !live.reused && opts.freshPrompt && (conn instanceof ApiChatConnection || conn instanceof ApiAgentConnection) ? opts.freshPrompt : runPrompt;
          const res = await Promise.race([conn.prompt({
            text: effectivePrompt, images: opts.images,
            onEvent: (ev) => { if (!settled) { watch.arm(); if (ev.kind !== 'permission') { this.touchActivity(sessionId); apply([ev]); } } },
            askPermission: (ask) => settled ? Promise.resolve('deny' as const) : (watch.pause(), this.askOwner(sessionId, turn, ask, signal, policy).finally(() => { if (!settled) watch.arm(); })),
          }), forced]);
          if (conn.ref && !(forkSession && conn.ref === resumeId)) state.sessionRef = conn.ref;
          else if (forkSession) this.agents?.discard(conn);
          if (res.text) state.resultText = res.text;
          aborted = signal.aborted || (res.cancelled === true && !state.errorText); ok = res.ok && !state.errorText;
          this.finalizeTurnText(turn, { ok, aborted, steering: aborted && isSteeringAbort(), fallbackText: state.resultText, failReason: state.errorText || res.error || '' });
        } catch (err) {
          turn.text = `${turn.text}\n\n실행 오류: ${(err as Error)?.message ?? String(err)}`.trim();
        } finally {
          settled = true; watch.clear(); signal.removeEventListener('abort', watch.cancel);
          this.expireTurnAsks(turn);
          await this.subsessions.endTurn(turn, { closeCards: signal.aborted, sessionId });
          if (this.pendingCliRotate.delete(sessionId)) { this.agents?.discard(conn); this.subsessions.rotateCliTokens(sessionId); }
          if (opts.mirrored) this.agents?.discard(conn);
        }
      } else if (!ONE_SHOT_VENDORS.has(activeModel.vendor)) {
        ok = false; turn.text = failText(liveError || `${activeModel.label} 라이브 에이전트를 시작하지 못했어요.`, turn.text.trim());
      } else {
        const { bin, args, stdin } = buildInvocation(activeModel, runPrompt, {
          ...(resumeId ? { resumeId } : {}), ...(opts.readOnly ? { readOnly: true } : {}), ...(plan ? { plan: true } : {}),
          ...(forkSession && resumeId ? { forkSession: true } : {}), ...(stored?.effort ? { effort: stored.effort } : {}),
          ...(opts.images.length ? { images: opts.images, ...(this.deps.attach ? { attachDir: this.deps.attach.dir } : {}) } : {}),
          ...(stored?.confined ? { isolated: true } : {}),
        });
        const oneShotEnv = activeModel.vendor === 'gemini' ? { ...(accountEnv ?? {}), NO_BROWSER: 'true' } : accountEnv;
        try {
          const res = await this.invoke(bin, args, {
            cwd: opts.repoPath, timeoutMs: opts.timeoutMs ?? this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS, signal: opts.controller.signal,
            onStdout: (c) => { this.touchActivity(sessionId); apply(parser.feed(c)); },
            ...(stdin !== undefined ? { input: stdin } : {}), ...(oneShotEnv ? { env: oneShotEnv } : {}),
          });
          apply(parser.end());
          aborted = res.aborted === true || opts.controller.signal.aborted; ok = res.ok && !state.errorText;
          const plainFallback = !turn.text.trim() && !state.resultText.trim() && res.stdout.trim() && !res.stdout.trim().startsWith('{') ? res.stdout.trim().slice(0, 20_000) : state.resultText;
          this.finalizeTurnText(turn, { ok, aborted, steering: aborted && isSteeringAbort(), fallbackText: plainFallback, failReason: res.aborted ? '사용자가 실행을 중지했어요.' : (state.errorText || res.stderr.trim()) });
        } catch (err) { turn.text = `${turn.text}\n\n실행 오류: ${(err as Error)?.message ?? String(err)}`.trim(); }
      }

      if (!ok && !aborted && resumeId && attempt === 0 && isStaleResume(`${state.errorText}\n${turn.text}`)) {
        console.error(`[dev-studio] ${activeModel.vendor} session ${resumeId} is gone; starting a new one`);
        copyNote = undefined; resetAttempt(opts.freshPrompt ?? prompt); continue;
      }
      if (!ok && !aborted && !opts.side && !opts.keepResume) {
        const hitLimit = detectUsageLimit(state.errorText || turn.text, activeModel.vendor);
        if (hitLimit) {
          const failedAcct = claudeChoice?.account ?? defaultDevAccount(activeModel.vendor, activeModel.model);
          this.recordLimitHit(activeModel, failedAcct, hitLimit, new Date().toISOString());
          if (activeModel.vendor === 'claude' && this.deps.accountRouter?.pickClaudeAccount) {
            triedClaudeAccounts.add(failedAcct);
            const nextAcct = await pickClaude([...triedClaudeAccounts]);
            if (nextAcct && !triedClaudeAccounts.has(nextAcct.account)) { claudeChoice = nextAcct; resetAttempt(await this.appendFallbackWorkspaceState(opts.repoPath, opts.freshPrompt ?? prompt)); continue; }
          }
          const allowCross = stored?.confined === true || this.deps.autoFallbackOnLimit === true;
          if (!providerFallbackDone && allowCross && hitLimit.resetsAt.getTime() - Date.now() >= AUTO_FALLBACK_MIN_WAIT_MS) {
            const fb = await pickFallbackModel(activeModel.id, { excludeVendors: this.deps.codexEnabled === false ? [activeModel.vendor, 'codex'] : [activeModel.vendor], isVendorAvailable: this.deps.accountRouter?.isVendorAvailable });
            if (fb) {
              providerFallbackDone = true;
              claudeChoice = fb.vendor === 'claude' ? await pickClaude([...triedClaudeAccounts]) : null;
              fallbackNote = sysTurn(`${activeModel.label} 사용 한도에 도달해 ${fb.label}(으)로 자동 전환해서 이어가요.`);
              resetAttempt(await this.appendFallbackWorkspaceState(opts.repoPath, opts.freshPrompt ?? prompt), fb); continue;
            }
          }
        }
      }
      break;
    }

    if (forkSession && state.sessionRef === resumeId) state.sessionRef = undefined;
    await this.completeTurn(turn, { ok, aborted, steering: aborted && isSteeringAbort(), started, cwd: opts.repoPath, readOnly: opts.readOnly, partialUsage: parser.partialUsage() });
    try { opts.finalize?.(turn); } catch { /* store as-is */ }

    const detectedLimit = !ok && !aborted && !opts.side && !opts.keepResume ? detectUsageLimit(state.errorText || turn.text, activeModel.vendor) : null;
    if (detectedLimit) this.recordLimitHit(activeModel, claudeChoice?.account ?? turn.usage?.account ?? defaultDevAccount(activeModel.vendor, activeModel.model), detectedLimit, turn.at);
    let nextUsageLimit: DevUsageLimitState | undefined, noteTurn: DevTurn | undefined;
    this.recordTurnUsage({
      sessionId, sessionTitle: stored?.title, repoPath: opts.repoPath, worktree: stored?.worktree,
      turn, model: activeModel, ...(claudeChoice ? { account: claudeChoice.account } : {}),
      ok, ...(state.errorText ? { errorText: state.errorText } : !ok ? { errorText: turn.text.slice(0, 300) } : {}),
    });
    await this.updateStored(sessionId, (latest) => {
      if (fallbackNote) latest.turns.push(fallbackNote);
      latest.turns.push(turn);
      if (providerFallbackDone) { latest.model = activeModel.id; latest.participants = [...new Set([...(latest.participants ?? [latest.model]), activeModel.id])]; }
      if (copyNote && !latest.copyOf && state.sessionRef) {
        latest.copyOf = copyNote;
        noteTurn = sysTurn(copyNote === 'claude-desktop'
          ? '이 대화는 앱 전용 사본으로 이어가고 있어요. Claude 데스크톱 앱에는 보이지 않아요(데스크톱 대화는 그대로예요).'
          : 'Antigravity 앱의 대화는 이어받을 수 없어 앱 전용 새 대화로 이어가고 있어요(앞 내용은 전달했어요). Antigravity 앱에는 보이지 않아요.', turn.at);
        latest.turns.push(noteTurn);
      }
      if (state.sessionRef && !opts.keepResume) latest.resume = { ...(latest.resume ?? {}), [activeModel.vendor]: state.sessionRef };
      if (ok && opts.projectBlockHash && !opts.keepResume && isCoordinatorCapableModel(activeModel.id, { source: latest.source })) {
        latest.projectBlockHash = { ...(latest.projectBlockHash ?? {}), [activeModel.vendor]: opts.projectBlockHash };
      }
      if (!opts.side && !opts.keepResume) {
        if (ok) { delete latest.usageLimit; delete latest.resumeAttempts; }
        else if (detectedLimit) {
          const suggestion = suggestFallbackModel(activeModel.id, this.deps.codexEnabled === false ? ['codex'] : []);
          nextUsageLimit = {
            ...buildUsageLimitState({ vendor: activeModel.vendor, model: activeModel.id, detected: detectedLimit, previous: latest.usageLimit }),
            ...(suggestion ? { fallbackModel: suggestion.id, fallbackReason: `${suggestion.label}(으)로 바로 전환할 수 있어요.` } : {}),
          };
          latest.usageLimit = nextUsageLimit;
        }
      }
      latest.updatedAt = turn.at;
    }).finally(() => { this.inFlight.delete(turn.id); this.journal.end(turn.id); });
    if (!opts.side && !opts.keepResume) { if (ok) this.cancelUsageLimitTimer(sessionId); else if (nextUsageLimit) this.scheduleUsageLimitContinue(sessionId, nextUsageLimit); }
    if (fallbackNote) this.emitTurn(sessionId, fallbackNote);
    this.detachTurn(sessionId, turn);
    if (noteTurn) this.emitTurn(sessionId, noteTurn);
    this.changed(sessionId);
    return { ok, text: turn.text, ...(state.sessionRef ? { sessionRef: state.sessionRef } : {}), ...(aborted ? { aborted } : {}), turn };
  }

  // ---- review, messaging, participants, fork ----

  async reviewCall(reviewer: DevModelOption, prompt: string, opts: { repoPath: string; signal: AbortSignal; timeoutMs?: number; sessionId?: string }): Promise<{ ok: boolean; review: DevReviewPayload; error?: string; aborted?: boolean; valid?: boolean; usage?: DevTurnUsage }> {
    const started = Date.now();
    const fail = (error: string, o?: { aborted?: boolean; usage?: DevTurnUsage; zero?: boolean }) => ({ ok: false as const, review: { verdict: 'comment' as const, summary: error, issues: [] }, error, ...(o?.aborted ? { aborted: true } : {}), usage: o?.usage ?? { durationMs: o?.zero ? 0 : Date.now() - started } });
    const okReview = (raw: string, usage: DevTurnUsage) => { const strict = parseReviewStrict(raw); return { ok: true as const, review: strict ?? parseReviewResponse(raw), valid: strict !== null, usage }; };
    if (reviewer.vendor === 'codex' && this.deps.codexEnabled === false) return fail('이 노드에서는 Codex가 꺼져 있어요. config.json의 codex.enabled를 확인해 주세요.', { zero: true });
    if (reviewer.vendor === 'kimi' && !reviewer.model) return fail('Kimi CLI(kimi:default)는 원샷 코드 리뷰를 지원하지 않아요. API 모델(kimi:kimi-k2.5)을 선택해 주세요.', { zero: true });
    if (isApiVendor(reviewer.vendor)) {
      if (!this.deps.apiCaller) {
        if (this.deps.apiDisabledReason) return fail(this.deps.apiDisabledReason, { zero: true });
        if (!this.deps.providerKey) return fail(`${reviewer.label} API 키가 설정되지 않았어요. 키체인 또는 앱 AI 연결에서 키를 넣어 주세요.`, { zero: true });
      }
      if (this.deps.checkApiBudget) {
        try { if (!(await this.deps.checkApiBudget(reviewer.vendor, opts.signal))) return fail(`${reviewer.label} 일일·월간 예산 한도에 도달했어요.`, { zero: true }); }
        catch (err) { return opts.signal.aborted ? fail('사용자가 실행을 중지했어요.', { aborted: true }) : fail(isHubUnreachableError(err) ? err.message : `${reviewer.label} 예산 확인 중 오류가 발생했어요.`); }
      }
      const timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
      try {
        const maskedPrompt = maskSensitiveText(prompt), system = 'You are a strict senior code reviewer. Reply with JSON matching the schema.', schema = JSON.parse(REVIEW_JSON_SCHEMA) as Record<string, unknown>;
        const out = this.deps.apiCaller
          ? await this.deps.apiCaller.review({ vendor: reviewer.vendor, model: reviewer.model, system, prompt: maskedPrompt, schema, timeoutMs, signal: opts.signal, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) })
          : await runOpenAiCompat(
              { spec: { vendor: reviewer.vendor, model: reviewer.model }, tier: 'A', agent: 'dev-studio', purpose: 'devstudio.review', sensitivity: 'masked', system, prompt: maskedPrompt, schema, timeoutMs },
              { vendor: reviewer.vendor, key: await this.deps.providerKey!(reviewer.vendor).catch(() => undefined), ...(this.deps.apiBaseUrl ? { baseUrl: this.deps.apiBaseUrl(reviewer.vendor) } : {}), timeoutMs, signal: opts.signal, fetch: this.deps.fetch ?? globalThis.fetch },
            );
        const acct = defaultAccountForVendor(reviewer.vendor);
        const usage: DevTurnUsage = {
          ...(out.tokensIn ? { inputTokens: out.tokensIn } : {}), ...(out.tokensOut ? { outputTokens: out.tokensOut } : {}),
          ...pickTruthy(out, ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'costUsd']),
          ...(out.costKrw ? { estKrw: out.costKrw } : {}), durationMs: Date.now() - started, ...(acct ? { account: acct } : {}),
        };
        if (opts.signal.aborted) return fail('사용자가 실행을 중지했어요.', { aborted: true, usage });
        if (!out.ok || !out.output) return fail(`검토 실행 실패: ${out.error ?? '응답이 없어요.'}`, { usage });
        return okReview(JSON.stringify(out.output), usage);
      } catch (err) { return opts.signal.aborted ? fail('사용자가 실행을 중지했어요.', { aborted: true }) : fail(`검토 오류: ${(err as Error)?.message ?? String(err)}`); }
    }
    if (!ONE_SHOT_REVIEW_VENDORS.has(reviewer.vendor)) return fail(`${reviewer.label}는 원샷 코드 리뷰를 지원하지 않아요.`, { zero: true });
    const { bin, args, stdin } = buildInvocation(reviewer, prompt, { readOnlyJsonSchema: REVIEW_JSON_SCHEMA });
    const env = reviewer.vendor === 'opencode' ? { OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","webfetch":"deny"}', OPENCODE_ENABLE_QUESTION_TOOL: 'false' } : reviewer.vendor === 'gemini' ? { NO_BROWSER: 'true' } : undefined;
    try {
      const res = await this.invoke(bin, args, { cwd: opts.repoPath, timeoutMs: opts.timeoutMs ?? REVIEW_TIMEOUT_MS, signal: opts.signal, ...(stdin !== undefined ? { input: stdin } : {}), ...(env ? { env } : {}) });
      let out = res.stdout, usage: DevTurnUsage | undefined;
      if (reviewer.vendor === 'codex' || reviewer.vendor === 'opencode') {
        const p = new StreamParser(reviewer.vendor), evs = [...p.feed(res.stdout), ...p.end()];
        out = p.answer || res.stdout;
        usage = evs.find((e): e is Extract<RunEvent, { kind: 'result' }> => e.kind === 'result' && Boolean(e.usage))?.usage;
      } else usage = extractOneShotUsage(reviewer.vendor, res.stdout);
      usage = { ...(usage ?? {}), durationMs: usage?.durationMs ?? Date.now() - started };
      if (!res.ok) return fail(res.aborted ? '사용자가 실행을 중지했어요.' : `검토 실행 실패: ${(res.stderr || res.stdout).trim().slice(0, 500) || '응답이 없어요.'}`, { aborted: res.aborted, usage });
      return okReview(out, usage);
    } catch (err) { return fail(`검토 오류: ${(err as Error)?.message ?? String(err)}`); }
  }

  async message(input: { toSessionId: string; text: string; from?: { sessionId: string; title: string; host: HostId }; run?: boolean }): Promise<{ turn: DevTurn; running: boolean }> {
    const delGen = this.deleteGen.get(input.toSessionId) ?? 0, loaded = await this.load(input.toSessionId);
    if (!loaded) throw notFound('받는 세션을 찾지 못했어요.');
    const text = input.text.trim().slice(0, 8000);
    if (!text) throw appError(400, 'invalid_input', '메시지를 적어 주세요.');
    if (input.run) this.runDir(loaded.summary.repoPath || '');
    const turn: DevTurn = { id: shortId('m'), role: 'message', text, at: new Date().toISOString(), status: 'done', from: input.from ?? { sessionId: '', title: '사용자', host: this.hostId } };
    await this.withOverlay(input.toSessionId, loaded, delGen, (o) => { o.turns.push(turn); o.unreadMessages = (o.unreadMessages ?? 0) + 1; o.updatedAt = turn.at; }, { notFoundMsg: '받는 세션을 찾지 못했어요.' });
    this.emitTurn(input.toSessionId, turn); this.changed(input.toSessionId);
    if (!input.run) return { turn, running: false };
    try {
      await this.send({ sessionId: input.toSessionId, prompt: `다른 세션 "${turn.from?.title ?? ''}"에서 메시지가 왔어요. 읽고 답해 주세요(답은 그 세션에 전달돼요):\n\n${text}` }, input.from?.sessionId ? { fromAgent: true } : {});
    } catch (e) { if ((e as { code?: string }).code === 'busy') return { turn, running: false }; throw e; }
    return { turn, running: true };
  }

  async markRead(sessionId: string): Promise<void> { await this.updateStored(sessionId, (o) => { if (!o.unreadMessages) return false; o.unreadMessages = 0; }); }

  async setParticipants(sessionId: string, model: string, add: boolean): Promise<string[]> {
    const delGen = this.deleteGen.get(sessionId) ?? 0, loaded = await this.load(sessionId);
    if (!loaded) throw notFound();
    const id = resolveDevModel(model).id;
    const next = await this.withOverlay(sessionId, loaded, delGen, (o) => {
      const cur = o.participants?.length ? o.participants : [o.model], list = add ? [...new Set([...cur, id])] : cur.filter((p) => p !== id);
      o.participants = list.length ? list : [o.model];
      if (!o.participants.includes(o.model)) o.model = o.participants[0]!;
      o.updatedAt = new Date().toISOString();
      return o.participants;
    });
    this.changed(sessionId); return next;
  }

  async fork(input: {
    parentId: string; prompt: string; model?: string; repoPath?: string; worktree?: boolean; branch?: string;
    title?: string; images?: string[]; withContext?: boolean; reportTo?: string; projectId?: string;
    background?: boolean; fromAgent?: boolean; feature?: string; workerRole?: DevWorkerRole; orchTask?: { runId: string; taskId: string };
  }): Promise<StoredStudioSession> {
    const parent = await this.load(input.parentId);
    if (!parent) throw notFound('부모 세션을 찾지 못했어요.');
    const repoPath = input.repoPath || parent.summary.repoPath;
    this.checkRepo(repoPath);
    const title = (input.title?.trim() || oneLine(input.prompt)).slice(0, 72) || '하위 작업';
    const projectId = input.projectId ?? parent.overlay?.projectId ?? parent.summary.projectId;
    const parentContext = input.withContext === false ? '' : transcriptContext(parent.turns, 6000);
    const prompt = parentContext ? `부모 세션 "${parent.summary.title}"의 최근 대화:\n${parentContext}\n\n---\n\n이 하위 세션에서 할 일:\n${input.prompt.trim()}` : input.prompt.trim();
    return this.create({
      repoPath, prompt, title, models: [input.model || parent.summary.model], worktree: input.worktree !== false, parentId: input.parentId,
      ...(projectId ? { projectId } : {}), ...pickTruthy(input, ['branch', 'reportTo', 'images', 'background', 'fromAgent', 'feature', 'workerRole', 'orchTask']),
    });
  }

  async review(input: { sessionId: string; reviewerModelId: string; focus?: string; repoPath?: string }): Promise<void> {
    const run = this.reserve(input.sessionId, 'reviewing');
    try { await this.startReview(input, run); } catch (e) { this.release(input.sessionId, run); throw e; }
  }

  private async startReview(input: { sessionId: string; reviewerModelId: string; focus?: string; repoPath?: string }, run: ActiveRun): Promise<void> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0, loaded = await this.load(input.sessionId);
    if (!loaded) throw notFound();
    const repoPath = this.runDir(input.repoPath || loaded.summary.repoPath || ''), reviewer = resolveDevModel(input.reviewerModelId);
    const now = new Date().toISOString(), targetTurnId = loaded.turns.filter((t) => t.role === 'assistant').at(-1)?.id;
    const placeholder: DevTurn = { id: shortId('r'), role: 'review', model: reviewer.id, vendor: reviewer.vendor, text: `${reviewer.label} 교차 검토 중…`, at: now, status: 'running' };
    run.turn = placeholder;
    await this.clearNeedsOwner(input.sessionId, loaded, '새 검토가 시작돼 확인 필요 상태를 정리했어요.');
    await this.withOverlay(input.sessionId, loaded, delGen, (o) => { if (run.controller.signal.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.'); o.updatedAt = now; }, { defaults: { repoPath } });
    this.emitTurn(input.sessionId, placeholder); this.setStatus(input.sessionId, 'reviewing');

    const recentTurns = loaded.turns.slice(-8).map((t) => `[${t.role} · ${t.model ?? ''}] ${t.text.slice(0, 1200)}`).join('\n\n');
    const [snap, worktreeDiff] = await Promise.all([gitSnapshot(repoPath), gitCmd(repoPath, ['diff', 'HEAD', '--', '.', ...REVIEW_LOCKFILE_EXCLUDES], 8000).then((s) => s.trim()).catch(() => '')]);
    let branchDiff = '';
    try {
      const curBranch = (await gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000)).trim();
      if (curBranch && curBranch !== 'HEAD' && curBranch !== 'main' && curBranch !== 'master') {
        for (const cand of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
          if (await gitCmd(repoPath, ['rev-parse', '--verify', '--quiet', cand], 2000).then((s) => Boolean(s.trim()), () => false)) {
            branchDiff = (await gitCmd(repoPath, ['diff', `${cand}...HEAD`, '--', '.', ...REVIEW_LOCKFILE_EXCLUDES], 8000).catch(() => '')).trim(); break;
          }
        }
      }
    } catch { /* non-git or single-commit repo */ }
    const combinedDiff = [branchDiff ? `### Committed branch diff:\n${branchDiff.slice(0, 12_000)}` : '', worktreeDiff ? `### Working tree diff:\n${worktreeDiff.slice(0, 8_000)}` : (!branchDiff && snap.diff ? snap.diff.slice(0, 16_000) : '')].filter(Boolean).join('\n\n');
    const reviewPrompt = [
      '당신은 시니어 코드 리뷰어입니다. 다른 모델이 진행한 세션과 현재 git diff를 읽기 전용으로 교차 검토하세요.',
      '반드시 JSON 스키마에 맞춰 verdict("approved" | "changes_requested" | "comment"), summary(한국어 핵심 요약), issues([{ severity, file?, detail }])만 반환하세요.',
      input.focus?.trim() ? `중점 검토 요청: ${input.focus.trim()}` : '', `레포: ${loaded.summary.repoName} (${repoPath})`, snap.status ? `git status:\n${snap.status}` : '',
      combinedDiff ? `git diff:\n${combinedDiff.slice(0, 16_000)}` : '(현재 작업 트리 및 브랜치에 diff 없음 — 최근 대화와 구현 내용을 검토)', `최근 세션 대화:\n${recentTurns}`,
    ].filter(Boolean).join('\n\n');

    this.track((async () => {
      const turn = placeholder;
      try {
        const res = await this.reviewCall(reviewer, reviewPrompt, { repoPath, signal: run.controller.signal, sessionId: input.sessionId });
        const result: Partial<DevTurn> = {
          review: { ...res.review, ...(targetTurnId ? { targetTurnId } : {}) }, text: res.review.summary, status: res.ok ? 'done' : 'error',
          ...(res.usage ? { usage: res.usage } : {}), ...(!res.ok && (res.aborted || run.controller.signal.aborted) ? { aborted: true } : {}), at: new Date().toISOString(),
        };
        const finishedTurn: DevTurn = { ...turn, ...result };
        this.recordTurnUsage({ sessionId: input.sessionId, sessionTitle: loaded.summary.title, repoPath, worktree: loaded.summary.worktree, turn: finishedTurn, model: reviewer, ok: res.ok, ...(res.error ? { errorText: res.error } : {}) });
        result.usage = finishedTurn.usage;
        try { await this.updateStored(input.sessionId, (latest) => { latest.turns.push({ ...turn, ...result }); latest.updatedAt = result.at!; }); }
        finally { Object.assign(turn, result); }
      } finally {
        this.release(input.sessionId, run); this.emitTurn(input.sessionId, turn);
        this.setStatus(input.sessionId, this.isRunning(input.sessionId) ? this.status(input.sessionId) : 'idle');
      }
    })());
  }

  async applyReview(input: { sessionId: string; reviewTurnId: string; executorModelId?: string }): Promise<{ queued?: DevQueuedMessage; queue?: DevQueuedMessage[]; deduplicated?: boolean }> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0, loaded = await this.load(input.sessionId);
    if (!loaded || (this.deleteGen.get(input.sessionId) ?? 0) !== delGen) throw notFound();
    const rev = loaded.turns.find((t) => t.id === input.reviewTurnId && t.role === 'review');
    if (!rev) throw notFound('검토 결과를 찾지 못했어요.');
    const issuesText = (rev.review?.issues ?? []).map((i, idx) => `${idx + 1}. [${i.severity.toUpperCase()}]${i.file ? ` ${i.file}:` : ''} ${i.detail}`).join('\n');
    const prompt = [`${resolveDevModel(rev.model).label} 교차 검토 결과를 반영해서 코드를 수정하고 검증해 주세요.`, `검토 요약: ${rev.review?.summary ?? rev.text}`, ...(issuesText ? [`지적 항목:\n${issuesText}`] : [])].join('\n\n');
    const model = input.executorModelId || loaded.overlay?.model || loaded.summary.model;
    const inFlight = () => this.active.get(input.sessionId)?.reviewTurnId === input.reviewTurnId || this.drainingReviews.get(input.sessionId) === input.reviewTurnId;
    if (inFlight()) return { deduplicated: true };
    const isQueued = () => [...this.queuedReviews.values()].some((v) => v.sessionId === input.sessionId && v.reviewTurnId === input.reviewTurnId) || (loaded.overlay?.queue?.some((x) => x.reviewTurnId === input.reviewTurnId) ?? false);
    const queueIt = async () => {
      if (inFlight()) return { deduplicated: true };
      const { result, queue } = await this.editQueue(input.sessionId, (q, _s, ctl) => {
        if (inFlight()) { ctl.skipSave(); return { deduplicated: true as const, item: undefined }; }
        const existing = q.find((x) => x.reviewTurnId === input.reviewTurnId || this.queuedReviews.get(x.id)?.reviewTurnId === input.reviewTurnId);
        if (existing) { ctl.skipSave(); return { deduplicated: true as const, item: existing }; }
        if (q.length >= QUEUE_MAX) throw queueFullErr();
        const item: DevQueuedMessage = { id: shortId('q'), text: prompt, at: new Date().toISOString(), ...(model ? { model } : {}), reviewTurnId: input.reviewTurnId };
        q.push(item); return { deduplicated: false as const, item };
      }, { expectedDeleteGen: delGen, onSaved: (res) => { if (!res.deduplicated && res.item) this.queuedReviews.set(res.item.id, { sessionId: input.sessionId, reviewTurnId: input.reviewTurnId }); } });
      if (!result.deduplicated && !this.isRunning(input.sessionId)) this.track(this.drain(input.sessionId));
      return { ...(result.deduplicated ? { deduplicated: true } : {}), ...(result.item ? { queued: result.item, queue } : {}) };
    };
    if (this.isRunning(input.sessionId) || this.draining.has(input.sessionId) || isQueued()) return queueIt();
    if ((this.deleteGen.get(input.sessionId) ?? 0) !== delGen) throw notFound();
    try { await this.send({ sessionId: input.sessionId, prompt, model }, { reviewTurnId: input.reviewTurnId }); return {}; }
    catch (e) { if ((e as { code?: string }).code === 'busy') return queueIt(); throw e; }
  }
}

// ---- review & usage parsers ----

function compactUsage(u: Partial<DevTurnUsage>): DevTurnUsage | undefined {
  const out: DevTurnUsage = {};
  for (const [k, v] of Object.entries(u)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return Object.keys(out).length ? out : undefined;
}

export function extractOneShotUsage(vendor: Vendor, stdout: string): DevTurnUsage | undefined {
  const s = stdout.trim(), start = s.indexOf('{');
  if (start < 0) return undefined;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(s.slice(start)) as Record<string, unknown>; } catch { return undefined; }
  const u = rec(obj.usage), n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined), pos = (v: number | undefined) => (v !== undefined && v > 0 ? v : undefined);
  if (vendor === 'claude') {
    const baseIn = n(u.input_tokens), cr = n(u.cache_read_input_tokens), cw = n(u.cache_creation_input_tokens);
    return compactUsage({ inputTokens: baseIn !== undefined || cr !== undefined || cw !== undefined ? (baseIn ?? 0) + (cr ?? 0) + (cw ?? 0) : undefined, outputTokens: n(u.output_tokens), cacheReadTokens: pos(cr), cacheWriteTokens: pos(cw), costUsd: pos(n(obj.total_cost_usd)), durationMs: n(obj.duration_ms) });
  }
  if (vendor === 'gemini') {
    const models = rec(rec(obj.stats).models);
    if (Object.keys(models).length) {
      let inTok = 0, outTok = 0, cacheRead = 0, thoughts = 0;
      for (const m of Object.values(models)) {
        const t = rec(rec(m).tokens), th = n(t.thoughts) ?? 0;
        inTok += n(t.prompt) ?? n(t.input) ?? 0; thoughts += th; outTok += (n(t.candidates) ?? 0) + th;
        cacheRead += n(t.cached) ?? n(t.cached_tokens) ?? n(t.cache_read_tokens) ?? 0;
      }
      return compactUsage({ inputTokens: pos(inTok), outputTokens: pos(outTok), cacheReadTokens: pos(cacheRead), reasoningTokens: pos(thoughts) });
    }
  }
  const think = n(u.thinking_tokens), rawOut = n(u.output_tokens), secs = n(obj.duration_seconds);
  return compactUsage({ inputTokens: n(u.input_tokens), outputTokens: rawOut !== undefined || think !== undefined ? (rawOut ?? 0) + (think ?? 0) : undefined, cacheReadTokens: pos(n(u.cache_read_tokens)), cacheWriteTokens: pos(n(u.cache_creation_tokens) ?? n(u.cache_write_tokens)), reasoningTokens: pos(think), durationMs: secs !== undefined ? Math.round(secs * 1000) : undefined });
}

export function parseReviewResponse(stdout: string): DevReviewPayload {
  return parseReviewStrict(stdout) ?? { verdict: 'comment', summary: stdout.trim().slice(0, 1400) || '검토 응답을 해석하지 못했어요.', issues: [] };
}

export function parseReviewStrict(stdout: string): DevReviewPayload | null {
  const tryParse = (raw: unknown): DevReviewPayload | null => {
    if (!raw || typeof raw !== 'object') return null;
    const r = rec(raw), candidate = r.structured_output ?? r.result ?? r.response ?? r;
    if (typeof candidate === 'string') { const p = ReviewOutSchema.safeParse(extractStructuredJson(candidate)); if (p.success) return p.data; }
    const direct = ReviewOutSchema.safeParse(candidate);
    return direct.success ? direct.data : null;
  };
  try { const hit = tryParse(JSON.parse(stdout)); if (hit) return hit; } catch { /* fall through */ }
  try { return tryParse(extractStructuredJson(stdout)); } catch { return null; }
}

export function isSimpleCommand(cmd: string): boolean { const c = cmd.trim(); return !!c && !/[;&|`<>\n\r]|\$\(|\$\{/.test(c); }
export function permissionKey(p: { tool: string; title: string; kind: string; command?: string }): string | null {
  if (p.kind !== 'execute') return p.tool;
  const cmd = p.command ?? p.title;
  return isSimpleCommand(cmd) ? `${p.tool}:${cmd.trim().split(/\s+/)[0] ?? ''}` : null;
}

export type { DevTool };
