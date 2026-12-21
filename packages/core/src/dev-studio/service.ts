/**
 * One machine's Dev Studio (`DevBackend`): sessions of every coding CLI on this Mac, runs, diffs, PRs, attachments and
 * previews. The hub daemon serves its own `LocalDevService` and merges remote dev nodes' (`RemoteDevBackend`, same
 * interface over HTTP) — see hub.ts.
 */
import crypto from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AttachStore } from './attach.js';
import { DevBus, type SeqEvent } from './bus.js';
import { buildAttachInfo } from './cli-attach.js';
import {
  defaultProjectSessionTitle, DevProjectStore, isCoordinatorCapableModel, isCoordinatorCapableSessionModel, isProjectMainSession, PROJECT_ID_RE, projectCoordinatorBlock, resolveProjectRepo,
  type DevStudioProject,
} from './dev-projects.js';
import { defaultCoordinatorBlock, recommendOrchestrationTeam } from './harness.js';
import { hasAside } from './tools-rule.js';
import { FanoutDesk, type FanoutHunkPatch } from './fanout.js';
import {
  buildFixChecksPrompt, buildHookFailureFixPrompt, commitWorkspace, createWorkspacePr, draftCommitOrPr, pushWorkspace, readGitBranchStatus, type GitRunner,
} from './git-loop.js';
import { buildIssueSeedPrompt, issueBranchName, IssueCache } from './issues.js';
import { PreviewService, proxyWeb, type ProxyRequest, type ProxyResponse } from './preview.js';
import { isPrClosedFor, PrCache, prLink, type GhRunner } from './prs.js';
import { GhCredentialStore, resolveGhAccount, type GhCredential, type GhCredentialContext, type GhCredentialResolverOptions } from './gh-credentials.js';
import { fetchPrCiStatusReadOnly, type PrCiFetchResult } from './ci-wake.js';
import { isReviewOnlyTitle } from './auto-archive.js';
import { extractPrUrlsFromTexts, fetchPrAutoArchiveReadOnly, fetchPrFeedbackReadOnly, probeWorktreeBranches, type PrAutoArchiveFetchResult, type PrFeedbackFetchResult } from './pr-feedback.js';
import { markInterrupted, parseCollabSpec, type CollabExec } from './collab.js';
import { collectInstructions } from './instructions.js';
import { loadRepoPluginManifest, publicRepoPlugins } from './plugin-manifest.js';
import { agyCliHasConversation, DevRunner, parseMentions, type CliInvoker, type RunnerDeps } from './runner.js';
import type { DevApiCaller } from './hub-api-proxy.js';
import type { SubagentRef } from './scanner.js';
import {
  computeDiff, deleteStudioSession, discoverRepos, ExternalScanner, gitCmd, gitSnapshot, hiddenFromList, isAllowedRepoPath, listStudioSessions,
  loadStudioSession, matchRepoFiles, overlaySummary, pageTurns, renameStudioSession, studioSummary, subagentStatus,
} from './scanner.js';
import { parentRepoOfWorktree, pruneOrphanWorktrees, removeSessionWorktree } from './worktree-cleanup.js';
import type { ApiVendor } from '../llm/types.js';
import { devRateLimitFromAgyReading, fetchAgyQuota } from '../llm/agy-usage.js';
import { hasCodexLogin } from '../llm/codex-auth.js';
import { fetchCodexQuota } from '../llm/codex-usage.js';
import { isAcpInstalled } from './agents/acp-registry.js';
import { fetchOpenCodeUsage } from './opencode-usage.js';
import type { WireFactory } from './agents/wire.js';
import { defaultExec, type Exec } from '../lib/exec.js';
import type { DevAccountRouter } from './fallback.js';
import { collectLocalDevUsage, type DevUsageBatch, type DevUsageEvent } from './usage-rollup.js';
import { SshAuthorizedKeysStore, type ManagedSshKey, type SshKeyAddResult, type SshKeyRemoveResult } from './ssh-keys.js';
import type {
  DevChildReportSender, DevCleanupChildrenHandler, DevDiff, DevFanoutCompare, DevFanoutGroup, DevIssueList, DevIssueRef, DevOpenAsk, DevPR, DevQueuedMessage, DevRateLimitReading, DevRepoInfo, DevSessionDetail, DevSessionSummary, DevSimulator, DevTurn, DevWaitForCiHandler, DevWebPreview, HostId,
} from './types.js';
import { DEV_EFFORTS, DEV_VENDORS, devModels, publicTurn, readCodexConfiguredModel, resolveDevModel, type CollabStatus, type DevApprovalMode, type DevEffort, type RecommendedOrchestrationTeam } from './types.js';

export interface DevHealthDetail {
  ok: boolean;
  latencyMs: number;
  uptimeSec?: number;
  codexEnabled?: boolean;
  codexModel?: string;
  error?: string;
  /** True when the failure was a response timeout (node may be under heavy load). */
  timedOut?: boolean;
  /** True when the failure was a transient network/socket condition eligible for offline hysteresis. */
  transient?: boolean;
}

