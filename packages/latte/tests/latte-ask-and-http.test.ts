import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLatteHttpHandler } from '../src/http.js';
import { LatteService } from '../src/service.js';
import { ASK_CONTEXT_MAX } from '../src/types.js';
import { createMockBridge, createScriptedLlm } from './helpers.js';

interface RunningServer {
  baseUrl: string;
  service: LatteService;
  close: () => Promise<void>;
}

const activeServers: RunningServer[] = [];

async function startTestServer(
  llmHandler: Parameters<typeof createScriptedLlm>[0],
  opts: { keepaliveMs?: number; askWaitMs?: number } = {},
): Promise<RunningServer & { bridgeState: ReturnType<typeof createMockBridge>['state'] }> {
  const { bridge, state } = createMockBridge();
  const { llm } = createScriptedLlm(llmHandler);
  const service = new LatteService({
    dataDir: ':memory:',
    bridge,
    llm,
    proactiveFlushIntervalMs: 0,
    workTickIntervalMs: 0,
  });

  const handler = createLatteHttpHandler(service, {
    keepaliveMs: opts.keepaliveMs ?? 25_000,
    askWaitMs: opts.askWaitMs ?? 2_000,
  });

  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.writableEnded) {
      res.writeHead(404);
      res.end('unhandled');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const entry: RunningServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    service,
    close: async () => {
      service.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  activeServers.push(entry);
  return { ...entry, bridgeState: state };
}

afterEach(async () => {
  while (activeServers.length) {
    await activeServers.pop()!.close();
  }
});

describe('Latte HTTP/SSE routes & Inline LatteAsk', () => {
  it('handles messages, views/latte, decision cards, and memory endpoints end-to-end', async () => {
    const { baseUrl, service, bridgeState } = await startTestServer(() => ({
      text: JSON.stringify({
        tool_calls: [],
        reply: 'All systems healthy. `local/sess-1` is active on `feat/jwt-refresh`.',
        next_actions: ['Check open PRs'],
      }),
    }));

    // 1. POST /m/v1/app/messages
    const msgRes = await fetch(`${baseUrl}/m/v1/app/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'status update', clientId: 'msg-1' }),
    });
    expect(msgRes.status).toBe(200);
    const msgJson = (await msgRes.json()) as { ok: boolean; seq: number; duplicate: boolean; events: { text: string }[] };
    expect(msgJson.ok).toBe(true);
    expect(msgJson.duplicate).toBe(false);
    expect(msgJson.events[0]?.text).toContain('local/sess-1');

    // Duplicate clientId returns duplicate: true
    const dupRes = await fetch(`${baseUrl}/m/v1/app/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'status update', clientId: 'msg-1' }),
    });
    const dupJson = (await dupRes.json()) as { duplicate: boolean };
    expect(dupJson.duplicate).toBe(true);

    // 2. Open a decision card and answer it via POST /m/v1/app/cards/<id>
    service.store.appendEvent({
      type: 'card',
      cardId: 'card_100',
      cardKind: 'free_text',
      summary: 'How should we handle rate-limit retries?',
      effects: ['write'],
      effectLabels: ['Steer session'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      freeText: true,
      devSession: 'local/sess-1',
      remember: {
        label: 'Always use exponential backoff',
        key: 'retry_policy',
        value: 'exponential backoff with jitter',
        scope: 'global',
      },
    });

    const cardRes = await fetch(`${baseUrl}/m/v1/app/cards/card_100`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Use exponential backoff capped at 30s', remember: true }),
    });
    expect(cardRes.status).toBe(200);
    const cardJson = (await cardRes.json()) as { ok: boolean; state: string; remembered: boolean };
    expect(cardJson).toMatchObject({ ok: true, state: 'approved', remembered: true });
    expect(bridgeState.actions.some((a) => a.action === 'steer')).toBe(true);

    // 3. GET /m/v1/app/views/latte
    const viewRes = await fetch(`${baseUrl}/m/v1/app/views/latte`);
    expect(viewRes.status).toBe(200);
    const viewJson = (await viewRes.json()) as {
      ok: boolean;
      events: unknown[];
      openCards: unknown[];
      memoryCount: number;
    };
    expect(viewJson.ok).toBe(true);
    expect(viewJson.events.length).toBeGreaterThanOrEqual(4);
    expect(viewJson.openCards).toHaveLength(0);
    expect(viewJson.memoryCount).toBe(1);

    // 4. GET & DELETE /m/v1/app/latte/memory
    const memListRes = await fetch(`${baseUrl}/m/v1/app/latte/memory`);
    const memList = (await memListRes.json()) as { ok: boolean; items: { id: string; key: string }[] };
    expect(memList.items).toHaveLength(1);
    expect(memList.items[0]?.key).toBe('retry_policy');

    const delRes = await fetch(`${baseUrl}/m/v1/app/latte/memory/${memList.items[0]!.id}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const memListAfter = (await (await fetch(`${baseUrl}/m/v1/app/latte/memory`)).json()) as { count: number };
    expect(memListAfter.count).toBe(0);
  });

  it('implements POST /m/v1/app/latte/ask and GET /m/v1/app/latte/ask/<id> matching LatteAsk.swift contract', async () => {
    const { baseUrl, bridgeState } = await startTestServer(async (req) => {
      await new Promise((r) => setTimeout(r, 40));
      expect(req.prompt).toContain('diff --git a/src/auth/jwt.ts');
      return {
        text: JSON.stringify({
          text: 'The lock in `src/auth/jwt.ts:42` prevents duplicate refresh calls.',
          more: ['Consider adding a unit test for concurrent 401 responses.'],
          steerInstruction: 'Add a concurrent refresh test in tests/jwt.test.ts',
        }),
      };
    });

    // Rejects context > 6000 chars with 413
    const tooLongRes = await fetch(`${baseUrl}/m/v1/app/latte/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Explain this diff', context: 'x'.repeat(ASK_CONTEXT_MAX + 1) }),
    });
    expect(tooLongRes.status).toBe(413);

    // Accepts `question` (or `text`), context, sessionId, kind, steer and returns done answer
    const askRes = await fetch(`${baseUrl}/m/v1/app/latte/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        question: 'Is this mutex safe? Also tell the session to add a test.',
        context: 'diff --git a/src/auth/jwt.ts b/src/auth/jwt.ts\n+ const lock = new Mutex();',
        sessionId: 'local/sess-1',
        kind: 'diff',
        steer: true,
      }),
    });
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as {
      ok: boolean;
      id: string;
      state: string;
      text: string;
      more?: string[];
      steered?: boolean;
    };
    expect(askJson.ok).toBe(true);
    expect(askJson.state).toBe('done');
    expect(askJson.text).toContain('src/auth/jwt.ts:42');
    expect(askJson.more).toHaveLength(1);
    expect(askJson.steered).toBe(true);
    expect(
      bridgeState.actions.some(
        (a) => a.action === 'steer' && String(a.body.text).includes('concurrent refresh test'),
      ),
    ).toBe(true);

    // Polling GET /m/v1/app/latte/ask/<id>?wait=1 returns cached done answer
    const pollRes = await fetch(`${baseUrl}/m/v1/app/latte/ask/${askJson.id}?wait=1`);
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as { id: string; state: string; text: string };
    expect(pollJson.id).toBe(askJson.id);
    expect(pollJson.state).toBe('done');
  });

  it('streams SSE events with : open preamble, Last-Event-ID replay, live updates, and keepalive', async () => {
    const { baseUrl, service } = await startTestServer(() => ({ text: '{}' }), { keepaliveMs: 80 });

    const ev1 = service.store.appendEvent({ type: 'notice', text: 'First notice' });
    const ev2 = service.store.appendEvent({ type: 'notice', text: 'Second notice' });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/m/v1/app/stream`, {
      headers: { 'last-event-id': String(ev1.seq) },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Push a live event while stream is open
    setTimeout(() => {
      service.store.appendEvent({ type: 'notice', text: 'Third live notice' });
    }, 25);

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('Third live notice') && buffer.includes(': keepalive')) {
        break;
      }
    }
    controller.abort();

    expect(buffer).toContain(': open\n\n');
    expect(buffer).not.toContain('First notice');
    expect(buffer).toContain(`id: ${ev2.seq}`);
    expect(buffer).toContain('Second notice');
    expect(buffer).toContain('Third live notice');
    expect(buffer).toContain(': keepalive\n\n');
  });
});
