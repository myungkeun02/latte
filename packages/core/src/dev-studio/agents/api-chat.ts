/**
 * Lightweight Dev Studio "chat" agent for direct OpenAI-compatible API providers (DeepSeek, Moonshot Kimi).
 *
 * Runs directly over HTTPS (no local CLI binary needed), keeps multi-turn conversation history in memory inside
 * `AgentPool`, supports streaming SSE deltas + cancellation via `AbortController`, and reports cache-aware
 * token usage and KRW/USD costs. Keys are read only via the injected Keychain getter (`src/secrets.ts`), never logged.
 */
import crypto from 'node:crypto';
import { maskSensitiveText } from '../../lib/mask.js';
import {
  API_VENDORS, apiVendorSecret, extractOpenAiUsage, resolveApiBaseUrl, validateHttpsBaseUrl, type OpenAiUsageRaw,
} from '../../llm/openai-compat.js';
import { defaultAccountForVendor } from '../../llm/accounts.js';
import { estimateUsd, KRW_PER_USD } from '../../llm/price.js';
import type { ApiVendor } from '../../llm/types.js';
import { API_CHAT_DEV_MODELS, type DevRateLimitReading, type DevTurnUsage } from '../types.js';
import { isHubUnreachableError, type DevApiCaller } from '../hub-api-proxy.js';
import { clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult } from './types.js';

export interface ApiChatDeps {
  /** Keychain secret getter (`deepseek` → `deepseek:api-key`, `kimi` → `moonshot:api-key`). */
  providerKey: (vendor: ApiVendor) => Promise<string | undefined>;
  /** Optional pluggable API caller (e.g. devnode proxy routing model HTTP calls through the hub so keys stay on hub). */
  apiCaller?: DevApiCaller;
  fetch?: typeof fetch;
  /** Override base URL per vendor (defaults to `API_VENDORS[vendor].baseUrl`). */
  baseUrl?: string | ((vendor: ApiVendor) => string | undefined);
  /** Optional vendor budget check (`daily_krw` / `monthly_krw`); false refuses the call cleanly. */
  checkBudget?: (vendor: ApiVendor, signal?: AbortSignal) => Promise<boolean>;
  /** Mask secrets/PII before sending prompts to external APIs (default true). */
  maskOutbound?: boolean;
  /** Optional explicit reason when direct API vendors are disabled on this host (e.g. Postgres-less devnode without hub caller). */
  disabledReason?: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const DEFAULT_SYSTEM = [
  'You are an engineering assistant in AX Dev Studio (chat/review mode; you do not execute local shell commands or edit files directly).',
  'Reply to the owner in Korean unless asked otherwise. Be concise, concrete, and accurate.',
].join(' ');

export class ApiChatConnection implements AgentConnection {
  readonly vendor: ApiVendor;
  private _ref: string | undefined;
  private _alive = false;
  private _busy = false;
  private baseUrl = '';
  private abort?: AbortController;
  private cancelled = false;
  private readonly history: ChatMessage[] = [{ role: 'system', content: DEFAULT_SYSTEM }];
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(
    vendor: ApiVendor,
    readonly spec: AgentSpec,
    private readonly deps: ApiChatDeps,
  ) {
    this.vendor = vendor;
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return this._busy; }

  async start(): Promise<void> {
    if (this.deps.apiCaller) {
      // Pluggable caller (e.g. devnode -> hub proxy): provider keys & HTTPS upstream endpoints live on the hub.
      this._ref = this.spec.resumeId || `${this.vendor}-${crypto.randomUUID().slice(0, 12)}`;
      this._alive = true;
      this.lastUsed = Date.now();
      return;
    }
    if (this.deps.disabledReason) {
      throw new Error(this.deps.disabledReason);
    }
    const meta = API_VENDORS[this.vendor];
    const key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
    if (!key) {
      throw new Error(`${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.`);
    }
    const configuredBase = typeof this.deps.baseUrl === 'function' ? this.deps.baseUrl(this.vendor) : this.deps.baseUrl;
    const base = resolveApiBaseUrl(this.vendor, configuredBase);
    if (validateHttpsBaseUrl(base) !== 'ok') {
      throw new Error(`${meta.label} HTTPS 엔드포인트가 필요해요.`);
    }
    this.baseUrl = base;
    this._ref = this.spec.resumeId || `${this.vendor}-${crypto.randomUUID().slice(0, 12)}`;
    this._alive = true;
    this.lastUsed = Date.now();
  }

