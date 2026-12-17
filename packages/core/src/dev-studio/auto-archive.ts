/**
 * Automatic cleanup of finished child sessions (orchestrate_plan / propose_subsession children).
 *
 * A periodic sweep archives (reversibly, through `views/devorg`'s `archived` list; never deletes) a child session that
 * is idle (not running, no queued messages, no open owner-ask/permission card, no usage-limit hold), is not a project
 * main session and has no live children, when any of these hold:
 *   - all of its PRs are merged/closed with no pending review / rework, after a short grace (default 10 min);
 *   - it completed with no PR at all (review, research, consult...) and has been idle >= 2 h after its last report;
 *   - it has been idle with no activity for >= 24 h and has no open PR.
 * A failed/blocked orchestration task is archived after the report + failure grace (default 30 min). Open PRs, PRs with
 * rework, running/queued sessions, open owner cards, project main sessions and coordinators with live children are kept.
 * Archived children are unarchived again when new PR review feedback that needs rework arrives.
 *
 * Thresholds come from config.json `devAutoArchive` / env `DEV_AUTO_ARCHIVE*`:
 *   - failureGraceMinutes (DEV_AUTO_ARCHIVE_GRACE_MIN, default 30)
 *   - mergedGraceMinutes  (DEV_AUTO_ARCHIVE_MERGED_GRACE_MIN, default 10)
 *   - noPrGraceMinutes    (DEV_AUTO_ARCHIVE_NO_PR_GRACE_MIN, default 120)
 *   - idleHours           (DEV_AUTO_ARCHIVE_IDLE_HOURS, default 24)
 *   - intervalSec         (default 300)
 * Kill switch: env `DEV_AUTO_ARCHIVE=0` or config `devAutoArchive.enabled: false`.
 * Dry-run: env `DEV_AUTO_ARCHIVE_DRY_RUN=1` or config `devAutoArchive.dryRun: true` (logs intended actions only).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AutoArchiveConfig } from './external-hooks.js';
import type { DevOrchestrationTaskSummary, DevSessionSummary } from './types.js';
import { GhBackoffTracker, type PrAutoArchiveFetchResult, type PrAutoArchiveInfo, type PrFeedbackFetchStatus } from './pr-feedback.js';
import { accountQualifiedKey, DEFAULT_GH_ACCOUNT, resolveGhAccount } from './gh-credentials.js';

export const DEFAULT_AUTO_ARCHIVE_GRACE_MS = 30 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS = 10 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS = 2 * 60 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_IDLE_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_UNKNOWN_NOTICE_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS = 3 * 24 * 60 * 60_000;
export const DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP = 30;
export const DEFAULT_AUTO_ARCHIVE_INTERVAL_SEC = 300;
export const AUTO_ARCHIVE_PR_CACHE_TTL_MERGED_MS = 60 * 60_000;
export const AUTO_ARCHIVE_PR_CACHE_TTL_OPEN_MS = 10 * 60_000;
export const AUTO_ARCHIVE_PR_CACHE_TTL_NONE_MS = 30 * 60_000;
export const AUTO_ARCHIVE_GH_BACKOFF_KEY = 'auto-archive';

export interface AutoArchiveSettings {
  enabled: boolean;
  dryRun: boolean;
  failureGraceMs: number;
  /** Grace after all PRs are merged/closed (default 10 min). Optional for older callers/fakes. */
  mergedGraceMs?: number;
  /** Grace after a completed no-PR child's last report (default 120 min). Optional for older callers/fakes. */
  noPrGraceMs?: number;
  /** Idle window with no open PR for any idle child (default 24 h). Optional for older callers/fakes. */
  idleMs?: number;
  /** How long a child may stay pr_state_unknown before notifying its coordinator once (default 24 h). */
  unknownNoticeMs?: number;
  /** How long an archived child is re-checked for unarchive feedback (default 3 days). */
  unarchiveWindowMs?: number;
  /** Max archives applied per sweep (default 30). */
  maxArchivesPerSweep?: number;
  intervalSec: number;
}

interface NormalizedAutoArchiveSettings extends AutoArchiveSettings {
  mergedGraceMs: number;
  noPrGraceMs: number;
  idleMs: number;
  unknownNoticeMs: number;
  unarchiveWindowMs: number;
  maxArchivesPerSweep: number;
}

function normalizeSettings(s: AutoArchiveSettings): NormalizedAutoArchiveSettings {
  return {
    enabled: s.enabled,
    dryRun: s.dryRun,
    failureGraceMs: Math.max(0, s.failureGraceMs ?? DEFAULT_AUTO_ARCHIVE_GRACE_MS),
    mergedGraceMs: Math.max(0, s.mergedGraceMs ?? DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS),
    noPrGraceMs: Math.max(0, s.noPrGraceMs ?? DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS),
    idleMs: Math.max(0, s.idleMs ?? DEFAULT_AUTO_ARCHIVE_IDLE_MS),
    unknownNoticeMs: Math.max(0, s.unknownNoticeMs ?? DEFAULT_AUTO_ARCHIVE_UNKNOWN_NOTICE_MS),
    unarchiveWindowMs: Math.max(0, s.unarchiveWindowMs ?? DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS),
    maxArchivesPerSweep: Math.max(0, Math.floor(s.maxArchivesPerSweep ?? DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP)),
    intervalSec: s.intervalSec ?? DEFAULT_AUTO_ARCHIVE_INTERVAL_SEC,
  };
}

function envBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(v)) return false;
  if (['1', 'true', 'on', 'yes'].includes(v)) return true;
  return undefined;
}

function parseNonNegNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function resolveMinutesMs(
  env: NodeJS.ProcessEnv,
  envKeys: readonly string[],
  cfgValue: unknown,
  defaultMs: number,
  overrideMs?: number,
): number {
  let minutes = parseNonNegNumber(cfgValue);
  for (const key of envKeys) {
    const v = parseNonNegNumber(env[key]);
    if (v !== undefined) { minutes = v; break; }
  }
  if (minutes !== undefined) return Math.round(minutes * 60_000);
  return Math.max(0, overrideMs ?? defaultMs);
}

