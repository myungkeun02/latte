import type http from 'node:http';
import type { ApnsService } from './apns.js';
import { PushSendRequestSchema, type PushSendResponse } from './protocol.js';
import type { RelayMachineRegistry } from './registry.js';
import { extractBearerToken, type RelayLogger, type RelaySecurityGuards } from './security.js';

const MAX_PUSH_JSON_BYTES = 64 * 1024; // APNs payloads are max 4 KB; 64 KB cap is generous and safe.

export interface PushRouteDeps {
  apns: ApnsService;
  registry: RelayMachineRegistry;
  security: RelaySecurityGuards;
  log: RelayLogger;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        resolve({ ok: false, status: 413, error: 'payload_too_large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: true, data: text.length > 0 ? JSON.parse(text) : {} });
      } catch {
        resolve({ ok: false, status: 400, error: 'invalid_json' });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: 'body_read_error' });
    });
  });
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && value[0]) return value[0].trim();
  return undefined;
}

/**
 * Handles `POST /v1/push/send` authenticated by `machineId` + `machineSecret`.
 * Accepts machineId via `X-Machine-Id` header or body `machineId`, and secret via `Authorization: Bearer <secret>`.
 */
export async function handlePushSendHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PushRouteDeps,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const secret = extractBearerToken(req.headers.authorization);
  if (!secret) {
    sendJson(res, 401, { ok: false, error: 'missing_authorization' });
    return;
  }

  const bodyResult = await readJsonBody(req, MAX_PUSH_JSON_BYTES);
  if (!bodyResult.ok) {
    sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
    return;
  }

  const rawBody = bodyResult.data;
  const headerMachineId = singleHeader(req.headers['x-machine-id']);
  const bodyMachineId =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as Record<string, unknown>).machineId === 'string'
      ? ((rawBody as Record<string, unknown>).machineId as string).trim()
      : undefined;

  const machineId = headerMachineId ?? bodyMachineId;
  if (!machineId || !deps.registry.verify(machineId, secret)) {
    deps.log({ level: 'warn', event: 'push_auth_failed', machineId });
    sendJson(res, 401, { ok: false, error: 'invalid_machine_credentials' });
    return;
  }

  const machineRate = deps.security.perMachine.consume(`push:${machineId}`);
  if (!machineRate.allowed) {
    sendJson(
      res,
      429,
      { ok: false, error: 'rate_limited', retryAfterSec: machineRate.retryAfterSec },
      { 'retry-after': String(machineRate.retryAfterSec) },
    );
    return;
  }

  const parsed = PushSendRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_push_payload',
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }

  const startedAt = Date.now();
  const result: PushSendResponse = await deps.apns.sendPush(parsed.data);

  deps.log({
    level: result.ok ? 'info' : 'warn',
    event: 'push_send',
    machineId,
    status: result.status,
    reason: result.reason,
    durationMs: Date.now() - startedAt,
  });

  if (result.status === 403 && result.reason === 'InvalidTopic') {
    sendJson(res, 403, result);
    return;
  }

  sendJson(res, 200, result);
}
