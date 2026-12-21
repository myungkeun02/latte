/** Non-locking read-only git environment, priority-tiered admission queue, and index.lock wait helper. */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type GitLane = 'general' | 'network' | 'checkout';
export type GitPriority = 'interactive' | 'normal' | 'background';

export interface GitLaneLimit {
  base: number;
  interactiveHeadroom: number;
}

export const DEFAULT_GIT_LANE_LIMITS: Readonly<Record<GitLane, GitLaneLimit>> = {
  general: { base: 4, interactiveHeadroom: 2 },
  network: { base: 3, interactiveHeadroom: 1 },
  checkout: { base: 2, interactiveHeadroom: 1 },
};

export const DEFAULT_GIT_WAIT_AGING_MS = 15_000;

const PRIORITY_RANK: Record<GitPriority, number> = {
  background: 0,
  normal: 1,
  interactive: 2,
};

/**
 * Non-locking, non-interactive environment for read-only git inspection commands.
 * Prevents background git status/diff/rev-parse calls from acquiring `.git/index.lock`,
 * triggering lazy fetches, prompting on TTY, or invoking arbitrary network protocols.
 */
export function readOnlyGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
  };
}

/** Non-interactive environment for mutating or network git commands (preserves protocols). */
export function nonInteractiveGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: baseEnv.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  };
}

interface Waiter {
  priority: GitPriority;
  enqueuedAt: number;
  seq: number;
  resolve: () => void;
}

interface LaneState {
  active: number;
  queue: Waiter[];
  ageTimer?: ReturnType<typeof setTimeout>;
}

export interface GitAdmissionQueueOptions {
  limits?: Partial<Record<GitLane, GitLaneLimit>>;
  agingMs?: number;
  now?: () => number;
}

export interface GitLaneStats {
  active: number;
  queued: number;
  base: number;
  headroom: number;
}

/**
 * Priority-tiered concurrency limiter for git subprocesses.
 * Reserves extra interactive headroom per lane and promotes long-waiting tasks via wait aging.
 */
export class GitAdmissionQueue {
  private readonly limits: Record<GitLane, GitLaneLimit>;
  private readonly agingMs: number;
  private readonly now: () => number;
  private seq = 0;
  private readonly lanes: Record<GitLane, LaneState> = {
    general: { active: 0, queue: [] },
    network: { active: 0, queue: [] },
    checkout: { active: 0, queue: [] },
  };

  constructor(opts: GitAdmissionQueueOptions = {}) {
    this.limits = {
      general: opts.limits?.general ?? DEFAULT_GIT_LANE_LIMITS.general,
      network: opts.limits?.network ?? DEFAULT_GIT_LANE_LIMITS.network,
      checkout: opts.limits?.checkout ?? DEFAULT_GIT_LANE_LIMITS.checkout,
    };
    this.agingMs = Math.max(1, opts.agingMs ?? DEFAULT_GIT_WAIT_AGING_MS);
    this.now = opts.now ?? (() => Date.now());
  }

  private effectiveRank(w: Waiter, nowMs: number): number {
    const waited = Math.max(0, nowMs - w.enqueuedAt);
    return PRIORITY_RANK[w.priority] + Math.floor(waited / this.agingMs);
  }

  private canUseHeadroom(w: Waiter, nowMs: number): boolean {
    return w.priority === 'interactive' || this.effectiveRank(w, nowMs) >= PRIORITY_RANK.interactive;
  }

