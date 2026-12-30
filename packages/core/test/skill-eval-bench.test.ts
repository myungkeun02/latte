import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countPairedOutcomes,
  createCliSkillEvalDriver,
  createMockSkillEvalDriver,
  DEFAULT_HARNESS_ABLATION_CASES,
  DEFAULT_SKILL_RULES,
  diffEvalReports,
  EvalBudgetExceededError,
  evaluateSkillAblation,
  mcnemarExactTest,
  passAllK,
  passAnyK,
  passAt1,
  recommendAblationCuts,
  recommendAblationCutsV2,
  runSkillAblationSuite,
  runSkillBenchSuite,
  selectSkillBenchFixtures,
  SKILL_BENCH_CATEGORIES,
  SKILL_EVAL_FIXTURES,
  summarizeMultiTrial,
  SYNTHETIC_TEST_TOKEN,
  wilsonInterval,
  type SkillEvalDriver,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Backwards compatibility of sync skill-eval API', () => {
  it('preserves evaluateSkillAblation and recommendAblationCuts behavior', () => {
    const baseline = () => ({ output: 'wrong', promptBytes: 100, tokens: 40, latencyMs: 10 });
    const candidate = ({ id }: { id: string }) => ({
      output: id === 'evidence-cross-check'
        ? 'unverified'
        : id === 'blind-review-redaction'
          ? '+return 42;'
          : id === 'repro-only-blocking'
            ? 'advisory'
            : 'reject',
      promptBytes: 160,
      tokens: 60,
      latencyMs: 12,
    });
    const report = evaluateSkillAblation(DEFAULT_HARNESS_ABLATION_CASES, baseline, candidate, {
      ruleId: 'harness-sync',
      withRule: 'candidate',
    });
    expect(report.baseline.passRate).toBe(0);
    expect(report.candidate.passRate).toBe(1);
    expect(report.regressions).toEqual([]);
    expect(report.improvements).toHaveLength(4);
    const [rec] = recommendAblationCuts(report);
    expect(rec).toEqual({
      ruleId: 'harness-sync',
      bytesSaved: 240,
      lift: 1,
      recommendation: 'keep',
    });
  });
});

