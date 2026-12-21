/**
 * Newline-delimited JSON over a child process's stdio, plus a small JSON-RPC 2.0 peer on top (codex app-server and
 * agy acp both speak JSON-RPC; claude stream-json speaks plain JSON lines). Tests replace the process with a fake
 * `Wire` and drive the other side by hand.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import { buildAgentPath } from '../tools-rule.js';

export interface Wire {
  send(msg: unknown): void;
  onMessage(fn: (msg: Record<string, unknown>) => void): void;
  /** Called once when the OS process has actually spawned (optional for test doubles). */
  onSpawn?(fn: () => void): void;
  /** Called once when the process ends (code null = killed / failed to start). */
  onExit(fn: (code: number | null, stderr: string) => void): void;
  /** Accumulated stderr output so far (available even while the process is still running, e.g. on RPC timeout). */
  stderr?(): string;
  close(): void;
}

export type WireFactory = (bin: string, args: string[], cwd: string, extraEnv?: Record<string, string | undefined>) => Wire;

const MAX_LINE = 8_000_000;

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
    return { send() {}, onMessage(f) { msgFns.push(f); }, onSpawn(f) { spawnFns.push(f); }, onExit(f) { exitFns.push(f); }, stderr() { return stderr; }, close() {} };
  }
  const child = spawn(bin, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let buf = '';
  // a multibyte character split across two chunks must not turn into U+FFFD (Korean text, tool inputs)
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('{')) {
        let m: Record<string, unknown> | undefined;
        try { m = JSON.parse(line) as Record<string, unknown>; } catch { /* not a protocol line */ }
        if (m) for (const f of msgFns) { try { f(m); } catch { /* one listener must not drop the rest */ } }
      }
      nl = buf.indexOf('\n');
    }
    if (buf.length > MAX_LINE) buf = '';
  });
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
  closed = false;

  constructor(readonly wire: Wire) {
    wire.onMessage((m) => this.handle(m));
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
