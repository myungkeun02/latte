/**
 * Coordinator → Worker DAG orchestration engine for Dev Studio.
 * Durable Run/Task DAG state, dependency-aware parallel fan-out, 3-strike circuit breaker,
 * restart recovery, cross-vendor review retargeting, and strict parent ownership enforcement.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { blindSessionTitle, blindSlug, blindTitle, redactAuthorship, redactImplementerIdentity, slugNamesImplementer } from './blind-review.js';
import { formatLattePrinciplesBlock, loadLattePrinciples } from './latte-principles.js';
import {
  FORMALIZER_CONTRACT, PERF_DEMON_CONTRACT, REVIEWER_CONTRACT, SCOPED_REREVIEW_CONTRACT, WORKER_RESULT_CONTRACT,
  assessCompletionPatch, assessEvidenceDetail, isReadOnlyRole, kindDirective, normalizeTaskKind,
  parseReviewResult, parseWorkerResult,
  type EffectiveReviewVerdict, type EvidenceAssessment, type QualityVerdict, type SpecVerdict, type TaskKind, type WorkerVerdict,
} from './worker-result.js';
import type { DevRunner } from './runner.js';
import { resolveProjectRepo, type DevStudioProject } from './dev-projects.js';
import { modelFamily } from './external-hooks.js';
import { crossFamilyReviewerFor, recommendOrchestrationRoles } from './harness.js';
import { maskSecrets } from './instructions.js';
import { clip, JsonFileStore, KeyedMutex, oneLine, rec, trimStr } from './internal/json-store.js';
import { PrCache } from './prs.js';
import { listStudioSessions, loadStudioSession } from './scanner.js';
import { canonicalRepoRoot, childModel, inferWorkerRole, MAX_DEPTH, normalizeFeatureKey } from './subsessions.js';
import {
  resolveDevModel,
  type DevOrchestrationSummary, type DevOrchestrationTaskSummary, type DevPR, type DevTool, type DevTurn, type DevWorkerRole, type StoredStudioSession,
} from './types.js';

export type OrchestrationTaskStatus = 'pending' | 'ready' | 'dispatched' | 'completed' | 'failed' | 'blocked';
export type OrchestrationRunStatus = 'running' | 'completed' | 'failed' | 'stopped';
export type DagConvergence = 'empty' | 'all-done' | 'stuck' | 'active';
export const DEFAULT_MAX_CONCURRENT = 4, DEFAULT_MAX_ATTEMPTS = 3, MAX_TASKS_PER_RUN = 12;
export const DISPATCH_STALE_THRESHOLD = 20;
export const REVIEW_ROUND_CAP = 2;
const KEEP_RUNS = 80;
const execFileAsync = promisify(execFile);

export interface OrchestrationDecisionGate {
  cardId: string;
  question: string;
  options?: string[];
  openedAt: number;
}

export interface StaleBaseCheckResult {
  ok: boolean;
  stale: boolean;
  behindCount: number;
  threshold: number;
  baseRef: string;
  upstreamRef?: string;
  bypassed?: boolean;
  reason?: string;
}

export type GitBehindRunner = (
  repoPath: string,
  args: string[],
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const defaultGitBehindRunner: GitBehindRunner = async (repoPath, args) => {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, { cwd: repoPath, timeout: 5_000 });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(err.stdout ?? '').trim(), stderr: String(err.stderr ?? err.message ?? '').trim() };
  }
};

/**
 * Guards worktree dispatch against severely stale base branches (`behindCount >= DISPATCH_STALE_THRESHOLD`)
 * unless `allowStaleBase` is explicitly opted in. Local-only repos without a remote tracking ref pass safely.
 */
export async function checkStaleBase(
  repoPath: string,
  baseBranch?: string,
  allowStaleBase = false,
  opts?: { threshold?: number; git?: GitBehindRunner },
): Promise<StaleBaseCheckResult> {
  const threshold = opts?.threshold ?? DISPATCH_STALE_THRESHOLD;
  const runGit = opts?.git ?? defaultGitBehindRunner;

  let baseRef = baseBranch?.trim() || '';
  if (!baseRef) {
    const cur = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    baseRef = cur.ok && cur.stdout && cur.stdout !== 'HEAD' ? cur.stdout : 'main';
  }

  let upstreamRef: string | undefined;
  let countRes: { ok: boolean; stdout: string; stderr: string };
  if (baseRef.includes('/')) {
    upstreamRef = baseRef;
    countRes = await runGit(repoPath, ['rev-list', '--count', `HEAD..${upstreamRef}`]);
  } else {
    upstreamRef = `origin/${baseRef}`;
    countRes = await runGit(repoPath, ['rev-list', '--count', `${baseRef}..${upstreamRef}`]);
    if (!countRes.ok) {
      countRes = await runGit(repoPath, ['rev-list', '--count', `HEAD..${upstreamRef}`]);
    }
  }

  if (!countRes.ok) {
    return { ok: true, stale: false, behindCount: 0, threshold, baseRef };
  }
  const behindCount = Number.parseInt(countRes.stdout.trim(), 10);
  if (!Number.isFinite(behindCount) || behindCount < 0) {
    return { ok: true, stale: false, behindCount: 0, threshold, baseRef, upstreamRef };
  }

  const stale = behindCount >= threshold;
  if (stale && !allowStaleBase) {
    return {
      ok: false,
      stale: true,
      behindCount,
      threshold,
      baseRef,
      upstreamRef,
      reason: `Base branch "${baseRef}" is ${behindCount} commits behind ${upstreamRef} (threshold: ${threshold}). Pull/rebase first or set allowStaleBase: true.`,
    };
  }
  return {
    ok: true,
    stale,
    behindCount,
    threshold,
    baseRef,
    upstreamRef,
    ...(stale && allowStaleBase ? { bypassed: true } : {}),
  };
}

export interface OrchestrationTask {
  id: string; title: string; spec: string; deps: string[]; model: string;
  explicitModel?: boolean; repo?: string; explicitRepo?: boolean; worktree: boolean;
  allowStaleBase?: boolean;
  feature?: string; role?: DevWorkerRole; kind?: TaskKind; status: OrchestrationTaskStatus;
  reviewRound?: number; reviewVerdict?: EffectiveReviewVerdict;
  specVerdict?: SpecVerdict; qualityVerdict?: QualityVerdict; reviewedHead?: string; outOfScopeNotes?: string[];
  workerVerdict?: WorkerVerdict; evidenceStatus?: EvidenceAssessment; evidenceFlagged?: boolean; evidenceReason?: string;
  emptyPatch?: boolean; emptyPatchReason?: string; toolSummary?: string; hasDiffChanges?: boolean;
  pendingGate?: OrchestrationDecisionGate; gateAnswer?: string;
  childSessionId?: string; branch?: string; reused?: boolean; queued?: boolean; queuedItemId?: string;
  attempts: number; maxAttempts: number; result?: string; error?: string; updatedAt: string;
}
export interface OrchestrationRun {
  id: string; coordinatorSessionId: string; coordinatorModel?: string; projectId?: string; background?: boolean;
  blindReview?: boolean; maxReviewRounds?: number;
  objective: string; status: OrchestrationRunStatus; maxConcurrent: number; tasks: OrchestrationTask[];
  createdAt: string; updatedAt: string; completedAt?: string;
}
export interface TaskSpecInput {
  id?: string; title: string; brief: string; deps?: string[]; ai?: string; repo?: string;
  worktree?: boolean; allowStaleBase?: boolean; feature?: string; role?: DevWorkerRole; kind?: TaskKind; branch?: string; maxAttempts?: number;
}
export interface ChildTurnOutcome {
  ok: boolean; text: string; aborted?: boolean; interrupted?: boolean; usageLimited?: boolean;
  orchTask?: { runId: string; taskId: string };
  tools?: readonly DevTool[];
  toolSummary?: string;
  hasDiffChanges?: boolean;
}
export interface OrchestrationTaskSummary extends DevOrchestrationTaskSummary {
  kind?: TaskKind;
  workerVerdict?: WorkerVerdict;
  evidenceStatus?: EvidenceAssessment;
  evidenceFlagged?: boolean;
  evidenceReason?: string;
  emptyPatch?: boolean;
  hasDiffChanges?: boolean;
  toolSummary?: string;
  reviewVerdict?: EffectiveReviewVerdict;
  reviewVerified?: boolean;
  specVerdict?: SpecVerdict;
  qualityVerdict?: QualityVerdict;
  reviewedHead?: string;
  outOfScopeNotes?: string[];
}
export interface OrchestrationSummary extends DevOrchestrationSummary {
  tasks?: OrchestrationTaskSummary[];
}

