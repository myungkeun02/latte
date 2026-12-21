/**
 * Zero-Postgres local persistent store for @ax-devstudio/latte backed by Node 24's
 * built-in `node:sqlite` (`DatabaseSync`).
 *
 * Persists under `<dataDir>/latte/latte.db` (or `:memory:` for tests):
 *   - messages        (native AppEvent timeline with monotonic seq + live subscriber fan-out)
 *   - cards           (open/closed interactive decision cards)
 *   - proactive_queue (pending/sent/dropped proactive items + per-topic cooldowns)
 *   - memory_facts    (developer & repo workflow preferences)
 *   - asked_topics    (duplicate question prevention)
 *   - dev_works       (tracked multi-phase DevWork runs)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AppEvent,
  AskedTopic,
  CardClosedEvent,
  CardEvent,
  CardState,
  DevWork,
  DevWorkPhase,
  MemoryFact,
  MessageEvent,
  NewAppEvent,
  ProactivePrCardSpec,
  ProactiveQueueItem,
  ProactiveStatus,
  StoredCard,
} from './types.js';

export interface SearchEventHit {
  event: AppEvent;
  snippet: string;
}

export interface LatteStoreOptions {
  /** Base data directory; database file is created at `<dataDir>/latte/latte.db`. Pass `:memory:` for in-memory mode. */
  dataDir: string;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

export class LatteStore {
  private readonly db: DatabaseSync;
  private readonly nowFn: () => Date;
  private readonly listeners = new Set<(event: AppEvent) => void>();
  private closed = false;

