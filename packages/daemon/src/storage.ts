/**
 * Zero-Postgres local persistence for `@ax-devstudio/daemon`:
 * - Default data directory: `~/.ax-devstudio` (overridable via `AX_STUDIO_HOME`)
 * - `AppDeviceStore` (`devices.json`): SHA-256 token hashes, 10-min single-use 6-digit pairing nonces,
 *   5-attempt limit, 7-day token rotation grace, 15-min lockout after 10 failures, max 32 devices.
 * - `DevOrgStore` (`organize.json`): folders, renames, session moves, pins, archives.
 * - `LocalTelemetryStore` (`telemetry.db` via Node's built-in `node:sqlite`, with JSON fallback):
 *   stores usage snapshots, API LLM calls, and audit events without Postgres.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DevRateLimitReading, DevUsageEvent } from '@ax-devstudio/core';

export function resolveStudioHome(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = explicit?.trim() || env.AX_STUDIO_HOME?.trim();
  if (raw) return path.resolve(raw);
  return path.join(env.HOME ?? os.homedir(), '.ax-devstudio');
}

export function resolveDefaultHostId(explicit?: string): string {
  if (explicit?.trim()) {
    const cleaned = explicit.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 31);
    if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
  }
  const host = os.hostname().toLowerCase().replace(/\.local$/i, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 31);
  return host && /^[a-z0-9]/.test(host) ? host : 'local';
}

export function resolveDefaultHostLabel(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  return os.hostname().replace(/\.local$/i, '') || 'Local Machine';
}

export function generateDefaultMachineId(hostname?: string, randHex?: string): string {
  const base = (hostname ?? os.hostname())
    .toLowerCase()
    .replace(/\.local$/i, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);
  const prefix = base && /^[a-z0-9]/.test(base) ? base : 'mac';
  const suffix = (randHex ?? randomBytes(2).toString('hex')).toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 4).padEnd(4, '0');
  return `${prefix}-${suffix}`;
}

export function parseWorkspaceRoots(raw?: string, userHome = os.homedir()): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  let items: string[] = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        items = parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      items = trimmed.split(':');
    }
  } else {
    items = trimmed.split(':');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const s = item.trim();
    if (!s) continue;
    const expanded = s === '~' ? userHome : s.startsWith('~/') ? path.join(userHome, s.slice(2)) : s;
    const resolved = path.resolve(expanded);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export interface SavedRelayCredentials {
  relayUrl: string;
  machineId: string;
  machineSecret: string;
  registeredAt: string;
}

export function normalizeRelayUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export async function loadRelayCredentials(axHome: string): Promise<SavedRelayCredentials | undefined> {
  const file = path.join(axHome, 'relay.json');
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<SavedRelayCredentials>;
    if (
      typeof raw.relayUrl === 'string' &&
      raw.relayUrl.trim() &&
      typeof raw.machineId === 'string' &&
      raw.machineId.trim() &&
      typeof raw.machineSecret === 'string' &&
      raw.machineSecret.trim()
    ) {
      return {
        relayUrl: normalizeRelayUrl(raw.relayUrl),
        machineId: raw.machineId.trim(),
        machineSecret: raw.machineSecret.trim(),
        registeredAt: typeof raw.registeredAt === 'string' ? raw.registeredAt : new Date(0).toISOString(),
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function saveRelayCredentials(axHome: string, creds: SavedRelayCredentials): Promise<string> {
  const file = path.join(axHome, 'relay.json');
  await fs.mkdir(axHome, { recursive: true, mode: 0o700 });
  const payload: SavedRelayCredentials = {
    relayUrl: normalizeRelayUrl(creds.relayUrl),
    machineId: creds.machineId.trim(),
    machineSecret: creds.machineSecret.trim(),
    registeredAt: creds.registeredAt || new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
  return file;
}

export function validatePairingBaseUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly easy: string,
  ) {
    super(easy);
    this.name = 'DaemonHttpError';
  }
}

/* ============================================================================
 *  AppDeviceStore (`devices.json`) — exact StudioCore Pairing.swift contract
 * ========================================================================== */

export interface AppDevicePush {
  token: string;
  environment: 'development' | 'production';
  topic: string;
  updatedAt: string;
}

export type DevicePlatform = 'ios' | 'android' | 'macos';

export interface AppDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  tokenHash: string;
  previous?: { hash: string; validUntil: string };
  createdAt: string;
  rotatedAt: string;
  lastSeenAt?: string;
  failures: number;
  lockedAt?: string;
  revokedAt?: string;
  push?: AppDevicePush;
  lastPushEnvironment?: 'development' | 'production';
  appVersion?: string;
  appPlatform?: 'ios' | 'macos';
  appVersionAt?: string;
}

export interface PendingPairing {
  nonce: string;
  codeHash: string;
  name: string;
  platform: DevicePlatform;
  baseUrl?: string;
  expiresAt: string;
  attempts: number;
  usedAt?: string;
}

export type PairingRecord = PendingPairing;

export interface DeviceFile {
  v: 1;
  devices: AppDevice[];
  pairings: PendingPairing[];
}

