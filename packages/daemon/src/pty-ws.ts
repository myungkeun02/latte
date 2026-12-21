/**
 * Zero-native-dependency WebSocket PTY Terminal bridge (`/m/v1/app/dev/pty?cwd=...&session=...`).
 *
 * Allocates a real kernel pseudo-terminal with real `TIOCSWINSZ` resizing using OS-bundled `python3`
 * (`pty.fork()` + sideband fd 3 resize pipe) — zero C++ `node-pty` compilation needed on macOS or Linux.
 * Falls back cleanly to `/usr/bin/script` (Linux) or interactive shell if `python3` is unavailable.
 *
 * Supports:
 *   - Bearer authentication (via injected authenticator)
 *   - Safe `cwd` validation (`isAllowedRepoPath` or user home fallback)
 *   - Resize control messages: JSON `{ "type": "resize", "cols": 120, "rows": 40 }`
 *   - Bidirectional UTF-8 / binary I/O for SwiftTerm (local or over Cloud Relay WS tunnel)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex, Writable } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { isAllowedRepoPath } from '@ax-devstudio/core';

export interface PtyWsBridgeOptions {
  authenticate: (req: http.IncomingMessage) => Promise<{ deviceId: string; deviceName: string; local: boolean } | undefined>;
  validateOrigin?: (req: http.IncomingMessage) => boolean;
  userHome?: string;
  extraRoots?: string[];
  shell?: string;
  maxSessions?: number;
  idleTimeoutMs?: number;
  onLog?: (msg: string) => void;
}

const MAX_PTY_SESSIONS = 16;
const DEFAULT_IDLE_MS = 30 * 60_000;

/**
 * Minimal real-PTY host script:
 * - argv[1]=cols, argv[2]=rows, argv[3]=shell
 * - fd 0 -> PTY input, PTY output -> fd 1
 * - fd 3 -> newline-delimited "cols rows\n" resize commands -> TIOCSWINSZ + SIGWINCH
 */
const PYTHON_PTY_SHIM = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time
cols, rows, shell = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, '-i'])
def set_size(c, r):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
        try:
            os.killpg(pid, signal.SIGWINCH)
        except OSError:
            os.kill(pid, signal.SIGWINCH)
    except OSError:
        pass
set_size(cols, rows)
has_ctl = False
try:
    os.fstat(3)
    os.set_blocking(3, False)
    has_ctl = True
except OSError:
    pass
os.set_blocking(fd, False)
os.set_blocking(0, False)
os.set_blocking(1, False)
ctl_buf = b''
to_pty = bytearray()
to_out = bytearray()
stdin_open = True
MAX_Q = 262144
def kill_group(sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass
def on_term(_s, _f):
    kill_group(signal.SIGTERM)
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            wpid, _ = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                os._exit(0)
        except ChildProcessError:
            os._exit(0)
        time.sleep(0.05)
    kill_group(signal.SIGKILL)
    os._exit(0)
signal.signal(signal.SIGTERM, on_term)
pty_eof = False
while True:
    r_watch = []
    w_watch = []
    if not pty_eof and len(to_out) < MAX_Q:
        r_watch.append(fd)
    if stdin_open and not pty_eof and len(to_pty) < MAX_Q:
        r_watch.append(0)
    if has_ctl and not pty_eof:
        r_watch.append(3)
    if to_pty and not pty_eof:
        w_watch.append(fd)
    if to_out:
        w_watch.append(1)
    if pty_eof and not to_out:
        break
    try:
        r, w, _ = select.select(r_watch, w_watch, [], 0.2)
    except InterruptedError:
        continue
    except OSError:
        break
    if fd in r:
        try:
            data = os.read(fd, 8192)
            if not data:
                pty_eof = True
            else:
                to_out.extend(data)
        except BlockingIOError:
            pass
        except OSError:
            pty_eof = True
    if 0 in r:
        try:
            data = os.read(0, 8192)
            if not data:
                stdin_open = False
                if not to_pty:
                    break
            else:
                to_pty.extend(data)
        except BlockingIOError:
            pass
        except OSError:
            stdin_open = False
    if fd in w and to_pty:
        try:
            n = os.write(fd, to_pty)
            if n > 0:
                del to_pty[:n]
        except BlockingIOError:
            pass
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                pty_eof = True
    if 1 in w and to_out:
        try:
            n = os.write(1, to_out)
            if n > 0:
                del to_out[:n]
        except BlockingIOError:
            pass
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                break
    if has_ctl and 3 in r:
        try:
            chunk = os.read(3, 1024)
            if chunk:
                ctl_buf += chunk
                while b'\\n' in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b'\\n', 1)
                    parts = line.decode('utf8', 'ignore').strip().split()
                    if len(parts) == 2:
                        set_size(int(parts[0]), int(parts[1]))
            else:
                has_ctl = False
        except BlockingIOError:
            pass
        except OSError:
            has_ctl = False
    if not to_out:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                code = os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0
                sys.exit(code)
        except ChildProcessError:
            sys.exit(0)
