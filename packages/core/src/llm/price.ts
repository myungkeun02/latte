/**
 * API list-price equivalents for model calls billed by subscription or API.
 */
import type { Vendor } from './types.js';

/** Reference KRW per USD for optional visibility estimates. */
export const KRW_PER_USD = 1400;

/** USD per million tokens [input, output, optional explicit cacheRead], matched on the model name; first match wins. */
const PRICES: ReadonlyArray<{ re: RegExp; usd: readonly [number, number]; cacheReadUsd?: number }> = [
  { re: /opus/i, usd: [5, 25] },
  { re: /sonnet/i, usd: [3, 15] },
  { re: /haiku/i, usd: [1, 5] },
  { re: /deepseek-(?:v4(?:\.\d+)?-)?flash/i, usd: [0.3, 1.2], cacheReadUsd: 0.006 },
  { re: /deepseek/i, usd: [0.28, 0.42], cacheReadUsd: 0.028 },
  { re: /kimi-k2-turbo/i, usd: [1.15, 8.0], cacheReadUsd: 0.15 },
  { re: /kimi|moonshot/i, usd: [0.6, 2.5], cacheReadUsd: 0.15 },
  { re: /flash-lite|lite/i, usd: [0.1, 0.4] },
  { re: /flash/i, usd: [0.3, 2.5] },
  { re: /grok/i, usd: [3, 15] },
  { re: /qwen/i, usd: [0.4, 1.2] },
  { re: /gemini|pro/i, usd: [1.25, 10] },
  { re: /gpt|codex|o\d/i, usd: [1.25, 10] },
];

const VENDOR_DEFAULT: Record<string, { usd: readonly [number, number]; cacheReadUsd?: number }> = {
  claude: { usd: [3, 15] },
  gemini: { usd: [1.25, 10] },
  agy: { usd: [1.25, 10] },
  deepseek: { usd: [0.28, 0.42], cacheReadUsd: 0.028 },
  kimi: { usd: [0.6, 2.5], cacheReadUsd: 0.15 },
  opencode: { usd: [0.5, 2.0] },
  codex: { usd: [1.25, 10] },
  grok: { usd: [3, 15] },
  qwen: { usd: [0.4, 1.2] },
};

function priceEntry(vendor: Vendor | string, model: string | null | undefined): { usd: readonly [number, number]; cacheReadUsd?: number } {
  const hit = PRICES.find((p) => p.re.test(model ?? ''));
  return hit ?? VENDOR_DEFAULT[vendor] ?? { usd: [3, 15] };
}

export function pricePerMTok(vendor: Vendor | string, model: string | null | undefined): readonly [number, number] {
  return priceEntry(vendor, model).usd;
}

export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_MULTIPLIER = 1.25;

export function isUncachedInputVendor(vendor: string): boolean {
  return vendor === 'agy' || vendor === 'antigravity' || vendor === 'opencode';
}

export function estimateUsd(
  vendor: Vendor | string,
  model: string | null | undefined,
  tokensIn?: number | null,
  tokensOut?: number | null,
  cacheReadTokens?: number | null,
  cacheWriteTokens?: number | null,
  opts: { uncachedInput?: boolean } = {},
): number {
  const entry = priceEntry(vendor, model);
  const [i, o] = entry.usd;
  const crRate = entry.cacheReadUsd ?? (i * CACHE_READ_MULTIPLIER);
  const cr = Math.max(0, cacheReadTokens ?? 0);
  const cw = Math.max(0, cacheWriteTokens ?? 0);
  const rawIn = Math.max(0, tokensIn ?? 0);
  const uncached = opts.uncachedInput ?? isUncachedInputVendor(vendor);
  const freshIn = uncached ? rawIn : Math.max(0, rawIn - cr - cw);
  const out = Math.max(0, tokensOut ?? 0);
  const usd = (freshIn * i + cr * crRate + cw * i * CACHE_WRITE_MULTIPLIER + out * o) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/** Converts a positive USD amount to KRW rounded to 2 decimals consistently across rollups and runners. */
export function usdToKrw(usd: number): number {
  return Number.isFinite(usd) && usd > 0 ? Math.round(usd * KRW_PER_USD * 100) / 100 : 0;
}

export function estimateKrw(
  vendor: Vendor | string,
  model: string | null | undefined,
  tokensIn?: number | null,
  tokensOut?: number | null,
  cacheReadTokens?: number | null,
  cacheWriteTokens?: number | null,
  opts: { uncachedInput?: boolean } = {},
): number {
  const usd = estimateUsd(vendor, model, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens, opts);
  return usdToKrw(usd);
}

export function callEstimateKrw(
  costKrw: number,
  vendor: Vendor | string,
  model: string | null | undefined,
  tokensIn?: number | null,
  tokensOut?: number | null,
  cacheReadTokens?: number | null,
  cacheWriteTokens?: number | null,
  opts: { uncachedInput?: boolean } = {},
): number {
  return costKrw > 0 ? costKrw : estimateKrw(vendor, model, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens, opts);
}
