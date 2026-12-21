import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import { APNS_MAX_PAYLOAD_BYTES, type PushSendRequest, type PushSendResponse } from './protocol.js';

const TOKEN_TTL_MS = 50 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_EXPIRATION_SECONDS = 86_400;
const HTTP2_IDLE_PING_INTERVAL_MS = 45_000;
const HTTP2_PING_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_429_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const CLEAR_TOKEN_400_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered']);

export interface ApnsRawRequest { host: string; path: string; headers: Record<string, string>; body: string }
export interface ApnsRawResult { status: number; reason?: string; apnsId?: string; retryAfterSec?: number }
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
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function parseRetryAfterSec(
  raw: string | string[] | number | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw) : undefined;
  }
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const secs = Number.parseFloat(value);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs) : undefined;
  }
  const parsedMs = Date.parse(value);
  if (Number.isFinite(parsedMs)) {
    return Math.max(0, Math.ceil((parsedMs - nowMs) / 1_000));
  }
  return undefined;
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
        let retryAfterSec: number | undefined;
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
          retryAfterSec = parseRetryAfterSec(headers['retry-after']);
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
          finish({
            status,
            ...(reason ? { reason } : {}),
            ...(apnsId ? { apnsId } : {}),
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
          });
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

const isImmediateRetryable = (r: ApnsRawResult): boolean =>
  (r.status === 403 && r.reason === 'ExpiredProviderToken') || r.status === 503 || (r.status === 0 && r.reason === 'TransportError');

function isDismissPush(req: PushSendRequest): boolean {
  return req.kind === 'background' && req.data?.action === 'dismiss';
}

function effectiveCollapseId(req: PushSendRequest): string | undefined {
  if (req.collapseId) return req.collapseId;
  if (req.kind !== 'liveactivity' && typeof req.data?.collapseId === 'string' && req.data.collapseId.trim()) {
    return req.data.collapseId.trim();
  }
  return undefined;
}

interface QueuedPushJob {
  request: PushSendRequest;
  expectedTopic: string;
  serializedBody: string;
  collapseId?: string;
  cancelled: boolean;
  resolve: (result: PushSendResponse) => void;
}

interface DeviceQueue {
  running: boolean;
  activeJob?: QueuedPushJob;
  items: QueuedPushJob[];
}

