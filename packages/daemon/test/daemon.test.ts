import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { DevHub, LocalDevService } from '@ax-devstudio/core';
import {
  AppDeviceStore,
  buildPairUrl,
  createDaemonServer,
  DevAlertMonitor,
  DevOrgStore,
  LiveActivityMonitor,
  LocalTelemetryStore,
  RelayPushClient,
  RelayTunnelClient,
  runDoctor,
  type DaemonServer,
} from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTestDaemon(opts: {
  latteRouter?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
  publicUrl?: string;
} = {}): Promise<{
  daemon: DaemonServer;
  baseUrl: string;
  devices: AppDeviceStore;
  devOrg: DevOrgStore;
  telemetry: LocalTelemetryStore;
  hub: DevHub;
  axHome: string;
  userHome: string;
  localToken: string;
}> {
  const axHome = await makeTempDir('ax-daemon-home-');
  const userHome = await makeTempDir('ax-daemon-user-');
  await fs.mkdir(path.join(userHome, 'dev'), { recursive: true });

  const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
  const devOrg = new DevOrgStore(path.join(axHome, 'dev-studio', 'organize.json'));
  const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
  const local = new LocalDevService({ axHome, userHome, hostId: 'local' });
  const hub = new DevHub({ local, localLabel: 'Test Host' });
  const localToken = 'local-test-secret-token-12345';

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    hub,
    devices,
    devOrg,
    telemetry,
    localToken,
    publicUrl: opts.publicUrl,
    userHome,
    latteRouter: opts.latteRouter,
  });
  const addr = await daemon.listen(0, '127.0.0.1');
  cleanups.push(async () => {
    await daemon.close();
    telemetry.close();
  });

  return {
    daemon,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    devices,
    devOrg,
    telemetry,
    hub,
    axHome,
    userHome,
    localToken,
  };
}

