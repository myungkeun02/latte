/** Squash/rebase merge-equivalence proof using an isolated temporary Git object quarantine dir. */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { defaultGitQueue, readOnlyGitEnv } from './git-exec.js';

const execFileAsync = promisify(execFile);
const SAFE_REV_RE = /^[A-Za-z0-9._/@^{}~:-]{1,200}$/;
const OID_RE = /^[0-9a-f]{40,64}$/i;

export interface MergeEquivalenceOptions {
  repoPath: string;
  baseBranch: string;
  prHeadSha?: string;
  headSha?: string;
  timeoutMs?: number;
}

const isSafeRev = (rev: string | undefined): rev is string =>
  Boolean(rev && !rev.startsWith('-') && !rev.includes('..') && SAFE_REV_RE.test(rev));

async function runGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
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
}

async function revParse(cwd: string, rev: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  const res = await runGit(cwd, ['rev-parse', '--verify', '--quiet', rev], env, timeoutMs);
  return res.code === 0 ? res.stdout.trim() : '';
}

/**
 * Proves whether `headSha` (default `HEAD`) is tree-equivalent to a squash- or rebase-merged PR.
 * Runs `git merge-tree --write-tree` inside a temporary `GIT_OBJECT_DIRECTORY` quarantine
 * backed by `GIT_ALTERNATE_OBJECT_DIRECTORIES=<realObjects>` so synthetic merge trees never
 * pollute the repository's real `.git/objects`, with a `diff-tree` / `cherry` fallback.
 */
export async function isHeadEquivalentToMergedPr(opts: MergeEquivalenceOptions): Promise<boolean> {
  const repoPath = path.resolve(opts.repoPath);
  const baseBranch = opts.baseBranch.trim();
  const headRef = (opts.headSha?.trim() || 'HEAD');
  const prHeadSha = opts.prHeadSha?.trim();
  const timeoutMs = opts.timeoutMs ?? 10_000;

  if (!isSafeRev(baseBranch) || !isSafeRev(headRef)) return false;
  if (prHeadSha && !isSafeRev(prHeadSha)) return false;

  return defaultGitQueue.run({ lane: 'general', priority: 'background' }, async () => {
    const baseEnv = readOnlyGitEnv();
    const [objectsRel, headTree, baseTree] = await Promise.all([
      runGit(repoPath, ['rev-parse', '--git-path', 'objects'], baseEnv, timeoutMs),
      revParse(repoPath, `${headRef}^{tree}`, baseEnv, timeoutMs),
      revParse(repoPath, `${baseBranch}^{tree}`, baseEnv, timeoutMs),
    ]);
    if (objectsRel.code !== 0 || !objectsRel.stdout.trim() || !OID_RE.test(headTree)) return false;

    const realObjectsDir = path.resolve(repoPath, objectsRel.stdout.trim());
    const quarantineDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-git-quarantine-'));

    try {
      const qEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        GIT_OBJECT_DIRECTORY: quarantineDir,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: realObjectsDir,
        GIT_NO_LAZY_FETCH: '1',
      };

      const mergeTreeOid = async (refA: string, refB: string): Promise<{ oid?: string; unsupported?: boolean }> => {
        const res = await runGit(repoPath, ['merge-tree', '--write-tree', refA, refB], qEnv, timeoutMs);
        if (res.code === 0) {
          const firstLine = res.stdout.trim().split('\n')[0]?.trim() ?? '';
          if (OID_RE.test(firstLine)) return { oid: firstLine };
        }
        if (/unknown option|usage: git merge-tree/i.test(res.stderr)) return { unsupported: true };
        return {};
      };

      // 1. If a merged PR head SHA is known, compare merge-tree(mergeBase, prHeadSha) against HEAD^{tree}.
      if (prHeadSha) {
        const prCommit = await revParse(repoPath, `${prHeadSha}^{commit}`, qEnv, timeoutMs);
        if (OID_RE.test(prCommit)) {
          const mbRes = await runGit(repoPath, ['merge-base', baseBranch, prCommit], qEnv, timeoutMs);
          const mergeBase = mbRes.code === 0 ? mbRes.stdout.trim() : '';
          if (OID_RE.test(mergeBase)) {
            const mt = await mergeTreeOid(mergeBase, prCommit);
            if (mt.oid && mt.oid === headTree) return true;
            if (mt.unsupported) {
              const dt = await runGit(repoPath, ['diff-tree', '--quiet', headRef, prCommit], qEnv, timeoutMs);
              if (dt.code === 0) return true;
            }
          }
        }
      }

      // 2. Check squash/rebase equivalence directly against baseBranch:
      //    If merging headRef onto baseBranch yields baseBranch^{tree}, all changes are already in baseBranch.
      if (OID_RE.test(baseTree)) {
        const mt = await mergeTreeOid(baseBranch, headRef);
        if (mt.oid && mt.oid === baseTree) return true;
        if (mt.unsupported) {
          const dt = await runGit(repoPath, ['diff-tree', '--quiet', baseBranch, headRef], qEnv, timeoutMs);
          if (dt.code === 0) return true;
          const cherry = await runGit(repoPath, ['cherry', baseBranch, headRef], qEnv, timeoutMs);
          const lines = cherry.stdout.trim().split('\n').filter(Boolean);
          if (cherry.code === 0 && lines.length > 0 && lines.every((l) => l.startsWith('- '))) return true;
        }
      }

      return false;
    } finally {
      await fs.rm(quarantineDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
