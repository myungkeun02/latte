/**
 * Zero-Postgres multi-phase workflow tracker (`DevWorkTracker`) persisted in `LatteStore`.
 * Phases: planning -> discussing (optional) -> shipping -> waiting_owner -> done | failed | stopped | needs_owner
 */

import crypto from 'node:crypto';
import { modelFamily, type DevProjectRoles } from '@ax-devstudio/core';
import type { DevProjectInfo, DevSessionSummary, DevStudioBridge, DevSummaryEvent } from './bridge.js';
import type { LatteStore } from './store.js';
import { ACTIVE_WORK_PHASES, TERMINAL_WORK_PHASES, type DevWork, type DevWorkPhase, type DevWorkTerminalPhase } from './types.js';

// Keep legacy bridges that only supply roleModels compatible.
declare module './bridge.js' {
  interface DevProjectInfo {
    roles?: DevProjectRoles;
    worktree?: boolean;
  }
}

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
  mode?: 'session' | 'build' | 'ship';
  members?: string[];
  discuss?: boolean;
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
function projectMembers(project: DevProjectInfo): string[] {
  const { roles, roleModels } = project;
  if (!roles) {
    const lead = roleModels?.lead ?? roleModels?.coordinator;
    return lead ? [lead, ...(roleModels?.review ? [roleModels.review] : [])] : DEFAULT_MEMBERS;
  }
  const family = modelFamily(roles.coordinator);
  const reviewers = roles.review.filter(model => modelFamily(model) !== family);
  return [roles.coordinator, ...new Set(reviewers)].slice(0, 4);
}

