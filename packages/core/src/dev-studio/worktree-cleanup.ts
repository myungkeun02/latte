/**
 * Safe lifecycle cleanup for Dev Studio `.ax-worktrees/<slug>` checkouts.
 * Inspired by Orca's managed worktree removal and orphan pruning
 * (stablyai/orca, MIT: src/main/workspaces/removal, src/main/workspaces/cleanup).
 *
 * Safety invariants:
 *   - Only paths directly under `<repo>/.ax-worktrees/<slug>` are ever touched (never primary checkouts).
 *   - Dirty worktrees (uncommitted changes) or unpushed branches are skipped unless `force: true`.
 */
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const AX_WT_RE = /^(.+)\/\.ax-worktrees\/([^/]+)$/;

export function isAxWorktreePath(p: string): boolean {
  const norm = path.resolve(p);
  const m = AX_WT_RE.exec(norm);
  if (!m) return false;
  const slug = m[2]!;
  return slug !== '.' && slug !== '..' && !slug.includes(path.sep);
}

export function parentRepoOfWorktree(p: string): string | null {
  const norm = path.resolve(p);
  const m = AX_WT_RE.exec(norm);
  return m && isAxWorktreePath(norm) ? m[1]! : null;
}

async function git(cwd: string, args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout });
  return String(stdout).trim();
}

export interface WorktreeInspection {
  exists: boolean;
  dirty: boolean;
  unpushed: boolean;
  branch?: string;
}

/** Checks whether a worktree exists on disk and whether it has uncommitted or unpushed work. */
export async function inspectWorktree(worktreePath: string): Promise<WorktreeInspection> {
  const norm = path.resolve(worktreePath);
  if (!fsSync.existsSync(norm)) return { exists: false, dirty: false, unpushed: false };
  let dirty = false;
  let unpushed = false;
  let branch: string | undefined;
  try {
    const st = await git(norm, ['status', '--porcelain']);
    dirty = st.length > 0;
  } catch {
    // Unknown git state: treat as dirty so we never delete blindly.
    dirty = true;
  }
  try {
    const b = await git(norm, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (b && b !== 'HEAD') branch = b;
  } catch { /* detached */ }
  try {
    // Prefer upstream tracking branch; otherwise compare against origin/HEAD, origin/main, or origin/master.
    const up = await git(norm, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => '');
    const base = up
      || (await git(norm, ['rev-parse', '--verify', '--quiet', 'origin/HEAD']).then(() => 'origin/HEAD').catch(() => ''))
      || (await git(norm, ['rev-parse', '--verify', '--quiet', 'origin/main']).then(() => 'origin/main').catch(() => ''))
      || (await git(norm, ['rev-parse', '--verify', '--quiet', 'origin/master']).then(() => 'origin/master').catch(() => ''));
    if (base) {
      const ahead = await git(norm, ['rev-list', '--count', `${base}..HEAD`]);
      unpushed = Number(ahead) > 0;
    } else {
      // No remote ref at all: compare against primary repo's actual default local branch (HEAD / main / master).
      const parent = parentRepoOfWorktree(norm);
      let localBase = '';
      if (parent) {
        const parentHead = await git(parent, ['symbolic-ref', '--short', 'HEAD']).catch(() => '');
        const candidates = [parentHead, 'main', 'master'].filter((b): b is string => Boolean(b && b !== branch));
        for (const cand of candidates) {
          const ok = await git(parent, ['rev-parse', '--verify', '--quiet', `refs/heads/${cand}`]).then(() => true, () => false);
          if (ok) { localBase = cand; break; }
        }
        if (!localBase) {
          const headOk = await git(parent, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(() => true, () => false);
          if (headOk) localBase = await git(parent, ['rev-parse', 'HEAD']).catch(() => '');
        }
      }
      if (localBase) {
        const ahead = await git(norm, ['rev-list', '--count', `${localBase}..HEAD`]);
        unpushed = Number(ahead) > 0;
      }
    }
  } catch { /* ignore */ }
  return { exists: true, dirty, unpushed, ...(branch ? { branch } : {}) };
}

export interface WorktreeRemoveResult {
  removed: boolean;
  reason?: 'not_ax_worktree' | 'pruned' | 'dirty' | 'unpushed' | 'failed';
}

/** Safely removes one `.ax-worktrees/<slug>` worktree and prunes git worktree metadata. */
export async function removeSessionWorktree(
  worktreePath: string,
  opts: { force?: boolean } = {},
): Promise<WorktreeRemoveResult> {
  const norm = path.resolve(worktreePath);
  const parent = parentRepoOfWorktree(norm);
  if (!parent) return { removed: false, reason: 'not_ax_worktree' };
  const info = await inspectWorktree(norm);
  if (!info.exists) {
    await git(parent, ['worktree', 'prune']).catch(() => undefined);
    return { removed: true, reason: 'pruned' };
  }
  if (!opts.force) {
    if (info.dirty) return { removed: false, reason: 'dirty' };
    if (info.unpushed) return { removed: false, reason: 'unpushed' };
  }
  try {
    await git(parent, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), norm], 30_000);
    await git(parent, ['worktree', 'prune']).catch(() => undefined);
    // Clean up temporary `ax/*` local branch created for this worktree once the worktree is removed.
    if (info.branch && info.branch.startsWith('ax/') && info.branch !== 'main' && info.branch !== 'master') {
      await git(parent, ['branch', opts.force ? '-D' : '-d', info.branch]).catch(() => undefined);
    }
    return { removed: true };
  } catch {
    return { removed: false, reason: 'failed' };
  }
}

/**
 * Removes clean `.ax-worktrees/<slug>` directories under `repoRoot` that are not referenced by any active session.
 * Dirty or unpushed worktrees are preserved and reported in `skipped`.
 */
export async function pruneOrphanWorktrees(
  repoRoot: string,
  activePaths: ReadonlySet<string>,
  opts: { force?: boolean } = {},
): Promise<{ removed: string[]; skipped: { path: string; reason: string }[] }> {
  const root = path.resolve(repoRoot);
  const wtDir = path.join(root, '.ax-worktrees');
  const removed: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let entries: string[];
  try {
    entries = await fs.readdir(wtDir);
  } catch {
    return { removed, skipped };
  }
  const activeNorm = new Set([...activePaths].map((p) => path.resolve(p)));
  for (const name of entries) {
    const full = path.join(wtDir, name);
    if (activeNorm.has(full)) continue;
    const res = await removeSessionWorktree(full, opts);
    if (res.removed) removed.push(full);
    else skipped.push({ path: full, reason: res.reason ?? 'failed' });
  }
  await git(root, ['worktree', 'prune']).catch(() => undefined);
  return { removed, skipped };
}
