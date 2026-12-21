/** Built-in iOS Simulator Control Engine (`xcrun simctl` via safe `execFile`, no shell interpolation). */
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runtimeLabel, UDID_RE } from './preview.js';

const execFileAsync = promisify(execFileCb);

export type SimulatorExec = (bin: string, args: readonly string[], opts: { timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
const defaultSimExec: SimulatorExec = async (bin, args, opts) => {
  const res = await execFileAsync(bin, [...args], { ...opts, encoding: 'utf8' });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

export interface SimulatorExecOpts { exec?: SimulatorExec; platform?: NodeJS.Platform; timeoutMs?: number }
export interface SimulatorDevice { udid: string; name: string; runtime: string; state: 'Booted' | 'Shutdown' | (string & {}); isAvailable: boolean }
export interface SimulatorListResult { available: boolean; devices: SimulatorDevice[]; booted: SimulatorDevice[]; error?: string }
export interface SimulatorBootResult { ok: boolean; udid?: string; name?: string; runtime?: string; alreadyBooted?: boolean; openedApp?: boolean; error?: string }
export interface SimulatorScreenshotResult { ok: boolean; mimeType?: 'image/png'; base64?: string; path?: string; width?: number; height?: number; udid?: string; error?: string }
export interface SimulatorActionResult { ok: boolean; udid?: string; url?: string; bundleId?: string; message?: string; error?: string }

const UNAVAILABLE_MSG = 'macOS Xcode Simulator unavailable on this host.';
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/;
const BLOCKED_URL_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file', 'blob', 'about']);
const SAFE_SCHEME_RE = /^([a-z][a-z0-9+.-]{1,30}):\/\//i;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UNAVAIL_RE = /unable to find utility|xcode-select|no developer tools|CoreSimulatorService|not found/i;

export const isValidSimulatorTarget = (target: string): boolean => target === 'booted' || UDID_RE.test(target);

/** Validates an `http://`, `https://`, or safe custom app URL scheme for `simctl openurl`. */
export function validateSimulatorUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-') || CONTROL_OR_SPACE_RE.test(trimmed)) return { ok: false, error: 'Invalid URL format.' };
  const m = SAFE_SCHEME_RE.exec(trimmed);
  if (!m) return { ok: false, error: 'URL must use http://, https://, or a valid app scheme (scheme://...).' };
  const scheme = m[1]!.toLowerCase();
  if (BLOCKED_URL_SCHEMES.has(scheme)) return { ok: false, error: `Blocked URL scheme: ${scheme}:` };
  if (scheme === 'http' || scheme === 'https') {
    try { if (!new URL(trimmed).hostname) return { ok: false, error: 'HTTP(S) URL requires a hostname.' }; }
    catch { return { ok: false, error: 'Malformed HTTP(S) URL.' }; }
  }
  return { ok: true, url: trimmed };
}

export function isValidBundleId(bundleId: string): boolean {
  const t = bundleId.trim();
  return t.length > 0 && t.length <= 160 && BUNDLE_ID_RE.test(t);
}

/** Extracts width/height from a PNG buffer's IHDR chunk (returns `{}` for non-PNG buffers). */
export function parsePngDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('ascii', 12, 16) !== 'IHDR') return {};
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  return width && height && width <= 32_768 && height <= 32_768 ? { width, height } : {};
}

function compareDevices(a: SimulatorDevice, b: SimulatorDevice): number {
  const rtScore = (rt: string) => {
    const m = /^(iOS|iPadOS|watchOS|tvOS|visionOS)\s+(\d+)(?:\.(\d+))?/i.exec(rt.trim());
    return m ? (m[1]!.toLowerCase() === 'ios' ? 10_000 : 1_000) + Number(m[2] ?? 0) * 100 + Number(m[3] ?? 0) : 0;
  };
  const rank = (d: SimulatorDevice): [number, number, number] => [
    d.state === 'Booted' ? 0 : 1,
    /\biphone\b/i.test(d.name) ? 0 : /\bipad\b/i.test(d.name) ? 1 : 2,
    -rtScore(d.runtime),
  ];
  const ra = rank(a), rb = rank(b);
  return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || a.name.localeCompare(b.name);
}

