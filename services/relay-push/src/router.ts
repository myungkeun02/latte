import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import type { ApnsService } from './apns.js';
import type { RelayPushConfig } from './config.js';
import { handlePushSendHttp } from './push-routes.js';
import { isValidMachineId, RegistryStorageError, type RelayMachineRegistry } from './registry.js';
import {
  constantTimeStringEqual,
  extractBearerToken,
  extractClientIp,
  isPairingEndpoint,
  isRequestFromTrustedProxy,
  readJsonBody,
  sendJson,
  sendPayloadTooLarge,
  singleHeader,
  writeUpgradeError,
  type RelayLogger,
  type RelaySecurityGuards,
} from './security.js';
import type { ProxyHttpOptions, TunnelManager } from './tunnel.js';

export type ResolvedRoute =
  | { kind: 'health'; path: '/healthz' | '/readyz' }
  | { kind: 'metrics' }
  | { kind: 'machine_register' }
  | { kind: 'machine_delete'; machineId: string }
  | { kind: 'machine_rotate_secret'; machineId: string }
  | { kind: 'push_send' }
  | { kind: 'tunnel_connect' }
  | { kind: 'federation'; targetMachineId: string; targetPath: string }
  | { kind: 'machine_proxy'; mode: 'subdomain' | 'path_prefix'; machineId: string; targetPath: string; forwardedPrefix?: string }
  | { kind: 'not_found' };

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

const RegisterMachineBodySchema = z.object({
  machineId: z.string().min(2).max(63).optional(),
  machineSecret: z.string().min(16).max(256).optional(),
  accountId: z.string().min(1).max(128).optional(),
  label: z.string().min(1).max(128).optional(),
});
const RotateSecretBodySchema = z.object({
  machineSecret: z.string().min(16).max(256).optional(),
  graceWindowMs: z.number().int().min(0).max(7 * 24 * 60 * 60_000).optional(),
});

const STATIC_ROUTES: Readonly<Record<string, ResolvedRoute>> = {
  '/healthz': { kind: 'health', path: '/healthz' },
  '/readyz': { kind: 'health', path: '/readyz' },
  '/v1/metrics': { kind: 'metrics' },
  '/tunnel/connect': { kind: 'tunnel_connect' },
  '/v1/machines/register': { kind: 'machine_register' },
  '/v1/push/send': { kind: 'push_send' },
};

const ID = '([a-z0-9][a-z0-9-]{0,61}[a-z0-9])';
const PATTERN_ROUTES: ReadonlyArray<{ re: RegExp; build: (id: string, rest: string, query: string) => ResolvedRoute }> = [
  { re: new RegExp(`^/v1/machines/${ID}/rotate-secret$`, 'i'), build: (machineId) => ({ kind: 'machine_rotate_secret', machineId }) },
  { re: new RegExp(`^/v1/machines/${ID}$`, 'i'), build: (machineId) => ({ kind: 'machine_delete', machineId }) },
  { re: new RegExp(`^/v1/federation/${ID}(/.*)?$`, 'i'), build: (targetMachineId, rest, q) => ({ kind: 'federation', targetMachineId, targetPath: `${rest}${q}` }) },
  { re: new RegExp(`^/r/${ID}(/.*)?$`, 'i'), build: (machineId, rest, q) => ({ kind: 'machine_proxy', mode: 'path_prefix', machineId, targetPath: `${rest}${q}`, forwardedPrefix: `/r/${machineId}` }) },
];

function stripPort(hostHeader: string): string {
  const t = hostHeader.trim().toLowerCase();
  if (t.startsWith('[')) { const end = t.indexOf(']'); return end !== -1 ? t.slice(1, end) : t; }
  const colonIdx = t.indexOf(':');
  return colonIdx !== -1 ? t.slice(0, colonIdx) : t;
}

export function extractSubdomainMachineId(hostHeader: string | undefined, relayBaseDomain: string): string | undefined {
  if (!hostHeader) return undefined;
  const hostname = stripPort(hostHeader);
  const base = stripPort(relayBaseDomain);
  const suffix = `.${base}`;
  if (!base || hostname === base || !hostname.endsWith(suffix)) return undefined;
  const label = hostname.slice(0, -suffix.length);
  return label && !label.includes('.') && isValidMachineId(label) ? label : undefined;
}

