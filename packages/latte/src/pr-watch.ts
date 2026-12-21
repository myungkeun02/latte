/**
 * Single-Owner PR Watch State Machine for Dev Latte.
 *
 * Guarantees at most one active session owns automated CI/comment responses for any PR,
 * enforces hard safety caps (`PR_WATCH_MAX_CI_CYCLES = 3`, `PR_WATCH_MAX_COMMENT_WAKES = 10`),
 * immediately pauses on human takeover (`humanTakeoverPause`), and expires inactive watches after 3 days.
 */

export const PR_WATCH_MAX_CI_CYCLES = 3;
export const PR_WATCH_MAX_COMMENT_WAKES = 10;
export const PR_WATCH_INACTIVITY_MS = 3 * 24 * 60 * 60 * 1000;

export type PrWatchStatus =
  | 'watching'
  | 'paused_human_takeover'
  | 'capped_ci'
  | 'capped_comments'
  | 'expired_inactive'
  | 'stopped'
  | 'merged'
  | 'closed';

export interface PrWatchCandidate {
  sessionId: string;
  prKey: string;
  createdAt: number;
  active?: boolean;
  explicitOwner?: boolean;
}

export interface PrWatchState {
  prKey: string;
  ownerSessionId: string;
  status: PrWatchStatus;
  ciCycles: number;
  commentWakes: number;
  createdAt: number;
  lastActivityAt: number;
  lastEventAt?: number;
  humanTakeoverBy?: string;
  pauseReason?: string;
}

export type PrWatchDecision =
  | { action: 'wake'; reason: 'ci_failure' | 'review_comment'; state: PrWatchState }
  | { action: 'noop'; reason: string; state?: PrWatchState }
  | { action: 'pause'; reason: string; state: PrWatchState }
  | { action: 'stop'; reason: string; state: PrWatchState };

export function normalizePrWatchKey(prKey: string): string {
  return prKey.trim().toLowerCase();
}

/**
 * Deterministic single-owner resolution across candidate sessions watching the same PR:
 * 1. Only active candidates (`active !== false`) are eligible.
 * 2. Explicit owner beats implicit candidates.
 * 3. Earliest `createdAt` wins (oldest established watcher), breaking ties lexicographically by `sessionId`.
 */
export function resolvePrWatchOwner(candidates: readonly PrWatchCandidate[]): PrWatchCandidate | null {
  const eligible = candidates.filter((c) => c.active !== false && c.sessionId.trim().length > 0);
  if (!eligible.length) return null;
  const sorted = [...eligible].sort((a, b) => {
    const expDiff = Number(Boolean(b.explicitOwner)) - Number(Boolean(a.explicitOwner));
    if (expDiff !== 0) return expDiff;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.sessionId.localeCompare(b.sessionId);
  });
  return sorted[0] ?? null;
}

