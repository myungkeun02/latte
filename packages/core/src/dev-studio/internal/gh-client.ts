import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import { promisify } from 'node:util';
import { ghChildEnv, resolveGhEnv, type GhCredential, type GhCredentialContext, type GhCredentialResolverOptions } from '../gh-credentials.js';
import { maskSecrets } from '../instructions.js';
import type { DevPRCheckItem } from '../types.js';
import { rec, str } from './json-store.js';

const execFileAsync = promisify(execFile);

export interface GhExecOptions {
  /** Complete environment for the child gh process (built from the session credential; never logged). */
  env?: NodeJS.ProcessEnv;
}

export type GhRunner = (args: string[], cwd: string, opts?: GhExecOptions) => Promise<string>;
export type GhFetchStatus = 'ok' | 'unauthenticated' | 'rate_limited' | 'unsupported' | 'offline' | 'error';

export const defaultGhRunner: GhRunner = async (args, cwd, opts) => {
  const bin = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => fsSync.existsSync(p)) ?? 'gh';
  const { stdout } = await execFileAsync(bin, args, {
    cwd,
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return stdout;
};

export const GH_UNAUTH_ERROR = 'gh 자격으로 PR을 읽지 못함';

const SAFE_GH_SEG_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const isSafeGhSegment = (s: string): boolean => Boolean(s && s !== '.' && s !== '..' && !s.startsWith('-') && SAFE_GH_SEG_RE.test(s));

export const maskGhError = (err: unknown): string => maskSecrets(String((err as Error)?.message ?? err)).slice(0, 200);

/** CheckRun {status, conclusion} or StatusContext {state} → success | failure | pending | none. */
export function checkState(item: Record<string, unknown>): DevPRCheckItem['state'] {
  if (item.__typename === 'StatusContext' || ('state' in item && !('status' in item))) {
    const s = str(item.state).toUpperCase();
    return s === 'SUCCESS' ? 'success' : (s === 'FAILURE' || s === 'ERROR') ? 'failure' : (s === 'PENDING' || s === 'EXPECTED') ? 'pending' : 'none';
  }
  const status = str(item.status).toUpperCase();
  if (status && status !== 'COMPLETED') return 'pending';
  const c = str(item.conclusion).toUpperCase();
  if (c === 'SUCCESS' || c === 'NEUTRAL' || c === 'SKIPPED') return 'success';
  if (c === 'FAILURE' || c === 'TIMED_OUT' || c === 'CANCELLED' || c === 'ACTION_REQUIRED' || c === 'STARTUP_FAILURE') return 'failure';
  return 'none';
}

export function parseCheckItems(rollup: unknown): DevPRCheckItem[] {
  if (!Array.isArray(rollup)) return [];
  return rollup.map((c0) => {
    const c = rec(c0);
    const url = str(c.detailsUrl) || str(c.targetUrl);
    return { name: str(c.name) || str(c.context) || 'check', state: checkState(c), ...(url ? { url } : {}) };
  });
}

export function classifyGhError(err: unknown, opts: { cwdExists?: boolean } = {}): Exclude<GhFetchStatus, 'ok' | 'unsupported'> {
  const e = err as { code?: unknown; path?: unknown; message?: unknown; stderr?: unknown; stdout?: unknown };
  const code = String(e?.code ?? '');
  const errPath = typeof e?.path === 'string' ? e.path : '';
  const text = `${code} ${String(e?.stderr ?? '')} ${String(e?.message ?? '')} ${String(e?.stdout ?? '')}`;
  const missingGhBinary = code === 'ENOENT' && opts.cwdExists !== false && (errPath === 'gh' || /(?:^|[\\/])gh(?:\.exe)?$/i.test(errPath));
  if (missingGhBinary || /not logged into|gh auth login|authentication required|HTTP 401|Bad credentials|To get started with GitHub CLI/i.test(text)) {
    return 'unauthenticated';
  }
  if (/rate limit|HTTP 429|secondary rate limit|abuse detection|API rate limit exceeded|exceeded a secondary/i.test(text)) {
    return 'rate_limited';
  }
  return 'error';
}

export async function resolveGhExecOpts(
  explicit: GhCredential | undefined,
  ctx: GhCredentialContext,
  tokenForAccount: GhCredentialResolverOptions['tokenForAccount'] | undefined,
): Promise<{ env: NodeJS.ProcessEnv } | { unavailable: true }> {
  const credential = explicit ?? await resolveGhEnv(ctx, tokenForAccount ? { tokenForAccount } : {});
  if (credential.unavailable) return { unavailable: true };
  return { env: ghChildEnv(process.env, credential.env) };
}

/** Per-host exponential backoff tracker for `gh` rate limits and unauthenticated hosts. */
export class GhBackoffTracker {
  private readonly hosts = new Map<string, { untilMs: number; reason: GhFetchStatus; consecutive: number }>();

  constructor(private readonly opts: {
    unauthBackoffMs?: number;
    rateLimitBaseMs?: number;
    rateLimitMaxMs?: number;
    offlineBackoffMs?: number;
    errorBackoffMs?: number;
  } = {}) {}

  isBackedOff(host: string, nowMs: number): boolean {
    const entry = this.hosts.get(host);
    return Boolean(entry && nowMs < entry.untilMs);
  }

  stateOf(host: string): { untilMs: number; reason: GhFetchStatus; consecutive: number } | undefined {
    return this.hosts.get(host);
  }

  recordOk(host: string): void {
    this.hosts.delete(host);
  }

  recordFailure(host: string, reason: Exclude<GhFetchStatus, 'ok'>, nowMs: number, retryAfterMs?: number): number {
    const prev = this.hosts.get(host);
    const consecutive = (prev?.reason === reason ? prev.consecutive : 0) + 1;
    const maxCap = this.opts.rateLimitMaxMs ?? 120 * 60_000;
    let delayMs = reason === 'unauthenticated' || reason === 'unsupported'
      ? (this.opts.unauthBackoffMs ?? 60 * 60_000)
      : reason === 'rate_limited'
        ? Math.min(maxCap, (this.opts.rateLimitBaseMs ?? 15 * 60_000) * Math.pow(2, consecutive - 1))
        : reason === 'offline'
          ? (this.opts.offlineBackoffMs ?? 2 * 60_000)
          : (this.opts.errorBackoffMs ?? 5 * 60_000);
    if (retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      delayMs = Math.max(delayMs, Math.min(retryAfterMs, maxCap));
    }
    const untilMs = nowMs + delayMs;
    this.hosts.set(host, { untilMs, reason, consecutive });
    if (this.hosts.size > 200) {
      for (const [k, v] of this.hosts) if (k !== host && nowMs >= v.untilMs) this.hosts.delete(k);
    }
    return untilMs;
  }
}