  async prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    const meta = API_VENDORS[this.vendor];
    if (!this._alive) return { ok: false, error: `${meta.label} 연결이 열려 있지 않아요.` };
    if (this._busy) return { ok: false, error: '이미 실행 중이에요.' };
    if (input.images?.length) {
      return { ok: false, error: `${meta.label} 채팅 모드는 이미지 첨부를 지원하지 않아요.` };
    }
    // Claim busy state immediately before any async key/budget lookups so concurrent prompts and cancel() cannot race.
    this._busy = true;
    this.cancelled = false;
    this.lastUsed = Date.now();
    const ctl = new AbortController();
    this.abort = ctl;
    const started = Date.now();
    // Only estimate partial input spend after a 2xx response started streaming (never on DNS/connect/4xx failures).
    let responseReceived = false;
    let modelName = this.spec.model.model?.trim() || API_CHAT_DEV_MODELS[this.vendor][0]!.model;
    let promptChars = 0;
    let fullText = '';
    let rawUsage: OpenAiUsageRaw | undefined;

    const buildTurnUsage = (fallbackToPromptEstimate: boolean): DevTurnUsage | undefined => {
      const u = extractOpenAiUsage(rawUsage);
      let tokensIn = u.tokensIn;
      let tokensOut = u.tokensOut;
      if (fallbackToPromptEstimate) {
        if (tokensIn === 0 && tokensOut === 0 && promptChars > 0) {
          tokensIn = Math.max(1, Math.ceil(promptChars / 4));
        }
        if (tokensOut === 0 && fullText.length > 0) {
          tokensOut = Math.max(1, Math.ceil(fullText.length / 4));
        }
      }
      if (tokensIn === 0 && tokensOut === 0 && u.cacheReadTokens === 0 && u.cacheWriteTokens === 0 && u.reasoningTokens === 0 && u.billedUsd === undefined) {
        return undefined;
      }
      const costUsd = u.billedUsd ?? estimateUsd(this.vendor, modelName, tokensIn, tokensOut, u.cacheReadTokens, u.cacheWriteTokens);
      const estKrw = Math.round(costUsd * KRW_PER_USD * 100) / 100;
      const acct = defaultAccountForVendor(this.vendor);
      return {
        ...(tokensIn > 0 ? { inputTokens: tokensIn } : {}),
        ...(tokensOut > 0 ? { outputTokens: tokensOut } : {}),
        ...(u.cacheReadTokens > 0 ? { cacheReadTokens: u.cacheReadTokens } : {}),
        ...(u.cacheWriteTokens > 0 ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
        ...(u.reasoningTokens > 0 ? { reasoningTokens: u.reasoningTokens } : {}),
        ...(costUsd > 0 ? { costUsd } : {}),
        ...(estKrw > 0 ? { estKrw } : {}),
        durationMs: Date.now() - started,
        ...(acct ? { account: acct } : {}),
      };
    };

    try {
      let key: string | undefined;
      if (!this.deps.apiCaller) {
        // Resolve key per turn so disconnect/key rotation takes effect immediately (key resolver caches 30s + invalidates on write).
        key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
        if (this.cancelled) return { ok: false, cancelled: true };
        if (!this._alive) return { ok: false, error: `${meta.label} 연결이 닫혔어요.` };
        if (!key) {
          this._alive = false;
          return { ok: false, error: `${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.` };
        }
      }
      if (this.deps.checkBudget) {
        let budgetOk: boolean;
        try {
          budgetOk = await this.deps.checkBudget(this.vendor, ctl.signal);
        } catch (err) {
          if (this.cancelled) return { ok: false, cancelled: true };
          if (!this._alive) return { ok: false, error: `${meta.label} 연결이 닫혔어요.` };
          if (isHubUnreachableError(err)) return { ok: false, error: err.message };
          return { ok: false, error: `${meta.label} 예산 확인 중 오류가 발생했어요.` };
        }
        if (this.cancelled) return { ok: false, cancelled: true };
        if (!this._alive) return { ok: false, error: `${meta.label} 연결이 닫혔어요.` };
        if (!budgetOk) {
          return { ok: false, error: `${meta.label} 일일·월간 예산 한도에 도달했어요.` };
        }
      }
      if (this.cancelled) return { ok: false, cancelled: true };
      if (!this._alive) return { ok: false, error: `${meta.label} 연결이 닫혔어요.` };

      const outboundText = this.deps.maskOutbound === false ? input.text : maskSensitiveText(input.text);
      const userMsg: ChatMessage = { role: 'user', content: outboundText };
      const messages = [...this.history, userMsg];
      promptChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      const fetchFn = this.deps.fetch ?? globalThis.fetch;

      modelName = this.spec.model.model?.trim() || API_CHAT_DEV_MODELS[this.vendor][0]!.model;
      const proxySessionId = this.spec.sessionId || this._ref;
      const response = this.deps.apiCaller
        ? await this.deps.apiCaller.chat({
            vendor: this.vendor,
            model: modelName,
            messages,
            stream: true,
            signal: ctl.signal,
            ...(proxySessionId ? { sessionId: proxySessionId } : {}),
          })
        : await fetchFn(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            signal: ctl.signal,
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify({
              model: modelName,
              messages,
              stream: true,
              stream_options: { include_usage: true },
            }),
          });
      if (!response.ok) {
        if (this.deps.apiCaller) {
          const errJson = await response.json().catch(() => undefined) as { message?: unknown } | undefined;
          if (typeof errJson?.message === 'string' && errJson.message.trim()) {
            return { ok: false, error: clipText(errJson.message.trim(), 1200) };
          }
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
        const hint = response.status === 401
          ? ' unauthorized (API 키를 확인해 주세요)'
          : response.status === 402
            ? ' payment required: quota exceeded'
            : response.status === 429
              ? ' rate limit exceeded'
              : '';
        return { ok: false, error: `${this.vendor} HTTP ${response.status}${hint}` };
      }
      responseReceived = true;

      const consumeSseLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        try {
          const obj = JSON.parse(payload) as {
            choices?: { delta?: { content?: string } }[];
            usage?: OpenAiUsageRaw;
          };
          const delta = obj.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            fullText += delta;
            input.onEvent({ kind: 'delta', text: delta });
          }
          if (obj.usage) rawUsage = obj.usage;
        } catch { /* ignore malformed SSE chunk */ }
      };

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream') && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf('\n');
          while (nl >= 0) {
            consumeSseLine(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            nl = buf.indexOf('\n');
          }
        }
        buf += decoder.decode();
        if (buf.trim()) consumeSseLine(buf);
      } else {
        const body = await response.json() as {
          choices?: { message?: { content?: string } }[];
          usage?: OpenAiUsageRaw;
        };
        fullText = body.choices?.[0]?.message?.content ?? '';
        if (fullText) input.onEvent({ kind: 'delta', text: fullText });
        rawUsage = body.usage;
      }

