import crypto from 'node:crypto';
import type http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { HeaderMap } from './protocol.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export const DEFAULT_LIMITER_MAX_KEYS = 50_000;

function evictOldestIfFull<K, V>(map: Map<K, V>, maxKeys: number): void {
  if (map.size >= maxKeys) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** O(1) bounded token-bucket rate limiter keyed by IP or machineId. */
export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefillMs: number }>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(maxRequests: number, windowMs: number, now = () => Date.now(), maxKeys = DEFAULT_LIMITER_MAX_KEYS) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1, windowMs);
    this.now = now;
    this.maxKeys = Math.max(1, maxKeys);
  }

  consume(key: string): RateLimitResult {
    const bucketKey = ipRateLimitKey(key);
    const t = this.now();
    const ratePerMs = this.maxRequests / this.windowMs;
    let entry = this.buckets.get(bucketKey);

    if (entry) {
      const elapsed = Math.max(0, t - entry.lastRefillMs);
      if (elapsed > 0) {
        entry.tokens = Math.min(this.maxRequests, entry.tokens + elapsed * ratePerMs);
        entry.lastRefillMs = t;
      }
      this.buckets.delete(bucketKey);
    } else {
      evictOldestIfFull(this.buckets, this.maxKeys);
      entry = { tokens: this.maxRequests, lastRefillMs: t };
    }
    this.buckets.set(bucketKey, entry);

    if (entry.tokens < 1) {
      const retryAfterMs = Math.max(1_000, Math.ceil((1 - entry.tokens) / ratePerMs));
      return { allowed: false, remaining: 0, retryAfterSec: Math.ceil(retryAfterMs / 1_000) };
    }
    entry.tokens -= 1;
    return { allowed: true, remaining: Math.max(0, Math.floor(entry.tokens)), retryAfterSec: 0 };
  }

  size(): number {
    return this.buckets.size;
  }

  prune(): void {
    const t = this.now();
    for (const [key, entry] of this.buckets) {
      if (t - entry.lastRefillMs >= this.windowMs) this.buckets.delete(key);
    }
  }
}

export interface PairingLockoutState {
  locked: boolean;
  retryAfterSec: number;
}

export interface PairingGuardOptions {
  maxRequestsPerWindow?: number;
  windowMs?: number;
  lockoutThreshold?: number;
  lockoutDurationMs?: number;
  now?: () => number;
}

export class PairingGuard {
  private readonly limiter: SlidingWindowLimiter;
  private readonly failures = new Map<string, { consecutiveFailures: number; lockedUntilMs: number; lastAttemptMs: number }>();
  private readonly lockoutThreshold: number;
  private readonly lockoutDurationMs: number;
  private readonly now: () => number;

  constructor(options: PairingGuardOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.limiter = new SlidingWindowLimiter(options.maxRequestsPerWindow ?? 20, options.windowMs ?? 10 * 60_000, this.now);
    this.lockoutThreshold = options.lockoutThreshold ?? 10;
    this.lockoutDurationMs = options.lockoutDurationMs ?? 15 * 60_000;
  }

  checkBeforeRequest(ip: string):
    | { status: 'ok' }
    | { status: 'locked'; retryAfterSec: number }
    | { status: 'rate_limited'; retryAfterSec: number } {
    const key = ipRateLimitKey(ip);
    const t = this.now();
    const entry = this.failures.get(key);
    if (entry && entry.lockedUntilMs > t) {
      return { status: 'locked', retryAfterSec: Math.ceil((entry.lockedUntilMs - t) / 1_000) };
    }
    const rate = this.limiter.consume(key);
    return rate.allowed ? { status: 'ok' } : { status: 'rate_limited', retryAfterSec: rate.retryAfterSec };
  }

