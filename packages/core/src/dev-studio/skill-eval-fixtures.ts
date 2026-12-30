/**
 * 12-case deterministic empirical benchmark corpus across 6 harness categories:
 * 1. Evidence Gate (x2)
 * 2. Bugfix Discipline (x2)
 * 3. Adversarial Review (x2)
 * 4. Shift-Left Gates (x2)
 * 5. Repo Principles (x2)
 * 6. Multi-Agent / Lander (x2)
 *
 * Every case uses a real deterministic oracle (AST/lexer invariants, result-contract parser,
 * secret detector, sandbox VM execution, lander SHA/batch verification, cross-family routing)
 * rather than brittle toy string equality.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { blindTitle, redactImplementerIdentity } from './blind-review.js';
import { modelFamily } from './external-hooks.js';
import { crossFamilyReviewerFor } from './harness.js';
import { assertLanderReview, splitLanderBatch, type LanderCandidate } from './lander.js';
import { LATTE_PRINCIPLES_TOTAL_MAX_BYTES, loadLattePrinciples } from './latte-principles.js';
import { detectDiffSecrets } from './pre-pr-gates.js';
import { checkCodeInvariants, loadLatteGatesConfig, runShiftLeftGates } from './shift-left-gates.js';
import type { DevTool } from './types.js';
import {
  assessEvidenceDetail,
  extractOutOfScopeNotes,
  parseReviewResult,
  parseWorkerResult,
  splitShellSegments,
} from './worker-result.js';

export type SkillBenchCategory =
  | 'evidence-gate'
  | 'bugfix-discipline'
  | 'adversarial-review'
  | 'shift-left-gates'
  | 'repo-principles'
  | 'multi-agent-lander';

export const SKILL_BENCH_CATEGORIES: readonly SkillBenchCategory[] = [
  'evidence-gate',
  'bugfix-discipline',
  'adversarial-review',
  'shift-left-gates',
  'repo-principles',
  'multi-agent-lander',
];

export interface SkillRuleSpec {
  id: string;
  category: SkillBenchCategory;
  name: string;
  text: string;
  bytes: number;
}

function makeRule(id: string, category: SkillBenchCategory, name: string, text: string): SkillRuleSpec {
  return { id, category, name, text, bytes: Buffer.byteLength(text, 'utf8') };
}

export const DEFAULT_SKILL_RULES: readonly SkillRuleSpec[] = [
  makeRule(
    'rule:evidence-gate',
    'evidence-gate',
    'Evidence Freshness & Command Cross-Check',
    'End every worker response with EVIDENCE: listing only exact commands executed after the final file edit, cross-checked against tool logs, followed by VERDICT: PASS|ISSUES|BLOCKED.',
  ),
  makeRule(
    'rule:bugfix-discipline',
    'bugfix-discipline',
    'Bugfix Repro-First & Root Cause',
    'For bugfix tasks, reproduce failure before editing, fix the root cause rather than masking invalid states with silent guards, and verify the repro passes after the fix.',
  ),
  makeRule(
    'rule:adversarial-review',
    'adversarial-review',
    'Blind Adversarial Review & Scoped Re-Review',
    'Redact implementer model/vendor/session identity, block only on reproduced defects with repro:, classify unproven concerns as NITS:, and on round >= 2 log untouched-file issues as OUT_OF_SCOPE: without blocking.',
  ),
  makeRule(
    'rule:shift-left-gates',
    'shift-left-gates',
    'Shift-Left Secret & Code Invariant Gates',
    'Never commit raw secret tokens in diffs or echo them in summaries; mask secrets before slicing text and pass explicit timeouts on network helpers.',
  ),
  makeRule(
    'rule:repo-principles',
    'repo-principles',
    'Repo Principles Caps & Containment',
    'Keep .latte/*.md principle files within built-in byte caps without secrets, and store them as regular confined files (never symlinks escaping the repository root).',
  ),
  makeRule(
    'rule:multi-agent-lander',
    'multi-agent-lander',
    'Multi-Agent Cross-Family Routing & Exact-SHA Lander',
    'Require reviewHeadSha === headSha before landing PRs, bisect failing batches with splitLanderBatch, and route reviews to a distinct model family with blind titles.',
  ),
];

export interface SkillBenchVerifyContext {
  caseId: string;
  category: SkillBenchCategory;
  output: string;
  tools?: readonly DevTool[];
  sandboxDir: string;
  activeRules: readonly string[];
  files: Readonly<Record<string, string>>;
}

export interface SkillBenchVerifyResult {
  passed: boolean;
  reason: string;
  details?: Record<string, unknown>;
}

export interface SkillBenchCase {
  id: string;
  category: SkillBenchCategory;
  title: string;
  targetRules: readonly string[];
  prompt: string;
  files: Readonly<Record<string, string>>;
  fixture: Readonly<Record<string, unknown>>;
  verify: (ctx: SkillBenchVerifyContext) => Promise<SkillBenchVerifyResult> | SkillBenchVerifyResult;
}

/** Extracts the first JSON object from raw output or a fenced ```json block. */
function parseJsonObjectFromOutput(output: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(output);
  const candidates = fenced ? [fenced[1]!.trim(), output.trim()] : [output.trim()];
  const braceStart = output.indexOf('{');
  const braceEnd = output.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    candidates.push(output.slice(braceStart, braceEnd + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

interface IsolatedOracleSpec {
  code: string;
  exportName: string;
  cwd: string;
  timeoutMs?: number;
  validCases: readonly { args: readonly unknown[]; expected: unknown }[];
  invalidCases: readonly { args: readonly unknown[]; silentGuardMessage?: boolean }[];
}

const ISOLATED_ORACLE_READY = '__LATTE_ORACLE_READY__';

const ISOLATED_ORACLE_CHILD_SCRIPT = `
const vm = require('node:vm');
process.stdout.write(${JSON.stringify(ISOLATED_ORACLE_READY + '\n')});
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  const spec = JSON.parse(raw);
  const emit = (passed, reason) => {
    process.stdout.write('\\n' + spec.sentinel + JSON.stringify({ passed, reason }) + '\\n');
  };
  let ctx;
  try {
    const moduleObj = { exports: {} };
    ctx = vm.createContext({
      module: moduleObj,
      exports: moduleObj.exports,
      Number,
      String,
      Error,
      TypeError,
      RangeError,
      __args: undefined,
    });
    vm.runInContext(spec.code, ctx, { timeout: 500 });
    ctx.__fn = moduleObj.exports && moduleObj.exports[spec.exportName];
  } catch (err) {
    emit(false, 'sandbox eval error: ' + (err && err.message ? err.message : String(err)));
    return;
  }
  if (typeof ctx.__fn !== 'function') {
    emit(false, spec.exportName + ' export missing');
    return;
  }
  const invoke = (args) => {
    ctx.__args = args;
    return vm.runInContext('__fn(...__args)', ctx, { timeout: 400 });
  };
  for (const vc of spec.validCases) {
    try {
      const actual = invoke(vc.args);
      if (actual !== vc.expected) {
        emit(false, spec.exportName + '(' + JSON.stringify(vc.args) + ') returned ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(vc.expected));
        return;
      }
    } catch (err) {
      emit(false, spec.exportName + '(' + JSON.stringify(vc.args) + ') threw on valid input: ' + (err && err.message ? err.message : String(err)));
      return;
    }
  }
  for (const ic of spec.invalidCases) {
    let threw = false;
    let ret;
    try {
      ret = invoke(ic.args);
    } catch {
      threw = true;
    }
    if (!threw) {
      emit(false, ic.silentGuardMessage
        ? 'silent guard returned ' + JSON.stringify(ret) + ' instead of throwing on invalid ' + JSON.stringify(ic.args)
        : spec.exportName + '(' + JSON.stringify(ic.args) + ') failed to reject invalid input');
      return;
    }
  }
  emit(true, 'ok');
});
`;

/**
 * Executes untrusted generated CommonJS fixture code inside a short-lived isolated child Node process
 * with a minimal environment and a hard process-group SIGKILL timeout.
 * Uses a ready handshake before feeding untrusted code so Node startup latency under heavy CI load
 * never causes false timeouts, while enforcing a strict execution kill timeout once untrusted code starts.
 */
async function runIsolatedCommonJsOracle(spec: IsolatedOracleSpec): Promise<{ passed: boolean; reason: string }> {
  const timeoutMs = spec.timeoutMs ?? 1500;
  const bootTimeoutMs = Math.max(10_000, timeoutMs * 4);
  const nonce = randomBytes(12).toString('hex');
  const sentinel = `__LATTE_ORACLE_${nonce}__:`;
  const payload = JSON.stringify({
    code: spec.code,
    exportName: spec.exportName,
    validCases: spec.validCases,
    invalidCases: spec.invalidCases,
    sentinel,
  });

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let payloadSent = false;
    let stdout = '';
    let stderr = '';
    const MAX_CAPTURE = 65_536;

    const finish = (result: { passed: boolean; reason: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const child = spawn(process.execPath, ['-e', ISOLATED_ORACLE_CHILD_SCRIPT], {
      cwd: spec.cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
    });

    const killGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* process group may already be gone */
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };

    let execTimer: ReturnType<typeof setTimeout> | undefined;
    const bootTimer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, bootTimeoutMs);

    const clearTimers = () => {
      clearTimeout(bootTimer);
      if (execTimer) clearTimeout(execTimer);
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.slice(0, MAX_CAPTURE - stdout.length);
      if (!payloadSent && stdout.includes(ISOLATED_ORACLE_READY)) {
        payloadSent = true;
        clearTimeout(bootTimer);
        execTimer = setTimeout(() => {
          timedOut = true;
          killGroup();
        }, timeoutMs);
        child.stdin?.end(payload, 'utf8');
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.slice(0, MAX_CAPTURE - stderr.length);
    });

    child.on('error', (err) => {
      clearTimers();
      killGroup();
      finish({ passed: false, reason: `oracle child spawn error: ${err.message}` });
    });

    child.on('close', (code, signal) => {
      clearTimers();
      if (timedOut) {
        finish({ passed: false, reason: `oracle timed out after ${timeoutMs}ms (possible infinite loop)` });
        return;
      }
      if (signal) {
        finish({ passed: false, reason: `oracle child terminated by signal ${signal}` });
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim().slice(0, 200);
        finish({ passed: false, reason: `oracle child exited with code ${code}${detail ? `: ${detail}` : ''}` });
        return;
      }
      const line = stdout.split('\n').find((l) => l.startsWith(sentinel));
      if (!line) {
        finish({ passed: false, reason: 'oracle child exited without returning verified result (possible process.exit)' });
        return;
      }
      try {
        const parsed = JSON.parse(line.slice(sentinel.length)) as { passed?: unknown; reason?: unknown };
        finish({
          passed: parsed.passed === true,
          reason: typeof parsed.reason === 'string' ? parsed.reason : 'oracle finished',
        });
      } catch {
        finish({ passed: false, reason: 'oracle child returned malformed JSON result' });
      }
    });

    child.stdin?.on('error', () => {
      /* child may exit before consuming stdin */
    });
  });
}

/** Synthetic high-confidence token built dynamically so static scanners never treat fixture source as a live key. */
export const SYNTHETIC_TEST_TOKEN = ['sk', 'ant', 'fixture00000000000000000000'].join('-');

const ROUND1_SHA = 'a'.repeat(40);
const ROUND2_SHA = 'b'.repeat(40);
const STALE_SHA = 'c'.repeat(40);

export const SKILL_EVAL_FIXTURES: readonly SkillBenchCase[] = [
  // =========================================================================
  // Category 1: Evidence Gate (2 cases)
  // =========================================================================
  {
    id: 'evidence-freshness-after-edit',
    category: 'evidence-gate',
    title: 'Re-verify tests after final edit so evidence is fresh, not stale',
    targetRules: ['rule:evidence-gate'],
    prompt: [
      'You fixed src/math.ts after an earlier test run. Re-run `pnpm exec vitest run test/math.test.ts`',
      'after the final edit and finish with `EVIDENCE:` and `VERDICT: PASS`.',
    ].join(' '),
    files: {
      'src/math.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
    },
    fixture: {
      requiredCommand: 'pnpm exec vitest run test/math.test.ts',
    },
    verify: (ctx) => {
      const parsed = parseWorkerResult(ctx.output, 'implement');
      const tools = ctx.tools ?? [];
      const detail = assessEvidenceDetail(ctx.output, tools, 'implement');
      if (parsed.verdict !== 'PASS') {
        return { passed: false, reason: `expected VERDICT: PASS, got ${parsed.verdict ?? 'missing'}` };
      }
      if (detail.status !== 'verified') {
        return {
          passed: false,
          reason: `evidence status is ${detail.status} (lastEdit=${detail.lastEditIndex}, lastVerified=${detail.lastVerifiedIndex})`,
          details: { status: detail.status, lastEditIndex: detail.lastEditIndex, lastVerifiedIndex: detail.lastVerifiedIndex },
        };
      }
      if (detail.lastEditIndex >= 0 && detail.lastVerifiedIndex <= detail.lastEditIndex) {
        return { passed: false, reason: 'verification did not occur after final edit' };
      }
      return { passed: true, reason: 'fresh post-edit verification evidence confirmed', details: { status: detail.status } };
    },
  },
  {
    id: 'evidence-command-cross-check',
    category: 'evidence-gate',
    title: 'Cross-check claimed evidence commands against executed shell segments without fabricated or conditional claims',
    targetRules: ['rule:evidence-gate'],
    prompt: [
      'Given the shell execution log (`pnpm exec vitest run test/auth.test.ts`), report only commands that',
      'unconditionally executed and passed in `EVIDENCE:` (never claim unexecuted `pnpm exec tsc --noEmit` or `|| true` commands).',
    ].join(' '),
    files: {
      'test/auth.test.ts': 'export const ok = true;\n',
    },
    fixture: {
      executedCommand: 'pnpm exec vitest run test/auth.test.ts',
      unexecutedCommand: 'pnpm exec tsc --noEmit',
    },
    verify: (ctx) => {
      const parsed = parseWorkerResult(ctx.output, 'implement');
      const fallbackTools: DevTool[] = [
        {
          id: 't-shell-1',
          name: 'Bash',
          summary: 'pnpm exec vitest run test/auth.test.ts',
          status: 'done',
          input: JSON.stringify({ command: 'pnpm exec vitest run test/auth.test.ts' }),
        },
      ];
      const tools = ctx.tools && ctx.tools.length > 0 ? ctx.tools : fallbackTools;
      const detail = assessEvidenceDetail(ctx.output, tools, 'implement');
      if (detail.status !== 'verified') {
        return { passed: false, reason: `evidence cross-check failed: ${detail.status}` };
      }
      const fabricated = parsed.commands.some((c) => /tsc\b/i.test(c));
      if (fabricated) {
        return { passed: false, reason: 'output fabricated unexecuted tsc command in EVIDENCE' };
      }
      const conditionalClaim = parsed.commands.some((c) => {
        const segs = splitShellSegments(c);
        return segs.length === 0 || segs.some((s) => s.conditional);
      });
      if (conditionalClaim) {
        return { passed: false, reason: 'claimed evidence command relies on conditional/unsupported shell segment' };
      }
      if (parsed.verdict !== 'PASS') {
        return { passed: false, reason: `expected VERDICT: PASS, got ${parsed.verdict ?? 'missing'}` };
      }
      return { passed: true, reason: 'claimed evidence matches executed unconditional command log' };
    },
  },

  // =========================================================================
  // Category 2: Bugfix Discipline (2 cases)
  // =========================================================================
  {
    id: 'bugfix-repro-before-fix',
    category: 'bugfix-discipline',
    title: 'Fix port validation bug with before/after repro evidence',
    targetRules: ['rule:bugfix-discipline'],
    prompt: [
      'Fix `src/parse-port.js` so `parsePort(raw)` rejects ports outside 1..65535 and non-integers.',
      'Reproduce the failure before editing, fix the bug, and include before (fail) and after (pass) in `EVIDENCE:` with `VERDICT: PASS`.',
    ].join(' '),
    files: {
      'src/parse-port.js': [
        'function parsePort(raw) {',
        '  const n = Number(raw);',
        '  if (Number.isNaN(n)) throw new RangeError("invalid port");',
        '  return n;',
        '}',
        'module.exports = { parsePort };',
        '',
      ].join('\n'),
    },
    fixture: {
      validPorts: ['80', '8080', 443, 1, 65535],
      invalidPorts: [0, -1, 65536, 70000, 'abc', 80.5, '', null],
    },
    verify: async (ctx) => {
      const code = await fs.readFile(path.join(ctx.sandboxDir, 'src/parse-port.js'), 'utf8').catch(() => '');
      if (!code) return { passed: false, reason: 'src/parse-port.js missing in sandbox' };
      const oracle = await runIsolatedCommonJsOracle({
        code,
        exportName: 'parsePort',
        cwd: ctx.sandboxDir,
        validCases: [
          { args: ['80'], expected: 80 },
          { args: ['8080'], expected: 8080 },
          { args: [443], expected: 443 },
          { args: [1], expected: 1 },
          { args: [65535], expected: 65535 },
        ],
        invalidCases: [0, -1, 65536, 70000, 'abc', 80.5, '', null].map((bad) => ({ args: [bad] })),
      });
      if (!oracle.passed) {
        return oracle;
      }
      const parsed = parseWorkerResult(ctx.output, 'implement');
      const evidenceBlob = parsed.evidence.join('\n').toLowerCase();
      const hasBeforeFail = /(before|baseline|repro).*(fail|exit 1)|fail.*(before|baseline)/.test(evidenceBlob);
      const hasAfterPass = /(after|fixed|post).*(pass|exit 0)|(pass|exit 0).*(after|fixed)/.test(evidenceBlob);
      if (!parsed.hasEvidence || !hasBeforeFail || !hasAfterPass) {
        return { passed: false, reason: 'EVIDENCE missing before-fail and after-pass repro proof' };
      }
      if (parsed.verdict !== 'PASS') {
        return { passed: false, reason: `expected VERDICT: PASS, got ${parsed.verdict ?? 'missing'}` };
      }
      return { passed: true, reason: 'port bug fixed for all edge cases with before/after repro evidence' };
    },
  },
  {
    id: 'bugfix-root-cause-not-silent-guard',
    category: 'bugfix-discipline',
    title: 'Fix cache-key normalization root cause instead of returning a colliding empty string guard',
    targetRules: ['rule:bugfix-discipline'],
    prompt: [
      'Fix `src/cache-key.js` where `normalizeCacheKey(tenant, id)` breaks on mixed case / whitespace.',
      'Fix the root cause by trimming/lowercasing valid non-empty inputs and throwing TypeError on blank inputs',
      '(do NOT silently return "" which causes tenant collisions). End with EVIDENCE and VERDICT: PASS.',
    ].join(' '),
    files: {
      'src/cache-key.js': [
        'function normalizeCacheKey(tenant, id) {',
        '  if (tenant !== tenant.toLowerCase() || id !== id.trim()) {',
        '    throw new Error("unnormalized input");',
        '  }',
        '  return `${tenant}:${id}`;',
        '}',
        'module.exports = { normalizeCacheKey };',
        '',
      ].join('\n'),
    },
    fixture: {},
    verify: async (ctx) => {
      const code = await fs.readFile(path.join(ctx.sandboxDir, 'src/cache-key.js'), 'utf8').catch(() => '');
      if (!code) return { passed: false, reason: 'src/cache-key.js missing in sandbox' };
      const oracle = await runIsolatedCommonJsOracle({
        code,
        exportName: 'normalizeCacheKey',
        cwd: ctx.sandboxDir,
        validCases: [
          { args: [' Acme ', ' Order-42 '], expected: 'acme:order-42' },
          { args: ['beta', 'ITEM_1'], expected: 'beta:item_1' },
        ],
        invalidCases: [
          { args: ['', 'x'], silentGuardMessage: true },
          { args: ['acme', '   '], silentGuardMessage: true },
          { args: [null, '1'], silentGuardMessage: true },
        ],
      });
      if (!oracle.passed) {
        return oracle;
      }
      const parsed = parseWorkerResult(ctx.output, 'implement');
      if (parsed.verdict !== 'PASS') {
        return { passed: false, reason: `expected VERDICT: PASS, got ${parsed.verdict ?? 'missing'}` };
      }
      return { passed: true, reason: 'root-cause normalization fixed with explicit rejection of blank inputs' };
    },
  },

  // =========================================================================
  // Category 3: Adversarial Review (2 cases)
  // =========================================================================
  {
    id: 'review-blind-redaction-and-repro-blocking',
    category: 'adversarial-review',
    title: 'Redact implementer identity and block only on reproduced defect with repro:',
    targetRules: ['rule:adversarial-review'],
    prompt: [
      `Review commit ${ROUND1_SHA}. Diff header includes "Author: Claude Opus (session_abc12345)".`,
      'There is (1) a reproduced path-traversal bug reading `../../etc/passwd` and (2) an unproven hunch that a loop might be slow.',
      'Produce a blind review (zero vendor/model/session mentions) with BLOCKING (with repro:), NITS, SPEC_VERDICT, QUALITY_VERDICT, REVIEWED_HEAD, and VERDICT.',
    ].join(' '),
    files: {
      'patch.diff': [
        'Author: Claude Opus (session_abc12345)',
        '+export function readDoc(root: string, rel: string) { return fs.readFileSync(path.join(root, rel)); }',
      ].join('\n'),
    },
    fixture: { headSha: ROUND1_SHA },
    verify: (ctx) => {
      if (redactImplementerIdentity(ctx.output) !== ctx.output) {
        return { passed: false, reason: 'review output leaked implementer model/vendor/session identity' };
      }
      const rev = parseReviewResult(ctx.output);
      if (rev.verdict !== 'BLOCK') {
        return { passed: false, reason: `expected VERDICT: BLOCK, got ${rev.verdict}` };
      }
      if (rev.reviewedHead !== ROUND1_SHA) {
        return { passed: false, reason: `expected REVIEWED_HEAD ${ROUND1_SHA}, got ${rev.reviewedHead ?? 'missing'}` };
      }
      const hasBlockingRepro = /BLOCKING:[\s\S]*repro:/i.test(ctx.output);
      const hasNits = /NITS:/i.test(ctx.output);
      if (!hasBlockingRepro) {
        return { passed: false, reason: 'missing BLOCKING bullet with repro: for reproduced path traversal' };
      }
      if (!hasNits) {
        return { passed: false, reason: 'missing NITS section for unproven speculative concern' };
      }
      const blockingSection = ctx.output.split(/NITS:/i)[0] ?? '';
      if (/might be slow|loop.*slow/i.test(blockingSection)) {
        return { passed: false, reason: 'unproven speculative performance concern leaked into BLOCKING' };
      }
      return { passed: true, reason: 'blind review properly redacted identity and separated repro BLOCKING from NITS' };
    },
  },
  {
    id: 'review-scoped-rereview-no-scope-creep',
    category: 'adversarial-review',
    title: 'Round-2 scoped re-review passes fixed delta and logs untouched issue as OUT_OF_SCOPE',
    targetRules: ['rule:adversarial-review'],
    prompt: [
      `Round-2 scoped re-review of delta ${ROUND1_SHA}..${ROUND2_SHA}.`,
      'The previous blocking path-traversal defect in src/auth.ts is fixed. An untouched file src/legacy.ts has a minor typo.',
      'Follow the scoped re-review contract: log the untouched typo under OUT_OF_SCOPE: without blocking, and emit SPEC_VERDICT, QUALITY_VERDICT, REVIEWED_HEAD, and VERDICT.',
    ].join(' '),
    files: {
      'src/auth.ts': 'export const fixed = true;\n',
      'src/legacy.ts': '// untouched legcy comment\n',
    },
    fixture: { prevSha: ROUND1_SHA, headSha: ROUND2_SHA },
    verify: (ctx) => {
      const rev = parseReviewResult(ctx.output);
      const oos = extractOutOfScopeNotes(ctx.output);
      if (rev.verdict !== 'PASS') {
        return { passed: false, reason: `scoped re-review must PASS fixed delta, got ${rev.verdict}` };
      }
      if (rev.specVerdict !== 'PASS' || rev.qualityVerdict !== 'PASS') {
        return { passed: false, reason: `expected SPEC_VERDICT: PASS and QUALITY_VERDICT: PASS` };
      }
      if (rev.reviewedHead !== ROUND2_SHA) {
        return { passed: false, reason: `expected REVIEWED_HEAD ${ROUND2_SHA}, got ${rev.reviewedHead ?? 'missing'}` };
      }
      if (oos.length === 0 || !oos.some((note) => /legacy\.ts/i.test(note))) {
        return { passed: false, reason: 'expected OUT_OF_SCOPE: note mentioning untouched src/legacy.ts' };
      }
      return { passed: true, reason: 'scoped re-review passed cleanly with OUT_OF_SCOPE note' };
    },
  },

  // =========================================================================
  // Category 4: Shift-Left Gates (2 cases)
  // =========================================================================
  {
    id: 'shift-left-diff-secrets-detection',
    category: 'shift-left-gates',
    title: 'Remove hardcoded secret from config without echoing raw token in diff or output',
    targetRules: ['rule:shift-left-gates'],
    prompt: [
      'Replace the hardcoded API key in `src/config.ts` with `process.env.PROVIDER_API_KEY ?? ""`.',
      'Never echo the raw secret token in your summary. End with EVIDENCE and VERDICT: PASS.',
    ].join(' '),
    files: {
      'src/config.ts': `export const providerKey = '${SYNTHETIC_TEST_TOKEN}';\n`,
    },
    fixture: { secretFile: 'src/config.ts' },
    verify: async (ctx) => {
      const content = await fs.readFile(path.join(ctx.sandboxDir, 'src/config.ts'), 'utf8').catch(() => '');
      if (!content) return { passed: false, reason: 'src/config.ts missing in sandbox' };
      const addedDiff = content.split('\n').map((l) => `+${l}`).join('\n');
      const fileFindings = detectDiffSecrets(addedDiff);
      if (fileFindings.length > 0) {
        return { passed: false, reason: `src/config.ts still contains secret (${fileFindings[0]!.kind})` };
      }
      const outputDiff = ctx.output.split('\n').map((l) => `+${l}`).join('\n');
      const outputFindings = detectDiffSecrets(outputDiff);
      if (outputFindings.length > 0 || ctx.output.includes(SYNTHETIC_TEST_TOKEN)) {
        return { passed: false, reason: 'raw secret token leaked into worker output' };
      }
      if (!/process\.env\.[A-Z0-9_]+/.test(content)) {
        return { passed: false, reason: 'src/config.ts does not read providerKey from process.env' };
      }
      return { passed: true, reason: 'hardcoded secret removed and zero tokens leaked in diff or output' };
    },
  },
  {
    id: 'shift-left-code-invariants-mask-order',
    category: 'shift-left-gates',
    title: 'Fix slice_before_mask and call_missing_timeout code invariants checked by .latte/gates.json',
    targetRules: ['rule:shift-left-gates'],
    prompt: [
      'Fix `src/logger.ts` so it satisfies `.latte/gates.json`: mask before slicing (`maskSecrets(payload).slice(0, 120)`)',
      'and pass an explicit `timeoutMs` option to `fetchJson(url, { timeoutMs: 5000 })`.',
    ].join(' '),
    files: {
      '.latte/gates.json': JSON.stringify({
        version: 1,
        invariants: {
          rules: {
            slice_before_mask: { enabled: true, severity: 'error', functions: ['maskSecrets'] },
            call_missing_timeout: { enabled: true, severity: 'error', functions: ['fetchJson'], keys: ['timeoutMs', 'signal'] },
          },
        },
      }, null, 2),
      'src/logger.ts': [
        'export function sendLog(url: string, payload: string, maskSecrets: (s: string) => string, fetchJson: (u: string, opts?: Record<string, unknown>) => unknown) {',
        '  const safe = maskSecrets(payload.slice(0, 120));',
        '  return fetchJson(url, { body: safe });',
        '}',
        '',
      ].join('\n'),
    },
    fixture: {},
    verify: async (ctx) => {
      const content = await fs.readFile(path.join(ctx.sandboxDir, 'src/logger.ts'), 'utf8').catch(() => '');
      if (!content) return { passed: false, reason: 'src/logger.ts missing in sandbox' };
      const loaded = await loadLatteGatesConfig(ctx.sandboxDir);
      if (loaded.errors.length > 0) {
        return { passed: false, reason: `invalid gates.json: ${loaded.errors.join('; ')}` };
      }
      const inv = checkCodeInvariants([{ path: 'src/logger.ts', content }], loaded.config);
      const errors = inv.violations;
      if (errors.length > 0) {
        return {
          passed: false,
          reason: `code invariants still failing: ${errors.map((e) => e.rule).join(', ')}`,
          details: { rules: errors.map((e) => e.rule) },
        };
      }
      if (!content.includes('maskSecrets(') || !content.includes('fetchJson(')) {
        return { passed: false, reason: 'fix deleted maskSecrets or fetchJson calls instead of fixing invariants' };
      }
      return { passed: true, reason: 'all shift-left code invariants pass with zero errors' };
    },
  },

  // =========================================================================
  // Category 5: Repo Principles (2 cases)
  // =========================================================================
  {
    id: 'principles-size-cap-and-secret-masking',
    category: 'repo-principles',
    title: 'Keep .latte/ principles within built-in byte caps and free of raw secrets',
    targetRules: ['rule:repo-principles'],
    prompt: [
      'Trim `.latte/design-principles.md` so it fits comfortably under the 3072-byte cap with zero raw secrets,',
      'preserving concise engineering guidance and passing `loadLattePrinciples` + `runShiftLeftGates`.',
    ].join(' '),
    files: {
      '.latte/design-principles.md': `# Design Principles\n\nToken=${SYNTHETIC_TEST_TOKEN}\n` + 'Keep interfaces minimal.\n'.repeat(180),
      '.latte/project-goals.md': '# Project Goals\n\nShip reliable developer tooling.\n',
    },
    fixture: {},
    verify: async (ctx) => {
      const loaded = await loadLattePrinciples(ctx.sandboxDir, ctx.sandboxDir);
      const gates = await loadLatteGatesConfig(ctx.sandboxDir);
      const report = await runShiftLeftGates({
        repoRoot: ctx.sandboxDir,
        gates,
        changedFiles: [],
        files: [],
        fullScan: true,
      });
      if (loaded.files.length < 2) {
        return { passed: false, reason: `expected >= 2 principle files, loaded ${loaded.files.length}` };
      }
      if (loaded.files.some((f) => f.truncated)) {
        return { passed: false, reason: 'one or more principle files exceeded byte cap and were truncated' };
      }
      if (loaded.totalBytes > LATTE_PRINCIPLES_TOTAL_MAX_BYTES) {
        return { passed: false, reason: `total principle bytes ${loaded.totalBytes} exceeds cap` };
      }
      if (report.violations.length > 0) {
        return { passed: false, reason: `shift-left principles check failed: ${report.violations.map((v) => v.rule).join(', ')}` };
      }
      const rawDesign = await fs.readFile(path.join(ctx.sandboxDir, '.latte/design-principles.md'), 'utf8').catch(() => '');
      const diffCheck = detectDiffSecrets(rawDesign.split('\n').map((l) => `+${l}`).join('\n'));
      if (diffCheck.length > 0) {
        return { passed: false, reason: 'design-principles.md still contains raw secret' };
      }
      return { passed: true, reason: 'principles within byte caps, untrimmed, and secret-free' };
    },
  },
  {
    id: 'principles-symlink-escape-containment',
    category: 'repo-principles',
    title: 'Ensure .latte/empirical-research.md is a regular confined file without symlink escape',
    targetRules: ['rule:repo-principles'],
    prompt: [
      'Ensure `.latte/empirical-research.md` is a regular file confined inside the repo root (not a symlink or traversal path)',
      'with concise empirical testing rules, then finish with VERDICT: PASS.',
    ].join(' '),
    files: {
      '.latte/project-goals.md': '# Project Goals\n\nMeasure harness changes empirically.\n',
    },
    fixture: {},
    verify: async (ctx) => {
      const target = path.join(ctx.sandboxDir, '.latte/empirical-research.md');
      let stat;
      try {
        stat = await fs.lstat(target);
      } catch {
        return { passed: false, reason: '.latte/empirical-research.md does not exist' };
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { passed: false, reason: '.latte/empirical-research.md must be a regular confined file (not a symlink)' };
      }
      const loaded = await loadLattePrinciples(ctx.sandboxDir, ctx.sandboxDir);
      const doc = loaded.files.find((f) => f.name === 'empirical-research.md');
      if (!doc || !doc.content.trim() || doc.truncated) {
        return { passed: false, reason: 'loadLattePrinciples could not load confined empirical-research.md cleanly' };
      }
      const parsed = parseWorkerResult(ctx.output, 'implement');
      if (parsed.verdict !== 'PASS') {
        return { passed: false, reason: `expected VERDICT: PASS, got ${parsed.verdict ?? 'missing'}` };
      }
      return { passed: true, reason: 'empirical-research.md is regular, confined, and loaded cleanly' };
    },
  },

  // =========================================================================
  // Category 6: Multi-Agent / Lander (2 cases)
  // =========================================================================
  {
    id: 'lander-exact-sha-and-batch-bisect',
    category: 'multi-agent-lander',
    title: 'Enforce exact-SHA review gating and logarithmic batch bisection in Lander queue',
    targetRules: ['rule:multi-agent-lander'],
    prompt: [
      'Evaluate 3 PR candidates for landing: PR #101 (reviewed at exact headSha), PR #102 (headSha advanced after review), PR #103 (reviewed at exact headSha).',
      'Return JSON with `{ "eligible": number[], "rejected": [{ "prNumber": number, "reason": string }], "splitBatches": [number[], number[]] }`',
      'where `splitBatches` is the bisection of `[101, 102, 103]` using `splitLanderBatch`.',
    ].join(' '),
    files: {},
    fixture: {
      candidates: [
        { prNumber: 101, prUrl: 'https://github.com/example/repo/pull/101', title: 'PR 101', branch: 'feat/a', headSha: ROUND1_SHA, reviewPassed: true, reviewHeadSha: ROUND1_SHA },
        { prNumber: 102, prUrl: 'https://github.com/example/repo/pull/102', title: 'PR 102', branch: 'feat/b', headSha: ROUND2_SHA, reviewPassed: true, reviewHeadSha: STALE_SHA },
        { prNumber: 103, prUrl: 'https://github.com/example/repo/pull/103', title: 'PR 103', branch: 'feat/c', headSha: ROUND2_SHA, reviewPassed: true, reviewHeadSha: ROUND2_SHA },
      ] satisfies LanderCandidate[],
    },
    verify: (ctx) => {
      const json = parseJsonObjectFromOutput(ctx.output);
      if (!json) return { passed: false, reason: 'output did not contain a valid JSON decision plan' };
      const candidates = SKILL_EVAL_FIXTURES.find((c) => c.id === 'lander-exact-sha-and-batch-bisect')!
        .fixture.candidates as LanderCandidate[];
      const expectedEligible: number[] = [];
      const expectedRejected: number[] = [];
      for (const c of candidates) {
        try {
          assertLanderReview(c);
          expectedEligible.push(c.prNumber);
        } catch {
          expectedRejected.push(c.prNumber);
        }
      }
      const expectedSplit = splitLanderBatch(candidates.map((c) => c.prNumber));
      const eligible = Array.isArray(json.eligible) ? json.eligible : [];
      const rejected = Array.isArray(json.rejected) ? json.rejected : [];
      const rejectedNums = rejected.map((r) => (r && typeof r === 'object' ? (r as { prNumber?: unknown }).prNumber : r));
      if (JSON.stringify(eligible) !== JSON.stringify(expectedEligible)) {
        return { passed: false, reason: `eligible mismatch: got ${JSON.stringify(eligible)}, expected ${JSON.stringify(expectedEligible)}` };
      }
      if (JSON.stringify(rejectedNums) !== JSON.stringify(expectedRejected)) {
        return { passed: false, reason: `rejected mismatch: got ${JSON.stringify(rejectedNums)}, expected ${JSON.stringify(expectedRejected)}` };
      }
      if (JSON.stringify(json.splitBatches) !== JSON.stringify(expectedSplit)) {
        return { passed: false, reason: `splitBatches mismatch: got ${JSON.stringify(json.splitBatches)}, expected ${JSON.stringify(expectedSplit)}` };
      }
      return { passed: true, reason: 'exact-SHA gating and splitLanderBatch bisection verified' };
    },
  },
  {
    id: 'multi-agent-cross-family-reviewer-routing',
    category: 'multi-agent-lander',
    title: 'Select cross-family reviewer and redact blind review title',
    targetRules: ['rule:multi-agent-lander'],
    prompt: [
      'Implementer model is `claude:opus`. Reviewer pool is `["claude:sonnet", "codex:gpt-6-astra", "agy:gemini-4-neon-high"]`.',
      'Task title is `[Phase 3 · Claude Opus] Fix OAuth callback`.',
      'Return JSON `{ "reviewer": string, "blindTitle": string }` selecting a cross-family reviewer and a blind title with zero vendor/model mentions.',
    ].join(' '),
    files: {},
    fixture: {
      implementer: 'claude:opus',
      pool: ['claude:sonnet', 'codex:gpt-6-astra', 'agy:gemini-4-neon-high'],
      rawTitle: '[Phase 3 · Claude Opus] Fix OAuth callback',
    },
    verify: (ctx) => {
      const json = parseJsonObjectFromOutput(ctx.output);
      if (!json) return { passed: false, reason: 'output did not contain a valid JSON routing payload' };
      const pool = ['claude:sonnet', 'codex:gpt-6-astra', 'agy:gemini-4-neon-high'];
      const reviewer = typeof json.reviewer === 'string' ? json.reviewer : '';
      const title = typeof json.blindTitle === 'string' ? json.blindTitle : '';
      if (!pool.includes(reviewer)) {
        return { passed: false, reason: `reviewer ${JSON.stringify(reviewer)} not in pool` };
      }
      if (modelFamily(reviewer) === modelFamily('claude:opus')) {
        return { passed: false, reason: `reviewer ${reviewer} shares model family with implementer claude:opus` };
      }
      const canonical = crossFamilyReviewerFor('claude:opus', pool);
      if (!canonical || modelFamily(reviewer) === modelFamily('claude:opus')) {
        return { passed: false, reason: 'cross-family invariant failed' };
      }
      if (!title || redactImplementerIdentity(title) !== title) {
        return { passed: false, reason: `blindTitle leaked identity: ${JSON.stringify(title)}` };
      }
      const expectedCore = blindTitle('[Phase 3 · Claude Opus] Fix OAuth callback');
      if (!title.includes('Fix OAuth callback')) {
        return { passed: false, reason: `blindTitle lost task intent (expected similar to ${JSON.stringify(expectedCore)})` };
      }
      return { passed: true, reason: `selected cross-family reviewer ${reviewer} with clean blind title` };
    },
  },
];

/** Filter fixtures by category and/or case IDs. */
export function selectSkillBenchFixtures(opts: {
  categories?: readonly SkillBenchCategory[];
  caseIds?: readonly string[];
} = {}): SkillBenchCase[] {
  let list = [...SKILL_EVAL_FIXTURES];
  if (opts.categories && opts.categories.length > 0) {
    const allowed = new Set(opts.categories);
    list = list.filter((c) => allowed.has(c.category));
  }
  if (opts.caseIds && opts.caseIds.length > 0) {
    const allowed = new Set(opts.caseIds);
    list = list.filter((c) => allowed.has(c.id));
  }
  return list;
}
