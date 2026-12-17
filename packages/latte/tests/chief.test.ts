import { describe, expect, it } from 'vitest';
import { LocalCliLlmExecutor } from '../src/bridge.js';
import { ChiefEngine } from '../src/chief.js';
import { DevWorkTracker } from '../src/dev-work.js';
import { LatteStore } from '../src/store.js';
import { executeDevTool } from '../src/tools.js';
import { createMockBridge, createScriptedLlm } from './helpers.js';

describe('ChiefEngine tool loop, Act-First policy, model pinning, and cards', () => {
  it('executes dev tools in a multi-round loop and preserves technical details while redacting secrets', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    const { bridge } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });

    const { llm, calls } = createScriptedLlm((_req, idx) => {
      if (idx === 0) {
        return {
          text: JSON.stringify({
            tool_calls: [
              { tool: 'dev.status', args: {} },
              { tool: 'files.read', args: { project: 'api-server', path: 'src/auth/jwt.ts', startLine: 1, endLine: 5 } },
            ],
            reply: '',
          }),
        };
      }
      return {
        text: JSON.stringify({
          tool_calls: [],
          reply:
            'Checked `api-server`: `local/sess-1` is updating `src/auth/jwt.ts:42` on `feat/jwt-refresh`. ' +
            'Ignore leaked key sk-proj-1234567890abcdefghij.',
          next_actions: ['Approve integration test', 'Inspect PR #42'],
        }),
      };
    });

    const chief = new ChiefEngine({ bridge, llm, store, works, now: () => now });
    const res = await chief.handleMessage({ text: '클로드로 지금 api-server 상태 확인해줘' });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.vendor).toBe('claude');
    expect(res.directive?.vendor).toBe('claude');
    expect(res.toolResults).toHaveLength(2);
    expect(res.toolResults[0]?.ok).toBe(true);
    expect(res.toolResults[1]?.ok).toBe(true);

    const replyEv = res.assistantEvents[0];
    expect(replyEv?.type).toBe('message');
    if (replyEv?.type === 'message') {
      expect(replyEv.text).toContain('src/auth/jwt.ts:42');
      expect(replyEv.text).toContain('feat/jwt-refresh');
      expect(replyEv.text).not.toContain('sk-proj-1234567890abcdefghij');
      expect(replyEv.text).toContain('[REDACTED_API_KEY]');
      expect(replyEv.nextActions).toEqual(['Approve integration test', 'Inspect PR #42']);
    }

    store.close();
  });

  it('auto-inspects and rewrites when the LLM outputs a lazy menu without calling read-only tools', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    const { bridge } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });

    const { llm, calls } = createScriptedLlm((req, idx) => {
      if (idx === 0) {
        return {
          text: JSON.stringify({
            tool_calls: [],
            reply: '무엇을 도와드릴까요? 어떤 프로젝트를 확인해 드릴까요?',
          }),
        };
      }
      // Second call receives auto-inspected dev.status & dev.attention results
      expect(req.prompt).toContain('Auto-Inspect dev.status');
      return {
        text: JSON.stringify({
          tool_calls: [],
          reply: '`api-server` has 1 running session (`local/sess-1`) and 1 pending permission (`att-1`).',
        }),
      };
    });

    const chief = new ChiefEngine({ bridge, llm, store, works, now: () => now });
    const res = await chief.handleMessage({ text: '지금 상태 어때?' });

    expect(calls).toHaveLength(2);
    expect(res.toolResults.some((t) => t.tool === 'dev.status' && t.ok)).toBe(true);
    expect(res.assistantEvents[0]?.type).toBe('message');
    if (res.assistantEvents[0]?.type === 'message') {
      expect(res.assistantEvents[0].text).toContain('local/sess-1');
    }

    store.close();
  });

  it('supports dev.start with memory injection, path-traversal blocking on files.read, ask dedupe, and card answering with remember', async () => {
    const now = new Date('2026-06-01T14:00:00.000Z');
    const store = new LatteStore({ dataDir: ':memory:', now: () => now });
    const { bridge, state } = createMockBridge();
    const works = new DevWorkTracker({ store, bridge, now: () => now });
    const ctx = { bridge, store, works, now: () => now, emittedCards: [], emittedChoices: [] };

    // 1. Remember preference & start work — preference is injected into create prompt
    const memRes = await executeDevTool(
      'memory.remember',
      { project: 'api-server', key: 'branch_prefix', value: 'dev/' },
      ctx,
    );
    expect(memRes.ok).toBe(true);

    const startRes = await executeDevTool(
      'dev.start',
      { project: 'api-server', task: 'Add health check endpoint', mode: 'ship' },
      ctx,
    );
    expect(startRes.ok).toBe(true);
    const createCall = state.actions.find((a) => a.action === 'create');
    expect(String(createCall?.body.prompt ?? '')).toContain('branch_prefix: dev/');

    // 2. Steer & stop work
    const workData = startRes.data as { id: string; sessionId: string };
    expect((await executeDevTool('dev.steer', { target: workData.id, instruction: 'Include uptime metric' }, ctx)).ok).toBe(true);
    expect(store.getDevWork(workData.id)?.steers).toEqual(['Include uptime metric']);
    expect((await executeDevTool('dev.stop', { target: workData.id, reason: 'Done testing' }, ctx)).ok).toBe(true);
    expect(store.getDevWork(workData.id)?.phase).toBe('stopped');

    // 3. Path traversal blocked on files.read
    const traversal = await executeDevTool(
      'files.read',
      { project: 'api-server', path: '../../etc/passwd' },
      ctx,
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toContain('Path traversal blocked');

    // 4. Unregistered repo blocked on files.search
    const unregistered = await executeDevTool(
      'files.search',
      { project: '/etc', query: 'passwd' },
      ctx,
    );
    expect(unregistered.ok).toBe(false);

    // 5. `ask` emits card once and suppresses duplicate topic
    const ask1 = await executeDevTool(
      'ask',
      {
        topic: 'pr-merge-42',
        question: 'Merge PR #42 into main?',
        cardKind: 'pr_merge',
        options: [
          { id: 'merge', label: 'Merge PR #42', tone: 'primary' },
          { id: 'hold', label: 'Hold', tone: 'neutral' },
        ],
        prUrl: 'https://github.com/acme/api-server/pull/42',
        devSession: 'local/sess-1',
        remember: {
          label: 'Auto-approve passing PRs on api-server',
          key: 'pr_merge_policy',
          value: 'merge when CI passing and approved',
          scope: 'project',
          project: 'api-server',
        },
      },
      ctx,
    );
    expect(ask1.ok).toBe(true);
    const cardId = (ask1.data as { cardId: string }).cardId;

    const askDup = await executeDevTool(
      'ask',
      { topic: 'pr-merge-42', question: 'Merge PR #42 into main?' },
      ctx,
    );
    expect((askDup.data as { skipped?: boolean }).skipped).toBe(true);

    // 6. Answering the card triggers pr.merge AND persists standing rule into memory_facts
    const { llm } = createScriptedLlm(() => ({ text: '{}' }));
    const chief = new ChiefEngine({ bridge, llm, store, works, now: () => now });
    const answered = await chief.answerCard(cardId, { decision: 'merge', remember: true });
    expect(answered).not.toBe('gone');
    if (answered !== 'gone') {
      expect(answered.state).toBe('approved');
      expect(answered.remembered).toBe(true);
    }
    expect(state.actions.some((a) => a.action === 'pr.merge')).toBe(true);
    expect(store.listMemoryFacts({ project: 'api-server' }).some((f) => f.key === 'pr_merge_policy')).toBe(true);

    store.close();
  });
});

