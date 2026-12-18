/**
 * Discovers local git repositories and real desktop coding sessions — all of them, no cap:
 *   1. Dev Studio native sessions (~/.ax-devstudio/dev-studio/sessions/*.json; also overlays on imported sessions)
 *   2. Claude Code sessions (~/.claude/projects/<proj>/<session>.jsonl; subagent transcripts are skipped)
 *   3. Codex sessions (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
 *   4. Antigravity (agy) sessions (~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/transcript.jsonl
 *      and desktop ~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl)
 *
 * Summaries come from a per-file cache keyed by size + mtime that remembers the byte offset already folded in, so an
 * append-only transcript is read once and then only its new tail (cache persisted to dev-studio/scan-cache.json).
 * Strictly read-only on the agents' folders; never reads secret files or .env.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DesktopLinks, desktopSessionsDir } from './desktop-links.js';
import { defaultGitRunner, readGitBranchStatus } from './git-loop.js';
import { isSessionResumable } from './live-journal.js';
import { emptyState, feedLines, titleOf, TurnBuilder, type ScanState, type TranscriptKind } from './parsers.js';
import {
  AX_HEADLESS_MARKER_RE,
  AX_PROMPT_PREFIXES,
  HEADLESS_PROMPT_PREFIXES,
  isAgyAxTempWorkspace,
  isHeadlessSummary,
  isScratchDir,
  isTempDir,
  matchesHeadlessPromptPrefix,
} from './headless.js';
export { HEADLESS_PROMPT_PREFIXES, isHeadlessSummary, isScratchDir, isTempDir };
import type {
  DevDiff, DevDiffFile, DevOwnerAsk, DevRepoInfo, DevSessionDetail, DevSessionSource, DevSessionSummary, DevSubagent, DevTurn, StoredStudioSession,
} from './types.js';
import { isNewerIso, publicCollab } from './types.js';

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS = 24_000;
const MAX_PATCH_BYTES = 400 * 1024;
const READ_CHUNK = 4 * 1024 * 1024;
const FIRST_CHUNK = 64 * 1024;
export const BLOCKED_PATH_FRAGMENTS = ['.ssh', '.aws', '.gnupg', '.kube', '.private_keys'] as const;

export function hasBlockedPathFragment(candidate: string): boolean {
  const normalized = path.posix.normalize(candidate.replace(/\\/g, '/'));
  return BLOCKED_PATH_FRAGMENTS.some((frag) => normalized.includes(frag));
}

export function studioSessionsDir(axHome: string): string {
  return path.join(axHome, 'dev-studio', 'sessions');
}

function realOrNearest(p: string): string | null {
  let cur = p;
  const tail: string[] = [];
  while (true) {
    try {
      const base = fsSync.realpathSync(cur);
      return tail.length ? path.join(base, ...tail.reverse()) : base;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      // Reject dangling symlinks (e.g. `~/dev/escape -> /etc/nonexistent`) instead of walking past the link.
      try {
        if (fsSync.lstatSync(cur).isSymbolicLink()) return null;
      } catch {
        // Truly absent; walk up to the nearest existing ancestor.
      }
      const parent = path.dirname(cur);
      if (parent === cur) return tail.length ? path.join(cur, ...tail.reverse()) : cur;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isAllowedRepoPath(candidate: string, userHome = os.homedir(), extraRoots: string[] = []): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  const resolved = path.resolve(candidate);
  if (hasBlockedPathFragment(resolved)) return false;
  const roots = [
    ...(userHome ? [path.resolve(userHome, 'dev'), path.resolve(userHome, 'projects')] : []),
    ...extraRoots.filter(Boolean).map((r) => path.resolve(r)),
  ];
  if (!roots.length) return false;
  const under = (p: string, rs: string[]) => rs.some((root) => p === root || p.startsWith(root + path.sep));
  // Always resolve real paths (or nearest existing ancestor for paths not yet on disk) BEFORE checking roots so a
  // symlink inside ~/dev cannot escape to outside/secret folders, while valid symlinks (e.g. ~/dev/app → ~/dev/workspace/app
  // or macOS /var → /private/var) still resolve under the real roots.
  const realCandidate = realOrNearest(resolved);
  if (!realCandidate || hasBlockedPathFragment(realCandidate)) return false;
  const realRoots = roots.map((r) => realOrNearest(r)).filter((r): r is string => Boolean(r));
  return under(realCandidate, realRoots);
}

export async function gitCmd(cwd: string, args: string[], timeoutMs = 4000, maxBuffer = 2 * 1024 * 1024): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout: timeoutMs, maxBuffer });
    return stdout;
  } catch (e) {
    // a patch larger than maxBuffer still returns what was read
    const partial = (e as { stdout?: unknown }).stdout;
    return typeof partial === 'string' ? partial : '';
  }
}

export async function gitSnapshot(repoPath: string): Promise<{ branch: string; dirtyCount: number; status: string; diffStat: string; diff: string }> {
  if (!repoPath || !fsSync.existsSync(repoPath)) {
    return { branch: '', dirtyCount: 0, status: '', diffStat: '', diff: '' };
  }
  const [branchRaw, statusRaw, diffStatRaw, diffRaw] = await Promise.all([
    gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitCmd(repoPath, ['status', '--short']),
    gitCmd(repoPath, ['diff', '--stat']),
    gitCmd(repoPath, ['diff']),
  ]);
  const status = statusRaw.trim();
  const dirtyCount = status ? status.split('\n').filter(Boolean).length : 0;
  return {
    branch: branchRaw.trim(),
    dirtyCount,
    status: status.slice(0, 4000),
    diffStat: diffStatRaw.trim().slice(0, 4000),
    diff: diffRaw.slice(0, MAX_DIFF_CHARS),
  };
}

/** Parses `git diff --numstat` + `--name-status` + porcelain untracked entries into DevDiffFile rows. */
const repoFilesCache = new Map<string, { at: number; files: string[] }>();

/** Tracked (and untracked, not ignored) files of a repo whose path holds every typed word, best matches first. */
export async function matchRepoFiles(repoPath: string, q: string, limit = 20): Promise<string[]> {
  let hit = repoFilesCache.get(repoPath);
  if (!hit || Date.now() - hit.at > 30_000) {
    // -z: names as they are (Korean names come back escaped otherwise)
    const raw = await gitCmd(repoPath, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 5000, 16 * 1024 * 1024).catch(() => '');
    hit = { at: Date.now(), files: [...new Set(raw.split('\0').filter(Boolean))].slice(0, 50_000) };
    repoFilesCache.set(repoPath, hit);
    if (repoFilesCache.size > 20) repoFilesCache.delete(repoFilesCache.keys().next().value as string);
  }
  const words = q.slice(0, 120).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return hit.files.slice(0, limit);
  const scored: { f: string; score: number }[] = [];
  for (const f of hit.files) {
    const low = f.toLowerCase();
    if (!words.every((w) => low.includes(w))) continue;
    const base = low.slice(low.lastIndexOf('/') + 1);
    const score = (base.startsWith(words[0]!) ? 0 : base.includes(words[0]!) ? 1 : 2) * 1000 + f.length;
    scored.push({ f, score });
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map((x) => x.f);
}

export function parseDiffFiles(numstat: string, nameStatus: string, porcelain: string): DevDiffFile[] {
  const counts = new Map<string, { a: number; d: number }>();
  for (const line of numstat.split('\n')) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!m) continue;
    // renames: "old => new" or "dir/{a => b}/f"
    let p = m[3]!;
    const brace = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(p);
    if (brace) p = `${brace[1]}${brace[3]}${brace[4]}`.replace(/\/\//g, '/');
    else if (p.includes(' => ')) p = p.split(' => ')[1]!;
    counts.set(p, { a: m[1] === '-' ? 0 : Number(m[1]), d: m[2] === '-' ? 0 : Number(m[2]) });
  }
  const files: DevDiffFile[] = [];
  const seen = new Set<string>();
  for (const line of nameStatus.split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0]![0]!;
    const p = parts.at(-1)!;
    const status: DevDiffFile['status'] = code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'R' ? 'R' : 'M';
    const c = counts.get(p) ?? { a: 0, d: 0 };
    files.push({ path: p, status, additions: c.a, deletions: c.d });
    seen.add(p);
  }
  for (const line of porcelain.split('\n')) {
    if (!line.startsWith('?? ')) continue;
    const p = line.slice(3).replace(/^"|"$/g, '');
    if (!seen.has(p)) files.push({ path: p, status: '?', additions: 0, deletions: 0 });
  }
  return files;
}

/** `?diff=`: working tree vs HEAD (staged + unstaged + untracked names), patch ≤ 400 KB. */
export async function computeDiff(repoPath: string): Promise<DevDiff> {
  if (!repoPath || !fsSync.existsSync(repoPath)) return { stat: '', files: [], patch: '', truncated: false };
  const hasHead = (await gitCmd(repoPath, ['rev-parse', '--verify', '-q', 'HEAD'])).trim() !== '';
  const base = hasHead ? ['HEAD'] : [];
  const [numstat, nameStatus, porcelainRes, stat, patch] = await Promise.all([
    gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--numstat', '-M']),
    gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--name-status', '-M']),
    defaultGitRunner(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], repoPath, 15_000),
    gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--stat']),
    gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '-M'], 10_000, MAX_PATCH_BYTES + 64 * 1024),
  ]);
  const git = await readGitBranchStatus(repoPath, undefined, {
    precomputedPorcelain: { stdout: porcelainRes.stdout, code: porcelainRes.code },
  }).catch(() => undefined);
  const buf = Buffer.from(patch, 'utf8');
  const truncated = buf.length > MAX_PATCH_BYTES;
  return {
    stat: stat.trim().slice(0, 8000),
    files: parseDiffFiles(numstat, nameStatus, porcelainRes.code === 0 ? porcelainRes.stdout : ''),
    patch: truncated ? buf.subarray(0, MAX_PATCH_BYTES).toString('utf8') : patch,
    truncated,
    ...(git ? { git } : {}),
  };
}

/** Returns true only for primary git repos (`.git` directory), skipping linked worktrees (`.git` file). */
async function isPrimaryGitRepo(dir: string): Promise<boolean> {
  try {
    const st = await fs.lstat(path.join(dir, '.git'));
    return st.isDirectory();
  } catch {
    return false;
  }
}

const repoCache = new Map<string, { at: number; value: Promise<DevRepoInfo[]> }>();
const REPO_CACHE_MS = 30_000;

export async function discoverRepos(opts: { userHome?: string; extraRepos?: string[]; fresh?: boolean } = {}): Promise<DevRepoInfo[]> {
  const userHome = opts.userHome ?? os.homedir();
  const key = `${userHome}|${(opts.extraRepos ?? []).join(',')}`;
  const hit = repoCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < REPO_CACHE_MS) return hit.value;
  const value = discoverReposNow(userHome, opts.extraRepos ?? []);
  repoCache.set(key, { at: Date.now(), value });
  value.catch(() => repoCache.delete(key));
  return value;
}

