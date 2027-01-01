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
  sendJson,
  sendPayloadTooLarge,
  singleHeader,
  writeUpgradeError,
  type RelayLogger,
  type RelaySecurityGuards,
} from './security.js';

export const TUNNEL_CONN_EPOCH_HEADER = 'x-latte-conn-epoch';
export const TUNNEL_CLOSE_AUTH_FAILED = 4401;
export const TUNNEL_CLOSE_REPLACED = 4409;
export const TUNNEL_CLOSE_RATE_LIMITED = 4429;

export function parseConnectionEpoch(raw: string | string[] | undefined): number | undefined {
  const value = singleHeader(raw);
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

const DEFAULT_TUNNEL_LIMITS = {
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
  maxUploadBytes: MAX_UPLOAD_BYTES,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  chunkSizeBytes: CHUNK_SIZE_BYTES,
  wsOpenTimeoutMs: 10_000,
  responseHeadTimeoutMs: 60_000,
  httpStreamIdleTimeoutMs: 60_000,
  maxHttpStreamsPerMachine: DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE,
  maxWsStreamsPerMachine: DEFAULT_MAX_WS_STREAMS_PER_MACHINE,
  maxConcurrentPushesPerMachine: 16,
  clientWsPingIntervalMs: 30_000,
  clientWsPongTimeoutMs: 10_000,
  tunnelHighWaterMarkBytes: 2 * 1024 * 1024,
  clientWsMaxBufferedBytes: 4 * 1024 * 1024,
  clientResMaxBufferedBytes: 8 * 1024 * 1024,
};

type TunnelLimits = typeof DEFAULT_TUNNEL_LIMITS;

export interface TunnelManagerOptions extends Partial<TunnelLimits> {
  registry: RelayMachineRegistry;
  apns?: ApnsService;
  security?: RelaySecurityGuards;
  log: RelayLogger;
}

export interface ProxyHttpOptions {
  targetPath: string;
  forwardedProto: 'http' | 'https';
  forwardedHost?: string;
  forwardedFor?: string;
  forwardedPrefix?: string;
  onResponseStatus?: (status: number) => void;
}

interface WsWatchdog {
  markPong: () => void;
  stop: () => void;
}

interface ActiveHttpStream {
  streamId: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  headersSent: boolean;
  isSse: boolean;
  bytesReceived: number;
  finished: boolean;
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
  watchdog?: WsWatchdog;
  onOpened?: (protocol?: string) => void;
  onOpenFailed?: (code: number, reason: string) => void;
  cleanupTimers: () => void;
}

interface MachineTunnel {
  machineId: string;
  ws: WebSocket;
  preferBinary: boolean;
  connectionEpoch: number;
  inFlightPushes: number;
  watchdog?: WsWatchdog;
  httpStreams: Map<string, ActiveHttpStream>;
  wsStreams: Map<string, ActiveWsStream>;
}

const rawDataToBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

function safeCall(fn: () => void): void {
  try { fn(); } catch { /* already closed */ }
}

function clearTimer(timer: NodeJS.Timeout | undefined): undefined {
  if (timer) clearTimeout(timer);
  return undefined;
}

function headerValueLower(headers: HeaderMap, name: string): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) return (Array.isArray(v) ? (v[0] ?? '') : v).toLowerCase();
  }
  return '';
}

function buildForwardedHeaders(req: http.IncomingMessage, opts: ProxyHttpOptions): HeaderMap {
  const headers = filterForwardHeaders(req.headers);
  delete headers['cf-connecting-ip'];
  delete headers['x-real-ip'];
  delete headers['x-forwarded-for'];
  headers['x-forwarded-proto'] = opts.forwardedProto;
  if (opts.forwardedHost) headers['x-forwarded-host'] = opts.forwardedHost;
  if (opts.forwardedFor) headers['x-forwarded-for'] = opts.forwardedFor;
  if (opts.forwardedPrefix) headers['x-forwarded-prefix'] = opts.forwardedPrefix;
  return headers;
}

