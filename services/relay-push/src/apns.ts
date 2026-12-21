import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import { APNS_MAX_PAYLOAD_BYTES, type PushSendRequest, type PushSendResponse } from './protocol.js';

const TOKEN_TTL_MS = 50 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_EXPIRATION_SECONDS = 86_400;
const HTTP2_IDLE_PING_INTERVAL_MS = 45_000;
const HTTP2_PING_TIMEOUT_MS = 10_000;
const CLEAR_TOKEN_400_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered']);

export interface ApnsRawRequest { host: string; path: string; headers: Record<string, string>; body: string }
export interface ApnsRawResult { status: number; reason?: string; apnsId?: string }
export interface ApnsTransport { send(req: ApnsRawRequest): Promise<ApnsRawResult>; close?(): void }

export interface ApnsServiceConfig {
  bundleId: string;
  teamId?: string;
  keyId?: string;
  keyPath?: string;
  keyPem?: string;
  dryRun?: boolean;
  transport?: ApnsTransport;
  mockHandler?: (req: ApnsRawRequest, push: PushSendRequest) => Promise<ApnsRawResult> | ApnsRawResult;
  now?: () => Date;
}

export interface ApnsService {
  readonly mode: 'live' | 'dry-run';
  readonly bundleId: string;
  sendPush(request: PushSendRequest): Promise<PushSendResponse>;
  close(): void;
}

export const shouldClearApnsToken = (status: number, reason?: string): boolean =>
  status === 410 || (status === 400 && Boolean(reason && CLEAR_TOKEN_400_REASONS.has(reason)));

const b64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');
const normalizePem = (pem: string): string => (pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem);

/** Signs an APNs ES256 provider JWT using IEEE P1363 raw (r || s) ECDSA encoding. */
export function signApnsJwt(teamId: string, keyId: string, privateKeyPem: string | Buffer, issuedAtSeconds: number): string {
  const signingInput = `${b64url(JSON.stringify({ alg: 'ES256', kid: keyId }))}.${b64url(JSON.stringify({ iss: teamId, iat: issuedAtSeconds }))}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), { key: privateKeyPem, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64url(sig)}`;
}

interface Http2SessionEntry {
  session: http2.ClientHttp2Session;
  lastActivityMs: number;
  pingTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
}

export function createHttp2ApnsTransport(
  options: { idlePingIntervalMs?: number; pingTimeoutMs?: number } = {},
): ApnsTransport {
  const idlePingIntervalMs = options.idlePingIntervalMs ?? HTTP2_IDLE_PING_INTERVAL_MS;
  const pingTimeoutMs = options.pingTimeoutMs ?? HTTP2_PING_TIMEOUT_MS;
  const sessions = new Map<string, Http2SessionEntry>();

  const clearTimers = (e: Http2SessionEntry) => {
    if (e.pingTimer) { clearInterval(e.pingTimer); e.pingTimer = undefined; }
    if (e.pongTimer) { clearTimeout(e.pongTimer); e.pongTimer = undefined; }
  };

  const drop = (origin: string, e: Http2SessionEntry) => {
    clearTimers(e);
    if (sessions.get(origin) === e) sessions.delete(origin);
    try { if (!e.session.closed && !e.session.destroyed) e.session.destroy(); } catch { /* closed */ }
  };

  const sessionFor = (origin: string): Http2SessionEntry => {
    const existing = sessions.get(origin);
    if (existing && !existing.session.closed && !existing.session.destroyed) return existing;

    const session = http2.connect(origin);
    const entry: Http2SessionEntry = { session, lastActivityMs: Date.now() };
    session.on('error', () => drop(origin, entry));
    session.on('goaway', () => drop(origin, entry));
    session.on('close', () => { clearTimers(entry); if (sessions.get(origin) === entry) sessions.delete(origin); });

    entry.pingTimer = setInterval(() => {
      if (session.closed || session.destroyed) { drop(origin, entry); return; }
      if (Date.now() - entry.lastActivityMs < idlePingIntervalMs || entry.pongTimer) return;
      entry.pongTimer = setTimeout(() => drop(origin, entry), pingTimeoutMs);
      entry.pongTimer.unref?.();
      try {
        session.ping((err) => {
          if (entry.pongTimer) { clearTimeout(entry.pongTimer); entry.pongTimer = undefined; }
          if (err) drop(origin, entry);
          else entry.lastActivityMs = Date.now();
        });
      } catch { drop(origin, entry); }
    }, idlePingIntervalMs);
    entry.pingTimer.unref?.();
    sessions.set(origin, entry);
    return entry;
  };

  return {
    send(req: ApnsRawRequest): Promise<ApnsRawResult> {
      return new Promise((resolve) => {
        const origin = `https://${req.host}`;
        const entry = sessionFor(origin);
        entry.lastActivityMs = Date.now();
        let settled = false;
        let status = 0;
        let apnsId: string | undefined;
        let body = '';
        let timer: NodeJS.Timeout | undefined;

        const finish = (result: ApnsRawResult) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(result);
        };

        let stream: http2.ClientHttp2Stream;
        try {
          stream = entry.session.request({ ':method': 'POST', ':path': req.path, ':scheme': 'https', ':authority': req.host, ...req.headers });
        } catch {
          drop(origin, entry);
          finish({ status: 0, reason: 'TransportError' });
          return;
        }

        stream.setEncoding('utf8');
        stream.on('response', (headers) => {
          entry.lastActivityMs = Date.now();
          status = Number(headers[':status']) || 0;
          if (typeof headers['apns-id'] === 'string') apnsId = headers['apns-id'];
        });
        stream.on('data', (chunk: string) => { if (body.length < 4096) body += chunk; });
        stream.on('end', () => {
          entry.lastActivityMs = Date.now();
          let reason: string | undefined;
          if (body) {
            try {
              const parsed = JSON.parse(body) as { reason?: unknown };
              if (typeof parsed.reason === 'string') reason = parsed.reason;
            } catch { /* non-JSON body */ }
          }
          finish({ status, ...(reason ? { reason } : {}), ...(apnsId ? { apnsId } : {}) });
        });
        stream.on('error', () => finish({ status: 0, reason: 'TransportError' }));
        stream.end(req.body);

        timer = setTimeout(() => {
          try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch { /* closed */ }
          finish({ status: 0, reason: 'Timeout' });
        }, REQUEST_TIMEOUT_MS);
        timer.unref?.();
      });
    },
    close(): void {
      for (const [origin, entry] of sessions) drop(origin, entry);
      sessions.clear();
    },
  };
}

