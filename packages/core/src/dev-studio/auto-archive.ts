/**
 * Automatic cleanup of finished child sessions (orchestrate_plan / propose_subsession children).
 * Reversible archive only (views/devorg `archived` list); never deletes transcripts or worktrees.
 */
import type { AutoArchiveConfig } from './external-hooks.js';
import type { DevOrchestrationTaskSummary, DevSessionSummary } from './types.js';
import { GhBackoffTracker, type PrAutoArchiveFetchResult, type PrAutoArchiveInfo, type PrFeedbackFetchStatus } from './pr-feedback.js';
import { accountQualifiedKey, DEFAULT_GH_ACCOUNT, resolveGhAccount } from './gh-credentials.js';
import { clip, JsonFileStore, oneLine } from './internal/json-store.js';
import { SingleFlight } from './internal/poll-loop.js';
import { inspectWorktree, isAxWorktreePath, type WorktreeInspection } from './worktree-cleanup.js';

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
  enabled: boolean; dryRun: boolean; failureGraceMs: number;
  mergedGraceMs?: number; noPrGraceMs?: number; idleMs?: number;
  unknownNoticeMs?: number; unarchiveWindowMs?: number; maxArchivesPerSweep?: number;
  intervalSec: number;
}
interface NormalizedAutoArchiveSettings extends AutoArchiveSettings {
  mergedGraceMs: number; noPrGraceMs: number; idleMs: number;
  unknownNoticeMs: number; unarchiveWindowMs: number; maxArchivesPerSweep: number;
}

const normalizeSettings = (s: AutoArchiveSettings): NormalizedAutoArchiveSettings => ({
  enabled: s.enabled, dryRun: s.dryRun,
  failureGraceMs: Math.max(0, s.failureGraceMs ?? DEFAULT_AUTO_ARCHIVE_GRACE_MS),
  mergedGraceMs: Math.max(0, s.mergedGraceMs ?? DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS),
  noPrGraceMs: Math.max(0, s.noPrGraceMs ?? DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS),
  idleMs: Math.max(0, s.idleMs ?? DEFAULT_AUTO_ARCHIVE_IDLE_MS),
  unknownNoticeMs: Math.max(0, s.unknownNoticeMs ?? DEFAULT_AUTO_ARCHIVE_UNKNOWN_NOTICE_MS),
  unarchiveWindowMs: Math.max(0, s.unarchiveWindowMs ?? DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS),
  maxArchivesPerSweep: Math.max(0, Math.floor(s.maxArchivesPerSweep ?? DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP)),
  intervalSec: s.intervalSec ?? DEFAULT_AUTO_ARCHIVE_INTERVAL_SEC,
});

function envBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  return ['0', 'false', 'off', 'no'].includes(v) ? false : ['1', 'true', 'on', 'yes'].includes(v) ? true : undefined;
}

function parseNonNegNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function resolveScaledMs(env: NodeJS.ProcessEnv, envKeys: readonly string[], cfgVal: unknown, unitMs: number, defaultMs: number, overrideMs?: number): number {
  let v = parseNonNegNumber(cfgVal);
  for (const key of envKeys) {
    const ev = parseNonNegNumber(env[key]);
    if (ev !== undefined) { v = ev; break; }
  }
  return v !== undefined ? Math.max(0, Math.round(v * unitMs)) : Math.max(0, overrideMs ?? defaultMs);
}

export function resolveAutoArchiveSettings(opts: { env?: NodeJS.ProcessEnv; config?: AutoArchiveConfig | undefined; defaults?: Partial<AutoArchiveSettings> } = {}): AutoArchiveSettings {
  const env = opts.env ?? process.env;
  const cfg = opts.config ?? {};
  const enabled = envBool(env.DEV_AUTO_ARCHIVE) ?? (typeof cfg.enabled === 'boolean' ? cfg.enabled : (opts.defaults?.enabled ?? true));
  const dryRun = envBool(env.DEV_AUTO_ARCHIVE_DRY_RUN) ?? (typeof cfg.dryRun === 'boolean' ? cfg.dryRun : (opts.defaults?.dryRun ?? false));
  const maxRaw = parseNonNegNumber(env.DEV_AUTO_ARCHIVE_MAX_PER_SWEEP) ?? parseNonNegNumber(cfg.maxArchivesPerSweep);
  const cfgInterval = cfg.intervalSec;
  return {
    enabled, dryRun,
    failureGraceMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_GRACE_MIN', 'DEV_AUTO_ARCHIVE_GRACE_MINUTES'], cfg.failureGraceMinutes, 60_000, DEFAULT_AUTO_ARCHIVE_GRACE_MS, opts.defaults?.failureGraceMs),
    mergedGraceMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_MERGED_GRACE_MIN', 'DEV_AUTO_ARCHIVE_MERGED_GRACE_MINUTES'], cfg.mergedGraceMinutes, 60_000, DEFAULT_AUTO_ARCHIVE_MERGED_GRACE_MS, opts.defaults?.mergedGraceMs),
    noPrGraceMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_NO_PR_GRACE_MIN', 'DEV_AUTO_ARCHIVE_NO_PR_GRACE_MINUTES'], cfg.noPrGraceMinutes, 60_000, DEFAULT_AUTO_ARCHIVE_NO_PR_GRACE_MS, opts.defaults?.noPrGraceMs),
    idleMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_IDLE_HOURS'], cfg.idleHours, 3_600_000, DEFAULT_AUTO_ARCHIVE_IDLE_MS, opts.defaults?.idleMs),
    unknownNoticeMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_UNKNOWN_NOTICE_HOURS'], cfg.unknownNoticeHours, 3_600_000, DEFAULT_AUTO_ARCHIVE_UNKNOWN_NOTICE_MS, opts.defaults?.unknownNoticeMs),
    unarchiveWindowMs: resolveScaledMs(env, ['DEV_AUTO_ARCHIVE_UNARCHIVE_WINDOW_DAYS'], cfg.unarchiveWindowDays, 86_400_000, DEFAULT_AUTO_ARCHIVE_UNARCHIVE_WINDOW_MS, opts.defaults?.unarchiveWindowMs),
    maxArchivesPerSweep: Math.max(0, maxRaw !== undefined ? Math.floor(maxRaw) : (opts.defaults?.maxArchivesPerSweep ?? DEFAULT_AUTO_ARCHIVE_MAX_PER_SWEEP)),
    intervalSec: typeof cfgInterval === 'number' && Number.isFinite(cfgInterval) && cfgInterval >= 15 ? Math.round(cfgInterval) : (opts.defaults?.intervalSec ?? DEFAULT_AUTO_ARCHIVE_INTERVAL_SEC),
  };
}

