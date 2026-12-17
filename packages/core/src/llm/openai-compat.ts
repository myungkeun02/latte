/**
 * OpenAI-compatible HTTP chat-completions adapter for API-billed providers (DeepSeek, Moonshot Kimi).
 *
 * Keys are read only through the injected Keychain getter (`src/secrets.ts`), never logged or returned in errors.
 * Supports cache-aware token accounting (`prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens`),
 * JSON schema negotiation with automatic fallback to `json_object`, one repair retry, and bounded HTTP 503 retries.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { estimateUsd, KRW_PER_USD } from './price.js';
import type { AdapterOutput, ApiVendor, LlmRequest, Sampling } from './types.js';

export const DEEPSEEK_SECRET = 'deepseek:api-key';
export const KIMI_SECRET = 'moonshot:api-key';
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const KIMI_BASE_URL = 'https://api.moonshot.ai/v1';

export interface ApiVendorMeta {
  id: ApiVendor;
  secret: string;
  baseUrl: string;
  envBaseUrl: string;
  label: string;
  defaultTimeoutMs: number;
}

export const API_VENDORS: Readonly<Record<ApiVendor, ApiVendorMeta>> = {
  deepseek: {
    id: 'deepseek',
    secret: DEEPSEEK_SECRET,
    baseUrl: DEEPSEEK_BASE_URL,
    envBaseUrl: 'DEEPSEEK_BASE_URL',
    label: 'DeepSeek',
    defaultTimeoutMs: 60_000,
  },
  kimi: {
    id: 'kimi',
    secret: KIMI_SECRET,
    baseUrl: KIMI_BASE_URL,
    envBaseUrl: 'MOONSHOT_BASE_URL',
    label: 'Moonshot (Kimi)',
    defaultTimeoutMs: 90_000,
  },
};

export function isApiVendor(vendor: string): vendor is ApiVendor {
  return vendor === 'deepseek' || vendor === 'kimi';
}

export function apiVendorSecret(vendor: ApiVendor): string {
  return API_VENDORS[vendor].secret;
}

const keyCache = new Map<string, { value: string | undefined; until: number }>();
const keyCacheGen = new Map<string, number>();
let globalKeyCacheGen = 0;
const KEY_CACHE_TTL_MS = 30_000;

/** Monotonic generation counter bumped whenever `vendor`'s cached API key is cleared/updated. */
export function providerKeyCacheGen(vendor: ApiVendor): number {
  return globalKeyCacheGen + (keyCacheGen.get(vendor) ?? 0);
}

/** Clears cached API key lookups (called after the app updates or removes a provider key). */
export function clearProviderKeyCache(vendor?: ApiVendor): void {
  if (vendor) {
    keyCache.delete(vendor);
    keyCacheGen.set(vendor, (keyCacheGen.get(vendor) ?? 0) + 1);
  } else {
    keyCache.clear();
    globalKeyCacheGen += 1;
  }
}

/**
 * Caches Keychain API key lookups briefly (30 s) so hot LLM routing loops do not spawn `security`
 * on every call; missing keys are cached too and cleared immediately if the owner adds a key in the app.
 */
export function createProviderKeyResolver(
  readSecret: (name: string) => Promise<string | undefined>,
  ttlMs = KEY_CACHE_TTL_MS,
): (vendor: ApiVendor) => Promise<string | undefined> {
  return async (vendor) => {
    const now = Date.now();
    const hit = keyCache.get(vendor);
    if (hit && hit.until > now) return hit.value;
    const raw = await readSecret(apiVendorSecret(vendor)).catch(() => undefined);
    const value = raw?.trim() || undefined;
    keyCache.set(vendor, { value, until: now + ttlMs });
    return value;
  };
}

export function resolveApiBaseUrl(vendor: ApiVendor, configured?: string): string {
  // Policy base_url takes precedence over env so ambient daemon env vars cannot redirect Bearer keys to an arbitrary host.
  const allowEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  const fromEnv = allowEnv ? process.env[API_VENDORS[vendor].envBaseUrl]?.trim() : undefined;
  return (configured?.trim() || fromEnv || API_VENDORS[vendor].baseUrl).replace(/\/+$/, '');
}

