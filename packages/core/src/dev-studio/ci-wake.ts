/**
 * PR CI completion watcher & session wake for Dev Studio.
 *
 * Solves coordinator/main sessions sitting idle after saying "CI 끝나면 병합":
 *   1. Sessions register waits explicitly via `wait_for_ci` MCP tool OR via turn-end fallback auto-detection.
 *   2. Waits are persisted atomically on the hub (`<axHome>/dev-studio/ci-waits.json`) and survive restarts.
 *   3. `CiWakeWatcher` polls GitHub read-only (`gh pr view --repo <owner/name> --json state,url,headRefOid,statusCheckRollup`)
 *      with short per-PR caching and shared `GhBackoffTracker` exponential backoff on rate limits / auth errors.
 *   4. When all checks complete (success or failure), or no checks appear within `NO_CHECKS_GRACE_MS` (10 min),
 *      or the PR is merged/closed, or `CI_WAIT_TIMEOUT_MS` (3 h) elapses, the hub routes a wake message through
 *      the session's existing wake path (`SubsessionDesk.deliverChildReport` / `enqueueWake`), starting a turn
 *      if idle or queueing if busy (deduped and persisted across restarts).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { maskSecrets } from './instructions.js';
import {
  classifyGhError, fenceExternalText, GhBackoffTracker, type PrFeedbackFetchStatus,
} from './pr-feedback.js';
import { checkState, defaultGhRunner, parseGithubPrRef, type GhRunner } from './prs.js';
import {
  accountQualifiedKey, GhCredentialStore, ghChildEnv, resolveGhAccount, resolveGhEnv,
  type GhCredential, type GhCredentialResolverOptions,
} from './gh-credentials.js';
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

/**
 * Scales the per-PR polling interval with the number of unique PRs being watched so even the worst-case
 * 200-wait cap stays far below the shared 5,000 req/h GitHub quota (`<= 600 req/h` by default).
 * Up to 10 unique PRs keep the base 60 s cadence.
 */
export function adaptiveCiPollIntervalMs(
  uniquePrCount: number,
  opts: { baseIntervalMs?: number; maxRequestsPerHour?: number } = {},
): number {
  const base = Math.max(0, opts.baseIntervalMs ?? DEFAULT_POLL_BASE_MS);
  if (base === 0 || uniquePrCount <= 10) return base;
  const budget = Math.max(60, opts.maxRequestsPerHour ?? DEFAULT_MAX_GH_REQUESTS_PER_HOUR);
  const scaled = Math.ceil((uniquePrCount * 3_600_000) / budget);
  return Math.max(base, scaled);
}

const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_PR_NUMBER = 999_999_999;

export interface PersistedCiWait extends DevCiWaitSummary {
  /** Global session ID on the hub (`<id>` for server, `<host>/<id>` for devnodes). */
  sessionId: string;
  /** Optional target model id to wake (the AI model from the turn that registered the wait). */
  to?: string;
  /** Latest observed head commit SHA. */
  headSha?: string;
  /** First ISO timestamp when zero checks were observed on an open PR. */
  noChecksSince?: string;
  /** True once this wait has observed the PR in OPEN state (used to drop already-merged auto waits silently). */
  observedOpen?: boolean;
}

interface PersistedCiWaitsFile {
  version: 1;
  waits: PersistedCiWait[];
  /** Tombstones (`sessionId\0owner/repo#N` -> ISO wake timestamp) blocking auto re-registration for 30 min after a wake. */
  tombstones?: Record<string, string>;
}

export interface PrCiSnapshot {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  url?: string;
  headSha?: string;
  total: number;
  passed: number;
  failed: number;
  pending: number;
  failedChecks: string[];
  pendingChecks: string[];
  items: DevPRCheckItem[];
}

export interface PrCiFetchResult {
  snapshot?: PrCiSnapshot;
  ghStatus: PrFeedbackFetchStatus;
  retryAfterMs?: number;
  error?: string;
}

export type CiWakeOutcome =
  | { kind: 'success'; passed: number; total: number }
  | { kind: 'failure'; failedChecks: string[]; passed: number; total: number }
  | { kind: 'no_checks' }
  | { kind: 'merged' }
  | { kind: 'closed' }
  | { kind: 'timeout'; pendingCount: number; pendingChecks?: string[] };

export interface RegisterCiWaitInput {
  sessionId: string;
  prNumber: number;
  repo: string;
  prUrl?: string;
  note?: string;
  source?: 'tool' | 'auto';
  to?: string;
}

export interface DetectedCiWait {
  prNumber: number;
  repo?: string;
  prUrl?: string;
  note?: string;
}

export interface CiWakeSessionPayload {
  wakeId: string;
  messageText: string;
  wakeText: string;
  to?: string;
}

export interface CiWakeTickResult {
  checked: number;
  woken: string[];
  timedOut: string[];
  dropped?: string[];
  rateLimited: boolean;
  remaining: number;
}