export type PairingExchange =
  | { status: 'ok'; device: AppDevice; token: string; pairingBaseUrl?: string }
  | { status: 'wrong'; attemptsLeft: number }
  | { status: 'expired' }
  | { status: 'burned' };

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_DEVICES = 32;
const MAX_ATTEMPTS = 5;
const LOCK_AFTER_FAILURES = 10;
export const LOCK_DURATION_MS = 15 * 60_000;
const PAIRING_TTL_MS = 10 * 60_000;
const PREVIOUS_TTL_MS = 7 * 86_400_000;
const PRUNE_PAIRINGS_AFTER_MS = 86_400_000;

export function isDeviceLocked(device: { lockedAt?: string }, nowMs = Date.now()): boolean {
  if (!device.lockedAt) return false;
  const lockedMs = Date.parse(device.lockedAt);
  return Number.isFinite(lockedMs) && nowMs - lockedMs < LOCK_DURATION_MS;
}

export function hashToken(t: string): string {
  return createHash('sha256').update(t, 'utf8').digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function sixDigitCode(bytes: Buffer): string {
  return String(bytes.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

function newDeviceId(random: (n: number) => Buffer): string {
  const bytes = random(8);
  let id = 'd_';
  for (let i = 0; i < 8; i++) id += BASE32[bytes[i]! % BASE32.length];
  return id;
}

function makeRoom(devices: AppDevice[]): void {
  while (devices.length >= MAX_DEVICES) {
    let victim = -1;
    for (let i = 0; i < devices.length; i++) {
      if (devices[i]!.revokedAt) {
        if (victim === -1 || Date.parse(devices[i]!.createdAt) < Date.parse(devices[victim]!.createdAt)) victim = i;
      }
    }
    if (victim === -1) {
      for (let i = 0; i < devices.length; i++) {
        if (victim === -1 || Date.parse(devices[i]!.createdAt) < Date.parse(devices[victim]!.createdAt)) victim = i;
      }
    }
    devices.splice(victim, 1);
  }
}

export class AppDeviceStore {
  readonly file: string;
  private readonly now: () => Date;
  private readonly random: (n: number) => Buffer;
  private readonly revokeListeners = new Set<(deviceId: string) => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  private corruptBackedUp = false;

  constructor(opts: { file: string; now?: () => Date; random?: (n: number) => Buffer }) {
    this.file = opts.file;
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => randomBytes(n));
  }

  onRevoke(fn: (deviceId: string) => void): () => void {
    this.revokeListeners.add(fn);
    return () => {
      this.revokeListeners.delete(fn);
    };
  }

  async read(): Promise<DeviceFile> {
    return this.load();
  }

  async createPairing(input: {
    name: string;
    platform: DevicePlatform;
    baseUrl?: string;
  }): Promise<{ nonce: string; code: string; expiresAt: string; baseUrl?: string }> {
    return this.mutate((file) => {
      const now = this.now();
      const nonce = this.random(16).toString('base64url');
      const code = sixDigitCode(this.random(4));
      const baseUrl = validatePairingBaseUrl(input.baseUrl);
      const pairing: PendingPairing = {
        nonce,
        codeHash: hashToken(code),
        name: input.name.trim() || 'Device',
        platform: input.platform,
        ...(baseUrl ? { baseUrl } : {}),
        expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
        attempts: 0,
      };
      // Prune stale pairings older than 24h
      const cutoff = now.getTime() - PRUNE_PAIRINGS_AFTER_MS;
      file.pairings = file.pairings.filter((p) => Date.parse(p.expiresAt) > cutoff);
      file.pairings.push(pairing);
      return { value: { nonce, code, expiresAt: pairing.expiresAt, ...(baseUrl ? { baseUrl } : {}) }, changed: true };
    });
  }

  async exchange(nonce: string, code: string): Promise<PairingExchange> {
    return this.mutate<PairingExchange>((file) => {
      const now = this.now();
      const pairing = file.pairings.find((p) => p.nonce === nonce);
      if (!pairing) return { value: { status: 'expired' }, changed: false };
      if (typeof pairing.codeHash !== 'string' || typeof pairing.expiresAt !== 'string') {
        return { value: { status: 'expired' }, changed: false };
      }
      if (pairing.usedAt) return { value: { status: 'expired' }, changed: false };
      if (now.getTime() >= Date.parse(pairing.expiresAt)) return { value: { status: 'expired' }, changed: false };
      if (Number(pairing.attempts) >= MAX_ATTEMPTS) return { value: { status: 'burned' }, changed: false };

      if (!sameHash(pairing.codeHash, hashToken(code))) {
        pairing.attempts = (Number(pairing.attempts) || 0) + 1;
        return {
          value: { status: 'wrong', attemptsLeft: Math.max(0, MAX_ATTEMPTS - pairing.attempts) },
          changed: true,
        };
      }

      pairing.usedAt = now.toISOString();
      const token = this.random(32).toString('base64url');
      let id = newDeviceId(this.random);
      while (file.devices.some((d) => d.id === id)) id = newDeviceId(this.random);
      const device: AppDevice = {
        id,
        name: pairing.name,
        platform: pairing.platform,
        tokenHash: hashToken(token),
        createdAt: now.toISOString(),
        rotatedAt: now.toISOString(),
        failures: 0,
      };
      makeRoom(file.devices);
      file.devices.push(device);
      const pairingBaseUrl = validatePairingBaseUrl(pairing.baseUrl);
      return {
        value: { status: 'ok', device, token, ...(pairingBaseUrl ? { pairingBaseUrl } : {}) },
        changed: true,
      };
    });
  }

  async authenticate(token: string): Promise<AppDevice | undefined> {
    if (typeof token !== 'string' || token.length === 0) return undefined;
    const hash = hashToken(token);
    const now = this.now().getTime();
    const file = await this.load();
    for (const device of file.devices) {
      if (device.revokedAt) continue;
      if (typeof device.tokenHash === 'string' && device.tokenHash && sameHash(device.tokenHash, hash)) return device;
      if (
        device.previous &&
        typeof device.previous.hash === 'string' &&
        now < Date.parse(device.previous.validUntil) &&
        sameHash(device.previous.hash, hash)
      ) {
        return device;
      }
    }
    return undefined;
  }

  async byId(id: string): Promise<AppDevice | undefined> {
    const file = await this.load();
    return file.devices.find((d) => d.id === id);
  }

  async listActive(): Promise<AppDevice[]> {
    const file = await this.load();
    return file.devices.filter((d) => !d.revokedAt);
  }

  async recordSuccess(id: string, meta?: { appVersion?: string; appPlatform?: 'ios' | 'macos' }): Promise<void> {
    await this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id);
      if (!d) return { value: undefined, changed: false };
      const nowIso = this.now().toISOString();
      const prevSeenMs = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0;
      const shouldTouch = !Number.isFinite(prevSeenMs) || this.now().getTime() - prevSeenMs > 30_000;
      const versionChanged =
        (meta?.appVersion && meta.appVersion !== d.appVersion) ||
        (meta?.appPlatform && meta.appPlatform !== d.appPlatform);
      if (!shouldTouch && !versionChanged && d.failures === 0 && !d.lockedAt) {
        return { value: undefined, changed: false };
      }
      d.lastSeenAt = nowIso;
      d.failures = 0;
      delete d.lockedAt;
      if (meta?.appVersion) {
        d.appVersion = meta.appVersion;
        d.appVersionAt = nowIso;
      }
      if (meta?.appPlatform) d.appPlatform = meta.appPlatform;
      return { value: undefined, changed: true };
    });
  }

  async recordFailure(id: string): Promise<AppDevice | undefined> {
    return this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id);
      if (!d) return { value: undefined, changed: false };
      d.failures = (Number(d.failures) || 0) + 1;
      if (d.failures >= LOCK_AFTER_FAILURES) d.lockedAt = this.now().toISOString();
      return { value: d, changed: true };
    });
  }

  async rotate(id: string): Promise<string | undefined> {
    return this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id && !x.revokedAt);
      if (!d) return { value: undefined, changed: false };
      const now = this.now();
      const token = this.random(32).toString('base64url');
      d.previous = {
        hash: d.tokenHash,
        validUntil: new Date(now.getTime() + PREVIOUS_TTL_MS).toISOString(),
      };
      d.tokenHash = hashToken(token);
      d.rotatedAt = now.toISOString();
      d.failures = 0;
      delete d.lockedAt;
      return { value: token, changed: true };
    });
  }

  /** Identifies an active device associated with a failed auth attempt (by explicit deviceId hint or expired previous token). */
  async findDeviceForFailure(token?: string, deviceIdHint?: string): Promise<string | undefined> {
    const file = await this.load().catch(() => undefined);
    if (!file) return undefined;
    if (deviceIdHint) {
      const byHint = file.devices.find((d) => d.id === deviceIdHint && !d.revokedAt);
      if (byHint) return byHint.id;
    }
    if (typeof token === 'string' && token.length > 0) {
      const hash = hashToken(token);
      for (const device of file.devices) {
        if (device.revokedAt) continue;
        if (device.previous && typeof device.previous.hash === 'string' && sameHash(device.previous.hash, hash)) {
          return device.id;
        }
      }
    }
    return undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const revoked = await this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id && !x.revokedAt);
      if (!d) return { value: false, changed: false };
      d.revokedAt = this.now().toISOString();
      delete d.push;
      delete d.previous;
      return { value: true, changed: true };
    });
    if (revoked) {
      for (const fn of this.revokeListeners) {
        try {
          fn(id);
        } catch {
          /* isolate listener errors */
        }
      }
    }
    return revoked;
  }

  async registerPush(id: string, push: { token: string; environment: 'development' | 'production'; topic: string }): Promise<boolean> {
    return this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id && !x.revokedAt);
      if (!d) return { value: false, changed: false };
      const nowIso = this.now().toISOString();
      d.push = {
        token: push.token,
        environment: push.environment,
        topic: push.topic,
        updatedAt: nowIso,
      };
      d.lastPushEnvironment = push.environment;
      return { value: true, changed: true };
    });
  }

  async clearPush(id: string, expectedToken?: string): Promise<boolean> {
    return this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id);
      if (!d || !d.push) return { value: false, changed: false };
      if (expectedToken && d.push.token !== expectedToken) return { value: false, changed: false };
      delete d.push;
      return { value: true, changed: true };
    });
  }

  private async load(): Promise<DeviceFile> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { v: 1, devices: [], pairings: [] };
      }
      throw err;
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (
        typeof raw !== 'object' ||
        raw === null ||
        Array.isArray(raw) ||
        (raw as Record<string, unknown>).v !== 1 ||
        !Array.isArray((raw as Record<string, unknown>).devices) ||
        !Array.isArray((raw as Record<string, unknown>).pairings)
      ) {
        throw new Error('devices.json must have { v: 1, devices: [], pairings: [] }');
      }
      const valid = raw as DeviceFile;
      this.corruptBackedUp = false;
      return {
        v: 1,
        devices: valid.devices,
        pairings: valid.pairings,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this.corruptBackedUp) {
        this.corruptBackedUp = true;
        const backup = `${this.file}.corrupt.${Date.now()}`;
        await fs.copyFile(this.file, backup).catch(() => undefined);
        throw new Error(`Corrupted devices store at ${this.file} (backed up to ${backup}): ${reason}`);
      }
      throw new Error(`Corrupted devices store at ${this.file}: ${reason}`);
    }
  }

  private async save(file: DeviceFile): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  private mutate<T>(fn: (file: DeviceFile) => { value: T; changed: boolean }): Promise<T> {
    const run = this.chain.catch(() => undefined).then(async () => {
      const file = await this.load();
      const { value, changed } = fn(file);
      if (changed) await this.save(file);
      return value;
    });
    this.chain = run;
    return run;
  }
}

