/** OpenAI-compatible HTTP chat-completions adapter for API-billed providers (DeepSeek, Moonshot Kimi). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { estimateUsd, usdToKrw } from './price.js';
import type { AdapterOutput, ApiVendor, LlmRequest, Sampling } from './types.js';

export const DEEPSEEK_SECRET = 'deepseek:api-key';
export const KIMI_SECRET = 'moonshot:api-key';
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const KIMI_BASE_URL = 'https://api.moonshot.ai/v1';

export interface ApiVendorMeta { id: ApiVendor; secret: string; baseUrl: string; envBaseUrl: string; label: string; defaultTimeoutMs: number }
export const API_VENDORS: Readonly<Record<ApiVendor, ApiVendorMeta>> = {
  deepseek: { id: 'deepseek', secret: DEEPSEEK_SECRET, baseUrl: DEEPSEEK_BASE_URL, envBaseUrl: 'DEEPSEEK_BASE_URL', label: 'DeepSeek', defaultTimeoutMs: 60_000 },
  kimi: { id: 'kimi', secret: KIMI_SECRET, baseUrl: KIMI_BASE_URL, envBaseUrl: 'MOONSHOT_BASE_URL', label: 'Moonshot (Kimi)', defaultTimeoutMs: 90_000 },
};

export const isApiVendor = (vendor: string): vendor is ApiVendor => vendor === 'deepseek' || vendor === 'kimi';
export const apiVendorSecret = (vendor: ApiVendor): string => API_VENDORS[vendor].secret;

const keyCache = new Map<string, { value: string | undefined; until: number }>();
const keyCacheGen = new Map<string, number>();
let globalKeyCacheGen = 0;
const KEY_CACHE_TTL_MS = 30_000;

export const providerKeyCacheGen = (vendor: ApiVendor): number => globalKeyCacheGen + (keyCacheGen.get(vendor) ?? 0);
export function clearProviderKeyCache(vendor?: ApiVendor): void {
  if (vendor) { keyCache.delete(vendor); keyCacheGen.set(vendor, (keyCacheGen.get(vendor) ?? 0) + 1); }
  else { keyCache.clear(); globalKeyCacheGen += 1; }
}

export function createProviderKeyResolver(
  readSecret: (name: string) => Promise<string | undefined>, ttlMs = KEY_CACHE_TTL_MS,
): (vendor: ApiVendor) => Promise<string | undefined> {
  return async (vendor) => {
    const now = Date.now(), hit = keyCache.get(vendor);
    if (hit && hit.until > now) return hit.value;
    const value = (await readSecret(apiVendorSecret(vendor)).catch(() => undefined))?.trim() || undefined;
    keyCache.set(vendor, { value, until: now + ttlMs });
    return value;
  };
}

export function resolveApiBaseUrl(vendor: ApiVendor, configured?: string): string {
  const fromEnv = (process.env.VITEST || process.env.NODE_ENV === 'test') ? process.env[API_VENDORS[vendor].envBaseUrl]?.trim() : undefined;
  return (configured?.trim() || fromEnv || API_VENDORS[vendor].baseUrl).replace(/\/+$/, '');
}

export function validateHttpsBaseUrl(baseUrl: string): 'ok' | 'invalid' | 'non_https' {
  try { return new URL(baseUrl).protocol === 'https:' ? 'ok' : 'non_https'; } catch { return 'invalid'; }
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const HTTP_HINTS: Record<number, string> = { 401: ' unauthorized', 402: ' payment required: quota exceeded', 429: ' rate limit exceeded' };
const HTTP_MAX_ATTEMPTS = 3, HTTP_BACKOFF_MS = 500, HTTP_WAIT_CAP_MS = 10_000;

async function userContent(req: LlmRequest): Promise<string | unknown[]> {
  if (!req.images?.length) return String(req.prompt);
  const parts: unknown[] = [{ type: 'text', text: String(req.prompt) }];
  for (const file of req.images) {
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (type) parts.push({ type: 'image_url', image_url: { url: `data:${type};base64,${(await fs.readFile(file)).toString('base64')}` } });
  }
  return parts;
}

export function samplingBody(s: Sampling | undefined): Record<string, unknown> {
  if (!s) return {};
  const inRange = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  const stop = (s.stop ?? []).filter((x) => typeof x === 'string' && x.length > 0).slice(0, 4);
  return {
    ...(inRange(s.temperature, 0, 2) ? { temperature: s.temperature } : {}),
    ...(inRange(s.frequencyPenalty, -2, 2) ? { frequency_penalty: s.frequencyPenalty } : {}),
    ...(inRange(s.presencePenalty, -2, 2) ? { presence_penalty: s.presencePenalty } : {}),
    ...(inRange(s.maxTokens, 1, 64_000) ? { max_tokens: Math.floor(s.maxTokens!) } : {}),
    ...(stop.length ? { stop } : {}),
  };
}

export function extractJsonText(raw: string): string {
  const s = raw.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '').trim();
  return /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(s)?.[1]?.trim() ?? s;
}

export interface OpenAiUsageRaw {
  prompt_tokens?: unknown; completion_tokens?: unknown; prompt_cache_hit_tokens?: unknown; prompt_cache_miss_tokens?: unknown;
  cached_tokens?: unknown; cache_creation_input_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown }; completion_tokens_details?: { reasoning_tokens?: unknown }; cost?: unknown;
}
export interface ExtractedApiUsage {
  tokensIn: number; tokensOut: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; billedUsd?: number;
}
export interface OpenAiCompatDeps {
  vendor: ApiVendor; key?: string; baseUrl?: string; timeoutMs?: number; signal?: AbortSignal;
  fetch: typeof fetch; now?: () => number; random?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const posInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

export function extractOpenAiUsage(raw: OpenAiUsageRaw | undefined): ExtractedApiUsage {
  if (!raw) return { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const billedUsd = typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : undefined;
  return {
    tokensIn: posInt(raw.prompt_tokens), tokensOut: posInt(raw.completion_tokens),
    cacheReadTokens: posInt(raw.prompt_cache_hit_tokens) || posInt(raw.prompt_tokens_details?.cached_tokens) || posInt(raw.cached_tokens),
    cacheWriteTokens: posInt(raw.cache_creation_input_tokens), reasoningTokens: posInt(raw.completion_tokens_details?.reasoning_tokens),
    ...(billedUsd !== undefined ? { billedUsd } : {}),
  };
}

function retryAfterMs(headers: Headers, nowMs: number): number | null {
  const t = headers.get('retry-after')?.trim();
  if (!t || /^-\d+$/.test(t)) return null;
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  const at = Date.parse(t);
  return Number.isNaN(at) ? null : at - nowMs;
}

const defaultSleep = (wait: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(new Error('aborted'));
  const onAbort = () => { clearTimeout(t); reject(new Error('aborted')); };
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, wait);
  signal.addEventListener('abort', onAbort, { once: true });
});

/** Runs one structured JSON LLM call against an OpenAI-compatible API provider (DeepSeek / Moonshot Kimi). */
export async function runOpenAiCompat(req: LlmRequest, d: OpenAiCompatDeps): Promise<AdapterOutput> {
  const meta = API_VENDORS[d.vendor];
  if (!d.key?.trim()) return { ok: false, error: `${d.vendor} API key missing (keychain: ${meta.secret})` };
  const baseUrl = resolveApiBaseUrl(d.vendor, d.baseUrl);
  const urlCheck = validateHttpsBaseUrl(baseUrl);
  if (urlCheck !== 'ok') return { ok: false, error: `${d.vendor} ${urlCheck === 'invalid' ? 'invalid base_url' : 'HTTPS base_url required'}` };

  const ms = d.timeoutMs !== undefined ? Math.min(req.timeoutMs ?? d.timeoutMs, d.timeoutMs) : (req.timeoutMs ?? meta.defaultTimeoutMs);
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  const signal = d.signal ? AbortSignal.any([ctl.signal, d.signal]) : ctl.signal;
  const nowMs = d.now ?? Date.now, random = d.random ?? Math.random, sleep = d.sleep ?? defaultSleep;
  const deadline = nowMs() + ms, promptChars = String(req.system).length + String(req.prompt).length;

  const usage: ExtractedApiUsage = { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const usageResult = () => {
    const costUsd = usage.billedUsd ?? estimateUsd(d.vendor, req.spec.model, usage.tokensIn, usage.tokensOut, usage.cacheReadTokens, usage.cacheWriteTokens);
    return {
      ...(usage.tokensIn > 0 ? { tokensIn: usage.tokensIn } : {}), ...(usage.tokensOut > 0 ? { tokensOut: usage.tokensOut } : {}),
      ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
      ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}),
      ...(costUsd > 0 ? { costUsd, costKrw: usdToKrw(costUsd) } : { costUsd: 0, costKrw: 0 }),
    };
  };
  const fail = (msg: string): AdapterOutput => ({ ok: false, error: `${d.vendor} ${msg}`, ...usageResult() });

  const hasSchema = Boolean(req.schema && Object.keys(req.schema).length > 0);
  const isThinking = /reasoner|-r1\b/i.test(req.spec.model) || (d.vendor === 'deepseek' && /(?:^|-)flash\b/i.test(req.spec.model));
  let structured = hasSchema && !isThinking && d.vendor !== 'deepseek', sampling = isThinking ? undefined : req.sampling, retries = 0;

  const systemText = hasSchema ? `${String(req.system)}\nReturn ONLY a valid JSON object matching this schema: ${JSON.stringify(req.schema)}` : String(req.system);
  const messages: { role: string; content: unknown }[] = [{ role: 'system', content: systemText }];

  const fetchOnce = async (): Promise<Response> => {
    for (;;) {
      if (signal.aborted || nowMs() >= deadline) throw new Error('timeout');
      const payload: Record<string, unknown> = {
        model: req.spec.model, messages, ...samplingBody(sampling),
        ...(hasSchema ? { response_format: structured ? { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: req.schema } } : { type: 'json_object' } } : {}),
      };
      const res = await d.fetch(`${baseUrl}/chat/completions`, {
        method: 'POST', signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${d.key!.trim()}` },
        body: JSON.stringify(payload),
      });
      if (res.status !== 503 || retries >= HTTP_MAX_ATTEMPTS - 1) return res;
      const backoff = Math.round(HTTP_BACKOFF_MS * 2 ** retries * (1 + random() * 0.25));
      const after = retryAfterMs(res.headers, nowMs()), remaining = deadline - nowMs();
      if (after !== null && after > 0 && (after > HTTP_WAIT_CAP_MS || after > remaining)) return res;
      const wait = Math.min(HTTP_WAIT_CAP_MS, after !== null && after > 0 ? Math.max(backoff, after) : backoff);
      if (wait > remaining) return res;
      await res.body?.cancel().catch(() => undefined);
      retries += 1;
      await sleep(wait, signal);
    }
  };

  let initialContent: string | unknown[];
  try { initialContent = await userContent(req); } catch { clearTimeout(timer); return fail('attachment unreadable'); }
  let validator: z.ZodType | null;
  try { validator = hasSchema ? z.fromJSONSchema(req.schema) : null; } catch { clearTimeout(timer); return fail('invalid schema'); }

  try {
    messages.push({ role: 'user', content: initialContent });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchOnce();
      if (!response.ok) {
        if (response.status === 400 || response.status === 422) {
          const errBody = (await response.text().catch(() => '')).slice(0, 500);
          if (sampling && (!errBody || /temperature|sampling|frequency_penalty|presence_penalty|max_tokens|stop\b/i.test(errBody))) { sampling = undefined; attempt--; continue; }
          if (structured && (!errBody || /response_format|json_schema|strict|schema/i.test(errBody))) { structured = false; attempt--; continue; }
        } else { await response.body?.cancel().catch(() => undefined); }
        return fail(`HTTP ${response.status}${HTTP_HINTS[response.status] ?? ''}`);
      }
      let body: { choices?: { message?: { content?: string; reasoning_content?: string } }[]; usage?: OpenAiUsageRaw };
      try { body = await response.json() as typeof body; }
      catch (err) {
        if (signal.aborted || nowMs() >= deadline || !(err instanceof SyntaxError)) throw err;
        return fail('invalid JSON response');
      }
      const u = extractOpenAiUsage(body.usage);
      usage.tokensIn += u.tokensIn; usage.tokensOut += u.tokensOut;
      usage.cacheReadTokens += u.cacheReadTokens; usage.cacheWriteTokens += u.cacheWriteTokens; usage.reasoningTokens += u.reasoningTokens;
      if (u.billedUsd !== undefined) usage.billedUsd = (usage.billedUsd ?? 0) + u.billedUsd;

      if (!Array.isArray(body.choices) || !body.choices.length) return fail('empty response');
      const rawText = body.choices[0]?.message?.content ?? '';
      if (!hasSchema) return { ok: true, output: rawText, ...usageResult() };
      try {
        const parsed = JSON.parse(extractJsonText(rawText));
        return { ok: true, output: validator ? validator.parse(parsed) : parsed, ...usageResult() };
      } catch {
        messages.push(
          { role: 'assistant', content: '(invalid output omitted)' },
          { role: 'user', content: 'The response was invalid JSON or did not match the schema. Return ONLY a corrected JSON object matching the original schema.' },
        );
      }
    }
    return fail('invalid structured output after one repair');
  } catch {
    if (d.signal?.aborted) return fail('aborted');
    return fail(ctl.signal.aborted || nowMs() >= deadline ? `timed out (limit ${ms} ms, prompt ${promptChars} chars)` : 'fetch failed');
  } finally { clearTimeout(timer); }
}
