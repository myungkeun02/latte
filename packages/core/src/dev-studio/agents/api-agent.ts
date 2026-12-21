/**
 * Tool-calling coding agent for OpenAI-compatible API providers (DeepSeek, Moonshot Kimi).
 * Confines filesystem tools to the workspace, reuses `policy.ts` shell parsing + `sandbox-exec`,
 * strips sensitive env vars, and redacts workspace secrets from tool outputs.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { maskSensitiveText } from '../../lib/mask.js';
import { redactSecrets } from '../../lib/redact.js';
import { clipBytes } from '../../lib/sanitize.js';
import { defaultAccountForVendor } from '../../llm/accounts.js';
import {
  API_VENDORS, apiVendorSecret, extractOpenAiUsage, resolveApiBaseUrl, validateHttpsBaseUrl, type OpenAiUsageRaw,
} from '../../llm/openai-compat.js';
import { estimateUsd, KRW_PER_USD } from '../../llm/price.js';
import type { ApiVendor } from '../../llm/types.js';
import {
  hasPositiveOpenAiUsage, httpErrorHint, isContextLengthErrorText, isHubUnreachableError,
  MAX_TOOL_CALL_ID_LEN, MAX_TOOL_CALLS_PER_MSG, readBoundedResponseText, TOOL_NAME_RE,
  type DevApiChatMessage, type DevApiToolCall, type DevApiToolDef,
} from '../hub-api-proxy.js';
import { API_CHAT_DEV_MODELS, type DevRateLimitReading, type DevTool, type DevTurnUsage } from '../types.js';
import type { ApiChatDeps } from './api-chat.js';
import {
  advanceConfinedCwdTracker, commandReason, createConfinedCwdTracker, expandHome,
  hasBareEnvOrPrintenvVerb, MAX_NESTED_SHELL_DEPTH, parseConfinedCdTarget,
  parseShellSegmentsWithNested, realOf, SENSITIVE_ENV_RE, STRICT_CELLAR_BIN_RE,
  STRICT_EXEC_DIRS, SYSTEM_CA_BUNDLE_EXACT_RE, withinDir,
} from './policy.js';
import {
  buildWorkspaceCommandSandboxProfile, ensureSandboxExecAvailable, isSandboxExecAvailable,
  resolveHomeToolchainBinDirs, SANDBOX_EXEC_BIN,
} from './policy-python-sandbox.js';
import {
  clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult,
  type PermissionAsk, type PermissionDecision,
} from './types.js';

export interface ApiAgentDeps extends ApiChatDeps {
  maxIterations?: number;
  maxTurnDurationMs?: number;
  maxTotalTokens?: number;
  maxContextBytes?: number;
  maxContextChars?: number;
  defaultCommandTimeoutSec?: number;
  rgBin?: string;
  maxSecretWalkEntries?: number;
}

const set = (s: string) => new Set(s.trim().split(/\s+/));
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_READ_OUTPUT_CHARS = 64_000;
const MAX_GLOB_PATTERN_CHARS = 256;
const MAX_GLOB_WILDCARDS = 8;
const MAX_GLOB_BRACE_BRANCHES = 32;
const MAX_GREP_RESULTS = 100;
const MAX_GREP_OUTPUT_CHARS = 32_000;
const MAX_CMD_OUTPUT_CHARS = 32_000;
const MAX_TOOL_RESULT_CHARS = 64_000;
const MAX_PROXY_SAFE_MESSAGES = 360;
const MAX_SSE_LINE_CHARS = 5 * 1024 * 1024;
const MAX_STREAM_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_SECRET_SCAN_FILES = 64;
const MAX_EXTRACTED_SECRET_VALUES = 512;
const SKIP_DIRS = set('.git node_modules .next .turbo dist build .cache');

const toolDef = (name: string, description: string, properties: Record<string, { type: string; description: string }>, required?: string[]): DevApiToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, ...(required ? { required } : {}) } },
});

export const API_AGENT_READ_TOOLS: readonly DevApiToolDef[] = [
  toolDef('read_file', 'Read a UTF-8 text file inside the workspace with optional 1-based line offset and line limit.', {
    path: { type: 'string', description: 'File path relative to workspace root (or absolute path inside workspace).' },
    offset: { type: 'integer', description: '1-based starting line number (default 1).' },
    limit: { type: 'integer', description: 'Maximum number of lines to read (default 250, max 2000).' },
  }, ['path']),
  toolDef('list_dir', 'List files and directories inside a workspace directory.', {
    path: { type: 'string', description: 'Directory path relative to workspace root (default ".").' },
  }),
  toolDef('glob', 'Find files matching a glob pattern (e.g. "src/**/*.ts", "*.md") inside the workspace.', {
    pattern: { type: 'string', description: 'Glob pattern relative to workspace or path.' },
    path: { type: 'string', description: 'Optional subdirectory to search within (default ".").' },
  }, ['pattern']),
  toolDef('grep', 'Search text or regex pattern across workspace files (uses ripgrep when available).', {
    pattern: { type: 'string', description: 'Regular expression or literal string to search for.' },
    path: { type: 'string', description: 'Optional file or directory path inside workspace (default ".").' },
    glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.ts").' },
  }, ['pattern']),
];

export const API_AGENT_WRITE_TOOLS: readonly DevApiToolDef[] = [
  toolDef('write_file', 'Create or overwrite a file inside the workspace.', {
    path: { type: 'string', description: 'File path inside the workspace.' },
    content: { type: 'string', description: 'Full text content to write.' },
  }, ['path', 'content']),
  toolDef('edit_file', 'Apply an exact string replacement to an existing file inside the workspace. Fails if `old` is not found or matches multiple times unless `replace_all` is true.', {
    path: { type: 'string', description: 'File path inside the workspace.' },
    old: { type: 'string', description: 'Exact existing text to replace.' },
    new: { type: 'string', description: 'Replacement text.' },
    replace_all: { type: 'boolean', description: 'Replace every occurrence of `old` (default false).' },
  }, ['path', 'old', 'new']),
  toolDef('run_command', 'Execute a shell command inside the workspace directory.', {
    cmd: { type: 'string', description: 'Shell command to execute.' },
    timeout_s: { type: 'integer', description: 'Timeout in seconds (default 60, max 300).' },
  }, ['cmd']),
];

export const API_AGENT_ALL_TOOLS: readonly DevApiToolDef[] = [...API_AGENT_READ_TOOLS, ...API_AGENT_WRITE_TOOLS];

function resolvePhysicalPath(absPath: string, depth = 0): string | null {
  if (depth > 32) return null;
  try {
    const st = fsSync.lstatSync(absPath);
    if (st.isSymbolicLink()) return resolvePhysicalPath(path.resolve(fsSync.realpathSync.native(path.dirname(absPath)), fsSync.readlinkSync(absPath)), depth + 1);
    return fsSync.realpathSync.native(absPath);
  } catch {
    const parent = path.dirname(absPath);
    if (parent === absPath) return absPath;
    const pr = resolvePhysicalPath(parent, depth + 1);
    return pr ? path.join(pr, path.basename(absPath)) : null;
  }
}

export type ResolvedWorkspacePath =
  | { ok: true; abs: string; absRel: string; real: string; rel: string }
  | { ok: false; error: string };

export function resolveWorkspacePath(workspaceRoot: string, rawPath: string): ResolvedWorkspacePath {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return { ok: false, error: '유효하지 않은 경로예요.' };
  const trimmed = rawPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('$HOME')) return { ok: false, error: '작업 폴더 밖의 경로는 접근할 수 없어요.' };
  const rootAbs = path.resolve(workspaceRoot), rootReal = realOf(rootAbs);
  const abs = path.isAbsolute(trimmed || '.') ? path.resolve(trimmed || '.') : path.resolve(rootAbs, trimmed || '.');
  if (!withinDir(abs, rootAbs) && !withinDir(abs, rootReal)) return { ok: false, error: `작업 폴더 밖의 경로는 접근할 수 없어요: ${trimmed}` };
  const real = resolvePhysicalPath(abs);
  if (!real || !withinDir(real, rootReal)) return { ok: false, error: `심볼릭 링크가 작업 폴더 밖을 가리켜 거부했어요: ${trimmed}` };
  const absRel = (withinDir(abs, rootReal) ? path.relative(rootReal, abs) : path.relative(rootAbs, abs)) || '.';
  return { ok: true, abs, absRel, real, rel: path.relative(rootReal, real) || '.' };
}

const isGitMetaPath = (p: string) => p.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.git');
const isSecretWorkspacePath = (r: Extract<ResolvedWorkspacePath, { ok: true }>) => isSecretFilePath(r.rel) || isSecretFilePath(r.absRel);
const secretDisplayPath = (r: Extract<ResolvedWorkspacePath, { ok: true }>) => (isSecretFilePath(r.rel) ? r.rel : r.absRel);
const isGitMetaWorkspacePath = (r: Extract<ResolvedWorkspacePath, { ok: true }>) => isGitMetaPath(r.rel) || isGitMetaPath(r.absRel);
const modelContextWindow = (vendor: ApiVendor, model: string) => vendor === 'deepseek' ? (/(?:^|-)flash\b/i.test(model) ? 1_000_000 : 128_000) : vendor === 'kimi' ? 256_000 : undefined;
export const modelContextByteBudget = (vendor: ApiVendor, model: string) => Math.max(4_096, Math.floor((modelContextWindow(vendor, model) ?? 128_000) * 0.75) - 8_192) * 3;

function lineDiff(before: string, after: string, file: string): string {
  const a = before ? before.split('\n') : [], b = after ? after.split('\n') : [];
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.slice(head, a.length - tail), added = b.slice(head, b.length - tail);
  if (!removed.length && !added.length) return '';
  const out = [...(file ? [`@@ ${file}`] : []), ...a.slice(Math.max(0, head - 2), head).map((l) => ` ${l}`), ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ...a.slice(a.length - tail, a.length - tail + 2).map((l) => ` ${l}`)];
  return out.length > 120 ? [...out.slice(0, 120), `… (+${out.length - 120} lines)`].join('\n') : out.join('\n');
}

function expandGlobBraces(body: string, depth = 0): string[] | null {
  if (depth > 4) return null;
  let open = -1, close = -1, d = 0;
  const commas: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\') { i++; continue; }
    if (ch === '{') { if (d === 0 && open < 0) open = i; d++; }
    else if (ch === '}') { if (d > 0 && --d === 0 && open >= 0) { close = i; break; } }
    else if (ch === ',' && d === 1 && open >= 0) commas.push(i);
  }
  if (open < 0 || close < 0 || !commas.length) return [body];
  const prefix = body.slice(0, open), suffix = body.slice(close + 1), out: string[] = [];
  let prev = open + 1;
  for (const c of [...commas, close]) {
    const sub = expandGlobBraces(`${prefix}${body.slice(prev, c)}${suffix}`, depth + 1);
    if (!sub || out.length + sub.length > MAX_GLOB_BRACE_BRANCHES) return null;
    out.push(...sub); prev = c + 1;
  }
  return out;
}

function countGlobWildcards(pattern: string): number {
  let n = 0;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') { n++; while (pattern[i + 1] === '*') i++; }
    else if (pattern[i] === '?' || pattern[i] === '[') n++;
  }
  return n;
}

interface GlobMatcher { test(input: string): boolean }
function compileGlobMatcher(pattern: string, opts?: { ignoreCase?: boolean }): { ok: true; re: GlobMatcher } | { ok: false; error: string } {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (norm.length > MAX_GLOB_PATTERN_CHARS) return { ok: false, error: `glob 패턴이 너무 길어요 (최대 ${MAX_GLOB_PATTERN_CHARS}자).` };
  const branches = expandGlobBraces(norm);
  if (!branches) return { ok: false, error: `glob 중괄호 분기가 너무 복잡해요 (최대 ${MAX_GLOB_BRACE_BRANCHES}개).` };
  if (branches.some((b) => countGlobWildcards(b) > MAX_GLOB_WILDCARDS)) return { ok: false, error: `glob 패턴의 와일드카드가 너무 많아요 (최대 ${MAX_GLOB_WILDCARDS}개).` };
  const ic = Boolean(opts?.ignoreCase), pats = branches.map((b) => (ic ? b.toLowerCase() : b));
  try { for (const p of pats) path.posix.matchesGlob('x', p); } catch { return { ok: false, error: '유효하지 않은 glob 패턴이에요.' }; }
  return { ok: true, re: { test: (s) => { const v = ic ? s.toLowerCase() : s; return pats.some((p) => path.posix.matchesGlob(v, p)); } } };
}

function isReDoSRisky(pattern: string): boolean {
  if (pattern.length > 500 || /\\(?:[1-9]|k<)/.test(pattern)) return true;
  for (const m of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) if (Number(m[1]) > 100 || (m[2] && Number(m[2]) > 100)) return true;
  const stack: { q: boolean; a: boolean }[] = [];
  for (let i = 0, inClass = false; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { stack.push({ q: false, a: false }); continue; }
    if (ch === '|' && stack.length) { stack[stack.length - 1]!.a = true; continue; }
    if (ch === ')') {
      const top = stack.pop(), rep = '+*{'.includes(pattern[i + 1] ?? '');
      if (top && rep && (top.q || top.a)) return true;
      if (top && stack.length) { if (top.q || rep) stack[stack.length - 1]!.q = true; if (top.a) stack[stack.length - 1]!.a = true; }
      continue;
    }
    if ('+*{'.includes(ch) && stack.length) stack[stack.length - 1]!.q = true;
  }
  return false;
}

const isKernelSandboxEnabled = () => process.env.DEV_API_AGENT_SANDBOX === '1';
const buildSystemPrompt = (cwd: string, readOnly: boolean, plan: boolean) => [
  'You are an expert coding agent working directly inside the user\'s local repository.',
  `Workspace directory: ${cwd}`,
  plan ? 'You are in PLAN (read-only) mode. Only inspect files and propose a clear plan — do NOT modify files or run commands.'
    : readOnly ? 'You are in read-only mode. Inspect files and answer accurately without modifying files.'
    : 'All file tools are confined to the workspace and refuse secret files (.env*, *.pem, keys, keychains). run_command executes in the workspace with the normal user environment (real HOME, standard developer PATH, and outbound network) under policy checks; secret files, .git/hooks & .git/config, and dangerous/outside-workspace commands are auto-refused immediately with a reason, and outputs are secret-redacted.',
  'Always read relevant files before editing, keep edits minimal and exact, verify changes with tests/typechecks when appropriate, and reply concisely in the user\'s language.',
].join('\n');

const TOOL_NAME_MAP: Record<string, string> = { read_file: 'Read', list_dir: 'Glob', glob: 'Glob', grep: 'Grep', write_file: 'Write', edit_file: 'Edit', run_command: 'Bash' };
const toolSummary = (raw: string, args: Record<string, unknown>) => {
  const s = (k: string) => (typeof args[k] === 'string' ? args[k] as string : '');
  if (/^(read_file|write_file|edit_file|list_dir)$/.test(raw)) return clipText(s('path') || '.', 120);
  if (raw === 'glob') return clipText(s('pattern') || '*', 120);
  if (raw === 'grep') return clipText(s('path') ? `${s('pattern')} (${s('path')})` : s('pattern'), 120);
  if (raw === 'run_command') return clipText((s('cmd') || s('command')).replace(/\s+/g, ' ').trim(), 160);
  return clipText(JSON.stringify(args), 120);
};
const countOccurrences = (h: string, n: string) => { if (!n) return 0; let c = 0; for (let p = 0; (p = h.indexOf(n, p)) >= 0; p += n.length) c++; return c; };
const serializedMsgBytes = (m: DevApiChatMessage) => Buffer.byteLength(JSON.stringify(m), 'utf8') + 1;
const estimateMsgChars = (msgs: readonly DevApiChatMessage[]) => msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0) + (m.role === 'assistant' ? (m.reasoning_content?.length ?? 0) + (m.tool_calls?.reduce((a, t) => a + t.id.length + t.function.name.length + t.function.arguments.length + 32, 0) ?? 0) : 0), 0);
export const estimateRequestBytes = (messages: readonly DevApiChatMessage[], tools?: readonly DevApiToolDef[]) =>
  512 + (tools?.length ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0) + messages.reduce((a, m) => a + serializedMsgBytes(m), 0);
const sanitizeToolName = (raw: string) => { const t = raw.trim().slice(0, 64); return TOOL_NAME_RE.test(t) ? t : t.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z0-9]+/, '') || 'unknown_tool'; };
const uniqueToolCallId = (raw: string | undefined, iter: number, idx: number, used: Set<string>) => {
  const base = (raw ?? '').trim().slice(0, MAX_TOOL_CALL_ID_LEN) || `call_${iter}_${idx}`;
  let id = base;
  for (let s = 1; used.has(id); s++) id = `${base.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LEN - `_${s}`.length))}_${s}`;
  used.add(id);
  return id;
};

type ReadNoFollowResult = { ok: true; buf: Buffer; nlink: number } | { ok: false; reason: 'not_found' | 'is_dir' | 'symlink' | 'not_regular' | 'too_large' | 'error'; size?: number; code?: string };

