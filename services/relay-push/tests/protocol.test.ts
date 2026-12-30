import type http from 'node:http';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfigFromEnv } from '../src/config.js';
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  RelayTunnelProtocol,
} from '../src/protocol.js';
import {
  DEFAULT_SECRET_ROTATION_GRACE_MS,
  hashMachineSecret,
  isReservedMachineId,
  isValidMachineId,
  RelayMachineRegistry,
  RESERVED_MACHINE_IDS,
} from '../src/registry.js';
import {
  constantTimeStringEqual,
  extractClientIp,
  ipRateLimitKey,
  isTrustedProxy,
  PairingGuard,
  sanitizePathForLog,
  SlidingWindowLimiter,
} from '../src/security.js';

describe('RelayTunnelProtocol', () => {
  it('round-trips binary chunk frames without base64 overhead', () => {
    const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42, 0x99]);
    const reqEncoded = encodeTunnelFrame({ type: 'req_chunk', streamId: 'stream-1', data: payload }, true);
    expect(reqEncoded.binary).toBe(true);
    expect(Buffer.isBuffer(reqEncoded.payload)).toBe(true);

    const reqDecoded = decodeTunnelFrame(reqEncoded.payload, true);
    expect(reqDecoded).toEqual({ type: 'req_chunk', streamId: 'stream-1', data: payload });

    const resEncoded = encodeTunnelFrame({ type: 'res_chunk', streamId: 'stream-2', data: payload }, true);
    expect(decodeTunnelFrame(resEncoded.payload, true)).toEqual({
      type: 'res_chunk',
      streamId: 'stream-2',
      data: payload,
    });

    const wsBin = encodeTunnelFrame(
      { type: 'ws_data', streamId: 'ws-1', data: payload, isBinary: true },
      true,
    );
    expect(decodeTunnelFrame(wsBin.payload, true)).toEqual({
      type: 'ws_data',
      streamId: 'ws-1',
      data: payload,
      isBinary: true,
    });

    const wsTxt = encodeTunnelFrame(
      { type: 'ws_data', streamId: 'ws-1', data: Buffer.from('ls -la\n'), isBinary: false },
      true,
    );
    expect(decodeTunnelFrame(wsTxt.payload, true)).toEqual({
      type: 'ws_data',
      streamId: 'ws-1',
      data: Buffer.from('ls -la\n'),
      isBinary: false,
    });
  });

  it('round-trips JSON fallback chunk and control frames', () => {
    const payload = Buffer.from('hello relay');
    const encoded = encodeTunnelFrame({ type: 'req_chunk', streamId: 's-json', data: payload }, false);
    expect(encoded.binary).toBe(false);
    expect(typeof encoded.payload).toBe('string');

    const decoded = decodeTunnelFrame(encoded.payload, false);
    expect(decoded).toEqual({ type: 'req_chunk', streamId: 's-json', data: payload });

    const cancelEncoded = encodeTunnelFrame(
      { type: 'stream_cancel', streamId: 's-json', reason: 'client_disconnected' },
      true,
    );
    expect(cancelEncoded.binary).toBe(false);
    expect(decodeTunnelFrame(cancelEncoded.payload, false)).toEqual({
      type: 'stream_cancel',
      streamId: 's-json',
      reason: 'client_disconnected',
    });

    expect(RelayTunnelProtocol.version).toBe(1);
    expect(RelayTunnelProtocol.maxUploadBytes).toBe(12 * 1024 * 1024);
    expect(RelayTunnelProtocol.maxResponseBytes).toBe(20 * 1024 * 1024);
    expect(RelayTunnelProtocol.chunkSizeBytes).toBe(64 * 1024);
  });

  it('round-trips ws_close with optional httpStatus and ignores out-of-range status', () => {
    const with401 = encodeTunnelFrame(
      { type: 'ws_close', streamId: 'ws-auth', code: 1008, reason: 'unauthorized', httpStatus: 401 },
      true,
    );
    expect(decodeTunnelFrame(with401.payload, false)).toEqual({
      type: 'ws_close',
      streamId: 'ws-auth',
      code: 1008,
      reason: 'unauthorized',
      httpStatus: 401,
    });

    const withoutStatus = encodeTunnelFrame(
      { type: 'ws_close', streamId: 'ws-legacy', code: 1011, reason: 'upstream_ws_error' },
      true,
    );
    expect(decodeTunnelFrame(withoutStatus.payload, false)).toEqual({
      type: 'ws_close',
      streamId: 'ws-legacy',
      code: 1011,
      reason: 'upstream_ws_error',
    });

    const invalidStatus = JSON.stringify({
      type: 'ws_close',
      streamId: 'ws-bad',
      httpStatus: 200,
    });
    expect(decodeTunnelFrame(invalidStatus, false)).toEqual({
      type: 'ws_close',
      streamId: 'ws-bad',
    });
  });
});

