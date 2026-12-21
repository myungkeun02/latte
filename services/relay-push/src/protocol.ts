import { z } from 'zod';

/**
 * Wire protocol version for @ax-devstudio/relay-push <-> @ax-devstudio/daemon tunnels.
 */
export const RELAY_PROTOCOL_VERSION = 1 as const;

export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024; // 12 MB
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024; // 20 MB
export const CHUNK_SIZE_BYTES = 64 * 1024; // 64 KB
export const HEARTBEAT_INTERVAL_MS = 25_000; // 25 s
export const HEARTBEAT_TIMEOUT_MS = 10_000; // 10 s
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

export const AlertPushPayloadSchema = z.object({
  kind: z.literal('alert'),
  token: z.string().min(8).max(512),
  environment: z.enum(['development', 'production']),
  topic: z.string().min(1).max(255).optional(),
  priority: z.union([z.literal(5), z.literal(10)]).optional(),
  collapseId: z.string().max(64).optional(),
  expirationSeconds: z.number().int().min(0).max(2_592_000).optional(),
  category: z.enum(['DEV_PERM', 'DEV_ASK', 'AX_CARD', 'AX_OPEN']).optional(),
  interruptionLevel: z.enum(['passive', 'active', 'time-sensitive', 'critical']).optional(),
  threadId: z.string().max(128).optional(),
  sound: z.string().max(128).optional(),
  badge: z.number().int().min(0).max(99_999).optional(),
  mutableContent: z.boolean().optional(),
  alert: z.object({
    title: z.string().min(1).max(256),
    subtitle: z.string().max(256).optional(),
    body: z.string().max(2048),
  }),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const LiveActivityPushPayloadSchema = z.object({
  kind: z.literal('liveactivity'),
  token: z.string().min(8).max(512),
  environment: z.enum(['development', 'production']),
  topic: z.string().min(1).max(255).optional(),
  priority: z.union([z.literal(5), z.literal(10)]).optional(),
  collapseId: z.string().max(64).optional(),
  event: z.enum(['update', 'end']),
  timestamp: z.number().int().positive().optional(),
  staleDate: z.number().int().positive().optional(),
  dismissalDate: z.number().int().positive().optional(),
  contentState: z.record(z.string(), z.unknown()),
  alert: z
    .object({
      title: z.string().min(1).max(256),
      body: z.string().max(2048),
      sound: z.string().max(128).optional(),
    })
    .optional(),
});

export const BackgroundPushPayloadSchema = z.object({
  kind: z.literal('background'),
  token: z.string().min(8).max(512),
  environment: z.enum(['development', 'production']),
  topic: z.string().min(1).max(255).optional(),
  priority: z.union([z.literal(5), z.literal(10)]).optional(),
  collapseId: z.string().max(64).optional(),
  expirationSeconds: z.number().int().min(0).max(2_592_000).optional(),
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
}

export interface ReqOpenFrame {
  type: 'req_open';
  streamId: string;
  method: string;
  path: string;
  headers: HeaderMap;
}

export interface ReqChunkFrame {
  type: 'req_chunk';
  streamId: string;
  /** Base64 encoded payload when transported as JSON, or raw Buffer when decoded from binary frame. */
  data: string;
}

export interface ReqEndFrame {
  type: 'req_end';
  streamId: string;
}

export interface ResHeadFrame {
  type: 'res_head';
  streamId: string;
  status: number;
  headers: HeaderMap;
}

export interface ResChunkFrame {
  type: 'res_chunk';
  streamId: string;
  /** Base64 encoded payload when transported as JSON, or raw Buffer when decoded from binary frame. */
  data: string;
}

export interface ResEndFrame {
  type: 'res_end';
  streamId: string;
}

export interface StreamCancelFrame {
  type: 'stream_cancel';
  streamId: string;
  reason?: string;
}

export interface WsOpenFrame {
  type: 'ws_open';
  streamId: string;
  path: string;
  headers: HeaderMap;
  protocols?: string[];
}

export interface WsOpenedFrame {
  type: 'ws_opened';
  streamId: string;
  protocol?: string;
  headers?: HeaderMap;
}

export interface WsDataFrame {
  type: 'ws_data';
  streamId: string;
  /** Base64 encoded payload in JSON mode. */
  data: string;
  isBinary: boolean;
}

export interface WsCloseFrame {
  type: 'ws_close';
  streamId: string;
  code?: number;
  reason?: string;
  /** Optional upstream HTTP status code (e.g. 401, 403) when rejected prior to ws_opened. */
  httpStatus?: number;
}

export interface PushSendFrame {
  type: 'push_send';
  requestId: string;
  payload: PushSendRequest;
}

export interface PushResultFrame {
  type: 'push_result';
  requestId: string;
  result: PushSendResponse;
}

export interface PingFrame {
  type: 'ping';
  ts: number;
}

export interface PongFrame {
  type: 'pong';
  ts: number;
}

export type RelayTunnelFrame =
  | ReqOpenFrame
  | ReqChunkFrame
  | ReqEndFrame
  | ResHeadFrame
  | ResChunkFrame
  | ResEndFrame
  | StreamCancelFrame
  | WsOpenFrame
  | WsOpenedFrame
  | WsDataFrame
  | WsCloseFrame
  | PushSendFrame
  | PushResultFrame
  | PingFrame
  | PongFrame;

/**
 * Decoded binary-capable representation used internally by the multiplexer so chunks
 * can pass through as zero-copy Buffers when binary WebSocket frames are used, while
 * remaining 100% compatible with JSON base64 frames.
 */
export type DecodedTunnelFrame =
  | Exclude<RelayTunnelFrame, ReqChunkFrame | ResChunkFrame | WsDataFrame>
  | { type: 'req_chunk'; streamId: string; data: Buffer }
  | { type: 'res_chunk'; streamId: string; data: Buffer }
  | { type: 'ws_data'; streamId: string; data: Buffer; isBinary: boolean };

/**
 * Compact binary frame format for zero-base64 chunk streaming over WebSocket:
 *   byte 0: frame kind
 *     0x01 = req_chunk
 *     0x02 = res_chunk
 *     0x03 = ws_data (flags bit 0: 1 = binary, 0 = text)
 *   byte 1: flags
 *   bytes 2..3: uint16be streamId byte length (N)
 *   bytes 4..(4+N-1): UTF-8 streamId
 *   bytes (4+N)..end: raw payload bytes
 */
export const BINARY_FRAME_KIND = {
  REQ_CHUNK: 0x01,
  RES_CHUNK: 0x02,
  WS_DATA: 0x03,
} as const;

export const WS_DATA_FLAG_BINARY = 0x01;

export function encodeBinaryChunkFrame(
  kind: (typeof BINARY_FRAME_KIND)[keyof typeof BINARY_FRAME_KIND],
  streamId: string,
  payload: Buffer,
  flags = 0,
): Buffer {
  const idBuf = Buffer.from(streamId, 'utf8');
  if (idBuf.length === 0 || idBuf.length > 0xffff) {
    throw new Error(`Invalid streamId length: ${idBuf.length}`);
  }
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
  const kind = buf[0];
  const flags = buf[1] ?? 0;
  const idLen = buf.readUInt16BE(2);
  if (idLen === 0 || 4 + idLen > buf.length) return null;
  const streamId = buf.subarray(4, 4 + idLen).toString('utf8');
  const data = buf.subarray(4 + idLen);

  if (kind === BINARY_FRAME_KIND.REQ_CHUNK) {
    return { type: 'req_chunk', streamId, data };
  }
  if (kind === BINARY_FRAME_KIND.RES_CHUNK) {
    return { type: 'res_chunk', streamId, data };
  }
  if (kind === BINARY_FRAME_KIND.WS_DATA) {
    return { type: 'ws_data', streamId, data, isBinary: (flags & WS_DATA_FLAG_BINARY) !== 0 };
  }
  return null;
}

export function encodeJsonTunnelFrame(frame: RelayTunnelFrame): string {
  return JSON.stringify(frame);
}

/**
 * Encodes a frame for wire transport. Chunk frames can optionally be encoded as compact
 * binary WebSocket frames (default `preferBinary = true`) to avoid base64 expansion.
 */
export function encodeTunnelFrame(
  frame: DecodedTunnelFrame,
  preferBinary = true,
): { payload: string | Buffer; binary: boolean } {
  if (preferBinary) {
    if (frame.type === 'req_chunk') {
      return {
        payload: encodeBinaryChunkFrame(BINARY_FRAME_KIND.REQ_CHUNK, frame.streamId, frame.data),
        binary: true,
      };
    }
    if (frame.type === 'res_chunk') {
      return {
        payload: encodeBinaryChunkFrame(BINARY_FRAME_KIND.RES_CHUNK, frame.streamId, frame.data),
        binary: true,
      };
    }
    if (frame.type === 'ws_data') {
      return {
        payload: encodeBinaryChunkFrame(
          BINARY_FRAME_KIND.WS_DATA,
          frame.streamId,
          frame.data,
          frame.isBinary ? WS_DATA_FLAG_BINARY : 0,
        ),
        binary: true,
      };
    }
  }

  if (frame.type === 'req_chunk') {
    return {
      payload: JSON.stringify({
        type: 'req_chunk',
        streamId: frame.streamId,
        data: frame.data.toString('base64'),
      } satisfies ReqChunkFrame),
      binary: false,
    };
  }
  if (frame.type === 'res_chunk') {
    return {
      payload: JSON.stringify({
        type: 'res_chunk',
        streamId: frame.streamId,
        data: frame.data.toString('base64'),
      } satisfies ResChunkFrame),
      binary: false,
    };
  }
  if (frame.type === 'ws_data') {
    return {
      payload: JSON.stringify({
        type: 'ws_data',
        streamId: frame.streamId,
        data: frame.data.toString('base64'),
        isBinary: frame.isBinary,
      } satisfies WsDataFrame),
      binary: false,
    };
  }
  return { payload: JSON.stringify(frame), binary: false };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function sanitizeHeaderMap(raw: unknown): HeaderMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: HeaderMap = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'string') {
      out[key] = val;
    } else if (Array.isArray(val)) {
      const strs = val.filter((v): v is string => typeof v === 'string');
      if (strs.length > 0) out[key] = strs;
    }
  }
  return out;
}

export function decodeTunnelFrame(raw: Buffer | string, isBinary: boolean): DecodedTunnelFrame | null {
  if (isBinary) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    return decodeBinaryChunkFrame(buf);
  }

  let parsed: unknown;
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const type = obj.type;

  switch (type) {
    case 'req_open':
      if (!isNonEmptyString(obj.streamId) || !isNonEmptyString(obj.method) || typeof obj.path !== 'string') {
        return null;
      }
      return {
        type: 'req_open',
        streamId: obj.streamId,
        method: obj.method,
        path: obj.path,
        headers: sanitizeHeaderMap(obj.headers),
      };
    case 'req_chunk':
      if (!isNonEmptyString(obj.streamId) || typeof obj.data !== 'string') return null;
      return {
        type: 'req_chunk',
        streamId: obj.streamId,
        data: Buffer.from(obj.data, 'base64'),
      };
    case 'req_end':
      if (!isNonEmptyString(obj.streamId)) return null;
      return { type: 'req_end', streamId: obj.streamId };
    case 'res_head':
      if (!isNonEmptyString(obj.streamId) || typeof obj.status !== 'number') return null;
      return {
        type: 'res_head',
        streamId: obj.streamId,
        status: Math.trunc(obj.status),
        headers: sanitizeHeaderMap(obj.headers),
      };
    case 'res_chunk':
      if (!isNonEmptyString(obj.streamId) || typeof obj.data !== 'string') return null;
      return {
        type: 'res_chunk',
        streamId: obj.streamId,
        data: Buffer.from(obj.data, 'base64'),
      };
    case 'res_end':
      if (!isNonEmptyString(obj.streamId)) return null;
      return { type: 'res_end', streamId: obj.streamId };
    case 'stream_cancel':
      if (!isNonEmptyString(obj.streamId)) return null;
      return {
        type: 'stream_cancel',
        streamId: obj.streamId,
        ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
      };
    case 'ws_open':
      if (!isNonEmptyString(obj.streamId) || typeof obj.path !== 'string') return null;
      return {
        type: 'ws_open',
        streamId: obj.streamId,
        path: obj.path,
        headers: sanitizeHeaderMap(obj.headers),
        ...(Array.isArray(obj.protocols)
          ? { protocols: obj.protocols.filter((p): p is string => typeof p === 'string') }
          : {}),
      };
    case 'ws_opened':
      if (!isNonEmptyString(obj.streamId)) return null;
      return {
        type: 'ws_opened',
        streamId: obj.streamId,
        ...(typeof obj.protocol === 'string' ? { protocol: obj.protocol } : {}),
        ...(obj.headers ? { headers: sanitizeHeaderMap(obj.headers) } : {}),
      };
    case 'ws_data':
      if (!isNonEmptyString(obj.streamId) || typeof obj.data !== 'string') return null;
      return {
        type: 'ws_data',
        streamId: obj.streamId,
        data: Buffer.from(obj.data, 'base64'),
        isBinary: Boolean(obj.isBinary),
      };
    case 'ws_close': {
      if (!isNonEmptyString(obj.streamId)) return null;
      const rawHttpStatus =
        typeof obj.httpStatus === 'number' && Number.isFinite(obj.httpStatus)
          ? Math.trunc(obj.httpStatus)
          : undefined;
      const httpStatus =
        rawHttpStatus !== undefined && rawHttpStatus >= 400 && rawHttpStatus <= 599
          ? rawHttpStatus
          : undefined;
      return {
        type: 'ws_close',
        streamId: obj.streamId,
        ...(typeof obj.code === 'number' ? { code: Math.trunc(obj.code) } : {}),
        ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }
    case 'push_send': {
      if (!isNonEmptyString(obj.requestId)) return null;
      const parsedPayload = PushSendRequestSchema.safeParse(obj.payload);
      if (!parsedPayload.success) return null;
      return {
        type: 'push_send',
        requestId: obj.requestId,
        payload: parsedPayload.data,
      };
    }
    case 'push_result': {
      if (!isNonEmptyString(obj.requestId) || !obj.result || typeof obj.result !== 'object') return null;
      const res = obj.result as Record<string, unknown>;
      if (typeof res.ok !== 'boolean' || typeof res.status !== 'number') return null;
      return {
        type: 'push_result',
        requestId: obj.requestId,
        result: {
          ok: res.ok,
          status: res.status,
          shouldClearToken: Boolean(res.shouldClearToken),
          ...(typeof res.reason === 'string' ? { reason: res.reason } : {}),
          ...(typeof res.apnsId === 'string' ? { apnsId: res.apnsId } : {}),
          ...(typeof res.dryRun === 'boolean' ? { dryRun: res.dryRun } : {}),
        },
      };
    }
    case 'ping':
      if (typeof obj.ts !== 'number') return null;
      return { type: 'ping', ts: obj.ts };
    case 'pong':
      if (typeof obj.ts !== 'number') return null;
      return { type: 'pong', ts: obj.ts };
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
