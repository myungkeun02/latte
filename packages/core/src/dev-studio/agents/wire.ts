/**
 * Newline-delimited JSON over a child process's stdio, plus a small JSON-RPC 2.0 peer on top (codex app-server and
 * agy acp both speak JSON-RPC; claude stream-json speaks plain JSON lines). Tests replace the process with a fake
 * `Wire` and drive the other side by hand.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import { buildAgentPath } from '../tools-rule.js';

export interface OversizedLineInfo {
  prefix: string;
  bytes: number;
  limit: number;
}

export type OversizedFrameClassification =
  | { kind: 'server_request'; id: number | string; method: string }
  | { kind: 'response'; id: number | string }
  | { kind: 'notification'; method: string }
  | { kind: 'unknown' };

export interface Wire {
  send(msg: unknown): void;
  onMessage(fn: (msg: Record<string, unknown>) => void): void;
  /** Called when an inbound newline-delimited frame exceeds `MAX_LINE`, carrying its captured prefix. */
  onOversizedLine?(fn: (info: OversizedLineInfo) => void): void;
  /** Called once when the OS process has actually spawned (optional for test doubles). */
  onSpawn?(fn: () => void): void;
  /** Called once when the process ends (code null = killed / failed to start). */
  onExit(fn: (code: number | null, stderr: string) => void): void;
  /** Accumulated stderr output so far (available even while the process is still running, e.g. on RPC timeout). */
  stderr?(): string;
  close(): void;
}

export type WireFactory = (bin: string, args: string[], cwd: string, extraEnv?: Record<string, string | undefined>) => Wire;

export const MAX_LINE = 8_000_000;
const OVERSIZED_PREFIX_CAPTURE = 16_384;

export class AcpFrameTooLargeError extends Error {
  readonly code = -32600;
  constructor(readonly id: number | string, readonly bytes: number, readonly limit: number = MAX_LINE) {
    super(`JSON-RPC frame for id=${String(id)} exceeded ${limit} bytes (${bytes} bytes)`);
    this.name = 'AcpFrameTooLargeError';
  }
}

/**
 * Single-pass top-level JSON prefix scanner that extracts `"id"` and `"method"` from a truncated
 * JSON-RPC object without being fooled by nested keys inside `"params"` or `"result"`.
 */
export function classifyOversizedPrefix(prefix: string): OversizedFrameClassification {
  const s = prefix.trimStart();
  if (!s.startsWith('{')) return { kind: 'unknown' };

  const skipWs = (i: number): number => {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) i++;
    return i;
  };
  const readJsonString = (start: number): { value: string; end: number } | null => {
    if (s[start] !== '"') return null;
    let i = start + 1;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') {
        try { return { value: JSON.parse(s.slice(start, i + 1)) as string, end: i + 1 }; }
        catch { return null; }
      }
      i++;
    }
    return null;
  };
  const skipValue = (start: number): number => {
    const i = skipWs(start);
    if (i >= s.length) return s.length;
    const ch = s[i]!;
    if (ch === '"') {
      const str = readJsonString(i);
      return str ? str.end : s.length;
    }
    if (ch === '{' || ch === '[') {
      let depth = 0;
      let j = i;
      while (j < s.length) {
        const c = s[j]!;
        if (c === '"') {
          const str = readJsonString(j);
          if (!str) return s.length;
          j = str.end;
          continue;
        }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          depth--;
          if (depth === 0) return j + 1;
        }
        j++;
      }
      return s.length;
    }
    let j = i;
    while (j < s.length && s[j] !== ',' && s[j] !== '}' && s[j] !== ']' && !/\s/.test(s[j]!)) j++;
    return j;
  };

  let id: number | string | undefined;
  let method: string | undefined;
  let i = skipWs(1);
  while (i < s.length && s[i] !== '}') {
    if (s[i] === ',') { i = skipWs(i + 1); continue; }
    const key = readJsonString(i);
    if (!key) break;
    i = skipWs(key.end);
    if (s[i] !== ':') break;
    i = skipWs(i + 1);
    if (i >= s.length) break;

    if (key.value === 'id' && id === undefined) {
      if (s[i] === '"') {
        const str = readJsonString(i);
        if (!str) break;
        id = str.value;
        i = str.end;
      } else {
        const end = skipValue(i);
        const token = s.slice(i, end);
        if (/^-?\d+$/.test(token)) id = Number(token);
        i = end;
      }
    } else if (key.value === 'method' && method === undefined && s[i] === '"') {
      const str = readJsonString(i);
      if (!str) break;
      method = str.value;
      i = str.end;
    } else {
      i = skipValue(i);
    }

    if (id !== undefined && method !== undefined) break;
    i = skipWs(i);
    if (s[i] === ',') i = skipWs(i + 1);
  }

  if (id !== undefined && method !== undefined) return { kind: 'server_request', id, method };
  if (id !== undefined) return { kind: 'response', id };
  if (method !== undefined) return { kind: 'notification', method };
  return { kind: 'unknown' };
}

