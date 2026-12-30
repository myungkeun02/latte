import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDeviceStore, RelayPushClient, type AlertPushInput } from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const SAMPLE_ALERT: AlertPushInput = {
  token: 'a'.repeat(64),
  environment: 'production',
  topic: 'dev.axstudio.app',
  category: 'DEV_PERM',
  alert: { title: 'Approval needed', body: 'Run tests' },
};

async function startMockRelayServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  onRequest?: () => void,
): Promise<string> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    onRequest?.();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

describe('RelayPushClient HTTP timeout and structured error handling', () => {
  it('aborts hung HTTP push requests via AbortSignal and returns structured timeout error', async () => {
    let receivedRequest = false;
    const relayUrl = await startMockRelayServer(
      (_req, _res) => {
        // Intentionally never respond to simulate a hung relay endpoint.
      },
      () => {
        receivedRequest = true;
      },
    );

    const push = new RelayPushClient({
      relayUrl,
      machineId: 'mac-timeout-test',
      machineSecret: 'secret-token',
      httpTimeoutMs: 250,
    });

    const started = Date.now();
    const result = await push.sendAlert(SAMPLE_ALERT);
    const elapsedMs = Date.now() - started;

    expect(receivedRequest).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(result).toEqual({
      ok: false,
      status: 504,
      reason: 'http_push_timeout',
      shouldClearToken: false,
    });
  });

  it('passes an AbortSignal to custom fetchImpl and reports timeout when aborted', async () => {
    let observedSignal: AbortSignal | undefined;
    const fakeFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        observedSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      });

    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.invalid',
      machineId: 'mac-signal-test',
      machineSecret: 'secret-token',
      httpTimeoutMs: 50,
      fetchImpl: fakeFetch,
    });

    const result = await push.sendAlert(SAMPLE_ALERT);
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(true);
    expect(result).toEqual({
      ok: false,
      status: 504,
      reason: 'http_push_timeout',
      shouldClearToken: false,
    });
  });

  it('distinguishes non-2xx HTTP status codes with plain text or JSON error bodies', async () => {
    const relayUrl = await startMockRelayServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    });
    const pushPlain = new RelayPushClient({
      relayUrl,
      machineId: 'mac-502',
      machineSecret: 'secret-token',
      httpTimeoutMs: 2_000,
    });
    expect(await pushPlain.sendAlert(SAMPLE_ALERT)).toEqual({
      ok: false,
      status: 502,
      reason: 'http_502',
      shouldClearToken: false,
    });

    const pushRateLimited = new RelayPushClient({
      relayUrl: 'https://relay.example.invalid',
      machineId: 'mac-429',
      machineSecret: 'secret-token',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, error: 'rate_limited', retryAfterSec: 30 }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    expect(await pushRateLimited.sendAlert(SAMPLE_ALERT)).toEqual({
      ok: false,
      status: 429,
      reason: 'http_429:rate_limited',
      shouldClearToken: false,
      retryAfterSec: 30,
    });

    const pushMisleading = new RelayPushClient({
      relayUrl: 'https://relay.example.invalid',
      machineId: 'mac-500',
      machineSecret: 'secret-token',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, status: 500 }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const res500 = await pushMisleading.sendAlert(SAMPLE_ALERT);
    expect(res500.ok).toBe(false);
    expect(res500.status).toBe(500);
    expect(res500.reason).toBe('http_500');
  });

  it('distinguishes malformed or non-object JSON on 200 OK instead of falling back to ok=true', async () => {
    const relayUrl = await startMockRelayServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Proxy error</body></html>');
    });
    const pushHtml = new RelayPushClient({
      relayUrl,
      machineId: 'mac-bad-json',
      machineSecret: 'secret-token',
      httpTimeoutMs: 2_000,
    });
    expect(await pushHtml.sendAlert(SAMPLE_ALERT)).toEqual({
      ok: false,
      status: 502,
      reason: 'invalid_json_response',
      shouldClearToken: false,
    });

    const pushArray = new RelayPushClient({
      relayUrl: 'https://relay.example.invalid',
      machineId: 'mac-array-json',
      machineSecret: 'secret-token',
      fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
    });
    expect(await pushArray.sendAlert(SAMPLE_ALERT)).toEqual({
      ok: false,
      status: 502,
      reason: 'invalid_json_response',
      shouldClearToken: false,
    });
  });

  it('handles happy path and APNs 410 token-clearing responses over local HTTP', async () => {
    let seenAuth = '';
    let seenMachineId = '';
    const relayUrl = await startMockRelayServer((req, res, body) => {
      seenAuth = String(req.headers.authorization ?? '');
      seenMachineId = String(req.headers['x-machine-id'] ?? '');
      const parsed = JSON.parse(body) as { token?: string };
      if (parsed.token === 'b'.repeat(64)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, status: 410, reason: 'Unregistered', shouldClearToken: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 200, shouldClearToken: false, apnsId: 'apns-ok-1' }));
    });

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-push-ok-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined));
    const devices = new AppDeviceStore({ file: path.join(tmpDir, 'devices.json') });
    const pairing = await devices.createPairing({ name: 'Test Phone', platform: 'ios' });
    const exchanged = await devices.exchange(pairing.nonce, pairing.code);
    if (exchanged.status !== 'ok') throw new Error('pairing failed');
    await devices.registerPush(exchanged.device.id, {
      token: 'b'.repeat(64),
      environment: 'production',
      topic: 'dev.axstudio.app',
    });

    const push = new RelayPushClient({
      relayUrl,
      machineId: 'mac-happy',
      machineSecret: 'secret-happy',
      devices,
      httpTimeoutMs: 2_000,
    });

    const okRes = await push.sendAlert(SAMPLE_ALERT);
    expect(seenAuth).toBe('Bearer secret-happy');
    expect(seenMachineId).toBe('mac-happy');
    expect(okRes).toEqual({
      ok: true,
      status: 200,
      shouldClearToken: false,
      apnsId: 'apns-ok-1',
    });

    const goneRes = await push.sendAlert({ ...SAMPLE_ALERT, token: 'b'.repeat(64) }, exchanged.device.id);
    expect(goneRes).toEqual({
      ok: false,
      status: 410,
      reason: 'Unregistered',
      shouldClearToken: true,
    });
    const refreshed = await devices.byId(exchanged.device.id);
    expect(refreshed?.push).toBeUndefined();
  });

  it('returns structured network error when fetch rejects', async () => {
    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.invalid',
      machineId: 'mac-net-err',
      machineSecret: 'secret-token',
      fetchImpl: (async () => {
        throw new TypeError('connection refused');
      }) as typeof fetch,
    });
    const res = await push.sendAlert(SAMPLE_ALERT);
    expect(res).toEqual({
      ok: false,
      status: 503,
      reason: 'http_push_error:connection refused',
      shouldClearToken: false,
    });
  });
});