export function createApnsService(config: ApnsServiceConfig): ApnsService {
  const bundleId = config.bundleId.trim();
  if (!bundleId) throw new Error('APNS_BUNDLE_ID is required');

  const now = config.now ?? (() => new Date());
  const maxAttempts = Math.max(1, config.maxAttempts ?? DEFAULT_MAX_429_ATTEMPTS);
  const retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const maxRetryAfterMs = Math.max(0, config.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS);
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
  let closed = false;
  const deviceQueues = new Map<string, DeviceQueue>();
  const pendingSleepResolvers = new Set<() => void>();

  const defaultSleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (closed || ms <= 0) { resolve(); return; }
      const done = () => {
        pendingSleepResolvers.delete(cancel);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      const cancel = () => {
        clearTimeout(timer);
        done();
      };
      pendingSleepResolvers.add(cancel);
    });
  const sleepFn = config.sleep ?? defaultSleep;

  const cancelledResponse = (): PushSendResponse => ({
    ok: true,
    status: 204,
    reason: 'CancelledByDismiss',
    shouldClearToken: false,
    ...(mode === 'dry-run' ? { dryRun: true } : {}),
  });

  const getJwt = (at: Date): string => {
    const atMs = at.getTime();
    if (cachedToken && atMs - cachedToken.issuedAtSec * 1_000 < TOKEN_TTL_MS) return cachedToken.jwt;
    const issuedAtSec = Math.floor(atMs / 1_000);
    cachedToken = { jwt: signApnsJwt(config.teamId!, config.keyId!, keyPem!, issuedAtSec), issuedAtSec };
    return cachedToken.jwt;
  };

  const executeJob = async (job: QueuedPushJob): Promise<PushSendResponse> => {
    if (job.cancelled) return cancelledResponse();
    const { request, expectedTopic, serializedBody } = job;
    const at = now();
    const nowSec = Math.floor(at.getTime() / 1_000);
    const exp =
      request.kind !== 'liveactivity' && request.expirationSeconds !== undefined
        ? (request.expirationSeconds === 0 ? 0 : nowSec + request.expirationSeconds)
        : nowSec + DEFAULT_EXPIRATION_SECONDS;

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
    if (result.status === 429) {
      for (let attempt = 1; attempt < maxAttempts && result.status === 429 && !closed && !job.cancelled; attempt++) {
        const delayMs =
          result.retryAfterSec !== undefined
            ? Math.min(maxRetryAfterMs, Math.max(0, result.retryAfterSec * 1_000))
            : Math.min(maxRetryAfterMs, retryBaseDelayMs * 2 ** (attempt - 1));
        await sleepFn(delayMs);
        if (job.cancelled) return cancelledResponse();
        if (closed) break;
        result = await dispatch(makeRawReq(now()));
      }
    } else if (isImmediateRetryable(result)) {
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
      ...(result.status === 429 && result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
    };
  };

  const drainQueue = (token: string, queue: DeviceQueue): void => {
    if (queue.running) return;
    queue.running = true;
    void (async () => {
      try {
        while (queue.items.length > 0) {
          const job = queue.items.shift()!;
          if (job.cancelled) {
            job.resolve(cancelledResponse());
            continue;
          }
          queue.activeJob = job;
          try {
            const res = await executeJob(job);
            job.resolve(res);
          } catch (err) {
            job.resolve({
              ok: false,
              status: 500,
              reason: err instanceof Error ? err.message : 'InternalError',
              shouldClearToken: false,
            });
          } finally {
            queue.activeJob = undefined;
          }
        }
      } finally {
        queue.running = false;
        if (queue.items.length === 0 && deviceQueues.get(token) === queue) {
          deviceQueues.delete(token);
        }
      }
    })();
  };

  return {
    mode,
    bundleId,

    async sendPush(request: PushSendRequest): Promise<PushSendResponse> {
      const expectedTopic = request.kind === 'liveactivity' ? `${bundleId}.push-type.liveactivity` : bundleId;
      if ((request.topic ?? expectedTopic) !== expectedTopic) {
        return { ok: false, status: 403, reason: 'InvalidTopic', shouldClearToken: false };
      }

      const nowSec = Math.floor(now().getTime() / 1_000);
      const serializedBody = fitApnsPayload(buildApnsBody(request, nowSec));
      if (serializedBody === null) {
        return { ok: false, status: 413, reason: 'PayloadTooLarge', shouldClearToken: false };
      }

      let queue = deviceQueues.get(request.token);
      if (!queue) {
        queue = { running: false, items: [] };
        deviceQueues.set(request.token, queue);
      }

      const collapseId = effectiveCollapseId(request);
      if (isDismissPush(request) && collapseId) {
        const remaining: QueuedPushJob[] = [];
        for (const item of queue.items) {
          if (!item.cancelled && item.request.kind === 'alert' && item.collapseId === collapseId) {
            item.cancelled = true;
            item.resolve(cancelledResponse());
          } else {
            remaining.push(item);
          }
        }
        queue.items = remaining;
        if (queue.activeJob && queue.activeJob.request.kind === 'alert' && queue.activeJob.collapseId === collapseId) {
          queue.activeJob.cancelled = true;
        }
      }

      return new Promise<PushSendResponse>((resolve) => {
        queue!.items.push({
          request,
          expectedTopic,
          serializedBody,
          collapseId,
          cancelled: false,
          resolve,
        });
        drainQueue(request.token, queue!);
      });
    },

    close(): void {
      closed = true;
      for (const cancel of [...pendingSleepResolvers]) cancel();
      pendingSleepResolvers.clear();
      transport?.close?.();
    },
  };
}
