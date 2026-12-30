/**
 * Repo-level judgment docs (`<repo root>/.latte/*.md`): durable principles every agent of a session should share.
 * Mechanics live in code (`shift-left-gates.ts`); these files hold only what code cannot decide, so they are small and
 * hard-capped. Repo content is untrusted input: reads stay inside the repo root, never follow symlinks, and are
 * secret-masked before they are clipped.
 */
import { constants as fsConstants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from '../lib/redact.js';
import { clipBytes } from '../lib/sanitize.js';
import { maskSecrets } from './instructions.js';

export const LATTE_DIR = '.latte';

export interface LattePrincipleSpec {
  name: string;
  /** Upper bound of the injected UTF-8 bytes, truncation marker included. */
  maxBytes: number;
}

export const LATTE_PRINCIPLE_SPECS: readonly LattePrincipleSpec[] = [
  { name: 'design-principles.md', maxBytes: 3072 },
  { name: 'project-goals.md', maxBytes: 3072 },
  { name: 'empirical-research.md', maxBytes: 2048 },
];
export const LATTE_PRINCIPLES_TOTAL_MAX_BYTES = 8192;
export const LATTE_TRUNCATION_MARKER = '\n…[상한을 넘어 잘렸어요]';

/** Read well past every cap, so masking sees whole tokens and only then the text is clipped. */
const MAX_READ_BYTES = 64 * 1024;

export interface LattePrincipleFile {
  name: string;
  /** Absolute path. */
  path: string;
  /** Repo-relative label, e.g. `.latte/design-principles.md`. */
  label: string;
  content: string;
  truncated: boolean;
}

export interface LoadedLattePrinciples {
  repoRoot: string;
  files: LattePrincipleFile[];
  totalBytes: number;
}

function withinPath(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/** The nearest directory at or above `start` that holds `.git`, else `start` itself. */
async function findGitRepoRoot(start: string): Promise<string> {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (await fs.lstat(path.join(dir, '.git')).then(() => true, () => false)) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/** Returns metadata only for a regular file reached without symlinks below the root. */
export async function confinedFileStat(root: string, rel: string): Promise<Stats | null> {
  const target = path.resolve(root, rel);
  if (path.isAbsolute(rel) || target === path.resolve(root) || !withinPath(target, path.resolve(root))) return null;
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile()) return null;
    // equal real paths mean no symlinked directory in between, which also proves containment
    const expected = path.join(await fs.realpath(root), path.relative(path.resolve(root), target));
    if (await fs.realpath(target) !== expected) return null;
    return stat;
  } catch {
    return null;
  }
}

/**
 * Reads up to `maxBytes` of `root/rel`, or null when it is missing, not a regular file, reached through a symlink
 * (at any level below the root) or outside the root.
 */
export async function readConfinedText(root: string, rel: string, maxBytes: number): Promise<string | null> {
  if (!await confinedFileStat(root, rel)) return null;
  const target = path.resolve(root, rel);
  try {
    const fh = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const size = Math.min((await fh.stat()).size, maxBytes + 1);
      const buf = Buffer.alloc(size);
      const { bytesRead } = await fh.read(buf, 0, size, 0);
      return clipBytes(buf.subarray(0, bytesRead).toString('utf8'), maxBytes);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Loads the principle docs of the repo that contains `cwd`. No `.latte/` directory means an empty result, never an error. */
export async function loadLattePrinciples(cwd: string, repoRoot?: string): Promise<LoadedLattePrinciples> {
  const cwdAbs = path.resolve(cwd);
  const root = path.resolve(repoRoot ?? await findGitRepoRoot(cwdAbs));
  const loaded: LoadedLattePrinciples = { repoRoot: root, files: [], totalBytes: 0 };
  if (!withinPath(cwdAbs, root)) {
    const [cwdReal, rootReal] = await Promise.all([cwdAbs, root].map((p) => fs.realpath(p).catch(() => p)));
    if (!withinPath(cwdReal!, rootReal!)) return loaded;
  }
  for (const spec of LATTE_PRINCIPLE_SPECS) {
    const cap = Math.min(spec.maxBytes, LATTE_PRINCIPLES_TOTAL_MAX_BYTES - loaded.totalBytes);
    if (cap <= Buffer.byteLength(LATTE_TRUNCATION_MARKER)) break;
    const label = `${LATTE_DIR}/${spec.name}`;
    const raw = await readConfinedText(root, label, MAX_READ_BYTES);
    if (!raw?.trim()) continue;
    const masked = redactSecrets(maskSecrets(raw)).trim();
    const truncated = Buffer.byteLength(masked) > cap;
    const content = truncated ? clipBytes(masked, cap - Buffer.byteLength(LATTE_TRUNCATION_MARKER)) + LATTE_TRUNCATION_MARKER : masked;
    loaded.files.push({ name: spec.name, path: path.join(root, LATTE_DIR, spec.name), label, content, truncated });
    loaded.totalBytes += Buffer.byteLength(content);
  }
  return loaded;
}

/** One Markdown block for a coordinator, implementer or reviewer prompt; '' when there is nothing to add. */
export function formatLattePrinciplesBlock(loaded: Pick<LoadedLattePrinciples, 'files'>): string {
  if (!loaded.files.length) return '';
  return [
    '## 저장소 판단 원칙 (.latte/)',
    '구현·검토에서 선택지가 갈릴 때 따르는 이 저장소의 기준이다. 사용자의 직접 지시가 항상 우선한다.',
    ...loaded.files.map((f) => `### ${f.label}\n${f.content}`),
  ].join('\n\n');
}
