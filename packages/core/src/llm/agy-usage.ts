/**
 * Antigravity (`agy`) live quota reader via `agy -p /usage --output-format json` plus an honest
 * usage-derived fallback when the CLI quota command is unavailable.
 *
 * Adapted from Orca's Antigravity rate-limit fetcher (stablyai/orca, MIT):
 * - src/main/rate-limits/providers/antigravity/antigravity-usage-command.ts
 * - src/main/rate-limits/providers/antigravity/antigravity-usage-response.ts
 * - src/main/rate-limits/providers/antigravity/antigravity-usage-fetcher.ts
 * - src/main/rate-limits/providers/antigravity/antigravity-usage-credential-gate.ts
 * - src/main/rate-limits/providers/antigravity/antigravity-usage-error.ts
 * - src/shared/agent-usage/rate-limits/antigravity-usage-buckets.ts
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Exec } from '../lib/exec.js';
import { AX_AGY_USAGE_WORKDIR_PREFIX } from '../dev-studio/headless.js';
import type { DevRateLimitReading } from '../dev-studio/types.js';
import { resolveAgyBin } from './agy.js';

/** Never pass `--disable-slash-commands`: agy then sends `/usage` as a billed model prompt. */
export const AGY_USAGE_ARGS: readonly string[] = [
  '-p',
  '/usage',
  '--output-format',
  'json',
  '--print-timeout',
  '20s',
];

export const AGY_VERSION_ARGS: readonly string[] = ['--version'];
export const AGY_MIN_USAGE_VERSION = '1.1.11';
export const AGY_USAGE_TIMEOUT_MS = 25_000;
export const AGY_VERSION_TIMEOUT_MS = 5_000;
export const AGY_USAGE_MAX_OUTPUT_CHARS = 512 * 1024;
/** Re-exported from `src/dev-studio/headless.ts` (single source of truth shared with the transcript scanner). */
export { AX_AGY_USAGE_WORKDIR_PREFIX };

/** Disable background self-update during quota probes (agy 1.4.2 requires `true`, not `1`). */
export const AGY_PROBE_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
};

const SIGN_IN_HOLD_MS = 30 * 60_000;
const VERSION_CACHE_TTL_MS = 60 * 60_000;
const VERSION_FAIL_TTL_MS = 60_000;
const SESSION_WINDOW_MINUTES = 300;
const WEEKLY_WINDOW_MINUTES = 10_080;

const GEMINI_BUCKET_ID_RE = /^gemini(?:-|$)/i;
const GEMINI_GROUP_NAME_RE = /^gemini\b/i;

const SIGNED_OUT_PHRASES = [
  'not logged into antigravity',
  'not logged in',
  'not signed in',
  'not authenticated',
  'not-authenticated',
  'unauthenticated',
  'run agy login',
  'please sign in',
  'please log in',
  'sign in to antigravity',
  'no credentials',
  'authentication required',
] as const;

const URL_USERINFO_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/@?#\s]+@/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_LIKE_RE = /\b(?:ya29\.[\w.-]+|1\/\/[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\w-]{32,})/g;

export interface AgyUsageBucket {
  id: string;
  name: string;
  group: string;
  windowName?: string;
  /** Utilization fraction 0..1. */
  utilization: number;
  usedPercent: number;
  windowMinutes: number;
  resetsAt: string | null;
}

export interface AgyUsageWindow {
  /** Utilization fraction 0..1. */
  utilization: number;
  usedPercent: number;
  /** ISO-8601 reset timestamp, or null when unscheduled. */
  resetsAt: string | null;
}

export interface AgyUsageReading {
  fiveHour: AgyUsageWindow | null;
  sevenDay: AgyUsageWindow | null;
  buckets: AgyUsageBucket[];
  description: string | null;
}

export type AgyQuotaFetchResult =
  | { ok: true; reading: AgyUsageReading; at: string }
  | {
    ok: false;
    reason: 'signed_out' | 'unsupported_version' | 'unsupported_command' | 'timeout' | 'error' | 'empty';
    detail: string;
  };