const REVIEW_TITLE_RE = /\breview\b|\breviewing\b|cross[- ]review|검토|리뷰|검수/i;
export const isReviewOnlyTitle = (title: string | undefined): boolean => Boolean(title && REVIEW_TITLE_RE.test(title));

export function prNeedsRework(pr: PrAutoArchiveInfo | undefined): boolean {
  if (!pr || pr.state === 'MERGED' || pr.state === 'CLOSED') return false;
  return Boolean(pr.needsRework || pr.changesRequested || (pr.newReviewCommentsAfterPush ?? 0) > 0 || pr.reviewDecision?.toUpperCase() === 'CHANGES_REQUESTED');
}

export function prNeedsUnarchive(pr: PrAutoArchiveInfo | undefined, archivedAtMs: number | undefined): boolean {
  if (!pr || pr.state !== 'OPEN' || archivedAtMs === undefined || !Number.isFinite(archivedAtMs) || !pr.latestReworkAt) return false;
  const feedbackMs = Date.parse(pr.latestReworkAt);
  if (!Number.isFinite(feedbackMs)) return false;
  const pushMs = pr.lastPushAt ? Date.parse(pr.lastPushAt) : NaN;
  return (!Number.isFinite(pushMs) || feedbackMs > pushMs) && feedbackMs > archivedAtMs;
}

export const isPrMergedClean = (pr: PrAutoArchiveInfo | undefined): boolean =>
  Boolean(pr && pr.state === 'MERGED' && (pr.pendingReviewRequests ?? 0) === 0 && !prNeedsRework(pr));

export const arePrsSettledClean = (prs: readonly PrAutoArchiveInfo[]): boolean =>
  prs.length > 0 && prs.every((pr) => (pr.state === 'MERGED' || pr.state === 'CLOSED') && (pr.pendingReviewRequests ?? 0) === 0 && !prNeedsRework(pr));

/** Inspects a session's `.ax-worktrees/<slug>` checkout using merged PR head SHA equivalence. */
export async function inspectMergedSessionWorktree(
  repoPath: string | undefined,
  prs: readonly PrAutoArchiveInfo[],
): Promise<WorktreeInspection | undefined> {
  if (!repoPath || !isAxWorktreePath(repoPath)) return undefined;
  const merged = prs.find((p) => p.state === 'MERGED' && p.headSha) ?? prs.find((p) => p.state === 'MERGED');
  if (!merged) return undefined;
  return inspectWorktree(repoPath, ...(merged.headSha ? [{ prHeadSha: merged.headSha }] : [{}]));
}

function prSettledAtMs(pr: PrAutoArchiveInfo): number | undefined {
  for (const raw of [pr.mergedAt, pr.updatedAt, pr.lastPushAt]) {
    if (raw && Number.isFinite(Date.parse(raw))) return Date.parse(raw);
  }
  return undefined;
}

export type AutoArchiveReasonKind = 'pr_merged' | 'pr_closed' | 'orchestration_failed' | 'review_only' | 'completed_no_pr' | 'idle_24h';
export interface AutoArchiveAction { sessionId: string; coordinatorId?: string; title: string; kind: AutoArchiveReasonKind; line: string; audit: Record<string, unknown>; }
export interface AutoUnarchiveAction { sessionId: string; coordinatorId?: string; title: string; line: string; audit: Record<string, unknown>; }
export interface AutoArchiveKept { sessionId: string; coordinatorId?: string; title: string; reasonKey: string; reason: string; }
export interface AutoArchiveUnknownNotice { sessionId: string; coordinatorId?: string; title: string; ghStatus: PrFeedbackFetchStatus; since: string; line: string; audit: Record<string, unknown>; }
export interface AutoArchiveTickResult { skipped?: boolean; dryRun: boolean; archived: AutoArchiveAction[]; unarchived: AutoUnarchiveAction[]; kept: AutoArchiveKept[]; unknownNotified?: string[]; summary?: string; }

export interface AutoArchiveSweeperDeps {
  listSessions: () => Promise<DevSessionSummary[]>;
  archivedSessionIds: () => Promise<ReadonlySet<string>>;
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>;
  archive: (sessionIds: string[], on: boolean) => Promise<void> | void;
  resolveArchived?: (sessionIds: readonly string[]) => Promise<void> | void;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void> | void;
  notifyCoordinator?: (coordinatorId: string, text: string) => Promise<void> | void;
  log?: (line: string) => void; now?: () => Date;
  getSettings?: () => AutoArchiveSettings;
  enabled?: boolean | (() => boolean); dryRun?: boolean | (() => boolean);
  failureGraceMs?: number; mergedGraceMs?: number; noPrGraceMs?: number; idleMs?: number;
  unarchiveWindowMs?: number; maxArchivesPerSweep?: number;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  prState?: AutoArchiveState; stateFile?: string; backoff?: GhBackoffTracker;
  accountOf?: (session: DevSessionSummary) => string | Promise<string>;
}

interface OrchRef { coordinator: DevSessionSummary; summary: NonNullable<DevSessionSummary['orchestration']>; task: DevOrchestrationTaskSummary; }

const localPart = (id: string) => (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id);
const sameSessionId = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
const isChildSession = (s: DevSessionSummary) => Boolean(s.parentId) && (s.source === undefined || s.source === 'studio');
const isMainSession = (s: DevSessionSummary, mainIds: ReadonlySet<string>) => s.projectMain === true || mainIds.has(s.id) || mainIds.has(localPart(s.id));
const hasOpenOwnerAsk = (s: DevSessionSummary) => (s.openAsks ?? 0) > 0 || s.latestAsk?.state === 'pending' || s.waiting?.kind === 'owner_ask';
const autoArchivePrs = (res: PrAutoArchiveFetchResult): PrAutoArchiveInfo[] => (Array.isArray(res.prs) && res.prs.length ? res.prs : res.pr ? [res.pr] : []);

function nonIdleReason(s: DevSessionSummary): { key: string; reason: string } | undefined {
  if (s.status !== 'idle') {
    return s.status === 'running' ? { key: 'running', reason: '실행 중' }
      : s.status === 'reviewing' ? { key: 'reviewing', reason: '검토 실행 중' }
        : { key: 'not_idle', reason: `상태: ${s.status}` };
  }
  if (s.queue?.length) return { key: 'queued', reason: `대기 중인 메시지 ${s.queue.length}개` };
  if (s.waiting) {
    const kind = s.waiting.kind === 'permission' ? '권한 승인 카드' : s.waiting.kind === 'proposal' ? '하위 세션 제안 카드' : '오너 질문 카드';
    return { key: 'waiting', reason: `${kind} 대기 중` };
  }
  if (hasOpenOwnerAsk(s)) return { key: 'open_ask', reason: '오너 질문 답변 대기 중' };
  if (s.usageLimit) return { key: 'usage_limit', reason: '사용 한도 대기 중' };
  if ((s.backgroundTasks ?? 0) > 0) return { key: 'background_tasks', reason: `백그라운드 작업 ${s.backgroundTasks}개 진행 중` };
  return undefined;
}

