import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  type DecodedTunnelFrame,
  type HeaderMap,
  type PushSendRequest,
  type PushSendResponse,
} from '../src/protocol.js';
import type { RelayLogEvent } from '../src/security.js';
import { createRelayPushServer, type RelayPushServer } from '../src/server.js';

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface HttpResponseResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: Buffer | string;
}): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

interface MockMacDaemon {
  tunnelWs: WebSocket;
  localPort: number;
  cancelledStreams: Array<{ streamId: string; reason?: string }>;
  sseCancelledPromise: Promise<{ streamId: string; reason?: string }>;
  sendTunnelPush: (payload: PushSendRequest) => Promise<PushSendResponse>;
  close: () => Promise<void>;
}

/**
 * Spins up a real local Mac HTTP/SSE/WebSocket server and bridges it to the Relay
 * via an outbound persistent WebSocket tunnel using RelayTunnelProtocol.
 */
async function startMockMacDaemon(opts: {
  relayPort: number;
  machineId: string;
  machineSecret: string;
  encoding?: 'binary' | 'json';
  respondToPing?: boolean;
}): Promise<MockMacDaemon> {
  const cancelledStreams: Array<{ streamId: string; reason?: string }> = [];
  let resolveSseCancel!: (ev: { streamId: string; reason?: string }) => void;
  const sseCancelledPromise = new Promise<{ streamId: string; reason?: string }>((resolve) => {
    resolveSseCancel = resolve;
  });

  const localSseTimers = new Set<NodeJS.Timeout>();
  const localWss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols.has('ax-pty-v2')) return 'ax-pty-v2';
      if (protocols.has('ax-pty-v1')) return 'ax-pty-v1';
      return false;
    },
  });

  const localServer = http.createServer((req, res) => {
    const url = req.url ?? '/';

    // Echo headers/path/method for subdomain, fallback, cookie, and federation tests
    if (url.startsWith('/m/v1/app/dev/web/') || url.startsWith('/dev/v1/')) {
      const secureFlag = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.setHeader(
        'set-cookie',
        `ax_web=session_tok_xyz; Path=/m/v1/app/dev/web/127.0.0.1/3000; HttpOnly${secureFlag}`,
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          machineId: opts.machineId,
          method: req.method,
          url,
          headers: req.headers,
        }),
      );
      return;
    }

    // Pairing endpoint: returns 401 on bad pin, 200 on pin === "123456"
    if (url.startsWith('/m/p/') && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { pin?: string };
        if (parsed.pin === '123456') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, paired: true }));
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_pin' }));
        }
      });
      return;
    }

    // Real SSE stream (/m/v1/app/dev/stream)
    if (url.startsWith('/m/v1/app/dev/stream')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.flushHeaders();
      let seq = 1;
      res.write(`id: ${seq}\ndata: {"event":"hello","lastEventId":"${req.headers['last-event-id'] ?? ''}"}\n\n`);
      const timer = setInterval(() => {
        seq++;
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer);
          localSseTimers.delete(timer);
          return;
        }
        res.write(`id: ${seq}\ndata: {"event":"tick","seq":${seq}}\n\n`);
      }, 25);
      localSseTimers.add(timer);
      res.on('close', () => {
        clearInterval(timer);
        localSseTimers.delete(timer);
      });
      return;
    }

    // Multi-chunk binary upload echo (/m/v1/app/dev/attach)
    if (url.startsWith('/m/v1/app/dev/attach') && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const full = Buffer.concat(chunks);
        const sha256 = crypto.createHash('sha256').update(full).digest('hex');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bytes: full.length, sha256 }));
      });
      return;
    }

    // Slow hanging non-SSE response (sends headers immediately, then stalls without body/end)
    if (url.startsWith('/m/v1/app/dev/stall')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      return;
    }

    // Large binary download (/m/v1/app/dev/download?bytes=N)
    if (url.startsWith('/m/v1/app/dev/download')) {
      const parsedUrl = new URL(url, 'http://localhost');
      const totalBytes = Number(parsedUrl.searchParams.get('bytes') ?? 256 * 1024);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const buf = Buffer.alloc(totalBytes, 0xab);
      for (let off = 0; off < buf.length; off += 64 * 1024) {
        res.write(buf.subarray(off, Math.min(off + 64 * 1024, buf.length)));
      }
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  localServer.on('upgrade', (req, socket, head) => {
    const reqUrl = req.url ?? '';
    if (reqUrl.startsWith('/m/v1/app/dev/pty')) {
      const parsed = new URL(reqUrl, 'http://localhost');
      const rejectMode = parsed.searchParams.get('reject');
      if (rejectMode === '401' || rejectMode === 'legacy') {
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (rejectMode === '403') {
        socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      localWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, isBinary) => {
          const buf = rawDataToBuffer(data);
          if (isBinary) {
            ws.send(Buffer.concat([Buffer.from([0xff]), buf]), { binary: true });
          } else {
            ws.send(`pty:${buf.toString('utf8')}`, { binary: false });
          }
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const localAddr = localServer.address();
  if (!localAddr || typeof localAddr === 'string') throw new Error('Expected TCP port');
  const localPort = localAddr.port;

  // Connect outbound WebSocket tunnel to the Relay
  const query = `machineId=${encodeURIComponent(opts.machineId)}${opts.encoding === 'json' ? '&encoding=json' : ''}`;
  const tunnelWs = new WebSocket(`ws://127.0.0.1:${opts.relayPort}/tunnel/connect?${query}`, {
    headers: { authorization: `Bearer ${opts.machineSecret}` },
  });

  await new Promise<void>((resolve, reject) => {
    tunnelWs.once('open', () => resolve());
    tunnelWs.once('error', reject);
  });

  const preferBinary = opts.encoding !== 'json';
  const sendFrame = (frame: DecodedTunnelFrame): void => {
    if (tunnelWs.readyState !== WebSocket.OPEN) return;
    const enc = encodeTunnelFrame(frame, preferBinary);
    tunnelWs.send(enc.payload, { binary: enc.binary });
  };

  const activeReqs = new Map<string, http.ClientRequest>();
  const activeWs = new Map<string, WebSocket>();
  const pendingPushes = new Map<string, (res: PushSendResponse) => void>();

  tunnelWs.on('message', (raw, isBinary) => {
    const frame = decodeTunnelFrame(rawDataToBuffer(raw), isBinary);
    if (!frame) return;

    if (frame.type === 'ping') {
      if (opts.respondToPing !== false) {
        sendFrame({ type: 'pong', ts: frame.ts });
      }
      return;
    }

    if (frame.type === 'push_result') {
      const resolver = pendingPushes.get(frame.requestId);
      if (resolver) {
        pendingPushes.delete(frame.requestId);
        resolver(frame.result);
      }
      return;
    }

    if (frame.type === 'req_open') {
      const localReq = http.request(
        {
          host: '127.0.0.1',
          port: localPort,
          method: frame.method,
          path: frame.path,
          headers: frame.headers,
        },
        (localRes) => {
          const headers: HeaderMap = {};
          for (const [k, v] of Object.entries(localRes.headers)) {
            if (v !== undefined) headers[k] = v;
          }
          sendFrame({
            type: 'res_head',
            streamId: frame.streamId,
            status: localRes.statusCode ?? 200,
            headers,
          });
          localRes.on('data', (chunk: Buffer) => {
            sendFrame({ type: 'res_chunk', streamId: frame.streamId, data: chunk });
          });
          localRes.on('end', () => {
            activeReqs.delete(frame.streamId);
            sendFrame({ type: 'res_end', streamId: frame.streamId });
          });
        },
      );
      localReq.on('error', () => {
        activeReqs.delete(frame.streamId);
        sendFrame({ type: 'stream_cancel', streamId: frame.streamId, reason: 'local_error' });
      });
      activeReqs.set(frame.streamId, localReq);
      return;
    }

    if (frame.type === 'req_chunk') {
      activeReqs.get(frame.streamId)?.write(frame.data);
      return;
    }

    if (frame.type === 'req_end') {
      activeReqs.get(frame.streamId)?.end();
      return;
    }

    if (frame.type === 'stream_cancel') {
      const ev = { streamId: frame.streamId, reason: frame.reason };
      cancelledStreams.push(ev);
      resolveSseCancel(ev);
      const localReq = activeReqs.get(frame.streamId);
      if (localReq) {
        activeReqs.delete(frame.streamId);
        localReq.destroy();
      }
      return;
    }

    if (frame.type === 'ws_open') {
      const upstreamWs = new WebSocket(`ws://127.0.0.1:${localPort}${frame.path}`, frame.protocols);
      activeWs.set(frame.streamId, upstreamWs);
      let closedSent = false;
      upstreamWs.on('open', () => {
        sendFrame({
          type: 'ws_opened',
          streamId: frame.streamId,
          ...(upstreamWs.protocol ? { protocol: upstreamWs.protocol } : {}),
        });
      });
      upstreamWs.on('unexpected-response', (_req, res) => {
        if (closedSent) return;
        closedSent = true;
        activeWs.delete(frame.streamId);
        const isLegacy = frame.path.includes('reject=legacy');
        sendFrame({
          type: 'ws_close',
          streamId: frame.streamId,
          code: 1008,
          reason: res.statusCode === 401 ? 'unauthorized' : res.statusCode === 403 ? 'forbidden' : 'upstream_ws_rejected',
          ...(!isLegacy && res.statusCode ? { httpStatus: res.statusCode } : {}),
        });
        res.resume();
      });
      upstreamWs.on('message', (data, bin) => {
        sendFrame({
          type: 'ws_data',
          streamId: frame.streamId,
          data: rawDataToBuffer(data),
          isBinary: bin,
        });
      });
      upstreamWs.on('close', (code, reasonBuf) => {
        activeWs.delete(frame.streamId);
        if (closedSent) return;
        closedSent = true;
        sendFrame({
          type: 'ws_close',
          streamId: frame.streamId,
          code,
          reason: reasonBuf.toString('utf8'),
        });
      });
      upstreamWs.on('error', () => {
        activeWs.delete(frame.streamId);
        if (closedSent) return;
        closedSent = true;
        sendFrame({ type: 'ws_close', streamId: frame.streamId, code: 1011, reason: 'upstream_ws_error' });
      });
      return;
    }

    if (frame.type === 'ws_data') {
      const upstreamWs = activeWs.get(frame.streamId);
      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(frame.data, { binary: frame.isBinary });
      }
      return;
    }

    if (frame.type === 'ws_close') {
      const upstreamWs = activeWs.get(frame.streamId);
      if (upstreamWs) {
        activeWs.delete(frame.streamId);
        upstreamWs.close(frame.code ?? 1000, frame.reason ?? '');
      }
    }
  });

  return {
    tunnelWs,
    localPort,
    cancelledStreams,
    sseCancelledPromise,
    sendTunnelPush(payload: PushSendRequest): Promise<PushSendResponse> {
      return new Promise((resolve) => {
        const requestId = crypto.randomUUID();
        pendingPushes.set(requestId, resolve);
        sendFrame({ type: 'push_send', requestId, payload });
      });
    },
    async close(): Promise<void> {
      for (const t of localSseTimers) clearInterval(t);
      localSseTimers.clear();
      for (const ws of activeWs.values()) ws.close();
      activeWs.clear();
      tunnelWs.close();
      localWss.close();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    },
  };
}

describe('RelayPushServer end-to-end integration', () => {
  let relay: RelayPushServer | undefined;
  const daemons: MockMacDaemon[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()!.close();
    }
    if (relay) {
      await relay.close();
      relay = undefined;
    }
  });

  it('routes subdomain & /r/<id> fallback, forwards headers & Set-Cookie, and preserves privacy in logs', async () => {
    const logs: RelayLogEvent[] = [];
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        trustProxy: true,
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
      },
      log: (ev) => logs.push(ev),
    });
    const addr = await relay.listen(0, '127.0.0.1');

    // Register machine via POST /v1/machines/register
    const regRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ machineId: 'mac-a1b2c3', accountId: 'acct-1', label: 'MacBook Pro' }),
    });
    expect(regRes.status).toBe(201);
    const regJson = JSON.parse(regRes.body.toString('utf8')) as {
      ok: boolean;
      machineId: string;
      machineSecret: string;
      relayUrl: string;
    };
    expect(regJson.ok).toBe(true);
    expect(regJson.relayUrl).toBe('https://mac-a1b2c3.relay.localhost');

    // Machine offline returns clean 503
    const offlineRes = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/home',
      headers: { host: 'mac-a1b2c3.relay.localhost' },
    });
    expect(offlineRes.status).toBe(503);
    expect(JSON.parse(offlineRes.body.toString('utf8'))).toEqual({
      ok: false,
      error: 'machine_offline',
    });

    // Connect Mac daemon outbound tunnel
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-a1b2c3',
      machineSecret: regJson.machineSecret,
    });
    daemons.push(daemon);

    // 1. Subdomain routing: exact path preserved verbatim + headers + Set-Cookie round-trip
    const subRes = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/dashboard?tab=1&token=super_secret_qs',
      headers: {
        host: 'mac-a1b2c3.relay.localhost',
        'x-forwarded-proto': 'https',
        authorization: 'Bearer ultra-secret-user-jwt',
        cookie: 'ax_web=existing_cookie_value',
        origin: 'https://mac-a1b2c3.relay.localhost',
        'last-event-id': '42',
        'x-app-version': '1.2.0',
        'x-app-platform': 'ios',
      },
    });

    expect(subRes.status).toBe(200);
    expect(subRes.headers['set-cookie']).toEqual([
      'ax_web=session_tok_xyz; Path=/m/v1/app/dev/web/127.0.0.1/3000; HttpOnly; Secure',
    ]);
    const subBody = JSON.parse(subRes.body.toString('utf8')) as {
      url: string;
      headers: Record<string, string>;
    };
    expect(subBody.url).toBe('/m/v1/app/dev/web/127.0.0.1/3000/dashboard?tab=1&token=super_secret_qs');
    expect(subBody.headers['authorization']).toBe('Bearer ultra-secret-user-jwt');
    expect(subBody.headers['cookie']).toBe('ax_web=existing_cookie_value');
    expect(subBody.headers['origin']).toBe('https://mac-a1b2c3.relay.localhost');
    expect(subBody.headers['last-event-id']).toBe('42');
    expect(subBody.headers['x-app-version']).toBe('1.2.0');
    expect(subBody.headers['x-app-platform']).toBe('ios');
    expect(subBody.headers['x-forwarded-proto']).toBe('https');
    expect(subBody.headers['x-forwarded-prefix']).toBeUndefined();

    // 2. Local-dev / IP fallback mode: /r/<machineId>/m/... strips prefix & injects X-Forwarded-Prefix
    const fallbackRes = await httpRequest({
      port: addr.port,
      path: '/r/mac-a1b2c3/m/v1/app/dev/web/127.0.0.1/3000/index.html?view=split',
      headers: { host: '127.0.0.1' },
    });
    expect(fallbackRes.status).toBe(200);
    const fbBody = JSON.parse(fallbackRes.body.toString('utf8')) as {
      url: string;
      headers: Record<string, string>;
    };
    expect(fbBody.url).toBe('/m/v1/app/dev/web/127.0.0.1/3000/index.html?view=split');
    expect(fbBody.headers['x-forwarded-prefix']).toBe('/r/mac-a1b2c3');

    // 3. Privacy audit: logs never contain Authorization, Cookie, or secret values
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain('ultra-secret-user-jwt');
    expect(serializedLogs).not.toContain('existing_cookie_value');
    expect(serializedLogs).not.toContain('session_tok_xyz');
    expect(serializedLogs).not.toContain(regJson.machineSecret);
  });

  it('streams SSE immediately without buffering and sends stream_cancel on client abort', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-sse01' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-sse01',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    const receivedEvents: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: '/m/v1/app/dev/stream',
          headers: {
            host: 'mac-sse01.relay.localhost',
            'last-event-id': '99',
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toContain('text/event-stream');
          expect(res.headers['x-accel-buffering']).toBe('no');

          res.on('data', (chunk: Buffer) => {
            receivedEvents.push(chunk.toString('utf8'));
            if (receivedEvents.join('').includes('"seq":3')) {
              // Abort SSE client mid-stream -> must trigger stream_cancel on Mac daemon!
              req.destroy();
              resolve();
            }
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    const combined = receivedEvents.join('');
    expect(combined).toContain('"event":"hello"');
    expect(combined).toContain('"lastEventId":"99"');
    expect(combined).toContain('"seq":3');

    const cancelEvent = await Promise.race([
      daemon.sseCancelledPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for stream_cancel')), 2_000),
      ),
    ]);
    expect(cancelEvent.streamId).toBeTruthy();
    expect(cancelEvent.reason).toBe('client_disconnected');
  });

  it('streams multi-chunk binary uploads & downloads and enforces upload/response limits', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          heartbeatIntervalMs: 25_000,
          heartbeatTimeoutMs: 10_000,
          maxUploadBytes: 1024 * 1024, // 1 MB for fast test
          maxResponseBytes: 1024 * 1024,
          chunkSizeBytes: 64 * 1024,
          ipMaxRequestsPerMinute: 600,
          machineMaxRequestsPerMinute: 1200,
          pairingMaxRequestsPerWindow: 20,
          pairingWindowMs: 600_000,
          pairingLockoutThreshold: 10,
          pairingLockoutDurationMs: 900_000,
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-bin01' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-bin01',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    // 512 KB binary upload (8 chunks of 64 KB)
    const uploadBuf = crypto.randomBytes(512 * 1024);
    const expectedHash = crypto.createHash('sha256').update(uploadBuf).digest('hex');

    const upRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/m/v1/app/dev/attach',
      headers: {
        host: 'mac-bin01.relay.localhost',
        'content-type': 'application/octet-stream',
        'content-length': String(uploadBuf.length),
      },
      body: uploadBuf,
    });
    expect(upRes.status).toBe(200);
    expect(JSON.parse(upRes.body.toString('utf8'))).toEqual({
      bytes: uploadBuf.length,
      sha256: expectedHash,
    });

    // Oversized upload rejected with 413
    const tooBig = Buffer.alloc(1024 * 1024 + 1024, 0x01);
    const bigRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/m/v1/app/dev/attach',
      headers: {
        host: 'mac-bin01.relay.localhost',
        'content-length': String(tooBig.length),
      },
      body: tooBig,
    });
    expect(bigRes.status).toBe(413);

    // Multi-chunk 300 KB download
    const dlRes = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/download?bytes=307200',
      headers: { host: 'mac-bin01.relay.localhost' },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.body.length).toBe(307200);
    expect(dlRes.body[0]).toBe(0xab);
    expect(dlRes.body[307199]).toBe(0xab);
  });

  it('proxies WebSocket PTY (/m/v1/app/dev/pty) bidirectionally for text & binary frames', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-pty01' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-pty01',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    const clientWs = new WebSocket(`ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty?session=main`, {
      headers: { host: 'mac-pty01.relay.localhost' },
    });

    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    const textEcho = new Promise<string>((resolve) => {
      clientWs.once('message', (data, isBinary) => {
        expect(isBinary).toBe(false);
        resolve(rawDataToBuffer(data).toString('utf8'));
      });
    });
    clientWs.send('echo hello', { binary: false });
    expect(await textEcho).toBe('pty:echo hello');

    const binEcho = new Promise<Buffer>((resolve) => {
      clientWs.once('message', (data, isBinary) => {
        expect(isBinary).toBe(true);
        resolve(rawDataToBuffer(data));
      });
    });
    clientWs.send(Buffer.from([0x1b, 0x5b, 0x41]), { binary: true });
    expect(await binEcho).toEqual(Buffer.from([0xff, 0x1b, 0x5b, 0x41]));

    clientWs.close(1000, 'done');
  });

  it('enforces pairing 423 brute-force lockout after 10 consecutive 401/403s', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-pair1' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-pair1',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    for (let i = 0; i < 10; i++) {
      const attempt = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/m/p/nonce-abc/app',
        headers: {
          host: 'mac-pair1.relay.localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pin: '000000' }),
      });
      expect(attempt.status).toBe(401);
    }

    // 11th attempt must be blocked at the Relay edge with 423 Locked + retryAfterSec
    const lockedRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/m/p/nonce-abc/app',
      headers: {
        host: 'mac-pair1.relay.localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ pin: '123456' }),
    });
    expect(lockedRes.status).toBe(423);
    const body = JSON.parse(lockedRes.body.toString('utf8')) as {
      ok: boolean;
      error: string;
      retryAfterSec: number;
    };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('pairing_locked');
    expect(body.retryAfterSec).toBeGreaterThan(800);
    expect(Number(lockedRes.headers['retry-after'])).toBeGreaterThan(800);
  });

  it('supports Multi-Mac Federation within same accountId and rejects cross-account calls', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');

    const macA = relay.registry.register({ machineId: 'mac-prim1', accountId: 'acct-alpha' });
    const macB = relay.registry.register({ machineId: 'mac-node2', accountId: 'acct-alpha' });
    const macC = relay.registry.register({ machineId: 'mac-evil3', accountId: 'acct-beta' });

    const daemonB = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-node2',
      machineSecret: macB.machineSecret,
    });
    daemons.push(daemonB);

    // Same account federation succeeds and forwards /dev/v1/... cleanly
    const okFed = await httpRequest({
      port: addr.port,
      path: '/v1/federation/mac-node2/dev/v1/sessions?active=1',
      headers: {
        'x-relay-machine-id': 'mac-prim1',
        'x-relay-machine-secret': macA.machineSecret,
        authorization: 'Bearer target-devnode-token',
      },
    });
    expect(okFed.status).toBe(200);
    const fedBody = JSON.parse(okFed.body.toString('utf8')) as {
      machineId: string;
      url: string;
      headers: Record<string, string>;
    };
    expect(fedBody.machineId).toBe('mac-node2');
    expect(fedBody.url).toBe('/dev/v1/sessions?active=1');
    expect(fedBody.headers['authorization']).toBe('Bearer target-devnode-token');
    expect(fedBody.headers['x-relay-machine-secret']).toBeUndefined();

    // Cross-account federation is rejected with 403
    const forbiddenFed = await httpRequest({
      port: addr.port,
      path: '/v1/federation/mac-node2/dev/v1/sessions',
      headers: {
        'x-machine-id': 'mac-evil3',
        authorization: `Bearer ${macC.machineSecret}`,
      },
    });
    expect(forbiddenFed.status).toBe(403);
    expect(JSON.parse(forbiddenFed.body.toString('utf8'))).toEqual({
      ok: false,
      error: 'federation_forbidden',
    });
  });

  it('serves Push HTTP API + tunnel push_send frames (alert, liveactivity, topic validation, 410 shouldClearToken)', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-push1' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-push1',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    // 1. Alert push via HTTP POST /v1/push/send
    const alertRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/push/send',
      headers: {
        'content-type': 'application/json',
        'x-machine-id': 'mac-push1',
        authorization: `Bearer ${reg.machineSecret}`,
      },
      body: JSON.stringify({
        kind: 'alert',
        token: 'device-token-abcdef123456',
        environment: 'production',
        category: 'DEV_ASK',
        interruptionLevel: 'time-sensitive',
        collapseId: 'ask-1',
        alert: { title: 'Agent Question', body: 'Deploy to staging?' },
      }),
    });
    expect(alertRes.status).toBe(200);
    expect(JSON.parse(alertRes.body.toString('utf8'))).toMatchObject({
      ok: true,
      status: 200,
      shouldClearToken: false,
      dryRun: true,
    });

    // 2. Live Activity push via HTTP POST /v1/push/send
    const laRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/push/send',
      headers: {
        'content-type': 'application/json',
        'x-machine-id': 'mac-push1',
        authorization: `Bearer ${reg.machineSecret}`,
      },
      body: JSON.stringify({
        kind: 'liveactivity',
        token: 'la-token-abcdef123456',
        environment: 'development',
        event: 'update',
        contentState: { progress: 0.75, label: 'Running tests' },
      }),
    });
    expect(laRes.status).toBe(200);
    expect(JSON.parse(laRes.body.toString('utf8'))).toMatchObject({
      ok: true,
      status: 200,
      shouldClearToken: false,
    });

    // 3. Invalid topic rejected with 403
    const badTopic = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/push/send',
      headers: {
        'content-type': 'application/json',
        'x-machine-id': 'mac-push1',
        authorization: `Bearer ${reg.machineSecret}`,
      },
      body: JSON.stringify({
        kind: 'alert',
        token: 'device-token-abcdef123456',
        environment: 'production',
        topic: 'com.unauthorized.bundle',
        alert: { title: 'Nope', body: 'Blocked' },
      }),
    });
    expect(badTopic.status).toBe(403);
    expect(JSON.parse(badTopic.body.toString('utf8'))).toMatchObject({
      ok: false,
      status: 403,
      reason: 'InvalidTopic',
      shouldClearToken: false,
    });

    // 4. Mock 410 Unregistered via in-tunnel push_send control frame sets shouldClearToken: true
    const tunnelPushRes = await daemon.sendTunnelPush({
      kind: 'alert',
      token: 'mock_410_dead_phone',
      environment: 'production',
      category: 'AX_CARD',
      alert: { title: 'Build finished', body: 'All green' },
    });
    expect(tunnelPushRes).toMatchObject({
      ok: false,
      status: 410,
      reason: 'Unregistered',
      shouldClearToken: true,
    });
  });

  it('detects dead NAT tunnels via heartbeat timeout and returns 503 machine_offline', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          heartbeatIntervalMs: 60,
          heartbeatTimeoutMs: 60,
          maxUploadBytes: 12 * 1024 * 1024,
          maxResponseBytes: 20 * 1024 * 1024,
          chunkSizeBytes: 64 * 1024,
          ipMaxRequestsPerMinute: 600,
          machineMaxRequestsPerMinute: 1200,
          pairingMaxRequestsPerWindow: 20,
          pairingWindowMs: 600_000,
          pairingLockoutThreshold: 10,
          pairingLockoutDurationMs: 900_000,
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-dead1' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-dead1',
      machineSecret: reg.machineSecret,
      respondToPing: false, // Simulate dead NAT tunnel that never sends pong
    });
    daemons.push(daemon);

    expect(relay.tunnelManager.isMachineOnline('mac-dead1')).toBe(true);

    // Wait for heartbeat + pong timeout to drop the dead tunnel
    await new Promise((r) => setTimeout(r, 220));
    expect(relay.tunnelManager.isMachineOnline('mac-dead1')).toBe(false);

    const res = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/ping',
      headers: { host: 'mac-dead1.relay.localhost' },
    });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      ok: false,
      error: 'machine_offline',
    });
  });

  it('ignores spoofed X-Forwarded-For / X-Forwarded-Proto by default (trustProxy=false)', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          ipMaxRequestsPerMinute: 2,
        },
        enableLogs: false,
      },
    });
    expect(relay.config.trustProxy).toBe(false);
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-spoof1' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-spoof1',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    // Request 1 & 2 try rotating spoofed X-Forwarded-For & X-Forwarded-Proto
    // Note: connecting the daemon tunnel consumed 1 IP request on upgrade; reset or use distinct limit.
    // Let's verify forwarded client IP & proto are NOT spoofed, and rotating XFF cannot bypass rate limit.
    const r1 = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/test',
      headers: {
        host: 'mac-spoof1.relay.localhost',
        'x-forwarded-for': '203.0.113.10',
        'x-forwarded-proto': 'https',
        'cf-connecting-ip': '203.0.113.11',
      },
    });
    expect(r1.status).toBe(200);
    const body1 = JSON.parse(r1.body.toString('utf8')) as { headers: Record<string, string> };
    expect(body1.headers['x-forwarded-for']).toBe('127.0.0.1');
    expect(body1.headers['x-forwarded-proto']).toBe('http');

    // 2nd HTTP request (3rd total from 127.0.0.1 including WS upgrade) must be rate-limited despite spoofed XFF
    const r2 = await httpRequest({
      port: addr.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/test',
      headers: {
        host: 'mac-spoof1.relay.localhost',
        'x-forwarded-for': '198.51.100.99',
      },
    });
    expect(r2.status).toBe(429);
  });

  it('trusts X-Forwarded-For only from matching trustedProxies CIDR and picks rightmost untrusted hop', async () => {
    // 1. Remote socket (127.0.0.1) NOT in trustedProxies -> XFF ignored
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        trustProxy: true,
        trustedProxies: ['10.0.0.0/8'],
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addrUntrusted = await relay.listen(0, '127.0.0.1');
    const regA = relay.registry.register({ machineId: 'mac-cidr1' });
    const daemonA = await startMockMacDaemon({
      relayPort: addrUntrusted.port,
      machineId: 'mac-cidr1',
      machineSecret: regA.machineSecret,
    });
    daemons.push(daemonA);

    const untrustedRes = await httpRequest({
      port: addrUntrusted.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/check',
      headers: {
        host: 'mac-cidr1.relay.localhost',
        'x-forwarded-for': '198.51.100.44',
        'x-forwarded-proto': 'https',
      },
    });
    expect(untrustedRes.status).toBe(200);
    const untrustedBody = JSON.parse(untrustedRes.body.toString('utf8')) as { headers: Record<string, string> };
    expect(untrustedBody.headers['x-forwarded-for']).toBe('127.0.0.1');
    expect(untrustedBody.headers['x-forwarded-proto']).toBe('http');

    await daemonA.close();
    daemons.pop();
    await relay.close();

    // 2. Remote socket (127.0.0.1) IS in trustedProxies -> rightmost untrusted hop extracted
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        trustProxy: true,
        trustedProxies: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12'],
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addrTrusted = await relay.listen(0, '127.0.0.1');
    const regB = relay.registry.register({ machineId: 'mac-cidr2' });
    const daemonB = await startMockMacDaemon({
      relayPort: addrTrusted.port,
      machineId: 'mac-cidr2',
      machineSecret: regB.machineSecret,
    });
    daemons.push(daemonB);

    const trustedRes = await httpRequest({
      port: addrTrusted.port,
      path: '/m/v1/app/dev/web/127.0.0.1/3000/check',
      headers: {
        host: 'mac-cidr2.relay.localhost',
        // Leftmost 6.6.6.6 is client-spoofed; 203.0.113.55 is real client; 10.2.3.4 is internal proxy hop
        'x-forwarded-for': '6.6.6.6, 203.0.113.55, 10.2.3.4',
        'x-forwarded-proto': 'https',
      },
    });
    expect(trustedRes.status).toBe(200);
    const trustedBody = JSON.parse(trustedRes.body.toString('utf8')) as { headers: Record<string, string> };
    expect(trustedBody.headers['x-forwarded-for']).toBe('203.0.113.55');
    expect(trustedBody.headers['x-forwarded-proto']).toBe('https');
  });

  it('rejects reserved machineIds (400), enforces registration token & rate limit (429), and warns in production without token', async () => {
    const prodLogs: RelayLogEvent[] = [];
    const prodWarnServer = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.axstudio.dev',
        allowOpenRegistration: true,
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
      },
      nodeEnv: 'production',
      log: (ev) => prodLogs.push(ev),
    });
    expect(
      prodLogs.some(
        (ev) => ev.level === 'warn' && ev.event === 'open_registration_enabled_without_token',
      ),
    ).toBe(true);
    await prodWarnServer.close();

    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        registrationToken: 'super-secret-reg-token-xyz',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          registrationMaxRequestsPerHour: 4,
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');

    // 1. Missing/wrong token -> 401
    const unauth = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ machineId: 'mac-tok01' }),
    });
    expect(unauth.status).toBe(401);

    // 2. Reserved machineId with valid Bearer token -> 400
    const reserved = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer super-secret-reg-token-xyz',
      },
      body: JSON.stringify({ machineId: 'admin' }),
    });
    expect(reserved.status).toBe(400);
    expect(JSON.parse(reserved.body.toString('utf8'))).toMatchObject({
      ok: false,
      error: 'Reserved machineId: admin',
    });

    // 3. Valid registration via Authorization: Bearer -> 201
    const okBearer = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer super-secret-reg-token-xyz',
      },
      body: JSON.stringify({ machineId: 'mac-reg01' }),
    });
    expect(okBearer.status).toBe(201);

    // 4. Valid registration via X-Registration-Token -> 201
    const okHeader = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: {
        'content-type': 'application/json',
        'x-registration-token': 'super-secret-reg-token-xyz',
      },
      body: JSON.stringify({ machineId: 'mac-reg02' }),
    });
    expect(okHeader.status).toBe(201);

    // 5. 5th request from same IP exceeds registrationMaxRequestsPerHour (4) -> 429
    const limited = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: {
        'content-type': 'application/json',
        'x-registration-token': 'super-secret-reg-token-xyz',
      },
      body: JSON.stringify({ machineId: 'mac-reg03' }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.parse(limited.body.toString('utf8'))).toMatchObject({
      ok: false,
      error: 'registration_rate_limited',
    });
  });

  it('preserves upstream HTTP 401/403 on rejected PTY WebSocket upgrades (with 502 fallback) and enforces WS upgrade rate limits', async () => {
    const attemptWsUpgrade = (
      url: string,
      headers?: Record<string, string>,
    ): Promise<{ status: number; statusMessage: string; retryAfter?: string; body: string }> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers });
        ws.once('open', () => {
          ws.close();
          reject(new Error('Expected upgrade to be rejected, but it opened'));
        });
        ws.once('unexpected-response', (_req, res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              statusMessage: res.statusMessage ?? '',
              retryAfter: typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : undefined,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });
        ws.once('error', () => {
          // Handled via unexpected-response
        });
      });

    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          wsUpgradeMaxRequestsPerMinute: 4, // 1 for daemon tunnel + 3 client attempts -> 4th client hits 429
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-pty401' });
    const daemon = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-pty401',
      machineSecret: reg.machineSecret,
    });
    daemons.push(daemon);

    // 1. Upstream daemon rejects PTY upgrade with 401 -> Relay returns HTTP/1.1 401 Unauthorized
    const res401 = await attemptWsUpgrade(
      `ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty?reject=401`,
      { host: 'mac-pty401.relay.localhost' },
    );
    expect(res401.status).toBe(401);
    expect(res401.statusMessage).toBe('Unauthorized');
    expect(JSON.parse(res401.body)).toEqual({ ok: false, error: 'unauthorized' });

    // 2. Upstream daemon rejects PTY upgrade with 403 -> Relay returns HTTP/1.1 403 Forbidden
    const res403 = await attemptWsUpgrade(
      `ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty?reject=403`,
      { host: 'mac-pty401.relay.localhost' },
    );
    expect(res403.status).toBe(403);
    expect(res403.statusMessage).toBe('Forbidden');
    expect(JSON.parse(res403.body)).toEqual({ ok: false, error: 'forbidden' });

    // 3. Legacy daemon omits httpStatus on ws_close -> Relay falls back gracefully to 502 Bad Gateway
    const res502 = await attemptWsUpgrade(
      `ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty?reject=legacy`,
      { host: 'mac-pty401.relay.localhost' },
    );
    expect(res502.status).toBe(502);
    expect(res502.statusMessage).toBe('Bad Gateway');

    // 4. 5th WS upgrade from same IP exceeds wsUpgradeMaxRequestsPerMinute (4) -> 429 on proxied PTY
    const pty429 = await attemptWsUpgrade(
      `ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty`,
      { host: 'mac-pty401.relay.localhost' },
    );
    expect(pty429.status).toBe(429);
    expect(Number(pty429.retryAfter)).toBeGreaterThan(0);
    expect(JSON.parse(pty429.body)).toMatchObject({
      ok: false,
      error: 'ws_upgrade_rate_limited',
    });

    // 5. /tunnel/connect is ALSO rate-limited per IP -> 429
    const tunnel429 = await attemptWsUpgrade(
      `ws://127.0.0.1:${addr.port}/tunnel/connect?machineId=mac-pty401`,
      { authorization: `Bearer ${reg.machineSecret}` },
    );
    expect(tunnel429.status).toBe(429);
    expect(Number(tunnel429.retryAfter)).toBeGreaterThan(0);
    expect(JSON.parse(tunnel429.body)).toMatchObject({
      ok: false,
      error: 'ws_upgrade_rate_limited',
    });
  });

  it('supports machine delete & secret rotation, /healthz vs /readyz vs /v1/metrics, and maxMachines capacity', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        registrationToken: 'admin-reg-token-123',
        metricsToken: 'metrics-secret-456',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          maxMachines: 1,
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');

    // /healthz minimal ok & /readyz ready
    const healthRes = await httpRequest({ port: addr.port, path: '/healthz' });
    expect(healthRes.status).toBe(200);
    expect(JSON.parse(healthRes.body.toString('utf8'))).toEqual({ ok: true, status: 'ok' });

    const readyRes = await httpRequest({ port: addr.port, path: '/readyz' });
    expect(readyRes.status).toBe(200);
    expect(JSON.parse(readyRes.body.toString('utf8'))).toMatchObject({ ok: true, status: 'ready' });

    // /v1/metrics requires valid token
    const badMetrics = await httpRequest({ port: addr.port, path: '/v1/metrics' });
    expect(badMetrics.status).toBe(401);

    const okMetrics = await httpRequest({
      port: addr.port,
      path: '/v1/metrics',
      headers: { authorization: 'Bearer metrics-secret-456' },
    });
    expect(okMetrics.status).toBe(200);
    expect(JSON.parse(okMetrics.body.toString('utf8'))).toMatchObject({
      ok: true,
      registeredMachines: 0,
      connectedMachines: 0,
      storageHealthy: true,
    });

    // Register 1st machine -> 201; 2nd exceeds maxMachines=1 -> 503
    const reg1 = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: { 'content-type': 'application/json', 'x-registration-token': 'admin-reg-token-123' },
      body: JSON.stringify({ machineId: 'mac-mgmt01' }),
    });
    expect(reg1.status).toBe(201);
    const m1 = JSON.parse(reg1.body.toString('utf8')) as { machineSecret: string };

    const reg2 = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/register',
      headers: { 'content-type': 'application/json', 'x-registration-token': 'admin-reg-token-123' },
      body: JSON.stringify({ machineId: 'mac-mgmt02' }),
    });
    expect(reg2.status).toBe(503);

    // Connect daemon then rotate secret -> default 24h grace window keeps tunnel online & both secrets valid
    const daemon1 = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-mgmt01',
      machineSecret: m1.machineSecret,
    });
    daemons.push(daemon1);
    expect(relay.tunnelManager.isMachineOnline('mac-mgmt01')).toBe(true);

    const rotRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/mac-mgmt01/rotate-secret',
      headers: { authorization: `Bearer ${m1.machineSecret}` },
    });
    expect(rotRes.status).toBe(200);
    const rotated = JSON.parse(rotRes.body.toString('utf8')) as {
      ok: boolean;
      machineSecret: string;
      previousSecretExpiresAt?: string;
    };
    expect(rotated.ok).toBe(true);
    expect(rotated.machineSecret).not.toBe(m1.machineSecret);
    expect(rotated.previousSecretExpiresAt).toBeTruthy();
    expect(relay.registry.verify('mac-mgmt01', m1.machineSecret)).toBe(true);
    expect(relay.registry.verify('mac-mgmt01', rotated.machineSecret)).toBe(true);
    expect(relay.tunnelManager.isMachineOnline('mac-mgmt01')).toBe(true);

    // Explicit graceWindowMs: 0 immediately revokes previous secret and disconnects tunnel
    const revokeRes = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/v1/machines/mac-mgmt01/rotate-secret',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.machineSecret}` },
      body: JSON.stringify({ graceWindowMs: 0 }),
    });
    expect(revokeRes.status).toBe(200);
    const revoked = JSON.parse(revokeRes.body.toString('utf8')) as { ok: boolean; machineSecret: string };
    expect(revoked.ok).toBe(true);
    expect(relay.registry.verify('mac-mgmt01', m1.machineSecret)).toBe(false);
    expect(relay.registry.verify('mac-mgmt01', rotated.machineSecret)).toBe(false);
    expect(relay.registry.verify('mac-mgmt01', revoked.machineSecret)).toBe(true);
    expect(relay.tunnelManager.isMachineOnline('mac-mgmt01')).toBe(false);

    // Delete machine with rotated secret
    const delUnauth = await httpRequest({
      port: addr.port,
      method: 'DELETE',
      path: '/v1/machines/mac-mgmt01',
      headers: { authorization: `Bearer ${m1.machineSecret}` },
    });
    expect(delUnauth.status).toBe(401);

    const delOk = await httpRequest({
      port: addr.port,
      method: 'DELETE',
      path: '/v1/machines/mac-mgmt01',
      headers: { authorization: `Bearer ${revoked.machineSecret}` },
    });
    expect(delOk.status).toBe(200);
    expect(relay.registry.size()).toBe(0);

    // markShuttingDown causes /readyz to return 503 while /healthz remains 200
    relay.markShuttingDown();
    const shuttingDownReady = await httpRequest({ port: addr.port, path: '/readyz' });
    expect(shuttingDownReady.status).toBe(503);
    const shuttingDownHealth = await httpRequest({ port: addr.port, path: '/healthz' });
    expect(shuttingDownHealth.status).toBe(200);
  });

  it('negotiates WS subprotocols via ws_opened.protocol, supports federation WS, enforces stream caps, idle timeout, and tunnel push rate limit', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          maxHttpStreamsPerMachine: 1,
          maxWsStreamsPerMachine: 1,
          httpStreamIdleTimeoutMs: 120,
          machineMaxRequestsPerMinute: 2,
        },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');

    const macA = relay.registry.register({ machineId: 'mac-wsfed1', accountId: 'acct-ws' });
    const macB = relay.registry.register({ machineId: 'mac-wsfed2', accountId: 'acct-ws' });
    const macEvil = relay.registry.register({ machineId: 'mac-wsevil', accountId: 'acct-other' });

    const daemonB = await startMockMacDaemon({
      relayPort: addr.port,
      machineId: 'mac-wsfed2',
      machineSecret: macB.machineSecret,
    });
    daemons.push(daemonB);

    // 1. Subprotocol negotiation + Federation WS upgrade (same account succeeds; client offers ['other', 'ax-pty-v2'] -> daemon picks 'ax-pty-v2')
    const fedWs = new WebSocket(
      `ws://127.0.0.1:${addr.port}/v1/federation/mac-wsfed2/m/v1/app/dev/pty`,
      ['other-proto', 'ax-pty-v2'],
      {
        headers: {
          'x-relay-machine-id': 'mac-wsfed1',
          'x-relay-machine-secret': macA.machineSecret,
        },
      },
    );
    await new Promise<void>((resolve, reject) => {
      fedWs.once('open', () => resolve());
      fedWs.once('error', reject);
    });
    expect(fedWs.protocol).toBe('ax-pty-v2');

    // 2. While 1st WS is open, 2nd WS hits maxWsStreamsPerMachine=1 -> 503
    const wsCapStatus = await new Promise<number>((resolve) => {
      const ws2 = new WebSocket(`ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty`, {
        headers: { host: 'mac-wsfed2.relay.localhost' },
      });
      ws2.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws2.once('error', () => {});
    });
    expect(wsCapStatus).toBe(503);

    // Close 1st WS so slot frees up
    await new Promise<void>((resolve) => {
      fedWs.once('close', () => resolve());
      fedWs.close(1000, 'done');
    });

    // 3. Cross-account Federation WS is rejected with 403
    const crossFedStatus = await new Promise<number>((resolve) => {
      const wsCross = new WebSocket(
        `ws://127.0.0.1:${addr.port}/v1/federation/mac-wsfed2/m/v1/app/dev/pty`,
        {
          headers: {
            'x-machine-id': 'mac-wsevil',
            authorization: `Bearer ${macEvil.machineSecret}`,
          },
        },
      );
      wsCross.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      wsCross.once('error', () => {});
    });
    expect(crossFedStatus).toBe(403);

    // 4. Non-SSE HTTP stream idle timeout cancels stalled stream after res_head
    const stallErr = await new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: '/m/v1/app/dev/stall',
          headers: { host: 'mac-wsfed2.relay.localhost' },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.on('close', () => resolve(true));
          res.on('error', () => resolve(true));
        },
      );
      req.on('error', () => resolve(true));
      req.end();
    });
    expect(stallErr).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(daemonB.cancelledStreams.some((c) => c.reason === 'stream_idle_timeout')).toBe(true);

    // 5. Tunnel push_send enforces per-machine push rate limit (machineMaxRequestsPerMinute = 2)
    const p1 = await daemonB.sendTunnelPush({
      kind: 'background',
      token: 'device-token-12345678',
      environment: 'production',
    });
    const p2 = await daemonB.sendTunnelPush({
      kind: 'background',
      token: 'device-token-12345678',
      environment: 'production',
    });
    const p3 = await daemonB.sendTunnelPush({
      kind: 'background',
      token: 'device-token-12345678',
      environment: 'production',
    });
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    expect(p3).toMatchObject({ ok: false, status: 429, reason: 'RateLimited' });
  });

  it('enforces monotonic x-latte-conn-epoch and rejects stale lower-epoch reconnects with close code 4409 (replaced)', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-epoch01' });

    const connectWithEpoch = (epoch: number) =>
      new Promise<{ ws: WebSocket; closed: Promise<{ code: number; reason: string }> }>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${addr.port}/tunnel/connect?machineId=${encodeURIComponent(reg.machineId)}`,
          {
            headers: {
              authorization: `Bearer ${reg.machineSecret}`,
              'x-latte-conn-epoch': String(epoch),
            },
          },
        );
        const closed = new Promise<{ code: number; reason: string }>((resClose) => {
          ws.once('close', (code, reasonBuf) => resClose({ code, reason: reasonBuf.toString('utf8') }));
        });
        ws.once('open', () => resolve({ ws, closed }));
        ws.once('error', reject);
      });

    // 1. Epoch 10 connects and becomes active
    const conn10 = await connectWithEpoch(10);
    expect(relay.tunnelManager.isMachineOnline('mac-epoch01')).toBe(true);
    expect(relay.tunnelManager.getConnectionEpoch('mac-epoch01')).toBe(10);

    // 2. Stale lower epoch 5 is rejected with close code 4409 ('replaced') without killing epoch 10
    const stale5 = await connectWithEpoch(5);
    const staleClose = await stale5.closed;
    expect(staleClose).toEqual({ code: 4409, reason: 'replaced' });
    expect(relay.tunnelManager.isMachineOnline('mac-epoch01')).toBe(true);
    expect(relay.tunnelManager.getConnectionEpoch('mac-epoch01')).toBe(10);
    expect(conn10.ws.readyState).toBe(WebSocket.OPEN);

    // 3. Higher epoch 11 replaces epoch 10 cleanly (epoch 10 receives 4409 'replaced')
    const conn11 = await connectWithEpoch(11);
    const replacedClose = await conn10.closed;
    expect(replacedClose).toEqual({ code: 4409, reason: 'replaced' });
    expect(relay.tunnelManager.isMachineOnline('mac-epoch01')).toBe(true);
    expect(relay.tunnelManager.getConnectionEpoch('mac-epoch01')).toBe(11);

    conn11.ws.close();
    await conn11.closed;
  });

  it('returns 503 on register/rotate/delete without mutating state or disconnecting tunnel when registry storage fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-srv-ro-'));
    const subDir = path.join(tmpDir, 'state');
    const statePath = path.join(subDir, 'machines.json');

    try {
      relay = createRelayPushServer({
        config: {
          relayBaseDomain: 'relay.localhost',
          statePath,
          apns: { bundleId: 'dev.axstudio.app', dryRun: true },
          enableLogs: false,
        },
      });
      const addr = await relay.listen(0, '127.0.0.1');

      const reg1 = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/machines/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: 'mac-disk01' }),
      });
      expect(reg1.status).toBe(201);
      const m1 = JSON.parse(reg1.body.toString('utf8')) as { machineSecret: string };

      const daemon = await startMockMacDaemon({
        relayPort: addr.port,
        machineId: 'mac-disk01',
        machineSecret: m1.machineSecret,
      });
      daemons.push(daemon);
      expect(relay.tunnelManager.isMachineOnline('mac-disk01')).toBe(true);

      // Make state directory read-only to force persistence failure
      fs.chmodSync(subDir, 0o500);

      // Register must fail with 503 and NOT add machine in memory
      const regFail = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/machines/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machineId: 'mac-disk02' }),
      });
      expect(regFail.status).toBe(503);
      expect(relay.registry.get('mac-disk02')).toBeUndefined();

      // Rotate with graceWindowMs=0 must fail with 503, keep old secret valid, and keep tunnel online
      const rotFail = await httpRequest({
        port: addr.port,
        method: 'POST',
        path: '/v1/machines/mac-disk01/rotate-secret',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m1.machineSecret}` },
        body: JSON.stringify({ graceWindowMs: 0 }),
      });
      expect(rotFail.status).toBe(503);
      expect(relay.registry.verify('mac-disk01', m1.machineSecret)).toBe(true);
      expect(relay.tunnelManager.isMachineOnline('mac-disk01')).toBe(true);

      // Delete must fail with 503, keep record, and keep tunnel online
      const delFail = await httpRequest({
        port: addr.port,
        method: 'DELETE',
        path: '/v1/machines/mac-disk01',
        headers: { authorization: `Bearer ${m1.machineSecret}` },
      });
      expect(delFail.status).toBe(503);
      expect(relay.registry.get('mac-disk01')).toBeDefined();
      expect(relay.tunnelManager.isMachineOnline('mac-disk01')).toBe(true);

      // /readyz reports 503 because storage is unhealthy
      const readyFail = await httpRequest({ port: addr.port, path: '/readyz' });
      expect(readyFail.status).toBe(503);
    } finally {
      try { fs.chmodSync(subDir, 0o700); } catch { /* ignore */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns HTTP 429 on APNs queue overflow and HTTP 503 when APNs service is closed', async () => {
    let releasePush!: () => void;
    const blocked = new Promise<void>((r) => { releasePush = r; });
    let pushStarted!: () => void;
    const onPushStarted = new Promise<void>((r) => { pushStarted = r; });

    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        limits: {
          apnsMaxQueuePerDevice: 1,
          apnsMaxTotalQueued: 1,
        },
        enableLogs: false,
      },
      apnsOptions: {
        mockHandler: async () => {
          pushStarted();
          await blocked;
          return { status: 200, apnsId: 'http-q-1' };
        },
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-pushq1' });

    const sendBody = JSON.stringify({
      kind: 'alert',
      token: 'http-queue-token-12345678',
      environment: 'production',
      alert: { title: 'Test', body: 'Queue bound' },
    });
    const headers = {
      'content-type': 'application/json',
      'x-machine-id': 'mac-pushq1',
      authorization: `Bearer ${reg.machineSecret}`,
    };

    try {
      const req1Promise = httpRequest({ port: addr.port, method: 'POST', path: '/v1/push/send', headers, body: sendBody });
      await onPushStarted;

      // 2nd concurrent push exceeds apnsMaxQueuePerDevice=1 -> HTTP 429 with Retry-After
      const overflowRes = await httpRequest({ port: addr.port, method: 'POST', path: '/v1/push/send', headers, body: sendBody });
      expect(overflowRes.status).toBe(429);
      expect(Number(overflowRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(overflowRes.body.toString('utf8'))).toMatchObject({
        ok: false,
        status: 429,
        reason: 'PushQueueFull',
      });

      releasePush();
      const res1 = await req1Promise;
      expect(res1.status).toBe(200);

      // Closing APNs causes subsequent HTTP push requests to receive HTTP 503 ServiceClosed
      relay.apns.close();
      const closedRes = await httpRequest({ port: addr.port, method: 'POST', path: '/v1/push/send', headers, body: sendBody });
      expect(closedRes.status).toBe(503);
      expect(JSON.parse(closedRes.body.toString('utf8'))).toMatchObject({
        ok: false,
        status: 503,
        reason: 'ServiceClosed',
      });
    } finally {
      releasePush();
    }
  });
});