/** Resolves kill-switch / dry-run / grace / idle settings from env (highest priority) and config.json `devAutoArchive`. */
export function resolveAutoArchiveSettings(opts: {
  env?: NodeJS.ProcessEnv;
  config?: AutoArchiveConfig | undefined;
  defaults?: Partial<AutoArchiveSettings>;
} = {}): AutoArchiveSettings {
  const env = opts.env ?? process.env;
  const cfg = opts.config ?? {};
  let enabled = opts.defaults?.enabled ?? true;
  if (typeof cfg.enabled === 'boolean') enabled = cfg.enabled;
  const envEnabled = envBool(env.DEV_AUTO_ARCHIVE);
  if (envEnabled !== undefined) enabled = envEnabled;

  let dryRun = opts.defaults?.dryRun ?? false;
  if (typeof cfg.dryRun === 'boolean') dryRun = cfg.dryRun;
  const envDry = envBool(env.DEV_AUTO_ARCHIVE_DRY_RUN);
  if (envDry !== undefined) dryRun = envDry;

  const failureGraceMs = resolveMinutesMs(
    env,
    ['DEV_AUTO_ARCHIVE_GRACE_MIN', 'DEV_AUTO_ARCHIVE_GRACE_MINUTES'],
    cfg.failureGraceMinutes,
    DEFAULT_AUTO_ARCHIVE_GRACE_MS,
    opts.defaults?.failureGraceMs,
  );
  const mergedGraceMs = resolveMinutesMs(
    env,
    ['DEV_AUTO_ARCHIVE_MERGED_GRACE_MIN', 'DEV_AUTO_ARCHIVE_MERGED_GRACE_MINUTES'],
    cfg.mergedGraceMinutes,
    DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS,
    opts.defaults?.mergedGraceMs,
  );
  const noPrGraceMs = resolveMinutesMs(
    env,
    ['DEV_AUTO_ARCHIVE_NO_PR_GRACE_MIN', 'DEV_AUTO_ARCHIVE_NO_PR_GRACE_MINUTES'],
    cfg.noPrGraceMinutes,
    DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS,
    opts.defaults?.noPrGraceMs,
  );
  // idleHours is configured in hours; env is DEV_AUTO_ARCHIVE_IDLE_HOURS.
  const defaultIdleHours = (opts.defaults?.idleMs ?? DEFAULT_AUTO_ARCHIVE_IDLE_MS) / 3_600_000;
  let idleHours = parseNonNegNumber(cfg.idleHours);
  const envIdle = parseNonNegNumber(env.DEV_AUTO_ARCHIVE_IDLE_HOURS);
  if (envIdle !== undefined) idleHours = envIdle;
  const idleMs = Math.round((idleHours ?? defaultIdleHours) * 3_600_000);

  // Unknown PR-state notice threshold in hours (default 24 h).
  const defaultUnknownHours = (opts.defaults?.unknownNoticeMs ?? DEFAULT_AUTO_ARCHIVE_UNKNOWN_NOTICE_MS) / 3_600_000;
  let unknownNoticeHours = parseNonNegNumber(cfg.unknownNoticeHours);
  const envUnknown = parseNonNegNumber(env.DEV_AUTO_ARCHIVE_UNKNOWN_NOTICE_HOURS);
  if (envUnknown !== undefined) unknownNoticeHours = envUnknown;
  const unknownNoticeMs = Math.max(0, Math.round((unknownNoticeHours ?? defaultUnknownHours) * 3_600_000));

  // Unarchive check window in days (default 3 days).
  const defaultUnarchiveDays = (opts.defaults?.unarchiveWindowMs ?? DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS) / 86_400_000;
  let unarchiveDays = parseNonNegNumber(cfg.unarchiveWindowDays);
  const envUnarchiveDays = parseNonNegNumber(env.DEV_AUTO_ARCHIVE_UNARCHIVE_WINDOW_DAYS);
  if (envUnarchiveDays !== undefined) unarchiveDays = envUnarchiveDays;
  const unarchiveWindowMs = Math.max(0, Math.round((unarchiveDays ?? defaultUnarchiveDays) * 86_400_000));

  // Max archives applied per sweep (default 30 so a backlog drains gradually).
  let maxArchivesPerSweep = opts.defaults?.maxArchivesPerSweep ?? DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP;
  const cfgMax = parseNonNegNumber(cfg.maxArchivesPerSweep);
  if (cfgMax !== undefined) maxArchivesPerSweep = Math.floor(cfgMax);
  const envMax = parseNonNegNumber(env.DEV_AUTO_ARCHIVE_MAX_PER_SWEEP);
  if (envMax !== undefined) maxArchivesPerSweep = Math.floor(envMax);

  const intervalSec = opts.defaults?.intervalSec ?? DEFAULT_AUTO_ARCHIVE_INTERVAL_SEC;
  const cfgInterval = cfg.intervalSec;
  return {
    enabled,
    dryRun,
    failureGraceMs,
    mergedGraceMs,
    noPrGraceMs,
    idleMs: Math.max(0, idleMs),
    unknownNoticeMs,
    unarchiveWindowMs,
    maxArchivesPerSweep: Math.max(0, maxArchivesPerSweep),
    intervalSec: typeof cfgInterval === 'number' && Number.isFinite(cfgInterval) && cfgInterval >= 15 ? Math.round(cfgInterval) : intervalSec,
  };
}

const REVIEW_TITLE_RE = /\breview\b|\breviewing\b|cross[- ]review|검토|리뷰|검수/i;

/** True for cross-review tasks (review-only children without their own PR). */
export function isReviewOnlyTitle(title: string | undefined): boolean {
  return Boolean(title && REVIEW_TITLE_RE.test(title));
}

export function prNeedsRework(pr: PrAutoArchiveInfo | undefined): boolean {
  if (!pr) return false;
  // A MERGED or CLOSED PR never counts as needing rework.
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') return false;
  if (pr.needsRework) return true;
  if (pr.changesRequested) return true;
  if ((pr.newReviewCommentsAfterPush ?? 0) > 0) return true;
  return pr.reviewDecision?.toUpperCase() === 'CHANGES_REQUESTED';
}

/**
 * True when an archived child's PR has a rework signal that arrived AFTER the child was archived and after the
 * PR's last push. Only open PRs qualify: merged/closed PRs never unarchive, and `VERDICT: PASS` agent reviews
 * never count (`VERDICT: BLOCK` only counts on open PRs after the last push, already reflected in `latestReworkAt`).
 */
export function prNeedsUnarchive(pr: PrAutoArchiveInfo | undefined, archivedAtMs: number | undefined): boolean {
  if (!pr || pr.state !== 'OPEN') return false;
  if (archivedAtMs === undefined || !Number.isFinite(archivedAtMs)) return false;
  const raw = pr.latestReworkAt;
  if (raw) {
    const feedbackMs = Date.parse(raw);
    if (!Number.isFinite(feedbackMs)) return false;
    const pushMs = pr.lastPushAt ? Date.parse(pr.lastPushAt) : NaN;
    if (Number.isFinite(pushMs) && feedbackMs <= pushMs) return false;
    return feedbackMs > archivedAtMs;
  }
  // Synthetic/legacy results without a timestamp cannot prove feedback arrived after the archive: never unarchive.
  return false;
}

export function isPrMergedClean(pr: PrAutoArchiveInfo | undefined): boolean {
  if (!pr || pr.state !== 'MERGED') return false;
  if ((pr.pendingReviewRequests ?? 0) > 0) return false;
  return !prNeedsRework(pr);
}

/** True when every PR is MERGED or CLOSED, no pending review requests, and no rework is needed. */
export function arePrsSettledClean(prs: readonly PrAutoArchiveInfo[]): boolean {
  if (!prs.length) return false;
  return prs.every((pr) => (
    (pr.state === 'MERGED' || pr.state === 'CLOSED')
    && (pr.pendingReviewRequests ?? 0) === 0
    && !prNeedsRework(pr)
  ));
}

