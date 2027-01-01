/**
 * Zero-dependency Cross-Session FTS5 Search (`node:sqlite`) + Isolated Handoff Snapshot.
 *
 * - SQLite FTS5 `messages_fts(user_text, assistant_text, tool_text, identifiers)`
 *   with weighted `bm25(messages_fts, 3.0, 2.0, 1.0, 1.0)`.
 * - `identifierShadowTerms(text)` splits camelCase, PascalCase, snake_case, kebab-case, and paths.
 * - `files(dev, ino, byte_offset, prefix_hash)` enables safe incremental tail-append indexing.
 * - Query planner cascades `phrase → AND → OR` with literal pattern detection for error traces/paths.
 * - `buildSessionHandoffSnapshot()` exports a single session to an isolated temp markdown file +
 *   `focused`/`full` handoff prompt without ever exposing raw database paths.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { maskSecrets } from '../lib/mask.js';

export type SearchStrategy = 'phrase' | 'and' | 'or';
export type HandoffMode = 'focused' | 'full';

export interface IndexedTurnInput {
  turnIndex: number;
  role: string;
  userText?: string;
  assistantText?: string;
  toolText?: string;
  timestamp?: string;
}

export interface SessionMetaInput {
  sessionId: string;
  project?: string;
  title?: string;
  branch?: string;
}

export interface SessionSearchHit {
  sessionId: string;
  project?: string;
  title?: string;
  branch?: string;
  turnIndex: number;
  role: string;
  snippet: string;
  score: number;
  timestamp?: string;
}

export interface SessionSearchResult {
  query: string;
  strategy: SearchStrategy;
  literal: boolean;
  hits: SessionSearchHit[];
}

export interface IndexFileResult {
  status: 'unchanged' | 'appended' | 'reindexed';
  indexedRows: number;
  byteOffset: number;
}

export interface SessionHandoffTurn {
  role: string;
  text: string;
  at?: string;
  toolSummary?: string;
}

export interface SessionHandoffInput {
  sessionId: string;
  title?: string;
  project?: string;
  branch?: string;
  turns: readonly SessionHandoffTurn[];
  mode?: HandoffMode;
  focusTopic?: string;
  outDir?: string;
}

export interface SessionHandoffSnapshot {
  sessionId: string;
  mode: HandoffMode;
  snapshotPath: string;
  prompt: string;
  includedTurns: number;
  totalTurns: number;
}

const PREFIX_HASH_BYTES = 4096;
const MAX_SHADOW_CHARS = 8000;

/**
 * Splits camelCase, PascalCase, snake_case, kebab-case, and file/module paths into lowercase
 * searchable shadow terms so queries like `"refresh token"` match `refreshAuthToken` or `refresh_token.ts`.
 */
export function identifierShadowTerms(text: string): string {
  if (!text) return '';
  const seenPhrases = new Set<string>();
  const out: string[] = [];
  let len = 0;

  const candidates = text.match(/[A-Za-z0-9_./:@-]{3,}/g) ?? [];
  for (const raw of candidates) {
    const hasBoundary = /[_./:@-]/.test(raw) || /[a-z0-9][A-Z]/.test(raw) || /[A-Z]{2,}[a-z]/.test(raw);
    if (!hasBoundary) continue;
    const expanded = raw
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_./:@-]+/g, ' ');
    const parts = expanded.split(/\s+/).map((p) => p.toLowerCase()).filter((p) => p.length >= 2);
    if (parts.length < 2) continue;
    const phrase = parts.join(' ');
    if (seenPhrases.has(phrase) || len + phrase.length + 1 > MAX_SHADOW_CHARS) continue;
    seenPhrases.add(phrase);
    out.push(phrase);
    len += phrase.length + 1;
  }
  return out.join(' ');
}

const LITERAL_PATTERN_RE =
  /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}:\d+|\b(?:ERR_[A-Z0-9_]+|E[A-Z]{3,}|[A-Z][A-Za-z]+Error:|ENOENT|EACCES|ETIMEDOUT|SQLITE_[A-Z_]+)\b)/;

export function isLiteralSearchPattern(query: string): boolean {
  const q = query.trim();
  if (!q) return false;
  if ((q.startsWith('"') && q.endsWith('"')) || (q.startsWith("'") && q.endsWith("'"))) return true;
  return LITERAL_PATTERN_RE.test(q);
}

const quoteFts = (term: string): string => `"${term.replace(/"/g, '""')}"`;

