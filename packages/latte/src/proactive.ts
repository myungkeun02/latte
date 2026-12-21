/**
 * Dev-Only Proactive Engine for @ax-devstudio/latte.
 *
 * Pure `planFlush()` scheduling algorithm for Dev-Latte proactive reporting:
 *   - Hourly cap: `perHour: 4`
 *   - Daily cap: `perDay: 18`
 *   - Minimum gap between proactive messages: `minGapMs: 2m`
 *   - Active chat guard: `ownerBusyMs: 3m` (never interrupts active developer conversation)
 *   - Configurable quiet hours (default 01:00–08:00 local, bypassed for `urgent: true` items)
 *   - Stale age dropping + topic cooldown + text-similarity repeat guard
 *
 * Subscribes to `DevStudioBridge.subscribeSummaries` and `DevWorkTracker` transitions to
 * proactively report PRs ready for merge, CI failures, permission/ask waiting, usage-limit
 * warnings, and long-running task completions with actionable `nextActions[]` tap chips.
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
  /** Start hour (0..23) in local time for quiet hours (inclusive). Default: 1 (01:00). */
  quietStartHour: number;
  /** End hour (0..23) in local time for quiet hours (exclusive). Default: 8 (08:00). */
  quietEndHour: number;
  /** Optional UTC offset in minutes (defaults to host local timezone when omitted). */
  tzOffsetMinutes?: number;
}

export const DEFAULT_PROACTIVE_RULES: ProactiveRules = {
  perHour: 4,
  perDay: 18,
  minGapMs: 2 * 60_000,
  ownerBusyMs: 3 * 60_000,
  maxAgeMs: 12 * 3_600_000,
  kindMaxAgeMs: {
    'usage.warn': 3 * 3_600_000,
    'ci.failed': 6 * 3_600_000,
    'pr.ready': 12 * 3_600_000,
    'work.done': 12 * 3_600_000,
    'attention.waiting': 6 * 3_600_000,
  },
  topicCooldownMs: 6 * 3_600_000,
  quietStartHour: 1,
  quietEndHour: 8,
};

export interface PendingProactiveRow {
  key: string;
  kind: string;
  urgent: boolean;
  createdAt: Date;
  notBefore?: Date | null;
}

/** Returns local hour (0..23) for `now`, using `tzOffsetMinutes` if configured or local clock. */
export function localHourOf(now: Date, tzOffsetMinutes?: number): number {
  if (tzOffsetMinutes !== undefined) {
    const shifted = new Date(now.getTime() + tzOffsetMinutes * 60_000);
    return shifted.getUTCHours();
  }
  return now.getHours();
}

/** Returns true when `now` falls inside configured quiet hours (default 01:00–08:00). */
export function isQuietHours(
  now: Date,
  rules: Pick<ProactiveRules, 'quietStartHour' | 'quietEndHour' | 'tzOffsetMinutes'> = DEFAULT_PROACTIVE_RULES,
): boolean {
  const { quietStartHour, quietEndHour, tzOffsetMinutes } = rules;
  if (quietStartHour === quietEndHour) return false;
  const h = localHourOf(now, tzOffsetMinutes);
  if (quietStartHour < quietEndHour) {
    return h >= quietStartHour && h < quietEndHour;
  }
  // Wraps midnight (e.g. 23:00–07:00)
  return h >= quietStartHour || h < quietEndHour;
}

/**
 * Pure proactive scheduling decision.
 *
 * Returns keys to `send` right now and keys to `drop` (expired/stale).
 * At most ONE non-urgent item is sent per flush tick; urgent items bypass quiet hours,
 * active-chat wait, and hourly/daily caps (while still dropping if stale past `kindMaxAgeMs`).
 */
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
  const ownerBusy = Boolean(ownerLastAt && t - ownerLastAt.getTime() < rules.ownerBusyMs);
  const quiet = isQuietHours(now, rules) || ownerBusy;

  const sentLastHour = sentAt.filter((d) => t - d.getTime() < 3_600_000).length;
  const lastSentMs = sentAt.length ? Math.max(...sentAt.map((d) => d.getTime())) : 0;
  const gapOk = lastSentMs === 0 || t - lastSentMs >= rules.minGapMs;

  let nonUrgentBudget =
    sentLastHour < rules.perHour && gapOk && sentToday < rules.perDay ? 1 : 0;

  const dueOf = (p: PendingProactiveRow) => (p.notBefore ?? p.createdAt).getTime();
  const ordered = [...pending].sort((a, b) => dueOf(a) - dueOf(b));

  for (const p of ordered) {
    const dueMs = dueOf(p);
    if (dueMs > t) continue; // scheduled for the future

    const age = t - dueMs;
    const maxAge = rules.kindMaxAgeMs[p.kind] ?? rules.maxAgeMs;
    if (age > maxAge) {
      drop.push(p.key);
      continue;
    }

    if (p.urgent) {
      send.push(p.key);
      continue;
    }

    if (quiet || nonUrgentBudget <= 0) continue;
    send.push(p.key);
    nonUrgentBudget--;
  }

  return { send, drop };
}