/* ============================================================================
 *  DevOrgStore (`organize.json`) — exact views/devorg contract
 * ========================================================================== */

export interface DevOrgFolder {
  id: string;
  name: string;
}

export interface DevOrg {
  folders: DevOrgFolder[];
  names: Record<string, string>;
  assign: Record<string, string>;
  pinned: string[];
  archived: string[];
  updatedAt: string;
}

const MAX_ORG_IDS = 20_000;
const MAX_ORG_PINS = 200;
const MAX_ORG_FOLDERS = 200;
const MAX_ORG_NAMES = 500;

export function emptyDevOrg(): DevOrg {
  return { folders: [], names: {}, assign: {}, pinned: [], archived: [], updatedAt: new Date(0).toISOString() };
}

function orgStr(v: unknown, max = 400): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function orgIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return [...new Set(list.map((x) => orgStr(x)).filter(Boolean))].slice(0, 500);
}

function orgName(v: unknown): string {
  const s = orgStr(v, 200).replace(/\s+/g, ' ');
  if (!s) throw new DaemonHttpError(400, 'invalid_input', '폴더 이름을 적어 주세요.');
  return s.slice(0, 60);
}

export function applyDevOrg(
  cur: DevOrg,
  body: Record<string, unknown>,
  newId = () => `f_${randomBytes(5).toString('hex')}`,
): { org: DevOrg; folderId?: string } {
  const o: DevOrg = structuredClone(cur);
  const op = orgStr(body.op);
  let folderId: string | undefined;
  const isCustom = (k: string) => o.folders.some((f) => f.id === k);

  switch (op) {
    case 'createFolder': {
      if (o.folders.length >= MAX_ORG_FOLDERS) throw new DaemonHttpError(400, 'too_many', '폴더가 너무 많아요.');
      folderId = newId();
      o.folders.push({ id: folderId, name: orgName(body.name) });
      for (const s of orgIds(body.sessionIds)) o.assign[s] = folderId;
      break;
    }
    case 'renameFolder': {
      const key = orgStr(body.key);
      if (!key) throw new DaemonHttpError(400, 'invalid_input', '어느 폴더인지 알려 주세요.');
      const f = o.folders.find((x) => x.id === key);
      const n = orgStr(body.name, 200) ? orgName(body.name) : '';
      if (f) {
        if (!n) throw new DaemonHttpError(400, 'invalid_input', '폴더 이름을 적어 주세요.');
        f.name = n;
      } else if (n) {
        if (!(key in o.names) && Object.keys(o.names).length >= MAX_ORG_NAMES) {
          throw new DaemonHttpError(400, 'too_many', '이름을 바꾼 폴더가 너무 많아요.');
        }
        o.names[key] = n;
      } else {
        delete o.names[key];
      }
      break;
    }
    case 'deleteFolder': {
      const key = orgStr(body.key);
      if (!isCustom(key)) throw new DaemonHttpError(400, 'invalid_input', '직접 만든 폴더만 지울 수 있어요.');
      o.folders = o.folders.filter((f) => f.id !== key);
      delete o.names[key];
      for (const [s, k] of Object.entries(o.assign)) if (k === key) delete o.assign[s];
      break;
    }
    case 'reorderFolders': {
      const order = orgIds(body.keys);
      const pos = new Map(order.map((k, i) => [k, i]));
      o.folders.sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
      break;
    }
    case 'move': {
      const list = orgIds(body.sessionIds);
      if (!list.length) throw new DaemonHttpError(400, 'invalid_input', '옮길 세션을 골라 주세요.');
      const to = orgStr(body.folder);
      if (to.startsWith('f_') && !isCustom(to)) {
        throw new DaemonHttpError(409, 'stale_folder', '그 폴더는 이미 지워졌어요. 목록을 새로 불러올게요.');
      }
      for (const s of list) {
        if (!to) delete o.assign[s];
        else o.assign[s] = to;
      }
      break;
    }
    case 'pin': {
      const list = orgIds(body.sessionIds ?? body.sessionId);
      if (!list.length) throw new DaemonHttpError(400, 'invalid_input', '세션을 골라 주세요.');
      const on = body.on !== false;
      o.pinned = o.pinned.filter((s) => !list.includes(s));
      if (on) o.pinned = [...list, ...o.pinned].slice(0, MAX_ORG_PINS);
      break;
    }
    case 'archive': {
      const list = orgIds(body.sessionIds ?? body.sessionId);
      if (!list.length) throw new DaemonHttpError(400, 'invalid_input', '세션을 골라 주세요.');
      const on = body.on !== false;
      const set = new Set(o.archived);
      for (const s of list) {
        if (on) set.add(s);
        else set.delete(s);
      }
      o.archived = [...set].slice(-MAX_ORG_IDS);
      if (on) o.pinned = o.pinned.filter((s) => !list.includes(s));
      break;
    }
    default:
      throw new DaemonHttpError(400, 'invalid_input', '알 수 없는 정리 동작이에요.');
  }

  const keys = Object.keys(o.assign);
  if (keys.length > MAX_ORG_IDS) {
    for (const k of keys.slice(0, keys.length - MAX_ORG_IDS)) delete o.assign[k];
  }
  o.updatedAt = new Date().toISOString();
  return { org: o, ...(folderId ? { folderId } : {}) };
}

