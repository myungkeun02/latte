/**
 * Managed `~/.ssh/authorized_keys` store for one Mac (server or devnode).
 * Strictly validates `ssh-ed25519` public keys and `ax-<device>` comments, refuses symlinks,
 * writes atomically with 0700/0600 modes, and only lists/removes keys that AX itself added.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const SSH_KEY_COMMENT_RE = /^ax-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
export const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const ED25519_BASE64_RE = /^[A-Za-z0-9+/]{64,72}={0,2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ED25519_PREFIX = 'ssh-ed25519';
const ED25519_BLOB_BYTES = 4 + ED25519_PREFIX.length + 4 + 32; // 51

export interface ParsedSshEd25519Key {
  type: 'ssh-ed25519';
  keyBase64: string;
  comment: string;
  fingerprint: string;
  line: string;
}

export interface ManagedSshKey {
  fingerprint: string;
  comment: string;
  addedAt: string;
}

interface StoredManagedKey extends ManagedSshKey {
  keyBase64: string;
}

export interface SshKeyAddResult {
  status: 'added' | 'already_present';
  added: boolean;
  fingerprint: string;
  comment: string;
}

export interface SshKeyRemoveResult {
  status: 'removed' | 'not_managed';
  removed: boolean;
  fingerprint: string;
}

function keyError(status: number, code: string, easy: string): Error {
  return Object.assign(new Error(code), { status, code, easy });
}

/** Validates an explicit key comment (`ax-<device>`, ASCII identifier chars only). */
export function validateSshKeyComment(raw: unknown): string {
  if (typeof raw !== 'string') throw keyError(400, 'invalid_comment', '키 이름은 ax-로 시작하는 영문·숫자·-·_·. 만 쓸 수 있어요.');
  const comment = raw.trim();
  if (!SSH_KEY_COMMENT_RE.test(comment)) {
    throw keyError(400, 'invalid_comment', '키 이름은 ax-로 시작하는 영문·숫자·-·_·. 만 쓸 수 있어요.');
  }
  return comment;
}

/** Converts a free-text device label into a safe `ax-<slug>` comment. */
export function commentFromDeviceName(deviceName: string, fallback = 'device'): string {
  const trimmed = deviceName.trim();
  if (SSH_KEY_COMMENT_RE.test(trimmed)) return trimmed;
  const withoutPrefix = trimmed.replace(/^ax-/i, '');
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 56);
  const safeFallback = fallback.toLowerCase().replace(/[^a-z0-9._-]+/g, '').replace(/^[^a-z0-9]+/, '') || 'device';
  const base = slug && /^[a-z0-9]/.test(slug) ? slug : safeFallback;
  return validateSshKeyComment(`ax-${base.slice(0, 56)}`);
}

/** SHA256 fingerprint matching `ssh-keygen -lf` (`SHA256:...`). */
export function sshKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Strictly validates a single-line OpenSSH `ssh-ed25519` public key.
 * Rejects private keys, non-ed25519 algorithms, authorized_keys options, newlines/control chars,
 * non-canonical base64, and malformed wire blobs.
 */
export function parseSshEd25519PublicKey(rawLine: unknown, explicitComment?: unknown): ParsedSshEd25519Key {
  if (typeof rawLine !== 'string') throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키 한 줄만 넣을 수 있어요.');
  if (rawLine.length === 0 || rawLine.length > 512 || CONTROL_CHAR_RE.test(rawLine)) {
    throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키 한 줄만 넣을 수 있어요.');
  }
  const trimmed = rawLine.trim();
  const parts = trimmed.split(/[ \t]+/);
  if (parts.length < 2 || parts.length > 3) {
    throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키 형식이 맞지 않아요.');
  }
  const [type, keyBase64, inlineComment] = parts;
  if (type !== ED25519_PREFIX || !keyBase64 || !ED25519_BASE64_RE.test(keyBase64)) {
    throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키만 지원해요.');
  }
  const blob = Buffer.from(keyBase64, 'base64');
  if (blob.length !== ED25519_BLOB_BYTES || blob.toString('base64') !== keyBase64) {
    throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키 데이터가 올바르지 않아요.');
  }
  const typeLen = blob.readUInt32BE(0);
  const wireType = blob.subarray(4, 4 + ED25519_PREFIX.length).toString('ascii');
  const keyLen = blob.readUInt32BE(4 + ED25519_PREFIX.length);
  const rawKey = blob.subarray(4 + ED25519_PREFIX.length + 4);
  if (typeLen !== ED25519_PREFIX.length || wireType !== ED25519_PREFIX || keyLen !== 32 || rawKey.every((b) => b === 0)) {
    throw keyError(400, 'invalid_public_key', 'ssh-ed25519 공개키 데이터가 올바르지 않아요.');
  }
  const comment = explicitComment !== undefined && explicitComment !== ''
    ? validateSshKeyComment(explicitComment)
    : validateSshKeyComment(inlineComment);
  const fingerprint = sshKeyFingerprint(blob);
  return {
    type: ED25519_PREFIX,
    keyBase64,
    comment,
    fingerprint,
    line: `${ED25519_PREFIX} ${keyBase64} ${comment}`,
  };
}

