/**
 * One-prompt multi-agent worktree fan-out, side-by-side diff compare, pick / cherry-pick hunks / merge,
 * and clean discard of losing variants.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { auditCommitRange, commitWorkspace, defaultGitRunner, PROTECTED_BRANCHES, readGitBranchStatus, SECRET_FILE_RE } from './git-loop.js';
import { maskSecrets } from './instructions.js';
import { JsonFileStore, oneLine, trimStr } from './internal/json-store.js';
import type { DevRunner } from './runner.js';
import { slugify } from './runner.js';
import { computeDiff, deleteStudioSession, gitCmd, isAllowedRepoPath, parseDiffFiles } from './scanner.js';
import { inspectWorktree, isAxWorktreePath, removeSessionWorktree } from './worktree-cleanup.js';
import {
  DEV_VENDORS, resolveDevModel,
  type DevDiff, type DevFanoutCompare, type DevFanoutCompareVariant,
  type DevFanoutGroup, type DevFanoutSummary, type DevFanoutVariant, type DevSessionSummary,
} from './types.js';

const execFileAsync = promisify(execFile);
const KEEP_GROUPS = 80, MAX_PATCH_BYTES = 400_000, MAX_UNTRACKED_FILE_BYTES = 64 * 1024, MAX_UNTRACKED_FILES = 25;
const MAX_CHERRY_PICK_HUNKS = 100, MAX_HUNK_BYTES = 200_000, MAX_TOTAL_HUNKS_BYTES = 512 * 1024, MAX_BRANCH_PREFIX_LEN = 40;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const SYMLINK_MODE_RE = /^\s*(?:(?:create|delete) mode (?:120000|160000)\b|mode change (?:\d+ => (?:120000|160000)|(?:120000|160000) => \d+)\b)/m;
const INDEX_SPECIAL_MODE_RE = /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+(?:120000|160000)\b/m;
const emptyDiff = (): DevDiff => ({ stat: '', files: [], patch: '', truncated: false });
const appErr = (status: number, code: string, easy: string): Error => Object.assign(new Error(code), { status, code, easy });
const validRef = (ref: string): boolean => BRANCH_RE.test(ref) && !ref.includes('..') && !ref.startsWith('-') && !ref.startsWith('/') && !ref.endsWith('/');

async function untrackedFilePatch(worktreePath: string, relPath: string): Promise<{ patch: string; additions: number } | null> {
  if (!relPath || relPath.startsWith('/') || relPath.split(/[\\/]/).includes('..') || SECRET_FILE_RE.test(relPath)) return null;
  const full = path.resolve(worktreePath, relPath);
  if (!full.startsWith(path.resolve(worktreePath) + path.sep)) return null;
  try {
    const st = await fs.lstat(full);
    if (!st.isFile() || st.size > MAX_UNTRACKED_FILE_BYTES) return null;
    const raw = await fs.readFile(full);
    if (raw.includes(0)) return null;
    const text = raw.toString('utf8');
    const lines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const header = [
      `diff --git a/${relPath} b/${relPath}`, 'new file mode 100644', '--- /dev/null', `+++ b/${relPath}`,
      ...(lines.length ? [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)] : []),
    ].join('\n');
    return { patch: `${header}\n`, additions: lines.length };
  } catch { return null; }
}

/** Computes a variant's full diff against `baseSha` (committed + uncommitted + untracked) with branch status. */
export async function computeBranchDiff(worktreePath: string, baseSha?: string): Promise<DevDiff> {
  if (!worktreePath || !fsSync.existsSync(worktreePath)) return emptyDiff();
  const hasBase = Boolean(baseSha && validRef(baseSha) && (await gitCmd(worktreePath, ['rev-parse', '--verify', '-q', baseSha])).trim());
  if (!hasBase) return computeDiff(worktreePath);

  const q = ['-c', 'core.quotePath=false'];
  const [numstat, nameStatus, porcelainRes, stat] = await Promise.all([
    gitCmd(worktreePath, [...q, 'diff', baseSha!, '--numstat', '-M']),
    gitCmd(worktreePath, [...q, 'diff', baseSha!, '--name-status', '-M']),
    defaultGitRunner([...q, 'status', '--porcelain', '--untracked-files=all'], worktreePath, 15_000),
    gitCmd(worktreePath, [...q, 'diff', baseSha!, '--stat']),
  ]);
  const files = parseDiffFiles(numstat, nameStatus, porcelainRes.code === 0 ? porcelainRes.stdout : '');
  const secretExcludes = files.filter((f) => f.status !== '?' && SECRET_FILE_RE.test(f.path)).map((f) => `:(exclude,literal)${f.path}`);
  const diffArgs = [...q, 'diff', baseSha!, '-M', ...(secretExcludes.length ? ['--', '.', ...secretExcludes] : [])];
  const [trackedPatch, git] = await Promise.all([
    gitCmd(worktreePath, diffArgs, 10_000, MAX_PATCH_BYTES + 64 * 1024),
    readGitBranchStatus(worktreePath, undefined, { precomputedPorcelain: { stdout: porcelainRes.stdout, code: porcelainRes.code } }).catch(() => undefined),
  ]);

  let patch = trackedPatch;
  for (const uf of files.filter((f) => f.status === '?').slice(0, MAX_UNTRACKED_FILES)) {
    if (Buffer.byteLength(patch, 'utf8') >= MAX_PATCH_BYTES) break;
    const synth = await untrackedFilePatch(worktreePath, uf.path);
    if (!synth) continue;
    uf.additions = synth.additions;
    patch = patch && !patch.endsWith('\n') ? `${patch}\n${synth.patch}` : `${patch}${synth.patch}`;
  }
  const buf = Buffer.from(patch, 'utf8'), truncated = buf.length > MAX_PATCH_BYTES;
  return { stat: stat.trim().slice(0, 8000), files, truncated, patch: truncated ? buf.subarray(0, MAX_PATCH_BYTES).toString('utf8') : patch, ...(git ? { git } : {}) };
}

