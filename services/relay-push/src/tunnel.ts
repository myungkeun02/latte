import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { ApnsService } from './apns.js';
import {
  CHUNK_SIZE_BYTES,
  decodeTunnelFrame,
  DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE,
  DEFAULT_MAX_WS_STREAMS_PER_MACHINE,
  encodeTunnelFrame,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_UPLOAD_BYTES,
  type DecodedTunnelFrame,
  type HeaderMap,
} from './protocol.js';
import type { RelayMachineRegistry } from './registry.js';
import {
  extractBearerToken,
  filterForwardHeaders,
  type RelayLogger,
  type RelaySecurityGuards,
} from './security.js';

export interface TunnelManagerOptions {
  registry: RelayMachineRegistry;
  apns?: ApnsService;
  security?: RelaySecurityGuards;
  log: RelayLogger;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxUploadBytes?: number;
  maxResponseBytes?: number;
  chunkSizeBytes?: number;
  wsOpenTimeoutMs?: number;
  responseHeadTimeoutMs?: number;
  httpStreamIdleTimeoutMs?: number;
  maxHttpStreamsPerMachine?: number;
  maxWsStreamsPerMachine?: number;
  maxConcurrentPushesPerMachine?: number;
  clientWsPingIntervalMs?: number;
  clientWsPongTimeoutMs?: number;
  tunnelHighWaterMarkBytes?: number;
  clientWsMaxBufferedBytes?: number;
  clientResMaxBufferedBytes?: number;
}

export interface ProxyHttpOptions {
  targetPath: string;
  forwardedProto: 'http' | 'https';
  forwardedHost?: string;
  forwardedFor?: string;
  forwardedPrefix?: string;
  /** Optional hook called as soon as response status is known (used by PairingGuard). */
  onResponseStatus?: (status: number) => void;
}

interface ActiveHttpStream {
  streamId: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  headersSent: boolean;
  isSse: boolean;
  bytesReceived: number;
  finished: boolean;
  startedAt: number;
  headTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  drainTimer?: NodeJS.Timeout;
  onResponseStatus?: (status: number) => void;
  cleanup: () => void;
}

interface ActiveWsStream {
  streamId: string;
  clientWs?: WebSocket;
  opened: boolean;
  closed: boolean;
  openTimer?: NodeJS.Timeout;
  pingTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
  awaitingPong?: boolean;
  onOpened?: (protocol?: string) => void;
  onOpenFailed?: (code: number, reason: string) => void;
  cleanupTimers: () => void;
}

interface MachineTunnel {
  machineId: string;
  ws: WebSocket;
  preferBinary: boolean;
  connectedAt: number;
  lastPongAt: number;
  awaitingPong: boolean;
  inFlightPushes: number;
  heartbeatTimer?: NodeJS.Timeout;
  pongTimer?: NodeJS.Timeout;
  httpStreams: Map<string, ActiveHttpStream>;
  wsStreams: Map<string, ActiveWsStream>;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sendJsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function httpStatusText(status: number): string {
  return http.STATUS_CODES[status] ?? 'Bad Gateway';
}

function writeRawHttpUpgradeError(socket: Duplex, status: number, text: string, body?: unknown): void {
  if (socket.destroyed) return;
  const payload = body !== undefined ? JSON.stringify(body) : text;
  const contentType = body !== undefined ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\n` +
      `Content-Type: ${contentType}\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      `Connection: close\r\n\r\n` +
      payload,
  );
  socket.destroy();
}

function headerValueAsLowerString(headers: HeaderMap, name: string): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) {
      return Array.isArray(v) ? (v[0] ?? '').toLowerCase() : v.toLowerCase();
    }
  }
  return '';
}

export class TunnelManager {
  private readonly tunnels = new Map<string, MachineTunnel>();
  private readonly negotiatedProtocols = new WeakMap<http.IncomingMessage, string | undefined>();
  private readonly tunnelWss: WebSocketServer;
  private readonly clientWss: WebSocketServer;
  private readonly registry: RelayMachineRegistry;
  private readonly apns?: ApnsService;
  private readonly security?: RelaySecurityGuards;
  private readonly log: RelayLogger;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxUploadBytes: number;
  private readonly maxResponseBytes: number;
  private readonly chunkSizeBytes: number;
  private readonly wsOpenTimeoutMs: number;
  private readonly responseHeadTimeoutMs: number;
  private readonly httpStreamIdleTimeoutMs: number;
  private readonly maxHttpStreamsPerMachine: number;
  private readonly maxWsStreamsPerMachine: number;
  private readonly maxConcurrentPushesPerMachine: number;
  private readonly clientWsPingIntervalMs: number;
  private readonly clientWsPongTimeoutMs: number;
  private readonly tunnelHighWaterMarkBytes: number;
  private readonly clientWsMaxBufferedBytes: number;
  private readonly clientResMaxBufferedBytes: number;

