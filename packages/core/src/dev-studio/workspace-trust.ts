/**
 * Pre-seeds workspace trust for newly created worktrees across supported coding CLIs
 * (Claude `~/.claude.json`, Codex `~/.codex/config.toml`, Agy/Gemini `trustedFolders.json`,
 * Cursor `.workspace-trusted`) with:
 * - `wouldTrustAHome()` realpath guard (NEVER trusts `$HOME`, `/`, or any ancestor of `$HOME`)
 * - `TrustOwnershipLedger` persisting `(configPath, projectPath, writtenBytes)` so
 *   `revokeOwnedWorkspaceTrust(worktreePath)` surgically removes ONLY untouched entries written by us.
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type TrustVendor = 'claude' | 'codex' | 'agy' | 'gemini' | 'cursor';
export const ALL_TRUST_VENDORS: readonly TrustVendor[] = ['claude', 'codex', 'agy', 'gemini', 'cursor'];

export interface TrustLedgerEntry {
  vendor: TrustVendor;
  configPath: string;
  projectPath: string;
  writtenBytes: string;
  createdFile?: boolean;
  writtenAt: string;
}

export interface PreseedWorkspaceTrustOpts {
  homeDir?: string;
  ledgerPath?: string;
  vendors?: readonly TrustVendor[];
}

export interface PreseedTrustResult {
  ok: boolean;
  blocked?: boolean;
  reason?: string;
  projectPath: string;
  applied: TrustVendor[];
  skipped: Array<{ vendor: TrustVendor; reason: string }>;
}

export interface RevokeWorkspaceTrustOpts {
  homeDir?: string;
  ledgerPath?: string;
}

export interface RevokeTrustResult {
  projectPath: string;
  revoked: TrustVendor[];
  skipped: Array<{ vendor: TrustVendor; reason: string }>;
}

function resolveWithDeepestRealpath(target: string): string {
  const abs = path.resolve(target);
  try {
    return fsSync.realpathSync(abs);
  } catch {
    // Resolve the deepest existing ancestor so symlinks pointing at $HOME or / are still caught.
    const suffix: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fsSync.realpathSync(cur), ...suffix);
      } catch {
        continue;
      }
    }
  }
}

function isSameOrAncestor(ancestor: string, child: string): boolean {
  const normA = path.resolve(ancestor);
  const normC = path.resolve(child);
  if (normA === normC) return true;
  const root = path.parse(normA).root;
  if (normA === root) return normC.startsWith(root);
  return normC.startsWith(`${normA}${path.sep}`);
}

/**
 * Returns true if trusting `candidatePath` would trust `$HOME`, `/`, or any ancestor directory of `$HOME`.
 * Uses realpath resolution so symlinks to `$HOME` or `/` are also rejected.
 */
export function wouldTrustAHome(candidatePath: string, homeDir = os.homedir()): boolean {
  const trimmed = candidatePath?.trim();
  if (!trimmed) return true;
  const resolvedCandidate = path.resolve(trimmed);
  const realCandidate = resolveWithDeepestRealpath(trimmed);
  const resolvedHome = path.resolve(homeDir);
  const realHome = resolveWithDeepestRealpath(homeDir);

  const rootOf = (p: string) => path.parse(p).root;
  if (resolvedCandidate === rootOf(resolvedCandidate) || realCandidate === rootOf(realCandidate)) return true;
  if (isSameOrAncestor(resolvedCandidate, resolvedHome)) return true;
  if (isSameOrAncestor(realCandidate, realHome)) return true;
  if (isSameOrAncestor(realCandidate, resolvedHome)) return true;
  if (isSameOrAncestor(resolvedCandidate, realHome)) return true;
  return false;
}

function writeAtomic(filePath: string, content: string): void {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fsSync.writeFileSync(tmp, content, 'utf8');
  fsSync.renameSync(tmp, filePath);
}