const hasLiveChildren = (s: DevSessionSummary, sessions: readonly DevSessionSummary[]) =>
  s.orchestration?.status === 'running'
  || sessions.some((c) => c.id !== s.id && c.parentId === s.id && (c.status === 'running' || c.status === 'reviewing' || (c.queue?.length ?? 0) > 0 || Boolean(c.waiting) || hasOpenOwnerAsk(c) || Boolean(c.usageLimit)));

function reportAtMs(ref: OrchRef): number | undefined {
  if (ref.summary.status === 'running') return undefined;
  const ms = Date.parse(ref.summary.completedAt ?? ref.coordinator.updatedAt ?? '');
  return Number.isFinite(ms) ? ms : undefined;
}
const isReported = (ref: OrchRef) => ref.summary.status !== 'running' && reportAtMs(ref) !== undefined;
const isReviewChild = (s: DevSessionSummary, refs: readonly OrchRef[]) =>
  s.workerRole === 'review' || isReviewOnlyTitle(s.title) || refs.some((r) => isReviewOnlyTitle(r.task.title));

export function autoArchivePrCacheTtlMs(result: PrAutoArchiveFetchResult): number {
  const prs = autoArchivePrs(result);
  if (!prs.length) return AUTO_ARCHIVE_PR_CACHE_TTL_NONE_MS;
  return prs.some((pr) => pr.state === 'OPEN') ? AUTO_ARCHIVE_PR_CACHE_TTL_OPEN_MS : AUTO_ARCHIVE_PR_CACHE_TTL_MERGED_MS;
}

interface PersistedUnknownState { since: number; notifiedAt?: number; }
interface PersistedAutoArchiveState {
  version: 1;
  prCache: Record<string, { at: number; result: PrAutoArchiveFetchResult }>;
  archivedAt: Record<string, number>;
  unknown?: Record<string, PersistedUnknownState>;
}

const capMap = <K, V>(m: Map<K, V>, max = 5_000) => {
  while (m.size > max) {
    const first = m.keys().next().value;
    if (first === undefined) break;
    m.delete(first);
  }
};

export class AutoArchiveState {
  private loaded?: Promise<void>;
  private readonly entries = new Map<string, { at: number; result: PrAutoArchiveFetchResult }>();
  private readonly archived = new Map<string, number>();
  private readonly unknown = new Map<string, PersistedUnknownState>();
  private readonly store: JsonFileStore<PersistedAutoArchiveState>;
  private dirty = false;

  constructor(file?: string) {
    this.store = new JsonFileStore<PersistedAutoArchiveState>(file, () => ({ version: 1, prCache: {}, archivedAt: {} }));
  }

  private async ensureLoaded(): Promise<void> {
    this.loaded ??= this.read();
    await this.loaded;
  }

  private async read(): Promise<void> {
    if (!this.store.file) return;
    const raw = await this.store.read() as Partial<PersistedAutoArchiveState>;
    if (raw.prCache && typeof raw.prCache === 'object') {
      for (const [id, entry] of Object.entries(raw.prCache)) {
        const e = entry as { at?: unknown; result?: unknown } | null;
        const res = e?.result as PrAutoArchiveFetchResult | undefined;
        if (id && typeof e?.at === 'number' && Number.isFinite(e.at) && res && typeof res === 'object' && res.ghStatus === 'ok') {
          this.entries.set(id, { at: e.at, result: res });
        }
      }
    }
    if (raw.archivedAt && typeof raw.archivedAt === 'object') {
      for (const [id, at] of Object.entries(raw.archivedAt)) if (id && typeof at === 'number' && Number.isFinite(at) && at > 0) this.archived.set(id, at);
    }
    if (raw.unknown && typeof raw.unknown === 'object') {
      for (const [id, u] of Object.entries(raw.unknown)) {
        const e = u as { since?: unknown; notifiedAt?: unknown } | null;
        if (!id || typeof e?.since !== 'number' || !Number.isFinite(e.since) || e.since <= 0) continue;
        const notifiedAt = typeof e.notifiedAt === 'number' && Number.isFinite(e.notifiedAt) && e.notifiedAt > 0 ? e.notifiedAt : undefined;
        this.unknown.set(id, { since: e.since, ...(notifiedAt ? { notifiedAt } : {}) });
      }
    }
  }

  async getPr(sessionId: string, nowMs: number): Promise<PrAutoArchiveFetchResult | undefined> {
    await this.ensureLoaded();
    const entry = this.entries.get(sessionId);
    return entry && entry.result.ghStatus === 'ok' && nowMs - entry.at < autoArchivePrCacheTtlMs(entry.result) ? entry.result : undefined;
  }
  async peekPr(sessionId: string): Promise<PrAutoArchiveFetchResult | undefined> { await this.ensureLoaded(); return this.entries.get(sessionId)?.result; }
  async recordPr(sessionId: string, result: PrAutoArchiveFetchResult, nowMs: number): Promise<void> {
    await this.ensureLoaded();
    if (result.ghStatus !== 'ok') return;
    this.entries.set(sessionId, { at: nowMs, result }); this.prune(nowMs); this.dirty = true;
  }
  async getArchivedAt(sessionId: string): Promise<number | undefined> { await this.ensureLoaded(); return this.archived.get(sessionId); }
  async markArchived(sessionId: string, at: number): Promise<void> { await this.ensureLoaded(); this.archived.set(sessionId, at); this.dirty = true; }
  async clearArchived(sessionId: string): Promise<void> { await this.ensureLoaded(); if (this.archived.delete(sessionId)) this.dirty = true; }
  async getUnknown(sessionId: string): Promise<PersistedUnknownState | undefined> { await this.ensureLoaded(); const c = this.unknown.get(sessionId); return c ? { ...c } : undefined; }
  async markUnknown(sessionId: string, atMs: number): Promise<PersistedUnknownState> {
    await this.ensureLoaded();
    const cur = this.unknown.get(sessionId);
    if (cur) return { ...cur };
    const next: PersistedUnknownState = { since: atMs };
    this.unknown.set(sessionId, next); this.prune(atMs); this.dirty = true;
    return { ...next };
  }
  async clearUnknown(sessionId: string): Promise<void> { await this.ensureLoaded(); if (this.unknown.delete(sessionId)) this.dirty = true; }
  async markUnknownNotified(sessionId: string, atMs: number): Promise<void> {
    await this.ensureLoaded();
    const cur = this.unknown.get(sessionId);
    if (cur) cur.notifiedAt = atMs; else this.unknown.set(sessionId, { since: atMs, notifiedAt: atMs });
    this.dirty = true;
  }

