import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AcpConnection,
  AcpFrameTooLargeError,
  buildSessionHandoffSnapshot,
  checkLaunchPreflight,
  checkStaleBase,
  classifyOversizedPrefix,
  createJsonLineDecoder,
  DISPATCH_STALE_THRESHOLD,
  identifierShadowTerms,
  isLiteralSearchPattern,
  OrchestrationDesk,
  planSearchQueries,
  preseedWorkspaceTrust,
  ProvisionalFailureBuffer,
  reconcileDag,
  resetLaunchPreflightCache,
  revokeOwnedWorkspaceTrust,
  RpcPeer,
  SessionSearchIndex,
  TrustOwnershipLedger,
  wouldTrustAHome,
  type AgentSpec,
  type OrchestrationRun,
  type OversizedLineInfo,
  type Wire,
} from '../src/index.js';
import type { DevRunner } from '../src/dev-studio/runner.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetLaunchPreflightCache();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fsSync.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function createFakeWire() {
  const sent: Record<string, unknown>[] = [];
  const msgFns: ((m: Record<string, unknown>) => void)[] = [];
  const oversizedFns: ((info: OversizedLineInfo) => void)[] = [];
  const exitFns: ((code: number | null, stderr: string) => void)[] = [];
  const wire: Wire = {
    send(msg) { sent.push(msg as Record<string, unknown>); },
    onMessage(fn) { msgFns.push(fn); },
    onOversizedLine(fn) { oversizedFns.push(fn); },
    onExit(fn) { exitFns.push(fn); },
    close() { for (const f of exitFns) f(0, ''); },
  };
  return {
    wire,
    sent,
    emitMessage: (m: Record<string, unknown>) => { for (const f of msgFns) f(m); },
    emitOversized: (info: OversizedLineInfo) => { for (const f of oversizedFns) f(info); },
  };
}

describe('Wave 5B: wire.ts oversized frame classification & RpcPeer safety', () => {
  it('classifies top-level server_request, response, and notification prefixes without being fooled by nested keys', () => {
    expect(classifyOversizedPrefix('{"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{"blob":"xxxx')).toEqual({
      kind: 'server_request',
      id: 7,
      method: 'session/request_permission',
    });
    expect(classifyOversizedPrefix('{"jsonrpc":"2.0","id":42,"result":{"nested":{"method":"fake"},"blob":"xxxx')).toEqual({
      kind: 'response',
      id: 42,
    });
    expect(classifyOversizedPrefix('{"jsonrpc":"2.0","method":"session/update","params":{"id":99,"blob":"xxxx')).toEqual({
      kind: 'notification',
      method: 'session/update',
    });
    expect(classifyOversizedPrefix('not json at all')).toEqual({ kind: 'unknown' });
  });

  it('decodes multi-chunk oversized lines cleanly and recovers for subsequent frames', () => {
    const messages: Record<string, unknown>[] = [];
    const oversized: OversizedLineInfo[] = [];
    const feed = createJsonLineDecoder((m) => messages.push(m), (info) => oversized.push(info), 64);

    feed('{"jsonrpc":"2.0","id":3,"result":{"data":"');
    feed('x'.repeat(100));
    feed('"}}\n{"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n');

    expect(oversized).toHaveLength(1);
    expect(oversized[0]!.bytes).toBeGreaterThan(100);
    expect(classifyOversizedPrefix(oversized[0]!.prefix)).toEqual({ kind: 'response', id: 3 });
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 4, result: { ok: true } }]);
  });

  it('replies -32600 on oversized server request, rejects only matching waiter with AcpFrameTooLargeError, and ignores oversized notification', async () => {
    const fake = createFakeWire();
    const peer = new RpcPeer(fake.wire);
    const warnings: string[] = [];
    peer.onWarning = (msg) => warnings.push(msg);

    const p1 = peer.call('session/prompt', { a: 1 }, 5_000);
    const p2 = peer.call('session/ping', {}, 5_000);

    // Oversized response for id=1 rejects p1 immediately without disturbing p2.
    fake.emitOversized({ prefix: '{"jsonrpc":"2.0","id":1,"result":{"huge":"...', bytes: 9_000_000, limit: 8_000_000 });
    await expect(p1).rejects.toBeInstanceOf(AcpFrameTooLargeError);

    // Oversized server request gets a -32600 error reply.
    fake.emitOversized({ prefix: '{"jsonrpc":"2.0","id":"srv-9","method":"session/request_permission","params":{"huge":"...', bytes: 9_000_000, limit: 8_000_000 });
    const errReply = fake.sent.find((m) => m.id === 'srv-9');
    expect((errReply?.error as { code?: number })?.code).toBe(-32600);

    // Oversized notification logs a warning and does not throw or disturb p2.
    fake.emitOversized({ prefix: '{"jsonrpc":"2.0","method":"session/update","params":{"blob":"...', bytes: 9_000_000, limit: 8_000_000 });
    expect(warnings.some((w) => w.includes('session/update'))).toBe(true);

    // p2 resolves normally!
    fake.emitMessage({ jsonrpc: '2.0', id: 2, result: { pong: true } });
    await expect(p2).resolves.toEqual({ pong: true });
  });
});