  constructor(options: TunnelManagerOptions) {
    this.registry = options.registry;
    this.apns = options.apns;
    this.security = options.security;
    this.log = options.log;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_BYTES;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.chunkSizeBytes = options.chunkSizeBytes ?? CHUNK_SIZE_BYTES;
    this.wsOpenTimeoutMs = options.wsOpenTimeoutMs ?? 10_000;
    this.responseHeadTimeoutMs = options.responseHeadTimeoutMs ?? 60_000;
    this.httpStreamIdleTimeoutMs = options.httpStreamIdleTimeoutMs ?? 60_000;
    this.maxHttpStreamsPerMachine = options.maxHttpStreamsPerMachine ?? DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE;
    this.maxWsStreamsPerMachine = options.maxWsStreamsPerMachine ?? DEFAULT_MAX_WS_STREAMS_PER_MACHINE;
    this.maxConcurrentPushesPerMachine = options.maxConcurrentPushesPerMachine ?? 16;
    this.clientWsPingIntervalMs = options.clientWsPingIntervalMs ?? 30_000;
    this.clientWsPongTimeoutMs = options.clientWsPongTimeoutMs ?? 10_000;
    this.tunnelHighWaterMarkBytes = options.tunnelHighWaterMarkBytes ?? 2 * 1024 * 1024;
    this.clientWsMaxBufferedBytes = options.clientWsMaxBufferedBytes ?? 4 * 1024 * 1024;
    this.clientResMaxBufferedBytes = options.clientResMaxBufferedBytes ?? 8 * 1024 * 1024;

    this.tunnelWss = new WebSocketServer({
      noServer: true,
      maxPayload: 2 * 1024 * 1024, // 2 MB per individual WS frame (chunks are 64 KB)
    });
    this.clientWss = new WebSocketServer({
      noServer: true,
      maxPayload: 2 * 1024 * 1024,
      handleProtocols: (protocols, req) => {
        const selected = this.negotiatedProtocols.get(req);
        this.negotiatedProtocols.delete(req);
        if (!selected) return false;
        return protocols.has(selected) ? selected : false;
      },
    });
  }

  isMachineOnline(machineId: string): boolean {
    const tunnel = this.tunnels.get(machineId.toLowerCase());
    return Boolean(tunnel && tunnel.ws.readyState === WebSocket.OPEN);
  }

  connectedMachineCount(): number {
    let count = 0;
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  activeStreamCounts(): { httpStreams: number; wsStreams: number } {
    let httpStreams = 0;
    let wsStreams = 0;
    for (const tunnel of this.tunnels.values()) {
      httpStreams += tunnel.httpStreams.size;
      wsStreams += tunnel.wsStreams.size;
    }
    return { httpStreams, wsStreams };
  }

  disconnectMachine(machineId: string, reason: string, closeCode = 4002): boolean {
    const normalizedId = machineId.toLowerCase();
    const tunnel = this.tunnels.get(normalizedId);
    if (!tunnel) return false;
    this.teardownTunnel(tunnel, reason, true);
    try {
      tunnel.ws.close(closeCode, reason);
    } catch {
      // Already closed
    }
    return true;
  }

  /**
   * Handles Mac daemon outbound tunnel upgrade at `/tunnel/connect?machineId=<id>`.
   */
  handleDaemonUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/tunnel/connect', 'http://localhost');
    const machineId = url.searchParams.get('machineId')?.trim().toLowerCase();
    const encoding = url.searchParams.get('encoding')?.trim().toLowerCase();
    const secret = extractBearerToken(req.headers.authorization);

    if (!machineId || !secret || !this.registry.verify(machineId, secret)) {
      this.log({ level: 'warn', event: 'tunnel_auth_rejected', machineId });
      writeRawHttpUpgradeError(socket, 401, 'Unauthorized', {
        ok: false,
        error: 'invalid_tunnel_credentials',
      });
      return;
    }

    this.tunnelWss.handleUpgrade(req, socket, head, (ws) => {
      this.attachMachineTunnel(machineId, ws, encoding !== 'json');
    });
  }

