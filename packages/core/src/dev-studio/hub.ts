/**
 * Dev Studio hub: merges its own sessions with every remote dev node's
 * (ids `<host>/<id>`), pages/filters the merged list, and routes reads, actions, streams, diffs, PRs, attachments and
 * previews to the host that owns the session. Inter-session `message`s may cross hosts; with `run` the answer is posted
 * back to the sender session when the target finishes.
 *
 * A node that does not answer is `online:false`: its last listed sessions are still shown (status 'idle') and every
 * action on it fails with 503 `host_offline`.
 */
import os from 'node:os';
import { AttentionStore, buildAttentionQueue, parseAttentionTarget, type AttentionSnapshot } from './attention.js';
import type {
  ApprovalCardEvent,
  ApprovalCardPoster,
  ApprovalDecisionResult,
  BotTriggerProposal,
  BotWork,
  BrowserLiveHub,
} from './external-hooks.js';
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
import {
  DEV_BROWSER_SHOW_REASONS, resolveDevModel, sanitizeCodexModelName,
  type DevBrowserShowReason, type DevBrowserShowResult, type DevChildReportPayload, type DevDiff, type DevFanoutCompare, type DevFanoutGroup,
  type DevHost, type DevHostHealth, type DevIssueList, type DevOpenAsk, type DevOwnerAsk, type DevPR, type DevRateLimitReading, type DevRepoInfo,
  type DevSessionDetail, type DevSessionSource, type DevSessionSummary, type DevSimulator, type DevStreamEvent,
  type DevSubsessionProposal, type DevTurn, type DevWaitForCiRequest, type DevWaitForCiResult, type DevWebPreview, type HostId,
} from './types.js';

export interface HubNode { id: HostId; label: string; backend: DevBackend }

export interface ListQuery {
  limit?: number; cursor?: string; q?: string;
  /** One or more (comma) of claude-code|codex|antigravity|studio; aliases claude, agy, gemini. */
  source?: string;
  /** One or more host ids (comma). */
  host?: string;
  repo?: string;
  /** Filter sessions belonging to one Dev Studio project id. */
  project?: string;
  /** v1 apps: no paging */
  all?: boolean;
  /** Also AX's own internal CLI runs (escape hatch). */
  internal?: boolean;
  /** Also headless/automated CLI runs (`?headless=1` escape hatch). */
  headless?: boolean;
  /** `?all=1`: also mirrored desktop sessions the list hides (archived in the Claude app, or unused for 3 days). */
  hidden?: boolean;
}

const SOURCE_ALIASES: Record<string, DevSessionSource> = {
  'claude-code': 'claude-code', claude: 'claude-code', claudecode: 'claude-code',
  codex: 'codex', openai: 'codex',
  antigravity: 'antigravity', agy: 'antigravity', gemini: 'antigravity',
  studio: 'studio',
};

/** `source=` → set of sources (unknown words are ignored; nothing known = no source filter). */
export function parseSources(raw: string | undefined): Set<DevSessionSource> | null {
  if (!raw) return null;
  const out = new Set<DevSessionSource>();
  for (const w of raw.split(',')) {
    const s = SOURCE_ALIASES[w.trim().toLowerCase()];
    if (s) out.add(s);
  }
  return out.size ? out : null;
}

const DEGRADED_LATENCY_MS = 1500;
/** Consecutive transient/timeout failures required before an online node flips to `offline`. */
export const OFFLINE_FAILURE_THRESHOLD = 3;
/** Max elapsed window (ms) from the first transient/timeout failure before flipping to `offline` (< 60s detection). */
export const OFFLINE_GRACE_MS = 45_000;

interface HostState {
  online: boolean;
  lastSeenAt?: string;
  checkedAt: number;
  /** Wall-clock timestamp (Date.now()) of the last successful probe/list/RPC so in-flight failures don't backdate grace. */
  lastSuccessAt?: number;
  /** Timestamp of the last active `/dev/v1/health` probe so un-upgraded nodes aren't re-probed on every view read. */
  healthCheckedAt?: number;
  /** Timestamp of the last successful `backend.list()` so health probes don't satisfy the list cache TTL. */
  listedAt?: number;
  latencyMs?: number;
  uptimeSec?: number;
  codexEnabled?: boolean;
  codexModel?: string;
  lastError?: string;
  /** Consecutive independent failures since the last successful probe/list/RPC (0 when healthy). */
  consecutiveFailures?: number;
  /** Wall-clock timestamp (Date.now()) of the first failure in the current failure streak. */
  firstFailureAt?: number;
  /** Wall-clock timestamp (Date.now()) of the most recently counted failure in the current failure streak. */
  lastFailureAt?: number;
  sessions: DevSessionSummary[];
  repos: DevRepoInfo[];
}

export function deriveHostHealth(st: Pick<HostState, 'online' | 'latencyMs' | 'lastError' | 'consecutiveFailures'>): DevHostHealth {
  if (!st.online) return 'offline';
  if ((st.latencyMs !== undefined && st.latencyMs >= DEGRADED_LATENCY_MS) || st.lastError || (st.consecutiveFailures ?? 0) > 0) return 'degraded';
  return 'healthy';
}

export const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
/** Owner approval card buttons of a ship pipeline: `dsc:<host>:<token>:merge|hold`. */
export const COLLAB_CARD_RE = /^dsc:([a-z0-9][a-z0-9-]{0,30}):([0-9a-f]{24}):(merge|hold)$/;

/** Builds a generic approval card event for a ship pipeline waiting on PR merge confirmation. */
export function collabApprovalEvent(host: HostId, p: PendingApproval, globalSessionId: string, hostLabel?: string): ApprovalCardEvent {
  return {
    cardId: `dsc:${host}:${p.token}`,
    host,
    sessionId: globalSessionId,
    title: String(p.title ?? ''),
    summary: String(p.summary ?? ''),
    repoName: p.repoName,
    ...(p.branch ? { branch: p.branch } : {}),
    ...(p.prUrl ? { prUrl: p.prUrl } : {}),
    ...(p.prNumber !== undefined ? { prNumber: p.prNumber } : {}),
    ...(hostLabel ? { hostLabel } : {}),
    options: ['merge', 'hold'] as const,
  };
}
const DEFAULT_LOCAL_LABEL = () => os.hostname() || 'local';
const NODE_LIST_TTL_MS = 5_000;
const DEGRADED_RETRY_MS = 5_000;
const OFFLINE_RETRY_MS = 15_000;
const CODEX_PROBE_RETRY_MS = 60_000;
const USAGE_CACHE_TTL_MS = 15_000;

export class DevHub {
  private readonly nodes = new Map<HostId, HubNode>();
  private readonly state = new Map<HostId, HostState>();
  private readonly titles = new Map<string, string>();
  private readonly inflight = new Map<HostId, Promise<HostState>>();
  private pingingHosts?: Promise<DevHost[]>;
  readonly watchers = new Set<Promise<void>>();
  /** Posts the owner approval card (generic callback). */
  private cardPoster?: ApprovalCardPoster;
  /** Approval tokens whose card this hub posted (a node that missed `collabCardPosted` is not carded twice). */
  private readonly carded = new Set<string>();
  private sweeping?: Promise<number>;
  private readonly attentionStore: AttentionStore;
  readonly projectStore?: DevProjectStore;
  private readonly syncedProjectRev = new Map<HostId, number>();
  private readonly projectSyncInflight = new Map<HostId, Promise<boolean>>();
  private readonly projectSyncUnsupported = new Set<HostId>();
  private readonly projectSyncEpoch = new Map<HostId, number>();
  private readonly projectSyncBackoff = new Map<HostId, { untilMs: number; delayMs: number; rev: number; lastErrKey: string }>();
  /** Last observed Codex model per host (retained across transient offline windows for project model validation). */
  private readonly lastCodexModel = new Map<HostId, string>();
  private botWorksSource?: () => BotWork[];
  private botWorkResolver?: (req: {
    sessionId?: string;
    workId?: string;
    reason: string;
    status?: 'done' | 'stopped';
    detail?: string;
    includeWaiting?: boolean;
  }) => Promise<{ resolved: boolean; sessionId?: string; count: number }>;
  private botTriggersSource?: () => BotTriggerProposal[];
  private archivedSessionsSource?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Newest live rate-limit reading per vendor:account across all hosts (replayed on SSE connect). */
  private readonly latestRateLimitMap = new Map<string, DevRateLimitReading>();
  /** Last persisted `at` timestamp per vendor:account so remote rate-limit readings aren't written to Postgres twice. */
  private readonly reportedRateLimitAt = new Map<string, string>();
  /** Short-TTL multi-host usage cache so switching periods or overlapping chip/screen refreshes stay instant. */
  private usageCache?: { at: number; sinceMs: number; untilMs: number; batch: DevUsageBatch };
  private usageInflight?: { sinceMs: number; untilMs: number; gen: number; promise: Promise<DevUsageBatch> };
  private usageCacheGen = 0;
  private readonly lastStudioStatus = new Map<string, string>();
  /** Last logged `projects.json` read failure key in `list()`, to avoid repeating the same error on every refresh. */
  private lastProjectReadErrKey?: string;
  /** Snapshot-keyed canonical `mainSessionId` set derived from `projectStore.cachedProjects()` for SSE summary reconciliation. */
  private hubMainIdsCache?: { projects: readonly DevStudioProject[]; ids: ReadonlySet<string> };
  /** Revision-keyed canonical `mainSessionId` set for `detail()` so unchanged `projects.json` avoids cloning/rebuilding. */
  private hubRevMainIdsCache?: { rev: number; ids: ReadonlySet<string> };
  /** Per-canonical-session mutex serializing `setProject`, `projectSetMain`, and `delete` so backend and projectStore stay consistent. */
  private readonly sessionProjectLocks = new Map<string, Promise<unknown>>();
  /** Bounded LRU set of global session IDs exposed as visible (via list/detail/stream) so SSE (re)connects still forward visible->headless transitions. */
  private readonly exposedVisible = new Set<string>();
  /** Per-subscription visible sets for default (non-headless) summary streams, updated when list/detail exposes a session. */
  private readonly summarySeenSets = new Set<Set<string>>();
  /** Active hub summary stream forwarders so hub-level `projectMain` changes push live SSE updates immediately. */
  private readonly summaryForwarders = new Set<(host: HostId, s: DevSessionSummary) => void>();
  /** Summary listeners notified when a session's `browser-live` indicator changes. */
  private readonly liveSummaryListeners = new Set<(s: DevSessionSummary) => void>();
  /** Shared optional `browser-live` hub. */
  private browserLive?: BrowserLiveHub;
  private offBrowserLive?: () => void;
  private liveSessionId?: string;
  private liveStateSig?: string;
  private _ciWakeWatcher?: CiWakeWatcher;

  constructor(private readonly o: {
    local: DevBackend;
    localLabel?: string;
    nodes?: HubNode[];
    now?: () => Date;
    /** message run:true → poll interval while waiting for the target's answer. */
    replyPollMs?: number;
    replyTimeoutMs?: number;
    /** Audit for actions on other hosts (the local service audits its own). */
    audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
    /** Persistent snooze/dismiss store for the Needs-You attention queue. */
    attentionStore?: AttentionStore;
    /** Optional supplier of BotWork records to include in the Needs-You queue. */
    botWorks?: () => BotWork[];
    /** Optional resolver that transitions matching `needs_owner` BotWork rows when cleared by the hub. */
    resolveBotWork?: (req: {
      sessionId?: string;
      workId?: string;
      reason: string;
      status?: 'done' | 'stopped';
      detail?: string;
      includeWaiting?: boolean;
    }) => Promise<{ resolved: boolean; sessionId?: string; count: number }>;
    /** Optional supplier of archived global session IDs (`views/devorg`) to exclude from attention. */
    archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
    /** Explicit hub-level `codex.enabled` override from config.json (`undefined` = auto-detect from local + online devnodes). */
    codexConfigured?: boolean;
    /** Optional hook invoked once per newer remote Codex rate-limit reading (persists `codex-cli` snapshots from devnodes without mixing remote Claude/Google accounts into server routing). */
    onRateLimit?: (reading: DevRateLimitReading) => void;
    /** Optional `browser-live` hub. */
    browserLive?: BrowserLiveHub;
    /** Shared hub Dev Studio project registry (`<axHome>/dev-studio/projects.json`). */
    projectStore?: DevProjectStore;
    /** Optional reversible archive deps for on-demand `cleanupChildren` (views/devorg organize.json). */
    autoArchive?: {
      store: { update(body: Record<string, unknown>): Promise<unknown> };
      getSettings: () => AutoArchiveSettings;
      /** Shared persistent archive-timestamp state (so cleanup_children/manual archive times survive restarts). */
      prState?: AutoArchiveState;
      audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
      log?: (line: string) => void;
      now?: () => Date;
    };
    /** Max time (ms) remote `send`/`instructions`/`fork` waits for pending project sync before continuing (default 1500). */
    projectSyncWaitMs?: number;
    /** Consecutive transient/timeout failures required before flipping an online remote host to offline (default 3). */
    offlineFailureThreshold?: number;
    /** Max grace window (ms) before continued transient/timeout failures flip an online remote host to offline (default 45000). */
    offlineGraceMs?: number;
    /** Optional persistent PR CI completion watcher (`ci-waits.json`). */
    ciWakeWatcher?: CiWakeWatcher;
  }) {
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

  get ciWakeWatcher(): CiWakeWatcher | undefined {
    return this._ciWakeWatcher;
  }

  setCiWakeWatcher(watcher: CiWakeWatcher | undefined): void {
    this._ciWakeWatcher = watcher;
  }

  notifyCiWaitsChanged(globalSessionId: string): void {
    void this.emitLiveSummary(globalSessionId);
  }

  /** Attaches (or detaches) an optional `browser-live` hub so dev sessions can open and reflect live browser screens. */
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
    if (cur && cur.sessionId === out.id) {
      out = { ...out, live: cur.live };
    } else if ('live' in out && out.live !== undefined) {
      const copy = { ...out };
      delete copy.live;
      out = copy;
    }
    const waits = this._ciWakeWatcher?.waitsForSession(out.id);
    if (waits && waits.length > 0) {
      out = { ...out, ciWaits: waits };
    } else if ('ciWaits' in out && out.ciWaits !== undefined) {
      const copy = { ...out };
      delete copy.ciWaits;
      out = copy;
    }
    return out;
  }