describe('Wave 5B: acp.ts mid-turn steering & ProvisionalFailureBuffer', () => {
  const baseSpec: AgentSpec = {
    model: { id: 'agy:gemini-4-neon-high', label: 'agy', vendor: 'agy', model: '', summary: '' },
    cwd: '/tmp',
    readOnly: false,
    bypass: true,
  };

  it('defers transient quota/error notices and flushes them as normal text if assistant output or tools continue, or consumes on failure', () => {
    const buf = new ProvisionalFailureBuffer();
    expect(buf.pushEvent({ kind: 'delta', text: '429 Rate limit exceeded, retrying in 2s...' })).toEqual([]);
    expect(buf.hasPending).toBe(true);

    // Subsequent normal output flushes deferred notice first.
    const flushed = buf.pushEvent({ kind: 'delta', text: 'Done updating file.' });
    expect(flushed).toEqual([
      { kind: 'delta', text: '429 Rate limit exceeded, retrying in 2s...' },
      { kind: 'delta', text: 'Done updating file.' },
    ]);
    expect(buf.hasPending).toBe(false);

    // On failure, buffered notice is consumed without emitting delta.
    expect(buf.pushEvent({ kind: 'delta', text: 'Quota exceeded for this account.' })).toEqual([]);
    expect(buf.consumeFailure()).toBe('Quota exceeded for this account.');
    expect(buf.hasPending).toBe(false);
  });

  it('detects init._meta.steering.supported and enforces the promptRequired grace window', async () => {
    const fake = createFakeWire();
    let promptCallId = 0;
    const wire: Wire = {
      ...fake.wire,
      send(msg) {
        fake.wire.send(msg);
        const m = msg as Record<string, unknown>;
        if (m.method === 'initialize') {
          queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: { _meta: { steering: { supported: true } } } }));
        } else if (m.method === 'session/new') {
          queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-1' } }));
        } else if (m.method === 'session/set_mode') {
          queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: {} }));
        } else if (m.method === 'session/prompt') {
          promptCallId = m.id as number;
        } else if (m.method === '_session/steering') {
          queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: { accepted: true } }));
        }
      },
    };

    const conn = new AcpConnection('agy', baseSpec, () => wire, { steerGraceMs: 60 });
    await conn.start();
    expect(conn.supportsSteering).toBe(true);

    const events: unknown[] = [];
    const turnInput = { text: 'Initial task', images: [], onEvent: (e: unknown) => events.push(e), askPermission: async () => 'allow' as const };
    const turnPromise = conn.prompt(turnInput);
    await new Promise((r) => setTimeout(r, 10));

    // Case 1: Steer followed by post-steer update resolves 'injected' immediately.
    const steer1 = conn.steer({ ...turnInput, text: 'Also add tests' });
    setTimeout(() => {
      fake.emitMessage({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Adding tests now.' } } },
      });
    }, 10);
    await expect(steer1).resolves.toBe('injected');

    // Case 2: Steer right as turn finishes with no post-steer update resolves 'promptRequired'.
    const steer2 = conn.steer({ ...turnInput, text: 'One more thing' });
    setTimeout(() => {
      fake.emitMessage({ jsonrpc: '2.0', id: promptCallId, result: { stopReason: 'end_turn' } });
    }, 10);
    await expect(steer2).resolves.toBe('promptRequired');
    await expect(turnPromise).resolves.toEqual({ ok: true });
    expect(events.some((e) => (e as { kind?: string; text?: string }).text === 'Adding tests now.')).toBe(true);
  });

  it('returns unsupported when init._meta.steering.supported is not set', async () => {
    const fake = createFakeWire();
    const wire: Wire = {
      ...fake.wire,
      send(msg) {
        fake.wire.send(msg);
        const m = msg as Record<string, unknown>;
        if (m.method === 'initialize') queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: {} }));
        else if (m.method === 'session/new') queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-2' } }));
        else if (m.method === 'session/set_mode') queueMicrotask(() => fake.emitMessage({ jsonrpc: '2.0', id: m.id, result: {} }));
      },
    };
    const conn = new AcpConnection('agy', baseSpec, () => wire);
    await conn.start();
    expect(conn.supportsSteering).toBe(false);
    await expect(conn.steer({ text: 'hi', images: [], onEvent: () => {}, askPermission: async () => 'allow' })).resolves.toBe('unsupported');
  });
});

