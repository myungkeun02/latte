import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** DNS-safe machine ID label (e.g. "mac-a1b2c3"), 2..63 lowercase alphanumeric + hyphens. */
export const MACHINE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** Reserved infrastructure/subdomain names that cannot be registered as machine IDs. */
export const RESERVED_MACHINE_IDS: ReadonlySet<string> = new Set([
  'www',
  'api',
  'relay',
  'admin',
  'root',
  'auth',
  'push',
  'tunnel',
  'status',
  'health',
  'localhost',
  'mail',
  'static',
  'assets',
]);

export interface MachineRecord {
  machineId: string;
  /** Lowercase hex SHA-256 of the machineSecret. Never stores plaintext secret. */
  secretHash: string;
  /** Optional account / pair-group ID used to authorize multi-Mac federation. */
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

export interface SeedMachineConfig {
  machineId: string;
  machineSecret?: string;
  secretHash?: string;
  accountId?: string;
  label?: string;
}

export interface RelayMachineRegistryOptions {
  statePath?: string;
  seedMachines?: SeedMachineConfig[];
  now?: () => Date;
}

export function isReservedMachineId(machineId: string): boolean {
  return RESERVED_MACHINE_IDS.has(machineId.toLowerCase());
}

export function isValidMachineId(machineId: string): boolean {
  return MACHINE_ID_RE.test(machineId) && !RESERVED_MACHINE_IDS.has(machineId);
}

export function hashMachineSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function generateMachineId(): string {
  return `mac-${crypto.randomBytes(6).toString('hex')}`;
}

export function generateMachineSecret(): string {
  return `axm_${crypto.randomBytes(32).toString('base64url')}`;
}

export class RelayMachineRegistry {
  private readonly records = new Map<string, MachineRecord>();
  private readonly statePath?: string;
  private readonly now: () => Date;

  constructor(options: RelayMachineRegistryOptions = {}) {
    this.statePath = options.statePath;
    this.now = options.now ?? (() => new Date());

    if (this.statePath) {
      this.loadFromDisk();
    }

    if (options.seedMachines) {
      for (const seed of options.seedMachines) {
        if (!isValidMachineId(seed.machineId)) {
          throw new Error(`Invalid seed machineId: ${seed.machineId}`);
        }
        const secretHash = seed.secretHash
          ? seed.secretHash.toLowerCase()
          : seed.machineSecret
            ? hashMachineSecret(seed.machineSecret)
            : undefined;
        if (!secretHash || !/^[a-f0-9]{64}$/.test(secretHash)) {
          throw new Error(`Seed machine ${seed.machineId} requires a valid machineSecret or sha256 secretHash`);
        }
        const existing = this.records.get(seed.machineId);
        this.records.set(seed.machineId, {
          machineId: seed.machineId,
          secretHash,
          ...(seed.accountId ? { accountId: seed.accountId } : existing?.accountId ? { accountId: existing.accountId } : {}),
          ...(seed.label ? { label: seed.label } : existing?.label ? { label: existing.label } : {}),
          createdAt: existing?.createdAt ?? this.now().toISOString(),
          ...(existing?.lastSeenAt ? { lastSeenAt: existing.lastSeenAt } : {}),
        });
      }
    }
  }

  register(input: RegisterMachineInput = {}): RegisteredMachineResult {
    const machineId = (input.machineId ?? generateMachineId()).toLowerCase();
    if (isReservedMachineId(machineId)) {
      throw new Error(`Reserved machineId: ${machineId}`);
    }
    if (!isValidMachineId(machineId)) {
      throw new Error('Invalid machineId: must be 2-63 lowercase alphanumeric characters or hyphens');
    }
    if (this.records.has(machineId)) {
      throw new Error(`Machine already registered: ${machineId}`);
    }
    const machineSecret = input.machineSecret ?? generateMachineSecret();
    if (machineSecret.length < 16) {
      throw new Error('machineSecret must be at least 16 characters');
    }
    const createdAt = this.now().toISOString();
    const record: MachineRecord = {
      machineId,
      secretHash: hashMachineSecret(machineSecret),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.label ? { label: input.label } : {}),
      createdAt,
    };
    this.records.set(machineId, record);
    this.persistToDisk();

    return {
      machineId,
      machineSecret,
      ...(record.accountId ? { accountId: record.accountId } : {}),
      ...(record.label ? { label: record.label } : {}),
      createdAt,
    };
  }

  verify(machineId: string, secret: string): boolean {
    if (!machineId || !secret) return false;
    const record = this.records.get(machineId.toLowerCase());
    if (!record) return false;
    const candidateHash = hashMachineSecret(secret);
    return constantTimeHexEqual(record.secretHash, candidateHash);
  }

  get(machineId: string): MachineRecord | undefined {
    return this.records.get(machineId.toLowerCase());
  }

  touchLastSeen(machineId: string): void {
    const record = this.records.get(machineId.toLowerCase());
    if (!record) return;
    record.lastSeenAt = this.now().toISOString();
  }

  /**
   * Returns true iff both machines exist and belong to the same non-empty accountId / pair-group.
   */
  canFederate(sourceMachineId: string, targetMachineId: string): boolean {
    const source = this.records.get(sourceMachineId.toLowerCase());
    const target = this.records.get(targetMachineId.toLowerCase());
    if (!source || !target) return false;
    if (!source.accountId || !target.accountId) return false;
    return source.accountId === target.accountId;
  }

  size(): number {
    return this.records.size;
  }

  private loadFromDisk(): void {
    if (!this.statePath) return;
    try {
      if (!fs.existsSync(this.statePath)) return;
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as { machines?: MachineRecord[] };
      if (!Array.isArray(parsed.machines)) return;
      for (const m of parsed.machines) {
        if (m && isValidMachineId(m.machineId) && typeof m.secretHash === 'string' && /^[a-f0-9]{64}$/.test(m.secretHash)) {
          this.records.set(m.machineId, m);
        }
      }
    } catch {
      // Ignore corrupt or unreadable state on boot; caller can inspect via health/logs.
    }
  }

  private persistToDisk(): void {
    if (!this.statePath) return;
    try {
      const dir = path.dirname(this.statePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const payload = JSON.stringify({ version: 1, machines: Array.from(this.records.values()) }, null, 2);
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      // Non-fatal persistence failure; keep in-memory state consistent.
    }
  }
}
