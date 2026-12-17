/**
 * Turns still running, written to disk every few seconds. A turn is stored in its session only when it ends, so a
 * server restart (deploy, crash) mid-turn used to lose everything the agent had written and done so far — most
 * visibly an agent-started turn (CI came back, the agent merged and deployed) that the app then never showed. On the
 * next start `recover` stores each journaled turn in its session as interrupted, with what it had streamed by then.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DevTurn } from './types.js';

export const INTERRUPTED_NOTE = '서버가 다시 시작되면서 이 작업이 중간에 끊겼어요. 여기까지 진행된 내용이에요.';

interface Entry { sessionId: string; turn: DevTurn }

export class LiveTurnJournal {
  private readonly live = new Map<string, Entry>();
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(dir: string, private readonly flushMs = 3000) {
    this.file = path.join(dir, 'live-turns.json');
  }

  /** A turn started (owner's or agent-started): journaled until `end`. */
  begin(sessionId: string, turn: DevTurn): void {
    this.live.set(turn.id, { sessionId, turn });
    this.schedule();
  }

  /** The turn streamed something: written with the next flush. */
  touch(turnId: string): void {
    if (this.live.has(turnId)) this.schedule();
  }

  /** The turn is stored in its session (or dropped): no longer journaled. */
  end(turnId: string): void {
    if (this.live.delete(turnId)) this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.flushMs);
    this.timer.unref?.();
  }

  /** Writes the journal now (tests; shutdown). */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const entries = [...this.live.values()].map((e) => ({ sessionId: e.sessionId, turn: e.turn }));
    const json = JSON.stringify(entries);
    this.writing = this.writing.then(async () => {
      try {
        if (!entries.length) { await fs.rm(this.file, { force: true }); return; }
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, json, { mode: 0o600 });
        await fs.rename(tmp, this.file);
      } catch (e) {
        console.error(`[dev-studio] live-turn journal: ${(e as Error)?.message ?? e}`);
      }
    });
    return this.writing;
  }

  /**
   * Turns a previous run of the server left unfinished, as they should be stored: ended, marked interrupted. Reads and
   * removes the journal; call once at start, before any new turn begins.
   */
  static async takeLeftovers(dir: string): Promise<Entry[]> {
    const file = path.join(dir, 'live-turns.json');
    let raw: string;
    try { raw = await fs.readFile(file, 'utf8'); } catch { return []; }
    await fs.rm(file, { force: true }).catch(() => undefined);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    const out: Entry[] = [];
    for (const e of parsed as Entry[]) {
      if (!e || typeof e.sessionId !== 'string' || !e.turn || typeof e.turn.id !== 'string') continue;
      out.push({ sessionId: e.sessionId, turn: interrupted(e.turn) });
    }
    return out;
  }
}

/** Max consecutive restart-resumes allowed on an interrupted turn before requiring owner input. */
export const MAX_RESUME_ATTEMPTS = 3;

/** A journaled turn as it is stored after the restart that cut it off. */
export function interrupted(turn: DevTurn): DevTurn {
  const text = (turn.text ?? '').trim();
  const out: DevTurn = { ...turn, status: 'error', interrupted: true, text: text ? `${text}\n\n${INTERRUPTED_NOTE}` : INTERRUPTED_NOTE };
  if (out.tools?.length) out.tools = out.tools.map((t) => (t.status === 'running' ? { ...t, status: 'error' as const } : t));
  else delete out.tools;
  // nobody can answer a card of a process that is gone
  if (out.permissions?.length) out.permissions = out.permissions.map((p) => (p.state === 'pending' ? { ...p, state: 'expired' as const } : p));
  return out;
}

/**
 * True when the session's latest finished agent turn was cut off by a daemon restart/crash and
 * has not exhausted its bounded resume budget (inspired by Orca's restart-resume eligibility).
 */
export function isSessionResumable(
  turns: readonly DevTurn[],
  resumeAttempts = 0,
  maxAttempts = MAX_RESUME_ATTEMPTS,
): boolean {
  if (resumeAttempts >= maxAttempts) return false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (t.role === 'system' || t.collabRole === 'consult') continue;
    if (t.role === 'assistant') {
      if (t.status === 'running') return false;
      return t.interrupted === true || (t.status === 'error' && !t.aborted && t.text.includes(INTERRUPTED_NOTE));
    }
    return false;
  }
  return false;
}

/** Continuation prompt for resuming a crash/restart-interrupted turn (agent-facing, English). */
export function interruptedResumePrompt(lastTurn?: DevTurn): string {
  const snippet = (lastTurn?.text ?? '').replace(INTERRUPTED_NOTE, '').trim().slice(-600);
  return [
    'The AX server restarted while your previous turn was running, interrupting it mid-flight.',
    'Check `git status` and recent file changes in the workspace to verify what was already completed, then continue from where you left off without redoing finished work.',
    ...(snippet ? [`Tail of what you had output before the restart:\n${snippet}`] : []),
  ].join('\n\n');
}
