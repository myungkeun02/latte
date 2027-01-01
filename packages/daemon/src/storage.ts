/**
 * Zero-Postgres local persistence for `@ax-devstudio/daemon`:
 * `AppDeviceStore`, `DevOrgStore`, `LocalTelemetryStore`, and `DaemonSettingsStore`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DevRateLimitReading, DevUsageEvent } from '@ax-devstudio/core';

let atomicTmpSeq = 0;

export async function atomicWriteJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${++atomicTmpSeq}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

export const expandHomePath = (raw: string, userHome = os.homedir()): string =>
  raw === '~' ? userHome : raw.startsWith('~/') ? path.join(userHome, raw.slice(2)) : raw;

const slugifyHost = (raw: string, maxLen: number): string =>
  raw.trim().toLowerCase().replace(/\.local$/i, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen);

export function resolveStudioHome(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = explicit?.trim() || env.AX_STUDIO_HOME?.trim();
  return raw ? path.resolve(raw) : path.join(env.HOME ?? os.homedir(), '.ax-devstudio');
}

export function resolveDefaultHostId(explicit?: string): string {
  const cleaned = explicit?.trim() ? slugifyHost(explicit, 31) : '';
  if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
  const host = slugifyHost(os.hostname(), 31);
  return host && /^[a-z0-9]/.test(host) ? host : 'local';
}

export const resolveDefaultHostLabel = (explicit?: string): string =>
  explicit?.trim() || os.hostname().replace(/\.local$/i, '') || 'Local Machine';

export function generateDefaultMachineId(hostname?: string, randHex?: string): string {
  const base = slugifyHost(hostname ?? os.hostname(), 26);
  const prefix = base && /^[a-z0-9]/.test(base) ? base : 'mac';
  const suffix = (randHex ?? randomBytes(2).toString('hex')).toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 4).padEnd(4, '0');
  return `${prefix}-${suffix}`;
}

export function parseWorkspaceRoots(raw?: string, userHome = os.homedir()): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  let items = trimmed.split(':');
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) items = parsed.filter((x): x is string => typeof x === 'string');
    } catch { /* fallback to colon split */ }
  }
  return [...new Set(items.map((s) => s.trim()).filter(Boolean).map((s) => path.resolve(expandHomePath(s, userHome))))];
}

export interface SavedRelayCredentials {
  relayUrl: string;
  machineId: string;
  machineSecret: string;
  registeredAt: string;
}

export const normalizeRelayUrl = (url: string): string => url.trim().replace(/\/+$/, '');

export async function loadRelayCredentials(axHome: string): Promise<SavedRelayCredentials | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(axHome, 'relay.json'), 'utf8')) as Partial<SavedRelayCredentials>;
    if (typeof raw.relayUrl === 'string' && raw.relayUrl.trim() && typeof raw.machineId === 'string' && raw.machineId.trim() && typeof raw.machineSecret === 'string' && raw.machineSecret.trim()) {
      return {
        relayUrl: normalizeRelayUrl(raw.relayUrl),
        machineId: raw.machineId.trim(),
        machineSecret: raw.machineSecret.trim(),
        registeredAt: typeof raw.registeredAt === 'string' ? raw.registeredAt : new Date(0).toISOString(),
      };
    }
  } catch { /* missing or invalid */ }
  return undefined;
}

export async function saveRelayCredentials(axHome: string, creds: SavedRelayCredentials): Promise<string> {
  const file = path.join(axHome, 'relay.json');
  await atomicWriteJson(file, {
    relayUrl: normalizeRelayUrl(creds.relayUrl),
    machineId: creds.machineId.trim(),
    machineSecret: creds.machineSecret.trim(),
    registeredAt: creds.registeredAt || new Date().toISOString(),
  });
  return file;
}

export function validatePairingBaseUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString().replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}

export class DaemonHttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly easy: string) {
    super(easy);
    this.name = 'DaemonHttpError';
  }
}

/* ============================================================================
 *  Generic Serialized Atomic JsonStore<T>
 * ========================================================================== */

export class JsonStore<T> {
  readonly file: string;
  private chain: Promise<unknown> = Promise.resolve();
  private corruptBackedUp = false;

