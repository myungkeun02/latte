/**
 * Native AppEvent Reply Choreography for Dev Latte.
 *
 * Emits clean native `AppEvent` shapes (`message`, `card`, `notice`) directly — NO Discord embeds!
 * Supports:
 *   - Short single-bubble replies when concise and no structured card is present
 *   - Structured analytical replies (`ack?` → `summary`/`conclusion` → `sections[]` → `structuredCard?`
 *     → `followup?` + `choices[]` / `nextActions[]` tap chips)
 */

import { z } from 'zod';
import { redactSecrets } from './redact.js';
import type { Choice, Link, MessageEvent, NewAppEvent, RichSection, StructuredCard } from './types.js';

export const StructuredCardSchema = z.object({
  kind: z.enum(['timeline', 'comparison', 'checklist']),
  title: z.string().min(1).max(120),
  items: z
    .array(
      z.object({
        label: z.string().min(1).max(100),
        detail: z.string().max(320),
        date: z.string().max(32).nullable().optional(),
      }),
    )
    .min(1)
    .max(12),
});

export const RichReplySchema = z.object({
  ack: z.string().max(120).nullable().optional(),
  summary: z.string().min(1).max(2000),
  sections: z
    .array(
      z.object({
        heading: z.string().min(1).max(80),
        body: z.string().min(1).max(2000),
      }),
    )
    .max(4)
    .optional()
    .default([]),
  card: StructuredCardSchema.nullable().optional(),
  followup: z.string().max(300).nullable().optional(),
  choices: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        label: z.string().min(1).max(60),
      }),
    )
    .max(5)
    .optional()
    .default([]),
  nextActions: z.array(z.string().min(1).max(50)).max(4).optional().default([]),
});

export type RichReply = z.infer<typeof RichReplySchema>;

/** Below this total length (without a structured card), collapse into a single crisp bubble. */
export const SHORT_REPLY_CHARS = 260;

export function isSimpleReply(r: RichReply): boolean {
  if (r.card) return false;
  const sectionsLen = (r.sections ?? []).reduce(
    (sum, s) => sum + s.heading.length + s.body.length,
    0,
  );
  if ((r.sections?.length ?? 0) === 0) return true;
  return r.summary.length + sectionsLen < SHORT_REPLY_CHARS;
}

export interface BuildReplyEventsOptions {
  model?: string;
  devSession?: string;
  workId?: string;
  channel?: string;
  links?: Link[];
  extraLines?: string[];
  proactive?: boolean;
}

function cleanChoices(choices?: Choice[]): Choice[] | undefined {
  if (!choices?.length) return undefined;
  const list = choices
    .map((c) => ({ id: c.id.trim(), label: redactSecrets(c.label.trim()).slice(0, 60) }))
    .filter((c) => c.id && c.label)
    .slice(0, 5);
  return list.length ? list : undefined;
}

function cleanNextActions(actions?: string[]): string[] | undefined {
  if (!actions?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of actions) {
    const clean = redactSecrets(a.trim()).slice(0, 50);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 4) break;
  }
  return out.length ? out : undefined;
}

function sanitizeCard(card?: StructuredCard | null): StructuredCard | undefined {
  if (!card) return undefined;
  return {
    kind: card.kind,
    title: redactSecrets(card.title.trim()),
    items: card.items.map((it) => ({
      label: redactSecrets(it.label.trim()),
      detail: redactSecrets(it.detail.trim()),
      date: it.date ?? undefined,
    })),
  };
}

function sanitizeSections(sections?: RichSection[]): RichSection[] | undefined {
  if (!sections?.length) return undefined;
  const out = sections
    .map((s) => ({
      heading: redactSecrets(s.heading.trim()),
      body: redactSecrets(s.body.trim()),
    }))
    .filter((s) => s.heading && s.body);
  return out.length ? out : undefined;
}

/**
 * Converts a `RichReply` into one or more native `MessageEvent` payloads (without Discord embeds).
 *
 * - Simple/short replies become ONE message bubble carrying optional `choices` / `nextActions`.
 * - Rich analytical replies keep `summary`, `sections`, and `structuredCard` cleanly structured on
 *   native `MessageEvent` fields (with optional short `ack` bubble before and `followup` + chips attached).
 */