function prSettledAtMs(pr: PrAutoArchiveInfo): number | undefined {
  for (const raw of [pr.mergedAt, pr.updatedAt, pr.lastPushAt]) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export type AutoArchiveReasonKind =
  | 'pr_merged'
  | 'pr_closed'
  | 'orchestration_failed'
  | 'review_only'
  | 'completed_no_pr'
  | 'idle_24h';

export interface AutoArchiveAction {
  sessionId: string;
  coordinatorId?: string;
  title: string;
  kind: AutoArchiveReasonKind;
  /** Korean one-line note sent to the coordinator. */
  line: string;
  audit: Record<string, unknown>;
}

export interface AutoUnarchiveAction {
  sessionId: string;
  coordinatorId?: string;
  title: string;
  line: string;
  audit: Record<string, unknown>;
}

export interface AutoArchiveKept {
  sessionId: string;
  coordinatorId?: string;
  title: string;
  reasonKey: string;
  /** Korean reason shown to the owner/coordinator. */
  reason: string;
}

export interface AutoArchiveUnknownNotice {
  sessionId: string;
  coordinatorId?: string;
  title: string;
  ghStatus: PrFeedbackFetchStatus;
  /** ISO timestamp when this unknown streak began. */
  since: string;
  /** Korean one-line note included in the coordinator summary. */
  line: string;
  audit: Record<string, unknown>;
}

export interface AutoArchiveTickResult {
  skipped?: boolean;
  dryRun: boolean;
  archived: AutoArchiveAction[];
  unarchived: AutoUnarchiveAction[];
  kept: AutoArchiveKept[];
  /** Sessions that crossed the unknown-PR-state threshold and were notified this sweep. */
  unknownNotified?: string[];
  summary?: string;
}

export interface AutoArchiveSweeperDeps {
  listSessions: () => Promise<DevSessionSummary[]>;
  archivedSessionIds: () => Promise<ReadonlySet<string>>;
  /** Read-only PR state fetch for the session; fakes in tests never call GitHub. */
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>;
  /** Reversible archive/unarchive (`views/devorg` archived list). Must never delete sessions. */
  archive: (sessionIds: string[], on: boolean) => Promise<void> | void;
  /** Existing needs-owner/attention cleanup invoked after archiving (optional). */
  resolveArchived?: (sessionIds: readonly string[]) => Promise<void> | void;
  /** Existing audit helper: one row per archive/unarchive. */
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void> | void;
  /** Short Korean system note to the coordinator (no wake) describing auto-archived/unarchived children. */
  notifyCoordinator?: (coordinatorId: string, text: string) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => Date;
  /** Static or dynamic settings (kill switch / dry-run / grace). */
  getSettings?: () => AutoArchiveSettings;
  enabled?: boolean | (() => boolean);
  dryRun?: boolean | (() => boolean);
  failureGraceMs?: number;
  mergedGraceMs?: number;
  noPrGraceMs?: number;
  idleMs?: number;
  unarchiveWindowMs?: number;
  maxArchivesPerSweep?: number;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Optional persistent PR/archive-timestamp state (defaults to an in-memory state, or file when stateFile is set). */
  prState?: AutoArchiveState;
  stateFile?: string;
  /** Optional shared gh backoff tracker (survives across sweeps; one is created when omitted). */
  backoff?: GhBackoffTracker;
  /** Optional gh account resolver for per-credential cache/backoff keys (defaults to session/repo inference). */
  accountOf?: (session: DevSessionSummary) => string | Promise<string>;
}

interface OrchRef {
  coordinator: DevSessionSummary;
  summary: NonNullable<DevSessionSummary['orchestration']>;
  task: DevOrchestrationTaskSummary;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function clip(s: string, n: number): string {
  const clean = oneLine(s);
  return clean.length > n ? `${clean.slice(0, n - 1)}…` : clean;
}

function localPart(id: string): string {
  const i = id.indexOf('/');
  return i >= 0 ? id.slice(i + 1) : id;
}

function sameSessionId(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function isChildSession(s: DevSessionSummary): boolean {
  return Boolean(s.parentId) && (s.source === undefined || s.source === 'studio');
}

function isMainSession(s: DevSessionSummary, mainIds: ReadonlySet<string>): boolean {
  if (s.projectMain === true) return true;
  return mainIds.has(s.id) || mainIds.has(localPart(s.id));
}

function hasOpenOwnerAsk(s: DevSessionSummary): boolean {
  return (s.openAsks ?? 0) > 0 || s.latestAsk?.state === 'pending' || s.waiting?.kind === 'owner_ask';
}

/** Returns a Korean keep reason when the child is not idle; undefined when idle. */
function nonIdleReason(s: DevSessionSummary): { key: string; reason: string } | undefined {
  if (s.status !== 'idle') {
    if (s.status === 'running') return { key: 'running', reason: '실행 중' };
    if (s.status === 'reviewing') return { key: 'reviewing', reason: '검토 실행 중' };
    return { key: 'not_idle', reason: `상태: ${s.status}` };
  }
  if (s.queue && s.queue.length > 0) return { key: 'queued', reason: `대기 중인 메시지 ${s.queue.length}개` };
  if (s.waiting) {
    const kind = s.waiting.kind === 'permission' ? '권한 승인 카드'
      : s.waiting.kind === 'proposal' ? '하위 세션 제안 카드'
        : '오너 질문 카드';
    return { key: 'waiting', reason: `${kind} 대기 중` };
  }
  if (hasOpenOwnerAsk(s)) return { key: 'open_ask', reason: '오너 질문 답변 대기 중' };
  if (s.usageLimit) return { key: 'usage_limit', reason: '사용 한도 대기 중' };
  if ((s.backgroundTasks ?? 0) > 0) return { key: 'background_tasks', reason: `백그라운드 작업 ${s.backgroundTasks}개 진행 중` };
  return undefined;
}

function hasLiveChildren(s: DevSessionSummary, sessions: readonly DevSessionSummary[]): boolean {
  if (s.orchestration?.status === 'running') return true;
  return sessions.some((c) => c.id !== s.id && c.parentId === s.id && (
    c.status === 'running'
    || c.status === 'reviewing'
    || (c.queue?.length ?? 0) > 0
    || Boolean(c.waiting)
    || hasOpenOwnerAsk(c)
    || Boolean(c.usageLimit)
  ));
}

function reportAtMs(ref: OrchRef): number | undefined {
  if (ref.summary.status === 'running') return undefined;
  const raw = ref.summary.completedAt ?? ref.coordinator.updatedAt;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function isReported(ref: OrchRef): boolean {
  return ref.summary.status !== 'running' && reportAtMs(ref) !== undefined;
}

function isReviewChild(s: DevSessionSummary, refs: readonly OrchRef[]): boolean {
  return s.workerRole === 'review' || isReviewOnlyTitle(s.title) || refs.some((r) => isReviewOnlyTitle(r.task.title));
}

function autoArchivePrs(res: PrAutoArchiveFetchResult): PrAutoArchiveInfo[] {
  if (Array.isArray(res.prs) && res.prs.length) return res.prs;
  return res.pr ? [res.pr] : [];
}

/** TTL for a cached per-session PR result: merged/closed >= 60 min, open 5-10 min, none found 30 min. */
export function autoArchivePrCacheTtlMs(result: PrAutoArchiveFetchResult): number {
  const prs = autoArchivePrs(result);
  if (!prs.length) return AUTO_ARCHIVE_PR_CACHE_TTL_NONE_MS;
  if (prs.some((pr) => pr.state === 'OPEN')) return AUTO_ARCHIVE_PR_CACHE_TTL_OPEN_MS;
  return AUTO_ARCHIVE_PR_CACHE_TTL_MERGED_MS;
}

interface PersistedUnknownState {
  since: number;
  notifiedAt?: number;
}

interface PersistedAutoArchiveState {
  version: 1;
  prCache: Record<string, { at: number; result: PrAutoArchiveFetchResult }>;
  archivedAt: Record<string, number>;
  unknown?: Record<string, PersistedUnknownState>;
}

/**
 * Persistent state shared across sweeps/restarts: per-session PR lookup cache (TTL by PR state) plus
 * `archivedAt` timestamps so the unarchive check only re-checks recently archived children.
 */
export class AutoArchiveState {
  private loaded?: Promise<void>;
  private readonly entries = new Map<string, { at: number; result: PrAutoArchiveFetchResult }>();
  private readonly archived = new Map<string, number>();
  private readonly unknown = new Map<string, PersistedUnknownState>();
  private dirty = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) this.loaded = this.read();
    await this.loaded;
  }

  private async read(): Promise<void> {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<PersistedAutoArchiveState>;
      if (!raw || typeof raw !== 'object') return;
      if (raw.prCache && typeof raw.prCache === 'object') {
        for (const [id, entry] of Object.entries(raw.prCache)) {
          const e = entry as { at?: unknown; result?: unknown } | null;
          if (!id || !e || typeof e.at !== 'number' || !Number.isFinite(e.at) || !e.result || typeof e.result !== 'object') continue;
          const result = e.result as PrAutoArchiveFetchResult;
          if (typeof result.ghStatus !== 'string' || result.ghStatus !== 'ok') continue;
          this.entries.set(id, { at: e.at, result });
        }
      }
      if (raw.archivedAt && typeof raw.archivedAt === 'object') {
        for (const [id, at] of Object.entries(raw.archivedAt)) {
          if (id && typeof at === 'number' && Number.isFinite(at) && at > 0) this.archived.set(id, at);
        }
      }
      if (raw.unknown && typeof raw.unknown === 'object') {
        for (const [id, u] of Object.entries(raw.unknown)) {
          const e = u as { since?: unknown; notifiedAt?: unknown } | null;
          if (!id || !e || typeof e.since !== 'number' || !Number.isFinite(e.since) || e.since <= 0) continue;
          const notifiedAt = typeof e.notifiedAt === 'number' && Number.isFinite(e.notifiedAt) && e.notifiedAt > 0 ? e.notifiedAt : undefined;
          this.unknown.set(id, { since: e.since, ...(notifiedAt ? { notifiedAt } : {}) });
        }
      }
    } catch { /* first run or corrupt state: start empty */ }
  }

  /** Returns a cached PR result when it is still within its state-dependent TTL. */
  async getPr(sessionId: string, nowMs: number): Promise<PrAutoArchiveFetchResult | undefined> {
    await this.ensureLoaded();
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (entry.result.ghStatus !== 'ok') return undefined;
    if (nowMs - entry.at >= autoArchivePrCacheTtlMs(entry.result)) return undefined;
    return entry.result;
  }

  /** Raw cached entry regardless of TTL (used to detect recently updated cached PRs for archived children). */
  async peekPr(sessionId: string): Promise<PrAutoArchiveFetchResult | undefined> {
    await this.ensureLoaded();
    return this.entries.get(sessionId)?.result;
  }

  /** Caches a successful gh PR result. Errors/rate limits are never cached as PR facts. */
  async recordPr(sessionId: string, result: PrAutoArchiveFetchResult, nowMs: number): Promise<void> {
    await this.ensureLoaded();
    if (result.ghStatus !== 'ok') return;
    this.entries.set(sessionId, { at: nowMs, result });
    this.prune(nowMs);
    this.dirty = true;
  }

  async getArchivedAt(sessionId: string): Promise<number | undefined> {
    await this.ensureLoaded();
    return this.archived.get(sessionId);
  }

  async markArchived(sessionId: string, at: number): Promise<void> {
    await this.ensureLoaded();
    this.archived.set(sessionId, at);
    this.dirty = true;
  }

  async clearArchived(sessionId: string): Promise<void> {
    await this.ensureLoaded();
    if (this.archived.delete(sessionId)) this.dirty = true;
  }

  /** Current unknown-PR-state streak for `sessionId`, if any. */
  async getUnknown(sessionId: string): Promise<PersistedUnknownState | undefined> {
    await this.ensureLoaded();
    const cur = this.unknown.get(sessionId);
    return cur ? { ...cur } : undefined;
  }

  /** Records when a session entered `pr_state_unknown`; preserves the original `since` on later sweeps. */
  async markUnknown(sessionId: string, atMs: number): Promise<PersistedUnknownState> {
    await this.ensureLoaded();
    const cur = this.unknown.get(sessionId);
    if (cur) return { ...cur };
    const next: PersistedUnknownState = { since: atMs };
    this.unknown.set(sessionId, next);
    this.prune(atMs);
    this.dirty = true;
    return { ...next };
  }

  /** Clears the unknown streak once PR state is readable again (so a later unknown episode can notify once more). */
  async clearUnknown(sessionId: string): Promise<void> {
    await this.ensureLoaded();
    if (this.unknown.delete(sessionId)) this.dirty = true;
  }

  /** Marks the one-time coordinator notice as delivered for the current unknown streak. */
  async markUnknownNotified(sessionId: string, atMs: number): Promise<void> {
    await this.ensureLoaded();
    const cur = this.unknown.get(sessionId);
    if (!cur) {
      this.unknown.set(sessionId, { since: atMs, notifiedAt: atMs });
    } else {
      cur.notifiedAt = atMs;
    }
    this.dirty = true;
  }

  /** Records manual devorg archive/unarchive changes so unarchive checks know the exact archive time. */
  async recordArchived(sessionIds: readonly string[], on: boolean, at: number): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    for (const id of sessionIds) {
      if (!id) continue;
      if (on) {
        this.archived.set(id, at);
        changed = true;
      } else if (this.archived.delete(id)) {
        changed = true;
      }
    }
    if (!changed) return;
    this.dirty = true;
    await this.flush();
  }

  private prune(nowMs: number): void {
    const maxCacheAgeMs = 7 * 24 * 60 * 60_000;
    for (const [id, e] of this.entries) if (nowMs - e.at > maxCacheAgeMs) this.entries.delete(id);
    for (const [id, at] of this.archived) if (nowMs - at > 30 * 24 * 60 * 60_000) this.archived.delete(id);
    for (const [id, u] of this.unknown) if (nowMs - u.since > 30 * 24 * 60 * 60_000) this.unknown.delete(id);
    while (this.entries.size > 5_000) {
      const first = this.entries.keys().next().value;
      if (first === undefined) break;
      this.entries.delete(first);
    }
    while (this.archived.size > 5_000) {
      const first = this.archived.keys().next().value;
      if (first === undefined) break;
      this.archived.delete(first);
    }
    while (this.unknown.size > 5_000) {
      const first = this.unknown.keys().next().value;
      if (first === undefined) break;
      this.unknown.delete(first);
    }
  }

  /** Writes the state file (best-effort, 0600, atomic rename) when anything changed. */
  async flush(): Promise<void> {
    await this.ensureLoaded();
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    const payload: PersistedAutoArchiveState = {
      version: 1,
      prCache: Object.fromEntries(this.entries),
      archivedAt: Object.fromEntries(this.archived),
      ...(this.unknown.size ? { unknown: Object.fromEntries(this.unknown) } : {}),
    };
    const file = this.file;
    const run = this.saving.catch(() => undefined).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
      await fs.rename(tmp, file);
    }).catch(() => undefined);
    this.saving = run;
    await run;
  }
}