const loadedProjectId = (loaded: { overlay?: { projectId?: string } | null; summary: { projectId?: string } }) =>
  loaded.overlay?.projectId ?? loaded.summary.projectId;

/** Validates task ids, dependency references, and acyclicity (Kahn's topological check). */
export function validateTaskDag(tasks: readonly { id: string; deps: readonly string[] }[]): void {
  if (!tasks.length) throw new Error('At least one task is required.');
  if (tasks.length > MAX_TASKS_PER_RUN) throw new Error(`Too many tasks (max ${MAX_TASKS_PER_RUN} per run).`);
  const ids = new Set<string>(), indeg = new Map<string, number>(), children = new Map<string, string[]>();
  for (const t of tasks) {
    if (!t.id || !/^[A-Za-z0-9._-]{1,40}$/.test(t.id)) throw new Error(`Invalid task id "${t.id}".`);
    if (ids.has(t.id)) throw new Error(`Duplicate task id "${t.id}".`);
    ids.add(t.id); indeg.set(t.id, 0); children.set(t.id, []);
  }
  for (const t of tasks) for (const d of t.deps) {
    if (d === t.id) throw new Error(`Task "${t.id}" cannot depend on itself.`);
    if (!ids.has(d)) throw new Error(`Task "${t.id}" depends on unknown task "${d}".`);
    indeg.set(t.id, (indeg.get(t.id) ?? 0) + 1); children.get(d)!.push(t.id);
  }
  const q = [...indeg.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  let visited = 0;
  while (q.length) {
    visited++;
    for (const next of children.get(q.shift()!) ?? []) { const deg = (indeg.get(next) ?? 0) - 1; indeg.set(next, deg); if (deg === 0) q.push(next); }
  }
  if (visited !== tasks.length) throw new Error('Task dependencies contain a cycle.');
}

/** Advances dependency transitions (`pending` → `ready` or `blocked`) and evaluates DAG convergence. */
export function reconcileDag(run: OrchestrationRun, nowIso = new Date().toISOString()): { unblocked: string[]; blocked: string[]; convergence: DagConvergence } {
  const byId = new Map(run.tasks.map((t) => [t.id, t])), unblocked: string[] = [], blocked: string[] = [];
  for (const t of run.tasks) {
    if (t.pendingGate && t.status !== 'completed' && t.status !== 'failed') {
      if (t.status !== 'blocked') {
        t.status = 'blocked';
        t.error = `Waiting for decision gate "${t.pendingGate.cardId}": ${t.pendingGate.question}`;
        t.updatedAt = nowIso;
        blocked.push(t.id);
      }
    }
  }
  for (let progressed = true; progressed;) {
    progressed = false;
    for (const t of run.tasks) {
      if (t.status !== 'pending' || t.pendingGate) continue;
      const failedDep = t.deps.find((d) => {
        const dep = byId.get(d);
        return dep?.status === 'failed' || (dep?.status === 'blocked' && !dep.pendingGate);
      });
      if (failedDep) { t.status = 'blocked'; t.error = `Blocked by failed dependency "${failedDep}".`; t.updatedAt = nowIso; blocked.push(t.id); progressed = true; }
      else if (t.deps.every((d) => byId.get(d)?.status === 'completed')) { t.status = 'ready'; t.updatedAt = nowIso; unblocked.push(t.id); progressed = true; }
    }
  }
  if (!run.tasks.length) return { unblocked, blocked, convergence: 'empty' };
  const n = (s: OrchestrationTaskStatus) => run.tasks.filter((t) => t.status === s).length;
  const openGates = run.tasks.filter((t) => Boolean(t.pendingGate) && t.status !== 'completed' && t.status !== 'failed').length;
  const pending = n('pending'), ready = n('ready'), dispatched = n('dispatched');
  if (openGates > 0) return { unblocked, blocked, convergence: 'active' };
  return { unblocked, blocked, convergence: pending === 0 && ready === 0 && dispatched === 0 ? 'all-done' : ready === 0 && dispatched === 0 && pending > 0 ? 'stuck' : 'active' };
}

export function summaryOfRun(run: OrchestrationRun): OrchestrationSummary {
  const n = (...ss: OrchestrationTaskStatus[]) => run.tasks.filter((t) => ss.includes(t.status)).length;
  return {
    runId: run.id, objective: run.objective, status: run.status, total: run.tasks.length,
    done: n('completed'), active: n('dispatched', 'ready', 'pending'), failed: n('failed'), blocked: n('blocked'),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    tasks: run.tasks.map((t): OrchestrationTaskSummary => ({
      id: t.id, title: t.title, status: t.status, attempts: t.attempts, maxAttempts: t.maxAttempts, deps: [...t.deps],
      ...(t.childSessionId ? { workerSessionId: t.childSessionId } : {}),
      ...(t.feature ? { feature: t.feature } : {}), ...(t.role ? { role: t.role } : {}),
      ...(t.kind ? { kind: t.kind } : {}),
      ...(t.reused ? { reused: true } : {}), ...(t.branch ? { branch: t.branch } : {}),
      ...(t.repo ? { repo: t.repo } : {}), ...(t.model ? { model: t.model } : {}),
      ...(t.workerVerdict ? { workerVerdict: t.workerVerdict } : {}),
      ...(t.evidenceStatus ? { evidenceStatus: t.evidenceStatus } : {}),
      ...(t.evidenceFlagged ? { evidenceFlagged: true } : {}),
      ...(t.evidenceReason ? { evidenceReason: clip(maskSecrets(t.evidenceReason), 200) } : {}),
      ...(t.emptyPatch ? { emptyPatch: true } : {}),
      ...(typeof t.hasDiffChanges === 'boolean' ? { hasDiffChanges: t.hasDiffChanges } : {}),
      ...(t.toolSummary ? { toolSummary: clip(maskSecrets(t.toolSummary), 240) } : {}),
      ...(t.reviewVerdict ? { reviewVerdict: t.reviewVerdict } : {}),
      ...(t.role === 'review' && t.reviewVerdict ? { reviewVerified: t.reviewVerdict === 'PASS' } : {}),
      ...(t.specVerdict ? { specVerdict: t.specVerdict } : {}),
      ...(t.qualityVerdict ? { qualityVerdict: t.qualityVerdict } : {}),
      ...(t.reviewedHead ? { reviewedHead: t.reviewedHead } : {}),
      ...(t.outOfScopeNotes?.length ? { outOfScopeNotes: [...t.outOfScopeNotes] } : {}),
      ...(t.error ? { error: clip(maskSecrets(t.error), 200) } : {}),
    })),
  };
}

export function reviewRoundCap(run: Pick<OrchestrationRun, 'maxReviewRounds'>): number {
  const n = run.maxReviewRounds;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(10, Math.max(1, Math.round(n))) : REVIEW_ROUND_CAP;
}

function reviewKey(run: OrchestrationRun, task: OrchestrationTask): string | undefined {
  if (task.feature) return `feature:${task.feature}`;
  const pr = task.spec.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i)?.[0]?.toLowerCase();
  if (pr) return pr;
  const targets = run.tasks.filter(t => task.deps.includes(t.id) && !isReadOnlyRole(t.role));
  const features = new Set(targets.map(t => t.feature));
  if (features.size === 1 && targets[0]?.feature) return `feature:${targets[0].feature}`;
  return targets.length ? `${run.id}:${targets.map(t => t.id).join(',')}` : undefined;
}

function cappedReviews(run: OrchestrationRun): OrchestrationTask[] {
  return run.tasks.filter(t => t.role === 'review' && (t.reviewRound ?? 0) >= reviewRoundCap(run)
    && t.reviewVerdict !== 'PASS' && ['completed', 'failed', 'blocked'].includes(t.status));
}

/** Appended to every aggregation report: a run must not end with its PRs left open. */
export const OPEN_PR_GUARD = 'Open-PR guard: list every PR opened by this run (PR URLs in the task results above, plus `gh pr list --state open` in each project repo). '
  + 'Do NOT end your turn while any of them is still open: get cross-review PASS + full tests (send review findings back to the child that made the PR), merge, then deploy and verify per the project release flow. '
  + 'If a PR truly cannot be finished, send the owner an ask_owner card with the reason and 2-4 options, and only then end the turn.';

