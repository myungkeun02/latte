/**
 * Dev-Only Proactive Engine for @ax-devstudio/latte.
 * Implements pure `planFlush()` scheduling (hourly/daily caps, minGapMs, ownerBusyMs,
 * quiet hours, stale drop), text-similarity repeat guard, and bridge/work event handlers.
 */

import crypto from 'node:crypto';
import type { DevStudioBridge, DevSummaryEvent } from './bridge.js';
import type { DevWorkTransitionEvent } from './dev-work.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import type { CardEvent, NoticeEvent, ProactiveQueueItem } from './types.js';

export interface ProactiveRules {
  perHour: number;
  perDay: number;
  minGapMs: number;
  ownerBusyMs: number;
  maxAgeMs: number;
  kindMaxAgeMs: Record<string, number>;
  topicCooldownMs: number;
  quietStartHour: number;
  quietEndHour: number;
  tzOffsetMinutes?: number;
}

export const DEFAULT_PROACTIVE_RULES: ProactiveRules = {
  perHour: 4,
  perDay: 18,
  minGapMs: 2 * 60_000,
  ownerBusyMs: 3 * 60_000,
  maxAgeMs: 12 * 3_600_000,
  kindMaxAgeMs: {
    'usage.warn': 3 * 3_600_000, 'ci.failed': 6 * 3_600_000, 'pr.ready': 12 * 3_600_000,
    'work.done': 12 * 3_600_000, 'attention.waiting': 6 * 3_600_000,
  },
  topicCooldownMs: 6 * 3_600_000,
  quietStartHour: 1,
  quietEndHour: 8,
};

export interface PendingProactiveRow { key: string; kind: string; urgent: boolean; createdAt: Date; notBefore?: Date | null }

export function localHourOf(now: Date, tzOffsetMinutes?: number): number {
  return tzOffsetMinutes !== undefined ? new Date(now.getTime() + tzOffsetMinutes * 60_000).getUTCHours() : now.getHours();
}

export function isQuietHours(
  now: Date,
  rules: Pick<ProactiveRules, 'quietStartHour' | 'quietEndHour' | 'tzOffsetMinutes'> = DEFAULT_PROACTIVE_RULES,
): boolean {
  const { quietStartHour: s, quietEndHour: e, tzOffsetMinutes } = rules;
  if (s === e) return false;
  const h = localHourOf(now, tzOffsetMinutes);
  return s < e ? h >= s && h < e : h >= s || h < e;
}

export function planFlush(
  pending: PendingProactiveRow[],
  sentAt: Date[],
  now: Date,
  rules: ProactiveRules = DEFAULT_PROACTIVE_RULES,
  ownerLastAt: Date | null = null,
  sentToday = 0,
): { send: string[]; drop: string[] } {
  const send: string[] = [];
  const drop: string[] = [];
  const t = now.getTime();
  const quiet = isQuietHours(now, rules) || Boolean(ownerLastAt && t - ownerLastAt.getTime() < rules.ownerBusyMs);
  const sentLastHour = sentAt.filter((d) => t - d.getTime() < 3_600_000).length;
  const lastSentMs = sentAt.length ? Math.max(...sentAt.map((d) => d.getTime())) : 0;
  let nonUrgentBudget =
    sentLastHour < rules.perHour && (lastSentMs === 0 || t - lastSentMs >= rules.minGapMs) && sentToday < rules.perDay ? 1 : 0;

  const dueOf = (p: PendingProactiveRow) => (p.notBefore ?? p.createdAt).getTime();
  for (const p of [...pending].sort((a, b) => dueOf(a) - dueOf(b))) {
    const dueMs = dueOf(p);
    if (dueMs > t) continue;
    if (t - dueMs > (rules.kindMaxAgeMs[p.kind] ?? rules.maxAgeMs)) { drop.push(p.key); continue; }
    if (p.urgent) send.push(p.key);
    else if (!quiet && nonUrgentBudget > 0) { send.push(p.key); nonUrgentBudget--; }
  }
  return { send, drop };
}

