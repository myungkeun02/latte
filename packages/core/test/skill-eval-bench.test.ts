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
  });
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
});
