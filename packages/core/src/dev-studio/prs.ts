/**
 * Pull requests for a repo (`GET views/devprs`) via `gh pr list --json …`, cached 60 s per repo path.
 */
import type { DevPR, DevPrLink } from './types.js';
import { DEFAULT_GH_ACCOUNT, ghChildEnv, type GhCredential } from './gh-credentials.js';
import { checkState, defaultGhRunner, parseCheckItems, type GhExecOptions, type GhRunner } from './internal/gh-client.js';
import { lruSet, rec, str } from './internal/json-store.js';

export { checkState, defaultGhRunner, type GhExecOptions, type GhRunner };

const CACHE_MS = 60_000;
export const GH_PR_FIELDS = 'number,title,state,isDraft,url,headRefName,baseRefName,author,reviewDecision,mergeable,updatedAt,additions,deletions,statusCheckRollup';

export function parseGhPrs(json: string): DevPR[] {
  let rows: unknown;
  try { rows = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows.map((r0) => {
    const r = rec(r0);
    const items = parseCheckItems(r.statusCheckRollup);
    const passed = items.filter((i) => i.state === 'success').length;
    const failed = items.filter((i) => i.state === 'failure').length;
    const pending = items.filter((i) => i.state === 'pending').length;
    const st = str(r.state).toUpperCase();
    return {
      number: typeof r.number === 'number' ? r.number : 0,
      title: str(r.title),
      state: st === 'MERGED' ? 'MERGED' : st === 'CLOSED' ? 'CLOSED' : 'OPEN',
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
    } as DevPR;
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

export function parseGithubPrRef(url: string | undefined): GithubPrRef | undefined {
  if (!url) return undefined;
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url.trim());
  const n = m ? Number(m[3]) : NaN;
  if (!m || !Number.isSafeInteger(n) || n <= 0) return undefined;
  const owner = m[1]!.toLowerCase();
  const repo = m[2]!.toLowerCase();
  return { owner, repo, number: n, key: `${owner}/${repo}#${n}` };
}

export function prNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const ref = parseGithubPrRef(url);
  if (ref) return ref.number;
  const m = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function samePr(pr: Pick<DevPrLink, 'number'> & { url?: string }, target?: { prNumber?: number; prUrl?: string }): boolean {
  if (!target) return false;
  const targetRef = parseGithubPrRef(target.prUrl);
  const wantNum = target.prNumber ?? targetRef?.number ?? prNumberFromUrl(target.prUrl);
  if (wantNum === undefined || pr.number !== wantNum) return false;
  if (targetRef && pr.url) {
    const prRef = parseGithubPrRef(pr.url);
    if (prRef && (prRef.owner !== targetRef.owner || prRef.repo !== targetRef.repo)) return false;
  }
  return true;
}

export function isPrClosedFor(
  pr: (Pick<DevPrLink, 'number' | 'state'> & { url?: string }) | undefined,
  target?: { prNumber?: number; prUrl?: string },
): boolean {
  return Boolean(pr && (pr.state === 'MERGED' || pr.state === 'CLOSED') && samePr(pr, target));
}

export interface PrCacheCredentialHint {
  projectId?: string;
  sessionId?: string;
  repoPath?: string;
}

const prCacheKey = (repoPath: string, account: string): string =>
  account === DEFAULT_GH_ACCOUNT ? repoPath : `${account}::${repoPath}`;

export class PrCache {
  private cache = new Map<string, { at: number; value: Promise<DevPR[]> }>();
  constructor(
    private readonly gh: GhRunner = defaultGhRunner,
    private readonly now: () => number = Date.now,
    private readonly credentialFor?: (repoPath: string, hint?: PrCacheCredentialHint) => Promise<GhCredential> | GhCredential,
  ) {}

  async list(repoPath: string, hint?: PrCacheCredentialHint): Promise<DevPR[]> {
    const cred: GhCredential = this.credentialFor
      ? await Promise.resolve(this.credentialFor(repoPath, hint)).catch(() => ({ account: DEFAULT_GH_ACCOUNT, env: {} } as GhCredential))
      : { account: DEFAULT_GH_ACCOUNT, env: {} };
    const key = prCacheKey(repoPath, cred.account);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.value;
    if (cred.unavailable) return [];
    const value = this.gh(['pr', 'list', '--state', 'all', '--limit', '30', '--json', GH_PR_FIELDS], repoPath, { env: ghChildEnv(process.env, cred.env) })
      .then(parseGhPrs)
      .catch(() => [] as DevPR[]);
    lruSet(this.cache, key, { at: this.now(), value }, 100);
    return value;
  }

  invalidate(repoPath?: string): void {
    if (!repoPath) { this.cache.clear(); return; }
    for (const key of [...this.cache.keys()]) {
      if (key === repoPath || key.endsWith(`::${repoPath}`)) this.cache.delete(key);
    }
  }

  peek(repoPath: string, account: string = DEFAULT_GH_ACCOUNT): Promise<DevPR[]> | undefined {
    const hit = this.cache.get(prCacheKey(repoPath, account));
    return hit && this.now() - hit.at < CACHE_MS * 5 ? hit.value : undefined;
  }

  static forBranch(prs: DevPR[], branch: string | undefined): DevPR | undefined {
    if (!branch || branch === 'main' || branch === 'master') return undefined;
    const mine = prs.filter((p) => p.headRefName === branch);
    return mine.find((p) => p.state === 'OPEN') ?? mine[0];
  }
}
