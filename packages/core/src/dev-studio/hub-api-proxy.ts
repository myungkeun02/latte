/**
 * Authenticated hub↔devnode API proxy for pay-per-token providers (DeepSeek, Moonshot Kimi).
 * Keeps provider API keys and Postgres `llm_calls` budget enforcement exclusively on the hub:
 *   - Hub `/m/v1/devnode/api/{budget,chat,review}`: devnode Bearer auth, shared budget check, hub key injection,
 *     streaming SSE / JSON response, and `llm_calls` usage recording.
 *   - Devnode `createHubApiCaller`: pluggable `DevApiCaller` for `ApiChatConnection` and `DevRunner.reviewCall`.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import { defaultAccountForVendor } from '../llm/accounts.js';
import {
  API_VENDORS, extractOpenAiUsage, isApiVendor, resolveApiBaseUrl, runOpenAiCompat, validateHttpsBaseUrl,
  type OpenAiUsageRaw,
} from '../llm/openai-compat.js';
import { estimateUsd, KRW_PER_USD } from '../llm/price.js';
import type { AdapterOutput, ApiVendor } from '../llm/types.js';
import type { ModelTable } from './external-hooks.js';
import { formatCleanupChildrenText } from './auto-archive.js';
import { validateHubCallbackUrl } from './hub-url.js';
import { API_CHAT_DEV_MODELS, type DevBrowserShowHandler, type DevBrowserShowResult, type DevChildReportPayload, type DevChildReportSender, type DevCiWaitSummary, type DevCleanupChildrenHandler, type DevSessionLive, type DevWaitForCiHandler, type DevWaitForCiResult } from './types.js';
import { buildDevUsageEvent, type DevUsageEvent } from './usage-rollup.js';

export { validateHubCallbackUrl };

export const DEVNODE_API_FALLBACK_REASON = 'API 모델(DeepSeek·Kimi)은 서버 맥(허브)에서만 실행돼요.';
export const DEVNODE_BROWSER_SHOW_PATH = '/m/v1/devnode/browser-show';
export const DEVNODE_CHILD_REPORT_PATH = '/m/v1/devnode/child-report';
export const DEVNODE_CLEANUP_CHILDREN_PATH = '/m/v1/devnode/cleanup-children';
export const DEVNODE_WAIT_FOR_CI_PATH = '/m/v1/devnode/wait-for-ci';
const MAX_PROXY_JSON_BYTES = 2 * 1024 * 1024;
// Sized to accommodate JSON-escaped `write_file` tool arguments up to `MAX_WRITE_BYTES` (2 MiB) in a single SSE chunk.
const MAX_SSE_INSPECT_LINE_CHARS = 5 * 1024 * 1024;
const MAX_UPSTREAM_JSON_BYTES = 4 * 1024 * 1024;
// Deploy order: update the hub before devnodes — older hubs reject `role: 'tool'`, `tools`, or >200 messages with HTTP 400 `shape`.
const MAX_MESSAGES = 400;
const MAX_TOOLS = 64;
export const MAX_TOOL_CALLS_PER_MSG = 64;
export const MAX_TOOL_CALL_ID_LEN = 200;
const MAX_TOOL_DESC_LEN = 8192;
const CHAT_TIMEOUT_MS = 10 * 60_000;
const BUDGET_TIMEOUT_MS = 10_000;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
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
  vendor: ApiVendor; model: string; system: string; prompt: string; schema: Record<string, unknown>; timeoutMs: number; signal: AbortSignal; sessionId?: string;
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
  constructor(message: string) { super(message); this.name = 'HubApiUnreachableError'; }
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

/** Extracts extra allowed model IDs for `vendor` from `policy/models.yaml` (tiers, candidates, purposeModels, pinnedModels). */
export function allowedModelsFromTable(table: ModelTable | undefined, vendor: ApiVendor): Set<string> | undefined {
  if (!table) return undefined;
  const out = new Set<string>();
  for (const tier of ['S', 'A', 'B', 'C'] as const) {
    const t = table[tier]?.[vendor];
    if (t?.model) out.add(t.model);
    for (const c of table.candidates?.[tier] ?? []) {
      if (c.vendor === vendor && c.model) out.add(c.model);
    }
  }
  for (const pm of Object.values(table.purposeModels ?? {})) {
    if (pm.spec.vendor === vendor && pm.spec.model) out.add(pm.spec.model);
  }
  for (const pin of Object.values(table.pinnedModels ?? {})) {
    if (pin.vendor === vendor && pin.model) out.add(pin.model);
  }
  return out;
}

export interface DevNodeAuth {
  /** Returns the authenticated devnode `id` when `token` matches a configured devnode, else `undefined`. */
  authenticate(token: string): Promise<string | undefined>;
}

/**
 * Constant-time SHA-256 Bearer token authenticator over the hub's configured `devNodes`.
 * Reuses the existing 256-bit devnode token per task scope (HTTPS/tailnet transport); deriving a separate
 * HMAC-scoped sub-token for `/m/v1/devnode/api/*` can be done as a follow-up if blast-radius splitting is needed.
 */
export function createDevNodeTokenAuth(
  nodes: readonly { id: string; token: () => Promise<string | undefined> | string | undefined }[],
  opts: { missTtlMs?: number; now?: () => number } = {},
): DevNodeAuth {
  const missTtlMs = opts.missTtlMs ?? 30_000;
  const now = opts.now ?? Date.now;
  // Throttle repeated failed/empty Keychain lookups on unauthenticated requests.
  const missUntil = new Array<number>(nodes.length).fill(0);
  return {
    async authenticate(presented: string): Promise<string | undefined> {
      const clean = presented.trim();
      if (!clean || clean.length > 512) return undefined;
      const presentedDigest = createHash('sha256').update(clean, 'utf8').digest();
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]!;
        if (missTtlMs > 0 && missUntil[i]! > now()) continue;
        const expected = (await Promise.resolve(n.token()).catch(() => undefined))?.trim();
        if (!expected) {
          if (missTtlMs > 0) missUntil[i] = now() + missTtlMs;
          continue;
        }
        missUntil[i] = 0;
        const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
        if (timingSafeEqual(presentedDigest, expectedDigest)) return n.id;
      }
      return undefined;
    },
  };
}

