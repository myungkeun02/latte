import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DevHub, LocalDevService } from '@ax-devstudio/core';
import {
  AppDeviceStore,
  clientIpOf,
  createDaemonServer,
  DevOrgStore,
  isHttpsRequest,
  LocalTelemetryStore,
  runDoctor,
} from '../src/index.js';
import type http from 'node:http';

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startHarness(opts: {
  axHome?: string;
  userHome?: string;
  extraRoots?: string[];
  rateLimits?: { authWindowMs?: number; authMaxFailures?: number; pairWindowMs?: number; pairMaxAttempts?: number };
} = {}) {
  const userHome = opts.userHome ?? (await makeTempDir('latte-user-'));
  const axHome = opts.axHome ?? (await makeTempDir('latte-home-'));
  await fs.mkdir(axHome, { recursive: true });
  const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
  const devOrg = new DevOrgStore(path.join(axHome, 'organize.json'));
  const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
  const local = new LocalDevService({ axHome, userHome, hostId: 'local', persistCache: false });
  const hub = new DevHub({ local, localLabel: 'Test Host' });
  const localToken = 'local-test-token-123456';

  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    hub,
    devices,
    devOrg,
    telemetry,
    localToken,
    userHome,
    extraRoots: opts.extraRoots,
    rateLimits: opts.rateLimits,
  });
  const addr = await daemon.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    await daemon.close();
    await hub.close();
    telemetry.close();
  });

  return { axHome, userHome, devices, devOrg, telemetry, local, hub, localToken, daemon, addr, baseUrl };
}

