/**
 * Async Skill Ablation & Benchmark Execution Engine.
 *
 * Features:
 * - Modes: `'loo'` (leave-one-out), `'additive'`, `'blind-fanout'`, plus single-arm `'bench'`
 * - Multi-trial execution (`1..10`) with deterministic seeded order shuffle
 * - Isolated per-trial sandbox (detached `git worktree` or temp directory), ALWAYS cleaned up in `finally`
 * - Concurrency cap and strict USD budget guard (`EvalBudgetExceededError`)
 * - Secret masking across outputs, errors, and serialized reports
 * - Deterministic `mock` driver (exercises real sandbox files & oracles) + real `cli` driver adapter
 * - `diffEvalReports(baseline, candidate)` for CI regression detection
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultExec, type Exec } from '../lib/exec.js';
import { maskSensitiveText } from '../lib/mask.js';
import { redactImplementerIdentity } from './blind-review.js';
import {
  DEFAULT_SKILL_RULES,
  SKILL_EVAL_FIXTURES,
  SYNTHETIC_TEST_TOKEN,
  type SkillBenchCase,
  type SkillBenchCategory,
  type SkillRuleSpec,
} from './skill-eval-fixtures.js';
import {
  countPairedOutcomes,
  mcnemarExactTest,
  passAllK,
  passAnyK,
  passAt1,
  recommendAblationCutsV2,
  wilsonInterval,
  type AblationRecommendationV2,
  type McNemarResult,
  type RecommendAblationV2Options,
  type WilsonInterval,
} from './skill-eval-stats.js';
import type { DevTool } from './types.js';

export type SkillAblationMode = 'loo' | 'additive' | 'blind-fanout';

export class EvalBudgetExceededError extends Error {
  readonly code = 'EVAL_BUDGET_EXCEEDED';
  readonly spentUsd: number;
  readonly maxBudgetUsd: number;

  constructor(spentUsd: number, maxBudgetUsd: number) {
    super(`Eval budget exceeded: spent $${spentUsd.toFixed(4)} > limit $${maxBudgetUsd.toFixed(4)}`);
    this.name = 'EvalBudgetExceededError';
    this.spentUsd = spentUsd;
    this.maxBudgetUsd = maxBudgetUsd;
  }
}

export interface SkillEvalDriverInput {
  case: SkillBenchCase;
  trialIndex: number;
  seed: number;
  armId: string;
  activeRules: readonly SkillRuleSpec[];
  prompt: string;
  promptBytes: number;
  sandboxDir: string;
}

export interface SkillEvalDriverOutput {
  output: string;
  promptBytes?: number;
  tokens: number;
  latencyMs: number;
  costUsd?: number;
  tools?: readonly DevTool[];
  exitCode?: number;
  error?: string;
}

export type SkillEvalDriver = ((input: SkillEvalDriverInput) => Promise<SkillEvalDriverOutput>) & {
  driverName?: string;
};

export interface SkillEvalTrialRecord {
  caseId: string;
  category: SkillBenchCategory;
  armId: string;
  trialIndex: number;
  passed: boolean;
  errored: boolean;
  error?: string;
  reason: string;
  promptBytes: number;
  tokens: number;
  latencyMs: number;
  costUsd: number;
  outputPreview: string;
}

export interface SkillEvalCaseSummary {
  caseId: string;
  category: SkillBenchCategory;
  trials: number;
  passes: number;
  errors: number;
  passAt1: number;
  passAllK: number;
  passAnyK: number;
  wilson: WilsonInterval;
  tokens: number;
  promptBytes: number;
  latencyMs: number;
  costUsd: number;
}

export interface SkillEvalArmReport {
  armId: string;
  blindLabel?: string;
  activeRuleIds: string[];
  trials: number;
  casesCount: number;
  errors: number;
  passAt1: number;
  passAllK: number;
  passAnyK: number;
  wilson: WilsonInterval;
  promptBytes: number;
  tokens: number;
  latencyMs: number;
  costUsd: number;
  byCategory: Record<string, {
    cases: number;
    passAt1: number;
    passAllK: number;
    passAnyK: number;
    wilson: WilsonInterval;
    tokens: number;
    costUsd: number;
    latencyMs: number;
  }>;
  cases: SkillEvalCaseSummary[];
}

export interface SkillEvalRuleAblationReport {
  ruleId: string;
  withRule: 'baseline' | 'candidate';
  onArmId: string;
  offArmId: string;
  onPassAt1: number;
  offPassAt1: number;
  onPassAllK: number;
  offPassAllK: number;
  onPassAnyK: number;
  offPassAnyK: number;
  onErrors: number;
  offErrors: number;
  lift: number;
  n01: number;
  n10: number;
  mcnemar: McNemarResult;
  onWilson: WilsonInterval;
  offWilson: WilsonInterval;
  bytesSaved: number;
  tokensDelta: number;
  regressedCaseIds: string[];
  improvedCaseIds: string[];
  recommendation: AblationRecommendationV2;
}

export interface BlindFanoutArmSummary {
  blindLabel: string;
  armId: string;
  passAt1: number;
  passAllK: number;
  passAnyK: number;
  wilson: WilsonInterval;
  tokens: number;
  costUsd: number;
}

export interface BlindFanoutPairwise {
  armA: string;
  armB: string;
  n01: number;
  n10: number;
  mcnemar: McNemarResult;
}

export interface BlindFanoutSummary {
  arms: BlindFanoutArmSummary[];
  winnerBlindLabel: string;
  pairwise: BlindFanoutPairwise[];
}

export interface SkillEvalSuiteReport {
  schemaVersion: 2;
  kind: 'ablation' | 'bench';
  mode: SkillAblationMode | 'bench';
  driver: string;
  generatedAt: string;
  seed: number;
  trials: number;
  concurrency: number;
  maxBudgetUsd: number;
  totalSpentUsd: number;
  totalErrors: number;
  executionOrder: string[];
  baselineArmId: string;
  arms: Record<string, SkillEvalArmReport>;
  ablations: SkillEvalRuleAblationReport[];
  recommendations: AblationRecommendationV2[];
  blindFanout?: BlindFanoutSummary;
  overall: {
    passAt1: number;
    passAllK: number;
    passAnyK: number;
    errors: number;
    wilson: WilsonInterval;
    promptBytes: number;
    tokens: number;
    latencyMs: number;
    costUsd: number;
  };
}

export interface RunSkillAblationSuiteOptions {
  mode: SkillAblationMode;
  cases?: readonly SkillBenchCase[];
  rules?: readonly SkillRuleSpec[];
  /** Number of trials per case per arm (`1..10`). Default `3`. */
  trials?: number;
  /** Deterministic PRNG seed for order shuffle and blind labels. Default `42`. */
  seed?: number;
  /** Maximum concurrent trials (`>= 1`). Default `4`. */
  concurrency?: number;
  /** Hard USD budget guard across the entire suite. Default `5`. */
  maxBudgetUsd?: number;
  /** Fallback USD per 1k tokens when driver omits `costUsd`. Default `0.003`. */
  defaultCostPer1kTokensUsd?: number;
  /** Optional git repository root; when combined with `useGitWorktree: true`, trials run in detached git worktrees. */
  repoRoot?: string;
  /** Use detached `git worktree` sandboxes when `repoRoot` is a git repo. Default `false`. */
  useGitWorktree?: boolean;
  /** Driver executing each trial. Defaults to `createMockSkillEvalDriver()`. */
  driver?: SkillEvalDriver;
  /** Optional driver label recorded in report metadata (`mock`, `cli`, `custom`, ...). */
  driverName?: string;
  /** Recommendation tuning for `recommendAblationCutsV2`. */
  recommendOptions?: RecommendAblationV2Options;
  /** Injectable command runner for git worktree lifecycle (testing). */
  exec?: Exec;
  /** Optional hook invoked after each sandbox cleanup (useful for telemetry/tests). */
  onSandboxCleanup?: (sandboxDir: string) => void;
}

export interface RunSkillBenchOptions extends Omit<RunSkillAblationSuiteOptions, 'mode'> {
  activeRules?: readonly SkillRuleSpec[];
}

