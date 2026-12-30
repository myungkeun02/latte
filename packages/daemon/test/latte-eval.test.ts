import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSkillEvalDriver, SYNTHETIC_TEST_TOKEN } from '@ax-devstudio/core';
import { createCli } from '../src/cli.js';
import { runLatteEvalAblation, runLatteEvalBench, runLatteEvalDiff } from '../src/latte-eval.js';

const execFileAsync = promisify(execFile);
const pkgRoot = fileURLToPath(new URL('../', import.meta.url));
const originalExitCode = process.exitCode;
let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'latte-eval-cli-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  await fs.rm(dir, { recursive: true, force: true });
});

async function runCliInProcess(...args: string[]) {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
  process.exitCode = 0;
  await createCli().parseAsync(['node', 'latte', ...args]);
  logSpy.mockRestore();
  errSpy.mockRestore();
  return { code: process.exitCode, stdout: logs.join('\n'), stderr: errs.join('\n') };
}

describe('latte eval CLI (ablation, bench, diff)', () => {
  it('runs latte eval ablation (loo, additive, blind-fanout) and writes mode 0600 secret-masked JSON artifact', async () => {
    const artifact = path.join(dir, 'artifacts', 'ablation.json');
    const res = await runCliInProcess(
      'eval', 'ablation',
      '--mode', 'loo',
      '--driver', 'mock',
      '--trials', '3',
      '--seed', '42',
      '--categories', 'evidence-gate',
      '--rules', 'rule:evidence-gate',
      '--out', artifact,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Latte Skill Ablation (loo)');
    expect(res.stdout).toContain('rule:evidence-gate');
    expect(res.stdout).toContain('KEEP');

    const stat = await fs.stat(artifact);
    expect(stat.mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(await fs.readFile(artifact, 'utf8'));
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.mode).toBe('loo');
    expect(parsed.recommendations[0]).toMatchObject({
      ruleId: 'rule:evidence-gate',
      recommendation: 'keep',
    });

    // Blind-fanout mode prints blind arm table
    const blind = await runCliInProcess(
      'eval', 'ablation',
      '--mode', 'blind-fanout',
      '--trials', '1',
      '--categories', 'evidence-gate',
      '--rules', 'rule:evidence-gate',
    );
    expect(blind.code).toBe(0);
    expect(blind.stdout).toContain('Blind Fanout Winner:');
  });

  it('masks secrets in JSON artifacts and stdout even when driver output contains a secret token', async () => {
    const artifact = path.join(dir, 'masked.json');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });

    const outcome = await runLatteEvalAblation({
      mode: 'additive',
      trials: 1,
      categories: 'evidence-gate',
      rules: 'rule:evidence-gate',
      out: artifact,
      json: true,
      driverImpl: createMockSkillEvalDriver({ injectSecretForTesting: SYNTHETIC_TEST_TOKEN }),
    });
    expect(outcome.exitCode).toBe(0);
    const rawFile = await fs.readFile(artifact, 'utf8');
    expect(rawFile).not.toContain(SYNTHETIC_TEST_TOKEN);
    expect(logs.join('\n')).not.toContain(SYNTHETIC_TEST_TOKEN);
    expect((await fs.stat(artifact)).mode & 0o777).toBe(0o600);
  });

  it('exits 1 on --fail-on-regression when a rule causes a regression, and 1 on budget exceeded', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const regOutcome = await runLatteEvalAblation({
      mode: 'loo',
      trials: 2,
      categories: 'evidence-gate',
      rules: 'rule:evidence-gate,rule:shift-left-gates',
      failOnRegression: true,
      driverImpl: createMockSkillEvalDriver({
        regressionMap: { 'rule:shift-left-gates': ['evidence-freshness-after-edit'] },
      }),
    });
    expect(regOutcome.error).toBeUndefined();
    expect(regOutcome.exitCode).toBe(1);
    const regAblation = regOutcome.data?.ablations.find((a) => a.ruleId === 'rule:shift-left-gates');
    expect(regAblation?.n10).toBe(2);
    expect(regAblation?.regressedCaseIds).toEqual(['evidence-freshness-after-edit']);
    expect(regAblation?.recommendation.recommendation).toBe('investigate');

    const budgetOutcome = await runLatteEvalAblation({
      mode: 'additive',
      trials: 2,
      categories: 'evidence-gate',
      rules: 'rule:evidence-gate',
      maxBudgetUsd: 0.001,
      driverImpl: createMockSkillEvalDriver({ costUsdPerTrial: 0.05 }),
    });
    expect(budgetOutcome.exitCode).toBe(1);
    expect(budgetOutcome.error).toContain('budget');
  });

  it('runs latte eval bench and enforces --min-pass-rate exit code 0 vs 1', async () => {
    const baseOut = path.join(dir, 'bench-all.json');
    const passRes = await runCliInProcess('eval', 'bench', '--trials', '1', '--min-pass-rate', '1', '--out', baseOut);
    expect(passRes.code).toBe(0);
    expect(passRes.stdout).toContain('Latte Skill Bench');
    expect(passRes.stdout).toContain('evidence-gate');
    expect(passRes.stdout).toContain('multi-agent-lander');

    const failOut = path.join(dir, 'bench-none.json');
    const failRes = await runCliInProcess('eval', 'bench', '--no-rules', '--trials', '1', '--min-pass-rate', '0.5', '--out', failOut);
    expect(failRes.code).toBe(1);

    // Diff baseline (all rules = 100%) vs candidate (no rules = 0%) -> regression exit 1 with --fail-on-regression
    const diffOut = path.join(dir, 'diff.json');
    const diffFail = await runCliInProcess('eval', 'diff', baseOut, failOut, '--fail-on-regression', '--out', diffOut);
    expect(diffFail.code).toBe(1);
    expect(diffFail.stdout).toContain('REGRESSION');
    expect((await fs.stat(diffOut)).mode & 0o777).toBe(0o600);

    // Without --fail-on-regression, diff exits 0 while reporting regression
    const diffWarn = await runCliInProcess('eval', 'diff', baseOut, failOut, '--json');
    expect(diffWarn.code).toBe(0);
    expect(JSON.parse(diffWarn.stdout)).toMatchObject({ hasRegressions: true });

    // Clean diff (base vs base) exits 0 even with --fail-on-regression
    const diffClean = await runCliInProcess('eval', 'diff', baseOut, baseOut, '--fail-on-regression');
    expect(diffClean.code).toBe(0);
    expect(diffClean.stdout).toContain('CLEAN');
  });

  it('returns exit code 2 for CLI argument errors (both in-process and real subprocess)', async () => {
    const cases = [
      ['eval', 'ablation', '--mode', 'invalid-mode'],
      ['eval', 'ablation', '--trials', '99'],
      ['eval', 'ablation', '--driver', 'cli'], // missing --cli-cmd
      ['eval', 'ablation', '--categories', 'nonexistent-cat'],
      ['eval', 'bench', '--min-pass-rate', '1.5'],
    ];
    for (const args of cases) {
      const res = await runCliInProcess(...args);
      expect(res.code).toBe(2);
    }

    // Missing report file on diff -> runtime error exit 1
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const missing = await runLatteEvalDiff(path.join(dir, 'no-such.json'), path.join(dir, 'no-such2.json'), {});
    expect(missing.exitCode).toBe(1);

    // Real subprocess verification for Commander parse errors -> exit 2 & --help -> exit 0
    const cliPath = path.join(pkgRoot, 'src/cli.ts');
    const helpRes = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, 'eval', '--help'], {
      cwd: pkgRoot,
      timeout: 30_000,
    });
    expect(helpRes.stdout).toContain('ablation');
    expect(helpRes.stdout).toContain('bench');
    expect(helpRes.stdout).toContain('diff');

    const argErr = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, 'eval', 'diff'], {
      cwd: pkgRoot,
      timeout: 30_000,
    }).catch((err: { code?: number }) => err);
    expect((argErr as { code?: number }).code).toBe(2);

    const unknownOpt = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, 'eval', 'ablation', '--bogus-flag'], {
      cwd: pkgRoot,
      timeout: 30_000,
    }).catch((err: { code?: number }) => err);
    expect((unknownOpt as { code?: number }).code).toBe(2);
  }, 45_000);

  it('supports runLatteEvalBench with injected custom driver cleanly', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const outcome = await runLatteEvalBench({
      trials: 1,
      cases: 'lander-exact-sha-and-batch-bisect',
      driverImpl: createMockSkillEvalDriver(),
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.data?.overall.passAt1).toBe(1);
  });

  it('exits 1 and never recommends CUT when CLI driver exits non-zero with stdout', async () => {
    const outPath = path.join(dir, 'cli-err.json');
    const res = await runCliInProcess(
      'eval', 'ablation',
      '--mode', 'additive',
      '--driver', 'cli',
      '--cli-cmd', 'sh',
      '--cli-arg', '-c',
      '--cli-arg', 'echo "Not logged in"; exit 1',
      '--trials', '1',
      '--categories', 'evidence-gate',
      '--rules', 'rule:evidence-gate',
      '--out', outPath,
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('driver=cli');
    expect(res.stdout).toContain('INVESTIGATE');
    expect(res.stdout).not.toContain('CUT');
    const saved = JSON.parse(await fs.readFile(outPath, 'utf8'));
    expect(saved.driver).toBe('cli');
    expect(saved.totalErrors).toBeGreaterThan(0);
    expect(saved.recommendations[0].recommendation).toBe('investigate');
  });

  it('exits 1 on eval diff --fail-on-regression for additive rule arm regressions and removed cases', async () => {
    const baseAdd = path.join(dir, 'add-base.json');
    const candAdd = path.join(dir, 'add-cand.json');
    const baseRes = await runCliInProcess(
      'eval', 'ablation', '--mode', 'additive', '--trials', '1',
      '--categories', 'evidence-gate', '--rules', 'rule:evidence-gate', '--out', baseAdd,
    );
    expect(baseRes.code).toBe(0);
    // Simulate additive regression on with:rule:evidence-gate via noopRules
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runLatteEvalAblation({
      mode: 'additive',
      trials: 1,
      categories: 'evidence-gate',
      rules: 'rule:evidence-gate',
      out: candAdd,
      driverImpl: createMockSkillEvalDriver({ noopRules: ['rule:evidence-gate'] }),
    });
    vi.restoreAllMocks();

    const addDiff = await runCliInProcess('eval', 'diff', baseAdd, candAdd, '--fail-on-regression');
    expect(addDiff.code).toBe(1);
    expect(addDiff.stdout).toContain('REGRESSION');

    // Removed cases (12 -> 1)
    const fullBench = path.join(dir, 'bench-full.json');
    const oneBench = path.join(dir, 'bench-one.json');
    const noRulesBench = path.join(dir, 'bench-none-full.json');
    await runCliInProcess('eval', 'bench', '--trials', '1', '--out', fullBench);
    await runCliInProcess('eval', 'bench', '--no-rules', '--trials', '1', '--out', noRulesBench);
    await runCliInProcess('eval', 'bench', '--trials', '1', '--cases', 'lander-exact-sha-and-batch-bisect', '--out', oneBench);
    const dropDiff = await runCliInProcess('eval', 'diff', fullBench, oneBench, '--fail-on-regression');
    expect(dropDiff.code).toBe(1);
    expect(dropDiff.stdout).toContain('REGRESSION');

    // Pure improvement across different primary arm names (`no-rules` -> `bench`) must be CLEAN exit 0
    const improveDiff = await runCliInProcess('eval', 'diff', noRulesBench, fullBench, '--fail-on-regression');
    expect(improveDiff.code).toBe(0);
    expect(improveDiff.stdout).toContain('CLEAN');
    expect(improveDiff.stdout).not.toContain('REGRESSION');
  });

  it('enforces CLI NIT polish: bare latte eval exits 2, unknown eval subcommand reports unknown command, empty --min-pass-rate exits 2, deduplicates --rules, prints driver', async () => {
    // 1) bare `latte eval` exits 2 (in-process + subprocess)
    const bare = await runCliInProcess('eval');
    expect(bare.code).toBe(2);
    const cliPath = path.join(pkgRoot, 'src/cli.ts');
    const bareSub = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, 'eval'], {
      cwd: pkgRoot,
      timeout: 30_000,
    }).catch((err: { code?: number }) => err);
    expect((bareSub as { code?: number }).code).toBe(2);

    // 1b) `latte eval bogus` reports `unknown command 'bogus'` with exit 2
    const bogus = await runCliInProcess('eval', 'bogus');
    expect(bogus.code).toBe(2);
    expect(bogus.stderr).toContain("unknown command 'bogus'");
    const bogusSub = await execFileAsync(process.execPath, ['--import', 'tsx', cliPath, 'eval', 'bogus'], {
      cwd: pkgRoot,
      timeout: 30_000,
    }).catch((err: { code?: number; stderr?: string }) => err);
    expect((bogusSub as { code?: number }).code).toBe(2);
    expect((bogusSub as { stderr?: string }).stderr).toContain("unknown command 'bogus'");

    // 2) empty --min-pass-rate "" exits 2
    const emptyRate = await runCliInProcess('eval', 'bench', '--min-pass-rate', '');
    expect(emptyRate.code).toBe(2);

    // 3) duplicate --rules a,a deduplicated cleanly & driver printed in table and JSON
    const dedup = await runCliInProcess(
      'eval', 'ablation',
      '--mode', 'loo',
      '--trials', '1',
      '--categories', 'evidence-gate',
      '--rules', 'rule:evidence-gate,rule:evidence-gate',
      '--json',
    );
    expect(dedup.code).toBe(0);
    const parsed = JSON.parse(dedup.stdout);
    expect(parsed.driver).toBe('mock');
    expect(parsed.ablations).toHaveLength(1);

    const benchTable = await runCliInProcess('eval', 'bench', '--trials', '1', '--cases', 'lander-exact-sha-and-batch-bisect');
    expect(benchTable.code).toBe(0);
    expect(benchTable.stdout).toContain('driver=mock');
  }, 30_000);

  it('rejects excess positional args on ablation, bench, and diff with exit 2 while unknown eval subcommand still reports unknown command', async () => {
    const cliPath = path.join(pkgRoot, 'src/cli.ts');
    const runSub = (args: string[]) => execFileAsync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      cwd: pkgRoot,
      timeout: 30_000,
    }).catch((err: { code?: number; stdout?: string; stderr?: string }) => err);

    const excessArgCases = [
      ['eval', 'ablation', 'bogus', '--trials', '1'],
      ['eval', 'bench', '--cases', 'lander-exact-sha-and-batch-bisect', 'extra'],
      ['eval', 'diff', 'a.json', 'b.json', 'extra'],
    ];
    for (const args of excessArgCases) {
      const res = await runSub(args);
      expect((res as { code?: number }).code).toBe(2);
      expect(`${(res as { stdout?: string }).stdout ?? ''}${(res as { stderr?: string }).stderr ?? ''}`).toContain('too many arguments');
    }

    const bogus = await runSub(['eval', 'bogus']);
    expect((bogus as { code?: number }).code).toBe(2);
    expect(`${(bogus as { stdout?: string }).stdout ?? ''}${(bogus as { stderr?: string }).stderr ?? ''}`).toContain("unknown command 'bogus'");
  }, 45_000);
});