/** Latched per runtime key when `/usage` executed a billed model turn so we never spend quota again. */
const unsupportedRuntimes = new Set<string>();
const loadedLatchPaths = new Map<string, Promise<void>>();
/** Cooldown per runtime key after a signed-out/interactive sign-in error to avoid browser/auth spam. */
const signInHoldUntil = new Map<string, number>();
/** Cached `agy --version` result per binary path. */
const versionCache = new Map<string, { at: number; version: string | null; supported: boolean; failed?: boolean }>();

/** Test hook: resets module-level caches and latches. */
export function resetAgyQuotaState(): void {
  unsupportedRuntimes.clear();
  loadedLatchPaths.clear();
  signInHoldUntil.clear();
  versionCache.clear();
}

const SAFE_ENV_KEYS = [
  'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'NO_COLOR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
] as const;

function minimalProbeEnv(userHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: userHome, ...AGY_PROBE_ENV };
  for (const k of SAFE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

async function loadLatchedRuntimes(latchPath: string | undefined): Promise<void> {
  if (!latchPath) return;
  let pending = loadedLatchPaths.get(latchPath);
  if (!pending) {
    pending = (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(latchPath, 'utf8'));
        if (Array.isArray(raw)) {
          for (const k of raw) if (typeof k === 'string' && k.length > 0) unsupportedRuntimes.add(k);
        }
      } catch { /* missing or unreadable latch file is harmless */ }
    })();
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
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function parseSemver(text: string): string | null {
  const m = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(text);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function hasMinVersion(found: string, min: string): boolean {
  const a = found.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

function windowMinutesFor(win: string | null): number {
  if (win === 'weekly') return WEEKLY_WINDOW_MINUTES;
  if (win === '5h') return SESSION_WINDOW_MINUTES;
  return 0;
}

function parseResetsAtIso(value: unknown): string | null {
  const text = readString(value);
  if (!text) return null;
  const ms = Date.parse(text);
  // agy sends a zero-value timestamp (1970-01-01) for windows with no scheduled reset.
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function stripDirectionSuffix(name: string | null): string | null {
  if (!name) return null;
  const cleaned = name.replace(/\s+Remaining$/i, '').trim();
  return cleaned || null;
}

function formatBucketName(groupName: string, bucketName: string | null, siblings: number): string {
  const label = stripDirectionSuffix(bucketName);
  if (siblings <= 1 || !label) return groupName;
  return `${groupName} · ${label}`;
}

function isPrimaryBucket(bucket: Pick<AgyUsageBucket, 'id' | 'group'>): boolean {
  return GEMINI_BUCKET_ID_RE.test(bucket.id) || GEMINI_GROUP_NAME_RE.test(bucket.group);
}

/** Primary (Gemini) buckets for rollups when present; otherwise all buckets (e.g. single-pool accounts). */
export function selectAgySummaryBuckets<T extends Pick<AgyUsageBucket, 'id' | 'group'>>(buckets: readonly T[]): readonly T[] {
  const primary = buckets.filter(isPrimaryBucket);
  return primary.length > 0 ? primary : buckets;
}

function deriveMostConstrained(buckets: readonly AgyUsageBucket[]): AgyUsageWindow | null {
  if (!buckets.length) return null;
  let picked = buckets[0]!;
  for (let i = 1; i < buckets.length; i++) {
    const cand = buckets[i]!;
    if (cand.utilization > picked.utilization) {
      picked = cand;
    } else if (cand.utilization === picked.utilization && cand.resetsAt && (!picked.resetsAt || cand.resetsAt < picked.resetsAt)) {
      picked = cand;
    }
  }
  return {
    utilization: picked.utilization,
    usedPercent: picked.usedPercent,
    resetsAt: picked.resetsAt,
  };
}

/** Parses one JSON envelope from `agy -p /usage --output-format json`. Null means not a valid usage reply. */
export function parseAgyUsageEnvelope(value: unknown): AgyUsageReading | null {
  if (!isRecord(value)) return null;
  if (readString(value.status) !== 'SUCCESS') return null;
  const command = value.command;
  if (!isRecord(command) || readString(command.name) !== 'usage') return null;
  const data = command.data;
  if (!isRecord(data) || !Array.isArray(data.groups)) return null;

  const buckets: AgyUsageBucket[] = [];
  for (const group of data.groups) {
    if (!isRecord(group)) continue;
    const groupName = readString(group.name);
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    if (!groupName) continue;
    const enabled = rawBuckets.filter((b): b is Record<string, unknown> => isRecord(b) && b.disabled !== true);
    for (const raw of enabled) {
      const id = readString(raw.id);
      const frac = raw.remaining_fraction;
      if (!id || typeof frac !== 'number' || !Number.isFinite(frac)) continue;
      const clampedFrac = Math.min(1, Math.max(0, frac));
      const utilization = Math.round((1 - clampedFrac) * 10_000) / 10_000;
      const usedPercent = Math.min(100, Math.max(0, Math.round((1 - clampedFrac) * 100)));
      const windowName = readString(raw.name);
      buckets.push({
        id,
        name: formatBucketName(groupName, windowName, enabled.length),
        group: groupName,
        ...(windowName ? { windowName } : {}),
        utilization,
        usedPercent,
        windowMinutes: windowMinutesFor(readString(raw.window)),
        resetsAt: parseResetsAtIso(raw.reset_time),
      });
    }
  }
  if (data.groups.length > 0 && buckets.length === 0) return null;

  const summary = selectAgySummaryBuckets(buckets);
  return {
    fiveHour: deriveMostConstrained(summary.filter((b) => b.windowMinutes === SESSION_WINDOW_MINUTES)),
    sevenDay: deriveMostConstrained(summary.filter((b) => b.windowMinutes === WEEKLY_WINDOW_MINUTES)),
    buckets,
    description: readString(data.description),
  };
}

function findInJsonLines<T>(stdout: string, read: (value: unknown) => T | null): T | null {
  // Handle single pretty-printed / multi-line JSON envelopes before falling back to line-by-line JSONL.
  const trimmedAll = stdout.trim();
  if (trimmedAll.startsWith('{')) {
    try {
      const found = read(JSON.parse(trimmedAll));
      if (found !== null) return found;
    } catch { /* may contain multiple JSONL lines or prefix/suffix noise */ }
  }
  const firstBrace = stdout.indexOf('{');
  const lastBrace = stdout.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace && (firstBrace > 0 || lastBrace < stdout.length - 1)) {
    try {
      const found = read(JSON.parse(stdout.slice(firstBrace, lastBrace + 1)));
      if (found !== null) return found;
    } catch { /* fall through to JSONL line scan */ }
  }
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const found = read(JSON.parse(trimmed));
      if (found !== null) return found;
    } catch { /* ignore log noise */ }
  }
  return null;
}