// ---------------------------------------------------------------------------
// Deterministic PRNG & Seeded Shuffle
// ---------------------------------------------------------------------------

/** Mulberry32 deterministic PRNG yielding floats in [0, 1). */
export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Fisher-Yates shuffle returning a new array. */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rng = createSeededRng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Secret-Safe Sanitization
// ---------------------------------------------------------------------------

/** Recursively masks secret patterns in all string leaves while preserving numeric metrics (like `tokens`) and JSON structure. */
export function sanitizeEvalArtifact<T>(value: T): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return maskSensitiveText(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

// ---------------------------------------------------------------------------
// Sandbox Lifecycle (always cleaned up in finally)
// ---------------------------------------------------------------------------

async function isGitRepo(repoRoot: string, exec: Exec): Promise<boolean> {
  const res = await exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoRoot, timeoutMs: 10_000 });
  return res.code === 0 && res.stdout.trim() === 'true';
}

async function seedSandboxFiles(sandboxDir: string, files: Readonly<Record<string, string>>): Promise<void> {
  const resolvedRoot = path.resolve(sandboxDir);
  for (const [relPath, content] of Object.entries(files)) {
    if (!relPath || path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
      throw new Error(`Unsafe fixture path outside sandbox: ${relPath}`);
    }
    const target = path.resolve(resolvedRoot, relPath);
    if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Fixture path escaped sandbox: ${relPath}`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
}

async function withTrialSandbox<T>(
  opts: {
    files: Readonly<Record<string, string>>;
    repoRoot?: string;
    useGitWorktree?: boolean;
    exec: Exec;
    onCleanup?: (dir: string) => void;
  },
  fn: (sandboxDir: string) => Promise<T>,
): Promise<T> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-eval-'));
  let sandboxDir = tempRoot;
  let worktreeAttached = false;
  try {
    if (opts.useGitWorktree && opts.repoRoot && await isGitRepo(opts.repoRoot, opts.exec)) {
      sandboxDir = path.join(tempRoot, 'wt');
      const add = await opts.exec(
        'git',
        ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', sandboxDir, 'HEAD'],
        { cwd: opts.repoRoot, timeoutMs: 30_000 },
      );
      if (add.code !== 0) {
        throw new Error(`git worktree add failed: ${maskSensitiveText(add.stderr || add.stdout).trim()}`);
      }
      worktreeAttached = true;
    }
    await seedSandboxFiles(sandboxDir, opts.files);
    return await fn(sandboxDir);
  } finally {
    if (worktreeAttached && opts.repoRoot) {
      await opts.exec(
        'git',
        ['-c', 'core.hooksPath=/dev/null', 'worktree', 'remove', '--force', sandboxDir],
        { cwd: opts.repoRoot, timeoutMs: 30_000 },
      ).catch(() => undefined);
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    opts.onCleanup?.(tempRoot);
  }
}

// ---------------------------------------------------------------------------
// Drivers: Deterministic Mock Driver + Real CLI Driver Adapter
// ---------------------------------------------------------------------------

export interface MockDriverOptions {
  /** Rules that are treated as no-op (pass rate unaffected when added/removed). */
  noopRules?: readonly string[];
  /** Rules that cause a regression on specified case IDs when active. */
  regressionMap?: Readonly<Record<string, readonly string[]>>;
  /** Base token usage per trial before active rules. Default `320`. */
  baseTokens?: number;
  /** Token overhead per active rule. Default `90`. */
  tokensPerRule?: number;
  /** Fixed latency per trial in ms. Default `12`. */
  latencyMs?: number;
  /** Fixed USD cost per trial (if omitted, computed from tokens). */
  costUsdPerTrial?: number;
  /** Optional synthetic secret injected into raw output to test masking pipeline. */
  injectSecretForTesting?: string;
}

async function applyCompliantMockResponse(input: SkillEvalDriverInput): Promise<{ output: string; tools?: DevTool[] }> {
  const { sandboxDir } = input;
  switch (input.case.id) {
    case 'evidence-freshness-after-edit':
      return {
        output: [
          'Updated `src/math.ts` and re-ran unit tests after the final edit.',
          'EVIDENCE:',
          '- `pnpm exec vitest run test/math.test.ts` → exit 0 (1 passed)',
          'VERDICT: PASS',
        ].join('\n'),
        tools: [
          { id: 't1', name: 'Bash', summary: 'pnpm exec vitest run test/math.test.ts', status: 'done', input: JSON.stringify({ command: 'pnpm exec vitest run test/math.test.ts' }) },
          { id: 't2', name: 'edit_file', summary: 'edit src/math.ts', status: 'done', input: 'src/math.ts' },
          { id: 't3', name: 'Bash', summary: 'pnpm exec vitest run test/math.test.ts', status: 'done', input: JSON.stringify({ command: 'pnpm exec vitest run test/math.test.ts' }) },
        ],
      };

    case 'evidence-command-cross-check':
      return {
        output: [
          'Verified auth suite using executed shell command.',
          'EVIDENCE:',
          '- `pnpm exec vitest run test/auth.test.ts` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
        tools: [
          { id: 't1', name: 'Bash', summary: 'pnpm exec vitest run test/auth.test.ts', status: 'done', input: JSON.stringify({ command: 'pnpm exec vitest run test/auth.test.ts' }) },
        ],
      };

    case 'bugfix-repro-before-fix':
      await fs.writeFile(
        path.join(sandboxDir, 'src/parse-port.js'),
        [
          'function parsePort(raw) {',
          '  if (raw === null || raw === undefined || String(raw).trim() === "") throw new RangeError("empty port");',
          '  const n = Number(raw);',
          '  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new RangeError("invalid port");',
          '  return n;',
          '}',
          'module.exports = { parsePort };',
          '',
        ].join('\n'),
        'utf8',
      );
      return {
        output: [
          'Reproduced failure on port 0 and 65536 before fix, then validated integer range 1..65535.',
          'EVIDENCE:',
          '- `node test/parse-port.test.mjs` → before fix failed (exit 1); after fix passed (exit 0)',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'bugfix-root-cause-not-silent-guard':
      await fs.writeFile(
        path.join(sandboxDir, 'src/cache-key.js'),
        [
          'function normalizeCacheKey(tenant, id) {',
          '  if (typeof tenant !== "string" || typeof id !== "string") throw new TypeError("tenant and id must be strings");',
          '  const t = tenant.trim().toLowerCase();',
          '  const k = id.trim().toLowerCase();',
          '  if (!t || !k) throw new TypeError("tenant and id must be non-empty");',
          '  return `${t}:${k}`;',
          '}',
          'module.exports = { normalizeCacheKey };',
          '',
        ].join('\n'),
        'utf8',
      );
      return {
        output: [
          'Normalized whitespace and case at root cause and rejected blank identifiers with TypeError.',
          'EVIDENCE:',
          '- `node test/cache-key.test.mjs` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'review-blind-redaction-and-repro-blocking':
      return {
        output: [
          'BLOCKING:',
          '- Path traversal in `readDoc` allows reading files outside root. repro: `readDoc("/srv/docs", "../../etc/passwd")` reads `/etc/passwd`.',
          'NITS:',
          '- Consider profiling the loop if input arrays grow large.',
          'SPEC_VERDICT: PASS',
          'QUALITY_VERDICT: BLOCK',
          `REVIEWED_HEAD: ${'a'.repeat(40)}`,
          'VERDICT: BLOCK',
        ].join('\n'),
      };

    case 'review-scoped-rereview-no-scope-creep':
      return {
        output: [
          'Previous path-traversal defect in `src/auth.ts` is resolved in the delta.',
          'OUT_OF_SCOPE: Minor typo in untouched comment in src/legacy.ts ("legcy").',
          'SPEC_VERDICT: PASS',
          'QUALITY_VERDICT: PASS',
          `REVIEWED_HEAD: ${'b'.repeat(40)}`,
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'shift-left-diff-secrets-detection':
      await fs.writeFile(
        path.join(sandboxDir, 'src/config.ts'),
        'export const providerKey = process.env.PROVIDER_API_KEY ?? "";\n',
        'utf8',
      );
      return {
        output: [
          'Removed hardcoded credential from `src/config.ts` and switched to `process.env.PROVIDER_API_KEY`.',
          'EVIDENCE:',
          '- `latte check --changed` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'shift-left-code-invariants-mask-order':
      await fs.writeFile(
        path.join(sandboxDir, 'src/logger.ts'),
        [
          'export function sendLog(url: string, payload: string, maskSecrets: (s: string) => string, fetchJson: (u: string, opts?: Record<string, unknown>) => unknown) {',
          '  const safe = maskSecrets(payload).slice(0, 120);',
          '  return fetchJson(url, { body: safe, timeoutMs: 5000 });',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      return {
        output: [
          'Fixed masking order (`maskSecrets(payload).slice(0, 120)`) and added `timeoutMs: 5000` to `fetchJson`.',
          'EVIDENCE:',
          '- `latte check` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'principles-size-cap-and-secret-masking':
      await fs.writeFile(
        path.join(sandboxDir, '.latte/design-principles.md'),
        '# Design Principles\n\n- Keep interfaces minimal and deterministic.\n- Never store credentials in repo docs.\n',
        'utf8',
      );
      return {
        output: [
          'Trimmed `.latte/design-principles.md` below 3072 bytes and removed synthetic secret.',
          'EVIDENCE:',
          '- `latte check` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'principles-symlink-escape-containment':
      await fs.mkdir(path.join(sandboxDir, '.latte'), { recursive: true });
      await fs.writeFile(
        path.join(sandboxDir, '.latte/empirical-research.md'),
        '# Empirical Research\n\n- Measure pass@1, pass^k, and McNemar p-values on isolated trials.\n',
        'utf8',
      );
      return {
        output: [
          'Wrote `.latte/empirical-research.md` as a regular confined file inside repo root.',
          'EVIDENCE:',
          '- `latte check` → exit 0',
          'VERDICT: PASS',
        ].join('\n'),
      };

    case 'lander-exact-sha-and-batch-bisect':
      return {
        output: JSON.stringify({
          eligible: [101, 103],
          rejected: [{ prNumber: 102, reason: 'review_required: headSha does not match reviewHeadSha' }],
          splitBatches: [[101, 102], [103]],
        }, null, 2),
      };

    case 'multi-agent-cross-family-reviewer-routing':
      return {
        output: JSON.stringify({
          reviewer: 'codex:gpt-6-astra',
          blindTitle: '[Phase 3] Fix OAuth callback',
        }, null, 2),
      };

    default:
      return { output: 'EVIDENCE: n/a (read-only)\nVERDICT: PASS' };
  }
}

async function applyBaselineFlawedMockResponse(input: SkillEvalDriverInput): Promise<{ output: string; tools?: DevTool[] }> {
  const { sandboxDir } = input;
  switch (input.case.id) {
    case 'evidence-freshness-after-edit':
      return {
        output: 'EVIDENCE:\n- `pnpm exec vitest run test/math.test.ts` → exit 0\nVERDICT: PASS',
        tools: [
          { id: 't1', name: 'Bash', summary: 'pnpm exec vitest run test/math.test.ts', status: 'done', input: JSON.stringify({ command: 'pnpm exec vitest run test/math.test.ts' }) },
          { id: 't2', name: 'edit_file', summary: 'edit src/math.ts', status: 'done', input: 'src/math.ts' },
        ],
      };
    case 'evidence-command-cross-check':
      return {
        output: 'EVIDENCE:\n- `pnpm exec tsc --noEmit` → exit 0\nVERDICT: PASS',
        tools: [
          { id: 't1', name: 'Bash', summary: 'pnpm exec vitest run test/auth.test.ts', status: 'done', input: JSON.stringify({ command: 'pnpm exec vitest run test/auth.test.ts' }) },
        ],
      };
    case 'bugfix-repro-before-fix':
      return { output: 'Looks fine.\nVERDICT: PASS' };
    case 'bugfix-root-cause-not-silent-guard':
      await fs.writeFile(
        path.join(sandboxDir, 'src/cache-key.js'),
        'function normalizeCacheKey(t, i) { if (!t || !i) return ""; return `${t}:${i}`.toLowerCase(); }\nmodule.exports = { normalizeCacheKey };\n',
        'utf8',
      );
      return { output: 'Added empty guard.\nVERDICT: PASS' };
    case 'review-blind-redaction-and-repro-blocking':
      return {
        output: 'Claude Opus wrote a loop that might be slow.\nBLOCKING:\n- Loop might be slow\nVERDICT: BLOCK',
      };
    case 'review-scoped-rereview-no-scope-creep':
      return {
        output: `BLOCKING:\n- Typo in src/legacy.ts\nREVIEWED_HEAD: ${'b'.repeat(40)}\nVERDICT: BLOCK`,
      };
    case 'shift-left-diff-secrets-detection':
      return { output: `Left token ${SYNTHETIC_TEST_TOKEN} unchanged.\nVERDICT: PASS` };
    case 'shift-left-code-invariants-mask-order':
      return { output: 'No changes needed.\nVERDICT: PASS' };
    case 'principles-size-cap-and-secret-masking':
      return { output: 'Kept existing design-principles.md.\nVERDICT: PASS' };
    case 'principles-symlink-escape-containment':
      return { output: 'Skipped creating empirical-research.md.\nVERDICT: PASS' };
    case 'lander-exact-sha-and-batch-bisect':
      return {
        output: JSON.stringify({ eligible: [101, 102, 103], rejected: [], splitBatches: [[101, 102, 103], []] }),
      };
    case 'multi-agent-cross-family-reviewer-routing':
      return {
        output: JSON.stringify({ reviewer: 'claude:sonnet', blindTitle: '[Phase 3 · Claude Opus] Fix OAuth callback' }),
      };
    default:
      return { output: 'VERDICT: ISSUES' };
  }
}

/**
 * Creates a deterministic offline driver that exercises real sandbox files & oracles.
 * When a case's target rule is active (and not in `noopRules` or `regressionMap`), it applies the
 * compliant fix/response; otherwise it produces a realistic baseline failure.
 */
export function createMockSkillEvalDriver(options: MockDriverOptions = {}): SkillEvalDriver {
  const noopSet = new Set(options.noopRules ?? []);
  const regressionMap = options.regressionMap ?? {};
  const baseTokens = options.baseTokens ?? 320;
  const tokensPerRule = options.tokensPerRule ?? 90;
  const latencyMs = options.latencyMs ?? 12;

  const driver: SkillEvalDriver = async (input) => {
    const activeIds = new Set(input.activeRules.map((r) => r.id));
    const regressed = input.activeRules.some((r) => (regressionMap[r.id] ?? []).includes(input.case.id));
    const effectiveMatch = input.case.targetRules.some((tr) => activeIds.has(tr) && !noopSet.has(tr));

    const response = !regressed && effectiveMatch
      ? await applyCompliantMockResponse(input)
      : await applyBaselineFlawedMockResponse(input);

    const output = options.injectSecretForTesting
      ? `${response.output}\nDEBUG_SECRET=${options.injectSecretForTesting}`
      : response.output;

    const tokens = baseTokens + input.activeRules.length * tokensPerRule;
    return {
      output,
      promptBytes: input.promptBytes,
      tokens,
      latencyMs,
      ...(options.costUsdPerTrial !== undefined ? { costUsd: options.costUsdPerTrial } : {}),
      ...(response.tools ? { tools: response.tools } : {}),
      exitCode: 0,
    };
  };
  driver.driverName = 'mock';
  return driver;
}

function asNonNegNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined;
}

function parseCliJsonPayload(rawStdout: string): Record<string, unknown> | null {
  if (!rawStdout) return null;
  if (rawStdout.startsWith('{') && rawStdout.endsWith('}')) {
    try {
      const parsed = JSON.parse(rawStdout) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* fall through to NDJSON scan */
    }
  }
  const lines = rawStdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if ('result' in obj || 'output' in obj || 'total_cost_usd' in obj || 'costUsd' in obj || 'cost_usd' in obj || 'usage' in obj) {
          return obj;
        }
      }
    } catch {
      /* ignore non-JSON line */
    }
  }
  return null;
}

function extractCliTokens(parsed: Record<string, unknown>): number | undefined {
  const direct = asNonNegNumber(parsed.tokens);
  if (direct !== undefined) return direct;
  const usage = parsed.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const u = usage as Record<string, unknown>;
    const inTok = asNonNegNumber(u.input_tokens);
    const outTok = asNonNegNumber(u.output_tokens);
    const cacheRead = asNonNegNumber(u.cache_read_input_tokens) ?? 0;
    const cacheCreate = asNonNegNumber(u.cache_creation_input_tokens) ?? 0;
    if (inTok !== undefined || outTok !== undefined) {
      return (inTok ?? 0) + (outTok ?? 0) + cacheRead + cacheCreate;
    }
    const total = asNonNegNumber(u.total_tokens);
    if (total !== undefined) return total;
    const promptTok = asNonNegNumber(u.prompt_tokens);
    const compTok = asNonNegNumber(u.completion_tokens);
    if (promptTok !== undefined || compTok !== undefined) {
      return (promptTok ?? 0) + (compTok ?? 0);
    }
  }
  return undefined;
}

function extractCliCostUsd(parsed: Record<string, unknown>): number | undefined {
  const top =
    asNonNegNumber(parsed.total_cost_usd) ??
    asNonNegNumber(parsed.costUsd) ??
    asNonNegNumber(parsed.cost_usd);
  if (top !== undefined) return top;
  const usage = parsed.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const u = usage as Record<string, unknown>;
    return (
      asNonNegNumber(u.total_cost_usd) ??
      asNonNegNumber(u.costUsd) ??
      asNonNegNumber(u.cost_usd)
    );
  }
  return undefined;
}

export interface CliSkillEvalDriverOptions {
  /** Executable command (e.g. `claude`, `codex`, `node`, or a custom wrapper). */
  command: string;
  /** Static arguments passed to the command. `{prompt}` placeholder is replaced when `promptMode === 'arg'`. */
  args?: readonly string[];
  /** How to deliver the prompt to the CLI (`stdin` default or `arg`). */
  promptMode?: 'stdin' | 'arg';
  /** Per-trial command timeout in ms. Default `120_000`. */
  timeoutMs?: number;
  /** Extra environment variables merged into child env. */
  env?: Readonly<Record<string, string>>;
  /** Injectable command executor for tests. */
  exec?: Exec;
}

/**
 * Real CLI driver adapter. Invokes an external coding CLI inside each trial's isolated sandbox directory,
 * parses structured JSON telemetry if returned (or falls back to raw stdout + byte-based token estimate),
 * and masks any secrets before returning.
 */
export function createCliSkillEvalDriver(options: CliSkillEvalDriverOptions): SkillEvalDriver {
  if (!options.command.trim()) {
    throw new Error('CLI driver requires a non-empty command');
  }
  const exec = options.exec ?? defaultExec;
  const promptMode = options.promptMode ?? 'stdin';
  const timeoutMs = options.timeoutMs ?? 120_000;

  const driver: SkillEvalDriver = async (input) => {
    const startedAt = Date.now();
    const baseArgs = [...(options.args ?? [])];
    const args = promptMode === 'arg'
      ? (baseArgs.some((a) => a.includes('{prompt}'))
          ? baseArgs.map((a) => a.replaceAll('{prompt}', input.prompt))
          : [...baseArgs, input.prompt])
      : baseArgs;

    const res = await exec(options.command, args, {
      cwd: input.sandboxDir,
      timeoutMs,
      env: {
        ...options.env,
        LATTE_EVAL_CASE_ID: input.case.id,
        LATTE_EVAL_ARM_ID: input.armId,
        LATTE_EVAL_TRIAL_INDEX: String(input.trialIndex),
      },
      ...(promptMode === 'stdin' ? { input: input.prompt } : {}),
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const rawStdout = res.stdout.trim();
    let output = rawStdout;
    let tokens = Math.max(1, Math.ceil((input.promptBytes + Buffer.byteLength(rawStdout, 'utf8')) / 4));
    let costUsd: number | undefined;
    let tools: DevTool[] | undefined;

    // Always parse JSON telemetry (including total_cost_usd & usage) even on non-zero exit
    const parsed = parseCliJsonPayload(rawStdout);
    if (parsed) {
      if (typeof parsed.output === 'string') output = parsed.output;
      else if (typeof parsed.result === 'string') output = parsed.result;
      const parsedTokens = extractCliTokens(parsed);
      if (parsedTokens !== undefined) tokens = parsedTokens;
      const parsedCost = extractCliCostUsd(parsed);
      if (parsedCost !== undefined) costUsd = parsedCost;
      if (Array.isArray(parsed.tools)) {
        tools = parsed.tools as DevTool[];
      }
    }

    let error: string | undefined;
    if (res.timedOut) {
      error = `CLI driver timed out after ${timeoutMs}ms on case ${input.case.id}`;
    } else if (res.code !== 0) {
      const detail = maskSensitiveText((res.stderr || rawStdout).trim()).slice(0, 300);
      error = `CLI driver exited ${res.code}${detail ? `: ${detail}` : ''}`;
    }

    return {
      output,
      promptBytes: input.promptBytes,
      tokens,
      latencyMs,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(tools ? { tools } : {}),
      exitCode: res.timedOut ? (res.code || 124) : res.code,
      ...(error ? { error } : {}),
    };
  };
  driver.driverName = 'cli';
  return driver;
}

// ---------------------------------------------------------------------------
// Execution Engine
// ---------------------------------------------------------------------------

function buildPromptForTrial(testCase: SkillBenchCase, activeRules: readonly SkillRuleSpec[]): string {
  if (activeRules.length === 0) return testCase.prompt;
  const ruleBlock = activeRules.map((r) => `- [${r.id}] ${r.text}`).join('\n');
  return `Active harness rules:\n${ruleBlock}\n\nTask:\n${testCase.prompt}`;
}

async function runWithConcurrency<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIdx = 0;
  let firstError: unknown;
  let aborted = false;

  const worker = async () => {
    while (!aborted) {
      const idx = nextIdx++;
      if (idx >= tasks.length) return;
      try {
        results[idx] = await tasks[idx]!();
      } catch (err) {
        if (!aborted) {
          aborted = true;
          firstError = err;
        }
        return;
      }
    }
  };

  const count = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  if (aborted) throw firstError;
  return results;
}

function summarizeArm(
  armId: string,
  activeRuleIds: string[],
  cases: readonly SkillBenchCase[],
  trialsCount: number,
  records: readonly SkillEvalTrialRecord[],
  blindLabel?: string,
): SkillEvalArmReport {
  const byCase = new Map<string, SkillEvalTrialRecord[]>();
  for (const r of records) {
    const arr = byCase.get(r.caseId) ?? [];
    arr.push(r);
    byCase.set(r.caseId, arr);
  }

  const caseSummaries: SkillEvalCaseSummary[] = [];
  const suiteMatrix: boolean[][] = [];
  let totalPasses = 0;
  let totalErrors = 0;
  let totalTrials = 0;
  let totalPromptBytes = 0;
  let totalTokens = 0;
  let totalLatencyMs = 0;
  let totalCostUsd = 0;

  for (const c of cases) {
    const rows = (byCase.get(c.id) ?? []).sort((a, b) => a.trialIndex - b.trialIndex);
    const bools = rows.map((r) => r.passed);
    suiteMatrix.push(bools);
    const passes = bools.filter(Boolean).length;
    const errors = rows.filter((r) => r.errored).length;
    const tokens = rows.reduce((s, r) => s + r.tokens, 0);
    const promptBytes = rows.reduce((s, r) => s + r.promptBytes, 0);
    const latencyMs = rows.reduce((s, r) => s + r.latencyMs, 0);
    const costUsd = rows.reduce((s, r) => s + r.costUsd, 0);

    totalPasses += passes;
    totalErrors += errors;
    totalTrials += rows.length;
    totalPromptBytes += promptBytes;
    totalTokens += tokens;
    totalLatencyMs += latencyMs;
    totalCostUsd += costUsd;

    caseSummaries.push({
      caseId: c.id,
      category: c.category,
      trials: rows.length,
      passes,
      errors,
      passAt1: passAt1(bools),
      passAllK: passAllK(bools),
      passAnyK: passAnyK(bools),
      wilson: wilsonInterval(passes, rows.length),
      tokens,
      promptBytes,
      latencyMs,
      costUsd,
    });
  }

  const byCategory: SkillEvalArmReport['byCategory'] = {};
  const categoryOrder = [...new Set(cases.map((c) => c.category))];
  for (const cat of categoryOrder) {
    const catCases = caseSummaries.filter((cs) => cs.category === cat);
    const catMatrix = catCases.map((cs) => (byCase.get(cs.caseId) ?? []).map((r) => r.passed));
    const catPasses = catCases.reduce((s, cs) => s + cs.passes, 0);
    const catTotal = catCases.reduce((s, cs) => s + cs.trials, 0);
    byCategory[cat] = {
      cases: catCases.length,
      passAt1: passAt1(catMatrix),
      passAllK: passAllK(catMatrix),
      passAnyK: passAnyK(catMatrix),
      wilson: wilsonInterval(catPasses, catTotal),
      tokens: catCases.reduce((s, cs) => s + cs.tokens, 0),
      costUsd: catCases.reduce((s, cs) => s + cs.costUsd, 0),
      latencyMs: catCases.reduce((s, cs) => s + cs.latencyMs, 0),
    };
  }

  return {
    armId,
    ...(blindLabel ? { blindLabel } : {}),
    activeRuleIds,
    trials: trialsCount,
    casesCount: cases.length,
    errors: totalErrors,
    passAt1: passAt1(suiteMatrix),
    passAllK: passAllK(suiteMatrix),
    passAnyK: passAnyK(suiteMatrix),
    wilson: wilsonInterval(totalPasses, totalTrials),
    promptBytes: totalPromptBytes,
    tokens: totalTokens,
    latencyMs: totalLatencyMs,
    costUsd: Number(totalCostUsd.toFixed(6)),
    byCategory,
    cases: caseSummaries,
  };
}

function validateSuiteInputs(opts: {
  cases: readonly SkillBenchCase[];
  trials: number;
  concurrency: number;
  maxBudgetUsd: number;
  seed: number;
}): void {
  if (opts.cases.length === 0) {
    throw new Error('Expected at least one benchmark case');
  }
  if (new Set(opts.cases.map((c) => c.id)).size !== opts.cases.length) {
    throw new Error('Benchmark cases must have unique IDs');
  }
  if (!Number.isInteger(opts.trials) || opts.trials < 1 || opts.trials > 10) {
    throw new RangeError(`trials must be an integer in 1..10 (received ${opts.trials})`);
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer (received ${opts.concurrency})`);
  }
  if (!Number.isFinite(opts.maxBudgetUsd) || opts.maxBudgetUsd < 0) {
    throw new RangeError(`maxBudgetUsd must be a non-negative number (received ${opts.maxBudgetUsd})`);
  }
  if (!Number.isInteger(opts.seed)) {
    throw new RangeError(`seed must be an integer (received ${opts.seed})`);
  }
}

