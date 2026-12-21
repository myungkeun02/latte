/**
 * Discovers local git repositories and real desktop coding sessions (Dev Studio, Claude Code, Codex, Antigravity).
 * Incremental tail-reading cache persisted to `dev-studio/scan-cache.json`. Strictly read-only on agents' folders.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DesktopLinks, desktopSessionsDir } from './desktop-links.js';
import { defaultGitRunner, readGitBranchStatus } from './git-loop.js';
import { registerRepoDiffCache, SettledDiffCache } from './internal/diff-cache.js';
import { execGitReadOnly } from './internal/git-exec.js';
import { isSessionResumable } from './live-journal.js';
import { emptyState, feedLines, titleOf, TurnBuilder, type ScanState, type TranscriptKind } from './parsers.js';
import {
  AX_HEADLESS_MARKER_RE, AX_PROMPT_PREFIXES, HEADLESS_PROMPT_PREFIXES,
  isAgyAxTempWorkspace, isHeadlessSummary, isScratchDir, isTempDir, matchesHeadlessPromptPrefix,
} from './headless.js';
import { lruSet, oneLine, parseMs, readJsonFile, runPool, writeJsonAtomic } from './internal/json-store.js';
import type {
  DevDiff, DevDiffFile, DevOwnerAsk, DevRepoInfo, DevSessionDetail, DevSessionSource, DevSessionSummary, DevSubagent, DevTurn, StoredStudioSession, Vendor, DevTurnUsage,
} from './types.js';
import { isNewerIso, publicCollab } from './types.js';

export { HEADLESS_PROMPT_PREFIXES, isHeadlessSummary, isScratchDir, isTempDir };

const MAX_DIFF_CHARS = 24_000;
const MAX_PATCH_BYTES = 400 * 1024;
const settledSnapshotCache = registerRepoDiffCache(
  new SettledDiffCache<{ branch: string; dirtyCount: number; status: string; diffStat: string; diff: string }>(),
);
const settledDiffCache = registerRepoDiffCache(new SettledDiffCache<DevDiff>());
const READ_CHUNK = 4 * 1024 * 1024;
const FIRST_CHUNK = 64 * 1024;
const REPO_CACHE_MS = 30_000;
const CACHE_VERSION = 11;
const AGY_META_CACHE_MAX = 32;
const AGY_DB_CHUNK_SIZE = 500;
const AGY_DB_FULL_REFRESH_MS = 120_000;
const AGY_UNTITLED_RECHECK_WINDOW_MS = 5 * 60_000;

export const BLOCKED_PATH_FRAGMENTS = ['.ssh', '.aws', '.gnupg', '.kube', '.private_keys'] as const;
export const CODEX_AGENT_ORIGINATORS: ReadonlySet<string> = new Set(['codex_exec', 'Claude Code']);
export const AGY_ANNOTATION_GRACE_MS = 20_000;
export const EXTERNAL_RUNNING_MS = 10 * 60_000;
export const SUBAGENT_RUNNING_MS = 90_000;
export const STALE_MIRROR_MS = 3 * 24 * 3600_000;

export function hasBlockedPathFragment(candidate: string): boolean {
  const normalized = path.posix.normalize(candidate.replace(/\\/g, '/'));
  return BLOCKED_PATH_FRAGMENTS.some((frag) => normalized.includes(frag));
}

export const studioSessionsDir = (axHome: string): string => path.join(axHome, 'dev-studio', 'sessions');

function realOrNearest(p: string): string | null {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const base = fsSync.realpathSync(cur);
      return tail.length ? path.join(base, ...tail.reverse()) : base;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      try { if (fsSync.lstatSync(cur).isSymbolicLink()) return null; } catch { /* absent */ }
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
  const roots = [...(userHome ? [path.resolve(userHome, 'dev'), path.resolve(userHome, 'projects')] : []), ...extraRoots.filter(Boolean).map((r) => path.resolve(r))];
  if (!roots.length) return false;
  const realCandidate = realOrNearest(resolved);
  if (!realCandidate || hasBlockedPathFragment(realCandidate)) return false;
  return roots.map(realOrNearest).filter((r): r is string => Boolean(r)).some((root) => realCandidate === root || realCandidate.startsWith(root + path.sep));
}

export async function gitCmd(cwd: string, args: string[], timeoutMs = 4000, maxBuffer = 2 * 1024 * 1024): Promise<string> {
  return (await execGitReadOnly(cwd, args, { timeoutMs, maxBuffer, priority: 'background' })).stdout;
}

export async function gitSnapshot(repoPath: string): Promise<{ branch: string; dirtyCount: number; status: string; diffStat: string; diff: string }> {
  if (!repoPath || !fsSync.existsSync(repoPath)) return { branch: '', dirtyCount: 0, status: '', diffStat: '', diff: '' };
  return settledSnapshotCache.getOrCompute(repoPath, async () => {
    const [branchRaw, statusRaw, diffStatRaw, diffRaw] = await Promise.all([
      gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
      gitCmd(repoPath, ['status', '--short']),
      gitCmd(repoPath, ['diff', '--stat']),
      gitCmd(repoPath, ['diff']),
    ]);
    const status = statusRaw.trim();
    return { branch: branchRaw.trim(), dirtyCount: status ? status.split('\n').filter(Boolean).length : 0, status: status.slice(0, 4000), diffStat: diffStatRaw.trim().slice(0, 4000), diff: diffRaw.slice(0, MAX_DIFF_CHARS) };
  });
}

const repoFilesCache = new Map<string, { at: number; files: string[] }>();

export async function matchRepoFiles(repoPath: string, q: string, limit = 20): Promise<string[]> {
  let hit = repoFilesCache.get(repoPath);
  if (!hit || Date.now() - hit.at > 30_000) {
    const raw = await gitCmd(repoPath, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 5000, 16 * 1024 * 1024).catch(() => '');
    hit = { at: Date.now(), files: [...new Set(raw.split('\0').filter(Boolean))].slice(0, 50_000) };
    lruSet(repoFilesCache, repoPath, hit, 20);
  }
  const words = q.slice(0, 120).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return hit.files.slice(0, limit);
  const scored: { f: string; score: number }[] = [];
  for (const f of hit.files) {
    const low = f.toLowerCase();
    if (!words.every((w) => low.includes(w))) continue;
    const base = low.slice(low.lastIndexOf('/') + 1);
    scored.push({ f, score: (base.startsWith(words[0]!) ? 0 : base.includes(words[0]!) ? 1 : 2) * 1000 + f.length });
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map((x) => x.f);
}

export function parseDiffFiles(numstat: string, nameStatus: string, porcelain: string): DevDiffFile[] {
  const counts = new Map<string, { a: number; d: number }>();
  for (const line of numstat.split('\n')) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!m) continue;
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
    const code = parts[0]![0]!, p = parts.at(-1)!;
    const c = counts.get(p) ?? { a: 0, d: 0 };
    files.push({ path: p, status: code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'R' ? 'R' : 'M', additions: c.a, deletions: c.d });
    seen.add(p);
  }
  for (const line of porcelain.split('\n')) {
    if (!line.startsWith('?? ')) continue;
    const p = line.slice(3).replace(/^"|"$/g, '');
    if (!seen.has(p)) files.push({ path: p, status: '?', additions: 0, deletions: 0 });
  }
  return files;
}

export async function computeDiff(repoPath: string): Promise<DevDiff> {
  if (!repoPath || !fsSync.existsSync(repoPath)) return { stat: '', files: [], patch: '', truncated: false };
  return settledDiffCache.getOrCompute(repoPath, async () => {
    const base = (await gitCmd(repoPath, ['rev-parse', '--verify', '-q', 'HEAD'])).trim() ? ['HEAD'] : [];
    const [numstat, nameStatus, porcelainRes, stat, patch] = await Promise.all([
      gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--numstat', '-M']),
      gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--name-status', '-M']),
      defaultGitRunner(['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], repoPath, 15_000),
      gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '--stat']),
      gitCmd(repoPath, ['-c', 'core.quotePath=false', 'diff', ...base, '-M'], 10_000, MAX_PATCH_BYTES + 64 * 1024),
    ]);
    const git = await readGitBranchStatus(repoPath, undefined, { precomputedPorcelain: { stdout: porcelainRes.stdout, code: porcelainRes.code } }).catch(() => undefined);
    const buf = Buffer.from(patch, 'utf8');
    const truncated = buf.length > MAX_PATCH_BYTES;
    return {
      stat: stat.trim().slice(0, 8000),
      files: parseDiffFiles(numstat, nameStatus, porcelainRes.code === 0 ? porcelainRes.stdout : ''),
      patch: truncated ? buf.subarray(0, MAX_PATCH_BYTES).toString('utf8') : patch,
      truncated, ...(git ? { git } : {}),
    };
  });
}

const isPrimaryGitRepo = async (dir: string): Promise<boolean> =>
  fs.lstat(path.join(dir, '.git')).then((st) => st.isDirectory()).catch(() => false);