export class PrWatchMachine {
  private readonly watches = new Map<string, PrWatchState>();
  private readonly nowFn: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.nowFn = opts.now ?? Date.now;
  }

  /** Registers or returns the single active owner for `prKey`. */
  watch(
    prKey: string,
    ownerSessionId: string,
    nowMs = this.nowFn(),
  ): { accepted: boolean; state: PrWatchState; reason?: string } {
    const key = normalizePrWatchKey(prKey);
    const existing = this.watches.get(key);
    if (existing && existing.status === 'watching' && existing.ownerSessionId !== ownerSessionId) {
      return { accepted: false, state: { ...existing }, reason: `already_owned_by:${existing.ownerSessionId}` };
    }
    const state: PrWatchState = {
      prKey: key,
      ownerSessionId,
      status: 'watching',
      ciCycles: 0,
      commentWakes: 0,
      createdAt: nowMs,
      lastActivityAt: nowMs,
    };
    this.watches.set(key, state);
    return { accepted: true, state: { ...state } };
  }

  get(prKey: string): PrWatchState | undefined {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    return s ? { ...s } : undefined;
  }

  list(): PrWatchState[] {
    return [...this.watches.values()].map((s) => ({ ...s }));
  }

  isOwner(prKey: string, sessionId: string): boolean {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    return Boolean(s && s.ownerSessionId === sessionId && s.status === 'watching');
  }

  /** Immediately pauses automated PR watch wakes when a human pushes commits or takes over the PR. */
  humanTakeoverPause(
    prKey: string,
    opts: { actor?: string; reason?: string; nowMs?: number } = {},
  ): PrWatchState | null {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s) return null;
    if (s.status === 'merged' || s.status === 'closed' || s.status === 'stopped') return { ...s };
    const nowMs = opts.nowMs ?? this.nowFn();
    s.status = 'paused_human_takeover';
    s.humanTakeoverBy = opts.actor ?? 'human';
    s.pauseReason = opts.reason ?? 'Human took over PR activity';
    s.lastEventAt = nowMs;
    return { ...s };
  }

  /** Explicitly resumes a human-paused PR watch back to active watching. */
  resume(prKey: string, nowMs = this.nowFn()): PrWatchState | null {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s || s.status !== 'paused_human_takeover') return null;
    s.status = 'watching';
    delete s.humanTakeoverBy;
    delete s.pauseReason;
    s.lastActivityAt = nowMs;
    s.lastEventAt = nowMs;
    return { ...s };
  }

  /** Records a CI failure event; wakes owner up to `PR_WATCH_MAX_CI_CYCLES` (3). */
  onCiFailure(prKey: string, sessionId: string, nowMs = this.nowFn()): PrWatchDecision {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s) return { action: 'noop', reason: 'not_watched' };
    if (s.ownerSessionId !== sessionId) return { action: 'noop', reason: 'not_owner', state: { ...s } };
    if (s.status !== 'watching') return { action: 'noop', reason: `status_${s.status}`, state: { ...s } };

    if (nowMs - s.lastActivityAt >= PR_WATCH_INACTIVITY_MS) {
      s.status = 'expired_inactive';
      s.lastEventAt = nowMs;
      return { action: 'stop', reason: 'inactivity_cutoff', state: { ...s } };
    }
    if (s.ciCycles >= PR_WATCH_MAX_CI_CYCLES) {
      s.status = 'capped_ci';
      s.lastEventAt = nowMs;
      return { action: 'stop', reason: 'max_ci_cycles_reached', state: { ...s } };
    }
    s.ciCycles += 1;
    s.lastActivityAt = nowMs;
    s.lastEventAt = nowMs;
    return { action: 'wake', reason: 'ci_failure', state: { ...s } };
  }

  /** Records a PR review comment or human push; pauses on human push and caps wakes at `PR_WATCH_MAX_COMMENT_WAKES` (10). */
  onReviewComment(
    prKey: string,
    sessionId: string,
    opts: { isHumanPush?: boolean; actor?: string; nowMs?: number } = {},
  ): PrWatchDecision {
    const nowMs = opts.nowMs ?? this.nowFn();
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s) return { action: 'noop', reason: 'not_watched' };
    if (opts.isHumanPush) {
      const paused = this.humanTakeoverPause(prKey, { actor: opts.actor, reason: 'Human pushed commits to PR branch', nowMs })!;
      return { action: 'pause', reason: 'human_takeover', state: paused };
    }
    if (s.ownerSessionId !== sessionId) return { action: 'noop', reason: 'not_owner', state: { ...s } };
    if (s.status !== 'watching') return { action: 'noop', reason: `status_${s.status}`, state: { ...s } };

    if (nowMs - s.lastActivityAt >= PR_WATCH_INACTIVITY_MS) {
      s.status = 'expired_inactive';
      s.lastEventAt = nowMs;
      return { action: 'stop', reason: 'inactivity_cutoff', state: { ...s } };
    }
    if (s.commentWakes >= PR_WATCH_MAX_COMMENT_WAKES) {
      s.status = 'capped_comments';
      s.lastEventAt = nowMs;
      return { action: 'stop', reason: 'max_comment_wakes_reached', state: { ...s } };
    }
    s.commentWakes += 1;
    s.lastActivityAt = nowMs;
    s.lastEventAt = nowMs;
    return { action: 'wake', reason: 'review_comment', state: { ...s } };
  }

  onPrStateChange(prKey: string, prState: 'OPEN' | 'MERGED' | 'CLOSED', nowMs = this.nowFn()): PrWatchState | null {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s) return null;
    if (prState === 'MERGED') s.status = 'merged';
    else if (prState === 'CLOSED') s.status = 'closed';
    s.lastEventAt = nowMs;
    return { ...s };
  }

  stop(prKey: string, nowMs = this.nowFn()): PrWatchState | null {
    const s = this.watches.get(normalizePrWatchKey(prKey));
    if (!s) return null;
    s.status = 'stopped';
    s.lastEventAt = nowMs;
    return { ...s };
  }

  /** Expires all active watches that have been inactive for >= 3 days (`PR_WATCH_INACTIVITY_MS`). */
  sweepInactive(nowMs = this.nowFn()): PrWatchState[] {
    const expired: PrWatchState[] = [];
    for (const s of this.watches.values()) {
      if (s.status === 'watching' && nowMs - s.lastActivityAt >= PR_WATCH_INACTIVITY_MS) {
        s.status = 'expired_inactive';
        s.lastEventAt = nowMs;
        expired.push({ ...s });
      }
    }
    return expired;
  }
}
