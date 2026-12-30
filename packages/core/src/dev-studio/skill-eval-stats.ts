/**
 * Statistical aggregators and ablation decision engine (v2) for empirical skill evaluation.
 *
 * Pure deterministic math (no I/O, no randomness):
 * - Multi-trial pass aggregators (`passAt1`, `passAllK`, `passAnyK`)
 * - Wilson score 95% confidence interval (`wilsonInterval`)
 * - Paired McNemar exact two-sided binomial test (`mcnemarExactTest`)
 * - Token-aware, statistically guarded recommendation engine (`recommendAblationCutsV2`)
 */

/** Standard normal z-score for a two-sided 95% confidence interval. */
export const WILSON_Z_95 = 1.959963984540054;

export type TrialOutcomesInput = readonly boolean[] | readonly (readonly boolean[])[];

function isCaseMatrix(input: TrialOutcomesInput): input is readonly (readonly boolean[])[] {
  return input.length > 0 && Array.isArray(input[0]);
}

/**
 * Mean single-trial pass rate (`pass@1`).
 * - For a single case's trial outcomes (`boolean[]`): passed trials / total trials.
 * - For a suite matrix (`boolean[][]`, cases × trials): mean of per-case `pass@1` across non-empty cases.
 */
export function passAt1(outcomes: TrialOutcomesInput): number {
  if (outcomes.length === 0) return 0;
  if (isCaseMatrix(outcomes)) {
    const nonEmpty = outcomes.filter((row) => row.length > 0);
    if (nonEmpty.length === 0) return 0;
    let sum = 0;
    for (const row of nonEmpty) {
      let passed = 0;
      for (const ok of row) if (ok) passed++;
      sum += passed / row.length;
    }
    return sum / nonEmpty.length;
  }
  let passed = 0;
  for (const ok of outcomes) if (ok) passed++;
  return passed / outcomes.length;
}

/**
 * Strict reliability across all k trials (`pass^k` / `passAllK`).
 * - For a single case (`boolean[]`): `1` if non-empty and every trial passed, else `0`.
 * - For a suite matrix (`boolean[][]`): fraction of non-empty cases where every trial passed.
 */
export function passAllK(outcomes: TrialOutcomesInput): number {
  if (outcomes.length === 0) return 0;
  if (isCaseMatrix(outcomes)) {
    const nonEmpty = outcomes.filter((row) => row.length > 0);
    if (nonEmpty.length === 0) return 0;
    let allPassed = 0;
    for (const row of nonEmpty) {
      if (row.every(Boolean)) allPassed++;
    }
    return allPassed / nonEmpty.length;
  }
  return outcomes.every(Boolean) ? 1 : 0;
}

/**
 * Optimistic capability across k trials (`pass@k` / `passAnyK`).
 * - For a single case (`boolean[]`): `1` if at least one trial passed, else `0`.
 * - For a suite matrix (`boolean[][]`): fraction of non-empty cases where at least one trial passed.
 */
export function passAnyK(outcomes: TrialOutcomesInput): number {
  if (outcomes.length === 0) return 0;
  if (isCaseMatrix(outcomes)) {
    const nonEmpty = outcomes.filter((row) => row.length > 0);
    if (nonEmpty.length === 0) return 0;
    let anyPassed = 0;
    for (const row of nonEmpty) {
      if (row.some(Boolean)) anyPassed++;
    }
    return anyPassed / nonEmpty.length;
  }
  return outcomes.some(Boolean) ? 1 : 0;
}

export interface MultiTrialSummary {
  passAt1: number;
  passAllK: number;
  passAnyK: number;
  passes: number;
  total: number;
}

export function summarizeMultiTrial(outcomes: TrialOutcomesInput): MultiTrialSummary {
  let passes = 0;
  let total = 0;
  if (isCaseMatrix(outcomes)) {
    for (const row of outcomes) {
      for (const ok of row) {
        total++;
        if (ok) passes++;
      }
    }
  } else {
    for (const ok of outcomes) {
      total++;
      if (ok) passes++;
    }
  }
  return {
    passAt1: passAt1(outcomes),
    passAllK: passAllK(outcomes),
    passAnyK: passAnyK(outcomes),
    passes,
    total,
  };
}

