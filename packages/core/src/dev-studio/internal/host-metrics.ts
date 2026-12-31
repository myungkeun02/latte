/** CPU load and available memory of this machine, read without blocking the event loop. */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { DevHost } from '../types.js';
import { SingleFlight } from './poll-loop.js';

const execFileAsync = promisify(execFile);
const MB = 1024 * 1024;
const VM_STAT_TTL_MS = 10_000;
const VM_STAT_TIMEOUT_MS = 2_000;

export type HostMetrics = Pick<DevHost, 'loadAvg1m' | 'cpuCount' | 'totalMemMb' | 'freeMemMb'>;

export interface HostMetricsDeps {
  platform: NodeJS.Platform;
  loadAvg1m: () => number;
  cpuCount: () => number;
  totalMem: () => number;
  freeMem: () => number;
  vmStat: () => Promise<string>;
  now: () => number;
  ttlMs: number;
}

const systemDeps = (): HostMetricsDeps => ({
  platform: process.platform,
  loadAvg1m: () => os.loadavg()[0] ?? 0,
  cpuCount: () => os.cpus().length,
  totalMem: () => os.totalmem(),
  freeMem: () => os.freemem(),
  vmStat: async () => (await execFileAsync('/usr/bin/vm_stat', { timeout: VM_STAT_TIMEOUT_MS, killSignal: 'SIGKILL' })).stdout,
  now: () => performance.now(),
  ttlMs: VM_STAT_TTL_MS,
});

/**
 * Memory macOS can hand out without compressing or swapping: free, file-backed (cache, which already includes
 * speculative) and purgeable pages. Activity Monitor counts the same way. Undefined when the output is not understood.
 */
export function parseVmStatAvailableMb(out: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  const pages = (label: string) => {
    const n = new RegExp(`^${label}:\\s+(\\d+)`, 'm').exec(out)?.[1];
    return n === undefined ? undefined : Number(n);
  };
  const free = pages('Pages free'), fileBacked = pages('File-backed pages');
  if (!pageSize || free === undefined || fileBacked === undefined) return undefined;
  return Math.floor(((free + fileBacked + (pages('Pages purgeable') ?? 0)) * pageSize) / MB);
}

export class HostMetricsReader {
  private readonly deps: HostMetricsDeps;
  private readonly flight = new SingleFlight<void>();
  private availableMb?: number;
  private triedAt?: number;

  constructor(deps: Partial<HostMetricsDeps> = {}) { this.deps = { ...systemDeps(), ...deps }; }

  /** Runs vm_stat (macOS only) unless it was tried within the TTL. A failure keeps the last good reading; never rejects. */
  refresh(): Promise<void> {
    if (this.deps.platform !== 'darwin') return Promise.resolve();
    return this.flight.run(async () => {
      const now = this.deps.now();
      if (this.triedAt !== undefined && now - this.triedAt < this.deps.ttlMs) return;
      this.triedAt = now;
      const out = await this.deps.vmStat().catch(() => '');
      this.availableMb = parseVmStatAvailableMb(out) ?? this.availableMb;
    });
  }

  /** Latest known readings. `os.freemem()` leaves out reclaimable cache on macOS, so it only stands in until vm_stat has worked once. */
  snapshot(): HostMetrics {
    const { deps } = this;
    const cpuCount = deps.cpuCount(), totalMemMb = Math.floor(deps.totalMem() / MB);
    const freeMemMb = Math.min(totalMemMb, this.availableMb ?? Math.floor(deps.freeMem() / MB));
    return {
      // Windows has no load average: Node always reports 0 there.
      ...(deps.platform !== 'win32' ? { loadAvg1m: Math.round(deps.loadAvg1m() * 100) / 100 } : {}),
      ...(cpuCount > 0 ? { cpuCount } : {}),
      totalMemMb, freeMemMb,
    };
  }
}
