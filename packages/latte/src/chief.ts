/**
 * Dev-Only Chief Planner & Tool Harness (`ChiefEngine`) for @ax-devstudio/latte.
 * Handles developer messages, model pinning, bounded multi-step tool loops (parallel read-only tools),
 * Act-First / Anti-Menu rewrites, native choreography, and interactive decision card answers.
 */

import { z } from 'zod';
import { decideAsk, followupNote, isShortFollowup, oneQuestion, READ_ONLY_DEV_TOOLS, REWRITE_SYSTEM_PROMPT } from './ask-policy.js';
import { extractJsonFromText, type DevStudioBridge, type LlmExecutor, type LlmImageRef, type LlmVendor } from './bridge.js';
import { buildReplyEvents, RichReplySchema, type RichReply } from './choreography.js';
import type { DevWorkTracker } from './dev-work.js';
import { detectModelDirective, formatDirectivePrompt, type ModelDirective } from './directive.js';
import { compactHistory } from './proactive.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import { DEV_TOOL_MAP, executeDevTool, formatToolCatalogPrompt, type SessionSearchLike, type ToolExecutionContext, type ToolResult } from './tools.js';
import type { AppEvent, CardAnswerBody, CardState, MessageAttachment, MessageEvent, ReplyRef } from './types.js';

const PlannerOutputSchema = z.object({
  thought: z.string().optional(),
  tool_calls: z.array(z.object({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()).optional().default({}) })).max(6).optional().default([]),
  reply: z.string().optional().default(''),
  rich: RichReplySchema.nullable().optional(),
  question: z.object({ text: z.string().min(1), options: z.array(z.string().min(1)).max(5).optional() }).nullable().optional(),
  next_actions: z.array(z.string().min(1).max(50)).max(4).optional().default([]),
});
type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

const STR = { type: 'string' };
const NSTR = { type: ['string', 'null'] };
const objSchema = (properties: Record<string, unknown>, required?: string[], nullable = false) => ({
  type: nullable ? ['object', 'null'] : 'object',
  properties,
  ...(required ? { required } : {}),
});
const arrSchema = (items: unknown) => ({ type: 'array', items });

const PLANNER_JSON_SCHEMA: Record<string, unknown> = objSchema(
  {
    thought: STR,
    tool_calls: arrSchema(objSchema({ tool: STR, args: { type: 'object' } }, ['tool'])),
    reply: STR,
    rich: objSchema(
      {
        ack: NSTR,
        summary: STR,
        sections: arrSchema(objSchema({ heading: STR, body: STR }, ['heading', 'body'])),
        card: objSchema(
          {
            kind: { type: 'string', enum: ['timeline', 'comparison', 'checklist'] },
            title: STR,
            items: arrSchema(objSchema({ label: STR, detail: STR, date: NSTR }, ['label', 'detail'])),
          },
          ['kind', 'title', 'items'],
          true,
        ),
        followup: NSTR,
        choices: arrSchema(objSchema({ id: STR, label: STR }, ['id', 'label'])),
        nextActions: arrSchema(STR),
      },
      ['summary'],
      true,
    ),
    question: objSchema({ text: STR, options: arrSchema(STR) }, undefined, true),
    next_actions: arrSchema(STR),
  },
  ['tool_calls', 'reply'],
);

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

export interface ResolvedAttachmentData { bytes: Buffer; contentType: string; name: string; filePath?: string }

export interface ChiefEngineOptions {
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  store: LatteStore;
  works: DevWorkTracker;
  now?: () => Date;
  maxToolRounds?: number;
  disabledVendors?: Partial<Record<LlmVendor, string>>;
  resolveAttachment?: (att: MessageAttachment) => Promise<ResolvedAttachmentData | undefined>;
  sessionSearch?: SessionSearchLike;
  handoffOutDir?: string;
  onResolveGate?: (cardId: string, answer: string) => void | Promise<void>;
}

