import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import {
  APNS_MAX_PAYLOAD_BYTES,
  type AlertPushPayload,
  type BackgroundPushPayload,
  type LiveActivityPushPayload,
  type PushEnvironment,
  type PushSendRequest,
  type PushSendResponse,
} from './protocol.js';

const TOKEN_TTL_MS = 50 * 60_000; // 50 minutes (Apple allows up to 60 minutes)
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_EXPIRATION_SECONDS = 86_400;
const HTTP2_IDLE_PING_INTERVAL_MS = 45_000;
const HTTP2_PING_TIMEOUT_MS = 10_000;

const CLEAR_TOKEN_400_REASONS = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'Unregistered',
]);

export interface ApnsRawRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsRawResult {
  status: number;
  reason?: string;
  apnsId?: string;
}

export interface ApnsTransport {
  send(req: ApnsRawRequest): Promise<ApnsRawResult>;
  close?(): void;
}

export interface ApnsServiceConfig {
  /** iOS app bundle ID (e.g. "dev.axstudio.app"). Required for strict topic validation. */
  bundleId: string;
  teamId?: string;
  keyId?: string;
  /** Path to Apple APNs .p8 private key file. */
  keyPath?: string;
  /** Inline PEM content of the .p8 private key (newlines or literal \n supported). */
  keyPem?: string;
  /** Force dry-run/mock mode even if credentials are present. */
  dryRun?: boolean;
  /** Optional custom transport (for unit/integration tests or custom HTTP/2 client). */
  transport?: ApnsTransport;
  /** Optional mock handler used in dry-run mode (defaults to 200 OK; tokens starting with "mock_410_" return 410 Unregistered). */
  mockHandler?: (req: ApnsRawRequest, push: PushSendRequest) => Promise<ApnsRawResult> | ApnsRawResult;
  now?: () => Date;
}

export interface ApnsService {
  readonly mode: 'live' | 'dry-run';
  readonly bundleId: string;
  sendPush(request: PushSendRequest): Promise<PushSendResponse>;
  close(): void;
}

export function shouldClearApnsToken(status: number, reason?: string): boolean {
  if (status === 410) return true;
  if (status === 400 && reason && CLEAR_TOKEN_400_REASONS.has(reason)) return true;
  return false;
}

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function normalizePem(pem: string): string {
  return pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem;
}

/**
 * Signs an APNs ES256 provider JWT: header `{ alg: "ES256", kid }`, claims `{ iss, iat }`,
 * IEEE P1363 raw (r || s) ECDSA signature.
 */
