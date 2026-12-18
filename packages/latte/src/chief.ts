/**
 * Dev-Only Chief Planner & Tool Harness (`ChiefEngine`) for @ax-devstudio/latte.
 *
 * Responsibilities:
 *   - Processes developer messages, choice taps, and next-action chip taps
 *   - Applies Turn Model Pinning (`detectModelDirective`)
 *   - Runs a bounded multi-step tool loop against the 12 Dev Control-Tower tool groups
 *   - Enforces Act-First / Anti-Menu policy (`decideAsk` + automatic read-only inspection & rewrite)
 *   - Preserves developer technical details (file paths, branches, SHAs, commands, error logs)
 *     while redacting secrets (`redactSecrets`)
 *   - Emits native `AppEvent` shapes via `choreography.ts` (zero Discord embeds)
 *   - Answers interactive decision cards (`PR merge/hold`, `permission`, `choice`, `freeText`, `remember`)
 */

import { z } from 'zod';
import {
  decideAsk,
  followupNote,
  isShortFollowup,
  oneQuestion,
  READ_ONLY_DEV_TOOLS,
  REWRITE_SYSTEM_PROMPT,
} from './ask-policy.js';
import { extractJsonFromText, type DevStudioBridge, type LlmExecutor } from './bridge.js';
import { buildReplyEvents, RichReplySchema, type RichReply } from './choreography.js';
import type { DevWorkTracker } from './dev-work.js';
import { detectModelDirective, formatDirectivePrompt, type ModelDirective } from './directive.js';
import { compactHistory } from './proactive.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import { executeDevTool, formatToolCatalogPrompt, type ToolExecutionContext, type ToolResult } from './tools.js';
import type {
  AppEvent,
  CardAnswerBody,
  CardState,
  MessageAttachment,
  MessageEvent,
  ReplyRef,
} from './types.js';

const ToolCallSchema = z.object({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional().default({}),
});

const PlannerOutputSchema = z.object({
  thought: z.string().optional(),
  tool_calls: z.array(ToolCallSchema).max(6).optional().default([]),
  reply: z.string().optional().default(''),
  rich: RichReplySchema.nullable().optional(),
  question: z
    .object({
      text: z.string().min(1),
      options: z.array(z.string().min(1)).max(5).optional(),
    })
    .nullable()
    .optional(),
  next_actions: z.array(z.string().min(1).max(50)).max(4).optional().default([]),
});

type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

const PLANNER_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    tool_calls: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          tool: { type: 'string' },
          args: { type: 'object' },
        },
        required: ['tool'],
      },
    },
    reply: { type: 'string' },
    rich: { type: ['object', 'null'] },
    question: {
      type: ['object', 'null'],
      properties: {
        text: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
    },
    next_actions: { type: 'array', items: { type: 'string' } },
  },
  required: ['tool_calls', 'reply'],
};

export interface IncomingMessageInput {
  text?: string;
  choice?: string;
  nextAction?: string;
  clientId?: string;
  channel?: string;
  replyTo?: number;
  attachments?: MessageAttachment[];
}

export interface HandleMessageResult {
  ownerEvent: MessageEvent;
  assistantEvents: AppEvent[];
  duplicate?: boolean;
  toolResults: ToolResult[];
  directive?: ModelDirective | null;
}

export interface AnswerCardResult {
  cardId: string;
  state: Exclude<CardState, 'open'>;
  reply?: string;
  remembered?: boolean;
}

export interface ChiefEngineOptions {
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  store: LatteStore;
  works: DevWorkTracker;
  now?: () => Date;
  maxToolRounds?: number;
  disabledVendors?: Partial<Record<'claude' | 'codex' | 'gemini' | 'agy' | 'deepseek' | 'openai-compat', string>>;
}

