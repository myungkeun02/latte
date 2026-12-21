/** Safe lifecycle cleanup for Dev Studio `.ax-worktrees/<slug>` checkouts. */
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const AX_WT_RE = /^(.+)\/\.ax-worktrees\/([^/]+)$/;

export const isAxWorktreePath = (p: string): boolean => {
  const m = AX_WT_RE.exec(path.resolve(p));
  return Boolean(m && m[2] !== '.' && m[2] !== '..' && !m[2]!.includes(path.sep));
};

export const parentRepoOfWorktree = (p: string): string | null => {
  const norm = path.resolve(p), m = AX_WT_RE.exec(norm);
  return m && isAxWorktreePath(norm) ? m[1]! : null;
};

const git = async (cwd: string, args: string[], timeout = 15_000): Promise<string> =>
  String((await execFileAsync('git', args, { cwd, timeout })).stdout).trim();
const gitQuiet = (cwd: string, args: string[]): Promise<string> => git(cwd, args).catch(() => '');
const gitRefExists = (cwd: string, ref: string): Promise<boolean> =>
  git(cwd, ['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);

export interface WorktreeInspection { exists: boolean; dirty: boolean; unpushed: boolean; branch?: string }
export interface WorktreeRemoveResult { removed: boolean; reason?: 'not_ax_worktree' | 'pruned' | 'dirty' | 'unpushed' | 'failed' }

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
export async function inspectWorktree(worktreePath: string): Promise<WorktreeInspection> {
  const norm = path.resolve(worktreePath);
  if (!fsSync.existsSync(norm)) return { exists: false, dirty: false, unpushed: false };
  const dirty = await git(norm, ['status', '--porcelain']).then((s) => s.length > 0, () => true);
  const b = await gitQuiet(norm, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = b && b !== 'HEAD' ? b : undefined;
  let unpushed = false;
  try {
    const base = await resolveCompareBase(norm, branch);
    if (base) unpushed = Number(await git(norm, ['rev-list', '--count', `${base}..HEAD`])) > 0;
  } catch { /* ignore */ }
  return { exists: true, dirty, unpushed, ...(branch ? { branch } : {}) };
}

/** Safely removes one `.ax-worktrees/<slug>` worktree, prunes metadata, and deletes temporary `ax/*` branch. */
export async function removeSessionWorktree(worktreePath: string, opts: { force?: boolean } = {}): Promise<WorktreeRemoveResult> {
  const norm = path.resolve(worktreePath), parent = parentRepoOfWorktree(norm);
  if (!parent) return { removed: false, reason: 'not_ax_worktree' };
  const info = await inspectWorktree(norm);
  if (!info.exists) { await gitQuiet(parent, ['worktree', 'prune']); return { removed: true, reason: 'pruned' }; }
  if (!opts.force && info.dirty) return { removed: false, reason: 'dirty' };
  if (!opts.force && info.unpushed) return { removed: false, reason: 'unpushed' };
  try {
    await git(parent, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), norm], 30_000);
    await gitQuiet(parent, ['worktree', 'prune']);
    if (info.branch?.startsWith('ax/') && info.branch !== 'main' && info.branch !== 'master') {
      await gitQuiet(parent, ['branch', opts.force ? '-D' : '-d', info.branch]);
    }
    return { removed: true };
  } catch { return { removed: false, reason: 'failed' }; }
}

/** Removes clean `.ax-worktrees/<slug>` directories under `repoRoot` not referenced by any active session. */
export async function pruneOrphanWorktrees(
  repoRoot: string, activePaths: ReadonlySet<string>, opts: { force?: boolean } = {},
): Promise<{ removed: string[]; skipped: { path: string; reason: string }[] }> {
  const root = path.resolve(repoRoot), wtDir = path.join(root, '.ax-worktrees');
  const removed: string[] = [], skipped: { path: string; reason: string }[] = [];
  let entries: string[];
  try { entries = await fs.readdir(wtDir); } catch { return { removed, skipped }; }
  const activeNorm = new Set([...activePaths].map((p) => path.resolve(p)));
  for (const name of entries) {
    const full = path.join(wtDir, name);
    if (activeNorm.has(full)) continue;
    const res = await removeSessionWorktree(full, opts);
    if (res.removed) removed.push(full);
    else skipped.push({ path: full, reason: res.reason ?? 'failed' });
  }
  await gitQuiet(root, ['worktree', 'prune']);
  return { removed, skipped };
}
