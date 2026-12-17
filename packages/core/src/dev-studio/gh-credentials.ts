/**
 * Per-session/per-project GitHub CLI credentials for Dev Studio PR lookups.
 *
 * Explicit per-project or per-session `ghUser` resolves `gh auth token --user <account>` and overlays
 * GH_TOKEN/GH_HOST onto child `gh` processes only; every other session falls back to the active `gh` login.
 * Token values are never logged or persisted.
 */
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_GH_ACCOUNT = 'default';
const GH_ACCOUNT_RE = /^[A-Za-z0-9-]{1,39}$/;

export interface GhCredentialSessionLike {
  id?: string;
  projectId?: string;
  repoPath?: string;
  repoRemote?: string;
  branch?: string;
  pr?: { url?: string };
  /** Optional explicit gh account override. */
  ghUser?: string;
}

export interface GhCredentialProjectLike {
  id?: string;
  name?: string;
  aliases?: readonly string[];
  folder?: string;
  repos?: readonly string[];
  primaryRepo?: string;
  botProjectId?: string;
  /** Optional explicit gh account override for this project's sessions. */
  ghUser?: string;
}

export interface GhCredentialContext {
  session?: GhCredentialSessionLike;
  project?: GhCredentialProjectLike;
  repoPath?: string;
  repoRemote?: string;
  repoSlug?: string;
  prUrls?: readonly string[];
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export interface GhCredential {
  /** Account label used for per-credential cache/backoff keys; never a token. */
  account: string;
  /** Environment overlay for child `gh` processes (empty for the default account). */
  env: Record<string, string | undefined>;
  /** True when a non-default account's token could not be resolved. */
  unavailable?: boolean;
}

export interface GhCredentialResolverOptions {
  /** Injected `gh auth token --user <account>` resolver (tests use fakes; never log its result). */
  tokenForAccount?: (account: string) => Promise<string | undefined> | string | undefined;
  now?: () => number;
  /** Token cache TTL (default 5 minutes). */
  tokenTtlMs?: number;
}

function cleanAccount(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return GH_ACCOUNT_RE.test(trimmed) ? trimmed : '';
}

/** Resolves the gh account for a session/project without touching tokens or the filesystem. */
export function resolveGhAccount(ctx: GhCredentialContext): string {
  const explicit = cleanAccount(ctx.project?.ghUser) || cleanAccount(ctx.session?.ghUser);
  if (explicit) return explicit;
  return DEFAULT_GH_ACCOUNT;
}

export function accountQualifiedKey(base: string, account: string): string {
  return account === DEFAULT_GH_ACCOUNT ? base : `${base}::gh:${account}`;
}

export function defaultGhBinary(): string {
  return ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((p) => fsSync.existsSync(p)) ?? 'gh';
}

/** Reads `gh auth token --user <account>` without ever logging the token. */
export async function defaultGhTokenForAccount(account: string): Promise<string | undefined> {
  try {
    const bin = defaultGhBinary();
    const { stdout } = await execFileAsync(bin, ['auth', 'token', '--user', account], {
      encoding: 'utf8',
      timeout: 3_000,
      maxBuffer: 64 * 1024,
    });
    const token = String(stdout ?? '').trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/** Merges a credential's env overlay over base env for a child `gh` process (removes undefined keys). */
export function ghChildEnv(base: NodeJS.ProcessEnv, overlay: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  if (!overlay) return out;
  for (const [k, v] of Object.entries(overlay)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

function unavailableCredential(account: string): GhCredential {
  return { account, env: {}, unavailable: true };
}

/**
 * Single helper: returns the gh environment a session's project/repo should use.
 * Default account keeps the process environment (empty overlay); explicit per-project/session `ghUser`
 * resolves `gh auth token --user <account>` and sets GH_TOKEN/GH_HOST for gh child processes only.
 */
export async function resolveGhEnv(ctx: GhCredentialContext, opts: GhCredentialResolverOptions = {}): Promise<GhCredential> {
  const account = resolveGhAccount(ctx);
  if (account === DEFAULT_GH_ACCOUNT) return { account, env: {} };
  const tokenFor = opts.tokenForAccount ?? defaultGhTokenForAccount;
  let token: string | undefined;
  try {
    token = (await tokenFor(account))?.trim() || undefined;
  } catch {
    token = undefined;
  }
  if (!token) return unavailableCredential(account);
  return {
    account,
    env: {
      GH_TOKEN: token,
      GH_HOST: 'github.com',
      GITHUB_TOKEN: undefined,
      GH_ENTERPRISE_TOKEN: undefined,
    },
  };
}

/** Caches resolved account tokens per account (TTL) while keeping account selection pure. */
export class GhCredentialStore {
  private readonly cache = new Map<string, { token?: string; at: number }>();

  constructor(private readonly opts: GhCredentialResolverOptions = {}) {}

  accountFor(ctx: GhCredentialContext): string {
    return resolveGhAccount(ctx);
  }

  async envFor(ctx: GhCredentialContext): Promise<GhCredential> {
    const account = resolveGhAccount(ctx);
    if (account === DEFAULT_GH_ACCOUNT) return { account, env: {} };
    const nowMs = (this.opts.now ?? Date.now)();
    const ttlMs = this.opts.tokenTtlMs ?? 5 * 60_000;
    const cached = this.cache.get(account);
    let token: string | undefined;
    if (cached && nowMs - cached.at < ttlMs) {
      token = cached.token;
    } else {
      const tokenFor = this.opts.tokenForAccount ?? defaultGhTokenForAccount;
      try {
        token = (await tokenFor(account))?.trim() || undefined;
      } catch {
        token = undefined;
      }
      this.cache.set(account, { token, at: nowMs });
    }
    if (!token) return unavailableCredential(account);
    return {
      account,
      env: {
        GH_TOKEN: token,
        GH_HOST: 'github.com',
        GITHUB_TOKEN: undefined,
        GH_ENTERPRISE_TOKEN: undefined,
      },
    };
  }
}