export function signApnsJwt(
  teamId: string,
  keyId: string,
  privateKeyPem: string | Buffer,
  issuedAtSeconds: number,
): string {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: issuedAtSeconds }));
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${b64url(signature)}`;
}

interface Http2SessionEntry {
  session: http2.ClientHttp2Session;
  lastActivityMs: number;
  pingTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
}

/**
 * Persistent HTTP/2 transport with one long-lived session per APNs host
 * (`api.push.apple.com` and `api.sandbox.push.apple.com`) and 45s idle ping keepalive.
 */
export function createHttp2ApnsTransport(
  options: { idlePingIntervalMs?: number; pingTimeoutMs?: number } = {},
): ApnsTransport {
  const idlePingIntervalMs = options.idlePingIntervalMs ?? HTTP2_IDLE_PING_INTERVAL_MS;
  const pingTimeoutMs = options.pingTimeoutMs ?? HTTP2_PING_TIMEOUT_MS;
  const sessions = new Map<string, Http2SessionEntry>();

  const clearTimers = (entry: Http2SessionEntry): void => {
    if (entry.pingTimer) {
      clearInterval(entry.pingTimer);
      entry.pingTimer = undefined;
    }
    if (entry.pongTimer) {
      clearTimeout(entry.pongTimer);
      entry.pongTimer = undefined;
    }
  };

  const drop = (origin: string, entry: Http2SessionEntry): void => {
    clearTimers(entry);
    if (sessions.get(origin) === entry) sessions.delete(origin);
    try {
      if (!entry.session.closed && !entry.session.destroyed) entry.session.destroy();
    } catch {
      // Session already closed
    }
  };

  const sessionFor = (origin: string): Http2SessionEntry => {
    const existing = sessions.get(origin);
    if (existing && !existing.session.closed && !existing.session.destroyed) {
      return existing;
    }
    const session = http2.connect(origin);
    const entry: Http2SessionEntry = {
      session,
      lastActivityMs: Date.now(),
    };
    session.on('error', () => drop(origin, entry));
    session.on('goaway', () => drop(origin, entry));
    session.on('close', () => {
      clearTimers(entry);
      if (sessions.get(origin) === entry) sessions.delete(origin);
    });

    entry.pingTimer = setInterval(() => {
      if (session.closed || session.destroyed) {
        drop(origin, entry);
        return;
      }
      if (Date.now() - entry.lastActivityMs < idlePingIntervalMs) return;
      if (entry.pongTimer) return;

      entry.pongTimer = setTimeout(() => {
        drop(origin, entry);
      }, pingTimeoutMs);
      entry.pongTimer.unref?.();

      try {
        session.ping((err) => {
          if (entry.pongTimer) {
            clearTimeout(entry.pongTimer);
            entry.pongTimer = undefined;
          }
          if (err) {
            drop(origin, entry);
          } else {
            entry.lastActivityMs = Date.now();
          }
        });
      } catch {
        drop(origin, entry);
      }
    }, idlePingIntervalMs);
    entry.pingTimer.unref?.();

    sessions.set(origin, entry);
    return entry;
  };

  return {
    send(req: ApnsRawRequest): Promise<ApnsRawResult> {
      return new Promise<ApnsRawResult>((resolve) => {
        const entry = sessionFor(`https://${req.host}`);
        const session = entry.session;
        entry.lastActivityMs = Date.now();
        let settled = false;
        let status = 0;
        let apnsId: string | undefined;
        let body = '';
        let timer: NodeJS.Timeout | undefined;

        const finish = (result: ApnsRawResult): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(result);
        };

        let stream: http2.ClientHttp2Stream;
        try {
          stream = session.request({
            ':method': 'POST',
            ':path': req.path,
            ':scheme': 'https',
            ':authority': req.host,
            ...req.headers,
          });
        } catch {
          drop(`https://${req.host}`, entry);
          finish({ status: 0, reason: 'TransportError' });
          return;
        }

        stream.setEncoding('utf8');
        stream.on('response', (headers) => {
          entry.lastActivityMs = Date.now();
          status = Number(headers[':status']) || 0;
          const rawId = headers['apns-id'];
          if (typeof rawId === 'string') apnsId = rawId;
        });
        stream.on('data', (chunk: string) => {
          if (body.length < 4096) body += chunk;
        });
        stream.on('end', () => {
          entry.lastActivityMs = Date.now();
          let reason: string | undefined;
          if (body.length > 0) {
            try {
              const parsed = JSON.parse(body) as { reason?: unknown };
              if (typeof parsed.reason === 'string') reason = parsed.reason;
            } catch {
              // Non-JSON response body
            }
          }
          finish({
            status,
            ...(reason ? { reason } : {}),
            ...(apnsId ? { apnsId } : {}),
          });
        });
        stream.on('error', () => finish({ status: 0, reason: 'TransportError' }));
        stream.end(req.body);

        timer = setTimeout(() => {
          try {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          } catch {
            // Already closed
          }
          finish({ status: 0, reason: 'Timeout' });
        }, REQUEST_TIMEOUT_MS);
        timer.unref?.();
      });
    },
    close(): void {
      for (const [origin, entry] of sessions) {
        drop(origin, entry);
      }
      sessions.clear();
    },
  };
}

function apnsHostFor(environment: PushEnvironment): string {
  return environment === 'development' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
}

function buildAlertApnsBody(req: AlertPushPayload): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    alert: {
      title: req.alert.title,
      ...(req.alert.subtitle ? { subtitle: req.alert.subtitle } : {}),
      body: req.alert.body,
    },
    sound: req.sound ?? 'default',
    ...(req.badge !== undefined ? { badge: req.badge } : {}),
    ...(req.category ? { category: req.category } : {}),
    ...(req.interruptionLevel ? { 'interruption-level': req.interruptionLevel } : {}),
    ...(req.threadId ? { 'thread-id': req.threadId } : {}),
    ...(req.mutableContent ? { 'mutable-content': 1 } : {}),
  };

  const payload: Record<string, unknown> = {};
  if (req.data) {
    for (const [k, v] of Object.entries(req.data)) {
      if (k !== 'aps') payload[k] = v;
    }
  }
  payload.aps = aps;
  return payload;
}