export function parseAgyUsageStdout(stdout: string): AgyUsageReading | null {
  return findInJsonLines(stdout, parseAgyUsageEnvelope);
}

/** True when an envelope proves `/usage` was routed as a billed model turn rather than a slash command. */
export function didRunModelTurn(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.num_turns === 'number' && value.num_turns > 0) return true;
  if (Array.isArray(value.denied_actions) && value.denied_actions.length > 0) return true;
  // When num_turns is omitted (legacy envelope) and status is SUCCESS with a conversation_id, treat as a model turn
  // unless the response itself is just a signed-out error message.
  const status = readString(value.status)?.toUpperCase();
  if (readString(value.conversation_id) !== null && status === 'SUCCESS' && value.num_turns === undefined) {
    const resp = readString(value.response) ?? '';
    return !isSignedOutOutput(resp);
  }
  return false;
}

export function stdoutShowsModelTurn(stdout: string): boolean {
  return findInJsonLines(stdout, (v) => (didRunModelTurn(v) ? true : null)) !== null;
}

export function stderrShowsInteractiveSignIn(stderr: string): boolean {
  return stderr.includes('Authentication required. Please visit the URL');
}

export function isSignedOutOutput(output: string): boolean {
  const low = output.toLowerCase();
  return SIGNED_OUT_PHRASES.some((p) => low.includes(p));
}