/** Shared ping/pong liveness watchdog for both daemon tunnels and proxied client WebSockets. */
function startWsWatchdog(opts: {
  ws: WebSocket;
  intervalMs: number;
  timeoutMs: number;
  sendPing: () => boolean;
  onTimeout: (stage: 'interval' | 'pong') => void;
  onNotOpen?: () => void;
}): WsWatchdog {
  let awaitingPong = false;
  let pongTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;

  const stop = () => {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = undefined; }
    pongTimer = clearTimer(pongTimer);
  };
  const markPong = () => {
    awaitingPong = false;
    pongTimer = clearTimer(pongTimer);
  };

  opts.ws.on('pong', markPong);
  pingTimer = setInterval(() => {
    if (opts.ws.readyState !== WebSocket.OPEN) {
      stop();
      opts.onNotOpen?.();
      return;
    }
    if (awaitingPong) {
      stop();
      opts.onTimeout('interval');
      return;
    }
    awaitingPong = true;
    if (!opts.sendPing()) {
      stop();
      return;
    }
    pongTimer = setTimeout(() => {
      if (awaitingPong) {
        stop();
        opts.onTimeout('pong');
      }
    }, opts.timeoutMs);
    pongTimer.unref?.();
  }, opts.intervalMs);
  pingTimer.unref?.();

  return { markPong, stop };
}

export class TunnelManager {
  private readonly tunnels = new Map<string, MachineTunnel>();
  private readonly lastEpochByMachine = new Map<string, number>();
  private readonly negotiatedProtocols = new WeakMap<http.IncomingMessage, string | undefined>();
  private readonly tunnelWss: WebSocketServer;
  private readonly clientWss: WebSocketServer;
  private readonly registry: RelayMachineRegistry;
  private readonly apns?: ApnsService;
  private readonly security?: RelaySecurityGuards;
  private readonly log: RelayLogger;
  private readonly limits: TunnelLimits;

  constructor(options: TunnelManagerOptions) {
    this.registry = options.registry;
    this.apns = options.apns;
    this.security = options.security;
    this.log = options.log;
    this.limits = { ...DEFAULT_TUNNEL_LIMITS };
    for (const key of Object.keys(DEFAULT_TUNNEL_LIMITS) as Array<keyof TunnelLimits>) {
      if (options[key] !== undefined) this.limits[key] = options[key]!;
    }

    const maxPayload = 2 * 1024 * 1024;
    this.tunnelWss = new WebSocketServer({ noServer: true, maxPayload });
    this.clientWss = new WebSocketServer({
      noServer: true,
      maxPayload,
      handleProtocols: (protocols, req) => {
        const selected = this.negotiatedProtocols.get(req);
        this.negotiatedProtocols.delete(req);
        return selected && protocols.has(selected) ? selected : false;
      },
    });
  }

  private getOpenTunnel(machineId: string): MachineTunnel | undefined {
    const tunnel = this.tunnels.get(machineId.toLowerCase());
    return tunnel && tunnel.ws.readyState === WebSocket.OPEN ? tunnel : undefined;
  }

  isMachineOnline(machineId: string): boolean { return this.getOpenTunnel(machineId) !== undefined; }

  getConnectionEpoch(machineId: string): number | undefined {
    const normalized = machineId.toLowerCase();
    return this.tunnels.get(normalized)?.connectionEpoch ?? this.lastEpochByMachine.get(normalized);
  }

  clearMachineEpoch(machineId: string): void {
    this.lastEpochByMachine.delete(machineId.toLowerCase());
  }

  connectedMachineCount(): number {
    let count = 0;
    for (const tunnel of this.tunnels.values()) if (tunnel.ws.readyState === WebSocket.OPEN) count++;
    return count;
  }