const BASE_SYSTEM_PROMPT = `
You are Dev Latte, an Engineering Control Tower assistant for software developers orchestrating multi-AI coding sessions.

Core Rules:
1. ACT FIRST, NEVER MENUS: When the developer asks about status, PRs, CI, sessions, usage, blockers, or code, call read-only tools immediately instead of asking "what would you like me to do?".
2. TECHNICAL PRECISION: Always keep exact file paths (e.g. src/auth/jwt.ts:42), branch names, commit SHAs, test commands, session IDs, PR numbers, and concrete error messages. Never dumb down or hide technical details.
3. SAFETY BOUNDARIES: Only ask before destructive operations (force push, deleting branches, stopping all work) or external actions (merging PRs, deploying, publishing). Keep questions to at most ONE crisp question.
4. CONCISE CHOREOGRAPHY: Return short answers in a single crisp bubble. For analytical breakdowns, fill \`rich\` with \`summary\`, \`sections[]\`, optional \`card\` (checklist/comparison/timeline), and 2–4 actionable \`nextActions[]\`.
5. OUTPUT FORMAT: Return strictly valid JSON matching the planner schema. When calling tools, populate \`tool_calls\` and keep \`reply\` empty or brief; after observing tool results, set \`tool_calls: []\` and write the final \`reply\` (or \`rich\`).
`.trim();

function parsePlannerResponse(rawText: string, parsedJson?: unknown): PlannerOutput {
  const candidate = parsedJson ?? extractJsonFromText(rawText);
  if (candidate && typeof candidate === 'object') {
    const result = PlannerOutputSchema.safeParse(candidate);
    if (result.success) return result.data;
  }
  // Plain text fallback when an LLM responds directly without JSON wrapping
  return {
    tool_calls: [],
    reply: rawText.trim(),
    next_actions: [],
  };
}

export class ChiefEngine {
  private readonly bridge: DevStudioBridge;
  private readonly llm: LlmExecutor;
  private readonly store: LatteStore;
  private readonly works: DevWorkTracker;
  private readonly nowFn: () => Date;
  private readonly maxToolRounds: number;
  private readonly disabledVendors?: ChiefEngineOptions['disabledVendors'];

  constructor(opts: ChiefEngineOptions) {
    this.bridge = opts.bridge;
    this.llm = opts.llm;
    this.store = opts.store;
    this.works = opts.works;
    this.nowFn = opts.now ?? (() => new Date());
    this.maxToolRounds = opts.maxToolRounds ?? 4;
    this.disabledVendors = opts.disabledVendors;
  }

