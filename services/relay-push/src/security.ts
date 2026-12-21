import crypto from 'node:crypto';
import type http from 'node:http';
import net from 'node:net';
import type { HeaderMap } from './protocol.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export const DEFAULT_LIMITER_MAX_KEYS = 50_000;

interface TokenBucketEntry {
  tokens: number;
  lastRefillMs: number;
}

/**
 * O(1) fixed-memory token-bucket rate limiter keyed by client IP or machineId,
 * bounded to `maxKeys` (default 50,000) to prevent unbounded memory growth under DDoS.
 */
export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, TokenBucketEntry>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(
    maxRequests: number,
    windowMs: number,
    now: () => number = () => Date.now(),
    maxKeys: number = DEFAULT_LIMITER_MAX_KEYS,
  ) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1, windowMs);
    this.now = now;
    this.maxKeys = Math.max(1, maxKeys);
  }

  consume(key: string): RateLimitResult {
    const t = this.now();
    const refillRatePerMs = this.maxRequests / this.windowMs;
    let entry = this.buckets.get(key);

    if (entry) {
      const elapsed = Math.max(0, t - entry.lastRefillMs);
      if (elapsed > 0) {
        entry.tokens = Math.min(this.maxRequests, entry.tokens + elapsed * refillRatePerMs);
        entry.lastRefillMs = t;
      }
      // Refresh LRU insertion order in O(1)
      this.buckets.delete(key);
      this.buckets.set(key, entry);
    } else {
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      entry = { tokens: this.maxRequests, lastRefillMs: t };
      this.buckets.set(key, entry);
    }

    if (entry.tokens < 1) {
      const deficit = 1 - entry.tokens;
      const retryAfterMs = Math.max(1_000, Math.ceil(deficit / refillRatePerMs));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1_000),
      };
    }

    entry.tokens -= 1;
    return {
      allowed: true,
      remaining: Math.max(0, Math.floor(entry.tokens)),
      retryAfterSec: 0,
    };
  }

  size(): number {
    return this.buckets.size;
  }

  prune(): void {
    const t = this.now();
    for (const [key, entry] of this.buckets) {
      if (t - entry.lastRefillMs >= this.windowMs) {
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
      if (!existing && this.failures.size >= DEFAULT_LIMITER_MAX_KEYS) {
        const oldestKey = this.failures.keys().next().value;
        if (oldestKey !== undefined) {
          this.failures.delete(oldestKey);
        }
      }
      this.failures.delete(ip);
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
  registrationMaxRequestsPerHour?: number;
  registrationWindowMs?: number;
  wsUpgradeMaxRequestsPerMinute?: number;
  now?: () => number;
}

export class RelaySecurityGuards {
  readonly pairing: PairingGuard;
  readonly perIp: SlidingWindowLimiter;
  readonly perMachine: SlidingWindowLimiter;
  readonly registration: SlidingWindowLimiter;
  readonly wsUpgrade: SlidingWindowLimiter;

  constructor(options: SecurityGuardsOptions = {}) {
    const now = options.now ?? (() => Date.now());
    this.pairing = new PairingGuard({ ...options.pairing, now });
    this.perIp = new SlidingWindowLimiter(options.ipMaxRequestsPerMinute ?? 600, 60_000, now);
    this.perMachine = new SlidingWindowLimiter(options.machineMaxRequestsPerMinute ?? 1_200, 60_000, now);
    this.registration = new SlidingWindowLimiter(
      options.registrationMaxRequestsPerHour ?? 10,
      options.registrationWindowMs ?? 60 * 60_000,
      now,
    );
    this.wsUpgrade = new SlidingWindowLimiter(
      options.wsUpgradeMaxRequestsPerMinute ?? 60,
      60_000,
      now,
    );
  }

  prune(): void {
    this.pairing.prune();
    this.perIp.prune();
    this.perMachine.prune();
    this.registration.prune();
    this.wsUpgrade.prune();
  }
}

/**
 * Constant-time string comparison using SHA-256 digests so neither content nor length leaks timing.
 */
export function constantTimeStringEqual(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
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

interface ParsedIp {
  family: 4 | 6;
  value: bigint;
  isIpv4Mapped?: boolean;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function formatIpv4FromBigInt(value: bigint): string {
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join('.');
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        // Embedded IPv4 must be the final token
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4ToBigInt(token);
        if (v4 === null) return null;
        groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  let allGroups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]!);
    const right = parseGroups(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    allGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(doubleColonParts[0]!);
    if (!parsed || parsed.length !== 8) return null;
    allGroups = parsed;
  }

  let value = 0n;
  for (const group of allGroups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function cleanIpToken(raw: string): string {
  let token = raw.trim();
  if (!token) return '';
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx !== -1) {
      token = token.slice(1, closeIdx);
    }
  }
  const zoneIdx = token.indexOf('%');
  if (zoneIdx !== -1) {
    token = token.slice(0, zoneIdx);
  }
  // Strip optional :port on IPv4 tokens (e.g. "203.0.113.5:54321")
  const firstColon = token.indexOf(':');
  if (firstColon !== -1 && token.indexOf(':', firstColon + 1) === -1) {
    const maybeV4 = token.slice(0, firstColon);
    if (net.isIPv4(maybeV4)) {
      token = maybeV4;
    }
  }
  return token.toLowerCase();
}

function parseRawIp(raw: string): ParsedIp | null {
  const cleaned = cleanIpToken(raw);
  if (!cleaned) return null;
  if (net.isIPv4(cleaned)) {
    const v4 = parseIpv4ToBigInt(cleaned);
    return v4 === null ? null : { family: 4, value: v4 };
  }
  if (net.isIPv6(cleaned)) {
    const v6 = parseIpv6ToBigInt(cleaned);
    if (v6 === null) return null;
    const isIpv4Mapped = (v6 >> 32n) === 0xffffn;
    return { family: 6, value: v6, isIpv4Mapped };
  }
  return null;
}

function toCanonicalParsedIp(raw: string): { family: 4 | 6; value: bigint } | null {
  const parsed = parseRawIp(raw);
  if (!parsed) return null;
  if (parsed.family === 6 && parsed.isIpv4Mapped) {
    return { family: 4, value: parsed.value & 0xffffffffn };
  }
  return { family: parsed.family, value: parsed.value };
}

/**
 * Normalizes an IP string (unwrapping brackets/zones and converting IPv4-mapped IPv6
 * `::ffff:x.x.x.x` to dotted IPv4). Returns empty string for invalid IPs.
 */
export function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = cleanIpToken(raw);
  const parsed = parseRawIp(cleaned);
  if (!parsed) return '';
  if (parsed.family === 4) {
    return formatIpv4FromBigInt(parsed.value);
  }
  if (parsed.isIpv4Mapped) {
    return formatIpv4FromBigInt(parsed.value & 0xffffffffn);
  }
  return cleaned;
}

function matchesIpOrCidr(target: { family: 4 | 6; value: bigint }, entry: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  const slashIdx = trimmed.indexOf('/');
  const hasPrefix = slashIdx !== -1;
  const rawAddr = hasPrefix ? trimmed.slice(0, slashIdx) : trimmed;
  const rawPrefix = hasPrefix ? trimmed.slice(slashIdx + 1).trim() : undefined;

  const parsedEntry = parseRawIp(rawAddr);
  if (!parsedEntry) return false;

  let entryFamily: 4 | 6 = parsedEntry.family;
  let entryValue = parsedEntry.value;
  let prefixLen: number;

  if (hasPrefix) {
    if (!rawPrefix || !/^\d+$/.test(rawPrefix)) return false;
    prefixLen = Number.parseInt(rawPrefix, 10);
    const maxRawBits = parsedEntry.family === 4 ? 32 : 128;
    if (prefixLen < 0 || prefixLen > maxRawBits) return false;
    if (parsedEntry.family === 6 && parsedEntry.isIpv4Mapped && prefixLen >= 96) {
      entryFamily = 4;
      entryValue = parsedEntry.value & 0xffffffffn;
      prefixLen -= 96;
    }
  } else if (parsedEntry.family === 6 && parsedEntry.isIpv4Mapped) {
    entryFamily = 4;
    entryValue = parsedEntry.value & 0xffffffffn;
    prefixLen = 32;
  } else {
    prefixLen = entryFamily === 4 ? 32 : 128;
  }

  if (target.family !== entryFamily) return false;
  if (prefixLen === 0) return true;

  const totalBits = entryFamily === 4 ? 32 : 128;
  const shift = BigInt(totalBits - prefixLen);
  return (target.value >> shift) === (entryValue >> shift);
}

/**
 * Checks whether `remoteIp` matches any exact IP or IPv4/IPv6 CIDR in `trustedProxies`.
 * Automatically normalizes IPv4-mapped IPv6 addresses (`::ffff:x.x.x.x`).
 */
export function isTrustedProxy(
  remoteIp: string | undefined,
  trustedProxies: readonly string[],
): boolean {
  if (!remoteIp || trustedProxies.length === 0) return false;
  const target = toCanonicalParsedIp(remoteIp);
  if (!target) return false;
  for (const entry of trustedProxies) {
    if (matchesIpOrCidr(target, entry)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true iff proxy forwarding headers on `req` should be trusted.
 */
export function isRequestFromTrustedProxy(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): boolean {
  if (!trustProxy) return false;
  if (trustedProxies.length === 0) return true;
  return isTrustedProxy(req.socket.remoteAddress, trustedProxies);
}

export function extractClientIp(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): string {
  const rawSocketIp = req.socket.remoteAddress ?? '';
  const normalizedSocketIp = normalizeIp(rawSocketIp) || rawSocketIp || 'unknown';

  if (!isRequestFromTrustedProxy(req, trustProxy, trustedProxies)) {
    return normalizedSocketIp;
  }

  const xff = req.headers['x-forwarded-for'];
  const xffRaw = Array.isArray(xff) ? xff.join(',') : xff;
  if (xffRaw) {
    const hops = xffRaw
      .split(',')
      .map((part) => normalizeIp(part))
      .filter((part) => part.length > 0 && net.isIP(part) !== 0);

    if (hops.length > 0) {
      // Walk right-to-left and pick the rightmost untrusted hop so client-spoofed
      // leftmost X-Forwarded-For entries cannot bypass rate limiting or lockouts.
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = hops[i]!;
        if (trustedProxies.length === 0 || !isTrustedProxy(hop, trustedProxies)) {
          return hop;
        }
      }
      return hops[0]!;
    }
  }

  const cf = req.headers['cf-connecting-ip'];
  const cfRaw = Array.isArray(cf) ? cf[0] : cf;
  if (cfRaw) {
    const cfIp = normalizeIp(cfRaw);
    if (cfIp && net.isIP(cfIp) !== 0) return cfIp;
  }

  const xri = req.headers['x-real-ip'];
  const realRaw = Array.isArray(xri) ? xri[0] : xri;
  if (realRaw) {
    const realIp = normalizeIp(realRaw);
    if (realIp && net.isIP(realIp) !== 0) return realIp;
  }

  return normalizedSocketIp;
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