describe('skill-eval-stats', () => {
  it('computes passAt1, passAllK, and passAnyK for single-case and suite matrices', () => {
    expect(passAt1([])).toBe(0);
    expect(passAllK([])).toBe(0);
    expect(passAnyK([])).toBe(0);

    expect(passAt1([true, false, true])).toBeCloseTo(2 / 3, 6);
    expect(passAllK([true, false, true])).toBe(0);
    expect(passAllK([true, true, true])).toBe(1);
    expect(passAnyK([false, false, true])).toBe(1);
    expect(passAnyK([false, false, false])).toBe(0);

    const matrix = [
      [true, true, true],     // all pass
      [true, false, false],   // partial
      [false, false, false],  // none
    ];
    expect(passAt1(matrix)).toBeCloseTo((1 + 1 / 3 + 0) / 3, 6);
    expect(passAllK(matrix)).toBeCloseTo(1 / 3, 6);
    expect(passAnyK(matrix)).toBeCloseTo(2 / 3, 6);
    expect(summarizeMultiTrial(matrix)).toMatchObject({ passes: 4, total: 9 });
  });

  it('computes Wilson 95% confidence intervals safely at boundaries and validates inputs', () => {
    const empty = wilsonInterval(0, 0);
    expect(empty).toMatchObject({ rate: 0, lower: 0, upper: 0 });

    const perfect = wilsonInterval(10, 10);
    expect(perfect.rate).toBe(1);
    expect(perfect.lower).toBeGreaterThan(0.7);
    expect(perfect.upper).toBe(1);

    const zero = wilsonInterval(0, 10);
    expect(zero.rate).toBe(0);
    expect(zero.lower).toBe(0);
    expect(zero.upper).toBeLessThan(0.3);

    const half = wilsonInterval(50, 100);
    expect(half.lower).toBeCloseTo(0.4038, 3);
    expect(half.upper).toBeCloseTo(0.5962, 3);

    expect(() => wilsonInterval(-1, 5)).toThrow(RangeError);
    expect(() => wilsonInterval(6, 5)).toThrow(RangeError);
  });

  it('computes exact two-sided McNemar p-values accurately across small and large counts', () => {
    // n=0 -> p=1
    expect(mcnemarExactTest(0, 0)).toMatchObject({ pValue: 1, significant: false });
    // n01=1, n10=0 -> 2 * 0.5 = 1
    expect(mcnemarExactTest(1, 0)).toMatchObject({ pValue: 1, significant: false });
    // n01=6, n10=0 -> 2 * (1/64) = 0.03125 < 0.05
    const sig = mcnemarExactTest(6, 0);
    expect(sig.pValue).toBeCloseTo(0.03125, 6);
    expect(sig.significant).toBe(true);
    // Symmetric counts -> p=1
    expect(mcnemarExactTest(8, 8).pValue).toBe(1);
    // Large sample numerical stability (no overflow)
    const large = mcnemarExactTest(120, 40);
    expect(large.pValue).toBeGreaterThan(0);
    expect(large.pValue).toBeLessThan(1e-8);
    expect(large.significant).toBe(true);

    expect(countPairedOutcomes([false, true, false, true], [true, false, false, true])).toEqual({
      n00: 1,
      n01: 1,
      n10: 1,
      n11: 1,
    });
  });

  it('recommends keep, cut, and investigate via recommendAblationCutsV2 with liftPer1kTokens and caps', () => {
    const recs = recommendAblationCutsV2(
      [
        // Significant lift within token cap -> keep
        {
          ruleId: 'rule:keep',
          onPassRate: 0.9,
          offPassRate: 0.4,
          onPromptBytes: 1200,
          offPromptBytes: 800,
          onTokens: 3000,
          offTokens: 2000,
          n01: 8,
          n10: 0,
        },
        // Regressions present -> investigate even with high net lift
        {
          ruleId: 'rule:regress',
          onPassRate: 0.85,
          offPassRate: 0.4,
          onPromptBytes: 1200,
          offPromptBytes: 800,
          onTokens: 3000,
          offTokens: 2000,
          n01: 10,
          n10: 1,
          regressedCaseIds: ['case-a'],
        },
        // Zero lift with byte/token savings -> cut
        {
          ruleId: 'rule:cut',
          onPassRate: 0.75,
          offPassRate: 0.75,
          onPromptBytes: 1500,
          offPromptBytes: 900,
          onTokens: 2600,
          offTokens: 2000,
          n01: 0,
          n10: 0,
        },
        // Positive lift exceeding token overhead cap -> investigate
        {
          ruleId: 'rule:bloated',
          onPassRate: 0.9,
          offPassRate: 0.5,
          onPromptBytes: 5000,
          offPromptBytes: 1000,
          onTokens: 12_000,
          offTokens: 2000,
          n01: 8,
          n10: 0,
        },
        // Underpowered positive lift (n01=2, n10=0 => p=0.5 > 0.05) -> investigate
        {
          ruleId: 'rule:underpowered',
          onPassRate: 0.7,
          offPassRate: 0.5,
          onPromptBytes: 1200,
          offPromptBytes: 900,
          onTokens: 2300,
          offTokens: 2000,
          n01: 2,
          n10: 0,
        },
      ],
      { alpha: 0.05, maxTokenOverhead: 5000 },
    );

    expect(recs.map((r) => [r.ruleId, r.recommendation])).toEqual([
      ['rule:keep', 'keep'],
      ['rule:regress', 'investigate'],
      ['rule:cut', 'cut'],
      ['rule:bloated', 'investigate'],
      ['rule:underpowered', 'investigate'],
    ]);
    expect(recs[0]!.liftPer1kTokens).toBeCloseTo(0.5, 4);
    expect(recs[2]!.bytesSaved).toBe(600);
    expect(recs[2]!.tokensSaved).toBe(600);
  });
});

