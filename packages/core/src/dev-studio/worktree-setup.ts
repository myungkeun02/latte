/**
 * Optional per-repo worktree setup hooks (`.ax-worktree.json`) run when `DevRunner.addWorktree()`
 * creates a new `.ax-worktrees/<slug>` checkout.
 *
 * Inspired by Orca's workspace setup config (`orca.yaml`, stablyai/orca MIT: src/shared/workspace-setup/).
 * Security guardrails:
 *   - `copyFiles` and `symlinks` must be relative paths resolving strictly inside canonical `realpath(repoRoot)` /
 *     `realpath(worktreePath)` (no `..` escape, no symlink traversal, no `.git` overwrite, never private keys).
 *   - `commands` are default-denied for untrusted repositories and require explicit per-repo SHA-256 config hash
 *     approval (`trustedConfigHash` / `isTrusted` / `<axHome>/dev-studio/trusted-worktree-configs.json`).
 *   - Arbitrary script runners (`make`, `npx`) are excluded from the allowlist, and JS package managers enforce
 *     `--ignore-scripts` so malicious `postinstall` hooks cannot execute automatically.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const WORKTREE_CONFIG_FILE = '.ax-worktree.json';
const TRUSTED_CONFIGS_FILE = 'trusted-worktree-configs.json';
const MAX_CONFIG_BYTES = 16_384;
const COMMAND_TIMEOUT_MS = 120_000;

/** Never copy SSH/TLS private keys or macOS keychain files into worktrees. */
const FORBIDDEN_COPY_RE = /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|\.git(?:\/|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

/**
 * Local dependency/codegen setup commands allowed in `.ax-worktree.json` without shell metacharacters.
 * Arbitrary script runners (`make`, `npx`) are deliberately excluded; JS package managers enforce `--ignore-scripts`.
 */
const SHELL_META_RE = /[;&|`$<>\\\r\n]/;
const ALLOWED_SETUP_BIN = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'uv', 'pip', 'pip3', 'poetry',
  'bundle', 'pod', 'swift', 'xcodegen', 'go', 'cargo',
]);
const JS_PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ALLOWED_SETUP_SUB = new Set([
  'install', 'ci', 'i', 'generate', 'fetch', 'sync', 'bootstrap', 'setup', 'build', 'prepare', 'package',
]);
const FORBIDDEN_SETUP_ARG_RE = /^(?:--no-ignore-scripts|--ignore-scripts=(?:false|0)|--eval|-e|-c|--command|--script-shell(?:=.*)?|--pre|--post)$/i;

const WorktreeSetupSchema = z.strictObject({
  /** Relative files to copy from primary repo into the new worktree (e.g. `.env.local`). */
  copyFiles: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  /** Relative files/dirs to symlink from primary repo into the new worktree (e.g. `node_modules`). */
  symlinks: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  /** Safe local bootstrap commands (argv-split, no shell) run inside the new worktree when repo config hash is trusted. */
  commands: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
});

export type WorktreeSetupConfig = z.output<typeof WorktreeSetupSchema>;

export interface WorktreeSetupResult {
  copied: string[];
  symlinked: string[];
  commandsRun: string[];
  warnings: string[];
}

export type SetupCommandRunner = (bin: string, args: string[], cwd: string, timeoutMs: number) => Promise<void>;

const defaultRunner: SetupCommandRunner = async (bin, args, cwd, timeoutMs) => {
  await execFileAsync(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
};

/** Resolves canonical realpath, walking up to the deepest existing ancestor for paths that do not exist yet. */
function resolveRealSync(p: string): string {
  const abs = path.resolve(p);
  try {
    return fsSync.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolveRealSync(parent), path.basename(abs));
  }
}

/** Computes a stable SHA-256 hex digest of raw `.ax-worktree.json` contents for per-repo trust approval. */
export function worktreeConfigHash(raw: string | Buffer): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function trustStoreFile(axHome: string): string {
  return path.join(axHome, 'dev-studio', TRUSTED_CONFIGS_FILE);
}

/** Checks whether `hash` has been explicitly approved for canonical `repoRoot` in `<axHome>/dev-studio/trusted-worktree-configs.json`. */
export async function isWorktreeConfigTrusted(axHome: string, repoRoot: string, hash: string): Promise<boolean> {
  if (!axHome || !repoRoot || !hash) return false;
  const canonicalRepo = resolveRealSync(repoRoot);
  try {
    const parsed = JSON.parse(await fs.readFile(trustStoreFile(axHome), 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return parsed[canonicalRepo] === hash;
  } catch {
    return false;
  }
}

/** Persists explicit per-repo SHA-256 config hash trust for `.ax-worktree.json` commands. */
export async function trustWorktreeConfig(axHome: string, repoRoot: string, hash: string): Promise<void> {
  const canonicalRepo = resolveRealSync(repoRoot);
  const file = trustStoreFile(axHome);
  let current: Record<string, string> = {};
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') current[k] = v;
      }
    }
  } catch { /* first entry */ }
  current[canonicalRepo] = hash;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * Resolves a relative path strictly inside canonical `realpath(root)`, returning null on traversal,
 * symlink escape through existing ancestor directories, `.git`, or forbidden keys.
 */
export function safeRelativePath(root: string, rel: string): string | null {
  const clean = rel.trim().replace(/^\/+/, '');
  if (!clean || path.isAbsolute(rel) || rel.includes('\0')) return null;
  if (FORBIDDEN_COPY_RE.test(clean)) return null;
  const resolvedRoot = path.resolve(root);
  const abs = path.resolve(resolvedRoot, clean);
  if (abs === resolvedRoot || !abs.startsWith(resolvedRoot + path.sep)) return null;
  const realRoot = resolveRealSync(resolvedRoot);
  const realAbs = resolveRealSync(abs);
  if (realAbs === realRoot || !realAbs.startsWith(realRoot + path.sep)) return null;
  // Also reject any intermediate existing directory symlink inside `root` that redirects outside `realRoot`.
  const relFromRoot = path.relative(resolvedRoot, abs);
  const segs = relFromRoot.split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = fsSync.lstatSync(cur);
      if (st.isSymbolicLink()) {
        const realCur = resolveRealSync(cur);
        if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) return null;
      }
    } catch {
      break;
    }
  }
  return abs;
}

/** Validates a setup command string and splits it into `[bin, ...args]`, or returns null if unsafe. */
export function parseSafeSetupCommand(cmd: string): { bin: string; args: string[] } | null {
  const trimmed = cmd.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const [bin, sub, ...rest] = parts as [string, string, ...string[]];
  if (!ALLOWED_SETUP_BIN.has(bin)) return null;
  if (!ALLOWED_SETUP_SUB.has(sub)) return null;
  if (rest.some((a) => FORBIDDEN_SETUP_ARG_RE.test(a))) return null;
  const args = [sub, ...rest];
  if (JS_PKG_MANAGERS.has(bin) && !args.includes('--ignore-scripts')) {
    args.push('--ignore-scripts');
  }
  return { bin, args };
}

/** Reads `<repoRoot>/.ax-worktree.json` if present and valid; returns null when absent. */
export async function loadWorktreeSetupConfig(
  repoRoot: string,
): Promise<{ config: WorktreeSetupConfig | null; hash?: string; warning?: string }> {
  const file = path.join(repoRoot, WORKTREE_CONFIG_FILE);
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { config: null };
    if (st.size > MAX_CONFIG_BYTES) return { config: null, warning: `${WORKTREE_CONFIG_FILE} too large (>${MAX_CONFIG_BYTES}B)` };
    const rawText = await fs.readFile(file, 'utf8');
    const hash = worktreeConfigHash(rawText);
    const raw = JSON.parse(rawText);
    const parsed = WorktreeSetupSchema.safeParse(raw);
    if (!parsed.success) return { config: null, warning: `${WORKTREE_CONFIG_FILE} invalid schema` };
    return { config: parsed.data, hash };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { config: null };
    return { config: null, warning: `${WORKTREE_CONFIG_FILE} unreadable: ${(e as Error).message}` };
  }
}

/**
 * Applies `.ax-worktree.json` hooks from `repoRoot` onto `worktreePath`.
 * Never throws; every skipped or failed step is recorded in `warnings`.
 * `commands` are default-denied unless `allowCommands: true` AND the exact config SHA-256 hash is trusted.
 */
export async function applyWorktreeSetup(opts: {
  repoRoot: string;
  worktreePath: string;
  /** Default false (deny automatic shell commands from untrusted repos). Even when true, requires explicit hash trust. */
  allowCommands?: boolean;
  /** Optional AX home directory for looking up `<axHome>/dev-studio/trusted-worktree-configs.json`. */
  axHome?: string;
  /** Optional explicitly approved SHA-256 config hash matching `<repoRoot>/.ax-worktree.json`. */
  trustedConfigHash?: string;
  /** Optional custom trust predicate `(canonicalRepoRoot, configHash) => boolean`. */
  isTrusted?: (repoRoot: string, configHash: string) => boolean | Promise<boolean>;
  runCommand?: SetupCommandRunner;
  timeoutMs?: number;
}): Promise<WorktreeSetupResult> {
  const out: WorktreeSetupResult = { copied: [], symlinked: [], commandsRun: [], warnings: [] };
  const loaded = await loadWorktreeSetupConfig(opts.repoRoot);
  if (loaded.warning) out.warnings.push(loaded.warning);
  if (!loaded.config) return out;
  const cfg = loaded.config;
  const realRepoRoot = resolveRealSync(opts.repoRoot);

  for (const rel of cfg.copyFiles) {
    const src = safeRelativePath(opts.repoRoot, rel);
    const dst = safeRelativePath(opts.worktreePath, rel);
    if (!src || !dst) {
      out.warnings.push(`copy skipped (unsafe path): ${rel}`);
      continue;
    }
    try {
      const st = await fs.lstat(src);
      if (st.isSymbolicLink() || !st.isFile()) {
        out.warnings.push(`copy skipped (not plain file): ${rel}`);
        continue;
      }
      const realSrc = await fs.realpath(src);
      if (realSrc === realRepoRoot || !realSrc.startsWith(realRepoRoot + path.sep)) {
        out.warnings.push(`copy skipped (realpath escape): ${rel}`);
        continue;
      }
      const dstExists = await fs.lstat(dst).then(() => true, () => false);
      if (dstExists) continue;
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
      out.copied.push(rel);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') out.warnings.push(`copy failed (${rel}): ${(e as Error).message}`);
    }
  }

  for (const rel of cfg.symlinks) {
    const src = safeRelativePath(opts.repoRoot, rel);
    const dst = safeRelativePath(opts.worktreePath, rel);
    if (!src || !dst) {
      out.warnings.push(`symlink skipped (unsafe path): ${rel}`);
      continue;
    }
    try {
      let srcStat: fsSync.Stats;
      try {
        srcStat = await fs.lstat(src);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw e;
      }
      if (srcStat.isSymbolicLink()) {
        out.warnings.push(`symlink skipped (source is symbolic link): ${rel}`);
        continue;
      }
      const realSrc = await fs.realpath(src);
      if (realSrc === realRepoRoot || !realSrc.startsWith(realRepoRoot + path.sep)) {
        out.warnings.push(`symlink skipped (realpath escape): ${rel}`);
        continue;
      }
      const dstExists = await fs.lstat(dst).then(() => true, () => false);
      if (dstExists) continue;
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.symlink(realSrc, dst);
      out.symlinked.push(rel);
    } catch (e) {
      out.warnings.push(`symlink failed (${rel}): ${(e as Error).message}`);
    }
  }

  if (cfg.commands.length) {
    const configHash = loaded.hash ?? '';
    let trusted = false;
    if (opts.allowCommands === true && configHash) {
      if (opts.trustedConfigHash && opts.trustedConfigHash === configHash) {
        trusted = true;
      } else if (opts.isTrusted) {
        trusted = await Promise.resolve(opts.isTrusted(realRepoRoot, configHash)).catch(() => false);
      } else if (opts.axHome) {
        trusted = await isWorktreeConfigTrusted(opts.axHome, realRepoRoot, configHash);
      }
    }
    if (!trusted) {
      out.warnings.push(`commands skipped (untrusted ${WORKTREE_CONFIG_FILE}; approve hash ${configHash.slice(0, 12)} to enable)`);
    } else {
      const runner = opts.runCommand ?? defaultRunner;
      const timeoutMs = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
      for (const rawCmd of cfg.commands) {
        const parsed = parseSafeSetupCommand(rawCmd);
        if (!parsed) {
          out.warnings.push(`command skipped (not allowlisted): ${rawCmd}`);
          continue;
        }
        try {
          await runner(parsed.bin, parsed.args, opts.worktreePath, timeoutMs);
          out.commandsRun.push(rawCmd);
        } catch (e) {
          out.warnings.push(`command failed (${rawCmd}): ${(e as Error).message.slice(0, 160)}`);
        }
      }
    }
  }

  return out;
}
