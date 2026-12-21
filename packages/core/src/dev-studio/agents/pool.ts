/**
 * Live agent processes, one per conversation: a turn that continues CLI session X (same session, vendor, model and
 * mode) reuses the process already holding X, so the second message answers without a new process, a new login
 * check or a history reload. A process that exited is started again with `resumeId` (the CLI reloads its own
 * history). Idle ones are closed after a while; at most `max` stay alive (least recently used goes first). A process
 * whose background tasks have not reported back is not idle: closing it would lose them (it is closed once they end,
 * or after `backgroundMs`). Output a process produces with no owner turn goes to `onSelfTurn` (an agent-started turn).
 */
import { AcpConnection } from './acp.js';
import { isAcpVendor } from './acp-registry.js';
import { AgyConnection } from './agy.js';
import { ApiAgentConnection, type ApiAgentDeps } from './api-agent.js';
import { ApiChatConnection } from './api-chat.js';
import { ClaudeConnection } from './claude.js';
import { CodexConnection } from './codex.js';
import type { DevRateLimitReading } from '../types.js';
import type { AgentConnection, AgentSpec, SelfTurnSink } from './types.js';
import type { WireFactory } from './wire.js';

export type ConnectionFactory = (spec: AgentSpec) => AgentConnection;

export function defaultConnectionFactory(wire?: WireFactory, apiChat?: ApiAgentDeps): ConnectionFactory {
  const chatDeps: ApiAgentDeps = apiChat ?? { providerKey: async () => undefined };
  return (spec) => {
    const v = spec.model.vendor;
    if (v === 'claude') return new ClaudeConnection(spec, wire);
    if (v === 'codex') return new CodexConnection(spec, wire);
    if (v === 'agy') return new AgyConnection(spec, wire);
    if (v === 'deepseek') {
      return spec.chatOnly
        ? new ApiChatConnection('deepseek', spec, chatDeps)
        : new ApiAgentConnection('deepseek', spec, chatDeps);
    }
    // Kimi CLI (`kimi:default`, empty model) always uses local ACP; explicit API models (`kimi:kimi-k2.5`) use Moonshot HTTPS API.
    if (v === 'kimi') {
      if (!spec.model.model.trim()) return new AcpConnection('kimi', spec, wire);
      return spec.chatOnly
        ? new ApiChatConnection('kimi', spec, chatDeps)
        : new ApiAgentConnection('kimi', spec, chatDeps);
    }
    if (isAcpVendor(v)) return new AcpConnection(v, spec, wire);
    return new AgyConnection(spec, wire);
  };
}

interface Entry {
  owner: string;
  conn: AgentConnection;
  /** Monotonic timestamp (ms) matching `lastSeenWall` for sleep-immune idle tracking. */
  lastUsedMono: number;
  /** Snapshot of `conn.lastUsed` when `lastUsedMono` was last synchronized. */
  lastSeenWall: number;
  /** set while the process is still starting */
  ready?: Promise<void>;
  /** started by a warm-up (no turn waits on it yet) */
  warm?: boolean;
  /** its settings or conversation went out of date while it was starting: closed as soon as the start settles */
  stale?: boolean;
  /** out of date but its background tasks still run: never handed out, closed once they report back */
  retiring?: boolean;
}

/** Background tasks still running in a process (their end would never reach anyone if it closed). */
function pending(c: AgentConnection): boolean { return (c.pendingTasks ?? 0) > 0; }

/** The conversation a process holds; while it is still starting, the one it was asked to continue. */
function refOf(e: Entry): string | undefined { return e.conn.ref ?? e.conn.spec.resumeId; }

/** A process nobody may take any more: idle ones close now, warm-ups still starting close once their start settles. */
function retire(e: Entry): void {
  if (e.ready) {
    if (e.warm) e.stale = true;
    else e.retiring = true;
    return;
  }
  // a running turn keeps its process until it ends; background tasks until they report back (sweep closes it then)
  if (e.conn.busy || pending(e.conn)) { e.retiring = true; return; }
  e.conn.close();
}