const repoCache = new Map<string, { at: number; value: Promise<DevRepoInfo[]> }>();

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
  const realRootPairs = await Promise.all(roots.map(async (r) => ({ root: path.resolve(r), realRoot: await fs.realpath(path.resolve(r)).catch(() => path.resolve(r)) })));
  const isUnderRealRoots = (realPath: string) => realRootPairs.some(({ realRoot }) => realPath === realRoot || realPath.startsWith(realRoot + path.sep));
  const preferredRealDisplayPath = (realPath: string) => {
    for (const { root, realRoot } of realRootPairs) {
      if (realPath === realRoot) return root;
      if (realPath.startsWith(realRoot + path.sep)) return path.join(root, realPath.slice(realRoot.length + 1));
    }
    return realPath.startsWith(realHome + path.sep) ? path.join(resolvedHome, realPath.slice(realHome.length + 1)) : realPath;
  };
  const byReal = new Map<string, { path: string; isSymlink: boolean }>();
  const addCandidate = async (candidatePath: string, isSymlink: boolean) => {
    const resolved = path.resolve(candidatePath);
    if (BLOCKED_PATH_FRAGMENTS.some((f) => resolved.includes(f))) return;
    const real = await fs.realpath(resolved).catch(() => resolved);
    if (BLOCKED_PATH_FRAGMENTS.some((f) => real.includes(f))) return;
    const existing = byReal.get(real);
    if (!existing) byReal.set(real, { path: isSymlink ? preferredRealDisplayPath(real) : resolved, isSymlink });
    else if (existing.isSymlink && !isSymlink) byReal.set(real, { path: resolved, isSymlink: false });
  };
  const scanDir = async (dir: string, depth: number, ancestorLink: boolean) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.name.startsWith('.') || (depth > 0 && e.name === 'node_modules')) continue;
      const isLink = e.isSymbolicLink();
      if (!e.isDirectory() && !isLink) continue;
      const full = path.join(dir, e.name);
      if (isLink) {
        if (!(await fs.stat(full).catch(() => null))?.isDirectory()) continue;
        const real = await fs.realpath(full).catch(() => null);
        if (!real || !isUnderRealRoots(real) || hasBlockedPathFragment(real)) continue;
      }
      if (hasBlockedPathFragment(full)) continue;
      if (await isPrimaryGitRepo(full)) await addCandidate(full, ancestorLink || isLink);
      else if (depth === 0) await scanDir(full, 1, ancestorLink || isLink);
    }
  };
  for (const extra of extraRepos) {
    if (!extra) continue;
    const resolved = path.resolve(extra);
    if (await isPrimaryGitRepo(resolved)) await addCandidate(resolved, (await fs.lstat(resolved).catch(() => null))?.isSymbolicLink() ?? false);
  }
  for (const root of roots) await scanDir(root, 0, false);

  const repos = await Promise.all([...byReal.values()].map((v) => v.path).sort().map(async (repoPath) => {
    const [branchRaw, statusRaw, remoteRaw] = await Promise.all([
      gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 2500),
      gitCmd(repoPath, ['status', '--short'], 2500),
      gitCmd(repoPath, ['remote', 'get-url', 'origin'], 2500),
    ]);
    const remote = cleanRemote(remoteRaw.trim());
    return {
      id: path.basename(repoPath), name: path.basename(repoPath), path: repoPath,
      branch: branchRaw.trim() || 'main',
      dirtyCount: statusRaw.trim() ? statusRaw.trim().split('\n').filter(Boolean).length : 0,
      ...(remote ? { remote } : {}),
    };
  }));
  return repos.sort((a, b) => (b.dirtyCount > 0 ? 1 : 0) - (a.dirtyCount > 0 ? 1 : 0) || a.name.localeCompare(b.name));
}

export const cleanRemote = (url: string): string => (url ? url.replace(/^(https?:\/\/)[^@/]+@/, '$1').slice(0, 300) : '');

export function repoIdentity(cwd: string): { repoName: string; worktree: boolean } {
  if (!cwd) return { repoName: '', worktree: false };
  const m = /^(.*?)\/(?:\.claude\/worktrees|\.ax-worktrees|\.worktrees)\/[^/]+/.exec(cwd);
  return m ? { repoName: path.basename(m[1]!), worktree: true } : { repoName: path.basename(cwd), worktree: false };
}

const safeFileKey = (sessionId: string): string => sessionId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 140);

export async function loadStudioSession(axHome: string, sessionId: string): Promise<StoredStudioSession | null> {
  const parsed = await readJsonFile<StoredStudioSession>(path.join(studioSessionsDir(axHome), `${safeFileKey(sessionId)}.json`));
  return parsed && parsed.id === sessionId && Array.isArray(parsed.turns) ? parsed : null;
}

export async function saveStudioSession(axHome: string, session: StoredStudioSession): Promise<void> {
  await writeJsonAtomic(path.join(studioSessionsDir(axHome), `${safeFileKey(session.id)}.json`), session, { pretty: true });
}

export async function deleteStudioSession(axHome: string, sessionId: string): Promise<boolean> {
  return fs.unlink(path.join(studioSessionsDir(axHome), `${safeFileKey(sessionId)}.json`)).then(() => true).catch(() => false);
}

export function sourceOfId(sessionId: string): DevSessionSource {
  return sessionId.startsWith('claude:') ? 'claude-code' : sessionId.startsWith('codex:') ? 'codex' : sessionId.startsWith('agy:') ? 'antigravity' : 'studio';
}

export async function renameStudioSession(axHome: string, sessionId: string, title: string, fallback?: { repoPath?: string; model?: string; source?: StoredStudioSession['source'] }): Promise<StoredStudioSession> {
  const existing = await loadStudioSession(axHome, sessionId);
  const cleanTitle = oneLine(title).slice(0, 80);
  const now = new Date().toISOString();
  const next: StoredStudioSession = existing
    ? { ...existing, title: cleanTitle || existing.title, updatedAt: now }
    : { id: sessionId, source: fallback?.source ?? sourceOfId(sessionId), title: cleanTitle || '개발 세션', repoPath: fallback?.repoPath ?? '', model: fallback?.model ?? 'claude:opus', createdAt: now, updatedAt: now, turns: [] };
  await saveStudioSession(axHome, next);
  return next;
}

export async function listStudioSessions(axHome: string): Promise<StoredStudioSession[]> {
  const dir = studioSessionsDir(axHome);
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const out: StoredStudioSession[] = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    const parsed = await readJsonFile<StoredStudioSession>(path.join(dir, name));
    if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.turns)) out.push(parsed);
  }
  return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export interface TranscriptFile {
  kind: TranscriptKind; id: string; filePath: string; mtimeMs: number; size: number; birthtimeMs?: number;
  parentId?: string; agentName?: string; workspace?: string; spawnStep?: number;
  agyCli?: boolean; agyAnnotated?: boolean; agyDbSource?: string; sidechain?: boolean;
}

const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

async function statFile(fp: string): Promise<{ mtimeMs: number; size: number; birthtimeMs?: number } | null> {
  const st = await fs.stat(fp).catch(() => null);
  if (!st || !st.isFile() || st.size <= 0) return null;
  return { mtimeMs: st.mtimeMs, size: st.size, ...(Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? { birthtimeMs: st.birthtimeMs } : {}) };
}

async function statDbFile(fp: string): Promise<{ ino: number; mtimeMs: number; size: number } | null> {
  const st = await fs.stat(fp).catch(() => null);
  return st && st.isFile() && st.size > 0 ? { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size } : null;
}

export async function findClaudeFiles(userHome: string): Promise<TranscriptFile[]> {
  const base = path.join(userHome, '.claude', 'projects');
  const out: TranscriptFile[] = [];
  for (const d of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!d.isDirectory()) continue;
    const dir = path.join(base, d.name);
    for (const f of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('agent-')) continue;
      const fp = path.join(dir, f.name);
      const st = await statFile(fp);
      if (st) out.push({ kind: 'claude', id: `claude:${f.name.slice(0, -6)}`, filePath: fp, ...st });
    }
  }
  return out;
}

export async function findCodexFiles(userHome: string): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) await walk(fp, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const st = await statFile(fp);
        if (st) out.push({ kind: 'codex', id: `codex:${UUID_TAIL.exec(e.name)?.[1] ?? e.name.slice(0, -6)}`, filePath: fp, ...st });
      }
    }
  };
  await walk(path.join(userHome, '.codex', 'sessions'), 0);
  return out;
}

interface AgyDbSummary { workspace?: string; parentId?: string; source?: string; hasTitle: boolean; }
type AgyDbTimestamp = string | number;
interface AgyDbCacheEntry {
  sig: string; ino: number; hasAnyTitle: boolean; checkedAnyTitle: boolean;
  absentIds: Set<string>; untitledCheckedIds: Set<string>; data: Map<string, AgyDbSummary>;
  maxLastModifiedTime?: AgyDbTimestamp; lastFullReadAt: number;
}

const parseFileUri = (uri: string): string => {
  try { return fileURLToPath(uri); } catch { /* fallback */ }
  try { return decodeURIComponent(uri.slice(7)); } catch { return uri.slice(7); }
};

