/**
 * End-to-end integration test verifying `@ax-devstudio/core` + `@ax-devstudio/latte`
 * + `@ax-devstudio/daemon` wired together through `createHubLatteBridge` & `createDaemonServer`.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AttentionStore, DevHub, DevProjectStore, LocalDevService } from '@ax-devstudio/core';
import { createLatteHttpHandler, LatteService, type LlmExecutor } from '@ax-devstudio/latte';
import {
  AppDeviceStore,
  buildRelayPublicUrl,
  createDaemonServer,
  createHubLatteBridge,
  DevOrgStore,
  LocalTelemetryStore,
} from '../src/index.js';

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-devstudio-e2e-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Daemon + Core + Dev-Latte E2E integration', () => {
  it('builds subdomain relay URLs for domains and path URLs for localhost/IP', () => {
    expect(buildRelayPublicUrl('https://relay.axstudio.dev', 'Studio_Mac')).toBe(
      'https://studio-mac.relay.axstudio.dev',
    );
    expect(buildRelayPublicUrl('http://127.0.0.1:8787', 'mac-1')).toBe('http://127.0.0.1:8787/r/mac-1');
    expect(buildRelayPublicUrl('http://localhost:8787', 'mac-1')).toBe('http://localhost:8787/r/mac-1');
  });

  it('supports local pairing creation, doctor check, Dev-Latte chat, and inline LatteAsk over HTTP', async () => {
    const home = await makeTempDir();
    const devices = new AppDeviceStore({ file: path.join(home, 'devices.json') });
    const devOrg = new DevOrgStore(path.join(home, 'dev-studio', 'organize.json'));
    const telemetry = new LocalTelemetryStore(path.join(home, 'telemetry.db'));
    const projectStore = new DevProjectStore(path.join(home, 'dev-studio', 'projects.json'), { seedIfMissing: false });
    const attentionStore = new AttentionStore(path.join(home, 'dev-studio', 'attention-state.json'));

    const localService = new LocalDevService({
      axHome: home,
      userHome: home,
      hostId: 'local-e2e',
      projectStore,
    });
    const hub = new DevHub({
      local: localService,
      localLabel: 'Local Test Mac',
      attentionStore,
      projectStore,
    });

    const mockLlm: LlmExecutor = {
      async complete(req) {
        if (req.prompt.includes('inline_ask') || req.system?.includes('LatteAsk') || req.prompt.includes('diff')) {
          return {
            text: 'No regressions detected in `src/auth/jwt.ts:42`; token expiry check looks solid.',
            model: 'mock:opus',
            vendor: 'claude',
          };
        }
        return {
          text: JSON.stringify({
            summary: 'All hosts are online and 0 sessions require attention.',
            sections: [],
            nextActions: ['Open Dev Studio'],
          }),
          model: 'mock:opus',
          vendor: 'claude',
        };
      },
    };

    const bridge = createHubLatteBridge({
      hub,
      telemetry,
      projectStore,
      localHostId: 'local-e2e',
      userHome: home,
    });
    const latte = new LatteService({
      dataDir: home,
      bridge,
      llm: mockLlm,
    });
    latte.start();

    const localToken = 'e2e-local-secret-token-123456';
    const daemon = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      hub,
      devices,
      devOrg,
      telemetry,
      localToken,
      publicUrl: 'https://local-e2e.relay.axstudio.dev',
      userHome: home,
      latteRouter: createLatteHttpHandler(latte),
      getLastSeq: () => latte.store.getLatestSeq(),
      getRelayStatus: () => ({
        relayUrl: 'https://relay.axstudio.dev',
        publicUrl: 'https://local-e2e.relay.axstudio.dev',
        connected: true,
      }),
    });
    const addr = await daemon.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Local Mac creates a QR pairing link over HTTP
      const pairCreateRes = await fetch(`${base}/m/v1/app/pairing/create`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${localToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Test iPhone', platform: 'ios' }),
      });
      expect(pairCreateRes.status).toBe(200);
      const pairCreate = (await pairCreateRes.json()) as {
        ok: boolean;
        pairUrl: string;
        nonce: string;
        code: string;
      };
      expect(pairCreate.ok).toBe(true);
      expect(pairCreate.pairUrl.startsWith('axstudio://pair?')).toBe(true);

      // 2. iPhone exchanges 6-digit code for a device token
      const exchangeRes = await fetch(`${base}/m/p/${pairCreate.nonce}/app`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCreate.code }),
      });
      expect(exchangeRes.status).toBe(200);
      const paired = (await exchangeRes.json()) as { ok: boolean; token: string; baseUrl: string };
      expect(paired.ok).toBe(true);
      expect(paired.baseUrl).toBe('https://local-e2e.relay.axstudio.dev');

      // 3. Doctor endpoint (local-only) works for localToken and rejects paired remote device
      const docLocal = await fetch(`${base}/m/v1/app/doctor?scan=0`, {
        headers: { Authorization: `Bearer ${localToken}` },
      });
      expect(docLocal.status).toBe(200);
      const docRemote = await fetch(`${base}/m/v1/app/doctor?scan=0`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(docRemote.status).toBe(403);

      // 4. Capabilities advertises latte & latte-ask
      const capRes = await fetch(`${base}/m/v1/app/capabilities`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const caps = (await capRes.json()) as { features: string[] };
      expect(caps.features).toContain('latte');
      expect(caps.features).toContain('latte-ask');
      expect(caps.features).toContain('pty');

      // 5. Paired iPhone sends a Dev-Latte control-tower message
      const msgRes = await fetch(`${base}/m/v1/app/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${paired.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: '현재 세션 상태 알려줘' }),
      });
      expect(msgRes.status).toBe(200);

      const latteViewRes = await fetch(`${base}/m/v1/app/views/latte`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(latteViewRes.status).toBe(200);
      const latteView = (await latteViewRes.json()) as { ok: boolean; data: { events: unknown[]; latestSeq: number } };
      expect(latteView.ok).toBe(true);
      expect(latteView.data.events.length).toBeGreaterThanOrEqual(2);

      // 5b. Verify real status.lastSeq + relay metadata + Latte /events, /views/channels, /views/approvals, /views/bots, /read
      const statusRes = await fetch(`${base}/m/v1/app/status`, {
        headers: { Authorization: `Bearer ${paired.token}`, 'X-App-Platform': 'ios' },
      });
      const status = (await statusRes.json()) as {
        ok: boolean;
        lastSeq: number;
        publicUrl: string;
        relayUrl: string;
        relayConnected: boolean;
      };
      expect(status.ok).toBe(true);
      expect(status.lastSeq).toBe(latteView.data.latestSeq);
      expect(status.lastSeq).toBeGreaterThanOrEqual(2);
      expect(status.publicUrl).toBe('https://local-e2e.relay.axstudio.dev');
      expect(status.relayUrl).toBe('https://relay.axstudio.dev');
      expect(status.relayConnected).toBe(true);

      const eventsRes = await fetch(`${base}/m/v1/app/events?after=0&limit=50`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const eventsPage = (await eventsRes.json()) as { ok: boolean; events: unknown[]; hasMore: boolean; lastSeq: number };
      expect(eventsPage.ok).toBe(true);
      expect(eventsPage.events.length).toBeGreaterThanOrEqual(2);
      expect(eventsPage.lastSeq).toBe(status.lastSeq);

      const channelsRes = await fetch(`${base}/m/v1/app/views/channels`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const channels = (await channelsRes.json()) as { ok: boolean; data: { channels: Array<{ id: string }> } };
      expect(channels.ok).toBe(true);
      expect(channels.data.channels[0]?.id).toBe('');

      const approvalsRes = await fetch(`${base}/m/v1/app/views/approvals`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const approvals = (await approvalsRes.json()) as { ok: boolean; data: { cards: unknown[]; open: unknown[]; closed: unknown[] } };
      expect(approvals.ok).toBe(true);
      expect(Array.isArray(approvals.data.cards)).toBe(true);
      expect(Array.isArray(approvals.data.open)).toBe(true);
      expect(Array.isArray(approvals.data.closed)).toBe(true);

      const botsRes = await fetch(`${base}/m/v1/app/views/bots`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const bots = (await botsRes.json()) as { ok: boolean; data: { bots: unknown[]; triggers: unknown[] } };
      expect(bots.ok).toBe(true);
      expect(bots.data.bots).toEqual([]);
      expect(bots.data.triggers).toEqual([]);

      const readRes = await fetch(`${base}/m/v1/app/read`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: '', upTo: status.lastSeq }),
      });
      expect(readRes.status).toBe(200);
      expect(((await readRes.json()) as { ok: boolean }).ok).toBe(true);

      // 6. Inline LatteAsk with Diff context
      const askRes = await fetch(`${base}/m/v1/app/latte/ask`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${paired.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          question: '이 diff에 사이드이펙트 없어?',
          context: 'diff --git a/src/auth/jwt.ts b/src/auth/jwt.ts\n+if (exp < now) throw new Error("expired");',
          kind: 'diff',
        }),
      });
      expect(askRes.status).toBe(200);
      const askStarted = (await askRes.json()) as { ok: boolean; id: string };
      expect(askStarted.id).toBeTruthy();

      const askPoll = await fetch(`${base}/m/v1/app/latte/ask/${askStarted.id}?wait=5`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(askPoll.status).toBe(200);
      const askDone = (await askPoll.json()) as {
        state: string;
        text?: string;
      };
      expect(askDone.state).toBe('done');
      expect(askDone.text).toContain('src/auth/jwt.ts:42');

      // 7. Live comparison of real daemon HTTP responses against shared golden daemon-contracts.json
      const liveContracts: Record<string, unknown> = {
        'views/devstudio': await (
          await fetch(`${base}/m/v1/app/views/devstudio`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        'views/devorg': await (
          await fetch(`${base}/m/v1/app/views/devorg`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        'views/devices': await (
          await fetch(`${base}/m/v1/app/views/devices`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        'views/usage': await (
          await fetch(`${base}/m/v1/app/views/usage?period=7d`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        'views/approvals': await (
          await fetch(`${base}/m/v1/app/views/approvals`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        'views/channels': await (
          await fetch(`${base}/m/v1/app/views/channels`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        events: await (
          await fetch(`${base}/m/v1/app/events`, { headers: { Authorization: `Bearer ${paired.token}` } })
        ).json(),
        status: await (
          await fetch(`${base}/m/v1/app/status`, { headers: { Authorization: `Bearer ${paired.token}`, 'X-App-Platform': 'ios' } })
        ).json(),
        'pairing/create': pairCreate,
      };

      const fixturePath = path.resolve(import.meta.dirname, 'fixtures', 'daemon-contracts.json');
      const fixture = JSON.parse(await fs.readFile(fixturePath, 'utf8')) as Record<string, Record<string, unknown>>;

      const assertShapeMatches = (live: unknown, golden: unknown, label: string) => {
        if (golden === null || golden === undefined) return;
        if (Array.isArray(golden)) {
          expect(Array.isArray(live), `${label} should be array`).toBe(true);
          const liveArr = live as unknown[];
          if (golden.length > 0 && liveArr.length > 0) {
            for (let i = 0; i < liveArr.length; i++) {
              assertShapeMatches(liveArr[i], golden[0], `${label}[${i}]`);
            }
          }
          return;
        }
        if (typeof golden === 'object') {
          expect(typeof live === 'object' && live !== null && !Array.isArray(live), `${label} should be object`).toBe(true);
          const lObj = live as Record<string, unknown>;
          for (const [k, v] of Object.entries(golden as Record<string, unknown>)) {
            if (k === 'relayUrl' || k === 'relayConnected' || k === 'appVersion' || k === 'author' || k === 'lastAuthor' || k === 'preview') continue; // optional fields
            expect(k in lObj, `Live response missing golden key ${label}.${k}`).toBe(true);
            assertShapeMatches(lObj[k], v, `${label}.${k}`);
          }
          return;
        }
        expect(typeof live, `${label} type mismatch`).toBe(typeof golden);
      };

      for (const [key, liveVal] of Object.entries(liveContracts)) {
        expect(fixture[key], `Missing golden fixture key ${key}`).toBeDefined();
        assertShapeMatches(liveVal, fixture[key], key);
      }
    } finally {
      latte.stop();
      await daemon.close();
      telemetry.close();
    }
  });
});
