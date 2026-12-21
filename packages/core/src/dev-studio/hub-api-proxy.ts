/**
 * Shared API-agent transport types and bounded HTTP/usage helpers for OpenAI-compatible
 * pay-per-token providers (`ApiAgentConnection`, `ApiChatConnection`, `DevRunner`).
 */
import { extractOpenAiUsage, type OpenAiUsageRaw } from '../llm/openai-compat.js';
import type { AdapterOutput, ApiVendor } from '../llm/types.js';

export const MAX_TOOL_CALLS_PER_MSG = 64;
export const MAX_TOOL_CALL_ID_LEN = 200;
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface DevApiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface DevApiToolDef {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export type DevApiToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };

export type DevApiChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; reasoning_content?: string; tool_calls?: DevApiToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string; name?: string };

export interface DevApiChatRequest {
  vendor: ApiVendor;
  model: string;
  messages: readonly DevApiChatMessage[];
  stream: boolean;
  signal: AbortSignal;
  sessionId?: string;
  tools?: readonly DevApiToolDef[];
  tool_choice?: DevApiToolChoice;
}

export interface DevApiReviewRequest {
  vendor: ApiVendor;
  model: string;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
  sessionId?: string;
}

/** Pluggable transport for Dev Studio API-vendor calls (chat streaming + structured review). */
export interface DevApiCaller {
  checkBudget?(vendor: ApiVendor, signal?: AbortSignal): Promise<boolean>;
  chat(req: DevApiChatRequest): Promise<Response>;
  review(req: DevApiReviewRequest): Promise<AdapterOutput>;
}

/** Thrown when a devnode cannot reach or authenticate with the hub for an API model call. */
export class HubApiUnreachableError extends Error {
  readonly hubUnreachable = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'HubApiUnreachableError';
  }
}

export function isHubUnreachableError(e: unknown): e is HubApiUnreachableError {
  return Boolean(e && typeof e === 'object' && (e as { hubUnreachable?: unknown }).hubUnreachable === true);
}

const CONTEXT_LENGTH_ERROR_RE = /(?:context[_\s-]*length|maximum context|max(?:imum)?\s+tokens|too\s+many\s+tokens|prompt\s+is\s+too\s+long|input\s+(?:is\s+)?too\s+long|exceed(?:s|ed)?\s+.*(?:context|token\s+limit))/i;

/** Detects OpenAI/DeepSeek/Kimi context-length overflow error bodies without exposing raw upstream payloads. */
export function isContextLengthErrorText(text: string): boolean {
  return Boolean(text && CONTEXT_LENGTH_ERROR_RE.test(text));
}

/** Reads at most `maxBytes` UTF-8 text from a Response body and cancels any remaining stream bytes. */
export async function readBoundedResponseText(res: Response, maxBytes = 4096): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remain) break;
    }
  } catch { /* ignore read error */ } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!chunks.length) return '';
  return Buffer.concat(chunks).toString('utf8');
}

export function hasPositiveOpenAiUsage(raw: OpenAiUsageRaw | undefined): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const u = extractOpenAiUsage(raw);
  return u.tokensIn > 0 || u.tokensOut > 0 || u.cacheReadTokens > 0 || u.cacheWriteTokens > 0 || u.reasoningTokens > 0 || (u.billedUsd !== undefined && u.billedUsd > 0);
}

export function httpErrorHint(status: number): string {
  if (status === 401) return ' unauthorized (API 키를 확인해 주세요)';
  if (status === 402) return ' payment required: quota exceeded';
  return status === 429 ? ' rate limit exceeded' : '';
}
