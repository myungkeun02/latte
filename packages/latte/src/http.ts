/**
 * Framework-free Node `http` route handler for Dev Latte (`/m/v1/app/*`).
 * Returns `true` if the request matched a Latte route and was handled, or `false` otherwise.
 */

import type http from 'node:http';
import { AskValidationError } from './latte-ask.js';
import { LATTE_ATTACH_ID_RE, LatteAttachmentError, MAX_LATTE_ATTACH_BYTES, type LatteService } from './service.js';
import type { AppEvent, CardAnswerBody, MessageAttachment } from './types.js';

export interface LatteHttpHandlerOptions {
  prefix?: string;
  keepaliveMs?: number;
  askWaitMs?: number;
  maxBodyBytes?: number;
  onError?: (route: string, error: unknown) => void;
}

export type LatteHttpHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;

const ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+/;
const SAFE_ATTACHMENT_URL_RE = /^(?:latte\/files\/[A-Za-z0-9_-]{16,40}|dev\/attach\/(?:[a-z0-9][a-z0-9-]{0,30}\/)?[A-Za-z0-9_-]{16,40})$/;

export function safeDecodePathParam(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch { return null; }
}

function decodeHeader(raw: string | string[] | undefined): string {
  const s = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  if (!s) return '';
  try { return decodeURIComponent(s); } catch { return s; }
}

const readIntParam = (url: URL, key: string): number | undefined => {
  const v = url.searchParams.get(key);
  return v !== null && /^\d+$/.test(v) ? Number(v) : undefined;
};

const extractMime = (raw: unknown): string => MIME_RE.exec(String(raw ?? '').trim())?.[0]?.toLowerCase() ?? 'application/octet-stream';