  constructor(opts: LatteStoreOptions) {
    this.nowFn = opts.now ?? (() => new Date());
    let dbPath = ':memory:';
    if (opts.dataDir !== ':memory:') {
      const latteDir = path.join(opts.dataDir, 'latte');
      fs.mkdirSync(latteDir, { recursive: true });
      dbPath = path.join(latteDir, 'latte.db');
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        role TEXT,
        channel TEXT,
        client_id TEXT,
        proactive INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at);
      CREATE INDEX IF NOT EXISTS idx_messages_role_at ON messages(role, at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_id ON messages(client_id) WHERE client_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS cards (
        card_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        card_kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        event_json TEXT NOT NULL,
        answer TEXT,
        remembered INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cards_state ON cards(state, created_at);

      CREATE TABLE IF NOT EXISTS proactive_queue (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        topic TEXT,
        urgent INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        next_actions_json TEXT,
        dev_session TEXT,
        work_id TEXT,
        card_id TEXT,
        pr_card_json TEXT,
        level TEXT,
        push_title TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT,
        created_at TEXT NOT NULL,
        not_before TEXT,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_proactive_status ON proactive_queue(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_proactive_topic ON proactive_queue(topic, created_at);
      CREATE INDEX IF NOT EXISTS idx_proactive_sent_at ON proactive_queue(sent_at);

      CREATE TABLE IF NOT EXISTS memory_facts (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project TEXT,
        fact_key TEXT NOT NULL,
        fact_value TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_scope_project_key
        ON memory_facts(scope, COALESCE(project, ''), fact_key);

      CREATE TABLE IF NOT EXISTS asked_topics (
        topic TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        asked_at TEXT NOT NULL,
        answered_at TEXT,
        count INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS dev_works (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        task TEXT NOT NULL,
        members_json TEXT NOT NULL,
        discuss INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL,
        detail TEXT NOT NULL,
        pr_url TEXT,
        ref TEXT,
        steers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dev_works_phase ON dev_works(phase, updated_at);
      CREATE INDEX IF NOT EXISTS idx_dev_works_session ON dev_works(session_id);

      CREATE TABLE IF NOT EXISTS read_cursors (
        channel TEXT PRIMARY KEY,
        read_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        seq UNINDEXED,
        channel UNINDEXED,
        text,
        tokenize = 'unicode61'
      );
    `);

    // Lightweight migration for existing databases created before pr_card_json existed
    const pqCols = this.db.prepare('PRAGMA table_info(proactive_queue)').all() as { name: string }[];
    if (!pqCols.some((c) => c.name === 'pr_card_json')) {
      this.db.exec('ALTER TABLE proactive_queue ADD COLUMN pr_card_json TEXT');
    }

    // Backfill FTS5 index if messages exist but FTS table is empty
    const ftsCnt = (this.db.prepare('SELECT COUNT(*) AS cnt FROM messages_fts').get() as { cnt: number } | undefined)?.cnt ?? 0;
    if (ftsCnt === 0) {
      const msgCnt = (this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number } | undefined)?.cnt ?? 0;
      if (msgCnt > 0) {
        const rows = this.db.prepare('SELECT seq, channel, payload FROM messages').all() as {
          seq: number;
          channel: string | null;
          payload: string;
        }[];
        const ins = this.db.prepare('INSERT INTO messages_fts (seq, channel, text) VALUES (?, ?, ?)');
        for (const r of rows) {
          try {
            const ev = JSON.parse(r.payload) as AppEvent;
            const searchable = extractSearchableText(ev);
            if (searchable) ins.run(r.seq, r.channel ?? '', searchable);
          } catch {
            /* skip corrupt row */
          }
        }
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close();
  }

  /* ------------------------------------------------------------------------ */
  /*  Timeline Events (`messages`)                                             */
  /* ------------------------------------------------------------------------ */

  subscribe(listener: (event: AppEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AppEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  findByClientId(clientId: string): AppEvent | null {
    const row = this.db
      .prepare('SELECT payload FROM messages WHERE client_id = ? LIMIT 1')
      .get(clientId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as AppEvent) : null;
  }

  appendEventIdempotent(ev: NewAppEvent, atDate?: Date): { event: AppEvent; duplicate: boolean } {
    const at = (atDate ?? this.nowFn()).toISOString();
    const role = ev.type === 'message' ? ev.role : null;
    const channel = ev.channel ?? null;
    const clientId = ev.type === 'message' && ev.clientId ? ev.clientId : null;
    const proactive = ev.proactive ? 1 : 0;

    let full: AppEvent;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `INSERT INTO messages (at, type, role, channel, client_id, proactive, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const info = stmt.run(at, ev.type, role, channel, clientId, proactive, '{}');
      const seq = Number(info.lastInsertRowid);
      full = { ...ev, seq, at } as AppEvent;
      this.db.prepare('UPDATE messages SET payload = ? WHERE seq = ?').run(JSON.stringify(full), seq);

      const searchable = extractSearchableText(full);
      if (searchable) {
        this.db.prepare('INSERT INTO messages_fts (seq, channel, text) VALUES (?, ?, ?)').run(seq, channel ?? '', searchable);
      }

      if (full.type === 'card') {
        this.upsertCardFromEvent(full);
      } else if (full.type === 'card_closed') {
        this.markCardClosed(full.cardId, full.state, full.answer, full.remembered, at);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      if (clientId && isClientIdUniqueConflict(err)) {
        const existing = this.findByClientId(clientId);
        if (existing) {
          return { event: existing, duplicate: true };
        }
      }
      throw err;
    }

    this.emit(full);
    return { event: full, duplicate: false };
  }

  appendEvent(ev: NewAppEvent, atDate?: Date): AppEvent {
    return this.appendEventIdempotent(ev, atDate).event;
  }

  /** Queries strictly `type = 'message'` rows in SQL so cards/notices never crowd out chat history. */
  listMessageEvents(
    opts: { limit?: number; channel?: string; role?: 'owner' | 'assistant' } = {},
  ): MessageEvent[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 24));
    const where: string[] = ["type = 'message'"];
    const params: (string | number)[] = [];
    if (opts.role) {
      where.push('role = ?');
      params.push(opts.role);
    }
    if (opts.channel !== undefined) {
      if (opts.channel === '') {
        where.push("(channel IS NULL OR channel = '')");
      } else {
        where.push('channel = ?');
        params.push(opts.channel);
      }
    }
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT payload FROM messages WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...params) as { payload: string }[];
    rows.reverse();
    return rows.map((r) => JSON.parse(r.payload) as MessageEvent);
  }

  /** Full-text search across Latte timeline events using SQLite FTS5. */
  searchEvents(
    query: string,
    opts: { limit?: number; channel?: string } = {},
  ): SearchEventHit[] {
    const matchExpr = buildSafeFtsQuery(query);
    if (!matchExpr) return [];
    const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
    const hasChannel = opts.channel !== undefined;
    const channelClause = !hasChannel ? '' : ' AND f.channel = ?';
    const params: (string | number)[] = hasChannel ? [matchExpr, opts.channel!, limit] : [matchExpr, limit];
    try {
      const rows = this.db
        .prepare(
          `SELECT m.payload, snippet(messages_fts, 2, '[', ']', '…', 12) AS snip
           FROM messages_fts f
           JOIN messages m ON m.seq = f.seq
           WHERE messages_fts MATCH ?${channelClause}
           ORDER BY bm25(messages_fts), m.seq DESC
           LIMIT ?`,
        )
        .all(...params) as { payload: string; snip: string }[];
      return rows.map((r) => ({
        event: JSON.parse(r.payload) as AppEvent,
        snippet: String(r.snip ?? ''),
      }));
    } catch {
      return [];
    }
  }

  /** Prunes historical timeline events, FTS index entries, processed proactive items, and old asked topics. */
  pruneOldData(retentionDays = 90): { messagesDeleted: number; proactiveDeleted: number; askedDeleted: number } {
    const cutoff = new Date(this.nowFn().getTime() - Math.max(1, retentionDays) * 86_400_000).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM messages_fts WHERE seq IN (SELECT seq FROM messages WHERE at < ?)').run(cutoff);
      const mRes = this.db.prepare('DELETE FROM messages WHERE at < ?').run(cutoff);
      const pRes = this.db
        .prepare("DELETE FROM proactive_queue WHERE status != 'pending' AND created_at < ?")
        .run(cutoff);
      const aRes = this.db.prepare('DELETE FROM asked_topics WHERE asked_at < ?').run(cutoff);
      this.db.exec('COMMIT');
      return {
        messagesDeleted: Number(mRes.changes ?? 0),
        proactiveDeleted: Number(pRes.changes ?? 0),
        askedDeleted: Number(aRes.changes ?? 0),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  listEvents(opts: { afterSeq?: number; beforeSeq?: number; limit?: number; channel?: string } = {}): AppEvent[] {
    return this.listEventsPage(opts).events;
  }

  listEventsPage(
    opts: { afterSeq?: number; beforeSeq?: number; limit?: number; channel?: string } = {},
  ): { events: AppEvent[]; hasMore: boolean; lastSeq: number; oldestSeq: number } {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const fetchLimit = limit + 1;
    const hasChannel = opts.channel !== undefined;
    const channelFilter =
      !hasChannel
        ? ''
        : opts.channel === ''
          ? " AND (channel IS NULL OR channel = '')"
          : ' AND channel = ?';
    const channelParams: string[] = hasChannel && opts.channel !== '' ? [opts.channel!] : [];

    let rows: { payload: string }[];
    let reverse = false;

    if (opts.afterSeq !== undefined && opts.beforeSeq !== undefined) {
      rows = this.db
        .prepare(`SELECT payload FROM messages WHERE seq > ? AND seq < ?${channelFilter} ORDER BY seq ASC LIMIT ?`)
        .all(opts.afterSeq, opts.beforeSeq, ...channelParams, fetchLimit) as { payload: string }[];
    } else if (opts.afterSeq !== undefined) {
      rows = this.db
        .prepare(`SELECT payload FROM messages WHERE seq > ?${channelFilter} ORDER BY seq ASC LIMIT ?`)
        .all(opts.afterSeq, ...channelParams, fetchLimit) as { payload: string }[];
    } else if (opts.beforeSeq !== undefined) {
      rows = this.db
        .prepare(`SELECT payload FROM messages WHERE seq < ?${channelFilter} ORDER BY seq DESC LIMIT ?`)
        .all(opts.beforeSeq, ...channelParams, fetchLimit) as { payload: string }[];
      reverse = true;
    } else {
      const whereClause = channelFilter ? ` WHERE ${channelFilter.slice(5)}` : '';
      rows = this.db
        .prepare(`SELECT payload FROM messages${whereClause} ORDER BY seq DESC LIMIT ?`)
        .all(...channelParams, fetchLimit) as { payload: string }[];
      reverse = true;
    }

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    if (reverse) sliced.reverse();

    return {
      events: sliced.map((r) => JSON.parse(r.payload) as AppEvent),
      hasMore,
      lastSeq: this.getLatestSeq(),
      oldestSeq: this.getOldestSeq(),
    };
  }

  getEventBySeq(seq: number): AppEvent | null {
    const row = this.db
      .prepare('SELECT payload FROM messages WHERE seq = ? LIMIT 1')
      .get(seq) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as AppEvent) : null;
  }

  getLatestSeq(): number {
    const row = this.db.prepare('SELECT MAX(seq) AS max_seq FROM messages').get() as
      | { max_seq: number | null }
      | undefined;
    return row?.max_seq ?? 0;
  }

  getOldestSeq(): number {
    const row = this.db.prepare('SELECT MIN(seq) AS min_seq FROM messages').get() as
      | { min_seq: number | null }
      | undefined;
    return row?.min_seq ?? 0;
  }

  getReadSeq(channel = ''): number {
    const row = this.db
      .prepare('SELECT read_seq FROM read_cursors WHERE channel = ? LIMIT 1')
      .get(channel) as { read_seq: number } | undefined;
    return row?.read_seq ?? 0;
  }

  setReadSeq(channel: string, upTo: number): number {
    const safeUpTo = Math.max(0, Math.floor(Number.isFinite(upTo) ? upTo : 0));
    const current = this.getReadSeq(channel);
    const next = Math.max(current, safeUpTo);
    const nowIso = this.nowFn().toISOString();
    this.db
      .prepare(
        `INSERT INTO read_cursors (channel, read_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(channel) DO UPDATE SET
           read_seq = MAX(read_cursors.read_seq, excluded.read_seq),
           updated_at = excluded.updated_at`,
      )
      .run(channel, next, nowIso);
    return next;
  }

  getChannelSummary(channel = ''): {
    lastSeq: number;
    count: number;
    readSeq: number;
    unread: number;
    lastAt?: string;
    preview?: string;
    lastAuthor?: string;
  } {
    const isMain = channel === '';
    const where = isMain ? "(channel IS NULL OR channel = '')" : 'channel = ?';
    const params: string[] = isMain ? [] : [channel];
    const stats = this.db
      .prepare(`SELECT COUNT(*) AS cnt, MAX(seq) AS max_seq FROM messages WHERE ${where}`)
      .get(...params) as { cnt: number; max_seq: number | null } | undefined;
    const lastSeq = stats?.max_seq ?? 0;
    const count = Number(stats?.cnt ?? 0);
    const readSeq = this.getReadSeq(channel);
    const unreadRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM messages
         WHERE ${where} AND seq > ? AND (role IS NULL OR role != 'owner') AND type IN ('message', 'card')`,
      )
      .get(...params, readSeq) as { cnt: number } | undefined;
    const lastRow = this.db
      .prepare(
        `SELECT payload FROM messages
         WHERE ${where} AND type IN ('message', 'card', 'notice')
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(...params) as { payload: string } | undefined;
    let lastAt: string | undefined;
    let preview: string | undefined;
    let lastAuthor: string | undefined;
    if (lastRow) {
      const ev = JSON.parse(lastRow.payload) as AppEvent;
      lastAt = ev.at;
      lastAuthor = ev.author?.name ?? (ev.type === 'message' && ev.role === 'owner' ? 'Developer' : 'Latte');
      if (ev.type === 'message' || ev.type === 'notice') {
        const cleaned = ev.text.replace(/\s+/g, ' ').trim();
        if (cleaned) {
          preview = cleaned.slice(0, 140);
        } else if (ev.type === 'message' && ev.attachments?.length) {
          const names = ev.attachments.map((a) => a.name).join(', ');
          preview = `[첨부] ${names}`.slice(0, 140);
        }
      } else if (ev.type === 'card') {
        preview = ev.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
      }
    }
    return {
      lastSeq,
      count,
      readSeq,
      unread: Number(unreadRow?.cnt ?? 0),
      ...(lastAt ? { lastAt } : {}),
      ...(preview ? { preview } : {}),
      ...(lastAuthor ? { lastAuthor } : {}),
    };
  }

  getLastOwnerMessageAt(): Date | null {
    const row = this.db
      .prepare("SELECT at FROM messages WHERE role = 'owner' ORDER BY seq DESC LIMIT 1")
      .get() as { at: string } | undefined;
    return row ? new Date(row.at) : null;
  }

  getRecentAssistantTexts(sinceIso: string, limit = 10): string[] {
    const rows = this.db
      .prepare(
        "SELECT payload FROM messages WHERE type IN ('message', 'notice') AND (role = 'assistant' OR role IS NULL) AND at > ? ORDER BY seq DESC LIMIT ?",
      )
      .all(sinceIso, limit) as { payload: string }[];
    return rows
      .map((r) => {
        const ev = JSON.parse(r.payload) as AppEvent;
        if (ev.type === 'message' || ev.type === 'notice') return ev.text;
        return '';
      })
      .filter(Boolean);
  }

  /* ------------------------------------------------------------------------ */
  /*  Decision Cards (`cards`)                                                 */
  /* ------------------------------------------------------------------------ */

  private upsertCardFromEvent(ev: CardEvent): void {
    this.db
      .prepare(
        `INSERT INTO cards (card_id, seq, card_kind, state, event_json, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?)
         ON CONFLICT(card_id) DO UPDATE SET
           seq = excluded.seq,
           event_json = excluded.event_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(ev.cardId, ev.seq, ev.cardKind, JSON.stringify(ev), ev.expiresAt, ev.at, ev.at);
  }

  private markCardClosed(
    cardId: string,
    state: Exclude<CardState, 'open'>,
    answer?: string,
    remembered?: boolean,
    at?: string,
  ): void {
    const nowIso = at ?? this.nowFn().toISOString();
    this.db
      .prepare(
        `UPDATE cards SET state = ?, answer = COALESCE(?, answer), remembered = ?, updated_at = ?
         WHERE card_id = ?`,
      )
      .run(state, answer ?? null, remembered ? 1 : 0, nowIso, cardId);
  }

  getCard(cardId: string): StoredCard | null {
    const row = this.db
      .prepare('SELECT * FROM cards WHERE card_id = ? LIMIT 1')
      .get(cardId) as Record<string, unknown> | undefined;
    return row ? this.mapCardRow(row) : null;
  }

  expireStaleCards(now?: Date): CardClosedEvent[] {
    const cutoff = (now ?? this.nowFn()).toISOString();
    const expired = this.db
      .prepare("SELECT card_id FROM cards WHERE state = 'open' AND expires_at <= ?")
      .all(cutoff) as { card_id: string }[];
    const closed: CardClosedEvent[] = [];
    for (const row of expired) {
      const closedEv: Omit<CardClosedEvent, 'seq' | 'at'> = {
        type: 'card_closed',
        cardId: row.card_id,
        state: 'expired',
      };
      closed.push(this.appendEvent(closedEv, now) as CardClosedEvent);
    }
    return closed;
  }

  listOpenCards(now?: Date, opts: { autoExpire?: boolean } = {}): StoredCard[] {
    if (opts.autoExpire !== false) {
      this.expireStaleCards(now);
    }
    const rows = this.db
      .prepare("SELECT * FROM cards WHERE state = 'open' ORDER BY created_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapCardRow(r));
  }

  listClosedCards(limit = 50): StoredCard[] {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = this.db
      .prepare("SELECT * FROM cards WHERE state != 'open' ORDER BY updated_at DESC LIMIT ?")
      .all(safeLimit) as Record<string, unknown>[];
    return rows.map((r) => this.mapCardRow(r));
  }

  closeCard(
    cardId: string,
    state: Exclude<CardState, 'open'>,
    opts: { answer?: string; remembered?: boolean } = {},
  ): CardClosedEvent | null {
    const existing = this.getCard(cardId);
    if (!existing || existing.state !== 'open') return null;
    const ev = this.appendEvent({
      type: 'card_closed',
      cardId,
      state,
      answer: opts.answer,
      remembered: opts.remembered,
      devSession: existing.event.devSession,
      workId: existing.event.workId,
    });
    return ev as CardClosedEvent;
  }

  private mapCardRow(row: Record<string, unknown>): StoredCard {
    return {
      cardId: String(row.card_id),
      seq: Number(row.seq),
      cardKind: row.card_kind as StoredCard['cardKind'],
      state: row.state as CardState,
      event: JSON.parse(String(row.event_json)) as CardEvent,
      answer: row.answer != null ? String(row.answer) : undefined,
      remembered: Boolean(row.remembered),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /* ------------------------------------------------------------------------ */
  /*  Proactive Queue (`proactive_queue`)                                      */
  /* ------------------------------------------------------------------------ */

  enqueueProactive(
    item: Omit<ProactiveQueueItem, 'status' | 'createdAt'> & {
      status?: ProactiveStatus;
      createdAt?: string;
    },
  ): boolean {
    const createdAt = item.createdAt ?? this.nowFn().toISOString();
    const status = item.status ?? 'pending';
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO proactive_queue (
          key, kind, topic, urgent, text, next_actions_json, dev_session, work_id, card_id,
          pr_card_json, level, push_title, status, reason, created_at, not_before, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.key,
        item.kind,
        item.topic ?? null,
        item.urgent ? 1 : 0,
        item.text,
        item.nextActions?.length ? JSON.stringify(item.nextActions) : null,
        item.devSession ?? null,
        item.workId ?? null,
        item.cardId ?? null,
        item.prCard ? JSON.stringify(item.prCard) : null,
        item.level ?? null,
        item.pushTitle ?? null,
        status,
        item.reason ?? null,
        createdAt,
        item.notBefore ?? null,
        item.sentAt ?? null,
      );
    return Number(info.changes) > 0;
  }

  hasRecentProactiveTopic(topic: string, sinceIso: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS hit FROM proactive_queue WHERE topic = ? AND status <> 'dropped' AND created_at > ? LIMIT 1",
      )
      .get(topic, sinceIso) as { hit: number } | undefined;
    return Boolean(row?.hit);
  }

  listPendingProactive(limit = 50): ProactiveQueueItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM proactive_queue WHERE status = 'pending' ORDER BY COALESCE(not_before, created_at) ASC, key ASC LIMIT ?",
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapProactiveRow(r));
  }

  getProactiveSentTimestamps(sinceIso: string): Date[] {
    const rows = this.db
      .prepare("SELECT sent_at FROM proactive_queue WHERE status = 'sent' AND sent_at > ? ORDER BY sent_at ASC")
      .all(sinceIso) as { sent_at: string }[];
    return rows.map((r) => new Date(r.sent_at));
  }

  countNonUrgentProactiveSentSince(sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM proactive_queue WHERE status = 'sent' AND urgent = 0 AND sent_at >= ?",
      )
      .get(sinceIso) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  markProactiveSent(key: string, sentAt?: Date): void {
    const iso = (sentAt ?? this.nowFn()).toISOString();
    this.db
      .prepare("UPDATE proactive_queue SET status = 'sent', sent_at = ? WHERE key = ?")
      .run(iso, key);
  }

  markProactiveDropped(key: string, reason: string): void {
    this.db
      .prepare("UPDATE proactive_queue SET status = 'dropped', reason = ? WHERE key = ?")
      .run(reason, key);
  }

  private mapProactiveRow(row: Record<string, unknown>): ProactiveQueueItem {
    return {
      key: String(row.key),
      kind: String(row.kind),
      topic: row.topic != null ? String(row.topic) : undefined,
      urgent: Boolean(row.urgent),
      text: String(row.text),
      nextActions: row.next_actions_json
        ? (JSON.parse(String(row.next_actions_json)) as string[])
        : undefined,
      devSession: row.dev_session != null ? String(row.dev_session) : undefined,
      workId: row.work_id != null ? String(row.work_id) : undefined,
      cardId: row.card_id != null ? String(row.card_id) : undefined,
      prCard: row.pr_card_json
        ? (JSON.parse(String(row.pr_card_json)) as ProactivePrCardSpec)
        : undefined,
      level: row.level != null ? (String(row.level) as ProactiveQueueItem['level']) : undefined,
      pushTitle: row.push_title != null ? String(row.push_title) : undefined,
      status: row.status as ProactiveStatus,
      reason: row.reason != null ? String(row.reason) : undefined,
      createdAt: String(row.created_at),
      notBefore: row.not_before != null ? String(row.not_before) : undefined,
      sentAt: row.sent_at != null ? String(row.sent_at) : undefined,
    };
  }

  /* ------------------------------------------------------------------------ */
  /*  Developer & Repo Memory Facts (`memory_facts`)                           */
  /* ------------------------------------------------------------------------ */

  upsertMemoryFact(input: {
    scope?: 'global' | 'project';
    project?: string;
    key: string;
    value: string;
    source?: 'user' | 'rule' | 'inferred';
  }): MemoryFact {
    const nowIso = this.nowFn().toISOString();
    const scope = input.scope ?? (input.project ? 'project' : 'global');
    const project = scope === 'project' ? input.project?.trim() || undefined : undefined;
    const key = input.key.trim();
    const value = input.value.trim();
    const source = input.source ?? 'user';

    const existing = this.db
      .prepare(
        "SELECT id, created_at FROM memory_facts WHERE scope = ? AND COALESCE(project, '') = COALESCE(?, '') AND fact_key = ? LIMIT 1",
      )
      .get(scope, project ?? null, key) as { id: string; created_at: string } | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE memory_facts SET fact_value = ?, source = ?, updated_at = ? WHERE id = ?')
        .run(value, source, nowIso, existing.id);
      return {
        id: existing.id,
        scope,
        project,
        key,
        value,
        source,
        createdAt: existing.created_at,
        updatedAt: nowIso,
      };
    }

    const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO memory_facts (id, scope, project, fact_key, fact_value, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, scope, project ?? null, key, value, source, nowIso, nowIso);

    return {
      id,
      scope,
      project,
      key,
      value,
      source,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  listMemoryFacts(opts: { project?: string; scope?: 'global' | 'project' } = {}): MemoryFact[] {
    let rows: Record<string, unknown>[];
    if (opts.project) {
      rows = this.db
        .prepare(
          "SELECT * FROM memory_facts WHERE scope = 'global' OR project = ? ORDER BY scope DESC, updated_at DESC",
        )
        .all(opts.project) as Record<string, unknown>[];
    } else if (opts.scope) {
      rows = this.db
        .prepare('SELECT * FROM memory_facts WHERE scope = ? ORDER BY updated_at DESC')
        .all(opts.scope) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM memory_facts ORDER BY updated_at DESC')
        .all() as Record<string, unknown>[];
    }
    return rows.map((r) => ({
      id: String(r.id),
      scope: r.scope as 'global' | 'project',
      project: r.project != null ? String(r.project) : undefined,
      key: String(r.fact_key),
      value: String(r.fact_value),
      source: r.source as MemoryFact['source'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  deleteMemoryFact(idOrKey: string, project?: string): boolean {
    const byId = this.db.prepare('DELETE FROM memory_facts WHERE id = ?').run(idOrKey);
    if (Number(byId.changes) > 0) return true;
    const byKey = project
      ? this.db
          .prepare('DELETE FROM memory_facts WHERE fact_key = ? AND project = ?')
          .run(idOrKey, project)
      : this.db.prepare('DELETE FROM memory_facts WHERE fact_key = ?').run(idOrKey);
    return Number(byKey.changes) > 0;
  }

  countMemoryFacts(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM memory_facts').get() as
      | { cnt: number }
      | undefined;
    return Number(row?.cnt ?? 0);
  }

  formatMemoryContext(project?: string): string {
    const facts = this.listMemoryFacts(project ? { project } : {});
    if (!facts.length) return '';
    return facts
      .map((f) => {
        const tag = f.scope === 'project' && f.project ? `[${f.project}] ` : '[global] ';
        return `- ${tag}${f.key}: ${f.value}`;
      })
      .join('\n');
  }

  /* ------------------------------------------------------------------------ */
  /*  Asked Topics (`asked_topics`) — Duplicate Question Prevention            */
  /* ------------------------------------------------------------------------ */

  recordAskedTopic(topic: string, question: string): AskedTopic {
    const nowIso = this.nowFn().toISOString();
    const norm = topic.trim().toLowerCase();
    const existing = this.getAskedTopic(norm);
    if (existing) {
      const nextCount = existing.count + 1;
      this.db
        .prepare('UPDATE asked_topics SET question = ?, asked_at = ?, count = ? WHERE topic = ?')
        .run(question, nowIso, nextCount, norm);
      return { ...existing, question, askedAt: nowIso, count: nextCount };
    }
    this.db
      .prepare('INSERT INTO asked_topics (topic, question, asked_at, count) VALUES (?, ?, ?, 1)')
      .run(norm, question, nowIso);
    return { topic: norm, question, askedAt: nowIso, count: 1 };
  }

  markTopicAnswered(topic: string): void {
    const nowIso = this.nowFn().toISOString();
    this.db
      .prepare('UPDATE asked_topics SET answered_at = ? WHERE topic = ?')
      .run(nowIso, topic.trim().toLowerCase());
  }

  getAskedTopic(topic: string): AskedTopic | null {
    const row = this.db
      .prepare('SELECT * FROM asked_topics WHERE topic = ? LIMIT 1')
      .get(topic.trim().toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      topic: String(row.topic),
      question: String(row.question),
      askedAt: String(row.asked_at),
      answeredAt: row.answered_at != null ? String(row.answered_at) : undefined,
      count: Number(row.count),
    };
  }

  wasAskedRecently(topic: string, withinMs: number, now?: Date): boolean {
    const item = this.getAskedTopic(topic);
    if (!item) return false;
    const t = (now ?? this.nowFn()).getTime();
    return t - new Date(item.askedAt).getTime() < withinMs;
  }

  /* ------------------------------------------------------------------------ */
  /*  Tracked Multi-Phase Dev Works (`dev_works`)                              */
  /* ------------------------------------------------------------------------ */

  saveDevWork(work: DevWork): DevWork {
    this.db
      .prepare(
        `INSERT INTO dev_works (
          id, session_id, project, title, task, members_json, discuss, phase,
          detail, pr_url, ref, steers_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          project = excluded.project,
          title = excluded.title,
          task = excluded.task,
          members_json = excluded.members_json,
          discuss = excluded.discuss,
          phase = excluded.phase,
          detail = excluded.detail,
          pr_url = excluded.pr_url,
          ref = excluded.ref,
          steers_json = excluded.steers_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        work.id,
        work.sessionId,
        work.project,
        work.title,
        work.task,
        JSON.stringify(work.members),
        work.discuss ? 1 : 0,
        work.phase,
        work.detail,
        work.prUrl ?? null,
        work.ref ?? null,
        JSON.stringify(work.steers),
        work.createdAt,
        work.updatedAt,
      );
    return work;
  }

  getDevWork(id: string): DevWork | null {
    const row = this.db.prepare('SELECT * FROM dev_works WHERE id = ? LIMIT 1').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDevWorkRow(row) : null;
  }

  getDevWorkBySession(sessionId: string): DevWork | null {
    const row = this.db
      .prepare('SELECT * FROM dev_works WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapDevWorkRow(row) : null;
  }

  listDevWorks(opts: { phases?: DevWorkPhase[]; project?: string; limit?: number } = {}): DevWork[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.phases?.length) {
      where.push(`phase IN (${opts.phases.map(() => '?').join(', ')})`);
      params.push(...opts.phases);
    }
    if (opts.project) {
      where.push('project = ?');
      params.push(opts.project);
    }
    const sql = `SELECT * FROM dev_works${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapDevWorkRow(r));
  }

  private mapDevWorkRow(row: Record<string, unknown>): DevWork {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      project: String(row.project),
      title: String(row.title),
      task: String(row.task),
      members: JSON.parse(String(row.members_json)) as string[],
      discuss: Boolean(row.discuss),
      phase: row.phase as DevWorkPhase,
      detail: String(row.detail),
      prUrl: row.pr_url != null ? String(row.pr_url) : undefined,
      ref: row.ref != null ? String(row.ref) : undefined,
      steers: JSON.parse(String(row.steers_json)) as string[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}

function isClientIdUniqueConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = String((err as { message?: unknown }).message ?? '');
  return /UNIQUE constraint failed/i.test(msg) && /client_id/i.test(msg);
}

function extractSearchableText(ev: AppEvent): string {
  if (ev.type === 'message') {
    const parts = [ev.text];
    if (ev.sections?.length) {
      for (const s of ev.sections) parts.push(`${s.heading} ${s.body}`);
    }
    if (ev.structuredCard) {
      parts.push(ev.structuredCard.title);
      for (const it of ev.structuredCard.items) parts.push(`${it.label} ${it.detail}`);
    }
    return parts.filter(Boolean).join('\n').trim();
  }
  if (ev.type === 'notice') return ev.text.trim();
  if (ev.type === 'card') return `${ev.summary}${ev.note ? `\n${ev.note}` : ''}`.trim();
  return '';
}

function buildSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'()*^:]/g, '').trim())
    .filter(Boolean)
    .slice(0, 12);
  if (!tokens.length) return '';
  return tokens.map((t) => `"${t}"`).join(' AND ');
}