interface AutoArchivePlan {
  archived: AutoArchiveAction[];
  unarchived: AutoUnarchiveAction[];
  kept: AutoArchiveKept[];
  unknownNotices: AutoArchiveUnknownNotice[];
}

async function planAutoArchive(args: {
  sessions: readonly DevSessionSummary[];
  archived: ReadonlySet<string>;
  mainIds: ReadonlySet<string>;
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>;
  nowMs: number;
  settings: NormalizedAutoArchiveSettings;
  state: AutoArchiveState;
  backoff: GhBackoffTracker;
  accountOf?: (session: DevSessionSummary) => string | Promise<string>;
  scopeCoordinatorId?: string;
  olderThanMinutes?: number;
}): Promise<AutoArchivePlan> {
  const { sessions, archived, mainIds, nowMs, settings, state: prState, backoff } = args;

  const prCache = new Map<string, PrAutoArchiveFetchResult>();
  // Per-credential rate-limit/unauthenticated blocks: one account never stops another account's lookups.
  const sweepBlocked = new Map<string, PrFeedbackFetchStatus>();
  const accountOf = async (s: DevSessionSummary): Promise<string> => {
    if (args.accountOf) {
      try {
        const acc = await args.accountOf(s);
        if (acc) return acc;
      } catch { /* fall back to inference */ }
    }
    return resolveGhAccount({ session: s });
  };
  const cacheKeyFor = (account: string, sessionId: string): string => (
    account === DEFAULT_GH_ACCOUNT ? sessionId : `${account}::${sessionId}`
  );
  const backoffKeyFor = (account: string): string => accountQualifiedKey(AUTO_ARCHIVE_GH_BACKOFF_KEY, account);
  const fetchFor = async (s: DevSessionSummary, account: string): Promise<PrAutoArchiveFetchResult> => {
    const cacheKey = cacheKeyFor(account, s.id);
    const hit = prCache.get(cacheKey);
    if (hit) return hit;
    const cached = await prState.getPr(cacheKey, nowMs);
    if (cached) {
      prCache.set(cacheKey, cached);
      return cached;
    }
    const blockedStatus = sweepBlocked.get(account);
    if (blockedStatus) {
      const blocked: PrAutoArchiveFetchResult = { ghStatus: blockedStatus };
      prCache.set(cacheKey, blocked);
      return blocked;
    }
    const backoffKey = backoffKeyFor(account);
    if (backoff.isBackedOff(backoffKey, nowMs)) {
      const bs = backoff.stateOf(backoffKey);
      const blocked: PrAutoArchiveFetchResult = { ghStatus: bs?.reason ?? 'rate_limited' };
      prCache.set(cacheKey, blocked);
      return blocked;
    }
    let res: PrAutoArchiveFetchResult;
    try {
      res = await args.fetchPr(s.id);
    } catch {
      res = { ghStatus: 'error' };
    }
    if (res.ghStatus === 'rate_limited' || res.ghStatus === 'unauthenticated') {
      sweepBlocked.set(account, res.ghStatus);
      backoff.recordFailure(backoffKey, res.ghStatus, nowMs, res.retryAfterMs);
    } else if (res.ghStatus === 'ok') {
      backoff.recordOk(backoffKey);
      await prState.recordPr(cacheKey, res, nowMs);
    }
    prCache.set(cacheKey, res);
    return res;
  };

  const allRefs: OrchRef[] = [];
  for (const s of sessions) {
    const orch = s.orchestration;
    if (!orch?.tasks?.length) continue;
    for (const task of orch.tasks) {
      if (!task.workerSessionId) continue;
      allRefs.push({ coordinator: s, summary: orch, task });
    }
  }
  const refsFor = (id: string): OrchRef[] => {
    const exact = allRefs.filter((r) => r.task.workerSessionId === id);
    if (exact.length) return exact;
    return allRefs.filter((r) => sameSessionId(r.task.workerSessionId!, id));
  };

  const archivedActions: AutoArchiveAction[] = [];
  const unarchivedActions: AutoUnarchiveAction[] = [];
  const kept: AutoArchiveKept[] = [];
  const unknownNotices: AutoArchiveUnknownNotice[] = [];

  // 1) Archived children that received new review feedback needing rework: unarchive again.
  // Only recently archived children (default 3 days) or ones whose cached PR was updated recently are re-checked.
  if (!args.scopeCoordinatorId) {
    const prUpdatedRecently = (res: PrAutoArchiveFetchResult): boolean => {
      const prs = autoArchivePrs(res);
      return prs.some((pr) => {
        const times = [pr.updatedAt, pr.lastPushAt, pr.mergedAt]
          .map((raw) => (raw ? Date.parse(raw) : NaN))
          .filter((ms): ms is number => Number.isFinite(ms));
        return times.some((ms) => nowMs - ms <= settings.unarchiveWindowMs);
      });
    };
    for (const s of sessions) {
      if (!isChildSession(s) || !archived.has(s.id) || isMainSession(s, mainIds)) continue;
      const account = await accountOf(s);
      const archivedAt = await prState.getArchivedAt(s.id);
      const sessionUpdatedMs = Date.parse(s.updatedAt);
      // Manual/late archives without a recorded timestamp fall back to session updatedAt, never unguarded.
      const archivedBaselineMs = archivedAt ?? (Number.isFinite(sessionUpdatedMs) ? sessionUpdatedMs : undefined);
      const archivedRecently = archivedAt !== undefined
        ? nowMs - archivedAt <= settings.unarchiveWindowMs
        : Number.isFinite(sessionUpdatedMs) && nowMs - sessionUpdatedMs <= settings.unarchiveWindowMs;
      if (!archivedRecently) {
        const cached = await prState.peekPr(cacheKeyFor(account, s.id));
        if (!cached || !prUpdatedRecently(cached)) continue;
      }
      const res = await fetchFor(s, account);
      if (res.ghStatus !== 'ok') continue;
      const prs = autoArchivePrs(res);
      const pr = prs.find((p) => prNeedsUnarchive(p, archivedBaselineMs));
      if (!pr) continue;
      const coordinatorId = s.parentId;
      const title = clip(s.title || s.id, 80);
      const line = `"${title}" (${s.id}) — PR #${pr.number}에 새 리뷰 피드백이 있어 보관을 해제했어요`;
      unarchivedActions.push({
        sessionId: s.id,
        ...(coordinatorId ? { coordinatorId } : {}),
        title,
        line,
        audit: {
          sessionId: s.id,
          ...(coordinatorId ? { coordinatorId } : {}),
          title,
          reason: 'new_review_feedback',
          prNumber: pr.number,
          ...(pr.url ? { prUrl: pr.url } : {}),
          changesRequested: prNeedsRework(pr),
          ...(pr.latestReworkAt ? { feedbackAt: pr.latestReworkAt } : {}),
          ...(archivedBaselineMs !== undefined ? { archivedAt: new Date(archivedBaselineMs).toISOString() } : {}),
        },
      });
    }
  }

  // 2) Active children eligible for auto-archive (or kept with a reason).
  const candidates = args.scopeCoordinatorId
    ? sessions.filter((s) => (
      isChildSession(s)
      && Boolean(s.parentId)
      && sameSessionId(s.parentId!, args.scopeCoordinatorId!)
      && !archived.has(s.id)
    ))
    : sessions.filter((s) => isChildSession(s) && !archived.has(s.id));

  const olderThanMs = args.olderThanMinutes !== undefined
    ? Math.max(0, args.olderThanMinutes) * 60_000
    : undefined;
  const graceMin = Math.round(settings.failureGraceMs / 60_000);
  const mergedGraceMin = Math.round(settings.mergedGraceMs / 60_000);
  const noPrGraceMin = Math.round(settings.noPrGraceMs / 60_000);
  const idleHours = Math.round((settings.idleMs / 3_600_000) * 10) / 10;

  for (const s of candidates) {
    const title = clip(s.title || s.id, 80);
    const parentId = s.parentId;
    const keep = (reasonKey: string, reason: string) => {
      kept.push({
        sessionId: s.id,
        ...(parentId ? { coordinatorId: parentId } : {}),
        title,
        reasonKey,
        reason,
      });
    };
    const makeBase = (kind: AutoArchiveReasonKind, line: string, extra: Record<string, unknown>) => ({
      sessionId: s.id,
      ...(parentId ? { coordinatorId: parentId } : {}),
      title,
      kind,
      line,
      audit: {
        sessionId: s.id,
        ...(parentId ? { coordinatorId: parentId } : {}),
        title,
        reasonKind: kind,
        ...extra,
      },
    });

    if (isMainSession(s, mainIds)) {
      if (args.scopeCoordinatorId) keep('project_main', '프로젝트 메인 세션');
      continue;
    }
    const notIdle = nonIdleReason(s);
    if (notIdle) {
      keep(notIdle.key, notIdle.reason);
      continue;
    }
    if (hasLiveChildren(s, sessions)) {
      keep('live_children', '실행 중이거나 대기 중인 하위 세션이 있음');
      continue;
    }

    const account = await accountOf(s);
    const res = await fetchFor(s, account);
    const prs = autoArchivePrs(res);
    if (res.ghStatus !== 'ok' && !res.skipped) {
      keep('pr_state_unknown', `PR 상태를 확인할 수 없음 (${res.ghStatus})`);
      const unknown = await prState.markUnknown(s.id, nowMs);
      if (
        nowMs - unknown.since >= settings.unknownNoticeMs
        && unknown.notifiedAt === undefined
        && parentId
      ) {
        const hours = Math.round((settings.unknownNoticeMs / 3_600_000) * 10) / 10;
        const line = `"${title}" (${s.id}) — ${hours}시간 이상 PR 상태를 확인할 수 없음: gh 자격으로 PR을 읽지 못함 (${res.ghStatus})`;
        unknownNotices.push({
          sessionId: s.id,
          coordinatorId: parentId,
          title,
          ghStatus: res.ghStatus,
          since: new Date(unknown.since).toISOString(),
          line,
          audit: {
            sessionId: s.id,
            coordinatorId: parentId,
            title,
            reason: 'pr_state_unknown',
            ghStatus: res.ghStatus,
            unknownSince: new Date(unknown.since).toISOString(),
            thresholdMs: settings.unknownNoticeMs,
          },
        });
      }
      continue;
    }
    if (res.ghStatus === 'ok' || res.skipped) await prState.clearUnknown(s.id);
    const reworkPr = prs.find(prNeedsRework);
    if (reworkPr) {
      keep('pr_needs_rework', `PR #${reworkPr.number} 리뷰 수정 필요`);
      continue;
    }
    const openPr = prs.find((p) => p.state === 'OPEN');
    if (openPr) {
      keep('pr_open', `열린 PR #${openPr.number} 있음`);
      continue;
    }

    const lastActivity = Date.parse(s.updatedAt);
    const lastActivityMs = Number.isFinite(lastActivity) ? lastActivity : undefined;

    if (olderThanMs !== undefined && lastActivityMs !== undefined && nowMs - lastActivityMs < olderThanMs) {
      keep('too_recent', `최근 ${args.olderThanMinutes}분 내 활동 있음`);
      continue;
    }

    // 2a) All PRs merged/closed and clean, after a short grace.
    if (prs.length > 0) {
      if (!arePrsSettledClean(prs)) {
        keep('pr_pending_review', 'PR 리뷰 요청 대기 중');
        continue;
      }
      const settledAt = Math.max(...prs.map((p) => prSettledAtMs(p) ?? 0));
      const anchor = Math.max(settledAt, lastActivityMs ?? 0);
      if (nowMs - anchor < settings.mergedGraceMs) {
        keep('pr_settled_grace', `PR 머지/종료 후 ${mergedGraceMin}분 유예 대기 중`);
        continue;
      }
      const allMerged = prs.every((p) => p.state === 'MERGED');
      const nums = prs.map((p) => `#${p.number}`).join(', ');
      const summaryPhrase = allMerged
        ? `${nums} 머지 완료, 미해결 리뷰·새 리뷰 의견 없음`
        : prs.every((p) => p.state === 'CLOSED')
          ? `${nums} 닫힘 완료, 미해결 리뷰·새 리뷰 의견 없음`
          : `${nums} 머지/닫힘 완료, 미해결 리뷰·새 리뷰 의견 없음`;
      const line = `"${title}" (${s.id}) — PR ${summaryPhrase}`;
      const first = prs[0]!;
      archivedActions.push(makeBase(allMerged ? 'pr_merged' : 'pr_closed', line, {
        prNumber: first.number,
        ...(prs.length > 1 ? { prNumbers: prs.map((p) => p.number) } : {}),
        ...(first.url ? { prUrl: first.url } : {}),
        ...(allMerged && first.mergedAt ? { mergedAt: first.mergedAt } : {}),
        prStates: prs.map((p) => p.state),
      }));
      continue;
    }

    const refs = refsFor(s.id);

    // 2b) Failed / blocked orchestration task after the aggregated report + failure grace.
    const failedRef = refs.find((r) => r.task.status === 'failed' || r.task.status === 'blocked');
    if (failedRef) {
      if (!isReported(failedRef) || nowMs - reportAtMs(failedRef)! < settings.failureGraceMs) {
        keep('failed_grace', `실패 작업 집계 보고 후 ${graceMin}분 유예 대기 중`);
        continue;
      }
      const coordinatorId = failedRef.coordinator.id || parentId;
      const t = failedRef.task;
      const label = t.status === 'failed' ? '실패' : '중지·차단';
      const why = t.error ? ` (${clip(t.error, 120)})` : '';
      const line = `"${title}" (${s.id}) — 오케스트레이션 작업 ${t.id} ${label}, 집계 보고 후 ${graceMin}분 경과${why}`;
      const base = makeBase('orchestration_failed', line, {
        taskId: t.id,
        taskStatus: t.status,
        runId: failedRef.summary.runId,
        runStatus: failedRef.summary.status,
        reportAt: failedRef.summary.completedAt ?? failedRef.coordinator.updatedAt,
        ...(t.error ? { error: clip(t.error, 200) } : {}),
      });
      if (coordinatorId) {
        base.coordinatorId = coordinatorId;
        base.audit.coordinatorId = coordinatorId;
      }
      archivedActions.push(base);
      continue;
    }

    // Orchestration task still active / waiting for aggregated report: keep.
    const activeRef = refs.find((r) => r.task.status !== 'completed');
    if (activeRef || refs.some((r) => r.task.status === 'completed' && !isReported(r))) {
      const t = (activeRef ?? refs.find((r) => r.task.status === 'completed'))!.task;
      keep('orchestration_active', `오케스트레이션 작업 ${t.id} 진행 중`);
      continue;
    }

    // 2c) Completed child with no PR at all (review, research, consult, propose_subsession...) after >= 2 h.
    const completedRef = refs.find((r) => r.task.status === 'completed');
    const completedByTurn = refs.length === 0 && s.lastTurnStatus !== 'error' && s.lastTurnStatus !== 'stopped';
    const completed = Boolean(completedRef) || completedByTurn;
    if (completed) {
      const reportTimes: number[] = [];
      if (lastActivityMs !== undefined) reportTimes.push(lastActivityMs);
      if (completedRef) {
        const rAt = reportAtMs(completedRef);
        if (rAt !== undefined) reportTimes.push(rAt);
      }
      const reportAt = reportTimes.length ? Math.max(...reportTimes) : undefined;
      if (reportAt !== undefined && nowMs - reportAt >= settings.noPrGraceMs) {
        const review = isReviewChild(s, refs);
        const kind: AutoArchiveReasonKind = review ? 'review_only' : 'completed_no_pr';
        const line = review
          ? `"${title}" (${s.id}) — 교차 검토 완료·보고 후 ${noPrGraceMin}분 경과 (자체 PR 없음)`
          : `"${title}" (${s.id}) — 완료·보고 후 ${noPrGraceMin}분 경과 (자체 PR 없음)`;
        archivedActions.push(makeBase(kind, line, {
          ...(completedRef ? { taskId: completedRef.task.id, runId: completedRef.summary.runId } : {}),
          ...(completedRef && completedRef.task.deps.length ? { deps: completedRef.task.deps } : {}),
          reportAt: new Date(reportAt).toISOString(),
        }));
        continue;
      }
      if (reportAt !== undefined) {
        const elapsedMin = Math.max(0, Math.round((nowMs - reportAt) / 60_000));
        keep('completed_no_pr_grace', `완료·보고 후 ${elapsedMin}분 경과, ${noPrGraceMin}분 유예 대기 중 (자체 PR 없음)`);
        continue;
      }
    }

    // 2d) Any idle child with no activity for >= 24 h and no open PR.
    if (lastActivityMs !== undefined && nowMs - lastActivityMs >= settings.idleMs) {
      const line = `"${title}" (${s.id}) — ${idleHours}시간 이상 활동 없음, 열린 PR 없음`;
      archivedActions.push(makeBase('idle_24h', line, {
        lastActivityAt: s.updatedAt,
        idleHours,
      }));
      continue;
    }
    keep('idle_recent', completed
      ? `완료 후 활동 없음 (${idleHours}시간 미만)`
      : `최근 활동 있음 (${idleHours}시간 미만)`);
  }

  return { archived: archivedActions, unarchived: unarchivedActions, kept, unknownNotices };
}