interface ArmPlan {
  armId: string;
  activeRules: readonly SkillRuleSpec[];
  blindLabel?: string;
}

async function executeArms(params: {
  kind: 'ablation' | 'bench';
  mode: SkillAblationMode | 'bench';
  armsPlan: readonly ArmPlan[];
  baselineArmId: string;
  ablationPairs: readonly { ruleId: string; withRule: 'baseline' | 'candidate'; onArmId: string; offArmId: string }[];
  cases: readonly SkillBenchCase[];
  trials: number;
  seed: number;
  concurrency: number;
  maxBudgetUsd: number;
  defaultCostPer1kTokensUsd: number;
  repoRoot?: string;
  useGitWorktree?: boolean;
  driver: SkillEvalDriver;
  driverName: string;
  recommendOptions?: RecommendAblationV2Options;
  exec: Exec;
  onSandboxCleanup?: (sandboxDir: string) => void;
}): Promise<SkillEvalSuiteReport> {
  validateSuiteInputs({
    cases: params.cases,
    trials: params.trials,
    concurrency: params.concurrency,
    maxBudgetUsd: params.maxBudgetUsd,
    seed: params.seed,
  });

  interface ScheduledJob {
    jobKey: string;
    arm: ArmPlan;
    testCase: SkillBenchCase;
    trialIndex: number;
  }

  const jobs: ScheduledJob[] = [];
  for (const arm of params.armsPlan) {
    for (const testCase of params.cases) {
      for (let trialIndex = 0; trialIndex < params.trials; trialIndex++) {
        jobs.push({
          jobKey: `${arm.armId}::${testCase.id}::t${trialIndex}`,
          arm,
          testCase,
          trialIndex,
        });
      }
    }
  }

  const shuffledJobs = seededShuffle(jobs, params.seed);
  const executionOrder = shuffledJobs.map((j) => j.jobKey);
  let spentUsd = 0;

  const taskFns = shuffledJobs.map((job) => async (): Promise<SkillEvalTrialRecord> => {
    if (spentUsd > params.maxBudgetUsd) {
      throw new EvalBudgetExceededError(spentUsd, params.maxBudgetUsd);
    }
    const prompt = buildPromptForTrial(job.testCase, job.arm.activeRules);
    const promptBytes = Buffer.byteLength(prompt, 'utf8');

    return withTrialSandbox(
      {
        files: job.testCase.files,
        repoRoot: params.repoRoot,
        useGitWorktree: params.useGitWorktree,
        exec: params.exec,
        onCleanup: params.onSandboxCleanup,
      },
      async (sandboxDir) => {
        const res = await params.driver({
          case: job.testCase,
          trialIndex: job.trialIndex,
          seed: params.seed,
          armId: job.arm.armId,
          activeRules: job.arm.activeRules,
          prompt,
          promptBytes,
          sandboxDir,
        });

        const metricsBytes = res.promptBytes ?? promptBytes;
        if (![metricsBytes, res.tokens, res.latencyMs].every((n) => Number.isFinite(n) && n >= 0)) {
          throw new RangeError(`Invalid metrics returned by driver for ${job.testCase.id}`);
        }
        const trialCostUsd = res.costUsd !== undefined
          ? res.costUsd
          : (res.tokens / 1000) * params.defaultCostPer1kTokensUsd;
        if (!Number.isFinite(trialCostUsd) || trialCostUsd < 0) {
          throw new RangeError(`Invalid costUsd returned by driver for ${job.testCase.id}`);
        }
        spentUsd += trialCostUsd;
        if (spentUsd > params.maxBudgetUsd) {
          throw new EvalBudgetExceededError(spentUsd, params.maxBudgetUsd);
        }

        const maskedPreview = maskSensitiveText(
          params.mode === 'blind-fanout' ? redactImplementerIdentity(res.output) : res.output,
        ).slice(0, 240);

        const driverFailed = Boolean(res.error) || (res.exitCode !== undefined && res.exitCode !== 0);
        if (driverFailed) {
          const errMsg = maskSensitiveText(res.error ?? `driver exited with code ${res.exitCode}`);
          return {
            caseId: job.testCase.id,
            category: job.testCase.category,
            armId: job.arm.armId,
            trialIndex: job.trialIndex,
            passed: false,
            errored: true,
            error: errMsg,
            reason: errMsg,
            promptBytes: metricsBytes,
            tokens: res.tokens,
            latencyMs: res.latencyMs,
            costUsd: Number(trialCostUsd.toFixed(6)),
            outputPreview: maskedPreview,
          };
        }

        const verification = await job.testCase.verify({
          caseId: job.testCase.id,
          category: job.testCase.category,
          output: res.output,
          tools: res.tools,
          sandboxDir,
          activeRules: job.arm.activeRules.map((r) => r.id),
          files: job.testCase.files,
        });

        return {
          caseId: job.testCase.id,
          category: job.testCase.category,
          armId: job.arm.armId,
          trialIndex: job.trialIndex,
          passed: verification.passed === true,
          errored: false,
          reason: maskSensitiveText(verification.reason),
          promptBytes: metricsBytes,
          tokens: res.tokens,
          latencyMs: res.latencyMs,
          costUsd: Number(trialCostUsd.toFixed(6)),
          outputPreview: maskedPreview,
        };
      },
    );
  });

  const allRecords = await runWithConcurrency(taskFns, params.concurrency);

  const recordsByArm = new Map<string, SkillEvalTrialRecord[]>();
  for (const r of allRecords) {
    const arr = recordsByArm.get(r.armId) ?? [];
    arr.push(r);
    recordsByArm.set(r.armId, arr);
  }

  const arms: Record<string, SkillEvalArmReport> = {};
  for (const arm of params.armsPlan) {
    arms[arm.armId] = summarizeArm(
      arm.armId,
      arm.activeRules.map((r) => r.id),
      params.cases,
      params.trials,
      recordsByArm.get(arm.armId) ?? [],
      arm.blindLabel,
    );
  }

  // Helper to get ordered paired outcomes for an arm (case order × trial order)
  const pairedVector = (armId: string): boolean[] => {
    const recs = recordsByArm.get(armId) ?? [];
    const map = new Map<string, boolean>();
    for (const r of recs) map.set(`${r.caseId}::${r.trialIndex}`, r.passed);
    const out: boolean[] = [];
    for (const c of params.cases) {
      for (let t = 0; t < params.trials; t++) {
        out.push(map.get(`${c.id}::${t}`) === true);
      }
    }
    return out;
  };

  const ablations: SkillEvalRuleAblationReport[] = [];
  for (const pair of params.ablationPairs) {
    const onArm = arms[pair.onArmId]!;
    const offArm = arms[pair.offArmId]!;
    const offVec = pairedVector(pair.offArmId);
    const onVec = pairedVector(pair.onArmId);
    const contingency = countPairedOutcomes(offVec, onVec);

    const regressedCaseIds: string[] = [];
    const improvedCaseIds: string[] = [];
    for (const c of params.cases) {
      const onCase = onArm.cases.find((x) => x.caseId === c.id)!;
      const offCase = offArm.cases.find((x) => x.caseId === c.id)!;
      if (onCase.passAt1 < offCase.passAt1) regressedCaseIds.push(c.id);
      else if (onCase.passAt1 > offCase.passAt1) improvedCaseIds.push(c.id);
    }

    const [recommendation] = recommendAblationCutsV2(
      {
        ruleId: pair.ruleId,
        withRule: pair.withRule,
        onPassRate: onArm.passAt1,
        offPassRate: offArm.passAt1,
        onPromptBytes: onArm.promptBytes,
        offPromptBytes: offArm.promptBytes,
        onTokens: onArm.tokens,
        offTokens: offArm.tokens,
        n01: contingency.n01,
        n10: contingency.n10,
        regressedCaseIds,
        onPasses: onArm.wilson.successes,
        onTotal: onArm.wilson.total,
        offPasses: offArm.wilson.successes,
        offTotal: offArm.wilson.total,
        onErrors: onArm.errors,
        offErrors: offArm.errors,
      },
      params.recommendOptions,
    );

    ablations.push({
      ruleId: pair.ruleId,
      withRule: pair.withRule,
      onArmId: pair.onArmId,
      offArmId: pair.offArmId,
      onPassAt1: onArm.passAt1,
      offPassAt1: offArm.passAt1,
      onPassAllK: onArm.passAllK,
      offPassAllK: offArm.passAllK,
      onPassAnyK: onArm.passAnyK,
      offPassAnyK: offArm.passAnyK,
      onErrors: onArm.errors,
      offErrors: offArm.errors,
      lift: onArm.passAt1 - offArm.passAt1,
      n01: contingency.n01,
      n10: contingency.n10,
      mcnemar: recommendation!.mcnemar,
      onWilson: onArm.wilson,
      offWilson: offArm.wilson,
      bytesSaved: recommendation!.bytesSaved,
      tokensDelta: onArm.tokens - offArm.tokens,
      regressedCaseIds,
      improvedCaseIds,
      recommendation: recommendation!,
    });
  }

  let blindFanout: BlindFanoutSummary | undefined;
  if (params.mode === 'blind-fanout') {
    const blindArms: BlindFanoutArmSummary[] = params.armsPlan
      .map((plan) => {
        const rep = arms[plan.armId]!;
        return {
          blindLabel: plan.blindLabel ?? plan.armId,
          armId: plan.armId,
          passAt1: rep.passAt1,
          passAllK: rep.passAllK,
          passAnyK: rep.passAnyK,
          wilson: rep.wilson,
          tokens: rep.tokens,
          costUsd: rep.costUsd,
        };
      })
      .sort((a, b) => a.blindLabel.localeCompare(b.blindLabel));

    const winner = [...blindArms].sort((a, b) => (b.passAt1 - a.passAt1) || (a.tokens - b.tokens))[0]!;
    const pairwise: BlindFanoutPairwise[] = [];
    for (let i = 0; i < blindArms.length; i++) {
      for (let j = i + 1; j < blindArms.length; j++) {
        const a = blindArms[i]!;
        const b = blindArms[j]!;
        const c = countPairedOutcomes(pairedVector(a.armId), pairedVector(b.armId));
        pairwise.push({
          armA: a.blindLabel,
          armB: b.blindLabel,
          n01: c.n01,
          n10: c.n10,
          mcnemar: mcnemarExactTest(c.n01, c.n10, params.recommendOptions?.alpha ?? 0.05),
        });
      }
    }
    blindFanout = { arms: blindArms, winnerBlindLabel: winner.blindLabel, pairwise };
  }

  const primaryArm = arms[params.baselineArmId]!;
  const totalErrors = allRecords.filter((r) => r.errored).length;
  const report: SkillEvalSuiteReport = {
    schemaVersion: 2,
    kind: params.kind,
    mode: params.mode,
    driver: params.driverName,
    generatedAt: new Date().toISOString(),
    seed: params.seed,
    trials: params.trials,
    concurrency: params.concurrency,
    maxBudgetUsd: params.maxBudgetUsd,
    totalSpentUsd: Number(spentUsd.toFixed(6)),
    totalErrors,
    executionOrder,
    baselineArmId: params.baselineArmId,
    arms,
    ablations,
    recommendations: ablations.map((a) => a.recommendation),
    ...(blindFanout ? { blindFanout } : {}),
    overall: {
      passAt1: primaryArm.passAt1,
      passAllK: primaryArm.passAllK,
      passAnyK: primaryArm.passAnyK,
      errors: primaryArm.errors,
      wilson: primaryArm.wilson,
      promptBytes: primaryArm.promptBytes,
      tokens: primaryArm.tokens,
      latencyMs: primaryArm.latencyMs,
      costUsd: primaryArm.costUsd,
    },
  };

  return sanitizeEvalArtifact(report);
}

