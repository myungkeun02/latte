import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createApnsService,
  shouldClearApnsToken,
  type ApnsRawRequest,
} from '../src/apns.js';

describe('ApnsService', () => {
  it('signs valid ES256 IEEE-P1363 JWTs, caches for 50 min, and sends alert + liveactivity payloads', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    let nowMs = 1_750_000_000_000;
    const captured: ApnsRawRequest[] = [];

    const apns = createApnsService({
      bundleId: 'dev.axstudio.app',
      teamId: 'TEAM123456',
      keyId: 'KEYID12345',
      keyPem: privatePem,
      now: () => new Date(nowMs),
      transport: {
        async send(req) {
          captured.push(req);
          return { status: 200, apnsId: 'apns-uuid-1' };
        },
      },
    });

    expect(apns.mode).toBe('live');

    const alertRes = await apns.sendPush({
      kind: 'alert',
      token: 'abcdef0123456789abcdef0123456789',
      environment: 'production',
      priority: 10,
      collapseId: 'perm-req-42',
      category: 'DEV_PERM',
      interruptionLevel: 'time-sensitive',
      alert: {
        title: 'Permission Required',
        subtitle: 'Claude Code',
        body: 'Allow running git status?',
      },
      data: {
        sessionId: 'sess-1',
        aps: 'must-not-override',
      },
    });

    expect(alertRes).toEqual({
      ok: true,
      status: 200,
      shouldClearToken: false,
      apnsId: 'apns-uuid-1',
    });

    const req1 = captured[0]!;
    expect(req1.host).toBe('api.push.apple.com');
    expect(req1.headers['apns-topic']).toBe('dev.axstudio.app');
    expect(req1.headers['apns-push-type']).toBe('alert');
    expect(req1.headers['apns-priority']).toBe('10');
    expect(req1.headers['apns-collapse-id']).toBe('perm-req-42');

    // Verify ES256 JWT structure and cryptographic signature
    const authHeader = req1.headers.authorization!;
    expect(authHeader.startsWith('bearer ')).toBe(true);
    const jwt1 = authHeader.slice('bearer '.length);
    const [hB64, pB64, sigB64] = jwt1.split('.');
    expect(hB64 && pB64 && sigB64).toBeTruthy();

    const headerObj = JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const claimsObj = JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(headerObj).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(claimsObj).toEqual({ iss: 'TEAM123456', iat: Math.floor(nowMs / 1_000) });

    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${hB64}.${pB64}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sigB64!, 'base64url'),
    );
    expect(verified).toBe(true);

    const parsedBody1 = JSON.parse(req1.body) as {
      sessionId: string;
      aps: Record<string, unknown>;
    };
    expect(parsedBody1.sessionId).toBe('sess-1');
    expect(parsedBody1.aps).toMatchObject({
      category: 'DEV_PERM',
      'interruption-level': 'time-sensitive',
      alert: {
        title: 'Permission Required',
        subtitle: 'Claude Code',
        body: 'Allow running git status?',
      },
    });

    // Live Activity push 10 minutes later reuses cached JWT and targets sandbox when environment=development
    nowMs += 10 * 60_000;
    const laRes = await apns.sendPush({
      kind: 'liveactivity',
      token: 'la-token-0123456789abcdef',
      environment: 'development',
      event: 'update',
      staleDate: Math.floor(nowMs / 1_000) + 300,
      contentState: {
        status: 'running',
        activeAgents: 3,
      },
    });

    expect(laRes.ok).toBe(true);
    const req2 = captured[1]!;
    expect(req2.host).toBe('api.sandbox.push.apple.com');
    expect(req2.headers['apns-topic']).toBe('dev.axstudio.app.push-type.liveactivity');
    expect(req2.headers['apns-push-type']).toBe('liveactivity');
    expect(req2.headers.authorization).toBe(authHeader); // Cached JWT reused!

    const parsedBody2 = JSON.parse(req2.body) as { aps: Record<string, unknown> };
    expect(parsedBody2.aps).toMatchObject({
      event: 'update',
      'content-state': { status: 'running', activeAgents: 3 },
      'stale-date': Math.floor(nowMs / 1_000) + 300,
    });

    // After 51 minutes total, JWT rotates cleanly
    nowMs += 41 * 60_000;
    await apns.sendPush({
      kind: 'liveactivity',
      token: 'la-token-0123456789abcdef',
      environment: 'development',
      event: 'end',
      dismissalDate: Math.floor(nowMs / 1_000) + 60,
      contentState: { status: 'done', activeAgents: 0 },
    });
    expect(captured[2]!.headers.authorization).not.toBe(authHeader);

    apns.close();
  });

  it('strictly rejects mismatched topics and flags shouldClearToken on 410 & bad-token 400s', async () => {
    const apns = createApnsService({
      bundleId: 'dev.axstudio.app',
      dryRun: true,
    });

    expect(apns.mode).toBe('dry-run');

    const badAlertTopic = await apns.sendPush({
      kind: 'alert',
      token: 'token-12345678',
      environment: 'production',
      topic: 'com.evil.otherapp',
      alert: { title: 'Hi', body: 'Test' },
    });
    expect(badAlertTopic).toEqual({
      ok: false,
      status: 403,
      reason: 'InvalidTopic',
      shouldClearToken: false,
    });

    const badLaTopic = await apns.sendPush({
      kind: 'liveactivity',
      token: 'token-12345678',
      environment: 'production',
      topic: 'dev.axstudio.app',
      event: 'update',
      contentState: { step: 1 },
    });
    expect(badLaTopic.status).toBe(403);
    expect(badLaTopic.reason).toBe('InvalidTopic');

    const gone = await apns.sendPush({
      kind: 'alert',
      token: 'mock_410_expired_device',
      environment: 'production',
      alert: { title: 'Expired', body: 'Should clear token' },
    });
    expect(gone.ok).toBe(false);
    expect(gone.status).toBe(410);
    expect(gone.shouldClearToken).toBe(true);
    expect(gone.dryRun).toBe(true);

    expect(shouldClearApnsToken(410, 'Unregistered')).toBe(true);
    expect(shouldClearApnsToken(400, 'BadDeviceToken')).toBe(true);
    expect(shouldClearApnsToken(400, 'DeviceTokenNotForTopic')).toBe(true);
    expect(shouldClearApnsToken(400, 'Unregistered')).toBe(true);
    expect(shouldClearApnsToken(400, 'PayloadTooLarge')).toBe(false);
    expect(shouldClearApnsToken(500, 'InternalServerError')).toBe(false);
  });

  it('supports background push, truncates >4KB alert.body safely, rejects >4KB non-truncatable payloads, and retries 1x on ExpiredProviderToken/503/TransportError', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    let nowMs = 1_750_000_000_000;
    const seen: ApnsRawRequest[] = [];
    const queuedResults: Array<{ status: number; reason?: string; apnsId?: string }> = [
      { status: 200, apnsId: 'bg-1' },
      { status: 200, apnsId: 'trunc-1' },
      // 403 ExpiredProviderToken -> retry with fresh JWT
      { status: 403, reason: 'ExpiredProviderToken' },
      { status: 200, apnsId: 'retried-jwt' },
      // 503 -> retry once
      { status: 503, reason: 'ServiceUnavailable' },
      { status: 200, apnsId: 'retried-503' },
      // TransportError -> retry once
      { status: 0, reason: 'TransportError' },
      { status: 200, apnsId: 'retried-transport' },
    ];

    const apns = createApnsService({
      bundleId: 'dev.axstudio.app',
      teamId: 'TEAM123456',
      keyId: 'KEYID12345',
      keyPem: privatePem,
      now: () => new Date(nowMs),
      transport: {
        async send(req) {
          seen.push(req);
          // Advance clock by 2s on ExpiredProviderToken so re-signed JWT has a distinct `iat`
          const next = queuedResults.shift() ?? { status: 200 };
          if (next.status === 403 && next.reason === 'ExpiredProviderToken') {
            nowMs += 2_000;
          }
          return next;
        },
      },
    });

    // 1. Background push (`content-available: 1`, `apns-push-type: background`, default priority 5)
    const bgRes = await apns.sendPush({
      kind: 'background',
      token: 'bg-device-token-12345678',
      environment: 'production',
      data: { sync: 'sessions', aps: 'ignored' },
    });
    expect(bgRes).toMatchObject({ ok: true, status: 200, apnsId: 'bg-1' });
    const bgReq = seen[0]!;
    expect(bgReq.headers['apns-push-type']).toBe('background');
    expect(bgReq.headers['apns-priority']).toBe('5');
    expect(JSON.parse(bgReq.body)).toEqual({
      sync: 'sessions',
      aps: { 'content-available': 1 },
    });

    // 2. Oversized UTF-8 alert body (multi-byte Korean + emoji) gets safely truncated <= 4096 bytes
    const hugeBody = '한글테스트🚀'.repeat(800); // > 4096 UTF-8 bytes
    const truncRes = await apns.sendPush({
      kind: 'alert',
      token: 'trunc-device-token-12345678',
      environment: 'production',
      alert: { title: 'Long Update', body: hugeBody },
      data: { pad: 'x'.repeat(2500) },
    });
    expect(truncRes.ok).toBe(true);
    const truncReq = seen[1]!;
    expect(Buffer.byteLength(truncReq.body, 'utf8')).toBeLessThanOrEqual(4096);
    const parsedTrunc = JSON.parse(truncReq.body) as { aps: { alert: { body: string } } };
    expect(parsedTrunc.aps.alert.body.endsWith('…')).toBe(true);

    // 3. Non-truncatable oversized payload (> 4096 bytes even without alert.body) returns 413 PayloadTooLarge without hitting transport
    const beforeCount = seen.length;
    const tooLargeRes = await apns.sendPush({
      kind: 'background',
      token: 'huge-bg-token-12345678',
      environment: 'production',
      data: { blob: 'a'.repeat(4200) },
    });
    expect(tooLargeRes).toEqual({
      ok: false,
      status: 413,
      reason: 'PayloadTooLarge',
      shouldClearToken: false,
    });
    expect(seen.length).toBe(beforeCount);

    // 4. Retry on 403 ExpiredProviderToken invalidates cached JWT
    const jwtRetryRes = await apns.sendPush({
      kind: 'alert',
      token: 'retry-jwt-token-12345678',
      environment: 'production',
      alert: { title: 'Hi', body: 'Retry JWT' },
    });
    expect(jwtRetryRes).toMatchObject({ ok: true, status: 200, apnsId: 'retried-jwt' });
    expect(seen[2]!.headers.authorization).not.toBe(seen[3]!.headers.authorization);

    // 5. Retry on 503
    const retry503 = await apns.sendPush({
      kind: 'alert',
      token: 'retry-503-token-12345678',
      environment: 'production',
      alert: { title: 'Hi', body: 'Retry 503' },
    });
    expect(retry503).toMatchObject({ ok: true, status: 200, apnsId: 'retried-503' });

    // 6. Retry on TransportError
    const retryTransport = await apns.sendPush({
      kind: 'alert',
      token: 'retry-net-token-12345678',
      environment: 'production',
      alert: { title: 'Hi', body: 'Retry net' },
    });
    expect(retryTransport).toMatchObject({ ok: true, status: 200, apnsId: 'retried-transport' });

    apns.close();
  });
});
