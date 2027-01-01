/**
 * Standalone Zero-Postgres HTTP + SSE + WebSocket App Server for `@ax-devstudio/daemon`.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  bootSimulator, captureSimulatorScreenshot, detectAgyImageBin, detectBrowserEngines, HOST_ID_RE,
  isAllowedRepoPath, isOpenCodeStatsReading, isValidSimulatorTarget, listSimulators, MAX_ATTACH_BYTES,
  openSimulatorUrl, runBrowserQa, UDID_RE, validateBrowserQaUrl, validateSimulatorUrl, validProxyPort,
  type BrowserQaInput, type BrowserQaResult, type BrowserQaStatus, type DevHub, type SeqEvent,
  type SimulatorActionResult, type SimulatorBootResult, type SimulatorListResult, type SimulatorScreenshotResult,
} from '@ax-devstudio/core';
import {
  createDevicesView, createDevIssuesView, createDevOrgView, createDevPrsView, createDevStudioView,
  createFilesView, createModelsView, createUsageView, guessContentType,
  type DaemonCaller, type DaemonView, type OpenedFileHandle,
} from './dev-views.js';
import { checkCliUpdates, MANAGED_CLI_IDS, updateAllCliTools, updateCliTool, type ManagedCliId } from './cli-updater.js';
import { runDoctor } from './doctor.js';
import { FILE_VIEWER_MAX_BYTES, isBlockedSecretPath, safeReadRepoFile } from './latte-bridge.js';
import { PtyWebSocketBridge } from './pty-ws.js';
import type { LiveActivityMonitor, RelayPushClient } from './push-delegate.js';
import {
  DaemonHttpError, DaemonSettingsStore, expandHomePath, isConnectionMode, isDeviceLocked, validatePairingBaseUrl,
  type AppDeviceStore, type ConnectionMode, type DaemonSettings, type DevOrgStore, type LocalTelemetryStore,
} from './storage.js';
import { detectTailscaleStatus, type TailscaleStatus } from './tailscale.js';

export const DAEMON_PROTOCOL_VERSION = 2;
export const DEFAULT_DAEMON_PORT = 47620;
export const FALLBACK_DAEMON_VERSION = '0.0.0';

declare const __LATTE_DAEMON_VERSION__: string | undefined;

function readVersionFromDisk(pkgPath: string | URL): string | undefined {
  try {
    const raw = fsSync.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Missing or invalid package.json at pkgPath.
  }
  return undefined;
}

function readBundledDaemonVersion(): string | undefined {
  if (typeof __LATTE_DAEMON_VERSION__ === 'string' && __LATTE_DAEMON_VERSION__.trim()) {
    return __LATTE_DAEMON_VERSION__.trim();
  }
  // When bundled by esbuild (`--bundle --platform=node --format=esm`), plain `require('../package.json')`
  // is statically resolved and inlined from packages/daemon/package.json at bundle time even when
  // `--define:__LATTE_DAEMON_VERSION__` is not provided.
  if (typeof require === 'function') {
    try {
      const pkg = require('../package.json') as { version?: unknown };
      if (typeof pkg?.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // Not bundled with an inlined package.json.
    }
  }
  return undefined;
}

/** Reads `@ax-devstudio/daemon` version dynamically from package.json (or build-time bundle metadata) with a safe fallback. */
export function readDaemonPackageVersion(pkgPath?: string | URL): string {
  if (pkgPath !== undefined) {
    return readVersionFromDisk(pkgPath) ?? FALLBACK_DAEMON_VERSION;
  }
  if (typeof __LATTE_DAEMON_VERSION__ === 'string' && __LATTE_DAEMON_VERSION__.trim()) {
    return __LATTE_DAEMON_VERSION__.trim();
  }
  return (
    readVersionFromDisk(new URL('../package.json', import.meta.url)) ??
    readBundledDaemonVersion() ??
    FALLBACK_DAEMON_VERSION
  );
}

const APP_PREFIX = '/m/v1/app/';
const PAIR_PATH = /^\/m\/p\/([A-Za-z0-9_-]{1,128})\/app$/;
const FORWARDED_PREFIX_RE = /^\/r\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const HEX_TOKEN_RE = /^[0-9a-fA-F]{16,400}$/;
const MAX_JSON_BODY = 1024 * 1024;
const MAX_PROXY_REQ = 12 * 1024 * 1024;
const MAX_DEV_STREAMS = 32;
const MAX_DEV_STREAMS_PER_DEVICE = 8;
const SSE_KEEPALIVE_MS = 20_000;
const HTTP_REQUEST_TIMEOUT_MS = 30_000;
const WEB_COOKIE = 'ax_web';
const WEB_COOKIE_TTL_MS = 3600_000;
const WEB_PROXY_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();
  constructor(private readonly windowMs: number, private readonly maxHits: number) {}

  isLimited(key: string, now = Date.now()): boolean { return this.prune(key, now).length >= this.maxHits; }

  record(key: string, now = Date.now()): { limited: boolean; remaining: number } {
    const arr = this.prune(key, now);
    arr.push(now);
    this.buckets.set(key, arr);
    if (this.buckets.size > 2000) { const k = this.buckets.keys().next().value; if (k) this.buckets.delete(k); }
    return { limited: arr.length > this.maxHits, remaining: Math.max(0, this.maxHits - arr.length) };
  }

  private prune(key: string, now: number): number[] {
    const arr = this.buckets.get(key);
    if (!arr) return [];
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < arr.length && arr[i]! <= cutoff) i++;
    const next = i > 0 ? arr.slice(i) : arr;
    if (!next.length) this.buckets.delete(key); else this.buckets.set(key, next);
    return next;
  }
}

function isPrivateOrLocalIp(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function extractHostnameFromHostHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) { const end = trimmed.indexOf(']'); return end === -1 ? null : trimmed.slice(1, end).toLowerCase(); }
  const idx = trimmed.indexOf(':');
  return (idx === -1 ? trimmed : trimmed.slice(0, idx)).toLowerCase() || null;
}

