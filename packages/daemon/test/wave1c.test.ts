import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { DevHub, LocalDevService, MODEL_ACCOUNTS } from '@ax-devstudio/core';
import {
  AppDeviceStore,
  checkCliUpdates,
  createDaemonServer,
  createFilesView,
  createUsageView,
  DaemonSettingsStore,
  DevAlertMonitor,
  DevOrgStore,
  isAllowedHostHeader,
  isBlockedSecretPath,
  LocalTelemetryStore,
  RelayPushClient,
  RelayTunnelClient,
  resetCliUpdateCache,
  updateCliTool,
} from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
  return dir;
}

afterEach(async () => {
  resetCliUpdateCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Wave 1C Daemon Hardening & Fixes', () => {
  it('#63 blocks expanded secret paths, restricts remote sensitive settings & cli-tools/update, wires recordFailure & IP rate limits', async () => {
    // 1. Expanded isBlockedSecretPath coverage
    for (const secretPath of [
      '.ax-devstudio/devices.json',
      'sub/.claude/settings.json',
      '.codex/auth.json',
      '.npmrc',
      '.docker/config.json',
      '.kube/config',
      '.gnupg/secring.gpg',
      'certs/client.p12',
      'certs/bundle.pfx',
    ]) {
      expect(isBlockedSecretPath(secretPath), `${secretPath} should be blocked`).toBe(true);
    }
    expect(isBlockedSecretPath('src/index.ts')).toBe(false);

    // 2. Daemon server auth hardening
    const axHome = await makeTempDir('ax-w1c-auth-');
    const userHome = await makeTempDir('ax-w1c-user-');
    const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
    const devOrg = new DevOrgStore(path.join(axHome, 'organize.json'));
    const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
    const local = new LocalDevService({ axHome, userHome, hostId: 'local' });
    const hub = new DevHub({ local, localLabel: 'Test Host' });
    const localToken = 'local-secret-token-xyz';

    const daemon = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      hub,
      devices,
      devOrg,
      telemetry,
      localToken,
      userHome,
      rateLimits: { authMaxFailures: 3, pairMaxAttempts: 3 },
    });
    const addr = await daemon.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await daemon.close();
      telemetry.close();
    });

    // Pair a remote device
    const pairing = await devices.createPairing({ name: 'Remote Phone', platform: 'ios' });
    const ex = await devices.exchange(pairing.nonce, pairing.code);
    if (ex.status !== 'ok') throw new Error('pair failed');
    const remoteHeaders = { Authorization: `Bearer ${ex.token}`, 'Content-Type': 'application/json' };
    const localHeaders = { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' };

    // Remote caller blocked from modifying relayUrl / geminiApiKey and cli-tools/update
    const remoteRelay = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers: remoteHeaders,
      body: JSON.stringify({ relayUrl: 'https://evil.example.com' }),
    });
    expect(remoteRelay.status).toBe(403);

    const remoteKey = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers: remoteHeaders,
      body: JSON.stringify({ geminiApiKey: 'AIzaTestKey1234567890' }),
    });
    expect(remoteKey.status).toBe(403);

    const remoteCliUpd = await fetch(`${baseUrl}/m/v1/app/cli-tools/update`, {
      method: 'POST',
      headers: remoteHeaders,
      body: JSON.stringify({ tool: 'claude' }),
    });
    expect(remoteCliUpd.status).toBe(403);

    // Local caller CAN update relayUrl & geminiApiKey
    const localSet = await fetch(`${baseUrl}/m/v1/app/settings`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ relayUrl: 'https://relay.example.com', geminiApiKey: 'AIzaLocalTestKey12345' }),
    });
    expect(localSet.status).toBe(200);

    // Invalid bearer with x-device-id triggers AppDeviceStore.recordFailure + IP rate limit
    for (let i = 0; i < 3; i++) {
      const bad = await fetch(`${baseUrl}/m/v1/app/status`, {
        headers: { Authorization: 'Bearer bad-token', 'X-Device-Id': ex.device.id },
      });
      expect(bad.status).toBe(401);
    }
    await new Promise((r) => setTimeout(r, 30));
    const devAfterFail = await devices.byId(ex.device.id);
    expect((devAfterFail?.failures ?? 0)).toBeGreaterThanOrEqual(3);

    // 4th attempt from same IP hits 429 rate_limited
    const limited = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: { Authorization: 'Bearer bad-token' },
    });
    expect(limited.status).toBe(429);

    // Pairing endpoint also rate limits per IP
    const p2 = await devices.createPairing({ name: 'Rate Test', platform: 'ios' });
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${baseUrl}/m/p/${p2.nonce}/app`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' },
        body: JSON.stringify({ code: '000000' === p2.code ? '999999' : '000000' }),
      });
      expect(r.status).toBe(403);
    }
    const pairLimited = await fetch(`${baseUrl}/m/p/${p2.nonce}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' },
      body: JSON.stringify({ code: p2.code }),
    });
    expect(pairLimited.status).toBe(429);
  });

  it('#65 RelayTunnelClient watchdog terminates dead peer and reconnects, and suppresses duplicate res_head(502) on cancel', async () => {
    let connections = 0;
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const relayPort = (wss.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));

    const receivedFrames: Array<Record<string, unknown>> = [];
    wss.on('connection', (ws) => {
      connections += 1;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          receivedFrames.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
        }
      });
      // Do NOT respond to ping on first connection so pong watchdog fires and reconnects
      if (connections === 2) {
        // Test stream_cancel before local error: point to an unreachable local port, immediately cancel
        ws.send(JSON.stringify({ type: 'req_open', streamId: 'cancel_1', method: 'GET', path: '/m/health', headers: {} }));
        ws.send(JSON.stringify({ type: 'stream_cancel', streamId: 'cancel_1', reason: 'client_abort' }));
      }
    });

    const client = new RelayTunnelClient({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      machineId: 'watchdog-mac',
      machineSecret: 'secret-123',
      localPort: 1, // unreachable local port
      pingIntervalMs: 60,
      pongTimeoutMs: 80,
      reconnectBaseMs: 40,
      reconnectMaxMs: 60,
    });
    client.start();
    cleanups.push(() => client.stop());

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && connections < 2) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(connections).toBeGreaterThanOrEqual(2);
    expect(receivedFrames.some((f) => f.type === 'ping')).toBe(true);

    await new Promise((r) => setTimeout(r, 120));
    const resHeadsForCancelled = receivedFrames.filter((f) => f.type === 'res_head' && f.streamId === 'cancel_1');
    expect(resHeadsForCancelled).toHaveLength(0);
  });

  it('#66 validates Host & WS Origin, enforces upfront Content-Length 413, sanitizes 5xx, and closes SSE/PTY on unpair', async () => {
    expect(isAllowedHostHeader('127.0.0.1:47620', { bindHost: '127.0.0.1' })).toBe(true);
    expect(isAllowedHostHeader('192.168.1.42:47620', { bindHost: '127.0.0.1' })).toBe(true);
    expect(isAllowedHostHeader('my-mac.tail123.ts.net', { bindHost: '127.0.0.1' })).toBe(true);
    expect(isAllowedHostHeader('mac-1.relay.example.com', { bindHost: '127.0.0.1', relayHosts: ['relay.example.com'] })).toBe(true);
    expect(isAllowedHostHeader('evil-rebind.attacker.org', { bindHost: '127.0.0.1' })).toBe(false);

    const axHome = await makeTempDir('ax-w1c-http-');
    const userHome = await makeTempDir('ax-w1c-http-user-');
    const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
    const devOrg = new DevOrgStore(path.join(axHome, 'organize.json'));
    const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
    const local = new LocalDevService({ axHome, userHome, hostId: 'local' });
    const hub = new DevHub({ local, localLabel: 'Test Host' });
    const localToken = 'local-token-66';
    const logged: string[] = [];

    const daemon = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      hub,
      devices,
      devOrg,
      telemetry,
      localToken,
      userHome,
      onLog: (l) => logged.push(l),
      latteRouter: async (req) => {
        if (req.url === '/m/v1/app/boom') {
          throw new Error('SUPER_SECRET_DB_PASSWORD_LEAK');
        }
        return false;
      },
    });
    const addr = await daemon.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await daemon.close();
      telemetry.close();
    });

    // 1. Disallowed Host header -> 403 invalid_host
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: addr.port, path: '/m/health', headers: { Host: 'evil.attacker.com' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(badHostStatus).toBe(403);

    // 2. Disallowed WebSocket Origin -> 403
    const wsUrl = `ws://127.0.0.1:${addr.port}/m/v1/app/dev/pty`;
    const wsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${localToken}`, Origin: 'https://evil.attacker.com' },
      });
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', () => undefined);
    });
    expect(wsStatus).toBe(403);

    // 3. Upfront Content-Length > limit returns 413 immediately without waiting for body
    const status413 = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          method: 'POST',
          path: '/m/v1/app/settings',
          headers: {
            Authorization: `Bearer ${localToken}`,
            'Content-Type': 'application/json',
            'Content-Length': String(100 * 1024), // > 16KB settings limit
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', () => undefined);
      req.flushHeaders();
    });
    expect(status413).toBe(413);

    // 4. Unexpected 5xx response is sanitized (full detail logged internally, not leaked to client)
    const boomRes = await fetch(`${baseUrl}/m/v1/app/boom`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(boomRes.status).toBe(500);
    const boomBody = (await boomRes.json()) as { ok: boolean; error: string; message: string };
    expect(boomBody.message).toBe('Internal server error');
    expect(JSON.stringify(boomBody)).not.toContain('SUPER_SECRET_DB_PASSWORD_LEAK');
    expect(logged.some((l) => l.includes('SUPER_SECRET_DB_PASSWORD_LEAK'))).toBe(true);

    // 5. Unpair immediately closes active SSE stream AND PTY WebSocket for that device
    const pairing = await devices.createPairing({ name: 'Revoke Phone', platform: 'ios' });
    const ex = await devices.exchange(pairing.nonce, pairing.code);
    if (ex.status !== 'ok') throw new Error('pair failed');

    const sseRes = await fetch(`${baseUrl}/m/v1/app/dev/stream`, {
      headers: { Authorization: `Bearer ${ex.token}` },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    await reader.read(); // : open
    expect(daemon.hasActiveStream(ex.device.id)).toBe(true);

    const ptyClosed = new Promise<number>((resolve) => {
      const ptyWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${ex.token}` } });
      ptyWs.once('open', () => {
        // Now unpair the device!
        void fetch(`${baseUrl}/m/v1/app/unpair`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ex.token}` },
        });
      });
      ptyWs.once('close', (code) => resolve(code));
    });

    const closeCode = await ptyClosed;
    expect(closeCode).toBe(1008);
    await new Promise((r) => setTimeout(r, 50));
    expect(daemon.hasActiveStream(ex.device.id)).toBe(false);
  });

  it('#68 wires DaemonSettingsStore onChange for workspaceRoot & notification preferences', async () => {
    const axHome = await makeTempDir('ax-w1c-set-');
    const extraRoot = await makeTempDir('ax-w1c-wsroot-');
    const settings = new DaemonSettingsStore({ file: path.join(axHome, 'settings.json') });
    const observed: string[] = [];
    const off = settings.onChange((s) => observed.push(s.workspaceRoot ?? ''));

    await settings.update({ workspaceRoot: extraRoot, notifyApprovals: false, notifySessionDone: false, notifyChat: false });
    expect(observed).toEqual([extraRoot]);
    expect(settings.current().notifyApprovals).toBe(false);
    expect(settings.current().notifyChat).toBe(false);
    off();

    // Push notifications gated by notifyApprovals / notifySessionDone / notifyChat
    const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
    const p = await devices.createPairing({ name: 'Mute Phone', platform: 'ios' });
    const ex = await devices.exchange(p.nonce, p.code);
    if (ex.status !== 'ok') throw new Error('pair failed');
    await devices.registerPush(ex.device.id, { token: 'd'.repeat(64), environment: 'development', topic: 'dev.ax' });

    const sent: unknown[] = [];
    const getNotificationPrefs = () => {
      const s = settings.current();
      return { notifyChat: s.notifyChat, notifyApprovals: s.notifyApprovals, notifySessionDone: s.notifySessionDone };
    };
    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.com',
      machineId: 'm1',
      machineSecret: 'sec',
      devices,
      getNotificationPrefs,
      fetchImpl: (async (_u, init) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true, status: 200, shouldClearToken: false }), { status: 200 });
      }) as typeof fetch,
    });
    const local = new LocalDevService({ axHome, userHome: axHome, hostId: 'local' });
    const hub = new DevHub({ local, localLabel: 'Test' });
    const alerts = new DevAlertMonitor({ hub, devices, push, hasActiveStream: () => false, getNotificationPrefs });

    // Approval muted when notifyApprovals=false
    await alerts.onSummary({
      id: 's_mute',
      host: 'local',
      title: 'Test',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'perm_muted', kind: 'permission', title: 'Run cmd', count: 1 },
    } as never);
    expect(sent).toHaveLength(0);

    // Chat push muted when notifyChat=false
    const chatRes = await push.sendAlert({
      token: 'd'.repeat(64),
      environment: 'development',
      topic: 'dev.ax',
      category: 'AX_CARD',
      alert: { title: 'Latte', body: 'Hello' },
    });
    expect(chatRes.reason).toBe('muted_by_settings');
    expect(sent).toHaveLength(0);
  });

  it('#71 fixes scoped npm URL, adds aside version check, keys cache by userHome, and serializes npm updates', async () => {
    const home = await makeTempDir('ax-w1c-cli-');
    const binDir = path.join(home, '.local', 'bin');
    const npmCodexDir = path.join(home, 'node_modules', '@openai', 'codex', 'bin');
    const npmGeminiDir = path.join(home, 'node_modules', '@google', 'gemini-cli', 'bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(npmCodexDir, { recursive: true });
    await fs.mkdir(npmGeminiDir, { recursive: true });

    await fs.writeFile(path.join(npmCodexDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.writeFile(path.join(npmGeminiDir, 'gemini'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.symlink(path.join(npmCodexDir, 'codex'), path.join(binDir, 'codex'));
    await fs.symlink(path.join(npmGeminiDir, 'gemini'), path.join(binDir, 'gemini'));
    await fs.writeFile(path.join(binDir, 'aside'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const fetchedUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      fetchedUrls.push(s);
      if (s.includes('api.github.com')) {
        return new Response(JSON.stringify({ tag_name: 'v0.9.5' }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: '1.5.0' }), { status: 200 });
    }) as unknown as typeof fetch;

    let inFlightNpm = 0;
    let maxConcurrentNpm = 0;
    const mockExec = async (cmd: string, args: string[]) => {
      if (args[0] === '--version') {
        if (cmd.endsWith('aside')) return { stdout: 'aside 0.9.0\n', stderr: '' };
        return { stdout: '1.0.0\n', stderr: '' };
      }
      if (args[0] === 'update' && args[1] === '--check') {
        return { stdout: 'latest: 0.9.5\n', stderr: '' };
      }
      if (cmd === 'npm') {
        inFlightNpm++;
        maxConcurrentNpm = Math.max(maxConcurrentNpm, inFlightNpm);
        await new Promise((r) => setTimeout(r, 40));
        inFlightNpm--;
        return { stdout: 'ok\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const snap = await checkCliUpdates({
      fresh: true,
      userHome: home,
      env: { PATH: binDir },
      execFile: mockExec,
      fetchImpl: mockFetch,
    });
    // Scoped npm URL must NOT contain %2F
    expect(fetchedUrls.some((u) => u.includes('registry.npmjs.org/@openai/codex/latest'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('%2F'))).toBe(false);

    // aside latestVersion detected
    const aside = snap.tools.find((t) => t.id === 'aside');
    expect(aside?.latestVersion).toBe('0.9.5');
    expect(aside?.updateAvailable).toBe(true);

    // Concurrent npm updates are serialized by per-package-manager lock
    await Promise.all([
      updateCliTool('codex', { userHome: home, env: { PATH: binDir }, execFile: mockExec, fetchImpl: mockFetch, refreshCatalog: async () => undefined }),
      updateCliTool('gemini', { userHome: home, env: { PATH: binDir }, execFile: mockExec, fetchImpl: mockFetch, refreshCatalog: async () => undefined }),
    ]);
    expect(maxConcurrentNpm).toBe(1);
  });

  it('#72 & #73 recovers corrupt DevOrgStore with backup, prunes old telemetry, matches exact accounts & turns, and guards binary files', async () => {
    const dir = await makeTempDir('ax-w1c-72-');
    // 1. Corrupt DevOrgStore backup & recovery
    const orgFile = path.join(dir, 'organize.json');
    await fs.writeFile(orgFile, '{ corrupt json !!!', 'utf8');
    const orgStore = new DevOrgStore(orgFile);
    const recovered = await orgStore.read();
    expect(recovered.folders).toEqual([]);
    const files = await fs.readdir(dir);
    expect(files.some((f) => f.startsWith('organize.json.corrupt.'))).toBe(true);

    // 2. Telemetry pruning
    const telemetry = new LocalTelemetryStore(path.join(dir, 'telemetry.db'));
    cleanups.push(() => telemetry.close());
    telemetry.recordRateLimit({
      vendor: 'claude',
      account: 'claude-cli',
      at: new Date(Date.now() - 90 * 86_400_000).toISOString(),
      fiveHour: { utilization: 0.5 },
    } as never);
    telemetry.pruneOldRecords(60);
    expect(telemetry.latestSnapshots()).toHaveLength(0);

    // 3. Usage view exact account matching + ev.turns sum
    const targetAcct = MODEL_ACCOUNTS[0]!;
    const fakeHub = {
      usage: async () => ({
        events: [
          { id: '1', at: new Date().toISOString(), host: 'local', sessionId: 's1', vendor: 'claude', model: 'claude:opus', ok: true, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.1, estKrw: 140, durationMs: 100, turns: 4, source: 'studio' },
          { id: '2', at: new Date().toISOString(), host: 'local', sessionId: 's1', vendor: 'claude', model: 'claude:opus', ok: true, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.02, estKrw: 28, durationMs: 50, source: 'studio' },
        ],
        hosts: [],
      }),
      latestRateLimits: () => [
        { vendor: targetAcct.vendor, account: targetAcct.id, status: 'allowed_warning', at: new Date().toISOString() },
      ],
    } as unknown as DevHub;

    const usageView = createUsageView(fakeHub, telemetry);
    const usageData = (await usageView.read(new URLSearchParams('period=7d'), { deviceId: 'local', deviceName: 'Mac', local: true })) as {
      totals: { turns: number };
      byVendor: Array<{ vendor: string; turns: number }>;
      byAccount: Array<{ account: string; vendor: string; status?: string }>;
    };
    expect(usageData.totals.turns).toBe(5); // 4 + (undefined ?? 1)
    expect(usageData.byVendor[0]?.turns).toBe(5);
    const matchedAcct = usageData.byAccount.find((a) => a.account === targetAcct.id);
    const otherSameVendorAcct = usageData.byAccount.find((a) => a.vendor === targetAcct.vendor && a.account !== targetAcct.id);
    expect(matchedAcct?.status).toBe('allowed_warning');
    if (otherSameVendorAcct) {
      expect(otherSameVendorAcct.status).toBeUndefined();
    }

    // 4. Files view binary guard
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const filesView = createFilesView({ userHome: dir, extraRoots: [dir], openTokens: new Map() });
    const binRead = await filesView.read(
      new URLSearchParams({ repo: repoDir, path: 'image.png' }),
      { deviceId: 'local', deviceName: 'Mac', local: true },
    );
    expect(binRead.binary).toBe(true);
    expect(binRead.content).toBeUndefined();
  });
});