async function readFileNoFollow(filePath: string, maxBytes: number): Promise<ReadNoFollowResult> {
  const c = fsSync.constants;
  let fh: fs.FileHandle;
  try { fh = await fs.open(filePath, c.O_RDONLY | c.O_NOFOLLOW | (c.O_NONBLOCK ?? 0)); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'not_found' : code === 'ELOOP' ? 'symlink' : code === 'EISDIR' ? 'is_dir' : code === 'ENXIO' ? 'not_regular' : 'error', code };
  }
  try {
    const st = await fh.stat();
    if (st.isDirectory()) return { ok: false, reason: 'is_dir' };
    if (!st.isFile()) return { ok: false, reason: 'not_regular' };
    if (st.size > maxBytes) return { ok: false, reason: 'too_large', size: st.size };
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const want = Math.min(65_536, maxBytes + 1 - total), chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === want ? chunk : chunk.subarray(0, bytesRead));
      if ((total += bytesRead) > maxBytes) return { ok: false, reason: 'too_large', size: total };
    }
    return { ok: true, buf: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total), nlink: st.nlink };
  } catch (e) { return { ok: false, reason: (e as NodeJS.ErrnoException)?.code === 'EISDIR' ? 'is_dir' : 'error' }; }
  finally { await fh.close(); }
}

async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  const check = async (): Promise<number | undefined> => {
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink()) throw Object.assign(new Error('symbolic link target'), { code: 'ELOOP' });
      if (st.isDirectory()) throw Object.assign(new Error('target is a directory'), { code: 'EISDIR' });
      if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
      return st.mode & 0o777;
    } catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined; throw e; }
  };
  const mode = await check(), c = fsSync.constants;
  const tmp = path.join(path.dirname(filePath), `.${clipBytes(path.basename(filePath), 120) || 'file'}.ax-tmp-${crypto.randomBytes(6).toString('hex')}`);
  const fh = await fs.open(tmp, c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW | (c.O_NONBLOCK ?? 0), mode ?? 0o666);
  let closed = false, renamed = false;
  try {
    const buf = Buffer.from(content, 'utf8');
    for (let w = 0; w < buf.length; ) { const { bytesWritten } = await fh.write(buf, w, buf.length - w, w); if (bytesWritten <= 0) throw new Error('short write'); w += bytesWritten; }
    if (mode !== undefined) await fh.chmod(mode);
    await fh.sync(); await fh.close(); closed = true;
    await check(); await fs.rename(tmp, filePath); renamed = true;
  } catch (e) {
    if (!closed) await fh.close().catch(() => undefined);
    if (!renamed) await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

async function ensureWorkspaceDirNoSymlink(rootReal: string, targetDir: string): Promise<boolean> {
  if (!withinDir(targetDir, rootReal)) return false;
  const rel = path.relative(rootReal, targetDir);
  if (!rel || rel === '.') return true;
  let cur = rootReal;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    if (seg === '.' || seg === '..') return false;
    cur = path.join(cur, seg);
    let st: fsSync.Stats | undefined;
    try { st = await fs.lstat(cur); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return false; }
    if (!st) {
      try { await fs.mkdir(cur); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return false; }
      try { st = await fs.lstat(cur); } catch { return false; }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  try { const r = fsSync.realpathSync.native(targetDir); return withinDir(r, rootReal) && r === targetDir; } catch { return false; }
}

const formatReadError = (res: Extract<ReadNoFollowResult, { ok: false }>, rel: string, mode: 'read' | 'edit' | 'write') =>
  res.reason === 'not_found' ? `Error: 파일을 찾을 수 없어요: ${rel}`
    : res.reason === 'is_dir' ? (mode === 'read' ? `Error: 디렉터리예요. list_dir("${rel}")를 사용해 주세요.` : mode === 'write' ? `Error: 디렉터리 경로에는 쓸 수 없어요: ${rel}` : `Error: 디렉터리는 수정할 수 없어요: ${rel}`)
    : res.reason === 'symlink' ? (mode === 'write' ? `Error: 심볼릭 링크 대상에는 쓸 수 없어요: ${rel}` : `Error: 심볼릭 링크 대상은 읽을 수 없어요: ${rel}`)
    : res.reason === 'not_regular' ? `Error: 일반 파일이 아니에요: ${rel}`
    : res.reason === 'too_large' ? (mode === 'write' ? `Error: 기존 파일이 너무 커서(${res.size} bytes) write_file로 덮어쓸 수 없어요: ${rel}` : `Error: 파일이 너무 커요 (${res.size} bytes${mode === 'read' ? `, 최대 ${MAX_READ_BYTES} bytes` : ''}).`)
    : mode === 'write' ? `Error: 기존 파일을 확인할 수 없어 덮어쓰기를 거부했어요: ${rel}` : `Error: 파일을 읽을 수 없어요: ${rel}`;

const formatWriteErrno = (err: unknown, rel: string) => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ELOOP' ? `Error: 심볼릭 링크 대상에는 쓸 수 없어요: ${rel}` : code === 'EISDIR' ? `Error: 디렉터리 경로에는 쓸 수 없어요: ${rel}` : (code === 'EINVAL' || code === 'ENXIO') ? `Error: 일반 파일이 아니에요: ${rel}` : null;
};

function summarizeBulkyToolCallArgs(tc: DevApiToolCall, thresholdBytes: number): DevApiToolCall {
  const raw = tc.function.arguments || '{}', argBytes = Buffer.byteLength(raw, 'utf8');
  if (argBytes <= thresholdBytes) return tc;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      const s: Record<string, unknown> = { omitted: true, ...(typeof p.path === 'string' ? { path: p.path } : {}) };
      if (tc.function.name === 'write_file') s.bytes = typeof p.content === 'string' ? Buffer.byteLength(p.content, 'utf8') : argBytes;
      else if (tc.function.name === 'edit_file') {
        const o = typeof p.old === 'string' ? p.old : typeof p.old_string === 'string' ? p.old_string : undefined;
        const n = typeof p.new === 'string' ? p.new : typeof p.new_string === 'string' ? p.new_string : undefined;
        if (o !== undefined) s.oldBytes = Buffer.byteLength(o, 'utf8');
        if (n !== undefined) s.newBytes = Buffer.byteLength(n, 'utf8');
      } else s.bytes = argBytes;
      return { ...tc, function: { ...tc.function, arguments: JSON.stringify(s) } };
    }
  } catch { /* fall through */ }
  return { ...tc, function: { ...tc.function, arguments: JSON.stringify({ omitted: true, bytes: argBytes }) } };
}

export function compactLoopMessages(messages: DevApiChatMessage[], maxBytes: number, currentUserIdx = 1, tools?: readonly DevApiToolDef[]): number {
  const sizes = messages.map(serializedMsgBytes);
  let total = 512 + (tools?.length ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0) + sizes.reduce((a, b) => a + b, 0);
  let userIdx = Math.max(1, Math.min(currentUserIdx, messages.length - 1));
  const replaceAt = (i: number, next: DevApiChatMessage) => { const ns = serializedMsgBytes(next); if (ns < sizes[i]!) { total += ns - sizes[i]!; messages[i] = next; sizes[i] = ns; } };
  const removeRange = (s: number, c: number) => { for (let k = s; k < s + c; k++) total -= sizes[k]!; messages.splice(s, c); sizes.splice(s, c); };
  const compactAt = (i: number) => {
    const m = messages[i]!;
    if (m.role !== 'assistant' || !m.tool_calls?.length) return;
    const nc = m.tool_calls.map((tc) => summarizeBulkyToolCallArgs(tc, 512));
    if (nc.some((tc, k) => tc !== m.tool_calls![k])) replaceAt(i, { ...m, tool_calls: nc });
  };
  if (total > maxBytes) {
    let last = messages.length, idx = messages.length - 1;
    if (idx > userIdx) { while (idx > userIdx && messages[idx]!.role === 'tool') idx--; if (idx > userIdx && messages[idx]!.role === 'assistant') last = idx; }
    for (let i = userIdx + 1; i < last && total > maxBytes; i++) {
      const m = messages[i]!;
      if (m.role === 'assistant') compactAt(i);
      else if (m.role === 'tool' && Buffer.byteLength(m.content, 'utf8') > 800) replaceAt(i, { ...m, content: `${clipBytes(m.content, 400)}\n…[이전 도구 출력 생략: 총 ${m.content.length}자]` });
    }
  }
  while (userIdx > 1 && (messages.length > MAX_PROXY_SAFE_MESSAGES || total > maxBytes)) {
    const pair = messages[1]!.role === 'user' && 2 < userIdx && messages[2]?.role === 'assistant';
    removeRange(1, pair ? 2 : 1); userIdx -= pair ? 2 : 1;
  }
  while (messages.length > MAX_PROXY_SAFE_MESSAGES || total > maxBytes) {
    const s = userIdx + 1; if (s >= messages.length) break;
    let e = s + 1; if (messages[s]!.role === 'assistant') while (e < messages.length && messages[e]!.role === 'tool') e++;
    if (e >= messages.length) break;
    removeRange(s, e - s);
  }
  if (total > maxBytes) for (let i = userIdx + 1; i < messages.length && total > maxBytes; i++) if (messages[i]!.role === 'assistant') compactAt(i);
  if (total > maxBytes) {
    const tis: number[] = []; let tb = 0;
    for (let i = userIdx + 1; i < messages.length; i++) if (messages[i]!.role === 'tool') { tis.push(i); tb += sizes[i]!; }
    if (tis.length) {
      const per = Math.max(256, Math.floor(Math.max(tis.length * 256, tb - (total - maxBytes)) / tis.length) - 160);
      for (const raw of [Math.max(128, Math.floor(per * 0.75)), 200]) {
        for (const i of tis) {
          if (total <= maxBytes) break;
          const m = messages[i]!;
          if (m.role === 'tool' && Buffer.byteLength(m.content, 'utf8') > raw + 64) replaceAt(i, { ...m, content: `${clipBytes(m.content, raw)}\n…[컨텍스트 용량 상한으로 도구 출력 생략: 총 ${m.content.length}자]` });
        }
      }
    }
  }
  return userIdx;
}

interface ParsedModelTurn { text: string; reasoning: string; toolCalls: DevApiToolCall[]; finishReason?: string; streamTruncated?: boolean; usage?: OpenAiUsageRaw }
const isSensitiveEnvKey = (k: string) => k !== 'SSH_AUTH_SOCK' && SENSITIVE_ENV_RE.test(k);
const stripGroup = (s: string) => s.replace(/^[({]+/, '').replace(/[)}]+$/, '');

// --- Unified shell/secret/git-meta/outside-workspace pre-check reusing policy.ts ---

const SEARCH_PATTERN_VERBS = set('rg grep egrep fgrep');
const INLINE_CODE_VERBS = set('node nodejs python python3 perl ruby php deno bun tsx ts-node');
const TEST_OR_PKG_VERBS = set('vitest jest mocha pytest playwright npx pnpm npm yarn bun pnpx dlx');
const NON_PATH_ATTACHED_FLAG_RE = /^--?(?:grep|message|regexp|eval|print|format|pretty|testNamePattern|title|body|notes|glob|iglob|exclude|exclude-dir|include|color|type|type-not|context|max-count|max-depth|threads|max-columns|sort|sortr|max-filesize|base|public-path)=/i;
const OUTSIDE_DIR_ENV_VAR_RE = /\$\{?(?:TMPDIR|NVM_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME|PWD|OLDPWD|dirstack)\b/i;

function classifyNonPathArgs(verb: string, rest: readonly string[]): { skip: Set<number>; code: Set<number> } {
  const skip = new Set<number>(), code = new Set<number>();
  const scanFlags = (start: number, valRe: RegExp, attRe: RegExp, target: Set<number>) => {
    for (let i = start; i < rest.length && rest[i] !== '--'; i++) {
      if (valRe.test(rest[i]!)) { if (i + 1 < rest.length) target.add(++i); }
      else if (attRe.test(rest[i]!)) target.add(i);
    }
  };
  const scanSearch = (start: number) => {
    let hasPat = false, stop = false;
    for (let i = start; i < rest.length; i++) {
      const a = rest[i]!;
      if (!stop && a === '--') { stop = true; continue; }
      if (!stop && a.startsWith('-') && a !== '-') {
        if (a === '-e' || a === '--regexp') { hasPat = true; if (i + 1 < rest.length) skip.add(++i); }
        else if (a.startsWith('--regexp=') || /^-e.+/.test(a)) { hasPat = true; skip.add(i); }
        else if (a === '-f' || a === '--file') { hasPat = true; i++; }
        else if (/^-(?:g|t|T|A|B|C|m|d|j)$|^--(?:glob|iglob|type|type-not|context|max-count|color|max-depth|threads|max-columns|sort|sortr|max-filesize|include|exclude|exclude-dir)$/.test(a)) { if (i + 1 < rest.length) skip.add(++i); }
        else if (/^--(?:glob|iglob|type|type-not|context|max-count|max-depth|threads|max-columns|sort|sortr|max-filesize|color|include|exclude|exclude-dir)=|^-[gtTdj].+/.test(a)) skip.add(i);
        continue;
      }
      if (!hasPat) { skip.add(i); hasPat = true; }
    }
  };
  if (verb === 'echo' || verb === 'printf') { rest.forEach((_, i) => skip.add(i)); }
  else if (SEARCH_PATTERN_VERBS.has(verb)) scanSearch(0);
  else if (verb === 'jq' || /^(?:g|m|n)?awk$/.test(verb) || verb === 'sed') {
    let hasExpr = false, stop = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!stop && a === '--') { stop = true; continue; }
      if (!stop && a.startsWith('-') && a !== '-') {
        if (a === '-f' || a === '--from-file' || a === '--file') { hasExpr = true; i++; }
        else if (verb === 'sed' && (a.startsWith('--file=') || /^-f.+/.test(a))) hasExpr = true;
        else if (verb === 'sed' && (a === '-e' || a === '--expression')) { hasExpr = true; if (i + 1 < rest.length) skip.add(++i); }
        else if (verb === 'sed' && (a.startsWith('--expression=') || /^-e.+/.test(a))) { hasExpr = true; skip.add(i); }
        else if (verb === 'sed' && a === '-i' && i + 1 < rest.length && (rest[i + 1] === '' || /^\.[A-Za-z0-9_-]+$/.test(rest[i + 1]!))) skip.add(++i);
        else if (verb === 'jq' && (a === '--arg' || a === '--argjson')) { if (i + 1 < rest.length) skip.add(i + 1); if (i + 2 < rest.length) skip.add(i + 2); i += 2; }
        else if (verb === 'jq' && (a === '--slurpfile' || a === '--rawfile')) i += 2;
        else if (/awk$/.test(verb) && (a === '-F' || a === '-v')) { if (i + 1 < rest.length) skip.add(++i); }
        continue;
      }
      if (!hasExpr) { skip.add(i); hasExpr = true; if (verb !== 'sed') break; }
    }
  } else if (verb === 'git') {
    let k = 0;
    while (k < rest.length && rest[k]!.startsWith('-')) k += /^(-[Cc]|--(?:git-dir|work-tree|namespace))$/.test(rest[k]!) && k + 1 < rest.length ? 2 : 1;
    const sub = rest[k];
    if (sub === 'grep') scanSearch(k + 1);
    else if (/^(commit|tag|notes)$/.test(sub ?? '')) scanFlags(k + 1, /^(-[A-Za-z]*m|--message)$/, /^(--message=|-[A-Za-z]*m.+)/, skip);
    else if (/^(log|rev-list|shortlog|reflog|blame|diff|show)$/.test(sub ?? '')) scanFlags(k + 1, /^(--grep|-S|-G|--author|--committer|--format|--pretty)$/, /^(--(?:grep|author|committer|format|pretty)=|-[SG].+)/, skip);
  } else if (TEST_OR_PKG_VERBS.has(verb)) {
    scanFlags(0, /^(-t|--testNamePattern|-g|--grep|-k)$/, /^(--(?:testNamePattern|grep)=|-[tgk].+)/, skip);
    if (verb === 'bun') scanFlags(0, /^(-e|--eval|-p|--print)$/, /^--(eval|print)=/, code);
  } else if (verb === 'gh') {
    const isApi = rest[0] === 'api';
    let skippedEp = false;
    for (let i = isApi ? 1 : 0; i < rest.length && rest[i] !== '--'; i++) {
      const a = rest[i]!;
      if (/^(-[tb]|--title|--body|--notes)$/.test(a) || (isApi && /^(-[qfFHX]|--jq|--raw-field|--field|--header|--method)$/.test(a))) { if (i + 1 < rest.length) skip.add(++i); }
      else if (/^--(title|body|notes)=/.test(a) || (isApi && /^--(jq|raw-field|field|header|method)=/.test(a))) skip.add(i);
      else if (isApi && !a.startsWith('-') && !skippedEp) { skip.add(i); skippedEp = true; }
    }
  } else if (INLINE_CODE_VERBS.has(verb)) {
    if (verb === 'deno' && rest[0] === 'eval') {
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === '--') { if (i + 1 < rest.length) code.add(i + 1); break; }
        if (!rest[i]!.startsWith('-')) { code.add(i); break; }
      }
    } else {
      const f = verb === 'php' ? /^-[rRBE]$/ : verb === 'perl' ? /^-[eE]$/ : /^python/.test(verb) ? /^-c$/ : verb === 'ruby' ? /^-e$/ : /^(-[ep]|--eval|--print)$/;
      scanFlags(0, f, /^--(eval|print)=/, code);
    }
  }
  return { skip, code };
}

