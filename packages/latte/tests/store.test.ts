import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/redact.js';
import { LatteStore } from '../src/store.js';
import type { CardEvent, DevWork, MessageEvent } from '../src/types.js';

describe('LatteStore (Zero-Postgres SQLite)', () => {
  it('persists messages, cards, memory facts, asked topics, proactive queue, and dev works across restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'latte-store-'));
    try {
      const fixedNow = new Date('2026-06-01T12:00:00.000Z');
      const store1 = new LatteStore({ dataDir: tmpDir, now: () => fixedNow });

      const msg1 = store1.appendEvent({
        type: 'message',
        role: 'owner',
        text: 'Check status of api-server',
        clientId: 'cli-1',
      }) as MessageEvent;
      expect(msg1.seq).toBe(1);
      expect(store1.findByClientId('cli-1')?.seq).toBe(1);

      const card = store1.appendEvent({
        type: 'card',
        cardId: 'card-pr-42',
        cardKind: 'pr_merge',
        summary: 'Merge PR #42?',
        effects: ['merge'],
        effectLabels: ['Merge pull request'],
        expiresAt: '2026-06-02T12:00:00.000Z',
        prUrl: 'https://github.com/acme/api-server/pull/42',
      }) as CardEvent;
      expect(card.seq).toBe(2);
      expect(store1.listOpenCards()).toHaveLength(1);

      const fact = store1.upsertMemoryFact({
        scope: 'project',
        project: 'api-server',
        key: 'test_command',
        value: 'pnpm test --run',
      });
      expect(fact.id).toMatch(/^mem_/);

      store1.recordAskedTopic('branch-convention', 'Which branch prefix should I use?');
      expect(store1.wasAskedRecently('branch-convention', 60_000, fixedNow)).toBe(true);

      const work: DevWork = {
        id: 'work_001',
        sessionId: 'local/sess-1',
        project: 'api-server',
        title: 'Add rate limiter',
        task: 'Implement token bucket limiter in src/http/limit.ts',
        members: ['claude', 'codex'],
        discuss: true,
        phase: 'planning',
        detail: 'Planning implementation',
        steers: [],
        createdAt: fixedNow.toISOString(),
        updatedAt: fixedNow.toISOString(),
      };
      store1.saveDevWork(work);

      expect(
        store1.enqueueProactive({
          key: 'pr:42',
          kind: 'pr.ready',
          topic: 'pr:acme/api-server#42',
          urgent: false,
          text: 'PR #42 ready',
          nextActions: ['Merge PR #42'],
        }),
      ).toBe(true);
      // Duplicate key is ignored cleanly
      expect(
        store1.enqueueProactive({
          key: 'pr:42',
          kind: 'pr.ready',
          topic: 'pr:acme/api-server#42',
          urgent: false,
          text: 'PR #42 ready duplicate',
        }),
      ).toBe(false);

      store1.close();

      // Reopen on disk and confirm everything persisted atomically
      const store2 = new LatteStore({ dataDir: tmpDir, now: () => fixedNow });
      expect(fs.existsSync(path.join(tmpDir, 'latte', 'latte.db'))).toBe(true);
      expect(store2.listEvents()).toHaveLength(2);
      expect(store2.listOpenCards()).toHaveLength(1);
      expect(store2.listMemoryFacts({ project: 'api-server' })).toHaveLength(1);
      expect(store2.formatMemoryContext('api-server')).toContain('[api-server] test_command: pnpm test --run');
      expect(store2.getDevWork('work_001')?.phase).toBe('planning');
      expect(store2.listPendingProactive()).toHaveLength(1);

      // Closing card emits card_closed and removes from open list
      const closed = store2.closeCard('card-pr-42', 'approved', { answer: 'merge', remembered: true });
      expect(closed?.type).toBe('card_closed');
      expect(store2.listOpenCards()).toHaveLength(0);
      expect(store2.getCard('card-pr-42')?.remembered).toBe(true);

      // Deleting memory fact works by id or key
      expect(store2.deleteMemoryFact(fact.id)).toBe(true);
      expect(store2.countMemoryFacts()).toBe(0);

      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-expires cards past expiresAt and notifies live subscribers', () => {
    let now = new Date('2026-06-01T12:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    const received: number[] = [];
    const unsub = store.subscribe((ev) => received.push(ev.seq));

    store.appendEvent({
      type: 'card',
      cardId: 'card-exp',
      cardKind: 'confirm',
      summary: 'Confirm action',
      effects: ['write'],
      effectLabels: ['Write'],
      expiresAt: '2026-06-01T13:00:00.000Z',
    });

    now = new Date('2026-06-01T14:00:00.000Z');
    expect(store.listOpenCards()).toHaveLength(0);
    expect(store.getCard('card-exp')?.state).toBe('expired');
    expect(received).toEqual([1, 2]);
    unsub();
    store.close();
  });
});

describe('redactSecrets (keeps dev internals, redacts secrets only)', () => {
  it('preserves file paths, line numbers, branch names, SHAs, and test commands while redacting credentials', () => {
    const input = [
      'Failed at src/auth/jwt.ts:42 on branch feat/oauth-pkce (commit 9f8e7d6c).',
      'Command: pnpm --filter @ax-devstudio/latte test',
      'Leaked keys: sk-proj-1234567890abcdefghij and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'Env: API_KEY=supersecretvalue999',
    ].join('\n');

    const out = redactSecrets(input);
    expect(out).toContain('src/auth/jwt.ts:42');
    expect(out).toContain('feat/oauth-pkce');
    expect(out).toContain('9f8e7d6c');
    expect(out).toContain('pnpm --filter @ax-devstudio/latte test');
    expect(out).not.toContain('sk-proj-1234567890abcdefghij');
    expect(out).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(out).not.toContain('supersecretvalue999');
    expect(out).toContain('[REDACTED_API_KEY]');
    expect(out).toContain('[REDACTED_GH_TOKEN]');
    expect(out).toContain('[REDACTED_TOKEN]');
  });
});
