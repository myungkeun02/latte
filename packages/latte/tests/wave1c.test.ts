import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MUTATING_DEV_TOOLS, oneQuestion, READ_ONLY_DEV_TOOLS } from '../src/ask-policy.js';
import { ChiefEngine } from '../src/chief.js';
import { DevWorkTracker } from '../src/dev-work.js';
import { detectModelDirective } from '../src/directive.js';
import { createLatteHttpHandler } from '../src/http.js';
import { ProactiveEngine } from '../src/proactive.js';
import { redactSecrets } from '../src/redact.js';
import { LatteService } from '../src/service.js';
import { LatteStore } from '../src/store.js';
import { DEV_TOOL_MAP, executeDevTool } from '../src/tools.js';
import { createMockBridge, createScriptedLlm } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Wave 1C Latte Hardening & Features', () => {
  it('#75 splits dev.attention into read-only list vs mutating resolve/snooze tools', async () => {
    expect(READ_ONLY_DEV_TOOLS.has('dev.attention')).toBe(true);
    expect(MUTATING_DEV_TOOLS.has('dev.attention.resolve')).toBe(true);
    expect(MUTATING_DEV_TOOLS.has('dev.attention.snooze')).toBe(true);
    expect(DEV_TOOL_MAP.get('dev.attention')?.readOnly).toBe(true);
    expect(DEV_TOOL_MAP.get('dev.attention.resolve')?.readOnly).toBe(false);
    expect(DEV_TOOL_MAP.get('dev.attention.snooze')?.readOnly).toBe(false);

    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const { bridge, state } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const ctx = { bridge, store, works, now: () => now, emittedCards: [], emittedChoices: [] };

    const badMutate = await executeDevTool('dev.attention', { action: 'resolve', attentionId: 'att-1' }, ctx);
    expect(badMutate.ok).toBe(false);
    expect(badMutate.error).toContain('dev.attention.resolve');

    const resolved = await executeDevTool('dev.attention.resolve', { attentionId: 'att-1', decision: 'approve' }, ctx);
    expect(resolved.ok).toBe(true);
    expect(state.actions.some((a) => a.action === 'attention.resolve')).toBe(true);

    const snoozed = await executeDevTool('dev.attention.snooze', { attentionId: 'att-1', snoozeMinutes: 15 }, ctx);
    expect(snoozed.ok).toBe(true);
    expect(state.actions.some((a) => a.action === 'attention.snooze')).toBe(true);
  });

  it('#76 enforces fs.realpath symlink containment and secret file blocks in files.read & files.search', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-w1c-76-'));
    cleanups.push(() => fs.rm(tmpBase, { recursive: true, force: true }).catch(() => undefined));
    const repo = path.join(tmpBase, 'repo');
    const outside = path.join(tmpBase, 'outside');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(repo, 'app.ts'), 'export const ok = true;\n');
    await fs.writeFile(path.join(repo, '.env'), 'SECRET=1\n');
    await fs.writeFile(path.join(repo, 'cert.pem'), 'KEY\n');
    await fs.writeFile(path.join(repo, 'id_rsa'), 'SSH\n');
    await fs.writeFile(path.join(repo, '.git', 'config'), '[core]\n');
    await fs.writeFile(path.join(outside, 'leak.txt'), 'OUTSIDE\n');
    await fs.symlink(path.join(outside, 'leak.txt'), path.join(repo, 'escape.txt'));

    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const { bridge } = createMockBridge({
      projects: [{ id: 'real-repo', name: 'Real Repo', repoPath: repo }],
    });
    bridge.readFileSnippet = async (repoPath, relPath) => ({
      repoPath,
      relPath,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      content: await fs.readFile(path.join(repoPath, relPath), 'utf8'),
    });
    bridge.searchFiles = async () => [
      { relPath: 'app.ts', line: 1, preview: 'export const ok = true;' },
      { relPath: '.env', line: 1, preview: 'SECRET=1' },
      { relPath: 'escape.txt', line: 1, preview: 'OUTSIDE' },
    ];
    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const ctx = { bridge, store, works, now: () => now, emittedCards: [], emittedChoices: [] };

    expect((await executeDevTool('files.read', { project: 'real-repo', path: 'app.ts' }, ctx)).ok).toBe(true);
    expect((await executeDevTool('files.read', { project: 'real-repo', path: '.env' }, ctx)).ok).toBe(false);
    expect((await executeDevTool('files.read', { project: 'real-repo', path: 'cert.pem' }, ctx)).ok).toBe(false);
    expect((await executeDevTool('files.read', { project: 'real-repo', path: 'id_rsa' }, ctx)).ok).toBe(false);
    expect((await executeDevTool('files.read', { project: 'real-repo', path: '.git/config' }, ctx)).ok).toBe(false);
    const sym = await executeDevTool('files.read', { project: 'real-repo', path: 'escape.txt' }, ctx);
    expect(sym.ok).toBe(false);
    expect(sym.error).toContain('Symlink escape blocked');

    const search = await executeDevTool('files.search', { project: 'real-repo', query: 'ok' }, ctx);
    expect(search.ok).toBe(true);
    const matches = (search.data as { matches: Array<{ relPath: string }> }).matches;
    expect(matches.map((m) => m.relPath)).toEqual(['app.ts']);
  });

  it('#77 expands redactSecrets and redacts effectiveInput, scratchpad, and answerCard form/select values', async () => {
    const sample = [
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'db=postgres://admin:supersecret@db.internal:5432/app',
      'cache=redis://:redispass99@127.0.0.1:6379',
      'mongo=mongodb+srv://user:mongopass@cluster0.example.net/db',
      'auth=Basic dXNlcjpzZWNyZXRwYXNzMTIz',
      'hf=hf_abcdefghijklmnopqrstuvwxyz123456',
      'npm=npm_abcdefghijklmnopqrstuvwxyz123456',
    ].join('\n');
    const out = redactSecrets(sample);
    expect(out).toContain('[REDACTED_JWT]');
    expect(out).toContain('postgres://admin:[REDACTED]@db.internal:5432/app');
    expect(out).toContain('redis://:[REDACTED]@127.0.0.1:6379');
    expect(out).toContain('mongodb+srv://user:[REDACTED]@cluster0.example.net/db');
    expect(out).toContain('Basic [REDACTED_TOKEN]');
    expect(out).toContain('[REDACTED_HF_TOKEN]');
    expect(out).toContain('[REDACTED_NPM_TOKEN]');
    expect(out).not.toContain('supersecret');
    expect(out).not.toContain('mongopass');

    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const { bridge, state } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const seenPrompts: string[] = [];
    const { llm } = createScriptedLlm((req) => {
      seenPrompts.push(req.prompt);
      return { text: JSON.stringify({ tool_calls: [], reply: 'Checked.' }) };
    });
    const chief = new ChiefEngine({ bridge, llm, store, works, now: () => now });

    await chief.handleMessage({ text: 'Check db postgres://user:topsecret@host/db' });
    expect(seenPrompts[0]).not.toContain('topsecret');
    expect(seenPrompts[0]).toContain('[REDACTED]');

    store.appendEvent({
      type: 'card',
      cardId: 'card_form_secret',
      cardKind: 'choice',
      summary: 'Provide config',
      effects: ['write'],
      effectLabels: ['Steer'],
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
      devSession: 'local/sess-1',
    });
    await chief.answerCard('card_form_secret', {
      form: { id: 'f1', fields: { token: 'hf_abcdefghijklmnopqrstuvwxyz123456' } },
    });
    const steer = state.actions.find((a) => a.action === 'steer');
    expect(String(steer?.body.text ?? '')).not.toContain('hf_abcdefghijklmnopqrstuvwxyz123456');
    expect(String(steer?.body.text ?? '')).toContain('[REDACTED_HF_TOKEN]');
  });

  it('#78 enforces atomic clientId idempotency and serializes per-channel turns', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const r1 = store.appendEventIdempotent({ type: 'message', role: 'owner', text: 'hi', clientId: 'cid-1' });
    const r2 = store.appendEventIdempotent({ type: 'message', role: 'owner', text: 'hi', clientId: 'cid-1' });
    expect(r1.duplicate).toBe(false);
    expect(r2.duplicate).toBe(true);
    expect(r2.event.seq).toBe(r1.event.seq);

    // Concurrent turns on same channel serialize cleanly
    const { bridge } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const order: string[] = [];
    const { llm } = createScriptedLlm(async (req, idx) => {
      order.push(`start-${idx}`);
      await new Promise((r) => setTimeout(r, idx === 0 ? 40 : 10));
      order.push(`end-${idx}`);
      return { text: JSON.stringify({ tool_calls: [], reply: `reply-${idx}` }) };
    });
    const chief = new ChiefEngine({ bridge, llm, store, works, now: () => now });
    const [a, b] = await Promise.all([
      chief.handleMessage({ text: 'first', channel: 'ch1', clientId: 'c-a' }),
      chief.handleMessage({ text: 'second', channel: 'ch1', clientId: 'c-b' }),
    ]);
    expect(a.duplicate).toBeFalsy();
    expect(b.duplicate).toBeFalsy();
    expect(order).toEqual(['start-0', 'end-0', 'start-1', 'end-1']);
  });

  it('#84 defers PR card creation during quiet hours and runs periodic usage warning timer', async () => {
    let now = new Date('2026-06-01T03:00:00.000Z'); // quiet hours (01:00-08:00 UTC)
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const { bridge, emitSummary } = createMockBridge();
    let usagePolls = 0;
    bridge.getUsage = async () => {
      usagePolls++;
      return {
        period: '5h',
        capturedAt: now.toISOString(),
        providers: [{ provider: 'claude', fiveHourPct: 90 }],
      };
    };

    const engine = new ProactiveEngine({
      store,
      bridge,
      now: () => now,
      rules: { tzOffsetMinutes: 0 },
      flushIntervalMs: 0,
      usageCheckIntervalMs: 30,
    });
    engine.start();
    cleanups.push(() => engine.stop());

    emitSummary({
      type: 'pr_ready',
      sessionId: 'local/sess-1',
      pr: {
        number: 77,
        title: 'Deferred PR card',
        url: 'https://github.com/acme/repo/pull/77',
        repo: 'acme/repo',
        branch: 'feat/defer',
        state: 'OPEN',
        ciStatus: 'passing',
        updatedAt: now.toISOString(),
      },
      at: now.toISOString(),
    });

    // During quiet hours: flush emits nothing and NO card is created
    expect(engine.flush(now)).toHaveLength(0);
    expect(store.listOpenCards()).toHaveLength(0);

    // Wait for periodic usage timer to fire
    await new Promise((r) => setTimeout(r, 80));
    expect(usagePolls).toBeGreaterThanOrEqual(1);
    engine.stop();

    // After quiet hours: flush emits BOTH card and notice
    now = new Date('2026-06-01T10:00:00.000Z');
    const emitted = engine.flush(now);
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    expect(store.listOpenCards()).toHaveLength(1);
  });

  it('#85 injects attachment excerpts & image refs, caps scratchpad, parallelizes read tools, filters SQL messages, applies oneQuestion to rich.followup', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    cleanups.push(() => store.close());
    const { bridge } = createMockBridge();

    // Flood timeline with 30 notices after an owner message to verify SQL type='message' keeps history intact
    store.appendEvent({ type: 'message', role: 'owner', text: 'Earlier important owner message' });
    for (let i = 0; i < 30; i++) {
      store.appendEvent({ type: 'notice', text: `Notice #${i}` });
    }

    // Track parallel execution of read-only tools
    let activeReadCalls = 0;
    let maxParallelReads = 0;
    const origProjects = bridge.listProjects;
    bridge.listProjects = async () => {
      activeReadCalls++;
      maxParallelReads = Math.max(maxParallelReads, activeReadCalls);
      await new Promise((r) => setTimeout(r, 25));
      activeReadCalls--;
      return origProjects();
    };
    const origPrs = bridge.getPrs;
    bridge.getPrs = async (o) => {
      activeReadCalls++;
      maxParallelReads = Math.max(maxParallelReads, activeReadCalls);
      await new Promise((r) => setTimeout(r, 25));
      activeReadCalls--;
      return origPrs(o);
    };
    // Huge file content to verify scratchpad ~10KB cap
    bridge.readFileSnippet = async (repoPath, relPath) => ({
      repoPath,
      relPath,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      content: 'X'.repeat(25_000),
    });

    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const seenReqs: Array<{ prompt: string; images?: unknown[] }> = [];
    const { llm } = createScriptedLlm((req, idx) => {
      seenReqs.push({ prompt: req.prompt, images: req.images });
      if (idx === 0) {
        return {
          text: JSON.stringify({
            tool_calls: [
              { tool: 'dev.projects', args: {} },
              { tool: 'dev.prs', args: {} },
              { tool: 'files.read', args: { project: 'api-server', path: 'src/auth/jwt.ts' } },
            ],
            reply: '',
          }),
        };
      }
      return {
        text: JSON.stringify({
          tool_calls: [],
          reply: '',
          rich: {
            summary: 'Inspected logs and screenshot.',
            followup: 'Should I run tests? Or deploy now? Or merge PR?',
            sections: [],
            choices: [],
            nextActions: [],
          },
        }),
      };
    });

    const chief = new ChiefEngine({
      bridge,
      llm,
      store,
      works,
      now: () => now,
      resolveAttachment: async (att) => {
        if (att.kind === 'image') {
          return { bytes: Buffer.from([0x89, 0x50]), contentType: 'image/png', name: att.name, filePath: '/tmp/img.png' };
        }
        return {
          bytes: Buffer.from('ERROR: crash with token npm_abcdefghijklmnopqrstuvwxyz123456'),
          contentType: 'text/plain',
          name: att.name,
        };
      },
    });

    const res = await chief.handleMessage({
      text: 'Check these attachments',
      attachments: [
        { id: 'f1', name: 'crash.log', contentType: 'text/plain', url: 'latte/files/aaaaaaaaaaaaaaaa', kind: 'file' },
        { id: 'f2', name: 'ui.png', contentType: 'image/png', url: 'latte/files/bbbbbbbbbbbbbbbb', kind: 'image' },
      ],
    });

    // History survived 30 notices
    expect(seenReqs[0]?.prompt).toContain('Earlier important owner message');
    // Text attachment excerpt injected and redacted
    expect(seenReqs[0]?.prompt).toContain('ERROR: crash with token [REDACTED_NPM_TOKEN]');
    expect(seenReqs[0]?.prompt).not.toContain('npm_abcdefghijklmnopqrstuvwxyz123456');
    // Image path/url forwarded on LlmCompletionRequest
    expect(seenReqs[0]?.images).toEqual([
      { path: '/tmp/img.png', url: 'latte/files/bbbbbbbbbbbbbbbb', name: 'ui.png', contentType: 'image/png' },
    ]);
    // Read-only tools ran in parallel
    expect(maxParallelReads).toBeGreaterThanOrEqual(2);
    // Scratchpad entry was capped around ~10KB instead of 25KB
    expect(seenReqs[1]?.prompt).toContain('[truncated ');
    // rich.followup trimmed to oneQuestion
    const followupMsg = res.assistantEvents.find((e) => e.type === 'message' && e.text.includes('Should I run tests?'));
    expect(followupMsg?.type).toBe('message');
    if (followupMsg?.type === 'message') {
      expect(followupMsg.text).toContain('Should I run tests?');
      expect(followupMsg.text).not.toContain('Or deploy now?');
      expect(followupMsg.text).not.toContain('Or merge PR?');
    }
  });

  it('#87 & #88 supports SSE resync (>200 missed), safeDecodePathParam, opencode/@mentions, oneQuestion code blocks, pruning, and FTS5 GET /search', async () => {
    // 1. directive.ts opencode & @mention syntax
    expect(detectModelDirective('@claude review this PR')).toMatchObject({ vendor: 'claude' });
    expect(detectModelDirective('please @codex check tests')).toMatchObject({ vendor: 'codex' });
    expect(detectModelDirective('@gemini summarize')).toMatchObject({ vendor: 'gemini' });
    expect(detectModelDirective('@opencode fix lint')).toMatchObject({ vendor: 'opencode' });
    expect(detectModelDirective('오픈코드로 리팩토링해줘')).toMatchObject({ vendor: 'opencode' });

    // 2. oneQuestion preserves fenced code blocks & newlines
    const multi = [
      'Here is the fix:',
      '```ts',
      'const ok = x ? 1 : 2;',
      'const y = z ? 3 : 4;',
      '```',
      'Should I apply it? Or revert first?',
    ].join('\n');
    const kept = oneQuestion(multi);
    expect(kept).toContain('```ts\nconst ok = x ? 1 : 2;\nconst y = z ? 3 : 4;\n```');
    expect(kept).toContain('Should I apply it?');
    expect(kept).not.toContain('Or revert first?');

    // 3. HTTP routes: SSE resync, safeDecodePathParam (400), FTS5 search, read-only views/approvals
    let now = new Date('2026-06-01T14:00:00.000Z');
    const { bridge } = createMockBridge();
    const { llm } = createScriptedLlm(() => ({ text: '{}' }));
    const service = new LatteService({
      dataDir: ':memory:',
      bridge,
      llm,
      now: () => now,
      proactiveFlushIntervalMs: 0,
      proactiveUsageCheckIntervalMs: 0,
      workTickIntervalMs: 0,
      cardExpiryIntervalMs: 0,
      pruneIntervalMs: 0,
    });
    const handler = createLatteHttpHandler(service, { keepaliveMs: 10_000 });
    const server = http.createServer(async (req, res) => {
      if (!(await handler(req, res)) && !res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      service.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // Malformed percent-encoding returns 400 invalid_path instead of throwing
    const badPath = await fetch(`${baseUrl}/m/v1/app/cards/%E0%A4%A`, { method: 'POST', body: '{}' });
    expect(badPath.status).toBe(400);

    // Expired card is NOT mutated by GET /views/approvals (handled by timer / expireStaleCards)
    service.store.appendEvent({
      type: 'card',
      cardId: 'card_ro_test',
      cardKind: 'confirm',
      summary: 'Read-only test card',
      effects: ['write'],
      effectLabels: ['Write'],
      expiresAt: '2026-06-01T15:00:00.000Z',
    });
    now = new Date('2026-06-01T16:00:00.000Z');
    const appRes = (await (await fetch(`${baseUrl}/m/v1/app/views/approvals`)).json()) as {
      data: { open: Array<{ cardId: string }> };
    };
    expect(appRes.data.open).toHaveLength(1);
    expect(service.store.expireStaleCards(now)).toHaveLength(1);

    // Populate >200 events + searchable message
    service.store.appendEvent({
      type: 'message',
      role: 'assistant',
      text: 'Fixed unique_fts_marker_jwt_mutex in src/auth/jwt.ts',
    });
    for (let i = 0; i < 205; i++) {
      service.store.appendEvent({ type: 'notice', text: `Bulk event ${i}` });
    }

    // FTS5 search endpoint GET /m/v1/app/search?q=
    const searchRes = (await (
      await fetch(`${baseUrl}/m/v1/app/search?q=unique_fts_marker_jwt_mutex`)
    ).json()) as { ok: boolean; count: number; results: Array<{ event: { text: string }; snippet: string }> };
    expect(searchRes.ok).toBe(true);
    expect(searchRes.count).toBe(1);
    expect(searchRes.results[0]?.event.text).toContain('unique_fts_marker_jwt_mutex');

    // SSE /stream emits event: resync when missed events > 200
    const ac = new AbortController();
    const sse = await fetch(`${baseUrl}/m/v1/app/stream?after=0`, { signal: ac.signal });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !sseBuf.includes('event: resync')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    ac.abort();
    expect(sseBuf).toContain('event: resync');
    expect(sseBuf).toContain('too_many_missed');

    // Retention pruning removes old rows & FTS entries
    now = new Date('2026-12-01T00:00:00.000Z');
    const pruned = service.store.pruneOldData(90);
    expect(pruned.messagesDeleted).toBeGreaterThan(200);
    expect(service.store.searchEvents('unique_fts_marker_jwt_mutex')).toHaveLength(0);
  });
});