const extractUrlHost = (rawUrl?: string): string | undefined => {
  if (!rawUrl) return undefined;
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return undefined; }
};

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  opts: { bindHost: string; allowedHosts?: Iterable<string>; relayHosts?: Iterable<string> },
): boolean {
  if (!hostHeader) return true;
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (isPrivateOrLocalIp(hostname) || hostname.endsWith('.ts.net') || hostname.endsWith('.local')) return true;
  const localHost = os.hostname().toLowerCase();
  if (hostname === localHost || hostname === localHost.replace(/\.local$/i, '') || (opts.bindHost && hostname === opts.bindHost.toLowerCase())) return true;
  for (const h of opts.allowedHosts ?? []) if (h && hostname === h.toLowerCase()) return true;
  for (const rh of opts.relayHosts ?? []) { const low = rh.toLowerCase(); if (low && (hostname === low || hostname.endsWith(`.${low}`))) return true; }
  return false;
}

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end !== -1) s = s.slice(1, end);
  }
  const pct = s.indexOf('%');
  if (pct !== -1) s = s.slice(0, pct);
  if (s.startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (net.isIPv4(v4)) s = v4;
  }
  return net.isIP(s) !== 0 ? s : '';
}

function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

export function clientIpOf(req: http.IncomingMessage): string {
  const rawRemote = req.socket?.remoteAddress ?? '';
  const remote = normalizeIp(rawRemote) || rawRemote || 'unknown';
  if (isLoopbackIp(remote)) {
    const rawXff = req.headers['x-forwarded-for'];
    const xff = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',');
      for (let i = parts.length - 1; i >= 0; i--) {
        const ip = normalizeIp(parts[i]);
        if (ip && !isLoopbackIp(ip)) return ip;
      }
    }
  }
  return remote;
}

export type LatteRouterHook = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;

export interface DaemonServerOptions {
  host?: string; port?: number; hub: DevHub; devices: AppDeviceStore; devOrg: DevOrgStore; telemetry: LocalTelemetryStore;
  settings?: DaemonSettingsStore; detectTailscale?: (opts?: { port?: number }) => Promise<TailscaleStatus>;
  localToken?: string; publicUrl?: string; serverId?: string; version?: string; userHome?: string; extraRoots?: string[];
  push?: RelayPushClient; activity?: LiveActivityMonitor; latteRouter?: LatteRouterHook;
  getLastSeq?: () => number;
  getRelayStatus?: () => { relayUrl?: string; publicUrl?: string; connected: boolean; machineId?: string };
  simulatorOps?: {
    listSimulators?: () => Promise<SimulatorListResult>;
    bootSimulator?: (udid?: string, opts?: { openApp?: boolean }) => Promise<SimulatorBootResult>;
    captureSimulatorScreenshot?: (udid?: string) => Promise<SimulatorScreenshotResult>;
    openSimulatorUrl?: (url: string, udid?: string) => Promise<SimulatorActionResult>;
  };
  browserQaOps?: { detectBrowserEngines?: () => BrowserQaStatus; runBrowserQa?: (input: BrowserQaInput) => Promise<BrowserQaResult>; };
  allowRemoteAdmin?: boolean;
  rateLimits?: { authWindowMs?: number; authMaxFailures?: number; pairWindowMs?: number; pairMaxAttempts?: number; };
  onLog?: (line: string) => void;
}

export interface DaemonServer {
  readonly server: http.Server; readonly port: number; readonly host: string; readonly serverId: string;
  hasActiveStream(deviceId: string): boolean;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

const constantTimeEquals = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};
const extractBearer = (header?: string): string | undefined => header ? /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] : undefined;
export const isHttpsRequest = (req: http.IncomingMessage): boolean =>
  String(req.headers['x-forwarded-proto'] ?? '').trim().toLowerCase() === 'https' ||
  (extractHostnameFromHostHeader(String(req.headers.host ?? ''))?.endsWith('.ts.net') ?? false);

function cookieValue(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

export function webPrefixOf(pathname: string): string | undefined {
  const m = /^\/m\/v1\/app\/dev\/web\/([a-z0-9][a-z0-9-]{0,30})\/(\d{4,5})(?:\/|$)/.exec(pathname);
  return m ? `${APP_PREFIX}dev/web/${m[1]}/${m[2]}/` : undefined;
}

export function parseForwardedPrefix(req: http.IncomingMessage): string {
  const raw = req.headers['x-forwarded-prefix'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return FORWARDED_PREFIX_RE.test(val) ? val : '';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

const okJson = (res: http.ServerResponse, body: Record<string, unknown> = {}) => sendJson(res, 200, { ok: true, ...body });
const errJson = (res: http.ServerResponse, status: number, error: string, message?: string, extra?: Record<string, unknown>, hdrs?: Record<string, string>) =>
  sendJson(res, status, { ok: false, error, ...(message ? { message } : {}), ...extra }, hdrs);

function sendBin(res: http.ServerResponse, buf: Buffer, contentType: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
  res.end(buf);
}

function sendTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
  const drop = () => { try { req.destroy(); } catch { /* ignore */ } };
  if (!res.headersSent && !res.writableEnded) { res.once('finish', drop); errJson(res, 413, 'too_large', undefined, undefined, { Connection: 'close' }); }
  else drop();
}

function sendRequestTimeout(req: http.IncomingMessage, res: http.ServerResponse): void {
  const drop = () => { try { req.destroy(); } catch { /* ignore */ } };
  if (!res.headersSent && !res.writableEnded) {
    req.pause();
    res.once('finish', drop);
    errJson(res, 408, 'request_timeout', undefined, undefined, { Connection: 'close' });
  } else {
    drop();
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | 'too_large'> {
  const rawLen = req.headers['content-length'];
  if (typeof rawLen === 'string' && Number.isFinite(Number(rawLen.trim())) && Number(rawLen.trim()) > limit) {
    req.pause();
    return Promise.resolve('too_large');
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, settled = false;
    const onData = (c: Buffer) => {
      if (settled) return;
      if ((size += c.length) > limit) {
        settled = true; chunks.length = 0;
        req.off('data', onData).off('end', onEnd).off('error', onErr);
        req.pause(); resolve('too_large');
      } else chunks.push(c);
    };
    const onEnd = () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } };
    const onErr = (err: Error) => { if (!settled) { settled = true; reject(err); } };
    req.on('data', onData).on('end', onEnd).on('error', onErr);
  });
}

async function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse, limit = 16 * 1024, invalidError = 'json'): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req, limit);
  if (raw === 'too_large') { sendTooLarge(req, res); return null; }
  const text = raw.toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* invalid json */ }
  errJson(res, 400, invalidError);
  return null;
}

const optTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function detectLocalLanUrl(bindHost: string, port: number): string {
  if (bindHost && !['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(bindHost)) return `http://${bindHost}:${port}`;
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const info of entries ?? []) {
        const parts = info.address.split('.');
        const isCgnat = parts.length === 4 && Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
        if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.') && !isCgnat) return `http://${info.address}:${port}`;
      }
    }
  } catch { /* fallback */ }
  return `http://${!bindHost || bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost}:${port}`;
}