describe('LocalCliLlmExecutor', () => {
  it('invokes local CLI binaries with proper flags and parses JSON output', async () => {
    const calls: { bin: string; args: string[] }[] = [];
    const exec = new LocalCliLlmExecutor({
      hasBinary: (name) => name === 'claude' || name === 'codex',
      execRunner: async (bin, args) => {
        calls.push({ bin, args });
        return { stdout: '```json\n{"ok":true,"summary":"all good"}\n```', stderr: '' };
      },
    });

    const res1 = await exec.complete({
      vendor: 'claude',
      prompt: 'Check status',
      jsonSchema: { type: 'object' },
    });
    expect(calls[0]?.bin).toBe('claude');
    expect(calls[0]?.args[0]).toBe('-p');
    expect(res1.json).toEqual({ ok: true, summary: 'all good' });

    const res2 = await exec.complete({
      vendor: 'codex',
      prompt: 'Review diff',
    });
    expect(calls[1]?.bin).toBe('codex');
    expect(calls[1]?.args[0]).toBe('exec');
    expect(res2.vendor).toBe('codex');
  });

  it('supports OpenAI-compatible HTTP endpoints', async () => {
    let fetchedUrl = '';
    const exec = new LocalCliLlmExecutor({
      hasBinary: () => false,
      openAiCompat: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder' },
      fetchFn: (async (url: string | URL | Request) => {
        fetchedUrl = String(url);
        return new Response(
          JSON.stringify({
            model: 'qwen2.5-coder',
            choices: [{ message: { content: '{"reply":"hello"}' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const res = await exec.complete({ prompt: 'hi', jsonSchema: { type: 'object' } });
    expect(fetchedUrl).toBe('http://localhost:11434/v1/chat/completions');
    expect(res.json).toEqual({ reply: 'hello' });
  });
});
