/**
 * Sub-sessions an agent asks for, the same for Claude, Codex and agy.
 *
 *   agent calls `propose_subsession` (agents/subsession-mcp.mjs → SubsessionBroker)
 *     → a card on the parent's live turn (`proposals`, `event: proposal`); the agent's tool call waits
 *     → the owner answers `subsession` (create, maybe with another title or AI / decline) or nobody does (expired)
 *     → create: the child starts with `parentId` = the parent; the tool call returns the child's id
 *     → an agent may stop waiting before the owner answers (Codex ends its turn after about a minute): the card then
 *       stays open until its deadline, and a later answer reaches the AI that proposed as a new turn, like a report.
 *       Only the owner stopping the turn closes its cards.
 *     → each time the child finishes a turn, a short report lands in the parent and wakes the AI that proposed it
 *       (the child's `reportTo`), not whichever AI the owner picked last
 *
 * Bounds: nothing starts without the owner; a child may propose its own children, again only with the owner, and
 * never deeper than MAX_DEPTH; reports wake an idle parent at most MAX_REPORT_WAKES times in a row (an owner
 * message resets it), after that they only land as messages.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ASK_OWNER_TOOL, BROWSER_QA_TOOL, BROWSER_SHOW_TOOL, CLEANUP_CHILDREN_TOOL, CONSULT_TOOL, GENERATE_IMAGE_TOOL, ORCHESTRATE_TOOLS, REPORT_STATUS_TOOL, SIMULATOR_TOOLS, SubsessionBroker, WAIT_FOR_CI_TOOL, type McpServerSpec, type SubsessionToolResult } from './agents/subsession-broker.js';
import { insideWorkspace, isSecretPath } from './agents/policy.js';
import { runBrowserQa } from './browser-qa.js';
import { detectCiWaitsFromText, parseGithubRepoSlug, parsePrInput } from './ci-wake.js';
import { generateNanoBananaImage, VALID_IMAGE_EXTENSIONS } from './image-gen.js';
import { bootSimulator, captureSimulatorScreenshot, launchSimulatorApp, listSimulators, openSimulatorUrl } from './simulator.js';
import type { DevRunner } from './runner.js';
import { gitCmd, loadStudioSession, studioSessionsDir } from './scanner.js';
import {
  DEV_BROWSER_SHOW_REASONS, DEV_VENDORS, defaultModelForVendor, resolveDevModel,
  type DevBrowserShowReason, type DevChildReportPayload, type DevOwnerAsk, type DevSubsessionProposal, type DevTurn, type DevWorkerRole,
  type StoredStudioSession, type Vendor,
} from './types.js';

/** Short kebab-case slug (e.g. "auto-archive") used to scope child sessions & PRs per feature. */
export const FEATURE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Normalizes an optional feature key into a short kebab-case slug, or undefined when empty/invalid. */
export function normalizeFeatureKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return slug && FEATURE_KEY_RE.test(slug) ? slug : undefined;
}

const REVIEW_ID_RE = /(?:^|[-_.])(?:review|reviewer|cross-review|pr-review)(?:$|[-_.\d])/i;
const REVIEW_TITLE_RE = /(?:교차\s*검토|코드\s*리뷰|PR\s*리뷰|\breview(?:er)?\b)/i;

/** Resolves worker role ('implement' | 'review') from an explicit role or task id/title cues. */
export function inferWorkerRole(input: { role?: unknown; id?: string; title?: string }): DevWorkerRole {
  const explicit = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  if (explicit === 'review' || explicit === 'reviewer') return 'review';
  if (explicit === 'implement' || explicit === 'impl' || explicit === 'worker') return 'implement';
  if (input.id && REVIEW_ID_RE.test(input.id)) return 'review';
  if (input.title && REVIEW_TITLE_RE.test(input.title)) return 'review';
  return 'implement';
}

/** Strips `.ax-worktrees/<slug>` / `.claude/worktrees/<slug>` / `.worktrees/<slug>` so worktrees match their parent repo. */
export function canonicalRepoRoot(cwd: string): string {
  if (!cwd) return '';
  const norm = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^(.*?)\/(?:\.claude\/worktrees|\.ax-worktrees|\.worktrees)\/[^/]+(?:\/.*)?$/.exec(norm);
  return m ? m[1]! : norm;
}

export interface FindReusableChildQuery {
  coordinatorSessionId: string;
  projectId?: string;
  feature?: string;
  role: DevWorkerRole;
  /** Target repo path (always used for repo+branch fallback; constrains feature match when `explicitRepo` is true). */
  repoPath?: string;
  explicitRepo?: boolean;
  branch?: string;
}

/**
 * Finds an existing non-archived child owned by `coordinatorSessionId` (same project & role) matching either
 * `feature` (preferred) or `(repoPath, branch)` when `feature` is absent. Assumes `sessions` is sorted newest-first.
 */
export function findMatchingChild(
  sessions: readonly StoredStudioSession[],
  query: FindReusableChildQuery,
  isArchived: (s: StoredStudioSession) => boolean,
): StoredStudioSession | undefined {
  const targetProject = query.projectId?.trim() || undefined;
  const targetFeature = normalizeFeatureKey(query.feature);
  const targetBranch = query.branch?.trim() || undefined;
  const targetRepo = query.repoPath ? canonicalRepoRoot(query.repoPath) : '';

  if (!targetFeature && !(targetRepo && targetBranch)) return undefined;

  const eligible = sessions.filter((s) => {
    if (s.parentId !== query.coordinatorSessionId) return false;
    if ((s.projectId?.trim() || undefined) !== targetProject) return false;
    if (isArchived(s)) return false;
    const role: DevWorkerRole = s.workerRole ?? inferWorkerRole({ title: s.title });
    return role === query.role;
  });

  if (targetFeature) {
    const matches = eligible.filter((s) => {
      if (normalizeFeatureKey(s.feature) !== targetFeature) return false;
      if (query.explicitRepo && targetRepo && s.repoPath) {
        return canonicalRepoRoot(s.repoPath) === targetRepo;
      }
      return true;
    });
    if (!matches.length) return undefined;
    if (targetRepo) {
      const sameRepo = matches.find((s) => s.repoPath && canonicalRepoRoot(s.repoPath) === targetRepo);
      if (sameRepo) return sameRepo;
    }
    return matches[0];
  }

  return eligible.find((s) => (
    Boolean(s.branch)
    && s.branch === targetBranch
    && Boolean(s.repoPath)
    && canonicalRepoRoot(s.repoPath) === targetRepo
  ));
}

/** root 0 → child 1 → grandchild 2 → 3; a session at MAX_DEPTH cannot propose more. */
export const MAX_DEPTH = 3;
export const MAX_REPORT_WAKES = 3;
const MAX_PENDING = 3;
const ANSWER_TIMEOUT_MS = 10 * 60_000;
/** Non-blocking owner asks stay answerable for a week (blocking `wait` calls keep permissionTimeoutMs). */
export const OWNER_ASK_TTL_MS = 7 * 24 * 60 * 60_000;
/** How long a stopped turn waits for an approved child to start before it is saved without it. */
const CREATE_WAIT_MS = 30_000;

/** Non-blocking silent-child watchdog defaults (env/config override via RunnerDeps or AX_DEV_STALL*). */
export const DEFAULT_STALL_THRESHOLD_MS = 20 * 60_000;
export const DEFAULT_STALL_RENOTIFY_MS = 30 * 60_000;

interface QueuedReport {
  id: string;
  text: string;
  to?: string;
  update?: boolean;
}

interface StallState {
  stalledSince: string;
  lastActivityAt: number;
  lastNotifiedAt: number;
  notices: number;
}

function positiveMs(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

function envStallMs(env: NodeJS.ProcessEnv, msKey: string, minKey: string): number | undefined {
  return positiveMs(env[msKey]) ?? (positiveMs(env[minKey]) !== undefined ? Math.round(positiveMs(env[minKey])! * 60_000) : undefined);
}

function normalizeQueuedItems(parentId: string, raw: unknown): QueuedReport[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedReport[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] as Partial<QueuedReport> | null;
    if (!r || typeof r !== 'object' || typeof r.text !== 'string' || !r.text.trim()) continue;
    const id = typeof r.id === 'string' && r.id.trim()
      ? r.id
      : `legacy:${parentId}:${i}:${crypto.createHash('sha1').update(r.text).digest('hex').slice(0, 16)}`;
    out.push({
      id,
      text: r.text,
      ...(typeof r.to === 'string' && r.to ? { to: r.to } : {}),
      ...(r.update === true ? { update: true } : {}),
    });
  }
  return out;
}

interface Waiting {
  sessionId: string;
  proposal: DevSubsessionProposal;
  turn: DevTurn;
  answering: boolean;
  /** Its time ran out (or the agent stopped waiting) while the owner's "create" was still starting the child. */
  late: boolean;
  /** The owner's "create" while it starts the child; settled (created, or expired if late) when it resolves. */
  creating?: Promise<unknown>;
  /** The agent stopped waiting but the card stays open: its answer is saved to the stored turn and sent as a wake. */
  detached: boolean;
  /** Ends the agent's tool call without closing the card. */
  detach: () => void;
  settle: (state: 'created' | 'declined' | 'expired', childId?: string) => void;
  expire: () => void;
}

type AskWaitOutcome = { state: 'answered' | 'expired' | 'open'; answer?: string };

interface OpenAskEntry {
  /** Session that asked. */
  sessionId: string;
  ask: DevOwnerAsk;
  turnId?: string;
  /** Live turn in this process (undefined when restored from disk after a restart). */
  turn?: DevTurn;
  /** Optional `wait: true` tool call still waiting for the answer. */
  wait?: { resolve: (outcome: AskWaitOutcome) => void };
  /** Created as a blocking (`wait`) call: abort/stop closes it; async asks stay open. */
  blocking?: boolean;
  detached: boolean;
  settled: boolean;
  timer?: NodeJS.Timeout;
}

export const MIN_ASK_OPTIONS = 2;
export const MAX_ASK_OPTIONS = 4;
export const APPROVAL_ASK_ERROR = '승인·진행 여부는 오너에게 묻지 말고 에이전트가 스스로 결정하세요. ask_owner는 방향/요구사항 선택(2-4개 선택지 + 주관식)에만 써 주세요.';

