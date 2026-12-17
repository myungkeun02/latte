/**
 * Parent links of Claude Code sessions started from the Claude desktop app ("Code" tab). The app keeps one file per
 * session under `~/Library/Application Support/Claude/claude-code-sessions/<org>/<account>/local_<id>.json`; a
 * session started from another one has `spawnedFrom.sessionId` (the parent's `local_` id). Our scanner knows the
 * same sessions by their CLI transcript (`cliSessionId`), so the link becomes: child transcript → parent transcript.
 *
 * The same file names the session's Remote Control session (`bridgeSessionIds`, set once Remote Control was on for
 * it): `https://claude.ai/code/<id>` opens that very conversation in the Claude app, so the phone continues the desktop
 * session itself instead of a copy.
 *
 * The owner may archive a session in the app (`isArchived`, `archiveSetAtMs`): the dev tab's list hides it too.
 *
 * Read-only, and only these fields: `sessionId`, `cliSessionId`, `spawnedFrom.sessionId`, `bridgeSessionIds`,
 * `isArchived`, `archiveSetAtMs`. The files also hold
 * prompts, permission settings and MCP config; none of that is kept, returned or logged. A missing folder, an
 * unreadable file or a changed format only means fewer links (the list stays flat), never an error.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_ID = /^local_[0-9a-f-]{36}$/i;
/** A desktop session file is small; anything far bigger is not one we understand. */
const MAX_FILE = 4 * 1024 * 1024;

const BRIDGE_ID = /^session_[A-Za-z0-9]{8,64}$/;

interface Entry { local: string; cli: string; parentLocal?: string; bridge?: string; archivedAt?: number }

/** The Claude app's link to a Remote Control session. */
export function remoteControlUrl(bridgeId: string): string {
  return `https://claude.ai/code/${bridgeId}`;
}

export function desktopSessionsDir(userHome: string): string {
  return path.join(userHome, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
}

/** The three fields we use, or null when the JSON is not a desktop session record. */
export function parseDesktopSession(raw: string): Entry | null {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  const local = typeof o.sessionId === 'string' && LOCAL_ID.test(o.sessionId) ? o.sessionId : '';
  const cli = typeof o.cliSessionId === 'string' && UUID.test(o.cliSessionId) ? o.cliSessionId.toLowerCase() : '';
  if (!local || !cli) return null;
  const from = o.spawnedFrom && typeof o.spawnedFrom === 'object' ? (o.spawnedFrom as Record<string, unknown>).sessionId : undefined;
  const parentLocal = typeof from === 'string' && LOCAL_ID.test(from) && from !== local ? from : undefined;
  // the latest Remote Control session of this conversation (a reconnect adds one)
  const bridges = Array.isArray(o.bridgeSessionIds) ? o.bridgeSessionIds.filter((b): b is string => typeof b === 'string' && BRIDGE_ID.test(b)) : [];
  const bridge = bridges.at(-1);
  // archived in the app: when (0 = unknown time)
  const archivedAt = o.isArchived === true ? (typeof o.archiveSetAtMs === 'number' && Number.isFinite(o.archiveSetAtMs) ? o.archiveSetAtMs : 0) : undefined;
  return { local, cli, ...(parentLocal ? { parentLocal } : {}), ...(bridge ? { bridge } : {}), ...(archivedAt !== undefined ? { archivedAt } : {}) };
}

/** child CLI session id → parent CLI session id, for links whose both ends are known. */
export function linkParents(entries: Entry[]): Map<string, string> {
  const cliOf = new Map(entries.map((e) => [e.local, e.cli]));
  const out = new Map<string, string>();
  for (const e of entries) {
    const parent = e.parentLocal ? cliOf.get(e.parentLocal) : undefined;
    if (parent && parent !== e.cli) out.set(e.cli, parent);
  }
  return out;
}

/** CLI session id → its Remote Control link. */
export function remoteUrls(entries: Entry[]): Map<string, string> {
  return new Map(entries.flatMap((e) => (e.bridge ? [[e.cli, remoteControlUrl(e.bridge)] as [string, string]] : [])));
}

/** Reads the desktop session files, re-reading only the ones that changed since the last call. */
export class DesktopLinks {
  private files = new Map<string, { mtimeMs: number; size: number; entry: Entry | null }>();

  constructor(private readonly dir: string) {}

  async parents(): Promise<Map<string, string>> {
    return (await this.read()).parents;
  }

  /**
   * Parent links, Remote Control links, and the desktop app's own sessions (CLI session id → archived at, ms; absent =
   * not archived) in one pass over the files.
   */
  async read(): Promise<{ parents: Map<string, string>; remote: Map<string, string>; desktop: Map<string, number | undefined> }> {
    const found = await this.list();
    const next = new Map<string, { mtimeMs: number; size: number; entry: Entry | null }>();
    for (const fp of found) {
      const st = await fs.stat(fp).catch(() => null);
      if (!st?.isFile()) continue;
      const prev = this.files.get(fp);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) { next.set(fp, prev); continue; }
      const raw = st.size <= MAX_FILE ? await fs.readFile(fp, 'utf8').catch(() => '') : '';
      next.set(fp, { mtimeMs: st.mtimeMs, size: st.size, entry: raw ? parseDesktopSession(raw) : null });
    }
    this.files = next;
    const entries = [...next.values()].flatMap((f) => (f.entry ? [f.entry] : []));
    return { parents: linkParents(entries), remote: remoteUrls(entries), desktop: new Map(entries.map((e) => [e.cli, e.archivedAt])) };
  }

  /** `<dir>/<org>/<account>/local_*.json`. */
  private async list(): Promise<string[]> {
    const out: string[] = [];
    for (const org of await subdirs(this.dir)) {
      for (const acct of await subdirs(org)) {
        const names = await fs.readdir(acct).catch(() => [] as string[]);
        for (const n of names) if (n.startsWith('local_') && n.endsWith('.json')) out.push(path.join(acct, n));
      }
    }
    return out;
  }
}

async function subdirs(dir: string): Promise<string[]> {
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return ents.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
}
