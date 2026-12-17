/**
 * Automatic account and cross-provider fallback selection for Dev Studio when a provider hits a
 * subscription usage limit or 429 quota wall.
 */
import type { AccountId } from '../llm/accounts.js';
import { modelFamily, type ModelFamily } from './external-hooks.js';
import { resolveDevModel, type DevModelOption, type Vendor } from './types.js';

export interface ClaudeAccountChoice {
  account: AccountId;
  configDir: string;
  oauthToken?: string;
}

export interface DevAccountRouter {
  /** Picks the best healthy Claude account (excluding any already-exhausted accounts). */
  pickClaudeAccount?(exclude?: readonly string[]): Promise<ClaudeAccountChoice | null>;
  /** Returns false when a candidate fallback vendor currently has zero usable accounts. */
  isVendorAvailable?(vendor: Vendor): Promise<boolean>;
}

/** Ordered fallback models when a given vendor is exhausted. */
const FALLBACK_CHAIN: Record<Vendor, readonly string[]> = {
  claude: ['agy:gemini-4-neon-high', 'codex:default'],
  agy: ['claude:opus', 'claude:sonnet', 'codex:default'],
  codex: ['claude:opus', 'agy:gemini-4-neon-high'],
  opencode: ['claude:opus', 'agy:gemini-4-neon-high'],
  deepseek: ['agy:gemini-4-neon-high', 'claude:sonnet'],
  kimi: ['agy:gemini-4-neon-high', 'claude:sonnet'],
  gemini: ['claude:opus', 'agy:gemini-4-neon-high'],
  grok: ['claude:opus', 'agy:gemini-4-neon-high'],
  cursor: ['claude:opus', 'agy:gemini-4-neon-high'],
  copilot: ['claude:opus', 'agy:gemini-4-neon-high'],
  qwen: ['claude:opus', 'agy:gemini-4-neon-high'],
};

/**
 * Minimum reset wait before triggering automatic cross-provider fallback (short transient 429s wait/retry on
 * the same provider instead of switching model mid-session).
 */
export const AUTO_FALLBACK_MIN_WAIT_MS = 5 * 60_000;

/**
 * Picks a healthy fallback DevModelOption for `failedModelId`, respecting excluded vendors and model families
 * (so cross-family review constraints are preserved).
 */
export async function pickFallbackModel(
  failedModelId: string,
  opts: {
    excludeVendors?: readonly Vendor[];
    excludeFamilies?: readonly ModelFamily[];
    isVendorAvailable?: (vendor: Vendor) => Promise<boolean>;
  } = {},
): Promise<DevModelOption | null> {
  const failed = resolveDevModel(failedModelId);
  const exclVendors = new Set<Vendor>([failed.vendor, ...(opts.excludeVendors ?? [])]);
  const exclFamilies = new Set<ModelFamily>(opts.excludeFamilies ?? []);
  const candidates = FALLBACK_CHAIN[failed.vendor] ?? [];
  for (const id of candidates) {
    const opt = resolveDevModel(id);
    if (exclVendors.has(opt.vendor)) continue;
    if (exclFamilies.has(modelFamily(opt.id))) continue;
    if (opts.isVendorAvailable) {
      const ok = await opts.isVendorAvailable(opt.vendor).catch(() => true);
      if (!ok) continue;
    }
    return opt;
  }
  return null;
}

/** Synchronous suggestion (for UI banners when a session enters a usage-limit hold). */
export function suggestFallbackModel(failedModelId: string, excludeVendors: readonly Vendor[] = []): DevModelOption | null {
  const failed = resolveDevModel(failedModelId);
  const excl = new Set<Vendor>([failed.vendor, ...excludeVendors]);
  for (const id of FALLBACK_CHAIN[failed.vendor] ?? []) {
    const opt = resolveDevModel(id);
    if (!excl.has(opt.vendor)) return opt;
  }
  return null;
}