function readJsonObj(filePath: string): { exists: boolean; data: Record<string, unknown> } | null {
  if (!fsSync.existsSync(filePath)) return { exists: false, data: {} };
  try {
    const parsed = JSON.parse(fsSync.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { exists: true, data: parsed as Record<string, unknown> };
  } catch {
    return null;
  }
}

export class TrustOwnershipLedger {
  constructor(readonly filePath: string) {}

  readAll(): TrustLedgerEntry[] {
    if (!fsSync.existsSync(this.filePath)) return [];
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.filePath, 'utf8')) as { entries?: unknown };
      if (!Array.isArray(raw?.entries)) return [];
      return raw.entries.filter(
        (e): e is TrustLedgerEntry =>
          Boolean(e) &&
          typeof (e as TrustLedgerEntry).configPath === 'string' &&
          typeof (e as TrustLedgerEntry).projectPath === 'string' &&
          typeof (e as TrustLedgerEntry).writtenBytes === 'string',
      );
    } catch {
      return [];
    }
  }

  private writeAll(entries: TrustLedgerEntry[]): void {
    writeAtomic(this.filePath, `${JSON.stringify({ entries }, null, 2)}\n`);
  }

  list(projectPath?: string): TrustLedgerEntry[] {
    const all = this.readAll();
    if (!projectPath) return all;
    const norm = resolveWithDeepestRealpath(projectPath);
    return all.filter((e) => e.projectPath === norm || e.projectPath === path.resolve(projectPath));
  }

  record(entry: TrustLedgerEntry): void {
    const all = this.readAll().filter(
      (e) => !(e.vendor === entry.vendor && e.configPath === entry.configPath && e.projectPath === entry.projectPath),
    );
    all.push(entry);
    this.writeAll(all);
  }

  remove(predicate: (e: TrustLedgerEntry) => boolean): number {
    const all = this.readAll();
    const kept = all.filter((e) => !predicate(e));
    if (kept.length !== all.length) this.writeAll(kept);
    return all.length - kept.length;
  }
}

function defaultLedgerPath(homeDir: string): string {
  return path.join(homeDir, '.ax-devstudio', 'trust-ownership-ledger.json');
}

const CLAUDE_TRUST_ENTRY = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
const CURSOR_SENTINEL_BYTES = '{"trusted":true,"managedBy":"ax-devstudio"}\n';

function applyVendorTrust(
  vendor: TrustVendor,
  projectPath: string,
  homeDir: string,
): { applied: true; entry: TrustLedgerEntry } | { applied: false; reason: string } {
  const nowIso = new Date().toISOString();

  if (vendor === 'claude') {
    const configPath = path.join(homeDir, '.claude.json');
    const loaded = readJsonObj(configPath);
    if (!loaded) return { applied: false, reason: 'unparseable_config' };
    const projects =
      loaded.data.projects && typeof loaded.data.projects === 'object' && !Array.isArray(loaded.data.projects)
        ? (loaded.data.projects as Record<string, unknown>)
        : {};
    if (Object.prototype.hasOwnProperty.call(projects, projectPath)) {
      return { applied: false, reason: 'already_present' };
    }
    const nextProjects = { ...projects, [projectPath]: { ...CLAUDE_TRUST_ENTRY } };
    const writtenBytes = JSON.stringify(CLAUDE_TRUST_ENTRY);
    writeAtomic(configPath, `${JSON.stringify({ ...loaded.data, projects: nextProjects }, null, 2)}\n`);
    return {
      applied: true,
      entry: { vendor, configPath, projectPath, writtenBytes, createdFile: !loaded.exists, writtenAt: nowIso },
    };
  }

  if (vendor === 'codex') {
    const configPath = path.join(homeDir, '.codex', 'config.toml');
    const exists = fsSync.existsSync(configPath);
    const current = exists ? fsSync.readFileSync(configPath, 'utf8') : '';
    const header = `[projects.${JSON.stringify(projectPath)}]`;
    if (current.includes(header)) return { applied: false, reason: 'already_present' };
    const prefix = current.length === 0 ? '' : current.endsWith('\n') ? '\n' : '\n\n';
    const writtenBytes = `${prefix}${header}\ntrust_level = "trusted"\n`;
    writeAtomic(configPath, `${current}${writtenBytes}`);
    return {
      applied: true,
      entry: { vendor, configPath, projectPath, writtenBytes, createdFile: !exists, writtenAt: nowIso },
    };
  }

  if (vendor === 'agy' || vendor === 'gemini') {
    const dirName = vendor === 'agy' ? '.agy' : '.gemini';
    const configPath = path.join(homeDir, dirName, 'trustedFolders.json');
    const loaded = readJsonObj(configPath);
    if (!loaded) return { applied: false, reason: 'unparseable_config' };
    if (Object.prototype.hasOwnProperty.call(loaded.data, projectPath)) {
      return { applied: false, reason: 'already_present' };
    }
    const value = 'TRUST_FOLDER';
    const writtenBytes = JSON.stringify(value);
    writeAtomic(configPath, `${JSON.stringify({ ...loaded.data, [projectPath]: value }, null, 2)}\n`);
    return {
      applied: true,
      entry: { vendor, configPath, projectPath, writtenBytes, createdFile: !loaded.exists, writtenAt: nowIso },
    };
  }

  // cursor: .workspace-trusted sentinel inside the worktree
  const configPath = path.join(projectPath, '.workspace-trusted');
  if (fsSync.existsSync(configPath)) return { applied: false, reason: 'already_present' };
  writeAtomic(configPath, CURSOR_SENTINEL_BYTES);
  return {
    applied: true,
    entry: { vendor: 'cursor', configPath, projectPath, writtenBytes: CURSOR_SENTINEL_BYTES, createdFile: true, writtenAt: nowIso },
  };
}