async function discoverReposNow(userHome: string, extraRepos: string[]): Promise<DevRepoInfo[]> {
  const roots = [path.join(userHome, 'dev'), path.join(userHome, 'projects')];
  const resolvedHome = path.resolve(userHome);
  const realHome = await fs.realpath(resolvedHome).catch(() => resolvedHome);
  const realRootPairs = await Promise.all(
    roots.map(async (r) => {
      const resolvedRoot = path.resolve(r);
      const realRoot = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
      return { root: resolvedRoot, realRoot };
    }),
  );
  const isUnderRealRoots = (realPath: string): boolean =>
    realRootPairs.some(({ realRoot }) => realPath === realRoot || realPath.startsWith(realRoot + path.sep));
  const preferredRealDisplayPath = (realPath: string): string => {
    for (const { root, realRoot } of realRootPairs) {
      if (realPath === realRoot) return root;
      if (realPath.startsWith(realRoot + path.sep)) return path.join(root, realPath.slice(realRoot.length + 1));
    }
    if (realPath.startsWith(realHome + path.sep)) {
      return path.join(resolvedHome, realPath.slice(realHome.length + 1));
    }
    return realPath;
  };
  const byReal = new Map<string, { path: string; isSymlink: boolean }>();

  const addCandidate = async (candidatePath: string, isSymlink: boolean): Promise<void> => {
    const resolved = path.resolve(candidatePath);
    if (BLOCKED_PATH_FRAGMENTS.some((f) => resolved.includes(f))) return;
    const real = await fs.realpath(resolved).catch(() => resolved);
    if (BLOCKED_PATH_FRAGMENTS.some((f) => real.includes(f))) return;
    const existing = byReal.get(real);
    if (!existing) {
      const preferred = isSymlink ? preferredRealDisplayPath(real) : resolved;
      byReal.set(real, { path: preferred, isSymlink });
    } else if (existing.isSymlink && !isSymlink) {
      byReal.set(real, { path: resolved, isSymlink: false });
    }
  };

  for (const extra of extraRepos) {
    if (!extra) continue;
    const resolved = path.resolve(extra);
    if (await isPrimaryGitRepo(resolved)) {
      const isLink = (await fs.lstat(resolved).catch(() => null))?.isSymbolicLink() ?? false;
      await addCandidate(resolved, isLink);
    }
  }
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const isLink = e.isSymbolicLink();
      if (!e.isDirectory() && !isLink) continue;
      const full = path.join(root, e.name);
      if (isLink) {
        const st = await fs.stat(full).catch(() => null);
        if (!st?.isDirectory()) continue;
        // Never traverse or expose symlinks escaping the allowed ~/dev and ~/projects roots or pointing at blocked fragments.
        const real = await fs.realpath(full).catch(() => null);
        if (!real || !isUnderRealRoots(real) || hasBlockedPathFragment(real)) continue;
      }
      if (hasBlockedPathFragment(full)) continue;
      if (await isPrimaryGitRepo(full)) {
        await addCandidate(full, isLink);
        continue;
      }
      // Scan one level deeper for ~/dev/<project>/<repo> (and ~/projects/<project>/<repo>).
      const subEntries = await fs.readdir(full, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.name.startsWith('.') || sub.name === 'node_modules') continue;
        const subIsLink = sub.isSymbolicLink();
        if (!sub.isDirectory() && !subIsLink) continue;
        const subFull = path.join(full, sub.name);
        if (subIsLink) {
          const st = await fs.stat(subFull).catch(() => null);
          if (!st?.isDirectory()) continue;
          const subReal = await fs.realpath(subFull).catch(() => null);
          if (!subReal || !isUnderRealRoots(subReal) || hasBlockedPathFragment(subReal)) continue;
        }
        if (hasBlockedPathFragment(subFull)) continue;
        if (await isPrimaryGitRepo(subFull)) {
          await addCandidate(subFull, isLink || subIsLink);
        }
      }
    }
  }
  const uniquePaths = [...byReal.values()].map((v) => v.path).sort();
  const repos = await Promise.all(
    uniquePaths.map(async (repoPath) => {
      const [branchRaw, statusRaw, remoteRaw] = await Promise.all([
        gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 2500),
        gitCmd(repoPath, ['status', '--short'], 2500),
        gitCmd(repoPath, ['remote', 'get-url', 'origin'], 2500),
      ]);
      const dirtyCount = statusRaw.trim() ? statusRaw.trim().split('\n').filter(Boolean).length : 0;
      const remote = cleanRemote(remoteRaw.trim());
      return {
        id: path.basename(repoPath),
        name: path.basename(repoPath),
        path: repoPath,
        branch: branchRaw.trim() || 'main',
        dirtyCount,
        ...(remote ? { remote } : {}),
      };
    }),
  );
  // Dirty repos first, then alphabetical
  return repos.sort((a, b) => (b.dirtyCount > 0 ? 1 : 0) - (a.dirtyCount > 0 ? 1 : 0) || a.name.localeCompare(b.name));
}

/** A remote URL without credentials (https://user:token@host → https://host). */
export function cleanRemote(url: string): string {
  if (!url) return '';
  return url.replace(/^(https?:\/\/)[^@/]+@/, '$1').slice(0, 300);
}

/** Repo display name + worktree flag for a session cwd (`<repo>/.claude/worktrees/x`, `<repo>/.ax-worktrees/x`). */
export function repoIdentity(cwd: string): { repoName: string; worktree: boolean } {
  if (!cwd) return { repoName: '', worktree: false };
  const m = /^(.*?)\/(?:\.claude\/worktrees|\.ax-worktrees|\.worktrees)\/[^/]+/.exec(cwd);
  if (m) return { repoName: path.basename(m[1]!), worktree: true };
  return { repoName: path.basename(cwd), worktree: false };
}

// ---- Stored Studio sessions (and overlays on imported desktop sessions) ----

function safeFileKey(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 140);
}

export async function loadStudioSession(axHome: string, sessionId: string): Promise<StoredStudioSession | null> {
  const file = path.join(studioSessionsDir(axHome), `${safeFileKey(sessionId)}.json`);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as StoredStudioSession;
    // file names are sanitized ids: make sure this file really is that session
    return parsed && parsed.id === sessionId && Array.isArray(parsed.turns) ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveStudioSession(axHome: string, session: StoredStudioSession): Promise<void> {
  const dir = studioSessionsDir(axHome);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${safeFileKey(session.id)}.json`);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** Deletes a Studio session file (or overlay on an imported session); never mutates ~/.claude, ~/.codex or ~/.gemini. */
export async function deleteStudioSession(axHome: string, sessionId: string): Promise<boolean> {
  const file = path.join(studioSessionsDir(axHome), `${safeFileKey(sessionId)}.json`);
  try {
    await fs.unlink(file);
    return true;
  } catch {
    return false;
  }
}

export function sourceOfId(sessionId: string): DevSessionSource {
  if (sessionId.startsWith('claude:')) return 'claude-code';
  if (sessionId.startsWith('codex:')) return 'codex';
  if (sessionId.startsWith('agy:')) return 'antigravity';
  return 'studio';
}

export async function renameStudioSession(axHome: string, sessionId: string, title: string, fallback?: { repoPath?: string; model?: string; source?: StoredStudioSession['source'] }): Promise<StoredStudioSession> {
  const existing = await loadStudioSession(axHome, sessionId);
  const cleanTitle = title.replace(/\s+/g, ' ').trim().slice(0, 80);
  const now = new Date().toISOString();
  const next: StoredStudioSession = existing
    ? { ...existing, title: cleanTitle || existing.title, updatedAt: now }
    : {
      id: sessionId,
      source: fallback?.source ?? sourceOfId(sessionId),
      title: cleanTitle || '개발 세션',
      repoPath: fallback?.repoPath ?? '',
      model: fallback?.model ?? 'claude:opus',
      createdAt: now,
      updatedAt: now,
      turns: [],
    };
  await saveStudioSession(axHome, next);
  return next;
}

export async function listStudioSessions(axHome: string): Promise<StoredStudioSession[]> {
  const dir = studioSessionsDir(axHome);
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const out: StoredStudioSession[] = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as StoredStudioSession;
      if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.turns)) out.push(parsed);
    } catch { /* ignore corrupt file */ }
  }
  return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

// ---- external transcript discovery ----

export interface TranscriptFile {
  kind: TranscriptKind; id: string; filePath: string; mtimeMs: number; size: number;
  /** File creation timestamp (ms) when supported by the filesystem. */
  birthtimeMs?: number;
  /** Antigravity sub-agent conversation: the parent conversation id, role and workspace (from subagents/*.json or conversation_summaries.db). */
  parentId?: string; agentName?: string; workspace?: string; spawnStep?: number;
  /** Antigravity CLI (`~/.gemini/antigravity-cli`) vs Desktop IDE (`~/.gemini/antigravity`). */
  agyCli?: boolean;
  /** Antigravity: true if an annotation/title exists (`annotations/<id>.pbtxt` or non-empty DB title), false when `annotations/` exists without one (`agy -p`), undefined when unknown. */
  agyAnnotated?: boolean;
  /** Antigravity `conversation_summaries.db` `source` column (e.g. `CORTEX_TRAJECTORY_SOURCE_CLI`). */
  agyDbSource?: string;
  /** Claude sub-agent transcript (sidechain lines). */
  sidechain?: boolean;
}

const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

async function statFile(fp: string): Promise<{ mtimeMs: number; size: number; birthtimeMs?: number } | null> {
  const st = await fs.stat(fp).catch(() => null);
  if (!st || !st.isFile() || st.size <= 0) return null;
  return {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ...(Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? { birthtimeMs: st.birthtimeMs } : {}),
  };
}

async function statDbFile(fp: string): Promise<{ ino: number; mtimeMs: number; size: number } | null> {
  const st = await fs.stat(fp).catch(() => null);
  return st && st.isFile() && st.size > 0 ? { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size } : null;
}

export async function findClaudeFiles(userHome: string): Promise<TranscriptFile[]> {
  const base = path.join(userHome, '.claude', 'projects');
  const projDirs = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
  const out: TranscriptFile[] = [];
  for (const d of projDirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    const files = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      // top-level <session>.jsonl only: <session>/subagents/*.jsonl are subagent transcripts of that session, and
      // top-level agent-*.jsonl are sub-agent transcripts of older Claude Code builds (never sessions of their own)
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('agent-')) continue;
      const fp = path.join(dir, f.name);
      const st = await statFile(fp);
      if (st) out.push({ kind: 'claude', id: `claude:${f.name.slice(0, -6)}`, filePath: fp, ...st });
    }
  }
  return out;
}

export async function findCodexFiles(userHome: string): Promise<TranscriptFile[]> {
  const base = path.join(userHome, '.codex', 'sessions');
  const out: TranscriptFile[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) await walk(fp, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const st = await statFile(fp);
        const uuid = UUID_TAIL.exec(e.name)?.[1];
        if (st) out.push({ kind: 'codex', id: `codex:${uuid ?? e.name.slice(0, -6)}`, filePath: fp, ...st });
      }
    }
  };
  await walk(base, 0);
  return out;
}

interface AgyDbSummary {
  workspace?: string;
  parentId?: string;
  source?: string;
  hasTitle: boolean;
}

function parseFileUri(uri: string): string {
  try { return fileURLToPath(uri); } catch { /* fall back to naive slice */ }
  try { return decodeURIComponent(uri.slice(7)); } catch { return uri.slice(7); }
}

function parseFirstFileUri(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return undefined; }
  if (!Array.isArray(list)) return undefined;
  for (const item of list) {
    if (typeof item === 'string' && item.startsWith('file://')) {
      return parseFileUri(item);
    }
  }
  return undefined;
}

const AGY_META_CACHE_MAX = 32;
const AGY_DB_CHUNK_SIZE = 500;
/** Periodic full DB refresh cadence (on WAL change) to evict deleted rows and catch rare unbumped updates. */
const AGY_DB_FULL_REFRESH_MS = 120_000;
/** Recheck window for recently active untitled transcripts whose title may be updated without bumping last_modified_time. */
const AGY_UNTITLED_RECHECK_WINDOW_MS = 5 * 60_000;
type AgyDbTimestamp = string | number;
interface AgyDbCacheEntry {
  sig: string;
  ino: number;
  hasAnyTitle: boolean;
  checkedAnyTitle: boolean;
  /** IDs confirmed absent from DB at the current `sig` (cleared on any DB/WAL signature change). */
  absentIds: Set<string>;
  /** Untitled IDs already rechecked at the current `sig` (cleared on any DB/WAL signature change). */
  untitledCheckedIds: Set<string>;
  data: Map<string, AgyDbSummary>;
  maxLastModifiedTime?: AgyDbTimestamp;
  lastFullReadAt: number;
}
const agySummariesDbCache = new Map<string, AgyDbCacheEntry>();
/** Per-DB sticky cache of whether `conversation_summaries.db` has ever had a non-empty title (cleared if DB vanishes or full list scan sees false). */
const agyDbHasAnyTitleCache = new Map<string, boolean>();
const agyAnnotationsCache = new Map<string, { sig: string; data: Set<string> }>();
let loggedSqliteFallback = false;
let nodeSqliteMod: typeof import('node:sqlite') | null = null;
let nodeSqlitePromise: Promise<typeof import('node:sqlite')> | null = null;
let sqliteWarningSuppressDepth = 0;
let origEmitWarning: typeof process.emitWarning | null = null;

/** Suppresses Node's one-time `ExperimentalWarning` for `node:sqlite` while preserving all other warnings. */
export async function withSuppressedSqliteExperimentalWarning<T>(fn: () => Promise<T>): Promise<T> {
  if (sqliteWarningSuppressDepth++ === 0) {
    const orig = process.emitWarning;
    origEmitWarning = orig;
    process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...args: unknown[]) {
      const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
      const first = args[0];
      const type = typeof warning === 'object' && warning !== null
        ? warning.name
        : typeof first === 'string'
          ? first
          : (first && typeof first === 'object' ? (first as { type?: unknown }).type : undefined);
      if (type === 'ExperimentalWarning' && /SQLite is an experimental feature/i.test(msg)) {
        return;
      }
      return (orig as (...a: unknown[]) => void).call(this, warning, ...args);
    } as typeof process.emitWarning;
  }
  try {
    return await fn();
  } finally {
    if (--sqliteWarningSuppressDepth === 0 && origEmitWarning) {
      process.emitWarning = origEmitWarning;
      origEmitWarning = null;
    }
  }
}

function loadNodeSqlite(): Promise<typeof import('node:sqlite')> {
  if (nodeSqliteMod) return Promise.resolve(nodeSqliteMod);
  if (!nodeSqlitePromise) {
    nodeSqlitePromise = withSuppressedSqliteExperimentalWarning(() => import('node:sqlite')).then((mod) => {
      nodeSqliteMod = mod;
      return mod;
    }).catch((err) => {
      nodeSqlitePromise = null;
      throw err;
    });
  }
  return nodeSqlitePromise;
}

function isSqliteReadOnlyOrCantOpen(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === 'number') {
    const primary = code & 0xff;
    return primary === 8 /* SQLITE_READONLY */ || primary === 14 /* SQLITE_CANTOPEN */;
  }
  const msg = String((err as { message?: unknown }).message ?? '');
  return /readonly|unable to open/i.test(msg);
}

interface AgyDbQueryResult {
  data: Map<string, AgyDbSummary>;
  hasAnyTitle: boolean;
  checkedAnyTitle: boolean;
  maxLastModifiedTime?: AgyDbTimestamp;
  incremental: boolean;
}

function queryAgySummariesDb(
  DatabaseSync: typeof import('node:sqlite').DatabaseSync,
  target: string,
  options: { readOnly: true; timeout?: number },
  queryIds: readonly string[],
  allIds: readonly string[],
  checkAnyTitle: boolean,
  wantAnyTitle: boolean,
  incrementalSince?: AgyDbTimestamp,
  readMaxMod = true,
): AgyDbQueryResult {
  const out = new Map<string, AgyDbSummary>();
  let hasAnyTitle = false;
  let checkedAnyTitle = false;
  let maxLastModifiedTime: AgyDbTimestamp | undefined;
  let incremental = false;
  const db = new DatabaseSync(target, options);
  try {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name?: unknown }>)
        .map((c) => (typeof c.name === 'string' ? c.name : ''))
        .filter(Boolean),
    );
    if (!cols.has('conversation_id')) return { data: out, hasAnyTitle: false, checkedAnyTitle: false, incremental: false };
    const titleCol = cols.has('title') ? 'title' : "'' AS title";
    const wsCol = cols.has('workspace_uris') ? 'workspace_uris' : "'' AS workspace_uris";
    const parentCol = cols.has('parent_conversation_id') ? 'parent_conversation_id' : "'' AS parent_conversation_id";
    const sourceCol = cols.has('source') ? 'source' : "'' AS source";
    const hasLastMod = cols.has('last_modified_time');

    type RawRow = {
      conversation_id?: unknown;
      title?: unknown;
      workspace_uris?: unknown;
      parent_conversation_id?: unknown;
      source?: unknown;
    };
    const addRow = (r: RawRow): string | null => {
      if (typeof r.conversation_id !== 'string' || !r.conversation_id) return null;
      const ws = parseFirstFileUri(r.workspace_uris);
      const parentId = typeof r.parent_conversation_id === 'string' && r.parent_conversation_id ? r.parent_conversation_id : undefined;
      const source = typeof r.source === 'string' && r.source ? r.source : undefined;
      const hasTitle = typeof r.title === 'string' && r.title.trim().length > 0;
      if (hasTitle) hasAnyTitle = true;
      out.set(r.conversation_id, {
        ...(ws ? { workspace: ws } : {}),
        ...(parentId ? { parentId } : {}),
        ...(source ? { source } : {}),
        hasTitle,
      });
      return r.conversation_id;
    };

    // If incremental refresh was requested but `last_modified_time` vanished from the schema, fall back to allIds
    // so the caller never replaces a full cache with a partial `missingIds` subset.
    let chunkIds: readonly string[] = allIds;
    if (incrementalSince !== undefined && hasLastMod) {
      incremental = true;
      const seenInDelta = new Set<string>();
      const deltaRows = db.prepare(
        `SELECT conversation_id, ${titleCol}, ${wsCol}, ${parentCol}, ${sourceCol} FROM conversation_summaries WHERE last_modified_time >= ?`,
      ).all(incrementalSince) as RawRow[];
      for (const r of deltaRows) {
        const cid = addRow(r);
        if (cid) seenInDelta.add(cid);
      }
      chunkIds = queryIds.filter((id) => !seenInDelta.has(id));
    } else if (incrementalSince === undefined) {
      chunkIds = queryIds;
    }

    for (let i = 0; i < chunkIds.length; i += AGY_DB_CHUNK_SIZE) {
      const chunk = chunkIds.slice(i, i + AGY_DB_CHUNK_SIZE);
      if (!chunk.length) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db.prepare(
        `SELECT conversation_id, ${titleCol}, ${wsCol}, ${parentCol}, ${sourceCol} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
      ).all(...chunk) as RawRow[];
      for (const r of rows) addRow(r);
    }
    if (readMaxMod && hasLastMod) {
      const maxRow = db.prepare('SELECT MAX(last_modified_time) AS m FROM conversation_summaries').get() as { m?: unknown } | undefined;
      if (typeof maxRow?.m === 'string' || typeof maxRow?.m === 'number') {
        maxLastModifiedTime = maxRow.m;
      }
    }
    const shouldCheckAnyTitle = incrementalSince !== undefined && !incremental ? wantAnyTitle : checkAnyTitle;
    if (shouldCheckAnyTitle) {
      checkedAnyTitle = true;
      if (!hasAnyTitle && cols.has('title')) {
        const anyRow = db.prepare("SELECT 1 FROM conversation_summaries WHERE TRIM(COALESCE(title, '')) != '' LIMIT 1").get();
        if (anyRow) hasAnyTitle = true;
      }
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
  return {
    data: out,
    hasAnyTitle,
    checkedAnyTitle,
    ...(maxLastModifiedTime !== undefined ? { maxLastModifiedTime } : {}),
    incremental,
  };
}