export interface CiWakeWatcherDeps {
  stateFile: string;
  /** Routes the wake to the session (local or devnode) through the durable wake/queue path. */
  wakeSession: (sessionId: string, payload: CiWakeSessionPayload) => Promise<boolean>;
  /** Optional pluggable read-only PR CI fetcher (defaults to `fetchPrCiStatusReadOnly` using `gh`). */
  fetchPrCi?: (repo: string, prNumber: number, ctx?: { sessionId?: string; account?: string }) => Promise<PrCiFetchResult>;
  gh?: GhRunner;
  ghCwd?: string;
  /** Optional resolver for the session/project's gh account (defaults to repo/project inference). */
  accountOf?: (wait: PersistedCiWait) => string | Promise<string>;
  /** Injected `gh auth token --user <account>` resolver (tests use fakes). */
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
  backoff?: GhBackoffTracker;
  now?: () => Date;
  noChecksGraceMs?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  /** Cooldown blocking `source: 'auto'` re-registration for the same session+PR after a wake (default 30 min). */
  autoCooldownMs?: number;
  /** Base polling interval per unique PR up to 10 waits (default 60 s; 0 disables per-PR spacing in tests). */
  basePollIntervalMs?: number;
  /** Hourly GitHub poll budget across all waits (default 600 req/h, keeping well under the shared 5,000/h quota). */
  maxRequestsPerHour?: number;
  /** Called whenever a session's active `ciWaits` list changes (registration, resolution, clear). */
  onChange?: (sessionId: string) => void;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function isSafeRepoSegment(s: string): boolean {
  return Boolean(s && s !== '.' && s !== '..' && !s.startsWith('-') && REPO_SEGMENT_RE.test(s));
}

/**
 * Parses a GitHub `owner/name` slug from a bare slug, HTTPS URL, PR URL, or SSH remote URL.
 * Rejects invalid characters, path traversal segments, and leading hyphens so the slug is safe for `gh --repo`.
 */
export function parseGithubRepoSlug(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return undefined;

  // 1) Bare `owner/repo` (optionally with `.git`)
  const bare = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(trimmed);
  if (bare && isSafeRepoSegment(bare[1]!) && isSafeRepoSegment(bare[2]!)) {
    return `${bare[1]!}/${bare[2]!}`;
  }

  // 2) SSH remote: `git@github.com:owner/repo(.git)` or `ssh://git@github.com/owner/repo(.git)`
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (ssh && isSafeRepoSegment(ssh[1]!) && isSafeRepoSegment(ssh[2]!)) {
    return `${ssh[1]!}/${ssh[2]!}`;
  }

  // 3) HTTPS GitHub URL: `https://github.com/owner/repo(.git|/pull/N|...)`
  const https = /^https?:\/\/(?:[^/@\s]+@)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(trimmed);
  if (https && isSafeRepoSegment(https[1]!) && isSafeRepoSegment(https[2]!)) {
    return `${https[1]!}/${https[2]!}`;
  }

  return undefined;
}

/**
 * Validates and parses `{ pr, repo }` from `wait_for_ci` tool args.
 * Accepts `pr` as a positive integer, numeric string (`"352"`, `"#352"`, `"PR #352"`), or full GitHub PR URL.
 */
export function parsePrInput(
  rawPr: unknown,
  rawRepo?: unknown,
): { prNumber: number; repo?: string; prUrl?: string } {
  let explicitRepo: string | undefined;
  if (rawRepo !== undefined && rawRepo !== null && rawRepo !== '') {
    if (typeof rawRepo !== 'string') {
      throw new Error('repo는 "owner/name" 형식의 문자열이어야 해요.');
    }
    const parsedRepo = parseGithubRepoSlug(rawRepo);
    if (!parsedRepo) {
      throw new Error(`유효한 GitHub 저장소(owner/name) 형식이 아니에요: ${rawRepo}`);
    }
    explicitRepo = parsedRepo;
  }

  if (typeof rawPr === 'number') {
    if (!Number.isSafeInteger(rawPr) || rawPr <= 0 || rawPr > MAX_PR_NUMBER) {
      throw new Error('pr 번호는 1 이상의 정수여야 해요.');
    }
    return { prNumber: rawPr, ...(explicitRepo ? { repo: explicitRepo } : {}) };
  }

  if (typeof rawPr === 'string') {
    const trimmed = rawPr.trim();
    if (!trimmed) throw new Error('pr 번호 또는 GitHub PR URL이 필요해요.');

    const urlMatch = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
    if (urlMatch) {
      const owner = urlMatch[1]!;
      const name = urlMatch[2]!;
      const n = Number(urlMatch[3]);
      if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(name) || !Number.isSafeInteger(n) || n <= 0 || n > MAX_PR_NUMBER) {
        throw new Error(`유효한 GitHub PR URL이 아니에요: ${trimmed}`);
      }
      const urlRepo = `${owner}/${name}`;
      if (explicitRepo && explicitRepo.toLowerCase() !== urlRepo.toLowerCase()) {
        throw new Error(`PR URL의 저장소(${urlRepo})와 repo 인자(${explicitRepo})가 달라요.`);
      }
      const repo = explicitRepo ?? urlRepo;
      return { prNumber: n, repo, prUrl: `https://github.com/${urlRepo}/pull/${n}` };
    }

    const repoHash = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(trimmed);
    if (repoHash && isSafeRepoSegment(repoHash[1]!) && isSafeRepoSegment(repoHash[2]!)) {
      const n = Number(repoHash[3]);
      if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_PR_NUMBER) {
        throw new Error(`유효한 PR 번호가 아니에요: ${trimmed}`);
      }
      const refRepo = `${repoHash[1]!}/${repoHash[2]!}`;
      if (explicitRepo && explicitRepo.toLowerCase() !== refRepo.toLowerCase()) {
        throw new Error(`PR 참조 저장소(${refRepo})와 repo 인자(${explicitRepo})가 달라요.`);
      }
      return { prNumber: n, repo: explicitRepo ?? refRepo };
    }

    const numMatch = /^(?:PR\s*)?#?(\d+)$/i.exec(trimmed);
    if (numMatch) {
      const n = Number(numMatch[1]);
      if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_PR_NUMBER) {
        throw new Error(`유효한 PR 번호가 아니에요: ${trimmed}`);
      }
      return { prNumber: n, ...(explicitRepo ? { repo: explicitRepo } : {}) };
    }

    throw new Error(`PR 번호 또는 GitHub PR URL을 인식하지 못했어요: ${trimmed.slice(0, 120)}`);
  }

  throw new Error('pr은 양의 정수 번호 또는 GitHub PR URL이어야 해요.');
}

// ---- Fallback auto-detection from final assistant text ----

const FENCED_CODE_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

/** Narrow CI-specific subjects only (excludes generic local "테스트"/"빌드" to prevent false wakes). */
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