describe('daemon reliability & security regressions', () => {
  it('runDoctor opens LocalDevService read-only, preserves live-turns.json, and closes owned hub', async () => {
    const studioHome = await makeTempDir('latte-doctor-home-');
    const userHome = await makeTempDir('latte-doctor-user-');
    const devDir = path.join(studioHome, 'dev-studio');
    await fs.mkdir(devDir, { recursive: true });

    const liveTurnsPath = path.join(devDir, 'live-turns.json');
    const livePayload = JSON.stringify([
      {
        sessionId: 'sess-active-1',
        turn: { id: 'turn-1', role: 'assistant', text: 'still running', status: 'running', at: new Date().toISOString() },
      },
    ]);
    await fs.writeFile(liveTurnsPath, livePayload, 'utf8');

    const stopPollerSpy = vi.spyOn(LocalDevService.prototype, 'stopAgyQuotaPoller');
    const stopHubSpy = vi.spyOn(DevHub.prototype, 'stopPollers');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const report = await runDoctor({
      axHome: studioHome,
      userHome,
      scanSessions: true,
      exec: async () => ({ code: 127, stdout: '', stderr: '', timedOut: false }),
    });

    // Wait briefly for any background recovery tasks if readOnly were not set
    await new Promise((r) => setTimeout(r, 60));

    expect(report.ok).toBe(true);
    expect(report.studioHome).toBe(studioHome);
    expect(await fs.readFile(liveTurnsPath, 'utf8')).toBe(livePayload);
    expect(stopHubSpy).toHaveBeenCalledTimes(1);
    expect(stopPollerSpy).toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    await expect(fs.access(path.join(devDir, 'scan-cache.json'))).rejects.toThrow();
  });

  it('GET /m/v1/app/doctor reuses running hub, preserves live-turns.json, and reports daemon studioHome', async () => {
    const { axHome, baseUrl, localToken, hub } = await startHarness();
    const devDir = path.join(axHome, 'dev-studio');
    await fs.mkdir(devDir, { recursive: true });
    const liveTurnsPath = path.join(devDir, 'live-turns.json');
    const livePayload = JSON.stringify([
      {
        sessionId: 'sess-live-2',
        turn: { id: 'turn-2', role: 'assistant', text: 'in progress', status: 'running', at: new Date().toISOString() },
      },
    ]);
    await fs.writeFile(liveTurnsPath, livePayload, 'utf8');

    const listSpy = vi.spyOn(hub, 'list');
    const res = await fetch(`${baseUrl}/m/v1/app/doctor`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; report: { studioHome: string } };
    expect(body.ok).toBe(true);
    expect(body.report.studioHome).toBe(axHome);
    expect(listSpy).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 60));
    expect(await fs.readFile(liveTurnsPath, 'utf8')).toBe(livePayload);
  });

  it('blocks auth rate-limit bypass via spoofed cf-connecting-ip and leftmost x-forwarded-for', async () => {
    const { baseUrl } = await startHarness({
      rateLimits: { authMaxFailures: 2, authWindowMs: 60_000 },
    });

    // Spoofed CF-Connecting-IP + rotating leftmost X-Forwarded-For, same real rightmost client IP (203.0.113.50)
    const r1 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: {
        Authorization: 'Bearer invalid-1',
        'X-Forwarded-For': '198.51.100.1, 203.0.113.50',
        'CF-Connecting-IP': '192.0.2.1',
      },
    });
    expect(r1.status).toBe(401);

    const r2 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: {
        Authorization: 'Bearer invalid-2',
        'X-Forwarded-For': '198.51.100.2, 203.0.113.50, 127.0.0.1',
        'CF-Connecting-IP': '192.0.2.2',
      },
    });
    expect(r2.status).toBe(401);

    const r3 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: {
        Authorization: 'Bearer invalid-3',
        'X-Forwarded-For': '198.51.100.3, 203.0.113.50',
        'CF-Connecting-IP': '192.0.2.3',
      },
    });
    expect(r3.status).toBe(429);

    // CF-Connecting-IP alone without X-Forwarded-For must not bypass loopback rate-limiting
    const c1 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: { Authorization: 'Bearer invalid-4', 'CF-Connecting-IP': '192.0.2.40' },
    });
    expect(c1.status).toBe(401);
    const c2 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: { Authorization: 'Bearer invalid-5', 'CF-Connecting-IP': '192.0.2.41' },
    });
    expect(c2.status).toBe(401);
    const c3 = await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: { Authorization: 'Bearer invalid-6', 'CF-Connecting-IP': '192.0.2.42' },
    });
    expect(c3.status).toBe(429);
  });

  it('does not mark web proxy cookies Secure solely because cf-connecting-ip is present', async () => {
    const { baseUrl, localToken, hub } = await startHarness();
    vi.spyOn(hub, 'web').mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<h1>ok</h1>'),
    });

    const spoofedRes = await fetch(`${baseUrl}/m/v1/app/dev/web/local/3000/`, {
      headers: {
        Authorization: `Bearer ${localToken}`,
        'CF-Connecting-IP': '203.0.113.9',
      },
    });
    expect(spoofedRes.status).toBe(200);
    const spoofedCookie = spoofedRes.headers.get('set-cookie') ?? '';
    expect(spoofedCookie).toContain('ax_web=');
    expect(spoofedCookie).not.toContain('Secure');

    const httpsRes = await fetch(`${baseUrl}/m/v1/app/dev/web/local/3000/`, {
      headers: {
        Authorization: `Bearer ${localToken}`,
        'X-Forwarded-Proto': 'https',
      },
    });
    expect(httpsRes.status).toBe(200);
    const httpsCookie = httpsRes.headers.get('set-cookie') ?? '';
    expect(httpsCookie).toContain('ax_web=');
    expect(httpsCookie).toContain('Secure');
  });

  it('deletes openFiles tokens belonging to a revoked device while keeping other tokens intact', async () => {
    const extraDir = await makeTempDir('latte-openfiles-root-');
    const sampleFile = path.join(extraDir, 'hello.txt');
    await fs.writeFile(sampleFile, 'hello world', 'utf8');

    const { baseUrl, localToken, devices } = await startHarness({ extraRoots: [extraDir] });

    const pairing = await devices.createPairing({ name: 'Revoked iPhone', platform: 'ios' });
    const exchanged = await devices.exchange(pairing.nonce, pairing.code);
    if (exchanged.status !== 'ok') throw new Error('pairing failed');

    const openForDevice = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${exchanged.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: sampleFile }),
    });
    expect(openForDevice.status).toBe(200);
    const deviceFileUrl = ((await openForDevice.json()) as { data: { url: string } }).data.url;

    const openForLocal = await fetch(`${baseUrl}/m/v1/app/views/files/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: sampleFile }),
    });
    expect(openForLocal.status).toBe(200);
    const localFileUrl = ((await openForLocal.json()) as { data: { url: string } }).data.url;

    // Before revoke: token exists, so local caller gets 403 (belongs to device, not missing)
    const beforeRevoke = await fetch(`${baseUrl}/m/v1/app/${deviceFileUrl}`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(beforeRevoke.status).toBe(403);

    // Revoke device
    await devices.revoke(exchanged.device.id);

    // After revoke: device's openFiles token must be deleted (404 not_found), while local token still works (200)
    const afterRevoke = await fetch(`${baseUrl}/m/v1/app/${deviceFileUrl}`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(afterRevoke.status).toBe(404);

    const localStillWorks = await fetch(`${baseUrl}/m/v1/app/${localFileUrl}`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(localStillWorks.status).toBe(200);
    expect(await localStillWorks.text()).toBe('hello world');
  });

  it('serves media from default ~/.ax-devstudio/dev-studio/{generated,screenshots} while blocking secrets and symlink escapes', async () => {
    const userHome = await makeTempDir('latte-media-user-');
    const studioHome = path.join(userHome, '.ax-devstudio');
    const generatedDir = path.join(studioHome, 'dev-studio', 'generated');
    const nestedGenDir = path.join(generatedDir, '2027-01-01');
    const screenshotsDir = path.join(studioHome, 'dev-studio', 'screenshots');
    await fs.mkdir(nestedGenDir, { recursive: true });
    await fs.mkdir(screenshotsDir, { recursive: true });
    await fs.mkdir(path.join(generatedDir, '.ssh'), { recursive: true });
    await fs.mkdir(path.join(generatedDir, 'nested', '.ax-devstudio'), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const genImg = path.join(generatedDir, 'hero.png');
    const nestedImg = path.join(nestedGenDir, 'nested.png');
    const shotImg = path.join(screenshotsDir, 'screen.png');
    await fs.writeFile(genImg, pngBytes);
    await fs.writeFile(nestedImg, pngBytes);
    await fs.writeFile(shotImg, pngBytes);

    // Studio secrets outside media roots
    const devicesPath = path.join(studioHome, 'devices.json');
    const relayPath = path.join(studioHome, 'relay.json');
    const localTokenPath = path.join(studioHome, 'local.token');
    await fs.writeFile(devicesPath, JSON.stringify({ v: 1, devices: [], pairings: [] }), 'utf8');
    await fs.writeFile(relayPath, JSON.stringify({ machineSecret: 'top-secret' }), 'utf8');
    await fs.writeFile(localTokenPath, 'secret-local-token', 'utf8');

    // Secret files placed inside generated/
    const envInside = path.join(generatedDir, '.env');
    const keyInside = path.join(generatedDir, 'private.key');
    const sshKeyInside = path.join(generatedDir, '.ssh', 'id_rsa');
    const sshConfigInside = path.join(generatedDir, '.ssh', 'config');
    const nestedStudioSecret = path.join(generatedDir, 'nested', '.ax-devstudio', 'secret.txt');
    const copiedDevices = path.join(generatedDir, 'devices.json');
    const copiedRelay = path.join(generatedDir, 'relay.json');
    const copiedToken = path.join(generatedDir, 'local.token');
    await fs.writeFile(envInside, 'SECRET=1', 'utf8');
    await fs.writeFile(keyInside, 'PRIVATE KEY', 'utf8');
    await fs.writeFile(sshKeyInside, 'SSH PRIVATE KEY', 'utf8');
    await fs.writeFile(sshConfigInside, 'Host *', 'utf8');
    await fs.writeFile(nestedStudioSecret, 'nested secret', 'utf8');
    await fs.writeFile(copiedDevices, '{}', 'utf8');
    await fs.writeFile(copiedRelay, '{}', 'utf8');
    await fs.writeFile(copiedToken, 'tok', 'utf8');

    // Symlink escapes from media roots to studio secrets
    const symDevices = path.join(generatedDir, 'escape-devices.png');
    const symToken = path.join(generatedDir, 'escape-token.png');
    const symRelay = path.join(screenshotsDir, 'escape-relay.png');
    await fs.symlink(devicesPath, symDevices);
    await fs.symlink(localTokenPath, symToken);
    await fs.symlink(relayPath, symRelay);

    const { baseUrl, localToken } = await startHarness({ axHome: studioHome, userHome });
    const headers = { Authorization: `Bearer ${localToken}` };

    // Valid generated & screenshot files (absolute & ~/ forms) succeed with 200
    for (const allowedPath of [
      genImg,
      nestedImg,
      shotImg,
      '~/.ax-devstudio/dev-studio/generated/hero.png',
      '~/.ax-devstudio/dev-studio/screenshots/screen.png',
    ]) {
      const res = await fetch(`${baseUrl}/m/v1/app/files/read?path=${encodeURIComponent(allowedPath)}`, { headers });
      expect(res.status, `expected 200 for ${allowedPath}`).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(pngBytes);
    }

    // Secrets & symlink escapes remain strictly blocked with 403
    for (const blockedPath of [
      devicesPath,
      relayPath,
      localTokenPath,
      envInside,
      keyInside,
      sshKeyInside,
      sshConfigInside,
      nestedStudioSecret,
      copiedDevices,
      copiedRelay,
      copiedToken,
      symDevices,
      symToken,
      symRelay,
    ]) {
      const res = await fetch(`${baseUrl}/m/v1/app/files/read?path=${encodeURIComponent(blockedPath)}`, { headers });
      expect(res.status, `expected 403 for ${blockedPath}`).toBe(403);
    }
  });

  it('flushes HTTP 408 JSON response cleanly before destroying timed-out request socket', async () => {
    const { daemon, addr, localToken } = await startHarness();
    let resFinishedBeforeDestroy: boolean | undefined;
    // Shorten idle timeout on incoming requests so handleRequest's 408 handler fires quickly
    daemon.server.on('request', (req, res) => {
      let finished = false;
      res.once('finish', () => {
        finished = true;
      });
      const origDestroy = req.destroy.bind(req);
      req.destroy = ((err?: Error) => {
        if (resFinishedBeforeDestroy === undefined) resFinishedBeforeDestroy = finished;
        return origDestroy(err);
      }) as typeof req.destroy;
      req.setTimeout(50);
    });

    const rawResponse = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      const socket = net.connect({ host: '127.0.0.1', port: addr.port }, () => {
        socket.write(
          [
            'POST /m/v1/app/settings HTTP/1.1',
            `Host: 127.0.0.1:${addr.port}`,
            `Authorization: Bearer ${localToken}`,
            'Content-Type: application/json',
            'Content-Length: 100',
            '',
            '{',
          ].join('\r\n'),
        );
      });
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('error', () => undefined);
      socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

    expect(resFinishedBeforeDestroy).toBe(true);
    expect(rawResponse).toContain('HTTP/1.1 408');
    const bodyIdx = rawResponse.indexOf('\r\n\r\n');
    expect(bodyIdx).toBeGreaterThan(0);
    const parsed = JSON.parse(rawResponse.slice(bodyIdx + 4)) as { ok: boolean; error: string };
    expect(parsed).toEqual({ ok: false, error: 'request_timeout' });
  });

  it('clientIpOf and isHttpsRequest handle IPv6, IPv4-mapped IPv6, invalid XFF, non-loopback remotes, and ts.net hosts', () => {
    const mkReq = (remoteAddress: string, headers: http.IncomingHttpHeaders): http.IncomingMessage =>
      ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

    expect(clientIpOf(mkReq('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 203.0.113.42, 127.0.0.1' }))).toBe('203.0.113.42');
    expect(clientIpOf(mkReq('::ffff:127.0.0.1', { 'x-forwarded-for': 'bad-ip, ::ffff:198.51.100.7, ::1' }))).toBe('198.51.100.7');
    expect(clientIpOf(mkReq('::1', { 'x-forwarded-for': '2001:db8::1, not-an-ip' }))).toBe('2001:db8::1');
    expect(clientIpOf(mkReq('127.0.0.1', { 'x-forwarded-for': '127.0.0.1, ::1', 'cf-connecting-ip': '198.51.100.9' }))).toBe('127.0.0.1');
    expect(clientIpOf(mkReq('192.168.1.50', { 'x-forwarded-for': '203.0.113.1', 'cf-connecting-ip': '203.0.113.2' }))).toBe('192.168.1.50');

    expect(isHttpsRequest(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' }))).toBe(false);
    expect(isHttpsRequest(mkReq('127.0.0.1', { 'x-forwarded-proto': 'https' }))).toBe(true);
    expect(isHttpsRequest(mkReq('127.0.0.1', { host: 'mac.tailnet.ts.net:443' }))).toBe(true);
  });
});
