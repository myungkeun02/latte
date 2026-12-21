/**
 * Native AppEvent Reply Choreography for Dev Latte.
 * Emits native `AppEvent` shapes directly (short single bubble or structured sections/card/followup).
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
    .array(z.object({ heading: z.string().min(1).max(80), body: z.string().min(1).max(2000) }))
    .max(4)
    .optional()
    .default([]),
  card: StructuredCardSchema.nullable().optional(),
  followup: z.string().max(300).nullable().optional(),
  choices: z
    .array(z.object({ id: z.string().min(1).max(64), label: z.string().min(1).max(60) }))
    .max(5)
    .optional()
    .default([]),
  nextActions: z.array(z.string().min(1).max(50)).max(4).optional().default([]),
});

export type RichReply = z.infer<typeof RichReplySchema>;
export const SHORT_REPLY_CHARS = 260;

export interface BuildReplyEventsOptions {
  model?: string;
  devSession?: string;
  workId?: string;
  channel?: string;
  links?: Link[];
  extraLines?: string[];
  proactive?: boolean;
}

export function isSimpleReply(r: RichReply): boolean {
  if (r.card) return false;
  if (!r.sections?.length) return true;
  const sectionsLen = r.sections.reduce((sum, s) => sum + s.heading.length + s.body.length, 0);
  return r.summary.length + sectionsLen < SHORT_REPLY_CHARS;
}

function cleanChoices(choices?: Choice[]): Choice[] | undefined {
  const list = (choices ?? [])
    .map((c) => ({ id: c.id.trim(), label: redactSecrets(c.label.trim()).slice(0, 60) }))
    .filter((c) => c.id && c.label)
    .slice(0, 5);
  return list.length ? list : undefined;
}

function cleanNextActions(actions?: string[]): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of actions ?? []) {
    const clean = redactSecrets(a.trim()).slice(0, 50);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 4) break;
  }
  return out.length ? out : undefined;
}

function formatCardText(card: StructuredCard, bold: boolean): string {
  const items = card.items
    .map((it) => `- ${it.date ? `${it.date} ` : ''}${bold ? `**${it.label}**` : it.label}${it.detail ? `: ${it.detail}` : ''}`)
    .join('\n');
  return `${bold ? `**${card.title}**` : `[${card.title}]`}\n${items}`;
}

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
  const sections: RichSection[] | undefined = reply.sections?.length
    ? reply.sections
        .map((s) => ({ heading: redactSecrets(s.heading.trim()), body: redactSecrets(s.body.trim()) }))
        .filter((s) => s.heading && s.body)
    : undefined;
  const cleanSections = sections?.length ? sections : undefined;
  const structuredCard: StructuredCard | undefined = reply.card
    ? {
        kind: reply.card.kind,
        title: redactSecrets(reply.card.title.trim()),
        items: reply.card.items.map((it) => ({
          label: redactSecrets(it.label.trim()),
          detail: redactSecrets(it.detail.trim()),
          date: it.date ?? undefined,
        })),
      }
    : undefined;
  const followup = reply.followup ? redactSecrets(reply.followup.trim()) : '';
  const extras = (opts.extraLines ?? []).map((l) => redactSecrets(l.trim())).filter(Boolean).join('\n');
  const choices = cleanChoices(reply.choices);
  const nextActions = cleanNextActions(reply.nextActions);
  const chipFields = { ...(choices ? { choices } : {}), ...(nextActions ? { nextActions } : {}) };

  if (isSimpleReply(reply)) {
    const body = [
      summary,
      ...(cleanSections ?? []).map((s) => `**${s.heading}**\n${s.body}`),
      extras,
      followup,
    ].filter(Boolean).join('\n\n').trim();
    return [{ ...base, text: body, ...chipFields }];
  }

  const out: Omit<MessageEvent, 'seq' | 'at'>[] = [];
  if (reply.ack?.trim()) out.push({ ...base, text: redactSecrets(reply.ack.trim()) });

  const fallbackText =
    cleanSections || structuredCard
      ? [
          summary,
          ...(cleanSections ?? []).map((s) => `**${s.heading}**\n${s.body}`),
          ...(structuredCard ? [formatCardText(structuredCard, true)] : []),
          extras,
        ].filter(Boolean).join('\n\n').trim()
      : undefined;

  out.push({
    ...base,
    text: [summary, extras].filter(Boolean).join('\n\n').trim(),
    ...(fallbackText ? { fallbackText } : {}),
    ...(cleanSections ? { sections: cleanSections } : {}),
    ...(structuredCard ? { structuredCard } : {}),
    ...(!followup ? chipFields : {}),
  });

  if (followup) out.push({ ...base, text: followup, ...chipFields });
  return out;
}

export function formatPlainReply(reply: RichReply, extras: string[] = []): string {
  const parts = [
    reply.ack?.trim(),
    reply.summary.trim(),
    ...(reply.sections ?? []).map((s) => `${s.heading}\n${s.body}`),
    reply.card ? formatCardText(reply.card, false) : '',
    ...extras.map((e) => e.trim()),
    reply.followup?.trim(),
  ].filter(Boolean);
  return redactSecrets(parts.join('\n\n')).slice(0, 4000);
}

export function attachNextActions(events: NewAppEvent[], actions: string[]): NewAppEvent[] {
  const clean = cleanNextActions(actions);
  const last = events.at(-1);
  if (!clean || !last || (last.type !== 'message' && last.type !== 'notice')) return events;
  return [...events.slice(0, -1), { ...last, nextActions: clean }];
}