  async handleMessage(input: IncomingMessageInput): Promise<HandleMessageResult> {
    if (input.clientId) {
      const existing = this.store.findByClientId(input.clientId);
      if (existing && existing.type === 'message') {
        return {
          ownerEvent: existing,
          assistantEvents: [],
          duplicate: true,
          toolResults: [],
        };
      }
    }

    const rawText = (input.text ?? input.nextAction ?? input.choice ?? '').trim();
    const attachments = input.attachments?.length ? input.attachments.slice(0, 12) : undefined;
    if (!rawText && !attachments?.length) {
      throw new Error('Message must provide non-empty text, choice, nextAction, or attachments.');
    }

    let replyRef: ReplyRef | undefined;
    if (input.replyTo !== undefined) {
      const refEv = this.store.getEventBySeq(input.replyTo);
      if (refEv && (refEv.type === 'message' || refEv.type === 'notice')) {
        replyRef = {
          seq: refEv.seq,
          name: refEv.author?.name ?? (refEv.type === 'message' && refEv.role === 'owner' ? 'Developer' : 'Latte'),
          text: refEv.text.slice(0, 160),
        };
      }
    }

    const previousUserMsg = this.findLastOwnerText();
    const ownerEvent = this.store.appendEvent({
      type: 'message',
      role: 'owner',
      text: redactSecrets(rawText),
      ...(attachments?.length ? { attachments } : {}),
      author: { id: 'owner', name: 'Developer' },
      channel: input.channel,
      clientId: input.clientId,
      replyTo: replyRef,
    }) as MessageEvent;

    const attachmentContext = attachments?.length
      ? attachments
          .map((a) => `- [${a.kind === 'image' ? 'image' : 'file'}] ${a.name} (${a.contentType}${a.size ? `, ${a.size} bytes` : ''})`)
          .join('\n')
      : '';
    const effectiveInput = [
      rawText || 'Attached file(s) for review.',
      attachmentContext ? `\n[Attached files]\n${attachmentContext}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const directive = detectModelDirective(rawText, { disabledVendors: this.disabledVendors });
    const toolCtx: ToolExecutionContext = {
      bridge: this.bridge,
      store: this.store,
      works: this.works,
      now: this.nowFn,
      emittedCards: [],
      emittedChoices: [],
    };

    const allToolResults: ToolResult[] = [];
    let readToolsRan = 0;
    let finalPlan: PlannerOutput | null = null;
    let usedModelLabel = directive && !directive.unsupported ? directive.label : undefined;

    const systemPrompt = await this.buildSystemPrompt(effectiveInput, directive, previousUserMsg);
    const historyBlock = this.buildHistoryBlock();
    const scratchpad: string[] = [];

    for (let round = 0; round <= this.maxToolRounds; round++) {
      const prompt = this.buildRoundPrompt(effectiveInput, historyBlock, scratchpad, round === this.maxToolRounds);
      const llmRes = await this.llm.complete({
        system: systemPrompt,
        prompt,
        vendor: directive && !directive.unsupported ? directive.vendor : undefined,
        model: directive && !directive.unsupported ? directive.model : undefined,
        jsonSchema: PLANNER_JSON_SCHEMA,
      });
      if (!usedModelLabel && llmRes.model) {
        usedModelLabel = llmRes.model;
      }

      const plan = parsePlannerResponse(llmRes.text, llmRes.json);

      // Execute any requested tool calls (unless we hit the final synthesis round)
      if (plan.tool_calls.length > 0 && round < this.maxToolRounds) {
        for (const call of plan.tool_calls) {
          const res = await executeDevTool(call.tool, call.args ?? {}, toolCtx);
          allToolResults.push(res);
          if (READ_ONLY_DEV_TOOLS.has(call.tool) && res.ok) readToolsRan++;
          scratchpad.push(
            `[Tool ${call.tool}] args=${JSON.stringify(call.args ?? {})}\nresult=${JSON.stringify(res)}`,
          );
        }
        continue;
      }

      // Enforce Act-First / Anti-Menu Policy before finalizing
      const policy = decideAsk(
        rawText,
        { reply: plan.rich?.summary ?? plan.reply, question: plan.question, tool_calls: plan.tool_calls },
        readToolsRan,
      );

      if (policy.rewrite && round < this.maxToolRounds) {
        // Automatically execute suggested read-only tools so the rewrite has concrete workspace data
        for (const suggested of policy.suggestedReadTools) {
          const res = await executeDevTool(suggested, {}, toolCtx);
          allToolResults.push(res);
          if (res.ok) readToolsRan++;
          scratchpad.push(`[Auto-Inspect ${suggested}]\nresult=${JSON.stringify(res)}`);
        }
        scratchpad.push(
          `${REWRITE_SYSTEM_PROMPT}\n<draft_reply>\n${plan.rich?.summary ?? plan.reply}\n</draft_reply>`,
        );
        continue;
      }

      finalPlan = plan;
      break;
    }

    const plan = finalPlan ?? { tool_calls: [], reply: 'Checked current state.', next_actions: [] };
    const assistantEvents = this.emitFinalPlan(plan, toolCtx, {
      model: usedModelLabel,
      channel: input.channel,
    });

    return {
      ownerEvent,
      assistantEvents,
      toolResults: allToolResults,
      directive,
    };
  }

  /**
   * Answers an open interactive decision card (`PR merge/hold`, `permission`, `choice`,
   * `freeText`, standing-rule `remember`).
   */
  async answerCard(cardId: string, body: CardAnswerBody): Promise<AnswerCardResult | 'gone'> {
    const stored = this.store.getCard(cardId);
    if (!stored || stored.state !== 'open') return 'gone';

    const card = stored.event;
    let state: Exclude<CardState, 'open'> = 'closed';
    let answerLabel = '';
    let reply = '';
    const rememberFlag = 'remember' in body && Boolean(body.remember);

    if ('decision' in body) {
      if (body.decision === 'approve' || body.decision === 'merge') {
        state = 'approved';
        answerLabel = body.decision;
        if (card.cardKind === 'pr_merge' && card.prUrl) {
          await this.bridge.runAction('pr.merge', {
            prUrl: card.prUrl,
            sessionId: card.devSession,
            workId: card.workId,
          });
          reply = `Merged PR (${card.prUrl}).`;
        } else if (card.cardKind === 'permission' || card.attentionId) {
          await this.bridge.runAction('attention.resolve', {
            attentionId: card.attentionId ?? card.cardId,
            sessionId: card.devSession,
            decision: 'approve',
          });
          reply = 'Approved permission request.';
        } else {
          reply = 'Approved.';
        }
      } else if (body.decision === 'deny' || body.decision === 'hold') {
        state = 'denied';
        answerLabel = body.decision;
        if (card.cardKind === 'pr_merge' && card.prUrl) {
          await this.bridge.runAction('pr.hold', {
            prUrl: card.prUrl,
            sessionId: card.devSession,
            workId: card.workId,
          });
          reply = `Held PR (${card.prUrl}) — left open for changes.`;
        } else if (card.cardKind === 'permission' || card.attentionId) {
          await this.bridge.runAction('attention.resolve', {
            attentionId: card.attentionId ?? card.cardId,
            sessionId: card.devSession,
            decision: 'deny',
          });
          reply = 'Denied request.';
        } else {
          reply = 'Denied.';
        }
      } else {
        state = 'edit';
        answerLabel = 'edit';
        reply = 'Marked for edits.';
      }
    } else if ('option' in body) {
      const opt = card.options?.find((o) => o.id === body.option);
      answerLabel = opt?.label ?? body.option;
      if (body.option === 'merge' && card.prUrl) {
        state = 'approved';
        await this.bridge.runAction('pr.merge', {
          prUrl: card.prUrl,
          sessionId: card.devSession,
          workId: card.workId,
        });
        reply = `Merged PR (${card.prUrl}).`;
      } else if (body.option === 'hold' && card.prUrl) {
        state = 'denied';
        await this.bridge.runAction('pr.hold', {
          prUrl: card.prUrl,
          sessionId: card.devSession,
          workId: card.workId,
        });
        reply = `Held PR (${card.prUrl}).`;
      } else {
        state = 'approved';
        if (card.devSession) {
          await this.works.steerWork(card.devSession, `Developer chose: ${answerLabel}`);
        }
        reply = `Selected "${answerLabel}".`;
      }
    } else if ('select' in body) {
      state = 'approved';
      answerLabel = body.select.values.join(', ');
      if (card.devSession) {
        await this.works.steerWork(card.devSession, `Developer selected: ${answerLabel}`);
      }
      reply = `Saved selection: ${answerLabel}.`;
    } else if ('form' in body) {
      state = 'approved';
      answerLabel = Object.entries(body.form.fields)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      if (card.devSession) {
        await this.works.steerWork(card.devSession, `Developer submitted form: ${answerLabel}`);
      }
      reply = 'Submitted form details.';
    } else if ('text' in body) {
      state = 'approved';
      answerLabel = redactSecrets(body.text.trim());
      if (card.devSession && answerLabel) {
        await this.works.steerWork(card.devSession, answerLabel);
      }
      reply = card.devSession
        ? `Forwarded your note to session \`${card.devSession}\`.`
        : `Recorded your reply: ${answerLabel}`;
    }

    let remembered = false;
    if (rememberFlag && card.remember) {
      const key = card.remember.key ?? `rule:${card.cardKind}`;
      const value = card.remember.value ?? `${card.remember.label} (${answerLabel})`;
      this.store.upsertMemoryFact({
        scope: card.remember.scope ?? (card.remember.project ? 'project' : 'global'),
        project: card.remember.project,
        key,
        value,
        source: 'rule',
      });
      remembered = true;
    }

    this.store.closeCard(cardId, state, { answer: answerLabel, remembered });

    if (reply) {
      this.store.appendEvent({
        type: 'message',
        role: 'assistant',
        text: redactSecrets(reply),
        author: { id: 'latte', name: 'Latte' },
        devSession: card.devSession,
        workId: card.workId,
      });
    }

    return { cardId, state, reply, remembered };
  }

