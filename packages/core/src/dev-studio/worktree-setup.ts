/**
 * Optional per-repo worktree setup hooks (`.ax-worktree.json`) run when `DevRunner.addWorktree()`
 * creates a new `.ax-worktrees/<slug>` checkout.
 *
 * Inspired by Orca's workspace setup config (`orca.yaml`, stablyai/orca MIT: src/shared/workspace-setup/).
 * Security guardrails:
 *   - `copyFiles` and `symlinks` must be relative paths resolving strictly inside `repoRoot` / `worktreePath`
 *     (no `..` escape, no `.git` overwrite, never private keys such as `*.pem` / `*.key` / `id_rsa`).
 *   - `commands` are restricted to a safe local bootstrap allowlist (or disabled for untrusted/confined runs
 *     unless explicitly enabled) and run with a bounded timeout.
 */
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const WORKTREE_CONFIG_FILE = '.ax-worktree.json';
const MAX_CONFIG_BYTES = 16_384;
const COMMAND_TIMEOUT_MS = 120_000;

/** Never copy SSH/TLS private keys or macOS keychain files into worktrees. */
const FORBIDDEN_COPY_RE = /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|authorized_keys|\.git(?:\/|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

/**
 * Local dependency/codegen setup commands allowed in `.ax-worktree.json` without shell metacharacters.
 * Any shell operator (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, `>`, `<`) is rejected.
 */
const SHELL_META_RE = /[;&|`$<>\\\r\n]/;
const ALLOWED_SETUP_BIN = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'uv', 'pip', 'pip3', 'poetry',
  'bundle', 'pod', 'swift', 'xcodegen', 'go', 'cargo', 'make',
]);
const ALLOWED_SETUP_SUB = new Set([
  'install', 'ci', 'i', 'generate', 'fetch', 'sync', 'bootstrap', 'setup', 'build', 'prepare', 'package',
]);

const WorktreeSetupSchema = z.strictObject({
  /** Relative files to copy from primary repo into the new worktree (e.g. `.env.local`). */
  copyFiles: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  /** Relative files/dirs to symlink from primary repo into the new worktree (e.g. `node_modules`). */
  symlinks: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  /** Safe local bootstrap commands (argv-split, no shell) run inside the new worktree. */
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

/** Resolves a relative path strictly inside `root`, returning null on traversal, `.git`, or forbidden keys. */
export function safeRelativePath(root: string, rel: string): string | null {
  const clean = rel.trim().replace(/^\/+/, '');
  if (!clean || path.isAbsolute(rel) || rel.includes('\0')) return null;
  if (FORBIDDEN_COPY_RE.test(clean)) return null;
  const resolvedRoot = path.resolve(root);
  const abs = path.resolve(resolvedRoot, clean);
  if (abs === resolvedRoot || !abs.startsWith(resolvedRoot + path.sep)) return null;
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
  return { bin, args: [sub, ...rest] };
}

/** Reads `<repoRoot>/.ax-worktree.json` if present and valid; returns null when absent. */
export async function loadWorktreeSetupConfig(repoRoot: string): Promise<{ config: WorktreeSetupConfig | null; warning?: string }> {
  const file = path.join(repoRoot, WORKTREE_CONFIG_FILE);
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { config: null };
    if (st.size > MAX_CONFIG_BYTES) return { config: null, warning: `${WORKTREE_CONFIG_FILE} too large (>${MAX_CONFIG_BYTES}B)` };
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    const parsed = WorktreeSetupSchema.safeParse(raw);
    if (!parsed.success) return { config: null, warning: `${WORKTREE_CONFIG_FILE} invalid schema` };
    return { config: parsed.data };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { config: null };
    return { config: null, warning: `${WORKTREE_CONFIG_FILE} unreadable: ${(e as Error).message}` };
  }
}

/**
 * Applies `.ax-worktree.json` hooks from `repoRoot` onto `worktreePath`.
 * Never throws; every skipped or failed step is recorded in `warnings`.
 */
export async function applyWorktreeSetup(opts: {
  repoRoot: string;
  worktreePath: string;
  /** Commands are skipped for confined/untrusted bot runs unless explicitly allowed. */
  allowCommands?: boolean;
  runCommand?: SetupCommandRunner;
  timeoutMs?: number;
}): Promise<WorktreeSetupResult> {
  const out: WorktreeSetupResult = { copied: [], symlinked: [], commandsRun: [], warnings: [] };
  const loaded = await loadWorktreeSetupConfig(opts.repoRoot);
  if (loaded.warning) out.warnings.push(loaded.warning);
  if (!loaded.config) return out;
  const cfg = loaded.config;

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
      if (fsSync.existsSync(dst)) continue;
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
      if (!fsSync.existsSync(src) || fsSync.existsSync(dst)) continue;
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.symlink(src, dst);
      out.symlinked.push(rel);
    } catch (e) {
      out.warnings.push(`symlink failed (${rel}): ${(e as Error).message}`);
    }
  }

  if (cfg.commands.length && opts.allowCommands !== false) {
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

  return out;
}