`.trim();

function writeUpgradeError(socket: Duplex, status: number, text: string): void {
  if (socket.destroyed) return;
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(text)}\r\n` +
      `Connection: close\r\n\r\n${text}`,
  );
  socket.destroy();
}

function resolveShell(explicit?: string): string {
  if (explicit && fsSync.existsSync(explicit)) return explicit;
  const envShell = process.env.SHELL?.trim();
  if (envShell && fsSync.existsSync(envShell)) return envShell;
  for (const candidate of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return '/bin/sh';
}

function findPython3(): string | undefined {
  for (const candidate of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveSafeCwd(rawCwd: string | null, userHome: string, extraRoots: string[]): string {
  const trimmed = rawCwd?.trim();
  if (trimmed && path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    const allowed =
      isAllowedRepoPath(resolved, userHome, extraRoots) ||
      resolved === path.resolve(userHome);
    if (allowed && fsSync.existsSync(resolved) && fsSync.statSync(resolved).isDirectory()) {
      return resolved;
    }
  }
  return fsSync.existsSync(userHome) ? userHome : os.tmpdir();
}

export interface SpawnedPty {
  child: ChildProcess;
  resize: (cols: number, rows: number) => void;
}

export function spawnPtyShell(opts: {
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  sessionId?: string;
}): SpawnedPty {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    COLUMNS: String(opts.cols),
    LINES: String(opts.rows),
    ...(opts.sessionId ? { AX_STUDIO_SESSION: opts.sessionId } : {}),
  };

  const python3 = findPython3();
  if (python3) {
    const child = spawn(python3, ['-u', '-c', PYTHON_PTY_SHIM, String(opts.cols), String(opts.rows), opts.shell], {
      cwd: opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const ctl = child.stdio[3] as Writable | null;
    ctl?.on('error', () => undefined);
    return {
      child,
      resize(cols, rows) {
        if (ctl && ctl.writable) {
          try {
            ctl.write(`${cols} ${rows}\n`);
          } catch {
            /* closed */
          }
        }
      },
    };
  }

  const scriptBin = '/usr/bin/script';
  if (fsSync.existsSync(scriptBin) && process.platform === 'linux') {
    const child = spawn(scriptBin, ['-q', '-f', '-c', 'exec "$AX_PTY_SHELL" -i', '/dev/null'], {
      cwd: opts.cwd,
      env: { ...env, AX_PTY_SHELL: opts.shell },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return {
      child,
      resize() {
        try { child.kill('SIGWINCH'); } catch { /* ignore */ }
      },
    };
  }

  const child = spawn(opts.shell, ['-i'], {
    cwd: opts.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    child,
    resize() {
      try { child.kill('SIGWINCH'); } catch { /* ignore */ }
    },
  };
}

function parseControlMessage(raw: RawData, isBinary: boolean): { type: 'resize'; cols: number; rows: number } | { type: 'ping' } | null {
  if (isBinary) return null;
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf8')
    : Array.isArray(raw)
      ? Buffer.concat(raw).toString('utf8')
      : Buffer.from(raw).toString('utf8');
  if (!text.startsWith('{') || text.length > 256) return null;
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (obj.type === 'resize') {
      const cols = Math.max(20, Math.min(500, Math.floor(Number(obj.cols) || 80)));
      const rows = Math.max(5, Math.min(200, Math.floor(Number(obj.rows) || 24)));
      return { type: 'resize', cols, rows };
    }
    if (obj.type === 'ping') return { type: 'ping' };
  } catch {
    return null;
  }
  return null;
}

export class PtyWebSocketBridge {
  private readonly wss: WebSocketServer;
  private readonly active = new Set<{ ws: WebSocket; child: ChildProcess; deviceId: string }>();
  private readonly userHome: string;
  private readonly extraRoots: string[];
  private readonly shell: string;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;

  constructor(private readonly opts: PtyWsBridgeOptions) {
    this.userHome = opts.userHome ?? os.homedir();
    this.extraRoots = opts.extraRoots ?? [];
    this.shell = resolveShell(opts.shell);
    this.maxSessions = opts.maxSessions ?? MAX_PTY_SESSIONS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_MS;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  }

  get activeCount(): number {
    return this.active.size;
  }

  async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/m/v1/app/dev/pty') {
      writeUpgradeError(socket, 404, 'Not Found');
      return;
    }

    if (this.opts.validateOrigin && !this.opts.validateOrigin(req)) {
      writeUpgradeError(socket, 403, 'Forbidden');
      return;
    }

    const caller = await this.opts.authenticate(req).catch(() => undefined);
    if (!caller) {
      writeUpgradeError(socket, 401, 'Unauthorized');
      return;
    }

    if (this.active.size >= this.maxSessions) {
      writeUpgradeError(socket, 429, 'Too Many Terminal Sessions');
      return;
    }

    const cwd = resolveSafeCwd(url.searchParams.get('cwd'), this.userHome, this.extraRoots);
    const sessionId = url.searchParams.get('session')?.trim() || undefined;
    const cols = Math.max(20, Math.min(500, Number(url.searchParams.get('cols')) || 100));
    const rows = Math.max(5, Math.min(200, Number(url.searchParams.get('rows')) || 32));

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachSession(ws, { cwd, cols, rows, sessionId, deviceId: caller.deviceId });
    });
  }

  private attachSession(
    ws: WebSocket,
    params: { cwd: string; cols: number; rows: number; sessionId?: string; deviceId: string },
  ): void {
    let pty: SpawnedPty;
    try {
      pty = spawnPtyShell({
        shell: this.shell,
        cwd: params.cwd,
        cols: params.cols,
        rows: params.rows,
        sessionId: params.sessionId,
      });
    } catch (err) {
      this.opts.onLog?.(`[pty] spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      ws.close(1011, 'pty_spawn_failed');
      return;
    }

    const { child, resize } = pty;
    const entry = { ws, child, deviceId: params.deviceId };
    this.active.add(entry);

    let idleTimer: NodeJS.Timeout | undefined;
    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        ws.close(1000, 'idle_timeout');
      }, this.idleTimeoutMs);
      idleTimer.unref?.();
    };
    bumpIdle();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (idleTimer) clearTimeout(idleTimer);
      this.active.delete(entry);
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            if (child.exitCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* gone */
              }
            }
          }, 1500).unref?.();
        } catch {
          /* already exited */
        }
      }
    };

    const sendOutput = (chunk: Buffer) => {
      bumpIdle();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(chunk);
        } catch {
          /* close handler cleans up */
        }
      }
    };

    child.stdout?.on('data', sendOutput);
    child.stderr?.on('data', sendOutput);

    child.on('exit', (code) => {
      cleanup();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000, `exit:${code ?? 0}`);
        } catch {
          /* ignore */
        }
      }
    });

    child.on('error', () => {
      cleanup();
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1011, 'pty_error');
        } catch {
          /* ignore */
        }
      }
    });

    ws.on('message', (data, isBinary) => {
      bumpIdle();
      const ctrl = parseControlMessage(data, isBinary);
      if (ctrl) {
        if (ctrl.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }
        if (ctrl.type === 'resize') {
          resize(ctrl.cols, ctrl.rows);
          return;
        }
      }

      if (!child.stdin || !child.stdin.writable) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      child.stdin.write(buf);
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private terminateEntry(entry: { ws: WebSocket; child: ChildProcess }, code: number, reason: string): void {
    try {
      entry.ws.close(code, reason);
    } catch {
      /* ignore */
    }
    const { child } = entry;
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* gone */
          }
        }
      }, 1500).unref?.();
    }
  }

  closeDevice(deviceId: string): void {
    for (const entry of [...this.active]) {
      if (entry.deviceId !== deviceId) continue;
      this.active.delete(entry);
      this.terminateEntry(entry, 1008, 'device_revoked');
    }
  }

  closeAll(): void {
    for (const entry of [...this.active]) {
      this.terminateEntry(entry, 1001, 'server_shutdown');
    }
    this.active.clear();
  }
}
