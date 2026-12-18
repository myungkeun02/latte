import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentPool } from '../src/dev-studio/agents/pool.js';
import type { AgentConnection, AgentSpec, AgentTurnInput, AgentTurnResult } from '../src/dev-studio/agents/types.js';
import { DevRunner } from '../src/dev-studio/runner.js';
import { LocalDevService } from '../src/dev-studio/service.js';

class FakeConn implements AgentConnection {
  readonly vendor;
  ref?: string;
  alive = false;
  busy = false;
  lastUsed = Date.now();
  script?: (input: AgentTurnInput, self: FakeConn) => Promise<AgentTurnResult>;
  private cancelHook?: () => void;

  constructor(readonly spec: AgentSpec, id: number) {
    this.vendor = spec.model.vendor;
    this.ref = spec.resumeId ?? `fake-${id}`;
  }

  async start(): Promise<void> {
    this.alive = true;
  }

  async prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    this.busy = true;
    this.lastUsed = Date.now();
    try {
      if (this.script) return await this.script(input, this);
      input.onEvent({ kind: 'delta', text: 'done' });
      return { ok: true, text: 'done' };
    } finally {
      this.busy = false;
      this.cancelHook = undefined;
      this.lastUsed = Date.now();
    }
  }

  onCancel(fn: () => void): void {
    this.cancelHook = fn;
  }

  cancel(): void {
    this.cancelHook?.();
  }

  close(): void {
    this.alive = false;
  }
}

async function until(fn: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

describe('Mid-turn follow-up messaging & steering resilience', () => {
  it('AgentPool tracks hasBusy and rejects concurrent acquire on a busy resumeId instead of spawning a duplicate CLI', async () => {
    const busyConn = new FakeConn(
      {
        model: { id: 'claude:sonnet', vendor: 'claude', model: 'sonnet', label: 'Claude Sonnet', summary: '' },
        cwd: '/tmp',
        readOnly: false,
        resumeId: 'cl-live-1',
      },
      1,
    );
    busyConn.busy = true;
    const pool = new AgentPool({ factory: () => busyConn });
    const first = await pool.acquire('studio:s1', busyConn.spec);
    expect(first.conn).toBe(busyConn);
    expect(pool.hasBusy('studio:s1')).toBe(true);

    await expect(pool.acquire('studio:s1', busyConn.spec)).rejects.toMatchObject({ code: 'busy' });

    busyConn.busy = false;
    expect(pool.hasBusy('studio:s1')).toBe(false);
    const reused = await pool.acquire('studio:s1', busyConn.spec);
    expect(reused.reused).toBe(true);
    expect(reused.conn).toBe(busyConn);
    pool.closeAll();
  });

  it('queues mid-turn follow-up messages cleanly and switches turns via 바로 실행 without fake disconnect errors', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-midturn-'));
    const axHome = path.join(home, '.ax-devstudio');
    const repo = path.join(home, 'dev', 'demo');
    await fs.mkdir(repo, { recursive: true });

    const seenPrompts: string[] = [];
    const gates: Array<(cancelled: boolean) => void> = [];
    let seq = 0;

    const pool = new AgentPool({
      factory: (spec) => {
        const c = new FakeConn(spec, ++seq);
        c.script = async (input, self) => {
          seenPrompts.push(input.text);
          input.onEvent({ kind: 'delta', text: `응답 #${seenPrompts.length}` });
          let cancelled = false;
          await new Promise<void>((resolve) => {
            const done = (wasCancelled: boolean) => {
              cancelled = wasCancelled;
              resolve();
            };
            gates.push(done);
            self.onCancel(() => done(true));
          });
          return cancelled ? { ok: false, cancelled: true } : { ok: true, text: `응답 #${seenPrompts.length}` };
        };
        return c;
      },
    });

    const svc = new LocalDevService({
      axHome,
      userHome: home,
      extraRoots: [repo],
      codexEnabled: false,
      persistCache: false,
      agyQuotaPoll: false,
      codexQuotaPoll: false,
      opencodeStatsPoll: false,
    });
    // Swap runner agents with our deterministic fake pool for mid-turn testing.
    const runner = new DevRunner({ axHome, userHome: home, extraRoots: [repo], agents: pool, codexEnabled: false });
    (svc as unknown as { runner: DevRunner }).runner = runner;

    cleanups.push(async () => {
      svc.stopAgyQuotaPoller();
      runner.subsessions.close();
      pool.closeAll();
      await runner.idle();
      await fs.rm(home, { recursive: true, force: true });
    });

    const created = (await svc.act('create', { repoPath: repo, prompt: '첫 번째 작업', models: ['claude:sonnet'] })) as {
      sessionId: string;
    };
    const sessionId = created.sessionId;
    await until(() => seenPrompts.length === 1);
    expect(runner.isBusy(sessionId)).toBe(true);

    // Send two follow-up messages mid-turn: both queue immediately without disconnecting or blocking.
    const q1 = (await svc.act('send', { sessionId, prompt: '두 번째 추가 지시' })) as {
      queued?: { id: string; text: string };
      queue?: Array<{ id: string; text: string }>;
      session?: { id: string; status: string };
    };
    expect(q1.queued?.text).toBe('두 번째 추가 지시');
    expect(q1.queue?.map((x) => x.text)).toEqual(['두 번째 추가 지시']);
    expect(q1.session?.id).toBe(sessionId);

    const q2 = (await svc.act('send', { sessionId, prompt: '긴급 조향 지시' })) as {
      queued?: { id: string; text: string };
      queue?: Array<{ id: string; text: string }>;
    };
    expect(q2.queue?.map((x) => x.text)).toEqual(['두 번째 추가 지시', '긴급 조향 지시']);

    // Steering ("바로 실행"): switches cleanly to q2 without marking turn 1 as an error or appending a disconnect message.
    const steer = (await svc.act('queue', { sessionId, id: q2.queued!.id, op: 'now' })) as {
      interrupted: boolean;
      queue: Array<{ text: string }>;
    };
    expect(steer.interrupted).toBe(true);
    expect(steer.queue.map((x) => x.text)).toEqual(['긴급 조향 지시', '두 번째 추가 지시']);

    await until(() => seenPrompts.length === 2);
    expect(seenPrompts[1]).toContain('긴급 조향 지시');
    gates[1]!(false);

    await until(() => seenPrompts.length === 3);
    expect(seenPrompts[2]).toContain('두 번째 추가 지시');
    gates[2]!(false);

    await runner.idle();

    const loaded = await runner.load(sessionId);
    const assistantTurns = (loaded?.turns ?? []).filter((t) => t.role === 'assistant');
    expect(assistantTurns.length).toBe(3);
    expect(assistantTurns[0]?.status).toBe('done');
    expect(assistantTurns[0]?.aborted).toBeUndefined();
    expect(assistantTurns[0]?.text).not.toContain('실행 오류');
    expect(assistantTurns[1]?.status).toBe('done');
    expect(assistantTurns[2]?.status).toBe('done');
  });
});