/** Agent-to-agent English aggregation report sent to the coordinator once all tasks settle. */
export function formatAggregationReport(run: OrchestrationRun): string {
  const s = summaryOfRun(run);
  const lines = run.tasks.map((t) => {
    const reviewTag = t.role === 'review' && (t.reviewRound || t.reviewVerdict)
      ? `review${t.reviewRound ? ` round ${t.reviewRound}` : ''} (${t.reviewVerdict === 'UNKNOWN' ? 'UNKNOWN/unverified' : (t.reviewVerdict ?? t.status)})`
      : '';
    const meta = [
      reviewTag,
      t.specVerdict ? `spec=${t.specVerdict}` : '',
      t.qualityVerdict ? `quality=${t.qualityVerdict}` : '',
      t.reviewedHead ? `head=${t.reviewedHead.slice(0, 12)}` : '',
      t.kind ? `kind=${t.kind}` : '',
      t.evidenceStatus ? `evidence=${t.evidenceStatus}${t.evidenceFlagged ? ' [UNVERIFIED]' : ''}` : '',
      t.workerVerdict ? `verdict=${t.workerVerdict}` : '',
      t.emptyPatch ? 'empty_patch' : '',
      t.status.toUpperCase(), t.childSessionId ? `session ${t.childSessionId}` : '', t.feature ? `feature ${t.feature}` : '',
      t.reused ? 'reused' : '', t.branch ? `branch ${t.branch}` : '', t.attempts > 0 ? `failures ${t.attempts}/${t.maxAttempts}` : '',
    ].filter(Boolean).join(', ');
    return `- [${t.id}] ${t.title} (${meta}): ${clip(t.status === 'completed' ? (t.result || '(no summary)') : (t.error || '(no error detail)'), 360)}`;
  });
  const unverifiedReviews = run.tasks.filter((t) => t.role === 'review' && t.reviewVerdict === 'UNKNOWN');
  const flaggedEvidence = run.tasks.filter((t) => t.evidenceFlagged);
  return [
    `Orchestration run ${run.id} ("${run.objective}") settled as ${run.status}: ${s.done}/${s.total} completed, ${s.failed} failed, ${s.blocked} blocked.`,
    ...lines,
    ...(unverifiedReviews.length
      ? [`Unverified review verdict(s): ${unverifiedReviews.map((t) => t.id).join(', ')} returned UNKNOWN (missing explicit VERDICT/SPEC_VERDICT/QUALITY_VERDICT) — do NOT treat as PASS.`]
      : []),
    ...(flaggedEvidence.length
      ? [`Evidence verification flag(s): ${flaggedEvidence.map((t) => `${t.id}=${t.evidenceStatus}`).join(', ')} — verify tool outputs before treating checks as proven.`]
      : []),
    'Review the evidence per task, verify if anything needs follow-up or integration, and report the outcome to the owner in Korean.',
    ...(cappedReviews(run).length
      ? [`Review round cap reached (${reviewRoundCap(run)}). Stop for an owner decision via ask_owner before any further review or merge.`]
      : [OPEN_PR_GUARD]),
  ].join('\n');
}

/** Korean owner-visible summary message stored in the coordinator transcript upon convergence. */
export function formatOwnerRunSummary(run: OrchestrationRun): string {
  const s = summaryOfRun(run);
  const tagOf: Record<string, string> = { completed: '성공', failed: '실패', blocked: '차단' };
  return [
    `${run.status === 'completed' ? '✅' : '⚠️'} 오케스트레이션 "${run.objective}" 완료 (${s.done}/${s.total} 성공${s.failed ? `, ${s.failed} 실패` : ''}${s.blocked ? `, ${s.blocked} 차단` : ''})`,
    ...(cappedReviews(run).length ? [`검수 상한(${reviewRoundCap(run)}회)에 도달해 오너 결정이 필요해요.`] : []),
    ...run.tasks.map((t) => {
      const badges = [
        t.role === 'review' && t.reviewVerdict
          ? (t.reviewVerdict === 'PASS' ? '검수 PASS' : t.reviewVerdict === 'BLOCK' ? '검수 BLOCK' : '검수 미확인(UNKNOWN)')
          : '',
        t.reviewedHead ? `head ${t.reviewedHead.slice(0, 7)}` : '',
        t.evidenceFlagged ? `증거 미검증(${t.evidenceStatus})` : '',
        t.emptyPatch ? '빈 패치' : '',
      ].filter(Boolean).join(' · ');
      return `- [${tagOf[t.status] ?? t.status}] ${t.title}${t.branch ? ` (${t.branch})` : ''}${badges ? ` [${badges}]` : ''}: ${clip(t.result || t.error || '', 160)}`;
    }),
  ].join('\n');
}

function isBlindReview(run: OrchestrationRun, task: OrchestrationTask): boolean {
  return task.role === 'review' && run.blindReview !== false;
}

export function dependencyContext(run: OrchestrationRun, task: OrchestrationTask): string {
  const blind = isBlindReview(run, task);
  const byId = new Map(run.tasks.map(t => [t.id, t]));
  return task.deps.flatMap(id => {
    const dep = byId.get(id);
    if (dep?.status !== 'completed') return [];
    const meta = [
      dep.childSessionId && !blind ? `session=${dep.childSessionId}` : '',
      dep.branch && !(blind && slugNamesImplementer(dep.branch)) ? `branch=${dep.branch}` : '',
    ].filter(Boolean).join(', ');
    const formal = dep.role === 'formalize';
    const redact = formal ? redactAuthorship : redactImplementerIdentity;
    const raw = dep.result || '(no summary)';
    const body = blind ? redact(raw) : raw;
    const name = blind ? blindTitle(dep.title) : dep.title;
    return [`- [${blind ? blindSlug(id, 'task') : id}] ${name}${meta ? ` (${meta})` : ''}: ${formal ? body : clip(body, 400)}`];
  }).join('\n');
}

function taskLabel(run: OrchestrationRun, task: OrchestrationTask): string {
  return isBlindReview(run, task) ? blindSessionTitle(task.id, task.title) : `${task.id}: ${task.title}`;
}

export function workerPreamble(run: OrchestrationRun, task: OrchestrationTask, principlesBlock = ''): string {
  const blind = isBlindReview(run, task);
  const deps = dependencyContext(run, task);
  const feature = task.feature && (blind ? blindSlug(task.feature, 'change') : task.feature);
  const kindNote = !isReadOnlyRole(task.role) ? kindDirective(task.kind) : '';
  return [
    `[Orchestration Run ${run.id} · Task ${taskLabel(run, task)}${feature ? ` · feature:${feature}` : ''}]`,
    `Run objective: ${blind ? redactImplementerIdentity(run.objective) : run.objective}`,
    'You are a dispatched worker agent. Complete only this task within your workspace, verify your changes, and end with a concise summary of what changed, verification evidence, and any open blockers.',
    ...(blind ? ['Blind cross-review: judge the diff, spec, principles and evidence only. Do not seek the author’s identity.'] : []),
    ...(task.reviewRound ? [`Review round ${task.reviewRound}/${reviewRoundCap(run)}.`] : []),
    ...(task.role === 'formalize' ? [FORMALIZER_CONTRACT] : []),
    ...(task.role === 'perf' ? [PERF_DEMON_CONTRACT, WORKER_RESULT_CONTRACT] : []),
    ...(!isReadOnlyRole(task.role) && task.role !== 'perf' ? [WORKER_RESULT_CONTRACT] : []),
    ...(kindNote ? [kindNote] : []),
    ...(task.role === 'review' ? [REVIEWER_CONTRACT, ...((task.reviewRound ?? 0) >= 2 ? [SCOPED_REREVIEW_CONTRACT] : [])] : []),
    ...(principlesBlock ? ['', blind ? redactAuthorship(principlesBlock) : principlesBlock] : []),
    ...(deps ? ['', 'Completed dependencies:', deps] : []),
    '', blind ? redactAuthorship(task.spec) : task.spec,
  ].join('\n');
}

function retryPreamble(run: OrchestrationRun, task: OrchestrationTask, errorText: string): string {
  const blind = isBlindReview(run, task);
  return [
    `[Orchestration Retry ${task.attempts}/${task.maxAttempts} · Run ${run.id} · Task ${taskLabel(run, task)}]`,
    `Your previous attempt failed: ${clip(blind ? redactImplementerIdentity(errorText) : errorText, 400)}`,
    'Inspect the current workspace state, resolve the failure, verify your changes, and report the final evidence.',
  ].join('\n\n');
}

