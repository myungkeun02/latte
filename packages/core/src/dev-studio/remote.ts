/**
 * The hub's client for one dev node (`ax devnode serve` on the dev Mac, /dev/v1/* on port 47619, bearer node token).
 * Same `DevBackend` interface as the local service; network failures become 503 `host_offline`.
 */
import type { SeqEvent } from './bus.js';
import type { ProxyRequest, ProxyResponse } from './preview.js';
import { devRateLimitKey } from './opencode-usage.js';
import { appError, type DevBackend, type DevHealthDetail } from './service.js';
import { sanitizeCodexModelName, type DevDiff, type DevFanoutCompare, type DevFanoutGroup, type DevIssueList, type DevOpenAsk, type DevPR, type DevRateLimitReading, type DevRepoInfo, type DevSessionDetail, type DevSessionSummary, type DevSimulator, type DevWebPreview, type HostId } from './types.js';
import type { DevUsageBatch } from './usage-rollup.js';
import { normalizePrFeedbackStatus, type PrAutoArchiveFetchResult, type PrFeedbackFetchResult } from './pr-feedback.js';
import type { PrCiFetchResult } from './ci-wake.js';
import type { ManagedSshKey, SshKeyAddResult, SshKeyRemoveResult } from './ssh-keys.js';

export type FetchLike = typeof fetch;

export interface RemoteNodeOptions {
  id: HostId;
  url: string;
  token: () => Promise<string | undefined> | string | undefined;
  /** Optional hub API base URL advertised to this devnode (`x-ax-hub-url`) so it can proxy API models back through the hub. */
  hubUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Per-attempt timeout (ms) for `/dev/v1/health` probes (default 5000). */
  healthTimeoutMs?: number;
  /** Delay (ms) before the single retry on a timed-out or reset `/dev/v1/health` probe (default 250). */
  healthRetryDelayMs?: number;
}

/** Never forwarded to the node: hop-by-hop headers (fetch refuses some of them), our auth, the proxy prefix. */
const DROP_REQ_HEADERS = new Set([
  'host', 'authorization', 'cookie', 'connection', 'content-length', 'accept-encoding', 'origin', 'referer', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect', 'x-ax-proxy-prefix', 'x-ax-hub-url', 'http2-settings',
]);
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

const RESPONSE_TIMEOUT_NAMES = new Set(['TimeoutError', 'HeadersTimeoutError', 'BodyTimeoutError']);
const RESPONSE_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
/** Network/socket errors that can occur transiently under heavy CPU/I/O load or brief relay switches. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
/** Socket drops safe to immediately retry once on idempotent `/dev/v1/health` probes. */
const RETRYABLE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_RETRY_DELAY_MS = 250;

/** True only for "the node is not reachable" failures (not for a request fetch itself refused). */
export function isNetworkError(e: unknown): boolean {
  const err = e as { name?: string; code?: string; cause?: { code?: string; name?: string } };
  if (err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError' || err?.cause?.name === 'ConnectTimeoutError') return true;
  return NETWORK_CODES.has(err?.code ?? '') || NETWORK_CODES.has(err?.cause?.code ?? '');
}

/** Minimal SSE frame parser (event / id / data lines). */
export class SseParser {
  private buf = '';
  feed(chunk: string): { event: string; id?: string; data: string }[] {
    this.buf += chunk;
    const out: { event: string; id?: string; data: string }[] = [];
    let idx = this.buf.indexOf('\n\n');
    while (idx >= 0) {
      const frame = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      let event = 'message';
      let id: string | undefined;
      const data: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const k = c < 0 ? line : line.slice(0, c);
        const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (k === 'event') event = v;
        else if (k === 'id') id = v;
        else if (k === 'data') data.push(v);
      }
      if (data.length) out.push({ event, ...(id !== undefined ? { id } : {}), data: data.join('\n') });
      idx = this.buf.indexOf('\n\n');
    }
    if (this.buf.length > 2_000_000) this.buf = '';
    return out;
  }
}

