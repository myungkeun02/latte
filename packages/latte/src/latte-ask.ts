/**
 * Contextual Inline `LatteAsk` Engine (`POST /m/v1/app/latte/ask` + `GET /m/v1/app/latte/ask/<id>`).
 * Matches `LatteAsk.swift` wire contract with long-polling and optional session steering.
 */

import crypto from 'node:crypto';
import { extractJsonFromText, type DevStudioBridge, type LlmExecutor } from './bridge.js';
import type { DevWorkTracker } from './dev-work.js';
import { detectModelDirective, formatDirectivePrompt } from './directive.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import { ASK_CONTEXT_MAX, ASK_TEXT_MAX, type LatteAskAnswer } from './types.js';

export interface StartLatteAskInput { text?: string; question?: string; context?: string; sessionId?: string; kind?: string; steer?: boolean }

export class AskValidationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'AskValidationError';
  }
}

export interface LatteAskEngineOptions {
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  store: LatteStore;
  works: DevWorkTracker;
  now?: () => Date;
  maxConcurrent?: number;
  ttlMs?: number;
}

interface InternalAskEntry { answer: LatteAskAnswer; createdAt: number; donePromise: Promise<LatteAskAnswer> }

const INLINE_ASK_SYSTEM = `
You are Dev Latte answering a developer's inline contextual question from a Diff, Session, PR, or Attention screen.
Rules:
- Be concise, concrete, and technically accurate. Keep exact file paths, line numbers, symbols, commands, and error messages.
- Answer directly based on the provided screen context and session info.
- If the developer asked to steer or instruct the active session (or if a concrete next instruction is clearly requested), respond with JSON:
  { "text": "<concise answer>", "more": ["<optional extra details>"], "steerInstruction": "<optional instruction to inject into session>" }
  Otherwise plain concise markdown text or JSON with { "text": "..." } is fine.
`.trim();

export class LatteAskEngine {
  private readonly bridge: DevStudioBridge;
  private readonly llm: LlmExecutor;
  private readonly store: LatteStore;
  private readonly works: DevWorkTracker;
  private readonly nowFn: () => Date;
  private readonly maxConcurrent: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, InternalAskEntry>();
  private inFlight = 0;

  constructor(opts: LatteAskEngineOptions) {
    this.bridge = opts.bridge;
    this.llm = opts.llm;
    this.store = opts.store;
    this.works = opts.works;
    this.nowFn = opts.now ?? (() => new Date());
    this.maxConcurrent = opts.maxConcurrent ?? 4;
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
  }

  startAsk(input: StartLatteAskInput): { id: string } | 'busy' {
    this.prune();
    const question = (input.text ?? input.question ?? '').trim();
    const context = (input.context ?? '').trim();
    if (!question) throw new AskValidationError(400, 'shape', 'Question text is required.');
    if (question.length > ASK_TEXT_MAX || context.length > ASK_CONTEXT_MAX) {
      throw new AskValidationError(413, 'too_long', `Input exceeds limit (question <= ${ASK_TEXT_MAX} chars, context <= ${ASK_CONTEXT_MAX} chars).`);
    }
    if (this.inFlight >= this.maxConcurrent) return 'busy';

    const id = `ask_${crypto.randomBytes(8).toString('hex')}`;
    const initial: LatteAskAnswer = { id, state: 'working', ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.kind ? { kind: input.kind } : {}) };
    this.inFlight++;
    const donePromise = this.executeAsk(id, { question, context, sessionId: input.sessionId, kind: input.kind, steer: input.steer })
      .finally(() => { this.inFlight = Math.max(0, this.inFlight - 1); });
    this.entries.set(id, { answer: initial, createdAt: this.nowFn().getTime(), donePromise });
    return { id };
  }

  async waitForAsk(id: string, waitMs = 25_000): Promise<LatteAskAnswer | undefined> {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.answer.state === 'done' || waitMs <= 0) return { ...entry.answer };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([entry.donePromise, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { ...entry.answer };
  }

  private async executeAsk(
    id: string,
    params: { question: string; context: string; sessionId?: string; kind?: string; steer?: boolean },
  ): Promise<LatteAskAnswer> {
    const meta = { ...(params.sessionId ? { sessionId: params.sessionId } : {}), ...(params.kind ? { kind: params.kind } : {}) };
    const save = (ans: LatteAskAnswer) => { const e = this.entries.get(id); if (e) e.answer = ans; return ans; };

    try {
      const directive = detectModelDirective(params.question);
      const parts: string[] = [];
      if (params.kind) parts.push(`<screen_kind>${params.kind}</screen_kind>`);
      if (params.context) parts.push(`<screen_context>\n${redactSecrets(params.context)}\n</screen_context>`);

      if (params.sessionId) {
        const d = await this.bridge.getSessionDetail(params.sessionId, { limit: 8, peek: true }).catch(() => null);
        if (d) {
          const turns = d.turns.slice(-6).map((t) => `[${t.role}] ${redactSecrets(t.text).slice(0, 400)}`).join('\n');
          parts.push(
            `<session id="${d.id}" status="${d.status}" project="${d.project ?? ''}" branch="${d.branch ?? ''}">\n` +
              `${d.diffStat ? `diffStat: ${d.diffStat}\n` : ''}${d.lastError ? `lastError: ${redactSecrets(d.lastError)}\n` : ''}${turns}\n</session>`,
          );
        }
      }

      const memory = this.store.formatMemoryContext();
      if (memory) parts.push(`<developer_memory>\n${memory}\n</developer_memory>`);
      parts.push(`<question>\n${params.question}\n</question>`);

      const res = await this.llm.complete({
        system: directive ? `${INLINE_ASK_SYSTEM}\n${formatDirectivePrompt(directive)}` : INLINE_ASK_SYSTEM,
        prompt: parts.join('\n\n'),
        vendor: directive && !directive.unsupported ? directive.vendor : undefined,
        model: directive && !directive.unsupported ? directive.model : undefined,
      });

      const parsed = (res.json ?? extractJsonFromText(res.text)) as Record<string, unknown> | undefined;
      const isStructured = Boolean(parsed && typeof parsed === 'object' && typeof parsed.text === 'string');
      const text = isStructured ? redactSecrets((parsed!.text as string).trim()) : redactSecrets(res.text.trim()) || 'No answer generated.';
      const more =
        isStructured && Array.isArray(parsed!.more)
          ? parsed!.more.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => redactSecrets(x.trim()))
          : undefined;
      const steerInstruction =
        isStructured && typeof parsed!.steerInstruction === 'string' && parsed!.steerInstruction.trim()
          ? redactSecrets(parsed!.steerInstruction.trim())
          : undefined;

      let steered = false;
      if (params.steer && params.sessionId && (steerInstruction || text)) {
        await this.works.steerWork(params.sessionId, steerInstruction || text);
        steered = true;
      }

      return save({
        id, state: 'done', text, ...meta,
        ...(more?.length ? { more } : {}),
        ...(parsed?.card === true ? { card: true } : {}),
        ...(parsed?.room === true ? { room: true } : {}),
        ...(steered ? { steered: true } : {}),
      });
    } catch (err) {
      return save({ id, state: 'done', failed: true, text: redactSecrets(err instanceof Error ? err.message : 'Failed to answer inline ask.'), ...meta });
    }
  }

  private prune(): void {
    const cutoff = this.nowFn().getTime() - this.ttlMs;
    for (const [id, e] of this.entries) if (e.answer.state === 'done' && e.createdAt < cutoff) this.entries.delete(id);
  }
}
