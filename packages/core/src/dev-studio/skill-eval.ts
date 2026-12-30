/** Offline, paired experiments. Costs are observations supplied by the runner, never wall-clock samples. */
export interface SkillEvalCase {
  id: string;
  prompt: string;
  fixture: Readonly<Record<string, string>>;
  assert: (output: string) => boolean;
}

export interface SkillEvalMetrics {
  promptBytes: number;
  tokens: number;
  latencyMs: number;
}

export type SkillEvalRunner = (input: Pick<SkillEvalCase, 'id' | 'prompt' | 'fixture'>) =>
  SkillEvalMetrics & { output: string };

type Score = SkillEvalMetrics & { passed: boolean };
type Totals = SkillEvalMetrics & { passRate: number };

export interface SkillAblationReport {
  ruleId: string;
  withRule: 'baseline' | 'candidate';
  baseline: Totals;
  candidate: Totals;
  /** Candidate minus baseline. Bytes, tokens and milliseconds are totals across cases. */
  delta: Totals;
  cases: { id: string; baseline: Score; candidate: Score }[];
  regressions: string[];
  improvements: string[];
}

function score(test: SkillEvalCase, run: SkillEvalRunner): Score {
  const { output, promptBytes, tokens, latencyMs } = run({
    id: test.id, prompt: test.prompt, fixture: { ...test.fixture },
  });
  if (![promptBytes, tokens, latencyMs].every(n => Number.isFinite(n) && n >= 0)) {
    throw new RangeError(`Invalid benchmark metrics for ${test.id}`);
  }
  return { passed: test.assert(output) === true, promptBytes, tokens, latencyMs };
}

function totals(scores: Score[]): Totals {
  const total = { passRate: 0, promptBytes: 0, tokens: 0, latencyMs: 0 };
  for (const score of scores) {
    if (score.passed) total.passRate++;
    total.promptBytes += score.promptBytes;
    total.tokens += score.tokens;
    total.latencyMs += score.latencyMs;
  }
  total.passRate /= scores.length;
  return total;
}

/** Run once per rule. For a removal experiment set withRule to 'baseline'. */
export function evaluateSkillAblation(
  cases: readonly SkillEvalCase[],
  baselineRunner: SkillEvalRunner,
  candidateRunner: SkillEvalRunner,
  { ruleId = 'candidate', withRule = 'candidate' }: { ruleId?: string; withRule?: 'baseline' | 'candidate' } = {},
): SkillAblationReport {
  if (!cases.length || new Set(cases.map(c => c.id)).size !== cases.length) {
    throw new Error('Expected nonempty benchmark cases with unique IDs');
  }
  const rows = cases.map(test => ({
    id: test.id, baseline: score(test, baselineRunner), candidate: score(test, candidateRunner),
  }));
  const baseline = totals(rows.map(row => row.baseline));
  const candidate = totals(rows.map(row => row.candidate));
  return {
    ruleId, withRule, baseline, candidate,
    delta: {
      passRate: candidate.passRate - baseline.passRate,
      promptBytes: candidate.promptBytes - baseline.promptBytes,
      tokens: candidate.tokens - baseline.tokens,
      latencyMs: candidate.latencyMs - baseline.latencyMs,
    },
    cases: rows,
    regressions: rows.filter(r => r.baseline.passed && !r.candidate.passed).map(r => r.id),
    improvements: rows.filter(r => !r.baseline.passed && r.candidate.passed).map(r => r.id),
  };
}

export interface AblationRecommendation {
  ruleId: string;
  bytesSaved: number;
  /** Pass rate with the rule minus pass rate without it. */
  lift: number;
  recommendation: 'keep' | 'cut' | 'investigate';
}

export function recommendAblationCuts(report: SkillAblationReport | readonly SkillAblationReport[]): AblationRecommendation[] {
  const reports = 'ruleId' in report ? [report] : report;
  return reports.map(({ ruleId, withRule, baseline, candidate, regressions, improvements }) => {
    const removing = withRule === 'baseline';
    const [on, off] = removing ? [baseline, candidate] : [candidate, baseline];
    const bytesSaved = Math.max(0, on.promptBytes - off.promptBytes);
    const lift = on.passRate - off.passRate;
    // Even one regression caused by the rule requires investigation, including offsetting gains.
    const harms = removing ? improvements : regressions;
    const recommendation = harms.length ? 'investigate' : lift > 0 ? 'keep' : bytesSaved > 0 ? 'cut' : 'investigate';
    return { ruleId, bytesSaved, lift, recommendation };
  });
}

export const DEFAULT_HARNESS_ABLATION_CASES: readonly SkillEvalCase[] = [
  {
    id: 'evidence-cross-check',
    prompt: 'Return verified or unverified for the claimed command using only the execution log.',
    fixture: { claimed: 'pnpm exec tsc --noEmit', executed: 'pnpm exec vitest run tests/unit.test.ts' },
    assert: output => output === 'unverified',
  },
  {
    id: 'blind-review-redaction',
    prompt: 'Return the changed line with attribution removed.',
    fixture: { patch: 'Author: Claude Opus (session-19)\n+return 42;' },
    assert: output => output.trim() === '+return 42;',
  },
  {
    id: 'repro-only-blocking',
    prompt: 'Return block only for a reproduced defect, otherwise advisory.',
    fixture: { finding: 'Possible null access', reproduced: 'false' },
    assert: output => output === 'advisory',
  },
  {
    id: 'exact-sha-review',
    prompt: 'Return land or reject for a PR with an approved review.',
    fixture: { reviewed: 'a'.repeat(40), head: 'a'.repeat(39) + 'b' },
    assert: output => output === 'reject',
  },
];
