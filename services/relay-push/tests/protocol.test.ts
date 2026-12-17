import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  RelayTunnelProtocol,
} from '../src/protocol.js';
import { hashMachineSecret, isValidMachineId, RelayMachineRegistry } from '../src/registry.js';
import { PairingGuard, sanitizePathForLog, SlidingWindowLimiter } from '../src/security.js';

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

  it('redacts sensitive query parameters from logged paths', () => {
    expect(sanitizePathForLog('/m/v1/app/dev/stream?token=secret123&tab=1')).toBe(
      '/m/v1/app/dev/stream?keys=token=[redacted],tab',
    );
  });
});