function parseFirstFileUri(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const list = JSON.parse(raw);
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string' && item.startsWith('file://')) return parseFileUri(item);
  } catch { /* ignore */ }
  return undefined;
}

const agySummariesDbCache = new Map<string, AgyDbCacheEntry>();
const agyDbHasAnyTitleCache = new Map<string, boolean>();
const agyAnnotationsCache = new Map<string, { sig: string; data: Set<string> }>();
let loggedSqliteFallback = false;
let nodeSqliteMod: typeof import('node:sqlite') | null = null;
let nodeSqlitePromise: Promise<typeof import('node:sqlite')> | null = null;
let sqliteWarningSuppressDepth = 0;
let origEmitWarning: typeof process.emitWarning | null = null;

export async function withSuppressedSqliteExperimentalWarning<T>(fn: () => Promise<T>): Promise<T> {
  if (sqliteWarningSuppressDepth++ === 0) {
    const orig = process.emitWarning;
    origEmitWarning = orig;
    process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...args: unknown[]) {
      const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
      const first = args[0];
      const type = typeof warning === 'object' && warning !== null ? warning.name : typeof first === 'string' ? first : (first && typeof first === 'object' ? (first as { type?: unknown }).type : undefined);
      if (type === 'ExperimentalWarning' && /SQLite is an experimental feature/i.test(msg)) return;
      return (orig as (...a: unknown[]) => void).call(this, warning, ...args);
    } as typeof process.emitWarning;
  }
  try { return await fn(); }
  finally { if (--sqliteWarningSuppressDepth === 0 && origEmitWarning) { process.emitWarning = origEmitWarning; origEmitWarning = null; } }
}

function loadNodeSqlite(): Promise<typeof import('node:sqlite')> {
  if (nodeSqliteMod) return Promise.resolve(nodeSqliteMod);
  nodeSqlitePromise ??= withSuppressedSqliteExperimentalWarning(() => import('node:sqlite'))
    .then((mod) => (nodeSqliteMod = mod))
    .catch((err) => { nodeSqlitePromise = null; throw err; });
  return nodeSqlitePromise;
}

function isSqliteReadOnlyOrCantOpen(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === 'number') return (code & 0xff) === 8 || (code & 0xff) === 14;
  return /readonly|unable to open/i.test(String((err as { message?: unknown }).message ?? ''));
}

interface AgyDbQueryResult { data: Map<string, AgyDbSummary>; hasAnyTitle: boolean; checkedAnyTitle: boolean; maxLastModifiedTime?: AgyDbTimestamp; incremental: boolean; }

function queryAgySummariesDb(
  DatabaseSync: typeof import('node:sqlite').DatabaseSync, target: string, options: { readOnly: true; timeout?: number },
  queryIds: readonly string[], allIds: readonly string[], checkAnyTitle: boolean, wantAnyTitle: boolean, incrementalSince?: AgyDbTimestamp, readMaxMod = true,
): AgyDbQueryResult {
  const out = new Map<string, AgyDbSummary>();
  let hasAnyTitle = false, checkedAnyTitle = false, incremental = false;
  let maxLastModifiedTime: AgyDbTimestamp | undefined;
  const db = new DatabaseSync(target, options);
  try {
    const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name?: unknown }>).map((c) => (typeof c.name === 'string' ? c.name : '')).filter(Boolean));
    if (!cols.has('conversation_id')) return { data: out, hasAnyTitle: false, checkedAnyTitle: false, incremental: false };
    const sel = `SELECT conversation_id, ${cols.has('title') ? 'title' : "'' AS title"}, ${cols.has('workspace_uris') ? 'workspace_uris' : "'' AS workspace_uris"}, ${cols.has('parent_conversation_id') ? 'parent_conversation_id' : "'' AS parent_conversation_id"}, ${cols.has('source') ? 'source' : "'' AS source"} FROM conversation_summaries`;
    const hasLastMod = cols.has('last_modified_time');
    type RawRow = { conversation_id?: unknown; title?: unknown; workspace_uris?: unknown; parent_conversation_id?: unknown; source?: unknown };
    const addRow = (r: RawRow): string | null => {
      if (typeof r.conversation_id !== 'string' || !r.conversation_id) return null;
      const ws = parseFirstFileUri(r.workspace_uris);
      const hasTitle = typeof r.title === 'string' && r.title.trim().length > 0;
      if (hasTitle) hasAnyTitle = true;
      out.set(r.conversation_id, {
        ...(ws ? { workspace: ws } : {}),
        ...(typeof r.parent_conversation_id === 'string' && r.parent_conversation_id ? { parentId: r.parent_conversation_id } : {}),
        ...(typeof r.source === 'string' && r.source ? { source: r.source } : {}),
        hasTitle,
      });
      return r.conversation_id;
    };

    let chunkIds: readonly string[] = allIds;
    if (incrementalSince !== undefined && hasLastMod) {
      incremental = true;
      const seenInDelta = new Set<string>();
      for (const r of db.prepare(`${sel} WHERE last_modified_time >= ?`).all(incrementalSince) as RawRow[]) {
        const cid = addRow(r);
        if (cid) seenInDelta.add(cid);
      }
      chunkIds = queryIds.filter((id) => !seenInDelta.has(id));
    } else if (incrementalSince === undefined) chunkIds = queryIds;

    for (let i = 0; i < chunkIds.length; i += AGY_DB_CHUNK_SIZE) {
      const chunk = chunkIds.slice(i, i + AGY_DB_CHUNK_SIZE);
      if (!chunk.length) continue;
      for (const r of db.prepare(`${sel} WHERE conversation_id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as RawRow[]) addRow(r);
    }
    if (readMaxMod && hasLastMod) {
      const m = (db.prepare('SELECT MAX(last_modified_time) AS m FROM conversation_summaries').get() as { m?: unknown } | undefined)?.m;
      if (typeof m === 'string' || typeof m === 'number') maxLastModifiedTime = m;
    }
    if (incrementalSince !== undefined && !incremental ? wantAnyTitle : checkAnyTitle) {
      checkedAnyTitle = true;
      if (!hasAnyTitle && cols.has('title') && db.prepare("SELECT 1 FROM conversation_summaries WHERE TRIM(COALESCE(title, '')) != '' LIMIT 1").get()) hasAnyTitle = true;
    }
  } finally { try { db.close(); } catch { /* ignore */ } }
  return { data: out, hasAnyTitle, checkedAnyTitle, ...(maxLastModifiedTime !== undefined ? { maxLastModifiedTime } : {}), incremental };
}

async function readAgySummariesDb(dbPath: string, ids: readonly string[], opts: { checkAnyTitle?: boolean; recheckUntitledIds?: ReadonlySet<string> } = {}): Promise<{ data: Map<string, AgyDbSummary>; hasAnyTitle: boolean }> {
  const empty = { data: new Map<string, AgyDbSummary>(), hasAnyTitle: false };
  if (!ids.length) return empty;
  const wantAnyTitle = opts.checkAnyTitle ?? true;
  const [dbSt, walSt] = await Promise.all([statDbFile(dbPath), statDbFile(`${dbPath}-wal`)]);
  if (!dbSt) { agySummariesDbCache.delete(dbPath); agyDbHasAnyTitleCache.delete(dbPath); return empty; }
  const sig = `${dbSt.ino}:${dbSt.mtimeMs}:${dbSt.size}|${walSt?.mtimeMs ?? 0}:${walSt?.size ?? 0}`;
  const shouldRecheckUntitled = (id: string) => (opts.recheckUntitledIds ? opts.recheckUntitledIds.has(id) : ids.length <= 16);

  const computePlan = (entry: AgyDbCacheEntry | undefined, now: number) => {
    const sameSig = Boolean(entry && entry.sig === sig);
    const canIncremental = Boolean(entry && !sameSig && entry.ino === dbSt.ino && entry.maxLastModifiedTime !== undefined && now - entry.lastFullReadAt < AGY_DB_FULL_REFRESH_MS);
    const missingIds = entry && (sameSig || canIncremental)
      ? ids.filter((id) => {
          const cur = entry.data.get(id);
          if (!cur) return !sameSig || !entry.absentIds.has(id);
          return !cur.hasTitle && shouldRecheckUntitled(id) && (!sameSig || !entry.untitledCheckedIds.has(id));
        })
      : null;
    const needAnyTitle = Boolean(wantAnyTitle && entry && sameSig && !entry.hasAnyTitle && !entry.checkedAnyTitle);
    return { sameSig, canIncremental, missingIds, needAnyTitle };
  };

  let cached = agySummariesDbCache.get(dbPath), now = Date.now(), plan = computePlan(cached, now);
  if (cached && plan.sameSig && plan.missingIds?.length === 0 && !plan.needAnyTitle) return { data: cached.data, hasAnyTitle: cached.hasAnyTitle };

  let sqlite = nodeSqliteMod;
  if (!sqlite) {
    try { sqlite = await loadNodeSqlite(); }
    catch {
      if (!loggedSqliteFallback) { loggedSqliteFallback = true; console.warn('[dev-studio] node:sqlite unavailable (requires Node >= 22.13); skipping Antigravity conversation_summaries.db metadata'); }
      const latest = agySummariesDbCache.get(dbPath) ?? cached;
      return latest ? { data: latest.data, hasAnyTitle: latest.hasAnyTitle } : empty;
    }
    cached = agySummariesDbCache.get(dbPath); now = Date.now(); plan = computePlan(cached, now);
    if (cached && plan.sameSig && plan.missingIds?.length === 0 && !plan.needAnyTitle) return { data: cached.data, hasAnyTitle: cached.hasAnyTitle };
  }
  const { sameSig, canIncremental, missingIds, needAnyTitle } = plan;
  try {
    const queryIds = missingIds ?? ids;
    const incSince = canIncremental ? cached!.maxLastModifiedTime : undefined;
    const checkAnyTitle = wantAnyTitle && (missingIds === null || needAnyTitle || (canIncremental && !cached!.hasAnyTitle && !cached!.checkedAnyTitle));
    const t0 = performance.now();
    let res: AgyDbQueryResult;
    try {
      res = queryAgySummariesDb(sqlite.DatabaseSync, dbPath, { readOnly: true, timeout: 0 }, queryIds, ids, checkAnyTitle, wantAnyTitle, incSince, !sameSig);
    } catch (err) {
      if (walSt || !isSqliteReadOnlyOrCantOpen(err)) throw err;
      res = queryAgySummariesDb(sqlite.DatabaseSync, `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true }, queryIds, ids, checkAnyTitle, wantAnyTitle, incSince, !sameSig);
    }
    const elapsedMs = performance.now() - t0;
    if (elapsedMs > 100) console.warn(`[dev-studio] slow conversation_summaries.db read (${Math.round(elapsedMs)}ms for ${res.incremental ? `incremental: ${res.data.size} rows, ${queryIds.length} checked ids` : `${ids.length} ids`})`);

    let nextEntry: AgyDbCacheEntry;
    if (cached && (sameSig || res.incremental)) {
      if (!sameSig) { cached.absentIds.clear(); cached.untitledCheckedIds.clear(); }
      for (const [k, v] of res.data) {
        cached.data.set(k, v); cached.absentIds.delete(k);
        if (!v.hasTitle) cached.untitledCheckedIds.add(k); else cached.untitledCheckedIds.delete(k);
      }
      for (const id of queryIds) {
        const cur = cached.data.get(id);
        if (!cur) cached.absentIds.add(id); else if (!cur.hasTitle) cached.untitledCheckedIds.add(id);
      }
      cached.sig = sig; cached.ino = dbSt.ino;
      if (res.hasAnyTitle) cached.hasAnyTitle = true;
      if (res.checkedAnyTitle) cached.checkedAnyTitle = true;
      if (res.maxLastModifiedTime !== undefined) cached.maxLastModifiedTime = res.maxLastModifiedTime;
      nextEntry = cached;
    } else {
      const absentIds = new Set<string>(), untitledCheckedIds = new Set<string>();
      for (const id of ids) { const cur = res.data.get(id); if (!cur) absentIds.add(id); else if (!cur.hasTitle) untitledCheckedIds.add(id); }
      nextEntry = { sig, ino: dbSt.ino, hasAnyTitle: res.hasAnyTitle, checkedAnyTitle: res.checkedAnyTitle || res.hasAnyTitle, absentIds, untitledCheckedIds, data: res.data, lastFullReadAt: now, ...(res.maxLastModifiedTime !== undefined ? { maxLastModifiedTime: res.maxLastModifiedTime } : {}) };
    }
    if (nextEntry.hasAnyTitle) lruSet(agyDbHasAnyTitleCache, dbPath, true, AGY_META_CACHE_MAX);
    else if (res.checkedAnyTitle) agyDbHasAnyTitleCache.delete(dbPath);
    lruSet(agySummariesDbCache, dbPath, nextEntry, AGY_META_CACHE_MAX);
    return { data: nextEntry.data, hasAnyTitle: nextEntry.hasAnyTitle };
  } catch {
    return cached ? { data: cached.data, hasAnyTitle: cached.hasAnyTitle } : empty;
  }
}

