/**
 * Zero-Postgres, Dev-Only multi-phase workflow tracker (`DevWorkTracker`).
 *
 * Inspired by `bot-work.ts`, stripped of ALL company/org/team coupling and persisted in
 * `LatteStore` (`dev_works` SQLite table).
 *
 * Lifecycle phases:
 *   planning → discussing (optional) → shipping → waiting_owner → done | failed | stopped | needs_owner
 */

import crypto from 'node:crypto';
import type { DevProjectInfo, DevSessionSummary, DevStudioBridge, DevSummaryEvent } from './bridge.js';
import type { LatteStore } from './store.js';
import {
  ACTIVE_WORK_PHASES,
  TERMINAL_WORK_PHASES,
  type DevWork,
  type DevWorkPhase,
  type DevWorkTerminalPhase,
} from './types.js';

export interface DevWorkTransitionEvent {
  work: DevWork;
  previousPhase: DevWorkPhase | null;
  phase: DevWorkPhase;
  detail: string;
  prUrl?: string;
}

export interface StartDevWorkInput {
  project: string;
  task: string;
  title?: string;
  /** Workflow mode: `'session'` (single-agent session), `'build'` (implement + verify), or `'ship'` (plan → discuss? → implement → cross-review → PR). */
  mode?: 'session' | 'build' | 'ship';
  /** Participating models in role order (`[lead, reviewer, ...]`). */
  members?: string[];
  /** Whether to run a cross-model plan discussion before shipping. */
  discuss?: boolean;
  /** Optional origin reference (e.g. message seq). */
  ref?: string;
}

export interface DevWorkTrackerOptions {
  store: LatteStore;
  bridge: DevStudioBridge;
  now?: () => Date;
  maxActive?: number;
  onTransition?: (ev: DevWorkTransitionEvent) => void | Promise<void>;
}

const DEFAULT_MEMBERS = ['claude', 'codex'];

function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function buildInitialPrompt(opts: {
  project: DevProjectInfo;
  task: string;
  mode: 'session' | 'build' | 'ship';
  members: string[];
  memoryContext: string;
}): string {
  const lines = [
    `[DevStudio · ${opts.mode.toUpperCase()}] Project: ${opts.project.name} (${opts.project.id})`,
    `Repo: ${opts.project.repoPath}`,
  ];
  if (opts.project.defaultBranch) lines.push(`Base branch: ${opts.project.defaultBranch}`);
  if (opts.project.testCommand) lines.push(`Test command: ${opts.project.testCommand}`);
  if (opts.project.rules?.length) {
    lines.push(`Project rules:\n${opts.project.rules.map((r) => `- ${r}`).join('\n')}`);
  }
  if (opts.memoryContext) {
    lines.push(`Developer preferences:\n${opts.memoryContext}`);
  }
  if (opts.mode === 'ship') {
    lines.push(
      `Workflow: Read the relevant code and draft a concrete implementation plan first (no edits yet). ` +
        `Participating models: ${opts.members.join(' + ')}.`,
    );
  }
  lines.push(`\nTask:\n${opts.task.trim()}`);
  return lines.join('\n');
}

export class DevWorkTracker {
  private readonly store: LatteStore;
  private readonly bridge: DevStudioBridge;
  private readonly nowFn: () => Date;
  private readonly maxActive: number;
  private readonly onTransition?: (ev: DevWorkTransitionEvent) => void | Promise<void>;

  constructor(opts: DevWorkTrackerOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.nowFn = opts.now ?? (() => new Date());
    this.maxActive = opts.maxActive ?? 6;
    this.onTransition = opts.onTransition;
  }

  /** Resolves a project by id, name, or alias (case-insensitive). */
  async resolveProject(query: string): Promise<DevProjectInfo | null> {
    const projects = await this.bridge.listProjects();
    const norm = query.trim().toLowerCase();
    if (!norm) return projects.length === 1 ? projects[0]! : null;
    return (
      projects.find((p) => p.id.toLowerCase() === norm) ??
      projects.find((p) => p.name.toLowerCase() === norm) ??
      projects.find((p) => p.repoPath.toLowerCase().endsWith(`/${norm}`)) ??
      projects.find((p) => p.id.toLowerCase().includes(norm) || p.name.toLowerCase().includes(norm)) ??
      null
    );
  }