export function normalizeForRepeat(s: string): string {
  return s
    .normalize('NFC').toLowerCase()
    .replace(/[*_`~>#|]/g, '')
    .replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')
    .replace(/[.,!?…·:;"'()[\]{}\-–—/\\]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  const c = s.replace(/\s/g, '');
  for (let i = 0; i < c.length - 1; i++) {
    const g = c.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

export function similarity(a: string, b: string): number {
  const [x, y] = [normalizeForRepeat(a), normalizeForRepeat(b)];
  if (!x || !y) return 0;
  if (x === y) return 1;
  const [A, B] = [bigrams(x), bigrams(y)];
  let total = 0;
  let common = 0;
  for (const n of A.values()) total += n;
  for (const n of B.values()) total += n;
  for (const [g, n] of A) common += Math.min(n, B.get(g) ?? 0);
  return total ? (2 * common) / total : 0;
}

export const REPEAT_THRESHOLD = 0.9;

export function repeatOf(text: string, recent: string[], threshold = REPEAT_THRESHOLD): string | null {
  if (normalizeForRepeat(text).replace(/\s/g, '').length < 12) return null;
  return recent.find((r) => similarity(text, r) >= threshold) ?? null;
}

export function compactHistory<T extends { role: string; text: string; proactive?: boolean }>(history: T[], keepProactive = 2): T[] {
  let proactiveLeft = keepProactive;
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i]!;
    if (h.role === 'assistant') {
      if (h.proactive) { if (proactiveLeft <= 0) continue; proactiveLeft--; }
      const norm = normalizeForRepeat(h.text);
      if (norm && seen.has(norm)) continue;
      if (norm) seen.add(norm);
    }
    out.push(h);
  }
  return out.reverse();
}

export interface EnqueueProactiveInput {
  key: string;
  kind: string;
  topic?: string;
  urgent?: boolean;
  text: string;
  nextActions?: string[];
  devSession?: string;
  workId?: string;
  level?: 'info' | 'warn' | 'error';
  pushTitle?: string;
  notBefore?: Date;
  cooldownMs?: number;
  createPrCard?: { prUrl: string; prNumber: number; title: string; project?: string };
}

export interface ProactiveEngineOptions {
  store: LatteStore;
  bridge: DevStudioBridge;
  rules?: Partial<ProactiveRules>;
  now?: () => Date;
  flushIntervalMs?: number;
  usageCheckIntervalMs?: number;
  usageWarnPct?: number;
}

export class ProactiveEngine {
  private readonly store: LatteStore;
  private readonly bridge: DevStudioBridge;
  private readonly rules: ProactiveRules;
  private readonly nowFn: () => Date;
  private readonly flushIntervalMs: number;
  private readonly usageCheckIntervalMs: number;
  private readonly usageWarnPct: number;
  private unsubSummary: (() => void) | null = null;
  private readonly timers: ReturnType<typeof setInterval>[] = [];

  constructor(opts: ProactiveEngineOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.rules = { ...DEFAULT_PROACTIVE_RULES, ...opts.rules, kindMaxAgeMs: { ...DEFAULT_PROACTIVE_RULES.kindMaxAgeMs, ...opts.rules?.kindMaxAgeMs } };
    this.nowFn = opts.now ?? (() => new Date());
    this.flushIntervalMs = opts.flushIntervalMs ?? 30_000;
    this.usageCheckIntervalMs = opts.usageCheckIntervalMs ?? 5 * 60_000;
    this.usageWarnPct = opts.usageWarnPct ?? 85;
  }

  start(): void {
    this.unsubSummary ??= this.bridge.subscribeSummaries((ev) => { this.onBridgeSummary(ev); });
    if (this.timers.length === 0) {
      for (const [ms, fn] of [
        [this.flushIntervalMs, () => { this.flush(); }],
        [this.usageCheckIntervalMs, () => { void this.checkUsageWarnings().catch(() => undefined); }],
      ] as const) {
        if (ms <= 0) continue;
        const t = setInterval(fn, ms);
        t.unref?.();
        this.timers.push(t);
      }
    }
  }

  stop(): void {
    this.unsubSummary?.();
    this.unsubSummary = null;
    while (this.timers.length) clearInterval(this.timers.pop()!);
  }

  enqueue(input: EnqueueProactiveInput): boolean {
    const now = this.nowFn();
    const cleanText = redactSecrets(input.text.trim());
    if (!cleanText) return false;

    if (input.topic && !input.urgent) {
      const sinceIso = new Date(now.getTime() - (input.cooldownMs ?? this.rules.topicCooldownMs)).toISOString();
      if (this.store.hasRecentProactiveTopic(input.topic, sinceIso)) {
        this.store.enqueueProactive({
          key: input.key, kind: input.kind, topic: input.topic, urgent: false,
          text: cleanText, status: 'dropped', reason: 'topic-cooldown', createdAt: now.toISOString(),
        });
        return false;
      }
    }

    const actions = (input.nextActions ?? []).map((a) => redactSecrets(a.trim()).slice(0, 50)).filter(Boolean).slice(0, 4);
    return this.store.enqueueProactive({
      key: input.key, kind: input.kind, topic: input.topic, urgent: Boolean(input.urgent), text: cleanText,
      nextActions: actions.length ? actions : undefined, devSession: input.devSession, workId: input.workId,
      prCard: input.createPrCard, level: input.level, pushTitle: input.pushTitle,
      createdAt: now.toISOString(), notBefore: input.notBefore?.toISOString(),
    });
  }

  onBridgeSummary(ev: DevSummaryEvent): boolean {
    const tsBucket = ev.at.slice(0, 16);
    const sid = ev.sessionId ?? ev.summary?.id;
    switch (ev.type) {
      case 'pr_ready':
        if (!ev.pr) return false;
        return this.enqueue({
          key: `pr_ready:${ev.pr.repo}#${ev.pr.number}`, kind: 'pr.ready', topic: `pr:${ev.pr.repo}#${ev.pr.number}`, urgent: false,
          text: `PR #${ev.pr.number} (${ev.pr.repo}) is ready for merge — CI: ${ev.pr.ciStatus}, branch \`${ev.pr.branch}\`: ${ev.pr.title}`,
          nextActions: [`Merge PR #${ev.pr.number}`, `Inspect PR #${ev.pr.number}`],
          devSession: ev.sessionId ?? ev.pr.sessionId, level: 'info', pushTitle: `PR #${ev.pr.number} ready`,
          createPrCard: { prUrl: ev.pr.url, prNumber: ev.pr.number, title: ev.pr.title, project: ev.project ?? ev.pr.project },
        });
      case 'ci_failed': {
        const label = ev.pr ? `PR #${ev.pr.number} (${ev.pr.repo})` : ev.project ?? ev.sessionId ?? 'session';
        const ref = ev.pr ? `${ev.pr.repo}#${ev.pr.number}` : ev.sessionId ?? ev.project ?? 'ci';
        return this.enqueue({
          key: `ci_failed:${ev.pr ? `${ev.pr.repo}#${ev.pr.number}` : ev.sessionId ?? 'unknown'}:${tsBucket}`,
          kind: 'ci.failed', topic: `ci:${ref}`, urgent: Boolean(ev.urgent),
          text: `CI failed on ${label}: ${ev.message ?? 'checks failed'}.`,
          nextActions: ev.sessionId ? [`Inspect session ${ev.sessionId}`, `Steer fix on ${ev.sessionId}`] : ['Check open PRs', 'Check status'],
          devSession: ev.sessionId ?? ev.pr?.sessionId, level: 'error', pushTitle: `CI failed · ${label}`,
        });
      }
      case 'attention_added': {
        if (!ev.attention) return false;
        const att = ev.attention;
        const urgent = att.urgent ?? (att.kind === 'permission' || att.kind === 'owner_ask' || att.kind === 'blocker');
        return this.enqueue({
          key: `attention:${att.id}`, kind: 'attention.waiting', topic: `attention:${att.sessionId ?? att.id}`, urgent,
          text: `Action needed (${att.kind}): ${att.title} — ${att.detail}`,
          nextActions: att.sessionId ? [`Resolve attention ${att.id}`, `Inspect session ${att.sessionId}`] : [`Resolve attention ${att.id}`],
          devSession: att.sessionId ?? ev.sessionId, level: urgent ? 'warn' : 'info', pushTitle: att.title,
        });
      }
      case 'usage_warning':
        return this.enqueue({
          key: `usage_warn:${tsBucket}`, kind: 'usage.warn', topic: 'usage:limit', urgent: Boolean(ev.urgent),
          text: ev.message ?? 'Model usage is approaching rate limits.',
          nextActions: ['Check usage breakdown', 'List active sessions'], level: 'warn', pushTitle: 'Usage limit warning',
        });
      case 'session_completed':
      case 'session_failed': {
        const failed = ev.type === 'session_failed';
        return this.enqueue({
          key: `${failed ? 'session_failed' : 'session_done'}:${sid ?? tsBucket}`,
          kind: failed ? 'work.failed' : 'work.done', topic: sid ? `session:${sid}` : undefined, urgent: failed,
          text: `Session \`${sid ?? 'dev'}\` ${failed ? 'failed' : 'completed'}: ${ev.message ?? ev.summary?.summary ?? (failed ? 'unexpected error' : 'ready for review')}.`,
          nextActions: sid ? [`Inspect session ${sid}`, failed ? 'Check status' : 'Check open PRs'] : ['Check status'],
          devSession: sid, level: failed ? 'error' : 'info', pushTitle: failed ? 'Session failed' : 'Session completed',
        });
      }
      default:
        return false;
    }
  }

  onWorkTransition(ev: DevWorkTransitionEvent): boolean {
    const { work: w, phase, detail, prUrl } = ev;
    const base = { devSession: w.sessionId, workId: w.id };
    const byPhase: Partial<Record<typeof phase, EnqueueProactiveInput>> = {
      waiting_owner: {
        ...base, key: `work:${w.id}:waiting_owner`, kind: 'pr.ready', topic: `work:${w.id}`, urgent: false,
        text: `[${w.project}] "${w.title}" opened a PR and is waiting for your merge decision${prUrl ? `: ${prUrl}` : ''}.`,
        nextActions: [`Merge PR for ${w.project}`, `Inspect session ${w.sessionId}`], level: 'info', pushTitle: `PR ready · ${w.project}`,
      },
      needs_owner: {
        ...base, key: `work:${w.id}:needs_owner:${w.updatedAt.slice(0, 16)}`, kind: 'attention.waiting', topic: `work:${w.id}:needs_owner`, urgent: true,
        text: `[${w.project}] "${w.title}" needs your input: ${detail}`,
        nextActions: [`Inspect session ${w.sessionId}`, `Stop ${w.id}`], level: 'warn', pushTitle: `Input needed · ${w.project}`,
      },
      done: {
        ...base, key: `work:${w.id}:done`, kind: 'work.done', topic: `work:${w.id}:done`, urgent: false,
        text: `[${w.project}] "${w.title}" finished: ${detail}${prUrl ? ` (${prUrl})` : ''}`,
        nextActions: [`Inspect session ${w.sessionId}`, 'Check status'], level: 'info', pushTitle: `Done · ${w.project}`,
      },
      failed: {
        ...base, key: `work:${w.id}:failed`, kind: 'work.failed', topic: `work:${w.id}:failed`, urgent: true,
        text: `[${w.project}] "${w.title}" failed: ${detail}`,
        nextActions: [`Inspect session ${w.sessionId}`, `Retry ${w.project}`], level: 'error', pushTitle: `Failed · ${w.project}`,
      },
    };
    const spec = byPhase[phase];
    return spec ? this.enqueue(spec) : false;
  }

  async checkUsageWarnings(): Promise<number> {
    const snap = await this.bridge.getUsage('5h').catch(() => null);
    if (!snap) return 0;
    let added = 0;
    const hourKey = this.nowFn().toISOString().slice(0, 13);
    for (const p of snap.providers) {
      if ((p.fiveHourPct ?? 0) < this.usageWarnPct && (p.sevenDayPct ?? 0) < this.usageWarnPct && !p.anomaly) continue;
      const parts = [p.fiveHourPct !== undefined ? `5h ${p.fiveHourPct}%` : '', p.sevenDayPct !== undefined ? `7d ${p.sevenDayPct}%` : '', p.anomaly ?? ''].filter(Boolean);
      if (this.enqueue({
        key: `usage:${p.provider}:${hourKey}`, kind: 'usage.warn', topic: `usage:${p.provider}`,
        urgent: (p.fiveHourPct ?? 0) >= 95 || (p.sevenDayPct ?? 0) >= 95,
        text: `Usage alert for ${p.provider}: ${parts.join(', ')}.`,
        nextActions: ['Show usage details', 'Pause background sessions'], level: 'warn', pushTitle: `Usage alert · ${p.provider}`,
      })) added++;
    }
    return added;
  }

  flush(nowOverride?: Date): NoticeEvent[] {
    const now = nowOverride ?? this.nowFn();
    const pending = this.store.listPendingProactive(50);
    if (!pending.length) return [];

    const sentAt = this.store.getProactiveSentTimestamps(new Date(now.getTime() - 3_600_000).toISOString());
    const sentToday = this.store.countNonUrgentProactiveSentSince(startOfLocalDay(now, this.rules.tzOffsetMinutes).toISOString());
    const rows = pending.map((p) => ({ key: p.key, kind: p.kind, urgent: p.urgent, createdAt: new Date(p.createdAt), notBefore: p.notBefore ? new Date(p.notBefore) : null }));
    const plan = planFlush(rows, sentAt, now, this.rules, this.store.getLastOwnerMessageAt(), sentToday);
    for (const dropKey of plan.drop) this.store.markProactiveDropped(dropKey, 'stale');
    if (!plan.send.length) return [];

    const recentTexts = this.store.getRecentAssistantTexts(new Date(now.getTime() - 24 * 3_600_000).toISOString(), 12);
    const byKey = new Map<string, ProactiveQueueItem>(pending.map((p) => [p.key, p]));
    const emitted: NoticeEvent[] = [];

    for (const key of plan.send) {
      const item = byKey.get(key);
      if (!item) continue;
      if (!item.urgent && repeatOf(item.text, recentTexts)) { this.store.markProactiveDropped(key, 'repeat'); continue; }

      if (item.prCard) {
        this.store.appendEvent({
          type: 'card',
          cardId: `card_pr_${item.prCard.prNumber}_${crypto.randomBytes(3).toString('hex')}`,
          cardKind: 'pr_merge',
          summary: redactSecrets(`PR #${item.prCard.prNumber} ready for merge: ${item.prCard.title}`),
          effects: ['merge'],
          effectLabels: ['Merge pull request'],
          expiresAt: new Date(now.getTime() + 48 * 3_600_000).toISOString(),
          options: [{ id: 'merge', label: `Merge PR #${item.prCard.prNumber}`, tone: 'primary' }, { id: 'hold', label: 'Hold / Request Changes', tone: 'neutral' }],
          freeText: true, devSession: item.devSession, workId: item.workId, prUrl: item.prCard.prUrl, proactive: true, kind: 'pr.ready',
        }, now) as CardEvent;
      }

      const ev = this.store.appendEvent({
        type: 'notice', text: item.text, level: item.level ?? 'info', nextActions: item.nextActions,
        devSession: item.devSession, workId: item.workId, proactive: true, kind: item.kind,
        urgent: item.urgent || undefined, pushTitle: item.pushTitle, author: { id: 'latte', name: 'Latte' },
      }, now) as NoticeEvent;
      this.store.markProactiveSent(key, now);
      recentTexts.unshift(item.text);
      emitted.push(ev);
    }
    return emitted;
  }
}

function startOfLocalDay(now: Date, tzOffsetMinutes?: number): Date {
  if (tzOffsetMinutes !== undefined) {
    const s = new Date(now.getTime() + tzOffsetMinutes * 60_000);
    return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) - tzOffsetMinutes * 60_000);
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}