export interface HubApiProxyBudget {
  (vendor: ApiVendor): Promise<boolean>;
  invalidate(vendor?: ApiVendor): void;
  trackWrite(write: Promise<unknown>): void;
}

export interface HubApiProxyDeps {
  auth: DevNodeAuth;
  providerKey: (vendor: ApiVendor) => Promise<string | undefined>;
  checkBudget: HubApiProxyBudget;
  recordUsage: (ev: DevUsageEvent) => Promise<boolean>;
  apiBaseUrl?: (vendor: ApiVendor) => string | undefined;
  /** Optional extra model names allowed per vendor (e.g. from `policy/models.yaml`) beyond `API_CHAT_DEV_MODELS`. */
  allowedModels?: (vendor: ApiVendor) => ReadonlySet<string> | readonly string[] | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  /** Override upstream chat timeout in ms (defaults to 10 minutes; shortened in tests). */
  chatTimeoutMs?: number;
  /** Max concurrent in-flight `/chat` + `/review` calls per devnode (defaults to 4). */
  maxConcurrentPerNode?: number;
  /** Global max concurrent in-flight `/chat` + `/review` calls across all devnodes sharing this proxy (defaults to 16). */
  maxConcurrentTotal?: number;
}

function isAllowedProxyModel(vendor: ApiVendor, model: string, extra?: ReadonlySet<string> | readonly string[]): boolean {
  if (!MODEL_NAME_RE.test(model)) return false;
  if (API_CHAT_DEV_MODELS[vendor].some((m) => m.model === model)) return true;
  if (!extra) return false;
  return extra instanceof Set ? extra.has(model) : (extra as readonly string[]).includes(model);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBoundedBody(req: http.IncomingMessage, limit: number): Promise<Buffer | 'too_large' | 'aborted'> {
  if (req.aborted || (req.destroyed && !req.readableEnded)) return Promise.resolve('aborted');
  if (req.readableEnded) return Promise.resolve(req.complete ? Buffer.alloc(0) : 'aborted');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: Buffer | 'too_large' | 'aborted') => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      req.off('error', onError);
      resolve(result);
    };
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        req.pause();
        finish('too_large');
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => finish(req.aborted || !req.complete ? 'aborted' : Buffer.concat(chunks));
    const onAborted = () => finish('aborted');
    const onClose = () => { if (!req.complete) finish('aborted'); };
    const onError = () => finish('aborted');
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    req.on('error', onError);
  });
}

export function hasPositiveOpenAiUsage(raw: OpenAiUsageRaw | undefined): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const u = extractOpenAiUsage(raw);
  return u.tokensIn > 0 || u.tokensOut > 0 || u.cacheReadTokens > 0 || u.cacheWriteTokens > 0 || u.reasoningTokens > 0 || (u.billedUsd !== undefined && u.billedUsd > 0);
}

function parseRequestToolCalls(raw: unknown): DevApiToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOOL_CALLS_PER_MSG) return undefined;
  const out: DevApiToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const tc = item as Record<string, unknown>;
    if (typeof tc.id !== 'string' || !tc.id || tc.id.length > MAX_TOOL_CALL_ID_LEN) return undefined;
    if (tc.type !== 'function') return undefined;
    const fn = tc.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return undefined;
    const f = fn as Record<string, unknown>;
    if (typeof f.name !== 'string' || !TOOL_NAME_RE.test(f.name) || typeof f.arguments !== 'string') return undefined;
    out.push({ id: tc.id, type: 'function', function: { name: f.name, arguments: f.arguments } });
  }
  return out;
}