  async startWork(input: StartDevWorkInput): Promise<DevWork> {
    const active = this.store.listDevWorks({ phases: [...ACTIVE_WORK_PHASES] });
    if (active.length >= this.maxActive) {
      throw new Error(`Active dev work limit reached (${this.maxActive}). Stop or finish an existing work first.`);
    }

    const project = await this.resolveProject(input.project);
    if (!project) {
      throw new Error(`Project "${input.project}" is not registered in DevStudio.`);
    }

    const mode = input.mode ?? 'ship';
    const roleModels = project.roleModels ?? {};
    const defaultMembers =
      roleModels.lead && roleModels.review
        ? [roleModels.lead, roleModels.review]
        : roleModels.lead
          ? [roleModels.lead]
          : DEFAULT_MEMBERS;
    const members = input.members?.length ? input.members : defaultMembers;
    const discuss = input.discuss ?? (mode === 'ship' && members.length >= 2);
    const memoryContext = this.store.formatMemoryContext(project.id);
    const prompt = buildInitialPrompt({ project, task: input.task, mode, members, memoryContext });

    const created = await this.bridge.runAction('create', {
      project: project.id,
      repoPath: project.repoPath,
      host: project.host,
      model: members[0],
      members,
      mode,
      title: input.title ?? clip(input.task, 80),
      prompt,
    });

    const sessionId = String(created.sessionId ?? created.id ?? '').trim();
    if (!sessionId) {
      throw new Error('DevStudio bridge did not return a sessionId for action "create".');
    }

    const nowIso = this.nowFn().toISOString();
    const initialPhase: DevWorkPhase = mode === 'ship' ? 'planning' : 'shipping';
    const work: DevWork = {
      id: `work_${crypto.randomBytes(6).toString('hex')}`,
      sessionId,
      project: project.id,
      title: input.title?.trim() || clip(input.task, 80),
      task: input.task.trim(),
      members,
      discuss,
      phase: initialPhase,
      detail: mode === 'ship' ? 'Planning implementation' : 'Implementing changes',
      ref: input.ref,
      steers: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.store.saveDevWork(work);
    await this.emitTransition(work, null);
    return work;
  }

  async steerWork(idOrSessionId: string, instruction: string): Promise<DevWork | null> {
    const work = this.findWork(idOrSessionId);
    const sessionId = work?.sessionId ?? idOrSessionId;
    await this.bridge.runAction('steer', { sessionId, text: instruction.trim() });

    if (!work) return null;
    const updated: DevWork = {
      ...work,
      steers: [...work.steers, instruction.trim()],
      updatedAt: this.nowFn().toISOString(),
    };
    this.store.saveDevWork(updated);
    return updated;
  }

  async stopWork(idOrSessionId: string, reason = 'Stopped by developer'): Promise<DevWork | null> {
    const work = this.findWork(idOrSessionId);
    const sessionId = work?.sessionId ?? idOrSessionId;
    await this.bridge.runAction('stop', { sessionId, reason });

    if (!work || TERMINAL_WORK_PHASES.has(work.phase)) return work;
    const prev = work.phase;
    const updated: DevWork = {
      ...work,
      phase: 'stopped',
      detail: reason,
      updatedAt: this.nowFn().toISOString(),
    };
    this.store.saveDevWork(updated);
    await this.emitTransition(updated, prev);
    return updated;
  }

  findWork(idOrSessionId: string): DevWork | null {
    return this.store.getDevWork(idOrSessionId) ?? this.store.getDevWorkBySession(idOrSessionId);
  }

  listWorks(opts?: { phases?: DevWorkPhase[]; project?: string; limit?: number }): DevWork[] {
    return this.store.listDevWorks(opts);
  }

  /**
   * Advances tracked works in response to a live `DevSummaryEvent` from `DevStudioBridge`.
   */
  async handleSummaryEvent(event: DevSummaryEvent): Promise<DevWork | null> {
    const sessionId = event.sessionId ?? event.summary?.id;
    if (!sessionId) return null;
    const work = this.store.getDevWorkBySession(sessionId);
    if (!work || TERMINAL_WORK_PHASES.has(work.phase)) return null;

    if (event.summary) {
      return this.advanceFromSession(work, event.summary);
    }

    if (event.type === 'pr_ready' && event.pr) {
      return this.transition(work, 'waiting_owner', `PR #${event.pr.number} ready for review/merge`, event.pr.url);
    }

    if (event.type === 'session_failed') {
      return this.transition(work, 'failed', event.message ?? 'Session failed');
    }

    if (event.type === 'session_completed') {
      return this.transition(work, 'done', event.message ?? 'Session completed');
    }

    return null;
  }

  /**
   * Periodic reconciliation tick over active works (safe across daemon restarts).
   */
  async tick(): Promise<DevWorkTransitionEvent[]> {
    const active = this.store.listDevWorks({
      phases: ['planning', 'discussing', 'shipping', 'waiting_owner', 'needs_owner'],
    });
    if (!active.length) return [];

    const sessions = await this.bridge.listSessions({ status: 'all' });
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const transitions: DevWorkTransitionEvent[] = [];

    for (const work of active) {
      const summary = byId.get(work.sessionId);
      if (!summary) continue;
      const prev = work.phase;
      const updated = await this.advanceFromSession(work, summary);
      if (updated && updated.phase !== prev) {
        transitions.push({
          work: updated,
          previousPhase: prev,
          phase: updated.phase,
          detail: updated.detail,
          prUrl: updated.prUrl,
        });
      }
    }
    return transitions;
  }

  private async advanceFromSession(work: DevWork, summary: DevSessionSummary): Promise<DevWork | null> {
    if (TERMINAL_WORK_PHASES.has(work.phase)) return null;

    if (summary.status === 'failed') {
      return this.transition(work, 'failed', summary.summary ?? 'Session failed', summary.prUrl);
    }

    if (summary.status === 'stopped') {
      return this.transition(work, 'stopped', summary.summary ?? 'Session stopped', summary.prUrl);
    }

    if (summary.status === 'blocked' || summary.status === 'waiting_permission') {
      if (work.phase !== 'needs_owner') {
        return this.transition(
          work,
          'needs_owner',
          summary.summary ?? 'Waiting for developer input or permission',
          summary.prUrl,
        );
      }
      return null;
    }

    // PR opened → waiting_owner
    if (summary.prUrl && work.phase !== 'waiting_owner') {
      return this.transition(
        work,
        'waiting_owner',
        summary.summary ?? 'PR opened — waiting for merge approval',
        summary.prUrl,
      );
    }

    // Check if PR merged/closed while waiting_owner
    if (work.phase === 'waiting_owner' && work.prUrl) {
      const prs = await this.bridge.getPrs({ sessionId: work.sessionId, state: 'ALL' }).catch(() => []);
      const match = prs.find((p) => p.url === work.prUrl);
      if (match?.state === 'MERGED') {
        return this.transition(work, 'done', `PR #${match.number} merged`, match.url);
      }
      if (match?.state === 'CLOSED') {
        return this.transition(work, 'stopped', `PR #${match.number} closed without merging`, match.url);
      }
    }

    // Phase progression when session completes a stage (idle or done)
    if (summary.status === 'idle' || summary.status === 'done') {
      if (work.phase === 'planning') {
        if (work.discuss && work.members.length >= 2) {
          await this.bridge.runAction('collab', {
            sessionId: work.sessionId,
            mode: 'discuss',
            members: work.members,
            steers: work.steers,
          });
          return this.transition(work, 'discussing', `Cross-model plan review (${work.members.join(' · ')})`);
        }
        await this.bridge.runAction('collab', {
          sessionId: work.sessionId,
          mode: 'ship',
          members: work.members,
          steers: work.steers,
        });
        return this.transition(work, 'shipping', `Implementing & verifying (${work.members.join(' · ')})`);
      }

      if (work.phase === 'discussing') {
        await this.bridge.runAction('collab', {
          sessionId: work.sessionId,
          mode: 'ship',
          members: work.members,
          steers: work.steers,
        });
        return this.transition(work, 'shipping', `Shipping implementation (${work.members.join(' · ')})`);
      }

      if (work.phase === 'shipping' && summary.status === 'done') {
        return this.transition(
          work,
          'done',
          summary.summary ?? 'Implementation completed',
          summary.prUrl,
        );
      }
    }

    return null;
  }

  private async transition(
    work: DevWork,
    nextPhase: DevWorkPhase,
    detail: string,
    prUrl?: string,
  ): Promise<DevWork> {
    const prev = work.phase;
    const updated: DevWork = {
      ...work,
      phase: nextPhase,
      detail: clip(detail, 300),
      prUrl: prUrl ?? work.prUrl,
      updatedAt: this.nowFn().toISOString(),
    };
    this.store.saveDevWork(updated);
    if (prev !== nextPhase) {
      await this.emitTransition(updated, prev);
    }
    return updated;
  }

  private async emitTransition(work: DevWork, previousPhase: DevWorkPhase | null): Promise<void> {
    if (!this.onTransition) return;
    await this.onTransition({
      work,
      previousPhase,
      phase: work.phase,
      detail: work.detail,
      prUrl: work.prUrl,
    });
  }
}

export function isTerminalPhase(phase: DevWorkPhase): phase is DevWorkTerminalPhase {
  return TERMINAL_WORK_PHASES.has(phase);
}