  private emitFinalPlan(
    plan: PlannerOutput,
    toolCtx: ToolExecutionContext,
    opts: { model?: string; channel?: string },
  ): AppEvent[] {
    const emitted: AppEvent[] = [...toolCtx.emittedCards];

    let rich: RichReply;
    if (plan.rich) {
      rich = {
        ...plan.rich,
        choices: plan.rich.choices?.length ? plan.rich.choices : toolCtx.emittedChoices,
        nextActions: plan.rich.nextActions?.length ? plan.rich.nextActions : plan.next_actions,
      };
    } else {
      let summary = (plan.reply || '').trim();
      if (!summary && plan.question?.text) {
        summary = plan.question.text.trim();
      }
      if (!summary) {
        summary = 'Done.';
      }
      summary = oneQuestion(summary);

      const choices = toolCtx.emittedChoices.length
        ? toolCtx.emittedChoices
        : (plan.question?.options ?? []).map((label, idx) => ({
            id: `opt_${idx + 1}`,
            label,
          }));

      rich = {
        summary,
        sections: [],
        choices,
        nextActions: plan.next_actions ?? [],
      };
    }

    const msgEvents = buildReplyEvents(rich, {
      model: opts.model,
      channel: opts.channel,
    });

    for (const ev of msgEvents) {
      emitted.push(this.store.appendEvent(ev));
    }

    return emitted;
  }

