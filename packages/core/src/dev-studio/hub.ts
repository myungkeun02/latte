/**
 * Dev Studio hub: merges its own sessions with every remote dev node's (`<host>/<id>`),
 * pages/filters the merged list, and routes reads, actions, streams, diffs, PRs, attachments and previews.
 */
import os from 'node:os';
import { AttentionStore, buildAttentionQueue, parseAttentionTarget, type AttentionSnapshot } from './attention.js';
import type { ApprovalCardEvent, ApprovalCardPoster, ApprovalDecisionResult, BotTriggerProposal, BotWork, BrowserLiveHub } from './external-hooks.js';
import type { SeqEvent } from './bus.js';
import type { PendingApproval } from './collab.js';
import {
  allowedDevProjectModels, defaultProjectSessionTitle, DevProjectStore, isCoordinatorCapableModel,
  isCoordinatorCapableSessionModel, isValidMainSessionId, normalizeProjectInput, PROJECT_ID_RE, resolveProjectRepo,
  type DevStudioProject,
} from './dev-projects.js';
import type { ProxyRequest, ProxyResponse } from './preview.js';
import { isHeadlessSummary } from './headless.js';
import { devRateLimitKey, isOpenCodeStatsReading } from './opencode-usage.js';
import { cleanupChildrenForCoordinator, type AutoArchiveSettings, type AutoArchiveState, type CleanupChildrenResult } from './auto-archive.js';
import { parseGithubRepoSlug, parsePrInput, type CiWakeSessionPayload, type CiWakeWatcher, type PrCiFetchResult } from './ci-wake.js';
import { parseMentions } from './runner.js';
import { appError, COLLAB_INTERNAL_ACTIONS, PROJECT_INTERNAL_ACTIONS, queuedItemModels, type DevBackend, type DevHealthDetail } from './service.js';
import { attributeDevUsageEvents, type DevUsageBatch } from './usage-rollup.js';
import type { PrAutoArchiveFetchResult, PrFeedbackFetchResult } from './pr-feedback.js';
import { KeyedMutex, lruAdd, oneLine, runPool, trimStr } from './internal/json-store.js';
import { HostMetricsReader } from './internal/host-metrics.js';
import { raceTimeout, SingleFlight } from './internal/poll-loop.js';
import {
  DEV_BROWSER_SHOW_REASONS, resolveDevModel, sanitizeCodexModelName,
  type DevBrowserShowReason, type DevBrowserShowResult, type DevChildReportPayload, type DevDiff, type DevFanoutCompare, type DevFanoutGroup,
  type DevHost, type DevHostHealth, type DevIssueList, type DevOpenAsk, type DevOwnerAsk, type DevPR, type DevRateLimitReading, type DevRepoInfo,
  type DevSessionDetail, type DevSessionSource, type DevSessionSummary, type DevSimulator, type DevStreamEvent,
  type DevSubsessionProposal, type DevTurn, type DevWaitForCiRequest, type DevWaitForCiResult, type DevWebPreview, type HostId,
} from './types.js';

export interface HubNode { id: HostId; label: string; backend: DevBackend }
export interface ListQuery {
  limit?: number; cursor?: string; q?: string; source?: string; host?: string; repo?: string; project?: string;
  all?: boolean; internal?: boolean; headless?: boolean; hidden?: boolean;
}

const SOURCE_ALIASES: Record<string, DevSessionSource> = {
  'claude-code': 'claude-code', claude: 'claude-code', claudecode: 'claude-code',
  codex: 'codex', openai: 'codex', antigravity: 'antigravity', agy: 'antigravity', gemini: 'antigravity', studio: 'studio',
};

export function parseSources(raw: string | undefined): Set<DevSessionSource> | null {
  if (!raw) return null;
  const out = new Set<DevSessionSource>();
  for (const w of raw.split(',')) { const s = SOURCE_ALIASES[w.trim().toLowerCase()]; if (s) out.add(s); }
  return out.size ? out : null;
}

const DEGRADED_LATENCY_MS = 1500;
export const OFFLINE_FAILURE_THRESHOLD = 3;
export const OFFLINE_GRACE_MS = 45_000;
export const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const COLLAB_CARD_RE = /^dsc:([a-z0-9][a-z0-9-]{0,30}):([0-9a-f]{24}):(merge|hold)$/;

interface HostState {
  online: boolean; lastSeenAt?: string; checkedAt: number; lastSuccessAt?: number; healthCheckedAt?: number;
  listedAt?: number; latencyMs?: number; uptimeSec?: number; codexEnabled?: boolean; codexModel?: string;
  lastError?: string; consecutiveFailures?: number; firstFailureAt?: number; lastFailureAt?: number;
  sessions: DevSessionSummary[]; repos: DevRepoInfo[];
}

export function deriveHostHealth(st: Pick<HostState, 'online' | 'latencyMs' | 'lastError' | 'consecutiveFailures'>): DevHostHealth {
  if (!st.online) return 'offline';
  return (st.latencyMs !== undefined && st.latencyMs >= DEGRADED_LATENCY_MS) || st.lastError || (st.consecutiveFailures ?? 0) > 0 ? 'degraded' : 'healthy';
}

export function collabApprovalEvent(host: HostId, p: PendingApproval, globalSessionId: string, hostLabel?: string): ApprovalCardEvent {
  return {
    cardId: `dsc:${host}:${p.token}`, host, sessionId: globalSessionId,
    title: String(p.title ?? ''), summary: String(p.summary ?? ''), repoName: p.repoName,
    ...(p.branch ? { branch: p.branch } : {}), ...(p.prUrl ? { prUrl: p.prUrl } : {}),
    ...(p.prNumber !== undefined ? { prNumber: p.prNumber } : {}), ...(hostLabel ? { hostLabel } : {}),
    options: ['merge', 'hold'] as const,
  };
}

const DEFAULT_LOCAL_LABEL = () => os.hostname() || 'local';
const NODE_LIST_TTL_MS = 5_000;
const DEGRADED_RETRY_MS = 5_000;
const OFFLINE_RETRY_MS = 15_000;
const CODEX_PROBE_RETRY_MS = 60_000;
const USAGE_CACHE_TTL_MS = 15_000;
const HOST_METRICS_WAIT_MS = 250;

const stripDetailToSummary = (d: DevSessionDetail): DevSessionSummary => {
  const { turns: _t, firstIndex: _f, hasMore: _h, gitStatus: _gs, gitDiffStat: _gds, gitDiff: _gd, subagents: _sa, streamSeq: _ss, attach: _a, plugins: _p, ...rest } = d;
  return rest;
};

type BotWorkResolver = (req: { sessionId?: string; workId?: string; reason: string; status?: 'done' | 'stopped'; detail?: string; includeWaiting?: boolean }) => Promise<{ resolved: boolean; sessionId?: string; count: number }>;

export class DevHub {
  private readonly nodes = new Map<HostId, HubNode>();
  private readonly state = new Map<HostId, HostState>();
  private readonly titles = new Map<string, string>();
  private readonly inflight = new Map<HostId, Promise<HostState>>();
  private readonly pingFlight = new SingleFlight<DevHost[]>();
  private readonly hostMetrics: HostMetricsReader;
  private readonly sweepFlight = new SingleFlight<number>();
  readonly watchers = new Set<Promise<void>>();
  private cardPoster?: ApprovalCardPoster;
  private readonly carded = new Set<string>();
  private readonly attentionStore: AttentionStore;
  readonly projectStore?: DevProjectStore;
  private readonly syncedProjectRev = new Map<HostId, number>();
  private readonly projectSyncInflight = new Map<HostId, Promise<boolean>>();
  private readonly projectSyncUnsupported = new Set<HostId>();
  private readonly projectSyncEpoch = new Map<HostId, number>();
  private readonly projectSyncBackoff = new Map<HostId, { untilMs: number; delayMs: number; rev: number; lastErrKey: string }>();
  private readonly lastCodexModel = new Map<HostId, string>();
  private botWorksSource?: () => BotWork[];
  private botWorkResolver?: BotWorkResolver;
  private botTriggersSource?: () => BotTriggerProposal[];
  private archivedSessionsSource?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  private readonly latestRateLimitMap = new Map<string, DevRateLimitReading>();
  private readonly reportedRateLimitAt = new Map<string, string>();
  private usageCache?: { at: number; sinceMs: number; untilMs: number; batch: DevUsageBatch };
  private usageInflight?: { sinceMs: number; untilMs: number; gen: number; promise: Promise<DevUsageBatch> };
  private usageCacheGen = 0;
  private readonly lastStudioStatus = new Map<string, string>();
  private lastProjectReadErrKey?: string;
  private hubMainIdsCache?: { projects: readonly DevStudioProject[]; ids: ReadonlySet<string> };
  private hubRevMainIdsCache?: { rev: number; ids: ReadonlySet<string> };
  private readonly sessionProjectMutex = new KeyedMutex();
  private readonly exposedVisible = new Set<string>();
  private readonly summarySeenSets = new Set<Set<string>>();
  private readonly summaryForwarders = new Set<(host: HostId, s: DevSessionSummary) => void>();
  private readonly liveSummaryListeners = new Set<(s: DevSessionSummary) => void>();
  private browserLive?: BrowserLiveHub;
  private offBrowserLive?: () => void;
  private liveSessionId?: string;
  private liveStateSig?: string;
  private _ciWakeWatcher?: CiWakeWatcher;

  constructor(private readonly o: {
    local: DevBackend; localLabel?: string; nodes?: HubNode[]; now?: () => Date;
    replyPollMs?: number; replyTimeoutMs?: number;
    audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
    attentionStore?: AttentionStore; botWorks?: () => BotWork[]; resolveBotWork?: BotWorkResolver;
    archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
    codexConfigured?: boolean; onRateLimit?: (reading: DevRateLimitReading) => void;
    browserLive?: BrowserLiveHub; projectStore?: DevProjectStore;
    autoArchive?: {
      store: { update(body: Record<string, unknown>): Promise<unknown> }; getSettings: () => AutoArchiveSettings;
      prState?: AutoArchiveState; audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
      log?: (line: string) => void; now?: () => Date;
    };
    projectSyncWaitMs?: number; offlineFailureThreshold?: number; offlineGraceMs?: number; ciWakeWatcher?: CiWakeWatcher;
    hostMetrics?: HostMetricsReader;
  }) {
    this.hostMetrics = o.hostMetrics ?? new HostMetricsReader();
    for (const n of o.nodes ?? []) if (HOST_ID_RE.test(n.id) && n.id !== o.local.hostId) this.nodes.set(n.id, n);
    this.attentionStore = o.attentionStore ?? new AttentionStore();
    this.projectStore = o.projectStore ?? o.local.projectStore;
    this.botWorksSource = o.botWorks;
    this.botWorkResolver = o.resolveBotWork;
    this.archivedSessionsSource = o.archivedSessions;
    if (o.archivedSessions) this.syncLocalArchivedSessions(o.archivedSessions);
    if (o.browserLive) this.setBrowserLive(o.browserLive);
    if (o.ciWakeWatcher) this._ciWakeWatcher = o.ciWakeWatcher;
  }

