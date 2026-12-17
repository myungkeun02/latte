/**
 * Contextual Inline `LatteAsk` Engine (`POST /m/v1/app/latte/ask` + `GET /m/v1/app/latte/ask/<id>`).
 *
 * Matches `ax-v2`'s `LatteAsk.swift` exact wire contract:
 *   - Accepts `{ text | question, context?, sessionId?, kind?, steer? }`
 *   - Enforces `ASK_TEXT_MAX = 4000` and `ASK_CONTEXT_MAX = 6000` (UTF-16 length)
 *   - Supports long-polling via `waitForAsk(id, waitMs)` up to ~25s per poll
 *   - Lets developers ask Latte directly from any Diff, Session, PR, or Attention card
 *     and optionally steer the active session from the answer.
 */

import crypto from 'node:crypto';
import { extractJsonFromText, type DevStudioBridge, type LlmExecutor } from './bridge.js';
import type { DevWorkTracker } from './dev-work.js';
import { detectModelDirective, formatDirectivePrompt } from './directive.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import { ASK_CONTEXT_MAX, ASK_TEXT_MAX, type LatteAskAnswer } from './types.js';

export interface StartLatteAskInput {
  /** Primary question text (`LatteAsk.swift` sends `text`; callers may also send `question`). */
  text?: string;
  question?: string;
  /** Up to 6,000 chars of inline screen context (diff, PR summary, session turns, attention item). */
  context?: string;
  /** Optional DevStudio session ID to inspect and/or steer. */
  sessionId?: string;
  /** Context kind: e.g. 'diff' | 'session' | 'pr' | 'attention'. */
  kind?: string;
  /** When true, forward the derived follow-up instruction to `sessionId` via `dev.steer`. */
  steer?: boolean;
}

export class AskValidationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AskValidationError';
    this.status = status;
    this.code = code;
  }
}

interface InternalAskEntry {
  answer: LatteAskAnswer;
  createdAt: number;
  donePromise: Promise<LatteAskAnswer>;
}

