/** Zero-subprocess worktree diff stamp and generation-fenced settled diff cache. */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveGitDir } from './git-exec.js';

export const RACY_WRITE_MARGIN_MS = 2_000;
export const DEFAULT_DIFF_CACHE_MAX_CHARS = 8 * 1024 * 1024;
export const DEFAULT_DIFF_CACHE_IDLE_MS = 10 * 60_000;
const DEFAULT_MAX_STAMP_ENTRIES = 2_000;

const SKIP_DIRS = new Set([
  '.git',
  '.ax-worktrees',
  'node_modules',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.turbo',
  '.cache',
]);

export interface WorktreeDiffStamp {
  stamp: string;
  newestTimestampMs: number;
  settled: boolean;
  headOid: string;
}

export interface ComputeStampOptions {
  now?: () => number;
  racyMarginMs?: number;
  maxEntries?: number;
}

async function resolveCommonGitDir(gitDir: string): Promise<string> {
  const raw = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '');
  const trimmed = raw.trim();
  return trimmed ? path.resolve(gitDir, trimmed) : gitDir;
}

async function readRefOid(gitDir: string, commonDir: string): Promise<{ oid: string; mtimeMs: number }> {
  const headPath = path.join(gitDir, 'HEAD');
  const [headRaw, headSt] = await Promise.all([
    fs.readFile(headPath, 'utf8').catch(() => ''),
    fs.stat(headPath).catch(() => null),
  ]);
  let mtimeMs = headSt ? Math.max(headSt.mtimeMs, headSt.ctimeMs) : 0;
  const trimmed = headRaw.trim();
  if (!trimmed) return { oid: '', mtimeMs };

  if (!trimmed.startsWith('ref:')) {
    return { oid: trimmed, mtimeMs };
  }

  const refName = trimmed.slice(4).trim();
  for (const base of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
    const loosePath = path.join(base, refName);
    const [looseRaw, looseSt] = await Promise.all([
      fs.readFile(loosePath, 'utf8').catch(() => ''),
      fs.stat(loosePath).catch(() => null),
    ]);
    if (looseSt) {
      mtimeMs = Math.max(mtimeMs, looseSt.mtimeMs, looseSt.ctimeMs);
      return { oid: looseRaw.trim(), mtimeMs };
    }
  }

  const packedPath = path.join(commonDir, 'packed-refs');
  const [packedRaw, packedSt] = await Promise.all([
    fs.readFile(packedPath, 'utf8').catch(() => ''),
    fs.stat(packedPath).catch(() => null),
  ]);
  if (packedSt) {
    mtimeMs = Math.max(mtimeMs, packedSt.mtimeMs, packedSt.ctimeMs);
    for (const line of packedRaw.split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const space = line.indexOf(' ');
      if (space > 0 && line.slice(space + 1).trim() === refName) {
        return { oid: line.slice(0, space).trim(), mtimeMs };
      }
    }
  }

  return { oid: `unborn:${refName}`, mtimeMs };
}

/**
 * Computes an opaque worktree stamp without spawning `git` by reading `.git/HEAD`,
 * loose ref / `packed-refs`, `stat(index)`, and working tree `lstat` metadata.
 * Sets `settled: false` when any observed timestamp is within the 2000ms racy-write window.
 */
export async function computeWorktreeDiffStamp(
  repoPath: string,
  opts: ComputeStampOptions = {},
): Promise<WorktreeDiffStamp | null> {
  if (!repoPath) return null;
  const root = path.resolve(repoPath);
  const gitDir = await resolveGitDir(root);
  if (!gitDir) return null;

  const now = opts.now ?? (() => Date.now());
  const racyMarginMs = opts.racyMarginMs ?? RACY_WRITE_MARGIN_MS;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_STAMP_ENTRIES;

  const commonDir = await resolveCommonGitDir(gitDir);
  const [{ oid: headOid, mtimeMs: refTimeMs }, indexSt] = await Promise.all([
    readRefOid(gitDir, commonDir),
    fs.stat(path.join(gitDir, 'index')).catch(() => null),
  ]);

  let newestTimestampMs = refTimeMs;
  const hash = crypto.createHash('sha256');
  hash.update(`H:${headOid}\n`);
  if (indexSt) {
    newestTimestampMs = Math.max(newestTimestampMs, indexSt.mtimeMs, indexSt.ctimeMs);
    hash.update(`I:${indexSt.mtimeMs}:${indexSt.ctimeMs}:${indexSt.size}:${indexSt.ino}\n`);
  } else {
    hash.update('I:missing\n');
  }

  let visited = 0;
  let exceeded = false;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    if (exceeded) return;
    const dirSt = await fs.lstat(dir).catch(() => null);
    if (!dirSt || !dirSt.isDirectory()) return;
    newestTimestampMs = Math.max(newestTimestampMs, dirSt.mtimeMs, dirSt.ctimeMs);
    hash.update(`D:${relPrefix || '.'}:${dirSt.mtimeMs}:${dirSt.ctimeMs}:${dirSt.ino}\n`);

    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      visited += 1;
      if (visited > maxEntries) { exceeded = true; return; }
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const st = await fs.lstat(full).catch(() => null);
      if (!st) continue;
      newestTimestampMs = Math.max(newestTimestampMs, st.mtimeMs, st.ctimeMs);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        await walk(full, rel);
        if (exceeded) return;
      } else {
        hash.update(`F:${rel}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}\n`);
      }
    }
  };

  await walk(root, '');
  if (exceeded) return null;

  const nowMs = now();
  const settled = newestTimestampMs > 0 && nowMs - newestTimestampMs >= racyMarginMs;
  return {
    stamp: hash.digest('hex'),
    newestTimestampMs,
    settled,
    headOid,
  };
}