  get local(): DevBackend { return this.o.local; }
  get ciWakeWatcher(): CiWakeWatcher | undefined { return this._ciWakeWatcher; }
  setCiWakeWatcher(watcher: CiWakeWatcher | undefined): void { this._ciWakeWatcher = watcher; }
  notifyCiWaitsChanged(globalSessionId: string): void { void this.emitLiveSummary(globalSessionId); }
  setBotWorks(fn: (() => BotWork[]) | undefined): void { this.botWorksSource = fn; }
  setBotWorkResolver(fn: BotWorkResolver | undefined): void { this.botWorkResolver = fn; }
  setBotTriggers(fn: (() => BotTriggerProposal[]) | undefined): void { this.botTriggersSource = fn; }
  setCardPoster(post: ApprovalCardPoster | undefined): void { this.cardPoster = post; }
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    this.archivedSessionsSource = fn;
    this.syncLocalArchivedSessions(fn);
  }
  private syncLocalArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    const local = this.o.local as DevBackend & { setArchivedSessions?: (f: typeof fn) => void };
    if (typeof local.setArchivedSessions === 'function') local.setArchivedSessions(fn);
  }

  hostBackends(): { id: HostId; label: string; backend: DevBackend }[] {
    return [{ id: this.o.local.hostId, label: this.o.localLabel ?? DEFAULT_LOCAL_LABEL(), backend: this.o.local }, ...[...this.nodes.values()].map((n) => ({ id: n.id, label: n.label, backend: n.backend }))];
  }

  /** Generic guarded host delegation helper. */
  private delegateToHost<T>(host: HostId | undefined, fn: (backend: DevBackend, resolvedHost: HostId) => Promise<T>): Promise<T> {
    const h = host || this.o.local.hostId;
    return this.guarded(h, () => fn(this.backendOf(h), h));
  }

  /** Generic guarded session-routed delegation helper. */
  private delegateToSession<T>(globalId: string, fn: (r: { backend: DevBackend; host: HostId; id: string }) => Promise<T>): Promise<T> {
    const r = this.route(globalId);
    return this.guarded(r.host, () => fn(r));
  }

  /** Generic multi-host parallel fanout helper. */
  private fanoutBackends<T>(fn: (h: { id: HostId; label: string; backend: DevBackend }) => Promise<T>, filter?: (h: { id: HostId; label: string; backend: DevBackend }) => boolean): Promise<T[]> {
    const targets = filter ? this.hostBackends().filter(filter) : this.hostBackends();
    return Promise.all(targets.map(fn));
  }

  private async delegatePrReadOnly<T extends { ghStatus: string }>(
    globalSessionId: string,
    call: (backend: DevBackend, localId: string) => Promise<T> | undefined,
    fallback: (ghStatus: 'unsupported' | 'offline' | 'error') => T,
  ): Promise<T> {
    try {
      const r = this.route(globalSessionId);
      const p = call(r.backend, r.id);
      if (!p) return fallback('unsupported');
      return await this.guarded(r.host, () => p);
    } catch (e) {
      return fallback((e as { code?: string })?.code === 'host_offline' ? 'offline' : 'error');
    }
  }

  setBrowserLive(hub: BrowserLiveHub | undefined): void {
    this.offBrowserLive?.();
    this.offBrowserLive = undefined;
    const prevSid = this.liveSessionId;
    this.browserLive = hub;
    const cur = hub?.devSessionLive();
    this.liveSessionId = cur?.sessionId;
    this.liveStateSig = cur ? `${cur.sessionId}\0${cur.live.url}\0${cur.live.reason}\0${cur.live.at}` : undefined;
    if (prevSid && prevSid !== this.liveSessionId) void this.emitLiveSummary(prevSid);
    if (hub) {
      this.offBrowserLive = hub.subscribe(() => {
        const next = hub.devSessionLive();
        const nextSid = next?.sessionId;
        const nextSig = next ? `${next.sessionId}\0${next.live.url}\0${next.live.reason}\0${next.live.at}` : undefined;
        if (nextSig === this.liveStateSig) return;
        const oldSid = this.liveSessionId;
        this.liveSessionId = nextSid;
        this.liveStateSig = nextSig;
        if (oldSid && oldSid !== nextSid) void this.emitLiveSummary(oldSid);
        if (nextSid) void this.emitLiveSummary(nextSid);
      });
    }
  }

  private applyLive<T extends DevSessionSummary>(s: T): T {
    let out: T = s;
    const cur = this.browserLive?.devSessionLive();
    if (cur && cur.sessionId === out.id) out = { ...out, live: cur.live };
    else if ('live' in out && out.live !== undefined) { out = { ...out }; delete out.live; }
    const waits = this._ciWakeWatcher?.waitsForSession(out.id);
    if (waits?.length) out = { ...out, ciWaits: waits };
    else if ('ciWaits' in out && out.ciWaits !== undefined) { out = { ...out }; delete out.ciWaits; }
    return out;
  }

  private async emitSummaryTo(globalId: string, mode: 'live' | 'hub'): Promise<void> {
    if (mode === 'hub' && !this.summaryForwarders.size) return;
    let r;
    try { r = this.route(globalId); } catch { return; }
    if (mode === 'live' && this.liveSummaryListeners.size === 0 && !this.state.get(r.host)) return;
    const d = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true })).catch(() => null);
    if (!d) return;
    const raw = stripDetailToSummary(d);
    if (mode === 'hub') {
      for (const forward of [...this.summaryForwarders]) { try { forward(r.host, raw); } catch { /* ignore */ } }
      return;
    }
    const summary = this.globalSummary(r.host, raw);
    const latestSt = this.state.get(r.host);
    if (latestSt) { const idx = latestSt.sessions.findIndex((x) => x.id === globalId); if (idx >= 0) latestSt.sessions[idx] = summary; }
    for (const fn of this.liveSummaryListeners) { try { fn(summary); } catch { /* ignore */ } }
  }
  private emitLiveSummary(globalId: string): Promise<void> { return this.emitSummaryTo(globalId, 'live'); }
  private emitHubSummary(globalId: string): Promise<void> { return this.emitSummaryTo(globalId, 'hub'); }

  async showBrowser(req: { host?: HostId; sessionId: string; url: string; reason: DevBrowserShowReason; note?: string }): Promise<DevBrowserShowResult> {
    const fail = (code: 'invalid' | 'disabled' | 'stopped' | 'busy', message: string): DevBrowserShowResult => ({ ok: false, code, message });
    const rawSessionId = trimStr(req.sessionId);
    if (!rawSessionId || rawSessionId.length > 200 || (req.host && rawSessionId.includes('/'))) return fail('invalid', '유효한 세션 ID가 필요해요.');
    const rawUrl = trimStr(req.url);
    let parsed: URL;
    try {
      if (!rawUrl || rawUrl.length > 2000 || /[\x00-\x1f\x7f]/.test(rawUrl)) throw new Error();
      parsed = new URL(rawUrl);
    } catch { return fail('invalid', '유효한 http(s) URL이 필요해요.'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail('invalid', '유효한 http(s) URL이 필요해요.');
    if (parsed.username || parsed.password) return fail('invalid', 'URL에 사용자 이름이나 비밀번호를 넣지 마세요.');
    if (!(DEV_BROWSER_SHOW_REASONS as readonly string[]).includes(req.reason)) return fail('invalid', 'reason은 login, captcha, payment, check, other 중 하나여야 해요.');
    if (!this.browserLive) return fail('disabled', '앱의 브라우저 화면(browser-live) 기능이 꺼져 있어요. aside CLI로 직접 진행해 주세요.');
    const unavail = await this.browserLive.unavailableReason();
    if (unavail === 'stopped') return fail('stopped', '비상 정지 상태라 앱의 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.');
    if (unavail === 'busy') return fail('busy', '브라우저가 다른 작업(웹 심부름)을 하는 중이라 지금은 열 수 없어요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.');
    const busyMsg = '앱의 브라우저 화면이 이미 다른 작업에서 사용 중이에요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.';
    const liveState = this.browserLive.state();
    if (this.browserLive.isBusyFor() || (!liveState.live && liveState.pending && !this.browserLive.devSessionLive())) return fail('busy', busyMsg);
    const globalSessionId = req.host ? this.toGlobal(req.host, rawSessionId) : this.canonicalSessionId(rawSessionId);
    if (!this.browserLive.offer(parsed.toString(), req.reason, { devSessionId: globalSessionId })) return fail('busy', busyMsg);
    const current = this.browserLive.devSessionLive();
    const live = current?.sessionId === globalSessionId ? current.live : { view: 'browser-live' as const, url: parsed.toString(), reason: req.reason, at: this.now().toISOString() };
    const note = typeof req.note === 'string' ? oneLine(req.note).slice(0, 200) : '';
    this.audit('devstudio.browser_show', globalSessionId, { host: req.host ?? this.o.local.hostId, reason: req.reason, site: parsed.hostname || parsed.origin, ...(note ? { note } : {}) });
    return { ok: true, live, message: `앱의 브라우저 화면에 ${parsed.hostname || parsed.toString()} 페이지를 준비했어요(사유: ${req.reason}). 오너가 앱에서 '브라우저 화면 열기'로 직접 처리하고 완료('다 했어요')를 누르면 이 세션으로 계속 진행 메시지가 도착해요. 기다리지 말고 다른 작업을 이어가거나 턴을 마치세요.` };
  }

  async archivedSessionIds(): Promise<ReadonlySet<string>> {
    if (!this.archivedSessionsSource) return new Set();
    try {
      const out = new Set<string>();
      for (const id of await this.archivedSessionsSource()) if (id) out.add(this.canonicalSessionId(id));
      return out;
    } catch { return new Set(); }
  }

  isCodexEnabled(host?: HostId): boolean {
    return this.codexAvailability(host) === true;
  }

  codexAvailability(host?: HostId): boolean | undefined {
    if (this.o.codexConfigured === false) return false;
    if (host !== undefined) {
      if (host === this.o.local.hostId) return this.o.codexConfigured === true || this.o.local.codexEnabled === true;
      const st = this.state.get(host);
      if (st?.online === false) return undefined;
      const known = st?.codexEnabled ?? this.nodes.get(host)?.backend.codexEnabled;
      return known !== undefined ? known : (this.o.codexConfigured === true ? true : undefined);
    }
    if (this.o.codexConfigured === true || this.o.local.codexEnabled === true) return true;
    let unknown = false;
    for (const n of this.nodes.values()) {
      const st = this.state.get(n.id);
      if (st?.online === false) { unknown = true; continue; }
      const known = st?.codexEnabled ?? n.backend.codexEnabled;
      if (known === true) return true;
      if (known === undefined) unknown = true;
    }
    return unknown ? undefined : false;
  }

  codexConfiguredModel(): string | null {
    if (!this.isCodexEnabled()) return null;
    if (this.o.local.codexEnabled && this.o.local.codexModel) return this.o.local.codexModel;
    for (const n of this.nodes.values()) {
      const st = this.state.get(n.id);
      if (st?.online === false || (st?.codexEnabled ?? n.backend.codexEnabled) !== true) continue;
      const model = st?.codexModel ?? (st?.codexEnabled !== undefined ? null : n.backend.codexModel);
      if (model) return model;
    }
    return null;
  }

  private knownCodexModels(): string[] {
    if (this.o.codexConfigured === false) return [];
    const models = new Set<string>();
    const add = (m: string | null | undefined) => { const t = trimStr(m); if (t) models.add(t); };
    add(this.o.local.codexModel);
    for (const n of this.nodes.values()) { add(this.state.get(n.id)?.codexModel); add(n.backend.codexModel); add(this.lastCodexModel.get(n.id)); }
    return [...models];
  }

  codexStatus(): { enabled: boolean; hosts: string[]; model: string | null } {
    if (this.o.codexConfigured === false) return { enabled: false, hosts: [], model: null };
    const hosts = [
      ...(this.o.local.codexEnabled === true ? [this.o.local.hostId] : []),
      ...[...this.nodes.values()].filter((n) => this.state.get(n.id)?.online !== false && (this.state.get(n.id)?.codexEnabled ?? n.backend.codexEnabled) === true).map((n) => n.id),
    ];
    return { enabled: this.isCodexEnabled(), hosts, model: this.codexConfiguredModel() };
  }

  async ensureCodexStatus(opts?: { maxWaitMs?: number }): Promise<{ enabled: boolean; hosts: string[]; model: string | null }> {
    if (this.o.codexConfigured !== false && this.nodes.size > 0) {
      const nowMs = Date.now();
      const needsProbe = [...this.nodes.values()].some((n) => {
        const st = this.state.get(n.id);
        if (!st) return n.backend.codexEnabled === undefined;
        if (!st.online) return nowMs - st.checkedAt >= OFFLINE_RETRY_MS;
        return st.codexEnabled === undefined && n.backend.codexEnabled === undefined && (st.healthCheckedAt === undefined || nowMs - st.healthCheckedAt >= CODEX_PROBE_RETRY_MS);
      });
      if (needsProbe) {
        const probe = this.pingHosts().catch(() => undefined);
        if (opts?.maxWaitMs !== undefined && opts.maxWaitMs >= 0) await raceTimeout(probe, opts.maxWaitMs, undefined);
        else await probe;
      }
    }
    return this.codexStatus();
  }

  stopPollers(): void {
    this.o.local.stopAgyQuotaPoller?.();
    this.offBrowserLive?.();
    this.offBrowserLive = undefined;
  }

  async close(): Promise<void> {
    this.stopPollers();
    await this.fanoutBackends((h) => h.backend.close?.().catch(() => undefined) ?? Promise.resolve());
  }

  private emitPersistedRateLimit(host: HostId, r: DevRateLimitReading): void {
    if (!this.o.onRateLimit || host === this.o.local.hostId || r.vendor !== 'codex' || this.o.codexConfigured === false) return;
    const key = `${r.vendor}:${r.account ?? ''}`;
    const prevAt = this.reportedRateLimitAt.get(key);
    if (prevAt && !DevHub.isNewerReading(r, { ...r, at: prevAt })) return;
    this.reportedRateLimitAt.set(key, r.at);
    try { this.o.onRateLimit(r); } catch { /* ignore */ }
  }

  private now(): Date { return this.o.now?.() ?? new Date(); }

  private recordExposedVisible(id: string): void {
    lruAdd(this.exposedVisible, id, 2000);
    for (const seen of this.summarySeenSets) lruAdd(seen, id, 2000);
  }

  toGlobal(host: HostId, id: string): string { return !id || host === this.o.local.hostId || id.startsWith(`${host}/`) ? id : `${host}/${id}`; }
  private canonicalSessionId(globalId: string): string { try { const r = this.route(globalId); return this.toGlobal(r.host, r.id); } catch { return globalId; } }
  private remote(host: HostId): boolean { return host !== this.o.local.hostId; }
  isApiEnabled(host?: HostId): boolean { return !host || !this.remote(host); }

  route(globalId: string): { backend: DevBackend; host: HostId; id: string } {
    const slash = globalId.indexOf('/');
    if (slash > 0) {
      const host = globalId.slice(0, slash), id = globalId.slice(slash + 1);
      const node = this.nodes.get(host);
      if (node) return { backend: node.backend, host, id };
      if (host === this.o.local.hostId) return { backend: this.o.local, host, id };
      throw appError(404, 'unknown_host', '모르는 맥이에요.');
    }
    return { backend: this.o.local, host: this.o.local.hostId, id: globalId };
  }

  backendOf(host: HostId | undefined): DevBackend {
    if (!host || host === this.o.local.hostId) return this.o.local;
    const n = this.nodes.get(host);
    if (!n) throw appError(404, 'unknown_host', '모르는 맥이에요.');
    return n.backend;
  }

  globalSummary(host: HostId, s: DevSessionSummary): DevSessionSummary {
    if (!this.remote(host)) return this.applyLive({ ...s, host });
    const orchestration = s.orchestration?.tasks?.length
      ? { ...s.orchestration, tasks: s.orchestration.tasks.map((t) => (t.workerSessionId ? { ...t, workerSessionId: this.toGlobal(host, t.workerSessionId) } : t)) }
      : s.orchestration;
    return this.applyLive({
      ...s, host, id: this.toGlobal(host, s.id),
      ...(s.parentId ? { parentId: this.toGlobal(host, s.parentId) } : {}), ...(orchestration ? { orchestration } : {}),
      ...(s.continuedIn ? { continuedIn: this.toGlobal(host, s.continuedIn) } : {}),
      ...(s.fanoutId ? { fanoutId: this.toGlobal(host, s.fanoutId) } : {}),
      ...(s.fanout ? { fanout: { ...s.fanout, groupId: this.toGlobal(host, s.fanout.groupId) } } : {}),
      ...(s.latestAsk ? { latestAsk: this.globalAsk(host, s.latestAsk) } : {}),
    });
  }

  private globalAsk(host: HostId, ask: DevOwnerAsk): DevOwnerAsk {
    if (!this.remote(host)) return { ...ask };
    return { ...ask, ...(ask.sessionId ? { sessionId: this.toGlobal(host, ask.sessionId) } : {}), ...(ask.parentSessionId ? { parentSessionId: this.toGlobal(host, ask.parentSessionId) } : {}) };
  }

  private globalFanoutGroup(host: HostId, g: DevFanoutGroup): DevFanoutGroup {
    if (!this.remote(host)) return { ...g, host };
    return {
      ...g, host, id: this.toGlobal(host, g.id), ...(g.winnerSessionId ? { winnerSessionId: this.toGlobal(host, g.winnerSessionId) } : {}),
      variants: g.variants.map((v) => ({ ...v, ...(v.sessionId ? { sessionId: this.toGlobal(host, v.sessionId) } : {}) })),
    };
  }

  globalTurn(host: HostId, t: DevTurn): DevTurn {
    if (!this.remote(host)) return t;
    const out: DevTurn = { ...t };
    if (t.images?.length) out.images = t.images.map((i) => ({ ...i, id: `${host}/${i.id}`, url: `dev/attach/${host}/${i.id}` }));
    if (t.attachments?.length) out.attachments = t.attachments.map((a) => ({ ...a, id: `${host}/${a.id}`, url: `dev/attach/${host}/${a.id}` }));
    if (t.from?.sessionId && t.from.host === host) out.from = { ...t.from, sessionId: this.toGlobal(host, t.from.sessionId) };
    if (t.proposals?.length) out.proposals = t.proposals.map((p) => this.globalProposal(host, p));
    if (t.ownerAsks?.length) out.ownerAsks = t.ownerAsks.map((a) => this.globalAsk(host, a));
    return out;
  }

  private globalProposal(host: HostId, p: DevSubsessionProposal): DevSubsessionProposal { return p.childId ? { ...p, childId: this.toGlobal(host, p.childId) } : p; }
  globalDetail(host: HostId, d: DevSessionDetail): DevSessionDetail { return this.applyLive({ ...d, ...this.globalSummary(host, d), turns: d.turns.map((t) => this.globalTurn(host, t)) }); }

  globalEvent(host: HostId, e: SeqEvent): SeqEvent {
    if (!this.remote(host)) return e;
    const ev = e.event;
    const data = { ...ev.data, sessionId: this.toGlobal(host, ev.data.sessionId) } as DevStreamEvent['data'];
    if (ev.type === 'turn') (data as { turn: DevTurn }).turn = this.globalTurn(host, (ev.data as { turn: DevTurn }).turn);
    if (ev.type === 'proposal') (data as { proposal: DevSubsessionProposal }).proposal = this.globalProposal(host, ev.data.proposal);
    if (ev.type === 'owner_ask') (data as { ask: DevOwnerAsk }).ask = this.globalAsk(host, ev.data.ask);
    return { seq: e.seq, event: { type: ev.type, data } as DevStreamEvent };
  }

  private get offlineFailureThreshold(): number { return Math.max(1, Math.floor(this.o.offlineFailureThreshold ?? OFFLINE_FAILURE_THRESHOLD)); }
  private get offlineGraceMs(): number { return Math.max(0, Math.floor(this.o.offlineGraceMs ?? OFFLINE_GRACE_MS)); }

  private audit(kind: string, ref: string, detail: Record<string, unknown>): void {
    void this.o.audit?.(kind, ref, detail).catch(() => undefined);
  }
  private requireProjectStore(): DevProjectStore {
    if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
    return this.projectStore;
  }
  private resolveBotWork(req: Parameters<BotWorkResolver>[0]) { return this.botWorkResolver?.(req).catch(() => undefined); }
  private codexErr(): Error { return appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).'); }

  private buildOnlineState(
    host: HostId,
    latest: HostState | undefined,
    opts: {
      nowMs: number; latencyMs: number; listedAt?: number; healthCheckedAt?: number; uptimeSec?: number;
      codexEnabled?: boolean; codexModel?: string | null; sessions: DevSessionSummary[]; repos: DevRepoInfo[];
    },
  ): HostState {
    const uptimeSec = opts.uptimeSec ?? latest?.uptimeSec;
    const codexEnabled = opts.codexEnabled ?? latest?.codexEnabled;
    const codexModel = opts.codexModel || (opts.codexEnabled !== undefined ? undefined : latest?.codexModel);
    const st: HostState = {
      online: true, lastSeenAt: this.now().toISOString(), checkedAt: opts.nowMs, lastSuccessAt: opts.nowMs,
      latencyMs: opts.latencyMs, consecutiveFailures: 0, sessions: opts.sessions, repos: opts.repos,
      ...(opts.listedAt !== undefined ? { listedAt: opts.listedAt } : {}),
      ...(opts.healthCheckedAt !== undefined ? { healthCheckedAt: opts.healthCheckedAt } : latest?.healthCheckedAt !== undefined ? { healthCheckedAt: latest.healthCheckedAt } : {}),
      ...(uptimeSec !== undefined ? { uptimeSec } : {}),
      ...(codexEnabled !== undefined ? { codexEnabled } : {}),
      ...(codexModel ? { codexModel } : {}),
    };
    this.state.set(host, st);
    if (st.codexModel) this.lastCodexModel.set(host, st.codexModel);
    return st;
  }

  private async refresh(host: HostId, backend: DevBackend): Promise<HostState> {
    const prev = this.state.get(host), remote = this.remote(host);
    if (remote && prev) {
      const nowMs = Date.now();
      if (prev.online) {
        if ((prev.consecutiveFailures ?? 0) > 0) { if (nowMs - prev.checkedAt < DEGRADED_RETRY_MS) return prev; }
        else if (prev.checkedAt > 0 && prev.listedAt && nowMs - Math.min(prev.checkedAt, prev.listedAt) < NODE_LIST_TTL_MS) return prev;
      } else if (nowMs - prev.checkedAt < OFFLINE_RETRY_MS) return prev;
    }
    const running = this.inflight.get(host);
    if (running) return running;
    const p = (async () => {
      const startedAt = Date.now(), t0 = performance.now();
      try {
        const r = await backend.list();
        const nowMs = Date.now(), visible = r.sessions.map((s) => this.globalSummary(host, s)).filter((s) => !isHeadlessSummary(s));
        for (const s of visible) this.recordExposedVisible(s.id);
        const st = this.buildOnlineState(host, this.state.get(host) ?? prev, {
          nowMs, latencyMs: remote ? Math.max(0, Math.round(performance.now() - t0)) : 0, listedAt: nowMs,
          codexEnabled: backend.codexEnabled, codexModel: backend.codexModel, sessions: visible, repos: r.repos.map((x) => ({ ...x, host })),
        });
        if (remote && this.projectStore && !this.projectSyncUnsupported.has(host)) {
          const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
          if (this.shouldSyncProjects(host, rev)) void this.syncProjectsToHost(host).catch(() => undefined);
        }
        return st;
      } catch (e) {
        if (!remote) throw e;
        const err = e as { code?: string; timedOut?: boolean; transient?: boolean }, timedOut = err.timedOut === true;
        return this.recordRemoteFailure(host, {
          error: timedOut ? 'timeout' : (err.code ?? 'unreachable'),
          latencyMs: Math.max(0, Math.round(performance.now() - t0)),
          tolerant: timedOut || err.transient === true || err.code === 'timeout', startedAt,
        });
      }
    })().finally(() => this.inflight.delete(host));
    this.inflight.set(host, p);
    return p;
  }

  private shouldSyncProjects(host: HostId, rev: number): boolean {
    if (this.syncedProjectRev.get(host) === rev) return false;
    const b = this.projectSyncBackoff.get(host);
    return !(b && b.rev === rev && Date.now() < b.untilMs);
  }

  private resetProjectSync(host: HostId): void {
    this.syncedProjectRev.delete(host); this.projectSyncUnsupported.delete(host); this.projectSyncBackoff.delete(host);
    this.projectSyncEpoch.set(host, (this.projectSyncEpoch.get(host) ?? 0) + 1);
  }

  private recordRemoteFailure(host: HostId, opts: { error: string; latencyMs?: number; tolerant: boolean; nowMs?: number; startedAt?: number; healthCheckedAt?: number }): HostState {
    const latest = this.state.get(host), nowMs = opts.nowMs ?? Date.now(), startedAt = opts.startedAt ?? nowMs;
    const overlapping = latest?.lastFailureAt !== undefined && startedAt < latest.lastFailureAt;
    const consecutiveFailures = (latest?.consecutiveFailures ?? 0) + (overlapping ? 0 : 1);
    const lastFailureAt = overlapping ? latest!.lastFailureAt! : nowMs;
    const firstFailureAt = latest?.firstFailureAt ?? Math.min(Math.max(startedAt, latest?.lastSuccessAt ?? 0), nowMs);

    if (opts.tolerant && latest?.online === true && consecutiveFailures < this.offlineFailureThreshold && nowMs - firstFailureAt < this.offlineGraceMs) {
      const st: HostState = { ...latest, online: true, checkedAt: nowMs, ...(opts.healthCheckedAt !== undefined ? { healthCheckedAt: opts.healthCheckedAt } : {}), ...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}), lastError: opts.error, consecutiveFailures, firstFailureAt, lastFailureAt };
      this.state.set(host, st);
      return st;
    }
    const st: HostState = {
      online: false, checkedAt: nowMs,
      ...(opts.healthCheckedAt !== undefined ? { healthCheckedAt: opts.healthCheckedAt } : latest?.healthCheckedAt !== undefined ? { healthCheckedAt: latest.healthCheckedAt } : {}),
      ...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}), lastError: opts.error, consecutiveFailures, firstFailureAt, lastFailureAt,
      ...(latest?.lastSeenAt ? { lastSeenAt: latest.lastSeenAt } : {}),
      sessions: (latest?.sessions ?? []).map((s) => ({ ...s, status: 'idle' as const })), repos: latest?.repos ?? [],
    };
    this.state.set(host, st);
    this.resetProjectSync(host);
    return st;
  }

  private recordRemoteSuccess(host: HostId, startedAt?: number, latencyMs?: number): void {
    const st = this.state.get(host);
    if (!st || (startedAt !== undefined && st.lastFailureAt !== undefined && startedAt < st.lastFailureAt)) return;
    const nowMs = Date.now(), nowIso = this.now().toISOString();
    if (!st.online || (st.consecutiveFailures ?? 0) > 0 || st.lastError || st.lastFailureAt !== undefined) {
      const next: HostState = { ...st, online: true, lastSeenAt: nowIso, checkedAt: nowMs, lastSuccessAt: nowMs, consecutiveFailures: 0, ...(latencyMs !== undefined ? { latencyMs } : {}) };
      delete next.firstFailureAt; delete next.lastFailureAt; delete next.lastError;
      this.state.set(host, next);
    } else {
      st.lastSeenAt = nowIso; st.lastSuccessAt = nowMs;
      if (latencyMs !== undefined) st.latencyMs = latencyMs;
    }
  }

  private isGraceExpired(st: HostState | undefined, nowMs = Date.now()): boolean {
    return Boolean(st?.online && (st.consecutiveFailures ?? 0) > 0 && st.firstFailureAt !== undefined && nowMs - st.firstFailureAt >= this.offlineGraceMs);
  }

  private async guarded<T>(host: HostId, fn: () => Promise<T>): Promise<T> {
    if (this.remote(host)) {
      const st = this.state.get(host);
      if (st && !st.online && Date.now() - st.checkedAt < OFFLINE_RETRY_MS) throw appError(503, 'host_offline', '개발 맥이 꺼져 있거나 연결되지 않아요.');
    }
    const startedAt = Date.now(), t0 = performance.now();
    try {
      const res = await fn();
      if (this.remote(host)) this.recordRemoteSuccess(host, startedAt, Math.max(0, Math.round(performance.now() - t0)));
      return res;
    } catch (e) {
      if ((e as { code?: string }).code === 'host_offline' && this.remote(host)) {
        const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
        const timedOut = err.timedOut === true;
        this.recordRemoteFailure(host, { error: timedOut ? 'timeout' : (err.code ?? 'host_offline'), tolerant: timedOut || err.transient === true, startedAt });
      }
      throw e;
    }
  }

  /** Brings the local readings up to date; a stuck vm_stat only costs a short wait. */
  private refreshHostMetrics(): Promise<void> {
    return raceTimeout(this.hostMetrics.refresh(), HOST_METRICS_WAIT_MS, undefined);
  }

  hosts(): DevHost[] {
    const nowMs = Date.now(), localState = this.state.get(this.o.local.hostId);
    const local: DevHost = {
      id: this.o.local.hostId, label: this.o.localLabel ?? DEFAULT_LOCAL_LABEL(), online: true, lastSeenAt: this.now().toISOString(),
      latencyMs: 0, activeAgents: (localState?.sessions ?? []).filter((s) => s.status === 'running' || s.status === 'reviewing').length,
      uptimeSec: Math.floor(process.uptime()), health: 'healthy', codexEnabled: this.isCodexEnabled(this.o.local.hostId),
      ...(this.isCodexEnabled(this.o.local.hostId) && this.o.local.codexModel ? { codexModel: this.o.local.codexModel } : {}),
      ...this.hostMetrics.snapshot(),
    };
    return [local, ...[...this.nodes.values()].map((n) => {
      const st = this.state.get(n.id), online = Boolean(st?.online) && !this.isGraceExpired(st, nowMs);
      const codexEnabled = online ? this.isCodexEnabled(n.id) : false;
      const codexModel = codexEnabled ? (st?.codexModel ?? (st?.codexEnabled !== undefined ? undefined : n.backend.codexModel) ?? undefined) : undefined;
      return {
        id: n.id, label: n.label, online, codexEnabled,
        activeAgents: online ? (st?.sessions ?? []).filter((s) => s.status === 'running' || s.status === 'reviewing').length : 0,
        health: deriveHostHealth({ online, ...(st?.latencyMs !== undefined ? { latencyMs: st.latencyMs } : {}), ...(st?.lastError ? { lastError: st.lastError } : {}), ...(st?.consecutiveFailures ? { consecutiveFailures: st.consecutiveFailures } : {}) }),
        ...(codexModel ? { codexModel } : {}), ...(st?.lastSeenAt ? { lastSeenAt: st.lastSeenAt } : {}),
        ...(st?.latencyMs !== undefined ? { latencyMs: st.latencyMs } : {}), ...(online && st?.uptimeSec !== undefined ? { uptimeSec: st.uptimeSec } : {}),
        ...(st?.lastError ? { lastError: st.lastError } : {}), ...(st?.consecutiveFailures ? { consecutiveFailures: st.consecutiveFailures } : {}),
      };
    })];
  }

  pingHosts(): Promise<DevHost[]> {
    return this.pingFlight.run(async () => {
      const metrics = this.refreshHostMetrics();
      await this.fanoutBackends(async ({ id: host, backend }) => {
        if (!backend.healthDetail) {
          await this.refresh(host, backend).catch(() => undefined);
          const st = this.state.get(host);
          if (st) st.healthCheckedAt = Date.now();
          return;
        }
        const startedAt = Date.now();
        const res: DevHealthDetail = await backend.healthDetail().catch((e) => {
          const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
          const timedOut = err.timedOut === true;
          return { ok: false, latencyMs: 0, error: timedOut ? 'timeout' : (err.code ?? 'unreachable'), ...(timedOut ? { timedOut: true } : {}), ...(err.transient === true ? { transient: true } : {}) };
        });
        const latest = this.state.get(host), nowMs = Date.now();
        if (res.ok) {
          this.buildOnlineState(host, latest, {
            nowMs, latencyMs: res.latencyMs, healthCheckedAt: nowMs,
            ...(latest?.online && latest.listedAt ? { listedAt: latest.listedAt } : {}),
            uptimeSec: res.uptimeSec, codexEnabled: res.codexEnabled, codexModel: res.codexModel,
            sessions: latest?.sessions ?? [], repos: latest?.repos ?? [],
          });
          if (this.remote(host) && res.uptimeSec !== undefined && latest?.uptimeSec !== undefined && res.uptimeSec < latest.uptimeSec) this.resetProjectSync(host);
        } else if (this.remote(host)) {
          this.recordRemoteFailure(host, { error: res.error ?? (res.timedOut ? 'timeout' : 'unreachable'), latencyMs: res.latencyMs, tolerant: res.timedOut === true || res.transient === true || res.error === 'timeout', nowMs, startedAt, healthCheckedAt: nowMs });
        } else {
          this.state.set(host, { online: false, checkedAt: nowMs, healthCheckedAt: nowMs, latencyMs: res.latencyMs, ...(latest?.lastSeenAt ? { lastSeenAt: latest.lastSeenAt } : {}), ...(res.error ? { lastError: res.error } : {}), sessions: (latest?.sessions ?? []).map((s) => ({ ...s, status: 'idle' as const })), repos: latest?.repos ?? [] });
        }
      });
      await metrics;
      return this.hosts();
    });
  }

  async all(opts: { internal?: boolean; headless?: boolean; hidden?: boolean } = {}): Promise<{ sessions: DevSessionSummary[]; repos: DevRepoInfo[] }> {
    const states = await this.fanoutBackends((h) => this.refresh(h.id, h.backend));
    let sessions = states.flatMap((s) => s.sessions);
    const includeHeadless = opts.internal === true || opts.headless === true;
    if (includeHeadless || opts.hidden) {
      sessions = (await this.fanoutBackends(async (h) => {
        if (this.state.get(h.id)?.online === false) return this.state.get(h.id)?.sessions ?? [];
        try {
          return (await h.backend.list({ ...(includeHeadless ? { internal: true, headless: true } : {}), ...(opts.hidden ? { all: true } : {}) })).sessions.map((x) => this.globalSummary(h.id, x));
        } catch { return this.state.get(h.id)?.sessions ?? []; }
      })).flat();
    }
    if (!includeHeadless) sessions = sessions.filter((s) => !isHeadlessSummary(s));
    sessions = sessions.map((s) => this.applyLive(s)).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    for (const s of sessions) { this.titles.set(s.id, s.title); if (!isHeadlessSummary(s)) this.recordExposedVisible(s.id); }
    if (this.titles.size > 20_000) this.titles.clear();
    return { sessions, repos: states.flatMap((s) => s.repos) };
  }

  async syncProjectsToHost(host: HostId): Promise<boolean> {
    if (!this.projectStore || !this.remote(host)) return true;
    if (this.projectSyncUnsupported.has(host)) return false;
    for (;;) {
      const existing = this.projectSyncInflight.get(host);
      if (existing) {
        const ok = await existing;
        if (!ok || this.projectSyncUnsupported.has(host)) return false;
        if (this.syncedProjectRev.get(host) === this.projectStore.revision) return true;
        continue;
      }
      const run = (async (): Promise<boolean> => {
        while (this.projectStore && !this.projectSyncUnsupported.has(host)) {
          const snap = await this.projectStore.snapshot().catch(() => null);
          if (!snap) return false;
          if (!this.shouldSyncProjects(host, snap.revision)) return this.syncedProjectRev.get(host) === snap.revision;
          const epoch = this.projectSyncEpoch.get(host) ?? 0;
          try {
            await this.delegateToHost(host, (b) => b.act('syncProjects', { projects: snap.projects }));
            if ((this.projectSyncEpoch.get(host) ?? 0) !== epoch) { if (this.state.get(host)?.online === false) return false; continue; }
            this.syncedProjectRev.set(host, snap.revision);
            this.projectSyncBackoff.delete(host);
          } catch (e) {
            const code = (e as { code?: string })?.code;
            if ((this.projectSyncEpoch.get(host) ?? 0) === epoch) {
              if (code === 'unknown_action') this.projectSyncUnsupported.add(host);
              else if (code !== 'host_offline') {
                const prev = this.projectSyncBackoff.get(host), sameRev = prev?.rev === snap.revision;
                const delayMs = Math.min(sameRev ? prev!.delayMs * 2 : 5_000, 300_000);
                const errKey = `${code ?? ''}:${(e as Error)?.message ?? String(e)}`;
                if (!sameRev || prev!.lastErrKey !== errKey) console.error(`[dev-studio] syncProjects failed for host=${host}:`, e);
                this.projectSyncBackoff.set(host, { untilMs: Date.now() + delayMs, delayMs, rev: snap.revision, lastErrKey: errKey });
              }
            }
            return false;
          }
          if (this.projectStore.revision === snap.revision) return true;
        }
        return false;
      })().finally(() => { if (this.projectSyncInflight.get(host) === run) this.projectSyncInflight.delete(host); });
      this.projectSyncInflight.set(host, run);
      return await run;
    }
  }

  private syncProjectsBounded(host: HostId, maxWaitMs = this.o.projectSyncWaitMs ?? 1_500): Promise<boolean> {
    return raceTimeout(this.syncProjectsToHost(host).catch(() => false), maxWaitMs, false);
  }

  private async ensureRemoteProjectSynced(host: HostId): Promise<boolean> {
    if (!this.remote(host) || !this.projectStore) return true;
    if (this.projectSyncUnsupported.has(host)) return false;
    const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
    if (this.syncedProjectRev.get(host) === rev) return true;
    this.projectSyncBackoff.delete(host);
    return this.syncProjectsBounded(host);
  }

  private async syncProjectsToAllNodes(): Promise<void> {
    if (this.projectStore && this.nodes.size) await Promise.allSettled([...this.nodes.keys()].map((h) => this.syncProjectsToHost(h)));
  }

  private async validateProjectRepos(host: HostId, repos: readonly string[]): Promise<{ warning?: string }> {
    if (host !== this.o.local.hostId && !this.nodes.has(host)) throw appError(400, 'unknown_host', `등록되지 않은 맥(${host})이에요.`);
    const backend = this.backendOf(host);
    try {
      const res = this.remote(host) ? await this.guarded(host, () => backend.act('checkRepos', { repos })) : await backend.act('checkRepos', { repos });
      const results = Array.isArray(res.results) ? (res.results as { path?: unknown; allowed?: unknown; exists?: unknown; isRepo?: unknown }[]) : null;
      if (!results) return { warning: `${host}의 저장소 확인 응답 형식이 올바르지 않아 존재 여부를 확인하지 못했어요.` };
      const checked = new Set<string>();
      for (const item of results) {
        const p = typeof item.path === 'string' ? item.path : '';
        if (p) checked.add(p);
        if (item.allowed === false) throw appError(400, 'invalid_repo', `허용된 저장소 경로가 아니에요: ${p}`);
        if (item.exists === false) throw appError(400, 'repo_not_found', `${host}에서 저장소 경로를 찾지 못했어요: ${p}`);
        if (item.isRepo === false) throw appError(400, 'repo_not_found', `${host}의 경로가 git 저장소가 아니에요: ${p}`);
      }
      if (results.length !== repos.length || repos.some((r) => !checked.has(r))) return { warning: `${host}에서 일부 저장소의 존재 여부를 확인하지 못했어요. 연결 후 확인해 주세요.` };
      return {};
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (this.remote(host) && code === 'host_offline') return { warning: `${host}에 연결할 수 없어 저장소 존재 여부를 확인하지 못했어요. 연결 후 확인해 주세요.` };
      if (code === 'unknown_action') return this.remote(host) ? { warning: `${host}이(가) 구버전이라 저장소 존재 여부를 확인하지 못했어요.` } : {};
      throw e;
    }
  }

  async list(q: ListQuery): Promise<{ hosts: DevHost[]; repos: DevRepoInfo[]; projects: DevStudioProject[]; sessions: DevSessionSummary[]; nextCursor?: string; total: number; counts: Record<DevSessionSource, number> }> {
    let projectsReadOk = true;
    const [{ sessions, repos }, rawProjects] = await Promise.all([
      this.all({ ...(q.internal ? { internal: true } : {}), ...(q.headless ? { headless: true } : {}), ...(q.hidden ? { hidden: true } : {}) }),
      this.projectStore
        ? this.projectStore.read().then((list) => { this.lastProjectReadErrKey = undefined; return list; }).catch((e) => {
            projectsReadOk = false;
            const errKey = `${(e as { code?: string })?.code ?? ''}:${(e as Error)?.message ?? String(e)}`;
            if (this.lastProjectReadErrKey !== errKey) { this.lastProjectReadErrKey = errKey; console.error('[dev-studio] projects.json read failed:', e); }
            return [] as DevStudioProject[];
          })
        : Promise.resolve([] as DevStudioProject[]),
      this.refreshHostMetrics(),
    ]);
    const mainIds = this.projectStore && projectsReadOk ? this.buildMainIdSet(rawProjects) : undefined;
    const annotated = mainIds ? sessions.map((s) => this.reconcileProjectMain(s, mainIds)) : sessions;
    const projCounts = new Map<string, { sessionCount: number; activeCount: number }>();
    for (const s of annotated) {
      if (!s.projectId) continue;
      const c = projCounts.get(s.projectId) ?? { sessionCount: 0, activeCount: 0 };
      c.sessionCount += 1;
      if (s.status === 'running' || s.status === 'reviewing') c.activeCount += 1;
      projCounts.set(s.projectId, c);
    }
    const projects = rawProjects.map((p) => ({ ...p, sessionCount: projCounts.get(p.id)?.sessionCount ?? 0, activeCount: projCounts.get(p.id)?.activeCount ?? 0 }));
    const needle = (q.q ?? '').trim().toLocaleLowerCase('ko');
    const sources = parseSources(q.source);
    const hosts = q.host ? new Set(q.host.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const projectFilter = (q.project ?? '').trim().toLowerCase();
    const base = annotated.filter((s) => {
      if (hosts && !hosts.has(s.host ?? this.o.local.hostId)) return false;
      if (projectFilter && s.projectId !== projectFilter) return false;
      if (q.repo && s.repoPath !== q.repo && s.repoName !== q.repo) return false;
      return !needle || `${s.title}\n${s.lastLine}\n${s.repoName}\n${s.repoPath}\n${s.branch ?? ''}`.toLocaleLowerCase('ko').includes(needle);
    });
    const counts: Record<DevSessionSource, number> = { 'claude-code': 0, codex: 0, antigravity: 0, studio: 0 };
    for (const s of base) counts[s.source] = (counts[s.source] ?? 0) + 1;
    const filtered = sources ? base.filter((s) => sources.has(s.source)) : base;
    const limit = q.all ? Math.max(1, filtered.length) : Math.min(200, Math.max(1, q.limit ?? 50));
    const offset = q.cursor && /^\d{1,7}$/.test(q.cursor) ? Number(q.cursor) : 0;
    return { hosts: this.hosts(), repos, projects, sessions: filtered.slice(offset, offset + limit), ...(offset + limit < filtered.length ? { nextCursor: String(offset + limit) } : {}), total: filtered.length, counts };
  }

  private invalidateHostList(host: HostId): void { const prev = this.state.get(host); if (prev) delete prev.listedAt; }
  private invalidateSidHost(sid: string | undefined): void { if (!sid) return; try { this.invalidateHostList(this.route(sid).host); } catch { /* gone */ } }

  async resolveCollabNeedsOwner(globalSessionId: string, opts: { status?: 'done' | 'stopped'; detail?: string; includeApproval?: boolean; reason?: string } = {}): Promise<boolean> {
    let r;
    try { r = this.route(globalSessionId); } catch { return false; }
    try {
      const res = await this.guarded(r.host, () => r.backend.act('collabResolve', {
        sessionId: r.id, ...(opts.status ? { status: opts.status } : {}), ...(opts.detail ? { detail: opts.detail } : {}),
        ...(opts.includeApproval ? { includeApproval: true } : {}), ...(opts.reason ? { reason: opts.reason } : {}),
      }));
      if (res.resolved === true) this.invalidateHostList(r.host);
      return res.resolved === true;
    } catch (e) {
      if ((e as { code?: string }).code !== 'unknown_action') return false;
      const target = await this.detail(globalSessionId, { limit: 1, peek: true }).catch(() => null);
      if (!target || target.status === 'running' || target.status === 'reviewing' || target.collab?.status !== 'needs_owner' || (opts.includeApproval !== true && target.collab.stage === 'approval')) return false;
      try {
        const res = await this.guarded(r.host, () => r.backend.act('stop', { sessionId: r.id }));
        if (res.stopped === true) {
          this.invalidateHostList(r.host);
          this.audit('devstudio.collab.resolve_fallback', globalSessionId, { host: r.host, fallback: 'stop', note: 'old_node_stop_may_pause_queue', ...(opts.reason ? { reason: opts.reason } : {}) });
        }
        return res.stopped === true;
      } catch { return false; }
    }
  }

  async resolveArchivedSessions(sessionIds: readonly string[]): Promise<void> {
    const unique = [...new Set(sessionIds.filter(Boolean).map((sid) => this.canonicalSessionId(sid)))];
    if (!unique.length) return;
    const detail = '세션을 보관해 확인 필요 상태를 정리했어요.';
    for (const sid of unique) await this.resolveBotWork({ sessionId: sid, reason: 'archived', status: 'stopped', detail });
    const nowMs = Date.now();
    const candidates = unique.filter((sid) => {
      let r;
      try { r = this.route(sid); } catch { return false; }
      const st = this.state.get(r.host);
      if (!st) return true;
      if (st.online === false && nowMs - st.checkedAt < OFFLINE_RETRY_MS) return false;
      if (st.online && st.listedAt !== undefined && nowMs - st.listedAt < NODE_LIST_TTL_MS) {
        const cached = st.sessions.find((s) => s.id === this.toGlobal(r.host, r.id));
        if (cached && (cached.collab?.status !== 'needs_owner' || cached.collab.stage === 'approval')) return false;
      }
      return true;
    });
    await runPool(candidates, 5, (sid) => this.resolveCollabNeedsOwner(sid, { status: 'stopped', includeApproval: false, detail, reason: 'archived' }).catch(() => false));
  }

  async attention(opts: { host?: string } = {}): Promise<AttentionSnapshot> {
    const [{ sessions }, archivedSessionIds] = await Promise.all([this.all(), this.archivedSessionIds()]);
    const hosts = opts.host ? new Set(opts.host.split(',').map((x) => x.trim()).filter(Boolean)) : undefined;
    return buildAttentionQueue(sessions, {
      store: this.attentionStore,
      ...(this.botWorksSource ? { botWorks: this.botWorksSource() } : {}),
      ...(this.botTriggersSource ? { botTriggers: this.botTriggersSource() } : {}),
      ...(archivedSessionIds.size ? { archivedSessionIds } : {}),
      defaultHost: this.o.local.hostId, knownHosts: new Set<string>([this.o.local.hostId, ...this.nodes.keys()]),
      ...(hosts ? { hosts } : {}), now: this.now(),
    });
  }

  async detail(globalId: string, opts: { before?: number; limit?: number; peek?: boolean } = {}): Promise<DevSessionDetail | null> {
    const r = this.route(globalId);
    const d = await this.guarded(r.host, () => r.backend.detail(r.id, opts));
    if (!d) return null;
    let out = this.globalDetail(r.host, d);
    if (this.projectStore) { const mainIds = await this.mainIdSet(); if (mainIds) out = this.reconcileProjectMain(out, mainIds); }
    if (!isHeadlessSummary(out)) this.recordExposedVisible(out.id);
    return out;
  }

  async subagent(globalId: string, subId: string, opts: { before?: number; limit?: number } = {}): Promise<DevSessionDetail | null> {
    const r = this.route(globalId);
    const d = await this.guarded(r.host, () => r.backend.subagent(r.id, subId, opts));
    return d ? { ...this.globalDetail(r.host, d), id: subId, parentId: globalId } : null;
  }

  diff(globalId: string): Promise<DevDiff> { return this.delegateToSession(globalId, (r) => r.backend.diff(r.id)); }

  prs(q: { sessionId?: string; host?: string; repo?: string }): Promise<DevPR[]> {
    return q.sessionId
      ? this.delegateToSession(q.sessionId, (r) => r.backend.prs({ sessionId: r.id }))
      : this.delegateToHost(q.host, (b) => b.prs({ ...(q.repo ? { repo: q.repo } : {}) }));
  }

  prFeedback(globalSessionId: string): Promise<PrFeedbackFetchResult> {
    return this.delegatePrReadOnly(globalSessionId, (b, id) => b.prFeedback?.(id), (ghStatus) => ({ items: [], ghStatus }));
  }
  prAutoArchive(globalSessionId: string): Promise<PrAutoArchiveFetchResult> {
    return this.delegatePrReadOnly(globalSessionId, (b, id) => b.prAutoArchive?.(id), (ghStatus) => ({ ghStatus }));
  }
  prCi(globalSessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult> {
    return this.delegatePrReadOnly(globalSessionId, (b, id) => b.prCi?.(id, repo, prNumber), (ghStatus) => ({ ghStatus }));
  }

  async autoArchiveSessions(): Promise<DevSessionSummary[]> {
    const [{ sessions }, mainIds] = await Promise.all([this.all(), this.mainIdSet()]);
    return sessions.map((s) => this.reconcileProjectMain(s, mainIds));
  }

  async cleanupChildren(sessionId: string, opts: { dryRun?: boolean; olderThanMinutes?: number } = {}): Promise<CleanupChildrenResult> {
    const raw = trimStr(sessionId);
    if (!raw) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
    const r = this.route(raw), cfg = this.o.autoArchive;
    if (!cfg) throw appError(501, 'not_supported', '자동 보관 저장소가 설정되지 않았어요.');
    return cleanupChildrenForCoordinator({
      sessionId: this.toGlobal(r.host, r.id), dryRun: opts.dryRun === true,
      ...(opts.olderThanMinutes !== undefined && Number.isFinite(opts.olderThanMinutes) && opts.olderThanMinutes >= 0 ? { olderThanMinutes: opts.olderThanMinutes } : {}),
      listSessions: () => this.autoArchiveSessions(), archivedSessionIds: () => this.archivedSessionIds(),
      fetchPr: (id) => this.prAutoArchive(id), archive: async (ids, on) => { await cfg.store.update({ op: 'archive', sessionIds: ids, on }); },
      resolveArchived: (ids) => this.resolveArchivedSessions(ids), getSettings: cfg.getSettings,
      ...(cfg.audit ? { audit: cfg.audit } : {}), ...(cfg.log ? { log: cfg.log } : {}), ...(cfg.now ? { now: cfg.now } : {}), ...(cfg.prState ? { prState: cfg.prState } : {}),
      mainSessionIds: async () => (await this.mainIdSet().catch(() => undefined)) ?? new Set<string>(),
    });
  }

  async issues(q: { sessionId?: string; host?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList> {
    const common = { ...(q.state ? { state: q.state } : {}), ...(q.q ? { q: q.q } : {}) };
    const target = q.sessionId ? this.route(q.sessionId) : { host: q.host || this.o.local.hostId, backend: this.backendOf(q.host), id: '' };
    if (!target.backend.issues) return { issues: [], linearEnabled: false };
    const req = q.sessionId ? { sessionId: target.id, ...common } : { ...(q.repo ? { repo: q.repo } : {}), ...common };
    const res = await this.guarded(target.host, () => target.backend.issues!(req));
    return { ...res, issues: res.issues.map((i) => (i.linkedSessionId ? { ...i, linkedSessionId: this.toGlobal(target.host, i.linkedSessionId) } : i)) };
  }

  async fanouts(): Promise<DevFanoutGroup[]> {
    const lists = await this.fanoutBackends(async (h) => {
      if (!h.backend.fanouts) return [] as DevFanoutGroup[];
      return this.guarded(h.id, () => h.backend.fanouts!()).then((rows) => rows.map((g) => this.globalFanoutGroup(h.id, g))).catch(() => [] as DevFanoutGroup[]);
    });
    return lists.flat().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  async asks(q: { host?: string } = {}): Promise<DevOpenAsk[]> {
    const hosts = q.host ? new Set(q.host.split(',').map((x) => x.trim()).filter(Boolean)) : undefined;
    const lists = await this.fanoutBackends(
      async (h) => {
        if (!h.backend.asks) return [] as DevOpenAsk[];
        return this.guarded(h.id, () => h.backend.asks!())
          .then((rows) => rows.flatMap((r) => (r.sessionId ? [{ ...this.globalAsk(h.id, r), sessionId: this.toGlobal(h.id, r.sessionId), host: h.id } as DevOpenAsk] : [])))
          .catch(() => [] as DevOpenAsk[]);
      },
      hosts ? (h) => hosts.has(h.id) : undefined,
    );
    return lists.flat().sort((a, b) => b.at.localeCompare(a.at));
  }

  async fanoutCompare(globalFanoutId: string): Promise<DevFanoutCompare> {
    const r = this.route(globalFanoutId);
    if (!r.backend.fanoutCompare) throw appError(404, 'not_supported', '이 맥에서는 Fan-out 비교를 지원하지 않아요.');
    const cmp = await this.guarded(r.host, () => r.backend.fanoutCompare!(r.id));
    return {
      group: this.globalFanoutGroup(r.host, cmp.group),
      variants: cmp.variants.map((v) => ({
        ...v,
        variant: { ...v.variant, ...(v.variant.sessionId ? { sessionId: this.toGlobal(r.host, v.variant.sessionId) } : {}) },
        ...(v.session ? { session: this.globalSummary(r.host, v.session) } : {}),
      })),
    };
  }

  private async mapImages(images: unknown, host: HostId): Promise<string[] | undefined> {
    if (!Array.isArray(images)) return undefined;
    const out: string[] = [];
    for (const raw of images.slice(0, 8)) {
      if (typeof raw !== 'string' || !raw) continue;
      const slash = raw.indexOf('/'), srcHost = slash > 0 ? raw.slice(0, slash) : this.o.local.hostId, id = slash > 0 ? raw.slice(slash + 1) : raw;
      if (srcHost === host) { out.push(id); continue; }
      const file = await this.backendOf(srcHost).attachGet(id);
      if (file) out.push((await this.backendOf(host).attachPut(file.bytes, file.contentType, file.name)).id);
    }
    return out;
  }

  private auditRemote(host: HostId, action: string, ref: string, body: Record<string, unknown>): void {
    if (!this.remote(host) || !this.o.audit || action === 'warm' || action === 'files' || action === 'gitDraft') return;
    const detail: Record<string, unknown> = { host };
    for (const k of ['projectId', 'count', 'targets', 'mode', 'model', 'models', 'run', 'reviewerModel', 'branch', 'worktree', 'enabled']) if (body[k] !== undefined) detail[k] = body[k];
    const collab = body.collab as { kind?: unknown; members?: unknown } | undefined;
    if (collab && typeof collab === 'object') detail.collab = { kind: collab.kind, members: collab.members };
    this.audit(`devstudio.${action}`, ref, detail);
  }

  private globalResult(host: HostId, res: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...res };
    for (const k of ['sessionId', 'winnerSessionId', 'fanoutId'] as const) if (typeof res[k] === 'string') out[k] = this.toGlobal(host, res[k]);
    for (const k of ['sessionIds', 'discarded'] as const) if (Array.isArray(res[k])) out[k] = (res[k] as unknown[]).map((x) => (typeof x === 'string' ? this.toGlobal(host, x) : x));
    for (const k of ['discardSkipped', 'skipped'] as const) {
      if (Array.isArray(res[k])) {
        out[k] = (res[k] as unknown[]).map((x) => (x && typeof x === 'object' && typeof (x as { sessionId?: unknown }).sessionId === 'string'
          ? { ...(x as Record<string, unknown>), sessionId: this.toGlobal(host, (x as { sessionId: string }).sessionId) } : x));
      }
    }
    if (res.fanout && typeof res.fanout === 'object') out.fanout = this.globalFanoutGroup(host, res.fanout as DevFanoutGroup);
    if (res.group && typeof res.group === 'object' && Array.isArray((res.group as DevFanoutGroup).variants)) out.group = this.globalFanoutGroup(host, res.group as DevFanoutGroup);
    if (res.session && typeof res.session === 'object') out.session = this.reconcileProjectMain(this.globalDetail(host, res.session as DevSessionDetail));
    if (res.turn && typeof res.turn === 'object') out.turn = this.globalTurn(host, res.turn as DevTurn);
    if (res.proposal && typeof res.proposal === 'object' && this.remote(host)) out.proposal = this.globalProposal(host, res.proposal as DevSubsessionProposal);
    if (res.ask && typeof res.ask === 'object') out.ask = this.globalAsk(host, res.ask as DevOwnerAsk);
    return out;
  }

  private async actProjectSave(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const store = this.requireProjectStore();
    const raw = body.project;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw appError(400, 'invalid_input', '저장할 프로젝트 정보(project)를 확인해 주세요.');
    const input = raw as Partial<DevStudioProject> & { id?: string };
    const createOnly = body.create === true || body.mode === 'create', trimmedId = trimStr(input.id).toLowerCase();
    let project!: DevStudioProject, created = false, warning: string | undefined, prevMain: string | undefined, prevOrch: DevStudioProject['orchestration'] | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const existingList = await store.read();
      const existing = trimmedId ? existingList.find((p) => p.id === trimmedId) : undefined;
      const codexModels = this.knownCodexModels();
      if (existing && this.o.codexConfigured !== false) {
        for (const m of [existing.roles.coordinator, ...existing.roles.ui, ...existing.roles.backend, ...existing.roles.review, ...(existing.roles.other ?? [])]) {
          if (m.startsWith('codex:')) { const mn = sanitizeCodexModelName(m.slice(6)); if (mn) codexModels.push(mn); }
        }
      }
      const knownModels = allowedDevProjectModels({ codexEnabled: this.o.codexConfigured !== false, codexModel: this.codexConfiguredModel(), codexModels });
      const preview = normalizeProjectInput(input, { ...(existing ? { existing } : {}), existingIds: new Set(existingList.map((p) => p.id)), ...(createOnly ? { createOnly: true } : {}), knownModels, defaultHost: this.o.local.hostId });
      const check = await this.validateProjectRepos(preview.project.host, preview.project.repos);
      try {
        const saved = await store.save(input, { ...(createOnly ? { createOnly: true } : {}), ...(existing ? { expectExisting: true } : {}), expectedProjectJson: existing ? JSON.stringify(existing) : null, knownModels, defaultHost: this.o.local.hostId });
        project = saved.project; created = saved.created; warning = check.warning; prevMain = existing?.mainSessionId; prevOrch = existing?.orchestration;
        break;
      } catch (e) { if ((e as { code?: string })?.code === 'conflict' && attempt === 0) continue; throw e; }
    }
    if (prevMain && prevMain !== project.mainSessionId) { this.invalidateSidHost(prevMain); void this.emitHubSummary(prevMain); }
    if (prevOrch === 'off' && project.orchestration !== 'off' && project.mainSessionId) {
      const d = await this.delegateToSession(project.mainSessionId, (r) => r.backend.detail(r.id, { limit: 1, peek: true })).catch(() => null);
      if (d && !(d.participants?.length ? d.participants : [d.model]).some((m) => isCoordinatorCapableSessionModel(m, { source: d.source }))) {
        const mainWarn = '현재 메인 세션의 모델은 하위 세션을 지휘할 수 없어요. 오케스트레이션을 쓰려면 Claude·Codex·OpenCode 세션을 메인으로 다시 지정해 주세요.';
        warning = warning ? `${warning} ${mainWarn}` : mainWarn;
      }
    }
    void this.syncProjectsToAllNodes().catch(() => undefined);
    this.audit('devstudio.project_save', project.id, { created, host: project.host, repos: project.repos.length, orchestration: project.orchestration });
    return { project, ...(warning ? { warning } : {}) };
  }

  private async actSetProject(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
    const sessionIds = [...new Set(rawIds.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 200);
    if (!sessionIds.length) throw appError(400, 'invalid_input', '프로젝트에 넣을 세션 ID 목록(sessionIds)이 필요해요.');
    if (body.projectId !== null && typeof body.projectId !== 'string') throw appError(400, 'invalid_input', '프로젝트 ID(projectId)를 문자열 또는 null로 알려 주세요.');
    const projectId = (typeof body.projectId === 'string' ? body.projectId.trim().toLowerCase() : '') || null;
    if (projectId !== null) {
      if (!PROJECT_ID_RE.test(projectId)) throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
      if (!(await this.requireProjectStore().get(projectId))) throw appError(400, 'project_not_found', `알 수 없는 프로젝트예요: ${projectId}`);
    }
    const byHost = new Map<HostId, { backend: DevBackend; localIds: string[]; clearCandidates: string[] }>();
    const lockIds: string[] = [];
    for (const sid of sessionIds) {
      const r = this.route(sid);
      if (!r.id) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
      const canonical = this.toGlobal(r.host, r.id);
      const bucket = byHost.get(r.host) ?? { backend: r.backend, localIds: [], clearCandidates: [] };
      byHost.set(r.host, bucket);
      if (!bucket.localIds.includes(r.id)) {
        bucket.localIds.push(r.id); bucket.clearCandidates.push(canonical);
        if (r.host === this.o.local.hostId) bucket.clearCandidates.push(`${r.host}/${r.id}`);
        lockIds.push(canonical);
      }
    }
    return this.sessionProjectMutex.withLocks(lockIds, async () => {
      const revBefore = this.projectStore?.revision;
      const updatedByHost = new Map<HostId, string[]>();
      const addUpdated = (h: HostId, ids: readonly string[]) => updatedByHost.set(h, [...(updatedByHost.get(h) ?? []), ...ids]);
      try {
        for (const [host, bucket] of byHost) {
          const remoteSynced = this.remote(host) && projectId !== null ? await this.ensureRemoteProjectSynced(host) : true;
          try { await this.guarded(host, () => bucket.backend.act('setProject', { sessionIds: bucket.localIds, projectId })); }
          catch (e) {
            this.invalidateHostList(host);
            if (this.remote(host) && bucket.localIds.length > 1 && this.projectStore) {
              const otherMainIds = new Set((await this.projectStore.read().catch(() => [] as DevStudioProject[])).filter((p) => p.mainSessionId && p.id !== projectId).map((p) => this.canonicalSessionId(p.mainSessionId!)));
              for (const localId of bucket.localIds) {
                const canonical = this.toGlobal(host, localId);
                if (!otherMainIds.has(canonical)) continue;
                const d = await this.guarded(host, () => bucket.backend.detail(localId, { limit: 1, peek: true })).catch(() => undefined);
                if (d === null || (d && (d.projectId ?? null) === projectId)) addUpdated(host, [canonical]);
              }
            }
            if (!remoteSynced && (e as { code?: string })?.code === 'project_not_found') throw appError(503, 'project_sync_failed', `원격 맥(${host})에 프로젝트 설정을 동기화하지 못했어요. 잠시 후 다시 시도해 주세요.`);
            throw e;
          }
          addUpdated(host, bucket.clearCandidates);
          this.invalidateHostList(host);
          this.auditRemote(host, 'setProject', projectId ?? 'none', { projectId, count: bucket.localIds.length });
        }
      } finally {
        if (this.projectStore) {
          let cleared = false;
          const clearedRemoteIds = new Set<string>();
          for (const [host, candidates] of updatedByHost) {
            if (!candidates.length) continue;
            const clearedIds = await this.projectStore.clearMainSessionFor(candidates, projectId, { host }).catch(() => [] as string[]);
            if (clearedIds.length) { cleared = true; if (this.remote(host)) for (const sid of clearedIds) clearedRemoteIds.add(this.canonicalSessionId(sid)); }
          }
          if (cleared || this.projectStore.revision !== revBefore) void this.syncProjectsToAllNodes().catch(() => undefined);
          for (const gid of clearedRemoteIds) void this.emitHubSummary(gid);
        }
      }
      return { ok: true };
    });
  }

  private async actProjectSetMain(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const projectStore = this.requireProjectStore();
    const projectId = trimStr(body.projectId).toLowerCase();
    if (!projectId || !PROJECT_ID_RE.test(projectId)) throw appError(400, 'invalid_input', '프로젝트 ID를 확인해 주세요.');
    if (body.sessionId !== null && typeof body.sessionId !== 'string') throw appError(400, 'invalid_input', '세션 ID(sessionId)를 문자열 또는 null로 알려 주세요.');
    const sessionId = (typeof body.sessionId === 'string' ? body.sessionId.trim() : '') || null;
    if (!(await projectStore.get(projectId))) throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
    if (sessionId === null) {
      const revBefore = projectStore.revision;
      const { project, previousMainSessionId } = await projectStore.setMainSession(projectId, null);
      this.invalidateSidHost(previousMainSessionId);
      if (previousMainSessionId) void this.emitHubSummary(previousMainSessionId);
      if (projectStore.revision !== revBefore) void this.syncProjectsToAllNodes().catch(() => undefined);
      this.audit('devstudio.project_set_main', projectId, { sessionId: null });
      return { project };
    }
    const r = this.route(sessionId);
    if (!r.id) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
    const canonicalId = this.toGlobal(r.host, r.id);
    if (!isValidMainSessionId(canonicalId)) throw appError(400, 'invalid_input', '세션 ID 형식이 올바르지 않아요.');
    return this.sessionProjectMutex.withLock(canonicalId, async () => {
      const cur = await projectStore.get(projectId);
      if (!cur) throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
      if (r.host !== cur.host) throw appError(400, 'host_mismatch', `이 프로젝트는 ${cur.host} 호스트에 있어요. 같은 맥의 세션을 골라 주세요.`);
      const target = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true }));
      if (!target) throw appError(404, 'not_found', `세션을 찾지 못했어요: ${canonicalId}`);
      if (target.parentId) throw appError(400, 'invalid_main', '하위 세션은 메인으로 지정할 수 없어요. 최상위 세션을 골라 주세요.');
      if (target.confined) throw appError(400, 'invalid_main', '제한된 봇 세션은 메인으로 지정할 수 없어요. 일반 세션을 골라 주세요.');
      if (cur.orchestration !== 'off' && !(target.participants?.length ? target.participants : [target.model]).some((m) => isCoordinatorCapableSessionModel(m, { source: target.source }))) {
        throw appError(400, 'invalid_coordinator', '이 세션의 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 세션을 메인으로 골라 주세요.');
      }
      const remoteSynced = this.remote(r.host) ? await this.ensureRemoteProjectSynced(r.host) : true;
      const aliases = r.host === this.o.local.hostId ? [`${r.host}/${r.id}`] : [];
      const revBefore = projectStore.revision;
      let changedBackend = false, succeeded = false;
      try {
        try { await this.guarded(r.host, () => r.backend.act('setProject', { sessionIds: [r.id], projectId })); }
        catch (e) {
          if (!remoteSynced && (e as { code?: string })?.code === 'project_not_found') throw appError(503, 'project_sync_failed', `원격 맥(${r.host})에 프로젝트 설정을 동기화하지 못했어요. 잠시 후 다시 시도해 주세요.`);
          throw e;
        }
        changedBackend = true;
        let setMainRes;
        try {
          await this.guarded(r.host, () => r.backend.act('approvalMode', { sessionId: r.id, mode: 'auto' }));
          setMainRes = await projectStore.setMainSession(projectId, canonicalId, { aliases, expectedHost: r.host });
        } catch (e) {
          const err = e as { status?: number; code?: string; easy?: string };
          const detail = typeof err?.easy === 'string' && err.easy.trim() ? ` (${err.easy.trim()})` : '';
          throw Object.assign(appError(typeof err?.status === 'number' ? err.status : 500, typeof err?.code === 'string' && err.code ? err.code : 'partial_main_set', `메인 지정 중 일부만 반영됐어요. 같은 요청을 다시 보내 주세요.${detail}`), { cause: e });
        }
        succeeded = true;
        this.invalidateHostList(r.host);
        this.invalidateSidHost(setMainRes.previousMainSessionId);
        void this.emitHubSummary(canonicalId);
        if (setMainRes.previousMainSessionId && this.canonicalSessionId(setMainRes.previousMainSessionId) !== canonicalId) void this.emitHubSummary(setMainRes.previousMainSessionId);
        if (projectStore.revision !== revBefore) void this.syncProjectsToAllNodes().catch(() => undefined);
        this.audit('devstudio.project_set_main', projectId, { sessionId: canonicalId, host: r.host });
        return { project: setMainRes.project };
      } finally {
        if (changedBackend && !succeeded) {
          this.invalidateHostList(r.host);
          const clearedIds = await projectStore.clearMainSessionFor([canonicalId, ...aliases], projectId, { host: r.host }).catch(() => [] as string[]);
          if (clearedIds.length || projectStore.revision !== revBefore) void this.syncProjectsToAllNodes().catch(() => undefined);
          if (clearedIds.length) void this.emitHubSummary(canonicalId);
        }
      }
    });
  }

  private async actAttention(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = trimStr(body.op), id = trimStr(body.id), itemAt = trimStr(body.itemAt) || this.now().toISOString();
    if (!id || !['snooze', 'unsnooze', 'dismiss', 'resolve'].includes(op)) throw appError(400, 'invalid_input', '처리할 알림 항목과 동작(snooze | unsnooze | dismiss | resolve)을 알려 주세요.');
    if (op === 'snooze') {
      const minutes = typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : 60;
      const snoozedUntil = await this.attentionStore.snooze(id, minutes, itemAt, this.now());
      this.audit('devstudio.attention', id, { op, minutes });
      return { id, op, snoozedUntil };
    }
    if (op === 'unsnooze') {
      const cleared = await this.attentionStore.unsnooze(id);
      this.audit('devstudio.attention', id, { op });
      return { id, op, cleared };
    }
    await this.attentionStore.dismiss(id, itemAt, this.now());
    let resolved = false;
    const target = parseAttentionTarget(id);
    const status: 'done' | 'stopped' = op === 'resolve' ? 'done' : 'stopped';
    const detail = op === 'resolve' ? '확인 완료로 닫았어요.' : '알림에서 닫았어요.';
    const reason = op === 'resolve' ? 'attention_resolve' : 'attention_dismiss';
    if (target.kind === 'collab_blocked') {
      const sid = this.canonicalSessionId(target.sessionId);
      if (sid !== target.sessionId) await this.attentionStore.dismiss(`collab_blocked:${sid}`, itemAt, this.now());
      const [collabRes, bwRes] = await Promise.all([
        this.resolveCollabNeedsOwner(sid, { status, includeApproval: false, detail, reason }),
        this.resolveBotWork({ sessionId: sid, reason, status, detail }),
      ]);
      resolved = collabRes || Boolean(bwRes?.resolved);
    } else if (target.kind === 'bot_work' && (target.phase === 'needs_owner' || op === 'resolve')) {
      const includeWaiting = target.phase === 'waiting_owner';
      const workStatus: 'done' | 'stopped' = includeWaiting ? 'stopped' : status;
      const workDetail = includeWaiting ? '알림에서 머지 대기 항목을 닫았어요.' : detail;
      const bwRes = await this.resolveBotWork({ workId: target.workId, reason, status: workStatus, detail: workDetail, includeWaiting });
      const matched = Boolean(bwRes?.resolved);
      const fallbackSid = trimStr(body.sessionId);
      const rawSid = matched ? (bwRes?.sessionId || fallbackSid) : (!includeWaiting ? fallbackSid : '');
      const sid = rawSid ? this.canonicalSessionId(rawSid) : '';
      let collabRes = false;
      if (sid) {
        await this.attentionStore.dismiss(`collab_blocked:${sid}`, itemAt, this.now());
        collabRes = await this.resolveCollabNeedsOwner(sid, { status: workStatus, includeApproval: includeWaiting && matched, detail: workDetail, reason });
      }
      resolved = matched || collabRes;
    }
    this.audit('devstudio.attention', id, { op, resolved });
    return { id, op, resolved };
  }

  private assertHubCodexAllowed(action: string, body: Record<string, unknown>): void {
    if (this.o.codexConfigured !== false) return;
    if (action === 'uninvite' || (action === 'subsession' && trimStr(body.decision) === 'decline')) return;
    const requested: string[] = [];
    for (const k of ['model', 'reviewerModel', 'executorModel'] as const) if (trimStr(body[k])) requested.push(trimStr(body[k]));
    for (const k of ['models', 'targets'] as const) if (Array.isArray(body[k])) for (const m of body[k] as unknown[]) if (trimStr(m)) requested.push(trimStr(m));
    const collab = body.collab && typeof body.collab === 'object' ? (body.collab as { members?: unknown }) : null;
    if (Array.isArray(collab?.members)) for (const m of collab.members) if (trimStr(m)) requested.push(trimStr(m));
    const mentionTargets = action === 'send' && typeof body.prompt === 'string'
      ? parseMentions(body.prompt, []).targets
      : action === 'queue' && trimStr(body.op) === 'edit' && typeof body.text === 'string' ? parseMentions(body.text, []).targets : [];
    if ([...requested, ...mentionTargets].some((m) => resolveDevModel(m).vendor === 'codex')) {
      throw this.codexErr();
    }
  }

  async act(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if ((COLLAB_INTERNAL_ACTIONS as readonly string[]).includes(action) || (PROJECT_INTERNAL_ACTIONS as readonly string[]).includes(action) || action === 'childReport') {
      throw appError(404, 'unknown_action', '지원하지 않는 동작이에요.');
    }
    if (action === 'answerAsk' && !trimStr(body.sessionId)) {
      const askId = trimStr(body.askId) || trimStr(body.id);
      if (!askId) throw appError(400, 'invalid_input', '질문 ID를 확인해 주세요.');
      const found = (await this.asks()).find((a) => a.id === askId);
      if (!found) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
      body = { ...body, sessionId: found.sessionId };
    }
    if (action === 'cleanupChildren') {
      const sid = trimStr(body.sessionId), rawOlder = body.olderThanMinutes;
      if (!sid) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
      if (rawOlder !== undefined && rawOlder !== null && (typeof rawOlder !== 'number' || !Number.isFinite(rawOlder) || rawOlder < 0)) throw appError(400, 'invalid_input', 'olderThanMinutes는 0 이상의 숫자여야 해요.');
      return { ...(await this.cleanupChildren(sid, { dryRun: body.dryRun === true, ...(typeof rawOlder === 'number' ? { olderThanMinutes: rawOlder } : {}) })) };
    }
    if (action === 'projectSave') return this.actProjectSave(body);
    if (action === 'projectDelete') {
      const store = this.requireProjectStore();
      const id = trimStr(body.id).toLowerCase();
      if (!id) throw appError(400, 'invalid_input', '삭제할 프로젝트 ID를 알려 주세요.');
      const existing = await store.get(id).catch(() => undefined);
      if (!(await store.delete(id))) throw appError(404, 'not_found', '프로젝트를 찾지 못했어요.');
      if (existing?.mainSessionId) { this.invalidateSidHost(existing.mainSessionId); void this.emitHubSummary(existing.mainSessionId); }
      void this.syncProjectsToAllNodes().catch(() => undefined);
      this.audit('devstudio.project_delete', id, {});
      return { ok: true, id };
    }
    if (action === 'setProject') return this.actSetProject(body);
    if (action === 'projectSetMain') return this.actProjectSetMain(body);
    if (action === 'pingHosts') return { hosts: await this.pingHosts() };
    if (action === 'attention') return this.actAttention(body);
    if (action === 'message') return this.message(body);

    this.assertHubCodexAllowed(action, body);

    if (action === 'create' || action === 'pruneWorktrees' || action === 'fanoutCreate' || action === 'createFromIssue') {
      let host = typeof body.host === 'string' && body.host ? body.host : this.o.local.hostId;
      const { host: _h, ...rest } = body;
      let forwardBody: Record<string, unknown> = { ...rest };
      if (action === 'create' && trimStr(body.projectId)) {
        const projectId = trimStr(body.projectId).toLowerCase();
        const project = await this.requireProjectStore().get(projectId);
        if (!project) throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
        host = project.host;
        const rawRepo = trimStr(body.repoPath), repoPath = rawRepo ? resolveProjectRepo(project, rawRepo) : project.primaryRepo;
        if (!repoPath) throw appError(400, 'invalid_repo', `이 프로젝트에 등록된 저장소가 아니에요: ${rawRepo}`);
        const explicitModels = Array.isArray(body.models) ? body.models.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()).slice(0, 4) : [];
        if (!explicitModels.length && trimStr(body.model)) explicitModels.push(trimStr(body.model));
        const models = explicitModels.length ? explicitModels : [project.roles.coordinator];
        if (project.orchestration !== 'off' && !isCoordinatorCapableModel(models[0]!)) throw appError(400, 'invalid_coordinator', '이 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 중 하나를 지휘자로 골라 주세요.');
        if (this.o.codexConfigured === false && models.some((m) => resolveDevModel(m).vendor === 'codex')) throw this.codexErr();
        const prompt = trimStr(body.prompt);
        forwardBody = { ...forwardBody, projectId: project.id, repoPath, models, worktree: typeof body.worktree === 'boolean' ? body.worktree : project.worktree, title: trimStr(body.title) || (prompt ? defaultProjectSessionTitle(project, prompt) : project.name) };
      }
      const backend = this.backendOf(host);
      const syncWarn = action === 'create' && trimStr(body.projectId) && this.remote(host) && !(await this.syncProjectsBounded(host))
        ? `원격 맥(${host})에 프로젝트 설정을 동기화하지 못해 지휘 지침 없이 세션이 시작될 수 있어요.` : undefined;
      const images = action === 'create' || action === 'fanoutCreate' ? await this.mapImages(body.images, host) : undefined;
      const out = this.globalResult(host, await this.guarded(host, () => backend.act(action, { ...forwardBody, ...(images ? { images } : {}) })));
      if (syncWarn && !out.warning) out.warning = syncWarn;
      this.auditRemote(host, action, String(out.fanoutId ?? out.sessionId ?? forwardBody.repoPath ?? ''), forwardBody);
      return out;
    }

    if (action === 'fanoutPick' || action === 'fanoutDiscard') {
      const gfid = typeof body.fanoutId === 'string' ? body.fanoutId : '';
      if (!gfid) throw appError(400, 'invalid_input', '비교 그룹 ID가 필요해요.');
      const r = this.route(gfid);
      const localBody: Record<string, unknown> = { ...body, fanoutId: r.id };
      for (const k of ['winnerSessionId', 'sessionId', 'keepSessionId'] as const) {
        if (typeof body[k] === 'string' && body[k]) {
          const sr = this.route(body[k] as string);
          if (sr.host !== r.host) throw appError(400, 'invalid_input', '다른 맥의 세션은 선택할 수 없어요.');
          localBody[k] = sr.id;
        }
      }
      const out = this.globalResult(r.host, await this.guarded(r.host, () => r.backend.act(action, localBody)));
      this.auditRemote(r.host, action, gfid, body);
      return out;
    }

    const key = action === 'fork' ? 'parentId' : 'sessionId';
    const gid = typeof body[key] === 'string' ? (body[key] as string) : '';
    if (!gid) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
    let effectiveBody = body;
    if (this.o.codexConfigured === false) {
      if (action === 'warm') {
        try { const d = await this.detail(gid, { limit: 1, peek: true }); if (d && resolveDevModel(d.model).vendor === 'codex') return { warmed: false }; }
        catch (e) { return (e as { code?: string }).code === 'host_offline' ? { warmed: false, offline: true } : { warmed: false }; }
      } else {
        const queueOp = action === 'queue' ? trimStr(body.op) : '', hasModel = trimStr(body.model).length > 0;
        const hasSendTarget = hasModel || (Array.isArray(body.targets) && body.targets.some((x) => trimStr(x).length > 0)) || (typeof body.prompt === 'string' && parseMentions(body.prompt, []).targets.length > 0) || (body.collab !== undefined && body.collab !== null);
        const needsCheck = (action === 'send' && !hasSendTarget) || (action === 'fork' && !hasModel) || action === 'resume'
          || (action === 'applyReview' && !trimStr(body.executorModel)) || (action === 'subsession' && trimStr(body.decision) === 'create' && !hasModel)
          || (action === 'queue' && (queueOp === 'now' || queueOp === 'edit')) || action === 'gitFixChecks' || (action === 'gitCommit' && body.fixWithAi === true);
        if (needsCheck) {
          const d = await this.detail(gid, { limit: action === 'subsession' ? 12 : 1, peek: true });
          if (action === 'queue' && (queueOp === 'now' || queueOp === 'edit')) {
            if (d) {
              const q = d.queue ?? [], qid = trimStr(body.id);
              const models = queuedItemModels(q.find((x) => x.id === qid), d.model, queueOp === 'edit' && typeof body.text === 'string' ? body.text : undefined);
              if (queueOp === 'edit' && q[0] && q[0].id !== qid && !q[0].error) models.push(...queuedItemModels(q[0], d.model));
              if (models.some((m) => resolveDevModel(m).vendor === 'codex')) throw this.codexErr();
            }
          } else {
            let effModel = d?.model;
            if (action === 'subsession' && trimStr(body.proposalId) && d) {
              for (const t of d.turns) { const p = t.proposals?.find((x) => x.id === trimStr(body.proposalId)); if (p?.model) { effModel = p.model; break; } }
            }
            if (effModel && resolveDevModel(effModel).vendor === 'codex') {
              if (action === 'gitCommit') effectiveBody = { ...body, fixWithAi: false };
              else throw this.codexErr();
            }
          }
        }
      }
    }

    const r = this.route(gid);
    if (this.remote(r.host) && this.projectStore && !this.projectSyncUnsupported.has(r.host) && (action === 'send' || action === 'instructions' || action === 'fork')) {
      const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
      if (this.shouldSyncProjects(r.host, rev)) await this.syncProjectsBounded(r.host);
    }
    const canonicalId = this.toGlobal(r.host, r.id);
    const images = await this.mapImages(effectiveBody.images, r.host);
    const runAction = async () => {
      const revBefore = action === 'delete' ? this.projectStore?.revision : undefined;
      const actionRes = await this.guarded(r.host, () => r.backend.act(action, { ...effectiveBody, [key]: r.id, ...(images ? { images } : {}) }));
      if (action === 'delete') {
        this.invalidateHostList(r.host);
        if (this.projectStore) {
          const cleared = await this.projectStore.clearMainSessionFor([canonicalId, ...(r.host === this.o.local.hostId ? [`${r.host}/${r.id}`] : [])], null, { host: r.host }).catch(() => [] as string[]);
          if (cleared.length || this.projectStore.revision !== revBefore) void this.syncProjectsToAllNodes().catch(() => undefined);
        }
      }
      return actionRes;
    };
    let res: Record<string, unknown>;
    try { res = action === 'delete' ? await this.sessionProjectMutex.withLock(canonicalId, runAction) : await runAction(); }
    catch (e) { if (action === 'warm' && (e as { code?: string }).code === 'host_offline') return { warmed: false, offline: true }; throw e; }

    if (action === 'delete') {
      this.browserLive?.dropDevSessionPending(canonicalId);
      void this._ciWakeWatcher?.clearSession(canonicalId).catch(() => undefined);
    }
    const postResolve: Partial<Record<string, { reason: string; status: 'done' | 'stopped'; detail: string; includeWaiting?: boolean }>> = {
      stop: { reason: 'session_stopped', status: 'stopped', detail: '세션이 중지되어 확인 필요 상태를 정리했어요.', includeWaiting: true },
      delete: { reason: 'session_deleted', status: 'stopped', detail: '세션이 삭제되어 확인 필요 상태를 정리했어요.', includeWaiting: true },
      clearContext: { reason: 'clear_context', status: 'stopped', detail: '새 대화를 시작해 확인 필요 상태를 정리했어요.' },
    };
    const resolveCfg = postResolve[action] ?? (((action === 'send' && (body.collab === undefined || body.collab === null) && !res.queued) || action === 'review' || action === 'applyReview' || (action === 'resume' && body.automated !== true))
      ? { reason: 'new_turn', status: 'done' as const, detail: '세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.' } : undefined);
    if (resolveCfg || (action === 'resume' && body.automated === true) || action === 'setAutoOrchestrate') {
      this.invalidateHostList(r.host);
      if (resolveCfg) await this.resolveBotWork({ sessionId: canonicalId, ...resolveCfg });
    }
    const out = this.globalResult(r.host, res);
    this.auditRemote(r.host, action, typeof out.sessionId === 'string' ? out.sessionId : gid, body);
    return out;
  }

  private async titleOf(globalId: string): Promise<string> {
    const known = this.titles.get(globalId);
    if (known) return known;
    const d = await this.detail(globalId, { limit: 1, peek: true }).catch(() => null);
    if (d) { this.titles.set(globalId, d.title); return d.title; }
    return '다른 세션';
  }

  async deliverChildReport(payload: DevChildReportPayload & { host?: string }): Promise<boolean> {
    const [parentId, childId, reportId, wakeText, messageText] = [
      trimStr(payload.parentId), trimStr(payload.childId), trimStr(payload.reportId),
      trimStr(payload.wakeText).slice(0, 8000), trimStr(payload.messageText).slice(0, 8000),
    ];
    if (!parentId || !childId || !reportId || !wakeText) return false;
    let target;
    try { target = this.route(parentId); } catch { return false; }
    const res = await this.guarded(target.host, () => target.backend.act('childReport', {
      parentId: target.id, childId, childTitle: trimStr(payload.childTitle).slice(0, 200) || childId,
      ...(trimStr(payload.childBranch) ? { childBranch: trimStr(payload.childBranch).slice(0, 200) } : {}),
      childHost: trimStr(payload.childHost) || (payload.host ?? target.host),
      reportId: reportId.slice(0, 240), messageText, wakeText,
      ...(trimStr(payload.to) ? { to: trimStr(payload.to).slice(0, 200) } : {}), ...(payload.update === true ? { update: true } : {}),
    }));
    return res.delivered === true;
  }

  async registerCiWait(sessionId: string, req: DevWaitForCiRequest): Promise<DevWaitForCiResult> {
    if (!this._ciWakeWatcher) return { ok: false, message: '이 허브에는 CI 완료 워처가 설정되지 않았어요.' };
    const rawSid = trimStr(sessionId);
    if (!rawSid) return { ok: false, message: '유효한 세션 ID가 필요해요.' };
    let canonicalId: string;
    try { const r = this.route(rawSid); canonicalId = this.toGlobal(r.host, r.id); } catch { return { ok: false, message: '세션 호스트를 찾을 수 없어요.' }; }
    let parsed;
    try { parsed = parsePrInput(req.pr, req.repo); } catch (e) { return { ok: false, message: (e as Error)?.message || 'PR 정보를 확인해 주세요.' }; }
    const repo = parsed.repo ?? parseGithubRepoSlug(req.repoRemote);
    if (!repo) return { ok: false, message: 'GitHub 저장소(owner/name)를 알 수 없어요. repo 인자나 전체 PR URL을 함께 넘겨 주세요.' };
    try {
      const { wait, duplicate, suppressed } = await this._ciWakeWatcher.register({
        sessionId: canonicalId, prNumber: parsed.prNumber, repo,
        ...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}), ...(req.note ? { note: req.note } : {}),
        ...(req.source ? { source: req.source } : {}), ...(req.model ? { to: req.model } : {}),
      });
      if (suppressed || !wait) return { ok: false, message: `PR #${parsed.prNumber} (${repo})는 방금 깨우기를 보낸 상태라 자동 재등록을 건너뛰었어요.` };
      const summary = { id: wait.id, prNumber: wait.prNumber, repo: wait.repo, ...(wait.prUrl ? { prUrl: wait.prUrl } : {}), ...(wait.note ? { note: wait.note } : {}), registeredAt: wait.registeredAt, source: wait.source, ...(wait.lastState ? { lastState: wait.lastState } : {}), ...(wait.lastCheckedAt ? { lastCheckedAt: wait.lastCheckedAt } : {}) };
      const noteText = wait.note ? ` (${wait.note})` : '';
      const message = duplicate
        ? `PR #${wait.prNumber} (${wait.repo}) CI 완료 대기가 이미 등록되어 있어요${noteText}. 체크가 끝나면 이 세션을 자동으로 깨워 드릴게요.`
        : `PR #${wait.prNumber} (${wait.repo}) CI 완료 대기를 등록했어요${noteText}. 체크가 끝나면 이 세션을 자동으로 깨워 드릴게요. 이제 턴을 마치고 기다려도 됩니다.`;
      return { ok: true, wait: summary, duplicate, message };
    } catch (e) { return { ok: false, message: (e as Error)?.message || 'CI 완료 대기를 등록하지 못했어요.' }; }
  }

  async deliverCiWake(globalSessionId: string, payload: CiWakeSessionPayload): Promise<boolean> {
    const res = await this.delegateToSession(globalSessionId, (target) => target.backend.act('childReport', {
      parentId: target.id, childId: 'ci-wake', childTitle: 'CI 워처', childHost: this.o.local.hostId,
      reportId: payload.wakeId.slice(0, 240), messageText: payload.messageText.slice(0, 8000), wakeText: payload.wakeText.slice(0, 8000),
      ...(payload.to ? { to: payload.to.slice(0, 200) } : {}), update: true,
    }));
    return res.delivered === true;
  }

  async message(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const to = typeof body.toSessionId === 'string' ? body.toSessionId : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const fromId = typeof body.fromSessionId === 'string' && body.fromSessionId ? body.fromSessionId : '';
    const fromTitle = !fromId && typeof body.fromTitle === 'string' ? body.fromTitle.trim().slice(0, 80) : '';
    if (!to || !text.trim()) throw appError(400, 'invalid_input', '받는 세션과 메시지를 확인해 주세요.');
    if (this.o.codexConfigured === false && body.run === true) {
      const d = await this.detail(to, { limit: 1, peek: true });
      if (d && resolveDevModel(d.model).vendor === 'codex') throw this.codexErr();
    }
    const target = this.route(to);
    const from = fromId ? { sessionId: fromId, title: await this.titleOf(fromId), host: this.route(fromId).host }
      : fromTitle ? { sessionId: '', title: fromTitle, host: target.host } : undefined;
    const fromForTarget = from?.sessionId && from.host === target.host ? { ...from, sessionId: this.route(from.sessionId).id } : from;
    const res = await this.guarded(target.host, () => target.backend.act('message', { toSessionId: target.id, text, run: body.run === true, ...(fromForTarget ? { from: fromForTarget } : {}) }));
    if (body.run === true && res.running === true && !fromId && !fromTitle) {
      this.invalidateHostList(target.host);
      await this.resolveBotWork({ sessionId: this.toGlobal(target.host, target.id), reason: 'new_turn', status: 'done', detail: '세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.' });
    }
    this.auditRemote(target.host, 'message', to, { run: body.run === true });
    if (body.run === true && res.running === true && fromId) {
      const sentAt = typeof (res.turn as DevTurn | undefined)?.at === 'string' ? (res.turn as DevTurn).at : this.now().toISOString();
      const w = this.relayReply(to, fromId, sentAt).catch(() => undefined);
      this.watchers.add(w);
      void w.finally(() => this.watchers.delete(w));
    }
    return this.globalResult(target.host, res);
  }

  private async relayReply(toId: string, fromId: string, sentAt: string): Promise<void> {
    const poll = this.o.replyPollMs ?? 2500, deadline = Date.now() + (this.o.replyTimeoutMs ?? 30 * 60_000);
    let answer: DevTurn | undefined;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, poll));
      const d = await this.detail(toId, { limit: 6, peek: true }).catch(() => null);
      if (!d || d.status !== 'idle') continue;
      answer = [...d.turns].reverse().find((t) => t.role === 'assistant' && t.at >= sentAt);
      break;
    }
    if (!answer?.text) return;
    const target = this.route(toId), sender = this.route(fromId), title = await this.titleOf(toId);
    await this.guarded(sender.host, () => sender.backend.act('message', {
      toSessionId: sender.id, text: answer!.text.slice(0, 8000),
      from: { sessionId: target.host === sender.host ? target.id : toId, title, host: target.host },
    }));
  }

  sweepApprovals(): Promise<number> {
    return this.sweepFlight.run(async () => {
      const post = this.cardPoster;
      if (!post) return 0;
      let n = 0;
      const hosts = this.hostBackends().filter((h) => !this.remote(h.id) || this.state.get(h.id)?.online !== false || Date.now() - (this.state.get(h.id)?.checkedAt ?? 0) >= OFFLINE_RETRY_MS);
      for (const h of hosts) {
        let pending: PendingApproval[] = [];
        try { const res = await h.backend.act('collabPending', {}); pending = Array.isArray(res.pending) ? (res.pending as PendingApproval[]) : []; } catch { continue; }
        for (const p of pending) {
          if (!/^[0-9a-f]{24}$/.test(p.token) || typeof p.sessionId !== 'string') continue;
          const cardId = `dsc:${h.id}:${p.token}`;
          if (!this.carded.has(cardId)) {
            try { await post(collabApprovalEvent(h.id, p, this.toGlobal(h.id, p.sessionId), this.remote(h.id) ? h.label : undefined)); }
            catch (e) { console.error(`[dev-studio] approval card not posted: ${(e as Error)?.message ?? e}`); continue; }
            lruAdd(this.carded, cardId, 2000);
            n++;
            this.audit('devstudio.collab.card', this.toGlobal(h.id, p.sessionId), { host: h.id, prNumber: p.prNumber });
          }
          await h.backend.act('collabCardPosted', { sessionId: p.sessionId, token: p.token, cardId }).catch(() => undefined);
        }
      }
      return n;
    });
  }

  startApprovalSweep(ms = 15_000): () => void {
    const t = setInterval(() => { void this.sweepApprovals().catch(() => undefined); }, ms);
    t.unref?.();
    return () => clearInterval(t);
  }

  async decideCollabApproval(host: HostId, token: string, decision: 'merge' | 'hold'): Promise<ApprovalDecisionResult> {
    let res: Record<string, unknown>;
    try { res = await this.delegateToHost(host, (b) => b.act('collabDecide', { token, decision })); }
    catch (e) {
      return { ok: false, retry: true, text: (e as { code?: string }).code === 'host_offline' ? '호스트가 오프라인이라 지금은 처리할 수 없어요. 연결되면 다시 시도해 주세요.' : '처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.' };
    }
    const text = typeof res.text === 'string' ? res.text : (res.ok ? '처리했어요.' : '처리하지 못했어요.');
    if (res.retry === true) return { ok: false, retry: true, text };
    const sessionId = typeof res.sessionId === 'string' ? this.toGlobal(host, res.sessionId) : undefined;
    this.audit('devstudio.collab.answer', sessionId ?? `${host}:${token.slice(0, 6)}`, { host, decision, ok: res.ok === true });
    return { ok: res.ok === true, text, ...(sessionId ? { sessionId } : {}) };
  }

  subscribe(globalId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void, onEnd?: () => void): () => void {
    const r = this.route(globalId);
    return r.backend.subscribe(r.id, afterSeq, (e) => onEvent(this.globalEvent(r.host, e)), onEnd);
  }

  private buildMainIdSet(projects: readonly DevStudioProject[]): ReadonlySet<string> {
    return new Set(projects.filter((p) => p.mainSessionId).map((p) => this.canonicalSessionId(p.mainSessionId!)));
  }

  private async mainIdSet(): Promise<ReadonlySet<string> | undefined> {
    if (!this.projectStore) return undefined;
    const rev = await this.projectStore.peekRevision().catch(() => -1);
    if (rev >= 0 && this.hubRevMainIdsCache?.rev === rev) return this.hubRevMainIdsCache.ids;
    const snap = await this.projectStore.snapshot().catch(() => null);
    if (!snap) return undefined;
    const ids = this.buildMainIdSet(snap.projects);
    this.hubRevMainIdsCache = { rev: snap.revision, ids };
    return ids;
  }

  private cachedMainSessionIds(): ReadonlySet<string> | undefined {
    const projects = this.projectStore?.cachedProjects();
    if (!projects) { this.hubMainIdsCache = undefined; return undefined; }
    if (this.hubMainIdsCache?.projects !== projects) this.hubMainIdsCache = { projects, ids: this.buildMainIdSet(projects) };
    return this.hubMainIdsCache.ids;
  }

  private reconcileProjectMain<T extends DevSessionSummary>(s: T, mainIds?: ReadonlySet<string>): T {
    const ids = mainIds ?? this.cachedMainSessionIds();
    if (!ids) return s;
    if (ids.has(s.id)) return s.projectMain ? s : { ...s, projectMain: true as const };
    if (!s.projectMain) return s;
    const { projectMain: _drop, ...rest } = s;
    return rest as T;
  }

  subscribeSummaries(onSummary: (s: DevSessionSummary) => void, onEnd?: () => void, opts?: { headless?: boolean }): () => void {
    const includeHeadless = opts?.headless === true;
    const seenVisible = includeHeadless ? null : new Set<string>(this.exposedVisible);
    if (seenVisible) this.summarySeenSets.add(seenVisible);
    if (this.projectStore && !this.projectStore.cachedProjects()) void this.projectStore.read().catch(() => undefined);
    const emitGlobal = (raw: DevSessionSummary) => {
      const global = this.reconcileProjectMain(raw);
      if (isHeadlessSummary(global)) {
        this.exposedVisible.delete(global.id);
        if (!includeHeadless) {
          if (!seenVisible!.delete(global.id)) return;
          onSummary({ ...global, headless: true, status: 'idle', waiting: undefined });
          return;
        }
      } else if (!includeHeadless) this.recordExposedVisible(global.id);
      if (global.source === 'studio') {
        const prev = this.lastStudioStatus.get(global.id);
        this.lastStudioStatus.set(global.id, global.status);
        if (prev === 'running' && (global.status === 'idle' || global.status === 'error')) this.invalidateUsageCache();
      }
      onSummary(global);
    };
    const forward = (host: HostId, s: DevSessionSummary) => emitGlobal(this.globalSummary(host, s));
    this.summaryForwarders.add(forward);
    this.liveSummaryListeners.add(emitGlobal);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.summaryForwarders.delete(forward);
      this.liveSummaryListeners.delete(emitGlobal);
      if (seenVisible) this.summarySeenSets.delete(seenVisible);
    };
    const handleEnd = onEnd ? () => { cleanup(); onEnd(); } : undefined;
    const offs = this.hostBackends().map((h) => h.backend.subscribeSummaries((s) => forward(h.id, s), handleEnd));
    return () => { cleanup(); for (const off of offs) off(); };
  }

  private static isNewerReading(next: DevRateLimitReading, prev: DevRateLimitReading | undefined): boolean {
    if (!prev) return true;
    const [nextMs, prevMs] = [Date.parse(next.at), Date.parse(prev.at)];
    return Number.isFinite(nextMs) && Number.isFinite(prevMs) ? nextMs > prevMs : next.at > prev.at;
  }

  private static normalizeRateLimit(host: HostId, r: DevRateLimitReading): DevRateLimitReading {
    return isOpenCodeStatsReading(r) ? { ...r, raw: { ...(r.raw as Record<string, unknown>), host } } : r;
  }

  private ingestRateLimit(host: HostId, r: DevRateLimitReading, invalidateCache: boolean): DevRateLimitReading | null {
    if (this.o.codexConfigured === false && r.vendor === 'codex') return null;
    const nr = DevHub.normalizeRateLimit(host, r);
    const key = devRateLimitKey(nr, { perHost: true });
    if (DevHub.isNewerReading(nr, this.latestRateLimitMap.get(key))) {
      this.latestRateLimitMap.set(key, nr);
      if (invalidateCache) this.invalidateUsageCache();
    }
    this.emitPersistedRateLimit(host, nr);
    return nr;
  }

  latestRateLimits(): DevRateLimitReading[] {
    for (const h of this.hostBackends()) for (const r of h.backend.latestRateLimits?.() ?? []) this.ingestRateLimit(h.id, r, true);
    const all = [...this.latestRateLimitMap.values()];
    return this.o.codexConfigured === false ? all.filter((r) => r.vendor !== 'codex') : all;
  }

  subscribeRateLimits(onReading: (r: DevRateLimitReading) => void, onEnd?: () => void): () => void {
    const offs = this.hostBackends().flatMap((h) => h.backend.subscribeRateLimits
      ? [h.backend.subscribeRateLimits((r) => { const nr = this.ingestRateLimit(h.id, r, true); if (nr) onReading(nr); }, onEnd)]
      : []);
    return () => { for (const off of offs) off(); };
  }

  attachPut(bytes: Buffer, contentType: string, name: string) { return this.o.local.attachPut(bytes, contentType, name); }
  attachGet(host: HostId | undefined, id: string) { return this.delegateToHost(host, (b) => b.attachGet(id)); }
  simShot(host: HostId, udid: string): Promise<Buffer> { return this.delegateToHost(host, (b) => b.simShot(udid)); }
  simOpen(host: HostId, udid: string, url: string): Promise<void> { return this.delegateToHost(host, (b) => b.simOpen(udid, url)); }
  web(host: HostId, req: ProxyRequest, prefix: string): Promise<ProxyResponse> { return this.delegateToHost(host, (b) => b.web(req, prefix)); }

  async preview(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }> {
    const empty = { simulators: [] as DevSimulator[], web: [] as DevWebPreview[] };
    const all = await this.fanoutBackends((h) => {
      if (this.remote(h.id) && this.state.get(h.id)?.online === false) return Promise.resolve(empty);
      return h.backend.preview().then((p) => (this.remote(h.id)
        ? { simulators: p.simulators.map((s) => ({ ...s, host: h.id })), web: p.web.map((w) => ({ ...w, host: h.id, url: `dev/web/${h.id}/${w.port}/` })) }
        : p)).catch(() => empty);
    });
    return { simulators: all.flatMap((a) => a.simulators), web: all.flatMap((a) => a.web) };
  }

  invalidateUsageCache(): void { this.usageCacheGen += 1; this.usageCache = undefined; this.usageInflight = undefined; }

  async usage(opts: { since: Date; until: Date; fresh?: boolean }): Promise<DevUsageBatch> {
    const sinceMs = opts.since.getTime(), untilMs = opts.until.getTime(), nowMs = Date.now();
    const covers = (c: { sinceMs: number; untilMs: number }) => c.sinceMs <= sinceMs && Math.abs(c.untilMs - untilMs) <= 60_000;
    const filterBatch = (b: DevUsageBatch): DevUsageBatch => ({
      events: b.events.filter((ev) => { const ms = Date.parse(ev.at); return !Number.isFinite(ms) || (ms >= sinceMs && ms <= untilMs); }),
      rateLimits: [...b.rateLimits],
    });
    if (!opts.fresh && this.usageCache && nowMs - this.usageCache.at < USAGE_CACHE_TTL_MS && covers(this.usageCache)) return filterBatch(this.usageCache.batch);
    if (!opts.fresh && this.usageInflight && this.usageInflight.gen === this.usageCacheGen && covers(this.usageInflight)) return filterBatch(await this.usageInflight.promise);
    if (opts.fresh) this.invalidateUsageCache();
    const gen = this.usageCacheGen;

    const run = (async (): Promise<DevUsageBatch> => {
      const hostBatches = await this.fanoutBackends(async (h) => {
        if (!h.backend.usage || (this.remote(h.id) && this.state.get(h.id)?.online === false)) return { host: h.id, batch: { events: [], rateLimits: [] } as DevUsageBatch };
        const raw = await h.backend.usage({ since: opts.since, until: opts.until }).catch((): DevUsageBatch => ({ events: [], rateLimits: [] }));
        return {
          host: h.id,
          batch: {
            events: raw.events.map((ev) => ({ ...ev, host: h.id, sessionId: this.toGlobal(h.id, ev.sessionId) })),
            rateLimits: raw.rateLimits.map((rl) => DevHub.normalizeRateLimit(h.id, rl)),
          },
        };
      });
      const events = attributeDevUsageEvents(hostBatches.flatMap((b) => b.batch.events).sort((a, b) => a.at.localeCompare(b.at)), this.botWorksSource?.() ?? []);
      const rlMap = new Map<string, DevRateLimitReading>();
      const addRl = (rl: DevRateLimitReading) => {
        const key = devRateLimitKey(rl, { perHost: true });
        if (DevHub.isNewerReading(rl, rlMap.get(key))) rlMap.set(key, rl);
      };
      for (const { host, batch } of hostBatches) for (const rl of batch.rateLimits) { const nr = this.ingestRateLimit(host, rl, false); if (nr) addRl(nr); }
      for (const rl of this.latestRateLimitMap.values()) if (!(this.o.codexConfigured === false && rl.vendor === 'codex')) addRl(rl);
      const batch: DevUsageBatch = { events, rateLimits: [...rlMap.values()] };
      const doneAt = Date.now();
      const existingBroader = this.usageCache && doneAt - this.usageCache.at < USAGE_CACHE_TTL_MS && this.usageCache.sinceMs < sinceMs && Math.abs(this.usageCache.untilMs - untilMs) <= 60_000;
      if (gen === this.usageCacheGen && !existingBroader) this.usageCache = { at: doneAt, sinceMs, untilMs, batch };
      return batch;
    })();
    const entry = { sinceMs, untilMs, gen, promise: run };
    this.usageInflight = entry;
    try { return await run; } finally { if (this.usageInflight === entry) this.usageInflight = undefined; }
  }
}