  recordOutcome(ip: string, httpStatus: number): void {
    const key = ipRateLimitKey(ip);
    const t = this.now();
    if (httpStatus === 401 || httpStatus === 403) {
      const existing = this.failures.get(key);
      const count = (existing && existing.lockedUntilMs <= t ? existing.consecutiveFailures : 0) + 1;
      const lockedUntilMs = count >= this.lockoutThreshold ? t + this.lockoutDurationMs : 0;
      if (!existing) evictOldestIfFull(this.failures, DEFAULT_LIMITER_MAX_KEYS);
      this.failures.delete(key);
      this.failures.set(key, { consecutiveFailures: lockedUntilMs > 0 ? 0 : count, lockedUntilMs, lastAttemptMs: t });
    } else if (httpStatus >= 200 && httpStatus < 300) {
      this.failures.delete(key);
    }
  }

  prune(): void {
    this.limiter.prune();
    const t = this.now();
    const staleCutoff = t - Math.max(this.lockoutDurationMs * 2, 30 * 60_000);
    for (const [ip, entry] of this.failures) {
      if (entry.lockedUntilMs <= t && entry.lastAttemptMs < staleCutoff) this.failures.delete(ip);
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
    this.wsUpgrade = new SlidingWindowLimiter(options.wsUpgradeMaxRequestsPerMinute ?? 60, 60_000, now);
  }

  prune(): void {
    for (const guard of [this.pairing, this.perIp, this.perMachine, this.registration, this.wsUpgrade]) guard.prune();
  }
}

/** Constant-time string comparison via SHA-256 digests so neither content nor length leaks timing. */
export function constantTimeStringEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const hash = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export function filterForwardHeaders(
  headers: http.IncomingHttpHeaders | HeaderMap,
  options: { preserveUpgrade?: boolean } = {},
): HeaderMap {
  const extraHopByHop = new Set(
    typeof headers['connection'] === 'string'
      ? headers['connection'].split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
      : [],
  );

  const out: HeaderMap = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!options.preserveUpgrade && (HOP_BY_HOP_HEADERS.has(key) || extraHopByHop.has(key))) continue;
    if (options.preserveUpgrade && HOP_BY_HOP_HEADERS.has(key) && key !== 'upgrade' && key !== 'connection') continue;
    out[key] = Array.isArray(rawVal) ? rawVal.map(String) : String(rawVal);
  }
  return out;
}

function cleanIpToken(raw: string): string {
  let token = raw.trim();
  if (!token) return '';
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx !== -1) token = token.slice(1, closeIdx);
  }
  const zoneIdx = token.indexOf('%');
  if (zoneIdx !== -1) token = token.slice(0, zoneIdx);
  const colonIdx = token.indexOf(':');
  if (colonIdx !== -1 && token.indexOf(':', colonIdx + 1) === -1) {
    const maybeV4 = token.slice(0, colonIdx);
    if (net.isIPv4(maybeV4)) token = maybeV4;
  }
  return token.toLowerCase();
}

export function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = cleanIpToken(raw);
  if (net.isIPv4(cleaned)) return cleaned;
  if (!net.isIPv6(cleaned)) return '';
  try {
    const m = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(new URL(`http://[${cleaned}]`).hostname);
    if (m) {
      const hi = Number.parseInt(m[1]!, 16);
      const lo = Number.parseInt(m[2]!, 16);
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    }
  } catch {
    return '';
  }
  return cleaned;
}

function expandIpv6Hextets(ipv6: string): string[] | null {
  let canonical: string;
  try {
    const hostname = new URL(`http://[${ipv6}]`).hostname;
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) return null;
    canonical = hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }

  const dblIdx = canonical.indexOf('::');
  let groups: string[];
  if (dblIdx !== -1) {
    const left = dblIdx === 0 ? [] : canonical.slice(0, dblIdx).split(':');
    const right = dblIdx + 2 >= canonical.length ? [] : canonical.slice(dblIdx + 2).split(':');
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    groups = canonical.split(':');
  }
  if (groups.length !== 8) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