/**
 * Reads Antigravity's read-only `conversation_summaries.db` (if present) for workspace URIs, parent links, source, and
 * title status of the given `brain/` conversation IDs.
 * Requires Node.js >= 22.13 (or 22.5–22.12 with `--experimental-sqlite`) for built-in `node:sqlite`; degrades cleanly
 * if unavailable. Results are cached by `(db ino/mtime/size, -wal mtime/size)`, and WAL changes refresh incrementally
 * via `WHERE last_modified_time >= ?` (using `idx_conversation_summaries_last_modified_time`) plus absent IDs and
 * recently active untitled IDs, with a periodic full refresh (`AGY_DB_FULL_REFRESH_MS`) to evict deleted rows and
 * catch any older updates that did not bump `last_modified_time`. Never writes to the DB.
 */
async function readAgySummariesDb(
  dbPath: string,
  ids: readonly string[],
  opts: { checkAnyTitle?: boolean; recheckUntitledIds?: ReadonlySet<string> } = {},
): Promise<{ data: Map<string, AgyDbSummary>; hasAnyTitle: boolean }> {
  if (!ids.length) return { data: new Map<string, AgyDbSummary>(), hasAnyTitle: false };
  const wantAnyTitle = opts.checkAnyTitle ?? true;
  const [dbSt, walSt] = await Promise.all([statDbFile(dbPath), statDbFile(`${dbPath}-wal`)]);
  if (!dbSt) {
    agySummariesDbCache.delete(dbPath);
    agyDbHasAnyTitleCache.delete(dbPath);
    return { data: new Map<string, AgyDbSummary>(), hasAnyTitle: false };
  }
  const sig = `${dbSt.ino}:${dbSt.mtimeMs}:${dbSt.size}|${walSt?.mtimeMs ?? 0}:${walSt?.size ?? 0}`;
  const shouldRecheckUntitled = (id: string): boolean =>
    opts.recheckUntitledIds ? opts.recheckUntitledIds.has(id) : ids.length <= 16;

  const computePlan = (entry: AgyDbCacheEntry | undefined, now: number) => {
    const sameSig = Boolean(entry && entry.sig === sig);
    const canIncremental = Boolean(
      entry
      && !sameSig
      && entry.ino === dbSt.ino
      && entry.maxLastModifiedTime !== undefined
      && now - entry.lastFullReadAt < AGY_DB_FULL_REFRESH_MS,
    );
    const missingIds = entry && (sameSig || canIncremental)
      ? ids.filter((id) => {
          const existing = entry.data.get(id);
          if (!existing) return !sameSig || !entry.absentIds.has(id);
          if (!existing.hasTitle && shouldRecheckUntitled(id)) {
            return !sameSig || !entry.untitledCheckedIds.has(id);
          }
          return false;
        })
      : null;
    const needAnyTitle = Boolean(wantAnyTitle && entry && sameSig && !entry.hasAnyTitle && !entry.checkedAnyTitle);
    return { sameSig, canIncremental, missingIds, needAnyTitle };
  };

  let cached = agySummariesDbCache.get(dbPath);
  let now = Date.now();
  let plan = computePlan(cached, now);
  if (cached && plan.sameSig && plan.missingIds && plan.missingIds.length === 0 && !plan.needAnyTitle) {
    return { data: cached.data, hasAnyTitle: cached.hasAnyTitle };
  }

  let sqlite = nodeSqliteMod;
  if (!sqlite) {
    try {
      sqlite = await loadNodeSqlite();
    } catch {
      if (!loggedSqliteFallback) {
        loggedSqliteFallback = true;
        console.warn('[dev-studio] node:sqlite unavailable (requires Node >= 22.13); skipping Antigravity conversation_summaries.db metadata');
      }
      const latest = agySummariesDbCache.get(dbPath) ?? cached;
      return latest ? { data: latest.data, hasAnyTitle: latest.hasAnyTitle } : { data: new Map<string, AgyDbSummary>(), hasAnyTitle: false };
    }
    // Re-read cache after awaiting the one-time dynamic import so concurrent callers never mutate a replaced entry.
    cached = agySummariesDbCache.get(dbPath);
    now = Date.now();
    plan = computePlan(cached, now);
    if (cached && plan.sameSig && plan.missingIds && plan.missingIds.length === 0 && !plan.needAnyTitle) {
      return { data: cached.data, hasAnyTitle: cached.hasAnyTitle };
    }
  }
  const { sameSig, canIncremental, missingIds, needAnyTitle } = plan;
  try {
    const queryIds = missingIds ?? ids;
    const incrementalSince = canIncremental ? cached!.maxLastModifiedTime : undefined;
    const checkAnyTitle = wantAnyTitle && (
      missingIds === null
      || needAnyTitle
      || (canIncremental && !cached!.hasAnyTitle && !cached!.checkedAnyTitle)
    );
    const readMaxMod = !sameSig;
    const t0 = performance.now();
    let res: AgyDbQueryResult;
    try {
      res = queryAgySummariesDb(
        sqlite.DatabaseSync,
        dbPath,
        { readOnly: true, timeout: 0 },
        queryIds,
        ids,
        checkAnyTitle,
        wantAnyTitle,
        incrementalSince,
        readMaxMod,
      );
    } catch (err) {
      // Only fall back to immutable=1 when NO -wal file is present and opening failed due to a read-only directory
      // blocking -shm creation. When -wal exists (or on transient SQLITE_BUSY), never use immutable=1 (it ignores -wal
      // and would poison the cache under the current wal sig); let the outer catch preserve the previous snapshot.
      if (walSt || !isSqliteReadOnlyOrCantOpen(err)) throw err;
      const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
      res = queryAgySummariesDb(
        sqlite.DatabaseSync,
        uri,
        { readOnly: true },
        queryIds,
        ids,
        checkAnyTitle,
        wantAnyTitle,
        incrementalSince,
        readMaxMod,
      );
    }
    const elapsedMs = performance.now() - t0;
    if (elapsedMs > 100) {
      const detail = res.incremental
        ? `incremental: ${res.data.size} rows, ${queryIds.length} checked ids`
        : `${ids.length} ids`;
      console.warn(`[dev-studio] slow conversation_summaries.db read (${Math.round(elapsedMs)}ms for ${detail})`);
    }
    let nextEntry: AgyDbCacheEntry;
    if (cached && (sameSig || res.incremental)) {
      if (!sameSig) {
        cached.absentIds.clear();
        cached.untitledCheckedIds.clear();
      }
      for (const [k, v] of res.data) {
        cached.data.set(k, v);
        cached.absentIds.delete(k);
        if (!v.hasTitle) cached.untitledCheckedIds.add(k);
        else cached.untitledCheckedIds.delete(k);
      }
      for (const id of queryIds) {
        const cur = cached.data.get(id);
        if (!cur) cached.absentIds.add(id);
        else if (!cur.hasTitle) cached.untitledCheckedIds.add(id);
      }
      cached.sig = sig;
      cached.ino = dbSt.ino;
      if (res.hasAnyTitle) cached.hasAnyTitle = true;
      if (res.checkedAnyTitle) cached.checkedAnyTitle = true;
      if (res.maxLastModifiedTime !== undefined) cached.maxLastModifiedTime = res.maxLastModifiedTime;
      nextEntry = cached;
    } else {
      const absentIds = new Set<string>();
      const untitledCheckedIds = new Set<string>();
      for (const id of ids) {
        const cur = res.data.get(id);
        if (!cur) absentIds.add(id);
        else if (!cur.hasTitle) untitledCheckedIds.add(id);
      }
      nextEntry = {
        sig,
        ino: dbSt.ino,
        hasAnyTitle: res.hasAnyTitle,
        checkedAnyTitle: res.checkedAnyTitle || res.hasAnyTitle,
        absentIds,
        untitledCheckedIds,
        data: res.data,
        lastFullReadAt: now,
        ...(res.maxLastModifiedTime !== undefined ? { maxLastModifiedTime: res.maxLastModifiedTime } : {}),
      };
    }
    if (nextEntry.hasAnyTitle) {
      agyDbHasAnyTitleCache.delete(dbPath);
      agyDbHasAnyTitleCache.set(dbPath, true);
      if (agyDbHasAnyTitleCache.size > AGY_META_CACHE_MAX) {
        const oldest = agyDbHasAnyTitleCache.keys().next().value;
        if (oldest !== undefined) agyDbHasAnyTitleCache.delete(oldest);
      }
    } else if (res.checkedAnyTitle) {
      agyDbHasAnyTitleCache.delete(dbPath);
    }
    agySummariesDbCache.delete(dbPath);
    agySummariesDbCache.set(dbPath, nextEntry);
    if (agySummariesDbCache.size > AGY_META_CACHE_MAX) {
      const oldest = agySummariesDbCache.keys().next().value;
      if (oldest !== undefined) agySummariesDbCache.delete(oldest);
    }
    return { data: nextEntry.data, hasAnyTitle: nextEntry.hasAnyTitle };
  } catch {
    /* corrupt, locked, or schema mismatch: keep previous snapshot if any, else empty map */
    return cached ? { data: cached.data, hasAnyTitle: cached.hasAnyTitle } : { data: new Map<string, AgyDbSummary>(), hasAnyTitle: false };
  }
}