  private async emitLiveSummary(globalId: string): Promise<void> {
    let r: { backend: DevBackend; host: HostId; id: string };
    try {
      r = this.route(globalId);
    } catch {
      return;
    }
    if (this.liveSummaryListeners.size === 0 && !this.state.get(r.host)) return;
    let summary: DevSessionSummary | undefined;
    try {
      // Always fetch the latest summary rather than broadcasting stale `this.state` snapshots (which only refresh on list()).
      const d = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true }));
      if (d) {
        const { turns: _t, firstIndex: _f, hasMore: _h, gitStatus: _gs, gitDiffStat: _gds, gitDiff: _gd, subagents: _sa, streamSeq: _ss, attach: _a, plugins: _p, ...rest } = d;
        summary = this.globalSummary(r.host, rest);
      }
    } catch {
      return;
    }
    if (!summary) return;
    const latestSt = this.state.get(r.host);
    if (latestSt) {
      const idx = latestSt.sessions.findIndex((x) => x.id === globalId);
      if (idx >= 0) latestSt.sessions[idx] = summary;
    }
    for (const fn of this.liveSummaryListeners) {
      try { fn(summary); } catch { /* listener never breaks hub */ }
    }
  }

  /**
   * Opens a URL in the server-Mac `browser-live` hub on behalf of a dev session (local or devnode).
   * Never blocks waiting for the owner; replaces any unbound pending offer (clearing the earlier session's `live`),
   * and returns a clear Korean error when browser-live is off, stopped, or busy with an active screen/errand.
   */
  async showBrowser(req: {
    host?: HostId;
    sessionId: string;
    url: string;
    reason: DevBrowserShowReason;
    note?: string;
  }): Promise<DevBrowserShowResult> {
    const rawSessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
    if (!rawSessionId || rawSessionId.length > 200) {
      return { ok: false, code: 'invalid', message: '유효한 세션 ID가 필요해요.' };
    }
    if (req.host && rawSessionId.includes('/')) {
      return { ok: false, code: 'invalid', message: '유효한 세션 ID가 필요해요.' };
    }
    const rawUrl = typeof req.url === 'string' ? req.url.trim() : '';
    if (!rawUrl || rawUrl.length > 2000 || /[\x00-\x1f\x7f]/.test(rawUrl)) {
      return { ok: false, code: 'invalid', message: '유효한 http(s) URL이 필요해요.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, code: 'invalid', message: '유효한 http(s) URL이 필요해요.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, code: 'invalid', message: '유효한 http(s) URL이 필요해요.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, code: 'invalid', message: 'URL에 사용자 이름이나 비밀번호를 넣지 마세요.' };
    }
    if (!(DEV_BROWSER_SHOW_REASONS as readonly string[]).includes(req.reason)) {
      return { ok: false, code: 'invalid', message: 'reason은 login, captcha, payment, check, other 중 하나여야 해요.' };
    }
    if (!this.browserLive) {
      return { ok: false, code: 'disabled', message: '앱의 브라우저 화면(browser-live) 기능이 꺼져 있어요. aside CLI로 직접 진행해 주세요.' };
    }
    const unavail = await this.browserLive.unavailableReason();
    if (unavail === 'stopped') {
      return { ok: false, code: 'stopped', message: '비상 정지 상태라 앱의 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.' };
    }
    if (unavail === 'busy') {
      return { ok: false, code: 'busy', message: '브라우저가 다른 작업(웹 심부름)을 하는 중이라 지금은 열 수 없어요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.' };
    }
    if (this.browserLive.isBusyFor()) {
      return { ok: false, code: 'busy', message: '앱의 브라우저 화면이 이미 다른 작업에서 사용 중이에요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.' };
    }
    // Never silently replace a non-dev pending offer (e.g. a 라떼 chat reply that already showed an open-browser button).
    const liveState = this.browserLive.state();
    if (!liveState.live && liveState.pending && !this.browserLive.devSessionLive()) {
      return { ok: false, code: 'busy', message: '앱의 브라우저 화면이 이미 다른 작업에서 사용 중이에요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.' };
    }
    const globalSessionId = req.host ? this.toGlobal(req.host, rawSessionId) : this.canonicalSessionId(rawSessionId);
    const offered = this.browserLive.offer(parsed.toString(), req.reason, { devSessionId: globalSessionId });
    if (!offered) {
      return { ok: false, code: 'busy', message: '앱의 브라우저 화면이 이미 다른 작업에서 사용 중이에요. aside CLI로 직접 진행하거나 잠시 뒤 다시 시도해 주세요.' };
    }
    const current = this.browserLive.devSessionLive();
    const live = current?.sessionId === globalSessionId
      ? current.live
      : { view: 'browser-live' as const, url: parsed.toString(), reason: req.reason, at: this.now().toISOString() };
    const note = typeof req.note === 'string' ? req.note.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    void this.o.audit?.('devstudio.browser_show', globalSessionId, {
      host: req.host ?? this.o.local.hostId,
      reason: req.reason,
      site: parsed.hostname || parsed.origin,
      ...(note ? { note } : {}),
    }).catch(() => undefined);
    const targetLabel = parsed.hostname || parsed.toString();
    return {
      ok: true,
      live,
      message: `앱의 브라우저 화면에 ${targetLabel} 페이지를 준비했어요(사유: ${req.reason}). 오너가 앱에서 '브라우저 화면 열기'로 직접 처리하고 완료('다 했어요')를 누르면 이 세션으로 계속 진행 메시지가 도착해요. 기다리지 말고 다른 작업을 이어가거나 턴을 마치세요.`,
    };
  }

  /** Attaches a BotWork provider after hub construction (called once BotDevWork is wired in main.ts). */
  setBotWorks(fn: (() => BotWork[]) | undefined): void {
    this.botWorksSource = fn;
  }

  /** Attaches a BotWork `needs_owner` resolver after hub construction (called once BotDevWork is wired in main.ts). */
  setBotWorkResolver(
    fn: ((req: {
      sessionId?: string;
      workId?: string;
      reason: string;
      status?: 'done' | 'stopped';
      detail?: string;
      includeWaiting?: boolean;
    }) => Promise<{ resolved: boolean; sessionId?: string; count: number }>) | undefined,
  ): void {
    this.botWorkResolver = fn;
  }

  /** Attaches an archived-sessions supplier (`views/devorg`) after hub construction. */
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    this.archivedSessionsSource = fn;
    this.syncLocalArchivedSessions(fn);
  }

  private syncLocalArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    const local = this.o.local as DevBackend & { setArchivedSessions?: (f: typeof fn) => void };
    if (typeof local.setArchivedSessions === 'function') local.setArchivedSessions(fn);
  }

  /** Returns global session IDs currently archived in `views/devorg` (canonicalized for local host). */
  async archivedSessionIds(): Promise<ReadonlySet<string>> {
    if (!this.archivedSessionsSource) return new Set();
    try {
      const raw = await this.archivedSessionsSource();
      const out = new Set<string>();
      for (const id of raw) if (id) out.add(this.canonicalSessionId(id));
      return out;
    } catch {
      return new Set();
    }
  }

  /** Attaches a BotAutomations trigger-proposal provider after hub construction. */
  setBotTriggers(fn: (() => BotTriggerProposal[]) | undefined): void {
    this.botTriggersSource = fn;
  }

  get local(): DevBackend {
    return this.o.local;
  }

  /** Local host plus every configured devnode backend (for cross-host operations such as SSH key distribution). */
  hostBackends(): { id: HostId; label: string; backend: DevBackend }[] {
    return [
      { id: this.o.local.hostId, label: this.o.localLabel ?? DEFAULT_LOCAL_LABEL(), backend: this.o.local },
      ...[...this.nodes.values()].map((n) => ({ id: n.id, label: n.label, backend: n.backend })),
    ];
  }

  /**
   * True when OpenAI Codex CLI is enabled on `host` (or on any online host when `host` is omitted).
   * Hub-level `codex.enabled: false` turns Codex off everywhere; hub-level `true` forces local ON and acts
   * as fallback for unprobed remote nodes, while an online remote node's explicit `codexEnabled: false` takes precedence for that host.
   */
  isCodexEnabled(host?: HostId): boolean {
    if (this.o.codexConfigured === false) return false;
    if (host !== undefined) {
      if (host === this.o.local.hostId) return this.o.codexConfigured === true || this.o.local.codexEnabled === true;
      const st = this.state.get(host);
      if (st?.online === false) return false;
      const n = this.nodes.get(host);
      const known = st?.codexEnabled ?? n?.backend.codexEnabled;
      if (known !== undefined) return known;
      return this.o.codexConfigured === true;
    }
    if (this.o.codexConfigured === true) return true;
    if (this.o.local.codexEnabled === true) return true;
    for (const n of this.nodes.values()) {
      const st = this.state.get(n.id);
      if (st?.online === false) continue;
      if ((st?.codexEnabled ?? n.backend.codexEnabled) === true) return true;
    }
    return false;
  }

  /**
   * Tri-state Codex availability for `host`:
   * - `true`: confirmed enabled
   * - `false`: confirmed disabled (hub override or probed online node reported disabled)
   * - `undefined`: remote node is still unprobed or transiently offline (caller must not destructively drop saved Codex teams)
   */
  codexAvailability(host?: HostId): boolean | undefined {
    if (this.o.codexConfigured === false) return false;
    if (host !== undefined) {
      if (host === this.o.local.hostId) return this.o.codexConfigured === true || this.o.local.codexEnabled === true;
      const st = this.state.get(host);
      if (st?.online === false) return undefined;
      const known = st?.codexEnabled ?? this.nodes.get(host)?.backend.codexEnabled;
      if (known !== undefined) return known;
      return this.o.codexConfigured === true ? true : undefined;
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

  /** Default Codex model configured on any Codex-enabled host (local first, then online devnodes). */
  codexConfiguredModel(): string | null {
    if (!this.isCodexEnabled()) return null;
    if (this.o.local.codexEnabled && this.o.local.codexModel) return this.o.local.codexModel;
    for (const n of this.nodes.values()) {
      const st = this.state.get(n.id);
      if (st?.online === false) continue;
      if ((st?.codexEnabled ?? n.backend.codexEnabled) !== true) continue;
      const model = st?.codexModel ?? (st?.codexEnabled !== undefined ? null : n.backend.codexModel);
      if (model) return model;
    }
    return null;
  }

  /** All Codex models known across the hub and every registered node (including cached models of transiently offline nodes). */
  private knownCodexModels(): string[] {
    if (this.o.codexConfigured === false) return [];
    const models = new Set<string>();
    const add = (m: string | null | undefined) => {
      const t = typeof m === 'string' ? m.trim() : '';
      if (t) models.add(t);
    };
    add(this.o.local.codexModel);
    for (const n of this.nodes.values()) {
      add(this.state.get(n.id)?.codexModel);
      add(n.backend.codexModel);
      add(this.lastCodexModel.get(n.id));
    }
    return [...models];
  }

  /** Summary of Codex availability across the hub and online devnodes (used by `views/providers` and `views/devstudio`). */
  codexStatus(): { enabled: boolean; hosts: string[]; model: string | null } {
    if (this.o.codexConfigured === false) return { enabled: false, hosts: [], model: null };
    const hosts: string[] = [];
    if (this.o.local.codexEnabled === true) hosts.push(this.o.local.hostId);
    for (const n of this.nodes.values()) {
      const st = this.state.get(n.id);
      if (st?.online === false) continue;
      if ((st?.codexEnabled ?? n.backend.codexEnabled) === true) hosts.push(n.id);
    }
    return {
      enabled: this.isCodexEnabled(),
      hosts,
      model: this.codexConfiguredModel(),
    };
  }

  /**
   * Probes remote nodes when Codex capability is unknown (cold start) or an offline node's retry window has elapsed,
   * while throttling repeated probes against un-upgraded online nodes that do not report `codexEnabled`.
   * Pass `maxWaitMs` on interactive view paths so an offline node's health timeout cannot stall the UI response.
   */
  async ensureCodexStatus(opts?: { maxWaitMs?: number }): Promise<{ enabled: boolean; hosts: string[]; model: string | null }> {
    if (this.o.codexConfigured !== false && this.nodes.size > 0) {
      const nowMs = Date.now();
      const needsProbe = [...this.nodes.values()].some((n) => {
        const st = this.state.get(n.id);
        if (!st) return n.backend.codexEnabled === undefined;
        if (!st.online) return nowMs - st.checkedAt >= OFFLINE_RETRY_MS;
        if (st.codexEnabled !== undefined || n.backend.codexEnabled !== undefined) return false;
        return st.healthCheckedAt === undefined || nowMs - st.healthCheckedAt >= CODEX_PROBE_RETRY_MS;
      });
      if (needsProbe) {
        const probe = this.pingHosts().catch(() => undefined);
        if (opts?.maxWaitMs !== undefined && opts.maxWaitMs >= 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            probe,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, opts.maxWaitMs);
              timer.unref?.();
            }),
          ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
        } else {
          await probe;
        }
      }
    }
    return this.codexStatus();
  }

  /** Stops local background quota/scanner timers owned by the hub's local backend (called on daemon shutdown). */
  stopPollers(): void {
    this.o.local.stopAgyQuotaPoller?.();
    this.offBrowserLive?.();
    this.offBrowserLive = undefined;
  }

  /** Gracefully stops pollers and closes local/remote backends (flushes journal & usage ledger, closes agent pools & brokers). */
  async close(): Promise<void> {
    this.stopPollers();
    await Promise.all([
      this.o.local.close?.().catch(() => undefined),
      ...[...this.nodes.values()].map((n) => n.backend.close?.().catch(() => undefined)),
    ]);
  }

  private emitPersistedRateLimit(host: HostId, r: DevRateLimitReading): void {
    if (!this.o.onRateLimit) return;
    // Persist only remote Codex readings from hub: local service already persists its own readings via its
    // `onRateLimit` callback (avoiding duplicate rows), and remote Claude/Google/agy readings may belong to
    // different logins than the server Mac's routing seats (`usage_snapshots`).
    if (host === this.o.local.hostId || r.vendor !== 'codex') return;
    if (this.o.codexConfigured === false) return;
    const key = `${r.vendor}:${r.account ?? ''}`;
    const prevAt = this.reportedRateLimitAt.get(key);
    if (prevAt && !DevHub.isNewerReading(r, { ...r, at: prevAt })) return;
    this.reportedRateLimitAt.set(key, r.at);
    try { this.o.onRateLimit(r); } catch { /* telemetry never breaks hub */ }
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private recordExposedVisible(id: string): void {
    this.exposedVisible.delete(id);
    this.exposedVisible.add(id);
    if (this.exposedVisible.size > 2000) {
      const oldest = this.exposedVisible.values().next().value;
      if (oldest !== undefined) this.exposedVisible.delete(oldest);
    }
    for (const seen of this.summarySeenSets) {
      seen.delete(id);
      seen.add(id);
      if (seen.size > 2000) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    }
  }

  // ---- ids ----

  toGlobal(host: HostId, id: string): string {
    if (!id || host === this.o.local.hostId || id.startsWith(`${host}/`)) return id;
    return `${host}/${id}`;
  }

  /** Normalizes `<localHost>/<id>` to `<id>` while preserving `<remoteHost>/<id>` (or the raw string if unroutable). */
  private canonicalSessionId(globalId: string): string {
    try {
      const r = this.route(globalId);
      return this.toGlobal(r.host, r.id);
    } catch {
      return globalId;
    }
  }

  route(globalId: string): { backend: DevBackend; host: HostId; id: string } {
    const slash = globalId.indexOf('/');
    if (slash > 0) {
      const host = globalId.slice(0, slash);
      const node = this.nodes.get(host);
      if (node) return { backend: node.backend, host, id: globalId.slice(slash + 1) };
      if (host === this.o.local.hostId) return { backend: this.o.local, host, id: globalId.slice(slash + 1) };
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

  private remote(host: HostId): boolean {
    return host !== this.o.local.hostId;
  }

  /**
   * True when direct pay-per-token API vendors (DeepSeek/Kimi) can run on `host`.
   * Remote devnodes (`ax devnode serve`) disable direct API vendors via `apiDisabledReason` so hub-side budget caps
   * cannot be bypassed; only the local hub (`server`) runs them directly.
   */
  isApiEnabled(host?: HostId): boolean {
    return !host || !this.remote(host);
  }

  globalSummary(host: HostId, s: DevSessionSummary): DevSessionSummary {
    if (!this.remote(host)) return this.applyLive({ ...s, host });
    const orchestration = s.orchestration?.tasks?.length
      ? {
          ...s.orchestration,
          tasks: s.orchestration.tasks.map((t) => (t.workerSessionId ? { ...t, workerSessionId: this.toGlobal(host, t.workerSessionId) } : t)),
        }
      : s.orchestration;
    return this.applyLive({
      ...s,
      host,
      id: this.toGlobal(host, s.id),
      ...(s.parentId ? { parentId: this.toGlobal(host, s.parentId) } : {}),
      ...(orchestration ? { orchestration } : {}),
      ...(s.continuedIn ? { continuedIn: this.toGlobal(host, s.continuedIn) } : {}),
      ...(s.fanoutId ? { fanoutId: this.toGlobal(host, s.fanoutId) } : {}),
      ...(s.fanout ? { fanout: { ...s.fanout, groupId: this.toGlobal(host, s.fanout.groupId) } } : {}),
      ...(s.latestAsk ? { latestAsk: this.globalAsk(host, s.latestAsk) } : {}),
    });
  }

  /** Owner ask session links live on the asking session's host (and the coordinator on the same host). */
  private globalAsk(host: HostId, ask: DevOwnerAsk): DevOwnerAsk {
    if (!this.remote(host)) return { ...ask };
    return {
      ...ask,
      ...(ask.sessionId ? { sessionId: this.toGlobal(host, ask.sessionId) } : {}),
      ...(ask.parentSessionId ? { parentSessionId: this.toGlobal(host, ask.parentSessionId) } : {}),
    };
  }

  private globalFanoutGroup(host: HostId, g: DevFanoutGroup): DevFanoutGroup {
    if (!this.remote(host)) return { ...g, host };
    return {
      ...g,
      host,
      id: this.toGlobal(host, g.id),
      ...(g.winnerSessionId ? { winnerSessionId: this.toGlobal(host, g.winnerSessionId) } : {}),
      variants: g.variants.map((v) => ({
        ...v,
        ...(v.sessionId ? { sessionId: this.toGlobal(host, v.sessionId) } : {}),
      })),
    };
  }

  globalTurn(host: HostId, t: DevTurn): DevTurn {
    if (!this.remote(host)) return t;
    const out: DevTurn = { ...t };
    if (t.images?.length) out.images = t.images.map((i) => ({ ...i, id: `${host}/${i.id}`, url: `dev/attach/${host}/${i.id}` }));
    if (t.attachments?.length) out.attachments = t.attachments.map((a) => ({ ...a, id: `${host}/${a.id}`, url: `dev/attach/${host}/${a.id}` }));
    if (t.from && t.from.sessionId && t.from.host === host) out.from = { ...t.from, sessionId: this.toGlobal(host, t.from.sessionId) };
    if (t.proposals?.length) out.proposals = t.proposals.map((p) => this.globalProposal(host, p));
    if (t.ownerAsks?.length) out.ownerAsks = t.ownerAsks.map((a) => this.globalAsk(host, a));
    return out;
  }

  /** A proposal's child lives on the parent's host. */
  private globalProposal(host: HostId, p: DevSubsessionProposal): DevSubsessionProposal {
    return p.childId ? { ...p, childId: this.toGlobal(host, p.childId) } : p;
  }

  globalDetail(host: HostId, d: DevSessionDetail): DevSessionDetail {
    return this.applyLive({ ...d, ...this.globalSummary(host, d), turns: d.turns.map((t) => this.globalTurn(host, t)) });
  }

  globalEvent(host: HostId, e: SeqEvent): SeqEvent {
    if (!this.remote(host)) return e;
    const ev = e.event;
    const data = { ...ev.data, sessionId: this.toGlobal(host, ev.data.sessionId) } as DevStreamEvent['data'];
    if (ev.type === 'turn') (data as { turn: DevTurn }).turn = this.globalTurn(host, (ev.data as { turn: DevTurn }).turn);
    if (ev.type === 'proposal') (data as { proposal: DevSubsessionProposal }).proposal = this.globalProposal(host, ev.data.proposal);
    if (ev.type === 'owner_ask') (data as { ask: DevOwnerAsk }).ask = this.globalAsk(host, ev.data.ask);
    return { seq: e.seq, event: { type: ev.type, data } as DevStreamEvent };
  }

  // ---- hosts / list ----

  private get offlineFailureThreshold(): number {
    return Math.max(1, Math.floor(this.o.offlineFailureThreshold ?? OFFLINE_FAILURE_THRESHOLD));
  }

  private get offlineGraceMs(): number {
    return Math.max(0, Math.floor(this.o.offlineGraceMs ?? OFFLINE_GRACE_MS));
  }

  private async refresh(host: HostId, backend: DevBackend): Promise<HostState> {
    const prev = this.state.get(host);
    const remote = this.remote(host);
    if (remote && prev) {
      const nowMs = Date.now();
      if (prev.online) {
        if ((prev.consecutiveFailures ?? 0) > 0) {
          if (nowMs - prev.checkedAt < DEGRADED_RETRY_MS) return prev;
        } else if (prev.checkedAt > 0 && prev.listedAt && nowMs - Math.min(prev.checkedAt, prev.listedAt) < NODE_LIST_TTL_MS) {
          return prev;
        }
      } else if (nowMs - prev.checkedAt < OFFLINE_RETRY_MS) {
        return prev;
      }
    }
    const running = this.inflight.get(host);
    if (running) return running;
    const p = (async () => {
      const startedAt = Date.now();
      const t0 = performance.now();
      try {
        const r = await backend.list();
        const latencyMs = remote ? Math.max(0, Math.round(performance.now() - t0)) : 0;
        const nowMs = Date.now();
        const latest = this.state.get(host) ?? prev;
        const visibleSessions = r.sessions.map((s) => this.globalSummary(host, s)).filter((s) => !isHeadlessSummary(s));
        for (const s of visibleSessions) this.recordExposedVisible(s.id);
        const st: HostState = {
          online: true,
          lastSeenAt: this.now().toISOString(),
          checkedAt: nowMs,
          lastSuccessAt: nowMs,
          listedAt: nowMs,
          latencyMs,
          consecutiveFailures: 0,
          ...(latest?.healthCheckedAt !== undefined ? { healthCheckedAt: latest.healthCheckedAt } : {}),
          ...(latest?.uptimeSec !== undefined ? { uptimeSec: latest.uptimeSec } : {}),
          ...(backend.codexEnabled !== undefined ? { codexEnabled: backend.codexEnabled } : latest?.codexEnabled !== undefined ? { codexEnabled: latest.codexEnabled } : {}),
          ...(backend.codexModel ? { codexModel: backend.codexModel } : backend.codexEnabled !== undefined ? {} : latest?.codexModel ? { codexModel: latest.codexModel } : {}),
          // Intentionally stores only visible (non-headless) sessions so hosts().activeAgents matches the Dev tab list.
          sessions: visibleSessions,
          repos: r.repos.map((x) => ({ ...x, host })),
        };
        this.state.set(host, st);
        if (st.codexModel) this.lastCodexModel.set(host, st.codexModel);
        if (remote && this.projectStore && !this.projectSyncUnsupported.has(host)) {
          const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
          if (this.shouldSyncProjects(host, rev)) {
            void this.syncProjectsToHost(host).catch(() => undefined);
          }
        }
        return st;
      } catch (e) {
        if (!remote) throw e;
        const latencyMs = Math.max(0, Math.round(performance.now() - t0));
        const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
        const timedOut = err.timedOut === true;
        const tolerant = timedOut || err.transient === true || err.code === 'timeout';
        const errCode = timedOut ? 'timeout' : (err.code ?? 'unreachable');
        return this.recordRemoteFailure(host, {
          error: errCode,
          latencyMs,
          tolerant,
          startedAt,
        });
      }
    })().finally(() => this.inflight.delete(host));
    this.inflight.set(host, p);
    return p;
  }

  private shouldSyncProjects(host: HostId, rev: number): boolean {
    if (this.syncedProjectRev.get(host) === rev) return false;
    const backoff = this.projectSyncBackoff.get(host);
    if (backoff && backoff.rev === rev && Date.now() < backoff.untilMs) return false;
    return true;
  }

  private resetProjectSync(host: HostId): void {
    this.syncedProjectRev.delete(host);
    this.projectSyncUnsupported.delete(host);
    this.projectSyncBackoff.delete(host);
    this.projectSyncEpoch.set(host, (this.projectSyncEpoch.get(host) ?? 0) + 1);
  }

  /**
   * Records a remote node failure with hysteresis: transient/timeout failures on a previously-online node
   * keep last-known-good state marked `degraded` (`online: true`) until `offlineFailureThreshold` consecutive
   * independent failures or `offlineGraceMs` elapses. Concurrent requests that were already in flight before
   * the most recently counted failure (`startedAt < lastFailureAt`) share that stall and do not re-increment
   * `consecutiveFailures`. Hard unreachable errors (e.g. ECONNREFUSED) or cold-start failures flip offline immediately.
   */
  private recordRemoteFailure(
    host: HostId,
    opts: {
      error: string;
      latencyMs?: number;
      tolerant: boolean;
      nowMs?: number;
      startedAt?: number;
      healthCheckedAt?: number;
    },
  ): HostState {
    const latest = this.state.get(host);
    const nowMs = opts.nowMs ?? Date.now();
    const startedAt = opts.startedAt ?? nowMs;
    const overlapping = latest?.lastFailureAt !== undefined && startedAt < latest.lastFailureAt;
    const consecutiveFailures = (latest?.consecutiveFailures ?? 0) + (overlapping ? 0 : 1);
    const lastFailureAt = overlapping ? latest!.lastFailureAt! : nowMs;
    const effectiveStart = Math.max(startedAt, latest?.lastSuccessAt ?? 0);
    const firstFailureAt = latest?.firstFailureAt ?? Math.min(effectiveStart, nowMs);

    if (opts.tolerant && latest?.online === true) {
      const exceeded = consecutiveFailures >= this.offlineFailureThreshold
        || (nowMs - firstFailureAt >= this.offlineGraceMs);
      if (!exceeded) {
        const st: HostState = {
          ...latest,
          online: true,
          checkedAt: nowMs,
          ...(opts.healthCheckedAt !== undefined ? { healthCheckedAt: opts.healthCheckedAt } : {}),
          ...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}),
          lastError: opts.error,
          consecutiveFailures,
          firstFailureAt,
          lastFailureAt,
        };
        this.state.set(host, st);
        return st;
      }
    }

    const st: HostState = {
      online: false,
      checkedAt: nowMs,
      ...(opts.healthCheckedAt !== undefined ? { healthCheckedAt: opts.healthCheckedAt } : latest?.healthCheckedAt !== undefined ? { healthCheckedAt: latest.healthCheckedAt } : {}),
      ...(opts.latencyMs !== undefined ? { latencyMs: opts.latencyMs } : {}),
      lastError: opts.error,
      consecutiveFailures,
      firstFailureAt,
      lastFailureAt,
      ...(latest?.lastSeenAt ? { lastSeenAt: latest.lastSeenAt } : {}),
      sessions: (latest?.sessions ?? []).map((s) => ({ ...s, status: 'idle' as const })),
      repos: latest?.repos ?? [],
    };
    this.state.set(host, st);
    this.resetProjectSync(host);
    return st;
  }

  /** Clears degraded/offline failure streak after a successful guarded RPC started at/after the last counted failure. */
  private recordRemoteSuccess(host: HostId, startedAt?: number, latencyMs?: number): void {
    const st = this.state.get(host);
    if (!st) return;
    const nowMs = Date.now();
    if (startedAt !== undefined && st.lastFailureAt !== undefined && startedAt < st.lastFailureAt) {
      return;
    }
    if (!st.online || (st.consecutiveFailures ?? 0) > 0 || st.lastError || st.lastFailureAt !== undefined) {
      const next: HostState = {
        ...st,
        online: true,
        lastSeenAt: this.now().toISOString(),
        checkedAt: nowMs,
        lastSuccessAt: nowMs,
        consecutiveFailures: 0,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
      };
      delete next.firstFailureAt;
      delete next.lastFailureAt;
      delete next.lastError;
      this.state.set(host, next);
    } else {
      st.lastSeenAt = this.now().toISOString();
      st.lastSuccessAt = nowMs;
      if (latencyMs !== undefined) st.latencyMs = latencyMs;
    }
  }

  /** True when a degraded remote host has exceeded `offlineGraceMs` without a fresh recovery probe. */
  private isGraceExpired(st: HostState | undefined, nowMs = Date.now()): boolean {
    return Boolean(
      st?.online
      && (st.consecutiveFailures ?? 0) > 0
      && st.firstFailureAt !== undefined
      && nowMs - st.firstFailureAt >= this.offlineGraceMs,
    );
  }

  /** Fails fast while a node is known offline; records failures with hysteresis when a call reports `host_offline`. */
  private async guarded<T>(host: HostId, fn: () => Promise<T>): Promise<T> {
    if (this.remote(host)) {
      const st = this.state.get(host);
      if (st && !st.online && Date.now() - st.checkedAt < OFFLINE_RETRY_MS) throw appError(503, 'host_offline', '개발 맥이 꺼져 있거나 연결되지 않아요.');
    }
    const startedAt = Date.now();
    const t0 = performance.now();
    try {
      const res = await fn();
      if (this.remote(host)) this.recordRemoteSuccess(host, startedAt, Math.max(0, Math.round(performance.now() - t0)));
      return res;
    } catch (e) {
      if ((e as { code?: string }).code === 'host_offline' && this.remote(host)) {
        const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
        const timedOut = err.timedOut === true;
        const tolerant = timedOut || err.transient === true;
        this.recordRemoteFailure(host, {
          error: timedOut ? 'timeout' : (err.code ?? 'host_offline'),
          tolerant,
          startedAt,
        });
      }
      throw e;
    }
  }

  hosts(): DevHost[] {
    const nowMs = Date.now();
    const localState = this.state.get(this.o.local.hostId);
    const localActive = (localState?.sessions ?? []).filter((s) => s.status === 'running' || s.status === 'reviewing').length;
    const local: DevHost = {
      id: this.o.local.hostId,
      label: this.o.localLabel ?? DEFAULT_LOCAL_LABEL(),
      online: true,
      lastSeenAt: this.now().toISOString(),
      latencyMs: 0,
      activeAgents: localActive,
      uptimeSec: Math.floor(process.uptime()),
      health: 'healthy',
      codexEnabled: this.isCodexEnabled(this.o.local.hostId),
      ...(this.isCodexEnabled(this.o.local.hostId) && this.o.local.codexModel ? { codexModel: this.o.local.codexModel } : {}),
    };
    return [local, ...[...this.nodes.values()].map((n) => {
      const st = this.state.get(n.id);
      const graceExpired = this.isGraceExpired(st, nowMs);
      const online = Boolean(st?.online) && !graceExpired;
      const activeAgents = online ? (st?.sessions ?? []).filter((s) => s.status === 'running' || s.status === 'reviewing').length : 0;
      const health = deriveHostHealth({
        online,
        ...(st?.latencyMs !== undefined ? { latencyMs: st.latencyMs } : {}),
        ...(st?.lastError ? { lastError: st.lastError } : {}),
        ...(st?.consecutiveFailures ? { consecutiveFailures: st.consecutiveFailures } : {}),
      });
      const codexEnabled = online ? this.isCodexEnabled(n.id) : false;
      const codexModel = codexEnabled ? (st?.codexModel ?? (st?.codexEnabled !== undefined ? undefined : n.backend.codexModel) ?? undefined) : undefined;
      return {
        id: n.id, label: n.label, online, activeAgents, health,
        codexEnabled,
        ...(codexModel ? { codexModel } : {}),
        ...(st?.lastSeenAt ? { lastSeenAt: st.lastSeenAt } : {}),
        ...(st?.latencyMs !== undefined ? { latencyMs: st.latencyMs } : {}),
        ...(online && st?.uptimeSec !== undefined ? { uptimeSec: st.uptimeSec } : {}),
        ...(st?.lastError ? { lastError: st.lastError } : {}),
        ...(st?.consecutiveFailures ? { consecutiveFailures: st.consecutiveFailures } : {}),
      };
    })];
  }

  /** Actively probes all hosts (local + remote devnodes) for live latency, uptime, and reachability (dedupes concurrent probes). */
  async pingHosts(): Promise<DevHost[]> {
    if (this.pingingHosts) return this.pingingHosts;
    const probe = async (host: HostId, backend: DevBackend) => {
      if (backend.healthDetail) {
        const startedAt = Date.now();
        const res: DevHealthDetail = await backend.healthDetail().catch((e) => {
          const err = e as { code?: string; timedOut?: boolean; transient?: boolean };
          const timedOut = err.timedOut === true;
          return {
            ok: false,
            latencyMs: 0,
            error: timedOut ? 'timeout' : (err.code ?? 'unreachable'),
            ...(timedOut ? { timedOut: true } : {}),
            ...(err.transient === true ? { transient: true } : {}),
          };
        });
        // Re-read state after the async probe so concurrent refresh() results are never clobbered.
        const latest = this.state.get(host);
        const nowMs = Date.now();
        if (res.ok) {
          const next: HostState = {
            online: true,
            checkedAt: nowMs,
            lastSuccessAt: nowMs,
            healthCheckedAt: nowMs,
            consecutiveFailures: 0,
            // Preserve list cache TTL only when host stayed online; offline→online must force a fresh list().
            ...(latest?.online && latest.listedAt ? { listedAt: latest.listedAt } : {}),
            latencyMs: res.latencyMs,
            lastSeenAt: this.now().toISOString(),
            ...(res.uptimeSec !== undefined ? { uptimeSec: res.uptimeSec } : latest?.uptimeSec !== undefined ? { uptimeSec: latest.uptimeSec } : {}),
            ...(res.codexEnabled !== undefined ? { codexEnabled: res.codexEnabled } : latest?.codexEnabled !== undefined ? { codexEnabled: latest.codexEnabled } : {}),
            ...(res.codexModel ? { codexModel: res.codexModel } : res.codexEnabled !== undefined ? {} : latest?.codexModel ? { codexModel: latest.codexModel } : {}),
            sessions: latest?.sessions ?? [],
            repos: latest?.repos ?? [],
          };
          this.state.set(host, next);
          if (next.codexModel) this.lastCodexModel.set(host, next.codexModel);
          if (this.remote(host)) {
            const restarted = res.uptimeSec !== undefined && latest?.uptimeSec !== undefined && res.uptimeSec < latest.uptimeSec;
            if (restarted) this.resetProjectSync(host);
          }
        } else if (this.remote(host)) {
          const tolerant = res.timedOut === true || res.transient === true || res.error === 'timeout';
          this.recordRemoteFailure(host, {
            error: res.error ?? (res.timedOut ? 'timeout' : 'unreachable'),
            latencyMs: res.latencyMs,
            tolerant,
            nowMs,
            startedAt,
            healthCheckedAt: nowMs,
          });
        } else {
          this.state.set(host, {
            online: false,
            checkedAt: nowMs,
            healthCheckedAt: nowMs,
            latencyMs: res.latencyMs,
            ...(latest?.lastSeenAt ? { lastSeenAt: latest.lastSeenAt } : {}),
            ...(res.error ? { lastError: res.error } : {}),
            sessions: (latest?.sessions ?? []).map((s) => ({ ...s, status: 'idle' as const })),
            repos: latest?.repos ?? [],
          });
        }
      } else {
        await this.refresh(host, backend).catch(() => undefined);
        const st = this.state.get(host);
        if (st) st.healthCheckedAt = Date.now();
      }
    };
    const run = Promise.all([
      probe(this.o.local.hostId, this.o.local),
      ...[...this.nodes.values()].map((n) => probe(n.id, n.backend)),
    ]).then(() => this.hosts()).finally(() => { this.pingingHosts = undefined; });
    this.pingingHosts = run;
    return run;
  }

  async all(opts: { internal?: boolean; headless?: boolean; hidden?: boolean } = {}): Promise<{ sessions: DevSessionSummary[]; repos: DevRepoInfo[] }> {
    const states = await Promise.all([
      this.refresh(this.o.local.hostId, this.o.local),
      ...[...this.nodes.values()].map((n) => this.refresh(n.id, n.backend)),
    ]);
    let sessions = states.flatMap((s) => s.sessions);
    const includeHeadless = opts.internal === true || opts.headless === true;
    if (includeHeadless || opts.hidden) {
      // the escape hatches (?internal=1, ?headless=1, ?all=1) read every host fresh with those sessions included; a failing host keeps its list
      const extra = await Promise.all([
        { id: this.o.local.hostId, backend: this.o.local },
        ...[...this.nodes.values()].map((n) => ({ id: n.id, backend: n.backend })),
      ].map(async (h) => {
        if (this.state.get(h.id)?.online === false) return this.state.get(h.id)?.sessions ?? [];
        try {
          return (await h.backend.list({
            ...(includeHeadless ? { internal: true, headless: true } : {}),
            ...(opts.hidden ? { all: true } : {}),
          })).sessions.map((x) => this.globalSummary(h.id, x));
        } catch {
          return this.state.get(h.id)?.sessions ?? [];
        }
      }));
      sessions = extra.flat();
    }
    // Defense-in-depth: also filter headless summaries coming from older remote devnodes unless explicitly requested.
    if (!includeHeadless) {
      sessions = sessions.filter((s) => !isHeadlessSummary(s));
    }
    sessions = sessions.map((s) => this.applyLive(s));
    sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    for (const s of sessions) {
      this.titles.set(s.id, s.title);
      if (!isHeadlessSummary(s)) this.recordExposedVisible(s.id);
    }
    if (this.titles.size > 20_000) this.titles.clear();
    return { sessions, repos: states.flatMap((s) => s.repos) };
  }

  /** Pushes the hub's authoritative project registry to one remote devnode (serialized per host, coalesced, skips unsupported nodes until reconnect/restart). Returns true when host is synced at current revision. */
  async syncProjectsToHost(host: HostId): Promise<boolean> {
    if (!this.projectStore || !this.remote(host)) return true;
    if (this.projectSyncUnsupported.has(host)) return false;
    while (true) {
      const existing = this.projectSyncInflight.get(host);
      if (existing) {
        const ok = await existing;
        if (!ok || this.projectSyncUnsupported.has(host)) return false;
        if (this.syncedProjectRev.get(host) === this.projectStore.revision) return true;
        continue;
      }
      const run = (async (): Promise<boolean> => {
        while (this.projectStore && !this.projectSyncUnsupported.has(host)) {
          let snap: { projects: DevStudioProject[]; revision: number };
          try {
            snap = await this.projectStore.snapshot();
          } catch {
            return false;
          }
          if (!this.shouldSyncProjects(host, snap.revision)) return this.syncedProjectRev.get(host) === snap.revision;
          const epoch = this.projectSyncEpoch.get(host) ?? 0;
          try {
            await this.guarded(host, () => this.backendOf(host).act('syncProjects', { projects: snap.projects }));
            if ((this.projectSyncEpoch.get(host) ?? 0) !== epoch) {
              // Node went offline or restarted while this RPC was in flight: do not mark synced.
              if (this.state.get(host)?.online === false) return false;
              continue;
            }
            this.syncedProjectRev.set(host, snap.revision);
            this.projectSyncBackoff.delete(host);
          } catch (e) {
            const code = (e as { code?: string })?.code;
            if (code === 'unknown_action') {
              if ((this.projectSyncEpoch.get(host) ?? 0) === epoch) {
                this.projectSyncUnsupported.add(host);
              }
            } else if (code !== 'host_offline' && (this.projectSyncEpoch.get(host) ?? 0) === epoch) {
              const prev = this.projectSyncBackoff.get(host);
              const sameRev = prev !== undefined && prev.rev === snap.revision;
              const delayMs = Math.min(sameRev ? prev.delayMs * 2 : 5_000, 300_000);
              const errKey = `${code ?? ''}:${(e as Error)?.message ?? String(e)}`;
              if (!sameRev || prev.lastErrKey !== errKey) {
                console.error(`[dev-studio] syncProjects failed for host=${host}:`, e);
              }
              this.projectSyncBackoff.set(host, { untilMs: Date.now() + delayMs, delayMs, rev: snap.revision, lastErrKey: errKey });
            }
            // Offline node, older devnode without syncProjects, or errored node: stop looping; retried after backoff/reconnect/new revision.
            return false;
          }
          // Loop if another save/delete advanced revision while the RPC was in flight.
          if (this.projectStore.revision === snap.revision) return true;
        }
        return false;
      })().finally(() => {
        if (this.projectSyncInflight.get(host) === run) {
          this.projectSyncInflight.delete(host);
        }
      });
      this.projectSyncInflight.set(host, run);
      return await run;
    }
  }

  /** Awaits `syncProjectsToHost` up to `maxWaitMs`, letting a slow sync finish in the background without stalling user sends. */
  private async syncProjectsBounded(host: HostId, maxWaitMs = this.o.projectSyncWaitMs ?? 1_500): Promise<boolean> {
    const syncPromise = this.syncProjectsToHost(host).catch(() => false);
    if (maxWaitMs <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), maxWaitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([syncPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Ensures a remote devnode has the latest project registry before an explicit project-binding action
   * (`setProject` / `projectSetMain`). Clears prior background backoff so a recovered node succeeds immediately.
   */
  private async ensureRemoteProjectSynced(host: HostId): Promise<boolean> {
    if (!this.remote(host) || !this.projectStore) return true;
    if (this.projectSyncUnsupported.has(host)) return false;
    const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
    if (this.syncedProjectRev.get(host) === rev) return true;
    this.projectSyncBackoff.delete(host);
    return await this.syncProjectsBounded(host);
  }

  /** Pushes the hub's authoritative project registry to all configured remote devnodes (best-effort). */
  private async syncProjectsToAllNodes(): Promise<void> {
    if (!this.projectStore || !this.nodes.size) return;
    await Promise.allSettled([...this.nodes.keys()].map((h) => this.syncProjectsToHost(h)));
  }

  /** Validates that `repos` pass `isAllowedRepoPath` and exist on `host` (remote offline → warning). */
  private async validateProjectRepos(host: HostId, repos: readonly string[]): Promise<{ warning?: string }> {
    if (host !== this.o.local.hostId && !this.nodes.has(host)) {
      throw appError(400, 'unknown_host', `등록되지 않은 맥(${host})이에요.`);
    }
    const backend = this.backendOf(host);
    try {
      const res = this.remote(host)
        ? await this.guarded(host, () => backend.act('checkRepos', { repos }))
        : await backend.act('checkRepos', { repos });
      const results = Array.isArray(res.results)
        ? (res.results as { path?: unknown; allowed?: unknown; exists?: unknown; isRepo?: unknown }[])
        : null;
      if (!results) {
        return { warning: `${host}의 저장소 확인 응답 형식이 올바르지 않아 존재 여부를 확인하지 못했어요.` };
      }
      const checkedPaths = new Set<string>();
      for (const item of results) {
        const p = typeof item.path === 'string' ? item.path : '';
        if (p) checkedPaths.add(p);
        if (item.allowed === false) {
          throw appError(400, 'invalid_repo', `허용된 저장소 경로가 아니에요: ${p}`);
        }
        if (item.exists === false) {
          throw appError(400, 'repo_not_found', `${host}에서 저장소 경로를 찾지 못했어요: ${p}`);
        }
        if (item.isRepo === false) {
          throw appError(400, 'repo_not_found', `${host}의 경로가 git 저장소가 아니에요: ${p}`);
        }
      }
      if (results.length !== repos.length || repos.some((r) => !checkedPaths.has(r))) {
        return { warning: `${host}에서 일부 저장소의 존재 여부를 확인하지 못했어요. 연결 후 확인해 주세요.` };
      }
      return {};
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (this.remote(host) && code === 'host_offline') {
        return { warning: `${host}에 연결할 수 없어 저장소 존재 여부를 확인하지 못했어요. 연결 후 확인해 주세요.` };
      }
      if (code === 'unknown_action') {
        return this.remote(host)
          ? { warning: `${host}이(가) 구버전이라 저장소 존재 여부를 확인하지 못했어요.` }
          : {};
      }
      throw e;
    }
  }

  /** Paged + filtered merged list (`GET views/devstudio`). `counts` = per source after every filter but `source`. */
  async list(q: ListQuery): Promise<{ hosts: DevHost[]; repos: DevRepoInfo[]; projects: DevStudioProject[]; sessions: DevSessionSummary[]; nextCursor?: string; total: number; counts: Record<DevSessionSource, number> }> {
    // the local list is read fresh every time by refresh() (its own scanner caches); nodes are cached a few seconds
    let projectsReadOk = true;
    const [{ sessions, repos }, rawProjects] = await Promise.all([
      this.all({
        ...(q.internal ? { internal: true } : {}),
        ...(q.headless ? { headless: true } : {}),
        ...(q.hidden ? { hidden: true } : {}),
      }),
      this.projectStore
        ? this.projectStore.read().then((list) => {
            this.lastProjectReadErrKey = undefined;
            return list;
          }).catch((e) => {
            projectsReadOk = false;
            const errKey = `${(e as { code?: string })?.code ?? ''}:${(e as Error)?.message ?? String(e)}`;
            if (this.lastProjectReadErrKey !== errKey) {
              this.lastProjectReadErrKey = errKey;
              console.error('[dev-studio] projects.json read failed:', e);
            }
            return [] as DevStudioProject[];
          })
        : Promise.resolve([] as DevStudioProject[]),
    ]);
    const mainIds = this.projectStore && projectsReadOk ? this.buildMainIdSet(rawProjects) : undefined;
    const annotatedSessions = mainIds
      ? sessions.map((s) => this.reconcileProjectMain(s, mainIds))
      : sessions;
    const projCounts = new Map<string, { sessionCount: number; activeCount: number }>();
    for (const s of annotatedSessions) {
      if (!s.projectId) continue;
      const cur = projCounts.get(s.projectId) ?? { sessionCount: 0, activeCount: 0 };
      cur.sessionCount += 1;
      if (s.status === 'running' || s.status === 'reviewing') cur.activeCount += 1;
      projCounts.set(s.projectId, cur);
    }
    const projects: DevStudioProject[] = rawProjects.map((p) => {
      const c = projCounts.get(p.id);
      return { ...p, sessionCount: c?.sessionCount ?? 0, activeCount: c?.activeCount ?? 0 };
    });
    const needle = (q.q ?? '').trim().toLocaleLowerCase('ko');
    const sources = parseSources(q.source);
    const hosts = q.host ? new Set(q.host.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const projectFilter = (q.project ?? '').trim().toLowerCase();
    const base = annotatedSessions.filter((s) => {
      if (hosts && !hosts.has(s.host ?? this.o.local.hostId)) return false;
      if (projectFilter && s.projectId !== projectFilter) return false;
      if (q.repo && s.repoPath !== q.repo && s.repoName !== q.repo) return false;
      if (needle) {
        const hay = `${s.title}\n${s.lastLine}\n${s.repoName}\n${s.repoPath}\n${s.branch ?? ''}`.toLocaleLowerCase('ko');
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    const counts: Record<DevSessionSource, number> = { 'claude-code': 0, codex: 0, antigravity: 0, studio: 0 };
    for (const s of base) counts[s.source] = (counts[s.source] ?? 0) + 1;
    const filtered = sources ? base.filter((s) => sources.has(s.source)) : base;
    const limit = q.all ? Math.max(1, filtered.length) : Math.min(200, Math.max(1, q.limit ?? 50));
    const offset = q.cursor && /^\d{1,7}$/.test(q.cursor) ? Number(q.cursor) : 0;
    const page = filtered.slice(offset, offset + limit);
    return {
      hosts: this.hosts(),
      repos,
      projects,
      sessions: page,
      ...(offset + limit < filtered.length ? { nextCursor: String(offset + limit) } : {}),
      total: filtered.length,
      counts,
    };
  }

  /** Forces the next `all()`/`attention()` call to re-list `host` without marking it offline. */
  private invalidateHostList(host: HostId): void {
    const prev = this.state.get(host);
    if (prev) delete prev.listedAt;
  }

  /**
   * Best-effort resolution of a session's `needs_owner` collab state on its owning host (local or remote devnode).
   * Falls back to `stop` when an older remote devnode does not implement `collabResolve` yet and the session is idle.
   */
  async resolveCollabNeedsOwner(
    globalSessionId: string,
    opts: { status?: 'done' | 'stopped'; detail?: string; includeApproval?: boolean; reason?: string } = {},
  ): Promise<boolean> {
    let r: { backend: DevBackend; host: HostId; id: string };
    try {
      r = this.route(globalSessionId);
    } catch {
      return false;
    }
    try {
      const res = await this.guarded(r.host, () => r.backend.act('collabResolve', {
        sessionId: r.id,
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.detail ? { detail: opts.detail } : {}),
        ...(opts.includeApproval ? { includeApproval: true } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
      }));
      if (res.resolved === true) this.invalidateHostList(r.host);
      return res.resolved === true;
    } catch (e) {
      const err = e as { code?: string };
      if (err.code === 'unknown_action') {
        // Older devnode without `collabResolve`: always inspect live state via `detail()` (never trust cached
        // `this.state.sessions`, which can be stale or unprefixed for local IDs), and never stop a running session
        // or cancel a live approval card when `includeApproval` is not explicitly true.
        // Side effect: `stop` on an idle old-node session also pauses its queued messages until the owner writes again.
        const target = await this.detail(globalSessionId, { limit: 1, peek: true }).catch(() => null);
        if (
          target
          && target.status !== 'running'
          && target.status !== 'reviewing'
          && target.collab?.status === 'needs_owner'
          && (opts.includeApproval === true || target.collab.stage !== 'approval')
        ) {
          try {
            const res = await this.guarded(r.host, () => r.backend.act('stop', { sessionId: r.id }));
            if (res.stopped === true) {
              this.invalidateHostList(r.host);
              void this.o.audit?.('devstudio.collab.resolve_fallback', globalSessionId, {
                host: r.host,
                fallback: 'stop',
                note: 'old_node_stop_may_pause_queue',
                ...(opts.reason ? { reason: opts.reason } : {}),
              }).catch(() => undefined);
            }
            return res.stopped === true;
          } catch {
            return false;
          }
        }
      }
      return false;
    }
  }

  /**
   * Permanently transitions non-approval `collab_blocked` / `needs_owner` states to `'stopped'` for sessions just
   * archived via `views/devorg` (unarchiving does not restore them). Live merge-approval cards (`stage === 'approval'` /
   * `waiting_owner`) are preserved so unarchiving restores their visibility (while archived, `archivedSessionIds` hides
   * them from the attention queue).
   */
  async resolveArchivedSessions(sessionIds: readonly string[]): Promise<void> {
    const unique = [...new Set(sessionIds.filter(Boolean).map((sid) => this.canonicalSessionId(sid)))];
    if (!unique.length) return;
    const detail = '세션을 보관해 확인 필요 상태를 정리했어요.';
    // Update local hub bot-work records first (fast, no remote RPC); leave `waiting_owner` intact.
    for (const sid of unique) {
      await this.botWorkResolver?.({
        sessionId: sid,
        reason: 'archived',
        status: 'stopped',
        detail,
      }).catch(() => undefined);
    }
    // Skip remote `collabResolve` only when the host is within its offline-retry window or a fresh list cache
    // confirms the session is present and not in non-approval `needs_owner`; keep stale/uncached/recovered candidates.
    // HostState.checkedAt/listedAt use wall-clock Date.now() throughout DevHub (refresh/markOffline/guarded),
    // so keep Date.now() here instead of this.now() to avoid clock-domain mismatch when a custom `now` is injected.
    const nowMs = Date.now();
    const candidates = unique.filter((sid) => {
      let r: { backend: DevBackend; host: HostId; id: string };
      try { r = this.route(sid); } catch { return false; }
      const st = this.state.get(r.host);
      if (!st) return true;
      if (st.online === false && nowMs - st.checkedAt < OFFLINE_RETRY_MS) return false;
      if (st.online && st.listedAt !== undefined && nowMs - st.listedAt < NODE_LIST_TTL_MS) {
        const canonicalId = this.toGlobal(r.host, r.id);
        const cached = st.sessions.find((s) => s.id === canonicalId);
        if (cached && (cached.collab?.status !== 'needs_owner' || cached.collab.stage === 'approval')) return false;
      }
      return true;
    });
    const CONCURRENCY = 5;
    let idx = 0;
    const worker = async () => {
      while (idx < candidates.length) {
        const sid = candidates[idx++]!;
        await this.resolveCollabNeedsOwner(sid, {
          status: 'stopped',
          includeApproval: false,
          detail,
          reason: 'archived',
        }).catch(() => undefined);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()));
  }

  /** Unified cross-host "Needs You" attention queue (permissions, proposals, merge approvals, bot work, interrupted, limits). */
  async attention(opts: { host?: string } = {}): Promise<AttentionSnapshot> {
    const [{ sessions }, archivedSessionIds] = await Promise.all([
      this.all(),
      this.archivedSessionIds(),
    ]);
    const hosts = opts.host ? new Set(opts.host.split(',').map((x) => x.trim()).filter(Boolean)) : undefined;
    const knownHosts = new Set<string>([this.o.local.hostId, ...this.nodes.keys()]);
    const botWorks = this.botWorksSource ? this.botWorksSource() : undefined;
    const botTriggers = this.botTriggersSource ? this.botTriggersSource() : undefined;
    return buildAttentionQueue(sessions, {
      store: this.attentionStore,
      ...(botWorks ? { botWorks } : {}),
      ...(botTriggers ? { botTriggers } : {}),
      ...(archivedSessionIds.size ? { archivedSessionIds } : {}),
      defaultHost: this.o.local.hostId,
      knownHosts,
      ...(hosts ? { hosts } : {}),
      now: this.now(),
    });
  }

  async detail(globalId: string, opts: { before?: number; limit?: number; peek?: boolean } = {}): Promise<DevSessionDetail | null> {
    const r = this.route(globalId);
    const d = await this.guarded(r.host, () => r.backend.detail(r.id, opts));
    if (!d) return null;
    const g = this.globalDetail(r.host, d);
    let out = g;
    if (this.projectStore) {
      // Uses `mainIdSet()` (stat-backed `peekRevision()`) rather than `cachedMainSessionIds()` so
      // manual `projects.json` edits and read-error fallbacks stay consistent with `list()`.
      const mainIds = await this.mainIdSet();
      if (mainIds) out = this.reconcileProjectMain(g, mainIds);
    }
    if (!isHeadlessSummary(out)) this.recordExposedVisible(out.id);
    return out;
  }

  async subagent(globalId: string, subId: string, opts: { before?: number; limit?: number } = {}): Promise<DevSessionDetail | null> {
    const r = this.route(globalId);
    const d = await this.guarded(r.host, () => r.backend.subagent(r.id, subId, opts));
    if (!d) return null;
    const g = this.globalDetail(r.host, d);
    // the sub-agent id stays as is; its parent is the global session id
    return { ...g, id: subId, parentId: globalId };
  }

  async diff(globalId: string): Promise<DevDiff> {
    const r = this.route(globalId);
    return this.guarded(r.host, () => r.backend.diff(r.id));
  }

  async prs(q: { sessionId?: string; host?: string; repo?: string }): Promise<DevPR[]> {
    if (q.sessionId) {
      const r = this.route(q.sessionId);
      return this.guarded(r.host, () => r.backend.prs({ sessionId: r.id }));
    }
    const host = q.host || this.o.local.hostId;
    return this.guarded(host, () => this.backendOf(host).prs({ ...(q.repo ? { repo: q.repo } : {}) }));
  }

  /** Read-only PR checks/reviews/comments fetch routed to the host that owns `globalSessionId`. */
  async prFeedback(globalSessionId: string): Promise<PrFeedbackFetchResult> {
    try {
      const r = this.route(globalSessionId);
      if (!r.backend.prFeedback) return { items: [], ghStatus: 'unsupported' };
      // Delegates OFFLINE_RETRY_MS fast-fail + automatic recovery probe to `this.guarded`.
      return await this.guarded(r.host, () => r.backend.prFeedback!(r.id));
    } catch (e) {
      if ((e as { code?: string })?.code === 'host_offline') return { items: [], ghStatus: 'offline' };
      return { items: [], ghStatus: 'error' };
    }
  }

  /** Read-only PR state/review fetch for automatic child-session archiving, routed to the session's host. */
  async prAutoArchive(globalSessionId: string): Promise<PrAutoArchiveFetchResult> {
    try {
      const r = this.route(globalSessionId);
      if (!r.backend.prAutoArchive) return { ghStatus: 'unsupported' };
      return await this.guarded(r.host, () => r.backend.prAutoArchive!(r.id));
    } catch (e) {
      if ((e as { code?: string })?.code === 'host_offline') return { ghStatus: 'offline' };
      return { ghStatus: 'error' };
    }
  }

  /** Read-only PR CI snapshot for `wait_for_ci`, routed to the host that owns the waiting session. */
  async prCi(globalSessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult> {
    try {
      const r = this.route(globalSessionId);
      if (!r.backend.prCi) return { ghStatus: 'unsupported' };
      return await this.guarded(r.host, () => r.backend.prCi!(r.id, repo, prNumber));
    } catch (e) {
      if ((e as { code?: string })?.code === 'host_offline') return { ghStatus: 'offline' };
      return { ghStatus: 'error' };
    }
  }

  /** All sessions with projectMain reconciled from the hub project store, used by the periodic auto-archive sweep. */
  async autoArchiveSessions(): Promise<DevSessionSummary[]> {
    const [{ sessions }, mainIds] = await Promise.all([this.all(), this.mainIdSet()]);
    return sessions.map((s) => this.reconcileProjectMain(s, mainIds));
  }

  /**
   * On-demand cleanup of a coordinator's finished children (`cleanup_children` MCP tool / views/devstudio/cleanupChildren).
   * Uses the same rules as the periodic sweep and writes only the reversible `views/devorg` archived list.
   */
  async cleanupChildren(
    sessionId: string,
    opts: { dryRun?: boolean; olderThanMinutes?: number } = {},
  ): Promise<CleanupChildrenResult> {
    const raw = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!raw) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
    const r = this.route(raw);
    const canonical = this.toGlobal(r.host, r.id);
    const cfg = this.o.autoArchive;
    if (!cfg) throw appError(501, 'not_supported', '자동 보관 저장소가 설정되지 않았어요.');
    return cleanupChildrenForCoordinator({
      sessionId: canonical,
      dryRun: opts.dryRun === true,
      ...(opts.olderThanMinutes !== undefined && Number.isFinite(opts.olderThanMinutes) && opts.olderThanMinutes >= 0
        ? { olderThanMinutes: opts.olderThanMinutes }
        : {}),
      listSessions: () => this.autoArchiveSessions(),
      archivedSessionIds: () => this.archivedSessionIds(),
      fetchPr: (id) => this.prAutoArchive(id),
      archive: async (ids, on) => { await cfg.store.update({ op: 'archive', sessionIds: ids, on }); },
      resolveArchived: (ids) => this.resolveArchivedSessions(ids),
      ...(cfg.audit ? { audit: cfg.audit } : {}),
      ...(cfg.log ? { log: cfg.log } : {}),
      ...(cfg.now ? { now: cfg.now } : {}),
      getSettings: cfg.getSettings,
      ...(cfg.prState ? { prState: cfg.prState } : {}),
      mainSessionIds: async () => (await this.mainIdSet().catch(() => undefined)) ?? new Set<string>(),
    });
  }

  async issues(q: { sessionId?: string; host?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList> {
    let host = q.host || this.o.local.hostId;
    let backend: DevBackend;
    let req: { sessionId?: string; repo?: string; state?: string; q?: string };
    if (q.sessionId) {
      const r = this.route(q.sessionId);
      host = r.host;
      backend = r.backend;
      req = { sessionId: r.id, ...(q.state ? { state: q.state } : {}), ...(q.q ? { q: q.q } : {}) };
    } else {
      backend = this.backendOf(host);
      req = { ...(q.repo ? { repo: q.repo } : {}), ...(q.state ? { state: q.state } : {}), ...(q.q ? { q: q.q } : {}) };
    }
    if (!backend.issues) return { issues: [], linearEnabled: false };
    const res = await this.guarded(host, () => backend.issues!(req));
    return {
      ...res,
      issues: res.issues.map((i) => (i.linkedSessionId ? { ...i, linkedSessionId: this.toGlobal(host, i.linkedSessionId) } : i)),
    };
  }

  async fanouts(): Promise<DevFanoutGroup[]> {
    const backends: { id: HostId; backend: DevBackend }[] = [
      { id: this.o.local.hostId, backend: this.o.local },
      ...[...this.nodes.values()].map((n) => ({ id: n.id, backend: n.backend })),
    ];
    const lists = await Promise.all(
      backends.map(async (b) => {
        if (!b.backend.fanouts) return [] as DevFanoutGroup[];
        try {
          const rows = await this.guarded(b.id, () => b.backend.fanouts!());
          return rows.map((g) => this.globalFanoutGroup(b.id, g));
        } catch {
          return [] as DevFanoutGroup[];
        }
      }),
    );
    return lists.flat().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  /** All open `ask_owner` questions across every host (for dev tab / Needs You). */
  async asks(q: { host?: string } = {}): Promise<DevOpenAsk[]> {
    const hosts = q.host ? new Set(q.host.split(',').map((x) => x.trim()).filter(Boolean)) : undefined;
    const backends: { id: HostId; backend: DevBackend }[] = [
      { id: this.o.local.hostId, backend: this.o.local },
      ...[...this.nodes.values()].map((n) => ({ id: n.id, backend: n.backend })),
    ];
    const lists = await Promise.all(backends.map(async (b) => {
      if (!b.backend.asks) return [] as DevOpenAsk[];
      if (hosts && !hosts.has(b.id)) return [] as DevOpenAsk[];
      try {
        const rows = await this.guarded(b.id, () => b.backend.asks!());
        return rows.flatMap((r) => {
          if (!r.sessionId) return [];
          const global = this.globalAsk(b.id, r);
          return [{ ...global, sessionId: this.toGlobal(b.id, r.sessionId), host: b.id } as DevOpenAsk];
        });
      } catch {
        return [] as DevOpenAsk[];
      }
    }));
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
        variant: {
          ...v.variant,
          ...(v.variant.sessionId ? { sessionId: this.toGlobal(r.host, v.variant.sessionId) } : {}),
        },
        ...(v.session ? { session: this.globalSummary(r.host, v.session) } : {}),
      })),
    };
  }

  // ---- actions ----

  /** Attachment ids for a target host: hub-local ids are copied over to a remote node. */
  private async mapImages(images: unknown, host: HostId): Promise<string[] | undefined> {
    if (!Array.isArray(images)) return undefined;
    const out: string[] = [];
    for (const raw of images.slice(0, 8)) {
      if (typeof raw !== 'string' || !raw) continue;
      const slash = raw.indexOf('/');
      const srcHost = slash > 0 ? raw.slice(0, slash) : this.o.local.hostId;
      const id = slash > 0 ? raw.slice(slash + 1) : raw;
      if (srcHost === host) { out.push(id); continue; }
      const file = await this.backendOf(srcHost).attachGet(id);
      if (!file) continue;
      const put = await this.backendOf(host).attachPut(file.bytes, file.contentType, file.name);
      out.push(put.id);
    }
    return out;
  }

  /** Actions run on a dev node leave an audit row on the hub too (with the host). */
  private auditRemote(host: HostId, action: string, ref: string, body: Record<string, unknown>): void {
    if (!this.remote(host) || !this.o.audit) return;
    // reads and warm-ups change nothing: not worth an audit row on every screen open / keystroke
    if (action === 'warm' || action === 'files' || action === 'gitDraft') return;
    const detail: Record<string, unknown> = { host };
    for (const k of ['projectId', 'count', 'targets', 'mode', 'model', 'models', 'run', 'reviewerModel', 'branch', 'worktree', 'enabled']) if (body[k] !== undefined) detail[k] = body[k];
    const collab = body.collab as { kind?: unknown; members?: unknown } | undefined;
    if (collab && typeof collab === 'object') detail.collab = { kind: collab.kind, members: collab.members };
    void this.o.audit(`devstudio.${action}`, ref, detail).catch(() => undefined);
  }

  private globalResult(host: HostId, res: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...res };
    if (typeof res.sessionId === 'string') out.sessionId = this.toGlobal(host, res.sessionId);
    if (typeof res.winnerSessionId === 'string') out.winnerSessionId = this.toGlobal(host, res.winnerSessionId);
    if (typeof res.fanoutId === 'string') out.fanoutId = this.toGlobal(host, res.fanoutId);
    if (Array.isArray(res.sessionIds)) {
      out.sessionIds = res.sessionIds.map((x) => (typeof x === 'string' ? this.toGlobal(host, x) : x));
    }
    if (Array.isArray(res.discarded)) {
      out.discarded = res.discarded.map((x) => (typeof x === 'string' ? this.toGlobal(host, x) : x));
    }
    if (Array.isArray(res.discardSkipped)) {
      out.discardSkipped = res.discardSkipped.map((x) => {
        if (x && typeof x === 'object' && typeof (x as { sessionId?: unknown }).sessionId === 'string') {
          return { ...(x as Record<string, unknown>), sessionId: this.toGlobal(host, (x as { sessionId: string }).sessionId) };
        }
        return x;
      });
    }
    if (Array.isArray(res.skipped)) {
      out.skipped = res.skipped.map((x) => {
        if (x && typeof x === 'object' && typeof (x as { sessionId?: unknown }).sessionId === 'string') {
          return { ...(x as Record<string, unknown>), sessionId: this.toGlobal(host, (x as { sessionId: string }).sessionId) };
        }
        return x;
      });
    }
    if (res.fanout && typeof res.fanout === 'object') out.fanout = this.globalFanoutGroup(host, res.fanout as DevFanoutGroup);
    if (res.group && typeof res.group === 'object' && Array.isArray((res.group as DevFanoutGroup).variants)) {
      out.group = this.globalFanoutGroup(host, res.group as DevFanoutGroup);
    }
    if (res.session && typeof res.session === 'object') out.session = this.reconcileProjectMain(this.globalDetail(host, res.session as DevSessionDetail));
    if (res.turn && typeof res.turn === 'object') out.turn = this.globalTurn(host, res.turn as DevTurn);
    if (res.proposal && typeof res.proposal === 'object' && this.remote(host)) out.proposal = this.globalProposal(host, res.proposal as DevSubsessionProposal);
    if (res.ask && typeof res.ask === 'object') out.ask = this.globalAsk(host, res.ask as DevOwnerAsk);
    return out;
  }

  async act(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    // the approval card's and hub-sync's own calls never come from an app request
    if (
      (COLLAB_INTERNAL_ACTIONS as readonly string[]).includes(action)
      || (PROJECT_INTERNAL_ACTIONS as readonly string[]).includes(action)
      || action === 'childReport'
    ) {
      throw appError(404, 'unknown_action', '지원하지 않는 동작이에요.');
    }
    const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    if (action === 'answerAsk' && !trimStr(body.sessionId)) {
      const askId = trimStr(body.askId) || trimStr(body.id);
      if (!askId) throw appError(400, 'invalid_input', '질문 ID를 확인해 주세요.');
      const found = (await this.asks()).find((a) => a.id === askId);
      if (!found) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
      body = { ...body, sessionId: found.sessionId };
    }
    if (action === 'cleanupChildren') {
      const sid = trimStr(body.sessionId);
      if (!sid) throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
      const rawOlder = body.olderThanMinutes;
      if (rawOlder !== undefined && rawOlder !== null && (typeof rawOlder !== 'number' || !Number.isFinite(rawOlder) || rawOlder < 0)) {
        throw appError(400, 'invalid_input', 'olderThanMinutes는 0 이상의 숫자여야 해요.');
      }
      return { ...(await this.cleanupChildren(sid, {
        dryRun: body.dryRun === true,
        ...(typeof rawOlder === 'number' ? { olderThanMinutes: rawOlder } : {}),
      })) };
    }
    if (action === 'projectSave') {
      if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
      const raw = body.project;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw appError(400, 'invalid_input', '저장할 프로젝트 정보(project)를 확인해 주세요.');
      }
      const input = raw as Partial<DevStudioProject> & { id?: string };
      const createOnly = body.create === true || body.mode === 'create';
      const trimmedId = trimStr(input.id).toLowerCase();
      let project!: DevStudioProject;
      let created = false;
      let warning: string | undefined;
      let prevMainSessionId: string | undefined;
      let prevOrchestration: DevStudioProject['orchestration'] | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const existingList = await this.projectStore.read();
        const existingIds = new Set(existingList.map((p) => p.id));
        const existing = trimmedId ? existingList.find((p) => p.id === trimmedId) : undefined;
        // Include already-persisted remote `codex:<name>` models on `existing.roles` when Codex is not disabled
        // so editing notes/worktree/etc. after a hub restart while the remote node is offline/unprobed still succeeds.
        const codexModels = this.knownCodexModels();
        if (existing && this.o.codexConfigured !== false) {
          const savedModels = [
            existing.roles.coordinator,
            ...existing.roles.ui,
            ...existing.roles.backend,
            ...existing.roles.review,
            ...(existing.roles.other ?? []),
          ];
          for (const rawModel of savedModels) {
            if (!rawModel.startsWith('codex:')) continue;
            const modelName = sanitizeCodexModelName(rawModel.slice('codex:'.length));
            if (modelName) codexModels.push(modelName);
          }
        }
        const knownModels = allowedDevProjectModels({
          codexEnabled: this.o.codexConfigured !== false,
          codexModel: this.codexConfiguredModel(),
          codexModels,
        });
        // Pre-validate shape, models, coordinator capability, and duplicate id before checking remote repos or writing.
        const preview = normalizeProjectInput(input, {
          ...(existing ? { existing } : {}),
          existingIds,
          ...(createOnly ? { createOnly: true } : {}),
          knownModels,
          defaultHost: this.o.local.hostId,
        });
        const check = await this.validateProjectRepos(preview.project.host, preview.project.repos);
        try {
          const saved = await this.projectStore.save(input, {
            ...(createOnly ? { createOnly: true } : {}),
            ...(existing ? { expectExisting: true } : {}),
            expectedProjectJson: existing ? JSON.stringify(existing) : null,
            knownModels,
            defaultHost: this.o.local.hostId,
          });
          project = saved.project;
          created = saved.created;
          warning = check.warning;
          prevMainSessionId = existing?.mainSessionId;
          prevOrchestration = existing?.orchestration;
          break;
        } catch (e) {
          if ((e as { code?: string })?.code === 'conflict' && attempt === 0) continue;
          throw e;
        }
      }
      if (prevMainSessionId && prevMainSessionId !== project.mainSessionId) {
        try {
          this.invalidateHostList(this.route(prevMainSessionId).host);
        } catch { /* host may no longer exist */ }
        void this.emitHubSummary(prevMainSessionId);
      }
      if (prevOrchestration === 'off' && project.orchestration !== 'off' && project.mainSessionId) {
        let mainDetail: DevSessionDetail | null = null;
        try {
          const r = this.route(project.mainSessionId);
          mainDetail = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true })).catch(() => null);
        } catch { /* host may no longer exist */ }
        if (mainDetail) {
          const participants = mainDetail.participants?.length ? mainDetail.participants : [mainDetail.model];
          if (!participants.some((m) => isCoordinatorCapableSessionModel(m, { source: mainDetail.source }))) {
            const mainWarn = '현재 메인 세션의 모델은 하위 세션을 지휘할 수 없어요. 오케스트레이션을 쓰려면 Claude·Codex·OpenCode 세션을 메인으로 다시 지정해 주세요.';
            warning = warning ? `${warning} ${mainWarn}` : mainWarn;
          }
        }
      }
      void this.syncProjectsToAllNodes().catch(() => undefined);
      void this.o.audit?.('devstudio.project_save', project.id, {
        created,
        host: project.host,
        repos: project.repos.length,
        orchestration: project.orchestration,
      }).catch(() => undefined);
      return { project, ...(warning ? { warning } : {}) };
    }
    if (action === 'projectDelete') {
      if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
      const id = trimStr(body.id).toLowerCase();
      if (!id) throw appError(400, 'invalid_input', '삭제할 프로젝트 ID를 알려 주세요.');
      const existing = await this.projectStore.get(id).catch(() => undefined);
      const deleted = await this.projectStore.delete(id);
      if (!deleted) throw appError(404, 'not_found', '프로젝트를 찾지 못했어요.');
      if (existing?.mainSessionId) {
        try {
          this.invalidateHostList(this.route(existing.mainSessionId).host);
        } catch { /* host may no longer exist */ }
        void this.emitHubSummary(existing.mainSessionId);
      }
      void this.syncProjectsToAllNodes().catch(() => undefined);
      void this.o.audit?.('devstudio.project_delete', id, {}).catch(() => undefined);
      return { ok: true, id };
    }
    if (action === 'setProject') {
      const rawIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
      const sessionIds = [...new Set(
        rawIds.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean),
      )].slice(0, 200);
      if (!sessionIds.length) {
        throw appError(400, 'invalid_input', '프로젝트에 넣을 세션 ID 목록(sessionIds)이 필요해요.');
      }
      if (body.projectId !== null && typeof body.projectId !== 'string') {
        throw appError(400, 'invalid_input', '프로젝트 ID(projectId)를 문자열 또는 null로 알려 주세요.');
      }
      const rawProjectId = typeof body.projectId === 'string' ? body.projectId.trim().toLowerCase() : '';
      const projectId = rawProjectId || null;
      if (projectId !== null) {
        if (!PROJECT_ID_RE.test(projectId)) {
          throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
        }
        if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
        const project = await this.projectStore.get(projectId);
        if (!project) {
          throw appError(400, 'project_not_found', `알 수 없는 프로젝트예요: ${projectId}`);
        }
      }
      // Cross-host grouping is intentional: unlike `projectSetMain` (which enforces `r.host === existing.host`
      // so the main coordinator has access to the project's repos), `setProject` lets the owner organize sessions
      // across hosts under one project and routes multi-host batches below.
      const byHost = new Map<HostId, { backend: DevBackend; localIds: string[]; clearCandidates: string[] }>();
      const lockIds: string[] = [];
      for (const sid of sessionIds) {
        const r = this.route(sid);
        if (!r.id) {
          throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
        }
        const canonical = this.toGlobal(r.host, r.id);
        let bucket = byHost.get(r.host);
        if (!bucket) {
          bucket = { backend: r.backend, localIds: [], clearCandidates: [] };
          byHost.set(r.host, bucket);
        }
        if (!bucket.localIds.includes(r.id)) {
          bucket.localIds.push(r.id);
          bucket.clearCandidates.push(canonical);
          if (r.host === this.o.local.hostId) bucket.clearCandidates.push(`${r.host}/${r.id}`);
          lockIds.push(canonical);
        }
      }
      return await this.withSessionProjectLocks(lockIds, async () => {
        const revBefore = this.projectStore?.revision;
        const updatedByHost = new Map<HostId, string[]>();
        const addUpdated = (host: HostId, ids: readonly string[]) => {
          const cur = updatedByHost.get(host) ?? [];
          cur.push(...ids);
          updatedByHost.set(host, cur);
        };
        try {
          for (const [host, bucket] of byHost) {
            const remoteSynced = this.remote(host) && projectId !== null
              ? await this.ensureRemoteProjectSynced(host)
              : true;
            try {
              await this.guarded(host, () => bucket.backend.act('setProject', { sessionIds: bucket.localIds, projectId }));
            } catch (e) {
              this.invalidateHostList(host);
              if (this.remote(host) && bucket.localIds.length > 1 && this.projectStore) {
                // On remote multi-session batch partial failure, sessions earlier in the batch may have already
                // updated `projectId` on the devnode; probe only sessions currently pointing here as a hub mainSessionId
                // so stale hub pointers don't revive on the next `syncProjects`.
                const projects = await this.projectStore.read().catch(() => [] as DevStudioProject[]);
                const otherMainIds = new Set<string>();
                for (const p of projects) {
                  if (p.mainSessionId && p.id !== projectId) otherMainIds.add(this.canonicalSessionId(p.mainSessionId));
                }
                for (const localId of bucket.localIds) {
                  const canonical = this.toGlobal(host, localId);
                  if (!otherMainIds.has(canonical)) continue;
                  const d = await this.guarded(host, () => bucket.backend.detail(localId, { limit: 1, peek: true })).catch(() => undefined);
                  if (d === null || (d && (d.projectId ?? null) === projectId)) addUpdated(host, [canonical]);
                }
              }
              if (!remoteSynced && (e as { code?: string })?.code === 'project_not_found') {
                throw appError(
                  503,
                  'project_sync_failed',
                  `원격 맥(${host})에 프로젝트 설정을 동기화하지 못했어요. 잠시 후 다시 시도해 주세요.`,
                );
              }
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
              if (clearedIds.length) {
                cleared = true;
                if (this.remote(host)) {
                  for (const sid of clearedIds) clearedRemoteIds.add(this.canonicalSessionId(sid));
                }
              }
            }
            if (cleared || this.projectStore.revision !== revBefore) {
              void this.syncProjectsToAllNodes().catch(() => undefined);
            }
            for (const gid of clearedRemoteIds) {
              void this.emitHubSummary(gid);
            }
          }
        }
        return { ok: true };
      });
    }
    if (action === 'projectSetMain') {
      if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
      const projectId = trimStr(body.projectId).toLowerCase();
      if (!projectId || !PROJECT_ID_RE.test(projectId)) {
        throw appError(400, 'invalid_input', '프로젝트 ID를 확인해 주세요.');
      }
      if (body.sessionId !== null && typeof body.sessionId !== 'string') {
        throw appError(400, 'invalid_input', '세션 ID(sessionId)를 문자열 또는 null로 알려 주세요.');
      }
      const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const sessionId = rawSessionId || null;
      const existing = await this.projectStore.get(projectId);
      if (!existing) {
        throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
      }
      const invalidateSidHost = (sid: string | undefined) => {
        if (!sid) return;
        try {
          this.invalidateHostList(this.route(sid).host);
        } catch { /* host may no longer exist */ }
      };
      if (sessionId === null) {
        const revBefore = this.projectStore.revision;
        const { project, previousMainSessionId } = await this.projectStore.setMainSession(projectId, null);
        invalidateSidHost(previousMainSessionId);
        if (previousMainSessionId) void this.emitHubSummary(previousMainSessionId);
        if (this.projectStore.revision !== revBefore) {
          void this.syncProjectsToAllNodes().catch(() => undefined);
        }
        void this.o.audit?.('devstudio.project_set_main', projectId, { sessionId: null }).catch(() => undefined);
        return { project };
      }
      const r = this.route(sessionId);
      if (!r.id) {
        throw appError(400, 'invalid_input', '세션 ID를 확인해 주세요.');
      }
      const canonicalId = this.toGlobal(r.host, r.id);
      if (!isValidMainSessionId(canonicalId)) {
        throw appError(400, 'invalid_input', '세션 ID 형식이 올바르지 않아요.');
      }
      const projectStore = this.projectStore;
      return await this.withSessionProjectLock(canonicalId, async () => {
        const currentProject = await projectStore.get(projectId);
        if (!currentProject) {
          throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
        }
        if (r.host !== currentProject.host) {
          throw appError(400, 'host_mismatch', `이 프로젝트는 ${currentProject.host} 호스트에 있어요. 같은 맥의 세션을 골라 주세요.`);
        }
        const target = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true }));
        if (!target) {
          throw appError(404, 'not_found', `세션을 찾지 못했어요: ${canonicalId}`);
        }
        if (target.parentId) {
          throw appError(400, 'invalid_main', '하위 세션은 메인으로 지정할 수 없어요. 최상위 세션을 골라 주세요.');
        }
        if (target.confined) {
          throw appError(400, 'invalid_main', '제한된 봇 세션은 메인으로 지정할 수 없어요. 일반 세션을 골라 주세요.');
        }
        if (currentProject.orchestration !== 'off') {
          const participants = target.participants?.length ? target.participants : [target.model];
          const hasCoordinatorModel = participants.some((m) => isCoordinatorCapableSessionModel(m, { source: target.source }));
          if (!hasCoordinatorModel) {
            throw appError(
              400,
              'invalid_coordinator',
              '이 세션의 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 세션을 메인으로 골라 주세요.',
            );
          }
        }
        const remoteSynced = this.remote(r.host) ? await this.ensureRemoteProjectSynced(r.host) : true;
        const aliases = r.host === this.o.local.hostId ? [`${r.host}/${r.id}`] : [];
        const revBefore = projectStore.revision;
        let projectChangedOnBackend = false;
        let mainSetSucceeded = false;
        try {
          try {
            await this.guarded(r.host, () => r.backend.act('setProject', { sessionIds: [r.id], projectId }));
          } catch (e) {
            if (!remoteSynced && (e as { code?: string })?.code === 'project_not_found') {
              throw appError(
                503,
                'project_sync_failed',
                `원격 맥(${r.host})에 프로젝트 설정을 동기화하지 못했어요. 잠시 후 다시 시도해 주세요.`,
              );
            }
            throw e;
          }
          projectChangedOnBackend = true;
          let setMainRes: { project: DevStudioProject; previousMainSessionId?: string; clearedFromProjectIds: string[] };
          try {
            await this.guarded(r.host, () => r.backend.act('approvalMode', { sessionId: r.id, mode: 'auto' }));
            // Note: setProject + approvalMode are idempotent; retrying fixes any partial failure here,
            // and the finally block cleans up stale main pointers on other projects and invalidates caches.
            setMainRes = await projectStore.setMainSession(projectId, canonicalId, { aliases, expectedHost: r.host });
          } catch (e) {
            const err = e as { status?: number; code?: string; easy?: string };
            const status = typeof err?.status === 'number' ? err.status : 500;
            const code = typeof err?.code === 'string' && err.code ? err.code : 'partial_main_set';
            const detail = typeof err?.easy === 'string' && err.easy.trim() ? ` (${err.easy.trim()})` : '';
            throw Object.assign(
              appError(status, code, `메인 지정 중 일부만 반영됐어요. 같은 요청을 다시 보내 주세요.${detail}`),
              { cause: e },
            );
          }
          const { project, previousMainSessionId } = setMainRes;
          mainSetSucceeded = true;
          this.invalidateHostList(r.host);
          invalidateSidHost(previousMainSessionId);
          void this.emitHubSummary(canonicalId);
          if (previousMainSessionId && this.canonicalSessionId(previousMainSessionId) !== canonicalId) {
            void this.emitHubSummary(previousMainSessionId);
          }
          if (projectStore.revision !== revBefore) {
            void this.syncProjectsToAllNodes().catch(() => undefined);
          }
          void this.o.audit?.('devstudio.project_set_main', projectId, { sessionId: canonicalId, host: r.host }).catch(() => undefined);
          return { project };
        } finally {
          if (projectChangedOnBackend && !mainSetSucceeded) {
            this.invalidateHostList(r.host);
            const clearedIds = await projectStore.clearMainSessionFor([canonicalId, ...aliases], projectId, { host: r.host }).catch(() => [] as string[]);
            if (clearedIds.length || projectStore.revision !== revBefore) {
              void this.syncProjectsToAllNodes().catch(() => undefined);
            }
            if (clearedIds.length) void this.emitHubSummary(canonicalId);
          }
        }
      });
    }
    if (this.o.codexConfigured === false) {
      const subDecision = action === 'subsession' ? trimStr(body.decision) : '';
      const skipModelBlock = action === 'uninvite' || (action === 'subsession' && subDecision === 'decline');
      if (!skipModelBlock) {
        const requestedModels: string[] = [];
        for (const key of ['model', 'reviewerModel', 'executorModel'] as const) {
          const val = trimStr(body[key]);
          if (val) requestedModels.push(val);
        }
        for (const key of ['models', 'targets'] as const) {
          if (Array.isArray(body[key])) {
            for (const m of body[key]) {
              const val = trimStr(m);
              if (val) requestedModels.push(val);
            }
          }
        }
        const collab = body.collab && typeof body.collab === 'object' ? body.collab as { members?: unknown } : null;
        if (Array.isArray(collab?.members)) {
          for (const m of collab.members) {
            const val = trimStr(m);
            if (val) requestedModels.push(val);
          }
        }
        const queueOp = action === 'queue' ? trimStr(body.op) : '';
        const mentionTargets = action === 'send' && typeof body.prompt === 'string'
          ? parseMentions(body.prompt, []).targets
          : action === 'queue' && queueOp === 'edit' && typeof body.text === 'string'
            ? parseMentions(body.text, []).targets
            : [];
        if ([...requestedModels, ...mentionTargets].some((m) => resolveDevModel(m).vendor === 'codex')) {
          throw appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).');
        }
      }
    }
    if (action === 'create' || action === 'pruneWorktrees' || action === 'fanoutCreate' || action === 'createFromIssue') {
      let host = typeof body.host === 'string' && body.host ? body.host : this.o.local.hostId;
      const { host: _h, ...rest } = body;
      let forwardBody: Record<string, unknown> = { ...rest };
      if (action === 'create' && trimStr(body.projectId)) {
        if (!this.projectStore) throw appError(501, 'not_supported', '프로젝트 저장소가 설정되지 않았어요.');
        const projectId = trimStr(body.projectId).toLowerCase();
        const project = await this.projectStore.get(projectId);
        if (!project) throw appError(404, 'project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`);
        host = project.host;
        const rawRepo = trimStr(body.repoPath);
        const repoPath = rawRepo ? resolveProjectRepo(project, rawRepo) : project.primaryRepo;
        if (!repoPath) throw appError(400, 'invalid_repo', `이 프로젝트에 등록된 저장소가 아니에요: ${rawRepo}`);
        const explicitModels: string[] = Array.isArray(body.models)
          ? body.models.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()).slice(0, 4)
          : [];
        if (!explicitModels.length && trimStr(body.model)) explicitModels.push(trimStr(body.model));
        const models = explicitModels.length ? explicitModels : [project.roles.coordinator];
        if (project.orchestration !== 'off' && !isCoordinatorCapableModel(models[0]!)) {
          throw appError(
            400,
            'invalid_coordinator',
            '이 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 중 하나를 지휘자로 골라 주세요.',
          );
        }
        if (this.o.codexConfigured === false && models.some((m) => resolveDevModel(m).vendor === 'codex')) {
          throw appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).');
        }
        const worktree = typeof body.worktree === 'boolean' ? body.worktree : project.worktree;
        const prompt = trimStr(body.prompt);
        const title = trimStr(body.title) || (prompt ? defaultProjectSessionTitle(project, prompt) : project.name);
        forwardBody = {
          ...forwardBody,
          projectId: project.id,
          repoPath,
          models,
          worktree,
          title,
        };
      }
      const backend = this.backendOf(host);
      let projectSyncWarning: string | undefined;
      if (action === 'create' && trimStr(body.projectId) && this.remote(host)) {
        const synced = await this.syncProjectsBounded(host);
        if (!synced) {
          projectSyncWarning = `원격 맥(${host})에 프로젝트 설정을 동기화하지 못해 지휘 지침 없이 세션이 시작될 수 있어요.`;
        }
      }
      const images = action === 'create' || action === 'fanoutCreate' ? await this.mapImages(body.images, host) : undefined;
      const res = await this.guarded(host, () => backend.act(action, { ...forwardBody, ...(images ? { images } : {}) }));
      const out = this.globalResult(host, res);
      if (projectSyncWarning && !out.warning) {
        out.warning = projectSyncWarning;
      }
      this.auditRemote(host, action, String(out.fanoutId ?? out.sessionId ?? forwardBody.repoPath ?? ''), forwardBody);
      return out;
    }
    if (action === 'fanoutPick' || action === 'fanoutDiscard') {
      const gfid = typeof body.fanoutId === 'string' ? body.fanoutId : '';
      if (!gfid) throw appError(400, 'invalid_input', '비교 그룹 ID가 필요해요.');
      const r = this.route(gfid);
      const localBody: Record<string, unknown> = { ...body, fanoutId: r.id };
      if (typeof body.winnerSessionId === 'string' && body.winnerSessionId) {
        const wr = this.route(body.winnerSessionId);
        if (wr.host !== r.host) throw appError(400, 'invalid_input', '다른 맥의 세션은 선택할 수 없어요.');
        localBody.winnerSessionId = wr.id;
      }
      if (typeof body.sessionId === 'string' && body.sessionId) {
        const sr = this.route(body.sessionId);
        if (sr.host !== r.host) throw appError(400, 'invalid_input', '다른 맥의 세션은 선택할 수 없어요.');
        localBody.sessionId = sr.id;
      }
      if (typeof body.keepSessionId === 'string' && body.keepSessionId) {
        const kr = this.route(body.keepSessionId);
        if (kr.host !== r.host) throw appError(400, 'invalid_input', '다른 맥의 세션은 선택할 수 없어요.');
        localBody.keepSessionId = kr.id;
      }
      const res = await this.guarded(r.host, () => r.backend.act(action, localBody));
      const out = this.globalResult(r.host, res);
      this.auditRemote(r.host, action, gfid, body);
      return out;
    }
    if (action === 'pingHosts') {
      return { hosts: await this.pingHosts() };
    }
    if (action === 'attention') {
      const op = typeof body.op === 'string' ? body.op.trim() : '';
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const itemAt = typeof body.itemAt === 'string' && body.itemAt.trim() ? body.itemAt.trim() : this.now().toISOString();
      if (!id || !['snooze', 'unsnooze', 'dismiss', 'resolve'].includes(op)) {
        throw appError(400, 'invalid_input', '처리할 알림 항목과 동작(snooze | unsnooze | dismiss | resolve)을 알려 주세요.');
      }
      if (op === 'snooze') {
        const minutes = typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : 60;
        const snoozedUntil = await this.attentionStore.snooze(id, minutes, itemAt, this.now());
        void this.o.audit?.('devstudio.attention', id, { op, minutes }).catch(() => undefined);
        return { id, op, snoozedUntil };
      }
      if (op === 'unsnooze') {
        const cleared = await this.attentionStore.unsnooze(id);
        void this.o.audit?.('devstudio.attention', id, { op }).catch(() => undefined);
        return { id, op, cleared };
      }
      await this.attentionStore.dismiss(id, itemAt, this.now());
      let resolved = false;
      const target = parseAttentionTarget(id);
      // `dismiss` closes a stuck item as `'stopped'` (never misreporting a blocked pipeline as `'done'` in audit/reports),
      // while explicit `resolve` marks it `'done'`. Both clear `needs_owner` in one action for existing app clients.
      const targetStatus: 'done' | 'stopped' = op === 'resolve' ? 'done' : 'stopped';
      const targetDetail = op === 'resolve' ? '확인 완료로 닫았어요.' : '알림에서 닫았어요.';
      const targetReason = op === 'resolve' ? 'attention_resolve' : 'attention_dismiss';
      if (target.kind === 'collab_blocked') {
        const canonicalSid = this.canonicalSessionId(target.sessionId);
        if (canonicalSid !== target.sessionId) {
          await this.attentionStore.dismiss(`collab_blocked:${canonicalSid}`, itemAt, this.now());
        }
        const [collabResolved, bwRes] = await Promise.all([
          this.resolveCollabNeedsOwner(canonicalSid, {
            status: targetStatus,
            includeApproval: false,
            detail: targetDetail,
            reason: targetReason,
          }),
          this.botWorkResolver?.({
            sessionId: canonicalSid,
            reason: targetReason,
            status: targetStatus,
            detail: targetDetail,
          }).catch(() => undefined),
        ]);
        resolved = collabResolved || Boolean(bwRes?.resolved);
      } else if (target.kind === 'bot_work' && (target.phase === 'needs_owner' || op === 'resolve')) {
        const includeWaiting = target.phase === 'waiting_owner';
        // Closing a `waiting_owner` item from Attention never merges the PR — record `'stopped'` rather than `'done'`
        // so audit logs and reports never misreport an unmerged PR as completed.
        const workStatus: 'done' | 'stopped' = includeWaiting ? 'stopped' : targetStatus;
        const workDetail = includeWaiting ? '알림에서 머지 대기 항목을 닫았어요.' : targetDetail;
        const bwRes = await this.botWorkResolver?.({
          workId: target.workId,
          reason: targetReason,
          status: workStatus,
          detail: workDetail,
          includeWaiting,
        }).catch(() => undefined);
        const matchedWork = Boolean(bwRes?.resolved);
        const fallbackSid = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        // Never fall back to `body.sessionId` to cancel a live approval card when a stale `waiting_owner` workId did not match.
        const rawSid = matchedWork
          ? (bwRes?.sessionId || fallbackSid)
          : (!includeWaiting ? fallbackSid : '');
        const sid = rawSid ? this.canonicalSessionId(rawSid) : '';
        let collabResolved = false;
        if (sid) {
          await this.attentionStore.dismiss(`collab_blocked:${sid}`, itemAt, this.now());
          collabResolved = await this.resolveCollabNeedsOwner(sid, {
            status: workStatus,
            includeApproval: includeWaiting && matchedWork,
            detail: workDetail,
            reason: targetReason,
          });
        }
        resolved = matchedWork || collabResolved;
      }
      void this.o.audit?.('devstudio.attention', id, { op, resolved }).catch(() => undefined);
      return { id, op, resolved };
    }
    if (action === 'message') return this.message(body);
    const key = action === 'fork' ? 'parentId' : 'sessionId';
    const gid = typeof body[key] === 'string' ? body[key] as string : '';
    if (!gid) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
    let effectiveBody = body;
    if (this.o.codexConfigured === false) {
      if (action === 'warm') {
        try {
          const d = await this.detail(gid, { limit: 1, peek: true });
          // Never spawn codex app-server on a remote node when hub disabled Codex, while keeping warm non-fatal for viewing old transcripts.
          if (d && resolveDevModel(d.model).vendor === 'codex') return { warmed: false };
        } catch (e) {
          return (e as { code?: string }).code === 'host_offline'
            ? { warmed: false, offline: true }
            : { warmed: false };
        }
      } else {
        const queueOp = action === 'queue' ? trimStr(body.op) : '';
        const subDecision = action === 'subsession' ? trimStr(body.decision) : '';
        const hasExplicitModel = trimStr(body.model).length > 0;
        const hasExplicitSendTarget = hasExplicitModel
          || (Array.isArray(body.targets) && body.targets.some((x) => trimStr(x).length > 0))
          || (typeof body.prompt === 'string' && parseMentions(body.prompt, []).targets.length > 0)
          || (body.collab !== undefined && body.collab !== null);
        const needsSessionModelCheck = (action === 'send' && !hasExplicitSendTarget)
          || (action === 'fork' && !hasExplicitModel)
          || action === 'resume'
          || (action === 'applyReview' && trimStr(body.executorModel).length === 0)
          || (action === 'subsession' && subDecision === 'create' && !hasExplicitModel)
          || (action === 'queue' && (queueOp === 'now' || queueOp === 'edit'))
          || action === 'gitFixChecks'
          || (action === 'gitCommit' && body.fixWithAi === true);
        if (needsSessionModelCheck) {
          // Fail closed on transient lookup errors (502/503/timeout); a genuine 404 (`null`) falls through to backend 404.
          const d = await this.detail(gid, { limit: action === 'subsession' ? 12 : 1, peek: true });
          if (action === 'queue' && (queueOp === 'now' || queueOp === 'edit')) {
            if (d) {
              const queue = d.queue ?? [];
              const qid = trimStr(body.id);
              const item = queue.find((x) => x.id === qid);
              const candidateModels = queuedItemModels(
                item,
                d.model,
                queueOp === 'edit' && typeof body.text === 'string' ? body.text : undefined,
              );
              if (queueOp === 'edit' && queue[0] && queue[0].id !== qid && !queue[0].error) {
                candidateModels.push(...queuedItemModels(queue[0], d.model));
              }
              if (candidateModels.some((m) => resolveDevModel(m).vendor === 'codex')) {
                throw appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).');
              }
            }
          } else {
            let effectiveModel = d?.model;
            const proposalId = trimStr(body.proposalId);
            if (action === 'subsession' && proposalId && d) {
              for (const t of d.turns) {
                const p = t.proposals?.find((x) => x.id === proposalId);
                if (p?.model) { effectiveModel = p.model; break; }
              }
            }
            if (effectiveModel && resolveDevModel(effectiveModel).vendor === 'codex') {
              if (action === 'gitCommit') {
                // Allow git commit itself to proceed on a Codex session while disabling automatic Codex hook-fix.
                effectiveBody = { ...body, fixWithAi: false };
              } else {
                throw appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).');
              }
            }
          }
        }
      }
    }
    const r = this.route(gid);
    if (
      this.remote(r.host)
      && this.projectStore
      && !this.projectSyncUnsupported.has(r.host)
      && (action === 'send' || action === 'instructions' || action === 'fork')
    ) {
      const rev = await this.projectStore.peekRevision().catch(() => this.projectStore!.revision);
      if (this.shouldSyncProjects(r.host, rev)) {
        await this.syncProjectsBounded(r.host);
      }
    }
    const canonicalId = this.toGlobal(r.host, r.id);
    const images = await this.mapImages(effectiveBody.images, r.host);
    const runAction = async (): Promise<Record<string, unknown>> => {
      const projectRevBefore = action === 'delete' ? this.projectStore?.revision : undefined;
      const actionRes = await this.guarded(r.host, () => r.backend.act(action, { ...effectiveBody, [key]: r.id, ...(images ? { images } : {}) }));
      if (action === 'delete') {
        this.invalidateHostList(r.host);
        if (this.projectStore) {
          const candidates = [canonicalId, ...(r.host === this.o.local.hostId ? [`${r.host}/${r.id}`] : [])];
          const clearedIds = await this.projectStore.clearMainSessionFor(candidates, null, { host: r.host }).catch(() => [] as string[]);
          if (clearedIds.length || this.projectStore.revision !== projectRevBefore) {
            void this.syncProjectsToAllNodes().catch(() => undefined);
          }
        }
      }
      return actionRes;
    };
    let res: Record<string, unknown>;
    try {
      res = action === 'delete'
        ? await this.withSessionProjectLock(canonicalId, runAction)
        : await runAction();
    } catch (e) {
      if (action === 'warm' && (e as { code?: string }).code === 'host_offline') {
        return { warmed: false, offline: true };
      }
      throw e;
    }
    if (action === 'stop') {
      this.invalidateHostList(r.host);
      await this.botWorkResolver?.({
        sessionId: canonicalId,
        reason: 'session_stopped',
        status: 'stopped',
        detail: '세션이 중지되어 확인 필요 상태를 정리했어요.',
        includeWaiting: true,
      }).catch(() => undefined);
    } else if (action === 'delete') {
      this.invalidateHostList(r.host);
      this.browserLive?.dropDevSessionPending(canonicalId);
      void this._ciWakeWatcher?.clearSession(canonicalId).catch(() => undefined);
      await this.botWorkResolver?.({
        sessionId: canonicalId,
        reason: 'session_deleted',
        status: 'stopped',
        detail: '세션이 삭제되어 확인 필요 상태를 정리했어요.',
        includeWaiting: true,
      }).catch(() => undefined);
    } else if (action === 'clearContext') {
      this.invalidateHostList(r.host);
      // Preserve `waiting_owner` merge-approval work: clearContext only resets CLI conversation context.
      await this.botWorkResolver?.({
        sessionId: canonicalId,
        reason: 'clear_context',
        status: 'stopped',
        detail: '새 대화를 시작해 확인 필요 상태를 정리했어요.',
      }).catch(() => undefined);
    } else if (action === 'resume' && body.automated === true) {
      this.invalidateHostList(r.host);
    } else if (action === 'setAutoOrchestrate') {
      this.invalidateHostList(r.host);
    } else if (
      (action === 'send' && (body.collab === undefined || body.collab === null) && !res.queued)
      || action === 'review' || action === 'applyReview' || action === 'resume'
    ) {
      this.invalidateHostList(r.host);
      await this.botWorkResolver?.({
        sessionId: canonicalId,
        reason: 'new_turn',
        status: 'done',
        detail: '세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.',
      }).catch(() => undefined);
    }
    const out = this.globalResult(r.host, res);
    this.auditRemote(r.host, action, typeof out.sessionId === 'string' ? out.sessionId : gid, body);
    return out;
  }

  private async titleOf(globalId: string): Promise<string> {
    const known = this.titles.get(globalId);
    if (known) return known;
    try {
      const d = await this.detail(globalId, { limit: 1, peek: true });
      if (d) { this.titles.set(globalId, d.title); return d.title; }
    } catch { /* fall through */ }
    return '다른 세션';
  }

  /**
   * A child session report relayed from a devnode (parent on the hub or another host). Routes to the parent's host,
   * where LocalDevService records the message and enqueues the wake (deduped by `reportId`).
   */
  async deliverChildReport(payload: DevChildReportPayload & { host?: string }): Promise<boolean> {
    const parentId = typeof payload.parentId === 'string' ? payload.parentId.trim() : '';
    const childId = typeof payload.childId === 'string' ? payload.childId.trim() : '';
    const reportId = typeof payload.reportId === 'string' ? payload.reportId.trim() : '';
    const wakeText = typeof payload.wakeText === 'string' ? payload.wakeText.trim().slice(0, 8000) : '';
    const messageText = typeof payload.messageText === 'string' ? payload.messageText.trim().slice(0, 8000) : '';
    if (!parentId || !childId || !reportId || !wakeText) return false;
    let target: { backend: DevBackend; host: HostId; id: string };
    try { target = this.route(parentId); } catch { return false; }
    const res = await this.guarded(target.host, () => target.backend.act('childReport', {
      parentId: target.id,
      childId,
      childTitle: typeof payload.childTitle === 'string' && payload.childTitle.trim() ? payload.childTitle.trim().slice(0, 200) : childId,
      ...(typeof payload.childBranch === 'string' && payload.childBranch ? { childBranch: payload.childBranch.slice(0, 200) } : {}),
      childHost: typeof payload.childHost === 'string' && payload.childHost ? payload.childHost : (payload.host ?? target.host),
      reportId: reportId.slice(0, 240),
      messageText,
      wakeText,
      ...(typeof payload.to === 'string' && payload.to ? { to: payload.to.slice(0, 200) } : {}),
      ...(payload.update === true ? { update: true } : {}),
    }));
    return res.delivered === true;
  }

  /**
   * Registers a PR CI completion wait (`wait_for_ci` MCP tool or turn-end auto-detection) for a hub-local or
   * devnode-hosted session. Persisted in `ci-waits.json` and exposed via `DevSessionSummary.ciWaits`.
   */
  async registerCiWait(sessionId: string, req: DevWaitForCiRequest): Promise<DevWaitForCiResult> {
    if (!this._ciWakeWatcher) {
      return { ok: false, message: '이 허브에는 CI 완료 워처가 설정되지 않았어요.' };
    }
    const rawSid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!rawSid) {
      return { ok: false, message: '유효한 세션 ID가 필요해요.' };
    }
    let canonicalId: string;
    try {
      const r = this.route(rawSid);
      canonicalId = this.toGlobal(r.host, r.id);
    } catch {
      return { ok: false, message: '세션 호스트를 찾을 수 없어요.' };
    }
    let parsed: { prNumber: number; repo?: string; prUrl?: string };
    try {
      parsed = parsePrInput(req.pr, req.repo);
    } catch (e) {
      return { ok: false, message: (e as Error)?.message || 'PR 정보를 확인해 주세요.' };
    }
    const repo = parsed.repo ?? parseGithubRepoSlug(req.repoRemote);
    if (!repo) {
      return { ok: false, message: 'GitHub 저장소(owner/name)를 알 수 없어요. repo 인자나 전체 PR URL을 함께 넘겨 주세요.' };
    }
    try {
      const { wait, duplicate, suppressed } = await this._ciWakeWatcher.register({
        sessionId: canonicalId,
        prNumber: parsed.prNumber,
        repo,
        ...(parsed.prUrl ? { prUrl: parsed.prUrl } : {}),
        ...(req.note ? { note: req.note } : {}),
        ...(req.source ? { source: req.source } : {}),
        ...(req.model ? { to: req.model } : {}),
      });
      if (suppressed || !wait) {
        return { ok: false, message: `PR #${parsed.prNumber} (${repo})는 방금 깨우기를 보낸 상태라 자동 재등록을 건너뛰었어요.` };
      }
      const summary = {
        id: wait.id,
        prNumber: wait.prNumber,
        repo: wait.repo,
        ...(wait.prUrl ? { prUrl: wait.prUrl } : {}),
        ...(wait.note ? { note: wait.note } : {}),
        registeredAt: wait.registeredAt,
        source: wait.source,
        ...(wait.lastState ? { lastState: wait.lastState } : {}),
        ...(wait.lastCheckedAt ? { lastCheckedAt: wait.lastCheckedAt } : {}),
      };
      const message = duplicate
        ? `PR #${wait.prNumber} (${wait.repo}) CI 완료 대기가 이미 등록되어 있어요${wait.note ? ` (${wait.note})` : ''}. 체크가 끝나면 이 세션을 자동으로 깨워 드릴게요.`
        : `PR #${wait.prNumber} (${wait.repo}) CI 완료 대기를 등록했어요${wait.note ? ` (${wait.note})` : ''}. 체크가 끝나면 이 세션을 자동으로 깨워 드릴게요. 이제 턴을 마치고 기다려도 됩니다.`;
      return { ok: true, wait: summary, duplicate, message };
    } catch (e) {
      return { ok: false, message: (e as Error)?.message || 'CI 완료 대기를 등록하지 못했어요.' };
    }
  }

  /**
   * Routes a CI completion/timeout wake to a session on any host (server or devnode) through the durable
   * `childReport` / `SubsessionDesk.deliverChildReport` wake path (starts turn if idle, queues if busy, deduped).
   */
  async deliverCiWake(globalSessionId: string, payload: CiWakeSessionPayload): Promise<boolean> {
    const target = this.route(globalSessionId);
    const res = await this.guarded(target.host, () => target.backend.act('childReport', {
      parentId: target.id,
      childId: 'ci-wake',
      childTitle: 'CI 워처',
      childHost: this.o.local.hostId,
      reportId: payload.wakeId.slice(0, 240),
      messageText: payload.messageText.slice(0, 8000),
      wakeText: payload.wakeText.slice(0, 8000),
      ...(payload.to ? { to: payload.to.slice(0, 200) } : {}),
      update: true,
    }));
    return res.delivered === true;
  }

  /** `message {toSessionId, text, fromSessionId?, run?}` across hosts. */
  async message(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const to = typeof body.toSessionId === 'string' ? body.toSessionId : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const fromId = typeof body.fromSessionId === 'string' && body.fromSessionId ? body.fromSessionId : '';
    const fromTitle = !fromId && typeof body.fromTitle === 'string' ? body.fromTitle.trim().slice(0, 80) : '';
    if (!to || !text.trim()) throw appError(400, 'invalid_input', '받는 세션과 메시지를 확인해 주세요.');
    if (this.o.codexConfigured === false && body.run === true) {
      // Fail closed on transient lookup errors so remote Codex sessions cannot be triggered on timeout/502.
      const d = await this.detail(to, { limit: 1, peek: true });
      if (d && resolveDevModel(d.model).vendor === 'codex') {
        throw appError(400, 'codex_disabled', 'Codex가 꺼져 있어요(config.json의 codex.enabled: false).');
      }
    }
    const target = this.route(to);
    let from: { sessionId: string; title: string; host: HostId } | undefined;
    if (fromId) {
      const src = this.route(fromId);
      from = { sessionId: fromId, title: await this.titleOf(fromId), host: src.host };
    } else if (fromTitle) {
      from = { sessionId: '', title: fromTitle, host: target.host };
    }
    // `from.sessionId` travels as the global id; a node only shortens ids of its own host (globalTurn)
    const fromForTarget = from && from.sessionId && from.host === target.host ? { ...from, sessionId: this.route(from.sessionId).id } : from;
    const res = await this.guarded(target.host, () => target.backend.act('message', {
      toSessionId: target.id, text, run: body.run === true, ...(fromForTarget ? { from: fromForTarget } : {}),
    }));
    // Only owner-sent messages (no `fromSessionId` / `fromTitle`) count as owner activity clearing `needs_owner`.
    if (body.run === true && res.running === true && !fromId && !fromTitle) {
      this.invalidateHostList(target.host);
      await this.botWorkResolver?.({
        sessionId: this.toGlobal(target.host, target.id),
        reason: 'new_turn',
        status: 'done',
        detail: '세션에 새 대화가 이어져 확인 필요 상태를 정리했어요.',
      }).catch(() => undefined);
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

  /** Waits for the target session to go idle, then posts its answer back to the sender session as a message turn. */
  private async relayReply(toId: string, fromId: string, sentAt: string): Promise<void> {
    const poll = this.o.replyPollMs ?? 2500;
    const deadline = Date.now() + (this.o.replyTimeoutMs ?? 30 * 60_000);
    let answer: DevTurn | undefined;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, poll));
      // peek: no unread reset, no git snapshot every poll
      const d = await this.detail(toId, { limit: 6, peek: true }).catch(() => null);
      if (!d) continue;
      if (d.status !== 'idle') continue;
      answer = [...d.turns].reverse().find((t) => t.role === 'assistant' && t.at >= sentAt);
      break;
    }
    if (!answer?.text) return;
    const target = this.route(toId);
    const sender = this.route(fromId);
    const title = await this.titleOf(toId);
    await this.guarded(sender.host, () => sender.backend.act('message', {
      toSessionId: sender.id,
      text: answer!.text.slice(0, 8000),
      from: { sessionId: target.host === sender.host ? target.id : toId, title, host: target.host },
    }));
  }

  // ---- collaboration: the owner approval card ----

  setCardPoster(post: ApprovalCardPoster | undefined): void {
    this.cardPoster = post;
  }

  /**
   * Emits an approval card event for every ship pipeline (any host) that waits for one, then tells its host the card is out.
   */
  async sweepApprovals(): Promise<number> {
    if (this.sweeping) return this.sweeping;
    const run = (async () => {
      const post = this.cardPoster;
      if (!post) return 0;
      let n = 0;
      const hosts: { id: HostId; label: string; backend: DevBackend }[] = [
        { id: this.o.local.hostId, label: this.o.localLabel ?? DEFAULT_LOCAL_LABEL(), backend: this.o.local },
        ...[...this.nodes.values()].filter((x) => this.state.get(x.id)?.online !== false || Date.now() - (this.state.get(x.id)?.checkedAt ?? 0) >= OFFLINE_RETRY_MS),
      ];
      for (const h of hosts) {
        let pending: PendingApproval[] = [];
        try {
          const res = await h.backend.act('collabPending', {});
          pending = Array.isArray(res.pending) ? res.pending as PendingApproval[] : [];
        } catch { continue; }
        for (const p of pending) {
          if (!/^[0-9a-f]{24}$/.test(p.token) || typeof p.sessionId !== 'string') continue;
          const cardId = `dsc:${h.id}:${p.token}`;
          if (!this.carded.has(cardId)) {
            try {
              const globalSessionId = this.toGlobal(h.id, p.sessionId);
              await post(collabApprovalEvent(h.id, p, globalSessionId, this.remote(h.id) ? h.label : undefined));
            } catch (e) {
              console.error(`[dev-studio] approval card not posted: ${(e as Error)?.message ?? e}`);
              continue;
            }
            this.carded.add(cardId);
            if (this.carded.size > 2000) this.carded.delete(this.carded.values().next().value as string);
            n++;
            void this.o.audit?.('devstudio.collab.card', this.toGlobal(h.id, p.sessionId), { host: h.id, prNumber: p.prNumber }).catch(() => undefined);
          }
          await h.backend.act('collabCardPosted', { sessionId: p.sessionId, token: p.token, cardId }).catch(() => undefined);
        }
      }
      return n;
    })().finally(() => { this.sweeping = undefined; });
    this.sweeping = run;
    return run;
  }

  /** Sweeps every `ms` (unref'd); returns the stop function. */
  startApprovalSweep(ms = 15_000): () => void {
    const t = setInterval(() => { void this.sweepApprovals().catch(() => undefined); }, ms);
    t.unref?.();
    return () => clearInterval(t);
  }

  /** Resolves a pending collab approval card (`dsc:<host>:<token>:merge|hold` or explicit parameters). */
  async decideCollabApproval(host: HostId, token: string, decision: 'merge' | 'hold'): Promise<ApprovalDecisionResult> {
    let res: Record<string, unknown>;
    try {
      res = await this.guarded(host, () => this.backendOf(host).act('collabDecide', { token, decision }));
    } catch (e) {
      const code = (e as { code?: string }).code;
      return {
        ok: false,
        retry: true,
        text: code === 'host_offline' ? '호스트가 오프라인이라 지금은 처리할 수 없어요. 연결되면 다시 시도해 주세요.' : '처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.',
      };
    }
    const text = typeof res.text === 'string' ? res.text : (res.ok ? '처리했어요.' : '처리하지 못했어요.');
    if (res.retry === true) {
      return { ok: false, retry: true, text };
    }
    const sessionId = typeof res.sessionId === 'string' ? this.toGlobal(host, res.sessionId) : undefined;
    void this.o.audit?.('devstudio.collab.answer', sessionId ?? `${host}:${token.slice(0, 6)}`, { host, decision, ok: res.ok === true }).catch(() => undefined);
    return { ok: res.ok === true, text, ...(sessionId ? { sessionId } : {}) };
  }

  // ---- streams ----

  subscribe(globalId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void, onEnd?: () => void): () => void {
    const r = this.route(globalId);
    return r.backend.subscribe(r.id, afterSeq, (e) => onEvent(this.globalEvent(r.host, e)), onEnd);
  }

  private withSessionProjectLock<T>(canonicalId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionProjectLocks.get(canonicalId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.sessionProjectLocks.set(canonicalId, tail);
    void tail.finally(() => {
      if (this.sessionProjectLocks.get(canonicalId) === tail) {
        this.sessionProjectLocks.delete(canonicalId);
      }
    });
    return run;
  }

  /** Acquires per-session project locks in sorted canonical order to avoid deadlocks across multi-session batches. */
  private withSessionProjectLocks<T>(canonicalIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(canonicalIds)].sort();
    if (!sorted.length) return fn();
    const acquire = (idx: number): Promise<T> => {
      if (idx >= sorted.length) return fn();
      return this.withSessionProjectLock(sorted[idx]!, () => acquire(idx + 1));
    };
    return acquire(0);
  }

  private buildMainIdSet(projects: readonly DevStudioProject[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const p of projects) {
      if (p.mainSessionId) ids.add(this.canonicalSessionId(p.mainSessionId));
    }
    return ids;
  }

  private async mainIdSet(): Promise<ReadonlySet<string> | undefined> {
    if (!this.projectStore) return undefined;
    const rev = await this.projectStore.peekRevision().catch(() => -1);
    if (rev >= 0 && this.hubRevMainIdsCache?.rev === rev) return this.hubRevMainIdsCache.ids;
    let snap: { projects: DevStudioProject[]; revision: number };
    try {
      snap = await this.projectStore.snapshot();
    } catch {
      return undefined;
    }
    const ids = this.buildMainIdSet(snap.projects);
    this.hubRevMainIdsCache = { rev: snap.revision, ids };
    return ids;
  }

  private cachedMainSessionIds(): ReadonlySet<string> | undefined {
    const projects = this.projectStore?.cachedProjects();
    if (!projects) {
      this.hubMainIdsCache = undefined;
      return undefined;
    }
    if (this.hubMainIdsCache?.projects === projects) return this.hubMainIdsCache.ids;
    const ids = this.buildMainIdSet(projects);
    this.hubMainIdsCache = { projects, ids };
    return ids;
  }

  private reconcileProjectMain<T extends DevSessionSummary>(s: T, mainIds?: ReadonlySet<string>): T {
    const ids = mainIds ?? this.cachedMainSessionIds();
    if (!ids) return s;
    const isMain = ids.has(s.id);
    if (isMain) return s.projectMain ? s : { ...s, projectMain: true as const };
    if (!s.projectMain) return s;
    const { projectMain: _drop, ...rest } = s;
    return rest as T;
  }

  /** Best-effort live SSE summary push after hub-level `projectMain` state changes. */
  private async emitHubSummary(globalId: string): Promise<void> {
    if (!this.summaryForwarders.size) return;
    let r: { backend: DevBackend; host: HostId; id: string };
    try {
      r = this.route(globalId);
    } catch {
      return;
    }
    const detail = await this.guarded(r.host, () => r.backend.detail(r.id, { limit: 1, peek: true })).catch(() => null);
    if (!detail) return;
    const {
      turns: _turns,
      firstIndex: _firstIndex,
      hasMore: _hasMore,
      gitStatus: _gitStatus,
      gitDiffStat: _gitDiffStat,
      gitDiff: _gitDiff,
      subagents: _subagents,
      streamSeq: _streamSeq,
      attach: _attach,
      plugins: _plugins,
      ...summary
    } = detail;
    for (const forward of [...this.summaryForwarders]) {
      try { forward(r.host, summary); } catch { /* listener errors never break hub */ }
    }
  }

  /**
   * One node's summary stream ending ends the merged stream (the app reconnects and gets all hosts again).
   * Headless sessions are omitted by default; pass `{ headless: true }` to include them (e.g. `dev/stream?headless=1`).
   * If a session was exposed as visible (on this subscription, or earlier via `list()` / `detail()` before an SSE
   * (re)connect) and later transitions to headless (e.g. `agy -p` finishing its first turn), one final summary with
   * `headless: true` is forwarded per subscription so clients drop/idle the row instead of staying stuck on "running".
   */
  subscribeSummaries(onSummary: (s: DevSessionSummary) => void, onEnd?: () => void, opts?: { headless?: boolean }): () => void {
    const includeHeadless = opts?.headless === true;
    const seenVisible = includeHeadless ? null : new Set<string>(this.exposedVisible);
    if (seenVisible) this.summarySeenSets.add(seenVisible);
    if (this.projectStore && !this.projectStore.cachedProjects()) {
      void this.projectStore.read().catch(() => undefined);
    }
    const emitGlobal = (raw: DevSessionSummary) => {
      const global = this.reconcileProjectMain(raw);
      if (isHeadlessSummary(global)) {
        // Drop from hub-wide exposedVisible regardless of subscriber mode so future non-headless
        // subscriptions never inherit a session that transitioned while only `{ headless: true }`
        // subscribers were attached; already-open non-headless subscriptions still deliver their
        // single transition event via their own `seenVisible`.
        this.exposedVisible.delete(global.id);
        if (!includeHeadless) {
          if (!seenVisible!.delete(global.id)) return;
          // Emit `status: 'idle'` and clear `waiting` alongside `headless: true` so older clients that do
          // not yet drop `headless: true` rows still clear stuck "running"/waiting indicators until refresh.
          onSummary({ ...global, headless: true, status: 'idle', waiting: undefined });
          return;
        }
      } else if (!includeHeadless) {
        this.recordExposedVisible(global.id);
      }
      if (global.source === 'studio') {
        const prev = this.lastStudioStatus.get(global.id);
        this.lastStudioStatus.set(global.id, global.status);
        // Only bust usage cache when an active turn actually finishes (running -> idle/error), not on idle metadata edits.
        if (prev === 'running' && (global.status === 'idle' || global.status === 'error')) {
          this.invalidateUsageCache();
        }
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
    const offs = [
      this.o.local.subscribeSummaries((s) => forward(this.o.local.hostId, s), handleEnd),
      ...[...this.nodes.values()].map((n) => n.backend.subscribeSummaries((s) => forward(n.id, s), handleEnd)),
    ];
    return () => { cleanup(); for (const off of offs) off(); };
  }

  private static isNewerReading(next: DevRateLimitReading, prev: DevRateLimitReading | undefined): boolean {
    if (!prev) return true;
    const nextMs = Date.parse(next.at);
    const prevMs = Date.parse(prev.at);
    if (Number.isFinite(nextMs) && Number.isFinite(prevMs)) return nextMs > prevMs;
    return next.at > prev.at;
  }

  private static normalizeRateLimit(host: HostId, r: DevRateLimitReading): DevRateLimitReading {
    if (!isOpenCodeStatsReading(r)) return r;
    // Stamp hub-registered node ID onto opencode-stats readings so `ev.host` and `raw.host` always align across devnodes.
    return { ...r, raw: { ...(r.raw as Record<string, unknown>), host } };
  }

  private static rateLimitKey(r: DevRateLimitReading): string {
    return devRateLimitKey(r, { perHost: true });
  }

  /**
   * Latest cached rate-limit readings across local and all remote devnodes.
   * Remote Codex readings are persisted to hub `usage_snapshots` when SSE clients connect/stream or `usage()` runs
   * (including periodic resilience `devUsage` ticks when the app is closed, avoiding an extra hub polling timer).
   */
  latestRateLimits(): DevRateLimitReading[] {
    const mergeFrom = (host: HostId, readings: DevRateLimitReading[] | undefined) => {
      for (const r of readings ?? []) {
        if (this.o.codexConfigured === false && r.vendor === 'codex') continue;
        const nr = DevHub.normalizeRateLimit(host, r);
        const key = DevHub.rateLimitKey(nr);
        const prev = this.latestRateLimitMap.get(key);
        if (DevHub.isNewerReading(nr, prev)) {
          this.latestRateLimitMap.set(key, nr);
          this.invalidateUsageCache();
        }
        this.emitPersistedRateLimit(host, nr);
      }
    };
    mergeFrom(this.o.local.hostId, this.o.local.latestRateLimits?.());
    for (const n of this.nodes.values()) mergeFrom(n.id, n.backend.latestRateLimits?.());
    const all = [...this.latestRateLimitMap.values()];
    return this.o.codexConfigured === false ? all.filter((r) => r.vendor !== 'codex') : all;
  }

  /** Subscribes to live rate-limit updates from local + all remote dev nodes. */
  subscribeRateLimits(onReading: (r: DevRateLimitReading) => void, onEnd?: () => void): () => void {
    const forward = (host: HostId, r: DevRateLimitReading) => {
      if (this.o.codexConfigured === false && r.vendor === 'codex') return;
      const nr = DevHub.normalizeRateLimit(host, r);
      const key = DevHub.rateLimitKey(nr);
      const prev = this.latestRateLimitMap.get(key);
      if (DevHub.isNewerReading(nr, prev)) {
        this.latestRateLimitMap.set(key, nr);
        this.invalidateUsageCache();
      }
      this.emitPersistedRateLimit(host, nr);
      onReading(nr);
    };
    const offs: (() => void)[] = [];
    if (this.o.local.subscribeRateLimits) {
      offs.push(this.o.local.subscribeRateLimits((r) => forward(this.o.local.hostId, r), onEnd));
    }
    for (const n of this.nodes.values()) {
      if (n.backend.subscribeRateLimits) {
        offs.push(n.backend.subscribeRateLimits((r) => forward(n.id, r), onEnd));
      }
    }
    return () => { for (const off of offs) off(); };
  }

  // ---- files / previews ----

  attachPut(bytes: Buffer, contentType: string, name: string) {
    return this.o.local.attachPut(bytes, contentType, name);
  }

  attachGet(host: HostId | undefined, id: string) {
    const h = host ?? this.o.local.hostId;
    return this.guarded(h, () => this.backendOf(h).attachGet(id));
  }

  async preview(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }> {
    const all = await Promise.all([
      this.o.local.preview().catch(() => ({ simulators: [], web: [] })),
      ...[...this.nodes.values()].map((n) => (this.state.get(n.id)?.online === false
        ? Promise.resolve({ simulators: [], web: [] })
        : n.backend.preview().then((p) => ({
          simulators: p.simulators.map((s) => ({ ...s, host: n.id })),
          web: p.web.map((w) => ({ ...w, host: n.id, url: `dev/web/${n.id}/${w.port}/` })),
        })).catch(() => ({ simulators: [], web: [] })))),
    ]);
    return { simulators: all.flatMap((a) => a.simulators), web: all.flatMap((a) => a.web) };
  }

  simShot(host: HostId, udid: string): Promise<Buffer> {
    return this.guarded(host, () => this.backendOf(host).simShot(udid));
  }

  simOpen(host: HostId, udid: string, url: string): Promise<void> {
    return this.guarded(host, () => this.backendOf(host).simOpen(udid, url));
  }

  web(host: HostId, req: ProxyRequest, prefix: string): Promise<ProxyResponse> {
    return this.guarded(host, () => this.backendOf(host).web(req, prefix));
  }

  /** Drops the short-TTL multi-host usage cache (e.g. after a new turn or manual refresh). */
  invalidateUsageCache(): void {
    this.usageCacheGen += 1;
    this.usageCache = undefined;
    this.usageInflight = undefined;
  }

  /** Merges Dev Studio token/cost usage events and live rate-limit readings across local + all online dev nodes. */
  async usage(opts: { since: Date; until: Date; fresh?: boolean }): Promise<DevUsageBatch> {
    const sinceMs = opts.since.getTime();
    const untilMs = opts.until.getTime();
    const nowMs = Date.now();
    const covers = (c: { sinceMs: number; untilMs: number }) =>
      c.sinceMs <= sinceMs && Math.abs(c.untilMs - untilMs) <= 60_000;
    const filterBatch = (b: DevUsageBatch): DevUsageBatch => ({
      events: b.events.filter((ev) => {
        const ms = Date.parse(ev.at);
        return !Number.isFinite(ms) || (ms >= sinceMs && ms <= untilMs);
      }),
      rateLimits: [...b.rateLimits],
    });
    if (!opts.fresh && this.usageCache && nowMs - this.usageCache.at < USAGE_CACHE_TTL_MS && covers(this.usageCache)) {
      return filterBatch(this.usageCache.batch);
    }
    if (!opts.fresh && this.usageInflight && this.usageInflight.gen === this.usageCacheGen && covers(this.usageInflight)) {
      return filterBatch(await this.usageInflight.promise);
    }
    if (opts.fresh) {
      // Clear stale cache/inflight immediately so sliding-window fresh reads replace cache cleanly and concurrent callers coalesce.
      this.invalidateUsageCache();
    }
    const gen = this.usageCacheGen;

    const run = (async (): Promise<DevUsageBatch> => {
      const fetchHost = async (host: HostId, backend: DevBackend): Promise<{ host: HostId; batch: DevUsageBatch }> => {
        if (!backend.usage) return { host, batch: { events: [], rateLimits: [] } };
        const raw = await backend.usage({ since: opts.since, until: opts.until }).catch((): DevUsageBatch => ({ events: [], rateLimits: [] }));
        return {
          host,
          batch: {
            events: raw.events.map((ev) => ({
              ...ev,
              host,
              sessionId: this.toGlobal(host, ev.sessionId),
            })),
            rateLimits: raw.rateLimits.map((rl) => DevHub.normalizeRateLimit(host, rl)),
          },
        };
      };
      const hostBatches = await Promise.all([
        fetchHost(this.o.local.hostId, this.o.local),
        ...[...this.nodes.values()].map((n) => (this.state.get(n.id)?.online === false
          ? Promise.resolve({ host: n.id, batch: { events: [], rateLimits: [] } as DevUsageBatch })
          : fetchHost(n.id, n.backend))),
      ]);
      const events = attributeDevUsageEvents(
        hostBatches.flatMap((b) => b.batch.events).sort((a, b) => a.at.localeCompare(b.at)),
        this.botWorksSource?.() ?? [],
      );
      // Keep newest rate-limit reading per vendor:account (and per host for opencode-stats) across hosts
      const rlMap = new Map<string, DevUsageBatch['rateLimits'][number]>();
      for (const { host, batch: b } of hostBatches) {
        for (const rl of b.rateLimits) {
          if (this.o.codexConfigured === false && rl.vendor === 'codex') continue;
          const key = DevHub.rateLimitKey(rl);
          const prev = rlMap.get(key);
          if (DevHub.isNewerReading(rl, prev)) rlMap.set(key, rl);
          const cached = this.latestRateLimitMap.get(key);
          if (DevHub.isNewerReading(rl, cached)) {
            this.latestRateLimitMap.set(key, rl);
          }
          this.emitPersistedRateLimit(host, rl);
        }
      }
      // Also include newest cached SSE readings from any host in case a devnode emitted a probe right before this call.
      for (const rl of this.latestRateLimitMap.values()) {
        if (this.o.codexConfigured === false && rl.vendor === 'codex') continue;
        const key = DevHub.rateLimitKey(rl);
        const prev = rlMap.get(key);
        if (DevHub.isNewerReading(rl, prev)) rlMap.set(key, rl);
      }
      const batch: DevUsageBatch = { events, rateLimits: [...rlMap.values()] };
      // Only write cache if no invalidation / fresher request superseded us, and don't clobber a broader still-valid entry.
      const doneAt = Date.now();
      const existingValid = this.usageCache && doneAt - this.usageCache.at < USAGE_CACHE_TTL_MS;
      const existingBroader = existingValid && this.usageCache!.sinceMs < sinceMs && Math.abs(this.usageCache!.untilMs - untilMs) <= 60_000;
      if (gen === this.usageCacheGen && !existingBroader) {
        this.usageCache = { at: doneAt, sinceMs, untilMs, batch };
      }
      return batch;
    })();
    const entry = { sinceMs, untilMs, gen, promise: run };
    this.usageInflight = entry;
    try {
      return await run;
    } finally {
      if (this.usageInflight === entry) this.usageInflight = undefined;
    }
  }
}