const SECRET_FILE_PATH_RE = new RegExp([
  String.raw`(^|[/\\*])\.env(?:rc)?(?!\.(example|sample|template|dist)$)(\.[\w.-]+)?($|[/\\*])`,
  String.raw`(^|[/\\])[^/\\\s'"]+\.(pem|key|p12|pfx|keystore|jks|mobileprovision|p8)$`,
  String.raw`(^|[/\\])(id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|\.)`,
  String.raw`(^|[/\\])\.(ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc|git-credentials)(?:[/\\]|$)`,
  String.raw`(^|[/\\._-])(credentials?|secrets?)\.(json|ya?ml|toml|txt|plist)$`,
  String.raw`\.claude/\.credentials|\.codex/auth\.json|\.gemini/oauth|(^|[/\\._-])auth\.json$`,
].join('|'), 'i');
const SECRET_KEYCHAIN_FILE_RE = /(?:\.keychain(?:-db)?$|(?:^|[/\\._-])keychain[^/\\]*\.(?:txt|json|ya?ml|toml|plist|xml|csv|dump|bak|backup|old|raw|bin|db|sqlite3?|log|out|env|cfg|conf|ini)$|(?:^|[/\\._-])keychain[_.-](?:dump|export|backup|bak|secrets?|creds?|credentials?|passwords?)$)/i;
const SOURCE_KV_ONLY_EXTS = set('.ts .tsx .mts .cts .js .jsx .mjs .cjs .py .rb .go .rs .java .kt .kts .swift .scala .c .cc .cpp .cxx .h .hh .hpp .cs .php .lua .zig .ex .exs .erl .dart .sh .bash .zsh .fish .ps1 .md .mdx .rst .adoc .html .htm .css .scss .sass .less .svg .vue .svelte .sql .graphql .gql .proto');
const RAW_SECRET_FILE_EXTS = set('.pem .key .p8 .p12 .pfx .token .secret .asc .gpg');
const RAW_SECRET_BASENAME_RE = /^(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|\.git-credentials|\.npmrc|\.yarnrc|\.pypirc)$/i;
const isSourceKvOnlyFile = (rel: string) => SOURCE_KV_ONLY_EXTS.has(path.extname(rel).toLowerCase());
const isSkippedSecretValueFile = (rel: string) => { const e = path.extname(rel).toLowerCase(); return e === '.lock' || e === '.map'; };
const isNodeModulesHardlinkExempt = (rel: string) => { const n = rel.replace(/\\/g, '/'); return n === 'node_modules' || n.startsWith('node_modules/') || n.includes('/node_modules/'); };
const hasNulByte = (buf: Buffer) => buf.subarray(0, 8192).includes(0);
const isSecretFilePath = (p: string) => Boolean(p && !SYSTEM_CA_BUNDLE_EXACT_RE.test(p) && (SECRET_FILE_PATH_RE.test(p) || (SECRET_KEYCHAIN_FILE_RE.test(p) && !isSourceKvOnlyFile(p))));

