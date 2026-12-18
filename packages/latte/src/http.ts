/**
 * Framework-free Node `http` route handler for Dev Latte (`/m/v1/app/*`).
 *
 * Routes served:
 *   - GET    /m/v1/app/stream            — SSE timeline stream (`Last-Event-ID`, `: open\n\n`, 25s keepalive)
 *   - GET    /m/v1/app/views/latte       — timeline snapshot (events, openCards, devWorks, memoryCount)
 *   - POST   /m/v1/app/messages          — send user message / choice / next_action
 *   - POST   /m/v1/app/cards/<id>        — answer interactive decision card
 *   - POST   /m/v1/app/latte/ask         — contextual inline Q&A (matches Apple `LatteAsk.swift`)
 *   - GET    /m/v1/app/latte/ask/<id>    — inline Q&A status / long-poll (`?wait=25`)
 *   - GET    /m/v1/app/latte/memory      — list stored developer & repo preferences
 *   - DELETE /m/v1/app/latte/memory/<id> — remove a stored memory fact
 *
 * Returns `true` if the request matched a Latte route and was handled, or `false` so a parent
 * daemon HTTP server can continue routing to other `/m/v1/*` endpoints.
 */

import type http from 'node:http';
import { AskValidationError } from './latte-ask.js';
import type { LatteService } from './service.js';
import type { AppEvent, CardAnswerBody } from './types.js';

export interface LatteHttpHandlerOptions {
  /** Base URL prefix (default: `'/m/v1/app'`). */
  prefix?: string;
  /** SSE keepalive comment interval in ms (default: `25_000`). */
  keepaliveMs?: number;
  /** Default long-poll wait in ms for `POST /latte/ask` and `GET /latte/ask/<id>` (default: `25_000`). */
  askWaitMs?: number;
  /** Maximum JSON request body size in bytes (default: `128 * 1024`). */
  maxBodyBytes?: number;
  /** Optional error logger callback. */
  onError?: (route: string, error: unknown) => void;
}

export type LatteHttpHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => Promise<boolean>;

const ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BodyTooLargeError';
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw new BodyTooLargeError();
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { ok: false, status: 413, error: 'too_large' };
    }
    return { ok: false, status: 400, error: 'body_read_failed' };
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'shape' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'json' };
  }
}

function writeSseEvent(res: http.ServerResponse, ev: AppEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
}

function parseCardBody(v: Record<string, unknown>): CardAnswerBody | null {
  const remember = typeof v.remember === 'boolean' ? v.remember : undefined;
  if (
    typeof v.decision === 'string' &&
    ['approve', 'deny', 'merge', 'hold', 'edit'].includes(v.decision)
  ) {
    return {
      decision: v.decision as 'approve' | 'deny' | 'merge' | 'hold' | 'edit',
      ...(remember !== undefined ? { remember } : {}),
    };
  }
  if (typeof v.option === 'string' && v.option.trim()) {
    return { option: v.option.trim(), ...(remember !== undefined ? { remember } : {}) };
  }
  if (v.select && typeof v.select === 'object' && !Array.isArray(v.select)) {
    const s = v.select as Record<string, unknown>;
    if (typeof s.id === 'string' && Array.isArray(s.values)) {
      return {
        select: { id: s.id, values: s.values.map(String) },
        ...(remember !== undefined ? { remember } : {}),
      };
    }
  }
  if (v.form && typeof v.form === 'object' && !Array.isArray(v.form)) {
    const f = v.form as Record<string, unknown>;
    if (typeof f.id === 'string' && f.fields && typeof f.fields === 'object' && !Array.isArray(f.fields)) {
      const fields: Record<string, string> = {};
      for (const [k, val] of Object.entries(f.fields as Record<string, unknown>)) {
        fields[k] = String(val ?? '');
      }
      return {
        form: { id: f.id, fields },
        ...(remember !== undefined ? { remember } : {}),
      };
    }
  }
  if (typeof v.text === 'string' && v.text.trim()) {
    return { text: v.text.trim(), ...(remember !== undefined ? { remember } : {}) };
  }
  return null;
}

/**
 * Creates a framework-free Node `http` handler for all Dev Latte routes.
 */
