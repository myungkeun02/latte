import { z } from 'zod';

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
export const CHUNK_SIZE_BYTES = 64 * 1024;
export const HEARTBEAT_INTERVAL_MS = 25_000;
export const HEARTBEAT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE = 128;
export const DEFAULT_MAX_WS_STREAMS_PER_MACHINE = 32;
export const APNS_MAX_PAYLOAD_BYTES = 4_096;

export type HeaderValue = string | string[];
export type HeaderMap = Record<string, HeaderValue>;
export type PushCategory = 'DEV_PERM' | 'DEV_ASK' | 'AX_CARD' | 'AX_OPEN';
export type PushEnvironment = 'development' | 'production';
export type PushInterruptionLevel = 'passive' | 'active' | 'time-sensitive' | 'critical';

export const HeaderValueSchema = z.union([z.string(), z.array(z.string())]);
export const HeaderMapSchema = z.record(z.string(), HeaderValueSchema);

const BasePushFields = {
  token: z.string().min(8).max(512),
  environment: z.enum(['development', 'production']),
  topic: z.string().min(1).max(255).optional(),
  priority: z.union([z.literal(5), z.literal(10)]).optional(),
  collapseId: z.string().max(64).optional(),
};
const ExpirationField = { expirationSeconds: z.number().int().min(0).max(2_592_000).optional() };