/** Parses `xcrun simctl list devices available -j` output into a clean sorted list. */
export function parseSimctlDevices(json: string): SimulatorDevice[] {
  let obj: { devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>> };
  try { obj = JSON.parse(json) as typeof obj; } catch { return []; }
  const out: SimulatorDevice[] = [];
  for (const [runtimeKey, list] of Object.entries(obj.devices ?? {})) {
    const runtime = runtimeLabel(runtimeKey);
    for (const d of list ?? []) {
      if (!d?.udid || !UDID_RE.test(d.udid) || d.isAvailable === false) continue;
      out.push({
        udid: d.udid,
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : 'Simulator',
        runtime,
        state: typeof d.state === 'string' && d.state.trim() ? d.state.trim() : 'Shutdown',
        isAvailable: true,
      });
    }
  }
  return out.sort(compareDevices);
}

function extractExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const { stderr, message } = err as { stderr?: unknown; message?: unknown };
  return (typeof stderr === 'string' && stderr.trim()) || (typeof message === 'string' && message.trim()) || String(err);
}

const isUnavailableError = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === 'ENOENT' || UNAVAIL_RE.test(extractExecError(err));
const simErrorMsg = (err: unknown, max = 300): string =>
  isUnavailableError(err) ? UNAVAILABLE_MSG : extractExecError(err).slice(0, max);
const isDarwin = (opts: SimulatorExecOpts): boolean => (opts.platform ?? process.platform) === 'darwin';
const runSimctl = (opts: SimulatorExecOpts, args: readonly string[], defaultTimeout: number, maxBuffer = 2 * 1024 * 1024) =>
  (opts.exec ?? defaultSimExec)('xcrun', ['simctl', ...args], { timeout: opts.timeoutMs ?? defaultTimeout, maxBuffer });

/** Lists all available iOS/Apple Simulators (sorted: Booted first, then newest iOS iPhones). */
export async function listSimulators(opts: SimulatorExecOpts = {}): Promise<SimulatorListResult> {
  if (!isDarwin(opts)) return { available: false, devices: [], booted: [], error: UNAVAILABLE_MSG };
  try {
    const { stdout } = await runSimctl(opts, ['list', 'devices', 'available', '-j'], 8_000, 8 * 1024 * 1024);
    const devices = parseSimctlDevices(stdout);
    return { available: true, devices, booted: devices.filter((d) => d.state === 'Booted') };
  } catch (err) {
    return { available: false, devices: [], booted: [], error: simErrorMsg(err) };
  }
}

/** Selects the best available iPhone simulator (preferring an already-booted iPhone, else newest iOS iPhone). */
export function selectBestIphoneSimulator(devices: readonly SimulatorDevice[]): SimulatorDevice | undefined {
  const sorted = [...devices].sort(compareDevices);
  return sorted.find((d) => /\biphone\b/i.test(d.name) && /^iOS\b/i.test(d.runtime))
    ?? sorted.find((d) => /\biphone\b/i.test(d.name))
    ?? sorted[0];
}

/** Boots a target simulator UDID (or the best available iPhone simulator when omitted) and waits for `bootstatus -b`. */
export async function bootSimulator(udid?: string, opts: SimulatorExecOpts & { openApp?: boolean } = {}): Promise<SimulatorBootResult> {
  if (!isDarwin(opts)) return { ok: false, error: UNAVAILABLE_MSG };
  let targetUdid = udid?.trim() || '';
  let picked: SimulatorDevice | undefined;
  if (targetUdid) {
    if (!UDID_RE.test(targetUdid)) return { ok: false, error: `Invalid simulator UDID: ${targetUdid}` };
  } else {
    const listed = await listSimulators(opts);
    if (!listed.available) return { ok: false, error: listed.error ?? UNAVAILABLE_MSG };
    picked = selectBestIphoneSimulator(listed.devices);
    if (!picked) return { ok: false, error: 'No available iOS Simulator devices found.' };
    targetUdid = picked.udid;
  }

  let alreadyBooted = picked?.state === 'Booted';
  if (!alreadyBooted) {
    try { await runSimctl(opts, ['boot', targetUdid], 20_000); }
    catch (err) {
      if (/current state:\s*Booted/i.test(extractExecError(err))) alreadyBooted = true;
      else return { ok: false, udid: targetUdid, error: simErrorMsg(err) };
    }
    if (!alreadyBooted) {
      try { await runSimctl(opts, ['bootstatus', targetUdid, '-b'], 30_000); }
      catch (err) {
        return { ok: false, udid: targetUdid, error: isUnavailableError(err) ? UNAVAILABLE_MSG : `Simulator did not finish booting: ${extractExecError(err).slice(0, 260)}` };
      }
    }
  }

  let openedApp = false;
  if (opts.openApp) {
    try {
      await (opts.exec ?? defaultSimExec)('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', targetUdid], { timeout: 8_000, maxBuffer: 512 * 1024 });
      openedApp = true;
    } catch { /* non-fatal on headless CI or locked screen */ }
  }
  return { ok: true, udid: targetUdid, ...(picked ? { name: picked.name, runtime: picked.runtime } : {}), alreadyBooted, ...(opts.openApp ? { openedApp } : {}) };
}