async function readAgyAnnotationIds(rootDir: string): Promise<Set<string>> {
  const annDir = path.join(rootDir, 'annotations');
  let dirSt: fsSync.Stats;
  try { dirSt = await fs.stat(annDir); } catch { agyAnnotationsCache.delete(annDir); return new Set(); }
  const sig = `${dirSt.mtimeMs}:${dirSt.ctimeMs}:${dirSt.size}`;
  const cached = agyAnnotationsCache.get(annDir);
  if (cached && cached.sig === sig) return cached.data;
  try {
    const ids = new Set((await fs.readdir(annDir)).filter((n) => n.endsWith('.pbtxt')).map((n) => n.slice(0, -6)));
    lruSet(agyAnnotationsCache, annDir, { sig, data: ids }, AGY_META_CACHE_MAX);
    return ids;
  } catch { return cached?.data ?? new Set(); }
}

export async function findAgyFiles(userHome: string): Promise<TranscriptFile[]> {
  const roots = [
    { rootDir: path.join(userHome, '.gemini', 'antigravity-cli'), agyCli: true },
    { rootDir: path.join(userHome, '.gemini', 'antigravity'), agyCli: false },
  ];
  const metaPerRoot = await Promise.all(roots.map(async (r) => {
    const base = path.join(r.rootDir, 'brain');
    const dirs = (await fs.readdir(base, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const stats = new Map<string, { mtimeMs: number; size: number; birthtimeMs?: number; fp: string }>();
    const ann = await readAgyAnnotationIds(r.rootDir);
    if (dirs.length) {
      await runPool(dirs, 24, async (d) => {
        const fp = path.join(base, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        const st = await statFile(fp);
        if (st) stats.set(d.name, { ...st, fp });
      });
    }
    const transcriptIds = [...stats.keys()];
    if (!transcriptIds.length) return { ...r, base, dirs, stats, ann, dbMeta: new Map<string, AgyDbSummary>(), dbHasAnyTitle: false };
    const recentCutoff = Date.now() - AGY_UNTITLED_RECHECK_WINDOW_MS;
    const recentIds = new Set([...stats.entries()].filter(([, st]) => st.mtimeMs >= recentCutoff).map(([name]) => name));
    const dbRes = await readAgySummariesDb(path.join(r.rootDir, 'conversation_summaries.db'), transcriptIds, { checkAnyTitle: ann.size === 0, recheckUntitledIds: recentIds });
    return { ...r, base, dirs, stats, ann, dbMeta: dbRes.data, dbHasAnyTitle: dbRes.hasAnyTitle };
  }));
  const allAnnotated = new Set<string>();
  for (const m of metaPerRoot) {
    for (const id of m.ann) allAnnotated.add(id);
    for (const [id, info] of m.dbMeta) if (info.hasTitle) allAnnotated.add(id);
  }
  const byId = new Map<string, TranscriptFile>();
  for (const { base, dirs, stats, agyCli, ann, dbMeta, dbHasAnyTitle } of metaPerRoot) {
    if (!stats.size) continue;
    const rootHasAnnotationSignal = ann.size > 0 || dbHasAnyTitle;
    const children = new Map<string, { parent: string; role: string; workspace?: string; spawnStep?: number }>();
    await runPool(dirs, 24, async (d) => {
      const sub = path.join(base, d.name, '.system_generated', 'subagents');
      for (const n of await fs.readdir(sub).catch(() => [] as string[])) {
        if (!n.endsWith('.json')) continue;
        const j = await readJsonFile<{ conversationId?: unknown; subagentDescriptor?: { role?: unknown; typeName?: unknown }; workspaceUris?: unknown; spawnStepIndex?: unknown }>(path.join(sub, n));
        if (!j) continue;
        const child = typeof j.conversationId === 'string' ? j.conversationId : n.slice(0, -5);
        const ws = Array.isArray(j.workspaceUris) && typeof j.workspaceUris[0] === 'string' && j.workspaceUris[0].startsWith('file://') ? parseFileUri(j.workspaceUris[0]) : undefined;
        const role = typeof j.subagentDescriptor?.role === 'string' ? j.subagentDescriptor.role : typeof j.subagentDescriptor?.typeName === 'string' ? j.subagentDescriptor.typeName : 'subagent';
        children.set(child, { parent: d.name, role: role.slice(0, 80), ...(ws ? { workspace: ws } : {}), ...(typeof j.spawnStepIndex === 'number' ? { spawnStep: j.spawnStepIndex } : {}) });
      }
    });
    const workspaceOfParent = new Map<string, string>();
    for (const c of children.values()) if (c.workspace && !workspaceOfParent.has(c.parent)) workspaceOfParent.set(c.parent, c.workspace);
    for (const [name, st] of stats) {
      const id = `agy:${name}`;
      const prev = byId.get(id);
      if (prev && prev.mtimeMs >= st.mtimeMs) continue;
      const c = children.get(name), dbInfo = dbMeta.get(name);
      const ws = c?.workspace ?? dbInfo?.workspace ?? workspaceOfParent.get(name);
      const dbParentId = dbInfo?.parentId && dbInfo.parentId !== name && stats.has(dbInfo.parentId) ? `agy:${dbInfo.parentId}` : undefined;
      const parentId = c ? `agy:${c.parent}` : dbParentId;
      byId.set(id, {
        kind: 'agy', id, filePath: st.fp, mtimeMs: st.mtimeMs, size: st.size,
        ...(st.birthtimeMs !== undefined ? { birthtimeMs: st.birthtimeMs } : {}), agyCli,
        ...(rootHasAnnotationSignal ? { agyAnnotated: allAnnotated.has(name) } : {}),
        ...(dbInfo?.source ? { agyDbSource: dbInfo.source } : {}),
        ...(parentId ? { parentId } : {}),
        ...(c ? { agentName: c.role, ...(c.spawnStep !== undefined ? { spawnStep: c.spawnStep } : {}) } : {}),
        ...(ws ? { workspace: ws } : {}),
      });
    }
  }
  return [...byId.values()];
}

export async function findClaudeSubagents(sessionFile: string): Promise<SubagentRef[]> {
  const dir = path.join(path.dirname(sessionFile), path.basename(sessionFile, '.jsonl'), 'subagents');
  const out: SubagentRef[] = [];
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    const m = /^agent-([A-Za-z0-9_-]{1,80})\.jsonl$/.exec(n);
    if (!m) continue;
    const fp = path.join(dir, n);
    const st = await statFile(fp);
    if (!st) continue;
    const meta = (await readJsonFile<{ description?: unknown; model?: unknown; finished?: unknown; toolUseId?: unknown; agentType?: unknown }>(path.join(dir, `agent-${m[1]}.meta.json`))) ?? {};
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

export type HeadlessReason = 'ax_headless' | 'ax_prompt' | 'claude_sdk' | 'claude_subprocess' | 'claude_sidechain' | 'codex_automated' | 'agy_print' | 'temp_workspace' | 'scratch_workspace' | 'headless_prompt';
type HeadlessFileInput = Pick<TranscriptFile, 'kind' | 'parentId' | 'workspace' | 'agyCli' | 'agyAnnotated' | 'agyDbSource' | 'sidechain'> & { id?: string; mtimeMs?: number; birthtimeMs?: number };

const isAgyUsageProbe = (f: HeadlessFileInput, s: ScanState, ws: string, userHome: string) =>
  s.firstUser.trim() === '/usage' && s.turnCount <= 2 && f.agyAnnotated !== true && Boolean(f.agyCli || isTempDir(ws, userHome));

const isInteractiveClaude = (ep: string | undefined) => ep === 'cli' || ep === 'claude-desktop' || ep === 'claude-vscode';

function isNonAgyTempWorkspace(f: HeadlessFileInput, s: ScanState, userHome: string): boolean {
  const studioHome = process.env.AX_STUDIO_HOME?.trim() || path.join(userHome, '.ax-devstudio');
  return f.kind !== 'agy' && Boolean(s.cwd) && (isTempDir(s.cwd, userHome) || s.cwd === studioHome || s.cwd.startsWith(studioHome + path.sep))
    && (f.kind === 'codex' ? s.entrypoint === 'codex_exec' : !isInteractiveClaude(s.entrypoint));
}

function isAgyInAnnotationGrace(f: Pick<HeadlessFileInput, 'birthtimeMs'>, s: ScanState, now = Date.now()): boolean {
  const startMs = parseMs(s.createdAt) ?? (typeof f.birthtimeMs === 'number' && Number.isFinite(f.birthtimeMs) && f.birthtimeMs > 0 ? f.birthtimeMs : undefined) ?? parseTranscriptTimestampMs(s);
  if (startMs === undefined) return s.working === true;
  const age = now - startMs;
  return age >= -60_000 && age < AGY_ANNOTATION_GRACE_MS;
}

export function isLlmCallsDuplicate(f: HeadlessFileInput, s: ScanState, userHome = os.homedir()): boolean {
  if (AX_PROMPT_PREFIXES.some((re) => re.test(s.firstUser))) return true;
  if (f.kind === 'claude' && (s.entrypoint ?? '').startsWith('sdk') && !s.sawHumanTurn) return true;
  if (f.kind === 'codex' && CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? '')) return true;
  if (isNonAgyTempWorkspace(f, s, userHome)) return true;
  if (f.kind === 'agy') {
    const ws = f.workspace || s.cwd || s.pathHint || '';
    if (isAgyAxTempWorkspace(ws, userHome) || isAgyUsageProbe(f, s, ws, userHome)) return true;
  }
  return false;
}

export function classifyHeadlessSession(f: HeadlessFileInput, s: ScanState, userHome = os.homedir(), now = Date.now()): HeadlessReason | null {
  if (f.kind === 'agy') {
    const ws = f.workspace || s.cwd || s.pathHint || '';
    if (AX_HEADLESS_MARKER_RE.test(s.firstUser) || isAgyAxTempWorkspace(ws, userHome) || isAgyUsageProbe(f, s, ws, userHome)) return 'ax_headless';
  }
  if (AX_PROMPT_PREFIXES.some((re) => re.test(s.firstUser))) return 'ax_prompt';
  if (f.kind === 'claude' && (s.entrypoint ?? '').startsWith('sdk') && !s.sawHumanTurn) return 'claude_sdk';
  if (f.kind === 'codex' && CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? '')) return 'codex_automated';
  if (isNonAgyTempWorkspace(f, s, userHome)) return 'temp_workspace';
  if (f.kind === 'claude') {
    if (f.sidechain || s.sidechain) return 'claude_sidechain';
    if (!s.sawHumanTurn && (s.derivedSubprocess || s.entrypointInherited || s.sawSdkTurn)) return 'claude_subprocess';
  }
  if (f.kind === 'agy' && f.agyAnnotated === false && (f.agyCli || f.agyDbSource === 'CORTEX_TRAJECTORY_SOURCE_CLI') && !isAgyInAnnotationGrace(f, s, now)) {
    return 'agy_print';
  }
  const effectiveCwd = s.cwd || f.workspace || (f.kind === 'agy' ? s.pathHint : '');
  if (effectiveCwd && isScratchDir(effectiveCwd, userHome)) return 'scratch_workspace';
  const agyWorkspace = s.cwd || f.workspace || '';
  if (f.kind === 'agy' && agyWorkspace && isTempDir(agyWorkspace, userHome) && (f.agyAnnotated === false || (f.agyAnnotated === undefined && s.turnCount <= 2))) {
    return 'temp_workspace';
  }
  if (!s.sawHumanTurn && matchesHeadlessPromptPrefix(s.firstUser)) {
    const inTempOrScratch = Boolean(effectiveCwd && (isTempDir(effectiveCwd, userHome) || isScratchDir(effectiveCwd, userHome)));
    const maybeInteractive = !inTempOrScratch && ((f.kind === 'claude' && isInteractiveClaude(s.entrypoint)) || (f.kind === 'agy' && (!f.agyCli || f.agyAnnotated === true)) || (f.kind === 'codex' && !CODEX_AGENT_ORIGINATORS.has(s.entrypoint ?? '')));
    if (!maybeInteractive || s.turnCount <= 2) return 'headless_prompt';
  }
  return null;
}

export const isHeadlessSession = (f: HeadlessFileInput, s: ScanState, userHome = os.homedir(), now = Date.now()): boolean =>
  classifyHeadlessSession(f, s, userHome, now) !== null;

async function feedFileRange(b: TurnBuilder, filePath: string, from: number, to: number, stop?: (s: ScanState) => boolean): Promise<number> {
  const fh = await fs.open(filePath, 'r');
  try {
    let pos = from, carry = Buffer.alloc(0), consumed = from, headPending = Boolean(stop);
    while (pos < to) {
      const len = Math.min(headPending ? FIRST_CHUNK : READ_CHUNK, to - pos);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const lastNl = data.lastIndexOf(0x0a);
      if (lastNl < 0) { carry = data; continue; }
      feedLines(b, data.subarray(0, lastNl + 1).toString('utf8'));
      consumed = pos - bytesRead - carry.length + lastNl + 1;
      carry = Buffer.from(data.subarray(lastNl + 1));
      if (stop?.(b.state)) { b.state.partial = true; return to; }
      headPending = false;
    }
    if (carry.length) {
      const tail = carry.toString('utf8').trim();
      try { JSON.parse(tail); feedLines(b, tail); consumed = to; } catch { /* partial line */ }
    }
    return consumed;
  } finally { await fh.close(); }
}

interface CacheEntry { size: number; mtimeMs: number; offset: number; state: ScanState }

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
    const raw = await readJsonFile<{ v?: number; entries?: Record<string, CacheEntry> }>(this.file);
    if (raw?.v === CACHE_VERSION && raw.entries) for (const [k, v] of Object.entries(raw.entries)) this.entries.set(k, v);
  }

  async flush(): Promise<void> {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    await writeJsonAtomic(this.file, { v: CACHE_VERSION, entries: Object.fromEntries(this.entries) }).catch(() => undefined);
  }

  async summarize(f: TranscriptFile): Promise<ScanState> {
    await this.load();
    const hit = this.entries.get(f.filePath);
    if (hit && hit.size === f.size && hit.mtimeMs === f.mtimeMs) return hit.state;
    let state: ScanState, from = 0;
    if (hit && f.size >= hit.offset && f.size > hit.size) { state = structuredClone(hit.state); from = hit.offset; }
    else { state = emptyState(f.kind, f.id.slice(f.id.indexOf(':') + 1)); if (f.sidechain) state.sidechain = true; }
    const b = new TurnBuilder(state, false);
    const stop = from === 0 && f.kind === 'codex' ? (s: ScanState) => s.entrypoint === 'codex_exec' && isTempDir(s.cwd, this.userHome) : undefined;
    const offset = await feedFileRange(b, f.filePath, from, f.size, stop).catch(() => from);
    this.entries.set(f.filePath, { size: f.size, mtimeMs: f.mtimeMs, offset, state: b.state });
    this.dirty = true;
    if (this.file && !this.saveTimer) {
      this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.flush(); }, 2000);
      this.saveTimer.unref?.();
    }
    return b.state;
  }

  async transcript(f: TranscriptFile): Promise<{ state: ScanState; turns: DevTurn[] }> {
    const hit = this.details.get(f.filePath);
    if (hit && hit.size === f.size && hit.mtimeMs === f.mtimeMs) { lruSet(this.details, f.filePath, hit, 6); return hit; }
    const st0 = emptyState(f.kind, f.id.slice(f.id.indexOf(':') + 1));
    if (f.sidechain) st0.sidechain = true;
    const b = new TurnBuilder(st0, true);
    await feedFileRange(b, f.filePath, 0, f.size).catch(() => 0);
    b.finish();
    const value = { size: f.size, mtimeMs: f.mtimeMs, turns: b.turns ?? [], state: b.state };
    lruSet(this.details, f.filePath, value, 6);
    return value;
  }

  prune(keep: Set<string>): void {
    for (const k of [...this.entries.keys()]) if (!keep.has(k)) { this.entries.delete(k); this.dirty = true; }
  }
}

