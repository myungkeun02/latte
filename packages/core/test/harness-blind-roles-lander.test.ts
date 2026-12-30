import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blindSessionTitle, blindSlug, blindTitle, buildBlindFanoutPacket, DEFAULT_HARNESS_ABLATION_CASES, devModels,
  evaluateSkillAblation, FanoutDesk, FORMALIZER_CONTRACT, formatAggregationReport, formatOwnerRunSummary,
  inferWorkerRole, isReadOnlyRole, LanderQueue, modelFamily, OrchestrationDesk, PERF_DEMON_CONTRACT,
  recommendAblationCuts, redactAuthorship, redactImplementerIdentity, REVIEW_ROUND_CAP, reviewRoundCap,
  type DevFanoutCompare, DevRunner, type LanderCandidate, type LanderOptions, type TaskSpecInput,
} from '../src/index.js';

const roots: string[] = [];
function temp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'latte-harness-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, timeout: 10_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repo() {
  const dir = temp();
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'commit', '--allow-empty', '-m', 'base');
  return dir;
}

function candidate(dir: string, n: number): LanderCandidate {
  const branch = `change-${n}`;
  git(dir, 'switch', '-c', branch, 'main');
  writeFileSync(path.join(dir, branch), 'ok');
  git(dir, 'add', branch);
  git(dir, 'commit', '-m', branch);
  const headSha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'switch', 'main');
  return { prNumber: n, prUrl: `https://github.com/example/demo/pull/${n}`, branch, title: branch,
    headSha, reviewPassed: true, reviewHeadSha: headSha };
}