  constructor(private readonly opts: {
    file: string;
    empty: () => T;
    parse: (raw: unknown) => T;
    onCorrupt: 'throw' | 'fallback_backup' | 'fallback_silent';
    label?: string;
  }) {
    this.file = opts.file;
  }

  async read(): Promise<T> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.opts.empty();
      throw err;
    }
    try {
      const parsed = this.opts.parse(JSON.parse(text));
      this.corruptBackedUp = false;
      return parsed;
    } catch (err) {
      if (this.opts.onCorrupt === 'fallback_silent') return this.opts.empty();
      const reason = err instanceof Error ? err.message : String(err);
      let backup: string | undefined;
      if (!this.corruptBackedUp) {
        this.corruptBackedUp = true;
        backup = `${this.file}.corrupt.${Date.now()}`;
        await fs.copyFile(this.file, backup).catch(() => undefined);
      }
      if (this.opts.onCorrupt === 'fallback_backup') return this.opts.empty();
      const label = this.opts.label ?? 'JSON store';
      throw new Error(backup ? `Corrupted ${label} at ${this.file} (backed up to ${backup}): ${reason}` : `Corrupted ${label} at ${this.file}: ${reason}`);
    }
  }

  mutate<R>(fn: (data: T) => { next: T; value: R; changed: boolean }): Promise<R> {
    const run = this.chain.catch(() => undefined).then(async () => {
      const { next, value, changed } = fn(await this.read());
      if (changed) await atomicWriteJson(this.file, next);
      return value;
    });
    this.chain = run;
    return run;
  }
}

function notifyListeners<T>(listeners: Set<(val: T) => void>, val: T): void {
  for (const fn of listeners) { try { fn(val); } catch { /* isolate */ } }
}

/* ============================================================================
 *  AppDeviceStore (`devices.json`)
 * ========================================================================== */

export interface AppDevicePush { token: string; environment: 'development' | 'production'; topic: string; updatedAt: string; }
export type DevicePlatform = 'ios' | 'android' | 'macos';
export interface AppDevice {
  id: string; name: string; platform: DevicePlatform; tokenHash: string;
  previous?: { hash: string; validUntil: string };
  createdAt: string; rotatedAt: string; lastSeenAt?: string;
  failures: number; lockedAt?: string; revokedAt?: string;
  push?: AppDevicePush; lastPushEnvironment?: 'development' | 'production';
  appVersion?: string; appPlatform?: 'ios' | 'macos'; appVersionAt?: string;
}
export interface PendingPairing {
  nonce: string; codeHash: string; name: string; platform: DevicePlatform;
  baseUrl?: string; expiresAt: string; attempts: number; usedAt?: string;
}
export type PairingRecord = PendingPairing;
export interface DeviceFile { v: 1; devices: AppDevice[]; pairings: PendingPairing[]; }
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

export const hashToken = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function newDeviceId(random: (n: number) => Buffer): string {
  const bytes = random(8);
  let id = 'd_';
  for (let i = 0; i < 8; i++) id += BASE32[bytes[i]! % BASE32.length];
  return id;
}

function makeRoom(devices: AppDevice[]): void {
  while (devices.length >= MAX_DEVICES) {
    const oldest = (onlyRevoked: boolean) =>
      devices.reduce((best, d, i) => (onlyRevoked && !d.revokedAt ? best : best === -1 || Date.parse(d.createdAt) < Date.parse(devices[best]!.createdAt) ? i : best), -1);
    const idx = oldest(true);
    devices.splice(idx !== -1 ? idx : oldest(false), 1);
  }
}

export class AppDeviceStore {
  readonly file: string;
  private readonly store: JsonStore<DeviceFile>;
  private readonly now: () => Date;
  private readonly random: (n: number) => Buffer;
  private readonly revokeListeners = new Set<(deviceId: string) => void>();

