/**
 * Built-in iOS Simulator Control Engine (`xcrun simctl` via safe `execFile`, no shell interpolation).
 *
 * Gracefully degrades on Linux or macOS hosts without Xcode / CoreSimulator installed.
 */
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runtimeLabel, UDID_RE } from './preview.js';

const execFileAsync = promisify(execFileCb);

export type SimulatorExec = (
  bin: string,
  args: readonly string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultSimExec: SimulatorExec = async (bin, args, opts) => {
  const res = await execFileAsync(bin, [...args], {
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    encoding: 'utf8',
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

export interface SimulatorExecOpts {
  exec?: SimulatorExec;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

export interface SimulatorDevice {
  udid: string;
  name: string;
  runtime: string;
  state: 'Booted' | 'Shutdown' | (string & {});
  isAvailable: boolean;
}

export interface SimulatorListResult {
  available: boolean;
  devices: SimulatorDevice[];
  booted: SimulatorDevice[];
  error?: string;
}

export interface SimulatorBootResult {
  ok: boolean;
  udid?: string;
  name?: string;
  runtime?: string;
  alreadyBooted?: boolean;
  openedApp?: boolean;
  error?: string;
}

export interface SimulatorScreenshotResult {
  ok: boolean;
  mimeType?: 'image/png';
  base64?: string;
  path?: string;
  width?: number;
  height?: number;
  udid?: string;
  error?: string;
}

export interface SimulatorActionResult {
  ok: boolean;
  udid?: string;
  url?: string;
  bundleId?: string;
  message?: string;
  error?: string;
}

const UNAVAILABLE_MSG = 'macOS Xcode Simulator unavailable on this host.';
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/;
const BLOCKED_URL_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file', 'blob', 'about']);
const SAFE_SCHEME_RE = /^([a-z][a-z0-9+.-]{1,30}):\/\//i;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;

/** Validates a simulator target UDID (UUID or `'booted'`). */
export function isValidSimulatorTarget(target: string): boolean {
  return target === 'booted' || UDID_RE.test(target);
}

/** Validates an `http://`, `https://`, or safe custom app URL scheme for `simctl openurl`. */
export function validateSimulatorUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-') || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return { ok: false, error: 'Invalid URL format.' };
  }
  const m = SAFE_SCHEME_RE.exec(trimmed);
  if (!m) {
    return { ok: false, error: 'URL must use http://, https://, or a valid app scheme (scheme://...).' };
  }
  const scheme = m[1]!.toLowerCase();
  if (BLOCKED_URL_SCHEMES.has(scheme)) {
    return { ok: false, error: `Blocked URL scheme: ${scheme}:` };
  }
  if (scheme === 'http' || scheme === 'https') {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return { ok: false, error: 'HTTP(S) URL requires a hostname.' };
    } catch {
      return { ok: false, error: 'Malformed HTTP(S) URL.' };
    }
  }
  return { ok: true, url: trimmed };
}

/** Validates a reverse-DNS iOS bundle identifier (e.g. `com.example.myapp`). */
export function isValidBundleId(bundleId: string): boolean {
  const trimmed = bundleId.trim();
  return trimmed.length > 0 && trimmed.length <= 160 && BUNDLE_ID_RE.test(trimmed);
}

/** Extracts width/height from a PNG buffer's IHDR chunk (returns `{}` for non-PNG buffers). */
export function parsePngDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 24) return {};
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk at bytes 12..15
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a ||
    buf.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    return {};
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height || width > 32_768 || height > 32_768) return {};
  return { width, height };
}

function runtimeSortScore(runtime: string): number {
  const m = /^(iOS|iPadOS|watchOS|tvOS|visionOS)\s+(\d+)(?:\.(\d+))?/i.exec(runtime.trim());
  if (!m) return 0;
  const osWeight = m[1]!.toLowerCase() === 'ios' ? 10_000 : 1_000;
  const major = Number(m[2] ?? 0);
  const minor = Number(m[3] ?? 0);
  return osWeight + major * 100 + minor;
}

function deviceRank(d: SimulatorDevice): [number, number, number, string] {
  const bootedRank = d.state === 'Booted' ? 0 : 1;
  const isIphone = /\biphone\b/i.test(d.name) ? 0 : /\bipad\b/i.test(d.name) ? 1 : 2;
  const rtScore = -runtimeSortScore(d.runtime);
  return [bootedRank, isIphone, rtScore, d.name];
}

function compareDevices(a: SimulatorDevice, b: SimulatorDevice): number {
  const ra = deviceRank(a);
  const rb = deviceRank(b);
  for (let i = 0; i < 3; i++) {
    if (ra[i]! !== rb[i]!) return (ra[i] as number) - (rb[i] as number);
  }
  return (ra[3] as string).localeCompare(rb[3] as string);
}

