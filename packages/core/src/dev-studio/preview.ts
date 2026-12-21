/**
 * Previews for the dev tab (`GET dev/preview`, `dev/preview/sim/…`, `dev/web/…`):
 *   - booted iOS simulators (`xcrun simctl list devices booted -j`), JPEG screenshots (≤ 900 px, cached 400 ms) and
 *     deep links (`simctl openurl`);
 *   - localhost dev servers listening on 3000–9999 (`lsof`), minus daemon's own ports, and a small buffering reverse
 *     proxy to http://127.0.0.1:<port> only (never another host), with `<base>` + root-link rewriting for HTML.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DevSimulator, DevWebPreview, HostId } from './types.js';
import { validateSimulatorUrl } from './simulator.js';

const execFileAsync = promisify(execFile);

export const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const OWN_PORTS = new Set([47617, 47618, 47619]);
const MAX_PROXY_BODY = 20 * 1024 * 1024;
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization', 'cookie', 'content-length', 'accept-encoding', 'origin', 'referer']);

export type Exec = (bin: string, args: string[], timeoutMs: number) => Promise<string>;
const defaultExec: Exec = async (bin, args, timeoutMs) => (await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })).stdout;

/** "com.apple.CoreSimulator.SimRuntime.iOS-26-0" → "iOS 26.0" */
export function runtimeLabel(id: string): string {
  const m = /SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)/.exec(id);
  return m ? `${m[1]} ${m[2]}.${m[3]}` : id.split('.').pop() ?? id;
}

export function parseSimctlBooted(json: string, host: HostId): DevSimulator[] {
  let obj: { devices?: Record<string, { udid?: string; name?: string; state?: string }[]> };
  try { obj = JSON.parse(json); } catch { return []; }
  const out: DevSimulator[] = [];
  for (const [runtime, list] of Object.entries(obj.devices ?? {})) {
    for (const d of list ?? []) {
      if (!d?.udid || !UDID_RE.test(d.udid) || d.state !== 'Booted') continue;
      out.push({ host, udid: d.udid, name: d.name ?? 'Simulator', runtime: runtimeLabel(runtime), state: d.state });
    }
  }
  return out;
}

export interface LsofListener {
  port: number;
  pid?: number;
  command?: string;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` → listening loopback/wildcard ports in 3000–9999 with best-effort PID/command. */
export function parseLsofListeners(out: string, exclude: Set<number> = OWN_PORTS): LsofListener[] {
  const byPort = new Map<number, LsofListener>();
  let curPid: number | undefined;
  let curCmd: string | undefined;
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') {
      const parsed = Number(val);
      curPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
      curCmd = undefined;
    } else if (tag === 'c') {
      curCmd = val || undefined;
    } else if (tag === 'n') {
      const m = /^(\*|127\.0\.0\.1|localhost|\[::1\]|\[::\]|0\.0\.0\.0|::1?):(\d+)$/.exec(val);
      if (!m) continue;
      const port = Number(m[2]);
      if (port < 3000 || port > 9999 || exclude.has(port)) continue;
      if (!byPort.has(port)) {
        byPort.set(port, {
          port,
          ...(curPid !== undefined ? { pid: curPid } : {}),
          ...(curCmd ? { command: curCmd } : {}),
        });
      }
    }
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** `lsof -nP -w -a -p <pids> -d cwd -Fpn` → map of PID to working directory path (checks `fcwd` defensively). */
export function parseLsofCwds(out: string): Map<number, string> {
  const map = new Map<number, string>();
  let curPid: number | undefined;
  let curFd: string | undefined;
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      curPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
      curFd = undefined;
    } else if (line.startsWith('f')) {
      curFd = line.slice(1).trim();
    } else if (line.startsWith('n') && curPid !== undefined && (curFd === undefined || curFd === 'cwd')) {
      const p = line.slice(1).trim();
      if (p.startsWith('/') && !map.has(curPid)) map.set(curPid, p);
    }
  }
  return map;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fn` → loopback / wildcard listening ports in 3000–9999. */
export function parseLsofPorts(out: string, exclude: Set<number> = OWN_PORTS): number[] {
  return parseLsofListeners(out, exclude).map((l) => l.port);
}

export class PreviewService {
  private static readonly PID_CWD_TTL_MS = 60_000;
  private static readonly MAX_PID_CWD_CACHE = 200;
  private shots = new Map<string, { at: number; value: Promise<Buffer> }>();
  private webCache: { at: number; value: Promise<DevWebPreview[]> } | null = null;
  private pidCwdCache = new Map<string, { cwd: string | undefined; at: number }>();

  private readonly fetchTitle: (port: number) => Promise<string | undefined>;