  private pickNextIndex(lane: GitLane, state: LaneState, nowMs: number): number {
    const lim = this.limits[lane];
    const maxTotal = lim.base + lim.interactiveHeadroom;
    if (state.active >= maxTotal || !state.queue.length) return -1;
    const headroomOnly = state.active >= lim.base;

    let bestIdx = -1;
    let bestRank = -1;
    let bestSeq = Infinity;
    for (let i = 0; i < state.queue.length; i++) {
      const w = state.queue[i]!;
      if (headroomOnly && !this.canUseHeadroom(w, nowMs)) continue;
      const rank = this.effectiveRank(w, nowMs);
      if (rank > bestRank || (rank === bestRank && w.seq < bestSeq)) {
        bestRank = rank;
        bestSeq = w.seq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private scheduleAgingWake(lane: GitLane, state: LaneState, nowMs: number): void {
    if (state.ageTimer) { clearTimeout(state.ageTimer); state.ageTimer = undefined; }
    const lim = this.limits[lane];
    if (!state.queue.length || state.active < lim.base || state.active >= lim.base + lim.interactiveHeadroom) return;
    let soonestMs = Infinity;
    for (const w of state.queue) {
      const tiersNeeded = Math.max(0, PRIORITY_RANK.interactive - PRIORITY_RANK[w.priority]);
      if (tiersNeeded <= 0) continue;
      const readyAt = w.enqueuedAt + tiersNeeded * this.agingMs;
      const delta = Math.max(1, readyAt - nowMs);
      if (delta < soonestMs) soonestMs = delta;
    }
    if (Number.isFinite(soonestMs)) {
      state.ageTimer = setTimeout(() => {
        state.ageTimer = undefined;
        this.pump(lane);
      }, soonestMs);
      state.ageTimer.unref?.();
    }
  }

  private pump(lane: GitLane): void {
    const state = this.lanes[lane];
    const nowMs = this.now();
    for (;;) {
      const idx = this.pickNextIndex(lane, state, nowMs);
      if (idx < 0) break;
      const [next] = state.queue.splice(idx, 1);
      if (!next) break;
      state.active += 1;
      next.resolve();
    }
    this.scheduleAgingWake(lane, state, nowMs);
  }

  acquire(lane: GitLane = 'general', priority: GitPriority = 'normal'): Promise<() => void> {
    const state = this.lanes[lane];
    const lim = this.limits[lane];
    const cap = priority === 'interactive' ? lim.base + lim.interactiveHeadroom : lim.base;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.active = Math.max(0, state.active - 1);
      this.pump(lane);
    };

    if (state.queue.length === 0 && state.active < cap) {
      state.active += 1;
      return Promise.resolve(release);
    }

    return new Promise<() => void>((resolve) => {
      state.queue.push({
        priority,
        enqueuedAt: this.now(),
        seq: ++this.seq,
        resolve: () => resolve(release),
      });
      this.pump(lane);
    });
  }

  async run<T>(opts: { lane?: GitLane; priority?: GitPriority }, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire(opts.lane ?? 'general', opts.priority ?? 'normal');
    try { return await fn(); }
    finally { release(); }
  }

  stats(): Record<GitLane, GitLaneStats> {
    return {
      general: { active: this.lanes.general.active, queued: this.lanes.general.queue.length, base: this.limits.general.base, headroom: this.limits.general.interactiveHeadroom },
      network: { active: this.lanes.network.active, queued: this.lanes.network.queue.length, base: this.limits.network.base, headroom: this.limits.network.interactiveHeadroom },
      checkout: { active: this.lanes.checkout.active, queued: this.lanes.checkout.queue.length, base: this.limits.checkout.base, headroom: this.limits.checkout.interactiveHeadroom },
    };
  }
}

export const defaultGitQueue = new GitAdmissionQueue();

/** Resolves the `.git` directory for a repository root, linked worktree, or existing gitDir. */
export async function resolveGitDir(repoOrGitDir: string): Promise<string | null> {
  if (!repoOrGitDir) return null;
  const abs = path.resolve(repoOrGitDir);
  const directHead = path.join(abs, 'HEAD');
  if (await fs.stat(directHead).then((s) => s.isFile(), () => false)) return abs;

  const dotGit = path.join(abs, '.git');
  const st = await fs.lstat(dotGit).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const raw = await fs.readFile(dotGit, 'utf8').catch(() => '');
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
    if (m?.[1]) return path.resolve(abs, m[1]);
  }
  return null;
}

export interface IndexLockWaitOptions {
  pollMs?: number;
  maxWaitMs?: number;
  staleMs?: number;
  now?: () => number;
}

export interface IndexLockWaitResult {
  released: boolean;
  waitedMs: number;
  stale: boolean;
  signature?: string;
}

/**
 * Waits for `<gitDir>/index.lock` to be released (50ms poll up to 1s by default).
 * Tracks `mtimeMs:ino` across polls to distinguish an active writer from a stale lock file.
 */
export async function waitForIndexLockRelease(
  gitDirOrRepo: string,
  opts: IndexLockWaitOptions = {},
): Promise<IndexLockWaitResult> {
  const pollMs = Math.max(5, opts.pollMs ?? 50);
  const maxWaitMs = Math.max(0, opts.maxWaitMs ?? 1_000);
  const staleMs = Math.max(0, opts.staleMs ?? maxWaitMs);
  const now = opts.now ?? (() => Date.now());

  const resolvedGitDir = (await resolveGitDir(gitDirOrRepo)) ?? path.resolve(gitDirOrRepo);
  const lockPath = path.join(resolvedGitDir, 'index.lock');

  const statLock = () => fs.stat(lockPath).catch(() => null);
  let st = await statLock();
  if (!st) return { released: true, waitedMs: 0, stale: false };

  const startMs = now();
  let sig = `${st.mtimeMs}:${st.ino}`;
  let changed = false;

  while (now() - startMs < maxWaitMs) {
    const remaining = maxWaitMs - (now() - startMs);
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, remaining))));
    st = await statLock();
    if (!st) return { released: true, waitedMs: Math.max(0, now() - startMs), stale: false };
    const nextSig = `${st.mtimeMs}:${st.ino}`;
    if (nextSig !== sig) {
      changed = true;
      sig = nextSig;
    }
  }

  const waitedMs = Math.max(0, now() - startMs);
  const ageMs = Math.max(0, now() - st.mtimeMs);
  return { released: false, waitedMs, stale: !changed || ageMs >= staleMs, signature: sig };
}

/** Runs a read-only git command through the admission queue with non-locking env. */
export function execGitReadOnly(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; maxBuffer?: number; priority?: GitPriority; queue?: GitAdmissionQueue } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const queue = opts.queue ?? defaultGitQueue;
  return queue.run({ lane: 'general', priority: opts.priority ?? 'background' }, async () => {
    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd,
        timeout: opts.timeoutMs ?? 4_000,
        maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024,
        env: readOnlyGitEnv(),
      });
      return { stdout: String(stdout), stderr: String(stderr), code: 0 };
    } catch (e) {
      const err = e as { stdout?: unknown; stderr?: unknown; code?: unknown; message?: unknown };
      return {
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message ?? ''),
        code: typeof err.code === 'number' ? err.code : 1,
      };
    }
  });
}