interface RouteCtx { req: http.IncomingMessage; res: http.ServerResponse; method: string; url: URL; rest: string; caller: DaemonCaller; match: RegExpExecArray | null; }
type RouteDef = [methods: readonly string[], match: string | RegExp, handler: (ctx: RouteCtx) => Promise<void> | void];

async function dispatchRoutes(routes: readonly RouteDef[], base: Omit<RouteCtx, 'match'>): Promise<boolean> {
  let pathMatched = false;
  for (const [methods, match, handler] of routes) {
    const m = typeof match === 'string' ? (base.rest === match ? null : undefined) : (match.exec(base.rest) ?? undefined);
    if (m === undefined) continue;
    pathMatched = true;
    if (!methods.includes(base.method)) continue;
    await handler({ ...base, match: m });
    return true;
  }
  if (pathMatched) { errJson(base.res, 405, 'method_not_allowed'); return true; }
  return false;
}

export function createDaemonServer(opts: DaemonServerOptions): DaemonServer {
  const startedAt = new Date().toISOString();
  const serverId = opts.serverId ?? randomUUID();
  const version = opts.version ?? readDaemonPackageVersion();
  const userHome = opts.userHome ?? os.homedir();
  const bindHost = opts.host ?? '127.0.0.1';
  const allowRemoteAdmin = opts.allowRemoteAdmin ?? process.env.AX_ALLOW_REMOTE_ADMIN === '1';
  let boundPort = opts.port ?? DEFAULT_DAEMON_PORT;

  const authRateLimiter = new SlidingWindowLimiter(opts.rateLimits?.authWindowMs ?? 60_000, opts.rateLimits?.authMaxFailures ?? 20);
  const pairRateLimiter = new SlidingWindowLimiter(opts.rateLimits?.pairWindowMs ?? 60_000, opts.rateLimits?.pairMaxAttempts ?? 20);
  const settingsStore = opts.settings ?? new DaemonSettingsStore({ file: path.join(path.dirname(opts.devices.file), 'settings.json'), defaultRelayUrl: opts.getRelayStatus?.().relayUrl });

  const baseExtraRoots = [...(opts.extraRoots ?? [])];
  const runtimeExtraRoots: string[] = [...baseExtraRoots];
  const syncWorkspaceRoot = (s: DaemonSettings) => {
    const next = [...baseExtraRoots];
    if (s.workspaceRoot) { const r = path.resolve(expandHomePath(s.workspaceRoot, userHome)); if (!next.includes(r)) next.push(r); }
    runtimeExtraRoots.splice(0, runtimeExtraRoots.length, ...next);
  };
  void settingsStore.read().then(syncWorkspaceRoot).catch(() => undefined);
  const offSettingsChange = settingsStore.onChange(syncWorkspaceRoot);

  const checkAllowedHost = (hostHeader: string | undefined): boolean => {
    const rs = opts.getRelayStatus?.(), cur = settingsStore.current();
    return isAllowedHostHeader(hostHeader, {
      bindHost,
      allowedHosts: [opts.publicUrl, rs?.publicUrl, cur.tailscaleUrl].map(extractUrlHost).filter(Boolean) as string[],
      relayHosts: [rs?.relayUrl, cur.relayUrl].map(extractUrlHost).filter(Boolean) as string[],
    });
  };
  const checkWsOriginAndHost = (req: http.IncomingMessage): boolean => {
    if (!checkAllowedHost(req.headers.host)) return false;
    if (!req.headers.origin) return true;
    try { const u = new URL(req.headers.origin); return (u.protocol === 'http:' || u.protocol === 'https:') && checkAllowedHost(u.host); } catch { return false; }
  };
  const detectTailscale = opts.detectTailscale ?? ((o?: { port?: number }) => detectTailscaleStatus({ port: o?.port ?? boundPort }));

  const buildSettingsPayload = async (settings: DaemonSettings) => {
    const tailscale = await detectTailscale({ port: boundPort });
    const rs = opts.getRelayStatus?.();
    const { geminiApiKey: savedKey, ...publicSettings } = settings;
    const hasEnvKey = Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || process.env.NANOBANANA_API_KEY?.trim());
    const hasSavedKey = Boolean(savedKey?.trim());
    const hasAgyImageGen = Boolean(detectAgyImageBin());
    return {
      settings: {
        ...publicSettings, hasAgyImageGen,
        imageGenEngine: hasAgyImageGen ? 'agy' : (hasSavedKey || hasEnvKey) ? 'api' : 'none',
        hasGeminiApiKey: hasSavedKey || hasEnvKey,
        geminiApiKeySource: hasSavedKey ? 'settings' : hasEnvKey ? 'env' : 'none',
        imageModel: settings.imageModel ?? 'gemini-nano-banana-3',
      },
      connection: {
        mode: settings.connectionMode,
        relay: { configured: Boolean(rs?.relayUrl ?? settings.relayUrl), connected: Boolean(rs?.connected), url: (rs?.relayUrl ? (rs.publicUrl ?? rs.relayUrl) : settings.relayUrl) ?? null, machineId: rs?.machineId ?? null },
        tailscale,
        localUrl: detectLocalLanUrl(bindHost, boundPort),
      },
    };
  };

  const activeStreams = new Set<http.ServerResponse>();
  const streamsByDevice = new Map<string, Set<http.ServerResponse>>();
  const webSessions = new Map<string, { caller: DaemonCaller; prefix: string; expiresAt: number }>();
  const openFiles = new Map<string, OpenedFileHandle>();

  const hasStreamCapacity = (deviceId: string) => activeStreams.size < MAX_DEV_STREAMS && (streamsByDevice.get(deviceId)?.size ?? 0) < MAX_DEV_STREAMS_PER_DEVICE;
  const setSseSocketOpts = (req: http.IncomingMessage, res: http.ServerResponse) => { req.setTimeout(0); res.setTimeout?.(0); req.socket?.setNoDelay?.(true); req.socket?.setKeepAlive?.(true, 15_000); };

  const trackStreamStart = (deviceId: string, res: http.ServerResponse): (() => void) => {
    activeStreams.add(res);
    let set = streamsByDevice.get(deviceId);
    if (!set) streamsByDevice.set(deviceId, (set = new Set()));
    set.add(res);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeStreams.delete(res);
      const cur = streamsByDevice.get(deviceId);
      if (cur) { cur.delete(res); if (!cur.size) streamsByDevice.delete(deviceId); }
    };
  };

  const revokeActiveConnections = (deviceId: string) => {
    for (const r of [...(streamsByDevice.get(deviceId) ?? [])]) { activeStreams.delete(r); try { r.end(); } catch { /* */ } try { r.destroy(); } catch { /* */ } }
    streamsByDevice.delete(deviceId);
    ptyBridge.closeDevice(deviceId);
    for (const [k, v] of webSessions) if (v.caller.deviceId === deviceId) webSessions.delete(k);
    for (const [k, v] of openFiles) if (v.deviceId === deviceId) openFiles.delete(k);
    opts.activity?.unregister(deviceId);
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

  const authenticateRequest = async (req: http.IncomingMessage, pathname: string): Promise<{ caller?: DaemonCaller; rateLimited?: boolean }> => {
    const ip = clientIpOf(req);
    if (authRateLimiter.isLimited(ip)) return { rateLimited: true };
    const bearer = extractBearer(req.headers.authorization);
    if (bearer) {
      if (opts.localToken && constantTimeEquals(bearer, opts.localToken)) return { caller: { deviceId: 'local', deviceName: os.hostname() || 'Local Mac', local: true } };
      const dev = await opts.devices.authenticate(bearer);
      if (dev && !dev.revokedAt && !isDeviceLocked(dev)) {
        const appVersion = typeof req.headers['x-app-version'] === 'string' ? req.headers['x-app-version'].trim().slice(0, 60) : undefined;
        const rawPlat = typeof req.headers['x-app-platform'] === 'string' ? req.headers['x-app-platform'].trim().toLowerCase() : undefined;
        void opts.devices.recordSuccess(dev.id, { appVersion, appPlatform: rawPlat === 'ios' || rawPlat === 'macos' ? rawPlat : undefined }).catch(() => undefined);
        return { caller: { deviceId: dev.id, deviceName: dev.name, local: false } };
      }
      authRateLimiter.record(ip);
      const failId = dev?.id ?? (await opts.devices.findDeviceForFailure(bearer, typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : undefined));
      if (failId) void opts.devices.recordFailure(failId).catch(() => undefined);
      return {};
    }
    const internalWebPrefix = webPrefixOf(pathname);
    if (internalWebPrefix) {
      const cid = cookieValue(req, WEB_COOKIE);
      const session = cid && /^[A-Za-z0-9_-]{20,64}$/.test(cid) ? webSessions.get(cid) : undefined;
      if (session) {
        if (session.expiresAt <= Date.now()) webSessions.delete(cid!);
        else if (session.prefix === `${parseForwardedPrefix(req)}${internalWebPrefix}`) {
          if (!session.caller.local) {
            const dev = await opts.devices.byId(session.caller.deviceId);
            if (!dev || dev.revokedAt || isDeviceLocked(dev)) { webSessions.delete(cid!); return {}; }
          }
          return { caller: session.caller };
        }
      }
    }
    authRateLimiter.record(ip);
    return {};
  };

  const ptyBridge = new PtyWebSocketBridge({
    authenticate: async (req) => (await authenticateRequest(req, new URL(req.url ?? '/', 'http://localhost').pathname)).caller,
    validateOrigin: checkWsOriginAndHost, userHome, extraRoots: runtimeExtraRoots, onLog: opts.onLog,
  });
  const offDeviceRevoke = opts.devices.onRevoke(revokeActiveConnections);

  const openDevSse = (req: http.IncomingMessage, res: http.ServerResponse, caller: DaemonCaller, attach: (write: (e: string, id: number | undefined, d: unknown) => void, end: () => void) => () => void): void => {
    if (!hasStreamCapacity(caller.deviceId)) return errJson(res, 429, 'too_many_streams');
    setSseSocketOpts(req, res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const release = trackStreamStart(caller.deviceId, res);
    let off: () => void = () => undefined, keep: ReturnType<typeof setInterval> | undefined, done = false;
    const cleanup = () => { if (done) return; done = true; if (keep) { clearInterval(keep); keep = undefined; } try { off(); } catch { /* */ } release(); };
    const end = () => { cleanup(); try { res.end(); } catch { /* */ } };
    const safeWrite = (chunk: string) => {
      if (done || res.writableEnded || res.destroyed) { cleanup(); return false; }
      try { res.write(chunk); return true; } catch { cleanup(); try { res.destroy(); } catch { /* */ } return false; }
    };
    res.on('close', cleanup).on('error', cleanup);
    req.on('close', cleanup);
    if (!safeWrite(': open\n\n')) return;
    const write = (e: string, id: number | undefined, d: unknown) => { safeWrite(`event: ${e}\n${id !== undefined && id > 0 ? `id: ${id}\n` : ''}data: ${JSON.stringify(d)}\n\n`); };
    try { off = attach(write, end); } catch { end(); return; }
    if (done) { try { off(); } catch { /* */ } return; }
    keep = setInterval(() => { safeWrite(': keepalive\n\n'); }, SSE_KEEPALIVE_MS);
    keep.unref?.();
  };

  const appRoutes: RouteDef[] = [
    [['GET'], 'status', ({ req, res, caller }) => {
      const serverInfo = { version, commit: 'open-source', committedAt: startedAt };
      const relay = opts.getRelayStatus?.(), effectivePublicUrl = relay?.publicUrl ?? opts.publicUrl;
      okJson(res, {
        protocol: DAEMON_PROTOCOL_VERSION,
        assistant: { name: 'Latte', language: 'ko', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' },
        serverId, lastSeq: opts.getLastSeq?.() ?? 0, serverTime: new Date().toISOString(),
        server: typeof req.headers['x-app-platform'] === 'string' ? serverInfo : 'ax-devstudio',
        serverInfo, local: caller.local, stopped: false,
        ...(effectivePublicUrl ? { publicUrl: effectivePublicUrl } : {}),
        ...(relay?.relayUrl ? { relayUrl: relay.relayUrl } : {}),
        ...(relay ? { relayConnected: relay.connected } : {}),
      });
    }],
    [['GET'], 'capabilities', ({ res, caller }) => {
      const features = ['devstudio', 'devorg', 'devprs', 'devissues', 'usage', 'models', 'pty', 'files', 'cli-updates', 'simulator', 'browser', 'settings', 'tailscale',
        ...(opts.push ? ['push'] : []), ...(opts.activity ? ['liveactivity'] : []), ...(opts.latteRouter ? ['latte', 'latte-ask', 'latte-attachments', 'read-sync'] : [])];
      okJson(res, {
        protocol: DAEMON_PROTOCOL_VERSION, server: 'ax-devstudio', local: caller.local, features,
        views: Object.entries(views).map(([name, v]) => ({ name, version: v.version, actions: v.actions ?? [] })),
        actions: Object.fromEntries(Object.entries(views).filter(([, v]) => v.actions?.length).map(([k, v]) => [k, v.actions!])),
        channels: opts.latteRouter ? [{ id: '', label: 'Latte' }] : [],
      });
    }],
    [['GET'], 'me', async ({ res, caller }) => {
      const dev = caller.local ? undefined : await opts.devices.byId(caller.deviceId);
      okJson(res, { deviceId: caller.deviceId, name: caller.deviceName, rotatedAt: dev?.rotatedAt ?? startedAt, createdAt: dev?.createdAt ?? startedAt, local: caller.local });
    }],
    [['POST'], 'rotate', async ({ res, caller }) => {
      if (caller.local) return okJson(res, { local: true });
      const token = await opts.devices.rotate(caller.deviceId);
      if (!token) return errJson(res, 401, 'unauthorized');
      opts.telemetry.recordAudit(caller.deviceId, 'device.rotate', caller.deviceId);
      okJson(res, { token });
    }],
    [['POST'], 'unpair', async ({ res, caller }) => {
      if (caller.local) return okJson(res, { local: true });
      await opts.devices.revoke(caller.deviceId);
      revokeActiveConnections(caller.deviceId);
      opts.telemetry.recordAudit(caller.deviceId, 'device.unpair', caller.deviceId);
      okJson(res);
    }],
    [['GET', 'POST'], 'settings', async ({ req, res, method, caller }) => {
      if (method === 'GET') return okJson(res, { data: await buildSettingsPayload(await settingsStore.read()) });
      const body = await readJsonBody(req, res, 16 * 1024);
      if (!body) return;
      if (!caller.local && !allowRemoteAdmin && ('relayUrl' in body || 'geminiApiKey' in body)) {
        return errJson(res, 403, 'local_only', 'Sensitive settings (relayUrl, geminiApiKey) can only be updated from the local host.');
      }
      const updated = await settingsStore.update(body);
      opts.telemetry.recordAudit(caller.deviceId, 'settings.update', 'daemon', { connectionMode: updated.connectionMode });
      okJson(res, { data: await buildSettingsPayload(updated) });
    }],
    [['POST'], /^(?:pairing\/create|pair\/create|pair)$/, async ({ req, res, caller }) => {
      if (!caller.local) return errJson(res, 403, 'local_only');
      const body = await readJsonBody(req, res, 8 * 1024);
      if (!body) return;
      const cur = await settingsStore.read();
      let mode: ConnectionMode = cur.connectionMode;
      if (body.mode !== undefined) {
        if (!isConnectionMode(body.mode)) return errJson(res, 400, 'invalid_mode', 'mode must be one of: relay, tailscale, local.');
        mode = body.mode;
      }
      let resolved = typeof body.baseUrl === 'string' ? validatePairingBaseUrl(body.baseUrl) : undefined;
      if (!resolved) {
        if (mode === 'tailscale') {
          const ts = await detectTailscale({ port: boundPort });
          resolved = cur.tailscaleUrl || ts.suggestedHttpsUrl || ts.suggestedHttpUrl || detectLocalLanUrl(bindHost, boundPort);
        } else if (mode === 'relay') {
          const rs = opts.getRelayStatus?.();
          resolved = (rs?.relayUrl ? rs.publicUrl : undefined) || opts.publicUrl || cur.relayUrl || rs?.relayUrl || detectLocalLanUrl(bindHost, boundPort);
        } else resolved = detectLocalLanUrl(bindHost, boundPort);
      }
      const baseUrl = resolved.replace(/\/+$/, '');
      const pairing = await opts.devices.createPairing({ name: optTrim(body.name) ?? 'Apple Device', platform: body.platform === 'macos' || body.platform === 'android' ? body.platform : 'ios', baseUrl });
      const pairUrl = new URL('axstudio://pair');
      pairUrl.searchParams.set('u', baseUrl); pairUrl.searchParams.set('n', pairing.nonce); pairUrl.searchParams.set('c', pairing.code);
      okJson(res, { mode, pairUrl: pairUrl.toString(), baseUrl, nonce: pairing.nonce, code: pairing.code, expiresAt: pairing.expiresAt });
    }],
    [['GET'], 'doctor', async ({ res, url, caller }) => {
      if (!caller.local) return errJson(res, 403, 'local_only');
      okJson(res, {
        report: await runDoctor({
          axHome: path.dirname(opts.devices.file),
          userHome: opts.userHome,
          hub: opts.hub,
          scanSessions: url.searchParams.get('scan') !== '0',
        }),
      });
    }],
    [['GET'], 'cli-tools', async ({ res, url }) => okJson(res, { data: await checkCliUpdates({ fresh: url.searchParams.get('fresh') === '1', userHome: opts.userHome }) })],
    [['POST'], 'cli-tools/update', async ({ req, res, caller }) => {
      if (!caller.local && !allowRemoteAdmin) return errJson(res, 403, 'local_only');
      const body = await readJsonBody(req, res, 8 * 1024);
      if (!body) return;
      const toolRaw = (optTrim(body.tool) ?? 'all').toLowerCase();
      if (toolRaw === 'all') {
        const results = await updateAllCliTools({ onlyOutdated: body.onlyOutdated !== false, userHome: opts.userHome });
        opts.telemetry.recordAudit(caller.deviceId, 'cli.update_all', 'all', { count: results.length });
        return okJson(res, { data: { results } });
      }
      if (!MANAGED_CLI_IDS.includes(toolRaw as ManagedCliId)) return errJson(res, 400, 'unknown_tool', `지원하지 않는 CLI 도구예요: ${toolRaw}`);
      const result = await updateCliTool(toolRaw as ManagedCliId, { userHome: opts.userHome });
      opts.telemetry.recordAudit(caller.deviceId, 'cli.update', toolRaw, { ok: result.ok, beforeVersion: result.beforeVersion, afterVersion: result.afterVersion });
      okJson(res, { data: { result, results: [result] } });
    }],
    [['GET'], 'simulator/devices', async ({ res }) => okJson(res, { data: await (opts.simulatorOps?.listSimulators ?? listSimulators)() })],
    [['POST'], 'simulator/boot', async ({ req, res }) => {
      const body = await readJsonBody(req, res, 8 * 1024);
      if (!body) return;
      const udid = optTrim(body.udid);
      if (udid && !UDID_RE.test(udid)) return errJson(res, 400, 'invalid_udid', '유효한 시뮬레이터 UDID가 아니에요.');
      const data = await (opts.simulatorOps?.bootSimulator ?? bootSimulator)(udid, { openApp: body.openApp === true });
      data.ok ? okJson(res, { data }) : errJson(res, 503, 'simulator_unavailable', data.error ?? '시뮬레이터를 부팅하지 못했어요.', { data });
    }],
    [['GET'], 'simulator/screenshot', async ({ res, url }) => {
      const udid = url.searchParams.get('udid')?.trim() || undefined;
      if (udid && !isValidSimulatorTarget(udid)) return errJson(res, 400, 'invalid_udid', '유효한 시뮬레이터 UDID가 아니에요.');
      const data = await (opts.simulatorOps?.captureSimulatorScreenshot ?? captureSimulatorScreenshot)(udid);
      if (!data.ok || !data.base64) return errJson(res, 503, 'simulator_unavailable', data.error ?? '시뮬레이터 스크린샷을 캡처하지 못했어요.');
      if (url.searchParams.get('format')?.trim().toLowerCase() === 'json') return okJson(res, { data });
      sendBin(res, Buffer.from(data.base64, 'base64'), 'image/png');
    }],
    [['POST'], 'simulator/open-url', async ({ req, res }) => {
      const body = await readJsonBody(req, res, 8 * 1024);
      if (!body) return;
      const checkedUrl = validateSimulatorUrl(optTrim(body.url) ?? '');
      if (!checkedUrl.ok) return errJson(res, 400, 'invalid_url', checkedUrl.error);
      const udid = optTrim(body.udid);
      if (udid && !isValidSimulatorTarget(udid)) return errJson(res, 400, 'invalid_udid', '유효한 시뮬레이터 UDID가 아니에요.');
      const data = await (opts.simulatorOps?.openSimulatorUrl ?? openSimulatorUrl)(checkedUrl.url, udid);
      data.ok ? okJson(res, { data }) : errJson(res, 503, 'simulator_unavailable', data.error ?? '시뮬레이터에서 URL을 열지 못했어요.', { data });
    }],
    [['GET'], 'browser/status', ({ res }) => okJson(res, { data: (opts.browserQaOps?.detectBrowserEngines ?? (() => detectBrowserEngines({ userHome })))() })],
    [['POST'], 'browser/qa', async ({ req, res }) => {
      const body = await readJsonBody(req, res, 16 * 1024);
      if (!body) return;
      const checkedUrl = validateBrowserQaUrl(optTrim(body.url) ?? '');
      if (!checkedUrl.ok) return errJson(res, 400, 'invalid_url', checkedUrl.error);
      let screenshotPath: string | undefined;
      const rawShot = optTrim(body.screenshotPath);
      if (rawShot) {
        const resolved = path.resolve(rawShot);
        if (!isAllowedRepoPath(path.dirname(resolved), userHome, runtimeExtraRoots) || isBlockedSecretPath(path.basename(resolved), resolved)) {
          return errJson(res, 403, 'forbidden_path', '허용된 작업 공간 안의 안전한 경로에만 스크린샷을 저장할 수 있어요.');
        }
        screenshotPath = resolved;
      }
      const rawEngine = optTrim(body.engine);
      const engine = rawEngine === 'aside' || rawEngine === 'chromium' || rawEngine === 'auto' ? rawEngine : undefined;
      const qaInput: BrowserQaInput = {
        url: checkedUrl.url,
        ...(screenshotPath ? { screenshotPath } : {}),
        ...(typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? { waitMs: body.waitMs } : {}),
        ...(optTrim(body.checkSelector) ? { checkSelector: optTrim(body.checkSelector) } : {}),
        ...(engine ? { engine } : {}),
      };
      const data = await (opts.browserQaOps?.runBrowserQa ?? ((input) => runBrowserQa(input, { userHome })))(qaInput);
      data.ok ? okJson(res, { data }) : errJson(res, 502, 'browser_qa_failed', data.error ?? '브라우저 QA 검증에 실패했어요.', { data });
    }],
    [['POST'], 'push/register', async ({ req, res, caller }) => {
      if (caller.local) return okJson(res, { local: true });
      const body = await readJsonBody(req, res, 16 * 1024);
      if (!body) return;
      const token = optTrim(body.token) ?? '', topic = optTrim(body.topic) ?? '';
      const environment = body.environment === 'development' || body.environment === 'production' ? body.environment : null;
      if (!HEX_TOKEN_RE.test(token) || !environment || !topic || topic.length > 255) return errJson(res, 400, 'shape');
      await opts.devices.registerPush(caller.deviceId, { token, environment, topic });
      okJson(res);
    }],
    [['POST'], 'push/test', async ({ res, caller }) => {
      if (caller.local) return okJson(res, { local: true });
      if (!opts.push) return errJson(res, 404, 'push_disabled');
      const dev = await opts.devices.byId(caller.deviceId);
      if (!dev?.push) return errJson(res, 409, 'no_push');
      const r = await opts.push.sendAlert({ token: dev.push.token, environment: dev.push.environment, topic: dev.push.topic, category: 'AX_OPEN', alert: { title: 'AX Dev Studio', body: 'Push notifications are connected.' } }, dev.id);
      sendJson(res, 200, { ok: r.ok, status: r.status, ...(r.reason ? { reason: r.reason } : {}) });
    }],
    [['POST'], /^dev\/activity(?:\/end)?$/, async ({ req, res, rest, caller }) => {
      if (!opts.activity || caller.local) return errJson(res, 404, 'not_found');
      const body = await readJsonBody(req, res, 8 * 1024, 'shape');
      if (!body) return;
      const sessionId = optTrim(body.sessionId) ?? '';
      if (rest === 'dev/activity/end') { opts.activity.unregister(caller.deviceId, sessionId || undefined); return okJson(res); }
      const token = optTrim(body.token) ?? '';
      if (!sessionId || sessionId.length > 200 || !HEX_TOKEN_RE.test(token)) return errJson(res, 400, 'shape');
      const ok = await opts.activity.register(caller.deviceId, {
        sessionId, token,
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.vendor === 'string' ? { vendor: body.vendor } : {}),
        ...(typeof body.startedAt === 'number' ? { startedAt: body.startedAt } : {}),
      });
      ok ? okJson(res) : errJson(res, 409, 'no_push');
    }],
    [['GET'], 'dev/stream', async ({ req, res, url, caller }) => {
      const session = url.searchParams.get('session')?.trim();
      if (session) {
        if (session.length > 200) return errJson(res, 400, 'shape');
        const rawLast = req.headers['last-event-id'];
        const last = typeof rawLast === 'string' && /^\d{1,12}$/.test(rawLast) ? Number(rawLast) : undefined;
        const relay = (w: (e: string, id: number | undefined, d: unknown) => void) => (ev: SeqEvent) => w(ev.event.type, ev.seq, ev.event.data);
        if (last === undefined) {
          const d = await opts.hub.detail(session, { limit: 2, peek: true }).catch(() => null);
          return openDevSse(req, res, caller, (write, end) => {
            if (d) {
              write('status', undefined, { sessionId: d.id, status: d.status });
              const running = d.turns.find((t) => t.status === 'running');
              if (running) write('turn', undefined, { sessionId: d.id, turn: running });
            }
            return opts.hub.subscribe(session, d?.streamSeq, relay(write), end);
          });
        }
        return openDevSse(req, res, caller, (write, end) => opts.hub.subscribe(session, last, relay(write), end));
      }
      const includeHeadless = url.searchParams.get('headless') === '1' || url.searchParams.get('internal') === '1';
      openDevSse(req, res, caller, (write, end) => {
        for (const reading of opts.hub.latestRateLimits()) if (!isOpenCodeStatsReading(reading)) write('rate_limit', undefined, { reading });
        const offSum = opts.hub.subscribeSummaries((s) => write('session', undefined, { session: s }), end, includeHeadless ? { headless: true } : undefined);
        const offRl = opts.hub.subscribeRateLimits((reading) => { if (!isOpenCodeStatsReading(reading)) write('rate_limit', undefined, { reading }); }, end);
        return () => { offSum(); offRl(); };
      });
    }],
    [['POST'], 'dev/attach', async ({ req, res }) => {
      const body = await readBody(req, MAX_ATTACH_BYTES);
      if (body === 'too_large') return sendTooLarge(req, res);
      const ct = /^[\w.+-]+\/[\w.+-]+/.exec(String(req.headers['content-type'] ?? '').trim())?.[0]?.toLowerCase() ?? 'application/octet-stream';
      let name = String(req.headers['x-file-name'] ?? 'file');
      try { name = decodeURIComponent(name); } catch { /* raw */ }
      okJson(res, await opts.hub.attachPut(body, ct, name));
    }],
    [['GET'], /^dev\/attach\/(?:([^/]+)\/)?([^/]+)$/, async ({ res, match }) => {
      const [, host, id] = match!;
      if ((host && !HOST_ID_RE.test(host)) || !/^[A-Za-z0-9_-]{16,40}$/.test(id!)) return errJson(res, 404, 'not_found');
      const f = await opts.hub.attachGet(host, id!);
      if (!f) return errJson(res, 404, 'not_found');
      sendBin(res, f.bytes, /^[\w.+-]+\/[\w.+-]+$/.test(f.contentType) ? f.contentType : 'application/octet-stream', {
        'Cache-Control': 'private, max-age=3600',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      });
    }],
    [['GET'], 'dev/preview', async ({ res }) => okJson(res, await opts.hub.preview())],
    [['GET'], /^dev\/preview\/sim\/([a-z0-9][a-z0-9-]{0,30})\/([0-9A-Fa-f-]{36})\.jpg$/, async ({ res, match }) => {
      if (!UDID_RE.test(match![2]!)) return errJson(res, 404, 'not_found');
      sendBin(res, await opts.hub.simShot(match![1]!, match![2]!), 'image/jpeg');
    }],
    [['POST'], /^dev\/preview\/sim\/([a-z0-9][a-z0-9-]{0,30})\/([0-9A-Fa-f-]{36})\/open$/, async ({ req, res, match }) => {
      const body = await readJsonBody(req, res, 8 * 1024);
      if (!body) return;
      await opts.hub.simOpen(match![1]!, match![2]!, String(body.url ?? ''));
      okJson(res);
    }],
    [WEB_PROXY_METHODS, /^dev\/web\/([a-z0-9][a-z0-9-]{0,30})\/(\d{4,5})(\/.*)?$/, async ({ req, res, method, url, caller, match }) => {
      const host = match![1]!, port = Number(match![2]);
      if (!validProxyPort(port)) return errJson(res, 400, 'port');
      const externalWebPrefix = `${parseForwardedPrefix(req)}${APP_PREFIX}dev/web/${host}/${port}/`;
      const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, MAX_PROXY_REQ);
      if (body === 'too_large') return sendTooLarge(req, res);
      const out = await opts.hub.web(host, { method, port, path: `${match![3] ?? '/'}${url.search}`, headers: req.headers, body }, externalWebPrefix);
      const headers: Record<string, string | string[]> = { ...out.headers, 'Content-Length': String(out.body.length) };
      if (req.headers.authorization) {
        const now = Date.now();
        for (const [k, v] of webSessions) if (v.expiresAt <= now) webSessions.delete(k);
        while (webSessions.size >= 200) webSessions.delete(webSessions.keys().next().value as string);
        const cookieId = randomBytes(24).toString('base64url');
        webSessions.set(cookieId, { caller, prefix: externalWebPrefix, expiresAt: now + WEB_COOKIE_TTL_MS });
        headers['Set-Cookie'] = `${WEB_COOKIE}=${cookieId}; Path=${externalWebPrefix}; HttpOnly; SameSite=Lax; Max-Age=3600${isHttpsRequest(req) ? '; Secure' : ''}`;
      }
      res.writeHead(out.status, headers);
      res.end(method === 'HEAD' ? undefined : out.body);
    }],
    [['GET'], 'files/read', async ({ res, url }) => {
      const rawPath = url.searchParams.get('path')?.trim() ?? '';
      if (!rawPath) return errJson(res, 400, 'path_required');
      const expanded = rawPath.startsWith('~/') ? path.join(userHome, rawPath.slice(2)) : rawPath;
      if (!path.isAbsolute(expanded)) return errJson(res, 400, 'absolute_path_required');
      const absPath = path.resolve(expanded), studioDataDir = path.dirname(opts.devices.file);
      const mediaRoots = [
        path.join(studioDataDir, 'dev-studio', 'generated'),
        path.join(studioDataDir, 'dev-studio', 'screenshots'),
      ];
      const file = await safeReadRepoFile(path.dirname(absPath), path.basename(absPath), {
        userHome,
        extraRoots: [...runtimeExtraRoots, ...mediaRoots],
        allowSecretPrefixRoots: mediaRoots,
        maxBytes: FILE_VIEWER_MAX_BYTES,
      });
      sendBin(res, file.bytes, guessContentType(file.name), { 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    }],
    [['GET'], /^files\/([^/]+)$/, async ({ res, caller, match }) => {
      const token = match![1]!;
      if (!/^mac_[A-Za-z0-9_-]{12,64}$/.test(token)) return errJson(res, 404, 'not_found');
      const handle = openFiles.get(token);
      if (!handle || handle.expiresAt <= Date.now()) { if (handle) openFiles.delete(token); return errJson(res, 404, 'not_found'); }
      if (handle.deviceId !== caller.deviceId && !(handle.local && caller.local)) return errJson(res, 403, 'forbidden');
      const file = await safeReadRepoFile(handle.repoRoot, handle.relPath, { userHome, extraRoots: runtimeExtraRoots, maxBytes: FILE_VIEWER_MAX_BYTES });
      sendBin(res, file.bytes, handle.contentType, { 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    }],
  ];

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    req.setTimeout(HTTP_REQUEST_TIMEOUT_MS, () => {
      if (!res.headersSent && !req.complete) sendRequestTimeout(req, res);
    });
    if (!checkAllowedHost(req.headers.host)) return errJson(res, 403, 'invalid_host');

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/m/health') return method === 'GET' ? okJson(res, { server: 'ax-devstudio', version, serverId, startedAt }) : errJson(res, 405, 'method_not_allowed');

    const pairMatch = PAIR_PATH.exec(pathname);
    if (pairMatch) {
      if (method !== 'POST') return errJson(res, 405, 'method_not_allowed');
      if (pairRateLimiter.record(clientIpOf(req)).limited) return errJson(res, 429, 'rate_limited', undefined, undefined, { 'Retry-After': '60' });
      const raw = await readBody(req, 4 * 1024);
      if (raw === 'too_large') return sendTooLarge(req, res);
      let code = '';
      try { const p = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>; if (p && typeof p === 'object' && !Array.isArray(p)) code = String(p.code ?? '').trim(); } catch { /* */ }
      const result = await opts.devices.exchange(pairMatch[1]!, code);
      if (result.status === 'wrong') return errJson(res, 403, 'wrong', undefined, { attemptsLeft: result.attemptsLeft });
      if (result.status !== 'ok') return errJson(res, 410, result.status);
      opts.telemetry.recordAudit('pairing', 'device.paired', result.device.id, { name: result.device.name, platform: result.device.platform });
      return okJson(res, { deviceId: result.device.id, deviceName: result.device.name, baseUrl: result.pairingBaseUrl ?? opts.publicUrl ?? `http://${bindHost}:${boundPort}`, token: result.token });
    }

    if (!pathname.startsWith(APP_PREFIX)) return errJson(res, 404, 'not_found');
    const auth = await authenticateRequest(req, pathname);
    if (auth.rateLimited) return errJson(res, 429, 'rate_limited', undefined, undefined, { 'Retry-After': '60' });
    if (!auth.caller) return errJson(res, 401, 'unauthorized');

    const rest = pathname.slice(APP_PREFIX.length);
    if (await dispatchRoutes(appRoutes, { req, res, method, url, rest, caller: auth.caller })) return;
    if (rest.startsWith('dev/web/')) return errJson(res, 404, 'not_found');

    if (rest.startsWith('views/')) {
      const parts = rest.slice('views/'.length).split('/').filter(Boolean);
      const view = parts[0] ? views[parts[0]] : undefined;
      if (view) {
        if (parts.length === 1 && method === 'GET') return okJson(res, { data: await view.read(url.searchParams, auth.caller) });
        if (parts.length === 2 && method === 'POST' && view.act) {
          let action: string;
          try { action = decodeURIComponent(parts[1]!); } catch { return errJson(res, 400, 'invalid_path'); }
          const body = await readJsonBody(req, res, MAX_JSON_BODY);
          if (!body) return;
          return okJson(res, { data: await view.act(action, body, auth.caller) });
        }
        return errJson(res, 405, 'method_not_allowed');
      }
    }

    if (opts.latteRouter) {
      let releaseLatteStream: (() => void) | undefined;
      if (rest === 'stream' && method === 'GET') {
        if (!hasStreamCapacity(auth.caller.deviceId)) return errJson(res, 429, 'too_many_streams');
        setSseSocketOpts(req, res);
        releaseLatteStream = trackStreamStart(auth.caller.deviceId, res);
        res.on('close', releaseLatteStream).on('error', releaseLatteStream);
      }
      if (await opts.latteRouter(req, res)) return;
      releaseLatteStream?.();
    }
    errJson(res, 404, 'not_found');
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (err instanceof DaemonHttpError) return errJson(res, err.status, err.code, err.easy);
      const rawStatus = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
      const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
      if (status >= 500) {
        const detail = err instanceof Error ? err.stack ?? err.message : String(err);
        if (opts.onLog) opts.onLog(`[daemon] unhandled ${status} error on ${req.method} ${req.url}: ${detail}`);
        else console.error(`[daemon] unhandled ${status} error:`, detail);
        return errJson(res, status, 'internal', 'Internal server error');
      }
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'bad_request';
      const easy = typeof (err as { easy?: unknown })?.easy === 'string' ? (err as { easy: string }).easy : err instanceof Error ? err.message : 'Request error';
      errJson(res, status, code, easy);
    });
  });

  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 100_000;
  server.requestTimeout = 0;
  server.on('upgrade', (req, socket, head) => { void ptyBridge.handleUpgrade(req, socket, head); });

  return {
    server, get port() { return boundPort; }, host: bindHost, serverId,
    hasActiveStream: (deviceId: string) => (streamsByDevice.get(deviceId)?.size ?? 0) > 0,
    listen(port = boundPort, host = bindHost): Promise<AddressInfo> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => { server.off('listening', onListening); reject(err); };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP address from daemon HTTP server'));
          boundPort = addr.port; resolve(addr);
        };
        server.once('error', onError).once('listening', onListening).listen(port, host);
      });
    },
    async close(): Promise<void> {
      offSettingsChange(); offDeviceRevoke(); ptyBridge.closeAll();
      for (const s of [...activeStreams]) { try { s.end(); } catch { /* */ } }
      activeStreams.clear(); streamsByDevice.clear(); webSessions.clear(); openFiles.clear();
      await new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
    },
  };
}