  constructor(
    private readonly host: HostId,
    private readonly exec: Exec = defaultExec,
    private readonly ownPorts: Set<number> = OWN_PORTS,
    fetchTitle?: (port: number) => Promise<string | undefined>,
    private readonly now: () => number = () => Date.now(),
    private readonly isAllowedCwd?: (cwd: string) => boolean,
  ) {
    this.fetchTitle = fetchTitle ?? ((port) => pageTitle(port, this.ownPorts));
  }

  async simulators(): Promise<DevSimulator[]> {
    if (process.platform !== 'darwin') return [];
    try {
      return parseSimctlBooted(await this.exec('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], 8000), this.host);
    } catch {
      return [];
    }
  }

  async web(): Promise<DevWebPreview[]> {
    const tNow = this.now();
    if (this.webCache && tNow - this.webCache.at < 3000) return this.webCache.value;
    const value = (async () => {
      let out = '';
      try { out = await this.exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], 5000); } catch (e) { out = String((e as { stdout?: unknown }).stdout ?? ''); }
      const listeners = parseLsofListeners(out, this.ownPorts).slice(0, 20);
      const cacheKey = (l: LsofListener) => `${l.pid}:${l.command ?? ''}`;
      const activeKeys = new Set(listeners.filter((l) => l.pid !== undefined).map(cacheKey));
      // Prune expired entries and exited PIDs so PID reuse never serves a stale repo cwd.
      for (const [k, entry] of this.pidCwdCache) {
        if (!activeKeys.has(k) || tNow - entry.at >= PreviewService.PID_CWD_TTL_MS) {
          this.pidCwdCache.delete(k);
        }
      }
      const missingPids = [...new Set(
        listeners
          .filter((l) => l.pid !== undefined && !this.pidCwdCache.has(cacheKey(l)))
          .map((l) => l.pid!),
      )];
      let fetched = new Map<number, string>();
      if (missingPids.length > 0) {
        let cwdOut = '';
        try { cwdOut = await this.exec('lsof', ['-nP', '-w', '-a', '-p', missingPids.join(','), '-d', 'cwd', '-Fpn'], 3000); } catch (e) { cwdOut = String((e as { stdout?: unknown }).stdout ?? ''); }
        fetched = parseLsofCwds(cwdOut);
        for (const l of listeners) {
          if (l.pid === undefined) continue;
          const key = cacheKey(l);
          if (this.pidCwdCache.has(key)) continue;
          const dir = fetched.get(l.pid);
          while (this.pidCwdCache.size >= PreviewService.MAX_PID_CWD_CACHE) {
            const oldest = this.pidCwdCache.keys().next().value;
            if (oldest === undefined) break;
            this.pidCwdCache.delete(oldest);
          }
          // Negative-cache unreadable PIDs (e.g. macOS system daemons) for the same TTL to avoid spawning lsof every 3s.
          this.pidCwdCache.set(key, { cwd: dir, at: tNow });
        }
      }
      // Capture rawCwd before awaiting fetchTitle so concurrent web() calls cannot evict it mid-flight.
      const resolvedCwds = listeners.map((l) => {
        const rawCwd = l.pid !== undefined ? (fetched.get(l.pid) ?? this.pidCwdCache.get(cacheKey(l))?.cwd) : undefined;
        return rawCwd && (!this.isAllowedCwd || this.isAllowedCwd(rawCwd)) ? rawCwd : undefined;
      });
      return Promise.all(listeners.map(async (l, idx) => {
        const title = await this.fetchTitle(l.port).catch(() => undefined);
        const cwd = resolvedCwds[idx];
        return {
          host: this.host,
          port: l.port,
          url: `dev/web/${this.host}/${l.port}/`,
          ...(title ? { title } : {}),
          ...(cwd ? { cwd } : {}),
          ...(l.command ? { command: l.command } : {}),
        };
      }));
    })();
    this.webCache = { at: tNow, value };
    return value;
  }

  async list(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }> {
    const [simulators, web] = await Promise.all([this.simulators(), this.web()]);
    return { simulators, web };
  }

  /** JPEG screenshot scaled to ≤ 900 px on its long side; shared for 400 ms. */
  screenshot(udid: string): Promise<Buffer> {
    if (!UDID_RE.test(udid)) return Promise.reject(Object.assign(new Error('udid'), { status: 404, code: 'not_found' }));
    const hit = this.shots.get(udid);
    if (hit && Date.now() - hit.at < 400) return hit.value;
    const value = (async () => {
      const file = path.join(os.tmpdir(), `ax-sim-${randomBytes(6).toString('hex')}.jpg`);
      try {
        await this.exec('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=jpeg', file], 10_000);
        await this.exec('sips', ['-Z', '900', '-s', 'formatOptions', '70', file], 10_000).catch(() => '');
        return await fs.readFile(file);
      } finally {
        await fs.rm(file, { force: true }).catch(() => undefined);
      }
    })();
    this.shots.set(udid, { at: Date.now(), value });
    value.catch(() => this.shots.delete(udid));
    return value;
  }

