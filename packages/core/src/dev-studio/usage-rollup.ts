/**
 * Incremental Dev Studio token/cost usage ledger and multi-source rollup
 * (local JSONL ledger + stored Studio sessions + external CLI transcripts).
 *
 * Inspired by Orca's event rollup and worktree/session attribution
 * (stablyai/orca, MIT: src/main/usage/rollups/usage-event-aggregation.ts,
 *  src/main/usage/reporting/token-usage/agent-token-usage-reporter.ts).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { estimateKrw, estimateUsd, KRW_PER_USD } from '../llm/price.js';
import type { BotWork } from './external-hooks.js';
import { listStudioSessions, repoIdentity, type ExternalScanner } from './scanner.js';
import type { DevRateLimitReading, DevTurnUsage, HostId, StoredStudioSession, Vendor } from './types.js';
import { resolveDevModel } from './types.js';

export interface DevUsageEvent {
  /** Deduplication key (`<host>:<turnId>` or `ext:<host>:<sessionId>`). */
  id: string;
  at: string;
  host: HostId;
  sessionId: string;
  sessionTitle?: string;
  vendor: Vendor;
  model: string;
  account?: string;
  repoPath?: string;
  repoName?: string;
  worktree?: boolean;
  /** Attribution: 'owner' | 'latte' | 'team:<id>' */
  botId?: string;
  botName?: string;
  /** Attribution: BotWork id or Orchestration run id. */
  taskId?: string;
  taskTitle?: string;
  collabRole?: string;
  ok: boolean;
  errorKind?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
  estKrw: number;
  durationMs: number;
  /** Number of model turns/steps represented by this event (defaults to 1 when omitted). */
  turns?: number;
  /** External transcripts: true for hourly+model buckets, false for unbucketed lifetime/remainder fallbacks. */
  bucketed?: boolean;
  source: 'studio' | 'external';
}

export interface DevUsageBatch {
  events: DevUsageEvent[];
  rateLimits: DevRateLimitReading[];
}

const MAX_LEDGER_BYTES = 16 * 1024 * 1024;

function cleanNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Normalizes a DevTurnUsage into a full DevUsageEvent with API-equivalent KRW/USD estimates. */
export function buildDevUsageEvent(p: {
  id: string;
  at: string;
  host: HostId;
  sessionId: string;
  sessionTitle?: string;
  vendor: Vendor;
  model: string;
  account?: string;
  repoPath?: string;
  worktree?: boolean;
  collabRole?: string;
  ok: boolean;
  errorKind?: string;
  usage?: DevTurnUsage;
  turns?: number;
  bucketed?: boolean;
  source?: 'studio' | 'external';
}): DevUsageEvent {
  const u = p.usage ?? {};
  const inputTokens = cleanNum(u.inputTokens);
  const outputTokens = cleanNum(u.outputTokens);
  const cacheReadTokens = cleanNum(u.cacheReadTokens);
  const cacheWriteTokens = cleanNum(u.cacheWriteTokens);
  const reasoningTokens = cleanNum(u.reasoningTokens);
  const durationMs = cleanNum(u.durationMs);
  const resolved = resolveDevModel(p.model);
  const cliModel = resolved.model || p.model;
  // estimateUsd/estimateKrw default to uncachedInput for agy/antigravity via isUncachedInputVendor(vendor).
  const rawCostUsd = cleanNum(u.costUsd);
  const costUsd = rawCostUsd || estimateUsd(p.vendor, cliModel, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);
  const estKrw = cleanNum(u.estKrw)
    || (rawCostUsd > 0
      ? Math.round(rawCostUsd * KRW_PER_USD * 100) / 100
      : estimateKrw(p.vendor, cliModel, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens));
  const repoInfo = p.repoPath ? repoIdentity(p.repoPath) : undefined;
  return {
    id: p.id,
    at: p.at,
    host: p.host,
    sessionId: p.sessionId,
    ...(p.sessionTitle ? { sessionTitle: p.sessionTitle } : {}),
    vendor: p.vendor,
    model: p.model || resolved.id,
    ...(p.account || u.account ? { account: p.account || u.account } : {}),
    ...(p.repoPath ? { repoPath: p.repoPath } : {}),
    ...(repoInfo?.repoName ? { repoName: repoInfo.repoName } : {}),
    ...(p.worktree !== undefined ? { worktree: p.worktree } : repoInfo?.worktree ? { worktree: true } : {}),
    ...(p.collabRole ? { collabRole: p.collabRole } : {}),
    ok: p.ok,
    ...(p.errorKind ? { errorKind: p.errorKind } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    estKrw: Math.round(estKrw * 100) / 100,
    durationMs,
    ...(typeof p.turns === 'number' && Number.isFinite(p.turns) && p.turns > 1 ? { turns: Math.round(p.turns) } : {}),
    ...(p.bucketed !== undefined ? { bucketed: p.bucketed } : {}),
    source: p.source ?? 'studio',
  };
}

/** Default account attribution for a Dev Studio vendor when no explicit multi-account id was injected. */
export function defaultDevAccount(vendor: Vendor, model?: string): string {
  if (vendor === 'claude') return 'claude-default';
  if (vendor === 'deepseek') return 'deepseek-api';
  if (vendor === 'kimi') return model?.trim() ? 'kimi-api' : 'kimi-cli';
  return `${vendor}-cli`;
}

/**
 * Append-only local NDJSON usage ledger (`<axHome>/dev-studio/usage-events.jsonl`).
 * Works identically on Postgres-less dev nodes and on the hub.
 */
export class DevUsageLedger {
  readonly file: string;
  private readonly seen = new Set<string>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(axHome: string) {
    this.file = path.join(axHome, 'dev-studio', 'usage-events.jsonl');
  }

  /** Appends one DevUsageEvent durably (deduped in-process by `event.id`). */
  record(ev: DevUsageEvent): Promise<void> {
    if (this.seen.has(ev.id)) return Promise.resolve();
    this.seen.add(ev.id);
    // Bound in-memory dedupe set so long-lived daemons never leak memory.
    if (this.seen.size > 10_000) {
      const first = this.seen.values().next().value;
      if (first) this.seen.delete(first);
    }
    const op = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        const st = await fs.stat(this.file);
        if (st.size > MAX_LEDGER_BYTES) {
          // Rotate once when file exceeds 16 MB; keep one previous archive.
          await fs.rename(this.file, `${this.file}.1`).catch(() => undefined);
        }
      } catch { /* file does not exist yet */ }
      await fs.appendFile(this.file, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
    });
    this.writeChain = op.catch(() => undefined);
    return op;
  }

  /** Waits for any queued appends to flush to disk. */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  /** Reads events within `[since, until]` (inclusive), deduplicated by id. */
  async readRange(since: Date, until: Date): Promise<DevUsageEvent[]> {
    await this.writeChain;
    const sinceMs = since.getTime();
    const untilMs = until.getTime();
    const byId = new Map<string, DevUsageEvent>();
    for (const candidate of [`${this.file}.1`, this.file]) {
      let raw: string;
      try { raw = await fs.readFile(candidate, 'utf8'); } catch { continue; }
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t || t[0] !== '{') continue;
        try {
          const ev = JSON.parse(t) as DevUsageEvent;
          if (!ev || typeof ev.id !== 'string' || typeof ev.at !== 'string') continue;
          const ms = Date.parse(ev.at);
          if (!Number.isFinite(ms) || ms < sinceMs || ms > untilMs) continue;
          byId.set(ev.id, ev);
        } catch { /* ignore corrupted line */ }
      }
    }
    return [...byId.values()];
  }
}

