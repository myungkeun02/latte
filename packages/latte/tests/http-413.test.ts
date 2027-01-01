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

  it('returns 100% HTTP 413 JSON for repeated multi-MB Content-Length and chunked oversized requests without TCP RST', async () => {
    const { bridge } = createMockBridge();
    const { llm } = createScriptedLlm(() => ({ text: JSON.stringify({ tool_calls: [], reply: 'ok' }) }));
    const service = new LatteService({
      dataDir: ':memory:',
      bridge,
      llm,
      proactiveFlushIntervalMs: 0,
      workTickIntervalMs: 0,
    });
    const handler = createLatteHttpHandler(service, { maxBodyBytes: 64 * 1024 });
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

    // 1. Repeated 3 MB Content-Length (> 64KB limit on /m/v1/app/messages)
    const threeMbPayload = JSON.stringify({ text: 'x'.repeat(3 * 1024 * 1024) });
    for (let i = 0; i < 5; i++) {
      const clRes = await fetch(`http://127.0.0.1:${port}/m/v1/app/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: threeMbPayload,
      });
      expect(clRes.status).toBe(413);
      expect(await clRes.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 2. Repeated 3 MB Transfer-Encoding: chunked (> 64KB limit)
    const chunk64k = new Uint8Array(64 * 1024).fill(0x61);
    for (let i = 0; i < 5; i++) {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === 0) controller.enqueue(new TextEncoder().encode('{"text":"'));
          if (sent < 48) {
            sent++;
            controller.enqueue(chunk64k);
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
      expect(await chunkedRes.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 3. Repeated 13 MB Content-Length and chunked against /m/v1/app/latte/attach (12MB limit)
    const thirteenMb = new Uint8Array(13 * 1024 * 1024).fill(0x41);
    for (let i = 0; i < 5; i++) {
      const uploadCl = await fetch(`http://127.0.0.1:${port}/m/v1/app/latte/attach`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'big.bin' },
        body: thirteenMb,
      });
      expect(uploadCl.status).toBe(413);
      expect(await uploadCl.json()).toEqual({ ok: false, error: 'too_large' });
    }

    const chunk256k = new Uint8Array(256 * 1024).fill(0x42);
    for (let i = 0; i < 3; i++) {
      let sent = 0;
      const uploadStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent < 52) { // 13 MB
            sent++;
            controller.enqueue(chunk256k);
          } else {
            controller.close();
          }
        },
      });
      const uploadChunked = await fetch(`http://127.0.0.1:${port}/m/v1/app/latte/attach`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'big-chunked.bin' },
        body: uploadStream,
        // @ts-expect-error Node fetch supports half-duplex streaming request bodies
        duplex: 'half',
      });
      expect(uploadChunked.status).toBe(413);
      expect(await uploadChunked.json()).toEqual({ ok: false, error: 'too_large' });
    }

    // 4. Connection: close client (http.request({ agent: false })) sending 3 MB & 13 MB
    const sendAgentFalse = (reqPath: string, payload: Buffer, headers: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: reqPath,
            agent: false,
            headers: { 'content-length': String(payload.length), ...headers },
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
      const msgClose = await sendAgentFalse('/m/v1/app/messages', threeMbBuf, { 'content-type': 'application/json' });
      expect(msgClose.status).toBe(413);
      expect(JSON.parse(msgClose.body)).toEqual({ ok: false, error: 'too_large' });
    }
    for (let i = 0; i < 5; i++) {
      const attClose = await sendAgentFalse('/m/v1/app/latte/attach', thirteenMbBuf, {
        'content-type': 'application/octet-stream',
        'x-file-name': 'big.bin',
      });
      expect(attClose.status).toBe(413);
      expect(JSON.parse(attClose.body)).toEqual({ ok: false, error: 'too_large' });
    }
  });
});
