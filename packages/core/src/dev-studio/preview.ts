/** Previews for the dev tab: booted iOS simulators (`simctl`) + localhost dev servers (`lsof`, 3000–9999) with loopback HTML proxy. */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { lruSet } from './internal/json-store.js';
import { validateSimulatorUrl } from './simulator.js';
import type { DevSimulator, DevWebPreview, HostId } from './types.js';

const execFileAsync = promisify(execFile);
export const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const OWN_PORTS = new Set([47617, 47618, 47619]);
const MAX_PROXY_BODY = 20 * 1024 * 1024;
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization', 'cookie', 'content-length', 'accept-encoding', 'origin', 'referer']);
const LOOPBACK_PORT_RE = /^(\*|127\.0\.0\.1|localhost|\[::1\]|\[::\]|0\.0\.0\.0|::1?):(\d+)$/;
const NETSTAT_LOCAL_RE = /^(?:\*|127\.0\.0\.1|0\.0\.0\.0|::1?|\[::1?\]|\[::\])[.:](\d+)$/;
export const LSOF_LISTEN_ARGS = ['-O', '-b', '-w', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcnd'] as const;

export type Exec = (bin: string, args: string[], timeoutMs: number) => Promise<string>;
export interface LsofListener { port: number; pid?: number; command?: string; socketId?: string }
export interface ProxyRequest { method: string; port: number; path: string; headers: http.IncomingHttpHeaders; body: Buffer; timeoutMs?: number; ownPorts?: ReadonlySet<number> }
export interface ProxyResponse { status: number; headers: Record<string, string>; body: Buffer }

const defaultExec: Exec = async (bin, args, timeoutMs) => (await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })).stdout;
const httpErr = (msg: string, status: number, code: string) => Object.assign(new Error(msg), { status, code });
const posInt = (s: string): number | undefined => { const n = Number(s); return Number.isInteger(n) && n > 0 ? n : undefined; };
const scanLsof = (out: string, fn: (tag: string, val: string) => void) => { for (const r of out.split('\n')) { const t = r.trim(); if (t) fn(t[0]!, t.slice(1)); } };

/** "com.apple.CoreSimulator.SimRuntime.iOS-26-0" → "iOS 26.0" */
export const runtimeLabel = (id: string): string => {
  const m = /SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)/.exec(id);
  return m ? `${m[1]} ${m[2]}.${m[3]}` : id.split('.').pop() ?? id;
};

export function parseSimctlBooted(json: string, host: HostId): DevSimulator[] {
  let devices: Record<string, { udid?: string; name?: string; state?: string }[]> | undefined;
  try { devices = (JSON.parse(json) as { devices?: typeof devices }).devices; } catch { return []; }
  return Object.entries(devices ?? {}).flatMap(([rt, list]) =>
    (list ?? []).filter((d) => d?.udid && UDID_RE.test(d.udid) && d.state === 'Booted')
      .map((d) => ({ host, udid: d.udid!, name: d.name ?? 'Simulator', runtime: runtimeLabel(rt), state: d.state! })),
  );
}