async function readAgyAnnotationIds(rootDir: string): Promise<Set<string>> {
  const annDir = path.join(rootDir, 'annotations');
  let dirSt: fsSync.Stats;
  try {
    dirSt = await fs.stat(annDir);
  } catch {
    agyAnnotationsCache.delete(annDir);
    return new Set<string>();
  }
  const sig = `${dirSt.mtimeMs}:${dirSt.ctimeMs}:${dirSt.size}`;
  const cached = agyAnnotationsCache.get(annDir);
  if (cached && cached.sig === sig) return cached.data;
  try {
    const entries = await fs.readdir(annDir);
    const ids = new Set<string>();
    for (const name of entries) {
      if (name.endsWith('.pbtxt')) ids.add(name.slice(0, -6));
    }
    agyAnnotationsCache.delete(annDir);
    agyAnnotationsCache.set(annDir, { sig, data: ids });
    if (agyAnnotationsCache.size > AGY_META_CACHE_MAX) {
      const oldest = agyAnnotationsCache.keys().next().value;
      if (oldest !== undefined) agyAnnotationsCache.delete(oldest);
    }
    return ids;
  } catch {
    return cached?.data ?? new Set<string>();
  }
}

export async function findAgyFiles(userHome: string): Promise<TranscriptFile[]> {
  // Scan both Antigravity CLI (~/.gemini/antigravity-cli/brain) and Desktop IDE (~/.gemini/antigravity/brain),
  // read-only. CLI is checked first; duplicates by conversation id keep the newer mtime (CLI wins ties).
  const roots = [
    { rootDir: path.join(userHome, '.gemini', 'antigravity-cli'), agyCli: true },
    { rootDir: path.join(userHome, '.gemini', 'antigravity'), agyCli: false },
  ];
  const metaPerRoot = await Promise.all(roots.map(async (r) => {
    const base = path.join(r.rootDir, 'brain');
    const dirs = (await fs.readdir(base, { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const stats = new Map<string, { mtimeMs: number; size: number; birthtimeMs?: number; fp: string }>();
    // Always read annotations (stat-cached directory read) even when this root has no transcripts,
    // so cross-root IDE<->CLI annotations still merge into `allAnnotated`.
    const ann = await readAgyAnnotationIds(r.rootDir);
    if (!dirs.length) {
      return { ...r, base, dirs, stats, ann, dbMeta: new Map<string, AgyDbSummary>(), dbHasAnyTitle: false };
    }
    // Stat transcript.jsonl first so brain directories lacking a transcript are filtered out before querying SQLite.
    await pool(dirs, 24, async (d) => {
      const fp = path.join(base, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      const st = await statFile(fp);
      if (st) stats.set(d.name, { ...st, fp });
    });
    const transcriptIds = [...stats.keys()];
    if (!transcriptIds.length) {
      return { ...r, base, dirs, stats, ann, dbMeta: new Map<string, AgyDbSummary>(), dbHasAnyTitle: false };
    }
    const recentCutoff = Date.now() - AGY_UNTITLED_RECHECK_WINDOW_MS;
    const recentIds = new Set<string>();
    for (const [name, st] of stats) if (st.mtimeMs >= recentCutoff) recentIds.add(name);
    const dbRes = await readAgySummariesDb(
      path.join(r.rootDir, 'conversation_summaries.db'),
      transcriptIds,
      { checkAnyTitle: ann.size === 0, recheckUntitledIds: recentIds },
    );
    return { ...r, base, dirs, stats, ann, dbMeta: dbRes.data, dbHasAnyTitle: dbRes.hasAnyTitle };
  }));
  // Union of annotated / titled conversation IDs across CLI and IDE roots so an IDE conversation is never misclassified.
  const allAnnotated = new Set<string>();
  for (const m of metaPerRoot) {
    for (const id of m.ann) allAnnotated.add(id);
    for (const [id, info] of m.dbMeta) if (info.hasTitle) allAnnotated.add(id);
  }

  const byId = new Map<string, TranscriptFile>();
  for (const { base, dirs, stats, agyCli, ann, dbMeta, dbHasAnyTitle } of metaPerRoot) {
    if (!stats.size) continue;
    // Require at least one observed annotation or DB title in THIS root before treating missing annotations as an
    // `agy -p` signal (avoids hiding interactive CLI sessions when only the IDE root emits `.pbtxt` or titles).
    const rootHasAnnotationSignal = ann.size > 0 || dbHasAnyTitle;

    // A conversation's sub-agents are listed in its .system_generated/subagents/<child>.json
    const children = new Map<string, { parent: string; role: string; workspace?: string; spawnStep?: number }>();

    await pool(dirs, 24, async (d) => {
      const sub = path.join(base, d.name, '.system_generated', 'subagents');
      const names = await fs.readdir(sub).catch(() => [] as string[]);
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        try {
          const j = JSON.parse(await fs.readFile(path.join(sub, n), 'utf8')) as {
            conversationId?: unknown;
            subagentDescriptor?: { role?: unknown; typeName?: unknown };
            workspaceUris?: unknown;
            spawnStepIndex?: unknown;
          };
          const child = typeof j.conversationId === 'string' ? j.conversationId : n.slice(0, -5);
          const ws = Array.isArray(j.workspaceUris) && typeof j.workspaceUris[0] === 'string' && j.workspaceUris[0].startsWith('file://')
            ? parseFileUri(j.workspaceUris[0])
            : undefined;
          const role = typeof j.subagentDescriptor?.role === 'string'
            ? j.subagentDescriptor.role
            : typeof j.subagentDescriptor?.typeName === 'string'
              ? j.subagentDescriptor.typeName
              : 'subagent';
          children.set(child, {
            parent: d.name,
            role: role.slice(0, 80),
            ...(ws ? { workspace: ws } : {}),
            ...(typeof j.spawnStepIndex === 'number' ? { spawnStep: j.spawnStepIndex } : {}),
          });
        } catch { /* not a descriptor */ }
      }
    });

    const workspaceOfParent = new Map<string, string>();
    for (const c of children.values()) {
      if (c.workspace && !workspaceOfParent.has(c.parent)) workspaceOfParent.set(c.parent, c.workspace);
    }
    for (const [name, st] of stats) {
      const id = `agy:${name}`;
      const prev = byId.get(id);
      if (prev && prev.mtimeMs >= st.mtimeMs) continue;
      const c = children.get(name);
      const dbInfo = dbMeta.get(name);
      const ws = c?.workspace ?? dbInfo?.workspace ?? workspaceOfParent.get(name);
      // Only link a DB parent_conversation_id when that parent exists in the same root (avoids hiding orphaned/forked sessions).
      const dbParentId = dbInfo?.parentId && dbInfo.parentId !== name && stats.has(dbInfo.parentId)
        ? `agy:${dbInfo.parentId}`
        : undefined;
      const parentId = c ? `agy:${c.parent}` : dbParentId;
      const agyAnnotated = rootHasAnnotationSignal ? allAnnotated.has(name) : undefined;
      byId.set(id, {
        kind: 'agy',
        id,
        filePath: st.fp,
        mtimeMs: st.mtimeMs,
        size: st.size,
        ...(st.birthtimeMs !== undefined ? { birthtimeMs: st.birthtimeMs } : {}),
        agyCli,
        ...(agyAnnotated !== undefined ? { agyAnnotated } : {}),
        ...(dbInfo?.source ? { agyDbSource: dbInfo.source } : {}),
        ...(parentId ? { parentId } : {}),
        ...(c ? { agentName: c.role, ...(c.spawnStep !== undefined ? { spawnStep: c.spawnStep } : {}) } : {}),
        ...(ws ? { workspace: ws } : {}),
      });
    }
  }
  return [...byId.values()];
}

/** Claude sub-agent transcripts of one session: <proj>/<session>/subagents/agent-<id>.jsonl (+ .meta.json). */
export async function findClaudeSubagents(sessionFile: string): Promise<{ file: TranscriptFile; title: string; model?: string; finished?: boolean; toolUseId?: string }[]> {
  const dir = path.join(path.dirname(sessionFile), path.basename(sessionFile, '.jsonl'), 'subagents');
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const out: { file: TranscriptFile; title: string; model?: string; finished?: boolean; toolUseId?: string }[] = [];
  for (const n of names) {
    const m = /^agent-([A-Za-z0-9_-]{1,80})\.jsonl$/.exec(n);
    if (!m) continue;
    const fp = path.join(dir, n);
    const st = await statFile(fp);
    if (!st) continue;
    let meta: { description?: unknown; model?: unknown; finished?: unknown; toolUseId?: unknown; agentType?: unknown } = {};
    try { meta = JSON.parse(await fs.readFile(path.join(dir, `agent-${m[1]}.meta.json`), 'utf8')); } catch { /* older builds: no meta */ }
    out.push({
      file: { kind: 'claude', id: `claude:${m[1]}`, filePath: fp, ...st, sidechain: true },
      title: (typeof meta.description === 'string' && meta.description) || (typeof meta.agentType === 'string' && meta.agentType) || `agent ${(m[1] ?? '').slice(0, 8)}`,
      ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
      ...(typeof meta.finished === 'boolean' ? { finished: meta.finished } : {}),
      ...(typeof meta.toolUseId === 'string' ? { toolUseId: meta.toolUseId } : {}),
    });
  }
  return out;
}

/** Codex `originator`s of runs no person typed into: `codex exec`, and Codex launched by the Claude Code codex plugin. */
export const CODEX_AGENT_ORIGINATORS: ReadonlySet<string> = new Set(['codex_exec', 'Claude Code']);

/** True for a single-turn unannotated CLI/temp `agy -p /usage` quota probe (never multi-turn or interactive sessions). */
function isAgyUsageProbe(f: HeadlessFileInput, s: ScanState, ws: string, userHome: string): boolean {
  if (s.firstUser.trim() !== '/usage') return false;
  if (s.turnCount > 2 || f.agyAnnotated === true) return false;
  return Boolean(f.agyCli || isTempDir(ws, userHome));
}

export type HeadlessReason =
  | 'ax_headless'
  | 'ax_prompt'
  | 'claude_sdk'
  | 'claude_subprocess'
  | 'claude_sidechain'
  | 'codex_automated'
  | 'agy_print'
  | 'temp_workspace'
  | 'scratch_workspace'
  | 'headless_prompt';

type HeadlessFileInput = Pick<
  TranscriptFile,
  'kind' | 'parentId' | 'workspace' | 'agyCli' | 'agyAnnotated' | 'agyDbSource' | 'sidechain'
> & { id?: string; mtimeMs?: number; birthtimeMs?: number };

/**
 * Grace window before an unannotated Antigravity CLI session is classified as `agy_print`.
 * Interactive `agy` CLI sessions write `annotations/<id>.pbtxt` (and DB `title`) shortly after their
 * first `USER_INPUT`. Waiting `AGY_ANNOTATION_GRACE_MS` from `createdAt` (falling back to `birthtimeMs`,
 * never `mtimeMs`, when `createdAt` is absent) prevents the annotation write race from killing a brand-new
 * interactive session while ensuring actively-writing `agy -p` runs cannot stay in grace forever.
 */
export const AGY_ANNOTATION_GRACE_MS = 20_000;

function parseIsoMs(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * True while an unannotated Antigravity CLI session is still within its initial annotation write grace window.
 */
function isAgyInAnnotationGrace(f: Pick<HeadlessFileInput, 'birthtimeMs'>, s: ScanState, now = Date.now()): boolean {
  const startMs = parseIsoMs(s.createdAt)
    ?? (typeof f.birthtimeMs === 'number' && Number.isFinite(f.birthtimeMs) && f.birthtimeMs > 0 ? f.birthtimeMs : undefined)
    ?? parseTranscriptTimestampMs(s);
  if (startMs === undefined) return s.working === true;
  const age = now - startMs;
  // Guard against bogus far-future timestamps (>60s ahead) permanently suppressing `agy_print`.
  return age >= -60_000 && age < AGY_ANNOTATION_GRACE_MS;
}

/**
 * True when an external transcript was created by AX's own `src/llm/*` adapter (already logged in Postgres `llm_calls`)
 * or a collab pipeline turn already logged in the Studio ledger, so external usage rollup must skip it to prevent double-counting.
 * Uses only deterministic on-disk signals so usage deduplication is consistent across restarts.
 * Scripted one-shot `claude -p` / `agy -p` runs and autonomous scratchpad runs are NOT in `llm_calls` and therefore return `false` here.
 */
export function isLlmCallsDuplicate(
  f: HeadlessFileInput,
  s: ScanState,
  userHome = os.homedir(),
): boolean {
  // Check AX prompt prefixes first so any AX adapter call (even if a CLI build writes `turnOrigin: 'human'`) is always
  // deduplicated; note `src/llm/claude.ts` also passes `--no-session-persistence`.
  if (AX_PROMPT_PREFIXES.some((re) => re.test(s.firstUser))) return true;
  if (f.kind === 'claude' && (s.entrypoint ?? '').startsWith('sdk') && !s.sawHumanTurn) return true;
  if (f.kind === 'codex' && CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? '')) return true;
  const cwd = s.cwd;
  const studioHome = process.env.AX_STUDIO_HOME?.trim() || path.join(userHome, '.ax-devstudio');
  if (f.kind !== 'agy' && cwd && (isTempDir(cwd, userHome) || cwd === studioHome || cwd.startsWith(studioHome + path.sep))) {
    if (f.kind === 'codex' ? s.entrypoint === 'codex_exec' : !(s.entrypoint === 'cli' || s.entrypoint === 'claude-desktop' || s.entrypoint === 'claude-vscode')) return true;
  }
  // Deterministic guards for src/llm/agy.ts headless calls (ax-agy-XXXXXX/work, ax-agy-usage-* /usage probe):
  if (f.kind === 'agy') {
    const ws = f.workspace || s.cwd || s.pathHint || '';
    if (isAgyAxTempWorkspace(ws, userHome)) return true;
    if (isAgyUsageProbe(f, s, ws, userHome)) return true;
  }
  return false;
}

/**
 * Classifies whether an external transcript is a headless / automated run rather than interactive dev work.
 * Returns the concrete reason when headless, or `null` for interactive sessions.
 */
export function classifyHeadlessSession(
  f: HeadlessFileInput,
  s: ScanState,
  userHome = os.homedir(),
  now = Date.now(),
): HeadlessReason | null {
  // 1) AX headless LLM calls & internal duplicates (strictly deterministic on-disk signals matching isLlmCallsDuplicate)
  if (f.kind === 'agy') {
    const ws = f.workspace || s.cwd || s.pathHint || '';
    if (
      AX_HEADLESS_MARKER_RE.test(s.firstUser)
      || isAgyAxTempWorkspace(ws, userHome)
      || isAgyUsageProbe(f, s, ws, userHome)
    ) {
      return 'ax_headless';
    }
  }
  if (AX_PROMPT_PREFIXES.some((re) => re.test(s.firstUser))) return 'ax_prompt';
  if (f.kind === 'claude' && (s.entrypoint ?? '').startsWith('sdk') && !s.sawHumanTurn) return 'claude_sdk';
  if (f.kind === 'codex' && CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? '')) return 'codex_automated';
  const isInteractiveClaude = (ep: string | undefined): boolean =>
    ep === 'cli' || ep === 'claude-desktop' || ep === 'claude-vscode';

  const cwd = s.cwd;
  const studioHome = process.env.AX_STUDIO_HOME?.trim() || path.join(userHome, '.ax-devstudio');
  if (f.kind !== 'agy' && cwd && (isTempDir(cwd, userHome) || cwd === studioHome || cwd.startsWith(studioHome + path.sep))) {
    if (f.kind === 'codex' ? s.entrypoint === 'codex_exec' : !isInteractiveClaude(s.entrypoint)) {
      return 'temp_workspace';
    }
  }

  // 2) Scripted non-interactive print-mode runs (hidden from Dev tab/attention/alerts; usage STILL counted)
  if (f.kind === 'claude') {
    if (f.sidechain || s.sidechain) return 'claude_sidechain';
    if (!s.sawHumanTurn && (s.derivedSubprocess || s.entrypointInherited || s.sawSdkTurn)) {
      return 'claude_subprocess';
    }
  }
  if (f.kind === 'agy') {
    // Antigravity CLI print mode (`agy -p`) never writes `annotations/<id>.pbtxt` or a DB `title` (interactive CLI,
    // IDE, and ACP do within ~1–3s of the first USER_INPUT). Once past `AGY_ANNOTATION_GRACE_MS`, classify unannotated
    // CLI runs as `agy_print` regardless of `turnCount` so compacted (`<CONTEXT_SUMMARY>`), tool-nudge, and resumed
    // multi-turn `agy -p` runs cannot escape.
    if (
      f.agyAnnotated === false
      && (f.agyCli || f.agyDbSource === 'CORTEX_TRAJECTORY_SOURCE_CLI')
      && !isAgyInAnnotationGrace(f, s, now)
    ) {
      return 'agy_print';
    }
  }

  // 3) Agent scratchpads and unannotated agy temp workspaces
  const effectiveCwd = s.cwd || f.workspace || (f.kind === 'agy' ? s.pathHint : '');
  if (effectiveCwd && isScratchDir(effectiveCwd, userHome)) return 'scratch_workspace';
  // Only check isTempDir against an actual workspace/cwd, never a single tool's pathHint (reading a /tmp log stays visible);
  // keep interactive annotated agy sessions in /tmp/... visible, and never hide multi-turn sessions when annotation signal
  // is absent (`agyAnnotated === undefined`).
  const agyWorkspace = s.cwd || f.workspace || '';
  if (
    f.kind === 'agy'
    && agyWorkspace
    && isTempDir(agyWorkspace, userHome)
    && (f.agyAnnotated === false || (f.agyAnnotated === undefined && s.turnCount <= 2))
  ) {
    return 'temp_workspace';
  }

  // 4) Last-resort prompt prefix fallback for scripted reviewers / autonomous briefs (never overrides a confirmed human turn).
  // Guard multi-turn (> 2) interactive sessions in normal workspaces across Claude CLI, interactive Antigravity, and Codex CLI.
  if (!s.sawHumanTurn && matchesHeadlessPromptPrefix(s.firstUser)) {
    const inTempOrScratch = Boolean(effectiveCwd && (isTempDir(effectiveCwd, userHome) || isScratchDir(effectiveCwd, userHome)));
    const maybeInteractive = !inTempOrScratch && (
      (f.kind === 'claude' && isInteractiveClaude(s.entrypoint))
      || (f.kind === 'agy' && (!f.agyCli || f.agyAnnotated === true))
      || (f.kind === 'codex' && !CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? ''))
    );
    if (!maybeInteractive || s.turnCount <= 2) {
      return 'headless_prompt';
    }
  }
  return null;
}

/** True when an external transcript is a headless/automated run (hidden by default from Dev Studio list, attention, and alerts). */
export function isHeadlessSession(
  f: HeadlessFileInput,
  s: ScanState,
  userHome = os.homedir(),
  now = Date.now(),
): boolean {
  return classifyHeadlessSession(f, s, userHome, now) !== null;
}

/** Reads [from, to) in chunks and feeds only complete lines; returns the offset after the last newline consumed. */
async function feedFileRange(b: TurnBuilder, filePath: string, from: number, to: number, stop?: (s: ScanState) => boolean): Promise<number> {
  const fh = await fs.open(filePath, 'r');
  try {
    let pos = from;
    let carry = Buffer.alloc(0);
    let consumed = from;
    // small reads until the first line (the session meta) is in, so AX's own runs can stop right there
    let headPending = !!stop;
    while (pos < to) {
      const len = Math.min(headPending ? FIRST_CHUNK : READ_CHUNK, to - pos);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const lastNl = data.lastIndexOf(0x0a);
      if (lastNl < 0) {
        carry = data;
        continue;
      }
      feedLines(b, data.subarray(0, lastNl + 1).toString('utf8'));
      // data starts at (pos - bytesRead - carry.length) in the file
      consumed = pos - bytesRead - carry.length + lastNl + 1;
      carry = Buffer.from(data.subarray(lastNl + 1));
      if (stop?.(b.state)) {
        b.state.partial = true;
        return to;
      }
      headPending = false;
    }
    // a final line without newline counts only when it is already a whole JSON object
    if (carry.length) {
      const tail = carry.toString('utf8').trim();
      let whole = false;
      try { JSON.parse(tail); whole = true; } catch { /* still being written */ }
      if (whole) {
        feedLines(b, tail);
        consumed = to;
      }
    }
    return consumed;
  } finally {
    await fh.close();
  }
}

interface CacheEntry { size: number; mtimeMs: number; offset: number; state: ScanState }
// v10: claude & codex hourly+model usageBuckets (prevents lifetime totals landing in 1 turn at updatedAt)
// v11: fixed truncated <USER_REQUEST> cleaning for agy + Claude headless subprocess/turnOrigin signals
const CACHE_VERSION = 11;

/** Summary cache for transcript files (size + mtime + consumed offset), optionally persisted as JSON. */
export class TranscriptCache {
  private entries = new Map<string, CacheEntry>();
  private loaded = false;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private details = new Map<string, { size: number; mtimeMs: number; turns: DevTurn[]; state: ScanState }>();

  constructor(private readonly file?: string, private readonly userHome = os.homedir()) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as { v?: number; entries?: Record<string, CacheEntry> };
      // v7: `lastEntryAt` + `continuedIn` + `continued-in`/`cost-state` end-of-work tracked (stale mtime fix);
      // v6: `working` (mid-turn) is tracked; v4: app-written lines (side-session events, other sessions' messages) are no longer the owner's first message,
      // so cached titles are rebuilt once (v3: entrypoint / sub-agent fields)
      if (raw?.v === CACHE_VERSION && raw.entries) for (const [k, v] of Object.entries(raw.entries)) this.entries.set(k, v);
    } catch { /* no cache yet */ }
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush();
    }, 2000);
    this.saveTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ v: CACHE_VERSION, entries: Object.fromEntries(this.entries) }), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    } catch { /* cache only */ }
  }

  async summarize(f: TranscriptFile): Promise<ScanState> {
    await this.load();
    const hit = this.entries.get(f.filePath);
    if (hit && hit.size === f.size && hit.mtimeMs === f.mtimeMs) return hit.state;
    let state: ScanState;
    let from = 0;
    if (hit && f.size >= hit.offset && f.size > hit.size) {
      state = {
        ...hit.state,
        ...(hit.state.usage ? { usage: { ...hit.state.usage } } : {}),
        ...(hit.state.lastUsageMsg ? { lastUsageMsg: { ...hit.state.lastUsageMsg } } : {}),
        ...(hit.state.lastCodexTotal ? { lastCodexTotal: { ...hit.state.lastCodexTotal } } : {}),
        ...(hit.state.seenAgyTokenSteps ? { seenAgyTokenSteps: [...hit.state.seenAgyTokenSteps] } : {}),
        ...(hit.state.usageBuckets
          ? { usageBuckets: Object.fromEntries(Object.entries(hit.state.usageBuckets).map(([k, v]) => [k, { ...v }])) }
          : {}),
      };
      from = hit.offset;
    } else {
      state = emptyState(f.kind, f.id.slice(f.id.indexOf(':') + 1));
      if (f.sidechain) state.sidechain = true;
    }
    const b = new TurnBuilder(state, false);
    // AX's own codex runs (codex_exec in a temp dir) are hidden: their meta line is enough, the rest is not read
    const stop = from === 0 && f.kind === 'codex' ? (s: ScanState) => s.entrypoint === 'codex_exec' && isTempDir(s.cwd, this.userHome) : undefined;
    const offset = await feedFileRange(b, f.filePath, from, f.size, stop).catch(() => from);
    this.entries.set(f.filePath, { size: f.size, mtimeMs: f.mtimeMs, offset, state: b.state });
    this.dirty = true;
    this.scheduleSave();
    return b.state;
  }

  /** Full transcript (LRU of 6 files). */
  async transcript(f: TranscriptFile): Promise<{ state: ScanState; turns: DevTurn[] }> {
    const hit = this.details.get(f.filePath);
    if (hit && hit.size === f.size && hit.mtimeMs === f.mtimeMs) {
      this.details.delete(f.filePath);
      this.details.set(f.filePath, hit);
      return hit;
    }
    const st0 = emptyState(f.kind, f.id.slice(f.id.indexOf(':') + 1));
    if (f.sidechain) st0.sidechain = true;
    const b = new TurnBuilder(st0, true);
    await feedFileRange(b, f.filePath, 0, f.size).catch(() => 0);
    b.finish();
    const value = { size: f.size, mtimeMs: f.mtimeMs, turns: b.turns ?? [], state: b.state };
    this.details.set(f.filePath, value);
    while (this.details.size > 6) this.details.delete(this.details.keys().next().value as string);
    return value;
  }

  prune(keep: Set<string>): void {
    for (const k of [...this.entries.keys()]) if (!keep.has(k)) { this.entries.delete(k); this.dirty = true; }
  }
}

