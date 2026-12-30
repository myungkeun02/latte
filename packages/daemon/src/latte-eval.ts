/**
 * `latte eval` CLI handlers:
 * - `latte eval ablation`: async leave-one-out / additive / blind-fanout skill ablation
 * - `latte eval bench`: benchmark run across the 12-case empirical corpus
 * - `latte eval diff <baseline> <candidate>`: CI regression diff between two JSON reports
 *
 * Exit code contract:
 * - 0: pass
 * - 1: regression (`--fail-on-regression` / `--min-pass-rate`) or runtime / budget error
 * - 2: CLI argument error
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createCliSkillEvalDriver,
  createMockSkillEvalDriver,
  DEFAULT_SKILL_RULES,
  diffEvalReports,
  EvalBudgetExceededError,
  maskSensitiveText,
  runSkillAblationSuite,
  runSkillBenchSuite,
  sanitizeEvalArtifact,
  selectSkillBenchFixtures,
  SKILL_BENCH_CATEGORIES,
  SKILL_EVAL_FIXTURES,
  type EvalReportDiff,
  type SkillAblationMode,
  type SkillBenchCategory,
  type SkillEvalDriver,
  type SkillEvalSuiteReport,
  type SkillRuleSpec,
} from '@ax-devstudio/core';

export class EvalCliArgError extends Error {
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = 'EvalCliArgError';
  }
}

export interface EvalAblationCliOptions {
  mode?: string;
  driver?: string;
  cliCmd?: string;
  cliArgs?: string[];
  trials?: string | number;
  seed?: string | number;
  concurrency?: string | number;
  maxBudgetUsd?: string | number;
  categories?: string;
  cases?: string;
  rules?: string;
  repo?: string;
  worktree?: boolean;
  alpha?: string | number;
  maxTokenOverhead?: string | number;
  out?: string;
  json?: boolean;
  failOnRegression?: boolean;
  /** Optional injectable driver override (primarily for tests). */
  driverImpl?: SkillEvalDriver;
}

export interface EvalBenchCliOptions {
  driver?: string;
  cliCmd?: string;
  cliArgs?: string[];
  trials?: string | number;
  seed?: string | number;
  concurrency?: string | number;
  maxBudgetUsd?: string | number;
  categories?: string;
  cases?: string;
  rules?: string;
  noRules?: boolean;
  repo?: string;
  worktree?: boolean;
  minPassRate?: string | number;
  out?: string;
  json?: boolean;
  driverImpl?: SkillEvalDriver;
}

export interface EvalDiffCliOptions {
  tolerance?: string | number;
  failOnRegression?: boolean;
  out?: string;
  json?: boolean;
}

export interface EvalCommandOutcome<T = unknown> {
  exitCode: 0 | 1 | 2;
  data?: T;
  error?: string;
}

// ---------------------------------------------------------------------------
// Argument Parsing Helpers (strict validation -> EvalCliArgError / exit 2)
// ---------------------------------------------------------------------------

