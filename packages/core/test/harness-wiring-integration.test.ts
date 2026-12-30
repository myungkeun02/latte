import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DevRunner,
  formatAggregationReport,
  formatOwnerRunSummary,
  LocalDevService,
  OrchestrationDesk,
  STALE_EVIDENCE_REASON,
  summaryOfRun,
  WORKER_RESULT_CONTRACT,
  type DevTool,
} from '../src/index.js';
import { createWorkspacePr, defaultGitRunner, evaluateWorkspacePrGates, type CreatePrGateStatus } from '../src/dev-studio/git-loop.js';

const tmpDirs: string[] = [];
function makeTemp(prefix = 'latte-wiring-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, timeout: 10_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir = makeTemp('latte-repo-')): string {
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'initial commit');
  return dir;
}

function bashTool(command: string, status: DevTool['status'] = 'done'): DevTool {
  return {
    id: `t-${Math.random().toString(36).slice(2, 8)}`,
    name: 'Bash',
    summary: command,
    input: JSON.stringify({ command }),
    status,
  };
}

function editTool(file: string, status: DevTool['status'] = 'done'): DevTool {
  return {
    id: `e-${Math.random().toString(36).slice(2, 8)}`,
    name: 'Edit',
    summary: `edit ${file}`,
    status,
  };
}

function makeMockHarness() {
  const axHome = makeTemp('latte-home-');
  const repoPath = makeTemp('latte-work-');
  const forks: Parameters<DevRunner['fork']>[0][] = [];
  const wakeMock = vi.fn(async () => undefined);
  const runner = {
    deps: { axHome },
    hostId: 'local',
    load: async () => ({ summary: { model: 'claude:opus', repoPath } }),
    liveTurn: () => undefined,
    changed: vi.fn(),
    findReusableChild: async () => undefined,
    status: () => 'idle',
    archivedSessionIds: async () => new Set<string>(),
    isSessionArchived: () => false,
    fork: async (input: Parameters<DevRunner['fork']>[0]) => {
      forks.push(input);
      return { id: `studio:worker-${forks.length}` };
    },
    message: async () => undefined,
    subsessions: { enqueueWake: wakeMock },
  } as unknown as DevRunner;
  const desk = new OrchestrationDesk(runner);
  return { desk, runner, forks, wakeMock, axHome, repoPath };
}