export class DevOrgStore {
  private chain: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  private corruptBackedUp = false;

  constructor(readonly file: string) {}

  async read(): Promise<DevOrg> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyDevOrg();
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('organize.json must be a JSON object');
      }
    } catch {
      if (!this.corruptBackedUp) {
        this.corruptBackedUp = true;
        const backup = `${this.file}.corrupt.${Date.now()}`;
        await fs.copyFile(this.file, backup).catch(() => undefined);
      }
      return emptyDevOrg();
    }
    this.corruptBackedUp = false;
    const raw = parsed as Partial<DevOrg>;
    const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {});
    const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return {
      folders: Array.isArray(raw.folders) ? raw.folders.filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string') : [],
      names: obj(raw.names),
      assign: obj(raw.assign),
      pinned: arr(raw.pinned),
      archived: arr(raw.archived),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : emptyDevOrg().updatedAt,
    };
  }

  update(body: Record<string, unknown>): Promise<{ org: DevOrg; folderId?: string }> {
    const run = this.chain.catch(() => undefined).then(async () => {
      const r = applyDevOrg(await this.read(), body);
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(r.org, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
      return r;
    });
    this.chain = run;
    return run;
  }
}

/* ============================================================================
 *  LocalTelemetryStore (`telemetry.db` via node:sqlite, Zero-Postgres)
 * ========================================================================== */

