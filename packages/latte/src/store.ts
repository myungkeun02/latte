/**
 * Zero-Postgres local persistent store for @ax-devstudio/latte backed by Node's
 * built-in `node:sqlite` (`DatabaseSync`) with WAL mode, FTS5 search, and transactions.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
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

export interface SearchEventHit { event: AppEvent; snippet: string }
export interface LatteStoreOptions { dataDir: string; now?: () => Date }

type Row = Record<string, unknown>;
const optStr = (v: unknown): string | undefined => (v != null ? String(v) : undefined);
const optJson = <T>(v: unknown): T | undefined => (v ? (JSON.parse(String(v)) as T) : undefined);

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL,
    role TEXT, channel TEXT, client_id TEXT, proactive INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at);
  CREATE INDEX IF NOT EXISTS idx_messages_role_at ON messages(role, at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_id ON messages(client_id) WHERE client_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS cards (
    card_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, card_kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open', event_json TEXT NOT NULL, answer TEXT,
    remembered INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cards_state ON cards(state, created_at);
  CREATE TABLE IF NOT EXISTS proactive_queue (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, topic TEXT, urgent INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL, next_actions_json TEXT, dev_session TEXT, work_id TEXT, card_id TEXT,
    pr_card_json TEXT, level TEXT, push_title TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT, created_at TEXT NOT NULL, not_before TEXT, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_proactive_status ON proactive_queue(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_proactive_topic ON proactive_queue(topic, created_at);
  CREATE INDEX IF NOT EXISTS idx_proactive_sent_at ON proactive_queue(sent_at);
  CREATE TABLE IF NOT EXISTS memory_facts (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT, fact_key TEXT NOT NULL,
    fact_value TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_scope_project_key ON memory_facts(scope, COALESCE(project, ''), fact_key);
  CREATE TABLE IF NOT EXISTS asked_topics (
    topic TEXT PRIMARY KEY, question TEXT NOT NULL, asked_at TEXT NOT NULL,
    answered_at TEXT, count INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS dev_works (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
    task TEXT NOT NULL, members_json TEXT NOT NULL, discuss INTEGER NOT NULL DEFAULT 0,
    phase TEXT NOT NULL, detail TEXT NOT NULL, pr_url TEXT, ref TEXT,
    steers_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dev_works_phase ON dev_works(phase, updated_at);
  CREATE INDEX IF NOT EXISTS idx_dev_works_session ON dev_works(session_id);
  CREATE TABLE IF NOT EXISTS read_cursors (
    channel TEXT PRIMARY KEY, read_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(seq UNINDEXED, channel UNINDEXED, text, tokenize = 'unicode61');
`;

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
    if (dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private one<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  private initSchema(): void {
    this.db.exec(SCHEMA_SQL);
    if (!this.all<{ name: string }>('PRAGMA table_info(proactive_queue)').some((c) => c.name === 'pr_card_json')) {
      this.db.exec('ALTER TABLE proactive_queue ADD COLUMN pr_card_json TEXT');
    }
    const cnt = (tbl: string) => Number(this.one<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${tbl}`)?.cnt ?? 0);
    if (cnt('messages_fts') === 0 && cnt('messages') > 0) {
      const ins = this.db.prepare('INSERT INTO messages_fts (seq, channel, text) VALUES (?, ?, ?)');
      for (const r of this.all<{ seq: number; channel: string | null; payload: string }>('SELECT seq, channel, payload FROM messages')) {
        try {
          const text = extractSearchableText(JSON.parse(r.payload) as AppEvent);
          if (text) ins.run(r.seq, r.channel ?? '', text);
        } catch { /* skip corrupt row */ }
      }
    }
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  private channelFilter(channel?: string): { clause: string; params: string[] } {
    if (channel === undefined) return { clause: '', params: [] };
    return channel === '' ? { clause: "(channel IS NULL OR channel = '')", params: [] } : { clause: 'channel = ?', params: [channel] };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close();
  }

  subscribe(listener: (event: AppEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: AppEvent): void {
    for (const fn of this.listeners) {
      try { fn(event); } catch { /* isolate subscriber errors */ }
    }
  }

  findByClientId(clientId: string): AppEvent | null {
    const row = this.one<{ payload: string }>('SELECT payload FROM messages WHERE client_id = ? LIMIT 1', clientId);
    return row ? (JSON.parse(row.payload) as AppEvent) : null;
  }

  appendEventIdempotent(ev: NewAppEvent, atDate?: Date): { event: AppEvent; duplicate: boolean } {
    const at = (atDate ?? this.nowFn()).toISOString();
    const role = ev.type === 'message' ? ev.role : null;
    const channel = ev.channel ?? null;
    const clientId = ev.type === 'message' && ev.clientId ? ev.clientId : null;
    let full: AppEvent;
    try {
      full = this.inTx(() => {
        const info = this.run(
          'INSERT INTO messages (at, type, role, channel, client_id, proactive, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
          at, ev.type, role, channel, clientId, ev.proactive ? 1 : 0, '{}',
        );
        const seq = Number(info.lastInsertRowid);
        const built = { ...ev, seq, at } as AppEvent;
        this.run('UPDATE messages SET payload = ? WHERE seq = ?', JSON.stringify(built), seq);
        const searchable = extractSearchableText(built);
        if (searchable) this.run('INSERT INTO messages_fts (seq, channel, text) VALUES (?, ?, ?)', seq, channel ?? '', searchable);
        if (built.type === 'card') this.upsertCardFromEvent(built);
        else if (built.type === 'card_closed') this.markCardClosed(built.cardId, built.state, built.answer, built.remembered, at);
        return built;
      });
    } catch (err) {
      if (clientId && isClientIdUniqueConflict(err)) {
        const existing = this.findByClientId(clientId);
        if (existing) return { event: existing, duplicate: true };
      }
      throw err;
    }
    this.emit(full);
    return { event: full, duplicate: false };
  }

  appendEvent(ev: NewAppEvent, atDate?: Date): AppEvent {
    return this.appendEventIdempotent(ev, atDate).event;
  }

  listMessageEvents(opts: { limit?: number; channel?: string; role?: 'owner' | 'assistant' } = {}): MessageEvent[] {
    const where: string[] = ["type = 'message'"];
    const params: SQLInputValue[] = [];
    if (opts.role) { where.push('role = ?'); params.push(opts.role); }
    const ch = this.channelFilter(opts.channel);
    if (ch.clause) { where.push(ch.clause); params.push(...ch.params); }
    params.push(Math.max(1, Math.min(200, opts.limit ?? 24)));
    const rows = this.all<{ payload: string }>(`SELECT payload FROM messages WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`, ...params);
    return rows.reverse().map((r) => JSON.parse(r.payload) as MessageEvent);
  }

  searchEvents(query: string, opts: { limit?: number; channel?: string } = {}): SearchEventHit[] {
    const matchExpr = buildSafeFtsQuery(query);
    if (!matchExpr) return [];
    const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
    const hasCh = opts.channel !== undefined;
    try {
      const rows = this.all<{ payload: string; snip: string }>(
        `SELECT m.payload, snippet(messages_fts, 2, '[', ']', '…', 12) AS snip
         FROM messages_fts f JOIN messages m ON m.seq = f.seq
         WHERE messages_fts MATCH ?${hasCh ? ' AND f.channel = ?' : ''}
         ORDER BY bm25(messages_fts), m.seq DESC LIMIT ?`,
        ...(hasCh ? [matchExpr, opts.channel!, limit] : [matchExpr, limit]),
      );
      return rows.map((r) => ({ event: JSON.parse(r.payload) as AppEvent, snippet: String(r.snip ?? '') }));
    } catch {
      return [];
    }
  }

  pruneOldData(retentionDays = 90): { messagesDeleted: number; proactiveDeleted: number; askedDeleted: number } {
    const cutoff = new Date(this.nowFn().getTime() - Math.max(1, retentionDays) * 86_400_000).toISOString();
    return this.inTx(() => {
      this.run('DELETE FROM messages_fts WHERE seq IN (SELECT seq FROM messages WHERE at < ?)', cutoff);
      return {
        messagesDeleted: Number(this.run('DELETE FROM messages WHERE at < ?', cutoff).changes ?? 0),
        proactiveDeleted: Number(this.run("DELETE FROM proactive_queue WHERE status != 'pending' AND created_at < ?", cutoff).changes ?? 0),
        askedDeleted: Number(this.run('DELETE FROM asked_topics WHERE asked_at < ?', cutoff).changes ?? 0),
      };
    });
  }

  listEvents(opts: { afterSeq?: number; beforeSeq?: number; limit?: number; channel?: string } = {}): AppEvent[] {
    return this.listEventsPage(opts).events;
  }

  listEventsPage(
    opts: { afterSeq?: number; beforeSeq?: number; limit?: number; channel?: string } = {},
  ): { events: AppEvent[]; hasMore: boolean; lastSeq: number; oldestSeq: number } {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.afterSeq !== undefined) { where.push('seq > ?'); params.push(opts.afterSeq); }
    if (opts.beforeSeq !== undefined) { where.push('seq < ?'); params.push(opts.beforeSeq); }
    const ch = this.channelFilter(opts.channel);
    if (ch.clause) { where.push(ch.clause); params.push(...ch.params); }

    const asc = opts.afterSeq !== undefined;
    const rows = this.all<{ payload: string }>(
      `SELECT payload FROM messages${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ${asc ? 'ASC' : 'DESC'} LIMIT ?`,
      ...params,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    if (!asc) sliced.reverse();
    return { events: sliced.map((r) => JSON.parse(r.payload) as AppEvent), hasMore, lastSeq: this.getLatestSeq(), oldestSeq: this.getOldestSeq() };
  }

  getEventBySeq(seq: number): AppEvent | null {
    const row = this.one<{ payload: string }>('SELECT payload FROM messages WHERE seq = ? LIMIT 1', seq);
    return row ? (JSON.parse(row.payload) as AppEvent) : null;
  }

  getLatestSeq(): number { return this.one<{ v: number | null }>('SELECT MAX(seq) AS v FROM messages')?.v ?? 0; }
  getOldestSeq(): number { return this.one<{ v: number | null }>('SELECT MIN(seq) AS v FROM messages')?.v ?? 0; }
  getReadSeq(channel = ''): number { return this.one<{ read_seq: number }>('SELECT read_seq FROM read_cursors WHERE channel = ? LIMIT 1', channel)?.read_seq ?? 0; }

  setReadSeq(channel: string, upTo: number): number {
    const next = Math.max(this.getReadSeq(channel), Math.max(0, Math.floor(Number.isFinite(upTo) ? upTo : 0)));
    this.run(
      `INSERT INTO read_cursors (channel, read_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(channel) DO UPDATE SET read_seq = MAX(read_cursors.read_seq, excluded.read_seq), updated_at = excluded.updated_at`,
      channel, next, this.nowFn().toISOString(),
    );
    return next;
  }

  getChannelSummary(channel = ''): {
    lastSeq: number; count: number; readSeq: number; unread: number;
    lastAt?: string; preview?: string; lastAuthor?: string;
  } {
    const { clause: where, params } = this.channelFilter(channel);
    const stats = this.one<{ cnt: number; max_seq: number | null }>(`SELECT COUNT(*) AS cnt, MAX(seq) AS max_seq FROM messages WHERE ${where}`, ...params);
    const readSeq = this.getReadSeq(channel);
    const unread = Number(
      this.one<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM messages WHERE ${where} AND seq > ? AND (role IS NULL OR role != 'owner') AND type IN ('message', 'card')`,
        ...params, readSeq,
      )?.cnt ?? 0,
    );
    const lastRow = this.one<{ payload: string }>(
      `SELECT payload FROM messages WHERE ${where} AND type IN ('message', 'card', 'notice') ORDER BY seq DESC LIMIT 1`,
      ...params,
    );

    let lastAt: string | undefined;
    let preview: string | undefined;
    let lastAuthor: string | undefined;
    if (lastRow) {
      const ev = JSON.parse(lastRow.payload) as AppEvent;
      lastAt = ev.at;
      lastAuthor = ev.author?.name ?? (ev.type === 'message' && ev.role === 'owner' ? 'Developer' : 'Latte');
      if (ev.type === 'message' || ev.type === 'notice') {
        const cleaned = ev.text.replace(/\s+/g, ' ').trim();
        preview = cleaned
          ? cleaned.slice(0, 140)
          : ev.type === 'message' && ev.attachments?.length
            ? `[첨부] ${ev.attachments.map((a) => a.name).join(', ')}`.slice(0, 140)
            : undefined;
      } else if (ev.type === 'card') {
        preview = ev.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
      }
    }
    return {
      lastSeq: stats?.max_seq ?? 0,
      count: Number(stats?.cnt ?? 0),
      readSeq,
      unread,
      ...(lastAt ? { lastAt } : {}),
      ...(preview ? { preview } : {}),
      ...(lastAuthor ? { lastAuthor } : {}),
    };
  }

  getLastOwnerMessageAt(): Date | null {
    const row = this.one<{ at: string }>("SELECT at FROM messages WHERE role = 'owner' ORDER BY seq DESC LIMIT 1");
    return row ? new Date(row.at) : null;
  }

  getRecentAssistantTexts(sinceIso: string, limit = 10): string[] {
    return this.all<{ payload: string }>(
      "SELECT payload FROM messages WHERE type IN ('message', 'notice') AND (role = 'assistant' OR role IS NULL) AND at > ? ORDER BY seq DESC LIMIT ?",
      sinceIso, limit,
    )
      .map((r) => {
        const ev = JSON.parse(r.payload) as AppEvent;
        return ev.type === 'message' || ev.type === 'notice' ? ev.text : '';
      })
      .filter(Boolean);
  }

  /* ------------------------------ Decision Cards ----------------------------- */

  private upsertCardFromEvent(ev: CardEvent): void {
    this.run(
      `INSERT INTO cards (card_id, seq, card_kind, state, event_json, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, 'open', ?, ?, ?, ?)
       ON CONFLICT(card_id) DO UPDATE SET seq = excluded.seq, event_json = excluded.event_json, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      ev.cardId, ev.seq, ev.cardKind, JSON.stringify(ev), ev.expiresAt, ev.at, ev.at,
    );
  }

  private markCardClosed(cardId: string, state: Exclude<CardState, 'open'>, answer?: string, remembered?: boolean, at?: string): void {
    this.run(
      'UPDATE cards SET state = ?, answer = COALESCE(?, answer), remembered = ?, updated_at = ? WHERE card_id = ?',
      state, answer ?? null, remembered ? 1 : 0, at ?? this.nowFn().toISOString(), cardId,
    );
  }

  getCard(cardId: string): StoredCard | null {
    const row = this.one('SELECT * FROM cards WHERE card_id = ? LIMIT 1', cardId);
    return row ? this.mapCardRow(row) : null;
  }

  expireStaleCards(now?: Date): CardClosedEvent[] {
    const expired = this.all<{ card_id: string }>("SELECT card_id FROM cards WHERE state = 'open' AND expires_at <= ?", (now ?? this.nowFn()).toISOString());
    return expired.map((r) => this.appendEvent({ type: 'card_closed', cardId: r.card_id, state: 'expired' }, now) as CardClosedEvent);
  }

  listOpenCards(now?: Date, opts: { autoExpire?: boolean } = {}): StoredCard[] {
    if (opts.autoExpire !== false) this.expireStaleCards(now);
    return this.all("SELECT * FROM cards WHERE state = 'open' ORDER BY created_at DESC").map((r) => this.mapCardRow(r));
  }

  listClosedCards(limit = 50): StoredCard[] {
    return this.all("SELECT * FROM cards WHERE state != 'open' ORDER BY updated_at DESC LIMIT ?", Math.max(1, Math.min(200, limit))).map((r) => this.mapCardRow(r));
  }

  closeCard(cardId: string, state: Exclude<CardState, 'open'>, opts: { answer?: string; remembered?: boolean } = {}): CardClosedEvent | null {
    const existing = this.getCard(cardId);
    if (!existing || existing.state !== 'open') return null;
    return this.appendEvent({
      type: 'card_closed',
      cardId,
      state,
      answer: opts.answer,
      remembered: opts.remembered,
      devSession: existing.event.devSession,
      workId: existing.event.workId,
    }) as CardClosedEvent;
  }

  private mapCardRow(r: Row): StoredCard {
    return {
      cardId: String(r.card_id),
      seq: Number(r.seq),
      cardKind: r.card_kind as StoredCard['cardKind'],
      state: r.state as CardState,
      event: JSON.parse(String(r.event_json)) as CardEvent,
      answer: optStr(r.answer),
      remembered: Boolean(r.remembered),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  /* ----------------------------- Proactive Queue ----------------------------- */

  enqueueProactive(item: Omit<ProactiveQueueItem, 'status' | 'createdAt'> & { status?: ProactiveStatus; createdAt?: string }): boolean {
    const info = this.run(
      `INSERT OR IGNORE INTO proactive_queue (
        key, kind, topic, urgent, text, next_actions_json, dev_session, work_id, card_id,
        pr_card_json, level, push_title, status, reason, created_at, not_before, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.key, item.kind, item.topic ?? null, item.urgent ? 1 : 0, item.text,
      item.nextActions?.length ? JSON.stringify(item.nextActions) : null,
      item.devSession ?? null, item.workId ?? null, item.cardId ?? null,
      item.prCard ? JSON.stringify(item.prCard) : null,
      item.level ?? null, item.pushTitle ?? null, item.status ?? 'pending', item.reason ?? null,
      item.createdAt ?? this.nowFn().toISOString(), item.notBefore ?? null, item.sentAt ?? null,
    );
    return Number(info.changes) > 0;
  }

  hasRecentProactiveTopic(topic: string, sinceIso: string): boolean {
    return Boolean(this.one<{ hit: number }>("SELECT 1 AS hit FROM proactive_queue WHERE topic = ? AND status <> 'dropped' AND created_at > ? LIMIT 1", topic, sinceIso)?.hit);
  }

  listPendingProactive(limit = 50): ProactiveQueueItem[] {
    return this.all("SELECT * FROM proactive_queue WHERE status = 'pending' ORDER BY COALESCE(not_before, created_at) ASC, key ASC LIMIT ?", limit).map((r) => ({
      key: String(r.key),
      kind: String(r.kind),
      topic: optStr(r.topic),
      urgent: Boolean(r.urgent),
      text: String(r.text),
      nextActions: optJson<string[]>(r.next_actions_json),
      devSession: optStr(r.dev_session),
      workId: optStr(r.work_id),
      cardId: optStr(r.card_id),
      prCard: optJson<ProactivePrCardSpec>(r.pr_card_json),
      level: optStr(r.level) as ProactiveQueueItem['level'],
      pushTitle: optStr(r.push_title),
      status: r.status as ProactiveStatus,
      reason: optStr(r.reason),
      createdAt: String(r.created_at),
      notBefore: optStr(r.not_before),
      sentAt: optStr(r.sent_at),
    }));
  }

  getProactiveSentTimestamps(sinceIso: string): Date[] {
    return this.all<{ sent_at: string }>("SELECT sent_at FROM proactive_queue WHERE status = 'sent' AND sent_at > ? ORDER BY sent_at ASC", sinceIso).map((r) => new Date(r.sent_at));
  }

  countNonUrgentProactiveSentSince(sinceIso: string): number {
    return Number(this.one<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM proactive_queue WHERE status = 'sent' AND urgent = 0 AND sent_at >= ?", sinceIso)?.cnt ?? 0);
  }

  markProactiveSent(key: string, sentAt?: Date): void {
    this.run("UPDATE proactive_queue SET status = 'sent', sent_at = ? WHERE key = ?", (sentAt ?? this.nowFn()).toISOString(), key);
  }

  markProactiveDropped(key: string, reason: string): void {
    this.run("UPDATE proactive_queue SET status = 'dropped', reason = ? WHERE key = ?", reason, key);
  }

  /* ------------------------------ Memory Facts ------------------------------- */

  upsertMemoryFact(input: { scope?: 'global' | 'project'; project?: string; key: string; value: string; source?: 'user' | 'rule' | 'inferred' }): MemoryFact {
    const nowIso = this.nowFn().toISOString();
    const scope = input.scope ?? (input.project ? 'project' : 'global');
    const project = scope === 'project' ? input.project?.trim() || undefined : undefined;
    const key = input.key.trim();
    const value = input.value.trim();
    const source = input.source ?? 'user';

    const existing = this.one<{ id: string; created_at: string }>(
      "SELECT id, created_at FROM memory_facts WHERE scope = ? AND COALESCE(project, '') = COALESCE(?, '') AND fact_key = ? LIMIT 1",
      scope, project ?? null, key,
    );
    if (existing) {
      this.run('UPDATE memory_facts SET fact_value = ?, source = ?, updated_at = ? WHERE id = ?', value, source, nowIso, existing.id);
      return { id: existing.id, scope, project, key, value, source, createdAt: existing.created_at, updatedAt: nowIso };
    }
    const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
    this.run('INSERT INTO memory_facts (id, scope, project, fact_key, fact_value, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, scope, project ?? null, key, value, source, nowIso, nowIso);
    return { id, scope, project, key, value, source, createdAt: nowIso, updatedAt: nowIso };
  }

  listMemoryFacts(opts: { project?: string; scope?: 'global' | 'project' } = {}): MemoryFact[] {
    const rows = opts.project
      ? this.all("SELECT * FROM memory_facts WHERE scope = 'global' OR project = ? ORDER BY scope DESC, updated_at DESC", opts.project)
      : opts.scope
        ? this.all('SELECT * FROM memory_facts WHERE scope = ? ORDER BY updated_at DESC', opts.scope)
        : this.all('SELECT * FROM memory_facts ORDER BY updated_at DESC');
    return rows.map((r) => ({
      id: String(r.id),
      scope: r.scope as 'global' | 'project',
      project: optStr(r.project),
      key: String(r.fact_key),
      value: String(r.fact_value),
      source: r.source as MemoryFact['source'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  deleteMemoryFact(idOrKey: string, project?: string): boolean {
    if (Number(this.run('DELETE FROM memory_facts WHERE id = ?', idOrKey).changes) > 0) return true;
    const byKey = project
      ? this.run('DELETE FROM memory_facts WHERE fact_key = ? AND project = ?', idOrKey, project)
      : this.run('DELETE FROM memory_facts WHERE fact_key = ?', idOrKey);
    return Number(byKey.changes) > 0;
  }

  countMemoryFacts(): number { return Number(this.one<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM memory_facts')?.cnt ?? 0); }

  formatMemoryContext(project?: string): string {
    return this.listMemoryFacts(project ? { project } : {})
      .map((f) => `- ${f.scope === 'project' && f.project ? `[${f.project}] ` : '[global] '}${f.key}: ${f.value}`)
      .join('\n');
  }

  /* ------------------------------ Asked Topics ------------------------------- */

  recordAskedTopic(topic: string, question: string): AskedTopic {
    const nowIso = this.nowFn().toISOString();
    const norm = topic.trim().toLowerCase();
    const existing = this.getAskedTopic(norm);
    if (existing) {
      const count = existing.count + 1;
      this.run('UPDATE asked_topics SET question = ?, asked_at = ?, count = ? WHERE topic = ?', question, nowIso, count, norm);
      return { ...existing, question, askedAt: nowIso, count };
    }
    this.run('INSERT INTO asked_topics (topic, question, asked_at, count) VALUES (?, ?, ?, 1)', norm, question, nowIso);
    return { topic: norm, question, askedAt: nowIso, count: 1 };
  }

  markTopicAnswered(topic: string): void {
    this.run('UPDATE asked_topics SET answered_at = ? WHERE topic = ?', this.nowFn().toISOString(), topic.trim().toLowerCase());
  }

  getAskedTopic(topic: string): AskedTopic | null {
    const r = this.one('SELECT * FROM asked_topics WHERE topic = ? LIMIT 1', topic.trim().toLowerCase());
    return r ? { topic: String(r.topic), question: String(r.question), askedAt: String(r.asked_at), answeredAt: optStr(r.answered_at), count: Number(r.count) } : null;
  }

  wasAskedRecently(topic: string, withinMs: number, now?: Date): boolean {
    const item = this.getAskedTopic(topic);
    return Boolean(item && (now ?? this.nowFn()).getTime() - new Date(item.askedAt).getTime() < withinMs);
  }

  /* ------------------------------- Dev Works --------------------------------- */

  saveDevWork(w: DevWork): DevWork {
    this.run(
      `INSERT INTO dev_works (
        id, session_id, project, title, task, members_json, discuss, phase,
        detail, pr_url, ref, steers_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id, project = excluded.project, title = excluded.title,
        task = excluded.task, members_json = excluded.members_json, discuss = excluded.discuss,
        phase = excluded.phase, detail = excluded.detail, pr_url = excluded.pr_url,
        ref = excluded.ref, steers_json = excluded.steers_json, updated_at = excluded.updated_at`,
      w.id, w.sessionId, w.project, w.title, w.task, JSON.stringify(w.members), w.discuss ? 1 : 0,
      w.phase, w.detail, w.prUrl ?? null, w.ref ?? null, JSON.stringify(w.steers), w.createdAt, w.updatedAt,
    );
    return w;
  }

  getDevWork(id: string): DevWork | null {
    const row = this.one('SELECT * FROM dev_works WHERE id = ? LIMIT 1', id);
    return row ? this.mapDevWorkRow(row) : null;
  }

  getDevWorkBySession(sessionId: string): DevWork | null {
    const row = this.one('SELECT * FROM dev_works WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1', sessionId);
    return row ? this.mapDevWorkRow(row) : null;
  }

  listDevWorks(opts: { phases?: DevWorkPhase[]; project?: string; limit?: number } = {}): DevWork[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.phases?.length) { where.push(`phase IN (${opts.phases.map(() => '?').join(', ')})`); params.push(...opts.phases); }
    if (opts.project) { where.push('project = ?'); params.push(opts.project); }
    params.push(Math.max(1, Math.min(200, opts.limit ?? 50)));
    return this.all(`SELECT * FROM dev_works${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`, ...params).map((r) => this.mapDevWorkRow(r));
  }

  private mapDevWorkRow(r: Row): DevWork {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      project: String(r.project),
      title: String(r.title),
      task: String(r.task),
      members: JSON.parse(String(r.members_json)) as string[],
      discuss: Boolean(r.discuss),
      phase: r.phase as DevWorkPhase,
      detail: String(r.detail),
      prUrl: optStr(r.pr_url),
      ref: optStr(r.ref),
      steers: JSON.parse(String(r.steers_json)) as string[],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}

function isClientIdUniqueConflict(err: unknown): boolean {
  const msg = String((err as { message?: unknown } | null)?.message ?? '');
  return /UNIQUE constraint failed/i.test(msg) && /client_id/i.test(msg);
}

function extractSearchableText(ev: AppEvent): string {
  if (ev.type === 'message') {
    return [
      ev.text,
      ...(ev.sections ?? []).map((s) => `${s.heading} ${s.body}`),
      ...(ev.structuredCard ? [ev.structuredCard.title, ...ev.structuredCard.items.map((it) => `${it.label} ${it.detail}`)] : []),
    ].filter(Boolean).join('\n').trim();
  }
  if (ev.type === 'notice') return ev.text.trim();
  if (ev.type === 'card') return `${ev.summary}${ev.note ? `\n${ev.note}` : ''}`.trim();
  return '';
}

function buildSafeFtsQuery(raw: string): string {
  return raw.trim().split(/\s+/).map((t) => t.replace(/["'()*^:]/g, '').trim()).filter(Boolean).slice(0, 12).map((t) => `"${t}"`).join(' AND ');
}