const gitRootCache = new Map<string, string>();

export function repoRootOf(p: string, userHome = os.homedir()): string {
  if (!p) return '';
  const cached = gitRootCache.get(p);
  if (cached !== undefined) return cached;
  let dir = path.dirname(p), found = '';
  for (let i = 0; i < 12 && dir.length > 1; i++) {
    if (fsSync.existsSync(path.join(dir, '.git'))) { found = dir; break; }
    dir = path.dirname(dir);
  }
  const ok = found && !BLOCKED_PATH_FRAGMENTS.some((f) => found.includes(f)) && found !== userHome ? found : '';
  lruSet(gitRootCache, p, ok, 2000);
  return ok;
}

const SOURCE_OF: Record<TranscriptKind, DevSessionSource> = { claude: 'claude-code', codex: 'codex', agy: 'antigravity' };
const FALLBACK_TITLE: Record<TranscriptKind, string> = { claude: 'Claude Code 세션', codex: 'Codex 세션', agy: 'Antigravity 세션' };
const DEFAULT_MODEL: Record<TranscriptKind, string> = { claude: 'claude:opus', codex: 'codex:default', agy: 'agy:gemini-4-neon-high' };

export function hiddenFromList(s: Pick<DevSessionSummary, 'source' | 'status' | 'updatedAt' | 'queue' | 'waiting' | 'projectMain'>, desktop: { archivedAt?: number } | undefined, now = Date.now()): boolean {
  if (s.source === 'studio' || s.status !== 'idle' || s.queue?.length || s.waiting || s.projectMain) return false;
  const updated = Date.parse(s.updatedAt);
  if (desktop) return desktop.archivedAt !== undefined && !(Number.isFinite(updated) && desktop.archivedAt > 0 && updated > desktop.archivedAt);
  return Number.isFinite(updated) && now - updated > STALE_MIRROR_MS;
}