  async openUrl(udid: string, url: string): Promise<void> {
    if (!UDID_RE.test(udid)) throw Object.assign(new Error('udid'), { status: 404, code: 'not_found' });
    const checked = validateSimulatorUrl(typeof url === 'string' ? url : '');
    if (!checked.ok) {
      throw Object.assign(new Error(checked.error), { status: 400, code: 'shape' });
    }
    await this.exec('xcrun', ['simctl', 'openurl', udid, checked.url], 10_000);
  }
}

async function pageTitle(port: number, ownPorts: ReadonlySet<number> = OWN_PORTS): Promise<string | undefined> {
  const res = await proxyLocal({ method: 'GET', port, path: '/', headers: {}, body: Buffer.alloc(0), timeoutMs: 800, ownPorts });
  if (!/text\/html/.test(String(res.headers['content-type'] ?? ''))) return undefined;
  const m = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(res.body.toString('utf8').slice(0, 64 * 1024));
  return m ? m[1]!.trim() : undefined;
}

export interface ProxyRequest {
  method: string;
  port: number;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  timeoutMs?: number;
  ownPorts?: ReadonlySet<number>;
}
export interface ProxyResponse { status: number; headers: Record<string, string>; body: Buffer }

/** Only the dev-server range `dev/preview` lists (3000–9999), never daemon's own ports. */
export function validProxyPort(port: number, ownPorts: ReadonlySet<number> = OWN_PORTS): boolean {
  return Number.isInteger(port) && port >= 3000 && port <= 9999 && !ownPorts.has(port);
}

/** One buffered request to http://127.0.0.1:<port><path> (never another host). */
export function proxyLocal(r: ProxyRequest): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    if (!validProxyPort(r.port, r.ownPorts)) return reject(Object.assign(new Error('port'), { status: 400, code: 'port' }));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (v === undefined || HOP_HEADERS.has(k.toLowerCase()) || k.toLowerCase().startsWith('x-app-') || k.toLowerCase().startsWith('cf-')) continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    headers.host = `127.0.0.1:${r.port}`;
    headers['accept-encoding'] = 'identity';
    if (r.body.length) headers['content-length'] = String(r.body.length);
    const req = http.request({ host: '127.0.0.1', port: r.port, method: r.method, path: r.path.startsWith('/') ? r.path : `/${r.path}`, headers, timeout: r.timeoutMs ?? 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_PROXY_BODY) { req.destroy(); reject(Object.assign(new Error('too_large'), { status: 502, code: 'too_large' })); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined || HOP_HEADERS.has(k) || k === 'set-cookie' || k === 'content-security-policy') continue;
          out[k] = Array.isArray(v) ? v.join(', ') : v;
        }
        resolve({ status: res.statusCode ?? 502, headers: out, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { status: 504, code: 'timeout' })));
    req.on('error', (e) => reject(Object.assign(e, { status: (e as { status?: number }).status ?? 502, code: (e as { code?: string }).code === 'ECONNREFUSED' ? 'unreachable' : 'proxy' })));
    req.end(r.body);
  });
}

/** For HTML: inject `<base href="<prefix>">` and point root-absolute src/href/action at the proxy prefix. */
export function rewriteHtml(html: string, prefix: string): string {
  const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
  let out = html.replace(/(\s(?:src|href|action)=["'])\/(?!\/)/gi, `$1${p}`);
  const base = `<base href="${p}">`;
  out = /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (m) => `${m}${base}`) : `${base}${out}`;
  return out;
}

/** Proxy + HTML rewrite: what `dev/web/<host>/<port>/<path>` answers. */
export async function proxyWeb(r: ProxyRequest, prefix: string): Promise<ProxyResponse> {
  const res = await proxyLocal(r);
  if (/text\/html/i.test(res.headers['content-type'] ?? '')) {
    const body = Buffer.from(rewriteHtml(res.body.toString('utf8'), prefix), 'utf8');
    return { ...res, body };
  }
  // root-relative redirects stay inside the proxy
  if (res.headers.location?.startsWith('/') && !res.headers.location.startsWith('//')) {
    res.headers.location = `${prefix.replace(/\/$/, '')}${res.headers.location}`;
  }
  return res;
}