function parseApplyNumstatZ(stdout: string): string[] {
  const tokens = stdout.split('\0'), paths: string[] = [];
  for (let i = 0; i < tokens.length;) {
    const row = tokens[i++] ?? '';
    if (!row) continue;
    const parts = row.split('\t');
    if (parts.length < 3) continue;
    const field = parts.slice(2).join('\t');
    if (field === '') {
      const oldPath = tokens[i++] ?? '', newPath = tokens[i++] ?? '';
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else paths.push(field);
  }
  return paths;
}

function gitWithStdin(cwd: string, args: string[], input: string, timeoutMs = 20_000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let settled = false;
    const done = (code: number) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code });
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } done(124); }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => { err.push(Buffer.from(e.message)); done(1); });
    child.on('close', (code) => done(code ?? 1));
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(input, 'utf8');
  });
}

async function assertPrimaryRepoReady(repoPath: string, opts: { targetBranch?: string; allowProtected?: boolean; mode: 'merge' | 'cherryPick' }): Promise<void> {
  const status = await readGitBranchStatus(repoPath, undefined, { strict: true });
  const target = trimStr(opts.targetBranch), isMerge = opts.mode === 'merge';
  if (!status.clean) throw appErr(409, 'repo_dirty', isMerge ? '기본 레포에 커밋되지 않은 변경이 있어 바로 병합할 수 없어요. 먼저 정리하거나 "이 구현 채택"을 써 주세요.' : '기본 레포에 커밋되지 않은 변경이 있어 패치를 적용할 수 없어요.');
  if (!status.branch || status.branch === 'HEAD') throw appErr(409, 'detached_head', isMerge ? '기본 레포가 브랜치에 연결되어 있지 않아요(detached HEAD). 브랜치를 먼저 체크아웃해 주세요.' : '기본 레포가 브랜치에 연결되어 있지 않아요(detached HEAD).');
  if (target && status.branch !== target) throw appErr(409, 'branch_mismatch', `기본 레포가 ${target}이 아니라 ${status.branch} 브랜치에 있어요.`);
  if (PROTECTED_BRANCHES.has(status.branch) && opts.allowProtected !== true) {
    throw appErr(409, 'protected_branch', isMerge ? `기본 레포가 보호 브랜치(${status.branch})에 있어요. 확인 후 병합하거나 "이 구현 채택" 후 PR을 만들어 주세요.` : `기본 레포가 보호 브랜치(${status.branch})에 있어요. 확인 후 적용하거나 특정 워크트리를 선택해 주세요.`);
  }
}

async function validateAndParseHunks(targetDir: string, rawHunks: readonly FanoutHunkPatch[] | undefined): Promise<{ hunks: FanoutHunkPatch[]; combined: string; affectedPaths: string[] }> {
  const hunks = (rawHunks ?? []).filter((h) => h && typeof h.patch === 'string' && h.patch.trim());
  if (!hunks.length) throw appErr(400, 'hunks_required', '적용할 변경 블록(hunk)을 하나 이상 골라 주세요.');
  if (hunks.length > MAX_CHERRY_PICK_HUNKS) throw appErr(400, 'too_many_hunks', `한 번에 최대 ${MAX_CHERRY_PICK_HUNKS}개 블록까지 적용할 수 있어요.`);
  let totalBytes = 0;
  for (const h of hunks) {
    const sz = Buffer.byteLength(h.patch, 'utf8');
    totalBytes += sz;
    if (sz > MAX_HUNK_BYTES || totalBytes > MAX_TOTAL_HUNKS_BYTES || !h.patch.includes('@@')) throw appErr(400, 'invalid_hunk', '유효한 unified diff 블록이 아니거나 크기가 허용 한도를 넘었어요.');
  }
  if (!targetDir || !fsSync.existsSync(targetDir)) throw appErr(404, 'worktree_missing', '패치를 적용할 작업 트리 경로가 없어요.');

  const combined = hunks.map((h) => (h.patch.endsWith('\n') ? h.patch : `${h.patch}\n`)).join('');
  const [numstatRes, summaryRes] = await Promise.all([
    gitWithStdin(targetDir, ['apply', '--numstat', '-z', '--recount'], combined),
    gitWithStdin(targetDir, ['apply', '--summary', '--recount'], combined),
  ]);
  if (numstatRes.code !== 0 || summaryRes.code !== 0) throw appErr(400, 'invalid_hunk', '유효한 unified diff 블록이 아니에요.');
  if (SYMLINK_MODE_RE.test(summaryRes.stdout) || INDEX_SPECIAL_MODE_RE.test(combined)) throw appErr(400, 'invalid_hunk', '심볼릭 링크 또는 서브모듈 모드를 만들거나 변경하는 패치는 적용할 수 없어요.');
  if (/^\s*(?:copy|rename)\s+/m.test(summaryRes.stdout)) throw appErr(400, 'invalid_hunk', '파일 복사/이동(copy/rename) 패치는 변경 블록 적용에서 지원하지 않아요.');
  const affectedPaths = parseApplyNumstatZ(numstatRes.stdout);
  if (!affectedPaths.length) throw appErr(400, 'invalid_hunk', '패치에서 대상 파일 경로를 찾지 못했어요.');
  const hasAnyFile = hunks.some((h) => h.file);
  if (hasAnyFile && hunks.some((h) => !h.file)) throw appErr(400, 'invalid_hunk', '변경 블록마다 대상 파일 경로를 함께 지정해 주세요.');
  const allowedFiles = hasAnyFile ? new Set(hunks.map((h) => h.file)) : null;
  for (const p of affectedPaths) {
    if (!p || p.startsWith('/') || p.split(/[\\/]/).some((seg) => seg === '..' || seg.toLowerCase() === '.git')) throw appErr(400, 'invalid_hunk', '패치에 허용되지 않는 파일 경로가 포함돼 있어요.');
    if (SECRET_FILE_RE.test(p)) throw appErr(400, 'secret_file_detected', `비밀 파일(${p})은 패치로 적용할 수 없어요.`);
    if (allowedFiles && !allowedFiles.has(p)) throw appErr(400, 'invalid_hunk', `패치 경로(${p})가 지정한 파일 목록과 일치하지 않아요.`);
  }
  return { hunks, combined, affectedPaths };
}

