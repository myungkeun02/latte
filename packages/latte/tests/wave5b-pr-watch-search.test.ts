import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionSearchIndex } from '@ax-devstudio/core';
import { ChiefEngine } from '../src/chief.js';
import { DevWorkTracker } from '../src/dev-work.js';
import {
  PR_WATCH_INACTIVITY_MS,
  PR_WATCH_MAX_CI_CYCLES,
  PR_WATCH_MAX_COMMENT_WAKES,
  PrWatchMachine,
  resolvePrWatchOwner,
} from '../src/pr-watch.js';
import { LatteStore } from '../src/store.js';
import { executeDevTool, type ToolExecutionContext } from '../src/tools.js';
import { createMockBridge, createScriptedLlm } from './helpers.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fsSync.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Wave 5B: pr-watch.ts single-owner state machine & safety caps', () => {
  it('resolves deterministic single owner (explicitOwner > earliest createdAt > sessionId)', () => {
    expect(
      resolvePrWatchOwner([
        { sessionId: 's-late', prKey: 'acme/api#42', createdAt: 200 },
        { sessionId: 's-inactive', prKey: 'acme/api#42', createdAt: 50, active: false },
        { sessionId: 's-early', prKey: 'acme/api#42', createdAt: 100 },
      ])?.sessionId,
    ).toBe('s-early');

    expect(
      resolvePrWatchOwner([
        { sessionId: 's-early', prKey: 'acme/api#42', createdAt: 100 },
        { sessionId: 's-explicit', prKey: 'acme/api#42', createdAt: 300, explicitOwner: true },
      ])?.sessionId,
    ).toBe('s-explicit');
  });

  it('enforces single owner, CI cap (3), comment cap (10), humanTakeoverPause, and 3-day inactivity cutoff', () => {
    let now = 1_700_000_000_000;
    const machine = new PrWatchMachine({ now: () => now });

    expect(machine.watch('acme/api#42', 'sess-1').accepted).toBe(true);
    expect(machine.watch('acme/api#42', 'sess-2').accepted).toBe(false);
    expect(machine.onCiFailure('acme/api#42', 'sess-2').action).toBe('noop');

    // CI cap = 3
    expect(PR_WATCH_MAX_CI_CYCLES).toBe(3);
    for (let i = 1; i <= PR_WATCH_MAX_CI_CYCLES; i++) {
      const dec = machine.onCiFailure('acme/api#42', 'sess-1');
      expect(dec.action).toBe('wake');
      expect(dec.state?.ciCycles).toBe(i);
    }
    const cappedCi = machine.onCiFailure('acme/api#42', 'sess-1');
    expect(cappedCi.action).toBe('stop');
    expect(cappedCi.state?.status).toBe('capped_ci');

    // Comment cap = 10
    expect(PR_WATCH_MAX_COMMENT_WAKES).toBe(10);
    machine.watch('acme/api#43', 'sess-1');
    for (let i = 1; i <= PR_WATCH_MAX_COMMENT_WAKES; i++) {
      const dec = machine.onReviewComment('acme/api#43', 'sess-1');
      expect(dec.action).toBe('wake');
      expect(dec.state?.commentWakes).toBe(i);
    }
    const cappedComments = machine.onReviewComment('acme/api#43', 'sess-1');
    expect(cappedComments.action).toBe('stop');
    expect(cappedComments.state?.status).toBe('capped_comments');

    // Human takeover pause blocks wakes until resumed
    machine.watch('acme/api#44', 'sess-1');
    const paused = machine.humanTakeoverPause('acme/api#44', { actor: 'owner', reason: 'pushed manual fix' });
    expect(paused?.status).toBe('paused_human_takeover');
    expect(machine.onCiFailure('acme/api#44', 'sess-1').action).toBe('noop');
    expect(machine.resume('acme/api#44')?.status).toBe('watching');
    expect(machine.onCiFailure('acme/api#44', 'sess-1').action).toBe('wake');

    // 3-day inactivity cutoff
    machine.watch('acme/api#45', 'sess-1', now);
    now += PR_WATCH_INACTIVITY_MS;
    const expired = machine.sweepInactive(now);
    expect(expired.map((w) => w.prKey)).toContain('acme/api#45');
    expect(machine.get('acme/api#45')?.status).toBe('expired_inactive');
  });
});