function reasonCountsText(kept: readonly AutoArchiveKept[]): string {
  const counts = new Map<string, number>();
  for (const k of kept) counts.set(k.reasonKey, (counts.get(k.reasonKey) ?? 0) + 1);
  const text = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, n]) => `${key}=${n}`)
    .join(', ');
  return text || 'none';
}

/** One-line sweep summary with kept reason counts (always logged by the sweeper). */
export function formatAutoArchiveSweepSummary(opts: {
  archived: number;
  unarchived: number;
  kept: readonly AutoArchiveKept[];
  dryRun?: boolean;
  wouldArchive?: number;
}): string {
  const dry = opts.dryRun ? ` (dry-run, would_archive ${opts.wouldArchive ?? opts.archived})` : '';
  return `[dev-studio] auto-archive sweep summary: archived ${opts.archived}${dry}, kept ${opts.kept.length} (${reasonCountsText(opts.kept)}), unarchived ${opts.unarchived}`;
}

export class AutoArchiveSweeper {
  private inflight?: Promise<AutoArchiveTickResult>;
  private readonly prState: AutoArchiveState;
  private readonly backoff: GhBackoffTracker;

  constructor(private readonly deps: AutoArchiveSweeperDeps) {
    this.prState = deps.prState ?? new AutoArchiveState(deps.stateFile);
    this.backoff = deps.backoff ?? new GhBackoffTracker();
  }