function resolveTaskRepo(id: string, rawRepo: string, project: DevStudioProject | undefined, coordSummary: { repoPath?: string; repoName?: string }): string | undefined {
  if (!rawRepo) return undefined;
  if (project) {
    const matched = resolveProjectRepo(project, rawRepo);
    if (!matched) throw new Error(`Task "${id}" repo "${rawRepo}" is not in project "${project.id}" repos (${project.repos.join(', ')}).`);
    return matched;
  }
  const normCoord = coordSummary.repoPath ? path.resolve(coordSummary.repoPath) : '';
  const ok = Boolean(normCoord) && (path.resolve(rawRepo) === normCoord || (!rawRepo.includes('/') && !rawRepo.includes('\\') && (path.basename(normCoord) === rawRepo || coordSummary.repoName === rawRepo)));
  if (!ok) throw new Error(`Task "${id}" cannot target repo "${rawRepo}" outside a project session.`);
  return coordSummary.repoPath;
}

function retargetSameFamilyReviews(tasks: OrchestrationTask[], reviewCandidates: readonly string[]): void {
  const candidates = [...new Set(reviewCandidates.map((m) => resolveDevModel(m).id))];
  if (!candidates.length) return;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    if (t.role !== 'review' || !t.deps.length) continue;
    const depTasks = t.deps.map((d) => byId.get(d)).filter((d): d is OrchestrationTask => Boolean(d));
    const implDeps = depTasks.filter(d => !isReadOnlyRole(d.role)), targetDeps = implDeps.length ? implDeps : depTasks;
    if (!targetDeps.length) continue;
    const depFamilies = new Set(targetDeps.map((d) => modelFamily(d.model)));
    if (!depFamilies.has(modelFamily(t.model))) continue;
    const retargeted = candidates.find((m) => !depFamilies.has(modelFamily(m))) ?? crossFamilyReviewerFor(targetDeps[0]!.model, candidates);
    if (retargeted && modelFamily(retargeted) !== modelFamily(t.model)) { t.model = resolveDevModel(retargeted).id; t.explicitModel = true; }
  }
}

export class OrchestrationDesk {
  private runs: OrchestrationRun[] = [];
  private loaded = false;
  private readonly store: JsonFileStore<{ runs: OrchestrationRun[] }>;
  private readonly runLocks = new KeyedMutex();

  constructor(private readonly runner: DevRunner) {
    this.store = new JsonFileStore(path.join(runner.deps.axHome, 'dev-studio', 'orchestration.json'), () => ({ runs: [] }), (raw) => {
      const list = (raw as { runs?: unknown })?.runs;
      return Array.isArray(list) ? { runs: list.filter((r): r is OrchestrationRun => Boolean(r && typeof (r as OrchestrationRun).id === 'string' && typeof (r as OrchestrationRun).coordinatorSessionId === 'string')) } : null;
    });
  }

  private withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> { return this.runLocks.withLock(runId, fn); }
  flush(): Promise<void> { return this.store.flush(); }
  private load(): void { if (!this.loaded) { this.loaded = true; this.runs = this.store.readSync().runs; } }
  private save(): Promise<void> { this.runs = this.runs.slice(-KEEP_RUNS); return this.store.write({ runs: this.runs }, { pretty: true }); }

