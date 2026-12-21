/**
 * Outbound Cloud Relay Tunnel Client for `@ax-devstudio/daemon`.
 *
 * Connects outbound over WebSocket (`wss://<relay>/tunnel/connect?machineId=<id>`) with Bearer
 * authentication (`Authorization: Bearer <machineSecret>`), matching `@ax-devstudio/relay-push`'s
 * multiplexed binary/JSON frame protocol:
 *   - Forwards incoming `req_open` / `req_chunk` / `req_end` HTTP requests to the local daemon HTTP
 *     server (`127.0.0.1:<localPort>`), injecting `X-Forwarded-Proto: https` and streaming responses
 *     (including long-lived SSE) back frame-by-frame with immediate cancellation on `stream_cancel`.
 *   - Forwards incoming `ws_open` / `ws_data` / `ws_close` upgrades to the local WebSocket endpoint
 *     (e.g. `/m/v1/app/dev/pty`).
 *   - Sends push notification frames (`push_send` → `push_result`) over the active tunnel.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocket, type RawData } from 'ws';

const CHUNK_SIZE_BYTES = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 1024 * 1024;
const LOW_WS_BUFFERED_BYTES = 256 * 1024;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const BINARY_FRAME_KIND = {
  REQ_CHUNK: 0x01,
  RES_CHUNK: 0x02,
  WS_DATA: 0x03,
} as const;
const WS_DATA_FLAG_BINARY = 0x01;

export type HeaderMap = Record<string, string | string[]>;

export interface RelayPushResult {
  ok: boolean;
  status: number;
  reason?: string;
  shouldClearToken: boolean;
  apnsId?: string;
  dryRun?: boolean;
}

type DecodedFrame =
  | { type: 'req_open'; streamId: string; method: string; path: string; headers: HeaderMap }
  | { type: 'req_chunk'; streamId: string; data: Buffer }
  | { type: 'req_end'; streamId: string }
  | { type: 'res_head'; streamId: string; status: number; headers: HeaderMap }
  | { type: 'res_chunk'; streamId: string; data: Buffer }
  | { type: 'res_end'; streamId: string }
  | { type: 'stream_cancel'; streamId: string; reason?: string }
  | { type: 'ws_open'; streamId: string; path: string; headers: HeaderMap; protocols?: string[] }
  | { type: 'ws_opened'; streamId: string; protocol?: string; headers?: HeaderMap }
  | { type: 'ws_data'; streamId: string; data: Buffer; isBinary: boolean }
  | { type: 'ws_close'; streamId: string; code?: number; reason?: string; httpStatus?: number }
  | { type: 'push_send'; requestId: string; payload: Record<string, unknown> }
  | { type: 'push_result'; requestId: string; result: RelayPushResult }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number };

function encodeBinaryChunkFrame(kind: number, streamId: string, payload: Buffer, flags = 0): Buffer {
  const idBuf = Buffer.from(streamId, 'utf8');
  const frame = Buffer.allocUnsafe(4 + idBuf.length + payload.length);
  frame[0] = kind;
  frame[1] = flags & 0xff;
  frame.writeUInt16BE(idBuf.length, 2);
  idBuf.copy(frame, 4);
  payload.copy(frame, 4 + idBuf.length);
  return frame;
}

function decodeBinaryChunkFrame(buf: Buffer): DecodedFrame | null {
  if (buf.length < 5) return null;
  const kind = buf[0];
  const flags = buf[1] ?? 0;
  const idLen = buf.readUInt16BE(2);
  if (idLen === 0 || 4 + idLen > buf.length) return null;
  const streamId = buf.subarray(4, 4 + idLen).toString('utf8');
  const data = buf.subarray(4 + idLen);
  if (kind === BINARY_FRAME_KIND.REQ_CHUNK) return { type: 'req_chunk', streamId, data };
  if (kind === BINARY_FRAME_KIND.RES_CHUNK) return { type: 'res_chunk', streamId, data };
  if (kind === BINARY_FRAME_KIND.WS_DATA) {
    return { type: 'ws_data', streamId, data, isBinary: (flags & WS_DATA_FLAG_BINARY) !== 0 };
  }
  return null;
}

function decodeFrame(raw: Buffer, isBinary: boolean): DecodedFrame | null {
  if (isBinary) return decodeBinaryChunkFrame(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  switch (o.type) {
    case 'req_open':
      return {
        type: 'req_open',
        streamId: String(o.streamId ?? ''),
        method: String(o.method ?? 'GET'),
        path: String(o.path ?? '/'),
        headers: (o.headers && typeof o.headers === 'object' ? o.headers : {}) as HeaderMap,
      };
    case 'req_chunk':
      return {
        type: 'req_chunk',
        streamId: String(o.streamId ?? ''),
        data: Buffer.from(String(o.data ?? ''), 'base64'),
      };
    case 'req_end':
      return { type: 'req_end', streamId: String(o.streamId ?? '') };
    case 'stream_cancel':
      return {
        type: 'stream_cancel',
        streamId: String(o.streamId ?? ''),
        ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
      };
    case 'ws_open':
      return {
        type: 'ws_open',
        streamId: String(o.streamId ?? ''),
        path: String(o.path ?? '/'),
        headers: (o.headers && typeof o.headers === 'object' ? o.headers : {}) as HeaderMap,
        ...(Array.isArray(o.protocols) ? { protocols: o.protocols.filter((x): x is string => typeof x === 'string') } : {}),
      };
    case 'ws_data':
      return {
        type: 'ws_data',
        streamId: String(o.streamId ?? ''),
        data: Buffer.from(String(o.data ?? ''), 'base64'),
        isBinary: Boolean(o.isBinary),
      };
    case 'ws_close':
      return {
        type: 'ws_close',
        streamId: String(o.streamId ?? ''),
        ...(typeof o.code === 'number' ? { code: o.code } : {}),
        ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
        ...(typeof o.httpStatus === 'number' ? { httpStatus: o.httpStatus } : {}),
      };
    case 'push_result': {
      const res = o.result as Record<string, unknown> | undefined;
      if (!res) return null;
      return {
        type: 'push_result',
        requestId: String(o.requestId ?? ''),
        result: {
          ok: Boolean(res.ok),
          status: Number(res.status) || 500,
          shouldClearToken: Boolean(res.shouldClearToken),
          ...(typeof res.reason === 'string' ? { reason: res.reason } : {}),
          ...(typeof res.apnsId === 'string' ? { apnsId: res.apnsId } : {}),
          ...(typeof res.dryRun === 'boolean' ? { dryRun: res.dryRun } : {}),
        },
      };
    }
    case 'ping':
      return { type: 'ping', ts: Number(o.ts) || Date.now() };
    case 'pong':
      return { type: 'pong', ts: Number(o.ts) || Date.now() };
    default:
      return null;
  }
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function buildRelayWsUrl(relayUrl: string, machineId: string, preferBinary = true): string {
  const normalized = relayUrl.trim().replace(/\/+$/, '');
  const u = new URL(normalized.includes('://') ? normalized : `https://${normalized}`);
  u.protocol = u.protocol === 'http:' || u.protocol === 'ws:' ? 'ws:' : 'wss:';
  u.pathname = '/tunnel/connect';
  u.searchParams.set('machineId', machineId);
  u.searchParams.set('encoding', preferBinary ? 'binary' : 'json');
  return u.toString();
}

export interface RegisterMachineInput {
  relayUrl: string;
  machineId?: string;
  registrationToken?: string;
  label?: string;
  fetchImpl?: typeof fetch;
}

export interface RegisterMachineResult {
  machineId: string;
  machineSecret: string;
  relayUrl?: string;
  fallbackUrl?: string;
  tunnelUrl?: string;
}

export async function registerMachine(input: RegisterMachineInput): Promise<RegisterMachineResult> {
  const fetchFn = input.fetchImpl ?? fetch;
  const base = input.relayUrl.trim().replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (input.registrationToken?.trim()) {
    headers['X-Registration-Token'] = input.registrationToken.trim();
  }
  const body: Record<string, string> = {};
  if (input.machineId?.trim()) body.machineId = input.machineId.trim();
  if (input.label?.trim()) body.label = input.label.trim();

  const res = await fetchFn(`${base}/v1/machines/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errCode = typeof parsed.error === 'string' ? parsed.error : `http_${res.status}`;
    throw new Error(`Relay registration failed (${res.status}): ${errCode}`);
  }
  const machineId = typeof parsed.machineId === 'string' ? parsed.machineId.trim() : '';
  const machineSecret = typeof parsed.machineSecret === 'string' ? parsed.machineSecret.trim() : '';
  if (!machineId || !machineSecret) {
    throw new Error('Relay registration response missing machineId or machineSecret');
  }
  return {
    machineId,
    machineSecret,
    ...(typeof parsed.relayUrl === 'string' ? { relayUrl: parsed.relayUrl } : {}),
    ...(typeof parsed.fallbackUrl === 'string' ? { fallbackUrl: parsed.fallbackUrl } : {}),
    ...(typeof parsed.tunnelUrl === 'string' ? { tunnelUrl: parsed.tunnelUrl } : {}),
  };
}

export interface RelayTunnelClientOptions {
  relayUrl: string;
  machineId: string;
  machineSecret: string;
  localPort: number;
  localHost?: string;
  preferBinary?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  onStateChange?: (connected: boolean) => void;
  onAuthError?: (statusCode: number) => void;
  onLog?: (line: string) => void;
}

interface HttpStreamEntry {
  req: http.ClientRequest;
  cancel: () => void;
}

export class RelayTunnelClient {
  private ws?: WebSocket;
  private stopped = false;
  private connected = false;
  private authRejectedCode?: number;
  private reconnectTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private pongTimer?: NodeJS.Timeout;
  private drainTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private readonly localHost: string;
  private readonly preferBinary: boolean;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly httpStreams = new Map<string, HttpStreamEntry>();
  private readonly wsStreams = new Map<string, WebSocket>();
  private readonly pausedResumers = new Set<() => void>();
  private readonly pushPending = new Map<
    string,
    { resolve: (r: RelayPushResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(private readonly opts: RelayTunnelClientOptions) {
    this.localHost = opts.localHost ?? '127.0.0.1';
    this.preferBinary = opts.preferBinary ?? true;
    this.pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.connected && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  get authRejected(): boolean {
    return this.authRejectedCode !== undefined;
  }

  start(): void {
    this.stopped = false;
    this.authRejectedCode = undefined;
    this.reconnectAttempt = 0;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.clearHeartbeat();
    this.clearDrainTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.cleanupStreams('client_stopped');
    const ws = this.ws;
    this.ws = undefined;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        try {
          ws.close(1000, 'daemon_shutdown');
        } catch {
          resolve();
        }
        setTimeout(resolve, 1000).unref?.();
      });
    }
  }

  /** Sends a push payload directly over the active relay tunnel WebSocket. */
  sendPushOverTunnel(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<RelayPushResult> {
    if (!this.isConnected) {
      return Promise.reject(new Error('relay_tunnel_disconnected'));
    }
    const requestId = crypto.randomUUID();
    return new Promise<RelayPushResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pushPending.delete(requestId);
        reject(new Error('relay_push_timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pushPending.set(requestId, { resolve, reject, timer });
      this.sendJson({ type: 'push_send', requestId, payload });
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const url = buildRelayWsUrl(this.opts.relayUrl, this.opts.machineId, this.preferBinary);
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.opts.machineSecret}`,
      },
      handshakeTimeout: 15_000,
    });
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.authRejectedCode = undefined;
      this.reconnectAttempt = 0;
      this.startHeartbeat(ws);
      this.opts.onLog?.(`[relay] connected to ${this.opts.relayUrl} as ${this.opts.machineId}`);
      this.opts.onStateChange?.(true);
    });

    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      if (this.ws === ws) {
        this.ws = undefined;
        this.clearHeartbeat();
      }
      this.connected = false;
      this.opts.onStateChange?.(false);
      if (code === 401 || code === 403) {
        this.handleAuthRejection(code);
      } else {
        this.opts.onLog?.(`[relay] unexpected HTTP response ${code} during tunnel handshake`);
        if (!this.stopped) this.scheduleReconnect();
      }
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    });

    ws.on('message', (data, isBinary) => {
      this.clearPongWatchdog();
      const frame = decodeFrame(rawToBuffer(data), isBinary);
      if (!frame) return;
      this.handleFrame(frame);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws === ws) {
        this.ws = undefined;
        this.clearHeartbeat();
        this.clearDrainTimer();
      }
      this.connected = false;
      this.cleanupStreams('tunnel_closed');
      this.opts.onStateChange?.(false);
      const reason = reasonBuf?.toString('utf8') || '';
      this.opts.onLog?.(`[relay] disconnected (code=${code}${reason ? ` reason=${reason}` : ''})`);
      if (!this.stopped) this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      const m = /Unexpected server response:\s*(401|403)\b/.exec(err.message);
      if (m) {
        this.handleAuthRejection(Number(m[1]));
        return;
      }
      this.opts.onLog?.(`[relay] socket error: ${err.message}`);
    });
  }

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeat();
    if (this.pingIntervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.clearHeartbeat();
        return;
      }
      this.sendJson({ type: 'ping', ts: Date.now() });
      if (!this.pongTimer && this.pongTimeoutMs > 0) {
        this.pongTimer = setTimeout(() => {
          this.pongTimer = undefined;
          if (this.ws === ws && !this.stopped) {
            this.opts.onLog?.('[relay] pong watchdog timeout; terminating dead tunnel');
            try {
              ws.terminate();
            } catch {
              /* ignore */
            }
          }
        }, this.pongTimeoutMs);
        this.pongTimer.unref?.();
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private clearPongWatchdog(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private clearHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    this.clearPongWatchdog();
  }

  private clearDrainTimer(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    this.pausedResumers.clear();
  }

  private pauseUntilDrained(pauseFn: () => void, resumeFn: () => void): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount <= MAX_WS_BUFFERED_BYTES) return;
    try {
      pauseFn();
    } catch {
      return;
    }
    this.pausedResumers.add(resumeFn);
    this.scheduleDrainCheck();
  }

  private scheduleDrainCheck(): void {
    if (this.drainTimer || this.pausedResumers.size === 0) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount <= LOW_WS_BUFFERED_BYTES) {
        const toResume = [...this.pausedResumers];
        this.pausedResumers.clear();
        for (const fn of toResume) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      this.scheduleDrainCheck();
    }, 25);
    this.drainTimer.unref?.();
  }

  private handleAuthRejection(statusCode: number): void {
    if (this.authRejectedCode !== undefined) return;
    this.authRejectedCode = statusCode;
    this.stopped = true;
    this.connected = false;
    this.clearHeartbeat();
    this.clearDrainTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.opts.onLog?.(
      `Relay rejected machine credentials (${statusCode}). Run 'ax-devstudio relay register --relay ${this.opts.relayUrl}' to register this machine.`,
    );
    this.opts.onAuthError?.(statusCode);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = this.opts.reconnectBaseMs ?? 1000;
    const max = this.opts.reconnectMaxMs ?? 30_000;
    const exp = Math.min(max, base * 2 ** Math.min(this.reconnectAttempt, 6));
    const jitter = Math.round(exp * (0.8 + Math.random() * 0.4));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, jitter);
    this.reconnectTimer.unref?.();
  }

  private sendJson(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {
      /* close event handles cleanup */
    }
  }

  private sendResChunk(streamId: string, chunk: Buffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE_BYTES) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      const slice = chunk.subarray(offset, Math.min(chunk.length, offset + CHUNK_SIZE_BYTES));
      try {
        if (this.preferBinary) {
          this.ws.send(encodeBinaryChunkFrame(BINARY_FRAME_KIND.RES_CHUNK, streamId, slice), { binary: true });
        } else {
          this.sendJson({ type: 'res_chunk', streamId, data: slice.toString('base64') });
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  private sendWsData(streamId: string, data: Buffer, isBinary: boolean): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      if (this.preferBinary) {
        this.ws.send(
          encodeBinaryChunkFrame(BINARY_FRAME_KIND.WS_DATA, streamId, data, isBinary ? WS_DATA_FLAG_BINARY : 0),
          { binary: true },
        );
      } else {
        this.sendJson({ type: 'ws_data', streamId, data: data.toString('base64'), isBinary });
      }
      return true;
    } catch {
      return false;
    }
  }

  private handleFrame(frame: DecodedFrame): void {
    switch (frame.type) {
      case 'ping':
        this.sendJson({ type: 'pong', ts: frame.ts });
        return;
      case 'pong':
        this.clearPongWatchdog();
        return;
      case 'req_open':
        this.openLocalHttp(frame);
        return;
      case 'req_chunk': {
        const entry = this.httpStreams.get(frame.streamId);
        if (entry && !entry.req.destroyed) entry.req.write(frame.data);
        return;
      }
      case 'req_end': {
        const entry = this.httpStreams.get(frame.streamId);
        if (entry && !entry.req.destroyed) entry.req.end();
        return;
      }
      case 'stream_cancel': {
        const entry = this.httpStreams.get(frame.streamId);
        if (entry) {
          this.httpStreams.delete(frame.streamId);
          entry.cancel();
        }
        const ws = this.wsStreams.get(frame.streamId);
        if (ws) {
          this.wsStreams.delete(frame.streamId);
          try {
            ws.close(1000, frame.reason ?? 'cancelled');
          } catch {
            /* ignore */
          }
        }
        return;
      }
      case 'ws_open':
        this.openLocalWs(frame);
        return;
      case 'ws_data': {
        const localWs = this.wsStreams.get(frame.streamId);
        if (localWs && localWs.readyState === WebSocket.OPEN) {
          localWs.send(frame.data, { binary: frame.isBinary });
        }
        return;
      }
      case 'ws_close': {
        const localWs = this.wsStreams.get(frame.streamId);
        if (localWs) {
          this.wsStreams.delete(frame.streamId);
          try {
            localWs.close(frame.code ?? 1000, frame.reason ?? '');
          } catch {
            /* ignore */
          }
        }
        return;
      }
      case 'push_result': {
        const pending = this.pushPending.get(frame.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pushPending.delete(frame.requestId);
          pending.resolve(frame.result);
        }
        return;
      }
      default:
        return;
    }
  }

  private openLocalHttp(frame: Extract<DecodedFrame, { type: 'req_open' }>): void {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(frame.headers)) {
      const low = k.toLowerCase();
      if (low === 'connection' || low === 'upgrade' || low === 'keep-alive' || low === 'transfer-encoding') continue;
      headers[k] = v;
    }
    headers['x-forwarded-proto'] = 'https';
    headers['host'] = `${this.localHost}:${this.opts.localPort}`;

    let headSent = false;
    let cancelled = false;
    let activeRes: http.IncomingMessage | undefined;

    const localReq = http.request(
      {
        hostname: this.localHost,
        port: this.opts.localPort,
        method: frame.method,
        path: frame.path.startsWith('/') ? frame.path : `/${frame.path}`,
        headers,
      },
      (localRes) => {
        activeRes = localRes;
        if (cancelled) {
          localRes.destroy();
          return;
        }
        const resHeaders: HeaderMap = {};
        for (const [k, v] of Object.entries(localRes.headers)) {
          if (v === undefined) continue;
          const low = k.toLowerCase();
          if (low === 'connection' || low === 'keep-alive' || low === 'transfer-encoding') continue;
          resHeaders[k] = v;
        }
        headSent = true;
        this.sendJson({
          type: 'res_head',
          streamId: frame.streamId,
          status: localRes.statusCode ?? 200,
          headers: resHeaders,
        });

        const resumeRes = () => {
          if (!cancelled && !localRes.destroyed) localRes.resume();
        };
        localRes.on('data', (chunk: Buffer) => {
          if (cancelled) return;
          const ok = this.sendResChunk(frame.streamId, chunk);
          if (!ok) {
            cancelled = true;
            this.httpStreams.delete(frame.streamId);
            localRes.destroy();
            return;
          }
          this.pauseUntilDrained(() => localRes.pause(), resumeRes);
        });
        localRes.on('end', () => {
          this.pausedResumers.delete(resumeRes);
          this.httpStreams.delete(frame.streamId);
          if (cancelled) return;
          this.sendJson({ type: 'res_end', streamId: frame.streamId });
        });
        localRes.on('error', () => {
          this.pausedResumers.delete(resumeRes);
          this.httpStreams.delete(frame.streamId);
          if (cancelled) return;
          this.sendJson({ type: 'stream_cancel', streamId: frame.streamId, reason: 'local_response_error' });
        });
      },
    );

    localReq.on('error', () => {
      this.httpStreams.delete(frame.streamId);
      if (cancelled) return;
      if (headSent) {
        this.sendJson({ type: 'stream_cancel', streamId: frame.streamId, reason: 'local_request_error' });
        return;
      }
      headSent = true;
      this.sendJson({
        type: 'res_head',
        streamId: frame.streamId,
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
      this.sendResChunk(frame.streamId, Buffer.from(JSON.stringify({ ok: false, error: 'local_daemon_unreachable' })));
      this.sendJson({ type: 'res_end', streamId: frame.streamId });
    });

    this.httpStreams.set(frame.streamId, {
      req: localReq,
      cancel: () => {
        cancelled = true;
        try {
          activeRes?.destroy();
        } catch {
          /* ignore */
        }
        try {
          localReq.destroy();
        } catch {
          /* ignore */
        }
      },
    });
  }

  private openLocalWs(frame: Extract<DecodedFrame, { type: 'ws_open' }>): void {
    const targetPath = frame.path.startsWith('/') ? frame.path : `/${frame.path}`;
    const targetUrl = `ws://${this.localHost}:${this.opts.localPort}${targetPath}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(frame.headers)) {
      const low = k.toLowerCase();
      if (low === 'authorization' || low === 'cookie' || low === 'x-app-version' || low === 'x-app-platform') {
        headers[k] = Array.isArray(v) ? v.join('; ') : v;
      }
    }
    headers['x-forwarded-proto'] = 'https';

    const localWs = new WebSocket(targetUrl, frame.protocols, { headers, handshakeTimeout: 10_000 });
    this.wsStreams.set(frame.streamId, localWs);

    let closed = false;
    const emitWsClose = (payload: { code?: number; reason?: string; httpStatus?: number }) => {
      if (closed) return;
      closed = true;
      this.wsStreams.delete(frame.streamId);
      this.sendJson({
        type: 'ws_close',
        streamId: frame.streamId,
        ...payload,
      });
    };

    localWs.on('unexpected-response', (_req, res) => {
      res.resume();
      const code = res.statusCode ?? 502;
      emitWsClose({
        code: 1008,
        reason: code === 401 ? 'unauthorized' : code === 403 ? 'forbidden' : `http_${code}`,
        httpStatus: code,
      });
      try {
        localWs.terminate();
      } catch {
        /* ignore */
      }
    });

    localWs.on('open', () => {
      if (closed) return;
      this.sendJson({
        type: 'ws_opened',
        streamId: frame.streamId,
        ...(localWs.protocol ? { protocol: localWs.protocol } : {}),
      });
    });

    const rawSock = () =>
      (localWs as unknown as { _socket?: { pause?: () => void; resume?: () => void } })._socket;
    const resumeLocalWs = () => {
      if (!closed) rawSock()?.resume?.();
    };
    localWs.on('message', (data, isBinary) => {
      if (closed) return;
      const ok = this.sendWsData(frame.streamId, rawToBuffer(data), isBinary);
      if (!ok) {
        emitWsClose({ code: 1011, reason: 'tunnel_write_failed' });
        return;
      }
      this.pauseUntilDrained(() => rawSock()?.pause?.(), resumeLocalWs);
    });

    localWs.on('close', (code, reasonBuf) => {
      this.pausedResumers.delete(resumeLocalWs);
      emitWsClose({
        code,
        reason: reasonBuf?.toString('utf8') || '',
      });
    });

    localWs.on('error', (err) => {
      this.pausedResumers.delete(resumeLocalWs);
      emitWsClose({
        code: 1011,
        reason: err.message.slice(0, 120),
      });
    });
  }

  private cleanupStreams(reason: string): void {
    for (const entry of this.httpStreams.values()) {
      entry.cancel();
    }
    this.httpStreams.clear();
    for (const ws of this.wsStreams.values()) {
      try {
        ws.close(1001, reason);
      } catch {
        /* ignore */
      }
    }
    this.wsStreams.clear();
    for (const [, pending] of this.pushPending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pushPending.clear();
  }
}
