/**
 * High-level `LatteService` facade assembling all Dev Latte components cleanly
 * for embedding inside `@ax-devstudio/daemon` or running standalone.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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
  MessageAttachment,
  StoredCard,
} from './types.js';

export const MAX_LATTE_ATTACH_BYTES = 12 * 1024 * 1024;
export const LATTE_ATTACH_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;
const LATTE_ATTACH_KEEP_MS = 30 * 86_400_000;
const LATTE_BLOCKED_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.dmg', '.pkg', '.msi', '.app', '.bat', '.cmd', '.com', '.scr']);
const LATTE_SAFE_EXT_RE = /^\.[a-z0-9]{1,12}$/;
const LATTE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|tiff?|bmp|ico|avif)$/i;
const LATTE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/zip': '.zip',
};

export class LatteAttachmentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LatteAttachmentError';
  }
}

interface StoredLatteAttachMeta {
  id: string;
  name: string;
  contentType: string;
  size: number;
  kind: 'image' | 'file';
  file: string;
  createdAt: string;
}

export interface LatteServiceOptions {
  /** Base data directory (`<dataDir>/latte/latte.db`), or `':memory:'` for ephemeral/test mode. */
  dataDir: string;
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  now?: () => Date;
  proactiveRules?: Partial<ProactiveRules>;
  /** Proactive flush interval in ms when `start()` is called (default: 30_000; 0 disables timer). */
  proactiveFlushIntervalMs?: number;
  /** Periodic usage-limit check interval in ms when `start()` is called (default: 5 min; 0 disables timer). */
  proactiveUsageCheckIntervalMs?: number;
  /** DevWork reconciliation tick interval in ms when `start()` is called (default: 30_000; 0 disables timer). */
  workTickIntervalMs?: number;
  /** Periodic card expiry sweep interval in ms when `start()` is called (default: 60_000; 0 disables timer). */
  cardExpiryIntervalMs?: number;
  /** Periodic SQLite retention pruning interval in ms when `start()` is called (default: 6h; 0 disables timer). */
  pruneIntervalMs?: number;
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
  private readonly dataDir: string;
  private readonly nowFn: () => Date;
  private readonly memoryAttachments = new Map<string, { meta: MessageAttachment; bytes: Buffer }>();
  private readonly workTickIntervalMs: number;
  private readonly cardExpiryIntervalMs: number;
  private readonly pruneIntervalMs: number;
  private workTimer: ReturnType<typeof setInterval> | null = null;
  private cardExpiryTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private unsubWorksBridge: (() => void) | null = null;

  constructor(opts: LatteServiceOptions) {
    this.bridge = opts.bridge;
    this.dataDir = opts.dataDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.workTickIntervalMs = opts.workTickIntervalMs ?? 30_000;
    this.cardExpiryIntervalMs = opts.cardExpiryIntervalMs ?? 60_000;
    this.pruneIntervalMs = opts.pruneIntervalMs ?? 6 * 3_600_000;
    this.store = new LatteStore({ dataDir: opts.dataDir, now: opts.now });

    // Wire ProactiveEngine before DevWorkTracker callback triggers
    this.proactive = new ProactiveEngine({
      store: this.store,
      bridge: opts.bridge,
      rules: opts.proactiveRules,
      now: opts.now,
      flushIntervalMs: opts.proactiveFlushIntervalMs,
      usageCheckIntervalMs: opts.proactiveUsageCheckIntervalMs,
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
      resolveAttachment: async (att) => {
        if (!att.url.startsWith('latte/files/')) return undefined;
        const id = att.url.slice('latte/files/'.length);
        return this.getAttachment(id);
      },
    });

    this.ask = new LatteAskEngine({
      bridge: opts.bridge,
      llm: opts.llm,
      store: this.store,
      works: this.works,
      now: opts.now,
    });
  }

  /** Starts live subscriptions (DevStudio summaries, proactive flushes, DevWork ticks, card expiry, pruning). */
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
    if (!this.cardExpiryTimer && this.cardExpiryIntervalMs > 0) {
      try {
        this.store.expireStaleCards();
      } catch {
        /* ignore */
      }
      this.cardExpiryTimer = setInterval(() => {
        try {
          this.store.expireStaleCards();
        } catch {
          /* ignore */
        }
      }, this.cardExpiryIntervalMs);
      this.cardExpiryTimer.unref?.();
    }
    if (!this.pruneTimer && this.pruneIntervalMs > 0) {
      this.pruneTimer = setInterval(() => {
        try {
          this.store.pruneOldData();
        } catch {
          /* ignore */
        }
      }, this.pruneIntervalMs);
      this.pruneTimer.unref?.();
    }
  }

  /** Stops timers/subscriptions, aborts in-flight turns, and closes the SQLite store. */
  stop(): void {
    this.proactive.stop();
    this.chief.stop();
    if (this.unsubWorksBridge) {
      this.unsubWorksBridge();
      this.unsubWorksBridge = null;
    }
    if (this.workTimer) {
      clearInterval(this.workTimer);
      this.workTimer = null;
    }
    if (this.cardExpiryTimer) {
      clearInterval(this.cardExpiryTimer);
      this.cardExpiryTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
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
      openCards: this.store.listOpenCards(undefined, { autoExpire: false }),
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

  private get filesDir(): string | null {
    if (this.dataDir === ':memory:') return null;
    return path.join(this.dataDir, 'latte', 'files');
  }

  /** Stores an uploaded image or file safely under `<dataDir>/latte/files` (or in memory for `:memory:` tests). */
  async saveAttachment(bytes: Buffer, rawContentType: string, rawName: string): Promise<MessageAttachment> {
    if (!bytes.length) {
      throw new LatteAttachmentError(400, 'empty', '빈 파일은 첨부할 수 없어요.');
    }
    if (bytes.length > MAX_LATTE_ATTACH_BYTES) {
      throw new LatteAttachmentError(413, 'too_large', '파일은 12MB 이하만 첨부할 수 있어요.');
    }
    const contentType = rawContentType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const safeMime = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream';
    const cleanBase = rawName
      .replace(/[/\\]/g, '')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 120);
    const rawExt = path.extname(cleanBase).toLowerCase();
    if (rawExt && LATTE_BLOCKED_EXT.has(rawExt)) {
      throw new LatteAttachmentError(415, 'unsupported_type', '실행 파일 형식은 첨부할 수 없어요.');
    }
    const id = randomBytes(12).toString('base64url');
    const ext = rawExt && LATTE_SAFE_EXT_RE.test(rawExt) ? rawExt : (LATTE_EXT_BY_MIME[safeMime] ?? '.bin');
    const name = cleanBase || `${id}${ext}`;
    const isImage = (safeMime.startsWith('image/') && safeMime !== 'image/svg+xml') || LATTE_IMAGE_EXT_RE.test(name);
    const kind: 'image' | 'file' = isImage ? 'image' : 'file';
    const attachment: MessageAttachment = {
      id,
      name,
      contentType: safeMime,
      size: bytes.length,
      url: `latte/files/${id}`,
      kind,
    };

    const dir = this.filesDir;
    if (!dir) {
      this.memoryAttachments.set(id, { meta: attachment, bytes: Buffer.from(bytes) });
      return attachment;
    }

    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    void this.pruneAttachments(dir).catch(() => undefined);
    const file = `${id}${ext}`;
    await fs.writeFile(path.join(dir, file), bytes, { mode: 0o600 });
    const meta: StoredLatteAttachMeta = {
      id,
      name,
      contentType: safeMime,
      size: bytes.length,
      kind,
      file,
      createdAt: this.nowFn().toISOString(),
    };
    await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
    return attachment;
  }

  async getAttachment(
    id: string,
  ): Promise<{ bytes: Buffer; contentType: string; name: string; size: number; filePath?: string } | undefined> {
    if (!LATTE_ATTACH_ID_RE.test(id)) return undefined;
    const dir = this.filesDir;
    if (!dir) {
      const hit = this.memoryAttachments.get(id);
      if (!hit) return undefined;
      return { bytes: hit.bytes, contentType: hit.meta.contentType, name: hit.meta.name, size: hit.bytes.length };
    }
    try {
      const raw = await fs.readFile(path.join(dir, `${id}.json`), 'utf8');
      const meta = JSON.parse(raw) as StoredLatteAttachMeta;
      if (!meta || meta.id !== id || typeof meta.file !== 'string' || meta.file.includes('/') || meta.file.includes('\\')) {
        return undefined;
      }
      const filePath = path.join(dir, meta.file);
      const bytes = await fs.readFile(filePath);
      return { bytes, contentType: meta.contentType, name: meta.name, size: bytes.length, filePath };
    } catch {
      return undefined;
    }
  }

  private async pruneAttachments(dir: string): Promise<void> {
    const cutoff = this.nowFn().getTime() - LATTE_ATTACH_KEEP_MS;
    const entries = await fs.readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      const fp = path.join(dir, entry);
      const st = await fs.stat(fp).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        await fs.rm(fp, { force: true }).catch(() => undefined);
      }
    }
  }
}
