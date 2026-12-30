import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEV_MODELS,
  DevProjectStore,
  DevRunner,
  LocalDevService,
  OPENCODE_DEV_MODELS,
  crossFamilyReviewerFor,
  defaultCoordinatorBlock,
  modelFamily,
  recommendOrchestrationRoles,
  type DevModelOption,
} from '../src/index.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Default Multi-Model Auto-Orchestration Harness', () => {
  it('recommends diverse multi-vendor roles across Claude + Codex + AGY + OpenCode catalogs', () => {
    const fullCatalog: DevModelOption[] = [
      ...DEV_MODELS.filter((m) => m.vendor !== 'codex'),
      { id: 'codex:gpt-6-astra', label: 'Codex · GPT-6 Astra', vendor: 'codex', model: 'gpt-6-astra', summary: 'OpenAI Codex flagship' },
      ...OPENCODE_DEV_MODELS,
    ];

    const roles = recommendOrchestrationRoles(fullCatalog);
    expect(roles.coordinator).toBe('claude:opus');
    expect(roles.ui).toEqual(['claude:opus']);
    expect(roles.backend).toEqual([
      'codex:gpt-6-astra',
      'opencode:opencode-go/deepseek-v4.1-flash',
      'agy:gemini-4-neon-high',
    ]);
    // Backend models are all distinct families and distinct from UI
    const uiFam = modelFamily(roles.ui[0]!);
    const backendFams = roles.backend.map(modelFamily);
    expect(new Set(backendFams).size).toBe(roles.backend.length);
    expect(backendFams).not.toContain(uiFam);

    // Review list covers ALL distinct model families present in the catalog, with cross-family reviewers first
    const reviewFams = roles.review.map(modelFamily);
    expect(new Set(reviewFams).size).toBe(roles.review.length);
    expect(reviewFams[0]).not.toBe(modelFamily(roles.coordinator));
    expect(reviewFams).toContain('anthropic');
    expect(reviewFams).toContain('openai');
    expect(reviewFams).toContain('google');
    expect(reviewFams).toContain('deepseek');
    expect(reviewFams).toContain('moonshot');
    expect(reviewFams).toContain('alibaba');
    expect(reviewFams).toContain('xai');
    // Generic opencode:default is skipped when concrete opencode models exist
    expect(roles.review).not.toContain('opencode:default');

    // Every implementer model has a cross-family reviewer available
    for (const impl of [roles.coordinator, ...roles.ui, ...roles.backend]) {
      const reviewer = crossFamilyReviewerFor(impl, roles.review);
      expect(reviewer).toBeDefined();
      expect(modelFamily(reviewer!)).not.toBe(modelFamily(impl));
    }
  });

  it('handles 2-vendor (Claude + Codex) and 1-vendor catalogs cleanly', () => {
    const twoVendor: DevModelOption[] = [
      { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '' },
      { id: 'claude:sonnet', label: 'Claude Sonnet 5.5', vendor: 'claude', model: 'claude-sonnet-5-5', summary: '' },
      { id: 'codex:gpt-6-astra', label: 'Codex · GPT-6 Astra', vendor: 'codex', model: 'gpt-6-astra', summary: '' },
    ];
    const twoRoles = recommendOrchestrationRoles(twoVendor);
    expect(twoRoles.coordinator).toBe('claude:opus');
    expect(twoRoles.ui).toEqual(['claude:opus']);
    expect(twoRoles.backend).toEqual(['codex:gpt-6-astra']);
    expect(twoRoles.review).toEqual(['codex:gpt-6-astra', 'claude:opus']);

    const oneVendorClaude: DevModelOption[] = [
      { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '' },
      { id: 'claude:sonnet', label: 'Claude Sonnet 5.5', vendor: 'claude', model: 'claude-sonnet-5-5', summary: '' },
    ];
    const oneRoles = recommendOrchestrationRoles(oneVendorClaude);
    expect(oneRoles.coordinator).toBe('claude:opus');
    expect(oneRoles.ui).toEqual(['claude:opus']);
    expect(oneRoles.backend).toEqual(['claude:sonnet']);
    expect(oneRoles.review).toEqual(['claude:opus']);

    // Single-vendor defaultCoordinatorBlock advises consult_agent / self-test instead of cross-family error
    const singleBlock = defaultCoordinatorBlock(oneRoles);
    expect(singleBlock).toContain('consult_agent');
    expect(singleBlock).not.toContain('구현자와 같은 회사 모델 금지');

    // Multi-vendor defaultCoordinatorBlock enforces cross-family review + autonomous QA rules
    const multiBlock = defaultCoordinatorBlock(twoRoles);
    expect(multiBlock).toContain('orchestrate_plan');
    expect(multiBlock).toContain('role: "review"');
    expect(multiBlock).toContain('worker_send');
    expect(multiBlock).toContain('browser_qa');
    expect(multiBlock).toContain('sim_screenshot');

    // 1-vendor Codex-only catalog
    const codexOnly = recommendOrchestrationRoles([
      { id: 'codex:default', label: 'Codex', vendor: 'codex', model: '', summary: '' },
    ]);
    expect(codexOnly).toEqual({
      coordinator: 'codex:default',
      ui: ['codex:default'],
      backend: ['codex:default'],
      review: ['codex:default'],
    });
  });

  it('injects defaultCoordinatorBlock on standalone root sessions by default, hash-dedupes resumed turns, and respects setAutoOrchestrate(false) & child sessions', async () => {
    const axHome = await makeTempDir('ax-harness-home-');
    const userHome = await makeTempDir('ax-harness-user-');
    const repoPath = path.join(userHome, 'dev', 'sample-repo');
    await fs.mkdir(repoPath, { recursive: true });

    const seenPrompts: string[] = [];
    const available: DevModelOption[] = [
      { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '' },
      { id: 'codex:gpt-6-astra', label: 'Codex · GPT-6 Astra', vendor: 'codex', model: 'gpt-6-astra', summary: '' },
      { id: 'agy:gemini-4-neon-high', label: 'Gemini 4 Neon High (agy)', vendor: 'agy', model: 'gemini-4-neon-high', summary: '' },
    ];

    const fakeInvoke = (sessionIdTag: string) => async (_bin: string, _args: string[], opts: { input?: string; onStdout?: (c: string) => void }) => {
      seenPrompts.push(opts.input ?? '');
      const out = [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionIdTag }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }),
        JSON.stringify({ type: 'result', subtype: 'success', result: 'Done.', session_id: sessionIdTag }),
      ].join('\n') + '\n';
      opts.onStdout?.(out);
      return { ok: true, stdout: out, stderr: '', code: 0 };
    };

    const waitIdle = async (r: DevRunner, sid: string) => {
      for (let i = 0; i < 100; i++) {
        if (!r.isRunning(sid)) return;
        await new Promise((res) => setTimeout(res, 10));
      }
    };

    const runner = new DevRunner({
      axHome,
      userHome,
      agents: false,
      availableModels: () => available,
      invoke: fakeInvoke('cli-sess-1'),
    });

    // 1. Standalone root session (no projectId, autoOrchestrate omitted => default true)
    const root = await runner.create({
      repoPath,
      prompt: 'Build the dashboard feature',
      models: ['claude:opus'],
    });
    await waitIdle(runner, root.id);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain('## 기본 멀티모델 자동 오케스트레이션 지침');
    expect(seenPrompts[0]).toContain('codex:gpt-6-astra');
    expect(seenPrompts[0]).toContain('role: "review"');
    const reloadedRoot = await runner.load(root.id);
    expect(reloadedRoot?.overlay?.projectBlockHash?.claude).toBeTruthy();

    // 2. Resumed turn with unchanged roles -> hash matches so block is NOT repeated
    await runner.send({ sessionId: root.id, prompt: 'Follow-up question' });
    await waitIdle(runner, root.id);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).not.toContain('## 기본 멀티모델 자동 오케스트레이션 지침');

    // 3. Disable autoOrchestrate -> clears hash and suppresses block on next turn
    expect(await runner.setAutoOrchestrate(root.id, false)).toBe(false);
    await runner.send({ sessionId: root.id, prompt: 'Direct edit only' });
    await waitIdle(runner, root.id);
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[2]).not.toContain('## 기본 멀티모델 자동 오케스트레이션 지침');

    // 4. Re-enable autoOrchestrate -> re-injects block immediately on resumed turn
    expect(await runner.setAutoOrchestrate(root.id, true)).toBe(true);
    await runner.send({ sessionId: root.id, prompt: 'Now orchestrate a refactor' });
    await waitIdle(runner, root.id);
    expect(seenPrompts).toHaveLength(4);
    expect(seenPrompts[3]).toContain('## 기본 멀티모델 자동 오케스트레이션 지침');

    // 5. Child session (parentId set) NEVER gets defaultCoordinatorBlock
    const beforeChildIdx = seenPrompts.length;
    const child = await runner.create({
      repoPath,
      prompt: 'Implement worker task',
      models: ['claude:opus'],
      parentId: root.id,
    });
    // Child status becomes idle before its report wakes the parent. Drain both before indexing project prompts.
    await runner.idle();
    expect(child.parentId).toBe(root.id);
    expect(seenPrompts[beforeChildIdx]).toContain('Implement worker task');
    expect(seenPrompts[beforeChildIdx]).not.toContain('## 기본 멀티모델 자동 오케스트레이션 지침');

    // 6. Project session uses projectCoordinatorBlock when autoOrchestrate is on, and suppresses it when autoOrchestrate is false
    const projectStore = new DevProjectStore(path.join(axHome, 'dev-studio', 'projects.json'));
    const savedProj = await projectStore.save(
      { name: 'Alpha', host: 'local', repos: [repoPath], primaryRepo: repoPath, worktree: false },
      { knownModels: new Set(available.map((m) => m.id)), defaultHost: 'local' },
    );
    const service = new LocalDevService({
      axHome,
      userHome,
      hostId: 'local',
      projectStore,
      persistCache: false,
      invoke: fakeInvoke('cli-sess-proj'),
    });
    const beforeProjIdx = seenPrompts.length;
    const projSess = await service.act('create', {
      repoPath,
      prompt: 'Kick off Alpha',
      projectId: savedProj.project.id,
      models: ['claude:opus'],
    });
    const projSid = String(projSess.sessionId);
    for (let i = 0; i < 100 && seenPrompts.length <= beforeProjIdx; i++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 30));
    expect(seenPrompts[beforeProjIdx]).toContain('## 프로젝트 오케스트레이션 지침 — Alpha');

    // Inspect instructions view for standalone root session vs disabled session
    const instrOn = await service.act('instructions', { sessionId: root.id }) as {
      instructions: { files: Array<{ scope: string; label: string; content: string }> };
    };
    expect(instrOn.instructions.files.some((f) => f.scope === 'harness' && f.content.includes('기본 멀티모델 자동 오케스트레이션 하네스'))).toBe(true);
    expect(instrOn.instructions.files.some((f) => f.label === '기본 멀티모델 오케스트레이션 지침')).toBe(true);

    // Explicitly disabling autoOrchestrate on a project session suppresses projectCoordinatorBlock too
    await service.setAutoOrchestrate(projSid, false);
    const beforeSendCount = seenPrompts.length;
    await service.act('send', { sessionId: projSid, prompt: 'Quick check' });
    for (let i = 0; i < 100 && seenPrompts.length <= beforeSendCount; i++) await new Promise((res) => setTimeout(res, 10));
    expect(seenPrompts.at(-1)).not.toContain('## 프로젝트 오케스트레이션 지침');
  });
});