  private settings(): NormalizedAutoArchiveSettings {
    if (this.deps.getSettings) return normalizeSettings(this.deps.getSettings());
    const envResolved = resolveAutoArchiveSettings({ env: process.env });
    const enabled = typeof this.deps.enabled === 'function'
      ? this.deps.enabled()
      : (this.deps.enabled !== undefined ? this.deps.enabled : envResolved.enabled);
    const dryRun = typeof this.deps.dryRun === 'function'
      ? this.deps.dryRun()
      : (this.deps.dryRun !== undefined ? this.deps.dryRun : envResolved.dryRun);
    return normalizeSettings({
      enabled,
      dryRun,
      failureGraceMs: Math.max(0, this.deps.failureGraceMs ?? envResolved.failureGraceMs),
      mergedGraceMs: Math.max(0, this.deps.mergedGraceMs ?? envResolved.mergedGraceMs ?? DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS),
      noPrGraceMs: Math.max(0, this.deps.noPrGraceMs ?? envResolved.noPrGraceMs ?? DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS),
      idleMs: Math.max(0, this.deps.idleMs ?? envResolved.idleMs ?? DEFAULT_AUTO_ARCHIVE_IDLE_MS),
      unarchiveWindowMs: Math.max(0, this.deps.unarchiveWindowMs ?? envResolved.unarchiveWindowMs ?? DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS),
      maxArchivesPerSweep: Math.max(0, Math.floor(this.deps.maxArchivesPerSweep ?? envResolved.maxArchivesPerSweep ?? DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP)),
      intervalSec: envResolved.intervalSec,
    });
  }

