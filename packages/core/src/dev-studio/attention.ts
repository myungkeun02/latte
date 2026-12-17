/**
 * Unified "Needs You" attention queue for Dev Studio across all hosts and bot-work.
 * Inspired by Orca's Needs You count and snooze visibility model
 * (stablyai/orca, MIT: src/main/bots/bot-item-needs-you-counts.ts).
 *
 * Aggregates: permission cards, subsession proposals, collab PR merge approvals, collab blockers,
 * bot-work items needing the owner, restart-interrupted resumable sessions, recent errors, and
 * provider usage-limit holds — with persistent snooze & dismiss that automatically re-surface
 * when new activity arrives on the same session.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BotTriggerProposal, BotWork } from './external-hooks.js';
import { isHeadlessSummary } from './headless.js';
import { isPrClosedFor } from './prs.js';
import { isNewerIso, type DevSessionSummary, type HostId } from './types.js';
import { formatUsageLimitNotice } from './usage-limit.js';

export type AttentionKind =
  | 'permission'
  | 'owner_ask'
  | 'bot_trigger'
  | 'merge_approval'
  | 'proposal'
  | 'collab_blocked'
  | 'bot_work'
  | 'interrupted'
  | 'error'
  | 'usage_limit';

export const ATTENTION_KINDS: readonly AttentionKind[] = [
  'permission',
  'owner_ask',
  'bot_trigger',
  'merge_approval',
  'proposal',
  'collab_blocked',
  'bot_work',
  'interrupted',
  'error',
  'usage_limit',
];

const PRIORITY: Record<AttentionKind, number> = {
  permission: 1,
  owner_ask: 1,
  bot_trigger: 2,
  merge_approval: 2,
  proposal: 3,
  collab_blocked: 4,
  bot_work: 5,
  interrupted: 6,
  error: 7,
  usage_limit: 8,
};

/** Only surface plain failed turns from the last 24h so old errors do not pollute the queue. */
const RECENT_ERROR_WINDOW_MS = 24 * 3600_000;
/**
 * TTL for `collab_blocked` and `bot_work(needs_owner)` attention items (48h, matching `APPROVAL_TTL_MS`):
 * stale blocked items expire automatically instead of sticking permanently in the Needs-You queue.
 */
export const COLLAB_BLOCKED_TTL_MS = 48 * 3600_000;
const MIN_SNOOZE_MIN = 5;
const MAX_SNOOZE_MIN = 7 * 24 * 60;
const MAX_STORED_ENTRIES = 500;

export interface AttentionItem {
  /** Stable id for snooze/dismiss (`<kind>:<sessionId>[:<refId>]`). */
  id: string;
  kind: AttentionKind;
  urgent: boolean;
  sessionId: string;
  host?: HostId;
  title: string;
  repoName?: string;
  detail: string;
  at: string;
  refId?: string;
  prUrl?: string;
  resetsAt?: string;
  snoozedUntil?: string;
}

export interface AttentionCounts {
  total: number;
  urgent: number;
  snoozed: number;
  byKind: Record<AttentionKind, number>;
}

export interface AttentionSnapshot {
  items: AttentionItem[];
  snoozed: AttentionItem[];
  counts: AttentionCounts;
  generatedAt: string;
}

interface SnoozeEntry { until: string; at: string; itemAt: string }
interface DismissEntry { at: string; itemAt: string }
interface PersistedState {
  snoozed: Record<string, SnoozeEntry>;
  dismissed: Record<string, DismissEntry>;
}

function isExpiredAt(at: string, now: Date, ttlMs: number): boolean {
  const ms = Date.parse(at);
  return Number.isFinite(ms) && now.getTime() - ms > ttlMs;
}

/**
 * Anchors `collab_blocked` TTL and item timestamp to the collab pipeline's own last update
 * (`collab.updatedAt`, else latest `steps[].at`, falling back to `session.updatedAt` for older nodes/fixtures)
 * so unrelated session changes (renames, unread messages) do not extend the 48h TTL indefinitely.
 */
