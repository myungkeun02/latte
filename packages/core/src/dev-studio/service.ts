/**
 * One machine's Dev Studio (`DevBackend`): sessions of every coding CLI on this Mac, runs, diffs, PRs, attachments and previews.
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
  defaultProjectSessionTitle, DevProjectStore, isCoordinatorCapableModel, isCoordinatorCapableSessionModel,
  isProjectMainSession, PROJECT_ID_RE, projectCoordinatorBlock, resolveProjectRepo, type DevStudioProject,
} from './dev-projects.js';
import { defaultCoordinatorBlock, recommendOrchestrationTeam } from './harness.js';
import { hasAside } from './tools-rule.js';
import { FanoutDesk, type FanoutHunkPatch } from './fanout.js';
import {
  buildFixChecksPrompt, buildHookFailureFixPrompt, commitWorkspace, createWorkspacePr, draftCommitOrPr,
  pushWorkspace, readGitBranchStatus, type CreatePrGateStatus, type GitRunner,
} from './git-loop.js';
import { modelFamily, type ModelFamily } from './external-hooks.js';
import type { PrePrGateRequest, PrePrSensitivity } from './pre-pr-gates.js';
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
  computeDiff, deleteStudioSession, discoverRepos, ExternalScanner, gitCmd, gitSnapshot, hiddenFromList,
  isAllowedRepoPath, listStudioSessions, loadStudioSession, matchRepoFiles, overlaySummary, pageTurns,
  renameStudioSession, studioSummary, subagentStatus,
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
import { GH_UNAUTH_ERROR } from './internal/gh-client.js';
import { trimStr } from './internal/json-store.js';
import { PollLoop, SingleFlight } from './internal/poll-loop.js';
import type {
  DevBrowserShowHandler, DevChildReportSender, DevCleanupChildrenHandler, DevDiff, DevFanoutCompare, DevFanoutGroup,
  DevIssueList, DevIssueRef, DevOpenAsk, DevPR, DevQueuedMessage, DevRateLimitReading, DevRepoInfo, DevSessionDetail,
  DevSessionSummary, DevSimulator, DevTurn, DevWaitForCiHandler, DevWebPreview, HostId,
} from './types.js';
import { DEV_EFFORTS, DEV_VENDORS, devModels, publicTurn, readCodexConfiguredModel, resolveDevModel, type CollabStatus, type DevApprovalMode, type DevEffort, type RecommendedOrchestrationTeam } from './types.js';

export interface DevHealthDetail {
  ok: boolean; latencyMs: number; uptimeSec?: number; codexEnabled?: boolean; codexModel?: string;
  error?: string; timedOut?: boolean; transient?: boolean;
}

export interface DevBackend {
  readonly hostId: HostId;
  list(opts?: { internal?: boolean; headless?: boolean; all?: boolean }): Promise<{ repos: DevRepoInfo[]; sessions: DevSessionSummary[] }>;
  asks?(): Promise<DevOpenAsk[]>;
  subagent(sessionId: string, subId: string, opts?: { before?: number; limit?: number }): Promise<DevSessionDetail | null>;
  detail(sessionId: string, opts?: { before?: number; limit?: number; peek?: boolean }): Promise<DevSessionDetail | null>;
  diff(sessionId: string): Promise<DevDiff>;
  prs(q: { sessionId?: string; repo?: string }): Promise<DevPR[]>;
  act(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
  subscribe(sessionId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void, onEnd?: () => void): () => void;
  subscribeSummaries(onSummary: (s: DevSessionSummary) => void, onEnd?: () => void): () => void;
  attachPut(bytes: Buffer, contentType: string, name: string): Promise<{ id: string; url: string; name: string; contentType?: string; size?: number }>;
  attachGet(id: string): Promise<{ bytes: Buffer; contentType: string; name: string } | undefined>;
  preview(): Promise<{ simulators: DevSimulator[]; web: DevWebPreview[] }>;
  simShot(udid: string): Promise<Buffer>;
  simOpen(udid: string, url: string): Promise<void>;
  web(req: ProxyRequest, prefix: string): Promise<ProxyResponse>;
  usage?(opts: { since: Date; until: Date }): Promise<DevUsageBatch>;
  prFeedback?(sessionId: string): Promise<PrFeedbackFetchResult>;
  prAutoArchive?(sessionId: string): Promise<PrAutoArchiveFetchResult>;
  prCi?(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult>;
  sshKeysList?(): Promise<{ keys: ManagedSshKey[] }>;
  sshKeysAdd?(opts: { publicKey: string; comment?: string }): Promise<SshKeyAddResult>;
  sshKeysRemove?(opts: { fingerprint: string }): Promise<SshKeyRemoveResult>;
  issues?(q: { sessionId?: string; repo?: string; state?: string; q?: string }): Promise<DevIssueList>;
  fanouts?(): Promise<DevFanoutGroup[]>;
  fanoutCompare?(fanoutId: string): Promise<DevFanoutCompare>;
  subscribeRateLimits?(onReading: (r: DevRateLimitReading) => void, onEnd?: () => void): () => void;
  latestRateLimits?(): DevRateLimitReading[];
  readonly codexEnabled?: boolean;
  readonly codexModel?: string | null;
  healthDetail?(): Promise<DevHealthDetail>;
  readonly projectStore?: DevProjectStore;
  stopAgyQuotaPoller?(): void;
  close?(): Promise<void>;
}

export function queuedItemModels(item: Pick<DevQueuedMessage, 'text' | 'targets' | 'model'> | undefined, sessionModel: string | undefined, overrideText?: string): string[] {
  const explicit: string[] = [...(item?.targets ?? []), ...(item?.model ? [item.model] : [])];
  const text = overrideText !== undefined ? overrideText : item?.text;
  if (text) explicit.push(...parseMentions(text, []).targets);
  return explicit.length > 0 ? explicit : (sessionModel ? [sessionModel] : []);
}

export function linkSubagentTools(turns: DevTurn[], refs: SubagentRef[]): DevTurn[] {
  const byTool = new Map<string, string>();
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
export const COLLAB_INTERNAL_ACTIONS = ['collabPending', 'collabCardPosted', 'collabDecide', 'collabResolve'] as const;
export const PROJECT_INTERNAL_ACTIONS = ['checkRepos', 'syncProjects'] as const;

export function waitingOn(turn: DevTurn | undefined, proposals = turn?.proposals ?? [], ownerAsks = turn?.ownerAsks ?? []): DevSessionSummary['waiting'] {
  const open = [
    ...(turn?.permissions ?? []).filter((p) => p.state === 'pending').map((p) => ({ kind: 'permission' as const, id: p.id, title: p.title, at: p.at })),
    ...proposals.filter((p) => p.state === 'pending').map((p) => ({ kind: 'proposal' as const, id: p.id, title: p.title, at: p.at })),
    ...ownerAsks.filter((a) => a.state === 'pending').map((a) => ({ kind: 'owner_ask' as const, id: a.id, title: a.question, at: a.at })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const last = open.at(-1);
  return last ? { kind: last.kind, id: last.id, title: last.title, count: open.length, ...(last.at ? { since: last.at } : {}) } : undefined;
}

export const appError = (status: number, code: string, easy?: string): Error =>
  Object.assign(new Error(code), { status, code, ...(easy ? { easy } : {}) });

const str = trimStr;
const strList = (v: unknown, max = 8): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200).slice(0, max) : [];
const pickStr = (b: Record<string, unknown>, keys: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of keys) { const v = str(b[k]); if (v) out[k] = v; }
  return out;
};

export interface LocalDevOptions {
  axHome: string; hostId?: HostId; userHome?: string; extraRoots?: string[]; invoke?: CliInvoker; gh?: GhRunner;
  ghTokenForAccount?: GhCredentialResolverOptions['tokenForAccount']; preview?: PreviewService; persistCache?: boolean;
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>; exec?: CollabExec;
  collabTimeouts?: RunnerDeps['collabTimeouts']; onApprovalNeeded?: (sessionId: string) => void;
  onRateLimit?: (reading: DevRateLimitReading) => void; onTurnUsage?: (event: DevUsageEvent) => void;
  accountRouter?: DevAccountRouter; autoFallbackOnLimit?: boolean; readOnly?: boolean;
  providerKey?: (vendor: ApiVendor) => Promise<string | undefined>; apiCaller?: DevApiCaller;
  checkApiBudget?: (vendor: ApiVendor, signal?: AbortSignal) => Promise<boolean>;
  apiBaseUrl?: (vendor: ApiVendor) => string | undefined; apiDisabledReason?: string; fetch?: typeof fetch;
  linearToken?: () => Promise<string | undefined>; issuesFetch?: typeof fetch; git?: GitRunner;
  agyQuotaPoll?: boolean; agyQuotaExec?: Exec; codexEnabled?: boolean; codexQuotaPoll?: boolean;
  codexQuotaWire?: WireFactory; opencodeStatsPoll?: boolean; opencodeStatsExec?: Exec;
  browserShow?: DevBrowserShowHandler; projectStore?: DevProjectStore;
  archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  reportParent?: DevChildReportSender; cleanupChildren?: DevCleanupChildrenHandler; waitForCi?: DevWaitForCiHandler;
  stallThresholdMs?: number; stallRenotifyMs?: number; stallCheckIntervalMs?: number;
  resolveImageConfig?: () => Promise<{ apiKey?: string; model?: string }>; runTimeoutMs?: number;
}

export class LocalDevService implements DevBackend {
  readonly axHome: string;
  readonly hostId: HostId;
  readonly codexEnabled: boolean;
  get codexModel(): string | null { return this.codexEnabled ? readCodexConfiguredModel(this.userHome) : null; }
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
  private readonly bootTimers: NodeJS.Timeout[] = [];
  private readonly pollLoops: PollLoop[] = [];
  private readonly agyFlight = new SingleFlight<DevRateLimitReading | null>();
  private readonly codexFlight = new SingleFlight<DevRateLimitReading | null>();
  private readonly opencodeFlight = new SingleFlight<DevRateLimitReading | null>();
  private mainIdsCache?: { rev: number; ids: ReadonlySet<string> };

  constructor(private readonly o: LocalDevOptions) {
    this.axHome = o.axHome;
    this.hostId = o.hostId ?? 'local';
    this.userHome = o.userHome ?? os.homedir();
    this.codexEnabled = o.codexEnabled ?? (o.invoke ? true : hasCodexLogin(this.userHome));
    this.projectStore = o.projectStore ?? new DevProjectStore(path.join(o.axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
    this.sshKeys = new SshAuthorizedKeysStore({ userHome: this.userHome, axHome: o.axHome });
    this.scanner = new ExternalScanner(this.userHome, o.persistCache === false || o.readOnly ? undefined : path.join(o.axHome, 'dev-studio', 'scan-cache.json'));
    this.attach = new AttachStore(o.axHome);
    this.ghCredentials = new GhCredentialStore(o.ghTokenForAccount ? { tokenForAccount: o.ghTokenForAccount } : {});
    this.prCache = new PrCache(o.gh, Date.now, async (repoPath, hint) => this.ghCredentialFor({ repoPath, ...(hint?.projectId ? { session: { projectId: hint.projectId } } : {}) }));
    this.issueCache = new IssueCache({ ...(o.gh ? { gh: o.gh } : {}), ...(o.linearToken ? { linearToken: o.linearToken } : {}), ...(o.issuesFetch ? { fetch: o.issuesFetch } : {}) });
    this.previews = o.preview ?? new PreviewService(this.hostId, undefined, undefined, undefined, undefined, (p) => this.allowed(p));
    const runnerPassthrough: Partial<RunnerDeps> = {};
    for (const k of [
      'invoke', 'exec', 'collabTimeouts', 'audit', 'onTurnUsage', 'accountRouter', 'browserShow', 'autoFallbackOnLimit',
      'readOnly', 'providerKey', 'apiCaller', 'checkApiBudget', 'apiBaseUrl', 'apiDisabledReason', 'fetch',
      'archivedSessions', 'reportParent', 'cleanupChildren', 'waitForCi', 'stallThresholdMs', 'stallRenotifyMs',
      'stallCheckIntervalMs', 'runTimeoutMs', 'resolveImageConfig',
    ] as const) {
      if (o[k] !== undefined) (runnerPassthrough as Record<string, unknown>)[k] = o[k];
    }
    this.runner = new DevRunner({
      ...runnerPassthrough,
      axHome: o.axHome, userHome: this.userHome, bus: this.bus, attach: this.attach, scanner: this.scanner, hostId: this.hostId,
      extraRoots: o.extraRoots ?? [], codexEnabled: this.codexEnabled, projectStore: this.projectStore, prCache: this.prCache,
      onApprovalNeeded: (id) => { try { this.o.onApprovalNeeded?.(id); } catch { /* ignore */ } },
      onChange: (id) => { void this.emitSummary(id); },
      onRateLimit: (reading) => { this.bus.emitRateLimit(reading); try { o.onRateLimit?.(reading); } catch { /* ignore */ } },
      availableModels: () => devModels(this.userHome, { codexEnabled: this.codexEnabled, ...(this.codexModel !== undefined ? { codexModel: this.codexModel } : {}) }),
    });
    this.fanout = new FanoutDesk(this.runner, (id) => this.summaryOf(id), () => this.scanner.invalidate());
    if (!o.readOnly) {
      void this.runner.collab.recover().catch(() => undefined);
      const scheduleBoot = (ms: number, fn: () => Promise<unknown>) => {
        const t = setTimeout(() => { void fn().catch(() => undefined); }, ms);
        t.unref?.();
        this.bootTimers.push(t);
      };
      scheduleBoot(3000, () => listStudioSessions(o.axHome).then((all) => this.runner.resumeQueues(all)));
      if (o.persistCache !== false) scheduleBoot(5_000, () => this.scanner.list());
      const addPoller = (on: boolean, bootDelayMs: number, fn: () => Promise<unknown>) => {
        if (on) this.pollLoops.push(new PollLoop(fn, { intervalMs: 5 * 60_000, bootDelayMs, jitterMaxMs: 20_000 }).start());
      };
      addPoller(o.agyQuotaPoll ?? (o.persistCache !== false), 8_000, () => this.probeAgyQuota());
      addPoller(this.codexEnabled && (o.codexQuotaPoll ?? (o.persistCache !== false)), 10_000, () => this.probeCodexQuota());
      addPoller(o.opencodeStatsPoll ?? (o.persistCache !== false && (Boolean(o.opencodeStatsExec) || isAcpInstalled('opencode', this.userHome))), 12_000, () => this.probeOpenCodeUsage());
    }
  }

  probeAgyQuota(): Promise<DevRateLimitReading | null> {
    return this.agyFlight.run(async () => {
      const res = await fetchAgyQuota(this.o.agyQuotaExec ?? defaultExec, {
        userHome: this.userHome,
        ...(!this.o.readOnly && this.o.persistCache !== false ? { latchPath: path.join(this.o.axHome, 'dev-studio', 'agy-usage-latch.json') } : {}),
      });
      if (!res.ok) return null;
      const reading = devRateLimitFromAgyReading(res.reading, res.at, 'agy-cli');
      this.runner.recordRateLimit(reading);
      return reading;
    });
  }

  probeCodexQuota(): Promise<DevRateLimitReading | null> {
    if (!this.codexEnabled) return Promise.resolve(null);
    return this.codexFlight.run(async () => {
      const res = await fetchCodexQuota({ userHome: this.userHome, ...(this.o.codexQuotaWire ? { wireFactory: this.o.codexQuotaWire } : {}) });
      if (!res.ok) return null;
      this.runner.recordRateLimit(res.reading);
      return res.reading;
    });
  }

  probeOpenCodeUsage(): Promise<DevRateLimitReading | null> {
    return this.opencodeFlight.run(async () => {
      const res = await fetchOpenCodeUsage(this.o.opencodeStatsExec ?? defaultExec, { hostId: this.hostId, userHome: this.userHome });
      if (!res.ok) return null;
      this.runner.recordRateLimit(res.reading);
      return res.reading;
    });
  }

  stopAgyQuotaPoller(): void {
    for (const t of this.bootTimers.splice(0)) clearTimeout(t);
    for (const p of this.pollLoops.splice(0)) p.stop();
  }

  async close(): Promise<void> { this.stopAgyQuotaPoller(); await this.runner.close(); }

  private assertCodexAllowed(models: readonly (string | undefined)[]): void {
    if (!this.codexEnabled && models.some((m) => m && resolveDevModel(m).vendor === 'codex')) {
      throw appError(400, 'codex_disabled', '이 노드에서는 Codex가 꺼져 있어요. Codex가 로그인된 노드에서 실행하거나 codex.enabled 설정을 확인해 주세요.');
    }
  }

  private async assertSessionNotCodex(sessionId: string): Promise<void> {
    if (this.codexEnabled) return;
    const cur = await this.runner.load(sessionId);
    this.assertCodexAllowed([cur?.overlay?.model || cur?.summary.model]);
  }

  private allowed(p: string): boolean { return isAllowedRepoPath(p, this.userHome, this.o.extraRoots ?? []); }

  private async withRepoLock<T>(repoPath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw appError(409, 'aborted', '실행이 중지됐어요.');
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
      const done = (ok: boolean, v: unknown) => {
        if (abortWait) { signal.removeEventListener('abort', abortWait); abortWait = undefined; }
        if (!settled) { settled = true; ok ? resolve(v as T) : reject(v); }
      };
      abortWait = () => { if (!settled && !started) { settled = true; reject(appError(409, 'aborted', '실행이 중지됐어요.')); } };
      signal.addEventListener('abort', abortWait, { once: true });
      next.then((v) => done(true, v), (e) => done(false, e));
    });
  }

  private async withSessionGitLock<T>(sessionId: string, repoPath: string, busyMessage: string, fn: () => Promise<T>): Promise<T> {
    let run;
    try { run = this.runner.reserve(sessionId, 'running', { busyMessage: '커밋/푸시/PR 작업이 진행 중이에요. 끝난 뒤 다시 시도해 주세요.' }); }
    catch (e) { if ((e as { code?: string }).code === 'busy') throw appError(409, 'session_running', busyMessage); throw e; }
    this.runner.setStatus(sessionId, 'running');
    try { return await this.withRepoLock(repoPath, fn, run.controller.signal); }
    finally {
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

  private async mainSessionIds(): Promise<ReadonlySet<string>> {
    const rev = await this.projectStore.peekRevision().catch(() => -1);
    if (rev >= 0 && this.mainIdsCache?.rev === rev) return this.mainIdsCache.ids;
    const snap = await this.projectStore.snapshot().catch(() => null);
    if (!snap) return new Set();
    const out = new Set<string>(), prefix = `${this.hostId}/`;
    for (const p of snap.projects) {
      if (p.host !== this.hostId) continue;
      const main = p.mainSessionId?.trim();
      if (!main) continue;
      if (main.startsWith(prefix)) { out.add(main); out.add(main.slice(prefix.length)); }
      else if (!main.includes('/')) out.add(main);
    }
    this.mainIdsCache = { rev: snap.revision, ids: out };
    return out;
  }

  private async projectForGh(input: GhCredentialContext): Promise<DevStudioProject | undefined> {
    return (input.project as DevStudioProject | undefined) ?? (input.session?.projectId ? await this.projectStore.get(input.session.projectId).catch(() => undefined) : undefined);
  }

  async ghAccountFor(input: GhCredentialContext): Promise<string> {
    try { const project = await this.projectForGh(input); return resolveGhAccount({ ...input, ...(project ? { project } : {}) }); }
    catch { return resolveGhAccount(input); }
  }

  async ghCredentialFor(input: GhCredentialContext): Promise<GhCredential> {
    const project = await this.projectForGh(input);
    return this.ghCredentials.envFor({ ...input, ...(project ? { project } : {}) });
  }

  recommendedTeam(): RecommendedOrchestrationTeam {
    return recommendOrchestrationTeam(devModels(this.userHome, { codexEnabled: this.codexEnabled, ...(this.codexModel !== undefined ? { codexModel: this.codexModel } : {}) }));
  }

  setAutoOrchestrate(sessionId: string, enabled: boolean): Promise<boolean> { return this.runner.setAutoOrchestrate(sessionId, enabled); }
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void { this.runner.setArchivedSessions(fn); }

  private async decorate(s: DevSessionSummary, mainIds?: ReadonlySet<string>): Promise<DevSessionSummary> {
    const own = this.runner.status(s.id);
    const out: DevSessionSummary = { ...s, host: this.hostId, status: own !== 'idle' ? own : s.status === 'running' && s.source !== 'studio' ? 'running' : 'idle' };
    if (mainIds?.has(s.id)) out.projectMain = true; else delete out.projectMain;
    if (s.repoPath && s.branch) {
      const peek = this.prCache.peek(s.repoPath, await this.ghAccountFor({ session: s }));
      const pr = peek ? PrCache.forBranch(await peek, s.branch) : undefined;
      if (pr) out.pr = prLink(pr);
    }
    if (out.collab?.status === 'running' && !this.runner.isRunning(s.id)) out.collab = markInterrupted(structuredClone(out.collab));
    if (out.collab?.status === 'needs_owner' && out.collab.stage !== 'merged' && isPrClosedFor(out.pr, { ...(out.collab.prNumber ? { prNumber: out.collab.prNumber } : {}), ...(out.collab.prUrl ? { prUrl: out.collab.prUrl } : {}) })) {
      const pr = out.pr!;
      out.collab = { ...out.collab, status: 'done', detail: pr.state === 'MERGED' ? `PR #${pr.number}이 머지되어 확인 필요 상태를 자동 정리했어요.` : `PR #${pr.number}이 닫혀 확인 필요 상태를 자동 정리했어요.`, derived: true };
    }
    const live = own !== 'idle' ? this.runner.liveTurn(s.id) : undefined;
    if (live?.text) out.lastLine = live.text.replace(/\s+/g, ' ').slice(-100);
    const summaryAsks = this.runner.subsessions.summaryAsks(s.id);
    const waiting = waitingOn(live, this.runner.subsessions.pending(s.id), summaryAsks);
    if (waiting) out.waiting = waiting; else delete out.waiting;
    if (summaryAsks.length) { out.openAsks = summaryAsks.length; out.latestAsk = { ...summaryAsks.at(-1)! }; }
    else { delete out.openAsks; delete out.latestAsk; }
    const statusNote = own !== 'idle' ? this.runner.subsessions.statusNote(s.id) : undefined;
    if (statusNote) out.statusNote = statusNote;
    const stalledSince = own !== 'idle' ? this.runner.subsessions.stalledSince(s.id) : undefined;
    if (stalledSince) out.stalledSince = stalledSince; else delete out.stalledSince;
    const bg = this.runner.backgroundTasks(s.id);
    if (bg > 0) out.backgroundTasks = bg;
    const orch = this.runner.orchestration.latestSummary(s.id);
    if (orch) out.orchestration = orch;
    const fanout = this.fanout.summaryForSession(s.id, s.fanoutId);
    if (fanout) out.fanout = fanout;
    if (!out.parentId && !out.confined) { out.autoOrchestrate = out.autoOrchestrate !== false; out.recommendedTeam = out.recommendedTeam ?? this.recommendedTeam(); }
    return out;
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
      const [loaded, parent] = await Promise.all([
        this.runner.load(sid).catch(() => null),
        ask.parentSessionId && !ask.parentTitle ? this.runner.load(ask.parentSessionId).catch(() => null) : Promise.resolve(null),
      ]);
      out.push({
        ...ask, sessionId: sid,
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
    const claimed = new Set<string>(this.runner.runningCliIds());
    for (const s of studio) {
      for (const [vendor, rid] of Object.entries(s.resume ?? {})) if (`${vendor}:${rid}` !== s.id) claimed.add(`${vendor}:${rid}`);
      for (const id of s.pastResume ?? []) if (id !== s.id) claimed.add(id);
      for (const [key, rid] of Object.entries(s.consults ?? {})) { const v = key.split('>')[1]?.split(':')[0]; if (v) claimed.add(`${v}:${rid}`); }
    }
    const byId = new Map<string, DevSessionSummary>();
    const includeHeadless = opts.internal === true || opts.headless === true;
    const overlaid = new Set(studio.map((s) => s.id));
    for (const e of external) {
      if (claimed.has(e.id) || (!includeHeadless && (this.scanner.isInternal(e.id) || e.headless === true) && !overlaid.has(e.id))) continue;
      byId.set(e.id, e);
    }
    for (const s of studio) {
      const base = byId.get(s.id);
      if (base) byId.set(s.id, overlaySummary(base, s));
      else if (s.source === 'studio') byId.set(s.id, studioSummary(s));
    }
    let sessions = await Promise.all([...byId.values()].map((s) => this.decorate(s, mainIds)));
    if (!opts.all) {
      const now = Date.now();
      const hide = new Set(sessions.filter((s) => hiddenFromList(s, typeof this.scanner.desktopState === 'function' ? this.scanner.desktopState(s.id) : undefined, now)).map((s) => s.id));
      for (const s of sessions) if (s.parentId && !hide.has(s.id)) hide.delete(s.parentId);
      sessions = sessions.filter((s) => !hide.has(s.id));
    }
    sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    if (!this.o.readOnly) {
      for (const r of [...new Set(sessions.slice(0, 40).filter((s) => s.branch && s.branch !== 'main' && s.repoPath && this.allowed(s.repoPath)).map((s) => s.repoPath))].slice(0, 8)) void this.prCache.list(r);
    }
    return { repos: repos.map((r) => ({ ...r, host: this.hostId })), sessions };
  }

  async detail(sessionId: string, opts: { before?: number; limit?: number; peek?: boolean } = {}): Promise<DevSessionDetail | null> {
    let loaded: Awaited<ReturnType<DevRunner['load']>> = null, live: DevTurn | undefined, side: DevTurn[] = [], streamSeq = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = this.bus.lastSeq(sessionId);
      loaded = await this.runner.load(sessionId);
      const cur = this.runner.liveTurn(sessionId);
      live = cur ? { ...cur, tools: cur.tools?.map((t) => ({ ...t })) ?? [] } : undefined;
      side = this.runner.sideTurns(sessionId).map((t) => ({ ...t, tools: t.tools?.map((x) => ({ ...x })) ?? [] }));
      streamSeq = this.bus.lastSeq(sessionId);
      if (streamSeq === before) break;
    }
    if (!loaded) return null;
    const running = [...side, ...(live ? [live] : [])].filter((x) => !loaded!.turns.some((t) => t.id === x.id));
    const turns = running.length ? [...loaded.turns, ...running] : loaded.turns;
    const subRefs = sessionId.startsWith('studio:') ? [] : await this.scanner.subagentRefs(sessionId).catch(() => []);
    const page = pageTurns(subRefs.length ? linkSubagentTools(turns, subRefs) : turns, opts.before, Math.min(400, Math.max(1, opts.limit ?? 80)));
    const subagents = subRefs.length && !opts.peek ? await this.scanner.subagents(sessionId).catch(() => []) : [];
    const repoPath = loaded.summary.repoPath;
    const snap = !opts.peek && repoPath && this.allowed(repoPath) ? await gitSnapshot(repoPath) : { branch: '', status: '', diffStat: '', diff: '', dirtyCount: 0 };
    if (!opts.peek && !this.o.readOnly && loaded.overlay?.unreadMessages && opts.before === undefined) await this.runner.markRead(sessionId);
    const last = outcomeOf(loaded);
    const summary = await this.decorate({ ...loaded.summary, turnCount: turns.length, ...(snap.branch ? { branch: snap.branch } : {}), ...(last ? { lastTurnStatus: last } : {}) }, await this.mainSessionIds());
    const cleared = Boolean(loaded.overlay?.clearedAt);
    const rawAttach = repoPath && this.allowed(repoPath)
      ? buildAttachInfo({ sessionId: loaded.summary.id, source: loaded.summary.source, model: loaded.summary.model, repoPath, ...(!cleared && loaded.externalId ? { externalId: loaded.externalId } : {}), ...(loaded.overlay?.resume ? { resume: loaded.overlay.resume } : {}), cleared })
      : undefined;
    const attach = rawAttach?.vendor === 'agy' && rawAttach.cliSessionId && !agyCliHasConversation(this.userHome, rawAttach.cliSessionId)
      ? { cwd: rawAttach.cwd, vendor: 'agy' as const, command: 'agy', resumable: false } : rawAttach;
    const plugins = !opts.peek && repoPath && this.allowed(repoPath) ? publicRepoPlugins(loadRepoPluginManifest(repoPath)) : undefined;
    return {
      ...summary, ...(opts.peek || this.o.readOnly ? {} : { unreadMessages: 0 }),
      turns: page.turns.map(publicTurn), firstIndex: page.firstIndex, hasMore: page.hasMore,
      gitStatus: snap.status, gitDiffStat: snap.diffStat, gitDiff: snap.diff,
      ...(subagents.length ? { subagents } : {}), ...(attach ? { attach } : {}), ...(plugins ? { plugins } : {}), streamSeq,
    };
  }

  async subagent(sessionId: string, subId: string, opts: { before?: number; limit?: number } = {}): Promise<DevSessionDetail | null> {
    if (!/^[A-Za-z0-9_:.-]{1,120}$/.test(subId)) return null;
    const t = await this.scanner.subagentTranscript(sessionId, subId);
    if (!t) return null;
    const parent = await this.summaryOf(sessionId);
    const page = pageTurns(t.turns, opts.before, Math.min(400, Math.max(1, opts.limit ?? 80)));
    const model = (t.ref.model && DEV_VENDORS.some((v) => t.ref.model!.startsWith(`${v}:`)) ? t.ref.model : undefined) || t.state.model || parent?.model || 'claude:opus';
    return {
      id: subId, host: this.hostId, source: parent?.source ?? 'claude-code', title: t.ref.title,
      repoName: parent?.repoName ?? '', repoPath: parent?.repoPath ?? '', model, participants: [model],
      status: subagentStatus(t.ref, t.state), updatedAt: t.state.updatedAt || t.state.lastEntryAt || new Date(t.ref.file.mtimeMs).toISOString(),
      turnCount: t.turns.length, lastLine: t.state.lastLine, parentId: sessionId, deletable: false,
      turns: page.turns.map(publicTurn), firstIndex: page.firstIndex, hasMore: page.hasMore, gitStatus: '', gitDiffStat: '', gitDiff: '',
    };
  }

  async diff(sessionId: string): Promise<DevDiff> {
    const loaded = await this.runner.load(sessionId);
    if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
    return loaded.summary.repoPath && this.allowed(loaded.summary.repoPath) ? computeDiff(loaded.summary.repoPath) : { stat: '', files: [], patch: '', truncated: false };
  }

  async prs(q: { sessionId?: string; repo?: string }): Promise<DevPR[]> {
    let repoPath = q.repo ?? '', branch: string | undefined, projectId: string | undefined;
    if (q.sessionId) {
      const s = await this.summaryOf(q.sessionId);
      if (!s) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
      repoPath = s.repoPath; branch = s.branch; projectId = s.projectId;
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
    const sessions = (await listStudioSessions(this.o.axHome)).map(studioSummary);
    return this.issueCache.list(repoPath, { state: q.state === 'closed' || q.state === 'all' ? q.state : 'open', ...(q.q ? { q: q.q } : {}), sessions });
  }

  async fanouts(): Promise<DevFanoutGroup[]> { return this.fanout.listGroups().map((g) => ({ ...g, host: this.hostId })); }
  async fanoutCompare(fanoutId: string): Promise<DevFanoutCompare> { const c = await this.fanout.compare(fanoutId); return { ...c, group: { ...c.group, host: this.hostId } }; }

  private async loadAllowedSession(b: Record<string, unknown>, busyMsg?: string) {
    const sessionId = str(b.sessionId);
    if (!sessionId) throw appError(400, 'invalid_input', '세션 ID가 필요해요.');
    const loaded = await this.runner.load(sessionId);
    if (!loaded) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
    if (busyMsg && loaded.summary.status === 'running') throw appError(409, 'session_running', busyMsg);
    const repoPath = loaded.summary.repoPath;
    if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
    return { sessionId, loaded, repoPath };
  }

  private async sendOrQueuePrompt(sessionId: string, prompt: string): Promise<{ queued?: DevQueuedMessage; queue?: DevQueuedMessage[] }> {
    const q = async () => { const res = await this.runner.enqueue(sessionId, { text: prompt }); return { queued: res.item, queue: res.queue }; };
    if (this.runner.isRunning(sessionId)) return q();
    try { await this.runner.send({ sessionId, prompt }); return {}; }
    catch (e) { if ((e as { code?: string }).code === 'busy') return q(); throw e; }
  }

  async act(action: string, b: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = this.runner;
    const audit = (kind: string, ref: string, detail: Record<string, unknown>) => this.o.audit?.(kind, ref, detail).catch(() => undefined);
    const reqSid = () => { const id = str(b.sessionId); if (!id) throw appError(400, 'invalid_input', '세션 ID가 필요해요.'); return id; };
    const reqRepo = () => { const p = str(b.repoPath); if (!p || !this.allowed(p)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.'); return p; };

    switch (action) {
      case 'childReport': {
        const [parentId, childId, reportId, wakeText] = [str(b.parentId), str(b.childId), str(b.reportId), str(b.wakeText)];
        if (!parentId || !childId || !reportId || !wakeText) throw appError(400, 'invalid_input', '하위 세션 보고 형식을 확인해 주세요.');
        return {
          delivered: await r.subsessions.deliverChildReport({
            parentId, childId, childTitle: str(b.childTitle) || childId,
            ...(str(b.childBranch) ? { childBranch: str(b.childBranch) } : {}),
            childHost: (str(b.childHost) || this.hostId) as HostId,
            reportId, messageText: str(b.messageText), wakeText,
            ...(str(b.to) ? { to: str(b.to) } : {}), ...(b.update === true ? { update: true } : {}),
          }),
        };
      }
      case 'create': {
        const prompt = str(b.prompt);
        if (!prompt) throw appError(400, 'prompt_required', '할 일을 적어 주세요.');
        const projectId = str(b.projectId).toLowerCase() || undefined;
        if (projectId && !PROJECT_ID_RE.test(projectId)) throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
        const project = projectId ? await this.projectStore.get(projectId).catch(() => undefined) : undefined;
        const warning = projectId && !project ? `프로젝트(${projectId}) 설정을 이 노드에서 찾지 못해 지휘 지침 없이 세션을 시작했어요.` : undefined;
        let repoPath = str(b.repoPath);
        if (project) {
          repoPath = repoPath ? (resolveProjectRepo(project, repoPath) ?? (() => { throw appError(400, 'invalid_repo', `이 프로젝트에 등록된 저장소가 아니에요: ${repoPath}`); })()) : project.primaryRepo;
        }
        if (!repoPath || !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로를 골라 주세요.');
        const models = strList(b.models, 4);
        if (!models.length && str(b.model)) models.push(str(b.model));
        if (!models.length && project) models.push(project.roles.coordinator);
        if (project && project.orchestration !== 'off' && models.length && !isCoordinatorCapableModel(models[0]!)) {
          throw appError(400, 'invalid_coordinator', '이 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 중 하나를 지휘자로 골라 주세요.');
        }
        this.assertCodexAllowed(models);
        const title = str(b.title) || (project ? defaultProjectSessionTitle(project, prompt) : undefined);
        const created = await r.create({
          repoPath, prompt, models, ...(title ? { title } : {}), images: strList(b.images),
          worktree: typeof b.worktree === 'boolean' ? b.worktree : (project?.worktree ?? false),
          ...pickStr(b, ['branch', 'baseRef', 'branchPrefix']),
          ...(b.confined === true ? { confined: true } : {}), ...(b.prFeedback === true ? { prFeedback: true } : {}),
          ...(typeof b.autoOrchestrate === 'boolean' ? { autoOrchestrate: b.autoOrchestrate } : {}),
          ...(projectId ? { projectId } : {}),
        });
        await audit('devstudio.create', created.id, { models: created.participants, repoPath: created.repoPath, ...(projectId ? { projectId } : {}) });
        return { sessionId: created.id, session: await this.detail(created.id), ...(warning ? { warning } : {}) };
      }
      case 'send': {
        const sessionId = str(b.sessionId), prompt = str(b.prompt), repoPath = str(b.repoPath);
        if (!sessionId || !prompt) throw appError(400, 'invalid_input', '세션과 지시 내용을 확인해 주세요.');
        if (repoPath && !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
        if (b.collab !== undefined && b.collab !== null) {
          const spec = parseCollabSpec(b.collab);
          this.assertCodexAllowed(spec.members);
          if ((await r.load(sessionId))?.overlay?.approvalMode === 'plan' && spec.kind !== 'discuss') {
            throw appError(409, 'plan_mode', '계획만 모드예요. 자동이나 모두 묻기로 바꾼 뒤 구현을 맡겨 주세요.');
          }
          await r.collab.start({ sessionId, prompt, spec, images: strList(b.images), ...(repoPath ? { repoPath } : {}) });
          await audit('devstudio.send', sessionId, { collab: spec.kind, members: spec.members });
          return { session: await this.detail(sessionId) };
        }
        const targets = strList(b.targets, 4), mentionTargets = parseMentions(prompt, []).targets, explicitModel = str(b.model) || undefined;
        this.assertCodexAllowed([...targets, explicitModel, ...mentionTargets]);
        if (!targets.length && !explicitModel && !mentionTargets.length) await this.assertSessionNotCodex(sessionId);
        const mode = b.mode === 'relay' ? 'relay' : 'each';
        const sendPayload = { targets, mode: mode as 'relay' | 'each', images: strList(b.images), ...(explicitModel ? { model: explicitModel } : {}), ...(repoPath ? { repoPath } : {}) };
        const queueIt = async () => {
          const { item, queue } = await r.enqueue(sessionId, { text: prompt, ...sendPayload });
          await audit('devstudio.queue', sessionId, { op: 'add', id: item.id });
          return { queued: item, queue, session: await this.summaryOf(sessionId) };
        };
        if (b.queue === true || r.isBusy(sessionId)) return queueIt();
        try { await r.send({ sessionId, prompt, ...sendPayload }); }
        catch (e) { if ((e as { code?: string }).code === 'busy') return queueIt(); throw e; }
        await audit('devstudio.send', sessionId, { targets, mode });
        return { session: await this.detail(sessionId, { peek: true, limit: 30 }) };
      }
      case 'invite':
      case 'uninvite': {
        const sessionId = str(b.sessionId), model = str(b.model);
        if (!sessionId || !model) throw appError(400, 'invalid_input', '세션과 모델을 골라 주세요.');
        if (action === 'invite') this.assertCodexAllowed([model]);
        return { participants: await r.setParticipants(sessionId, resolveDevModel(model).id, action === 'invite') };
      }
      case 'message': {
        const toSessionId = str(b.toSessionId), text = str(b.text);
        if (!toSessionId || !text) throw appError(400, 'invalid_input', '받는 세션과 메시지를 확인해 주세요.');
        if (b.run === true) await this.assertSessionNotCodex(toSessionId);
        const from = b.from && typeof b.from === 'object' ? (b.from as Record<string, unknown>) : undefined;
        const res = await r.message({ toSessionId, text, run: b.run === true, ...(from ? { from: { sessionId: str(from.sessionId), title: str(from.title) || '다른 세션', host: str(from.host) || this.hostId } } : {}) });
        await audit('devstudio.message', toSessionId, { run: b.run === true, from: from ? str(from.sessionId) : '' });
        return { turn: publicTurn(res.turn), running: res.running };
      }
      case 'fork': {
        const parentId = str(b.parentId), prompt = str(b.prompt);
        if (!parentId || !prompt) throw appError(400, 'invalid_input', '부모 세션과 할 일을 확인해 주세요.');
        const forkModel = str(b.model) || undefined;
        this.assertCodexAllowed([forkModel]);
        if (!forkModel) await this.assertSessionNotCodex(parentId);
        const child = await r.fork({ parentId, prompt, ...(forkModel ? { model: forkModel } : {}), worktree: b.worktree !== false, ...pickStr(b, ['branch', 'title']), images: strList(b.images) });
        await audit('devstudio.fork', child.id, { parentId, branch: child.branch ?? '' });
        return { sessionId: child.id, session: await this.detail(child.id) };
      }
      case 'stop': {
        const sessionId = reqSid();
        const stopped = r.stopByOwner(sessionId) || (await r.collab.cancelApproval(sessionId));
        if (stopped) await audit('devstudio.stop', sessionId, {});
        return { stopped };
      }
      case 'queue': {
        const sessionId = str(b.sessionId), id = str(b.id), op = str(b.op);
        if (!sessionId || !id || !['edit', 'delete', 'now'].includes(op)) throw appError(400, 'invalid_input', '어떤 대기 메시지를 어떻게 할지 알려 주세요.');
        if (!this.codexEnabled && (op === 'edit' || op === 'now')) {
          const editText = op === 'edit' ? str(b.text) : undefined;
          if (editText) this.assertCodexAllowed(parseMentions(editText, []).targets);
          const cur = await r.load(sessionId);
          if (cur) {
            const sm = cur.overlay?.model || cur.summary.model, q = cur.overlay?.queue ?? [];
            const models = queuedItemModels(q.find((x) => x.id === id), sm, editText);
            if (op === 'edit' && q[0] && q[0].id !== id && !q[0].error) models.push(...queuedItemModels(q[0], sm));
            this.assertCodexAllowed(models);
          }
        }
        let queue, interrupted = false;
        if (op === 'edit') queue = await r.editQueued(sessionId, id, str(b.text));
        else if (op === 'delete') queue = await r.deleteQueued(sessionId, id);
        else ({ queue, interrupted } = await r.runQueuedNow(sessionId, id));
        await audit('devstudio.queue', sessionId, { op, id });
        return { queue, ...(op === 'now' ? { interrupted } : {}) };
      }
      case 'approvalMode': {
        const sessionId = str(b.sessionId), mode = str(b.mode);
        if (!sessionId || !['auto', 'ask', 'plan'].includes(mode)) throw appError(400, 'invalid_input', '세션과 승인 방식(auto | ask | plan)을 알려 주세요.');
        const set = await r.setApprovalMode(sessionId, mode as DevApprovalMode);
        await audit('devstudio.approvalMode', sessionId, { mode: set });
        return { approvalMode: set };
      }
      case 'effort': {
        const sessionId = str(b.sessionId), effort = str(b.effort);
        if (!sessionId || (effort && !(DEV_EFFORTS as readonly string[]).includes(effort))) throw appError(400, 'invalid_input', '세션과 생각 깊이(low | medium | high | xhigh | max)를 알려 주세요.');
        const set = await r.setEffort(sessionId, (effort || undefined) as DevEffort | undefined);
        await audit('devstudio.effort', sessionId, { effort: set ?? 'default' });
        return { effort: set ?? null };
      }
      case 'prFeedback':
      case 'setAutoOrchestrate': {
        const sessionId = str(b.sessionId);
        if (!sessionId || typeof b.enabled !== 'boolean') {
          throw appError(400, 'invalid_input', action === 'prFeedback' ? '세션과 PR 자동 피드백 여부(enabled: true | false)를 알려 주세요.' : '세션과 자동 오케스트레이션 여부(enabled: true | false)를 알려 주세요.');
        }
        if (action === 'prFeedback') {
          const enabled = await r.setPrFeedback(sessionId, b.enabled);
          await audit('devstudio.pr_feedback.opt', sessionId, { enabled });
          return { prFeedback: enabled };
        }
        const enabled = await this.setAutoOrchestrate(sessionId, b.enabled);
        await audit('devstudio.auto_orchestrate', sessionId, { enabled });
        return { autoOrchestrate: enabled, recommendedTeam: this.recommendedTeam() };
      }
      case 'warm': {
        const sessionId = reqSid();
        return { warmed: await r.warm(sessionId).catch((e) => { console.error(`[dev-studio] warm ${sessionId}: ${(e as Error)?.message ?? e}`); return false; }) };
      }
      case 'clearContext': {
        const sessionId = reqSid();
        const turn = await r.clearContext(sessionId);
        await audit('devstudio.clearContext', sessionId, {});
        return { turn: publicTurn(turn) };
      }
      case 'files': {
        const loaded = await r.load(reqSid());
        const repo = loaded ? (loaded.overlay?.repoPath || loaded.summary.repoPath) : '';
        return { files: repo && this.allowed(repo) ? await matchRepoFiles(repo, str(b.q)) : [] };
      }
      case 'instructions': {
        const { sessionId, loaded, repoPath } = await this.loadAllowedSession(b);
        const participants = loaded.summary.participants?.length ? loaded.summary.participants : [loaded.summary.model];
        const sessionSource = loaded.overlay?.source ?? loaded.summary.source;
        const vendors = [...new Set(participants.map((m) => resolveDevModel(m).vendor))];
        const canCoord = !loaded.overlay?.parentId && !loaded.summary.parentId && !loaded.overlay?.confined && !loaded.summary.confined
          && loaded.overlay?.autoOrchestrate !== false && participants.some((m) => isCoordinatorCapableSessionModel(m, { source: sessionSource }));
        const project = canCoord && loaded.overlay?.projectId ? await this.projectStore.get(loaded.overlay.projectId).catch(() => undefined) : undefined;
        const projectInstructions = canCoord
          ? (project ? (project.orchestration !== 'off' ? projectCoordinatorBlock(project, { isMain: isProjectMainSession(project, sessionId, this.hostId) }) : undefined) : defaultCoordinatorBlock(this.recommendedTeam(), { hasAside: hasAside() }))
          : undefined;
        const brief = loaded.overlay?.parentId ? loaded.turns.find((t) => t.role === 'user')?.text : undefined;
        const repoRoot = await gitCmd(repoPath, ['rev-parse', '--show-toplevel'], 3000).then((x) => x.trim()).catch(() => '');
        return {
          instructions: await collectInstructions({
            cwd: repoPath, vendors, home: this.userHome, ...(brief ? { brief } : {}), ...(repoRoot ? { repoRoot } : {}),
            ...(projectInstructions ? { projectInstructions, projectInstructionsLabel: project ? '프로젝트 오케스트레이션 지침' : '기본 멀티모델 오케스트레이션 지침' } : {}),
          }),
        };
      }
      case 'permission': {
        const sessionId = str(b.sessionId), permissionId = str(b.permissionId), decision = str(b.decision);
        if (!sessionId || !permissionId || !['allow', 'allow_session', 'deny'].includes(decision)) throw appError(400, 'invalid_input', '어떤 요청에 어떻게 답할지 알려 주세요.');
        const answered = r.answerPermission(sessionId, permissionId, decision as 'allow' | 'allow_session' | 'deny');
        if (!answered) throw appError(409, 'stale_permission', '이미 처리됐거나 끝난 요청이에요.');
        await audit('devstudio.permission', sessionId, { decision, tool: answered.tool });
        return { permission: answered };
      }
      case 'subsession': {
        const sessionId = str(b.sessionId), proposalId = str(b.proposalId), decision = str(b.decision);
        if (!sessionId || !proposalId || (decision !== 'create' && decision !== 'decline')) throw appError(400, 'invalid_input', '어떤 제안에 어떻게 답할지 알려 주세요.');
        if (decision === 'create') {
          const subModel = str(b.model) || undefined;
          this.assertCodexAllowed([subModel, !subModel ? r.subsessions.pending(sessionId).find((p) => p.id === proposalId)?.model : undefined]);
        }
        const proposal = await r.subsessions.answer(sessionId, proposalId, { decision, ...pickStr(b, ['title', 'model']) });
        if (!proposal) throw appError(409, 'stale_proposal', '이미 처리됐거나 끝난 제안이에요.');
        await audit('devstudio.subsession', sessionId, { decision, model: proposal.model, childId: proposal.childId ?? '' });
        return { proposal, ...(proposal.childId ? { sessionId: proposal.childId } : {}) };
      }
      case 'checkRepos': {
        const repos = Array.isArray(b.repos) ? b.repos.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 30) : [];
        return {
          results: await Promise.all(repos.map(async (p) => {
            const trimmed = p.trim();
            let allowed = this.allowed(trimmed), exists = false, isRepo = false;
            if (allowed) {
              try {
                const real = await fs.realpath(trimmed);
                if (!this.allowed(real)) allowed = false;
                else { exists = (await fs.stat(real)).isDirectory(); if (exists) isRepo = await fs.lstat(path.join(real, '.git')).then((s) => s.isDirectory()).catch(() => false); }
              } catch { exists = false; isRepo = false; }
            }
            return { path: trimmed, allowed, exists, isRepo };
          })),
        };
      }
      case 'syncProjects': {
        if (!Array.isArray(b.projects)) throw appError(400, 'invalid_input', '동기화할 프로젝트 목록(projects)이 필요해요.');
        return { synced: await this.projectStore.replaceAll(b.projects as DevStudioProject[]) };
      }
      case 'collabPending': return { pending: await r.collab.pending() };
      case 'collabCardPosted': {
        const [sessionId, token, cardId] = [str(b.sessionId), str(b.token), str(b.cardId)];
        if (!sessionId || !token || !cardId || cardId.length > 120) throw appError(400, 'invalid_input', '카드 정보를 확인해 주세요.');
        return { recorded: await r.collab.cardPosted(sessionId, token, cardId) };
      }
      case 'collabDecide': {
        const token = str(b.token), decision = b.decision === 'merge' ? 'merge' : b.decision === 'hold' ? 'hold' : null;
        if (!token || !decision) throw appError(400, 'invalid_input', '카드 답을 확인해 주세요.');
        return { ...(await r.collab.decide(token, decision)) };
      }
      case 'collabResolve': {
        const sessionId = reqSid();
        return {
          resolved: await r.collab.resolveNeedsOwner(sessionId, {
            status: b.status === 'stopped' ? 'stopped' : 'done', includeApproval: b.includeApproval === true,
            ...(str(b.detail) ? { detail: str(b.detail) } : {}), reason: str(b.reason) || 'resolved',
          }),
        };
      }
      case 'delete': {
        const sessionId = reqSid();
        r.cancelUsageLimitTimer(sessionId); r.stop(sessionId);
        await r.collab.cancelApproval(sessionId).catch(() => undefined);
        r.subsessions.clearSession(sessionId); r.agents?.closeOwner(sessionId);
        const { overlay, deleted } = await r.withSession(sessionId, async () => {
          r.cancelUsageLimitTimer(sessionId); r.stop(sessionId); r.subsessions.clearSession(sessionId);
          const cur = await loadStudioSession(this.o.axHome, sessionId).catch(() => null);
          r.clearDeletedSession(sessionId); r.agents?.closeOwner(sessionId);
          return { overlay: cur, deleted: await deleteStudioSession(this.o.axHome, sessionId) };
        });
        let wt: { removed: boolean; reason?: string } | undefined;
        if (deleted && b.removeWorktree !== false && overlay?.worktree && overlay.repoPath) {
          const parentRepo = parentRepoOfWorktree(overlay.repoPath);
          const rm = () => removeSessionWorktree(overlay.repoPath, { force: b.forceWorktree === true });
          wt = parentRepo ? await this.withRepoLock(parentRepo, rm) : await rm();
        }
        await this.projectStore.clearMainSessionFor([sessionId, `${this.hostId}/${sessionId}`], null, { host: this.hostId }).catch(() => undefined);
        await audit('devstudio.delete', sessionId, { deleted, ...(wt ? { worktreeRemoved: wt.removed, worktreeReason: wt.reason } : {}) });
        this.scanner.invalidate();
        return { deleted, ...(wt ? { worktreeRemoved: wt.removed, ...(wt.reason ? { worktreeReason: wt.reason } : {}) } : {}) };
      }
      case 'setProject': {
        const sessionIds = [...new Set(strList(b.sessionIds, 200))];
        if (!sessionIds.length) throw appError(400, 'invalid_input', '프로젝트에 넣을 세션 ID 목록(sessionIds)이 필요해요.');
        if (b.projectId !== null && typeof b.projectId !== 'string') throw appError(400, 'invalid_input', '프로젝트 ID(projectId)를 문자열 또는 null로 알려 주세요.');
        const targetProjectId = (typeof b.projectId === 'string' ? b.projectId.trim().toLowerCase() : '') || null;
        if (targetProjectId !== null) {
          if (!PROJECT_ID_RE.test(targetProjectId)) throw appError(400, 'invalid_id', '프로젝트 ID 형식이 올바르지 않아요.');
          if (!(await this.projectStore.get(targetProjectId).catch(() => undefined))) throw appError(400, 'project_not_found', `알 수 없는 프로젝트예요: ${targetProjectId}`);
        }
        for (const sid of sessionIds) if (!(await r.load(sid))) throw appError(404, 'not_found', `세션을 찾지 못했어요: ${sid}`);
        const updatedIds: string[] = [];
        try {
          for (const sid of sessionIds) { await r.setProject(sid, targetProjectId, { emit: false }); updatedIds.push(sid); }
        } finally {
          if (updatedIds.length) {
            await this.projectStore.clearMainSessionFor(updatedIds.flatMap((sid) => [sid, `${this.hostId}/${sid}`]), targetProjectId, { host: this.hostId }).catch(() => undefined);
            this.scanner.invalidate();
            for (const sid of updatedIds) void this.emitSummary(sid);
            await audit('devstudio.setProject', targetProjectId ?? 'none', { count: updatedIds.length, sessionIds: updatedIds });
          }
        }
        return { ok: true };
      }
      case 'resume': {
        const sessionId = reqSid(), automated = b.automated === true;
        await this.assertSessionNotCodex(sessionId);
        const res = await r.resumeInterrupted(sessionId, { ...(automated ? { automated: true } : {}) });
        await audit('devstudio.resume', sessionId, { attempt: res.attempt, ...(automated ? { automated: true } : {}) });
        return { ...res, session: await this.detail(sessionId) };
      }
      case 'pruneWorktrees': {
        const repoPath = reqRepo();
        const activePaths = new Set((await listStudioSessions(this.o.axHome)).map((s) => s.repoPath).filter(Boolean));
        const res = await pruneOrphanWorktrees(repoPath, activePaths, { force: b.force === true });
        await audit('devstudio.prune_worktrees', repoPath, { removed: res.removed.length, skipped: res.skipped.length });
        return res;
      }
      case 'rename': {
        const sessionId = str(b.sessionId), title = str(b.title);
        if (!sessionId || !title) throw appError(400, 'invalid_input', '세션 이름과 ID를 확인해 주세요.');
        const saved = await r.withSession(sessionId, async () => {
          const existing = await r.load(sessionId);
          if (!existing) throw appError(404, 'not_found', '세션을 찾지 못했어요.');
          return renameStudioSession(this.o.axHome, sessionId, title, { repoPath: existing.summary.repoPath, model: existing.summary.model, source: existing.summary.source });
        });
        void this.emitSummary(sessionId);
        return { title: saved.title };
      }
      case 'review': {
        const sessionId = str(b.sessionId), reviewerModel = str(b.reviewerModel) || str(b.model), repoPath = str(b.repoPath);
        if (!sessionId || !reviewerModel) throw appError(400, 'invalid_input', '검토할 세션과 모델을 골라 주세요.');
        this.assertCodexAllowed([reviewerModel]);
        if (repoPath && !this.allowed(repoPath)) throw appError(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
        await r.review({ sessionId, reviewerModelId: reviewerModel, ...(str(b.focus) ? { focus: str(b.focus) } : {}), ...(repoPath ? { repoPath } : {}) });
        await audit('devstudio.review', sessionId, { reviewerModel });
        return { session: await this.detail(sessionId) };
      }
      case 'answerAsk': {
        await r.subsessions.ready();
        const askId = str(b.askId) || str(b.id), choice = str(b.choice), text = str(b.text) || str(b.answer);
        if (!askId || (!choice && !text)) throw appError(400, 'invalid_input', '질문 ID와 답변(choice 또는 text)을 입력해 주세요.');
        let sessionId = str(b.sessionId) || r.subsessions.findAskSession(askId) || '';
        if (!sessionId) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
        let ask;
        try { ask = await r.subsessions.answerAskAsync(sessionId, askId, { choice, text }); }
        catch (e) {
          const ae = e as { status?: unknown; code?: unknown; easy?: unknown };
          if (typeof ae.status === 'number' && typeof ae.code === 'string') throw appError(ae.status, ae.code, typeof ae.easy === 'string' ? ae.easy : undefined);
          throw e;
        }
        if (!ask) throw appError(404, 'not_found', '이미 답했거나 만료된 질문이에요.');
        if (!str(b.sessionId) && ask.sessionId) sessionId = ask.sessionId;
        await audit('devstudio.owner_ask', sessionId, { askId, ...(choice ? { choice } : {}) });
        return { ask, ...(ask.sessionId ? { sessionId: ask.sessionId } : {}) };
      }
      case 'applyReview': {
        const sessionId = str(b.sessionId), reviewTurnId = str(b.reviewTurnId);
        if (!sessionId || !reviewTurnId) throw appError(400, 'invalid_input', '반영할 검토 결과를 찾지 못했어요.');
        const executorModel = str(b.executorModel) || undefined;
        this.assertCodexAllowed([executorModel]);
        if (!executorModel) await this.assertSessionNotCodex(sessionId);
        const res = await r.applyReview({ sessionId, reviewTurnId, ...(executorModel ? { executorModelId: executorModel } : {}) });
        await audit('devstudio.apply_review', sessionId, { reviewTurnId, ...(res.queued ? { queued: true, queueId: res.queued.id } : {}), ...(res.deduplicated ? { deduplicated: true } : {}) });
        return { ...(res.queued ? { queued: res.queued, queue: res.queue } : {}), ...(res.deduplicated ? { deduplicated: true } : {}), session: await this.detail(sessionId) };
      }
      case 'fanoutCreate': {
        const prompt = str(b.prompt);
        if (!prompt) throw appError(400, 'prompt_required', '할 일을 적어 주세요.');
        const repoPath = reqRepo(), models = strList(b.models, 4);
        this.assertCodexAllowed(models);
        const created = await this.fanout.create({ repoPath, prompt, models, images: strList(b.images), ...pickStr(b, ['title', 'baseRef', 'branchPrefix']) });
        await audit('devstudio.fanout_create', created.group.id, { models, count: created.sessionIds.length, repoPath });
        return { fanoutId: created.group.id, fanout: { ...created.group, host: this.hostId }, sessionIds: created.sessionIds, sessionId: created.sessionIds[0] };
      }
      case 'fanoutPick': {
        const fanoutId = str(b.fanoutId), mode = str(b.mode) as 'keep' | 'merge' | 'cherryPick';
        if (!fanoutId || !['keep', 'merge', 'cherryPick'].includes(mode)) throw appError(400, 'invalid_input', '비교 그룹과 적용 방식을 확인해 주세요.');
        const hunks: FanoutHunkPatch[] = (Array.isArray(b.hunks) ? b.hunks : [])
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
          .map((x) => ({ file: str(x.file), patch: typeof x.patch === 'string' ? x.patch : '' }))
          .filter((x) => x.patch.length > 0);
        const res = await this.fanout.pick({
          fanoutId, mode, ...pickStr(b, ['winnerSessionId', 'targetBranch']), ...(hunks.length ? { hunks } : {}),
          ...(typeof b.discardOthers === 'boolean' ? { discardOthers: b.discardOthers } : {}),
          ...(b.forceDiscard === true ? { forceDiscard: true } : {}), ...(b.allowProtected === true ? { allowProtected: true } : {}),
        });
        await audit('devstudio.fanout_pick', fanoutId, { mode, winnerSessionId: res.winnerSessionId ?? '', discarded: res.discarded.length });
        return { ...res, fanout: { ...res.group, host: this.hostId } };
      }
      case 'fanoutDiscard': {
        const fanoutId = str(b.fanoutId);
        if (!fanoutId) throw appError(400, 'invalid_input', '비교 그룹 ID가 필요해요.');
        const res = await this.fanout.discard(fanoutId, {
          ...pickStr(b, ['sessionId', 'keepSessionId']),
          ...(b.confirmWinner === true ? { confirmWinner: true } : {}), ...(b.forceDiscard === true ? { forceDiscard: true } : {}),
        });
        await audit('devstudio.fanout_discard', fanoutId, { discarded: res.discarded.length });
        return { ...res, fanout: { ...res.group, host: this.hostId } };
      }
      case 'gitDraft': {
        const { loaded, repoPath } = await this.loadAllowedSession(b);
        return { draft: await draftCommitOrPr(repoPath, b.kind === 'pr' ? 'pr' : 'commit', loaded.overlay?.issueRef, this.o.git) };
      }
      case 'gitCommit': {
        const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 커밋해 주세요.';
        const { sessionId, loaded, repoPath } = await this.loadAllowedSession(b, busyMsg);
        const message = typeof b.message === 'string' ? b.message : '';
        let files: string[] | undefined;
        if (b.files !== undefined) {
          if (!Array.isArray(b.files) || !b.files.every((x): x is string => typeof x === 'string')) throw appError(400, 'invalid_file', '스테이징할 파일 목록 형식이 올바르지 않아요.');
          files = b.files;
        }
        const res = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => commitWorkspace(repoPath, { message, ...(typeof b.stageAll === 'boolean' ? { stageAll: b.stageAll } : {}), ...(files !== undefined ? { files } : {}) }, this.o.git));
        const fixPrompt = res.hookFailed ? buildHookFailureFixPrompt({ message, output: res.output ?? '', stagedFiles: res.stagedFiles ?? [] }) : undefined;
        let fixQueued: boolean | undefined;
        if (!res.committed && res.hookFailed && b.fixWithAi === true && fixPrompt) {
          if (!this.codexEnabled && resolveDevModel(loaded.overlay?.model || loaded.summary.model).vendor === 'codex') fixQueued = false;
          else fixQueued = await this.sendOrQueuePrompt(sessionId, fixPrompt).then(() => true).catch(() => false);
        }
        await audit('devstudio.git_commit', sessionId, { committed: res.committed, hookFailed: res.hookFailed === true, sha: res.sha ?? '' });
        return { ...res, ...(fixQueued !== undefined ? { fixQueued } : {}), ...(fixPrompt ? { fixPrompt } : {}) };
      }
      case 'gitPush': {
        const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 푸시해 주세요.';
        const { sessionId, repoPath } = await this.loadAllowedSession(b, busyMsg);
        const res = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => pushWorkspace(repoPath, { forceWithLease: b.forceWithLease === true }, this.o.git));
        await audit('devstudio.git_push', sessionId, { pushed: res.pushed, branch: res.branch, forceWithLease: b.forceWithLease === true });
        return { ...res };
      }
      case 'gitCreatePr': {
        const busyMsg = '에이전트가 작업 중이에요. 턴이 끝난 뒤 PR을 만들어 주세요.';
        const { sessionId, loaded, repoPath } = await this.loadAllowedSession(b, busyMsg);
        const sessionModel = loaded.overlay?.model || loaded.summary.model;
        const prePr = parsePrePrInput(b.prePr, modelFamily(sessionModel));
        const strict = b.strict === true;
        const skipGates = b.skipGates === true;
        let pr;
        try {
          pr = await this.withSessionGitLock(sessionId, repoPath, busyMsg, () => createWorkspacePr(repoPath, {
            title: str(b.title),
            ...(typeof b.body === 'string' ? { body: b.body } : {}),
            ...(str(b.base) ? { base: str(b.base) } : {}),
            draft: b.draft === true,
            ...(strict ? { strict: true } : {}),
            ...(skipGates ? { skipGates: true } : {}),
            ...(prePr ? { prePr } : {}),
          }, { ...(this.o.git ? { git: this.o.git } : {}), ...(this.o.gh ? { gh: this.o.gh } : {}) }));
        } catch (e) {
          const blockedGates = (e as { gates?: CreatePrGateStatus })?.gates;
          if (blockedGates) {
            await Promise.resolve(audit('devstudio.git_create_pr_blocked', sessionId, {
              blockingCount: blockedGates.blockingViolations.length,
              warningCount: blockedGates.advisoryWarnings.length,
              requiresOwnerApproval: blockedGates.requiresOwnerApproval,
              rules: blockedGates.blockingViolations.map((v) => v.rule).slice(0, 8),
            })).catch(() => undefined);
          }
          throw e;
        }
        this.prCache.invalidate(repoPath);
        const parentRepo = parentRepoOfWorktree(repoPath);
        if (parentRepo) this.prCache.invalidate(parentRepo);
        await audit('devstudio.git_create_pr', sessionId, {
          prNumber: pr.number, url: pr.url, draft: pr.isDraft,
          ...(pr.gates ? {
            gatePassed: pr.gates.passed,
            gateBypassed: pr.gates.bypassed,
            warningCount: pr.gates.advisoryWarnings.length,
            requiresOwnerApproval: pr.gates.requiresOwnerApproval,
          } : {}),
        });
        return { pr, ...(pr.gates ? { gates: pr.gates } : {}) };
      }
      case 'gitFixChecks': {
        const { sessionId, loaded, repoPath } = await this.loadAllowedSession(b);
        if (!this.codexEnabled) this.assertCodexAllowed([loaded.overlay?.model || loaded.summary.model]);
        this.prCache.invalidate(repoPath);
        const projectId = loaded.overlay?.projectId ?? loaded.summary.projectId;
        const prs = await this.prCache.list(repoPath, projectId ? { projectId } : undefined);
        const prNum = typeof b.prNumber === 'number' ? b.prNumber : undefined;
        const pr = prNum ? prs.find((p) => p.number === prNum) : PrCache.forBranch(prs, (await readGitBranchStatus(repoPath, this.o.git).catch(() => ({ branch: '' }))).branch || loaded.summary.branch);
        if (!pr) throw appError(404, 'pr_not_found', '연결된 PR을 찾지 못했어요.');
        const sent = await this.sendOrQueuePrompt(sessionId, buildFixChecksPrompt(pr, str(b.note) || undefined));
        await audit('devstudio.git_fix_checks', sessionId, { prNumber: pr.number, ...(sent.queued ? { queued: true, queueId: sent.queued.id } : {}) });
        return { sent: true, ...(sent.queued ? { queued: sent.queued, queue: sent.queue } : {}), prNumber: pr.number, session: await this.detail(sessionId) };
      }
      case 'createFromIssue': {
        const repoPath = reqRepo();
        const rawIssue = b.issue && typeof b.issue === 'object' && !Array.isArray(b.issue) ? (b.issue as Record<string, unknown>) : null;
        if (!rawIssue) throw appError(400, 'issue_required', '세션을 시작할 이슈 정보를 확인해 주세요.');
        const source = rawIssue.source === 'linear' ? 'linear' : 'github', identifier = str(rawIssue.identifier), title = str(rawIssue.title);
        if (!identifier || !title) throw appError(400, 'issue_required', '이슈 번호와 제목이 필요해요.');
        if (!/^[A-Za-z0-9#._-]{1,40}$/.test(identifier)) throw appError(400, 'invalid_issue_id', '이슈 식별자 형식이 올바르지 않아요.');
        const number = typeof rawIssue.number === 'number' && Number.isFinite(rawIssue.number) && rawIssue.number >= 1 ? Math.trunc(rawIssue.number) : undefined;
        const rawUrl = str(rawIssue.url), url = /^https?:\/\/\S+$/i.test(rawUrl) ? rawUrl.slice(0, 500) : '';
        const issueRef: DevIssueRef = { source, identifier, ...(number ? { number } : {}), url, title: title.slice(0, 120) };
        const explicitBranch = str(b.branch);
        const branch = explicitBranch || issueBranchName({ source, identifier, ...(number ? { number } : {}), title, ...(str(rawIssue.suggestedBranch) ? { suggestedBranch: str(rawIssue.suggestedBranch) } : {}) });
        const prompt = buildIssueSeedPrompt({ source, identifier, title, ...(typeof rawIssue.body === 'string' ? { body: rawIssue.body } : {}), url }, str(b.promptExtra) || undefined);
        const models = strList(b.models, 4);
        if (!models.length && str(b.model)) models.push(str(b.model));
        this.assertCodexAllowed(models);
        const createOpts = (branchName: string) => ({ repoPath, prompt, models, title: `${identifier} ${title}`.slice(0, 72), worktree: b.worktree !== false, branch: branchName, ...(str(b.baseRef) ? { baseRef: str(b.baseRef) } : {}), issueRef });
        let created;
        try { created = await r.create(createOpts(branch)); }
        catch (e) {
          const msg = String((e as { easy?: unknown; message?: unknown })?.easy ?? (e as Error)?.message ?? '');
          if (!explicitBranch && /already exists|이미 있/i.test(msg)) created = await r.create(createOpts(`${branch.slice(0, 95).replace(/[/-]+$/, '')}-${crypto.randomBytes(2).toString('hex')}`));
          else throw e;
        }
        await audit('devstudio.create_from_issue', created.id, { source, identifier, branch: created.branch ?? '' });
        return { sessionId: created.id, session: await this.detail(created.id) };
      }
      default:
        throw appError(404, 'unknown_action', '지원하지 않는 동작이에요.');
    }
  }

  subscribe(sessionId: string, afterSeq: number | undefined, onEvent: (e: SeqEvent) => void): () => void {
    if (afterSeq !== undefined) for (const e of this.bus.replay(sessionId, afterSeq)) onEvent(e);
    return this.bus.subscribe(sessionId, onEvent);
  }
  subscribeSummaries(onSummary: (s: DevSessionSummary) => void): () => void { return this.bus.subscribeSummaries(onSummary); }
  subscribeRateLimits(onReading: (r: DevRateLimitReading) => void): () => void { return this.bus.subscribeRateLimits(onReading); }
  latestRateLimits(): DevRateLimitReading[] { return this.runner.rateLimits(); }

  async healthDetail(): Promise<DevHealthDetail> {
    return { ok: true, latencyMs: 0, uptimeSec: Math.floor(process.uptime()), codexEnabled: this.codexEnabled, ...(this.codexModel ? { codexModel: this.codexModel } : {}) };
  }

  attachPut(bytes: Buffer, contentType: string, name: string) { return this.attach.put(bytes, contentType, name); }
  attachGet(id: string) { return this.attach.get(id); }
  preview() { return this.previews.list(); }
  simShot(udid: string) { return this.previews.screenshot(udid); }
  simOpen(udid: string, url: string) { return this.previews.openUrl(udid, url); }
  web(req: ProxyRequest, prefix: string) { return proxyWeb(req, prefix); }

  usage(opts: { since: Date; until: Date }): Promise<DevUsageBatch> {
    return collectLocalDevUsage({ axHome: this.o.axHome, hostId: this.hostId, ledger: this.runner.usageLedger, scanner: this.scanner, since: opts.since, until: opts.until, rateLimits: this.runner.rateLimits() });
  }

  async prFeedback(sessionId: string): Promise<PrFeedbackFetchResult> {
    const s = await this.summaryOf(sessionId).catch(() => null);
    if (!s?.repoPath || !s.branch || !this.allowed(s.repoPath) || !existsSync(s.repoPath)) return { items: [], ghStatus: 'ok', skipped: true };
    return fetchPrFeedbackReadOnly({ repoPath: s.repoPath, branch: s.branch, ghCredential: await this.ghCredentialFor({ session: s, repoPath: s.repoPath }), ...(this.o.gh ? { gh: this.o.gh } : {}) });
  }

  async prAutoArchive(sessionId: string): Promise<PrAutoArchiveFetchResult> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    const s = loaded?.summary;
    if (!loaded || !s?.repoPath || !this.allowed(s.repoPath) || !existsSync(s.repoPath)) return { ghStatus: 'ok', skipped: true };
    const reviewChild = s.workerRole === 'review' || isReviewOnlyTitle(s.title);
    const branchCandidates = await probeWorktreeBranches(s.repoPath, this.o.git, { includePushed: !reviewChild }).catch(() => [] as string[]);
    const prUrls = reviewChild ? [] : extractPrUrlsFromTexts([...loaded.turns.filter((t) => t.role === 'assistant').map((t) => t.text ?? ''), s.lastLine ?? '', s.statusNote ?? '']);
    const project = await this.runner.getProject(s.projectId);
    const ghCredential = await this.ghCredentialFor({ session: s, ...(project ? { project } : {}), repoPath: s.repoPath, ...(prUrls.length ? { prUrls } : {}) });
    return fetchPrAutoArchiveReadOnly({
      repoPath: s.repoPath, ghCredential, ...(s.branch ? { branch: s.branch } : {}),
      ...(branchCandidates.length ? { branchCandidates } : {}), ...(prUrls.length ? { prUrls } : {}),
      ...(this.o.gh ? { gh: this.o.gh } : {}), ...(this.o.git ? { git: this.o.git } : {}),
    });
  }

  async prCi(sessionId: string, repo: string, prNumber: number): Promise<PrCiFetchResult> {
    const session = sessionId ? (await this.runner.load(sessionId).catch(() => null))?.summary : undefined;
    const project = session?.projectId ? await this.runner.getProject(session.projectId) : undefined;
    const ghCredential = await this.ghCredentialFor({ ...(session ? { session } : {}), ...(project ? { project } : {}), repoSlug: repo, ...(session?.repoPath ? { repoPath: session.repoPath } : {}) });
    if (ghCredential.unavailable) return { ghStatus: 'unauthenticated', error: GH_UNAUTH_ERROR };
    return fetchPrCiStatusReadOnly({ repo, prNumber, ghCredential, ...(this.o.gh ? { gh: this.o.gh } : {}) });
  }

  async sshKeysList(): Promise<{ keys: ManagedSshKey[] }> { return { keys: await this.sshKeys.list() }; }
  sshKeysAdd(opts: { publicKey: string; comment?: string }): Promise<SshKeyAddResult> { return this.sshKeys.add(opts); }
  sshKeysRemove(opts: { fingerprint: string }): Promise<SshKeyRemoveResult> { return this.sshKeys.remove(opts); }
}

const MODEL_FAMILIES = new Set<ModelFamily>(['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'opencode', 'xai', 'alibaba']);
const PRE_PR_SENSITIVITIES = new Set<PrePrSensitivity>(['sensitive', 'masked', 'public']);

function parsePrePrInput(
  raw: unknown,
  fallbackMakerFamily: ModelFamily,
): Omit<PrePrGateRequest, 'changedFiles' | 'diffText'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const isFamily = (v: unknown): v is ModelFamily => typeof v === 'string' && MODEL_FAMILIES.has(v as ModelFamily);
  const makerFamily: ModelFamily = isFamily(r.makerFamily) ? r.makerFamily : fallbackMakerFamily;
  const reviewerFamilies: ModelFamily[] = Array.isArray(r.reviewerFamilies) ? r.reviewerFamilies.filter(isFamily) : [];
  const restrictedFamilies: ModelFamily[] | undefined = Array.isArray(r.restrictedFamilies)
    ? r.restrictedFamilies.filter(isFamily)
    : undefined;
  const extraProtectedPaths: string[] | undefined = Array.isArray(r.extraProtectedPaths)
    ? r.extraProtectedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : undefined;
  const sensitivity: PrePrSensitivity = typeof r.sensitivity === 'string' && PRE_PR_SENSITIVITIES.has(r.sensitivity as PrePrSensitivity)
    ? (r.sensitivity as PrePrSensitivity)
    : 'public';
  return {
    ciPassed: r.ciPassed === true,
    makerFamily,
    reviewerFamilies,
    sensitivity,
    ...(restrictedFamilies ? { restrictedFamilies } : {}),
    ...(extraProtectedPaths ? { extraProtectedPaths } : {}),
    ...(typeof r.requireVisualEvidence === 'boolean' ? { requireVisualEvidence: r.requireVisualEvidence } : {}),
    ...(typeof r.allowOwnerVisualReview === 'boolean' ? { allowOwnerVisualReview: r.allowOwnerVisualReview } : {}),
    ...(typeof r.hasVisualBeforeAfter === 'boolean' ? { hasVisualBeforeAfter: r.hasVisualBeforeAfter } : {}),
    ...(typeof r.isUiChange === 'boolean' ? { isUiChange: r.isUiChange } : {}),
  };
}

export function outcomeOf(loaded: { turns?: readonly DevTurn[]; externalId?: string; overlay: { turns: DevTurn[]; collab?: { status: CollabStatus; updatedAt: string } } | null }): DevSessionSummary['lastTurnStatus'] {
  if (!loaded.overlay) return undefined;
  const own = lastTurnStatusOf(loaded.overlay.turns, loaded.overlay.collab);
  if ((own !== 'error' && own !== 'stopped') || !loaded.externalId || !loaded.turns) return own;
  const ownIds = new Set(loaded.overlay.turns.map((t) => t.id));
  const lastOwn = [...loaded.overlay.turns].reverse().find((t) => t.role === 'assistant' || t.role === 'review');
  return Boolean(lastOwn && loaded.turns.some((t) => t.role === 'user' && !ownIds.has(t.id) && t.at > lastOwn.at)) ? 'done' : own;
}

export function lastTurnStatusOf(turns: readonly DevTurn[], collab?: { status: CollabStatus; updatedAt: string }): DevSessionSummary['lastTurnStatus'] {
  const last = [...turns].reverse().find((t) => (t.role === 'assistant' || t.role === 'review') && t.collabRole !== 'consult' && t.status && t.status !== 'running');
  if (collab && collab.status !== 'running' && (!last || collab.updatedAt >= last.at)) {
    return collab.status === 'failed' ? 'error' : collab.status === 'stopped' ? 'stopped' : 'done';
  }
  return !last ? undefined : last.status === 'error' ? (last.aborted ? 'stopped' : 'error') : 'done';
}