function extractSearchTerms(query: string): string[] {
  const cleaned = query.trim().replace(/^["']|["']$/g, '');
  const rawTokens = cleaned.match(/[A-Za-z0-9가-힣_./:-]+/g) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (t: string) => {
    const key = t.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    terms.push(t);
  };
  for (const tok of rawTokens) {
    add(tok);
    const shadows = identifierShadowTerms(tok);
    if (shadows) {
      for (const s of shadows.split(' ')) add(s);
    }
  }
  return terms.slice(0, 16);
}

export function planSearchQueries(rawQuery: string): { literal: boolean; plans: Array<{ strategy: SearchStrategy; matchExpr: string }> } {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { literal: false, plans: [] };
  const literal = isLiteralSearchPattern(trimmed);
  const unquoted = trimmed.replace(/^["']|["']$/g, '').trim();
  const baseWords = (unquoted.match(/[A-Za-z0-9가-힣]+/g) ?? []).slice(0, 12);
  const expandedTerms = extractSearchTerms(unquoted);

  const plans: Array<{ strategy: SearchStrategy; matchExpr: string }> = [];
  const seenExpr = new Set<string>();
  const addPlan = (strategy: SearchStrategy, matchExpr: string) => {
    if (!matchExpr || seenExpr.has(matchExpr)) return;
    seenExpr.add(matchExpr);
    plans.push({ strategy, matchExpr });
  };

  // Stage 1: exact phrase (ideal for error traces, file paths, multi-word phrases)
  if (literal || baseWords.length >= 2) {
    addPlan('phrase', quoteFts(unquoted));
  }
  // Stage 2: AND across core words (or expanded identifier terms if single identifier)
  const andTerms = baseWords.length >= 2 ? baseWords : expandedTerms;
  if (andTerms.length >= 1) {
    addPlan('and', andTerms.map(quoteFts).join(' AND '));
  }
  // Stage 3: OR fallback across expanded terms
  if (expandedTerms.length >= 2) {
    addPlan('or', expandedTerms.map(quoteFts).join(' OR '));
  }
  return { literal, plans };
}

function sha256Prefix(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf.subarray(0, PREFIX_HASH_BYTES)).digest('hex');
}

function parseJsonlLine(line: string, turnIndex: number): IndexedTurnInput | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(trimmed) as Record<string, unknown>; } catch { return null; }

  const role = typeof obj.role === 'string' ? obj.role : typeof obj.type === 'string' ? obj.type : 'message';
  const text = typeof obj.text === 'string'
    ? obj.text
    : typeof obj.content === 'string'
      ? obj.content
      : '';
  const tool = typeof obj.toolText === 'string'
    ? obj.toolText
    : typeof obj.tool === 'string'
      ? obj.tool
      : Array.isArray(obj.tools)
        ? obj.tools.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).join('\n')
        : '';
  const timestamp = typeof obj.at === 'string'
    ? obj.at
    : typeof obj.timestamp === 'string'
      ? obj.timestamp
      : undefined;

  const userText = typeof obj.userText === 'string' ? obj.userText : role === 'user' ? text : '';
  const assistantText = typeof obj.assistantText === 'string' ? obj.assistantText : role === 'assistant' || role === 'review' ? text : '';
  const toolText = tool || (role === 'tool' ? text : '');
  if (!userText && !assistantText && !toolText) return null;

  return {
    turnIndex: typeof obj.turnIndex === 'number' ? obj.turnIndex : turnIndex,
    role,
    userText,
    assistantText,
    toolText,
    ...(timestamp ? { timestamp } : {}),
  };
}

