import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { defaultGitRunner } from './git-loop.js';
import { maskSecrets } from './instructions.js';

export const MAX_LANDER_BATCH_SIZE = 3;

const candidateSchema = z.object({
  prNumber: z.number().int().positive(),
  prUrl: z.string().min(1),
  title: z.string(),
  branch: z.string().min(1),
  headSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  reviewPassed: z.boolean(),
  reviewHeadSha: z.string(),
});
export type LanderCandidate = z.infer<typeof candidateSchema>;

const entrySchema = candidateSchema.extend({
  status: z.enum(['queued', 'merging', 'landed', 'kicked']),
  reason: z.enum(['fetch_failed', 'merge_conflict', 'verification_failed', 'merge_rejected']).optional(),
  detail: z.string().optional(),
});
export type LanderEntry = z.infer<typeof entrySchema>;

export interface LanderOptions {
  repoPath: string;
  baseBranch?: string;
  batchSize?: number;
  /** Omit both paths to keep the queue in memory. */
  axHome?: string;
  statePath?: string;
  /** Return a failure for a deterministic check. Throw on infrastructure errors to pause the queue. */
  verify: (cwd: string, batch: readonly Readonly<LanderCandidate>[]) => Promise<{ ok: true } | { ok: false; detail: string }>;
  /** Enforce the head SHA and target branch. Return merged:false for a definite refusal, throw if uncertain. */
  mergePr: (request: { prNumber: number; headSha: string; mergeMethod: 'squash' }) =>
    Promise<void | { merged: boolean; message?: string }>;
}

export function assertLanderReview(candidate: LanderCandidate): void {
  if (candidate.reviewPassed !== true || !candidate.headSha || candidate.reviewHeadSha !== candidate.headSha) {
    throw new Error(`review_required: PR #${candidate.prNumber} needs review at its exact head SHA`);
  }
  candidateSchema.parse(candidate);
}

export function splitLanderBatch<T>(batch: readonly T[]): [T[], T[]] {
  const mid = Math.ceil(batch.length / 2);
  return [batch.slice(0, mid), batch.slice(mid)];
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await defaultGitRunner(args, cwd, 60_000);
  if (result.code !== 0) throw new Error(maskSecrets(result.stderr || result.stdout || `git ${args[0]} failed`));
  return result.stdout.trim();
}

/** A branch or PR ref may have advanced. Only the reviewed object can satisfy this check. */
async function ensureReviewedHead(cwd: string, entry: LanderCandidate, hasOrigin: boolean): Promise<boolean> {
  const present = async () =>
    (await defaultGitRunner(['cat-file', '-e', `${entry.headSha}^{commit}`], cwd)).code === 0;
  if (await present()) return true;
  if (!hasOrigin) return false;

  const branch = `refs/heads/${entry.branch}`;
  for (const ref of [entry.headSha, branch, `refs/pull/${entry.prNumber}/head`]) {
    // Never accept an option, wildcard or destination refspec from candidate metadata.
    if (ref === branch && (await defaultGitRunner(['check-ref-format', branch], cwd)).code !== 0) continue;
    await defaultGitRunner(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ref], cwd, 60_000);
    if (await present()) return true;
  }
  return false;
}

type Integration =
  | { ok: true; heads: string[] }
  | { ok: false; reason: 'merge_conflict' | 'verification_failed'; detail: string };

async function integrate(options: LanderOptions, base: string, batch: LanderEntry[]): Promise<Integration> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-lander-'));
  const cwd = path.join(root, 'integration');
  let attached = false;
  try {
    await git(options.repoPath, 'worktree', 'add', '--detach', cwd, base);
    attached = true;
    const heads: string[] = [];
    // Only synthetic merge and commit commands bypass local hooks. Verification keeps the repo config.
    const noHooks = ['-c', 'core.hooksPath=/dev/null'];
    for (const entry of batch) {
      // Mirror PR squash ancestry. A normal merge commit could hide a conflict in a stacked PR.
      const merge = await defaultGitRunner([...noHooks, 'merge', '--squash', '--no-commit', entry.headSha], cwd, 60_000);
      if (merge.code !== 0) {
        const files = await git(cwd, 'diff', '--name-only', '--diff-filter=U');
        if (!files) throw new Error(maskSecrets(merge.stderr || merge.stdout || 'git merge failed'));
        return { ok: false, reason: 'merge_conflict', detail: `PR #${entry.prNumber}: ${files}` };
      }
      await git(cwd, ...noHooks, '-c', 'user.name=Latte Lander', '-c', 'user.email=lander@example.invalid',
        'commit', '--no-gpg-sign', '--allow-empty', '-m', `Integration #${entry.prNumber}`);
      heads.push(await git(cwd, 'rev-parse', 'HEAD'));
    }
    const check = await options.verify(cwd, batch.map(entry => candidateSchema.parse(entry)));
    return check.ok === true
      ? { ok: true, heads }
      : { ok: false, reason: 'verification_failed', detail: maskSecrets(check.detail) };
  } finally {
    // --squash leaves no MERGE_HEAD to abort. Removing the detached checkout also drops its conflicted index.
    // If Git refuses removal, keep the registered checkout intact and pause before merging.
    if (attached) await git(options.repoPath, 'worktree', 'remove', '--force', cwd);
    await fs.rm(root, { recursive: true, force: true });
  }
}

// All linked checkouts and queue instances in this process share one writer per git common directory.
const writers = new Map<string, Promise<void>>();

export class LanderQueue {
  private readonly repo: string;
  private readonly base: string;
  private readonly file?: string;
  private readonly batchSize: number;
  private entries: LanderEntry[] = [];