const AX_ENV_ACCESS_RE = /(?:\$\{?AX_[A-Z0-9_]+\}?|\b(?:process\.env|os\.environ|ENV)\s*(?:\.\s*|\[\s*['"])AX_[A-Z0-9_]+\b)/;
const AX_SHELL_VAR_RE = /\$\{?AX_[A-Z0-9_]+\}?/;
const SECRET_CLI_SECURITY_RE = /^(find|dump|export|add|delete)-(generic|internet)?-?password\b|^(find|dump|export)-(certificate|keychain|identity)\b/i;
const SECRET_CLI_GH_AUTH_RE = /^auth\s+(token|status\s+--show-token|refresh|login|logout)\b/i;
const GIT_META_PATH_RE = /(?:^|[/\\])\.git\/(?:hooks|config(?:\.worktree)?)(?:$|[/\\])/i;
const GIT_DANGEROUS_CONFIG_KEY_RE = /^(?:core\.(?:hooksPath|fsmonitor|pager|editor|sshCommand|askPass|gitProxy|worktree)|credential\.helper|diff\.external|sequence\.editor|merge\.tool|include\.path|includeIf\.[^=\s]+\.path|gpg(?:\.[^=\s]+)?\.program|uploadpack\.packObjectsHook|filter\.[^=\s]+\.(?:clean|smudge|process))$/i;
const GIT_DANGEROUS_ENV_ASSIGN_RE = /^(?:GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|GLOBAL|SYSTEM)|GIT_(?:SSH_COMMAND|EXTERNAL_DIFF|PROXY_COMMAND))=/i;
const GIT_ALIAS_OR_COPY_VERBS = set('ln cp mv install rsync');
const STDIO_DEVICES = set('/dev/null /dev/stdout /dev/stderr /dev/fd/1 /dev/fd/2');
const WRITE_REDIR_OPS = set('> >> >| &> &>> &>| <>');
const SYSTEM_CA_ALLOWED_DIRS = ['/etc/ssl', '/private/etc/ssl', '/opt/homebrew/etc/ca-certificates', '/opt/homebrew/Cellar/ca-certificates', '/usr/local/etc/ca-certificates', '/usr/local/Cellar/ca-certificates'] as const;
const SECRET_DOT_PROBES = ['.env', '.env.local', '.env.production', '.envrc', '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials'];
const SECRET_BARE_PROBES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'keychain_dump', 'keychain.dump'];
const SECRET_NAMED_PROBES = ['credentials.json', 'credential.json', 'secrets.json', 'secret.json', 'secrets.yaml', 'secrets.yml', 'auth.json', 'keychain.txt', 'keychain.json'];
const SECRET_EXTS = ['pem', 'key', 'p12', 'pfx', 'keystore', 'jks', 'mobileprovision', 'p8', 'keychain', 'keychain-db'];

function globMatchesTarget(tok: string, mode: 'secret' | 'git'): boolean {
  if (!tok || !/[*?[]/.test(tok)) return false;
  if (tok.length > MAX_GLOB_PATTERN_CHARS || countGlobWildcards(tok) > MAX_GLOB_WILDCARDS) return true;
  const segs = tok.split('/').filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (mode === 'git') {
      const isGit = seg.toLowerCase() === '.git' || ((seg.startsWith('.') || seg.startsWith('[')) && (() => { const c = compileGlobMatcher(seg, { ignoreCase: true }); return !c.ok || c.re.test('.git'); })());
      if (isGit) {
        const nxt = segs[i + 1];
        if (!nxt || /^(hooks|config(\.worktree)?)$/i.test(nxt)) return true;
        if (/[*?[]/.test(nxt)) { const c = compileGlobMatcher(nxt, { ignoreCase: true }); if (!c.ok || ['hooks', 'config', 'config.worktree'].some((k) => c.re.test(k))) return true; }
      }
      continue;
    }
    if (!/[*?[]/.test(seg) || /^[*?]+(?:\.[*?]+)?$/.test(seg)) continue;
    const c = compileGlobMatcher(seg, { ignoreCase: true });
    if (!c.ok) return true;
    if ((seg.startsWith('.') || seg.startsWith('[')) && SECRET_DOT_PROBES.some((p) => c.re.test(p))) return true;
    if (!seg.startsWith('.') && i === segs.length - 1) {
      if (SECRET_BARE_PROBES.some((p) => c.re.test(p))) return true;
      const dot = seg.lastIndexOf('.');
      if (dot >= 0) {
        const ext = seg.slice(dot + 1);
        if (ext && !/^[*?]+$/.test(ext)) { const ec = compileGlobMatcher(ext, { ignoreCase: true }); if (!ec.ok || SECRET_EXTS.some((e) => ec.re.test(e))) return true; }
        if (!/^[*?]+\.[^*?[]+$/.test(seg) && SECRET_NAMED_PROBES.some((p) => c.re.test(p))) return true;
      }
    }
  }
  return false;
}

const inlineCodeMatches = (code: string, pred: (s: string) => boolean, axEnv = false) =>
  (axEnv && AX_ENV_ACCESS_RE.test(code)) || [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`/g)].some((m) => {
    const lit = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    return Boolean(lit && !/[(){}\[\];=,<>`]/.test(lit) && pred(lit));
  });

const tokenMatchesPath = (tok: string, pred: (p: string) => boolean, verb = '') => {
  if (!tok) return false;
  if (pred(tok)) return true;
  if (tok.startsWith('-')) {
    if (NON_PATH_ATTACHED_FLAG_RE.test(tok)) return false;
    const eq = tok.indexOf('=');
    return (eq > 0 && pred(tok.slice(eq + 1))) || Boolean(/^-[A-Za-z](.+)$/.exec(tok)?.[1] && pred(/^-[A-Za-z](.+)$/.exec(tok)![1]!));
  }
  return verb === 'git' && tok.includes(':') && pred(tok.slice(tok.indexOf(':') + 1));
};

const isDangerousGitConfigEntry = (k: string, v?: string) => {
  const key = k.trim();
  if (!key || (key.toLowerCase() === 'core.fsmonitor' && v !== undefined && /^(?:false|0|no|off)$/i.test(v.trim()))) return false;
  return GIT_DANGEROUS_CONFIG_KEY_RE.test(key) || (/^alias\.[^=\s]+$/i.test(key) && Boolean(v?.trimStart().startsWith('!')));
};

function checkUnquotedGlobBrace(cmd: string, mode: 'secret' | 'git'): boolean {
  let quote: "'" | '"' | null = null, cur = '', hasGlob = false, hasBrace = false;
  const pred = mode === 'secret' ? isSecretFilePath : (s: string) => GIT_META_PATH_RE.test(s);
  const check = () => {
    const raw = cur, g = hasGlob, b = hasBrace;
    cur = ''; hasGlob = false; hasBrace = false;
    if (!raw || (!g && !b)) return false;
    if (b) {
      const exp = expandGlobBraces(raw);
      if (exp === null) return true;
      if (exp.length > 1 || exp[0] !== raw) return exp.some((c) => pred(c) || (g && globMatchesTarget(c, mode)));
    }
    return g && raw.split(',').some((t) => globMatchesTarget(t, mode));
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) { const n = cmd[++i]!; if (n === '\r' && cmd[i + 1] === '\n') i++; else if (n !== '\n') cur += n; }
      else if (ch === '"') quote = null; else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { const n = cmd[++i]!; if (n === '\r' && cmd[i + 1] === '\n') i++; else if (n !== '\n') cur += n; continue; }
    if (/[\s|;&<>()=]/.test(ch)) { if (check()) return true; continue; }
    if ('*?['.includes(ch)) hasGlob = true;
    if (ch === '{') hasBrace = true;
    cur += ch;
  }
  return check();
}

function inspectRunCommand(cmd: string, cwdAbs: string, rootReal: string, extraDirs: readonly string[], home: string) {
  let secret = hasBareEnvOrPrintenvVerb(cmd), gitMeta = false, recursiveSecretRead = false, foundOutside = false, touchesSensitive = false;
  const scopes = new Set<string>();
  const homeAbs = path.resolve(home), homeReal = realOf(homeAbs);
  const allowedRoots = [cwdAbs, ...extraDirs, ...STDIO_DEVICES].map((r) => path.resolve(r)), allowedRealRoots = allowedRoots.map(realOf);
  const isAllowed = (p: string) => STRICT_EXEC_DIRS.some((d) => withinDir(p, d)) || STRICT_CELLAR_BIN_RE.test(p) || allowedRoots.some((r) => withinDir(p, r)) || allowedRealRoots.some((r) => withinDir(p, r));
  const classifyOutside = (target: string) => {
    foundOutside = true;
    if (target === homeAbs || target === homeReal) { touchesSensitive = true; return; }
    if (withinDir(target, homeAbs) || withinDir(target, homeReal)) {
      const f = path.relative(withinDir(target, homeReal) ? homeReal : homeAbs, target).split(path.sep)[0] ?? '';
      if (!f || f.startsWith('.')) touchesSensitive = true; else scopes.add(`~/${f}`);
      return;
    }
    const f = target.replace(/^\/private\/(tmp|var|etc)(?=\/|$)/, '/$1').split('/').filter(Boolean)[0];
    if (!f) touchesSensitive = true; else scopes.add(`/${f}`);
  };
  const checkPathAt = (w: string, base: string) => {
    const rel = expandHome(w.replace(/^\$\{?HOME\}?/, '~'), home), abs = path.resolve(base, rel);
    let phys = path.isAbsolute(rel) ? '/' : realOf(base);
    const segs = rel.split('/');
    for (const [i, s] of segs.entries()) {
      if (!s || s === '.') continue;
      if (s === '..') { phys = path.dirname(phys); continue; }
      if (/[*?[]/.test(s) && segs.slice(i + 1).includes('..')) { foundOutside = true; touchesSensitive = true; return; }
      phys = realOf(path.join(phys, s));
    }
    if (!isAllowed(abs)) classifyOutside(abs);
    if (!isAllowed(phys)) classifyOutside(phys);
  };
  const checkOutsideWord = (raw: string, dynamic: boolean, cwds: Iterable<string>) => {
    const w = raw.trim();
    if (!w || /^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return;
    if (/^file:/i.test(w) || (dynamic && (OUTSIDE_DIR_ENV_VAR_RE.test(w) || /^~(?![/\s]|$)/.test(w)))) { foundOutside = true; touchesSensitive = true; return; }
    const checkOne = (c: string) => {
      if (!c || /^[a-z][a-z0-9+.-]*:\/\//i.test(c) || (/\s/.test(c) && !/^(?:\/|~\/|\$\{?HOME\}?\/|\.{1,2}\/)/.test(c))) return;
      if (!(c.includes('/') || c === '..' || /^(~|\$\{?HOME\}?)(?:$|\/)/.test(c))) return;
      if (c.startsWith('/')) { const top = path.normalize(c).split('/')[1] ?? ''; if (top && !fsSync.existsSync(`/${top}`)) return; }
      if (/^(\/|~|\$)/.test(c)) checkPathAt(c, cwdAbs); else for (const b of cwds) checkPathAt(c, b);
    };
    checkOne(w);
    if (w.startsWith('-') && !NON_PATH_ATTACHED_FLAG_RE.test(w)) {
      const eq = w.indexOf('=');
      if (eq > 0) checkOne(w.slice(eq + 1));
      else { const opt = /^-+([A-Za-z]+)(.+)$/.exec(w); if (opt) for (let k = 0; k <= opt[1]!.length; k++) checkOne(opt[1]!.slice(k) + opt[2]!); }
    }
  };
  const checkGitDir = (val: string, base: string) => {
    if (!val) return;
    if (globMatchesTarget(val, 'git')) { gitMeta = true; return; }
    const abs = path.resolve(base, val);
    if (isGitMetaPath(path.relative(rootReal, abs)) || isGitMetaPath(path.relative(rootReal, realOf(abs)))) gitMeta = true;
  };

  const walk = (src: string, initCwds: Iterable<string>, depth: number, inCmdSub = false): { finalCwds: Set<string>; allCwds: Set<string> } => {
    if (!secret && checkUnquotedGlobBrace(src, 'secret')) secret = true;
    if (!gitMeta && checkUnquotedGlobBrace(src, 'git')) gitMeta = true;
    const tracker = createConfinedCwdTracker(initCwds), allCwds = new Set(initCwds);
    const record = (cs: Iterable<string>) => { for (const c of cs) { allCwds.add(c); if (allCwds.size > 32) { foundOutside = true; touchesSensitive = true; return; } } };
    let sawCdpath = false, prevOp: string | null = null;
    const segs = parseShellSegmentsWithNested(src);
    for (let si = 0; si < segs.length; si++) {
      const ns = segs[si]!, cleaned = ns.words.map((w) => stripGroup(w.value)).filter(Boolean);
      if (cleaned.some((w) => w.startsWith('CDPATH='))) sawCdpath = true;
      for (let wi = 0; wi < ns.verbIdx && wi < ns.words.length; wi++) if (GIT_DANGEROUS_ENV_ASSIGN_RE.test(ns.words[wi]!.value)) gitMeta = true;
      for (const r of ns.redirs) {
        if (isSecretFilePath(r.target) || (r.dynamic && AX_SHELL_VAR_RE.test(r.outerTarget || r.target))) secret = true;
        if (GIT_META_PATH_RE.test(r.target)) gitMeta = true;
        if (WRITE_REDIR_OPS.has(r.op) && r.target && !r.target.startsWith('&') && !STDIO_DEVICES.has(r.target)) for (const b of tracker.curCwds) checkGitDir(r.target, b);
        checkOutsideWord(r.outerTarget || r.target, r.dynamic, tracker.curCwds);
      }
      const verb = !ns.queryOnly && ns.verbIdx < ns.words.length ? path.basename(stripGroup(ns.words[ns.verbIdx]!.value)).toLowerCase() : '';
      const restWords = !ns.queryOnly && ns.verbIdx < ns.words.length ? ns.words.slice(ns.verbIdx + 1) : [];
      const rest = restWords.map((w) => w.value);
      if (verb === 'pushd' || verb === 'popd') { foundOutside = true; touchesSensitive = true; }
      if ((verb === 'security' && SECRET_CLI_SECURITY_RE.test(rest.join(' '))) || ((verb === 'gh' || verb === 'glab') && SECRET_CLI_GH_AUTH_RE.test(rest.join(' '))) || verb === '1password' || (verb === 'op' && /^(read|item|signin)$/i.test(rest[0] ?? ''))) secret = true;
      if ((verb === 'export' || verb === 'declare' || verb === 'typeset') && rest.some((a) => GIT_DANGEROUS_ENV_ASSIGN_RE.test(a))) gitMeta = true;
      if (verb === 'tee') {
        let stop = false;
        for (const a of rest) { if (!stop && a === '--') stop = true; else if ((stop || !a.startsWith('-')) && !STDIO_DEVICES.has(a)) for (const b of tracker.curCwds) checkGitDir(a, b); }
      }
      if ((verb === 'echo' || verb === 'printf') && (ns.op === '|' || ns.op === '|&')) {
        const nxt = segs[si + 1], nv = nxt && !nxt.queryOnly && nxt.verbIdx < nxt.words.length ? path.basename(stripGroup(nxt.words[nxt.verbIdx]!.value)).toLowerCase() : '';
        if (INLINE_CODE_VERBS.has(nv) && rest.some((a) => inlineCodeMatches(a, isSecretFilePath, true))) secret = true;
      }

      let cdTargetAbs: ((b: string) => string) | null = null, cdNeg = false;
      const cd = parseConfinedCdTarget(cleaned);
      if (cd.kind === 'invalid' || (cd.kind === 'target' && sawCdpath)) { foundOutside = true; touchesSensitive = true; }
      else if (cd.kind === 'target') {
        const t = cd.target, tw = ns.words.find((w) => w.value === t);
        if (tw?.dynamic && OUTSIDE_DIR_ENV_VAR_RE.test(t)) { foundOutside = true; touchesSensitive = true; }
        else if (!tw?.dynamic || !t.includes('$')) {
          if (/^(\/|~|\$)/.test(t)) checkPathAt(t, cwdAbs); else for (const b of tracker.curCwds) checkPathAt(t, b);
          const exp = expandHome(t.replace(/^\$\{?HOME\}?/, '~'), home);
          for (const b of tracker.curCwds) checkGitDir(exp, b);
          cdTargetAbs = (b) => path.resolve(b, exp); cdNeg = cd.negated;
        }
      }
      let scriptCwds = tracker.curCwds;
      if (ns.envChdirs.length) {
        let curCh = new Set(tracker.curCwds);
        for (const ch of ns.envChdirs) {
          if (ch.dynamic && OUTSIDE_DIR_ENV_VAR_RE.test(ch.value)) { foundOutside = true; touchesSensitive = true; break; }
          if (globMatchesTarget(ch.value, 'git')) gitMeta = true;
          if (!ch.dynamic || !ch.value.includes('$')) {
            if (/^(\/|~|\$)/.test(ch.value)) checkPathAt(ch.value, cwdAbs); else for (const b of curCh) checkPathAt(ch.value, b);
            const exp = expandHome(ch.value.replace(/^\$\{?HOME\}?/, '~'), home);
            for (const b of curCh) checkGitDir(exp, b);
            curCh = new Set([...curCh].map((b) => path.resolve(b, exp))); record(curCh);
          }
        }
        scriptCwds = curCh;
      }
      if (verb === 'git') {
        let k = 0;
        while (k < rest.length && rest[k]!.startsWith('-')) {
          const a = rest[k]!;
          if ((a === '-c' && k + 1 < rest.length) || /^-c.+/.test(a)) { const kv = a === '-c' ? rest[++k]! : a.slice(2), eq = kv.indexOf('='); if (isDangerousGitConfigEntry(eq >= 0 ? kv.slice(0, eq) : kv, eq >= 0 ? kv.slice(eq + 1) : undefined)) gitMeta = true; }
          else if ((a === '--config-env' && k + 1 < rest.length) || a.startsWith('--config-env=')) { if (isDangerousGitConfigEntry((a === '--config-env' ? rest[++k]! : a.slice(13)).split('=')[0] ?? '')) gitMeta = true; }
          else if (/^(-C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)$/.test(a) && k + 1 < rest.length) k++;
          k++;
        }
        const sub = rest[k];
        if (sub === 'archive') recursiveSecretRead = true;
        else if (sub === 'cat-file' || sub === 'show') {
          for (const a of rest.slice(k + 1)) {
            if (sub === 'cat-file' && (/^--batch(?:$|-all-objects$|-command$|=)/.test(a) || /^-[A-Za-z]*p[A-Za-z]*$/.test(a))) recursiveSecretRead = true;
            if (!a.startsWith('-') && a.includes(':') && isSecretFilePath(a.slice(a.indexOf(':') + 1))) recursiveSecretRead = true;
          }
        } else if (sub === 'config') {
          const pos: string[] = [];
          for (let i = k + 1; i < rest.length; i++) {
            const a = rest[i]!;
            if (a === '--') { pos.push(...rest.slice(i + 1)); break; }
            if (a === '-f' || a === '--file' || a === '--blob') { if (i + 1 < rest.length && tokenMatchesPath(rest[++i]!, (s) => GIT_META_PATH_RE.test(s))) gitMeta = true; }
            else if (a.startsWith('--file=')) { if (tokenMatchesPath(a.slice(7), (s) => GIT_META_PATH_RE.test(s))) gitMeta = true; }
            else if (!a.startsWith('-')) pos.push(a);
          }
          const off = pos[0] && /^(?:set|get|unset|list|rename-section|remove-section)$/i.test(pos[0]) ? 1 : 0;
          if (pos[off] && isDangerousGitConfigEntry(pos[off]!, pos[off + 1])) gitMeta = true;
        }
      }
      if (GIT_ALIAS_OR_COPY_VERBS.has(verb)) {
        let stop = false;
        for (let k = 0; k < rest.length; k++) {
          const a = rest[k]!.replace(/[)}]+$/, '');
          if (!a) continue;
          if (!stop && a === '--') { stop = true; continue; }
          if (!stop && a.startsWith('-') && a !== '-') {
            if (verb === 'rsync' && /^(--exclude|--include|--filter|-f)$/.test(a)) { k++; continue; }
            if (verb === 'rsync' && /^(--(?:exclude|include|filter)=|-f.+)/.test(a)) continue;
            const tv = /^--(?:target-directory|backup-dir|compare-dest|copy-dest|link-dest|temp-dir|partial-dir|files-from|exclude-from|include-from)=(.+)/.exec(a)?.[1] ?? /^-[A-Za-z]*t(.+)$/.exec(a)?.[1];
            if (tv) for (const b of scriptCwds) checkGitDir(tv, b);
            continue;
          }
          for (const b of scriptCwds) checkGitDir(a, b);
        }
      }
      const { skip, code } = verb && !(inCmdSub && (verb === 'echo' || verb === 'printf')) ? classifyNonPathArgs(verb, rest) : { skip: new Set<number>(), code: new Set<number>() };
      const skipWord = new Set<number>([...ns.scriptWordIndices, ...ns.envChdirWordIndices, ...[...skip, ...code].map((i) => ns.verbIdx + 1 + i)]);
      for (let i = 0; i < restWords.length; i++) {
        const w = restWords[i]!;
        if (w.dynamic && AX_SHELL_VAR_RE.test(w.outerValue || w.value) && !SEARCH_PATTERN_VERBS.has(verb)) secret = true;
        if ((w.value.startsWith('--eval=') && INLINE_CODE_VERBS.has(verb)) || code.has(i)) {
          const c = w.value.startsWith('--eval=') && INLINE_CODE_VERBS.has(verb) ? w.value.slice(7) : w.value;
          if (inlineCodeMatches(c, isSecretFilePath, true)) secret = true;
          if (inlineCodeMatches(c, (s) => GIT_META_PATH_RE.test(s))) gitMeta = true;
          continue;
        }
        if (skip.has(i)) continue;
        if (tokenMatchesPath(w.value, isSecretFilePath, verb)) secret = true;
        if (tokenMatchesPath(w.value, (s) => GIT_META_PATH_RE.test(s))) gitMeta = true;
      }
      for (let wi = 0; wi < ns.words.length; wi++) {
        if (skipWord.has(wi) || (wi < ns.verbIdx && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ns.words[wi]!.value))) continue;
        const w = ns.words[wi]!;
        checkOutsideWord(w.outerValue || w.value, Boolean(w.dynamic), wi >= ns.verbIdx ? scriptCwds : tracker.curCwds);
      }
      if (depth < MAX_NESTED_SHELL_DEPTH) {
        for (const e of ns.scripts) {
          const inner = walk(e.script, scriptCwds, depth + 1, e.kind === 'cmdsub');
          record(inner.allCwds);
          if (e.kind === 'subshell' && ns.extraArgs.length) {
            for (const arg of ns.extraArgs) {
              checkOutsideWord(arg, false, inner.allCwds);
              if (isSecretFilePath(arg) || globMatchesTarget(arg, 'secret')) secret = true;
              if (GIT_META_PATH_RE.test(arg) || globMatchesTarget(arg, 'git')) gitMeta = true;
              const exp = expandGlobBraces(arg);
              if (exp === null) { secret = true; gitMeta = true; }
              else if (exp.length > 1) {
                if (exp.some((c) => isSecretFilePath(c) || globMatchesTarget(c, 'secret'))) secret = true;
                if (exp.some((c) => GIT_META_PATH_RE.test(c) || globMatchesTarget(c, 'git'))) gitMeta = true;
              }
            }
          }
          if (e.kind === 'eval' && ns.op !== '|' && ns.op !== '|&' && ns.op !== '&') {
            tracker.curCwds = !ns.inSubshell && prevOp !== '|' && prevOp !== '|&' ? new Set(inner.finalCwds) : new Set([...tracker.curCwds, ...inner.finalCwds]);
          }
        }
      }
      if (!advanceConfinedCwdTracker(tracker, cdTargetAbs, prevOp, ns.op, ns.inSubshell, cdNeg)) { foundOutside = true; touchesSensitive = true; break; }
      record(tracker.curCwds); prevOp = ns.op;
    }
    return { finalCwds: tracker.curCwds, allCwds };
  };

  walk(cmd, [cwdAbs], 0);
  const outsideReason = !foundOutside ? undefined : touchesSensitive || !scopes.size ? '작업 폴더 밖 경로에는 접근할 수 없어요.' : `작업 폴더 밖 경로(${[...scopes].sort().slice(0, 4).join(', ')})에는 접근할 수 없어요.`;
  return { secret, gitMeta, recursiveSecretRead, outside: foundOutside, outsideReason };
}

// --- Secret value extraction & output redaction ---

const STRONG_SECRET_KEY_RE = /^(?:DATABASE_URL|PGPASSWORD|REDIS_URL)$|(?:^|_)(?:TOKEN|API_?KEY|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|DSN|WEBHOOK(?:_URL)?|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?(?:KEY|TOKEN|SECRET|PASS)|SIGNING_?KEY|ENCRYPTION_?KEY|CLIENT_?SECRET|COOKIE_?SECRET|SESSION_?SECRET|JWT_?SECRET|BEARER)S?(?:$|_)|(?:^|_)(?:PW|PIN|SALT)S?$/i;
const BROAD_SECRET_KEY_RE = /(?:^|_)(?:KEY|AUTH)S?$/i;
const NON_SECRET_META_KEY_RE = /(?:^|_)(?:HEADER|LABEL|FIELD|TYPE|MODE|SCHEME|PREFIX|ALG|ALGORITHM|FORMAT)S?$/i;
const NON_SECRET_PATH_KEY_RE = /^(?:NEXT_PUBLIC|VITE|PUBLIC|REACT_APP|NUXT_PUBLIC)_|(?:^|_)(?:DIR|PATH|ROOT|ORIGINS?|DOMAINS?|NAMES?|MODELS?|IMAGES?|BUCKETS?|VERSIONS?|TAGS?|DB|DATABASE|HOST|PORT|REGION|ZONE|ENV|STAGE|BRANCH|REPO|PROJECT|APP|SERVICE|TOPIC|QUEUE|TABLE|SCHEMA|INDEX|PREFIX|SUFFIX|LOCALE|LANG|TZ|TIMEZONE|EMAIL|USER|USERNAME|OWNER|AUTHOR|ORG|TEAM|ID)S?$/i;
const CREDENTIAL_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const KNOWN_TOKEN_PREFIX_RE = /^(?:sk-|pk_|rk_|gh[pousr]_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.|glpat-|npm_|pypi-|hf_|r8_|Bearer\s+\S)/;
const TRIVIAL_VALUES = set('true false null undefined none empty default unknown localhost 127.0.0.1 0.0.0.0 example.com development production staging testing preview sandbox local postgres postgresql mysql mariadb sqlite sqlite3 mongodb redis memcached info debug warn warning error fatal trace verbose silent utf8 utf-8 ascii json text html plain enabled disabled service_account authorized_user bearer basic oauth oauth2 password changeme secret authorization placeholder example sample test admin root user');
const NON_SECRET_LITERAL_RE = /^(?:(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Za-z0-9_+-]+(?::?\/[A-Za-z0-9_+-]+)?|https?:\/\/[^:@/\s]+(?::\d+)?(?:\/[^\s?]*)?|(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/[^\s?]*)?|[a-z]{2,3}_[A-Z]{2}(?:\.[A-Za-z0-9-]+)?|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?|v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|[a-z]{2}-[a-z]+-\d+|[a-z0-9.-]+:\d{2,5}|\/(?:Users|home|var|tmp|private|opt|usr|etc|Library|Applications|Volumes|srv|mnt)\/[^\s:@]+|\.{1,2}\/[^\s:@]+)$/;

function looksLikeSecretValue(v: string): boolean {
  if (v.length < 8 || TRIVIAL_VALUES.has(v.toLowerCase())) return false;
  if (CREDENTIAL_URL_RE.test(v) || KNOWN_TOKEN_PREFIX_RE.test(v)) return true;
  if (NON_SECRET_LITERAL_RE.test(v) || /\s/.test(v) || /^[A-Za-z][A-Za-z_-]*$/.test(v) || (/^[a-z0-9][a-z0-9._:-]*$/.test(v) && !/^[0-9a-f]{32,}$/.test(v))) return false;
  if (v.length >= 32 && /^[0-9a-fA-F]+$/.test(v)) return true;
  const up = /[A-Z]/.test(v), lo = /[a-z]/.test(v), di = /\d/.test(v), sy = /[^A-Za-z0-9_-]/.test(v);
  return (v.length >= 16 && up && lo && di) || (v.length >= 20 && (up || lo) && (di || sy) && ((up && lo) || sy));
}

function extractSecretValuesFromFile(rel: string, text: string, out: Set<string>): void {
  if (isSkippedSecretValueFile(rel)) return;
  const ext = path.extname(rel).toLowerCase();
  const normKey = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.]+/g, '_');
  const isSecKey = (k: string) => { const n = normKey(k); return Boolean(n) && !NON_SECRET_META_KEY_RE.test(n) && (STRONG_SECRET_KEY_RE.test(n) || BROAD_SECRET_KEY_RE.test(n)); };
  const addVal = (raw: string, strong = false) => {
    if (out.size >= MAX_EXTRACTED_SECRET_VALUES) return;
    let v = raw.trim();
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1).trim();
    if (v.length >= 8 && !TRIVIAL_VALUES.has(v.toLowerCase()) && (strong ? !NON_SECRET_LITERAL_RE.test(v) : looksLikeSecretValue(v))) out.add(v);
  };
  if (ext === '.json') {
    try {
      const walk = (n: unknown, k?: string) => {
        if (out.size >= MAX_EXTRACTED_SECRET_VALUES || !n) return;
        if (typeof n === 'string') { if (k && isSecKey(k)) addVal(n, STRONG_SECRET_KEY_RE.test(normKey(k))); else if (looksLikeSecretValue(n)) addVal(n); }
        else if (Array.isArray(n)) n.forEach((x) => walk(x, k));
        else if (typeof n === 'object') Object.entries(n as Record<string, unknown>).forEach(([ck, cv]) => walk(cv, ck));
      };
      walk(JSON.parse(text)); return;
    } catch { /* fallback to line scan */ }
  }
  const allowRaw = RAW_SECRET_FILE_EXTS.has(ext) || RAW_SECRET_BASENAME_RE.test(path.basename(rel)), srcOnly = isSourceKvOnlyFile(rel);
  for (const rawLine of text.split(/\r?\n/)) {
    if (out.size >= MAX_EXTRACTED_SECRET_VALUES) break;
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//') || /^-{3,}(?:BEGIN|END) /.test(line)) continue;
    const m = /^(?:export\s+)?["']?([A-Za-z0-9_.-]{1,120})["']?\s*[:=]\s*(.+)$/.exec(line);
    if (m) {
      const nk = normKey(m[1]!), rhs = m[2]!.replace(/\s+#.*$/, '').replace(/[,;]+$/, '').trim();
      if (isSecKey(m[1]!)) addVal(rhs, STRONG_SECRET_KEY_RE.test(nk));
      else if (!srcOnly && !NON_SECRET_PATH_KEY_RE.test(nk)) addVal(rhs);
    } else if (allowRaw && !/^[{}\[\],"]+$/.test(line)) addVal(line);
  }
}

const redactWorkspaceSecretValues = (text: string, values: readonly string[]) =>
  !text || !values.length ? text : values.reduce((out, val) => (out.includes(val) ? out.split(val).join('[가림]') : out), text);

const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
function redactSecretPathOutputLines(text: string): string {
  if (!text) return text;
  const check = (c: string, explicit: boolean) => Boolean(c && !/^\s|\s$|^[+-]\s|[{}'"();,=`]|\s{2,}/.test(c) && (!explicit || c.startsWith('.') || c.includes('/')) && isSecretFilePath(c));
  return text.split('\n').map((line) => {
    const clean = line.includes('\x1b') ? line.replace(ANSI_CSI_RE, '') : line;
    for (const prefix of ['', '[^\\s\\0:]+:']) {
      for (const [pat, exp] of [['\0', false], [':\\d+:', false], ['-\\d+-', false], [':', true]] as const) {
        const m = new RegExp(`^${prefix}(?:\\.\\/)?([^\\0:\\r\\n]+)${pat}`).exec(clean);
        if (m && check(m[1]!, exp)) return '[비밀 파일 출력 생략]';
      }
    }
    return line;
  }).join('\n');
}

const READ_ONLY_CACHE_VERBS = set('ls cat head tail wc grep egrep fgrep rg pwd echo printf stat file which type true false test [ cd cut tr rev nl dirname basename realpath readlink diff cmp comm uname date id whoami');
const READ_ONLY_GIT_SUBS = set('status diff log show rev-parse ls-files grep blame describe shortlog rev-list cat-file ls-tree');

function isReadOnlyCacheSafeCommand(cmd: string): boolean {
  for (const ns of parseShellSegmentsWithNested(cmd)) {
    if (ns.opaque || ns.hasCmdSub || ns.scripts.length > 0) return false;
    if (ns.redirs.some((r) => WRITE_REDIR_OPS.has(r.op) && !STDIO_DEVICES.has(r.target) && !r.target.startsWith('&'))) return false;
    if (ns.queryOnly) continue;
    if (ns.verbIdx >= ns.words.length) return false;
    const verb = path.basename(stripGroup(ns.words[ns.verbIdx]!.value));
    if (READ_ONLY_CACHE_VERBS.has(verb)) continue;
    if (verb === 'git') {
      const rest = ns.words.slice(ns.verbIdx + 1).map((w) => w.value.replace(/[)}]+$/, ''));
      let k = 0;
      while (k < rest.length && rest[k]!.startsWith('-')) {
        if (rest[k] === '-c' || rest[k]!.startsWith('--config-env')) return false;
        k += /^(-C|--git-dir|--work-tree)$/.test(rest[k]!) && k + 1 < rest.length ? 2 : 1;
      }
      if (!READ_ONLY_GIT_SUBS.has(rest[k] ?? '') || rest.slice(k + 1).some((a) => a === '--output' || a.startsWith('--output='))) return false;
      continue;
    }
    return false;
  }
  return true;
}

const awaitPermission = (ask: PermissionAsk, input: AgentTurnInput, signal: AbortSignal): Promise<PermissionDecision> =>
  signal.aborted ? Promise.resolve('deny') : new Promise((resolve) => {
    const onAbort = () => resolve('deny');
    signal.addEventListener('abort', onAbort, { once: true });
    input.askPermission(ask).then((d) => { signal.removeEventListener('abort', onAbort); resolve(d); }, () => { signal.removeEventListener('abort', onAbort); resolve('deny'); });
  });

const liveChildPids = new Set<number>();
let exitHookRegistered = false;
function killProcessGroup(pid: number, signal: NodeJS.Signals, groupOnly = false): boolean {
  try { process.kill(-pid, signal); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EPERM') return true;
    if (groupOnly) return false;
    try { process.kill(pid, signal); return true; } catch { return false; }
  }
}
export function cleanupAllLiveChildPids(): void { for (const p of liveChildPids) killProcessGroup(p, 'SIGKILL', true); liveChildPids.clear(); }
const registerChildPid = (pid: number | undefined, owned: Set<number>) => {
  if (!pid) return; owned.add(pid); liveChildPids.add(pid);
  if (!exitHookRegistered) { exitHookRegistered = true; process.once('exit', cleanupAllLiveChildPids); }
};
const unregisterChildPid = (pid: number | undefined, owned: Set<number>) => { if (pid) { owned.delete(pid); liveChildPids.delete(pid); } };

const SANDBOX_CLT_BIN_DIRS = ['/Library/Developer/CommandLineTools/usr/bin', '/Applications/Xcode.app/Contents/Developer/usr/bin'];
const TOOL_OUTPUT_QUOTED_SECRET_RE = /(["'])((?:api|access|secret|private|client)[_-]?(?:key|secret|token)|token|secret|password|passwd|pwd|pw|pin|otp|authorization|bearer|cookie|session)\1\s*[:=]\s*(["'])(?:\\[\s\S]|(?!\3)[^\\])+\3/gi;
const TOOL_OUTPUT_SECRET_KV_RE = /\b(password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|비밀번호|암호)(\s*[=:]\s*)(\S+)/gi;
const TOOL_OUTPUT_SHAPES: readonly RegExp[] = [/\bsk-[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g];
const TOOL_OUTPUT_LONG_TOKEN_RE = /(?<![A-Za-z0-9/])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9/])/g;

function maskToolOutputText(text: string): string {
  let out = text.replace(TOOL_OUTPUT_QUOTED_SECRET_RE, (_m, q: string, k: string, v: string) => `${q}${k}${q}:${v}[가림]${v}`).replace(TOOL_OUTPUT_SECRET_KV_RE, '$1$2[가림]');
  for (const re of TOOL_OUTPUT_SHAPES) out = out.replace(re, '[가림]');
  return redactSecrets(out.replace(TOOL_OUTPUT_LONG_TOKEN_RE, (m, off: number, full: string) =>
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(m) || /^sha(?:256|384|512)-[A-Za-z0-9+/=_-]{32,}$/i.test(m) || /(?:^|[^A-Za-z0-9_-])sha(?:256|384|512)-[A-Za-z0-9+/=_-]*$/i.test(full.slice(Math.max(0, off - 100), off)) ? m : '[가림]'));
}

function defaultExecEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const home = os.homedir(), env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !isSensitiveEnvKey(k)) env[k] = v;
  env.HOME ||= home;
  env.PATH = [...new Set([path.dirname(realOf(process.execPath)), path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ? process.env.PATH.split(':') : []), '/usr/bin', '/bin'].filter(Boolean))].join(':');
  if (extraEnv) for (const [k, v] of Object.entries(extraEnv)) { if (v === undefined) delete env[k]; else if (!isSensitiveEnvKey(k)) env[k] = v; }
  return env;
}

function sandboxExecEnv(extraEnv: Record<string, string | undefined> | undefined, tmpDir: string): NodeJS.ProcessEnv {
  const env = defaultExecEnv(extraEnv), realHome = os.homedir();
  env.PATH = [...new Set([path.dirname(realOf(process.execPath)), ...resolveHomeToolchainBinDirs(realHome), '/opt/homebrew/bin', '/usr/local/bin', ...SANDBOX_CLT_BIN_DIRS.filter((d) => fsSync.existsSync(d)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
  for (const [k, rel] of [['CARGO_HOME', '.cargo'], ['RUSTUP_HOME', '.rustup'], ['PYENV_ROOT', '.pyenv'], ['VOLTA_HOME', '.volta'], ['ASDF_DATA_DIR', '.asdf']] as const) {
    if (!env[k]) { const d = path.join(realHome, rel); if (fsSync.existsSync(d)) env[k] = d; }
  }
  env.TMPDIR = tmpDir; env.XDG_CACHE_HOME = path.join(tmpDir, '.cache'); env.GIT_CONFIG_GLOBAL ||= '/dev/null';
  return env;
}

/** Shared bounded line-streaming runner for ripgrep (`toolGrep` and `getWorkspaceSecretInfo`). */
function runRgLines(opts: {
  rgBin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal;
  onLine: (line: string, stop: () => void) => void;
}): Promise<{ kind: 'enoent' } | { kind: 'error'; message: string } | { kind: 'done'; code: number | null; killSig: NodeJS.Signals | null; stderr: string; aborted: boolean; timedOut: boolean; stoppedEarly: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(opts.rgBin, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', stderr = '', settled = false, stoppedEarly = false, timedOut = false, aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const killChild = () => {
      try { child.stdout.destroy(); child.kill('SIGTERM'); } catch { /* gone */ }
      killTimer ??= setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 1_000);
      killTimer.unref?.();
    };
    const cleanup = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); opts.signal.removeEventListener('abort', onAbort); };
    const stop = () => { stoppedEarly = true; killChild(); };
    const onAbort = () => { aborted = true; killChild(); };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killChild(); }, opts.timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (stoppedEarly) return;
      buf += c;
      for (let nl; (nl = buf.indexOf('\n')) >= 0 && !stoppedEarly; ) { opts.onLine(buf.slice(0, nl).replace(/\r$/, ''), stop); buf = buf.slice(nl + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => { if (stderr.length < 2_000) stderr += c.slice(0, 2_000 - stderr.length); });
    child.on('error', (err) => {
      if (settled) return; settled = true; cleanup();
      resolve((err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'enoent' } : { kind: 'error', message: err.message });
    });
    child.on('close', (code, killSig) => {
      if (settled) return; settled = true;
      if (!stoppedEarly && buf) opts.onLine(buf.replace(/\r$/, ''), stop);
      cleanup();
      resolve({ kind: 'done', code, killSig, stderr, aborted: aborted || opts.signal.aborted, timedOut, stoppedEarly });
    });
  });
}