  constructor(opts: { file: string; now?: () => Date; random?: (n: number) => Buffer }) {
    this.file = opts.file;
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => randomBytes(n));
    this.store = new JsonStore<DeviceFile>({
      file: opts.file,
      label: 'devices store',
      onCorrupt: 'throw',
      empty: () => ({ v: 1, devices: [], pairings: [] }),
      parse: (raw) => {
        const obj = raw as Record<string, unknown>;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || obj.v !== 1 || !Array.isArray(obj.devices) || !Array.isArray(obj.pairings)) {
          throw new Error('devices.json must have { v: 1, devices: [], pairings: [] }');
        }
        return { v: 1, devices: obj.devices as AppDevice[], pairings: obj.pairings as PendingPairing[] };
      },
    });
  }

  onRevoke(fn: (deviceId: string) => void): () => void {
    this.revokeListeners.add(fn);
    return () => { this.revokeListeners.delete(fn); };
  }

  read(): Promise<DeviceFile> { return this.store.read(); }

  private mutate<R>(fn: (file: DeviceFile) => { value: R; changed: boolean }): Promise<R> {
    return this.store.mutate((file) => ({ next: file, ...fn(file) }));
  }

  private mutateDevice<R>(id: string, activeOnly: boolean, missing: R, fn: (d: AppDevice) => { value: R; changed: boolean }): Promise<R> {
    return this.mutate((file) => {
      const d = file.devices.find((x) => x.id === id && (!activeOnly || !x.revokedAt));
      return d ? fn(d) : { value: missing, changed: false };
    });
  }

  createPairing(input: { name: string; platform: DevicePlatform; baseUrl?: string }): Promise<{ nonce: string; code: string; expiresAt: string; baseUrl?: string }> {
    return this.mutate((file) => {
      const now = this.now();
      const nonce = this.random(16).toString('base64url');
      const code = String(this.random(4).readUInt32BE(0) % 1_000_000).padStart(6, '0');
      const baseUrl = validatePairingBaseUrl(input.baseUrl);
      const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
      const cutoff = now.getTime() - PRUNE_PAIRINGS_AFTER_MS;
      file.pairings = file.pairings.filter((p) => Date.parse(p.expiresAt) > cutoff);
      file.pairings.push({ nonce, codeHash: hashToken(code), name: input.name.trim() || 'Device', platform: input.platform, ...(baseUrl ? { baseUrl } : {}), expiresAt, attempts: 0 });
      return { value: { nonce, code, expiresAt, ...(baseUrl ? { baseUrl } : {}) }, changed: true };
    });
  }

  exchange(nonce: string, code: string): Promise<PairingExchange> {
    return this.mutate<PairingExchange>((file) => {
      const now = this.now();
      const p = file.pairings.find((x) => x.nonce === nonce);
      if (!p || typeof p.codeHash !== 'string' || typeof p.expiresAt !== 'string' || p.usedAt || now.getTime() >= Date.parse(p.expiresAt)) {
        return { value: { status: 'expired' }, changed: false };
      }
      if (Number(p.attempts) >= MAX_ATTEMPTS) return { value: { status: 'burned' }, changed: false };
      if (!sameHash(p.codeHash, hashToken(code))) {
        p.attempts = (Number(p.attempts) || 0) + 1;
        return { value: { status: 'wrong', attemptsLeft: Math.max(0, MAX_ATTEMPTS - p.attempts) }, changed: true };
      }
      p.usedAt = now.toISOString();
      const token = this.random(32).toString('base64url');
      let id = newDeviceId(this.random);
      while (file.devices.some((d) => d.id === id)) id = newDeviceId(this.random);
      const nowIso = now.toISOString();
      const device: AppDevice = { id, name: p.name, platform: p.platform, tokenHash: hashToken(token), createdAt: nowIso, rotatedAt: nowIso, failures: 0 };
      makeRoom(file.devices);
      file.devices.push(device);
      const pairingBaseUrl = validatePairingBaseUrl(p.baseUrl);
      return { value: { status: 'ok', device, token, ...(pairingBaseUrl ? { pairingBaseUrl } : {}) }, changed: true };
    });
  }

  async authenticate(token: string): Promise<AppDevice | undefined> {
    if (typeof token !== 'string' || !token) return undefined;
    const hash = hashToken(token);
    const now = this.now().getTime();
    return (await this.read()).devices.find(
      (d) => !d.revokedAt && ((typeof d.tokenHash === 'string' && d.tokenHash && sameHash(d.tokenHash, hash)) || (d.previous && typeof d.previous.hash === 'string' && now < Date.parse(d.previous.validUntil) && sameHash(d.previous.hash, hash))),
    );
  }

  async byId(id: string): Promise<AppDevice | undefined> { return (await this.read()).devices.find((d) => d.id === id); }
  async listActive(): Promise<AppDevice[]> { return (await this.read()).devices.filter((d) => !d.revokedAt); }

  recordSuccess(id: string, meta?: { appVersion?: string; appPlatform?: 'ios' | 'macos' }): Promise<void> {
    return this.mutateDevice<void>(id, false, undefined, (d) => {
      const now = this.now();
      const prevSeenMs = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0;
      const shouldTouch = !Number.isFinite(prevSeenMs) || now.getTime() - prevSeenMs > 30_000;
      const versionChanged = (meta?.appVersion && meta.appVersion !== d.appVersion) || (meta?.appPlatform && meta.appPlatform !== d.appPlatform);
      if (!shouldTouch && !versionChanged && d.failures === 0 && !d.lockedAt) return { value: undefined, changed: false };
      const nowIso = now.toISOString();
      d.lastSeenAt = nowIso;
      d.failures = 0;
      delete d.lockedAt;
      if (meta?.appVersion) { d.appVersion = meta.appVersion; d.appVersionAt = nowIso; }
      if (meta?.appPlatform) d.appPlatform = meta.appPlatform;
      return { value: undefined, changed: true };
    });
  }

  recordFailure(id: string): Promise<AppDevice | undefined> {
    return this.mutateDevice<AppDevice | undefined>(id, false, undefined, (d) => {
      d.failures = (Number(d.failures) || 0) + 1;
      if (d.failures >= LOCK_AFTER_FAILURES) d.lockedAt = this.now().toISOString();
      return { value: d, changed: true };
    });
  }

  rotate(id: string): Promise<string | undefined> {
    return this.mutateDevice<string | undefined>(id, true, undefined, (d) => {
      const now = this.now();
      const token = this.random(32).toString('base64url');
      d.previous = { hash: d.tokenHash, validUntil: new Date(now.getTime() + PREVIOUS_TTL_MS).toISOString() };
      d.tokenHash = hashToken(token);
      d.rotatedAt = now.toISOString();
      d.failures = 0;
      delete d.lockedAt;
      return { value: token, changed: true };
    });
  }

  async findDeviceForFailure(token?: string, deviceIdHint?: string): Promise<string | undefined> {
    const file = await this.read().catch(() => undefined);
    if (!file) return undefined;
    if (deviceIdHint) {
      const byHint = file.devices.find((d) => d.id === deviceIdHint && !d.revokedAt);
      if (byHint) return byHint.id;
    }
    if (typeof token === 'string' && token) {
      const hash = hashToken(token);
      return file.devices.find((d) => !d.revokedAt && typeof d.previous?.hash === 'string' && sameHash(d.previous.hash, hash))?.id;
    }
    return undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const revoked = await this.mutateDevice(id, true, false, (d) => {
      d.revokedAt = this.now().toISOString();
      delete d.push;
      delete d.previous;
      return { value: true, changed: true };
    });
    if (revoked) notifyListeners(this.revokeListeners, id);
    return revoked;
  }

  registerPush(id: string, push: { token: string; environment: 'development' | 'production'; topic: string }): Promise<boolean> {
    return this.mutateDevice(id, true, false, (d) => {
      d.push = { ...push, updatedAt: this.now().toISOString() };
      d.lastPushEnvironment = push.environment;
      return { value: true, changed: true };
    });
  }

  clearPush(id: string, expectedToken?: string): Promise<boolean> {
    return this.mutateDevice(id, false, false, (d) => {
      if (!d.push || (expectedToken && d.push.token !== expectedToken)) return { value: false, changed: false };
      delete d.push;
      return { value: true, changed: true };
    });
  }
}