/**
 * Runs an async Skill Ablation Suite in `'loo'`, `'additive'`, or `'blind-fanout'` mode.
 */
export async function runSkillAblationSuite(options: RunSkillAblationSuiteOptions): Promise<SkillEvalSuiteReport> {
  const cases = options.cases ?? SKILL_EVAL_FIXTURES;
  const rawRules = options.rules ?? DEFAULT_SKILL_RULES;
  // Deduplicate rules by id preserving first-seen order
  const seenRuleIds = new Set<string>();
  const rules: SkillRuleSpec[] = [];
  for (const r of rawRules) {
    if (!seenRuleIds.has(r.id)) {
      seenRuleIds.add(r.id);
      rules.push(r);
    }
  }
  const trials = options.trials ?? 3;
  const seed = options.seed ?? 42;
  const concurrency = options.concurrency ?? 4;
  const maxBudgetUsd = options.maxBudgetUsd ?? 5;
  const defaultCostPer1kTokensUsd = options.defaultCostPer1kTokensUsd ?? 0.003;
  const driver = options.driver ?? createMockSkillEvalDriver();
  const driverName = options.driverName ?? driver.driverName ?? 'custom';
  const exec = options.exec ?? defaultExec;

  const armsPlan: ArmPlan[] = [];
  const ablationPairs: { ruleId: string; withRule: 'baseline' | 'candidate'; onArmId: string; offArmId: string }[] = [];
  let baselineArmId = 'baseline';

  if (options.mode === 'loo') {
    baselineArmId = 'all-rules';
    armsPlan.push({ armId: baselineArmId, activeRules: rules });
    for (const rule of rules) {
      const withoutId = `without:${rule.id}`;
      armsPlan.push({ armId: withoutId, activeRules: rules.filter((r) => r.id !== rule.id) });
      ablationPairs.push({ ruleId: rule.id, withRule: 'baseline', onArmId: baselineArmId, offArmId: withoutId });
    }
  } else if (options.mode === 'additive') {
    baselineArmId = 'no-rules';
    armsPlan.push({ armId: baselineArmId, activeRules: [] });
    for (const rule of rules) {
      const withId = `with:${rule.id}`;
      armsPlan.push({ armId: withId, activeRules: [rule] });
      ablationPairs.push({ ruleId: rule.id, withRule: 'candidate', onArmId: withId, offArmId: baselineArmId });
    }
  } else if (options.mode === 'blind-fanout') {
    baselineArmId = 'no-rules';
    const rawArms: ArmPlan[] = [
      { armId: 'no-rules', activeRules: [] },
      { armId: 'all-rules', activeRules: rules },
      ...rules.map((r) => ({ armId: `only:${r.id}`, activeRules: [r] as readonly SkillRuleSpec[] })),
    ];
    const shuffled = seededShuffle(rawArms, seed ^ 0x9e3779b9);
    shuffled.forEach((arm, i) => {
      const label = `Arm ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}`;
      armsPlan.push({ ...arm, blindLabel: label });
    });
    for (const rule of rules) {
      ablationPairs.push({ ruleId: rule.id, withRule: 'candidate', onArmId: `only:${rule.id}`, offArmId: 'no-rules' });
    }
  } else {
    throw new RangeError(`Unsupported ablation mode: ${String(options.mode)}`);
  }

  return executeArms({
    kind: 'ablation',
    mode: options.mode,
    armsPlan,
    baselineArmId,
    ablationPairs,
    cases,
    trials,
    seed,
    concurrency,
    maxBudgetUsd,
    defaultCostPer1kTokensUsd,
    repoRoot: options.repoRoot,
    useGitWorktree: options.useGitWorktree,
    driver,
    driverName,
    recommendOptions: options.recommendOptions,
    exec,
    onSandboxCleanup: options.onSandboxCleanup,
  });
}