const parseTranscriptTimestampMs = (s: Partial<Pick<ScanState, 'lastEntryAt' | 'updatedAt'>> | null | undefined) => parseMs(s?.lastEntryAt) ?? parseMs(s?.updatedAt);
export const transcriptActivityMs = (f: Pick<TranscriptFile, 'mtimeMs'>, s: Partial<Pick<ScanState, 'lastEntryAt' | 'updatedAt'>> | null | undefined): number => parseTranscriptTimestampMs(s) ?? f.mtimeMs;
export const externalStatus = (f: Pick<TranscriptFile, 'mtimeMs'>, s: Partial<Pick<ScanState, 'working' | 'lastEntryAt' | 'updatedAt'>>, now = Date.now()): DevSessionSummary['status'] =>
  s.working === true && now - transcriptActivityMs(f, s) < EXTERNAL_RUNNING_MS ? 'running' : 'idle';
export const subagentStatus = (ref: Pick<SubagentRef, 'file' | 'finished'>, s: Partial<Pick<ScanState, 'working' | 'continuedIn' | 'lastEntryAt' | 'updatedAt'>> | null | undefined, now = Date.now()): DevSubagent['status'] =>
  ref.finished === true || s?.continuedIn || s?.working === false ? 'idle' : now - transcriptActivityMs(ref.file, s) < SUBAGENT_RUNNING_MS ? 'running' : 'idle';

export function externalSummary(f: TranscriptFile, s: ScanState, userHome = os.homedir(), opts: { headless?: boolean; now?: number } = {}): DevSessionSummary {
  const repoPath = s.cwd || (f.kind === 'agy' ? (f.workspace ?? repoRootOf(s.pathHint, userHome)) : '');
  const ident = repoIdentity(repoPath);
  const model = s.model || DEFAULT_MODEL[f.kind];
  const continuedIn = s.continuedIn ? (s.continuedIn.includes(':') ? s.continuedIn : `${f.kind}:${s.continuedIn}`) : undefined;
  const now = opts.now ?? Date.now();
  return {
    id: f.id, source: SOURCE_OF[f.kind], title: titleOf(s, FALLBACK_TITLE[f.kind]),
    repoName: ident.repoName || (f.kind === 'agy' ? 'Antigravity' : f.kind === 'codex' ? 'Codex' : 'Claude Code'), repoPath,
    ...(s.remote ? { repoRemote: cleanRemote(s.remote) } : {}), ...(s.branch ? { branch: s.branch } : {}),
    model, participants: [model], status: externalStatus(f, s, now),
    updatedAt: s.updatedAt || s.lastEntryAt || new Date(f.mtimeMs).toISOString(),
    ...(s.createdAt ? { createdAt: s.createdAt } : {}), turnCount: s.turnCount, lastLine: s.lastLine,
    ...(ident.worktree ? { worktree: true } : {}), ...(continuedIn ? { continuedIn } : {}),
    headless: opts.headless ?? (isLlmCallsDuplicate(f, s, userHome) || isHeadlessSession(f, s, userHome, now)), deletable: false,
  };
}

export interface SubagentRef { file: TranscriptFile; title: string; model?: string; finished?: boolean; toolUseId?: string }
export interface ExternalUsageItem {
  usageId?: string; sessionId: string; sourceSessionId?: string; title: string; vendor: Vendor;
  model: string; cwd: string; updatedAt: string; turns?: number; bucketed?: boolean; usage: DevTurnUsage;
}

export const formatUsageBucketId = (fileId: string, bucketKey: string): string => `${fileId}:${bucketKey}`;
export const isHourlyBucketUsageId = (id: string): boolean => /:\d{4}-\d{2}-\d{2}T\d{2}\|/.test(id);

const hasTokens = (u: Partial<DevTurnUsage> | undefined) =>
  Boolean(u && ((u.inputTokens ?? 0) > 0 || (u.outputTokens ?? 0) > 0 || (u.cacheReadTokens ?? 0) > 0 || (u.cacheWriteTokens ?? 0) > 0));