export interface AgentPoolOptions {
  factory?: ConnectionFactory;
  /** Close a process idle this long (default 30 min). */
  idleMs?: number;
  /** Soft cap on live idle+active processes (default 8). */
  max?: number;
  /** Hard cap on total live processes (including busy/pending); rejects new spawns once reached (default max(2*max, max+4)). */
  hardMax?: number;
  /** How long an idle process with background tasks still running is kept (default 6 h). */
  backgroundMs?: number;
  /** Post-sleep grace window when a wall-clock jump is detected (default 5 min). */
  wakeGraceMs?: number;
  /** Injectable wall + monotonic clock for sleep/wake testing. */
  clock?: () => { wall: number; mono: number };
}

/** Wall-clock jump beyond monotonic elapsed that signals OS suspend/sleep (2 min). */
const SLEEP_JUMP_MS = 120_000;
const defaultClock = () => ({ wall: Date.now(), mono: Number(process.hrtime.bigint() / 1_000_000n) });

/** Opens an agent-started turn for `owner` (a dev session id) on `conn` (see SelfTurnSink). */
export type SelfTurnHandler = (owner: string, conn: AgentConnection) => SelfTurnSink | undefined;

export class AgentPool {
  private entries: Entry[] = [];
  private readonly factory: ConnectionFactory;
  private readonly idleMs: number;
  private readonly max: number;
  private readonly hardMax: number;
  private readonly backgroundMs: number;
  private readonly wakeGraceMs: number;
  private readonly clock: () => { wall: number; mono: number };
  private lastClock: { wall: number; mono: number };
  private wakeGraceUntil = 0;
  private timer?: NodeJS.Timeout;
  /** Set by the runner: shows the turns processes start on their own. */
  onSelfTurn?: SelfTurnHandler;
  /** Set by the runner: the background-task count of `owner`'s processes changed. */
  onTasksChanged?: (owner: string) => void;
  /** Set by the runner: a live CLI reported subscription window rate limits. */
  onRateLimit?: (owner: string, reading: DevRateLimitReading) => void;

  constructor(o: AgentPoolOptions = {}) {
    this.factory = o.factory ?? defaultConnectionFactory();
    this.idleMs = o.idleMs ?? 30 * 60_000;
    this.max = Math.max(1, o.max ?? 8);
    this.hardMax = Math.max(this.max, o.hardMax ?? Math.max(this.max * 2, this.max + 4));
    this.backgroundMs = o.backgroundMs ?? 6 * 3600_000;
    this.wakeGraceMs = o.wakeGraceMs ?? 5 * 60_000;
    this.clock = o.clock ?? defaultClock;
    this.lastClock = this.clock();
  }

  /** Background tasks still running in the processes of a dev session. */
  pendingTasks(owner: string): number {
    return this.entries.filter((e) => e.owner === owner && e.conn.alive).reduce((n, e) => n + (e.conn.pendingTasks ?? 0), 0);
  }

  /** True when any live process owned by `owner` is currently executing a turn (owner or agent-started self-turn). */
  hasBusy(owner: string): boolean {
    return this.entries.some((e) => e.owner === owner && e.conn.alive && e.conn.busy);
  }

  get size(): number { return this.entries.length; }

  private same(e: Entry, owner: string, spec: AgentSpec): boolean {
    const s = e.conn.spec;
    return e.owner === owner && s.model.id === spec.model.id && s.readOnly === spec.readOnly && s.cwd === spec.cwd
      && (s.attachDir ?? '') === (spec.attachDir ?? '') && !!s.plan === !!spec.plan && !!s.bypass === !!spec.bypass && (s.effort ?? '') === (spec.effort ?? '')
      && !!s.mcp === !!spec.mcp && !!s.isolated === !!spec.isolated && (s.account ?? '') === (spec.account ?? '')
      && (s.env?.AX_SUB_TOKEN ?? '') === (spec.env?.AX_SUB_TOKEN ?? '')
      && !!s.chatOnly === !!spec.chatOnly;
  }