/** Strips potential tokens, emails, and URL userinfo from CLI diagnostics before logging. */
export function sanitizeAgyError(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(URL_USERINFO_RE, '$1[redacted]@')
    .replace(EMAIL_RE, '[email]')
    .replace(TOKEN_LIKE_RE, '[redacted]')
    .slice(0, 160);
}

/**
 * Checks whether the agy CLI OAuth credential file exists on disk without ever reading its contents.
 * Prevents spawning `agy -p /usage` on signed-out hosts where it would fail or prompt OAuth.
 */
export async function hasAgyCredentials(
  userHome: string = os.homedir(),
  exists?: (p: string) => Promise<boolean>,
): Promise<boolean> {
  const check = exists ?? (async (p: string) => fs.access(p).then(() => true, () => false));
  const cliToken = path.join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  return check(cliToken);
}

/**
 * Reads live Antigravity quota via `agy -p /usage --output-format json`.
 * Safe for background polling: checks credential presence first, verifies CLI version >= 1.1.11,
 * latches unsupported CLIs that spend a turn, and never prints or reads credentials.
 */
export async function fetchAgyQuota(
  exec: Exec,
  opts: {
    bin?: string;
    userHome?: string;
    exists?: (p: string) => Promise<boolean>;
    now?: () => number;
    bypassHold?: boolean;
    latchPath?: string;
  } = {},
): Promise<AgyQuotaFetchResult> {
  const userHome = opts.userHome ?? os.homedir();
  const probeEnv = minimalProbeEnv(userHome);
  // Honor explicit AGY_BIN override while keeping the child process env strictly minimal via replaceEnv: true.
  const bin = opts.bin ?? resolveAgyBin({
    env: { ...probeEnv, ...(process.env.AGY_BIN ? { AGY_BIN: process.env.AGY_BIN } : {}) },
  });
  const now = opts.now ?? Date.now;
  const key = `${bin}|${userHome}`;

  await loadLatchedRuntimes(opts.latchPath);
  const holdUntil = signInHoldUntil.get(key);
  if (!opts.bypassHold && holdUntil !== undefined && now() < holdUntil) {
    return { ok: false, reason: 'signed_out', detail: 'agy sign-in hold active' };
  }
  if (!(await hasAgyCredentials(userHome, opts.exists))) {
    return { ok: false, reason: 'signed_out', detail: 'agy credentials absent' };
  }

  // Version check (cached 1h on clean result, 60s on transient spawn/exit failure) so pre-1.1.11 builds never run `/usage`.
  let vHit = versionCache.get(bin);
  const vTtl = vHit?.failed ? VERSION_FAIL_TTL_MS : VERSION_CACHE_TTL_MS;
  if (!vHit || (vHit.failed && opts.bypassHold) || now() - vHit.at >= vTtl) {
    const vr = await exec(bin, [...AGY_VERSION_ARGS], {
      timeoutMs: AGY_VERSION_TIMEOUT_MS,
      env: probeEnv,
      replaceEnv: true,
      processGroup: true,
      maxOutputChars: 16 * 1024,
    }).catch(() => ({ code: -1, stdout: '', stderr: 'spawn failed', timedOut: false }));
    if (vr.timedOut) {
      return { ok: false, reason: 'timeout', detail: 'agy --version timed out' };
    }
    const ver = vr.code === 0 ? parseSemver(vr.stdout.trim() ? vr.stdout : vr.stderr) : null;
    vHit = {
      at: now(),
      version: ver,
      supported: ver !== null && hasMinVersion(ver, AGY_MIN_USAGE_VERSION),
      ...(vr.code !== 0 ? { failed: true } : {}),
    };
    versionCache.set(bin, vHit);
  }
  if (!vHit.supported) {
    return {
      ok: false,
      reason: 'unsupported_version',
      detail: vHit.version ? `agy ${vHit.version} < ${AGY_MIN_USAGE_VERSION}` : 'agy version unreadable',
    };
  }
  // Include CLI version in the latch key so upgrading agy automatically re-enables live quota probes.
  const latchKey = `${key}|${vHit.version ?? 'unknown'}`;
  if (unsupportedRuntimes.has(latchKey) || unsupportedRuntimes.has(key)) {
    return { ok: false, reason: 'unsupported_command', detail: 'agy /usage unsupported on this CLI build' };
  }

  // Run probe inside an isolated scratch dir + process group so an unsupported build never sees a real repo or leaks grandchildren.
  let probeCwd: string;
  try {
    probeCwd = await fs.mkdtemp(path.join(os.tmpdir(), AX_AGY_USAGE_WORKDIR_PREFIX));
  } catch {
    return { ok: false, reason: 'error', detail: 'probe scratch dir unavailable' };
  }
  let res: { code: number; stdout: string; stderr: string; timedOut: boolean };
  try {
    res = await exec(bin, [...AGY_USAGE_ARGS], {
      cwd: probeCwd,
      timeoutMs: AGY_USAGE_TIMEOUT_MS,
      env: probeEnv,
      replaceEnv: true,
      processGroup: true,
      maxOutputChars: AGY_USAGE_MAX_OUTPUT_CHARS,
    }).catch((e: unknown) => ({
      code: -1,
      stdout: '',
      stderr: e instanceof Error ? e.message : String(e),
      timedOut: false,
    }));
  } finally {
    await fs.rm(probeCwd, { recursive: true, force: true }).catch(() => undefined);
  }

  const reading = parseAgyUsageStdout(res.stdout);
  // Check model-turn latch BEFORE generic signed-out phrase scan so a billed LLM reply mentioning "not signed in"
  // still latches off permanently (didRunModelTurn already excludes 0-turn auth error envelopes).
  if (!reading && stdoutShowsModelTurn(res.stdout)) {
    unsupportedRuntimes.add(latchKey);
    await persistLatchedRuntime(opts.latchPath);
    console.warn(`[agy-usage] latching off /usage for ${vHit.version ?? 'unknown'}: ${sanitizeAgyError(res.stderr || res.stdout || 'model turn')}`);
    return { ok: false, reason: 'unsupported_command', detail: 'agy /usage executed a model turn; latched off' };
  }
  if (!reading && (stderrShowsInteractiveSignIn(res.stderr) || isSignedOutOutput(`${res.stdout}\n${res.stderr}`))) {
    signInHoldUntil.set(key, now() + SIGN_IN_HOLD_MS);
    return { ok: false, reason: 'signed_out', detail: 'agy authentication required' };
  }
  if (res.timedOut) {
    return { ok: false, reason: 'timeout', detail: 'agy /usage timed out' };
  }
  if (!reading) {
    const errDetail = sanitizeAgyError(res.stderr || res.stdout || `exit ${res.code}`);
    return { ok: false, reason: 'error', detail: errDetail || 'agy /usage returned no valid envelope' };
  }
  if (reading.buckets.length === 0) {
    return { ok: false, reason: 'empty', detail: 'agy /usage returned no quota buckets' };
  }

  signInHoldUntil.delete(key);
  return { ok: true, reading, at: new Date(now()).toISOString() };
}

