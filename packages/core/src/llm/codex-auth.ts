/**
 * Safe, zero-subprocess Codex CLI and login detection (never reads or prints secret tokens).
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CodexDetectIo {
  existsSync?: (p: string) => boolean;
  statSize?: (p: string) => number | null;
}

const defaultStatSize = (p: string): number | null => {
  try {
    const st = fsSync.statSync(p);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
};

export function codexHomeDir(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CODEX_HOME?.trim();
  return custom || path.join(userHome, '.codex');
}

export function codexSessionsDirOf(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexHomeDir(userHome, env), 'sessions');
}

export function codexCandidateBins(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (p: string | undefined) => {
    const t = p?.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  push(env.CODEX_BIN);
  if (userHome) push(path.join(userHome, '.local', 'bin', 'codex'));
  push('/opt/homebrew/bin/codex');
  push('/usr/local/bin/codex');
  const rawPath = env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    const d = dir.trim();
    if (!d || !path.isAbsolute(d)) continue;
    push(path.join(d, 'codex'));
  }
  return out;
}

export function isCodexBinInstalled(
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  io: CodexDetectIo = {},
): boolean {
  const check = io.existsSync
    ? (p: string) => io.existsSync!(p)
    : (p: string) => {
        const size = (io.statSize ?? defaultStatSize)(p);
        return size !== null;
      };
  return codexCandidateBins(userHome, env).some((p) => check(p));
}

export function hasCodexAuthFile(
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  io: CodexDetectIo = {},
): boolean {
  if (!userHome && !env.CODEX_HOME?.trim()) return false;
  const authPath = path.join(codexHomeDir(userHome, env), 'auth.json');
  if (io.statSize) {
    const sz = io.statSize(authPath);
    return sz !== null && sz > 2;
  }
  if (io.existsSync) return io.existsSync(authPath);
  const sz = defaultStatSize(authPath);
  return sz !== null && sz > 2;
}

export function hasCodexLogin(
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  io: CodexDetectIo = {},
): boolean {
  return hasCodexAuthFile(userHome, env, io) && isCodexBinInstalled(userHome, env, io);
}

export function resolveCodexEnabled(
  configured: boolean | undefined,
  userHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  io: CodexDetectIo = {},
): boolean {
  if (typeof configured === 'boolean') return configured;
  return hasCodexLogin(userHome, env, io);
}