async function assertNoSymlinksOnDisk(targetDir: string, affectedPaths: readonly string[]): Promise<void> {
  for (const p of affectedPaths) {
    let cur = targetDir;
    for (const seg of p.split(/[\\/]/).filter(Boolean)) {
      cur = path.resolve(cur, seg);
      try { if ((await fs.lstat(cur)).isSymbolicLink()) throw appErr(400, 'invalid_hunk', `기존 심볼릭 링크(${p})는 패치로 수정할 수 없어요.`); }
      catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') break; throw e; }
    }
  }
}

export interface FanoutCreateInput {
  repoPath: string; prompt: string; models: string[];
  title?: string; images?: string[]; baseRef?: string; branchPrefix?: string;
}
export interface FanoutHunkPatch { file: string; patch: string; }
export interface FanoutPickInput {
  fanoutId: string; winnerSessionId?: string; mode: 'keep' | 'merge' | 'cherryPick';
  hunks?: FanoutHunkPatch[]; discardOthers?: boolean; forceDiscard?: boolean; targetBranch?: string; allowProtected?: boolean;
}
export interface FanoutPickResult {
  group: DevFanoutGroup; winnerSessionId?: string; mode: 'keep' | 'merge' | 'cherryPick';
  mergedCommit?: string; appliedHunks?: number; discarded: string[]; discardSkipped: { sessionId: string; reason: string }[];
}

export interface BlindFanoutPacket {
  groupId: string;
  prompt: string;
  rubric: string;
  variants: {
    label: string;
    status: DevFanoutVariant['status'];
    diffStat: string;
    files: DevDiff['files'];
    patch: string;
    truncated: boolean;
    summarySnippet: string;
  }[];
}

export interface BlindFanoutComparison {
  packet: BlindFanoutPacket;
  /** Retain locally until the reviewer has returned scores. */
  revealMap: Record<string, Pick<DevFanoutVariant, 'sessionId' | 'model' | 'branch'>>;
}

// Horizontal separators only: a match must never span diff lines.
const modelAliases = [
  /(?:glm|minimax(?:[ ._\t-]*m)?|kimi(?:[ ._\t-]*k)?|qwen|grok)[ ._\t-]*\d+(?:[._-]\d+)?(?:[ ._\t-]+(?:pro|max|flash))?/,
  /gpt[ ._\t-]*\d+(?:[._-]\d+)?(?:[ ._\t-]+(?:astra|luna|mini|nano|codex|pro))?/,
  /gemini[ ._\t-]*\d+(?:[._-]\d+)?(?:[ ._\t-]+(?:pro|flash|neon|carbon|helium|hydrogen|ultra|high|medium|low|xhigh))*/,
  /(?:claude[ ._\t-]*)?(?:opus|sonnet|haiku)[ ._\t-]*\d+(?:[._-]\d+)?(?:[ ._\t-]+(?:high|medium|low|xhigh))?/,
  /deepseek[ ._\t-]*(?:v?\d+(?:[._-]\d+)?[ ._\t-]*)?(?:flash|pro|chat|reasoner)/,
].map(pattern => pattern.source);

