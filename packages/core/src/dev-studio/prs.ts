/**
 * Pull requests for a repo (`GET views/devprs`) via `gh pr list --json …`, cached 60 s per repo path. The parsing is
 * pure (`parseGhPrs`) and unit-tested; a missing / unauthenticated `gh` simply yields no PRs.
 */
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import { promisify } from 'node:util';
import type { DevPR, DevPRCheckItem, DevPrLink } from './types.js';
import { DEFAULT_GH_ACCOUNT, ghChildEnv, type GhCredential } from './gh-credentials.js';

const execFileAsync = promisify(execFile);
const CACHE_MS = 60_000;
export const GH_PR_FIELDS = 'number,title,state,isDraft,url,headRefName,baseRefName,author,reviewDecision,mergeable,updatedAt,additions,deletions,statusCheckRollup';

export interface GhExecOptions {
  /** Complete environment for the child gh process (built from the session credential; never logged). */
  env?: NodeJS.ProcessEnv;
}

export type GhRunner = (args: string[], cwd: string, opts?: GhExecOptions) => Promise<string>;

export const defaultGhRunner: GhRunner = async (args, cwd, opts) => {
  const bin = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => fsSync.existsSync(p)) ?? 'gh';
  const { stdout } = await execFileAsync(bin, args, {
    cwd,
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return stdout;
};

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** CheckRun {status, conclusion} or StatusContext {state} → success | failure | pending | none. */
export function checkState(item: Record<string, unknown>): DevPRCheckItem['state'] {
  if (item.__typename === 'StatusContext' || ('state' in item && !('status' in item))) {
    const s = str(item.state).toUpperCase();
    if (s === 'SUCCESS') return 'success';
    if (s === 'FAILURE' || s === 'ERROR') return 'failure';
    if (s === 'PENDING' || s === 'EXPECTED') return 'pending';
    return 'none';
  }
  const status = str(item.status).toUpperCase();
  if (status && status !== 'COMPLETED') return 'pending';
  const c = str(item.conclusion).toUpperCase();
  if (c === 'SUCCESS' || c === 'NEUTRAL' || c === 'SKIPPED') return 'success';
  if (c === 'FAILURE' || c === 'TIMED_OUT' || c === 'CANCELLED' || c === 'ACTION_REQUIRED' || c === 'STARTUP_FAILURE') return 'failure';
  return 'none';
}

export function parseGhPrs(json: string): DevPR[] {
  let rows: unknown;
  try { rows = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows.map((r0) => {
    const r = rec(r0);
    const rollup = Array.isArray(r.statusCheckRollup) ? r.statusCheckRollup.map(rec) : [];
    const items: DevPRCheckItem[] = rollup.map((c) => {
      const url = str(c.detailsUrl) || str(c.targetUrl);
      return { name: str(c.name) || str(c.context) || 'check', state: checkState(c), ...(url ? { url } : {}) };
    });
    const passed = items.filter((i) => i.state === 'success').length;
    const failed = items.filter((i) => i.state === 'failure').length;
    const pending = items.filter((i) => i.state === 'pending').length;
    const state = str(r.state).toUpperCase();
    const pr: DevPR = {
      number: typeof r.number === 'number' ? r.number : 0,
      title: str(r.title),
      state: state === 'MERGED' ? 'MERGED' : state === 'CLOSED' ? 'CLOSED' : 'OPEN',
      isDraft: r.isDraft === true,
      url: str(r.url),
      headRefName: str(r.headRefName),
      baseRefName: str(r.baseRefName),
      author: str(rec(r.author).login) || str(r.author),
      updatedAt: str(r.updatedAt),
      additions: typeof r.additions === 'number' ? r.additions : 0,
      deletions: typeof r.deletions === 'number' ? r.deletions : 0,
      checks: { state: failed ? 'failure' : pending ? 'pending' : passed ? 'success' : 'none', passed, failed, pending, items },
      ...(str(r.reviewDecision) ? { reviewDecision: str(r.reviewDecision) } : {}),
      ...(str(r.mergeable) ? { mergeable: str(r.mergeable) } : {}),
    };
    return pr;
  }).filter((p) => p.number > 0);
}

export function prLink(pr: DevPR): DevPrLink {
  return { number: pr.number, state: pr.state, checks: pr.checks.state, url: pr.url };
}

export interface GithubPrRef {
  owner: string;
  repo: string;
  number: number;
  /** Normalized `owner/repo#number` key (lowercase owner/repo). */
  key: string;
}

/** Parses a GitHub PR URL (`https://github.com/<owner>/<repo>/pull/<number>`) into normalized owner/repo/number. */
export function parseGithubPrRef(url: string | undefined): GithubPrRef | undefined {
  if (!url) return undefined;
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url.trim());
  if (!m) return undefined;
  const n = Number(m[3]);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  const owner = m[1]!.toLowerCase();
  const repo = m[2]!.toLowerCase();
  return { owner, repo, number: n, key: `${owner}/${repo}#${n}` };
}

/** Extracts a GitHub PR number from a PR URL (`.../pull/<number>`), or undefined when absent. */
export function prNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const ref = parseGithubPrRef(url);
  if (ref) return ref.number;
  const m = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * True when `pr` matches the explicit target PR (`prNumber` or `prUrl`).
 * Requires an explicit target (never matches an arbitrary branch PR when target is empty) and checks `owner/repo`
 * when both `pr.url` and `target.prUrl` are GitHub PR URLs so identical PR numbers in different repos never collide.
 */
export function samePr(
  pr: Pick<DevPrLink, 'number'> & { url?: string },
  target?: { prNumber?: number; prUrl?: string },
): boolean {
  if (!target) return false;
  const targetRef = parseGithubPrRef(target.prUrl);
  const wantNum = target.prNumber ?? targetRef?.number ?? prNumberFromUrl(target.prUrl);
  if (wantNum === undefined) return false;
  if (pr.number !== wantNum) return false;
  if (targetRef && pr.url) {
    const prRef = parseGithubPrRef(pr.url);
    if (prRef && (prRef.owner !== targetRef.owner || prRef.repo !== targetRef.repo)) return false;
  }
  return true;
}

/**
 * True when `pr` is `MERGED` or `CLOSED` and matches the explicit target PR number/URL (including `owner/repo` when
 * both URLs are present). Returns `false` when no target PR is specified so reused branches with past merged PRs
 * never auto-clear a newer `needs_owner` run that has not created a PR yet.
 */
export function isPrClosedFor(
  pr: (Pick<DevPrLink, 'number' | 'state'> & { url?: string }) | undefined,
  target?: { prNumber?: number; prUrl?: string },
): boolean {
  if (!pr || (pr.state !== 'MERGED' && pr.state !== 'CLOSED')) return false;
  return samePr(pr, target);
}

export interface PrCacheCredentialHint {
  projectId?: string;
  sessionId?: string;
  repoPath?: string;
}

function prCacheKey(repoPath: string, account: string): string {
  return account === DEFAULT_GH_ACCOUNT ? repoPath : `${account}::${repoPath}`;
}

export class PrCache {
  private cache = new Map<string, { at: number; value: Promise<DevPR[]> }>();
  constructor(
    private readonly gh: GhRunner = defaultGhRunner,
    private readonly now: () => number = Date.now,
    private readonly credentialFor?: (repoPath: string, hint?: PrCacheCredentialHint) => Promise<GhCredential> | GhCredential,
  ) {}

  async list(repoPath: string, hint?: PrCacheCredentialHint): Promise<DevPR[]> {
    let cred: GhCredential = { account: DEFAULT_GH_ACCOUNT, env: {} };
    if (this.credentialFor) {
      cred = await Promise.resolve(this.credentialFor(repoPath, hint)).catch(() => ({ account: DEFAULT_GH_ACCOUNT, env: {} } as GhCredential));
    }
    const key = prCacheKey(repoPath, cred.account);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.value;
    if (cred.unavailable) return [];
    const env = ghChildEnv(process.env, cred.env);
    const value = this.gh(['pr', 'list', '--state', 'all', '--limit', '30', '--json', GH_PR_FIELDS], repoPath, { env })
      .then(parseGhPrs)
      .catch(() => [] as DevPR[]);
    this.cache.set(key, { at: this.now(), value });
    if (this.cache.size > 100) this.cache.delete(this.cache.keys().next().value as string);
    return value;
  }

  /** Drops cached PRs for `repoPath` (called right after creating a PR so CI checks show immediately). */
  invalidate(repoPath?: string): void {
    if (!repoPath) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key === repoPath || key.endsWith(`::${repoPath}`)) this.cache.delete(key);
    }
  }

  /** Cached PRs only (never starts a `gh` call): used to decorate session summaries cheaply. */
  peek(repoPath: string, account: string = DEFAULT_GH_ACCOUNT): Promise<DevPR[]> | undefined {
    const hit = this.cache.get(prCacheKey(repoPath, account));
    return hit && this.now() - hit.at < CACHE_MS * 5 ? hit.value : undefined;
  }

  /** The newest PR whose head is `branch` (open first). */
  static forBranch(prs: DevPR[], branch: string | undefined): DevPR | undefined {
    if (!branch || branch === 'main' || branch === 'master') return undefined;
    const mine = prs.filter((p) => p.headRefName === branch);
    return mine.find((p) => p.state === 'OPEN') ?? mine[0];
  }
}
