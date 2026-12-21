import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import type { ApnsService } from './apns.js';
import type { RelayPushConfig } from './config.js';
import { handlePushSendHttp } from './push-routes.js';
import { isValidMachineId, type RelayMachineRegistry } from './registry.js';
import {
  constantTimeStringEqual,
  extractBearerToken,
  extractClientIp,
  isPairingEndpoint,
  isRequestFromTrustedProxy,
  type RelayLogger,
  type RelaySecurityGuards,
} from './security.js';
import type { TunnelManager } from './tunnel.js';

export type ResolvedRoute =
  | { kind: 'health'; path: '/healthz' | '/readyz' }
  | { kind: 'metrics' }
  | { kind: 'machine_register' }
  | { kind: 'machine_delete'; machineId: string }
  | { kind: 'machine_rotate_secret'; machineId: string }
  | { kind: 'push_send' }
  | { kind: 'tunnel_connect' }
  | { kind: 'federation'; targetMachineId: string; targetPath: string }
  | {
      kind: 'machine_proxy';
      mode: 'subdomain' | 'path_prefix';
      machineId: string;
      targetPath: string;
      forwardedPrefix?: string;
    }
  | { kind: 'not_found' };

const RegisterMachineBodySchema = z.object({
  machineId: z.string().min(2).max(63).optional(),
  machineSecret: z.string().min(16).max(256).optional(),
  accountId: z.string().min(1).max(128).optional(),
  label: z.string().min(1).max(128).optional(),
});

const RotateSecretBodySchema = z.object({
  machineSecret: z.string().min(16).max(256).optional(),
});

export interface RouterDeps {
  config: RelayPushConfig;
  registry: RelayMachineRegistry;
  tunnelManager: TunnelManager;
  apns: ApnsService;
  security: RelaySecurityGuards;
  log: RelayLogger;
  startedAt: number;
  isShuttingDown?: () => boolean;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeUpgradeError(
  socket: Duplex,
  status: number,
  text: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (socket.destroyed) return;
  const payload = JSON.stringify(body);
  const extra = extraHeaders
    ? Object.entries(extraHeaders)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('')
    : '';
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\n` +
      `Content-Type: application/json; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      extra +
      `Connection: close\r\n\r\n` +
      payload,
  );
  socket.destroy();
}

function singleHeader(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val) && val[0]) return val[0].trim();
  return undefined;
}

function stripPort(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end !== -1 ? trimmed.slice(1, end) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed;
}

export function extractSubdomainMachineId(hostHeader: string | undefined, relayBaseDomain: string): string | undefined {
  if (!hostHeader) return undefined;
  const hostname = stripPort(hostHeader);
  const base = stripPort(relayBaseDomain);
  if (!base || hostname === base) return undefined;
  const suffix = `.${base}`;
  if (!hostname.endsWith(suffix)) return undefined;
  const label = hostname.slice(0, -suffix.length);
  if (!label || label.includes('.')) return undefined;
  return isValidMachineId(label) ? label : undefined;
}