/** Collects deduplicated Dev Studio usage events across ledger + stored sessions + external transcripts. */
export async function collectLocalDevUsage(opts: {
  axHome: string;
  hostId: HostId;
  ledger: DevUsageLedger;
  scanner?: ExternalScanner;
  since: Date;
  until: Date;
  rateLimits?: DevRateLimitReading[];
}): Promise<DevUsageBatch> {
  const sinceMs = opts.since.getTime();
  const untilMs = opts.until.getTime();
  const byId = new Map<string, DevUsageEvent>();

  // 1) Primary source: durable usage-events.jsonl ledger
  for (const ev of await opts.ledger.readRange(opts.since, opts.until)) {
    byId.set(ev.id, ev);
  }

  // 2) Backfill from stored studio sessions (captures turns recorded before ledger or from tests)
  const studio = await listStudioSessions(opts.axHome).catch((): StoredStudioSession[] => []);
  const claimedToStudio = new Map<string, StoredStudioSession>();
  const registerClaim = (extId: string, s: StoredStudioSession) => {
    if (extId && !claimedToStudio.has(extId)) claimedToStudio.set(extId, s);
  };
  for (const s of studio) {
    if (s.externalId) registerClaim(s.id, s);
    for (const [vendor, rid] of Object.entries(s.resume ?? {})) {
      if (rid) registerClaim(`${vendor}:${rid}`, s);
    }
    for (const prev of s.pastResume ?? []) registerClaim(prev, s);
    const updatedMs = Date.parse(s.updatedAt);
    if (Number.isFinite(updatedMs) && updatedMs < sinceMs) continue;
    for (const turn of s.turns) {
      if (turn.role !== 'assistant' && turn.role !== 'review') continue;
      const ms = Date.parse(turn.at);
      if (!Number.isFinite(ms) || ms < sinceMs || ms > untilMs) continue;
      if (!turn.usage) continue;
      const hasTokens = (turn.usage.inputTokens ?? 0) > 0 || (turn.usage.outputTokens ?? 0) > 0
        || (turn.usage.cacheReadTokens ?? 0) > 0 || (turn.usage.costUsd ?? 0) > 0;
      if (!hasTokens) continue;
      const id = `${opts.hostId}:${turn.id}`;
      if (byId.has(id)) continue;
      const model = resolveDevModel(turn.model || s.model);
      byId.set(id, buildDevUsageEvent({
        id,
        at: turn.at,
        host: opts.hostId,
        sessionId: s.id,
        sessionTitle: s.title,
        vendor: model.vendor,
        model: model.id,
        account: turn.usage.account ?? defaultDevAccount(model.vendor, model.model),
        repoPath: s.repoPath,
        worktree: s.worktree,
        ...(turn.collabRole ? { collabRole: turn.collabRole } : {}),
        ok: turn.status !== 'error',
        usage: turn.usage,
        source: 'studio',
      }));
    }
  }

  // Only suppress an external parent transcript when its claiming Studio session already recorded tokens
  // for that vendor in this window (prevents both double-counting and zero-token drops if ACP omitted usage).
  const studioUsageSessions = new Set<string>();
  for (const ev of byId.values()) {
    if (ev.source === 'studio' && (ev.inputTokens > 0 || ev.outputTokens > 0 || ev.cacheReadTokens > 0 || ev.costUsd > 0)) {
      studioUsageSessions.add(`${ev.sessionId}|${ev.vendor}`);
    }
  }

  // 3) External CLI transcripts scanned on this machine (not already counted by a Studio session)
  if (opts.scanner && typeof opts.scanner.usageSummaries === 'function') {
    const extUsage = await opts.scanner.usageSummaries(opts.since, opts.until).catch(() => []);
    for (const item of extUsage) {
      const ownerStudio = claimedToStudio.get(item.sessionId);
      const isSubagent = Boolean(item.sourceSessionId && item.sourceSessionId !== item.sessionId);
      // Skip external transcripts for Studio-claimed sessions:
      // - Non-agy (Claude/Codex): always skip (Studio already captures per-turn usage for sessions it owns,
      //   so skipping external hourly buckets avoids double-counting Studio turns).
      // - agy: skip parent only once Studio recorded tokens for it; always keep agy sub-agent transcripts (separate ledgers).
      if (ownerStudio) {
        if (item.vendor !== 'agy') continue;
        if (!isSubagent && studioUsageSessions.has(`${ownerStudio.id}|${item.vendor}`)) continue;
      }
      const dedupeKey = item.usageId ?? item.sessionId;
      const id = `ext:${opts.hostId}:${dedupeKey}`;
      if (byId.has(id)) continue;
      const model = resolveDevModel(item.model || item.vendor);
      const targetSessionId = ownerStudio ? ownerStudio.id : item.sessionId;
      const targetTitle = ownerStudio?.title || item.title;
      const targetRepo = ownerStudio?.repoPath || item.cwd;
      byId.set(id, buildDevUsageEvent({
        id,
        at: item.updatedAt,
        host: opts.hostId,
        sessionId: targetSessionId,
        sessionTitle: targetTitle,
        vendor: item.vendor,
        model: model.id,
        account: defaultDevAccount(item.vendor, model.model),
        ...(targetRepo ? { repoPath: targetRepo } : {}),
        ...(ownerStudio?.worktree !== undefined ? { worktree: ownerStudio.worktree } : {}),
        ok: true,
        usage: item.usage,
        ...(item.turns && item.turns > 1 ? { turns: item.turns } : {}),
        ...(item.bucketed !== undefined ? { bucketed: item.bucketed } : {}),
        source: 'external',
      }));
    }
  }

  return {
    events: [...byId.values()].sort((a, b) => a.at.localeCompare(b.at)),
    rateLimits: opts.rateLimits ? [...opts.rateLimits] : [],
  };
}

/** Enriches Dev Studio usage events with BotWork attribution (botId, botName, taskId, taskTitle). */
export function attributeDevUsageEvents(events: DevUsageEvent[], botWorks: readonly BotWork[]): DevUsageEvent[] {
  if (!botWorks.length) return events;
  const bySession = new Map<string, BotWork>();
  for (const w of botWorks) bySession.set(w.sessionId, w);
  return events.map((ev) => {
    const w = bySession.get(ev.sessionId);
    if (!w) return ev;
    return {
      ...ev,
      botId: w.by,
      botName: w.by === 'latte' ? '라떼' : (w.byName ?? w.by.replace(/^team:/, '')),
      taskId: w.id,
      taskTitle: w.title,
    };
  });
}
