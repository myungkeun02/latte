import { spawn } from 'node:child_process';
import fs from 'node:fs';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Name of the signal that ended the child (e.g. SIGTERM), when it was killed by one. */
  signal?: string;
  /** Set when `maxOutputChars` cut the head of stdout or stderr (only the tail was kept). */
  truncated?: boolean;
}

export interface ExecOptions {
  input?: string;
  /**
   * A file given to the child as its stdin (opened with O_NOFOLLOW, must be a regular file; the descriptor
   * is handed to the child and closed in the parent). Mutually exclusive with `input`.
   */
  stdinFile?: string;
  timeoutMs: number;
  cwd?: string;
  /** Extra variables layered over process.env (e.g. CLAUDE_CONFIG_DIR). */
  env?: NodeJS.ProcessEnv;
  /** When true the child gets exactly `env` (nothing inherited from process.env). */
  replaceEnv?: boolean;
  /** Keep at most this many characters of each stream (the tail); `truncated` is set when anything was dropped. */
  maxOutputChars?: number;
  /** Encoding of `stdout` (default utf8). */
  stdoutEncoding?: 'utf8' | 'base64';
  /** Run the child as the leader of its own process group (detached) and kill the whole group on exit/timeout. */
  processGroup?: boolean;
  onSpawn?: (pgid: number) => void;
}

export type Exec = (cmd: string, args: string[], opts: ExecOptions) => Promise<ExecResult>;

const KILL_AFTER_MS = 2_000;
const GIVE_UP_AFTER_KILL_MS = 2_000;

function openStdinFile(p: string): number | string {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e) {
    return `stdinFile: cannot open (${(e as NodeJS.ErrnoException).code ?? 'error'})`;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) {
      fs.closeSync(fd);
      return 'stdinFile: not a regular file';
    }
  } catch {
    fs.closeSync(fd);
    return 'stdinFile: cannot stat';
  }
  return fd;
}

export const defaultExec: Exec = (cmd, args, opts) =>
  new Promise((resolve) => {
    let stdinFd: number | undefined;
    if (opts.stdinFile !== undefined) {
      if (opts.input !== undefined) {
        resolve({ code: -1, stdout: '', stderr: 'stdinFile and input are exclusive', timedOut: false });
        return;
      }
      const fd = openStdinFile(opts.stdinFile);
      if (typeof fd === 'string') {
        resolve({ code: -1, stdout: '', stderr: fd, timedOut: false });
        return;
      }
      stdinFd = fd;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const cap = opts.maxOutputChars && opts.maxOutputChars > 0 ? opts.maxOutputChars : Infinity;
    const keep = (buf: string, d: string): string => {
      const next = buf + d;
      if (next.length <= cap) return next;
      truncated = true;
      return next.slice(next.length - cap);
    };
    const timers: NodeJS.Timeout[] = [];
    const finish = (code: number, signal?: string) => {
      if (settled) return;
      settled = true;
      if (opts.processGroup && child.pid) {
        const pg = child.pid;
        const killGroup = () => {
          try {
            process.kill(-pg, 'SIGKILL');
          } catch {
            /* gone */
          }
        };
        killGroup();
        for (const ms of [50, 250, 1000]) setTimeout(killGroup, ms).unref();
      }
      for (const t of timers) clearTimeout(t);
      resolve({ code, stdout, stderr, timedOut, ...(signal ? { signal } : {}), ...(truncated ? { truncated } : {}) });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.replaceEnv ? { ...(opts.env ?? {}) } : opts.env ? { ...process.env, ...opts.env } : process.env,
        stdio: [stdinFd ?? 'pipe', 'pipe', 'pipe'],
        ...(opts.processGroup ? { detached: true } : {}),
      });
    } finally {
      if (stdinFd !== undefined) fs.closeSync(stdinFd);
    }
    const group = opts.processGroup === true;
    const kill = (sig: NodeJS.Signals) => {
      if (group && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          /* group already gone */
        }
      }
      child.kill(sig);
    };
    if (group && child.pid) {
      try {
        opts.onSpawn?.(child.pid);
      } catch {
        /* ignore */
      }
    }
    timers.push(
      setTimeout(() => {
        timedOut = true;
        kill('SIGTERM');
        timers.push(
          setTimeout(() => {
            kill('SIGKILL');
            timers.push(setTimeout(() => finish(-1), GIVE_UP_AFTER_KILL_MS));
          }, KILL_AFTER_MS),
        );
      }, opts.timeoutMs),
    );
    child.stdout!.setEncoding(opts.stdoutEncoding === 'base64' ? 'base64' : 'utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      stdout = keep(stdout, d);
    });
    child.stderr!.on('data', (d: string) => {
      stderr = keep(stderr, d);
    });
    child.on('error', (err) => {
      stderr += String(err);
      finish(-1);
    });
    child.on('close', (code, signal) => finish(code ?? -1, signal ?? undefined));
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input ?? '');
    }
  });
