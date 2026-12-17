/**
 * Chat ↔ terminal continuity helpers: computes shell-safe interactive CLI resume/attach commands for any Dev Studio
 * session (local or remote over SSH). Used by `LocalDevService.detail()` (so Mac/iPad apps can hand off cleanly) and
 * by `ax dev attach` CLI (`src/cli/dev-cmd.ts`).
 */
import type { DevSessionAttachInfo, DevSessionSource, Vendor } from './types.js';
import { DEV_VENDORS, resolveDevModel } from './types.js';

const CLI_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// Allows `user@host`, `host`, IPv4, and bare IPv6 addresses while rejecting leading `-`, empty user/host, or multiple `@`.
const SSH_HOSTNAME_RE = /^(?:[A-Za-z0-9._-]{1,64}@)?(?:[A-Za-z0-9][A-Za-z0-9._-]{0,252}|[0-9a-fA-F:]{2,64})$/;
const VALID_VENDORS = new Set<string>(['claude', 'codex', 'agy']);
const REMOTE_PATH_EXPORT = 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"';

/** POSIX single-quote escaping: strips control chars and wraps in single quotes safe for sh/bash/zsh. */
export function shellQuote(s: string): string {
  const clean = s.replace(/[\x00-\x1f\x7f]/g, '');
  return `'${clean.replace(/'/g, `'\\''`)}'`;
}

/** Strictly validates a vendor identifier (never lets unknown strings fall through to a wrong CLI). */
export function safeVendor(v: unknown): Vendor | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim().toLowerCase();
  return VALID_VENDORS.has(trimmed) ? (trimmed as Vendor) : undefined;
}

/** Validates a provider CLI session ID before placing it in argv or a shell command. */
export function safeCliSessionId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const trimmed = id.trim();
  if (!trimmed || trimmed.startsWith('-') || !CLI_SESSION_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Validates an SSH target (`user@host`, host alias, IPv4, or bare IPv6) against option injection. */
export function safeSshTarget(target: string | undefined): string | undefined {
  if (!target) return undefined;
  // Strip optional brackets around IPv6 addresses (`[fd7a::1]` or `user@[fd7a::1]`) while keeping `user@host` intact.
  const stripped = target.trim().replace(/^((?:[^@]+@)?)\[([^\]]+)\]$/, '$1$2');
  if (!stripped || stripped.startsWith('-') || stripped.includes('@@') || !SSH_HOSTNAME_RE.test(stripped)) return undefined;
  const atIdx = stripped.indexOf('@');
  if (atIdx !== -1) {
    const user = stripped.slice(0, atIdx);
    const host = stripped.slice(atIdx + 1);
    if (!user || user.startsWith('-') || !host || host.startsWith('-')) return undefined;
  }
  return stripped;
}

export function vendorForSession(source: DevSessionSource | undefined, model: string | undefined, preferred?: Vendor): Vendor {
  if (preferred) return preferred;
  // Prefer an explicit active model vendor over original source so switched external sessions report their active vendor.
  if (model) {
    const prefix = model.trim().toLowerCase().split(':', 1)[0] ?? '';
    if (DEV_VENDORS.includes(prefix as Vendor)) return prefix as Vendor;
  }
  if (source === 'codex') return 'codex';
  if (source === 'antigravity') return 'agy';
  if (source === 'claude-code') return 'claude';
  return resolveDevModel(model).vendor;
}

/** Strips a `<host>/` global-id prefix (e.g. `node1/codex:thr_1` → `codex:thr_1`). */
export function localSessionIdOf(sessionId: string): string {
  const slash = sessionId.indexOf('/');
  return slash > 0 ? sessionId.slice(slash + 1) : sessionId;
}

/** Extracts the raw CLI session ID from an external session ID like `claude:abc` or `node1/codex:xyz`. */
export function externalCliIdForVendor(sessionId: string | undefined, externalId: string | undefined, vendor: Vendor): string | undefined {
  if (!safeVendor(vendor)) return undefined;
  const prefix = vendor === 'claude' ? 'claude:' : vendor === 'codex' ? 'codex:' : 'agy:';
  const localId = sessionId ? localSessionIdOf(sessionId) : undefined;
  if (externalId) {
    // Only trust externalId if sessionId matches this vendor (or has no conflicting vendor prefix).
    if (!localId || localId.startsWith(prefix) || localId.startsWith('studio:')) {
      return safeCliSessionId(externalId);
    }
  }
  if (localId?.startsWith(prefix)) {
    return safeCliSessionId(localId.slice(prefix.length));
  }
  return undefined;
}

export interface AttachCommandSpec {
  bin: string;
  args: string[];
  command: string;
}

/** Builds the interactive CLI binary, argv, and shell display command (never uses permission-bypass flags). */
export function buildInteractiveCliCommand(
  vendor: Vendor,
  cliSessionId: string | undefined,
  opts: { forkSession?: boolean } = {},
): AttachCommandSpec {
  const safeId = safeCliSessionId(cliSessionId);
  if (vendor === 'claude') {
    const args: string[] = [];
    if (safeId) {
      args.push('--resume', safeId);
      if (opts.forkSession) args.push('--fork-session');
    }
    const command = safeId
      ? `claude --resume ${shellQuote(safeId)}${opts.forkSession ? ' --fork-session' : ''}`
      : 'claude';
    return { bin: 'claude', args, command };
  }
  if (vendor === 'codex') {
    const args = safeId ? ['resume', safeId] : [];
    return { bin: 'codex', args, command: safeId ? `codex resume ${shellQuote(safeId)}` : 'codex' };
  }
  if (vendor === 'agy') {
    const args = safeId ? ['--conversation', safeId] : [];
    return { bin: 'agy', args, command: safeId ? `agy --conversation ${shellQuote(safeId)}` : 'agy' };
  }
  throw new Error(`터미널 연결을 지원하지 않는 CLI vendor예요: ${vendor}`);
}

export interface BuildAttachInput {
  sessionId: string;
  source?: DevSessionSource;
  model?: string;
  repoPath: string;
  externalId?: string;
  resume?: Partial<Record<Vendor, string>>;
  preferredVendor?: Vendor;
  /** True when `clearContext` reset the conversation (must not fall back to pre-clear externalId). */
  cleared?: boolean;
  forkSession?: boolean;
}

/** Computes canonical interactive CLI attach metadata for a Dev Studio session (undefined for API/non-attachable vendors). */
export function buildAttachInfo(input: BuildAttachInput): DevSessionAttachInfo | undefined {
  const cwd = input.repoPath.trim();
  if (!cwd) return undefined;
  const vendor = vendorForSession(input.source, input.model, input.preferredVendor);
  if (!safeVendor(vendor)) return undefined;
  const fromOverlay = safeCliSessionId(input.resume?.[vendor]);
  const fromExternal = input.cleared ? undefined : externalCliIdForVendor(input.sessionId, input.externalId, vendor);
  const cliSessionId = fromOverlay ?? fromExternal;
  const spec = buildInteractiveCliCommand(vendor, cliSessionId, { ...(input.forkSession ? { forkSession: true } : {}) });
  return {
    cwd,
    vendor,
    ...(cliSessionId ? { cliSessionId } : {}),
    command: spec.command,
    resumable: Boolean(cliSessionId),
  };
}

/**
 * Builds a one-line shell command from structured `(cwd, vendor, cliSessionId)` — never executes an unvalidated raw command string.
 * When `includeRemotePath` is true (for non-login SSH shells), prepends Homebrew / `~/.local/bin` to `PATH`.
 */
export function buildShellAttachCommand(
  info: Pick<DevSessionAttachInfo, 'cwd' | 'vendor' | 'cliSessionId'>,
  opts: { shellOnly?: boolean; forkSession?: boolean; includeRemotePath?: boolean } = {},
): string {
  const cd = `cd ${shellQuote(info.cwd)}`;
  const prefix = opts.includeRemotePath ? `${REMOTE_PATH_EXPORT} && ` : '';
  if (opts.shellOnly) return `${prefix}${cd} && exec "\${SHELL:-/bin/zsh}" -l`;
  const vendor = safeVendor(info.vendor);
  if (!vendor) throw new Error(`지원하지 않는 CLI vendor예요: ${String(info.vendor)}`);
  const spec = buildInteractiveCliCommand(vendor, info.cliSessionId, { ...(opts.forkSession ? { forkSession: true } : {}) });
  return `${prefix}${cd} && ${spec.command}`;
}

/** Builds safe `ssh` argv for attaching to a session on a remote Mac (`ssh -t -- <target> <cmd>`). */
export function buildSshAttachArgs(
  sshTarget: string,
  info: Pick<DevSessionAttachInfo, 'cwd' | 'vendor' | 'cliSessionId'>,
  opts: { shellOnly?: boolean; forkSession?: boolean } = {},
): string[] {
  const target = safeSshTarget(sshTarget);
  if (!target) throw new Error(`유효하지 않은 SSH 호스트예요: ${sshTarget}`);
  return ['-t', '--', target, buildShellAttachCommand(info, { ...opts, includeRemotePath: true })];
}