export const AlertPushPayloadSchema = z.object({
  ...BasePushFields,
  ...ExpirationField,
  kind: z.literal('alert'),
  category: z.enum(['DEV_PERM', 'DEV_ASK', 'AX_CARD', 'AX_OPEN']).optional(),
  interruptionLevel: z.enum(['passive', 'active', 'time-sensitive', 'critical']).optional(),
  threadId: z.string().max(128).optional(),
  sound: z.string().max(128).optional(),
  badge: z.number().int().min(0).max(99_999).optional(),
  mutableContent: z.boolean().optional(),
  alert: z.object({ title: z.string().min(1).max(256), subtitle: z.string().max(256).optional(), body: z.string().max(2048) }),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const LiveActivityPushPayloadSchema = z.object({
  ...BasePushFields,
  kind: z.literal('liveactivity'),
  event: z.enum(['update', 'end']),
  timestamp: z.number().int().positive().optional(),
  staleDate: z.number().int().positive().optional(),
  dismissalDate: z.number().int().positive().optional(),
  contentState: z.record(z.string(), z.unknown()),
  alert: z.object({ title: z.string().min(1).max(256), body: z.string().max(2048), sound: z.string().max(128).optional() }).optional(),
});

export const BackgroundPushPayloadSchema = z.object({
  ...BasePushFields,
  ...ExpirationField,
  kind: z.literal('background'),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const PushSendRequestSchema = z.discriminatedUnion('kind', [
  AlertPushPayloadSchema,
  LiveActivityPushPayloadSchema,
  BackgroundPushPayloadSchema,
]);

export type AlertPushPayload = z.infer<typeof AlertPushPayloadSchema>;
export type LiveActivityPushPayload = z.infer<typeof LiveActivityPushPayloadSchema>;
export type BackgroundPushPayload = z.infer<typeof BackgroundPushPayloadSchema>;
export type PushSendRequest = z.infer<typeof PushSendRequestSchema>;

export interface PushSendResponse {
  ok: boolean;
  status: number;
  reason?: string;
  shouldClearToken: boolean;
  apnsId?: string;
  dryRun?: boolean;
  retryAfterSec?: number;
}

export interface ReqOpenFrame { type: 'req_open'; streamId: string; method: string; path: string; headers: HeaderMap }
export interface ReqChunkFrame { type: 'req_chunk'; streamId: string; data: string }
export interface ReqEndFrame { type: 'req_end'; streamId: string }
export interface ResHeadFrame { type: 'res_head'; streamId: string; status: number; headers: HeaderMap }
export interface ResChunkFrame { type: 'res_chunk'; streamId: string; data: string }
export interface ResEndFrame { type: 'res_end'; streamId: string }
export interface StreamCancelFrame { type: 'stream_cancel'; streamId: string; reason?: string }
export interface WsOpenFrame { type: 'ws_open'; streamId: string; path: string; headers: HeaderMap; protocols?: string[] }
export interface WsOpenedFrame { type: 'ws_opened'; streamId: string; protocol?: string; headers?: HeaderMap }
export interface WsDataFrame { type: 'ws_data'; streamId: string; data: string; isBinary: boolean }
export interface WsCloseFrame { type: 'ws_close'; streamId: string; code?: number; reason?: string; httpStatus?: number }
export interface PushSendFrame { type: 'push_send'; requestId: string; payload: PushSendRequest }
export interface PushResultFrame { type: 'push_result'; requestId: string; result: PushSendResponse }
export interface PingFrame { type: 'ping'; ts: number }
export interface PongFrame { type: 'pong'; ts: number }

export type RelayTunnelFrame =
  | ReqOpenFrame | ReqChunkFrame | ReqEndFrame | ResHeadFrame | ResChunkFrame | ResEndFrame
  | StreamCancelFrame | WsOpenFrame | WsOpenedFrame | WsDataFrame | WsCloseFrame
  | PushSendFrame | PushResultFrame | PingFrame | PongFrame;

export type DecodedTunnelFrame =
  | Exclude<RelayTunnelFrame, ReqChunkFrame | ResChunkFrame | WsDataFrame>
  | { type: 'req_chunk'; streamId: string; data: Buffer }
  | { type: 'res_chunk'; streamId: string; data: Buffer }
  | { type: 'ws_data'; streamId: string; data: Buffer; isBinary: boolean };

/** Binary chunk layout: [kind:1][flags:1][idLen:2BE][streamId:idLen][payload:...] */
export const BINARY_FRAME_KIND = { REQ_CHUNK: 0x01, RES_CHUNK: 0x02, WS_DATA: 0x03 } as const;
export const WS_DATA_FLAG_BINARY = 0x01;

type BinaryKind = (typeof BINARY_FRAME_KIND)[keyof typeof BINARY_FRAME_KIND];
const BINARY_KIND_BY_TYPE: Record<'req_chunk' | 'res_chunk' | 'ws_data', BinaryKind> = {
  req_chunk: BINARY_FRAME_KIND.REQ_CHUNK,
  res_chunk: BINARY_FRAME_KIND.RES_CHUNK,
  ws_data: BINARY_FRAME_KIND.WS_DATA,
};

export function encodeBinaryChunkFrame(kind: BinaryKind, streamId: string, payload: Buffer, flags = 0): Buffer {
  const idBuf = Buffer.from(streamId, 'utf8');
  if (idBuf.length === 0 || idBuf.length > 0xffff) throw new Error(`Invalid streamId length: ${idBuf.length}`);
  const frame = Buffer.allocUnsafe(4 + idBuf.length + payload.length);
  frame[0] = kind;
  frame[1] = flags & 0xff;
  frame.writeUInt16BE(idBuf.length, 2);
  idBuf.copy(frame, 4);
  payload.copy(frame, 4 + idBuf.length);
  return frame;
}

export function decodeBinaryChunkFrame(buf: Buffer): DecodedTunnelFrame | null {
  if (buf.length < 5) return null;
  const idLen = buf.readUInt16BE(2);
  if (idLen === 0 || 4 + idLen > buf.length) return null;
  const streamId = buf.subarray(4, 4 + idLen).toString('utf8');
  const data = buf.subarray(4 + idLen);
  if (buf[0] === BINARY_FRAME_KIND.REQ_CHUNK) return { type: 'req_chunk', streamId, data };
  if (buf[0] === BINARY_FRAME_KIND.RES_CHUNK) return { type: 'res_chunk', streamId, data };
  if (buf[0] === BINARY_FRAME_KIND.WS_DATA) {
    return { type: 'ws_data', streamId, data, isBinary: ((buf[1] ?? 0) & WS_DATA_FLAG_BINARY) !== 0 };
  }
  return null;
}

export const encodeJsonTunnelFrame = (frame: RelayTunnelFrame): string => JSON.stringify(frame);

export function encodeTunnelFrame(
  frame: DecodedTunnelFrame,
  preferBinary = true,
): { payload: string | Buffer; binary: boolean } {
  if (frame.type === 'req_chunk' || frame.type === 'res_chunk' || frame.type === 'ws_data') {
    if (preferBinary) {
      const flags = frame.type === 'ws_data' && frame.isBinary ? WS_DATA_FLAG_BINARY : 0;
      return { payload: encodeBinaryChunkFrame(BINARY_KIND_BY_TYPE[frame.type], frame.streamId, frame.data, flags), binary: true };
    }
    const base = { type: frame.type, streamId: frame.streamId, data: frame.data.toString('base64') };
    return { payload: JSON.stringify(frame.type === 'ws_data' ? { ...base, isBinary: frame.isBinary } : base), binary: false };
  }
  return { payload: JSON.stringify(frame), binary: false };
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function sanitizeHeaderMap(raw: unknown): HeaderMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: HeaderMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'string') out[key] = val;
    else if (Array.isArray(val)) {
      const strs = val.filter((v): v is string => typeof v === 'string');
      if (strs.length > 0) out[key] = strs;
    }
  }
  return out;
}

export function decodeTunnelFrame(raw: Buffer | string, isBinary: boolean): DecodedTunnelFrame | null {
  if (isBinary) return decodeBinaryChunkFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;

  if (o.type === 'ping' || o.type === 'pong') {
    return typeof o.ts === 'number' ? { type: o.type, ts: o.ts } : null;
  }
  if (o.type === 'push_send') {
    if (!isNonEmptyStr(o.requestId)) return null;
    const payload = PushSendRequestSchema.safeParse(o.payload);
    return payload.success ? { type: 'push_send', requestId: o.requestId, payload: payload.data } : null;
  }
  if (o.type === 'push_result') {
    if (!isNonEmptyStr(o.requestId) || !o.result || typeof o.result !== 'object') return null;
    const r = o.result as Record<string, unknown>;
    if (typeof r.ok !== 'boolean' || typeof r.status !== 'number') return null;
    return {
      type: 'push_result',
      requestId: o.requestId,
      result: {
        ok: r.ok,
        status: r.status,
        shouldClearToken: Boolean(r.shouldClearToken),
        ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
        ...(typeof r.apnsId === 'string' ? { apnsId: r.apnsId } : {}),
        ...(typeof r.dryRun === 'boolean' ? { dryRun: r.dryRun } : {}),
        ...(typeof r.retryAfterSec === 'number' ? { retryAfterSec: r.retryAfterSec } : {}),
      },
    };
  }

  if (!isNonEmptyStr(o.streamId)) return null;
  const streamId = o.streamId;

  switch (o.type) {
    case 'req_end':
    case 'res_end':
      return { type: o.type, streamId };
    case 'req_chunk':
    case 'res_chunk':
      return typeof o.data === 'string' ? { type: o.type, streamId, data: Buffer.from(o.data, 'base64') } : null;
    case 'req_open':
      return isNonEmptyStr(o.method) && typeof o.path === 'string'
        ? { type: 'req_open', streamId, method: o.method, path: o.path, headers: sanitizeHeaderMap(o.headers) }
        : null;
    case 'res_head':
      return typeof o.status === 'number'
        ? { type: 'res_head', streamId, status: Math.trunc(o.status), headers: sanitizeHeaderMap(o.headers) }
        : null;
    case 'stream_cancel':
      return { type: 'stream_cancel', streamId, ...(typeof o.reason === 'string' ? { reason: o.reason } : {}) };
    case 'ws_open':
      return typeof o.path === 'string'
        ? {
            type: 'ws_open',
            streamId,
            path: o.path,
            headers: sanitizeHeaderMap(o.headers),
            ...(Array.isArray(o.protocols) ? { protocols: o.protocols.filter((p): p is string => typeof p === 'string') } : {}),
          }
        : null;
    case 'ws_opened':
      return {
        type: 'ws_opened',
        streamId,
        ...(typeof o.protocol === 'string' ? { protocol: o.protocol } : {}),
        ...(o.headers ? { headers: sanitizeHeaderMap(o.headers) } : {}),
      };
    case 'ws_data':
      return typeof o.data === 'string'
        ? { type: 'ws_data', streamId, data: Buffer.from(o.data, 'base64'), isBinary: Boolean(o.isBinary) }
        : null;
    case 'ws_close': {
      const rawHttp = typeof o.httpStatus === 'number' && Number.isFinite(o.httpStatus) ? Math.trunc(o.httpStatus) : undefined;
      const httpStatus = rawHttp !== undefined && rawHttp >= 400 && rawHttp <= 599 ? rawHttp : undefined;
      return {
        type: 'ws_close',
        streamId,
        ...(typeof o.code === 'number' ? { code: Math.trunc(o.code) } : {}),
        ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }
    default:
      return null;
  }
}

export const RelayTunnelProtocol = {
  version: RELAY_PROTOCOL_VERSION,
  maxUploadBytes: MAX_UPLOAD_BYTES,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  chunkSizeBytes: CHUNK_SIZE_BYTES,
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
  binaryFrameKind: BINARY_FRAME_KIND,
  wsDataFlagBinary: WS_DATA_FLAG_BINARY,
  encodeTunnelFrame,
  decodeTunnelFrame,
  encodeBinaryChunkFrame,
  decodeBinaryChunkFrame,
  encodeJsonTunnelFrame,
} as const;
