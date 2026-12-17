/**
 * Local OpenCode CLI usage probe (`opencode stats --json --days N --cost --models`).
 * Reads only the host's local OpenCode SQLite stats via CLI — never calls paid endpoints and never reads secrets.
 */
import type { Exec } from '../lib/exec.js';
import { estimateUsd, KRW_PER_USD } from '../llm/price.js';
import { resolveAcpBin } from './agents/acp-registry.js';
import type { DevRateLimitReading, HostId } from './types.js';

export interface OpenCodeWindowStats {
  calls: number;
  sessions: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  estKrw: number;
}

export interface OpenCodeHostStatsPayload {
  source: 'opencode-stats';
  host: string;
  plan?: string;
  windows: {
    today: OpenCodeWindowStats;
    last7d: OpenCodeWindowStats;
    last30d: OpenCodeWindowStats;
  };
}

export type OpenCodeProbeResult =
  | { ok: true; reading: DevRateLimitReading; stats: OpenCodeHostStatsPayload }
  | { ok: false; reason: string };

export const EMPTY_OPENCODE_WINDOW_STATS: OpenCodeWindowStats = {
  calls: 0,
  sessions: 0,
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  costUsd: 0,
  estKrw: 0,
};

const emptyWindowStats = (): OpenCodeWindowStats => ({ ...EMPTY_OPENCODE_WINDOW_STATS });

/** True when a `DevRateLimitReading` carries a periodic `opencode-stats` host snapshot. */
export function isOpenCodeStatsReading(r: Pick<DevRateLimitReading, 'vendor' | 'raw'>): boolean {
  return r.vendor === 'opencode'
    && Boolean(r.raw && typeof r.raw === 'object' && !Array.isArray(r.raw) && (r.raw as Record<string, unknown>).source === 'opencode-stats');
}

/**
 * Cache key separating periodic `opencode-stats` snapshots from live `opencode` rate-limit/block events.
 * Set `perHost: true` on multi-host aggregators (`DevHub`) so each devnode keeps its own stats snapshot.
 */
export function devRateLimitKey(
  r: Pick<DevRateLimitReading, 'vendor' | 'account' | 'raw'>,
  opts?: { perHost?: boolean },
): string {
  const base = `${r.vendor}:${r.account ?? ''}`;
  if (!isOpenCodeStatsReading(r)) return base;
  if (opts?.perHost) {
    const host = (r.raw as Record<string, unknown>).host;
    if (typeof host === 'string' && host) return `${base}:stats:${host}`;
  }
  return `${base}:stats`;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Parses one `opencode stats --json --cost --models` JSON payload into normalized token/cost metrics. */
export function parseOpenCodeStatsJson(stdout: string): { stats: OpenCodeWindowStats; plan?: string } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  const tok = (r.tokens && typeof r.tokens === 'object' ? r.tokens : {}) as Record<string, unknown>;
  const cache = (tok.cache && typeof tok.cache === 'object' ? tok.cache : {}) as Record<string, unknown>;

  const sessions = Math.round(num(r.sessions));
  const prompts = Math.round(num(r.prompts));
  const steps = Math.round(num(r.steps));
  const inputTokens = Math.round(num(tok.input));
  const outputTokens = Math.round(num(tok.output));
  const reasoningTokens = Math.round(num(tok.reasoning));
  const cacheReadTokens = Math.round(num(cache.read));
  const cacheWriteTokens = Math.round(num(cache.write));
  // Matches `monitor.ts` `totalTokens` convention (input + output excluding cache_read; cacheReadTokens is tracked separately for uncached-input cache hit rate & pricing).
  const totalTokens = inputTokens + outputTokens;

  let costUsd = 0;
  let plan: string | undefined;
  const models = Array.isArray(r.models) ? r.models : [];
  if (models.length > 0) {
    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      const mRec = m as Record<string, unknown>;
      const meta = (mRec.model && typeof mRec.model === 'object' ? mRec.model : {}) as Record<string, unknown>;
      const providerId = typeof meta.providerID === 'string' ? meta.providerID : '';
      const modelId = typeof meta.id === 'string' ? meta.id : '';
      if (providerId === 'opencode-go') plan = 'go';
      const mCost = num(mRec.cost);
      if (mCost > 0) {
        costUsd += mCost;
      } else {
        const mt = (mRec.tokens && typeof mRec.tokens === 'object' ? mRec.tokens : {}) as Record<string, unknown>;
        const mc = (mt.cache && typeof mt.cache === 'object' ? mt.cache : {}) as Record<string, unknown>;
        costUsd += estimateUsd(
          'opencode',
          modelId,
          num(mt.input),
          num(mt.output) + num(mt.reasoning),
          num(mc.read),
          num(mc.write),
        );
      }
    }
  } else {
    const topCost = num(r.cost);
    costUsd = topCost > 0
      ? topCost
      : estimateUsd('opencode', '', inputTokens, outputTokens + reasoningTokens, cacheReadTokens, cacheWriteTokens);
  }

  const roundedUsd = round4(costUsd);
  const estKrw = round2(roundedUsd * KRW_PER_USD);
  return {
    stats: {
      calls: prompts > 0 ? prompts : sessions,
      sessions,
      steps,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd: roundedUsd,
      estKrw,
    },
    ...(plan ? { plan } : {}),
  };
}