/** Validates that an API endpoint URL parses cleanly and uses HTTPS (never cleartext HTTP). */
export function validateHttpsBaseUrl(baseUrl: string): 'ok' | 'invalid' | 'non_https' {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return 'invalid';
  }
  return parsed.protocol === 'https:' ? 'ok' : 'non_https';
}

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

async function userContent(req: LlmRequest): Promise<string | unknown[]> {
  if (!req.images?.length) return String(req.prompt);
  const parts: unknown[] = [{ type: 'text', text: String(req.prompt) }];
  for (const file of req.images) {
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!type) continue;
    const b64 = (await fs.readFile(file)).toString('base64');
    parts.push({ type: 'image_url', image_url: { url: `data:${type};base64,${b64}` } });
  }
  return parts;
}

/** OpenAI-compatible sampling fields; only finite in-range values are sent. */
export function samplingBody(s: Sampling | undefined): Record<string, unknown> {
  if (!s) return {};
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  const stop = (s.stop ?? []).filter((x) => typeof x === 'string' && x.length > 0).slice(0, 4);
  return {
    ...(num(s.temperature, 0, 2) ? { temperature: s.temperature } : {}),
    ...(num(s.frequencyPenalty, -2, 2) ? { frequency_penalty: s.frequencyPenalty } : {}),
    ...(num(s.presencePenalty, -2, 2) ? { presence_penalty: s.presencePenalty } : {}),
    ...(num(s.maxTokens, 1, 64_000) ? { max_tokens: Math.floor(s.maxTokens!) } : {}),
    ...(stop.length ? { stop } : {}),
  };
}

/** Strips `<think>...</think>` blocks or markdown code fences so reasoning models parse cleanly as JSON. */
export function extractJsonText(raw: string): string {
  let s = raw.trim();
  // Some OpenAI-compatible reasoning models emit leading <think>...</think> blocks in content.
  s = s.replace(/^<think>[\s\S]*?<\/think>\s*/i, '').trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(s);
  if (fenced) s = fenced[1]!.trim();
  return s;
}

export interface OpenAiUsageRaw {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
  cached_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown };
  completion_tokens_details?: { reasoning_tokens?: unknown };
  cost?: unknown;
}

export interface ExtractedApiUsage {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  billedUsd?: number;
}

function posInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** Normalizes DeepSeek (`prompt_cache_hit_tokens`) and Moonshot/OpenAI (`prompt_tokens_details.cached_tokens`) usage. */
export function extractOpenAiUsage(raw: OpenAiUsageRaw | undefined): ExtractedApiUsage {
  if (!raw) return { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const tokensIn = posInt(raw.prompt_tokens);
  const tokensOut = posInt(raw.completion_tokens);
  const cacheReadTokens = posInt(raw.prompt_cache_hit_tokens)
    || posInt(raw.prompt_tokens_details?.cached_tokens)
    || posInt(raw.cached_tokens);
  const cacheWriteTokens = posInt(raw.cache_creation_input_tokens);
  const reasoningTokens = posInt(raw.completion_tokens_details?.reasoning_tokens);
  const billedUsd = typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : undefined;
  return {
    tokensIn,
    tokensOut,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(billedUsd !== undefined ? { billedUsd } : {}),
  };
}

const HTTP_MAX_ATTEMPTS = 3;
const HTTP_BACKOFF_MS = 500;
const HTTP_WAIT_CAP_MS = 10_000;

function retryAfterMs(headers: Headers, nowMs: number): number | null {
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const t = raw.trim();
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  if (/^-\d+$/.test(t)) return null;
  const at = Date.parse(t);
  return Number.isNaN(at) ? null : at - nowMs;
}

function defaultSleep(wait: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return; }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, wait);
    const onAbort = () => { clearTimeout(t); reject(new Error('aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface OpenAiCompatDeps {
  vendor: ApiVendor;
  key?: string;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch: typeof fetch;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Runs one structured JSON LLM call against an OpenAI-compatible API provider (DeepSeek / Moonshot Kimi). */
export async function runOpenAiCompat(req: LlmRequest, d: OpenAiCompatDeps): Promise<AdapterOutput> {
  const meta = API_VENDORS[d.vendor];
  if (!d.key?.trim()) {
    return { ok: false, error: `${d.vendor} API key missing (keychain: ${meta.secret})` };
  }
  const baseUrl = resolveApiBaseUrl(d.vendor, d.baseUrl);
  const urlCheck = validateHttpsBaseUrl(baseUrl);
  if (urlCheck === 'invalid') return { ok: false, error: `${d.vendor} invalid base_url` };
  if (urlCheck === 'non_https') return { ok: false, error: `${d.vendor} HTTPS base_url required` };

  const ms = d.timeoutMs !== undefined
    ? Math.min(req.timeoutMs ?? d.timeoutMs, d.timeoutMs)
    : (req.timeoutMs ?? meta.defaultTimeoutMs);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  const signal = d.signal ? AbortSignal.any([ctl.signal, d.signal]) : ctl.signal;
  const nowMs = d.now ?? Date.now;
  const random = d.random ?? Math.random;
  const sleep = d.sleep ?? defaultSleep;
  const deadline = nowMs() + ms;
  const promptChars = String(req.system).length + String(req.prompt).length;

  let tokensIn = 0;
  let tokensOut = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let billedUsd: number | undefined;

  const usageResult = (): Pick<AdapterOutput, 'tokensIn' | 'tokensOut' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens' | 'costUsd' | 'costKrw'> => {
    const costUsd = billedUsd ?? estimateUsd(d.vendor, req.spec.model, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens);
    const costKrw = Math.round(costUsd * KRW_PER_USD * 100) / 100;
    return {
      ...(tokensIn > 0 ? { tokensIn } : {}),
      ...(tokensOut > 0 ? { tokensOut } : {}),
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      ...(costUsd > 0 ? { costUsd, costKrw } : { costUsd: 0, costKrw: 0 }),
    };
  };

  // DeepSeek thinking-default models (`deepseek-reasoner`, `deepseek-flash` / `deepseek-v4-flash`) do not support
  // strict json_schema or sampling parameters; use json_object directly and omit sampling overrides.
  const hasSchema = Boolean(req.schema && Object.keys(req.schema).length > 0);
  const isThinkingModel = /reasoner|-r1\b/i.test(req.spec.model)
    || (d.vendor === 'deepseek' && /(?:^|-)flash\b/i.test(req.spec.model));
  let structured = hasSchema && !isThinkingModel && d.vendor !== 'deepseek';
  let sampling = isThinkingModel ? undefined : req.sampling;
  let retries = 0;

  const systemText = hasSchema
    ? `${String(req.system)}\nReturn ONLY a valid JSON object matching this schema: ${JSON.stringify(req.schema)}`
    : String(req.system);
  const messages: { role: string; content: unknown }[] = [{ role: 'system', content: systemText }];

  const fetchOnce = async (): Promise<Response> => {
    for (;;) {
      if (signal.aborted || nowMs() >= deadline) throw new Error('timeout');
      const bodyPayload: Record<string, unknown> = {
        model: req.spec.model,
        messages,
        ...samplingBody(sampling),
      };
      if (hasSchema) {
        bodyPayload.response_format = structured
          ? { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: req.schema } }
          : { type: 'json_object' };
      }
      const response = await d.fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${d.key!.trim()}`,
        },
        body: JSON.stringify(bodyPayload),
      });
      if (response.status !== 503) return response;
      if (retries >= HTTP_MAX_ATTEMPTS - 1) return response;
      const backoff = Math.round(HTTP_BACKOFF_MS * 2 ** retries * (1 + random() * 0.25));
      const after = retryAfterMs(response.headers, nowMs());
      const remaining = deadline - nowMs();
      if (after !== null && after > 0 && (after > HTTP_WAIT_CAP_MS || after > remaining)) return response;
      const wait = Math.min(HTTP_WAIT_CAP_MS, after !== null && after > 0 ? Math.max(backoff, after) : backoff);
      if (wait > remaining) return response;
      await response.body?.cancel().catch(() => undefined);
      retries += 1;
      await sleep(wait, signal);
    }
  };

  // Load local image attachments outside the network try/catch so missing local files do not trip the vendor circuit.
  // Avoid raw ENOENT text here because circuit.ts DID_NOT_RUN matches /ENOENT/ as a CLI-missing vendor fault.
  let initialContent: string | unknown[];
  try {
    initialContent = await userContent(req);
  } catch {
    clearTimeout(timer);
    return { ok: false, error: `${d.vendor} attachment unreadable`, ...usageResult() };
  }

  let validator: z.ZodType | null;
  try {
    validator = hasSchema ? z.fromJSONSchema(req.schema) : null;
  } catch {
    clearTimeout(timer);
    return { ok: false, error: `${d.vendor} invalid schema`, ...usageResult() };
  }

  try {
    messages.push({ role: 'user', content: initialContent });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchOnce();
      if (!response.ok) {
        let errBody = '';
        if (response.status === 400 || response.status === 422) {
          errBody = (await response.text().catch(() => '')).slice(0, 500);
          const samplingHint = !errBody || /temperature|sampling|frequency_penalty|presence_penalty|max_tokens|stop\b/i.test(errBody);
          const schemaHint = !errBody || /response_format|json_schema|strict|schema/i.test(errBody);
          if (sampling && samplingHint) {
            sampling = undefined;
            attempt--;
            continue;
          }
          if (structured && schemaHint) {
            structured = false;
            attempt--;
            continue;
          }
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
        const hint = response.status === 401
          ? ' unauthorized'
          : response.status === 402
            ? ' payment required: quota exceeded'
            : response.status === 429
              ? ' rate limit exceeded'
              : '';
        return { ok: false, error: `${d.vendor} HTTP ${response.status}${hint}`, ...usageResult() };
      }
      let body: {
        choices?: { message?: { content?: string; reasoning_content?: string } }[];
        usage?: OpenAiUsageRaw;
      };
      try {
        body = await response.json() as typeof body;
      } catch (err) {
        // Propagate abort/timeout/transport errors while reading a 200 body so circuit breaker & timeout classification still apply.
        if (signal.aborted || nowMs() >= deadline || !(err instanceof SyntaxError)) throw err;
        return { ok: false, error: `${d.vendor} invalid JSON response`, ...usageResult() };
      }
      const u = extractOpenAiUsage(body.usage);
      tokensIn += u.tokensIn;
      tokensOut += u.tokensOut;
      cacheReadTokens += u.cacheReadTokens;
      cacheWriteTokens += u.cacheWriteTokens;
      reasoningTokens += u.reasoningTokens;
      if (u.billedUsd !== undefined) billedUsd = (billedUsd ?? 0) + u.billedUsd;

      if (!Array.isArray(body.choices) || body.choices.length === 0) {
        return { ok: false, error: `${d.vendor} empty response`, ...usageResult() };
      }
      const rawText = body.choices[0]?.message?.content ?? '';
      if (!hasSchema) {
        return { ok: true, output: rawText, ...usageResult() };
      }
      try {
        const parsed = JSON.parse(extractJsonText(rawText));
        const validated = validator ? validator.parse(parsed) : parsed;
        return { ok: true, output: validated, ...usageResult() };
      } catch {
        // Never echo untrusted raw output back; include a fixed assistant turn so reasoner models accept alternating roles.
        messages.push(
          { role: 'assistant', content: '(invalid output omitted)' },
          {
            role: 'user',
            content: 'The response was invalid JSON or did not match the schema. Return ONLY a corrected JSON object matching the original schema.',
          },
        );
      }
    }
    return { ok: false, error: `${d.vendor} invalid structured output after one repair`, ...usageResult() };
  } catch {
    if (d.signal?.aborted) {
      return { ok: false, error: `${d.vendor} aborted`, ...usageResult() };
    }
    const timedOut = ctl.signal.aborted || nowMs() >= deadline;
    return {
      ok: false,
      error: timedOut
        ? `${d.vendor} timed out (limit ${ms} ms, prompt ${promptChars} chars)`
        : `${d.vendor} fetch failed`,
      ...usageResult(),
    };
  } finally {
    clearTimeout(timer);
  }
}