export function resolveRequestProto(req: http.IncomingMessage, config: RelayPushConfig): 'http' | 'https' {
  if (config.forceHttpsProto) return 'https';
  if (isRequestFromTrustedProxy(req, config.trustProxy, config.trustedProxies)) {
    const xfp = singleHeader(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
    if (xfp === 'https' || xfp === 'http') return xfp;
  }
  return 'encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted) ? 'https' : 'http';
}

export function resolveEffectiveHost(req: http.IncomingMessage, trustProxy: boolean, trustedProxies: readonly string[] = []): string | undefined {
  if (isRequestFromTrustedProxy(req, trustProxy, trustedProxies)) {
    const xfh = singleHeader(req.headers['x-forwarded-host'])?.split(',')[0]?.trim();
    if (xfh) return xfh;
  }
  return singleHeader(req.headers.host);
}

export function resolveRoute(req: http.IncomingMessage, config: RelayPushConfig): ResolvedRoute {
  const rawUrl = req.url ?? '/';
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const query = qIdx === -1 ? '' : rawUrl.slice(qIdx);

  const subId = extractSubdomainMachineId(resolveEffectiveHost(req, config.trustProxy, config.trustedProxies), config.relayBaseDomain);
  if (subId) return { kind: 'machine_proxy', mode: 'subdomain', machineId: subId, targetPath: rawUrl };
  if (STATIC_ROUTES[pathname]) return STATIC_ROUTES[pathname]!;

  for (const { re, build } of PATTERN_ROUTES) {
    const match = re.exec(pathname);
    const id = match?.[1]?.toLowerCase();
    if (id && isValidMachineId(id)) return build(id, match![2] || '/', query);
  }
  return { kind: 'not_found' };
}

const sendRateLimited = (res: http.ServerResponse, error: string, retryAfterSec: number, status = 429) =>
  sendJson(res, status, { ok: false, error, retryAfterSec }, { 'retry-after': String(retryAfterSec) });

const upgradeRateLimited = (socket: Duplex, error: string, retryAfterSec: number) =>
  writeUpgradeError(socket, 429, 'Too Many Requests', { ok: false, error, retryAfterSec }, { 'Retry-After': String(retryAfterSec) });

const requireMethod = (req: http.IncomingMessage, res: http.ServerResponse, method: string): boolean => {
  if (req.method === method) return true;
  sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  return false;
};

const buildProxyOptions = (
  req: http.IncomingMessage,
  clientIp: string,
  targetPath: string,
  deps: RouterDeps,
  extra?: Partial<ProxyHttpOptions>,
): ProxyHttpOptions => ({
  targetPath,
  forwardedProto: resolveRequestProto(req, deps.config),
  forwardedHost: resolveEffectiveHost(req, deps.config.trustProxy, deps.config.trustedProxies),
  forwardedFor: clientIp,
  ...extra,
});

async function parseValidatedBody<T>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  schema: z.ZodType<T>,
  errorCode: string,
): Promise<T | null> {
  const body = await readJsonBody(req, 16 * 1024);
  if (!body.ok) {
    if (body.status === 413) sendPayloadTooLarge(req, res, { ok: false, error: body.error });
    else sendJson(res, body.status, { ok: false, error: body.error });
    return null;
  }
  const parsed = schema.safeParse(body.data);
  if (!parsed.success) {
    sendJson(res, 400, { ok: false, error: errorCode, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    return null;
  }
  return parsed.data;
}

function authorizeMachineManagement(req: http.IncomingMessage, machineId: string, deps: RouterDeps): boolean {
  const regToken = deps.config.registrationToken;
  const bearer = extractBearerToken(req.headers.authorization);
  const providedReg = singleHeader(req.headers['x-registration-token']) ?? bearer;
  return Boolean((regToken && constantTimeStringEqual(providedReg, regToken)) || (bearer && deps.registry.verify(machineId, bearer)));
}

function authorizeFederation(
  req: http.IncomingMessage,
  targetMachineId: string,
  deps: RouterDeps,
  isWs: boolean,
): { ok: true } | { ok: false; status: number; text: string; error: string; retryAfterSec?: number } {
  const sourceId = singleHeader(req.headers['x-relay-machine-id']) ?? singleHeader(req.headers['x-machine-id']);
  const explicit = singleHeader(req.headers['x-relay-machine-secret']);
  const bearerToken = extractBearerToken(req.headers.authorization);
  const secret = explicit ? (extractBearerToken(explicit) ?? explicit) : bearerToken;

  if (!sourceId || !secret || !deps.registry.verify(sourceId, secret)) {
    deps.log({ level: 'warn', event: isWs ? 'federation_ws_auth_failed' : 'federation_auth_failed', machineId: targetMachineId });
    return { ok: false, status: 401, text: 'Unauthorized', error: 'invalid_federation_credentials' };
  }
  if (!deps.registry.canFederate(sourceId, targetMachineId)) {
    deps.log({ level: 'warn', event: isWs ? 'federation_ws_forbidden' : 'federation_forbidden', machineId: targetMachineId, reason: 'account_mismatch' });
    return { ok: false, status: 403, text: 'Forbidden', error: 'federation_forbidden' };
  }
  const rate = deps.security.perMachine.consume(`fed:${targetMachineId}`);
  if (!rate.allowed) {
    return { ok: false, status: 429, text: 'Too Many Requests', error: 'rate_limited', retryAfterSec: rate.retryAfterSec };
  }
  delete req.headers['x-relay-machine-secret'];
  if (!explicit || (bearerToken && (constantTimeStringEqual(bearerToken, secret) || deps.registry.verify(sourceId, bearerToken)))) {
    delete req.headers.authorization;
  }
  return { ok: true };
}

function handleHealth(path: '/healthz' | '/readyz', res: http.ServerResponse, deps: RouterDeps): void {
  if (path === '/healthz') { sendJson(res, 200, { ok: true, status: 'ok' }); return; }
  const shuttingDown = deps.isShuttingDown?.() ?? false;
  const storageError = deps.registry.getStorageError();
  if (shuttingDown || storageError) {
    sendJson(res, 503, { ok: false, status: 'not_ready', shuttingDown, ...(storageError ? { storageError } : {}) });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    status: 'ready',
    service: '@ax-devstudio/relay-push',
    uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1_000),
    apnsMode: deps.apns.mode,
  });
}

