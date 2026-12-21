/** Lightweight RFC 6761 `<slug>.latte.localhost:<port>` streaming HTTP + raw TCP WebSocket proxy. */
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { OWN_PORTS } from './preview.js';

export const DEFAULT_WORKTREE_PROXY_SUFFIX = '.latte.localhost';
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PROXY_STRIP_HEADERS = new Set(['proxy-connection', 'proxy-authenticate', 'proxy-authorization']);

export function isValidWorktreeSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

export interface WorktreeLabelProxyOptions {
  suffix?: string;
  host?: string;
  port?: number;
  ownPorts?: ReadonlySet<number>;
  requestTimeoutMs?: number;
}

/**
 * Per-worktree origin-isolated HTTP + WebSocket reverse proxy on `127.0.0.1`.
 * Routes `http://<slug>.latte.localhost:<proxyPort>` straight to `127.0.0.1:<targetPort>`
 * without HTML rewriting, preserving Vite/Next HMR WebSockets and streaming responses.
 */
export class WorktreeLabelProxy {
  private readonly suffix: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly ownPorts: ReadonlySet<number>;
  private readonly requestTimeoutMs: number;
  private readonly table = new Map<string, number>();
  private readonly sockets = new Set<Duplex>();
  private server: http.Server | null = null;
  private boundPort = 0;

  constructor(opts: WorktreeLabelProxyOptions = {}) {
    const rawSuffix = (opts.suffix ?? DEFAULT_WORKTREE_PROXY_SUFFIX).trim().toLowerCase();
    this.suffix = rawSuffix.startsWith('.') ? rawSuffix : `.${rawSuffix}`;
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 0;
    this.ownPorts = opts.ownPorts ?? OWN_PORTS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  get port(): number {
    return this.boundPort;
  }

  register(slug: string, targetPort: number): void {
    const norm = slug.trim().toLowerCase();
    if (!isValidWorktreeSlug(norm)) throw new Error(`invalid worktree slug: ${slug}`);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535 || this.ownPorts.has(targetPort)) {
      throw new Error(`invalid target port: ${targetPort}`);
    }
    this.table.set(norm, targetPort);
  }

  unregister(slug: string): boolean {
    return this.table.delete(slug.trim().toLowerCase());
  }

  routes(): Record<string, number> {
    return Object.fromEntries(this.table);
  }

  resolveSlug(hostHeader: string | undefined): string | null {
    if (!hostHeader) return null;
    const rawHost = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
    if (!rawHost.endsWith(this.suffix)) return null;
    const slug = rawHost.slice(0, -this.suffix.length);
    return isValidWorktreeSlug(slug) ? slug : null;
  }

  resolvePort(hostHeader: string | undefined): number | undefined {
    const slug = this.resolveSlug(hostHeader);
    return slug ? this.table.get(slug) : undefined;
  }

  urlFor(slug: string): string {
    const norm = slug.trim().toLowerCase();
    if (!isValidWorktreeSlug(norm)) throw new Error(`invalid worktree slug: ${slug}`);
    return `http://${norm}${this.suffix}:${this.boundPort}/`;
  }

  start(): Promise<{ host: string; port: number }> {
    if (this.server && this.boundPort > 0) return Promise.resolve({ host: this.host, port: this.boundPort });
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handleHttp(req, res));
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
      server.on('connection', (sock) => this.trackSocket(sock));
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        const addr = server.address();
        this.server = server;
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve({ host: this.host, port: this.boundPort });
      });
    });
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private trackSocket(sock: Duplex): void {
    this.sockets.add(sock);
    sock.once('close', () => this.sockets.delete(sock));
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origHost = req.headers.host;
    const targetPort = this.resolvePort(origHost);
    if (!targetPort) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Unknown worktree preview host');
      return;
    }

    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || PROXY_STRIP_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers.host = `127.0.0.1:${targetPort}`;
    if (origHost) headers['x-forwarded-host'] = origHost;
    headers['x-forwarded-proto'] = 'http';

    const upstream = http.request({
      host: '127.0.0.1',
      port: targetPort,
      method: req.method ?? 'GET',
      path: req.url || '/',
      headers,
      timeout: this.requestTimeoutMs,
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });

    upstream.on('timeout', () => {
      upstream.destroy(new Error('upstream timeout'));
    });
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      if (!res.writableEnded) res.end('Upstream preview unreachable');
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });

    req.pipe(upstream);
  }

  private handleUpgrade(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    this.trackSocket(clientSocket);
    const origHost = req.headers.host;
    const targetPort = this.resolvePort(origHost);
    if (!targetPort) {
      clientSocket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(targetPort, '127.0.0.1');
    this.trackSocket(upstream);

    const lines: string[] = [`${req.method ?? 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`];
    let hasXfh = false;
    let hasXfp = false;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const value = req.rawHeaders[i + 1] ?? '';
      const low = name.toLowerCase();
      if (PROXY_STRIP_HEADERS.has(low)) continue;
      if (low === 'host') {
        lines.push(`Host: 127.0.0.1:${targetPort}`);
        continue;
      }
      if (low === 'x-forwarded-host') hasXfh = true;
      if (low === 'x-forwarded-proto') hasXfp = true;
      lines.push(`${name}: ${value}`);
    }
    if (!hasXfh && origHost) lines.push(`X-Forwarded-Host: ${origHost}`);
    if (!hasXfp) lines.push('X-Forwarded-Proto: http');
    lines.push('', '');

    upstream.once('connect', () => {
      upstream.write(lines.join('\r\n'));
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    const tearDown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      tearDown();
    });
    clientSocket.on('error', tearDown);
    upstream.on('close', () => { if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.on('close', () => { if (!upstream.destroyed) upstream.destroy(); });
  }
}