export function parseLsofListeners(out: string, exclude: Set<number> = OWN_PORTS): LsofListener[] {
  const byPort = new Map<number, LsofListener>();
  let pid: number | undefined, cmd: string | undefined, socketId: string | undefined;
  scanLsof(out, (tag, val) => {
    if (tag === 'p') { pid = posInt(val); cmd = undefined; socketId = undefined; }
    else if (tag === 'c') cmd = val || undefined;
    else if (tag === 'f') socketId = undefined;
    else if (tag === 'd') socketId = val || undefined;
    else if (tag === 'n') {
      const port = Number(LOOPBACK_PORT_RE.exec(val)?.[2] ?? 0);
      if (port >= 3000 && port <= 9999 && !exclude.has(port) && !byPort.has(port)) {
        byPort.set(port, {
          port,
          ...(pid !== undefined ? { pid } : {}),
          ...(cmd ? { command: cmd } : {}),
          ...(socketId ? { socketId } : {}),
        });
      }
    }
  });
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Parses `netstat -aln -p tcp` LISTEN rows as a non-blocking fallback when `lsof` fails or returns empty. */
export function parseNetstatListeners(out: string, exclude: Set<number> = OWN_PORTS): LsofListener[] {
  const byPort = new Map<number, LsofListener>();
  for (const raw of out.split('\n')) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 6 || !cols[0]!.toLowerCase().startsWith('tcp') || cols.at(-1)?.toUpperCase() !== 'LISTEN') continue;
    const port = Number(NETSTAT_LOCAL_RE.exec(cols[3] ?? '')?.[1] ?? 0);
    if (port >= 3000 && port <= 9999 && !exclude.has(port) && !byPort.has(port)) byPort.set(port, { port });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export function parseLsofCwds(out: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid: number | undefined, fd: string | undefined;
  scanLsof(out, (tag, val) => {
    if (tag === 'p') { pid = posInt(val); fd = undefined; }
    else if (tag === 'f') fd = val.trim();
    else if (tag === 'n' && pid !== undefined && (fd === undefined || fd === 'cwd') && val.trim().startsWith('/') && !map.has(pid)) map.set(pid, val.trim());
  });
  return map;
}

export const parseLsofPorts = (out: string, exclude: Set<number> = OWN_PORTS): number[] => parseLsofListeners(out, exclude).map((l) => l.port);

export class PreviewService {
  private static readonly PID_CWD_TTL_MS = 60_000;
  private static readonly MAX_PID_CWD_CACHE = 200;
  private shots = new Map<string, { at: number; value: Promise<Buffer> }>();
  private webCache: { at: number; value: Promise<DevWebPreview[]> } | null = null;
  private pidCwdCache = new Map<string, { cwd: string | undefined; at: number }>();
  private readonly fetchTitle: (port: number) => Promise<string | undefined>;

  constructor(
    private readonly host: HostId, private readonly exec: Exec = defaultExec, private readonly ownPorts: Set<number> = OWN_PORTS,
    fetchTitle?: (port: number) => Promise<string | undefined>, private readonly now: () => number = () => Date.now(),
    private readonly isAllowedCwd?: (cwd: string) => boolean,
  ) { this.fetchTitle = fetchTitle ?? ((port) => pageTitle(port, this.ownPorts)); }

  private execOut = (bin: string, args: string[], ms: number) => this.exec(bin, args, ms).catch((e) => String((e as { stdout?: unknown }).stdout ?? ''));

  simulators(): Promise<DevSimulator[]> {
    return process.platform !== 'darwin' ? Promise.resolve([]) : this.exec('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], 8000).then((o) => parseSimctlBooted(o, this.host), () => []);
  }

  async web(): Promise<DevWebPreview[]> {
    const tNow = this.now();
    if (this.webCache && tNow - this.webCache.at < 3000) return this.webCache.value;
    const value = (async () => {
      let listeners = parseLsofListeners(await this.execOut('lsof', [...LSOF_LISTEN_ARGS], 5000), this.ownPorts).slice(0, 20);
      if (!listeners.length) {
        listeners = parseNetstatListeners(await this.execOut('netstat', ['-aln', '-p', 'tcp'], 3000), this.ownPorts).slice(0, 20);
      }
      const keyOf = (l: LsofListener) => (l.socketId ? `${l.pid}:${l.socketId}` : `${l.pid}:${l.command ?? ''}`);
      const active = new Set(listeners.filter((l) => l.pid !== undefined).map(keyOf));
      for (const [k, e] of this.pidCwdCache) if (!active.has(k) || tNow - e.at >= PreviewService.PID_CWD_TTL_MS) this.pidCwdCache.delete(k);
      const missing = [...new Set(listeners.filter((l) => l.pid !== undefined && !this.pidCwdCache.has(keyOf(l))).map((l) => l.pid!))];
      const fetched = missing.length ? parseLsofCwds(await this.execOut('lsof', ['-O', '-b', '-w', '-nP', '-a', '-p', missing.join(','), '-d', 'cwd', '-Fpn'], 3000)) : new Map<number, string>();
      if (missing.length) for (const l of listeners) if (l.pid !== undefined && !this.pidCwdCache.has(keyOf(l))) lruSet(this.pidCwdCache, keyOf(l), { cwd: fetched.get(l.pid), at: tNow }, PreviewService.MAX_PID_CWD_CACHE);
      const cwds = listeners.map((l) => { const raw = l.pid !== undefined ? (fetched.get(l.pid) ?? this.pidCwdCache.get(keyOf(l))?.cwd) : undefined; return raw && (!this.isAllowedCwd || this.isAllowedCwd(raw)) ? raw : undefined; });
      return Promise.all(listeners.map(async (l, i) => {
        const title = await this.fetchTitle(l.port).catch(() => undefined);
        return { host: this.host, port: l.port, url: `dev/web/${this.host}/${l.port}/`, ...(title ? { title } : {}), ...(cwds[i] ? { cwd: cwds[i] } : {}), ...(l.command ? { command: l.command } : {}) };
      }));
    })();
    return (this.webCache = { at: tNow, value }).value;
  }

  list = (): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }> => Promise.all([this.simulators(), this.web()]).then(([simulators, web]) => ({ simulators, web }));
  screenshot(udid: string): Promise<Buffer> {
    if (!UDID_RE.test(udid)) return Promise.reject(httpErr('udid', 404, 'not_found'));
    const hit = this.shots.get(udid);
    if (hit && Date.now() - hit.at < 400) return hit.value;
    const value = (async () => {
      const file = path.join(os.tmpdir(), `ax-sim-${randomBytes(6).toString('hex')}.jpg`);
      try {
        await this.exec('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=jpeg', file], 10_000);
        await this.exec('sips', ['-Z', '900', '-s', 'formatOptions', '70', file], 10_000).catch(() => '');
        return await fs.readFile(file);
      } finally { await fs.rm(file, { force: true }).catch(() => undefined); }
    })();
    this.shots.set(udid, { at: Date.now(), value });
    return value.catch((e) => { this.shots.delete(udid); throw e; });
  }
  async openUrl(udid: string, url: string): Promise<void> {
    if (!UDID_RE.test(udid)) throw httpErr('udid', 404, 'not_found');
    const checked = validateSimulatorUrl(typeof url === 'string' ? url : '');
    if (!checked.ok) throw httpErr(checked.error, 400, 'shape');
    await this.exec('xcrun', ['simctl', 'openurl', udid, checked.url], 10_000);
  }
}

