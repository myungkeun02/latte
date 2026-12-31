import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DevHub, HostMetricsReader, LocalDevService, parseVmStatAvailableMb, summaryOfRun, type HostMetricsDeps } from '../src/index.js';

const MB = 1024 * 1024;

/** Real `vm_stat` layout: 16 KB pages, so 64 pages are 1 MB. */
const vmStat = (o: { free: number; fileBacked: number; purgeable?: number; pageSize?: number }) => `Mach Virtual Memory Statistics: (page size of ${o.pageSize ?? 16384} bytes)
Pages free:                                   ${o.free}.
Pages active:                                1021634.
Pages inactive:                               978993.
Pages speculative:                             48503.
Pages wired down:                             399767.
Pages purgeable:                               ${o.purgeable ?? 0}.
"Translation faults":                    14761961217.
File-backed pages:                            ${o.fileBacked}.
Anonymous pages:                             1285603.
`;

const tmpDirs: string[] = [];
afterEach(async () => {
  while (tmpDirs.length) await fs.rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

function harness(over: Partial<HostMetricsDeps> = {}) {
  const calls = { vmStat: 0 };
  const state = { now: 1_000_000, freeMem: 300 * MB, vmStat: async (): Promise<string> => vmStat({ free: 64_000, fileBacked: 128_000 }) };
  const reader = new HostMetricsReader({
    platform: 'darwin',
    loadAvg1m: () => 2.2049,
    cpuCount: () => 11,
    totalMem: () => 18_432 * MB,
    freeMem: () => state.freeMem,
    vmStat: () => { calls.vmStat += 1; return state.vmStat(); },
    now: () => state.now,
    ttlMs: 10_000,
    ...over,
  });
  return { reader, calls, state };
}

describe('parseVmStatAvailableMb', () => {
  it('adds free, file-backed and purgeable pages using the reported page size', () => {
    expect(parseVmStatAvailableMb(vmStat({ free: 6_400, fileBacked: 12_800, purgeable: 640 }))).toBe(310);
    expect(parseVmStatAvailableMb(vmStat({ free: 2_560, fileBacked: 0, pageSize: 4096 }))).toBe(10);
  });

  it('counts a missing purgeable line as zero', () => {
    const out = vmStat({ free: 6_400, fileBacked: 6_400 }).replace(/^Pages purgeable.*\n/m, '');
    expect(parseVmStatAvailableMb(out)).toBe(200);
  });

  it.each([
    ['empty output', ''],
    ['no page size', 'Pages free: 100.\nFile-backed pages: 100.\n'],
    ['no free pages', vmStat({ free: 1, fileBacked: 1 }).replace(/^Pages free.*\n/m, '')],
    ['no file-backed pages', vmStat({ free: 1, fileBacked: 1 }).replace(/^File-backed.*\n/m, '')],
  ])('rejects %s instead of reporting a wrong number', (_name, out) => {
    expect(parseVmStatAvailableMb(out)).toBeUndefined();
  });
});

describe('HostMetricsReader', () => {
  it('reports load, cores and memory, preferring vm_stat over os.freemem()', async () => {
    const { reader } = harness();
    await reader.refresh();
    expect(reader.snapshot()).toEqual({ loadAvg1m: 2.2, cpuCount: 11, totalMemMb: 18_432, freeMemMb: 3_000 });
  });

  it('falls back to os.freemem() while no vm_stat reading exists', async () => {
    const { reader, state } = harness();
    expect(reader.snapshot().freeMemMb).toBe(300);
    state.vmStat = async () => { throw new Error('ENOENT'); };
    await reader.refresh();
    expect(reader.snapshot().freeMemMb).toBe(300);
  });

  it.each([
    ['fails', async () => { throw new Error('timeout'); }],
    ['prints garbage', async () => 'nope'],
  ])('keeps the last vm_stat reading when a later one %s', async (_name, broken) => {
    const { reader, calls, state } = harness();
    await reader.refresh();
    state.vmStat = broken;
    state.now += 10_000;
    await reader.refresh();
    expect(calls.vmStat).toBe(2);
    expect(reader.snapshot().freeMemMb).toBe(3_000);
  });

  it('runs vm_stat at most once per TTL, also after a failure', async () => {
    const { reader, calls, state } = harness();
    state.vmStat = async () => { throw new Error('ENOENT'); };
    await reader.refresh();
    state.now += 9_999;
    await reader.refresh();
    expect(calls.vmStat).toBe(1);
    state.now += 1;
    state.vmStat = async () => vmStat({ free: 64, fileBacked: 64 });
    await reader.refresh();
    expect(calls.vmStat).toBe(2);
    expect(reader.snapshot().freeMemMb).toBe(2);
  });

  it('shares one vm_stat between concurrent callers', async () => {
    const { reader, calls } = harness();
    await Promise.all([reader.refresh(), reader.refresh(), reader.refresh()]);
    expect(calls.vmStat).toBe(1);
  });

  it('never runs vm_stat off macOS', async () => {
    const { reader, calls } = harness({ platform: 'linux' });
    await reader.refresh();
    expect(calls.vmStat).toBe(0);
    expect(reader.snapshot().freeMemMb).toBe(300);
  });

  it('omits readings the platform cannot give and clamps free to total', async () => {
    const windows = harness({ platform: 'win32', loadAvg1m: () => 0, cpuCount: () => 0 }).reader.snapshot();
    expect(windows).toEqual({ totalMemMb: 18_432, freeMemMb: 300 });
    const clamped = harness({ totalMem: () => 1_024 * MB });
    await clamped.reader.refresh();
    expect(clamped.reader.snapshot().freeMemMb).toBe(1_024);
  });

  it('reads this machine with the default sources', async () => {
    const reader = new HostMetricsReader();
    await reader.refresh();
    const m = reader.snapshot();
    expect(m.totalMemMb).toBe(Math.floor(os.totalmem() / MB));
    expect(m.freeMemMb).toBeGreaterThan(0);
    expect(m.freeMemMb).toBeLessThanOrEqual(m.totalMemMb!);
  });
});

describe('DevHub host telemetry', () => {
  async function makeHub(hostMetrics: HostMetricsReader) {
    const axHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-metrics-home-'));
    const userHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-metrics-user-'));
    tmpDirs.push(axHome, userHome);
    return new DevHub({ local: new LocalDevService({ axHome, userHome, hostId: 'local' }), localLabel: 'Test Mac', hostMetrics });
  }

  it('puts a fresh vm_stat reading on the local host from the first list and ping', async () => {
    const expected = { id: 'local', loadAvg1m: 2.2, cpuCount: 11, totalMemMb: 18_432, freeMemMb: 3_000 };
    const listed = await (await makeHub(harness().reader)).list({ limit: 1 });
    expect(listed.hosts[0]).toMatchObject(expected);
    const pinged = await (await makeHub(harness().reader)).pingHosts();
    expect(pinged[0]).toMatchObject(expected);
  });

  it('does not hold the list for a hung vm_stat', async () => {
    const { reader, state } = harness();
    state.vmStat = () => new Promise<string>(() => undefined);
    const listed = await (await makeHub(reader)).list({ limit: 1 });
    expect(listed.hosts[0]).toMatchObject({ cpuCount: 11, freeMemMb: 300 });
  });
});

describe('summaryOfRun offload attribution', () => {
  it('keeps offloadedTo for offloaded tasks and omits it for local ones', () => {
    const task = (id: string, extra: object) => ({ id, title: id, spec: '', status: 'dispatched', attempts: 1, maxAttempts: 3, deps: [], ...extra });
    const run = { id: 'run-1', objective: 'o', status: 'running', tasks: [task('a', { offloadedTo: 'ax-server' }), task('b', {})] };
    const tasks = summaryOfRun(run as unknown as Parameters<typeof summaryOfRun>[0]).tasks!;
    expect(tasks[0]!.offloadedTo).toBe('ax-server');
    expect(tasks[1]).not.toHaveProperty('offloadedTo');
  });
});