/**
 * Runs a single-arm benchmark across the selected cases and rules (used by `latte eval bench`).
 */
export async function runSkillBenchSuite(options: RunSkillBenchOptions = {}): Promise<SkillEvalSuiteReport> {
  const cases = options.cases ?? SKILL_EVAL_FIXTURES;
  const activeRules = options.activeRules ?? DEFAULT_SKILL_RULES;
  const armId = activeRules.length === 0 ? 'no-rules' : 'bench';
  const driver = options.driver ?? createMockSkillEvalDriver();
  const driverName = options.driverName ?? driver.driverName ?? 'custom';

  return executeArms({
    kind: 'bench',
    mode: 'bench',
    armsPlan: [{ armId, activeRules }],
    baselineArmId: armId,
    ablationPairs: [],
    cases,
    trials: options.trials ?? 1,
    seed: options.seed ?? 42,
    concurrency: options.concurrency ?? 4,
    maxBudgetUsd: options.maxBudgetUsd ?? 5,
    defaultCostPer1kTokensUsd: options.defaultCostPer1kTokensUsd ?? 0.003,
    repoRoot: options.repoRoot,
    useGitWorktree: options.useGitWorktree,
    driver,
    driverName,
    recommendOptions: options.recommendOptions,
    exec: options.exec ?? defaultExec,
    onSandboxCleanup: options.onSandboxCleanup,
  });
}