export class SessionSearchIndex {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(readonly dbPath: string = ':memory:') {
    if (dbPath !== ':memory:') {
      fsSync.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        dev INTEGER NOT NULL,
        ino INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        prefix_hash TEXT NOT NULL,
        next_turn_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        source_path TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        project TEXT,
        title TEXT,
        branch TEXT,
        timestamp TEXT,
        user_text TEXT NOT NULL DEFAULT '',
        assistant_text TEXT NOT NULL DEFAULT '',
        tool_text TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
      CREATE INDEX IF NOT EXISTS idx_messages_source ON messages(source_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        user_text,
        assistant_text,
        tool_text,
        identifiers
      );
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private insertTurn(sourcePath: string, meta: SessionMetaInput, turn: IndexedTurnInput): void {
    const userText = maskSecrets(turn.userText ?? '');
    const assistantText = maskSecrets(turn.assistantText ?? '');
    const toolText = maskSecrets(turn.toolText ?? '');
    const identifiers = identifierShadowTerms(`${meta.title ?? ''} ${meta.branch ?? ''} ${userText} ${assistantText} ${toolText}`);

    const info = this.db.prepare(
      `INSERT INTO messages (session_id, source_path, turn_index, role, project, title, branch, timestamp, user_text, assistant_text, tool_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      meta.sessionId,
      sourcePath,
      turn.turnIndex,
      turn.role,
      meta.project ?? null,
      meta.title ?? null,
      meta.branch ?? null,
      turn.timestamp ?? null,
      userText,
      assistantText,
      toolText,
    );
    const rowId = Number(info.lastInsertRowid);
    this.db.prepare(
      `INSERT INTO messages_fts (rowid, user_text, assistant_text, tool_text, identifiers) VALUES (?, ?, ?, ?, ?)`,
    ).run(rowId, userText, assistantText, toolText, identifiers);
  }

  private deleteBySource(sourcePath: string): void {
    this.db.prepare(`DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE source_path = ?)`).run(sourcePath);
    this.db.prepare(`DELETE FROM messages WHERE source_path = ?`).run(sourcePath);
  }

  /** Indexes (or replaces) an in-memory session's turns directly. */
  indexSessionTurns(meta: SessionMetaInput, turns: readonly IndexedTurnInput[]): number {
    const virtualSource = `memory://${meta.sessionId}`;
    this.db.exec('BEGIN');
    try {
      this.deleteBySource(virtualSource);
      for (const t of turns) this.insertTurn(virtualSource, meta, t);
      this.db.exec('COMMIT');
      return turns.length;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Incrementally indexes a newline-delimited JSON transcript file using `(dev, ino, byte_offset, prefix_hash)`.
   * Appended lines only read and index the tail; rotated/truncated/rewritten files cleanly re-index.
   */
  indexTranscriptFile(filePath: string, meta?: Partial<SessionMetaInput>): IndexFileResult {
    const absPath = path.resolve(filePath);
    const st = fsSync.statSync(absPath);
    const fd = fsSync.openSync(absPath, 'r');
    let prefixHash = '';
    try {
      const existing = this.db.prepare(
        `SELECT dev, ino, byte_offset, prefix_hash, next_turn_index FROM files WHERE path = ?`,
      ).get(absPath) as { dev: number; ino: number; byte_offset: number; prefix_hash: string; next_turn_index: number } | undefined;

      const dev = Number(st.dev);
      const ino = Number(st.ino);
      let sameIdentity = false;
      if (existing && existing.dev === dev && existing.ino === ino && st.size >= existing.byte_offset) {
        const checkLen = Math.min(existing.byte_offset, PREFIX_HASH_BYTES);
        const checkBuf = Buffer.alloc(checkLen);
        if (checkLen > 0) fsSync.readSync(fd, checkBuf, 0, checkLen, 0);
        sameIdentity = sha256Prefix(checkBuf) === existing.prefix_hash;
      }

      if (sameIdentity && existing!.byte_offset === st.size) {
        return { status: 'unchanged', indexedRows: 0, byteOffset: existing!.byte_offset };
      }

      const isAppend = sameIdentity && st.size > existing!.byte_offset;
      const startOffset = isAppend ? existing!.byte_offset : 0;
      const readLen = st.size - startOffset;
      const tailBuf = Buffer.alloc(readLen);
      if (readLen > 0) fsSync.readSync(fd, tailBuf, 0, readLen, startOffset);

      // Only consume up to the last newline (or full file if no partial line needs deferral).
      const lastNl = tailBuf.lastIndexOf(0x0a);
      const consumeLen = lastNl >= 0 ? lastNl + 1 : readLen;
      const newOffset = startOffset + consumeLen;
      const newPrefixLen = Math.min(newOffset, PREFIX_HASH_BYTES);
      const newPrefixBuf = Buffer.alloc(newPrefixLen);
      if (newPrefixLen > 0) fsSync.readSync(fd, newPrefixBuf, 0, newPrefixLen, 0);
      prefixHash = sha256Prefix(newPrefixBuf);
      const chunkText = tailBuf.subarray(0, consumeLen).toString('utf8');
      const lines = chunkText.split('\n').filter((l) => l.trim().length > 0);

      const sessionMeta: SessionMetaInput = {
        sessionId: meta?.sessionId ?? path.basename(absPath, path.extname(absPath)),
        project: meta?.project,
        title: meta?.title,
        branch: meta?.branch,
      };

      let turnCursor = isAppend ? existing!.next_turn_index : 0;
      let indexedRows = 0;

      this.db.exec('BEGIN');
      try {
        if (!isAppend) this.deleteBySource(absPath);
        for (const line of lines) {
          const parsed = parseJsonlLine(line, turnCursor);
          if (parsed) {
            this.insertTurn(absPath, sessionMeta, parsed);
            indexedRows++;
          }
          turnCursor++;
        }
        this.db.prepare(
          `INSERT INTO files (path, session_id, dev, ino, byte_offset, prefix_hash, next_turn_index, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             session_id = excluded.session_id,
             dev = excluded.dev,
             ino = excluded.ino,
             byte_offset = excluded.byte_offset,
             prefix_hash = excluded.prefix_hash,
             next_turn_index = excluded.next_turn_index,
             updated_at = excluded.updated_at`,
        ).run(absPath, sessionMeta.sessionId, dev, ino, newOffset, prefixHash, turnCursor, Date.now());
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }

      return { status: isAppend ? 'appended' : 'reindexed', indexedRows, byteOffset: newOffset };
    } finally {
      fsSync.closeSync(fd);
    }
  }

  /**
   * Executes weighted FTS5 BM25 search (`user_text=3.0, assistant_text=2.0, tool_text=1.0, identifiers=1.0`)
   * using the `phrase → AND → OR` query planner.
   */
  search(query: string, opts: { project?: string; sessionId?: string; limit?: number } = {}): SessionSearchResult {
    const limit = Math.min(50, Math.max(1, opts.limit ?? 10));
    const planned = planSearchQueries(query);
    if (!planned.plans.length) {
      return { query, strategy: 'and', literal: planned.literal, hits: [] };
    }

    const filters: string[] = [];
    const filterParams: (string | number)[] = [];
    if (opts.project) { filters.push('m.project = ?'); filterParams.push(opts.project); }
    if (opts.sessionId) { filters.push('m.session_id = ?'); filterParams.push(opts.sessionId); }
    const extraWhere = filters.length ? ` AND ${filters.join(' AND ')}` : '';

    const stmt = this.db.prepare(`
      SELECT
        m.session_id,
        m.project,
        m.title,
        m.branch,
        m.turn_index,
        m.role,
        m.timestamp,
        m.user_text,
        m.assistant_text,
        m.tool_text,
        bm25(messages_fts, 3.0, 2.0, 1.0, 1.0) AS score
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.rowid
      WHERE messages_fts MATCH ?${extraWhere}
      ORDER BY score ASC, m.turn_index DESC
      LIMIT ?
    `);

    for (const plan of planned.plans) {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = stmt.all(plan.matchExpr, ...filterParams, limit) as Array<Record<string, unknown>>;
      } catch {
        continue;
      }
      if (rows.length > 0) {
        const hits: SessionSearchHit[] = rows.map((r) => {
          const body = String(r.user_text || r.assistant_text || r.tool_text || '').trim();
          const snippet = maskSecrets(body.length > 260 ? `${body.slice(0, 260)}…` : body);
          return {
            sessionId: String(r.session_id),
            ...(r.project ? { project: String(r.project) } : {}),
            ...(r.title ? { title: String(r.title) } : {}),
            ...(r.branch ? { branch: String(r.branch) } : {}),
            turnIndex: Number(r.turn_index),
            role: String(r.role),
            snippet,
            score: Number(r.score),
            ...(r.timestamp ? { timestamp: String(r.timestamp) } : {}),
          };
        });
        return { query, strategy: plan.strategy, literal: planned.literal, hits };
      }
    }

    return { query, strategy: planned.plans.at(-1)?.strategy ?? 'or', literal: planned.literal, hits: [] };
  }

  /** Exports turns for a single session (without exposing DB or raw file paths). */
  exportSessionTurns(sessionId: string): { meta: SessionMetaInput; turns: SessionHandoffTurn[] } | null {
    const rows = this.db.prepare(
      `SELECT session_id, project, title, branch, turn_index, role, timestamp, user_text, assistant_text, tool_text
       FROM messages WHERE session_id = ? ORDER BY turn_index ASC, id ASC`,
    ).all(sessionId) as Array<Record<string, unknown>>;
    if (!rows.length) return null;
    const first = rows[0]!;
    const meta: SessionMetaInput = {
      sessionId: String(first.session_id),
      ...(first.project ? { project: String(first.project) } : {}),
      ...(first.title ? { title: String(first.title) } : {}),
      ...(first.branch ? { branch: String(first.branch) } : {}),
    };
    const turns: SessionHandoffTurn[] = rows.map((r) => ({
      role: String(r.role),
      text: String(r.user_text || r.assistant_text || r.tool_text || ''),
      ...(r.timestamp ? { at: String(r.timestamp) } : {}),
      ...(r.tool_text && (r.user_text || r.assistant_text) ? { toolSummary: String(r.tool_text) } : {}),
    }));
    return { meta, turns };
  }
}

/**
 * Exports a single session to an isolated temp markdown snapshot and generates a `focused` or `full`
 * handoff prompt. Never leaks raw SQLite database paths or unrelated session content.
 */
export function buildSessionHandoffSnapshot(input: SessionHandoffInput): SessionHandoffSnapshot {
  const mode: HandoffMode = input.mode ?? 'focused';
  const totalTurns = input.turns.length;

  let selected: SessionHandoffTurn[];
  if (mode === 'full' || totalTurns <= 8) {
    selected = [...input.turns];
  } else {
    const keepIndices = new Set<number>();
    keepIndices.add(0); // preserve initial goal
    for (let i = Math.max(0, totalTurns - 6); i < totalTurns; i++) keepIndices.add(i);
    if (input.focusTopic?.trim()) {
      const needles = input.focusTopic.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
      input.turns.forEach((t, idx) => {
        const hay = `${t.text} ${t.toolSummary ?? ''}`.toLowerCase();
        if (needles.some((n) => hay.includes(n))) keepIndices.add(idx);
      });
    }
    selected = [...keepIndices].sort((a, b) => a - b).map((idx) => input.turns[idx]!);
  }

  const outDir = input.outDir ?? path.join(os.tmpdir(), 'ax-devstudio-handoffs');
  fsSync.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const safeId = input.sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'session';
  const snapshotPath = path.join(outDir, `handoff-${safeId}-${crypto.randomBytes(4).toString('hex')}.md`);

  const headerLines = [
    `# Session Handoff Snapshot`,
    `- Session: \`${input.sessionId}\``,
    ...(input.title ? [`- Title: ${maskSecrets(input.title)}`] : []),
    ...(input.project ? [`- Project: ${input.project}`] : []),
    ...(input.branch ? [`- Branch: \`${input.branch}\``] : []),
    `- Mode: \`${mode}\` (${selected.length}/${totalTurns} turns included)`,
    ...(input.focusTopic ? [`- Focus: ${maskSecrets(input.focusTopic)}`] : []),
    '',
    '## Transcript',
    '',
  ];

  const turnBlocks = selected.map((t, idx) => {
    const body = maskSecrets(mode === 'focused' && t.text.length > 1600 ? `${t.text.slice(0, 1600)}…` : t.text);
    const toolLine = t.toolSummary ? `\n\n_Tools:_ ${maskSecrets(t.toolSummary.slice(0, 400))}` : '';
    return `### ${idx + 1}. ${t.role}${t.at ? ` (${t.at})` : ''}\n\n${body}${toolLine}`;
  });

  fsSync.writeFileSync(snapshotPath, `${headerLines.join('\n')}${turnBlocks.join('\n\n')}\n`, { encoding: 'utf8', mode: 0o600 });

  const lastTurn = selected.at(-1);
  const lastPreview = lastTurn ? maskSecrets(lastTurn.text.replace(/\s+/g, ' ').trim().slice(0, 240)) : '(no prior output)';
  const promptLines = [
    `[Session Handoff · mode=${mode} · session=${input.sessionId}]`,
    ...(input.project || input.branch ? [`Context: project=${input.project ?? 'n/a'}, branch=${input.branch ?? 'n/a'}`] : []),
    ...(input.focusTopic ? [`Focus topic: ${maskSecrets(input.focusTopic)}`] : []),
    `Isolated transcript snapshot: ${snapshotPath}`,
    mode === 'focused'
      ? `Summary (${selected.length}/${totalTurns} key turns exported). Latest state: ${lastPreview}`
      : `Full transcript (${selected.length} turns) exported to the snapshot file above. Latest state: ${lastPreview}`,
    'Continue from this handoff without re-doing completed work; inspect the snapshot file if you need exact earlier details.',
  ];

  return {
    sessionId: input.sessionId,
    mode,
    snapshotPath,
    prompt: promptLines.join('\n'),
    includedTurns: selected.length,
    totalTurns,
  };
}