/**
 * Streaming newline-delimited JSON decoder that safely discards oversized frames while preserving
 * a bounded prefix for JSON-RPC classification instead of silently hanging pending requests.
 */
export function createJsonLineDecoder(
  onMessage: (msg: Record<string, unknown>) => void,
  onOversized: (info: OversizedLineInfo) => void,
  maxLine = MAX_LINE,
): (chunk: string) => void {
  let buf = '';
  let discarding = false;
  let discardedPrefix = '';
  let discardedBytes = 0;

  const dispatchLine = (rawLine: string) => {
    if (rawLine.length > maxLine) {
      onOversized({ prefix: rawLine.slice(0, OVERSIZED_PREFIX_CAPTURE), bytes: rawLine.length, limit: maxLine });
      return;
    }
    const line = rawLine.trim();
    if (!line.startsWith('{')) return;
    let m: Record<string, unknown> | undefined;
    try { m = JSON.parse(line) as Record<string, unknown>; } catch { /* not a protocol line */ }
    if (m) onMessage(m);
  };

  return (chunk: string) => {
    let input = chunk;
    while (input.length > 0) {
      if (discarding) {
        const nl = input.indexOf('\n');
        if (nl < 0) {
          discardedBytes += input.length;
          return;
        }
        discardedBytes += nl;
        const info: OversizedLineInfo = { prefix: discardedPrefix, bytes: discardedBytes, limit: maxLine };
        discarding = false;
        discardedPrefix = '';
        discardedBytes = 0;
        onOversized(info);
        input = input.slice(nl + 1);
        continue;
      }

      buf += input;
      input = '';
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const rawLine = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        dispatchLine(rawLine);
        nl = buf.indexOf('\n');
      }
      if (buf.length > maxLine) {
        discarding = true;
        discardedPrefix = buf.slice(0, OVERSIZED_PREFIX_CAPTURE);
        discardedBytes = buf.length;
        buf = '';
      }
    }
  };
}

/** Kills an entire detached process group on POSIX (`-pid`), falling back to `child.kill()` and ignoring `ESRCH`. */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch { /* ESRCH / already gone */ }
}