export class RemoteDevBackend implements DevBackend {
  readonly hostId: HostId;
  private readonly base: string;
  private readonly f: FetchLike;
  private verified = false;
  /** Shared global SSE listener pools so summary + rate_limit share one upstream connection per node. */
  private summarySubs = new Set<(s: DevSessionSummary) => void>();
  private rateLimitSubs = new Set<(r: DevRateLimitReading) => void>();
  private globalEnds = new Map<() => void, number>();
  private globalOff?: () => void;
  /** Newest rate-limit reading per vendor:account received on the shared global SSE (even before any rateLimitSubs attach). */
  private readonly latestRateLimitMap = new Map<string, DevRateLimitReading>();
  /** Cached Codex capability reported by the remote devnode's authenticated `/dev/v1/health`. */
  private _codexEnabled: boolean | undefined;
  private _codexModel: string | null | undefined;

  get codexEnabled(): boolean | undefined { return this._codexEnabled; }
  get codexModel(): string | null | undefined { return this._codexModel; }

  constructor(private readonly o: RemoteNodeOptions) {
    this.hostId = o.id;
    this.base = `${o.url.replace(/\/+$/, '')}/dev/v1/`;
    this.f = o.fetch ?? fetch;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await this.o.token();
    if (!token) {
      this.verified = false;
      throw appError(503, 'host_offline', '개발 맥 토큰이 없어요.');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(extra)) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'x-ax-hub-url') continue;
      out[k] = v;
    }
    // Set hub-owned auth and callback URL last so caller-supplied extra headers can never override or inject them.
    out.authorization = `Bearer ${token}`;
    if (this.o.hubUrl) out['x-ax-hub-url'] = this.o.hubUrl;
    return out;
  }

  private classifyNetworkError(e: unknown): Error | null {
    if (!isNetworkError(e)) return null;
    const err = e as { name?: string; code?: string; cause?: { name?: string; code?: string } };
    const isConnectTimeout = err?.name === 'ConnectTimeoutError' || err?.cause?.name === 'ConnectTimeoutError'
      || err?.code === 'UND_ERR_CONNECT_TIMEOUT' || err?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
    const timedOut = !isConnectTimeout && (
      RESPONSE_TIMEOUT_NAMES.has(err?.name ?? '') || RESPONSE_TIMEOUT_NAMES.has(err?.cause?.name ?? '')
      || RESPONSE_TIMEOUT_CODES.has(err?.code ?? '') || RESPONSE_TIMEOUT_CODES.has(err?.cause?.code ?? '')
    );
    const transient = timedOut || isConnectTimeout
      || TRANSIENT_NETWORK_CODES.has(err?.code ?? '') || TRANSIENT_NETWORK_CODES.has(err?.cause?.code ?? '');
    const retryableHealth = timedOut
      || RETRYABLE_SOCKET_CODES.has(err?.code ?? '') || RETRYABLE_SOCKET_CODES.has(err?.cause?.code ?? '');
    // Reset verification so recovering after a node offline/restart re-reads `/dev/v1/health` (codexEnabled/codexModel).
    this.verified = false;
    const out = appError(503, 'host_offline', '개발 맥에 연결할 수 없어요.');
    if (timedOut) Object.assign(out, { timedOut: true });
    if (transient) Object.assign(out, { transient: true });
    if (retryableHealth) Object.assign(out, { retryableHealth: true });
    return out;
  }

  private async req(pathAndQuery: string, init: { method?: string; body?: Parameters<typeof fetch>[1] extends { body?: infer B } | undefined ? B : string | Buffer | Uint8Array | null; headers?: Record<string, string>; timeoutMs?: number; passThrough?: boolean } = {}): Promise<Response> {
    if (!this.verified && pathAndQuery !== 'health') await this.verifyHost();
    let res: Response;
    try {
      res = await this.f(this.base + pathAndQuery, {
        method: init.method ?? 'GET',
        headers: await this.headers(init.headers),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(init.timeoutMs ?? this.o.timeoutMs ?? 15_000),
      });
    } catch (e) {
      if ((e as { status?: number }).status) throw e;
      const netErr = this.classifyNetworkError(e);
      if (netErr) throw netErr;
      // fetch refused the request itself (bad header, method…): the node is fine
      throw appError(502, 'bad_request', '요청을 개발 맥에 보내지 못했어요.');
    }
    if (!init.passThrough && res.status >= 500 && res.status !== 503) throw appError(502, 'node_error', '개발 맥에서 오류가 났어요.');
    return res;
  }

  private async delayHealthRetry(): Promise<void> {
    const ms = this.o.healthRetryDelayMs ?? HEALTH_RETRY_DELAY_MS;
    if (ms <= 0) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  private async healthAttempt(timeoutMs: number): Promise<{ res: Response; body: Record<string, unknown> }> {
    const res = await this.req('health', { timeoutMs });
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch (e) {
      const netErr = this.classifyNetworkError(e);
      if (netErr) throw netErr;
    }
    return { res, body };
  }

  private async healthWithRetry(timeoutMs: number): Promise<{ res: Response; body: Record<string, unknown> }> {
    try {
      return await this.healthAttempt(timeoutMs);
    } catch (e) {
      const err = e as { timedOut?: boolean; retryableHealth?: boolean };
      if (!err.timedOut && !err.retryableHealth) throw e;
      await this.delayHealthRetry();
      return this.healthAttempt(timeoutMs);
    }
  }

  /** The node must say it is the host the hub has it configured as (a mixed-up URL would mix sessions). */
  private async verifyHost(): Promise<void> {
    const { body } = await this.healthWithRetry(this.o.healthTimeoutMs ?? HEALTH_TIMEOUT_MS);
    if (body.host !== this.hostId) throw appError(502, 'node_mismatch', `개발 맥 id가 설정(${this.hostId})과 달라요.`);
    if (typeof body.codexEnabled === 'boolean') this._codexEnabled = body.codexEnabled;
    const codexModel = sanitizeCodexModelName(body.codexModel);
    if (codexModel) this._codexModel = codexModel;
    else if (typeof body.codexEnabled === 'boolean') this._codexModel = null;
    this.verified = true;
  }

  private async json<T>(pathAndQuery: string, init: Parameters<RemoteDevBackend['req']>[1] = {}): Promise<T> {
    const res = await this.req(pathAndQuery, init);
    let body: Record<string, unknown> = {};
    try { body = (await res.json()) as Record<string, unknown>; } catch { /* empty */ }
    if (!res.ok) throw appError(res.status, typeof body.error === 'string' ? body.error : 'node_error', typeof body.message === 'string' ? body.message : undefined);
    return body as T;
  }

  async health(): Promise<boolean> {
    return (await this.healthDetail()).ok;
  }

  async healthDetail(): Promise<DevHealthDetail> {
    const t0 = performance.now();
    const timeoutMs = this.o.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    try {
      const { res, body } = await this.healthWithRetry(timeoutMs);
      const r = body as { ok?: boolean; host?: string; uptimeSec?: unknown; codexEnabled?: unknown; codexModel?: unknown; error?: unknown; message?: unknown };
      if (!res.ok) throw appError(res.status, typeof r.error === 'string' ? r.error : 'node_error', typeof r.message === 'string' ? r.message : undefined);
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const ok = r.ok === true && r.host === this.hostId;
      const uptimeSec = typeof r.uptimeSec === 'number' && Number.isFinite(r.uptimeSec) ? Math.floor(r.uptimeSec) : undefined;
      const codexEnabled = typeof r.codexEnabled === 'boolean' ? r.codexEnabled : undefined;
      const codexModel = sanitizeCodexModelName(r.codexModel);
      if (ok) {
        this.verified = true;
        if (codexEnabled !== undefined) this._codexEnabled = codexEnabled;
        if (codexModel !== undefined) this._codexModel = codexModel;
        else if (codexEnabled !== undefined) this._codexModel = null;
      } else {
        this.verified = false;
      }
      return {
        ok, latencyMs,
        ...(uptimeSec !== undefined ? { uptimeSec } : {}),
        ...(codexEnabled !== undefined ? { codexEnabled } : {}),
        ...(codexModel ? { codexModel } : {}),
        ...(!ok ? { error: 'host_mismatch' } : {}),
      };
    } catch (e) {
      this.verified = false;
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
      const timedOut = err.timedOut === true;
      const transient = err.transient === true;
      const code = timedOut ? 'timeout' : (err.code ?? 'unreachable');
      return {
        ok: false,
        latencyMs,
        error: code,
        ...(timedOut ? { timedOut: true } : {}),
        ...(transient ? { transient: true } : {}),
      };
    }
  }

  async list(opts: { internal?: boolean; headless?: boolean; all?: boolean } = {}): Promise<{ repos: DevRepoInfo[]; sessions: DevSessionSummary[] }> {
    const q = new URLSearchParams();
    if (opts.internal) q.set('internal', '1');
    if (opts.headless) q.set('headless', '1');
    if (opts.all) q.set('all', '1');
    const r = await this.json<{ repos?: DevRepoInfo[]; sessions?: DevSessionSummary[] }>(q.size ? `list?${q.toString()}` : 'list', { timeoutMs: 20_000 });
    return { repos: r.repos ?? [], sessions: r.sessions ?? [] };
  }

  async detail(sessionId: string, opts: { before?: number; limit?: number; peek?: boolean } = {}): Promise<DevSessionDetail | null> {
    const q = new URLSearchParams({ session: sessionId });
    if (opts.peek) q.set('peek', '1');
    if (opts.before !== undefined) q.set('before', String(opts.before));
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    const res = await this.req(`detail?${q}`, { timeoutMs: 20_000 });
    if (res.status === 404) return null;
    const body = (await res.json().catch(() => ({}))) as { session?: DevSessionDetail; error?: string };
    if (!res.ok) throw appError(res.status, body.error ?? 'node_error');
    return body.session ?? null;
  }

  async subagent(sessionId: string, subId: string, opts: { before?: number; limit?: number } = {}): Promise<DevSessionDetail | null> {
    const q = new URLSearchParams({ session: sessionId, id: subId });
    if (opts.before !== undefined) q.set('before', String(opts.before));
    if (opts.limit !== undefined) q.set('limit', String(opts.limit));
    const res = await this.req(`subagent?${q}`, { timeoutMs: 20_000 });
    if (res.status === 404) return null;
    const body = (await res.json().catch(() => ({}))) as { session?: DevSessionDetail; error?: string };
    if (!res.ok) throw appError(res.status, body.error ?? 'node_error');
    return body.session ?? null;
  }

  async diff(sessionId: string): Promise<DevDiff> {
    return this.json<DevDiff>(`diff?${new URLSearchParams({ session: sessionId })}`, { timeoutMs: 20_000 });
  }

  async prs(q: { sessionId?: string; repo?: string }): Promise<DevPR[]> {
    const p = new URLSearchParams();
    if (q.sessionId) p.set('session', q.sessionId);
    if (q.repo) p.set('repo', q.repo);
    const r = await this.json<{ prs?: DevPR[] }>(`prs?${p}`, { timeoutMs: 20_000 });
    return r.prs ?? [];
  }

  async issues(q: { sessionId?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList> {
    const p = new URLSearchParams();
    if (q.sessionId) p.set('session', q.sessionId);
    if (q.repo) p.set('repo', q.repo);
    if (q.state) p.set('state', q.state);
    if (q.q) p.set('q', q.q);
    try {
      const r = await this.json<Partial<DevIssueList>>(`issues?${p}`, { timeoutMs: 20_000 });
      return {
        issues: r.issues ?? [],
        linearEnabled: r.linearEnabled === true,
        ...(r.linearError ? { linearError: r.linearError } : {}),
        ...(r.githubError ? { githubError: r.githubError } : {}),
      };
    } catch (e) {
      // Only old dev nodes without /dev/v1/issues (plain 404 without structured error code) degrade to empty.
      const err = e as { status?: number; code?: string };
      if (err.status === 404 && (!err.code || err.code === 'node_error')) return { issues: [], linearEnabled: false };
      throw e;
    }
  }

  async asks(): Promise<DevOpenAsk[]> {
    try {
      const r = await this.json<{ asks?: DevOpenAsk[] }>('asks', { timeoutMs: 15_000 });
      return Array.isArray(r.asks) ? r.asks : [];
    } catch (e) {
      const err = e as { status?: number; code?: string };
      if (err.status === 404 && (!err.code || err.code === 'node_error')) return [];
      throw e;
    }
  }

  async fanouts(): Promise<DevFanoutGroup[]> {
    try {
      const r = await this.json<{ fanouts?: DevFanoutGroup[] }>('fanouts', { timeoutMs: 15_000 });
      return r.fanouts ?? [];
    } catch (e) {
      const err = e as { status?: number; code?: string };
      if (err.status === 404 && (!err.code || err.code === 'node_error')) return [];
      throw e;
    }
  }

  async fanoutCompare(fanoutId: string): Promise<DevFanoutCompare> {
    return this.json<DevFanoutCompare>(`fanout?${new URLSearchParams({ id: fanoutId })}`, { timeoutMs: 25_000 });
  }

  async act(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const longActions = new Set(['fanoutCreate', 'fanoutPick', 'gitCommit', 'gitPush', 'gitCreatePr', 'createFromIssue']);
    const timeoutMs = longActions.has(action) ? 180_000 : 60_000;
    return this.json<Record<string, unknown>>(`act/${encodeURIComponent(action)}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, timeoutMs,
    });
  }

  /** Opens the node's SSE stream; reconnects are the caller's (the app's) job. */
  /** Opens the node's SSE stream; `onEnd` fires when it closes on its own (the app then reconnects). */
  private openSse(query: string, lastId: number | undefined, onFrame: (f: { event: string; id?: string; data: string }) => void, onEnd?: () => void): () => void {
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await this.f(`${this.base}stream${query}`, {
          headers: await this.headers(lastId !== undefined ? { 'last-event-id': String(lastId) } : {}),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) return;
        const parser = new SseParser();
        const dec = new TextDecoder();
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          for (const f of parser.feed(dec.decode(chunk, { stream: true }))) onFrame(f);
        }
      } catch { /* closed or offline */ } finally {
        if (!ctrl.signal.aborted) { try { onEnd?.(); } catch { /* ignore */ } }
      }
    })();
    return () => ctrl.abort();
  }

  subscribe(sessionId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void, onEnd?: () => void): () => void {
    return this.openSse(`?${new URLSearchParams({ session: sessionId })}`, afterSeq, (f) => {
      if (!['status', 'turn', 'delta', 'tool', 'collab', 'permission', 'proposal', 'queue', 'owner_ask', 'status_note'].includes(f.event)) return;
      try {
        const data = JSON.parse(f.data);
        onEvent({ seq: Number(f.id ?? 0), event: { type: f.event, data } as SeqEvent['event'] });
      } catch { /* bad frame */ }
    }, onEnd);
  }

  private ensureGlobalSse(): void {
    if (this.globalOff) return;
    this.globalOff = this.openSse('', undefined, (f) => {
      if (f.event === 'session') {
        try {
          const d = JSON.parse(f.data) as { session?: DevSessionSummary };
          if (d.session) for (const fn of [...this.summarySubs]) fn(d.session);
        } catch { /* bad frame */ }
      } else if (f.event === 'rate_limit') {
        try {
          const d = JSON.parse(f.data) as { reading?: DevRateLimitReading };
          if (d.reading) {
            const key = devRateLimitKey(d.reading);
            const prev = this.latestRateLimitMap.get(key);
            const nextMs = Date.parse(d.reading.at);
            const prevMs = prev ? Date.parse(prev.at) : Number.NaN;
            const isNewerOrEqual = !prev
              || (Number.isFinite(nextMs) && Number.isFinite(prevMs) ? nextMs >= prevMs : d.reading.at >= prev.at);
            if (isNewerOrEqual) this.latestRateLimitMap.set(key, d.reading);
            for (const fn of [...this.rateLimitSubs]) fn(d.reading);
          }
        } catch { /* bad frame */ }
      }
    }, () => {
      this.globalOff = undefined;
      const ends = [...this.globalEnds.keys()];
      this.summarySubs.clear();
      this.rateLimitSubs.clear();
      this.globalEnds.clear();
      for (const fn of ends) { try { fn(); } catch { /* ignore */ } }
    });
  }

  private addGlobalEnd(onEnd?: () => void): void {
    if (!onEnd) return;
    this.globalEnds.set(onEnd, (this.globalEnds.get(onEnd) ?? 0) + 1);
  }

  private removeGlobalEnd(onEnd?: () => void): void {
    if (!onEnd) return;
    const n = (this.globalEnds.get(onEnd) ?? 0) - 1;
    if (n <= 0) this.globalEnds.delete(onEnd);
    else this.globalEnds.set(onEnd, n);
  }

  private maybeCloseGlobalSse(): void {
    if (this.summarySubs.size === 0 && this.rateLimitSubs.size === 0 && this.globalOff) {
      this.globalOff();
      this.globalOff = undefined;
    }
  }

  subscribeSummaries(onSummary: (s: DevSessionSummary) => void, onEnd?: () => void): () => void {
    this.summarySubs.add(onSummary);
    this.addGlobalEnd(onEnd);
    this.ensureGlobalSse();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.summarySubs.delete(onSummary);
      this.removeGlobalEnd(onEnd);
      this.maybeCloseGlobalSse();
    };
  }

  latestRateLimits(): DevRateLimitReading[] {
    return [...this.latestRateLimitMap.values()];
  }

  subscribeRateLimits(onReading: (r: DevRateLimitReading) => void, onEnd?: () => void): () => void {
    this.rateLimitSubs.add(onReading);
    this.addGlobalEnd(onEnd);
    this.ensureGlobalSse();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.rateLimitSubs.delete(onReading);
      this.removeGlobalEnd(onEnd);
      this.maybeCloseGlobalSse();
    };
  }

  async attachPut(bytes: Buffer, contentType: string, name: string): Promise<{ id: string; url: string; name: string }> {
    return this.json('attach', {
      method: 'POST', body: new Uint8Array(bytes), headers: { 'content-type': contentType, 'x-file-name': encodeURIComponent(name) }, timeoutMs: 60_000,
    });
  }

  async attachGet(id: string): Promise<{ bytes: Buffer; contentType: string; name: string } | undefined> {
    const res = await this.req(`attach/${encodeURIComponent(id)}`, { timeoutMs: 30_000 });
    if (!res.ok) return undefined;
    return { bytes: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream', name: id };
  }

  async preview(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }> {
    const r = await this.json<{ simulators?: DevSimulator[]; web?: DevWebPreview[] }>('preview', { timeoutMs: 12_000 });
    return { simulators: r.simulators ?? [], web: r.web ?? [] };
  }

  async simShot(udid: string): Promise<Buffer> {
    const res = await this.req(`preview/sim/${encodeURIComponent(udid)}.jpg`, { timeoutMs: 15_000 });
    if (!res.ok) throw appError(res.status === 404 ? 404 : 502, 'sim_failed');
    return Buffer.from(await res.arrayBuffer());
  }

  async simOpen(udid: string, url: string): Promise<void> {
    await this.json(`preview/sim/${encodeURIComponent(udid)}/open`, { method: 'POST', body: JSON.stringify({ url }), headers: { 'content-type': 'application/json' } });
  }

  async usage(opts: { since: Date; until: Date }): Promise<DevUsageBatch> {
    try {
      const q = new URLSearchParams({ since: opts.since.toISOString(), until: opts.until.toISOString() });
      const r = await this.json<Partial<DevUsageBatch>>(`usage?${q}`, { timeoutMs: 15_000 });
      return { events: r.events ?? [], rateLimits: r.rateLimits ?? [] };
    } catch {
      // Older dev nodes without /dev/v1/usage or offline nodes degrade gracefully.
      return { events: [], rateLimits: [] };
    }
  }

  async prFeedback(sessionId: string): Promise<PrFeedbackFetchResult> {
    try {
      const q = new URLSearchParams({ session: sessionId });
      const res = await this.req(`pr-feedback?${q}`, { timeoutMs: 25_000 });
      if (res.status === 404) return { items: [], ghStatus: 'unsupported' };
      const body = (await res.json().catch(() => ({}))) as Partial<PrFeedbackFetchResult>;
      if (!res.ok) return { items: [], ghStatus: 'error' };
      return {
        items: Array.isArray(body.items) ? body.items : [],
        ghStatus: normalizePrFeedbackStatus(body.ghStatus),
        ...(body.skipped === true ? { skipped: true } : {}),
        ...(typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs) && body.retryAfterMs > 0 ? { retryAfterMs: body.retryAfterMs } : {}),
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      };
    } catch (e) {
      // Rethrow host_offline so DevHub.guarded immediately marks the node offline instead of serializing 25s timeouts.
      if ((e as { code?: string })?.code === 'host_offline') throw e;
      return { items: [], ghStatus: 'error' };
    }
  }

  async prCi(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult> {
    try {
      const q = new URLSearchParams({ session: sessionId, repo, pr: String(prNumber) });
      const res = await this.req(`pr-ci?${q}`, { timeoutMs: 25_000 });
      if (res.status === 404) return { ghStatus: 'unsupported' };
      const body = (await res.json().catch(() => ({}))) as Partial<PrCiFetchResult>;
      if (!res.ok) return { ghStatus: 'error' };
      return {
        ghStatus: normalizePrFeedbackStatus(body.ghStatus),
        ...(body.snapshot && typeof body.snapshot === 'object' ? { snapshot: body.snapshot } : {}),
        ...(typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs) && body.retryAfterMs > 0 ? { retryAfterMs: body.retryAfterMs } : {}),
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      };
    } catch (e) {
      if ((e as { code?: string })?.code === 'host_offline') throw e;
      return { ghStatus: 'error' };
    }
  }

  async prAutoArchive(sessionId: string): Promise<PrAutoArchiveFetchResult> {
    try {
      const q = new URLSearchParams({ session: sessionId });
      const res = await this.req(`pr-auto-archive?${q}`, { timeoutMs: 25_000 });
      if (res.status === 404) return { ghStatus: 'unsupported' };
      const body = (await res.json().catch(() => ({}))) as Partial<PrAutoArchiveFetchResult>;
      if (!res.ok) return { ghStatus: 'error' };
      return {
        ghStatus: normalizePrFeedbackStatus(body.ghStatus),
        ...(body.pr && typeof body.pr === 'object' ? { pr: body.pr } : {}),
        ...(body.skipped === true ? { skipped: true } : {}),
        ...(typeof body.retryAfterMs === 'number' && Number.isFinite(body.retryAfterMs) && body.retryAfterMs > 0 ? { retryAfterMs: body.retryAfterMs } : {}),
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      };
    } catch (e) {
      if ((e as { code?: string })?.code === 'host_offline') throw e;
      return { ghStatus: 'error' };
    }
  }

  async sshKeysList(): Promise<{ keys: ManagedSshKey[] }> {
    const r = await this.json<{ keys?: ManagedSshKey[] }>('ssh-keys', { timeoutMs: 10_000 });
    return { keys: Array.isArray(r.keys) ? r.keys : [] };
  }

  async sshKeysAdd(opts: { publicKey: string; comment?: string }): Promise<SshKeyAddResult> {
    return this.json<SshKeyAddResult>('ssh-keys/add', {
      method: 'POST',
      body: JSON.stringify(opts),
      headers: { 'content-type': 'application/json' },
      timeoutMs: 10_000,
    });
  }

  async sshKeysRemove(opts: { fingerprint: string }): Promise<SshKeyRemoveResult> {
    return this.json<SshKeyRemoveResult>('ssh-keys/remove', {
      method: 'POST',
      body: JSON.stringify(opts),
      headers: { 'content-type': 'application/json' },
      timeoutMs: 10_000,
    });
  }

  async web(r: ProxyRequest, prefix: string): Promise<ProxyResponse> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (v === undefined || DROP_REQ_HEADERS.has(k.toLowerCase())) continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    // set last: a client-sent prefix never wins
    headers['x-ax-proxy-prefix'] = prefix;
    const p = r.path.startsWith('/') ? r.path.slice(1) : r.path;
    // the dev server's own status (incl. 5xx) goes back to the app as is
    const res = await this.req(`web/${r.port}/${p}`, { method: r.method, headers, ...(r.body.length ? { body: new Uint8Array(r.body) } : {}), timeoutMs: 20_000, passThrough: true });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => { if (k !== 'content-length' && k !== 'content-encoding' && k !== 'transfer-encoding' && k !== 'connection') out[k] = v; });
    return { status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) };
  }
}