describe('Wave 5B: launch-preflight.ts', () => {
  it('checks cwd X_OK access, missing binary, tooOld version, ready state, and caches probe results', async () => {
    const dir = makeTmp('preflight-');
    const missingDir = path.join(dir, 'does-not-exist');

    const denied = await checkLaunchPreflight({ vendor: 'claude', bin: 'claude', cwd: missingDir });
    expect(denied.status).toBe('cwdAccessDenied');

    const missing = await checkLaunchPreflight({
      vendor: 'claude',
      bin: 'claude-missing',
      cwd: dir,
      probe: async () => ({ ok: false, stdout: '', stderr: 'spawn ENOENT', code: 'ENOENT' }),
    });
    expect(missing.status).toBe('missing');

    const tooOld = await checkLaunchPreflight({
      vendor: 'claude',
      bin: 'claude-old',
      cwd: dir,
      minVersion: '2.0.0',
      probe: async () => ({ ok: true, stdout: 'claude 1.4.2 (Claude Code)\n', stderr: '' }),
    });
    expect(tooOld.status).toBe('tooOld');
    expect(tooOld.version).toBe('1.4.2');
    expect(tooOld.minVersion).toBe('2.0.0');

    let calls = 0;
    const probe = async () => {
      calls++;
      return { ok: true, stdout: 'codex-cli 0.45.0\n', stderr: '' };
    };
    const r1 = await checkLaunchPreflight({ vendor: 'codex', bin: 'codex', cwd: dir, probe });
    const r2 = await checkLaunchPreflight({ vendor: 'codex', bin: 'codex', cwd: dir, probe });
    expect(r1.status).toBe('ready');
    expect(r1.version).toBe('0.45.0');
    expect(r2.status).toBe('ready');
    expect(calls).toBe(1);
  });
});