/** Negation guard: sentences explicitly saying NOT to wait for CI must never trigger auto-detection. */
const CI_WAIT_NEGATION_RE = new RegExp(
  '필요\\s*(?:가\\s*|는\\s*)?없|안\\s*기다|기다리지\\s*않|기다릴\\s*필요|대기할\\s*필요|대기하지\\s*않'
  + '|\\b(?:no\\s+need\\s+to\\s+wait|not\\s+waiting|don\'?t\\s+(?:need\\s+to\\s+)?wait|won\'?t\\s+wait|no\\s+longer\\s+waiting|stop(?:ped)?\\s+waiting)\\b',
  'i',
);

const PR_URL_GLOBAL_RE = /https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#][^\s)\]>,"'`]*)?/gi;
const REPO_PR_GLOBAL_RE = /(?<![A-Za-z0-9._/-])([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d{1,7})\b/g;
const EXPLICIT_PR_NUM_RE = /\bPR\s*#?(\d{1,7})\b/gi;
const BARE_HASH_NUM_RE = /(?<![A-Za-z0-9_#/])#(\d{1,7})\b/g;

function extractPrRefs(text: string, opts: { defaultRepo?: string; allowBareHash: boolean }): DetectedCiWait[] {
  const byKey = new Map<string, DetectedCiWait>();
  const add = (prNumber: number, repo?: string, prUrl?: string) => {
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || prNumber > MAX_PR_NUMBER) return;
    const normRepo = repo ?? opts.defaultRepo;
    const key = `${(normRepo ?? '').toLowerCase()}#${prNumber}`;
    const existing = byKey.get(key);
    if (!existing) {
      // If we previously added a repo-less entry for this same PR number and now have a repo, upgrade it.
      if (normRepo && byKey.has(`#${prNumber}`)) {
        byKey.delete(`#${prNumber}`);
      }
      byKey.set(key, {
        prNumber,
        ...(normRepo ? { repo: normRepo } : {}),
        ...(prUrl ? { prUrl } : {}),
      });
    } else if (!existing.prUrl && prUrl) {
      existing.prUrl = prUrl;
    }
  };

  for (const m of text.matchAll(PR_URL_GLOBAL_RE)) {
    const owner = m[1]!;
    const name = m[2]!;
    const n = Number(m[3]);
    if (isSafeRepoSegment(owner) && isSafeRepoSegment(name)) {
      add(n, `${owner}/${name}`, `https://github.com/${owner}/${name}/pull/${n}`);
    }
  }
  for (const m of text.matchAll(REPO_PR_GLOBAL_RE)) {
    const owner = m[1]!;
    const name = m[2]!;
    const n = Number(m[3]);
    if (isSafeRepoSegment(owner) && isSafeRepoSegment(name)) {
      add(n, `${owner}/${name}`);
    }
  }
  for (const m of text.matchAll(EXPLICIT_PR_NUM_RE)) {
    const n = Number(m[1]);
    // Skip if already found with a specific repo for this PR number
    const already = [...byKey.values()].some((x) => x.prNumber === n);
    if (!already) add(n, opts.defaultRepo);
  }
  if (opts.allowBareHash) {
    for (const m of text.matchAll(BARE_HASH_NUM_RE)) {
      const n = Number(m[1]);
      const already = [...byKey.values()].some((x) => x.prNumber === n);
      if (!already) add(n, opts.defaultRepo);
    }
  }
  return [...byKey.values()];
}

function isWaitingForCiLine(line: string): boolean {
  if (CI_WAIT_NEGATION_RE.test(line)) return false;
  return KO_CI_WAIT_RE.test(line) || EN_CI_WAIT_RE.test(line);
}

/**
 * Fallback detector: inspects a coordinator's final assistant text for CI-waiting intent paired with
 * a PR number or GitHub PR URL in the turn. Strips fenced code blocks first to avoid false positives.
 */
export function detectCiWaitsFromText(
  text: string,
  opts: { defaultRepo?: string; fallbackText?: string } = {},
): DetectedCiWait[] {
  if (!text || !text.trim()) return [];
  const stripped = text.replace(FENCED_CODE_RE, ' ');
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const matchingLines = lines.filter(isWaitingForCiLine);
  if (!matchingLines.length) return [];

  const note = matchingLines[0]!.replace(/\s+/g, ' ').trim().slice(0, 160);
  // 1) Prefer PR references in the same line(s) that express waiting for CI.
  let refs = extractPrRefs(matchingLines.join('\n'), { defaultRepo: opts.defaultRepo, allowBareHash: true });
  // 2) Fallback: explicit PR URL / `PR #N` / `owner/repo#N` elsewhere in the assistant text.
  if (!refs.length) {
    refs = extractPrRefs(stripped, { defaultRepo: opts.defaultRepo, allowBareHash: false });
  }
  // 3) Fallback: explicit PR URL / `PR #N` in turn context (e.g. tool output or user prompt in same turn).
  if (!refs.length && opts.fallbackText) {
    const strippedFallback = opts.fallbackText.replace(FENCED_CODE_RE, ' ');
    refs = extractPrRefs(strippedFallback, { defaultRepo: opts.defaultRepo, allowBareHash: false });
  }
  return refs.slice(0, 5).map((r) => ({ ...r, ...(note ? { note } : {}) }));
}

// ---- Read-only GitHub PR check polling ----

/** Pure parser for `gh pr view <N> --repo <owner/name> --json state,url,headRefOid,statusCheckRollup`. */
export function parseGhPrCiView(json: string): PrCiSnapshot | null {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rawState = str(r.state).toUpperCase();
  const state: 'OPEN' | 'CLOSED' | 'MERGED' =
    rawState === 'MERGED' ? 'MERGED' : rawState === 'CLOSED' ? 'CLOSED' : 'OPEN';
  const url = str(r.url).trim() || undefined;
  const headSha = str(r.headRefOid).trim() || undefined;
  const rollup = Array.isArray(r.statusCheckRollup) ? r.statusCheckRollup.map(rec) : [];
  const items: DevPRCheckItem[] = rollup.map((c) => {
    const itemUrl = str(c.detailsUrl) || str(c.targetUrl);
    return {
      name: str(c.name) || str(c.context) || 'check',
      state: checkState(c),
      ...(itemUrl ? { url: itemUrl } : {}),
    };
  });
  const passed = items.filter((i) => i.state === 'success').length;
  const failedItems = items.filter((i) => i.state === 'failure');
  const pendingItems = items.filter((i) => i.state === 'pending');
  return {
    state,
    ...(url ? { url } : {}),
    ...(headSha ? { headSha } : {}),
    total: items.length,
    passed,
    failed: failedItems.length,
    pending: pendingItems.length,
    failedChecks: [...new Set(failedItems.map((i) => i.name))],
    pendingChecks: [...new Set(pendingItems.map((i) => i.name))],
    items,
  };
}

/** Read-only `gh pr view` check poller using `--repo <owner/name>` (works from the hub without a local checkout). */
export async function fetchPrCiStatusReadOnly(opts: {
  repo: string;
  prNumber: number;
  gh?: GhRunner;
  cwd?: string;
  /** Pre-resolved per-session credential (service/hub callers); otherwise derived from the repo slug. */
  ghCredential?: GhCredential;
  tokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
}): Promise<PrCiFetchResult> {
  const repo = parseGithubRepoSlug(opts.repo);
  if (!repo || !Number.isSafeInteger(opts.prNumber) || opts.prNumber <= 0) {
    return { ghStatus: 'error', error: 'invalid repo or prNumber' };
  }
  let credential = opts.ghCredential;
  if (!credential) {
    credential = await resolveGhEnv(
      { repoSlug: repo },
      opts.tokenForAccount ? { tokenForAccount: opts.tokenForAccount } : {},
    );
  }
  if (credential.unavailable) {
    return { ghStatus: 'unauthenticated', error: 'gh 자격으로 PR을 읽지 못함' };
  }
  const ghOpts = { env: ghChildEnv(process.env, credential.env) };
  const gh = opts.gh ?? defaultGhRunner;
  const cwd = opts.cwd ?? os.tmpdir();
  let stdout: string;
  try {
    stdout = await gh(
      ['pr', 'view', String(opts.prNumber), '--repo', repo, '--json', GH_PR_CI_FIELDS],
      cwd,
      ghOpts,
    );
  } catch (err) {
    const ghStatus = classifyGhError(err, { cwdExists: true });
    return { ghStatus, error: maskSecrets(String((err as Error)?.message ?? err)).slice(0, 200) };
  }
  const snapshot = parseGhPrCiView(stdout);
  if (!snapshot) {
    return { ghStatus: 'error', error: 'malformed gh pr view output' };
  }
  return { snapshot, ghStatus: 'ok' };
}

/** Formats the short Korean wake message delivered to the waiting session. */
export function formatCiWakeMessage(
  wait: Pick<PersistedCiWait, 'prNumber' | 'repo' | 'note'>,
  outcome: CiWakeOutcome,
): string {
  const noteClean = wait.note?.replace(/\s+/g, ' ').trim().slice(0, 200);
  const noteSuffix = noteClean ? ` ${noteClean}` : '';
  const head = `PR #${wait.prNumber} (${wait.repo})`;
  switch (outcome.kind) {
    case 'success':
      return `[CI 완료] ${head} — 성공.${noteSuffix}`;
    case 'failure': {
      const safeNames = outcome.failedChecks
        .map((n) => fenceExternalText(n, 80))
        .filter(Boolean);
      const shown = safeNames.slice(0, 5);
      const extra = safeNames.length > shown.length ? ` 외 ${safeNames.length - shown.length}건` : '';
      const label = shown.length ? `${shown.join(', ')}${extra}` : 'CI';
      return `[CI 완료] ${head} — 실패(${label}).${noteSuffix}`;
    }
    case 'no_checks':
      return `[CI 완료] ${head} — 체크 없음.${noteSuffix}`;
    case 'merged':
      return `[CI 완료] ${head} — 이미 병합됨(MERGED).${noteSuffix}`;
    case 'closed':
      return `[CI 완료] ${head} — PR 닫힘(CLOSED).${noteSuffix}`;
    case 'timeout': {
      const pendingInfo = outcome.pendingCount > 0 ? ` (대기 중 체크 ${outcome.pendingCount}개)` : '';
      return `[CI 대기 시간 초과] ${head} — 아직 안 끝남${pendingInfo}.${noteSuffix}`;
    }
  }
}

function toSummary(w: PersistedCiWait): DevCiWaitSummary {
  return {
    id: w.id,
    prNumber: w.prNumber,
    repo: w.repo,
    ...(w.prUrl ? { prUrl: w.prUrl } : {}),
    ...(w.note ? { note: w.note } : {}),
    registeredAt: w.registeredAt,
    source: w.source,
    ...(w.lastState ? { lastState: w.lastState } : {}),
    ...(w.lastCheckedAt ? { lastCheckedAt: w.lastCheckedAt } : {}),
  };
}

function normalizePersistedWait(raw: unknown): PersistedCiWait | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id).trim();
  const sessionId = str(r.sessionId).trim();
  const repo = parseGithubRepoSlug(str(r.repo));
  const prNumber = typeof r.prNumber === 'number' ? r.prNumber : Number(r.prNumber);
  const registeredAt = str(r.registeredAt).trim();
  if (!id || !sessionId || !repo || !Number.isSafeInteger(prNumber) || prNumber <= 0 || prNumber > MAX_PR_NUMBER || !registeredAt) {
    return null;
  }
  const source: 'tool' | 'auto' = r.source === 'auto' ? 'auto' : 'tool';
  const lastState = r.lastState === 'pending' || r.lastState === 'no_checks' || r.lastState === 'error'
    ? r.lastState
    : undefined;
  return {
    id,
    sessionId,
    prNumber,
    repo,
    ...(str(r.prUrl).trim() ? { prUrl: str(r.prUrl).trim() } : {}),
    ...(str(r.note).trim() ? { note: str(r.note).trim().slice(0, 300) } : {}),
    registeredAt,
    source,
    ...(lastState ? { lastState } : {}),
    ...(str(r.lastCheckedAt).trim() ? { lastCheckedAt: str(r.lastCheckedAt).trim() } : {}),
    ...(str(r.to).trim() ? { to: str(r.to).trim() } : {}),
    ...(str(r.headSha).trim() ? { headSha: str(r.headSha).trim() } : {}),
    ...(str(r.noChecksSince).trim() ? { noChecksSince: str(r.noChecksSince).trim() } : {}),
    ...(r.observedOpen === true ? { observedOpen: true } : {}),
  };
}