const TOO_LARGE_DRAIN_MS = 10_000;

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>, extraHeaders?: Record<string, string>): void {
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

const sendErr = (res: http.ServerResponse, status: number, error: string, message?: string, extraHeaders?: Record<string, string>) =>
  sendJson(res, status, { ok: false, error, ...(message ? { message } : {}) }, extraHeaders);

function sendTooLarge(req: http.IncomingMessage, res: http.ServerResponse, error = 'too_large'): void {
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
  sendErr(res, 413, error);
}

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | { status: number; error: string }> {
  const rawLen = Array.isArray(req.headers['content-length']) ? req.headers['content-length'][0] : req.headers['content-length'];
  if (typeof rawLen === 'string') {
    const trimmed = rawLen.trim();
    if (trimmed) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.pause();
        return Promise.resolve({ status: 413, error: 'too_large' });
      }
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
    const finish = (result: Buffer | { status: number; error: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((total += buf.length) > maxBytes) {
        chunks.length = 0;
        req.pause();
        finish({ status: 413, error: 'too_large' });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(Buffer.concat(chunks));
    const onError = () => finish({ status: 400, error: 'body_read_failed' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function parseAttachments(raw: unknown): MessageAttachment[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: MessageAttachment[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, 160) : '';
    const ct = typeof o.contentType === 'string' ? o.contentType.trim().toLowerCase() : 'application/octet-stream';
    const url = typeof o.url === 'string' ? o.url.trim() : '';
    if (!id || !name || !SAFE_ATTACHMENT_URL_RE.test(url)) continue;
    const size = typeof o.size === 'number' && Number.isFinite(o.size) && o.size >= 0 ? Math.floor(o.size) : undefined;
    const kind: 'image' | 'file' =
      o.kind === 'image' || o.kind === 'file' ? o.kind : ct.startsWith('image/') && ct !== 'image/svg+xml' ? 'image' : 'file';
    out.push({ id, name, contentType: /^[\w.+-]+\/[\w.+-]+$/.test(ct) ? ct : 'application/octet-stream', ...(size !== undefined ? { size } : {}), url, kind });
  }
  return out.length ? out : undefined;
}

function parseCardBody(v: Record<string, unknown>): CardAnswerBody | null {
  const rem = typeof v.remember === 'boolean' ? { remember: v.remember } : {};
  if (typeof v.decision === 'string' && ['approve', 'deny', 'merge', 'hold', 'edit'].includes(v.decision)) {
    return { decision: v.decision as 'approve' | 'deny' | 'merge' | 'hold' | 'edit', ...rem };
  }
  if (typeof v.option === 'string' && v.option.trim()) return { option: v.option.trim(), ...rem };
  if (v.select && typeof v.select === 'object' && !Array.isArray(v.select)) {
    const s = v.select as Record<string, unknown>;
    if (typeof s.id === 'string' && Array.isArray(s.values)) return { select: { id: s.id, values: s.values.map(String) }, ...rem };
  }
  if (v.form && typeof v.form === 'object' && !Array.isArray(v.form)) {
    const f = v.form as Record<string, unknown>;
    if (typeof f.id === 'string' && f.fields && typeof f.fields === 'object' && !Array.isArray(f.fields)) {
      const fields = Object.fromEntries(Object.entries(f.fields as Record<string, unknown>).map(([k, val]) => [k, String(val ?? '')]));
      return { form: { id: f.id, fields }, ...rem };
    }
  }
  if (typeof v.text === 'string' && v.text.trim()) return { text: v.text.trim(), ...rem };
  return null;
}

function decodeValidatedId(raw: string, res: http.ServerResponse): string | null {
  const id = safeDecodePathParam(raw);
  if (id === null) { sendErr(res, 400, 'invalid_path'); return null; }
  if (!ID_RE.test(id)) { sendErr(res, 404, 'not_found'); return null; }
  return id;
}

function handleSseStream(service: LatteService, req: http.IncomingMessage, res: http.ServerResponse, url: URL, keepaliveMs: number): void {
  const rawLastId = (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined) ?? url.searchParams.get('after') ?? undefined;
  const afterSeq = rawLastId !== undefined && /^\d+$/.test(rawLastId.trim()) ? Number(rawLastId.trim()) : undefined;

  req.socket?.setNoDelay?.(true);
  req.socket?.setKeepAlive?.(true, 15_000);
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.flushHeaders?.();

  let closed = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let unsub: () => void = () => undefined;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepalive) { clearInterval(keepalive); keepalive = undefined; }
    unsub();
  };
  const safeWrite = (chunk: string): boolean => {
    if (closed || res.writableEnded || res.destroyed) { cleanup(); return false; }
    try { res.write(chunk); return true; } catch {
      cleanup();
      try { res.destroy(); } catch { /* ignore */ }
      return false;
    }
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
  if (!safeWrite(': open\n\n')) return;

  let replaying = true;
  let lastSentSeq = afterSeq ?? 0;
  const buffered: AppEvent[] = [];
  const writeEvent = (ev: AppEvent): boolean => {
    if (ev.seq <= lastSentSeq) return true;
    lastSentSeq = ev.seq;
    return safeWrite(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  };

  unsub = service.store.subscribe((ev) => (replaying ? void buffered.push(ev) : void writeEvent(ev)));

  if (afterSeq !== undefined) {
    const page = service.store.listEventsPage({ afterSeq, limit: 200 });
    if (page.hasMore) {
      lastSentSeq = page.lastSeq;
      if (!safeWrite(`event: resync\ndata: ${JSON.stringify({ reason: 'too_many_missed', afterSeq, lastSeq: page.lastSeq })}\n\n`)) return;
    } else {
      for (const ev of page.events) if (!writeEvent(ev)) return;
    }
  }
  replaying = false;
  for (const ev of buffered) if (!writeEvent(ev)) return;
  buffered.length = 0;

  keepalive = setInterval(() => { safeWrite(': keepalive\n\n'); }, keepaliveMs);
  keepalive.unref?.();
}

interface RouteContext { req: http.IncomingMessage; res: http.ServerResponse; url: URL; param: string }
interface RouteDef { method: 'GET' | 'POST' | 'DELETE'; exact?: string; prefix?: string; run: (ctx: RouteContext) => Promise<void> | void }

export function createLatteHttpHandler(service: LatteService, opts: LatteHttpHandlerOptions = {}): LatteHttpHandler {
  const basePrefix = (opts.prefix ?? '/m/v1/app').replace(/\/+$/, '');
  const keepaliveMs = opts.keepaliveMs ?? 25_000;
  const defaultAskWaitMs = opts.askWaitMs ?? 25_000;
  const maxBodyBytes = opts.maxBodyBytes ?? 128 * 1024;

  const parseJson = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<Record<string, unknown> | null> => {
    const raw = await readRawBody(req, maxBodyBytes);
    if (!Buffer.isBuffer(raw)) {
      if (raw.status === 413) sendTooLarge(req, res, raw.error);
      else sendErr(res, raw.status, raw.error);
      return null;
    }
    const text = raw.toString('utf8').trim();
    if (!text) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { sendErr(res, 400, 'shape'); return null; }
      return parsed as Record<string, unknown>;
    } catch {
      sendErr(res, 400, 'json');
      return null;
    }
  };

  const guard = async (route: string, res: http.ServerResponse, fn: () => Promise<void>, fallbackMsg?: string) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof LatteAttachmentError || err instanceof AskValidationError) {
        return sendErr(res, err.status, err.code, err.message);
      }
      opts.onError?.(route, err);
      sendErr(res, 500, 'internal', fallbackMsg);
    }
  };

  const handleUpload = (
    route: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    onSaved: (att: MessageAttachment) => Promise<void>,
    fallbackMsg?: string,
  ) =>
    guard(route, res, async () => {
      const raw = await readRawBody(req, MAX_LATTE_ATTACH_BYTES);
      if (!Buffer.isBuffer(raw)) {
        if (raw.status === 413) sendTooLarge(req, res, raw.error);
        else sendErr(res, raw.status, raw.error);
        return;
      }
      const att = await service.saveAttachment(raw, extractMime(req.headers['content-type']), decodeHeader(req.headers['x-file-name']) || 'file');
      await onSaved(att);
    }, fallbackMsg);

  const routes: RouteDef[] = [
    { method: 'GET', exact: 'stream', run: ({ req, res, url }) => handleSseStream(service, req, res, url, keepaliveMs) },
    {
      method: 'GET',
      exact: 'search',
      run: ({ res, url }) => {
        const q = (url.searchParams.get('q') ?? '').trim();
        if (!q) return sendErr(res, 400, 'query_required');
        const ch = url.searchParams.get('channel');
        const results = service.store.searchEvents(q, { limit: readIntParam(url, 'limit'), ...(ch !== null ? { channel: ch } : {}) });
        sendJson(res, 200, { ok: true, query: q, results, count: results.length });
      },
    },
    {
      method: 'GET',
      exact: 'events',
      run: ({ res, url }) => {
        const ch = url.searchParams.get('channel');
        const page = service.store.listEventsPage({
          afterSeq: readIntParam(url, 'after'),
          beforeSeq: readIntParam(url, 'before'),
          limit: readIntParam(url, 'limit'),
          ...(ch !== null ? { channel: ch } : {}),
        });
        sendJson(res, 200, { ok: true, ...page });
      },
    },
    {
      method: 'POST',
      exact: 'read',
      run: async ({ req, res }) => {
        const v = await parseJson(req, res);
        if (!v) return;
        const channel = typeof v.channel === 'string' ? v.channel : '';
        const rawSeq = typeof v.upTo === 'number' ? v.upTo : typeof v.seq === 'number' ? v.seq : service.store.getLatestSeq();
        sendJson(res, 200, { ok: true, channel, readSeq: service.store.setReadSeq(channel, rawSeq) });
      },
    },
    {
      method: 'GET',
      exact: 'views/latte',
      run: ({ res, url }) => sendJson(res, 200, { ok: true, data: service.getView({ limit: readIntParam(url, 'limit'), afterSeq: readIntParam(url, 'after') }) }),
    },
    {
      method: 'GET',
      exact: 'views/approvals',
      run: ({ res }) => {
        const open = service.store.listOpenCards(undefined, { autoExpire: false }).map((c) => c.event);
        const closed = service.store.listClosedCards(50).map((c) => ({
          ...c.event, state: c.state, ...(c.answer !== undefined ? { answer: c.answer } : {}), ...(c.remembered ? { remembered: true } : {}), updatedAt: c.updatedAt,
        }));
        sendJson(res, 200, { ok: true, data: { cards: open, open, closed } });
      },
    },
    {
      method: 'GET',
      exact: 'views/channels',
      run: ({ res }) => sendJson(res, 200, {
        ok: true,
        data: { channels: [{ id: '', label: 'Latte', kind: 'main', group: 'Dev', writable: true, ...service.store.getChannelSummary('') }] },
      }),
    },
    {
      method: 'GET',
      exact: 'views/bots',
      run: ({ res }) => sendJson(res, 200, { ok: true, data: { main: { name: 'Latte', subtitle: 'Dev Control Tower' }, groups: [], bots: [], triggers: [] } }),
    },
    {
      method: 'POST',
      exact: 'latte/attach',
      run: ({ req, res }) => handleUpload('latte/attach', req, res, async (attachment) => sendJson(res, 200, { ok: true, attachment, ...attachment })),
    },
    {
      method: 'GET',
      prefix: 'latte/files/',
      run: async ({ res, param }) => {
        const file = LATTE_ATTACH_ID_RE.test(param) ? await service.getAttachment(param) : undefined;
        if (!file) return sendErr(res, 404, 'not_found');
        res.writeHead(200, {
          'content-type': /^[\w.+-]+\/[\w.+-]+$/.test(file.contentType) ? file.contentType : 'application/octet-stream',
          'content-length': file.bytes.length,
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
        });
        res.end(file.bytes);
      },
    },
    {
      method: 'POST',
      exact: 'share',
      run: ({ req, res }) =>
        handleUpload('share', req, res, async (attachment) => {
          const r = await service.handleMessage({
            text: decodeHeader(req.headers['x-caption']),
            channel: decodeHeader(req.headers['x-channel']) || undefined,
            clientId: decodeHeader(req.headers['x-client-id']) || undefined,
            attachments: [attachment],
          });
          sendJson(res, 200, { ok: true, seq: r.ownerEvent.seq, duplicate: r.duplicate ?? false, attachment, events: r.assistantEvents });
        }, 'Failed to share attachment'),
    },
    {
      method: 'POST',
      exact: 'messages',
      run: async ({ req, res }) => {
        const v = await parseJson(req, res);
        if (!v) return;
        const text = typeof v.text === 'string' ? v.text : undefined;
        const choice = typeof v.choice === 'string' ? v.choice : undefined;
        const nextAction = typeof v.next_action === 'string' ? v.next_action : typeof v.nextAction === 'string' ? v.nextAction : undefined;
        const attachments = parseAttachments(v.attachments);
        if (!text?.trim() && !choice?.trim() && !nextAction?.trim() && !attachments?.length) return sendErr(res, 400, 'shape');
        await guard('messages', res, async () => {
          const r = await service.handleMessage({
            text, choice, nextAction, attachments,
            clientId: typeof v.clientId === 'string' ? v.clientId : undefined,
            channel: typeof v.channel === 'string' ? v.channel : undefined,
            replyTo: typeof v.replyTo === 'number' && Number.isInteger(v.replyTo) ? v.replyTo : undefined,
          });
          sendJson(res, 200, { ok: true, seq: r.ownerEvent.seq, duplicate: r.duplicate ?? false, events: r.assistantEvents });
        }, 'Failed to process message');
      },
    },
    {
      method: 'POST',
      prefix: 'cards/',
      run: async ({ req, res, param }) => {
        const cardId = decodeValidatedId(param, res);
        if (!cardId) return;
        const v = await parseJson(req, res);
        if (!v) return;
        const body = parseCardBody(v);
        if (!body) return sendErr(res, 400, 'shape');
        await guard(`cards/${cardId}`, res, async () => {
          const answer = await service.answerCard(cardId, body);
          if (answer === 'gone') return sendErr(res, 404, 'gone');
          sendJson(res, 200, { ok: true, ...answer });
        }, 'Failed to answer card');
      },
    },
    {
      method: 'POST',
      exact: 'latte/ask',
      run: async ({ req, res, url }) => {
        const v = await parseJson(req, res);
        if (!v) return;
        const context = v.context === undefined || v.context === null ? undefined : v.context;
        if (context !== undefined && typeof context !== 'string') return sendErr(res, 400, 'shape');
        const waitSec = readIntParam(url, 'wait');
        const waitMs = waitSec !== undefined ? Math.min(defaultAskWaitMs, Math.max(0, waitSec * 1000)) : defaultAskWaitMs;
        await guard('latte/ask', res, async () => {
          const started = service.startInlineAsk({
            text: typeof v.text === 'string' ? v.text : undefined,
            question: typeof v.question === 'string' ? v.question : undefined,
            context,
            sessionId: typeof v.sessionId === 'string' ? v.sessionId : undefined,
            kind: typeof v.kind === 'string' ? v.kind : undefined,
            steer: typeof v.steer === 'boolean' ? v.steer : undefined,
          });
          if (started === 'busy') return sendErr(res, 429, 'busy', 'Latte is busy with other inline asks.');
          const state = await service.waitForInlineAsk(started.id, waitMs);
          sendJson(res, 200, { ok: true, ...(state ?? { id: started.id, state: 'working' }) });
        });
      },
    },
    {
      method: 'GET',
      prefix: 'latte/ask/',
      run: async ({ res, url, param }) => {
        const id = decodeValidatedId(param, res);
        if (!id) return;
        const waitRaw = url.searchParams.get('wait');
        if (waitRaw !== null && !/^\d+$/.test(waitRaw)) return sendErr(res, 400, 'query');
        const waitMs = waitRaw !== null ? Math.min(defaultAskWaitMs, Math.max(0, Number(waitRaw) * 1000)) : defaultAskWaitMs;
        const state = await service.waitForInlineAsk(id, waitMs);
        if (!state) return sendErr(res, 404, 'not_found');
        sendJson(res, 200, { ok: true, ...state });
      },
    },
    {
      method: 'GET',
      exact: 'latte/memory',
      run: ({ res, url }) => {
        const scope = url.searchParams.get('scope');
        const items = service.listMemory({
          project: url.searchParams.get('project') ?? undefined,
          scope: scope === 'global' || scope === 'project' ? scope : undefined,
        });
        sendJson(res, 200, { ok: true, items, count: items.length });
      },
    },
    {
      method: 'DELETE',
      prefix: 'latte/memory/',
      run: ({ res, param }) => {
        const id = decodeValidatedId(param, res);
        if (!id) return;
        if (!service.deleteMemory(id)) return sendErr(res, 404, 'not_found');
        sendJson(res, 200, { ok: true, deleted: true, id });
      },
    },
  ];

  return async (req, res): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith(`${basePrefix}/`)) return false;
    const rest = url.pathname.slice(basePrefix.length + 1);

    let pathMatched = false;
    for (const r of routes) {
      const param = r.exact !== undefined ? (rest === r.exact ? '' : null) : r.prefix && rest.startsWith(r.prefix) ? rest.slice(r.prefix.length) : null;
      if (param === null) continue;
      pathMatched = true;
      if (r.method === method) {
        await r.run({ req, res, url, param });
        return true;
      }
    }
    if (pathMatched) { sendErr(res, 405, 'method_not_allowed'); return true; }
    return false;
  };
}