function blindLiterals(values: Set<string>): string[] {
  const literals = [...values].filter(Boolean).flatMap(value => [value, encodeURIComponent(value)]);
  return [...new Set(literals)].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

/** Project onto an allowlist. Any variant's output may quote another worker's identity. */
export function buildBlindFanoutPacket(compare: DevFanoutCompare, opts?: { seed?: string }): BlindFanoutComparison {
  const { group, variants } = compare;
  const identities = new Set<string>();
  const names = new Set<string>();
  const genericNames = new Set<string>([
    ...DEV_VENDORS, 'GLM', 'MiniMax', 'Anthropic', 'OpenAI', 'Google', 'Antigravity', 'Moonshot', 'xAI', 'Alibaba',
    'Opus', 'Sonnet', 'Haiku', 'GPT', 'Neon', '클로드', '코덱스', '제미나이', '오푸스', '소넷', '하이쿠',
  ]);
  const models = new Set<string>();
  function addLabel(label: string) {
    for (const value of [label, ...label.split(/[·:/]/)]) {
      const part = value.trim();
      if (!part || part === 'default') continue;
      // Bare family names such as GPT must not preempt a versioned alias.
      if (/^[a-z]+$/i.test(part)) genericNames.add(part);
      else names.add(part);
    }
  }
  for (const v of [...group.variants, ...variants.map(item => item.variant)]) {
    models.add(v.model);
    identities.add(v.sessionId);
    identities.add(v.branch);
    identities.add(v.worktreePath);
    const slug = path.basename(v.worktreePath);
    if (slug.length >= 4) identities.add(slug);
  }
  for (const { session, diff } of variants) {
    if (diff.git?.branch) identities.add(diff.git.branch);
    if (!session) continue;
    models.add(session.model);
    for (const model of session.participants ?? []) models.add(model);
    identities.add(session.id);
    identities.add(session.repoPath);
    if (session.branch) identities.add(session.branch);
    const header = /^\[([^\]]+)\]/.exec(session.title);
    if (header) addLabel(header[1]!);
  }
  const exactModels = new Set(models);
  for (const model of models) {
    const { label } = resolveDevModel(model);
    addLabel(model);
    addLabel(label);
    exactModels.add(label);
    const id = model.split(/[:/]/).at(-1);
    if (id && /\d/.test(id)) exactModels.add(id);
  }
  // Match paths before embedded model names. Bound model names to keep code identifiers intact.
  const identifiers = blindLiterals(identities);
  const matcher = (patterns: string[]) => new RegExp(
    `(?<![A-Za-z0-9_])(?:${[...identifiers, ...patterns].join('|')})(?![A-Za-z0-9_])`, 'gi');
  const signals = matcher([...blindLiterals(names), ...modelAliases, ...blindLiterals(genericNames)]);
  const codeSignals = matcher([...blindLiterals(exactModels), ...modelAliases]);
  // Only unprefixed metadata qualifies. A leading '+', '-' or space belongs to the diff.
  const clean = (text: string) => text
    .replace(/^(?:author|commit|committer|co-authored-by|signed-off-by|from):[^\r\n]*/gim, '[…]')
    .replace(signals, '[…]');
  // In code, a generic vendor alias such as "cursor" can be a real variable.
  const cleanPatch = (patch: string) => patch.split('\n').map(line =>
    /^[+ -]/.test(line) && !/^(?:---|\+\+\+) /.test(line)
      ? line[0] + line.slice(1).replace(codeSignals, '[…]')
      : clean(line)).join('\n');

  const seed = opts?.seed ?? group.id;
  const shuffled = variants.map((item, i) => ({
    item, key: crypto.createHash('sha256').update(`${seed}:${i}`).digest('hex'),
  })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const revealMap: BlindFanoutComparison['revealMap'] = {};
  const packet: BlindFanoutPacket = {
    groupId: clean(group.id),
    prompt: clean(group.prompt),
    rubric: 'Score each variant 0–5 for correctness, regression risk and test coverage. Cite patch evidence and rank by label.',
    variants: shuffled.map(({ item: { variant, session, diff } }, i) => {
      const label = `Variant ${String.fromCharCode(65 + i)}`;
      const { sessionId, model, branch, status } = variant;
      revealMap[label] = { sessionId, model, branch };
      return {
        label, status, diffStat: clean(diff.stat),
        files: diff.files.map(({ path, status, additions, deletions }) => ({ path: clean(path), status, additions, deletions })),
        patch: cleanPatch(diff.patch), truncated: diff.truncated,
        summarySnippet: clean(session?.lastLine || session?.title?.replace(/^\[[^\]]+\]\s*/, '') || '').slice(0, 500),
      };
    }),
  };
  return { packet, revealMap };
}

export class FanoutDesk {
  private groups: DevFanoutGroup[] = [];
  private loaded = false;
  private readonly store: JsonFileStore<{ groups: DevFanoutGroup[] }>;
  private readonly inFlight = new Set<string>();
  private readonly repoLocks = new Set<string>();
  private readonly sessionToGroup = new Map<string, string>();

  constructor(
    private readonly runner: DevRunner,
    private readonly summaryOf: (sessionId: string) => Promise<DevSessionSummary | null>,
    private readonly onSessionsChanged?: () => void,
  ) {
    this.store = new JsonFileStore(path.join(runner.deps.axHome, 'dev-studio', 'fanout.json'), () => ({ groups: [] }), (raw) => {
      const list = (raw as { groups?: unknown })?.groups;
      return Array.isArray(list) ? { groups: list.filter((g): g is DevFanoutGroup => Boolean(g && typeof (g as DevFanoutGroup).id === 'string' && Array.isArray((g as DevFanoutGroup).variants))) } : null;
    });
  }