  /** Serializes overlapping sweeps so two ticks can never double-audit or race an archive/unarchive. */
  tick(): Promise<AutoArchiveTickResult> {
    if (this.inflight) return this.inflight;
    const run = this.runTick().finally(() => { if (this.inflight === run) this.inflight = undefined; });
    this.inflight = run;
    return run;
  }

  private async runTick(): Promise<AutoArchiveTickResult> {
    const settings = this.settings();
    if (!settings.enabled) return { skipped: true, dryRun: settings.dryRun, archived: [], unarchived: [], kept: [] };
    const log = this.deps.log ?? ((line: string) => console.log(line));
    const now = this.deps.now?.() ?? new Date();
    const nowMs = now.getTime();

    const sessions = await this.deps.listSessions();
    const archived = await this.deps.archivedSessionIds();
    const mainIds = this.deps.mainSessionIds ? await Promise.resolve(this.deps.mainSessionIds()) : new Set<string>();

    const plan = await planAutoArchive({
      sessions, archived, mainIds, fetchPr: this.deps.fetchPr, nowMs, settings,
      state: this.prState, backoff: this.backoff,
    });
    // Cap archives per sweep so a large post-deploy backlog drains gradually.
    const cap = settings.maxArchivesPerSweep;
    const selectedArchived = plan.archived.length > cap ? plan.archived.slice(0, cap) : plan.archived;
    const cappedKept: AutoArchiveKept[] = plan.archived.slice(cap).map((a) => ({
      sessionId: a.sessionId,
      ...(a.coordinatorId ? { coordinatorId: a.coordinatorId } : {}),
      title: a.title,
      reasonKey: 'archive_cap',
      reason: `스윕당 보관 상한(${cap}개)으로 다음 스윕 대기`,
    }));
    const kept = cappedKept.length ? [...plan.kept, ...cappedKept] : plan.kept;
    const archivedActions = selectedArchived;
    const unarchivedActions = plan.unarchived;

    if (settings.dryRun) {
      for (const a of unarchivedActions) {
        log(`[dev-studio] auto-archive dry-run: would unarchive ${a.sessionId} (${a.title}) — ${a.line}`);
      }
      for (const a of archivedActions) {
        log(`[dev-studio] auto-archive dry-run: would archive ${a.sessionId} (${a.title}) — ${a.kind}`);
      }
      for (const n of plan.unknownNotices) {
        log(`[dev-studio] auto-archive dry-run: would notify ${n.coordinatorId} about unknown PR state ${n.sessionId} (${n.title}) — ${n.ghStatus}`);
      }
      await this.prState.flush();
      const summary = formatAutoArchiveSweepSummary({
        archived: 0, unarchived: 0, kept, dryRun: true, wouldArchive: archivedActions.length,
      });
      log(summary);
      return { dryRun: true, archived: archivedActions, unarchived: unarchivedActions, kept, summary };
    }

    let appliedUnarchived = 0;
    let appliedArchived = 0;

    // Apply unarchives first (reversible, never deletes).
    if (unarchivedActions.length) {
      const ids = [...new Set(unarchivedActions.map((a) => a.sessionId))];
      try {
        await this.deps.archive(ids, false);
        appliedUnarchived = unarchivedActions.length;
        for (const a of unarchivedActions) {
          await this.prState.clearArchived(a.sessionId);
          await Promise.resolve(this.deps.audit?.('devstudio.auto_unarchive', a.sessionId, a.audit)).catch(() => undefined);
          log(`[dev-studio] auto-unarchive ${a.sessionId} (${a.title}) — new review feedback`);
        }
        await this.notifyGroups(unarchivedActions, '[자동 보관 해제] 리뷰 피드백이 들어온 하위 세션의 보관을 해제했어요:');
      } catch (e) {
        log(`[dev-studio] auto-unarchive failed: ${(e as Error)?.message ?? e}`);
      }
    }

    const unknownNotified = await this.notifyUnknown(plan.unknownNotices, settings, nowMs, log);

    if (archivedActions.length) {
      const ids = [...new Set(archivedActions.map((a) => a.sessionId))];
      try {
        await this.deps.archive(ids, true);
        appliedArchived = archivedActions.length;
        // Archive accepted: audit one row per session and tell each coordinator in one short Korean note.
        for (const a of archivedActions) {
          await this.prState.markArchived(a.sessionId, nowMs);
          await Promise.resolve(this.deps.audit?.('devstudio.auto_archive', a.sessionId, a.audit)).catch(() => undefined);
          log(`[dev-studio] auto-archive ${a.sessionId} (${a.title}) — ${a.kind}`);
        }
        await Promise.resolve(this.deps.resolveArchived?.(ids)).catch(() => undefined);
        await this.notifyGroups(archivedActions, '[자동 보관] 하위 세션을 자동 보관했어요(되돌릴 수 있어요):');
      } catch (e) {
        log(`[dev-studio] auto-archive failed: ${(e as Error)?.message ?? e}`);
      }
    }

    await this.prState.flush();
    const summary = formatAutoArchiveSweepSummary({
      archived: appliedArchived, unarchived: appliedUnarchived, kept,
    });
    log(summary);
    return {
      dryRun: false,
      archived: archivedActions,
      unarchived: unarchivedActions,
      kept,
      ...(unknownNotified.length ? { unknownNotified } : {}),
      summary,
    };
  }

  /** Sends one Korean coordinator note per coordinator for children stuck in pr_state_unknown >= threshold. */
  private async notifyUnknown(
    notices: readonly AutoArchiveUnknownNotice[],
    settings: NormalizedAutoArchiveSettings,
    nowMs: number,
    log: (line: string) => void,
  ): Promise<string[]> {
    if (!notices.length || !this.deps.notifyCoordinator) return [];
    const byCoordinator = new Map<string, AutoArchiveUnknownNotice[]>();
    for (const n of notices) {
      if (!n.coordinatorId) continue;
      const list = byCoordinator.get(n.coordinatorId) ?? [];
      list.push(n);
      byCoordinator.set(n.coordinatorId, list);
    }
    const notified: string[] = [];
    const hours = Math.round((settings.unknownNoticeMs / 3_600_000) * 10) / 10;
    for (const [coordinatorId, list] of byCoordinator) {
      const lines = list.map((n) => `- ${oneLine(n.line)}`);
      const text = `[자동 보관 알림] ${hours}시간 이상 PR 상태를 확인하지 못한 하위 세션이 있어요 (gh 자격으로 PR을 읽지 못함):\n${lines.join('\n')}`;
      try {
        await Promise.resolve(this.deps.notifyCoordinator(coordinatorId, text));
      } catch (e) {
        log(`[dev-studio] auto-archive unknown notice failed for ${coordinatorId}: ${(e as Error)?.message ?? e}`);
        continue;
      }
      for (const n of list) {
        await this.prState.markUnknownNotified(n.sessionId, nowMs);
        await Promise.resolve(this.deps.audit?.('devstudio.auto_archive_unknown_notice', n.sessionId, n.audit)).catch(() => undefined);
        notified.push(n.sessionId);
        log(`[dev-studio] auto-archive unknown-state notice ${n.sessionId} (${n.title}) — ${n.ghStatus}, coordinator=${coordinatorId}`);
      }
    }
    return notified;
  }

  private async notifyGroups(actions: readonly { coordinatorId?: string; line: string }[], header: string): Promise<void> {
    if (!this.deps.notifyCoordinator) return;
    const byCoordinator = new Map<string, string[]>();
    for (const a of actions) {
      if (!a.coordinatorId) continue;
      const list = byCoordinator.get(a.coordinatorId) ?? [];
      list.push(`- ${oneLine(a.line)}`);
      byCoordinator.set(a.coordinatorId, list);
    }
    for (const [coordinatorId, lines] of byCoordinator) {
      const text = `${header}\n${lines.join('\n')}`;
      await Promise.resolve(this.deps.notifyCoordinator(coordinatorId, text)).catch(() => undefined);
    }
  }
}