describe('Wave 5B: workspace-trust.ts + TrustOwnershipLedger', () => {
  it('blocks trusting $HOME, /, ancestors of $HOME, and symlinks pointing to $HOME', () => {
    const tmp = makeTmp('trust-home-');
    const fakeHome = path.join(tmp, 'users', 'alice');
    fsSync.mkdirSync(fakeHome, { recursive: true });
    const symlinkToHome = path.join(tmp, 'home-link');
    fsSync.symlinkSync(fakeHome, symlinkToHome);

    expect(wouldTrustAHome('/', fakeHome)).toBe(true);
    expect(wouldTrustAHome(fakeHome, fakeHome)).toBe(true);
    expect(wouldTrustAHome(path.dirname(fakeHome), fakeHome)).toBe(true);
    expect(wouldTrustAHome(symlinkToHome, fakeHome)).toBe(true);

    const wt = path.join(fakeHome, 'repos', 'wt-1');
    fsSync.mkdirSync(wt, { recursive: true });
    expect(wouldTrustAHome(wt, fakeHome)).toBe(false);

    const blocked = preseedWorkspaceTrust(fakeHome, { homeDir: fakeHome });
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
  });

  it('pre-seeds all CLI trust configs and surgically revokes ONLY untouched Latte-written entries', () => {
    const tmp = makeTmp('trust-ledger-');
    const fakeHome = path.join(tmp, 'home');
    const wt = path.join(tmp, 'worktrees', 'feat-wave5b');
    const existingProject = path.join(tmp, 'worktrees', 'user-owned');
    fsSync.mkdirSync(fakeHome, { recursive: true });
    fsSync.mkdirSync(wt, { recursive: true });
    fsSync.mkdirSync(existingProject, { recursive: true });

    // Seed pre-existing user config in Claude & Codex so we verify it is preserved.
    fsSync.writeFileSync(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({ projects: { [existingProject]: { hasTrustDialogAccepted: true } } }, null, 2),
      'utf8',
    );
    fsSync.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fsSync.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.3-codex"\n', 'utf8');

    const ledgerPath = path.join(tmp, 'ledger.json');
    const seeded = preseedWorkspaceTrust(wt, { homeDir: fakeHome, ledgerPath });
    expect(seeded.ok).toBe(true);
    expect(seeded.applied.sort()).toEqual(['agy', 'claude', 'codex', 'cursor', 'gemini']);

    const ledger = new TrustOwnershipLedger(ledgerPath);
    expect(ledger.list(wt)).toHaveLength(5);
    expect(fsSync.existsSync(path.join(wt, '.workspace-trusted'))).toBe(true);

    // Simulate user modifying the Cursor sentinel file externally -> revoke MUST leave it untouched!
    fsSync.writeFileSync(path.join(wt, '.workspace-trusted'), '{"trusted":true,"custom":true}\n', 'utf8');

    const revoked = revokeOwnedWorkspaceTrust(wt, { homeDir: fakeHome, ledgerPath });
    expect(revoked.revoked.sort()).toEqual(['agy', 'claude', 'codex', 'gemini']);
    expect(revoked.skipped).toEqual([{ vendor: 'cursor', reason: 'modified_externally' }]);

    // Pre-existing user entries in Claude & Codex remain intact.
    const claudeAfter = JSON.parse(fsSync.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8')) as { projects: Record<string, unknown> };
    expect(claudeAfter.projects[existingProject]).toBeDefined();
    expect(claudeAfter.projects[seeded.projectPath]).toBeUndefined();
    expect(fsSync.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8')).toBe('model = "gpt-5.3-codex"\n');
    expect(fsSync.existsSync(path.join(wt, '.workspace-trusted'))).toBe(true);
  });
});

describe('Wave 5B: session-search.ts FTS5, incremental tail-append, and handoff snapshots', () => {
  it('generates shadow terms for camelCase, PascalCase, snake_case, kebab-case, and paths', () => {
    const terms = identifierShadowTerms('Fix refreshAuthToken in src/dev-studio/session_search.ts and HTTPResponseError');
    expect(terms.split(' ')).toEqual(expect.arrayContaining(['refresh', 'auth', 'token', 'src', 'dev', 'studio', 'session', 'search', 'http', 'response', 'error']));
    expect(isLiteralSearchPattern('src/auth/jwt.ts:42')).toBe(true);
    expect(isLiteralSearchPattern('ERR_CONNECTION_REFUSED')).toBe(true);
    expect(planSearchQueries('refresh token bug').plans.map((p) => p.strategy)).toEqual(['phrase', 'and', 'or']);
  });

  it('ranks weighted BM25 (user_text > tool_text), cascades phrase -> AND -> OR, and tail-appends JSONL files safely', () => {
    const tmp = makeTmp('fts5-');
    const dbPath = path.join(tmp, 'search.sqlite');
    const idx = new SessionSearchIndex(dbPath);
    try {
      idx.indexSessionTurns(
        { sessionId: 'sess-user', project: 'api', title: 'Auth fix', branch: 'feat/auth' },
        [{ turnIndex: 0, role: 'user', userText: 'Investigate refreshAuthToken race condition in jwt_handler.ts' }],
      );
      idx.indexSessionTurns(
        { sessionId: 'sess-tool', project: 'api', title: 'Logs', branch: 'chore/logs' },
        [{ turnIndex: 0, role: 'tool', toolText: 'grep output mentioning refreshAuthToken race condition' }],
      );

      // Shadow terms allow phrase search "refresh auth token" to match both camelCase sessions.
      const shadowHit = idx.search('refresh auth token');
      expect(shadowHit.strategy).toBe('phrase');
      expect(shadowHit.hits.length).toBe(2);

      // Weighted BM25 ranks user_text (3.0) ahead of tool_text (1.0).
      const ranked = idx.search('race condition');
      expect(ranked.hits.length).toBe(2);
      expect(ranked.hits[0]!.sessionId).toBe('sess-user');
      expect(ranked.hits[0]!.score).toBeLessThan(ranked.hits[1]!.score);

      // Query planner cascades to OR when one token is missing.
      const orHit = idx.search('refreshAuthToken nonexistentxyz');
      expect(orHit.strategy).toBe('or');
      expect(orHit.hits.length).toBeGreaterThan(0);

      // Incremental tail-append tracking (dev, ino, byte_offset, prefix_hash).
      const jsonl = path.join(tmp, 'sess-log.jsonl');
      fsSync.writeFileSync(jsonl, `${JSON.stringify({ role: 'user', text: 'First turn about alphaModule' })}\n`, 'utf8');
      const first = idx.indexTranscriptFile(jsonl, { sessionId: 'sess-log', project: 'web' });
      expect(first.status).toBe('reindexed');
      expect(first.indexedRows).toBe(1);

      const unchanged = idx.indexTranscriptFile(jsonl, { sessionId: 'sess-log', project: 'web' });
      expect(unchanged.status).toBe('unchanged');

      fsSync.appendFileSync(jsonl, `${JSON.stringify({ role: 'assistant', text: 'Second turn fixed betaWidget' })}\n`, 'utf8');
      const appended = idx.indexTranscriptFile(jsonl, { sessionId: 'sess-log', project: 'web' });
      expect(appended.status).toBe('appended');
      expect(appended.indexedRows).toBe(1);
      expect(idx.search('betaWidget').hits[0]?.sessionId).toBe('sess-log');

      // Truncate/rewrite triggers clean reindex (prefix_hash changed).
      fsSync.writeFileSync(jsonl, `${JSON.stringify({ role: 'user', text: 'Rewritten turn gammaCore' })}\n`, 'utf8');
      const rewritten = idx.indexTranscriptFile(jsonl, { sessionId: 'sess-log', project: 'web' });
      expect(rewritten.status).toBe('reindexed');
      expect(idx.search('betaWidget').hits).toHaveLength(0);
      expect(idx.search('gammaCore').hits[0]?.sessionId).toBe('sess-log');
    } finally {
      idx.close();
    }
  });

  it('builds isolated focused & full handoff snapshots without leaking DB paths or secrets', () => {
    const outDir = makeTmp('handoff-');
    const turns = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: i === 4 ? 'Investigating token sk-ant-api03-secretsecretsecretsecret123456 on checkout flow' : `Turn ${i} details`,
      at: `2026-06-01T10:${String(i).padStart(2, '0')}:00Z`,
    }));

    const focused = buildSessionHandoffSnapshot({
      sessionId: 'local/sess-99',
      title: 'Checkout fix',
      project: 'shop',
      branch: 'feat/checkout',
      turns,
      mode: 'focused',
      focusTopic: 'checkout',
      outDir,
    });
    expect(focused.mode).toBe('focused');
    expect(focused.includedTurns).toBeLessThan(focused.totalTurns);
    expect(fsSync.existsSync(focused.snapshotPath)).toBe(true);
    const md = fsSync.readFileSync(focused.snapshotPath, 'utf8');
    expect(md).not.toContain('sk-ant-api03-secretsecretsecretsecret123456');
    expect(focused.prompt).not.toMatch(/\.sqlite\b/i);

    const full = buildSessionHandoffSnapshot({
      sessionId: 'local/sess-99',
      turns,
      mode: 'full',
      outDir,
    });
    expect(full.includedTurns).toBe(12);
    expect(full.prompt).toContain(full.snapshotPath);
  });
});

