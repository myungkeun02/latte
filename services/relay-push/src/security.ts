import type http from 'node:http';
import type { HeaderMap } from './protocol.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

/**
 * In-memory sliding window rate limiter keyed by client IP or machineId.
 */
export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(maxRequests: number, windowMs: number, now: () => number = () => Date.now()) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.now = now;
  }

  consume(key: string): RateLimitResult {
    const t = this.now();
    const cutoff = t - this.windowMs;
    let timestamps = this.buckets.get(key);
    if (!timestamps) {
      timestamps = [];
      this.buckets.set(key, timestamps);
    }

    // Drop expired entries from front
    while (timestamps.length > 0 && (timestamps[0] ?? 0) <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0] ?? t;
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - t);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1_000),
      };
    }

    timestamps.push(t);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      retryAfterSec: 0,
    };
  }

  prune(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, timestamps] of this.buckets) {
      while (timestamps.length > 0 && (timestamps[0] ?? 0) <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length === 0) {
        this.buckets.delete(key);
      }
    }
  }
}

export interface PairingLockoutState {
  locked: boolean;
  retryAfterSec: number;
}

interface PairingFailureEntry {
  consecutiveFailures: number;
  lockedUntilMs: number;
  lastAttemptMs: number;
}

export interface PairingGuardOptions {
  /** Max requests per IP in the sliding window (default: 20). */
  maxRequestsPerWindow?: number;
  /** Sliding window length in ms (default: 10 minutes). */
  windowMs?: number;
  /** Consecutive 401/403 responses before 423 lockout (default: 10). */
  lockoutThreshold?: number;
  /** Lockout duration in ms (default: 15 minutes). */
  lockoutDurationMs?: number;
  now?: () => number;
}

export class PairingGuard {
  private readonly limiter: SlidingWindowLimiter;
  private readonly failures = new Map<string, PairingFailureEntry>();
  private readonly lockoutThreshold: number;
  private readonly lockoutDurationMs: number;
  private readonly now: () => number;

  constructor(options: PairingGuardOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.limiter = new SlidingWindowLimiter(
      options.maxRequestsPerWindow ?? 20,
      options.windowMs ?? 10 * 60_000,
      this.now,
    );
    this.lockoutThreshold = options.lockoutThreshold ?? 10;
    this.lockoutDurationMs = options.lockoutDurationMs ?? 15 * 60_000;
  }

  checkBeforeRequest(ip: string): { status: 'ok' } | { status: 'locked'; retryAfterSec: number } | { status: 'rate_limited'; retryAfterSec: number } {
    const t = this.now();
    const entry = this.failures.get(ip);
    if (entry && entry.lockedUntilMs > t) {
      return {
        status: 'locked',
        retryAfterSec: Math.ceil((entry.lockedUntilMs - t) / 1_000),
      };
    }

    const rate = this.limiter.consume(ip);
    if (!rate.allowed) {
      return {
        status: 'rate_limited',
        retryAfterSec: rate.retryAfterSec,
      };
    }
    return { status: 'ok' };
  }

  recordOutcome(ip: string, httpStatus: number): void {
    const t = this.now();
    if (httpStatus === 401 || httpStatus === 403) {
      const existing = this.failures.get(ip);
      const consecutiveFailures = (existing && existing.lockedUntilMs <= t ? existing.consecutiveFailures : 0) + 1;
      const lockedUntilMs =
        consecutiveFailures >= this.lockoutThreshold ? t + this.lockoutDurationMs : 0;
      this.failures.set(ip, {
        consecutiveFailures: lockedUntilMs > 0 ? 0 : consecutiveFailures,
        lockedUntilMs,
        lastAttemptMs: t,
      });
      return;
    }

    if (httpStatus >= 200 && httpStatus < 300) {
      this.failures.delete(ip);
    }
  }

  prune(): void {
    this.limiter.prune();
    const t = this.now();
    const staleCutoff = t - Math.max(this.lockoutDurationMs * 2, 30 * 60_000);
    for (const [ip, entry] of this.failures) {
      if (entry.lockedUntilMs <= t && entry.lastAttemptMs < staleCutoff) {
        this.failures.delete(ip);
      }
    }
  }
}