  constructor(private readonly options: LanderOptions) {
    this.batchSize = options.batchSize ?? MAX_LANDER_BATCH_SIZE;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > MAX_LANDER_BATCH_SIZE) {
      throw new RangeError('batchSize must be 1..3');
    }
    this.base = options.baseBranch ?? 'main';
    this.repo = realpathSync(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: options.repoPath, encoding: 'utf8', timeout: 10_000 }).trim());
    const repoId = createHash('sha256').update(this.repo).digest('hex').slice(0, 12);
    this.file = options.statePath ?? (options.axHome && path.join(options.axHome, 'dev-studio', `lander-queue-${repoId}.json`));
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = writers.get(this.repo) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (this.file) {
        const raw = await fs.readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        this.entries = raw === undefined ? [] : z.object({
          repo: z.literal(this.repo), base: z.literal(this.base), entries: z.array(entrySchema),
        }).parse(JSON.parse(raw)).entries;
        for (const entry of this.entries) assertLanderReview(entry);
      }
      return fn();
    });
    const tail = next.then(() => {}, () => {});
    writers.set(this.repo, tail);
    try {
      return await next;
    } finally {
      if (writers.get(this.repo) === tail) writers.delete(this.repo);
    }
  }

  private async save(): Promise<void> {
    if (!this.file) return;
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify({ repo: this.repo, base: this.base, entries: this.entries }),
        { mode: 0o600, flag: 'wx' });
      await fs.rename(tmp, this.file);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async enqueue(candidate: LanderCandidate): Promise<void> {
    const input = candidateSchema.parse(candidate);
    assertLanderReview(input);
    return this.exclusive(async () => {
      if (this.entries.some(e => e.status !== 'kicked' && (e.headSha === input.headSha || e.prNumber === input.prNumber))) {
        throw new Error(`duplicate_pr: #${input.prNumber}`);
      }
      this.entries = this.entries.filter(e => e.prNumber !== input.prNumber);
      this.entries.push({ ...input, status: 'queued' });
      await this.save();
    });
  }

  list(): Promise<LanderEntry[]> {
    return this.exclusive(async () => structuredClone(this.entries));
  }

  /** Drain in FIFO order. An uncertain remote outcome requires reconciliation before retrying. */
  drain(): Promise<LanderEntry[]> {
    return this.exclusive(async () => {
      const uncertain = this.entries.find(e => e.status === 'merging');
      if (uncertain) throw new Error(`Check remote merge outcome for PR #${uncertain.prNumber} before resuming`);
      const pending = this.entries.filter(e => e.status === 'queued');
      if (!pending.length) return [];

      const cwd = this.options.repoPath;
      const ref = `refs/remotes/origin/${this.base}`;
      await git(cwd, 'check-ref-format', ref);
      const hasOrigin = (await git(cwd, 'remote')).split('\n').includes('origin');
      const readBase = async () => {
        if (hasOrigin) await git(cwd, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', `refs/heads/${this.base}:${ref}`);
        const localOnly = !hasOrigin && (await defaultGitRunner(['show-ref', '--verify', '--quiet', ref], cwd)).code !== 0;
        return git(cwd, 'rev-parse', '--verify', `${localOnly ? 'refs/heads/' + this.base : ref}^{commit}`);
      };
      let base = await readBase();
      const visit = async (batch: LanderEntry[]): Promise<void> => {
        const result = await integrate(this.options, base, batch);
        // A long-running check may have raced another change outside this process.
        if (hasOrigin && await readBase() !== base) {
          throw new Error(`origin/${this.base} changed during verification; drain again to reverify`);
        }
        if (!result.ok) {
          if (batch.length > 1) {
            // Logarithmic split depth. Rebuild the right half on the surviving left prefix,
            // including when the adapter has no remote (offline integration tests).
            const [left, right] = splitLanderBatch(batch);
            await visit(left);
            await visit(right);
          } else {
            Object.assign(batch[0]!, { status: 'kicked', reason: result.reason, detail: result.detail });
            await this.save();
          }
          return;
        }

        for (const [index, entry] of batch.entries()) {
          assertLanderReview(entry);
          entry.status = 'merging';
          await this.save();
          const response = await this.options.mergePr({
            prNumber: entry.prNumber, headSha: entry.headSha, mergeMethod: 'squash',
          });
          if (response !== undefined && response.merged !== true) {
            entry.status = 'kicked';
            entry.reason = 'merge_rejected';
            entry.detail = maskSecrets(response.message ?? 'PR merge rejected');
            await this.save();
            // The remaining candidates were verified with the rejected change. Start over.
            if (hasOrigin) base = await readBase();
            if (index + 1 < batch.length) await visit(batch.slice(index + 1));
            return;
          }
          entry.status = 'landed';
          await this.save();
          base = result.heads[index]!;
          if (hasOrigin) {
            const actual = await readBase();
            if (await git(cwd, 'rev-parse', `${actual}^{tree}`) !== await git(cwd, 'rev-parse', `${base}^{tree}`)) {
              throw new Error(`origin/${this.base} diverged after PR #${entry.prNumber}; reverify before continuing`);
            }
            base = actual;
          }
        }
      };
      for (let i = 0; i < pending.length; i += this.batchSize) {
        const ready: LanderEntry[] = [];
        for (const entry of pending.slice(i, i + this.batchSize)) {
          if (await ensureReviewedHead(cwd, entry, hasOrigin)) {
            ready.push(entry);
          } else {
            entry.status = 'kicked';
            entry.reason = 'fetch_failed';
            entry.detail = `PR #${entry.prNumber}: reviewed commit ${entry.headSha} unavailable`;
            await this.save();
          }
        }
        if (ready.length) await visit(ready);
      }
      return structuredClone(pending);
    });
  }
}