/* ============================================================================
 *  DevOrgStore (`organize.json`)
 * ========================================================================== */

export interface DevOrgFolder { id: string; name: string; }
export interface DevOrg {
  folders: DevOrgFolder[]; names: Record<string, string>; assign: Record<string, string>;
  pinned: string[]; archived: string[]; updatedAt: string;
}

const MAX_ORG_IDS = 20_000;
const MAX_ORG_PINS = 200;
const MAX_ORG_FOLDERS = 200;
const MAX_ORG_NAMES = 500;

export const emptyDevOrg = (): DevOrg => ({ folders: [], names: {}, assign: {}, pinned: [], archived: [], updatedAt: new Date(0).toISOString() });
const orgStr = (v: unknown, max = 400): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const orgIds = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map((x) => orgStr(x)).filter(Boolean))].slice(0, 500);
function orgName(v: unknown): string {
  const s = orgStr(v, 200).replace(/\s+/g, ' ');
  if (!s) throw new DaemonHttpError(400, 'invalid_input', '폴더 이름을 적어 주세요.');
  return s.slice(0, 60);
}

export function applyDevOrg(cur: DevOrg, body: Record<string, unknown>, newId = () => `f_${randomBytes(5).toString('hex')}`): { org: DevOrg; folderId?: string } {
  const o: DevOrg = structuredClone(cur);
  const op = orgStr(body.op);
  let folderId: string | undefined;
  const isCustom = (k: string) => o.folders.some((f) => f.id === k);

  switch (op) {
    case 'createFolder':
      if (o.folders.length >= MAX_ORG_FOLDERS) throw new DaemonHttpError(400, 'too_many', '폴더가 너무 많아요.');
      folderId = newId();
      o.folders.push({ id: folderId, name: orgName(body.name) });
      for (const s of orgIds(body.sessionIds)) o.assign[s] = folderId;
      break;
    case 'renameFolder': {
      const key = orgStr(body.key);
      if (!key) throw new DaemonHttpError(400, 'invalid_input', '어느 폴더인지 알려 주세요.');
      const f = o.folders.find((x) => x.id === key);
      const n = orgStr(body.name, 200) ? orgName(body.name) : '';
      if (f) {
        if (!n) throw new DaemonHttpError(400, 'invalid_input', '폴더 이름을 적어 주세요.');
        f.name = n;
      } else if (n) {
        if (!(key in o.names) && Object.keys(o.names).length >= MAX_ORG_NAMES) throw new DaemonHttpError(400, 'too_many', '이름을 바꾼 폴더가 너무 많아요.');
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
      const pos = new Map(orgIds(body.keys).map((k, i) => [k, i]));
      o.folders.sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
      break;
    }
    case 'move': {
      const list = orgIds(body.sessionIds);
      if (!list.length) throw new DaemonHttpError(400, 'invalid_input', '옮길 세션을 골라 주세요.');
      const to = orgStr(body.folder);
      if (to.startsWith('f_') && !isCustom(to)) throw new DaemonHttpError(409, 'stale_folder', '그 폴더는 이미 지워졌어요. 목록을 새로 불러올게요.');
      for (const s of list) { if (!to) delete o.assign[s]; else o.assign[s] = to; }
      break;
    }
    case 'pin':
    case 'archive': {
      const list = orgIds(body.sessionIds ?? body.sessionId);
      if (!list.length) throw new DaemonHttpError(400, 'invalid_input', '세션을 골라 주세요.');
      const on = body.on !== false;
      if (op === 'pin') {
        o.pinned = o.pinned.filter((s) => !list.includes(s));
        if (on) o.pinned = [...list, ...o.pinned].slice(0, MAX_ORG_PINS);
      } else {
        const set = new Set(o.archived);
        for (const s of list) on ? set.add(s) : set.delete(s);
        o.archived = [...set].slice(-MAX_ORG_IDS);
        if (on) o.pinned = o.pinned.filter((s) => !list.includes(s));
      }
      break;
    }
    default:
      throw new DaemonHttpError(400, 'invalid_input', '알 수 없는 정리 동작이에요.');
  }

  const keys = Object.keys(o.assign);
  if (keys.length > MAX_ORG_IDS) for (const k of keys.slice(0, keys.length - MAX_ORG_IDS)) delete o.assign[k];
  o.updatedAt = new Date().toISOString();
  return { org: o, ...(folderId ? { folderId } : {}) };
}

export class DevOrgStore {
  private readonly store: JsonStore<DevOrg>;

  constructor(readonly file: string) {
    this.store = new JsonStore<DevOrg>({
      file,
      onCorrupt: 'fallback_backup',
      empty: emptyDevOrg,
      parse: (parsed) => {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('organize.json must be a JSON object');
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
      },
    });
  }

  read(): Promise<DevOrg> { return this.store.read(); }
  update(body: Record<string, unknown>): Promise<{ org: DevOrg; folderId?: string }> {
    return this.store.mutate((cur) => { const r = applyDevOrg(cur, body); return { next: r.org, value: r, changed: true }; });
  }
}

/* ============================================================================
 *  LocalTelemetryStore (`telemetry.db` via node:sqlite, Zero-Postgres)
 * ========================================================================== */

export interface StoredUsageSnapshot {
  account: string; vendor: string; window: 'five_hour' | 'seven_day';
  utilization: number; resetsAt: string | null; status: string | null;
  estimated: boolean; at: string; raw?: Record<string, unknown>;
}
export interface StoredAuditEntry { at: string; actor: string; kind: string; ref: string; detail: Record<string, unknown>; }

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

const TELEMETRY_SCHEMA_SQL = `
  PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS usage_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, account TEXT NOT NULL, vendor TEXT NOT NULL, window_name TEXT NOT NULL, utilization REAL NOT NULL, resets_at TEXT, status TEXT, estimated INTEGER NOT NULL DEFAULT 0, raw_json TEXT);
  CREATE INDEX IF NOT EXISTS idx_usage_snapshots_acct_win_at ON usage_snapshots(account, window_name, at DESC);
  CREATE TABLE IF NOT EXISTS llm_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL, account TEXT, session_id TEXT, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, est_krw REAL NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 1, error_kind TEXT);
  CREATE INDEX IF NOT EXISTS idx_llm_calls_at ON llm_calls(at DESC);
  CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, detail_json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log(at DESC);
`;

function tryOpenSqlite(dbPath: string): SqliteDatabaseLike | null {
  try {
    const mod = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync?: new (p: string) => SqliteDatabaseLike };
    if (!mod?.DatabaseSync) return null;
    fsSync.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const db = new mod.DatabaseSync(dbPath);
    db.exec(TELEMETRY_SCHEMA_SQL);
    return db;
  } catch {
    return null;
  }
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const p: unknown = JSON.parse(raw);
    if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
  } catch { /* corrupt JSON row */ }
  return undefined;
}