export interface StoredUsageSnapshot {
  account: string;
  vendor: string;
  window: 'five_hour' | 'seven_day';
  utilization: number;
  resetsAt: string | null;
  status: string | null;
  estimated: boolean;
  at: string;
  raw?: Record<string, unknown>;
}

export interface StoredAuditEntry {
  at: string;
  actor: string;
  kind: string;
  ref: string;
  detail: Record<string, unknown>;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}

function tryOpenSqlite(dbPath: string): SqliteDatabaseLike | null {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite') as { DatabaseSync?: new (p: string) => SqliteDatabaseLike };
    if (!mod?.DatabaseSync) return null;
    fsSync.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new mod.DatabaseSync(dbPath);
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        account TEXT NOT NULL,
        vendor TEXT NOT NULL,
        window_name TEXT NOT NULL,
        utilization REAL NOT NULL,
        resets_at TEXT,
        status TEXT,
        estimated INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usage_snapshots_acct_win_at
        ON usage_snapshots(account, window_name, at DESC);
      CREATE TABLE IF NOT EXISTS llm_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        vendor TEXT NOT NULL,
        model TEXT NOT NULL,
        account TEXT,
        session_id TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        est_krw REAL NOT NULL DEFAULT 0,
        ok INTEGER NOT NULL DEFAULT 1,
        error_kind TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_llm_calls_at ON llm_calls(at DESC);
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        detail_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log(at DESC);
    `);
    return db;
  } catch {
    return null;
  }
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* corrupt JSON row */
  }
  return undefined;
}

const TELEMETRY_RETENTION_DAYS = 60;
const TELEMETRY_PRUNE_INTERVAL_MS = 24 * 3_600_000;

export class LocalTelemetryStore {
  private readonly db: SqliteDatabaseLike | null;
  private readonly snapshotsMem: StoredUsageSnapshot[] = [];
  private readonly auditMem: StoredAuditEntry[] = [];
  private readonly callsMem: DevUsageEvent[] = [];
  private lastPrunedAt = 0;

  constructor(readonly dbPath: string) {
    this.db = tryOpenSqlite(dbPath);
    if (this.db) {
      this.pruneOldRecords();
    }
  }

  private maybePrune(): void {
    if (!this.db) return;
    if (Date.now() - this.lastPrunedAt < TELEMETRY_PRUNE_INTERVAL_MS) return;
    this.pruneOldRecords();
  }

  pruneOldRecords(retentionDays = TELEMETRY_RETENTION_DAYS): void {
    this.lastPrunedAt = Date.now();
    if (!this.db) return;
    const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 86_400_000).toISOString();
    try {
      this.db.prepare('DELETE FROM usage_snapshots WHERE at < ?').run(cutoff);
      this.db.prepare('DELETE FROM llm_calls WHERE at < ?').run(cutoff);
      this.db.prepare('DELETE FROM audit_log WHERE at < ?').run(cutoff);
    } catch {
      /* non-fatal */
    }
  }

  get usingSqlite(): boolean {
    return this.db !== null;
  }

  recordRateLimit(reading: DevRateLimitReading): void {
    const account = reading.account ?? `${reading.vendor}-cli`;
    const at = reading.at || new Date().toISOString();
    const toIso = (unixSec?: number): string | null =>
      unixSec && Number.isFinite(unixSec) && unixSec > 0 ? new Date(unixSec * 1000).toISOString() : null;
    const raw = typeof reading.raw === 'object' && reading.raw !== null ? (reading.raw as Record<string, unknown>) : undefined;

    const rows: StoredUsageSnapshot[] = [];
    if (reading.fiveHour) {
      rows.push({
        account,
        vendor: reading.vendor,
        window: 'five_hour',
        utilization: reading.fiveHour.utilization,
        resetsAt: toIso(reading.fiveHour.resetsAt),
        status: reading.status ?? null,
        estimated: Boolean(reading.fiveHour.estimated),
        at,
        raw,
      });
    }
    if (reading.sevenDay) {
      rows.push({
        account,
        vendor: reading.vendor,
        window: 'seven_day',
        utilization: reading.sevenDay.utilization,
        resetsAt: toIso(reading.sevenDay.resetsAt),
        status: reading.status ?? null,
        estimated: Boolean(reading.sevenDay.estimated),
        at,
        raw,
      });
    }
    for (const r of rows) {
      if (this.db) {
        this.maybePrune();
        this.db
          .prepare(
            `INSERT INTO usage_snapshots (at, account, vendor, window_name, utilization, resets_at, status, estimated, raw_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(r.at, r.account, r.vendor, r.window, r.utilization, r.resetsAt, r.status, r.estimated ? 1 : 0, r.raw ? JSON.stringify(r.raw) : null);
      } else {
        this.snapshotsMem.push(r);
        if (this.snapshotsMem.length > 500) this.snapshotsMem.splice(0, this.snapshotsMem.length - 500);
      }
    }
  }

  latestSnapshots(): StoredUsageSnapshot[] {
    if (this.db) {
      const rows = this.db
        .prepare(
          `SELECT s.at, s.account, s.vendor, s.window_name, s.utilization, s.resets_at, s.status, s.estimated, s.raw_json
           FROM usage_snapshots s
           INNER JOIN (
             SELECT account, window_name, MAX(id) AS max_id
             FROM usage_snapshots
             GROUP BY account, window_name
           ) m ON s.id = m.max_id`,
        )
        .all();
      return rows.map((r) => {
        const parsedRaw = safeJsonParseObject(r.raw_json);
        return {
          at: String(r.at),
          account: String(r.account),
          vendor: String(r.vendor),
          window: r.window_name === 'seven_day' ? 'seven_day' : 'five_hour',
          utilization: Number(r.utilization) || 0,
          resetsAt: typeof r.resets_at === 'string' ? r.resets_at : null,
          status: typeof r.status === 'string' ? r.status : null,
          estimated: Number(r.estimated) === 1,
          ...(parsedRaw ? { raw: parsedRaw } : {}),
        };
      });
    }
    const latest = new Map<string, StoredUsageSnapshot>();
    for (const s of this.snapshotsMem) latest.set(`${s.account}:${s.window}`, s);
    return [...latest.values()];
  }

  recordLlmCall(ev: DevUsageEvent): void {
    if (this.db) {
      this.maybePrune();
      this.db
        .prepare(
          `INSERT INTO llm_calls (at, vendor, model, account, session_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd, est_krw, ok, error_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ev.at,
          ev.vendor,
          ev.model,
          ev.account ?? null,
          ev.sessionId ?? null,
          ev.inputTokens,
          ev.outputTokens,
          ev.cacheReadTokens,
          ev.cacheWriteTokens,
          ev.costUsd,
          ev.estKrw,
          ev.ok ? 1 : 0,
          ev.errorKind ?? null,
        );
    } else {
      this.callsMem.push(ev);
      if (this.callsMem.length > 1000) this.callsMem.splice(0, this.callsMem.length - 1000);
    }
  }

  recordAudit(actor: string, kind: string, ref: string, detail: Record<string, unknown> = {}): void {
    const at = new Date().toISOString();
    if (this.db) {
      this.maybePrune();
      this.db
        .prepare(`INSERT INTO audit_log (at, actor, kind, ref, detail_json) VALUES (?, ?, ?, ?, ?)`)
        .run(at, actor, kind, ref, JSON.stringify(detail));
    } else {
      this.auditMem.push({ at, actor, kind, ref, detail });
      if (this.auditMem.length > 500) this.auditMem.splice(0, this.auditMem.length - 500);
    }
  }

  recentAudit(limit = 50): StoredAuditEntry[] {
    if (this.db) {
      const rows = this.db
        .prepare(`SELECT at, actor, kind, ref, detail_json FROM audit_log ORDER BY id DESC LIMIT ?`)
        .all(Math.min(500, Math.max(1, limit)));
      return rows.map((r) => ({
        at: String(r.at),
        actor: String(r.actor),
        kind: String(r.kind),
        ref: String(r.ref),
        detail: safeJsonParseObject(r.detail_json) ?? {},
      }));
    }
    return this.auditMem.slice(-limit).reverse();
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
  }
}

/* ============================================================================
 *  DaemonSettingsStore (`settings.json`, mode 0600)
 * ========================================================================== */

export type ConnectionMode = 'relay' | 'tailscale' | 'local';

export interface DaemonSettings {
  connectionMode: ConnectionMode;
  relayUrl?: string;
  tailscaleUrl?: string;
  defaultAutoOrchestrate: boolean;
  defaultWorktree: boolean;
  workspaceRoot?: string;
  notifyChat: boolean;
  notifyApprovals: boolean;
  notifySessionDone: boolean;
  /** Write-only Gemini API key for Nano Banana 3 image generation (persisted in mode 0600 settings.json, never echoed back by API). */
  geminiApiKey?: string;
  /** Default image generation model (defaults to `gemini-nano-banana-3`). */
  imageModel?: string;
}

export interface DaemonSettingsStoreOptions {
  file: string;
  defaultRelayUrl?: string;
}

const CONNECTION_MODES = new Set<ConnectionMode>(['relay', 'tailscale', 'local']);

export function isConnectionMode(v: unknown): v is ConnectionMode {
  return typeof v === 'string' && CONNECTION_MODES.has(v as ConnectionMode);
}

export function defaultDaemonSettings(defaultRelayUrl?: string): DaemonSettings {
  const relayUrl = validatePairingBaseUrl(defaultRelayUrl);
  return {
    connectionMode: relayUrl ? 'relay' : 'local',
    ...(relayUrl ? { relayUrl } : {}),
    defaultAutoOrchestrate: true,
    defaultWorktree: true,
    notifyChat: true,
    notifyApprovals: true,
    notifySessionDone: true,
  };
}

function validateWorkspaceRootSetting(raw: unknown): string | undefined {
  if (raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new DaemonHttpError(400, 'invalid_settings', 'workspaceRoot must be a string or null.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) {
    throw new DaemonHttpError(400, 'invalid_settings', 'workspaceRoot contains invalid characters or exceeds 512 chars.');
  }
  return trimmed;
}

function validateOptionalUrlSetting(field: 'relayUrl' | 'tailscaleUrl', raw: unknown): string | undefined {
  if (raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new DaemonHttpError(400, 'invalid_settings', `${field} must be a URL string or null.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = validatePairingBaseUrl(trimmed);
  if (!normalized) {
    throw new DaemonHttpError(400, 'invalid_settings', `${field} must be a valid http(s) URL.`);
  }
  return normalized;
}

export function validateAndApplySettingsPatch(
  current: DaemonSettings,
  patch: Record<string, unknown>,
): DaemonSettings {
  const next: DaemonSettings = { ...current };

  if (patch.connectionMode !== undefined) {
    if (!isConnectionMode(patch.connectionMode)) {
      throw new DaemonHttpError(400, 'invalid_settings', 'connectionMode must be one of: relay, tailscale, local.');
    }
    next.connectionMode = patch.connectionMode;
  }

  if (patch.relayUrl !== undefined) {
    const validated = validateOptionalUrlSetting('relayUrl', patch.relayUrl);
    if (validated) next.relayUrl = validated;
    else delete next.relayUrl;
  }

  if (patch.tailscaleUrl !== undefined) {
    const validated = validateOptionalUrlSetting('tailscaleUrl', patch.tailscaleUrl);
    if (validated) next.tailscaleUrl = validated;
    else delete next.tailscaleUrl;
  }

  if (patch.workspaceRoot !== undefined) {
    const validated = validateWorkspaceRootSetting(patch.workspaceRoot);
    if (validated) next.workspaceRoot = validated;
    else delete next.workspaceRoot;
  }

  const boolFields = [
    'defaultAutoOrchestrate',
    'defaultWorktree',
    'notifyChat',
    'notifyApprovals',
    'notifySessionDone',
  ] as const;

  for (const key of boolFields) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') {
        throw new DaemonHttpError(400, 'invalid_settings', `${key} must be a boolean.`);
      }
      next[key] = patch[key];
    }
  }

  if (patch.geminiApiKey !== undefined) {
    if (patch.geminiApiKey === null) {
      delete next.geminiApiKey;
    } else if (typeof patch.geminiApiKey === 'string') {
      const trimmed = patch.geminiApiKey.trim();
      if (!trimmed) {
        delete next.geminiApiKey;
      } else {
        if (trimmed.length > 256 || /[\s\0]/.test(trimmed)) {
          throw new DaemonHttpError(400, 'invalid_settings', 'geminiApiKey contains invalid characters or exceeds 256 chars.');
        }
        next.geminiApiKey = trimmed;
      }
    } else {
      throw new DaemonHttpError(400, 'invalid_settings', 'geminiApiKey must be a string or null.');
    }
  }

  if (patch.imageModel !== undefined) {
    if (patch.imageModel === null) {
      delete next.imageModel;
    } else if (typeof patch.imageModel === 'string') {
      const trimmed = patch.imageModel.trim();
      if (!trimmed) {
        delete next.imageModel;
      } else {
        if (!/^[a-zA-Z0-9._-]{2,80}$/.test(trimmed)) {
          throw new DaemonHttpError(400, 'invalid_settings', 'imageModel contains invalid characters.');
        }
        next.imageModel = trimmed;
      }
    } else {
      throw new DaemonHttpError(400, 'invalid_settings', 'imageModel must be a string or null.');
    }
  }

  return next;
}