function options(repoPath: string): LanderOptions {
  return { repoPath, verify: async () => ({ ok: true }), mergePr: async () => ({ merged: true }) };
}
function expectClean(dir: string) {
  expect(git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  expect(git(dir, 'status', '--porcelain')).toBe('');
}

describe('Lander queue', () => {
  it('serializes writers, tests three squash commits and only requests reviewed heads', async () => {
    const dir = repo(), axHome = temp(), base = git(dir, 'rev-parse', 'main');
    const entries = [1, 2, 3].map(n => candidate(dir, n));
    const mergePr = vi.fn(options(dir).mergePr);
    const verify = vi.fn<LanderOptions['verify']>(async (cwd, batch) => {
      expect(git(cwd, 'rev-list', '--count', `${base}..HEAD`)).toBe('3');
      for (const item of batch) expect(existsSync(path.join(cwd, item.branch))).toBe(true);
      return { ok: true };
    });
    const opts = { repoPath: dir, axHome, verify, mergePr };
    expect(() => new LanderQueue({ ...opts, batchSize: 4 })).toThrow(/1..3/);
    const a = new LanderQueue(opts), b = new LanderQueue(opts);
    await expect(a.enqueue({ ...entries[0]!, reviewHeadSha: base })).rejects.toThrow(/review_required/);
    await expect(a.enqueue({ ...entries[0]!, reviewPassed: false })).rejects.toThrow(/review_required/);
    await Promise.all(entries.map((entry, i) => (i === 1 ? b : a).enqueue(entry)));
    await expect(b.enqueue(entries[0]!)).rejects.toThrow(/duplicate_pr/);
    await Promise.all([a.drain(), b.drain()]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(mergePr.mock.calls).toEqual(entries.map(({ prNumber, headSha }) => [{ prNumber, headSha, mergeMethod: 'squash' }]));
    expect((await b.list()).map(e => e.status)).toEqual(['landed', 'landed', 'landed']);
    expect(git(dir, 'rev-parse', 'main')).toBe(base);
    expectClean(dir);
  }, 20_000);

  it('ignores a rejecting commit-msg hook only for temporary integration commits', async () => {
    const dir = repo(), item = candidate(dir, 1), hooks = temp();
    git(dir, 'config', 'core.hooksPath', hooks);
    writeFileSync(path.join(hooks, 'commit-msg'), '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });
    const mergePr = vi.fn(options(dir).mergePr);
    const queue = new LanderQueue({ ...options(dir), mergePr });
    await queue.enqueue(item);
    expect(await queue.drain()).toMatchObject([{ status: 'landed' }]);
    expect(mergePr).toHaveBeenCalledOnce();
    expect(() => git(dir, 'commit', '--allow-empty', '-m', 'ordinary commit')).toThrow(/rejected/);
    expectClean(dir);
  }, 15_000);

  it('bisects a failed batch, rebuilds on the good prefix, and accepts a kicked PR again', async () => {
    const dir = repo(), checks: number[][] = [], landed: number[] = [];
    const entries = [1, 2, 3].map(n => candidate(dir, n));
    let fixed = false;
    const queue = new LanderQueue({
      repoPath: dir,
      verify: async (cwd, batch) => {
        checks.push(batch.map(e => e.prNumber));
        if (batch[0]!.prNumber === 3) expect(existsSync(path.join(cwd, 'change-1'))).toBe(true);
        return !fixed && existsSync(path.join(cwd, 'change-2')) ? { ok: false, detail: 'regression' } : { ok: true };
      },
      mergePr: async ({ prNumber }) => { landed.push(prNumber); },
    });
    for (const item of entries) await queue.enqueue(item);
    const result = await queue.drain();
    expect(result.map(e => e.status)).toEqual(['landed', 'kicked', 'landed']);
    expect(result[1]?.reason).toBe('verification_failed');
    expect(checks).toEqual([[1, 2, 3], [1, 2], [1], [2], [3]]);
    expect(landed).toEqual([1, 3]);
    fixed = true;
    await queue.enqueue(entries[1]!);
    await queue.drain();
    expect(landed).toEqual([1, 3, 2]);
    expect(await queue.list()).toHaveLength(3);
    expectClean(dir);
  }, 20_000);

  it('fetches a post-clone head and skips an unavailable SHA without using a newer branch tip', async () => {
    const remote = repo(), local = temp();
    git(local, 'clone', '--no-local', remote, '.');
    const item = candidate(remote, 2), missing = 'f'.repeat(40);
    expect(() => git(local, 'cat-file', '-e', item.headSha)).toThrow();
    const queue = new LanderQueue({
      ...options(local),
      mergePr: async ({ headSha, prNumber, mergeMethod }) => {
        expect([prNumber, headSha, mergeMethod]).toEqual([2, item.headSha, 'squash']);
        git(remote, 'merge', '--squash', headSha);
        git(remote, 'commit', '-m', 'land');
      },
    });
    await queue.enqueue({ ...item, prNumber: 1, headSha: missing, reviewHeadSha: missing });
    await queue.enqueue(item);
    expect(await queue.drain()).toMatchObject([{ status: 'kicked', reason: 'fetch_failed' }, { status: 'landed' }]);
    expect(await queue.drain()).toEqual([]);
    expect(git(local, 'rev-parse', 'origin/main')).toBe(git(remote, 'rev-parse', 'main'));
    expectClean(local);
  }, 20_000);

  it('pauses before merging when Git refuses to remove a locked checkout', async () => {
    const dir = repo(), mergePr = vi.fn(options(dir).mergePr);
    let locked = '';
    const queue = new LanderQueue({
      repoPath: dir, mergePr,
      verify: async cwd => {
        git(dir, 'worktree', 'lock', cwd);
        locked = cwd;
        return { ok: true };
      },
    });
    await queue.enqueue(candidate(dir, 1));
    try {
      await expect(queue.drain()).rejects.toThrow(/locked/i);
      expect(mergePr).not.toHaveBeenCalled();
      expect(existsSync(locked)).toBe(true);
      expect((await queue.list())[0]?.status).toBe('queued');
    } finally {
      if (locked) {
        git(dir, 'worktree', 'unlock', locked);
        git(dir, 'worktree', 'remove', '--force', locked);
        rmSync(path.dirname(locked), { recursive: true, force: true });
      }
    }
    expectClean(dir);
  }, 15_000);

  it('rechecks the remainder after a refusal and stops on an uncertain outcome', async () => {
    const dir = repo(), checks: number[][] = [];
    const queue = new LanderQueue({
      repoPath: dir,
      verify: async (_cwd, batch) => {
        checks.push(batch.map(e => e.prNumber));
        return { ok: true };
      },
      mergePr: async ({ prNumber }) => {
        if (prNumber === 1) return { merged: false };
        throw new Error('unknown outcome');
      },
    });
    for (const n of [1, 2]) await queue.enqueue(candidate(dir, n));
    await expect(queue.drain()).rejects.toThrow('unknown outcome');
    expect(checks).toEqual([[1, 2], [2]]);
    expect(await queue.list()).toMatchObject([{ status: 'kicked', reason: 'merge_rejected' }, { status: 'merging' }]);
    await expect(queue.drain()).rejects.toThrow(/Check remote/);
    expectClean(dir);
  }, 15_000);

  it('isolates repositories under one home and cleans up after an infrastructure failure', async () => {
    const axHome = temp(), first = repo(), second = repo();
    const a = new LanderQueue({ ...options(first), axHome, verify: async () => { throw new Error('offline'); } });
    const b = new LanderQueue({ ...options(second), axHome });
    await a.enqueue(candidate(first, 1));
    await b.enqueue(candidate(second, 2));
    await expect(a.drain()).rejects.toThrow(/offline/);
    expect((await a.list()).map(e => [e.prNumber, e.status])).toEqual([[1, 'queued']]);
    expect((await b.list()).map(e => e.prNumber)).toEqual([2]);
    expectClean(first);
    expectClean(second);
  }, 15_000);
});

describe('Blind fan-out', () => {
  it('separates the reveal map and scrubs cross-quoted identities without changing source lines', async () => {
    const models = ['codex:gpt-6.3-astra', 'agy:claude-opus-5-5-high', 'opencode:opencode-go/glm-5.4', 'opencode:opencode-go/minimax-m4'];
    const variants = models.map((model, i) => ({
      sessionId: `studio:worker-${i}`, model, branch: `topic/variant-${i}`, worktreePath: `/work/checkout-${i}`, status: 'done' as const,
    }));
    const text = 'GLM 5.4 MiniMax M4 Opus 5.6 GPT-6.3 Astra OpenAI Anthropic gpt-6.3-astra claude-opus-5-5-high';
    const code = '+const octopus = maxAiTokens + cursor.offset;\n-  from: account.id,\n from: account.id\n+from: account.id';
    const compare: DevFanoutCompare = {
      group: { id: 'demo', title: 'demo', prompt: text, repoPath: '/work', status: 'ready', variants, createdAt: '', updatedAt: '' },
      variants: variants.map((variant, i) => ({
        variant,
        session: {
          id: variant.sessionId, source: 'studio', title: `[${variant.model}] result`, model: variant.model, repoName: 'test',
          repoPath: variant.worktreePath, status: 'idle', updatedAt: '', turnCount: 1,
          lastLine: `${text} ${models.join(' ')} ${variants[0]!.sessionId} ${encodeURIComponent(variants[1]!.branch)}`,
        },
        diff: {
          stat: variant.branch, truncated: false,
          files: [{ path: `${variant.worktreePath}/test.ts`, status: 'M', additions: i, deletions: 1 }],
          patch: `Author: Person ${i}\nCo-authored-by: teammate\n@@ -1 +1 @@\n${code}\n+// ${variant.model} ${variant.model.split(/[:/]/).at(-1)} ${variant.sessionId}`,
        },
      })),
    };
    const opts = { seed: 'test' };
    const { packet, revealMap } = buildBlindFanoutPacket(compare, opts);
    const visible = JSON.stringify(packet);
    expect(visible).not.toMatch(/codex|claude|agy|openai|anthropic|opencode|gpt|\bopus|astra|glm|minimax|5-5|high|5\.4|6\.3|5\.6|M4|worker-|studio:|variant-|checkout-|Person|teammate/i);
    expect(packet.variants.map(v => v.label)).toEqual(['Variant A', 'Variant B', 'Variant C', 'Variant D']);
    for (const v of packet.variants) {
      expect(v.patch).toContain(code);
      expect(revealMap[v.label]?.model).toBe(models[v.files[0]!.additions]);
    }
    const desk = { compare: async () => compare } as unknown as FanoutDesk;
    expect(await FanoutDesk.prototype.blindCompare.call(desk, 'demo', opts)).toEqual({ packet, revealMap });
  });
});

describe('Skill ablation', () => {
  const cases = DEFAULT_HARNESS_ABLATION_CASES;
  const off = () => ({ output: 'unknown', promptBytes: 10, latencyMs: 4, tokens: 2 });
  const answers: Record<string, string> = {
    'evidence-cross-check': 'unverified', 'blind-review-redaction': '+return 42;',
    'repro-only-blocking': 'advisory', 'exact-sha-review': 'reject',
  };
  const on = ({ id }: { id: string }) => ({ ...off(), output: answers[id]!, promptBytes: 15 });

  it('measures paired lift in both directions and flags regressions even at equal pass rates', () => {
    expect(cases.map(c => c.id)).toEqual(Object.keys(answers));
    const add = evaluateSkillAblation(cases, off, on);
    const remove = evaluateSkillAblation(cases, on, off, { withRule: 'baseline' });
    expect(add.delta).toEqual({ promptBytes: 20, latencyMs: 0, tokens: 0, passRate: 1 });
    expect(remove.regressions).toEqual(add.improvements);
    const neutral = evaluateSkillAblation(cases, off, () => ({ ...off(), promptBytes: 12 }));
    const mixed = evaluateSkillAblation(cases, t => t.id === cases[0]!.id ? on(t) : off(),
      t => t.id === cases[1]!.id ? on(t) : off());
    expect(recommendAblationCuts([add, remove, neutral, mixed]).map(r => [r.lift, r.bytesSaved, r.recommendation]))
      .toEqual([[1, 20, 'keep'], [1, 20, 'keep'], [0, 8, 'cut'], [0, 0, 'investigate']]);
  });

  it('rejects invalid observations or duplicate cases', () => {
    expect(() => evaluateSkillAblation(cases, off, () => ({ ...off(), tokens: NaN }))).toThrow(/metrics/);
    expect(() => evaluateSkillAblation([...cases, ...cases], off, off)).toThrow(/unique/);
  });
});

describe('Blind review text', () => {
  it('preserves four model catalogs in under 100ms', () => {
    // Include the long provider IDs even on CI hosts without an OpenCode installation.
    const models = devModels();
    const catalog = models.some(m => m.vendor === 'opencode') ? models : devModels(undefined, { installedAcp: ['opencode'] });
    const text = Array(4).fill(catalog.map(m => m.id).join('\n')).join('\n');
    const start = performance.now();
    const output = redactAuthorship(text);
    const elapsed = performance.now() - start;
    expect(output).toBe(text);
    expect(elapsed).toBeLessThan(100);
  });

  it('recognizes attribution before and after a model list while keeping requirements', () => {
    const id = 'opencode:opencode-go/deepseek-v4.1-flash';
    expect(redactAuthorship(`Keep ${id} in the catalog. Written by ${id}.`))
      .toBe(`Keep ${id} in the catalog. Written by [redacted].`);
    expect(redactAuthorship("Claude Opus 5.6 / GPT-6.3 Astra's code")).toBe("[redacted]'s code");
    expect(redactAuthorship('구현자는 Claude Opus (high). Codex가 작성한 코드.'))
      .toBe('구현자는 [redacted]. [redacted]가 작성한 코드.');
  });

  it('removes attribution, nested tags and worktree names but retains filenames and PR evidence', () => {
    const url = 'https://github.com/example/demo/pull/9';
    const clean = redactImplementerIdentity([
      'Claude Opus 5.6 / OpenAI Codex studio:worker-abcd session_abcdef123',
      '/repo/.ax-worktrees/impl-codex/src/claude.ts', url,
      'Co-Authored-By: Some Contributor', 'google_api_key google_cloud openai_client my_codex_worker claude_opus',
    ].join('\n'));
    expect(clean).toContain(url);
    expect(clean).toContain('src/claude.ts');
    expect(clean).toContain('google_api_key google_cloud openai_client my_codex_worker [redacted]');
    expect(clean).not.toMatch(/opus|5\.6|studio:|session_|worktrees|Contributor|OpenAI Codex/i);
    expect(blindTitle('[Phase 2 · Claude Opus (high)] Login (Codex (CLI))')).toBe('[Phase 2] Login');
    expect(blindSlug('rev-claude-opus-login', 'review')).toBe('rev-login');
    expect(blindSessionTitle('review_codex', 'Login [Claude (high)]')).toBe('[review] Login');
  });

  it('preserves model requirements and only matches PR as a whole word', () => {
    const spec = 'Add claude:opus to the catalog. Claude providers, Codex prompt, Gemini project, OpenAI profile, Claude PR_template.';
    expect(redactAuthorship(spec)).toBe(spec);
    expect(redactAuthorship('PR #12 by Claude Opus. Codex PR. Author: Gemini')).not.toMatch(/claude|opus|codex|gemini/i);
  });
});

function harness() {
  const axHome = temp(), repoPath = temp();
  mkdirSync(path.join(repoPath, '.latte'));
  writeFileSync(path.join(repoPath, '.latte/project-goals.md'), 'Maintain wire compatibility.');
  const forks: Parameters<DevRunner['fork']>[0][] = [];
  const runner = {
    deps: { axHome }, hostId: 'local',
    load: async () => ({ summary: { model: 'claude:opus', repoPath } }),
    liveTurn: () => undefined, changed: vi.fn(), findReusableChild: async () => undefined,
    fork: async (input: Parameters<DevRunner['fork']>[0]) => {
      forks.push(input);
      return { id: `studio:worker-${forks.length}` };
    },
    message: async () => undefined, subsessions: { enqueueWake: vi.fn() },
  } as unknown as DevRunner;
  const desk = new OrchestrationDesk(runner);
  const finish = async (n: number, text: string) => {
    expect(await desk.onChildTurnFinished(`studio:worker-${n}`, { ok: true, text })).toBe(true);
  };
  return { desk, runner, forks, finish };
}

describe('Review dispatch and roles', () => {
  it('recognizes explicit aliases, keeps existing inference and publishes both MCP schemas', () => {
    for (const role of ['formalize', 'formalizer']) expect(inferWorkerRole({ role, title: 'Review' })).toBe('formalize');
    for (const role of ['perf', 'perf-demon', 'perf_demon', 'benchmark']) expect(inferWorkerRole({ role })).toBe('perf');
    expect(inferWorkerRole({ role: 'worker', id: 'review' })).toBe('implement');
    expect(inferWorkerRole({ id: 'cross-review' })).toBe('review');
    expect(inferWorkerRole({ title: 'Write a benchmark' })).toBe('implement');
    expect(isReadOnlyRole('formalize')).toBe(true);
    expect(isReadOnlyRole('perf')).toBe(false);
    const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
    const response = execFileSync(process.execPath, [fileURLToPath(new URL('../src/dev-studio/agents/subsession-mcp.mjs', import.meta.url))], { input, timeout: 5000, encoding: 'utf8' });
    const tools = JSON.parse(response).result.tools;
    const props = (name: string) => tools.find((t: { name: string }) => t.name === name).inputSchema.properties;
    const roles = ['implement', 'review', 'formalize', 'perf'];
    expect(props('propose_subsession').role.enum).toEqual(roles);
    expect(props('orchestrate_plan').tasks.items.properties.role.enum).toEqual(roles);
    expect(props('orchestrate_plan')).toMatchObject({ blindReview: { type: 'boolean' }, maxReviewRounds: { type: 'number' } });
  });

  it('runs formalizers with read-only permissions even for follow-up turns', async () => {
    const userHome = temp(), repoPath = path.join(userHome, 'dev', 'sample');
    mkdirSync(repoPath, { recursive: true });
    const modes: string[] = [];
    const runner = new DevRunner({
      axHome: temp(), userHome, agents: false,
      invoke: async (_bin, args, opts) => {
        modes.push(args[args.indexOf('--permission-mode') + 1]!);
        const stdout = JSON.stringify({ type: 'result', subtype: 'success', result: 'Spec' }) + '\n';
        opts.onStdout?.(stdout);
        return { ok: true, stdout, stderr: '', code: 0 };
      },
    });
    try {
      const session = await runner.create({ repoPath, prompt: 'Specify', workerRole: 'formalize', models: ['claude:opus'] });
      await runner.idle();
      await runner.send({ sessionId: session.id, prompt: 'Refine' });
      await runner.idle();
      expect(modes).toEqual(['default', 'default']);
    } finally {
      await runner.close();
    }
  });

  it('dispatches specs and performance work, then a blind cross-family reviewer with the spec intact', async () => {
    const { desk, forks, finish } = harness();
    const perf: TaskSpecInput = { id: 'impl-claude', title: 'Optimize [Claude Opus]', brief: 'Measure', role: 'perf', worktree: false };
    await expect(desk.createRun('owner', { objective: 'Optimize', tasks: [perf] })).rejects.toThrow(/cross-vendor/);
    await desk.handleTool('owner', 'orchestrate_plan', {
      objective: 'Tune lookup (Claude Opus)',
      tasks: [
        { id: 'spec', title: 'Spec', role: 'formalize', brief: 'Specify', worktree: false },
        { ...perf, deps: ['spec'], branch: 'impl/claude-lookup' },
        { id: 'review-claude', role: 'review', title: 'Review [Claude Opus (high)]', feature: 'lookup-claude',
          deps: ['spec', perf.id], ai: 'claude:opus', brief: 'Check the PR by Claude against the spec.', branch: 'review/claude-lookup' },
      ],
    });
    expect(forks[0]?.prompt).toContain(FORMALIZER_CONTRACT);
    expect(forks[0]?.prompt).toContain('Maintain wire compatibility.');
    await finish(1, 'Author: Claude Opus\nSpec\nSupport Gemini providers.\nAcceptance Criteria\n' + 'line\n'.repeat(120) + 'Check Gemini profile.');
    expect(forks[1]?.prompt).toContain(PERF_DEMON_CONTRACT);
    expect(forks[1]?.prompt).not.toContain('Maintain wire compatibility.');
    await finish(2, 'Claude Opus studio:worker-2 verified. https://github.com/example/demo/pull/2');
    const review = forks[2]!;
    expect(modelFamily(review.model!)).not.toBe(modelFamily(forks[1]!.model!));
    expect(review.prompt).toContain('Maintain wire compatibility.');
    expect(review.prompt).toContain('Support Gemini providers.\nAcceptance Criteria');
    expect(review.prompt).toContain('Check Gemini profile.');
    expect(review.prompt).toContain('https://github.com/example/demo/pull/2');
    expect(review.prompt).toContain('Blind cross-review');
    expect(review.prompt).not.toMatch(/claude|opus|studio:|worker-2/i);
    expect(review.title).toBe('[review] Review');
    expect(review.branch).toBeUndefined();
    expect(review.feature).toBe('lookup');
    expect(review.withContext).toBe(false);
    await finish(3, 'VERDICT: PASS');
    expect(desk.listRuns()[0]?.status).toBe('completed');
  });

  it('forwards opt-out and numeric limits through MCP', async () => {
    const { desk, forks, finish } = harness();
    await desk.handleTool('owner', 'orchestrate_plan', {
      objective: 'Check', blindReview: false, maxReviewRounds: 4,
      tasks: [
        { id: 'impl', title: 'Build', brief: 'Implement', worktree: false },
        { id: 'review', title: 'Review', brief: 'Check', role: 'review', deps: ['impl'], worktree: false },
      ],
    });
    await finish(1, 'Implemented by Claude');
    expect(forks[1]?.prompt).toContain('session=studio:worker-1');
    expect(forks[1]?.prompt).toContain('Implemented by Claude');
    expect(desk.listRuns()[0]).toMatchObject({ blindReview: false, maxReviewRounds: 4 });
  });

  it('resets the review cap after PASS for successive PRs on one feature', async () => {
    const { desk, forks, finish } = harness();
    const review = (pr: number) => desk.createRun('owner', {
      objective: 'Check auth',
      tasks: [{ id: 'review', title: 'Review', brief: `Check https://github.com/example/demo/pull/${pr}`,
        feature: 'auth', worktree: false }],
    });
    await review(11);
    await finish(1, 'VERDICT: PASS');
    await review(12);
    await finish(2, 'VERDICT: PASS');
    expect((await review(13)).tasks[0]).toMatchObject({ status: 'dispatched', reviewRound: 1 });
    expect(forks).toHaveLength(3);
    await finish(3, 'VERDICT: BLOCK');
    expect((await review(13)).tasks[0]?.reviewRound).toBe(2);
    await finish(4, 'VERDICT: BLOCK');
    expect((await review(13)).tasks[0]?.status).toBe('blocked');
    expect(forks).toHaveLength(4);
  });

  it('counts feature rounds across restart, escalates at the cap, blocks excess and allows an override', async () => {
    const { desk, forks, finish, runner } = harness();
    const input = { objective: 'Check', tasks: [{ id: 'review', title: 'Review', brief: 'Check', feature: 'lookup', worktree: false }] };
    await desk.createRun('owner', input);
    await finish(1, 'VERDICT: BLOCK');
    expect(formatAggregationReport(desk.listRuns()[0]!)).not.toMatch(/round cap reached/i);
    const resumed = new OrchestrationDesk(runner);
    expect((await resumed.createRun('owner', input)).tasks[0]?.reviewRound).toBe(2);
    await resumed.onChildTurnFinished('studio:worker-2', { ok: true, text: 'QUALITY_VERDICT: BLOCK\nVERDICT: PASS' });
    const second = resumed.listRuns()[1]!;
    expect(formatAggregationReport(second)).toMatch(/round cap reached.*ask_owner/i);
    expect(formatOwnerRunSummary(second)).toContain('오너 결정');
    expect((await resumed.createRun('owner', input)).tasks[0]).toMatchObject({ status: 'blocked', reviewRound: 3 });
    expect(forks).toHaveLength(2);
    await resumed.createRun('owner', { ...input, maxReviewRounds: 3 });
    await resumed.onChildTurnFinished('studio:worker-3', { ok: true, text: 'VERDICT: PASS' });
    expect(formatAggregationReport(resumed.listRuns()[3]!)).not.toMatch(/round cap reached/i);
    expect((await resumed.createRun('other', input)).tasks[0]?.reviewRound).toBe(1);
  });

  it('groups by PR URL when no feature was supplied, clamping invalid or extreme limits', async () => {
    expect(REVIEW_ROUND_CAP).toBe(2);
    expect([NaN, 0, -4, Infinity, 3.6, 99].map(maxReviewRounds => reviewRoundCap({ maxReviewRounds }))).toEqual([2, 1, 1, 2, 4, 10]);
    const { desk, forks } = harness();
    const tasks = [1, 1, 2].map((n, i) => ({
      id: `review-${i}`, brief: `Review https://github.com/example/demo/pull/${n}`, title: 'Review', worktree: false,
    }));
    const run = await desk.createRun('owner', { objective: 'Check', tasks, maxReviewRounds: 1 });
    expect(run.tasks.map(t => t.status)).toEqual(['dispatched', 'blocked', 'dispatched']);
    expect(forks).toHaveLength(2);
  });
});