describe('Harness wiring: MCP schema & worker-result orchestration verification', () => {
  it('publishes advisory task kind enum in orchestrate_plan MCP schema', () => {
    const req = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
    const raw = execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../src/dev-studio/agents/subsession-mcp.mjs', import.meta.url))],
      { input: req, timeout: 5000, encoding: 'utf8' },
    );
    const tools = JSON.parse(raw).result.tools as Array<{ name: string; inputSchema: { properties: Record<string, any> } }>;
    const orch = tools.find((t) => t.name === 'orchestrate_plan');
    expect(orch?.inputSchema.properties.tasks.items.properties.kind.enum).toEqual([
      'implement',
      'bugfix',
      'refactor',
      'investigate',
    ]);
  });

  it('marks verified evidence + non-empty patch as verified in task summary and reports', async () => {
    const { desk, forks } = makeMockHarness();
    const run = await desk.createRun('coord-1', {
      objective: 'Wire feature',
      tasks: [{ id: 'impl', title: 'Implement feature', brief: 'Add helper', kind: 'implement', worktree: false }],
    });
    expect(forks[0]?.prompt).toContain(WORKER_RESULT_CONTRACT);

    const handled = await desk.onChildTurnFinished('studio:worker-1', {
      ok: true,
      text: 'Added helper.\nEVIDENCE:\n- `pnpm test` → 12 passed\nVERDICT: PASS',
      tools: [editTool('src/helper.ts'), bashTool('pnpm test')],
      toolSummary: '2 tools (2 done): Edit(done):edit src/helper.ts; Bash(done):pnpm test',
      hasDiffChanges: true,
      orchTask: { runId: run.id, taskId: 'impl' },
    });
    expect(handled).toBe(true);

    const settled = desk.listRuns('coord-1')[0]!;
    expect(settled.status).toBe('completed');
    const summary = summaryOfRun(settled);
    expect(summary.tasks?.[0]).toMatchObject({
      id: 'impl',
      status: 'completed',
      kind: 'implement',
      workerVerdict: 'PASS',
      evidenceStatus: 'verified',
      hasDiffChanges: true,
    });
    expect(summary.tasks?.[0]?.evidenceFlagged).toBeUndefined();
    expect(summary.tasks?.[0]?.emptyPatch).toBeUndefined();
    expect(formatAggregationReport(settled)).toContain('evidence=verified');
    expect(formatAggregationReport(settled)).not.toContain('[UNVERIFIED]');
  });

  it('flags claimed-only and stale evidence without treating them as verified', async () => {
    const { desk } = makeMockHarness();
    const run = await desk.createRun('coord-1', {
      objective: 'Verify evidence flags',
      tasks: [
        { id: 'claimed', title: 'Claimed task', brief: 'Update module A', worktree: false },
        { id: 'stale', title: 'Stale task', brief: 'Update module B', worktree: false },
      ],
    });

    // Claimed-only: reports pnpm test in EVIDENCE, but never ran Bash
    await desk.onChildTurnFinished('studio:worker-1', {
      ok: true,
      text: 'Updated module A.\nEVIDENCE:\n- `pnpm test` → exit 0\nVERDICT: PASS',
      tools: [editTool('src/a.ts')],
      hasDiffChanges: true,
      orchTask: { runId: run.id, taskId: 'claimed' },
    });

    // Stale: ran pnpm test BEFORE final Edit
    await desk.onChildTurnFinished('studio:worker-2', {
      ok: true,
      text: 'Updated module B.\nEVIDENCE:\n- `pnpm test` → exit 0\nVERDICT: PASS',
      tools: [bashTool('pnpm test'), editTool('src/b.ts')],
      hasDiffChanges: true,
      orchTask: { runId: run.id, taskId: 'stale' },
    });

    const settled = desk.listRuns('coord-1')[0]!;
    const summary = summaryOfRun(settled);
    expect(summary.tasks?.[0]).toMatchObject({
      id: 'claimed',
      status: 'completed',
      evidenceStatus: 'claimed',
      evidenceFlagged: true,
    });
    expect(summary.tasks?.[1]).toMatchObject({
      id: 'stale',
      status: 'completed',
      evidenceStatus: 'stale',
      evidenceFlagged: true,
      evidenceReason: STALE_EVIDENCE_REASON,
    });

    const agg = formatAggregationReport(settled);
    expect(agg).toContain('evidence=claimed [UNVERIFIED]');
    expect(agg).toContain('evidence=stale [UNVERIFIED]');
    expect(agg).toContain('Evidence verification flag(s): claimed=claimed, stale=stale');
    expect(formatOwnerRunSummary(settled)).toContain('증거 미검증(claimed)');
    expect(formatOwnerRunSummary(settled)).toContain('증거 미검증(stale)');
  });

  it('allows investigate read-only tasks with empty patch while failing code-changing empty patches', async () => {
    const { desk, forks } = makeMockHarness();
    await desk.handleTool('coord-1', 'orchestrate_plan', {
      objective: 'Investigate vs bugfix',
      tasks: [
        { id: 'inv', title: 'Investigate crash', brief: 'Inspect stack trace', kind: 'investigate', worktree: false },
        { id: 'fix', title: 'Fix crash', brief: 'Patch null deref', kind: 'bugfix', worktree: false },
        { id: 'blk', title: 'Blocked bugfix', brief: 'Need missing repro', kind: 'bugfix', worktree: false },
      ],
    });
    expect(forks[0]?.prompt).toContain('Task kind: investigate (read-only).');
    expect(forks[1]?.prompt).toContain('Task kind: bugfix.');

    const runId = desk.listRuns('coord-1')[0]!.id;
    // Read-only investigate with empty patch -> allowed & completed
    await desk.onChildTurnFinished('studio:worker-1', {
      ok: true,
      text: 'Root cause at src/foo.ts:42.\nEVIDENCE: n/a (read-only)\nVERDICT: PASS',
      tools: [],
      hasDiffChanges: false,
      orchTask: { runId, taskId: 'inv' },
    });
    // Code-changing bugfix with 0 mutating tools & confirmed zero diff -> fails empty_patch check
    await desk.onChildTurnFinished('studio:worker-2', {
      ok: true,
      text: 'Fixed.\nEVIDENCE: n/a (read-only)\nVERDICT: PASS',
      tools: [],
      hasDiffChanges: false,
      orchTask: { runId, taskId: 'fix' },
    });
    // Explicitly BLOCKED code-changing bugfix with empty patch -> not flagged as empty_patch
    await desk.onChildTurnFinished('studio:worker-3', {
      ok: true,
      text: 'Cannot reproduce without fixture.\nEVIDENCE: n/a (read-only)\nVERDICT: BLOCKED',
      tools: [],
      hasDiffChanges: false,
      orchTask: { runId, taskId: 'blk' },
    });

    const settled = desk.listRuns('coord-1')[0]!;
    const tasks = summaryOfRun(settled).tasks!;
    expect(tasks.find((t) => t.id === 'inv')).toMatchObject({
      status: 'completed',
      kind: 'investigate',
      evidenceStatus: 'n/a',
    });
    expect(tasks.find((t) => t.id === 'inv')?.emptyPatch).toBeUndefined();
    expect(tasks.find((t) => t.id === 'inv')?.evidenceFlagged).toBeUndefined();

    expect(tasks.find((t) => t.id === 'fix')).toMatchObject({
      status: 'failed',
      kind: 'bugfix',
      emptyPatch: true,
    });
    expect(tasks.find((t) => t.id === 'fix')?.error).toContain('empty_patch');

    expect(tasks.find((t) => t.id === 'blk')).toMatchObject({
      status: 'blocked',
      kind: 'bugfix',
      workerVerdict: 'BLOCKED',
    });
    expect(tasks.find((t) => t.id === 'blk')?.emptyPatch).toBeUndefined();
    expect(formatOwnerRunSummary(settled)).toContain('빈 패치');
  });

  it('propagates SPEC_VERDICT / QUALITY_VERDICT / REVIEWED_HEAD and distinguishes UNKNOWN from PASS and BLOCK', async () => {
    const { desk, runner } = makeMockHarness();
    const headPass = 'a1b2c3d4e5f67890';
    const headBlock = 'fedcba9876543210';
    const run = await desk.createRun('coord-1', {
      objective: 'Cross-review verdicts',
      tasks: [
        { id: 'rev-pass', title: 'Review A', brief: 'Review A', role: 'review', feature: 'feat-a', worktree: false },
        { id: 'rev-unknown', title: 'Review B', brief: 'Review B', role: 'review', feature: 'feat-b', worktree: false },
        { id: 'rev-block', title: 'Review C', brief: 'Review C', role: 'review', feature: 'feat-c', worktree: false },
      ],
    });

    await desk.onChildTurnFinished('studio:worker-1', {
      ok: true,
      text: [
        'All acceptance criteria met.',
        'OUT_OF_SCOPE: rename unrelated helper',
        'SPEC_VERDICT: PASS',
        'QUALITY_VERDICT: PASS',
        `REVIEWED_HEAD: ${headPass}`,
        'VERDICT: PASS',
      ].join('\n'),
      orchTask: { runId: run.id, taskId: 'rev-pass' },
    });

    await desk.onChildTurnFinished('studio:worker-2', {
      ok: true,
      text: 'Looks mostly reasonable, nice work!',
      orchTask: { runId: run.id, taskId: 'rev-unknown' },
    });

    await desk.onChildTurnFinished('studio:worker-3', {
      ok: true,
      text: [
        'BLOCKING:',
        '- Missing required endpoint — repro: curl /health -> 404',
        'SPEC_VERDICT: FAIL',
        'QUALITY_VERDICT: PASS',
        `REVIEWED_HEAD: ${headBlock}`,
        'VERDICT: PASS',
      ].join('\n'),
      orchTask: { runId: run.id, taskId: 'rev-block' },
    });

    const settled = desk.listRuns('coord-1')[0]!;
    const tasks = summaryOfRun(settled).tasks!;

    expect(tasks.find((t) => t.id === 'rev-pass')).toMatchObject({
      status: 'completed',
      reviewVerdict: 'PASS',
      reviewVerified: true,
      specVerdict: 'PASS',
      qualityVerdict: 'PASS',
      reviewedHead: headPass,
      outOfScopeNotes: ['rename unrelated helper'],
    });

    expect(tasks.find((t) => t.id === 'rev-unknown')).toMatchObject({
      status: 'completed',
      reviewVerdict: 'UNKNOWN',
      reviewVerified: false,
    });
    expect(tasks.find((t) => t.id === 'rev-unknown')?.specVerdict).toBeUndefined();

    expect(tasks.find((t) => t.id === 'rev-block')).toMatchObject({
      status: 'failed',
      reviewVerdict: 'BLOCK',
      reviewVerified: false,
      specVerdict: 'FAIL',
      qualityVerdict: 'PASS',
      reviewedHead: headBlock,
    });

    const agg = formatAggregationReport(settled);
    expect(agg).toContain(`spec=PASS, quality=PASS, head=${headPass.slice(0, 12)}`);
    expect(agg).toContain('UNKNOWN/unverified');
    expect(agg).toContain('Unverified review verdict(s): rev-unknown returned UNKNOWN');
    expect(agg).toContain(`spec=FAIL, quality=PASS, head=${headBlock.slice(0, 12)}`);

    await desk.flush();
    expect(new OrchestrationDesk(runner).latestSummary('coord-1')?.tasks).toEqual(tasks);

    const ownerSummary = formatOwnerRunSummary(settled);
    expect(ownerSummary).toContain('검수 PASS');
    expect(ownerSummary).toContain('검수 미확인(UNKNOWN)');
    expect(ownerSummary).toContain('검수 BLOCK');
    expect(ownerSummary).toContain('요구사항 FAIL');
    expect(ownerSummary).toContain('품질 PASS');
  });

  it('keeps the original task tree when a failed worker commits and its retry only verifies', async () => {
    const userHome = makeTemp('latte-user-');
    const repoPath = path.join(userHome, 'dev', 'sample-app');
    mkdirSync(repoPath, { recursive: true });
    initRepo(repoPath);
    const initialTree = git(repoPath, 'rev-parse', 'HEAD^{tree}');
    let attempts = 0;
    const runner = new DevRunner({
      axHome: makeTemp('latte-home-'),
      userHome,
      agents: false,
      invoke: async (_bin, _args, opts) => {
        if (opts.cwd === repoPath) return { ok: true, stdout: 'Ready', stderr: '', code: 0 };
        if (++attempts === 1) {
          writeFileSync(path.join(opts.cwd, 'feature.ts'), 'export const value = 1;\n');
          git(opts.cwd, 'add', 'feature.ts');
          git(opts.cwd, 'commit', '-m', 'Add feature');
          return { ok: false, stdout: '', stderr: 'Worker interrupted after commit', code: 1 };
        }
        const events = [
          { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'verify', name: 'Bash', input: { command: 'pnpm test' } }] } },
          { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'verify', content: '1 passed' }] } },
          { type: 'result', subtype: 'success', result: 'EVIDENCE:\n- `pnpm test` → 1 passed\nVERDICT: PASS' },
        ];
        const stdout = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
        opts.onStdout?.(stdout);
        return { ok: true, stdout, stderr: '', code: 0 };
      },
    });
    try {
      const coord = await runner.create({ repoPath, prompt: 'Start coordinator', models: ['claude:opus'], worktree: false });
      await runner.idle();
      await runner.orchestration.createRun(coord.id, {
        objective: 'Verify a committed change on retry',
        tasks: [{ id: 'feature', title: 'Add feature', brief: 'Add feature.ts', kind: 'implement', worktree: true, maxAttempts: 2 }],
      });
      await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 10_000 });
      await runner.idle();
      const [run] = runner.orchestration.listRuns(coord.id);
      expect(run?.tasks[0]).toMatchObject({
        attempts: 1, status: 'completed', hasDiffChanges: true, emptyPatch: false,
        workerVerdict: 'PASS', evidenceStatus: 'verified',
      });
      expect(run?.status).toBe('completed');
      await runner.orchestration.flush();
      expect(new OrchestrationDesk(runner).listRuns(coord.id)[0]?.tasks[0]).toMatchObject({ baselineTree: initialTree });
    } finally {
      await runner.close();
    }
  }, 20_000);

  it('propagates real DevRunner turn tools + worktree diff status into OrchestrationDesk on turn completion', async () => {
    const userHome = makeTemp('latte-user-');
    const axHome = makeTemp('latte-axhome-');
    const repoPath = path.join(userHome, 'dev', 'sample-app');
    mkdirSync(repoPath, { recursive: true });
    initRepo(repoPath);

    const permissions: string[] = [];
    let mode: 'edit-and-verify' | 'empty-patch' | 'commit' = 'empty-patch';
    const runner = new DevRunner({
      axHome,
      userHome,
      agents: false,
      invoke: async (_bin, args, opts) => {
        if (opts.cwd !== repoPath) {
          permissions.push(args[args.indexOf('--permission-mode') + 1]!);
          if (mode === 'commit') {
            writeFileSync(path.join(opts.cwd, 'README.md'), 'changed');
            git(opts.cwd, 'commit', '-am', 'Update readme');
          }
        }
        if (mode === 'edit-and-verify') {
          writeFileSync(path.join(opts.cwd, 'feature.ts'), 'export const value = 1;\n', 'utf8');
          const events = [
            { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-edit', name: 'Edit', input: { file_path: 'feature.ts' } }] } },
            { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-edit', content: 'ok' }] } },
            { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'pnpm test' } }] } },
            { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-bash', content: '1 passed' }] } },
            { type: 'result', subtype: 'success', result: 'Implemented feature.\nEVIDENCE:\n- `pnpm test` → 1 passed\nVERDICT: PASS' },
          ];
          const stdout = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
          opts.onStdout?.(stdout);
          return { ok: true, stdout, stderr: '', code: 0 };
        }
        const stdout = JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'Nothing to do.\nEVIDENCE: n/a (read-only)\nVERDICT: PASS',
        }) + '\n';
        opts.onStdout?.(stdout);
        return { ok: true, stdout, stderr: '', code: 0 };
      },
    });

    try {
      const coord = await runner.create({
        repoPath,
        prompt: 'Start coordinator',
        models: ['claude:opus'],
        worktree: false,
      });
      await runner.idle();

      // 1) Real worker with Edit + Bash + actual worktree diff -> verified
      mode = 'edit-and-verify';
      await runner.orchestration.createRun(coord.id, {
        objective: 'Runner wiring verified',
        tasks: [{ id: 'impl-ok', title: 'Add feature', brief: 'Create feature.ts', kind: 'implement', worktree: true }],
      });
      await runner.idle();

      const run1 = runner.orchestration.listRuns(coord.id)[0]!;
      expect(run1.status).toBe('completed');
      expect(run1.tasks[0]).toMatchObject({
        status: 'completed',
        evidenceStatus: 'verified',
        evidenceFlagged: false,
        emptyPatch: false,
        hasDiffChanges: true,
        workerVerdict: 'PASS',
      });
      expect(run1.tasks[0]?.toolSummary).toContain('Bash(done)');

      // 2) Real worker with 0 mutating tools & clean worktree -> fails empty_patch on implement, succeeds on investigate
      permissions.length = 0;
      mode = 'empty-patch';
      await runner.orchestration.createRun(coord.id, {
        objective: 'Runner wiring empty patch',
        tasks: [
          { id: 'impl-empty', title: 'No-op impl', brief: 'Do nothing', kind: 'implement', worktree: true },
          { id: 'inv-empty', title: 'Read-only study', brief: 'Read only', kind: 'investigate', worktree: true },
        ],
      });
      await runner.idle();

      expect(permissions).toContain('default');
      expect(permissions).toContain('acceptEdits');
      const run2 = runner.orchestration.listRuns(coord.id)[1]!;
      expect(run2.tasks.find((t) => t.id === 'impl-empty')).toMatchObject({
        status: 'failed',
        emptyPatch: true,
        hasDiffChanges: false,
      });
      expect(run2.tasks.find((t) => t.id === 'inv-empty')).toMatchObject({
        status: 'completed',
        emptyPatch: false,
        hasDiffChanges: false,
        evidenceStatus: 'n/a',
      });

      mode = 'commit';
      await runner.orchestration.createRun(coord.id, {
        objective: 'Committed worker changes',
        tasks: [{ id: 'committed', title: 'Update README', brief: 'Update the readme', worktree: true }],
      });
      await runner.idle();
      expect(runner.orchestration.listRuns(coord.id)[2]?.tasks[0]).toMatchObject({
        status: 'completed', hasDiffChanges: true, emptyPatch: false, evidenceFlagged: true,
      });
    } finally {
      await runner.close();
    }
  }, 20_000);
});

