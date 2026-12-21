/** Optional per-repo worktree setup hooks (`.ax-worktree.json`) with canonical realpath confinement and SHA-256 hash trust. */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { readJsonFile, rec, writeJsonAtomic } from './internal/json-store.js';

const execFileAsync = promisify(execFile);

export const WORKTREE_CONFIG_FILE = '.ax-worktree.json';
const TRUSTED_CONFIGS_FILE = 'trusted-worktree-configs.json';
const MAX_CONFIG_BYTES = 16_384;
const COMMAND_TIMEOUT_MS = 120_000;

const FORBIDDEN_COPY_RE = /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|\.git(?:\/|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const SHELL_META_RE = /[;&|`$<>\\\r\n]/;
const ALLOWED_SETUP_BIN = new Set(['npm', 'pnpm', 'yarn', 'bun', 'uv', 'pip', 'pip3', 'poetry', 'bundle', 'pod', 'swift', 'xcodegen', 'go', 'cargo']);
const JS_PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ALLOWED_SETUP_SUB = new Set(['install', 'ci', 'i', 'generate', 'fetch', 'sync', 'bootstrap', 'setup', 'build', 'prepare', 'package']);
const FORBIDDEN_SETUP_ARG_RE = /^(?:--no-ignore-scripts|--ignore-scripts=(?:false|0)|--eval|-e|-c|--command|--script-shell(?:=.*)?|--pre|--post)$/i;

const WorktreeSetupSchema = z.strictObject({
  copyFiles: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  cowClonePaths: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  symlinks: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  commands: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
});

export type WorktreeSetupConfig = z.output<typeof WorktreeSetupSchema>;
export interface WorktreeSetupResult { copied: string[]; cowCloned: string[]; symlinked: string[]; commandsRun: string[]; warnings: string[] }
export type SetupCommandRunner = (bin: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<void>;

export interface BuildWorktreeEnvOptions {
  repoRoot: string;
  worktreePath: string;
  workspaceName?: string;
  sessionId?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

/** Deterministic port offset in `0..999` derived from workspace/session identity. */
export function worktreePortOffset(seed: string): number {
  const digest = crypto.createHash('sha256').update(seed).digest();
  return digest.readUInt32BE(0) % 1000;
}

/** Standardized per-worktree environment variables injected into setup commands and agents. */
export function buildWorktreeEnv(opts: BuildWorktreeEnvOptions): NodeJS.ProcessEnv {
  const rootPath = path.resolve(opts.repoRoot);
  const worktreePath = path.resolve(opts.worktreePath);
  const workspaceName = opts.workspaceName?.trim() || path.basename(worktreePath);
  const sessionId = opts.sessionId?.trim() || '';
  const portOffset = worktreePortOffset(sessionId || workspaceName || worktreePath);
  return {
    ...(opts.baseEnv ?? process.env),
    LATTE_ROOT_PATH: rootPath,
    LATTE_WORKTREE_PATH: worktreePath,
    LATTE_WORKSPACE_NAME: workspaceName,
    LATTE_SESSION_ID: sessionId,
    LATTE_PORT_OFFSET: String(portOffset),
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** Clones a directory or file using APFS CoW (`cp -c -R`) on darwin, falling back to regular copy. */
export async function cowClonePath(realSrc: string, dst: string, isDir: boolean): Promise<'cow' | 'copy'> {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('cp', ['-c', '-R', '--', realSrc, dst], { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
      return 'cow';
    } catch {
      await fs.rm(dst, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (isDir) await fs.cp(realSrc, dst, { recursive: true, verbatimSymlinks: true });
  else await fs.copyFile(realSrc, dst);
  return 'copy';
}

const defaultRunner: SetupCommandRunner = async (bin, args, cwd, timeoutMs, env) => {
  await execFileAsync(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) });
};
const isStrictlyInside = (child: string, root: string): boolean => child !== root && child.startsWith(root + path.sep);
const trustStoreFile = (axHome: string): string => path.join(axHome, 'dev-studio', TRUSTED_CONFIGS_FILE);

function resolveRealSync(p: string): string {
  const abs = path.resolve(p);
  try { return fsSync.realpathSync(abs); } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(resolveRealSync(parent), path.basename(abs));
  }
}

export const worktreeConfigHash = (raw: string | Buffer): string => crypto.createHash('sha256').update(raw).digest('hex');

export async function isWorktreeConfigTrusted(axHome: string, repoRoot: string, hash: string): Promise<boolean> {
  if (!axHome || !repoRoot || !hash) return false;
  return rec(await readJsonFile<unknown>(trustStoreFile(axHome)))[resolveRealSync(repoRoot)] === hash;
}

export async function trustWorktreeConfig(axHome: string, repoRoot: string, hash: string): Promise<void> {
  const file = trustStoreFile(axHome);
  const current: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec(await readJsonFile<unknown>(file)))) if (typeof v === 'string') current[k] = v;
  current[resolveRealSync(repoRoot)] = hash;
  await writeJsonAtomic(file, current, { pretty: true, unlinkOnError: true });
}

/** Resolves a relative path strictly inside canonical `realpath(root)`, rejecting traversal, symlink escapes, `.git`, and private keys. */
export function safeRelativePath(root: string, rel: string): string | null {
  const clean = rel.trim().replace(/^\/+/, '');
  if (!clean || path.isAbsolute(rel) || rel.includes('\0') || FORBIDDEN_COPY_RE.test(clean)) return null;
  const resolvedRoot = path.resolve(root), abs = path.resolve(resolvedRoot, clean);
  if (!isStrictlyInside(abs, resolvedRoot)) return null;
  const realRoot = resolveRealSync(resolvedRoot);
  if (!isStrictlyInside(resolveRealSync(abs), realRoot)) return null;
  const segs = path.relative(resolvedRoot, abs).split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]!);
    try {
      if (fsSync.lstatSync(cur).isSymbolicLink()) {
        const realCur = resolveRealSync(cur);
        if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) return null;
      }
    } catch { break; }
  }
  return abs;
}

/** Validates a setup command string and splits it into `[bin, ...args]`, enforcing `--ignore-scripts` for JS package managers. */
export function parseSafeSetupCommand(cmd: string): { bin: string; args: string[] } | null {
  const trimmed = cmd.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const [bin, sub, ...rest] = parts as [string, string, ...string[]];
  if (!ALLOWED_SETUP_BIN.has(bin) || !ALLOWED_SETUP_SUB.has(sub) || rest.some((a) => FORBIDDEN_SETUP_ARG_RE.test(a))) return null;
  const args = [sub, ...rest];
  if (JS_PKG_MANAGERS.has(bin) && !args.includes('--ignore-scripts')) args.push('--ignore-scripts');
  return { bin, args };
}

export async function loadWorktreeSetupConfig(repoRoot: string): Promise<{ config: WorktreeSetupConfig | null; hash?: string; warning?: string }> {
  const file = path.join(repoRoot, WORKTREE_CONFIG_FILE);
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { config: null };
    if (st.size > MAX_CONFIG_BYTES) return { config: null, warning: `${WORKTREE_CONFIG_FILE} too large (>${MAX_CONFIG_BYTES}B)` };
    const rawText = await fs.readFile(file, 'utf8');
    const parsed = WorktreeSetupSchema.safeParse(JSON.parse(rawText));
    return parsed.success ? { config: parsed.data, hash: worktreeConfigHash(rawText) } : { config: null, warning: `${WORKTREE_CONFIG_FILE} invalid schema` };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { config: null };
    return { config: null, warning: `${WORKTREE_CONFIG_FILE} unreadable: ${(e as Error).message}` };
  }
}

/** Applies `.ax-worktree.json` hooks from `repoRoot` onto `worktreePath` without throwing. */
export async function applyWorktreeSetup(opts: {
  repoRoot: string; worktreePath: string; allowCommands?: boolean; axHome?: string;
  trustedConfigHash?: string; isTrusted?: (repoRoot: string, configHash: string) => boolean | Promise<boolean>;
  runCommand?: SetupCommandRunner; timeoutMs?: number;
  sessionId?: string; workspaceName?: string; cowClonePaths?: string[];
}): Promise<WorktreeSetupResult> {
  const out: WorktreeSetupResult = { copied: [], cowCloned: [], symlinked: [], commandsRun: [], warnings: [] };
  const loaded = await loadWorktreeSetupConfig(opts.repoRoot);
  if (loaded.warning) out.warnings.push(loaded.warning);
  const cfg = loaded.config;
  const extraCow = opts.cowClonePaths ?? [];
  if (!cfg && !extraCow.length) return out;
  const realRepoRoot = resolveRealSync(opts.repoRoot);

  const transfer = async (kind: 'copy' | 'cow' | 'symlink', rel: string) => {
    const src = safeRelativePath(opts.repoRoot, rel), dst = safeRelativePath(opts.worktreePath, rel);
    if (!src || !dst) { out.warnings.push(`${kind} skipped (unsafe path): ${rel}`); return; }
    try {
      const st = await fs.lstat(src);
      if (kind === 'copy' && (st.isSymbolicLink() || !st.isFile())) { out.warnings.push(`copy skipped (not plain file): ${rel}`); return; }
      if (kind === 'cow' && (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()))) { out.warnings.push(`cow skipped (not file/directory): ${rel}`); return; }
      if (kind === 'symlink' && st.isSymbolicLink()) { out.warnings.push(`symlink skipped (source is symbolic link): ${rel}`); return; }
      const realSrc = await fs.realpath(src);
      if (!isStrictlyInside(realSrc, realRepoRoot)) { out.warnings.push(`${kind} skipped (realpath escape): ${rel}`); return; }
      if (await fs.lstat(dst).then(() => true, () => false)) return;
      await fs.mkdir(path.dirname(dst), { recursive: true });
      if (kind === 'copy') { await fs.copyFile(src, dst); out.copied.push(rel); }
      else if (kind === 'cow') { await cowClonePath(realSrc, dst, st.isDirectory()); out.cowCloned.push(rel); }
      else { await fs.symlink(realSrc, dst); out.symlinked.push(rel); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') out.warnings.push(`${kind} failed (${rel}): ${(e as Error).message}`);
    }
  };

  for (const rel of cfg?.copyFiles ?? []) await transfer('copy', rel);
  for (const rel of new Set([...(cfg?.cowClonePaths ?? []), ...extraCow])) await transfer('cow', rel);
  for (const rel of cfg?.symlinks ?? []) await transfer('symlink', rel);

  if (cfg?.commands.length) {
    const hash = loaded.hash ?? '';
    const trusted = opts.allowCommands === true && Boolean(hash) && (
      opts.trustedConfigHash === hash
      || (opts.isTrusted ? await Promise.resolve(opts.isTrusted(realRepoRoot, hash)).catch(() => false)
        : opts.axHome ? await isWorktreeConfigTrusted(opts.axHome, realRepoRoot, hash) : false)
    );
    if (!trusted) {
      out.warnings.push(`commands skipped (untrusted ${WORKTREE_CONFIG_FILE}; approve hash ${hash.slice(0, 12)} to enable)`);
    } else {
      const runner = opts.runCommand ?? defaultRunner, timeoutMs = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
      const env = buildWorktreeEnv({
        repoRoot: opts.repoRoot,
        worktreePath: opts.worktreePath,
        ...(opts.workspaceName ? { workspaceName: opts.workspaceName } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      });
      for (const rawCmd of cfg.commands) {
        const parsed = parseSafeSetupCommand(rawCmd);
        if (!parsed) { out.warnings.push(`command skipped (not allowlisted): ${rawCmd}`); continue; }
        try { await runner(parsed.bin, parsed.args, opts.worktreePath, timeoutMs, env); out.commandsRun.push(rawCmd); }
        catch (e) { out.warnings.push(`command failed (${rawCmd}): ${(e as Error).message.slice(0, 160)}`); }
      }
    }
  }
  return out;
}