function handleMetrics(req: http.IncomingMessage, res: http.ServerResponse, deps: RouterDeps): void {
  if (!requireMethod(req, res, 'GET')) return;
  const expected = deps.config.metricsToken ?? deps.config.registrationToken;
  if (!expected) { sendJson(res, 403, { ok: false, error: 'metrics_disabled' }); return; }
  const provided = singleHeader(req.headers['x-metrics-token']) ?? extractBearerToken(req.headers.authorization);
  if (!constantTimeStringEqual(provided, expected)) { sendJson(res, 401, { ok: false, error: 'invalid_metrics_token' }); return; }

  const { httpStreams, wsStreams } = deps.tunnelManager.activeStreamCounts();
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
    activeHttpStreams: httpStreams,
    activeWsStreams: wsStreams,
    apnsMode: deps.apns.mode,
    memoryRssBytes: process.memoryUsage().rss,
  });
}

async function handleMachineRegister(req: http.IncomingMessage, res: http.ServerResponse, clientIp: string, deps: RouterDeps): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return;
  if (!deps.config.allowOpenRegistration && !deps.config.registrationToken) {
    sendJson(res, 403, { ok: false, error: 'registration_disabled' });
    return;
  }
  const regRate = deps.security.registration.consume(clientIp);
  if (!regRate.allowed) {
    deps.log({ level: 'warn', event: 'machine_register_rate_limited', status: 429 });
    sendRateLimited(res, 'registration_rate_limited', regRate.retryAfterSec);
    return;
  }
  if (deps.config.registrationToken) {
    const provided = singleHeader(req.headers['x-registration-token']) ?? extractBearerToken(req.headers.authorization);
    if (!constantTimeStringEqual(provided, deps.config.registrationToken)) {
      sendJson(res, 401, { ok: false, error: 'invalid_registration_token' });
      return;
    }
  }
  const data = await parseValidatedBody(req, res, RegisterMachineBodySchema, 'invalid_registration_payload');
  if (!data) return;

  try {
    const registered = deps.registry.register(data);
    const { publicScheme: scheme, relayBaseDomain: base } = deps.config;
    deps.log({ level: 'info', event: 'machine_registered', machineId: registered.machineId });
    sendJson(res, 201, {
      ok: true,
      ...registered,
      relayUrl: `${scheme}://${registered.machineId}.${base}`,
      fallbackUrl: `${scheme}://${base}/r/${registered.machineId}`,
      tunnelUrl: `${scheme === 'https' ? 'wss' : 'ws'}://${base}/tunnel/connect?machineId=${encodeURIComponent(registered.machineId)}`,
    });
  } catch (err) {
    if (err instanceof RegistryStorageError) {
      sendJson(res, 503, { ok: false, error: 'registry_storage_unavailable' });
      return;
    }
    const msg = err instanceof Error ? err.message : 'registration_failed';
    sendJson(res, msg.includes('already registered') ? 409 : msg.includes('capacity reached') ? 503 : 400, { ok: false, error: msg });
  }
}

