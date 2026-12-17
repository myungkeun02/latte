export type Vendor = 'claude' | 'gemini' | 'agy' | 'deepseek' | 'kimi';
/** HTTP OpenAI-compatible API providers billed per token. */
export type ApiVendor = 'deepseek' | 'kimi';
export const REVIEW_VENDORS: readonly Vendor[] = ['gemini'];
export type Company = 'anthropic' | 'google' | 'deepseek' | 'moonshot';
export type Tier = 'C' | 'B' | 'A' | 'S';
export type Sensitivity = 'normal' | 'masked' | 'private';
export type MaskedText = string & { readonly __masked?: unique symbol };

export interface ModelSpec {
  vendor: Vendor;
  model: string;
  effort?: string;
  company?: Company;
  vision?: boolean;
}

export interface Sampling {
  temperature?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  maxTokens?: number;
  stop?: string[];
}

export interface LlmRequest {
  spec: ModelSpec;
  tier: Tier;
  agent: string;
  purpose: string;
  sensitivity?: Sensitivity;
  system: string | MaskedText;
  prompt: string | MaskedText;
  schema: Record<string, unknown>;
  timeoutMs?: number;
  account?: import('./accounts.js').AccountId;
  routeReason?: string;
  images?: string[];
  sampling?: Sampling;
  sessionId?: string;
  taskId?: string;
}

export interface AdapterOutput {
  ok: boolean;
  output?: unknown;
  error?: string;
  tokensIn?: number;
  tokensOut?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costKrw?: number;
  costUsd?: number;
  estKrw?: number;
  inputUncached?: boolean;
}

export interface LlmResult extends AdapterOutput {
  ms: number;
}