/** Spawns `bin args` in `cwd` with the same PATH the one-shot runner used. */
export const spawnWire: WireFactory = (bin, args, cwd, extraEnv) => {
  const home = os.homedir();
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: buildAgentPath(process.env.PATH, home) };
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const msgFns: ((m: Record<string, unknown>) => void)[] = [];
  const oversizedFns: ((info: OversizedLineInfo) => void)[] = [];
  const spawnFns: (() => void)[] = [];
  const exitFns: ((code: number | null, stderr: string) => void)[] = [];
  let stderr = '';
  let spawned = false;
  let exited = false;
  let exitTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = undefined; }
    if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
    for (const f of exitFns) { try { f(code, stderr); } catch { /* ignore */ } }
  };
  // an agent that may edit files runs only in the session's repo
  if (!cwd || !fsSync.existsSync(cwd)) {
    stderr = '작업 폴더가 없어요.';
    queueMicrotask(() => exit(null));
    return {
      send() {},
      onMessage(f) { msgFns.push(f); },
      onOversizedLine(f) { oversizedFns.push(f); },
      onSpawn(f) { spawnFns.push(f); },
      onExit(f) { exitFns.push(f); },
      stderr() { return stderr; },
      close() {},
    };
  }
  const child = spawn(bin, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const feedStdout = createJsonLineDecoder(
    (m) => { for (const f of msgFns) { try { f(m); } catch { /* one listener must not drop the rest */ } } },
    (info) => { for (const f of oversizedFns) { try { f(info); } catch { /* one listener must not drop the rest */ } } },
  );
  // a multibyte character split across two chunks must not turn into U+FFFD (Korean text, tool inputs)
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', feedStdout);
  child.stderr.on('data', (c: string) => { if (stderr.length < 20_000) stderr += c; });
  child.stdin.on('error', () => undefined);
  child.once('spawn', () => {
    spawned = true;
    for (const f of spawnFns) { try { f(); } catch { /* ignore */ } }
  });
  child.on('error', (e) => { stderr ||= e.message; exit(null); });
  // a background grandchild holding stdio open prevents Node's 'close': drain briefly after 'exit', then release
  child.on('exit', (code) => {
    if (exited || exitTimer) return;
    exitTimer = setTimeout(() => {
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      exit(code);
    }, 250);
    exitTimer.unref?.();
  });
  child.on('close', (code) => exit(code));
  return {
    send(msg) { if (!exited && child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`); },
    onMessage(f) { msgFns.push(f); },
    onOversizedLine(f) { oversizedFns.push(f); },
    onSpawn(f) { if (spawned) queueMicrotask(() => { try { f(); } catch { /* ignore */ } }); else spawnFns.push(f); },
    onExit(f) { exitFns.push(f); },
    stderr() { return stderr; },
    close() {
      if (exited) return;
      try { child.stdin.end(); } catch { /* ignore */ }
      killProcessGroup(child, 'SIGTERM');
      // a CLI that ignores SIGTERM (or whose grandchild keeps stdio open)
      killTimer ??= setTimeout(() => {
        if (exited) return;
        killProcessGroup(child, 'SIGKILL');
        try { child.stdout.destroy(); } catch { /* ignore */ }
        try { child.stderr.destroy(); } catch { /* ignore */ }
        exit(null);
      }, 3000);
      killTimer.unref?.();
    },
  };
};

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

/** JSON-RPC 2.0 peer over a Wire: our calls, their notifications and their requests (answered by `onRequest`). */
export class RpcPeer {
  private nextId = 1;
  private waits = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private noteFns: ((method: string, params: Record<string, unknown>) => void)[] = [];
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => { throw new RpcError(-32601, 'not supported'); };
  onWarning?: (message: string) => void;
  closed = false;

  constructor(readonly wire: Wire) {
    wire.onMessage((m) => this.handle(m));
    wire.onOversizedLine?.((info) => this.handleOversized(info));
    wire.onExit(() => {
      this.closed = true;
      for (const w of this.waits.values()) w.reject(new Error('process exited'));
      this.waits.clear();
    });
  }

  call<T = unknown>(method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('process exited'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waits.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      timer.unref?.();
      this.waits.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.wire.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.wire.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  onNotification(fn: (method: string, params: Record<string, unknown>) => void): void {
    this.noteFns.push(fn);
  }

  private handleOversized(info: OversizedLineInfo): void {
    const frame = classifyOversizedPrefix(info.prefix);
    if (frame.kind === 'server_request') {
      this.wire.send({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: -32600, message: `JSON-RPC request "${frame.method}" exceeded ${info.limit} bytes (${info.bytes} bytes)` },
      });
      return;
    }
    if (frame.kind === 'response') {
      const waiter = this.waits.get(frame.id) ?? (typeof frame.id === 'string' && /^-?\d+$/.test(frame.id) ? this.waits.get(Number(frame.id)) : undefined);
      if (waiter) {
        this.waits.delete(frame.id);
        if (typeof frame.id === 'string' && /^-?\d+$/.test(frame.id)) this.waits.delete(Number(frame.id));
        waiter.reject(new AcpFrameTooLargeError(frame.id, info.bytes, info.limit));
      }
      return;
    }
    const label = frame.kind === 'notification' ? `notification "${frame.method}"` : 'unclassified frame';
    const msg = `[wire] dropped oversized JSON-RPC ${label} (${info.bytes} > ${info.limit} bytes)`;
    if (this.onWarning) this.onWarning(msg);
    else console.warn(msg);
  }

  private handle(m: Record<string, unknown>): void {
    const method = typeof m.method === 'string' ? m.method : undefined;
    const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<string, unknown>;
    if (m.id !== undefined && m.id !== null && !method) {
      const w = this.waits.get(m.id as number);
      if (!w) return;
      this.waits.delete(m.id as number);
      if (m.error) {
        const e = m.error as { code?: number; message?: string; data?: unknown };
        w.reject(new RpcError(e.code ?? -1, e.message ?? 'error', e.data));
      } else w.resolve(m.result);
      return;
    }
    if (!method) return;
    if (m.id !== undefined && m.id !== null) {
      const id = m.id;
      this.onRequest(method, params).then(
        (result) => this.wire.send({ jsonrpc: '2.0', id, result: result ?? null }),
        (e: unknown) => {
          const err = e instanceof RpcError ? e : new RpcError(-32603, (e as Error)?.message ?? 'error');
          this.wire.send({ jsonrpc: '2.0', id, error: { code: err.code, message: err.message } });
        },
      );
      return;
    }
    for (const f of this.noteFns) { try { f(method, params); } catch { /* one bad listener must not stop the rest */ } }
  }
}