function copyCustomData(data?: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (data) for (const [k, v] of Object.entries(data)) if (k !== 'aps') payload[k] = v;
  return payload;
}

function buildApnsBody(req: PushSendRequest, nowSec: number): Record<string, unknown> {
  if (req.kind === 'background') return { ...copyCustomData(req.data), aps: { 'content-available': 1 } };
  if (req.kind === 'liveactivity') {
    return {
      aps: {
        timestamp: req.timestamp ?? nowSec,
        event: req.event,
        'content-state': req.contentState,
        ...(req.staleDate !== undefined ? { 'stale-date': req.staleDate } : {}),
        ...(req.dismissalDate !== undefined ? { 'dismissal-date': req.dismissalDate } : {}),
        ...(req.alert ? { alert: { title: req.alert.title, body: req.alert.body, ...(req.alert.sound ? { sound: req.alert.sound } : {}) } } : {}),
      },
    };
  }
  return {
    ...copyCustomData(req.data),
    aps: {
      alert: { title: req.alert.title, ...(req.alert.subtitle ? { subtitle: req.alert.subtitle } : {}), body: req.alert.body },
      sound: req.sound ?? 'default',
      ...(req.badge !== undefined ? { badge: req.badge } : {}),
      ...(req.category ? { category: req.category } : {}),
      ...(req.interruptionLevel ? { 'interruption-level': req.interruptionLevel } : {}),
      ...(req.threadId ? { 'thread-id': req.threadId } : {}),
      ...(req.mutableContent ? { 'mutable-content': 1 } : {}),
    },
  };
}