const clip = (s: string, max: number) => {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function buildInitialPrompt(opts: { project: DevProjectInfo; task: string; mode: 'session' | 'build' | 'ship'; members: string[]; memoryContext: string }): string {
  return [
    `[DevStudio · ${opts.mode.toUpperCase()}] Project: ${opts.project.name} (${opts.project.id})`,
    `Repo: ${opts.project.repoPath}`,
    opts.project.defaultBranch ? `Base branch: ${opts.project.defaultBranch}` : '',
    opts.project.testCommand ? `Test command: ${opts.project.testCommand}` : '',
    opts.project.rules?.length ? `Project rules:\n${opts.project.rules.map((r) => `- ${r}`).join('\n')}` : '',
    opts.memoryContext ? `Developer preferences:\n${opts.memoryContext}` : '',
    opts.mode === 'ship'
      ? `Workflow: Read the relevant code and draft a concrete implementation plan first (no edits yet). Participating models: ${opts.members.join(' + ')}.`
      : '',
    `\nTask:\n${opts.task.trim()}`,
  ].filter(Boolean).join('\n');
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
    if (this.store.listDevWorks({ phases: [...ACTIVE_WORK_PHASES] }).length >= this.maxActive) {
      throw new Error(`Active dev work limit reached (${this.maxActive}). Stop or finish an existing work first.`);
    }
    const project = await this.resolveProject(input.project);
    if (!project) throw new Error(`Project "${input.project}" is not registered in DevStudio.`);

    const mode = input.mode ?? 'ship';
    const members = input.members?.length ? input.members : projectMembers(project);
    if (mode === 'ship' && (members.length < 2 || members.slice(1).some(m => modelFamily(m) === modelFamily(members[0]!)))) {
      throw new Error('Ship requires a coordinator and at least one reviewer from a different model family.');
    }
    const prompt = buildInitialPrompt({ project, task: input.task, mode, members, memoryContext: this.store.formatMemoryContext(project.id) });

    const created = await this.bridge.runAction('create', {
      projectId: project.id, repoPath: project.repoPath, host: project.host,
      models: members, worktree: project.worktree, title: input.title ?? clip(input.task, 80), prompt,
    });
    const sessionId = String(created.sessionId ?? created.id ?? '').trim();
    if (!sessionId) throw new Error('DevStudio bridge did not return a sessionId for action "create".');

    const nowIso = this.nowFn().toISOString();
    const work: DevWork = {
      id: `work_${crypto.randomBytes(6).toString('hex')}`,
      sessionId,
      project: project.id,
      title: input.title?.trim() || clip(input.task, 80),
      task: input.task.trim(),
      members,
      discuss: input.discuss ?? (mode === 'ship' && members.length >= 2),
      phase: mode === 'ship' ? 'planning' : 'shipping',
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
    const text = instruction.trim();
    await this.bridge.runAction('steer', { sessionId: work?.sessionId ?? idOrSessionId, text });
    return work ? this.store.saveDevWork({ ...work, steers: [...work.steers, text], updatedAt: this.nowFn().toISOString() }) : null;
  }

  async stopWork(idOrSessionId: string, reason = 'Stopped by developer'): Promise<DevWork | null> {
    const work = this.findWork(idOrSessionId);
    await this.bridge.runAction('stop', { sessionId: work?.sessionId ?? idOrSessionId, reason });
    return !work || TERMINAL_WORK_PHASES.has(work.phase) ? work : this.transition(work, 'stopped', reason);
  }

  findWork(idOrSessionId: string): DevWork | null {
    return this.store.getDevWork(idOrSessionId) ?? this.store.getDevWorkBySession(idOrSessionId);
  }

  listWorks(opts?: { phases?: DevWorkPhase[]; project?: string; limit?: number }): DevWork[] {
    return this.store.listDevWorks(opts);
  }

  async handleSummaryEvent(event: DevSummaryEvent): Promise<DevWork | null> {
    const sessionId = event.sessionId ?? event.summary?.id;
    const work = sessionId ? this.store.getDevWorkBySession(sessionId) : null;
    if (!work || TERMINAL_WORK_PHASES.has(work.phase)) return null;
    if (event.summary) return this.advanceFromSession(work, event.summary);
    if (event.type === 'pr_ready' && event.pr) return this.transition(work, 'waiting_owner', `PR #${event.pr.number} ready for review/merge`, event.pr.url);
    if (event.type === 'session_failed') return this.transition(work, 'failed', event.message ?? 'Session failed');
    if (event.type === 'session_completed') return this.transition(work, 'done', event.message ?? 'Session completed');
    return null;
  }

  async tick(): Promise<DevWorkTransitionEvent[]> {
    const active = this.store.listDevWorks({ phases: ['planning', 'discussing', 'shipping', 'waiting_owner', 'needs_owner'] });
    if (!active.length) return [];
    const byId = new Map((await this.bridge.listSessions({ status: 'all' })).map((s) => [s.id, s]));
    const transitions: DevWorkTransitionEvent[] = [];
    for (const work of active) {
      const summary = byId.get(work.sessionId);
      if (!summary) continue;
      const prev = work.phase;
      const updated = await this.advanceFromSession(work, summary);
      if (updated && updated.phase !== prev) {
        transitions.push({ work: updated, previousPhase: prev, phase: updated.phase, detail: updated.detail, prUrl: updated.prUrl });
      }
    }
    return transitions;
  }

  private async runCollab(work: DevWork, mode: 'discuss' | 'ship'): Promise<void> {
    await this.bridge.runAction('collab', { sessionId: work.sessionId, mode, members: work.members, task: work.task, steers: work.steers });
  }

  private async advanceFromSession(work: DevWork, summary: DevSessionSummary): Promise<DevWork | null> {
    if (TERMINAL_WORK_PHASES.has(work.phase)) return null;
    if (summary.status === 'failed') return this.transition(work, 'failed', summary.summary ?? 'Session failed', summary.prUrl);
    if (summary.status === 'stopped') return this.transition(work, 'stopped', summary.summary ?? 'Session stopped', summary.prUrl);
    if (summary.status === 'blocked' || summary.status === 'waiting_permission') {
      return work.phase !== 'needs_owner' ? this.transition(work, 'needs_owner', summary.summary ?? 'Waiting for developer input or permission', summary.prUrl) : null;
    }
    if (summary.prUrl && work.phase !== 'waiting_owner') {
      return this.transition(work, 'waiting_owner', summary.summary ?? 'PR opened — waiting for merge approval', summary.prUrl);
    }
    if (work.phase === 'waiting_owner' && work.prUrl) {
      const match = (await this.bridge.getPrs({ sessionId: work.sessionId, state: 'ALL' }).catch(() => [])).find((p) => p.url === work.prUrl);
      if (match?.state === 'MERGED') return this.transition(work, 'done', `PR #${match.number} merged`, match.url);
      if (match?.state === 'CLOSED') return this.transition(work, 'stopped', `PR #${match.number} closed without merging`, match.url);
    }
    if (summary.status === 'idle' || summary.status === 'done') {
      const joined = work.members.join(' · ');
      if (work.phase === 'planning') {
        const discuss = work.discuss && work.members.length >= 2;
        await this.runCollab(work, discuss ? 'discuss' : 'ship');
        return this.transition(work, discuss ? 'discussing' : 'shipping', discuss ? `Cross-model plan review (${joined})` : `Implementing & verifying (${joined})`);
      }
      if (work.phase === 'discussing') {
        await this.runCollab(work, 'ship');
        return this.transition(work, 'shipping', `Shipping implementation (${joined})`);
      }
      if (work.phase === 'shipping' && summary.status === 'done') {
        return this.transition(work, 'done', summary.summary ?? 'Implementation completed', summary.prUrl);
      }
    }
    return null;
  }

  private async transition(work: DevWork, nextPhase: DevWorkPhase, detail: string, prUrl?: string): Promise<DevWork> {
    const prev = work.phase;
    const updated: DevWork = { ...work, phase: nextPhase, detail: clip(detail, 300), prUrl: prUrl ?? work.prUrl, updatedAt: this.nowFn().toISOString() };
    this.store.saveDevWork(updated);
    if (prev !== nextPhase) await this.emitTransition(updated, prev);
    return updated;
  }

  private async emitTransition(work: DevWork, previousPhase: DevWorkPhase | null): Promise<void> {
    await this.onTransition?.({ work, previousPhase, phase: work.phase, detail: work.detail, prUrl: work.prUrl });
  }
}

export function isTerminalPhase(phase: DevWorkPhase): phase is DevWorkTerminalPhase {
  return TERMINAL_WORK_PHASES.has(phase);
}
