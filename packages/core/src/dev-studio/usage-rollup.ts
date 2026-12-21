/** Incremental Dev Studio token/cost usage ledger and multi-source rollup (JSONL ledger + Studio sessions + external transcripts). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { estimateKrw, estimateUsd, usdToKrw } from '../llm/price.js';
import type { BotWork } from './external-hooks.js';
import { lruAdd, parseMs } from './internal/json-store.js';
import { listStudioSessions, repoIdentity, type ExternalScanner } from './scanner.js';
import { resolveDevModel, type DevRateLimitReading, type DevTurnUsage, type HostId, type StoredStudioSession, type Vendor } from './types.js';

export interface DevUsageEvent {
  id: string; at: string; host: HostId; sessionId: string; sessionTitle?: string;
  vendor: Vendor; model: string; account?: string; repoPath?: string; repoName?: string; worktree?: boolean;
  botId?: string; botName?: string; taskId?: string; taskTitle?: string; collabRole?: string;
  ok: boolean; errorKind?: string;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number;
  costUsd: number; estKrw: number; durationMs: number; turns?: number; bucketed?: boolean; source: 'studio' | 'external';
}

export interface DevUsageBatch { events: DevUsageEvent[]; rateLimits: DevRateLimitReading[] }

const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const cleanNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const hasActivity = (u: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number }): boolean =>
  (u.inputTokens ?? 0) > 0 || (u.outputTokens ?? 0) > 0 || (u.cacheReadTokens ?? 0) > 0 || (u.costUsd ?? 0) > 0;

/** Normalizes a DevTurnUsage into a full DevUsageEvent with API-equivalent KRW/USD estimates. */
export function buildDevUsageEvent(p: {
  id: string; at: string; host: HostId; sessionId: string; sessionTitle?: string;
  vendor: Vendor; model: string; account?: string; repoPath?: string; worktree?: boolean;
  collabRole?: string; ok: boolean; errorKind?: string; usage?: DevTurnUsage;
  turns?: number; bucketed?: boolean; source?: 'studio' | 'external';
}): DevUsageEvent {
  const u = p.usage ?? {};
  const inputTokens = cleanNum(u.inputTokens), outputTokens = cleanNum(u.outputTokens);
  const cacheReadTokens = cleanNum(u.cacheReadTokens), cacheWriteTokens = cleanNum(u.cacheWriteTokens);
  const resolved = resolveDevModel(p.model), cliModel = resolved.model || p.model;
  const rawCostUsd = cleanNum(u.costUsd);
  const costUsd = rawCostUsd || estimateUsd(p.vendor, cliModel, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);
  const estKrw = cleanNum(u.estKrw) || (rawCostUsd > 0 ? usdToKrw(rawCostUsd) : estimateKrw(p.vendor, cliModel, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens));
  const repoInfo = p.repoPath ? repoIdentity(p.repoPath) : undefined;
  return {
    id: p.id, at: p.at, host: p.host, sessionId: p.sessionId, vendor: p.vendor, model: p.model || resolved.id, ok: p.ok,
    ...(p.sessionTitle ? { sessionTitle: p.sessionTitle } : {}),
    ...(p.account || u.account ? { account: p.account || u.account } : {}),
    ...(p.repoPath ? { repoPath: p.repoPath } : {}), ...(repoInfo?.repoName ? { repoName: repoInfo.repoName } : {}),
    ...(p.worktree !== undefined ? { worktree: p.worktree } : repoInfo?.worktree ? { worktree: true } : {}),
    ...(p.collabRole ? { collabRole: p.collabRole } : {}), ...(p.errorKind ? { errorKind: p.errorKind } : {}),
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: cleanNum(u.reasoningTokens),
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000, estKrw: Math.round(estKrw * 100) / 100, durationMs: cleanNum(u.durationMs),
    ...(typeof p.turns === 'number' && Number.isFinite(p.turns) && p.turns > 1 ? { turns: Math.round(p.turns) } : {}),
    ...(p.bucketed !== undefined ? { bucketed: p.bucketed } : {}),
    source: p.source ?? 'studio',
  };
}

export function defaultDevAccount(vendor: Vendor, model?: string): string {
  if (vendor === 'claude') return 'claude-default';
  if (vendor === 'deepseek') return 'deepseek-api';
  if (vendor === 'kimi') return model?.trim() ? 'kimi-api' : 'kimi-cli';
  return `${vendor}-cli`;
}

/** Append-only local NDJSON usage ledger (`<axHome>/dev-studio/usage-events.jsonl`). */
export class DevUsageLedger {
  readonly file: string;
  private readonly seen = new Set<string>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(axHome: string) { this.file = path.join(axHome, 'dev-studio', 'usage-events.jsonl'); }