describe('@ax-devstudio/daemon', () => {
  it('handles pairing exchange, 5-attempt limit, Bearer auth, token rotation, and unpair', async () => {
    const { baseUrl, devices } = await startTestDaemon({ publicUrl: 'https://mac.relay.example.com' });

    const health = await fetch(`${baseUrl}/m/health`).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(health.ok).toBe(true);
    expect(health.server).toBe('ax-devstudio');

    // Unauthenticated request fails with 401
    const unauth = await fetch(`${baseUrl}/m/v1/app/status`);
    expect(unauth.status).toBe(401);

    // Create pairing nonce & 6-digit code
    const pairing = await devices.createPairing({ name: 'Test iPhone', platform: 'ios' });
    expect(pairing.code).toMatch(/^\d{6}$/);
    const pairLink = buildPairUrl('https://mac.relay.example.com', pairing.nonce, pairing.code);
    expect(pairLink).toContain('axstudio://pair?');
    expect(pairLink).toContain(`n=${pairing.nonce}`);

    // Wrong code decrements attemptsLeft
    const wrong = await fetch(`${baseUrl}/m/p/${pairing.nonce}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '000000' === pairing.code ? '999999' : '000000' }),
    });
    expect(wrong.status).toBe(403);
    const wrongBody = (await wrong.json()) as { attemptsLeft: number };
    expect(wrongBody.attemptsLeft).toBe(4);

    // Correct code exchanges for device token
    const okRes = await fetch(`${baseUrl}/m/p/${pairing.nonce}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code }),
    });
    expect(okRes.status).toBe(200);
    const paired = (await okRes.json()) as { ok: boolean; deviceId: string; deviceName: string; baseUrl: string; token: string };
    expect(paired.ok).toBe(true);
    expect(paired.deviceName).toBe('Test iPhone');
    expect(paired.baseUrl).toBe('https://mac.relay.example.com');
    expect(paired.token.length).toBeGreaterThan(20);

    // Reusing single-use nonce fails with 410
    const replay = await fetch(`${baseUrl}/m/p/${pairing.nonce}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code }),
    });
    expect(replay.status).toBe(410);

    // Authenticated status, capabilities, me, views/devices
    const authHeaders = { Authorization: `Bearer ${paired.token}`, 'X-App-Platform': 'ios', 'X-App-Version': '1.0(1)' };
    const status = await fetch(`${baseUrl}/m/v1/app/status`, { headers: authHeaders }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(status.ok).toBe(true);
    expect(status.local).toBe(false);

    const caps = await fetch(`${baseUrl}/m/v1/app/capabilities`, { headers: authHeaders }).then((r) => r.json() as Promise<{ features: string[] }>);
    expect(caps.features).toContain('devstudio');
    expect(caps.features).toContain('pty');

    const me = await fetch(`${baseUrl}/m/v1/app/me`, { headers: authHeaders }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(me.deviceId).toBe(paired.deviceId);

    const devList = await fetch(`${baseUrl}/m/v1/app/views/devices`, { headers: authHeaders }).then((r) => r.json() as Promise<{ devices: Array<{ id: string; current: boolean }> }>);
    expect(devList.devices.some((d) => d.id === paired.deviceId && d.current)).toBe(true);

    // Token rotation: both old (7-day grace) and new tokens work
    const rotated = await fetch(`${baseUrl}/m/v1/app/rotate`, { method: 'POST', headers: authHeaders }).then((r) => r.json() as Promise<{ ok: boolean; token: string }>);
    expect(rotated.ok).toBe(true);
    expect(rotated.token).not.toBe(paired.token);
    expect((await fetch(`${baseUrl}/m/v1/app/me`, { headers: authHeaders })).status).toBe(200);
    expect((await fetch(`${baseUrl}/m/v1/app/me`, { headers: { Authorization: `Bearer ${rotated.token}` } })).status).toBe(200);

    // Unpair revokes device immediately
    const unpair = await fetch(`${baseUrl}/m/v1/app/unpair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotated.token}` },
    });
    expect(unpair.status).toBe(200);
    expect((await fetch(`${baseUrl}/m/v1/app/me`, { headers: { Authorization: `Bearer ${rotated.token}` } })).status).toBe(401);
  });

  it('serves DevStudio, DevOrg, Usage, Models, and optional Latte router endpoints', async () => {
    const { baseUrl, localToken } = await startTestDaemon({
      latteRouter: async (req, res) => {
        if (req.url?.startsWith('/m/v1/app/latte/ask')) {
          const body = JSON.stringify({ ok: true, id: 'ask_test123', state: 'done', answer: 'Hello from Latte' });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return true;
        }
        return false;
      },
    });
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    const studio = await fetch(`${baseUrl}/m/v1/app/views/devstudio`, { headers }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(studio.ok).toBe(true);
    expect(Array.isArray(studio.sessions)).toBe(true);

    // DevOrg createFolder + read
    const orgSet = await fetch(`${baseUrl}/m/v1/app/views/devorg/set`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ op: 'createFolder', name: 'Frontend' }),
    }).then((r) => r.json() as Promise<{ ok: boolean; folderId: string; folders: Array<{ id: string; name: string }> }>);
    expect(orgSet.ok).toBe(true);
    expect(orgSet.folders[0]?.name).toBe('Frontend');

    const usage = await fetch(`${baseUrl}/m/v1/app/views/usage?period=7d`, { headers }).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(usage.ok).toBe(true);
    expect(usage.period).toBe('7d');

    const models = await fetch(`${baseUrl}/m/v1/app/views/models`, { headers }).then((r) => r.json() as Promise<{ ok: boolean; models: unknown[] }>);
    expect(models.ok).toBe(true);
    expect(models.models.length).toBeGreaterThan(0);

    // Mounted Latte router hook
    const latte = await fetch(`${baseUrl}/m/v1/app/latte/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'status?' }),
    }).then((r) => r.json() as Promise<{ ok: boolean; answer: string }>);
    expect(latte.ok).toBe(true);
    expect(latte.answer).toBe('Hello from Latte');
  });

  it('tracks hasActiveStream during SSE /dev/stream and suppresses duplicate pushes', async () => {
    const { daemon, baseUrl, devices, hub } = await startTestDaemon();
    const pairing = await devices.createPairing({ name: 'Stream Phone', platform: 'ios' });
    const exchanged = await devices.exchange(pairing.nonce, pairing.code);
    if (exchanged.status !== 'ok') throw new Error('pair failed');
    const deviceId = exchanged.device.id;
    const token = exchanged.token;

    await devices.registerPush(deviceId, {
      token: 'a'.repeat(64),
      environment: 'development',
      topic: 'dev.axstudio.app',
    });

    const sentAlerts: unknown[] = [];
    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.com',
      machineId: 'local',
      machineSecret: 'secret',
      devices,
      fetchImpl: (async (_url, init) => {
        sentAlerts.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true, status: 200, shouldClearToken: false }), { status: 200 });
      }) as typeof fetch,
    });
    const alerts = new DevAlertMonitor({
      hub,
      devices,
      push,
      hasActiveStream: (id) => daemon.hasActiveStream(id),
    });

    // Open SSE stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/m/v1/app/dev/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const firstText = Buffer.from(firstChunk.value!).toString('utf8');
    expect(firstText).toContain(': open\n\n');
    expect(daemon.hasActiveStream(deviceId)).toBe(true);

    // While SSE is active, DEV_PERM alert is suppressed for this foreground device
    await alerts.onSummary({
      id: 's1',
      host: 'local',
      title: 'Feature work',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'p1', kind: 'permission', title: 'Run tests', count: 1 },
    } as never);
    expect(sentAlerts.length).toBe(0);

    // Disconnect SSE -> hasActiveStream becomes false -> new DEV_ASK alert pushes!
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect(daemon.hasActiveStream(deviceId)).toBe(false);

    await alerts.onSummary({
      id: 's1',
      host: 'local',
      title: 'Feature work',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'ask1', kind: 'owner_ask', title: 'Choose DB schema?', count: 1 },
    } as never);
    expect(sentAlerts.length).toBe(1);
    expect((sentAlerts[0] as { category: string }).category).toBe('DEV_ASK');

    // Live Activity monitor emits update with Apple epoch
    const laMonitor = new LiveActivityMonitor({ hub, devices, push });
    const regOk = await laMonitor.register(deviceId, {
      sessionId: 's1',
      token: 'b'.repeat(64),
      title: 'Feature work',
      vendor: 'claude',
      startedAt: 1_700_000_000,
    });
    expect(regOk).toBe(true);
    await laMonitor.onSummary({
      id: 's1',
      host: 'local',
      title: 'Feature work',
      model: 'claude:opus',
      status: 'idle',
      lastLine: 'Done!',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    expect(sentAlerts.length).toBe(2);
    expect((sentAlerts[1] as { kind: string; event: string }).kind).toBe('liveactivity');
    expect((sentAlerts[1] as { event: string }).event).toBe('end');
  });

  it('issues prefix-scoped ax_web HttpOnly SameSite=Lax Secure cookie on dev/web proxy', async () => {
    // Spin up a tiny mock dev server on an allowed preview port (3000..9999)
    const mockApp = http.createServer((req, res) => {
      const body = `hello:${req.url}`;
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
    await new Promise<void>((resolve) => mockApp.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockApp.close(() => resolve())));

    // Bind a port in 3000..9999 if random port fell outside
    let previewServer = mockApp;
    let previewPort = (mockApp.address() as { port: number }).port;
    if (previewPort < 3000 || previewPort > 9999) {
      await new Promise<void>((resolve) => mockApp.close(() => resolve()));
      previewPort = 3987 + Math.floor(Math.random() * 5000);
      previewServer = http.createServer((req, res) => {
        const body = `hello:${req.url}`;
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      });
      await new Promise<void>((resolve) => previewServer.listen(previewPort, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => previewServer.close(() => resolve())));
    }

    const { baseUrl, localToken } = await startTestDaemon();

    // First navigation with Bearer + X-Forwarded-Proto: https -> receives Secure ax_web cookie
    const res1 = await fetch(`${baseUrl}/m/v1/app/dev/web/local/${previewPort}/index.html`, {
      headers: {
        Authorization: `Bearer ${localToken}`,
        'X-Forwarded-Proto': 'https',
      },
    });
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('hello:/index.html');
    const setCookie = res1.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('ax_web=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');

    // Subsequent subresource request authenticated by ax_web cookie (no Bearer header!)
    const cookiePair = setCookie.split(';')[0]!;
    const res2 = await fetch(`${baseUrl}/m/v1/app/dev/web/local/${previewPort}/app.js`, {
      headers: { Cookie: cookiePair },
    });
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe('hello:/app.js');
  });

  it('bridges interactive PTY shell over WebSocket /m/v1/app/dev/pty', async () => {
    const { baseUrl, localToken, userHome } = await startTestDaemon();
    const wsUrl = baseUrl.replace(/^http:/, 'ws:') + `/m/v1/app/dev/pty?cwd=${encodeURIComponent(userHome)}`;

    // Unauthenticated upgrade is rejected with 401
    await expect(
      new Promise<void>((resolve, reject) => {
        const bad = new WebSocket(wsUrl);
        bad.once('open', () => {
          bad.close();
          reject(new Error('should not open'));
        });
        bad.once('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        bad.once('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    // Authenticated PTY runs command and streams output
    const output = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${localToken}` } });
      let buf = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`PTY timeout, got: ${buf}`));
      }, 6000);

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
        ws.send('echo AX_PTY_OK_12345\n');
      });
      ws.on('message', (data) => {
        buf += Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        if (buf.includes('AX_PTY_OK_12345')) {
          clearTimeout(timer);
          ws.close();
          resolve(buf);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(output).toContain('AX_PTY_OK_12345');
  });

  it('forwards HTTP requests and push RPCs through RelayTunnelClient', async () => {
    const { daemon, localToken } = await startTestDaemon();

    // Stand up a mock Cloud Relay WebSocket server matching @ax-devstudio/relay-push protocol
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const relayPort = (wss.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));

    let receivedAuth = '';
    const connected = new Promise<WebSocket>((resolve) => {
      wss.on('connection', (ws, req) => {
        receivedAuth = String(req.headers.authorization ?? '');
        resolve(ws);
      });
    });

    const client = new RelayTunnelClient({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      machineId: 'test-mac',
      machineSecret: 'machine-secret-xyz',
      localPort: daemon.port,
    });
    client.start();
    cleanups.push(() => client.stop());

    const serverWs = await connected;
    expect(receivedAuth).toBe('Bearer machine-secret-xyz');

    // Relay sends req_open + req_end for GET /m/v1/app/status -> expects res_head + res_chunk + res_end
    const tunnelResponse = new Promise<{ status: number; body: string }>((resolve) => {
      let status = 0;
      const chunks: Buffer[] = [];
      serverWs.on('message', (raw, isBinary) => {
        if (isBinary) {
          const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          const idLen = b.readUInt16BE(2);
          chunks.push(b.subarray(4 + idLen));
          return;
        }
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === 'res_head') status = Number(msg.status);
        if (msg.type === 'res_end') {
          resolve({ status, body: Buffer.concat(chunks).toString('utf8') });
        }
        if (msg.type === 'push_send') {
          serverWs.send(
            JSON.stringify({
              type: 'push_result',
              requestId: msg.requestId,
              result: { ok: true, status: 200, shouldClearToken: false, dryRun: true },
            }),
          );
        }
      });
    });

    serverWs.send(
      JSON.stringify({
        type: 'req_open',
        streamId: 's_1',
        method: 'GET',
        path: '/m/v1/app/status',
        headers: { authorization: `Bearer ${localToken}` },
      }),
    );
    serverWs.send(JSON.stringify({ type: 'req_end', streamId: 's_1' }));

    const forwarded = await tunnelResponse;
    expect(forwarded.status).toBe(200);
    expect(JSON.parse(forwarded.body).ok).toBe(true);

    // Push RPC over active tunnel
    const pushRes = await client.sendPushOverTunnel({ kind: 'alert', token: 'a'.repeat(32) });
    expect(pushRes.ok).toBe(true);
    expect(pushRes.dryRun).toBe(true);
  });

  it('runs CLI doctor detection cleanly and returns structured JSON', async () => {
    const dir = await makeTempDir('ax-doctor-');
    const report = await runDoctor({
      axHome: dir,
      userHome: dir,
      scanSessions: false,
      exec: async (bin) => ({
        code: bin.endsWith('git') ? 0 : 127,
        stdout: bin.endsWith('git') ? 'git version 2.45.0\n' : '',
        stderr: '',
        timedOut: false,
      }),
    });
    expect(report.ok).toBe(true);
    expect(report.tools.map((t) => t.name)).toEqual(['claude', 'codex', 'agy', 'opencode', 'gemini', 'gh', 'git']);
    expect(report.tools.find((t) => t.name === 'git')?.installed).toBe(true);
    expect(report.studioHome).toBe(dir);
  });
});