/** Parses `xcrun simctl list devices available -j` output into a clean sorted list. */
export function parseSimctlDevices(json: string): SimulatorDevice[] {
  let obj: {
    devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>>;
  };
  try {
    obj = JSON.parse(json) as typeof obj;
  } catch {
    return [];
  }
  const out: SimulatorDevice[] = [];
  for (const [runtimeKey, list] of Object.entries(obj.devices ?? {})) {
    const runtime = runtimeLabel(runtimeKey);
    for (const d of list ?? []) {
      if (!d?.udid || !UDID_RE.test(d.udid)) continue;
      const isAvailable = d.isAvailable !== false;
      if (!isAvailable) continue;
      const rawState = typeof d.state === 'string' && d.state.trim() ? d.state.trim() : 'Shutdown';
      const state: SimulatorDevice['state'] = rawState === 'Booted' || rawState === 'Shutdown' ? rawState : rawState;
      out.push({
        udid: d.udid,
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Simulator',
        runtime,
        state,
        isAvailable: true,
      });
    }
  }
  out.sort(compareDevices);
  return out;
}

function extractExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const rec = err as { code?: unknown; stderr?: unknown; stdout?: unknown; message?: unknown };
  const stderr = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
  const msg = typeof rec.message === 'string' ? rec.message.trim() : '';
  return stderr || msg || String(err);
}

function isUnavailableError(err: unknown): boolean {
  const rec = err as { code?: unknown } | null;
  if (rec?.code === 'ENOENT') return true;
  const text = extractExecError(err);
  return /unable to find utility|xcode-select|no developer tools|CoreSimulatorService|not found/i.test(text);
}

/** Lists all available iOS/Apple Simulators (sorted: Booted first, then newest iOS iPhones). */
export async function listSimulators(opts: SimulatorExecOpts = {}): Promise<SimulatorListResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { available: false, devices: [], booted: [], error: UNAVAILABLE_MSG };
  }
  const run = opts.exec ?? defaultSimExec;
  try {
    const { stdout } = await run('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
      timeout: opts.timeoutMs ?? 8_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const devices = parseSimctlDevices(stdout);
    const booted = devices.filter((d) => d.state === 'Booted');
    return { available: true, devices, booted };
  } catch (err) {
    if (isUnavailableError(err)) {
      return { available: false, devices: [], booted: [], error: UNAVAILABLE_MSG };
    }
    return { available: false, devices: [], booted: [], error: extractExecError(err).slice(0, 300) };
  }
}

/** Selects the best available iPhone simulator (preferring an already-booted iPhone, else newest iOS iPhone). */
export function selectBestIphoneSimulator(devices: readonly SimulatorDevice[]): SimulatorDevice | undefined {
  const sorted = [...devices].sort(compareDevices);
  const iphone = sorted.find((d) => /\biphone\b/i.test(d.name) && /^iOS\b/i.test(d.runtime))
    ?? sorted.find((d) => /\biphone\b/i.test(d.name));
  return iphone ?? sorted[0];
}

/** Boots a target simulator UDID (or the best available iPhone simulator when omitted). */
export async function bootSimulator(
  udid?: string,
  opts: SimulatorExecOpts & { openApp?: boolean } = {},
): Promise<SimulatorBootResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: UNAVAILABLE_MSG };
  }
  const run = opts.exec ?? defaultSimExec;
  let targetUdid = udid?.trim() || '';
  let picked: SimulatorDevice | undefined;

  if (targetUdid) {
    if (!UDID_RE.test(targetUdid)) {
      return { ok: false, error: `Invalid simulator UDID: ${targetUdid}` };
    }
  } else {
    const listed = await listSimulators(opts);
    if (!listed.available) {
      return { ok: false, error: listed.error ?? UNAVAILABLE_MSG };
    }
    picked = selectBestIphoneSimulator(listed.devices);
    if (!picked) {
      return { ok: false, error: 'No available iOS Simulator devices found.' };
    }
    targetUdid = picked.udid;
  }

  let alreadyBooted = picked?.state === 'Booted';
  if (!alreadyBooted) {
    try {
      await run('xcrun', ['simctl', 'boot', targetUdid], {
        timeout: opts.timeoutMs ?? 20_000,
        maxBuffer: 2 * 1024 * 1024,
      });
    } catch (err) {
      const msg = extractExecError(err);
      if (/current state:\s*Booted/i.test(msg)) {
        alreadyBooted = true;
      } else if (isUnavailableError(err)) {
        return { ok: false, udid: targetUdid, error: UNAVAILABLE_MSG };
      } else {
        return { ok: false, udid: targetUdid, error: msg.slice(0, 300) };
      }
    }
    if (!alreadyBooted) {
      try {
        await run('xcrun', ['simctl', 'bootstatus', targetUdid, '-b'], {
          timeout: opts.timeoutMs ?? 30_000,
          maxBuffer: 2 * 1024 * 1024,
        });
      } catch (err) {
        if (isUnavailableError(err)) {
          return { ok: false, udid: targetUdid, error: UNAVAILABLE_MSG };
        }
        return { ok: false, udid: targetUdid, error: `Simulator did not finish booting: ${extractExecError(err).slice(0, 260)}` };
      }
    }
  }

  let openedApp = false;
  if (opts.openApp) {
    try {
      await run('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', targetUdid], {
        timeout: 8_000,
        maxBuffer: 512 * 1024,
      });
      openedApp = true;
    } catch {
      /* non-fatal on headless CI or locked screen */
    }
  }

  return {
    ok: true,
    udid: targetUdid,
    ...(picked ? { name: picked.name, runtime: picked.runtime } : {}),
    alreadyBooted,
    ...(opts.openApp ? { openedApp } : {}),
  };
}

