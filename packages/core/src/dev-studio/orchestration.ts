/**
 * Coordinator → Worker DAG orchestration engine for Dev Studio.
 * Inspired by Orca's orchestration coordinator, DAG convergence, and escalation circuit breaker
 * (stablyai/orca, MIT: src/main/runtime/orchestration/coordinator/coordinator.ts,
 *  coordinator-dag-convergence.ts, escalation/coordinator-escalation-triage.ts).
 *
 * Key properties:
 *   - Durable Run / Task DAG state in `<axHome>/dev-studio/orchestration.json` (survives daemon restarts).
 *   - Dependency-aware parallel fan-out (default maxConcurrent = 4) into isolated worktree child sessions.
 *   - 3-strike circuit breaker per Task (`attempts >= maxAttempts` → failed, downstream deps → blocked).
 *   - Usage-limit holds never advance the failure count (the worker waits for auto-continue).
 *   - Single aggregated completion wake into the coordinator once all tasks settle.
 *   - Strict ownership enforcement for `worker_status`, `worker_read`, and `worker_send` (`parentId === caller`).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DevRunner } from './runner.js';
import { resolveProjectRepo } from './dev-projects.js';
import { modelFamily } from './external-hooks.js';
import { crossFamilyReviewerFor, recommendOrchestrationRoles } from './harness.js';
import { maskSecrets } from './instructions.js';
import { PrCache } from './prs.js';
import { listStudioSessions, loadStudioSession } from './scanner.js';
import { canonicalRepoRoot, childModel, inferWorkerRole, MAX_DEPTH, normalizeFeatureKey } from './subsessions.js';
import {
  resolveDevModel,
  type DevOrchestrationSummary, type DevPR, type DevTurn, type DevWorkerRole, type StoredStudioSession,
} from './types.js';

export type OrchestrationTaskStatus = 'pending' | 'ready' | 'dispatched' | 'completed' | 'failed' | 'blocked';
export type OrchestrationRunStatus = 'running' | 'completed' | 'failed' | 'stopped';
export type DagConvergence = 'empty' | 'all-done' | 'stuck' | 'active';

export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_TASKS_PER_RUN = 12;
const KEEP_RUNS = 80;

export interface OrchestrationTask {
  id: string;
  title: string;
  spec: string;
  deps: string[];
  model: string;
  explicitModel?: boolean;
  repo?: string;
  explicitRepo?: boolean;
  worktree: boolean;
  feature?: string;
  role?: DevWorkerRole;
  status: OrchestrationTaskStatus;
  childSessionId?: string;
  branch?: string;
  reused?: boolean;
  queued?: boolean;
  queuedItemId?: string;
  attempts: number;
  maxAttempts: number;
  result?: string;
  error?: string;
  updatedAt: string;
}

export interface OrchestrationRun {
  id: string;
  coordinatorSessionId: string;
  coordinatorModel?: string;
  projectId?: string;
  background?: boolean;
  objective: string;
  status: OrchestrationRunStatus;
  maxConcurrent: number;
  tasks: OrchestrationTask[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface TaskSpecInput {
  id?: string;
  title: string;
  brief: string;
  deps?: string[];
  ai?: string;
  repo?: string;
  worktree?: boolean;
  feature?: string;
  role?: DevWorkerRole;
  branch?: string;
  maxAttempts?: number;
}

export interface ChildTurnOutcome {
  ok: boolean;
  text: string;
  aborted?: boolean;
  interrupted?: boolean;
  usageLimited?: boolean;
  orchTask?: { runId: string; taskId: string };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function loadedProjectId(loaded: { overlay?: { projectId?: string } | null; summary: { projectId?: string } }): string | undefined {
  return loaded.overlay?.projectId ?? loaded.summary.projectId;
}

function clip(s: string, n: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > n ? `${clean.slice(0, n - 1)}…` : clean;
}

/**
 * Validates task ids, dependency references, and acyclicity (Kahn's topological check).
 * Throws an Error with a clear message on invalid DAG structure.
 */
export function validateTaskDag(tasks: readonly { id: string; deps: readonly string[] }[]): void {
  if (!tasks.length) throw new Error('At least one task is required.');
  if (tasks.length > MAX_TASKS_PER_RUN) throw new Error(`Too many tasks (max ${MAX_TASKS_PER_RUN} per run).`);
  const ids = new Set<string>();
  for (const t of tasks) {
    if (!t.id || !/^[A-Za-z0-9._-]{1,40}$/.test(t.id)) throw new Error(`Invalid task id "${t.id}".`);
    if (ids.has(t.id)) throw new Error(`Duplicate task id "${t.id}".`);
    ids.add(t.id);
  }
  const indeg = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    indeg.set(t.id, 0);
    children.set(t.id, []);
  }
  for (const t of tasks) {
    for (const d of t.deps) {
      if (d === t.id) throw new Error(`Task "${t.id}" cannot depend on itself.`);
      if (!ids.has(d)) throw new Error(`Task "${t.id}" depends on unknown task "${d}".`);
      indeg.set(t.id, (indeg.get(t.id) ?? 0) + 1);
      children.get(d)!.push(t.id);
    }
  }
  const q = [...indeg.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  let visited = 0;
  while (q.length) {
    const cur = q.shift()!;
    visited++;
    for (const next of children.get(cur) ?? []) {
      const deg = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, deg);
      if (deg === 0) q.push(next);
    }
  }
  if (visited !== tasks.length) throw new Error('Task dependencies contain a cycle.');
}

/**
 * Advances dependency transitions (`pending` → `ready` or `blocked`) and evaluates DAG convergence.
 * Adapted from Orca's `evaluateDagConvergence` (`coordinator-dag-convergence.ts`).
 */
