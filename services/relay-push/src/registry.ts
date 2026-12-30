import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { RelayLogger } from './security.js';

export const DEFAULT_REGISTRY_MAX_MACHINES = 5_000;
export const DEFAULT_SECRET_ROTATION_GRACE_MS = 24 * 60 * 60_000;
const DEFAULT_PERSIST_DEBOUNCE_MS = 500;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export const MACHINE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
export const RESERVED_MACHINE_IDS: ReadonlySet<string> = new Set([
  'www', 'api', 'relay', 'admin', 'root', 'auth', 'push',
  'tunnel', 'status', 'health', 'localhost', 'mail', 'static', 'assets',
]);

export interface MachineRecord {
  machineId: string;
  secretHash: string;
  previousSecretHash?: string;
  previousSecretExpiresAt?: string;
  accountId?: string;
  label?: string;
  createdAt: string;
  lastSeenAt?: string;
}

export interface RegisterMachineInput {
  machineId?: string;
  machineSecret?: string;
  accountId?: string;
  label?: string;
}

export interface RegisteredMachineResult {
  machineId: string;
  machineSecret: string;
  accountId?: string;
  label?: string;
  createdAt: string;
}

export interface RotatedMachineSecretResult {
  machineId: string;
  machineSecret: string;
  rotatedAt: string;
  previousSecretExpiresAt?: string;
}

export interface RotateSecretOptions {
  /** Grace window in ms during which the previous secret remains accepted. Defaults to 24h; pass 0 for immediate revocation. */
  graceWindowMs?: number;
}

export interface SeedMachineConfig extends RegisterMachineInput {
  machineId: string;
  secretHash?: string;
}

export interface RelayMachineRegistryOptions {
  statePath?: string;
  seedMachines?: SeedMachineConfig[];
  now?: () => Date;
  maxMachines?: number;
  log?: RelayLogger;
  persistDebounceMs?: number;
}

export const isReservedMachineId = (machineId: string): boolean => RESERVED_MACHINE_IDS.has(machineId.toLowerCase());
export const isValidMachineId = (machineId: string): boolean => MACHINE_ID_RE.test(machineId) && !RESERVED_MACHINE_IDS.has(machineId);
export const hashMachineSecret = (secret: string): string => crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
export const generateMachineId = (): string => `mac-${crypto.randomBytes(6).toString('hex')}`;
export const generateMachineSecret = (): string => `axm_${crypto.randomBytes(32).toString('base64url')}`;

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    return bufA.length === bufB.length && bufA.length > 0 && crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export class RegistryStorageError extends Error {
  readonly kind: 'load' | 'persist';

  constructor(kind: 'load' | 'persist', reason: string, options?: ErrorOptions) {
    super(`Registry ${kind} failed: ${reason}`, options);
    this.name = 'RegistryStorageError';
    this.kind = kind;
  }
}

export class RelayMachineRegistry {
  private readonly records = new Map<string, MachineRecord>();
  private readonly statePath?: string;
  private readonly now: () => Date;
  private readonly maxMachines: number;
  private readonly log?: RelayLogger;
  private readonly persistDebounceMs: number;
  private storageError?: string;
  private loadFailed = false;
  private stateVersion = 0;
  private persistedVersion = 0;
  private persistTimer?: NodeJS.Timeout;
  private pendingAsyncPersist = false;
  private activePersistPromise: Promise<void> | null = null;