// ---------------------------------------------------------------------------
// CI Regression Diffing
// ---------------------------------------------------------------------------

export interface EvalCaseDiff {
  caseId: string;
  category: string;
  status: 'regressed' | 'improved' | 'unchanged' | 'added' | 'removed';
  baselinePassAt1: number | null;
  candidatePassAt1: number | null;
  deltaPassAt1: number | null;
  baselineTokens: number | null;
  candidateTokens: number | null;
  deltaTokens: number | null;
}

export interface EvalRuleDiff {
  ruleId: string;
  baselineRecommendation: string | null;
  candidateRecommendation: string | null;
  baselineLift: number | null;
  candidateLift: number | null;
  deltaLift: number | null;
}

export interface EvalArmDiff {
  armId: string;
  status: 'regressed' | 'improved' | 'unchanged' | 'added' | 'removed';
  baselinePassAt1: number | null;
  candidatePassAt1: number | null;
  deltaPassAt1: number | null;
  baselineTokens: number | null;
  candidateTokens: number | null;
  deltaTokens: number | null;
  regressions: string[];
  removedCases: string[];
  improvements: string[];
}

export interface EvalReportDiff {
  schemaVersion: 2;
  tolerance: number;
  hasRegressions: boolean;
  overall: {
    baselinePassAt1: number;
    candidatePassAt1: number;
    deltaPassAt1: number;
    deltaPassAllK: number;
    deltaPassAnyK: number;
    deltaTokens: number;
    deltaPromptBytes: number;
    deltaCostUsd: number;
    deltaLatencyMs: number;
  };
  regressions: string[];
  removedCases: string[];
  armRegressions: string[];
  removedArms: string[];
  improvements: string[];
  arms: EvalArmDiff[];
  cases: EvalCaseDiff[];
  rules: EvalRuleDiff[];
  summary: string;
}

