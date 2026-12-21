/**
 * Agent launch preflight: verifies working-directory executability (`fs.access(cwd, X_OK)`) and
 * probes vendor CLI `--version` with a bounded 5s / 4KB subprocess + short-lived cache against
 * `MIN_CLI_VERSION`.
 */
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type { Vendor } from './types.js';

export const VERSION_PROBE_TIMEOUT_MS = 5_000;
export const VERSION_PROBE_MAX_BYTES = 4_096;
export const VERSION_CACHE_TTL_MS = 60_000;

export const MIN_CLI_VERSION: Readonly<Partial<Record<Vendor, string>>> = {
  claude: '1.0.0',
  codex: '0.1.0',
  agy: '0.1.0',
  opencode: '0.1.0',
  gemini: '0.1.0',
  kimi: '0.1.0',
  grok: '0.1.0',
  cursor: '0.1.0',
  copilot: '0.0.400',
  qwen: '0.1.0',
};

export type LaunchPreflightStatus = 'ready' | 'tooOld' | 'missing' | 'cwdAccessDenied';

export interface LaunchPreflightResult {
  status: LaunchPreflightStatus;
  version?: string;
  minVersion?: string;
  detail?: string;
}

export interface VersionProbeOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string;
}

export type VersionProbeRunner = (
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number },
) => Promise<VersionProbeOutput>;

export interface LaunchPreflightOpts {
  vendor: Vendor;
  bin: string;
  cwd: string;
  minVersion?: string;
  probe?: VersionProbeRunner;
  bypassCache?: boolean;
  now?: () => number;
  cacheTtlMs?: number;
}

const SEMVER_RE = /\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/;

export function parseSemver(raw: string): [number, number, number] | null {
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

/** Spawns `bin --version` with hard 5s timeout and 4KB stdout/stderr cap. */
export function probeCliVersion(
  bin: string,
  args: string[] = ['--version'],
  opts: { timeoutMs: number; maxBytes: number } = { timeoutMs: VERSION_PROBE_TIMEOUT_MS, maxBytes: VERSION_PROBE_MAX_BYTES },
): Promise<VersionProbeOutput> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (out: VersionProbeOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      resolve({ ok: false, stdout: '', stderr: err.message, code: err.code });
      return;
    }

    const killSafely = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    const timer = setTimeout(() => {
      killSafely();
      finish({ ok: false, stdout, stderr: stderr || `Timed out after ${opts.timeoutMs}ms`, code: 'ETIMEDOUT' });
    }, opts.timeoutMs);
    timer.unref?.();

    const appendCapped = (buf: string, chunk: string): [string, boolean] => {
      const rem = opts.maxBytes - buf.length;
      if (rem <= 0) return [buf, true];
      return [buf + chunk.slice(0, rem), chunk.length >= rem];
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      const [next, hitCap] = appendCapped(stdout, c);
      stdout = next;
      if (hitCap) {
        killSafely();
        finish({ ok: true, stdout, stderr });
      }
    });
    child.stderr?.on('data', (c: string) => {
      const [next] = appendCapped(stderr, c);
      stderr = next;
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, stdout, stderr: stderr || err.message, code: err.code });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, stdout, stderr, ...(code !== 0 && code !== null ? { code: String(code) } : {}) });
    });
  });
}

interface CacheEntry {
  result: LaunchPreflightResult;
  expiresAt: number;
}

const versionCache = new Map<string, CacheEntry>();

export function resetLaunchPreflightCache(): void {
  versionCache.clear();
}

export async function checkLaunchPreflight(opts: LaunchPreflightOpts): Promise<LaunchPreflightResult> {
  if (!opts.cwd) {
    return { status: 'cwdAccessDenied', detail: 'Working directory is empty.' };
  }
  try {
    await fs.access(opts.cwd, fsSync.constants.X_OK);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { status: 'cwdAccessDenied', detail: err.message || `Cannot access working directory: ${opts.cwd}` };
  }

  const now = opts.now ?? Date.now;
  const minVersion = opts.minVersion ?? MIN_CLI_VERSION[opts.vendor];
  const cacheKey = `${opts.vendor}:${opts.bin}:${minVersion ?? ''}`;
  if (!opts.bypassCache) {
    const hit = versionCache.get(cacheKey);
    if (hit && hit.expiresAt > now()) return { ...hit.result };
  }

  const runner = opts.probe ?? probeCliVersion;
  const probed = await runner(opts.bin, ['--version'], {
    timeoutMs: VERSION_PROBE_TIMEOUT_MS,
    maxBytes: VERSION_PROBE_MAX_BYTES,
  });

  let result: LaunchPreflightResult;
  if (!probed.ok && (probed.code === 'ENOENT' || /not found|enoent/i.test(probed.stderr))) {
    result = { status: 'missing', ...(minVersion ? { minVersion } : {}), detail: probed.stderr || `Binary "${opts.bin}" not found.` };
  } else {
    const combined = `${probed.stdout}\n${probed.stderr}`.trim();
    const parsed = parseSemver(combined);
    const version = parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : undefined;
    if (!probed.ok && !version) {
      result = { status: 'missing', ...(minVersion ? { minVersion } : {}), detail: probed.stderr || `Failed to probe ${opts.bin} --version.` };
    } else if (version && minVersion && compareSemver(version, minVersion) < 0) {
      result = {
        status: 'tooOld',
        version,
        minVersion,
        detail: `${opts.vendor} CLI ${version} is older than minimum required ${minVersion}.`,
      };
    } else {
      result = { status: 'ready', ...(version ? { version } : {}), ...(minVersion ? { minVersion } : {}) };
    }
  }

  const ttl = opts.cacheTtlMs ?? VERSION_CACHE_TTL_MS;
  if (ttl > 0) versionCache.set(cacheKey, { result, expiresAt: now() + ttl });
  return { ...result };
}