  /**
   * The live process for `owner` (a dev session id) continuing `spec.resumeId`, or a new one. A new conversation
   * (no resumeId) always gets a new process. Never hands out a busy one.
   */
  async acquire(owner: string, spec: AgentSpec, o: { warm?: boolean } = {}): Promise<{ conn: AgentConnection; reused: boolean }> {
    this.sweep();
    if (spec.resumeId) {
      // a start already under way for this conversation is shared (one start per conversation; the runner runs one
      // turn per session at a time, so two callers never prompt the same process at once)
      const hit = this.entries.find((e) => this.same(e, owner, spec) && !e.stale && !e.retiring && (e.conn.alive || !!e.ready) && !e.conn.busy
        && refOf(e) === spec.resumeId);
      if (hit) {
        if (!o.warm) delete hit.warm;
        // still booting (a warm-up started it a moment ago): share that start instead of a second process
        if (hit.ready) await hit.ready.catch(() => undefined);
        if (!hit.stale && !hit.retiring && hit.conn.alive && !hit.conn.busy && this.entries.includes(hit)) {
          const sample = this.clock();
          hit.lastUsedMono = sample.mono;
          hit.lastSeenWall = hit.conn.lastUsed;
          return { conn: hit.conn, reused: true };
        }
      }
      // Never retire a busy connection for the same resumeId and spawn a concurrent second CLI process on it:
      // two processes resuming the same CLI conversation race on the transcript and drop the session.
      const busySame = this.entries.find((e) => e.owner === owner && refOf(e) === spec.resumeId && e.conn.vendor === spec.model.vendor && !!e.conn.spec.chatOnly === !!spec.chatOnly && e.conn.alive && e.conn.busy);
      if (busySame) {
        throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '이 세션은 이미 실행 중이에요. 대기열에 넣어 차례로 실행할게요.' });
      }
      // the same conversation kept with other settings (mode / effort changed): its memory would go stale, close it.
      // Keep `chatOnly` (single-shot review/consult) entries separate from normal agent entries so interleaved
      // review/consult turns do not evict an active API agent's in-memory conversation history.
      for (const e of this.entries) {
        if (e !== hit && e.owner === owner && refOf(e) === spec.resumeId && e.conn.vendor === spec.model.vendor && !!e.conn.spec.chatOnly === !!spec.chatOnly) retire(e);
      }
      this.entries = this.entries.filter((e) => e.conn.alive || e.ready);
    }
    if (this.entries.length >= this.hardMax) {
      // First try to reclaim any idle entries (including idle background-task entries if strictly needed to stay under hardMax).
      this.evictForHardCap();
      if (this.entries.length >= this.hardMax) {
        throw Object.assign(new Error(`AgentPool hardMax (${this.hardMax}) reached`), {
          status: 503,
          code: 'pool_full',
          easy: '동시에 실행 중인 에이전트가 너무 많아요. 잠시 뒤 다시 시도해 주세요.',
        });
      }
    }
    const conn = this.factory(spec);
    conn.onSelfTurn = () => this.onSelfTurn?.(owner, conn);
    conn.onTasksChanged = () => this.onTasksChanged?.(owner);
    conn.onRateLimit = (reading) => this.onRateLimit?.(owner, reading);
    const sample = this.clock();
    const entry: Entry = {
      owner,
      conn,
      lastUsedMono: sample.mono,
      lastSeenWall: conn.lastUsed,
      ...(o.warm ? { warm: true } : {}),
    };
    entry.ready = conn.start();
    this.entries.push(entry);
    try {
      await entry.ready;
    } catch (e) {
      this.entries = this.entries.filter((x) => x !== entry);
      throw e;
    } finally {
      delete entry.ready;
    }
    if (entry.stale || !conn.alive || !this.entries.includes(entry)) {
      // a warm-up overtaken by a settings change, or a process evicted by closeOwner/discard mid-start: never kept
      conn.close();
      this.entries = this.entries.filter((x) => x !== entry);
      throw Object.assign(new Error('stale warm-up'), { code: 'stale' });
    }
    this.trim(conn);
    this.schedule();
    return { conn, reused: false };
  }

  /** Closes the idle processes of a dev session (its settings changed or its conversation was reset). */
  closeIdle(owner: string): void {
    for (const e of this.entries) if (e.owner === owner) retire(e);
    this.entries = this.entries.filter((e) => e.conn.alive || e.ready);
  }

  /** Closes one process now (e.g. it continues a session the owner also uses in another app). */
  discard(conn: AgentConnection): void {
    conn.close();
    this.entries = this.entries.filter((e) => e.conn !== conn);
  }

  /** Closes every process of a dev session (deleted session, repo gone…). */
  closeOwner(owner: string): void {
    for (const e of this.entries.filter((x) => x.owner === owner)) e.conn.close();
    this.entries = this.entries.filter((x) => x.owner !== owner);
  }

  closeAll(): void {
    for (const e of this.entries) e.conn.close();
    this.entries = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * Drops dead processes and closes idle ones. One whose background tasks still run stays (up to `backgroundMs`):
   * when they report back, the CLI goes on with their results (an agent-started turn).
   * If wall-clock jumped ahead of monotonic time (macOS sleep), grants a wake grace window so healthy
   * connections are not mass-evicted on the first tick after wake.
   */
  sweep(nowArg?: number): void {
    const sample = this.clock();
    const now = nowArg ?? sample.wall;
    // Detect real OS sleep/suspend (wall clock jumped far ahead of monotonic clock) only on live/clock-driven ticks.
    if (nowArg === undefined) {
      const wallDelta = now - this.lastClock.wall;
      const monoDelta = sample.mono - this.lastClock.mono;
      if (wallDelta - monoDelta >= SLEEP_JUMP_MS && this.wakeGraceMs > 0) {
        this.wakeGraceUntil = Math.max(this.wakeGraceUntil, now + this.wakeGraceMs);
      }
      this.lastClock = { wall: now, mono: sample.mono };
    }
    const inWakeGrace = nowArg === undefined && now < this.wakeGraceUntil;
    for (const e of this.entries) {
      if (e.ready || !e.conn.alive) continue;
      if (e.conn.busy || e.conn.lastUsed !== e.lastSeenWall) {
        e.lastSeenWall = e.conn.lastUsed;
        e.lastUsedMono = sample.mono;
      }
      if (e.conn.busy) continue;
      if (e.retiring && !pending(e.conn)) { e.conn.close(); continue; }
      if (inWakeGrace) continue;
      const idle = nowArg !== undefined
        ? now - e.conn.lastUsed
        : Math.max(0, sample.mono - e.lastUsedMono);
      if (pending(e.conn) ? idle > this.backgroundMs : idle > this.idleMs) e.conn.close();
    }
    this.entries = this.entries.filter((e) => e.conn.alive || e.ready);
  }

  private evictForHardCap(): void {
    const idleNoPending = this.entries
      .filter((e) => !e.conn.busy && !e.ready && !pending(e.conn))
      .sort((a, b) => a.lastUsedMono - b.lastUsedMono);
    while (this.entries.length >= this.hardMax && idleNoPending.length) {
      const e = idleNoPending.shift()!;
      e.conn.close();
      this.entries = this.entries.filter((x) => x !== e);
    }
    if (this.entries.length < this.hardMax) return;
    const idleWithPending = this.entries
      .filter((e) => !e.conn.busy && !e.ready)
      .sort((a, b) => a.lastUsedMono - b.lastUsedMono);
    while (this.entries.length >= this.hardMax && idleWithPending.length) {
      const e = idleWithPending.shift()!;
      e.conn.close();
      this.entries = this.entries.filter((x) => x !== e);
    }
  }

  private trim(keep: AgentConnection): void {
    const idle = this.entries.filter((e) => e.conn !== keep && !e.conn.busy && !e.ready && !pending(e.conn)).sort((a, b) => a.lastUsedMono - b.lastUsedMono);
    while (this.entries.length > this.max && idle.length) {
      const e = idle.shift()!;
      e.conn.close();
      this.entries = this.entries.filter((x) => x !== e);
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweep();
      if (this.entries.length) this.schedule();
    }, Math.min(this.idleMs, 60_000));
    this.timer.unref?.();
  }
}