const gitRootCache = new Map<string, string>();

/** Antigravity sessions have no cwd: the git repo around the first file a tool touched. */
export function repoRootOf(p: string, userHome = os.homedir()): string {
  if (!p) return '';
  const cached = gitRootCache.get(p);
  if (cached !== undefined) return cached;
  let dir = path.dirname(p);
  let found = '';
  for (let i = 0; i < 12 && dir.length > 1; i++) {
    if (fsSync.existsSync(path.join(dir, '.git'))) { found = dir; break; }
    dir = path.dirname(dir);
  }
  // shown even outside the allowed roots (like a Claude cwd); runs there are refused by checkRepo
  const ok = found && !BLOCKED_PATH_FRAGMENTS.some((f) => found.includes(f)) && found !== userHome ? found : '';
  gitRootCache.set(p, ok);
  if (gitRootCache.size > 2000) gitRootCache.delete(gitRootCache.keys().next().value as string);
  return ok;
}

const SOURCE_OF: Record<TranscriptKind, DevSessionSource> = { claude: 'claude-code', codex: 'codex', agy: 'antigravity' };
const FALLBACK_TITLE: Record<TranscriptKind, string> = { claude: 'Claude Code 세션', codex: 'Codex 세션', agy: 'Antigravity 세션' };
const DEFAULT_MODEL: Record<TranscriptKind, string> = { claude: 'claude:opus', codex: 'codex:default', agy: 'agy:gemini-4-neon-high' };

