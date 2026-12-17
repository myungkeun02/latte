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
      const latteView = (await latteViewRes.json()) as { ok: boolean; events: unknown[] };
      expect(latteView.ok).toBe(true);
      expect(latteView.events.length).toBeGreaterThanOrEqual(2);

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
    } finally {
      latte.stop();
      await daemon.close();
      telemetry.close();
    }
  });
});
