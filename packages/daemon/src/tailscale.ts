/**
 * Safe Tailscale CLI status detection for `@ax-devstudio/daemon`.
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
  port?: number;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  exec?: TailscaleExecFn;
  binaries?: string[];
}

interface RawTailscaleStatusJson {
  BackendState?: unknown;
  Self?: { DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown };
  CurrentTailnet?: { Name?: unknown; MagicDNSSuffix?: unknown };
  MagicDNSSuffix?: unknown;
}

const TAILSCALE_IPV4_RE = /^100\.(?:\d{1,3}\.){2}\d{1,3}$/;
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

async function defaultTailscaleExec(file: string, args: string[], options: { timeout: number; maxBuffer: number }) {
  const res = await execFileAsync(file, args, { ...options, encoding: 'utf8', windowsHide: true });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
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

  const backendState = optStr(raw.BackendState);
  const running = backendState === 'Running';
  const dnsName = optStr(raw.Self?.DNSName)?.replace(/\.+$/, '') || undefined;
  const ip = (Array.isArray(raw.Self?.TailscaleIPs) ? raw.Self.TailscaleIPs : [])
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .find((v) => TAILSCALE_IPV4_RE.test(v));
  const tailnetName = optStr(raw.CurrentTailnet?.Name) || optStr(raw.CurrentTailnet?.MagicDNSSuffix) || optStr(raw.MagicDNSSuffix);

  const suggestedHttpUrl = running ? (ip ? `http://${ip}:${port}` : dnsName ? `http://${dnsName}:${port}` : undefined) : undefined;
  const suggestedHttpsUrl = running && dnsName ? `https://${dnsName}` : undefined;
  const note = !running
    ? (backendState ? `Tailscale is installed but not running (${backendState}).` : 'Tailscale is installed but not running.')
    : dnsName
      ? `For HTTPS via Tailscale Serve, run: tailscale serve --bg http://127.0.0.1:${port}`
      : undefined;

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

export async function detectTailscaleStatus(opts: DetectTailscaleOptions = {}): Promise<TailscaleStatus> {
  const port = typeof opts.port === 'number' && Number.isFinite(opts.port) && opts.port > 0 ? Math.floor(opts.port) : 47620;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TAILSCALE_TIMEOUT_MS;
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultTailscaleExec;
  const bins = opts.binaries ?? (platform === 'darwin'
    ? ['tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', MACOS_TAILSCALE_APP_BIN]
    : ['tailscale']);

  for (const bin of bins) {
    try {
      const { stdout } = await exec(bin, ['status', '--json'], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
      return parseTailscaleJson(stdout, port) ?? { installed: true, running: false, note: 'Tailscale returned unexpected output.' };
    } catch (err) {
      if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      const errObj = err as { stdout?: unknown; stderr?: unknown };
      const parsed = typeof errObj?.stdout === 'string' ? parseTailscaleJson(errObj.stdout, port) : null;
      if (parsed) return parsed;

      const errStderr = typeof errObj?.stderr === 'string' ? errObj.stderr.trim() : '';
      const combined = `${errStderr} ${err instanceof Error ? err.message : String(err)}`.trim();
      const backendState = /stopped/i.test(combined) ? 'Stopped' : /needs\s*login|logged\s*out/i.test(combined) ? 'NeedsLogin' : undefined;
      return {
        installed: true,
        running: false,
        ...(backendState ? { backendState } : {}),
        note: errStderr || (backendState ? `Tailscale is not running (${backendState}).` : 'Tailscale is installed but not running.'),
      };
    }
  }
  return { installed: false, running: false, note: 'Tailscale CLI is not installed.' };
}