async function pageTitle(port: number, ownPorts: ReadonlySet<number> = OWN_PORTS): Promise<string | undefined> {
  const res = await proxyLocal({ method: 'GET', port, path: '/', headers: {}, body: Buffer.alloc(0), timeoutMs: 800, ownPorts });
  return /text\/html/.test(String(res.headers['content-type'] ?? '')) ? /<title[^>]*>([^<]{1,120})<\/title>/i.exec(res.body.toString('utf8').slice(0, 64 * 1024))?.[1]?.trim() : undefined;
}

export const validProxyPort = (port: number, ownPorts: ReadonlySet<number> = OWN_PORTS): boolean => Number.isInteger(port) && port >= 3000 && port <= 9999 && !ownPorts.has(port);

const filterHeaders = (src: http.IncomingHttpHeaders, drop: (k: string) => boolean): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) if (v !== undefined && !drop(k.toLowerCase())) out[k] = Array.isArray(v) ? v.join(', ') : v;
  return out;
};

/** One buffered request to http://127.0.0.1:<port><path> (never another host). */
export function proxyLocal(r: ProxyRequest): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    if (!validProxyPort(r.port, r.ownPorts)) return reject(httpErr('port', 400, 'port'));
    const headers = filterHeaders(r.headers, (k) => HOP_HEADERS.has(k) || k.startsWith('x-app-') || k.startsWith('cf-'));
    headers.host = `127.0.0.1:${r.port}`; headers['accept-encoding'] = 'identity';
    if (r.body.length) headers['content-length'] = String(r.body.length);
    const req = http.request({ host: '127.0.0.1', port: r.port, method: r.method, path: r.path.startsWith('/') ? r.path : `/${r.path}`, headers, timeout: r.timeoutMs ?? 15_000 }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (c: Buffer) => { if ((size += c.length) > MAX_PROXY_BODY) { req.destroy(); reject(httpErr('too_large', 502, 'too_large')); } else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: filterHeaders(res.headers, (k) => HOP_HEADERS.has(k) || k === 'set-cookie' || k === 'content-security-policy'), body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(httpErr('timeout', 504, 'timeout')));
    req.on('error', (e) => reject(Object.assign(e, { status: (e as { status?: number }).status ?? 502, code: (e as { code?: string }).code === 'ECONNREFUSED' ? 'unreachable' : 'proxy' })));
    req.end(r.body);
  });
}

export function rewriteHtml(html: string, prefix: string): string {
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`, out = html.replace(/(\s(?:src|href|action)=["'])\/(?!\/)/gi, `$1${p}`), base = `<base href="${p}">`;
  return /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (m) => `${m}${base}`) : `${base}${out}`;
}

export async function proxyWeb(r: ProxyRequest, prefix: string): Promise<ProxyResponse> {
  const res = await proxyLocal(r);
  if (/text\/html/i.test(res.headers['content-type'] ?? '')) return { ...res, body: Buffer.from(rewriteHtml(res.body.toString('utf8'), prefix), 'utf8') };
  if (res.headers.location?.startsWith('/') && !res.headers.location.startsWith('//')) res.headers.location = `${prefix.replace(/\/$/, '')}${res.headers.location}`;
  return res;
}
