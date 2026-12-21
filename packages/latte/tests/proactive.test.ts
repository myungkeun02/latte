import { describe, expect, it } from 'vitest';
import {
  compactHistory,
  DEFAULT_PROACTIVE_RULES,
  isQuietHours,
  planFlush,
  ProactiveEngine,
  repeatOf,
  similarity,
} from '../src/proactive.js';
import { LatteStore } from '../src/store.js';
import { createMockBridge } from './helpers.js';

describe('planFlush (pure proactive scheduler)', () => {
  const rules = { ...DEFAULT_PROACTIVE_RULES, tzOffsetMinutes: 0 }; // UTC for deterministic tests

  it('sends at most 1 non-urgent item per tick and enforces minGapMs, perHour, and perDay', () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const pending = [
      { key: 'a', kind: 'pr.ready', urgent: false, createdAt: new Date('2026-06-01T13:50:00.000Z') },
      { key: 'b', kind: 'work.done', urgent: false, createdAt: new Date('2026-06-01T13:55:00.000Z') },
    ];

    // Normal window → sends oldest 1 item
    expect(planFlush(pending, [], now, rules, null, 0)).toEqual({ send: ['a'], drop: [] });

    // Inside minGapMs (1 minute since last send) → holds back non-urgent
    const oneMinAgo = new Date(now.getTime() - 60_000);
    expect(planFlush(pending, [oneMinAgo], now, rules, null, 1)).toEqual({ send: [], drop: [] });

    // Hourly cap reached (4 sent in last hour) → holds back
    const sent4 = [10, 20, 30, 40].map((m) => new Date(now.getTime() - m * 60_000));
    expect(planFlush(pending, sent4, now, rules, null, 4)).toEqual({ send: [], drop: [] });

    // Daily cap reached (18 sent today) → holds back
    expect(planFlush(pending, [], now, rules, null, 18)).toEqual({ send: [], drop: [] });
  });

  it('never interrupts active chat (ownerBusyMs = 3m) for non-urgent items, but urgent items pass through', () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const ownerSpoke1MinAgo = new Date(now.getTime() - 60_000);
    const pending = [
      { key: 'non-urgent', kind: 'work.done', urgent: false, createdAt: new Date('2026-06-01T13:55:00.000Z') },
      { key: 'urgent-perm', kind: 'attention.waiting', urgent: true, createdAt: new Date('2026-06-01T13:59:00.000Z') },
    ];

    const res = planFlush(pending, [], now, rules, ownerSpoke1MinAgo, 0);
    expect(res).toEqual({ send: ['urgent-perm'], drop: [] });

    // Once owner has been quiet for 4 minutes, non-urgent item flows
    const ownerSpoke4MinAgo = new Date(now.getTime() - 4 * 60_000);
    const resAfter = planFlush(pending, [], now, rules, ownerSpoke4MinAgo, 0);
    expect(resAfter.send).toEqual(['non-urgent', 'urgent-perm']);
  });

  it('respects quiet hours (01:00–08:00) for non-urgent items while allowing urgent approvals, and drops stale items', () => {
    const quietTime = new Date('2026-06-01T03:30:00.000Z');
    expect(isQuietHours(quietTime, rules)).toBe(true);
    expect(isQuietHours(new Date('2026-06-01T09:00:00.000Z'), rules)).toBe(false);

    const pending = [
      { key: 'quiet-hold', kind: 'pr.ready', urgent: false, createdAt: new Date('2026-06-01T03:00:00.000Z') },
      { key: 'urgent-approval', kind: 'attention.waiting', urgent: true, createdAt: new Date('2026-06-01T03:20:00.000Z') },
      { key: 'stale-usage', kind: 'usage.warn', urgent: false, createdAt: new Date('2026-05-31T20:00:00.000Z') },
    ];

    const res = planFlush(pending, [], quietTime, rules, null, 0);
    expect(res.send).toEqual(['urgent-approval']);
    expect(res.drop).toEqual(['stale-usage']);
  });
});

describe('repeat guard and ProactiveEngine', () => {
  it('detects near-duplicate lines and compacts repeated proactive history', () => {
    expect(similarity('PR #42 ready for merge on api-server', 'PR #42 ready for merge on api-server!')).toBeGreaterThan(0.95);
    expect(
      repeatOf('PR #42 is ready for merge on api-server', ['PR #42 is ready for merge on api-server']),
    ).not.toBeNull();

    const compacted = compactHistory(
      [
        { role: 'assistant', text: 'Proactive 1', proactive: true },
        { role: 'assistant', text: 'Proactive 2', proactive: true },
        { role: 'assistant', text: 'Proactive 3', proactive: true },
        { role: 'owner', text: 'thanks' },
      ],
      1,
    );
    expect(compacted.filter((m) => m.proactive)).toHaveLength(1);
    expect(compacted[0]?.text).toBe('Proactive 3');
  });

  it('subscribes to bridge summary events, dedupes topics, emits PR cards and notices with nextActions', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    const { bridge, emitSummary } = createMockBridge();
    const engine = new ProactiveEngine({
      store,
      bridge,
      now: () => now,
      rules: { tzOffsetMinutes: 0 },
      flushIntervalMs: 0,
    });

    engine.start();

    emitSummary({
      type: 'pr_ready',
      sessionId: 'local/sess-1',
      project: 'api-server',
      pr: {
        number: 42,
        title: 'Fix JWT refresh race condition',
        url: 'https://github.com/acme/api-server/pull/42',
        repo: 'acme/api-server',
        branch: 'feat/jwt-refresh',
        state: 'OPEN',
        ciStatus: 'passing',
        updatedAt: now.toISOString(),
      },
      at: now.toISOString(),
    });

    // Duplicate topic within cooldown is dropped
    const dupQueued = engine.enqueue({
      key: 'pr_ready:acme/api-server#42:second',
      kind: 'pr.ready',
      topic: 'pr:acme/api-server#42',
      text: 'PR #42 ready again',
    });
    expect(dupQueued).toBe(false);

    // Interactive PR merge card is deferred until flush() approves delivery (respects quiet hours & dedup)
    expect(store.listOpenCards()).toHaveLength(0);

    // Flushing emits both the deferred PR merge card and the proactive notice with actionable nextActions chips
    const emitted = engine.flush(now);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.type).toBe('notice');
    expect(emitted[0]?.nextActions).toContain('Merge PR #42');
    expect(store.listOpenCards()).toHaveLength(1);
    expect(store.listOpenCards()[0]?.cardKind).toBe('pr_merge');

    // High usage check enqueues warning
    bridge.getUsage = async () => ({
      period: '5h',
      capturedAt: now.toISOString(),
      providers: [{ provider: 'claude', fiveHourPct: 92, sevenDayPct: 40 }],
    });
    const warnCount = await engine.checkUsageWarnings();
    expect(warnCount).toBe(1);

    engine.stop();
    store.close();
  });
});