/**
 * A desktop session (Claude desktop / CLI, Codex, Antigravity) whose transcript ends mid-turn and was written this
 * recently is working right now, in its own app. Longer than any single tool call usually stays silent; a session that
 * died mid-turn reads idle again after it.
 */
export const EXTERNAL_RUNNING_MS = 10 * 60_000;

/** A sub-agent transcript with recent content activity (and not marked finished) reads running. */
export const SUBAGENT_RUNNING_MS = 90_000;

/** A mirrored session (not the Claude desktop app's own) unused this long leaves the dev tab's list (`?all=1` shows it). */
export const STALE_MIRROR_MS = 3 * 24 * 3600_000;

/**
 * Whether the dev tab's list leaves out a mirrored desktop session (owner 2026-12-09: "unused sessions gone"). Studio
 * sessions never; nothing running, waiting, queued, or designated as a project's main session (`projectMain`).
 * A Claude desktop-app session follows the app: hidden once archived there (unless used from the dev tab after that),
 * kept while the app keeps it. Any other mirrored session (Codex, Antigravity, a terminal Claude run) is hidden after
 * `STALE_MIRROR_MS` without activity (even if it only carries a `projectId`).
 */
export function hiddenFromList(s: Pick<DevSessionSummary, 'source' | 'status' | 'updatedAt' | 'queue' | 'waiting' | 'projectMain'>, desktop: { archivedAt?: number } | undefined, now = Date.now()): boolean {
  if (s.source === 'studio' || s.status !== 'idle' || s.queue?.length || s.waiting || s.projectMain) return false;
  const updated = Date.parse(s.updatedAt);
  if (desktop) return desktop.archivedAt !== undefined && !(Number.isFinite(updated) && desktop.archivedAt > 0 && updated > desktop.archivedAt);
  return Number.isFinite(updated) && now - updated > STALE_MIRROR_MS;
}

