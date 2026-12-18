import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalCliLlmExecutor, spawnCliWithStdin } from '../src/bridge.js';
import { buildReplyEvents } from '../src/choreography.js';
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

    // 3. GET /m/v1/app/views/latte (wrapped in { ok: true, data })
    const viewRes = await fetch(`${baseUrl}/m/v1/app/views/latte`);
    expect(viewRes.status).toBe(200);
    const viewJson = (await viewRes.json()) as {
      ok: boolean;
      data: {
        events: unknown[];
        openCards: unknown[];
        memoryCount: number;
      };
    };
    expect(viewJson.ok).toBe(true);
    expect(viewJson.data.events.length).toBeGreaterThanOrEqual(4);
    expect(viewJson.data.openCards).toHaveLength(0);
    expect(viewJson.data.memoryCount).toBe(1);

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

  it('serves GET /events pagination, views/approvals, views/channels, views/bots, and POST /read', async () => {
    const { baseUrl, service } = await startTestServer(() => ({ text: '{}' }));

    const ev1 = service.store.appendEvent({ type: 'message', role: 'assistant', text: 'Msg 1' });
    const ev2 = service.store.appendEvent({ type: 'message', role: 'assistant', text: 'Msg 2' });
    const ev3 = service.store.appendEvent({
      type: 'card',
      cardId: 'card_open_1',
      cardKind: 'permission',
      summary: 'Approve migration?',
      effects: ['execute'],
      effectLabels: ['Run migration'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      options: [{ id: 'approve', label: 'Approve', tone: 'primary' }],
    });
    service.store.appendEvent({
      type: 'card',
      cardId: 'card_closed_1',
      cardKind: 'confirm',
      summary: 'Deploy preview?',
      effects: ['execute'],
      effectLabels: ['Deploy'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    service.store.closeCard('card_closed_1', 'approved', { answer: 'Approved' });

    // GET /events?after=0&limit=2
    const page1 = (await (await fetch(`${baseUrl}/m/v1/app/events?after=0&limit=2`)).json()) as {
      ok: boolean;
      events: { seq: number }[];
      hasMore: boolean;
      lastSeq: number;
    };
    expect(page1.ok).toBe(true);
    expect(page1.events.map((e) => e.seq)).toEqual([ev1.seq, ev2.seq]);
    expect(page1.hasMore).toBe(true);
    expect(page1.lastSeq).toBeGreaterThan(ev3.seq);

    // GET /events?before=<ev3.seq>&limit=2
    const pageBefore = (await (await fetch(`${baseUrl}/m/v1/app/events?before=${ev3.seq}&limit=2`)).json()) as {
      ok: boolean;
      events: { seq: number }[];
      hasMore: boolean;
    };
    expect(pageBefore.ok).toBe(true);
    expect(pageBefore.events.map((e) => e.seq)).toEqual([ev1.seq, ev2.seq]);
    expect(pageBefore.hasMore).toBe(false);

    // GET /views/approvals
    const approvals = (await (await fetch(`${baseUrl}/m/v1/app/views/approvals`)).json()) as {
      ok: boolean;
      data: {
        cards: { cardId: string; summary: string }[];
        open: { cardId: string }[];
        closed: { cardId: string; state: string }[];
      };
    };
    expect(approvals.ok).toBe(true);
    expect(approvals.data.cards).toHaveLength(1);
    expect(approvals.data.cards[0]?.cardId).toBe('card_open_1');
    expect(approvals.data.open).toHaveLength(1);
    expect(approvals.data.closed).toHaveLength(1);
    expect(approvals.data.closed[0]?.cardId).toBe('card_closed_1');
    expect(approvals.data.closed[0]?.state).toBe('approved');

    // GET /views/channels before and after POST /read
    const chBefore = (await (await fetch(`${baseUrl}/m/v1/app/views/channels`)).json()) as {
      ok: boolean;
      data: { channels: { id: string; readSeq: number; unread: number; lastSeq: number }[] };
    };
    expect(chBefore.ok).toBe(true);
    expect(chBefore.data.channels).toHaveLength(1);
    expect(chBefore.data.channels[0]?.id).toBe('');
    expect(chBefore.data.channels[0]?.unread).toBeGreaterThanOrEqual(3);

    const readRes = await fetch(`${baseUrl}/m/v1/app/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: '', upTo: page1.lastSeq }),
    });
    expect(readRes.status).toBe(200);
    const chAfter = (await (await fetch(`${baseUrl}/m/v1/app/views/channels`)).json()) as {
      ok: boolean;
      data: { channels: { id: string; readSeq: number; unread: number }[] };
    };
    expect(chAfter.data.channels[0]?.readSeq).toBe(page1.lastSeq);
    expect(chAfter.data.channels[0]?.unread).toBe(0);

    // GET /views/bots
    const botsRes = (await (await fetch(`${baseUrl}/m/v1/app/views/bots`)).json()) as {
      ok: boolean;
      data: { bots: unknown[]; triggers: unknown[]; groups: unknown[] };
    };
    expect(botsRes.ok).toBe(true);
    expect(botsRes.data.bots).toEqual([]);
    expect(botsRes.data.triggers).toEqual([]);
    expect(botsRes.data.groups).toEqual([]);
  });

  it('passes prompt via closed stdin with safe cwd in LocalCliLlmExecutor and keeps readable choreography text', async () => {
    const executor = new LocalCliLlmExecutor({
      preferredOrder: ['claude'],
      binaries: { claude: process.execPath },
      hasBinary: () => true,
      cwd: '/nonexistent/path/that/does/not/exist',
      execRunner: async (_bin, args, opts) => {
        // Verify prompt is passed via stdin (not argv) and cwd fell back to a valid directory
        expect(args).toEqual(['-p', '--output-format', 'text']);
        expect(opts.input).toContain('hello via stdin');
        expect(opts.cwd).toBeTruthy();
        // Actually run a real spawned child via spawnCliWithStdin reading stdin to EOF
        const { spawnCliWithStdin } = await import('../src/bridge.js');
        return spawnCliWithStdin(
          process.execPath,
          ['-e', "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({cwd:process.cwd(),len:d.length,hasPrompt:d.includes('hello via stdin')})));"],
          { timeoutMs: 5_000, input: opts.input, cwd: opts.cwd },
        );
      },
    });

    const out = await executor.complete({ prompt: 'hello via stdin' });
    const parsed = JSON.parse(out.text) as { cwd: string; len: number; hasPrompt: boolean };
    expect(parsed.hasPrompt).toBe(true);
    expect(parsed.len).toBeGreaterThan(10);
    expect(parsed.cwd.length).toBeGreaterThan(0);

    // Choreography keeps text strictly as concise summary without duplicating sections/structuredCard,
    // while storing the full plain-text mirror in fallbackText
    const richEvents = buildReplyEvents({
      summary: 'CI failed on PR #42.',
      sections: [{ heading: 'Root Cause', body: 'Missing mock in tests/auth.test.ts:18' }],
      card: {
        kind: 'checklist',
        title: 'Next Steps',
        items: [{ label: 'Fix mock', detail: 'Update auth test fixture' }],
      },
      nextActions: ['Run tests'],
      choices: [],
    });
    expect(richEvents[0]?.sections).toHaveLength(1);
    expect(richEvents[0]?.structuredCard?.title).toBe('Next Steps');
    expect(richEvents[0]?.text).toBe('CI failed on PR #42.');
    expect(richEvents[0]?.text).not.toContain('Root Cause');
    expect(richEvents[0]?.text).not.toContain('Next Steps');
    expect(richEvents[0]?.text).not.toContain('Fix mock');
    expect(richEvents[0]?.fallbackText).toContain('CI failed on PR #42.');
    expect(richEvents[0]?.fallbackText).toContain('Root Cause');
    expect(richEvents[0]?.fallbackText).toContain('Next Steps');
    expect(richEvents[0]?.fallbackText).toContain('Fix mock');
  });

  it('handles pre-aborted AbortSignal without TDZ ReferenceError and survives to SIGKILL on timeout', async () => {
    // 1. Pre-aborted signal rejects cleanly without ReferenceError
    const ac = new AbortController();
    ac.abort();
    await expect(
      spawnCliWithStdin(process.execPath, ['-e', 'process.stdout.write("never")'], {
        timeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/CLI execution aborted/);

    // 2. Timeout sends SIGTERM, settles promise, and keeps killTimer alive to SIGKILL a SIGTERM-ignoring child
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-sigkill-'));
    const pidFile = path.join(tmpDir, 'child.pid');
    try {
      const trapScript = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        'fs.writeFileSync(process.env.PID_FILE, String(process.pid));',
        'setInterval(() => {}, 1000);',
      ].join(' ');

      await expect(
        spawnCliWithStdin(process.execPath, ['-e', trapScript], {
          timeoutMs: 250,
          killGraceMs: 150,
          env: { ...process.env, PID_FILE: pidFile },
        }),
      ).rejects.toThrow(/CLI execution timed out/);

      const childPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

      // Wait for killTimer (150ms) to deliver SIGKILL and confirm the child process actually exited
      const deadline = Date.now() + 2_000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
            alive = false;
            break;
          }
          throw err;
        }
      }
      expect(alive).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('stores, persists, and safely serves Latte attachments via /latte/attach, /share, /messages, and /latte/files/<id>', async () => {
    const seenPrompts: string[] = [];
    const { baseUrl } = await startTestServer((req) => {
      seenPrompts.push(req.prompt);
      return {
        text: JSON.stringify({
          tool_calls: [],
          reply: '첨부하신 이미지와 문서를 확인했어요.',
          next_actions: [],
        }),
      };
    });

    // 1. Upload image + PDF via POST /m/v1/app/latte/attach
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const imgUp = await fetch(`${baseUrl}/m/v1/app/latte/attach`, {
      method: 'POST',
      headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent('screen shot.png') },
      body: pngBytes,
    });
    expect(imgUp.status).toBe(200);
    const imgJson = (await imgUp.json()) as {
      ok: boolean;
      attachment: { id: string; name: string; contentType: string; size: number; url: string; kind: string };
    };
    expect(imgJson.ok).toBe(true);
    expect(imgJson.attachment).toMatchObject({
      name: 'screen shot.png',
      contentType: 'image/png',
      size: pngBytes.length,
      kind: 'image',
    });
    expect(imgJson.attachment.url).toBe(`latte/files/${imgJson.attachment.id}`);

    const pdfBytes = Buffer.from('%PDF-1.4\n%test\n');
    const pdfUp = await fetch(`${baseUrl}/m/v1/app/latte/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-file-name': 'spec.pdf' },
      body: pdfBytes,
    });
    expect(pdfUp.status).toBe(200);
    const pdfJson = (await pdfUp.json()) as {
      ok: boolean;
      attachment: { id: string; name: string; contentType: string; size: number; url: string; kind: string };
    };
    expect(pdfJson.attachment.kind).toBe('file');

    // 2. Reject blocked executable extensions & path traversal on GET
    const blockedUp = await fetch(`${baseUrl}/m/v1/app/latte/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'malware.dmg' },
      body: Buffer.from('binary'),
    });
    expect(blockedUp.status).toBe(415);

    const traversal = await fetch(`${baseUrl}/m/v1/app/latte/files/..%2F..%2Fetc%2Fpasswd`);
    expect(traversal.status).toBe(404);

    // 3. Send message with multiple attachments via POST /m/v1/app/messages
    const msgRes = await fetch(`${baseUrl}/m/v1/app/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: '이 두 개 확인해줘',
        clientId: 'att-batch-1',
        attachments: [imgJson.attachment, pdfJson.attachment],
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(seenPrompts[0]).toContain('screen shot.png');
    expect(seenPrompts[0]).toContain('spec.pdf');

    // 4. Reload timeline via GET /m/v1/app/events and verify attachments persisted
    const evRes = await fetch(`${baseUrl}/m/v1/app/events?after=0&limit=20`);
    const evJson = (await evRes.json()) as {
      events: Array<{ role?: string; text?: string; attachments?: Array<{ id: string; url: string; kind?: string }> }>;
    };
    const ownerMsg = evJson.events.find((e) => e.role === 'owner' && e.text === '이 두 개 확인해줘');
    expect(ownerMsg?.attachments).toHaveLength(2);
    expect(ownerMsg?.attachments?.[0]?.url).toBe(imgJson.attachment.url);
    expect(ownerMsg?.attachments?.[1]?.kind).toBe('file');

    // 5. Fetch stored attachment via GET /m/v1/app/latte/files/<id>
    const fetchedImg = await fetch(`${baseUrl}/m/v1/app/${imgJson.attachment.url}`);
    expect(fetchedImg.status).toBe(200);
    expect(fetchedImg.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await fetchedImg.arrayBuffer())).toEqual(pngBytes);

    // 6. Single-file POST /m/v1/app/share with caption persists attachment
    const shareRes = await fetch(`${baseUrl}/m/v1/app/share`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-file-name': 'notes.txt',
        'x-caption': encodeURIComponent('로그 공유'),
      },
      body: Buffer.from('hello logs'),
    });
    expect(shareRes.status).toBe(200);
    const shareJson = (await shareRes.json()) as { ok: boolean; seq: number; attachment: { url: string; name: string } };
    expect(shareJson.ok).toBe(true);
    expect(shareJson.attachment.name).toBe('notes.txt');
    const fetchedTxt = await fetch(`${baseUrl}/m/v1/app/${shareJson.attachment.url}`);
    expect(fetchedTxt.status).toBe(200);
    expect(await fetchedTxt.text()).toBe('hello logs');
  });
});