/**
 * Normalizes an IP address into a rate-limit bucket key:
 * - IPv4 and IPv4-mapped IPv6 (`::ffff:x.x.x.x`) -> canonical IPv4 string
 * - IPv6 -> `/64` prefix bucket (`xxxx:xxxx:xxxx:xxxx::/64`) so rotating host bits cannot bypass limits
 * - Non-IP keys (e.g. `machineId`, `push:<id>`) -> returned unchanged
 */
export function ipRateLimitKey(ip: string): string {
  if (!ip || !ip.includes(':')) return ip;
  const normalized = normalizeIp(ip);
  if (!normalized) return ip;
  if (net.isIPv4(normalized)) return normalized;
  if (net.isIPv6(normalized)) {
    const hextets = expandIpv6Hextets(normalized);
    if (hextets) return `${hextets[0]}:${hextets[1]}:${hextets[2]}:${hextets[3]}::/64`;
  }
  return normalized;
}

const proxyBlockListCache = new WeakMap<readonly string[], net.BlockList>();

function getProxyBlockList(trustedProxies: readonly string[]): net.BlockList {
  let list = proxyBlockListCache.get(trustedProxies);
  if (list) return list;

  list = new net.BlockList();
  for (const rawEntry of trustedProxies) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const slashIdx = entry.indexOf('/');
    const addr = cleanIpToken(slashIdx === -1 ? entry : entry.slice(0, slashIdx));
    const type = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
    if (!type) continue;
    try {
      if (slashIdx === -1) {
        list.addAddress(addr, type);
      } else {
        const rawPrefix = entry.slice(slashIdx + 1).trim();
        if (!/^\d+$/.test(rawPrefix)) continue;
        list.addSubnet(addr, Number.parseInt(rawPrefix, 10), type);
      }
    } catch {
      // Ignore invalid CIDR prefix lengths
    }
  }
  proxyBlockListCache.set(trustedProxies, list);
  return list;
}

export function isTrustedProxy(remoteIp: string | undefined, trustedProxies: readonly string[]): boolean {
  if (!remoteIp || trustedProxies.length === 0) return false;
  const cleaned = cleanIpToken(remoteIp);
  const type = net.isIPv4(cleaned) ? 'ipv4' : net.isIPv6(cleaned) ? 'ipv6' : null;
  return type ? getProxyBlockList(trustedProxies).check(cleaned, type) : false;
}

export function isRequestFromTrustedProxy(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): boolean {
  return trustProxy && (trustedProxies.length === 0 || isTrustedProxy(req.socket.remoteAddress, trustedProxies));
}

export function extractClientIp(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): string {
  const rawSocketIp = req.socket.remoteAddress ?? '';
  const socketIp = normalizeIp(rawSocketIp) || rawSocketIp || 'unknown';
  if (!isRequestFromTrustedProxy(req, trustProxy, trustedProxies)) return socketIp;

  const xff = req.headers['x-forwarded-for'];
  const xffRaw = Array.isArray(xff) ? xff.join(',') : xff;
  if (xffRaw) {
    const hops = xffRaw.split(',').map(normalizeIp).filter((ip) => net.isIP(ip) !== 0);
    if (hops.length > 0) {
      // Pick rightmost untrusted hop so client-spoofed leftmost entries cannot bypass rate limits.
      for (let i = hops.length - 1; i >= 0; i--) {
        if (trustedProxies.length === 0 || !isTrustedProxy(hops[i]!, trustedProxies)) return hops[i]!;
      }
      return hops[0]!;
    }
  }

  for (const hdr of ['cf-connecting-ip', 'x-real-ip'] as const) {
    const ip = normalizeIp(singleHeader(req.headers[hdr]));
    if (net.isIP(ip) !== 0) return ip;
  }
  return socketIp;
}

export function singleHeader(val: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(val) ? val[0] : val;
  return typeof raw === 'string' && raw.length > 0 ? raw.trim() : undefined;
}

export function extractBearerToken(headerValue: string | string[] | undefined): string | undefined {
  const raw = singleHeader(headerValue);
  return raw ? /^Bearer\s+(\S+)$/i.exec(raw)?.[1] : undefined;
}