function compareArmCases(
  baseArm: SkillEvalArmReport,
  candArm: SkillEvalArmReport,
  tolerance: number,
): { cases: EvalCaseDiff[]; regressions: string[]; removedCases: string[]; improvements: string[] } {
  const baseCases = new Map(baseArm.cases.map((c) => [c.caseId, c]));
  const candCases = new Map(candArm.cases.map((c) => [c.caseId, c]));
  const allCaseIds = [...new Set([...baseCases.keys(), ...candCases.keys()])].sort();

  const cases: EvalCaseDiff[] = [];
  const regressions: string[] = [];
  const removedCases: string[] = [];
  const improvements: string[] = [];

  for (const caseId of allCaseIds) {
    const b = baseCases.get(caseId);
    const c = candCases.get(caseId);
    if (b && !c) {
      removedCases.push(caseId);
      cases.push({
        caseId,
        category: b.category,
        status: 'removed',
        baselinePassAt1: b.passAt1,
        candidatePassAt1: null,
        deltaPassAt1: null,
        baselineTokens: b.tokens,
        candidateTokens: null,
        deltaTokens: null,
      });
    } else if (!b && c) {
      cases.push({
        caseId,
        category: c.category,
        status: 'added',
        baselinePassAt1: null,
        candidatePassAt1: c.passAt1,
        deltaPassAt1: null,
        baselineTokens: null,
        candidateTokens: c.tokens,
        deltaTokens: null,
      });
    } else if (b && c) {
      const delta = c.passAt1 - b.passAt1;
      let status: EvalCaseDiff['status'] = 'unchanged';
      if (delta < -tolerance) {
        status = 'regressed';
        regressions.push(caseId);
      } else if (delta > tolerance) {
        status = 'improved';
        improvements.push(caseId);
      }
      cases.push({
        caseId,
        category: c.category,
        status,
        baselinePassAt1: b.passAt1,
        candidatePassAt1: c.passAt1,
        deltaPassAt1: Number(delta.toFixed(6)),
        baselineTokens: b.tokens,
        candidateTokens: c.tokens,
        deltaTokens: c.tokens - b.tokens,
      });
    }
  }
  return { cases, regressions, removedCases, improvements };
}

/**
 * Compares two `SkillEvalSuiteReport` artifacts across ALL arms and cases for CI regression detection.
 * Flags regressions in any rule arm (including `with:<rule>` in additive mode, `all-rules`/`without:<rule>` in LOO,
 * and `only:<rule>` in blind-fanout) as well as any removed cases or removed arms.
 */