  record(ev: DevUsageEvent): Promise<void> {
    if (this.seen.has(ev.id)) return Promise.resolve();
    lruAdd(this.seen, ev.id, 10_000);
    const op = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try { if ((await fs.stat(this.file)).size > MAX_LEDGER_BYTES) await fs.rename(this.file, `${this.file}.1`).catch(() => undefined); }
      catch { /* file does not exist yet */ }
      await fs.appendFile(this.file, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
    });
    this.writeChain = op.catch(() => undefined);
    return op;
  }

  async flush(): Promise<void> { await this.writeChain; }

  async readRange(since: Date, until: Date): Promise<DevUsageEvent[]> {
    await this.writeChain;
    const sinceMs = since.getTime(), untilMs = until.getTime(), byId = new Map<string, DevUsageEvent>();
    for (const candidate of [`${this.file}.1`, this.file]) {
      let raw: string;
      try { raw = await fs.readFile(candidate, 'utf8'); } catch { continue; }
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t || t[0] !== '{') continue;
        try {
          const ev = JSON.parse(t) as DevUsageEvent;
          const ms = ev && typeof ev.id === 'string' ? parseMs(ev.at) : undefined;
          if (ms !== undefined && ms >= sinceMs && ms <= untilMs) byId.set(ev.id, ev);
        } catch { /* ignore corrupted line */ }
      }
    }
    return [...byId.values()];
  }
}

/** Collects deduplicated Dev Studio usage events across ledger + stored sessions + external transcripts. */
export async function collectLocalDevUsage(opts: {
  axHome: string; hostId: HostId; ledger: DevUsageLedger; scanner?: ExternalScanner;
  since: Date; until: Date; rateLimits?: DevRateLimitReading[];
}): Promise<DevUsageBatch> {
  const sinceMs = opts.since.getTime(), untilMs = opts.until.getTime(), byId = new Map<string, DevUsageEvent>();
  for (const ev of await opts.ledger.readRange(opts.since, opts.until)) byId.set(ev.id, ev);

  const studio = await listStudioSessions(opts.axHome).catch((): StoredStudioSession[] => []);
  const claimed = new Map<string, StoredStudioSession>();
  const claim = (extId: string, s: StoredStudioSession) => { if (extId && !claimed.has(extId)) claimed.set(extId, s); };

  for (const s of studio) {
    if (s.externalId) claim(s.id, s);
    for (const [vendor, rid] of Object.entries(s.resume ?? {})) if (rid) claim(`${vendor}:${rid}`, s);
    for (const prev of s.pastResume ?? []) claim(prev, s);
    const updatedMs = parseMs(s.updatedAt);
    if (updatedMs !== undefined && updatedMs < sinceMs) continue;
    for (const turn of s.turns) {
      if ((turn.role !== 'assistant' && turn.role !== 'review') || !turn.usage || !hasActivity(turn.usage)) continue;
      const ms = parseMs(turn.at);
      const id = `${opts.hostId}:${turn.id}`;
      if (ms === undefined || ms < sinceMs || ms > untilMs || byId.has(id)) continue;
      const model = resolveDevModel(turn.model || s.model);
      byId.set(id, buildDevUsageEvent({
        id, at: turn.at, host: opts.hostId, sessionId: s.id, sessionTitle: s.title, vendor: model.vendor, model: model.id,
        account: turn.usage.account ?? defaultDevAccount(model.vendor, model.model), repoPath: s.repoPath, worktree: s.worktree,
        ...(turn.collabRole ? { collabRole: turn.collabRole } : {}), ok: turn.status !== 'error', usage: turn.usage, source: 'studio',
      }));
    }
  }

  const studioActive = new Set([...byId.values()].filter((ev) => ev.source === 'studio' && hasActivity(ev)).map((ev) => `${ev.sessionId}|${ev.vendor}`));
  if (opts.scanner && typeof opts.scanner.usageSummaries === 'function') {
    for (const item of await opts.scanner.usageSummaries(opts.since, opts.until).catch(() => [])) {
      const owner = claimed.get(item.sessionId);
      const isSubagent = Boolean(item.sourceSessionId && item.sourceSessionId !== item.sessionId);
      if (owner && (item.vendor !== 'agy' || (!isSubagent && studioActive.has(`${owner.id}|${item.vendor}`)))) continue;
      const id = `ext:${opts.hostId}:${item.usageId ?? item.sessionId}`;
      if (byId.has(id)) continue;
      const model = resolveDevModel(item.model || item.vendor), targetRepo = owner?.repoPath || item.cwd;
      byId.set(id, buildDevUsageEvent({
        id, at: item.updatedAt, host: opts.hostId, sessionId: owner ? owner.id : item.sessionId,
        sessionTitle: owner?.title || item.title, vendor: item.vendor, model: model.id, account: defaultDevAccount(item.vendor, model.model),
        ...(targetRepo ? { repoPath: targetRepo } : {}), ...(owner?.worktree !== undefined ? { worktree: owner.worktree } : {}),
        ok: true, usage: item.usage, ...(item.turns && item.turns > 1 ? { turns: item.turns } : {}),
        ...(item.bucketed !== undefined ? { bucketed: item.bucketed } : {}), source: 'external',
      }));
    }
  }
  return { events: [...byId.values()].sort((a, b) => a.at.localeCompare(b.at)), rateLimits: opts.rateLimits ? [...opts.rateLimits] : [] };
}

export function attributeDevUsageEvents(events: DevUsageEvent[], botWorks: readonly BotWork[]): DevUsageEvent[] {
  if (!botWorks.length) return events;
  const bySession = new Map(botWorks.map((w) => [w.sessionId, w]));
  return events.map((ev) => {
    const w = bySession.get(ev.sessionId);
    return w ? { ...ev, botId: w.by, botName: w.by === 'latte' ? '라떼' : (w.byName ?? w.by.replace(/^team:/, '')), taskId: w.id, taskTitle: w.title } : ev;
  });
}