export interface CleanupChildrenEntry {
  sessionId: string;
  coordinatorId?: string;
  title: string;
  action: 'archived' | 'would_archive' | 'kept';
  reasonKey?: string;
  /** Korean description of why kept / full action line when archived. */
  reason: string;
  kind?: AutoArchiveReasonKind;
  line?: string;
}

export interface CleanupChildrenResult {
  coordinatorId: string;
  dryRun: boolean;
  archived: CleanupChildrenEntry[];
  kept: CleanupChildrenEntry[];
  summary: string;
}

/** Formats a cleanup result as a concise Korean list of archived / kept children with reasons. */
export function formatCleanupChildrenText(result: Pick<CleanupChildrenResult, 'dryRun' | 'archived' | 'kept'>): string {
  const head = `[하위 세션 정리${result.dryRun ? ' · 드라이런' : ''}] 보관 ${result.archived.length}개, 유지 ${result.kept.length}개`;
  if (!result.archived.length && !result.kept.length) return `${head}\n정리할 하위 세션이 없어요.`;
  const lines = [head];
  if (result.archived.length) {
    lines.push(result.dryRun ? '보관 예정:' : '보관함:');
    for (const a of result.archived) lines.push(`- ${a.line ?? `"${a.title}" (${a.sessionId}) — ${a.reason}`}`);
  }
  if (result.kept.length) {
    lines.push('유지:');
    for (const k of result.kept) lines.push(`- "${k.title}" (${k.sessionId}) — ${k.reason}`);
  }
  return lines.join('\n');
}

/**
 * On-demand cleanup for one coordinator (`cleanup_children` MCP tool / `views/devstudio/cleanupChildren`):
 * archives its finished direct children by the same rules as the periodic sweep (minus unarchive) and returns
 * a Korean list of what was archived and what was kept with reasons. `olderThanMinutes` additionally limits
 * candidates to children whose last activity is at least that old.
 */
export async function cleanupChildrenForCoordinator(opts: {
  sessionId: string;
  dryRun?: boolean;
  olderThanMinutes?: number;
  listSessions: () => Promise<DevSessionSummary[]>;
  archivedSessionIds: () => Promise<ReadonlySet<string>>;
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>;
  archive: (sessionIds: string[], on: boolean) => Promise<void> | void;
  resolveArchived?: (sessionIds: readonly string[]) => Promise<void> | void;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => Date;
  getSettings: () => AutoArchiveSettings;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  prState?: AutoArchiveState;
  backoff?: GhBackoffTracker;
}): Promise<CleanupChildrenResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const settings = normalizeSettings(opts.getSettings());
  const dryRun = opts.dryRun === true;
  const nowMs = (opts.now?.() ?? new Date()).getTime();
  const sessions = await opts.listSessions();
  const archived = await opts.archivedSessionIds();
  const mainIds = opts.mainSessionIds ? await Promise.resolve(opts.mainSessionIds()) : new Set<string>();
  const prState = opts.prState ?? new AutoArchiveState();
  const backoff = opts.backoff ?? new GhBackoffTracker();
  const plan = await planAutoArchive({
    sessions,
    archived,
    mainIds,
    fetchPr: opts.fetchPr,
    nowMs,
    settings,
    state: prState,
    backoff,
    scopeCoordinatorId: opts.sessionId,
    ...(opts.olderThanMinutes !== undefined ? { olderThanMinutes: Math.max(0, opts.olderThanMinutes) } : {}),
  });

  if (!dryRun && plan.archived.length) {
    const ids = [...new Set(plan.archived.map((a) => a.sessionId))];
    await opts.archive(ids, true);
    for (const a of plan.archived) {
      await prState.markArchived(a.sessionId, nowMs);
      await Promise.resolve(opts.audit?.('devstudio.auto_archive', a.sessionId, {
        ...a.audit,
        trigger: 'cleanup_children',
        actorSessionId: opts.sessionId,
      })).catch(() => undefined);
      log(`[dev-studio] cleanup_children archived ${a.sessionId} (${a.title}) — ${a.kind}`);
    }
    await Promise.resolve(opts.resolveArchived?.(ids)).catch(() => undefined);
  } else if (dryRun) {
    for (const a of plan.archived) {
      log(`[dev-studio] cleanup_children dry-run: would archive ${a.sessionId} (${a.title}) — ${a.kind}`);
    }
  }
  await prState.flush();

  const archivedEntries: CleanupChildrenEntry[] = plan.archived.map((a) => ({
    sessionId: a.sessionId,
    ...(a.coordinatorId ? { coordinatorId: a.coordinatorId } : {}),
    title: a.title,
    action: dryRun ? 'would_archive' : 'archived',
    reason: a.line,
    kind: a.kind,
    line: a.line,
  }));
  const keptEntries: CleanupChildrenEntry[] = plan.kept.map((k) => ({
    sessionId: k.sessionId,
    ...(k.coordinatorId ? { coordinatorId: k.coordinatorId } : {}),
    title: k.title,
    action: 'kept',
    reasonKey: k.reasonKey,
    reason: k.reason,
  }));
  const base = { dryRun, archived: archivedEntries, kept: keptEntries };
  const summary = formatCleanupChildrenText(base);
  log(formatAutoArchiveSweepSummary({
    archived: archivedEntries.length,
    unarchived: 0,
    kept: plan.kept,
    ...(dryRun ? { dryRun: true, wouldArchive: archivedEntries.length } : {}),
  }));
  return { coordinatorId: opts.sessionId, ...base, summary };
}

export interface LiveAutoArchiveHubLike {
  prAutoArchive(sessionId: string): Promise<PrAutoArchiveFetchResult>;
  archivedSessionIds(): Promise<ReadonlySet<string>>;
  autoArchiveSessions?(): Promise<DevSessionSummary[]>;
  list?(q: Record<string, unknown>): Promise<{ sessions: DevSessionSummary[] }>;
  resolveArchivedSessions?(sessionIds: readonly string[]): Promise<void>;
  message?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** Production wiring: hub PR fetcher + `views/devorg` archived store + audit + coordinator notes. */
export function createLiveAutoArchive(opts: {
  hub: LiveAutoArchiveHubLike;
  store: { update(body: Record<string, unknown>): Promise<unknown> };
  getSettings: () => AutoArchiveSettings;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
  log?: (line: string) => void;
  now?: () => Date;
  listSessions?: () => Promise<DevSessionSummary[]>;
  notifyCoordinator?: (coordinatorId: string, text: string) => Promise<void>;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Persistent cache/archive-timestamp state file (`<axHome>/dev-studio/auto-archive-state.json`). */
  stateFile?: string;
  prState?: AutoArchiveState;
  backoff?: GhBackoffTracker;
}): AutoArchiveSweeper {
  return new AutoArchiveSweeper({
    listSessions: opts.listSessions ?? (async () => {
      if (typeof opts.hub.autoArchiveSessions === 'function') return opts.hub.autoArchiveSessions();
      if (typeof opts.hub.list === 'function') {
        const res = await opts.hub.list({ all: true, hidden: true, headless: true });
        return res.sessions;
      }
      return [];
    }),
    archivedSessionIds: () => opts.hub.archivedSessionIds(),
    fetchPr: (sessionId) => opts.hub.prAutoArchive(sessionId),
    archive: async (sessionIds, on) => {
      // Reversible only: writes the existing devorg `archived` list; never deletes transcripts/worktrees.
      await opts.store.update({ op: 'archive', sessionIds, on });
    },
    resolveArchived: opts.hub.resolveArchivedSessions ? (ids) => opts.hub.resolveArchivedSessions!(ids) : undefined,
    audit: opts.audit,
    notifyCoordinator: opts.notifyCoordinator ?? (opts.hub.message
      ? async (coordinatorId, text) => {
          await opts.hub.message!({ toSessionId: coordinatorId, text, run: false, fromTitle: 'AX 자동 보관' });
        }
      : undefined),
    log: opts.log ?? ((line: string) => console.log(line)),
    now: opts.now,
    getSettings: opts.getSettings,
    mainSessionIds: opts.mainSessionIds,
    ...(opts.prState ? { prState: opts.prState } : {}),
    ...(opts.stateFile ? { stateFile: opts.stateFile } : {}),
    ...(opts.backoff ? { backoff: opts.backoff } : {}),
  });
}