  private async buildSystemPrompt(
    message: string,
    directive: ModelDirective | null,
    previousUserMsg: string | null,
  ): Promise<string> {
    const parts = [BASE_SYSTEM_PROMPT, `\nAvailable Tools:\n${formatToolCatalogPrompt()}`];

    const memory = this.store.formatMemoryContext();
    if (memory) {
      parts.push(`\nDeveloper Preferences & Memory:\n${memory}`);
    }

    const projects = await this.bridge.listProjects().catch(() => []);
    if (projects.length) {
      const list = projects
        .map(
          (p) =>
            `- ${p.id} (${p.name}): ${p.repoPath}` +
            (p.roleModels ? ` | models=${JSON.stringify(p.roleModels)}` : '') +
            (p.testCommand ? ` | test=\`${p.testCommand}\`` : ''),
        )
        .join('\n');
      parts.push(`\nRegistered Projects:\n${list}`);
    }

    const activeWorks = this.works.listWorks({
      phases: ['planning', 'discussing', 'shipping', 'waiting_owner', 'needs_owner'],
      limit: 10,
    });
    if (activeWorks.length) {
      const wList = activeWorks
        .map((w) => `- ${w.id} [${w.project}] (${w.phase}) session=${w.sessionId}: ${w.title}`)
        .join('\n');
      parts.push(`\nActive Dev Works:\n${wList}`);
    }

    if (directive) {
      parts.push(formatDirectivePrompt(directive));
    }

    if (previousUserMsg && isShortFollowup(message)) {
      parts.push(`\n${followupNote(previousUserMsg)}`);
    }

    return parts.join('\n');
  }

  private buildHistoryBlock(): string {
    const events = this.store.listEvents({ limit: 24 });
    const raw = events
      .filter((e): e is MessageEvent => e.type === 'message')
      .map((e) => ({ role: e.role, text: e.text, proactive: e.proactive }));
    const compacted = compactHistory(raw, 2).slice(-12);
    if (!compacted.length) return '';
    return compacted
      .map((m) => `${m.role === 'owner' ? 'Developer' : 'Latte'}: ${m.text}`)
      .join('\n');
  }

  private buildRoundPrompt(
    userMessage: string,
    historyBlock: string,
    scratchpad: string[],
    isFinalRound: boolean,
  ): string {
    const parts: string[] = [];
    if (historyBlock) {
      parts.push(`<recent_conversation>\n${historyBlock}\n</recent_conversation>`);
    }
    parts.push(`<developer_message>\n${userMessage}\n</developer_message>`);
    if (scratchpad.length) {
      parts.push(`<tool_observations>\n${scratchpad.join('\n\n')}\n</tool_observations>`);
    }
    if (isFinalRound) {
      parts.push(
        '<instruction>Do not call any more tools. Set tool_calls to [] and return your final concise engineering answer in JSON.</instruction>',
      );
    }
    return parts.join('\n\n');
  }

  private findLastOwnerText(): string | null {
    const events = this.store.listEvents({ limit: 20 });
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type === 'message' && ev.role === 'owner') return ev.text;
    }
    return null;
  }
}