/* -------------------------------------------------------------------------- */
/*  Text-Similarity Repeat Guard & History Compaction                          */
/* -------------------------------------------------------------------------- */

export function normalizeForRepeat(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[*_`~>#|]/g, '')
    .replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')
    .replace(/[.,!?…·:;"'()[\]{}\-–—/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  const compact = s.replace(/\s/g, '');
  for (let i = 0; i < compact.length - 1; i++) {
    const g = compact.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Dice coefficient over character bigrams (0..1) on normalized text. */
export function similarity(a: string, b: string): number {
  const x = normalizeForRepeat(a);
  const y = normalizeForRepeat(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x);
  const B = bigrams(y);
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

/**
 * Compacts model-facing history by capping repeated proactive notices and dropping
 * identical duplicate assistant turns.
 */
export function compactHistory<T extends { role: string; text: string; proactive?: boolean }>(
  history: T[],
  keepProactive = 2,
): T[] {
  let proactiveLeft = keepProactive;
  const laterAssistant: string[] = [];
  const out: T[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i]!;
    if (h.role === 'assistant') {
      if (h.proactive) {
        if (proactiveLeft <= 0) continue;
        proactiveLeft--;
      }
      const norm = normalizeForRepeat(h.text);
      if (norm && laterAssistant.includes(norm)) continue;
      laterAssistant.push(norm);
    }
    out.push(h);
  }
  return out.reverse();
}

/* -------------------------------------------------------------------------- */
/*  ProactiveEngine                                                            */
/* -------------------------------------------------------------------------- */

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
  /** Optional interactive decision card to emit alongside/as this proactive item. */
  createPrCard?: { prUrl: string; prNumber: number; title: string; project?: string };
}

export interface ProactiveEngineOptions {
  store: LatteStore;
  bridge: DevStudioBridge;
  rules?: Partial<ProactiveRules>;
  now?: () => Date;
  /** Optional flush interval in milliseconds when `start()` is called (default: 30_000). */
  flushIntervalMs?: number;
  /** Periodic usage-limit check interval in milliseconds when `start()` is called (default: 5 min; 0 disables). */
  usageCheckIntervalMs?: number;
  /** Usage percentage threshold for automatic rate-limit warnings (default: 85). */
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
  private timer: ReturnType<typeof setInterval> | null = null;
  private usageTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: ProactiveEngineOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.rules = {
      ...DEFAULT_PROACTIVE_RULES,
      ...(opts.rules ?? {}),
      kindMaxAgeMs: {
        ...DEFAULT_PROACTIVE_RULES.kindMaxAgeMs,
        ...(opts.rules?.kindMaxAgeMs ?? {}),
      },
    };
    this.nowFn = opts.now ?? (() => new Date());
    this.flushIntervalMs = opts.flushIntervalMs ?? 30_000;
    this.usageCheckIntervalMs = opts.usageCheckIntervalMs ?? 5 * 60_000;
    this.usageWarnPct = opts.usageWarnPct ?? 85;
  }

  start(): void {
    if (!this.unsubSummary) {
      this.unsubSummary = this.bridge.subscribeSummaries((ev) => {
        this.onBridgeSummary(ev);
      });
    }
    if (!this.timer && this.flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        this.flush();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
    if (!this.usageTimer && this.usageCheckIntervalMs > 0) {
      this.usageTimer = setInterval(() => {
        void this.checkUsageWarnings().catch(() => undefined);
      }, this.usageCheckIntervalMs);
      this.usageTimer.unref?.();
    }
  }

  stop(): void {
    if (this.unsubSummary) {
      this.unsubSummary();
      this.unsubSummary = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
  }

  /** Enqueues a proactive dev notification if not duplicated by key or topic cooldown. */
  enqueue(input: EnqueueProactiveInput): boolean {
    const now = this.nowFn();
    const cleanText = redactSecrets(input.text.trim());
    if (!cleanText) return false;

    if (input.topic && !input.urgent) {
      const cooldown = input.cooldownMs ?? this.rules.topicCooldownMs;
      const sinceIso = new Date(now.getTime() - cooldown).toISOString();
      if (this.store.hasRecentProactiveTopic(input.topic, sinceIso)) {
        this.store.enqueueProactive({
          key: input.key,
          kind: input.kind,
          topic: input.topic,
          urgent: Boolean(input.urgent),
          text: cleanText,
          status: 'dropped',
          reason: 'topic-cooldown',
          createdAt: now.toISOString(),
        });
        return false;
      }
    }

    const actions = (input.nextActions ?? [])
      .map((a) => redactSecrets(a.trim()).slice(0, 50))
      .filter(Boolean)
      .slice(0, 4);

    // Defer PR CardEvent creation until flush() approves delivery (respecting dedup, quiet hours & repeat guard).
    return this.store.enqueueProactive({
      key: input.key,
      kind: input.kind,
      topic: input.topic,
      urgent: Boolean(input.urgent),
      text: cleanText,
      nextActions: actions.length ? actions : undefined,
      devSession: input.devSession,
      workId: input.workId,
      prCard: input.createPrCard,
      level: input.level,
      pushTitle: input.pushTitle,
      createdAt: now.toISOString(),
      notBefore: input.notBefore?.toISOString(),
    });
  }

  /** Handles live `DevSummaryEvent`s from `DevStudioBridge`. */
  onBridgeSummary(ev: DevSummaryEvent): boolean {
    const tsBucket = ev.at.slice(0, 16); // minute-level key dedupe
    switch (ev.type) {
      case 'pr_ready': {
        if (!ev.pr) return false;
        return this.enqueue({
          key: `pr_ready:${ev.pr.repo}#${ev.pr.number}`,
          kind: 'pr.ready',
          topic: `pr:${ev.pr.repo}#${ev.pr.number}`,
          urgent: false,
          text: `PR #${ev.pr.number} (${ev.pr.repo}) is ready for merge — CI: ${ev.pr.ciStatus}, branch \`${ev.pr.branch}\`: ${ev.pr.title}`,
          nextActions: [`Merge PR #${ev.pr.number}`, `Inspect PR #${ev.pr.number}`],
          devSession: ev.sessionId ?? ev.pr.sessionId,
          level: 'info',
          pushTitle: `PR #${ev.pr.number} ready`,
          createPrCard: {
            prUrl: ev.pr.url,
            prNumber: ev.pr.number,
            title: ev.pr.title,
            project: ev.project ?? ev.pr.project,
          },
        });
      }

      case 'ci_failed': {
        const label = ev.pr ? `PR #${ev.pr.number} (${ev.pr.repo})` : ev.project ?? ev.sessionId ?? 'session';
        return this.enqueue({
          key: `ci_failed:${ev.pr ? `${ev.pr.repo}#${ev.pr.number}` : ev.sessionId ?? 'unknown'}:${tsBucket}`,
          kind: 'ci.failed',
          topic: `ci:${ev.pr ? `${ev.pr.repo}#${ev.pr.number}` : ev.sessionId ?? ev.project ?? 'ci'}`,
          urgent: Boolean(ev.urgent),
          text: `CI failed on ${label}: ${ev.message ?? 'checks failed'}.`,
          nextActions: ev.sessionId
            ? [`Inspect session ${ev.sessionId}`, `Steer fix on ${ev.sessionId}`]
            : ['Check open PRs', 'Check status'],
          devSession: ev.sessionId ?? ev.pr?.sessionId,
          level: 'error',
          pushTitle: `CI failed · ${label}`,
        });
      }

      case 'attention_added': {
        if (!ev.attention) return false;
        const att = ev.attention;
        const isUrgent =
          att.urgent ?? (att.kind === 'permission' || att.kind === 'owner_ask' || att.kind === 'blocker');
        return this.enqueue({
          key: `attention:${att.id}`,
          kind: 'attention.waiting',
          topic: `attention:${att.sessionId ?? att.id}`,
          urgent: isUrgent,
          text: `Action needed (${att.kind}): ${att.title} — ${att.detail}`,
          nextActions: att.sessionId
            ? [`Resolve attention ${att.id}`, `Inspect session ${att.sessionId}`]
            : [`Resolve attention ${att.id}`],
          devSession: att.sessionId ?? ev.sessionId,
          level: isUrgent ? 'warn' : 'info',
          pushTitle: att.title,
        });
      }

      case 'usage_warning': {
        return this.enqueue({
          key: `usage_warn:${tsBucket}`,
          kind: 'usage.warn',
          topic: 'usage:limit',
          urgent: Boolean(ev.urgent),
          text: ev.message ?? 'Model usage is approaching rate limits.',
          nextActions: ['Check usage breakdown', 'List active sessions'],
          level: 'warn',
          pushTitle: 'Usage limit warning',
        });
      }

      case 'session_completed': {
        const sid = ev.sessionId ?? ev.summary?.id;
        return this.enqueue({
          key: `session_done:${sid ?? tsBucket}`,
          kind: 'work.done',
          topic: sid ? `session:${sid}` : undefined,
          urgent: false,
          text: `Session \`${sid ?? 'dev'}\` completed: ${ev.message ?? ev.summary?.summary ?? 'ready for review'}.`,
          nextActions: sid ? [`Inspect session ${sid}`, 'Check open PRs'] : ['Check status'],
          devSession: sid,
          level: 'info',
          pushTitle: `Session completed`,
        });
      }

      case 'session_failed': {
        const sid = ev.sessionId ?? ev.summary?.id;
        return this.enqueue({
          key: `session_failed:${sid ?? tsBucket}`,
          kind: 'work.failed',
          topic: sid ? `session:${sid}` : undefined,
          urgent: true,
          text: `Session \`${sid ?? 'dev'}\` failed: ${ev.message ?? ev.summary?.summary ?? 'unexpected error'}.`,
          nextActions: sid ? [`Inspect session ${sid}`, 'Check status'] : ['Check status'],
          devSession: sid,
          level: 'error',
          pushTitle: `Session failed`,
        });
      }

      default:
        return false;
    }
  }

  /** Handles tracked `DevWorkTracker` phase transitions. */
  onWorkTransition(ev: DevWorkTransitionEvent): boolean {
    const { work, phase, detail, prUrl } = ev;
    if (phase === 'waiting_owner') {
      return this.enqueue({
        key: `work:${work.id}:waiting_owner`,
        kind: 'pr.ready',
        topic: `work:${work.id}`,
        urgent: false,
        text: `[${work.project}] "${work.title}" opened a PR and is waiting for your merge decision${prUrl ? `: ${prUrl}` : ''}.`,
        nextActions: [
          `Merge PR for ${work.project}`,
          `Inspect session ${work.sessionId}`,
        ],
        devSession: work.sessionId,
        workId: work.id,
        level: 'info',
        pushTitle: `PR ready · ${work.project}`,
      });
    }
    if (phase === 'needs_owner') {
      return this.enqueue({
        key: `work:${work.id}:needs_owner:${work.updatedAt.slice(0, 16)}`,
        kind: 'attention.waiting',
        topic: `work:${work.id}:needs_owner`,
        urgent: true,
        text: `[${work.project}] "${work.title}" needs your input: ${detail}`,
        nextActions: [`Inspect session ${work.sessionId}`, `Stop ${work.id}`],
        devSession: work.sessionId,
        workId: work.id,
        level: 'warn',
        pushTitle: `Input needed · ${work.project}`,
      });
    }
    if (phase === 'done') {
      return this.enqueue({
        key: `work:${work.id}:done`,
        kind: 'work.done',
        topic: `work:${work.id}:done`,
        urgent: false,
        text: `[${work.project}] "${work.title}" finished: ${detail}${prUrl ? ` (${prUrl})` : ''}`,
        nextActions: [`Inspect session ${work.sessionId}`, 'Check status'],
        devSession: work.sessionId,
        workId: work.id,
        level: 'info',
        pushTitle: `Done · ${work.project}`,
      });
    }
    if (phase === 'failed') {
      return this.enqueue({
        key: `work:${work.id}:failed`,
        kind: 'work.failed',
        topic: `work:${work.id}:failed`,
        urgent: true,
        text: `[${work.project}] "${work.title}" failed: ${detail}`,
        nextActions: [`Inspect session ${work.sessionId}`, `Retry ${work.project}`],
        devSession: work.sessionId,
        workId: work.id,
        level: 'error',
        pushTitle: `Failed · ${work.project}`,
      });
    }
    return false;
  }

  /** Checks current usage snapshot and enqueues a proactive warning if any provider exceeds `usageWarnPct`. */
  async checkUsageWarnings(): Promise<number> {
    const snap = await this.bridge.getUsage('5h').catch(() => null);
    if (!snap) return 0;
    let added = 0;
    const hourKey = this.nowFn().toISOString().slice(0, 13);
    for (const p of snap.providers) {
      const high5h = p.fiveHourPct !== undefined && p.fiveHourPct >= this.usageWarnPct;
      const high7d = p.sevenDayPct !== undefined && p.sevenDayPct >= this.usageWarnPct;
      if (high5h || high7d || p.anomaly) {
        const parts: string[] = [];
        if (p.fiveHourPct !== undefined) parts.push(`5h ${p.fiveHourPct}%`);
        if (p.sevenDayPct !== undefined) parts.push(`7d ${p.sevenDayPct}%`);
        if (p.anomaly) parts.push(p.anomaly);
        const ok = this.enqueue({
          key: `usage:${p.provider}:${hourKey}`,
          kind: 'usage.warn',
          topic: `usage:${p.provider}`,
          urgent: (p.fiveHourPct ?? 0) >= 95 || (p.sevenDayPct ?? 0) >= 95,
          text: `Usage alert for ${p.provider}: ${parts.join(', ')}.`,
          nextActions: ['Show usage details', 'Pause background sessions'],
          level: 'warn',
          pushTitle: `Usage alert · ${p.provider}`,
        });
        if (ok) added++;
      }
    }
    return added;
  }

  /**
   * Flushes eligible pending proactive items into the native `AppEvent` timeline.
   * Returns emitted `NoticeEvent`s.
   */
  flush(nowOverride?: Date): NoticeEvent[] {
    const now = nowOverride ?? this.nowFn();
    const pending = this.store.listPendingProactive(50);
    if (!pending.length) return [];

    const hourAgoIso = new Date(now.getTime() - 3_600_000).toISOString();
    const dayStartIso = startOfLocalDay(now, this.rules.tzOffsetMinutes).toISOString();
    const sentAt = this.store.getProactiveSentTimestamps(hourAgoIso);
    const sentToday = this.store.countNonUrgentProactiveSentSince(dayStartIso);
    const ownerLastAt = this.store.getLastOwnerMessageAt();

    const rows: PendingProactiveRow[] = pending.map((p) => ({
      key: p.key,
      kind: p.kind,
      urgent: p.urgent,
      createdAt: new Date(p.createdAt),
      notBefore: p.notBefore ? new Date(p.notBefore) : null,
    }));

    const plan = planFlush(rows, sentAt, now, this.rules, ownerLastAt, sentToday);

    for (const dropKey of plan.drop) {
      this.store.markProactiveDropped(dropKey, 'stale');
    }

    if (!plan.send.length) return [];

    const recentTexts = this.store.getRecentAssistantTexts(
      new Date(now.getTime() - 24 * 3_600_000).toISOString(),
      12,
    );
    const byKey = new Map<string, ProactiveQueueItem>(pending.map((p) => [p.key, p]));
    const emitted: NoticeEvent[] = [];

    for (const key of plan.send) {
      const item = byKey.get(key);
      if (!item) continue;

      if (!item.urgent && repeatOf(item.text, recentTexts)) {
        this.store.markProactiveDropped(key, 'repeat');
        continue;
      }

      if (item.prCard) {
        const cardId = `card_pr_${item.prCard.prNumber}_${crypto.randomBytes(3).toString('hex')}`;
        this.store.appendEvent(
          {
            type: 'card',
            cardId,
            cardKind: 'pr_merge',
            summary: redactSecrets(`PR #${item.prCard.prNumber} ready for merge: ${item.prCard.title}`),
            effects: ['merge'],
            effectLabels: ['Merge pull request'],
            expiresAt: new Date(now.getTime() + 48 * 3_600_000).toISOString(),
            options: [
              { id: 'merge', label: `Merge PR #${item.prCard.prNumber}`, tone: 'primary' },
              { id: 'hold', label: 'Hold / Request Changes', tone: 'neutral' },
            ],
            freeText: true,
            devSession: item.devSession,
            workId: item.workId,
            prUrl: item.prCard.prUrl,
            proactive: true,
            kind: 'pr.ready',
          },
          now,
        ) as CardEvent;
      }

      const ev = this.store.appendEvent(
        {
          type: 'notice',
          text: item.text,
          level: item.level ?? 'info',
          nextActions: item.nextActions,
          devSession: item.devSession,
          workId: item.workId,
          proactive: true,
          kind: item.kind,
          urgent: item.urgent || undefined,
          pushTitle: item.pushTitle,
          author: { id: 'latte', name: 'Latte' },
        },
        now,
      ) as NoticeEvent;

      this.store.markProactiveSent(key, now);
      recentTexts.unshift(item.text);
      emitted.push(ev);
    }

    return emitted;
  }
}

function startOfLocalDay(now: Date, tzOffsetMinutes?: number): Date {
  if (tzOffsetMinutes !== undefined) {
    const shifted = new Date(now.getTime() + tzOffsetMinutes * 60_000);
    const midnightUtc = Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
      0,
      0,
      0,
      0,
    );
    return new Date(midnightUtc - tzOffsetMinutes * 60_000);
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}