  private rebuildSessionIndex(): void { this.sessionToGroup.clear(); for (const g of this.groups) for (const v of g.variants) if (v.sessionId) this.sessionToGroup.set(v.sessionId, g.id); }
  private load(): void { if (!this.loaded) { this.loaded = true; this.groups = this.store.readSync().groups; this.rebuildSessionIndex(); } }
  private requireGroup(groupId: string): DevFanoutGroup {
    this.load();
    const g = this.groups.find((x) => x.id === groupId);
    if (!g) throw appErr(404, 'not_found', 'Fan-out 비교 그룹을 찾지 못했어요.');
    return g;
  }

  private save(): Promise<void> {
    if (this.groups.length > KEEP_GROUPS) {
      const active = this.groups.filter((g) => g.status !== 'merged' && g.status !== 'discarded');
      const settled = this.groups.filter((g) => g.status === 'merged' || g.status === 'discarded');
      const keepSettled = Math.max(0, KEEP_GROUPS - active.length);
      this.groups = [...(keepSettled > 0 ? settled.slice(-keepSettled) : []), ...active];
      this.rebuildSessionIndex();
    }
    return this.store.write({ groups: this.groups }, { pretty: true });
  }

  private async withExclusive<T>(locks: Set<string>, key: string, code: string, msg: string, fn: () => Promise<T>): Promise<T> {
    if (locks.has(key)) throw appErr(409, code, msg);
    locks.add(key);
    try { return await fn(); } finally { locks.delete(key); }
  }
  private withGroupLock<T>(groupId: string, fn: () => Promise<T>): Promise<T> { return this.withExclusive(this.inFlight, groupId, 'group_busy', '이 비교 그룹에서 다른 작업이 진행 중이에요. 잠시 후 다시 시도해 주세요.', fn); }
  private withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> { return this.withExclusive(this.repoLocks, path.resolve(repoPath), 'repo_busy', '기본 레포에서 다른 병합/패치 작업이 진행 중이에요. 잠시 후 다시 시도해 주세요.', fn); }

  private refreshGroupStatus(group: DevFanoutGroup, ignoreLock = false): void {
    if (group.status === 'picked' || group.status === 'merged' || group.status === 'discarded') return;
    if ((!ignoreLock && this.inFlight.has(group.id)) || !group.variants.length) return;
    let anyRunning = false;
    for (const v of group.variants) {
      if (v.status === 'discarded' || v.status === 'picked') continue;
      if (v.sessionId && this.runner.isRunning(v.sessionId)) { v.status = 'running'; anyRunning = true; }
      else if (v.status === 'running') v.status = 'done';
    }
    group.status = anyRunning ? 'running' : 'ready';
  }

  summaryForSession(sessionId: string, fanoutId?: string): DevFanoutSummary | undefined {
    this.load();
    const gid = fanoutId ?? this.sessionToGroup.get(sessionId);
    const g = gid ? this.groups.find((x) => x.id === gid) : undefined;
    if (!g) return undefined;
    this.refreshGroupStatus(g);
    const activeCount = g.variants.filter((v) => v.status !== 'discarded').length;
    return { groupId: g.id, variantCount: activeCount || g.variants.length, status: g.status, ...(g.winnerSessionId === sessionId ? { isWinner: true } : {}) };
  }

  listGroups(): DevFanoutGroup[] { this.load(); for (const g of this.groups) this.refreshGroupStatus(g); return [...this.groups].reverse().map((g) => structuredClone(g)); }
  getGroup(groupId: string): DevFanoutGroup | undefined {
    this.load();
    const g = this.groups.find((x) => x.id === groupId);
    if (!g) return undefined;
    this.refreshGroupStatus(g);
    return structuredClone(g);
  }