function revokeVendorEntry(entry: TrustLedgerEntry): { revoked: true } | { revoked: false; reason: string } {
  if (!fsSync.existsSync(entry.configPath)) return { revoked: false, reason: 'missing_file' };

  if (entry.vendor === 'claude') {
    const loaded = readJsonObj(entry.configPath);
    if (!loaded) return { revoked: false, reason: 'unparseable_config' };
    const projects =
      loaded.data.projects && typeof loaded.data.projects === 'object' && !Array.isArray(loaded.data.projects)
        ? (loaded.data.projects as Record<string, unknown>)
        : null;
    if (!projects || !Object.prototype.hasOwnProperty.call(projects, entry.projectPath)) {
      return { revoked: false, reason: 'not_found' };
    }
    if (JSON.stringify(projects[entry.projectPath]) !== entry.writtenBytes) {
      return { revoked: false, reason: 'modified_externally' };
    }
    const nextProjects = { ...projects };
    delete nextProjects[entry.projectPath];
    writeAtomic(entry.configPath, `${JSON.stringify({ ...loaded.data, projects: nextProjects }, null, 2)}\n`);
    return { revoked: true };
  }

  if (entry.vendor === 'codex') {
    const current = fsSync.readFileSync(entry.configPath, 'utf8');
    const idx = current.indexOf(entry.writtenBytes);
    if (idx < 0) return { revoked: false, reason: 'modified_externally' };
    const next = `${current.slice(0, idx)}${current.slice(idx + entry.writtenBytes.length)}`;
    writeAtomic(entry.configPath, next);
    return { revoked: true };
  }

  if (entry.vendor === 'agy' || entry.vendor === 'gemini') {
    const loaded = readJsonObj(entry.configPath);
    if (!loaded) return { revoked: false, reason: 'unparseable_config' };
    if (!Object.prototype.hasOwnProperty.call(loaded.data, entry.projectPath)) {
      return { revoked: false, reason: 'not_found' };
    }
    if (JSON.stringify(loaded.data[entry.projectPath]) !== entry.writtenBytes) {
      return { revoked: false, reason: 'modified_externally' };
    }
    const next = { ...loaded.data };
    delete next[entry.projectPath];
    writeAtomic(entry.configPath, `${JSON.stringify(next, null, 2)}\n`);
    return { revoked: true };
  }

  // cursor
  const current = fsSync.readFileSync(entry.configPath, 'utf8');
  if (current !== entry.writtenBytes) return { revoked: false, reason: 'modified_externally' };
  fsSync.unlinkSync(entry.configPath);
  return { revoked: true };
}

/** Pre-seeds workspace trust for a newly created worktree, recording byte-exact ownership in the ledger. */
export function preseedWorkspaceTrust(worktreePath: string, opts: PreseedWorkspaceTrustOpts = {}): PreseedTrustResult {
  const homeDir = opts.homeDir ?? os.homedir();
  if (wouldTrustAHome(worktreePath, homeDir)) {
    return { ok: false, blocked: true, reason: 'would_trust_home', projectPath: worktreePath, applied: [], skipped: [] };
  }
  const projectPath = resolveWithDeepestRealpath(worktreePath);
  const ledger = new TrustOwnershipLedger(opts.ledgerPath ?? defaultLedgerPath(homeDir));
  const vendors = opts.vendors ?? ALL_TRUST_VENDORS;
  const applied: TrustVendor[] = [];
  const skipped: Array<{ vendor: TrustVendor; reason: string }> = [];

  for (const vendor of vendors) {
    const res = applyVendorTrust(vendor, projectPath, homeDir);
    if (res.applied) {
      ledger.record(res.entry);
      applied.push(vendor);
    } else {
      skipped.push({ vendor, reason: res.reason });
    }
  }
  return { ok: true, projectPath, applied, skipped };
}

/** Surgically revokes ONLY untouched trust entries recorded in the ownership ledger for `worktreePath`. */
export function revokeOwnedWorkspaceTrust(worktreePath: string, opts: RevokeWorkspaceTrustOpts = {}): RevokeTrustResult {
  const homeDir = opts.homeDir ?? os.homedir();
  const projectPath = resolveWithDeepestRealpath(worktreePath);
  const ledger = new TrustOwnershipLedger(opts.ledgerPath ?? defaultLedgerPath(homeDir));
  const entries = ledger.list(projectPath);
  const revoked: TrustVendor[] = [];
  const skipped: Array<{ vendor: TrustVendor; reason: string }> = [];

  for (const entry of entries) {
    const res = revokeVendorEntry(entry);
    if (res.revoked) {
      revoked.push(entry.vendor);
      ledger.remove((e) => e.vendor === entry.vendor && e.configPath === entry.configPath && e.projectPath === entry.projectPath);
    } else {
      skipped.push({ vendor: entry.vendor, reason: res.reason });
    }
  }
  return { projectPath, revoked, skipped };
}
