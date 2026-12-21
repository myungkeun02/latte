/**
 * Standalone Zero-Postgres HTTP + SSE + WebSocket App Server for `@ax-devstudio/daemon`.
 *
 * Protocol-compatible with Apple `StudioCore` / `ax-v2` clients and `@ax-devstudio/relay-push`:
 * - `GET  /m/health`
 * - `POST /m/p/<nonce>/app`
 * - `GET  /m/v1/app/status`, `/capabilities`, `/me`, `/views/devices`
 * - `POST /m/v1/app/rotate`, `/unpair`
 * - `GET  /m/v1/app/views/<devstudio|devorg|devprs|devissues|usage|models|devices>`
 * - `POST /m/v1/app/views/<name>/<action>`
 * - `GET  /m/v1/app/dev/stream` (SSE with `Last-Event-ID`, `: open\n\n`, 20s `: keepalive\n\n`, 32 global / 8 per-device)
 * - `POST /m/v1/app/dev/attach`, `GET /m/v1/app/dev/attach/<id>` / `<host>/<id>`
 * - `GET  /m/v1/app/dev/preview`, `GET /m/v1/app/dev/preview/sim/<host>/<udid>.jpg`, `POST .../open`
 * - `ANY  /m/v1/app/dev/web/<host>/<port>/*` with `ax_web` HttpOnly SameSite=Lax cookie (`Secure` when `X-Forwarded-Proto: https`)
 * - `POST /m/v1/app/push/register`, `POST /m/v1/app/push/test`
 * - `POST /m/v1/app/dev/activity`, `POST /m/v1/app/dev/activity/end`
 * - `WS   /m/v1/app/dev/pty?cwd=...&session=...`
 * - Extensible `latteRouter` hook for `@ax-devstudio/latte` (`/m/v1/app/latte/*`, `/messages`, `/cards/*`, `/stream`, `/views/latte`)
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  bootSimulator,
  captureSimulatorScreenshot,
  detectAgyImageBin,
  detectBrowserEngines,
  HOST_ID_RE,
  isAllowedRepoPath,
  isOpenCodeStatsReading,
  isValidSimulatorTarget,
  listSimulators,
  MAX_ATTACH_BYTES,
  openSimulatorUrl,
  runBrowserQa,
  UDID_RE,
  validateBrowserQaUrl,
  validateSimulatorUrl,
  validProxyPort,
  type BrowserQaInput,
  type BrowserQaResult,
  type BrowserQaStatus,
  type DevHub,
  type SeqEvent,
  type SimulatorActionResult,
  type SimulatorBootResult,
  type SimulatorListResult,
  type SimulatorScreenshotResult,
} from '@ax-devstudio/core';
import {
  createDevicesView,
  createDevIssuesView,
  createDevOrgView,
  createDevPrsView,
  createDevStudioView,
  createFilesView,
  createModelsView,
  createUsageView,
  guessContentType,
  type DaemonCaller,
  type DaemonView,
  type OpenedFileHandle,
} from './dev-views.js';
import {
  checkCliUpdates,
  MANAGED_CLI_IDS,
  updateAllCliTools,
  updateCliTool,
  type ManagedCliId,
} from './cli-updater.js';
import { runDoctor } from './doctor.js';
import { FILE_VIEWER_MAX_BYTES, isBlockedSecretPath, safeReadRepoFile } from './latte-bridge.js';
import { PtyWebSocketBridge } from './pty-ws.js';
import type { LiveActivityMonitor, RelayPushClient } from './push-delegate.js';
import {
  DaemonHttpError,
  DaemonSettingsStore,
  isConnectionMode,
  isDeviceLocked,
  validatePairingBaseUrl,
  type AppDeviceStore,
  type ConnectionMode,
  type DaemonSettings,
  type DevOrgStore,
  type LocalTelemetryStore,
} from './storage.js';
import { detectTailscaleStatus, type TailscaleStatus } from './tailscale.js';

export const DAEMON_PROTOCOL_VERSION = 2;
export const DEFAULT_DAEMON_PORT = 47620;

const APP_PREFIX = '/m/v1/app/';
const PAIR_PATH = /^\/m\/p\/([A-Za-z0-9_-]{1,128})\/app$/;
const MAX_JSON_BODY = 1024 * 1024;
const MAX_PROXY_REQ = 12 * 1024 * 1024;
const MAX_DEV_STREAMS = 32;
const MAX_DEV_STREAMS_PER_DEVICE = 8;
const SSE_KEEPALIVE_MS = 20_000;
const HTTP_REQUEST_TIMEOUT_MS = 30_000;
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_MAX_FAILURES = 20;
const PAIR_RATE_WINDOW_MS = 60_000;
const PAIR_RATE_MAX_ATTEMPTS = 20;
const WEB_COOKIE = 'ax_web';
const WEB_COOKIE_TTL_MS = 3600_000;

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly maxHits: number,
  ) {}

  isLimited(key: string, now = Date.now()): boolean {
    const arr = this.prune(key, now);
    return arr.length >= this.maxHits;
  }

  record(key: string, now = Date.now()): { limited: boolean; remaining: number } {
    const arr = this.prune(key, now);
    arr.push(now);
    this.buckets.set(key, arr);
    if (this.buckets.size > 2000) {
      const oldest = this.buckets.keys().next().value;
      if (oldest) this.buckets.delete(oldest);
    }
    return { limited: arr.length > this.maxHits, remaining: Math.max(0, this.maxHits - arr.length) };
  }

  private prune(key: string, now: number): number[] {
    const arr = this.buckets.get(key);
    if (!arr) return [];
    const cutoff = now - this.windowMs;
    let firstValid = 0;
    while (firstValid < arr.length && arr[firstValid]! <= cutoff) firstValid++;
    const next = firstValid > 0 ? arr.slice(firstValid) : arr;
    if (next.length === 0) this.buckets.delete(key);
    else this.buckets.set(key, next);
    return next;
  }
}

function isPrivateOrLocalIp(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
  return false;
}

function extractHostnameFromHostHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return null;
    return trimmed.slice(1, end).toLowerCase();
  }
  const colonIdx = trimmed.indexOf(':');
  const host = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).toLowerCase();
  return host || null;
}

function extractUrlHost(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  opts: { bindHost: string; allowedHosts?: Iterable<string>; relayHosts?: Iterable<string> },
): boolean {
  if (!hostHeader) return true;
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (isPrivateOrLocalIp(hostname)) return true;
  if (hostname.endsWith('.ts.net') || hostname.endsWith('.local')) return true;
  const localHostname = os.hostname().toLowerCase();
  if (hostname === localHostname || hostname === localHostname.replace(/\.local$/i, '')) return true;
  if (opts.bindHost && hostname === opts.bindHost.toLowerCase()) return true;
  if (opts.allowedHosts) {
    for (const h of opts.allowedHosts) {
      if (h && hostname === h.toLowerCase()) return true;
    }
  }
  if (opts.relayHosts) {
    for (const rh of opts.relayHosts) {
      const low = rh.toLowerCase();
      if (low && (hostname === low || hostname.endsWith(`.${low}`))) return true;
    }
  }
  return false;
}

function clientIpOf(req: http.IncomingMessage): string {
  const remote = req.socket?.remoteAddress ?? 'unknown';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLoopback) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const first = xff.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return remote;
}

export type LatteRouterHook = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  hub: DevHub;
  devices: AppDeviceStore;
  devOrg: DevOrgStore;
  telemetry: LocalTelemetryStore;
  /** Optional persistent daemon settings store (`<dataDir>/settings.json`, mode 0600). */
  settings?: DaemonSettingsStore;
  /** Optional override for Tailscale status detection (primarily for tests). */
  detectTailscale?: (opts?: { port?: number }) => Promise<TailscaleStatus>;
  /** Optional local loopback Bearer token (for same-machine Mac app without pairing). */
  localToken?: string;
  /** Public base URL advertised in pairing exchange responses (e.g. `https://<machine>.relay.example.com`). */
  publicUrl?: string;
  /** Persistent server UUID; generated if omitted. */
  serverId?: string;
  /** Software version string advertised in `GET /m/v1/app/status`. */
  version?: string;
  userHome?: string;
  extraRoots?: string[];
  push?: RelayPushClient;
  activity?: LiveActivityMonitor;
  /** Optional `@ax-devstudio/latte` HTTP handler mounted at `/m/v1/app/*`. */
  latteRouter?: LatteRouterHook;
  /** Returns the latest timeline sequence number (e.g. from `LatteService.store.getLatestSeq()`). */
  getLastSeq?: () => number;
  /** Returns current outbound Cloud Relay tunnel status for `GET /m/v1/app/status` and `/settings`. */
  getRelayStatus?: () => { relayUrl?: string; publicUrl?: string; connected: boolean; machineId?: string };
  /** Optional override for built-in iOS Simulator control operations (primarily for tests). */
  simulatorOps?: {
    listSimulators?: () => Promise<SimulatorListResult>;
    bootSimulator?: (udid?: string, opts?: { openApp?: boolean }) => Promise<SimulatorBootResult>;
    captureSimulatorScreenshot?: (udid?: string) => Promise<SimulatorScreenshotResult>;
    openSimulatorUrl?: (url: string, udid?: string) => Promise<SimulatorActionResult>;
  };
  /** Optional override for built-in browser QA operations (primarily for tests). */
  browserQaOps?: {
    detectBrowserEngines?: () => BrowserQaStatus;
    runBrowserQa?: (input: BrowserQaInput) => Promise<BrowserQaResult>;
  };
  /** Allow non-local paired devices to modify sensitive settings (`relayUrl`, `geminiApiKey`) and trigger CLI updates (default: `process.env.AX_ALLOW_REMOTE_ADMIN === '1'`). */
  allowRemoteAdmin?: boolean;
  /** Optional override for auth/pairing rate limits (primarily for tests). */
  rateLimits?: {
    authWindowMs?: number;
    authMaxFailures?: number;
    pairWindowMs?: number;
    pairMaxAttempts?: number;
  };
  onLog?: (line: string) => void;
}

