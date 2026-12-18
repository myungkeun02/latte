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
  'image/heif': '.heif', 'image/tiff': '.tiff', 'image/bmp': '.bmp', 'image/svg+xml': '.svg',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
  'text/csv': '.csv', 'text/html': '.html', 'text/css': '.css', 'text/javascript': '.js', 'application/javascript': '.js',
  'application/typescript': '.ts', 'application/xml': '.xml', 'text/xml': '.xml', 'application/x-yaml': '.yaml', 'text/yaml': '.yaml',
  'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/gzip': '.gz', 'application/x-tar': '.tar',
  'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/rtf': '.rtf', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg',
};

const BLOCKED_BINARY_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.dmg', '.pkg', '.msi', '.app', '.bat', '.cmd', '.com', '.scr']);
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|tiff?|bmp|ico|avif)$/i;
const SAFE_EXT_RE = /^\.[a-z0-9]{1,12}$/;

export function isImageAttachment(contentType: string, name?: string): boolean {
  const ct = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ct === 'image/svg+xml') return false;
  if (ct.startsWith('image/')) return true;
  return typeof name === 'string' && IMAGE_EXT_RE.test(name.trim());
}

export function attachAllowed(contentType: string, name?: string): boolean {
  const ct = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ct in EXT || /^text\/[\w.+-]+$/.test(ct) || /^image\/[\w.+-]+$/.test(ct) || /^audio\/[\w.+-]+$/.test(ct) || /^video\/[\w.+-]+$/.test(ct)) {
    return true;
  }
  if (ct === 'application/octet-stream' || ct === 'binary/octet-stream' || ct === 'application/x-sh' || ct === 'application/toml' || ct === 'application/x-7z-compressed') {
    const ext = typeof name === 'string' ? path.extname(name.trim()).toLowerCase() : '';
    if (ext && BLOCKED_BINARY_EXT.has(ext)) return false;
    return true;
  }
  return false;
}

export interface AttachMeta { id: string; name: string; contentType: string; size: number; createdAt: string; file: string }

export class AttachStore {
  readonly dir: string;
  constructor(axHome: string, private readonly now: () => Date = () => new Date()) {
    this.dir = path.join(axHome, 'dev-studio', 'attach');
  }

  async put(bytes: Buffer, contentType: string, name: string): Promise<{ id: string; url: string; name: string; contentType: string; size: number }> {
    if (!bytes.length) throw Object.assign(new Error('empty'), { status: 400, code: 'shape' });
    if (bytes.length > MAX_ATTACH_BYTES) throw Object.assign(new Error('too_large'), { status: 413, code: 'too_large' });
    const normalizedType = contentType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    if (!attachAllowed(normalizedType, name)) throw Object.assign(new Error('type'), { status: 415, code: 'unsupported_type' });
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    void this.prune().catch(() => undefined);
    const id = randomBytes(12).toString('base64url');
    const cleanName = name.replace(/[/\\]/g, '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120) || `${id}${EXT[normalizedType] ?? '.bin'}`;
    const rawExt = path.extname(cleanName).toLowerCase();
    const ext = (rawExt && SAFE_EXT_RE.test(rawExt) && !BLOCKED_BINARY_EXT.has(rawExt))
      ? rawExt
      : (EXT[normalizedType] ?? '.bin');
    const file = `${id}${ext}`;
    await fs.writeFile(path.join(this.dir, file), bytes, { mode: 0o600 });
    const meta: AttachMeta = { id, name: cleanName, contentType: normalizedType, size: bytes.length, createdAt: this.now().toISOString(), file };
    await fs.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
    return { id, url: `dev/attach/${id}`, name: cleanName, contentType: normalizedType, size: bytes.length };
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