function capPush<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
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
    if (this.db) this.pruneOldRecords();
  }

  get usingSqlite(): boolean { return this.db !== null; }

  private execWrite(sql: string, ...params: unknown[]): void {
    if (!this.db) return;
    if (Date.now() - this.lastPrunedAt >= TELEMETRY_PRUNE_INTERVAL_MS) this.pruneOldRecords();
    this.db.prepare(sql).run(...params);
  }

  pruneOldRecords(retentionDays = TELEMETRY_RETENTION_DAYS): void {
    this.lastPrunedAt = Date.now();
    if (!this.db) return;
    const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 86_400_000).toISOString();
    try {
      for (const table of ['usage_snapshots', 'llm_calls', 'audit_log']) this.db.prepare(`DELETE FROM ${table} WHERE at < ?`).run(cutoff);
    } catch { /* non-fatal */ }
  }

  recordRateLimit(reading: DevRateLimitReading): void {
    const account = reading.account ?? `${reading.vendor}-cli`;
    const at = reading.at || new Date().toISOString();
    const toIso = (s?: number) => (s && Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);
    const raw = typeof reading.raw === 'object' && reading.raw !== null ? (reading.raw as Record<string, unknown>) : undefined;

    for (const [window, w] of [['five_hour', reading.fiveHour], ['seven_day', reading.sevenDay]] as const) {
      if (!w) continue;
      const r: StoredUsageSnapshot = { account, vendor: reading.vendor, window, utilization: w.utilization, resetsAt: toIso(w.resetsAt), status: reading.status ?? null, estimated: Boolean(w.estimated), at, raw };
      if (this.db) {
        this.execWrite(
          `INSERT INTO usage_snapshots (at, account, vendor, window_name, utilization, resets_at, status, estimated, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.at, r.account, r.vendor, r.window, r.utilization, r.resetsAt, r.status, r.estimated ? 1 : 0, r.raw ? JSON.stringify(r.raw) : null,
        );
      } else {
        capPush(this.snapshotsMem, r, 500);
      }
    }
  }

  latestSnapshots(): StoredUsageSnapshot[] {
    if (this.db) {
      return this.db
        .prepare(`SELECT s.at, s.account, s.vendor, s.window_name, s.utilization, s.resets_at, s.status, s.estimated, s.raw_json FROM usage_snapshots s INNER JOIN (SELECT account, window_name, MAX(id) AS max_id FROM usage_snapshots GROUP BY account, window_name) m ON s.id = m.max_id`)
        .all()
        .map((r) => {
          const parsedRaw = safeJsonParseObject(r.raw_json);
          return {
            at: String(r.at), account: String(r.account), vendor: String(r.vendor),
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
      this.execWrite(
        `INSERT INTO llm_calls (at, vendor, model, account, session_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd, est_krw, ok, error_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ev.at, ev.vendor, ev.model, ev.account ?? null, ev.sessionId ?? null,
        ev.inputTokens, ev.outputTokens, ev.cacheReadTokens, ev.cacheWriteTokens, ev.costUsd, ev.estKrw, ev.ok ? 1 : 0, ev.errorKind ?? null,
      );
    } else {
      capPush(this.callsMem, ev, 1000);
    }
  }

  recordAudit(actor: string, kind: string, ref: string, detail: Record<string, unknown> = {}): void {
    const at = new Date().toISOString();
    if (this.db) this.execWrite(`INSERT INTO audit_log (at, actor, kind, ref, detail_json) VALUES (?, ?, ?, ?, ?)`, at, actor, kind, ref, JSON.stringify(detail));
    else capPush(this.auditMem, { at, actor, kind, ref, detail }, 500);
  }

  recentAudit(limit = 50): StoredAuditEntry[] {
    if (this.db) {
      return this.db
        .prepare(`SELECT at, actor, kind, ref, detail_json FROM audit_log ORDER BY id DESC LIMIT ?`)
        .all(Math.min(500, Math.max(1, limit)))
        .map((r) => ({ at: String(r.at), actor: String(r.actor), kind: String(r.kind), ref: String(r.ref), detail: safeJsonParseObject(r.detail_json) ?? {} }));
    }
    return this.auditMem.slice(-limit).reverse();
  }

  close(): void { try { this.db?.close(); } catch { /* already closed */ } }
}

/* ============================================================================
 *  DaemonSettingsStore (`settings.json`, mode 0600)
 * ========================================================================== */

export type ConnectionMode = 'relay' | 'tailscale' | 'local';
export interface DaemonSettings {
  connectionMode: ConnectionMode; relayUrl?: string; tailscaleUrl?: string;
  defaultAutoOrchestrate: boolean; defaultWorktree: boolean; workspaceRoot?: string;
  notifyChat: boolean; notifyApprovals: boolean; notifySessionDone: boolean;
  geminiApiKey?: string; imageModel?: string;
}
export interface DaemonSettingsStoreOptions { file: string; defaultRelayUrl?: string; }

const CONNECTION_MODES = new Set<ConnectionMode>(['relay', 'tailscale', 'local']);
const BOOL_SETTING_KEYS = ['defaultAutoOrchestrate', 'defaultWorktree', 'notifyChat', 'notifyApprovals', 'notifySessionDone'] as const;

type StrSettingKey = 'relayUrl' | 'tailscaleUrl' | 'workspaceRoot' | 'geminiApiKey' | 'imageModel';
const STR_SETTING_RULES: Record<StrSettingKey, { parse: (s: string) => string | undefined; invalidMsg: string; typeMsg?: string }> = {
  relayUrl: { parse: (s) => validatePairingBaseUrl(s), invalidMsg: 'relayUrl must be a valid http(s) URL.', typeMsg: 'relayUrl must be a URL string or null.' },
  tailscaleUrl: { parse: (s) => validatePairingBaseUrl(s), invalidMsg: 'tailscaleUrl must be a valid http(s) URL.', typeMsg: 'tailscaleUrl must be a URL string or null.' },
  workspaceRoot: { parse: (s) => (s.length <= 512 && !/[\0\r\n]/.test(s) ? s : undefined), invalidMsg: 'workspaceRoot contains invalid characters or exceeds 512 chars.' },
  geminiApiKey: { parse: (s) => (s.length <= 256 && !/[\s\0]/.test(s) ? s : undefined), invalidMsg: 'geminiApiKey contains invalid characters or exceeds 256 chars.' },
  imageModel: { parse: (s) => (/^[a-zA-Z0-9._-]{2,80}$/.test(s) ? s : undefined), invalidMsg: 'imageModel contains invalid characters.' },
};

export const isConnectionMode = (v: unknown): v is ConnectionMode => typeof v === 'string' && CONNECTION_MODES.has(v as ConnectionMode);

export function defaultDaemonSettings(defaultRelayUrl?: string): DaemonSettings {
  const relayUrl = validatePairingBaseUrl(defaultRelayUrl);
  return {
    connectionMode: relayUrl ? 'relay' : 'local',
    ...(relayUrl ? { relayUrl } : {}),
    defaultAutoOrchestrate: true, defaultWorktree: true, notifyChat: true, notifyApprovals: true, notifySessionDone: true,
  };
}

export function validateAndApplySettingsPatch(current: DaemonSettings, patch: Record<string, unknown>): DaemonSettings {
  const next: DaemonSettings = { ...current };
  if (patch.connectionMode !== undefined) {
    if (!isConnectionMode(patch.connectionMode)) throw new DaemonHttpError(400, 'invalid_settings', 'connectionMode must be one of: relay, tailscale, local.');
    next.connectionMode = patch.connectionMode;
  }
  for (const [key, rule] of Object.entries(STR_SETTING_RULES) as Array<[StrSettingKey, (typeof STR_SETTING_RULES)[StrSettingKey]]>) {
    if (patch[key] === undefined) continue;
    const raw = patch[key];
    if (raw === null) { delete next[key]; continue; }
    if (typeof raw !== 'string') throw new DaemonHttpError(400, 'invalid_settings', rule.typeMsg ?? `${key} must be a string or null.`);
    const trimmed = raw.trim();
    if (!trimmed) { delete next[key]; continue; }
    const ok = rule.parse(trimmed);
    if (!ok) throw new DaemonHttpError(400, 'invalid_settings', rule.invalidMsg);
    next[key] = ok;
  }
  for (const key of BOOL_SETTING_KEYS) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') throw new DaemonHttpError(400, 'invalid_settings', `${key} must be a boolean.`);
      next[key] = patch[key];
    }
  }
  return next;
}