  private async primaryRepoRoot(repoPath: string): Promise<string> {
    const common = (await gitCmd(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    let root = common.endsWith('/.git') ? path.dirname(common) : (await gitCmd(repoPath, ['rev-parse', '--show-toplevel'])).trim();
    try { if (root && fsSync.realpathSync(repoPath) === fsSync.realpathSync(root)) root = repoPath; } catch { /* keep git path */ }
    if (!root) throw appErr(400, 'not_git', 'git 저장소가 아니에요.');
    if (!isAllowedRepoPath(root, this.runner.deps.userHome ?? '', this.runner.deps.extraRoots ?? [])) throw appErr(400, 'invalid_repo', '허용된 프로젝트 경로가 아니에요.');
    return root;
  }

  /** Fans one prompt out to 2..4 distinct agents in parallel isolated worktrees. */
  async create(input: FanoutCreateInput): Promise<{ group: DevFanoutGroup; sessionIds: string[] }> {
    this.load();
    const prompt = input.prompt.trim();
    if (!prompt) throw appErr(400, 'prompt_required', '할 일을 적어 주세요.');
    const resolvedModels = [...new Set(input.models.map((m) => resolveDevModel(m).id))].slice(0, 4);
    if (resolvedModels.length < 2) throw appErr(400, 'fanout_models_required', '비교 실행(Fan-out)은 2개 이상의 AI를 골라야 해요.');
    const baseRef = trimStr(input.baseRef) || undefined;
    if (baseRef && !validRef(baseRef)) throw appErr(400, 'invalid_base_ref', '기준 브랜치(ref) 이름을 확인해 주세요.');
    const rawPrefix = trimStr(input.branchPrefix).replace(/\/+$/, '');
    if (rawPrefix && (!validRef(rawPrefix) || rawPrefix.length > MAX_BRANCH_PREFIX_LEN)) {
      throw appErr(400, 'invalid_branch_prefix', `브랜치 접두사는 최대 ${MAX_BRANCH_PREFIX_LEN}자의 유효한 브랜치 이름이어야 해요.`);
    }

    const repoRoot = await this.primaryRepoRoot(input.repoPath);
    const baseTarget = baseRef || 'HEAD';
    const baseSha = (await gitCmd(repoRoot, ['rev-parse', '--verify', `${baseTarget}^{commit}`])).trim();
    if (!baseSha) throw appErr(400, 'invalid_base_ref', `기준 ref("${baseTarget}")를 찾지 못했어요.`);

    const now = new Date().toISOString(), id = `fanout-${crypto.randomBytes(4).toString('hex')}`;
    const title = (trimStr(input.title) || oneLine(prompt)).slice(0, 64) || 'Fan-out 비교';
    const baseSlug = slugify(title).slice(0, 28), branchPrefix = rawPrefix || 'ax/fanout';
    const group: DevFanoutGroup = {
      id, title, prompt, repoPath: repoRoot, ...(baseRef ? { baseRef } : {}),
      baseSha, branchPrefix, status: 'running', variants: [], createdAt: now, updatedAt: now,
    };
    this.groups.push(group);

    return this.withGroupLock(id, async () => {
      try { await this.save(); } catch (e) { this.groups = this.groups.filter((g) => g.id !== id); throw e; }
      const sessionIds: string[] = [];
      for (let i = 0; i < resolvedModels.length; i++) {
        const modelId = resolvedModels[i]!, opt = resolveDevModel(modelId);
        const branch = `${branchPrefix}/${baseSlug}-${opt.vendor}-${i + 1}-${crypto.randomBytes(2).toString('hex')}`;
        try {
          const session = await this.runner.create({
            repoPath: repoRoot, prompt, models: [modelId], title: `[${opt.label}] ${title}`.slice(0, 72),
            ...(input.images?.length ? { images: input.images } : {}), worktree: true, branch, baseRef: baseSha, fanoutId: id,
          });
          group.variants.push({ sessionId: session.id, model: modelId, branch: session.branch ?? branch, worktreePath: session.repoPath, status: 'running' });
          this.sessionToGroup.set(session.id, id);
          sessionIds.push(session.id);
          await this.save().catch(() => undefined);
        } catch (e) {
          const msg = (e as { easy?: string; message?: string })?.easy ?? (e as Error)?.message ?? '워커 생성 실패';
          group.variants.push({ sessionId: '', model: modelId, branch, worktreePath: '', status: 'error', error: maskSecrets(msg).slice(0, 200) });
        }
      }
      if (!sessionIds.length) {
        this.groups = this.groups.filter((g) => g.id !== id);
        this.rebuildSessionIndex();
        await this.save().catch(() => undefined);
        throw appErr(500, 'fanout_failed', group.variants[0]?.error || '병렬 워크트리 세션을 시작하지 못했어요.');
      }
      group.updatedAt = new Date().toISOString();
      await this.save();
      return { group: structuredClone(group), sessionIds };
    });
  }

  /** Returns live session summaries and full branch diffs for all variants of a fan-out group. */
  async compare(groupId: string): Promise<DevFanoutCompare> {
    const group = this.requireGroup(groupId);
    this.refreshGroupStatus(group);
    const variants: DevFanoutCompareVariant[] = await Promise.all(group.variants.map(async (v) => {
      if (!v.sessionId || v.status === 'discarded') return { variant: { ...v }, diff: emptyDiff() };
      const [session, diff] = await Promise.all([
        this.summaryOf(v.sessionId).catch(() => null),
        computeBranchDiff(v.worktreePath, group.baseSha).catch(emptyDiff),
      ]);
      const variant: DevFanoutVariant = { ...v };
      if (session && v.status !== 'picked') {
        variant.status = session.status === 'running' || session.status === 'reviewing' ? 'running' : session.lastTurnStatus === 'error' ? 'error' : 'done';
      }
      return { variant, ...(session ? { session } : {}), diff };
    }));
    return { group: structuredClone(group), variants };
  }

  async blindCompare(groupId: string, opts?: { seed?: string }): Promise<BlindFanoutComparison> {
    return buildBlindFanoutPacket(await this.compare(groupId), opts);
  }

  private async cleanDiscardVariant(group: DevFanoutGroup, v: DevFanoutVariant, force: boolean): Promise<{ ok: boolean; reason?: string }> {
    if (!v.sessionId) { v.status = 'discarded'; return { ok: true }; }
    if (this.runner.isRunning(v.sessionId)) {
      if (!force) return { ok: false, reason: 'running' };
      this.runner.cancelUsageLimitTimer(v.sessionId);
      this.runner.stop(v.sessionId);
      const deadline = Date.now() + 2000;
      while (this.runner.isRunning(v.sessionId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
      if (this.runner.isRunning(v.sessionId)) return { ok: false, reason: 'running' };
    } else if (!force && v.worktreePath && isAxWorktreePath(v.worktreePath)) {
      const info = await inspectWorktree(v.worktreePath);
      if (info.exists && (info.dirty || info.unpushed)) return { ok: false, reason: info.dirty ? 'dirty' : 'unpushed' };
      this.runner.cancelUsageLimitTimer(v.sessionId);
    } else this.runner.cancelUsageLimitTimer(v.sessionId);

    this.runner.agents?.closeOwner(v.sessionId);
    if (v.worktreePath && isAxWorktreePath(v.worktreePath)) {
      const rm = await removeSessionWorktree(v.worktreePath, { force });
      if (!rm.removed) return { ok: false, reason: rm.reason ?? 'remove_failed' };
    }
    await deleteStudioSession(this.runner.deps.axHome, v.sessionId).catch(() => false);
    this.runner.clearDeletedSession(v.sessionId);
    if (v.branch && !PROTECTED_BRANCHES.has(v.branch) && validRef(v.branch) && (v.branch.startsWith('ax/') || (group.branchPrefix && v.branch.startsWith(`${group.branchPrefix}/`)))) {
      await execFileAsync('git', ['branch', force ? '-D' : '-d', v.branch], { cwd: group.repoPath, timeout: 10_000 }).catch(() => undefined);
    }
    v.status = 'discarded';
    return { ok: true };
  }

  private async discardVariants(group: DevFanoutGroup, targets: readonly DevFanoutVariant[], force: boolean): Promise<{ discarded: string[]; skipped: { sessionId: string; reason: string }[] }> {
    const discarded: string[] = [], skipped: { sessionId: string; reason: string }[] = [];
    for (const v of targets) {
      const res = await this.cleanDiscardVariant(group, v, force);
      if (!v.sessionId) continue;
      if (res.ok) { discarded.push(v.sessionId); if (group.winnerSessionId === v.sessionId) group.winnerSessionId = undefined; }
      else skipped.push({ sessionId: v.sessionId, reason: res.reason ?? 'failed' });
    }
    return { discarded, skipped };
  }

  private async mergeWinner(group: DevFanoutGroup, winner: DevFanoutVariant, input: FanoutPickInput): Promise<string> {
    let mergedCommit = '';
    await this.withRepoLock(group.repoPath, async () => {
      await assertPrimaryRepoReady(group.repoPath, { targetBranch: input.targetBranch, allowProtected: input.allowProtected, mode: 'merge' });
      if (!(await readGitBranchStatus(winner.worktreePath, undefined, { strict: true })).clean) {
        const commitRes = await commitWorkspace(winner.worktreePath, { message: `chore: fan-out winner (${resolveDevModel(winner.model).label})`, stageAll: true });
        if (!commitRes.committed) throw appErr(409, 'winner_commit_failed', `선택한 워크트리 변경을 커밋하지 못했어요: ${(commitRes.output ?? '').slice(0, 300)}`);
      }
      const winnerHead = (await gitCmd(winner.worktreePath, ['rev-parse', '--verify', 'HEAD'])).trim();
      const auditFrom = (await gitCmd(group.repoPath, ['rev-parse', '--verify', 'HEAD'])).trim() || group.baseSha;
      if (!winnerHead || !auditFrom) throw appErr(409, 'git_status_failed', '병합할 커밋 범위를 확인하지 못했어요.');
      await auditCommitRange(winner.worktreePath, auditFrom, winnerHead, undefined, { blockAllSymlinks: true });
      try {
        await execFileAsync('git', ['merge', '--no-ff', winnerHead, '-m', `Merge fan-out (${resolveDevModel(winner.model).label}): ${group.title}`], { cwd: group.repoPath, timeout: 60_000 });
        mergedCommit = (await gitCmd(group.repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
      } catch (e) {
        const conflictFiles = (await gitCmd(group.repoPath, ['diff', '--name-only', '--diff-filter=U'])).trim().split('\n').filter(Boolean);
        const hasMergeHead = (await gitCmd(group.repoPath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).trim() !== '';
        if (hasMergeHead) await execFileAsync('git', ['merge', '--abort'], { cwd: group.repoPath, timeout: 10_000 }).catch(() => undefined);
        const detail = conflictFiles.length ? `충돌 파일: ${conflictFiles.slice(0, 6).join(', ')}` : maskSecrets(String((e as { stderr?: unknown })?.stderr ?? (e as Error)?.message ?? '')).trim().slice(0, 200);
        const failed = !conflictFiles.length && !hasMergeHead;
        throw appErr(409, failed ? 'merge_failed' : 'merge_conflict', failed ? `병합에 실패했어요. ${detail}` : `병합 중 충돌이 나서 취소했어요. ${detail}`);
      }
    });
    return mergedCommit;
  }

  /** Picks a winner (`keep`), merges winner into primary repo (`merge`), or cherry-picks selected hunks (`cherryPick`). */
  async pick(input: FanoutPickInput): Promise<FanoutPickResult> {
    return this.withGroupLock(input.fanoutId, async () => {
      const group = this.requireGroup(input.fanoutId);
      if (group.status === 'merged' || group.status === 'discarded') throw appErr(409, 'group_settled', '이미 병합되었거나 정리된 비교 그룹이에요.');
      this.refreshGroupStatus(group, true);

      const { mode } = input;
      if (mode !== 'keep' && mode !== 'merge' && mode !== 'cherryPick') throw appErr(400, 'invalid_mode', '적용 방식(keep | merge | cherryPick)을 확인해 주세요.');
      const winner = input.winnerSessionId ? group.variants.find((v) => v.sessionId === input.winnerSessionId && v.status !== 'discarded') : undefined;
      if (input.winnerSessionId && !winner) throw appErr(404, 'winner_not_found', '선택한 에이전트 워커를 찾을 수 없거나 이미 정리됐어요.');
      if ((mode === 'keep' || mode === 'merge') && !winner) throw appErr(400, 'winner_required', '채택할 에이전트 결과를 골라 주세요.');
      if (mode !== 'keep' && winner && this.runner.isRunning(winner.sessionId)) {
        throw appErr(409, 'variant_running', '선택한 에이전트가 아직 작업 중이에요. 작업이 끝난 뒤 다시 시도해 주세요.');
      }

      let mergedCommit: string | undefined, appliedHunks: number | undefined;
      if (mode === 'merge' && winner) mergedCommit = await this.mergeWinner(group, winner, input);
      if (mode === 'cherryPick') {
        const targetDir = winner ? winner.worktreePath : group.repoPath;
        const { hunks, combined, affectedPaths } = await validateAndParseHunks(targetDir, input.hunks);
        const runApply = async () => {
          if (!winner) await assertPrimaryRepoReady(group.repoPath, { targetBranch: input.targetBranch, allowProtected: input.allowProtected, mode: 'cherryPick' });
          await assertNoSymlinksOnDisk(targetDir, affectedPaths);
          const check = await gitWithStdin(targetDir, ['apply', '--check', '--recount'], combined);
          if (check.code !== 0) throw appErr(409, 'patch_conflict', `선택한 블록이 현재 코드와 충돌해 적용하지 않았어요: ${maskSecrets(check.stderr).trim().slice(0, 240)}`);
          const apply = await gitWithStdin(targetDir, ['apply', '--recount'], combined);
          if (apply.code !== 0) throw appErr(409, 'patch_failed', `블록 적용에 실패했어요: ${maskSecrets(apply.stderr).trim().slice(0, 240)}`);
          appliedHunks = hunks.length;
          if (winner) winner.pickedHunks = (winner.pickedHunks ?? 0) + hunks.length;
        };
        if (winner) await runApply(); else await this.withRepoLock(group.repoPath, runApply);
      }

      if (winner) {
        for (const v of group.variants) {
          if (v.status === 'picked' && v.sessionId !== winner.sessionId) v.status = v.sessionId && this.runner.isRunning(v.sessionId) ? 'running' : 'done';
        }
        winner.status = 'picked'; group.winnerSessionId = winner.sessionId;
      }
      group.status = mode === 'merge' ? 'merged' : 'picked';
      const discardTargets = input.discardOthers === true
        ? group.variants.filter((v) => v.status !== 'discarded' && !(winner && v.sessionId === winner.sessionId) && !(!winner && v.status === 'picked'))
        : [];
      const { discarded, skipped: discardSkipped } = await this.discardVariants(group, discardTargets, input.forceDiscard === true);
      if (!winner && group.variants.length > 0 && group.variants.every((v) => v.status === 'discarded')) group.status = 'discarded';

      group.updatedAt = new Date().toISOString();
      await this.save(); this.onSessionsChanged?.();
      return {
        group: structuredClone(group), mode, discarded, discardSkipped,
        ...(winner ? { winnerSessionId: winner.sessionId } : {}),
        ...(mergedCommit ? { mergedCommit } : {}), ...(appliedHunks !== undefined ? { appliedHunks } : {}),
      };
    });
  }

  async discard(fanoutId: string, opts: { sessionId?: string; keepSessionId?: string; confirmWinner?: boolean; forceDiscard?: boolean } = {}): Promise<{ group: DevFanoutGroup; discarded: string[]; skipped: { sessionId: string; reason: string }[] }> {
    return this.withGroupLock(fanoutId, async () => {
      const group = this.requireGroup(fanoutId);
      const matched = opts.sessionId ? group.variants.filter((v) => v.sessionId === opts.sessionId) : null;
      if (opts.sessionId && !matched!.length) throw appErr(404, 'not_found', '해당 비교 워커를 찾지 못했어요.');
      const targets = matched ? matched.filter((v) => v.status !== 'discarded') : group.variants.filter((v) => v.status !== 'picked' && v.status !== 'discarded' && !(opts.keepSessionId && v.sessionId === opts.keepSessionId));
      if (opts.sessionId && !opts.confirmWinner && targets.some((v) => v.status === 'picked')) throw appErr(409, 'cannot_discard_winner', '이미 채택된 승자 워크트리는 바로 정리할 수 없어요.');
      const { discarded, skipped } = await this.discardVariants(group, targets, opts.forceDiscard === true);
      if (group.status !== 'merged') {
        if (group.variants.every((v) => v.status === 'discarded')) group.status = 'discarded';
        else if (group.status === 'picked' && !group.winnerSessionId) { group.status = 'ready'; this.refreshGroupStatus(group, true); }
      }
      group.updatedAt = new Date().toISOString();
      await this.save(); this.onSessionsChanged?.();
      return { group: structuredClone(group), discarded, skipped };
    });
  }
}