function usageItemsFromState(opts: { fileId: string; sessionId: string; title: string; vendor: Vendor; fallbackModel: string; cwd: string; fallbackAt: string; state: ScanState }): ExternalUsageItem[] {
  const base = {
    sessionId: opts.sessionId, ...(opts.fileId !== opts.sessionId ? { sourceSessionId: opts.fileId } : {}),
    title: opts.title, vendor: opts.vendor, cwd: opts.cwd,
  };
  const makeUsage = (i: number, o: number, cr: number, cw: number, re: number): DevTurnUsage => ({
    inputTokens: i, outputTokens: o, ...(cr > 0 ? { cacheReadTokens: cr } : {}), ...(cw > 0 ? { cacheWriteTokens: cw } : {}), ...(re > 0 ? { reasoningTokens: re } : {}),
  });
  const buckets = opts.state.usageBuckets ? Object.entries(opts.state.usageBuckets) : [];
  if (buckets.length > 0) {
    const out: ExternalUsageItem[] = [];
    let bIn = 0, bOut = 0, bCr = 0, bCw = 0, bRe = 0;
    for (const [key, b] of buckets) {
      if (!hasTokens(b)) continue;
      bIn += b.inputTokens; bOut += b.outputTokens; bCr += b.cacheReadTokens; bCw += b.cacheWriteTokens; bRe += b.reasoningTokens;
      out.push({ ...base, usageId: formatUsageBucketId(opts.fileId, key), model: b.model || opts.fallbackModel, updatedAt: b.at || opts.fallbackAt, turns: Math.max(1, b.turns || 1), bucketed: true, usage: makeUsage(b.inputTokens, b.outputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.reasoningTokens) });
    }
    if (out.length > 0) {
      const u = opts.state.usage;
      if (u) {
        const rem = makeUsage(Math.max(0, (u.inputTokens ?? 0) - bIn), Math.max(0, (u.outputTokens ?? 0) - bOut), Math.max(0, (u.cacheReadTokens ?? 0) - bCr), Math.max(0, (u.cacheWriteTokens ?? 0) - bCw), Math.max(0, (u.reasoningTokens ?? 0) - bRe));
        if (hasTokens(rem)) out.push({ ...base, usageId: `${opts.fileId}:unbucketed`, model: opts.fallbackModel, updatedAt: opts.fallbackAt, bucketed: false, usage: rem });
      }
      return out;
    }
  }
  const u = opts.state.usage;
  return hasTokens(u) ? [{ ...base, usageId: opts.fileId, model: opts.fallbackModel, updatedAt: opts.fallbackAt, bucketed: false, usage: { ...u! } }] : [];
}

export class ExternalScanner {
  readonly cache: TranscriptCache;
  private index = new Map<string, TranscriptFile>();
  private children = new Map<string, SubagentRef[]>();
  private internal = new Set<string>();
  private usageItems: ExternalUsageItem[] = [];
  private inflight: Promise<DevSessionSummary[]> | null = null;
  private last: { at: number; value: DevSessionSummary[] } | null = null;
  private readonly desktop: DesktopLinks;
  private desktopSessions = new Map<string, number | undefined>();

  constructor(private readonly userHome: string, cacheFile?: string, private readonly ttlMs = 4000) {
    this.cache = new TranscriptCache(cacheFile, userHome);
    this.desktop = new DesktopLinks(desktopSessionsDir(userHome));
  }

  async files(): Promise<TranscriptFile[]> {
    return (await Promise.all([findClaudeFiles(this.userHome), findCodexFiles(this.userHome), findAgyFiles(this.userHome)])).flat();
  }

  async list(opts: { includeInternal?: boolean } = {}): Promise<DevSessionSummary[]> {
    const all = await this.listAll();
    return opts.includeInternal ? all : all.filter((x) => !this.internal.has(x.id));
  }

  async remoteUrl(id: string): Promise<string | undefined> {
    return id.startsWith('claude:') ? (await this.listAll()).find((x) => x.id === id)?.remoteUrl : undefined;
  }

  isInternal(id: string): boolean { return this.internal.has(id); }

  async usageSummaries(since: Date, until: Date): Promise<ExternalUsageItem[]> {
    await this.listAll();
    const [sinceMs, untilMs] = [since.getTime(), until.getTime()];
    return this.usageItems.filter((item) => { const ms = Date.parse(item.updatedAt); return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs; });
  }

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
      const index = new Map<string, TranscriptFile>(), children = new Map<string, SubagentRef[]>(), internal = new Set<string>(), llmDupIds = new Set<string>(), parentOf = new Map<string, string>(), summaryById = new Map<string, DevSessionSummary>();
      const usageItems: ExternalUsageItem[] = [], subUsagePending: { file: TranscriptFile; parent: string; state: ScanState }[] = [];
      const summaries = await runPool(files, 12, async (f) => {
        index.set(f.id, f);
        const st = await this.cache.summarize(f);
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
        if (!llmDup) usageItems.push(...usageItemsFromState({ fileId: f.id, sessionId: f.id, title: summary.title, vendor: f.kind, fallbackModel: summary.model, cwd: summary.repoPath, fallbackAt: summary.updatedAt, state: st }));
        return summary;
      });
      for (const sub of subUsagePending) {
        let rootParent = sub.parent;
        const visited = new Set<string>([rootParent]);
        while (parentOf.has(rootParent)) { const next = parentOf.get(rootParent)!; if (visited.has(next)) break; visited.add(next); rootParent = next; }
        if (llmDupIds.has(rootParent) || isLlmCallsDuplicate(sub.file, sub.state, this.userHome)) continue;
        const parentSum = summaryById.get(rootParent), subSum = externalSummary(sub.file, sub.state, this.userHome);
        usageItems.push(...usageItemsFromState({ fileId: sub.file.id, sessionId: rootParent, title: parentSum?.title || subSum.title, vendor: sub.file.kind, fallbackModel: subSum.model, cwd: parentSum?.repoPath || subSum.repoPath, fallbackAt: subSum.updatedAt, state: sub.state }));
      }
      this.index = index; this.children = children; this.internal = internal; this.usageItems = usageItems;
      this.cache.prune(new Set(files.map((f) => f.filePath)));
      const value = summaries.filter((s): s is DevSessionSummary => s !== null);
      const { parents, remote, desktop } = await this.desktop.read().catch(() => ({ parents: new Map<string, string>(), remote: new Map<string, string>(), desktop: new Map<string, number | undefined>() }));
      this.desktopSessions = desktop;
      const listed = new Set(value.map((s) => s.id));
      for (const s of value) {
        const cli = s.source === 'claude-code' ? s.id.slice('claude:'.length) : '';
        const parent = cli ? parents.get(cli) : undefined;
        if (parent && listed.has(`claude:${parent}`)) s.parentId = `claude:${parent}`;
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
    if (!f) { await this.listAll(); f = this.index.get(id); }
    if (!f) return undefined;
    const st = await statFile(f.filePath);
    if (!st) return undefined;
    if (f.kind !== 'agy') { const u = { ...f, ...st }; this.index.set(id, u); return u; }
    const convId = f.id.slice('agy:'.length);
    const ownRoot = path.join(this.userHome, '.gemini', f.agyCli ? 'antigravity-cli' : 'antigravity');
    const otherRoot = path.join(this.userHome, '.gemini', f.agyCli ? 'antigravity' : 'antigravity-cli');
    const [ownAnn, otherAnn] = await Promise.all([readAgyAnnotationIds(ownRoot), readAgyAnnotationIds(otherRoot)]);
    let directOwn = false, directOther = false;
    if (!ownAnn.has(convId) && !otherAnn.has(convId)) {
      const [ownSt, otherSt] = await Promise.all([statFile(path.join(ownRoot, 'annotations', `${convId}.pbtxt`)), statFile(path.join(otherRoot, 'annotations', `${convId}.pbtxt`))]);
      if (ownSt) { directOwn = true; agyAnnotationsCache.delete(path.join(ownRoot, 'annotations')); }
      if (otherSt) { directOther = true; agyAnnotationsCache.delete(path.join(otherRoot, 'annotations')); }
    }
    const alreadyPbtxt = ownAnn.has(convId) || otherAnn.has(convId) || directOwn || directOther;
    const ownDbPath = path.join(ownRoot, 'conversation_summaries.db');
    const ownHasAnnSignal = ownAnn.size > 0 || directOwn;
    const [ownDb, otherDb] = await Promise.all([
      readAgySummariesDb(ownDbPath, [convId], { checkAnyTitle: !ownHasAnnSignal && agyDbHasAnyTitleCache.get(ownDbPath) !== true }),
      alreadyPbtxt ? Promise.resolve({ data: new Map<string, AgyDbSummary>(), hasAnyTitle: false }) : readAgySummariesDb(path.join(otherRoot, 'conversation_summaries.db'), [convId], { checkAnyTitle: false }),
    ]);
    const ownInfo = ownDb.data.get(convId), otherInfo = otherDb.data.get(convId);
    const rootHasAnn = ownHasAnnSignal || ownDb.hasAnyTitle || agyDbHasAnyTitleCache.get(ownDbPath) === true;
    const agyAnnotated = rootHasAnn ? (alreadyPbtxt || Boolean(ownInfo?.hasTitle || otherInfo?.hasTitle)) : undefined;
    const updated: TranscriptFile = { ...f, ...st, ...(ownInfo?.source ?? f.agyDbSource ? { agyDbSource: ownInfo?.source ?? f.agyDbSource } : {}), ...(f.workspace ?? ownInfo?.workspace ? { workspace: f.workspace ?? ownInfo?.workspace } : {}) };
    if (agyAnnotated !== undefined) updated.agyAnnotated = agyAnnotated; else delete updated.agyAnnotated;
    this.index.set(id, updated);
    return updated;
  }

  async transcript(id: string): Promise<{ file: TranscriptFile; state: ScanState; turns: DevTurn[] } | null> {
    const f = await this.fileOf(id);
    return f ? { file: f, ...(await this.cache.transcript(f)) } : null;
  }

