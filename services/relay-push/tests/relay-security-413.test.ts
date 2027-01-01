import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { decodeTunnelFrame, encodeTunnelFrame, type DecodedTunnelFrame, type HeaderMap } from '../src/protocol.js';
import { createRelayPushServer, type RelayPushServer } from '../src/server.js';

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendHttp(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let resolved = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolved = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', (err) => {
      if (!resolved) reject(err);
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

interface EchoDaemon {
  wsHeadersSeen: http.IncomingHttpHeaders[];
  close: () => Promise<void>;
}

async function startEchoDaemon(relayPort: number, machineId: string, machineSecret: string): Promise<EchoDaemon> {
  const wsHeadersSeen: http.IncomingHttpHeaders[] = [];
  const localWss = new WebSocketServer({ noServer: true });
  const localServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  localServer.on('upgrade', (req, socket, head) => {
    wsHeadersSeen.push({ ...req.headers });
    localWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (d) => ws.send(d));
    });
  });

  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const localPort = (localServer.address() as { port: number }).port;

  const tunnelWs = new WebSocket(
    `ws://127.0.0.1:${relayPort}/tunnel/connect?machineId=${encodeURIComponent(machineId)}&encoding=binary`,
    { headers: { authorization: `Bearer ${machineSecret}` } },
  );
  await new Promise<void>((resolve, reject) => {
    tunnelWs.once('open', () => resolve());
    tunnelWs.once('error', reject);
  });

  const sendFrame = (frame: DecodedTunnelFrame) => {
    if (tunnelWs.readyState !== WebSocket.OPEN) return;
    const { payload, binary } = encodeTunnelFrame(frame, true);
    tunnelWs.send(payload, { binary });
  };

  const activeReqs = new Map<string, http.ClientRequest>();
  const activeWs = new Map<string, WebSocket>();

  tunnelWs.on('message', (data, isBinary) => {
    const frame = decodeTunnelFrame(rawDataToBuffer(data), isBinary);
    if (!frame) return;
    if (frame.type === 'ping') {
      sendFrame({ type: 'pong', ts: frame.ts });
      return;
    }
    if (frame.type === 'req_open') {
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(frame.headers)) {
        if (k.toLowerCase() !== 'host') headers[k] = v;
      }
      const upstream = http.request(
        { host: '127.0.0.1', port: localPort, method: frame.method, path: frame.path, headers },
        (res) => {
          const outHeaders: HeaderMap = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) outHeaders[k] = v;
          }
          sendFrame({ type: 'res_head', streamId: frame.streamId, status: res.statusCode ?? 200, headers: outHeaders });
          res.on('data', (c: Buffer) => sendFrame({ type: 'res_chunk', streamId: frame.streamId, data: c }));
          res.on('end', () => {
            activeReqs.delete(frame.streamId);
            sendFrame({ type: 'res_end', streamId: frame.streamId });
          });
        },
      );
      activeReqs.set(frame.streamId, upstream);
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
    if (frame.type === 'ws_open') {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(frame.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'upgrade' || lower === 'connection' || lower.startsWith('sec-websocket-')) continue;
        headers[k] = Array.isArray(v) ? v.join(', ') : v;
      }
      const localWs = new WebSocket(`ws://127.0.0.1:${localPort}${frame.path}`, { headers });
      activeWs.set(frame.streamId, localWs);
      localWs.once('open', () => sendFrame({ type: 'ws_opened', streamId: frame.streamId }));
      localWs.on('close', (code, reason) => {
        activeWs.delete(frame.streamId);
        sendFrame({ type: 'ws_close', streamId: frame.streamId, code, reason: reason.toString('utf8') });
      });
      return;
    }
    if (frame.type === 'ws_close') {
      const ws = activeWs.get(frame.streamId);
      activeWs.delete(frame.streamId);
      ws?.close();
    }
  });

  return {
    wsHeadersSeen,
    async close() {
      for (const ws of activeWs.values()) ws.terminate();
      tunnelWs.terminate();
      localWss.close();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    },
  };
}