/**
 * Extracts the base64 blob + comment from an `ssh-ed25519` line in authorized_keys.
 * When `includeOptions` is true, also recognizes lines with leading SSH options
 * (e.g. `from="10.0.0.0/8",command="echo hi" ssh-ed25519 <b64> comment`) so `add()` never
 * silently bypasses an owner's existing key restrictions by appending an unrestricted duplicate.
 */
function parseAuthorizedEd25519Line(line: string, includeOptions = false): { keyBase64: string; comment?: string; hasOptions: boolean } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (!includeOptions) {
    const parts = trimmed.split(/[ \t]+/);
    if (parts.length < 2 || parts[0] !== ED25519_PREFIX) return null;
    const keyBase64 = parts[1];
    if (!keyBase64 || !ED25519_BASE64_RE.test(keyBase64)) return null;
    return { keyBase64, ...(parts[2] ? { comment: parts.slice(2).join(' ') } : {}), hasOptions: false };
  }
  // Tokenize respecting double-quoted SSH option values (which may contain spaces or escaped quotes).
  let i = 0;
  const n = trimmed.length;
  const skipWs = () => { while (i < n && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++; };
  const readToken = (): string => {
    const start = i;
    let inQuotes = false;
    while (i < n) {
      const ch = trimmed[i]!;
      if (ch === '\\' && inQuotes && i + 1 < n) { i += 2; continue; }
      if (ch === '"') { inQuotes = !inQuotes; i++; continue; }
      if (!inQuotes && (ch === ' ' || ch === '\t')) break;
      i++;
    }
    return trimmed.slice(start, i);
  };
  const first = readToken();
  let hasOptions = false;
  let typeTok = first;
  if (first !== ED25519_PREFIX) {
    hasOptions = true;
    skipWs();
    typeTok = readToken();
  }
  if (typeTok !== ED25519_PREFIX) return null;
  skipWs();
  const keyBase64 = readToken();
  if (!keyBase64 || !ED25519_BASE64_RE.test(keyBase64)) return null;
  skipWs();
  const rest = trimmed.slice(i).trim();
  return { keyBase64, ...(rest ? { comment: rest } : {}), hasOptions };
}