function sanitizeUpstreamToolCalls(raw: unknown): DevApiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: DevApiToolCall[] = [];
  const usedIds = new Set<string>();
  for (const item of raw.slice(0, MAX_TOOL_CALLS_PER_MSG)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const tc = item as Record<string, unknown>;
    const fn = tc.function && typeof tc.function === 'object' && !Array.isArray(tc.function)
      ? tc.function as Record<string, unknown>
      : undefined;
    if (!fn) continue;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name || !TOOL_NAME_RE.test(name)) continue;
    const rawId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${out.length}`;
    let id = rawId.slice(0, MAX_TOOL_CALL_ID_LEN);
    if (usedIds.has(id)) {
      const suffix = `_${out.length}`;
      id = `${id.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LEN - suffix.length))}${suffix}`;
      let n = 1;
      while (usedIds.has(id)) {
        const extra = `_${out.length}_${n++}`;
        id = `${id.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LEN - extra.length))}${extra}`;
      }
    }
    usedIds.add(id);
    const args = typeof fn.arguments === 'string'
      ? (fn.arguments.trim() ? fn.arguments : '{}')
      : fn.arguments != null ? JSON.stringify(fn.arguments) : '{}';
    out.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return out;
}

function parseMessages(raw: unknown): DevApiChatMessage[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) return undefined;
  const out: DevApiChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const r = item as Record<string, unknown>;
    if (r.role === 'system' || r.role === 'user') {
      if (typeof r.content !== 'string') return undefined;
      out.push({ role: r.role, content: r.content });
      continue;
    }
    if (r.role === 'assistant') {
      const hasContent = typeof r.content === 'string';
      if (!hasContent && r.content !== null && r.content !== undefined) return undefined;
      let toolCalls: DevApiToolCall[] | undefined;
      if (r.tool_calls !== undefined) {
        toolCalls = parseRequestToolCalls(r.tool_calls);
        if (!toolCalls) return undefined;
      }
      if (!hasContent && !toolCalls) return undefined;
      let reasoning: string | undefined;
      if (r.reasoning_content !== undefined) {
        if (typeof r.reasoning_content !== 'string') return undefined;
        reasoning = r.reasoning_content;
      }
      out.push({
        role: 'assistant',
        content: hasContent ? (r.content as string) : null,
        ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    if (r.role === 'tool') {
      if (typeof r.tool_call_id !== 'string' || !r.tool_call_id || r.tool_call_id.length > MAX_TOOL_CALL_ID_LEN) return undefined;
      if (typeof r.content !== 'string') return undefined;
      let name: string | undefined;
      if (r.name !== undefined) {
        if (typeof r.name !== 'string' || !TOOL_NAME_RE.test(r.name)) return undefined;
        name = r.name;
      }
      out.push({
        role: 'tool',
        tool_call_id: r.tool_call_id,
        content: r.content,
        ...(name !== undefined ? { name } : {}),
      });
      continue;
    }
    return undefined;
  }
  return out;
}

function parseTools(raw: unknown): { ok: true; value?: DevApiToolDef[] } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.length > MAX_TOOLS) return { ok: false };
  const out: DevApiToolDef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false };
    const t = item as Record<string, unknown>;
    if (t.type !== 'function') return { ok: false };
    const fn = t.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return { ok: false };
    const f = fn as Record<string, unknown>;
    if (typeof f.name !== 'string' || !TOOL_NAME_RE.test(f.name)) return { ok: false };
    let description: string | undefined;
    if (f.description !== undefined) {
      if (typeof f.description !== 'string' || f.description.length > MAX_TOOL_DESC_LEN) return { ok: false };
      description = f.description;
    }
    let parameters: Record<string, unknown> | undefined;
    if (f.parameters !== undefined) {
      if (!f.parameters || typeof f.parameters !== 'object' || Array.isArray(f.parameters)) return { ok: false };
      parameters = f.parameters as Record<string, unknown>;
    }
    out.push({
      type: 'function',
      function: {
        name: f.name,
        ...(description !== undefined ? { description } : {}),
        ...(parameters !== undefined ? { parameters } : {}),
      },
    });
  }
  return { ok: true, value: out };
}

function parseToolChoice(raw: unknown): { ok: true; value?: DevApiToolChoice } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (raw === 'auto' || raw === 'none' || raw === 'required') return { ok: true, value: raw };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const r = raw as Record<string, unknown>;
  if (r.type !== 'function') return { ok: false };
  const fn = r.function;
  if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return { ok: false };
  const f = fn as Record<string, unknown>;
  if (typeof f.name !== 'string' || !TOOL_NAME_RE.test(f.name)) return { ok: false };
  return { ok: true, value: { type: 'function', function: { name: f.name } } };
}

function estimatePromptChars(messages: readonly DevApiChatMessage[], tools?: readonly DevApiToolDef[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    if (m.role === 'assistant') {
      if (m.reasoning_content) chars += m.reasoning_content.length;
      if (m.tool_calls) {
        for (const tc of m.tool_calls) chars += tc.function.name.length + tc.function.arguments.length;
      }
    }
  }
  if (tools?.length) chars += JSON.stringify(tools).length;
  return chars;
}

export function httpErrorHint(status: number): string {
  if (status === 401) return ' unauthorized (API 키를 확인해 주세요)';
  if (status === 402) return ' payment required: quota exceeded';
  return status === 429 ? ' rate limit exceeded' : '';
}

function buildUsageEventForProxy(input: {
  nodeId: string; sessionId?: string; vendor: ApiVendor; model: string; rawUsage?: OpenAiUsageRaw;
  fallbackPromptChars?: number; fallbackOutputChars?: number; durationMs: number; ok: boolean; collabRole?: 'review'; nowMs: number;
}): DevUsageEvent | undefined {
  const u = extractOpenAiUsage(input.rawUsage);
  let tokensIn = u.tokensIn, tokensOut = u.tokensOut;
  if (input.fallbackPromptChars !== undefined) {
    if (tokensIn === 0 && tokensOut === 0 && input.fallbackPromptChars > 0) tokensIn = Math.max(1, Math.ceil(input.fallbackPromptChars / 4));
    if (tokensOut === 0 && (input.fallbackOutputChars ?? 0) > 0) tokensOut = Math.max(1, Math.ceil((input.fallbackOutputChars ?? 0) / 4));
  }
  if (!input.ok && tokensIn === 0 && tokensOut === 0 && u.cacheReadTokens === 0 && u.cacheWriteTokens === 0 && u.reasoningTokens === 0 && u.billedUsd === undefined) {
    return undefined;
  }
  const costUsd = u.billedUsd ?? estimateUsd(input.vendor, input.model, tokensIn, tokensOut, u.cacheReadTokens, u.cacheWriteTokens);
  const estKrw = Math.round(costUsd * KRW_PER_USD * 100) / 100;
  const acct = defaultAccountForVendor(input.vendor) ?? `${input.vendor}-api`;
  return buildDevUsageEvent({
    id: `${input.nodeId}:proxy-${randomUUID().slice(0, 12)}`,
    at: new Date(input.nowMs).toISOString(),
    host: input.nodeId,
    sessionId: input.sessionId ? `${input.nodeId}/${input.sessionId}` : input.nodeId,
    vendor: input.vendor, model: `${input.vendor}:${input.model}`, account: acct, ok: input.ok,
    ...(input.collabRole ? { collabRole: input.collabRole } : {}),
    usage: {
      ...(tokensIn > 0 ? { inputTokens: tokensIn } : {}), ...(tokensOut > 0 ? { outputTokens: tokensOut } : {}),
      ...(u.cacheReadTokens > 0 ? { cacheReadTokens: u.cacheReadTokens } : {}),
      ...(u.cacheWriteTokens > 0 ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
      ...(u.reasoningTokens > 0 ? { reasoningTokens: u.reasoningTokens } : {}),
      ...(costUsd > 0 ? { costUsd } : {}), ...(estKrw > 0 ? { estKrw } : {}),
      durationMs: input.durationMs, account: acct,
    },
  });
}

/** Handles an already-authenticated devnode request under `/m/v1/devnode/api/*`. */
export async function handleDevNodeApiRoute(
  req: http.IncomingMessage, res: http.ServerResponse, rest: string, url: URL, nodeId: string, deps: HubApiProxyDeps,
): Promise<void> {
  const method = req.method ?? 'GET';
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? globalThis.fetch;

  if (rest === 'budget') {
    if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method' });
    const vendor = url.searchParams.get('vendor')?.trim() ?? '';
    if (!isApiVendor(vendor)) return sendJson(res, 400, { ok: false, error: 'shape' });
    return sendJson(res, 200, { ok: true, allowed: await deps.checkBudget(vendor).catch(() => false) });
  }
  if (rest !== 'chat' && rest !== 'review') return sendJson(res, 404, { ok: false, error: 'not_found' });
  if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });

  const rawBody = await readBoundedBody(req, MAX_PROXY_JSON_BYTES);
  if (rawBody === 'aborted') return;
  if (rawBody === 'too_large') {
    res.setHeader('Connection', 'close');
    sendJson(res, 413, { ok: false, error: 'too_large' });
    res.once('finish', () => {
      const t = setTimeout(() => { try { req.destroy(); } catch { /* gone */ } }, 200);
      t.unref?.();
      res.once('close', () => clearTimeout(t));
    });
    return;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody.toString('utf8') || '{}'); } catch { return sendJson(res, 400, { ok: false, error: 'json' }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return sendJson(res, 400, { ok: false, error: 'shape' });
  const body = parsed as Record<string, unknown>;
  const vendor = typeof body.vendor === 'string' ? body.vendor.trim() : '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!isApiVendor(vendor) || !MODEL_NAME_RE.test(model)) return sendJson(res, 400, { ok: false, error: 'shape' });
  if (!isAllowedProxyModel(vendor, model, deps.allowedModels?.(vendor))) {
    return sendJson(res, 400, { ok: false, error: 'model_not_allowed', message: `허용되지 않은 모델이에요: ${vendor}:${model}` });
  }
  const meta = API_VENDORS[vendor];
  const sessionId = typeof body.sessionId === 'string' ? (body.sessionId.trim().slice(0, 200) || undefined) : undefined;

  // Validate endpoint-specific request fields before touching Postgres budget or Keychain secrets.
  let reviewReq: { system: string; prompt: string; schema: Record<string, unknown>; timeoutMs: number } | undefined;
  let chatReq: { messages: DevApiChatMessage[]; stream: boolean; tools?: DevApiToolDef[]; toolChoice?: DevApiToolChoice } | undefined;
  if (rest === 'review') {
    const system = typeof body.system === 'string' ? body.system : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    const schema = body.schema && typeof body.schema === 'object' && !Array.isArray(body.schema) ? body.schema as Record<string, unknown> : undefined;
    if (!system || !prompt || !schema) return sendJson(res, 400, { ok: false, error: 'shape' });
    const timeoutMs = Math.max(1_000, Math.min(600_000, Math.floor(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : 120_000)));
    reviewReq = { system, prompt, schema, timeoutMs };
  } else {
    const messages = parseMessages(body.messages);
    const parsedTools = parseTools(body.tools);
    const parsedToolChoice = parseToolChoice(body.tool_choice);
    if (!messages || !parsedTools.ok || !parsedToolChoice.ok) return sendJson(res, 400, { ok: false, error: 'shape' });
    if (parsedToolChoice.value !== undefined && !parsedTools.value?.length) {
      return sendJson(res, 400, { ok: false, error: 'shape' });
    }
    if (
      parsedToolChoice.value !== undefined
      && typeof parsedToolChoice.value === 'object'
      && !parsedTools.value?.some((t) => t.function.name === (parsedToolChoice.value as { function: { name: string } }).function.name)
    ) {
      return sendJson(res, 400, { ok: false, error: 'shape' });
    }
    chatReq = {
      messages,
      stream: body.stream !== false,
      ...(parsedTools.value?.length ? { tools: parsedTools.value } : {}),
      ...(parsedTools.value?.length && parsedToolChoice.value !== undefined ? { toolChoice: parsedToolChoice.value } : {}),
    };
  }

  if (req.aborted || res.destroyed || res.closed) return;
  // 1) Shared hub budget check (fail-closed; non-bypassable even if devnode skips GET /budget).
  if (!(await deps.checkBudget(vendor).catch(() => false))) {
    if (!req.aborted && !res.destroyed && !res.closed) {
      sendJson(res, 402, { ok: false, error: 'budget_exceeded', message: `${meta.label} 일일·월간 예산 한도에 도달했어요.` });
    }
    return;
  }
  if (req.aborted || res.destroyed || res.closed) return;
  // 2) Resolve provider key strictly inside the hub; never returned to the devnode.
  const key = (await deps.providerKey(vendor).catch(() => undefined))?.trim();
  if (req.aborted || res.destroyed || res.closed) return;
  if (!key) {
    return sendJson(res, 503, { ok: false, error: 'key_missing', message: `${meta.label} API 키가 없어요. 서버 맥(허브) 키체인 또는 앱 AI 연결에서 키를 넣어 주세요.` });
  }

  const upstreamCtl = new AbortController();
  let clientClosed = false;
  const onClose = () => { if (!res.writableEnded) { clientClosed = true; upstreamCtl.abort(); } };
  const detachClose = () => { res.off('close', onClose); res.off('error', onClose); };
  res.on('close', onClose);
  res.on('error', onClose);
  if (req.aborted || res.destroyed || res.closed) {
    detachClose();
    return;
  }
  const commitUsage = async (ev: DevUsageEvent | undefined): Promise<void> => {
    if (!ev) return;
    deps.checkBudget.invalidate(vendor);
    const write = deps.recordUsage(ev);
    deps.checkBudget.trackWrite(write);
    await write.catch(() => undefined);
  };

  if (reviewReq) {
    const { system, prompt, schema, timeoutMs } = reviewReq;
    const started = now();
    try {
      const out = await runOpenAiCompat(
        { spec: { vendor, model }, tier: 'A', agent: 'dev-studio', purpose: 'devstudio.review', sensitivity: 'masked', system, prompt, schema, timeoutMs },
        { vendor, key, ...(deps.apiBaseUrl ? { baseUrl: deps.apiBaseUrl(vendor) } : {}), timeoutMs, signal: upstreamCtl.signal, fetch: fetchFn },
      );
      const hasUsage = Boolean(out.tokensIn || out.tokensOut || out.cacheReadTokens || out.cacheWriteTokens || out.reasoningTokens || out.costUsd);
      const reviewOutputChars = !hasUsage && out.ok && out.output !== undefined
        ? (typeof out.output === 'string' ? out.output.length : JSON.stringify(out.output).length)
        : 0;
      await commitUsage(buildUsageEventForProxy({
        nodeId, ...(sessionId ? { sessionId } : {}), vendor, model, durationMs: Math.max(0, now() - started), ok: out.ok, collabRole: 'review', nowMs: now(),
        rawUsage: hasUsage ? {
          prompt_tokens: out.tokensIn, completion_tokens: out.tokensOut, prompt_cache_hit_tokens: out.cacheReadTokens,
          cache_creation_input_tokens: out.cacheWriteTokens, completion_tokens_details: { reasoning_tokens: out.reasoningTokens },
          ...(out.costUsd !== undefined ? { cost: out.costUsd } : {}),
        } : undefined,
        ...(!hasUsage && out.ok ? { fallbackPromptChars: system.length + prompt.length, fallbackOutputChars: reviewOutputChars } : {}),
      }));
      if (!clientClosed) return sendJson(res, 200, { ok: true, result: out });
    } finally { detachClose(); }
    return;
  }

  const { messages, stream, tools, toolChoice } = chatReq!;
  const base = resolveApiBaseUrl(vendor, deps.apiBaseUrl?.(vendor));
  if (validateHttpsBaseUrl(base) !== 'ok') {
    detachClose();
    return sendJson(res, 502, { ok: false, error: 'invalid_base_url', message: `${meta.label} HTTPS 엔드포인트가 필요해요.` });
  }

  const timer = setTimeout(() => upstreamCtl.abort(), deps.chatTimeoutMs ?? CHAT_TIMEOUT_MS);
  const started = now();
  const promptChars = estimatePromptChars(messages, tools);
  let upstreamOk = false, rawUsage: OpenAiUsageRaw | undefined, streamedChars = 0, streamedReasoningChars = 0, streamedToolChars = 0, completedOk = false, streamFailed = false;

  try {
    let upstream: Response;
    try {
      upstream = await fetchFn(`${base}/chat/completions`, {
        method: 'POST', signal: upstreamCtl.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          messages,
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          ...(tools?.length ? { tools } : {}),
          ...(tools?.length && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
        }),
      });
    } catch {
      if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_failed', message: `${meta.label} API 요청에 실패했어요.` });
      return;
    }
    if (!upstream.ok) {
      let contextOverflow = false;
      if (upstream.status === 413) {
        contextOverflow = true;
        await upstream.body?.cancel().catch(() => undefined);
      } else if (upstream.status === 400) {
        const bodySnippet = await readBoundedResponseText(upstream, 4096);
        contextOverflow = isContextLengthErrorText(bodySnippet);
      } else {
        await upstream.body?.cancel().catch(() => undefined);
      }
      if (!clientClosed) {
        sendJson(res, 502, {
          ok: false,
          error: 'upstream_http',
          upstreamStatus: upstream.status,
          ...(contextOverflow ? { upstreamErrorCode: 'context_length_exceeded' } : {}),
          message: `${vendor} HTTP ${upstream.status}${httpErrorHint(upstream.status)}`,
        });
      }
      return;
    }

    upstreamOk = true;
    const ct = upstream.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream') && upstream.body) {
      if (clientClosed) {
        await upstream.body.cancel().catch(() => undefined);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.flushHeaders();
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = '';
      let sawSseDone = false, sawFinishReason = false;
      const inspectSseLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') { sawSseDone = true; return; }
        try {
          const obj = JSON.parse(payload) as {
            choices?: {
              delta?: {
                content?: string;
                reasoning_content?: string;
                tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
              };
              finish_reason?: string | null;
            }[];
            usage?: OpenAiUsageRaw;
          };
          const first = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
          const delta = first?.delta?.content;
          if (typeof delta === 'string') streamedChars += delta.length;
          const reasoning = first?.delta?.reasoning_content;
          if (typeof reasoning === 'string') streamedReasoningChars += reasoning.length;
          const deltaTools = first?.delta?.tool_calls;
          if (Array.isArray(deltaTools)) {
            for (const tc of deltaTools) {
              if (typeof tc?.function?.name === 'string') streamedToolChars += tc.function.name.length;
              if (typeof tc?.function?.arguments === 'string') streamedToolChars += tc.function.arguments.length;
              else if (typeof tc?.id === 'string') streamedToolChars += tc.id.length;
            }
          }
          if (typeof first?.finish_reason === 'string' && first.finish_reason.length > 0) sawFinishReason = true;
          if (obj.usage && hasPositiveOpenAiUsage(obj.usage)) rawUsage = obj.usage;
        } catch { /* ignore malformed SSE chunk */ }
      };
      try {
        for (;;) {
          if (clientClosed || upstreamCtl.signal.aborted) {
            if (!clientClosed) streamFailed = true;
            upstreamCtl.abort();
            await reader.cancel().catch(() => undefined);
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const decoded = decoder.decode(value, { stream: true });
            const searchStart = sseBuf.length;
            sseBuf += decoded;
            let nl = sseBuf.indexOf('\n', searchStart);
            let lineStart = 0;
            while (nl >= 0) {
              const lineLen = nl - lineStart;
              if (lineLen > MAX_SSE_INSPECT_LINE_CHARS) {
                streamFailed = true;
                break;
              }
              inspectSseLine(sseBuf.slice(lineStart, nl));
              lineStart = nl + 1;
              nl = sseBuf.indexOf('\n', lineStart);
            }
            if (lineStart > 0) sseBuf = sseBuf.slice(lineStart);
            if (!streamFailed && sseBuf.length > MAX_SSE_INSPECT_LINE_CHARS) {
              streamFailed = true;
            }
            if (streamFailed) {
              upstreamCtl.abort();
              await reader.cancel().catch(() => undefined);
              break;
            }
          }
          if (clientClosed || upstreamCtl.signal.aborted) {
            if (!clientClosed) streamFailed = true;
            upstreamCtl.abort();
            await reader.cancel().catch(() => undefined);
            break;
          }
          if (value) {
            let okWrite = true;
            try { okWrite = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength)); } catch {
              clientClosed = true;
              upstreamCtl.abort();
              await reader.cancel().catch(() => undefined);
              break;
            }
            if (!okWrite && !clientClosed && !upstreamCtl.signal.aborted) {
              await new Promise<void>((resolve) => {
                const onErr = () => { clientClosed = true; done(); };
                const done = () => {
                  res.off('drain', done);
                  res.off('close', done);
                  res.off('error', onErr);
                  upstreamCtl.signal.removeEventListener('abort', done);
                  resolve();
                };
                if (upstreamCtl.signal.aborted || clientClosed || res.destroyed || res.closed) { done(); return; }
                res.once('drain', done);
                res.once('close', done);
                res.once('error', onErr);
                upstreamCtl.signal.addEventListener('abort', done, { once: true });
              });
            }
            if (clientClosed || upstreamCtl.signal.aborted) {
              if (!clientClosed) streamFailed = true;
              upstreamCtl.abort();
              await reader.cancel().catch(() => undefined);
              break;
            }
          }
        }
        if (!clientClosed && !streamFailed) {
          sseBuf += decoder.decode();
          if (sseBuf.trim()) inspectSseLine(sseBuf);
          // Treat clean EOF without `[DONE]` or `finish_reason` as a truncated stream so `res.destroy()` fires
          // and the devnode does not commit partial text to conversation history.
          if ((streamedChars > 0 || streamedReasoningChars > 0 || streamedToolChars > 0) && !sawSseDone && !sawFinishReason) {
            streamFailed = true;
          }
        }
      } catch {
        await reader.cancel().catch(() => undefined);
        if (!clientClosed) streamFailed = true;
      }
      completedOk = !clientClosed && !streamFailed && (streamedChars > 0 || streamedToolChars > 0) && (sawSseDone || sawFinishReason);
    } else {
      let rawJson: unknown;
      try {
        const rawText = await readBoundedResponseText(upstream, MAX_UPSTREAM_JSON_BYTES + 1);
        if (upstreamCtl.signal.aborted || clientClosed) {
          streamFailed = !clientClosed;
          if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_failed', message: `${meta.label} API 요청이 시간 초과되거나 중단되었어요.` });
          return;
        }
        if (Buffer.byteLength(rawText, 'utf8') > MAX_UPSTREAM_JSON_BYTES) {
          upstreamOk = false;
          if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_too_large', message: `${meta.label} 응답 크기가 상한을 넘었어요.` });
          return;
        }
        rawJson = JSON.parse(rawText);
      } catch {
        if (upstreamCtl.signal.aborted || clientClosed) {
          streamFailed = !clientClosed;
          if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_failed', message: `${meta.label} API 요청이 시간 초과되거나 중단되었어요.` });
        } else {
          upstreamOk = false;
          if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_invalid_json', message: `${meta.label} 응답을 해석할 수 없어요.` });
        }
        return;
      }
      if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
        upstreamOk = false;
        if (!clientClosed) sendJson(res, 502, { ok: false, error: 'upstream_invalid_json', message: `${meta.label} 응답을 해석할 수 없어요.` });
        return;
      }
      const jsonBody = rawJson as {
        choices?: { message?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }[];
        usage?: OpenAiUsageRaw;
      };
      const firstChoice = Array.isArray(jsonBody.choices) ? jsonBody.choices[0] : undefined;
      const rawContent = firstChoice?.message?.content;
      const content = typeof rawContent === 'string' ? rawContent : '';
      const rawReasoning = firstChoice?.message?.reasoning_content;
      const reasoning = typeof rawReasoning === 'string' ? rawReasoning : '';
      const toolCalls = sanitizeUpstreamToolCalls(firstChoice?.message?.tool_calls);
      const finishReason = typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason ? firstChoice.finish_reason : undefined;
      streamedChars = content.length;
      streamedReasoningChars = reasoning.length;
      streamedToolChars = toolCalls.reduce((sum, tc) => sum + tc.function.name.length + tc.function.arguments.length, 0);
      rawUsage = hasPositiveOpenAiUsage(jsonBody.usage) ? jsonBody.usage : undefined;
      completedOk = !clientClosed && (content.trim().length > 0 || toolCalls.length > 0);
      await commitUsage(buildUsageEventForProxy({
        nodeId, ...(sessionId ? { sessionId } : {}), vendor, model, rawUsage,
        fallbackPromptChars: promptChars, fallbackOutputChars: streamedChars + streamedReasoningChars + streamedToolChars,
        durationMs: Math.max(0, now() - started), ok: completedOk, nowMs: now(),
      }));
      upstreamOk = false;
      const outMessage: Record<string, unknown> = { content };
      if (reasoning) outMessage.reasoning_content = reasoning;
      if (toolCalls.length) outMessage.tool_calls = toolCalls;
      const outChoice: Record<string, unknown> = { message: outMessage };
      if (finishReason) outChoice.finish_reason = finishReason;
      if (!clientClosed) sendJson(res, 200, { choices: [outChoice], ...(rawUsage ? { usage: rawUsage } : {}) });
      return;
    }
  } finally {
    clearTimeout(timer);
    detachClose();
    if (upstreamOk) {
      await commitUsage(buildUsageEventForProxy({
        nodeId, ...(sessionId ? { sessionId } : {}), vendor, model, rawUsage,
        fallbackPromptChars: promptChars, fallbackOutputChars: streamedChars + streamedReasoningChars + streamedToolChars,
        durationMs: Math.max(0, now() - started), ok: completedOk, nowMs: now(),
      }));
    }
    if (res.headersSent && !res.writableEnded) {
      try {
        // On mid-stream upstream failure/timeout, destroy the socket rather than sending a clean chunked EOF so the
        // devnode treats the truncated stream as an error instead of saving partial output to conversation history.
        if (streamFailed) res.destroy();
        else res.end();
      } catch { /* gone */ }
    }
  }
}