      if (this.cancelled) {
        const partial = buildTurnUsage(true);
        // Send empty text so runner's `errorText ||= ev.text` does not treat streamed partial answer as an error string.
        if (partial) input.onEvent({ kind: 'result', text: '', usage: partial, isError: true });
        return { ok: false, cancelled: true };
      }
      if (!fullText.trim()) {
        // Still report billed usage (e.g. reasoner tokens spent before an empty final content) so shared budgets stay accurate.
        const emptyUsage = buildTurnUsage(false);
        if (emptyUsage) input.onEvent({ kind: 'result', text: '', usage: emptyUsage, isError: true });
        return { ok: false, error: `${meta.label} 응답이 비어 있어요.` };
      }

      this.history.push(userMsg, { role: 'assistant', content: fullText });
      // Bound kept history to recent 40 turns (+ system prompt) so long chat sessions stay within context limits.
      if (this.history.length > 81) this.history.splice(1, this.history.length - 81);

      const acct = defaultAccountForVendor(this.vendor);
      const turnUsage: DevTurnUsage = buildTurnUsage(false) ?? {
        durationMs: Date.now() - started,
        ...(acct ? { account: acct } : {}),
      };
      input.onEvent({ kind: 'result', text: fullText, usage: turnUsage });
      return { ok: true, text: fullText };
    } catch (e) {
      if (responseReceived) {
        const partial = buildTurnUsage(true);
        if (partial) input.onEvent({ kind: 'result', text: '', usage: partial, isError: true });
      }
      if (this.cancelled || ctl.signal.aborted) return { ok: false, cancelled: true };
      return { ok: false, error: clipText((e as Error)?.message || `${meta.label} 요청 실패`, 1200) };
    } finally {
      this._busy = false;
      this.abort = undefined;
      this.lastUsed = Date.now();
    }
  }

  cancel(): void {
    if (!this._busy) return;
    this.cancelled = true;
    this.abort?.abort();
  }

  close(): void {
    this._alive = false;
    this.abort?.abort();
  }
}
