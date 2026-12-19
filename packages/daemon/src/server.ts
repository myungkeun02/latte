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
const WEB_COOKIE = 'ax_web';
const WEB_COOKIE_TTL_MS = 3600_000;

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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | 'too_large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
      } else if (!over) {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(over ? 'too_large' : Buffer.concat(chunks)));
    req.on('error', reject);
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
  let boundPort = opts.port ?? DEFAULT_DAEMON_PORT;

  const settingsStore =
    opts.settings ??
    new DaemonSettingsStore({
      file: path.join(path.dirname(opts.devices.file), 'settings.json'),
      defaultRelayUrl: opts.getRelayStatus?.().relayUrl,
    });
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
  const streamsPerDevice = new Map<string, number>();
  const webSessions = new Map<string, { caller: DaemonCaller; prefix: string; expiresAt: number }>();
  const openFiles = new Map<string, OpenedFileHandle>();

  const trackStreamStart = (deviceId: string, res: http.ServerResponse): (() => void) => {
    activeStreams.add(res);
    streamsPerDevice.set(deviceId, (streamsPerDevice.get(deviceId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeStreams.delete(res);
      const left = (streamsPerDevice.get(deviceId) ?? 1) - 1;
      if (left > 0) streamsPerDevice.set(deviceId, left);
      else streamsPerDevice.delete(deviceId);
    };
  };

  const dropWebSessionsForDevice = (deviceId: string) => {
    for (const [k, v] of webSessions) if (v.caller.deviceId === deviceId) webSessions.delete(k);
  };

  const views: Record<string, DaemonView> = {
    devstudio: createDevStudioView(opts.hub, userHome),
    devorg: createDevOrgView(opts.devOrg),
    devprs: createDevPrsView(opts.hub),
    devissues: createDevIssuesView(opts.hub),
    usage: createUsageView(opts.hub, opts.telemetry),
    models: createModelsView(opts.hub, userHome),
    devices: createDevicesView(opts.devices),
    files: createFilesView({ userHome, extraRoots: opts.extraRoots, openTokens: openFiles }),
  };

  const authenticateRequest = async (req: http.IncomingMessage, pathname: string): Promise<DaemonCaller | undefined> => {
    const bearer = extractBearer(req.headers.authorization);
    if (bearer) {
      if (opts.localToken && constantTimeEquals(bearer, opts.localToken)) {
        return { deviceId: 'local', deviceName: os.hostname() || 'Local Mac', local: true };
      }
      const dev = await opts.devices.authenticate(bearer);
      if (dev && !dev.revokedAt && !isDeviceLocked(dev)) {
        const appVersion = typeof req.headers['x-app-version'] === 'string' ? req.headers['x-app-version'].trim().slice(0, 60) : undefined;
        const rawPlatform = typeof req.headers['x-app-platform'] === 'string' ? req.headers['x-app-platform'].trim().toLowerCase() : undefined;
        const appPlatform = rawPlatform === 'ios' || rawPlatform === 'macos' ? rawPlatform : undefined;
        void opts.devices.recordSuccess(dev.id, { appVersion, appPlatform }).catch(() => undefined);
        return { deviceId: dev.id, deviceName: dev.name, local: false };
      }
      return undefined;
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
                return undefined;
              }
            }
            return session.caller;
          }
        }
      }
    }
    return undefined;
  };

  const ptyBridge = new PtyWebSocketBridge({
    authenticate: (req) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      return authenticateRequest(req, url.pathname);
    },
    userHome,
    extraRoots: opts.extraRoots,
    onLog: opts.onLog,
  });

  const openDevSse = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: DaemonCaller,
    attach: (write: (event: string, id: number | undefined, data: unknown) => void, end: () => void) => () => void,
  ): void => {
    if (activeStreams.size >= MAX_DEV_STREAMS || (streamsPerDevice.get(caller.deviceId) ?? 0) >= MAX_DEV_STREAMS_PER_DEVICE) {
      sendJson(res, 429, { ok: false, error: 'too_many_streams' });
      return;
    }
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
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // 1. Unauthenticated health check
    if (pathname === '/m/health') {
      if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return sendJson(res, 200, { ok: true, server: 'ax-devstudio', version, serverId, startedAt });
    }

    // 2. Unauthenticated 6-digit pairing exchange
    const pairMatch = PAIR_PATH.exec(pathname);
    if (pairMatch) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      const raw = await readBody(req, 4 * 1024);
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
    const caller = await authenticateRequest(req, pathname);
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
      dropWebSessionsForDevice(caller.deviceId);
      opts.activity?.unregister(caller.deviceId);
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
        if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
        const parsed = raw.length ? parseJsonBody(raw) : { ok: true as const, value: {} as Record<string, unknown> };
        if (!parsed.ok) return sendJson(res, 400, { ok: false, error: 'json' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      const raw = await readBody(req, 8 * 1024);
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
          !isAllowedRepoPath(parentDir, userHome, opts.extraRoots ?? [])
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (body === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
      if (body === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
          ...(opts.extraRoots ?? []),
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
        extraRoots: opts.extraRoots,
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
          const action = decodeURIComponent(parts[1]!);
          const raw = await readBody(req, MAX_JSON_BODY);
          if (raw === 'too_large') return sendJson(res, 413, { ok: false, error: 'too_large' });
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
        if (activeStreams.size >= MAX_DEV_STREAMS || (streamsPerDevice.get(caller.deviceId) ?? 0) >= MAX_DEV_STREAMS_PER_DEVICE) {
          return sendJson(res, 429, { ok: false, error: 'too_many_streams' });
        }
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
      const status = typeof (err as { status?: unknown })?.status === 'number' ? ((err as { status: number }).status) : 500;
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'internal';
      const easy = typeof (err as { easy?: unknown })?.easy === 'string'
        ? (err as { easy: string }).easy
        : err instanceof Error
          ? err.message
          : 'Internal error';
      sendJson(res, status >= 400 && status < 600 ? status : 500, { ok: false, error: code, message: easy });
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
      return (streamsPerDevice.get(deviceId) ?? 0) > 0;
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
      ptyBridge.closeAll();
      for (const s of [...activeStreams]) {
        try {
          s.end();
        } catch {
          /* ignore */
        }
      }
      activeStreams.clear();
      streamsPerDevice.clear();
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