export class DaemonSettingsStore {
  readonly file: string;
  private readonly defaultRelayUrl?: string;
  private readonly store: JsonStore<DaemonSettings>;
  private readonly changeListeners = new Set<(settings: DaemonSettings) => void>();
  private cached?: DaemonSettings;

  constructor(opts: DaemonSettingsStoreOptions) {
    this.file = opts.file;
    this.defaultRelayUrl = validatePairingBaseUrl(opts.defaultRelayUrl);
    this.store = new JsonStore<DaemonSettings>({
      file: opts.file,
      onCorrupt: 'fallback_silent',
      empty: () => defaultDaemonSettings(this.defaultRelayUrl),
      parse: (parsed) => {
        const base = defaultDaemonSettings(this.defaultRelayUrl);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
        const raw = parsed as Record<string, unknown>;
        const out: DaemonSettings = { ...base };
        for (const [key, rule] of Object.entries(STR_SETTING_RULES) as Array<[StrSettingKey, (typeof STR_SETTING_RULES)[StrSettingKey]]>) {
          if (key === 'relayUrl' && !(key in raw)) continue;
          const v = typeof raw[key] === 'string' && raw[key].trim() ? rule.parse(raw[key].trim()) : undefined;
          if (v) out[key] = v; else delete out[key];
        }
        out.connectionMode = isConnectionMode(raw.connectionMode) ? raw.connectionMode : out.relayUrl ? 'relay' : 'local';
        for (const key of BOOL_SETTING_KEYS) {
          if (typeof raw[key] === 'boolean') out[key] = raw[key];
        }
        return out;
      },
    });
  }

  current(): DaemonSettings { return this.cached ?? defaultDaemonSettings(this.defaultRelayUrl); }
  onChange(fn: (settings: DaemonSettings) => void): () => void {
    this.changeListeners.add(fn);
    return () => { this.changeListeners.delete(fn); };
  }

  async read(): Promise<DaemonSettings> { return (this.cached = await this.store.read()); }
  async update(patch: Record<string, unknown>): Promise<DaemonSettings> {
    const next = await this.store.mutate((cur) => { const u = validateAndApplySettingsPatch(cur, patch); return { next: u, value: u, changed: true }; });
    this.cached = next;
    notifyListeners(this.changeListeners, next);
    return next;
  }
}
