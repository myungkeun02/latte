/**
 * Provider usage-limit detection, reset-time parsing, and bounded auto-continue helpers for Dev Studio.
 * Inspired by Orca's usage-limit wait and continuation fence
 * (stablyai/orca, MIT: src/main/bots/bot-item-usage-limit-wait.ts,
 *  src/shared/native-chat/transcript/continuation/native-chat-usage-limit-cut.ts).
 */
import type { DevUsageLimitState, Vendor } from './types.js';

/** Maximum consecutive auto-continues on a single usage-limit chain before stopping for owner action. */
export const MAX_USAGE_LIMIT_CONTINUES = 3;
/** Grace buffer after a reported reset timestamp so the retry does not fire a second early. */
export const AUTO_CONTINUE_GRACE_MS = 15_000;
const MIN_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 12 * 3600_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2 * 60_000;
const DEFAULT_QUOTA_BACKOFF_MS = 30 * 60_000;

/** Auth/login errors are never usage limits even when they mention 401/session. */
const AUTH_ERROR_RE = /\b(401|unauthorized|invalid api key|not logged in|please sign in|login expired|로그인 만료|failed to authenticate)\b/i;

/** Hard subscription quota limits (5h/7d windows, plan cap). */
const QUOTA_RE = /(you(?:'|’)ve hit your (?:usage )?limit|usage limit(?: reached| exceeded)?|hit your limit|quota(?: exceeded| exhausted| limit)?|resource_exhausted|out of (?:usage|quota|credits)|weekly limit|5-?hour limit|사용 한도|한도(?:를|가)?\s*(?:초과|도달))/i;

/** Shorter transient rate limits (HTTP 429, RPM/TPM throttling, overloaded). */
const RATE_LIMIT_RE = /(\brate[\s_-]?limit(?:ed|s|ing)?\b|\btoo many requests\b|\bhttp\s*429\b|\bstatus[:\s]*429\b|\boverloaded_error\b|요청 한도|속도 제한)/i;

const VENDOR_LABEL: Record<Vendor, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
  opencode: 'OpenCode',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  gemini: 'Gemini CLI',
  grok: 'Grok',
  cursor: 'Cursor',
  copilot: 'Copilot',
  qwen: 'Qwen',
};

export interface DetectedUsageLimit {
  kind: 'quota' | 'rate_limit';
  reason: string;
  resetsAt: Date;
  parsedReset: boolean;
}

function clampDelay(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_RATE_LIMIT_BACKOFF_MS;
  return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.round(ms)));
}

/**
 * Parses a reset timestamp from provider error text:
 *   1) ISO-8601 timestamp (`resets at 2026-12-10T18:00:00Z`)
 *   2) Relative duration (`try again in 15 minutes`, `in 1h 30m`, `15분 후`)
 *   3) Clock-of-day (`resets 5pm`, `resets at 3:30pm (UTC)`, `17:00 KST`)
 * Returns null when no reset hint is found.
 */
export function parseUsageLimitReset(text: string, now: Date = new Date()): Date | null {
  const nowMs = now.getTime();

  // 1) ISO-8601 with explicit timezone
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(text);
  if (iso) {
    const t = Date.parse(iso[1]!);
    if (Number.isFinite(t) && t > nowMs) return new Date(nowMs + clampDelay(t - nowMs));
  }

  // 2a) Compound English relative duration: "in 1h 30m", "wait 2 hours 15 minutes"
  const compound = /\b(?:in|after|wait)\s+(\d{1,2})\s*(?:hours?|hrs?|h)\s*(?:and\s+)?(\d{1,2})\s*(?:minutes?|mins?|m)\b/i.exec(text);
  if (compound) {
    const ms = (Number(compound[1]) * 60 + Number(compound[2])) * 60_000;
    if (ms > 0) return new Date(nowMs + clampDelay(ms));
  }

  // 2b) Single English relative duration: "in 15 minutes", "retry after 90 seconds", "try again in 2 hours"
  const relEn = /\b(?:in|after|wait)\s+(\d{1,4})\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(text);
  if (relEn) {
    const n = Number(relEn[1]);
    const unit = relEn[2]!.toLowerCase();
    const mult = unit.startsWith('h') ? 3600_000 : unit.startsWith('m') ? 60_000 : 1000;
    if (n > 0) return new Date(nowMs + clampDelay(n * mult));
  }

  // 2c) Korean relative duration: "15분 후", "2시간 뒤", "30초 후"
  const relKo = /(\d{1,3})\s*(시간|분|초)\s*(?:후|뒤)/.exec(text);
  if (relKo) {
    const n = Number(relKo[1]);
    const mult = relKo[2] === '시간' ? 3600_000 : relKo[2] === '분' ? 60_000 : 1000;
    if (n > 0) return new Date(nowMs + clampDelay(n * mult));
  }

  // 3) Clock-of-day after "resets" / "reset" / "리셋": e.g. "resets 5pm", "resets 3:30pm (UTC)", "resets at 17:00 KST"
  const clock = /(?:resets?(?:\s+at)?|until|리셋)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?(UTC|GMT|KST|Asia\/Seoul)\)?)?/i.exec(text);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const mer = clock[3]?.toLowerCase();
    if (mer === 'pm' && hour >= 1 && hour <= 11) hour += 12;
    else if (mer === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const tz = clock[4]?.toUpperCase();
      // UTC/GMT → offset 0; KST/Asia/Seoul → +9h; omitted → local machine time
      if (tz === 'UTC' || tz === 'GMT' || tz === 'KST' || tz === 'ASIA/SEOUL') {
        const offsetMin = tz === 'KST' || tz === 'ASIA/SEOUL' ? 9 * 60 : 0;
        const shifted = new Date(nowMs + offsetMin * 60_000);
        let candidate = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), hour, minute, 0, 0) - offsetMin * 60_000;
        if (candidate <= nowMs) candidate += 86_400_000;
        return new Date(nowMs + clampDelay(candidate - nowMs));
      }
      const d = new Date(nowMs);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
      return new Date(nowMs + clampDelay(d.getTime() - nowMs));
    }
  }

  return null;
}

