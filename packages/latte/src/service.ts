/**
 * High-level `LatteService` facade assembling all Dev Latte components cleanly
 * for embedding inside `@ax-devstudio/daemon` or running standalone.
 */

import type { DevStudioBridge, LlmExecutor } from './bridge.js';
import { ChiefEngine, type AnswerCardResult, type ChiefEngineOptions, type HandleMessageResult, type IncomingMessageInput } from './chief.js';
import { DevWorkTracker } from './dev-work.js';
import { LatteAskEngine, type StartLatteAskInput } from './latte-ask.js';
import { ProactiveEngine, type ProactiveRules } from './proactive.js';
import { LatteStore } from './store.js';
import type {
  AppEvent,
  CardAnswerBody,
  DevWork,
  LatteAskAnswer,
  MemoryFact,
  StoredCard,
} from './types.js';

export interface LatteServiceOptions {
  /** Base data directory (`<dataDir>/latte/latte.db`), or `':memory:'` for ephemeral/test mode. */
  dataDir: string;
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  now?: () => Date;
  proactiveRules?: Partial<ProactiveRules>;
  /** Proactive flush interval in ms when `start()` is called (default: 30_000; 0 disables timer). */
  proactiveFlushIntervalMs?: number;
  /** DevWork reconciliation tick interval in ms when `start()` is called (default: 30_000; 0 disables timer). */
  workTickIntervalMs?: number;
  maxToolRounds?: number;
  disabledVendors?: ChiefEngineOptions['disabledVendors'];
}

export interface LatteViewSnapshot {
  events: AppEvent[];
  openCards: StoredCard[];
  devWorks: DevWork[];
  memoryCount: number;
  latestSeq: number;
}

export class LatteService {
  readonly store: LatteStore;
  readonly works: DevWorkTracker;
  readonly chief: ChiefEngine;
  readonly proactive: ProactiveEngine;
  readonly ask: LatteAskEngine;
  private readonly bridge: DevStudioBridge;
  private readonly workTickIntervalMs: number;
  private workTimer: ReturnType<typeof setInterval> | null = null;
  private unsubWorksBridge: (() => void) | null = null;

  constructor(opts: LatteServiceOptions) {
    this.bridge = opts.bridge;
    this.workTickIntervalMs = opts.workTickIntervalMs ?? 30_000;
    this.store = new LatteStore({ dataDir: opts.dataDir, now: opts.now });

    // Wire ProactiveEngine before DevWorkTracker callback triggers
    this.proactive = new ProactiveEngine({
      store: this.store,
      bridge: opts.bridge,
      rules: opts.proactiveRules,
      now: opts.now,
      flushIntervalMs: opts.proactiveFlushIntervalMs,
    });

    this.works = new DevWorkTracker({
      store: this.store,
      bridge: opts.bridge,
      now: opts.now,
      onTransition: (ev) => {
        this.proactive.onWorkTransition(ev);
      },
    });

    this.chief = new ChiefEngine({
      bridge: opts.bridge,
      llm: opts.llm,
      store: this.store,
      works: this.works,
      now: opts.now,
      maxToolRounds: opts.maxToolRounds,
      disabledVendors: opts.disabledVendors,
    });

    this.ask = new LatteAskEngine({
      bridge: opts.bridge,
      llm: opts.llm,
      store: this.store,
      works: this.works,
      now: opts.now,
    });
  }

  /** Starts live subscriptions (DevStudio summaries, proactive flushes, DevWork ticks). */
  start(): void {
    this.proactive.start();
    if (!this.unsubWorksBridge) {
      this.unsubWorksBridge = this.bridge.subscribeSummaries((ev) => {
        void this.works.handleSummaryEvent(ev);
      });
    }
    if (!this.workTimer && this.workTickIntervalMs > 0) {
      this.workTimer = setInterval(() => {
        void this.works.tick();
      }, this.workTickIntervalMs);
      this.workTimer.unref?.();
    }
  }

  /** Stops timers/subscriptions and closes the SQLite store. */
  stop(): void {
    this.proactive.stop();
    if (this.unsubWorksBridge) {
      this.unsubWorksBridge();
      this.unsubWorksBridge = null;
    }
    if (this.workTimer) {
      clearInterval(this.workTimer);
      this.workTimer = null;
    }
    this.store.close();
  }

  handleMessage(input: IncomingMessageInput): Promise<HandleMessageResult> {
    return this.chief.handleMessage(input);
  }

  answerCard(cardId: string, body: CardAnswerBody): Promise<AnswerCardResult | 'gone'> {
    return this.chief.answerCard(cardId, body);
  }

  startInlineAsk(input: StartLatteAskInput): { id: string } | 'busy' {
    return this.ask.startAsk(input);
  }

  waitForInlineAsk(id: string, waitMs = 25_000): Promise<LatteAskAnswer | undefined> {
    return this.ask.waitForAsk(id, waitMs);
  }

  getView(opts: { limit?: number; afterSeq?: number } = {}): LatteViewSnapshot {
    return {
      events: this.store.listEvents({ limit: opts.limit ?? 80, afterSeq: opts.afterSeq }),
      openCards: this.store.listOpenCards(),
      devWorks: this.works.listWorks({ limit: 30 }),
      memoryCount: this.store.countMemoryFacts(),
      latestSeq: this.store.getLatestSeq(),
    };
  }

  listMemory(opts?: { project?: string; scope?: 'global' | 'project' }): MemoryFact[] {
    return this.store.listMemoryFacts(opts);
  }

  deleteMemory(idOrKey: string, project?: string): boolean {
    return this.store.deleteMemoryFact(idOrKey, project);
  }
}