export function buildReplyEvents(
  reply: RichReply,
  opts: BuildReplyEventsOptions = {},
): Omit<MessageEvent, 'seq' | 'at'>[] {
  const base = {
    type: 'message' as const,
    role: 'assistant' as const,
    author: { id: 'latte', name: 'Latte' },
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.devSession ? { devSession: opts.devSession } : {}),
    ...(opts.workId ? { workId: opts.workId } : {}),
    ...(opts.channel ? { channel: opts.channel } : {}),
    ...(opts.links?.length ? { links: opts.links } : {}),
    ...(opts.proactive ? { proactive: true } : {}),
  };

  const summary = redactSecrets(reply.summary.trim());
  const sections = sanitizeSections(reply.sections);
  const structuredCard = sanitizeCard(reply.card);
  const followup = reply.followup ? redactSecrets(reply.followup.trim()) : '';
  const extras = (opts.extraLines ?? [])
    .map((l) => redactSecrets(l.trim()))
    .filter(Boolean)
    .join('\n');
  const choices = cleanChoices(reply.choices);
  const nextActions = cleanNextActions(reply.nextActions);

  if (isSimpleReply(reply)) {
    const bodyParts = [summary];
    if (sections?.length) {
      bodyParts.push(...sections.map((s) => `**${s.heading}**\n${s.body}`));
    }
    if (extras) bodyParts.push(extras);
    if (followup) bodyParts.push(followup);
    return [
      {
        ...base,
        text: bodyParts.join('\n\n').trim(),
        ...(choices ? { choices } : {}),
        ...(nextActions ? { nextActions } : {}),
      },
    ];
  }

  const out: Omit<MessageEvent, 'seq' | 'at'>[] = [];

  if (reply.ack?.trim()) {
    out.push({
      ...base,
      text: redactSecrets(reply.ack.trim()),
    });
  }

  const mainParts = [summary];
  if (extras) mainParts.push(extras);
  const mainText = mainParts.filter(Boolean).join('\n\n').trim();

  let fallbackText: string | undefined;
  if (sections?.length || structuredCard) {
    const fallbackParts = [summary];
    if (sections?.length) {
      fallbackParts.push(...sections.map((s) => `**${s.heading}**\n${s.body}`));
    }
    if (structuredCard) {
      const itemsText = structuredCard.items
        .map((it) => `- ${it.date ? `${it.date} ` : ''}**${it.label}**${it.detail ? `: ${it.detail}` : ''}`)
        .join('\n');
      fallbackParts.push(`**${structuredCard.title}**\n${itemsText}`);
    }
    if (extras) fallbackParts.push(extras);
    fallbackText = fallbackParts.filter(Boolean).join('\n\n').trim();
  }

  const hasFollowup = Boolean(followup);

  out.push({
    ...base,
    text: mainText,
    ...(fallbackText ? { fallbackText } : {}),
    ...(sections ? { sections } : {}),
    ...(structuredCard ? { structuredCard } : {}),
    ...(!hasFollowup && choices ? { choices } : {}),
    ...(!hasFollowup && nextActions ? { nextActions } : {}),
  });

  if (hasFollowup) {
    out.push({
      ...base,
      text: followup,
      ...(choices ? { choices } : {}),
      ...(nextActions ? { nextActions } : {}),
    });
  }

  return out;
}

/**
 * Formats a `RichReply` into concise plain text for conversation history / LLM context.
 */
export function formatPlainReply(reply: RichReply, extras: string[] = []): string {
  const parts: string[] = [];
  if (reply.ack?.trim()) parts.push(reply.ack.trim());
  parts.push(reply.summary.trim());
  for (const s of reply.sections ?? []) {
    parts.push(`${s.heading}\n${s.body}`);
  }
  if (reply.card) {
    parts.push(
      `[${reply.card.title}]\n` +
        reply.card.items
          .map((it) => `- ${it.date ? `${it.date} ` : ''}${it.label}${it.detail ? `: ${it.detail}` : ''}`)
          .join('\n'),
    );
  }
  for (const e of extras) {
    if (e.trim()) parts.push(e.trim());
  }
  if (reply.followup?.trim()) parts.push(reply.followup.trim());
  return redactSecrets(parts.join('\n\n')).slice(0, 4000);
}

/** Helper to attach `nextActions` chips cleanly to the last emitted event if needed. */
export function attachNextActions(events: NewAppEvent[], actions: string[]): NewAppEvent[] {
  const clean = cleanNextActions(actions);
  if (!clean || !events.length) return events;
  const last = events[events.length - 1]!;
  if (last.type !== 'message' && last.type !== 'notice') return events;
  return [...events.slice(0, -1), { ...last, nextActions: clean }];
}
