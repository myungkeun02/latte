/**
 * PR CI completion watcher & session wake for Dev Studio.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { classifyGhError, fenceExternalText, GhBackoffTracker, type PrFeedbackFetchStatus } from './pr-feedback.js';
import { defaultGhRunner, parseGithubPrRef, type GhRunner } from './prs.js';
import { accountQualifiedKey, GhCredentialStore, resolveGhAccount, resolveGhEnv, type GhCredential, type GhCredentialResolverOptions } from './gh-credentials.js';
import { GH_UNAUTH_ERROR, isSafeGhSegment, maskGhError, parseCheckItems, resolveGhExecOpts } from './internal/gh-client.js';
import { JsonFileStore, lruSet, oneLine, str } from './internal/json-store.js';
import { SingleFlight } from './internal/poll-loop.js';
import type { DevCiWaitSummary, DevPRCheckItem } from './types.js';

export const GH_PR_CI_FIELDS = 'state,url,headRefOid,statusCheckRollup';
export const DEFAULT_NO_CHECKS_GRACE_MS = 10 * 60_000;
export const DEFAULT_CI_WAIT_TIMEOUT_MS = 3 * 60 * 60_000;
export const DEFAULT_CI_CACHE_TTL_MS = 45_000;
export const DEFAULT_AUTO_REWAKE_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_POLL_BASE_MS = 60_000;
export const DEFAULT_MAX_GH_REQUESTS_PER_HOUR = 600;
export const MAX_WAITS_PER_SESSION = 20;
export const MAX_TOTAL_WAITS = 200;
const MAX_TOMBSTONES = 500;
const MAX_PR_NUMBER = 999_999_999;

export function adaptiveCiPollIntervalMs(uniquePrCount: number, opts: { baseIntervalMs?: number; maxRequestsPerHour?: number } = {}): number {
  const base = Math.max(0, opts.baseIntervalMs ?? DEFAULT_POLL_BASE_MS);
  if (base === 0 || uniquePrCount <= 10) return base;
  return Math.max(base, Math.ceil((uniquePrCount * 3_600_000) / Math.max(60, opts.maxRequestsPerHour ?? DEFAULT_MAX_GH_REQUESTS_PER_HOUR)));
}

export interface PersistedCiWait extends DevCiWaitSummary {
  sessionId: string; to?: string; headSha?: string; noChecksSince?: string; observedOpen?: boolean;
}
interface PersistedCiWaitsFile { version: 1; waits: PersistedCiWait[]; tombstones?: Record<string, string>; }
export interface PrCiSnapshot {
  state: 'OPEN' | 'CLOSED' | 'MERGED'; url?: string; headSha?: string;
  total: number; passed: number; failed: number; pending: number;
  failedChecks: string[]; pendingChecks: string[]; items: DevPRCheckItem[];
}
export interface PrCiFetchResult { snapshot?: PrCiSnapshot; ghStatus: PrFeedbackFetchStatus; retryAfterMs?: number; error?: string; }
export type CiWakeOutcome =
  | { kind: 'success'; passed: number; total: number }
  | { kind: 'failure'; failedChecks: string[]; passed: number; total: number }
  | { kind: 'no_checks' } | { kind: 'merged' } | { kind: 'closed' }
  | { kind: 'timeout'; pendingCount: number; pendingChecks?: string[] };

export interface RegisterCiWaitInput { sessionId: string; prNumber: number; repo: string; prUrl?: string; note?: string; source?: 'tool' | 'auto'; to?: string; }
export interface DetectedCiWait { prNumber: number; repo?: string; prUrl?: string; note?: string; }
export interface CiWakeSessionPayload { wakeId: string; messageText: string; wakeText: string; to?: string; }
export interface CiWakeTickResult { checked: number; woken: string[]; timedOut: string[]; dropped?: string[]; rateLimited: boolean; remaining: number; }
export interface CiWakeWatcherDeps {
  stateFile: string;
  wakeSession: (sessionId: string, payload: CiWakeSessionPayload) => Promise<boolean>;
  fetchPrCi?: (repo: string, prNumber: number, ctx?: { sessionId?: string; account?: string }) => Promise<PrCiFetchResult>;
  gh?: GhRunner; ghCwd?: string;
  accountOf?: (wait: PersistedCiWait) => string | Promise<string>;
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
  backoff?: GhBackoffTracker; now?: () => Date;
  noChecksGraceMs?: number; timeoutMs?: number; cacheTtlMs?: number;
  autoCooldownMs?: number; basePollIntervalMs?: number; maxRequestsPerHour?: number;
  onChange?: (sessionId: string) => void;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
}

const isValidPrNum = (n: number): boolean => Number.isSafeInteger(n) && n > 0 && n <= MAX_PR_NUMBER;

export function parseGithubRepoSlug(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return undefined;
  for (const re of [
    /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
    /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
    /^https?:\/\/(?:[^/@\s]+@)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#].*)?$/i,
  ]) {
    const m = re.exec(trimmed);
    if (m && isSafeGhSegment(m[1]!) && isSafeGhSegment(m[2]!)) return `${m[1]!}/${m[2]!}`;
  }
  return undefined;
}

export function parsePrInput(rawPr: unknown, rawRepo?: unknown): { prNumber: number; repo?: string; prUrl?: string } {
  let explicitRepo: string | undefined;
  if (rawRepo !== undefined && rawRepo !== null && rawRepo !== '') {
    if (typeof rawRepo !== 'string') throw new Error('repo는 "owner/name" 형식의 문자열이어야 해요.');
    explicitRepo = parseGithubRepoSlug(rawRepo);
    if (!explicitRepo) throw new Error(`유효한 GitHub 저장소(owner/name) 형식이 아니에요: ${rawRepo}`);
  }
  if (typeof rawPr === 'number') {
    if (!isValidPrNum(rawPr)) throw new Error('pr 번호는 1 이상의 정수여야 해요.');
    return { prNumber: rawPr, ...(explicitRepo ? { repo: explicitRepo } : {}) };
  }
  if (typeof rawPr !== 'string') throw new Error('pr은 양의 정수 번호 또는 GitHub PR URL이어야 해요.');
  const trimmed = rawPr.trim();
  if (!trimmed) throw new Error('pr 번호 또는 GitHub PR URL이 필요해요.');

  const resolveRepoRef = (owner: string, name: string, numStr: string, kind: 'url' | 'ref') => {
    const n = Number(numStr);
    if (!isSafeGhSegment(owner) || !isSafeGhSegment(name) || !isValidPrNum(n)) {
      throw new Error(kind === 'url' ? `유효한 GitHub PR URL이 아니에요: ${trimmed}` : `유효한 PR 번호가 아니에요: ${trimmed}`);
    }
    const repo = `${owner}/${name}`;
    if (explicitRepo && explicitRepo.toLowerCase() !== repo.toLowerCase()) {
      throw new Error(`${kind === 'url' ? 'PR URL의 저장소' : 'PR 참조 저장소'}(${repo})와 repo 인자(${explicitRepo})가 달라요.`);
    }
    return { prNumber: n, repo: explicitRepo ?? repo, ...(kind === 'url' ? { prUrl: `https://github.com/${repo}/pull/${n}` } : {}) };
  };
  const urlMatch = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (urlMatch) return resolveRepoRef(urlMatch[1]!, urlMatch[2]!, urlMatch[3]!, 'url');
  const repoHash = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(trimmed);
  if (repoHash && isSafeGhSegment(repoHash[1]!) && isSafeGhSegment(repoHash[2]!)) return resolveRepoRef(repoHash[1]!, repoHash[2]!, repoHash[3]!, 'ref');
  const numMatch = /^(?:PR\s*)?#?(\d+)$/i.exec(trimmed);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (!isValidPrNum(n)) throw new Error(`유효한 PR 번호가 아니에요: ${trimmed}`);
    return { prNumber: n, ...(explicitRepo ? { repo: explicitRepo } : {}) };
  }
  throw new Error(`PR 번호 또는 GitHub PR URL을 인식하지 못했어요: ${trimmed.slice(0, 120)}`);
}

const FENCED_CODE_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const KO_CI_SUBJECT = '(?:CI|체크\\s*런|check(?:s)?|GitHub\\s*Actions?|깃허브\\s*액션)';
const KO_CI_WAIT_RE = new RegExp(
  `${KO_CI_SUBJECT}\\s*(?:가|이|를|을|들|들이|도)?\\s*(?:모두\\s*|전부\\s*|다\\s*)?(?:끝나면|통과하면|완료되면|성공하면|초록불\\s*되면|다\\s*돌면|끝나는\\s*대로|통과하는\\s*대로|완료되는\\s*대로|끝난\\s*(?:뒤|후)|통과한\\s*(?:뒤|후)|끝나길|기다리(?:고|겠|며|면|는\\s*중|는\\s*동안|는)|기다릴|기다립니다|기다려|대기\\s*중|대기할|대기하|돌고\\s*있|실행\\s*중|진행\\s*중)`
  + `|(?:${KO_CI_SUBJECT})\\s*(?:결과|완료|통과)\\s*(?:를\\s*|을\\s*)?(?:기다리(?:고|겠|며|면|는)|기다릴|기다립니다|대기)`
  + `|(?:기다리(?:고|겠|며|는\\s*중)|기다릴|기다립니다|대기\\s*중).{0,25}${KO_CI_SUBJECT}`
  + `|체크\\s*(?:가|를|들|들이)?\\s*(?:모두\\s*|전부\\s*|다\\s*)?(?:끝나면|통과하면|완료되면|끝나는\\s*대로|통과하는\\s*대로|완료되는\\s*대로)`,
  'i',
);
const EN_CI_WAIT_RE = new RegExp(
  '\\b(?:after|once|when)\\s+(?:the\\s+)?(?:ci|checks?|github\\s+actions?)\\b(?!\\s+(?:failed|passed|finished|completed|succeeded|errored|broke|was|were|had)\\b)(?:\\s+(?:pass(?:es)?|finish(?:es)?|complete(?:s)?|succeed(?:s)?|runs?|is\\s+(?:green|done|complete|finished|passing)|are\\s+(?:green|done|complete|finished|passing)))?'
  + '|\\b(?:waiting|wait|hold(?:ing)?)\\s+(?:for|on)\\s+(?:the\\s+)?(?:ci|checks?|github\\s+actions?)\\b'
  + '|\\b(?:ci|checks?)\\s+(?:is|are)\\s+(?:still\\s+)?(?:running|pending|in\\s+progress|queued)\\b',
  'i',
);
const CI_WAIT_NEGATION_RE = /필요\s*(?:가\s*|는\s*)?없|안\s*기다|기다리지\s*않|기다릴\s*필요|대기할\s*필요|대기하지\s*않|\b(?:no\s+need\s+to\s+wait|not\s+waiting|don'?t\s+(?:need\s+to\s+)?wait|won'?t\s+wait|no\s+longer\s+waiting|stop(?:ped)?\s+waiting)\b/i;

function extractPrRefs(text: string, opts: { defaultRepo?: string; allowBareHash: boolean }): DetectedCiWait[] {
  const byKey = new Map<string, DetectedCiWait>();
  const add = (prNumber: number, repo?: string, prUrl?: string) => {
    if (!isValidPrNum(prNumber)) return;
    const normRepo = repo ?? opts.defaultRepo;
    const key = `${(normRepo ?? '').toLowerCase()}#${prNumber}`;
    const existing = byKey.get(key);
    if (!existing) {
      if (normRepo && byKey.has(`#${prNumber}`)) byKey.delete(`#${prNumber}`);
      byKey.set(key, { prNumber, ...(normRepo ? { repo: normRepo } : {}), ...(prUrl ? { prUrl } : {}) });
    } else if (!existing.prUrl && prUrl) existing.prUrl = prUrl;
  };
  for (const m of text.matchAll(/https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#][^\s)\]>,"'`]*)?/gi)) {
    if (isSafeGhSegment(m[1]!) && isSafeGhSegment(m[2]!)) add(Number(m[3]), `${m[1]!}/${m[2]!}`, `https://github.com/${m[1]!}/${m[2]!}/pull/${Number(m[3])}`);
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9._/-])([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d{1,7})\b/g)) {
    if (isSafeGhSegment(m[1]!) && isSafeGhSegment(m[2]!)) add(Number(m[3]), `${m[1]!}/${m[2]!}`);
  }
  for (const re of [/\bPR\s*#?(\d{1,7})\b/gi, ...(opts.allowBareHash ? [/(?<![A-Za-z0-9_#/])#(\d{1,7})\b/g] : [])]) {
    for (const m of text.matchAll(re)) {
      const n = Number(m[1]);
      if (![...byKey.values()].some((x) => x.prNumber === n)) add(n, opts.defaultRepo);
    }
  }
  return [...byKey.values()];
}

export function detectCiWaitsFromText(text: string, opts: { defaultRepo?: string; fallbackText?: string } = {}): DetectedCiWait[] {
  if (!text?.trim()) return [];
  const stripped = text.replace(FENCED_CODE_RE, ' ');
  const matchingLines = stripped.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !CI_WAIT_NEGATION_RE.test(l) && (KO_CI_WAIT_RE.test(l) || EN_CI_WAIT_RE.test(l)));
  if (!matchingLines.length) return [];
  const note = oneLine(matchingLines[0]!).slice(0, 160);
  let refs = extractPrRefs(matchingLines.join('\n'), { defaultRepo: opts.defaultRepo, allowBareHash: true });
  if (!refs.length) refs = extractPrRefs(stripped, { defaultRepo: opts.defaultRepo, allowBareHash: false });
  if (!refs.length && opts.fallbackText) refs = extractPrRefs(opts.fallbackText.replace(FENCED_CODE_RE, ' '), { defaultRepo: opts.defaultRepo, allowBareHash: false });
  return refs.slice(0, 5).map((r) => ({ ...r, ...(note ? { note } : {}) }));
}

export function parseGhPrCiView(json: string): PrCiSnapshot | null {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rawState = str(r.state).toUpperCase();
  const state: 'OPEN' | 'CLOSED' | 'MERGED' = rawState === 'MERGED' ? 'MERGED' : rawState === 'CLOSED' ? 'CLOSED' : 'OPEN';
  const items = parseCheckItems(r.statusCheckRollup);
  const failedItems = items.filter((i) => i.state === 'failure');
  const pendingItems = items.filter((i) => i.state === 'pending');
  return {
    state,
    ...(str(r.url).trim() ? { url: str(r.url).trim() } : {}),
    ...(str(r.headRefOid).trim() ? { headSha: str(r.headRefOid).trim() } : {}),
    total: items.length,
    passed: items.filter((i) => i.state === 'success').length,
    failed: failedItems.length,
    pending: pendingItems.length,
    failedChecks: [...new Set(failedItems.map((i) => i.name))],
    pendingChecks: [...new Set(pendingItems.map((i) => i.name))],
    items,
  };
}

export async function fetchPrCiStatusReadOnly(opts: {
  repo: string; prNumber: number; gh?: GhRunner; cwd?: string;
  ghCredential?: GhCredential; tokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
}): Promise<PrCiFetchResult> {
  const repo = parseGithubRepoSlug(opts.repo);
  if (!repo || !Number.isSafeInteger(opts.prNumber) || opts.prNumber <= 0) return { ghStatus: 'error', error: 'invalid repo or prNumber' };
  const cred = await resolveGhExecOpts(opts.ghCredential, { repoSlug: repo }, opts.tokenForAccount);
  if ('unavailable' in cred) return { ghStatus: 'unauthenticated', error: GH_UNAUTH_ERROR };
  try {
    const stdout = await (opts.gh ?? defaultGhRunner)(['pr', 'view', String(opts.prNumber), '--repo', repo, '--json', GH_PR_CI_FIELDS], opts.cwd ?? os.tmpdir(), cred);
    const snapshot = parseGhPrCiView(stdout);
    return snapshot ? { snapshot, ghStatus: 'ok' } : { ghStatus: 'error', error: 'malformed gh pr view output' };
  } catch (err) {
    return { ghStatus: classifyGhError(err, { cwdExists: true }), error: maskGhError(err) };
  }
}

export function formatCiWakeMessage(wait: Pick<PersistedCiWait, 'prNumber' | 'repo' | 'note'>, outcome: CiWakeOutcome): string {
  const noteClean = wait.note ? oneLine(wait.note).slice(0, 200) : '';
  const suffix = noteClean ? ` ${noteClean}` : '';
  const head = `PR #${wait.prNumber} (${wait.repo})`;
  switch (outcome.kind) {
    case 'success': return `[CI 완료] ${head} — 성공.${suffix}`;
    case 'failure': {
      const safe = outcome.failedChecks.map((n) => fenceExternalText(n, 80)).filter(Boolean);
      const shown = safe.slice(0, 5);
      const label = shown.length ? `${shown.join(', ')}${safe.length > shown.length ? ` 외 ${safe.length - shown.length}건` : ''}` : 'CI';
      return `[CI 완료] ${head} — 실패(${label}).${suffix}`;
    }
    case 'no_checks': return `[CI 완료] ${head} — 체크 없음.${suffix}`;
    case 'merged': return `[CI 완료] ${head} — 이미 병합됨(MERGED).${suffix}`;
    case 'closed': return `[CI 완료] ${head} — PR 닫힘(CLOSED).${suffix}`;
    case 'timeout': return `[CI 대기 시간 초과] ${head} — 아직 안 끝남${outcome.pendingCount > 0 ? ` (대기 중 체크 ${outcome.pendingCount}개)` : ''}.${suffix}`;
  }
}

const toSummary = (w: PersistedCiWait): DevCiWaitSummary => ({
  id: w.id, prNumber: w.prNumber, repo: w.repo, registeredAt: w.registeredAt, source: w.source,
  ...(w.prUrl ? { prUrl: w.prUrl } : {}), ...(w.note ? { note: w.note } : {}),
  ...(w.lastState ? { lastState: w.lastState } : {}), ...(w.lastCheckedAt ? { lastCheckedAt: w.lastCheckedAt } : {}),
});

function normalizePersistedWait(raw: unknown): PersistedCiWait | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id).trim();
  const sessionId = str(r.sessionId).trim();
  const repo = parseGithubRepoSlug(str(r.repo));
  const prNumber = typeof r.prNumber === 'number' ? r.prNumber : Number(r.prNumber);
  const registeredAt = str(r.registeredAt).trim();
  if (!id || !sessionId || !repo || !isValidPrNum(prNumber) || !registeredAt) return null;
  const lastState = r.lastState === 'pending' || r.lastState === 'no_checks' || r.lastState === 'error' ? r.lastState : undefined;
  return {
    id, sessionId, prNumber, repo, registeredAt,
    source: r.source === 'auto' ? 'auto' : 'tool',
    ...(str(r.prUrl).trim() ? { prUrl: str(r.prUrl).trim() } : {}),
    ...(str(r.note).trim() ? { note: str(r.note).trim().slice(0, 300) } : {}),
    ...(lastState ? { lastState } : {}),
    ...(str(r.lastCheckedAt).trim() ? { lastCheckedAt: str(r.lastCheckedAt).trim() } : {}),
    ...(str(r.to).trim() ? { to: str(r.to).trim() } : {}),
    ...(str(r.headSha).trim() ? { headSha: str(r.headSha).trim() } : {}),
    ...(str(r.noChecksSince).trim() ? { noChecksSince: str(r.noChecksSince).trim() } : {}),
    ...(r.observedOpen === true ? { observedOpen: true } : {}),
  };
}

export class CiWakeWatcher {
  private readonly waits: PersistedCiWait[] = [];
  private readonly tombstones = new Map<string, string>();
  private readonly cache = new Map<string, { atMs: number; snapshot: PrCiSnapshot }>();
  private readonly store: JsonFileStore<PersistedCiWaitsFile>;
  private readonly flight = new SingleFlight<CiWakeTickResult>();
  readonly backoff: GhBackoffTracker;

  private readonly noChecksGraceMs: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly autoCooldownMs: number;
  private readonly basePollIntervalMs: number;
  private readonly maxRequestsPerHour: number;
  private readonly ghCredentials: GhCredentialStore;

  constructor(private readonly deps: CiWakeWatcherDeps) {
    this.backoff = deps.backoff ?? new GhBackoffTracker();
    this.ghCredentials = new GhCredentialStore(deps.ghTokenForAccount ? { tokenForAccount: deps.ghTokenForAccount } : {});
    this.noChecksGraceMs = deps.noChecksGraceMs ?? DEFAULT_NO_CHECKS_GRACE_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_CI_WAIT_TIMEOUT_MS;
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CI_CACHE_TTL_MS;
    this.autoCooldownMs = deps.autoCooldownMs ?? DEFAULT_AUTO_REWAKE_COOLDOWN_MS;
    this.basePollIntervalMs = deps.basePollIntervalMs ?? DEFAULT_POLL_BASE_MS;
    this.maxRequestsPerHour = deps.maxRequestsPerHour ?? DEFAULT_MAX_GH_REQUESTS_PER_HOUR;
    this.store = new JsonFileStore<PersistedCiWaitsFile>(deps.stateFile, () => ({ version: 1, waits: [] }));
    this.loadSync();
  }

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  private dedupKey(sessionId: string, repo: string, prNumber: number): string { return `${sessionId}\0${repo.toLowerCase()}#${prNumber}`; }
  private prKey(repo: string, prNumber: number): string { return `${repo.toLowerCase()}#${prNumber}`; }
  private prCacheKey(account: string, repo: string, prNumber: number): string { return `${account}::${this.prKey(repo, prNumber)}`; }

  private pruneTombstones(nowMs: number): void {
    for (const [k, iso] of this.tombstones) {
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts) || nowMs - ts >= this.autoCooldownMs) this.tombstones.delete(k);
    }
    if (this.tombstones.size > MAX_TOMBSTONES) {
      const sorted = [...this.tombstones.entries()].sort((a, b) => b[1].localeCompare(a[1]));
      this.tombstones.clear();
      for (const [k, v] of sorted.slice(0, MAX_TOMBSTONES)) this.tombstones.set(k, v);
    }
  }

  private loadSync(): void {
    const raw = this.store.readSync() as Partial<PersistedCiWaitsFile>;
    if (raw?.version !== 1 || !Array.isArray(raw.waits)) return;
    const seen = new Set<string>();
    for (const item of raw.waits) {
      const norm = normalizePersistedWait(item);
      if (!norm) continue;
      const k = this.dedupKey(norm.sessionId, norm.repo, norm.prNumber);
      if (seen.has(k)) continue;
      seen.add(k);
      this.waits.push(norm);
      if (this.waits.length >= MAX_TOTAL_WAITS) break;
    }
    if (raw.tombstones && typeof raw.tombstones === 'object' && !Array.isArray(raw.tombstones)) {
      const nowMs = this.now().getTime();
      for (const [k, v] of Object.entries(raw.tombstones)) {
        if (typeof v === 'string' && Number.isFinite(Date.parse(v)) && nowMs - Date.parse(v) < this.autoCooldownMs) this.tombstones.set(k, v);
      }
      this.pruneTombstones(nowMs);
    }
  }

  private async accountFor(wait: PersistedCiWait): Promise<string> {
    if (this.deps.accountOf) { try { return await this.deps.accountOf(wait); } catch { /* fallback */ } }
    return resolveGhAccount({ repoSlug: wait.repo, session: { id: wait.sessionId } });
  }

  private save(): Promise<void> {
    this.pruneTombstones(this.now().getTime());
    const snapshot: PersistedCiWaitsFile = {
      version: 1,
      waits: this.waits.map((w) => ({ ...w })),
      ...(this.tombstones.size ? { tombstones: Object.fromEntries(this.tombstones) } : {}),
    };
    return this.store.write(snapshot, {
      pretty: true, swallowErrors: true,
      logError: (e) => console.error(`[ci-wake] failed to persist waits: ${(e as Error)?.message ?? e}`),
    });
  }

  flush(): Promise<void> { return this.store.flush(); }
  waitsForSession(sessionId: string): DevCiWaitSummary[] { return this.waits.filter((w) => w.sessionId === sessionId).map(toSummary); }
  listWaits(): PersistedCiWait[] { return this.waits.map((w) => ({ ...w })); }

  async register(input: RegisterCiWaitInput): Promise<{ wait?: PersistedCiWait; duplicate: boolean; suppressed?: boolean }> {
    const sessionId = input.sessionId.trim();
    const repo = parseGithubRepoSlug(input.repo);
    if (!sessionId) throw new Error('유효한 세션 ID가 필요해요.');
    if (!repo) throw new Error(`유효한 GitHub 저장소(owner/name)가 필요해요: ${input.repo}`);
    if (!isValidPrNum(input.prNumber)) throw new Error('유효한 PR 번호가 필요해요.');
    const source: 'tool' | 'auto' = input.source === 'auto' ? 'auto' : 'tool';
    const note = input.note ? oneLine(input.note).slice(0, 300) || undefined : undefined;
    const prUrl = (input.prUrl && parseGithubPrRef(input.prUrl) ? input.prUrl : undefined) ?? `https://github.com/${repo}/pull/${input.prNumber}`;
    const to = input.to?.trim() || undefined;
    const key = this.dedupKey(sessionId, repo, input.prNumber);
    const nowMs = this.now().getTime();

    if (source === 'auto') {
      const wakeMs = Date.parse(this.tombstones.get(key) ?? '');
      if (Number.isFinite(wakeMs) && nowMs - wakeMs < this.autoCooldownMs) return { duplicate: false, suppressed: true };
      this.tombstones.delete(key);
    } else {
      this.tombstones.delete(key);
    }

    const existing = this.waits.find((w) => w.sessionId === sessionId && w.repo.toLowerCase() === repo.toLowerCase() && w.prNumber === input.prNumber);
    if (existing) {
      let changed = false;
      if (source === 'tool') {
        if (existing.source !== 'tool') { existing.source = 'tool'; changed = true; }
        if (note && existing.note !== note) { existing.note = note; changed = true; }
        if (to && existing.to !== to) { existing.to = to; changed = true; }
      } else if (!existing.note && note) { existing.note = note; changed = true; }
      if (!existing.prUrl && prUrl) { existing.prUrl = prUrl; changed = true; }
      if (changed) { await this.save(); this.deps.onChange?.(sessionId); }
      return { wait: { ...existing }, duplicate: true };
    }

    if (this.waits.filter((w) => w.sessionId === sessionId).length >= MAX_WAITS_PER_SESSION) {
      throw new Error(`세션당 CI 대기는 최대 ${MAX_WAITS_PER_SESSION}개까지 등록할 수 있어요.`);
    }
    if (this.waits.length >= MAX_TOTAL_WAITS) throw new Error(`전체 CI 대기 상한(${MAX_TOTAL_WAITS}개)에 도달했어요.`);

    const wait: PersistedCiWait = {
      id: `ciw-${crypto.randomUUID().slice(0, 10)}`, sessionId, prNumber: input.prNumber, repo, prUrl,
      ...(note ? { note } : {}), registeredAt: this.now().toISOString(), source, ...(to ? { to } : {}),
    };
    this.waits.push(wait);
    await this.save();
    this.deps.onChange?.(sessionId);
    void this.deps.audit?.('dev.ci_wake.register', sessionId, { waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, source: wait.source }).catch(() => undefined);
    return { wait: { ...wait }, duplicate: false };
  }

  async clearSession(sessionId: string): Promise<boolean> {
    let removed = false;
    for (let i = this.waits.length - 1; i >= 0; i--) {
      if (this.waits[i]!.sessionId === sessionId) { this.waits.splice(i, 1); removed = true; }
    }
    if (removed) { await this.save(); this.deps.onChange?.(sessionId); }
    return removed;
  }

  tick(): Promise<CiWakeTickResult> { return this.flight.run(() => this.runTick()); }

  private async fetchPr(wait: PersistedCiWait, account: string, nowMs: number, effectiveCacheTtlMs: number): Promise<PrCiFetchResult> {
    const key = this.prCacheKey(account, wait.repo, wait.prNumber);
    const cached = this.cache.get(key);
    if (cached && nowMs - cached.atMs < effectiveCacheTtlMs) return { snapshot: cached.snapshot, ghStatus: 'ok' };
    const res = this.deps.fetchPrCi
      ? await this.deps.fetchPrCi(wait.repo, wait.prNumber, { sessionId: wait.sessionId, account })
      : await this.fetchPrDirect(wait, account);
    if (res.ghStatus === 'ok' && res.snapshot) lruSet(this.cache, key, { atMs: nowMs, snapshot: res.snapshot }, 300);
    return res;
  }

  private async fetchPrDirect(wait: PersistedCiWait, account: string): Promise<PrCiFetchResult> {
    let credential = await this.ghCredentials.envFor({ repoSlug: wait.repo, session: { id: wait.sessionId } });
    if (credential.account !== account) {
      credential = await resolveGhEnv({ session: { ghUser: account }, repoSlug: wait.repo }, this.deps.ghTokenForAccount ? { tokenForAccount: this.deps.ghTokenForAccount } : {});
    }
    if (credential.unavailable) return { ghStatus: 'unauthenticated', error: GH_UNAUTH_ERROR };
    return fetchPrCiStatusReadOnly({
      repo: wait.repo, prNumber: wait.prNumber, ghCredential: credential,
      ...(this.deps.gh ? { gh: this.deps.gh } : {}), ...(this.deps.ghCwd ? { cwd: this.deps.ghCwd } : {}),
    });
  }

  private async deliverOutcome(wait: PersistedCiWait, outcome: CiWakeOutcome): Promise<boolean> {
    const msg = formatCiWakeMessage(wait, outcome);
    try {
      await this.deps.wakeSession(wait.sessionId, { wakeId: `ci-wake:${wait.id}:${outcome.kind}`, messageText: msg, wakeText: msg, ...(wait.to ? { to: wait.to } : {}) });
    } catch (e) {
      console.error(`[ci-wake] wake failed for ${wait.sessionId} (${wait.repo}#${wait.prNumber}): ${(e as Error)?.message ?? e}`);
      return false;
    }
    const idx = this.waits.indexOf(wait);
    if (idx >= 0) this.waits.splice(idx, 1);
    this.tombstones.set(this.dedupKey(wait.sessionId, wait.repo, wait.prNumber), this.now().toISOString());
    void this.deps.audit?.('dev.ci_wake.deliver', wait.sessionId, { waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, outcome: outcome.kind }).catch(() => undefined);
    return true;
  }

  currentPollIntervalMs(): number {
    const uniquePrCount = new Set(this.waits.map((w) => this.prKey(w.repo, w.prNumber))).size;
    return adaptiveCiPollIntervalMs(uniquePrCount, { baseIntervalMs: this.basePollIntervalMs, maxRequestsPerHour: this.maxRequestsPerHour });
  }

  private async runTick(): Promise<CiWakeTickResult> {
    if (!this.waits.length) return { checked: 0, woken: [], timedOut: [], rateLimited: false, remaining: 0 };
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    let checked = 0;
    const woken: string[] = [];
    const timedOut: string[] = [];
    const dropped: string[] = [];
    const changedSessions = new Set<string>();
    let rateLimited = false;
    let dirty = false;

    const pollIntervalMs = this.currentPollIntervalMs();
    const effectiveCacheTtlMs = this.cacheTtlMs > 0 ? Math.max(this.cacheTtlMs, Math.floor(pollIntervalMs * 0.75)) : 0;
    const maybeTimeout = async (wait: PersistedCiWait, isTimedOut: boolean) => {
      if (isTimedOut && await this.deliverOutcome(wait, { kind: 'timeout', pendingCount: 0 })) {
        timedOut.push(wait.sessionId); changedSessions.add(wait.sessionId); dirty = true;
      }
    };

    for (const wait of [...this.waits]) {
      if (!this.waits.includes(wait)) continue;
      const regMs = Date.parse(wait.registeredAt);
      const ageMs = Number.isFinite(regMs) ? Math.max(0, nowMs - regMs) : 0;
      const isTimedOut = ageMs >= this.timeoutMs;
      const account = await this.accountFor(wait);
      const accKey = accountQualifiedKey('github', account);
      const prBackoffKey = `pr:${accountQualifiedKey(this.prKey(wait.repo, wait.prNumber), account)}`;
      const cacheKey = this.prCacheKey(account, wait.repo, wait.prNumber);

      if (!isTimedOut && this.cache.get(cacheKey)?.atMs !== nowMs && pollIntervalMs > 0 && wait.lastCheckedAt) {
        const lastMs = Date.parse(wait.lastCheckedAt);
        if (Number.isFinite(lastMs) && nowMs - lastMs < pollIntervalMs) continue;
      }
      if (this.backoff.isBackedOff(accKey, nowMs)) {
        rateLimited = this.backoff.stateOf(accKey)?.reason === 'rate_limited';
        await maybeTimeout(wait, isTimedOut);
        continue;
      }
      if (this.backoff.isBackedOff(prBackoffKey, nowMs)) { await maybeTimeout(wait, isTimedOut); continue; }

      checked += 1;
      const res = await this.fetchPr(wait, account, nowMs, effectiveCacheTtlMs).catch((err): PrCiFetchResult => ({
        ghStatus: classifyGhError(err, { cwdExists: true }), error: maskGhError(err),
      }));
      if (res.ghStatus !== 'ok' || !res.snapshot) {
        const status: Exclude<PrFeedbackFetchStatus, 'ok'> = res.ghStatus === 'ok' ? 'error' : res.ghStatus;
        if (status === 'rate_limited' || status === 'unauthenticated') {
          this.backoff.recordFailure(accKey, status, nowMs, res.retryAfterMs);
          if (status === 'rate_limited') rateLimited = true;
        } else {
          this.backoff.recordFailure(prBackoffKey, status, nowMs, res.retryAfterMs);
          wait.lastState = 'error'; wait.lastCheckedAt = nowIso; dirty = true;
        }
        await maybeTimeout(wait, isTimedOut);
        continue;
      }

      this.backoff.recordOk(accKey);
      this.backoff.recordOk(prBackoffKey);
      const snap = res.snapshot;
      wait.lastCheckedAt = nowIso;
      if (snap.url && !wait.prUrl) wait.prUrl = snap.url;
      if (snap.headSha) wait.headSha = snap.headSha;
      dirty = true;

      let outcome: CiWakeOutcome | undefined;
      if (snap.state === 'MERGED' || snap.state === 'CLOSED') {
        if (wait.source === 'auto' && !wait.observedOpen) {
          const idx = this.waits.indexOf(wait);
          if (idx >= 0) this.waits.splice(idx, 1);
          dropped.push(wait.sessionId); changedSessions.add(wait.sessionId); dirty = true;
          void this.deps.audit?.('dev.ci_wake.drop_closed_auto', wait.sessionId, { waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, state: snap.state }).catch(() => undefined);
          continue;
        }
        outcome = snap.state === 'MERGED' ? { kind: 'merged' } : { kind: 'closed' };
      } else {
        wait.observedOpen = true;
        if (snap.total === 0) {
          wait.lastState = 'no_checks';
          wait.noChecksSince ??= wait.registeredAt;
          const noChecksStart = Date.parse(wait.noChecksSince);
          const noChecksElapsed = Number.isFinite(noChecksStart) ? nowMs - noChecksStart : ageMs;
          if (noChecksElapsed >= this.noChecksGraceMs) outcome = { kind: 'no_checks' };
          else if (isTimedOut) outcome = { kind: 'timeout', pendingCount: 0 };
        } else {
          delete wait.noChecksSince;
          if (snap.pending > 0) {
            wait.lastState = 'pending';
            if (isTimedOut) outcome = { kind: 'timeout', pendingCount: snap.pending, pendingChecks: snap.pendingChecks };
          } else {
            outcome = snap.failed > 0
              ? { kind: 'failure', failedChecks: snap.failedChecks, passed: snap.passed, total: snap.total }
              : { kind: 'success', passed: snap.passed, total: snap.total };
          }
        }
      }

      if (outcome && await this.deliverOutcome(wait, outcome)) {
        (outcome.kind === 'timeout' ? timedOut : woken).push(wait.sessionId);
        changedSessions.add(wait.sessionId);
        dirty = true;
      }
    }

    if (dirty) await this.save();
    for (const sid of changedSessions) this.deps.onChange?.(sid);
    return { checked, woken, timedOut, ...(dropped.length ? { dropped } : {}), rateLimited, remaining: this.waits.length };
  }
}

export interface LiveCiWakeHubLike {
  deliverCiWake(sessionId: string, payload: CiWakeSessionPayload): Promise<boolean>;
  notifyCiWaitsChanged?(sessionId: string): void;
  prCi?(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult>;
}

export function createLiveCiWakeWatcher(opts: {
  stateFile: string; hub: LiveCiWakeHubLike; gh?: GhRunner; ghCwd?: string;
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount']; backoff?: GhBackoffTracker; now?: () => Date;
  noChecksGraceMs?: number; timeoutMs?: number; cacheTtlMs?: number; autoCooldownMs?: number;
  basePollIntervalMs?: number; maxRequestsPerHour?: number;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
}): CiWakeWatcher {
  const { hub, ...rest } = opts;
  return new CiWakeWatcher({
    ...rest,
    wakeSession: (sessionId, payload) => hub.deliverCiWake(sessionId, payload),
    onChange: (sessionId) => hub.notifyCiWaitsChanged?.(sessionId),
    ...(!opts.gh && hub.prCi
      ? { fetchPrCi: (repo: string, prNumber: number, ctx?: { sessionId?: string }) => hub.prCi!(ctx?.sessionId ?? '', repo, prNumber) }
      : {}),
  });
}