export function reconcileDag(
  run: OrchestrationRun,
  nowIso: string = new Date().toISOString(),
): { unblocked: string[]; blocked: string[]; convergence: DagConvergence } {
  const byId = new Map(run.tasks.map((t) => [t.id, t]));
  const unblocked: string[] = [];
  const blocked: string[] = [];

  // Fixed-point loop so multi-hop failure blocking propagates in one pass.
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const t of run.tasks) {
      if (t.status !== 'pending') continue;
      const failedDep = t.deps.find((d) => {
        const dep = byId.get(d);
        return dep?.status === 'failed' || dep?.status === 'blocked';
      });
      if (failedDep) {
        t.status = 'blocked';
        t.error = `Blocked by failed dependency "${failedDep}".`;
        t.updatedAt = nowIso;
        blocked.push(t.id);
        progressed = true;
        continue;
      }
      if (t.deps.every((d) => byId.get(d)?.status === 'completed')) {
        t.status = 'ready';
        t.updatedAt = nowIso;
        unblocked.push(t.id);
        progressed = true;
      }
    }
  }

  if (!run.tasks.length) return { unblocked, blocked, convergence: 'empty' };
  const pending = run.tasks.filter((t) => t.status === 'pending').length;
  const ready = run.tasks.filter((t) => t.status === 'ready').length;
  const dispatched = run.tasks.filter((t) => t.status === 'dispatched').length;
  if (pending === 0 && ready === 0 && dispatched === 0) {
    return { unblocked, blocked, convergence: 'all-done' };
  }
  if (ready === 0 && dispatched === 0 && pending > 0) {
    return { unblocked, blocked, convergence: 'stuck' };
  }
  return { unblocked, blocked, convergence: 'active' };
}

export function summaryOfRun(run: OrchestrationRun): DevOrchestrationSummary {
  return {
    runId: run.id,
    objective: run.objective,
    status: run.status,
    total: run.tasks.length,
    done: run.tasks.filter((t) => t.status === 'completed').length,
    active: run.tasks.filter((t) => t.status === 'dispatched' || t.status === 'ready' || t.status === 'pending').length,
    failed: run.tasks.filter((t) => t.status === 'failed').length,
    blocked: run.tasks.filter((t) => t.status === 'blocked').length,
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    tasks: run.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      attempts: t.attempts,
      maxAttempts: t.maxAttempts,
      deps: [...t.deps],
      ...(t.childSessionId ? { workerSessionId: t.childSessionId } : {}),
      ...(t.feature ? { feature: t.feature } : {}),
      ...(t.role ? { role: t.role } : {}),
      ...(t.reused ? { reused: true } : {}),
      ...(t.branch ? { branch: t.branch } : {}),
      ...(t.repo ? { repo: t.repo } : {}),
      ...(t.model ? { model: t.model } : {}),
      ...(t.error ? { error: clip(maskSecrets(t.error), 200) } : {}),
    })),
  };
}

/** Appended to every aggregation report: a run must not end with its PRs left open. */
export const OPEN_PR_GUARD = 'Open-PR guard: list every PR opened by this run (PR URLs in the task results above, plus `gh pr list --state open` in each project repo). '
  + 'Do NOT end your turn while any of them is still open: get cross-review PASS + full tests (send review findings back to the child that made the PR), merge, then deploy and verify per the project release flow. '
  + 'If a PR truly cannot be finished, send the owner an ask_owner card with the reason and 2-4 options, and only then end the turn.';

/** Agent-to-agent English aggregation report sent to the coordinator once all tasks settle. */
export function formatAggregationReport(run: OrchestrationRun): string {
  const s = summaryOfRun(run);
  const head = `Orchestration run ${run.id} ("${run.objective}") settled as ${run.status}: `
    + `${s.done}/${s.total} completed, ${s.failed} failed, ${s.blocked} blocked.`;
  const lines = run.tasks.map((t) => {
    const meta = [
      t.status.toUpperCase(),
      t.childSessionId ? `session ${t.childSessionId}` : '',
      t.feature ? `feature ${t.feature}` : '',
      t.reused ? 'reused' : '',
      t.branch ? `branch ${t.branch}` : '',
      t.attempts > 0 ? `failures ${t.attempts}/${t.maxAttempts}` : '',
    ].filter(Boolean).join(', ');
    const body = t.status === 'completed' ? (t.result || '(no summary)') : (t.error || '(no error detail)');
    return `- [${t.id}] ${t.title} (${meta}): ${clip(body, 360)}`;
  });
  return [
    head,
    ...lines,
    'Review the evidence per task, verify if anything needs follow-up or integration, and report the outcome to the owner in Korean.',
    OPEN_PR_GUARD,
  ].join('\n');
}

/** Korean owner-visible summary message stored in the coordinator transcript upon convergence. */
export function formatOwnerRunSummary(run: OrchestrationRun): string {
  const s = summaryOfRun(run);
  const icon = run.status === 'completed' ? '✅' : '⚠️';
  const lines = [`${icon} 오케스트레이션 "${run.objective}" 완료 (${s.done}/${s.total} 성공${s.failed ? `, ${s.failed} 실패` : ''}${s.blocked ? `, ${s.blocked} 차단` : ''})`];
  for (const t of run.tasks) {
    const tag = t.status === 'completed' ? '성공' : t.status === 'failed' ? '실패' : t.status === 'blocked' ? '차단' : t.status;
    lines.push(`- [${tag}] ${t.title}${t.branch ? ` (${t.branch})` : ''}: ${clip(t.result || t.error || '', 160)}`);
  }
  return lines.join('\n');
}

function workerPreamble(run: OrchestrationRun, task: OrchestrationTask): string {
  const byId = new Map(run.tasks.map((t) => [t.id, t]));
  const completedDepLines: string[] = [];
  for (const depId of task.deps) {
    const dep = byId.get(depId);
    if (!dep || dep.status !== 'completed') continue;
    const meta = [
      dep.childSessionId ? `session=${dep.childSessionId}` : '',
      dep.branch ? `branch=${dep.branch}` : '',
    ].filter(Boolean).join(', ');
    const summary = dep.result ? clip(dep.result, 400) : '(no summary)';
    completedDepLines.push(`- [${dep.id}] ${dep.title}${meta ? ` (${meta})` : ''}: ${summary}`);
  }
  return [
    `[Orchestration Run ${run.id} · Task ${task.id}: ${task.title}${task.feature ? ` · feature:${task.feature}` : ''}]`,
    `Run objective: ${run.objective}`,
    'You are a dispatched worker agent. Complete only this task within your workspace, verify your changes, and end with a concise summary of what changed, verification evidence, and any open blockers.',
    ...(completedDepLines.length ? ['', 'Completed dependencies:', ...completedDepLines] : []),
    '',
    task.spec,
  ].join('\n');
}