async function atomicWriteFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
    await fs.chmod(tmp, mode);
    await fs.rename(tmp, filePath);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export class SshAuthorizedKeysStore {
  private readonly sshDir: string;
  private readonly authorizedKeysPath: string;
  private readonly managedPath: string;
  private readonly now: () => Date;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: { userHome: string; axHome: string; now?: () => Date }) {
    const resolvedHome = path.resolve(opts.userHome);
    const resolvedAxHome = path.resolve(opts.axHome);
    this.sshDir = path.join(resolvedHome, '.ssh');
    this.authorizedKeysPath = path.join(this.sshDir, 'authorized_keys');
    this.managedPath = path.join(resolvedAxHome, 'ssh-keys-managed.json');
    this.now = opts.now ?? (() => new Date());
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Refuses symlinks or special files so this store can never be redirected to an arbitrary file. */
  private async checkPaths(): Promise<void> {
    try {
      const st = await fs.lstat(this.sshDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw keyError(400, 'invalid_ssh_dir', '~/.ssh 경로가 올바른 폴더가 아니에요.');
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
    }
    try {
      const st = await fs.lstat(this.authorizedKeysPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw keyError(400, 'invalid_authorized_keys', '~/.ssh/authorized_keys 파일 형식이 안전하지 않아요.');
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
    }
  }

  private async readAuthorizedKeys(): Promise<string> {
    await this.checkPaths();
    try {
      return await fs.readFile(this.authorizedKeysPath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
      throw e;
    }
  }

  private async readManaged(): Promise<StoredManagedKey[]> {
    let text: string;
    try {
      text = await fs.readFile(this.managedPath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw keyError(500, 'managed_store_error', '관리 열쇠 목록을 읽지 못했어요.');
    }
    let raw: { keys?: unknown };
    try {
      raw = JSON.parse(text) as { keys?: unknown };
    } catch {
      throw keyError(500, 'managed_store_error', '관리 열쇠 목록 파일이 손상됐어요.');
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.keys)) {
      throw keyError(500, 'managed_store_error', '관리 열쇠 목록 파일 형식이 올바르지 않아요.');
    }
    return raw.keys.filter((k): k is StoredManagedKey =>
      Boolean(k && typeof k === 'object')
      && typeof (k as StoredManagedKey).fingerprint === 'string'
      && SSH_FINGERPRINT_RE.test((k as StoredManagedKey).fingerprint)
      && typeof (k as StoredManagedKey).keyBase64 === 'string'
      && typeof (k as StoredManagedKey).comment === 'string'
      && typeof (k as StoredManagedKey).addedAt === 'string',
    );
  }

  private async writeManaged(keys: StoredManagedKey[]): Promise<void> {
    await fs.mkdir(path.dirname(this.managedPath), { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.managedPath, `${JSON.stringify({ v: 1, keys }, null, 2)}\n`, 0o600);
  }

  async list(): Promise<ManagedSshKey[]> {
    return this.withLock(async () => {
      const [managed, content] = await Promise.all([this.readManaged(), this.readAuthorizedKeys()]);
      if (!managed.length) return [];
      const present = new Set<string>();
      for (const line of content.split(/\r?\n/)) {
        const p = parseAuthorizedEd25519Line(line, true);
        if (p) present.add(p.keyBase64);
      }
      return managed
        .filter((k) => present.has(k.keyBase64))
        .map(({ fingerprint, comment, addedAt }) => ({ fingerprint, comment, addedAt }))
        .sort((a, b) => b.addedAt.localeCompare(a.addedAt));
    });
  }

  async add(opts: { publicKey: unknown; comment?: unknown }): Promise<SshKeyAddResult> {
    const parsed = parseSshEd25519PublicKey(opts.publicKey, opts.comment);
    return this.withLock(async () => {
      const content = await this.readAuthorizedKeys();
      for (const line of content.split(/\r?\n/)) {
        const existing = parseAuthorizedEd25519Line(line, true);
        if (existing && existing.keyBase64 === parsed.keyBase64) {
          return {
            status: 'already_present',
            added: false,
            fingerprint: parsed.fingerprint,
            comment: existing.comment ?? parsed.comment,
          };
        }
      }
      // Read managed store BEFORE mutating authorized_keys so a corrupt store never drops tracking.
      const managed = await this.readManaged();
      const existedBefore = await fs.lstat(this.authorizedKeysPath).then(() => true, () => false);
      await fs.mkdir(this.sshDir, { recursive: true, mode: 0o700 });
      await this.checkPaths();
      await fs.chmod(this.sshDir, 0o700).catch(() => undefined);
      const prefix = content.length === 0 ? '' : content.endsWith('\n') ? content : `${content}\n`;
      const next = [
        ...managed.filter((k) => k.fingerprint !== parsed.fingerprint && k.keyBase64 !== parsed.keyBase64),
        { fingerprint: parsed.fingerprint, keyBase64: parsed.keyBase64, comment: parsed.comment, addedAt: this.now().toISOString() },
      ];
      await atomicWriteFile(this.authorizedKeysPath, `${prefix}${parsed.line}\n`, 0o600);
      try {
        await this.writeManaged(next);
      } catch (e) {
        // Best-effort rollback: remove only the line we just appended (or unlink if the file was newly created).
        try {
          if (!existedBefore) {
            await fs.rm(this.authorizedKeysPath, { force: true });
          } else {
            const current = await this.readAuthorizedKeys();
            const lines = current.endsWith('\n') ? current.slice(0, -1).split('\n') : current.split('\n');
            const reverted = lines.filter((line) => line !== parsed.line);
            await atomicWriteFile(this.authorizedKeysPath, reverted.length ? `${reverted.join('\n')}\n` : '', 0o600);
          }
        } catch { /* ignore rollback error */ }
        throw e;
      }
      return {
        status: 'added',
        added: true,
        fingerprint: parsed.fingerprint,
        comment: parsed.comment,
      };
    });
  }

  async remove(opts: { fingerprint: unknown }): Promise<SshKeyRemoveResult> {
    if (typeof opts.fingerprint !== 'string' || !SSH_FINGERPRINT_RE.test(opts.fingerprint.trim())) {
      throw keyError(400, 'invalid_fingerprint', '지문 형식이 맞지 않아요.');
    }
    const fingerprint = opts.fingerprint.trim();
    return this.withLock(async () => {
      const managed = await this.readManaged();
      const target = managed.find((k) => k.fingerprint === fingerprint);
      if (!target) {
        return { status: 'not_managed', removed: false, fingerprint };
      }
      const content = await this.readAuthorizedKeys();
      if (content.length > 0) {
        const hadTrailingNewline = content.endsWith('\n');
        const lines = content.split('\n');
        if (hadTrailingNewline && lines.at(-1) === '') lines.pop();
        const kept = lines.filter((line) => {
          const parsed = parseAuthorizedEd25519Line(line, true);
          return !(parsed && parsed.keyBase64 === target.keyBase64);
        });
        if (kept.length !== lines.length) {
          const nextContent = kept.length ? `${kept.join('\n')}\n` : '';
          await atomicWriteFile(this.authorizedKeysPath, nextContent, 0o600);
        }
      }
      await this.writeManaged(managed.filter((k) => k.fingerprint !== fingerprint));
      return { status: 'removed', removed: true, fingerprint };
    });
  }
}
