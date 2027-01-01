import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
export const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const clip = (s: string, n: number): string => {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function parseMs(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
}

export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function lruAdd<T>(set: Set<T>, item: T, max: number): void {
  set.delete(item);
  set.add(item);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export async function runPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );
  return out;
}

export async function writeJsonAtomic(
  file: string,
  data: unknown,
  opts: { pretty?: boolean; raw?: string } = {},
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = opts.raw ?? JSON.stringify(data, null, opts.pretty ? 2 : undefined);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, text, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

const ORPHAN_TMP_AGE_MS = 3_600_000;

/**
 * Removes temp files (`<name>.json.<pid>….tmp`) that a process killed in the middle of an atomic write left in `dir`.
 * A write takes far less than an hour, so younger files may belong to another live process and stay. Never rejects.
 */
export async function sweepOrphanTmpFiles(dir: string): Promise<void> {
  const cutoff = Date.now() - ORPHAN_TMP_AGE_MS;
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isFile() || !/\.json\..+\.tmp$/.test(e.name)) continue;
    const file = path.join(dir, e.name);
    const st = await fs.stat(file).catch(() => null);
    if (st && st.mtimeMs < cutoff) await fs.unlink(file).catch(() => undefined);
  }
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; } catch { return null; }
}

export function readJsonFileSync<T>(file: string): T | null {
  try { return JSON.parse(fsSync.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

/** Generic serialized atomic JSON file store with corrupt/missing fallback. */
export class JsonFileStore<T> {
  private saving: Promise<void> = Promise.resolve();
  constructor(
    readonly file: string | undefined,
    private readonly fallback: () => T,
    private readonly parse?: (raw: unknown) => T | null,
  ) {}

  async read(): Promise<T> {
    if (!this.file) return this.fallback();
    const raw = await readJsonFile<unknown>(this.file);
    if (raw === null) return this.fallback();
    return (this.parse ? this.parse(raw) : (raw as T)) ?? this.fallback();
  }

  readSync(): T {
    if (!this.file) return this.fallback();
    const raw = readJsonFileSync<unknown>(this.file);
    if (raw === null) return this.fallback();
    return (this.parse ? this.parse(raw) : (raw as T)) ?? this.fallback();
  }

  write(data: T, opts: { pretty?: boolean; swallowErrors?: boolean; logError?: (e: unknown) => void } = {}): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const run = this.saving.catch(() => undefined).then(async () => {
      try {
        await writeJsonAtomic(file, data, { pretty: opts.pretty });
      } catch (e) {
        opts.logError?.(e);
        if (!opts.swallowErrors) throw e;
      }
    });
    this.saving = run.catch(() => undefined);
    return run;
  }

  flush(): Promise<void> {
    return this.saving.catch(() => undefined);
  }
}

/** Per-key async mutex supporting multi-key deadlock-free sorted acquisition. */
export class KeyedMutex {
  private readonly locks = new Map<string, Promise<unknown>>();

  withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(key, tail);
    void tail.finally(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }

  withLocks<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    const acquire = (idx: number): Promise<T> => (idx >= sorted.length ? fn() : this.withLock(sorted[idx]!, () => acquire(idx + 1)));
    return acquire(0);
  }
}