function buildLiveActivityApnsBody(req: LiveActivityPushPayload, nowSec: number): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    timestamp: req.timestamp ?? nowSec,
    event: req.event,
    'content-state': req.contentState,
    ...(req.staleDate !== undefined ? { 'stale-date': req.staleDate } : {}),
    ...(req.dismissalDate !== undefined ? { 'dismissal-date': req.dismissalDate } : {}),
    ...(req.alert
      ? {
          alert: {
            title: req.alert.title,
            body: req.alert.body,
            ...(req.alert.sound ? { sound: req.alert.sound } : {}),
          },
        }
      : {}),
  };
  return { aps };
}

function buildBackgroundApnsBody(req: BackgroundPushPayload): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (req.data) {
    for (const [k, v] of Object.entries(req.data)) {
      if (k !== 'aps') payload[k] = v;
    }
  }
  payload.aps = { 'content-available': 1 };
  return payload;
}

/**
 * Ensures the serialized UTF-8 APNs JSON payload stays within Apple's 4,096-byte limit.
 * If oversized and `aps.alert.body` is present, safely truncates `alert.body` on Unicode
 * code-point boundaries with an ellipsis (`…`). Returns `null` if the payload still exceeds
 * 4,096 bytes even with an empty body.
 */
export function fitApnsPayload(bodyObj: Record<string, unknown>): string | null {
  const initial = JSON.stringify(bodyObj);
  if (Buffer.byteLength(initial, 'utf8') <= APNS_MAX_PAYLOAD_BYTES) {
    return initial;
  }

  const aps = bodyObj.aps as Record<string, unknown> | undefined;
  const alert = aps?.alert as Record<string, unknown> | undefined;
  if (!alert || typeof alert.body !== 'string' || alert.body.length === 0) {
    return null;
  }

  const originalBody = alert.body;
  alert.body = '';
  const emptySerialized = JSON.stringify(bodyObj);
  if (Buffer.byteLength(emptySerialized, 'utf8') > APNS_MAX_PAYLOAD_BYTES) {
    alert.body = originalBody;
    return null;
  }

  const codePoints = Array.from(originalBody);
  let lo = 0;
  let hi = codePoints.length;
  let bestStr = '';
  let bestSerialized = emptySerialized;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = mid < codePoints.length ? `${codePoints.slice(0, mid).join('')}…` : originalBody;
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

function isRetryableApnsResult(result: ApnsRawResult): boolean {
  if (result.status === 403 && result.reason === 'ExpiredProviderToken') return true;
  if (result.status === 503) return true;
  if (result.status === 0 && result.reason === 'TransportError') return true;
  return false;
}

function resolveExpectedTopic(bundleId: string, kind: PushSendRequest['kind']): string {
  return kind === 'liveactivity' ? `${bundleId}.push-type.liveactivity` : bundleId;
}

function loadPrivateKeyPem(config: ApnsServiceConfig): string | undefined {
  if (config.keyPem && config.keyPem.trim().length > 0) {
    return normalizePem(config.keyPem.trim());
  }
  if (config.keyPath && config.keyPath.trim().length > 0) {
    return fs.readFileSync(config.keyPath, 'utf8');
  }
  return undefined;
}

export function createApnsService(config: ApnsServiceConfig): ApnsService {
  const bundleId = config.bundleId.trim();
  if (!bundleId) {
    throw new Error('APNS_BUNDLE_ID is required');
  }

  const now = config.now ?? (() => new Date());
  const keyPem = config.dryRun ? undefined : loadPrivateKeyPem(config);
  const hasLiveCredentials = Boolean(!config.dryRun && keyPem && config.keyId && config.teamId);
  const mode: 'live' | 'dry-run' = hasLiveCredentials ? 'live' : 'dry-run';

  const transport: ApnsTransport | undefined =
    config.transport ?? (mode === 'live' ? createHttp2ApnsTransport() : undefined);

  let cachedToken: { jwt: string; issuedAtSec: number } | undefined;

  const getJwt = (at: Date): string => {
    const atMs = at.getTime();
    if (cachedToken && atMs - cachedToken.issuedAtSec * 1_000 < TOKEN_TTL_MS) {
      return cachedToken.jwt;
    }
    const issuedAtSec = Math.floor(atMs / 1_000);
    const jwt = signApnsJwt(config.teamId!, config.keyId!, keyPem!, issuedAtSec);
    cachedToken = { jwt, issuedAtSec };
    return jwt;
  };

  return {
    mode,
    bundleId,

    async sendPush(request: PushSendRequest): Promise<PushSendResponse> {
      const expectedTopic = resolveExpectedTopic(bundleId, request.kind);
      const effectiveTopic = request.topic ?? expectedTopic;

      // Strict topic validation prevents abuse for arbitrary bundle IDs.
      if (effectiveTopic !== expectedTopic) {
        return {
          ok: false,
          status: 403,
          reason: 'InvalidTopic',
          shouldClearToken: false,
        };
      }

      const at = now();
      const nowSec = Math.floor(at.getTime() / 1_000);
      const expirationSec =
        (request.kind === 'alert' || request.kind === 'background') && request.expirationSeconds !== undefined
          ? request.expirationSeconds === 0
            ? 0
            : nowSec + request.expirationSeconds
          : nowSec + DEFAULT_EXPIRATION_SECONDS;

      const bodyObj =
        request.kind === 'alert'
          ? buildAlertApnsBody(request)
          : request.kind === 'background'
            ? buildBackgroundApnsBody(request)
            : buildLiveActivityApnsBody(request, nowSec);

      const serializedBody = fitApnsPayload(bodyObj);
      if (serializedBody === null) {
        return {
          ok: false,
          status: 413,
          reason: 'PayloadTooLarge',
          shouldClearToken: false,
        };
      }

      const defaultPriority = request.kind === 'background' ? 5 : 10;
      const pushType =
        request.kind === 'liveactivity'
          ? 'liveactivity'
          : request.kind === 'background'
            ? 'background'
            : 'alert';

      const buildHeaders = (timestamp: Date): Record<string, string> => {
        const hdrs: Record<string, string> = {
          'apns-topic': expectedTopic,
          'apns-push-type': pushType,
          'apns-priority': String(request.priority ?? defaultPriority),
          'apns-expiration': String(expirationSec),
          'content-type': 'application/json',
          authorization: mode === 'live' ? `bearer ${getJwt(timestamp)}` : 'bearer dry-run-token',
        };
        if (request.collapseId) {
          hdrs['apns-collapse-id'] = request.collapseId;
        }
        return hdrs;
      };

      const dispatch = async (rawReq: ApnsRawRequest): Promise<ApnsRawResult> => {
        if (mode === 'live' && transport) {
          try {
            return await transport.send(rawReq);
          } catch {
            return { status: 0, reason: 'TransportError' };
          }
        }
        if (config.mockHandler) {
          return await config.mockHandler(rawReq, request);
        }
        if (config.transport) {
          try {
            return await config.transport.send(rawReq);
          } catch {
            return { status: 0, reason: 'TransportError' };
          }
        }
        // Default dry-run response for OSS local development & testing
        if (request.token.startsWith('mock_410_')) {
          return { status: 410, reason: 'Unregistered' };
        }
        if (request.token.startsWith('mock_bad_token_')) {
          return { status: 400, reason: 'BadDeviceToken' };
        }
        return { status: 200, apnsId: `dryrun-${crypto.randomUUID()}` };
      };

      const makeRawReq = (timestamp: Date): ApnsRawRequest => ({
        host: apnsHostFor(request.environment),
        path: `/3/device/${encodeURIComponent(request.token)}`,
        headers: buildHeaders(timestamp),
        body: serializedBody,
      });

      let result = await dispatch(makeRawReq(at));

      // Single automatic retry for ExpiredProviderToken (after invalidating JWT cache), 503, or TransportError
      if (isRetryableApnsResult(result)) {
        if (result.status === 403 && result.reason === 'ExpiredProviderToken') {
          cachedToken = undefined;
        }
        result = await dispatch(makeRawReq(now()));
      }

      const ok = result.status >= 200 && result.status < 300;
      return {
        ok,
        status: result.status,
        ...(result.reason ? { reason: result.reason } : {}),
        shouldClearToken: shouldClearApnsToken(result.status, result.reason),
        ...(result.apnsId ? { apnsId: result.apnsId } : {}),
        ...(mode === 'dry-run' ? { dryRun: true } : {}),
      };
    },

    close(): void {
      transport?.close?.();
    },
  };
}