  async recordArchived(sessionIds: readonly string[], on: boolean, at: number): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    for (const id of sessionIds) {
      if (!id) continue;
      if (on) { this.archived.set(id, at); changed = true; }
      else if (this.archived.delete(id)) changed = true;
    }
    if (changed) { this.dirty = true; await this.flush(); }
  }

  private prune(nowMs: number): void {
    for (const [id, e] of this.entries) if (nowMs - e.at > 7 * 86_400_000) this.entries.delete(id);
    for (const [id, at] of this.archived) if (nowMs - at > 30 * 86_400_000) this.archived.delete(id);
    for (const [id, u] of this.unknown) if (nowMs - u.since > 30 * 86_400_000) this.unknown.delete(id);
    capMap(this.entries); capMap(this.archived); capMap(this.unknown);
  }

  async flush(): Promise<void> {
    await this.ensureLoaded();
    if (!this.store.file || !this.dirty) return;
    this.dirty = false;
    await this.store.write({
      version: 1,
      prCache: Object.fromEntries(this.entries),
      archivedAt: Object.fromEntries(this.archived),
      ...(this.unknown.size ? { unknown: Object.fromEntries(this.unknown) } : {}),
    }, { swallowErrors: true });
  }
}

interface AutoArchivePlan {
  archived: AutoArchiveAction[]; unarchived: AutoUnarchiveAction[]; kept: AutoArchiveKept[]; unknownNotices: AutoArchiveUnknownNotice[];
}

