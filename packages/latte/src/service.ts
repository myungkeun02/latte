/**
 * High-level `LatteService` facade assembling all Dev Latte components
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
import type { AppEvent, CardAnswerBody, DevWork, LatteAskAnswer, MemoryFact, MessageAttachment, StoredCard } from './types.js';

export const MAX_LATTE_ATTACH_BYTES = 12 * 1024 * 1024;
export const LATTE_ATTACH_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;
const LATTE_ATTACH_KEEP_MS = 30 * 86_400_000;
const LATTE_BLOCKED_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.dmg', '.pkg', '.msi', '.app', '.bat', '.cmd', '.com', '.scr']);
const LATTE_SAFE_EXT_RE = /^\.[a-z0-9]{1,12}$/;
const LATTE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|tiff?|bmp|ico|avif)$/i;
const LATTE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md',
  'application/json': '.json', 'text/csv': '.csv', 'text/html': '.html', 'application/zip': '.zip',
};

export class LatteAttachmentError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'LatteAttachmentError';
  }
}

interface StoredLatteAttachMeta { id: string; name: string; contentType: string; size: number; kind: 'image' | 'file'; file: string; createdAt: string }

export interface LatteServiceOptions {
  dataDir: string;
  bridge: DevStudioBridge;
  llm: LlmExecutor;
  now?: () => Date;
  proactiveRules?: Partial<ProactiveRules>;
  proactiveFlushIntervalMs?: number;
  proactiveUsageCheckIntervalMs?: number;
  workTickIntervalMs?: number;
  cardExpiryIntervalMs?: number;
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
  private readonly intervals: { work: number; cardExpiry: number; prune: number };
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private unsubWorksBridge: (() => void) | null = null;

  constructor(opts: LatteServiceOptions) {
    this.bridge = opts.bridge;
    this.dataDir = opts.dataDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.intervals = { work: opts.workTickIntervalMs ?? 30_000, cardExpiry: opts.cardExpiryIntervalMs ?? 60_000, prune: opts.pruneIntervalMs ?? 6 * 3_600_000 };
    this.store = new LatteStore({ dataDir: opts.dataDir, now: opts.now });
    this.proactive = new ProactiveEngine({
      store: this.store, bridge: opts.bridge, rules: opts.proactiveRules, now: opts.now,
      flushIntervalMs: opts.proactiveFlushIntervalMs, usageCheckIntervalMs: opts.proactiveUsageCheckIntervalMs,
    });
    this.works = new DevWorkTracker({
      store: this.store, bridge: opts.bridge, now: opts.now,
      onTransition: (ev) => { this.proactive.onWorkTransition(ev); },
    });
    this.chief = new ChiefEngine({
      bridge: opts.bridge, llm: opts.llm, store: this.store, works: this.works, now: opts.now,
      maxToolRounds: opts.maxToolRounds, disabledVendors: opts.disabledVendors,
      resolveAttachment: async (att) => att.url.startsWith('latte/files/') ? this.getAttachment(att.url.slice('latte/files/'.length)) : undefined,
    });
    this.ask = new LatteAskEngine({ bridge: opts.bridge, llm: opts.llm, store: this.store, works: this.works, now: opts.now });
  }

  private addTimer(ms: number, fn: () => void, runNow = false): void {
    if (ms <= 0) return;
    const safeRun = () => { try { fn(); } catch { /* ignore */ } };
    if (runNow) safeRun();
    const t = setInterval(safeRun, ms);
    t.unref?.();
    this.timers.push(t);
  }

  start(): void {
    this.proactive.start();
    this.unsubWorksBridge ??= this.bridge.subscribeSummaries((ev) => { void this.works.handleSummaryEvent(ev); });
    if (this.timers.length === 0) {
      this.addTimer(this.intervals.work, () => { void this.works.tick(); });
      this.addTimer(this.intervals.cardExpiry, () => { this.store.expireStaleCards(); }, true);
      this.addTimer(this.intervals.prune, () => { this.store.pruneOldData(); });
    }
  }

  stop(): void {
    this.proactive.stop();
    this.chief.stop();
    this.unsubWorksBridge?.();
    this.unsubWorksBridge = null;
    while (this.timers.length) clearInterval(this.timers.pop()!);
    this.store.close();
  }

  handleMessage(input: IncomingMessageInput): Promise<HandleMessageResult> { return this.chief.handleMessage(input); }
  answerCard(cardId: string, body: CardAnswerBody): Promise<AnswerCardResult | 'gone'> { return this.chief.answerCard(cardId, body); }
  startInlineAsk(input: StartLatteAskInput): { id: string } | 'busy' { return this.ask.startAsk(input); }
  waitForInlineAsk(id: string, waitMs = 25_000): Promise<LatteAskAnswer | undefined> { return this.ask.waitForAsk(id, waitMs); }
  listMemory(opts?: { project?: string; scope?: 'global' | 'project' }): MemoryFact[] { return this.store.listMemoryFacts(opts); }
  deleteMemory(idOrKey: string, project?: string): boolean { return this.store.deleteMemoryFact(idOrKey, project); }

  getView(opts: { limit?: number; afterSeq?: number } = {}): LatteViewSnapshot {
    return {
      events: this.store.listEvents({ limit: opts.limit ?? 80, afterSeq: opts.afterSeq }),
      openCards: this.store.listOpenCards(undefined, { autoExpire: false }),
      devWorks: this.works.listWorks({ limit: 30 }),
      memoryCount: this.store.countMemoryFacts(),
      latestSeq: this.store.getLatestSeq(),
    };
  }

  private get filesDir(): string | null {
    return this.dataDir === ':memory:' ? null : path.join(this.dataDir, 'latte', 'files');
  }

  async saveAttachment(bytes: Buffer, rawContentType: string, rawName: string): Promise<MessageAttachment> {
    if (!bytes.length) throw new LatteAttachmentError(400, 'empty', '빈 파일은 첨부할 수 없어요.');
    if (bytes.length > MAX_LATTE_ATTACH_BYTES) throw new LatteAttachmentError(413, 'too_large', '파일은 12MB 이하만 첨부할 수 있어요.');
    const ct = rawContentType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const safeMime = /^[\w.+-]+\/[\w.+-]+$/.test(ct) ? ct : 'application/octet-stream';
    const cleanBase = rawName.replace(/[/\\]/g, '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
    const rawExt = path.extname(cleanBase).toLowerCase();
    if (rawExt && LATTE_BLOCKED_EXT.has(rawExt)) throw new LatteAttachmentError(415, 'unsupported_type', '실행 파일 형식은 첨부할 수 없어요.');

    const id = randomBytes(12).toString('base64url');
    const ext = rawExt && LATTE_SAFE_EXT_RE.test(rawExt) ? rawExt : (LATTE_EXT_BY_MIME[safeMime] ?? '.bin');
    const name = cleanBase || `${id}${ext}`;
    const kind: 'image' | 'file' = ((safeMime.startsWith('image/') && safeMime !== 'image/svg+xml') || LATTE_IMAGE_EXT_RE.test(name)) ? 'image' : 'file';
    const attachment: MessageAttachment = { id, name, contentType: safeMime, size: bytes.length, url: `latte/files/${id}`, kind };

    const dir = this.filesDir;
    if (!dir) {
      this.memoryAttachments.set(id, { meta: attachment, bytes: Buffer.from(bytes) });
      return attachment;
    }

    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    void this.pruneAttachments(dir).catch(() => undefined);
    const file = `${id}${ext}`;
    await fs.writeFile(path.join(dir, file), bytes, { mode: 0o600 });
    const meta: StoredLatteAttachMeta = { id, name, contentType: safeMime, size: bytes.length, kind, file, createdAt: this.nowFn().toISOString() };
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
      return hit ? { bytes: hit.bytes, contentType: hit.meta.contentType, name: hit.meta.name, size: hit.bytes.length } : undefined;
    }
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8')) as StoredLatteAttachMeta;
      if (!meta || meta.id !== id || typeof meta.file !== 'string' || /[/\\]/.test(meta.file)) return undefined;
      const filePath = path.join(dir, meta.file);
      const bytes = await fs.readFile(filePath);
      return { bytes, contentType: meta.contentType, name: meta.name, size: bytes.length, filePath };
    } catch {
      return undefined;
    }
  }

  private async pruneAttachments(dir: string): Promise<void> {
    const cutoff = this.nowFn().getTime() - LATTE_ATTACH_KEEP_MS;
    for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
      const fp = path.join(dir, entry);
      const st = await fs.stat(fp).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fs.rm(fp, { force: true }).catch(() => undefined);
    }
  }
}