describe('RelayMachineRegistry', () => {
  it('validates DNS-safe machineIds and verifies SHA-256 secrets in constant time', () => {
    expect(isValidMachineId('mac-a1b2c3')).toBe(true);
    expect(isValidMachineId('a')).toBe(false);
    expect(isValidMachineId('-bad')).toBe(false);
    expect(isValidMachineId('bad.dot')).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-'));
    const statePath = path.join(tmpDir, 'machines.json');

    try {
      const reg = new RelayMachineRegistry({ statePath });
      const m1 = reg.register({ machineId: 'mac-alpha1', accountId: 'acct-team-1' });
      const m2 = reg.register({ machineId: 'mac-beta02', accountId: 'acct-team-1' });
      const m3 = reg.register({ machineId: 'mac-other3', accountId: 'acct-team-2' });

      expect(reg.verify('mac-alpha1', m1.machineSecret)).toBe(true);
      expect(reg.verify('mac-alpha1', 'wrong-secret-value')).toBe(false);
      expect(reg.canFederate('mac-alpha1', 'mac-beta02')).toBe(true);
      expect(reg.canFederate('mac-alpha1', 'mac-other3')).toBe(false);

      // Persisted file stores ONLY SHA-256 hashes, never plaintext secrets
      const diskText = fs.readFileSync(statePath, 'utf8');
      expect(diskText).not.toContain(m1.machineSecret);
      expect(diskText).toContain(hashMachineSecret(m1.machineSecret));

      // Reload from disk verifies cleanly
      const reloaded = new RelayMachineRegistry({ statePath });
      expect(reloaded.verify('mac-alpha1', m1.machineSecret)).toBe(true);
      expect(reloaded.verify('mac-beta02', m2.machineSecret)).toBe(true);
      expect(reloaded.verify('mac-other3', m3.machineSecret)).toBe(true);
      expect(reloaded.canFederate('mac-alpha1', 'mac-beta02')).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it('rejects all reserved machineId names', () => {
    const reg = new RelayMachineRegistry();
    for (const reserved of RESERVED_MACHINE_IDS) {
      expect(isReservedMachineId(reserved)).toBe(true);
      expect(isValidMachineId(reserved)).toBe(false);
      expect(() => reg.register({ machineId: reserved })).toThrow(/Reserved machineId/);
    }
    expect(isReservedMachineId('ADMIN')).toBe(true);
    expect(() => reg.register({ machineId: 'ADMIN' })).toThrow(/Reserved machineId/);
  });

  it('enforces maxMachines cap, supports delete/rotateSecret, logs storage errors, and debounces lastSeenAt persistence', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-adv-'));
    const statePath = path.join(tmpDir, 'machines.json');
    const badPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(badPath, '{not valid json', 'utf8');

    try {
      const loadLogs: Array<{ level: string; event: string }> = [];
      const badReg = new RelayMachineRegistry({
        statePath: badPath,
        log: (e) => loadLogs.push({ level: e.level, event: e.event }),
      });
      expect(badReg.isHealthy()).toBe(false);
      expect(badReg.getStorageError()).toContain('load_failed');
      expect(loadLogs.some((l) => l.level === 'error' && l.event === 'registry_load_failed')).toBe(true);

      let clockMs = 1_750_000_000_000;
      const reg = new RelayMachineRegistry({
        statePath,
        maxMachines: 2,
        persistDebounceMs: 25,
        now: () => new Date(clockMs),
      });

      const m1 = reg.register({ machineId: 'mac-cap01' });
      const m2 = reg.register({ machineId: 'mac-cap02' });
      expect(() => reg.register({ machineId: 'mac-cap03' })).toThrow(/capacity reached/);

      // Rotate secret keeps previous secret valid for 24h grace window, then expires cleanly
      const rotated = reg.rotateSecret('mac-cap01');
      expect(rotated).not.toBeNull();
      expect(rotated!.previousSecretExpiresAt).toBe(new Date(clockMs + DEFAULT_SECRET_ROTATION_GRACE_MS).toISOString());
      expect(reg.verify('mac-cap01', m1.machineSecret)).toBe(true);
      expect(reg.verify('mac-cap01', rotated!.machineSecret)).toBe(true);

      // Persisted grace window survives disk reload
      const reloadedDuringGrace = new RelayMachineRegistry({ statePath, now: () => new Date(clockMs) });
      expect(reloadedDuringGrace.verify('mac-cap01', m1.machineSecret)).toBe(true);
      expect(reloadedDuringGrace.verify('mac-cap01', rotated!.machineSecret)).toBe(true);

      // After 24h grace window elapses, previous secret is rejected while new secret remains valid
      clockMs += DEFAULT_SECRET_ROTATION_GRACE_MS + 1;
      expect(reg.verify('mac-cap01', m1.machineSecret)).toBe(false);
      expect(reg.verify('mac-cap01', rotated!.machineSecret)).toBe(true);

      // Explicit graceWindowMs: 0 immediately revokes the prior secret
      const revoked = reg.rotateSecret('mac-cap01', undefined, { graceWindowMs: 0 });
      expect(revoked).not.toBeNull();
      expect(revoked!.previousSecretExpiresAt).toBeUndefined();
      expect(reg.verify('mac-cap01', rotated!.machineSecret)).toBe(false);
      expect(reg.verify('mac-cap01', revoked!.machineSecret)).toBe(true);

      // Debounced async persistence of lastSeenAt
      clockMs += 5_000;
      reg.touchLastSeen('mac-cap01');
      await reg.flush();

      const reloaded = new RelayMachineRegistry({ statePath, now: () => new Date(clockMs) });
      expect(reloaded.get('mac-cap01')?.lastSeenAt).toBe(new Date(clockMs).toISOString());
      expect(reloaded.verify('mac-cap01', revoked!.machineSecret)).toBe(true);

      // Delete frees capacity and persists
      expect(reg.delete('mac-cap02')).toBe(true);
      expect(reg.delete('mac-cap02')).toBe(false);
      expect(reg.verify('mac-cap02', m2.machineSecret)).toBe(false);
      expect(reg.register({ machineId: 'mac-cap03' }).machineId).toBe('mac-cap03');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt state file without overwriting disk or clearing storageError', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-corrupt-'));
    const statePath = path.join(tmpDir, 'machines.json');
    const corruptContent = '{"version":1,"machines":[{"broken';
    fs.writeFileSync(statePath, corruptContent, 'utf8');

    try {
      const reg = new RelayMachineRegistry({
        statePath,
        seedMachines: [{ machineId: 'mac-seed01', machineSecret: 'seed-secret-1234567890' }],
        persistDebounceMs: 10,
      });
      expect(reg.isHealthy()).toBe(false);
      expect(reg.getStorageError()).toContain('load_failed');

      // Mutations must fail closed instead of overwriting the damaged state file
      expect(() => reg.register({ machineId: 'mac-new01' })).toThrow();
      expect(reg.get('mac-new01')).toBeUndefined();
      expect(() => reg.rotateSecret('mac-seed01')).toThrow();
      expect(() => reg.delete('mac-seed01')).toThrow();
      expect(reg.get('mac-seed01')).toBeDefined();

      // Debounced touchLastSeen / flush must also never overwrite the corrupt file
      reg.touchLastSeen('mac-seed01');
      await reg.flush();

      expect(fs.readFileSync(statePath, 'utf8')).toBe(corruptContent);
      expect(reg.isHealthy()).toBe(false);
      expect(reg.getStorageError()).toContain('load_failed');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rolls back register, rotateSecret, and delete in memory when disk persistence fails', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-ro-'));
    const subDir = path.join(tmpDir, 'state');
    const statePath = path.join(subDir, 'machines.json');

    try {
      const reg = new RelayMachineRegistry({ statePath });
      const m1 = reg.register({ machineId: 'mac-dur01' });
      const beforeDisk = fs.readFileSync(statePath, 'utf8');

      // Make directory read-only so creating temp files fails with EACCES
      fs.chmodSync(subDir, 0o500);

      // 1. register must throw and roll back memory
      expect(() => reg.register({ machineId: 'mac-dur02' })).toThrow();
      expect(reg.get('mac-dur02')).toBeUndefined();
      expect(reg.size()).toBe(1);
      expect(reg.isHealthy()).toBe(false);
      expect(reg.getStorageError()).toContain('persist_failed');

      // 2. rotateSecret must throw and preserve original secret hash in memory
      expect(() => reg.rotateSecret('mac-dur01', 'new-secret-value-123456', { graceWindowMs: 0 })).toThrow();
      expect(reg.verify('mac-dur01', m1.machineSecret)).toBe(true);
      expect(reg.verify('mac-dur01', 'new-secret-value-123456')).toBe(false);

      // 3. delete must throw and keep existing record in memory
      expect(() => reg.delete('mac-dur01')).toThrow();
      expect(reg.get('mac-dur01')).toBeDefined();
      expect(reg.verify('mac-dur01', m1.machineSecret)).toBe(true);

      // Disk state remains untouched and no stray .tmp files were left behind
      expect(fs.readFileSync(statePath, 'utf8')).toBe(beforeDisk);
      expect(fs.readdirSync(subDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      // Recover once writable again
      fs.chmodSync(subDir, 0o700);
      const m2 = reg.register({ machineId: 'mac-dur02' });
      expect(m2.machineId).toBe('mac-dur02');
      expect(reg.isHealthy()).toBe(true);
      expect(reg.getStorageError()).toBeUndefined();
    } finally {
      try { fs.chmodSync(subDir, 0o700); } catch { /* ignore */ }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents a stale in-flight async lastSeenAt persist from overwriting a newer sync mutation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reg-race-'));
    const statePath = path.join(tmpDir, 'machines.json');

    let openEntered!: () => void;
    const onOpenEntered = new Promise<void>((r) => { openEntered = r; });
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });

    const origOpen = fsPromises.open.bind(fsPromises);
    let intercepted = false;
    const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (!intercepted) {
        intercepted = true;
        openEntered();
        await openGate;
      }
      return origOpen(...args);
    });

    try {
      const reg = new RelayMachineRegistry({ statePath, persistDebounceMs: 0 });
      const m1 = reg.register({ machineId: 'mac-race01' });

      // Start async persist for touchLastSeen (snapshot S1 captured before fsPromises.open)
      reg.touchLastSeen('mac-race01');
      const flushPromise = reg.flush();
      await onOpenEntered;

      // Synchronous mutations write newer snapshot S2 while S1 async persist is paused mid-flight
      const m2 = reg.register({ machineId: 'mac-race02' });
      const rotated = reg.rotateSecret('mac-race01', undefined, { graceWindowMs: 0 });
      expect(rotated).not.toBeNull();

      // Release stale async persist S1 -> must discard its tmp file and NOT overwrite S2
      releaseOpen();
      await flushPromise;

      const reloaded = new RelayMachineRegistry({ statePath });
      expect(reloaded.size()).toBe(2);
      expect(reloaded.verify('mac-race02', m2.machineSecret)).toBe(true);
      expect(reloaded.verify('mac-race01', rotated!.machineSecret)).toBe(true);
      expect(reloaded.verify('mac-race01', m1.machineSecret)).toBe(false);
      expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      openSpy.mockRestore();
      releaseOpen();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Config & Proxy Trust', () => {
  it('defaults allowOpenRegistration to false in production and parses RELAY_MAX_MACHINES', () => {
    const prodDefaults = loadConfigFromEnv({ NODE_ENV: 'production' });
    expect(prodDefaults.allowOpenRegistration).toBe(false);
    expect(prodDefaults.limits.maxMachines).toBe(5_000);

    const prodExplicit = loadConfigFromEnv({
      NODE_ENV: 'production',
      RELAY_ALLOW_OPEN_REGISTRATION: 'true',
      RELAY_MAX_MACHINES: '250',
      RELAY_METRICS_TOKEN: 'metrics-tok',
      RELAY_APNS_MAX_QUEUE_PER_DEVICE: '12',
      RELAY_APNS_MAX_TOTAL_QUEUED: '256',
    });
    expect(prodExplicit.allowOpenRegistration).toBe(true);
    expect(prodExplicit.limits.maxMachines).toBe(250);
    expect(prodExplicit.metricsToken).toBe('metrics-tok');
    expect(prodExplicit.limits.apnsMaxQueuePerDevice).toBe(12);
    expect(prodExplicit.limits.apnsMaxTotalQueued).toBe(256);

    const devDefaults = loadConfigFromEnv({ NODE_ENV: 'development' });
    expect(devDefaults.allowOpenRegistration).toBe(true);
  });

  it('defaults trustProxy to false and parses RELAY_TRUST_PROXY + RELAY_TRUSTED_PROXIES', () => {
    const defaults = loadConfigFromEnv({});
    expect(defaults.trustProxy).toBe(false);
    expect(defaults.trustedProxies).toEqual([]);

    const enabled = loadConfigFromEnv({
      RELAY_TRUST_PROXY: '1',
      RELAY_TRUSTED_PROXIES: '127.0.0.1, ::1, 10.0.0.0/8, 172.16.0.0/12',
    });
    expect(enabled.trustProxy).toBe(true);
    expect(enabled.trustedProxies).toEqual(['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12']);
  });

  it('validates exact IPs, IPv4-mapped IPv6, and IPv4/IPv6 CIDRs in isTrustedProxy', () => {
    const proxies = ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '2001:db8::/32'];
    expect(isTrustedProxy('127.0.0.1', proxies)).toBe(true);
    expect(isTrustedProxy('::ffff:127.0.0.1', proxies)).toBe(true);
    expect(isTrustedProxy('::ffff:7f00:1', proxies)).toBe(true);
    expect(isTrustedProxy('::1', proxies)).toBe(true);
    expect(isTrustedProxy('0:0:0:0:0:0:0:1', proxies)).toBe(true);
    expect(isTrustedProxy('10.25.30.40', proxies)).toBe(true);
    expect(isTrustedProxy('::ffff:10.25.30.40', proxies)).toBe(true);
    expect(isTrustedProxy('172.31.255.254', proxies)).toBe(true);
    expect(isTrustedProxy('172.32.0.1', proxies)).toBe(false);
    expect(isTrustedProxy('2001:db8:abcd::42', proxies)).toBe(true);
    expect(isTrustedProxy('2001:db9::1', proxies)).toBe(false);
    expect(isTrustedProxy('203.0.113.5', proxies)).toBe(false);
    expect(isTrustedProxy('not-an-ip', proxies)).toBe(false);
    expect(isTrustedProxy('127.0.0.1', ['invalid/cidr', '10.0.0.0/99'])).toBe(false);
  });

  it('ignores spoofed forwarding headers when trustProxy=false or remote IP is untrusted, and picks rightmost untrusted hop when trusted', () => {
    const makeReq = (remoteAddress: string, headers: http.IncomingHttpHeaders): http.IncomingMessage =>
      ({
        socket: { remoteAddress },
        headers,
      }) as unknown as http.IncomingMessage;

    // 1. trustProxy=false ignores X-Forwarded-For & CF-Connecting-IP
    const spoofed = makeReq('::ffff:198.51.100.10', {
      'x-forwarded-for': '1.2.3.4',
      'cf-connecting-ip': '5.6.7.8',
    });
    expect(extractClientIp(spoofed, false, ['10.0.0.0/8'])).toBe('198.51.100.10');

    // 2. trustProxy=true from untrusted remote IP ignores XFF / CF-Connecting-IP
    expect(extractClientIp(spoofed, true, ['127.0.0.1', '10.0.0.0/8'])).toBe('198.51.100.10');

    // 3. trustProxy=true from trusted CIDR picks rightmost untrusted hop (ignoring client-spoofed leftmost IP)
    const chained = makeReq('::ffff:10.1.2.3', {
      'x-forwarded-for': '6.6.6.6, 203.0.113.42, 172.16.0.5',
    });
    expect(extractClientIp(chained, true, ['10.0.0.0/8', '172.16.0.0/12'])).toBe('203.0.113.42');

    // 4. trustProxy=true with CF-Connecting-IP from trusted proxy
    const cfReq = makeReq('10.0.0.5', {
      'cf-connecting-ip': '198.51.100.77',
    });
    expect(extractClientIp(cfReq, true, ['10.0.0.0/8'])).toBe('198.51.100.77');

    // 5. constantTimeStringEqual check
    expect(constantTimeStringEqual('secret-token-123', 'secret-token-123')).toBe(true);
    expect(constantTimeStringEqual('secret-token-123', 'secret-token-124')).toBe(false);
    expect(constantTimeStringEqual('secret-token-123', 'short')).toBe(false);
    expect(constantTimeStringEqual(undefined, 'secret-token-123')).toBe(false);
  });
});

describe('Security guards', () => {
  it('enforces sliding window rate limit and pairing brute-force lockout', () => {
    let clock = 1_000_000;
    const limiter = new SlidingWindowLimiter(2, 10_000, () => clock);
    expect(limiter.consume('ip1').allowed).toBe(true);
    expect(limiter.consume('ip1').allowed).toBe(true);
    const blocked = limiter.consume('ip1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);

    clock += 10_001;
    expect(limiter.consume('ip1').allowed).toBe(true);

    const guard = new PairingGuard({
      maxRequestsPerWindow: 20,
      windowMs: 10 * 60_000,
      lockoutThreshold: 10,
      lockoutDurationMs: 15 * 60_000,
      now: () => clock,
    });

    for (let i = 0; i < 10; i++) {
      expect(guard.checkBeforeRequest('10.0.0.1')).toEqual({ status: 'ok' });
      guard.recordOutcome('10.0.0.1', 401);
    }

    const locked = guard.checkBeforeRequest('10.0.0.1');
    expect(locked.status).toBe('locked');
    if (locked.status === 'locked') {
      expect(locked.retryAfterSec).toBe(900);
    }

    clock += 15 * 60_000 + 1;
    expect(guard.checkBeforeRequest('10.0.0.1')).toEqual({ status: 'ok' });
  });

  it('enforces O(1) maxKeys cap on SlidingWindowLimiter', () => {
    let clock = 1_000_000;
    const limiter = new SlidingWindowLimiter(5, 60_000, () => clock, 3);
    expect(limiter.consume('k1').allowed).toBe(true);
    expect(limiter.consume('k2').allowed).toBe(true);
    expect(limiter.consume('k3').allowed).toBe(true);
    expect(limiter.size()).toBe(3);

    // Adding 4th and 5th keys evicts oldest keys while staying capped at 3
    expect(limiter.consume('k4').allowed).toBe(true);
    expect(limiter.consume('k5').allowed).toBe(true);
    expect(limiter.size()).toBe(3);

    clock += 60_001;
    limiter.prune();
    expect(limiter.size()).toBe(0);
  });

  it('redacts sensitive query parameters from logged paths', () => {
    expect(sanitizePathForLog('/m/v1/app/dev/stream?token=secret123&tab=1')).toBe(
      '/m/v1/app/dev/stream?keys=token=[redacted],tab',
    );
  });

  it('buckets IPv6 addresses by /64 prefix and strips ::ffff: in rate limiters and PairingGuard', () => {
    // Direct ipRateLimitKey normalization checks
    expect(ipRateLimitKey('198.51.100.10')).toBe('198.51.100.10');
    expect(ipRateLimitKey('::ffff:198.51.100.10')).toBe('198.51.100.10');
    expect(ipRateLimitKey('::ffff:c633:640a')).toBe('198.51.100.10');
    expect(ipRateLimitKey('2001:db8:abcd:12::1')).toBe('2001:0db8:abcd:0012::/64');
    expect(ipRateLimitKey('2001:db8:abcd:0012:cafe:babe:1234:5678')).toBe('2001:0db8:abcd:0012::/64');
    expect(ipRateLimitKey('[2001:db8:abcd:12::99]:54321')).toBe('2001:0db8:abcd:0012::/64');
    expect(ipRateLimitKey('2001:db8:abcd:13::1')).toBe('2001:0db8:abcd:0013::/64');
    expect(ipRateLimitKey('push:mac-alpha1')).toBe('push:mac-alpha1');

    // SlidingWindowLimiter shares bucket across IPv6 host rotation in same /64 and ::ffff: IPv4
    let clock = 2_000_000;
    const limiter = new SlidingWindowLimiter(2, 60_000, () => clock);
    expect(limiter.consume('2001:db8:abcd:12::1').allowed).toBe(true);
    expect(limiter.consume('2001:db8:abcd:12::dead:beef').allowed).toBe(true);
    expect(limiter.consume('2001:db8:abcd:12:ffff::9999').allowed).toBe(false);
    // Distinct /64 is unaffected
    expect(limiter.consume('2001:db8:abcd:13::1').allowed).toBe(true);
    // IPv4 and ::ffff: mapped IPv4 share a single bucket
    expect(limiter.consume('198.51.100.25').allowed).toBe(true);
    expect(limiter.consume('::ffff:198.51.100.25').allowed).toBe(true);
    expect(limiter.consume('198.51.100.25').allowed).toBe(false);

    // PairingGuard locks out entire /64 even when attacker rotates host addresses
    const guard = new PairingGuard({
      maxRequestsPerWindow: 20,
      windowMs: 10 * 60_000,
      lockoutThreshold: 3,
      lockoutDurationMs: 15 * 60_000,
      now: () => clock,
    });
    for (let i = 1; i <= 3; i++) {
      const addr = `2001:db8:beef:42::${i}`;
      expect(guard.checkBeforeRequest(addr)).toEqual({ status: 'ok' });
      guard.recordOutcome(addr, 401);
    }
    expect(guard.checkBeforeRequest('2001:db8:beef:42:9999::abcd').status).toBe('locked');
    expect(guard.checkBeforeRequest('2001:db8:beef:43::1')).toEqual({ status: 'ok' });
  });
});
