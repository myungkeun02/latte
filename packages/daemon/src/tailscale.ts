/**
 * Safe Tailscale CLI status detection for `@ax-devstudio/daemon`.
 *
 * Uses `execFile` with explicit argument arrays (never a shell) and a 3-second timeout,
 * with automatic fallback to `/Applications/Tailscale.app/Contents/MacOS/Tailscale` on macOS.
 */
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const DEFAULT_TAILSCALE_TIMEOUT_MS = 3_000;
export const MACOS_TAILSCALE_APP_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  backendState?: string;
  dnsName?: string;
  ip?: string;
  tailnetName?: string;
  suggestedHttpUrl?: string;
  suggestedHttpsUrl?: string;
  note?: string;
}

export type TailscaleExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface DetectTailscaleOptions {
  /** Local daemon HTTP port used for `suggestedHttpUrl` (defaults to `47620`). */
  port?: number;
  /** Timeout in milliseconds (defaults to `3000`). */
  timeoutMs?: number;
  /** Override platform detection (primarily for tests). */
  platform?: NodeJS.Platform;
  /** Injectable `execFile`-compatible runner (primarily for tests). */
  exec?: TailscaleExecFn;
  /** Explicit candidate binaries to probe in order. */
  binaries?: string[];
}

interface RawTailscaleStatusJson {
  BackendState?: unknown;
  Self?: {
    DNSName?: unknown;
    TailscaleIPs?: unknown;
    Online?: unknown;
  };
  CurrentTailnet?: {
    Name?: unknown;
    MagicDNSSuffix?: unknown;
  };
  MagicDNSSuffix?: unknown;
}

const TAILSCALE_IPV4_RE = /^100\.(?:\d{1,3}\.){2}\d{1,3}$/;

async function defaultTailscaleExec(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, args, {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

function candidateBinaries(platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    return [
      'tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      MACOS_TAILSCALE_APP_BIN,
    ];
  }
  return ['tailscale'];
}

function parseTailscaleJson(stdout: string, port: number): TailscaleStatus | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return null;

  let raw: RawTailscaleStatusJson;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as RawTailscaleStatusJson;
  } catch {
    return null;
  }

  const backendState =
    typeof raw.BackendState === 'string' && raw.BackendState.trim()
      ? raw.BackendState.trim()
      : undefined;
  const running = backendState === 'Running';

  const rawDns =
    typeof raw.Self?.DNSName === 'string'
      ? raw.Self.DNSName.trim().replace(/\.+$/, '')
      : '';
  const dnsName = rawDns || undefined;

  const rawIps = Array.isArray(raw.Self?.TailscaleIPs) ? raw.Self.TailscaleIPs : [];
  const ip = rawIps
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .find((v) => TAILSCALE_IPV4_RE.test(v));

  const rawTailnet =
    (typeof raw.CurrentTailnet?.Name === 'string' && raw.CurrentTailnet.Name.trim()) ||
    (typeof raw.CurrentTailnet?.MagicDNSSuffix === 'string' && raw.CurrentTailnet.MagicDNSSuffix.trim()) ||
    (typeof raw.MagicDNSSuffix === 'string' && raw.MagicDNSSuffix.trim()) ||
    '';
  const tailnetName = rawTailnet || undefined;

  const suggestedHttpUrl = running
    ? ip
      ? `http://${ip}:${port}`
      : dnsName
        ? `http://${dnsName}:${port}`
        : undefined
    : undefined;
  const suggestedHttpsUrl = running && dnsName ? `https://${dnsName}` : undefined;

  let note: string | undefined;
  if (!running) {
    note = backendState
      ? `Tailscale is installed but not running (${backendState}).`
      : 'Tailscale is installed but not running.';
  } else if (dnsName) {
    note = `For HTTPS via Tailscale Serve, run: tailscale serve --bg http://127.0.0.1:${port}`;
  }

  return {
    installed: true,
    running,
    ...(backendState ? { backendState } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...(ip ? { ip } : {}),
    ...(tailnetName ? { tailnetName } : {}),
    ...(suggestedHttpUrl ? { suggestedHttpUrl } : {}),
    ...(suggestedHttpsUrl ? { suggestedHttpsUrl } : {}),
    ...(note ? { note } : {}),
  };
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT';
}

export async function detectTailscaleStatus(
  opts: DetectTailscaleOptions = {},
): Promise<TailscaleStatus> {
  const port = typeof opts.port === 'number' && Number.isFinite(opts.port) && opts.port > 0 ? Math.floor(opts.port) : 47620;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TAILSCALE_TIMEOUT_MS;
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultTailscaleExec;
  const bins = opts.binaries ?? candidateBinaries(platform);

  for (const bin of bins) {
    try {
      const { stdout } = await exec(bin, ['status', '--json'], {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = parseTailscaleJson(stdout, port);
      if (parsed) return parsed;
      return {
        installed: true,
        running: false,
        note: 'Tailscale returned unexpected output.',
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        continue;
      }
      // Binary exists but exited non-zero (common when Tailscale daemon is stopped or logged out).
      const errStdout = typeof (err as { stdout?: unknown })?.stdout === 'string' ? (err as { stdout: string }).stdout : '';
      const parsed = parseTailscaleJson(errStdout, port);
      if (parsed) return parsed;

      const errStderr = typeof (err as { stderr?: unknown })?.stderr === 'string' ? (err as { stderr: string }).stderr.trim() : '';
      const errMsg = err instanceof Error ? err.message : String(err);
      const combined = `${errStderr} ${errMsg}`.trim();
      let backendState: string | undefined;
      if (/stopped/i.test(combined)) backendState = 'Stopped';
      else if (/needs\s*login|logged\s*out/i.test(combined)) backendState = 'NeedsLogin';

      return {
        installed: true,
        running: false,
        ...(backendState ? { backendState } : {}),
        note: errStderr || (backendState ? `Tailscale is not running (${backendState}).` : 'Tailscale is installed but not running.'),
      };
    }
  }

  return {
    installed: false,
    running: false,
    note: 'Tailscale CLI is not installed.',
  };
}