function parseIntArg(raw: string | number | undefined, fallback: number, name: string, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const str = String(raw).trim();
  if (!str || !/^-?\d+$/.test(str)) {
    throw new EvalCliArgError(`Invalid ${name}: expected integer in [${min}, ${max}], got "${raw}"`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new EvalCliArgError(`Invalid ${name}: expected integer in [${min}, ${max}], got ${n}`);
  }
  return n;
}

function parseFloatArg(
  raw: string | number | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
  exclusiveBounds = false,
): number {
  if (raw === undefined) return fallback;
  const str = String(raw).trim();
  if (!str) {
    const range = exclusiveBounds ? `(${min}, ${max})` : `[${min}, ${max}]`;
    throw new EvalCliArgError(`Invalid ${name}: expected number in ${range}, got ""`);
  }
  const n = Number(str);
  const outOfRange = exclusiveBounds ? (n <= min || n >= max) : (n < min || n > max);
  if (!Number.isFinite(n) || outOfRange) {
    const range = exclusiveBounds ? `(${min}, ${max})` : `[${min}, ${max}]`;
    throw new EvalCliArgError(`Invalid ${name}: expected number in ${range}, got "${raw}"`);
  }
  return n;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items.length > 0 ? items : undefined;
}

function parseCategories(raw: string | undefined): SkillBenchCategory[] | undefined {
  const items = parseCsvList(raw);
  if (!items) return undefined;
  const valid = new Set<string>(SKILL_BENCH_CATEGORIES);
  for (const item of items) {
    if (!valid.has(item)) {
      throw new EvalCliArgError(`Unknown category "${item}". Valid: ${SKILL_BENCH_CATEGORIES.join(', ')}`);
    }
  }
  return items as SkillBenchCategory[];
}

function parseCaseIds(raw: string | undefined): string[] | undefined {
  const items = parseCsvList(raw);
  if (!items) return undefined;
  const valid = new Set(SKILL_EVAL_FIXTURES.map((c) => c.id));
  for (const item of items) {
    if (!valid.has(item)) {
      throw new EvalCliArgError(`Unknown case ID "${item}"`);
    }
  }
  return items;
}

function parseRules(raw: string | undefined): SkillRuleSpec[] {
  const items = parseCsvList(raw);
  if (!items) return [...DEFAULT_SKILL_RULES];
  const byId = new Map(DEFAULT_SKILL_RULES.map((r) => [r.id, r]));
  const selected: SkillRuleSpec[] = [];
  for (const item of items) {
    const found = byId.get(item);
    if (!found) {
      throw new EvalCliArgError(`Unknown rule ID "${item}". Valid: ${DEFAULT_SKILL_RULES.map((r) => r.id).join(', ')}`);
    }
    selected.push(found);
  }
  return selected;
}

function parseMode(raw: string | undefined): SkillAblationMode {
  const mode = (raw ?? 'loo').trim().toLowerCase();
  if (mode === 'loo' || mode === 'additive' || mode === 'blind-fanout') return mode;
  throw new EvalCliArgError(`Invalid --mode "${raw}". Expected one of: loo, additive, blind-fanout`);
}

function resolveDriver(opts: {
  driver?: string;
  cliCmd?: string;
  cliArgs?: string[];
  driverImpl?: SkillEvalDriver;
}): { driver: SkillEvalDriver; driverName: string } {
  if (opts.driverImpl) {
    return { driver: opts.driverImpl, driverName: opts.driverImpl.driverName ?? 'custom' };
  }
  const kind = (opts.driver ?? 'mock').trim().toLowerCase();
  if (kind === 'mock') return { driver: createMockSkillEvalDriver(), driverName: 'mock' };
  if (kind === 'cli') {
    const cmd = opts.cliCmd?.trim();
    if (!cmd) {
      throw new EvalCliArgError('--driver cli requires --cli-cmd <command>');
    }
    return { driver: createCliSkillEvalDriver({ command: cmd, args: opts.cliArgs }), driverName: 'cli' };
  }
  throw new EvalCliArgError(`Invalid --driver "${opts.driver}". Expected one of: mock, cli`);
}

// ---------------------------------------------------------------------------
// Secret-Masked Mode-0600 JSON Artifact Writer
// ---------------------------------------------------------------------------

export async function writeMaskedJsonArtifact(filePath: string, payload: unknown): Promise<string> {
  const resolved = path.resolve(filePath);
  const sanitized = sanitizeEvalArtifact(payload);
  const text = `${JSON.stringify(sanitized, null, 2)}\n`;
  await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const tmp = `${resolved}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, resolved);
    return resolved;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Terminal Summary Table Formatters
// ---------------------------------------------------------------------------

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function signedPct(n: number): string {
  const v = (n * 100).toFixed(1);
  return n >= 0 ? `+${v}%` : `${v}%`;
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (cols: readonly string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  return [fmt(headers), sep, ...rows.map(fmt)].join('\n');
}

export function formatAblationTable(report: SkillEvalSuiteReport): string {
  const errTag = report.totalErrors > 0 ? ` · errors=${report.totalErrors}` : '';
  const header = [
    `Latte Skill Ablation (${report.mode}) · driver=${report.driver} · trials=${report.trials} · seed=${report.seed} · spent=$${report.totalSpentUsd.toFixed(4)}/$${report.maxBudgetUsd.toFixed(2)}${errTag}`,
    `Primary (${report.baselineArmId}): pass@1=${pct(report.overall.passAt1)} pass^k=${pct(report.overall.passAllK)} pass@k=${pct(report.overall.passAnyK)} 95%CI=[${pct(report.overall.wilson.lower)}, ${pct(report.overall.wilson.upper)}]`,
  ].join('\n');

  const rows = report.ablations.map((a) => [
    a.ruleId,
    pct(a.onPassAt1),
    pct(a.offPassAt1),
    signedPct(a.lift),
    a.mcnemar.pValue.toFixed(4),
    `${a.n01}/${a.n10}`,
    `${a.onErrors}/${a.offErrors}`,
    String(a.tokensDelta >= 0 ? `+${a.tokensDelta}` : a.tokensDelta),
    a.recommendation.liftPer1kTokens !== null ? a.recommendation.liftPer1kTokens.toFixed(3) : 'n/a',
    `${a.bytesSaved}B`,
    a.recommendation.recommendation.toUpperCase(),
  ]);

  const table = renderTable(
    ['Rule', 'On@1', 'Off@1', 'Lift', 'McNemar p', 'n01/n10', 'Err', 'TokΔ', 'Lift/1kT', 'Bytes', 'Action'],
    rows,
  );

  const lines = [header, '', table];
  if (report.blindFanout) {
    lines.push('', `Blind Fanout Winner: ${report.blindFanout.winnerBlindLabel}`);
    const blindRows = report.blindFanout.arms.map((arm) => [
      arm.blindLabel,
      arm.armId,
      pct(arm.passAt1),
      pct(arm.passAllK),
      pct(arm.passAnyK),
      String(arm.tokens),
      `$${arm.costUsd.toFixed(4)}`,
    ]);
    lines.push(renderTable(['Blind', 'Arm', 'Pass@1', 'Pass^k', 'Pass@k', 'Tokens', 'Cost'], blindRows));
  }
  return maskSensitiveText(lines.join('\n'));
}

export function formatBenchTable(report: SkillEvalSuiteReport): string {
  const primary = report.arms[report.baselineArmId]!;
  const errTag = report.totalErrors > 0 ? ` · errors=${report.totalErrors}` : '';
  const header = [
    `Latte Skill Bench · driver=${report.driver} · arm=${report.baselineArmId} · cases=${primary.casesCount} · trials=${report.trials} · seed=${report.seed}${errTag}`,
    `Overall: pass@1=${pct(primary.passAt1)} pass^k=${pct(primary.passAllK)} pass@k=${pct(primary.passAnyK)} 95%CI=[${pct(primary.wilson.lower)}, ${pct(primary.wilson.upper)}] · tokens=${primary.tokens} · cost=$${primary.costUsd.toFixed(4)}`,
  ].join('\n');

  const rows = Object.entries(primary.byCategory).map(([cat, st]) => [
    cat,
    String(st.cases),
    pct(st.passAt1),
    pct(st.passAllK),
    pct(st.passAnyK),
    `[${pct(st.wilson.lower)}, ${pct(st.wilson.upper)}]`,
    String(st.tokens),
    `$${st.costUsd.toFixed(4)}`,
  ]);

  return maskSensitiveText([
    header,
    '',
    renderTable(['Category', 'Cases', 'Pass@1', 'Pass^k', 'Pass@k', 'Wilson 95% CI', 'Tokens', 'Cost'], rows),
  ].join('\n'));
}

export function formatDiffTable(diff: EvalReportDiff): string {
  const header = [
    `Latte Eval Diff · ${diff.summary}`,
    `Overall: ${pct(diff.overall.baselinePassAt1)} -> ${pct(diff.overall.candidatePassAt1)} (${signedPct(diff.overall.deltaPassAt1)}) · tokensΔ=${diff.overall.deltaTokens >= 0 ? '+' : ''}${diff.overall.deltaTokens} · costΔ=$${diff.overall.deltaCostUsd.toFixed(4)}`,
  ].join('\n');

  const sections: string[] = [header];
  const changedArms = diff.arms.filter((a) => a.status !== 'unchanged');
  if (changedArms.length > 0) {
    const armRows = changedArms.map((a) => [
      a.armId,
      a.baselinePassAt1 !== null ? pct(a.baselinePassAt1) : '-',
      a.candidatePassAt1 !== null ? pct(a.candidatePassAt1) : '-',
      a.deltaPassAt1 !== null ? signedPct(a.deltaPassAt1) : '-',
      String(a.regressions.length),
      String(a.removedCases.length),
      a.status.toUpperCase(),
    ]);
    sections.push('', renderTable(['Arm', 'Base@1', 'Cand@1', 'Delta', 'Regr', 'Rem', 'Status'], armRows));
  }

  const changedCases = diff.cases.filter((c) => c.status !== 'unchanged');
  if (changedCases.length > 0) {
    const rows = changedCases.map((c) => [
      c.caseId,
      c.category,
      c.baselinePassAt1 !== null ? pct(c.baselinePassAt1) : '-',
      c.candidatePassAt1 !== null ? pct(c.candidatePassAt1) : '-',
      c.deltaPassAt1 !== null ? signedPct(c.deltaPassAt1) : '-',
      c.status.toUpperCase(),
    ]);
    sections.push('', renderTable(['Case', 'Category', 'Base@1', 'Cand@1', 'Delta', 'Status'], rows));
  }

  if (changedArms.length === 0 && changedCases.length === 0) {
    sections.push('', 'No arm-level or case-level pass rate changes.');
  }
  return maskSensitiveText(sections.join('\n'));
}

// ---------------------------------------------------------------------------
// Command Runners
// ---------------------------------------------------------------------------

export async function runLatteEvalAblation(opts: EvalAblationCliOptions): Promise<EvalCommandOutcome<SkillEvalSuiteReport>> {
  try {
    const mode = parseMode(opts.mode);
    const trials = parseIntArg(opts.trials, 3, '--trials', 1, 10);
    const seed = parseIntArg(opts.seed, 42, '--seed', -2147483648, 2147483647);
    const concurrency = parseIntArg(opts.concurrency, 4, '--concurrency', 1, 64);
    const maxBudgetUsd = parseFloatArg(opts.maxBudgetUsd, 5, '--max-budget-usd', 0, 10_000);
    const alpha = parseFloatArg(opts.alpha, 0.05, '--alpha', 0, 1, true);
    const maxTokenOverhead = parseIntArg(opts.maxTokenOverhead, 50_000, '--max-token-overhead', 0, 10_000_000);
    const categories = parseCategories(opts.categories);
    const caseIds = parseCaseIds(opts.cases);
    const rules = parseRules(opts.rules);
    const cases = selectSkillBenchFixtures({ categories, caseIds });
    if (cases.length === 0) {
      throw new EvalCliArgError('Filter matched 0 benchmark cases');
    }
    const { driver, driverName } = resolveDriver(opts);

    const report = await runSkillAblationSuite({
      mode,
      cases,
      rules,
      trials,
      seed,
      concurrency,
      maxBudgetUsd,
      repoRoot: opts.repo ? path.resolve(opts.repo) : undefined,
      useGitWorktree: Boolean(opts.worktree),
      driver,
      driverName,
      recommendOptions: { alpha, maxTokenOverhead },
    });

    if (opts.out) {
      await writeMaskedJsonArtifact(opts.out, report);
    }
    if (opts.json) {
      console.log(JSON.stringify(sanitizeEvalArtifact(report), null, 2));
    } else {
      console.log(formatAblationTable(report));
    }

    if (report.totalErrors > 0) {
      const error = `${report.totalErrors} trial(s) failed with driver/runtime errors`;
      if (!opts.json) {
        console.error(`Error [EVAL_DRIVER_ERROR]: ${error}`);
      }
      return { exitCode: 1, data: report, error };
    }

    const hasRegression = report.ablations.some((a) => a.n10 > 0 || a.regressedCaseIds.length > 0);
    const exitCode: 0 | 1 = opts.failOnRegression && hasRegression ? 1 : 0;
    return { exitCode, data: report };
  } catch (err) {
    return handleEvalError(err, opts.json);
  }
}

export async function runLatteEvalBench(opts: EvalBenchCliOptions): Promise<EvalCommandOutcome<SkillEvalSuiteReport>> {
  try {
    const trials = parseIntArg(opts.trials, 1, '--trials', 1, 10);
    const seed = parseIntArg(opts.seed, 42, '--seed', -2147483648, 2147483647);
    const concurrency = parseIntArg(opts.concurrency, 4, '--concurrency', 1, 64);
    const maxBudgetUsd = parseFloatArg(opts.maxBudgetUsd, 5, '--max-budget-usd', 0, 10_000);
    const minPassRate = opts.minPassRate !== undefined
      ? parseFloatArg(opts.minPassRate, 0, '--min-pass-rate', 0, 1)
      : undefined;
    const categories = parseCategories(opts.categories);
    const caseIds = parseCaseIds(opts.cases);
    const activeRules = opts.noRules ? [] : parseRules(opts.rules);
    const cases = selectSkillBenchFixtures({ categories, caseIds });
    if (cases.length === 0) {
      throw new EvalCliArgError('Filter matched 0 benchmark cases');
    }
    const { driver, driverName } = resolveDriver(opts);

    const report = await runSkillBenchSuite({
      cases,
      activeRules,
      trials,
      seed,
      concurrency,
      maxBudgetUsd,
      repoRoot: opts.repo ? path.resolve(opts.repo) : undefined,
      useGitWorktree: Boolean(opts.worktree),
      driver,
      driverName,
    });

    if (opts.out) {
      await writeMaskedJsonArtifact(opts.out, report);
    }
    if (opts.json) {
      console.log(JSON.stringify(sanitizeEvalArtifact(report), null, 2));
    } else {
      console.log(formatBenchTable(report));
    }

    if (report.totalErrors > 0) {
      const error = `${report.totalErrors} trial(s) failed with driver/runtime errors`;
      if (!opts.json) {
        console.error(`Error [EVAL_DRIVER_ERROR]: ${error}`);
      }
      return { exitCode: 1, data: report, error };
    }

    const failedGate = minPassRate !== undefined && report.overall.passAt1 < minPassRate;
    return { exitCode: failedGate ? 1 : 0, data: report };
  } catch (err) {
    return handleEvalError(err, opts.json);
  }
}

async function readEvalReportJson(filePath: string, label: string): Promise<SkillEvalSuiteReport> {
  let raw: string;
  try {
    raw = await fs.readFile(path.resolve(filePath), 'utf8');
  } catch (err) {
    throw new Error(`Failed to read ${label} report "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${label} report "${filePath}"`);
  }
  const obj = parsed as Partial<SkillEvalSuiteReport> | null;
  if (!obj || typeof obj !== 'object' || obj.schemaVersion !== 2 || !obj.arms || !obj.baselineArmId || !obj.overall) {
    throw new Error(`Unsupported or malformed ${label} eval report "${filePath}" (expected schemaVersion 2)`);
  }
  return obj as SkillEvalSuiteReport;
}