  async subagentRefs(parentId: string): Promise<SubagentRef[]> {
    if (parentId.startsWith('claude:')) { const f = await this.fileOf(parentId); return f ? findClaudeSubagents(f.filePath) : []; }
    await this.listAll();
    const fresh = await Promise.all((this.children.get(parentId) ?? []).map(async (r) => { const st = await statFile(r.file.filePath); return st ? { ...r, file: { ...r.file, ...st } } : null; }));
    return fresh.filter((r): r is SubagentRef => r !== null);
  }

  async subagents(parentId: string): Promise<DevSubagent[]> {
    const out = await runPool(await this.subagentRefs(parentId), 4, async (r) => {
      const st = await this.cache.summarize(r.file).catch(() => null);
      return {
        id: r.file.id.slice(r.file.id.indexOf(':') + 1), title: r.title,
        ...(r.model || st?.model ? { model: r.model ?? st!.model } : {}),
        status: subagentStatus(r, st), turnCount: st?.turnCount ?? 0, lastLine: st?.lastLine ?? '',
        updatedAt: st?.updatedAt || st?.lastEntryAt || new Date(r.file.mtimeMs).toISOString(),
      } as DevSubagent;
    });
    return out.sort((a, b) => ((a.updatedAt ?? '') < (b.updatedAt ?? '') ? -1 : 1));
  }

  async subagentTranscript(parentId: string, subId: string): Promise<{ ref: SubagentRef; state: ScanState; turns: DevTurn[] } | null> {
    const ref = (await this.subagentRefs(parentId)).find((r) => r.file.id.slice(r.file.id.indexOf(':') + 1) === subId);
    const st = ref ? await statFile(ref.file.filePath) : null;
    if (!ref || !st) return null;
    const file = { ...ref.file, ...st };
    return { ref: { ...ref, file }, ...(await this.cache.transcript(file)) };
  }

  invalidate(): void { this.last = null; }
}

export function mergeTurns(base: DevTurn[], overlay: DevTurn[], baseUpdatedAt: string): DevTurn[] {
  const dropped = (t: DevTurn) => Boolean(t.mirrored && t.status !== 'running' && baseUpdatedAt && !isNewerIso(t.at, baseUpdatedAt));
  const kept = overlay.filter((t) => !dropped(t));
  const marked = overlay.filter((t) => (t.fromReport || t.automated) && dropped(t));
  if (marked.length) {
    base = [...base];
    const used = new Set<number>();
    for (const r of marked) {
      const head = r.text.trim().slice(0, 200), since = Date.parse(r.at) - 1000;
      const i = base.findIndex((t, idx) => !used.has(idx) && t.role === 'user' && !(r.fromReport && t.fromReport) && !(r.automated && t.automated) && Date.parse(t.at) >= since && Boolean(head) && t.text.includes(head));
      if (i >= 0) { used.add(i); base[i] = { ...base[i]!, ...(r.fromReport ? { fromReport: true } : {}), ...(r.automated ? { automated: true } : {}) }; }
    }
  }
  if (!base.length) return kept;
  if (!kept.length) return base;
  return [...base, ...kept].map((t, i) => ({ t, i })).sort((a, b) => (a.t.at < b.t.at ? -1 : a.t.at > b.t.at ? 1 : a.i - b.i)).map((x) => x.t);
}

export function pageTurns<T>(turns: T[], before: number | undefined, limit: number): { turns: T[]; firstIndex: number; hasMore: boolean } {
  const end = before === undefined || !Number.isFinite(before) ? turns.length : Math.max(0, Math.min(turns.length, before));
  const start = Math.max(0, end - Math.max(1, limit));
  return { turns: turns.slice(start, end), firstIndex: start, hasMore: start > 0 };
}

export function storedOpenAsks(s: StoredStudioSession): DevOwnerAsk[] {
  const byId = new Map<string, DevOwnerAsk>();
  for (const t of s.turns) for (const a of t.ownerAsks ?? []) if (a.state === 'pending' && !byId.has(a.id)) byId.set(a.id, a);
  for (const a of s.ownerAsks ?? []) if (a.state === 'pending') byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => a.at.localeCompare(b.at));
}

function sharedStoredFields(s: StoredStudioSession): Partial<DevSessionSummary> {
  const openAsks = storedOpenAsks(s);
  const out: Partial<DevSessionSummary> = {};
  for (const k of ['parentId', 'unreadMessages', 'approvalMode', 'effort', 'clearedAt', 'copyOf', 'usageLimit', 'issueRef', 'fanoutId', 'projectId', 'feature', 'workerRole', 'recommendedTeam'] as const) {
    if (s[k]) (out as Record<string, unknown>)[k] = s[k];
  }
  for (const k of ['confined', 'prFeedback', 'background'] as const) if (s[k]) (out as Record<string, unknown>)[k] = true;
  if (s.queue?.length) out.queue = s.queue;
  if (isSessionResumable(s.turns, s.resumeAttempts)) out.resumable = true;
  if (s.autoOrchestrate !== undefined) out.autoOrchestrate = s.autoOrchestrate;
  if (openAsks.length) { out.openAsks = openAsks.length; out.latestAsk = openAsks.at(-1); }
  return out;
}

export function studioSummary(s: StoredStudioSession): DevSessionSummary {
  const last = [...s.turns].reverse().find((t) => t.text && t.role !== 'system');
  const ident = repoIdentity(s.repoPath);
  return {
    id: s.id, source: s.source, headless: false, title: s.title || '개발 세션',
    repoName: ident.repoName || (s.repoPath ? path.basename(s.repoPath) : '세션'), repoPath: s.repoPath,
    ...(s.branch ? { branch: s.branch } : {}), model: s.model, participants: s.participants?.length ? s.participants : [s.model],
    status: 'idle', updatedAt: s.updatedAt, createdAt: s.createdAt, turnCount: s.turns.length,
    lastLine: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 100),
    ...(s.worktree || ident.worktree ? { worktree: true } : {}),
    ...(s.collab ? { collab: publicCollab(s.collab)! } : {}),
    ...sharedStoredFields(s), deletable: true,
  };
}

export function overlaySummary(base: DevSessionSummary, o: StoredStudioSession): DevSessionSummary {
  const mine = studioSummary(o);
  const extra = o.turns.filter((t) => !(t.mirrored && t.status !== 'running' && !isNewerIso(t.at, base.updatedAt)));
  const collab = o.collab ? publicCollab(o.collab)! : undefined;
  let externalBaseline = o.collab?.updatedAt;
  for (const t of o.turns) if (t.mirrored && (!externalBaseline || isNewerIso(t.at, externalBaseline))) externalBaseline = t.at;
  const effectiveCollab = collab && collab.status === 'needs_owner' && collab.stage !== 'approval' && isNewerIso(base.updatedAt, externalBaseline)
    ? { ...collab, status: 'done' as const, detail: '외부 세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.', derived: true }
    : collab;
  return {
    ...base, headless: false, title: o.title || base.title,
    ...(o.repoPath ? { repoPath: o.repoPath, repoName: mine.repoName } : {}),
    model: o.model || base.model,
    participants: [...new Set([...(base.participants ?? []), ...(o.participants ?? [])])],
    updatedAt: isNewerIso(o.updatedAt, base.updatedAt) ? o.updatedAt : base.updatedAt,
    turnCount: base.turnCount + extra.length,
    lastLine: isNewerIso(o.updatedAt, base.updatedAt) && mine.lastLine ? mine.lastLine : base.lastLine,
    ...(effectiveCollab ? { collab: effectiveCollab } : {}),
    ...sharedStoredFields(o), deletable: false,
  };
}

export async function loadSessionDetail(
  axHome: string, sessionId: string,
  opts: { userHome?: string; liveStatus?: DevSessionSummary['status']; scanner?: ExternalScanner; before?: number; limit?: number } = {},
): Promise<DevSessionDetail | null> {
  const userHome = opts.userHome ?? os.homedir();
  const scanner = opts.scanner ?? new ExternalScanner(userHome);
  const overlay = await loadStudioSession(axHome, sessionId);
  const ext = sessionId.startsWith('studio:') ? null : await scanner.transcript(sessionId);
  if (!ext && !overlay) return null;
  const base = ext ? externalSummary(ext.file, ext.state, userHome) : null;
  const summary = base ? (overlay ? overlaySummary(base, overlay) : base) : studioSummary(overlay!);
  const turns = base ? mergeTurns(ext!.turns, overlay?.turns ?? [], base.updatedAt) : overlay!.turns;
  const snap = summary.repoPath ? await gitSnapshot(summary.repoPath) : { branch: '', dirtyCount: 0, status: '', diffStat: '', diff: '' };
  const page = pageTurns(turns, opts.before, opts.limit ?? 80);
  return {
    ...summary, branch: snap.branch || summary.branch || undefined, status: opts.liveStatus ?? 'idle',
    turnCount: turns.length, turns: page.turns, firstIndex: page.firstIndex, hasMore: page.hasMore,
    gitStatus: snap.status, gitDiffStat: snap.diffStat, gitDiff: snap.diff,
  };
}