const RG_SECRET_EXCLUDES = ['!.env', '!.envrc', '!*.pem', '!*.key', '!*.p12', '!*.pfx', '!*.p8', '!*.keystore', '!*.jks', '!id_rsa', '!id_rsa.*', '!id_ed25519', '!id_ed25519.*', '!*.keychain', '!*.keychain-db', '!*auth.json', '!.git', '!.git/**', '!**/.git/**'];
const RG_SECRET_FIND_GLOBS = ['.env', '.env.*', '.envrc', '!.env.example', '!.env.sample', '!.env.template', '!.env.dist', '*.pem', '*.key', '*.p12', '*.pfx', '*.p8', '*.keystore', '*.jks', '*.mobileprovision', 'id_rsa', 'id_rsa.*', 'id_ed25519', 'id_ed25519.*', 'id_ecdsa', 'id_ecdsa.*', 'id_dsa', 'id_dsa.*', '*keychain*', '*credentials.*', '*credential.*', '*secrets.*', '*secret.*', '*auth.json', '.npmrc', '.netrc', '.pypirc', '.git-credentials', '**/.ssh/**', '**/.aws/**', '**/.gnupg/**', '**/.kube/**', '**/.docker/**', '**/.claude/.credentials', '**/.gemini/oauth*', '!**/.git/**', '!**/node_modules/**', '!**/.next/**', '!**/.turbo/**', '!**/dist/**', '!**/build/**', '!**/.cache/**'];

interface WorkspaceSecretInfo { hasSecretFiles: boolean; values: string[]; scanIncomplete: boolean }
type ToolResult = { ok: boolean; output: string; diff?: string; abortedBeforeExec?: boolean };

export class ApiAgentConnection implements AgentConnection {
  readonly vendor: ApiVendor;
  private _ref: string | undefined;
  private _alive = false;
  private _busy = false;
  private closed = false;
  private baseUrl = '';
  private abort?: AbortController;
  private cancelled = false;
  private readonly activeChildPids = new Set<number>();
  private turnSecretInfo?: WorkspaceSecretInfo;
  private readonly history: DevApiChatMessage[] = [];
  onRateLimit?: (reading: DevRateLimitReading) => void;
  lastUsed = Date.now();

  constructor(vendor: ApiVendor, readonly spec: AgentSpec, private readonly deps: ApiAgentDeps) {
    this.vendor = vendor;
    this.history.push({ role: 'system', content: buildSystemPrompt(spec.cwd, spec.readOnly, Boolean(spec.plan)) });
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return this._busy; }
  private get isReadOnlyMode(): boolean { return Boolean(this.spec.plan || this.spec.readOnly); }

  async start(): Promise<void> {
    if (this.closed) return;
    if (!this.deps.apiCaller) {
      if (this.deps.disabledReason) throw new Error(this.deps.disabledReason);
      const meta = API_VENDORS[this.vendor];
      const key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
      if (this.closed) return;
      if (!key) throw new Error(`${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.`);
      const base = resolveApiBaseUrl(this.vendor, typeof this.deps.baseUrl === 'function' ? this.deps.baseUrl(this.vendor) : this.deps.baseUrl);
      if (validateHttpsBaseUrl(base) !== 'ok') throw new Error(`${meta.label} HTTPS 엔드포인트가 필요해요.`);
      if (this.closed) return;
      this.baseUrl = base;
    }
    this._ref = this.spec.resumeId || `${this.vendor}-${crypto.randomUUID().slice(0, 12)}`;
    this._alive = true;
    this.lastUsed = Date.now();
  }

  async prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    const meta = API_VENDORS[this.vendor];
    if (!this._alive) return { ok: false, error: `${meta.label} 연결이 열려 있지 않아요.` };
    if (this._busy) return { ok: false, error: '이미 실행 중이에요.' };
    if (input.images?.length) return { ok: false, error: `${meta.label} 에이전트 모드는 이미지 첨부를 지원하지 않아요.` };

    this._busy = true; this.cancelled = false; this.turnSecretInfo = undefined; this.lastUsed = Date.now();
    const ctl = new AbortController(), started = Date.now();
    this.abort = ctl;
    const maxIter = Math.max(1, this.deps.maxIterations ?? 60), maxTurnMs = Math.max(50, this.deps.maxTurnDurationMs ?? 15 * 60_000), maxTokens = Math.max(1_000, this.deps.maxTotalTokens ?? 2_000_000);
    let turnTimedOut = false, turnEnded = false, activeMs = 0, activeSince: number | null = started, turnTimer: NodeJS.Timeout | undefined;
    const elapsedMs = () => activeMs + (activeSince !== null ? Date.now() - activeSince : 0);
    const armTimer = () => {
      if (turnTimer) { clearTimeout(turnTimer); turnTimer = undefined; }
      if (turnEnded || turnTimedOut || ctl.signal.aborted) return;
      const rem = maxTurnMs - elapsedMs();
      if (rem <= 0) { turnTimedOut = true; ctl.abort(); return; }
      turnTimer = setTimeout(() => { turnTimedOut = true; ctl.abort(); }, rem);
      turnTimer.unref?.();
    };
    armTimer();
    const turnInput: AgentTurnInput = {
      ...input,
      askPermission: async (ask) => {
        if (activeSince !== null) { activeMs += Date.now() - activeSince; activeSince = null; }
        if (turnTimer) { clearTimeout(turnTimer); turnTimer = undefined; }
        try { return await input.askPermission(ask); }
        finally { if (!turnEnded && !turnTimedOut && !ctl.signal.aborted) { activeSince ??= Date.now(); armTimer(); } }
      },
    };

    const modelName = this.spec.model.model?.trim() || API_CHAT_DEV_MODELS[this.vendor][0]!.model;
    let maxCtxBytes = Math.max(2_048, Math.min(this.deps.maxContextBytes ?? this.deps.maxContextChars ?? 1_800_000, modelContextByteBudget(this.vendor, modelName)));
    let overflowRetries = 0, anyResp = false, totalIn = 0, totalOut = 0, totalCR = 0, totalCW = 0, totalReas = 0, lastCtx = 0, lastChars = 0;
    let totalCostUsd: number | undefined, fullText = '', historyCommitted = false;
    const tools = this.isReadOnlyMode ? API_AGENT_READ_TOOLS : API_AGENT_ALL_TOOLS;
    const proxySessionId = this.spec.sessionId || this._ref;
    const userMsg: DevApiChatMessage = { role: 'user', content: this.deps.maskOutbound === false ? input.text : maskSensitiveText(input.text) };
    let currentUserIdx = this.history.length;
    const loopMessages: DevApiChatMessage[] = [...this.history, userMsg], executedTools: string[] = [], usedIds = new Set<string>();

    const buildUsage = (fb: boolean): DevTurnUsage | undefined => {
      const tIn = fb && !totalIn && !totalOut && lastChars ? Math.max(1, Math.ceil(lastChars / 4)) : totalIn;
      const tOut = fb && !totalOut && fullText.length ? Math.max(1, Math.ceil(fullText.length / 4)) : totalOut;
      if (!tIn && !tOut && !totalCR && !totalCW && !totalReas && totalCostUsd === undefined) return undefined;
      const costUsd = totalCostUsd ?? estimateUsd(this.vendor, modelName, tIn, tOut, totalCR, totalCW);
      const estKrw = Math.round(costUsd * KRW_PER_USD * 100) / 100, acct = defaultAccountForVendor(this.vendor), ctxWin = modelContextWindow(this.vendor, modelName);
      return { ...(tIn > 0 ? { inputTokens: tIn } : {}), ...(tOut > 0 ? { outputTokens: tOut } : {}), ...(totalCR > 0 ? { cacheReadTokens: totalCR } : {}), ...(totalCW > 0 ? { cacheWriteTokens: totalCW } : {}), ...(totalReas > 0 ? { reasoningTokens: totalReas } : {}), ...(costUsd > 0 ? { costUsd } : {}), ...(estKrw > 0 ? { estKrw } : {}), ...(lastCtx > 0 ? { contextTokens: lastCtx } : {}), ...(ctxWin ? { contextWindow: ctxWin } : {}), durationMs: Date.now() - started, ...(acct ? { account: acct } : {}) };
    };
    const emitPartial = () => { const u = anyResp ? buildUsage(true) : undefined; if (u) input.onEvent({ kind: 'result', text: '', usage: u, isError: true }); };
    const formatTools = () => !executedTools.length ? '' : clipText((executedTools.length > 40 ? [...executedTools.slice(0, 10), `…(+${executedTools.length - 40}건)`, ...executedTools.slice(-30)] : executedTools).join(', '), 2400);
    const commitHistory = (content: string) => {
      if (historyCommitted) return; historyCommitted = true;
      this.history.push(userMsg, { role: 'assistant', content });
      if (this.history.length > 81) { const d = this.history.length - 81; this.history.splice(1, d % 2 === 0 ? d : d + 1); }
    };
    const commitInt = (r: string) => { const n = formatTools(); const m = n ? `[중단됨: ${r}. 수행한 도구: ${n}]` : `[중단됨: ${r}]`; commitHistory(fullText.trim() ? `${fullText}\n\n${m}` : m); };
    const failTurn = (error: string, reason?: string, withText = false): AgentTurnResult => {
      if (reason && (executedTools.length || (withText && fullText.trim()))) commitInt(reason);
      emitPartial();
      return { ok: false, error, ...(withText && fullText.trim() ? { text: fullText } : {}) };
    };
    const timeoutRes = () => failTurn(`최대 실행 시간(${maxTurnMs >= 60_000 ? `${Math.round(maxTurnMs / 60_000)}분` : `${Math.max(1, Math.round(maxTurnMs / 1_000))}초`})에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`, '최대 실행 시간 도달', true);
    const checkStop = (): AgentTurnResult | undefined => {
      if (this.cancelled || (ctl.signal.aborted && !turnTimedOut && this._alive)) { if (executedTools.length) commitInt('사용자 중지'); emitPartial(); return { ok: false, cancelled: true }; }
      if (!this._alive) return failTurn(`${meta.label} 연결이 닫혔어요.`, '연결 종료');
      if (turnTimedOut) return timeoutRes();
      return undefined;
    };
    const checkBudget = async (): Promise<AgentTurnResult | undefined> => {
      if (!this.deps.checkBudget) return undefined;
      try { const ok = await this.deps.checkBudget(this.vendor, ctl.signal); return checkStop() ?? (ok ? undefined : failTurn(`${meta.label} 일일·월간 예산 한도에 도달했어요.`, '예산 한도 도달')); }
      catch (err) { return checkStop() ?? failTurn(isHubUnreachableError(err) ? err.message : `${meta.label} 예산 확인 중 오류가 발생했어요.`, '예산 확인 오류'); }
    };

