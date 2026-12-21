import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DevHub, LocalDevService } from '@ax-devstudio/core';
import {
  AppDeviceStore,
  classifyTunnelCloseCode,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DevAlertMonitor,
  RelayPushClient,
  RelayTunnelClient,
  TUNNEL_CLOSE_AUTH_FAILED,
  TUNNEL_CLOSE_RATE_LIMITED,
  TUNNEL_CLOSE_REPLACED,
  TUNNEL_CONN_EPOCH_HEADER,
  type TunnelCloseRecoveryAction,
} from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Wave 5C Relay Client & Cross-Device Push Dismissal', () => {
  it('classifies tunnel WS close codes (4401 stop, 4409 epoch resync, 4429 15s cooldown, others backoff)', () => {
    expect(classifyTunnelCloseCode(TUNNEL_CLOSE_AUTH_FAILED)).toEqual({
      action: 'stop_auth_failed',
      code: 4401,
    });
    expect(classifyTunnelCloseCode(TUNNEL_CLOSE_REPLACED)).toEqual({
      action: 'resync_epoch_backoff',
      code: 4409,
    });
    expect(classifyTunnelCloseCode(TUNNEL_CLOSE_RATE_LIMITED)).toEqual({
      action: 'cooldown',
      code: 4429,
      delayMs: DEFAULT_RATE_LIMIT_COOLDOWN_MS,
    });
    expect(DEFAULT_RATE_LIMIT_COOLDOWN_MS).toBe(15_000);
    expect(classifyTunnelCloseCode(1006)).toEqual({
      action: 'backoff',
      code: 1006,
    });
  });

  it('sends monotonic x-latte-conn-epoch and handles 4401 stop, 4409 resync, and 4429 cooldown', async () => {
    // 1. 4401 -> stops reconnecting and notifies onAuthError
    {
      let attempts = 0;
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.once('listening', r));
      const port = (wss.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

      wss.on('connection', (ws) => {
        attempts++;
        ws.close(4401, 'auth_failed');
      });

      let authCode: number | undefined;
      const actions: TunnelCloseRecoveryAction[] = [];
      const client = new RelayTunnelClient({
        relayUrl: `http://127.0.0.1:${port}`,
        machineId: 'mac-auth-close',
        machineSecret: 'secret-value-1234',
        localPort: 47620,
        reconnectBaseMs: 20,
        reconnectMaxMs: 40,
        onAuthError: (code) => { authCode = code; },
        onCloseAction: (a) => actions.push(a),
      });
      client.start();
      cleanups.push(() => client.stop());

      await new Promise((r) => setTimeout(r, 140));
      expect(attempts).toBe(1);
      expect(authCode).toBe(4401);
      expect(client.authRejected).toBe(true);
      expect(actions).toEqual([{ action: 'stop_auth_failed', code: 4401 }]);
    }

    // 2. 4409 -> resyncs stale epoch strictly higher and succeeds on reconnect
    {
      const seenEpochs: number[] = [];
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.once('listening', r));
      const port = (wss.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

      const serverEpochFloor = 500;
      wss.on('connection', (ws, req) => {
        const epoch = Number(req.headers[TUNNEL_CONN_EPOCH_HEADER]);
        seenEpochs.push(epoch);
        if (epoch < serverEpochFloor) {
          ws.close(4409, 'replaced');
        }
      });

      const actions: TunnelCloseRecoveryAction[] = [];
      const client = new RelayTunnelClient({
        relayUrl: `http://127.0.0.1:${port}`,
        machineId: 'mac-epoch-resync',
        machineSecret: 'secret-value-1234',
        localPort: 47620,
        initialEpoch: 5,
        reconnectBaseMs: 20,
        reconnectMaxMs: 40,
        onCloseAction: (a) => actions.push(a),
      });
      client.start();
      cleanups.push(() => client.stop());

      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && (!client.isConnected || seenEpochs.length < 2)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(seenEpochs.length).toBeGreaterThanOrEqual(2);
      expect(seenEpochs[0]).toBe(5);
      expect(seenEpochs[1]!).toBeGreaterThan(serverEpochFloor);
      expect(client.isConnected).toBe(true);
      expect(actions[0]).toEqual({ action: 'resync_epoch_backoff', code: 4409 });
    }

    // 3. 4429 -> enforces cooldown delay before reconnecting
    {
      const connectTimes: number[] = [];
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.once('listening', r));
      const port = (wss.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

      wss.on('connection', (ws) => {
        connectTimes.push(Date.now());
        if (connectTimes.length === 1) {
          ws.close(4429, 'rate_limited');
        }
      });

      const actions: TunnelCloseRecoveryAction[] = [];
      const client = new RelayTunnelClient({
        relayUrl: `http://127.0.0.1:${port}`,
        machineId: 'mac-cooldown',
        machineSecret: 'secret-value-1234',
        localPort: 47620,
        reconnectBaseMs: 10,
        reconnectMaxMs: 20,
        rateLimitCooldownMs: 180,
        onCloseAction: (a) => actions.push(a),
      });
      client.start();
      cleanups.push(() => client.stop());

      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && connectTimes.length < 2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(connectTimes.length).toBe(2);
      expect(connectTimes[1]! - connectTimes[0]!).toBeGreaterThanOrEqual(150);
      expect(actions[0]).toEqual({ action: 'cooldown', code: 4429, delayMs: 180 });
    }
  });

  it('sends silent background dismiss push when a previously waiting DevSession clears', async () => {
    const axHome = await makeTempDir('ax-w5c-dismiss-');
    const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
    const pairing = await devices.createPairing({ name: 'iPhone 17', platform: 'ios' });
    const ex = await devices.exchange(pairing.nonce, pairing.code);
    if (ex.status !== 'ok') throw new Error('pairing failed');
    await devices.registerPush(ex.device.id, {
      token: 'e'.repeat(64),
      environment: 'production',
      topic: 'dev.axstudio.app',
    });

    const sent: Array<Record<string, unknown>> = [];
    const push = new RelayPushClient({
      relayUrl: 'https://relay.example.com',
      machineId: 'mac-w5c',
      machineSecret: 'sec-w5c',
      devices,
      fetchImpl: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, status: 200, shouldClearToken: false }), { status: 200 });
      }) as typeof fetch,
    });
    const local = new LocalDevService({ axHome, userHome: axHome, hostId: 'local' });
    const hub = new DevHub({ local, localLabel: 'Test Host' });
    const alerts = new DevAlertMonitor({
      hub,
      devices,
      push,
      hasActiveStream: () => false,
      minTurnMs: 60_000,
    });

    // 1. Session enters waiting (permission) -> pushes DEV_PERM alert
    await alerts.onSummary({
      id: 'sess-dismiss-1',
      host: 'local',
      title: 'Deploy fix',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'perm-1', kind: 'permission', title: 'Run pnpm test', count: 1 },
    } as never);

    expect(sent).toHaveLength(1);
    const alertCollapseId = String(sent[0]!.collapseId ?? '');
    expect(sent[0]!.kind).toBe('alert');
    expect(sent[0]!.category).toBe('DEV_PERM');
    expect(alertCollapseId).toMatch(/^dev-wait:/);

    // 2. Approval handled on Mac -> waiting clears while session resumes running -> sends background dismiss push
    await alerts.onSummary({
      id: 'sess-dismiss-1',
      host: 'local',
      title: 'Deploy fix',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      kind: 'background',
      collapseId: alertCollapseId,
      data: {
        action: 'dismiss',
        collapseId: alertCollapseId,
        devSession: 'sess-dismiss-1',
      },
    });

    // 3. Subsequent non-waiting updates do NOT emit duplicate dismiss pushes
    await alerts.onSummary({
      id: 'sess-dismiss-1',
      host: 'local',
      title: 'Deploy fix',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    expect(sent).toHaveLength(2);

    // 4. Waiting owner_ask followed by transition to idle also sends background dismiss push
    await alerts.onSummary({
      id: 'sess-dismiss-1',
      host: 'local',
      title: 'Deploy fix',
      model: 'claude:opus',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      waiting: { id: 'ask-2', kind: 'owner_ask', title: 'Merge PR?', count: 1 },
    } as never);
    expect(sent).toHaveLength(3);
    const askCollapseId = String(sent[2]!.collapseId ?? '');
    expect(askCollapseId).toMatch(/^dev-ask:/);

    await alerts.onSummary({
      id: 'sess-dismiss-1',
      host: 'local',
      title: 'Deploy fix',
      model: 'claude:opus',
      status: 'idle',
      lastTurnStatus: 'stopped',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never);
    expect(sent).toHaveLength(4);
    expect(sent[3]).toMatchObject({
      kind: 'background',
      collapseId: askCollapseId,
      data: {
        action: 'dismiss',
        collapseId: askCollapseId,
        devSession: 'sess-dismiss-1',
      },
    });
  });
});
