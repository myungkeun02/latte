import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDevNodeHandler, startDevNodeServer } from '../src/dev-studio/node-server.js';
import type { DevBackend } from '../src/dev-studio/service.js';

const TEST_TOKEN = 'test-devnode-token-123456';
const TEST_TOKEN_HASH = crypto.createHash('sha256').update(TEST_TOKEN, 'utf8').digest('hex');

function createMockBackend(overrides: Partial<DevBackend> = {}): DevBackend {
  return {
    hostId: 'mac-test',
    list: async () => ({ repos: [], sessions: [] }),
    subagent: async () => null,
    detail: async () => null,
    diff: async () => ({ files: [], truncated: false }),
    prs: async () => [],
    act: async () => ({}),
    subscribe: () => () => undefined,
    subscribeSummaries: () => () => undefined,
    attachPut: async () => ({ id: 'att1', url: '/dev/v1/attach/att1', name: 'f' }),
    attachGet: async () => undefined,
    preview: async () => ({ simulators: [], web: [] }),
    simShot: async () => Buffer.alloc(0),
    simOpen: async () => undefined,
    web: async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }),
    ...overrides,
  };
}

describe('DevNode server 413 body limit & SSE hardening', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    while (closers.length) await closers.pop()!();
  });

  it('returns 100% HTTP 413 JSON for repeated multi-MB Content-Length and chunked oversized bodies without TCP RST', async () => {
    const started = await startDevNodeServer({
      backend: createMockBackend(),
      axHome: '/tmp/unused-devnode-test',
      host: '127.0.0.1',
      port: 0,
      tokenHash: async () => TEST_TOKEN_HASH,
    });
    closers.push(started.close);

    // 1. Repeated 3 MB Content-Length (> 64KB MAX_JSON on /dev/v1/act/ping)
    const threeMbPayload = JSON.stringify({ data: 'x'.repeat(3 * 1024 * 1024) });
    for (let i = 0; i < 5; i++) {
      const clRes = await fetch(`http://127.0.0.1:${started.port}/dev/v1/act/ping`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_TOKEN}`,
          'content-type': 'application/json',
        },
        body: threeMbPayload,
      });
      expect(clRes.status).toBe(413);
      expect(await clRes.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 2. Repeated 3 MB Transfer-Encoding: chunked (> 64KB MAX_JSON)
    const chunk64k = new Uint8Array(64 * 1024).fill(0x61);
    for (let i = 0; i < 5; i++) {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === 0) controller.enqueue(new TextEncoder().encode('{"pad":"'));
          if (sent < 48) {
            sent++;
            controller.enqueue(chunk64k);
          } else {
            controller.enqueue(new TextEncoder().encode('"}'));
            controller.close();
          }
        },
      });
      const chunkedRes = await fetch(`http://127.0.0.1:${started.port}/dev/v1/act/ping`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_TOKEN}`,
          'content-type': 'application/json',
        },
        body: stream,
        // @ts-expect-error Node fetch supports half-duplex streaming request bodies
        duplex: 'half',
      });
      expect(chunkedRes.status).toBe(413);
      expect(await chunkedRes.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 3. Repeated 13 MB upload (> 12MB MAX_UPLOAD on /dev/v1/attach)
    const thirteenMb = new Uint8Array(13 * 1024 * 1024).fill(0x41);
    for (let i = 0; i < 3; i++) {
      const attRes = await fetch(`http://127.0.0.1:${started.port}/dev/v1/attach`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TEST_TOKEN}`,
          'content-type': 'application/octet-stream',
          'x-file-name': 'big.bin',
        },
        body: thirteenMb,
      });
      expect(attRes.status).toBe(413);
      expect(await attRes.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 4. Connection: close client (http.request({ agent: false })) sending 3 MB & 13 MB
    const sendAgentFalse = (reqPath: string, payload: Buffer, headers: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: started.port,
            method: 'POST',
            path: reqPath,
            agent: false,
            headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-length': String(payload.length), ...headers },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });

    const threeMbBuf = Buffer.from(threeMbPayload, 'utf8');
    const thirteenMbBuf = Buffer.from(thirteenMb);
    for (let i = 0; i < 5; i++) {
      const actCloseRes = await sendAgentFalse('/dev/v1/act/ping', threeMbBuf, { 'content-type': 'application/json' });
      expect(actCloseRes.status).toBe(413);
      expect(JSON.parse(actCloseRes.body)).toEqual({ ok: false, error: 'too_large' });
    }
    for (let i = 0; i < 3; i++) {
      const attCloseRes = await sendAgentFalse('/dev/v1/attach', thirteenMbBuf, {
        'content-type': 'application/octet-stream',
        'x-file-name': 'big.bin',
      });
      expect(attCloseRes.status).toBe(413);
      expect(JSON.parse(attCloseRes.body)).toEqual({ ok: false, error: 'too_large' });
    }
  });

  it('disables server.requestTimeout for long-lived SSE and sets X-Accel-Buffering: no', async () => {
    let createdServer: http.Server | undefined;
    const origCreateServer = http.createServer;
    vi.spyOn(http, 'createServer').mockImplementation(((...args: Parameters<typeof http.createServer>) => {
      const srv = origCreateServer(...args);
      createdServer = srv;
      return srv;
    }) as typeof http.createServer);

    let unsubCount = 0;
    const started = await startDevNodeServer({
      backend: createMockBackend({
        subscribeSummaries: () => () => { unsubCount++; },
      }),
      axHome: '/tmp/unused-devnode-test',
      host: '127.0.0.1',
      port: 0,
      tokenHash: async () => TEST_TOKEN_HASH,
    });
    closers.push(started.close);

    expect(createdServer).toBeDefined();
    expect(createdServer!.requestTimeout).toBe(0);

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: started.port,
          path: '/dev/v1/stream',
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['x-accel-buffering']).toBe('no');
          res.once('data', (chunk: Buffer) => {
            expect(chunk.toString('utf8')).toContain(': open');
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => { /* expected after destroy */ });
      req.end();
    });

    // Wait briefly for server-side close handler
    await new Promise((r) => setTimeout(r, 50));
    expect(unsubCount).toBe(1);
  });

  it('cleans up SSE idempotently on res close/error, unrefs keepalive timer, disables req/res timeouts, and destroys on failed write', async () => {
    vi.useFakeTimers();

    let unsubCalls = 0;
    let pushSummary: ((s: never) => void) | undefined;

    const handler = createDevNodeHandler({
      backend: createMockBackend({
        subscribeSummaries: (cb) => {
          pushSummary = cb as (s: never) => void;
          return () => { unsubCalls++; };
        },
      }),
      axHome: '/tmp/unused-devnode-test',
      tokenHash: async () => TEST_TOKEN_HASH,
    });

    const req = Object.assign(new EventEmitter(), {
      url: '/dev/v1/stream',
      method: 'GET',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      socket: { remoteAddress: '127.0.0.1', setNoDelay: vi.fn() },
      setTimeout: vi.fn(),
    });

    let shouldThrowWrite = false;
    const written: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setTimeout: vi.fn(),
      writeHead: vi.fn((_status: number, headers?: Record<string, string>) => {
        res.headersSent = true;
        res._headers = headers;
      }),
      flushHeaders: vi.fn(),
      write: vi.fn((chunk: string) => {
        if (shouldThrowWrite) throw new Error('broken pipe');
        written.push(chunk);
        return true;
      }),
      end: vi.fn(),
      destroy: vi.fn(() => {
        res.destroyed = true;
      }),
      _headers: undefined as Record<string, string> | undefined,
    });

    const unrefSpy = vi.fn();
    const origSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const handle = origSetInterval(...args);
      handle.unref = unrefSpy as unknown as typeof handle.unref;
      return handle;
    }) as typeof setInterval);

    handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    // Let async auth complete
    await Promise.resolve();
    await Promise.resolve();

    expect(req.setTimeout).toHaveBeenCalledWith(0);
    expect(res.setTimeout).toHaveBeenCalledWith(0);
    expect(res._headers?.['x-accel-buffering']).toBe('no');
    expect(setIntervalSpy).toHaveBeenCalled();
    expect(unrefSpy).toHaveBeenCalled();
    expect(written[0]).toBe(': open\n\n');

    // Case 1: write throws -> calls done() + res.destroy(), and subsequent close/error events do NOT double-unsubscribe
    shouldThrowWrite = true;
    pushSummary?.({ id: 's1' } as never);
    expect(unsubCalls).toBe(1);
    expect(res.destroy).toHaveBeenCalledTimes(1);

    // Firing close/error on both req and res must be idempotent
    res.emit('close');
    res.emit('error', new Error('gone'));
    req.emit('close');
    expect(unsubCalls).toBe(1);

    // Advancing timers must not attempt more writes after cleanup
    const writesBefore = res.write.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(res.write.mock.calls.length).toBe(writesBefore);
  });

  it('cleans up SSE subscription when only res emits close (without req close)', async () => {
    let unsubCalls = 0;
    const handler = createDevNodeHandler({
      backend: createMockBackend({
        subscribeSummaries: () => () => { unsubCalls++; },
      }),
      axHome: '/tmp/unused-devnode-test',
      tokenHash: async () => TEST_TOKEN_HASH,
    });

    const req = Object.assign(new EventEmitter(), {
      url: '/dev/v1/stream',
      method: 'GET',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      socket: { remoteAddress: '127.0.0.1', setNoDelay: vi.fn() },
      setTimeout: vi.fn(),
    });
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setTimeout: vi.fn(),
      writeHead: vi.fn(() => { res.headersSent = true; }),
      flushHeaders: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(),
      destroy: vi.fn(() => { res.destroyed = true; }),
    });

    handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    await Promise.resolve();
    await Promise.resolve();

    res.emit('close');
    expect(unsubCalls).toBe(1);
  });

  it('stops SSE keepalive and unsubscribes when res.writableEnded becomes true before next tick', async () => {
    vi.useFakeTimers();

    let unsubCalls = 0;
    const handler = createDevNodeHandler({
      backend: createMockBackend({
        subscribeSummaries: () => () => { unsubCalls++; },
      }),
      axHome: '/tmp/unused-devnode-test',
      tokenHash: async () => TEST_TOKEN_HASH,
    });

    const req = Object.assign(new EventEmitter(), {
      url: '/dev/v1/stream',
      method: 'GET',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      socket: { remoteAddress: '127.0.0.1', setNoDelay: vi.fn() },
      setTimeout: vi.fn(),
    });
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setTimeout: vi.fn(),
      writeHead: vi.fn(() => { res.headersSent = true; }),
      flushHeaders: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(),
      destroy: vi.fn(() => { res.destroyed = true; }),
    });

    handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    await Promise.resolve();
    await Promise.resolve();

    res.writableEnded = true;
    vi.advanceTimersByTime(25_000);
    expect(unsubCalls).toBe(1);
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });
});