    try {
      for (let iter = 0; iter < maxIter; iter++) {
        const s0 = checkStop(); if (s0) return s0;
        if (elapsedMs() >= maxTurnMs) { turnTimedOut = true; return timeoutRes(); }
        if (totalIn + totalOut >= maxTokens) return failTurn(`한 턴 누적 처리 토큰 상한(${maxTokens.toLocaleString()} 토큰)에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`, '누적 처리 토큰 상한 도달', true);

        let key: string | undefined;
        if (!this.deps.apiCaller) {
          key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
          const s1 = checkStop(); if (s1) return s1;
          if (!key) { this._alive = false; return failTurn(`${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.`, 'API 키 누락'); }
        }
        const b0 = await checkBudget(); if (b0) return b0;

        let response: Response | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          currentUserIdx = compactLoopMessages(loopMessages, maxCtxBytes, currentUserIdx, tools);
          lastChars = estimateMsgChars(loopMessages);
          const res = this.deps.apiCaller
            ? await this.deps.apiCaller.chat({ vendor: this.vendor, model: modelName, messages: loopMessages, stream: true, tools, tool_choice: 'auto', signal: ctl.signal, ...(proxySessionId ? { sessionId: proxySessionId } : {}) })
            : await (this.deps.fetch ?? globalThis.fetch)(`${this.baseUrl}/chat/completions`, {
                method: 'POST', signal: ctl.signal, redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                body: JSON.stringify({ model: modelName, messages: loopMessages, tools, tool_choice: 'auto', stream: true, stream_options: { include_usage: true } }),
              });
          const s2 = checkStop(); if (s2) { await res.body?.cancel().catch(() => undefined); return s2; }
          if (res.ok) { response = res; break; }

          let errMsg = '', overflow = false;
          if (this.deps.apiCaller) {
            const ej = await res.json().catch(() => undefined) as { error?: unknown; message?: unknown; upstreamStatus?: unknown; upstreamErrorCode?: unknown } | undefined;
            if (typeof ej?.message === 'string' && ej.message.trim()) errMsg = clipText(ej.message.trim(), 1200);
            else if (res.status === 400 && ej?.error === 'shape') errMsg = '허브(서버 맥)가 도구 호출 요청 형식을 인식하지 못했어요. 허브를 최신 버전으로 업데이트해 주세요.';
            overflow = res.status === 413 || ej?.error === 'too_large' || ej?.upstreamStatus === 413 || ej?.upstreamErrorCode === 'context_length_exceeded' || ((res.status === 400 || ej?.upstreamStatus === 400) && isContextLengthErrorText(errMsg));
          } else if (res.status === 400 || res.status === 413) overflow = res.status === 413 || isContextLengthErrorText(await readBoundedResponseText(res, 4096));
          else await res.body?.cancel().catch(() => undefined);
          const s3 = checkStop(); if (s3) return s3;
          if (overflow && attempt === 0 && overflowRetries < 2) {
            const before = estimateRequestBytes(loopMessages, tools), tighter = Math.max(2_048, Math.floor(Math.min(maxCtxBytes, before) * 0.5));
            currentUserIdx = compactLoopMessages(loopMessages, tighter, currentUserIdx, tools);
            if (estimateRequestBytes(loopMessages, tools) < before) {
              maxCtxBytes = tighter; overflowRetries++;
              const s4 = checkStop() ?? await checkBudget(); if (s4) return s4;
              continue;
            }
          }
          return failTurn(errMsg || `${this.vendor} HTTP ${res.status}${httpErrorHint(res.status)}`, `HTTP ${res.status}`);
        }
        if (!response) return failTurn(`${meta.label} 응답을 받지 못했어요.`, '응답 없음');
        anyResp = true;

        let sepPending = fullText.length > 0 && !/\s$/.test(fullText);
        const step = await this.readModelResponse(response, iter, (chunk) => {
          if (!chunk) return;
          if (sepPending) { fullText += '\n\n'; input.onEvent({ kind: 'delta', text: '\n\n' }); sepPending = false; }
          fullText += chunk; input.onEvent({ kind: 'delta', text: chunk });
        }, usedIds);
        if (step.usage) {
          const u = extractOpenAiUsage(step.usage);
          totalIn += u.tokensIn; totalOut += u.tokensOut; totalCR += u.cacheReadTokens; totalCW += u.cacheWriteTokens; totalReas += u.reasoningTokens;
          if (u.tokensIn > 0) lastCtx = u.tokensIn;
          totalCostUsd = (totalCostUsd ?? 0) + (u.billedUsd ?? estimateUsd(this.vendor, modelName, u.tokensIn, u.tokensOut, u.cacheReadTokens, u.cacheWriteTokens));
        }
        const s5 = checkStop(); if (s5) return s5;
        if (step.streamTruncated) return failTurn(`${meta.label} 스트림 응답이 중간에 끊겼어요. 이어서 진행하려면 다시 요청해 주세요.`, '스트림 응답 끊김', true);
        if (step.finishReason === 'length') return failTurn(`${meta.label} 응답이 최대 출력 길이에 도달해 중간에 잘렸어요. 이어서 진행하려면 다시 요청해 주세요.`, '최대 출력 길이 도달', true);

        if (!step.toolCalls.length) {
          if (!fullText.trim()) {
            if (executedTools.length) commitInt('빈 응답');
            const eu = buildUsage(false); if (eu) input.onEvent({ kind: 'result', text: '', usage: eu, isError: true });
            return { ok: false, error: `${meta.label} 응답이 비어 있어요.` };
          }
          const note = formatTools(), acct = defaultAccountForVendor(this.vendor);
          commitHistory(note ? `(내부 기록 — 사용자 답변에 출력하지 마세요: [수행한 도구: ${note}])\n\n${fullText}` : fullText);
          input.onEvent({ kind: 'result', text: fullText, usage: buildUsage(false) ?? { durationMs: Date.now() - started, ...(acct ? { account: acct } : {}) } });
          return { ok: true, text: fullText };
        }
        if (iter === maxIter - 1) break;

        loopMessages.push({
          role: 'assistant', content: step.text || null, ...(step.reasoning ? { reasoning_content: step.reasoning } : {}),
          tool_calls: step.toolCalls.map((tc) => {
            try {
              const p = JSON.parse(tc.function.arguments.trim() || 'null');
              if (p && typeof p === 'object' && !Array.isArray(p)) return tc.function.name === 'write_file' || tc.function.name === 'edit_file' ? summarizeBulkyToolCallArgs(tc, 4_096) : tc;
            } catch { /* fallback */ }
            return { ...tc, function: { ...tc.function, arguments: '{}' } };
          }),
        });
        for (const tc of step.toolCalls) {
          const s6 = checkStop(); if (s6) return s6;
          const { output, logEntry, abortedBeforeExec } = await this.executeToolCall(tc, turnInput, ctl.signal, fullText.length);
          if (!abortedBeforeExec) executedTools.push(logEntry);
          const s7 = checkStop(); if (s7) return s7;
          loopMessages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: clipText(output, MAX_TOOL_RESULT_CHARS) });
        }
      }
      return checkStop() ?? failTurn(`최대 반복 횟수(${maxIter}회)에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`, `최대 반복 횟수(${maxIter}회) 도달`, true);
    } catch (e) {
      return checkStop() ?? failTurn(clipText((e as Error)?.message || `${meta.label} 요청 실패`, 1200), clipText((e as Error)?.message || '요청 실패', 120));
    } finally {
      turnEnded = true; if (turnTimer) clearTimeout(turnTimer);
      this._busy = false; this.abort = undefined; this.turnSecretInfo = undefined; this.lastUsed = Date.now();
    }
  }

  private async readModelResponse(response: Response, iter: number, onDelta: (t: string) => void, usedIds: Set<string>): Promise<ParsedModelTurn> {
    let text = '', reasoning = '', finishReason: string | undefined, sawDone = false, overflow = false, usage: OpenAiUsageRaw | undefined, lastIdx = -1;
    const tcMap = new Map<number, { id: string; name: string; arguments: string }>();
    const consumeSse = (raw: string) => {
      if (overflow) return;
      const line = raw.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') { if (payload === '[DONE]') sawDone = true; return; }
      try {
        const obj = JSON.parse(payload) as { choices?: { delta?: { content?: string; reasoning_content?: string; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[]; usage?: OpenAiUsageRaw };
        const first = Array.isArray(obj.choices) ? obj.choices[0] : undefined, delta = first?.delta;
        if (typeof delta?.content === 'string' && delta.content) {
          if (text.length + delta.content.length > MAX_STREAM_TEXT_CHARS) { const s = delta.content.slice(0, Math.max(0, MAX_STREAM_TEXT_CHARS - text.length)); if (s) { text += s; onDelta(s); } overflow = true; return; }
          text += delta.content; onDelta(delta.content);
        }
        if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content) {
          if (reasoning.length + delta.reasoning_content.length > MAX_STREAM_TEXT_CHARS) { overflow = true; return; }
          reasoning += delta.reasoning_content;
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const prev = lastIdx >= 0 ? tcMap.get(lastIdx) : undefined;
            const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index
              : (lastIdx < 0 || (typeof tc.id === 'string' && tc.id && (!prev || (prev.id && prev.id !== tc.id) || (typeof tc.function?.name === 'string' && tc.function.name && prev.name))) ? Math.max(tcMap.size, lastIdx + 1) : lastIdx);
            lastIdx = idx;
            let e = tcMap.get(idx);
            if (!e) { if (tcMap.size >= MAX_TOOL_CALLS_PER_MSG) continue; e = { id: '', name: '', arguments: '' }; tcMap.set(idx, e); }
            if (typeof tc.id === 'string' && tc.id && !e.id) e.id = tc.id.slice(0, MAX_TOOL_CALL_ID_LEN);
            if (typeof tc.function?.name === 'string' && tc.function.name && e.name.length < 256) e.name += tc.function.name.slice(0, 256 - e.name.length);
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
              if (e.arguments.length + tc.function.arguments.length > MAX_SSE_LINE_CHARS) { overflow = true; return; }
              e.arguments += tc.function.arguments;
            }
          }
        }
        if (typeof first?.finish_reason === 'string' && first.finish_reason) finishReason = first.finish_reason;
        if (hasPositiveOpenAiUsage(obj.usage)) usage = obj.usage;
      } catch { /* ignore malformed SSE */ }
    };

    if ((response.headers.get('content-type') ?? '').includes('text/event-stream') && response.body) {
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          const start = buf.length; buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf('\n', start), ls = 0;
          while (nl >= 0) {
            if (nl - ls > MAX_SSE_LINE_CHARS) { overflow = true; break; }
            consumeSse(buf.slice(ls, nl)); ls = nl + 1; if (overflow) break;
            nl = buf.indexOf('\n', ls);
          }
          if (ls > 0) buf = buf.slice(ls);
          if (!overflow && buf.length > MAX_SSE_LINE_CHARS) overflow = true;
          if (overflow) { await reader.cancel().catch(() => undefined); break; }
        }
        if (!overflow) { buf += decoder.decode(); if (buf.length > MAX_SSE_LINE_CHARS) overflow = true; else if (buf.trim()) consumeSse(buf); }
      } catch (err) { await reader.cancel().catch(() => undefined); throw err; }
      const toolCalls: DevApiToolCall[] = [...tcMap.entries()].sort((a, b) => a[0] - b[0]).filter(([, e]) => e.name.trim()).slice(0, MAX_TOOL_CALLS_PER_MSG)
        .map(([idx, e]) => ({ id: uniqueToolCallId(e.id, iter, idx, usedIds), type: 'function', function: { name: sanitizeToolName(e.name), arguments: e.arguments.trim() || '{}' } }));
      return { text, reasoning, toolCalls, finishReason, streamTruncated: overflow || (!sawDone && !finishReason), usage };
    }
    const maxBytes = MAX_STREAM_TEXT_CHARS + MAX_SSE_LINE_CHARS;
    const rawJson = await readBoundedResponseText(response, maxBytes + 1);
    if (Buffer.byteLength(rawJson, 'utf8') > maxBytes) return { text: '', reasoning: '', toolCalls: [], streamTruncated: true };
    const body = JSON.parse(rawJson) as { choices?: { message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] }; finish_reason?: string | null }[]; usage?: OpenAiUsageRaw };
    const first = Array.isArray(body.choices) ? body.choices[0] : undefined;
    text = typeof first?.message?.content === 'string' ? first.message.content : ''; if (text) onDelta(text);
    reasoning = typeof first?.message?.reasoning_content === 'string' ? first.message.reasoning_content : '';
    finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : undefined;
    usage = hasPositiveOpenAiUsage(body.usage) ? body.usage : undefined;
    const toolCalls: DevApiToolCall[] = [];
    for (const [i, tc] of (Array.isArray(first?.message?.tool_calls) ? first.message.tool_calls : []).entries()) {
      if (toolCalls.length >= MAX_TOOL_CALLS_PER_MSG) break;
      const rn = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!rn) continue;
      toolCalls.push({ id: uniqueToolCallId(tc.id, iter, i, usedIds), type: 'function', function: { name: sanitizeToolName(rn), arguments: typeof tc.function?.arguments === 'string' ? (tc.function.arguments.trim() || '{}') : tc.function?.arguments != null ? JSON.stringify(tc.function.arguments) : '{}' } });
    }
    return { text, reasoning, toolCalls, finishReason, usage };
  }

  private async executeToolCall(tc: DevApiToolCall, input: AgentTurnInput, signal: AbortSignal, textAt: number) {
    const rawName = tc.function.name;
    let args: Record<string, unknown> = {}, parseError: string | undefined;
    try {
      const p = JSON.parse(tc.function.arguments || '{}');
      if (p && typeof p === 'object' && !Array.isArray(p)) args = p as Record<string, unknown>;
      else parseError = '도구 인자가 JSON 객체가 아니에요.';
    } catch (e) { parseError = `도구 인자 JSON 파싱 실패: ${(e as Error).message}`; }

    const rawSummary = toolSummary(rawName, args);
    const summary = this.deps.maskOutbound !== false && (rawName === 'run_command' || rawName === 'grep') ? maskToolOutputText(rawSummary) : rawSummary;
    const baseLog = `${rawName}(${clipText(summary, 100)})`;
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '', resolved = rawPath ? resolveWorkspacePath(this.spec.cwd, rawPath) : undefined;
    const rawCmd = typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : '';
    const cwdAbs = path.resolve(this.spec.cwd);
    const isSecret = Boolean((resolved?.ok ? isSecretWorkspacePath(resolved) : (rawPath && isSecretFilePath(rawPath))) || (rawName === 'run_command' && inspectRunCommand(rawCmd, cwdAbs, realOf(cwdAbs), [], os.homedir()).secret));
    const clippedInput = (rawName === 'write_file' || rawName === 'edit_file') && isSecret
      ? JSON.stringify({ path: resolved?.ok ? secretDisplayPath(resolved) : rawPath })
      : clipText(maskSensitiveText(clipText(tc.function.arguments || '{}', 4_000)), 2000);
    const emit = (status: DevTool['status'], output?: string, diff?: string) => {
      const safeOut = output !== undefined ? clipText(isSecret ? redactWorkspaceSecretValues(maskSensitiveText(clipText(output, 4_000)), this.turnSecretInfo?.values ?? []) : output, 2000) : undefined;
      input.onEvent({ kind: 'tool', tool: { id: tc.id, name: TOOL_NAME_MAP[rawName] ?? rawName, summary, input: clippedInput, ...(safeOut !== undefined ? { output: safeOut } : {}), status, textAt, ...(diff ? { diff } : {}) } });
    };
    emit('running');
    if (parseError) { emit('error', parseError); return { output: `Error: ${parseError}`, logEntry: `${baseLog} [실패]` }; }
    try {
      const res = await this.dispatchTool(tc.id, rawName, args, input, signal);
      emit(res.ok ? 'done' : 'error', res.output, res.diff);
      return { output: res.output, logEntry: res.ok ? baseLog : `${baseLog} [실패]`, ...(res.abortedBeforeExec ? { abortedBeforeExec: true } : {}) };
    } catch (err) {
      const msg = `Error: ${(err as Error)?.message || '도구 실행 실패'}`;
      emit('error', msg); return { output: msg, logEntry: `${baseLog} [실패]` };
    }
  }

  private async dispatchTool(id: string, rawName: string, args: Record<string, unknown>, input: AgentTurnInput, signal: AbortSignal): Promise<ToolResult> {
    switch (rawName) {
      case 'read_file': return this.toolReadFile(args, signal);
      case 'list_dir': return this.toolListDir(args);
      case 'glob': return this.toolGlob(args, signal);
      case 'grep': return this.toolGrep(args, signal);
      case 'write_file': return this.toolWriteFile(id, args, input, signal);
      case 'edit_file': return this.toolEditFile(id, args, input, signal);
      case 'run_command': return this.toolRunCommand(id, args, input, signal);
      default: return { ok: false, output: `Error: 지원하지 않는 도구예요: ${rawName}` };
    }
  }

  private async toolReadFile(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath) return { ok: false, output: 'Error: path가 필요해요.' };
    const r = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    if (isSecretWorkspacePath(r)) return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(r)})은 읽을 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    if (isGitMetaWorkspacePath(r)) return { ok: false, output: `Error: .git/config 등 Git 내부 메타데이터(${r.rel})는 읽을 수 없어요. 필요한 Git 정보는 git 명령(status/log/branch 등)으로 확인하세요.` };
    const res = await readFileNoFollow(r.real, MAX_READ_BYTES);
    if (!res.ok) return { ok: false, output: formatReadError(res, r.rel, 'read') };
    if (res.nlink > 1 && !isNodeModulesHardlinkExempt(r.rel)) return { ok: false, output: `Error: 하드 링크 파일(${r.rel})은 읽을 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
    if (hasNulByte(res.buf)) return { ok: false, output: `Error: 바이너리 파일은 읽을 수 없어요: ${r.rel}` };

    const all = res.buf.toString('utf8').split('\n');
    const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(2_000, Math.floor(args.limit))) : 250;
    const startIdx = Math.min(offset - 1, all.length), endIdx = Math.min(startIdx + limit, all.length), outLines: string[] = [];
    let chars = 0, clipped = false, lastShown = startIdx;
    for (let i = startIdx; i < endIdx; i++) {
      const f = `${i + 1}: ${all[i]!}`;
      if (chars + f.length + 1 > MAX_READ_OUTPUT_CHARS - 200) {
        if (!outLines.length) { outLines.push(`${f.slice(0, MAX_READ_OUTPUT_CHARS - 200)}…`); lastShown = i + 1; }
        clipped = true; break;
      }
      outLines.push(f); chars += f.length + 1; lastShown = i + 1;
    }
    let output = outLines.join('\n') + (clipped || endIdx < all.length ? `\n[... truncated: showing lines ${startIdx + 1}-${lastShown} of ${all.length}; use offset/limit to read more]` : '');
    const secretInfo = await this.getWorkspaceSecretInfo(path.resolve(this.spec.cwd), signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    return { ok: true, output: redactWorkspaceSecretValues(output, secretInfo.values) };
  }

  private async toolListDir(args: Record<string, unknown>): Promise<ToolResult> {
    const r = resolveWorkspacePath(this.spec.cwd, (typeof args.path === 'string' ? args.path.trim() : '') || '.');
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    let entries: fsSync.Dirent[];
    try { entries = await fs.readdir(r.real, { withFileTypes: true }); } catch { return { ok: false, output: `Error: 디렉터리를 읽을 수 없어요: ${r.rel}` }; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const shown = entries.slice(0, 300).map((e) => (e.isDirectory() ? `${e.name}/` : e.isSymbolicLink() ? `${e.name}@` : e.name));
    return { ok: true, output: (shown.join('\n') || '(empty directory)') + (entries.length > 300 ? `\n[... truncated: showing 300 of ${entries.length} entries]` : '') };
  }

  private async toolGlob(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
    if (!pattern) return { ok: false, output: 'Error: pattern이 필요해요.' };
    if (pattern.startsWith('/') || pattern.startsWith('~') || pattern.split(/[\\/]/).includes('..')) return { ok: false, output: 'Error: 작업 폴더 밖을 가리키는 glob 패턴은 허용되지 않아요.' };
    const r = resolveWorkspacePath(this.spec.cwd, (typeof args.path === 'string' ? args.path.trim() : '') || '.');
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    const c = compileGlobMatcher(pattern);
    if (!c.ok) return { ok: false, output: `Error: ${c.error}` };
    try { if (!(await fs.lstat(r.real)).isDirectory()) return { ok: false, output: `Error: 디렉터리가 아니에요: ${r.rel}` }; } catch { return { ok: false, output: `Error: 경로를 찾을 수 없어요: ${r.rel}` }; }
    const rootReal = realOf(path.resolve(this.spec.cwd)), matches: string[] = [];
    let visited = 0, truncated = false;
    const walk = async (dir: string, relBase: string): Promise<void> => {
      if (signal.aborted || truncated || visited >= 25_000) { if (visited >= 25_000) truncated = true; return; }
      let entries: fsSync.Dirent[];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (signal.aborted || truncated || ++visited > 25_000) { if (visited > 25_000) truncated = true; return; }
        if (e.isSymbolicLink()) continue;
        const rel = relBase ? `${relBase}/${e.name}` : e.name, full = path.join(dir, e.name);
        if (!withinDir(full, rootReal)) continue;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) || pattern.includes(e.name)) await walk(full, rel); }
        else if (c.re.test(rel)) { if (matches.length >= 200) { truncated = true; return; } matches.push(path.relative(rootReal, full).replace(/\\/g, '/')); }
      }
    };
    await walk(r.real, '');
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    return { ok: true, output: !matches.length ? '(no matches)' : matches.join('\n') + (truncated ? `\n[... truncated at ${matches.length} matches]` : '') };
  }

  private async toolGrep(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const pattern = typeof args.pattern === 'string' ? args.pattern : '';
    if (!pattern) return { ok: false, output: 'Error: pattern이 필요해요.' };
    const r = resolveWorkspacePath(this.spec.cwd, (typeof args.path === 'string' ? args.path.trim() : '') || '.');
    if (!r.ok) return { ok: false, output: `Error: ${r.error}` };
    const globFilter = typeof args.glob === 'string' ? args.glob.trim() : '';
    if (globFilter && (globFilter.startsWith('/') || globFilter.split(/[\\/]/).includes('..'))) return { ok: false, output: 'Error: 유효하지 않은 glob 필터예요.' };
    let st: fsSync.Stats;
    try { st = await fs.lstat(r.real); } catch { return { ok: false, output: `Error: 경로를 찾을 수 없어요: ${r.rel}` }; }
    if (!st.isFile() && !st.isDirectory()) return { ok: false, output: `Error: 일반 파일이나 디렉터리가 아니에요: ${r.rel}` };
    if (isSecretWorkspacePath(r)) return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(r)})은 검색할 수 없어요.` };
    if (isGitMetaWorkspacePath(r)) return { ok: false, output: `Error: .git/config 등 Git 내부 메타데이터(${r.rel})는 검색할 수 없어요.` };
    if (st.isFile() && st.nlink > 1 && !isNodeModulesHardlinkExempt(r.rel)) return { ok: false, output: `Error: 하드 링크 파일(${r.rel})은 검색할 수 없어요.` };

    const cwdAbs = path.resolve(this.spec.cwd), rootReal = realOf(cwdAbs);
    const rgRes = await this.tryRipgrep(this.deps.rgBin ?? 'rg', pattern, r.real, rootReal, globFilter, signal);
    const raw = rgRes !== 'enoent' ? rgRes : await this.jsGrepFallback(pattern, r.real, st.isFile(), rootReal, globFilter, signal);
    if (!raw.ok) return raw;
    const secretInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    const redacted = redactWorkspaceSecretValues(raw.output, secretInfo.values);
    return { ok: true, output: this.deps.maskOutbound !== false ? maskToolOutputText(redacted) : redacted };
  }

  private async tryRipgrep(rgBin: string, pattern: string, targetReal: string, rootReal: string, globFilter: string, signal: AbortSignal): Promise<ToolResult | 'enoent'> {
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    const filtered: string[] = [], linkCache = new Map<string, boolean>();
    let chars = 0, truncated = false;
    const isBlocked = (fp: string, rel: string) => {
      const abs = path.isAbsolute(fp) ? fp : path.resolve(rootReal, fp);
      const hit = linkCache.get(abs); if (hit !== undefined) return hit;
      let b = true;
      try { const s = fsSync.lstatSync(abs); b = s.isSymbolicLink() || (s.nlink > 1 && !isNodeModulesHardlinkExempt(rel)); } catch { /* blocked */ }
      linkCache.set(abs, b); return b;
    };
    const rgArgs = ['--no-config', '--no-heading', '--line-number', '--color=never', '--max-columns=300', '--max-count=50', '--no-follow', '--with-filename', '--null', ...(globFilter ? ['--glob', globFilter] : []), ...RG_SECRET_EXCLUDES.flatMap((ex) => ['--iglob', ex]), '--', pattern, targetReal];
    const res = await runRgLines({
      rgBin, args: rgArgs, cwd: rootReal, env: defaultExecEnv(this.spec.env), timeoutMs: 20_000, signal,
      onLine: (line, stop) => {
        if (!line) return;
        const nul = line.indexOf('\0'), rawFile = nul > 0 ? line.slice(0, nul) : (line.indexOf(':') > 0 ? line.slice(0, line.indexOf(':')) : line);
        const relFile = rawFile.startsWith(`${rootReal}${path.sep}`) ? rawFile.slice(rootReal.length + 1) : rawFile;
        if (isSecretFilePath(relFile) || isGitMetaPath(relFile) || isBlocked(rawFile, relFile)) return;
        const relLine = nul > 0 ? `${relFile}:${line.slice(nul + 1)}` : (line.startsWith(`${rootReal}${path.sep}`) ? line.slice(rootReal.length + 1) : line);
        if (filtered.length >= MAX_GREP_RESULTS || chars + relLine.length + 1 > MAX_GREP_OUTPUT_CHARS) { truncated = true; stop(); return; }
        filtered.push(relLine); chars += relLine.length + 1;
      },
    });
    if (res.kind === 'enoent') return 'enoent';
    if (res.kind === 'error') return { ok: false, output: `Error: grep 실패: ${clipText(res.message, 500)}` };
    if (res.aborted) return { ok: false, output: 'Error: 검색이 중지되었어요.' };
    if (res.stoppedEarly) return { ok: true, output: filtered.length ? `${filtered.join('\n')}\n[... truncated at ${filtered.length} matches]` : '(no matches)' };
    if (res.timedOut) return { ok: false, output: 'Error: grep 실패: 검색 시간이 초과되었어요.' };
    if (res.code !== 0 && res.code !== 1) return { ok: false, output: `Error: grep 실패: ${clipText((res.stderr || `exit ${res.code ?? res.killSig ?? 'unknown'}`).trim(), 500)}` };
    return { ok: true, output: !filtered.length ? '(no matches)' : filtered.join('\n') + (truncated ? `\n[... truncated at ${filtered.length} matches]` : '') };
  }

  private async jsGrepFallback(pattern: string, targetReal: string, isSingle: boolean, rootReal: string, globFilter: string, signal: AbortSignal): Promise<ToolResult> {
    if (isReDoSRisky(pattern)) return { ok: false, output: 'Error: 복잡하거나 안전하지 않은 정규식 패턴이에요. 단순한 패턴을 사용해 주세요.' };
    let re: RegExp;
    try { re = new RegExp(pattern); } catch (e) { return { ok: false, output: `Error: 정규식 오류: ${(e as Error).message}` }; }
    let globRe: GlobMatcher | undefined;
    const neg = globFilter.startsWith('!'), rawGlob = neg ? globFilter.slice(1) : globFilter;
    if (rawGlob) { const c = compileGlobMatcher(rawGlob.includes('/') ? rawGlob : `**/${rawGlob}`); if (!c.ok) return { ok: false, output: `Error: ${c.error}` }; globRe = c.re; }
    const results: string[] = [], deadline = Date.now() + 5_000;
    let chars = 0, truncated = false, timedOut = false;
    const searchFile = async (f: string) => {
      if (signal.aborted || truncated || timedOut || Date.now() >= deadline) { if (Date.now() >= deadline) timedOut = true; return; }
      const rel = path.relative(rootReal, f).replace(/\\/g, '/');
      if (isSecretFilePath(rel) || isGitMetaPath(rel) || (globRe && (neg ? globRe.test(rel) : !globRe.test(rel)))) return;
      const r = await readFileNoFollow(f, 512 * 1024);
      if (!r.ok || (r.nlink > 1 && !isNodeModulesHardlinkExempt(rel)) || hasNulByte(r.buf)) return;
      const lines = r.buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if ((i & 63) === 0 && Date.now() >= deadline) { timedOut = true; return; }
        const line = lines[i]!.length > 4_000 ? lines[i]!.slice(0, 4_000) : lines[i]!;
        if (re.test(line)) {
          const hit = `${rel}:${i + 1}:${clipText(line, 300)}`;
          if (results.length >= MAX_GREP_RESULTS || chars + hit.length + 1 > MAX_GREP_OUTPUT_CHARS) { truncated = true; return; }
          results.push(hit); chars += hit.length + 1;
        }
      }
    };
    if (isSingle) await searchFile(targetReal);
    else {
      const walk = async (dir: string): Promise<void> => {
        if (signal.aborted || truncated || timedOut || Date.now() >= deadline) { if (Date.now() >= deadline) timedOut = true; return; }
        let entries: fsSync.Dirent[];
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (signal.aborted || truncated || timedOut || e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (!withinDir(full, rootReal)) continue;
          if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(full); } else await searchFile(full);
        }
      };
      await walk(targetReal);
    }
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    if (timedOut && !results.length) return { ok: false, output: 'Error: grep 실패: 검색 시간이 초과되었어요.' };
    return { ok: true, output: !results.length ? '(no matches)' : results.join('\n') + (truncated ? `\n[... truncated at ${results.length} matches]` : timedOut ? '\n[... truncated: search time limit reached]' : '') };
  }

  private verifyWriteTarget(rawPath: string, expected: Extract<ResolvedWorkspacePath, { ok: true }>, action: '쓰기' | '수정') {
    const v = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!v.ok) return `Error: ${v.error}`;
    if (isSecretWorkspacePath(v)) return `Error: 경로가 비밀 정보 파일(${secretDisplayPath(v)})로 바뀌어 ${action}를 거부했어요.`;
    if (isGitMetaWorkspacePath(v)) return `Error: 경로가 Git 내부 메타데이터(${v.rel})로 바뀌어 ${action}를 거부했어요.`;
    return v.real !== expected.real ? `Error: 경로 대상(${expected.rel})이 변경되어 ${action}를 거부했어요.` : v;
  }

  private async toolWriteFile(id: string, args: Record<string, unknown>, input: AgentTurnInput, signal: AbortSignal): Promise<ToolResult> {
    if (this.isReadOnlyMode) return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 파일을 쓸 수 없어요.' };
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '', content = typeof args.content === 'string' ? args.content : undefined;
    if (!rawPath || content === undefined) return { ok: false, output: 'Error: path와 content가 필요해요.' };
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) return { ok: false, output: `Error: 파일 크기가 상한(${MAX_WRITE_BYTES} bytes)을 넘었어요.` };
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };
    if (isSecretWorkspacePath(resolved)) return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(resolved)})에는 쓸 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    if (isGitMetaWorkspacePath(resolved)) return { ok: false, output: `Error: .git/hooks·.git/config 등 Git 내부 메타데이터(${resolved.rel})는 수정할 수 없어요.` };
    try { const st = await fs.lstat(resolved.real); if (st.isFile() && st.nlink > 1) return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})에는 쓸 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` }; } catch { /* handled below */ }

    let deny: string | undefined;
    const dec = await awaitPermission({ id, tool: 'Write', title: resolved.rel, detail: clipText(JSON.stringify({ path: resolved.rel, bytes }), 1500), paths: [path.resolve(this.spec.cwd, resolved.rel)], kind: 'edit', noApprovalCard: true, onDenyReason: (r) => { deny = r; } }, input, signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    if (dec === 'deny') return { ok: false, output: `Error: 파일 쓰기(${resolved.rel})가 거부되었어요${deny ? ` — ${deny}` : ''}. 작업 폴더 안의 다른 방법으로 진행하세요.` };
    const v = this.verifyWriteTarget(rawPath, resolved, '쓰기');
    if (typeof v === 'string') return { ok: false, output: v };
    let before = '';
    const prev = await readFileNoFollow(v.real, MAX_READ_BYTES);
    if (prev.ok) { if (prev.nlink > 1) return { ok: false, output: `Error: 하드 링크 파일(${v.rel})에는 쓸 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` }; before = prev.buf.toString('utf8'); }
    else if (prev.reason !== 'not_found') return { ok: false, output: formatReadError(prev, v.rel, 'write') };
    if (!(await ensureWorkspaceDirNoSymlink(realOf(path.resolve(this.spec.cwd)), path.dirname(v.real)))) return { ok: false, output: `Error: 상위 폴더가 심볼릭 링크로 변경되어 쓰기를 거부했어요: ${v.rel}` };
    try { await writeFileNoFollow(v.real, content); } catch (e) { const m = formatWriteErrno(e, v.rel); if (m) return { ok: false, output: m }; throw e; }
    const diff = lineDiff(before, content, v.rel);
    return { ok: true, output: `Wrote ${v.rel} (${bytes} bytes)`, ...(diff ? { diff } : {}) };
  }

  private async toolEditFile(id: string, args: Record<string, unknown>, input: AgentTurnInput, signal: AbortSignal): Promise<ToolResult> {
    if (this.isReadOnlyMode) return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 파일을 수정할 수 없어요.' };
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const oldStr = typeof args.old === 'string' ? args.old : typeof args.old_string === 'string' ? args.old_string : undefined;
    const newStr = typeof args.new === 'string' ? args.new : typeof args.new_string === 'string' ? args.new_string : undefined;
    const replaceAll = args.replace_all === true;
    if (!rawPath || oldStr === undefined || newStr === undefined) return { ok: false, output: 'Error: path, old, new가 필요해요.' };
    if (!oldStr) return { ok: false, output: 'Error: old 문자열은 비어 있을 수 없어요.' };
    if (oldStr === newStr) return { ok: false, output: 'Error: old와 new가 같아요.' };
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };
    if (isSecretWorkspacePath(resolved)) return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(resolved)})은 수정할 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    if (isGitMetaWorkspacePath(resolved)) return { ok: false, output: `Error: .git/hooks·.git/config 등 Git 내부 메타데이터(${resolved.rel})는 수정할 수 없어요.` };
    const pre = await readFileNoFollow(resolved.real, MAX_READ_BYTES);
    if (!pre.ok) return { ok: false, output: formatReadError(pre, resolved.rel, 'edit') };
    if (pre.nlink > 1) return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})은 수정할 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
    if (hasNulByte(pre.buf)) return { ok: false, output: `Error: 바이너리 파일은 수정할 수 없어요: ${resolved.rel}` };
    const before = pre.buf.toString('utf8'), hits = countOccurrences(before, oldStr);
    if (!hits) return { ok: false, output: `Error: ${resolved.rel}에서 지정한 old 문자열을 찾지 못했어요. read_file로 정확한 내용을 확인해 주세요.${oldStr.includes('[가림]') ? ' (이전 read_file 출력에서 비밀 값이 [가림]으로 치환된 줄일 수 있어요.)' : ' (비밀 값이 가려진 줄일 수 있으니 주변 문맥을 확인해 주세요.)'}` };
    if (hits > 1 && !replaceAll) return { ok: false, output: `Error: old 문자열이 ${resolved.rel}에 ${hits}번 나와요. 더 긴 문맥을 지정하거나 replace_all: true를 사용해 주세요.` };

    let deny: string | undefined;
    const dec = await awaitPermission({ id, tool: 'Edit', title: resolved.rel, detail: JSON.stringify({ path: resolved.rel, oldBytes: Buffer.byteLength(oldStr, 'utf8'), newBytes: Buffer.byteLength(newStr, 'utf8') }), paths: [path.resolve(this.spec.cwd, resolved.rel)], kind: 'edit', noApprovalCard: true, onDenyReason: (r) => { deny = r; } }, input, signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    if (dec === 'deny') return { ok: false, output: `Error: 파일 수정(${resolved.rel})이 거부되었어요${deny ? ` — ${deny}` : ''}. 작업 폴더 안의 다른 방법으로 진행하세요.` };
    const v = this.verifyWriteTarget(rawPath, resolved, '수정');
    if (typeof v === 'string') return { ok: false, output: v };
    const cur = await readFileNoFollow(v.real, MAX_READ_BYTES);
    if (!cur.ok) return { ok: false, output: formatReadError(cur, v.rel, 'edit') };
    if (cur.nlink > 1) return { ok: false, output: `Error: 파일(${v.rel})이 하드 링크로 변경되어 수정을 거부했어요.` };
    if (hasNulByte(cur.buf)) return { ok: false, output: `Error: 바이너리 파일은 수정할 수 없어요: ${v.rel}` };
    if (cur.buf.toString('utf8') !== before) return { ok: false, output: `Error: 파일(${v.rel}) 내용이 변경되었어요. read_file로 최신 내용을 확인해 주세요.` };
    const after = replaceAll ? before.split(oldStr).join(newStr) : before.replace(oldStr, () => newStr);
    if (Buffer.byteLength(after, 'utf8') > MAX_WRITE_BYTES) return { ok: false, output: `Error: 수정된 파일 크기가 상한(${MAX_WRITE_BYTES} bytes)을 넘었어요.` };
    try { await writeFileNoFollow(v.real, after); } catch (e) { const m = formatWriteErrno(e, v.rel); if (m) return { ok: false, output: m }; throw e; }
    const diff = lineDiff(before, after, v.rel);
    return { ok: true, output: `Edited ${v.rel} (${replaceAll ? `${hits} replacements` : '1 replacement'})`, ...(diff ? { diff } : {}) };
  }

  private async getWorkspaceSecretInfo(cwdAbs: string, signal: AbortSignal): Promise<WorkspaceSecretInfo> {
    if (this.turnSecretInfo !== undefined) return this.turnSecretInfo;
    if (signal.aborted) return { hasSecretFiles: true, values: [], scanIncomplete: true };
    const rootReal = realOf(cwdAbs), foundFiles: { rel: string; full: string }[] = [];
    let hasSecretFiles = false, scanIncomplete = false;
    const rgRes = await runRgLines({
      rgBin: this.deps.rgBin ?? 'rg',
      args: ['--no-config', '--files', '--hidden', '--no-ignore', '--max-depth', '6', ...RG_SECRET_FIND_GLOBS.flatMap((g) => ['--iglob', g]), '--', rootReal],
      cwd: rootReal, env: defaultExecEnv(this.spec.env), timeoutMs: 3_000, signal,
      onLine: (line, stop) => {
        if (!line) return;
        const rel = line.startsWith(`${rootReal}${path.sep}`) ? line.slice(rootReal.length + 1) : line;
        if (!isSecretFilePath(rel)) return;
        hasSecretFiles = true;
        if (isSkippedSecretValueFile(rel)) return;
        if (foundFiles.length < MAX_SECRET_SCAN_FILES) foundFiles.push({ rel, full: path.isAbsolute(line) ? line : path.join(rootReal, rel) });
        else { scanIncomplete = true; stop(); }
      },
    });
    if (rgRes.kind === 'error') { hasSecretFiles = true; scanIncomplete = true; }
    else if (rgRes.kind === 'done') {
      if (rgRes.aborted || rgRes.timedOut || rgRes.stoppedEarly || !(rgRes.code === 0 || rgRes.code === 1)) { hasSecretFiles = true; scanIncomplete = true; }
    } else {
      const maxEntries = this.deps.maxSecretWalkEntries ?? 5_000;
      let visited = 0, truncated = false;
      const walk = async (dir: string, relBase: string, depth: number): Promise<void> => {
        if (signal.aborted || depth > 6 || visited >= maxEntries) { if (signal.aborted || visited >= maxEntries) truncated = true; return; }
        let entries: fsSync.Dirent[];
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (++visited > maxEntries) { truncated = true; return; }
          const rel = relBase ? `${relBase}/${e.name}` : e.name, full = path.join(dir, e.name);
          if (isSecretFilePath(rel)) {
            hasSecretFiles = true;
            if (!e.isSymbolicLink() && !e.isDirectory() && !isSkippedSecretValueFile(rel)) {
              if (foundFiles.length < MAX_SECRET_SCAN_FILES) foundFiles.push({ rel, full });
              else { truncated = true; return; }
            }
          }
          if (!e.isSymbolicLink() && e.isDirectory() && !SKIP_DIRS.has(e.name)) { await walk(full, rel, depth + 1); if (truncated) return; }
        }
      };
      await walk(rootReal, '', 0);
      if (truncated) { hasSecretFiles = true; scanIncomplete = true; }
    }
    const valueSet = new Set<string>();
    for (const f of foundFiles) {
      if (signal.aborted || valueSet.size >= MAX_EXTRACTED_SECRET_VALUES) break;
      const r = await readFileNoFollow(f.full, 64 * 1024);
      if (r.ok && !hasNulByte(r.buf)) extractSecretValuesFromFile(f.rel, r.buf.toString('utf8'), valueSet);
    }
    const info: WorkspaceSecretInfo = { hasSecretFiles, values: [...valueSet].sort((a, b) => b.length - a.length), scanIncomplete };
    if (!signal.aborted) this.turnSecretInfo = info;
    return info;
  }

  private async toolRunCommand(id: string, args: Record<string, unknown>, input: AgentTurnInput, signal: AbortSignal): Promise<ToolResult> {
    if (this.isReadOnlyMode) return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 명령을 실행할 수 없어요.' };
    const cmd = (typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : '').trim();
    if (!cmd) return { ok: false, output: 'Error: cmd가 필요해요.' };
    const timeoutSec = typeof args.timeout_s === 'number' && Number.isFinite(args.timeout_s) ? Math.max(1, Math.min(300, Math.floor(args.timeout_s))) : (this.deps.defaultCommandTimeoutSec ?? 60);
    const cwdAbs = path.resolve(this.spec.cwd), extraDirs = this.spec.attachDir ? [this.spec.attachDir] : undefined;
    const outsideAllowed = [...(extraDirs ?? []), ...SYSTEM_CA_ALLOWED_DIRS, process.execPath, path.dirname(realOf(process.execPath)), ...SANDBOX_CLT_BIN_DIRS.filter((d) => fsSync.existsSync(d)), ...resolveHomeToolchainBinDirs(os.homedir())];
    const inspected = inspectRunCommand(cmd, cwdAbs, realOf(cwdAbs), outsideAllowed, os.homedir());
    let recInfo: WorkspaceSecretInfo | undefined;
    if (!inspected.secret && inspected.recursiveSecretRead) {
      recInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
      if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    const autoDeny = inspected.secret ? '비밀 정보 파일이나 민감 환경변수에는 접근할 수 없어요.'
      : inspected.gitMeta ? '.git/hooks·.git/config 등 Git 내부 메타데이터나 위험한 git 설정은 수정·참조할 수 없어요.'
      : recInfo?.hasSecretFiles ? (recInfo.scanIncomplete ? '작업 폴더 비밀 파일 검사가 완료되지 않아 재귀·간접 읽기/아카이브 명령을 실행할 수 없어요(grep·glob 도구를 사용하세요).' : '작업 폴더에 비밀 파일이 있어 재귀·간접 읽기/아카이브 명령을 실행할 수 없어요(grep·glob 도구를 사용하세요).')
      : inspected.outside ? (inspected.outsideReason ?? '작업 폴더 밖 경로에는 접근할 수 없어요.') : undefined;
    if (autoDeny) return { ok: false, output: `Error: 명령이 자동 거부됐어요 — ${autoDeny} 작업 폴더 안의 다른 방법으로 진행하세요.` };

    const useSandbox = isKernelSandboxEnabled();
    if (useSandbox && !isSandboxExecAvailable()) {
      const warmed = await ensureSandboxExecAvailable(3_000);
      if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
      if (!warmed) return { ok: false, output: 'Error: 명령이 자동 거부됐어요 — macOS 샌드박스(sandbox-exec)를 사용할 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.' };
    }

    let cmdToRun = cmd, rewritten = false, denyReason: string | undefined;
    const dec = await awaitPermission({
      id, tool: 'Bash', title: clipText(cmd.replace(/\s+/g, ' '), 200), detail: clipText(cmd, 1500), command: cmd, cwd: cwdAbs,
      kind: 'execute', noApprovalCard: true, canRewriteCommand: true,
      rewriteCommand: (r) => { cmdToRun = r; rewritten = true; }, onDenyReason: (r) => { denyReason = r; },
    }, input, signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    if (dec === 'deny') {
      const r = denyReason || commandReason(cmd, { cwd: cwdAbs, home: os.homedir(), ...(extraDirs ? { extraDirs } : {}), prBase: () => null });
      return { ok: false, output: `Error: 명령 실행이 거부되었어요${r ? ` — ${r}` : ''}. 작업 폴더 안의 다른 방법으로 진행하세요.` };
    }
    const secretInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
    if (signal.aborted || this.cancelled) return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };

    let sbProfile: string | null = null, sbTmp: string | undefined, effectiveCmd = cmdToRun;
    const cleanupTmp = () => { if (sbTmp) { const d = sbTmp; sbTmp = undefined; void fs.rm(d, { recursive: true, force: true }).catch(() => undefined); } };
    if (useSandbox) {
      const isRoPy = rewritten && cmdToRun.includes(SANDBOX_EXEC_BIN);
      effectiveCmd = isRoPy ? cmd : cmdToRun;
      try { sbTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-api-agent-tmp-')); }
      catch { return { ok: false, output: 'Error: 명령이 자동 거부됐어요 — 샌드박스 임시 폴더를 만들 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.' }; }
      sbProfile = buildWorkspaceCommandSandboxProfile({ cwd: cwdAbs, ...(extraDirs ? { extraReadDirs: extraDirs } : {}), tmpHomeDir: sbTmp, home: os.homedir(), readOnly: isRoPy });
      if (!sbProfile) { cleanupTmp(); return { ok: false, output: 'Error: 명령이 자동 거부됐어요 — 작업 폴더 경로에 샌드박스 프로필을 적용할 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.' }; }
    }
    if (signal.aborted || this.cancelled) { cleanupTmp(); return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true }; }

    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = sbProfile
          ? spawn(SANDBOX_EXEC_BIN, ['-p', sbProfile, '--', '/bin/sh', '-c', effectiveCmd], { cwd: cwdAbs, env: sandboxExecEnv(this.spec.env, sbTmp!), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
          : spawn('/bin/sh', ['-c', effectiveCmd], { cwd: cwdAbs, env: defaultExecEnv(this.spec.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      } catch (err) { cleanupTmp(); resolve({ ok: false, output: `Error: 명령을 시작하지 못했어요: ${(err as Error)?.message || 'spawn failed'}` }); return; }
      registerChildPid(child.pid, this.activeChildPids);

      let stdout = '', stderr = '', outTrunc = false, errTrunc = false, timedOut = false, aborted = false, settled = false;
      let killT: NodeJS.Timeout | undefined, closeT: NodeJS.Timeout | undefined, sigkillT: NodeJS.Timeout | undefined;
      const forceFinish = (c: number | null) => { if (settled) return; try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ } finish(c); };
      const killTree = () => {
        if (!child.pid) return;
        killProcessGroup(child.pid, 'SIGTERM');
        killT ??= setTimeout(() => { if (child.pid) killProcessGroup(child.pid, 'SIGKILL'); sigkillT ??= setTimeout(() => forceFinish(-1), 500); sigkillT.unref?.(); }, 2_000);
        killT.unref?.();
      };
      const finish = (code: number | null) => {
        if (settled) return; settled = true;
        clearTimeout(timeoutT); if (killT) clearTimeout(killT); if (closeT) clearTimeout(closeT); if (sigkillT) clearTimeout(sigkillT);
        signal.removeEventListener('abort', onAbort);
        let bgCleaned = false;
        if (child.pid) {
          const alive = killProcessGroup(child.pid, 'SIGTERM', child.exitCode !== null || child.signalCode !== null);
          if (!alive) { unregisterChildPid(child.pid, this.activeChildPids); cleanupTmp(); }
          else {
            if (!aborted && !timedOut) bgCleaned = true;
            const pid = child.pid;
            setTimeout(() => { killProcessGroup(pid, 'SIGKILL', true); unregisterChildPid(pid, this.activeChildPids); cleanupTmp(); }, 500).unref?.();
          }
        } else cleanupTmp();
        const clean = (s: string) => redactWorkspaceSecretValues(this.deps.maskOutbound === false && !secretInfo.scanIncomplete ? s : maskToolOutputText(redactSecretPathOutputLines(s)), secretInfo.values);
        const parts = [aborted ? 'Status: aborted' : timedOut ? `Status: timed out after ${timeoutSec}s` : `Exit code: ${code ?? -1}`];
        const o = clean(stdout), e = clean(stderr);
        if (o) parts.push(`STDOUT:\n${o}${outTrunc ? '\n[... stdout truncated]' : ''}`);
        if (e) parts.push(`STDERR:\n${e}${errTrunc ? '\n[... stderr truncated]' : ''}`);
        if (bgCleaned) parts.push('[백그라운드 프로세스는 명령 종료 시 정리됨]');
        if (inspected.secret || !isReadOnlyCacheSafeCommand(cmd)) this.turnSecretInfo = undefined;
        resolve({ ok: !aborted && !timedOut && code === 0, output: parts.join('\n') });
      };
      const onAbort = () => { aborted = true; killTree(); };
      if (signal.aborted || this.cancelled) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      const timeoutT = setTimeout(() => { timedOut = true; killTree(); }, timeoutSec * 1000);
      timeoutT.unref?.();
      const cap = (cur: string, ch: string): [string, boolean] => cur.length >= MAX_CMD_OUTPUT_CHARS ? [cur, true] : ch.length > MAX_CMD_OUTPUT_CHARS - cur.length ? [cur + ch.slice(0, MAX_CMD_OUTPUT_CHARS - cur.length), true] : [cur + ch, false];
      child.stdout?.setEncoding('utf8'); child.stdout?.on('data', (c: string) => { const [n, t] = cap(stdout, c); stdout = n; if (t) outTrunc = true; });
      child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (c: string) => { const [n, t] = cap(stderr, c); stderr = n; if (t) errTrunc = true; });
      child.on('error', (err) => { stderr += err.message; finish(-1); });
      child.on('exit', (code) => { if (!settled) { closeT ??= setTimeout(() => forceFinish(code), 500); closeT.unref?.(); } });
      child.on('close', finish);
    });
  }

  cancel(): void { if (this._busy) { this.cancelled = true; this.abort?.abort(); } }

  close(): void {
    this.closed = true; this._alive = false; this.abort?.abort();
    const pids = [...this.activeChildPids];
    for (const pid of pids) killProcessGroup(pid, 'SIGTERM', true);
    if (pids.length) {
      setTimeout(() => { for (const pid of pids) if (this.activeChildPids.has(pid)) { killProcessGroup(pid, 'SIGKILL', true); unregisterChildPid(pid, this.activeChildPids); } }, 2_000).unref?.();
    }
  }
}