async function handleMachineManage(
  action: 'delete' | 'rotate',
  req: http.IncomingMessage,
  res: http.ServerResponse,
  machineId: string,
  deps: RouterDeps,
): Promise<void> {
  if (!requireMethod(req, res, action === 'delete' ? 'DELETE' : 'POST')) return;
  if (!authorizeMachineManagement(req, machineId, deps)) {
    deps.log({ level: 'warn', event: action === 'delete' ? 'machine_delete_auth_failed' : 'machine_rotate_secret_auth_failed', machineId, status: 401 });
    sendJson(res, 401, { ok: false, error: 'invalid_credentials' });
    return;
  }

  if (action === 'delete') {
    let deleted: boolean;
    try {
      deleted = deps.registry.delete(machineId);
    } catch (err) {
      if (err instanceof RegistryStorageError) {
        sendJson(res, 503, { ok: false, error: 'registry_storage_unavailable' });
        return;
      }
      throw err;
    }
    if (!deleted) { sendJson(res, 404, { ok: false, error: 'machine_not_found' }); return; }
    deps.tunnelManager.disconnectMachine(machineId, 'machine_deleted', 4003);
    deps.log({ level: 'info', event: 'machine_deleted', machineId });
    sendJson(res, 200, { ok: true, machineId, deleted: true });
    return;
  }

  const data = await parseValidatedBody(req, res, RotateSecretBodySchema, 'invalid_rotate_payload');
  if (!data) return;
  try {
    const rotated = deps.registry.rotateSecret(
      machineId,
      data.machineSecret,
      data.graceWindowMs !== undefined ? { graceWindowMs: data.graceWindowMs } : undefined,
    );
    if (!rotated) { sendJson(res, 404, { ok: false, error: 'machine_not_found' }); return; }
    if (data.graceWindowMs === 0) {
      deps.tunnelManager.disconnectMachine(machineId, 'secret_rotated', 4002);
    }
    deps.log({ level: 'info', event: 'machine_secret_rotated', machineId });
    sendJson(res, 200, { ok: true, ...rotated });
  } catch (err) {
    if (err instanceof RegistryStorageError) {
      sendJson(res, 503, { ok: false, error: 'registry_storage_unavailable' });
      return;
    }
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'rotate_failed' });
  }
}