function collabBlockedAt(s: DevSessionSummary): string {
  if (s.collab?.updatedAt) return s.collab.updatedAt;
  let latest: string | undefined;
  for (const st of s.collab?.steps ?? []) {
    if (st.at && (!latest || isNewerIso(st.at, latest))) latest = st.at;
  }
  return latest ?? s.updatedAt;
}

export type ParsedAttentionTarget =
  | { kind: 'collab_blocked'; sessionId: string }
  | { kind: 'bot_work'; workId: string; phase: string }
  | { kind: 'other' };

/** Parses actionable attention item ids (`collab_blocked:<sessionId>`, `bot_work:<workId>:<phase>`). */
export function parseAttentionTarget(id: string): ParsedAttentionTarget {
  if (id.startsWith('collab_blocked:')) {
    const sessionId = id.slice('collab_blocked:'.length);
    if (sessionId) return { kind: 'collab_blocked', sessionId };
  }
  if (id.startsWith('bot_work:')) {
    const rest = id.slice('bot_work:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep > 0 && sep < rest.length - 1) {
      return { kind: 'bot_work', workId: rest.slice(0, sep), phase: rest.slice(sep + 1) };
    }
  }
  return { kind: 'other' };
}

/** Persistent snooze/dismiss state for attention items (file-backed when `file` is given, else in-memory). */
export class AttentionStore {
  private state: PersistedState = { snoozed: {}, dismissed: {} };
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.file, 'utf8')) as Partial<PersistedState>;
      if (raw && typeof raw === 'object') {
        this.state = {
          snoozed: raw.snoozed && typeof raw.snoozed === 'object' ? raw.snoozed : {},
          dismissed: raw.dismissed && typeof raw.dismissed === 'object' ? raw.dismissed : {},
        };
      }
    } catch { /* first run */ }
  }

  private save(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const run = this.saving.catch(() => undefined).then(async () => {
      this.trim();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.state, null, 1), { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    this.saving = run;
    return run;
  }

  private trim(): void {
    const cap = <T extends { at: string }>(rec: Record<string, T>) => {
      const keys = Object.keys(rec);
      if (keys.length <= MAX_STORED_ENTRIES) return;
      keys.sort((a, b) => (rec[a]!.at < rec[b]!.at ? -1 : 1));
      for (const k of keys.slice(0, keys.length - MAX_STORED_ENTRIES)) delete rec[k];
    };
    cap(this.state.snoozed);
    cap(this.state.dismissed);
  }

  async snooze(id: string, minutes: number, itemAt: string, now: Date = new Date()): Promise<string> {
    this.load();
    const clamped = Math.min(MAX_SNOOZE_MIN, Math.max(MIN_SNOOZE_MIN, Math.round(minutes || 60)));
    const until = new Date(now.getTime() + clamped * 60_000).toISOString();
    delete this.state.dismissed[id];
    this.state.snoozed[id] = { until, at: now.toISOString(), itemAt };
    await this.save();
    return until;
  }

  async unsnooze(id: string): Promise<boolean> {
    this.load();
    const existed = id in this.state.snoozed || id in this.state.dismissed;
    delete this.state.snoozed[id];
    delete this.state.dismissed[id];
    if (existed) await this.save();
    return existed;
  }

  async dismiss(id: string, itemAt: string, now: Date = new Date()): Promise<void> {
    this.load();
    delete this.state.snoozed[id];
    this.state.dismissed[id] = { at: now.toISOString(), itemAt };
    await this.save();
  }

  /** Returns active snooze expiry if still valid and not superseded by newer item activity. */
  activeSnooze(id: string, itemAt: string, now: Date): string | null {
    this.load();
    const e = this.state.snoozed[id];
    if (!e) return null;
    if (Date.parse(e.until) <= now.getTime()) return null;
    if (e.itemAt && isNewerIso(itemAt, e.itemAt)) return null;
    return e.until;
  }

  /** True if dismissed and no newer activity has occurred on the item since dismissal. */
  isDismissed(id: string, itemAt: string): boolean {
    this.load();
    const e = this.state.dismissed[id];
    if (!e) return false;
    if (e.itemAt && isNewerIso(itemAt, e.itemAt)) return false;
    return true;
  }
}

/**
 * Resolves a session's host from session metadata, known global-id prefix (`<host>/<local>`), or optional fallback.
 * A slash prefix is only treated as a host when `knownHosts` is provided and contains it (avoids misclassifying
 * local IDs containing `/` such as `org/repo:...`).
 */
export function resolveAttentionHost(
  sessionId: string,
  hostBySession: ReadonlyMap<string, HostId>,
  defaultHost?: HostId,
  knownHosts?: ReadonlySet<string>,
): HostId | undefined {
  const known = hostBySession.get(sessionId);
  if (known) return known;
  if (knownHosts) {
    const slash = sessionId.indexOf('/');
    if (slash > 0) {
      const prefix = sessionId.slice(0, slash);
      if (knownHosts.has(prefix)) return prefix;
    }
  }
  return defaultHost;
}

/** Collects raw attention items from Dev Studio sessions and optional BotWork/BotTrigger records. */
export function collectAttentionItems(
  sessions: readonly DevSessionSummary[],
  opts: {
    botWorks?: readonly BotWork[];
    botTriggers?: readonly BotTriggerProposal[];
    /** Global session IDs archived by the owner (`views/devorg`), excluded from `collab_blocked` / `needs_owner`. */
    archivedSessionIds?: ReadonlySet<string>;
    defaultHost?: HostId;
    knownHosts?: ReadonlySet<string>;
    hosts?: ReadonlySet<string>;
    now?: Date;
  } = {},
): AttentionItem[] {
  const now = opts.now ?? new Date();
  const out: AttentionItem[] = [];
  const hasMergeCard = new Set<string>();
  const seenOwnerAsks = new Set<string>();
  const collabBlockedBySession = new Map<string, AttentionItem>();
  const hostBySession = new Map<string, HostId>();
  const sessionById = new Map<string, DevSessionSummary>();
  const archived = opts.archivedSessionIds;

  for (const s of sessions) {
    if (isHeadlessSummary(s)) continue;
    sessionById.set(s.id, s);
    if (s.host) hostBySession.set(s.id, s.host);
    const title = s.title || s.repoName || s.id;
    const base = { sessionId: s.id, ...(s.host ? { host: s.host } : {}), title, ...(s.repoName ? { repoName: s.repoName } : {}) };

    const wait = s.waiting ?? (s.latestAsk && s.latestAsk.state === 'pending'
      ? { kind: 'owner_ask' as const, id: s.latestAsk.id, title: s.latestAsk.question, count: s.openAsks ?? 1, since: s.latestAsk.at }
      : undefined);
    if (wait) {
      const kind: AttentionKind = wait.kind === 'permission'
        ? 'permission'
        : wait.kind === 'owner_ask'
          ? 'owner_ask'
          : 'proposal';
      const at = wait.since || s.updatedAt;
      const prefix = kind === 'permission' ? '권한 승인 대기' : kind === 'owner_ask' ? '에이전트 질문' : '하위 세션 제안';
      // A child ask is also shown under its coordinator summary, but Needs You lists it once (attributed to the asker).
      const forwarded = kind === 'owner_ask' && Boolean(s.latestAsk?.sessionId && s.latestAsk.sessionId !== s.id);
      const duplicateAsk = kind === 'owner_ask' && seenOwnerAsks.has(wait.id);
      if (kind === 'owner_ask' && !forwarded) seenOwnerAsks.add(wait.id);
      if (!forwarded && !duplicateAsk) {
        out.push({
          ...base,
          id: `${kind}:${s.id}:${wait.id}`,
          kind,
          urgent: true,
          detail: `${prefix}${wait.count > 1 ? ` (${wait.count}건)` : ''}: ${wait.title}`,
          at,
          refId: wait.id,
        });
      }
    }

    if (
      s.collab?.status === 'needs_owner'
      && !archived?.has(s.id)
      && !isPrClosedFor(s.pr, { ...(s.collab.prNumber ? { prNumber: s.collab.prNumber } : {}), ...(s.collab.prUrl ? { prUrl: s.collab.prUrl } : {}) })
    ) {
      if (s.collab.stage === 'approval') {
        hasMergeCard.add(s.id);
        out.push({
          ...base,
          id: `merge_approval:${s.id}:${s.collab.cardId ?? s.collab.prNumber ?? 'pr'}`,
          kind: 'merge_approval',
          urgent: true,
          detail: s.collab.detail || `PR${s.collab.prNumber ? ` #${s.collab.prNumber}` : ''} 머지 승인을 기다려요.`,
          at: s.updatedAt,
          ...(s.collab.cardId ? { refId: s.collab.cardId } : {}),
          ...(s.collab.prUrl ? { prUrl: s.collab.prUrl } : {}),
        });
      } else if (s.status !== 'running' && s.status !== 'reviewing') {
        const blockedAt = collabBlockedAt(s);
        if (!isExpiredAt(blockedAt, now, COLLAB_BLOCKED_TTL_MS)) {
          const item: AttentionItem = {
            ...base,
            id: `collab_blocked:${s.id}`,
            kind: 'collab_blocked',
            urgent: true,
            detail: s.collab.detail || '협업 파이프라인에 확인이 필요해요.',
            at: blockedAt,
            ...(s.collab.prUrl ? { prUrl: s.collab.prUrl } : {}),
          };
          collabBlockedBySession.set(s.id, item);
          out.push(item);
        }
      }
    }

    if (s.usageLimit) {
      out.push({
        ...base,
        id: `usage_limit:${s.id}`,
        kind: 'usage_limit',
        urgent: !s.usageLimit.autoContinue,
        detail: formatUsageLimitNotice(s.usageLimit, now),
        at: s.usageLimit.hitAt || s.updatedAt,
        resetsAt: s.usageLimit.resetsAt,
      });
    }

    if (s.resumable && s.status === 'idle') {
      out.push({
        ...base,
        id: `interrupted:${s.id}`,
        kind: 'interrupted',
        urgent: false,
        detail: '서버 재시작으로 중단됐어요. 이어서 재개할 수 있어요.',
        at: s.updatedAt,
      });
    } else if (
      s.status !== 'running' && s.status !== 'reviewing'
      && (s.lastTurnStatus === 'error' || s.status === 'error')
      && !s.usageLimit
      && now.getTime() - Date.parse(s.updatedAt) <= RECENT_ERROR_WINDOW_MS
    ) {
      out.push({
        ...base,
        id: `error:${s.id}`,
        kind: 'error',
        urgent: false,
        detail: s.lastLine || '마지막 턴이 오류로 끝났어요.',
        at: s.updatedAt,
      });
    }
  }

  for (const w of opts.botWorks ?? []) {
    if (w.phase !== 'needs_owner' && w.phase !== 'waiting_owner') continue;
    if (archived?.has(w.sessionId)) continue;
    const sess = sessionById.get(w.sessionId);
    if (sess) {
      const prTarget = w.prUrl
        ? { prUrl: w.prUrl }
        : {
          ...(sess.collab?.prNumber ? { prNumber: sess.collab.prNumber } : {}),
          ...(sess.collab?.prUrl ? { prUrl: sess.collab.prUrl } : {}),
        };
      if (isPrClosedFor(sess.pr, prTarget)) continue;
      if (w.phase === 'needs_owner') {
        if (sess.status === 'running' || sess.status === 'reviewing') continue;
        // Match bot-work.ts: ignore display-only `derived: true` projections here (closed PRs are already filtered above).
        if (sess.collab && sess.collab.status !== 'needs_owner' && !sess.collab.derived) continue;
      } else if (w.phase === 'waiting_owner') {
        if (sess.collab?.kind === 'ship' && sess.collab.status !== 'needs_owner' && !sess.collab.derived) continue;
      }
    }
    if (w.phase === 'needs_owner' && isExpiredAt(w.updatedAt, now, COLLAB_BLOCKED_TTL_MS)) continue;
    if (w.phase === 'waiting_owner' && hasMergeCard.has(w.sessionId)) continue;
    // A collab_blocked item already covers the same session's needs_owner halt (avoids duplicate attention rows).
    // Preserve prUrl if collab lacked it and advance `existing.at` to `max(session.updatedAt, botWork.updatedAt)`
    // intentionally so snooze/dismiss suppression re-surfaces whenever new bot_work activity arrives; never overwrite refId.
    if (w.phase === 'needs_owner') {
      const existing = collabBlockedBySession.get(w.sessionId);
      if (existing) {
        if (!existing.prUrl && w.prUrl) existing.prUrl = w.prUrl;
        if (w.updatedAt && isNewerIso(w.updatedAt, existing.at)) existing.at = w.updatedAt;
        continue;
      }
    }
    const host = resolveAttentionHost(w.sessionId, hostBySession, opts.defaultHost, opts.knownHosts);
    out.push({
      id: `bot_work:${w.id}:${w.phase}`,
      kind: 'bot_work',
      urgent: true,
      sessionId: w.sessionId,
      ...(host ? { host } : {}),
      title: w.title,
      repoName: w.project,
      detail: w.detail || (w.phase === 'waiting_owner' ? 'PR 머지 승인을 기다려요.' : '봇 개발 확인이 필요해요.'),
      at: w.updatedAt,
      refId: w.id,
      ...(w.prUrl ? { prUrl: w.prUrl } : {}),
    });
  }

  for (const p of opts.botTriggers ?? []) {
    if (p.status !== 'pending') continue;
    const srcKo = p.source === 'github' ? 'GitHub' : p.source === 'slack' ? 'Slack' : '예약';
    out.push({
      id: `bot_trigger:${p.id}`,
      kind: 'bot_trigger',
      urgent: true,
      sessionId: `trigger:${p.id}`,
      ...(opts.defaultHost ? { host: opts.defaultHost } : {}),
      title: `[${srcKo}] ${p.title}`,
      repoName: p.project,
      detail: `${p.botName} · ${p.summary}`,
      at: p.createdAt,
      refId: p.id,
    });
  }

  return opts.hosts
    ? out.filter((item) => {
        const h = item.host ?? opts.defaultHost;
        return h !== undefined && opts.hosts!.has(h);
      })
    : out;
}

/** Builds the sorted, filtered AttentionSnapshot applying snooze/dismiss state. */
export function buildAttentionQueue(
  sessions: readonly DevSessionSummary[],
  opts: {
    store?: AttentionStore;
    botWorks?: readonly BotWork[];
    botTriggers?: readonly BotTriggerProposal[];
    archivedSessionIds?: ReadonlySet<string>;
    defaultHost?: HostId;
    knownHosts?: ReadonlySet<string>;
    hosts?: ReadonlySet<string>;
    now?: Date;
  } = {},
): AttentionSnapshot {
  const now = opts.now ?? new Date();
  const raw = collectAttentionItems(sessions, {
    ...(opts.botWorks ? { botWorks: opts.botWorks } : {}),
    ...(opts.botTriggers ? { botTriggers: opts.botTriggers } : {}),
    ...(opts.archivedSessionIds ? { archivedSessionIds: opts.archivedSessionIds } : {}),
    ...(opts.defaultHost ? { defaultHost: opts.defaultHost } : {}),
    ...(opts.knownHosts ? { knownHosts: opts.knownHosts } : {}),
    ...(opts.hosts ? { hosts: opts.hosts } : {}),
    now,
  });
  const items: AttentionItem[] = [];
  const snoozed: AttentionItem[] = [];
  const byKind = Object.fromEntries(ATTENTION_KINDS.map((k) => [k, 0])) as Record<AttentionKind, number>;

  for (const item of raw) {
    if (opts.store?.isDismissed(item.id, item.at)) continue;
    const until = opts.store?.activeSnooze(item.id, item.at, now);
    if (until) {
      snoozed.push({ ...item, snoozedUntil: until });
    } else {
      items.push(item);
      byKind[item.kind] += 1;
    }
  }

  const cmp = (a: AttentionItem, b: AttentionItem) =>
    PRIORITY[a.kind] - PRIORITY[b.kind] || (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id));
  items.sort(cmp);
  snoozed.sort(cmp);

  return {
    items,
    snoozed,
    counts: {
      total: items.length,
      urgent: items.filter((i) => i.urgent).length,
      snoozed: snoozed.length,
      byKind,
    },
    generatedAt: now.toISOString(),
  };
}
