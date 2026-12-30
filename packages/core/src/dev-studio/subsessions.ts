/**
 * Sub-sessions, owner asks, status notes, stall watchdog, and MCP/CLI tool dispatch
 * for Claude, Codex, OpenCode, and agy sessions.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  ASK_OWNER_TOOL, BROWSER_QA_TOOL, BROWSER_SHOW_TOOL, CLEANUP_CHILDREN_TOOL, CONSULT_TOOL,
  GENERATE_IMAGE_TOOL, ORCHESTRATE_TOOLS, REPORT_STATUS_TOOL, SIMULATOR_TOOLS, SubsessionBroker,
  WAIT_FOR_CI_TOOL, type McpServerSpec, type SubsessionToolResult,
} from './agents/subsession-broker.js';
import { insideWorkspace, isSecretPath } from './agents/policy.js';
import { runBrowserQa } from './browser-qa.js';
import { detectCiWaitsFromText, parseGithubRepoSlug, parsePrInput } from './ci-wake.js';
import { generateNanoBananaImage, VALID_IMAGE_EXTENSIONS } from './image-gen.js';
import { JsonFileStore, lruAdd, oneLine, readJsonFileSync, str, trimStr } from './internal/json-store.js';
import { PollLoop, raceTimeout } from './internal/poll-loop.js';
import { bootSimulator, captureSimulatorScreenshot, launchSimulatorApp, listSimulators, openSimulatorUrl } from './simulator.js';
import type { DevRunner } from './runner.js';
import { gitCmd, loadStudioSession, studioSessionsDir } from './scanner.js';
import {
  DEV_BROWSER_SHOW_REASONS, DEV_VENDORS, defaultModelForVendor, resolveDevModel,
  type DevBrowserShowReason, type DevChildReportPayload, type DevOwnerAsk, type DevSubsessionProposal,
  type DevTurn, type DevWorkerRole, type StoredStudioSession, type Vendor,
} from './types.js';

export const FEATURE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const REVIEW_ID_RE = /(?:^|[-_.])(?:review|reviewer|cross-review|pr-review)(?:$|[-_.\d])/i;
const REVIEW_TITLE_RE = /(?:교차\s*검토|코드\s*리뷰|PR\s*리뷰|\breview(?:er)?\b)/i;
const YES_NO_OPTION_RE = /^(?:네|예|응|어|좋아|좋아요|좋습니다|오케이|ok|okay|yes|y|승인|허용|진행|진행해|진행할게|해|해주세요|해요|고고|맞아|맞아요|아니|아니요|아니오|아뇨|no|n|취소|중단|하지마|하지마세요|안돼|안돼요|거절|보류|나중|나중에|later|hold|stop)$/i;
const APPROVAL_PHRASE_RE = /(?:진행|배포|머지|커밋|푸시|삭제|시작|실행|적용|변경|수정|고치|만들|작성|추가|설치|업데이트|돌릴|돌려|해|하|할)\s*(?:도\s*)?(?:될까요|되나요|괜찮을까요|괜찮나요|할까요|할까|하면\s*(?:될까요|괜찮을까요)|해도\s*(?:될까요|괜찮을까요|돼요|괜찮아요))|괜찮을까요|괜찮나요|괜찮은가요|괜찮을지|괜찮아요\s*[?？]|괜찮아\s*[?？]|(?:^|[\s"'“”])할까요\s*[?？]?$|\b(?:should i|shall i|can i|is it ok(?:ay)?|ok to|go ahead|proceed\?|approve\?|yes\s*(?:or|\/)\s*no)\b/i;
const DIRECTION_INTERROGATIVE_RE = /어떤|어느|무엇|뭐|어디|언제|누가|얼마|몇|어떻게|왜|중\s|중에|아니면|또는|\b(?:vs|which|or)\b|\//i;

export const MAX_DEPTH = 3, MAX_REPORT_WAKES = 3, MIN_ASK_OPTIONS = 2, MAX_ASK_OPTIONS = 4;
export const OWNER_ASK_TTL_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_STALL_THRESHOLD_MS = 20 * 60_000, DEFAULT_STALL_RENOTIFY_MS = 30 * 60_000;
export const APPROVAL_ASK_ERROR = '승인·진행 여부는 오너에게 묻지 말고 에이전트가 스스로 결정하세요. ask_owner는 방향/요구사항 선택(2-4개 선택지 + 주관식)에만 써 주세요.';
const MAX_PENDING = 3, ANSWER_TIMEOUT_MS = 10 * 60_000, CREATE_WAIT_MS = 30_000, MAX_IMAGE_B64 = 6 * 1024 * 1024, MAX_DELIVERED = 500;

export function normalizeFeatureKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  return slug && FEATURE_KEY_RE.test(slug) ? slug : undefined;
}

export function inferWorkerRole(input: { role?: unknown; id?: string; title?: string }): DevWorkerRole {
  const explicit = trimStr(input.role).toLowerCase();
  if (explicit === 'review' || explicit === 'reviewer') return 'review';
  if (explicit === 'implement' || explicit === 'impl' || explicit === 'worker') return 'implement';
  if (explicit === 'formalize' || explicit === 'formalizer') return 'formalize';
  if (explicit === 'perf' || explicit === 'perf-demon' || explicit === 'perf_demon' || explicit === 'benchmark') return 'perf';
  return (input.id && REVIEW_ID_RE.test(input.id)) || (input.title && REVIEW_TITLE_RE.test(input.title)) ? 'review' : 'implement';
}

export function canonicalRepoRoot(cwd: string): string {
  if (!cwd) return '';
  const norm = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(.*?)\/(?:\.claude\/worktrees|\.ax-worktrees|\.worktrees)\/[^/]+(?:\/.*)?$/.exec(norm)?.[1] ?? norm;
}

export interface FindReusableChildQuery {
  coordinatorSessionId: string; projectId?: string; feature?: string;
  role: DevWorkerRole; repoPath?: string; explicitRepo?: boolean; branch?: string;
}

export function findMatchingChild(
  sessions: readonly StoredStudioSession[],
  query: FindReusableChildQuery,
  isArchived: (s: StoredStudioSession) => boolean,
): StoredStudioSession | undefined {
  const targetProject = trimStr(query.projectId) || undefined, targetFeature = normalizeFeatureKey(query.feature);
  const targetBranch = trimStr(query.branch) || undefined, targetRepo = query.repoPath ? canonicalRepoRoot(query.repoPath) : '';
  if (!targetFeature && !(targetRepo && targetBranch)) return undefined;
  const eligible = sessions.filter((s) =>
    s.parentId === query.coordinatorSessionId && (trimStr(s.projectId) || undefined) === targetProject
    && !isArchived(s) && (s.workerRole ?? inferWorkerRole({ title: s.title })) === query.role);
  if (targetFeature) {
    const matches = eligible.filter((s) => normalizeFeatureKey(s.feature) === targetFeature
      && (!query.explicitRepo || !targetRepo || !s.repoPath || canonicalRepoRoot(s.repoPath) === targetRepo));
    return matches.length ? ((targetRepo && matches.find((s) => s.repoPath && canonicalRepoRoot(s.repoPath) === targetRepo)) || matches[0]) : undefined;
  }
  return eligible.find((s) => Boolean(s.branch) && s.branch === targetBranch && Boolean(s.repoPath) && canonicalRepoRoot(s.repoPath) === targetRepo);
}

export function approvalAskRejection(question: string, options?: readonly string[]): string | undefined {
  const q = oneLine(question);
  if (!q) return undefined;
  const opts = options ?? [];
  if (opts.length > 0 && opts.every((o) => YES_NO_OPTION_RE.test(o.trim()))) return APPROVAL_ASK_ERROR;
  if (opts.length >= MIN_ASK_OPTIONS) return undefined;
  return APPROVAL_PHRASE_RE.test(q) && !DIRECTION_INTERROGATIVE_RE.test(q) ? APPROVAL_ASK_ERROR : undefined;
}

export function parseAskOptions(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('선택지(options)는 2개 이상 4개 이하의 문자열 배열이어야 해요.');
  if (raw.length < MIN_ASK_OPTIONS || raw.length > MAX_ASK_OPTIONS) throw new Error(`선택지(options)는 ${MIN_ASK_OPTIONS}개 이상 ${MAX_ASK_OPTIONS}개 이하로 주세요.`);
  const out: string[] = [], seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('선택지(options)는 문자열이어야 해요.');
    const trimmed = oneLine(item).slice(0, 60);
    if (!trimmed) throw new Error('선택지(options)에 빈 항목이 있어요.');
    const key = trimmed.toLowerCase();
    if (seen.has(key)) throw new Error('선택지(options)에 같은 항목이 두 번 있어요.');
    seen.add(key); out.push(trimmed);
  }
  return out;
}

export function normalizeAskAnswer(
  ask: Pick<DevOwnerAsk, 'options'>,
  input: string | { choice?: unknown; text?: unknown; answer?: unknown },
): { answer: string; choice?: string } | null {
  if (typeof input === 'string') { const answer = input.trim().slice(0, 2000); return answer ? { answer } : null; }
  const rawChoice = trimStr(input.choice);
  if (rawChoice) {
    if (!ask.options?.includes(rawChoice)) {
      throw Object.assign(new Error('선택지에 없는 답변이에요.'), { status: 400, code: 'invalid_choice', easy: '선택지에 없는 답변이에요.' });
    }
    return { answer: rawChoice, choice: rawChoice };
  }
  const text = (trimStr(input.text) || trimStr(input.answer)).slice(0, 2000);
  return text ? { answer: text } : null;
}

export function childModel(ai: unknown, parentModel: string): string {
  const v = trimStr(ai).toLowerCase();
  if ((DEV_VENDORS as readonly string[]).includes(v)) return defaultModelForVendor(v as Vendor).id;
  const colon = v.indexOf(':');
  return colon > 0 && (DEV_VENDORS as readonly string[]).includes(v.slice(0, colon)) ? resolveDevModel(v).id : resolveDevModel(parentModel).id;
}

export function reportPrompt(texts: string[], kind: 'report' | 'update' = 'report'): string {
  const what = kind === 'report' ? 'sub-session report' : 'sub-session update';
  return `${texts.length > 1 ? `${texts.length} ${what}s arrived` : `A ${what} arrived`}:\n\n${texts.join('\n\n')}\n\n`
    + 'Continue if this leaves something for you to do; otherwise confirm it to the owner in one or two lines (in Korean).';
}

const lateAnswer = (p: DevSubsessionProposal): string => p.state === 'created'
  ? `The owner approved your proposal "${p.title}" after your turn had ended. Sub-session ${p.childId} started (${resolveDevModel(p.model).label}); its reports will arrive here. Do not do the same work yourself.`
  : `The owner declined your proposal "${p.title}" after your turn had ended. Do the work here if it is still needed, or ask the owner.`;

interface QueuedReport { id: string; text: string; to?: string; update?: boolean; }
interface StallState { stalledSince: string; lastActivityAt: number; lastNotifiedAt: number; notices: number; }
type AskWaitOutcome = { state: 'answered' | 'expired' | 'open'; answer?: string };
interface Waiting {
  sessionId: string; proposal: DevSubsessionProposal; turn: DevTurn;
  answering: boolean; late: boolean; creating?: Promise<unknown>; detached: boolean;
  detach: () => void; settle: (state: 'created' | 'declined' | 'expired', childId?: string) => void; expire: () => void;
}
interface OpenAskEntry {
  sessionId: string; ask: DevOwnerAsk; turnId?: string; turn?: DevTurn;
  wait?: { resolve: (outcome: AskWaitOutcome) => void };
  blocking?: boolean; detached: boolean; settled: boolean; timer?: NodeJS.Timeout;
}
interface SessionRepoInfo { repo?: string; repoPath?: string; repoRemote?: string; model?: string; }

const positiveMs = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
};
const envStallMs = (env: NodeJS.ProcessEnv, msKey: string, minKey: string): number | undefined =>
  positiveMs(env[msKey]) ?? (positiveMs(env[minKey]) !== undefined ? Math.round(positiveMs(env[minKey])! * 60_000) : undefined);

function normalizeQueuedItems(parentId: string, raw: unknown): QueuedReport[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedReport[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] as Partial<QueuedReport> | null;
    if (!r || typeof r !== 'object' || typeof r.text !== 'string' || !r.text.trim()) continue;
    const id = trimStr(r.id) || `legacy:${parentId}:${i}:${crypto.createHash('sha1').update(r.text).digest('hex').slice(0, 16)}`;
    out.push({ id, text: r.text, ...(typeof r.to === 'string' && r.to ? { to: r.to } : {}), ...(r.update === true ? { update: true } : {}) });
  }
  return out;
}

function parseRemoteOutbox(raw: unknown): DevChildReportPayload[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DevChildReportPayload[] = [];
  for (const item of raw) {
    const p = item as Partial<DevChildReportPayload> | null;
    if (p && typeof p.parentId === 'string' && typeof p.childId === 'string' && typeof p.reportId === 'string' && typeof p.wakeText === 'string') {
      out.push({
        parentId: p.parentId, childId: p.childId, childTitle: typeof p.childTitle === 'string' ? p.childTitle : p.childId,
        ...(typeof p.childBranch === 'string' ? { childBranch: p.childBranch } : {}),
        ...(typeof p.childHost === 'string' ? { childHost: p.childHost } : {}),
        reportId: p.reportId, messageText: typeof p.messageText === 'string' ? p.messageText : '', wakeText: p.wakeText,
        ...(typeof p.to === 'string' ? { to: p.to } : {}), ...(p.update === true ? { update: true } : {}),
      });
    }
  }
  return out;
}

const logErr = (label: string) => (e: unknown) => console.error(`[dev-studio] ${label}: ${(e as Error)?.message ?? e}`);

export class SubsessionDesk {
  private readonly broker: SubsessionBroker;
  private readonly waiting = new Map<string, Waiting>();
  private readonly openAsks = new Map<string, OpenAskEntry>();
  private hydratePromise: Promise<void> = Promise.resolve();
  private readonly statusNotes = new Map<string, { message: string; phase?: string; progress?: number; at: string }>();
  private readonly wakes = new Map<string, number>();
  private readonly queued = new Map<string, QueuedReport[]>();
  private readonly delivered = new Set<string>();
  private readonly reportInFlight = new Set<string>();
  private readonly waking = new Set<string>();
  private readonly stalls = new Map<string, StallState>();
  private stallRunning = false;
  private readonly pendingStore: JsonFileStore<Record<string, QueuedReport[]>>;
  private readonly deliveredStore: JsonFileStore<{ ids: string[] }>;
  private readonly remoteOutboxStore: JsonFileStore<DevChildReportPayload[]>;
  private readonly remoteOutbox: DevChildReportPayload[] = [];
  private flushingRemote = false;
  private readonly stallThresholdMs: number;
  private readonly stallRenotifyMs: number;
  private watchdog?: PollLoop;
  private started?: Promise<boolean>;

  constructor(private readonly runner: DevRunner, socketDir = path.join(runner.deps.axHome, 'run')) {
    const dir = path.join(runner.deps.axHome, 'dev-studio');
    this.pendingStore = new JsonFileStore(path.join(dir, 'pending-reports.json'), () => ({}), (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, QueuedReport[]> : null));
    this.deliveredStore = new JsonFileStore(path.join(dir, 'delivered-reports.json'), () => ({ ids: [] }), (raw) => {
      const ids = (raw as { ids?: unknown })?.ids;
      return Array.isArray(ids) ? { ids: ids.filter((id): id is string => typeof id === 'string' && Boolean(id)) } : null;
    });
    this.remoteOutboxStore = new JsonFileStore(path.join(dir, 'remote-reports.json'), () => [], parseRemoteOutbox);

    this.stallThresholdMs = envStallMs(process.env, 'AX_DEV_STALL_MS', 'AX_DEV_STALL_MINUTES') ?? positiveMs(runner.deps.stallThresholdMs) ?? DEFAULT_STALL_THRESHOLD_MS;
    this.stallRenotifyMs = envStallMs(process.env, 'AX_DEV_STALL_RENOTIFY_MS', 'AX_DEV_STALL_RENOTIFY_MINUTES') ?? positiveMs(runner.deps.stallRenotifyMs) ?? DEFAULT_STALL_RENOTIFY_MS;
    for (const id of this.deliveredStore.readSync().ids) this.delivered.add(id);
    this.remoteOutbox.push(...this.remoteOutboxStore.readSync());

    if (!runner.deps.readOnly) {
      const intervalMs = positiveMs(runner.deps.stallCheckIntervalMs) ?? Math.max(10, Math.min(60_000, Math.floor(this.stallThresholdMs / 2)));
      this.watchdog = new PollLoop(() => this.stallTick().catch(logErr('stall watchdog')), { intervalMs }).start();
    }

    this.broker = new SubsessionBroker(socketDir, async (sessionId, args, signal, tool, meta) => {
      if (meta?.isCli && !this.runner.liveTurn(sessionId)) throw new Error('This session is idle; ax agent commands are only allowed during an active turn.');
      if (tool === CONSULT_TOOL) return this.runner.consults.ask(sessionId, args, signal);
      if (tool === REPORT_STATUS_TOOL) return this.reportStatus(sessionId, args);
      if (tool === ASK_OWNER_TOOL) return this.askOwner(sessionId, args, signal);
      if (tool === BROWSER_SHOW_TOOL) return this.browserShow(sessionId, args);
      if (tool === CLEANUP_CHILDREN_TOOL) return this.cleanupChildren(sessionId, args);
      if (tool === WAIT_FOR_CI_TOOL) return this.waitForCi(sessionId, args);
      if ((SIMULATOR_TOOLS as readonly string[]).includes(tool)) return this.handleSimulatorTool(sessionId, tool, args);
      if (tool === BROWSER_QA_TOOL) return this.browserQa(sessionId, args);
      if (tool === GENERATE_IMAGE_TOOL) return this.generateImageTool(sessionId, args);
      if ((ORCHESTRATE_TOOLS as readonly string[]).includes(tool)) return this.runner.orchestration.handleTool(sessionId, tool, args);
      return this.propose(sessionId, args, signal);
    });
  }

  private savePending(): Promise<void> {
    return this.pendingStore.write(Object.fromEntries([...this.queued.entries()].filter(([, list]) => list.length > 0)), { swallowErrors: true, logError: logErr('pending-reports save failed') });
  }
  private saveDelivered(): Promise<void> {
    const ids = [...this.delivered].slice(-MAX_DELIVERED);
    if (this.delivered.size > MAX_DELIVERED) { this.delivered.clear(); for (const id of ids) this.delivered.add(id); }
    return this.deliveredStore.write({ ids }, { swallowErrors: true, logError: logErr('delivered-reports save failed') });
  }
  private saveRemoteOutbox(): Promise<void> {
    return this.remoteOutboxStore.write(this.remoteOutbox.map((p) => ({ ...p })), { swallowErrors: true, logError: logErr('remote-reports save failed') });
  }

  private async queueRemoteReport(payload: DevChildReportPayload): Promise<void> {
    if (!this.remoteOutbox.some((p) => p.reportId === payload.reportId)) {
      this.remoteOutbox.push({ ...payload });
      await this.saveRemoteOutbox();
    }
  }

  private async flushRemoteOutbox(): Promise<void> {
    if (this.flushingRemote || !this.remoteOutbox.length || !this.runner.deps.reportParent) return;
    this.flushingRemote = true;
    try {
      const sent = new Set<string>();
      for (const payload of [...this.remoteOutbox]) {
        try { if (await this.runner.deps.reportParent(payload) !== false) sent.add(payload.reportId); } catch { /* retry next tick */ }
      }
      if (!sent.size) return;
      for (let i = this.remoteOutbox.length - 1; i >= 0; i--) if (sent.has(this.remoteOutbox[i]!.reportId)) this.remoteOutbox.splice(i, 1);
      await this.saveRemoteOutbox();
    } finally { this.flushingRemote = false; }
  }

  private hasQueuedId(id: string): boolean {
    for (const list of this.queued.values()) if (list.some((r) => r.id === id)) return true;
    return false;
  }
  private isQueuedOrDelivered(id: string): boolean { return this.delivered.has(id) || this.hasQueuedId(id); }
  private isKnownReport(id: string): boolean { return this.isQueuedOrDelivered(id) || this.reportInFlight.has(id); }

  /** Reloads queued child reports left on disk before a restart and wakes their idle parents. */
  async resumePendingWakes(): Promise<void> {
    await this.flushRemoteOutbox().catch(() => undefined);
    let changed = false;
    for (const [parentId, items] of Object.entries(this.pendingStore.readSync())) {
      const cur = this.queued.get(parentId) ?? [], existing = new Set(cur.map((r) => r.id));
      const added = normalizeQueuedItems(parentId, items).filter((r) => !existing.has(r.id) && !this.delivered.has(r.id) && (existing.add(r.id), true));
      if (!added.length) continue;
      this.queued.set(parentId, [...cur, ...added]);
      changed = true;
    }
    if (changed) await this.savePending();
    for (const parentId of [...this.queued.keys()]) await this.wake(parentId).catch(() => undefined);
  }

  /** Enqueues a wake message for `parentId` (persisted on disk) and wakes it immediately if idle. */
  async enqueueWake(parentId: string, text: string, opts: { id?: string; to?: string; update?: boolean } = {}): Promise<void> {
    const id = opts.id ?? `rep-${crypto.randomUUID()}`;
    if (opts.id && this.isQueuedOrDelivered(opts.id)) return;
    (this.queued.get(parentId) ?? this.queued.set(parentId, []).get(parentId)!)
      .push({ id, text, ...(opts.to ? { to: opts.to } : {}), ...(opts.update ? { update: true } : {}) });
    await this.savePending();
    await this.wake(parentId);
  }

  get stallThreshold(): number { return this.stallThresholdMs; }
  async cliEnvFor(sessionId: string, opts: { readOnly: boolean; confined?: boolean }): Promise<Record<string, string> | undefined> {
    return opts.readOnly || !(await this.mcpFor(sessionId, false)) ? undefined : this.broker.cliEnv(sessionId, { restricted: opts.confined === true });
  }
  async mcpFor(sessionId: string, readOnly: boolean): Promise<McpServerSpec | undefined> {
    if (readOnly) return undefined;
    this.started ??= this.broker.start().then(() => true, (e: unknown) => { logErr('sub-session tool unavailable')(e); return false; });
    return (await this.started) ? this.broker.server(sessionId) : undefined;
  }

  private releaseAskWait(entry: OpenAskEntry, outcome: AskWaitOutcome): void { const w = entry.wait; entry.wait = undefined; w?.resolve(outcome); }

  close(): void {
    this.watchdog?.stop();
    this.broker.close();
    for (const w of [...this.waiting.values()]) w.settle('expired');
    for (const w of [...this.openAsks.values()]) { if (w.timer) clearTimeout(w.timer); this.releaseAskWait(w, { state: 'open' }); }
    this.openAsks.clear();
  }

  startHydration(): Promise<void> { this.hydratePromise = this.hydrate(); return this.hydratePromise; }
  ready(): Promise<void> { return this.hydratePromise; }
  pending(sessionId: string): DevSubsessionProposal[] { return [...this.waiting.values()].filter((w) => w.sessionId === sessionId).map((w) => ({ ...w.proposal })); }
  pendingAsks(sessionId: string): DevOwnerAsk[] { return [...this.openAsks.values()].filter((w) => w.sessionId === sessionId).map((w) => ({ ...w.ask })); }
  summaryAsks(sessionId: string): DevOwnerAsk[] {
    return [...this.openAsks.values()].filter((w) => w.sessionId === sessionId || (w.ask.parentSessionId === sessionId && w.ask.sessionId !== sessionId))
      .map((w) => ({ ...w.ask })).sort((a, b) => a.at.localeCompare(b.at));
  }
  allOpenAsks(): DevOwnerAsk[] { return [...this.openAsks.values()].map((w) => ({ ...w.ask })).sort((a, b) => a.at.localeCompare(b.at)); }
  findAskSession(askId: string): string | undefined { return this.openAsks.get(askId)?.sessionId; }
  private hasBlockingAsk(sessionId: string): boolean { return [...this.openAsks.values()].some((w) => w.sessionId === sessionId && Boolean(w.wait)); }

  stalledSince(sessionId: string, now = Date.now()): string | undefined {
    const st = this.stalls.get(sessionId);
    if (!st) return undefined;
    const last = this.runner.isRunning(sessionId) ? this.runner.liveActivityAt(sessionId) : undefined;
    if (last === undefined || last !== st.lastActivityAt || now - last < this.stallThresholdMs) { this.stalls.delete(sessionId); return undefined; }
    return st.stalledSince;
  }

  statusNote(sessionId: string): string | undefined {
    const n = this.statusNotes.get(sessionId);
    if (!n) return undefined;
    const prefix = [n.phase, n.progress !== undefined ? `${n.progress}%` : ''].filter(Boolean).join(' · ');
    return prefix ? `[${prefix}] ${n.message}` : n.message;
  }

  rotateCliTokens(sessionId: string): void { this.broker.rotateCli(sessionId); }
  clearStatusNote(sessionId: string): void { this.statusNotes.delete(sessionId); }

  clearSession(sessionId: string): void {
    this.broker.revoke(sessionId); this.statusNotes.delete(sessionId); this.wakes.delete(sessionId);
    if (this.queued.delete(sessionId)) void this.savePending();
    for (const w of [...this.waiting.values()]) if (w.sessionId === sessionId) { w.detached = false; w.settle('expired'); }
    for (const w of [...this.openAsks.values()]) {
      if (w.sessionId !== sessionId) continue;
      if (w.timer) clearTimeout(w.timer);
      this.releaseAskWait(w, { state: 'open' });
      w.settled = true; this.openAsks.delete(w.ask.id);
    }
  }

  async reportStatus(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const message = oneLine(str(args.message)).slice(0, 200);
    if (!message) throw new Error('"message" is required.');
    const phase = oneLine(str(args.phase)).slice(0, 40) || undefined;
    const progress = typeof args.progress === 'number' && Number.isFinite(args.progress) ? Math.max(0, Math.min(100, Math.round(args.progress))) : undefined;
    const note = { message, ...(phase ? { phase } : {}), ...(progress !== undefined ? { progress } : {}), at: new Date().toISOString() };
    this.statusNotes.set(sessionId, note);
    this.runner.bus.emit(sessionId, { type: 'status_note', data: { sessionId, ...note } });
    this.runner.changed(sessionId);
    return `Status reported: ${this.statusNote(sessionId)}`;
  }

  async browserShow(sessionId: string, args: Record<string, unknown>): Promise<string> {
    if (await this.isConfinedSession(sessionId)) throw new Error('봇 세션은 앱 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행해 주세요.');
    const rawUrl = trimStr(args.url);
    let parsed: URL | undefined;
    if (rawUrl && rawUrl.length <= 2000 && !/[\x00-\x1f\x7f]/.test(rawUrl)) { try { parsed = new URL(rawUrl); } catch { /* invalid */ } }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Error('유효한 http(s) URL을 입력해 주세요.');
    if (parsed.username || parsed.password) throw new Error('URL에 사용자 이름이나 비밀번호를 넣지 마세요.');
    const rawReason = trimStr(args.reason);
    if (!(DEV_BROWSER_SHOW_REASONS as readonly string[]).includes(rawReason)) throw new Error('reason은 login, captcha, payment, check, other 중 하나여야 해요.');
    if (!this.runner.deps.browserShow) throw new Error('앱의 브라우저 화면(browser-live) 기능이 꺼져 있어요. aside CLI로 직접 진행해 주세요.');
    const note = oneLine(str(args.note)).slice(0, 200) || undefined;
    const res = await this.runner.deps.browserShow(sessionId, { url: parsed.toString(), reason: rawReason as DevBrowserShowReason, ...(note ? { note } : {}) });
    if (!res.ok) throw new Error(res.message);
    return res.message;
  }

  private async resolveScreenshotPath(sessionId: string, rawPath: string, kind: 'sim' | 'web'): Promise<string> {
    const clean = rawPath.trim();
    if (clean) {
      if (/[\x00-\x1f\x7f]/.test(clean) || clean.length > 400) throw new Error('Invalid screenshot file path.');
      const loaded = await this.runner.load(sessionId);
      const workspace = loaded?.overlay?.repoPath || loaded?.summary.repoPath || '';
      if (!workspace) throw new Error('Workspace path is unavailable for custom screenshotPath.');
      const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workspace, clean);
      if (!insideWorkspace(resolved, { cwd: workspace, ...(this.runner.deps.userHome ? { home: this.runner.deps.userHome } : {}), strictCwd: true }) || isSecretPath(resolved)) {
        throw new Error('Screenshot path must be inside the session workspace and not a secret file.');
      }
      return resolved.toLowerCase().endsWith('.png') ? resolved : `${resolved}.png`;
    }
    const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'session';
    return path.join(this.runner.deps.axHome, 'dev-studio', 'screenshots', `${safeId}-${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}.png`);
  }

  private async isConfinedSession(sessionId: string): Promise<boolean> {
    return (await this.runner.load(sessionId).catch(() => null))?.overlay?.confined === true;
  }

  /** Built-in iOS Simulator MCP tools (`sim_status`, `sim_boot`, `sim_screenshot`, `sim_open_url`, `sim_launch`). */
  async handleSimulatorTool(sessionId: string, tool: string, args: Record<string, unknown>): Promise<string | SubsessionToolResult> {
    if (await this.isConfinedSession(sessionId)) throw new Error('제한된(confined) 세션에서는 iOS 시뮬레이터 도구를 사용할 수 없어요.');
    const udid = trimStr(args.udid) || undefined;
    if (tool === 'sim_status') {
      const res = await listSimulators();
      if (!res.available) throw new Error(res.error ?? 'macOS Xcode Simulator unavailable on this host.');
      const booted = res.booted.length ? res.booted.map((d) => `- [Booted] ${d.name} (${d.runtime}) — ${d.udid}`) : ['- (none booted)'];
      const shutdown = res.devices.filter((d) => d.state !== 'Booted').slice(0, 12).map((d) => `- [${d.state}] ${d.name} (${d.runtime}) — ${d.udid}`);
      return [`Available iOS Simulators (${res.devices.length} total, ${res.booted.length} booted):`, 'Booted:', ...booted, ...(shutdown.length ? ['Shutdown (top 12):', ...shutdown] : [])].join('\n');
    }
    if (tool === 'sim_boot') {
      const res = await bootSimulator(udid, { openApp: args.openApp === true });
      if (!res.ok) throw new Error(res.error ?? 'Failed to boot simulator.');
      const label = res.name ? `${res.name}${res.runtime ? ` (${res.runtime})` : ''}` : res.udid;
      return `${res.alreadyBooted ? 'Simulator already booted' : 'Booted simulator'}: ${label} (UDID: ${res.udid})${res.openedApp ? ' [Simulator.app opened]' : ''}`;
    }
    if (tool === 'sim_screenshot') {
      const res = await captureSimulatorScreenshot(udid, { savePath: await this.resolveScreenshotPath(sessionId, str(args.path), 'sim') });
      if (!res.ok) throw new Error(res.error ?? 'Failed to capture simulator screenshot.');
      const text = `Captured iOS Simulator screenshot${res.width && res.height ? ` (${res.width}x${res.height})` : ''} for ${res.udid}: ${res.path}`;
      return res.base64 && res.base64.length <= MAX_IMAGE_B64 ? { text, images: [{ data: res.base64, mimeType: res.mimeType ?? 'image/png' }] } : text;
    }
    if (tool === 'sim_open_url') {
      const url = trimStr(args.url);
      if (!url) throw new Error('"url" is required.');
      const res = await openSimulatorUrl(url, udid);
      if (!res.ok) throw new Error(res.error ?? 'Failed to open URL in simulator.');
      return res.message ?? `Opened ${res.url} in simulator (${res.udid}).`;
    }
    if (tool === 'sim_launch') {
      const bundleId = trimStr(args.bundleId);
      if (!bundleId) throw new Error('"bundleId" is required.');
      const res = await launchSimulatorApp(bundleId, udid);
      if (!res.ok) throw new Error(res.error ?? 'Failed to launch app in simulator.');
      return res.message ?? `Launched ${res.bundleId} in simulator (${res.udid}).`;
    }
    throw new Error(`Unknown simulator tool: ${tool}`);
  }

  /** Built-in autonomous Chromium / `aside` browser QA MCP tool (`browser_qa`). */
  async browserQa(sessionId: string, args: Record<string, unknown>): Promise<string | SubsessionToolResult> {
    const confined = await this.isConfinedSession(sessionId), url = trimStr(args.url);
    if (!url) throw new Error('"url" is required.');
    const rawEngine = trimStr(args.engine);
    if (confined && rawEngine === 'aside') throw new Error('제한된(confined) 세션에서는 aside 브라우저를 사용할 수 없어요.');
    const engine = rawEngine === 'aside' || rawEngine === 'chromium' || rawEngine === 'auto'
      ? (confined && rawEngine === 'auto' ? 'chromium' : rawEngine)
      : (confined ? 'chromium' : 'auto');
    const waitMs = typeof args.waitMs === 'number' && Number.isFinite(args.waitMs) ? args.waitMs : undefined;
    const checkSelector = trimStr(args.checkSelector) || undefined;
    const screenshotPath = await this.resolveScreenshotPath(sessionId, str(args.screenshotPath), 'web');

    const res = await runBrowserQa(
      { url, screenshotPath, ...(waitMs !== undefined ? { waitMs } : {}), ...(checkSelector ? { checkSelector } : {}), engine },
      { userHome: this.runner.deps.userHome, allowAside: !confined },
    );
    if (!res.ok) throw new Error(res.error ?? res.summary ?? 'Browser QA failed.');
    const text = [
      `Browser QA passed (${res.engine}): ${res.url}`, ...(res.title ? [`Title: ${res.title}`] : []),
      ...(res.domLength !== undefined ? [`DOM size: ${res.domLength} chars`] : []),
      ...(res.selector ? [`Selector "${res.selector}": ${res.selectorMatched === false ? 'NOT FOUND' : 'matched'}`] : []),
      ...(res.screenshotPath ? [`Screenshot saved: ${res.screenshotPath}${res.width && res.height ? ` (${res.width}x${res.height})` : ''}`] : []),
      ...(res.summary ? [`Summary: ${res.summary}`] : []),
    ].join('\n');
    return res.screenshotBase64 && res.screenshotBase64.length <= MAX_IMAGE_B64
      ? { text, images: [{ data: res.screenshotBase64, mimeType: res.mimeType ?? 'image/png' }] } : text;
  }

  /** Built-in Nano Banana 3 image & logo generation MCP tool (`generate_image`). */
  async generateImageTool(sessionId: string, args: Record<string, unknown>): Promise<string> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    if (loaded?.overlay?.confined) throw new Error('제한된(confined) 세션에서는 이미지 생성 도구를 사용할 수 없어요.');
    const prompt = trimStr(args.prompt);
    if (!prompt) throw new Error('"prompt" is required.');
    const aspectRatio = trimStr(args.aspectRatio) || undefined, outputPath = trimStr(args.outputPath) || undefined, model = trimStr(args.model) || undefined;
    const referenceImagePaths = Array.isArray(args.referenceImagePaths)
      ? args.referenceImagePaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined;
    if (outputPath && !VALID_IMAGE_EXTENSIONS.has(path.extname(outputPath).toLowerCase())) {
      throw new Error('출력 파일은 이미지 확장자(.png, .jpg, .jpeg, .webp)만 허용돼요.');
    }
    if (referenceImagePaths?.some((p) => !VALID_IMAGE_EXTENSIONS.has(path.extname(p.trim()).toLowerCase()))) {
      throw new Error('참조 이미지는 .png, .jpg, .jpeg, .webp 확장자만 허용돼요.');
    }

    const workspaceRoot = loaded?.summary.repoPath || undefined;
    const outputDir = path.join(this.runner.deps.axHome, 'dev-studio', 'generated');
    const allowedRoots = [outputDir, ...(workspaceRoot ? [workspaceRoot] : [])];
    const cfg = await this.runner.deps.resolveImageConfig?.().catch(() => ({} as { apiKey?: string; model?: string })) ?? {};
    const res = await generateNanoBananaImage(
      { prompt, ...(aspectRatio ? { aspectRatio } : {}), ...(outputPath ? { outputPath } : {}), ...(referenceImagePaths?.length ? { referenceImagePaths } : {}), ...(model ? { model } : {}) },
      { apiKey: cfg.apiKey, defaultModel: cfg.model, outputDir, allowedRoots, workspaceRoot },
    );
    if (!res.ok) throw new Error(res.error ?? 'Nano Banana 3 이미지 생성에 실패했어요.');
    return [
      `Generated image with Nano Banana 3 (${res.model ?? 'gemini-nano-banana-3'}):`, `Path: ${res.path}`,
      `MIME: ${res.mimeType ?? 'image/png'} (${res.bytes ?? 0} bytes)`, ...(res.caption ? [`Caption: ${res.caption}`] : []),
      `Include this Markdown in your response so Latte renders the image inline:\n${res.markdown}`,
    ].join('\n');
  }

  async cleanupChildren(sessionId: string, args: Record<string, unknown>): Promise<string> {
    let olderThanMinutes: number | undefined;
    if (args.olderThanMinutes !== undefined && args.olderThanMinutes !== null) {
      const raw = typeof args.olderThanMinutes === 'number' ? args.olderThanMinutes : Number(args.olderThanMinutes);
      if (!Number.isFinite(raw) || raw < 0) throw new Error('olderThanMinutes는 0 이상의 숫자여야 해요.');
      olderThanMinutes = Math.max(0, raw);
    }
    if (!this.runner.deps.cleanupChildren) throw new Error('이 환경에서는 하위 세션 정리(cleanup_children)를 사용할 수 없어요.');
    return this.runner.deps.cleanupChildren(sessionId, { dryRun: args.dryRun === true, ...(olderThanMinutes !== undefined ? { olderThanMinutes } : {}) });
  }

  private async inferSessionGithubRepo(sessionId: string): Promise<SessionRepoInfo> {
    const loaded = await this.runner.load(sessionId).catch(() => null);
    const repoPath = loaded?.summary.repoPath, repoRemote = loaded?.summary.repoRemote;
    const model = this.runner.liveTurn(sessionId)?.model ?? loaded?.overlay?.model ?? loaded?.summary.model;
    let repo = parseGithubRepoSlug(repoRemote);
    if (!repo && repoPath) repo = parseGithubRepoSlug((await gitCmd(repoPath, ['remote', 'get-url', 'origin']).catch(() => '')).trim());
    return { ...(repo ? { repo } : {}), ...(repoPath ? { repoPath } : {}), ...(repoRemote ? { repoRemote } : {}), ...(model ? { model } : {}) };
  }

  private callWaitForCi(sessionId: string, info: SessionRepoInfo, item: { pr: string | number; repo: string; note?: string }, source: 'tool' | 'auto', model?: string) {
    const resolvedModel = model ?? info.model;
    return this.runner.deps.waitForCi!(sessionId, {
      pr: item.pr, repo: item.repo, ...(item.note ? { note: item.note } : {}), source,
      ...(info.repoPath ? { repoPath: info.repoPath } : {}), ...(info.repoRemote ? { repoRemote: info.repoRemote } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
    });
  }

  async waitForCi(sessionId: string, args: Record<string, unknown>, opts: { source?: 'tool' | 'auto'; model?: string } = {}): Promise<string> {
    if (!this.runner.deps.waitForCi) throw new Error('이 환경에서는 CI 완료 대기(wait_for_ci)를 사용할 수 없어요.');
    const parsed = parsePrInput(args.pr, args.repo), note = oneLine(str(args.note)).slice(0, 300) || undefined;
    const info = await this.inferSessionGithubRepo(sessionId), repo = parsed.repo ?? info.repo;
    if (!repo) throw new Error('GitHub 저장소(owner/name)를 알 수 없어요. repo 인자나 전체 PR URL을 함께 넘겨 주세요.');
    const res = await this.callWaitForCi(sessionId, info, { pr: parsed.prUrl ?? parsed.prNumber, repo, note }, opts.source ?? 'tool', opts.model);
    if (!res.ok) throw new Error(res.message || 'CI 완료 대기를 등록하지 못했어요.');
    return res.message;
  }

  async detectAndRegisterCiWaits(sessionId: string, finalText: string, opts: { model?: string; fallbackText?: string } = {}): Promise<number> {
    if (!this.runner.deps.waitForCi || !finalText.trim()) return 0;
    const info = await this.inferSessionGithubRepo(sessionId);
    const detected = detectCiWaitsFromText(finalText, { ...(info.repo ? { defaultRepo: info.repo } : {}), ...(opts.fallbackText ? { fallbackText: opts.fallbackText } : {}) });
    let registered = 0;
    for (const item of detected) {
      const repo = item.repo ?? info.repo;
      if (!repo) continue;
      try {
        if ((await this.callWaitForCi(sessionId, info, { pr: item.prUrl ?? item.prNumber, repo, note: item.note }, 'auto', opts.model)).ok) registered += 1;
      } catch (e) { logErr(`auto ci-wake register failed for ${sessionId} (${repo}#${item.prNumber})`)(e); }
    }
    return registered;
  }

  /** Asks the owner a direction/requirement question (non-blocking by default; optional `wait`). */
  async askOwner(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const turn = this.runner.liveTurn(sessionId);
    if (!turn) throw new Error('This session is not running a turn, so it cannot ask the owner now.');
    const question = oneLine(str(args.question)).slice(0, 500);
    if (!question) throw new Error('"question" is required.');
    const options = parseAskOptions(args.options);
    const rejection = approvalAskRejection(question, options);
    if (rejection) throw new Error(rejection);
    if (this.pendingAsks(sessionId).length >= MAX_PENDING) return 'Not asked: the owner has not answered earlier questions yet. Wait for them first.';

    const wait = args.wait === true || (typeof args.wait === 'number' && args.wait > 0);
    const baseTimeout = this.runner.deps.permissionTimeoutMs ?? ANSWER_TIMEOUT_MS;
    const blockingTimeoutMs = typeof args.wait === 'number' && Number.isFinite(args.wait) && args.wait > 0 ? Math.min(baseTimeout, Math.max(50, Math.round(args.wait))) : baseTimeout;
    const cardTtlMs = wait ? blockingTimeoutMs : OWNER_ASK_TTL_MS, nowMs = Date.now();
    const ask: DevOwnerAsk = {
      id: `ask-${crypto.randomUUID().slice(0, 8)}`, question, ...(options ? { options } : {}),
      allowText: true, urgent: args.urgent === true, state: 'pending', sessionId,
      ...(turn.model ? { model: turn.model } : {}),
      at: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + cardTtlMs).toISOString(),
    };
    (turn.ownerAsks ??= []).push(ask);
    const entry: OpenAskEntry = { sessionId, ask, turnId: turn.id, turn, detached: !wait, blocking: wait, settled: false };
    entry.timer = setTimeout(() => { this.expireAsk(entry); }, cardTtlMs);
    entry.timer.unref?.();
    this.openAsks.set(ask.id, entry);
    this.emitAsk(entry, sessionId, turn.id);

    let waitPromise: Promise<string> | undefined;
    if (wait) {
      if (signal.aborted) { this.expireAsk(entry); return 'The owner did not answer in time. Proceed conservatively or ask again later.'; }
      waitPromise = new Promise<string>((resolve) => {
        let released = false;
        const onAbort = () => { if (!entry.settled && !entry.detached) { entry.detached = true; this.releaseAskWait(entry, { state: 'open' }); } };
        entry.wait = {
          resolve: (outcome) => {
            if (released) return;
            released = true; signal.removeEventListener('abort', onAbort);
            resolve(outcome.state === 'answered' ? `Owner answered: ${outcome.answer ?? ''}`
              : outcome.state === 'open' ? 'The owner has not answered yet. The card stays open; their reply will arrive in this conversation when they answer.'
              : 'The owner did not answer in time. Proceed conservatively or ask again later.');
          },
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    const stored = await loadStudioSession(this.runner.deps.axHome, sessionId).catch(() => null);
    if (stored?.title) ask.askerTitle = stored.title;
    const coordinator = await this.resolveCoordinator(sessionId, stored).catch(() => undefined);
    if (coordinator) {
      ask.parentSessionId = coordinator.id;
      if (coordinator.title) ask.parentTitle = coordinator.title;
      this.emitAsk(entry, coordinator.id, turn.id);
    }
    await this.runner.saveOwnerAsk(sessionId, turn.id, ask).catch(logErr('owner ask save'));
    if (coordinator) {
      await this.postMessageSafe(coordinator.id, `하위 세션 "${ask.askerTitle || sessionId}"이(가) 오너에게 질문했어요: ${ask.question}`,
        { sessionId, title: ask.askerTitle || sessionId, host: this.runner.hostId }, 'owner ask coordinator note');
    }
    return waitPromise ? await waitPromise : `Question sent to owner (ask id: ${ask.id}). Continue your work; the owner's answer will arrive later as a new message.`;
  }

  answerAsk(sessionId: string, askId: string, input: string | { choice?: unknown; text?: unknown; answer?: unknown }): DevOwnerAsk | null {
    const settled = this.answerAskNow(sessionId, askId, input);
    if (!settled) return null;
    this.runner.track(settled.done);
    return settled.ask;
  }

  async answerAskAsync(sessionId: string | undefined, askId: string, input: string | { choice?: unknown; text?: unknown; answer?: unknown }): Promise<DevOwnerAsk | null> {
    await this.ready();
    const settled = this.answerAskNow(sessionId ?? '', askId, input);
    if (!settled) return null;
    await settled.done;
    return settled.ask;
  }

  private answerAskNow(sessionId: string, askId: string, input: string | { choice?: unknown; text?: unknown; answer?: unknown }): { ask: DevOwnerAsk; done: Promise<void> } | null {
    const entry = this.openAsks.get(askId);
    if (!entry || entry.settled || (sessionId && entry.sessionId !== sessionId && entry.ask.parentSessionId !== sessionId)) return null;
    const normalized = normalizeAskAnswer(entry.ask, input);
    if (!normalized) return null;
    entry.settled = true;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.openAsks.delete(askId);
    this.ownerWrote(entry.sessionId);
    const direct = Boolean(entry.wait && !entry.detached), ask = entry.ask;
    ask.state = 'answered'; ask.answer = normalized.answer; ask.answeredAt = new Date().toISOString();
    if (normalized.choice) ask.choice = normalized.choice;
    this.releaseAskWait(entry, { state: 'answered', answer: normalized.answer });
    this.emitAskToTargets(entry);
    return { ask: { ...ask }, done: this.finishAnsweredAsk(entry, ask, direct) };
  }

  private async finishAnsweredAsk(entry: OpenAskEntry, ask: DevOwnerAsk, direct: boolean): Promise<void> {
    await this.runner.saveOwnerAsk(entry.sessionId, entry.turnId ?? '', ask).catch(logErr('owner ask answer save'));
    if (!direct) {
      const text = `오너 답변 (질문: "${ask.question}"): ${ask.answer ?? ''}\n이 답변을 반영해 계속 진행해 주세요.`;
      await this.runner.enqueue(entry.sessionId, { text, ...(ask.model ? { targets: [ask.model] } : {}) }).catch((e) => {
        if ((e as { code?: string })?.code !== 'not_found') logErr('owner ask answer delivery')(e);
      });
    }
    if (ask.parentSessionId) {
      const title = ask.askerTitle || entry.sessionId;
      await this.postMessageSafe(ask.parentSessionId, `하위 세션 "${title}"의 질문에 대한 오너 답변: ${ask.answer ?? ''}`,
        { sessionId: entry.sessionId, title, host: this.runner.hostId }, 'owner ask answer coordinator note');
    }
  }

  private expireAsk(entry: OpenAskEntry): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    this.openAsks.delete(entry.ask.id); entry.ask.state = 'expired';
    this.releaseAskWait(entry, { state: 'expired' }); this.emitAskToTargets(entry);
    this.runner.track(this.runner.saveOwnerAsk(entry.sessionId, entry.turnId ?? '', entry.ask).catch(logErr('owner ask expire save')));
  }
  isAskOpen(askId: string): boolean { return this.openAsks.has(askId); }

  private hydrate(): Promise<void> {
    if (this.runner.deps.readOnly) return Promise.resolve();
    const dir = studioSessionsDir(this.runner.deps.axHome);
    let files: string[] = [];
    try { files = fsSync.readdirSync(dir); } catch { return Promise.resolve(); }
    const now = Date.now(), expired: { sessionId: string; turnId: string; ask: DevOwnerAsk }[] = [];
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const s = readJsonFileSync<StoredStudioSession>(path.join(dir, name));
      if (!s || typeof s.id !== 'string' || !Array.isArray(s.turns)) continue;
      const byId = new Map<string, { ask: DevOwnerAsk; turnId?: string }>();
      for (const t of s.turns) for (const a of t.ownerAsks ?? []) byId.set(a.id, { ask: a, turnId: t.id });
      for (const a of s.ownerAsks ?? []) byId.set(a.id, { ...(byId.get(a.id) ?? {}), ask: a });
      for (const { ask, turnId } of byId.values()) {
        if (ask.state !== 'pending' || this.openAsks.has(ask.id)) continue;
        const expiresMs = ask.expiresAt ? Date.parse(ask.expiresAt) : Date.parse(ask.at) + OWNER_ASK_TTL_MS;
        const normalized: DevOwnerAsk = { ...ask, allowText: ask.allowText !== false, sessionId: ask.sessionId || s.id, ...(ask.askerTitle || !s.title ? {} : { askerTitle: s.title }) };
        if (Number.isFinite(expiresMs) && expiresMs <= now) { normalized.state = 'expired'; expired.push({ sessionId: s.id, turnId: turnId ?? '', ask: normalized }); continue; }
        const entry: OpenAskEntry = { sessionId: s.id, ask: normalized, ...(turnId ? { turnId } : {}), detached: true, blocking: false, settled: false };
        entry.timer = setTimeout(() => { this.expireAsk(entry); }, Number.isFinite(expiresMs) ? Math.max(50, expiresMs - now) : OWNER_ASK_TTL_MS);
        entry.timer.unref?.(); this.openAsks.set(normalized.id, entry);
      }
    }
    return expired.length ? Promise.all(expired.map(({ sessionId, turnId, ask }) => this.runner.saveOwnerAsk(sessionId, turnId, ask, { silent: true }).catch(() => undefined))).then(() => undefined) : Promise.resolve();
  }

  private async resolveCoordinator(sessionId: string, childSession?: Awaited<ReturnType<typeof loadStudioSession>>): Promise<{ id: string; title?: string } | undefined> {
    const child = childSession === undefined ? await loadStudioSession(this.runner.deps.axHome, sessionId) : childSession;
    if (!child?.parentId) return undefined;
    if (child.projectId) {
      const main = trimStr((await this.runner.projectStore.get(child.projectId).catch(() => undefined))?.mainSessionId);
      const local = main ? this.localParentId(main) : '';
      if (local && !local.includes('/') && local !== sessionId) {
        const loaded = await loadStudioSession(this.runner.deps.axHome, local).catch(() => null);
        if (loaded) return { id: local, title: loaded.title };
      }
    }
    const seen = new Set<string>([sessionId]);
    for (let cur = child; cur.parentId && !seen.has(cur.parentId);) {
      seen.add(cur.parentId);
      const parent = await loadStudioSession(this.runner.deps.axHome, cur.parentId).catch(() => null);
      if (!parent) return { id: cur.parentId };
      if (!parent.parentId) return { id: parent.id, ...(parent.title ? { title: parent.title } : {}) };
      cur = parent;
    }
    return undefined;
  }

  private emitAsk(entry: OpenAskEntry, targetSessionId: string, turnId?: string): void {
    this.runner.bus.emit(targetSessionId, { type: 'owner_ask', data: { sessionId: targetSessionId, turnId: turnId ?? entry.ask.id, ask: { ...entry.ask } } });
    this.runner.changed(targetSessionId);
  }
  private emitAskToTargets(entry: OpenAskEntry): void { this.emitAsk(entry, entry.sessionId, entry.turnId); if (entry.ask.parentSessionId) this.emitAsk(entry, entry.ask.parentSessionId, entry.turnId); }

  private async routeToExistingChild(existing: StoredStudioSession, brief: string, opts: { model?: string } = {}): Promise<{ queued: boolean; queueItemId?: string }> {
    const queueFollowUp = async () => {
      const { item } = await this.runner.enqueue(existing.id, { text: brief, ...(opts.model ? { model: opts.model } : {}), fromAgent: true });
      return { queued: true, queueItemId: item.id };
    };
    if (this.runner.isRunning(existing.id)) return queueFollowUp();
    try { await this.runner.send({ sessionId: existing.id, prompt: brief, ...(opts.model ? { model: opts.model } : {}) }, { fromAgent: true }); return { queued: false }; }
    catch (e) { if ((e as { code?: string })?.code === 'busy') return queueFollowUp(); throw e; }
  }

  private findReusableForParent(sessionId: string, parent: Awaited<ReturnType<DevRunner['load']>>, opts: { feature?: string; role: DevWorkerRole; branch?: string }) {
    return this.runner.findReusableChild({
      coordinatorSessionId: sessionId, projectId: parent?.overlay?.projectId ?? parent?.summary.projectId,
      ...(opts.feature ? { feature: opts.feature } : {}), role: opts.role,
      ...(parent?.summary.repoPath ? { repoPath: parent.summary.repoPath } : {}), ...(opts.branch ? { branch: opts.branch } : {}),
    });
  }

  /** Reuses a matching non-archived child when present, otherwise puts a proposal card on the parent's live turn. */
  async propose(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const turn = this.runner.liveTurn(sessionId);
    const ensureLive = () => { if (!turn || signal.aborted || this.runner.liveTurn(sessionId) !== turn || this.runner.runSignal(sessionId)?.aborted) throw new Error('This session is not running a turn, so it cannot propose a sub-session now.'); };
    if (!turn) throw new Error('This session is not running a turn, so it cannot propose a sub-session now.');
    const title = oneLine(str(args.title)).slice(0, 72), brief = str(args.brief).trim().slice(0, 8000);
    if (!title || !brief) throw new Error('Both "title" and "brief" are required.');
    const feature = normalizeFeatureKey(args.feature), role = inferWorkerRole({ role: args.role, title });
    const branch = trimStr(args.branch) || undefined, explicitModel = trimStr(args.ai) ? childModel(args.ai, turn.model ?? '') : undefined;
    if (await this.depth(sessionId) >= MAX_DEPTH) return `Not proposed: this session is already ${MAX_DEPTH} levels deep. Do the work here instead.`;
    const parent = await this.runner.load(sessionId);
    ensureLive();

    const existing = await this.findReusableForParent(sessionId, parent, { feature, role, branch });
    if (existing) {
      ensureLive();
      const routed = await this.routeToExistingChild(existing, brief, { ...(explicitModel ? { model: explicitModel } : {}) });
      const meta = [`id ${existing.id}`, existing.branch ? `branch ${existing.branch}` : '', existing.feature ? `feature ${existing.feature}` : ''].filter(Boolean).join(', ');
      return routed.queued
        ? `Reused existing sub-session "${existing.title}" (${meta}). It is currently busy, so your brief was queued (${routed.queueItemId}) to run next. Do not create a duplicate session.`
        : `Reused existing sub-session "${existing.title}" (${meta}) and routed your brief as a follow-up message. Each time it finishes a turn, a short report arrives here. Do not create a duplicate session.`;
    }
    if (this.pending(sessionId).length >= MAX_PENDING) return 'Not proposed: the owner has not answered the earlier proposals yet. Wait for them first.';

    const proposal: DevSubsessionProposal = {
      id: `sp-${crypto.randomUUID().slice(0, 8)}`, title, brief, model: childModel(args.ai, turn.model ?? ''),
      worktree: args.worktree !== false, ...(feature ? { feature } : {}), ...(role !== 'implement' ? { role } : {}),
      ...(branch ? { branch } : {}), state: 'pending', at: new Date().toISOString(),
    };
    (turn.proposals ??= []).push(proposal);
    const outcome = await new Promise<{ state: 'created' | 'declined' | 'expired' | 'open'; childId?: string }>((resolve) => {
      let done = false, released = false;
      const release = (state: 'created' | 'declined' | 'expired' | 'open', childId?: string) => {
        if (released) return;
        released = true; signal.removeEventListener('abort', detach); resolve({ state, ...(childId ? { childId } : {}) });
      };
      const settle = (state: 'created' | 'declined' | 'expired', childId?: string) => {
        if (done) return;
        done = true; clearTimeout(timer);
        const w = this.waiting.get(proposal.id); this.waiting.delete(proposal.id);
        proposal.state = state; if (childId) proposal.childId = childId;
        this.emit(sessionId, turn, proposal);
        if (w?.detached) void this.settledLate(sessionId, turn, proposal);
        release(state, childId);
      };
      const expire = () => { const w = this.waiting.get(proposal.id); if (w?.answering) w.late = true; else settle('expired'); };
      const detach = () => { const w = this.waiting.get(proposal.id); if (w && !done) { w.detached = true; release('open'); } };
      const timer = setTimeout(expire, this.runner.deps.permissionTimeoutMs ?? ANSWER_TIMEOUT_MS); timer.unref?.();
      this.waiting.set(proposal.id, { sessionId, proposal, turn, answering: false, late: false, detached: false, settle, expire, detach });
      if (signal.aborted) { settle('expired'); return; }
      signal.addEventListener('abort', detach, { once: true }); this.emit(sessionId, turn, proposal);
    });
    if (outcome.state === 'created') return `The owner approved. Sub-session "${proposal.title}" started (id ${outcome.childId}, ${resolveDevModel(proposal.model).label}). Each time it finishes a turn, a short report arrives here. Do not do the same work yourself.`;
    if (outcome.state === 'declined') return 'The owner declined this sub-session. Do the work here, or ask the owner how to proceed.';
    if (outcome.state === 'open') return 'The owner has not answered yet. The card stays open; if the owner answers, you will be told in a new message here.';
    return 'The owner did not answer, so no sub-session was started. Carry on here.';
  }

  async answer(sessionId: string, proposalId: string, input: { decision: 'create' | 'decline'; title?: string; model?: string }): Promise<DevSubsessionProposal | null> {
    const w = this.waiting.get(proposalId);
    if (!w || w.sessionId !== sessionId || w.answering) return null;
    this.ownerWrote(sessionId);
    if (input.decision === 'decline') { w.settle('declined'); return { ...w.proposal }; }
    w.answering = true;
    return (w.creating = (async () => {
      try {
        const title = input.title ? oneLine(input.title).slice(0, 72) : '';
        if (title) w.proposal.title = title;
        if (input.model) w.proposal.model = resolveDevModel(input.model).id;
        const parent = await this.runner.load(sessionId);
        const role = w.proposal.role ?? inferWorkerRole({ title: w.proposal.title });
        const existing = await this.findReusableForParent(sessionId, parent, { feature: w.proposal.feature, role, branch: w.proposal.branch });
        if (existing) { await this.routeToExistingChild(existing, w.proposal.brief, { ...(input.model ? { model: w.proposal.model } : {}) }); w.settle('created', existing.id); return { ...w.proposal }; }
        const child = await this.runner.fork({
          parentId: sessionId, prompt: w.proposal.brief, title: w.proposal.title, model: w.proposal.model,
          worktree: w.proposal.worktree, withContext: false, fromAgent: true,
          ...(w.turn.model ? { reportTo: w.turn.model } : {}), ...(w.proposal.feature ? { feature: w.proposal.feature } : {}),
          ...(w.proposal.role ? { workerRole: w.proposal.role } : {}), ...(w.proposal.branch ? { branch: w.proposal.branch } : {}),
        });
        w.settle('created', child.id); return { ...w.proposal };
      } finally { w.answering = false; w.creating = undefined; if (w.late) w.settle('expired'); }
    })());
  }

  async endTurn(turn: DevTurn, o: { closeCards: boolean; waitMs?: number; sessionId?: string }): Promise<void> {
    if (o.sessionId) this.statusNotes.delete(o.sessionId);
    const open = [...this.waiting.values()].filter((w) => w.turn === turn), openAsks = [...this.openAsks.values()].filter((w) => w.turn === turn);
    if (!o.closeCards) {
      for (const w of open) w.detach();
      for (const w of openAsks) if (!w.settled && w.wait) { w.detached = true; this.releaseAskWait(w, { state: 'open' }); }
      return;
    }
    for (const w of open) w.expire();
    for (const w of openAsks) if (w.blocking) this.expireAsk(w);
    const starting = open.flatMap((w) => (w.creating ? [w.creating.catch(() => undefined)] : []));
    if (!starting.length) return;
    await raceTimeout(Promise.all(starting), o.waitMs ?? CREATE_WAIT_MS, undefined);
    for (const w of open) w.settle('expired');
  }
  isOpen(proposalId: string): boolean { return this.waiting.has(proposalId); }

  private async settledLate(sessionId: string, turn: DevTurn, proposal: DevSubsessionProposal): Promise<void> {
    try {
      await this.runner.saveProposal(sessionId, turn.id, proposal);
      if (proposal.state !== 'expired') await this.enqueueWake(sessionId, lateAnswer(proposal), { update: true, ...(turn.model ? { to: turn.model } : {}) });
    } catch (e) { logErr('late sub-session answer')(e); }
  }

  ownerWrote(sessionId: string): void { this.wakes.delete(sessionId); }
  private localParentId(parentId: string): string { const p = `${this.runner.hostId}/`; return parentId.startsWith(p) ? parentId.slice(p.length) : parentId; }

  private async postMessageSafe(toSessionId: string, text: string, from: { sessionId: string; title: string; host: string }, label: string): Promise<'ok' | 'not_found' | 'error'> {
    try { await this.runner.message({ toSessionId, text, from }); return 'ok'; }
    catch (e) { if ((e as { code?: string })?.code === 'not_found') return 'not_found'; logErr(label)(e); return 'error'; }
  }

  private async sendParentReport(payload: DevChildReportPayload): Promise<void> {
    const localId = this.localParentId(payload.parentId);
    if (await this.runner.load(localId).catch(() => null)) {
      const st = await this.postMessageSafe(localId, payload.messageText, { sessionId: payload.childId, title: payload.childTitle, host: payload.childHost ?? this.runner.hostId }, 'child report message');
      if (st === 'not_found') return;
      await this.enqueueWake(localId, payload.wakeText, { id: payload.reportId, ...(payload.to ? { to: payload.to } : {}), ...(payload.update ? { update: true } : {}) });
      return;
    }
    if (!this.runner.deps.reportParent) {
      console.error(`[dev-studio] child report parent ${payload.parentId} not found on ${this.runner.hostId} and no hub relay is configured`);
      return;
    }
    try { if (await this.runner.deps.reportParent(payload) === false) await this.queueRemoteReport(payload); }
    catch (e) { logErr('child report relay failed')(e); await this.queueRemoteReport(payload); }
  }

  /** Hub/node receiver for a child report relayed from another host (deduped by reportId). */
  async deliverChildReport(payload: DevChildReportPayload): Promise<boolean> {
    const parentId = this.localParentId(payload.parentId);
    if (this.isKnownReport(payload.reportId)) return false;
    this.reportInFlight.add(payload.reportId);
    try {
      if (!(await this.runner.load(parentId).catch(() => null))) return false;
      if (payload.messageText.trim()) {
        await this.postMessageSafe(parentId, payload.messageText, {
          sessionId: payload.childId === 'ci-wake' ? '' : payload.childId, title: payload.childTitle, host: payload.childHost ?? this.runner.hostId,
        }, 'relayed child report message');
      }
      this.reportInFlight.delete(payload.reportId);
      await this.enqueueWake(parentId, payload.wakeText, { id: payload.reportId, ...(payload.to ? { to: payload.to } : {}), ...(payload.update ? { update: true } : {}) });
      return true;
    } finally { this.reportInFlight.delete(payload.reportId); }
  }

  private async sendChildOutcome(childId: string, kind: 'report' | 'failure', rawText: string, reportId?: string): Promise<void> {
    const child = await loadStudioSession(this.runner.deps.axHome, childId);
    if (!child?.parentId || (kind === 'report' && !rawText.trim())) return;
    const wakeId = `${kind}:${childId}:${reportId ?? `turn-${crypto.randomUUID().slice(0, 8)}`}`;
    if (this.isKnownReport(wakeId)) return;
    this.reportInFlight.add(wakeId);
    try {
      const summary = oneLine(rawText).slice(0, 600) || '오류로 멈췄어요.';
      const brKo = child.branch ? ` (브랜치 ${child.branch})` : '', brEn = child.branch ? `, branch ${child.branch}` : '';
      await this.sendParentReport({
        parentId: child.parentId, childId, childTitle: child.title,
        ...(child.branch ? { childBranch: child.branch } : {}), childHost: this.runner.hostId, reportId: wakeId,
        messageText: kind === 'report' ? `하위 세션 "${child.title}"이 한 차례 일을 마쳤어요${brKo}: ${summary}` : `⚠️ 하위 세션 "${child.title}"이 오류로 멈췄어요${brKo}: ${summary}`,
        wakeText: kind === 'report' ? `Sub-session "${child.title}" (${childId}${brEn}) finished a turn: ${summary}` : `Escalation: sub-session "${child.title}" (${childId}${brEn}) stopped with an error: ${summary}`,
        ...(child.reportTo ? { to: child.reportTo } : {}), ...(kind === 'failure' ? { update: true } : {}),
      });
    } finally { this.reportInFlight.delete(wakeId); }
  }

  report(childId: string, lastText: string, reportId?: string): Promise<void> { return this.sendChildOutcome(childId, 'report', lastText, reportId); }
  reportFailure(childId: string, reason: string, reportId?: string): Promise<void> { return this.sendChildOutcome(childId, 'failure', reason, reportId); }

  /** One watchdog tick: flushes remote outbox and escalates silent running child sessions to their parent. */
  async stallTick(now = Date.now()): Promise<void> {
    if (this.stallRunning) return;
    this.stallRunning = true;
    try {
      await this.flushRemoteOutbox().catch(() => undefined);
      const active = this.runner.runningSessionIds(), activeSet = new Set(active);
      for (const id of [...this.stalls.keys()]) if (!activeSet.has(id)) this.stalls.delete(id);
      for (const id of active) {
        if (this.runner.pendingPermissions(id).length > 0 || this.hasBlockingAsk(id)) { this.runner.touchActivity(id); this.stalls.delete(id); continue; }
        const last = this.runner.liveActivityAt(id);
        if (last === undefined) continue;
        if (now - last < this.stallThresholdMs) { this.stalls.delete(id); continue; }
        const child = await loadStudioSession(this.runner.deps.axHome, id).catch(() => null);
        const lastNow = child?.parentId && this.runner.isRunning(id) ? this.runner.liveActivityAt(id) : undefined;
        if (lastNow === undefined || lastNow !== last || now - lastNow < this.stallThresholdMs) { this.stalls.delete(id); continue; }
        let state = this.stalls.get(id);
        if (!state || state.lastActivityAt !== last) { state = { stalledSince: new Date(last).toISOString(), lastActivityAt: last, lastNotifiedAt: 0, notices: 0 }; this.stalls.set(id, state); }
        if (now - state.lastNotifiedAt < this.stallRenotifyMs) continue;
        state.lastNotifiedAt = now; state.notices += 1;
        const wakeId = `stall:${id}:${state.stalledSince}:${state.notices}`;
        if (this.isKnownReport(wakeId)) continue;
        const line = `[하위 세션 응답 없음] ${child!.title || id} — ${Math.max(1, Math.floor((now - last) / 60_000))}분째 출력이 없어요 (모델 ${resolveDevModel(child!.model).label}). 중단·재시도·다른 모델 중 골라 지휘하세요.`;
        this.reportInFlight.add(wakeId);
        try {
          await this.sendParentReport({
            parentId: child!.parentId!, childId: id, childTitle: child!.title || id,
            ...(child!.branch ? { childBranch: child!.branch } : {}), childHost: this.runner.hostId,
            reportId: wakeId, messageText: line, wakeText: line, ...(child!.reportTo ? { to: child!.reportTo } : {}), update: true,
          });
        } catch (e) { logErr('stall notice failed')(e); }
        finally { this.reportInFlight.delete(wakeId); }
      }
    } finally { this.stallRunning = false; }
  }

  /** Delivers queued reports to an idle parent as one turn (respecting MAX_REPORT_WAKES except stall/ci-wake). */
  async wake(parentId: string): Promise<void> {
    if (this.waking.has(parentId)) return;
    const all = this.queued.get(parentId);
    if (!all?.length || this.runner.isRunning(parentId)) return;
    const n = this.wakes.get(parentId) ?? 0, bypassBudget = (id: string) => id.startsWith('stall:') || id.startsWith('ci-wake:');
    const reports = n >= MAX_REPORT_WAKES ? all.filter((r) => bypassBudget(r.id)) : all;
    if (!reports.length) return;
    const countsTowardBudget = reports.some((r) => !bypassBudget(r.id));

    this.waking.add(parentId);
    try {
      const prompt = reports.every((r) => r.id.startsWith('ci-wake:'))
        ? `${reports.map((r) => r.text).join('\n')}\n\nCI 대기 결과가 도착했어요. 위 결과에 따라 이어서 필요한 작업(병합·수정·배포 등)을 진행하거나 오너에게 간단히 알려 주세요.`
        : reportPrompt(reports.map((r) => r.text), reports.some((r) => r.update) ? 'update' : 'report');
      let targets = reports.flatMap((r) => (r.to ? [r.to] : []));
      if (targets.length && targets.length < reports.length) {
        const parent = await this.runner.load(parentId);
        const fallback = parent?.overlay?.model || parent?.summary.model;
        if (fallback) targets.push(resolveDevModel(fallback).id);
      }
      targets = [...new Set(targets)];
      const dropSent = () => {
        const sent = new Set(reports.map((r) => r.id)), rest = (this.queued.get(parentId) ?? []).filter((r) => !sent.has(r.id));
        if (rest.length) this.queued.set(parentId, rest); else this.queued.delete(parentId);
        return sent;
      };
      try {
        await this.runner.send({ sessionId: parentId, prompt, ...(targets.length ? { targets } : {}) }, { fromReport: true });
        for (const id of dropSent()) lruAdd(this.delivered, id, MAX_DELIVERED);
        if (countsTowardBudget) this.wakes.set(parentId, n + 1);
        await this.savePending(); await this.saveDelivered();
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code !== 'busy' && code !== 'not_found') logErr(`parent wake failed for ${parentId}`)(e);
        if (code === 'not_found') { dropSent(); await this.savePending(); }
      }
    } finally { this.waking.delete(parentId); }
  }

  private async depth(sessionId: string): Promise<number> {
    const seen = new Set<string>();
    let id: string | undefined = sessionId, d = 0;
    while (id && !seen.has(id) && d <= MAX_DEPTH) { seen.add(id); id = (await loadStudioSession(this.runner.deps.axHome, id))?.parentId; if (id) d++; }
    return d;
  }

  private emit(sessionId: string, turn: DevTurn, proposal: DevSubsessionProposal): void {
    this.runner.bus.emit(sessionId, { type: 'proposal', data: { sessionId, turnId: turn.id, proposal: { ...proposal } } });
    this.runner.changed(sessionId);
    if (proposal.state === 'pending') { try { this.runner.deps.onProposal?.(sessionId, { ...proposal }); } catch { /* notification only */ } }
  }
}
