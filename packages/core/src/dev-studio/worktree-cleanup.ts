/** Safe lifecycle cleanup for Dev Studio `.ax-worktrees/<slug>` checkouts. */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { defaultGitQueue, nonInteractiveGitEnv, readOnlyGitEnv } from './internal/git-exec.js';
import { isHeadEquivalentToMergedPr } from './internal/git-merge-equivalence.js';

const execFileAsync = promisify(execFile);
export const AX_TRASH_PREFIX = '.ax-trash-';
const AX_TRASH_NAME_RE = /^\.ax-trash-[0-9a-f-]+$/i;
const AX_WT_RE = /^(.+)\/\.ax-worktrees\/([^/]+)$/;

export const isAxWorktreePath = (p: string): boolean => {
  const m = AX_WT_RE.exec(path.resolve(p));
  return Boolean(m && m[2] !== '.' && m[2] !== '..' && !m[2]!.includes(path.sep) && !m[2]!.startsWith(AX_TRASH_PREFIX));
};

export const parentRepoOfWorktree = (p: string): string | null => {
  const norm = path.resolve(p), m = AX_WT_RE.exec(norm);
  return m && isAxWorktreePath(norm) ? m[1]! : null;
};

const gitRead = (cwd: string, args: string[], timeout = 15_000): Promise<string> =>
  defaultGitQueue.run({ lane: 'general', priority: 'normal' }, async () =>
    String((await execFileAsync('git', args, { cwd, timeout, env: readOnlyGitEnv() })).stdout).trim(),
  );
const gitWrite = (cwd: string, args: string[], timeout = 30_000): Promise<string> =>
  defaultGitQueue.run({ lane: 'checkout', priority: 'interactive' }, async () =>
    String((await execFileAsync('git', args, { cwd, timeout, env: nonInteractiveGitEnv() })).stdout).trim(),
  );