describe('Wave 5B: orchestration.ts Decision Gates & Stale-Base Guard', () => {
  it('keeps tasks with open pendingGate blocked in reconcileDag until resolved, and keeps run active', () => {
    const nowIso = '2026-06-01T10:00:00.000Z';
    const run: OrchestrationRun = {
      id: 'run-gate1',
      coordinatorSessionId: 'coord-1',
      objective: 'Ship payment change',
      status: 'running',
      maxConcurrent: 2,
      createdAt: nowIso,
      updatedAt: nowIso,
      tasks: [
        {
          id: 't1', title: 'Confirm pricing migration', spec: 'Migrate tiers', deps: [], model: 'claude:opus',
          worktree: true, status: 'pending', attempts: 0, maxAttempts: 3, updatedAt: nowIso,
          pendingGate: { cardId: 'card_123', question: 'Proceed with tier migration?', options: ['Yes', 'No'], openedAt: 1000 },
        },
        {
          id: 't2', title: 'Update docs', spec: 'Update pricing docs', deps: ['t1'], model: 'claude:sonnet',
          worktree: true, status: 'pending', attempts: 0, maxAttempts: 3, updatedAt: nowIso,
        },
      ],
    };

    const r1 = reconcileDag(run, nowIso);
    expect(run.tasks[0]!.status).toBe('blocked');
    expect(run.tasks[1]!.status).toBe('pending'); // NOT prematurely failed!
    expect(r1.convergence).toBe('active'); // Run stays active while gate is open!

    // Resolve gate manually in DAG state and reconcile:
    delete run.tasks[0]!.pendingGate;
    run.tasks[0]!.status = 'pending';
    const r2 = reconcileDag(run, nowIso);
    expect(run.tasks[0]!.status).toBe('ready');
    expect(r2.unblocked).toContain('t1');
  });

  it('supports OrchestrationDesk.openDecisionGate and resolveDecisionGate end-to-end', async () => {
    const axHome = makeTmp('orch-gate-');
    const changed: string[] = [];
    const forkedPrompts: string[] = [];
    const fakeRunner = {
      deps: { axHome },
      hostId: 'local',
      load: async () => ({ summary: { id: 'coord-1', model: 'claude:opus', repoPath: '/tmp/repo' }, overlay: null }),
      getProject: async () => undefined,
      changed: (id: string) => changed.push(id),
      findReusableChild: async () => undefined,
      fork: async (opts: { prompt: string }) => { forkedPrompts.push(opts.prompt); return { id: `child-${forkedPrompts.length}`, branch: 'feat/t1' }; },
      isRunning: () => false,
      subsessions: { enqueueWake: async () => undefined },
      message: async () => undefined,
    } as unknown as DevRunner;

    const desk = new OrchestrationDesk(fakeRunner);
    const run = await desk.createRun('coord-1', {
      objective: 'Gate workflow',
      tasks: [
        { id: 't1', title: 'Prep', brief: 'Prepare schema', worktree: false },
        { id: 't2', title: 'Apply', brief: 'Apply migration', deps: ['t1'], worktree: false },
      ],
    });

    const gated = await desk.openDecisionGate(run.id, 't2', { cardId: 'card_gate_99', question: 'Apply to staging?', options: ['Apply', 'Skip'] });
    expect(gated?.status).toBe('blocked');
    expect(gated?.pendingGate?.cardId).toBe('card_gate_99');

    // Finish t1; t2 MUST remain blocked because its decision gate is still open.
    await desk.onChildTurnFinished('child-1', { ok: true, text: 'Prep done', orchTask: { runId: run.id, taskId: 't1' } });
    let snap = desk.listRuns('coord-1')[0]!;
    expect(snap.status).toBe('running');
    expect(snap.tasks.find((t) => t.id === 't2')?.status).toBe('blocked');

    // Resolving the gate unblocks and dispatches t2 with the answer!
    const resolved = await desk.resolveDecisionGate('card_gate_99', 'Apply');
    expect(resolved?.taskId).toBe('t2');
    snap = desk.listRuns('coord-1')[0]!;
    expect(snap.tasks.find((t) => t.id === 't2')?.status).toBe('dispatched');
    expect(forkedPrompts.at(-1)).toContain('Answer: Apply');
  });

  it('enforces DISPATCH_STALE_THRESHOLD = 20 in checkStaleBase unless allowStaleBase is true', async () => {
    expect(DISPATCH_STALE_THRESHOLD).toBe(20);

    const stale = await checkStaleBase('/repo', 'main', false, {
      git: async () => ({ ok: true, stdout: '25', stderr: '' }),
    });
    expect(stale.ok).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.behindCount).toBe(25);

    const bypassed = await checkStaleBase('/repo', 'main', true, {
      git: async () => ({ ok: true, stdout: '25', stderr: '' }),
    });
    expect(bypassed.ok).toBe(true);
    expect(bypassed.bypassed).toBe(true);

    const fresh = await checkStaleBase('/repo', 'main', false, {
      git: async () => ({ ok: true, stdout: '4', stderr: '' }),
    });
    expect(fresh.ok).toBe(true);
    expect(fresh.stale).toBe(false);

    const noRemote = await checkStaleBase('/repo', 'main', false, {
      git: async () => ({ ok: false, stdout: '', stderr: 'unknown revision origin/main' }),
    });
    expect(noRemote.ok).toBe(true);
  });
});