function parseTranscriptTimestampMs(
  s: Partial<Pick<ScanState, 'lastEntryAt' | 'updatedAt'>> | null | undefined,
): number | undefined {
  for (const ts of [s?.lastEntryAt, s?.updatedAt]) {
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

/**
 * Effective last-activity epoch ms of an external transcript: newest entry timestamp parsed from its content
 * (`lastEntryAt`, else `updatedAt`), falling back to `mtimeMs` only when no parseable timestamps exist.
 * Keeps old transcripts whose mtime was bumped externally (e.g. live CLI retention touch) from reading as running.
 */
export function transcriptActivityMs(
  f: Pick<TranscriptFile, 'mtimeMs'>,
  s: Partial<Pick<ScanState, 'lastEntryAt' | 'updatedAt'>> | null | undefined,
): number {
  return parseTranscriptTimestampMs(s) ?? f.mtimeMs;
}

export function externalStatus(
  f: Pick<TranscriptFile, 'mtimeMs'>,
  s: Partial<Pick<ScanState, 'working' | 'lastEntryAt' | 'updatedAt'>>,
  now = Date.now(),
): DevSessionSummary['status'] {
  return s.working === true && now - transcriptActivityMs(f, s) < EXTERNAL_RUNNING_MS ? 'running' : 'idle';
}

/** Shared status rule for sub-agent listings (`detail().subagents`) and sub-agent detail (`subagent()`). */
export function subagentStatus(
  ref: Pick<SubagentRef, 'file' | 'finished'>,
  s: Partial<Pick<ScanState, 'working' | 'continuedIn' | 'lastEntryAt' | 'updatedAt'>> | null | undefined,
  now = Date.now(),
): DevSubagent['status'] {
  if (ref.finished === true || s?.continuedIn || s?.working === false) return 'idle';
  return now - transcriptActivityMs(ref.file, s) < SUBAGENT_RUNNING_MS ? 'running' : 'idle';
}

export function externalSummary(
  f: TranscriptFile,
  s: ScanState,
  userHome = os.homedir(),
  opts: { headless?: boolean; now?: number } = {},
): DevSessionSummary {
  const repoPath = s.cwd || (f.kind === 'agy' ? (f.workspace ?? repoRootOf(s.pathHint, userHome)) : '');
  const ident = repoIdentity(repoPath);
  const model = s.model || DEFAULT_MODEL[f.kind];
  const continuedIn = s.continuedIn ? (s.continuedIn.includes(':') ? s.continuedIn : `${f.kind}:${s.continuedIn}`) : undefined;
  const now = opts.now ?? Date.now();
  const headless = opts.headless ?? (isLlmCallsDuplicate(f, s, userHome) || isHeadlessSession(f, s, userHome, now));
  return {
    id: f.id,
    source: SOURCE_OF[f.kind],
    title: titleOf(s, FALLBACK_TITLE[f.kind]),
    repoName: ident.repoName || (f.kind === 'agy' ? 'Antigravity' : f.kind === 'codex' ? 'Codex' : 'Claude Code'),
    repoPath,
    ...(s.remote ? { repoRemote: cleanRemote(s.remote) } : {}),
    ...(s.branch ? { branch: s.branch } : {}),
    model,
    participants: [model],
    status: externalStatus(f, s, now),
    updatedAt: s.updatedAt || s.lastEntryAt || new Date(f.mtimeMs).toISOString(),
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    turnCount: s.turnCount,
    lastLine: s.lastLine,
    ...(ident.worktree ? { worktree: true } : {}),
    ...(continuedIn ? { continuedIn } : {}),
    headless,
    deletable: false,
  };
}

/** Runs `fn` over items with at most `n` in flight. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  }));
  return out;
}

export interface SubagentRef { file: TranscriptFile; title: string; model?: string; finished?: boolean; toolUseId?: string }

export interface ExternalUsageItem {
  /** Stable deduplication id (per session, or per conversation+hour+model bucket). */
  usageId?: string;
  /** Session id shown in `bySession` (sub-agents roll up into their parent session id). */
  sessionId: string;
  /** Original transcript id when different from `sessionId` (e.g. an agy sub-agent conversation id). */
  sourceSessionId?: string;
  title: string;
  vendor: import('./types.js').Vendor;
  model: string;
  cwd: string;
  updatedAt: string;
  /** Number of model turns/steps represented by this item (defaults to 1). */
  turns?: number;
  /** True when produced from an hourly+model `usageBuckets` slice; false for unbucketed lifetime/remainder fallbacks. */
  bucketed?: boolean;
  usage: import('./types.js').DevTurnUsage;
}

const HOURLY_BUCKET_ID_RE = /:\d{4}-\d{2}-\d{2}T\d{2}\|/;

/** Formats a stable per-(file, UTC-hour, model) usage item id. */
export function formatUsageBucketId(fileId: string, bucketKey: string): string {
  return `${fileId}:${bucketKey}`;
}

/** True when a `usageId` (or `ext:<host>:<usageId>`) matches `formatUsageBucketId` (back-compat for older devnodes omitting `bucketed`). */
export function isHourlyBucketUsageId(id: string): boolean {
  return HOURLY_BUCKET_ID_RE.test(id);
}

function usageItemsFromState(opts: {
  fileId: string;
  sessionId: string;
  title: string;
  vendor: import('./types.js').Vendor;
  fallbackModel: string;
  cwd: string;
  fallbackAt: string;
  state: ScanState;
}): ExternalUsageItem[] {
  const buckets = opts.state.usageBuckets ? Object.entries(opts.state.usageBuckets) : [];
  if (buckets.length > 0) {
    const out: ExternalUsageItem[] = [];
    let bIn = 0, bOut = 0, bCr = 0, bCw = 0, bRe = 0;
    for (const [key, b] of buckets) {
      if (!((b.inputTokens ?? 0) > 0 || (b.outputTokens ?? 0) > 0 || (b.cacheReadTokens ?? 0) > 0 || (b.cacheWriteTokens ?? 0) > 0)) {
        continue;
      }
      bIn += b.inputTokens;
      bOut += b.outputTokens;
      bCr += b.cacheReadTokens;
      bCw += b.cacheWriteTokens;
      bRe += b.reasoningTokens;
      out.push({
        usageId: formatUsageBucketId(opts.fileId, key),
        sessionId: opts.sessionId,
        ...(opts.fileId !== opts.sessionId ? { sourceSessionId: opts.fileId } : {}),
        title: opts.title,
        vendor: opts.vendor,
        model: b.model || opts.fallbackModel,
        cwd: opts.cwd,
        updatedAt: b.at || opts.fallbackAt,
        turns: Math.max(1, b.turns || 1),
        bucketed: true,
        usage: {
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          ...(b.cacheReadTokens > 0 ? { cacheReadTokens: b.cacheReadTokens } : {}),
          ...(b.cacheWriteTokens > 0 ? { cacheWriteTokens: b.cacheWriteTokens } : {}),
          ...(b.reasoningTokens > 0 ? { reasoningTokens: b.reasoningTokens } : {}),
        },
      });
    }
    if (out.length > 0) {
      // Preserve any delta recorded into `state.usage` before a parseable timestamp existed (`usage - Σbuckets`).
      const u = opts.state.usage;
      if (u) {
        const remIn = Math.max(0, (u.inputTokens ?? 0) - bIn);
        const remOut = Math.max(0, (u.outputTokens ?? 0) - bOut);
        const remCr = Math.max(0, (u.cacheReadTokens ?? 0) - bCr);
        const remCw = Math.max(0, (u.cacheWriteTokens ?? 0) - bCw);
        const remRe = Math.max(0, (u.reasoningTokens ?? 0) - bRe);
        if (remIn > 0 || remOut > 0 || remCr > 0 || remCw > 0) {
          out.push({
            usageId: `${opts.fileId}:unbucketed`,
            sessionId: opts.sessionId,
            ...(opts.fileId !== opts.sessionId ? { sourceSessionId: opts.fileId } : {}),
            title: opts.title,
            vendor: opts.vendor,
            model: opts.fallbackModel,
            cwd: opts.cwd,
            updatedAt: opts.fallbackAt,
            bucketed: false,
            usage: {
              inputTokens: remIn,
              outputTokens: remOut,
              ...(remCr > 0 ? { cacheReadTokens: remCr } : {}),
              ...(remCw > 0 ? { cacheWriteTokens: remCw } : {}),
              ...(remRe > 0 ? { reasoningTokens: remRe } : {}),
            },
          });
        }
      }
      return out;
    }
  }
  const u = opts.state.usage;
  if (!u || !((u.inputTokens ?? 0) > 0 || (u.outputTokens ?? 0) > 0 || (u.cacheReadTokens ?? 0) > 0 || (u.cacheWriteTokens ?? 0) > 0)) {
    return [];
  }
  return [{
    usageId: opts.fileId,
    sessionId: opts.sessionId,
    ...(opts.fileId !== opts.sessionId ? { sourceSessionId: opts.fileId } : {}),
    title: opts.title,
    vendor: opts.vendor,
    model: opts.fallbackModel,
    cwd: opts.cwd,
    updatedAt: opts.fallbackAt,
    bucketed: false,
    usage: { ...u },
  }];
}

/** All external transcripts of this Mac with their summaries (no cap). Sub-agents are attached to their parent. */
export class ExternalScanner {
  readonly cache: TranscriptCache;
  private index = new Map<string, TranscriptFile>();
  /** parent session id → its sub-agent files (Codex threads, Antigravity conversations). */
  private children = new Map<string, SubagentRef[]>();
  private internal = new Set<string>();
  private usageItems: ExternalUsageItem[] = [];
  private inflight: Promise<DevSessionSummary[]> | null = null;
  private last: { at: number; value: DevSessionSummary[] } | null = null;

  /** Parent links of sessions started from the Claude desktop app (child transcript → parent transcript). */
  private readonly desktop: DesktopLinks;

  constructor(private readonly userHome: string, cacheFile?: string, private readonly ttlMs = 4000) {
    this.cache = new TranscriptCache(cacheFile, userHome);
    this.desktop = new DesktopLinks(desktopSessionsDir(userHome));
  }

  async files(): Promise<TranscriptFile[]> {
    const [c, x, a] = await Promise.all([findClaudeFiles(this.userHome), findCodexFiles(this.userHome), findAgyFiles(this.userHome)]);
    return [...c, ...x, ...a];
  }

  /** Top-level sessions a person opened; `includeInternal` adds the ones AX ran itself. Sub-agents never. */
  async list(opts: { includeInternal?: boolean } = {}): Promise<DevSessionSummary[]> {
    const all = await this.listAll();
    return opts.includeInternal ? all : all.filter((x) => !this.internal.has(x.id));
  }

  /** The Claude app link of a desktop session with Remote Control on (from the last listing). */
  async remoteUrl(id: string): Promise<string | undefined> {
    if (!id.startsWith('claude:')) return undefined;
    return (await this.listAll()).find((x) => x.id === id)?.remoteUrl;
  }

  isInternal(id: string): boolean {
    return this.internal.has(id);
  }

  /** External CLI session usage summaries updated within `[since, until]`. */
  async usageSummaries(since: Date, until: Date): Promise<ExternalUsageItem[]> {
    await this.listAll();
    const sinceMs = since.getTime();
    const untilMs = until.getTime();
    return this.usageItems.filter((item) => {
      const ms = Date.parse(item.updatedAt);
      return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;
    });
  }

  /** Claude desktop-app sessions of the last listing: CLI session id → archived at (ms; undefined = not archived). */
  private desktopSessions = new Map<string, number | undefined>();

  /** How the Claude desktop app keeps this session: absent = not one of its sessions (a terminal CLI run, Codex…). */
  desktopState(id: string): { archivedAt?: number } | undefined {
    if (!id.startsWith('claude:')) return undefined;
    const cli = id.slice('claude:'.length).toLowerCase();
    if (!this.desktopSessions.has(cli)) return undefined;
    const at = this.desktopSessions.get(cli);
    return at === undefined ? {} : { archivedAt: at };
  }

  private async listAll(): Promise<DevSessionSummary[]> {
    if (this.last && Date.now() - this.last.at < this.ttlMs) return this.last.value;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const files = await this.files();
      const index = new Map<string, TranscriptFile>();
      const children = new Map<string, SubagentRef[]>();
      const internal = new Set<string>();
      const llmDupIds = new Set<string>();
      const parentOf = new Map<string, string>();
      const usageItems: ExternalUsageItem[] = [];
      const subUsagePending: { file: TranscriptFile; parent: string; state: ScanState }[] = [];
      const summaryById = new Map<string, DevSessionSummary>();
      const summaries = await pool(files, 12, async (f) => {
        index.set(f.id, f);
        const st = await this.cache.summarize(f);
        // a Codex sub-agent thread / Antigravity sub-agent conversation belongs to its parent
        const parent = f.parentId ?? (st.parentRef ? `codex:${st.parentRef}` : undefined);
        if (parent) {
          parentOf.set(f.id, parent);
          const list = children.get(parent) ?? [];
          list.push({ file: f, title: f.agentName ?? st.agentName ?? 'subagent', ...(st.model ? { model: st.model } : {}) });
          children.set(parent, list);
          if (st.usage || st.usageBuckets) subUsagePending.push({ file: f, parent, state: st });
          return null;
        }
        const llmDup = isLlmCallsDuplicate(f, st, this.userHome);
        if (llmDup) llmDupIds.add(f.id);
        const internalRun = llmDup || isHeadlessSession(f, st, this.userHome);
        if (st.turnCount <= 0 && !st.partial) return null;
        if (internalRun) internal.add(f.id);
        const summary = externalSummary(f, st, this.userHome, { headless: internalRun });
        summaryById.set(f.id, summary);
        if (!llmDup) {
          usageItems.push(...usageItemsFromState({
            fileId: f.id,
            sessionId: f.id,
            title: summary.title,
            vendor: f.kind,
            fallbackModel: summary.model,
            cwd: summary.repoPath,
            fallbackAt: summary.updatedAt,
            state: st,
          }));
        }
        return summary;
      });
      // Resolve multi-level sub-agent chains (A -> B -> C) to their root session with cycle protection.
      const resolveRoot = (id: string): string => {
        let cur = id;
        const visited = new Set<string>([cur]);
        while (parentOf.has(cur)) {
          const next = parentOf.get(cur)!;
          if (visited.has(next)) break;
          visited.add(next);
          cur = next;
        }
        return cur;
      };
      // Roll sub-agent tokens into their root parent session (skipping if root or sub-agent itself was logged in llm_calls).
      for (const sub of subUsagePending) {
        const rootParent = resolveRoot(sub.parent);
        if (llmDupIds.has(rootParent) || isLlmCallsDuplicate(sub.file, sub.state, this.userHome)) continue;
        const parentSum = summaryById.get(rootParent);
        const subSum = externalSummary(sub.file, sub.state, this.userHome);
        usageItems.push(...usageItemsFromState({
          fileId: sub.file.id,
          sessionId: rootParent,
          title: parentSum?.title || subSum.title,
          vendor: sub.file.kind,
          fallbackModel: subSum.model,
          cwd: parentSum?.repoPath || subSum.repoPath,
          fallbackAt: subSum.updatedAt,
          state: sub.state,
        }));
      }
      this.index = index;
      this.children = children;
      this.internal = internal;
      this.usageItems = usageItems;
      this.cache.prune(new Set(files.map((f) => f.filePath)));
      const value = summaries.filter((s): s is DevSessionSummary => s !== null);
      // a Claude session started from another one in the desktop app nests under it (only when both are listed)
      const { parents, remote, desktop } = await this.desktop.read().catch(() => ({ parents: new Map<string, string>(), remote: new Map<string, string>(), desktop: new Map<string, number | undefined>() }));
      this.desktopSessions = desktop;
      const listed = new Set(value.map((s) => s.id));
      for (const s of value) {
        const cli = s.source === 'claude-code' ? s.id.slice('claude:'.length) : '';
        const parent = cli ? parents.get(cli) : undefined;
        if (parent && listed.has(`claude:${parent}`)) s.parentId = `claude:${parent}`;
        // Remote Control was on for this desktop session: the Claude app continues the very same conversation
        const url = cli ? remote.get(cli) : undefined;
        if (url) s.remoteUrl = url;
      }
      this.last = { at: Date.now(), value };
      return value;
    })().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async fileOf(id: string): Promise<TranscriptFile | undefined> {
    let f = this.index.get(id);
    if (!f) {
      await this.listAll();
      f = this.index.get(id);
    }
    if (!f) return undefined;
    const st = await statFile(f.filePath);
    if (!st) return undefined;
    if (f.kind !== 'agy') {
      const updated: TranscriptFile = { ...f, ...st };
      this.index.set(id, updated);
      return updated;
    }
    // Lightweight single-id refresh of Antigravity annotation & DB metadata (stat-cached when unchanged) so
    // `detail()` / `summaryOf()` never misclassify a newly annotated interactive CLI session as `agy_print`.
    const convId = f.id.slice('agy:'.length);
    const ownRoot = path.join(this.userHome, '.gemini', f.agyCli ? 'antigravity-cli' : 'antigravity');
    const otherRoot = path.join(this.userHome, '.gemini', f.agyCli ? 'antigravity' : 'antigravity-cli');
    const [ownAnn, otherAnn] = await Promise.all([
      readAgyAnnotationIds(ownRoot),
      readAgyAnnotationIds(otherRoot),
    ]);
    let directOwnPbtxt = false;
    let directOtherPbtxt = false;
    if (!ownAnn.has(convId) && !otherAnn.has(convId)) {
      const [ownSt, otherSt] = await Promise.all([
        statFile(path.join(ownRoot, 'annotations', `${convId}.pbtxt`)),
        statFile(path.join(otherRoot, 'annotations', `${convId}.pbtxt`)),
      ]);
      if (ownSt) {
        directOwnPbtxt = true;
        agyAnnotationsCache.delete(path.join(ownRoot, 'annotations'));
      }
      if (otherSt) {
        directOtherPbtxt = true;
        agyAnnotationsCache.delete(path.join(otherRoot, 'annotations'));
      }
    }
    const alreadyAnnotatedByPbtxt = ownAnn.has(convId) || otherAnn.has(convId) || directOwnPbtxt || directOtherPbtxt;
    const ownDbPath = path.join(ownRoot, 'conversation_summaries.db');
    const ownHasAnnSignal = ownAnn.size > 0 || directOwnPbtxt;
    const cachedOwnAnyTitle = agyDbHasAnyTitleCache.get(ownDbPath) === true;
    const [ownDb, otherDb] = await Promise.all([
      // Skip the full-table `checkAnyTitle` probe on the single-session hot path whenever `annotations/` already
      // proves the root emits annotation signals or `conversation_summaries.db` was already seen with titles.
      readAgySummariesDb(ownDbPath, [convId], { checkAnyTitle: !ownHasAnnSignal && !cachedOwnAnyTitle }),
      // `otherDb` is only consulted for cross-root `hasTitle` when `.pbtxt` annotations did not already match;
      // annotation signals are strictly per-root, so `checkAnyTitle` is always disabled for `otherRoot`.
      alreadyAnnotatedByPbtxt
        ? Promise.resolve({ data: new Map<string, AgyDbSummary>(), hasAnyTitle: false })
        : readAgySummariesDb(path.join(otherRoot, 'conversation_summaries.db'), [convId], { checkAnyTitle: false }),
    ]);
    const ownDbInfo = ownDb.data.get(convId);
    const otherDbInfo = otherDb.data.get(convId);
    const rootHasAnnotationSignal = ownHasAnnSignal || ownDb.hasAnyTitle || agyDbHasAnyTitleCache.get(ownDbPath) === true;
    const isAnnotated = alreadyAnnotatedByPbtxt || Boolean(ownDbInfo?.hasTitle || otherDbInfo?.hasTitle);
    const agyAnnotated = rootHasAnnotationSignal ? isAnnotated : undefined;
    const workspace = f.workspace ?? ownDbInfo?.workspace;
    const agyDbSource = ownDbInfo?.source ?? f.agyDbSource;
    const updated: TranscriptFile = {
      ...f,
      ...st,
      ...(agyDbSource ? { agyDbSource } : {}),
      ...(workspace ? { workspace } : {}),
    };
    if (agyAnnotated !== undefined) updated.agyAnnotated = agyAnnotated;
    else delete updated.agyAnnotated;
    this.index.set(id, updated);
    return updated;
  }

  async transcript(id: string): Promise<{ file: TranscriptFile; state: ScanState; turns: DevTurn[] } | null> {
    const f = await this.fileOf(id);
    if (!f) return null;
    const t = await this.cache.transcript(f);
    return { file: f, ...t };
  }

  /** Sub-agents of a session (Claude: <session>/subagents/, Codex/agy: indexed by parent). */
  async subagentRefs(parentId: string): Promise<SubagentRef[]> {
    if (parentId.startsWith('claude:')) {
      const f = await this.fileOf(parentId);
      return f ? findClaudeSubagents(f.filePath) : [];
    }
    // TTL-aware: a sub-agent spawned a moment ago shows up; sizes are re-read so counts are current
    await this.listAll();
    const refs = this.children.get(parentId) ?? [];
    const fresh = await Promise.all(refs.map(async (r) => {
      const st = await statFile(r.file.filePath);
      return st ? { ...r, file: { ...r.file, ...st } } : null;
    }));
    return fresh.filter((r): r is SubagentRef => r !== null);
  }

  async subagents(parentId: string): Promise<DevSubagent[]> {
    const refs = await this.subagentRefs(parentId);
    const out = await pool(refs, 4, async (r) => {
      const st = await this.cache.summarize(r.file).catch(() => null);
      const sub: DevSubagent = {
        id: r.file.id.slice(r.file.id.indexOf(':') + 1),
        title: r.title,
        ...(r.model || st?.model ? { model: r.model ?? st!.model } : {}),
        status: subagentStatus(r, st),
        turnCount: st?.turnCount ?? 0,
        lastLine: st?.lastLine ?? '',
        updatedAt: st?.updatedAt || st?.lastEntryAt || new Date(r.file.mtimeMs).toISOString(),
      };
      return sub;
    });
    return out.sort((a, b) => ((a.updatedAt ?? '') < (b.updatedAt ?? '') ? -1 : 1));
  }

  /** The transcript of one sub-agent of `parentId` (null when it is not that session's sub-agent). */
  async subagentTranscript(parentId: string, subId: string): Promise<{ ref: SubagentRef; state: ScanState; turns: DevTurn[] } | null> {
    const ref = (await this.subagentRefs(parentId)).find((r) => r.file.id.slice(r.file.id.indexOf(':') + 1) === subId);
    if (!ref) return null;
    const st = await statFile(ref.file.filePath);
    if (!st) return null;
    const file = { ...ref.file, ...st };
    const t = await this.cache.transcript(file);
    return { ref: { ...ref, file }, ...t };
  }

  invalidate(): void {
    this.last = null;
  }
}