export function isPairingEndpoint(pathname: string): boolean {
  return /^\/m\/p\/[^/]+\/app(?:\/|\?|$)/.test(pathname);
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export function writeUpgradeError(
  socket: Duplex,
  status: number,
  text: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (socket.destroyed) return;
  const isJson = body !== undefined;
  const payload = isJson ? JSON.stringify(body) : text;
  const extra = extraHeaders ? Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('') : '';
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\n` +
      `Content-Type: ${isJson ? 'application/json' : 'text/plain'}; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      `${extra}Connection: close\r\n\r\n${payload}`,
  );
  socket.destroy();
}

const PAYLOAD_TOO_LARGE_DRAIN_MS = 10_000;

export function sendPayloadTooLarge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: unknown = { ok: false, error: 'payload_too_large' },
  drainTimeoutMs = PAYLOAD_TOO_LARGE_DRAIN_MS,
): void {
  const needsDrain = !req.complete && !req.readableEnded && !req.destroyed;
  if (needsDrain) {
    const closeAfterDrain = !res.shouldKeepAlive;
    res.shouldKeepAlive = true;
    const sock = req.socket;
    let drainTimer: NodeJS.Timeout | undefined;
    const stopDrain = () => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      req.off('end', onEnd);
      req.off('close', stopDrain);
      req.off('error', stopDrain);
      sock?.off('close', stopDrain);
    };
    const onEnd = () => {
      stopDrain();
      if (closeAfterDrain) {
        const endSock = () => {
          try { sock?.end(); } catch { /* ignore */ }
        };
        if (res.writableFinished) endSock();
        else res.once('finish', endSock);
      }
    };
    req.once('end', onEnd);
    req.once('close', stopDrain);
    req.once('error', stopDrain);
    sock?.once('close', stopDrain);
    drainTimer = setTimeout(() => {
      stopDrain();
      try { req.destroy(); } catch { /* ignore */ }
    }, drainTimeoutMs);
    drainTimer.unref?.();
    req.resume();
  }
  sendJson(res, 413, body);
}

export function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  const rawLen = singleHeader(req.headers['content-length']);
  if (rawLen !== undefined) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      return Promise.resolve({ ok: false, status: 413, error: 'payload_too_large' });
    }
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const finish = (result: { ok: true; data: unknown } | { ok: false; status: number; error: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      if ((total += chunk.length) > maxBytes) {
        chunks.length = 0;
        req.pause();
        finish({ ok: false, status: 413, error: 'payload_too_large' });
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      if (settled) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        finish({ ok: true, data: text ? JSON.parse(text) : {} });
      } catch {
        finish({ ok: false, status: 400, error: 'invalid_json' });
      }
    };
    const onError = () => finish({ ok: false, status: 400, error: 'body_read_error' });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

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

export function sanitizePathForLog(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const pathname = rawUrl.slice(0, qIdx);
  try {
    const keys = [...new URLSearchParams(rawUrl.slice(qIdx + 1)).keys()].map((k) =>
      SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) ? `${k}=[redacted]` : k,
    );
    return keys.length > 0 ? `${pathname}?keys=${keys.join(',')}` : pathname;
  } catch {
    return pathname;
  }
}

export function createDefaultLogger(enabled = true): RelayLogger {
  return (entry: RelayLogEvent) => {
    if (!enabled) return;
    const record: Record<string, unknown> = { ts: new Date().toISOString(), level: entry.level, event: entry.event };
    if (entry.machineId) record.machineId = entry.machineId;
    if (entry.method) record.method = entry.method;
    if (entry.path) record.path = sanitizePathForLog(entry.path);
    if (entry.status !== undefined) record.status = entry.status;
    if (entry.streamId) record.streamId = entry.streamId;
    if (entry.reason) record.reason = entry.reason;
    if (entry.durationMs !== undefined) record.durationMs = entry.durationMs;
    process[entry.level === 'error' ? 'stderr' : 'stdout'].write(`${JSON.stringify(record)}\n`);
  };
}