export function createLatteHttpHandler(
  service: LatteService,
  opts: LatteHttpHandlerOptions = {},
): LatteHttpHandler {
  const prefix = (opts.prefix ?? '/m/v1/app').replace(/\/+$/, '');
  const keepaliveMs = opts.keepaliveMs ?? 25_000;
  const defaultAskWaitMs = opts.askWaitMs ?? 25_000;
  const maxBodyBytes = opts.maxBodyBytes ?? 128 * 1024;

  return async (req, res): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (!pathname.startsWith(`${prefix}/`)) return false;
    const rest = pathname.slice(prefix.length + 1);

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/stream — Latte Timeline SSE                              */
    /* ---------------------------------------------------------------------- */
    if (rest === 'stream') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }

      const rawLastId =
        (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined) ??
        url.searchParams.get('after') ??
        undefined;
      const afterSeq =
        rawLastId !== undefined && /^\d+$/.test(rawLastId.trim()) ? Number(rawLastId.trim()) : undefined;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(': open\n\n');

      // Replay missed events when Last-Event-ID / ?after= is supplied
      if (afterSeq !== undefined) {
        const missed = service.store.listEvents({ afterSeq, limit: 200 });
        for (const ev of missed) {
          writeSseEvent(res, ev);
        }
      }

      const unsub = service.store.subscribe((ev) => {
        writeSseEvent(res, ev);
      });

      const keepalive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write(': keepalive\n\n');
      }, keepaliveMs);
      keepalive.unref?.();

      const cleanup = () => {
        clearInterval(keepalive);
        unsub();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/events — Paginated Timeline Events                       */
    /* ---------------------------------------------------------------------- */
    if (rest === 'events') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const afterParam = url.searchParams.get('after');
      const beforeParam = url.searchParams.get('before');
      const limitParam = url.searchParams.get('limit');
      const channelParam = url.searchParams.get('channel');
      const afterSeq = afterParam !== null && /^\d+$/.test(afterParam) ? Number(afterParam) : undefined;
      const beforeSeq = beforeParam !== null && /^\d+$/.test(beforeParam) ? Number(beforeParam) : undefined;
      const limit = limitParam !== null && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;
      const page = service.store.listEventsPage({
        afterSeq,
        beforeSeq,
        limit,
        ...(channelParam !== null ? { channel: channelParam } : {}),
      });
      sendJson(res, 200, {
        ok: true,
        events: page.events,
        hasMore: page.hasMore,
        lastSeq: page.lastSeq,
        oldestSeq: page.oldestSeq,
      });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  POST /m/v1/app/read — Track Read Cursor                                */
    /* ---------------------------------------------------------------------- */
    if (rest === 'read') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const parsed = await readJsonBody(req, maxBodyBytes);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error });
        return true;
      }
      const v = parsed.value;
      const channel = typeof v.channel === 'string' ? v.channel : '';
      const rawSeq =
        typeof v.upTo === 'number'
          ? v.upTo
          : typeof v.seq === 'number'
            ? v.seq
            : service.store.getLatestSeq();
      const readSeq = service.store.setReadSeq(channel, rawSeq);
      sendJson(res, 200, { ok: true, channel, readSeq });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/views/latte — Snapshot View                              */
    /* ---------------------------------------------------------------------- */
    if (rest === 'views/latte') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const limitParam = url.searchParams.get('limit');
      const afterParam = url.searchParams.get('after');
      const limit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;
      const afterSeq = afterParam && /^\d+$/.test(afterParam) ? Number(afterParam) : undefined;
      const view = service.getView({ limit, afterSeq });
      sendJson(res, 200, { ok: true, data: view });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/views/approvals — Open & Closed Decision Cards           */
    /* ---------------------------------------------------------------------- */
    if (rest === 'views/approvals') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const openStored = service.store.listOpenCards();
      const closedStored = service.store.listClosedCards(50);
      const openEvents = openStored.map((c) => c.event);
      const closedEvents = closedStored.map((c) => ({
        ...c.event,
        state: c.state,
        ...(c.answer !== undefined ? { answer: c.answer } : {}),
        ...(c.remembered ? { remembered: true } : {}),
        updatedAt: c.updatedAt,
      }));
      sendJson(res, 200, {
        ok: true,
        data: {
          cards: openEvents,
          open: openEvents,
          closed: closedEvents,
        },
      });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/views/channels — Dev-Latte Control-Tower Channel         */
    /* ---------------------------------------------------------------------- */
    if (rest === 'views/channels') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const summary = service.store.getChannelSummary('');
      sendJson(res, 200, {
        ok: true,
        data: {
          channels: [
            {
              id: '',
              label: 'Latte',
              kind: 'main',
              group: 'Dev',
              writable: true,
              ...summary,
            },
          ],
        },
      });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/views/bots — Stub Bots View (Prevents 404 Toasts)        */
    /* ---------------------------------------------------------------------- */
    if (rest === 'views/bots') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          main: { name: 'Latte', subtitle: 'Dev Control Tower' },
          groups: [],
          bots: [],
          triggers: [],
        },
      });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  POST /m/v1/app/messages — User Message / Choice / Next Action          */
    /* ---------------------------------------------------------------------- */
    if (rest === 'messages') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const parsed = await readJsonBody(req, maxBodyBytes);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error });
        return true;
      }
      const v = parsed.value;
      const text = typeof v.text === 'string' ? v.text : undefined;
      const choice = typeof v.choice === 'string' ? v.choice : undefined;
      const nextAction =
        typeof v.next_action === 'string'
          ? v.next_action
          : typeof v.nextAction === 'string'
            ? v.nextAction
            : undefined;
      const clientId = typeof v.clientId === 'string' ? v.clientId : undefined;
      const channel = typeof v.channel === 'string' ? v.channel : undefined;
      const replyTo = typeof v.replyTo === 'number' && Number.isInteger(v.replyTo) ? v.replyTo : undefined;

      if (!text?.trim() && !choice?.trim() && !nextAction?.trim()) {
        sendJson(res, 400, { ok: false, error: 'shape' });
        return true;
      }

      try {
        const result = await service.handleMessage({
          text,
          choice,
          nextAction,
          clientId,
          channel,
          replyTo,
        });
        sendJson(res, 200, {
          ok: true,
          seq: result.ownerEvent.seq,
          duplicate: result.duplicate ?? false,
          events: result.assistantEvents,
        });
      } catch (err) {
        opts.onError?.('messages', err);
        sendJson(res, 500, {
          ok: false,
          error: 'internal',
          message: err instanceof Error ? err.message : 'Failed to process message',
        });
      }
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  POST /m/v1/app/cards/<id> — Answer Decision Card                       */
    /* ---------------------------------------------------------------------- */
    if (rest.startsWith('cards/')) {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const cardId = decodeURIComponent(rest.slice('cards/'.length));
      if (!ID_RE.test(cardId)) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      const parsed = await readJsonBody(req, maxBodyBytes);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error });
        return true;
      }
      const body = parseCardBody(parsed.value);
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'shape' });
        return true;
      }

      try {
        const answer = await service.answerCard(cardId, body);
        if (answer === 'gone') {
          sendJson(res, 404, { ok: false, error: 'gone' });
          return true;
        }
        sendJson(res, 200, { ok: true, ...answer });
      } catch (err) {
        opts.onError?.(`cards/${cardId}`, err);
        sendJson(res, 500, {
          ok: false,
          error: 'internal',
          message: err instanceof Error ? err.message : 'Failed to answer card',
        });
      }
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  POST /m/v1/app/latte/ask — Contextual Inline Ask                       */
    /* ---------------------------------------------------------------------- */
    if (rest === 'latte/ask') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const parsed = await readJsonBody(req, maxBodyBytes);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error });
        return true;
      }
      const v = parsed.value;
      const text = typeof v.text === 'string' ? v.text : undefined;
      const question = typeof v.question === 'string' ? v.question : undefined;
      const context = v.context === undefined || v.context === null ? undefined : v.context;
      if (context !== undefined && typeof context !== 'string') {
        sendJson(res, 400, { ok: false, error: 'shape' });
        return true;
      }
      const sessionId = typeof v.sessionId === 'string' ? v.sessionId : undefined;
      const kind = typeof v.kind === 'string' ? v.kind : undefined;
      const steer = typeof v.steer === 'boolean' ? v.steer : undefined;
      const waitParam = url.searchParams.get('wait');
      const waitMs =
        waitParam !== null && /^\d+$/.test(waitParam)
          ? Math.min(defaultAskWaitMs, Math.max(0, Number(waitParam) * 1000))
          : defaultAskWaitMs;

      try {
        const started = service.startInlineAsk({
          text,
          question,
          context,
          sessionId,
          kind,
          steer,
        });
        if (started === 'busy') {
          sendJson(res, 429, { ok: false, error: 'busy', message: 'Latte is busy with other inline asks.' });
          return true;
        }
        const state = await service.waitForInlineAsk(started.id, waitMs);
        sendJson(res, 200, { ok: true, ...(state ?? { id: started.id, state: 'working' }) });
      } catch (err) {
        if (err instanceof AskValidationError) {
          sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
          return true;
        }
        opts.onError?.('latte/ask', err);
        sendJson(res, 500, { ok: false, error: 'internal' });
      }
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/latte/ask/<id> — Inline Ask Status / Long-Poll           */
    /* ---------------------------------------------------------------------- */
    if (rest.startsWith('latte/ask/')) {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const id = decodeURIComponent(rest.slice('latte/ask/'.length));
      if (!ID_RE.test(id)) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      const waitParam = url.searchParams.get('wait');
      let waitMs = defaultAskWaitMs;
      if (waitParam !== null) {
        if (!/^\d+$/.test(waitParam)) {
          sendJson(res, 400, { ok: false, error: 'query' });
          return true;
        }
        waitMs = Math.min(defaultAskWaitMs, Math.max(0, Number(waitParam) * 1000));
      }
      const state = await service.waitForInlineAsk(id, waitMs);
      if (!state) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      sendJson(res, 200, { ok: true, ...state });
      return true;
    }

    /* ---------------------------------------------------------------------- */
    /*  GET /m/v1/app/latte/memory & DELETE /m/v1/app/latte/memory/<id>        */
    /* ---------------------------------------------------------------------- */
    if (rest === 'latte/memory') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const project = url.searchParams.get('project') ?? undefined;
      const scopeParam = url.searchParams.get('scope');
      const scope = scopeParam === 'global' || scopeParam === 'project' ? scopeParam : undefined;
      const items = service.listMemory({ project, scope });
      sendJson(res, 200, { ok: true, items, count: items.length });
      return true;
    }

    if (rest.startsWith('latte/memory/')) {
      if (method !== 'DELETE') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      const id = decodeURIComponent(rest.slice('latte/memory/'.length));
      if (!ID_RE.test(id)) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      const deleted = service.deleteMemory(id);
      if (!deleted) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      sendJson(res, 200, { ok: true, deleted: true, id });
      return true;
    }

    return false;
  };
}
