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
  createHubLatteBridge,
  DevAlertMonitor,
  DevOrgStore,
  generateDefaultMachineId,
  LiveActivityMonitor,
  loadRelayCredentials,
  LocalTelemetryStore,
  parseWorkspaceRoots,
  registerMachine,
  RelayPushClient,
  RelayTunnelClient,
  runDoctor,
  safeReadRepoFile,
  saveRelayCredentials,
  type DaemonServer,
  type DaemonServerOptions,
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
  extraRoots?: string[];
  getLastSeq?: () => number;
  getRelayStatus?: () => { relayUrl?: string; publicUrl?: string; connected: boolean; machineId?: string };
  detectTailscale?: DaemonServerOptions['detectTailscale'];
  invoke?: ConstructorParameters<typeof LocalDevService>[0]['invoke'];
  simulatorOps?: DaemonServerOptions['simulatorOps'];
  browserQaOps?: DaemonServerOptions['browserQaOps'];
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
  const local = new LocalDevService({
    axHome,
    userHome,
    hostId: 'local',
    ...(opts.invoke ? { invoke: opts.invoke, persistCache: false } : {}),
  });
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
    extraRoots: opts.extraRoots,
    latteRouter: opts.latteRouter,
    getLastSeq: opts.getLastSeq,
    getRelayStatus: opts.getRelayStatus,
    detectTailscale: opts.detectTailscale,
    simulatorOps: opts.simulatorOps,
    browserQaOps: opts.browserQaOps,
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

    const devList = await fetch(`${baseUrl}/m/v1/app/views/devices`, { headers: authHeaders }).then((r) => r.json() as Promise<{ ok: boolean; data: { devices: Array<{ id: string; current: boolean }> } }>);
    expect(devList.ok).toBe(true);
    expect(devList.data.devices.some((d) => d.id === paired.deviceId && d.current)).toBe(true);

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

    const studio = await fetch(`${baseUrl}/m/v1/app/views/devstudio`, { headers }).then((r) => r.json() as Promise<{ ok: boolean; data: { sessions: unknown[]; hosts: Record<string, unknown>[] } }>);
    expect(studio.data.hosts[0]).toMatchObject({ loadAvg1m: expect.any(Number), cpuCount: expect.any(Number), totalMemMb: expect.any(Number), freeMemMb: expect.any(Number) });
    expect(studio.ok).toBe(true);
    expect(Array.isArray(studio.data.sessions)).toBe(true);

    // DevOrg createFolder + read (both wrapped in { ok: true, data })
    const orgSet = await fetch(`${baseUrl}/m/v1/app/views/devorg/set`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ op: 'createFolder', name: 'Frontend' }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { folderId: string; folders: Array<{ id: string; name: string }> } }>);
    expect(orgSet.ok).toBe(true);
    expect(orgSet.data.folders[0]?.name).toBe('Frontend');

    const usage = await fetch(`${baseUrl}/m/v1/app/views/usage?period=7d`, { headers }).then((r) => r.json() as Promise<{ ok: boolean; data: { period: string } }>);
    expect(usage.ok).toBe(true);
    expect(usage.data.period).toBe('7d');

    const models = await fetch(`${baseUrl}/m/v1/app/views/models`, { headers }).then((r) => r.json() as Promise<{ ok: boolean; data: { models: unknown[] } }>);
    expect(models.ok).toBe(true);
    expect(models.data.models.length).toBeGreaterThan(0);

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

  it('preserves pairing baseUrl from pairing/create through exchange', async () => {
    const { baseUrl, localToken } = await startTestDaemon({ publicUrl: 'https://default.relay.example.com' });
    const created = (await fetch(`${baseUrl}/m/v1/app/pairing/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'LAN iPhone', platform: 'ios', baseUrl: 'http://192.168.1.50:47620/' }),
    }).then((r) => r.json())) as { ok: boolean; nonce: string; code: string; baseUrl: string };
    expect(created.ok).toBe(true);
    expect(created.baseUrl).toBe('http://192.168.1.50:47620');

    const exchanged = (await fetch(`${baseUrl}/m/p/${created.nonce}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: created.code }),
    }).then((r) => r.json())) as { ok: boolean; baseUrl: string };
    expect(exchanged.ok).toBe(true);
    expect(exchanged.baseUrl).toBe('http://192.168.1.50:47620');
  });

  it('parses AX_WORKSPACE_ROOTS (colon & JSON with ~) and enforces symlink/secret/size confinement in files API', async () => {
    const extraDir = await makeTempDir('ax-extra-root-');
    const outsideDir = await makeTempDir('ax-outside-');
    const { baseUrl, localToken, hub, telemetry, userHome } = await startTestDaemon({ extraRoots: [extraDir] });

    // parseWorkspaceRoots handles colon-separated, JSON array, and ~ expansion
    expect(parseWorkspaceRoots('~/work:/opt/repos:~/work', '/Users/alice')).toEqual([
      path.resolve('/Users/alice/work'),
      path.resolve('/opt/repos'),
    ]);
    expect(parseWorkspaceRoots(JSON.stringify(['~/custom', '/tmp/proj']), '/Users/alice')).toEqual([
      path.resolve('/Users/alice/custom'),
      path.resolve('/tmp/proj'),
    ]);

    // Prepare files inside extraDir and outsideDir
    const repo = path.join(extraDir, 'demo-repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(path.join(repo, '.aws'), { recursive: true });
    await fs.writeFile(path.join(repo, 'hello.ts'), 'export const answer = 42;\n');
    await fs.writeFile(path.join(repo, '.env'), 'SECRET_KEY=topsecret\n');
    await fs.writeFile(path.join(repo, '.env.local'), 'TOKEN=abc\n');
    await fs.writeFile(path.join(repo, 'private.key'), 'PRIVATE KEY\n');
    await fs.writeFile(path.join(repo, '.git', 'config'), '[core]\n');
    await fs.writeFile(path.join(repo, '.aws', 'credentials'), 'aws_secret\n');
    await fs.writeFile(path.join(repo, 'huge.bin'), Buffer.alloc(300 * 1024, 0x41));
    await fs.writeFile(path.join(outsideDir, 'escape.txt'), 'OUTSIDE_SECRET');
    await fs.symlink(path.join(outsideDir, 'escape.txt'), path.join(repo, 'link-escape.txt'));

    // safeReadRepoFile allows normal file & blocks secrets, symlink escapes, and oversized files
    const okFile = await safeReadRepoFile(repo, 'hello.ts', { userHome, extraRoots: [extraDir] });
    expect(okFile.bytes.toString('utf8')).toContain('answer = 42');
    await expect(safeReadRepoFile(repo, '.env', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, '.env.local', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, 'private.key', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, '.git/config', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, '.aws/credentials', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, 'link-escape.txt', { userHome, extraRoots: [extraDir] })).rejects.toThrow();
    await expect(safeReadRepoFile(repo, 'huge.bin', { userHome, extraRoots: [extraDir] })).rejects.toThrow();

    // Latte bridge readFileSnippet uses safeReadRepoFile
    const bridge = createHubLatteBridge({ hub, telemetry, userHome, extraRoots: [extraDir] });
    expect((await bridge.readFileSnippet(repo, 'hello.ts'))?.content).toContain('answer = 42');
    expect(await bridge.readFileSnippet(repo, '.env')).toBeNull();
    expect(await bridge.readFileSnippet(repo, 'link-escape.txt')).toBeNull();

    // HTTP views/files/open + GET /files/<token>
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };
    const openOk = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repo, 'hello.ts') }),
    });
    expect(openOk.status).toBe(200);
    const opened = (await openOk.json()) as { ok: boolean; data: { url: string; name: string; size: number } };
    expect(opened.ok).toBe(true);
    expect(opened.data.url).toMatch(/^files\/mac_/);
    expect(opened.data.name).toBe('hello.ts');

    const downloaded = await fetch(`${baseUrl}/m/v1/app/${opened.data.url}`, { headers });
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toContain('answer = 42');

    // Blocked symlink & .env via views/files/open return 403
    const openEnv = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repo, '.env') }),
    });
    expect(openEnv.status).toBe(403);

    const openSym = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repo, 'link-escape.txt') }),
    });
    expect(openSym.status).toBe(403);

    // views/files/open allows binary/media up to 20MB (300KB huge.bin succeeds), but rejects >20MB with 413
    const openMedium = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: path.join(repo, 'huge.bin') }),
    });
    expect(openMedium.status).toBe(200);

    // Create a >20MB sparse/filled file and verify 413 file_too_large
    const tooLargePath = path.join(repo, 'over20mb.bin');
    const fhLarge = await fs.open(tooLargePath, 'w');
    try {
      await fhLarge.truncate(20 * 1024 * 1024 + 1);
    } finally {
      await fhLarge.close();
    }
    const openHuge = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: tooLargePath }),
    });
    expect(openHuge.status).toBe(413);

    // Bounded FileHandle read enforces maxBytes + 1 strictly
    const exactPlusOne = path.join(repo, 'exact-plus-one.txt');
    await fs.writeFile(exactPlusOne, Buffer.alloc(1025, 0x61));
    await expect(
      safeReadRepoFile(repo, 'exact-plus-one.txt', { userHome, extraRoots: [extraDir], maxBytes: 1024 }),
    ).rejects.toThrow();
  });

  it('honors validated X-Forwarded-Prefix for /r/<id> browser preview cookies & HTML rewrites and ignores forged prefixes', async () => {
    const htmlApp = http.createServer((req, res) => {
      if (req.url === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end('console.log("ok");');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>App</title></head><body><script src="/app.js"></script></body></html>');
    });
    const previewPort = 4100 + Math.floor(Math.random() * 4000);
    await new Promise<void>((resolve) => htmlApp.listen(previewPort, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => htmlApp.close(() => resolve())));

    const { baseUrl, localToken } = await startTestDaemon();

    // Valid X-Forwarded-Prefix: /r/mac-1
    const res1 = await fetch(`${baseUrl}/m/v1/app/dev/web/local/${previewPort}/`, {
      headers: {
        Authorization: `Bearer ${localToken}`,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Prefix': '/r/mac-1',
      },
    });
    expect(res1.status).toBe(200);
    const html = await res1.text();
    expect(html).toContain(`<base href="/r/mac-1/m/v1/app/dev/web/local/${previewPort}/">`);
    expect(html).toContain(`src="/r/mac-1/m/v1/app/dev/web/local/${previewPort}/app.js"`);
    const setCookie = res1.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`Path=/r/mac-1/m/v1/app/dev/web/local/${previewPort}/`);
    expect(setCookie).toContain('Secure');

    // Cookie works with matching X-Forwarded-Prefix
    const cookiePair = setCookie.split(';')[0]!;
    const res2 = await fetch(`${baseUrl}/m/v1/app/dev/web/local/${previewPort}/app.js`, {
      headers: { Cookie: cookiePair, 'X-Forwarded-Prefix': '/r/mac-1' },
    });
    expect(res2.status).toBe(200);
    expect(await res2.text()).toContain('console.log("ok")');

    // Invalid/forged X-Forwarded-Prefix is ignored
    const resForged = await fetch(`${baseUrl}/m/v1/app/dev/web/local/${previewPort}/`, {
      headers: {
        Authorization: `Bearer ${localToken}`,
        'X-Forwarded-Prefix': '/../../evil',
      },
    });
    expect(resForged.status).toBe(200);
    const forgedCookie = resForged.headers.get('set-cookie') ?? '';
    expect(forgedCookie).toContain(`Path=/m/v1/app/dev/web/local/${previewPort}/`);
    expect(forgedCookie).not.toContain('evil');
  });

  it('enforces 8-per-device SSE slot limit (429 too_many_streams) on Latte /stream', async () => {
    const openResponses: http.ServerResponse[] = [];
    const { baseUrl, localToken } = await startTestDaemon({
      latteRouter: async (req, res) => {
        if (req.url === '/m/v1/app/stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(': open\n\n');
          openResponses.push(res);
          return true;
        }
        return false;
      },
    });

    const controllers: AbortController[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        const r = await fetch(`${baseUrl}/m/v1/app/stream`, {
          headers: { Authorization: `Bearer ${localToken}` },
          signal: ac.signal,
        });
        expect(r.status).toBe(200);
        const reader = r.body!.getReader();
        await reader.read();
      }
      // 9th concurrent stream for the same device MUST fail with 429
      const ninth = await fetch(`${baseUrl}/m/v1/app/stream`, {
        headers: { Authorization: `Bearer ${localToken}` },
      });
      expect(ninth.status).toBe(429);
      const body = (await ninth.json()) as { ok: boolean; error: string };
      expect(body).toEqual({ ok: false, error: 'too_many_streams' });
    } finally {
      for (const ac of controllers) ac.abort();
      for (const r of openResponses) r.end();
    }
  });

  it('registers machine with relay, saves 0600 relay.json, generates random machineId, and stops on 401', async () => {
    const id1 = generateDefaultMachineId('My MacBook.local');
    const id2 = generateDefaultMachineId('My MacBook.local');
    expect(id1).toMatch(/^my-macbook-[0-9a-f]{4}$/);
    expect(id2).toMatch(/^my-macbook-[0-9a-f]{4}$/);

    // Mock relay registration endpoint + 401 tunnel endpoint
    let connectAttempts = 0;
    const mockRelay = http.createServer((req, res) => {
      if (req.url === '/v1/machines/register' && req.method === 'POST') {
        expect(req.headers['x-registration-token']).toBe('reg-tok-123');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            machineId: 'my-mac-a1b2',
            machineSecret: 'sec_super_secret_value_1234',
            relayUrl: 'https://my-mac-a1b2.relay.example.com',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    mockRelay.on('upgrade', (_req, socket) => {
      connectAttempts += 1;
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });
    await new Promise<void>((resolve) => mockRelay.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockRelay.close(() => resolve())));
    const relayPort = (mockRelay.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    const reg = await registerMachine({
      relayUrl,
      machineId: 'my-mac-a1b2',
      registrationToken: 'reg-tok-123',
      label: 'My Mac',
    });
    expect(reg.machineId).toBe('my-mac-a1b2');
    expect(reg.machineSecret).toBe('sec_super_secret_value_1234');

    // Save & reload relay.json with mode 0600
    const home = await makeTempDir('ax-relay-creds-');
    const savedPath = await saveRelayCredentials(home, {
      relayUrl,
      machineId: reg.machineId,
      machineSecret: reg.machineSecret,
      registeredAt: new Date().toISOString(),
    });
    const st = await fs.stat(savedPath);
    expect(st.mode & 0o777).toBe(0o600);
    const loaded = await loadRelayCredentials(home);
    expect(loaded?.machineId).toBe('my-mac-a1b2');
    expect(loaded?.machineSecret).toBe('sec_super_secret_value_1234');

    // RelayTunnelClient stops infinite reconnect loop after 1 attempt on 401
    const logs: string[] = [];
    let authCode: number | undefined;
    const client = new RelayTunnelClient({
      relayUrl,
      machineId: 'my-mac-a1b2',
      machineSecret: 'wrong-secret',
      localPort: 47620,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      onAuthError: (code) => {
        authCode = code;
      },
      onLog: (line) => logs.push(line),
    });
    client.start();
    cleanups.push(() => client.stop());

    await new Promise((r) => setTimeout(r, 150));
    expect(authCode).toBe(401);
    expect(client.authRejected).toBe(true);
    expect(client.isConnected).toBe(false);
    expect(connectAttempts).toBe(1);
    expect(logs.some((l) => l.includes('Relay rejected machine credentials (401)') && l.includes('ax-devstudio relay register'))).toBe(true);
  });

  it('uses AX_OPEN category for proposal alerts and preserves corrupted devices.json backup instead of wiping', async () => {
    const dir = await makeTempDir('ax-p2-');
    const devFile = path.join(dir, 'devices.json');
    await fs.writeFile(devFile, '{ not valid json !!!', 'utf8');
    const corruptStore = new AppDeviceStore({ file: devFile });
    await expect(corruptStore.listActive()).rejects.toThrow(/Corrupted devices store/);
    const entries = await fs.readdir(dir);
    const corruptCountAfterFirst = entries.filter((name) => name.startsWith('devices.json.corrupt.')).length;
    expect(corruptCountAfterFirst).toBe(1);
    // Repeated load fails closed without creating additional backup files
    await expect(corruptStore.listActive()).rejects.toThrow(/Corrupted devices store/);
    const entries2 = await fs.readdir(dir);
    expect(entries2.filter((name) => name.startsWith('devices.json.corrupt.')).length).toBe(1);

    // Structural corruption (valid JSON, wrong shape) also fails closed & backs up once
    const dir2 = await makeTempDir('ax-struct-corrupt-');
    const devFile2 = path.join(dir2, 'devices.json');
    await fs.writeFile(devFile2, JSON.stringify({ v: 1, devices: {}, pairings: [] }), 'utf8');
    const structStore = new AppDeviceStore({ file: devFile2 });
    await expect(structStore.listActive()).rejects.toThrow(/Corrupted devices store/);
    await expect(structStore.listActive()).rejects.toThrow(/Corrupted devices store/);
    const entries3 = await fs.readdir(dir2);
    expect(entries3.filter((name) => name.startsWith('devices.json.corrupt.')).length).toBe(1);

    // Proposal waiting kind uses category AX_OPEN (not DEV_PERM)
    const { devices, hub } = await startTestDaemon();
    const p = await devices.createPairing({ name: 'Alert Phone', platform: 'ios' });
    const ex = await devices.exchange(p.nonce, p.code);
    if (ex.status !== 'ok') throw new Error('pair failed');
    await devices.registerPush(ex.device.id, { token: 'c'.repeat(64), environment: 'development', topic: 'dev.axstudio.app' });
    const sent: Array<{ category?: string }> = [];
    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.com',
      machineId: 'm1',
      machineSecret: 'sec',
      devices,
      fetchImpl: (async (_u, init) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')) as { category?: string });
        return new Response(JSON.stringify({ ok: true, status: 200, shouldClearToken: false }), { status: 200 });
      }) as typeof fetch,
    });
    const alerts = new DevAlertMonitor({ hub, devices, push, hasActiveStream: () => false });
    await alerts.onSummary({
      id: 's_prop',
      host: 'local',
      title: 'Refactor auth',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'prop_1', kind: 'proposal', title: 'Spawn worker for tests', count: 1 },
    } as never);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.category).toBe('AX_OPEN');
  });

  it('propagates HTTP 401 httpStatus on ws_close when PTY upgrade fails auth through RelayTunnelClient', async () => {
    const { baseUrl } = await startTestDaemon();
    const daemonPort = Number(new URL(baseUrl).port);

    const receivedFrames: Array<Record<string, unknown>> = [];
    const relayServer = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    relayServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, isBinary) => {
          if (!isBinary) {
            receivedFrames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
          }
        });
        // Ask daemon to open an unauthenticated PTY WebSocket -> daemon responds HTTP 401
        ws.send(
          JSON.stringify({
            type: 'ws_open',
            streamId: 'pty-unauth-1',
            path: '/m/v1/app/dev/pty',
            headers: {},
          }),
        );
      });
    });
    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
    const relayPort = (relayServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => { wss.close(); relayServer.close(() => resolve()); }));

    const client = new RelayTunnelClient({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      machineId: 'pty-test-mac',
      machineSecret: 'secret-1234567890',
      localPort: daemonPort,
    });
    client.start();
    cleanups.push(() => client.stop());

    await new Promise((r) => setTimeout(r, 250));
    const closeFrame = receivedFrames.find((f) => f.type === 'ws_close' && f.streamId === 'pty-unauth-1');
    expect(closeFrame).toBeDefined();
    expect(closeFrame?.httpStatus).toBe(401);
  });

  it('supports dynamic live model catalog endpoints (`views/models?fresh=1`, `views/devstudio?fresh=1`, `POST views/devstudio/refreshModels`)', async () => {
    const { baseUrl, localToken } = await startTestDaemon();
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    const caps = await fetch(`${baseUrl}/m/v1/app/capabilities`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; actions: Record<string, string[]> }>,
    );
    expect(caps.ok).toBe(true);
    expect(caps.actions.devstudio).toContain('refreshModels');

    const modelsView = await fetch(`${baseUrl}/m/v1/app/views/models`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { models: Array<{ id: string }>; updatedAt: string; dynamic: boolean } }>,
    );
    expect(modelsView.ok).toBe(true);
    expect(modelsView.data.dynamic).toBe(true);
    expect(typeof modelsView.data.updatedAt).toBe('string');
    expect(modelsView.data.models.length).toBeGreaterThan(0);

    const freshModels = await fetch(`${baseUrl}/m/v1/app/views/models?fresh=1`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { models: Array<{ id: string }>; updatedAt: string; dynamic: boolean } }>,
    );
    expect(freshModels.ok).toBe(true);
    expect(freshModels.data.dynamic).toBe(true);
    expect(typeof freshModels.data.updatedAt).toBe('string');
    expect(freshModels.data.models.length).toBeGreaterThan(0);

    const refreshedAct = await fetch(`${baseUrl}/m/v1/app/views/devstudio/refreshModels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { ok: boolean; models: Array<{ id: string }>; updatedAt: string } }>,
    );
    expect(refreshedAct.ok).toBe(true);
    expect(refreshedAct.data.ok).toBe(true);
    expect(typeof refreshedAct.data.updatedAt).toBe('string');
    expect(refreshedAct.data.models.length).toBeGreaterThan(0);

    const freshStudio = await fetch(`${baseUrl}/m/v1/app/views/devstudio?fresh=1`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { models: Array<{ id: string }>; updatedAt: string } }>,
    );
    expect(freshStudio.ok).toBe(true);
    expect(typeof freshStudio.data.updatedAt).toBe('string');
    expect(freshStudio.data.models.length).toBeGreaterThan(0);
    expect(freshStudio.data.models.some((m) => m.id === 'claude:haiku')).toBe(true);
    expect(freshStudio.data.models.some((m) => m.id === 'agy:gemini-4-neon-high')).toBe(true);
  }, 20_000);

  it('round-trips setAutoOrchestrate persistence and recommendedTeam across DevStudio HTTP API', async () => {
    const prompts: string[] = [];
    const { baseUrl, localToken, userHome } = await startTestDaemon({
      invoke: async (_bin, _args, opts) => {
        prompts.push(opts.input ?? '');
        const out = [
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cli-auto-1' }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Completed.' }] } }),
          JSON.stringify({ type: 'result', subtype: 'success', result: 'Completed.', session_id: 'cli-auto-1' }),
        ].join('\n') + '\n';
        opts.onStdout?.(out);
        return { ok: true, stdout: out, stderr: '', code: 0 };
      },
    });
    const repo = path.join(userHome, 'dev', 'auto-repo');
    await fs.mkdir(repo, { recursive: true });
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    // Capabilities advertise setAutoOrchestrate, simulator, and browser
    const caps = await fetch(`${baseUrl}/m/v1/app/capabilities`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; features: string[]; actions: Record<string, string[]> }>,
    );
    expect(caps.actions.devstudio).toContain('setAutoOrchestrate');
    expect(caps.features).toContain('simulator');
    expect(caps.features).toContain('browser');

    // Create standalone root session (autoOrchestrate defaults to true)
    const created = await fetch(`${baseUrl}/m/v1/app/views/devstudio/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ repoPath: repo, prompt: 'Build multi-module feature', models: ['claude:opus'] }),
    }).then(
      (r) =>
        r.json() as Promise<{
          ok: boolean;
          data: {
            sessionId: string;
            session: {
              autoOrchestrate?: boolean;
              recommendedTeam?: { coordinator: string; ui: string[]; backend: string[]; review: string[] };
            };
          };
        }>,
    );
    expect(created.ok).toBe(true);
    const sessionId = created.data.sessionId;
    for (let i = 0; i < 100 && prompts.length < 1; i++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 30));
    expect(created.data.session.autoOrchestrate).toBe(true);
    expect(created.data.session.recommendedTeam?.coordinator).toBeTruthy();
    expect(created.data.session.recommendedTeam?.review.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain('## 기본 멀티모델 자동 오케스트레이션 지침');

    // Disable autoOrchestrate via HTTP action & verify persistence on detail + list
    const disabled = await fetch(`${baseUrl}/m/v1/app/views/devstudio/setAutoOrchestrate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, enabled: false }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { autoOrchestrate: boolean; recommendedTeam: { coordinator: string } } }>);
    expect(disabled.ok).toBe(true);
    expect(disabled.data.autoOrchestrate).toBe(false);
    expect(disabled.data.recommendedTeam.coordinator).toBeTruthy();

    const detailOff = await fetch(`${baseUrl}/m/v1/app/views/devstudio?session=${encodeURIComponent(sessionId)}`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { session: { autoOrchestrate: boolean }; recommendedTeam: { coordinator: string } } }>,
    );
    expect(detailOff.ok).toBe(true);
    expect(detailOff.data.session.autoOrchestrate).toBe(false);
    expect(detailOff.data.recommendedTeam.coordinator).toBeTruthy();

    // Re-enable autoOrchestrate via HTTP action & verify re-injection on next turn
    const enabled = await fetch(`${baseUrl}/m/v1/app/views/devstudio/setAutoOrchestrate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, enabled: true }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { autoOrchestrate: boolean } }>);
    expect(enabled.ok).toBe(true);
    expect(enabled.data.autoOrchestrate).toBe(true);

    const beforeCount = prompts.length;
    await fetch(`${baseUrl}/m/v1/app/views/devstudio/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, prompt: 'Continue refactoring' }),
    });
    for (let i = 0; i < 100 && prompts.length <= beforeCount; i++) await new Promise((res) => setTimeout(res, 10));
    expect(prompts.at(-1)).toContain('## 기본 멀티모델 자동 오케스트레이션 지침');
  });

  it('serves built-in iOS Simulator and Chromium/aside Browser QA endpoints with strict validation', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
    const simUdid = '11111111-1111-4111-8111-111111111111';

    const { baseUrl, localToken } = await startTestDaemon({
      simulatorOps: {
        listSimulators: async () => ({
          available: true,
          devices: [{ udid: simUdid, name: 'iPhone 17 Pro', runtime: 'iOS 26.0', state: 'Booted', isAvailable: true }],
          booted: [{ udid: simUdid, name: 'iPhone 17 Pro', runtime: 'iOS 26.0', state: 'Booted', isAvailable: true }],
        }),
        bootSimulator: async (udid, o) => ({
          ok: true,
          udid: udid ?? simUdid,
          name: 'iPhone 17 Pro',
          runtime: 'iOS 26.0',
          alreadyBooted: true,
          ...(o?.openApp ? { openedApp: true } : {}),
        }),
        captureSimulatorScreenshot: async (udid) => ({
          ok: true,
          mimeType: 'image/png',
          base64: fakePng.toString('base64'),
          width: 1,
          height: 1,
          udid: udid ?? 'booted',
        }),
        openSimulatorUrl: async (url, udid) => ({
          ok: true,
          url,
          udid: udid ?? 'booted',
          message: `Opened ${url}`,
        }),
      },
      browserQaOps: {
        detectBrowserEngines: () => ({
          available: true,
          preferredEngine: 'chromium',
          aside: { installed: false },
          chromium: { installed: true, path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', source: 'system' },
          playwrightInstalled: false,
        }),
        runBrowserQa: async (input) => ({
          ok: true,
          engine: 'chromium',
          url: input.url,
          title: 'Local Dev App',
          domLength: 1024,
          ...(input.checkSelector ? { selector: input.checkSelector, selectorMatched: true } : {}),
          screenshotBase64: fakePng.toString('base64'),
          mimeType: 'image/png',
          width: 1,
          height: 1,
          summary: `Rendered ${input.url}`,
        }),
      },
    });
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    // 1. Simulator devices
    const devicesRes = await fetch(`${baseUrl}/m/v1/app/simulator/devices`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { available: boolean; devices: unknown[]; booted: unknown[] } }>,
    );
    expect(devicesRes.ok).toBe(true);
    expect(devicesRes.data.available).toBe(true);
    expect(devicesRes.data.booted).toHaveLength(1);

    // 2. Simulator boot + invalid UDID rejection
    const bootRes = await fetch(`${baseUrl}/m/v1/app/simulator/boot`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ udid: simUdid, openApp: true }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { ok: boolean; udid: string; openedApp: boolean } }>);
    expect(bootRes.ok).toBe(true);
    expect(bootRes.data.udid).toBe(simUdid);
    expect(bootRes.data.openedApp).toBe(true);

    const badBoot = await fetch(`${baseUrl}/m/v1/app/simulator/boot`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ udid: 'bad-udid' }),
    });
    expect(badBoot.status).toBe(400);

    // 3. Simulator screenshot binary PNG & ?format=json
    const shotBin = await fetch(`${baseUrl}/m/v1/app/simulator/screenshot?udid=${simUdid}`, { headers });
    expect(shotBin.status).toBe(200);
    expect(shotBin.headers.get('content-type')).toBe('image/png');
    const shotBuf = Buffer.from(await shotBin.arrayBuffer());
    expect(shotBuf.subarray(0, 4).toString('hex')).toBe('89504e47');

    const shotJson = await fetch(`${baseUrl}/m/v1/app/simulator/screenshot?format=json`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { mimeType: string; base64: string; width: number } }>,
    );
    expect(shotJson.ok).toBe(true);
    expect(shotJson.data.mimeType).toBe('image/png');
    expect(shotJson.data.width).toBe(1);

    // 4. Simulator open-url (valid + blocked scheme)
    const openOk = await fetch(`${baseUrl}/m/v1/app/simulator/open-url`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'axstudio://pair?c=123456', udid: simUdid }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { ok: boolean } }>);
    expect(openOk.ok).toBe(true);
    expect(openOk.data.ok).toBe(true);

    const openBad = await fetch(`${baseUrl}/m/v1/app/simulator/open-url`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    expect(openBad.status).toBe(400);

    // 5. Browser QA status & run (valid + blocked file:// + blocked outside screenshotPath)
    const bStatus = await fetch(`${baseUrl}/m/v1/app/browser/status`, { headers }).then(
      (r) => r.json() as Promise<{ ok: boolean; data: { available: boolean; preferredEngine: string } }>,
    );
    expect(bStatus.ok).toBe(true);
    expect(bStatus.data.available).toBe(true);
    expect(bStatus.data.preferredEngine).toBe('chromium');

    const bQaOk = await fetch(`${baseUrl}/m/v1/app/browser/qa`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://127.0.0.1:3000', checkSelector: '#app' }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data: { ok: boolean; title: string; selectorMatched: boolean } }>);
    expect(bQaOk.ok).toBe(true);
    expect(bQaOk.data.title).toBe('Local Dev App');
    expect(bQaOk.data.selectorMatched).toBe(true);

    const bQaBadUrl = await fetch(`${baseUrl}/m/v1/app/browser/qa`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect(bQaBadUrl.status).toBe(400);

    const bQaBadPath = await fetch(`${baseUrl}/m/v1/app/browser/qa`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://127.0.0.1:3000', screenshotPath: '/etc/evil.png' }),
    });
    expect(bQaBadPath.status).toBe(403);
  });

  it('persists daemon settings (0600), exposes connection status, and resolves pairing URLs by mode (tailscale, relay, local)', async () => {
    const mockTailscale = {
      installed: true,
      running: true,
      backendState: 'Running',
      dnsName: 'dev-mac.tail1234.ts.net',
      ip: '100.77.88.99',
      tailnetName: 'dev-tailnet.ts.net',
      suggestedHttpUrl: 'http://100.77.88.99:47620',
      suggestedHttpsUrl: 'https://dev-mac.tail1234.ts.net',
    };

    const { daemon, baseUrl, axHome, localToken } = await startTestDaemon({
      publicUrl: 'https://mac-1234.relay.example.com',
      getRelayStatus: () => ({
        relayUrl: 'https://relay.example.com',
        publicUrl: 'https://mac-1234.relay.example.com',
        connected: true,
        machineId: 'mac-1234',
      }),
      detectTailscale: async () => mockTailscale,
    });
    const headers = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    // 1. Verify HTTP server timeout hardening
    expect(daemon.server.keepAliveTimeout).toBe(95_000);
    expect(daemon.server.headersTimeout).toBe(100_000);
    expect(daemon.server.requestTimeout).toBe(0);

    // 2. GET /m/v1/app/settings returns defaults (`relay` when relayUrl configured) + connection info
    const initial = (await fetch(`${baseUrl}/m/v1/app/settings`, { headers }).then((r) =>
      r.json(),
    )) as {
      ok: boolean;
      data: {
        settings: Record<string, unknown>;
        connection: {
          mode: string;
          relay: { configured: boolean; connected: boolean; url: string | null; machineId: string | null };
          tailscale: typeof mockTailscale;
          localUrl: string;
        };
      };
    };
    expect(initial.ok).toBe(true);
    expect(initial.data.settings.connectionMode).toBe('relay');
    expect(initial.data.settings.defaultAutoOrchestrate).toBe(true);
    expect(initial.data.settings.defaultWorktree).toBe(true);
    expect(initial.data.settings.notifyChat).toBe(true);
    expect(initial.data.settings.notifyApprovals).toBe(true);
    expect(initial.data.settings.notifySessionDone).toBe(true);
    expect(initial.data.connection.mode).toBe('relay');
    expect(initial.data.connection.relay).toEqual({
      configured: true,
      connected: true,
      url: 'https://mac-1234.relay.example.com',
      machineId: 'mac-1234',
    });
    expect(initial.data.connection.tailscale).toEqual(mockTailscale);
    expect(initial.data.connection.localUrl).toMatch(/^http:\/\/.+:\d+$/);

    // 3. Pairing with explicit mode='tailscale' falls back to tailscale.suggestedHttpsUrl when tailscaleUrl is unset
    const pairTsAuto = (await fetch(`${baseUrl}/m/v1/app/pair`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Tailscale iPhone', platform: 'ios', mode: 'tailscale' }),
    }).then((r) => r.json())) as { ok: boolean; mode: string; baseUrl: string; pairUrl: string };
    expect(pairTsAuto.ok).toBe(true);
    expect(pairTsAuto.mode).toBe('tailscale');
    expect(pairTsAuto.baseUrl).toBe('https://dev-mac.tail1234.ts.net');
    expect(new URL(pairTsAuto.pairUrl).searchParams.get('u')).toBe('https://dev-mac.tail1234.ts.net');

    // 4. POST /m/v1/app/settings validates invalid payloads cleanly
    const badMode = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ connectionMode: 'carrier-pigeon' }),
    });
    expect(badMode.status).toBe(400);

    const badUrl = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tailscaleUrl: 'ftp://invalid.example.com' }),
    });
    expect(badUrl.status).toBe(400);

    const badBool = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ notifyChat: 'yes' }),
    });
    expect(badBool.status).toBe(400);

    // 5. POST /m/v1/app/settings partial update persists to <dataDir>/settings.json with mode 0600
    const updated = (await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        connectionMode: 'tailscale',
        tailscaleUrl: 'http://100.77.88.99:47620/',
        defaultWorktree: false,
        workspaceRoot: '~/workspace',
        notifySessionDone: false,
      }),
    }).then((r) => r.json())) as {
      ok: boolean;
      data: { settings: Record<string, unknown>; connection: { mode: string } };
    };
    expect(updated.ok).toBe(true);
    expect(updated.data.settings.connectionMode).toBe('tailscale');
    expect(updated.data.settings.tailscaleUrl).toBe('http://100.77.88.99:47620');
    expect(updated.data.settings.defaultAutoOrchestrate).toBe(true);
    expect(updated.data.settings.defaultWorktree).toBe(false);
    expect(updated.data.settings.workspaceRoot).toBe('~/workspace');
    expect(updated.data.settings.notifySessionDone).toBe(false);
    expect(updated.data.connection.mode).toBe('tailscale');

    const settingsFile = path.join(axHome, 'settings.json');
    const st = await fs.stat(settingsFile);
    expect(st.mode & 0o777).toBe(0o600);

    // 6. Default pairing mode now inherits settings.connectionMode ('tailscale') and uses saved tailscaleUrl
    const pairDefaultTs = (await fetch(`${baseUrl}/m/v1/app/pairing/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Tailscale iPad' }),
    }).then((r) => r.json())) as { ok: boolean; mode: string; baseUrl: string; pairUrl: string };
    expect(pairDefaultTs.ok).toBe(true);
    expect(pairDefaultTs.mode).toBe('tailscale');
    expect(pairDefaultTs.baseUrl).toBe('http://100.77.88.99:47620');
    expect(new URL(pairDefaultTs.pairUrl).searchParams.get('u')).toBe('http://100.77.88.99:47620');

    // 7. Explicit mode='relay' overrides default to relay public URL; explicit mode='local' uses localUrl
    const pairRelay = (await fetch(`${baseUrl}/m/v1/app/pair/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'relay' }),
    }).then((r) => r.json())) as { ok: boolean; mode: string; baseUrl: string };
    expect(pairRelay.ok).toBe(true);
    expect(pairRelay.mode).toBe('relay');
    expect(pairRelay.baseUrl).toBe('https://mac-1234.relay.example.com');

    const pairLocal = (await fetch(`${baseUrl}/m/v1/app/pair/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'local' }),
    }).then((r) => r.json())) as { ok: boolean; mode: string; baseUrl: string };
    expect(pairLocal.ok).toBe(true);
    expect(pairLocal.mode).toBe('local');
    expect(pairLocal.baseUrl).toBe(initial.data.connection.localUrl);

    // 8. Verify hardened SSE headers on /m/v1/app/dev/stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/m/v1/app/dev/stream`, {
      headers: { Authorization: `Bearer ${localToken}` },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-store, no-transform');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
    ac.abort();
  });
});