export interface DaemonServer {
  readonly server: http.Server;
  readonly port: number;
  readonly host: string;
  readonly serverId: string;
  /** True while `deviceId` currently holds an open SSE stream (dev/stream or Latte stream). */
  hasActiveStream(deviceId: string): boolean;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function extractBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m?.[1];
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').toLowerCase();
  const host = String(req.headers.host ?? '').toLowerCase();
  return proto === 'https' || host.endsWith('.ts.net') || 'cf-connecting-ip' in req.headers;
}

function cookieValue(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

export function webPrefixOf(pathname: string): string | undefined {
  const m = /^\/m\/v1\/app\/dev\/web\/([a-z0-9][a-z0-9-]{0,30})\/(\d{4,5})(?:\/|$)/.exec(pathname);
  return m ? `${APP_PREFIX}dev/web/${m[1]}/${m[2]}/` : undefined;
}

const FORWARDED_PREFIX_RE = /^\/r\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function parseForwardedPrefix(req: http.IncomingMessage): string {
  const raw = req.headers['x-forwarded-prefix'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return FORWARDED_PREFIX_RE.test(val) ? val : '';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sendTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!res.headersSent && !res.writableEnded) {
    res.once('finish', () => {
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
    });
    sendJson(res, 413, { ok: false, error: 'too_large' }, { Connection: 'close' });
  } else {
    try {
      req.destroy();
    } catch {
      /* ignore */
    }
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | 'too_large'> {
  const rawLen = req.headers['content-length'];
  if (typeof rawLen === 'string') {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > limit) {
      req.pause();
      return Promise.resolve('too_large');
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onErr);
        req.pause();
        resolve('too_large');
      } else {
        chunks.push(c);
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    const onErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onErr);
  });
}

function parseJsonBody(buf: Buffer): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const raw = buf.toString('utf8').trim();
  if (!raw) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function parsePushRegistration(
  v: Record<string, unknown>,
): { token: string; environment: 'development' | 'production'; topic: string } | null {
  const token = typeof v.token === 'string' ? v.token.trim() : '';
  const env = v.environment === 'development' || v.environment === 'production' ? v.environment : null;
  const topic = typeof v.topic === 'string' ? v.topic.trim() : '';
  if (!/^[0-9a-fA-F]{16,400}$/.test(token) || !env || !topic || topic.length > 255) return null;
  return { token, environment: env, topic };
}

function isTailscaleCgnatIp(addr: string): boolean {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

function detectLocalLanUrl(bindHost: string, port: number): string {
  if (
    bindHost &&
    bindHost !== '0.0.0.0' &&
    bindHost !== '::' &&
    bindHost !== '127.0.0.1' &&
    bindHost !== 'localhost'
  ) {
    return `http://${bindHost}:${port}`;
  }
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (
          info.family === 'IPv4' &&
          !info.internal &&
          !info.address.startsWith('169.254.') &&
          !isTailscaleCgnatIp(info.address)
        ) {
          return `http://${info.address}:${port}`;
        }
      }
    }
  } catch {
    /* fallback */
  }
  const fallbackHost = bindHost === '0.0.0.0' || bindHost === '::' || !bindHost ? '127.0.0.1' : bindHost;
  return `http://${fallbackHost}:${port}`;
}