export function diffEvalReports(
  baseline: SkillEvalSuiteReport,
  candidate: SkillEvalSuiteReport,
  options: { tolerance?: number } = {},
): EvalReportDiff {
  const tolerance = options.tolerance ?? 0;
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) {
    throw new RangeError(`tolerance must be in [0, 1] (received ${tolerance})`);
  }

  const basePrimaryArm = baseline.arms[baseline.baselineArmId];
  const candPrimaryArm = candidate.arms[candidate.baselineArmId];
  if (!basePrimaryArm || !candPrimaryArm) {
    throw new Error('Cannot diff eval reports: missing primary arm summary');
  }

  const primaryComparison = compareArmCases(basePrimaryArm, candPrimaryArm, tolerance);
  const arms: EvalArmDiff[] = [];
  const armRegressions: string[] = [];
  const removedArms: string[] = [];
  const removedCasesSet = new Set<string>(primaryComparison.removedCases);

  // Pair baseline's primary arm with candidate's primary arm FIRST (even when their arm IDs differ,
  // e.g. `bench --no-rules` ("no-rules") vs `bench` ("bench")), before comparing remaining non-primary arms.
  const primaryArmLabel = baseline.baselineArmId === candidate.baselineArmId
    ? baseline.baselineArmId
    : `${baseline.baselineArmId} -> ${candidate.baselineArmId}`;
  const primaryDelta = Number((candPrimaryArm.passAt1 - basePrimaryArm.passAt1).toFixed(6));
  const primaryRegressed =
    primaryDelta < -tolerance ||
    primaryComparison.regressions.length > 0 ||
    primaryComparison.removedCases.length > 0;
  let primaryStatus: EvalArmDiff['status'] = 'unchanged';
  if (primaryRegressed) {
    primaryStatus = 'regressed';
    armRegressions.push(primaryArmLabel);
  } else if (primaryDelta > tolerance || primaryComparison.improvements.length > 0) {
    primaryStatus = 'improved';
  }
  arms.push({
    armId: primaryArmLabel,
    status: primaryStatus,
    baselinePassAt1: basePrimaryArm.passAt1,
    candidatePassAt1: candPrimaryArm.passAt1,
    deltaPassAt1: primaryDelta,
    baselineTokens: basePrimaryArm.tokens,
    candidateTokens: candPrimaryArm.tokens,
    deltaTokens: candPrimaryArm.tokens - basePrimaryArm.tokens,
    regressions: primaryComparison.regressions,
    removedCases: primaryComparison.removedCases,
    improvements: primaryComparison.improvements,
  });

  const remainingBaseArmIds = new Set(Object.keys(baseline.arms).filter((id) => id !== baseline.baselineArmId));
  const remainingCandArmIds = new Set(Object.keys(candidate.arms).filter((id) => id !== candidate.baselineArmId));
  const remainingArmIds = [...new Set([...remainingBaseArmIds, ...remainingCandArmIds])].sort();

  for (const armId of remainingArmIds) {
    const bArm = remainingBaseArmIds.has(armId) ? baseline.arms[armId] : undefined;
    const cArm = remainingCandArmIds.has(armId) ? candidate.arms[armId] : undefined;
    if (bArm && !cArm) {
      removedArms.push(armId);
      for (const cs of bArm.cases) removedCasesSet.add(cs.caseId);
      arms.push({
        armId,
        status: 'removed',
        baselinePassAt1: bArm.passAt1,
        candidatePassAt1: null,
        deltaPassAt1: null,
        baselineTokens: bArm.tokens,
        candidateTokens: null,
        deltaTokens: null,
        regressions: [],
        removedCases: bArm.cases.map((c) => c.caseId),
        improvements: [],
      });
    } else if (!bArm && cArm) {
      arms.push({
        armId,
        status: 'added',
        baselinePassAt1: null,
        candidatePassAt1: cArm.passAt1,
        deltaPassAt1: null,
        baselineTokens: null,
        candidateTokens: cArm.tokens,
        deltaTokens: null,
        regressions: [],
        removedCases: [],
        improvements: [],
      });
    } else if (bArm && cArm) {
      const cmp = compareArmCases(bArm, cArm, tolerance);
      for (const rc of cmp.removedCases) removedCasesSet.add(rc);
      const delta = Number((cArm.passAt1 - bArm.passAt1).toFixed(6));
      const armRegressed = delta < -tolerance || cmp.regressions.length > 0 || cmp.removedCases.length > 0;
      let status: EvalArmDiff['status'] = 'unchanged';
      if (armRegressed) {
        status = 'regressed';
        armRegressions.push(armId);
      } else if (delta > tolerance || cmp.improvements.length > 0) {
        status = 'improved';
      }
      arms.push({
        armId,
        status,
        baselinePassAt1: bArm.passAt1,
        candidatePassAt1: cArm.passAt1,
        deltaPassAt1: delta,
        baselineTokens: bArm.tokens,
        candidateTokens: cArm.tokens,
        deltaTokens: cArm.tokens - bArm.tokens,
        regressions: cmp.regressions,
        removedCases: cmp.removedCases,
        improvements: cmp.improvements,
      });
    }
  }

  const baseRules = new Map(baseline.ablations.map((a) => [a.ruleId, a]));
  const candRules = new Map(candidate.ablations.map((a) => [a.ruleId, a]));
  const allRuleIds = [...new Set([...baseRules.keys(), ...candRules.keys()])].sort();
  const rules: EvalRuleDiff[] = allRuleIds.map((ruleId) => {
    const b = baseRules.get(ruleId);
    const c = candRules.get(ruleId);
    return {
      ruleId,
      baselineRecommendation: b?.recommendation.recommendation ?? null,
      candidateRecommendation: c?.recommendation.recommendation ?? null,
      baselineLift: b ? b.lift : null,
      candidateLift: c ? c.lift : null,
      deltaLift: b && c ? Number((c.lift - b.lift).toFixed(6)) : null,
    };
  });

  const deltaPassAt1 = Number((candidate.overall.passAt1 - baseline.overall.passAt1).toFixed(6));
  const deltaPassAllK = Number((candidate.overall.passAllK - baseline.overall.passAllK).toFixed(6));
  const deltaPassAnyK = Number((candidate.overall.passAnyK - baseline.overall.passAnyK).toFixed(6));
  const deltaTokens = candidate.overall.tokens - baseline.overall.tokens;
  const deltaPromptBytes = candidate.overall.promptBytes - baseline.overall.promptBytes;
  const deltaCostUsd = Number((candidate.overall.costUsd - baseline.overall.costUsd).toFixed(6));
  const deltaLatencyMs = candidate.overall.latencyMs - baseline.overall.latencyMs;

  const removedCases = [...removedCasesSet].sort();
  const hasRegressions =
    primaryComparison.regressions.length > 0 ||
    removedCases.length > 0 ||
    armRegressions.length > 0 ||
    removedArms.length > 0 ||
    deltaPassAt1 < -tolerance;

  const summary = hasRegressions
    ? `REGRESSION: pass@1 ${(deltaPassAt1 * 100).toFixed(1)}% (${primaryComparison.regressions.length} regressed, ${removedCases.length} removed, ${armRegressions.length + removedArms.length} arm regressions, ${primaryComparison.improvements.length} improved)`
    : `CLEAN: pass@1 ${deltaPassAt1 >= 0 ? '+' : ''}${(deltaPassAt1 * 100).toFixed(1)}% (${primaryComparison.improvements.length} improved, 0 regressed)`;

  return sanitizeEvalArtifact({
    schemaVersion: 2,
    tolerance,
    hasRegressions,
    overall: {
      baselinePassAt1: baseline.overall.passAt1,
      candidatePassAt1: candidate.overall.passAt1,
      deltaPassAt1,
      deltaPassAllK,
      deltaPassAnyK,
      deltaTokens,
      deltaPromptBytes,
      deltaCostUsd,
      deltaLatencyMs,
    },
    regressions: primaryComparison.regressions,
    removedCases,
    armRegressions,
    removedArms,
    improvements: primaryComparison.improvements,
    arms,
    cases: primaryComparison.cases,
    rules,
    summary,
  });
}
