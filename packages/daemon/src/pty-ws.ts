/**
 * Zero-native-dependency WebSocket PTY Terminal bridge (`/m/v1/app/dev/pty?cwd=...&session=...`).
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

const PYTHON_PTY_SHIM = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time
cols, rows, shell = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, '-i'])
def set_size(c, r):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
        try: os.killpg(pid, signal.SIGWINCH)
        except OSError: os.kill(pid, signal.SIGWINCH)
    except OSError: pass
set_size(cols, rows)
has_ctl = False
try:
    os.fstat(3); os.set_blocking(3, False); has_ctl = True
except OSError: pass
for d in (fd, 0, 1): os.set_blocking(d, False)
ctl_buf, to_pty, to_out, stdin_open, pty_eof, MAX_Q = b'', bytearray(), bytearray(), True, False, 262144
def kill_group(sig):
    try: os.killpg(pid, sig)
    except OSError:
        try: os.kill(pid, sig)
        except OSError: pass
def on_term(_s, _f):
    kill_group(signal.SIGTERM)
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            if os.waitpid(pid, os.WNOHANG)[0] == pid: os._exit(0)
        except ChildProcessError: os._exit(0)
        time.sleep(0.05)
    kill_group(signal.SIGKILL); os._exit(0)
signal.signal(signal.SIGTERM, on_term)
while True:
    rw, ww = [], []
    if not pty_eof and len(to_out) < MAX_Q: rw.append(fd)
    if stdin_open and not pty_eof and len(to_pty) < MAX_Q: rw.append(0)
    if has_ctl and not pty_eof: rw.append(3)
    if to_pty and not pty_eof: ww.append(fd)
    if to_out: ww.append(1)
    if pty_eof and not to_out: break
    try: r, w, _ = select.select(rw, ww, [], 0.2)
    except InterruptedError: continue
    except OSError: break
    if fd in r:
        try:
            data = os.read(fd, 8192)
            if not data: pty_eof = True
            else: to_out.extend(data)
        except BlockingIOError: pass
        except OSError: pty_eof = True
    if 0 in r:
        try:
            data = os.read(0, 8192)
            if not data:
                stdin_open = False
                if not to_pty: break
            else: to_pty.extend(data)
        except BlockingIOError: pass
        except OSError: stdin_open = False
    if fd in w and to_pty:
        try:
            n = os.write(fd, to_pty)
            if n > 0: del to_pty[:n]
        except BlockingIOError: pass
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK): pty_eof = True
    if 1 in w and to_out:
        try:
            n = os.write(1, to_out)
            if n > 0: del to_out[:n]
        except BlockingIOError: pass
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK): break
    if has_ctl and 3 in r:
        try:
            chunk = os.read(3, 1024)
            if chunk:
                ctl_buf += chunk
                while b'\\n' in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b'\\n', 1)
                    parts = line.decode('utf8', 'ignore').strip().split()
                    if len(parts) == 2: set_size(int(parts[0]), int(parts[1]))
            else: has_ctl = False
        except BlockingIOError: pass
        except OSError: has_ctl = False
    if not to_out:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid: sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0)
        except ChildProcessError: sys.exit(0)
`.trim();

function writeUpgradeError(socket: Duplex, status: number, text: string): void {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
  socket.destroy();
}

const firstExisting = (candidates: Array<string | undefined>): string | undefined =>
  candidates.find((c) => Boolean(c && fsSync.existsSync(c)));

const resolveShell = (explicit?: string): string =>
  firstExisting([explicit, process.env.SHELL?.trim(), '/bin/zsh', '/bin/bash', '/bin/sh']) ?? '/bin/sh';

const clampInt = (raw: unknown, min: number, max: number, fallback: number): number =>
  Math.max(min, Math.min(max, Math.floor(Number(raw) || fallback)));

const rawToBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

function killChildGracefully(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  try { child.kill('SIGTERM'); } catch { return; }
  setTimeout(() => {
    if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  }, 1500).unref?.();
}

function resolveSafeCwd(rawCwd: string | null, userHome: string, extraRoots: string[]): string {
  const trimmed = rawCwd?.trim();
  if (trimmed && path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    const allowed = isAllowedRepoPath(resolved, userHome, extraRoots) || resolved === path.resolve(userHome);
    if (allowed && fsSync.existsSync(resolved) && fsSync.statSync(resolved).isDirectory()) return resolved;
  }
  return fsSync.existsSync(userHome) ? userHome : os.tmpdir();
}

export interface SpawnedPty {
  child: ChildProcess;
  resize: (cols: number, rows: number) => void;
}

export function spawnPtyShell(opts: { shell: string; cwd: string; cols: number; rows: number; sessionId?: string }): SpawnedPty {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    COLUMNS: String(opts.cols),
    LINES: String(opts.rows),
    ...(opts.sessionId ? { AX_STUDIO_SESSION: opts.sessionId } : {}),
  };

  const python3 = firstExisting(['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']);
  if (python3) {
    const child = spawn(python3, ['-u', '-c', PYTHON_PTY_SHIM, String(opts.cols), String(opts.rows), opts.shell], {
      cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const ctl = child.stdio[3] as Writable | null;
    ctl?.on('error', () => undefined);
    return {
      child,
      resize(cols, rows) {
        if (ctl?.writable) { try { ctl.write(`${cols} ${rows}\n`); } catch { /* closed */ } }
      },
    };
  }

  const useScript = process.platform === 'linux' && fsSync.existsSync('/usr/bin/script');
  const child = useScript
    ? spawn('/usr/bin/script', ['-q', '-f', '-c', 'exec "$AX_PTY_SHELL" -i', '/dev/null'], { cwd: opts.cwd, env: { ...env, AX_PTY_SHELL: opts.shell }, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(opts.shell, ['-i'], { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  return { child, resize() { try { child.kill('SIGWINCH'); } catch { /* ignore */ } } };
}

function parseControlMessage(raw: RawData, isBinary: boolean): { type: 'resize'; cols: number; rows: number } | { type: 'ping' } | null {
  if (isBinary) return null;
  const text = rawToBuffer(raw).toString('utf8');
  if (!text.startsWith('{') || text.length > 256) return null;
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (obj.type === 'resize') return { type: 'resize', cols: clampInt(obj.cols, 20, 500, 80), rows: clampInt(obj.rows, 5, 200, 24) };
    if (obj.type === 'ping') return { type: 'ping' };
  } catch { /* ignore */ }
  return null;
}

export class PtyWebSocketBridge {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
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
  }

  get activeCount(): number { return this.active.size; }

  async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/m/v1/app/dev/pty') return writeUpgradeError(socket, 404, 'Not Found');
    if (this.opts.validateOrigin && !this.opts.validateOrigin(req)) return writeUpgradeError(socket, 403, 'Forbidden');
    const caller = await this.opts.authenticate(req).catch(() => undefined);
    if (!caller) return writeUpgradeError(socket, 401, 'Unauthorized');
    if (this.active.size >= this.maxSessions) return writeUpgradeError(socket, 429, 'Too Many Terminal Sessions');

    const cwd = resolveSafeCwd(url.searchParams.get('cwd'), this.userHome, this.extraRoots);
    const sessionId = url.searchParams.get('session')?.trim() || undefined;
    const cols = clampInt(url.searchParams.get('cols'), 20, 500, 100);
    const rows = clampInt(url.searchParams.get('rows'), 5, 200, 32);

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachSession(ws, { cwd, cols, rows, sessionId, deviceId: caller.deviceId });
    });
  }

  private attachSession(ws: WebSocket, params: { cwd: string; cols: number; rows: number; sessionId?: string; deviceId: string }): void {
    let pty: SpawnedPty;
    try {
      pty = spawnPtyShell({ shell: this.shell, cwd: params.cwd, cols: params.cols, rows: params.rows, sessionId: params.sessionId });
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
      idleTimer = setTimeout(() => { ws.close(1000, 'idle_timeout'); }, this.idleTimeoutMs);
      idleTimer.unref?.();
    };
    bumpIdle();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (idleTimer) clearTimeout(idleTimer);
      this.active.delete(entry);
      killChildGracefully(child);
    };
    const closeWs = (code: number, reason: string) => {
      cleanup();
      if (ws.readyState === WebSocket.OPEN) { try { ws.close(code, reason); } catch { /* ignore */ } }
    };

    const sendOutput = (chunk: Buffer) => {
      bumpIdle();
      if (ws.readyState === WebSocket.OPEN) { try { ws.send(chunk); } catch { /* close handles cleanup */ } }
    };
    child.stdout?.on('data', sendOutput);
    child.stderr?.on('data', sendOutput);
    child.on('exit', (code) => closeWs(1000, `exit:${code ?? 0}`));
    child.on('error', () => closeWs(1011, 'pty_error'));

    ws.on('message', (data, isBinary) => {
      bumpIdle();
      const ctrl = parseControlMessage(data, isBinary);
      if (ctrl?.type === 'ping') { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong', ts: Date.now() })); return; }
      if (ctrl?.type === 'resize') { resize(ctrl.cols, ctrl.rows); return; }
      if (child.stdin?.writable) child.stdin.write(rawToBuffer(data));
    });
    ws.on('close', cleanup).on('error', cleanup);
  }

  private terminateEntry(entry: { ws: WebSocket; child: ChildProcess }, code: number, reason: string): void {
    try { entry.ws.close(code, reason); } catch { /* ignore */ }
    killChildGracefully(entry.child);
  }

  closeDevice(deviceId: string): void {
    for (const entry of [...this.active]) {
      if (entry.deviceId !== deviceId) continue;
      this.active.delete(entry);
      this.terminateEntry(entry, 1008, 'device_revoked');
    }
  }

  closeAll(): void {
    for (const entry of [...this.active]) this.terminateEntry(entry, 1001, 'server_shutdown');
    this.active.clear();
  }
}