export interface HubApiCallerOptions {
  resolveHub: () => Promise<{ url?: string; token?: string }> | { url?: string; token?: string };
  fallbackReason?: string;
  fetch?: typeof fetch;
  budgetTimeoutMs?: number;
  /** Extra client-side timeout buffer added to `review.timeoutMs` (defaults to 15s; shortened in tests). */
  reviewTimeoutBufferMs?: number;
}

/** Devnode-side `DevApiCaller` routing budget checks, streaming chat, and reviews through hub `/m/v1/devnode/api/*`. */
export function createHubApiCaller(opts: HubApiCallerOptions): DevApiCaller {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const fallback = opts.fallbackReason?.trim() || DEVNODE_API_FALLBACK_REASON;
  const unreachableMsg = (detail?: string) =>
    detail ? `서버 맥(허브)에 연결할 수 없어요(${detail}). ${fallback}` : `서버 맥(허브)에 연결할 수 없어요. ${fallback}`;

  const resolveEndpoint = async (): Promise<{ base: string; token: string }> => {
    const info = await Promise.resolve(opts.resolveHub());
    const base = validateHubCallbackUrl(info.url);
    const token = info.token?.trim();
    if (!base || !token) throw new HubApiUnreachableError(unreachableMsg('허브 주소 또는 노드 토큰 미연결'));
    return { base, token };
  };

  const HUB_RATE_LIMIT_MSG = '허브 API 요청 한도에 도달했어요. 잠시 뒤 다시 시도해 주세요.';

  const sendHub = async (subpath: string, init: RequestInit, signal?: AbortSignal): Promise<Response> => {
    const { base, token } = await resolveEndpoint();
    let res: Response;
    try {
      res = await fetchFn(`${base}/m/v1/devnode/api/${subpath}`, {
        ...init, redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) },
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new HubApiUnreachableError(unreachableMsg());
    }
    if (res.status === 401 || res.status === 403 || res.status === 423) {
      await res.body?.cancel().catch(() => undefined);
      throw new HubApiUnreachableError(`서버 맥(허브) 노드 인증에 실패했어요. ${fallback}`);
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      throw new HubApiUnreachableError(`허브 버전이 오래돼 API 프록시를 지원하지 않아요. ${fallback}`);
    }
    return res;
  };

  return {
    async checkBudget(vendor, signal) {
      const timeoutSig = AbortSignal.timeout(opts.budgetTimeoutMs ?? BUDGET_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
      let res: Response;
      try {
        res = await sendHub(`budget?vendor=${encodeURIComponent(vendor)}`, { method: 'GET', signal: combined }, signal);
      } catch (err) {
        if (!signal?.aborted && timeoutSig.aborted) throw new HubApiUnreachableError(unreachableMsg('시간 초과'));
        throw err;
      }
      if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new HubApiUnreachableError(unreachableMsg(`HTTP ${res.status}`)); }
      const data = await res.json().catch(() => ({})) as { ok?: unknown; allowed?: unknown };
      if (data.ok !== true || typeof data.allowed !== 'boolean') throw new HubApiUnreachableError(unreachableMsg('응답 형식 오류'));
      return data.allowed;
    },

    async chat(req) {
      const res = await sendHub('chat', {
        method: 'POST', signal: req.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vendor: req.vendor,
          model: req.model,
          messages: req.messages,
          stream: req.stream,
          ...(req.tools?.length ? { tools: req.tools } : {}),
          ...(req.tools?.length && req.tool_choice !== undefined ? { tool_choice: req.tool_choice } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        }),
      }, req.signal);
      if (!res.ok) {
        if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
          await res.body?.cancel().catch(() => undefined);
          throw new HubApiUnreachableError(unreachableMsg(`HTTP ${res.status}`));
        }
        if (res.status === 400 && req.tools?.length) {
          const rawText = await readBoundedResponseText(res, 64 * 1024).catch(() => '');
          let parsed: Record<string, unknown> | undefined;
          try {
            const rawParsed = JSON.parse(rawText);
            if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
              parsed = rawParsed as Record<string, unknown>;
            }
          } catch { /* non-JSON 400 body */ }
          if (parsed?.error === 'shape' && !(typeof parsed.message === 'string' && parsed.message.trim())) {
            const message = '허브(서버 맥)가 도구 호출 요청 형식을 인식하지 못했어요. 허브를 최신 버전으로 업데이트해 주세요.';
            return new Response(JSON.stringify({ ...parsed, message }), {
              status: 400, headers: { 'Content-Type': 'application/json; charset=utf-8' },
            });
          }
          return new Response(rawText, {
            status: 400, headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json; charset=utf-8' },
          });
        }
        if (res.status === 429) {
          const rawParsed = await res.json().catch(() => undefined);
          const parsed = rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)
            ? (rawParsed as Record<string, unknown>)
            : {};
          const message = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : HUB_RATE_LIMIT_MSG;
          return new Response(JSON.stringify({ ...parsed, message }), {
            status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
      }
      return res;
    },

    async review(req) {
      const clamped = Math.max(1_000, Math.min(600_000, Math.floor(Number.isFinite(req.timeoutMs) ? req.timeoutMs : 120_000)));
      const timeoutSig = AbortSignal.timeout(clamped + (opts.reviewTimeoutBufferMs ?? 15_000));
      const combined = AbortSignal.any([req.signal, timeoutSig]);
      let res: Response;
      try {
        res = await sendHub('review', {
          method: 'POST', signal: combined, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            vendor: req.vendor, model: req.model, system: req.system, prompt: req.prompt, schema: req.schema, timeoutMs: clamped,
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          }),
        }, req.signal);
      } catch (err) {
        if (req.signal.aborted) return { ok: false, error: `${req.vendor} aborted` };
        if (timeoutSig.aborted) return { ok: false, error: '허브 검토 응답 시간이 초과되었어요.' };
        return { ok: false, error: (err as Error).message };
      }
      let data: { ok?: unknown; result?: AdapterOutput; message?: unknown };
      try {
        data = await res.json() as { ok?: unknown; result?: AdapterOutput; message?: unknown };
      } catch {
        if (req.signal.aborted) return { ok: false, error: `${req.vendor} aborted` };
        if (timeoutSig.aborted) return { ok: false, error: '허브 검토 응답 시간이 초과되었어요.' };
        data = {};
      }
      if (!res.ok) {
        const msg = typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : (res.status === 429 ? HUB_RATE_LIMIT_MSG : unreachableMsg(`HTTP ${res.status}`));
        return { ok: false, error: msg };
      }
      return data.ok === true && data.result && typeof data.result === 'object' ? data.result : { ok: false, error: unreachableMsg('응답 형식 오류') };
    },
  };
}