describe('Harness wiring: pre-pr-gates & shift-left-gates in createWorkspacePr and LocalDevService', () => {
  const FAKE_SECRET = ['sk', 'ant', 'api03_testvalue1234567890'].join('-');

  it('passes on clean diff and attaches structured gate status', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/clean');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/math.ts'), 'export const add = (a: number, b: number) => a + b;\n', 'utf8');
    git(repo, 'add', 'src/math.ts');
    git(repo, 'commit', '-m', 'feat: add math helper');

    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/42\n');
    const pr = await createWorkspacePr(repo, { title: 'Add math helper', base: 'main' }, { gh });

    expect(gh).toHaveBeenCalledOnce();
    expect(pr).toMatchObject({
      number: 42,
      url: 'https://github.com/example/demo/pull/42',
      branch: 'feat/clean',
      base: 'main',
    });
    expect(pr.gates).toMatchObject({
      evaluated: true,
      strict: false,
      configSource: 'default',
      passed: true,
      blockingViolations: [],
      advisoryWarnings: [],
      protectedPaths: [],
      secretFindings: [],
      requiresOwnerApproval: false,
    });
  });

  it('scans a committed 5 MiB JSON fixture through its last line before opening a PR', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/fixture');
    const payload = 'x'.repeat(5 * 1024 * 1024);
    const commitFixture = (tail: string) => {
      writeFileSync(path.join(repo, 'fixture.json'), JSON.stringify({ payload, tail }, null, 2) + '\n');
      git(repo, 'add', 'fixture.json');
      git(repo, 'commit', '-m', 'Update fixture');
    };
    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/43\n');
    const opts = { title: 'Add fixture', base: 'main' };
    commitFixture('clean');
    await expect(createWorkspacePr(repo, opts, { gh })).resolves.toMatchObject({ number: 43, gates: { passed: true } });
    expect(gh).toHaveBeenCalledOnce();

    gh.mockClear();
    commitFixture(FAKE_SECRET);
    await expect(createWorkspacePr(repo, opts, { gh })).rejects.toMatchObject({
      code: 'pre_pr_gate_blocked',
      gates: { blockingViolations: [expect.objectContaining({ rule: 'diff_secrets', file: 'fixture.json', line: 3 })] },
    });
    expect(gh).not.toHaveBeenCalled();
  }, 20_000);

  it('warns about untouched masking code without blocking an unconfigured repository', async () => {
    const repo = initRepo();
    const file = path.join(repo, 'format.ts');
    const legacy = 'export const preview = (s: string) => maskPii(s.slice(0, 80));\n';
    writeFileSync(file, legacy);
    git(repo, 'add', 'format.ts');
    git(repo, 'commit', '-m', 'Add preview');
    git(repo, 'checkout', '-b', 'feat/format');
    writeFileSync(file, legacy + 'export const width = 80;\n');
    git(repo, 'commit', '-am', 'Export width');

    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/44\n');
    const pr = await createWorkspacePr(repo, { title: 'Export width', base: 'main' }, { gh });
    expect(gh).toHaveBeenCalledOnce();
    expect(pr.gates).toMatchObject({
      configSource: 'default', passed: true, blockingViolations: [],
      advisoryWarnings: [expect.objectContaining({ rule: 'slice_before_mask', severity: 'warning', file: 'format.ts', line: 1 })],
    });
  });

  it('blocks PR creation fail-closed on secret leakage without exposing the raw token', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/leak');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/config.ts'), `export const apiKey = "${FAKE_SECRET}";\n`, 'utf8');
    git(repo, 'add', 'src/config.ts');
    git(repo, 'commit', '-m', 'oops: commit secret');

    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/99\n');
    let caught: (Error & { code?: string; easy?: string; gates?: CreatePrGateStatus }) | undefined;
    try {
      await createWorkspacePr(repo, { title: 'Leaky PR', base: 'main' }, { gh });
    } catch (e) {
      caught = e as Error & { code?: string; easy?: string; gates?: CreatePrGateStatus };
    }

    expect(gh).not.toHaveBeenCalled();
    expect(caught?.code).toBe('pre_pr_gate_blocked');
    expect(caught?.easy).not.toContain(FAKE_SECRET);
    expect(caught?.gates?.passed).toBe(false);
    expect(caught?.gates?.blockingViolations.some((v) => v.rule === 'diff_secrets')).toBe(true);
    expect(caught?.gates?.secretFindings).toHaveLength(1);
    expect(caught?.gates?.secretFindings[0]?.redacted).toBe('sk-ant-***');
    expect(JSON.stringify(caught?.gates)).not.toContain(FAKE_SECRET);
  });

  it('blocks on code invariants (slice_before_mask & .latte/gates.json rules)', async () => {
    const repo = initRepo();
    mkdirSync(path.join(repo, '.latte'), { recursive: true });
    writeFileSync(
      path.join(repo, '.latte/gates.json'),
      JSON.stringify({
        version: 1,
        invariants: {
          rules: {
            call_missing_timeout: {
              enabled: true,
              severity: 'error',
              paths: ['src/'],
              functions: ['callModel'],
            },
          },
        },
      }),
      'utf8',
    );
    git(repo, 'add', '.latte/gates.json');
    git(repo, 'commit', '-m', 'chore: add gates config');

    git(repo, 'checkout', '-b', 'feat/bad-invariant');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(
      path.join(repo, 'src/client.ts'),
      [
        'export function run(text: string) {',
        '  const safe = maskSecrets(text.slice(0, 100));',
        '  return callModel({ prompt: safe });',
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
    git(repo, 'add', 'src/client.ts');
    git(repo, 'commit', '-m', 'feat: add client');

    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/77\n');
    const gates = await evaluateWorkspacePrGates(repo, { base: 'main' });
    expect(gates.passed).toBe(false);
    expect(gates.configSource).toBe('file');
    expect(gates.blockingViolations.map((v) => v.rule)).toEqual(
      expect.arrayContaining(['slice_before_mask', 'call_missing_timeout']),
    );

    await expect(createWorkspacePr(repo, { title: 'Bad invariant PR', base: 'main' }, { gh })).rejects.toMatchObject({
      code: 'pre_pr_gate_blocked',
    });
    expect(gh).not.toHaveBeenCalled();
  });

  it('stops before contacting GitHub when the base or either diff cannot be read', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/unavailable');
    const gh = vi.fn(async () => '');
    await expect(createWorkspacePr(repo, { title: 'Missing base', base: 'missing' }, { gh }))
      .rejects.toMatchObject({ code: 'pre_pr_diff_unavailable' });
    for (const flag of ['--unified=0', '--name-only']) {
      await expect(createWorkspacePr(repo, { title: 'Broken diff', base: 'main' }, {
        gh, git: (args, cwd, timeout) => args.includes(flag)
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'partial output' })
          : defaultGitRunner(args, cwd, timeout),
      })).rejects.toMatchObject({ code: 'pre_pr_diff_unavailable' });
    }
    expect(gh).not.toHaveBeenCalled();
  });

  it('blocks malformed configuration instead of silently using defaults', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/config');
    mkdirSync(path.join(repo, '.latte'));
    writeFileSync(path.join(repo, '.latte/gates.json'), '{');
    const gh = vi.fn(async () => '');
    await expect(createWorkspacePr(repo, { title: 'Broken config' }, { gh })).rejects.toMatchObject({
      code: 'pre_pr_gate_blocked',
      gates: { blockingViolations: [expect.objectContaining({ rule: 'gates_config_invalid' })] },
    });
    expect(gh).not.toHaveBeenCalled();
  });

  it('distinguishes advisory protected-path warnings from strict blocking and evaluates prePr governance inputs', async () => {
    const repo = initRepo();
    git(repo, 'checkout', '-b', 'feat/auth');
    mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    writeFileSync(path.join(repo, 'src/auth/token.ts'), 'export const ttl = 3600;\n', 'utf8');
    git(repo, 'add', 'src/auth/token.ts');
    git(repo, 'commit', '-m', 'feat: adjust token ttl');

    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/88\n');

    // Non-strict: protected path produces advisory warning + requiresOwnerApproval, but does NOT block
    const pr = await createWorkspacePr(
      repo,
      {
        title: 'Adjust token TTL',
        base: 'main',
        prePr: {
          ciPassed: true,
          makerFamily: 'anthropic',
          reviewerFamilies: ['openai'],
          sensitivity: 'public',
        },
      },
      { gh },
    );
    expect(gh).toHaveBeenCalledOnce();
    expect(pr.gates).toMatchObject({
      passed: true,
      blockingViolations: [],
      protectedPaths: ['src/auth/token.ts'],
      requiresOwnerApproval: true,
    });
    expect(pr.gates?.advisoryWarnings.some((w) => w.rule === 'protected_paths')).toBe(true);
    expect(pr.gates?.prePr?.passed).toBe(true);

    // Strict mode: advisory warning becomes blocking
    gh.mockClear();
    await expect(
      createWorkspacePr(repo, { title: 'Strict auth PR', base: 'main', strict: true }, { gh }),
    ).rejects.toMatchObject({ code: 'pre_pr_gate_blocked' });
    expect(gh).not.toHaveBeenCalled();

    // Missing cross-vendor review + failed CI in prePr -> blocks fail-closed
    await expect(
      createWorkspacePr(
        repo,
        {
          title: 'Unreviewed PR',
          base: 'main',
          prePr: {
            ciPassed: false,
            makerFamily: 'anthropic',
            reviewerFamilies: ['anthropic'],
            sensitivity: 'public',
          },
        },
        { gh },
      ),
    ).rejects.toMatchObject({
      code: 'pre_pr_gate_blocked',
      gates: {
        passed: false,
        prePr: {
          passed: false,
          blockers: expect.arrayContaining(['ci_not_passed', 'missing_cross_vendor_review']),
        },
      },
    });
    expect(gh).not.toHaveBeenCalled();
  });

  it('wires gate evaluation and audit logging through LocalDevService gitCreatePr action', async () => {
    const userHome = makeTemp('latte-svc-user-');
    const axHome = makeTemp('latte-svc-home-');
    const repoPath = path.join(userHome, 'dev', 'svc-repo');
    mkdirSync(repoPath, { recursive: true });
    initRepo(repoPath);
    git(repoPath, 'checkout', '-b', 'feat/svc');
    mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    writeFileSync(path.join(repoPath, 'src/bad.ts'), `export const k = "${FAKE_SECRET}";\n`, 'utf8');
    git(repoPath, 'add', 'src/bad.ts');
    git(repoPath, 'commit', '-m', 'add secret');

    const audits: Array<{ action: string; detail?: Record<string, unknown> }> = [];
    const gh = vi.fn(async () => 'https://github.com/example/demo/pull/101\n');
    const svc = new LocalDevService({
      axHome,
      userHome,
      agents: false,
      gh,
      audit: async (action, _target, detail) => {
        audits.push({ action, detail });
      },
      invoke: async (_bin, _args, opts) => {
        const stdout = JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\n';
        opts.onStdout?.(stdout);
        return { ok: true, stdout, stderr: '', code: 0 };
      },
    });

    try {
      const created = await svc.act('create', { repoPath, prompt: 'init', worktree: false });
      const sessionId = String(created.sessionId);
      await svc.runner.idle();

      // Blocked due to secret
      await expect(
        svc.act('gitCreatePr', { sessionId, title: 'Leaky PR', base: 'main', skipGates: true }),
      ).rejects.toMatchObject({ code: 'pre_pr_gate_blocked' });
      expect(gh).not.toHaveBeenCalled();
      expect(audits.some((a) => a.action === 'devstudio.git_create_pr_blocked')).toBe(true);

      await expect(svc.act('gitCreatePr', { sessionId, title: 'Invalid gates', prePr: 'bad' }))
        .rejects.toMatchObject({ code: 'invalid_pre_pr' });
      expect(gh).not.toHaveBeenCalled();

      // The server derives UI status and diff data from the repository.
      writeFileSync(path.join(repoPath, 'src/bad.ts'), 'export const k = "clean";\n', 'utf8');
      writeFileSync(path.join(repoPath, 'src/main.css'), 'body { color: red; }');
      git(repoPath, 'add', 'src/bad.ts', 'src/main.css');
      git(repoPath, 'commit', '--amend', '--no-edit');
      const prePr = { ciPassed: true, reviewerFamilies: ['openai'], sensitivity: 'public', requireVisualEvidence: true };
      await expect(svc.act('gitCreatePr', {
        sessionId, title: 'No screenshot', base: 'main', prePr: { ...prePr, isUiChange: false, changedFiles: [] },
      })).rejects.toMatchObject({
        code: 'pre_pr_gate_blocked',
        gates: { isUiChange: true, prePr: { blockers: ['missing_visual_evidence'] } },
      });
      expect(gh).not.toHaveBeenCalled();

      const res = await svc.act('gitCreatePr', {
        sessionId,
        title: 'Clean PR',
        base: 'main',
        prePr: { ...prePr, hasVisualBeforeAfter: true },
      });
      expect(gh).toHaveBeenCalledOnce();
      expect(res.pr).toMatchObject({ number: 101, url: 'https://github.com/example/demo/pull/101' });
      expect(res.gates).toMatchObject({ passed: true, evaluated: true });
      expect(audits.some((a) => a.action === 'devstudio.git_create_pr' && a.detail?.gatePassed === true)).toBe(true);
    } finally {
      await svc.close();
    }
  }, 20_000);
});