function readingStatus(reading: AgyUsageReading): string {
  const maxU = Math.max(reading.fiveHour?.utilization ?? 0, reading.sevenDay?.utilization ?? 0);
  if (maxU >= 1) return 'rejected';
  if (maxU >= 0.85) return 'allowed_warning';
  return 'allowed';
}

/** Converts an `AgyUsageReading` into a `DevRateLimitReading` for devnode/SSE transport. */
export function devRateLimitFromAgyReading(
  reading: AgyUsageReading,
  at: string,
  account = 'agy-cli',
): DevRateLimitReading {
  const toUnix = (iso: string | null): number | undefined => {
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
  };
  const status = readingStatus(reading);
  // Record the blocking window's reset time in raw.resetsAt so expired 5h blocks don't stay stuck behind a 7d reset.
  const rejectedResets: number[] = [];
  if (status === 'rejected') {
    if (reading.fiveHour && reading.fiveHour.utilization >= 1) {
      const u = toUnix(reading.fiveHour.resetsAt);
      if (u !== undefined) rejectedResets.push(u);
    }
    if (reading.sevenDay && reading.sevenDay.utilization >= 1) {
      const u = toUnix(reading.sevenDay.resetsAt);
      if (u !== undefined) rejectedResets.push(u);
    }
  }
  const blockingReset = rejectedResets.length > 0 ? Math.max(...rejectedResets) : undefined;
  return {
    vendor: 'agy',
    account,
    status,
    ...(reading.fiveHour ? {
      fiveHour: {
        utilization: reading.fiveHour.utilization,
        ...(toUnix(reading.fiveHour.resetsAt) !== undefined ? { resetsAt: toUnix(reading.fiveHour.resetsAt) } : {}),
        estimated: false,
      },
    } : {}),
    ...(reading.sevenDay ? {
      sevenDay: {
        utilization: reading.sevenDay.utilization,
        ...(toUnix(reading.sevenDay.resetsAt) !== undefined ? { resetsAt: toUnix(reading.sevenDay.resetsAt) } : {}),
        estimated: false,
      },
    } : {}),
    raw: {
      source: 'agy-cli-usage',
      estimated: false,
      ...(blockingReset !== undefined ? { resetsAt: blockingReset } : {}),
      buckets: reading.buckets,
      ...(reading.description ? { description: reading.description } : {}),
    },
    at,
  };
}