/** Classifies a failed turn's error text; returns null when it is not a provider usage/rate limit. */
export function detectUsageLimit(errorText: string, vendor: Vendor, now: Date = new Date()): DetectedUsageLimit | null {
  const raw = errorText.trim();
  if (!raw || AUTH_ERROR_RE.test(raw)) return null;
  const isQuota = QUOTA_RE.test(raw);
  const isRate = !isQuota && RATE_LIMIT_RE.test(raw);
  if (!isQuota && !isRate) return null;

  const kind: 'quota' | 'rate_limit' = isQuota ? 'quota' : 'rate_limit';
  const parsed = parseUsageLimitReset(raw, now);
  const resetsAt = parsed ?? new Date(now.getTime() + (kind === 'quota' ? DEFAULT_QUOTA_BACKOFF_MS : DEFAULT_RATE_LIMIT_BACKOFF_MS));
  const label = VENDOR_LABEL[vendor];
  const reason = kind === 'quota' ? `${label} 사용 한도에 도달했어요.` : `${label} 요청 속도 제한(429)에 걸렸어요.`;
  return { kind, reason, resetsAt, parsedReset: parsed !== null };
}

/** Builds the persisted session usage-limit state, respecting the consecutive auto-continue fence. */
export function buildUsageLimitState(p: {
  vendor: Vendor;
  model: string;
  detected: DetectedUsageLimit;
  previous?: DevUsageLimitState;
  now?: Date;
  maxAttempts?: number;
}): DevUsageLimitState {
  const now = p.now ?? new Date();
  const maxAttempts = p.maxAttempts ?? MAX_USAGE_LIMIT_CONTINUES;
  const attempts = p.previous && p.previous.vendor === p.vendor ? p.previous.attempts : 0;
  return {
    vendor: p.vendor,
    model: p.model,
    kind: p.detected.kind,
    reason: p.detected.reason,
    hitAt: now.toISOString(),
    resetsAt: p.detected.resetsAt.toISOString(),
    autoContinue: attempts < maxAttempts,
    attempts,
    maxAttempts,
  };
}

/** Continuation prompt sent when the provider limit resets (agent-facing, English). */
export function usageLimitContinuePrompt(state: DevUsageLimitState): string {
  return `The previous turn stopped because of a ${VENDOR_LABEL[state.vendor]} ${state.kind === 'quota' ? 'usage limit' : 'rate limit'} `
    + `(attempt ${state.attempts + 1}/${state.maxAttempts}). Check what is already done in the workspace and continue from where you stopped without repeating completed work.`;
}

/** Short Korean status line for bot-work and the attention queue. */
export function formatUsageLimitNotice(state: DevUsageLimitState, now: Date = new Date()): string {
  const label = VENDOR_LABEL[state.vendor];
  const kindKo = state.kind === 'quota' ? '사용 한도 도달' : '요청 제한';
  if (!state.autoContinue) return `${label} ${kindKo} · 자동 재개 한도(${state.maxAttempts}회) 초과 — 모델 전환이나 수동 재시도가 필요해요.`;
  const resetMs = Date.parse(state.resetsAt);
  if (!Number.isFinite(resetMs)) return `${label} ${kindKo} · 자동 재개 대기 중`;
  if (resetMs <= now.getTime()) return `${label} ${kindKo} · 곧 자동 재개해요`;
  const kst = new Date(resetMs + 9 * 3600_000);
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${label} ${kindKo} · ${hh}:${mm} KST 자동 재개 예정 (${state.attempts}/${state.maxAttempts})`;
}