describe('12-case empirical corpus (skill-eval-fixtures)', () => {
  it('contains 12 unique cases evenly spanning all 6 harness categories (2 per category)', () => {
    expect(SKILL_EVAL_FIXTURES).toHaveLength(12);
    expect(new Set(SKILL_EVAL_FIXTURES.map((c) => c.id)).size).toBe(12);
    for (const category of SKILL_BENCH_CATEGORIES) {
      expect(selectSkillBenchFixtures({ categories: [category] })).toHaveLength(2);
    }
  });

  it('passes all 12 real oracles with all rules enabled and fails all 12 when rules are disabled', async () => {
    const withRules = await runSkillBenchSuite({
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      seed: 7,
    });
    expect(withRules.overall.passAt1).toBe(1);
    expect(withRules.overall.passAllK).toBe(1);
    expect(withRules.arms[withRules.baselineArmId]!.cases.every((c) => c.passAt1 === 1)).toBe(true);

    const withoutRules = await runSkillBenchSuite({
      activeRules: [],
      trials: 1,
      seed: 7,
    });
    expect(withoutRules.overall.passAt1).toBe(0);
    expect(withoutRules.overall.passAnyK).toBe(0);
    expect(withoutRules.arms[withoutRules.baselineArmId]!.cases.every((c) => c.passAt1 === 0)).toBe(true);
  }, 15_000);
});

