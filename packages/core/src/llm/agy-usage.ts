/** Antigravity (`agy`) live quota reader via `agy -p /usage --output-format json` plus usage-derived fallback. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Exec } from '../lib/exec.js';
import { AX_AGY_USAGE_WORKDIR_PREFIX } from '../dev-studio/headless.js';
import type { DevRateLimitReading } from '../dev-studio/types.js';
import { resolveAgyBin } from './agy.js';

/** Never pass `--disable-slash-commands`: agy then sends `/usage` as a billed model prompt. */
export const AGY_USAGE_ARGS: readonly string[] = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'];
export const AGY_VERSION_ARGS: readonly string[] = ['--version'];
export const AGY_MIN_USAGE_VERSION = '1.1.11';
export const AGY_USAGE_TIMEOUT_MS = 25_000;
export const AGY_VERSION_TIMEOUT_MS = 5_000;
export const AGY_USAGE_MAX_OUTPUT_CHARS = 512 * 1024;
export const AGY_PROBE_ENV: Readonly<Record<string, string>> = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
export const DEFAULT_AGY_EST_FIVE_HOUR_KRW = 70_000;
export const DEFAULT_AGY_EST_SEVEN_DAY_KRW = 560_000;
export { AX_AGY_USAGE_WORKDIR_PREFIX };

const SIGN_IN_HOLD_MS = 30 * 60_000, VERSION_CACHE_TTL_MS = 60 * 60_000, VERSION_FAIL_TTL_MS = 60_000;
const SESSION_WINDOW_MINUTES = 300, WEEKLY_WINDOW_MINUTES = 10_080;
const GEMINI_BUCKET_ID_RE = /^gemini(?:-|$)/i, GEMINI_GROUP_NAME_RE = /^gemini\b/i;
const URL_USERINFO_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/@?#\s]+@/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_LIKE_RE = /\b(?:ya29\.[\w.-]+|1\/\/[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\w-]{32,})/g;

const SIGNED_OUT_PHRASES = [
  'not logged into antigravity', 'not logged in', 'not signed in', 'not authenticated', 'not-authenticated',
  'unauthenticated', 'run agy login', 'please sign in', 'please log in', 'sign in to antigravity', 'no credentials', 'authentication required',
] as const;

const SAFE_ENV_KEYS = [
  'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'NO_COLOR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
] as const;

export interface AgyUsageBucket {
  id: string; name: string; group: string; windowName?: string;
  utilization: number; usedPercent: number; windowMinutes: number; resetsAt: string | null;
}
export interface AgyUsageWindow { utilization: number; usedPercent: number; resetsAt: string | null }
export interface AgyUsageReading { fiveHour: AgyUsageWindow | null; sevenDay: AgyUsageWindow | null; buckets: AgyUsageBucket[]; description: string | null }
export interface DerivedAgyWindow { utilization: number; usedPercent: number; resetsAt: string | null; estimated: true }
export type AgyQuotaFetchResult =
  | { ok: true; reading: AgyUsageReading; at: string }
  | { ok: false; reason: 'signed_out' | 'unsupported_version' | 'unsupported_command' | 'timeout' | 'error' | 'empty'; detail: string };

const unsupportedRuntimes = new Set<string>();
const loadedLatchPaths = new Map<string, Promise<void>>();
const signInHoldUntil = new Map<string, number>();
const versionCache = new Map<string, { at: number; version: string | null; supported: boolean; failed?: boolean }>();