/** Keeps serialized UTF-8 APNs JSON <= 4,096 bytes, truncating `aps.alert.body` on code-point boundaries with `…`. */
export function fitApnsPayload(bodyObj: Record<string, unknown>): string | null {
  const initial = JSON.stringify(bodyObj);
  if (Buffer.byteLength(initial, 'utf8') <= APNS_MAX_PAYLOAD_BYTES) return initial;

  const alert = (bodyObj.aps as Record<string, unknown> | undefined)?.alert as Record<string, unknown> | undefined;
  if (!alert || typeof alert.body !== 'string' || !alert.body) return null;

  const original = alert.body;
  alert.body = '';
  let bestSerialized = JSON.stringify(bodyObj);
  if (Buffer.byteLength(bestSerialized, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    alert.body = original;
    return null;
  }

  const chars = Array.from(original);
  let lo = 0;
  let hi = chars.length;
  let bestStr = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = mid < chars.length ? `${chars.slice(0, mid).join('')}…` : original;
    alert.body = candidate;
    const serialized = JSON.stringify(bodyObj);
    if (Buffer.byteLength(serialized, 'utf8') <= APNS_MAX_PAYLOAD_BYTES) {
      bestStr = candidate;
      bestSerialized = serialized;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  alert.body = bestStr;
  return bestSerialized;
}

const isRetryable = (r: ApnsRawResult): boolean =>
  (r.status === 403 && r.reason === 'ExpiredProviderToken') || r.status === 503 || (r.status === 0 && r.reason === 'TransportError');

export function createApnsService(config: ApnsServiceConfig): ApnsService {
  const bundleId = config.bundleId.trim();
  if (!bundleId) throw new Error('APNS_BUNDLE_ID is required');

  const now = config.now ?? (() => new Date());
  const keyPem = config.dryRun
    ? undefined
    : config.keyPem?.trim()
      ? normalizePem(config.keyPem.trim())
      : config.keyPath?.trim()
        ? fs.readFileSync(config.keyPath, 'utf8')
        : undefined;
  const mode: 'live' | 'dry-run' = !config.dryRun && keyPem && config.keyId && config.teamId ? 'live' : 'dry-run';
  const transport = config.transport ?? (mode === 'live' ? createHttp2ApnsTransport() : undefined);
  let cachedToken: { jwt: string; issuedAtSec: number } | undefined;

  const getJwt = (at: Date): string => {
    const atMs = at.getTime();
    if (cachedToken && atMs - cachedToken.issuedAtSec * 1_000 < TOKEN_TTL_MS) return cachedToken.jwt;
    const issuedAtSec = Math.floor(atMs / 1_000);
    cachedToken = { jwt: signApnsJwt(config.teamId!, config.keyId!, keyPem!, issuedAtSec), issuedAtSec };
    return cachedToken.jwt;
  };

  return {
    mode,
    bundleId,

    async sendPush(request: PushSendRequest): Promise<PushSendResponse> {
      const expectedTopic = request.kind === 'liveactivity' ? `${bundleId}.push-type.liveactivity` : bundleId;
      if ((request.topic ?? expectedTopic) !== expectedTopic) {
        return { ok: false, status: 403, reason: 'InvalidTopic', shouldClearToken: false };
      }

      const at = now();
      const nowSec = Math.floor(at.getTime() / 1_000);
      const exp =
        request.kind !== 'liveactivity' && request.expirationSeconds !== undefined
          ? (request.expirationSeconds === 0 ? 0 : nowSec + request.expirationSeconds)
          : nowSec + DEFAULT_EXPIRATION_SECONDS;

      const serializedBody = fitApnsPayload(buildApnsBody(request, nowSec));
      if (serializedBody === null) {
        return { ok: false, status: 413, reason: 'PayloadTooLarge', shouldClearToken: false };
      }

      const makeRawReq = (ts: Date): ApnsRawRequest => ({
        host: request.environment === 'development' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com',
        path: `/3/device/${encodeURIComponent(request.token)}`,
        headers: {
          'apns-topic': expectedTopic,
          'apns-push-type': request.kind,
          'apns-priority': String(request.priority ?? (request.kind === 'background' ? 5 : 10)),
          'apns-expiration': String(exp),
          'content-type': 'application/json',
          authorization: mode === 'live' ? `bearer ${getJwt(ts)}` : 'bearer dry-run-token',
          ...(request.collapseId ? { 'apns-collapse-id': request.collapseId } : {}),
        },
        body: serializedBody,
      });

      const dispatch = async (rawReq: ApnsRawRequest): Promise<ApnsRawResult> => {
        const activeTransport = mode === 'live' ? transport : config.mockHandler ? undefined : config.transport;
        if (activeTransport) {
          try { return await activeTransport.send(rawReq); } catch { return { status: 0, reason: 'TransportError' }; }
        }
        if (config.mockHandler) return await config.mockHandler(rawReq, request);
        if (request.token.startsWith('mock_410_')) return { status: 410, reason: 'Unregistered' };
        if (request.token.startsWith('mock_bad_token_')) return { status: 400, reason: 'BadDeviceToken' };
        return { status: 200, apnsId: `dryrun-${crypto.randomUUID()}` };
      };

      let result = await dispatch(makeRawReq(at));
      if (isRetryable(result)) {
        if (result.status === 403 && result.reason === 'ExpiredProviderToken') cachedToken = undefined;
        result = await dispatch(makeRawReq(now()));
      }

      return {
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        ...(result.reason ? { reason: result.reason } : {}),
        shouldClearToken: shouldClearApnsToken(result.status, result.reason),
        ...(result.apnsId ? { apnsId: result.apnsId } : {}),
        ...(mode === 'dry-run' ? { dryRun: true } : {}),
      };
    },

    close(): void { transport?.close?.(); },
  };
}
