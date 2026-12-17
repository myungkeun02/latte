/**
 * Live Codex CLI quota reader via `codex app-server` JSON-RPC (`account/rateLimits/read`).
 */
import fsSync from 'node:fs';
import os from 'node:os';
import { parseCodexRateLimitNotification } from '../dev-studio/agents/codex.js';
import { RpcPeer, spawnWire, type WireFactory } from '../dev-studio/agents/wire.js';
import type { DevRateLimitReading } from '../dev-studio/types.js';
import { codexCandidateBins, hasCodexLogin, type CodexDetectIo } from './codex-auth.js';

export const CODEX_QUOTA_TIMEOUT_MS = 15_000;
const SIGN_IN_HOLD_MS = 30 * 60_000;

const SIGNED_OUT_RE = /(?:not logged in|not signed in|unauthenticated|unauthorized|login required|authentication required|sign in|(?:http|status(?:\s*code)?|code)\s*[:=]?\s*401\b)/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_LIKE_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\w-]{36,})\b/g;

export type CodexQuotaFetchResult =
  | { ok: true; reading: DevRateLimitReading }
  | { ok: false; reason: 'disabled' | 'signed_out' | 'timeout' | 'empty' | 'error'; detail: string };

const signInHoldUntil = new Map<string, number>();

export function resetCodexQuotaState(): void {
  signInHoldUntil.clear();
}

function sanitizeCodexError(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(EMAIL_RE, '[email]')
    .replace(TOKEN_LIKE_RE, '[redacted]')
    .slice(0, 160);
}

export async function fetchCodexQuota(opts: {
  bin?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  detectIo?: CodexDetectIo;
  wireFactory?: WireFactory;
  now?: () => number;
  timeoutMs?: number;
  bypassHold?: boolean;
} = {}): Promise<CodexQuotaFetchResult> {
  const userHome = opts.userHome ?? os.homedir();
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const checkBin = opts.detectIo?.existsSync
    ? (p: string) => opts.detectIo!.existsSync!(p)
    : opts.detectIo?.statSize
      ? (p: string) => opts.detectIo!.statSize!(p) !== null
      : (p: string) => {
          try {
            return fsSync.statSync(p).isFile();
          } catch {
            return false;
          }
        };
  const bin = opts.bin ?? codexCandidateBins(userHome, env).find((p) => checkBin(p)) ?? 'codex';
  const key = `${bin}|${userHome}|${env.CODEX_HOME?.trim() ?? ''}`;

  const holdUntil = signInHoldUntil.get(key);
  if (!opts.bypassHold && holdUntil !== undefined && now() < holdUntil) {
    return { ok: false, reason: 'signed_out', detail: 'codex sign-in hold active' };
  }
  if (!opts.wireFactory && !hasCodexLogin(userHome, env, opts.detectIo)) {
    return { ok: false, reason: 'disabled', detail: 'codex CLI or login absent' };
  }

  const factory = opts.wireFactory ?? spawnWire;
  const timeoutMs = opts.timeoutMs ?? CODEX_QUOTA_TIMEOUT_MS;
  const wire = factory(bin, ['app-server'], os.tmpdir(), {
    ...(userHome ? { HOME: userHome } : {}),
    ...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}),
  });
  const peer = new RpcPeer(wire);
  try {
    await peer.call('initialize', { clientInfo: { name: 'ax-devstudio-quota', title: 'AX DevStudio Quota Probe', version: '1' }, capabilities: null }, timeoutMs);
    peer.notify('initialized');
    const res = await peer.call<Record<string, unknown>>('account/rateLimits/read', {}, timeoutMs);
    const reading = res && typeof res === 'object' ? parseCodexRateLimitNotification(res, new Date(now()).toISOString()) : null;
    if (!reading) {
      return { ok: false, reason: 'empty', detail: 'codex account/rateLimits/read returned no windows' };
    }
    signInHoldUntil.delete(key);
    return { ok: true, reading };
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const detail = sanitizeCodexError(rawMsg) || 'codex quota probe failed';
    if (SIGNED_OUT_RE.test(rawMsg)) {
      signInHoldUntil.set(key, now() + SIGN_IN_HOLD_MS);
      return { ok: false, reason: 'signed_out', detail };
    }
    if (/timed out/i.test(rawMsg)) {
      return { ok: false, reason: 'timeout', detail };
    }
    return { ok: false, reason: 'error', detail };
  } finally {
    wire.close();
  }
}