async function planAutoArchive(args: {
  sessions: readonly DevSessionSummary[]; archived: ReadonlySet<string>; mainIds: ReadonlySet<string>;
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>; nowMs: number;
  settings: NormalizedAutoArchiveSettings; state: AutoArchiveState; backoff: GhBackoffTracker;
  accountOf?: (session: DevSessionSummary) => string | Promise<string>;
  scopeCoordinatorId?: string; olderThanMinutes?: number;
}): Promise<AutoArchivePlan> {
  const { sessions, archived, mainIds, nowMs, settings, state: prState, backoff } = args;
  const prCache = new Map<string, PrAutoArchiveFetchResult>();
  const sweepBlocked = new Map<string, PrFeedbackFetchStatus>();
  const accountOf = async (s: DevSessionSummary): Promise<string> => {
    if (args.accountOf) { try { const acc = await args.accountOf(s); if (acc) return acc; } catch { /* fallback */ } }
    return resolveGhAccount({ session: s });
  };
  const cacheKeyFor = (account: string, sessionId: string) => (account === DEFAULT_GH_ACCOUNT ? sessionId : `${account}::${sessionId}`);
  const backoffKeyFor = (account: string) => accountQualifiedKey(AUTO_ARCHIVE_GH_BACKOFF_KEY, account);

  const fetchFor = async (s: DevSessionSummary, account: string): Promise<PrAutoArchiveFetchResult> => {
    const cacheKey = cacheKeyFor(account, s.id);
    const hit = prCache.get(cacheKey);
    if (hit) return hit;
    const cached = await prState.getPr(cacheKey, nowMs);
    if (cached) { prCache.set(cacheKey, cached); return cached; }
    const blockedStatus = sweepBlocked.get(account) ?? (backoff.isBackedOff(backoffKeyFor(account), nowMs) ? (backoff.stateOf(backoffKeyFor(account))?.reason ?? 'rate_limited') : undefined);
    if (blockedStatus) { const b: PrAutoArchiveFetchResult = { ghStatus: blockedStatus }; prCache.set(cacheKey, b); return b; }
    const res = await args.fetchPr(s.id).catch((): PrAutoArchiveFetchResult => ({ ghStatus: 'error' }));
    if (res.ghStatus === 'rate_limited' || res.ghStatus === 'unauthenticated') {
      sweepBlocked.set(account, res.ghStatus);
      backoff.recordFailure(backoffKeyFor(account), res.ghStatus, nowMs, res.retryAfterMs);
    } else if (res.ghStatus === 'ok') {
      backoff.recordOk(backoffKeyFor(account));
      await prState.recordPr(cacheKey, res, nowMs);
    }
    prCache.set(cacheKey, res);
    return res;
  };

  const allRefs: OrchRef[] = [];
  for (const s of sessions) {
    if (!s.orchestration?.tasks?.length) continue;
    for (const task of s.orchestration.tasks) if (task.workerSessionId) allRefs.push({ coordinator: s, summary: s.orchestration, task });
  }
  const refsFor = (id: string) => {
    const exact = allRefs.filter((r) => r.task.workerSessionId === id);
    return exact.length ? exact : allRefs.filter((r) => sameSessionId(r.task.workerSessionId!, id));
  };

  const archivedActions: AutoArchiveAction[] = [];
  const unarchivedActions: AutoUnarchiveAction[] = [];
  const kept: AutoArchiveKept[] = [];
  const unknownNotices: AutoArchiveUnknownNotice[] = [];

  if (!args.scopeCoordinatorId) {
    for (const s of sessions) {
      if (!isChildSession(s) || !archived.has(s.id) || isMainSession(s, mainIds)) continue;
      const account = await accountOf(s);
      const archivedAt = await prState.getArchivedAt(s.id);
      const sessionUpdatedMs = Date.parse(s.updatedAt);
      const archivedBaselineMs = archivedAt ?? (Number.isFinite(sessionUpdatedMs) ? sessionUpdatedMs : undefined);
      const archivedRecently = archivedAt !== undefined
        ? nowMs - archivedAt <= settings.unarchiveWindowMs
        : Number.isFinite(sessionUpdatedMs) && nowMs - sessionUpdatedMs <= settings.unarchiveWindowMs;
      if (!archivedRecently) {
        const cached = await prState.peekPr(cacheKeyFor(account, s.id));
        const recentPr = cached && autoArchivePrs(cached).some((pr) =>
          [pr.updatedAt, pr.lastPushAt, pr.mergedAt].some((raw) => raw && Number.isFinite(Date.parse(raw)) && nowMs - Date.parse(raw) <= settings.unarchiveWindowMs));
        if (!recentPr) continue;
      }
      const res = await fetchFor(s, account);
      if (res.ghStatus !== 'ok') continue;
      const pr = autoArchivePrs(res).find((p) => prNeedsUnarchive(p, archivedBaselineMs));
      if (!pr) continue;
      const title = clip(s.title || s.id, 80);
      unarchivedActions.push({
        sessionId: s.id, ...(s.parentId ? { coordinatorId: s.parentId } : {}), title,
        line: `"${title}" (${s.id}) — PR #${pr.number}에 새 리뷰 피드백이 있어 보관을 해제했어요`,
        audit: {
          sessionId: s.id, ...(s.parentId ? { coordinatorId: s.parentId } : {}), title,
          reason: 'new_review_feedback', prNumber: pr.number, ...(pr.url ? { prUrl: pr.url } : {}),
          changesRequested: prNeedsRework(pr),
          ...(pr.latestReworkAt ? { feedbackAt: pr.latestReworkAt } : {}),
          ...(archivedBaselineMs !== undefined ? { archivedAt: new Date(archivedBaselineMs).toISOString() } : {}),
        },
      });
    }
  }

  const candidates = sessions.filter((s) =>
    isChildSession(s) && !archived.has(s.id) && (!args.scopeCoordinatorId || (Boolean(s.parentId) && sameSessionId(s.parentId!, args.scopeCoordinatorId))));
  const olderThanMs = args.olderThanMinutes !== undefined ? Math.max(0, args.olderThanMinutes) * 60_000 : undefined;
  const [graceMin, mergedGraceMin, noPrGraceMin, idleHours] = [
    Math.round(settings.failureGraceMs / 60_000),
    Math.round(settings.mergedGraceMs / 60_000),
    Math.round(settings.noPrGraceMs / 60_000),
    Math.round((settings.idleMs / 3_600_000) * 10) / 10,
  ];

  for (const s of candidates) {
    const title = clip(s.title || s.id, 80);
    const parentId = s.parentId;
    const keep = (reasonKey: string, reason: string) => kept.push({ sessionId: s.id, ...(parentId ? { coordinatorId: parentId } : {}), title, reasonKey, reason });
    const makeBase = (kind: AutoArchiveReasonKind, line: string, extra: Record<string, unknown>, coordId = parentId): AutoArchiveAction => ({
      sessionId: s.id, ...(coordId ? { coordinatorId: coordId } : {}), title, kind, line,
      audit: { sessionId: s.id, ...(coordId ? { coordinatorId: coordId } : {}), title, reasonKind: kind, ...extra },
    });

    if (isMainSession(s, mainIds)) { if (args.scopeCoordinatorId) keep('project_main', '프로젝트 메인 세션'); continue; }
    const notIdle = nonIdleReason(s);
    if (notIdle) { keep(notIdle.key, notIdle.reason); continue; }
    if (hasLiveChildren(s, sessions)) { keep('live_children', '실행 중이거나 대기 중인 하위 세션이 있음'); continue; }

    const res = await fetchFor(s, await accountOf(s));
    const prs = autoArchivePrs(res);
    if (res.ghStatus !== 'ok' && !res.skipped) {
      keep('pr_state_unknown', `PR 상태를 확인할 수 없음 (${res.ghStatus})`);
      const unknown = await prState.markUnknown(s.id, nowMs);
      if (nowMs - unknown.since >= settings.unknownNoticeMs && unknown.notifiedAt === undefined && parentId) {
        const hours = Math.round((settings.unknownNoticeMs / 3_600_000) * 10) / 10;
        const sinceIso = new Date(unknown.since).toISOString();
        unknownNotices.push({
          sessionId: s.id, coordinatorId: parentId, title, ghStatus: res.ghStatus, since: sinceIso,
          line: `"${title}" (${s.id}) — ${hours}시간 이상 PR 상태를 확인할 수 없음: gh 자격으로 PR을 읽지 못함 (${res.ghStatus})`,
          audit: { sessionId: s.id, coordinatorId: parentId, title, reason: 'pr_state_unknown', ghStatus: res.ghStatus, unknownSince: sinceIso, thresholdMs: settings.unknownNoticeMs },
        });
      }
      continue;
    }
    if (res.ghStatus === 'ok' || res.skipped) await prState.clearUnknown(s.id);
    const reworkPr = prs.find(prNeedsRework);
    if (reworkPr) { keep('pr_needs_rework', `PR #${reworkPr.number} 리뷰 수정 필요`); continue; }
    const openPr = prs.find((p) => p.state === 'OPEN');
    if (openPr) { keep('pr_open', `열린 PR #${openPr.number} 있음`); continue; }

    const lastActivity = Date.parse(s.updatedAt);
    const lastActivityMs = Number.isFinite(lastActivity) ? lastActivity : undefined;
    if (olderThanMs !== undefined && lastActivityMs !== undefined && nowMs - lastActivityMs < olderThanMs) {
      keep('too_recent', `최근 ${args.olderThanMinutes}분 내 활동 있음`); continue;
    }

    if (prs.length > 0) {
      if (!arePrsSettledClean(prs)) { keep('pr_pending_review', 'PR 리뷰 요청 대기 중'); continue; }
      const anchor = Math.max(Math.max(...prs.map((p) => prSettledAtMs(p) ?? 0)), lastActivityMs ?? 0);
      if (nowMs - anchor < settings.mergedGraceMs) { keep('pr_settled_grace', `PR 머지/종료 후 ${mergedGraceMin}분 유예 대기 중`); continue; }
      const allMerged = prs.every((p) => p.state === 'MERGED');
      const wtInfo = allMerged ? await inspectMergedSessionWorktree(s.repoPath, prs) : undefined;
      if (wtInfo?.exists && wtInfo.unpushed) {
        keep('worktree_unpushed', 'PR 머지 이후 로컬 워크트리에 미푸시 커밋이 남아 있음');
        continue;
      }
      const nums = prs.map((p) => `#${p.number}`).join(', ');
      const verb = allMerged ? '머지' : prs.every((p) => p.state === 'CLOSED') ? '닫힘' : '머지/닫힘';
      const first = prs[0]!;
      archivedActions.push(makeBase(allMerged ? 'pr_merged' : 'pr_closed', `"${title}" (${s.id}) — PR ${nums} ${verb} 완료, 미해결 리뷰·새 리뷰 의견 없음`, {
        prNumber: first.number, ...(prs.length > 1 ? { prNumbers: prs.map((p) => p.number) } : {}),
        ...(first.url ? { prUrl: first.url } : {}), ...(allMerged && first.mergedAt ? { mergedAt: first.mergedAt } : {}),
        prStates: prs.map((p) => p.state),
        ...(wtInfo?.exists ? { worktreeSafeToClean: !wtInfo.dirty && !wtInfo.unpushed, worktreeMergeEquivalent: wtInfo.mergeEquivalent === true } : {}),
      }));
      continue;
    }

    const refs = refsFor(s.id);
    const failedRef = refs.find((r) => r.task.status === 'failed' || r.task.status === 'blocked');
    if (failedRef) {
      if (!isReported(failedRef) || nowMs - reportAtMs(failedRef)! < settings.failureGraceMs) {
        keep('failed_grace', `실패 작업 집계 보고 후 ${graceMin}분 유예 대기 중`); continue;
      }
      const t = failedRef.task;
      archivedActions.push(makeBase(
        'orchestration_failed',
        `"${title}" (${s.id}) — 오케스트레이션 작업 ${t.id} ${t.status === 'failed' ? '실패' : '중지·차단'}, 집계 보고 후 ${graceMin}분 경과${t.error ? ` (${clip(t.error, 120)})` : ''}`,
        { taskId: t.id, taskStatus: t.status, runId: failedRef.summary.runId, runStatus: failedRef.summary.status, reportAt: failedRef.summary.completedAt ?? failedRef.coordinator.updatedAt, ...(t.error ? { error: clip(t.error, 200) } : {}) },
        failedRef.coordinator.id || parentId,
      ));
      continue;
    }

    const activeRef = refs.find((r) => r.task.status !== 'completed');
    if (activeRef || refs.some((r) => r.task.status === 'completed' && !isReported(r))) {
      const t = (activeRef ?? refs.find((r) => r.task.status === 'completed'))!.task;
      keep('orchestration_active', `오케스트레이션 작업 ${t.id} 진행 중`); continue;
    }

    const completedRef = refs.find((r) => r.task.status === 'completed');
    const completed = Boolean(completedRef) || (refs.length === 0 && s.lastTurnStatus !== 'error' && s.lastTurnStatus !== 'stopped');
    if (completed) {
      const reportTimes = [lastActivityMs, completedRef ? reportAtMs(completedRef) : undefined].filter((n): n is number => n !== undefined);
      const reportAt = reportTimes.length ? Math.max(...reportTimes) : undefined;
      if (reportAt !== undefined) {
        if (nowMs - reportAt >= settings.noPrGraceMs) {
          const review = isReviewChild(s, refs);
          archivedActions.push(makeBase(
            review ? 'review_only' : 'completed_no_pr',
            `"${title}" (${s.id}) — ${review ? '교차 검토 완료' : '완료'}·보고 후 ${noPrGraceMin}분 경과 (자체 PR 없음)`,
            {
              ...(completedRef ? { taskId: completedRef.task.id, runId: completedRef.summary.runId } : {}),
              ...(completedRef?.task.deps.length ? { deps: completedRef.task.deps } : {}),
              reportAt: new Date(reportAt).toISOString(),
            },
          ));
        } else {
          keep('completed_no_pr_grace', `완료·보고 후 ${Math.max(0, Math.round((nowMs - reportAt) / 60_000))}분 경과, ${noPrGraceMin}분 유예 대기 중 (자체 PR 없음)`);
        }
        continue;
      }
    }

    if (lastActivityMs !== undefined && nowMs - lastActivityMs >= settings.idleMs) {
      archivedActions.push(makeBase('idle_24h', `"${title}" (${s.id}) — ${idleHours}시간 이상 활동 없음, 열린 PR 없음`, { lastActivityAt: s.updatedAt, idleHours }));
      continue;
    }
    keep('idle_recent', completed ? `완료 후 활동 없음 (${idleHours}시간 미만)` : `최근 활동 있음 (${idleHours}시간 미만)`);
  }

  return { archived: archivedActions, unarchived: unarchivedActions, kept, unknownNotices };
}