/** Captures a PNG screenshot from the booted (or specified) iOS Simulator. */
export async function captureSimulatorScreenshot(
  udid?: string,
  opts: SimulatorExecOpts & { savePath?: string } = {},
): Promise<SimulatorScreenshotResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: UNAVAILABLE_MSG };
  }
  const target = udid?.trim() || 'booted';
  if (!isValidSimulatorTarget(target)) {
    return { ok: false, error: `Invalid simulator target: ${target}` };
  }
  const run = opts.exec ?? defaultSimExec;
  const keepFile = Boolean(opts.savePath?.trim());
  const filePath = keepFile
    ? path.resolve(opts.savePath!.trim())
    : path.join(os.tmpdir(), `ax-sim-${randomBytes(8).toString('hex')}.png`);

  if (keepFile) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }

  try {
    await run('xcrun', ['simctl', 'io', target, 'screenshot', filePath], {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const png = await fs.readFile(filePath);
    if (!png.length) {
      return { ok: false, udid: target, error: 'Captured screenshot was empty.' };
    }
    const { width, height } = parsePngDimensions(png);
    return {
      ok: true,
      mimeType: 'image/png',
      base64: png.toString('base64'),
      ...(keepFile ? { path: filePath } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      udid: target,
    };
  } catch (err) {
    if (isUnavailableError(err)) {
      return { ok: false, udid: target, error: UNAVAILABLE_MSG };
    }
    return { ok: false, udid: target, error: extractExecError(err).slice(0, 300) };
  } finally {
    if (!keepFile) {
      await fs.unlink(filePath).catch(() => undefined);
    }
  }
}

/** Opens a validated `http://`, `https://`, or custom app URL scheme in the simulator. */
export async function openSimulatorUrl(
  url: string,
  udid?: string,
  opts: SimulatorExecOpts = {},
): Promise<SimulatorActionResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: UNAVAILABLE_MSG };
  }
  const checked = validateSimulatorUrl(url);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  const target = udid?.trim() || 'booted';
  if (!isValidSimulatorTarget(target)) {
    return { ok: false, error: `Invalid simulator target: ${target}` };
  }
  const run = opts.exec ?? defaultSimExec;
  try {
    await run('xcrun', ['simctl', 'openurl', target, checked.url], {
      timeout: opts.timeoutMs ?? 10_000,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, udid: target, url: checked.url, message: `Opened ${checked.url} in simulator (${target}).` };
  } catch (err) {
    if (isUnavailableError(err)) {
      return { ok: false, udid: target, error: UNAVAILABLE_MSG };
    }
    return { ok: false, udid: target, error: extractExecError(err).slice(0, 300) };
  }
}

/** Launches an installed app by reverse-DNS bundle identifier in the simulator. */
export async function launchSimulatorApp(
  bundleId: string,
  udid?: string,
  opts: SimulatorExecOpts = {},
): Promise<SimulatorActionResult> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: UNAVAILABLE_MSG };
  }
  const cleanBundle = bundleId.trim();
  if (!isValidBundleId(cleanBundle)) {
    return { ok: false, error: `Invalid bundle identifier: ${bundleId}` };
  }
  const target = udid?.trim() || 'booted';
  if (!isValidSimulatorTarget(target)) {
    return { ok: false, error: `Invalid simulator target: ${target}` };
  }
  const run = opts.exec ?? defaultSimExec;
  try {
    const { stdout } = await run('xcrun', ['simctl', 'launch', target, cleanBundle], {
      timeout: opts.timeoutMs ?? 12_000,
      maxBuffer: 1024 * 1024,
    });
    return {
      ok: true,
      udid: target,
      bundleId: cleanBundle,
      message: stdout.trim() || `Launched ${cleanBundle} in simulator (${target}).`,
    };
  } catch (err) {
    if (isUnavailableError(err)) {
      return { ok: false, udid: target, error: UNAVAILABLE_MSG };
    }
    return { ok: false, udid: target, error: extractExecError(err).slice(0, 300) };
  }
}