export function resolveRequestProto(req: http.IncomingMessage, config: RelayPushConfig): 'http' | 'https' {
  if (config.forceHttpsProto) return 'https';
  if (isRequestFromTrustedProxy(req, config.trustProxy, config.trustedProxies)) {
    const xfp = singleHeader(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
    if (xfp === 'https') return 'https';
    if (xfp === 'http') return 'http';
  }
  if ('encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted)) {
    return 'https';
  }
  return 'http';
}

export function resolveEffectiveHost(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = [],
): string | undefined {
  if (isRequestFromTrustedProxy(req, trustProxy, trustedProxies)) {
    const xfh = singleHeader(req.headers['x-forwarded-host'])?.split(',')[0]?.trim();
    if (xfh) return xfh;
  }
  return singleHeader(req.headers.host);
}

/**
 * Classifies an incoming HTTP or WebSocket upgrade request into control-plane routes,
 * per-machine subdomain proxy routes, `/r/<machineId>` fallback routes, or federation routes.
 */
export function resolveRoute(req: http.IncomingMessage, config: RelayPushConfig): ResolvedRoute {
  const rawUrl = req.url ?? '/';
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const query = qIdx === -1 ? '' : rawUrl.slice(qIdx);

  const effectiveHost = resolveEffectiveHost(req, config.trustProxy, config.trustedProxies);
  const subdomainMachineId = extractSubdomainMachineId(effectiveHost, config.relayBaseDomain);

  // Per-machine subdomain mode: https://<machineId>.<relayBaseDomain>/m/v1/app/...
  // Preserves exact path verbatim for WKWebView cookies, <base href>, and DevWeb isolation!
  if (subdomainMachineId) {
    return {
      kind: 'machine_proxy',
      mode: 'subdomain',
      machineId: subdomainMachineId,
      targetPath: rawUrl,
    };
  }

  // Control-plane routes on the apex relay host
  if (pathname === '/healthz' || pathname === '/readyz') {
    return { kind: 'health', path: pathname };
  }
  if (pathname === '/v1/metrics') {
    return { kind: 'metrics' };
  }
  if (pathname === '/tunnel/connect') {
    return { kind: 'tunnel_connect' };
  }
  if (pathname === '/v1/machines/register') {
    return { kind: 'machine_register' };
  }
  const rotateMatch = /^\/v1\/machines\/([a-z0-9][a-z0-9-]{0,61}[a-z0-9])\/rotate-secret$/i.exec(pathname);
  if (rotateMatch) {
    const machineId = rotateMatch[1]!.toLowerCase();
    if (isValidMachineId(machineId)) {
      return { kind: 'machine_rotate_secret', machineId };
    }
  }
  const deleteMatch = /^\/v1\/machines\/([a-z0-9][a-z0-9-]{0,61}[a-z0-9])$/i.exec(pathname);
  if (deleteMatch) {
    const machineId = deleteMatch[1]!.toLowerCase();
    if (isValidMachineId(machineId)) {
      return { kind: 'machine_delete', machineId };
    }
  }
  if (pathname === '/v1/push/send') {
    return { kind: 'push_send' };
  }

  // Multi-Mac Federation relay: /v1/federation/<targetMachineId>/dev/v1/...
  const fedMatch = /^\/v1\/federation\/([a-z0-9][a-z0-9-]{0,61}[a-z0-9])(\/.*)?$/i.exec(pathname);
  if (fedMatch) {
    const targetMachineId = fedMatch[1]!.toLowerCase();
    if (isValidMachineId(targetMachineId)) {
      const restPath = fedMatch[2] && fedMatch[2].length > 0 ? fedMatch[2] : '/';
      return {
        kind: 'federation',
        targetMachineId,
        targetPath: `${restPath}${query}`,
      };
    }
  }

  // Local-dev / IP fallback mode: /r/<machineId>/m/...
  const fallbackMatch = /^\/r\/([a-z0-9][a-z0-9-]{0,61}[a-z0-9])(\/.*)?$/i.exec(pathname);
  if (fallbackMatch) {
    const machineId = fallbackMatch[1]!.toLowerCase();
    if (isValidMachineId(machineId)) {
      const restPath = fallbackMatch[2] && fallbackMatch[2].length > 0 ? fallbackMatch[2] : '/';
      return {
        kind: 'machine_proxy',
        mode: 'path_prefix',
        machineId,
        targetPath: `${restPath}${query}`,
        forwardedPrefix: `/r/${machineId}`,
      };
    }
  }

  return { kind: 'not_found' };
}

async function readSmallJsonBody(req: http.IncomingMessage, maxBytes = 16 * 1024): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        resolve({ ok: false, status: 413, error: 'payload_too_large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve({ ok: true, data: text ? JSON.parse(text) : {} });
      } catch {
        resolve({ ok: false, status: 400, error: 'invalid_json' });
      }
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      resolve({ ok: false, status: 400, error: 'body_read_error' });
    });
  });
}