export function resetAgyQuotaState(): void {
  unsupportedRuntimes.clear(); loadedLatchPaths.clear(); signInHoldUntil.clear(); versionCache.clear();
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readString = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const windowMinutesFor = (win: string | null): number => (win === 'weekly' ? WEEKLY_WINDOW_MINUTES : win === '5h' ? SESSION_WINDOW_MINUTES : 0);

function minimalProbeEnv(userHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: userHome, ...AGY_PROBE_ENV };
  for (const k of SAFE_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

async function loadLatchedRuntimes(latchPath: string | undefined): Promise<void> {
  if (!latchPath) return;
  let pending = loadedLatchPaths.get(latchPath);
  if (!pending) {
    pending = fs.readFile(latchPath, 'utf8').then((raw) => {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) for (const k of parsed) if (typeof k === 'string' && k) unsupportedRuntimes.add(k);
    }).catch(() => undefined);
    loadedLatchPaths.set(latchPath, pending);
  }
  await pending;
}

async function persistLatchedRuntime(latchPath: string | undefined): Promise<void> {
  if (!latchPath) return;
  const tmp = `${latchPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fs.mkdir(path.dirname(latchPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, JSON.stringify([...unsupportedRuntimes]), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, latchPath);
  } catch { await fs.rm(tmp, { force: true }).catch(() => undefined); }
}

export function parseSemver(text: string): string | null {
  const m = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(text);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function hasMinVersion(found: string, min: string): boolean {
  const a = found.split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

function parseResetsAtIso(value: unknown): string | null {
  const text = readString(value), ms = text ? Date.parse(text) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/** Primary (Gemini) buckets for rollups when present; otherwise all buckets. */
export function selectAgySummaryBuckets<T extends Pick<AgyUsageBucket, 'id' | 'group'>>(buckets: readonly T[]): readonly T[] {
  const primary = buckets.filter((b) => GEMINI_BUCKET_ID_RE.test(b.id) || GEMINI_GROUP_NAME_RE.test(b.group));
  return primary.length > 0 ? primary : buckets;
}

function deriveMostConstrained(buckets: readonly AgyUsageBucket[]): AgyUsageWindow | null {
  if (!buckets.length) return null;
  let picked = buckets[0]!;
  for (let i = 1; i < buckets.length; i++) {
    const c = buckets[i]!;
    if (c.utilization > picked.utilization || (c.utilization === picked.utilization && c.resetsAt && (!picked.resetsAt || c.resetsAt < picked.resetsAt))) picked = c;
  }
  return { utilization: picked.utilization, usedPercent: picked.usedPercent, resetsAt: picked.resetsAt };
}

/** Parses one JSON envelope from `agy -p /usage --output-format json`. Null means not a valid usage reply. */
export function parseAgyUsageEnvelope(value: unknown): AgyUsageReading | null {
  if (!isRecord(value) || readString(value.status) !== 'SUCCESS') return null;
  const cmd = value.command;
  if (!isRecord(cmd) || readString(cmd.name) !== 'usage' || !isRecord(cmd.data) || !Array.isArray(cmd.data.groups)) return null;
  const buckets: AgyUsageBucket[] = [];
  for (const group of cmd.data.groups) {
    const groupName = isRecord(group) ? readString(group.name) : null;
    if (!groupName || !isRecord(group)) continue;
    const enabled = (Array.isArray(group.buckets) ? group.buckets : []).filter((b): b is Record<string, unknown> => isRecord(b) && b.disabled !== true);
    for (const raw of enabled) {
      const id = readString(raw.id), frac = raw.remaining_fraction;
      if (!id || typeof frac !== 'number' || !Number.isFinite(frac)) continue;
      const clamped = Math.min(1, Math.max(0, frac)), windowName = readString(raw.name);
      const label = windowName?.replace(/\s+Remaining$/i, '').trim() || null;
      buckets.push({
        id, name: enabled.length <= 1 || !label ? groupName : `${groupName} · ${label}`, group: groupName,
        ...(windowName ? { windowName } : {}),
        utilization: Math.round((1 - clamped) * 10_000) / 10_000,
        usedPercent: Math.min(100, Math.max(0, Math.round((1 - clamped) * 100))),
        windowMinutes: windowMinutesFor(readString(raw.window)),
        resetsAt: parseResetsAtIso(raw.reset_time),
      });
    }
  }
  if (cmd.data.groups.length > 0 && !buckets.length) return null;
  const summary = selectAgySummaryBuckets(buckets);
  return {
    fiveHour: deriveMostConstrained(summary.filter((b) => b.windowMinutes === SESSION_WINDOW_MINUTES)),
    sevenDay: deriveMostConstrained(summary.filter((b) => b.windowMinutes === WEEKLY_WINDOW_MINUTES)),
    buckets,
    description: readString(cmd.data.description),
  };
}

function findInJsonLines<T>(stdout: string, read: (value: unknown) => T | null): T | null {
  const candidates: string[] = [];
  const trimmedAll = stdout.trim(), first = stdout.indexOf('{'), last = stdout.lastIndexOf('}');
  if (trimmedAll.startsWith('{')) candidates.push(trimmedAll);
  if (first >= 0 && last > first && (first > 0 || last < stdout.length - 1)) candidates.push(stdout.slice(first, last + 1));
  for (const line of stdout.split('\n')) { const t = line.trim(); if (t.startsWith('{')) candidates.push(t); }
  for (const raw of candidates) {
    try { const found = read(JSON.parse(raw)); if (found !== null) return found; } catch { /* ignore log noise */ }
  }
  return null;
}

export const parseAgyUsageStdout = (stdout: string): AgyUsageReading | null => findInJsonLines(stdout, parseAgyUsageEnvelope);

export function didRunModelTurn(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if ((typeof value.num_turns === 'number' && value.num_turns > 0) || (Array.isArray(value.denied_actions) && value.denied_actions.length > 0)) return true;
  if (readString(value.conversation_id) !== null && readString(value.status)?.toUpperCase() === 'SUCCESS' && value.num_turns === undefined) {
    return !isSignedOutOutput(readString(value.response) ?? '');
  }
  return false;
}

export const stdoutShowsModelTurn = (stdout: string): boolean => findInJsonLines(stdout, (v) => (didRunModelTurn(v) ? true : null)) !== null;
export const stderrShowsInteractiveSignIn = (stderr: string): boolean => stderr.includes('Authentication required. Please visit the URL');
export const isSignedOutOutput = (output: string): boolean => SIGNED_OUT_PHRASES.some((p) => output.toLowerCase().includes(p));

export const sanitizeAgyError = (text: string): string =>
  text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim()
    .replace(URL_USERINFO_RE, '$1[redacted]@').replace(EMAIL_RE, '[email]').replace(TOKEN_LIKE_RE, '[redacted]').slice(0, 160);

export async function hasAgyCredentials(userHome: string = os.homedir(), exists?: (p: string) => Promise<boolean>): Promise<boolean> {
  const check = exists ?? ((p: string) => fs.access(p).then(() => true, () => false));
  return check(path.join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
}

/** Reads live Antigravity quota via `agy -p /usage --output-format json` with credential gate, version check, and model-turn latch. */
export async function fetchAgyQuota(
  exec: Exec,
  opts: { bin?: string; userHome?: string; exists?: (p: string) => Promise<boolean>; now?: () => number; bypassHold?: boolean; latchPath?: string } = {},
): Promise<AgyQuotaFetchResult> {
  const fail = (reason: Extract<AgyQuotaFetchResult, { ok: false }>['reason'], detail: string): AgyQuotaFetchResult => ({ ok: false, reason, detail });
  const userHome = opts.userHome ?? os.homedir(), probeEnv = minimalProbeEnv(userHome), now = opts.now ?? Date.now;
  const bin = opts.bin ?? resolveAgyBin({ env: { ...probeEnv, ...(process.env.AGY_BIN ? { AGY_BIN: process.env.AGY_BIN } : {}) } });
  const key = `${bin}|${userHome}`;
  const runProbe = (args: readonly string[], timeoutMs: number, maxOutputChars: number, cwd?: string) =>
    exec(bin, [...args], { ...(cwd ? { cwd } : {}), timeoutMs, env: probeEnv, replaceEnv: true, processGroup: true, maxOutputChars });

  await loadLatchedRuntimes(opts.latchPath);
  const holdUntil = signInHoldUntil.get(key);
  if (!opts.bypassHold && holdUntil !== undefined && now() < holdUntil) return fail('signed_out', 'agy sign-in hold active');
  if (!(await hasAgyCredentials(userHome, opts.exists))) return fail('signed_out', 'agy credentials absent');

  let vHit = versionCache.get(bin);
  if (!vHit || (vHit.failed && opts.bypassHold) || now() - vHit.at >= (vHit.failed ? VERSION_FAIL_TTL_MS : VERSION_CACHE_TTL_MS)) {
    const vr = await runProbe(AGY_VERSION_ARGS, AGY_VERSION_TIMEOUT_MS, 16 * 1024).catch(() => ({ code: -1, stdout: '', stderr: 'spawn failed', timedOut: false }));
    if (vr.timedOut) return fail('timeout', 'agy --version timed out');
    const ver = vr.code === 0 ? parseSemver(vr.stdout.trim() ? vr.stdout : vr.stderr) : null;
    vHit = { at: now(), version: ver, supported: ver !== null && hasMinVersion(ver, AGY_MIN_USAGE_VERSION), ...(vr.code !== 0 ? { failed: true } : {}) };
    versionCache.set(bin, vHit);
  }
  if (!vHit.supported) return fail('unsupported_version', vHit.version ? `agy ${vHit.version} < ${AGY_MIN_USAGE_VERSION}` : 'agy version unreadable');
  const latchKey = `${key}|${vHit.version ?? 'unknown'}`;
  if (unsupportedRuntimes.has(latchKey) || unsupportedRuntimes.has(key)) return fail('unsupported_command', 'agy /usage unsupported on this CLI build');

  let probeCwd: string;
  try { probeCwd = await fs.mkdtemp(path.join(os.tmpdir(), AX_AGY_USAGE_WORKDIR_PREFIX)); } catch { return fail('error', 'probe scratch dir unavailable'); }
  let res: { code: number; stdout: string; stderr: string; timedOut: boolean };
  try {
    res = await runProbe(AGY_USAGE_ARGS, AGY_USAGE_TIMEOUT_MS, AGY_USAGE_MAX_OUTPUT_CHARS, probeCwd).catch((e: unknown) => ({
      code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false,
    }));
  } finally { await fs.rm(probeCwd, { recursive: true, force: true }).catch(() => undefined); }

  const reading = parseAgyUsageStdout(res.stdout);
  if (!reading && stdoutShowsModelTurn(res.stdout)) {
    unsupportedRuntimes.add(latchKey);
    await persistLatchedRuntime(opts.latchPath);
    console.warn(`[agy-usage] latching off /usage for ${vHit.version ?? 'unknown'}: ${sanitizeAgyError(res.stderr || res.stdout || 'model turn')}`);
    return fail('unsupported_command', 'agy /usage executed a model turn; latched off');
  }
  if (!reading && (stderrShowsInteractiveSignIn(res.stderr) || isSignedOutOutput(`${res.stdout}\n${res.stderr}`))) {
    signInHoldUntil.set(key, now() + SIGN_IN_HOLD_MS);
    return fail('signed_out', 'agy authentication required');
  }
  if (res.timedOut) return fail('timeout', 'agy /usage timed out');
  if (!reading) return fail('error', sanitizeAgyError(res.stderr || res.stdout || `exit ${res.code}`) || 'agy /usage returned no valid envelope');
  if (!reading.buckets.length) return fail('empty', 'agy /usage returned no quota buckets');
  signInHoldUntil.delete(key);
  return { ok: true, reading, at: new Date(now()).toISOString() };
}

/** Converts an `AgyUsageReading` into a `DevRateLimitReading` for devnode/SSE transport. */
export function devRateLimitFromAgyReading(reading: AgyUsageReading, at: string, account = 'agy-cli'): DevRateLimitReading {
  const toUnix = (iso: string | null) => { const ms = iso ? Date.parse(iso) : NaN; return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined; };
  const toWin = (w: AgyUsageWindow | null) => {
    if (!w) return undefined;
    const resetsAt = toUnix(w.resetsAt);
    return { utilization: w.utilization, ...(resetsAt !== undefined ? { resetsAt } : {}), estimated: false as const };
  };
  const maxU = Math.max(reading.fiveHour?.utilization ?? 0, reading.sevenDay?.utilization ?? 0);
  const status = maxU >= 1 ? 'rejected' : maxU >= 0.85 ? 'allowed_warning' : 'allowed';
  const rejectedResets = status === 'rejected'
    ? [reading.fiveHour, reading.sevenDay].filter((w): w is AgyUsageWindow => Boolean(w && w.utilization >= 1)).map((w) => toUnix(w.resetsAt)).filter((u): u is number => u !== undefined)
    : [];
  const fiveHour = toWin(reading.fiveHour), sevenDay = toWin(reading.sevenDay);
  return {
    vendor: 'agy', account, status, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}),
    raw: {
      source: 'agy-cli-usage', estimated: false,
      ...(rejectedResets.length ? { resetsAt: Math.max(...rejectedResets) } : {}),
      buckets: reading.buckets, ...(reading.description ? { description: reading.description } : {}),
    },
    at,
  };
}

/** Derives honest fallback 5h/7d utilization windows from counted API-equivalent KRW, clamped to <= 0.99. */
export function deriveEstimatedAgyWindows(opts: {
  fiveHourEstKrw: number; sevenDayEstKrw: number; earliestFiveHourAt?: string | null; earliestSevenDayAt?: string | null;
  now: Date; fiveHourBudgetKrw?: number; sevenDayBudgetKrw?: number;
}): { fiveHour: DerivedAgyWindow | null; sevenDay: DerivedAgyWindow | null } {
  const envInt = (name: string, fb: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : fb; };
  const b5 = Math.max(1, opts.fiveHourBudgetKrw ?? envInt('AX_AGY_EST_FIVE_HOUR_KRW', DEFAULT_AGY_EST_FIVE_HOUR_KRW));
  const b7 = Math.max(1, opts.sevenDayBudgetKrw ?? envInt('AX_AGY_EST_SEVEN_DAY_KRW', DEFAULT_AGY_EST_SEVEN_DAY_KRW));
  const calc = (spent: number, budget: number, earliestIso: string | null | undefined, spanMs: number): DerivedAgyWindow | null => {
    if (!(spent > 0)) return null;
    const util = Math.min(0.99, Math.max(0.01, Math.round((spent / budget) * 10_000) / 10_000));
    const ms = earliestIso ? Date.parse(earliestIso) : NaN;
    return {
      utilization: util, usedPercent: Math.min(99, Math.max(1, Math.round(util * 100))),
      resetsAt: Number.isFinite(ms) && ms + spanMs > opts.now.getTime() ? new Date(ms + spanMs).toISOString() : null,
      estimated: true,
    };
  };
  return { fiveHour: calc(opts.fiveHourEstKrw, b5, opts.earliestFiveHourAt, 5 * 3_600_000), sevenDay: calc(opts.sevenDayEstKrw, b7, opts.earliestSevenDayAt, 7 * 86_400_000) };
}