/** Default reference API-equivalent KRW budgets for honest fallback estimates (overridable via AX_AGY_EST_*_KRW). */
export const DEFAULT_AGY_EST_FIVE_HOUR_KRW = 70_000;
export const DEFAULT_AGY_EST_SEVEN_DAY_KRW = 560_000;

function envPositiveInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface DerivedAgyWindow {
  utilization: number;
  usedPercent: number;
  resetsAt: string | null;
  estimated: true;
}

/**
 * Derives honest fallback 5h/7d utilization windows from counted API-equivalent KRW (`estKrw`, which weights
 * uncached input, cache read, and output proportionally to token cost) when no live `agy /usage` reading exists.
 * Clamped to <= 0.99 so an estimate never falsely triggers a hard 100% block.
 */
export function deriveEstimatedAgyWindows(opts: {
  fiveHourEstKrw: number;
  sevenDayEstKrw: number;
  earliestFiveHourAt?: string | null;
  earliestSevenDayAt?: string | null;
  now: Date;
  fiveHourBudgetKrw?: number;
  sevenDayBudgetKrw?: number;
}): { fiveHour: DerivedAgyWindow | null; sevenDay: DerivedAgyWindow | null } {
  const b5 = Math.max(1, opts.fiveHourBudgetKrw ?? envPositiveInt('AX_AGY_EST_FIVE_HOUR_KRW', DEFAULT_AGY_EST_FIVE_HOUR_KRW));
  const b7 = Math.max(1, opts.sevenDayBudgetKrw ?? envPositiveInt('AX_AGY_EST_SEVEN_DAY_KRW', DEFAULT_AGY_EST_SEVEN_DAY_KRW));
  const calc = (spent: number, budget: number, earliestIso: string | null | undefined, spanMs: number): DerivedAgyWindow | null => {
    if (!(spent > 0)) return null;
    const util = Math.min(0.99, Math.max(0.01, Math.round((spent / budget) * 10_000) / 10_000));
    let resetsAt: string | null = null;
    if (earliestIso) {
      const ms = Date.parse(earliestIso);
      if (Number.isFinite(ms) && ms + spanMs > opts.now.getTime()) {
        resetsAt = new Date(ms + spanMs).toISOString();
      }
    }
    return {
      utilization: util,
      usedPercent: Math.min(99, Math.max(1, Math.round(util * 100))),
      resetsAt,
      estimated: true,
    };
  };
  return {
    fiveHour: calc(opts.fiveHourEstKrw, b5, opts.earliestFiveHourAt, 5 * 3_600_000),
    sevenDay: calc(opts.sevenDayEstKrw, b7, opts.earliestSevenDayAt, 7 * 86_400_000),
  };
}