const MAX_SCRATCHPAD_ENTRY_CHARS = 10_240;
const MAX_TEXT_ATTACHMENT_CHARS = 4_000;
const MAX_TOTAL_ATTACHMENT_CHARS = 12_000;
const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|log|md|markdown|json|ya?ml|toml|csv|tsv|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|swift|java|kt|c|h|cpp|hpp|sh|zsh|bash|sql|diff|patch|ini|conf)$/i;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clipStr = (v: unknown, max: number): string => {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const serializeForScratchpad = (value: unknown, maxChars = MAX_SCRATCHPAD_ENTRY_CHARS): string => {
  const redacted = redactSecrets(JSON.stringify(value));
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}… [truncated ${redacted.length - maxChars} chars]`;
};
const isTextAttachment = (att: MessageAttachment, contentType: string): boolean => {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/x-yaml' || TEXT_ATTACHMENT_EXT_RE.test(att.name);
};

const BASE_SYSTEM_PROMPT = `
You are Dev Latte, an Engineering Control Tower assistant for software developers orchestrating multi-AI coding sessions.

Core Rules:
1. ACT FIRST, NEVER MENUS: When the developer asks about status, PRs, CI, sessions, usage, blockers, or code, call read-only tools immediately instead of asking "what would you like me to do?".
2. TECHNICAL PRECISION: Always keep exact file paths (e.g. src/auth/jwt.ts:42), branch names, commit SHAs, test commands, session IDs, PR numbers, and concrete error messages. Never dumb down or hide technical details.
3. SAFETY BOUNDARIES: Only ask before destructive operations (force push, deleting branches, stopping all work) or external actions (merging PRs, deploying, publishing). Keep questions to at most ONE crisp question.
4. CONCISE CHOREOGRAPHY: Return short answers in a single crisp bubble. For analytical breakdowns, fill \`rich\` with \`summary\`, \`sections[]\`, optional \`card\` (checklist/comparison/timeline), and 2–4 actionable \`nextActions[]\`.
5. OUTPUT FORMAT: Return strictly valid JSON matching the planner schema. When calling tools, populate \`tool_calls\` and keep \`reply\` empty or brief; after observing tool results, set \`tool_calls: []\` and write the final \`reply\` (or \`rich\`).
`.trim();

function normalizeRichCandidate(raw: unknown): RichReply | undefined {
  if (!isObj(raw)) return undefined;
  const summary = clipStr(raw.summary ?? raw.text ?? raw.reply, 2000);
  if (!summary) return undefined;

  const sections = (Array.isArray(raw.sections) ? raw.sections : [])
    .filter(isObj)
    .map((rec) => {
      const heading = clipStr(rec.heading ?? rec.title, 80);
      const body =
        typeof rec.body === 'string' && rec.body.trim()
          ? clipStr(rec.body, 2000)
          : Array.isArray(rec.items)
            ? clipStr(rec.items.map((it) => (typeof it === 'string' ? it.trim() : '')).filter(Boolean).map((it) => (it.startsWith('- ') ? it : `- ${it}`)).join('\n'), 2000)
            : '';
      return heading && body ? { heading, body } : null;
    })
    .filter((s): s is { heading: string; body: string } => s !== null)
    .slice(0, 4);

  let card: RichReply['card'] = null;
  if (isObj(raw.card)) {
    const rawKind = typeof raw.card.kind === 'string' ? raw.card.kind : typeof raw.card.type === 'string' ? raw.card.type : '';
    const kind = rawKind === 'timeline' || rawKind === 'comparison' || rawKind === 'checklist' ? rawKind : 'checklist';
    const title = clipStr(raw.card.title, 120);
    const items = (Array.isArray(raw.card.items) ? raw.card.items : [])
      .filter(isObj)
      .map((item) => {
        const rawLabel = clipStr(item.label ?? item.title, 96);
        if (!rawLabel) return null;
        const prefix = typeof item.done === 'boolean' ? (item.done ? '✓ ' : '○ ') : '';
        const date = typeof item.date === 'string' && item.date.trim() ? clipStr(item.date, 32) : undefined;
        return { label: clipStr(`${prefix}${rawLabel}`, 100), detail: clipStr(item.detail ?? item.note ?? item.description ?? '', 320), ...(date ? { date } : {}) };
      })
      .filter((it): it is { label: string; detail: string; date?: string } => it !== null)
      .slice(0, 12);
    if (title && items.length) card = { kind, title, items };
  }

  const choices = (Array.isArray(raw.choices) ? raw.choices : [])
    .map((c, idx) => {
      if (typeof c === 'string' && c.trim()) return { id: `c${idx + 1}`, label: clipStr(c, 60) };
      if (!isObj(c)) return null;
      const id = clipStr(c.id ?? `c${idx + 1}`, 64);
      const label = clipStr(c.label ?? c.title, 60);
      return id && label ? { id, label } : null;
    })
    .filter((c): c is { id: string; label: string } => c !== null)
    .slice(0, 5);

  const rawActions = Array.isArray(raw.nextActions) ? raw.nextActions : Array.isArray(raw.next_actions) ? raw.next_actions : [];
  const parsed = RichReplySchema.safeParse({
    ack: clipStr(raw.ack, 120) || null,
    summary,
    sections,
    card,
    followup: clipStr(raw.followup, 300) || null,
    choices,
    nextActions: rawActions.map((a) => clipStr(a, 50)).filter(Boolean).slice(0, 4),
  });
  return parsed.success ? parsed.data : undefined;
}

function normalizePlannerCandidate(c: Record<string, unknown>): PlannerOutput {
  const tool_calls = (Array.isArray(c.tool_calls) ? c.tool_calls : [])
    .filter(isObj)
    .map((rec) => {
      const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
      return tool ? { tool, args: isObj(rec.args) ? rec.args : {} } : null;
    })
    .filter((t): t is { tool: string; args: Record<string, unknown> } => t !== null)
    .slice(0, 6);

  const rich = normalizeRichCandidate(c.rich);
  let question: PlannerOutput['question'] = null;
  if (isObj(c.question) && typeof c.question.text === 'string' && c.question.text.trim()) {
    const options = Array.isArray(c.question.options)
      ? c.question.options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean).slice(0, 5)
      : undefined;
    question = { text: c.question.text.trim(), ...(options?.length ? { options } : {}) };
  }
  const rawNext = Array.isArray(c.next_actions) ? c.next_actions : Array.isArray(c.nextActions) ? c.nextActions : [];
  return {
    ...(typeof c.thought === 'string' ? { thought: c.thought } : {}),
    tool_calls,
    reply: (typeof c.reply === 'string' ? c.reply.trim() : '') || rich?.summary || '',
    ...(rich ? { rich } : {}),
    ...(question ? { question } : {}),
    next_actions: rawNext.map((a) => clipStr(a, 50)).filter(Boolean).slice(0, 4),
  };
}