/**
 * Hub-side persistent watcher for PR CI completion waits.
 * Survives restarts via atomic JSON persistence, caches check responses per PR,
 * backs off exponentially on GitHub rate limits via `GhBackoffTracker`, scales polling cadence
 * with active wait count to stay well below the shared 5,000 req/h GitHub quota, and routes wakes
 * to both hub-local and devnode-hosted sessions.
 */
export class CiWakeWatcher {
  private readonly waits: PersistedCiWait[] = [];
  private readonly tombstones = new Map<string, string>();
  private readonly cache = new Map<string, { atMs: number; snapshot: PrCiSnapshot }>();
  private saving: Promise<void> = Promise.resolve();
  private inFlight: Promise<CiWakeTickResult> | null = null;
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
    this.ghCredentials = new GhCredentialStore(
      deps.ghTokenForAccount ? { tokenForAccount: deps.ghTokenForAccount } : {},
    );
    this.noChecksGraceMs = deps.noChecksGraceMs ?? DEFAULT_NO_CHECKS_GRACE_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_CI_WAIT_TIMEOUT_MS;
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CI_CACHE_TTL_MS;
    this.autoCooldownMs = deps.autoCooldownMs ?? DEFAULT_AUTO_REWAKE_COOLDOWN_MS;
    this.basePollIntervalMs = deps.basePollIntervalMs ?? DEFAULT_POLL_BASE_MS;
    this.maxRequestsPerHour = deps.maxRequestsPerHour ?? DEFAULT_MAX_GH_REQUESTS_PER_HOUR;
    this.loadSync();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private pruneTombstones(nowMs: number): void {
    for (const [k, iso] of this.tombstones) {
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts) || nowMs - ts >= this.autoCooldownMs) {
        this.tombstones.delete(k);
      }
    }
    if (this.tombstones.size > MAX_TOMBSTONES) {
      const sorted = [...this.tombstones.entries()].sort((a, b) => b[1].localeCompare(a[1]));
      this.tombstones.clear();
      for (const [k, v] of sorted.slice(0, MAX_TOMBSTONES)) this.tombstones.set(k, v);
    }
  }

  private loadSync(): void {
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.deps.stateFile, 'utf8')) as Partial<PersistedCiWaitsFile>;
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
          if (typeof v !== 'string') continue;
          const ts = Date.parse(v);
          if (Number.isFinite(ts) && nowMs - ts < this.autoCooldownMs) {
            this.tombstones.set(k, v);
          }
        }
        this.pruneTombstones(nowMs);
      }
    } catch { /* fresh start */ }
  }

  private dedupKey(sessionId: string, repo: string, prNumber: number): string {
    return `${sessionId}\0${repo.toLowerCase()}#${prNumber}`;
  }

  private prKey(repo: string, prNumber: number): string {
    return `${repo.toLowerCase()}#${prNumber}`;
  }

  /** Per-credential cache key so PR CI results never leak across gh accounts. */
  private prCacheKey(account: string, repo: string, prNumber: number): string {
    return `${account}::${this.prKey(repo, prNumber)}`;
  }

  private async accountFor(wait: PersistedCiWait): Promise<string> {
    try {
      if (this.deps.accountOf) return await this.deps.accountOf(wait);
    } catch { /* fall through to inference */ }
    return resolveGhAccount({ repoSlug: wait.repo, session: { id: wait.sessionId } });
  }

  private save(): Promise<void> {
    this.pruneTombstones(this.now().getTime());
    const tombstonesObj = this.tombstones.size ? Object.fromEntries(this.tombstones.entries()) : undefined;
    const snapshot: PersistedCiWaitsFile = {
      version: 1,
      waits: this.waits.map((w) => ({ ...w })),
      ...(tombstonesObj ? { tombstones: tombstonesObj } : {}),
    };
    const run = this.saving.catch(() => undefined).then(async () => {
      try {
        await fs.mkdir(path.dirname(this.deps.stateFile), { recursive: true, mode: 0o700 });
        const tmp = `${this.deps.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
        await fs.rename(tmp, this.deps.stateFile);
      } catch (e) {
        console.error(`[ci-wake] failed to persist waits: ${(e as Error)?.message ?? e}`);
      }
    });
    this.saving = run;
    return run;
  }

  /** Awaits any pending disk persistence (for clean shutdown / tests). */
  flush(): Promise<void> {
    return this.saving.catch(() => undefined);
  }

  /** Active waits for a single session (exposed on `DevSessionSummary.ciWaits`). */
  waitsForSession(sessionId: string): DevCiWaitSummary[] {
    return this.waits.filter((w) => w.sessionId === sessionId).map(toSummary);
  }

  /** Snapshot of all active waits across all sessions. */
  listWaits(): PersistedCiWait[] {
    return this.waits.map((w) => ({ ...w }));
  }

  /** Registers (or deduplicates/updates) a PR CI wait for `input.sessionId`. */
  async register(input: RegisterCiWaitInput): Promise<{ wait?: PersistedCiWait; duplicate: boolean; suppressed?: boolean }> {
    const sessionId = input.sessionId.trim();
    const repo = parseGithubRepoSlug(input.repo);
    if (!sessionId) throw new Error('유효한 세션 ID가 필요해요.');
    if (!repo) throw new Error(`유효한 GitHub 저장소(owner/name)가 필요해요: ${input.repo}`);
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0 || input.prNumber > MAX_PR_NUMBER) {
      throw new Error('유효한 PR 번호가 필요해요.');
    }
    const source: 'tool' | 'auto' = input.source === 'auto' ? 'auto' : 'tool';
    const note = input.note?.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined;
    const prUrl = (input.prUrl && parseGithubPrRef(input.prUrl) ? input.prUrl : undefined)
      ?? `https://github.com/${repo}/pull/${input.prNumber}`;
    const to = input.to?.trim() || undefined;
    const key = this.dedupKey(sessionId, repo, input.prNumber);
    const nowMs = this.now().getTime();

    // Tombstone guard: reject auto re-registration for the same session+PR within 30 min after a wake was sent.
    // Explicit `wait_for_ci` tool calls always stay allowed (e.g. re-waiting after pushing a CI fix) and clear the tombstone.
    if (source === 'auto') {
      const wakeIso = this.tombstones.get(key);
      if (wakeIso) {
        const wakeMs = Date.parse(wakeIso);
        if (Number.isFinite(wakeMs) && nowMs - wakeMs < this.autoCooldownMs) {
          return { duplicate: false, suppressed: true };
        }
        this.tombstones.delete(key);
      }
    } else {
      this.tombstones.delete(key);
    }

    const existing = this.waits.find(
      (w) => w.sessionId === sessionId && w.repo.toLowerCase() === repo.toLowerCase() && w.prNumber === input.prNumber,
    );
    if (existing) {
      let changed = false;
      if (source === 'tool') {
        if (existing.source !== 'tool') { existing.source = 'tool'; changed = true; }
        if (note && existing.note !== note) { existing.note = note; changed = true; }
        if (to && existing.to !== to) { existing.to = to; changed = true; }
      } else if (!existing.note && note) {
        existing.note = note;
        changed = true;
      }
      if (!existing.prUrl && prUrl) { existing.prUrl = prUrl; changed = true; }
      if (changed) {
        await this.save();
        this.deps.onChange?.(sessionId);
      }
      return { wait: { ...existing }, duplicate: true };
    }

    const sessionCount = this.waits.filter((w) => w.sessionId === sessionId).length;
    if (sessionCount >= MAX_WAITS_PER_SESSION) {
      throw new Error(`세션당 CI 대기는 최대 ${MAX_WAITS_PER_SESSION}개까지 등록할 수 있어요.`);
    }
    if (this.waits.length >= MAX_TOTAL_WAITS) {
      throw new Error(`전체 CI 대기 상한(${MAX_TOTAL_WAITS}개)에 도달했어요.`);
    }

    const wait: PersistedCiWait = {
      id: `ciw-${crypto.randomUUID().slice(0, 10)}`,
      sessionId,
      prNumber: input.prNumber,
      repo,
      prUrl,
      ...(note ? { note } : {}),
      registeredAt: this.now().toISOString(),
      source,
      ...(to ? { to } : {}),
    };
    this.waits.push(wait);
    await this.save();
    this.deps.onChange?.(sessionId);
    void this.deps.audit?.('dev.ci_wake.register', sessionId, {
      waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, source: wait.source,
    }).catch(() => undefined);
    return { wait: { ...wait }, duplicate: false };
  }

  /** Removes all active waits for `sessionId` (e.g. when a session is deleted). */
  async clearSession(sessionId: string): Promise<boolean> {
    let removed = false;
    for (let i = this.waits.length - 1; i >= 0; i--) {
      if (this.waits[i]!.sessionId === sessionId) {
        this.waits.splice(i, 1);
        removed = true;
      }
    }
    if (removed) {
      await this.save();
      this.deps.onChange?.(sessionId);
    }
    return removed;
  }

  /** Serializes overlapping polling ticks so state mutations and wake deliveries never race. */
  tick(): Promise<CiWakeTickResult> {
    if (this.inFlight) return this.inFlight;
    const run = this.runTick().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async fetchPr(wait: PersistedCiWait, account: string, nowMs: number, effectiveCacheTtlMs: number): Promise<PrCiFetchResult> {
    const key = this.prCacheKey(account, wait.repo, wait.prNumber);
    const cached = this.cache.get(key);
    if (cached && nowMs - cached.atMs < effectiveCacheTtlMs) {
      return { snapshot: cached.snapshot, ghStatus: 'ok' };
    }
    const res = this.deps.fetchPrCi
      ? await this.deps.fetchPrCi(wait.repo, wait.prNumber, { sessionId: wait.sessionId, account })
      : await this.fetchPrDirect(wait, account);
    if (res.ghStatus === 'ok' && res.snapshot) {
      this.cache.set(key, { atMs: nowMs, snapshot: res.snapshot });
      if (this.cache.size > 300) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    return res;
  }

  private async fetchPrDirect(wait: PersistedCiWait, account: string): Promise<PrCiFetchResult> {
    const credential = await this.ghCredentials.envFor({ repoSlug: wait.repo, session: { id: wait.sessionId } });
    if (credential.account !== account) {
      // accountOf override disagreed with inference: resolve token for the explicit account instead.
      const explicit = await resolveGhEnv(
        { session: { ghUser: account }, repoSlug: wait.repo },
        this.deps.ghTokenForAccount ? { tokenForAccount: this.deps.ghTokenForAccount } : {},
      );
      if (explicit.unavailable) return { ghStatus: 'unauthenticated', error: 'gh 자격으로 PR을 읽지 못함' };
      return fetchPrCiStatusReadOnly({
        repo: wait.repo,
        prNumber: wait.prNumber,
        ghCredential: explicit,
        ...(this.deps.gh ? { gh: this.deps.gh } : {}),
        ...(this.deps.ghCwd ? { cwd: this.deps.ghCwd } : {}),
      });
    }
    if (credential.unavailable) return { ghStatus: 'unauthenticated', error: 'gh 자격으로 PR을 읽지 못함' };
    return fetchPrCiStatusReadOnly({
      repo: wait.repo,
      prNumber: wait.prNumber,
      ghCredential: credential,
      ...(this.deps.gh ? { gh: this.deps.gh } : {}),
      ...(this.deps.ghCwd ? { cwd: this.deps.ghCwd } : {}),
    });
  }

  private async deliverOutcome(wait: PersistedCiWait, outcome: CiWakeOutcome): Promise<boolean> {
    const msg = formatCiWakeMessage(wait, outcome);
    const wakeId = `ci-wake:${wait.id}:${outcome.kind}`;
    try {
      // Returning `false` means already deduped on the host or session deleted: either way retire the wait.
      // Throwing means transient network/devnode offline: keep the wait so the next tick retries.
      await this.deps.wakeSession(wait.sessionId, {
        wakeId,
        messageText: msg,
        wakeText: msg,
        ...(wait.to ? { to: wait.to } : {}),
      });
    } catch (e) {
      console.error(`[ci-wake] wake failed for ${wait.sessionId} (${wait.repo}#${wait.prNumber}): ${(e as Error)?.message ?? e}`);
      return false;
    }
    const idx = this.waits.indexOf(wait);
    if (idx >= 0) this.waits.splice(idx, 1);
    this.tombstones.set(this.dedupKey(wait.sessionId, wait.repo, wait.prNumber), this.now().toISOString());
    void this.deps.audit?.('dev.ci_wake.deliver', wait.sessionId, {
      waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, outcome: outcome.kind,
    }).catch(() => undefined);
    return true;
  }

  /** Effective per-PR poll interval (ms) for the current number of unique watched PRs. */
  currentPollIntervalMs(): number {
    const uniquePrCount = new Set(this.waits.map((w) => this.prKey(w.repo, w.prNumber))).size;
    return adaptiveCiPollIntervalMs(uniquePrCount, {
      baseIntervalMs: this.basePollIntervalMs,
      maxRequestsPerHour: this.maxRequestsPerHour,
    });
  }

  private async runTick(): Promise<CiWakeTickResult> {
    if (!this.waits.length) {
      return { checked: 0, woken: [], timedOut: [], rateLimited: false, remaining: 0 };
    }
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
    const effectiveCacheTtlMs = this.cacheTtlMs > 0
      ? Math.max(this.cacheTtlMs, Math.floor(pollIntervalMs * 0.75))
      : 0;

    const snapshotList = [...this.waits];
    for (const wait of snapshotList) {
      // Skip if concurrently removed (e.g., clearSession)
      if (!this.waits.includes(wait)) continue;

      const regMs = Date.parse(wait.registeredAt);
      const ageMs = Number.isFinite(regMs) ? Math.max(0, nowMs - regMs) : 0;
      const isTimedOut = ageMs >= this.timeoutMs;
      const account = await this.accountFor(wait);
      const accountBackoffKey = accountQualifiedKey('github', account);
      const prKey = this.prKey(wait.repo, wait.prNumber);
      const prBackoffKey = `pr:${accountQualifiedKey(prKey, account)}`;
      const cacheKey = this.prCacheKey(account, wait.repo, wait.prNumber);

      // Adaptive pacing: skip re-polling a wait whose PR was already checked within the scaled poll interval
      // (unless another wait already fetched this same PR in the current tick or this wait has timed out).
      const fetchedThisTick = this.cache.get(cacheKey)?.atMs === nowMs;
      if (!isTimedOut && !fetchedThisTick && pollIntervalMs > 0 && wait.lastCheckedAt) {
        const lastMs = Date.parse(wait.lastCheckedAt);
        if (Number.isFinite(lastMs) && nowMs - lastMs < pollIntervalMs) {
          continue;
        }
      }

      if (this.backoff.isBackedOff(accountBackoffKey, nowMs)) {
        rateLimited = this.backoff.stateOf(accountBackoffKey)?.reason === 'rate_limited';
        if (isTimedOut) {
          if (await this.deliverOutcome(wait, { kind: 'timeout', pendingCount: 0 })) {
            timedOut.push(wait.sessionId);
            changedSessions.add(wait.sessionId);
            dirty = true;
          }
        }
        continue;
      }

      if (this.backoff.isBackedOff(prBackoffKey, nowMs)) {
        if (isTimedOut) {
          if (await this.deliverOutcome(wait, { kind: 'timeout', pendingCount: 0 })) {
            timedOut.push(wait.sessionId);
            changedSessions.add(wait.sessionId);
            dirty = true;
          }
        }
        continue;
      }

      checked += 1;
      const res = await this.fetchPr(wait, account, nowMs, effectiveCacheTtlMs).catch((err): PrCiFetchResult => ({
        ghStatus: classifyGhError(err, { cwdExists: true }),
        error: maskSecrets(String((err as Error)?.message ?? err)).slice(0, 200),
      }));

      if (res.ghStatus !== 'ok' || !res.snapshot) {
        const status: Exclude<PrFeedbackFetchStatus, 'ok'> = res.ghStatus === 'ok' ? 'error' : res.ghStatus;
        if (status === 'rate_limited' || status === 'unauthenticated') {
          this.backoff.recordFailure(accountBackoffKey, status, nowMs, res.retryAfterMs);
          if (status === 'rate_limited') rateLimited = true;
          if (isTimedOut) {
            if (await this.deliverOutcome(wait, { kind: 'timeout', pendingCount: 0 })) {
              timedOut.push(wait.sessionId);
              changedSessions.add(wait.sessionId);
              dirty = true;
            }
          }
          // Per-account backoff: remaining waits of the same account skip at the check above, other accounts continue.
          continue;
        }
        this.backoff.recordFailure(prBackoffKey, status, nowMs, res.retryAfterMs);
        wait.lastState = 'error';
        wait.lastCheckedAt = nowIso;
        dirty = true;
        if (isTimedOut) {
          if (await this.deliverOutcome(wait, { kind: 'timeout', pendingCount: 0 })) {
            timedOut.push(wait.sessionId);
            changedSessions.add(wait.sessionId);
            dirty = true;
          }
        }
        continue;
      }

      this.backoff.recordOk(accountBackoffKey);
      this.backoff.recordOk(prBackoffKey);
      const snap = res.snapshot;
      wait.lastCheckedAt = nowIso;
      if (snap.url && !wait.prUrl) wait.prUrl = snap.url;
      if (snap.headSha) wait.headSha = snap.headSha;
      dirty = true;

      let outcome: CiWakeOutcome | undefined;
      if (snap.state === 'MERGED' || snap.state === 'CLOSED') {
        // An auto-detected wait for a PR that was already MERGED/CLOSED on its first observed state is stale:
        // drop it silently instead of waking the session (prevents post-merge wake loops).
        if (wait.source === 'auto' && !wait.observedOpen) {
          const idx = this.waits.indexOf(wait);
          if (idx >= 0) this.waits.splice(idx, 1);
          dropped.push(wait.sessionId);
          changedSessions.add(wait.sessionId);
          dirty = true;
          void this.deps.audit?.('dev.ci_wake.drop_closed_auto', wait.sessionId, {
            waitId: wait.id, prNumber: wait.prNumber, repo: wait.repo, state: snap.state,
          }).catch(() => undefined);
          continue;
        }
        outcome = snap.state === 'MERGED' ? { kind: 'merged' } : { kind: 'closed' };
      } else {
        wait.observedOpen = true;
        if (snap.total === 0) {
          wait.lastState = 'no_checks';
          if (!wait.noChecksSince) wait.noChecksSince = wait.registeredAt;
          const noChecksStart = Date.parse(wait.noChecksSince);
          const noChecksElapsed = Number.isFinite(noChecksStart) ? nowMs - noChecksStart : ageMs;
          if (noChecksElapsed >= this.noChecksGraceMs) {
            outcome = { kind: 'no_checks' };
          } else if (isTimedOut) {
            outcome = { kind: 'timeout', pendingCount: 0 };
          }
        } else if (snap.pending > 0) {
          delete wait.noChecksSince;
          wait.lastState = 'pending';
          if (isTimedOut) {
            outcome = { kind: 'timeout', pendingCount: snap.pending, pendingChecks: snap.pendingChecks };
          }
        } else if (snap.failed > 0) {
          delete wait.noChecksSince;
          outcome = { kind: 'failure', failedChecks: snap.failedChecks, passed: snap.passed, total: snap.total };
        } else {
          delete wait.noChecksSince;
          outcome = { kind: 'success', passed: snap.passed, total: snap.total };
        }
      }

      if (outcome) {
        const delivered = await this.deliverOutcome(wait, outcome);
        if (delivered) {
          if (outcome.kind === 'timeout') timedOut.push(wait.sessionId);
          else woken.push(wait.sessionId);
          changedSessions.add(wait.sessionId);
          dirty = true;
        }
      }
    }

    if (dirty) {
      await this.save();
    }
    for (const sid of changedSessions) {
      this.deps.onChange?.(sid);
    }
    return {
      checked,
      woken,
      timedOut,
      ...(dropped.length ? { dropped } : {}),
      rateLimited,
      remaining: this.waits.length,
    };
  }
}

export interface LiveCiWakeHubLike {
  deliverCiWake(sessionId: string, payload: CiWakeSessionPayload): Promise<boolean>;
  notifyCiWaitsChanged?(sessionId: string): void;
  /** Hub-routed read-only PR CI fetch on the host that owns the session (devnode credentials). */
  prCi?(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult>;
}

/** Factory wiring `CiWakeWatcher` to a live `DevHub`. */
export function createLiveCiWakeWatcher(opts: {
  stateFile: string;
  hub: LiveCiWakeHubLike;
  gh?: GhRunner;
  ghCwd?: string;
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
  backoff?: GhBackoffTracker;
  now?: () => Date;
  noChecksGraceMs?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  autoCooldownMs?: number;
  basePollIntervalMs?: number;
  maxRequestsPerHour?: number;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
}): CiWakeWatcher {
  return new CiWakeWatcher({
    stateFile: opts.stateFile,
    wakeSession: (sessionId, payload) => opts.hub.deliverCiWake(sessionId, payload),
    onChange: (sessionId) => opts.hub.notifyCiWaitsChanged?.(sessionId),
    ...(!opts.gh && opts.hub.prCi
      ? { fetchPrCi: (repo: string, prNumber: number, ctx?: { sessionId?: string }) => opts.hub.prCi!(ctx?.sessionId ?? '', repo, prNumber) }
      : {}),
    ...(opts.gh ? { gh: opts.gh } : {}),
    ...(opts.ghCwd ? { ghCwd: opts.ghCwd } : {}),
    ...(opts.ghTokenForAccount ? { ghTokenForAccount: opts.ghTokenForAccount } : {}),
    ...(opts.backoff ? { backoff: opts.backoff } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.noChecksGraceMs !== undefined ? { noChecksGraceMs: opts.noChecksGraceMs } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.cacheTtlMs !== undefined ? { cacheTtlMs: opts.cacheTtlMs } : {}),
    ...(opts.autoCooldownMs !== undefined ? { autoCooldownMs: opts.autoCooldownMs } : {}),
    ...(opts.basePollIntervalMs !== undefined ? { basePollIntervalMs: opts.basePollIntervalMs } : {}),
    ...(opts.maxRequestsPerHour !== undefined ? { maxRequestsPerHour: opts.maxRequestsPerHour } : {}),
    ...(opts.audit ? { audit: opts.audit } : {}),
  });
}