  activeStreamCounts(): { httpStreams: number; wsStreams: number } {
    let httpStreams = 0;
    let wsStreams = 0;
    for (const t of this.tunnels.values()) { httpStreams += t.httpStreams.size; wsStreams += t.wsStreams.size; }
    return { httpStreams, wsStreams };
  }

  disconnectMachine(machineId: string, reason: string, closeCode = 4002): boolean {
    const normalized = machineId.toLowerCase();
    if (closeCode === 4003) this.lastEpochByMachine.delete(normalized);
    const tunnel = this.tunnels.get(normalized);
    if (!tunnel) return false;
    this.teardownTunnel(tunnel, reason, true);
    safeCall(() => tunnel.ws.close(closeCode, reason));
    return true;
  }

  handleDaemonUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/tunnel/connect', 'http://localhost');
    const machineId = url.searchParams.get('machineId')?.trim().toLowerCase();
    const secret = extractBearerToken(req.headers.authorization);

    if (!machineId || !secret || !this.registry.verify(machineId, secret)) {
      this.log({ level: 'warn', event: 'tunnel_auth_rejected', machineId });
      writeUpgradeError(socket, 401, 'Unauthorized', { ok: false, error: 'invalid_tunnel_credentials' });
      return;
    }

    const preferBinary = url.searchParams.get('encoding')?.trim().toLowerCase() !== 'json';
    const incomingEpoch = parseConnectionEpoch(req.headers[TUNNEL_CONN_EPOCH_HEADER]);
    this.tunnelWss.handleUpgrade(req, socket, head, (ws) => this.attachMachineTunnel(machineId, ws, preferBinary, incomingEpoch));
  }

  private attachMachineTunnel(machineId: string, ws: WebSocket, preferBinary: boolean, incomingEpoch?: number): void {
    const previous = this.tunnels.get(machineId);
    const currentEpoch = Math.max(previous?.connectionEpoch ?? 0, this.lastEpochByMachine.get(machineId) ?? 0);

    if (incomingEpoch !== undefined && incomingEpoch < currentEpoch) {
      this.log({
        level: 'warn',
        event: 'tunnel_stale_epoch_rejected',
        machineId,
        reason: `epoch=${incomingEpoch}<${currentEpoch}`,
      });
      safeCall(() => ws.close(TUNNEL_CLOSE_REPLACED, 'replaced'));
      return;
    }

    if (previous) {
      this.teardownTunnel(previous, 'machine_reconnected', false);
      safeCall(() => previous.ws.close(TUNNEL_CLOSE_REPLACED, 'replaced'));
    }

    const connectionEpoch = incomingEpoch ?? currentEpoch;
    this.lastEpochByMachine.set(machineId, connectionEpoch);

    const tunnel: MachineTunnel = {
      machineId,
      ws,
      preferBinary,
      connectionEpoch,
      inFlightPushes: 0,
      httpStreams: new Map(),
      wsStreams: new Map(),
    };
    this.tunnels.set(machineId, tunnel);
    this.registry.touchLastSeen(machineId);
    this.log({ level: 'info', event: 'tunnel_connected', machineId });

    tunnel.watchdog = startWsWatchdog({
      ws,
      intervalMs: this.limits.heartbeatIntervalMs,
      timeoutMs: this.limits.heartbeatTimeoutMs,
      sendPing: () => this.sendFrame(tunnel, { type: 'ping', ts: Date.now() }),
      onNotOpen: () => this.teardownTunnel(tunnel, 'tunnel_not_open', true),
      onTimeout: (stage) => {
        this.log({ level: 'warn', event: stage === 'interval' ? 'tunnel_heartbeat_timeout' : 'tunnel_pong_timeout', machineId });
        this.teardownTunnel(tunnel, 'heartbeat_timeout', true);
        safeCall(() => ws.terminate());
      },
    });

    ws.on('message', (data, isBinary) => {
      const frame = decodeTunnelFrame(rawDataToBuffer(data), isBinary);
      if (!frame) { this.log({ level: 'warn', event: 'tunnel_invalid_frame', machineId }); return; }
      if (frame.type === 'pong') tunnel.watchdog?.markPong();
      else this.handleDaemonFrame(tunnel, frame);
    });
    ws.on('close', () => this.teardownTunnel(tunnel, 'tunnel_closed', true));
    ws.on('error', () => this.teardownTunnel(tunnel, 'tunnel_error', true));
  }

  private teardownTunnel(tunnel: MachineTunnel, reason: string, removeIfCurrent: boolean): void {
    tunnel.watchdog?.stop();
    if (removeIfCurrent && this.tunnels.get(tunnel.machineId) === tunnel) {
      this.tunnels.delete(tunnel.machineId);
      this.log({ level: 'info', event: 'tunnel_disconnected', machineId: tunnel.machineId, reason });
    }

    for (const stream of tunnel.httpStreams.values()) {
      stream.finished = true;
      stream.cleanup();
      if (!stream.headersSent) sendJson(stream.res, 503, { ok: false, error: 'machine_offline' });
      else if (!stream.res.writableEnded) stream.res.end();
    }
    tunnel.httpStreams.clear();

    for (const wsStream of tunnel.wsStreams.values()) {
      wsStream.closed = true;
      wsStream.cleanupTimers();
      if (!wsStream.opened && wsStream.onOpenFailed) wsStream.onOpenFailed(503, 'machine_offline');
      else if (wsStream.clientWs?.readyState === WebSocket.OPEN) wsStream.clientWs.close(1011, reason);
    }
    tunnel.wsStreams.clear();
  }

  private sendFrame(tunnel: MachineTunnel, frame: DecodedTunnelFrame): boolean {
    if (tunnel.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const { payload, binary } = encodeTunnelFrame(frame, tunnel.preferBinary);
      tunnel.ws.send(payload, { binary });
      return true;
    } catch {
      return false;
    }
  }

  private finishHttpStream(tunnel: MachineTunnel, stream: ActiveHttpStream, cancelReason?: string): boolean {
    if (stream.finished) return false;
    stream.finished = true;
    stream.cleanup();
    tunnel.httpStreams.delete(stream.streamId);
    if (cancelReason) this.sendFrame(tunnel, { type: 'stream_cancel', streamId: stream.streamId, reason: cancelReason });
    return true;
  }

  private closeWsStream(
    tunnel: MachineTunnel,
    wsStream: ActiveWsStream,
    notify?: { code: number; reason: string; terminateClient?: boolean },
  ): boolean {
    if (wsStream.closed) return false;
    wsStream.closed = true;
    wsStream.cleanupTimers();
    tunnel.wsStreams.delete(wsStream.streamId);
    if (notify) {
      this.sendFrame(tunnel, { type: 'ws_close', streamId: wsStream.streamId, code: notify.code, reason: notify.reason });
      if (notify.terminateClient && wsStream.clientWs) safeCall(() => wsStream.clientWs!.terminate());
    }
    return true;
  }

  private handleDaemonFrame(tunnel: MachineTunnel, frame: DecodedTunnelFrame): void {
    switch (frame.type) {
      case 'ping':
        this.sendFrame(tunnel, { type: 'pong', ts: frame.ts });
        return;
      case 'res_head':
        this.handleResHead(tunnel, frame.streamId, frame.status, frame.headers);
        return;
      case 'res_chunk':
        this.handleResChunk(tunnel, frame.streamId, frame.data);
        return;
      case 'res_end': {
        const stream = tunnel.httpStreams.get(frame.streamId);
        if (!stream || !this.finishHttpStream(tunnel, stream)) return;
        if (!stream.headersSent) stream.res.writeHead(204);
        if (!stream.res.writableEnded) stream.res.end();
        return;
      }
      case 'stream_cancel': {
        const stream = tunnel.httpStreams.get(frame.streamId);
        if (!stream || !this.finishHttpStream(tunnel, stream)) return;
        if (!stream.headersSent) sendJson(stream.res, 502, { ok: false, error: 'upstream_stream_cancelled' });
        else if (!stream.res.writableEnded) stream.res.end();
        return;
      }
      case 'ws_opened': {
        const wsStream = tunnel.wsStreams.get(frame.streamId);
        if (wsStream && !wsStream.opened && !wsStream.closed) wsStream.onOpened?.(frame.protocol);
        return;
      }
      case 'ws_data':
        this.handleWsDataFromDaemon(tunnel, frame.streamId, frame.data, frame.isBinary);
        return;
      case 'ws_close':
        this.handleWsCloseFromDaemon(tunnel, frame.streamId, frame.code, frame.reason, frame.httpStatus);
        return;
      case 'push_send':
        void this.handleTunnelPushSend(tunnel, frame.requestId, frame.payload);
        return;
    }
  }

  private async handleTunnelPushSend(
    tunnel: MachineTunnel,
    requestId: string,
    payload: Extract<DecodedTunnelFrame, { type: 'push_send' }>['payload'],
  ): Promise<void> {
    const replyErr = (status: number, reason: string) =>
      this.sendFrame(tunnel, { type: 'push_result', requestId, result: { ok: false, status, reason, shouldClearToken: false } });

    if (!this.apns) { replyErr(503, 'PushNotConfigured'); return; }
    if (this.security && !this.security.perMachine.consume(`push:${tunnel.machineId}`).allowed) {
      this.log({ level: 'warn', event: 'tunnel_push_rate_limited', machineId: tunnel.machineId, status: 429 });
      replyErr(429, 'RateLimited');
      return;
    }
    if (tunnel.inFlightPushes >= this.limits.maxConcurrentPushesPerMachine) {
      this.log({ level: 'warn', event: 'tunnel_push_concurrency_limited', machineId: tunnel.machineId, status: 429 });
      replyErr(429, 'TooManyConcurrentPushes');
      return;
    }

    tunnel.inFlightPushes++;
    try {
      const result = await this.apns.sendPush(payload);
      this.log({ level: result.ok ? 'info' : 'warn', event: 'tunnel_push_send', machineId: tunnel.machineId, status: result.status, reason: result.reason });
      this.sendFrame(tunnel, { type: 'push_result', requestId, result });
    } catch (err) {
      this.log({ level: 'error', event: 'tunnel_push_error', machineId: tunnel.machineId, reason: err instanceof Error ? err.message : 'push_error' });
      replyErr(500, 'InternalError');
    } finally {
      tunnel.inFlightPushes = Math.max(0, tunnel.inFlightPushes - 1);
    }
  }

  private resetHttpIdleTimer(tunnel: MachineTunnel, stream: ActiveHttpStream): void {
    stream.idleTimer = clearTimer(stream.idleTimer);
    if (stream.isSse || stream.finished) return;
    stream.idleTimer = setTimeout(() => {
      if (!this.finishHttpStream(tunnel, stream, 'stream_idle_timeout')) return;
      this.log({ level: 'warn', event: 'http_stream_idle_timeout', machineId: tunnel.machineId, streamId: stream.streamId });
      if (!stream.res.writableEnded) stream.res.destroy(new Error('HTTP stream idle timeout'));
    }, this.limits.httpStreamIdleTimeoutMs);
    stream.idleTimer.unref?.();
  }

  private handleResHead(tunnel: MachineTunnel, streamId: string, status: number, rawHeaders: HeaderMap): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished || stream.headersSent) return;

    stream.headTimer = clearTimer(stream.headTimer);
    const sanitized = filterForwardHeaders(rawHeaders);
    stream.isSse = headerValueLower(sanitized, 'content-type').includes('text/event-stream');
    if (stream.isSse) {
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
      this.finishHttpStream(tunnel, stream, 'client_write_failed');
    }
  }

  private handleResChunk(tunnel: MachineTunnel, streamId: string, data: Buffer): void {
    const stream = tunnel.httpStreams.get(streamId);
    if (!stream || stream.finished) return;
    if (!stream.headersSent) this.handleResHead(tunnel, streamId, 200, {});

    stream.bytesReceived += data.length;
    if (!stream.isSse && stream.bytesReceived > this.limits.maxResponseBytes) {
      this.finishHttpStream(tunnel, stream, 'response_too_large');
      stream.res.destroy(new Error('Response exceeded maximum allowed size'));
      return;
    }
    if (stream.res.writableLength + data.length > this.limits.clientResMaxBufferedBytes) {
      this.finishHttpStream(tunnel, stream, 'slow_client');
      this.log({ level: 'warn', event: 'http_client_backpressure_exceeded', machineId: tunnel.machineId, streamId });
      stream.res.destroy(new Error('Slow HTTP client exceeded buffer limit'));
      return;
    }

    try {
      stream.res.write(data);
      this.resetHttpIdleTimer(tunnel, stream);
    } catch {
      this.finishHttpStream(tunnel, stream, 'client_write_failed');
    }
  }

  proxyHttpRequest(machineId: string, req: http.IncomingMessage, res: http.ServerResponse, opts: ProxyHttpOptions): void {
    const normalizedId = machineId.toLowerCase();
    const tunnel = this.getOpenTunnel(normalizedId);
    if (!tunnel) { sendJson(res, 503, { ok: false, error: 'machine_offline' }); return; }
    if (tunnel.httpStreams.size >= this.limits.maxHttpStreamsPerMachine) {
      this.log({ level: 'warn', event: 'http_stream_limit_exceeded', machineId: normalizedId, status: 503 });
      sendJson(res, 503, { ok: false, error: 'too_many_streams' });
      return;
    }
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > this.limits.maxUploadBytes) {
      sendPayloadTooLarge(req, res, { ok: false, error: 'payload_too_large', maxBytes: this.limits.maxUploadBytes });
      return;
    }

    const streamId = crypto.randomUUID();
    const onResClose = () => { if (!res.writableFinished) this.finishHttpStream(tunnel, stream, 'client_disconnected'); };
    const onReqAborted = () => this.finishHttpStream(tunnel, stream, 'client_aborted');
    res.on('close', onResClose);
    req.on('aborted', onReqAborted);

    const headTimer = setTimeout(() => {
      if (!stream.headersSent && this.finishHttpStream(tunnel, stream, 'upstream_timeout')) {
        sendJson(res, 504, { ok: false, error: 'upstream_timeout' });
      }
    }, this.limits.responseHeadTimeoutMs);
    headTimer.unref?.();

    const stream: ActiveHttpStream = {
      streamId, req, res, headersSent: false, isSse: false, bytesReceived: 0, finished: false, headTimer,
      onResponseStatus: opts.onResponseStatus,
      cleanup: () => {
        stream.headTimer = clearTimer(stream.headTimer);
        stream.idleTimer = clearTimer(stream.idleTimer);
        stream.drainTimer = clearTimer(stream.drainTimer);
        res.off('close', onResClose);
        req.off('aborted', onReqAborted);
      },
    };
    tunnel.httpStreams.set(streamId, stream);

    if (!this.sendFrame(tunnel, { type: 'req_open', streamId, method: req.method ?? 'GET', path: opts.targetPath, headers: buildForwardedHeaders(req, opts) })) {
      this.finishHttpStream(tunnel, stream);
      sendJson(res, 503, { ok: false, error: 'machine_offline' });
      return;
    }

    let uploadedBytes = 0;
    let uploadAborted = false;
    const pauseForTunnelDrain = () => {
      if (uploadAborted || stream.finished || stream.drainTimer) return;
      req.pause();
      const resumeIfDrained = () => {
        stream.drainTimer = clearTimer(stream.drainTimer);
        if (uploadAborted || stream.finished || tunnel.ws.readyState !== WebSocket.OPEN) return;
        if (tunnel.ws.bufferedAmount <= this.limits.tunnelHighWaterMarkBytes / 2) { req.resume(); return; }
        stream.drainTimer = setTimeout(resumeIfDrained, 20);
        stream.drainTimer.unref?.();
      };
      (tunnel.ws as unknown as { _socket?: Duplex })._socket?.once('drain', resumeIfDrained);
      stream.drainTimer = setTimeout(resumeIfDrained, 20);
      stream.drainTimer.unref?.();
    };

    const onData = (chunk: Buffer) => {
      if (uploadAborted || stream.finished) return;
      if ((uploadedBytes += chunk.length) > this.limits.maxUploadBytes) {
        uploadAborted = true;
        req.off('data', onData);
        this.finishHttpStream(tunnel, stream, 'upload_too_large');
        sendPayloadTooLarge(req, res, { ok: false, error: 'payload_too_large', maxBytes: this.limits.maxUploadBytes });
        return;
      }
      for (let off = 0; off < chunk.length; off += this.limits.chunkSizeBytes) {
        const slice = chunk.subarray(off, Math.min(off + this.limits.chunkSizeBytes, chunk.length));
        if (!this.sendFrame(tunnel, { type: 'req_chunk', streamId, data: slice })) { uploadAborted = true; return; }
      }
      if (tunnel.ws.bufferedAmount > this.limits.tunnelHighWaterMarkBytes) pauseForTunnelDrain();
    };
    req.on('data', onData);
    req.on('end', () => { if (!uploadAborted && !stream.finished) this.sendFrame(tunnel, { type: 'req_end', streamId }); });
    req.on('error', () => this.finishHttpStream(tunnel, stream, 'client_request_error'));
  }

  proxyWebSocketUpgrade(machineId: string, req: http.IncomingMessage, socket: Duplex, head: Buffer, opts: ProxyHttpOptions): void {
    const normalizedId = machineId.toLowerCase();
    const tunnel = this.getOpenTunnel(normalizedId);
    if (!tunnel) {
      writeUpgradeError(socket, 503, 'Service Unavailable', { ok: false, error: 'machine_offline' });
      return;
    }
    if (tunnel.wsStreams.size >= this.limits.maxWsStreamsPerMachine) {
      this.log({ level: 'warn', event: 'ws_stream_limit_exceeded', machineId: normalizedId, status: 503 });
      writeUpgradeError(socket, 503, 'Service Unavailable', { ok: false, error: 'too_many_ws_streams' });
      return;
    }

    const streamId = crypto.randomUUID();
    const rawProtos = req.headers['sec-websocket-protocol'];
    const protocols = typeof rawProtos === 'string' ? rawProtos.split(',').map((p) => p.trim()).filter(Boolean) : undefined;

    const wsStream: ActiveWsStream = {
      streamId,
      opened: false,
      closed: false,
      cleanupTimers: () => {
        wsStream.openTimer = clearTimer(wsStream.openTimer);
        wsStream.watchdog?.stop();
      },
    };

    const failUpgrade = (status: number, reason: string) => {
      if (!this.closeWsStream(tunnel, wsStream)) return;
      writeUpgradeError(socket, status, http.STATUS_CODES[status] ?? 'Bad Gateway', { ok: false, error: reason });
    };

    wsStream.onOpenFailed = failUpgrade;
    wsStream.onOpened = (protocol?: string) => {
      if (wsStream.closed) return;
      wsStream.opened = true;
      wsStream.openTimer = clearTimer(wsStream.openTimer);

      this.negotiatedProtocols.set(req, protocol);
      this.clientWss.handleUpgrade(req, socket, head, (clientWs) => {
        this.negotiatedProtocols.delete(req);
        wsStream.clientWs = clientWs;
        wsStream.watchdog = startWsWatchdog({
          ws: clientWs,
          intervalMs: this.limits.clientWsPingIntervalMs,
          timeoutMs: this.limits.clientWsPongTimeoutMs,
          sendPing: () => {
            try { clientWs.ping(); return true; } catch {
              this.closeWsStream(tunnel, wsStream, { code: 1001, reason: 'client_ping_failed' });
              return false;
            }
          },
          onTimeout: () => {
            if (!this.closeWsStream(tunnel, wsStream, { code: 1001, reason: 'client_pong_timeout', terminateClient: true })) return;
            this.log({ level: 'warn', event: 'client_ws_pong_timeout', machineId: normalizedId, streamId });
          },
        });

        clientWs.on('message', (data, isBinary) => {
          if (!wsStream.closed) this.sendFrame(tunnel, { type: 'ws_data', streamId, data: rawDataToBuffer(data), isBinary });
        });
        clientWs.on('close', (code, reasonBuf) => this.closeWsStream(tunnel, wsStream, { code, reason: reasonBuf.toString('utf8') }));
        clientWs.on('error', () => this.closeWsStream(tunnel, wsStream, { code: 1011, reason: 'client_ws_error' }));
      });
    };

    wsStream.openTimer = setTimeout(() => {
      if (!wsStream.opened && !wsStream.closed) {
        this.sendFrame(tunnel, { type: 'ws_close', streamId, code: 1011, reason: 'ws_open_timeout' });
        failUpgrade(504, 'ws_open_timeout');
      }
    }, this.limits.wsOpenTimeoutMs);
    wsStream.openTimer.unref?.();

    socket.once('close', () => {
      if (!wsStream.opened) this.closeWsStream(tunnel, wsStream, { code: 1001, reason: 'client_aborted_upgrade' });
    });

    tunnel.wsStreams.set(streamId, wsStream);
    const sent = this.sendFrame(tunnel, {
      type: 'ws_open', streamId, path: opts.targetPath, headers: buildForwardedHeaders(req, opts),
      ...(protocols?.length ? { protocols } : {}),
    });
    if (!sent) failUpgrade(503, 'machine_offline');
  }

  private handleWsDataFromDaemon(tunnel: MachineTunnel, streamId: string, data: Buffer, isBinary: boolean): void {
    const wsStream = tunnel.wsStreams.get(streamId);
    if (!wsStream || wsStream.closed || wsStream.clientWs?.readyState !== WebSocket.OPEN) return;

    if (wsStream.clientWs.bufferedAmount + data.length > this.limits.clientWsMaxBufferedBytes) {
      this.closeWsStream(tunnel, wsStream, { code: 1008, reason: 'client_backpressure_exceeded', terminateClient: true });
      this.log({ level: 'warn', event: 'client_ws_backpressure_exceeded', machineId: tunnel.machineId, streamId });
      return;
    }
    try { wsStream.clientWs.send(data, { binary: isBinary }); } catch {
      this.closeWsStream(tunnel, wsStream, { code: 1011, reason: 'client_send_failed' });
    }
  }

  private handleWsCloseFromDaemon(tunnel: MachineTunnel, streamId: string, code?: number, reason?: string, httpStatus?: number): void {
    const wsStream = tunnel.wsStreams.get(streamId);
    if (!wsStream || wsStream.closed) return;
    if (!wsStream.opened) {
      const status = httpStatus !== undefined && httpStatus >= 400 && httpStatus <= 599 ? httpStatus : 502;
      wsStream.onOpenFailed?.(status, reason || (status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'upstream_ws_rejected'));
      return;
    }
    this.closeWsStream(tunnel, wsStream);
    if (wsStream.clientWs?.readyState === WebSocket.OPEN) {
      const safeCode = code && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      wsStream.clientWs.close(safeCode, reason ?? '');
    }
  }

  closeAll(): void {
    for (const tunnel of Array.from(this.tunnels.values())) {
      this.teardownTunnel(tunnel, 'server_shutdown', true);
      safeCall(() => tunnel.ws.close(1001, 'server_shutdown'));
    }
    this.tunnelWss.close();
    this.clientWss.close();
  }
}