  private attachMachineTunnel(machineId: string, ws: WebSocket, preferBinary: boolean): void {
    const previous = this.tunnels.get(machineId);
    if (previous) {
      this.teardownTunnel(previous, 'machine_reconnected', false);
      try {
        previous.ws.close(4001, 'replaced_by_new_connection');
      } catch {
        // Ignore close error on stale socket
      }
    }

    const now = Date.now();
    const tunnel: MachineTunnel = {
      machineId,
      ws,
      preferBinary,
      connectedAt: now,
      lastPongAt: now,
      awaitingPong: false,
      inFlightPushes: 0,
      httpStreams: new Map(),
      wsStreams: new Map(),
    };

    this.tunnels.set(machineId, tunnel);
    this.registry.touchLastSeen(machineId);
    this.log({ level: 'info', event: 'tunnel_connected', machineId });

    ws.on('message', (data, isBinary) => {
      const buf = rawDataToBuffer(data);
      const frame = decodeTunnelFrame(buf, isBinary);
      if (!frame) {
        this.log({ level: 'warn', event: 'tunnel_invalid_frame', machineId });
        return;
      }
      this.handleDaemonFrame(tunnel, frame);
    });

    ws.on('pong', () => {
      tunnel.lastPongAt = Date.now();
      tunnel.awaitingPong = false;
      if (tunnel.pongTimer) {
        clearTimeout(tunnel.pongTimer);
        tunnel.pongTimer = undefined;
      }
    });

    ws.on('close', () => {
      this.teardownTunnel(tunnel, 'tunnel_closed', true);
    });

    ws.on('error', () => {
      this.teardownTunnel(tunnel, 'tunnel_error', true);
    });

    this.startHeartbeat(tunnel);
  }

  private startHeartbeat(tunnel: MachineTunnel): void {
    tunnel.heartbeatTimer = setInterval(() => {
      if (tunnel.ws.readyState !== WebSocket.OPEN) {
        this.teardownTunnel(tunnel, 'tunnel_not_open', true);
        return;
      }
      if (tunnel.awaitingPong) {
        this.log({ level: 'warn', event: 'tunnel_heartbeat_timeout', machineId: tunnel.machineId });
        this.teardownTunnel(tunnel, 'heartbeat_timeout', true);
        try {
          tunnel.ws.terminate();
        } catch {
          // Already closed
        }
        return;
      }

      tunnel.awaitingPong = true;
      this.sendFrame(tunnel, { type: 'ping', ts: Date.now() });
      tunnel.pongTimer = setTimeout(() => {
        if (tunnel.awaitingPong) {
          this.log({ level: 'warn', event: 'tunnel_pong_timeout', machineId: tunnel.machineId });
          this.teardownTunnel(tunnel, 'heartbeat_timeout', true);
          try {
            tunnel.ws.terminate();
          } catch {
            // Already closed
          }
        }
      }, this.heartbeatTimeoutMs);
      tunnel.pongTimer.unref?.();
    }, this.heartbeatIntervalMs);
    tunnel.heartbeatTimer.unref?.();
  }

  private teardownTunnel(tunnel: MachineTunnel, reason: string, removeIfCurrent: boolean): void {
    if (tunnel.heartbeatTimer) {
      clearInterval(tunnel.heartbeatTimer);
      tunnel.heartbeatTimer = undefined;
    }
    if (tunnel.pongTimer) {
      clearTimeout(tunnel.pongTimer);
      tunnel.pongTimer = undefined;
    }

    if (removeIfCurrent && this.tunnels.get(tunnel.machineId) === tunnel) {
      this.tunnels.delete(tunnel.machineId);
      this.log({ level: 'info', event: 'tunnel_disconnected', machineId: tunnel.machineId, reason });
    }

    for (const stream of tunnel.httpStreams.values()) {
      stream.finished = true;
      stream.cleanup();
      if (!stream.headersSent) {
        sendJsonResponse(stream.res, 503, { ok: false, error: 'machine_offline' });
      } else if (!stream.res.writableEnded) {
        stream.res.end();
      }
    }
    tunnel.httpStreams.clear();

    for (const wsStream of tunnel.wsStreams.values()) {
      wsStream.closed = true;
      wsStream.cleanupTimers();
      if (!wsStream.opened && wsStream.onOpenFailed) {
        wsStream.onOpenFailed(503, 'machine_offline');
      } else if (wsStream.clientWs && wsStream.clientWs.readyState === WebSocket.OPEN) {
        wsStream.clientWs.close(1011, reason);
      }
    }
    tunnel.wsStreams.clear();
  }

  private sendFrame(tunnel: MachineTunnel, frame: DecodedTunnelFrame): boolean {
    if (tunnel.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const encoded = encodeTunnelFrame(frame, tunnel.preferBinary);
      tunnel.ws.send(encoded.payload, { binary: encoded.binary });
      return true;
    } catch {
      return false;
    }
  }