/** Merges an external transcript with the studio overlay turns (sorted by time; mirrored copies the CLI already wrote are dropped). */
export function mergeTurns(base: DevTurn[], overlay: DevTurn[], baseUpdatedAt: string): DevTurn[] {
  const dropped = (t: DevTurn) => !!(t.mirrored && t.status !== 'running' && baseUpdatedAt && !isNewerIso(t.at, baseUpdatedAt));
  const kept = overlay.filter((t) => !dropped(t));
  base = carryMirroredMarks(base, overlay.filter((t) => (t.fromReport || t.automated) && dropped(t)));
  if (!base.length) return kept;
  if (!kept.length) return base;
  return [...base, ...kept]
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (a.t.at < b.t.at ? -1 : a.t.at > b.t.at ? 1 : a.i - b.i))
    .map((x) => x.t);
}

/**
 * Automated/report wakes sent into an imported CLI session are written by that CLI too, and its copy replaces ours:
 * keep the `fromReport` / `automated` marks on the CLI's copy (the first later user turn whose text holds the wake),
 * so it never reads as the owner's.
 */
function carryMirroredMarks(base: DevTurn[], marked: DevTurn[]): DevTurn[] {
  if (!marked.length) return base;
  const out = [...base];
  const used = new Set<number>();
  for (const r of marked) {
    const head = r.text.trim().slice(0, 200);
    const since = Date.parse(r.at) - 1000; // the CLI writes its copy after ours (one clock; allow rounding)
    const i = out.findIndex((t, idx) =>
      !used.has(idx)
      && t.role === 'user'
      && !(r.fromReport && t.fromReport)
      && !(r.automated && t.automated)
      && Date.parse(t.at) >= since
      && !!head
      && t.text.includes(head),
    );
    if (i >= 0) {
      used.add(i);
      out[i] = {
        ...out[i]!,
        ...(r.fromReport ? { fromReport: true } : {}),
        ...(r.automated ? { automated: true } : {}),
      };
    }
  }
  return out;
}

/** A page of turns ending before `before` (default: the end). */
export function pageTurns<T>(turns: T[], before: number | undefined, limit: number): { turns: T[]; firstIndex: number; hasMore: boolean } {
  const end = before === undefined || !Number.isFinite(before) ? turns.length : Math.max(0, Math.min(turns.length, before));
  const start = Math.max(0, end - Math.max(1, limit));
  return { turns: turns.slice(start, end), firstIndex: start, hasMore: start > 0 };
}

/** Pending owner questions stored on a session (registry + turns), deduped by id, oldest first. */
export function storedOpenAsks(s: StoredStudioSession): DevOwnerAsk[] {
  const byId = new Map<string, DevOwnerAsk>();
  for (const t of s.turns) for (const a of t.ownerAsks ?? []) if (a.state === 'pending' && !byId.has(a.id)) byId.set(a.id, a);
  for (const a of s.ownerAsks ?? []) if (a.state === 'pending') byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/** Summary of a studio-owned session from its stored file alone. */
export function studioSummary(s: StoredStudioSession): DevSessionSummary {
  const openAsks = storedOpenAsks(s);
  const last = [...s.turns].reverse().find((t) => t.text && t.role !== 'system');
  const ident = repoIdentity(s.repoPath);
  return {
    id: s.id,
    source: s.source,
    headless: false,
    title: s.title || '개발 세션',
    repoName: ident.repoName || (s.repoPath ? path.basename(s.repoPath) : '세션'),
    repoPath: s.repoPath,
    ...(s.branch ? { branch: s.branch } : {}),
    model: s.model,
    participants: s.participants?.length ? s.participants : [s.model],
    status: 'idle',
    updatedAt: s.updatedAt,
    createdAt: s.createdAt,
    turnCount: s.turns.length,
    lastLine: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 100),
    ...(s.parentId ? { parentId: s.parentId } : {}),
    ...(s.worktree || ident.worktree ? { worktree: true } : {}),
    ...(s.unreadMessages ? { unreadMessages: s.unreadMessages } : {}),
    ...(s.collab ? { collab: publicCollab(s.collab)! } : {}),
    ...(s.approvalMode ? { approvalMode: s.approvalMode } : {}),
    ...(s.confined ? { confined: true } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.clearedAt ? { clearedAt: s.clearedAt } : {}),
    ...(s.copyOf ? { copyOf: s.copyOf } : {}),
    ...(s.queue?.length ? { queue: s.queue } : {}),
    ...(s.usageLimit ? { usageLimit: s.usageLimit } : {}),
    ...(isSessionResumable(s.turns, s.resumeAttempts) ? { resumable: true } : {}),
    ...(s.prFeedback ? { prFeedback: true } : {}),
    ...(s.issueRef ? { issueRef: s.issueRef } : {}),
    ...(s.fanoutId ? { fanoutId: s.fanoutId } : {}),
    ...(s.projectId ? { projectId: s.projectId } : {}),
    ...(s.background ? { background: true } : {}),
    ...(s.feature ? { feature: s.feature } : {}),
    ...(s.workerRole ? { workerRole: s.workerRole } : {}),
    ...(s.autoOrchestrate !== undefined ? { autoOrchestrate: s.autoOrchestrate } : {}),
    ...(s.recommendedTeam ? { recommendedTeam: s.recommendedTeam } : {}),
    ...(openAsks.length ? { openAsks: openAsks.length, latestAsk: openAsks.at(-1) } : {}),
    deletable: true,
  };
}

/** Overlay (studio file on an imported session) on top of the external summary. */
export function overlaySummary(base: DevSessionSummary, o: StoredStudioSession): DevSessionSummary {
  const mine = studioSummary(o);
  const extra = o.turns.filter((t) => !(t.mirrored && t.status !== 'running' && !isNewerIso(t.at, base.updatedAt)));
  const updatedAt = isNewerIso(o.updatedAt, base.updatedAt) ? o.updatedAt : base.updatedAt;
  const collab = o.collab ? publicCollab(o.collab)! : undefined;
  // External desktop/terminal session received newer activity after collab halted: clear stale collab_blocked view.
  // Anchor past any mirrored turns our runner wrote into the external CLI transcript (e.g., automated wakes) so
  // mirrored automated turns do not bump `base.updatedAt` past `collab.updatedAt` and falsely clear `needs_owner`.
  // Marked `derived: true` so display-only heuristics never trigger durable BotWork transitions in bot-work.ts.
  let externalBaseline = o.collab?.updatedAt;
  for (const t of o.turns) {
    if (t.mirrored && (!externalBaseline || isNewerIso(t.at, externalBaseline))) externalBaseline = t.at;
  }
  const effectiveCollab = collab && collab.status === 'needs_owner' && collab.stage !== 'approval' && isNewerIso(base.updatedAt, externalBaseline)
    ? { ...collab, status: 'done' as const, detail: '외부 세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.', derived: true }
    : collab;
  return {
    ...base,
    // Once acted on in Dev Studio, the session is explicitly interactive and stays visible across hub, attention, and alerts.
    headless: false,
    title: o.title || base.title,
    ...(o.repoPath ? { repoPath: o.repoPath, repoName: mine.repoName } : {}),
    model: o.model || base.model,
    participants: [...new Set([...(base.participants ?? []), ...(o.participants ?? [])])],
    updatedAt,
    turnCount: base.turnCount + extra.length,
    lastLine: isNewerIso(o.updatedAt, base.updatedAt) && mine.lastLine ? mine.lastLine : base.lastLine,
    ...(o.parentId ? { parentId: o.parentId } : {}),
    ...(o.unreadMessages ? { unreadMessages: o.unreadMessages } : {}),
    ...(effectiveCollab ? { collab: effectiveCollab } : {}),
    ...(o.approvalMode ? { approvalMode: o.approvalMode } : {}),
    ...(o.confined ? { confined: true } : {}),
    ...(o.effort ? { effort: o.effort } : {}),
    ...(o.clearedAt ? { clearedAt: o.clearedAt } : {}),
    ...(o.copyOf ? { copyOf: o.copyOf } : {}),
    ...(o.queue?.length ? { queue: o.queue } : {}),
    ...(o.usageLimit ? { usageLimit: o.usageLimit } : {}),
    ...(isSessionResumable(o.turns, o.resumeAttempts) ? { resumable: true } : {}),
    ...(o.prFeedback ? { prFeedback: true } : {}),
    ...(o.issueRef ? { issueRef: o.issueRef } : {}),
    ...(o.fanoutId ? { fanoutId: o.fanoutId } : {}),
    ...(o.projectId ? { projectId: o.projectId } : {}),
    ...(o.background ? { background: true } : {}),
    ...(o.feature ? { feature: o.feature } : {}),
    ...(o.workerRole ? { workerRole: o.workerRole } : {}),
    ...(o.autoOrchestrate !== undefined ? { autoOrchestrate: o.autoOrchestrate } : {}),
    ...(o.recommendedTeam ? { recommendedTeam: o.recommendedTeam } : {}),
    ...(() => {
      const openAsks = storedOpenAsks(o);
      return openAsks.length ? { openAsks: openAsks.length, latestAsk: openAsks.at(-1) } : {};
    })(),
    deletable: false,
  };
}

/** v1 detail shape (kept for the v1 view path and tests). */
export async function loadSessionDetail(
  axHome: string,
  sessionId: string,
  opts: { userHome?: string; liveStatus?: DevSessionSummary['status']; scanner?: ExternalScanner; before?: number; limit?: number } = {},
): Promise<DevSessionDetail | null> {
  const userHome = opts.userHome ?? os.homedir();
  const scanner = opts.scanner ?? new ExternalScanner(userHome);
  const overlay = await loadStudioSession(axHome, sessionId);
  const ext = sessionId.startsWith('studio:') ? null : await scanner.transcript(sessionId);
  if (!ext && !overlay) return null;

  let summary: DevSessionSummary;
  let turns: DevTurn[];
  if (ext) {
    const base = externalSummary(ext.file, ext.state, userHome);
    summary = overlay ? overlaySummary(base, overlay) : base;
    turns = mergeTurns(ext.turns, overlay?.turns ?? [], base.updatedAt);
  } else {
    summary = studioSummary(overlay!);
    turns = overlay!.turns;
  }
  const repoPath = summary.repoPath;
  const snap = repoPath ? await gitSnapshot(repoPath) : { branch: '', dirtyCount: 0, status: '', diffStat: '', diff: '' };
  const page = pageTurns(turns, opts.before, opts.limit ?? 80);
  return {
    ...summary,
    branch: snap.branch || summary.branch || undefined,
    status: opts.liveStatus ?? 'idle',
    turnCount: turns.length,
    turns: page.turns,
    firstIndex: page.firstIndex,
    hasMore: page.hasMore,
    gitStatus: snap.status,
    gitDiffStat: snap.diffStat,
    gitDiff: snap.diff,
  };
}