function groupByCoordinator<T extends { coordinatorId?: string }>(items: readonly T[]): Map<string, T[]> {
  const byCoord = new Map<string, T[]>();
  for (const item of items) {
    if (!item.coordinatorId) continue;
    const list = byCoord.get(item.coordinatorId) ?? [];
    list.push(item);
    byCoord.set(item.coordinatorId, list);
  }
  return byCoord;
}

export function formatAutoArchiveSweepSummary(opts: { archived: number; unarchived: number; kept: readonly AutoArchiveKept[]; dryRun?: boolean; wouldArchive?: number }): string {
  const counts = new Map<string, number>();
  for (const k of opts.kept) counts.set(k.reasonKey, (counts.get(k.reasonKey) ?? 0) + 1);
  const reasons = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k}=${n}`).join(', ') || 'none';
  const dry = opts.dryRun ? ` (dry-run, would_archive ${opts.wouldArchive ?? opts.archived})` : '';
  return `[dev-studio] auto-archive sweep summary: archived ${opts.archived}${dry}, kept ${opts.kept.length} (${reasons}), unarchived ${opts.unarchived}`;
}

export class AutoArchiveSweeper {
  private readonly flight = new SingleFlight<AutoArchiveTickResult>();
  private readonly prState: AutoArchiveState;
  private readonly backoff: GhBackoffTracker;

  constructor(private readonly deps: AutoArchiveSweeperDeps) {
    this.prState = deps.prState ?? new AutoArchiveState(deps.stateFile);
    this.backoff = deps.backoff ?? new GhBackoffTracker();
  }

  private settings(): NormalizedAutoArchiveSettings {
    if (this.deps.getSettings) return normalizeSettings(this.deps.getSettings());
    const envResolved = resolveAutoArchiveSettings({ env: process.env });
    return normalizeSettings({
      enabled: typeof this.deps.enabled === 'function' ? this.deps.enabled() : (this.deps.enabled ?? envResolved.enabled),
      dryRun: typeof this.deps.dryRun === 'function' ? this.deps.dryRun() : (this.deps.dryRun ?? envResolved.dryRun),
      failureGraceMs: this.deps.failureGraceMs ?? envResolved.failureGraceMs,
      mergedGraceMs: this.deps.mergedGraceMs ?? envResolved.mergedGraceMs,
      noPrGraceMs: this.deps.noPrGraceMs ?? envResolved.noPrGraceMs,
      idleMs: this.deps.idleMs ?? envResolved.idleMs,
      unarchiveWindowMs: this.deps.unarchiveWindowMs ?? envResolved.unarchiveWindowMs,
      maxArchivesPerSweep: this.deps.maxArchivesPerSweep ?? envResolved.maxArchivesPerSweep,
      intervalSec: envResolved.intervalSec,
    });
  }

  tick(): Promise<AutoArchiveTickResult> { return this.flight.run(() => this.runTick()); }

  private async runTick(): Promise<AutoArchiveTickResult> {
    const settings = this.settings();
    if (!settings.enabled) return { skipped: true, dryRun: settings.dryRun, archived: [], unarchived: [], kept: [] };
    const log = this.deps.log ?? ((line: string) => console.log(line));
    const nowMs = (this.deps.now?.() ?? new Date()).getTime();
    const [sessions, archived, mainIds] = await Promise.all([
      this.deps.listSessions(),
      this.deps.archivedSessionIds(),
      this.deps.mainSessionIds ? Promise.resolve(this.deps.mainSessionIds()) : Promise.resolve(new Set<string>()),
    ]);
    const plan = await planAutoArchive({ sessions, archived, mainIds, fetchPr: this.deps.fetchPr, nowMs, settings, state: this.prState, backoff: this.backoff, ...(this.deps.accountOf ? { accountOf: this.deps.accountOf } : {}) });

    const cap = settings.maxArchivesPerSweep;
    const archivedActions = plan.archived.slice(0, cap);
    const cappedKept: AutoArchiveKept[] = plan.archived.slice(cap).map((a) => ({
      sessionId: a.sessionId, ...(a.coordinatorId ? { coordinatorId: a.coordinatorId } : {}), title: a.title,
      reasonKey: 'archive_cap', reason: `스윕당 보관 상한(${cap}개)으로 다음 스윕 대기`,
    }));
    const kept = cappedKept.length ? [...plan.kept, ...cappedKept] : plan.kept;
    const unarchivedActions = plan.unarchived;

    if (settings.dryRun) {
      for (const a of unarchivedActions) log(`[dev-studio] auto-archive dry-run: would unarchive ${a.sessionId} (${a.title}) — ${a.line}`);
      for (const a of archivedActions) log(`[dev-studio] auto-archive dry-run: would archive ${a.sessionId} (${a.title}) — ${a.kind}`);
      for (const n of plan.unknownNotices) log(`[dev-studio] auto-archive dry-run: would notify ${n.coordinatorId} about unknown PR state ${n.sessionId} (${n.title}) — ${n.ghStatus}`);
      await this.prState.flush();
      const summary = formatAutoArchiveSweepSummary({ archived: 0, unarchived: 0, kept, dryRun: true, wouldArchive: archivedActions.length });
      log(summary);
      return { dryRun: true, archived: archivedActions, unarchived: unarchivedActions, kept, summary };
    }

    const applyBatch = async <T extends { sessionId: string; coordinatorId?: string; title: string; line: string; audit: Record<string, unknown> }>(
      actions: readonly T[], on: boolean, auditKind: string, header: string, logLine: (a: T) => string,
    ): Promise<number> => {
      if (!actions.length) return 0;
      const ids = [...new Set(actions.map((a) => a.sessionId))];
      try {
        await this.deps.archive(ids, on);
        for (const a of actions) {
          if (on) await this.prState.markArchived(a.sessionId, nowMs); else await this.prState.clearArchived(a.sessionId);
          await Promise.resolve(this.deps.audit?.(auditKind, a.sessionId, a.audit)).catch(() => undefined);
          log(logLine(a));
        }
        if (on) await Promise.resolve(this.deps.resolveArchived?.(ids)).catch(() => undefined);
        await this.notifyGroups(actions, header);
        return actions.length;
      } catch (e) { log(`[dev-studio] ${on ? 'auto-archive' : 'auto-unarchive'} failed: ${(e as Error)?.message ?? e}`); return 0; }
    };

    const appliedUnarchived = await applyBatch(unarchivedActions, false, 'devstudio.auto_unarchive', '[자동 보관 해제] 리뷰 피드백이 들어온 하위 세션의 보관을 해제했어요:', (a) => `[dev-studio] auto-unarchive ${a.sessionId} (${a.title}) — new review feedback`);
    const unknownNotified = await this.notifyUnknown(plan.unknownNotices, settings, nowMs, log);
    const appliedArchived = await applyBatch(archivedActions, true, 'devstudio.auto_archive', '[자동 보관] 하위 세션을 자동 보관했어요(되돌릴 수 있어요):', (a) => `[dev-studio] auto-archive ${a.sessionId} (${a.title}) — ${a.kind}`);

    await this.prState.flush();
    const summary = formatAutoArchiveSweepSummary({ archived: appliedArchived, unarchived: appliedUnarchived, kept });
    log(summary);
    return { dryRun: false, archived: archivedActions, unarchived: unarchivedActions, kept, ...(unknownNotified.length ? { unknownNotified } : {}), summary };
  }

  private async notifyUnknown(notices: readonly AutoArchiveUnknownNotice[], settings: NormalizedAutoArchiveSettings, nowMs: number, log: (line: string) => void): Promise<string[]> {
    if (!notices.length || !this.deps.notifyCoordinator) return [];
    const notified: string[] = [];
    const hours = Math.round((settings.unknownNoticeMs / 3_600_000) * 10) / 10;
    for (const [coordinatorId, list] of groupByCoordinator(notices)) {
      const text = `[자동 보관 알림] ${hours}시간 이상 PR 상태를 확인하지 못한 하위 세션이 있어요 (gh 자격으로 PR을 읽지 못함):\n${list.map((n) => `- ${oneLine(n.line)}`).join('\n')}`;
      try { await Promise.resolve(this.deps.notifyCoordinator(coordinatorId, text)); }
      catch (e) { log(`[dev-studio] auto-archive unknown notice failed for ${coordinatorId}: ${(e as Error)?.message ?? e}`); continue; }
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
    for (const [coordinatorId, list] of groupByCoordinator(actions)) {
      await Promise.resolve(this.deps.notifyCoordinator(coordinatorId, `${header}\n${list.map((a) => `- ${oneLine(a.line)}`).join('\n')}`)).catch(() => undefined);
    }
  }
}

export interface CleanupChildrenEntry { sessionId: string; coordinatorId?: string; title: string; action: 'archived' | 'would_archive' | 'kept'; reasonKey?: string; reason: string; kind?: AutoArchiveReasonKind; line?: string; }
export interface CleanupChildrenResult { coordinatorId: string; dryRun: boolean; archived: CleanupChildrenEntry[]; kept: CleanupChildrenEntry[]; summary: string; }

export function formatCleanupChildrenText(result: Pick<CleanupChildrenResult, 'dryRun' | 'archived' | 'kept'>): string {
  const head = `[하위 세션 정리${result.dryRun ? ' · 드라이런' : ''}] 보관 ${result.archived.length}개, 유지 ${result.kept.length}개`;
  if (!result.archived.length && !result.kept.length) return `${head}\n정리할 하위 세션이 없어요.`;
  return [
    head,
    ...(result.archived.length ? [result.dryRun ? '보관 예정:' : '보관함:', ...result.archived.map((a) => `- ${a.line ?? `"${a.title}" (${a.sessionId}) — ${a.reason}`}`)] : []),
    ...(result.kept.length ? ['유지:', ...result.kept.map((k) => `- "${k.title}" (${k.sessionId}) — ${k.reason}`)] : []),
  ].join('\n');
}

export async function cleanupChildrenForCoordinator(opts: {
  sessionId: string; dryRun?: boolean; olderThanMinutes?: number;
  listSessions: () => Promise<DevSessionSummary[]>; archivedSessionIds: () => Promise<ReadonlySet<string>>;
  fetchPr: (sessionId: string) => Promise<PrAutoArchiveFetchResult>; archive: (sessionIds: string[], on: boolean) => Promise<void> | void;
  resolveArchived?: (sessionIds: readonly string[]) => Promise<void> | void;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void> | void;
  log?: (line: string) => void; now?: () => Date; getSettings: () => AutoArchiveSettings;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  prState?: AutoArchiveState; backoff?: GhBackoffTracker;
}): Promise<CleanupChildrenResult> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const dryRun = opts.dryRun === true;
  const nowMs = (opts.now?.() ?? new Date()).getTime();
  const [sessions, archived, mainIds] = await Promise.all([
    opts.listSessions(), opts.archivedSessionIds(),
    opts.mainSessionIds ? Promise.resolve(opts.mainSessionIds()) : Promise.resolve(new Set<string>()),
  ]);
  const prState = opts.prState ?? new AutoArchiveState();
  const plan = await planAutoArchive({
    sessions, archived, mainIds, fetchPr: opts.fetchPr, nowMs, settings: normalizeSettings(opts.getSettings()),
    state: prState, backoff: opts.backoff ?? new GhBackoffTracker(), scopeCoordinatorId: opts.sessionId,
    ...(opts.olderThanMinutes !== undefined ? { olderThanMinutes: Math.max(0, opts.olderThanMinutes) } : {}),
  });

  if (!dryRun && plan.archived.length) {
    const ids = [...new Set(plan.archived.map((a) => a.sessionId))];
    await opts.archive(ids, true);
    for (const a of plan.archived) {
      await prState.markArchived(a.sessionId, nowMs);
      await Promise.resolve(opts.audit?.('devstudio.auto_archive', a.sessionId, { ...a.audit, trigger: 'cleanup_children', actorSessionId: opts.sessionId })).catch(() => undefined);
      log(`[dev-studio] cleanup_children archived ${a.sessionId} (${a.title}) — ${a.kind}`);
    }
    await Promise.resolve(opts.resolveArchived?.(ids)).catch(() => undefined);
  } else if (dryRun) {
    for (const a of plan.archived) log(`[dev-studio] cleanup_children dry-run: would archive ${a.sessionId} (${a.title}) — ${a.kind}`);
  }
  await prState.flush();

  const archivedEntries: CleanupChildrenEntry[] = plan.archived.map((a) => ({
    sessionId: a.sessionId, ...(a.coordinatorId ? { coordinatorId: a.coordinatorId } : {}), title: a.title,
    action: dryRun ? 'would_archive' : 'archived', reason: a.line, kind: a.kind, line: a.line,
  }));
  const keptEntries: CleanupChildrenEntry[] = plan.kept.map((k) => ({
    sessionId: k.sessionId, ...(k.coordinatorId ? { coordinatorId: k.coordinatorId } : {}), title: k.title,
    action: 'kept', reasonKey: k.reasonKey, reason: k.reason,
  }));
  const base = { dryRun, archived: archivedEntries, kept: keptEntries };
  log(formatAutoArchiveSweepSummary({ archived: archivedEntries.length, unarchived: 0, kept: plan.kept, ...(dryRun ? { dryRun: true, wouldArchive: archivedEntries.length } : {}) }));
  return { coordinatorId: opts.sessionId, ...base, summary: formatCleanupChildrenText(base) };
}

export interface LiveAutoArchiveHubLike {
  prAutoArchive(sessionId: string): Promise<PrAutoArchiveFetchResult>;
  archivedSessionIds(): Promise<ReadonlySet<string>>;
  autoArchiveSessions?(): Promise<DevSessionSummary[]>;
  list?(q: Record<string, unknown>): Promise<{ sessions: DevSessionSummary[] }>;
  resolveArchivedSessions?(sessionIds: readonly string[]): Promise<void>;
  message?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function createLiveAutoArchive(opts: {
  hub: LiveAutoArchiveHubLike; store: { update(body: Record<string, unknown>): Promise<unknown> };
  getSettings: () => AutoArchiveSettings;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
  log?: (line: string) => void; now?: () => Date; listSessions?: () => Promise<DevSessionSummary[]>;
  notifyCoordinator?: (coordinatorId: string, text: string) => Promise<void>;
  mainSessionIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  stateFile?: string; prState?: AutoArchiveState; backoff?: GhBackoffTracker;
}): AutoArchiveSweeper {
  return new AutoArchiveSweeper({
    listSessions: opts.listSessions ?? (async () => (
      typeof opts.hub.autoArchiveSessions === 'function' ? opts.hub.autoArchiveSessions()
        : typeof opts.hub.list === 'function' ? (await opts.hub.list({ all: true, hidden: true, headless: true })).sessions : []
    )),
    archivedSessionIds: () => opts.hub.archivedSessionIds(),
    fetchPr: (sessionId) => opts.hub.prAutoArchive(sessionId),
    archive: async (sessionIds, on) => { await opts.store.update({ op: 'archive', sessionIds, on }); },
    resolveArchived: opts.hub.resolveArchivedSessions ? (ids) => opts.hub.resolveArchivedSessions!(ids) : undefined,
    audit: opts.audit,
    notifyCoordinator: opts.notifyCoordinator ?? (opts.hub.message ? async (coordinatorId, text) => { await opts.hub.message!({ toSessionId: coordinatorId, text, run: false, fromTitle: 'AX 자동 보관' }); } : undefined),
    log: opts.log ?? ((line: string) => console.log(line)),
    now: opts.now, getSettings: opts.getSettings, mainSessionIds: opts.mainSessionIds,
    ...(opts.prState ? { prState: opts.prState } : {}),
    ...(opts.stateFile ? { stateFile: opts.stateFile } : {}),
    ...(opts.backoff ? { backoff: opts.backoff } : {}),
  });
}
