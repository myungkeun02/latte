import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DevHub, LocalDevService, type StoredStudioSession } from '@ax-devstudio/core';
import { ChiefEngine, DevWorkTracker, executeDevTool, LatteStore } from '@ax-devstudio/latte';
import { createHubLatteBridge } from '../src/latte-bridge.js';
import { LocalTelemetryStore } from '../src/storage.js';

const sessionId = 'studio:example';
const prUrl = 'https://github.com/example/demo/pull/7';
const members = ['claude:sonnet', 'codex:default', 'agy:gemini-4-neon-high'];
const headSha = 'a'.repeat(40);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(approval = false) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-contract-'));
  const dir = path.join(home, 'dev-studio', 'sessions');
  await fs.mkdir(dir, { recursive: true });
  const at = new Date().toISOString();
  const session: StoredStudioSession = {
    id: sessionId, source: 'studio', title: 'Demo', repoPath: home, model: members[0]!,
    createdAt: at, updatedAt: at, turns: [],
  };
  if (approval) {
    session.collab = {
      kind: 'ship', stage: 'approval', status: 'needs_owner', members, steps: [], round: 1, rounds: 1,
      maxFixes: 1, runId: 'run', prompt: 'Ship', startedAt: at, updatedAt: at, prUrl, prNumber: 7,
      approval: {
        token: randomBytes(12).toString('hex'), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        summary: 'Ship', prNumber: 7, prUrl, headSha,
      },
    };
  }
  await fs.writeFile(path.join(dir, 'studio_example.json'), JSON.stringify(session));

  // Keep both dispatchers and Core's approval state machine real. No CLI or network calls.
  const exec = vi.fn(async () => ({ ok: true, stdout: '', stderr: '', code: 0 }));
  const local = new LocalDevService({
    axHome: home, userHome: home, extraRoots: [home], persistCache: false, codexEnabled: true, exec,
  });
  const hub = new DevHub({
    local, projectStore: local.projectStore,
    botWorks: () => [{ id: 'work', sessionId, phase: 'needs_owner', title: 'Check', by: 'bot', updatedAt: at }],
  });
  const telemetry = new LocalTelemetryStore(path.join(home, 'telemetry.db'));
  const bridge = createHubLatteBridge({ hub, telemetry, projectStore: local.projectStore });
  const store = new LatteStore({ dataDir: ':memory:' });
  const works = new DevWorkTracker({ bridge, store });
  cleanup.push(async () => {
    store.close();
    telemetry.close();
    await local.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const send = vi.spyOn(local.runner, 'send').mockResolvedValue();
  const start = vi.spyOn(local.runner.collab, 'start').mockResolvedValue();
  const tool = (name: string, args: Record<string, unknown>) => executeDevTool(name, args, {
    bridge, store, works, now: () => new Date(), emittedCards: [], emittedChoices: [],
  });
  const chief = new ChiefEngine({ bridge, store, works, llm: { complete: async () => { throw new Error('Unexpected model call'); } } });
  return { bridge, local, hub, works, home, send, start, exec, tool, store, chief };
}

describe('Latte → DevHub → LocalDevService', () => {
  it('steer sends a prompt to the routed session', async () => {
    const { works, send } = await setup();
    await works.steerWork(sessionId, 'Check the tests');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId, prompt: 'Check the tests' }));
  });

  it.each(['ship', 'discuss'])('collab starts a validated %s spec with the task and steers', async (mode) => {
    const { bridge, start } = await setup();
    await bridge.runAction('collab', { sessionId, mode, members, task: 'Fix sorting', steers: ['Keep stable'] });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      sessionId, prompt: expect.stringMatching(/Fix sorting[\s\S]*Keep stable/),
      spec: expect.objectContaining({ kind: mode, members }),
    }));
  });

  it('carries project models and steering through tracked discussion and shipping', async () => {
    const { local, home, works, start, send } = await setup();
    const { project } = await local.projectStore.save({
      name: 'Sorting', host: local.hostId, repos: [home], worktree: false,
      roles: { coordinator: members[0]!, review: members.slice(1), ui: [], backend: [] },
    }, { defaultHost: local.hostId, knownModels: new Set(members) });
    const work = await works.startWork({ project: project.id, task: 'Fix sorting' });
    await works.steerWork(work.id, 'Keep stable');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: work.sessionId, prompt: 'Keep stable' }));

    for (const [kind, phase] of [['discuss', 'discussing'], ['ship', 'shipping']] as const) {
      expect(await works.tick()).toMatchObject([{ phase }]);
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: work.sessionId, prompt: expect.stringMatching(/Fix sorting[\s\S]*Keep stable/),
        spec: expect.objectContaining({ kind, members }),
      }));
    }
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('attention.resolve clears a notification without granting permission', async () => {
    const { bridge, tool } = await setup();
    const [item] = await bridge.getAttention();
    expect(item?.kind).toBe('blocker');
    expect(await tool('dev.attention.resolve', { attentionId: item!.id })).toMatchObject({
      ok: true, data: { id: item!.id, op: 'resolve' },
    });
    expect(await bridge.getAttention()).toEqual([]);
  });

  it('attention.snooze moves the notification into the snoozed queue', async () => {
    const { bridge, hub, tool } = await setup();
    const [item] = await bridge.getAttention();
    const result = await tool('dev.attention.snooze', { attentionId: item!.id, snoozeMinutes: 15 });
    expect(result).toMatchObject({ ok: true, data: { op: 'snooze', id: item!.id } });
    const { snoozed } = await hub.attention();
    expect(snoozed[0]?.id).toBe(item!.id);
    expect(Date.parse(snoozed[0]!.snoozedUntil!) - Date.now()).toBeCloseTo(900_000, -4);
  });

  it.each(['approve', 'deny'])('attention.resolve maps an explicit %s to a live permission', async (decision) => {
    const { local, bridge, tool, chief } = await setup();
    const at = new Date().toISOString();
    const perm = { id: 'read:1', tool: 'Read', kind: 'read', title: 'Read file', state: 'pending', at } as const;
    vi.spyOn(local.runner, 'status').mockReturnValue('running');
    vi.spyOn(local.runner, 'liveTurn').mockReturnValue({ id: 'turn', role: 'assistant', text: '', at, permissions: [perm] });
    const answer = vi.spyOn(local.runner, 'answerPermission').mockReturnValue(perm);
    const item = (await bridge.getAttention()).find(i => i.kind === 'permission')!;
    expect((await tool('dev.attention.resolve', { attentionId: item.id })).ok).toBe(false);
    expect(answer).not.toHaveBeenCalled();
    if (decision === 'approve') {
      const card = await tool('ask', { question: 'Read file?', cardKind: 'permission', attentionId: item.id, devSession: sessionId });
      const { cardId } = card.data as { cardId: string };
      expect(await chief.answerCard(cardId, { option: 'approve' })).toMatchObject({ state: 'approved' });
    } else {
      expect((await tool('dev.attention.resolve', { attentionId: item.id, decision })).ok).toBe(true);
    }
    expect(answer).toHaveBeenCalledWith(sessionId, perm.id, decision === 'approve' ? 'allow' : 'deny');
  });

  it.each(['merge', 'hold'])('pr.%s uses the session approval and only merges the reviewed SHA', async (decision) => {
    const { bridge, hub, exec } = await setup(true);
    expect(await bridge.runAction(`pr.${decision}`, { sessionId, prUrl })).toMatchObject({ ok: true, sessionId });
    if (decision === 'merge') {
      expect(exec).toHaveBeenCalledWith('gh', ['pr', 'merge', prUrl, '--merge', '--match-head-commit', headSha], expect.anything());
    } else expect(exec).not.toHaveBeenCalled();
    expect((await hub.detail(sessionId))?.collab?.status).toBe('done');
    await expect(bridge.runAction('pr.merge', { sessionId, prUrl })).rejects.toThrow();
    expect(exec).toHaveBeenCalledTimes(decision === 'merge' ? 1 : 0);
  });

  it('rejects mismatched or missing PR context and never treats a notification as approval', async () => {
    const { bridge, hub, exec } = await setup(true);
    expect(await bridge.getSessionDetail(sessionId)).toMatchObject({ status: 'waiting_owner', prUrl });
    const decide = vi.spyOn(hub, 'decideCollabApproval');
    const item = (await bridge.getAttention()).find(i => i.kind === 'pr_approval')!;
    await expect(bridge.runAction('attention.resolve', { attentionId: item.id, decision: 'approve' })).rejects.toMatchObject({ code: 'invalid_decision' });
    for (const body of [{ prUrl }, { sessionId }, { sessionId: 'studio:missing', prUrl }, { sessionId, prUrl: prUrl.replace('demo', 'other') }]) {
      await expect(bridge.runAction('pr.merge', body)).rejects.toMatchObject({ code: 'invalid_pr_approval' });
    }
    expect(decide).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('does not act on expired Latte cards even while Core still has an approval', async () => {
    const { chief, exec, store } = await setup(true);
    store.appendEvent({
      type: 'card', cardId: 'old', cardKind: 'pr_merge', devSession: sessionId, prUrl,
      summary: 'Merge?', effects: ['merge'], effectLabels: ['Merge'], expiresAt: new Date(0).toISOString(),
    });
    expect(await chief.answerCard('old', { option: 'merge' })).toBe('gone');
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps the Latte card open when Core rejects a posted approval', async () => {
    const { chief, exec, hub, tool, store } = await setup(true);
    hub.setCardPoster(async () => {});
    expect(await hub.sweepApprovals()).toBe(1);
    exec.mockResolvedValueOnce({ ok: false, code: 1, stdout: '', stderr: 'Head changed' });
    const card = await tool('ask', { question: 'Merge?', cardKind: 'pr_merge', devSession: sessionId, prUrl });
    const { cardId } = card.data as { cardId: string };
    await expect(chief.answerCard(cardId, { decision: 'merge' })).rejects.toMatchObject({ code: 'pr_decision_failed' });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(store.getCard(cardId)?.state).toBe('open');
  });

  it('preserves project roles and sends projectId, models and worktree to Core', async () => {
    const { bridge, local, home, works, hub } = await setup();
    const roles = { coordinator: members[0]!, review: [...members.slice(1), members[0]!], ui: [], backend: [] };
    const { project } = await local.projectStore.save({
      name: 'Demo', host: local.hostId, repos: [home], roles, worktree: true,
    }, { defaultHost: local.hostId, knownModels: new Set(members) });
    vi.spyOn(local.runner, 'addWorktree').mockResolvedValue({ worktreePath: home, branch: 'feature' });
    const work = await works.startWork({ project: project.id, task: 'Fix sorting' });
    expect(work.members).toEqual(members);
    expect(await bridge.listProjects()).toMatchObject([{ roles, worktree: true }]);
    expect(await hub.detail(work.sessionId)).toMatchObject({ projectId: project.id, participants: members, worktree: true });
    const override = members.slice(0, 2).reverse();
    const explicit = await works.startWork({ project: project.id, task: 'Verify sorting', members: override });
    expect(await hub.detail(explicit.sessionId)).toMatchObject({ participants: override, model: override[0] });
  });

  it('rejects unknown Latte actions even when Core supports them', async () => {
    const { bridge } = await setup();
    await expect(bridge.runAction('rename', { sessionId, title: 'Unexpected' })).rejects.toMatchObject({ code: 'unknown_action' });
  });
});