export async function runLatteEvalDiff(
  baselinePath: string,
  candidatePath: string,
  opts: EvalDiffCliOptions,
): Promise<EvalCommandOutcome<EvalReportDiff>> {
  try {
    if (!baselinePath?.trim() || !candidatePath?.trim()) {
      throw new EvalCliArgError('latte eval diff requires <baseline> and <candidate> JSON paths');
    }
    const tolerance = parseFloatArg(opts.tolerance, 0, '--tolerance', 0, 1);
    const [baseline, candidate] = await Promise.all([
      readEvalReportJson(baselinePath, 'baseline'),
      readEvalReportJson(candidatePath, 'candidate'),
    ]);

    const diff = diffEvalReports(baseline, candidate, { tolerance });
    if (opts.out) {
      await writeMaskedJsonArtifact(opts.out, diff);
    }
    if (opts.json) {
      console.log(JSON.stringify(sanitizeEvalArtifact(diff), null, 2));
    } else {
      console.log(formatDiffTable(diff));
    }

    const exitCode: 0 | 1 = opts.failOnRegression && diff.hasRegressions ? 1 : 0;
    return { exitCode, data: diff };
  } catch (err) {
    return handleEvalError(err, opts.json);
  }
}

function handleEvalError(err: unknown, asJson?: boolean): EvalCommandOutcome<never> {
  const isArgErr = err instanceof EvalCliArgError;
  const exitCode: 1 | 2 = isArgErr ? 2 : 1;
  const message = maskSensitiveText(err instanceof Error ? err.message : String(err));
  const code = isArgErr
    ? 'CLI_ARG_ERROR'
    : err instanceof EvalBudgetExceededError
      ? err.code
      : 'EVAL_RUNTIME_ERROR';
  if (asJson) {
    console.log(JSON.stringify({ ok: false, code, error: message }, null, 2));
  } else {
    console.error(`Error [${code}]: ${message}`);
  }
  return { exitCode, error: message };
}