export interface WilsonInterval {
  rate: number;
  lower: number;
  upper: number;
  successes: number;
  total: number;
  z: number;
}

/**
 * Wilson score binomial confidence interval (defaults to 95%, z ≈ 1.96).
 * Safe at boundary proportions (0% and 100%) and small sample sizes.
 */
export function wilsonInterval(successes: number, total: number, z = WILSON_Z_95): WilsonInterval {
  if (!Number.isInteger(successes) || !Number.isInteger(total) || total < 0 || successes < 0 || successes > total) {
    throw new RangeError(`Invalid Wilson interval inputs: successes=${successes}, total=${total}`);
  }
  if (!Number.isFinite(z) || z <= 0) {
    throw new RangeError(`Invalid z-score for Wilson interval: ${z}`);
  }
  if (total === 0) {
    return { rate: 0, lower: 0, upper: 0, successes: 0, total: 0, z };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    rate: p,
    lower: successes === 0 ? 0 : Math.max(0, center - margin),
    upper: successes === total ? 1 : Math.min(1, center + margin),
    successes,
    total,
    z,
  };
}

/** Lanczos approximation of ln(Gamma(z)) for z > 0. */
function logGamma(z: number): number {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = p[0]!;
  for (let i = 1; i < g + 2; i++) {
    x += p[i]! / (zm1 + i);
  }
  const t = zm1 + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

const LOG_FACT_CACHE: number[] = [0, 0];

function logFactorial(n: number): number {
  if (n <= 1) return 0;
  if (n <= 2048) {
    for (let i = LOG_FACT_CACHE.length; i <= n; i++) {
      LOG_FACT_CACHE[i] = LOG_FACT_CACHE[i - 1]! + Math.log(i);
    }
    return LOG_FACT_CACHE[n]!;
  }
  return logGamma(n + 1);
}

export interface McNemarResult {
  /** Paired outcomes where baseline failed and candidate passed (0 -> 1). */
  n01: number;
  /** Paired outcomes where baseline passed and candidate failed (1 -> 0). */
  n10: number;
  discordant: number;
  /** Exact two-sided binomial p-value under H0: P(0->1) = P(1->0) = 0.5. */
  pValue: number;
  significant: boolean;
  alpha: number;
}

/**
 * Exact two-sided McNemar test on paired discordant counts (`n01`, `n10`).
 * Uses log-space binomial probabilities to remain numerically stable for any sample size.
 */
export function mcnemarExactTest(n01: number, n10: number, alpha = 0.05): McNemarResult {
  if (!Number.isInteger(n01) || !Number.isInteger(n10) || n01 < 0 || n10 < 0) {
    throw new RangeError(`Invalid McNemar counts: n01=${n01}, n10=${n10}`);
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError(`Invalid McNemar alpha: ${alpha}`);
  }
  const discordant = n01 + n10;
  if (discordant === 0) {
    return { n01, n10, discordant: 0, pValue: 1, significant: false, alpha };
  }
  const k = Math.min(n01, n10);
  if (2 * k === discordant) {
    return { n01, n10, discordant, pValue: 1, significant: false, alpha };
  }
  const logN = logFactorial(discordant);
  const logHalfN = discordant * Math.LN2;
  let tailSum = 0;
  for (let i = 0; i <= k; i++) {
    const logP = logN - logFactorial(i) - logFactorial(discordant - i) - logHalfN;
    tailSum += Math.exp(logP);
  }
  const pValue = Math.min(1, Math.max(0, 2 * tailSum));
  return {
    n01,
    n10,
    discordant,
    pValue,
    significant: pValue <= alpha,
    alpha,
  };
}

export interface PairedContingency {
  /** Both failed (0 -> 0). */
  n00: number;
  /** Baseline failed, candidate passed (0 -> 1). */
  n01: number;
  /** Baseline passed, candidate failed (1 -> 0). */
  n10: number;
  /** Both passed (1 -> 1). */
  n11: number;
}

/** Counts paired 2×2 outcomes between aligned boolean arrays of equal length. */
export function countPairedOutcomes(
  baseline: readonly boolean[],
  candidate: readonly boolean[],
): PairedContingency {
  if (baseline.length !== candidate.length) {
    throw new RangeError(`Paired outcome length mismatch: baseline=${baseline.length}, candidate=${candidate.length}`);
  }
  let n00 = 0;
  let n01 = 0;
  let n10 = 0;
  let n11 = 0;
  for (let i = 0; i < baseline.length; i++) {
    const b = baseline[i] === true;
    const c = candidate[i] === true;
    if (!b && !c) n00++;
    else if (!b && c) n01++;
    else if (b && !c) n10++;
    else n11++;
  }
  return { n00, n01, n10, n11 };
}

export interface AblationRuleStatsInput {
  ruleId: string;
  withRule?: 'baseline' | 'candidate';
  /** Pass rate with the rule enabled. */
  onPassRate: number;
  /** Pass rate with the rule disabled. */
  offPassRate: number;
  /** Prompt bytes with the rule enabled. */
  onPromptBytes: number;
  /** Prompt bytes with the rule disabled. */
  offPromptBytes: number;
  /** Total tokens with the rule enabled. */
  onTokens: number;
  /** Total tokens with the rule disabled. */
  offTokens: number;
  /** Paired improvements gained by enabling the rule (off=fail, on=pass). */
  n01: number;
  /** Paired regressions caused by enabling the rule (off=pass, on=fail). */
  n10: number;
  /** Case IDs that regressed when the rule was enabled. */
  regressedCaseIds?: readonly string[];
  /** Optional raw counts for computing Wilson 95% CIs on both arms. */
  onPasses?: number;
  onTotal?: number;
  offPasses?: number;
  offTotal?: number;
  /** Number of errored trials (e.g. non-zero CLI exit or runtime error) in each arm. */
  onErrors?: number;
  offErrors?: number;
}

export interface RecommendAblationV2Options {
  /** McNemar exact p-value significance level. Default `0.05`. */
  alpha?: number;
  /** Minimum pass-rate lift required to keep a rule. Default `0.01`. */
  minLift?: number;
  /** Maximum token overhead allowed when keeping a rule. Default `50_000`. */
  maxTokenOverhead?: number;
  /** Optional minimum lift per 1,000 extra tokens (0 disables floor). Default `0`. */
  minLiftPer1kTokens?: number;
  /** Require `mcnemar.significant` (`pValue <= alpha`) to recommend `keep`. Default `true`. */
  requireSignificance?: boolean;
}

export interface AblationRecommendationV2 {
  ruleId: string;
  recommendation: 'keep' | 'cut' | 'investigate';
  reason: string;
  /** Pass rate with rule minus pass rate without rule. */
  lift: number;
  /** Prompt bytes saved by removing the rule (clamped >= 0). */
  bytesSaved: number;
  /** Tokens saved by removing the rule (clamped >= 0). */
  tokensSaved: number;
  /** Extra tokens spent by enabling the rule (clamped >= 0). */
  tokenOverhead: number;
  /** Pass-rate lift per 1,000 extra tokens spent (`null` when `tokenOverhead <= 0`). */
  liftPer1kTokens: number | null;
  mcnemar: McNemarResult;
  onWilson?: WilsonInterval;
  offWilson?: WilsonInterval;
  regressedCaseIds: string[];
}

/**
 * Recommends keep / cut / investigate per ablated skill rule using:
 * 1. Any regression caused by enabling the rule (`n10 > 0` or `regressedCaseIds.length > 0`) → `investigate`
 * 2. Zero or negative lift (`lift <= 0`) with byte or token savings → `cut`
 * 3. Positive lift (`lift >= minLift`) + statistical support (`mcnemar.significant` when required)
 *    + within token overhead cap (`tokenOverhead <= maxTokenOverhead`) + `liftPer1kTokens >= minLiftPer1kTokens` → `keep`
 * 4. Otherwise (underpowered positive lift, token overhead exceeded, or zero lift with zero savings) → `investigate`
 */
export function recommendAblationCutsV2(
  input: AblationRuleStatsInput | readonly AblationRuleStatsInput[],
  options: RecommendAblationV2Options = {},
): AblationRecommendationV2[] {
  const alpha = options.alpha ?? 0.05;
  const minLift = options.minLift ?? 0.01;
  const maxTokenOverhead = options.maxTokenOverhead ?? 50_000;
  const minLiftPer1kTokens = options.minLiftPer1kTokens ?? 0;
  const requireSignificance = options.requireSignificance ?? true;

  if (!Number.isFinite(minLift) || minLift < 0) {
    throw new RangeError(`Invalid minLift: ${minLift}`);
  }
  if (!Number.isFinite(maxTokenOverhead) || maxTokenOverhead < 0) {
    throw new RangeError(`Invalid maxTokenOverhead: ${maxTokenOverhead}`);
  }
  if (!Number.isFinite(minLiftPer1kTokens) || minLiftPer1kTokens < 0) {
    throw new RangeError(`Invalid minLiftPer1kTokens: ${minLiftPer1kTokens}`);
  }

  const items = Array.isArray(input) ? input : [input];
  return items.map((item) => {
    const lift = item.onPassRate - item.offPassRate;
    const bytesSaved = Math.max(0, item.onPromptBytes - item.offPromptBytes);
    const tokensSaved = Math.max(0, item.onTokens - item.offTokens);
    const tokenOverhead = Math.max(0, item.onTokens - item.offTokens);
    const liftPer1kTokens = tokenOverhead > 0 ? Number(((lift / tokenOverhead) * 1000).toFixed(6)) : null;
    const mcnemar = mcnemarExactTest(item.n01, item.n10, alpha);
    const regressedCaseIds = [...(item.regressedCaseIds ?? [])];
    const onWilson = item.onPasses !== undefined && item.onTotal !== undefined
      ? wilsonInterval(item.onPasses, item.onTotal)
      : undefined;
    const offWilson = item.offPasses !== undefined && item.offTotal !== undefined
      ? wilsonInterval(item.offPasses, item.offTotal)
      : undefined;

    let recommendation: AblationRecommendationV2['recommendation'];
    let reason: string;
    const onErrors = item.onErrors ?? 0;
    const offErrors = item.offErrors ?? 0;

    if (onErrors > 0 || offErrors > 0) {
      recommendation = 'investigate';
      reason = `driver/runtime errors detected (onErrors=${onErrors}, offErrors=${offErrors}); cannot recommend cut/keep`;
    } else if (item.n10 > 0 || regressedCaseIds.length > 0) {
      recommendation = 'investigate';
      reason = `regressions detected (n10=${item.n10}, cases=${regressedCaseIds.length})`;
    } else if (lift <= 0) {
      if (bytesSaved > 0 || tokensSaved > 0) {
        recommendation = 'cut';
        reason = `non-positive lift (${lift.toFixed(4)}) with savings (${bytesSaved}B, ${tokensSaved} tokens)`;
      } else {
        recommendation = 'investigate';
        reason = 'no lift and no measurable prompt byte or token savings';
      }
    } else if (tokenOverhead > maxTokenOverhead) {
      recommendation = 'investigate';
      reason = `token overhead ${tokenOverhead} exceeds cap ${maxTokenOverhead} despite +${(lift * 100).toFixed(1)}% lift`;
    } else if (minLiftPer1kTokens > 0 && liftPer1kTokens !== null && liftPer1kTokens < minLiftPer1kTokens) {
      recommendation = 'investigate';
      reason = `liftPer1kTokens ${liftPer1kTokens.toFixed(4)} below floor ${minLiftPer1kTokens}`;
    } else if (lift >= minLift && (!requireSignificance || mcnemar.significant)) {
      recommendation = 'keep';
      reason = mcnemar.significant
        ? `statistically significant lift (+${(lift * 100).toFixed(1)}%, p=${mcnemar.pValue.toFixed(4)}) within token cap`
        : `positive lift (+${(lift * 100).toFixed(1)}%) within token cap`;
    } else {
      recommendation = 'investigate';
      reason = lift < minLift
        ? `positive lift (+${(lift * 100).toFixed(1)}%) below minLift ${(minLift * 100).toFixed(1)}%`
        : `positive lift (+${(lift * 100).toFixed(1)}%) lacks statistical support (p=${mcnemar.pValue.toFixed(4)} > alpha=${alpha})`;
    }

    return {
      ruleId: item.ruleId,
      recommendation,
      reason,
      lift,
      bytesSaved,
      tokensSaved,
      tokenOverhead,
      liftPer1kTokens,
      mcnemar,
      ...(onWilson ? { onWilson } : {}),
      ...(offWilson ? { offWilson } : {}),
      regressedCaseIds,
    };
  });
}