/** Devnode → hub authenticated caller for `browser_show` (`POST /m/v1/devnode/browser-show`). */
export function createHubBrowserShowCaller(opts: {
  resolveHub: () => Promise<{ url?: string; token?: string }> | { url?: string; token?: string };
  fetch?: typeof fetch;
  timeoutMs?: number;
}): DevBrowserShowHandler {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  return async (sessionId, req): Promise<DevBrowserShowResult> => {
    const info = await Promise.resolve(opts.resolveHub());
    const base = validateHubCallbackUrl(info.url);
    const token = info.token?.trim();
    if (!base || !token) {
      return {
        ok: false,
        code: 'disabled',
        message: '허브 서버와 아직 연결되지 않아 앱의 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행해 주세요.',
      };
    }
    let res: Response;
    try {
      res = await fetchFn(`${base}${DEVNODE_BROWSER_SHOW_PATH}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sessionId,
          url: req.url,
          reason: req.reason,
          ...(req.note ? { note: req.note } : {}),
        }),
      });
    } catch {
      return {
        ok: false,
        code: 'disabled',
        message: '허브 서버의 브라우저 화면에 연결하지 못했어요. aside CLI로 직접 진행해 주세요.',
      };
    }
    let data: Record<string, unknown> = {};
    try { data = (await res.json()) as Record<string, unknown>; } catch { /* fallback below */ }
    if (res.ok && data.ok === true && data.live && typeof data.live === 'object') {
      const msg = typeof data.message === 'string' && data.message.trim()
        ? data.message.trim()
        : '앱의 브라우저 화면에 페이지를 준비했어요.';
      return { ok: true, live: data.live as DevSessionLive, message: msg };
    }
    const rawCode = typeof data.error === 'string' ? data.error : '';
    const code: 'disabled' | 'busy' | 'stopped' | 'invalid' =
      rawCode === 'busy' || rawCode === 'stopped' || rawCode === 'invalid' ? rawCode : 'disabled';
    const message = typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : res.status === 401 || res.status === 403 || res.status === 423
        ? '서버 맥(허브) 노드 인증에 실패해 브라우저 화면을 열 수 없어요. aside CLI로 직접 진행해 주세요.'
        : res.status === 404
          ? '허브 버전이 오래돼 브라우저 화면 연동을 지원하지 않아요. aside CLI로 직접 진행해 주세요.'
          : '앱의 브라우저 화면을 열지 못했어요. aside CLI로 직접 진행해 주세요.';
    return { ok: false, code, message };
  };
}


/** Devnode → hub authenticated caller for child reports whose parent session lives on another host. */
export function createHubChildReportCaller(opts: {
  resolveHub: () => Promise<{ url?: string; token?: string }> | { url?: string; token?: string };
  fetch?: typeof fetch;
  timeoutMs?: number;
}): DevChildReportSender {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  return async (payload: DevChildReportPayload): Promise<boolean> => {
    const info = await Promise.resolve(opts.resolveHub());
    const base = validateHubCallbackUrl(info.url);
    const token = info.token?.trim();
    if (!base || !token) return false;
    try {
      const res = await fetchFn(`${base}${DEVNODE_CHILD_REPORT_PATH}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return false;
      }
      const data = await res.json().catch(() => ({})) as { ok?: unknown; delivered?: unknown };
      return data.ok === true && data.delivered === true;
    } catch {
      return false;
    }
  };
}