describe('Relay P1 security & 413 reliability', () => {
  let relay: RelayPushServer | undefined;
  const daemons: EchoDaemon[] = [];

  afterEach(async () => {
    while (daemons.length) await daemons.pop()!.close();
    if (relay) {
      await relay.close();
      relay = undefined;
    }
  });

  it('strips client-supplied cf-connecting-ip and x-real-ip on HTTP and WS proxy while injecting verified x-forwarded-for', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        trustProxy: false,
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const reg = relay.registry.register({ machineId: 'mac-hdr1' });
    const daemon = await startEchoDaemon(addr.port, 'mac-hdr1', reg.machineSecret);
    daemons.push(daemon);

    const httpRes = await sendHttp({
      port: addr.port,
      path: '/dev/v1/echo',
      headers: {
        host: 'mac-hdr1.relay.localhost',
        'cf-connecting-ip': '203.0.113.55',
        'x-real-ip': '198.51.100.44',
        'x-forwarded-for': '192.0.2.99',
      },
    });
    expect(httpRes.status).toBe(200);
    const echoed = JSON.parse(httpRes.body) as { headers: Record<string, string | undefined> };
    expect(echoed.headers['cf-connecting-ip']).toBeUndefined();
    expect(echoed.headers['x-real-ip']).toBeUndefined();
    expect(echoed.headers['x-forwarded-for']).toBe('127.0.0.1');

    // Also verify WebSocket upgrade path strips spoofed headers
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty`, {
      headers: {
        host: 'mac-hdr1.relay.localhost',
        'cf-connecting-ip': '203.0.113.66',
        'x-real-ip': '198.51.100.77',
        'x-forwarded-for': '192.0.2.88',
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.close();

    expect(daemon.wsHeadersSeen).toHaveLength(1);
    expect(daemon.wsHeadersSeen[0]?.['cf-connecting-ip']).toBeUndefined();
    expect(daemon.wsHeadersSeen[0]?.['x-real-ip']).toBeUndefined();
    expect(daemon.wsHeadersSeen[0]?.['x-forwarded-for']).toBe('127.0.0.1');
  });

  it('deletes source machine Authorization secret in federation when x-relay-machine-secret is omitted (HTTP and WS)', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');
    const src = relay.registry.register({ machineId: 'mac-src1', accountId: 'acct-shared' });
    const dst = relay.registry.register({ machineId: 'mac-dst2', accountId: 'acct-shared' });
    const daemon = await startEchoDaemon(addr.port, 'mac-dst2', dst.machineSecret);
    daemons.push(daemon);

    // 1. HTTP federation using Authorization: Bearer <srcSecret> (without x-relay-machine-secret)
    const httpRes = await sendHttp({
      port: addr.port,
      path: '/v1/federation/mac-dst2/dev/v1/sessions',
      headers: {
        'x-machine-id': 'mac-src1',
        authorization: `Bearer ${src.machineSecret}`,
      },
    });
    expect(httpRes.status).toBe(200);
    const echoed = JSON.parse(httpRes.body) as { headers: Record<string, string | undefined> };
    expect(echoed.headers['authorization']).toBeUndefined();
    expect(echoed.headers['x-relay-machine-secret']).toBeUndefined();

    // 2. WS federation using Authorization: Bearer <srcSecret> (without x-relay-machine-secret)
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/v1/federation/mac-dst2/m/v1/app/dev/pty`, {
      headers: {
        'x-machine-id': 'mac-src1',
        authorization: `Bearer ${src.machineSecret}`,
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.close();

    expect(daemon.wsHeadersSeen).toHaveLength(1);
    expect(daemon.wsHeadersSeen[0]?.['authorization']).toBeUndefined();

    // 3. Control: explicit x-relay-machine-secret preserves distinct target Authorization header
    const explicitRes = await sendHttp({
      port: addr.port,
      path: '/v1/federation/mac-dst2/dev/v1/sessions',
      headers: {
        'x-relay-machine-id': 'mac-src1',
        'x-relay-machine-secret': src.machineSecret,
        authorization: 'Bearer target-only-token',
      },
    });
    expect(explicitRes.status).toBe(200);
    const explicitEchoed = JSON.parse(explicitRes.body) as { headers: Record<string, string | undefined> };
    expect(explicitEchoed.headers['authorization']).toBe('Bearer target-only-token');
    expect(explicitEchoed.headers['x-relay-machine-secret']).toBeUndefined();

    // 4. Explicit x-relay-machine-secret + duplicate source secret in Authorization still strips Authorization
    const dupSecretRes = await sendHttp({
      port: addr.port,
      path: '/v1/federation/mac-dst2/dev/v1/sessions',
      headers: {
        'x-relay-machine-id': 'mac-src1',
        'x-relay-machine-secret': src.machineSecret,
        authorization: `Bearer ${src.machineSecret}`,
      },
    });
    expect(dupSecretRes.status).toBe(200);
    const dupSecretEchoed = JSON.parse(dupSecretRes.body) as { headers: Record<string, string | undefined> };
    expect(dupSecretEchoed.headers['authorization']).toBeUndefined();
    expect(dupSecretEchoed.headers['x-relay-machine-secret']).toBeUndefined();
  });

  it('returns 100% HTTP 413 JSON for repeated multi-MB Content-Length and chunked bodies without TCP RST', async () => {
    relay = createRelayPushServer({
      config: {
        relayBaseDomain: 'relay.localhost',
        allowOpenRegistration: true,
        limits: {
          registrationMaxRequestsPerHour: 100,
          ipMaxRequestsPerMinute: 1000,
          machineMaxRequestsPerMinute: 1000,
        },
        apns: { bundleId: 'dev.axstudio.app', dryRun: true },
        enableLogs: false,
      },
    });
    const addr = await relay.listen(0, '127.0.0.1');

    const makeChunkedStream = (chunkSize: number, chunkCount: number) => {
      let sent = 0;
      const chunk = new Uint8Array(chunkSize).fill(0x61);
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === 0) controller.enqueue(new TextEncoder().encode('{"pad":"'));
          if (sent < chunkCount) {
            sent++;
            controller.enqueue(chunk);
          } else {
            controller.enqueue(new TextEncoder().encode('"}'));
            controller.close();
          }
        },
      });
    };

    // 1. Repeated 3 MB Content-Length (> 16KB limit on /v1/machines/register)
    const threeMbJson = JSON.stringify({ label: 'x'.repeat(3 * 1024 * 1024) });
    for (let i = 0; i < 5; i++) {
      const clRes = await fetch(`http://127.0.0.1:${addr.port}/v1/machines/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: threeMbJson,
      });
      expect(clRes.status).toBe(413);
      expect(await clRes.json()).toEqual({ ok: false, error: 'payload_too_large' });
    }

    // 2. Repeated 3 MB Transfer-Encoding: chunked (> 16KB limit on /v1/machines/register)
    for (let i = 0; i < 5; i++) {
      const chunkedRes = await fetch(`http://127.0.0.1:${addr.port}/v1/machines/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: makeChunkedStream(64 * 1024, 48), // 3 MB
        // @ts-expect-error Node fetch supports half-duplex streaming request bodies
        duplex: 'half',
      });
      expect(chunkedRes.status).toBe(413);
      expect(await chunkedRes.json()).toEqual({ ok: false, error: 'payload_too_large' });
    }

    // 3. Repeated 3 MB chunked on /v1/push/send (> 64KB limit)
    const reg = relay.registry.register({ machineId: 'mac-push413' });
    for (let i = 0; i < 5; i++) {
      const pushChunked = await fetch(`http://127.0.0.1:${addr.port}/v1/push/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.machineSecret}`,
          'x-machine-id': 'mac-push413',
        },
        body: makeChunkedStream(64 * 1024, 48), // 3 MB
        // @ts-expect-error Node fetch supports half-duplex streaming request bodies
        duplex: 'half',
      });
      expect(pushChunked.status).toBe(413);
      expect(await pushChunked.json()).toEqual({ ok: false, error: 'payload_too_large' });
    }

    // 4. Repeated 13 MB tunnel upload (> default 10MB/12MB upload limit) via /r/<machineId>
    const daemon = await startEchoDaemon(addr.port, 'mac-push413', reg.machineSecret);
    daemons.push(daemon);
    const thirteenMb = new Uint8Array(13 * 1024 * 1024).fill(0x41);
    for (let i = 0; i < 3; i++) {
      const tunnelCl = await fetch(`http://127.0.0.1:${addr.port}/r/mac-push413/dev/v1/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: thirteenMb,
      });
      expect(tunnelCl.status).toBe(413);
      const body = (await tunnelCl.json()) as { ok: boolean; error: string };
      expect(body).toMatchObject({ ok: false, error: 'payload_too_large' });
    }

    // 5. Connection: close client (http.request({ agent: false })) sending 3 MB & 13 MB
    const sendAgentFalse = (reqPath: string, payload: Buffer, contentType: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: addr.port,
            method: 'POST',
            path: reqPath,
            agent: false,
            headers: { 'content-type': contentType, 'content-length': String(payload.length) },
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

    const threeMbBuf = Buffer.from(threeMbJson, 'utf8');
    const thirteenMbBuf = Buffer.from(thirteenMb);
    for (let i = 0; i < 5; i++) {
      const regRes = await sendAgentFalse('/v1/machines/register', threeMbBuf, 'application/json');
      expect(regRes.status).toBe(413);
      expect(JSON.parse(regRes.body)).toEqual({ ok: false, error: 'payload_too_large' });
    }
    for (let i = 0; i < 5; i++) {
      const tunRes = await sendAgentFalse('/r/mac-push413/dev/v1/upload', thirteenMbBuf, 'application/octet-stream');
      expect(tunRes.status).toBe(413);
      expect(JSON.parse(tunRes.body)).toMatchObject({ ok: false, error: 'payload_too_large' });
    }
  });
});