export async function routeHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, deps: RouterDeps): Promise<void> {
  const clientIp = extractClientIp(req, deps.config.trustProxy, deps.config.trustedProxies);
  const route = resolveRoute(req, deps.config);
  if (route.kind === 'health') { handleHealth(route.path, res, deps); return; }

  const ipRate = deps.security.perIp.consume(clientIp);
  if (!ipRate.allowed) { sendRateLimited(res, 'rate_limited', ipRate.retryAfterSec); return; }

  switch (route.kind) {
    case 'metrics': handleMetrics(req, res, deps); return;
    case 'machine_register': await handleMachineRegister(req, res, clientIp, deps); return;
    case 'machine_delete': await handleMachineManage('delete', req, res, route.machineId, deps); return;
    case 'machine_rotate_secret': await handleMachineManage('rotate', req, res, route.machineId, deps); return;
    case 'push_send': await handlePushSendHttp(req, res, deps); return;
    case 'tunnel_connect': sendJson(res, 426, { ok: false, error: 'websocket_upgrade_required' }); return;
    case 'federation': {
      const auth = authorizeFederation(req, route.targetMachineId, deps, false);
      if (!auth.ok) {
        if (auth.retryAfterSec !== undefined) sendRateLimited(res, auth.error, auth.retryAfterSec);
        else sendJson(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      deps.log({ level: 'info', event: 'federation_proxy', machineId: route.targetMachineId, method: req.method, path: route.targetPath });
      deps.tunnelManager.proxyHttpRequest(route.targetMachineId, req, res, buildProxyOptions(req, clientIp, route.targetPath, deps));
      return;
    }
    case 'machine_proxy': {
      const machineRate = deps.security.perMachine.consume(route.machineId);
      if (!machineRate.allowed) { sendRateLimited(res, 'machine_rate_limited', machineRate.retryAfterSec); return; }
      const isPairing = req.method === 'POST' && isPairingEndpoint(route.targetPath);
      if (isPairing) {
        const check = deps.security.pairing.checkBeforeRequest(clientIp);
        if (check.status !== 'ok') {
          const status = check.status === 'locked' ? 423 : 429;
          const event = check.status === 'locked' ? 'pairing_locked' : 'pairing_rate_limited';
          deps.log({ level: 'warn', event, machineId: route.machineId, status });
          sendRateLimited(res, event, check.retryAfterSec, status);
          return;
        }
      }
      deps.log({ level: 'info', event: 'proxy_http', machineId: route.machineId, method: req.method, path: route.targetPath });
      deps.tunnelManager.proxyHttpRequest(
        route.machineId,
        req,
        res,
        buildProxyOptions(req, clientIp, route.targetPath, deps, {
          ...(route.forwardedPrefix ? { forwardedPrefix: route.forwardedPrefix } : {}),
          ...(isPairing ? { onResponseStatus: (s) => deps.security.pairing.recordOutcome(clientIp, s) } : {}),
        }),
      );
      return;
    }
    default:
      sendJson(res, 404, { ok: false, error: 'not_found' });
  }
}

export function routeUpgradeRequest(req: http.IncomingMessage, socket: Duplex, head: Buffer, deps: RouterDeps): void {
  const route = resolveRoute(req, deps.config);
  const clientIp = extractClientIp(req, deps.config.trustProxy, deps.config.trustedProxies);

  const wsRate = deps.security.wsUpgrade.consume(clientIp);
  if (!wsRate.allowed) {
    deps.log({ level: 'warn', event: 'ws_upgrade_rate_limited', status: 429, path: req.url });
    upgradeRateLimited(socket, 'ws_upgrade_rate_limited', wsRate.retryAfterSec);
    return;
  }
  const ipRate = deps.security.perIp.consume(clientIp);
  if (!ipRate.allowed) { upgradeRateLimited(socket, 'rate_limited', ipRate.retryAfterSec); return; }

  if (route.kind === 'tunnel_connect') { deps.tunnelManager.handleDaemonUpgrade(req, socket, head); return; }

  if (route.kind === 'federation') {
    const auth = authorizeFederation(req, route.targetMachineId, deps, true);
    if (!auth.ok) {
      if (auth.retryAfterSec !== undefined) upgradeRateLimited(socket, auth.error, auth.retryAfterSec);
      else writeUpgradeError(socket, auth.status, auth.text, { ok: false, error: auth.error });
      return;
    }
    deps.log({ level: 'info', event: 'federation_ws', machineId: route.targetMachineId, path: route.targetPath });
    deps.tunnelManager.proxyWebSocketUpgrade(route.targetMachineId, req, socket, head, buildProxyOptions(req, clientIp, route.targetPath, deps));
    return;
  }

  if (route.kind === 'machine_proxy') {
    const machineRate = deps.security.perMachine.consume(route.machineId);
    if (!machineRate.allowed) { upgradeRateLimited(socket, 'machine_rate_limited', machineRate.retryAfterSec); return; }
    deps.log({ level: 'info', event: 'proxy_ws', machineId: route.machineId, path: route.targetPath });
    deps.tunnelManager.proxyWebSocketUpgrade(
      route.machineId,
      req,
      socket,
      head,
      buildProxyOptions(req, clientIp, route.targetPath, deps, route.forwardedPrefix ? { forwardedPrefix: route.forwardedPrefix } : undefined),
    );
    return;
  }

  writeUpgradeError(socket, 404, 'Not Found', { ok: false, error: 'not_found' });
}