export function extractFallbackReplyFromBrokenJson(raw: string): string | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').trim();
  if (!trimmed.startsWith('{') || !/"(?:thought|tool_calls|reply|rich)"\s*:/.test(trimmed)) return null;
  for (const key of ['reply', 'summary']) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(trimmed);
    if (m?.[1]?.trim()) {
      try { return JSON.parse(`"${m[1]}"`) as string; } catch {
        return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
      }
    }
  }
  return '현재 상태를 확인했지만 응답 형식을 정리하는 중 오류가 발생했어요. 다시 한 번 말씀해 주세요.';
}

export function parsePlannerResponse(rawText: string, parsedJson?: unknown): PlannerOutput {
  const candidate = parsedJson ?? extractJsonFromText(rawText);
  if (isObj(candidate)) {
    const strict = PlannerOutputSchema.safeParse(candidate);
    return strict.success ? strict.data : normalizePlannerCandidate(candidate);
  }
  return { tool_calls: [], reply: extractFallbackReplyFromBrokenJson(rawText) ?? rawText.trim(), next_actions: [] };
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
  private readonly sessionSearch?: SessionSearchLike;
  private readonly handoffOutDir?: string;
  private readonly onResolveGate?: ChiefEngineOptions['onResolveGate'];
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
    this.sessionSearch = opts.sessionSearch;
    this.handoffOutDir = opts.handoffOutDir;
    this.onResolveGate = opts.onResolveGate;
  }

  abortChannel(channel = ''): void { this.activeAborts.get(channel)?.abort(); }

  stop(): void {
    for (const ac of this.activeAborts.values()) { try { ac.abort(); } catch { /* ignore */ } }
    this.activeAborts.clear();
  }

  handleMessage(input: IncomingMessageInput): Promise<HandleMessageResult> {
    const channelKey = input.channel ?? '';
    const run = (this.channelQueues.get(channelKey) ?? Promise.resolve()).catch(() => undefined).then(() => this.runSerializedTurn(input, channelKey));
    this.channelQueues.set(channelKey, run);
    void run.finally(() => { if (this.channelQueues.get(channelKey) === run) this.channelQueues.delete(channelKey); });
    return run;
  }

  private async resolveAttachments(attachments?: MessageAttachment[]): Promise<{ context: string; images: LlmImageRef[] }> {
    const lines: string[] = [];
    const images: LlmImageRef[] = [];
    let remaining = MAX_TOTAL_ATTACHMENT_CHARS;
    for (const a of attachments ?? []) {
      lines.push(`- [${a.kind === 'image' ? 'image' : 'file'}] ${a.name} (${a.contentType}${a.size ? `, ${a.size} bytes` : ''})`);
      const resolved = this.resolveAttachment ? await this.resolveAttachment(a).catch(() => undefined) : undefined;
      if (a.kind === 'image') {
        images.push({ ...(resolved?.filePath ? { path: resolved.filePath } : {}), url: a.url, name: a.name, contentType: a.contentType });
      } else if (resolved && remaining > 0 && isTextAttachment(a, resolved.contentType) && !resolved.bytes.subarray(0, 4096).includes(0)) {
        const decoded = redactSecrets(resolved.bytes.toString('utf8')).trim();
        if (decoded) {
          const cap = Math.min(MAX_TEXT_ATTACHMENT_CHARS, remaining);
          const excerpt = decoded.length > cap ? `${decoded.slice(0, cap)}\n… [truncated]` : decoded;
          remaining -= excerpt.length;
          lines.push(`<attachment name="${a.name}">\n${excerpt}\n</attachment>`);
        }
      }
    }
    return { context: lines.join('\n'), images };
  }

  private async runSerializedTurn(input: IncomingMessageInput, channelKey: string): Promise<HandleMessageResult> {
    const rawText = (input.text ?? input.nextAction ?? input.choice ?? '').trim();
    const attachments = input.attachments?.length ? input.attachments.slice(0, 12) : undefined;
    if (!rawText && !attachments?.length) throw new Error('Message must provide non-empty text, choice, nextAction, or attachments.');

    const refEv = input.replyTo !== undefined ? this.store.getEventBySeq(input.replyTo) : null;
    const replyTo: ReplyRef | undefined =
      refEv && (refEv.type === 'message' || refEv.type === 'notice')
        ? { seq: refEv.seq, name: refEv.author?.name ?? (refEv.type === 'message' && refEv.role === 'owner' ? 'Developer' : 'Latte'), text: refEv.text.slice(0, 160) }
        : undefined;

    const previousUserMsg = this.store.listMessageEvents({ limit: 1, role: 'owner', channel: input.channel })[0]?.text ?? null;
    const safeRawText = redactSecrets(rawText);
    const appended = this.store.appendEventIdempotent({
      type: 'message', role: 'owner', text: safeRawText, ...(attachments?.length ? { attachments } : {}),
      author: { id: 'owner', name: 'Developer' }, channel: input.channel, clientId: input.clientId, replyTo,
    });
    if (appended.duplicate && appended.event.type === 'message') {
      return { ownerEvent: appended.event, assistantEvents: [], duplicate: true, toolResults: [] };
    }
    const ownerEvent = appended.event as MessageEvent;

    const { context: attCtx, images: imageRefs } = await this.resolveAttachments(attachments);
    const effectiveInput = redactSecrets([safeRawText || 'Attached file(s) for review.', attCtx ? `\n[Attached files]\n${attCtx}` : ''].filter(Boolean).join('\n'));
    const directive = detectModelDirective(rawText, { disabledVendors: this.disabledVendors });
    const toolCtx: ToolExecutionContext = {
      bridge: this.bridge,
      store: this.store,
      works: this.works,
      now: this.nowFn,
      emittedCards: [],
      emittedChoices: [],
      ...(this.sessionSearch ? { sessionSearch: this.sessionSearch } : {}),
      ...(this.handoffOutDir ? { handoffOutDir: this.handoffOutDir } : {}),
    };

    const allToolResults: ToolResult[] = [];
    const scratchpad: string[] = [];
    let readToolsRan = 0;
    let finalPlan: PlannerOutput | null = null;
    let usedModelLabel = directive && !directive.unsupported ? directive.label : undefined;
    const recordTool = (label: string, res: ToolResult, countRead: boolean) => {
      allToolResults.push(res);
      if (countRead && res.ok) readToolsRan++;
      scratchpad.push(`${label}\nresult=${serializeForScratchpad(res)}`);
    };

    const systemPrompt = await this.buildSystemPrompt(effectiveInput, directive, previousUserMsg);
    const historyBlock = this.buildHistoryBlock(input.channel);
    const ac = new AbortController();
    this.activeAborts.set(channelKey, ac);

    try {
      for (let round = 0; round <= this.maxToolRounds; round++) {
        if (ac.signal.aborted) throw new Error('Turn aborted');
        const llmRes = await this.llm.complete({
          system: systemPrompt,
          prompt: this.buildRoundPrompt(effectiveInput, historyBlock, scratchpad, round === this.maxToolRounds),
          vendor: directive && !directive.unsupported ? directive.vendor : undefined,
          model: directive && !directive.unsupported ? directive.model : undefined,
          jsonSchema: PLANNER_JSON_SCHEMA,
          ...(imageRefs.length ? { images: imageRefs } : {}),
          signal: ac.signal,
        });
        if (!usedModelLabel && llmRes.model) usedModelLabel = llmRes.model;

        const plan = parsePlannerResponse(llmRes.text, llmRes.json);
        if (plan.tool_calls.length > 0 && round < this.maxToolRounds) {
          const isReadOnlyTool = (tool: string) => READ_ONLY_DEV_TOOLS.has(tool) || DEV_TOOL_MAP.get(tool)?.readOnly === true;
          let i = 0;
          while (i < plan.tool_calls.length) {
            const cur = plan.tool_calls[i]!;
            if (isReadOnlyTool(cur.tool)) {
              const batch: typeof plan.tool_calls = [];
              while (i < plan.tool_calls.length && isReadOnlyTool(plan.tool_calls[i]!.tool)) batch.push(plan.tool_calls[i++]!);
              const results = await Promise.all(batch.map((c) => executeDevTool(c.tool, c.args ?? {}, toolCtx)));
              batch.forEach((c, idx) => recordTool(`[Tool ${c.tool}] args=${serializeForScratchpad(c.args ?? {}, 2048)}`, results[idx]!, true));
            } else {
              recordTool(`[Tool ${cur.tool}] args=${serializeForScratchpad(cur.args ?? {}, 2048)}`, await executeDevTool(cur.tool, cur.args ?? {}, toolCtx), false);
              i++;
            }
          }
          continue;
        }

        const policy = decideAsk(safeRawText, { reply: plan.rich?.summary ?? plan.reply, question: plan.question, tool_calls: plan.tool_calls }, readToolsRan);
        if (policy.rewrite && round < this.maxToolRounds) {
          const results = await Promise.all(policy.suggestedReadTools.map((t) => executeDevTool(t, {}, toolCtx)));
          policy.suggestedReadTools.forEach((t, idx) => recordTool(`[Auto-Inspect ${t}]`, results[idx]!, true));
          scratchpad.push(`${REWRITE_SYSTEM_PROMPT}\n<draft_reply>\n${redactSecrets(plan.rich?.summary ?? plan.reply)}\n</draft_reply>`);
          continue;
        }
        finalPlan = plan;
        break;
      }
    } finally {
      if (this.activeAborts.get(channelKey) === ac) this.activeAborts.delete(channelKey);
    }

    const plan = finalPlan ?? { tool_calls: [], reply: 'Checked current state.', next_actions: [] };
    return { ownerEvent, assistantEvents: this.emitFinalPlan(plan, toolCtx, { model: usedModelLabel, channel: input.channel }), toolResults: allToolResults, directive };
  }

  async answerCard(cardId: string, body: CardAnswerBody): Promise<AnswerCardResult | 'gone'> {
    const stored = this.store.getCard(cardId);
    if (!stored || stored.state !== 'open') return 'gone';

    const card = stored.event;
    if (Date.parse(card.expiresAt) <= this.nowFn().getTime()) {
      this.store.closeCard(cardId, 'expired');
      return 'gone';
    }
    let state: Exclude<CardState, 'open'> = 'approved';
    let answerLabel = '';
    let reply = '';
    const choice = 'decision' in body ? body.decision : 'option' in body ? body.option : undefined;
    if (card.cardKind === 'pr_merge' && (choice === 'merge' || choice === 'hold'
      || ('decision' in body && (choice === 'approve' || choice === 'deny')))) {
      if (!card.prUrl || !card.devSession) throw new Error('PR decisions require a session and PR URL.');
      const merge = choice === 'merge' || choice === 'approve';
      await this.bridge.runAction(merge ? 'pr.merge' : 'pr.hold', { prUrl: card.prUrl, sessionId: card.devSession });
      state = merge ? 'approved' : 'denied';
      answerLabel = choice;
      reply = merge ? `Merged PR (${card.prUrl}).` : `Held PR (${card.prUrl}) — left open for changes.`;
    } else if (card.cardKind === 'permission' && (choice === 'approve' || choice === 'deny')) {
      if (!card.attentionId) throw new Error('Permission decisions require an attention ID.');
      await this.bridge.runAction('attention.resolve', { attentionId: card.attentionId, sessionId: card.devSession, decision: choice });
      state = choice === 'approve' ? 'approved' : 'denied';
      answerLabel = choice;
      reply = choice === 'approve' ? 'Approved permission request.' : 'Denied request.';
    } else if ('decision' in body) {
      if (body.decision === 'merge' || body.decision === 'hold') throw new Error('PR decisions require a PR card.');
      answerLabel = body.decision;
      state = body.decision === 'approve' ? 'approved' : body.decision === 'deny' ? 'denied' : 'edit';
      reply = state === 'approved' ? 'Approved.' : state === 'denied' ? 'Denied.' : 'Marked for edits.';
    } else if ('option' in body) {
      answerLabel = redactSecrets(card.options?.find((o) => o.id === body.option)?.label ?? body.option);
      if (card.devSession) await this.works.steerWork(card.devSession, `Developer chose: ${answerLabel}`);
      reply = `Selected "${answerLabel}".`;
    } else if ('select' in body) {
      answerLabel = redactSecrets(body.select.values.map(redactSecrets).join(', '));
      if (card.devSession) await this.works.steerWork(card.devSession, `Developer selected: ${answerLabel}`);
      reply = `Saved selection: ${answerLabel}.`;
    } else if ('form' in body) {
      answerLabel = redactSecrets(Object.entries(body.form.fields).map(([k, v]) => `${k}=${redactSecrets(v)}`).join('; '));
      if (card.devSession) await this.works.steerWork(card.devSession, `Developer submitted form: ${answerLabel}`);
      reply = 'Submitted form details.';
    } else if ('text' in body) {
      answerLabel = redactSecrets(body.text.trim());
      if (card.devSession && answerLabel) await this.works.steerWork(card.devSession, answerLabel);
      reply = card.devSession ? `Forwarded your note to session \`${card.devSession}\`.` : `Recorded your reply: ${answerLabel}`;
    }

    let remembered = false;
    if ('remember' in body && body.remember && card.remember) {
      this.store.upsertMemoryFact({
        scope: card.remember.scope ?? (card.remember.project ? 'project' : 'global'),
        project: card.remember.project,
        key: card.remember.key ?? `rule:${card.cardKind}`,
        value: card.remember.value ?? `${card.remember.label} (${answerLabel})`,
        source: 'rule',
      });
      remembered = true;
    }

    this.store.closeCard(cardId, state, { answer: answerLabel, remembered });
    if (this.onResolveGate) {
      await this.onResolveGate(cardId, answerLabel || state);
    }
    if (reply) {
      this.store.appendEvent({
        type: 'message', role: 'assistant', text: redactSecrets(reply),
        author: { id: 'latte', name: 'Latte' }, devSession: card.devSession, workId: card.workId,
      });
    }
    return { cardId, state, reply, remembered };
  }

  private emitFinalPlan(plan: PlannerOutput, toolCtx: ToolExecutionContext, opts: { model?: string; channel?: string }): AppEvent[] {
    const rich: RichReply = plan.rich
      ? {
          ...plan.rich,
          ...(plan.rich.followup ? { followup: oneQuestion(plan.rich.followup) } : {}),
          choices: plan.rich.choices?.length ? plan.rich.choices : toolCtx.emittedChoices,
          nextActions: plan.rich.nextActions?.length ? plan.rich.nextActions : plan.next_actions,
        }
      : {
          summary: oneQuestion((plan.reply || '').trim() || plan.question?.text?.trim() || 'Done.'),
          sections: [],
          choices: toolCtx.emittedChoices.length
            ? toolCtx.emittedChoices
            : (plan.question?.options ?? []).map((label, idx) => ({ id: `opt_${idx + 1}`, label })),
          nextActions: plan.next_actions ?? [],
        };
    return [...toolCtx.emittedCards, ...buildReplyEvents(rich, opts).map((ev) => this.store.appendEvent(ev))];
  }

  private async buildSystemPrompt(message: string, directive: ModelDirective | null, previousUserMsg: string | null): Promise<string> {
    const parts = [BASE_SYSTEM_PROMPT, `\nAvailable Tools:\n${formatToolCatalogPrompt()}`];
    const memory = this.store.formatMemoryContext();
    if (memory) parts.push(`\nDeveloper Preferences & Memory:\n${memory}`);

    const projects = await this.bridge.listProjects().catch(() => []);
    if (projects.length) {
      parts.push(
        `\nRegistered Projects:\n${projects.map((p) => `- ${p.id} (${p.name}): ${p.repoPath}${p.roles || p.roleModels ? ` | models=${JSON.stringify(p.roles ?? p.roleModels)}` : ''}${p.testCommand ? ` | test=\`${p.testCommand}\`` : ''}`).join('\n')}`,
      );
    }

    const activeWorks = this.works.listWorks({ phases: ['planning', 'discussing', 'shipping', 'waiting_owner', 'needs_owner'], limit: 10 });
    if (activeWorks.length) {
      parts.push(`\nActive Dev Works:\n${activeWorks.map((w) => `- ${w.id} [${w.project}] (${w.phase}) session=${w.sessionId}: ${w.title}`).join('\n')}`);
    }

    if (directive) parts.push(formatDirectivePrompt(directive));
    if (previousUserMsg && isShortFollowup(message)) parts.push(`\n${followupNote(previousUserMsg)}`);
    return parts.join('\n');
  }

  private buildHistoryBlock(channel?: string): string {
    const raw = this.store.listMessageEvents({ limit: 24, channel }).map((e) => ({ role: e.role, text: e.text, proactive: e.proactive }));
    return compactHistory(raw, 2).slice(-12).map((m) => `${m.role === 'owner' ? 'Developer' : 'Latte'}: ${m.text}`).join('\n');
  }

  private buildRoundPrompt(userMessage: string, historyBlock: string, scratchpad: string[], isFinalRound: boolean): string {
    return [
      historyBlock ? `<recent_conversation>\n${historyBlock}\n</recent_conversation>` : '',
      `<developer_message>\n${userMessage}\n</developer_message>`,
      scratchpad.length ? `<tool_observations>\n${scratchpad.join('\n\n')}\n</tool_observations>` : '',
      isFinalRound ? '<instruction>Do not call any more tools. Set tool_calls to [] and return your final concise engineering answer in JSON.</instruction>' : '',
    ].filter(Boolean).join('\n\n');
  }
}