/** Captures a PNG screenshot from the booted (or specified) iOS Simulator. */
export async function captureSimulatorScreenshot(udid?: string, opts: SimulatorExecOpts & { savePath?: string } = {}): Promise<SimulatorScreenshotResult> {
  if (!isDarwin(opts)) return { ok: false, error: UNAVAILABLE_MSG };
  const target = udid?.trim() || 'booted';
  if (!isValidSimulatorTarget(target)) return { ok: false, error: `Invalid simulator target: ${target}` };
  const keepFile = Boolean(opts.savePath?.trim());
  const filePath = keepFile ? path.resolve(opts.savePath!.trim()) : path.join(os.tmpdir(), `ax-sim-${randomBytes(8).toString('hex')}.png`);
  if (keepFile) await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await runSimctl(opts, ['io', target, 'screenshot', filePath], 15_000);
    const png = await fs.readFile(filePath);
    if (!png.length) return { ok: false, udid: target, error: 'Captured screenshot was empty.' };
    const { width, height } = parsePngDimensions(png);
    return {
      ok: true, mimeType: 'image/png', base64: png.toString('base64'), udid: target,
      ...(keepFile ? { path: filePath } : {}), ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}),
    };
  } catch (err) {
    return { ok: false, udid: target, error: simErrorMsg(err) };
  } finally {
    if (!keepFile) await fs.unlink(filePath).catch(() => undefined);
  }
}

async function runTargetAction(
  udid: string | undefined, opts: SimulatorExecOpts, args: (target: string) => readonly string[], timeoutMs: number,
  onSuccess: (target: string, stdout: string) => SimulatorActionResult,
): Promise<SimulatorActionResult> {
  const target = udid?.trim() || 'booted';
  if (!isValidSimulatorTarget(target)) return { ok: false, error: `Invalid simulator target: ${target}` };
  try {
    const { stdout } = await runSimctl(opts, args(target), timeoutMs, 1024 * 1024);
    return onSuccess(target, stdout);
  } catch (err) {
    return { ok: false, udid: target, error: simErrorMsg(err) };
  }
}

/** Opens a validated `http://`, `https://`, or custom app URL scheme in the simulator. */
export async function openSimulatorUrl(url: string, udid?: string, opts: SimulatorExecOpts = {}): Promise<SimulatorActionResult> {
  if (!isDarwin(opts)) return { ok: false, error: UNAVAILABLE_MSG };
  const checked = validateSimulatorUrl(url);
  if (!checked.ok) return { ok: false, error: checked.error };
  return runTargetAction(udid, opts, (t) => ['openurl', t, checked.url], 10_000, (t) => ({
    ok: true, udid: t, url: checked.url, message: `Opened ${checked.url} in simulator (${t}).`,
  }));
}

/** Launches an installed app by reverse-DNS bundle identifier in the simulator. */
export async function launchSimulatorApp(bundleId: string, udid?: string, opts: SimulatorExecOpts = {}): Promise<SimulatorActionResult> {
  if (!isDarwin(opts)) return { ok: false, error: UNAVAILABLE_MSG };
  const cleanBundle = bundleId.trim();
  if (!isValidBundleId(cleanBundle)) return { ok: false, error: `Invalid bundle identifier: ${bundleId}` };
  return runTargetAction(udid, opts, (t) => ['launch', t, cleanBundle], 12_000, (t, stdout) => ({
    ok: true, udid: t, bundleId: cleanBundle, message: stdout.trim() || `Launched ${cleanBundle} in simulator (${t}).`,
  }));
}