  latestSummary(coordinatorSessionId: string): OrchestrationSummary | undefined {
    this.load();
    const mine = this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId);
    return mine.length ? summaryOfRun([...mine].reverse().find((r) => r.status === 'running') ?? mine.at(-1)!) : undefined;
  }
  listRuns(coordinatorSessionId?: string): OrchestrationRun[] {
    this.load();
    return (coordinatorSessionId ? this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId) : this.runs).map((r) => structuredClone(r));
  }

  async createRun(coordinatorSessionId: string, input: { objective: string; tasks: TaskSpecInput[]; maxConcurrent?: number; reportTo?: string; blindReview?: boolean; maxReviewRounds?: number }): Promise<OrchestrationRun> {
    this.load();
    const objective = oneLine(input.objective).slice(0, 200);
    if (!objective) throw new Error('"objective" is required.');
    const loaded = await this.runner.load(coordinatorSessionId);
    if (!loaded) throw new Error('Coordinator session not found.');
    if ((await this.depth(coordinatorSessionId)) >= MAX_DEPTH) throw new Error(`Cannot orchestrate deeper than ${MAX_DEPTH} nesting levels.`);

    const parentModel = input.reportTo || loaded.overlay?.model || loaded.summary.model || 'claude:opus';
    const projectId = loadedProjectId(loaded), project = projectId ? await this.runner.getProject(projectId) : undefined;
    const defaultWorktree = project ? project.worktree : true, nowIso = new Date().toISOString();
    const normalized: OrchestrationTask[] = input.tasks.map((raw, idx) => {
      const id = trimStr(raw.id) || `t${idx + 1}`, title = oneLine(trimStr(raw.title)).slice(0, 72), spec = trimStr(raw.brief).slice(0, 8000);
      if (!title || !spec) throw new Error(`Task "${id}" requires both "title" and "brief".`);
      const deps = [...new Set((raw.deps ?? []).map(trimStr).filter(Boolean))], repo = resolveTaskRepo(id, trimStr(raw.repo), project, loaded.summary);
      const maxAttempts = typeof raw.maxAttempts === 'number' && Number.isFinite(raw.maxAttempts) ? Math.min(5, Math.max(1, Math.round(raw.maxAttempts))) : DEFAULT_MAX_ATTEMPTS;
      const feature = normalizeFeatureKey(raw.feature), role = inferWorkerRole({ role: raw.role, id, title }), kind = normalizeTaskKind(raw.kind), branch = trimStr(raw.branch) || undefined;
      return {
        id, title, spec, deps, model: childModel(raw.ai, parentModel),
        ...(trimStr(raw.ai) ? { explicitModel: true } : {}), ...(repo ? { repo, explicitRepo: true } : {}),
        ...(feature ? { feature } : {}), role, ...(kind ? { kind } : {}), ...(branch ? { branch } : {}),
        worktree: typeof raw.worktree === 'boolean' ? raw.worktree : defaultWorktree,
        ...(raw.allowStaleBase === true ? { allowStaleBase: true } : {}),
        status: deps.length === 0 ? 'ready' : 'pending', attempts: 0, maxAttempts, updatedAt: nowIso,
      };
    });
    validateTaskDag(normalized);
    retargetSameFamilyReviews(normalized, [...(project?.roles?.review ?? []), ...recommendOrchestrationRoles(this.runner.deps.availableModels?.()).review]);

    for (const perf of normalized.filter(t => t.role === 'perf')) {
      const covered = normalized.some(t => t.role === 'review' && t.deps.includes(perf.id)
        && (!t.feature || !perf.feature || t.feature === perf.feature) && modelFamily(t.model) !== modelFamily(perf.model));
      if (!covered) throw new Error(`Task "${perf.id}" requires a dependent cross-vendor review.`);
    }
    const maxConcurrent = typeof input.maxConcurrent === 'number' && Number.isFinite(input.maxConcurrent) ? Math.min(6, Math.max(1, Math.round(input.maxConcurrent))) : DEFAULT_MAX_CONCURRENT;
    const run: OrchestrationRun = {
      id: `run-${crypto.randomBytes(4).toString('hex')}`, coordinatorSessionId, coordinatorModel: resolveDevModel(parentModel).id,
      ...(projectId ? { projectId } : {}), ...(project?.orchestration === 'background' ? { background: true } : {}),
      blindReview: input.blindReview !== false, maxReviewRounds: reviewRoundCap(input),
      objective, status: 'running', maxConcurrent, tasks: normalized, createdAt: nowIso, updatedAt: nowIso,
    };
    this.runs.push(run);
    await this.save(); await this.dispatchReady(run.id);
    this.runner.changed(coordinatorSessionId);
    return structuredClone(run);
  }

  markTaskStarted(ref: { runId: string; taskId: string }): void {
    this.load();
    const task = this.runs.find((r) => r.id === ref.runId && r.status === 'running')?.tasks.find((t) => t.id === ref.taskId);
    if (task?.queued) { delete task.queued; delete task.queuedItemId; task.updatedAt = new Date().toISOString(); }
  }

  /** Opens a first-class decision gate on a task, keeping it `blocked` until resolved via `resolveDecisionGate`. */
  async openDecisionGate(
    runId: string,
    taskId: string,
    gate: { cardId: string; question: string; options?: string[]; openedAt?: number },
  ): Promise<OrchestrationTask | null> {
    this.load();
    if (!this.runs.some((r) => r.id === runId && r.status === 'running')) return null;
    return this.withRunLock(runId, async () => {
      const run = this.runs.find((r) => r.id === runId && r.status === 'running');
      const task = run?.tasks.find((t) => t.id === taskId);
      if (!run || !task || task.status === 'completed' || task.status === 'failed') return null;
      const nowIso = new Date().toISOString();
      task.pendingGate = {
        cardId: gate.cardId,
        question: gate.question,
        ...(gate.options?.length ? { options: [...gate.options] } : {}),
        openedAt: gate.openedAt ?? Date.now(),
      };
      task.status = 'blocked';
      task.error = `Waiting for decision gate "${gate.cardId}": ${gate.question}`;
      task.updatedAt = nowIso;
      run.updatedAt = nowIso;
      reconcileDag(run, nowIso);
      await this.save();
      this.runner.changed(run.coordinatorSessionId);
      return structuredClone(task);
    });
  }

  /** Resolves an open decision gate by `cardId`, unblocking the task and advancing the DAG. */
  async resolveDecisionGate(
    cardId: string,
    answer: string,
  ): Promise<{ runId: string; taskId: string; status: OrchestrationTaskStatus } | null> {
    this.load();
    const targetRun = this.runs.find(
      (r) => r.status === 'running' && r.tasks.some((t) => t.pendingGate?.cardId === cardId),
    );
    if (!targetRun) return null;
    return this.withRunLock(targetRun.id, async () => {
      const run = this.runs.find((r) => r.id === targetRun.id && r.status === 'running');
      const task = run?.tasks.find((t) => t.pendingGate?.cardId === cardId);
      if (!run || !task) return null;
      const nowIso = new Date().toISOString();
      const trimmedAnswer = trimStr(answer) || 'approved';
      delete task.pendingGate;
      delete task.error;
      task.gateAnswer = trimmedAnswer;
      task.spec = `${task.spec}\n\n[Decision Gate Resolved (${cardId})]\nAnswer: ${trimmedAnswer}`;
      task.status = 'pending';
      task.updatedAt = nowIso;
      await this.finishTaskMutation(run, nowIso, true);
      return { runId: run.id, taskId: task.id, status: task.status };
    });
  }

  dispatchReady(runId: string): Promise<string[]> { return this.withRunLock(runId, () => this.dispatchReadyUnlocked(runId)); }

  /** Reserve a round at dispatch, including other active runs, but never count a retry twice. */
  private nextReviewRound(run: OrchestrationRun, task: OrchestrationTask): number {
    const key = reviewKey(run, task);
    if (!key) return 1;
    let count: number | undefined;
    for (const other of this.runs) {
      if (other.coordinatorSessionId !== run.coordinatorSessionId) continue;
      for (const t of other.tasks) {
        if (t.role !== 'review' || reviewKey(other, t) !== key || (!t.childSessionId && t.status !== 'completed' && t.status !== 'dispatched')) continue;
        // Only the first retained review may carry rounds from evicted runs. A PASS
        // closes the cycle even if older persisted round numbers were cumulative.
        if (t.reviewVerdict === 'PASS') count = 0;
        else count = count === undefined ? (t.reviewRound ?? 1) : count + 1;
      }
    }
    return (count ?? 0) + 1;
  }

  private async dispatchReadyUnlocked(runId: string): Promise<string[]> {
    this.load();
    const run = this.runs.find((r) => r.id === runId);
    if (!run || run.status !== 'running') return [];
    reconcileDag(run, new Date().toISOString());
    const dispatchedIds: string[] = [];
    const coordLoaded = await this.runner.load(run.coordinatorSessionId).catch(() => null);
    const activeCount = () => run.tasks.filter((t) => t.status === 'dispatched').length;

    for (const task of run.tasks.filter((t) => t.status === 'ready')) {
      if (activeCount() >= run.maxConcurrent) break;
      task.updatedAt = new Date().toISOString();
      if (task.role === 'review') {
        task.reviewRound ??= this.nextReviewRound(run, task);
        if (task.reviewRound > reviewRoundCap(run)) {
          task.status = 'blocked';
          task.error = `Review round cap reached (${reviewRoundCap(run)}). Ask the owner before continuing.`;
          continue;
        }
      }
      task.status = 'dispatched';
      const orchTask = { runId: run.id, taskId: task.id };
      const role: DevWorkerRole = task.role ?? inferWorkerRole({ id: task.id, title: task.title });
      const targetRepo = task.repo ?? coordLoaded?.summary.repoPath;
      try {
        const blind = isBlindReview(run, task);
        const feature = task.feature && (blind ? blindSlug(task.feature, 'change') : task.feature);
        const branch = blind && task.branch && slugNamesImplementer(task.branch) ? undefined : task.branch;
        const match = await this.runner.findReusableChild({
          coordinatorSessionId: run.coordinatorSessionId, ...(run.projectId ? { projectId: run.projectId } : {}),
          ...(feature ? { feature } : {}), role, ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(task.explicitRepo ? { explicitRepo: true } : {}), ...(branch ? { branch } : {}),
        });
        // A previous unblinded conversation would reveal the author even with a clean prompt.
        const history = blind && match ? this.runs.filter(r => r.tasks.some(t =>
          t.childSessionId === match.id && t.feature === task.feature)) : [];
        const existing = !blind || (history.length && history.every(r => r.blindReview === true)) ? match : undefined;
        const principles = targetRepo && isReadOnlyRole(role)
          ? formatLattePrinciplesBlock(await loadLattePrinciples(targetRepo)) : '';
        const prompt = workerPreamble(run, task, principles);
        if (existing) {
          const modelOpt = task.explicitModel || role === 'review' || role === 'perf' ? { model: task.model } : {};
          const enqueueFollowUp = async () => {
            const { item } = await this.runner.enqueue(existing.id, { text: prompt, ...modelOpt, fromAgent: true, orchTask });
            task.queued = true; task.queuedItemId = item.id;
          };
          if (this.runner.isRunning(existing.id)) await enqueueFollowUp();
          else {
            try { await this.runner.send({ sessionId: existing.id, prompt, ...modelOpt }, { fromAgent: true, orchTask }); }
            catch (e) { if ((e as { code?: string })?.code === 'busy') await enqueueFollowUp(); else throw e; }
          }
          task.childSessionId = existing.id; task.reused = true;
          if (existing.branch) task.branch = existing.branch;
        } else {
          if (task.worktree && targetRepo) {
            const staleCheck = await checkStaleBase(targetRepo, undefined, task.allowStaleBase === true);
            if (!staleCheck.ok) throw new Error(staleCheck.reason ?? 'Base branch is too stale for worktree dispatch.');
          }
          const child = await this.runner.fork({
            parentId: run.coordinatorSessionId, prompt, title: blind ? blindSessionTitle(task.id, task.title) : `[${task.id}] ${task.title}`, model: task.model,
            ...(task.repo ? { repoPath: task.repo } : {}),
            ...(branch ? { branch } : {}),
            worktree: task.worktree, withContext: false, ...(run.projectId ? { projectId: run.projectId } : {}),
            ...(run.background ? { background: true } : {}), ...(feature ? { feature } : {}),
            workerRole: role, fromAgent: true, ...(run.coordinatorModel ? { reportTo: run.coordinatorModel } : {}), orchTask,
          });
          task.childSessionId = child.id;
          if (child.branch) task.branch = child.branch;
        }
        task.updatedAt = new Date().toISOString();
        dispatchedIds.push(task.id);
      } catch (e) {
        task.attempts += 1; task.status = 'failed'; task.updatedAt = new Date().toISOString();
        task.error = (e as { easy?: string; message?: string })?.easy ?? (e as Error)?.message ?? 'Worker start failed.';
      }
    }
    await this.finishTaskMutation(run, new Date().toISOString(), false);
    return dispatchedIds;
  }

  private async finishTaskMutation(run: OrchestrationRun, nowIso: string, dispatchNext = true): Promise<void> {
    const post = reconcileDag(run, nowIso);
    run.updatedAt = nowIso; await this.save();
    if (post.convergence === 'all-done' || post.convergence === 'stuck') await this.settleRun(run);
    else if (dispatchNext) await this.dispatchReadyUnlocked(run.id);
    this.runner.changed(run.coordinatorSessionId);
  }

  private findDispatchedTask(run: OrchestrationRun | undefined, childSessionId: string, orchTask?: { runId: string; taskId: string }): OrchestrationTask | undefined {
    if (!run || run.status !== 'running') return undefined;
    return orchTask ? run.tasks.find((x) => x.id === orchTask.taskId && x.status === 'dispatched') : run.tasks.find((x) => x.childSessionId === childSessionId && x.status === 'dispatched' && !x.queued);
  }

  /** Called by DevRunner when any session finishes a turn; returns true if handled by an active run. */
  async onChildTurnFinished(childSessionId: string, outcome: ChildTurnOutcome): Promise<boolean> {
    this.load();
    let targetRunId: string | undefined;
    if (outcome.orchTask) {
      const r = this.runs.find((x) => x.id === outcome.orchTask!.runId && x.status === 'running');
      if (this.findDispatchedTask(r, childSessionId, outcome.orchTask)) targetRunId = r!.id;
    } else for (let i = this.runs.length - 1; i >= 0; i--) {
      if (this.findDispatchedTask(this.runs[i], childSessionId)) { targetRunId = this.runs[i]!.id; break; }
    }
    if (!targetRunId) return false;
    return this.withRunLock(targetRunId, async () => {
      const hitRun = this.runs.find((x) => x.id === targetRunId && x.status === 'running');
      const hitTask = this.findDispatchedTask(hitRun, childSessionId, outcome.orchTask);
      if (!hitRun || !hitTask) return false;
      delete hitTask.queued; delete hitTask.queuedItemId;
      const nowIso = new Date().toISOString();
      if (outcome.usageLimited) {
        hitTask.error = 'Waiting for provider usage-limit reset.'; hitTask.updatedAt = nowIso; hitRun.updatedAt = nowIso;
        await this.save(); this.runner.changed(hitRun.coordinatorSessionId); return true;
      }
      if (outcome.ok) {
        const text = outcome.text || 'Completed.';
        const role: DevWorkerRole = hitTask.role ?? 'implement';
        hitTask.status = 'completed';
        if (outcome.toolSummary) hitTask.toolSummary = outcome.toolSummary;
        if (typeof outcome.hasDiffChanges === 'boolean') hitTask.hasDiffChanges = outcome.hasDiffChanges;
        if (role === 'review') {
          const rev = parseReviewResult(text);
          hitTask.reviewVerdict = rev.verdict;
          if (rev.specVerdict) hitTask.specVerdict = rev.specVerdict; else delete hitTask.specVerdict;
          if (rev.qualityVerdict) hitTask.qualityVerdict = rev.qualityVerdict; else delete hitTask.qualityVerdict;
          if (rev.reviewedHead) hitTask.reviewedHead = rev.reviewedHead; else delete hitTask.reviewedHead;
          if (rev.outOfScopeNotes.length) hitTask.outOfScopeNotes = rev.outOfScopeNotes; else delete hitTask.outOfScopeNotes;
          const ev = assessEvidenceDetail(text, outcome.tools, 'review');
          hitTask.evidenceStatus = ev.status;
          hitTask.evidenceFlagged = ev.status === 'claimed' || ev.status === 'stale';
          if (ev.reason) hitTask.evidenceReason = ev.reason;
          else if (ev.status === 'claimed') hitTask.evidenceReason = 'EVIDENCE에 기재된 검증 명령이 실제 완료된 도구 실행 로그에서 확인되지 않았습니다.';
          else delete hitTask.evidenceReason;
          hitTask.emptyPatch = false;
          delete hitTask.emptyPatchReason;
          delete hitTask.workerVerdict;
          if (hitTask.reviewVerdict === 'BLOCK') hitTask.status = 'failed';
        } else {
          const parsed = parseWorkerResult(text, role);
          const ev = assessEvidenceDetail(text, outcome.tools, role);
          const patch = assessCompletionPatch({
            kind: hitTask.kind,
            role,
            tools: outcome.tools,
            hasDiffChanges: outcome.hasDiffChanges,
            text,
          });
          const readOnlyTask = isReadOnlyRole(role) || hitTask.kind === 'investigate';
          if (parsed.verdict) hitTask.workerVerdict = parsed.verdict as WorkerVerdict; else delete hitTask.workerVerdict;
          hitTask.evidenceStatus = ev.status;
          hitTask.evidenceFlagged = ev.status === 'claimed' || ev.status === 'stale' || (!readOnlyTask && ev.status === 'none');
          if (ev.reason) hitTask.evidenceReason = ev.reason;
          else if (ev.status === 'claimed') hitTask.evidenceReason = 'EVIDENCE에 기재된 검증 명령이 실제 완료된 도구 실행 로그에서 확인되지 않았습니다.';
          else if (!readOnlyTask && ev.status === 'none') hitTask.evidenceReason = '완료 응답에 검증 EVIDENCE 블록이 없습니다.';
          else delete hitTask.evidenceReason;
          hitTask.emptyPatch = patch.emptyPatch;
          if (patch.reason) hitTask.emptyPatchReason = patch.reason; else delete hitTask.emptyPatchReason;
          if (patch.emptyPatch) hitTask.status = 'failed';
        }
        // Masking a single word after "Author:" first would leave the rest of a multi-word model name.
        const spec = role === 'formalize';
        hitTask.result = spec ? maskSecrets(hitRun.blindReview === false ? text : redactAuthorship(text)).slice(0, 8000) : clip(text, 1200);
        if (hitTask.reviewVerdict === 'BLOCK') hitTask.error = `Review BLOCK: ${hitTask.result}`;
        else if (hitTask.emptyPatch) hitTask.error = `empty_patch: ${hitTask.emptyPatchReason ?? 'No file edits or git diff changes detected.'}`;
        else delete hitTask.error;
        hitTask.updatedAt = nowIso;
      } else {
        hitTask.attempts += 1;
        const errText = clip(outcome.text || 'Worker turn failed.', 600);
        hitTask.error = errText; hitTask.updatedAt = nowIso;
        if (outcome.aborted || hitTask.attempts >= hitTask.maxAttempts) {
          hitTask.status = 'failed';
          if (!outcome.aborted && hitTask.attempts >= hitTask.maxAttempts) hitTask.error = `Circuit broken (${hitTask.attempts}/${hitTask.maxAttempts}): ${errText}`;
        } else {
          hitRun.updatedAt = nowIso; await this.save();
          setTimeout(() => { this.runner.track(this.retryTask(hitRun.id, hitTask.id, errText)); }, 0).unref?.();
          return true;
        }
      }
      await this.finishTaskMutation(hitRun, nowIso, true);
      return true;
    });
  }

  private retryTask(runId: string, taskId: string, lastError: string): Promise<void> { return this.withRunLock(runId, () => this.retryTaskUnlocked(runId, taskId, lastError)); }

  private async retryTaskUnlocked(runId: string, taskId: string, lastError: string): Promise<void> {
    this.load();
    const run = this.runs.find((r) => r.id === runId), task = run?.tasks.find((t) => t.id === taskId);
    if (!run || run.status !== 'running' || !task || task.status !== 'dispatched' || !task.childSessionId) return;
    try {
      await this.runner.send({ sessionId: task.childSessionId, prompt: retryPreamble(run, task, lastError), model: task.model }, { fromAutoContinue: true, orchTask: { runId: run.id, taskId: task.id } });
    } catch (e) {
      task.status = 'failed'; delete task.queued; delete task.queuedItemId;
      task.error = `Retry failed to start: ${(e as Error)?.message ?? e}`; task.updatedAt = new Date().toISOString();
      await this.finishTaskMutation(run, task.updatedAt, true);
    }
  }

  /** Reconciles active runs after a daemon restart: retries or fails orphaned dispatched tasks and advances the DAG. */
  async recoverAfterRestart(): Promise<void> {
    this.load();
    for (const runId of this.runs.filter((r) => r.status === 'running').map((r) => r.id)) {
      await this.withRunLock(runId, async () => {
        const run = this.runs.find((r) => r.id === runId);
        if (!run || run.status !== 'running') return;
        const nowIso = new Date().toISOString(), retriesToRun: Array<{ taskId: string; reason: string }> = [];
        for (const task of run.tasks) {
          if (task.status !== 'dispatched') continue;
          const childId = task.childSessionId;
          if (childId && this.runner.isRunning(childId)) continue;
          const child = childId ? await loadStudioSession(this.runner.deps.axHome, childId).catch(() => null) : null;
          if (child && task.queued && task.queuedItemId && child.queue?.some((q) => q.id === task.queuedItemId)) continue;
          if (child?.usageLimit?.autoContinue && child.usageLimit.attempts < child.usageLimit.maxAttempts) continue;
          delete task.queued; delete task.queuedItemId; task.attempts += 1; task.updatedAt = nowIso;
          if (task.attempts >= task.maxAttempts) { task.status = 'failed'; task.error = `Circuit broken (${task.attempts}/${task.maxAttempts}): Worker interrupted by daemon restart.`; }
          else if (child && childId) { task.error = 'Worker interrupted by daemon restart.'; retriesToRun.push({ taskId: task.id, reason: task.error }); }
          else { delete task.childSessionId; delete task.reused; task.status = 'ready'; task.error = 'Worker session lost during restart; re-dispatching.'; }
        }
        const post = reconcileDag(run, nowIso);
        run.updatedAt = nowIso; await this.save();
        for (const r of retriesToRun) await this.retryTaskUnlocked(run.id, r.taskId, r.reason);
        const after = reconcileDag(run, new Date().toISOString());
        if (run.status === 'running') {
          if (after.convergence === 'all-done' || after.convergence === 'stuck') await this.settleRun(run);
          else if (post.convergence === 'active' || after.convergence === 'active') await this.dispatchReadyUnlocked(run.id);
        }
        this.runner.changed(run.coordinatorSessionId);
      });
    }
  }

  private postCoordinatorMessage(run: OrchestrationRun, text: string): Promise<unknown> {
    return this.runner.message({ toSessionId: run.coordinatorSessionId, text, from: { sessionId: run.id, title: `오케스트레이션 · ${run.objective}`, host: this.runner.hostId } }).catch(() => undefined);
  }

  private async settleRun(run: OrchestrationRun): Promise<void> {
    if (run.status !== 'running') return;
    const nowIso = new Date().toISOString();
    run.status = run.tasks.some((t) => t.status === 'failed' || t.status === 'blocked') ? 'failed' : 'completed';
    run.completedAt = nowIso; run.updatedAt = nowIso;
    await this.save();
    await this.postCoordinatorMessage(run, formatOwnerRunSummary(run));
    await this.runner.subsessions.enqueueWake(run.coordinatorSessionId, formatAggregationReport(run), { id: `orchestration:${run.id}`, ...(run.coordinatorModel ? { to: run.coordinatorModel } : {}), update: true });
  }

  async stopRun(coordinatorSessionId: string, runId?: string): Promise<boolean> {
    this.load();
    const candidate = runId ? this.runs.find((r) => r.id === runId && r.coordinatorSessionId === coordinatorSessionId) : [...this.runs].reverse().find((r) => r.coordinatorSessionId === coordinatorSessionId && r.status === 'running');
    if (!candidate || candidate.status !== 'running') return false;
    return this.withRunLock(candidate.id, async () => {
      const run = this.runs.find((r) => r.id === candidate.id && r.coordinatorSessionId === coordinatorSessionId);
      if (!run || run.status !== 'running') return false;
      const nowIso = new Date().toISOString();
      run.status = 'stopped'; run.completedAt = nowIso; run.updatedAt = nowIso;
      for (const t of run.tasks) {
        if (t.status === 'dispatched' && t.childSessionId) {
          if (t.queued && t.queuedItemId) void this.runner.deleteQueued(t.childSessionId, t.queuedItemId).catch(() => undefined);
          else this.runner.stop(t.childSessionId);
        }
        if (t.status === 'pending' || t.status === 'ready' || t.status === 'dispatched') { t.status = 'blocked'; t.error = 'Stopped by owner.'; delete t.queued; delete t.queuedItemId; t.updatedAt = nowIso; }
      }
      await this.save(); await this.postCoordinatorMessage(run, formatAggregationReport(run));
      this.runner.changed(coordinatorSessionId);
      return true;
    });
  }

  private async lookupChildPrs(children: readonly StoredStudioSession[]): Promise<Map<string, { url: string; state: string; number?: number }>> {
    const out = new Map<string, { url: string; state: string; number?: number }>();
    const prCache = this.runner.deps.prCache, prsByRoot = new Map<string, DevPR[]>();
    const keyOf = (root: string, projectId: string | undefined) => `${root}\0${projectId ?? ''}`;
    if (prCache) {
      const groups = new Map<string, { root: string; projectId?: string }>();
      for (const c of children) {
        if (!c.repoPath || !c.branch || c.branch === 'main' || c.branch === 'master') continue;
        const root = canonicalRepoRoot(c.repoPath);
        if (root) groups.set(keyOf(root, c.projectId), { root, ...(c.projectId ? { projectId: c.projectId } : {}) });
      }
      await Promise.all([...groups.entries()].map(async ([k, g]) => {
        prsByRoot.set(k, await prCache.list(g.root, g.projectId ? { projectId: g.projectId } : undefined).catch(() => [] as DevPR[]));
      }));
    }
    for (const c of children) {
      const hit = c.repoPath && c.branch ? PrCache.forBranch(prsByRoot.get(keyOf(canonicalRepoRoot(c.repoPath), c.projectId)) ?? [], c.branch) : undefined;
      if (hit) out.set(c.id, { url: hit.url, state: hit.state, number: hit.number });
      else if (c.collab?.prUrl) out.set(c.id, { url: c.collab.prUrl, state: c.collab.stage === 'merged' ? 'MERGED' : 'OPEN', ...(c.collab.prNumber ? { number: c.collab.prNumber } : {}) });
    }
    return out;
  }

  /** Lists all child sessions and orchestration tasks owned by `coordinatorSessionId`. */
  async workerStatus(coordinatorSessionId: string): Promise<string> {
    this.load();
    const [all, archivedIds] = await Promise.all([listStudioSessions(this.runner.deps.axHome), this.runner.archivedSessionIds()]);
    const children = all.filter((s) => s.parentId === coordinatorSessionId);
    const runs = this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId).slice(-3);
    if (!children.length && !runs.length) return 'No child workers or orchestration runs exist for this session.';

    const childById = new Map(children.map((c) => [c.id, c])), prByChild = await this.lookupChildPrs(children);
    const fmtPr = (sid?: string) => { const pr = sid ? prByChild.get(sid) : undefined; return !pr ? '' : pr.url ? `, pr=${pr.state} ${pr.url}` : `, pr=#${pr.number ?? '?'} ${pr.state}`; };
    const lines: string[] = [];
    for (const r of runs) {
      const sum = summaryOfRun(r);
      lines.push(`Run ${r.id} (${r.status}) — ${r.objective} [${sum.done}/${sum.total} done, ${sum.active} active, ${sum.failed} failed, ${sum.blocked} blocked]`);
      for (const t of r.tasks) {
        const child = t.childSessionId ? childById.get(t.childSessionId) : undefined;
        const feat = t.feature ?? child?.feature, role = t.role ?? child?.workerRole, branch = t.branch ?? child?.branch;
        const archived = child && this.runner.isSessionArchived(child, archivedIds);
        lines.push(`  - [${t.id}] ${t.title}: ${t.status} (session=${t.childSessionId ?? 'pending'}, live=${t.childSessionId ? this.runner.status(t.childSessionId) : 'none'}, model=${t.model}${feat ? `, feature=${feat}` : ''}${role && role !== 'implement' ? `, role=${role}` : ''}${t.kind ? `, kind=${t.kind}` : ''}${t.evidenceStatus ? `, evidence=${t.evidenceStatus}${t.evidenceFlagged ? '!' : ''}` : ''}${t.reviewVerdict ? `, review=${t.reviewVerdict}` : ''}${t.specVerdict ? `, spec=${t.specVerdict}` : ''}${t.qualityVerdict ? `, quality=${t.qualityVerdict}` : ''}${t.reviewedHead ? `, head=${t.reviewedHead.slice(0, 12)}` : ''}${t.emptyPatch ? ', empty_patch=true' : ''}${t.reused ? ', reused=true' : ''}${t.queued ? ', queued=true' : ''}${branch ? `, branch=${branch}` : ''}${fmtPr(t.childSessionId)}${archived ? ', archived=true' : ''}${t.deps.length ? `, deps=${t.deps.join(',')}` : ''}${t.attempts ? `, failures=${t.attempts}/${t.maxAttempts}` : ''})`);
      }
    }
    const trackedIds = new Set(runs.flatMap((r) => r.tasks.map((t) => t.childSessionId).filter(Boolean)));
    const adhoc = children.filter((c) => !trackedIds.has(c.id));
    if (adhoc.length) {
      lines.push('Sub-sessions:');
      for (const c of adhoc) {
        const last = [...c.turns].reverse().find((t) => t.role === 'assistant');
        const archived = this.runner.isSessionArchived(c, archivedIds);
        lines.push(`  - ${c.id} "${c.title}" (status=${this.runner.status(c.id)}, model=${c.model}${c.feature ? `, feature=${c.feature}` : ''}${c.workerRole && c.workerRole !== 'implement' ? `, role=${c.workerRole}` : ''}${c.branch ? `, branch=${c.branch}` : ''}${fmtPr(c.id)}${archived ? ', archived=true' : ''}${c.usageLimit ? `, usageLimit resets ${c.usageLimit.resetsAt}` : ''}): ${clip(last?.text ?? '(no output yet)', 140)}`);
      }
    }
    return lines.join('\n');
  }

  private async requireOwnedChild(coordinatorSessionId: string, childSessionId: string): Promise<StoredStudioSession> {
    const child = await loadStudioSession(this.runner.deps.axHome, childSessionId);
    if (!child || child.parentId !== coordinatorSessionId) throw new Error(`Worker session "${childSessionId}" is not owned by this session.`);
    return child;
  }

  /** Reads recent turns of a child session owned by `coordinatorSessionId`. */
  async workerRead(coordinatorSessionId: string, childSessionId: string, limit = 6): Promise<string> {
    const child = await this.requireOwnedChild(coordinatorSessionId, childSessionId);
    const live = this.runner.liveTurn(childSessionId);
    const turns: DevTurn[] = [...child.turns, ...(live && !child.turns.some((t) => t.id === live.id) ? [live] : [])];
    const recent = turns.slice(-Math.min(20, Math.max(1, limit)));
    const head = `Worker ${child.id} "${child.title}" (status=${this.runner.status(childSessionId)}, model=${child.model}${child.branch ? `, branch=${child.branch}` : ''}${child.usageLimit ? `, usageLimit=${child.usageLimit.resetsAt}` : ''})`;
    return recent.length
      ? [head, ...recent.map((t) => `[${t.role}${t.status ? `:${t.status}` : ''}] ${clip(t.text, 800)}${t.diffStat ? `\n  diff: ${clip(t.diffStat, 200)}` : ''}`)].join('\n')
      : `${head}\n(no turns yet)`;
  }

  /** Sends a follow-up or steering message to a child session owned by `coordinatorSessionId`. */
  async workerSend(coordinatorSessionId: string, childSessionId: string, message: string, opts: { interrupt?: boolean } = {}): Promise<string> {
    const text = message.trim().slice(0, 8000);
    if (!text) throw new Error('"message" is required.');
    await this.requireOwnedChild(coordinatorSessionId, childSessionId);
    if (this.runner.isRunning(childSessionId)) {
      const { item } = await this.runner.enqueue(childSessionId, { text, fromAgent: true });
      if (opts.interrupt) { await this.runner.runQueuedNow(childSessionId, item.id); return `Interrupted worker ${childSessionId} and queued steering message (${item.id}) to run next.`; }
      return `Worker ${childSessionId} is busy; queued follow-up message (${item.id}) to run after the current turn.`;
    }
    await this.runner.send({ sessionId: childSessionId, prompt: text }, { fromAgent: true });
    return `Sent message to worker ${childSessionId}; it is now running.`;
  }

  /** Handles MCP coordinator tool calls from SubsessionBroker. */
  async handleTool(sessionId: string, tool: string, args: Record<string, unknown>): Promise<string> {
    if (tool === 'worker_status') return this.workerStatus(sessionId);
    if (tool === 'worker_read' || tool === 'worker_send') {
      const childId = trimStr(args.sessionId);
      if (!childId) throw new Error('"sessionId" is required.');
      return tool === 'worker_read'
        ? this.workerRead(sessionId, childId, typeof args.limit === 'number' ? args.limit : 6)
        : this.workerSend(sessionId, childId, trimStr(args.message), { interrupt: args.interrupt === true });
    }
    if (tool !== 'orchestrate_plan') throw new Error(`Unknown orchestration tool: ${tool}`);

    const loaded = await this.runner.load(sessionId);
    if (!loaded) throw new Error('Session not found.');
    const projectId = loadedProjectId(loaded), project = projectId ? await this.runner.getProject(projectId) : undefined;
    if (project?.orchestration === 'off') return '이 프로젝트는 오케스트레이션이 꺼져 있어요(orchestration: "off"). 하위 워커를 띄우지 말고 직접 처리해 주세요.';
    const approvalMode = this.runner.approvalModeOf?.(sessionId) ?? loaded.overlay?.approvalMode ?? loaded.summary.approvalMode;
    if (approvalMode === 'plan') return '계획(plan) 모드에서는 읽기 전용이라 하위 워커를 띄울 수 없어요. 워커 없이 계획을 마무리해 주세요.';
    if (loaded.overlay?.confined) return '제한된 봇 세션에서는 하위 워커를 자동으로 띄울 수 없어요. 현재 작업트리 안에서 직접 처리해 주세요.';

    const objective = trimStr(args.objective), rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
    if (!objective || !rawTasks.length) throw new Error('Both "objective" and non-empty "tasks" are required.');
    const tasks: TaskSpecInput[] = rawTasks.map((x) => {
      const r = rec(x);
      const kind = normalizeTaskKind(r.kind);
      return {
        ...(typeof r.id === 'string' ? { id: r.id } : {}), title: trimStr(r.title), brief: trimStr(r.brief),
        ...(Array.isArray(r.deps) ? { deps: r.deps.filter((d): d is string => typeof d === 'string') } : {}),
        ...(typeof r.ai === 'string' ? { ai: r.ai } : {}), ...(trimStr(r.repo) ? { repo: trimStr(r.repo) } : {}),
        ...(typeof r.worktree === 'boolean' ? { worktree: r.worktree } : {}), ...(r.allowStaleBase === true ? { allowStaleBase: true } : {}), ...(trimStr(r.feature) ? { feature: trimStr(r.feature) } : {}),
        role: inferWorkerRole({ role: r.role, id: trimStr(r.id), title: trimStr(r.title) }),
        ...(kind ? { kind } : {}),
        ...(trimStr(r.branch) ? { branch: trimStr(r.branch) } : {}),
      };
    });
    const turn = this.runner.liveTurn(sessionId);
    const run = await this.createRun(sessionId, {
      ...(typeof args.blindReview === 'boolean' ? { blindReview: args.blindReview } : {}),
      ...(typeof args.maxReviewRounds === 'number' ? { maxReviewRounds: args.maxReviewRounds } : {}),
      objective, tasks, ...(typeof args.maxConcurrent === 'number' ? { maxConcurrent: args.maxConcurrent } : {}),
      ...(turn?.model ? { reportTo: turn.model } : {}),
    });
    await this.runner.deps.audit?.('devstudio.orchestrate', sessionId, { runId: run.id, taskCount: run.tasks.length, ...(project ? { projectId: project.id } : {}) }).catch(() => undefined);
    const started = run.tasks.filter((t) => t.status === 'dispatched').map((t) => `${t.id}→${t.childSessionId}${t.reused ? (t.queued ? ' (reused, queued)' : ' (reused)') : ''}`).join(', ');
    const pending = run.tasks.filter((t) => t.status === 'pending' || t.status === 'ready').map((t) => t.id).join(', ');
    if (cappedReviews(run).length) return `Review round cap reached in run ${run.id}. Ask the owner before continuing.`;
    return `Started orchestration run ${run.id} (${run.tasks.length} tasks). Dispatched now: ${started || 'none'}.${pending ? ` Queued/waiting deps: ${pending}.` : ''} End your turn; AX will wake you once all tasks settle.`;
  }

  private async depth(sessionId: string): Promise<number> {
    const seen = new Set<string>();
    let id: string | undefined = sessionId, d = 0;
    while (id && !seen.has(id) && d <= MAX_DEPTH) { seen.add(id); id = (await loadStudioSession(this.runner.deps.axHome, id))?.parentId; if (id) d++; }
    return d;
  }
}