const gitQuiet = (cwd: string, args: string[]): Promise<string> => gitRead(cwd, args).catch(() => '');
const gitWriteQuiet = (cwd: string, args: string[]): Promise<string> => gitWrite(cwd, args).catch(() => '');
const gitRefExists = (cwd: string, ref: string): Promise<boolean> =>
  gitRead(cwd, ['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);

export interface WorktreeInspection { exists: boolean; dirty: boolean; unpushed: boolean; branch?: string; mergeEquivalent?: boolean }
export interface InspectWorktreeOptions { prHeadSha?: string; baseBranch?: string }
export interface WorktreeRemoveOptions extends InspectWorktreeOptions { force?: boolean; awaitTrashRm?: boolean }
export interface WorktreeRemoveResult { removed: boolean; reason?: 'not_ax_worktree' | 'pruned' | 'dirty' | 'unpushed' | 'failed'; trashPath?: string }

async function resolveCompareBase(norm: string, branch?: string): Promise<string> {
  const up = await gitQuiet(norm, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (up) return up;
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) if (await gitRefExists(norm, ref)) return ref;
  const parent = parentRepoOfWorktree(norm);
  if (!parent) return '';
  const parentHead = await gitQuiet(parent, ['symbolic-ref', '--short', 'HEAD']);
  for (const cand of [parentHead, 'main', 'master']) {
    if (cand && cand !== branch && await gitRefExists(parent, `refs/heads/${cand}`)) return cand;
  }
  return (await gitRefExists(parent, 'HEAD')) ? gitQuiet(parent, ['rev-parse', 'HEAD']) : '';
}

/** Checks whether a worktree exists on disk and whether it has uncommitted or unpushed work. */
export async function inspectWorktree(worktreePath: string, opts: InspectWorktreeOptions = {}): Promise<WorktreeInspection> {
  const norm = path.resolve(worktreePath);
  if (!fsSync.existsSync(norm)) return { exists: false, dirty: false, unpushed: false };
  const dirty = await gitRead(norm, ['status', '--porcelain']).then((s) => s.length > 0, () => true);
  const b = await gitQuiet(norm, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = b && b !== 'HEAD' ? b : undefined;
  let unpushed = false;
  let mergeEquivalent = false;
  try {
    const base = opts.baseBranch?.trim() || (await resolveCompareBase(norm, branch));
    if (base) {
      const ahead = Number(await gitRead(norm, ['rev-list', '--count', `${base}..HEAD`]));
      if (ahead > 0) {
        const headSha = await gitQuiet(norm, ['rev-parse', 'HEAD']);
        const equiv = await isHeadEquivalentToMergedPr({
          repoPath: norm,
          baseBranch: base,
          ...(opts.prHeadSha ? { prHeadSha: opts.prHeadSha } : {}),
          ...(headSha ? { headSha } : {}),
        });
        if (equiv) mergeEquivalent = true;
        else unpushed = true;
      }
    }
  } catch { /* ignore */ }
  return {
    exists: true,
    dirty,
    unpushed,
    ...(branch ? { branch } : {}),
    ...(mergeEquivalent ? { mergeEquivalent: true } : {}),
  };
}

/** Sweeps crash-abandoned `.ax-trash-*` directories inside `.ax-worktrees`. */
export async function sweepAxTrash(worktreesRoot: string): Promise<{ swept: string[]; failed: string[] }> {
  const root = path.resolve(worktreesRoot);
  const swept: string[] = [], failed: string[] = [];
  let entries: string[];
  try { entries = await fs.readdir(root); } catch { return { swept, failed }; }
  for (const name of entries) {
    if (!AX_TRASH_NAME_RE.test(name)) continue;
    const full = path.join(root, name);
    try {
      const st = await fs.lstat(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      await fs.rm(full, { recursive: true, force: true });
      swept.push(full);
    } catch { failed.push(full); }
  }
  return { swept, failed };
}

/** Safely removes one `.ax-worktrees/<slug>` worktree via O(1) same-volume rename-to-trash, prunes metadata, and deletes temporary `ax/*` branch. */
export async function removeSessionWorktree(worktreePath: string, opts: WorktreeRemoveOptions = {}): Promise<WorktreeRemoveResult> {
  const norm = path.resolve(worktreePath), parent = parentRepoOfWorktree(norm);
  if (!parent) return { removed: false, reason: 'not_ax_worktree' };
  const info = await inspectWorktree(norm, opts);
  if (!info.exists) { await gitWriteQuiet(parent, ['worktree', 'prune']); return { removed: true, reason: 'pruned' }; }
  if (!opts.force && info.dirty) return { removed: false, reason: 'dirty' };
  if (!opts.force && info.unpushed) return { removed: false, reason: 'unpushed' };

  const cleanupBranch = async () => {
    if (info.branch?.startsWith('ax/') && info.branch !== 'main' && info.branch !== 'master') {
      await gitWriteQuiet(parent, ['branch', opts.force || info.mergeEquivalent ? '-D' : '-d', info.branch]);
    }
  };

  try {
    const preSt = await fs.lstat(norm, { bigint: true });
    if (!preSt.isDirectory() || preSt.isSymbolicLink()) throw new Error('not_worktree_dir');
    await fs.lstat(path.join(norm, '.git'));
    const trashPath = path.join(path.dirname(norm), `${AX_TRASH_PREFIX}${crypto.randomUUID()}`);
    await fs.rename(norm, trashPath);
    const postSt = await fs.lstat(trashPath, { bigint: true });
    if (postSt.dev !== preSt.dev || postSt.ino !== preSt.ino) throw new Error('trash_identity_mismatch');

    await gitWriteQuiet(parent, ['worktree', 'prune']);
    await cleanupBranch();
    const bgRm = fs.rm(trashPath, { recursive: true, force: true }).catch(() => undefined);
    if (opts.awaitTrashRm) await bgRm;
    return { removed: true, trashPath };
  } catch {
    try {
      await gitWrite(parent, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), norm], 30_000);
      await gitWriteQuiet(parent, ['worktree', 'prune']);
      await cleanupBranch();
      return { removed: true };
    } catch { return { removed: false, reason: 'failed' }; }
  }
}

/** Removes clean `.ax-worktrees/<slug>` directories under `repoRoot` not referenced by any active session. */
export async function pruneOrphanWorktrees(
  repoRoot: string, activePaths: ReadonlySet<string>, opts: WorktreeRemoveOptions = {},
): Promise<{ removed: string[]; skipped: { path: string; reason: string }[] }> {
  const root = path.resolve(repoRoot), wtDir = path.join(root, '.ax-worktrees');
  const removed: string[] = [], skipped: { path: string; reason: string }[] = [];
  let entries: string[];
  try { entries = await fs.readdir(wtDir); } catch { return { removed, skipped }; }
  const activeNorm = new Set([...activePaths].map((p) => path.resolve(p)));
  for (const name of entries) {
    if (name.startsWith(AX_TRASH_PREFIX)) continue;
    const full = path.join(wtDir, name);
    if (activeNorm.has(full)) continue;
    const res = await removeSessionWorktree(full, opts);
    if (res.removed) removed.push(full);
    else skipped.push({ path: full, reason: res.reason ?? 'failed' });
  }
  await sweepAxTrash(wtDir);
  await gitWriteQuiet(root, ['worktree', 'prune']);
  return { removed, skipped };
}
