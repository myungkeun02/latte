/**
 * `ax devnode serve`: the dev Mac's Dev Studio (no DB, no Discord) on /dev/v1/* for the hub, default port 47619.
 * Only loopback and tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48) peers are answered, and every route but /dev/v1/health
 * needs the node token (`ax devnode pair`; only its sha256 is kept in <axHome>/devnode/token.json).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { SeqEvent } from './bus.js';
import { isLoopbackOrTailnet } from './hub-url.js';
import type { DevBackend } from './service.js';

export { isLoopbackOrTailnet };

export const DEVNODE_PORT = 47619;
const MAX_JSON = 64 * 1024;
const MAX_UPLOAD = 12 * 1024 * 1024;
const MAX_PROXY_BODY = 12 * 1024 * 1024;
const KEEPALIVE_MS = 20_000;
/**
 * Short in-memory TTL for `token.json` hash so `/dev/v1/health` avoids disk/libuv threadpool I/O under heavy load.
 * Trade-off: a newly paired token takes effect immediately via cache-mismatch re-read, while a revoked/replaced token
 * may continue to be accepted for up to `TOKEN_HASH_CACHE_TTL_MS` (10s) until the cached hash expires.
 */
const TOKEN_HASH_CACHE_TTL_MS = 10_000;

export function nodeTokenFile(axHome: string): string {
  return path.join(axHome, 'devnode', 'token.json');
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Creates a fresh node token (printed once by the CLI); the file keeps only its hash. */
export async function createNodeToken(axHome: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const file = nodeTokenFile(axHome);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ v: 1, hash: sha256(token), createdAt: new Date().toISOString() }), { mode: 0o600 });
  await fs.rename(tmp, file);
  return token;
}

export async function readNodeTokenHash(axHome: string): Promise<string | undefined> {
  try {
    const j = JSON.parse(await fs.readFile(nodeTokenFile(axHome), 'utf8')) as { hash?: unknown };
    return typeof j.hash === 'string' && /^[0-9a-f]{64}$/.test(j.hash) ? j.hash : undefined;
  } catch {
    return undefined;
  }
}

export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer +(\S{1,512})$/i.exec(header.trim());
  return m?.[1];
}

export function bearerMatchesHash(header: string | undefined, hash: string | undefined): boolean {
  const token = extractBearerToken(header);
  if (!hash || !token) return false;
  const a = Buffer.from(sha256(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const TOO_LARGE_DRAIN_MS = 10_000;

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded) { try { res.end(); } catch { /* gone */ } return; }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sendTooLarge(req: http.IncomingMessage, res: http.ServerResponse, error = 'too_large', message?: string): void {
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
    }, TOO_LARGE_DRAIN_MS);
    drainTimer.unref?.();
    req.resume();
  }
  sendJson(res, 413, { ok: false, error, ...(message ? { message } : {}) });
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const rawLen = Array.isArray(req.headers['content-length']) ? req.headers['content-length'][0] : req.headers['content-length'];
  if (typeof rawLen === 'string') {
    const trimmed = rawLen.trim();
    if (trimmed) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > limit) {
        req.pause();
        return Promise.reject(Object.assign(new Error('too_large'), { status: 413, code: 'too_large' }));
      }
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        cleanup();
        req.pause();
        reject(Object.assign(new Error('too_large'), { status: 413, code: 'too_large' }));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function failed(req: http.IncomingMessage, res: http.ServerResponse, e: unknown): void {
  const ae = e as { status?: unknown; code?: unknown; easy?: unknown };
  if (typeof ae.status === 'number' && ae.status >= 400 && ae.status < 600 && typeof ae.code === 'string') {
    const message = typeof ae.easy === 'string' ? ae.easy : undefined;
    if (ae.status === 413) {
      sendTooLarge(req, res, ae.code, message);
      return;
    }
    return sendJson(res, ae.status, { ok: false, error: ae.code, ...(message ? { message } : {}) });
  }
  sendJson(res, 500, { ok: false });
}