export interface SecurityGuardsOptions {
  pairing?: PairingGuardOptions;
  ipMaxRequestsPerMinute?: number;
  machineMaxRequestsPerMinute?: number;
  now?: () => number;
}

export class RelaySecurityGuards {
  readonly pairing: PairingGuard;
  readonly perIp: SlidingWindowLimiter;
  readonly perMachine: SlidingWindowLimiter;

  constructor(options: SecurityGuardsOptions = {}) {
    const now = options.now ?? (() => Date.now());
    this.pairing = new PairingGuard({ ...options.pairing, now });
    this.perIp = new SlidingWindowLimiter(options.ipMaxRequestsPerMinute ?? 600, 60_000, now);
    this.perMachine = new SlidingWindowLimiter(options.machineMaxRequestsPerMinute ?? 1_200, 60_000, now);
  }

  prune(): void {
    this.pairing.prune();
    this.perIp.prune();
    this.perMachine.prune();
  }
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Copies headers while removing hop-by-hop headers (including any named in Connection).
 * Preserves Authorization, Cookie, Origin, Set-Cookie, Last-Event-ID, X-App-Version, X-App-Platform.
 */
export function filterForwardHeaders(
  headers: http.IncomingHttpHeaders | HeaderMap,
  options: { preserveUpgrade?: boolean } = {},
): HeaderMap {
  const extraHopByHop = new Set<string>();
  const conn = headers['connection'];
  if (typeof conn === 'string') {
    for (const token of conn.split(',')) {
      const cleaned = token.trim().toLowerCase();
      if (cleaned) extraHopByHop.add(cleaned);
    }
  }

  const out: HeaderMap = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!options.preserveUpgrade && (HOP_BY_HOP_HEADERS.has(key) || extraHopByHop.has(key))) {
      continue;
    }
    if (options.preserveUpgrade && HOP_BY_HOP_HEADERS.has(key) && key !== 'upgrade' && key !== 'connection') {
      continue;
    }
    if (Array.isArray(rawVal)) {
      out[key] = rawVal.map(String);
    } else {
      out[key] = String(rawVal);
    }
  }
  return out;
}

export function extractClientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    if (raw) {
      const first = raw.split(',')[0]?.trim();
      if (first) return first;
    }
    const xri = req.headers['x-real-ip'];
    const real = Array.isArray(xri) ? xri[0] : xri;
    if (real?.trim()) return real.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function extractBearerToken(headerValue: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1];
}

export function isPairingEndpoint(pathname: string): boolean {
  return /^\/m\/p\/[^/]+\/app(?:\/|\?|$)/.test(pathname);
}

/**
 * Privacy-by-design logger interface.
 * NEVER accepts or emits request/response bodies, Authorization headers, Cookie values, or push tokens.
 */
export interface RelayLogEvent {
  level: 'info' | 'warn' | 'error';
  event: string;
  machineId?: string;
  method?: string;
  path?: string;
  status?: number;
  streamId?: string;
  reason?: string;
  durationMs?: number;
}

export type RelayLogger = (entry: RelayLogEvent) => void;

const SENSITIVE_QUERY_KEYS = new Set(['token', 'secret', 'key', 'auth', 'authorization', 'cookie', 'code']);

/**
 * Strips query parameter values for sensitive keys so logs remain privacy-safe.
 */
export function sanitizePathForLog(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const pathname = rawUrl.slice(0, qIdx);
  try {
    const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
    const safeKeys: string[] = [];
    for (const [k] of params) {
      safeKeys.push(SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) ? `${k}=[redacted]` : k);
    }
    return safeKeys.length > 0 ? `${pathname}?keys=${safeKeys.join(',')}` : pathname;
  } catch {
    return pathname;
  }
}

export function createDefaultLogger(enabled = true): RelayLogger {
  return (entry: RelayLogEvent) => {
    if (!enabled) return;
    const record = {
      ts: new Date().toISOString(),
      level: entry.level,
      event: entry.event,
      ...(entry.machineId ? { machineId: entry.machineId } : {}),
      ...(entry.method ? { method: entry.method } : {}),
      ...(entry.path ? { path: sanitizePathForLog(entry.path) } : {}),
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.streamId ? { streamId: entry.streamId } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    };
    const line = JSON.stringify(record);
    if (entry.level === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  };
}
