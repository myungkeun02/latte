/**
 * Dev Studio attachments (`POST dev/attach`, `GET dev/attach/<id>`): images / PDFs / text the owner hands to a coding
 * agent. Stored under <axHome>/dev-studio/attach/<random id>.<ext> (0600) with a small JSON sidecar, ≤ 12 MB each,
 * pruned after 7 days. The agent gets the absolute file path (claude/agy) or `-i <file>` (codex).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_ATTACH_BYTES = 12 * 1024 * 1024;
const KEEP_MS = 7 * 86_400_000;
export const ATTACH_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;

const EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic',
  'image/heif': '.heif', 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
  'text/csv': '.csv', 'text/html': '.html',
};

export function attachAllowed(contentType: string): boolean {
  return contentType in EXT || /^text\/[\w.+-]+$/.test(contentType);
}

export interface AttachMeta { id: string; name: string; contentType: string; size: number; createdAt: string; file: string }

export class AttachStore {
  readonly dir: string;
  constructor(axHome: string, private readonly now: () => Date = () => new Date()) {
    this.dir = path.join(axHome, 'dev-studio', 'attach');
  }

  async put(bytes: Buffer, contentType: string, name: string): Promise<{ id: string; url: string; name: string }> {
    if (!bytes.length) throw Object.assign(new Error('empty'), { status: 400, code: 'shape' });
    if (bytes.length > MAX_ATTACH_BYTES) throw Object.assign(new Error('too_large'), { status: 413, code: 'too_large' });
    if (!attachAllowed(contentType)) throw Object.assign(new Error('type'), { status: 415, code: 'unsupported_type' });
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    void this.prune().catch(() => undefined);
    const id = randomBytes(12).toString('base64url');
    const file = `${id}${EXT[contentType] ?? '.txt'}`;
    const cleanName = name.replace(/[/\\]/g, '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120) || file;
    await fs.writeFile(path.join(this.dir, file), bytes, { mode: 0o600 });
    const meta: AttachMeta = { id, name: cleanName, contentType, size: bytes.length, createdAt: this.now().toISOString(), file };
    await fs.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
    return { id, url: `dev/attach/${id}`, name: cleanName };
  }

  async meta(id: string): Promise<AttachMeta | undefined> {
    if (!ATTACH_ID_RE.test(id)) return undefined;
    try {
      const m = JSON.parse(await fs.readFile(path.join(this.dir, `${id}.json`), 'utf8')) as AttachMeta;
      return m && m.id === id && typeof m.file === 'string' && !m.file.includes('/') ? m : undefined;
    } catch {
      return undefined;
    }
  }

  async get(id: string): Promise<{ bytes: Buffer; contentType: string; name: string } | undefined> {
    const m = await this.meta(id);
    if (!m) return undefined;
    try {
      return { bytes: await fs.readFile(path.join(this.dir, m.file)), contentType: m.contentType, name: m.name };
    } catch {
      return undefined;
    }
  }

  /** Absolute path of an attachment (for the CLI), undefined when unknown. */
  async pathOf(id: string): Promise<string | undefined> {
    const m = await this.meta(id);
    return m ? path.join(this.dir, m.file) : undefined;
  }

  async prune(): Promise<void> {
    const cutoff = this.now().getTime() - KEEP_MS;
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    for (const n of names) {
      const fp = path.join(this.dir, n);
      const st = await fs.stat(fp).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fs.rm(fp, { force: true }).catch(() => undefined);
    }
  }
}