/** Extracts a validated `OpenCodeHostStatsPayload` from a `DevRateLimitReading.raw` object, if present. */
export function extractOpenCodeHostStats(raw: unknown): OpenCodeHostStatsPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.source !== 'opencode-stats' || typeof r.host !== 'string' || !r.host) return null;
  const w = r.windows;
  if (!w || typeof w !== 'object' || Array.isArray(w)) return null;
  const wr = w as Record<string, unknown>;
  const parseWin = (v: unknown): OpenCodeWindowStats | null => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    return {
      calls: Math.round(num(o.calls)),
      sessions: Math.round(num(o.sessions)),
      steps: Math.round(num(o.steps)),
      inputTokens: Math.round(num(o.inputTokens)),
      outputTokens: Math.round(num(o.outputTokens)),
      reasoningTokens: Math.round(num(o.reasoningTokens)),
      cacheReadTokens: Math.round(num(o.cacheReadTokens)),
      cacheWriteTokens: Math.round(num(o.cacheWriteTokens)),
      totalTokens: Math.round(num(o.totalTokens)),
      costUsd: round4(num(o.costUsd)),
      estKrw: round2(num(o.estKrw)),
    };
  };
  const today = parseWin(wr.today);
  const last7d = parseWin(wr.last7d);
  const last30d = parseWin(wr.last30d);
  if (!today || !last7d || !last30d) return null;
  return {
    source: 'opencode-stats',
    host: r.host,
    ...(typeof r.plan === 'string' && r.plan ? { plan: r.plan } : {}),
    windows: { today, last7d, last30d },
  };
}

/** Runs `opencode stats --json --days {0,7,30} --cost --models` locally and emits a DevRateLimitReading. */
export async function fetchOpenCodeUsage(
  exec: Exec,
  opts: { hostId: HostId; bin?: string; userHome?: string; timeoutMs?: number; now?: () => Date } = { hostId: 'local' },
): Promise<OpenCodeProbeResult> {
  const bin = opts.bin ?? resolveAcpBin('opencode', opts.userHome);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const at = (opts.now ? opts.now() : new Date()).toISOString();

  const runWindow = async (days: number): Promise<{ stats: OpenCodeWindowStats; plan?: string } | null> => {
    const res = await exec(bin, ['stats', '--json', '--days', String(days), '--cost', '--models'], {
      timeoutMs,
      maxOutputChars: 1_000_000,
    }).catch(() => ({ code: 1, stdout: '', stderr: '', timedOut: false }));
    if (res.code !== 0 || res.timedOut) return null;
    return parseOpenCodeStatsJson(res.stdout);
  };

  // Verified via `opencode stats --help`: `--days integer: Show the last N days; 0 means today`.
  // Run sequentially (not in parallel) to avoid 3 concurrent SQLite readers against the host's local OpenCode DB.
  const todayRes = await runWindow(0);
  if (!todayRes) return { ok: false, reason: 'opencode stats unavailable' };
  const last7dRes = await runWindow(7);
  if (!last7dRes) return { ok: false, reason: 'opencode stats unavailable' };
  const last30dRes = await runWindow(30);
  if (!last30dRes) return { ok: false, reason: 'opencode stats unavailable' };
  // Guard against CLI regressions where `--days 0` might ever return lifetime totals instead of today:
  // discard `today` if its cost, tokens, or calls exceed `last7d` so `monitor.ts` falls back cleanly to dev-studio events.
  const todayStats = (
    todayRes.stats.costUsd > last7dRes.stats.costUsd
    || todayRes.stats.totalTokens > last7dRes.stats.totalTokens
    || todayRes.stats.calls > last7dRes.stats.calls
  )
    ? emptyWindowStats()
    : todayRes.stats;
  const plan = todayRes.plan ?? last7dRes.plan ?? last30dRes.plan;
  const stats: OpenCodeHostStatsPayload = {
    source: 'opencode-stats',
    host: opts.hostId,
    ...(plan ? { plan } : {}),
    windows: {
      today: todayStats,
      last7d: last7dRes.stats,
      last30d: last30dRes.stats,
    },
  };
  // Omit `status` on periodic stats readings so SSE consumers keying by vendor:account never overwrite a live `rejected` block.
  const reading: DevRateLimitReading = {
    vendor: 'opencode',
    account: 'opencode-cli',
    raw: stats,
    at,
  };
  return { ok: true, reading, stats };
}