export class DaemonSettingsStore {
  readonly file: string;
  private readonly defaultRelayUrl?: string;
  private readonly changeListeners = new Set<(settings: DaemonSettings) => void>();
  private cached?: DaemonSettings;
  private chain: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;

  constructor(opts: DaemonSettingsStoreOptions) {
    this.file = opts.file;
    this.defaultRelayUrl = validatePairingBaseUrl(opts.defaultRelayUrl);
  }

  /** Returns the latest known settings synchronously (defaults until first read/update). */
  current(): DaemonSettings {
    return this.cached ?? defaultDaemonSettings(this.defaultRelayUrl);
  }

  /** Subscribes to live settings updates persisted via `update()`. */
  onChange(fn: (settings: DaemonSettings) => void): () => void {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  }

  async read(): Promise<DaemonSettings> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const defaults = defaultDaemonSettings(this.defaultRelayUrl);
        this.cached = defaults;
        return defaults;
      }
      throw err;
    }

    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const defaults = defaultDaemonSettings(this.defaultRelayUrl);
        this.cached = defaults;
        return defaults;
      }
      raw = parsed as Record<string, unknown>;
    } catch {
      const defaults = defaultDaemonSettings(this.defaultRelayUrl);
      this.cached = defaults;
      return defaults;
    }

    const base = defaultDaemonSettings(this.defaultRelayUrl);
    const relayUrl =
      'relayUrl' in raw
        ? typeof raw.relayUrl === 'string'
          ? validatePairingBaseUrl(raw.relayUrl)
          : undefined
        : base.relayUrl;
    const tailscaleUrl =
      typeof raw.tailscaleUrl === 'string' ? validatePairingBaseUrl(raw.tailscaleUrl) : undefined;
    const workspaceRoot =
      typeof raw.workspaceRoot === 'string' && raw.workspaceRoot.trim() && !/[\0\r\n]/.test(raw.workspaceRoot)
        ? raw.workspaceRoot.trim().slice(0, 512)
        : undefined;
    const connectionMode: ConnectionMode = isConnectionMode(raw.connectionMode)
      ? raw.connectionMode
      : relayUrl
        ? 'relay'
        : 'local';

    const geminiApiKey =
      typeof raw.geminiApiKey === 'string' && raw.geminiApiKey.trim() && raw.geminiApiKey.trim().length <= 256 && !/[\s\0]/.test(raw.geminiApiKey.trim())
        ? raw.geminiApiKey.trim()
        : undefined;
    const imageModel =
      typeof raw.imageModel === 'string' && /^[a-zA-Z0-9._-]{2,80}$/.test(raw.imageModel.trim())
        ? raw.imageModel.trim()
        : undefined;

    const resolved: DaemonSettings = {
      connectionMode,
      ...(relayUrl ? { relayUrl } : {}),
      ...(tailscaleUrl ? { tailscaleUrl } : {}),
      defaultAutoOrchestrate:
        typeof raw.defaultAutoOrchestrate === 'boolean' ? raw.defaultAutoOrchestrate : base.defaultAutoOrchestrate,
      defaultWorktree:
        typeof raw.defaultWorktree === 'boolean' ? raw.defaultWorktree : base.defaultWorktree,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      notifyChat: typeof raw.notifyChat === 'boolean' ? raw.notifyChat : base.notifyChat,
      notifyApprovals:
        typeof raw.notifyApprovals === 'boolean' ? raw.notifyApprovals : base.notifyApprovals,
      notifySessionDone:
        typeof raw.notifySessionDone === 'boolean' ? raw.notifySessionDone : base.notifySessionDone,
      ...(geminiApiKey ? { geminiApiKey } : {}),
      ...(imageModel ? { imageModel } : {}),
    };
    this.cached = resolved;
    return resolved;
  }

  update(patch: Record<string, unknown>): Promise<DaemonSettings> {
    const run = this.chain.catch(() => undefined).then(async () => {
      const current = await this.read();
      const next = validateAndApplySettingsPatch(current, patch);
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
      this.cached = next;
      for (const fn of this.changeListeners) {
        try {
          fn(next);
        } catch {
          /* isolate listener errors */
        }
      }
      return next;
    });
    this.chain = run;
    return run;
  }
}