  private handleDaemonFrame(tunnel: MachineTunnel, frame: DecodedTunnelFrame): void {
    switch (frame.type) {
      case 'ping':
        this.sendFrame(tunnel, { type: 'pong', ts: frame.ts });
        return;
      case 'pong':
        tunnel.lastPongAt = Date.now();
        tunnel.awaitingPong = false;
        if (tunnel.pongTimer) {
          clearTimeout(tunnel.pongTimer);
          tunnel.pongTimer = undefined;
        }
        return;
      case 'res_head':
        this.handleResHead(tunnel, frame.streamId, frame.status, frame.headers);
        return;
      case 'res_chunk':
        this.handleResChunk(tunnel, frame.streamId, frame.data);
        return;
      case 'res_end':
        this.handleResEnd(tunnel, frame.streamId);
        return;
      case 'stream_cancel':
        this.handleDaemonStreamCancel(tunnel, frame.streamId);
        return;
      case 'ws_opened':
        this.handleWsOpened(tunnel, frame.streamId, frame.protocol);
        return;
      case 'ws_data':
        this.handleWsDataFromDaemon(tunnel, frame.streamId, frame.data, frame.isBinary);
        return;
      case 'ws_close':
        this.handleWsCloseFromDaemon(tunnel, frame.streamId, frame.code, frame.reason, frame.httpStatus);
        return;
      case 'push_send':
        void this.handleTunnelPushSend(tunnel, frame.requestId, frame.payload);
        return;
      default:
        return;
    }
  }

  private async handleTunnelPushSend(
    tunnel: MachineTunnel,
    requestId: string,
    payload: Extract<DecodedTunnelFrame, { type: 'push_send' }>['payload'],
  ): Promise<void> {
    if (!this.apns) {
      this.sendFrame(tunnel, {
        type: 'push_result',
        requestId,
        result: {
          ok: false,
          status: 503,
          reason: 'PushNotConfigured',
          shouldClearToken: false,
        },
      });
      return;
    }

    if (this.security) {
      const rate = this.security.perMachine.consume(`push:${tunnel.machineId}`);
      if (!rate.allowed) {
        this.log({
          level: 'warn',
          event: 'tunnel_push_rate_limited',
          machineId: tunnel.machineId,
          status: 429,
        });
        this.sendFrame(tunnel, {
          type: 'push_result',
          requestId,
          result: {
            ok: false,
            status: 429,
            reason: 'RateLimited',
            shouldClearToken: false,
          },
        });
        return;
      }
    }

    if (tunnel.inFlightPushes >= this.maxConcurrentPushesPerMachine) {
      this.log({
        level: 'warn',
        event: 'tunnel_push_concurrency_limited',
        machineId: tunnel.machineId,
        status: 429,
      });
      this.sendFrame(tunnel, {
        type: 'push_result',
        requestId,
        result: {
          ok: false,
          status: 429,
          reason: 'TooManyConcurrentPushes',
          shouldClearToken: false,
        },
      });
      return;
    }

    tunnel.inFlightPushes++;
    try {
      const result = await this.apns.sendPush(payload);
      this.log({
        level: result.ok ? 'info' : 'warn',
        event: 'tunnel_push_send',
        machineId: tunnel.machineId,
        status: result.status,
        reason: result.reason,
      });
      this.sendFrame(tunnel, {
        type: 'push_result',
        requestId,
        result,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'push_error';
      this.log({
        level: 'error',
        event: 'tunnel_push_error',
        machineId: tunnel.machineId,
        reason,
      });
      this.sendFrame(tunnel, {
        type: 'push_result',
        requestId,
        result: {
          ok: false,
          status: 500,
          reason: 'InternalError',
          shouldClearToken: false,
        },
      });
    } finally {
      tunnel.inFlightPushes = Math.max(0, tunnel.inFlightPushes - 1);
    }
  }

  private resetHttpIdleTimer(tunnel: MachineTunnel, stream: ActiveHttpStream): void {
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = undefined;
    }
    if (stream.isSse || stream.finished) return;

    stream.idleTimer = setTimeout(() => {
      if (stream.finished) return;
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(stream.streamId);
      this.log({
        level: 'warn',
        event: 'http_stream_idle_timeout',
        machineId: tunnel.machineId,
        streamId: stream.streamId,
      });
      this.sendFrame(tunnel, { type: 'stream_cancel', streamId: stream.streamId, reason: 'stream_idle_timeout' });
      if (!stream.res.writableEnded) {
        stream.res.destroy(new Error('HTTP stream idle timeout'));
      }
    }, this.httpStreamIdleTimeoutMs);
    stream.idleTimer.unref?.();
  }

  private handleResHead(
    tunnel: MachineTunnel,
    streamId: string,
    status: number,
    rawHeaders: HeaderMap,
  ): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished || stream.headersSent) return;