function retryPreamble(run: OrchestrationRun, task: OrchestrationTask, errorText: string): string {
  return [
    `[Orchestration Retry ${task.attempts}/${task.maxAttempts} · Run ${run.id} · Task ${task.id}: ${task.title}]`,
    `Your previous attempt failed: ${clip(errorText, 400)}`,
    'Inspect the current workspace state, resolve the failure, verify your changes, and report the final evidence.',
  ].join('\n\n');
}

export class OrchestrationDesk {
  private runs: OrchestrationRun[] = [];
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();
  private readonly runLocks = new Map<string, Promise<void>>();
  private readonly file: string;

  constructor(private readonly runner: DevRunner) {
    this.file = path.join(runner.deps.axHome, 'dev-studio', 'orchestration.json');
  }

  /** Serializes state-mutating operations per `runId` so concurrent completions/retries/stops never race. */
  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.runLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const tail = prev.catch(() => undefined).then(() => next);
    this.runLocks.set(runId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.runLocks.get(runId) === tail) this.runLocks.delete(runId);
    }
  }

  /** Waits for any pending persistence write to finish (used on graceful shutdown). */
  async flush(): Promise<void> {
    await this.saving.catch(() => undefined);
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.file, 'utf8')) as { runs?: OrchestrationRun[] };
      if (Array.isArray(raw.runs)) {
        this.runs = raw.runs.filter((r) => r && typeof r.id === 'string' && typeof r.coordinatorSessionId === 'string');
      }
    } catch { /* first run */ }
  }

  private save(): Promise<void> {
    const run = this.saving.catch(() => undefined).then(async () => {
      this.runs = this.runs.slice(-KEEP_RUNS);
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ runs: this.runs }, null, 1), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    this.saving = run;
    return run;
  }

  /** Latest Run owned by `coordinatorSessionId` (active runs take precedence over completed ones). */
  latestSummary(coordinatorSessionId: string): DevOrchestrationSummary | undefined {
    this.load();
    const mine = this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId);
    if (!mine.length) return undefined;
    const active = [...mine].reverse().find((r) => r.status === 'running');
    return summaryOfRun(active ?? mine.at(-1)!);
  }

  listRuns(coordinatorSessionId?: string): OrchestrationRun[] {
    this.load();
    const list = coordinatorSessionId ? this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId) : this.runs;
    return list.map((r) => structuredClone(r));
  }

  /** Creates a new Run with a validated Task DAG and dispatches ready workers in parallel. */
  async createRun(
    coordinatorSessionId: string,
    input: { objective: string; tasks: TaskSpecInput[]; maxConcurrent?: number; reportTo?: string },
  ): Promise<OrchestrationRun> {
    this.load();
    const objective = input.objective.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!objective) throw new Error('"objective" is required.');
    const loaded = await this.runner.load(coordinatorSessionId);
    if (!loaded) throw new Error('Coordinator session not found.');
    if ((await this.depth(coordinatorSessionId)) >= MAX_DEPTH) {
      throw new Error(`Cannot orchestrate deeper than ${MAX_DEPTH} nesting levels.`);
    }
    const parentModel = input.reportTo || loaded.overlay?.model || loaded.summary.model || 'claude:opus';
    const projectId = loadedProjectId(loaded);
    const project = projectId ? await this.runner.getProject(projectId) : undefined;
    const defaultWorktree = project ? project.worktree : true;
    const nowIso = new Date().toISOString();
    const normalized: OrchestrationTask[] = input.tasks.map((raw, idx) => {
      const id = str(raw.id) || `t${idx + 1}`;
      const title = str(raw.title).replace(/\s+/g, ' ').slice(0, 72);
      const spec = str(raw.brief).slice(0, 8000);
      if (!title || !spec) throw new Error(`Task "${id}" requires both "title" and "brief".`);
      const deps = [...new Set((raw.deps ?? []).map(str).filter(Boolean))];
      let repo: string | undefined;
      const rawRepo = str(raw.repo);
      if (rawRepo) {
        if (project) {
          const matched = resolveProjectRepo(project, rawRepo);
          if (!matched) {
            throw new Error(`Task "${id}" repo "${rawRepo}" is not in project "${project.id}" repos (${project.repos.join(', ')}).`);
          }
          repo = matched;
        } else {
          const normCoord = loaded.summary.repoPath ? path.resolve(loaded.summary.repoPath) : '';
          // Accept either the exact coordinator repo path or its repo basename (including `loaded.summary.repoName`
          // when the coordinator runs inside `<repo>/.ax-worktrees/<slug>`), matching the MCP schema's "repo name"
          // description while still rejecting any different repo outside a project session.
          const matchesCoord = Boolean(normCoord) && (
            path.resolve(rawRepo) === normCoord
            || (!rawRepo.includes('/') && !rawRepo.includes('\\') && (path.basename(normCoord) === rawRepo || loaded.summary.repoName === rawRepo))
          );
          if (!matchesCoord) {
            throw new Error(`Task "${id}" cannot target repo "${rawRepo}" outside a project session.`);
          }
          repo = loaded.summary.repoPath;
        }
      }
      const maxAttempts = typeof raw.maxAttempts === 'number' && Number.isFinite(raw.maxAttempts)
        ? Math.min(5, Math.max(1, Math.round(raw.maxAttempts)))
        : DEFAULT_MAX_ATTEMPTS;
      const feature = normalizeFeatureKey(raw.feature);
      const role = inferWorkerRole({ role: raw.role, id, title });
      const branch = str(raw.branch) || undefined;
      const explicitModel = Boolean(str(raw.ai));
      return {
        id, title, spec, deps,
        model: childModel(raw.ai, parentModel),
        ...(explicitModel ? { explicitModel: true } : {}),
        ...(repo ? { repo, explicitRepo: true } : {}),
        ...(feature ? { feature } : {}),
        role,
        ...(branch ? { branch } : {}),
        worktree: typeof raw.worktree === 'boolean' ? raw.worktree : defaultWorktree,
        status: deps.length === 0 ? 'ready' : 'pending',
        attempts: 0,
        maxAttempts,
        updatedAt: nowIso,
      };
    });
    validateTaskDag(normalized);

    // Enforce cross-vendor review: if a `role === 'review'` task shares its modelFamily with its implemented
    // dependencies, auto-retarget to a different-family reviewer when an alternate vendor is available.
    const availableModels = this.runner.deps.availableModels?.();
    const reviewCandidates = [
      ...(project?.roles?.review ?? []),
      ...recommendOrchestrationRoles(availableModels).review,
    ];
    const uniqueReviewCandidates = [...new Set(reviewCandidates.map((m) => resolveDevModel(m).id))];
    if (uniqueReviewCandidates.length > 0) {
      const taskById = new Map(normalized.map((t) => [t.id, t]));
      for (const t of normalized) {
        if (t.role !== 'review' || t.deps.length === 0) continue;
        const depTasks = t.deps.map((d) => taskById.get(d)).filter((d): d is OrchestrationTask => Boolean(d));
        const implDeps = depTasks.filter((d) => d.role !== 'review');
        const targetDeps = implDeps.length ? implDeps : depTasks;
        if (!targetDeps.length) continue;
        const depFamilies = new Set(targetDeps.map((d) => modelFamily(d.model)));
        if (!depFamilies.has(modelFamily(t.model))) continue;
        const retargeted = uniqueReviewCandidates.find((m) => !depFamilies.has(modelFamily(m)))
          ?? crossFamilyReviewerFor(targetDeps[0]!.model, uniqueReviewCandidates);
        if (retargeted && modelFamily(retargeted) !== modelFamily(t.model)) {
          t.model = resolveDevModel(retargeted).id;
          t.explicitModel = true;
        }
      }
    }

    const maxConcurrent = typeof input.maxConcurrent === 'number' && Number.isFinite(input.maxConcurrent)
      ? Math.min(6, Math.max(1, Math.round(input.maxConcurrent)))
      : DEFAULT_MAX_CONCURRENT;

    const run: OrchestrationRun = {
      id: `run-${crypto.randomBytes(4).toString('hex')}`,
      coordinatorSessionId,
      coordinatorModel: resolveDevModel(parentModel).id,
      ...(projectId ? { projectId } : {}),
      ...(project?.orchestration === 'background' ? { background: true } : {}),
      objective,
      status: 'running',
      maxConcurrent,
      tasks: normalized,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.runs.push(run);
    await this.save();
    await this.dispatchReady(run.id);
    this.runner.changed(coordinatorSessionId);
    return structuredClone(run);
  }

  /** Marks a queued orchestration task as actively running once drained onto its child session. */
  markTaskStarted(ref: { runId: string; taskId: string }): void {
    this.load();
    const run = this.runs.find((r) => r.id === ref.runId && r.status === 'running');
    const task = run?.tasks.find((t) => t.id === ref.taskId);
    if (task && task.queued) {
      delete task.queued;
      delete task.queuedItemId;
      task.updatedAt = new Date().toISOString();
    }
  }

  /** Dispatches ready tasks up to `run.maxConcurrent`, reusing non-archived matching children when present. */
  async dispatchReady(runId: string): Promise<string[]> {
    return this.withRunLock(runId, () => this.dispatchReadyUnlocked(runId));
  }

  private async dispatchReadyUnlocked(runId: string): Promise<string[]> {
    this.load();
    const run = this.runs.find((r) => r.id === runId);
    if (!run || run.status !== 'running') return [];
    const nowIso = new Date().toISOString();
    reconcileDag(run, nowIso);
    const dispatchedIds: string[] = [];
    const coordLoaded = await this.runner.load(run.coordinatorSessionId).catch(() => null);

    const activeCount = () => run.tasks.filter((t) => t.status === 'dispatched').length;
    const readyTasks = run.tasks.filter((t) => t.status === 'ready');
    for (const task of readyTasks) {
      if (activeCount() >= run.maxConcurrent) break;
      task.status = 'dispatched';
      task.updatedAt = new Date().toISOString();
      const orchTask = { runId: run.id, taskId: task.id };
      const role: DevWorkerRole = task.role ?? inferWorkerRole({ id: task.id, title: task.title });
      const targetRepo = task.repo ?? coordLoaded?.summary.repoPath;
      try {
        const existing = await this.runner.findReusableChild({
          coordinatorSessionId: run.coordinatorSessionId,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          ...(task.feature ? { feature: task.feature } : {}),
          role,
          ...(targetRepo ? { repoPath: targetRepo } : {}),
          ...(task.explicitRepo ? { explicitRepo: true } : {}),
          ...(task.branch ? { branch: task.branch } : {}),
        });
        if (existing) {
          const prompt = workerPreamble(run, task);
          const modelOpt = task.explicitModel ? { model: task.model } : {};
          const enqueueFollowUp = async () => {
            const { item } = await this.runner.enqueue(existing.id, {
              text: prompt,
              ...modelOpt,
              fromAgent: true,
              orchTask,
            });
            task.queued = true;
            task.queuedItemId = item.id;
          };
          if (this.runner.isRunning(existing.id)) {
            await enqueueFollowUp();
          } else {
            try {
              await this.runner.send({ sessionId: existing.id, prompt, ...modelOpt }, { fromAgent: true, orchTask });
            } catch (e) {
              if ((e as { code?: string })?.code === 'busy') await enqueueFollowUp();
              else throw e;
            }
          }
          task.childSessionId = existing.id;
          task.reused = true;
          if (existing.branch) task.branch = existing.branch;
          task.updatedAt = new Date().toISOString();
          dispatchedIds.push(task.id);
        } else {
          const child = await this.runner.fork({
            parentId: run.coordinatorSessionId,
            prompt: workerPreamble(run, task),
            title: `[${task.id}] ${task.title}`,
            model: task.model,
            ...(task.repo ? { repoPath: task.repo } : {}),
            ...(task.branch ? { branch: task.branch } : {}),
            worktree: task.worktree,
            withContext: false,
            ...(run.projectId ? { projectId: run.projectId } : {}),
            ...(run.background ? { background: true } : {}),
            ...(task.feature ? { feature: task.feature } : {}),
            workerRole: role,
            fromAgent: true,
            ...(run.coordinatorModel ? { reportTo: run.coordinatorModel } : {}),
            orchTask,
          });
          task.childSessionId = child.id;
          if (child.branch) task.branch = child.branch;
          task.updatedAt = new Date().toISOString();
          dispatchedIds.push(task.id);
        }
      } catch (e) {
        const reason = (e as { easy?: string; message?: string })?.easy ?? (e as Error)?.message ?? 'Worker start failed.';
        task.attempts += 1;
        task.error = reason;
        task.updatedAt = new Date().toISOString();
        task.status = 'failed';
      }
    }

    const post = reconcileDag(run, new Date().toISOString());
    run.updatedAt = new Date().toISOString();
    await this.save();
    if (post.convergence === 'all-done' || post.convergence === 'stuck') {
      await this.settleRun(run);
    }
    this.runner.changed(run.coordinatorSessionId);
    return dispatchedIds;
  }

  /**
   * Called by DevRunner when any session finishes a turn.
   * Returns true if the session belongs to an active orchestrated task (so SubsessionDesk does not double-wake).
   */
  async onChildTurnFinished(childSessionId: string, outcome: ChildTurnOutcome): Promise<boolean> {
    this.load();
    let targetRunId: string | undefined;
    if (outcome.orchTask) {
      const r = this.runs.find((x) => x.id === outcome.orchTask!.runId && x.status === 'running');
      const t = r?.tasks.find((x) => x.id === outcome.orchTask!.taskId && x.status === 'dispatched');
      if (r && t) targetRunId = r.id;
    } else {
      for (let i = this.runs.length - 1; i >= 0; i--) {
        const r = this.runs[i]!;
        if (r.status !== 'running') continue;
        const t = r.tasks.find((x) => x.childSessionId === childSessionId && x.status === 'dispatched' && !x.queued);
        if (t) { targetRunId = r.id; break; }
      }
    }
    if (!targetRunId) return false;

    return this.withRunLock(targetRunId, async () => {
      const hitRun = this.runs.find((x) => x.id === targetRunId && x.status === 'running');
      const hitTask = outcome.orchTask
        ? hitRun?.tasks.find((x) => x.id === outcome.orchTask!.taskId && x.status === 'dispatched')
        : hitRun?.tasks.find((x) => x.childSessionId === childSessionId && x.status === 'dispatched' && !x.queued);
      if (!hitRun || !hitTask) return false;
      delete hitTask.queued;
      delete hitTask.queuedItemId;

      const nowIso = new Date().toISOString();
      // Provider usage limit: worker waits for auto-continue without tripping the failure circuit breaker.
      if (outcome.usageLimited) {
        hitTask.error = 'Waiting for provider usage-limit reset.';
        hitTask.updatedAt = nowIso;
        hitRun.updatedAt = nowIso;
        await this.save();
        this.runner.changed(hitRun.coordinatorSessionId);
        return true;
      }

      if (outcome.ok) {
        hitTask.status = 'completed';
        hitTask.result = clip(outcome.text || 'Completed.', 1200);
        delete hitTask.error;
        hitTask.updatedAt = nowIso;
      } else {
        hitTask.attempts += 1;
        const errText = clip(outcome.text || 'Worker turn failed.', 600);
        hitTask.error = errText;
        hitTask.updatedAt = nowIso;
        if (outcome.aborted || hitTask.attempts >= hitTask.maxAttempts) {
          hitTask.status = 'failed';
          if (!outcome.aborted && hitTask.attempts >= hitTask.maxAttempts) {
            hitTask.error = `Circuit broken (${hitTask.attempts}/${hitTask.maxAttempts}): ${errText}`;
          }
        } else {
          // Below circuit-breaker threshold: schedule a bounded retry on the same worker session.
          hitRun.updatedAt = nowIso;
          await this.save();
          const runIdRef = hitRun.id;
          const taskIdRef = hitTask.id;
          const timer = setTimeout(() => {
            this.runner.track(this.retryTask(runIdRef, taskIdRef, errText));
          }, 0);
          timer.unref?.();
          return true;
        }
      }

      const post = reconcileDag(hitRun, nowIso);
      hitRun.updatedAt = nowIso;
      await this.save();

      if (post.convergence === 'all-done' || post.convergence === 'stuck') {
        await this.settleRun(hitRun);
      } else {
        await this.dispatchReadyUnlocked(hitRun.id);
      }
      this.runner.changed(hitRun.coordinatorSessionId);
      return true;
    });
  }

  private async retryTask(runId: string, taskId: string, lastError: string): Promise<void> {
    await this.withRunLock(runId, () => this.retryTaskUnlocked(runId, taskId, lastError));
  }

  private async retryTaskUnlocked(runId: string, taskId: string, lastError: string): Promise<void> {
    this.load();
    const run = this.runs.find((r) => r.id === runId);
    const task = run?.tasks.find((t) => t.id === taskId);
    if (!run || run.status !== 'running' || !task || task.status !== 'dispatched' || !task.childSessionId) return;
    try {
      await this.runner.send({
        sessionId: task.childSessionId,
        prompt: retryPreamble(run, task, lastError),
        model: task.model,
      }, { fromAutoContinue: true, orchTask: { runId: run.id, taskId: task.id } });
    } catch (e) {
      task.status = 'failed';
      delete task.queued;
      delete task.queuedItemId;
      task.error = `Retry failed to start: ${(e as Error)?.message ?? e}`;
      task.updatedAt = new Date().toISOString();
      const post = reconcileDag(run, task.updatedAt);
      run.updatedAt = task.updatedAt;
      await this.save();
      if (post.convergence === 'all-done' || post.convergence === 'stuck') {
        await this.settleRun(run);
      } else {
        await this.dispatchReadyUnlocked(run.id);
      }
      this.runner.changed(run.coordinatorSessionId);
    }
  }

  /**
   * Reconciles active orchestration runs after a daemon restart: any `dispatched` task whose worker
   * session is no longer running (and not actively queued / waiting on usage-limit auto-continue) is
   * retried within its remaining `attempts` budget or marked failed, then the DAG is reconciled and
   * ready tasks are dispatched or the run is settled.
   */
  async recoverAfterRestart(): Promise<void> {
    this.load();
    const runningIds = this.runs.filter((r) => r.status === 'running').map((r) => r.id);
    for (const runId of runningIds) {
      await this.withRunLock(runId, async () => {
        const run = this.runs.find((r) => r.id === runId);
        if (!run || run.status !== 'running') return;
        const nowIso = new Date().toISOString();
        const retriesToRun: Array<{ taskId: string; reason: string }> = [];

        for (const task of run.tasks) {
          if (task.status !== 'dispatched') continue;
          const childId = task.childSessionId;
          if (childId && this.runner.isRunning(childId)) continue;

          const child = childId
            ? await loadStudioSession(this.runner.deps.axHome, childId).catch(() => null)
            : null;
          // If the task's queued follow-up is still in the child's queue (being drained by resumeQueues), keep waiting.
          if (child && task.queued && task.queuedItemId && child.queue?.some((q) => q.id === task.queuedItemId)) {
            continue;
          }
          // If the child is scheduled for automatic usage-limit continuation, keep waiting.
          if (child?.usageLimit?.autoContinue && child.usageLimit.attempts < child.usageLimit.maxAttempts) {
            continue;
          }

          delete task.queued;
          delete task.queuedItemId;
          task.attempts += 1;
          task.updatedAt = nowIso;

          if (task.attempts >= task.maxAttempts) {
            task.status = 'failed';
            task.error = `Circuit broken (${task.attempts}/${task.maxAttempts}): Worker interrupted by daemon restart.`;
          } else if (child && childId) {
            const reason = 'Worker interrupted by daemon restart.';
            task.error = reason;
            retriesToRun.push({ taskId: task.id, reason });
          } else {
            // Child session missing: reset to ready so `dispatchReady` spawns a fresh worker.
            delete task.childSessionId;
            delete task.reused;
            task.status = 'ready';
            task.error = 'Worker session lost during restart; re-dispatching.';
          }
        }

        const post = reconcileDag(run, nowIso);
        run.updatedAt = nowIso;
        await this.save();

        for (const r of retriesToRun) {
          await this.retryTaskUnlocked(run.id, r.taskId, r.reason);
        }

        const afterRetries = reconcileDag(run, new Date().toISOString());
        if (run.status === 'running') {
          if (afterRetries.convergence === 'all-done' || afterRetries.convergence === 'stuck') {
            await this.settleRun(run);
          } else if (post.convergence === 'active' || afterRetries.convergence === 'active') {
            await this.dispatchReadyUnlocked(run.id);
          }
        }
        this.runner.changed(run.coordinatorSessionId);
      });
    }
  }

  private async settleRun(run: OrchestrationRun): Promise<void> {
    if (run.status !== 'running') return;
    const nowIso = new Date().toISOString();
    const anyFailed = run.tasks.some((t) => t.status === 'failed' || t.status === 'blocked');
    run.status = anyFailed ? 'failed' : 'completed';
    run.completedAt = nowIso;
    run.updatedAt = nowIso;
    await this.save();

    // Post owner-visible Korean summary turn + wake coordinator once with structured English aggregation.
    await this.runner.message({
      toSessionId: run.coordinatorSessionId,
      text: formatOwnerRunSummary(run),
      from: { sessionId: run.id, title: `오케스트레이션 · ${run.objective}`, host: this.runner.hostId },
    }).catch(() => undefined);

    await this.runner.subsessions.enqueueWake(
      run.coordinatorSessionId,
      formatAggregationReport(run),
      { id: `orchestration:${run.id}`, ...(run.coordinatorModel ? { to: run.coordinatorModel } : {}), update: true },
    );
  }

  /** Stops all active workers in a coordinator's Run and marks it stopped. */
  async stopRun(coordinatorSessionId: string, runId?: string): Promise<boolean> {
    this.load();
    const candidate = runId
      ? this.runs.find((r) => r.id === runId && r.coordinatorSessionId === coordinatorSessionId)
      : [...this.runs].reverse().find((r) => r.coordinatorSessionId === coordinatorSessionId && r.status === 'running');
    if (!candidate || candidate.status !== 'running') return false;
    return this.withRunLock(candidate.id, async () => {
      const run = this.runs.find((r) => r.id === candidate.id && r.coordinatorSessionId === coordinatorSessionId);
      if (!run || run.status !== 'running') return false;
      const nowIso = new Date().toISOString();
      run.status = 'stopped';
      run.completedAt = nowIso;
      run.updatedAt = nowIso;
      for (const t of run.tasks) {
        if (t.status === 'dispatched' && t.childSessionId) {
          if (t.queued && t.queuedItemId) {
            void this.runner.deleteQueued(t.childSessionId, t.queuedItemId).catch(() => undefined);
          } else {
            this.runner.stop(t.childSessionId);
          }
        }
        if (t.status === 'pending' || t.status === 'ready' || t.status === 'dispatched') {
          t.status = 'blocked';
          t.error = 'Stopped by owner.';
          delete t.queued;
          delete t.queuedItemId;
          t.updatedAt = nowIso;
        }
      }
      await this.save();
      // Report the cancellation to the coordinator as a message (no wake) so it has the failure cause on record.
      await this.runner.message({
        toSessionId: run.coordinatorSessionId,
        text: formatAggregationReport(run),
        from: { sessionId: run.id, title: `오케스트레이션 · ${run.objective}`, host: this.runner.hostId },
      }).catch(() => undefined);
      this.runner.changed(coordinatorSessionId);
      return true;
    });
  }

  // ---- coordinator inspection & steering (strict parent ownership) ----

  /** Resolves PR URL/state for child sessions via PrCache (deduped by canonical repo root) with collab fallback. */
  private async lookupChildPrs(children: readonly StoredStudioSession[]): Promise<Map<string, { url: string; state: string; number?: number }>> {
    const out = new Map<string, { url: string; state: string; number?: number }>();
    const prCache = this.runner.deps.prCache;
    const prsByRoot = new Map<string, DevPR[]>();
    const groupKey = (root: string, projectId: string | undefined) => `${root}\0${projectId ?? ''}`;
    if (prCache) {
      const groups = new Map<string, { root: string; projectId?: string }>();
      for (const c of children) {
        if (!c.repoPath || !c.branch || c.branch === 'main' || c.branch === 'master') continue;
        const root = canonicalRepoRoot(c.repoPath);
        if (!root) continue;
        const key = groupKey(root, c.projectId);
        if (!groups.has(key)) groups.set(key, { root, ...(c.projectId ? { projectId: c.projectId } : {}) });
      }
      await Promise.all([...groups.entries()].map(async ([key, g]) => {
        const list = await prCache.list(g.root, g.projectId ? { projectId: g.projectId } : undefined).catch(() => [] as DevPR[]);
        prsByRoot.set(key, list);
      }));
    }
    for (const c of children) {
      const root = c.repoPath ? canonicalRepoRoot(c.repoPath) : '';
      const list = root ? prsByRoot.get(groupKey(root, c.projectId)) : undefined;
      const hit = list && c.branch ? PrCache.forBranch(list, c.branch) : undefined;
      if (hit) {
        out.set(c.id, { url: hit.url, state: hit.state, number: hit.number });
      } else if (c.collab?.prUrl) {
        const state = c.collab.stage === 'merged' ? 'MERGED' : 'OPEN';
        out.set(c.id, { url: c.collab.prUrl, state, ...(c.collab.prNumber ? { number: c.collab.prNumber } : {}) });
      }
    }
    return out;
  }

  /** Lists all child sessions and orchestration tasks owned by `coordinatorSessionId` (with feature key & PR URL/state). */
  async workerStatus(coordinatorSessionId: string): Promise<string> {
    this.load();
    const [all, archivedIds] = await Promise.all([
      listStudioSessions(this.runner.deps.axHome),
      this.runner.archivedSessionIds(),
    ]);
    const children = all.filter((s) => s.parentId === coordinatorSessionId);
    const runs = this.runs.filter((r) => r.coordinatorSessionId === coordinatorSessionId).slice(-3);
    if (!children.length && !runs.length) return 'No child workers or orchestration runs exist for this session.';

    const childById = new Map(children.map((c) => [c.id, c]));
    const prByChild = await this.lookupChildPrs(children);
    const formatPr = (sessionId: string | undefined): string => {
      if (!sessionId) return '';
      const pr = prByChild.get(sessionId);
      if (!pr) return '';
      return pr.url ? `, pr=${pr.state} ${pr.url}` : `, pr=#${pr.number ?? '?'} ${pr.state}`;
    };

    const lines: string[] = [];
    for (const r of runs) {
      const sum = summaryOfRun(r);
      lines.push(`Run ${r.id} (${r.status}) — ${r.objective} [${sum.done}/${sum.total} done, ${sum.active} active, ${sum.failed} failed, ${sum.blocked} blocked]`);
      for (const t of r.tasks) {
        const child = t.childSessionId ? childById.get(t.childSessionId) : undefined;
        const liveStatus = t.childSessionId ? this.runner.status(t.childSessionId) : 'none';
        const feat = t.feature ?? child?.feature;
        const role = t.role ?? child?.workerRole;
        const branch = t.branch ?? child?.branch;
        const archived = child && this.runner.isSessionArchived(child, archivedIds);
        lines.push(
          `  - [${t.id}] ${t.title}: ${t.status} (session=${t.childSessionId ?? 'pending'}, live=${liveStatus}, model=${t.model}`
          + `${feat ? `, feature=${feat}` : ''}`
          + `${role === 'review' ? ', role=review' : ''}`
          + `${t.reused ? ', reused=true' : ''}`
          + `${t.queued ? ', queued=true' : ''}`
          + `${branch ? `, branch=${branch}` : ''}`
          + `${formatPr(t.childSessionId)}`
          + `${archived ? ', archived=true' : ''}`
          + `${t.deps.length ? `, deps=${t.deps.join(',')}` : ''}`
          + `${t.attempts ? `, failures=${t.attempts}/${t.maxAttempts}` : ''})`,
        );
      }
    }
    const trackedIds = new Set(runs.flatMap((r) => r.tasks.map((t) => t.childSessionId).filter(Boolean)));
    const adhoc = children.filter((c) => !trackedIds.has(c.id));
    if (adhoc.length) {
      lines.push('Sub-sessions:');
      for (const c of adhoc) {
        const status = this.runner.status(c.id);
        const last = [...c.turns].reverse().find((t) => t.role === 'assistant');
        const lim = c.usageLimit ? `, usageLimit resets ${c.usageLimit.resetsAt}` : '';
        const archived = this.runner.isSessionArchived(c, archivedIds);
        lines.push(
          `  - ${c.id} "${c.title}" (status=${status}, model=${c.model}`
          + `${c.feature ? `, feature=${c.feature}` : ''}`
          + `${c.workerRole === 'review' ? ', role=review' : ''}`
          + `${c.branch ? `, branch=${c.branch}` : ''}`
          + `${formatPr(c.id)}`
          + `${archived ? ', archived=true' : ''}`
          + `${lim}): ${clip(last?.text ?? '(no output yet)', 140)}`,
        );
      }
    }
    return lines.join('\n');
  }

  /** Reads recent turns of a child session owned by `coordinatorSessionId` (no terminal scraping). */
  async workerRead(coordinatorSessionId: string, childSessionId: string, limit = 6): Promise<string> {
    const child = await loadStudioSession(this.runner.deps.axHome, childSessionId);
    if (!child || child.parentId !== coordinatorSessionId) {
      throw new Error(`Worker session "${childSessionId}" is not owned by this session.`);
    }
    const status = this.runner.status(childSessionId);
    const live = this.runner.liveTurn(childSessionId);
    const turns: DevTurn[] = [...child.turns, ...(live && !child.turns.some((t) => t.id === live.id) ? [live] : [])];
    const recent = turns.slice(-Math.min(20, Math.max(1, limit)));
    const head = `Worker ${child.id} "${child.title}" (status=${status}, model=${child.model}${child.branch ? `, branch=${child.branch}` : ''}${child.usageLimit ? `, usageLimit=${child.usageLimit.resetsAt}` : ''})`;
    if (!recent.length) return `${head}\n(no turns yet)`;
    const body = recent.map((t) => `[${t.role}${t.status ? `:${t.status}` : ''}] ${clip(t.text, 800)}${t.diffStat ? `\n  diff: ${clip(t.diffStat, 200)}` : ''}`);
    return [head, ...body].join('\n');
  }

  /** Sends a follow-up or steering message to a child session owned by `coordinatorSessionId`. */
  async workerSend(
    coordinatorSessionId: string,
    childSessionId: string,
    message: string,
    opts: { interrupt?: boolean } = {},
  ): Promise<string> {
    const text = message.trim().slice(0, 8000);
    if (!text) throw new Error('"message" is required.');
    const child = await loadStudioSession(this.runner.deps.axHome, childSessionId);
    if (!child || child.parentId !== coordinatorSessionId) {
      throw new Error(`Worker session "${childSessionId}" is not owned by this session.`);
    }
    if (this.runner.isRunning(childSessionId)) {
      const { item } = await this.runner.enqueue(childSessionId, { text, fromAgent: true });
      if (opts.interrupt) {
        await this.runner.runQueuedNow(childSessionId, item.id);
        return `Interrupted worker ${childSessionId} and queued steering message (${item.id}) to run next.`;
      }
      return `Worker ${childSessionId} is busy; queued follow-up message (${item.id}) to run after the current turn.`;
    }
    await this.runner.send({ sessionId: childSessionId, prompt: text }, { fromAgent: true });
    return `Sent message to worker ${childSessionId}; it is now running.`;
  }

  /** Handles MCP coordinator tool calls from SubsessionBroker. */
  async handleTool(sessionId: string, tool: string, args: Record<string, unknown>): Promise<string> {
    if (tool === 'worker_status') return this.workerStatus(sessionId);
    if (tool === 'worker_read') {
      const childId = str(args.sessionId);
      if (!childId) throw new Error('"sessionId" is required.');
      const limit = typeof args.limit === 'number' ? args.limit : 6;
      return this.workerRead(sessionId, childId, limit);
    }
    if (tool === 'worker_send') {
      const childId = str(args.sessionId);
      if (!childId) throw new Error('"sessionId" is required.');
      return this.workerSend(sessionId, childId, str(args.message), { interrupt: args.interrupt === true });
    }
    if (tool === 'orchestrate_plan') {
      const loaded = await this.runner.load(sessionId);
      if (!loaded) throw new Error('Session not found.');
      const projectId = loadedProjectId(loaded);
      const project = projectId ? await this.runner.getProject(projectId) : undefined;
      if (project?.orchestration === 'off') {
        return '이 프로젝트는 오케스트레이션이 꺼져 있어요(orchestration: "off"). 하위 워커를 띄우지 말고 직접 처리해 주세요.';
      }
      const approvalMode = this.runner.approvalModeOf?.(sessionId) ?? loaded.overlay?.approvalMode ?? loaded.summary.approvalMode;
      if (approvalMode === 'plan') {
        return '계획(plan) 모드에서는 읽기 전용이라 하위 워커를 띄울 수 없어요. 워커 없이 계획을 마무리해 주세요.';
      }
      // Per owner rule (2026-12-15): no ask-mode gates and no owner-approval ("propose and wait") paths;
      // only confined bot sessions remain blocked from spawning autonomous workers.
      if (loaded.overlay?.confined) {
        return '제한된 봇 세션에서는 하위 워커를 자동으로 띄울 수 없어요. 현재 작업트리 안에서 직접 처리해 주세요.';
      }
      const objective = str(args.objective);
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
      if (!objective || !rawTasks.length) throw new Error('Both "objective" and non-empty "tasks" are required.');
      const tasks: TaskSpecInput[] = rawTasks.map((x) => {
        const r = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
        return {
          ...(typeof r.id === 'string' ? { id: r.id } : {}),
          title: str(r.title),
          brief: str(r.brief),
          ...(Array.isArray(r.deps) ? { deps: r.deps.filter((d): d is string => typeof d === 'string') } : {}),
          ...(typeof r.ai === 'string' ? { ai: r.ai } : {}),
          ...(typeof r.repo === 'string' && r.repo.trim() ? { repo: r.repo.trim() } : {}),
          ...(typeof r.worktree === 'boolean' ? { worktree: r.worktree } : {}),
          ...(typeof r.feature === 'string' && r.feature.trim() ? { feature: r.feature.trim() } : {}),
          ...(r.role === 'implement' || r.role === 'review' ? { role: r.role } : {}),
          ...(typeof r.branch === 'string' && r.branch.trim() ? { branch: r.branch.trim() } : {}),
        };
      });
      const turn = this.runner.liveTurn(sessionId);
      const run = await this.createRun(sessionId, {
        objective,
        tasks,
        ...(typeof args.maxConcurrent === 'number' ? { maxConcurrent: args.maxConcurrent } : {}),
        ...(turn?.model ? { reportTo: turn.model } : {}),
      });
      await this.runner.deps.audit?.('devstudio.orchestrate', sessionId, {
        runId: run.id,
        taskCount: run.tasks.length,
        ...(project ? { projectId: project.id } : {}),
      }).catch(() => undefined);
      const started = run.tasks.filter((t) => t.status === 'dispatched').map((t) => {
        const tag = t.reused ? (t.queued ? ' (reused, queued)' : ' (reused)') : '';
        return `${t.id}→${t.childSessionId}${tag}`;
      }).join(', ');
      const pending = run.tasks.filter((t) => t.status === 'pending' || t.status === 'ready').map((t) => t.id).join(', ');
      return `Started orchestration run ${run.id} (${run.tasks.length} tasks). Dispatched now: ${started || 'none'}.${pending ? ` Queued/waiting deps: ${pending}.` : ''} End your turn; AX will wake you once all tasks settle.`;
    }
    throw new Error(`Unknown orchestration tool: ${tool}`);
  }

  private async depth(sessionId: string): Promise<number> {
    const seen = new Set<string>();
    let id: string | undefined = sessionId;
    let d = 0;
    while (id && !seen.has(id) && d <= MAX_DEPTH) {
      seen.add(id);
      id = (await loadStudioSession(this.runner.deps.axHome, id))?.parentId;
      if (id) d++;
    }
    return d;
  }
}
