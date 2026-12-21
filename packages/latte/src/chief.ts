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
import {
  extractJsonFromText,
  type DevStudioBridge,
  type LlmExecutor,
  type LlmImageRef,
  type LlmVendor,
} from './bridge.js';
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
    rich: {
      type: ['object', 'null'],
      properties: {
        ack: { type: ['string', 'null'] },
        summary: { type: 'string' },
        sections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string' },
              body: { type: 'string' },
            },
            required: ['heading', 'body'],
          },
        },
        card: {
          type: ['object', 'null'],
          properties: {
            kind: { type: 'string', enum: ['timeline', 'comparison', 'checklist'] },
            title: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  detail: { type: 'string' },
                  date: { type: ['string', 'null'] },
                },
                required: ['label', 'detail'],
              },
            },
          },
          required: ['kind', 'title', 'items'],
        },
        followup: { type: ['string', 'null'] },
        choices: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
            },
            required: ['id', 'label'],
          },
        },
        nextActions: { type: 'array', items: { type: 'string' } },
      },
      required: ['summary'],
    },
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

export interface ResolvedAttachmentData {
  bytes: Buffer;
  contentType: string;
  name: string;
  filePath?: string;
}

export interface ChiefEngineOptions {
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  store: LatteStore;
  works: DevWorkTracker;
  now?: () => Date;
  maxToolRounds?: number;
  disabledVendors?: Partial<Record<LlmVendor, string>>;
  resolveAttachment?: (att: MessageAttachment) => Promise<ResolvedAttachmentData | undefined>;
}

const MAX_SCRATCHPAD_ENTRY_CHARS = 10_240;
const MAX_TEXT_ATTACHMENT_CHARS = 4_000;
const MAX_TOTAL_ATTACHMENT_CHARS = 12_000;
const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|log|md|markdown|json|ya?ml|toml|csv|tsv|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|swift|java|kt|c|h|cpp|hpp|sh|zsh|bash|sql|diff|patch|ini|conf)$/i;