export interface DevBackend {
  readonly hostId: HostId;
  /**
   * `internal` / `headless`: also sessions AX or scripts ran non-interactively (`claude -p`, `agy -p`, `codex exec`,
   * AX headless LLM calls, scratchpad runs). `all`: also mirrored desktop sessions the list hides (archived in the
   * Claude app, or unused for 3 days: `hiddenFromList`), still excluding headless/internal sessions unless requested.
   */
  list(opts?: { internal?: boolean; headless?: boolean; all?: boolean }): Promise<{ repos: DevRepoInfo[]; sessions: DevSessionSummary[] }>;
  /** All open `ask_owner` questions on this host (dev tab list / Needs You). */
  asks?(): Promise<DevOpenAsk[]>;
  /** One sub-agent's transcript (`?session=<parent>&subagent=<id>`). */
  subagent(sessionId: string, subId: string, opts?: { before?: number; limit?: number }): Promise<DevSessionDetail | null>;
  /** `peek`: internal status read — no unread reset, no git snapshot. */
  detail(sessionId: string, opts?: { before?: number; limit?: number; peek?: boolean }): Promise<DevSessionDetail | null>;
  diff(sessionId: string): Promise<DevDiff>;
  prs(q: { sessionId?: string; repo?: string }): Promise<DevPR[]>;
  act(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** afterSeq undefined = live events only; a number = replay everything after that event id first. onEnd: upstream closed. */
  subscribe(sessionId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void, onEnd?: () => void): () => void;
  subscribeSummaries(onSummary: (s: DevSessionSummary) => void, onEnd?: () => void): () => void;
  attachPut(bytes: Buffer, contentType: string, name: string): Promise<{ id: string; url: string; name: string; contentType?: string; size?: number }>;
  attachGet(id: string): Promise<{ bytes: Buffer; contentType: string; name: string } | undefined>;
  preview(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }>;
  simShot(udid: string): Promise<Buffer>;
  simOpen(udid: string, url: string): Promise<void>;
  web(req: ProxyRequest, prefix: string): Promise<ProxyResponse>;
  /** Token/cost usage events and live rate-limit readings collected on this host within `[since, until]`. */
  usage?(opts: { since: Date; until: Date }): Promise<DevUsageBatch>;
  /** Read-only `gh` fetch of open PR checks, reviews, and inline comments for a session's branch. */
  prFeedback?(sessionId: string): Promise<PrFeedbackFetchResult>;
  /** Read-only `gh` fetch of the branch's latest PR state/reviews for automatic child-session archiving. */
  prAutoArchive?(sessionId: string): Promise<PrAutoArchiveFetchResult>;
  /** Read-only `gh pr view` CI snapshot for a wait registered by this host's session (uses that session's gh credential). */
  prCi?(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult>;
  /** Managed SSH authorized_keys added by AX on this host. */
  sshKeysList?(): Promise<{ keys: ManagedSshKey[] }>;
  sshKeysAdd?(opts: { publicKey: string; comment?: string }): Promise<SshKeyAddResult>;
  sshKeysRemove?(opts: { fingerprint: string }): Promise<SshKeyRemoveResult>;
  /** Read-only GitHub Issues (+ optional Linear if token exists) for a repo or session. */
  issues?(q: { sessionId?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList>;
  /** Parallel worktree fan-out groups owned by this host. */
  fanouts?(): Promise<DevFanoutGroup[]>;
  /** Side-by-side diff comparison payload for one fan-out group. */
  fanoutCompare?(fanoutId: string): Promise<DevFanoutCompare>;
  /** Live rate-limit updates pushed from active CLI agents on this host. */
  subscribeRateLimits?(onReading: (r: DevRateLimitReading) => void, onEnd?: () => void): () => void;
  /** Latest in-memory rate-limit readings on this host (for instant replay on stream connect). */
  latestRateLimits?(): DevRateLimitReading[];
  /** Whether OpenAI Codex CLI is enabled on this host. */
  readonly codexEnabled?: boolean;
  /** Default Codex model configured in `~/.codex/config.toml` on this host, if any. */
  readonly codexModel?: string | null;
  /** Lightweight health & latency probe for this host. */
  healthDetail?(): Promise<DevHealthDetail>;
  /** Shared Dev Studio project registry store (`<axHome>/dev-studio/projects.json`), when backed locally. */
  readonly projectStore?: DevProjectStore;
  /** Stops background quota/scanner timers owned by a local backend. */
  stopAgyQuotaPoller?(): void;
  /** Gracefully flushes pending state, stops pollers, and closes live agent pools / brokers. */
  close?(): Promise<void>;
}

/** Resolves the model/target list that running a queued message will execute (explicit targets/model/mentions, else session default). */
export function queuedItemModels(
  item: Pick<DevQueuedMessage, 'text' | 'targets' | 'model'> | undefined,
  sessionModel: string | undefined,
  overrideText?: string,
): string[] {
  const explicit: string[] = [];
  if (item?.targets?.length) explicit.push(...item.targets);
  if (item?.model) explicit.push(item.model);
  const text = overrideText !== undefined ? overrideText : item?.text;
  if (text) explicit.push(...parseMentions(text, []).targets);
  if (explicit.length > 0) return explicit;
  return sessionModel ? [sessionModel] : [];
}

/**
 * Points each sub-agent launch in the parent transcript at its sub-agent: Claude by the Agent/Task tool_use id
 * (meta.toolUseId; the parser already links it from toolUseResult.agentId), Antigravity by invoke_subagent's step.
 */
export function linkSubagentTools(turns: DevTurn[], refs: SubagentRef[]): DevTurn[] {
  const byTool = new Map<string, string>();
  // Antigravity records the step its sub-agents were created at (after the invoke_subagent call): the call at step n
  // started the sub-agents of the first spawn step after n, in order
  const bySpawn = new Map<number, string[]>();
  for (const r of refs) {
    const id = r.file.id.slice(r.file.id.indexOf(':') + 1);
    if (r.toolUseId) byTool.set(r.toolUseId, id);
    if (r.file.spawnStep !== undefined) bySpawn.set(r.file.spawnStep, [...(bySpawn.get(r.file.spawnStep) ?? []), id]);
  }
  const spawnSteps = [...bySpawn.keys()].sort((a, b) => a - b);
  const taken = new Map<number, number>();
  const nextAgySub = (n: number): string | undefined => {
    for (const sp of spawnSteps) {
      if (sp <= n) continue;
      const k = taken.get(sp) ?? 0;
      const id = bySpawn.get(sp)![k];
      if (id) { taken.set(sp, k + 1); return id; }
      return undefined;
    }
    return undefined;
  };
  return turns.map((t) => {
    if (!t.tools?.length) return t;
    let changed = false;
    const tools = t.tools.map((tool) => {
      if (tool.subagentId) return tool;
      let sub = byTool.get(tool.id);
      const step = /^agy-(\d+)-\d+$/.exec(tool.id);
      if (!sub && step && tool.name === 'Agent' && spawnSteps.length) sub = nextAgySub(Number(step[1]));
      if (!sub) return tool;
      changed = true;
      return { ...tool, subagentId: sub };
    });
    return changed ? { ...t, tools } : t;
  });
}

export const DEV_ACTIONS = [
  'create', 'send', 'invite', 'uninvite', 'message', 'fork', 'stop', 'permission', 'subsession', 'answerAsk', 'delete', 'rename',
  'review', 'applyReview', 'queue', 'approvalMode', 'instructions', 'effort', 'warm', 'clearContext', 'files', 'resume',
  'pruneWorktrees', 'prFeedback', 'setAutoOrchestrate', 'fanoutCreate', 'fanoutPick', 'fanoutDiscard',
  'gitCommit', 'gitPush', 'gitCreatePr', 'gitDraft', 'gitFixChecks', 'createFromIssue', 'setProject',
] as const;

/**
 * Hub → backend only (never in DEV_ACTIONS, so the app's `views/devstudio/<action>` can't reach them; the hub refuses
 * them in `act` too): the owner approval card of a ship pipeline.
 */
export const COLLAB_INTERNAL_ACTIONS = ['collabPending', 'collabCardPosted', 'collabDecide', 'collabResolve'] as const;

/** Hub → backend internal actions for Dev Studio project repo validation and state sync to devnodes. */
export const PROJECT_INTERNAL_ACTIONS = ['checkRepos', 'syncProjects'] as const;

/** The owner's open cards on a live turn, for the list ("확인 필요"): the latest one and how many. */
/** The latest open card: the live turn's approvals, and proposals (those of the live turn, or `proposals` when given). */
export function waitingOn(
  turn: DevTurn | undefined,
  proposals = turn?.proposals ?? [],
  ownerAsks = turn?.ownerAsks ?? [],
): DevSessionSummary['waiting'] {
  const open = [
    ...(turn?.permissions ?? []).filter((p) => p.state === 'pending').map((p) => ({ kind: 'permission' as const, id: p.id, title: p.title, at: p.at })),
    ...proposals.filter((p) => p.state === 'pending').map((p) => ({ kind: 'proposal' as const, id: p.id, title: p.title, at: p.at })),
    ...ownerAsks.filter((a) => a.state === 'pending').map((a) => ({ kind: 'owner_ask' as const, id: a.id, title: a.question, at: a.at })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const last = open.at(-1);
  return last ? { kind: last.kind, id: last.id, title: last.title, count: open.length, ...(last.at ? { since: last.at } : {}) } : undefined;
}

export function appError(status: number, code: string, easy?: string): Error {
  return Object.assign(new Error(code), { status, code, ...(easy ? { easy } : {}) });
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function strList(v: unknown, max = 8): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200).slice(0, max) : [];
}

export interface LocalDevOptions {
  axHome: string;
  hostId?: HostId;
  userHome?: string;
  extraRoots?: string[];
  invoke?: CliInvoker;
  gh?: GhRunner;
  /** Injected `gh auth token --user <account>` resolver for per-session gh credentials (tests use fakes). */
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount'];
  preview?: PreviewService;
  /** Persist the transcript summary cache (off in tests). */
  persistCache?: boolean;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
  /** Collab pipelines: git / gh / test command runner (tests pass a fake). */
  exec?: CollabExec;
  collabTimeouts?: RunnerDeps['collabTimeouts'];
  /** A ship pipeline waits for its owner card (the hub sweeps right away instead of on its timer). */
  onApprovalNeeded?: (sessionId: string) => void;
  /** Optional hook called whenever a Dev Studio CLI reports live 5h/7d rate-limit windows or hits a limit. */
  onRateLimit?: (reading: DevRateLimitReading) => void;
  /** Optional hook called whenever a Dev Studio turn records usage (used by hub to persist API spend to llm_calls). */
  onTurnUsage?: (event: DevUsageEvent) => void;
  /** Optional multi-account router / vendor availability checker for automatic account/provider fallback. */
  accountRouter?: DevAccountRouter;
  autoFallbackOnLimit?: boolean;
  /** Read-only CLI inspection mode: skips recovery, collab recovery, live agents, and queue resume timers. */
  readOnly?: boolean;
  /** Keychain API key resolver for direct API chat/review agents (DeepSeek, Moonshot Kimi). */
  providerKey?: (vendor: ApiVendor) => Promise<string | undefined>;
  /** Optional pluggable API caller (e.g. devnode proxy routing model HTTP calls through the hub). */
  apiCaller?: DevApiCaller;
  /** Optional budget check (`daily_krw` / `monthly_krw`) enforced before direct API Dev Studio calls. */
  checkApiBudget?: (vendor: ApiVendor, signal?: AbortSignal) => Promise<boolean>;
  /** Optional configured API base URL resolver (from policy/models.yaml). */
  apiBaseUrl?: (vendor: ApiVendor) => string | undefined;
  /** Optional explicit message when direct API vendors are disabled on this host (e.g. Postgres-less devnode). */
  apiDisabledReason?: string;
  fetch?: typeof fetch;
  /** Optional secret-store lookup for Linear API token (read-only issues drawer; skipped when absent). */
  linearToken?: () => Promise<string | undefined>;
  /** Optional fetch override for Linear API (tests). */
  issuesFetch?: typeof fetch;
  /** Optional git runner override for commit/push/draft (tests). */
  git?: GitRunner;
  /** Periodic background `agy -p /usage` quota probe (defaults on when `!readOnly && persistCache !== false`). */
  agyQuotaPoll?: boolean;
  /** Optional Exec override for `agy -p /usage` quota probes (tests). */
  agyQuotaExec?: Exec;
  /** Single switch for OpenAI Codex CLI on this host (default: auto-detect login, or true when fake `invoke` is injected). */
  codexEnabled?: boolean;
  /** Periodic background `codex app-server` `account/rateLimits/read` quota probe (defaults on when codexEnabled && `!readOnly && persistCache !== false`). */
  codexQuotaPoll?: boolean;
  /** Optional WireFactory override for `fetchCodexQuota` probes (tests). */
  codexQuotaWire?: WireFactory;
  /** Periodic background `opencode stats --json` usage probe (defaults on when `!readOnly && persistCache !== false`). */
  opencodeStatsPoll?: boolean;
  /** Optional Exec override for `opencode stats --json` usage probes (tests). */
  opencodeStatsExec?: Exec;
  /** Opens a web page in the owner's app browser-live screen (`browser_show` MCP tool). */
  browserShow?: import('./types.js').DevBrowserShowHandler;
  /** Shared Dev Studio project registry store (`<axHome>/dev-studio/projects.json`). */
  projectStore?: DevProjectStore;
  /** Optional supplier of archived session IDs (`views/devorg`) for feature-scoped child deduplication. */
  archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Devnode → hub relay for child reports whose parent session lives on another host. */
  reportParent?: DevChildReportSender;
  /** Hub-routed on-demand `cleanup_children` MCP tool handler for coordinator sessions on this host. */
  cleanupChildren?: DevCleanupChildrenHandler;
  /** Hub-routed `wait_for_ci` registration handler (MCP tool + turn-end auto-detection). */
  waitForCi?: DevWaitForCiHandler;
  /** Silent-child watchdog threshold / re-notify window / tick interval (defaults 20 min / 30 min / derived). */
  stallThresholdMs?: number;
  stallRenotifyMs?: number;
  stallCheckIntervalMs?: number;
  /** Optional resolver returning the configured Nano Banana 3 / Gemini API key and default image model. */
  resolveImageConfig?: () => Promise<{ apiKey?: string; model?: string }>;
  /** Live turn silence timeout (default 20 min; tests set it above the watchdog window). */
  runTimeoutMs?: number;
}

export class LocalDevService implements DevBackend {
  readonly axHome: string;
  readonly hostId: HostId;
  readonly codexEnabled: boolean;
  /** Freshly reads `~/.codex/config.toml` so model changes take effect without restarting the daemon. */
  get codexModel(): string | null {
    return this.codexEnabled ? readCodexConfiguredModel(this.userHome) : null;
  }
  readonly projectStore: DevProjectStore;
  readonly bus = new DevBus();
  readonly runner: DevRunner;
  readonly scanner: ExternalScanner;
  readonly attach: AttachStore;
  readonly prCache: PrCache;
  readonly ghCredentials: GhCredentialStore;
  readonly issueCache: IssueCache;
  readonly fanout: FanoutDesk;
  readonly previews: PreviewService;
  readonly sshKeys: SshAuthorizedKeysStore;
  private readonly userHome: string;
  private readonly repoLocks = new Map<string, Promise<void>>();
  private agyQuotaTimer?: NodeJS.Timeout;
  private agyQuotaBootTimer?: NodeJS.Timeout;
  private codexQuotaTimer?: NodeJS.Timeout;
  private codexQuotaBootTimer?: NodeJS.Timeout;
  private opencodeStatsTimer?: NodeJS.Timeout;
  private opencodeStatsBootTimer?: NodeJS.Timeout;
  private scannerWarmTimer?: NodeJS.Timeout;
  private resumeTimer?: NodeJS.Timeout;
  private agyQuotaInflight?: Promise<DevRateLimitReading | null>;
  private codexQuotaInflight?: Promise<DevRateLimitReading | null>;
  private opencodeStatsInflight?: Promise<DevRateLimitReading | null>;

  constructor(private readonly o: LocalDevOptions) {
    this.axHome = o.axHome;
    this.hostId = o.hostId ?? 'local';
    this.userHome = o.userHome ?? os.homedir();
    this.codexEnabled = o.codexEnabled ?? (o.invoke ? true : hasCodexLogin(this.userHome));
    this.projectStore = o.projectStore ?? new DevProjectStore(path.join(o.axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
    this.sshKeys = new SshAuthorizedKeysStore({ userHome: this.userHome, axHome: o.axHome });
    this.scanner = new ExternalScanner(this.userHome, o.persistCache === false || o.readOnly ? undefined : path.join(o.axHome, 'dev-studio', 'scan-cache.json'));
    this.attach = new AttachStore(o.axHome);
    this.ghCredentials = new GhCredentialStore(
      o.ghTokenForAccount ? { tokenForAccount: o.ghTokenForAccount } : {},
    );
    this.prCache = new PrCache(o.gh, Date.now, async (repoPath, hint) => this.ghCredentialFor({
      repoPath,
      ...(hint?.projectId ? { session: { projectId: hint.projectId } } : {}),
    }));
    this.issueCache = new IssueCache({
      ...(o.gh ? { gh: o.gh } : {}),
      ...(o.linearToken ? { linearToken: o.linearToken } : {}),
      ...(o.issuesFetch ? { fetch: o.issuesFetch } : {}),
    });
    this.previews = o.preview ?? new PreviewService(this.hostId, undefined, undefined, undefined, undefined, (p) => this.allowed(p));
    this.runner = new DevRunner({
      axHome: o.axHome, userHome: this.userHome, bus: this.bus, attach: this.attach, scanner: this.scanner, hostId: this.hostId,
      extraRoots: o.extraRoots ?? [],
      ...(o.invoke ? { invoke: o.invoke } : {}),
      ...(o.exec ? { exec: o.exec } : {}),
      ...(o.collabTimeouts ? { collabTimeouts: o.collabTimeouts } : {}),
      ...(o.audit ? { audit: o.audit } : {}),
      onApprovalNeeded: (id) => { try { this.o.onApprovalNeeded?.(id); } catch { /* ignore */ } },
      onChange: (id) => { void this.emitSummary(id); },
      onRateLimit: (reading) => {
        this.bus.emitRateLimit(reading);
        try { o.onRateLimit?.(reading); } catch { /* telemetry never breaks turns */ }
      },
      ...(o.onTurnUsage ? { onTurnUsage: o.onTurnUsage } : {}),
      ...(o.accountRouter ? { accountRouter: o.accountRouter } : {}),
      ...(o.browserShow ? { browserShow: o.browserShow } : {}),
      ...(o.autoFallbackOnLimit !== undefined ? { autoFallbackOnLimit: o.autoFallbackOnLimit } : {}),
      ...(o.readOnly ? { readOnly: true } : {}),
      ...(o.providerKey ? { providerKey: o.providerKey } : {}),
      ...(o.apiCaller ? { apiCaller: o.apiCaller } : {}),
      ...(o.checkApiBudget ? { checkApiBudget: o.checkApiBudget } : {}),
      ...(o.apiBaseUrl ? { apiBaseUrl: o.apiBaseUrl } : {}),
      ...(o.apiDisabledReason ? { apiDisabledReason: o.apiDisabledReason } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      codexEnabled: this.codexEnabled,
      availableModels: () => devModels(this.userHome, {
        codexEnabled: this.codexEnabled,
        ...(this.codexModel !== undefined ? { codexModel: this.codexModel } : {}),
      }),
      projectStore: this.projectStore,
      prCache: this.prCache,
      ...(o.archivedSessions ? { archivedSessions: o.archivedSessions } : {}),
      ...(o.reportParent ? { reportParent: o.reportParent } : {}),
      ...(o.cleanupChildren ? { cleanupChildren: o.cleanupChildren } : {}),
      ...(o.waitForCi ? { waitForCi: o.waitForCi } : {}),
      ...(o.stallThresholdMs !== undefined ? { stallThresholdMs: o.stallThresholdMs } : {}),
      ...(o.stallRenotifyMs !== undefined ? { stallRenotifyMs: o.stallRenotifyMs } : {}),
      ...(o.stallCheckIntervalMs !== undefined ? { stallCheckIntervalMs: o.stallCheckIntervalMs } : {}),
      ...(o.runTimeoutMs !== undefined ? { runTimeoutMs: o.runTimeoutMs } : {}),
      ...(o.resolveImageConfig ? { resolveImageConfig: o.resolveImageConfig } : {}),
    });
    this.fanout = new FanoutDesk(
      this.runner,
      (id) => this.summaryOf(id),
      () => this.scanner.invalidate(),
    );
    if (!o.readOnly) {
      // a pipeline that was running when the daemon stopped is shown (and stored) as stopped, never silently running
      void this.runner.collab.recover().catch(() => undefined);
      // messages queued behind a turn the restart ended run now
      this.resumeTimer = setTimeout(() => { void listStudioSessions(o.axHome).then((all) => this.runner.resumeQueues(all)).catch(() => undefined); }, 3000);
      this.resumeTimer.unref?.();
      if (o.persistCache !== false) {
        // Warm transcript scan cache shortly after boot so the first GET views/usage hits warm cache.
        this.scannerWarmTimer = setTimeout(() => { void this.scanner.list().catch(() => undefined); }, 5_000);
        this.scannerWarmTimer.unref?.();
      }
      const pollAgy = o.agyQuotaPoll ?? (o.persistCache !== false);
      if (pollAgy) {
        // Spread startup/periodic probes slightly across hosts so multi-host devnodes don't stampede simultaneously.
        const jitterMs = Math.floor(Math.random() * 20_000);
        this.agyQuotaBootTimer = setTimeout(() => { void this.probeAgyQuota().catch(() => undefined); }, 8_000 + jitterMs);
        this.agyQuotaBootTimer.unref?.();
        this.agyQuotaTimer = setInterval(() => { void this.probeAgyQuota().catch(() => undefined); }, 5 * 60_000 + jitterMs);
        this.agyQuotaTimer.unref?.();
      }
      const pollCodex = this.codexEnabled && (o.codexQuotaPoll ?? (o.persistCache !== false));
      if (pollCodex) {
        const jitterMs = Math.floor(Math.random() * 20_000);
        this.codexQuotaBootTimer = setTimeout(() => { void this.probeCodexQuota().catch(() => undefined); }, 10_000 + jitterMs);
        this.codexQuotaBootTimer.unref?.();
        this.codexQuotaTimer = setInterval(() => { void this.probeCodexQuota().catch(() => undefined); }, 5 * 60_000 + jitterMs);
        this.codexQuotaTimer.unref?.();
      }
      const pollOpenCode = o.opencodeStatsPoll
        ?? (o.persistCache !== false && (Boolean(o.opencodeStatsExec) || isAcpInstalled('opencode', this.userHome)));
      if (pollOpenCode) {
        const jitterMs = Math.floor(Math.random() * 20_000);
        this.opencodeStatsBootTimer = setTimeout(() => { void this.probeOpenCodeUsage().catch(() => undefined); }, 12_000 + jitterMs);
        this.opencodeStatsBootTimer.unref?.();
        this.opencodeStatsTimer = setInterval(() => { void this.probeOpenCodeUsage().catch(() => undefined); }, 5 * 60_000 + jitterMs);
        this.opencodeStatsTimer.unref?.();
      }
    }
  }

  /** Probes live Antigravity quota via `agy -p /usage --output-format json` and records/broadcasts the reading. */
  async probeAgyQuota(): Promise<DevRateLimitReading | null> {
    if (this.agyQuotaInflight) return this.agyQuotaInflight;
    const p = (async (): Promise<DevRateLimitReading | null> => {
      const res = await fetchAgyQuota(this.o.agyQuotaExec ?? defaultExec, {
        userHome: this.userHome,
        ...(!this.o.readOnly && this.o.persistCache !== false
          ? { latchPath: path.join(this.o.axHome, 'dev-studio', 'agy-usage-latch.json') }
          : {}),
      });
      if (!res.ok) return null;
      const reading = devRateLimitFromAgyReading(res.reading, res.at, 'agy-cli');
      this.runner.recordRateLimit(reading);
      return reading;
    })().finally(() => {
      if (this.agyQuotaInflight === p) this.agyQuotaInflight = undefined;
    });
    this.agyQuotaInflight = p;
    return p;
  }

  /** Probes live Codex CLI 5h/weekly quota via `codex app-server` `account/rateLimits/read` and records/broadcasts the reading. */
  async probeCodexQuota(): Promise<DevRateLimitReading | null> {
    if (!this.codexEnabled) return null;
    if (this.codexQuotaInflight) return this.codexQuotaInflight;
    const p = (async (): Promise<DevRateLimitReading | null> => {
      const res = await fetchCodexQuota({
        userHome: this.userHome,
        ...(this.o.codexQuotaWire ? { wireFactory: this.o.codexQuotaWire } : {}),
      });
      if (!res.ok) return null;
      this.runner.recordRateLimit(res.reading);
      return res.reading;
    })().finally(() => {
      if (this.codexQuotaInflight === p) this.codexQuotaInflight = undefined;
    });
    this.codexQuotaInflight = p;
    return p;
  }

  /** Probes local OpenCode CLI stats (`opencode stats --json --days {0,7,30}`) and records/broadcasts the reading. */
  async probeOpenCodeUsage(): Promise<DevRateLimitReading | null> {
    if (this.opencodeStatsInflight) return this.opencodeStatsInflight;
    const p = (async (): Promise<DevRateLimitReading | null> => {
      const res = await fetchOpenCodeUsage(this.o.opencodeStatsExec ?? defaultExec, {
        hostId: this.hostId,
        userHome: this.userHome,
      });
      if (!res.ok) return null;
      this.runner.recordRateLimit(res.reading);
      return res.reading;
    })().finally(() => {
      if (this.opencodeStatsInflight === p) this.opencodeStatsInflight = undefined;
    });
    this.opencodeStatsInflight = p;
    return p;
  }

  stopAgyQuotaPoller(): void {
    if (this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = undefined; }
    if (this.scannerWarmTimer) { clearTimeout(this.scannerWarmTimer); this.scannerWarmTimer = undefined; }
    if (this.agyQuotaBootTimer) { clearTimeout(this.agyQuotaBootTimer); this.agyQuotaBootTimer = undefined; }
    if (this.agyQuotaTimer) { clearInterval(this.agyQuotaTimer); this.agyQuotaTimer = undefined; }
    if (this.codexQuotaBootTimer) { clearTimeout(this.codexQuotaBootTimer); this.codexQuotaBootTimer = undefined; }
    if (this.codexQuotaTimer) { clearInterval(this.codexQuotaTimer); this.codexQuotaTimer = undefined; }
    if (this.opencodeStatsBootTimer) { clearTimeout(this.opencodeStatsBootTimer); this.opencodeStatsBootTimer = undefined; }
    if (this.opencodeStatsTimer) { clearInterval(this.opencodeStatsTimer); this.opencodeStatsTimer = undefined; }
  }

  /** Gracefully stops background pollers, flushes journal & usage ledger, and closes live agents & subsession broker. */
  async close(): Promise<void> {
    this.stopAgyQuotaPoller();
    await this.runner.close();
  }

  private assertCodexAllowed(models: readonly (string | undefined)[]): void {
    if (this.codexEnabled) return;
    if (models.some((m) => m && resolveDevModel(m).vendor === 'codex')) {
      throw appError(400, 'codex_disabled', '이 노드에서는 Codex가 꺼져 있어요. Codex가 로그인된 노드에서 실행하거나 codex.enabled 설정을 확인해 주세요.');
    }
  }

  private allowed(p: string): boolean {
    return isAllowedRepoPath(p, this.userHome, this.o.extraRoots ?? []);
  }

  /**
   * Serializes service-level mutating git actions (`gitCommit` / `gitPush` / `gitCreatePr`) targeting the same
   * working tree across sessions (avoids `.git/index.lock` races). Scoped to service-level git actions only
   * (does not share `fanout.ts`'s fail-fast `repoLocks` set or serialize external agent/collab git commands).
   */
  private async withRepoLock<T>(repoPath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.');
    // Resolve working-tree root before touching `repoLocks` so root and subdirectories share one key (no `await` between get/set).
    const top = await gitCmd(repoPath, ['rev-parse', '--show-toplevel'], 3000).then((s) => s.trim()).catch(() => '');
    if (signal?.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.');
    const target = top || repoPath;
    let key: string;
    try { key = realpathSync(target); } catch { key = path.resolve(target); }
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    let started = false;
    let abortWait: (() => void) | undefined;
    const run = async (): Promise<T> => {
      if (abortWait) { signal?.removeEventListener('abort', abortWait); abortWait = undefined; }
      if (signal?.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.');
      started = true;
      return fn();
    };
    const next = prev.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    this.repoLocks.set(key, tail);
    void tail.then(() => { if (this.repoLocks.get(key) === tail) this.repoLocks.delete(key); });
    if (!signal) return next;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      abortWait = () => {
        if (settled || started) return;
        settled = true;
        reject(appError(409, 'aborted', '실행이 중지됐어요.'));
      };
      signal.addEventListener('abort', abortWait, { once: true });
      next.then(
        (v) => {
          if (abortWait) { signal.removeEventListener('abort', abortWait); abortWait = undefined; }
          if (!settled) { settled = true; resolve(v); }
        },
        (e) => {
          if (abortWait) { signal.removeEventListener('abort', abortWait); abortWait = undefined; }
          if (!settled) { settled = true; reject(e); }
        },
      );
    });
  }

  /**
   * Holds both the session's run slot and the repo lock for mutating git actions instead of a TOCTOU `isRunning` check.
   * Aborts immediately while waiting for the repo lock; once `fn` starts, `git-loop.ts`'s `GitRunner`/`GhRunner` do not
   * accept an `AbortSignal` (out of scope to plumb across git-loop/prs), so the slot is held until `fn` completes.
   */
  private async withSessionGitLock<T>(
    sessionId: string,
    repoPath: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    let run;
    try {
      run = this.runner.reserve(sessionId, 'running', {
        busyMessage: '커밋/푸시/PR 작업이 진행 중이에요. 끝난 뒤 다시 시도해 주세요.',
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'busy') throw appError(409, 'session_running', busyMessage);
      throw e;
    }
    this.runner.setStatus(sessionId, 'running');
    try {
      return await this.withRepoLock(repoPath, fn, run.controller.signal);
    } finally {
      this.runner.release(sessionId, run);
      this.runner.setStatus(sessionId, this.runner.isRunning(sessionId) ? this.runner.status(sessionId) : 'idle');
    }
  }

  private async emitSummary(sessionId: string): Promise<void> {
    if (!this.bus.summarySubscribers) return;
    this.scanner.invalidate();
    const s = await this.summaryOf(sessionId).catch(() => null);
    if (s) this.bus.emitSummary(s);
  }

  private mainIdsCache?: { rev: number; ids: ReadonlySet<string> };

  private async mainSessionIds(): Promise<ReadonlySet<string>> {
    const rev = await this.projectStore.peekRevision().catch(() => -1);
    if (rev >= 0 && this.mainIdsCache?.rev === rev) return this.mainIdsCache.ids;
    let snap: { projects: DevStudioProject[]; revision: number };
    try {
      snap = await this.projectStore.snapshot();
    } catch {
      return new Set<string>();
    }
    const out = new Set<string>();
    const prefix = `${this.hostId}/`;
    for (const p of snap.projects) {
      if (p.host !== this.hostId) continue;
      const main = p.mainSessionId?.trim();
      if (!main) continue;
      if (main.startsWith(prefix)) {
        out.add(main);
        out.add(main.slice(prefix.length));
      } else if (!main.includes('/')) {
        out.add(main);
      }
    }
    this.mainIdsCache = { rev: snap.revision, ids: out };
    return out;
  }

  private async projectForGh(input: GhCredentialContext): Promise<DevStudioProject | undefined> {
    if (input.project) return input.project as DevStudioProject;
    const projectId = input.session?.projectId;
    if (!projectId) return undefined;
    return this.projectStore.get(projectId).catch(() => undefined);
  }

  /** Resolves the gh account label for a session/project/repo (no token lookup). */
  async ghAccountFor(input: GhCredentialContext): Promise<string> {
    try {
      const project = await this.projectForGh(input);
      return resolveGhAccount({ ...input, ...(project ? { project } : {}) });
    } catch {
      return resolveGhAccount(input);
    }
  }

  /** Resolves the gh child env (GH_TOKEN/GH_HOST etc.) for a session/project/repo, falling back to the default account. */
  async ghCredentialFor(input: GhCredentialContext): Promise<GhCredential> {
    const project = await this.projectForGh(input);
    return this.ghCredentials.envFor({ ...input, ...(project ? { project } : {}) });
  }

  /** Returns the live dynamically recommended multi-model team for this host. */
  recommendedTeam(): RecommendedOrchestrationTeam {
    return recommendOrchestrationTeam(
      devModels(this.userHome, {
        codexEnabled: this.codexEnabled,
        ...(this.codexModel !== undefined ? { codexModel: this.codexModel } : {}),
      }),
    );
  }

  /** Enables or disables built-in multi-model auto-orchestration for a session. */
  async setAutoOrchestrate(sessionId: string, enabled: boolean): Promise<boolean> {
    return this.runner.setAutoOrchestrate(sessionId, enabled);
  }

  private async decorate(s: DevSessionSummary, mainIds?: ReadonlySet<string>): Promise<DevSessionSummary> {
    // a session this runner is not running may still work in its own desktop app (the scanner tells from its transcript)
    const own = this.runner.status(s.id);
    const status = own !== 'idle' ? own : s.status === 'running' && s.source !== 'studio' ? 'running' : 'idle';
    const out: DevSessionSummary = { ...s, host: this.hostId, status };
    if (mainIds?.has(s.id)) out.projectMain = true;
    else delete out.projectMain;
    if (s.repoPath && s.branch) {
      const account = await this.ghAccountFor({ session: s });
      const peek = this.prCache.peek(s.repoPath, account);
      const pr = peek ? PrCache.forBranch(await peek, s.branch) : undefined;
      if (pr) out.pr = prLink(pr);
    }
    if (out.collab?.status === 'running' && !this.runner.isRunning(s.id)) out.collab = markInterrupted(structuredClone(out.collab));
    // Read-only projection when the collab's own explicit PR is already merged/closed (never writes on GET and never
    // matches an older branch PR without an explicit prNumber/prUrl; bot-work tick handles durable persistence).
    if (
      out.collab?.status === 'needs_owner'
      && out.collab.stage !== 'merged'
      && isPrClosedFor(out.pr, { ...(out.collab.prNumber ? { prNumber: out.collab.prNumber } : {}), ...(out.collab.prUrl ? { prUrl: out.collab.prUrl } : {}) })
    ) {
      const pr = out.pr!;
      const detail = pr.state === 'MERGED'
        ? `PR #${pr.number}이 머지되어 확인 필요 상태를 자동 정리했어요.`
        : `PR #${pr.number}이 닫혀 확인 필요 상태를 자동 정리했어요.`;
      out.collab = { ...out.collab, status: 'done', detail, derived: true };
    }
    const live = own !== 'idle' ? this.runner.liveTurn(s.id) : undefined;
    if (live?.text) out.lastLine = live.text.replace(/\s+/g, ' ').slice(-100);
    // proposals & owner asks stay open after their turn ended: they still need the owner (child asks under coordinator too)
    const summaryAsks = this.runner.subsessions.summaryAsks(s.id);
    const waiting = waitingOn(live, this.runner.subsessions.pending(s.id), summaryAsks);
    if (waiting) out.waiting = waiting;
    else delete out.waiting;
    if (summaryAsks.length) {
      out.openAsks = summaryAsks.length;
      out.latestAsk = { ...summaryAsks.at(-1)! };
    } else {
      delete out.openAsks;
      delete out.latestAsk;
    }
    const statusNote = own !== 'idle' ? this.runner.subsessions.statusNote(s.id) : undefined;
    if (statusNote) out.statusNote = statusNote;
    const stalledSince = own !== 'idle' ? this.runner.subsessions.stalledSince(s.id) : undefined;
    if (stalledSince) out.stalledSince = stalledSince;
    else delete out.stalledSince;
    const background = this.runner.backgroundTasks(s.id);
    if (background > 0) out.backgroundTasks = background;
    const orch = this.runner.orchestration.latestSummary(s.id);
    if (orch) out.orchestration = orch;
    const fanout = this.fanout.summaryForSession(s.id, s.fanoutId);
    if (fanout) out.fanout = fanout;
    if (!out.parentId && !out.confined) {
      out.autoOrchestrate = out.autoOrchestrate !== false;
      out.recommendedTeam = out.recommendedTeam ?? this.recommendedTeam();
    }
    return out;
  }

  /** Attaches or replaces the archived-sessions supplier on the underlying runner. */
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    this.runner.setArchivedSessions(fn);
  }

  async summaryOf(sessionId: string): Promise<DevSessionSummary | null> {
    const [loaded, mainIds] = await Promise.all([this.runner.load(sessionId), this.mainSessionIds()]);
    if (!loaded) return null;
    const last = outcomeOf(loaded);
    return this.decorate({ ...loaded.summary, turnCount: loaded.turns.length, ...(last ? { lastTurnStatus: last } : {}) }, mainIds);
  }

  async asks(): Promise<DevOpenAsk[]> {
    await this.runner.subsessions.ready();
    const out: DevOpenAsk[] = [];
    for (const ask of this.runner.subsessions.allOpenAsks()) {
      const sid = ask.sessionId ?? '';
      if (!sid) continue;
      const loaded = await this.runner.load(sid).catch(() => null);
      const parent = ask.parentSessionId && !ask.parentTitle ? await this.runner.load(ask.parentSessionId).catch(() => null) : null;
      out.push({
        ...ask,
        sessionId: sid,
        ...(ask.askerTitle || !loaded?.summary.title ? {} : { askerTitle: loaded.summary.title }),
        ...(ask.parentTitle || !parent?.summary.title ? {} : { parentTitle: parent.summary.title }),
      });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  async list(opts: { internal?: boolean; headless?: boolean; all?: boolean } = {}): Promise<{ repos: DevRepoInfo[]; sessions: DevSessionSummary[] }> {
    await this.runner.subsessions.ready();
    const [repos, studio, external, mainIds] = await Promise.all([
      discoverRepos({ userHome: this.userHome, extraRepos: this.o.extraRoots ?? [] }),
      listStudioSessions(this.o.axHome),
      this.scanner.list({ includeInternal: true }),
      this.mainSessionIds(),
    ]);
    // CLI sessions a studio session runs through (its own resume ids) are not listed twice
    const claimed = new Set<string>();
    for (const s of studio) {
      for (const [vendor, rid] of Object.entries(s.resume ?? {})) {
        const extId = `${vendor}:${rid}`;
        if (extId !== s.id) claimed.add(extId);
      }
      // conversations it left behind ("새 대화로 시작") stay its own
      for (const id of s.pastResume ?? []) if (id !== s.id) claimed.add(id);
      // consultant conversations (`consult_agent`) belong to the session that asked: key "<asker vendor>><model id>"
      for (const [key, rid] of Object.entries(s.consults ?? {})) {
        const vendor = key.split('>')[1]?.split(':')[0];
        if (vendor) claimed.add(`${vendor}:${rid}`);
      }
    }
    for (const id of this.runner.runningCliIds()) claimed.add(id);
    const byId = new Map<string, DevSessionSummary>();
    // Headless / internal runs (AX LLM calls, claude -p / agy -p / codex exec, scratchpad tests) are hidden unless
    // explicitly requested (?headless=1 / ?internal=1) or acted on in Dev Studio (its overlay keeps it listed).
    const includeHeadless = opts.internal === true || opts.headless === true;
    const overlaid = new Set(studio.map((s) => s.id));
    for (const e of external) {
      if (claimed.has(e.id)) continue;
      if (!includeHeadless && (this.scanner.isInternal(e.id) || e.headless === true) && !overlaid.has(e.id)) continue;
      byId.set(e.id, e);
    }
    for (const s of studio) {
      const base = byId.get(s.id);
      if (base) byId.set(s.id, overlaySummary(base, s));
      else if (s.source === 'studio') byId.set(s.id, studioSummary(s));
      // an overlay whose external transcript is gone is not listed
    }
    let sessions = await Promise.all([...byId.values()].map((s) => this.decorate(s, mainIds)));
    if (!opts.all) {
      const now = Date.now();
      const hide = new Set(sessions.filter((s) => hiddenFromList(s, typeof this.scanner.desktopState === 'function' ? this.scanner.desktopState(s.id) : undefined, now)).map((s) => s.id));
      // a parent stays while a child of it is listed (the app nests children under it)
      for (const s of sessions) if (s.parentId && !hide.has(s.id)) hide.delete(s.parentId);
      sessions = sessions.filter((s) => !hide.has(s.id));
    }
    sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    // warm the PR cache for the repos of recent branch sessions (skip in readOnly CLI inspection so no `gh` children spawn)
    if (!this.o.readOnly) {
      const recentRepos = [...new Set(sessions.slice(0, 40).filter((s) => s.branch && s.branch !== 'main' && s.repoPath && this.allowed(s.repoPath)).map((s) => s.repoPath))].slice(0, 8);
      for (const r of recentRepos) void this.prCache.list(r);
    }
    return { repos: repos.map((r) => ({ ...r, host: this.hostId })), sessions };
  }

  async detail(sessionId: string, opts: { before?: number; limit?: number; peek?: boolean } = {}): Promise<DevSessionDetail | null> {
    // the snapshot must match a stream position: re-read when events arrived while loading
    let loaded: Awaited<ReturnType<DevRunner['load']>> = null;
    let live: DevTurn | undefined;
    let side: DevTurn[] = [];
    let streamSeq = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = this.bus.lastSeq(sessionId);
      loaded = await this.runner.load(sessionId);
      const cur = this.runner.liveTurn(sessionId);
      live = cur ? { ...cur, tools: cur.tools ? cur.tools.map((t) => ({ ...t })) : [] } : undefined;
      side = this.runner.sideTurns(sessionId).map((t) => ({ ...t, tools: t.tools ? t.tools.map((x) => ({ ...x })) : [] }));
      streamSeq = this.bus.lastSeq(sessionId);
      if (streamSeq === before) break;
    }
    if (!loaded) return null;
    let turns: DevTurn[] = loaded.turns;
    // consultants answering beside the live turn (stored when they finish), then the live turn itself
    const running = [...side, ...(live ? [live] : [])].filter((x) => !turns.some((t) => t.id === x.id));
    if (running.length) turns = [...turns, ...running];
    const subRefs = sessionId.startsWith('studio:') ? [] : await this.scanner.subagentRefs(sessionId).catch(() => []);
    // links are resolved over the whole transcript (Antigravity pairs calls with spawn steps in order), then paged
    const page = pageTurns(subRefs.length ? linkSubagentTools(turns, subRefs) : turns, opts.before, Math.min(400, Math.max(1, opts.limit ?? 80)));
    const linked = page.turns;
    const subagents = subRefs.length && !opts.peek ? await this.scanner.subagents(sessionId).catch(() => []) : [];
    const repoPath = loaded.summary.repoPath;
    const snap = !opts.peek && repoPath && this.allowed(repoPath) ? await gitSnapshot(repoPath) : { branch: '', status: '', diffStat: '', diff: '', dirtyCount: 0 };
    if (!opts.peek && !this.o.readOnly && loaded.overlay?.unreadMessages && opts.before === undefined) await this.runner.markRead(sessionId);
    const last = outcomeOf(loaded);
    const mainIds = await this.mainSessionIds();
    const summary = await this.decorate({ ...loaded.summary, turnCount: turns.length, ...(snap.branch ? { branch: snap.branch } : {}), ...(last ? { lastTurnStatus: last } : {}) }, mainIds);
    const cleared = Boolean(loaded.overlay?.clearedAt);
    const rawAttach = repoPath && this.allowed(repoPath)
      ? buildAttachInfo({
          sessionId: loaded.summary.id,
          source: loaded.summary.source,
          model: loaded.summary.model,
          repoPath,
          // After `clearContext` ("새 대화로 시작"), never fall back to the pre-clear externalId.
          ...(!cleared && loaded.externalId ? { externalId: loaded.externalId } : {}),
          ...(loaded.overlay?.resume ? { resume: loaded.overlay.resume } : {}),
          cleared,
        })
      : undefined;
    // Desktop-only Antigravity conversations are not in `~/.gemini/antigravity-cli/conversations`: avoid emitting a broken `--conversation` command.
    const attach = rawAttach && rawAttach.vendor === 'agy' && rawAttach.cliSessionId && !agyCliHasConversation(this.userHome, rawAttach.cliSessionId)
      ? { cwd: rawAttach.cwd, vendor: 'agy' as const, command: 'agy', resumable: false }
      : rawAttach;
    const plugins = !opts.peek && repoPath && this.allowed(repoPath) ? publicRepoPlugins(loadRepoPluginManifest(repoPath)) : undefined;
    return {
      ...summary,
      ...(opts.peek || this.o.readOnly ? {} : { unreadMessages: 0 }),
      turns: linked.map((t) => publicTurn(t)),
      firstIndex: page.firstIndex,
      hasMore: page.hasMore,
      gitStatus: snap.status,
      gitDiffStat: snap.diffStat,
      gitDiff: snap.diff,
      ...(subagents.length ? { subagents } : {}),
      ...(attach ? { attach } : {}),
      ...(plugins ? { plugins } : {}),
      streamSeq,
    };
  }

  /** A sub-agent's own transcript, shaped like a session detail (`id` = sub-agent id, `parentId` = the session). */
  async subagent(sessionId: string, subId: string, opts: { before?: number; limit?: number } = {}): Promise<DevSessionDetail | null> {
    if (!/^[A-Za-z0-9_:.-]{1,120}$/.test(subId)) return null;
    const t = await this.scanner.subagentTranscript(sessionId, subId);
    if (!t) return null;
    const parent = await this.summaryOf(sessionId);
    const page = pageTurns(t.turns, opts.before, Math.min(400, Math.max(1, opts.limit ?? 80)));
    const hasKnownPrefix = Boolean(t.ref.model && DEV_VENDORS.some((v) => t.ref.model!.startsWith(`${v}:`)));
    const model = hasKnownPrefix ? t.ref.model! : t.state.model || parent?.model || 'claude:opus';
    return {
      id: subId,
      host: this.hostId,
      source: parent?.source ?? 'claude-code',
      title: t.ref.title,
      repoName: parent?.repoName ?? '',
      repoPath: parent?.repoPath ?? '',
      model,
      participants: [model],
      status: subagentStatus(t.ref, t.state),
      updatedAt: t.state.updatedAt || t.state.lastEntryAt || new Date(t.ref.file.mtimeMs).toISOString(),
      turnCount: t.turns.length,
      lastLine: t.state.lastLine,
      parentId: sessionId,
      deletable: false,
      turns: page.turns.map((x) => publicTurn(x)),
      firstIndex: page.firstIndex,
      hasMore: page.hasMore,
      gitStatus: '', gitDiffStat: '', gitDiff: '',
    };
  }

  async diff(sessionId: string): Promise<DevDiff> {
    const loaded = await this.runner.load(sessionId);
    if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
    const repoPath = loaded.summary.repoPath;
    if (!repoPath || !this.allowed(repoPath)) return { stat: '', files: [], patch: '', truncated: false };
    return computeDiff(repoPath);
  }

  async prs(q: { sessionId?: string; repo?: string }): Promise<DevPR[]> {
    let repoPath = q.repo ?? '';
    let branch: string | undefined;
    let projectId: string | undefined;
    if (q.sessionId) {
      const s = await this.summaryOf(q.sessionId);
      if (!s) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      repoPath = s.repoPath;
      branch = s.branch;
      projectId = s.projectId;
    }
    if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
    const prs = await this.prCache.list(repoPath, projectId ? { projectId } : undefined);
    if (!branch || branch === 'main' || branch === 'master') return prs;
    const mine = prs.filter((p) => p.headRefName === branch);
    return mine.length ? mine : prs;
  }

  async issues(q: { sessionId?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList> {
    let repoPath = q.repo ?? '';
    if (q.sessionId) {
      const s = await this.summaryOf(q.sessionId);
      if (!s) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      repoPath = s.repoPath;
    }
    if (repoPath && !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
    const studio = await listStudioSessions(this.o.axHome);
    const sessions = studio.map((s) => studioSummary(s));
    const state = q.state === 'closed' || q.state === 'all' ? q.state : 'open';
    return this.issueCache.list(repoPath, { state, ...(q.q ? { q: q.q } : {}), sessions });
  }

  async fanouts(): Promise<DevFanoutGroup[]> {
    return this.fanout.listGroups().map((g) => ({ ...g, host: this.hostId }));
  }

  async fanoutCompare(fanoutId: string): Promise<DevFanoutCompare> {
    const c = await this.fanout.compare(fanoutId);
    return { ...c, group: { ...c.group, host: this.hostId } };
  }

  async act(action: string, b: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = this.runner;
    const audit = (kind: string, ref: string, detail: Record<string, unknown>) => this.o.audit?.(kind, ref, detail).catch(() => undefined);
    if (action === 'childReport') {
      const parentId = str(b.parentId);
      const childId = str(b.childId);
      const reportId = str(b.reportId);
      const wakeText = str(b.wakeText);
      if (!parentId || !childId || !reportId || !wakeText) throw appError(400, 'invalid_input', '하위 세션 보고 형식을 확인해 주세요.');
      const delivered = await r.subsessions.deliverChildReport({
        parentId, childId,
        childTitle: str(b.childTitle) || childId,
        ...(str(b.childBranch) ? { childBranch: str(b.childBranch) } : {}),
        ...(str(b.childHost) ? { childHost: str(b.childHost) as HostId } : { childHost: this.hostId }),
        reportId,
        messageText: str(b.messageText),
        wakeText,
        ...(str(b.to) ? { to: str(b.to) } : {}),
        ...(b.update === true ? { update: true } : {}),
      });
      return { delivered };
    }
    const detailOf = async (id: string) => this.detail(id);

    if (action === 'create') {
      const prompt = str(b.prompt);
      if (!prompt) throw appError(400, 'prompt_required', '할 일을 적어 주세요.');
      const projectId = str(b.projectId).toLowerCase() || undefined;
      if (projectId && !PROJECT_ID_RE.test(projectId)) {
        throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
      }
      const project = projectId ? await this.projectStore.get(projectId).catch(() => undefined) : undefined;
      const missingProjectWarning = projectId && !project
        ? `프로젝트(${projectId}) 설정을 이 노드에서 찾지 못해 지휘 지침 없이 세션을 시작했어요.`
        : undefined;
      let repoPath = str(b.repoPath);
      if (project) {
        if (repoPath) {
          const matched = resolveProjectRepo(project, repoPath);
          if (!matched) throw appError(400, 'invalid_repo', `이 프로젝트에 등록된 저장소가 아니에요: ${repoPath}`);
          repoPath = matched;
        } else {
          repoPath = project.primaryRepo;
        }
      }
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.');
      const models = strList(b.models, 4);
      if (!models.length && str(b.model)) models.push(str(b.model));
      if (!models.length && project) models.push(project.roles.coordinator);
      if (project && project.orchestration !== 'off' && models.length && !isCoordinatorCapableModel(models[0]!)) {
        throw appError(
          400,
          'invalid_coordinator',
          '이 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 중 하나를 지휘자로 골라 주세요.',
        );
      }
      this.assertCodexAllowed(models);
      const worktree = typeof b.worktree === 'boolean' ? b.worktree : (project ? project.worktree : false);
      const explicitTitle = str(b.title);
      const title = explicitTitle || (project ? defaultProjectSessionTitle(project, prompt) : undefined);
      const created = await r.create({
        repoPath, prompt, models, ...(title ? { title } : {}), images: strList(b.images),
        worktree, ...(str(b.branch) ? { branch: str(b.branch) } : {}),
        ...(str(b.baseRef) ? { baseRef: str(b.baseRef) } : {}),
        ...(str(b.branchPrefix) ? { branchPrefix: str(b.branchPrefix) } : {}),
        ...(b.confined === true ? { confined: true } : {}),
        ...(b.prFeedback === true ? { prFeedback: true } : {}),
        ...(typeof b.autoOrchestrate === 'boolean' ? { autoOrchestrate: b.autoOrchestrate } : {}),
        ...(projectId ? { projectId } : {}),
      });
      await audit('devstudio.create', created.id, {
        models: created.participants,
        repoPath: created.repoPath,
        ...(projectId ? { projectId } : {}),
      });
      return {
        sessionId: created.id,
        session: await detailOf(created.id),
        ...(missingProjectWarning ? { warning: missingProjectWarning } : {}),
      };
    }

    if (action === 'send') {
      const sessionId = str(b.sessionId);
      const prompt = str(b.prompt);
      if (!sessionId || !prompt) throw appError(400, 'invalid_input', '세션과 지시 내용을 확인해 주세요.');
      const repoPath = str(b.repoPath);
      if (repoPath && !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      if (b.collab !== undefined && b.collab !== null) {
        const spec = parseCollabSpec(b.collab);
        this.assertCodexAllowed(spec.members);
        const cur = await r.load(sessionId);
        if (cur?.overlay?.approvalMode === 'plan' && spec.kind !== 'discuss') {
          throw appError(409, 'plan_mode', '계획만 모드예요. 자동이나 모두 묻기로 바꾼 뒤 구현을 맡겨 주세요.');
        }
        await r.collab.start({ sessionId, prompt, spec, images: strList(b.images), ...(repoPath ? { repoPath } : {}) });
        await audit('devstudio.send', sessionId, { collab: spec.kind, members: spec.members });
        return { session: await detailOf(sessionId) };
      }
      const targets = strList(b.targets, 4);
      const mentionTargets = parseMentions(prompt, []).targets;
      const explicitModel = str(b.model) || undefined;
      this.assertCodexAllowed([...targets, explicitModel, ...mentionTargets]);
      if (!this.codexEnabled && !targets.length && !explicitModel && !mentionTargets.length) {
        const cur = await r.load(sessionId);
        this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
      }
      const queueIt = async () => {
        const { item, queue } = await r.enqueue(sessionId, {
          text: prompt, targets, mode: b.mode === 'relay' ? 'relay' : 'each', images: strList(b.images), ...(str(b.model) ? { model: str(b.model) } : {}),
          ...(repoPath ? { repoPath } : {}),
        });
        await audit('devstudio.queue', sessionId, { op: 'add', id: item.id });
        // Fast summary return: avoids blocking on gitSnapshot/subagents/3x disk reloads while the active turn is streaming.
        return { queued: item, queue, session: await this.summaryOf(sessionId) };
      };
      // the agent is busy (active, draining, or live CLI turn unwinding) or the owner asked for the queue: wait on server
      if (b.queue === true || r.isBusy(sessionId)) return queueIt();
      try {
        await r.send({
          sessionId, prompt, targets, mode: b.mode === 'relay' ? 'relay' : 'each', images: strList(b.images),
          ...(str(b.model) ? { model: str(b.model) } : {}), ...(repoPath ? { repoPath } : {}),
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'busy') return queueIt();
        throw e;
      }
      await audit('devstudio.send', sessionId, { targets, mode: b.mode === 'relay' ? 'relay' : 'each' });
      // Skip blocking gitSnapshot/subagents on send; SSE + diff tab update git state asynchronously.
      return { session: await this.detail(sessionId, { peek: true, limit: 30 }) };
    }

    if (action === 'invite' || action === 'uninvite') {
      const sessionId = str(b.sessionId);
      const model = str(b.model);
      if (!sessionId || !model) throw appError(400, 'invalid_input', '세션과 모델을 골라 주세요.');
      if (action === 'invite') this.assertCodexAllowed([model]);
      return { participants: await r.setParticipants(sessionId, resolveDevModel(model).id, action === 'invite') };
    }

    if (action === 'message') {
      const toSessionId = str(b.toSessionId);
      const text = str(b.text);
      if (!toSessionId || !text) throw appError(400, 'invalid_input', '받는 세션과 메시지를 확인해 주세요.');
      if (b.run === true && !this.codexEnabled) {
        const cur = await r.load(toSessionId);
        this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
      }
      const from = b.from && typeof b.from === 'object' ? b.from as Record<string, unknown> : undefined;
      const res = await r.message({
        toSessionId, text, run: b.run === true,
        ...(from ? { from: { sessionId: str(from.sessionId), title: str(from.title) || '다른 세션', host: str(from.host) || this.hostId } } : {}),
      });
      await audit('devstudio.message', toSessionId, { run: b.run === true, from: from ? str(from.sessionId) : '' });
      return { turn: publicTurn(res.turn), running: res.running };
    }

    if (action === 'fork') {
      const parentId = str(b.parentId);
      const prompt = str(b.prompt);
      if (!parentId || !prompt) throw appError(400, 'invalid_input', '부모 세션과 할 일을 확인해 주세요.');
      // Per owner rule (2026-12-15): forked children always start in `auto` mode; ignore any `body.approvalMode`.
      const forkModel = str(b.model) || undefined;
      this.assertCodexAllowed([forkModel]);
      if (!this.codexEnabled && !forkModel) {
        const cur = await r.load(parentId);
        this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
      }
      const child = await r.fork({
        parentId, prompt, ...(str(b.model) ? { model: str(b.model) } : {}), worktree: b.worktree !== false,
        ...(str(b.branch) ? { branch: str(b.branch) } : {}), ...(str(b.title) ? { title: str(b.title) } : {}), images: strList(b.images),
      });
      await audit('devstudio.fork', child.id, { parentId, branch: child.branch ?? '' });
      return { sessionId: child.id, session: await detailOf(child.id) };
    }

    if (action === 'stop') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      // a running pipeline stops as a whole; one waiting for the owner's card stops waiting (the PR stays open)
      const running = r.stopByOwner(sessionId);
      const cancelled = await r.collab.cancelApproval(sessionId);
      const stopped = running || cancelled;
      if (stopped) await audit('devstudio.stop', sessionId, {});
      return { stopped };
    }

    if (action === 'queue') {
      // queued messages: edit | delete | now (바로 실행: interrupt the running turn, this one goes next)
      const sessionId = str(b.sessionId);
      const id = str(b.id);
      const op = str(b.op);
      if (!sessionId || !id || !['edit', 'delete', 'now'].includes(op)) throw appError(400, 'invalid_input', '어떤 대기 메시지를 어떻게 할지 알려 주세요.');
      if (!this.codexEnabled && (op === 'edit' || op === 'now')) {
        const editText = op === 'edit' ? str(b.text) : undefined;
        if (editText) this.assertCodexAllowed(parseMentions(editText, []).targets);
        const cur = await r.load(sessionId);
        if (cur) {
          const sessionModel = cur.overlay?.model || cur.summary.model;
          const curQueue = cur.overlay?.queue ?? [];
          const item = curQueue.find((x) => x.id === id);
          const modelsToCheck = queuedItemModels(item, sessionModel, editText);
          // `editQueued` calls `wakeQueue`, which drains `queue[0]` if idle and unblocked.
          if (op === 'edit' && curQueue[0] && curQueue[0].id !== id && !curQueue[0].error) {
            modelsToCheck.push(...queuedItemModels(curQueue[0], sessionModel));
          }
          this.assertCodexAllowed(modelsToCheck);
        }
      }
      let queue;
      let interrupted = false;
      if (op === 'edit') queue = await r.editQueued(sessionId, id, str(b.text));
      else if (op === 'delete') queue = await r.deleteQueued(sessionId, id);
      else ({ queue, interrupted } = await r.runQueuedNow(sessionId, id));
      await audit('devstudio.queue', sessionId, { op, id });
      return { queue, ...(op === 'now' ? { interrupted } : {}) };
    }

    if (action === 'approvalMode') {
      const sessionId = str(b.sessionId);
      const mode = str(b.mode);
      if (!sessionId || !['auto', 'ask', 'plan'].includes(mode)) throw appError(400, 'invalid_input', '세션과 승인 방식(auto | ask | plan)을 알려 주세요.');
      const set = await r.setApprovalMode(sessionId, mode as DevApprovalMode);
      await audit('devstudio.approvalMode', sessionId, { mode: set });
      return { approvalMode: set };
    }

    if (action === 'effort') {
      const sessionId = str(b.sessionId);
      const effort = str(b.effort);
      if (!sessionId || (effort && !(DEV_EFFORTS as readonly string[]).includes(effort))) throw appError(400, 'invalid_input', '세션과 생각 깊이(low | medium | high | xhigh | max)를 알려 주세요.');
      const set = await r.setEffort(sessionId, (effort || undefined) as DevEffort | undefined);
      await audit('devstudio.effort', sessionId, { effort: set ?? 'default' });
      return { effort: set ?? null };
    }

    if (action === 'prFeedback') {
      const sessionId = str(b.sessionId);
      if (!sessionId || typeof b.enabled !== 'boolean') throw appError(400, 'invalid_input', '세션과 PR 자동 피드백 여부(enabled: true | false)를 알려 주세요.');
      const enabled = await r.setPrFeedback(sessionId, b.enabled);
      await audit('devstudio.pr_feedback.opt', sessionId, { enabled });
      return { prFeedback: enabled };
    }

    if (action === 'setAutoOrchestrate') {
      const sessionId = str(b.sessionId);
      if (!sessionId || typeof b.enabled !== 'boolean') {
        throw appError(400, 'invalid_input', '세션과 자동 오케스트레이션 여부(enabled: true | false)를 알려 주세요.');
      }
      const enabled = await this.setAutoOrchestrate(sessionId, b.enabled);
      await audit('devstudio.auto_orchestrate', sessionId, { enabled });
      return { autoOrchestrate: enabled, recommendedTeam: this.recommendedTeam() };
    }

    if (action === 'warm') {
      // opening a session: start its agent now so the first answer comes sooner (never an error for the app)
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const warmed = await r.warm(sessionId).catch((e) => {
        console.error(`[dev-studio] warm ${sessionId}: ${(e as Error)?.message ?? e}`);
        return false;
      });
      return { warmed };
    }

    if (action === 'clearContext') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const turn = await r.clearContext(sessionId);
      await audit('devstudio.clearContext', sessionId, {});
      return { turn: publicTurn(turn) };
    }

    if (action === 'files') {
      // `@파일` in the composer: tracked files of the session's folder whose path matches the typed words
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      const repo = loaded ? (loaded.overlay?.repoPath || loaded.summary.repoPath) : '';
      if (!repo || !this.allowed(repo)) return { files: [] };
      return { files: await matchRepoFiles(repo, str(b.q)) };
    }

    if (action === 'instructions') {
      // read-only: what the session's agents load (instruction files, memory, our harness brief), masked
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      const participants = loaded.summary.participants?.length ? loaded.summary.participants : [loaded.summary.model];
      const sessionSource = loaded.overlay?.source ?? loaded.summary.source;
      const vendors = [...new Set(participants.map((m) => resolveDevModel(m).vendor))];
      const hasCoordinatorModel = participants.some((m) => isCoordinatorCapableSessionModel(m, { source: sessionSource }));
      const brief = loaded.overlay?.parentId ? loaded.turns.find((t) => t.role === 'user')?.text : undefined;
      const isRootSession = !loaded.overlay?.parentId && !loaded.summary.parentId && !loaded.overlay?.confined && !loaded.summary.confined;
      const autoOrchestrateEnabled = loaded.overlay?.autoOrchestrate !== false;
      const project = loaded.overlay?.projectId && isRootSession && hasCoordinatorModel && autoOrchestrateEnabled
        ? await this.projectStore.get(loaded.overlay.projectId).catch(() => undefined)
        : undefined;
      const isMain = Boolean(project && isProjectMainSession(project, sessionId, this.hostId));
      const projectInstructions = isRootSession && hasCoordinatorModel && autoOrchestrateEnabled
        ? project
          ? (project.orchestration !== 'off' ? projectCoordinatorBlock(project, { isMain }) : undefined)
          : defaultCoordinatorBlock(this.recommendedTeam(), { hasAside: hasAside() })
        : undefined;
      const projectInstructionsLabel = project ? '프로젝트 오케스트레이션 지침' : '기본 멀티모델 오케스트레이션 지침';
      const repoRoot = await gitCmd(repoPath, ['rev-parse', '--show-toplevel'], 3000).then((x) => x.trim()).catch(() => '');
      return {
        instructions: await collectInstructions({
          cwd: repoPath,
          vendors,
          home: this.userHome,
          ...(brief ? { brief } : {}),
          ...(projectInstructions ? { projectInstructions, projectInstructionsLabel } : {}),
          ...(repoRoot ? { repoRoot } : {}),
        }),
      };
    }

    if (action === 'permission') {
      // the owner answers an approval card of a live agent: allow (once) | allow_session | deny
      const sessionId = str(b.sessionId);
      const permissionId = str(b.permissionId);
      const decision = str(b.decision);
      if (!sessionId || !permissionId || !['allow', 'allow_session', 'deny'].includes(decision)) throw appError(400, 'invalid_input', '어떤 요청에 어떻게 답할지 알려 주세요.');
      const answered = r.answerPermission(sessionId, permissionId, decision as 'allow' | 'allow_session' | 'deny');
      if (!answered) throw appError(409, 'stale_permission', '이미 처리됐거나 끝난 요청이에요.');
      await audit('devstudio.permission', sessionId, { decision, tool: answered.tool });
      return { permission: answered };
    }

    if (action === 'subsession') {
      // the owner's answer to an agent's sub-session proposal (create, maybe with another title / AI, or decline)
      const sessionId = str(b.sessionId);
      const proposalId = str(b.proposalId);
      const decision = str(b.decision);
      if (!sessionId || !proposalId || (decision !== 'create' && decision !== 'decline')) throw appError(400, 'invalid_input', '어떤 제안에 어떻게 답할지 알려 주세요.');
      if (decision === 'create') {
        const subModel = str(b.model) || undefined;
        const pendingModel = !subModel ? r.subsessions.pending(sessionId).find((p) => p.id === proposalId)?.model : undefined;
        this.assertCodexAllowed([subModel, pendingModel]);
      }
      const proposal = await r.subsessions.answer(sessionId, proposalId, {
        decision, ...(str(b.title) ? { title: str(b.title) } : {}), ...(str(b.model) ? { model: str(b.model) } : {}),
      });
      if (!proposal) throw appError(409, 'stale_proposal', '이미 처리됐거나 끝난 제안이에요.');
      await audit('devstudio.subsession', sessionId, { decision, model: proposal.model, childId: proposal.childId ?? '' });
      return { proposal, ...(proposal.childId ? { sessionId: proposal.childId } : {}) };
    }

    if (action === 'checkRepos') {
      const repos = Array.isArray(b.repos) ? b.repos.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 30) : [];
      const results = await Promise.all(repos.map(async (p) => {
        const trimmed = p.trim();
        let allowed = this.allowed(trimmed);
        let exists = false;
        let isRepo = false;
        if (allowed) {
          try {
            // Resolve symlinks and re-check allowed roots/blocked fragments so a symlink inside ~/dev
            // cannot escape to outside folders or secret directories.
            const real = await fs.realpath(trimmed);
            if (!this.allowed(real)) {
              allowed = false;
            } else {
              exists = (await fs.stat(real)).isDirectory();
              if (exists) {
                // Match `isPrimaryGitRepo` in scanner.ts: require a `.git` directory (skip linked worktrees).
                try {
                  isRepo = (await fs.lstat(path.join(real, '.git'))).isDirectory();
                } catch {
                  isRepo = false;
                }
              }
            }
          } catch {
            exists = false;
            isRepo = false;
          }
        }
        return { path: trimmed, allowed, exists, isRepo };
      }));
      return { results };
    }

    if (action === 'syncProjects') {
      if (!Array.isArray(b.projects)) {
        throw appError(400, 'invalid_input', '동기화할 프로젝트 목록(projects)이 필요해요.');
      }
      // `replaceAll` re-validates project schema/structure via the parser, while model-id catalog checks remain
      // authoritative on the hub (`projectSave`) because devnodes can have different local Codex model lists.
      const synced = await this.projectStore.replaceAll(b.projects as DevStudioProject[]);
      return { synced };
    }

    if (action === 'collabPending') return { pending: await r.collab.pending() };

    if (action === 'collabCardPosted') {
      const sessionId = str(b.sessionId);
      const token = str(b.token);
      const cardId = str(b.cardId);
      if (!sessionId || !token || !cardId || cardId.length > 120) throw appError(400, 'invalid_input', '카드 정보를 확인해 주세요.');
      return { recorded: await r.collab.cardPosted(sessionId, token, cardId) };
    }

    if (action === 'collabDecide') {
      const token = str(b.token);
      const decision = b.decision === 'merge' ? 'merge' : b.decision === 'hold' ? 'hold' : null;
      if (!token || !decision) throw appError(400, 'invalid_input', '카드 답을 확인해 주세요.');
      return { ...(await r.collab.decide(token, decision)) };
    }

    if (action === 'collabResolve') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const status = b.status === 'stopped' ? 'stopped' : 'done';
      const includeApproval = b.includeApproval === true;
      const detail = str(b.detail) || undefined;
      const reason = str(b.reason) || 'resolved';
      const resolved = await r.collab.resolveNeedsOwner(sessionId, {
        status,
        includeApproval,
        ...(detail ? { detail } : {}),
        reason,
      });
      return { resolved };
    }

    if (action === 'delete') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      r.cancelUsageLimitTimer(sessionId);
      r.stop(sessionId);
      await r.collab.cancelApproval(sessionId).catch(() => undefined);
      r.subsessions.clearSession(sessionId);
      r.agents?.closeOwner(sessionId);
      const { overlay, deleted } = await r.withSession(sessionId, async () => {
        // Re-stop and clear subsession state inside the session lock so any run started while awaiting cancelApproval is also aborted atomically.
        r.cancelUsageLimitTimer(sessionId);
        r.stop(sessionId);
        r.subsessions.clearSession(sessionId);
        const cur = await loadStudioSession(this.o.axHome, sessionId).catch(() => null);
        r.clearDeletedSession(sessionId);
        r.agents?.closeOwner(sessionId);
        const ok = await deleteStudioSession(this.o.axHome, sessionId);
        return { overlay: cur, deleted: ok };
      });
      let worktreeRemoved: boolean | undefined;
      let worktreeReason: string | undefined;
      if (deleted && b.removeWorktree !== false && overlay?.worktree && overlay.repoPath) {
        const parentRepo = parentRepoOfWorktree(overlay.repoPath);
        const wt = parentRepo
          ? await this.withRepoLock(parentRepo, () => removeSessionWorktree(overlay.repoPath, { force: b.forceWorktree === true }))
          : await removeSessionWorktree(overlay.repoPath, { force: b.forceWorktree === true });
        worktreeRemoved = wt.removed;
        worktreeReason = wt.reason;
      }
      await this.projectStore.clearMainSessionFor([sessionId, `${this.hostId}/${sessionId}`], null, { host: this.hostId }).catch(() => undefined);
      await audit('devstudio.delete', sessionId, { deleted, ...(worktreeRemoved !== undefined ? { worktreeRemoved, worktreeReason } : {}) });
      this.scanner.invalidate();
      return { deleted, ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}), ...(worktreeReason ? { worktreeReason } : {}) };
    }

    if (action === 'setProject') {
      const sessionIds = [...new Set(strList(b.sessionIds, 200))];
      if (!sessionIds.length) {
        throw appError(400, 'invalid_input', '프로젝트에 넣을 세션 ID 목록(sessionIds)이 필요해요.');
      }
      if (b.projectId !== null && typeof b.projectId !== 'string') {
        throw appError(400, 'invalid_input', '프로젝트 ID(projectId)를 문자열 또는 null로 알려 주세요.');
      }
      const rawProjectId = typeof b.projectId === 'string' ? b.projectId.trim().toLowerCase() : '';
      const targetProjectId = rawProjectId || null;
      if (targetProjectId !== null) {
        if (!PROJECT_ID_RE.test(targetProjectId)) {
          throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
        }
        const project = await this.projectStore.get(targetProjectId).catch(() => undefined);
        if (!project) {
          throw appError(400, 'project_not_found', `알 수 없는 프로젝트예요: ${targetProjectId}`);
        }
      }
      for (const sid of sessionIds) {
        const existing = await r.load(sid);
        if (!existing) throw appError(404, 'not_found', `세션을 찾지 못했어요: ${sid}`);
      }
      const updatedIds: string[] = [];
      try {
        for (const sid of sessionIds) {
          await r.setProject(sid, targetProjectId, { emit: false });
          updatedIds.push(sid);
        }
      } finally {
        if (updatedIds.length) {
          // Also clear stale main pointers in this host's local projects.json immediately (on devnodes this
          // avoids a window where local mainSessionIds/coordinator checks lag behind the hub's async syncProjects).
          const clearCandidates = updatedIds.flatMap((sid) => [sid, `${this.hostId}/${sid}`]);
          await this.projectStore.clearMainSessionFor(clearCandidates, targetProjectId, { host: this.hostId }).catch(() => undefined);
          this.scanner.invalidate();
          for (const sid of updatedIds) {
            void this.emitSummary(sid);
          }
          try {
            await audit('devstudio.setProject', targetProjectId ?? 'none', { count: updatedIds.length, sessionIds: updatedIds });
          } catch { /* best-effort audit */ }
        }
      }
      return { ok: true };
    }

    if (action === 'resume') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      if (!this.codexEnabled) {
        const cur = await r.load(sessionId);
        this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
      }
      const automated = b.automated === true;
      const res = await r.resumeInterrupted(sessionId, { ...(automated ? { automated: true } : {}) });
      await audit('devstudio.resume', sessionId, { attempt: res.attempt, ...(automated ? { automated: true } : {}) });
      return { ...res, session: await detailOf(sessionId) };
    }

    if (action === 'pruneWorktrees') {
      const repoPath = str(b.repoPath);
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.');
      const sessions = await listStudioSessions(this.o.axHome);
      const activePaths = new Set(sessions.map((s) => s.repoPath).filter(Boolean));
      const res = await pruneOrphanWorktrees(repoPath, activePaths, { force: b.force === true });
      await audit('devstudio.prune_worktrees', repoPath, { removed: res.removed.length, skipped: res.skipped.length });
      return res;
    }

    if (action === 'rename') {
      const sessionId = str(b.sessionId);
      const title = str(b.title);
      if (!sessionId || !title) throw appError(400, 'invalid_input', '세션 이름과 ID를 확인해 주세요.');
      const saved = await r.withSession(sessionId, async () => {
        const existing = await r.load(sessionId);
        if (!existing) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
        return renameStudioSession(this.o.axHome, sessionId, title, {
          repoPath: existing.summary.repoPath, model: existing.summary.model, source: existing.summary.source,
        });
      });
      void this.emitSummary(sessionId);
      return { title: saved.title };
    }

    if (action === 'review') {
      const sessionId = str(b.sessionId);
      const reviewerModel = str(b.reviewerModel) || str(b.model);
      const repoPath = str(b.repoPath);
      if (!sessionId || !reviewerModel) throw appError(400, 'invalid_input', '검토할 세션과 모델을 골라 주세요.');
      this.assertCodexAllowed([reviewerModel]);
      if (repoPath && !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      await r.review({ sessionId, reviewerModelId: reviewerModel, ...(str(b.focus) ? { focus: str(b.focus) } : {}), ...(repoPath ? { repoPath } : {}) });
      await audit('devstudio.review', sessionId, { reviewerModel });
      return { session: await detailOf(sessionId) };
    }

    if (action === 'answerAsk') {
      await r.subsessions.ready();
      const askId = str(b.askId) || str(b.id);
      const choice = str(b.choice);
      const text = str(b.text) || str(b.answer);
      if (!askId || (!choice && !text)) throw appError(400, 'invalid_input', '질문 ID와 답변(choice 또는 text)을 입력해 주세요.');
      let sessionId = str(b.sessionId) || r.subsessions.findAskSession(askId) || '';
      if (!sessionId) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
      let ask;
      try {
        ask = await r.subsessions.answerAskAsync(sessionId, askId, { choice, text });
      } catch (e) {
        const ae = e as { status?: unknown; code?: unknown; easy?: unknown };
        if (typeof ae.status === 'number' && typeof ae.code === 'string') {
          throw appError(ae.status, ae.code, typeof ae.easy === 'string' ? ae.easy : undefined);
        }
        throw e;
      }
      if (!ask) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
      if (!str(b.sessionId) && ask.sessionId) sessionId = ask.sessionId;
      await audit('devstudio.owner_ask', sessionId, { askId, ...(choice ? { choice } : {}) });
      return { ask, ...(ask.sessionId ? { sessionId: ask.sessionId } : {}) };
    }

    if (action === 'applyReview') {
      const sessionId = str(b.sessionId);
      const reviewTurnId = str(b.reviewTurnId);
      if (!sessionId || !reviewTurnId) throw appError(400, 'invalid_input', '반영할 검토 결과를 찾지 못했어요.');
      const executorModel = str(b.executorModel) || undefined;
      this.assertCodexAllowed([executorModel]);
      if (!this.codexEnabled && !executorModel) {
        const cur = await r.load(sessionId);
        this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
      }
      const res = await r.applyReview({ sessionId, reviewTurnId, ...(executorModel ? { executorModelId: executorModel } : {}) });
      await audit('devstudio.apply_review', sessionId, {
        reviewTurnId,
        ...(res.queued ? { queued: true, queueId: res.queued.id } : {}),
        ...(res.deduplicated ? { deduplicated: true } : {}),
      });
      return {
        ...(res.queued ? { queued: res.queued, queue: res.queue } : {}),
        ...(res.deduplicated ? { deduplicated: true } : {}),
        session: await detailOf(sessionId),
      };
    }

    if (action === 'fanoutCreate') {
      const repoPath = str(b.repoPath);
      const prompt = str(b.prompt);
      if (!prompt) throw appError(400, 'prompt_required', '할 일을 적어 주세요.');
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.');
      const models = strList(b.models, 4);
      this.assertCodexAllowed(models);
      const created = await this.fanout.create({
        repoPath,
        prompt,
        models,
        ...(str(b.title) ? { title: str(b.title) } : {}),
        images: strList(b.images),
        ...(str(b.baseRef) ? { baseRef: str(b.baseRef) } : {}),
        ...(str(b.branchPrefix) ? { branchPrefix: str(b.branchPrefix) } : {}),
      });
      await audit('devstudio.fanout_create', created.group.id, { models, count: created.sessionIds.length, repoPath });
      return {
        fanoutId: created.group.id,
        fanout: { ...created.group, host: this.hostId },
        sessionIds: created.sessionIds,
        sessionId: created.sessionIds[0],
      };
    }

    if (action === 'fanoutPick') {
      const fanoutId = str(b.fanoutId);
      const mode = str(b.mode) as 'keep' | 'merge' | 'cherryPick';
      if (!fanoutId || !['keep', 'merge', 'cherryPick'].includes(mode)) {
        throw appError(400, 'invalid_input', '비교 그룹과 적용 방식을 확인해 주세요.');
      }
      const rawHunks = Array.isArray(b.hunks) ? b.hunks : [];
      const hunks: FanoutHunkPatch[] = rawHunks
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
        .map((x) => ({ file: str(x.file), patch: typeof x.patch === 'string' ? x.patch : '' }))
        .filter((x) => x.patch.length > 0);
      const res = await this.fanout.pick({
        fanoutId,
        ...(str(b.winnerSessionId) ? { winnerSessionId: str(b.winnerSessionId) } : {}),
        mode,
        ...(hunks.length ? { hunks } : {}),
        ...(typeof b.discardOthers === 'boolean' ? { discardOthers: b.discardOthers } : {}),
        ...(b.forceDiscard === true ? { forceDiscard: true } : {}),
        ...(str(b.targetBranch) ? { targetBranch: str(b.targetBranch) } : {}),
        ...(b.allowProtected === true ? { allowProtected: true } : {}),
      });
      await audit('devstudio.fanout_pick', fanoutId, { mode, winnerSessionId: res.winnerSessionId ?? '', discarded: res.discarded.length });
      return { ...res, fanout: { ...res.group, host: this.hostId } };
    }

    if (action === 'fanoutDiscard') {
      const fanoutId = str(b.fanoutId);
      if (!fanoutId) throw appError(400, 'invalid_input', '비교 그룹 ID가 필요해요.');
      const res = await this.fanout.discard(fanoutId, {
        ...(str(b.sessionId) ? { sessionId: str(b.sessionId) } : {}),
        ...(str(b.keepSessionId) ? { keepSessionId: str(b.keepSessionId) } : {}),
        ...(b.confirmWinner === true ? { confirmWinner: true } : {}),
        ...(b.forceDiscard === true ? { forceDiscard: true } : {}),
      });
      await audit('devstudio.fanout_discard', fanoutId, { discarded: res.discarded.length });
      return { ...res, fanout: { ...res.group, host: this.hostId } };
    }

    if (action === 'gitDraft') {
      const sessionId = str(b.sessionId);
      const kind = b.kind === 'pr' ? 'pr' : 'commit';
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      const draft = await draftCommitOrPr(repoPath, kind, loaded.overlay?.issueRef, this.o.git);
      return { draft };
    }

    if (action === 'gitCommit') {
      const sessionId = str(b.sessionId);
      const message = typeof b.message === 'string' ? b.message : '';
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 커밋해 주세요.';
      if (loaded.summary.status === 'running') throw appError(409, 'session_running', busyMsg);
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      let files: string[] | undefined;
      if (b.files !== undefined) {
        if (!Array.isArray(b.files) || !b.files.every((x): x is string => typeof x === 'string')) {
          throw appError(400, 'invalid_file', '스테이징할 파일 목록 형식이 올바르지 않아요.');
        }
        files = b.files;
      }
      const res = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => commitWorkspace(repoPath, {
        message,
        ...(typeof b.stageAll === 'boolean' ? { stageAll: b.stageAll } : {}),
        ...(files !== undefined ? { files } : {}),
      }, this.o.git));
      let fixQueued: boolean | undefined;
      if (!res.committed && res.hookFailed && b.fixWithAi === true) {
        const sessionModel = loaded.overlay?.model || loaded.summary.model;
        if (!this.codexEnabled && resolveDevModel(sessionModel).vendor === 'codex') {
          fixQueued = false;
        } else {
          const prompt = buildHookFailureFixPrompt({ message, output: res.output ?? '', stagedFiles: res.stagedFiles ?? [] });
          try {
            if (r.isRunning(sessionId)) await r.enqueue(sessionId, { text: prompt });
            else {
              try { await r.send({ sessionId, prompt }); } catch (e) {
                if ((e as { code?: string }).code === 'busy') await r.enqueue(sessionId, { text: prompt });
                else throw e;
              }
            }
            fixQueued = true;
          } catch {
            fixQueued = false;
          }
        }
      }
      await audit('devstudio.git_commit', sessionId, { committed: res.committed, hookFailed: res.hookFailed === true, sha: res.sha ?? '' });
      return {
        ...res,
        ...(fixQueued !== undefined ? { fixQueued } : {}),
        ...(res.hookFailed ? { fixPrompt: buildHookFailureFixPrompt({ message, output: res.output ?? '', stagedFiles: res.stagedFiles ?? [] }) } : {}),
      };
    }

    if (action === 'gitPush') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 푸시해 주세요.';
      if (loaded.summary.status === 'running') throw appError(409, 'session_running', busyMsg);
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      const res = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => pushWorkspace(repoPath, { forceWithLease: b.forceWithLease === true }, this.o.git));
      await audit('devstudio.git_push', sessionId, { pushed: res.pushed, branch: res.branch, forceWithLease: b.forceWithLease === true });
      return { ...res };
    }

    if (action === 'gitCreatePr') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 PR을 만들어 주세요.';
      if (loaded.summary.status === 'running') throw appError(409, 'session_running', busyMsg);
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      const pr = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => createWorkspacePr(repoPath, {
        title: str(b.title),
        ...(typeof b.body === 'string' ? { body: b.body } : {}),
        ...(str(b.base) ? { base: str(b.base) } : {}),
        draft: b.draft === true,
      }, { ...(this.o.git ? { git: this.o.git } : {}), ...(this.o.gh ? { gh: this.o.gh } : {}) }));
      this.prCache.invalidate(repoPath);
      const parentRepo = parentRepoOfWorktree(repoPath);
      if (parentRepo) this.prCache.invalidate(parentRepo);
      await audit('devstudio.git_create_pr', sessionId, { prNumber: pr.number, url: pr.url, draft: pr.isDraft });
      return { pr };
    }

    if (action === 'gitFixChecks') {
      const sessionId = str(b.sessionId);
      if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
      const loaded = await r.load(sessionId);
      if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      if (!this.codexEnabled) this.assertCodexAllowed([loaded.overlay?.model || loaded.summary.model]);
      const repoPath = loaded.summary.repoPath;
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
      this.prCache.invalidate(repoPath);
      const prs = await this.prCache.list(repoPath, loaded.overlay?.projectId ?? loaded.summary.projectId ? { projectId: loaded.overlay?.projectId ?? loaded.summary.projectId } : undefined);
      const prNum = typeof b.prNumber === 'number' ? b.prNumber : undefined;
      // Prefer live workspace branch over stale stored summary.branch (e.g. session created on main, then checked out a feature branch).
      const pr = prNum
        ? prs.find((p) => p.number === prNum)
        : PrCache.forBranch(
            prs,
            (await readGitBranchStatus(repoPath, this.o.git).catch(() => ({ branch: '' }))).branch || loaded.summary.branch,
          );
      if (!pr) throw appError(404, 'pr_not_found', '연결된 PR을 찾지 못했어요.');
      const prompt = buildFixChecksPrompt(pr, str(b.note) || undefined);
      const queueFix = async () => {
        const { item, queue } = await r.enqueue(sessionId, { text: prompt });
        await audit('devstudio.git_fix_checks', sessionId, { prNumber: pr.number, queued: true, queueId: item.id });
        return { sent: true, queued: item, queue, prNumber: pr.number, session: await detailOf(sessionId) };
      };
      if (r.isRunning(sessionId)) return queueFix();
      try {
        await r.send({ sessionId, prompt });
      } catch (e) {
        if ((e as { code?: string }).code === 'busy') return queueFix();
        throw e;
      }
      await audit('devstudio.git_fix_checks', sessionId, { prNumber: pr.number });
      return { sent: true, prNumber: pr.number, session: await detailOf(sessionId) };
    }

    if (action === 'createFromIssue') {
      const repoPath = str(b.repoPath);
      if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.');
      const rawIssue = b.issue && typeof b.issue === 'object' && !Array.isArray(b.issue) ? (b.issue as Record<string, unknown>) : null;
      if (!rawIssue) throw appError(400, 'issue_required', '세션을 시작할 이슈 정보를 확인해 주세요.');
      const source = rawIssue.source === 'linear' ? 'linear' : 'github';
      const identifier = str(rawIssue.identifier);
      const title = str(rawIssue.title);
      if (!identifier || !title) throw appError(400, 'issue_required', '이슈 번호와 제목이 필요해요.');
      if (!/^[A-Za-z0-9#._-]{1,40}$/.test(identifier)) {
        throw appError(400, 'invalid_issue_id', '이슈 식별자 형식이 올바르지 않아요.');
      }
      const number = typeof rawIssue.number === 'number' && Number.isFinite(rawIssue.number) && rawIssue.number >= 1
        ? Math.trunc(rawIssue.number)
        : undefined;
      const bodyText = typeof rawIssue.body === 'string' ? rawIssue.body : undefined;
      const rawUrl = str(rawIssue.url);
      const url = /^https?:\/\/\S+$/i.test(rawUrl) ? rawUrl.slice(0, 500) : '';
      const suggestedBranch = str(rawIssue.suggestedBranch) || undefined;
      const issueRef: DevIssueRef = {
        source,
        identifier,
        ...(number ? { number } : {}),
        url,
        title: title.slice(0, 120),
      };
      const explicitBranch = str(b.branch);
      const branch = explicitBranch || issueBranchName({ source, identifier, ...(number ? { number } : {}), title, ...(suggestedBranch ? { suggestedBranch } : {}) });
      const prompt = buildIssueSeedPrompt({ source, identifier, title, ...(bodyText ? { body: bodyText } : {}), url }, str(b.promptExtra) || undefined);
      const models = strList(b.models, 4);
      if (!models.length && str(b.model)) models.push(str(b.model));
      this.assertCodexAllowed(models);
      const createOpts = (branchName: string) => ({
        repoPath,
        prompt,
        models,
        title: `${identifier} ${title}`.slice(0, 72),
        worktree: b.worktree !== false,
        branch: branchName,
        ...(str(b.baseRef) ? { baseRef: str(b.baseRef) } : {}),
        issueRef,
      });
      let created;
      try {
        created = await r.create(createOpts(branch));
      } catch (e) {
        const msg = String((e as { easy?: unknown; message?: unknown })?.easy ?? (e as Error)?.message ?? '');
        if (!explicitBranch && /already exists|이미 있/i.test(msg)) {
          const suffix = crypto.randomBytes(2).toString('hex');
          const base = branch.slice(0, 95).replace(/[/-]+$/, '');
          created = await r.create(createOpts(`${base}-${suffix}`));
        } else {
          throw e;
        }
      }
      await audit('devstudio.create_from_issue', created.id, { source, identifier, branch: created.branch ?? '' });
      return { sessionId: created.id, session: await detailOf(created.id) };
    }

    throw appError(404, 'unknown_action', '지원하지 않는 동작이에요.');
  }

  subscribe(sessionId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void): () => void {
    // replay first, then live events (both synchronous, so nothing slips in between)
    if (afterSeq !== undefined) for (const e of this.bus.replay(sessionId, afterSeq)) onEvent(e);
    return this.bus.subscribe(sessionId, onEvent);
  }

  subscribeSummaries(onSummary: (s: DevSessionSummary) => void): () => void {
    return this.bus.subscribeSummaries(onSummary);
  }

  subscribeRateLimits(onReading: (r: DevRateLimitReading) => void): () => void {
    return this.bus.subscribeRateLimits(onReading);
  }

  latestRateLimits(): DevRateLimitReading[] {
    return this.runner.rateLimits();
  }

  async healthDetail(): Promise<DevHealthDetail> {
    return {
      ok: true,
      latencyMs: 0,
      uptimeSec: Math.floor(process.uptime()),
      codexEnabled: this.codexEnabled,
      ...(this.codexModel ? { codexModel: this.codexModel } : {}),
    };
  }

  attachPut(bytes: Buffer, contentType: string, name: string) {
    return this.attach.put(bytes, contentType, name);
  }

  attachGet(id: string) {
    return this.attach.get(id);
  }

  preview() {
    return this.previews.list();
  }

  simShot(udid: string) {
    return this.previews.screenshot(udid);
  }

  simOpen(udid: string, url: string) {
    return this.previews.openUrl(udid, url);
  }

  web(req: ProxyRequest, prefix: string) {
    return proxyWeb(req, prefix);
  }

  usage(opts: { since: Date; until: Date }): Promise<DevUsageBatch> {
    return collectLocalDevUsage({
      axHome: this.o.axHome,
      hostId: this.hostId,
      ledger: this.runner.usageLedger,
      scanner: this.scanner,
      since: opts.since,
      until: opts.until,
      rateLimits: this.runner.rateLimits(),
    });
  }

  async prFeedback(sessionId: string): Promise<PrFeedbackFetchResult> {
    const s = await this.summaryOf(sessionId).catch(() => null);
    if (!s || !s.repoPath || !s.branch || !this.allowed(s.repoPath) || !existsSync(s.repoPath)) {
      return { items: [], ghStatus: 'ok', skipped: true };
    }
    const ghCredential = await this.ghCredentialFor({ session: s, repoPath: s.repoPath });
    return fetchPrFeedbackReadOnly({
      repoPath: s.repoPath,
      branch: s.branch,
      ghCredential,
      ...(this.o.gh ? { gh: this.o.gh } : {}),
    });
  }

  async prAutoArchive(sessionId: string): Promise<PrAutoArchiveFetchResult> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    if (!loaded) return { ghStatus: 'ok', skipped: true };
    const s = loaded.summary;
    if (!s.repoPath || !this.allowed(s.repoPath) || !existsSync(s.repoPath)) {
      return { ghStatus: 'ok', skipped: true };
    }
    // Review-only children often quote the PR they reviewed in their report; those are not their own PRs.
    const reviewChild = s.workerRole === 'review' || isReviewOnlyTitle(s.title);
    // Workers often switch from their generated `ax/...` branch to a pushed feature branch. Resolve PRs from:
    // (a) PR URLs in assistant turns/report, (b) live worktree HEAD / upstream / pushed branches, (c) stored branch.
    // Review-only children skip the expensive `points-at HEAD` pushed-branch scan as well.
    let branchCandidates: string[] = [];
    try {
      branchCandidates = await probeWorktreeBranches(s.repoPath, this.o.git, { includePushed: !reviewChild });
    } catch { /* best-effort: fall back to stored branch + turn URLs */ }
    const assistantTexts = loaded.turns
      .filter((t) => t.role === 'assistant')
      .map((t) => t.text ?? '');
    const prUrls = reviewChild ? [] : extractPrUrlsFromTexts([
      ...assistantTexts,
      s.lastLine ?? '',
      s.statusNote ?? '',
    ]);
    const project = await this.runner.getProject(s.projectId);
    const ghCredential = await this.ghCredentialFor({
      session: s,
      ...(project ? { project } : {}),
      repoPath: s.repoPath,
      ...(prUrls.length ? { prUrls } : {}),
    });
    return fetchPrAutoArchiveReadOnly({
      repoPath: s.repoPath,
      ghCredential,
      ...(s.branch ? { branch: s.branch } : {}),
      ...(branchCandidates.length ? { branchCandidates } : {}),
      ...(prUrls.length ? { prUrls } : {}),
      ...(this.o.gh ? { gh: this.o.gh } : {}),
      ...(this.o.git ? { git: this.o.git } : {}),
    });
  }

  /** Read-only PR CI snapshot for a wait belonging to this host's session, using that session's gh credential. */
  async prCi(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult> {
    const loaded = sessionId ? await this.runner.load(sessionId).catch(() => null) : null;
    const session = loaded?.summary;
    const project = session?.projectId ? await this.runner.getProject(session.projectId) : undefined;
    const ghCredential = await this.ghCredentialFor({
      ...(session ? { session } : {}),
      ...(project ? { project } : {}),
      repoSlug: repo,
      ...(session?.repoPath ? { repoPath: session.repoPath } : {}),
    });
    if (ghCredential.unavailable) return { ghStatus: 'unauthenticated', error: 'gh 자격으로 PR을 읽지 못함' };
    return fetchPrCiStatusReadOnly({
      repo,
      prNumber,
      ghCredential,
      ...(this.o.gh ? { gh: this.o.gh } : {}),
    });
  }

  async sshKeysList(): Promise<{ keys: ManagedSshKey[] }> {
    return { keys: await this.sshKeys.list() };
  }

  async sshKeysAdd(opts: { publicKey: string; comment?: string }): Promise<SshKeyAddResult> {
    return this.sshKeys.add(opts);
  }

  async sshKeysRemove(opts: { fingerprint: string }): Promise<SshKeyRemoveResult> {
    return this.sshKeys.remove(opts);
  }
}

/**
 * How the last run of the dev studio in this session ended (`lastTurnStatus`), from what the runner stored itself:
 * the overlay's turns, never the merged transcript (an imported Codex / Antigravity session drops our mirrored copy
 * once the CLI wrote its own, and the CLI's copy has no stop / failure mark). External sessions with no studio turns
 * have none.
 */
export function outcomeOf(loaded: { turns?: readonly DevTurn[]; externalId?: string; overlay: { turns: DevTurn[]; collab?: { status: CollabStatus; updatedAt: string } } | null }): DevSessionSummary['lastTurnStatus'] {
  if (!loaded.overlay) return undefined;
  const own = lastTurnStatusOf(loaded.overlay.turns, loaded.overlay.collab);
  if (own !== 'error' && own !== 'stopped' || !loaded.externalId || !loaded.turns) return own;
  // a desktop conversation that went on in its own app after the app's last turn: that turn (cut by a restart,
  // failed…) no longer says how the session ended (live 2026-12-09: "마지막 답이 오류로 끝났어요" on a session that
  // had answered for hours since)
  const ownIds = new Set(loaded.overlay.turns.map((t) => t.id));
  const lastOwn = [...loaded.overlay.turns].reverse().find((t) => t.role === 'assistant' || t.role === 'review');
  // the owner wrote again in that app after it: the CLI's own copy of the app's turn (same exchange) does not count
  const later = !!lastOwn && loaded.turns.some((t) => t.role === 'user' && !ownIds.has(t.id) && t.at > lastOwn.at);
  return later ? 'done' : own;
}

/**
 * How the last finished agent turn (assistant / review) ended; a collab pipeline that ended after it decides instead
 * (a pipeline can fail on its tests or PR step after every member answered). Undefined when there is none.
 */
export function lastTurnStatusOf(turns: readonly DevTurn[], collab?: { status: CollabStatus; updatedAt: string }): DevSessionSummary['lastTurnStatus'] {
  let last: DevTurn | undefined;
  for (let i = turns.length - 1; i >= 0 && !last; i--) {
    const t = turns[i]!;
    // a consultation answers beside the asking turn (it can be stored after it): the asking turn is the outcome
    if ((t.role === 'assistant' || t.role === 'review') && t.collabRole !== 'consult' && t.status && t.status !== 'running') last = t;
  }
  if (collab && collab.status !== 'running' && (!last || collab.updatedAt >= last.at)) {
    if (collab.status === 'failed') return 'error';
    if (collab.status === 'stopped') return 'stopped';
    return 'done';
  }
  if (!last) return undefined;
  return last.status === 'error' ? (last.aborted ? 'stopped' : 'error') : 'done';
}