/** Devnode → hub authenticated caller for `cleanup_children` (hub owns views/devorg archived list + shared rules). */
export function createHubCleanupChildrenCaller(opts: {
  resolveHub: () => Promise<{ url?: string; token?: string }> | { url?: string; token?: string };
  fetch?: typeof fetch;
  timeoutMs?: number;
}): DevCleanupChildrenHandler {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return async (sessionId, req): Promise<string> => {
    const info = await Promise.resolve(opts.resolveHub());
    const base = validateHubCallbackUrl(info.url);
    const token = info.token?.trim();
    if (!base || !token) {
      throw new Error('허브 서버와 아직 연결되지 않아 하위 세션을 정리할 수 없어요.');
    }
    let res: Response;
    try {
      res = await fetchFn(`${base}${DEVNODE_CLEANUP_CHILDREN_PATH}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          dryRun: req.dryRun === true,
          ...(req.olderThanMinutes !== undefined ? { olderThanMinutes: req.olderThanMinutes } : {}),
        }),
      });
    } catch {
      throw new Error('허브 서버에 연결하지 못해 하위 세션을 정리할 수 없어요.');
    }
    let data: Record<string, unknown> = {};
    try { data = (await res.json()) as Record<string, unknown>; } catch { /* fallback below */ }
    if (res.ok && data.ok === true) {
      if (typeof data.summary === 'string' && data.summary.trim()) return data.summary;
      if (Array.isArray(data.archived) && Array.isArray(data.kept)) {
        return formatCleanupChildrenText({
          dryRun: data.dryRun === true,
          archived: data.archived as never,
          kept: data.kept as never,
        });
      }
    }
    const message = typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : res.status === 404
        ? '허브 버전이 오래돼 하위 세션 정리를 지원하지 않아요.'
        : '하위 세션을 정리하지 못했어요.';
    throw new Error(message);
  };
}

/** Devnode → hub authenticated caller for `wait_for_ci` (hub owns persistent `ci-waits.json` and the CI watcher). */
export function createHubWaitForCiCaller(opts: {
  resolveHub: () => Promise<{ url?: string; token?: string }> | { url?: string; token?: string };
  fetch?: typeof fetch;
  timeoutMs?: number;
}): DevWaitForCiHandler {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  return async (sessionId, req): Promise<DevWaitForCiResult> => {
    const info = await Promise.resolve(opts.resolveHub());
    const base = validateHubCallbackUrl(info.url);
    const token = info.token?.trim();
    if (!base || !token) {
      return { ok: false, message: '허브 서버와 아직 연결되지 않아 CI 대기를 등록할 수 없어요.' };
    }
    let res: Response;
    try {
      res = await fetchFn(`${base}${DEVNODE_WAIT_FOR_CI_PATH}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          pr: req.pr,
          ...(req.repo ? { repo: req.repo } : {}),
          ...(req.note ? { note: req.note } : {}),
          ...(req.source ? { source: req.source } : {}),
          ...(req.repoPath ? { repoPath: req.repoPath } : {}),
          ...(req.repoRemote ? { repoRemote: req.repoRemote } : {}),
          ...(req.model ? { model: req.model } : {}),
        }),
      });
    } catch {
      return { ok: false, message: '허브 서버에 연결하지 못해 CI 대기를 등록할 수 없어요.' };
    }
    let data: Record<string, unknown> = {};
    try { data = (await res.json()) as Record<string, unknown>; } catch { /* fallback below */ }
    if (res.ok && data.ok === true) {
      const wait = data.wait && typeof data.wait === 'object' ? (data.wait as DevCiWaitSummary) : undefined;
      const message = typeof data.message === 'string' && data.message.trim()
        ? data.message.trim()
        : 'CI 완료 대기를 등록했어요.';
      return {
        ok: true,
        ...(wait ? { wait } : {}),
        ...(data.duplicate === true ? { duplicate: true } : {}),
        message,
      };
    }
    const message = typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : res.status === 404
        ? '허브 버전이 오래돼 CI 완료 대기(wait_for_ci)를 지원하지 않아요.'
        : 'CI 완료 대기를 등록하지 못했어요.';
    return { ok: false, message };
  };
}