function serializeForScratchpad(value: unknown, maxChars = MAX_SCRATCHPAD_ENTRY_CHARS): string {
  const redacted = redactSecrets(JSON.stringify(value));
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}… [truncated ${redacted.length - maxChars} chars]`;
}

function isTextAttachment(att: MessageAttachment, contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/x-yaml') return true;
  return TEXT_ATTACHMENT_EXT_RE.test(att.name);
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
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

function clipStr(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function normalizeRichCandidate(raw: unknown): RichReply | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const summary = clipStr(r.summary ?? r.text ?? r.reply, 2000);
  if (!summary) return undefined;

  const rawSections = Array.isArray(r.sections) ? r.sections : [];
  const sections: { heading: string; body: string }[] = [];
  for (const s of rawSections) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    const rec = s as Record<string, unknown>;
    const heading = clipStr(rec.heading ?? rec.title, 80);
    let body = '';
    if (typeof rec.body === 'string' && rec.body.trim()) {
      body = clipStr(rec.body, 2000);
    } else if (Array.isArray(rec.items)) {
      const bullets = rec.items
        .map((it) => (typeof it === 'string' ? it.trim() : ''))
        .filter(Boolean)
        .map((it) => (it.startsWith('- ') ? it : `- ${it}`))
        .join('\n');
      body = clipStr(bullets, 2000);
    }
    if (heading && body) sections.push({ heading, body });
    if (sections.length >= 4) break;
  }

  let card: RichReply['card'] = null;
  if (r.card && typeof r.card === 'object' && !Array.isArray(r.card)) {
    const c = r.card as Record<string, unknown>;
    const rawKind = typeof c.kind === 'string' ? c.kind : typeof c.type === 'string' ? c.type : '';
    const kind =
      rawKind === 'timeline' || rawKind === 'comparison' || rawKind === 'checklist'
        ? rawKind
        : 'checklist';
    const title = clipStr(c.title, 120);
    const rawItems = Array.isArray(c.items) ? c.items : [];
    const items: { label: string; detail: string; date?: string | null }[] = [];
    for (const it of rawItems) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
      const item = it as Record<string, unknown>;
      const rawLabel = clipStr(item.label ?? item.title, 96);
      if (!rawLabel) continue;
      const donePrefix = typeof item.done === 'boolean' ? (item.done ? '✓ ' : '○ ') : '';
      const label = clipStr(`${donePrefix}${rawLabel}`, 100);
      const detail = clipStr(item.detail ?? item.note ?? item.description ?? '', 320);
      const date = typeof item.date === 'string' && item.date.trim() ? clipStr(item.date, 32) : undefined;
      items.push({ label, detail, ...(date ? { date } : {}) });
      if (items.length >= 12) break;
    }
    if (title && items.length > 0) {
      card = { kind, title, items };
    }
  }

  const rawChoices = Array.isArray(r.choices) ? r.choices : [];
  const choices = rawChoices
    .map((c, idx) => {
      if (typeof c === 'string' && c.trim()) {
        return { id: `c${idx + 1}`, label: clipStr(c, 60) };
      }
      if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
      const rec = c as Record<string, unknown>;
      const id = clipStr(rec.id ?? `c${idx + 1}`, 64);
      const label = clipStr(rec.label ?? rec.title, 60);
      return id && label ? { id, label } : null;
    })
    .filter((c): c is { id: string; label: string } => c !== null)
    .slice(0, 5);

  const rawActions = Array.isArray(r.nextActions)
    ? r.nextActions
    : Array.isArray(r.next_actions)
      ? r.next_actions
      : [];
  const nextActions = rawActions
    .map((a) => clipStr(a, 50))
    .filter(Boolean)
    .slice(0, 4);

  const ack = clipStr(r.ack, 120) || null;
  const followup = clipStr(r.followup, 300) || null;

  const parsed = RichReplySchema.safeParse({
    ack,
    summary,
    sections,
    card,
    followup,
    choices,
    nextActions,
  });
  return parsed.success ? parsed.data : undefined;
}

function normalizePlannerCandidate(candidate: Record<string, unknown>): PlannerOutput {
  const rawTools = Array.isArray(candidate.tool_calls) ? candidate.tool_calls : [];
  const tool_calls: PlannerOutput['tool_calls'] = [];
  for (const tc of rawTools) {
    if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue;
    const rec = tc as Record<string, unknown>;
    const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
    if (!tool) continue;
    const args =
      rec.args && typeof rec.args === 'object' && !Array.isArray(rec.args)
        ? (rec.args as Record<string, unknown>)
        : {};
    tool_calls.push({ tool, args });
    if (tool_calls.length >= 6) break;
  }

  const rich = normalizeRichCandidate(candidate.rich);
  const reply = typeof candidate.reply === 'string' ? candidate.reply.trim() : '';

  let question: PlannerOutput['question'] = null;
  if (candidate.question && typeof candidate.question === 'object' && !Array.isArray(candidate.question)) {
    const q = candidate.question as Record<string, unknown>;
    const text = typeof q.text === 'string' ? q.text.trim() : '';
    if (text) {
      const options = Array.isArray(q.options)
        ? q.options
            .map((o) => (typeof o === 'string' ? o.trim() : ''))
            .filter(Boolean)
            .slice(0, 5)
        : undefined;
      question = { text, ...(options?.length ? { options } : {}) };
    }
  }

  const rawNext = Array.isArray(candidate.next_actions)
    ? candidate.next_actions
    : Array.isArray(candidate.nextActions)
      ? candidate.nextActions
      : [];
  const next_actions = rawNext
    .map((a) => clipStr(a, 50))
    .filter(Boolean)
    .slice(0, 4);

  return {
    ...(typeof candidate.thought === 'string' ? { thought: candidate.thought } : {}),
    tool_calls,
    reply: reply || rich?.summary || '',
    ...(rich ? { rich } : {}),
    ...(question ? { question } : {}),
    next_actions,
  };
}

export function extractFallbackReplyFromBrokenJson(raw: string): string | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').trim();
  if (!trimmed.startsWith('{') || !/"(?:thought|tool_calls|reply|rich)"\s*:/.test(trimmed)) {
    return null;
  }
  for (const key of ['reply', 'summary']) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(trimmed);
    if (m?.[1]?.trim()) {
      try {
        return JSON.parse(`"${m[1]}"`) as string;
      } catch {
        return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
      }
    }
  }
  return '현재 상태를 확인했지만 응답 형식을 정리하는 중 오류가 발생했어요. 다시 한 번 말씀해 주세요.';
}

export function parsePlannerResponse(rawText: string, parsedJson?: unknown): PlannerOutput {
  const candidate = parsedJson ?? extractJsonFromText(rawText);
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const strict = PlannerOutputSchema.safeParse(candidate);
    if (strict.success) return strict.data;
    return normalizePlannerCandidate(candidate as Record<string, unknown>);
  }
  // Never leak raw planner JSON blobs (`{"thought":...,"tool_calls":...}`) into user chat bubbles.
  const salvaged = extractFallbackReplyFromBrokenJson(rawText);
  return {
    tool_calls: [],
    reply: salvaged ?? rawText.trim(),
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
  private readonly resolveAttachment?: ChiefEngineOptions['resolveAttachment'];
  private readonly channelQueues = new Map<string, Promise<unknown>>();
  private readonly activeAborts = new Map<string, AbortController>();

  constructor(opts: ChiefEngineOptions) {
    this.bridge = opts.bridge;
    this.llm = opts.llm;
    this.store = opts.store;
    this.works = opts.works;
    this.nowFn = opts.now ?? (() => new Date());
    this.maxToolRounds = opts.maxToolRounds ?? 4;
    this.disabledVendors = opts.disabledVendors;
    this.resolveAttachment = opts.resolveAttachment;
  }

  abortChannel(channel = ''): void {
    const ac = this.activeAborts.get(channel);
    if (ac) ac.abort();
  }

  stop(): void {
    for (const ac of this.activeAborts.values()) {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }
    this.activeAborts.clear();
  }

  handleMessage(input: IncomingMessageInput): Promise<HandleMessageResult> {
    const channelKey = input.channel ?? '';
    const prev = this.channelQueues.get(channelKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.runSerializedTurn(input, channelKey));
    this.channelQueues.set(channelKey, run);
    void run.finally(() => {
      if (this.channelQueues.get(channelKey) === run) {
        this.channelQueues.delete(channelKey);
      }
    });
    return run;
  }

  private async runSerializedTurn(input: IncomingMessageInput, channelKey: string): Promise<HandleMessageResult> {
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

    const previousUserMsg = this.findLastOwnerText(input.channel);
    const appended = this.store.appendEventIdempotent({
      type: 'message',
      role: 'owner',
      text: redactSecrets(rawText),
      ...(attachments?.length ? { attachments } : {}),
      author: { id: 'owner', name: 'Developer' },
      channel: input.channel,
      clientId: input.clientId,
      replyTo: replyRef,
    });
    if (appended.duplicate && appended.event.type === 'message') {
      return {
        ownerEvent: appended.event,
        assistantEvents: [],
        duplicate: true,
        toolResults: [],
      };
    }
    const ownerEvent = appended.event as MessageEvent;

    const attachmentLines: string[] = [];
    const imageRefs: LlmImageRef[] = [];
    let remainingExcerptChars = MAX_TOTAL_ATTACHMENT_CHARS;
    if (attachments?.length) {
      for (const a of attachments) {
        attachmentLines.push(
          `- [${a.kind === 'image' ? 'image' : 'file'}] ${a.name} (${a.contentType}${a.size ? `, ${a.size} bytes` : ''})`,
        );
        const resolved = this.resolveAttachment
          ? await this.resolveAttachment(a).catch(() => undefined)
          : undefined;
        if (a.kind === 'image') {
          imageRefs.push({
            ...(resolved?.filePath ? { path: resolved.filePath } : {}),
            url: a.url,
            name: a.name,
            contentType: a.contentType,
          });
        } else if (
          resolved &&
          remainingExcerptChars > 0 &&
          isTextAttachment(a, resolved.contentType) &&
          !looksBinary(resolved.bytes)
        ) {
          const decoded = redactSecrets(resolved.bytes.toString('utf8')).trim();
          if (decoded) {
            const cap = Math.min(MAX_TEXT_ATTACHMENT_CHARS, remainingExcerptChars);
            const excerpt = decoded.length > cap ? `${decoded.slice(0, cap)}\n… [truncated]` : decoded;
            remainingExcerptChars -= excerpt.length;
            attachmentLines.push(`<attachment name="${a.name}">\n${excerpt}\n</attachment>`);
          }
        }
      }
    }
    const attachmentContext = attachmentLines.join('\n');
    const safeRawText = redactSecrets(rawText);
    const effectiveInput = redactSecrets(
      [
        safeRawText || 'Attached file(s) for review.',
        attachmentContext ? `\n[Attached files]\n${attachmentContext}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );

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
    const historyBlock = this.buildHistoryBlock(input.channel);
    const scratchpad: string[] = [];

    const ac = new AbortController();
    this.activeAborts.set(channelKey, ac);
    try {
      for (let round = 0; round <= this.maxToolRounds; round++) {
        if (ac.signal.aborted) {
          throw new Error('Turn aborted');
        }
        const prompt = this.buildRoundPrompt(effectiveInput, historyBlock, scratchpad, round === this.maxToolRounds);
        const llmRes = await this.llm.complete({
          system: systemPrompt,
          prompt,
          vendor: directive && !directive.unsupported ? directive.vendor : undefined,
          model: directive && !directive.unsupported ? directive.model : undefined,
          jsonSchema: PLANNER_JSON_SCHEMA,
          ...(imageRefs.length ? { images: imageRefs } : {}),
          signal: ac.signal,
        });
        if (!usedModelLabel && llmRes.model) {
          usedModelLabel = llmRes.model;
        }

        const plan = parsePlannerResponse(llmRes.text, llmRes.json);

        // Execute any requested tool calls (parallelizing consecutive read-only dev tools)
        if (plan.tool_calls.length > 0 && round < this.maxToolRounds) {
          let i = 0;
          while (i < plan.tool_calls.length) {
            const cur = plan.tool_calls[i]!;
            if (READ_ONLY_DEV_TOOLS.has(cur.tool)) {
              const batch: typeof plan.tool_calls = [];
              while (i < plan.tool_calls.length && READ_ONLY_DEV_TOOLS.has(plan.tool_calls[i]!.tool)) {
                batch.push(plan.tool_calls[i]!);
                i++;
              }
              const results = await Promise.all(
                batch.map((call) => executeDevTool(call.tool, call.args ?? {}, toolCtx)),
              );
              for (let j = 0; j < batch.length; j++) {
                const call = batch[j]!;
                const res = results[j]!;
                allToolResults.push(res);
                if (res.ok) readToolsRan++;
                scratchpad.push(
                  `[Tool ${call.tool}] args=${serializeForScratchpad(call.args ?? {}, 2048)}\nresult=${serializeForScratchpad(res)}`,
                );
              }
            } else {
              const res = await executeDevTool(cur.tool, cur.args ?? {}, toolCtx);
              allToolResults.push(res);
              scratchpad.push(
                `[Tool ${cur.tool}] args=${serializeForScratchpad(cur.args ?? {}, 2048)}\nresult=${serializeForScratchpad(res)}`,
              );
              i++;
            }
          }
          continue;
        }

        // Enforce Act-First / Anti-Menu Policy before finalizing
        const policy = decideAsk(
          safeRawText,
          { reply: plan.rich?.summary ?? plan.reply, question: plan.question, tool_calls: plan.tool_calls },
          readToolsRan,
        );

        if (policy.rewrite && round < this.maxToolRounds) {
          // Automatically execute suggested read-only tools in parallel so the rewrite has concrete workspace data
          const results = await Promise.all(
            policy.suggestedReadTools.map((suggested) => executeDevTool(suggested, {}, toolCtx)),
          );
          for (let j = 0; j < policy.suggestedReadTools.length; j++) {
            const suggested = policy.suggestedReadTools[j]!;
            const res = results[j]!;
            allToolResults.push(res);
            if (res.ok) readToolsRan++;
            scratchpad.push(`[Auto-Inspect ${suggested}]\nresult=${serializeForScratchpad(res)}`);
          }
          scratchpad.push(
            `${REWRITE_SYSTEM_PROMPT}\n<draft_reply>\n${redactSecrets(plan.rich?.summary ?? plan.reply)}\n</draft_reply>`,
          );
          continue;
        }

        finalPlan = plan;
        break;
      }
    } finally {
      if (this.activeAborts.get(channelKey) === ac) {
        this.activeAborts.delete(channelKey);
      }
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
      answerLabel = redactSecrets(opt?.label ?? body.option);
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
      answerLabel = redactSecrets(body.select.values.map((v) => redactSecrets(v)).join(', '));
      if (card.devSession) {
        await this.works.steerWork(card.devSession, `Developer selected: ${answerLabel}`);
      }
      reply = `Saved selection: ${answerLabel}.`;
    } else if ('form' in body) {
      state = 'approved';
      answerLabel = redactSecrets(
        Object.entries(body.form.fields)
          .map(([k, v]) => `${k}=${redactSecrets(v)}`)
          .join('; '),
      );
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
        ...(plan.rich.followup ? { followup: oneQuestion(plan.rich.followup) } : {}),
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

  private buildHistoryBlock(channel?: string): string {
    const messages = this.store.listMessageEvents({ limit: 24, channel });
    const raw = messages.map((e) => ({ role: e.role, text: e.text, proactive: e.proactive }));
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

  private findLastOwnerText(channel?: string): string | null {
    const msgs = this.store.listMessageEvents({ limit: 1, role: 'owner', channel });
    return msgs[0]?.text ?? null;
  }
}