export interface LatteAskEngineOptions {
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  store: LatteStore;
  works: DevWorkTracker;
  now?: () => Date;
  /** Maximum concurrent in-flight asks (default: 4). */
  maxConcurrent?: number;
  /** Retention TTL for completed asks in memory (default: 30 minutes). */
  ttlMs?: number;
}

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

  /** Starts an inline ask in the background and returns its initial id/state immediately. */
  startAsk(input: StartLatteAskInput): { id: string } | 'busy' {
    this.prune();
    const question = (input.text ?? input.question ?? '').trim();
    const context = (input.context ?? '').trim();

    if (!question) {
      throw new AskValidationError(400, 'shape', 'Question text is required.');
    }
    if (question.length > ASK_TEXT_MAX || context.length > ASK_CONTEXT_MAX) {
      throw new AskValidationError(
        413,
        'too_long',
        `Input exceeds limit (question <= ${ASK_TEXT_MAX} chars, context <= ${ASK_CONTEXT_MAX} chars).`,
      );
    }
    if (this.inFlight >= this.maxConcurrent) {
      return 'busy';
    }

    const id = `ask_${crypto.randomBytes(8).toString('hex')}`;
    const initial: LatteAskAnswer = {
      id,
      state: 'working',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
    };

    this.inFlight++;
    const donePromise = this.executeAsk(id, {
      question,
      context,
      sessionId: input.sessionId,
      kind: input.kind,
      steer: input.steer,
    }).finally(() => {
      this.inFlight = Math.max(0, this.inFlight - 1);
    });

    this.entries.set(id, {
      answer: initial,
      createdAt: this.nowFn().getTime(),
      donePromise,
    });

    return { id };
  }

  /**
   * Waits up to `waitMs` for the ask to complete and returns its current `LatteAskAnswer`,
   * or `undefined` if unknown/expired.
   */
  async waitForAsk(id: string, waitMs = 25_000): Promise<LatteAskAnswer | undefined> {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.answer.state === 'done' || waitMs <= 0) {
      return { ...entry.answer };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        entry.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { ...entry.answer };
  }

  private async executeAsk(
    id: string,
    params: { question: string; context: string; sessionId?: string; kind?: string; steer?: boolean },
  ): Promise<LatteAskAnswer> {
    try {
      const directive = detectModelDirective(params.question);
      const promptParts: string[] = [];

      if (params.kind) {
        promptParts.push(`<screen_kind>${params.kind}</screen_kind>`);
      }
      if (params.context) {
        promptParts.push(`<screen_context>\n${redactSecrets(params.context)}\n</screen_context>`);
      }
      if (params.sessionId) {
        const detail = await this.bridge
          .getSessionDetail(params.sessionId, { limit: 8, peek: true })
          .catch(() => null);
        if (detail) {
          const recentTurns = detail.turns
            .slice(-6)
            .map((t) => `[${t.role}] ${redactSecrets(t.text).slice(0, 400)}`)
            .join('\n');
          promptParts.push(
            `<session id="${detail.id}" status="${detail.status}" project="${detail.project ?? ''}" branch="${detail.branch ?? ''}">\n` +
              (detail.diffStat ? `diffStat: ${detail.diffStat}\n` : '') +
              (detail.lastError ? `lastError: ${redactSecrets(detail.lastError)}\n` : '') +
              recentTurns +
              '\n</session>',
          );
        }
      }

      const memory = this.store.formatMemoryContext();
      if (memory) {
        promptParts.push(`<developer_memory>\n${memory}\n</developer_memory>`);
      }

      promptParts.push(`<question>\n${params.question}\n</question>`);

      const system = directive
        ? `${INLINE_ASK_SYSTEM}\n${formatDirectivePrompt(directive)}`
        : INLINE_ASK_SYSTEM;

      const res = await this.llm.complete({
        system,
        prompt: promptParts.join('\n\n'),
        vendor: directive && !directive.unsupported ? directive.vendor : undefined,
        model: directive && !directive.unsupported ? directive.model : undefined,
      });

      const parsed = (res.json ?? extractJsonFromText(res.text)) as
        | { text?: unknown; more?: unknown; steerInstruction?: unknown; card?: unknown; room?: unknown }
        | undefined;

      let text: string;
      let more: string[] | undefined;
      let steerInstruction: string | undefined;

      if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') {
        text = redactSecrets(parsed.text.trim());
        if (Array.isArray(parsed.more)) {
          const extras = parsed.more
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => redactSecrets(x.trim()));
          if (extras.length) more = extras;
        }
        if (typeof parsed.steerInstruction === 'string' && parsed.steerInstruction.trim()) {
          steerInstruction = redactSecrets(parsed.steerInstruction.trim());
        }
      } else {
        text = redactSecrets(res.text.trim()) || 'No answer generated.';
      }

      let steered = false;
      if (params.steer && params.sessionId) {
        const instruction = steerInstruction || text;
        if (instruction) {
          await this.works.steerWork(params.sessionId, instruction);
          steered = true;
        }
      }

      const done: LatteAskAnswer = {
        id,
        state: 'done',
        text,
        ...(more ? { more } : {}),
        ...(parsed?.card === true ? { card: true } : {}),
        ...(parsed?.room === true ? { room: true } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.kind ? { kind: params.kind } : {}),
        ...(steered ? { steered: true } : {}),
      };

      const entry = this.entries.get(id);
      if (entry) entry.answer = done;
      return done;
    } catch (err) {
      const failed: LatteAskAnswer = {
        id,
        state: 'done',
        failed: true,
        text: redactSecrets(err instanceof Error ? err.message : 'Failed to answer inline ask.'),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.kind ? { kind: params.kind } : {}),
      };
      const entry = this.entries.get(id);
      if (entry) entry.answer = failed;
      return failed;
    }
  }

  private prune(): void {
    const cutoff = this.nowFn().getTime() - this.ttlMs;
    for (const [id, entry] of this.entries) {
      if (entry.answer.state === 'done' && entry.createdAt < cutoff) {
        this.entries.delete(id);
      }
    }
  }
}