interface CacheEntry<T> {
  stamp: string;
  value: T;
  chars: number;
  lastAccessMs: number;
}

export interface SettledDiffCacheOptions<T> {
  maxChars?: number;
  idleEvictMs?: number;
  racyMarginMs?: number;
  now?: () => number;
  sizeOf?: (value: T) => number;
}

function estimateChars(value: unknown): number {
  if (typeof value === 'string') return value.length;
  try { return JSON.stringify(value)?.length ?? 0; } catch { return 256; }
}

/**
 * Generation-fenced LRU cache for settled worktree diffs/statuses.
 * - Refuses to cache stamps inside the 2000ms racy-write window.
 * - Refuses to store results if `invalidate(repoPath)` bumped generation during computation.
 * - Enforces an 8 MB char cap and 10 min idle eviction.
 */
export class SettledDiffCache<T> {
  private readonly maxChars: number;
  private readonly idleEvictMs: number;
  private readonly racyMarginMs: number;
  private readonly now: () => number;
  private readonly sizeOf: (value: T) => number;
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly generations = new Map<string, number>();
  private totalChars = 0;

  constructor(opts: SettledDiffCacheOptions<T> = {}) {
    this.maxChars = Math.max(1, opts.maxChars ?? DEFAULT_DIFF_CACHE_MAX_CHARS);
    this.idleEvictMs = Math.max(1, opts.idleEvictMs ?? DEFAULT_DIFF_CACHE_IDLE_MS);
    this.racyMarginMs = Math.max(0, opts.racyMarginMs ?? RACY_WRITE_MARGIN_MS);
    this.now = opts.now ?? (() => Date.now());
    this.sizeOf = opts.sizeOf ?? estimateChars;
  }

  private keyOf(repoPath: string): string {
    return path.resolve(repoPath);
  }

  private evictIdle(nowMs: number): void {
    for (const [k, e] of this.entries) {
      if (nowMs - e.lastAccessMs >= this.idleEvictMs) {
        this.entries.delete(k);
        this.totalChars = Math.max(0, this.totalChars - e.chars);
      }
    }
  }

  beginRead(repoPath: string): number {
    return this.generations.get(this.keyOf(repoPath)) ?? 0;
  }

  invalidate(repoPath: string): number {
    const k = this.keyOf(repoPath);
    const next = (this.generations.get(k) ?? 0) + 1;
    this.generations.set(k, next);
    const old = this.entries.get(k);
    if (old) {
      this.entries.delete(k);
      this.totalChars = Math.max(0, this.totalChars - old.chars);
    }
    return next;
  }

  invalidateAll(): void {
    for (const k of new Set([...this.generations.keys(), ...this.entries.keys()])) {
      this.generations.set(k, (this.generations.get(k) ?? 0) + 1);
    }
    this.entries.clear();
    this.totalChars = 0;
  }

  get(repoPath: string, stamp: string): T | undefined {
    const nowMs = this.now();
    this.evictIdle(nowMs);
    const k = this.keyOf(repoPath);
    const hit = this.entries.get(k);
    if (!hit || hit.stamp !== stamp) return undefined;
    hit.lastAccessMs = nowMs;
    this.entries.delete(k);
    this.entries.set(k, hit);
    return hit.value;
  }

  set(repoPath: string, stampInfo: WorktreeDiffStamp, value: T, readGeneration: number): boolean {
    const nowMs = this.now();
    if (!stampInfo.settled || nowMs - stampInfo.newestTimestampMs < this.racyMarginMs) return false;
    const k = this.keyOf(repoPath);
    if ((this.generations.get(k) ?? 0) !== readGeneration) return false;

    const chars = Math.max(1, this.sizeOf(value));
    if (chars > this.maxChars) return false;

    this.evictIdle(nowMs);
    const prev = this.entries.get(k);
    if (prev) {
      this.entries.delete(k);
      this.totalChars = Math.max(0, this.totalChars - prev.chars);
    }
    while (this.totalChars + chars > this.maxChars && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalChars = Math.max(0, this.totalChars - oldest.chars);
    }
    this.entries.set(k, { stamp: stampInfo.stamp, value, chars, lastAccessMs: nowMs });
    this.totalChars += chars;
    return true;
  }

  async getOrCompute(
    repoPath: string,
    compute: () => Promise<T>,
    opts: { maxEntries?: number } = {},
  ): Promise<T> {
    const gen = this.beginRead(repoPath);
    const stampOpts: ComputeStampOptions = {
      now: this.now,
      racyMarginMs: this.racyMarginMs,
      ...(opts.maxEntries !== undefined ? { maxEntries: opts.maxEntries } : {}),
    };
    const before = await computeWorktreeDiffStamp(repoPath, stampOpts);
    if (before) {
      const hit = this.get(repoPath, before.stamp);
      if (hit !== undefined) return hit;
    }

    const value = await compute();
    if (before) {
      const after = await computeWorktreeDiffStamp(repoPath, stampOpts);
      if (after && after.stamp === before.stamp && after.settled) {
        this.set(repoPath, after, value, gen);
      }
    }
    return value;
  }

  stats(): { size: number; totalChars: number; maxChars: number } {
    return { size: this.entries.size, totalChars: this.totalChars, maxChars: this.maxChars };
  }
}

const repoCaches = new Set<SettledDiffCache<unknown>>();

export function registerRepoDiffCache<T>(cache: SettledDiffCache<T>): SettledDiffCache<T> {
  repoCaches.add(cache as SettledDiffCache<unknown>);
  return cache;
}

export function invalidateRepoDiffCache(repoPath: string): void {
  for (const cache of repoCaches) cache.invalidate(repoPath);
}
