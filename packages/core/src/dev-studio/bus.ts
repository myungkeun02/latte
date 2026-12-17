/**
 * In-process event bus for Dev Studio live updates (`GET dev/stream`):
 *   - per session: status / turn / delta / tool events with a per-session sequence id and a short replay ring so a
 *     reconnecting client (Last-Event-ID) catches up;
 *   - global: `session` events carrying a changed DevSessionSummary.
 * These never go into the app's 5,000-event chat log.
 */
import type { DevRateLimitReading, DevSessionSummary, DevStreamEvent } from './types.js';

export interface SeqEvent { seq: number; event: DevStreamEvent }

/**
 * A replay-ring entry. Consecutive deltas of one turn are folded into one entry that remembers each piece's seq and
 * length, so a replay can still start exactly after any delta the client already has.
 */
interface RingEntry { seq: number; event: DevStreamEvent; parts?: { seq: number; len: number }[] }
type SessionListener = (e: SeqEvent) => void;
type SummaryListener = (s: DevSessionSummary) => void;
type RateLimitListener = (r: DevRateLimitReading) => void;

const RING = 600;

export class DevBus {
  private seq = new Map<string, number>();
  private ring = new Map<string, RingEntry[]>();
  private listeners = new Map<string, Set<SessionListener>>();
  private summaryListeners = new Set<SummaryListener>();
  private rateLimitListeners = new Set<RateLimitListener>();

  emit(sessionId: string, event: DevStreamEvent): void {
    const seq = (this.seq.get(sessionId) ?? 0) + 1;
    this.seq.set(sessionId, seq);
    const item = { seq, event };
    const ring = this.ring.get(sessionId) ?? [];
    const last = ring.at(-1);
    if (event.type === 'delta' && last?.event.type === 'delta' && last.event.data.turnId === event.data.turnId) {
      // fold into the previous delta entry (keeps the ring from filling up with one long answer)
      const prevText = last.event.data.text;
      last.parts ??= [{ seq: last.seq, len: prevText.length }];
      last.parts.push({ seq, len: event.data.text.length });
      last.event = { type: 'delta', data: { ...last.event.data, text: prevText + event.data.text } };
      last.seq = seq;
    } else {
      ring.push({ seq, event });
      if (ring.length > RING) ring.splice(0, ring.length - RING);
    }
    this.ring.set(sessionId, ring);
    if (this.ring.size > 300) this.ring.delete(this.ring.keys().next().value as string);
    for (const l of this.listeners.get(sessionId) ?? []) {
      try { l(item); } catch { /* a broken listener must not stop the run */ }
    }
  }

  /** Events after `afterSeq` still in the ring (oldest first). */
  replay(sessionId: string, afterSeq: number): SeqEvent[] {
    const out: SeqEvent[] = [];
    for (const e of this.ring.get(sessionId) ?? []) {
      if (e.seq <= afterSeq) continue;
      if (e.event.type === 'delta' && e.parts) {
        // only the pieces after afterSeq
        let skip = 0;
        for (const p of e.parts) { if (p.seq <= afterSeq) skip += p.len; else break; }
        const text = e.event.data.text.slice(skip);
        if (text) out.push({ seq: e.seq, event: { type: 'delta', data: { ...e.event.data, text } } });
        continue;
      }
      out.push({ seq: e.seq, event: e.event });
    }
    return out;
  }

  lastSeq(sessionId: string): number {
    return this.seq.get(sessionId) ?? 0;
  }

  subscribe(sessionId: string, l: SessionListener): () => void {
    const set = this.listeners.get(sessionId) ?? new Set();
    set.add(l);
    this.listeners.set(sessionId, set);
    return () => {
      set.delete(l);
      if (!set.size) this.listeners.delete(sessionId);
    };
  }

  emitSummary(s: DevSessionSummary): void {
    for (const l of this.summaryListeners) {
      try { l(s); } catch { /* ignore */ }
    }
  }

  subscribeSummaries(l: SummaryListener): () => void {
    this.summaryListeners.add(l);
    return () => { this.summaryListeners.delete(l); };
  }

  get summarySubscribers(): number {
    return this.summaryListeners.size;
  }

  emitRateLimit(r: DevRateLimitReading): void {
    for (const l of this.rateLimitListeners) {
      try { l(r); } catch { /* ignore */ }
    }
  }

  subscribeRateLimits(l: RateLimitListener): () => void {
    this.rateLimitListeners.add(l);
    return () => { this.rateLimitListeners.delete(l); };
  }
}