async function handleMachineRegister(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  clientIp: string,
  deps: RouterDeps,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  if (!deps.config.allowOpenRegistration && !deps.config.registrationToken) {
    sendJson(res, 403, { ok: false, error: 'registration_disabled' });
    return;
  }

  const regRate = deps.security.registration.consume(clientIp);
  if (!regRate.allowed) {
    deps.log({
      level: 'warn',
      event: 'machine_register_rate_limited',
      status: 429,
    });
    sendJson(
      res,
      429,
      { ok: false, error: 'registration_rate_limited', retryAfterSec: regRate.retryAfterSec },
      { 'retry-after': String(regRate.retryAfterSec) },
    );
    return;
  }

  if (deps.config.registrationToken) {
    const provided =
      singleHeader(req.headers['x-registration-token']) ??
      extractBearerToken(req.headers.authorization);
    if (!constantTimeStringEqual(provided, deps.config.registrationToken)) {
      sendJson(res, 401, { ok: false, error: 'invalid_registration_token' });
      return;
    }
  }

  const body = await readSmallJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { ok: false, error: body.error });
    return;
  }

  const parsed = RegisterMachineBodySchema.safeParse(body.data);
  if (!parsed.success) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_registration_payload',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  try {
    const registered = deps.registry.register(parsed.data);
    const scheme = deps.config.publicScheme;
    const wsScheme = scheme === 'https' ? 'wss' : 'ws';
    const base = deps.config.relayBaseDomain;
    deps.log({ level: 'info', event: 'machine_registered', machineId: registered.machineId });
    sendJson(res, 201, {
      ok: true,
      ...registered,
      relayUrl: `${scheme}://${registered.machineId}.${base}`,
      fallbackUrl: `${scheme}://${base}/r/${registered.machineId}`,
      tunnelUrl: `${wsScheme}://${base}/tunnel/connect?machineId=${encodeURIComponent(registered.machineId)}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'registration_failed';
    const status = message.includes('already registered')
      ? 409
      : message.includes('capacity reached')
        ? 503
        : 400;
    sendJson(res, status, { ok: false, error: message });
  }
}

function authorizeMachineManagement(
  req: http.IncomingMessage,
  machineId: string,
  deps: RouterDeps,
): { authorized: boolean; isAdmin: boolean } {
  const regToken = deps.config.registrationToken;
  const providedRegToken =
    singleHeader(req.headers['x-registration-token']) ?? extractBearerToken(req.headers.authorization);
  if (regToken && constantTimeStringEqual(providedRegToken, regToken)) {
    return { authorized: true, isAdmin: true };
  }
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer && deps.registry.verify(machineId, bearer)) {
    return { authorized: true, isAdmin: false };
  }
  return { authorized: false, isAdmin: false };
}

function handleMachineDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  machineId: string,
  deps: RouterDeps,
): void {
  if (req.method !== 'DELETE') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const auth = authorizeMachineManagement(req, machineId, deps);
  if (!auth.authorized) {
    deps.log({ level: 'warn', event: 'machine_delete_auth_failed', machineId, status: 401 });
    sendJson(res, 401, { ok: false, error: 'invalid_credentials' });
    return;
  }

  const deleted = deps.registry.delete(machineId);
  if (!deleted) {
    sendJson(res, 404, { ok: false, error: 'machine_not_found' });
    return;
  }

  deps.tunnelManager.disconnectMachine(machineId, 'machine_deleted', 4003);
  deps.log({ level: 'info', event: 'machine_deleted', machineId });
  sendJson(res, 200, { ok: true, machineId, deleted: true });
}

async function handleMachineRotateSecret(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  machineId: string,
  deps: RouterDeps,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const auth = authorizeMachineManagement(req, machineId, deps);
  if (!auth.authorized) {
    deps.log({ level: 'warn', event: 'machine_rotate_secret_auth_failed', machineId, status: 401 });
    sendJson(res, 401, { ok: false, error: 'invalid_credentials' });
    return;
  }

  const body = await readSmallJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { ok: false, error: body.error });
    return;
  }
  const parsed = RotateSecretBodySchema.safeParse(body.data);
  if (!parsed.success) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_rotate_payload',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  try {
    const rotated = deps.registry.rotateSecret(machineId, parsed.data.machineSecret);
    if (!rotated) {
      sendJson(res, 404, { ok: false, error: 'machine_not_found' });
      return;
    }
    deps.tunnelManager.disconnectMachine(machineId, 'secret_rotated', 4002);
    deps.log({ level: 'info', event: 'machine_secret_rotated', machineId });
    sendJson(res, 200, { ok: true, ...rotated });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'rotate_failed';
    sendJson(res, 400, { ok: false, error: message });
  }
}

function handleMetricsRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: RouterDeps,
): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const expectedToken = deps.config.metricsToken ?? deps.config.registrationToken;
  if (!expectedToken) {
    sendJson(res, 403, { ok: false, error: 'metrics_disabled' });
    return;
  }

  const provided =
    singleHeader(req.headers['x-metrics-token']) ??
    extractBearerToken(req.headers.authorization);
  if (!constantTimeStringEqual(provided, expectedToken)) {
    sendJson(res, 401, { ok: false, error: 'invalid_metrics_token' });
    return;
  }

  const streams = deps.tunnelManager.activeStreamCounts();
  const storageError = deps.registry.getStorageError();
  sendJson(res, 200, {
    ok: true,
    service: '@ax-devstudio/relay-push',
    uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1_000),
    shuttingDown: deps.isShuttingDown?.() ?? false,
    storageHealthy: storageError === undefined,
    ...(storageError ? { storageError } : {}),
    connectedMachines: deps.tunnelManager.connectedMachineCount(),
    registeredMachines: deps.registry.size(),
    activeHttpStreams: streams.httpStreams,
    activeWsStreams: streams.wsStreams,
    apnsMode: deps.apns.mode,
    memoryRssBytes: process.memoryUsage().rss,
  });
}

function handleFederationRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  targetMachineId: string,
  targetPath: string,
  clientIp: string,
  deps: RouterDeps,
): void {
  const sourceMachineId =
    singleHeader(req.headers['x-relay-machine-id']) ?? singleHeader(req.headers['x-machine-id']);
  const explicitRelaySecret = singleHeader(req.headers['x-relay-machine-secret']);
  const sourceSecret = explicitRelaySecret
    ? extractBearerToken(explicitRelaySecret) ?? explicitRelaySecret
    : extractBearerToken(req.headers.authorization);

  if (!sourceMachineId || !sourceSecret || !deps.registry.verify(sourceMachineId, sourceSecret)) {
    deps.log({ level: 'warn', event: 'federation_auth_failed', machineId: targetMachineId });
    sendJson(res, 401, { ok: false, error: 'invalid_federation_credentials' });
    return;
  }

  if (!deps.registry.canFederate(sourceMachineId, targetMachineId)) {
    deps.log({
      level: 'warn',
      event: 'federation_forbidden',
      machineId: targetMachineId,
      reason: 'account_mismatch',
    });
    sendJson(res, 403, { ok: false, error: 'federation_forbidden' });
    return;
  }

  const machineRate = deps.security.perMachine.consume(`fed:${targetMachineId}`);
  if (!machineRate.allowed) {
    sendJson(
      res,
      429,
      { ok: false, error: 'rate_limited', retryAfterSec: machineRate.retryAfterSec },
      { 'retry-after': String(machineRate.retryAfterSec) },
    );
    return;
  }

  // Strip relay-only federation auth header so it never leaks to the target DevNode
  delete req.headers['x-relay-machine-secret'];

  const forwardedProto = resolveRequestProto(req, deps.config);
  const forwardedHost = resolveEffectiveHost(req, deps.config.trustProxy, deps.config.trustedProxies);

  deps.log({
    level: 'info',
    event: 'federation_proxy',
    machineId: targetMachineId,
    method: req.method,
    path: targetPath,
  });

  deps.tunnelManager.proxyHttpRequest(targetMachineId, req, res, {
    targetPath,
    forwardedProto,
    forwardedHost,
    forwardedFor: clientIp,
  });
}

export async function routeHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: RouterDeps,
): Promise<void> {
  const clientIp = extractClientIp(req, deps.config.trustProxy, deps.config.trustedProxies);
  const route = resolveRoute(req, deps.config);

  if (route.kind === 'health') {
    if (route.path === '/healthz') {
      sendJson(res, 200, { ok: true, status: 'ok' });
      return;
    }
    const shuttingDown = deps.isShuttingDown?.() ?? false;
    const storageError = deps.registry.getStorageError();
    if (shuttingDown || storageError) {
      sendJson(res, 503, {
        ok: false,
        status: 'not_ready',
        shuttingDown,
        ...(storageError ? { storageError } : {}),
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      status: 'ready',
      service: '@ax-devstudio/relay-push',
      uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1_000),
      apnsMode: deps.apns.mode,
    });
    return;
  }

  // General per-IP rate limit across non-health routes
  const ipRate = deps.security.perIp.consume(clientIp);
  if (!ipRate.allowed) {
    sendJson(
      res,
      429,
      { ok: false, error: 'rate_limited', retryAfterSec: ipRate.retryAfterSec },
      { 'retry-after': String(ipRate.retryAfterSec) },
    );
    return;
  }

  switch (route.kind) {
    case 'metrics':
      handleMetricsRequest(req, res, deps);
      return;

    case 'machine_register':
      await handleMachineRegister(req, res, clientIp, deps);
      return;

    case 'machine_delete':
      handleMachineDelete(req, res, route.machineId, deps);
      return;

    case 'machine_rotate_secret':
      await handleMachineRotateSecret(req, res, route.machineId, deps);
      return;

    case 'push_send':
      await handlePushSendHttp(req, res, {
        apns: deps.apns,
        registry: deps.registry,
        security: deps.security,
        log: deps.log,
      });
      return;

    case 'tunnel_connect':
      sendJson(res, 426, { ok: false, error: 'websocket_upgrade_required' });
      return;

    case 'federation':
      handleFederationRequest(req, res, route.targetMachineId, route.targetPath, clientIp, deps);
      return;

    case 'machine_proxy': {
      const machineRate = deps.security.perMachine.consume(route.machineId);
      if (!machineRate.allowed) {
        sendJson(
          res,
          429,
          { ok: false, error: 'machine_rate_limited', retryAfterSec: machineRate.retryAfterSec },
          { 'retry-after': String(machineRate.retryAfterSec) },
        );
        return;
      }

      const isPairing = req.method === 'POST' && isPairingEndpoint(route.targetPath);
      if (isPairing) {
        const pairingCheck = deps.security.pairing.checkBeforeRequest(clientIp);
        if (pairingCheck.status === 'locked') {
          deps.log({
            level: 'warn',
            event: 'pairing_locked',
            machineId: route.machineId,
            status: 423,
          });
          sendJson(
            res,
            423,
            {
              ok: false,
              error: 'pairing_locked',
              retryAfterSec: pairingCheck.retryAfterSec,
            },
            { 'retry-after': String(pairingCheck.retryAfterSec) },
          );
          return;
        }
        if (pairingCheck.status === 'rate_limited') {
          deps.log({
            level: 'warn',
            event: 'pairing_rate_limited',
            machineId: route.machineId,
            status: 429,
          });
          sendJson(
            res,
            429,
            {
              ok: false,
              error: 'pairing_rate_limited',
              retryAfterSec: pairingCheck.retryAfterSec,
            },
            { 'retry-after': String(pairingCheck.retryAfterSec) },
          );
          return;
        }
      }

      const forwardedProto = resolveRequestProto(req, deps.config);
      const forwardedHost = resolveEffectiveHost(req, deps.config.trustProxy, deps.config.trustedProxies);

      deps.log({
        level: 'info',
        event: 'proxy_http',
        machineId: route.machineId,
        method: req.method,
        path: route.targetPath,
      });

      deps.tunnelManager.proxyHttpRequest(route.machineId, req, res, {
        targetPath: route.targetPath,
        forwardedProto,
        forwardedHost,
        forwardedFor: clientIp,
        ...(route.forwardedPrefix ? { forwardedPrefix: route.forwardedPrefix } : {}),
        ...(isPairing
          ? {
              onResponseStatus: (status: number) => {
                deps.security.pairing.recordOutcome(clientIp, status);
              },
            }
          : {}),
      });
      return;
    }

    case 'not_found':
    default:
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
  }
}

export function routeUpgradeRequest(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: RouterDeps,
): void {
  const route = resolveRoute(req, deps.config);
  const clientIp = extractClientIp(req, deps.config.trustProxy, deps.config.trustedProxies);

  // Per-IP rate limiting across all WebSocket upgrade routes (/tunnel/connect and proxied WS)
  const wsRate = deps.security.wsUpgrade.consume(clientIp);
  if (!wsRate.allowed) {
    deps.log({
      level: 'warn',
      event: 'ws_upgrade_rate_limited',
      status: 429,
      path: req.url,
    });
    writeUpgradeError(
      socket,
      429,
      'Too Many Requests',
      {
        ok: false,
        error: 'ws_upgrade_rate_limited',
        retryAfterSec: wsRate.retryAfterSec,
      },
      { 'Retry-After': String(wsRate.retryAfterSec) },
    );
    return;
  }

  const ipRate = deps.security.perIp.consume(clientIp);
  if (!ipRate.allowed) {
    writeUpgradeError(
      socket,
      429,
      'Too Many Requests',
      {
        ok: false,
        error: 'rate_limited',
        retryAfterSec: ipRate.retryAfterSec,
      },
      { 'Retry-After': String(ipRate.retryAfterSec) },
    );
    return;
  }

  if (route.kind === 'tunnel_connect') {
    deps.tunnelManager.handleDaemonUpgrade(req, socket, head);
    return;
  }

  if (route.kind === 'federation') {
    const sourceMachineId =
      singleHeader(req.headers['x-relay-machine-id']) ?? singleHeader(req.headers['x-machine-id']);
    const explicitRelaySecret = singleHeader(req.headers['x-relay-machine-secret']);
    const sourceSecret = explicitRelaySecret
      ? extractBearerToken(explicitRelaySecret) ?? explicitRelaySecret
      : extractBearerToken(req.headers.authorization);

    if (!sourceMachineId || !sourceSecret || !deps.registry.verify(sourceMachineId, sourceSecret)) {
      deps.log({ level: 'warn', event: 'federation_ws_auth_failed', machineId: route.targetMachineId });
      writeUpgradeError(socket, 401, 'Unauthorized', {
        ok: false,
        error: 'invalid_federation_credentials',
      });
      return;
    }

    if (!deps.registry.canFederate(sourceMachineId, route.targetMachineId)) {
      deps.log({
        level: 'warn',
        event: 'federation_ws_forbidden',
        machineId: route.targetMachineId,
        reason: 'account_mismatch',
      });
      writeUpgradeError(socket, 403, 'Forbidden', {
        ok: false,
        error: 'federation_forbidden',
      });
      return;
    }

    const machineRate = deps.security.perMachine.consume(`fed:${route.targetMachineId}`);
    if (!machineRate.allowed) {
      writeUpgradeError(
        socket,
        429,
        'Too Many Requests',
        {
          ok: false,
          error: 'rate_limited',
          retryAfterSec: machineRate.retryAfterSec,
        },
        { 'Retry-After': String(machineRate.retryAfterSec) },
      );
      return;
    }

    // Strip relay-only federation secret header before forwarding to target DevNode
    delete req.headers['x-relay-machine-secret'];

    const forwardedProto = resolveRequestProto(req, deps.config);
    const forwardedHost = resolveEffectiveHost(req, deps.config.trustProxy, deps.config.trustedProxies);

    deps.log({
      level: 'info',
      event: 'federation_ws',
      machineId: route.targetMachineId,
      path: route.targetPath,
    });

    deps.tunnelManager.proxyWebSocketUpgrade(route.targetMachineId, req, socket, head, {
      targetPath: route.targetPath,
      forwardedProto,
      forwardedHost,
      forwardedFor: clientIp,
    });
    return;
  }

  if (route.kind === 'machine_proxy') {
    const machineRate = deps.security.perMachine.consume(route.machineId);
    if (!machineRate.allowed) {
      writeUpgradeError(
        socket,
        429,
        'Too Many Requests',
        {
          ok: false,
          error: 'machine_rate_limited',
          retryAfterSec: machineRate.retryAfterSec,
        },
        { 'Retry-After': String(machineRate.retryAfterSec) },
      );
      return;
    }

    const forwardedProto = resolveRequestProto(req, deps.config);
    const forwardedHost = resolveEffectiveHost(req, deps.config.trustProxy, deps.config.trustedProxies);

    deps.log({
      level: 'info',
      event: 'proxy_ws',
      machineId: route.machineId,
      path: route.targetPath,
    });

    deps.tunnelManager.proxyWebSocketUpgrade(route.machineId, req, socket, head, {
      targetPath: route.targetPath,
      forwardedProto,
      forwardedHost,
      forwardedFor: clientIp,
      ...(route.forwardedPrefix ? { forwardedPrefix: route.forwardedPrefix } : {}),
    });
    return;
  }

  writeUpgradeError(socket, 404, 'Not Found', { ok: false, error: 'not_found' });
}
