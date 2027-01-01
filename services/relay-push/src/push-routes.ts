import type http from 'node:http';
import type { ApnsService } from './apns.js';
import { PushSendRequestSchema } from './protocol.js';
import type { RelayMachineRegistry } from './registry.js';
import {
  extractBearerToken,
  readJsonBody,
  sendJson,
  sendPayloadTooLarge,
  singleHeader,
  type RelayLogger,
  type RelaySecurityGuards,
} from './security.js';

const MAX_PUSH_JSON_BYTES = 64 * 1024;

export interface PushRouteDeps {
  apns: ApnsService;
  registry: RelayMachineRegistry;
  security: RelaySecurityGuards;
  log: RelayLogger;
}

/** Handles `POST /v1/push/send` authenticated by `machineId` + `machineSecret`. */
export async function handlePushSendHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PushRouteDeps,
): Promise<void> {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method_not_allowed' }); return; }
  const secret = extractBearerToken(req.headers.authorization);
  if (!secret) { sendJson(res, 401, { ok: false, error: 'missing_authorization' }); return; }

  const body = await readJsonBody(req, MAX_PUSH_JSON_BYTES);
  if (!body.ok) {
    if (body.status === 413) sendPayloadTooLarge(req, res, { ok: false, error: body.error });
    else sendJson(res, body.status, { ok: false, error: body.error });
    return;
  }

  const raw = body.data as Record<string, unknown> | null;
  const bodyMachineId = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.machineId === 'string' ? raw.machineId.trim() : undefined;
  const machineId = singleHeader(req.headers['x-machine-id']) ?? bodyMachineId;
  if (!machineId || !deps.registry.verify(machineId, secret)) {
    deps.log({ level: 'warn', event: 'push_auth_failed', machineId });
    sendJson(res, 401, { ok: false, error: 'invalid_machine_credentials' });
    return;
  }

  const rate = deps.security.perMachine.consume(`push:${machineId}`);
  if (!rate.allowed) {
    sendJson(res, 429, { ok: false, error: 'rate_limited', retryAfterSec: rate.retryAfterSec }, { 'retry-after': String(rate.retryAfterSec) });
    return;
  }

  const parsed = PushSendRequestSchema.safeParse(body.data);
  if (!parsed.success) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_push_payload',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  const startedAt = Date.now();
  const result = await deps.apns.sendPush(parsed.data);
  deps.log({
    level: result.ok ? 'info' : 'warn',
    event: 'push_send',
    machineId,
    status: result.status,
    reason: result.reason,
    durationMs: Date.now() - startedAt,
  });
  const extraHeaders =
    result.status === 429 && result.retryAfterSec !== undefined
      ? { 'retry-after': String(result.retryAfterSec) }
      : undefined;
  const httpStatus =
    result.status === 403 && result.reason === 'InvalidTopic'
      ? 403
      : result.status === 429 && result.reason === 'PushQueueFull'
        ? 429
        : result.status === 503 && result.reason === 'ServiceClosed'
          ? 503
          : 200;
  sendJson(res, httpStatus, result, extraHeaders);
}