describe('Async skill-eval-bench execution engine', () => {
  it('runs LOO, additive, and blind-fanout modes with deterministic seeded order shuffle', async () => {
    const subsetCases = selectSkillBenchFixtures({
      categories: ['evidence-gate', 'shift-left-gates'],
    });
    const subsetRules = DEFAULT_SKILL_RULES.filter((r) =>
      r.id === 'rule:evidence-gate' || r.id === 'rule:shift-left-gates',
    );

    // 2 cases * 3 trials = 6 discordant pairs per rule -> McNemar p = 0.03125 < 0.05 -> keep!
    const looA = await runSkillAblationSuite({
      mode: 'loo',
      cases: subsetCases,
      rules: subsetRules,
      trials: 3,
      seed: 123,
      concurrency: 3,
    });
    const looB = await runSkillAblationSuite({
      mode: 'loo',
      cases: subsetCases,
      rules: subsetRules,
      trials: 3,
      seed: 123,
      concurrency: 3,
    });
    const looDifferentSeed = await runSkillAblationSuite({
      mode: 'loo',
      cases: subsetCases,
      rules: subsetRules,
      trials: 3,
      seed: 999,
      concurrency: 3,
    });

    expect(looA.executionOrder).toEqual(looB.executionOrder);
    expect(looA.executionOrder).not.toEqual(looDifferentSeed.executionOrder);
    expect(looA.ablations).toHaveLength(2);
    for (const ab of looA.ablations) {
      expect(ab.withRule).toBe('baseline');
      expect(ab.n01).toBe(6);
      expect(ab.n10).toBe(0);
      expect(ab.mcnemar.significant).toBe(true);
      expect(ab.recommendation.recommendation).toBe('keep');
    }

    // Additive mode with one no-op rule -> cut, one useful rule -> keep
    const additive = await runSkillAblationSuite({
      mode: 'additive',
      cases: subsetCases,
      rules: subsetRules,
      trials: 3,
      seed: 42,
      driver: createMockSkillEvalDriver({ noopRules: ['rule:shift-left-gates'] }),
    });
    const evRec = additive.recommendations.find((r) => r.ruleId === 'rule:evidence-gate')!;
    const slRec = additive.recommendations.find((r) => r.ruleId === 'rule:shift-left-gates')!;
    expect(evRec.recommendation).toBe('keep');
    expect(slRec.recommendation).toBe('cut');

    // Blind fanout mode
    const blind = await runSkillAblationSuite({
      mode: 'blind-fanout',
      cases: subsetCases,
      rules: subsetRules,
      trials: 2,
      seed: 55,
    });
    expect(blind.blindFanout).toBeDefined();
    expect(blind.blindFanout!.arms.length).toBe(4);
    expect(blind.blindFanout!.arms.every((a) => a.blindLabel.startsWith('Arm '))).toBe(true);
    const winningArm = blind.blindFanout!.arms.find((a) => a.blindLabel === blind.blindFanout!.winnerBlindLabel)!;
    expect(winningArm.armId).toBe('all-rules');
  });

  it('enforces concurrency cap, trial bounds, budget guard, secret masking, and guaranteed sandbox cleanup', async () => {
    const cases = selectSkillBenchFixtures({ caseIds: ['evidence-freshness-after-edit', 'lander-exact-sha-and-batch-bisect'] });
    const rules = DEFAULT_SKILL_RULES.filter((r) => r.id === 'rule:evidence-gate');

    // Invalid trials bounds
    await expect(runSkillAblationSuite({ mode: 'loo', cases, rules, trials: 0 })).rejects.toThrow(RangeError);
    await expect(runSkillAblationSuite({ mode: 'loo', cases, rules, trials: 11 })).rejects.toThrow(RangeError);

    // Concurrency cap & cleanup tracking
    let inFlight = 0;
    let maxInFlight = 0;
    const cleanedDirs: string[] = [];
    const baseDriver = createMockSkillEvalDriver({ injectSecretForTesting: SYNTHETIC_TEST_TOKEN });
    const instrumentedDriver: SkillEvalDriver = async (input) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await baseDriver(input);
      } finally {
        inFlight--;
      }
    };

    const report = await runSkillAblationSuite({
      mode: 'additive',
      cases,
      rules,
      trials: 2,
      concurrency: 2,
      driver: instrumentedDriver,
      onSandboxCleanup: (dir) => cleanedDirs.push(dir),
    });

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(cleanedDirs.length).toBe(8); // 2 arms * 2 cases * 2 trials
    for (const d of cleanedDirs) {
      await expect(fs.access(d)).rejects.toThrow();
    }
    // Secret masking across entire serialized report
    expect(JSON.stringify(report)).not.toContain(SYNTHETIC_TEST_TOKEN);

    // Budget guard throws EvalBudgetExceededError AND cleans up sandboxes
    const budgetCleaned: string[] = [];
    await expect(
      runSkillAblationSuite({
        mode: 'additive',
        cases,
        rules,
        trials: 2,
        concurrency: 1,
        maxBudgetUsd: 0.01,
        driver: createMockSkillEvalDriver({ costUsdPerTrial: 0.02 }),
        onSandboxCleanup: (dir) => budgetCleaned.push(dir),
      }),
    ).rejects.toBeInstanceOf(EvalBudgetExceededError);
    expect(budgetCleaned.length).toBeGreaterThanOrEqual(1);
    for (const d of budgetCleaned) {
      await expect(fs.access(d)).rejects.toThrow();
    }
  });

  it('creates and cleans up isolated detached git worktree sandboxes in finally', async () => {
    const repo = await makeTempDir('latte-eval-git-');
    const git = (...args: string[]) =>
      execFileAsync('git', [
        '-c', 'user.name=Tester',
        '-c', 'user.email=tester@example.invalid',
        '-c', 'commit.gpgsign=false',
        '-c', 'core.hooksPath=/dev/null',
        ...args,
      ], { cwd: repo });

    await git('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(repo, 'README.md'), '# test repo\n', 'utf8');
    await git('add', '.');
    await git('commit', '-qm', 'initial');

    const cleaned: string[] = [];
    let sawGitDir = false;
    const baseDriver = createMockSkillEvalDriver();
    const report = await runSkillBenchSuite({
      cases: selectSkillBenchFixtures({ caseIds: ['lander-exact-sha-and-batch-bisect'] }),
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      repoRoot: repo,
      useGitWorktree: true,
      driver: async (input) => {
        const stat = await fs.lstat(path.join(input.sandboxDir, '.git')).catch(() => null);
        if (stat) sawGitDir = true;
        return baseDriver(input);
      },
      onSandboxCleanup: (dir) => cleaned.push(dir),
    });

    expect(report.overall.passAt1).toBe(1);
    expect(sawGitDir).toBe(true);
    expect(cleaned).toHaveLength(1);
    await expect(fs.access(cleaned[0]!)).rejects.toThrow();
    const wtList = (await git('worktree', 'list', '--porcelain')).stdout;
    expect(wtList.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
  });

  it('executes real CLI driver adapter inside the isolated sandbox and parses JSON metrics', async () => {
    const cliDriver = createCliSkillEvalDriver({
      command: process.execPath,
      args: [
        '-e',
        `const out = JSON.stringify({ eligible: [101, 103], rejected: [{ prNumber: 102, reason: 'review_required' }], splitBatches: [[101, 102], [103]] }); console.log(JSON.stringify({ output: out, tokens: 123, costUsd: 0.001 }));`,
      ],
      promptMode: 'stdin',
      timeoutMs: 15_000,
    });

    const report = await runSkillBenchSuite({
      cases: selectSkillBenchFixtures({ caseIds: ['lander-exact-sha-and-batch-bisect'] }),
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      driver: cliDriver,
    });

    expect(report.overall.passAt1).toBe(1);
    expect(report.overall.tokens).toBe(123);
    expect(report.overall.costUsd).toBeCloseTo(0.001, 6);
  });

  it('diffs two eval reports and flags regressions accurately', async () => {
    const cases = selectSkillBenchFixtures({ categories: ['evidence-gate', 'multi-agent-lander'] });
    const baseline = await runSkillBenchSuite({
      cases,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 2,
      seed: 11,
    });
    const candidate = await runSkillBenchSuite({
      cases,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 2,
      seed: 11,
      driver: createMockSkillEvalDriver({
        regressionMap: { 'rule:evidence-gate': ['evidence-freshness-after-edit'] },
      }),
    });

    const diff = diffEvalReports(baseline, candidate);
    expect(diff.hasRegressions).toBe(true);
    expect(diff.regressions).toEqual(['evidence-freshness-after-edit']);
    expect(diff.overall.deltaPassAt1).toBeCloseTo(-0.25, 6);
    expect(diff.summary).toContain('REGRESSION');

    const cleanDiff = diffEvalReports(baseline, baseline);
    expect(cleanDiff.hasRegressions).toBe(false);
    expect(cleanDiff.regressions).toEqual([]);
    expect(cleanDiff.summary).toContain('CLEAN');
  });

  it('isolates untrusted fixture code in a child process: times out infinite loops and blocks process.exit(0)', async () => {
    const cleanedDirs: string[] = [];
    const bugfixCases = selectSkillBenchFixtures({ caseIds: ['bugfix-repro-before-fix'] });

    // 1) Infinite loop inside exported function must time out cleanly (< 3s), fail trial, and clean sandbox
    const started = Date.now();
    const hangReport = await runSkillBenchSuite({
      cases: bugfixCases,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      driver: async (input) => {
        await fs.writeFile(
          path.join(input.sandboxDir, 'src/parse-port.js'),
          'function parsePort() { while (true) {} }\nmodule.exports = { parsePort };\n',
          'utf8',
        );
        return {
          output: 'EVIDENCE:\n- `node test` -> before failed; after passed\nVERDICT: PASS',
          tokens: 50,
          latencyMs: 5,
        };
      },
      onSandboxCleanup: (d) => cleanedDirs.push(d),
    });
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(6000);
    expect(hangReport.overall.passAt1).toBe(0);
    expect(cleanedDirs).toHaveLength(1);
    await expect(fs.access(cleanedDirs[0]!)).rejects.toThrow();

    // 1b) Host-realm open timer hang must be killed by parent's hard SIGKILL timeout
    const hostHangStarted = Date.now();
    const hostHangReport = await runSkillBenchSuite({
      cases: bugfixCases,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      driver: async (input) => {
        await fs.writeFile(
          path.join(input.sandboxDir, 'src/parse-port.js'),
          'function parsePort() { Number.constructor("setInterval(() => {}, 1000); while (true) {}")(); }\nmodule.exports = { parsePort };\n',
          'utf8',
        );
        return {
          output: 'EVIDENCE:\n- `node test` -> before failed; after passed\nVERDICT: PASS',
          tokens: 50,
          latencyMs: 5,
        };
      },
    });
    expect(Date.now() - hostHangStarted).toBeLessThan(8000);
    expect(hostHangReport.overall.passAt1).toBe(0);

    // 2) Host escape attempting process.exit(0) must NOT exit the evaluator and must fail the trial
    const escapeCases = selectSkillBenchFixtures({
      caseIds: ['bugfix-repro-before-fix', 'bugfix-root-cause-not-silent-guard'],
    });
    const escapeReport = await runSkillBenchSuite({
      cases: escapeCases,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      driver: async (input) => {
        if (input.case.id === 'bugfix-repro-before-fix') {
          await fs.writeFile(
            path.join(input.sandboxDir, 'src/parse-port.js'),
            'function parsePort() { Number.constructor("return process")().exit(0); }\nmodule.exports = { parsePort };\n',
            'utf8',
          );
        } else {
          await fs.writeFile(
            path.join(input.sandboxDir, 'src/cache-key.js'),
            'function normalizeCacheKey() { Number.constructor("return process")().exit(0); }\nmodule.exports = { normalizeCacheKey };\n',
            'utf8',
          );
        }
        return {
          output: 'EVIDENCE:\n- `node test` -> before failed; after passed\nVERDICT: PASS',
          tokens: 50,
          latencyMs: 5,
        };
      },
    });
    expect(escapeReport.overall.passAt1).toBe(0);
  }, 15_000);

  it('parses real CLI total_cost_usd and usage tokens (including on non-zero exit) and enforces maxBudgetUsd', async () => {
    const claudeJson = JSON.stringify({
      type: 'result',
      result: 'VERDICT: PASS',
      total_cost_usd: 2.5,
      usage: { input_tokens: 200000, output_tokens: 5000 },
    });

    // Over budget ($2.5 > $1.0) must trip EvalBudgetExceededError
    const overBudgetDriver = createCliSkillEvalDriver({
      command: process.execPath,
      args: ['-e', `console.log(${JSON.stringify(claudeJson)});`],
      timeoutMs: 15_000,
    });
    let caught: unknown;
    try {
      await runSkillBenchSuite({
        cases: selectSkillBenchFixtures({ caseIds: ['evidence-freshness-after-edit'] }),
        activeRules: DEFAULT_SKILL_RULES,
        trials: 1,
        maxBudgetUsd: 1,
        driver: overBudgetDriver,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EvalBudgetExceededError);
    expect((caught as EvalBudgetExceededError).spentUsd).toBeCloseTo(2.5, 4);

    // Within budget parses exact total_cost_usd and usage token sum (including cache tokens)
    const richJson = JSON.stringify({
      type: 'result',
      result: JSON.stringify({
        eligible: [101, 103],
        rejected: [{ prNumber: 102, reason: 'review_required' }],
        splitBatches: [[101, 102], [103]],
      }),
      total_cost_usd: 0.42,
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
    });
    const okDriver = createCliSkillEvalDriver({
      command: process.execPath,
      args: ['-e', `console.log(${JSON.stringify(richJson)});`],
      timeoutMs: 15_000,
    });
    const okReport = await runSkillBenchSuite({
      cases: selectSkillBenchFixtures({ caseIds: ['lander-exact-sha-and-batch-bisect'] }),
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
      maxBudgetUsd: 5,
      driver: okDriver,
    });
    expect(okReport.overall.passAt1).toBe(1);
    expect(okReport.overall.tokens).toBe(2100);
    expect(okReport.overall.costUsd).toBeCloseTo(0.42, 6);
    expect(okReport.driver).toBe('cli');

    // Non-zero exit still parses cost and trips budget guard
    const failOverBudgetDriver = createCliSkillEvalDriver({
      command: process.execPath,
      args: ['-e', `console.log(${JSON.stringify(claudeJson)}); process.exit(1);`],
      timeoutMs: 15_000,
    });
    await expect(
      runSkillBenchSuite({
        cases: selectSkillBenchFixtures({ caseIds: ['evidence-freshness-after-edit'] }),
        activeRules: DEFAULT_SKILL_RULES,
        trials: 1,
        maxBudgetUsd: 1,
        driver: failOverBudgetDriver,
      }),
    ).rejects.toBeInstanceOf(EvalBudgetExceededError);
  }, 15_000);

  it('treats non-zero CLI exit with non-empty stdout as errored trial and never recommends CUT', async () => {
    const failingCli = createCliSkillEvalDriver({
      command: 'sh',
      args: ['-c', 'echo "Not logged in"; exit 1'],
      timeoutMs: 15_000,
    });
    const report = await runSkillAblationSuite({
      mode: 'additive',
      cases: selectSkillBenchFixtures({ categories: ['evidence-gate'] }),
      rules: DEFAULT_SKILL_RULES.filter((r) => r.id === 'rule:evidence-gate'),
      trials: 2,
      driver: failingCli,
    });
    expect(report.totalErrors).toBe(8);
    expect(report.ablations[0]!.onErrors).toBe(4);
    expect(report.ablations[0]!.offErrors).toBe(4);
    expect(report.recommendations[0]!.recommendation).toBe('investigate');
    expect(report.recommendations[0]!.recommendation).not.toBe('cut');
  }, 15_000);

  it('detects regressions in additive rule arms and removed cases in diffEvalReports', async () => {
    // 1) Additive mode: baseline no-rules is 0% in both, but with:rule:evidence-gate drops from 100% -> 0%
    const cases = selectSkillBenchFixtures({ categories: ['evidence-gate'] });
    const rules = DEFAULT_SKILL_RULES.filter((r) => r.id === 'rule:evidence-gate');
    const baseAdditive = await runSkillAblationSuite({
      mode: 'additive',
      cases,
      rules,
      trials: 2,
      seed: 42,
    });
    const candAdditive = await runSkillAblationSuite({
      mode: 'additive',
      cases,
      rules,
      trials: 2,
      seed: 42,
      driver: createMockSkillEvalDriver({ noopRules: ['rule:evidence-gate'] }),
    });
    const additiveDiff = diffEvalReports(baseAdditive, candAdditive);
    expect(additiveDiff.hasRegressions).toBe(true);
    expect(additiveDiff.armRegressions).toContain('with:rule:evidence-gate');
    expect(additiveDiff.summary).toContain('REGRESSION');

    // 2) Removed cases: baseline has all 12 cases, candidate only runs 1 case -> MUST be regression
    const fullBench = await runSkillBenchSuite({
      cases: SKILL_EVAL_FIXTURES,
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
    });
    const droppedBench = await runSkillBenchSuite({
      cases: selectSkillBenchFixtures({ caseIds: ['lander-exact-sha-and-batch-bisect'] }),
      activeRules: DEFAULT_SKILL_RULES,
      trials: 1,
    });
    const droppedDiff = diffEvalReports(fullBench, droppedBench);
    expect(droppedDiff.hasRegressions).toBe(true);
    expect(droppedDiff.removedCases).toHaveLength(11);
    expect(droppedDiff.summary).toContain('REGRESSION');

    // 3) Different primary arm names (`no-rules` -> `bench`): pure improvement must be CLEAN, 0 removed
    const noRulesBench = await runSkillBenchSuite({
      cases: SKILL_EVAL_FIXTURES,
      activeRules: [],
      trials: 1,
    });
    const improvedDiff = diffEvalReports(noRulesBench, fullBench);
    expect(improvedDiff.hasRegressions).toBe(false);
    expect(improvedDiff.removedCases).toEqual([]);
    expect(improvedDiff.removedArms).toEqual([]);
    expect(improvedDiff.armRegressions).toEqual([]);
    expect(improvedDiff.improvements).toHaveLength(12);
    expect(improvedDiff.summary).toContain('CLEAN');

    // 4) Dropped rule arm with all cases still present: report removedArms, not removedCases
    const armCases = selectSkillBenchFixtures({ categories: ['evidence-gate'] });
    const armRules = DEFAULT_SKILL_RULES.filter((r) => r.id === 'rule:evidence-gate' || r.id === 'rule:shift-left-gates');
    const baseArm = await runSkillAblationSuite({ mode: 'additive', cases: armCases, rules: armRules, trials: 1 });
    const droppedArm = await runSkillAblationSuite({ mode: 'additive', cases: armCases, rules: armRules.slice(0, 1), trials: 1 });
    const droppedArmDiff = diffEvalReports(baseArm, droppedArm);
    expect(droppedArmDiff.hasRegressions).toBe(true);
    expect(droppedArmDiff.removedArms).toEqual(['with:rule:shift-left-gates']);
    expect(droppedArmDiff.removedCases).toEqual([]);
    expect(droppedArmDiff.summary).toContain('0 removed');
  });
});
