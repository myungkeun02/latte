import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import type {
  AlertPushPayload,
  LiveActivityPushPayload,
  PushEnvironment,
  PushSendRequest,
  PushSendResponse,
} from './protocol.js';

const TOKEN_TTL_MS = 50 * 60_000; // 50 minutes (Apple allows up to 60 minutes)
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_EXPIRATION_SECONDS = 86_400;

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

/**
 * Persistent HTTP/2 transport with one long-lived session per APNs host
 * (`api.push.apple.com` and `api.sandbox.push.apple.com`).
 */
export function createHttp2ApnsTransport(): ApnsTransport {
  const sessions = new Map<string, http2.ClientHttp2Session>();

  const drop = (origin: string, session: http2.ClientHttp2Session): void => {
    if (sessions.get(origin) === session) sessions.delete(origin);
    try {
      if (!session.closed && !session.destroyed) session.destroy();
    } catch {
      // Session already closed
    }
  };

  const sessionFor = (origin: string): http2.ClientHttp2Session => {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(origin);
    session.on('error', () => drop(origin, session));
    session.on('goaway', () => drop(origin, session));
    session.on('close', () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    });
    sessions.set(origin, session);
    return session;
  };

  return {
    send(req: ApnsRawRequest): Promise<ApnsRawResult> {
      return new Promise<ApnsRawResult>((resolve) => {
        const session = sessionFor(`https://${req.host}`);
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
          finish({ status: 0, reason: 'TransportError' });
          return;
        }

        stream.setEncoding('utf8');
        stream.on('response', (headers) => {
          status = Number(headers[':status']) || 0;
          const rawId = headers['apns-id'];
          if (typeof rawId === 'string') apnsId = rawId;
        });
        stream.on('data', (chunk: string) => {
          if (body.length < 4096) body += chunk;
        });
        stream.on('end', () => {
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
      for (const [origin, session] of sessions) {
        drop(origin, session);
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
        request.kind === 'alert' && request.expirationSeconds !== undefined
          ? request.expirationSeconds === 0
            ? 0
            : nowSec + request.expirationSeconds
          : nowSec + DEFAULT_EXPIRATION_SECONDS;

      const bodyObj =
        request.kind === 'alert'
          ? buildAlertApnsBody(request)
          : buildLiveActivityApnsBody(request, nowSec);

      const headers: Record<string, string> = {
        'apns-topic': expectedTopic,
        'apns-push-type': request.kind === 'liveactivity' ? 'liveactivity' : 'alert',
        'apns-priority': String(request.priority ?? 10),
        'apns-expiration': String(expirationSec),
        'content-type': 'application/json',
      };
      if (request.collapseId) {
        headers['apns-collapse-id'] = request.collapseId;
      }

      if (mode === 'live') {
        headers.authorization = `bearer ${getJwt(at)}`;
      } else {
        headers.authorization = 'bearer dry-run-token';
      }

      const rawReq: ApnsRawRequest = {
        host: apnsHostFor(request.environment),
        path: `/3/device/${encodeURIComponent(request.token)}`,
        headers,
        body: JSON.stringify(bodyObj),
      };

      let result: ApnsRawResult;
      if (mode === 'live' && transport) {
        try {
          result = await transport.send(rawReq);
        } catch {
          result = { status: 0, reason: 'TransportError' };
        }
      } else if (config.mockHandler) {
        result = await config.mockHandler(rawReq, request);
      } else if (config.transport) {
        result = await config.transport.send(rawReq);
      } else {
        // Default dry-run response for OSS local development & testing
        if (request.token.startsWith('mock_410_')) {
          result = { status: 410, reason: 'Unregistered' };
        } else if (request.token.startsWith('mock_bad_token_')) {
          result = { status: 400, reason: 'BadDeviceToken' };
        } else {
          result = { status: 200, apnsId: `dryrun-${crypto.randomUUID()}` };
        }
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
