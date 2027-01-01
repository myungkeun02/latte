import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLatteHttpHandler } from '../src/http.js';
import { LatteService } from '../src/service.js';
import { createMockBridge, createScriptedLlm } from './helpers.js';

describe('Latte HTTP 413 body limit reliability', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it('returns clean HTTP 413 JSON with Connection: close for Content-Length and chunked oversized requests', async () => {
    const { bridge } = createMockBridge();
    const { llm } = createScriptedLlm(() => ({ text: JSON.stringify({ tool_calls: [], reply: 'ok' }) }));
    const service = new LatteService({
      dataDir: ':memory:',
      bridge,
      llm,
      proactiveFlushIntervalMs: 0,
      workTickIntervalMs: 0,
    });
    const handler = createLatteHttpHandler(service, { maxBodyBytes: 8 * 1024 });
    const server = http.createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled && !res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    closers.push(async () => {
      service.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // 1. Oversized Content-Length (> 8KB limit)
    const bigPayload = JSON.stringify({ text: 'x'.repeat(128 * 1024) });
    const clRes = await fetch(`http://127.0.0.1:${port}/m/v1/app/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigPayload,
    });
    expect(clRes.status).toBe(413);
    expect(clRes.headers.get('connection')?.toLowerCase()).toBe('close');
    expect(await clRes.json()).toEqual({ ok: false, error: 'too_large' });

    // 2. Oversized Transfer-Encoding: chunked (> 8KB limit)
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(new TextEncoder().encode('{"text":"'));
        if (sent < 16) {
          sent++;
          controller.enqueue(new Uint8Array(8192).fill(0x61));
        } else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
    });
    const chunkedRes = await fetch(`http://127.0.0.1:${port}/m/v1/app/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      // @ts-expect-error Node fetch supports half-duplex streaming request bodies
      duplex: 'half',
    });
    expect(chunkedRes.status).toBe(413);
    expect(chunkedRes.headers.get('connection')?.toLowerCase()).toBe('close');
    expect(await chunkedRes.json()).toEqual({ ok: false, error: 'too_large' });

    // 3. Upload endpoint Content-Length pre-check rejects immediately without reading body
    const uploadRes = await new Promise<{ status: number; connection?: string; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/m/v1/app/latte/attach',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(100 * 1024 * 1024),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode ?? 0,
            connection: res.headers.connection,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        },
      );
      req.on('error', reject);
      req.flushHeaders();
    });
    expect(uploadRes.status).toBe(413);
    expect(uploadRes.connection?.toLowerCase()).toBe('close');
    expect(JSON.parse(uploadRes.body)).toEqual({ ok: false, error: 'too_large' });
  });
});