function sse(req: http.IncomingMessage, res: http.ServerResponse, subscribe: (write: (event: string, id: number | undefined, data: unknown) => void) => () => void): void {
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  let keep: NodeJS.Timeout | undefined;
  let off: (() => void) | undefined;
  let subscribed = false;

  const done = () => {
    if (closed) return;
    closed = true;
    if (keep) {
      clearInterval(keep);
      keep = undefined;
    }
    req.off('close', done);
    res.off('close', done);
    if (subscribed && off) {
      const fn = off;
      off = undefined;
      try { fn(); } catch { /* ignore */ }
    }
  };

  const safeWrite = (chunk: string): boolean => {
    if (closed || res.writableEnded || res.destroyed) {
      done();
      try { res.destroy(); } catch { /* gone */ }
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      done();
      try { res.destroy(); } catch { /* gone */ }
      return false;
    }
  };

  req.on('close', done);
  res.on('close', done);
  res.on('error', done);

  if (!safeWrite(': open\n\n')) return;

  const write = (event: string, id: number | undefined, data: unknown) => {
    safeWrite(`event: ${event}\n${id !== undefined ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
  };

  off = subscribe(write);
  subscribed = true;
  if (closed) {
    const fn = off;
    off = undefined;
    try { fn(); } catch { /* ignore */ }
    return;
  }

  keep = setInterval(() => { safeWrite(': keepalive\n\n'); }, KEEPALIVE_MS);
  keep.unref?.();
}

export interface DevNodeServerOptions {
  backend: DevBackend;
  axHome: string;
  host?: string;
  port?: number;
  /** Override the token hash (tests). */
  tokenHash?: () => Promise<string | undefined>;
  /** Called after verifying an authenticated hub request (exposes the verified Bearer token + optional `x-ax-hub-url`). */
  onHubAuth?: (info: { token: string; hubUrl?: string }) => void;
  onError?: (where: string, e: unknown) => void;
}

export function createDevNodeHandler(o: DevNodeServerOptions): http.RequestListener {
  let cachedHash: { value: string | undefined; at: number } | undefined;
  const readFreshHash = async (): Promise<string | undefined> => {
    const value = await readNodeTokenHash(o.axHome);
    cachedHash = { value, at: Date.now() };
    return value;
  };
  const isAuthed = async (authHeader: string | undefined): Promise<boolean> => {
    if (!extractBearerToken(authHeader)) return false;
    if (o.tokenHash) return bearerMatchesHash(authHeader, await o.tokenHash());
    const now = Date.now();
    const fromCache = cachedHash !== undefined && now - cachedHash.at < TOKEN_HASH_CACHE_TTL_MS;
    const hash = fromCache ? cachedHash!.value : await readFreshHash();
    // Cache hit avoids disk I/O (note: a revoked/replaced token remains valid for up to TOKEN_HASH_CACHE_TTL_MS = 10s).
    if (bearerMatchesHash(authHeader, hash)) return true;
    // On mismatch against a cached hash, re-read once so live token rotation (`ax devnode pair`) works immediately.
    if (fromCache) {
      return bearerMatchesHash(authHeader, await readFreshHash());
    }
    return false;
  };
  const b = o.backend;
  const notifyHubAuth = (req: http.IncomingMessage) => {
    if (!o.onHubAuth) return;
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return;
    const rawHubUrl = Array.isArray(req.headers['x-ax-hub-url']) ? req.headers['x-ax-hub-url'][0] : req.headers['x-ax-hub-url'];
    const hubUrl = typeof rawHubUrl === 'string' && rawHubUrl.trim() ? rawHubUrl.trim() : undefined;
    try { o.onHubAuth({ token, ...(hubUrl ? { hubUrl } : {}) }); } catch { /* ignore */ }
  };
  return (req, res) => {
    void (async () => {
      if (!isLoopbackOrTailnet(req.socket.remoteAddress)) return sendJson(res, 403, { ok: false, error: 'not_tailnet' });
      const url = new URL(req.url ?? '/', 'http://node.local');
      const p = url.pathname;
      if (!p.startsWith('/dev/v1/')) return sendJson(res, 404, { ok: false });
      const rest = p.slice('/dev/v1/'.length);
      if (rest === 'health') {
        const authed = await isAuthed(req.headers.authorization);
        if (authed) notifyHubAuth(req);
        return sendJson(res, 200, {
          ok: true, host: b.hostId,
          ...(authed ? {
            uptimeSec: Math.floor(process.uptime()),
            ...(b.codexEnabled !== undefined ? { codexEnabled: b.codexEnabled } : {}),
            ...(b.codexModel ? { codexModel: b.codexModel } : {}),
          } : {}),
        });
      }
      if (!(await isAuthed(req.headers.authorization))) return sendJson(res, 401, { ok: false });
      // Never learn hub auth/callback URL from web preview proxy traffic (`/dev/v1/web/*`).
      if (!rest.startsWith('web/')) notifyHubAuth(req);
      const m = req.method ?? 'GET';
      const q = url.searchParams;
      try {
        if (rest === 'list' && m === 'GET') return sendJson(res, 200, { ok: true, ...(await b.list({ internal: q.get('internal') === '1', headless: q.get('headless') === '1', all: q.get('all') === '1' })) });
        if (rest === 'subagent' && m === 'GET') {
          const before = q.get('before');
          const limit = q.get('limit');
          const d = await b.subagent(q.get('session') ?? '', q.get('id') ?? '', {
            ...(before && /^\d+$/.test(before) ? { before: Number(before) } : {}),
            ...(limit && /^\d+$/.test(limit) ? { limit: Number(limit) } : {}),
          });
          return d ? sendJson(res, 200, { ok: true, session: d }) : sendJson(res, 404, { ok: false, error: 'not_found' });
        }
        if (rest === 'detail' && m === 'GET') {
          const before = q.get('before');
          const limit = q.get('limit');
          const d = await b.detail(q.get('session') ?? '', {
            ...(before && /^\d+$/.test(before) ? { before: Number(before) } : {}),
            ...(limit && /^\d+$/.test(limit) ? { limit: Number(limit) } : {}),
            ...(q.get('peek') === '1' ? { peek: true } : {}),
          });
          return d ? sendJson(res, 200, { ok: true, session: d }) : sendJson(res, 404, { ok: false, error: 'not_found' });
        }
        if (rest === 'diff' && m === 'GET') return sendJson(res, 200, { ok: true, ...(await b.diff(q.get('session') ?? '')) });
        if (rest === 'prs' && m === 'GET') {
          return sendJson(res, 200, { ok: true, prs: await b.prs({ ...(q.get('session') ? { sessionId: q.get('session')! } : {}), ...(q.get('repo') ? { repo: q.get('repo')! } : {}) }) });
        }
        if (rest === 'pr-feedback' && m === 'GET') {
          const session = q.get('session')?.trim() ?? '';
          if (!session) return sendJson(res, 400, { ok: false, error: 'shape' });
          const data = b.prFeedback ? await b.prFeedback(session) : { items: [], ghStatus: 'unsupported' as const };
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (rest === 'pr-auto-archive' && m === 'GET') {
          const session = q.get('session')?.trim() ?? '';
          if (!session) return sendJson(res, 400, { ok: false, error: 'shape' });
          const data = b.prAutoArchive ? await b.prAutoArchive(session) : { ghStatus: 'unsupported' as const };
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (rest === 'pr-ci' && m === 'GET') {
          const session = q.get('session')?.trim() ?? '';
          const repo = q.get('repo')?.trim() ?? '';
          const prNumber = Number(q.get('pr'));
          if (!session || !repo || !Number.isSafeInteger(prNumber) || prNumber <= 0) return sendJson(res, 400, { ok: false, error: 'shape' });
          const data = b.prCi ? await b.prCi(session, repo, prNumber) : { ghStatus: 'unsupported' as const };
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (rest === 'issues' && m === 'GET') {
          const data = b.issues
            ? await b.issues({
              ...(q.get('session') ? { sessionId: q.get('session')! } : {}),
              ...(q.get('repo') ? { repo: q.get('repo')! } : {}),
              ...(q.get('state') ? { state: q.get('state')! } : {}),
              ...(q.get('q') ? { q: q.get('q')! } : {}),
            })
            : { issues: [], linearEnabled: false };
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (rest === 'asks' && m === 'GET') {
          const asks = b.asks ? await b.asks() : [];
          return sendJson(res, 200, { ok: true, asks });
        }
        if (rest === 'fanouts' && m === 'GET') {
          const fanouts = b.fanouts ? await b.fanouts() : [];
          return sendJson(res, 200, { ok: true, fanouts });
        }
        if (rest === 'fanout' && m === 'GET') {
          const id = q.get('id') ?? '';
          if (!id || !b.fanoutCompare) return sendJson(res, 404, { ok: false, error: 'not_found' });
          return sendJson(res, 200, { ok: true, ...(await b.fanoutCompare(id)) });
        }
        if (rest === 'usage' && m === 'GET') {
          const until = q.get('until') ? new Date(q.get('until')!) : new Date();
          const since = q.get('since') ? new Date(q.get('since')!) : new Date(until.getTime() - 24 * 3600_000);
          if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime())) return sendJson(res, 400, { ok: false, error: 'shape' });
          const data = b.usage ? await b.usage({ since, until }) : { events: [], rateLimits: [] };
          return sendJson(res, 200, { ok: true, ...data });
        }
        if (rest === 'ssh-keys' && m === 'GET') {
          if (!b.sshKeysList) return sendJson(res, 501, { ok: false, error: 'unsupported' });
          return sendJson(res, 200, { ok: true, ...(await b.sshKeysList()) });
        }
        if (rest === 'ssh-keys/add' && m === 'POST') {
          if (!b.sshKeysAdd) return sendJson(res, 501, { ok: false, error: 'unsupported' });
          const raw = await readBody(req, MAX_JSON);
          let body: unknown;
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'json' }); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: 'shape' });
          const rec = body as Record<string, unknown>;
          const out = await b.sshKeysAdd({
            publicKey: typeof rec.publicKey === 'string' ? rec.publicKey : '',
            ...(typeof rec.comment === 'string' ? { comment: rec.comment } : {}),
          });
          console.log(`[devnode] ssh-keys/add host=${b.hostId} status=${out.status} comment=${out.comment} fp=${out.fingerprint}`);
          return sendJson(res, 200, { ok: true, ...out });
        }
        if (rest === 'ssh-keys/remove' && m === 'POST') {
          if (!b.sshKeysRemove) return sendJson(res, 501, { ok: false, error: 'unsupported' });
          const raw = await readBody(req, MAX_JSON);
          let body: unknown;
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'json' }); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: 'shape' });
          const rec = body as Record<string, unknown>;
          const out = await b.sshKeysRemove({ fingerprint: typeof rec.fingerprint === 'string' ? rec.fingerprint : '' });
          console.log(`[devnode] ssh-keys/remove host=${b.hostId} status=${out.status} fp=${out.fingerprint}`);
          return sendJson(res, 200, { ok: true, ...out });
        }
        const act = /^act\/([A-Za-z]{1,30})$/.exec(rest);
        if (act && m === 'POST') {
          // Up to 100 projects with 2000-char Korean notes (~6KB UTF-8) + 20 repos can reach ~1.4MB.
          const limit = act[1] === 'syncProjects' ? 2 * 1024 * 1024 : act[1] === 'fanoutPick' ? 1024 * 1024 : MAX_JSON;
          const raw = await readBody(req, limit);
          let body: unknown;
          try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'json' }); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: 'shape' });
          return sendJson(res, 200, { ok: true, ...(await b.act(act[1]!, body as Record<string, unknown>)) });
        }
        if (rest === 'stream' && m === 'GET') {
          const session = q.get('session');
          if (session) {
            const raw = req.headers['last-event-id'];
            const last = typeof raw === 'string' && /^\d{1,12}$/.test(raw) ? Number(raw) : undefined;
            return sse(req, res, (write) => b.subscribe(session, last, (e: SeqEvent) => write(e.event.type, e.seq, e.event.data)));
          }
          return sse(req, res, (write) => {
            for (const reading of b.latestRateLimits?.() ?? []) write('rate_limit', undefined, { reading });
            const offSum = b.subscribeSummaries((s) => write('session', undefined, { session: s }));
            const offRl = b.subscribeRateLimits?.((reading) => write('rate_limit', undefined, { reading }));
            return () => { offSum(); offRl?.(); };
          });
        }
        if (rest === 'attach' && m === 'POST') {
          const bytes = await readBody(req, MAX_UPLOAD);
          const ct = /^[\w.+-]+\/[\w.+-]+/.exec(String(req.headers['content-type'] ?? ''))?.[0] ?? 'application/octet-stream';
          let name = String(req.headers['x-file-name'] ?? 'file');
          try { name = decodeURIComponent(name); } catch { /* raw */ }
          return sendJson(res, 200, { ok: true, ...(await b.attachPut(bytes, ct, name)) });
        }
        const att = /^attach\/([A-Za-z0-9_-]{16,40})$/.exec(rest);
        if (att && m === 'GET') {
          const f = await b.attachGet(att[1]!);
          if (!f) return sendJson(res, 404, { ok: false });
          res.writeHead(200, { 'content-type': f.contentType, 'content-length': f.bytes.length, 'cache-control': 'no-store' });
          return void res.end(f.bytes);
        }
        if (rest === 'preview' && m === 'GET') return sendJson(res, 200, { ok: true, ...(await b.preview()) });
        const shot = /^preview\/sim\/([0-9A-Fa-f-]{36})\.jpg$/.exec(rest);
        if (shot && m === 'GET') {
          const jpg = await b.simShot(shot[1]!);
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpg.length, 'cache-control': 'no-store' });
          return void res.end(jpg);
        }
        const open = /^preview\/sim\/([0-9A-Fa-f-]{36})\/open$/.exec(rest);
        if (open && m === 'POST') {
          const raw = await readBody(req, MAX_JSON);
          let url2 = '';
          try { url2 = String((JSON.parse(raw.toString('utf8')) as { url?: unknown }).url ?? ''); } catch { /* shape */ }
          await b.simOpen(open[1]!, url2);
          return sendJson(res, 200, { ok: true });
        }
        const web = /^web\/(\d{4,5})(\/.*)?$/.exec(rest);
        if (web) {
          const body = m === 'GET' || m === 'HEAD' ? Buffer.alloc(0) : await readBody(req, MAX_PROXY_BODY);
          const prefixHdr = String(req.headers['x-ax-proxy-prefix'] ?? '');
          const prefix = /^\/m\/v1\/app\/dev\/web\/[a-z0-9-]+\/\d+\/$/.test(prefixHdr) ? prefixHdr : `/dev/v1/web/${web[1]}/`;
          const webHeaders: http.IncomingHttpHeaders = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (k === 'x-ax-hub-url' || k === 'x-ax-proxy-prefix') continue;
            webHeaders[k] = v;
          }
          const out = await b.web({ method: m, port: Number(web[1]), path: `${web[2] ?? '/'}${url.search}`, headers: webHeaders, body }, prefix);
          res.writeHead(out.status, { ...out.headers, 'content-length': out.body.length });
          return void res.end(out.body);
        }
        return sendJson(res, 404, { ok: false });
      } catch (e) {
        const ae = e as { status?: unknown; code?: unknown } | null | undefined;
        const status = typeof ae?.status === 'number' && ae.status >= 400 && ae.status < 600 && typeof ae.code === 'string'
          ? ae.status
          : 500;
        if (status >= 500) {
          try { o.onError?.(rest, e); } catch { /* ignore */ }
        }
        return failed(req, res, e);
      }
    })().catch(() => { if (!res.headersSent) sendJson(res, 500, { ok: false }); });
  };
}

export async function startDevNodeServer(o: DevNodeServerOptions): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer(createDevNodeHandler(o));
  server.requestTimeout = 0;
  server.on('clientError', (_e, s) => s.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? DEVNODE_PORT, o.host ?? '0.0.0.0', () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