  constructor(options: RelayMachineRegistryOptions = {}) {
    this.statePath = options.statePath;
    this.now = options.now ?? (() => new Date());
    this.maxMachines = Math.max(1, options.maxMachines ?? DEFAULT_REGISTRY_MAX_MACHINES);
    this.log = options.log;
    this.persistDebounceMs = Math.max(0, options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS);
    if (this.statePath) this.loadFromDisk();

    for (const seed of options.seedMachines ?? []) {
      if (!isValidMachineId(seed.machineId)) throw new Error(`Invalid seed machineId: ${seed.machineId}`);
      const secretHash = seed.secretHash?.toLowerCase() ?? (seed.machineSecret ? hashMachineSecret(seed.machineSecret) : undefined);
      if (!secretHash || !SHA256_HEX_RE.test(secretHash)) {
        throw new Error(`Seed machine ${seed.machineId} requires a valid machineSecret or sha256 secretHash`);
      }
      const existing = this.records.get(seed.machineId);
      const accountId = seed.accountId ?? existing?.accountId;
      const label = seed.label ?? existing?.label;
      this.records.set(seed.machineId, {
        machineId: seed.machineId,
        secretHash,
        ...(accountId ? { accountId } : {}),
        ...(label ? { label } : {}),
        createdAt: existing?.createdAt ?? this.now().toISOString(),
        ...(existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
      });
    }
  }

  getStorageError(): string | undefined { return this.storageError; }
  isHealthy(): boolean { return this.storageError === undefined; }
  get(machineId: string): MachineRecord | undefined { return this.records.get(machineId.toLowerCase()); }
  size(): number { return this.records.size; }

  private assertStorageWritable(): void {
    if (this.statePath && this.loadFailed) {
      throw new RegistryStorageError('load', this.storageError ?? 'registry state failed to load');
    }
  }

  register(input: RegisterMachineInput = {}): RegisteredMachineResult {
    this.assertStorageWritable();
    if (this.records.size >= this.maxMachines) throw new Error(`Machine registry capacity reached (max ${this.maxMachines})`);
    const machineId = (input.machineId ?? generateMachineId()).toLowerCase();
    if (isReservedMachineId(machineId)) throw new Error(`Reserved machineId: ${machineId}`);
    if (!isValidMachineId(machineId)) throw new Error('Invalid machineId: must be 2-63 lowercase alphanumeric characters or hyphens');
    if (this.records.has(machineId)) throw new Error(`Machine already registered: ${machineId}`);

    const machineSecret = input.machineSecret ?? generateMachineSecret();
    if (machineSecret.length < 16) throw new Error('machineSecret must be at least 16 characters');

    const createdAt = this.now().toISOString();
    const meta = { ...(input.accountId ? { accountId: input.accountId } : {}), ...(input.label ? { label: input.label } : {}) };
    const prevVersion = this.stateVersion;
    this.records.set(machineId, { machineId, secretHash: hashMachineSecret(machineSecret), ...meta, createdAt });
    this.stateVersion++;
    try {
      this.persistToDiskSync();
    } catch (err) {
      this.records.delete(machineId);
      this.stateVersion = prevVersion;
      throw err;
    }
    return { machineId, machineSecret, ...meta, createdAt };
  }

  delete(machineId: string): boolean {
    this.assertStorageWritable();
    const normalized = machineId.toLowerCase();
    const existing = this.records.get(normalized);
    if (!existing) return false;
    const prevVersion = this.stateVersion;
    this.records.delete(normalized);
    this.stateVersion++;
    try {
      this.persistToDiskSync();
    } catch (err) {
      this.records.set(normalized, existing);
      this.stateVersion = prevVersion;
      throw err;
    }
    return true;
  }

  rotateSecret(
    machineId: string,
    nextSecret?: string,
    options?: RotateSecretOptions,
  ): RotatedMachineSecretResult | null {
    this.assertStorageWritable();
    const normalized = machineId.toLowerCase();
    const existing = this.records.get(normalized);
    if (!existing) return null;
    const machineSecret = nextSecret ?? generateMachineSecret();
    if (machineSecret.length < 16) throw new Error('machineSecret must be at least 16 characters');

    const nowDate = this.now();
    const graceWindowMs = Math.max(0, options?.graceWindowMs ?? DEFAULT_SECRET_ROTATION_GRACE_MS);
    const nextRecord: MachineRecord = {
      ...existing,
      secretHash: hashMachineSecret(machineSecret),
    };

    if (graceWindowMs > 0) {
      nextRecord.previousSecretHash = existing.secretHash;
      nextRecord.previousSecretExpiresAt = new Date(nowDate.getTime() + graceWindowMs).toISOString();
    } else {
      delete nextRecord.previousSecretHash;
      delete nextRecord.previousSecretExpiresAt;
    }

    const prevVersion = this.stateVersion;
    this.records.set(normalized, nextRecord);
    this.stateVersion++;
    try {
      this.persistToDiskSync();
    } catch (err) {
      this.records.set(normalized, existing);
      this.stateVersion = prevVersion;
      throw err;
    }
    return {
      machineId: normalized,
      machineSecret,
      rotatedAt: nowDate.toISOString(),
      ...(nextRecord.previousSecretExpiresAt ? { previousSecretExpiresAt: nextRecord.previousSecretExpiresAt } : {}),
    };
  }

  verify(machineId: string, secret: string): boolean {
    const record = machineId && secret ? this.records.get(machineId.toLowerCase()) : undefined;
    if (!record) return false;
    const candidateHash = hashMachineSecret(secret);
    const matchesCurrent = constantTimeHexEqual(record.secretHash, candidateHash);
    let matchesPrevious = false;
    if (record.previousSecretHash && record.previousSecretExpiresAt) {
      const expiresMs = Date.parse(record.previousSecretExpiresAt);
      if (Number.isFinite(expiresMs) && this.now().getTime() < expiresMs) {
        matchesPrevious = constantTimeHexEqual(record.previousSecretHash, candidateHash);
      }
    }
    return matchesCurrent || matchesPrevious;
  }

  touchLastSeen(machineId: string): void {
    const record = this.records.get(machineId.toLowerCase());
    if (!record) return;
    record.lastSeenAt = this.now().toISOString();
    if (this.loadFailed) return;
    this.stateVersion++;
    this.schedulePersist();
  }

  canFederate(sourceMachineId: string, targetMachineId: string): boolean {
    const source = this.records.get(sourceMachineId.toLowerCase());
    const target = this.records.get(targetMachineId.toLowerCase());
    return Boolean(source?.accountId && source.accountId === target?.accountId);
  }

  schedulePersist(): void {
    if (!this.statePath || this.loadFailed) return;
    this.pendingAsyncPersist = true;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.triggerAsyncPersist();
    }, this.persistDebounceMs);
    this.persistTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = undefined; }
    if (this.activePersistPromise) await this.activePersistPromise;
    if (!this.loadFailed && this.statePath && (this.pendingAsyncPersist || this.persistedVersion < this.stateVersion)) {
      await this.triggerAsyncPersist();
    }
  }

  private serializeState(): string {
    return JSON.stringify({ version: 1, machines: Array.from(this.records.values()) }, null, 2);
  }

  private tmpFilePath(): string {
    return `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  }

  private recordStorageError(kind: 'load' | 'persist', err: unknown): string {
    const reason = err instanceof Error ? err.message : String(err);
    this.storageError = `${kind}_failed: ${reason}`;
    this.log?.({ level: 'error', event: `registry_${kind}_failed`, reason });
    return reason;
  }

  private triggerAsyncPersist(): Promise<void> {
    if (!this.statePath || this.loadFailed) return Promise.resolve();
    if (this.activePersistPromise) {
      this.pendingAsyncPersist = true;
      return this.activePersistPromise;
    }
    this.activePersistPromise = (async () => {
      while (!this.loadFailed && (this.pendingAsyncPersist || this.persistedVersion < this.stateVersion)) {
        this.pendingAsyncPersist = false;
        const snapshotVersion = this.stateVersion;
        const payload = this.serializeState();
        const tmp = this.tmpFilePath();
        let handle: fsPromises.FileHandle | undefined;
        try {
          await fsPromises.mkdir(path.dirname(this.statePath!), { recursive: true, mode: 0o700 });
          handle = await fsPromises.open(tmp, 'wx', 0o600);
          await handle.writeFile(payload, 'utf8');
          await handle.sync();
          await handle.close();
          handle = undefined;

          // Atomic rename runs synchronously on the main JS event loop so no sync
          // register/rotate/delete can interleave between the version check and rename.
          if (this.loadFailed || snapshotVersion !== this.stateVersion) {
            await fsPromises.unlink(tmp).catch(() => undefined);
            continue;
          }
          fs.renameSync(tmp, this.statePath!);
          this.persistedVersion = snapshotVersion;
          this.storageError = undefined;
        } catch (err) {
          if (handle) await handle.close().catch(() => undefined);
          await fsPromises.unlink(tmp).catch(() => undefined);
          this.recordStorageError('persist', err);
          break;
        }
      }
    })().finally(() => {
      this.activePersistPromise = null;
    });
    return this.activePersistPromise;
  }

  private loadFromDisk(): void {
    if (!this.statePath) return;
    try {
      let raw: string;
      try {
        raw = fs.readFileSync(this.statePath, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          this.loadFailed = false;
          this.storageError = undefined;
          return;
        }
        throw err;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { machines?: unknown }).machines)) {
        this.loadFailed = true;
        this.recordStorageError('load', 'Registry state file missing machines array');
        return;
      }
      for (const m of (parsed as { machines: MachineRecord[] }).machines) {
        if (m && isValidMachineId(m.machineId) && typeof m.secretHash === 'string' && SHA256_HEX_RE.test(m.secretHash)) {
          const hasValidPrev =
            typeof m.previousSecretHash === 'string' &&
            SHA256_HEX_RE.test(m.previousSecretHash) &&
            typeof m.previousSecretExpiresAt === 'string' &&
            Number.isFinite(Date.parse(m.previousSecretExpiresAt));
          this.records.set(m.machineId, {
            machineId: m.machineId,
            secretHash: m.secretHash,
            ...(hasValidPrev ? { previousSecretHash: m.previousSecretHash, previousSecretExpiresAt: m.previousSecretExpiresAt } : {}),
            ...(m.accountId ? { accountId: m.accountId } : {}),
            ...(m.label ? { label: m.label } : {}),
            createdAt: typeof m.createdAt === 'string' ? m.createdAt : this.now().toISOString(),
            ...(m.lastSeenAt ? { lastSeenAt: m.lastSeenAt } : {}),
          });
        }
      }
      this.loadFailed = false;
      this.storageError = undefined;
    } catch (err) {
      this.loadFailed = true;
      this.recordStorageError('load', err);
    }
  }

  private persistToDiskSync(): void {
    if (!this.statePath) return;
    this.assertStorageWritable();
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = undefined; }
    this.pendingAsyncPersist = false;
    const targetVersion = this.stateVersion;
    const payload = this.serializeState();
    const tmp = this.tmpFilePath();
    let fd: number | undefined;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, this.statePath);
      this.persistedVersion = targetVersion;
      this.storageError = undefined;
    } catch (err) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      const reason = this.recordStorageError('persist', err);
      throw new RegistryStorageError('persist', reason, { cause: err });
    }
  }
}