describe('Wave 5B: Latte dev.search_sessions, dev.handoff & ChiefEngine.onResolveGate', () => {
  it('supports dev.search_sessions via FTS5 SessionSearchIndex and bridge fallback', async () => {
    const tmp = makeTmp('latte-search-');
    const { bridge } = createMockBridge();
    const store = new LatteStore({ dataDir: ':memory:' });
    const works = new DevWorkTracker({ bridge, store });

    // 1. Safe fallback when no sessionSearch is supplied.
    const fallbackCtx: ToolExecutionContext = {
      bridge, store, works, now: () => new Date(), emittedCards: [], emittedChoices: [],
    };
    const fb = await executeDevTool('dev.search_sessions', { query: 'JWT refresh' }, fallbackCtx);
    expect(fb.ok).toBe(true);
    const fbData = fb.data as { source: string; hits: Array<{ sessionId: string }> };
    expect(fbData.source).toBe('bridge_fallback');
    expect(fbData.hits[0]?.sessionId).toBe('local/sess-1');

    // 2. Backed by real FTS5 SessionSearchIndex.
    const idx = new SessionSearchIndex(':memory:');
    try {
      idx.indexSessionTurns(
        { sessionId: 'local/sess-fts', project: 'api-server', title: 'OAuth rotation', branch: 'feat/oauth' },
        [{ turnIndex: 0, role: 'user', userText: 'Fix rotateSigningKey bug with sk-ant-api03-secretsecretsecretsecret123456' }],
      );
      const ftsCtx: ToolExecutionContext = { ...fallbackCtx, sessionSearch: idx };
      const res = await executeDevTool('dev.search_sessions', { query: 'rotate signing key' }, ftsCtx);
      expect(res.ok).toBe(true);
      const data = res.data as { source: string; hits: Array<{ sessionId: string; snippet: string }> };
      expect(data.source).toBe('fts5');
      expect(data.hits[0]?.sessionId).toBe('local/sess-fts');
      expect(data.hits[0]?.snippet).not.toContain('sk-ant-api03-secretsecretsecretsecret123456');
    } finally {
      idx.close();
    }
  });

  it('exports isolated session handoff snapshot via dev.handoff tool', async () => {
    const tmp = makeTmp('latte-handoff-');
    const handoffDir = path.join(tmp, 'handoffs');
    const { bridge } = createMockBridge();
    const store = new LatteStore({ dataDir: ':memory:' });
    const works = new DevWorkTracker({ bridge, store });

    const ctx: ToolExecutionContext = {
      bridge, store, works, now: () => new Date(), emittedCards: [], emittedChoices: [], handoffOutDir: handoffDir,
    };
    const res = await executeDevTool('dev.handoff', { sessionId: 'local/sess-1', mode: 'focused', focusTopic: 'mutex' }, ctx);
    expect(res.ok).toBe(true);
    const data = res.data as { sessionId: string; mode: string; snapshotPath: string; prompt: string };
    expect(data.sessionId).toBe('local/sess-1');
    expect(data.mode).toBe('focused');
    expect(data.snapshotPath.startsWith(handoffDir)).toBe(true);
    expect(fsSync.existsSync(data.snapshotPath)).toBe(true);
    expect(data.prompt).toContain(data.snapshotPath);
  });

  it('invokes ChiefEngine onResolveGate(cardId, answer) when a decision card is answered', async () => {
    const tmp = makeTmp('latte-gate-');
    const { bridge } = createMockBridge();
    const store = new LatteStore({ dataDir: ':memory:' });
    const works = new DevWorkTracker({ bridge, store });
    const { llm } = createScriptedLlm(() => ({ text: '{"tool_calls":[],"reply":"ok"}' }));

    const resolvedGates: Array<{ cardId: string; answer: string }> = [];
    const chief = new ChiefEngine({
      bridge,
      llm,
      store,
      works,
      onResolveGate: async (cardId, answer) => {
        resolvedGates.push({ cardId, answer });
      },
    });

    store.appendEvent({
      type: 'card',
      cardId: 'card_orch_1',
      cardKind: 'choice',
      summary: 'Run production migration?',
      effects: ['write'],
      effectLabels: ['Decision gate'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      options: [{ id: 'go', label: 'Proceed now', tone: 'primary' }, { id: 'hold', label: 'Hold', tone: 'neutral' }],
    });

    const ans = await chief.answerCard('card_orch_1', { option: 'go' });
    expect(ans).not.toBe('gone');
    expect(resolvedGates).toEqual([{ cardId: 'card_orch_1', answer: 'Proceed now' }]);
  });
});