export function createDaemonServer(opts: DaemonServerOptions): DaemonServer {
  const startedAt = new Date().toISOString();
  const serverId = opts.serverId ?? randomUUID();
  const version = opts.version ?? '0.1.0';
  const userHome = opts.userHome ?? os.homedir();
  const bindHost = opts.host ?? '127.0.0.1';
  const allowRemoteAdmin = opts.allowRemoteAdmin ?? process.env.AX_ALLOW_REMOTE_ADMIN === '1';
  let boundPort = opts.port ?? DEFAULT_DAEMON_PORT;

  const authRateLimiter = new SlidingWindowLimiter(
    opts.rateLimits?.authWindowMs ?? AUTH_RATE_WINDOW_MS,
    opts.rateLimits?.authMaxFailures ?? AUTH_RATE_MAX_FAILURES,
  );
  const pairRateLimiter = new SlidingWindowLimiter(
    opts.rateLimits?.pairWindowMs ?? PAIR_RATE_WINDOW_MS,
    opts.rateLimits?.pairMaxAttempts ?? PAIR_RATE_MAX_ATTEMPTS,
  );

  const settingsStore =
    opts.settings ??
    new DaemonSettingsStore({
      file: path.join(path.dirname(opts.devices.file), 'settings.json'),
      defaultRelayUrl: opts.getRelayStatus?.().relayUrl,
    });

  // Live extraRoots array shared with files view, PTY bridge, and files/read — updates in-place on workspaceRoot change
  const baseExtraRoots = [...(opts.extraRoots ?? [])];
  const runtimeExtraRoots: string[] = [...baseExtraRoots];
  const syncWorkspaceRoot = (s: DaemonSettings) => {
    const next = [...baseExtraRoots];
    if (s.workspaceRoot) {
      const expanded =
        s.workspaceRoot === '~'
          ? userHome
          : s.workspaceRoot.startsWith('~/')
            ? path.join(userHome, s.workspaceRoot.slice(2))
            : s.workspaceRoot;
      const resolved = path.resolve(expanded);
      if (!next.includes(resolved)) next.push(resolved);
    }
    runtimeExtraRoots.splice(0, runtimeExtraRoots.length, ...next);
  };
  void settingsStore.read().then(syncWorkspaceRoot).catch(() => undefined);
  const offSettingsChange = settingsStore.onChange(syncWorkspaceRoot);

  const checkAllowedHost = (hostHeader: string | undefined): boolean => {
    const relayStatus = opts.getRelayStatus?.();
    const curSettings = settingsStore.current();
    const allowedHosts: string[] = [];
    const relayHosts: string[] = [];
    for (const u of [opts.publicUrl, relayStatus?.publicUrl, curSettings.tailscaleUrl]) {
      const h = extractUrlHost(u);
      if (h) allowedHosts.push(h);
    }
    for (const u of [relayStatus?.relayUrl, curSettings.relayUrl]) {
      const h = extractUrlHost(u);
      if (h) relayHosts.push(h);
    }
    return isAllowedHostHeader(hostHeader, { bindHost, allowedHosts, relayHosts });
  };

  const checkWsOriginAndHost = (req: http.IncomingMessage): boolean => {
    if (!checkAllowedHost(req.headers.host)) return false;
    const rawOrigin = req.headers.origin;
    if (!rawOrigin) return true;
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return checkAllowedHost(parsed.host);
    } catch {
      return false;
    }
  };
  const detectTailscale =
    opts.detectTailscale ?? ((o?: { port?: number }) => detectTailscaleStatus({ port: o?.port ?? boundPort }));

  const buildSettingsPayload = async (settings: DaemonSettings) => {
    const [tailscale] = await Promise.all([detectTailscale({ port: boundPort })]);
    const relayStatus = opts.getRelayStatus?.();
    const relayConfiguredUrl = relayStatus?.relayUrl ?? settings.relayUrl;
    const relayPublicUrl = relayStatus?.relayUrl
      ? (relayStatus.publicUrl ?? relayStatus.relayUrl)
      : settings.relayUrl;
    const localUrl = detectLocalLanUrl(bindHost, boundPort);
    // Strip raw geminiApiKey before sending to clients; expose status + model only.
    const { geminiApiKey: savedKey, ...publicSettings } = settings;
    const hasEnvKey = Boolean(
      process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || process.env.NANOBANANA_API_KEY?.trim(),
    );
    const hasSavedKey = Boolean(savedKey?.trim());
    const hasAgyImageGen = Boolean(detectAgyImageBin());
    return {
      settings: {
        ...publicSettings,
        hasAgyImageGen,
        imageGenEngine: hasAgyImageGen ? 'agy' : (hasSavedKey || hasEnvKey) ? 'api' : 'none',
        hasGeminiApiKey: hasSavedKey || hasEnvKey,
        geminiApiKeySource: hasSavedKey ? 'settings' : hasEnvKey ? 'env' : 'none',
        imageModel: settings.imageModel ?? 'gemini-nano-banana-3',
      },
      connection: {
        mode: settings.connectionMode,
        relay: {
          configured: Boolean(relayConfiguredUrl),
          connected: Boolean(relayStatus?.connected),
          url: relayPublicUrl ?? null,
          machineId: relayStatus?.machineId ?? null,
        },
        tailscale,
        localUrl,
      },
    };
  };

  // Active SSE streams across dev/stream AND latte /stream, tracked by deviceId
  const activeStreams = new Set<http.ServerResponse>();
  const streamsByDevice = new Map<string, Set<http.ServerResponse>>();
  const webSessions = new Map<string, { caller: DaemonCaller; prefix: string; expiresAt: number }>();
  const openFiles = new Map<string, OpenedFileHandle>();

  const trackStreamStart = (deviceId: string, res: http.ServerResponse): (() => void) => {
    activeStreams.add(res);
    let set = streamsByDevice.get(deviceId);
    if (!set) {
      set = new Set();
      streamsByDevice.set(deviceId, set);
    }
    set.add(res);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeStreams.delete(res);
      const cur = streamsByDevice.get(deviceId);
      if (cur) {
        cur.delete(res);
        if (cur.size === 0) streamsByDevice.delete(deviceId);
      }
    };
  };

  const closeStreamsForDevice = (deviceId: string) => {
    const set = streamsByDevice.get(deviceId);
    if (!set) return;
    for (const res of [...set]) {
      activeStreams.delete(res);
      try {
        res.end();
      } catch {
        /* ignore */
      }
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
    streamsByDevice.delete(deviceId);
  };

  const dropWebSessionsForDevice = (deviceId: string) => {
    for (const [k, v] of webSessions) if (v.caller.deviceId === deviceId) webSessions.delete(k);
  };

  const views: Record<string, DaemonView> = {
    devstudio: createDevStudioView(opts.hub, userHome, () => settingsStore.current()),
    devorg: createDevOrgView(opts.devOrg),
    devprs: createDevPrsView(opts.hub),
    devissues: createDevIssuesView(opts.hub),
    usage: createUsageView(opts.hub, opts.telemetry),
    models: createModelsView(opts.hub, userHome),
    devices: createDevicesView(opts.devices),
    files: createFilesView({ userHome, extraRoots: runtimeExtraRoots, openTokens: openFiles }),
  };

  const authenticateRequest = async (
    req: http.IncomingMessage,
    pathname: string,
  ): Promise<{ caller?: DaemonCaller; rateLimited?: boolean }> => {
    const ip = clientIpOf(req);
    if (authRateLimiter.isLimited(ip)) {
      return { rateLimited: true };
    }

    const bearer = extractBearer(req.headers.authorization);
    if (bearer) {
      if (opts.localToken && constantTimeEquals(bearer, opts.localToken)) {
        return { caller: { deviceId: 'local', deviceName: os.hostname() || 'Local Mac', local: true } };
      }
      const dev = await opts.devices.authenticate(bearer);
      if (dev && !dev.revokedAt && !isDeviceLocked(dev)) {
        const appVersion = typeof req.headers['x-app-version'] === 'string' ? req.headers['x-app-version'].trim().slice(0, 60) : undefined;
        const rawPlatform = typeof req.headers['x-app-platform'] === 'string' ? req.headers['x-app-platform'].trim().toLowerCase() : undefined;
        const appPlatform = rawPlatform === 'ios' || rawPlatform === 'macos' ? rawPlatform : undefined;
        void opts.devices.recordSuccess(dev.id, { appVersion, appPlatform }).catch(() => undefined);
        return { caller: { deviceId: dev.id, deviceName: dev.name, local: false } };
      }
      authRateLimiter.record(ip);
      const deviceHint = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : undefined;
      const failDeviceId = dev?.id ?? (await opts.devices.findDeviceForFailure(bearer, deviceHint));
      if (failDeviceId) {
        void opts.devices.recordFailure(failDeviceId).catch(() => undefined);
      }
      return {};
    }

    // Prefix-scoped `ax_web` cookie auth for dev/web/<host>/<port>/* subresources
    const internalWebPrefix = webPrefixOf(pathname);
    if (internalWebPrefix) {
      const expectedPrefix = `${parseForwardedPrefix(req)}${internalWebPrefix}`;
      const cid = cookieValue(req, WEB_COOKIE);
      if (cid && /^[A-Za-z0-9_-]{20,64}$/.test(cid)) {
        const session = webSessions.get(cid);
        if (session) {
          if (session.expiresAt <= Date.now()) {
            webSessions.delete(cid);
          } else if (session.prefix === expectedPrefix) {
            if (!session.caller.local) {
              const dev = await opts.devices.byId(session.caller.deviceId);
              if (!dev || dev.revokedAt || isDeviceLocked(dev)) {
                webSessions.delete(cid);
                return {};
              }
            }
            return { caller: session.caller };
          }
        }
      }
    }
    authRateLimiter.record(ip);
    return {};
  };

  const ptyBridge = new PtyWebSocketBridge({
    authenticate: async (req) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const auth = await authenticateRequest(req, url.pathname);
      return auth.caller;
    },
    validateOrigin: checkWsOriginAndHost,
    userHome,
    extraRoots: runtimeExtraRoots,
    onLog: opts.onLog,
  });

  const revokeActiveConnections = (deviceId: string) => {
    closeStreamsForDevice(deviceId);
    ptyBridge.closeDevice(deviceId);
    dropWebSessionsForDevice(deviceId);
    opts.activity?.unregister(deviceId);
  };
  const offDeviceRevoke = opts.devices.onRevoke(revokeActiveConnections);

  const openDevSse = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: DaemonCaller,
    attach: (write: (event: string, id: number | undefined, data: unknown) => void, end: () => void) => () => void,
  ): void => {
    if (activeStreams.size >= MAX_DEV_STREAMS || (streamsByDevice.get(caller.deviceId)?.size ?? 0) >= MAX_DEV_STREAMS_PER_DEVICE) {
      sendJson(res, 429, { ok: false, error: 'too_many_streams' });
      return;
    }
    // Clear HTTP request timeout for long-lived SSE streams
    req.setTimeout(0);
    res.setTimeout?.(0);
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, 15_000);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const release = trackStreamStart(caller.deviceId, res);
    let off: () => void = () => undefined;
    let keep: ReturnType<typeof setInterval> | undefined;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (keep) {
        clearInterval(keep);
        keep = undefined;
      }
      try {
        off();
      } catch {
        /* ignore */
      }
      release();
    };
    const end = () => {
      cleanup();
      try {
        res.end();
      } catch {
        /* gone */
      }
    };
    const safeWrite = (chunk: string): boolean => {
      if (done || res.writableEnded || res.destroyed) {
        cleanup();
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
        return false;
      }
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('close', cleanup);

    if (!safeWrite(': open\n\n')) {
      return;
    }

    const write = (event: string, id: number | undefined, data: unknown) => {
      safeWrite(
        `event: ${event}\n${id !== undefined && id > 0 ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`,
      );
    };

    try {
      off = attach(write, end);
    } catch {
      end();
      return;
    }
    if (done) {
      try {
        off();
      } catch {
        /* ignore */
      }
      return;
    }
    keep = setInterval(() => {
      safeWrite(': keepalive\n\n');
    }, SSE_KEEPALIVE_MS);
    keep.unref?.();
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    req.setTimeout(HTTP_REQUEST_TIMEOUT_MS, () => {
      if (!res.headersSent && !req.complete) {
        sendJson(res, 408, { ok: false, error: 'request_timeout' }, { Connection: 'close' });
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      }
    });

    if (!checkAllowedHost(req.headers.host)) {
      return sendJson(res, 403, { ok: false, error: 'invalid_host' });
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // 1. Unauthenticated health check
    if (pathname === '/m/health') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return sendJson(res, 200, { ok: true, server: 'ax-devstudio', version, serverId, startedAt });
    }

    // 2. Unauthenticated 6-digit pairing exchange (IP rate-limited)
    const pairMatch = PAIR_PATH.exec(pathname);
    if (pairMatch) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const pairIp = clientIpOf(req);
      if (pairRateLimiter.record(pairIp).limited) {
        return sendJson(res, 429, { ok: false, error: 'rate_limited' }, { 'Retry-After': '60' });
      }
      const raw = await readBody(req, 4 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      const code = parsed.ok ? String(parsed.value.code ?? '').trim() : '';
      const result = await opts.devices.exchange(pairMatch[1]!, code);
      if (result.status === 'wrong') {
        return sendJson(res, 403, { ok: false, error: 'wrong', attemptsLeft: result.attemptsLeft });
      }
      if (result.status !== 'ok') {
        return sendJson(res, 410, { ok: false, error: result.status });
      }
      opts.telemetry.recordAudit('pairing', 'device.paired', result.device.id, { name: result.device.name, platform: result.device.platform });
      return sendJson(res, 200, {
        ok: true,
        deviceId: result.device.id,
        deviceName: result.device.name,
        baseUrl: result.pairingBaseUrl ?? opts.publicUrl ?? `http://${bindHost}:${boundPort}`,
        token: result.token,
      });
    }

    if (!pathname.startsWith(APP_PREFIX)) {
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    }

    // 3. Authenticate all /m/v1/app/* routes
    const auth = await authenticateRequest(req, pathname);
    if (auth.rateLimited) {
      return sendJson(res, 429, { ok: false, error: 'rate_limited' }, { 'Retry-After': '60' });
    }
    const caller = auth.caller;
    if (!caller) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }

    const rest = pathname.slice(APP_PREFIX.length);

    // 4. Core identity, status, capabilities, rotation & unpair
    if (rest === 'status') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const serverInfo = { version, commit: 'open-source', committedAt: startedAt };
      const v2 = typeof req.headers['x-app-platform'] === 'string';
      const relay = opts.getRelayStatus?.();
      const effectivePublicUrl = relay?.publicUrl ?? opts.publicUrl;
      return sendJson(res, 200, {
        ok: true,
        protocol: DAEMON_PROTOCOL_VERSION,
        assistant: { name: 'Latte', language: 'ko', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' },
        serverId,
        lastSeq: opts.getLastSeq?.() ?? 0,
        serverTime: new Date().toISOString(),
        server: v2 ? serverInfo : 'ax-devstudio',
        serverInfo,
        local: caller.local,
        stopped: false,
        ...(effectivePublicUrl ? { publicUrl: effectivePublicUrl } : {}),
        ...(relay?.relayUrl ? { relayUrl: relay.relayUrl } : {}),
        ...(relay ? { relayConnected: relay.connected } : {}),
      });
    }

    if (rest === 'capabilities') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const features = ['devstudio', 'devorg', 'devprs', 'devissues', 'usage', 'models', 'pty', 'files', 'cli-updates', 'simulator', 'browser', 'settings', 'tailscale'];
      if (opts.push) features.push('push');
      if (opts.activity) features.push('liveactivity');
      if (opts.latteRouter) features.push('latte', 'latte-ask', 'latte-attachments', 'read-sync');
      const actions: Record<string, string[]> = {};
      for (const [name, v] of Object.entries(views)) {
        if (v.actions?.length) actions[name] = v.actions;
      }
      return sendJson(res, 200, {
        ok: true,
        protocol: DAEMON_PROTOCOL_VERSION,
        server: 'ax-devstudio',
        local: caller.local,
        features,
        views: Object.entries(views).map(([name, v]) => ({ name, version: v.version, actions: v.actions ?? [] })),
        actions,
        channels: opts.latteRouter ? [{ id: '', label: 'Latte' }] : [],
      });
    }

    if (rest === 'me') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const dev = caller.local ? undefined : await opts.devices.byId(caller.deviceId);
      return sendJson(res, 200, {
        ok: true,
        deviceId: caller.deviceId,
        name: caller.deviceName,
        rotatedAt: dev?.rotatedAt ?? startedAt,
        createdAt: dev?.createdAt ?? startedAt,
        local: caller.local,
      });
    }

    if (rest === 'rotate') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (caller.local) return sendJson(res, 200, { ok: true, local: true });
      const token = await opts.devices.rotate(caller.deviceId);
      if (!token) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      opts.telemetry.recordAudit(caller.deviceId, 'device.rotate', caller.deviceId);
      return sendJson(res, 200, { ok: true, token });
    }

    if (rest === 'unpair') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (caller.local) return sendJson(res, 200, { ok: true, local: true });
      await opts.devices.revoke(caller.deviceId);
      revokeActiveConnections(caller.deviceId);
      opts.telemetry.recordAudit(caller.deviceId, 'device.unpair', caller.deviceId);
      return sendJson(res, 200, { ok: true });
    }

    if (rest === 'settings') {
      if (method === 'GET') {
        const current = await settingsStore.read();
        const data = await buildSettingsPayload(current);
        return sendJson(res, 200, { ok: true, data });
      }
      if (method === 'POST') {
        const raw = await readBody(req, 16 * 1024);
        if (raw === 'too_large') return sendTooLarge(req, res);
        const parsed = raw.length ? parseJsonBody(raw) : { ok: true as const, value: {} as Record<string, unknown> };
        if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
        if (!caller.local && !allowRemoteAdmin && ('relayUrl' in parsed.value || 'geminiApiKey' in parsed.value)) {
          return sendJson(res, 403, {
            ok: false,
            error: 'local_only',
            message: 'Sensitive settings (relayUrl, geminiApiKey) can only be updated from the local host.',
          });
        }
        const updated = await settingsStore.update(parsed.value);
        opts.telemetry.recordAudit(caller.deviceId, 'settings.update', 'daemon', {
          connectionMode: updated.connectionMode,
        });
        const data = await buildSettingsPayload(updated);
        return sendJson(res, 200, { ok: true, data });
      }
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    if (rest === 'pairing/create' || rest === 'pair/create' || rest === 'pair') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!caller.local) return sendJson(res, 403, { ok: false, error: 'local_only' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = raw.length ? parseJsonBody(raw) : { ok: true as const, value: {} as Record<string, unknown> };
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const body = parsed.value;
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Apple Device';
      const platform = body.platform === 'macos' || body.platform === 'android' ? body.platform : 'ios';
      const requestedBaseUrl = typeof body.baseUrl === 'string' ? validatePairingBaseUrl(body.baseUrl) : undefined;

      const currentSettings = await settingsStore.read();
      let effectiveMode: ConnectionMode = currentSettings.connectionMode;
      if (body.mode !== undefined) {
        if (!isConnectionMode(body.mode)) {
          return sendJson(res, 400, {
            ok: false,
            error: 'invalid_mode',
            message: 'mode must be one of: relay, tailscale, local.',
          });
        }
        effectiveMode = body.mode;
      }

      let resolvedBaseUrl: string;
      if (requestedBaseUrl) {
        resolvedBaseUrl = requestedBaseUrl;
      } else if (effectiveMode === 'tailscale') {
        const tailscale = await detectTailscale({ port: boundPort });
        resolvedBaseUrl =
          currentSettings.tailscaleUrl ||
          tailscale.suggestedHttpsUrl ||
          tailscale.suggestedHttpUrl ||
          detectLocalLanUrl(bindHost, boundPort);
      } else if (effectiveMode === 'relay') {
        const relayStatus = opts.getRelayStatus?.();
        resolvedBaseUrl =
          (relayStatus?.relayUrl ? relayStatus.publicUrl : undefined) ||
          opts.publicUrl ||
          currentSettings.relayUrl ||
          relayStatus?.relayUrl ||
          detectLocalLanUrl(bindHost, boundPort);
      } else {
        resolvedBaseUrl = detectLocalLanUrl(bindHost, boundPort);
      }

      const baseUrl = resolvedBaseUrl.replace(/\/+$/, '');
      const pairing = await opts.devices.createPairing({ name, platform, baseUrl });
      const pairUrl = new URL('axstudio://pair');
      pairUrl.searchParams.set('u', baseUrl);
      pairUrl.searchParams.set('n', pairing.nonce);
      pairUrl.searchParams.set('c', pairing.code);
      return sendJson(res, 200, {
        ok: true,
        mode: effectiveMode,
        pairUrl: pairUrl.toString(),
        baseUrl,
        nonce: pairing.nonce,
        code: pairing.code,
        expiresAt: pairing.expiresAt,
      });
    }

    if (rest === 'doctor') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!caller.local) return sendJson(res, 403, { ok: false, error: 'local_only' });
      const scan = url.searchParams.get('scan') !== '0';
      const report = await runDoctor({ userHome: opts.userHome, scanSessions: scan });
      return sendJson(res, 200, { ok: true, report });
    }

    if (rest === 'cli-tools') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const fresh = url.searchParams.get('fresh') === '1';
      const snap = await checkCliUpdates({ fresh, userHome: opts.userHome });
      return sendJson(res, 200, { ok: true, data: snap });
    }

    if (rest === 'cli-tools/update') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!caller.local && !allowRemoteAdmin) return sendJson(res, 403, { ok: false, error: 'local_only' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = raw.length ? parseJsonBody(raw) : { ok: true as const, value: {} as Record<string, unknown> };
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const toolRaw = typeof parsed.value.tool === 'string' ? parsed.value.tool.trim().toLowerCase() : 'all';
      if (toolRaw === 'all') {
        const onlyOutdated = parsed.value.onlyOutdated !== false;
        const results = await updateAllCliTools({ onlyOutdated, userHome: opts.userHome });
        opts.telemetry.recordAudit(caller.deviceId, 'cli.update_all', 'all', { count: results.length });
        return sendJson(res, 200, { ok: true, data: { results } });
      }
      if (!MANAGED_CLI_IDS.includes(toolRaw as ManagedCliId)) {
        return sendJson(res, 400, { ok: false, error: 'unknown_tool', message: `지원하지 않는 CLI 도구예요: ${toolRaw}` });
      }
      const result = await updateCliTool(toolRaw as ManagedCliId, { userHome: opts.userHome });
      opts.telemetry.recordAudit(caller.deviceId, 'cli.update', toolRaw, {
        ok: result.ok,
        beforeVersion: result.beforeVersion,
        afterVersion: result.afterVersion,
      });
      return sendJson(res, 200, { ok: true, data: { result, results: [result] } });
    }

    // 4b. Built-in iOS Simulator control endpoints
    if (rest === 'simulator/devices') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const data = await (opts.simulatorOps?.listSimulators ?? (() => listSimulators()))();
      return sendJson(res, 200, { ok: true, data });
    }

    if (rest === 'simulator/boot') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = raw.length ? parseJsonBody(raw) : { ok: true as const, value: {} as Record<string, unknown> };
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const udid = typeof parsed.value.udid === 'string' && parsed.value.udid.trim() ? parsed.value.udid.trim() : undefined;
      if (udid && !UDID_RE.test(udid)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_udid', message: '유효한 시뮬레이터 UDID가 아니에요.' });
      }
      const openApp = parsed.value.openApp === true;
      const data = await (opts.simulatorOps?.bootSimulator ?? ((u, o) => bootSimulator(u, o)))(udid, { openApp });
      if (!data.ok) {
        return sendJson(res, 503, { ok: false, error: 'simulator_unavailable', message: data.error ?? '시뮬레이터를 부팅하지 못했어요.', data });
      }
      return sendJson(res, 200, { ok: true, data });
    }

    if (rest === 'simulator/screenshot') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const udid = url.searchParams.get('udid')?.trim() || undefined;
      if (udid && !isValidSimulatorTarget(udid)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_udid', message: '유효한 시뮬레이터 UDID가 아니에요.' });
      }
      const format = url.searchParams.get('format')?.trim().toLowerCase();
      const data = await (opts.simulatorOps?.captureSimulatorScreenshot ?? ((u) => captureSimulatorScreenshot(u)))(udid);
      if (!data.ok || !data.base64) {
        return sendJson(res, 503, { ok: false, error: 'simulator_unavailable', message: data.error ?? '시뮬레이터 스크린샷을 캡처하지 못했어요.' });
      }
      if (format === 'json') {
        return sendJson(res, 200, { ok: true, data });
      }
      const png = Buffer.from(data.base64, 'base64');
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': png.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(png);
      return;
    }

    if (rest === 'simulator/open-url') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const rawUrl = typeof parsed.value.url === 'string' ? parsed.value.url.trim() : '';
      const checkedUrl = validateSimulatorUrl(rawUrl);
      if (!checkedUrl.ok) {
        return sendJson(res, 400, { ok: false, error: 'invalid_url', message: checkedUrl.error });
      }
      const udid = typeof parsed.value.udid === 'string' && parsed.value.udid.trim() ? parsed.value.udid.trim() : undefined;
      if (udid && !isValidSimulatorTarget(udid)) {
        return sendJson(res, 400, { ok: false, error: 'invalid_udid', message: '유효한 시뮬레이터 UDID가 아니에요.' });
      }
      const data = await (opts.simulatorOps?.openSimulatorUrl ?? ((u, id) => openSimulatorUrl(u, id)))(checkedUrl.url, udid);
      if (!data.ok) {
        return sendJson(res, 503, { ok: false, error: 'simulator_unavailable', message: data.error ?? '시뮬레이터에서 URL을 열지 못했어요.', data });
      }
      return sendJson(res, 200, { ok: true, data });
    }

    // 4c. Built-in Chromium / `aside` browser QA endpoints
    if (rest === 'browser/status') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const data = (opts.browserQaOps?.detectBrowserEngines ?? (() => detectBrowserEngines({ userHome })))();
      return sendJson(res, 200, { ok: true, data });
    }

    if (rest === 'browser/qa') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const raw = await readBody(req, 16 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const rawUrl = typeof parsed.value.url === 'string' ? parsed.value.url.trim() : '';
      const checkedUrl = validateBrowserQaUrl(rawUrl);
      if (!checkedUrl.ok) {
        return sendJson(res, 400, { ok: false, error: 'invalid_url', message: checkedUrl.error });
      }
      let screenshotPath: string | undefined;
      if (typeof parsed.value.screenshotPath === 'string' && parsed.value.screenshotPath.trim()) {
        const resolved = path.resolve(parsed.value.screenshotPath.trim());
        const parentDir = path.dirname(resolved);
        if (
          !isAllowedRepoPath(parentDir, userHome, runtimeExtraRoots)
          || isBlockedSecretPath(path.basename(resolved), resolved)
        ) {
          return sendJson(res, 403, { ok: false, error: 'forbidden_path', message: '허용된 작업 공간 안의 안전한 경로에만 스크린샷을 저장할 수 있어요.' });
        }
        screenshotPath = resolved;
      }
      const waitMs = typeof parsed.value.waitMs === 'number' && Number.isFinite(parsed.value.waitMs)
        ? parsed.value.waitMs
        : undefined;
      const checkSelector = typeof parsed.value.checkSelector === 'string' && parsed.value.checkSelector.trim()
        ? parsed.value.checkSelector.trim()
        : undefined;
      const rawEngine = typeof parsed.value.engine === 'string' ? parsed.value.engine.trim() : '';
      const engine = rawEngine === 'aside' || rawEngine === 'chromium' || rawEngine === 'auto' ? rawEngine : undefined;

      const qaInput: BrowserQaInput = {
        url: checkedUrl.url,
        ...(screenshotPath ? { screenshotPath } : {}),
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(checkSelector ? { checkSelector } : {}),
        ...(engine ? { engine } : {}),
      };
      const data = await (opts.browserQaOps?.runBrowserQa ?? ((input) => runBrowserQa(input, { userHome })))(qaInput);
      if (!data.ok) {
        return sendJson(res, 502, { ok: false, error: 'browser_qa_failed', message: data.error ?? '브라우저 QA 검증에 실패했어요.', data });
      }
      return sendJson(res, 200, { ok: true, data });
    }

    // 5. Push registration & test
    if (rest === 'push/register') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (caller.local) return sendJson(res, 200, { ok: true, local: true });
      const raw = await readBody(req, 16 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      const push = parsePushRegistration(parsed.value);
      if (!push) return sendJson(res, 400, { ok: false, error: 'shape' });
      await opts.devices.registerPush(caller.deviceId, push);
      return sendJson(res, 200, { ok: true });
    }

    if (rest === 'push/test') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (caller.local) return sendJson(res, 200, { ok: true, local: true });
      if (!opts.push) return sendJson(res, 404, { ok: false, error: 'push_disabled' });
      const dev = await opts.devices.byId(caller.deviceId);
      if (!dev?.push) return sendJson(res, 409, { ok: false, error: 'no_push' });
      const result = await opts.push.sendAlert(
        {
          token: dev.push.token,
          environment: dev.push.environment,
          topic: dev.push.topic,
          category: 'AX_OPEN',
          alert: { title: 'AX Dev Studio', body: 'Push notifications are connected.' },
        },
        dev.id,
      );
      return sendJson(res, 200, { ok: result.ok, status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
    }

    // 6. Live Activity registration
    if (rest === 'dev/activity' || rest === 'dev/activity/end') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!opts.activity || caller.local) return sendJson(res, 404, { ok: false, error: 'not_found' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'shape' });
      const b = parsed.value;
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId.trim() : '';
      if (rest === 'dev/activity/end') {
        opts.activity.unregister(caller.deviceId, sessionId || undefined);
        return sendJson(res, 200, { ok: true });
      }
      const token = typeof b.token === 'string' ? b.token.trim() : '';
      if (!sessionId || sessionId.length > 200 || !/^[0-9a-fA-F]{16,400}$/.test(token)) {
        return sendJson(res, 400, { ok: false, error: 'shape' });
      }
      const ok = await opts.activity.register(caller.deviceId, {
        sessionId,
        token,
        ...(typeof b.title === 'string' ? { title: b.title } : {}),
        ...(typeof b.vendor === 'string' ? { vendor: b.vendor } : {}),
        ...(typeof b.startedAt === 'number' ? { startedAt: b.startedAt } : {}),
      });
      return sendJson(res, ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: 'no_push' });
    }

    // 7. Dev Studio SSE stream
    if (rest === 'dev/stream') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const session = url.searchParams.get('session')?.trim();
      if (session) {
        if (session.length > 200) return sendJson(res, 400, { ok: false, error: 'shape' });
        const rawLast = req.headers['last-event-id'];
        const last = typeof rawLast === 'string' && /^\d{1,12}$/.test(rawLast) ? Number(rawLast) : undefined;
        const relay = (write: (event: string, id: number | undefined, data: unknown) => void) => (e: SeqEvent) =>
          write(e.event.type, e.seq, e.event.data);
        if (last === undefined) {
          const d = await opts.hub.detail(session, { limit: 2, peek: true }).catch(() => null);
          openDevSse(req, res, caller, (write, end) => {
            if (d) {
              write('status', undefined, { sessionId: d.id, status: d.status });
              const running = d.turns.find((t) => t.status === 'running');
              if (running) write('turn', undefined, { sessionId: d.id, turn: running });
            }
            return opts.hub.subscribe(session, d?.streamSeq, relay(write), end);
          });
          return;
        }
        openDevSse(req, res, caller, (write, end) => opts.hub.subscribe(session, last, relay(write), end));
        return;
      }

      const includeHeadless = url.searchParams.get('headless') === '1' || url.searchParams.get('internal') === '1';
      openDevSse(req, res, caller, (write, end) => {
        for (const reading of opts.hub.latestRateLimits()) {
          if (!isOpenCodeStatsReading(reading)) write('rate_limit', undefined, { reading });
        }
        const offSum = opts.hub.subscribeSummaries(
          (s) => write('session', undefined, { session: s }),
          end,
          includeHeadless ? { headless: true } : undefined,
        );
        const offRl = opts.hub.subscribeRateLimits((reading) => {
          if (!isOpenCodeStatsReading(reading)) write('rate_limit', undefined, { reading });
        }, end);
        return () => {
          offSum();
          offRl();
        };
      });
      return;
    }

    // 8. Dev attachments
    if (rest === 'dev/attach') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const body = await readBody(req, MAX_ATTACH_BYTES);
      if (body === 'too_large') return sendTooLarge(req, res);
      const rawType = String(req.headers['content-type'] ?? '');
      const contentType = /^[\w.+-]+\/[\w.+-]+/.exec(rawType.trim())?.[0]?.toLowerCase() ?? 'application/octet-stream';
      let name = String(req.headers['x-file-name'] ?? 'file');
      try {
        name = decodeURIComponent(name);
      } catch {
        /* raw */
      }
      const put = await opts.hub.attachPut(body, contentType, name);
      return sendJson(res, 200, { ok: true, ...put });
    }

    const segs = rest.split('/');
    if (segs[0] === 'dev' && segs[1] === 'attach' && (segs.length === 3 || segs.length === 4)) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const host = segs.length === 4 ? segs[2]! : undefined;
      const id = segs.at(-1)!;
      if ((host && !HOST_ID_RE.test(host)) || !/^[A-Za-z0-9_-]{16,40}$/.test(id)) {
        return sendJson(res, 404, { ok: false, error: 'not_found' });
      }
      const f = await opts.hub.attachGet(host, id);
      if (!f) return sendJson(res, 404, { ok: false, error: 'not_found' });
      res.writeHead(200, {
        'Content-Type': /^[\w.+-]+\/[\w.+-]+$/.test(f.contentType) ? f.contentType : 'application/octet-stream',
        'Content-Length': f.bytes.length,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      });
      res.end(f.bytes);
      return;
    }

    // 9. Dev previews (simulators & localhost web reverse proxy with `ax_web` cookie)
    if (rest === 'dev/preview') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return sendJson(res, 200, { ok: true, ...(await opts.hub.preview()) });
    }

    const simShotMatch = /^dev\/preview\/sim\/([a-z0-9][a-z0-9-]{0,30})\/([0-9A-Fa-f-]{36})\.jpg$/.exec(rest);
    if (simShotMatch) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!UDID_RE.test(simShotMatch[2]!)) return sendJson(res, 404, { ok: false, error: 'not_found' });
      const jpg = await opts.hub.simShot(simShotMatch[1]!, simShotMatch[2]!);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': jpg.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(jpg);
      return;
    }

    const simOpenMatch = /^dev\/preview\/sim\/([a-z0-9][a-z0-9-]{0,30})\/([0-9A-Fa-f-]{36})\/open$/.exec(rest);
    if (simOpenMatch) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
      await opts.hub.simOpen(simOpenMatch[1]!, simOpenMatch[2]!, String(parsed.value.url ?? ''));
      return sendJson(res, 200, { ok: true });
    }

    const webMatch = /^dev\/web\/([a-z0-9][a-z0-9-]{0,30})\/(\d{4,5})(\/.*)?$/.exec(rest);
    if (webMatch || rest.startsWith('dev/web/')) {
      if (!webMatch) return sendJson(res, 404, { ok: false, error: 'not_found' });
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
      const host = webMatch[1]!;
      const port = Number(webMatch[2]);
      if (!validProxyPort(port)) return sendJson(res, 400, { ok: false, error: 'port' });
      const internalWebPrefix = `${APP_PREFIX}dev/web/${host}/${port}/`;
      const fwdPrefix = parseForwardedPrefix(req);
      const externalWebPrefix = `${fwdPrefix}${internalWebPrefix}`;
      const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, MAX_PROXY_REQ);
      if (body === 'too_large') return sendTooLarge(req, res);
      const out = await opts.hub.web(
        host,
        { method, port, path: `${webMatch[3] ?? '/'}${url.search}`, headers: req.headers, body },
        externalWebPrefix,
      );
      const headers: Record<string, string | string[]> = { ...out.headers, 'Content-Length': String(out.body.length) };
      if (req.headers.authorization) {
        const now = Date.now();
        for (const [k, v] of webSessions) if (v.expiresAt <= now) webSessions.delete(k);
        while (webSessions.size >= 200) webSessions.delete(webSessions.keys().next().value as string);
        const cookieId = randomBytes(24).toString('base64url');
        webSessions.set(cookieId, { caller, prefix: externalWebPrefix, expiresAt: now + WEB_COOKIE_TTL_MS });
        const secure = isHttpsRequest(req);
        headers['Set-Cookie'] = `${WEB_COOKIE}=${cookieId}; Path=${externalWebPrefix}; HttpOnly; SameSite=Lax; Max-Age=3600${secure ? '; Secure' : ''}`;
      }
      res.writeHead(out.status, headers);
      res.end(method === 'HEAD' ? undefined : out.body);
      return;
    }

    // 9a. Safe workspace file / inline generated image read (`GET /m/v1/app/files/read?path=...`)
    if (rest === 'files/read') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const rawPath = url.searchParams.get('path')?.trim() ?? '';
      if (!rawPath) return sendJson(res, 400, { ok: false, error: 'path_required' });
      const expanded = rawPath.startsWith('~/') ? path.join(userHome, rawPath.slice(2)) : rawPath;
      if (!path.isAbsolute(expanded)) {
        return sendJson(res, 400, { ok: false, error: 'absolute_path_required' });
      }
      const absPath = path.resolve(expanded);
      const studioDataDir = path.dirname(opts.devices.file);
      const file = await safeReadRepoFile(path.dirname(absPath), path.basename(absPath), {
        userHome,
        extraRoots: [
          ...runtimeExtraRoots,
          path.join(studioDataDir, 'dev-studio', 'generated'),
          path.join(studioDataDir, 'dev-studio', 'screenshots'),
        ],
        maxBytes: FILE_VIEWER_MAX_BYTES,
      });
      res.writeHead(200, {
        'Content-Type': guessContentType(file.name),
        'Content-Length': file.bytes.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      res.end(file.bytes);
      return;
    }

    // 9b. Opened workspace file download (`GET /m/v1/app/files/<token>`)
    if (segs[0] === 'files' && segs.length === 2) {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const token = segs[1]!;
      if (!/^mac_[A-Za-z0-9_-]{12,64}$/.test(token)) {
        return sendJson(res, 404, { ok: false, error: 'not_found' });
      }
      const handle = openFiles.get(token);
      if (!handle || handle.expiresAt <= Date.now()) {
        if (handle) openFiles.delete(token);
        return sendJson(res, 404, { ok: false, error: 'not_found' });
      }
      if (handle.deviceId !== caller.deviceId && !(handle.local && caller.local)) {
        return sendJson(res, 403, { ok: false, error: 'forbidden' });
      }
      const file = await safeReadRepoFile(handle.repoRoot, handle.relPath, {
        userHome,
        extraRoots: runtimeExtraRoots,
        maxBytes: FILE_VIEWER_MAX_BYTES,
      });
      res.writeHead(200, {
        'Content-Type': handle.contentType,
        'Content-Length': file.bytes.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      res.end(file.bytes);
      return;
    }

    // 10. Views (GET /views/<name>, POST /views/<name>/<action>)
    if (rest.startsWith('views/')) {
      const viewRest = rest.slice('views/'.length);
      const parts = viewRest.split('/').filter(Boolean);
      const viewName = parts[0];
      const view = viewName ? views[viewName] : undefined;
      if (view) {
        if (parts.length === 1 && method === 'GET') {
          const data = await view.read(url.searchParams, caller);
          return sendJson(res, 200, { ok: true, data });
        }
        if (parts.length === 2 && method === 'POST' && view.act) {
          let action: string;
          try {
            action = decodeURIComponent(parts[1]!);
          } catch {
            return sendJson(res, 400, { ok: false, error: 'invalid_path' });
          }
          const raw = await readBody(req, MAX_JSON_BODY);
          if (raw === 'too_large') return sendTooLarge(req, res);
          const parsed = parseJsonBody(raw);
          if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
          const data = await view.act(action, parsed.value, caller);
          return sendJson(res, 200, { ok: true, data });
        }
        return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      }
    }

    // 11. Extensible optional `@ax-devstudio/latte` router hook
    if (opts.latteRouter) {
      let releaseLatteStream: (() => void) | undefined;
      if (rest === 'stream' && method === 'GET') {
        if (activeStreams.size >= MAX_DEV_STREAMS || (streamsByDevice.get(caller.deviceId)?.size ?? 0) >= MAX_DEV_STREAMS_PER_DEVICE) {
          return sendJson(res, 429, { ok: false, error: 'too_many_streams' });
        }
        req.setTimeout(0);
        res.setTimeout?.(0);
        req.socket?.setNoDelay?.(true);
        req.socket?.setKeepAlive?.(true, 15_000);
        releaseLatteStream = trackStreamStart(caller.deviceId, res);
        res.on('close', releaseLatteStream);
        res.on('error', releaseLatteStream);
      }
      const handled = await opts.latteRouter(req, res);
      if (handled) return;
      releaseLatteStream?.();
    }

    return sendJson(res, 404, { ok: false, error: 'not_found' });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (err instanceof DaemonHttpError) {
        sendJson(res, err.status, { ok: false, error: err.code, message: err.easy });
        return;
      }
      const rawStatus = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
      const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
      if (status >= 500) {
        const detail = err instanceof Error ? err.stack ?? err.message : String(err);
        if (opts.onLog) opts.onLog(`[daemon] unhandled ${status} error on ${req.method} ${req.url}: ${detail}`);
        else console.error(`[daemon] unhandled ${status} error:`, detail);
        sendJson(res, status, { ok: false, error: 'internal', message: 'Internal server error' });
        return;
      }
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'bad_request';
      const easy = typeof (err as { easy?: unknown })?.easy === 'string'
        ? (err as { easy: string }).easy
        : err instanceof Error
          ? err.message
          : 'Request error';
      sendJson(res, status, { ok: false, error: code, message: easy });
    });
  });

  // Explicit HTTP timeout tuning for long-lived SSE & relay/proxy connections
  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 100_000;
  server.requestTimeout = 0;

  server.on('upgrade', (req, socket, head) => {
    void ptyBridge.handleUpgrade(req, socket, head);
  });

  return {
    server,
    get port() {
      return boundPort;
    },
    host: bindHost,
    serverId,
    hasActiveStream(deviceId: string): boolean {
      return (streamsByDevice.get(deviceId)?.size ?? 0) > 0;
    },
    listen(port = boundPort, host = bindHost): Promise<AddressInfo> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Expected TCP address from daemon HTTP server'));
            return;
          }
          boundPort = addr.port;
          resolve(addr);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    async close(): Promise<void> {
      offSettingsChange();
      offDeviceRevoke();
      ptyBridge.closeAll();
      for (const s of [...activeStreams]) {
        try {
          s.end();
        } catch {
          /* ignore */
        }
      }
      activeStreams.clear();
      streamsByDevice.clear();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}