    if (stream.headTimer) {
      clearTimeout(stream.headTimer);
      stream.headTimer = undefined;
    }

    const sanitized = filterForwardHeaders(rawHeaders);
    const contentType = headerValueAsLowerString(sanitized, 'content-type');
    stream.isSse = contentType.includes('text/event-stream');

    if (stream.isSse) {
      // Zero buffering for SSE streams (dev/stream)
      stream.req.socket?.setNoDelay(true);
      sanitized['cache-control'] = sanitized['cache-control'] ?? 'no-cache, no-transform';
      sanitized['x-accel-buffering'] = 'no';
    }

    stream.headersSent = true;
    stream.onResponseStatus?.(status);

    try {
      stream.res.writeHead(status, sanitized);
      stream.res.flushHeaders();
      this.resetHttpIdleTimer(tunnel, stream);
    } catch {
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(streamId);
      this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'client_write_failed' });
    }
  }

  private handleResChunk(tunnel: MachineTunnel, streamId: string, data: Buffer): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished) return;

    if (!stream.headersSent) {
      this.handleResHead(tunnel, streamId, 200, {});
    }

    stream.bytesReceived += data.length;
    if (!stream.isSse && stream.bytesReceived > this.maxResponseBytes) {
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(streamId);
      this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'response_too_large' });
      stream.res.destroy(new Error('Response exceeded maximum allowed size'));
      return;
    }

    if (stream.res.writableLength + data.length > this.clientResMaxBufferedBytes) {
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(streamId);
      this.log({
        level: 'warn',
        event: 'http_client_backpressure_exceeded',
        machineId: tunnel.machineId,
        streamId,
      });
      this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'slow_client' });
      stream.res.destroy(new Error('Slow HTTP client exceeded buffer limit'));
      return;
    }

    try {
      // Write immediately (critical for SSE zero-buffering)
      stream.res.write(data);
      this.resetHttpIdleTimer(tunnel, stream);
    } catch {
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(streamId);
      this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'client_write_failed' });
    }
  }

  private handleResEnd(tunnel: MachineTunnel, streamId: string): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished) return;
    stream.finished = true;
    stream.cleanup();
    tunnel.httpStreams.delete(streamId);
    if (!stream.headersSent) {
      stream.res.writeHead(204);
    }
    if (!stream.res.writableEnded) {
      stream.res.end();
    }
  }

  private handleDaemonStreamCancel(tunnel: MachineTunnel, streamId: string): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished) return;
    stream.finished = true;
    stream.cleanup();
    tunnel.httpStreams.delete(streamId);
    if (!stream.headersSent) {
      sendJsonResponse(stream.res, 502, { ok: false, error: 'upstream_stream_cancelled' });
    } else if (!stream.res.writableEnded) {
      stream.res.end();
    }
  }

  /**
   * Proxies an HTTP request (JSON REST, SSE stream, binary upload/download, DevWeb) through the
   * target machine's persistent outbound tunnel.
   */
  proxyHttpRequest(
    machineId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyHttpOptions,
  ): void {
    const normalizedId = machineId.toLowerCase();
    const tunnel = this.tunnels.get(normalizedId);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      sendJsonResponse(res, 503, { ok: false, error: 'machine_offline' });
      return;
    }

    if (tunnel.httpStreams.size >= this.maxHttpStreamsPerMachine) {
      this.log({
        level: 'warn',
        event: 'http_stream_limit_exceeded',
        machineId: normalizedId,
        status: 503,
      });
      sendJsonResponse(res, 503, { ok: false, error: 'too_many_streams' });
      return;
    }

    // Reject oversized Content-Length upfront before opening a tunnel stream
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > this.maxUploadBytes) {
      sendJsonResponse(res, 413, { ok: false, error: 'payload_too_large', maxBytes: this.maxUploadBytes });
      return;
    }

    const streamId = crypto.randomUUID();
    const headers = filterForwardHeaders(req.headers);
    headers['x-forwarded-proto'] = opts.forwardedProto;
    if (opts.forwardedHost) headers['x-forwarded-host'] = opts.forwardedHost;
    if (opts.forwardedFor) headers['x-forwarded-for'] = opts.forwardedFor;
    if (opts.forwardedPrefix) headers['x-forwarded-prefix'] = opts.forwardedPrefix;

    let cancelled = false;
    const cancelStream = (reason: string): void => {
      if (cancelled) return;
      cancelled = true;
      const active = tunnel.httpStreams.get(streamId);
      if (active && !active.finished) {
        active.finished = true;
        active.cleanup();
        tunnel.httpStreams.delete(streamId);
        this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason });
      }
    };

    const onResClose = (): void => {
      if (!res.writableFinished) {
        cancelStream('client_disconnected');
      }
    };
    const onReqAborted = (): void => {
      cancelStream('client_aborted');
    };

    res.on('close', onResClose);
    req.on('aborted', onReqAborted);

    const headTimer = setTimeout(() => {
      const active = tunnel.httpStreams.get(streamId);
      if (active && !active.headersSent && !active.finished) {
        active.finished = true;
        active.cleanup();
        tunnel.httpStreams.delete(streamId);
        this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'upstream_timeout' });
        sendJsonResponse(res, 504, { ok: false, error: 'upstream_timeout' });
      }
    }, this.responseHeadTimeoutMs);
    headTimer.unref?.();

    const stream: ActiveHttpStream = {
      streamId,
      req,
      res,
      headersSent: false,
      isSse: false,
      bytesReceived: 0,
      finished: false,
      startedAt: Date.now(),
      headTimer,
      onResponseStatus: opts.onResponseStatus,
      cleanup: () => {
        if (stream.headTimer) {
          clearTimeout(stream.headTimer);
          stream.headTimer = undefined;
        }
        if (stream.idleTimer) {
          clearTimeout(stream.idleTimer);
          stream.idleTimer = undefined;
        }
        if (stream.drainTimer) {
          clearTimeout(stream.drainTimer);
          stream.drainTimer = undefined;
        }
        res.off('close', onResClose);
        req.off('aborted', onReqAborted);
      },
    };

    tunnel.httpStreams.set(streamId, stream);

    const sentOpen = this.sendFrame(tunnel, {
      type: 'req_open',
      streamId,
      method: req.method ?? 'GET',
      path: opts.targetPath,
      headers,
    });

    if (!sentOpen) {
      stream.finished = true;
      stream.cleanup();
      tunnel.httpStreams.delete(streamId);
      sendJsonResponse(res, 503, { ok: false, error: 'machine_offline' });
      return;
    }

    let uploadedBytes = 0;
    let uploadAborted = false;

    const pauseForTunnelDrain = (): void => {
      if (uploadAborted || stream.finished || stream.drainTimer) return;
      req.pause();
      const rawSocket = (tunnel.ws as unknown as { _socket?: Duplex })._socket;
      const resumeIfDrained = (): void => {
        if (stream.drainTimer) {
          clearTimeout(stream.drainTimer);
          stream.drainTimer = undefined;
        }
        if (uploadAborted || stream.finished || tunnel.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        if (tunnel.ws.bufferedAmount <= this.tunnelHighWaterMarkBytes / 2) {
          req.resume();
          return;
        }
        stream.drainTimer = setTimeout(resumeIfDrained, 20);
        stream.drainTimer.unref?.();
      };
      if (rawSocket) {
        rawSocket.once('drain', resumeIfDrained);
      }
      stream.drainTimer = setTimeout(resumeIfDrained, 20);
      stream.drainTimer.unref?.();
    };

    req.on('data', (chunk: Buffer) => {
      if (uploadAborted || stream.finished) return;
      uploadedBytes += chunk.length;
      if (uploadedBytes > this.maxUploadBytes) {
        uploadAborted = true;
        stream.finished = true;
        stream.cleanup();
        tunnel.httpStreams.delete(streamId);
        this.sendFrame(tunnel, { type: 'stream_cancel', streamId, reason: 'upload_too_large' });
        sendJsonResponse(res, 413, { ok: false, error: 'payload_too_large', maxBytes: this.maxUploadBytes });
        req.resume();
        return;
      }

      // Slice into <= 64 KB chunks so large uploads never block concurrent SSE / REST streams
      for (let offset = 0; offset < chunk.length; offset += this.chunkSizeBytes) {
        const slice = chunk.subarray(offset, Math.min(offset + this.chunkSizeBytes, chunk.length));
        if (!this.sendFrame(tunnel, { type: 'req_chunk', streamId, data: slice })) {
          uploadAborted = true;
          return;
        }
      }

      if (tunnel.ws.bufferedAmount > this.tunnelHighWaterMarkBytes) {
        pauseForTunnelDrain();
      }
    });

    req.on('end', () => {
      if (uploadAborted || stream.finished) return;
      this.sendFrame(tunnel, { type: 'req_end', streamId });
    });

    req.on('error', () => {
      cancelStream('client_request_error');
    });
  }

  /**
   * Proxies an incoming client WebSocket (e.g. `/m/v1/app/dev/pty` for SwiftTerm) through the
   * target machine's outbound tunnel.
   */
  proxyWebSocketUpgrade(
    machineId: string,
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    opts: ProxyHttpOptions,
  ): void {
    const normalizedId = machineId.toLowerCase();
    const tunnel = this.tunnels.get(normalizedId);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      writeRawHttpUpgradeError(socket, 503, 'Service Unavailable', {
        ok: false,
        error: 'machine_offline',
      });
      return;
    }

    if (tunnel.wsStreams.size >= this.maxWsStreamsPerMachine) {
      this.log({
        level: 'warn',
        event: 'ws_stream_limit_exceeded',
        machineId: normalizedId,
        status: 503,
      });
      writeRawHttpUpgradeError(socket, 503, 'Service Unavailable', {
        ok: false,
        error: 'too_many_ws_streams',
      });
      return;
    }

    const streamId = crypto.randomUUID();
    const headers = filterForwardHeaders(req.headers);
    headers['x-forwarded-proto'] = opts.forwardedProto;
    if (opts.forwardedHost) headers['x-forwarded-host'] = opts.forwardedHost;
    if (opts.forwardedFor) headers['x-forwarded-for'] = opts.forwardedFor;
    if (opts.forwardedPrefix) headers['x-forwarded-prefix'] = opts.forwardedPrefix;

    const rawProtocols = req.headers['sec-websocket-protocol'];
    const protocols =
      typeof rawProtocols === 'string'
        ? rawProtocols
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean)
        : undefined;

    const wsStream: ActiveWsStream = {
      streamId,
      opened: false,
      closed: false,
      cleanupTimers: () => {
        if (wsStream.openTimer) {
          clearTimeout(wsStream.openTimer);
          wsStream.openTimer = undefined;
        }
        if (wsStream.pingTimer) {
          clearInterval(wsStream.pingTimer);
          wsStream.pingTimer = undefined;
        }
        if (wsStream.pongTimer) {
          clearTimeout(wsStream.pongTimer);
          wsStream.pongTimer = undefined;
        }
      },
    };

    const failUpgrade = (status: number, reason: string): void => {
      if (wsStream.closed) return;
      wsStream.closed = true;
      wsStream.cleanupTimers();
      tunnel.wsStreams.delete(streamId);
      writeRawHttpUpgradeError(socket, status, httpStatusText(status), {
        ok: false,
        error: reason,
      });
    };

    wsStream.onOpenFailed = failUpgrade;
    wsStream.onOpened = (protocol?: string) => {
      if (wsStream.closed) return;
      wsStream.opened = true;
      if (wsStream.openTimer) {
        clearTimeout(wsStream.openTimer);
        wsStream.openTimer = undefined;
      }

      this.negotiatedProtocols.set(req, protocol);
      this.clientWss.handleUpgrade(req, socket, head, (clientWs) => {
        this.negotiatedProtocols.delete(req);
        wsStream.clientWs = clientWs;
        wsStream.awaitingPong = false;

        clientWs.on('pong', () => {
          wsStream.awaitingPong = false;
          if (wsStream.pongTimer) {
            clearTimeout(wsStream.pongTimer);
            wsStream.pongTimer = undefined;
          }
        });

        wsStream.pingTimer = setInterval(() => {
          if (wsStream.closed || clientWs.readyState !== WebSocket.OPEN) {
            wsStream.cleanupTimers();
            return;
          }
          if (wsStream.awaitingPong) {
            wsStream.closed = true;
            wsStream.cleanupTimers();
            tunnel.wsStreams.delete(streamId);
            this.log({
              level: 'warn',
              event: 'client_ws_pong_timeout',
              machineId: normalizedId,
              streamId,
            });
            this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1001, reason: 'client_pong_timeout' });
            try {
              clientWs.terminate();
            } catch {
              // Already closed
            }
            return;
          }
          wsStream.awaitingPong = true;
          try {
            clientWs.ping();
          } catch {
            wsStream.closed = true;
            wsStream.cleanupTimers();
            tunnel.wsStreams.delete(streamId);
            this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1001, reason: 'client_ping_failed' });
            return;
          }
          wsStream.pongTimer = setTimeout(() => {
            if (!wsStream.awaitingPong || wsStream.closed) return;
            wsStream.closed = true;
            wsStream.cleanupTimers();
            tunnel.wsStreams.delete(streamId);
            this.log({
              level: 'warn',
              event: 'client_ws_pong_timeout',
              machineId: normalizedId,
              streamId,
            });
            this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1001, reason: 'client_pong_timeout' });
            try {
              clientWs.terminate();
            } catch {
              // Already closed
            }
          }, this.clientWsPongTimeoutMs);
          wsStream.pongTimer.unref?.();
        }, this.clientWsPingIntervalMs);
        wsStream.pingTimer.unref?.();

        clientWs.on('message', (data, isBinary) => {
          if (wsStream.closed) return;
          this.sendFrame(tunnel, {
            type: 'ws_data',
            streamId,
            data: rawDataToBuffer(data),
            isBinary,
          });
        });

        clientWs.on('close', (code, reasonBuf) => {
          if (wsStream.closed) return;
          wsStream.closed = true;
          wsStream.cleanupTimers();
          tunnel.wsStreams.delete(streamId);
          this.sendFrame(tunnel, {
            type: 'ws_close',
            streamId,
            code,
            reason: reasonBuf.toString('utf8'),
          });
        });

        clientWs.on('error', () => {
          if (wsStream.closed) return;
          wsStream.closed = true;
          wsStream.cleanupTimers();
          tunnel.wsStreams.delete(streamId);
          this.sendFrame(tunnel, {
            type: 'ws_close',
            streamId,
            code: 1011,
            reason: 'client_ws_error',
          });
        });
      });
    };

    wsStream.openTimer = setTimeout(() => {
      if (!wsStream.opened && !wsStream.closed) {
        this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1011, reason: 'ws_open_timeout' });
        failUpgrade(504, 'ws_open_timeout');
      }
    }, this.wsOpenTimeoutMs);
    wsStream.openTimer.unref?.();

    socket.once('close', () => {
      if (!wsStream.opened && !wsStream.closed) {
        wsStream.closed = true;
        if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
        tunnel.wsStreams.delete(streamId);
        this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1001, reason: 'client_aborted_upgrade' });
      }
    });

    tunnel.wsStreams.set(streamId, wsStream);
    const sent = this.sendFrame(tunnel, {
      type: 'ws_open',
      streamId,
      path: opts.targetPath,
      headers,
      ...(protocols && protocols.length > 0 ? { protocols } : {}),
    });

    if (!sent) {
      failUpgrade(503, 'machine_offline');
    }
  }

  private handleWsOpened(tunnel: MachineTunnel, streamId: string, protocol?: string): void {
    const wsStream = tunnel.wsStreams.get(streamId);
    if (!wsStream || wsStream.opened || wsStream.closed) return;
    wsStream.onOpened?.(protocol);
  }

  private handleWsDataFromDaemon(
    tunnel: MachineTunnel,
    streamId: string,
    data: Buffer,
    isBinary: boolean,
  ): void {
    const wsStream = tunnel.wsStreams.get(streamId);
    if (!wsStream || wsStream.closed || !wsStream.clientWs || wsStream.clientWs.readyState !== WebSocket.OPEN) {
      return;
    }
    if (wsStream.clientWs.bufferedAmount + data.length > this.clientWsMaxBufferedBytes) {
      wsStream.closed = true;
      wsStream.cleanupTimers();
      tunnel.wsStreams.delete(streamId);
      this.log({
        level: 'warn',
        event: 'client_ws_backpressure_exceeded',
        machineId: tunnel.machineId,
        streamId,
      });
      this.sendFrame(tunnel, {
        type: 'ws_close',
        streamId,
        code: 1008,
        reason: 'client_backpressure_exceeded',
      });
      try {
        wsStream.clientWs.terminate();
      } catch {
        // Already closed
      }
      return;
    }
    try {
      wsStream.clientWs.send(data, { binary: isBinary });
    } catch {
      wsStream.closed = true;
      wsStream.cleanupTimers();
      tunnel.wsStreams.delete(streamId);
      this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1011, reason: 'client_send_failed' });
    }
  }

  private handleWsCloseFromDaemon(
    tunnel: MachineTunnel,
    streamId: string,
    code?: number,
    reason?: string,
    httpStatus?: number,
  ): void {
    const wsStream = tunnel.wsStreams.get(streamId);
    if (!wsStream || wsStream.closed) return;
    if (!wsStream.opened) {
      const status =
        httpStatus !== undefined && httpStatus >= 400 && httpStatus <= 599 ? httpStatus : 502;
      const defaultReason =
        status === 401
          ? 'unauthorized'
          : status === 403
            ? 'forbidden'
            : 'upstream_ws_rejected';
      wsStream.onOpenFailed?.(status, reason || defaultReason);
      return;
    }
    wsStream.closed = true;
    wsStream.cleanupTimers();
    tunnel.wsStreams.delete(streamId);
    if (wsStream.clientWs && wsStream.clientWs.readyState === WebSocket.OPEN) {
      const safeCode = code && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      wsStream.clientWs.close(safeCode, reason ?? '');
    }
  }

  closeAll(): void {
    for (const tunnel of Array.from(this.tunnels.values())) {
      this.teardownTunnel(tunnel, 'server_shutdown', true);
      try {
        tunnel.ws.close(1001, 'server_shutdown');
      } catch {
        // Ignore
      }
    }
    this.tunnelWss.close();
    this.clientWss.close();
  }
}