const YES_NO_OPTION_RE = /^(?:네|예|응|어|좋아|좋아요|좋습니다|오케이|ok|okay|yes|y|승인|허용|진행|진행해|진행할게|해|해주세요|해요|고고|맞아|맞아요|아니|아니요|아니오|아뇨|no|n|취소|중단|하지마|하지마세요|안돼|안돼요|거절|보류|나중|나중에|later|hold|stop)$/i;
const APPROVAL_PHRASE_RE = /(?:진행|배포|머지|커밋|푸시|삭제|시작|실행|적용|변경|수정|고치|만들|작성|추가|설치|업데이트|돌릴|돌려|해|하|할)\s*(?:도\s*)?(?:될까요|되나요|괜찮을까요|괜찮나요|할까요|할까|하면\s*(?:될까요|괜찮을까요)|해도\s*(?:될까요|괜찮을까요|돼요|괜찮아요))|괜찮을까요|괜찮나요|괜찮은가요|괜찮을지|괜찮아요\s*[?？]|괜찮아\s*[?？]|(?:^|[\s"'“”])할까요\s*[?？]?$|\b(?:should i|shall i|can i|is it ok(?:ay)?|ok to|go ahead|proceed\?|approve\?|yes\s*(?:or|\/)\s*no)\b/i;
const DIRECTION_INTERROGATIVE_RE = /어떤|어느|무엇|뭐|어디|언제|누가|얼마|몇|어떻게|왜|중\s|중에|아니면|또는|\b(?:vs|which|or)\b|\//i;

/** Rejects yes/no go-ahead questions ("할까요?", "진행할까요", "괜찮을까요?") while allowing concrete direction choices. */
export function approvalAskRejection(question: string, options?: readonly string[]): string | undefined {
  const q = question.replace(/\s+/g, ' ').trim();
  if (!q) return undefined;
  const opts = options ?? [];
  const yesNoOptions = opts.length > 0 && opts.every((o) => YES_NO_OPTION_RE.test(o.trim()));
  if (yesNoOptions) return APPROVAL_ASK_ERROR;
  const directionOptions = opts.length >= MIN_ASK_OPTIONS;
  // Concrete non-yes/no choices (2-4) are a direction question even when the sentence uses 할까요?/should I?
  if (directionOptions) return undefined;
  const hasDirection = DIRECTION_INTERROGATIVE_RE.test(q);
  if (APPROVAL_PHRASE_RE.test(q) && !hasDirection) return APPROVAL_ASK_ERROR;
  return undefined;
}

/** Validates `options` (2-4 distinct non-empty Korean choices); undefined when omitted. */
export function parseAskOptions(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('선택지(options)는 2개 이상 4개 이하의 문자열 배열이어야 해요.');
  if (raw.length < MIN_ASK_OPTIONS || raw.length > MAX_ASK_OPTIONS) {
    throw new Error(`선택지(options)는 ${MIN_ASK_OPTIONS}개 이상 ${MAX_ASK_OPTIONS}개 이하로 주세요.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('선택지(options)는 문자열이어야 해요.');
    const trimmed = item.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!trimmed) throw new Error('선택지(options)에 빈 항목이 있어요.');
    const key = trimmed.toLowerCase();
    if (seen.has(key)) throw new Error('선택지(options)에 같은 항목이 두 번 있어요.');
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Validates and normalizes `{ choice | text }` (or legacy plain text) for one ask. */
export function normalizeAskAnswer(
  ask: Pick<DevOwnerAsk, 'options'>,
  input: string | { choice?: unknown; text?: unknown; answer?: unknown },
): { answer: string; choice?: string } | null {
  if (typeof input === 'string') {
    const answer = input.trim().slice(0, 2000);
    return answer ? { answer } : null;
  }
  const rawChoice = typeof input.choice === 'string' ? input.choice.trim() : '';
  const rawText = typeof input.text === 'string' ? input.text.trim() : '';
  const legacy = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (rawChoice) {
    if (!ask.options?.includes(rawChoice)) {
      throw Object.assign(new Error('선택지에 없는 답변이에요.'), { status: 400, code: 'invalid_choice', easy: '선택지에 없는 답변이에요.' });
    }
    return { answer: rawChoice, choice: rawChoice };
  }
  const text = (rawText || legacy).slice(0, 2000);
  if (!text) return null;
  return { answer: text };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Any dev vendor name or `<vendor>:<model>` id; anything else falls back to the parent's model. */
export function childModel(ai: unknown, parentModel: string): string {
  const v = str(ai).trim().toLowerCase();
  if ((DEV_VENDORS as readonly string[]).includes(v)) return defaultModelForVendor(v as Vendor).id;
  const colon = v.indexOf(':');
  if (colon > 0 && (DEV_VENDORS as readonly string[]).includes(v.slice(0, colon))) return resolveDevModel(v).id;
  return resolveDevModel(parentModel).id;
}

/** The wake turn: agent to agent, so English; the reports themselves are the children's words as they are. */
export function reportPrompt(texts: string[], kind: 'report' | 'update' = 'report'): string {
  const what = kind === 'report' ? 'sub-session report' : 'sub-session update';
  return `${texts.length > 1 ? `${texts.length} ${what}s arrived` : `A ${what} arrived`}:\n\n${texts.join('\n\n')}\n\n`
    + 'Continue if this leaves something for you to do; otherwise confirm it to the owner in one or two lines (in Korean).';
}

/** What a late answer tells the AI that proposed (agent to agent, English). */
function lateAnswer(p: DevSubsessionProposal): string {
  if (p.state === 'created') {
    return `The owner approved your proposal "${p.title}" after your turn had ended. Sub-session ${p.childId} started `
      + `(${resolveDevModel(p.model).label}); its reports will arrive here. Do not do the same work yourself.`;
  }
  return `The owner declined your proposal "${p.title}" after your turn had ended. Do the work here if it is still needed, or ask the owner.`;
}

export class SubsessionDesk {
  private readonly broker: SubsessionBroker;
  private readonly waiting = new Map<string, Waiting>();
  private readonly openAsks = new Map<string, OpenAskEntry>();
  private hydratePromise: Promise<void> = Promise.resolve();
  /** Latest status note reported via `report_status` / `ax agent report` per session. */
  private readonly statusNotes = new Map<string, { message: string; phase?: string; progress?: number; at: string }>();
  /** Report wakes in a row per parent since the owner last wrote there. */
  private readonly wakes = new Map<string, number>();
  /** Reports that arrived while the parent was running: delivered as one wake when it is idle again (persisted on disk). */
  private readonly queued = new Map<string, QueuedReport[]>();
  /** Recently delivered/queued report ids (also persisted) so a retried/replayed report never wakes twice. */
  private readonly delivered = new Set<string>();
  /** Report ids currently being recorded (message + enqueue) in this process. */
  private readonly reportInFlight = new Set<string>();
  /** Parents whose queued reports are being handed to a new turn right now. */
  private readonly waking = new Set<string>();
  /** Running child sessions that stopped producing output (stall watchdog state). */
  private readonly stalls = new Map<string, StallState>();
  private stallRunning = false;
  private readonly pendingFile: string;
  private readonly deliveredFile: string;
  private readonly remoteOutboxFile: string;
  private readonly remoteOutbox: DevChildReportPayload[] = [];
  private savingRemoteOutbox: Promise<void> = Promise.resolve();
  private flushingRemote = false;
  private readonly stallThresholdMs: number;
  private readonly stallRenotifyMs: number;
  private watchdogTimer?: NodeJS.Timeout;
  private savingPending: Promise<void> = Promise.resolve();
  private savingDelivered: Promise<void> = Promise.resolve();
  private started?: Promise<boolean>;

  constructor(private readonly runner: DevRunner, socketDir = path.join(runner.deps.axHome, 'run')) {
    this.pendingFile = path.join(runner.deps.axHome, 'dev-studio', 'pending-reports.json');
    this.deliveredFile = path.join(runner.deps.axHome, 'dev-studio', 'delivered-reports.json');
    this.remoteOutboxFile = path.join(runner.deps.axHome, 'dev-studio', 'remote-reports.json');
    const env = process.env;
    this.stallThresholdMs = envStallMs(env, 'AX_DEV_STALL_MS', 'AX_DEV_STALL_MINUTES')
      ?? positiveMs(runner.deps.stallThresholdMs)
      ?? DEFAULT_STALL_THRESHOLD_MS;
    this.stallRenotifyMs = envStallMs(env, 'AX_DEV_STALL_RENOTIFY_MS', 'AX_DEV_STALL_RENOTIFY_MINUTES')
      ?? positiveMs(runner.deps.stallRenotifyMs)
      ?? DEFAULT_STALL_RENOTIFY_MS;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.deliveredFile, 'utf8')) as { ids?: unknown };
      if (Array.isArray(raw?.ids)) {
        for (const id of raw.ids) if (typeof id === 'string' && id) this.delivered.add(id);
      }
    } catch { /* first run */ }
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.remoteOutboxFile, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const p = item as Partial<DevChildReportPayload> | null;
          if (p && typeof p.parentId === 'string' && typeof p.childId === 'string' && typeof p.reportId === 'string' && typeof p.wakeText === 'string') {
            this.remoteOutbox.push({
              parentId: p.parentId, childId: p.childId, childTitle: typeof p.childTitle === 'string' ? p.childTitle : p.childId,
              ...(typeof p.childBranch === 'string' ? { childBranch: p.childBranch } : {}),
              ...(typeof p.childHost === 'string' ? { childHost: p.childHost } : {}),
              reportId: p.reportId, messageText: typeof p.messageText === 'string' ? p.messageText : '', wakeText: p.wakeText,
              ...(typeof p.to === 'string' ? { to: p.to } : {}), ...(p.update === true ? { update: true } : {}),
            });
          }
        }
      }
    } catch { /* first run */ }
    if (!runner.deps.readOnly) {
      const interval = positiveMs(runner.deps.stallCheckIntervalMs)
        ?? Math.max(10, Math.min(60_000, Math.floor(this.stallThresholdMs / 2)));
      this.watchdogTimer = setInterval(() => {
        void this.stallTick().catch((e) => console.error(`[dev-studio] stall watchdog: ${(e as Error)?.message ?? e}`));
      }, interval);
      this.watchdogTimer.unref?.();
    }
    this.broker = new SubsessionBroker(socketDir, async (sessionId, args, signal, tool, meta) => {
      // CLI shell tokens only work while a turn is actively running in this session (blocks leftover background processes).
      if (meta?.isCli && !this.runner.liveTurn(sessionId)) {
        throw new Error('This session is idle; ax agent commands are only allowed during an active turn.');
      }
      if (tool === CONSULT_TOOL) return this.runner.consults.ask(sessionId, args, signal);
      if (tool === REPORT_STATUS_TOOL) return this.reportStatus(sessionId, args);
      if (tool === ASK_OWNER_TOOL) return this.askOwner(sessionId, args, signal);
      if (tool === BROWSER_SHOW_TOOL) return this.browserShow(sessionId, args);
      if (tool === CLEANUP_CHILDREN_TOOL) return this.cleanupChildren(sessionId, args);
      if (tool === WAIT_FOR_CI_TOOL) return this.waitForCi(sessionId, args);
      if ((SIMULATOR_TOOLS as readonly string[]).includes(tool)) return this.handleSimulatorTool(sessionId, tool, args);
      if (tool === BROWSER_QA_TOOL) return this.browserQa(sessionId, args);
      if (tool === GENERATE_IMAGE_TOOL) return this.generateImageTool(sessionId, args);
      if ((ORCHESTRATE_TOOLS as readonly string[]).includes(tool)) return this.runner.orchestration.handleTool(sessionId, tool, args);
      return this.propose(sessionId, args, signal);
    });
  }

  /** Persists queued parent wakes so a daemon restart mid-run never drops child reports. */
  private savePending(): Promise<void> {
    const entries = [...this.queued.entries()].filter(([, list]) => list.length > 0);
    const run = this.savingPending.catch(() => undefined).then(async () => {
      try {
        await fs.mkdir(path.dirname(this.pendingFile), { recursive: true, mode: 0o700 });
        const tmp = `${this.pendingFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
        await fs.rename(tmp, this.pendingFile);
      } catch (e) {
        console.error(`[dev-studio] pending-reports save failed: ${(e as Error)?.message ?? e}`);
      }
    });
    this.savingPending = run;
    return run;
  }

  /** Persists delivered report ids (bounded) so replays after a restart never double-wake a parent. */
  private saveDelivered(): Promise<void> {
    const ids = [...this.delivered].slice(-500);
    if (this.delivered.size > 500) {
      this.delivered.clear();
      for (const id of ids) this.delivered.add(id);
    }
    const run = this.savingDelivered.catch(() => undefined).then(async () => {
      try {
        await fs.mkdir(path.dirname(this.deliveredFile), { recursive: true, mode: 0o700 });
        const tmp = `${this.deliveredFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, JSON.stringify({ ids }), { mode: 0o600 });
        await fs.rename(tmp, this.deliveredFile);
      } catch (e) {
        console.error(`[dev-studio] delivered-reports save failed: ${(e as Error)?.message ?? e}`);
      }
    });
    this.savingDelivered = run;
    return run;
  }

  /** Persists cross-host reports that could not be relayed yet (hub restart/offline), retried on watchdog ticks. */
  private saveRemoteOutbox(): Promise<void> {
    const snapshot = this.remoteOutbox.map((p) => ({ ...p }));
    const run = this.savingRemoteOutbox.catch(() => undefined).then(async () => {
      try {
        await fs.mkdir(path.dirname(this.remoteOutboxFile), { recursive: true, mode: 0o700 });
        const tmp = `${this.remoteOutboxFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
        await fs.rename(tmp, this.remoteOutboxFile);
      } catch (e) {
        console.error(`[dev-studio] remote-reports save failed: ${(e as Error)?.message ?? e}`);
      }
    });
    this.savingRemoteOutbox = run;
    return run;
  }

  private async queueRemoteReport(payload: DevChildReportPayload): Promise<void> {
    if (!this.remoteOutbox.some((p) => p.reportId === payload.reportId)) {
      this.remoteOutbox.push({ ...payload });
      await this.saveRemoteOutbox();
    }
  }

  /** Retries queued cross-host reports; a successful relay (or hub dedupe) clears them from the outbox. */
  private async flushRemoteOutbox(): Promise<void> {
    if (this.flushingRemote || !this.remoteOutbox.length || !this.runner.deps.reportParent) return;
    this.flushingRemote = true;
    try {
      const delivered = new Set<string>();
      for (const payload of [...this.remoteOutbox]) {
        try {
          const ok = await this.runner.deps.reportParent(payload);
          if (ok !== false) delivered.add(payload.reportId);
        } catch { /* keep for the next tick */ }
      }
      if (!delivered.size) return;
      for (let i = this.remoteOutbox.length - 1; i >= 0; i--) {
        if (delivered.has(this.remoteOutbox[i]!.reportId)) this.remoteOutbox.splice(i, 1);
      }
      await this.saveRemoteOutbox();
    } finally {
      this.flushingRemote = false;
    }
  }

  private hasQueuedId(id: string): boolean {
    for (const list of this.queued.values()) if (list.some((r) => r.id === id)) return true;
    return false;
  }

  private isQueuedOrDelivered(id: string): boolean {
    return this.delivered.has(id) || this.hasQueuedId(id);
  }

  private isKnownReport(id: string): boolean {
    return this.isQueuedOrDelivered(id) || this.reportInFlight.has(id);
  }

  /** Reloads queued child reports left on disk before a restart and wakes their idle parents. */
  async resumePendingWakes(): Promise<void> {
    await this.flushRemoteOutbox().catch(() => undefined);
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(fsSync.readFileSync(this.pendingFile, 'utf8')) as Record<string, unknown>;
    } catch { return; }
    if (!raw || typeof raw !== 'object') return;
    let changed = false;
    for (const [parentId, items] of Object.entries(raw)) {
      const normalized = normalizeQueuedItems(parentId, items);
      if (!normalized.length) continue;
      const cur = this.queued.get(parentId) ?? [];
      const existing = new Set(cur.map((r) => r.id));
      const added: QueuedReport[] = [];
      for (const r of normalized) {
        if (existing.has(r.id) || this.delivered.has(r.id)) continue;
        existing.add(r.id);
        added.push(r);
      }
      if (!added.length) continue;
      this.queued.set(parentId, [...cur, ...added]);
      changed = true;
    }
    if (changed) await this.savePending();
    for (const parentId of [...this.queued.keys()]) {
      await this.wake(parentId).catch(() => undefined);
    }
  }

  /** Enqueues a wake message for `parentId` (persisted on disk) and wakes it immediately if idle. */
  async enqueueWake(parentId: string, text: string, opts: { id?: string; to?: string; update?: boolean } = {}): Promise<void> {
    const id = opts.id ?? `rep-${crypto.randomUUID()}`;
    if (opts.id && this.isQueuedOrDelivered(opts.id)) return;
    (this.queued.get(parentId) ?? this.queued.set(parentId, []).get(parentId)!)
      .push({ id, text, ...(opts.to ? { to: opts.to } : {}), ...(opts.update ? { update: true } : {}) });
    await this.savePending();
    await this.wake(parentId);
  }

  /** Effective silent-child watchdog threshold (ms) after env/deps/config resolution. */
  get stallThreshold(): number {
    return this.stallThresholdMs;
  }

  /** Shell env for `ax agent` CLI: restricted in confined sessions so untrusted repo scripts cannot spawn unapproved workers. */
  async cliEnvFor(sessionId: string, opts: { readOnly: boolean; confined?: boolean }): Promise<Record<string, string> | undefined> {
    if (opts.readOnly) return undefined;
    const mcp = await this.mcpFor(sessionId, false);
    if (!mcp) return undefined;
    return this.broker.cliEnv(sessionId, { restricted: opts.confined === true });
  }

  /** The `ax` MCP server for a live agent of this session; undefined for read-only runs or when the socket failed. */
  async mcpFor(sessionId: string, readOnly: boolean): Promise<McpServerSpec | undefined> {
    if (readOnly) return undefined;
    this.started ??= this.broker.start().then(() => true, (e: unknown) => {
      console.error(`[dev-studio] sub-session tool unavailable: ${(e as Error)?.message ?? e}`);
      return false;
    });
    return (await this.started) ? this.broker.server(sessionId) : undefined;
  }

  close(): void {
    if (this.watchdogTimer) { clearInterval(this.watchdogTimer); this.watchdogTimer = undefined; }
    this.broker.close();
    for (const w of [...this.waiting.values()]) w.settle('expired');
    // Open asks stay persisted on disk so they survive a restart; only release in-memory waiters/timers.
    for (const w of [...this.openAsks.values()]) {
      if (w.timer) clearTimeout(w.timer);
      const wait = w.wait;
      w.wait = undefined;
      wait?.resolve({ state: 'open' });
    }
    this.openAsks.clear();
  }

  /** Starts loading persisted open asks (called once from DevRunner after construction). */
  startHydration(): Promise<void> {
    this.hydratePromise = this.hydrate();
    return this.hydratePromise;
  }

  /** Resolves once persisted open asks have been restored. */
  ready(): Promise<void> {
    return this.hydratePromise;
  }

  /** Proposals of a session still waiting for the owner. */
  pending(sessionId: string): DevSubsessionProposal[] {
    return [...this.waiting.values()].filter((w) => w.sessionId === sessionId).map((w) => ({ ...w.proposal }));
  }

  /** Owner questions of a session still waiting for a reply (attributed to this asking session). */
  pendingAsks(sessionId: string): DevOwnerAsk[] {
    return [...this.openAsks.values()].filter((w) => w.sessionId === sessionId).map((w) => ({ ...w.ask }));
  }

  /** Open asks shown on a session summary: its own plus child asks routed to it as coordinator. */
  summaryAsks(sessionId: string): DevOwnerAsk[] {
    return [...this.openAsks.values()]
      .filter((w) => w.sessionId === sessionId || (w.ask.parentSessionId === sessionId && w.ask.sessionId !== sessionId))
      .map((w) => ({ ...w.ask }))
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Every open owner ask on this host (for the dev-tab list / Needs You). */
  allOpenAsks(): DevOwnerAsk[] {
    return [...this.openAsks.values()].map((w) => ({ ...w.ask })).sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Which session asked for an open ask id (undefined when not open). */
  findAskSession(askId: string): string | undefined {
    return this.openAsks.get(askId)?.sessionId;
  }

  /** True when `sessionId` is currently blocked in a `wait: true` owner ask (not a stall). */
  private hasBlockingAsk(sessionId: string): boolean {
    for (const w of this.openAsks.values()) if (w.sessionId === sessionId && w.wait) return true;
    return false;
  }

  /** ISO time when this running child went silent past the stall threshold; undefined when moving or idle. */
  stalledSince(sessionId: string, now = Date.now()): string | undefined {
    const st = this.stalls.get(sessionId);
    if (!st) return undefined;
    if (!this.runner.isRunning(sessionId)) { this.stalls.delete(sessionId); return undefined; }
    const last = this.runner.liveActivityAt(sessionId);
    if (last === undefined || last !== st.lastActivityAt || now - last < this.stallThresholdMs) {
      this.stalls.delete(sessionId);
      return undefined;
    }
    return st.stalledSince;
  }

  /** Latest live status note reported by the session's agent (via `report_status` / `ax agent report`). */
  statusNote(sessionId: string): string | undefined {
    const n = this.statusNotes.get(sessionId);
    if (!n) return undefined;
    const prefix = [n.phase, n.progress !== undefined ? `${n.progress}%` : ''].filter(Boolean).join(' · ');
    return prefix ? `[${prefix}] ${n.message}` : n.message;
  }

  /** Rotates CLI shell tokens when idle pooled processes are closed (e.g. approval mode changed). */
  rotateCliTokens(sessionId: string): void {
    this.broker.rotateCli(sessionId);
  }

  /** Clears live status note & transient session state when a session is deleted or finishes a turn. */
  clearStatusNote(sessionId: string): void {
    this.statusNotes.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    this.broker.revoke(sessionId);
    this.statusNotes.delete(sessionId);
    this.wakes.delete(sessionId);
    if (this.queued.delete(sessionId)) void this.savePending();
    // Disable detached late-persistence before expiring so deleting a session never re-creates its file asynchronously.
    for (const w of [...this.waiting.values()]) {
      if (w.sessionId !== sessionId) continue;
      w.detached = false;
      w.settle('expired');
    }
    for (const w of [...this.openAsks.values()]) {
      if (w.sessionId !== sessionId) continue;
      if (w.timer) clearTimeout(w.timer);
      const wait = w.wait;
      w.wait = undefined;
      wait?.resolve({ state: 'open' });
      w.settled = true;
      this.openAsks.delete(w.ask.id);
    }
  }

  /** Records a live status update from the agent without ending its turn. */
  async reportStatus(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const message = str(args.message).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!message) throw new Error('"message" is required.');
    const phase = str(args.phase).replace(/\s+/g, ' ').trim().slice(0, 40) || undefined;
    const rawPct = typeof args.progress === 'number' && Number.isFinite(args.progress) ? Math.max(0, Math.min(100, Math.round(args.progress))) : undefined;
    const at = new Date().toISOString();
    this.statusNotes.set(sessionId, { message, ...(phase ? { phase } : {}), ...(rawPct !== undefined ? { progress: rawPct } : {}), at });
    this.runner.bus.emit(sessionId, {
      type: 'status_note',
      data: { sessionId, message, ...(phase ? { phase } : {}), ...(rawPct !== undefined ? { progress: rawPct } : {}), at },
    });
    this.runner.changed(sessionId);
    return `Status reported: ${this.statusNote(sessionId)}`;
  }

  /** Opens a page in the owner's app browser-live screen and returns immediately (never blocks waiting). */
  async browserShow(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const loaded = await this.runner.load(sessionId);
    if (loaded?.overlay?.confined) {
      throw new Error('봇 세션은 앱 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행해 주세요.');
    }
    const rawUrl = str(args.url).trim();
    if (!rawUrl || rawUrl.length > 2000 || /[\x00-\x1f\x7f]/.test(rawUrl)) {
      throw new Error('유효한 http(s) URL을 입력해 주세요.');
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('유효한 http(s) URL을 입력해 주세요.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('유효한 http(s) URL을 입력해 주세요.');
    }
    if (parsed.username || parsed.password) {
      throw new Error('URL에 사용자 이름이나 비밀번호를 넣지 마세요.');
    }
    const rawReason = str(args.reason).trim();
    if (!(DEV_BROWSER_SHOW_REASONS as readonly string[]).includes(rawReason)) {
      throw new Error('reason은 login, captcha, payment, check, other 중 하나여야 해요.');
    }
    const reason = rawReason as DevBrowserShowReason;
    const note = str(args.note).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
    if (!this.runner.deps.browserShow) {
      throw new Error('앱의 브라우저 화면(browser-live) 기능이 꺼져 있어요. aside CLI로 직접 진행해 주세요.');
    }
    const res = await this.runner.deps.browserShow(sessionId, {
      url: parsed.toString(),
      reason,
      ...(note ? { note } : {}),
    });
    if (!res.ok) throw new Error(res.message);
    return res.message;
  }

  private async resolveScreenshotPath(sessionId: string, rawPath: string, kind: 'sim' | 'web'): Promise<string> {
    const clean = rawPath.trim();
    if (clean) {
      if (/[\x00-\x1f\x7f]/.test(clean) || clean.length > 400) {
        throw new Error('Invalid screenshot file path.');
      }
      const loaded = await this.runner.load(sessionId);
      const workspace = loaded?.overlay?.repoPath || loaded?.summary.repoPath || '';
      if (!workspace) throw new Error('Workspace path is unavailable for custom screenshotPath.');
      const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workspace, clean);
      if (
        !insideWorkspace(resolved, {
          cwd: workspace,
          ...(this.runner.deps.userHome ? { home: this.runner.deps.userHome } : {}),
          strictCwd: true,
        })
        || isSecretPath(resolved)
      ) {
        throw new Error('Screenshot path must be inside the session workspace and not a secret file.');
      }
      return resolved.toLowerCase().endsWith('.png') ? resolved : `${resolved}.png`;
    }
    const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'session';
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(3).toString('hex');
    return path.join(this.runner.deps.axHome, 'dev-studio', 'screenshots', `${safeId}-${kind}-${stamp}-${rand}.png`);
  }

  private async isConfinedSession(sessionId: string): Promise<boolean> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    return loaded?.overlay?.confined === true;
  }

  /** Built-in iOS Simulator MCP tools (`sim_status`, `sim_boot`, `sim_screenshot`, `sim_open_url`, `sim_launch`). */
  async handleSimulatorTool(sessionId: string, tool: string, args: Record<string, unknown>): Promise<string | SubsessionToolResult> {
    if (await this.isConfinedSession(sessionId)) {
      throw new Error('제한된(confined) 세션에서는 iOS 시뮬레이터 도구를 사용할 수 없어요.');
    }

    if (tool === 'sim_status') {
      const res = await listSimulators();
      if (!res.available) throw new Error(res.error ?? 'macOS Xcode Simulator unavailable on this host.');
      const bootedLines = res.booted.length
        ? res.booted.map((d) => `- [Booted] ${d.name} (${d.runtime}) — ${d.udid}`)
        : ['- (none booted)'];
      const shutdownLines = res.devices
        .filter((d) => d.state !== 'Booted')
        .slice(0, 12)
        .map((d) => `- [${d.state}] ${d.name} (${d.runtime}) — ${d.udid}`);
      return [
        `Available iOS Simulators (${res.devices.length} total, ${res.booted.length} booted):`,
        'Booted:',
        ...bootedLines,
        ...(shutdownLines.length ? ['Shutdown (top 12):', ...shutdownLines] : []),
      ].join('\n');
    }

    if (tool === 'sim_boot') {
      const udid = str(args.udid).trim() || undefined;
      const openApp = args.openApp === true;
      const res = await bootSimulator(udid, { openApp });
      if (!res.ok) throw new Error(res.error ?? 'Failed to boot simulator.');
      const label = res.name ? `${res.name}${res.runtime ? ` (${res.runtime})` : ''}` : res.udid;
      return `${res.alreadyBooted ? 'Simulator already booted' : 'Booted simulator'}: ${label} (UDID: ${res.udid})${res.openedApp ? ' [Simulator.app opened]' : ''}`;
    }

    if (tool === 'sim_screenshot') {
      const udid = str(args.udid).trim() || undefined;
      const savePath = await this.resolveScreenshotPath(sessionId, str(args.path), 'sim');
      const res = await captureSimulatorScreenshot(udid, { savePath });
      if (!res.ok) throw new Error(res.error ?? 'Failed to capture simulator screenshot.');
      const dims = res.width && res.height ? ` (${res.width}x${res.height})` : '';
      const text = `Captured iOS Simulator screenshot${dims} for ${res.udid}: ${res.path}`;
      if (res.base64 && res.base64.length <= 6 * 1024 * 1024) {
        return { text, images: [{ data: res.base64, mimeType: res.mimeType ?? 'image/png' }] };
      }
      return text;
    }

    if (tool === 'sim_open_url') {
      const url = str(args.url).trim();
      if (!url) throw new Error('"url" is required.');
      const udid = str(args.udid).trim() || undefined;
      const res = await openSimulatorUrl(url, udid);
      if (!res.ok) throw new Error(res.error ?? 'Failed to open URL in simulator.');
      return res.message ?? `Opened ${res.url} in simulator (${res.udid}).`;
    }

    if (tool === 'sim_launch') {
      const bundleId = str(args.bundleId).trim();
      if (!bundleId) throw new Error('"bundleId" is required.');
      const udid = str(args.udid).trim() || undefined;
      const res = await launchSimulatorApp(bundleId, udid);
      if (!res.ok) throw new Error(res.error ?? 'Failed to launch app in simulator.');
      return res.message ?? `Launched ${res.bundleId} in simulator (${res.udid}).`;
    }

    throw new Error(`Unknown simulator tool: ${tool}`);
  }

  /** Built-in autonomous Chromium / `aside` browser QA MCP tool (`browser_qa`). */
  async browserQa(sessionId: string, args: Record<string, unknown>): Promise<string | SubsessionToolResult> {
    const confined = await this.isConfinedSession(sessionId);
    const url = str(args.url).trim();
    if (!url) throw new Error('"url" is required.');
    const waitMs = typeof args.waitMs === 'number' && Number.isFinite(args.waitMs) ? args.waitMs : undefined;
    const checkSelector = str(args.checkSelector).trim() || undefined;
    const rawEngine = str(args.engine).trim();
    if (confined && rawEngine === 'aside') {
      throw new Error('제한된(confined) 세션에서는 aside 브라우저를 사용할 수 없어요.');
    }
    const engine = rawEngine === 'aside' || rawEngine === 'chromium' || rawEngine === 'auto'
      ? (confined && rawEngine === 'auto' ? 'chromium' : rawEngine)
      : (confined ? 'chromium' : 'auto');
    const screenshotPath = await this.resolveScreenshotPath(sessionId, str(args.screenshotPath), 'web');

    const res = await runBrowserQa(
      {
        url,
        screenshotPath,
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(checkSelector ? { checkSelector } : {}),
        engine,
      },
      { userHome: this.runner.deps.userHome, allowAside: !confined },
    );
    if (!res.ok) throw new Error(res.error ?? res.summary ?? 'Browser QA failed.');
    const parts = [
      `Browser QA passed (${res.engine}): ${res.url}`,
      ...(res.title ? [`Title: ${res.title}`] : []),
      ...(res.domLength !== undefined ? [`DOM size: ${res.domLength} chars`] : []),
      ...(res.selector ? [`Selector "${res.selector}": ${res.selectorMatched === false ? 'NOT FOUND' : 'matched'}`] : []),
      ...(res.screenshotPath ? [`Screenshot saved: ${res.screenshotPath}${res.width && res.height ? ` (${res.width}x${res.height})` : ''}`] : []),
      ...(res.summary ? [`Summary: ${res.summary}`] : []),
    ];
    const text = parts.join('\n');
    if (res.screenshotBase64 && res.screenshotBase64.length <= 6 * 1024 * 1024) {
      return { text, images: [{ data: res.screenshotBase64, mimeType: res.mimeType ?? 'image/png' }] };
    }
    return text;
  }

  /** Built-in Nano Banana 3 image & logo generation MCP tool (`generate_image`). */
  async generateImageTool(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    if (loaded?.overlay?.confined) {
      throw new Error('제한된(confined) 세션에서는 이미지 생성 도구를 사용할 수 없어요.');
    }
    const prompt = str(args.prompt).trim();
    if (!prompt) throw new Error('"prompt" is required.');
    const aspectRatio = str(args.aspectRatio).trim() || undefined;
    const outputPath = str(args.outputPath).trim() || undefined;
    const model = str(args.model).trim() || undefined;
    const referenceImagePaths = Array.isArray(args.referenceImagePaths)
      ? args.referenceImagePaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;

    if (outputPath && !VALID_IMAGE_EXTENSIONS.has(path.extname(outputPath).toLowerCase())) {
      throw new Error('출력 파일은 이미지 확장자(.png, .jpg, .jpeg, .webp)만 허용돼요.');
    }
    if (referenceImagePaths?.some((p) => !VALID_IMAGE_EXTENSIONS.has(path.extname(p.trim()).toLowerCase()))) {
      throw new Error('참조 이미지는 .png, .jpg, .jpeg, .webp 확장자만 허용돼요.');
    }

    const workspaceRoot = loaded?.summary.repoPath || undefined;
    const outputDir = path.join(this.runner.deps.axHome, 'dev-studio', 'generated');
    // Strictly confine to `generated/` output directory and the session workspace root (never `<axHome>/dev-studio`).
    const allowedRoots = [
      outputDir,
      ...(workspaceRoot ? [workspaceRoot] : []),
    ];

    const cfg = await this.runner.deps.resolveImageConfig?.().catch(() => ({} as { apiKey?: string; model?: string })) ?? {};
    const res = await generateNanoBananaImage(
      {
        prompt,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...(referenceImagePaths?.length ? { referenceImagePaths } : {}),
        ...(model ? { model } : {}),
      },
      {
        apiKey: cfg.apiKey,
        defaultModel: cfg.model,
        outputDir,
        allowedRoots,
        workspaceRoot,
      },
    );
    if (!res.ok) throw new Error(res.error ?? 'Nano Banana 3 이미지 생성에 실패했어요.');
    return [
      `Generated image with Nano Banana 3 (${res.model ?? 'gemini-nano-banana-3'}):`,
      `Path: ${res.path}`,
      `MIME: ${res.mimeType ?? 'image/png'} (${res.bytes ?? 0} bytes)`,
      ...(res.caption ? [`Caption: ${res.caption}`] : []),
      `Include this Markdown in your response so Latte renders the image inline:\n${res.markdown}`,
    ].join('\n');
  }

  /** `cleanup_children` MCP tool: archive this coordinator's finished children via the hub's shared rules. */
  async cleanupChildren(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const dryRun = args.dryRun === true;
    let olderThanMinutes: number | undefined;
    if (args.olderThanMinutes !== undefined && args.olderThanMinutes !== null) {
      const raw = typeof args.olderThanMinutes === 'number' ? args.olderThanMinutes : Number(args.olderThanMinutes);
      if (!Number.isFinite(raw) || raw < 0) {
        throw new Error('olderThanMinutes는 0 이상의 숫자여야 해요.');
      }
      olderThanMinutes = Math.max(0, raw);
    }
    if (!this.runner.deps.cleanupChildren) {
      throw new Error('이 환경에서는 하위 세션 정리(cleanup_children)를 사용할 수 없어요.');
    }
    return this.runner.deps.cleanupChildren(sessionId, {
      dryRun,
      ...(olderThanMinutes !== undefined ? { olderThanMinutes } : {}),
    });
  }

  /** Resolves `owner/name` from a session's stored remote URL or its local git `origin` remote. */
  private async inferSessionGithubRepo(sessionId: string): Promise<{ repo?: string; repoPath?: string; repoRemote?: string; model?: string }> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    const repoPath = loaded?.summary.repoPath;
    const repoRemote = loaded?.summary.repoRemote;
    const model = this.runner.liveTurn(sessionId)?.model ?? loaded?.overlay?.model ?? loaded?.summary.model;
    let repo = parseGithubRepoSlug(repoRemote);
    if (!repo && repoPath) {
      const origin = (await gitCmd(repoPath, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
      repo = parseGithubRepoSlug(origin);
    }
    return {
      ...(repo ? { repo } : {}),
      ...(repoPath ? { repoPath } : {}),
      ...(repoRemote ? { repoRemote } : {}),
      ...(model ? { model } : {}),
    };
  }

  /** `wait_for_ci` MCP tool: registers a PR CI completion wait on the hub and returns immediately. */
  async waitForCi(sessionId: string, args: Record<string, unknown>, opts: { source?: 'tool' | 'auto'; model?: string } = {}): Promise<string> {
    if (!this.runner.deps.waitForCi) {
      throw new Error('이 환경에서는 CI 완료 대기(wait_for_ci)를 사용할 수 없어요.');
    }
    const parsed = parsePrInput(args.pr, args.repo);
    const note = str(args.note).replace(/\s+/g, ' ').trim().slice(0, 300) || undefined;
    const info = await this.inferSessionGithubRepo(sessionId);
    const repo = parsed.repo ?? info.repo;
    if (!repo) {
      throw new Error('GitHub 저장소(owner/name)를 알 수 없어요. repo 인자나 전체 PR URL을 함께 넘겨 주세요.');
    }
    const res = await this.runner.deps.waitForCi(sessionId, {
      pr: parsed.prUrl ?? parsed.prNumber,
      repo,
      ...(note ? { note } : {}),
      source: opts.source ?? 'tool',
      ...(info.repoPath ? { repoPath: info.repoPath } : {}),
      ...(info.repoRemote ? { repoRemote: info.repoRemote } : {}),
      ...((opts.model ?? info.model) ? { model: opts.model ?? info.model } : {}),
    });
    if (!res.ok) throw new Error(res.message || 'CI 완료 대기를 등록하지 못했어요.');
    return res.message;
  }

  /**
   * Fallback auto-detection at coordinator turn end: if the final assistant text indicates waiting for PR CI/checks,
   * register the same wait on the hub so the session is woken when CI finishes even if it forgot `wait_for_ci`.
   */
  async detectAndRegisterCiWaits(
    sessionId: string,
    finalText: string,
    opts: { model?: string; fallbackText?: string } = {},
  ): Promise<number> {
    if (!this.runner.deps.waitForCi || !finalText.trim()) return 0;
    const info = await this.inferSessionGithubRepo(sessionId);
    const detected = detectCiWaitsFromText(finalText, {
      ...(info.repo ? { defaultRepo: info.repo } : {}),
      ...(opts.fallbackText ? { fallbackText: opts.fallbackText } : {}),
    });
    if (!detected.length) return 0;
    let registered = 0;
    for (const item of detected) {
      const repo = item.repo ?? info.repo;
      if (!repo) continue;
      try {
        const res = await this.runner.deps.waitForCi(sessionId, {
          pr: item.prUrl ?? item.prNumber,
          repo,
          ...(item.note ? { note: item.note } : {}),
          source: 'auto',
          ...(info.repoPath ? { repoPath: info.repoPath } : {}),
          ...(info.repoRemote ? { repoRemote: info.repoRemote } : {}),
          ...((opts.model ?? info.model) ? { model: opts.model ?? info.model } : {}),
        });
        if (res.ok) registered += 1;
      } catch (e) {
        console.error(`[dev-studio] auto ci-wake register failed for ${sessionId} (${repo}#${item.prNumber}): ${(e as Error)?.message ?? e}`);
      }
    }
    return registered;
  }

  /**
   * Asks the owner a direction/requirement question (interactive card in app + Needs You).
   * Non-blocking by default (`wait: false`): returns the ask id immediately and the answer arrives later as a new owner
   * message (queued when the session is busy, waking it when idle). `wait: true` keeps the short blocking compatibility.
   */

  async askOwner(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const turn = this.runner.liveTurn(sessionId);
    if (!turn) throw new Error('This session is not running a turn, so it cannot ask the owner now.');
    const question = str(args.question).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!question) throw new Error('"question" is required.');
    const options = parseAskOptions(args.options);
    const rejection = approvalAskRejection(question, options);
    if (rejection) throw new Error(rejection);
    if (this.pendingAsks(sessionId).length >= MAX_PENDING) {
      return 'Not asked: the owner has not answered earlier questions yet. Wait for them first.';
    }
    const wait = args.wait === true || (typeof args.wait === 'number' && args.wait > 0);
    const blockingTimeoutMs = typeof args.wait === 'number' && Number.isFinite(args.wait) && args.wait > 0
      ? Math.min(this.runner.deps.permissionTimeoutMs ?? ANSWER_TIMEOUT_MS, Math.max(50, Math.round(args.wait)))
      : (this.runner.deps.permissionTimeoutMs ?? ANSWER_TIMEOUT_MS);
    // Async (non-blocking) asks keep a long card TTL; only blocking wait calls use the short permission timeout.
    const cardTtlMs = wait ? blockingTimeoutMs : OWNER_ASK_TTL_MS;
    const nowMs = Date.now();
    const ask: DevOwnerAsk = {
      id: `ask-${crypto.randomUUID().slice(0, 8)}`,
      question,
      ...(options ? { options } : {}),
      allowText: true,
      urgent: args.urgent === true,
      state: 'pending',
      sessionId,
      ...(turn.model ? { model: turn.model } : {}),
      at: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + cardTtlMs).toISOString(),
    };
    (turn.ownerAsks ??= []).push(ask);
    const entry: OpenAskEntry = { sessionId, ask, turnId: turn.id, turn, detached: !wait, blocking: wait, settled: false };
    entry.timer = setTimeout(() => { this.expireAsk(entry); }, cardTtlMs);
    entry.timer.unref?.();
    this.openAsks.set(ask.id, entry);
    this.emitAsk(entry, sessionId, turn.id);
    let waitPromise: Promise<string> | undefined;
    if (wait) {
      if (signal.aborted) {
        this.expireAsk(entry);
        return 'The owner did not answer in time. Proceed conservatively or ask again later.';
      }
      waitPromise = new Promise<string>((resolve) => {
        let released = false;
        const finish = (outcome: AskWaitOutcome) => {
          if (released) return;
          released = true;
          signal.removeEventListener('abort', onAbort);
          resolve(outcome.state === 'answered'
            ? `Owner answered: ${outcome.answer ?? ''}`
            : outcome.state === 'open'
              ? 'The owner has not answered yet. The card stays open; their reply will arrive in this conversation when they answer.'
              : 'The owner did not answer in time. Proceed conservatively or ask again later.');
        };
        const onAbort = () => {
          if (entry.settled || entry.detached) return;
          entry.detached = true;
          const waitObj = entry.wait;
          entry.wait = undefined;
          waitObj?.resolve({ state: 'open' });
        };
        entry.wait = { resolve: finish };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    const stored = await loadStudioSession(this.runner.deps.axHome, sessionId).catch(() => null);
    if (stored?.title) ask.askerTitle = stored.title;
    const coordinator = await this.resolveCoordinator(sessionId, stored).catch(() => undefined);
    if (coordinator) {
      ask.parentSessionId = coordinator.id;
      if (coordinator.title) ask.parentTitle = coordinator.title;
    }
    if (coordinator) this.emitAsk(entry, coordinator.id, turn.id);
    try {
      await this.runner.saveOwnerAsk(sessionId, turn.id, ask);
    } catch (e) {
      console.error(`[dev-studio] owner ask save: ${(e as Error)?.message ?? e}`);
    }
    if (coordinator) await this.notifyCoordinator(entry, coordinator.id).catch((e) => {
      console.error(`[dev-studio] owner ask coordinator note: ${(e as Error)?.message ?? e}`);
    });
    if (waitPromise) return await waitPromise;
    return `Question sent to owner (ask id: ${ask.id}). Continue your work; the owner's answer will arrive later as a new message.`;
  }

  /** Records the owner's reply to an open `ask_owner` card. Returns null if no longer open. */
  answerAsk(sessionId: string, askId: string, input: string | { choice?: unknown; text?: unknown; answer?: unknown }): DevOwnerAsk | null {
    const settled = this.answerAskNow(sessionId, askId, input);
    if (!settled) return null;
    this.runner.track(settled.done);
    return settled.ask;
  }

  /** Async variant for API actions: waits until persistence and delivery are scheduled/saved. */
  async answerAskAsync(sessionId: string | undefined, askId: string, input: string | { choice?: unknown; text?: unknown; answer?: unknown }): Promise<DevOwnerAsk | null> {
    await this.ready();
    const settled = this.answerAskNow(sessionId ?? '', askId, input);
    if (!settled) return null;
    await settled.done;
    return settled.ask;
  }

  private answerAskNow(
    sessionId: string,
    askId: string,
    input: string | { choice?: unknown; text?: unknown; answer?: unknown },
  ): { ask: DevOwnerAsk; done: Promise<void> } | null {
    const entry = this.openAsks.get(askId);
    if (!entry || entry.settled) return null;
    if (sessionId && entry.sessionId !== sessionId && entry.ask.parentSessionId !== sessionId) return null;
    const normalized = normalizeAskAnswer(entry.ask, input);
    if (!normalized) return null;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    this.openAsks.delete(askId);
    this.ownerWrote(entry.sessionId);
    const waitObj = entry.wait;
    entry.wait = undefined;
    const direct = Boolean(waitObj && !entry.detached);
    const ask = entry.ask;
    ask.state = 'answered';
    ask.answer = normalized.answer;
    if (normalized.choice) ask.choice = normalized.choice;
    ask.answeredAt = new Date().toISOString();
    waitObj?.resolve({ state: 'answered', answer: normalized.answer });
    this.emitAsk(entry, entry.sessionId, entry.turnId);
    if (ask.parentSessionId) this.emitAsk(entry, ask.parentSessionId, entry.turnId);
    const done = this.finishAnsweredAsk(entry, ask, direct);
    return { ask: { ...ask }, done };
  }

  private async finishAnsweredAsk(entry: OpenAskEntry, ask: DevOwnerAsk, direct: boolean): Promise<void> {
    try {
      await this.runner.saveOwnerAsk(entry.sessionId, entry.turnId ?? '', ask);
    } catch (e) {
      console.error(`[dev-studio] owner ask answer save: ${(e as Error)?.message ?? e}`);
    }
    if (!direct) {
      try {
        const text = `오너 답변 (질문: "${ask.question}"): ${ask.answer ?? ''}\n이 답변을 반영해 계속 진행해 주세요.`;
        await this.runner.enqueue(entry.sessionId, {
          text,
          ...(ask.model ? { targets: [ask.model] } : {}),
        });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code !== 'not_found') console.error(`[dev-studio] owner ask answer delivery: ${(e as Error)?.message ?? e}`);
      }
    }
    if (ask.parentSessionId) {
      try {
        const title = ask.askerTitle || entry.sessionId;
        await this.runner.message({
          toSessionId: ask.parentSessionId,
          text: `하위 세션 "${title}"의 질문에 대한 오너 답변: ${ask.answer ?? ''}`,
          from: { sessionId: entry.sessionId, title, host: this.runner.hostId },
        });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code !== 'not_found') console.error(`[dev-studio] owner ask answer coordinator note: ${(e as Error)?.message ?? e}`);
      }
    }
  }

  private expireAsk(entry: OpenAskEntry): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    this.openAsks.delete(entry.ask.id);
    const ask = entry.ask;
    ask.state = 'expired';
    const waitObj = entry.wait;
    entry.wait = undefined;
    waitObj?.resolve({ state: 'expired' });
    this.emitAsk(entry, entry.sessionId, entry.turnId);
    if (ask.parentSessionId) this.emitAsk(entry, ask.parentSessionId, entry.turnId);
    const done = (async () => {
      try {
        await this.runner.saveOwnerAsk(entry.sessionId, entry.turnId ?? '', ask);
      } catch (e) {
        console.error(`[dev-studio] owner ask expire save: ${(e as Error)?.message ?? e}`);
      }
    })();
    this.runner.track(done);
  }

  /** Whether an `ask_owner` card is still open in memory. */
  isAskOpen(askId: string): boolean {
    return this.openAsks.has(askId);
  }

  /** Restores pending owner asks from session overlays after a restart (expires those whose deadline passed). */
  private hydrate(): Promise<void> {
    if (this.runner.deps.readOnly) return Promise.resolve();
    const dir = studioSessionsDir(this.runner.deps.axHome);
    let files: string[] = [];
    try { files = fsSync.readdirSync(dir); } catch { return Promise.resolve(); }
    const now = Date.now();
    const expired: { sessionId: string; turnId: string; ask: DevOwnerAsk }[] = [];
    // Read synchronously so `pendingAsks`/`summaryAsks` are already restored when the runner is constructed.
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      let s: import('./types.js').StoredStudioSession;
      try {
        s = JSON.parse(fsSync.readFileSync(path.join(dir, name), 'utf8')) as typeof s;
      } catch { continue; }
      if (!s || typeof s.id !== 'string' || !Array.isArray(s.turns)) continue;
      const byId = new Map<string, { ask: DevOwnerAsk; turnId?: string }>();
      for (const t of s.turns) for (const a of t.ownerAsks ?? []) byId.set(a.id, { ask: a, turnId: t.id });
      for (const a of s.ownerAsks ?? []) byId.set(a.id, { ...(byId.get(a.id) ?? {}), ask: a });
      for (const { ask, turnId } of byId.values()) {
        if (ask.state !== 'pending' || this.openAsks.has(ask.id)) continue;
        const expiresMs = ask.expiresAt ? Date.parse(ask.expiresAt) : Date.parse(ask.at) + OWNER_ASK_TTL_MS;
        const normalized: DevOwnerAsk = {
          ...ask,
          allowText: ask.allowText !== false,
          sessionId: ask.sessionId || s.id,
          ...(ask.askerTitle || !s.title ? {} : { askerTitle: s.title }),
        };
        if (Number.isFinite(expiresMs) && expiresMs <= now) {
          normalized.state = 'expired';
          expired.push({ sessionId: s.id, turnId: turnId ?? '', ask: normalized });
          continue;
        }
        const remaining = Number.isFinite(expiresMs) ? Math.max(50, expiresMs - now) : OWNER_ASK_TTL_MS;
        const entry: OpenAskEntry = { sessionId: s.id, ask: normalized, ...(turnId ? { turnId } : {}), detached: true, blocking: false, settled: false };
        entry.timer = setTimeout(() => { this.expireAsk(entry); }, remaining);
        entry.timer.unref?.();
        this.openAsks.set(normalized.id, entry);
      }
    }
    if (!expired.length) return Promise.resolve();
    return Promise.all(expired.map(({ sessionId, turnId, ask }) =>
      this.runner.saveOwnerAsk(sessionId, turnId, ask, { silent: true }).catch(() => undefined))).then(() => undefined);
  }

  /** Resolves the coordinator/main session a child's ask is also shown under (project main, else topmost parent). */
  private async resolveCoordinator(sessionId: string, childSession?: Awaited<ReturnType<typeof loadStudioSession>>): Promise<{ id: string; title?: string } | undefined> {
    const child = childSession === undefined ? await loadStudioSession(this.runner.deps.axHome, sessionId) : childSession;
    if (!child?.parentId) return undefined;
    const stripHost = (id: string): string => {
      const prefix = `${this.runner.hostId}/`;
      return id.startsWith(prefix) ? id.slice(prefix.length) : id;
    };
    if (child.projectId) {
      const project = await this.runner.projectStore.get(child.projectId).catch(() => undefined);
      const main = project?.mainSessionId?.trim();
      if (main) {
        const local = stripHost(main);
        if (!local.includes('/') && local !== sessionId) {
          const loaded = await loadStudioSession(this.runner.deps.axHome, local).catch(() => null);
          if (loaded) return { id: local, title: loaded.title };
        }
      }
    }
    const seen = new Set<string>([sessionId]);
    let cur = child;
    while (cur.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      const parent = await loadStudioSession(this.runner.deps.axHome, cur.parentId).catch(() => null);
      if (!parent) return { id: cur.parentId };
      if (!parent.parentId) return { id: parent.id, ...(parent.title ? { title: parent.title } : {}) };
      cur = parent;
    }
    return undefined;
  }

  private async notifyCoordinator(entry: OpenAskEntry, coordinatorId: string): Promise<void> {
    const ask = entry.ask;
    const title = ask.askerTitle || entry.sessionId;
    await this.runner.message({
      toSessionId: coordinatorId,
      text: `하위 세션 "${title}"이(가) 오너에게 질문했어요: ${ask.question}`,
      from: { sessionId: entry.sessionId, title, host: this.runner.hostId },
    });
  }

  private emitAsk(entry: OpenAskEntry, targetSessionId: string, turnId?: string): void {
    this.runner.bus.emit(targetSessionId, {
      type: 'owner_ask',
      data: { sessionId: targetSessionId, turnId: turnId ?? entry.ask.id, ask: { ...entry.ask } },
    });
    this.runner.changed(targetSessionId);
  }

  /** Routes a follow-up brief to an existing child session (send if idle, queue if busy). */
  private async routeToExistingChild(
    existing: StoredStudioSession,
    brief: string,
    opts: { model?: string } = {},
  ): Promise<{ queued: boolean; queueItemId?: string }> {
    const sendFollowUp = async () => {
      await this.runner.send(
        { sessionId: existing.id, prompt: brief, ...(opts.model ? { model: opts.model } : {}) },
        { fromAgent: true },
      );
    };
    const queueFollowUp = async () => {
      const { item } = await this.runner.enqueue(existing.id, {
        text: brief,
        ...(opts.model ? { model: opts.model } : {}),
        fromAgent: true,
      });
      return { queued: true, queueItemId: item.id };
    };
    if (this.runner.isRunning(existing.id)) return queueFollowUp();
    try {
      await sendFollowUp();
      return { queued: false };
    } catch (e) {
      if ((e as { code?: string })?.code === 'busy') return queueFollowUp();
      throw e;
    }
  }

  /** The tool call: reuses a matching non-archived child when present, otherwise puts a card on the parent's live turn. */
  async propose(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const turn = this.runner.liveTurn(sessionId);
    if (!turn) throw new Error('This session is not running a turn, so it cannot propose a sub-session now.');
    const title = str(args.title).replace(/\s+/g, ' ').trim().slice(0, 72);
    const brief = str(args.brief).trim().slice(0, 8000);
    if (!title || !brief) throw new Error('Both "title" and "brief" are required.');
    const feature = normalizeFeatureKey(args.feature);
    const role = inferWorkerRole({ role: args.role, title });
    const branch = str(args.branch).trim() || undefined;
    const explicitModel = str(args.ai).trim() ? childModel(args.ai, turn.model ?? '') : undefined;

    if (await this.depth(sessionId) >= MAX_DEPTH) {
      return `Not proposed: this session is already ${MAX_DEPTH} levels deep. Do the work here instead.`;
    }
    const parent = await this.runner.load(sessionId);
    // the turn may have ended or been stopped while depth()/load() were reading session files
    if (signal.aborted || this.runner.liveTurn(sessionId) !== turn || this.runner.runSignal(sessionId)?.aborted) {
      throw new Error('This session is not running a turn, so it cannot propose a sub-session now.');
    }

    // Check for an existing non-archived child owned by the same coordinator (and project) with matching feature or repo+branch.
    const existing = await this.runner.findReusableChild({
      coordinatorSessionId: sessionId,
      projectId: parent?.overlay?.projectId ?? parent?.summary.projectId,
      ...(feature ? { feature } : {}),
      role,
      ...(parent?.summary.repoPath ? { repoPath: parent.summary.repoPath } : {}),
      ...(branch ? { branch } : {}),
    });
    if (existing) {
      if (signal.aborted || this.runner.liveTurn(sessionId) !== turn || this.runner.runSignal(sessionId)?.aborted) {
        throw new Error('This session is not running a turn, so it cannot propose a sub-session now.');
      }
      const routed = await this.routeToExistingChild(existing, brief, { ...(explicitModel ? { model: explicitModel } : {}) });
      const meta = [
        `id ${existing.id}`,
        existing.branch ? `branch ${existing.branch}` : '',
        existing.feature ? `feature ${existing.feature}` : '',
      ].filter(Boolean).join(', ');
      if (routed.queued) {
        return `Reused existing sub-session "${existing.title}" (${meta}). It is currently busy, so your brief was queued (${routed.queueItemId}) to run next. Do not create a duplicate session.`;
      }
      return `Reused existing sub-session "${existing.title}" (${meta}) and routed your brief as a follow-up message. Each time it finishes a turn, a short report arrives here. Do not create a duplicate session.`;
    }

    if (this.pending(sessionId).length >= MAX_PENDING) {
      return 'Not proposed: the owner has not answered the earlier proposals yet. Wait for them first.';
    }
    const proposal: DevSubsessionProposal = {
      id: `sp-${crypto.randomUUID().slice(0, 8)}`, title, brief, model: childModel(args.ai, turn.model ?? ''),
      worktree: args.worktree !== false,
      ...(feature ? { feature } : {}),
      ...(role === 'review' ? { role } : {}),
      ...(branch ? { branch } : {}),
      state: 'pending', at: new Date().toISOString(),
    };
    (turn.proposals ??= []).push(proposal);
    const outcome = await new Promise<{ state: 'created' | 'declined' | 'expired' | 'open'; childId?: string }>((resolve) => {
      let done = false;
      let released = false;
      const release = (state: 'created' | 'declined' | 'expired' | 'open', childId?: string) => {
        if (released) return;
        released = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ state, ...(childId ? { childId } : {}) });
      };
      const settle = (state: 'created' | 'declined' | 'expired', childId?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const w = this.waiting.get(proposal.id);
        this.waiting.delete(proposal.id);
        proposal.state = state;
        if (childId) proposal.childId = childId;
        this.emit(sessionId, turn, proposal);
        if (w?.detached) void this.settledLate(sessionId, turn, proposal);
        release(state, childId);
      };
      // the deadline passed (or the owner stopped the turn): nobody can act on the card any more. A "create" already
      // under way finishes first and then decides (see answer).
      const expire = () => {
        const w = this.waiting.get(proposal.id);
        if (w?.answering) w.late = true;
        else settle('expired');
      };
      // the agent stopped waiting (Codex gives up after about a minute, a cancelled call, an error): the card stays
      const detach = () => {
        const w = this.waiting.get(proposal.id);
        if (!w || done) return;
        w.detached = true;
        release('open');
      };
      const onAbort = detach;
      const timer = setTimeout(expire, this.runner.deps.permissionTimeoutMs ?? ANSWER_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(proposal.id, { sessionId, proposal, turn, answering: false, late: false, detached: false, settle, expire, detach });
      if (signal.aborted) { settle('expired'); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit(sessionId, turn, proposal);
    });
    if (outcome.state === 'created') {
      return `The owner approved. Sub-session "${proposal.title}" started (id ${outcome.childId}, ${resolveDevModel(proposal.model).label}). `
        + 'Each time it finishes a turn, a short report arrives here. Do not do the same work yourself.';
    }
    if (outcome.state === 'declined') return 'The owner declined this sub-session. Do the work here, or ask the owner how to proceed.';
    if (outcome.state === 'open') {
      return 'The owner has not answered yet. The card stays open; if the owner answers, you will be told in a new message here.';
    }
    return 'The owner did not answer, so no sub-session was started. Carry on here.';
  }

  /**
   * The owner's answer. `create` may change the title and the AI; the child is started before the card closes, so a
   * failure (repo not allowed…) leaves the card open, unless its time ran out meanwhile. A child that did start is
   * always reported as created, even if the deadline passed while it was starting. Null when the proposal is no
   * longer waiting.
   */
  async answer(sessionId: string, proposalId: string, input: { decision: 'create' | 'decline'; title?: string; model?: string }): Promise<DevSubsessionProposal | null> {
    const w = this.waiting.get(proposalId);
    if (!w || w.sessionId !== sessionId || w.answering) return null;
    // the owner acted here: reports and answers may wake the session again
    this.ownerWrote(sessionId);
    if (input.decision === 'decline') {
      w.settle('declined');
      return { ...w.proposal };
    }
    w.answering = true;
    const creating = (async () => {
      try {
        const title = input.title?.replace(/\s+/g, ' ').trim().slice(0, 72);
        if (title) w.proposal.title = title;
        if (input.model) w.proposal.model = resolveDevModel(input.model).id;
        const parent = await this.runner.load(sessionId);
        const role = w.proposal.role ?? inferWorkerRole({ title: w.proposal.title });
        const existing = await this.runner.findReusableChild({
          coordinatorSessionId: sessionId,
          projectId: parent?.overlay?.projectId ?? parent?.summary.projectId,
          ...(w.proposal.feature ? { feature: w.proposal.feature } : {}),
          role,
          ...(parent?.summary.repoPath ? { repoPath: parent.summary.repoPath } : {}),
          ...(w.proposal.branch ? { branch: w.proposal.branch } : {}),
        });
        if (existing) {
          await this.routeToExistingChild(existing, w.proposal.brief, { ...(input.model ? { model: w.proposal.model } : {}) });
          w.settle('created', existing.id);
          return { ...w.proposal };
        }
        const child = await this.runner.fork({
          parentId: sessionId, prompt: w.proposal.brief, title: w.proposal.title, model: w.proposal.model,
          worktree: w.proposal.worktree, withContext: false, fromAgent: true,
          ...(w.turn.model ? { reportTo: w.turn.model } : {}),
          ...(w.proposal.feature ? { feature: w.proposal.feature } : {}),
          ...(w.proposal.role ? { workerRole: w.proposal.role } : {}),
          ...(w.proposal.branch ? { branch: w.proposal.branch } : {}),
        });
        w.settle('created', child.id);
        return { ...w.proposal };
      } finally {
        w.answering = false;
        w.creating = undefined;
        if (w.late) w.settle('expired');
      }
    })();
    w.creating = creating;
    return creating;
  }

  /**
   * The agent's turn ended. Stopped by the owner (`closeCards`): its open cards close with it; resolves once a child
   * the owner already approved has started (or failed to), so the turn is saved with each card's final state. A start
   * that hangs is not waited for past CREATE_WAIT_MS: the card is saved as expired (the child, if it appears later,
   * still lists under this parent by its parentId). Any other end (the agent finished without waiting, an error): the
   * cards stay open until their deadline and a later answer wakes the AI that proposed.
   */
  async endTurn(turn: DevTurn, o: { closeCards: boolean; waitMs?: number; sessionId?: string }): Promise<void> {
    if (o.sessionId) this.statusNotes.delete(o.sessionId);
    const open = [...this.waiting.values()].filter((w) => w.turn === turn);
    const openAsks = [...this.openAsks.values()].filter((w) => w.turn === turn);
    if (!o.closeCards) {
      for (const w of open) w.detach();
      for (const w of openAsks) {
        if (!w.settled && w.wait) {
          w.detached = true;
          const waitObj = w.wait;
          w.wait = undefined;
          waitObj.resolve({ state: 'open' });
        }
      }
      return;
    }
    for (const w of open) w.expire();
    // Owner stopped the turn: close only blocking (`wait`) asks; async cards stay open for a late answer.
    for (const w of openAsks) if (w.blocking) this.expireAsk(w);
    const starting = open.flatMap((w) => (w.creating ? [w.creating.catch(() => undefined)] : []));
    if (!starting.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(starting), new Promise((ok) => { timer = setTimeout(ok, o.waitMs ?? CREATE_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
    for (const w of open) w.settle('expired');
  }

  /** Whether a card is still waiting for the owner here (a card saved as pending before a restart is not). */
  isOpen(proposalId: string): boolean {
    return this.waiting.has(proposalId);
  }

  /**
   * A card answered (or run out) after its turn ended: the stored turn gets its final state, and an answer goes to the
   * AI that proposed as a new turn, through the same queue as reports.
   */
  private async settledLate(sessionId: string, turn: DevTurn, proposal: DevSubsessionProposal): Promise<void> {
    try {
      await this.runner.saveProposal(sessionId, turn.id, proposal);
      if (proposal.state === 'expired') return;
      await this.enqueueWake(sessionId, lateAnswer(proposal), { update: true, ...(turn.model ? { to: turn.model } : {}) });
    } catch (e) {
      console.error(`[dev-studio] late sub-session answer: ${(e as Error)?.message ?? e}`);
    }
  }

  /** An owner message in `sessionId`: reports may wake it again. */
  ownerWrote(sessionId: string): void {
    this.wakes.delete(sessionId);
  }

  private localParentId(parentId: string): string {
    const prefix = `${this.runner.hostId}/`;
    return parentId.startsWith(prefix) ? parentId.slice(prefix.length) : parentId;
  }

  /**
   * Records a report message in the local parent's transcript and enqueues its wake. If the parent is not on this host
   * (devnode child, hub parent), hands the whole payload to the configured cross-host callback instead of dropping it.
   */
  private async sendParentReport(payload: DevChildReportPayload): Promise<void> {
    const localId = this.localParentId(payload.parentId);
    const localParent = await this.runner.load(localId).catch(() => null);
    if (localParent) {
      try {
        await this.runner.message({
          toSessionId: localId,
          text: payload.messageText,
          from: {
            sessionId: payload.childId,
            title: payload.childTitle,
            host: payload.childHost ?? this.runner.hostId,
          },
        });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code === 'not_found') return;
        console.error(`[dev-studio] child report message: ${(e as Error)?.message ?? e}`);
      }
      await this.enqueueWake(localId, payload.wakeText, {
        id: payload.reportId,
        ...(payload.to ? { to: payload.to } : {}),
        ...(payload.update ? { update: true } : {}),
      });
      return;
    }
    if (!this.runner.deps.reportParent) {
      console.error(`[dev-studio] child report parent ${payload.parentId} not found on ${this.runner.hostId} and no hub relay is configured`);
      return;
    }
    try {
      const delivered = await this.runner.deps.reportParent(payload);
      if (delivered === false) await this.queueRemoteReport(payload);
    } catch (e) {
      console.error(`[dev-studio] child report relay failed: ${(e as Error)?.message ?? e}`);
      await this.queueRemoteReport(payload);
    }
  }

  /**
   * Hub/node receiver for a child report relayed from another host: stores the Korean message and enqueues the wake
   * (deduped by reportId). Returns true when accepted, false for a duplicate.
   */
  async deliverChildReport(payload: DevChildReportPayload): Promise<boolean> {
    const parentId = this.localParentId(payload.parentId);
    if (this.delivered.has(payload.reportId) || this.reportInFlight.has(payload.reportId) || this.hasQueuedId(payload.reportId)) return false;
    this.reportInFlight.add(payload.reportId);
    try {
      const parent = await this.runner.load(parentId).catch(() => null);
      if (!parent) return false;
      if (payload.messageText.trim()) {
        try {
          await this.runner.message({
            toSessionId: parentId,
            text: payload.messageText,
            from: {
              sessionId: payload.childId === 'ci-wake' ? '' : payload.childId,
              title: payload.childTitle,
              host: payload.childHost ?? this.runner.hostId,
            },
          });
        } catch (e) {
          console.error(`[dev-studio] relayed child report message: ${(e as Error)?.message ?? e}`);
        }
      }
      this.reportInFlight.delete(payload.reportId);
      await this.enqueueWake(parentId, payload.wakeText, {
        id: payload.reportId,
        ...(payload.to ? { to: payload.to } : {}),
        ...(payload.update ? { update: true } : {}),
      });
      return true;
    } finally {
      this.reportInFlight.delete(payload.reportId);
    }
  }

  /** A child finished a turn: its report lands in the parent, and wakes the parent within the bound. */
  async report(childId: string, lastText: string, reportId?: string): Promise<void> {
    const child = await loadStudioSession(this.runner.deps.axHome, childId);
    if (!child?.parentId || !lastText.trim()) return;
    const wakeId = `report:${childId}:${reportId ?? `turn-${crypto.randomUUID().slice(0, 8)}`}`;
    if (this.isKnownReport(wakeId)) return;
    this.reportInFlight.add(wakeId);
    try {
      const summary = lastText.replace(/\s+/g, ' ').trim().slice(0, 600);
      const text = `하위 세션 "${child.title}"이 한 차례 일을 마쳤어요${child.branch ? ` (브랜치 ${child.branch})` : ''}: ${summary}`;
      // the message above is for the owner; the wake below is agent to agent, in English
      const forAgent = `Sub-session "${child.title}" (${childId}${child.branch ? `, branch ${child.branch}` : ''}) finished a turn: ${summary}`;
      await this.sendParentReport({
        parentId: child.parentId,
        childId,
        childTitle: child.title,
        ...(child.branch ? { childBranch: child.branch } : {}),
        childHost: this.runner.hostId,
        reportId: wakeId,
        messageText: text,
        wakeText: forAgent,
        ...(child.reportTo ? { to: child.reportTo } : {}),
      });
    } finally {
      this.reportInFlight.delete(wakeId);
    }
  }

  /** A child's turn ended in error: escalate to its parent so the parent never hangs waiting silently. */
  async reportFailure(childId: string, reason: string, reportId?: string): Promise<void> {
    const child = await loadStudioSession(this.runner.deps.axHome, childId);
    if (!child?.parentId) return;
    const wakeId = `failure:${childId}:${reportId ?? `turn-${crypto.randomUUID().slice(0, 8)}`}`;
    if (this.isKnownReport(wakeId)) return;
    this.reportInFlight.add(wakeId);
    try {
      const summary = reason.replace(/\s+/g, ' ').trim().slice(0, 600) || '오류로 멈췄어요.';
      const text = `⚠️ 하위 세션 "${child.title}"이 오류로 멈췄어요${child.branch ? ` (브랜치 ${child.branch})` : ''}: ${summary}`;
      const forAgent = `Escalation: sub-session "${child.title}" (${childId}${child.branch ? `, branch ${child.branch}` : ''}) stopped with an error: ${summary}`;
      await this.sendParentReport({
        parentId: child.parentId,
        childId,
        childTitle: child.title,
        ...(child.branch ? { childBranch: child.branch } : {}),
        childHost: this.runner.hostId,
        reportId: wakeId,
        messageText: text,
        wakeText: forAgent,
        ...(child.reportTo ? { to: child.reportTo } : {}),
        update: true,
      });
    } finally {
      this.reportInFlight.delete(wakeId);
    }
  }

  /**
   * One watchdog tick: notices running child turns that produced no stream event/output for the threshold and
   * delivers a Korean one-line note to the parent (waking it when idle), repeating at most every re-notify window.
   */
  async stallTick(now = Date.now()): Promise<void> {
    if (this.stallRunning) return;
    this.stallRunning = true;
    try {
      await this.flushRemoteOutbox().catch(() => undefined);
      await this.stallTickInner(now);
    } finally {
      this.stallRunning = false;
    }
  }

  private async stallTickInner(now: number): Promise<void> {
    const active = this.runner.runningSessionIds();
    const activeSet = new Set(active);
    for (const id of [...this.stalls.keys()]) if (!activeSet.has(id)) this.stalls.delete(id);
    for (const id of active) {
      // Waiting for the owner on an approval or owner-ask card is not a stall: keep it moving and start the silence
      // timer again once the owner answers.
      if (this.runner.pendingPermissions(id).length > 0 || this.hasBlockingAsk(id)) {
        this.runner.touchActivity(id);
        this.stalls.delete(id);
        continue;
      }
      const last = this.runner.liveActivityAt(id);
      if (last === undefined) continue;
      if (now - last < this.stallThresholdMs) {
        this.stalls.delete(id);
        continue;
      }
      const child = await loadStudioSession(this.runner.deps.axHome, id).catch(() => null);
      if (!child?.parentId) { this.stalls.delete(id); continue; }
      if (!this.runner.isRunning(id)) { this.stalls.delete(id); continue; }
      const lastNow = this.runner.liveActivityAt(id);
      if (lastNow === undefined || lastNow !== last || now - lastNow < this.stallThresholdMs) {
        this.stalls.delete(id);
        continue;
      }
      let state = this.stalls.get(id);
      if (!state || state.lastActivityAt !== last) {
        state = { stalledSince: new Date(last).toISOString(), lastActivityAt: last, lastNotifiedAt: 0, notices: 0 };
        this.stalls.set(id, state);
      }
      if (now - state.lastNotifiedAt < this.stallRenotifyMs) continue;
      state.lastNotifiedAt = now;
      state.notices += 1;
      const minutes = Math.max(1, Math.floor((now - last) / 60_000));
      const modelLabel = resolveDevModel(child.model).label;
      const line = `[하위 세션 응답 없음] ${child.title || id} — ${minutes}분째 출력이 없어요 (모델 ${modelLabel}). 중단·재시도·다른 모델 중 골라 지휘하세요.`;
      const wakeId = `stall:${id}:${state.stalledSince}:${state.notices}`;
      if (this.isKnownReport(wakeId)) continue;
      this.reportInFlight.add(wakeId);
      try {
        await this.sendParentReport({
          parentId: child.parentId,
          childId: id,
          childTitle: child.title || id,
          ...(child.branch ? { childBranch: child.branch } : {}),
          childHost: this.runner.hostId,
          reportId: wakeId,
          messageText: line,
          wakeText: line,
          ...(child.reportTo ? { to: child.reportTo } : {}),
          update: true,
        });
      } catch (e) {
        console.error(`[dev-studio] stall notice failed: ${(e as Error)?.message ?? e}`);
      } finally {
        this.reportInFlight.delete(wakeId);
      }
    }
  }

  /**
   * Delivers queued reports to an idle parent as one turn (called after each of its runs, too). The AIs that proposed
   * those children answer (as targets: the session's default AI, the owner's pick, stays as it is); reports of
   * children from before `reportTo` existed go to the default AI.
   */
  async wake(parentId: string): Promise<void> {
    if (this.waking.has(parentId)) return;
    const all = this.queued.get(parentId);
    if (!all?.length || this.runner.isRunning(parentId)) return;
    const n = this.wakes.get(parentId) ?? 0;
    const bypassBudget = (id: string) => id.startsWith('stall:') || id.startsWith('ci-wake:');
    // Stall notices and CI completion wakes never consume the MAX_REPORT_WAKES budget. If the budget is exhausted for
    // child reports, keep completion reports queued for the next owner-reset turn, but still deliver stalls & CI wakes.
    let reports = all;
    if (n >= MAX_REPORT_WAKES) {
      reports = all.filter((r) => bypassBudget(r.id));
      if (!reports.length) return;
    }
    const countsTowardBudget = reports.some((r) => !bypassBudget(r.id));
    this.waking.add(parentId);
    try {
      const allCiWake = reports.every((r) => r.id.startsWith('ci-wake:'));
      const prompt = allCiWake
        ? `${reports.map((r) => r.text).join('\n')}\n\nCI 대기 결과가 도착했어요. 위 결과에 따라 이어서 필요한 작업(병합·수정·배포 등)을 진행하거나 오너에게 간단히 알려 주세요.`
        : reportPrompt(reports.map((r) => r.text), reports.some((r) => r.update) ? 'update' : 'report');
      // a report without a recipient (a child from before `reportTo`) goes to the session's default AI, also when it
      // shares the wake with reports that name one
      let targets = reports.flatMap((r) => (r.to ? [r.to] : []));
      if (targets.length && targets.length < reports.length) {
        const parent = await this.runner.load(parentId);
        const fallback = parent?.overlay?.model || parent?.summary.model;
        if (fallback) targets.push(resolveDevModel(fallback).id);
      }
      targets = [...new Set(targets)];
      try {
        await this.runner.send({ sessionId: parentId, prompt, ...(targets.length ? { targets } : {}) }, { fromReport: true });
        // only now (the turn slot is held and the turn stored) take the reports out of the durable queue
        const sent = new Set(reports.map((r) => r.id));
        const rest = (this.queued.get(parentId) ?? []).filter((r) => !sent.has(r.id));
        if (rest.length) this.queued.set(parentId, rest); else this.queued.delete(parentId);
        for (const id of sent) this.delivered.add(id);
        if (countsTowardBudget) this.wakes.set(parentId, n + 1);
        await this.savePending();
        await this.saveDelivered();
      } catch (e) {
        const code = (e as { code?: string })?.code;
        // another run (e.g. a queued owner message) grabbed the slot first: keep the reports for the next idle moment
        if (code !== 'busy' && code !== 'not_found') {
          console.error(`[dev-studio] parent wake failed for ${parentId}: ${(e as Error)?.message ?? e}`);
        }
        if (code === 'not_found') {
          const sent = new Set(reports.map((r) => r.id));
          const rest = (this.queued.get(parentId) ?? []).filter((r) => !sent.has(r.id));
          if (rest.length) this.queued.set(parentId, rest); else this.queued.delete(parentId);
          await this.savePending();
        }
        // otherwise the reports stay in the persisted queue and are retried on the next wake/startup
      }
    } finally {
      this.waking.delete(parentId);
    }
  }

  private async depth(sessionId: string): Promise<number> {
    const seen = new Set<string>();
    let id: string | undefined = sessionId;
    let d = 0;
    while (id && !seen.has(id) && d <= MAX_DEPTH) {
      seen.add(id);
      id = (await loadStudioSession(this.runner.deps.axHome, id))?.parentId;
      if (id) d++;
    }
    return d;
  }

  private emit(sessionId: string, turn: DevTurn, proposal: DevSubsessionProposal): void {
    this.runner.bus.emit(sessionId, { type: 'proposal', data: { sessionId, turnId: turn.id, proposal: { ...proposal } } });
    this.runner.changed(sessionId);
    if (proposal.state === 'pending') {
      try { this.runner.deps.onProposal?.(sessionId, { ...proposal }); } catch { /* notification only */ }
    }
  }
}
