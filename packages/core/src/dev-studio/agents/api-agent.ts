/**
 * Tool-calling coding agent for OpenAI-compatible API providers (DeepSeek, Moonshot Kimi).
 *
 * Runs a multi-turn OpenAI function-calling loop over HTTPS (either through the hub `/chat` proxy via `DevApiCaller`
 * so keys & Postgres budgets stay on the hub, or direct with the hub's own Keychain key). All filesystem tools
 * (`read_file`, `list_dir`, `glob`, `grep`, `write_file`, `edit_file`) are strictly confined to the session workspace
 * (rejecting path traversal and symlink escapes). Per the owner rule (no owner approval cards / ask-wait paths),
 * disallowed targets (secret files, hard links, `.git/` metadata, outside-workspace commands, recursive secret reads,
 * and dynamic `cd` writes) are auto-refused immediately with a short Korean reason so the agent can work around them;
 * allowed workspace writes/commands run through `askPermission` (auto-approved in `auto` mode), and plan/readOnly mode
 * exposes read-only tools only. `run_command` strips sensitive env vars and masks/redacts stdout/stderr.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { maskSensitiveText } from '../../lib/mask.js';
import { clipBytes } from '../../lib/sanitize.js';
import { redactSecrets } from '../../lib/redact.js';
import { defaultAccountForVendor } from '../../llm/accounts.js';
import {
  API_VENDORS, apiVendorSecret, extractOpenAiUsage, resolveApiBaseUrl, validateHttpsBaseUrl, type OpenAiUsageRaw,
} from '../../llm/openai-compat.js';
import { estimateUsd, KRW_PER_USD } from '../../llm/price.js';
import type { ApiVendor } from '../../llm/types.js';
import {
  hasPositiveOpenAiUsage,
  httpErrorHint,
  isContextLengthErrorText,
  isHubUnreachableError,
  MAX_TOOL_CALL_ID_LEN,
  MAX_TOOL_CALLS_PER_MSG,
  readBoundedResponseText,
  TOOL_NAME_RE,
  type DevApiChatMessage, type DevApiToolCall, type DevApiToolDef,
} from '../hub-api-proxy.js';
import { API_CHAT_DEV_MODELS, type DevRateLimitReading, type DevTool, type DevTurnUsage } from '../types.js';
import type { ApiChatDeps } from './api-chat.js';
import {
  advanceConfinedCwdTracker,
  collectNestedShellScripts,
  commandReason,
  createConfinedCwdTracker,
  hasBareEnvOrPrintenvVerb,
  MAX_NESTED_SHELL_DEPTH,
  parseConfinedCdTarget,
  parseShellSegmentsWithNested,
  realOf,
  skipShellWrappers,
  splitConfinedShellOps,
  STRICT_CELLAR_BIN_RE,
  STRICT_EXEC_DIRS,
  tokenizeConfinedSegmentWords,
  type NestedShellSegment,
} from './policy.js';
import {
  buildWorkspaceCommandSandboxProfile,
  ensureSandboxExecAvailable,
  isSandboxExecAvailable,
  resolveHomeToolchainBinDirs,
  SANDBOX_EXEC_BIN,
} from './policy-python-sandbox.js';
import {
  clipText, type AgentConnection, type AgentSpec, type AgentTurnInput, type AgentTurnResult, type PermissionAsk, type PermissionDecision,
} from './types.js';

export interface ApiAgentDeps extends ApiChatDeps {
  /** Maximum tool-calling iterations per owner turn (default 60). */
  maxIterations?: number;
  /** Maximum wall-clock duration per turn in ms (default 15 minutes). */
  maxTurnDurationMs?: number;
  /** Maximum cumulative processed tokens (sum of input + output across all iterations in a turn, including repeated prompt tokens as a cost guardrail; default 2,000,000). */
  maxTotalTokens?: number;
  /** Maximum serialized JSON request bytes sent in one request (default 1,800,000, safely under hub 2 MiB cap and further capped by the model's context window). */
  maxContextBytes?: number;
  /** Backwards-compatible alias for `maxContextBytes`. */
  maxContextChars?: number;
  /** Default command timeout in seconds when the model omits `timeout_s` (default 60). */
  defaultCommandTimeoutSec?: number;
  /** Override ripgrep binary name/path (defaults to `rg`; set to a nonexistent path in tests to cover JS fallback). */
  rgBin?: string;
  /** @internal Override max entries walked by JS secret-file fallback before failing closed (default 5,000; tests only). */
  maxSecretWalkEntries?: number;
}

const DEFAULT_MAX_ITERATIONS = 60;
const DEFAULT_MAX_TURN_MS = 15 * 60_000;
const DEFAULT_MAX_TOTAL_TOKENS = 2_000_000;
const DEFAULT_MAX_CONTEXT_BYTES = 1_800_000;
const OUTPUT_TOKEN_RESERVE = 8_192;
const BYTES_PER_TOKEN_ESTIMATE = 3;
const CONTEXT_WINDOW_FILL_RATIO = 0.75;
const MAX_CONTEXT_OVERFLOW_RETRIES = 2;
const REQUEST_OVERHEAD_BYTES = 512;
const DEFAULT_CMD_TIMEOUT_S = 60;
const MAX_CMD_TIMEOUT_S = 300;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_READ_OUTPUT_CHARS = 64_000;
const MAX_READ_LINES = 2_000;
const DEFAULT_READ_LINES = 250;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 300;
const MAX_GLOB_RESULTS = 200;
const MAX_GLOB_VISITED = 25_000;
const MAX_GLOB_PATTERN_CHARS = 256;
const MAX_GLOB_WILDCARDS = 8;
const MAX_GLOB_BRACE_BRANCHES = 32;
const MAX_GLOB_BRACE_DEPTH = 4;
const MAX_GREP_RESULTS = 100;
const MAX_GREP_OUTPUT_CHARS = 32_000;
const MAX_JS_GREP_LINE_CHARS = 4_000;
const MAX_JS_GREP_PATTERN_CHARS = 500;
const MAX_JS_GREP_MS = 5_000;
const MAX_CMD_OUTPUT_CHARS = 32_000;
const MAX_TOOL_RESULT_CHARS = 64_000;
const MAX_PROXY_SAFE_MESSAGES = 360;
const MAX_DIFF_LINES = 120;
// Sized to accommodate JSON-escaped `write_file` tool arguments up to `MAX_WRITE_BYTES` (2 MiB) in a single SSE chunk.
const MAX_SSE_LINE_CHARS = 5 * 1024 * 1024;
const MAX_STREAM_TEXT_CHARS = 4 * 1024 * 1024;
const MAX_STREAM_REASONING_CHARS = 4 * 1024 * 1024;
const MAX_TOOL_ARGS_CHARS = MAX_SSE_LINE_CHARS;
const MAX_TOOL_NAME_ACCUM_CHARS = 256;
const MAX_SECRET_SCAN_FILES = 64;
const MAX_SECRET_SCAN_FILE_BYTES = 64 * 1024;
const MAX_EXTRACTED_SECRET_VALUES = 512;
const MIN_SECRET_VALUE_LEN = 8;

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.turbo', 'dist', 'build', '.cache']);

export const API_AGENT_READ_TOOLS: readonly DevApiToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the workspace with optional 1-based line offset and line limit.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root (or absolute path inside workspace).' },
          offset: { type: 'integer', description: '1-based starting line number (default 1).' },
          limit: { type: 'integer', description: 'Maximum number of lines to read (default 250, max 2000).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and directories inside a workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path relative to workspace root (default ".").' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files matching a glob pattern (e.g. "src/**/*.ts", "*.md") inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern relative to workspace or path.' },
          path: { type: 'string', description: 'Optional subdirectory to search within (default ".").' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search text or regex pattern across workspace files (uses ripgrep when available).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression or literal string to search for.' },
          path: { type: 'string', description: 'Optional file or directory path inside workspace (default ".").' },
          glob: { type: 'string', description: 'Optional file glob filter (e.g. "*.ts").' },
        },
        required: ['pattern'],
      },
    },
  },
];

export const API_AGENT_WRITE_TOOLS: readonly DevApiToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path inside the workspace.' },
          content: { type: 'string', description: 'Full text content to write.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Apply an exact string replacement to an existing file inside the workspace. Fails if `old` is not found or matches multiple times unless `replace_all` is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path inside the workspace.' },
          old: { type: 'string', description: 'Exact existing text to replace.' },
          new: { type: 'string', description: 'Replacement text.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence of `old` (default false).' },
        },
        required: ['path', 'old', 'new'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Execute a shell command inside the workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: 'Shell command to execute.' },
          timeout_s: { type: 'integer', description: 'Timeout in seconds (default 60, max 300).' },
        },
        required: ['cmd'],
      },
    },
  },
];

export const API_AGENT_ALL_TOOLS: readonly DevApiToolDef[] = [
  ...API_AGENT_READ_TOOLS,
  ...API_AGENT_WRITE_TOOLS,
];

function withinDir(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

/**
 * Resolves the physical path of `absPath`, following both live and dangling symlinks (rejecting loops).
 * Returns `null` if a symlink loop or excessive indirection is encountered.
 */
function resolvePhysicalPath(absPath: string, depth = 0): string | null {
  if (depth > 32) return null;
  try {
    const st = fsSync.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      const linkTarget = fsSync.readlinkSync(absPath);
      const parentReal = fsSync.realpathSync.native(path.dirname(absPath));
      const next = path.resolve(parentReal, linkTarget);
      return resolvePhysicalPath(next, depth + 1);
    }
    return fsSync.realpathSync.native(absPath);
  } catch {
    const parent = path.dirname(absPath);
    if (parent === absPath) return absPath;
    const parentReal = resolvePhysicalPath(parent, depth + 1);
    if (!parentReal) return null;
    return path.join(parentReal, path.basename(absPath));
  }
}

export type ResolvedWorkspacePath =
  | { ok: true; abs: string; absRel: string; real: string; rel: string }
  | { ok: false; error: string };

/**
 * Resolves `rawPath` strictly inside `workspaceRoot`, rejecting `..` traversal, `~`/`$HOME` escapes,
 * NUL bytes, and live or dangling symlink escapes.
 */
export function resolveWorkspacePath(workspaceRoot: string, rawPath: string): ResolvedWorkspacePath {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return { ok: false, error: '유효하지 않은 경로예요.' };
  }
  const trimmed = rawPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('$HOME')) {
    return { ok: false, error: '작업 폴더 밖의 경로는 접근할 수 없어요.' };
  }
  const rootAbs = path.resolve(workspaceRoot);
  const rootReal = realOf(rootAbs);
  const targetRaw = trimmed || '.';
  const abs = path.isAbsolute(targetRaw) ? path.resolve(targetRaw) : path.resolve(rootAbs, targetRaw);
  if (!withinDir(abs, rootAbs) && !withinDir(abs, rootReal)) {
    return { ok: false, error: `작업 폴더 밖의 경로는 접근할 수 없어요: ${trimmed}` };
  }
  const real = resolvePhysicalPath(abs);
  if (!real || !withinDir(real, rootReal)) {
    return { ok: false, error: `심볼릭 링크가 작업 폴더 밖을 가리켜 거부했어요: ${trimmed}` };
  }
  const absRel = withinDir(abs, rootReal)
    ? (path.relative(rootReal, abs) || '.')
    : (path.relative(rootAbs, abs) || '.');
  const rel = path.relative(rootReal, real) || '.';
  return { ok: true, abs, absRel, real, rel };
}

function isSecretWorkspacePath(resolved: Extract<ResolvedWorkspacePath, { ok: true }>): boolean {
  return isSecretFilePath(resolved.rel) || isSecretFilePath(resolved.absRel);
}

function secretDisplayPath(resolved: Extract<ResolvedWorkspacePath, { ok: true }>): string {
  return isSecretFilePath(resolved.rel) ? resolved.rel : resolved.absRel;
}

/** True when a path contains a `.git` segment (case-insensitive for APFS/macOS), covering `.git/hooks`, `.git/config`, and worktree `.git` pointer files. */
function isGitMetaPath(p: string): boolean {
  return p.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.git');
}

function isGitMetaWorkspacePath(resolved: Extract<ResolvedWorkspacePath, { ok: true }>): boolean {
  return isGitMetaPath(resolved.rel) || isGitMetaPath(resolved.absRel);
}

function modelContextWindow(vendor: ApiVendor, model: string): number | undefined {
  if (vendor === 'deepseek') {
    if (/(?:^|-)flash\b/i.test(model)) return 1_000_000;
    return 128_000;
  }
  if (vendor === 'kimi') return 256_000;
  return undefined;
}

/** Conservative UTF-8 JSON byte budget derived from the model's token context window (leaves output headroom). */
export function modelContextByteBudget(vendor: ApiVendor, model: string): number {
  const winTokens = modelContextWindow(vendor, model) ?? 128_000;
  const usableTokens = Math.max(4_096, Math.floor(winTokens * CONTEXT_WINDOW_FILL_RATIO) - OUTPUT_TOKEN_RESERVE);
  return usableTokens * BYTES_PER_TOKEN_ESTIMATE;
}

function lineDiff(before: string, after: string, file: string): string {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  if (!removed.length && !added.length) return '';
  const out: string[] = [];
  if (file) out.push(`@@ ${file}`);
  const ctxBefore = a.slice(Math.max(0, head - 2), head);
  for (const l of ctxBefore) out.push(` ${l}`);
  for (const l of removed) out.push(`-${l}`);
  for (const l of added) out.push(`+${l}`);
  const ctxAfter = a.slice(a.length - tail, a.length - tail + 2);
  for (const l of ctxAfter) out.push(` ${l}`);
  return out.length > MAX_DIFF_LINES ? [...out.slice(0, MAX_DIFF_LINES), `… (+${out.length - MAX_DIFF_LINES} lines)`].join('\n') : out.join('\n');
}

type GlobToken =
  | { kind: 'globstar_dir' }
  | { kind: 'globstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'lit'; ch: string }
  | { kind: 'class'; match: (ch: string) => boolean };

interface GlobMatcher {
  test(input: string): boolean;
}

function countGlobWildcards(pattern: string): number {
  let count = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '[') {
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j++;
      if (j < pattern.length && pattern[j] === ']') j++;
      const close = pattern.indexOf(']', j);
      if (close > i) { i = close; continue; }
    }
    if (c === '*') {
      count++;
      if (pattern[i + 1] === '*') i++;
    }
  }
  return count;
}

function expandGlobBraces(body: string, depth = 0): string[] | null {
  let results = [''];
  let i = 0;
  while (i < body.length) {
    const nextBrace = body.indexOf('{', i);
    if (nextBrace < 0) {
      const tail = body.slice(i);
      results = results.map((r) => r + tail);
      break;
    }
    if (nextBrace > i) {
      const lit = body.slice(i, nextBrace);
      results = results.map((r) => r + lit);
    }
    let braceDepth = 1;
    let close = -1;
    const alts: string[] = [];
    let segStart = nextBrace + 1;
    for (let j = nextBrace + 1; j < body.length; j++) {
      const cj = body[j]!;
      if (cj === '{') braceDepth++;
      else if (cj === '}') {
        braceDepth--;
        if (braceDepth === 0) {
          alts.push(body.slice(segStart, j));
          close = j;
          break;
        }
      } else if (cj === ',' && braceDepth === 1) {
        alts.push(body.slice(segStart, j));
        segStart = j + 1;
      }
    }
    if (close < 0) {
      results = results.map((r) => `${r}{`);
      i = nextBrace + 1;
      continue;
    }
    // Single-item `{name}` without a comma is a literal path segment in shell/glob, not a brace expansion.
    if (alts.length === 1) {
      const literalBrace = `{${alts[0]!}}`;
      results = results.map((r) => r + literalBrace);
      i = close + 1;
      continue;
    }
    if (depth >= MAX_GLOB_BRACE_DEPTH) return null;
    const expandedAlts: string[] = [];
    for (const alt of alts) {
      const sub = expandGlobBraces(alt, depth + 1);
      if (!sub) return null;
      expandedAlts.push(...sub);
      if (expandedAlts.length > MAX_GLOB_BRACE_BRANCHES) return null;
    }
    if (results.length * expandedAlts.length > MAX_GLOB_BRACE_BRANCHES) return null;
    const combined: string[] = [];
    for (const prefix of results) {
      for (const alt of expandedAlts) combined.push(prefix + alt);
    }
    results = combined;
    i = close + 1;
  }
  return results;
}

function tokenizeGlobPattern(pattern: string, opts?: { allowInvalidRange?: boolean; ignoreCase?: boolean }): GlobToken[] | null {
  const collapsed = pattern.replace(/\*{3,}/g, '**').replace(/(?:^|\/)(?:\*\*\/)+/g, (m) => (m.startsWith('/') ? '/**/' : '**/'));
  const ignoreCase = opts?.ignoreCase === true;
  const tokens: GlobToken[] = [];
  for (let i = 0; i < collapsed.length; i++) {
    const c = collapsed[i]!;
    if (c === '*') {
      if (collapsed[i + 1] === '*') {
        // Only treat `**/` as zero-or-more directories when at pattern start or immediately after `/`,
        // so `src**/index.ts` still requires a `/` before `index.ts` and does not match `srcindex.ts`.
        if (collapsed[i + 2] === '/' && (i === 0 || collapsed[i - 1] === '/')) {
          tokens.push({ kind: 'globstar_dir' });
          i += 2;
        } else {
          tokens.push({ kind: 'globstar' });
          i += 1;
        }
      } else {
        tokens.push({ kind: 'star' });
      }
    } else if (c === '?') {
      tokens.push({ kind: 'qmark' });
    } else if (c === '[') {
      let j = i + 1;
      if (j < collapsed.length && (collapsed[j] === '!' || collapsed[j] === '^')) j++;
      if (j < collapsed.length && collapsed[j] === ']') j++;
      const close = collapsed.indexOf(']', j);
      if (close > i) {
        const raw = collapsed.slice(i + 1, close);
        const negated = raw.startsWith('!') || raw.startsWith('^');
        const body = negated ? raw.slice(1) : raw;
        const chars = new Set<string>();
        const ranges: [number, number][] = [];
        for (let k = 0; k < body.length; k++) {
          if (k + 2 < body.length && body[k + 1] === '-') {
            const lo = body.charCodeAt(k);
            const hi = body.charCodeAt(k + 2);
            if (lo > hi) {
              if (!opts?.allowInvalidRange) return null;
              // Match POSIX fnmatch for inverted character ranges (`[v-s]`, `[6-1]`): treat as an empty range
              // rather than failing compilation so ordinary bracketed tags do not trigger fail-closed false positives.
            } else {
              ranges.push([lo, hi]);
            }
            k += 2;
          } else {
            const ch = body[k]!;
            chars.add(ignoreCase ? ch.toLowerCase() : ch);
          }
        }
        const match = (ch: string): boolean => {
          if (ch === '/') return false;
          if (ignoreCase) {
            const lc = ch.toLowerCase();
            const uc = ch.toUpperCase();
            const lcCode = lc.charCodeAt(0);
            const ucCode = uc.charCodeAt(0);
            const hit = chars.has(lc) || ranges.some(([lo, hi]) =>
              (lcCode >= lo && lcCode <= hi) || (ucCode >= lo && ucCode <= hi));
            return negated ? !hit : hit;
          }
          const code = ch.charCodeAt(0);
          const hit = chars.has(ch) || ranges.some(([lo, hi]) => code >= lo && code <= hi);
          return negated ? !hit : hit;
        };
        tokens.push({ kind: 'class', match });
        i = close;
      } else {
        tokens.push({ kind: 'lit', ch: '[' });
      }
    } else {
      tokens.push({ kind: 'lit', ch: ignoreCase ? c.toLowerCase() : c });
    }
  }
  return tokens;
}

/** Non-backtracking O(|tokens| * |input|) NFA glob matcher — immune to ReDoS. */
function matchGlobTokens(tokens: readonly GlobToken[], input: string, ignoreCase = false): boolean {
  const m = tokens.length;
  let dp = new Uint8Array(m + 1);
  let gsDir = new Uint8Array(m);
  dp[0] = 1;
  const closeEpsilon = (curDp: Uint8Array, curGs: Uint8Array) => {
    for (let j = 0; j < m; j++) {
      if (!curDp[j]) continue;
      const tok = tokens[j]!;
      if (tok.kind === 'star' || tok.kind === 'globstar') {
        curDp[j + 1] = 1;
      } else if (tok.kind === 'globstar_dir') {
        curDp[j + 1] = 1;
        curGs[j] = 1;
      }
    }
  };
  closeEpsilon(dp, gsDir);
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const cmpCh = ignoreCase ? ch.toLowerCase() : ch;
    const nextDp = new Uint8Array(m + 1);
    const nextGs = new Uint8Array(m);
    for (let j = 0; j < m; j++) {
      const tok = tokens[j]!;
      if (dp[j]) {
        if (tok.kind === 'lit') {
          if (cmpCh === tok.ch) nextDp[j + 1] = 1;
        } else if (tok.kind === 'qmark') {
          if (ch !== '/') nextDp[j + 1] = 1;
        } else if (tok.kind === 'class') {
          if (tok.match(ch)) nextDp[j + 1] = 1;
        } else if (tok.kind === 'star') {
          if (ch !== '/') nextDp[j] = 1;
        } else if (tok.kind === 'globstar') {
          nextDp[j] = 1;
        }
      }
      if (gsDir[j]) {
        nextGs[j] = 1;
        if (ch === '/') nextDp[j + 1] = 1;
      }
    }
    closeEpsilon(nextDp, nextGs);
    dp = nextDp;
    gsDir = nextGs;
  }
  return dp[m] === 1;
}

/**
 * Compiles a bounded, non-backtracking glob matcher.
 * Caps pattern length, wildcard count, and brace expansion fan-out so adversarial model inputs cannot stall the event loop.
 */
function compileGlobRegExp(
  pattern: string,
  opts?: { allowInvalidRange?: boolean; ignoreCase?: boolean },
): { ok: true; re: GlobMatcher } | { ok: false; error: string } {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (norm.length > MAX_GLOB_PATTERN_CHARS) {
    return { ok: false, error: `glob 패턴이 너무 길어요 (최대 ${MAX_GLOB_PATTERN_CHARS}자): ${clipText(pattern, 80)}` };
  }
  if (countGlobWildcards(norm) > MAX_GLOB_WILDCARDS) {
    return { ok: false, error: `glob 패턴에 와일드카드(*)가 너무 많아요 (최대 ${MAX_GLOB_WILDCARDS}개): ${clipText(pattern, 80)}` };
  }
  const expanded = expandGlobBraces(norm);
  if (!expanded) {
    return { ok: false, error: `glob 중괄호 분기가 너무 복잡해요 (최대 ${MAX_GLOB_BRACE_BRANCHES}개): ${clipText(pattern, 80)}` };
  }
  const compiled: GlobToken[][] = [];
  for (const branch of expanded) {
    const tokens = tokenizeGlobPattern(branch, opts);
    if (!tokens) {
      return { ok: false, error: `유효하지 않은 glob 패턴이에요: ${clipText(pattern, 80)}` };
    }
    compiled.push(tokens);
  }
  const ignoreCase = opts?.ignoreCase === true;
  return {
    ok: true,
    re: {
      test(input: string): boolean {
        for (const tokens of compiled) {
          if (matchGlobTokens(tokens, input, ignoreCase)) return true;
        }
        return false;
      },
    },
  };
}

function isKernelSandboxEnabled(): boolean {
  return process.env.DEV_API_AGENT_SANDBOX === '1';
}

function buildSystemPrompt(cwd: string, readOnly: boolean, plan: boolean): string {
  const modeNote = plan
    ? 'You are in PLAN MODE (read-only). Only read/search tools are available. Do not modify files or execute shell commands. Inspect the codebase and present a clear step-by-step plan.'
    : readOnly
      ? 'You are in READ-ONLY mode. Only read/search tools are available. Do not modify files or execute commands.'
      : 'You have local workspace tools (read_file, list_dir, glob, grep, write_file, edit_file, run_command). Read files before editing them, keep edits minimal and exact, and verify changes when appropriate.';
  const confinementNote = plan || readOnly
    ? 'All file read/search tools are confined to the workspace.'
    : isKernelSandboxEnabled()
      ? 'All file tools and run_command are confined to the workspace. run_command executes inside an opt-in macOS kernel sandbox (DEV_API_AGENT_SANDBOX=1) with workspace-only writes, secret files and outside-workspace paths blocked, and outbound network allowed. Background processes started in run_command are terminated when the command exits (do not expect background servers to stay running across tool calls).'
      : 'All file tools are confined to the workspace and refuse secret files (.env*, *.pem, keys, keychains). run_command executes in the workspace with the normal user environment (real HOME, standard developer PATH, and outbound network) under policy checks. Background processes started in run_command are terminated when the command exits (do not expect background servers to stay running across tool calls).';
  return [
    `You are an autonomous coding agent in AX Dev Studio working inside workspace: ${cwd}.`,
    modeNote,
    `${confinementNote} Reply to the owner in Korean unless asked otherwise. Be concrete, accurate, and concise.`,
  ].join(' ');
}

function normalizedToolName(rawName: string): string {
  switch (rawName) {
    case 'read_file': return 'Read';
    case 'list_dir': return 'LS';
    case 'glob': return 'Glob';
    case 'grep': return 'Grep';
    case 'write_file': return 'Write';
    case 'edit_file': return 'Edit';
    case 'run_command': return 'Bash';
    default: return rawName;
  }
}

function toolSummary(rawName: string, args: Record<string, unknown>): string {
  const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '');
  switch (rawName) {
    case 'read_file': {
      const p = s('path');
      const off = typeof args.offset === 'number' ? args.offset : undefined;
      const lim = typeof args.limit === 'number' ? args.limit : undefined;
      return off || lim ? `${p}${off ? `:${off}` : ''}${lim ? ` (+${lim})` : ''}` : p || 'read_file';
    }
    case 'list_dir': return s('path') || '.';
    case 'glob': return s('pattern') || 'glob';
    case 'grep': {
      const pat = s('pattern');
      const p = s('path');
      return clipText(p && p !== '.' ? `${pat} (${p})` : pat || 'grep', 120);
    }
    case 'write_file': return s('path') || 'write_file';
    case 'edit_file': return s('path') || 'edit_file';
    case 'run_command': return clipText((s('cmd') || s('command')).replace(/\s+/g, ' '), 120) || 'run_command';
    default: return rawName;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function estimateMsgChars(messages: readonly DevApiChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    if (m.role === 'assistant') {
      if (m.reasoning_content) chars += m.reasoning_content.length;
      if (m.tool_calls) {
        for (const tc of m.tool_calls) chars += tc.function.name.length + tc.function.arguments.length + 32;
      }
    }
  }
  return chars;
}

function serializedMsgBytes(m: DevApiChatMessage): number {
  return Buffer.byteLength(JSON.stringify(m), 'utf8') + 1;
}

/** Estimates UTF-8 JSON payload bytes for `{ messages, tools }` plus wrapper fields. */
export function estimateRequestBytes(
  messages: readonly DevApiChatMessage[],
  tools?: readonly DevApiToolDef[],
): number {
  let total = REQUEST_OVERHEAD_BYTES + (tools?.length ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0);
  for (const m of messages) total += serializedMsgBytes(m);
  return total;
}

function sanitizeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (TOOL_NAME_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return cleaned && TOOL_NAME_RE.test(cleaned) ? cleaned : 'unknown_tool';
}

function sanitizeToolCallId(rawId: string | undefined, iter: number, idx: number): string {
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (!trimmed) return `call_${iter}_${idx}`;
  return trimmed.slice(0, MAX_TOOL_CALL_ID_LEN);
}

function uniqueToolCallId(
  rawId: string | undefined,
  iter: number,
  idx: number,
  usedIds: Set<string>,
): string {
  let id = sanitizeToolCallId(rawId, iter, idx);
  if (!usedIds.has(id)) {
    usedIds.add(id);
    return id;
  }
  const suffix = `_${iter}_${idx}`;
  id = `${id.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LEN - suffix.length))}${suffix}`;
  let n = 1;
  while (usedIds.has(id)) {
    const extra = `_${iter}_${idx}_${n++}`;
    id = `${id.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LEN - extra.length))}${extra}`;
  }
  usedIds.add(id);
  return id;
}

/** Rejects regex patterns prone to catastrophic backtracking (nested quantifiers, repeated alternations, polynomial unbounded quantifier chains, backreferences) in JS grep fallback. */
function isReDoSRisky(pattern: string): boolean {
  if (pattern.length > MAX_JS_GREP_PATTERN_CHARS) return true;
  if (/\\[1-9]|\\k</.test(pattern)) return true;
  const MAX_UNBOUNDED_PER_BRANCH = 4;
  // Stack frame 0 is the top-level pattern; each `(` pushes a nested frame.
  const stack: { hasRepeat: boolean; hasAlt: boolean; curUnbounded: number; maxUnbounded: number }[] = [
    { hasRepeat: false, hasAlt: false, curUnbounded: 0, maxUnbounded: 0 },
  ];
  let inClass = false;
  let prevWasQuantifier = false;
  let justOpenedGroup = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i++;
      prevWasQuantifier = false;
      justOpenedGroup = false;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      prevWasQuantifier = false;
      justOpenedGroup = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      prevWasQuantifier = false;
      justOpenedGroup = false;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasRepeat: false, hasAlt: false, curUnbounded: 0, maxUnbounded: 0 });
      prevWasQuantifier = false;
      justOpenedGroup = true;
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) { prevWasQuantifier = false; justOpenedGroup = false; continue; }
      const group = stack.pop()!;
      const groupMaxUnbounded = Math.max(group.maxUnbounded, group.curUnbounded);
      const next = pattern[i + 1];
      let repeated = next === '+' || next === '*';
      if (!repeated && next === '{') {
        const qm = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i + 1));
        if (qm) {
          const min = Number(qm[1]);
          const hasComma = qm[0].includes(',');
          const max = hasComma ? (qm[2] ? Number(qm[2]) : Infinity) : min;
          repeated = max > 1;
        }
      }
      if (repeated && (group.hasRepeat || group.hasAlt)) return true;
      const parent = stack[stack.length - 1]!;
      parent.curUnbounded += groupMaxUnbounded;
      if (parent.curUnbounded > MAX_UNBOUNDED_PER_BRANCH) return true;
      if (stack.length > 1) {
        if (group.hasRepeat || repeated) parent.hasRepeat = true;
        if (group.hasAlt) parent.hasAlt = true;
      }
      prevWasQuantifier = false;
      justOpenedGroup = false;
      continue;
    }
    const top = stack[stack.length - 1]!;
    if (ch === '|') {
      if (top.curUnbounded > top.maxUnbounded) top.maxUnbounded = top.curUnbounded;
      top.curUnbounded = 0;
      if (stack.length > 1) top.hasAlt = true;
      prevWasQuantifier = false;
      justOpenedGroup = false;
      continue;
    }
    if (ch === '?' && justOpenedGroup) {
      // Group modifier prefix (`(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`, `(?i:`), not a quantifier.
      justOpenedGroup = false;
      prevWasQuantifier = false;
      continue;
    }
    justOpenedGroup = false;
    if (ch === '?' && prevWasQuantifier) {
      // Lazy quantifier suffix (`*?`, `+?`, `??`, `}?)`).
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '+' || ch === '*') {
      if (stack.length > 1) top.hasRepeat = true;
      top.curUnbounded++;
      if (top.curUnbounded > MAX_UNBOUNDED_PER_BRANCH) return true;
      prevWasQuantifier = true;
      continue;
    }
    if (ch === '?') {
      if (stack.length > 1) top.hasRepeat = true;
      prevWasQuantifier = true;
      continue;
    }
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        if (stack.length > 1) top.hasRepeat = true;
        const isUnbounded = m[0].includes(',') && (!m[2] || Number(m[2]) > 10);
        if (isUnbounded) {
          top.curUnbounded++;
          if (top.curUnbounded > MAX_UNBOUNDED_PER_BRANCH) return true;
        }
        i += m[0].length - 1;
        prevWasQuantifier = true;
        continue;
      }
    }
    prevWasQuantifier = false;
  }
  return false;
}

type ReadNoFollowResult =
  | { ok: true; buf: Buffer; nlink: number }
  | { ok: false; reason: 'not_found' | 'is_dir' | 'symlink' | 'not_regular' | 'too_large' | 'error'; size?: number; code?: string };

/**
 * Opens and reads a regular file through a single descriptor with `O_NOFOLLOW | O_NONBLOCK`,
 * closing the TOCTOU window between `stat` and `readFile` against symlink or FIFO swaps.
 */
async function readFileNoFollow(filePath: string, maxBytes: number): Promise<ReadNoFollowResult> {
  const c = fsSync.constants;
  const flags = c.O_RDONLY | c.O_NOFOLLOW | (c.O_NONBLOCK ?? 0);
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(filePath, flags);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'not_found', code };
    if (code === 'ELOOP') return { ok: false, reason: 'symlink', code };
    if (code === 'EISDIR') return { ok: false, reason: 'is_dir', code };
    if (code === 'ENXIO') return { ok: false, reason: 'not_regular', code };
    return { ok: false, reason: 'error', code };
  }
  try {
    const st = await fh.stat();
    if (st.isDirectory()) return { ok: false, reason: 'is_dir' };
    if (!st.isFile()) return { ok: false, reason: 'not_regular' };
    if (st.size > maxBytes) return { ok: false, reason: 'too_large', size: st.size };
    // Bounded chunked read prevents unbounded memory allocation if the file grows concurrently after `stat()`.
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = maxBytes + 1;
    while (total < cap) {
      const want = Math.min(65_536, cap - total);
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === want ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) return { ok: false, reason: 'too_large', size: total };
    }
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return { ok: true, buf, nlink: st.nlink };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EISDIR') return { ok: false, reason: 'is_dir', code };
    return { ok: false, reason: 'error', code };
  } finally {
    await fh.close();
  }
}

/**
 * Atomically writes UTF-8 content via a same-directory temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`),
 * `fsync`, and `rename`, preserving existing file mode and refusing symlinks/directories/non-regular files
 * (FIFOs, sockets) so mid-write I/O errors (ENOSPC/EIO) never leave the target truncated.
 */
async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  const checkTarget = async (): Promise<number | undefined> => {
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink()) throw Object.assign(new Error('symbolic link target'), { code: 'ELOOP' });
      if (st.isDirectory()) throw Object.assign(new Error('target is a directory'), { code: 'EISDIR' });
      if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
      return st.mode & 0o777;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw e;
    }
  };

  const existingMode = await checkTarget();
  const dir = path.dirname(filePath);
  // Clip by UTF-8 bytes (not UTF-16 code units) so long multi-byte filenames never exceed NAME_MAX (255 bytes).
  const safeBase = clipBytes(path.basename(filePath), 120) || 'file';
  const tmpPath = path.join(dir, `.${safeBase}.ax-tmp-${crypto.randomBytes(6).toString('hex')}`);
  const c = fsSync.constants;
  const flags = c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW | (c.O_NONBLOCK ?? 0);
  const fh = await fs.open(tmpPath, flags, existingMode ?? 0o666);
  let closed = false;
  let renamed = false;
  try {
    const buf = Buffer.from(content, 'utf8');
    let written = 0;
    while (written < buf.length) {
      const { bytesWritten } = await fh.write(buf, written, buf.length - written, written);
      if (bytesWritten <= 0) throw new Error('short write while saving file');
      written += bytesWritten;
    }
    if (existingMode !== undefined) {
      await fh.chmod(existingMode);
    }
    await fh.sync();
    await fh.close();
    closed = true;
    // Re-verify target has not been swapped to a symlink/directory/FIFO before replacing.
    await checkTarget();
    await fs.rename(tmpPath, filePath);
    renamed = true;
  } catch (e) {
    if (!closed) await fh.close().catch(() => undefined);
    if (!renamed) await fs.unlink(tmpPath).catch(() => undefined);
    throw e;
  }
}

/**
 * Ensures `targetDir` (strictly inside `rootReal`) exists by checking and creating each segment one level at a time
 * with `lstat`, preventing `mkdir -p` from creating directories outside the workspace through a swapped symlink.
 */
async function ensureWorkspaceDirNoSymlink(rootReal: string, targetDir: string): Promise<boolean> {
  if (!withinDir(targetDir, rootReal)) return false;
  const rel = path.relative(rootReal, targetDir);
  if (!rel || rel === '.') return true;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = rootReal;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return false;
    cur = path.join(cur, seg);
    let st: fsSync.Stats | undefined;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }
    if (!st) {
      try {
        await fs.mkdir(cur);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      }
      try {
        st = await fs.lstat(cur);
      } catch {
        return false;
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  try {
    const finalReal = fsSync.realpathSync.native(targetDir);
    return withinDir(finalReal, rootReal) && finalReal === targetDir;
  } catch {
    return false;
  }
}

/**
 * Compacts older tool outputs, prior completed turns, or older tool-call rounds inside `messages` in-place
 * using UTF-8 JSON byte size so requests stay safely under the hub proxy's 2 MiB body limit.
 *
 * Preserves all OpenAI / DeepSeek message invariants:
 * - Never deletes the system prompt (index 0) or the current user prompt (`currentUserIdx`).
 * - Drops prior history in complete `(user, assistant)` pairs to preserve role alternation.
 * - Never strips `reasoning_content` from current-turn `assistant` messages (required by DeepSeek thinking + tools).
 * - Always removes `assistant` + all of its following `tool` results together (zero orphan `tool` messages)
 *   and never drops the most recent active tool round.
 *
 * Returns the updated index of the current user prompt after any prior-turn removals.
 */
/**
 * Summarizes oversized `tool_calls[].function.arguments` (especially `write_file`/`edit_file` payloads) into a compact
 * valid JSON object so the active or older rounds can stay under `maxBytes` and the hub proxy's 2 MiB body cap.
 */
function summarizeBulkyToolCallArgs(tc: DevApiToolCall, thresholdBytes: number): DevApiToolCall {
  const rawArgs = tc.function.arguments || '{}';
  const argBytes = Buffer.byteLength(rawArgs, 'utf8');
  if (argBytes <= thresholdBytes) return tc;
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (tc.function.name === 'write_file') {
        const summary: Record<string, unknown> = { omitted: true };
        if (typeof parsed.path === 'string') summary.path = parsed.path;
        if (typeof parsed.content === 'string') summary.bytes = Buffer.byteLength(parsed.content, 'utf8');
        else summary.bytes = argBytes;
        return { ...tc, function: { ...tc.function, arguments: JSON.stringify(summary) } };
      }
      if (tc.function.name === 'edit_file') {
        const summary: Record<string, unknown> = { omitted: true };
        if (typeof parsed.path === 'string') summary.path = parsed.path;
        const oldVal = typeof parsed.old === 'string' ? parsed.old : typeof parsed.old_string === 'string' ? parsed.old_string : undefined;
        const newVal = typeof parsed.new === 'string' ? parsed.new : typeof parsed.new_string === 'string' ? parsed.new_string : undefined;
        if (oldVal !== undefined) summary.oldBytes = Buffer.byteLength(oldVal, 'utf8');
        if (newVal !== undefined) summary.newBytes = Buffer.byteLength(newVal, 'utf8');
        return { ...tc, function: { ...tc.function, arguments: JSON.stringify(summary) } };
      }
      const summary: Record<string, unknown> = { omitted: true, bytes: argBytes };
      if (typeof parsed.path === 'string') summary.path = parsed.path;
      return { ...tc, function: { ...tc.function, arguments: JSON.stringify(summary) } };
    }
  } catch { /* fall through */ }
  return { ...tc, function: { ...tc.function, arguments: JSON.stringify({ omitted: true, bytes: argBytes }) } };
}

export function compactLoopMessages(
  messages: DevApiChatMessage[],
  maxBytes: number,
  currentUserIdx = 1,
  tools?: readonly DevApiToolDef[],
): number {
  const toolsBytes = REQUEST_OVERHEAD_BYTES + (tools?.length ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0);
  const sizes = messages.map(serializedMsgBytes);
  let totalBytes = toolsBytes;
  for (const s of sizes) totalBytes += s;

  let userIdx = Math.max(1, Math.min(currentUserIdx, messages.length - 1));

  const replaceAt = (idx: number, next: DevApiChatMessage) => {
    const nextSize = serializedMsgBytes(next);
    totalBytes += nextSize - sizes[idx]!;
    messages[idx] = next;
    sizes[idx] = nextSize;
  };

  const removeRange = (start: number, count: number) => {
    if (count <= 0) return;
    let dropped = 0;
    for (let k = start; k < start + count; k++) dropped += sizes[k]!;
    totalBytes -= dropped;
    messages.splice(start, count);
    sizes.splice(start, count);
  };

  const findLastRoundStart = (): number => {
    let idx = messages.length - 1;
    if (idx <= userIdx) return messages.length;
    while (idx > userIdx && messages[idx]!.role === 'tool') idx--;
    if (idx > userIdx && messages[idx]!.role === 'assistant') return idx;
    return messages.length;
  };

  const compactAssistantToolArgsAt = (idx: number, thresholdBytes: number) => {
    const m = messages[idx]!;
    if (m.role !== 'assistant' || !m.tool_calls?.length) return;
    let changed = false;
    const nextCalls = m.tool_calls.map((tc) => {
      const nextTc = summarizeBulkyToolCallArgs(tc, thresholdBytes);
      if (nextTc !== tc) changed = true;
      return nextTc;
    });
    if (!changed) return;
    const nextMsg: DevApiChatMessage = { ...m, tool_calls: nextCalls };
    if (serializedMsgBytes(nextMsg) < sizes[idx]!) {
      replaceAt(idx, nextMsg);
    }
  };

  // 1) Trim bulky tool results and bulky assistant tool_calls arguments from older rounds in the current turn while
  //    keeping the latest round and all current-turn `reasoning_content` fields intact.
  if (totalBytes > maxBytes) {
    const lastRoundStart = findLastRoundStart();
    for (let i = userIdx + 1; i < lastRoundStart && totalBytes > maxBytes; i++) {
      const m = messages[i]!;
      if (m.role === 'assistant' && m.tool_calls?.length) {
        compactAssistantToolArgsAt(i, 512);
      } else if (m.role === 'tool' && Buffer.byteLength(m.content, 'utf8') > 800) {
        const clipped = `${clipBytes(m.content, 400)}\n…[이전 도구 출력 생략: 총 ${m.content.length}자]`;
        if (serializedMsgBytes({ ...m, content: clipped }) < sizes[i]!) {
          replaceAt(i, { ...m, content: clipped });
        }
      }
    }
  }

  // 2) Drop oldest completed prior `(user, assistant)` pairs before `userIdx`.
  while (userIdx > 1 && (messages.length > MAX_PROXY_SAFE_MESSAGES || totalBytes > maxBytes)) {
    const first = messages[1]!;
    const second = 2 < userIdx ? messages[2] : undefined;
    if (first.role === 'user' && second?.role === 'assistant') {
      removeRange(1, 2);
      userIdx -= 2;
    } else {
      removeRange(1, 1);
      userIdx -= 1;
    }
  }

  // 3) Drop oldest complete `assistant(+tool*)` rounds after `userIdx`, never splitting a round or dropping the latest.
  while (messages.length > MAX_PROXY_SAFE_MESSAGES || totalBytes > maxBytes) {
    const start = userIdx + 1;
    if (start >= messages.length) break;
    let end = start + 1;
    if (messages[start]!.role === 'assistant') {
      while (end < messages.length && messages[end]!.role === 'tool') end++;
    }
    if (end >= messages.length) break;
    removeRange(start, end - start);
  }

  // 4) Last-resort safeguard: if the single remaining active round itself exceeds `maxBytes` (e.g. parallel large
  //    `write_file` arguments or large Korean tool outputs), first compact bulky assistant `tool_calls[].function.arguments`
  //    and then trim tool results in that round while keeping every `tool_call_id` paired.
  if (totalBytes > maxBytes) {
    for (let i = userIdx + 1; i < messages.length && totalBytes > maxBytes; i++) {
      if (messages[i]!.role === 'assistant') compactAssistantToolArgsAt(i, 512);
    }
  }
  if (totalBytes > maxBytes) {
    const toolIndices: number[] = [];
    let toolBytes = 0;
    for (let i = userIdx + 1; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === 'tool') {
        toolIndices.push(i);
        toolBytes += sizes[i]!;
      }
    }
    if (toolIndices.length > 0) {
      const targetTotal = Math.max(toolIndices.length * 256, toolBytes - (totalBytes - maxBytes));
      const perToolBudget = Math.max(256, Math.floor(targetTotal / toolIndices.length) - 160);
      for (const idx of toolIndices) {
        if (totalBytes <= maxBytes) break;
        const m = messages[idx]!;
        if (m.role !== 'tool') continue;
        const rawBudget = Math.max(128, Math.floor(perToolBudget * 0.75));
        if (Buffer.byteLength(m.content, 'utf8') > rawBudget + 64) {
          const clipped = `${clipBytes(m.content, rawBudget)}\n…[컨텍스트 용량 상한으로 도구 출력 생략: 총 ${m.content.length}자]`;
          if (serializedMsgBytes({ ...m, content: clipped }) < sizes[idx]!) {
            replaceAt(idx, { ...m, content: clipped });
          }
        }
      }
      if (totalBytes > maxBytes) {
        for (const idx of toolIndices) {
          if (totalBytes <= maxBytes) break;
          const m = messages[idx]!;
          if (m.role !== 'tool') continue;
          const clipped = `${clipBytes(m.content, 200)}\n…[컨텍스트 용량 상한으로 도구 출력 생략: 총 ${m.content.length}자]`;
          if (serializedMsgBytes({ ...m, content: clipped }) < sizes[idx]!) {
            replaceAt(idx, { ...m, content: clipped });
          }
        }
      }
    }
  }

  return userIdx;
}

interface ParsedModelTurn {
  text: string;
  reasoning: string;
  toolCalls: DevApiToolCall[];
  finishReason?: string;
  streamTruncated?: boolean;
  usage?: OpenAiUsageRaw;
}

/** Sensitive daemon environment variables stripped from `run_command`/`rg` child processes by default. */
const SENSITIVE_ENV_RE = /^(?:AX_|DATABASE_URL$|PGPASSWORD$|REDIS_URL$|ANTHROPIC_|OPENAI_|DEEPSEEK_|MOONSHOT_|KIMI_|GEMINI_|AWS_)|(?:^|_)(?:TOKEN|API_?KEY|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN|WEBHOOK(?:_URL)?|AUTH)S?(?:$|_)/i;
/** Non-secret runtime socket paths exempted from `SENSITIVE_ENV_RE` so SSH git operations and SSH commit signing work. */
const ALLOWED_ENV_NAMES = new Set(['SSH_AUTH_SOCK']);

function isSensitiveEnvKey(key: string): boolean {
  return !ALLOWED_ENV_NAMES.has(key) && SENSITIVE_ENV_RE.test(key);
}

// Sandbox sets `TMPDIR` to a per-command writable temp dir, so omit `TMPDIR` here (unlike `policy.ts` for CLI agents).
// Case-sensitive with identifier boundary so unrelated vars like `$pwd_hash`, `$PWD_FILE`, `${TMPDIR_OUT}` are not rejected.
const OUTSIDE_DIR_ENV_VAR_RE = /\$(?:\{(?:PWD|OLDPWD|dirstack|NVM_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME)(?=[^A-Za-z0-9_}]|\})|(?:PWD|OLDPWD|dirstack|NVM_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME)(?![A-Za-z0-9_]))/;
const TEST_RUNNER_VERBS = new Set(['vitest', 'jest', 'mocha', 'pytest', 'playwright']);
const PKG_RUNNER_VERBS = new Set(['npx', 'pnpm', 'npm', 'yarn', 'bun', 'pnpx', 'dlx']);
const NON_PATH_ATTACHED_FLAG_RE = /^--?(?:grep|message|regexp|eval|print|format|pretty|testNamePattern|title|body|notes|glob|iglob|exclude|exclude-dir|include|color|type|type-not|context|max-count|max-depth|threads|max-columns|sort|sortr|max-filesize|base|public-path)=/i;

function classifySearchPatternArgs(
  rest: readonly string[],
  startIdx: number,
  skipIndices: Set<number>,
): void {
  let hasExplicitPattern = false;
  let stopFlags = false;
  for (let i = startIdx; i < rest.length; i++) {
    const a = rest[i]!;
    if (!stopFlags && a === '--') { stopFlags = true; continue; }
    if (!stopFlags && a.startsWith('-') && a !== '-') {
      if (a === '-e' || a === '--regexp') {
        hasExplicitPattern = true;
        if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
        continue;
      }
      if (a.startsWith('--regexp=') || /^-e.+/.test(a)) {
        hasExplicitPattern = true;
        skipIndices.add(i);
        continue;
      }
      if (a === '-f' || a === '--file') {
        hasExplicitPattern = true;
        i++;
        continue;
      }
      if (
        a === '-g' || a === '--glob' || a === '--iglob'
        || a === '-t' || a === '--type' || a === '-T' || a === '--type-not'
        || a === '-A' || a === '-B' || a === '-C' || a === '--context'
        || a === '-m' || a === '--max-count' || a === '--color'
        || a === '-d' || a === '--max-depth'
        || a === '-j' || a === '--threads'
        || a === '--max-columns' || a === '--sort' || a === '--sortr' || a === '--max-filesize'
        || a === '--include' || a === '--exclude' || a === '--exclude-dir'
      ) {
        if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
        continue;
      }
      if (
        /^--(?:glob|iglob|type|type-not|context|max-count|max-depth|threads|max-columns|sort|sortr|max-filesize|color|include|exclude|exclude-dir)=/.test(a)
        || /^-[gtTdj].+/.test(a)
      ) {
        skipIndices.add(i);
        continue;
      }
      continue;
    }
    if (!hasExplicitPattern) {
      skipIndices.add(i);
      hasExplicitPattern = true;
    }
  }
}

/**
 * Classifies non-path argument indices (`skipIndices`, e.g. regex patterns, commit/PR messages, test name filters,
 * `jq`/`sed`/`awk` scripts, `echo`/`printf` text) and inline interpreter code indices (`codeIndices`, e.g. `node -e`,
 * `python3 -c`) for a parsed command segment so pre-sandbox path, secret, and git-meta guards inspect only real file
 * arguments and inline code literals rather than everyday search patterns or messages.
 */
function classifyNonPathArgs(
  verbBase: string,
  rest: readonly string[],
): { skipIndices: Set<number>; codeIndices: Set<number> } {
  const skipIndices = new Set<number>();
  const codeIndices = new Set<number>();

  if (verbBase === 'echo' || verbBase === 'printf') {
    for (let i = 0; i < rest.length; i++) skipIndices.add(i);
    return { skipIndices, codeIndices };
  }

  if (SEARCH_PATTERN_VERBS.has(verbBase)) {
    classifySearchPatternArgs(rest, 0, skipIndices);
    return { skipIndices, codeIndices };
  }

  if (verbBase === 'jq') {
    let hasFromFile = false;
    let stopFlags = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!stopFlags && a === '--') { stopFlags = true; continue; }
      if (!stopFlags && a.startsWith('-') && a !== '-') {
        if (a === '-f' || a === '--from-file') { hasFromFile = true; i++; continue; }
        if (a === '--arg' || a === '--argjson') {
          if (i + 1 < rest.length) skipIndices.add(i + 1);
          if (i + 2 < rest.length) skipIndices.add(i + 2);
          i += 2;
          continue;
        }
        if (a === '--slurpfile' || a === '--rawfile') { i += 2; continue; }
        continue;
      }
      if (!hasFromFile) {
        skipIndices.add(i);
        break;
      }
    }
    return { skipIndices, codeIndices };
  }

  if (verbBase === 'sed') {
    let hasExplicitExpr = false;
    let stopFlags = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!stopFlags && a === '--') { stopFlags = true; continue; }
      if (!stopFlags && a.startsWith('-') && a !== '-') {
        if (a === '-e' || a === '--expression') {
          hasExplicitExpr = true;
          if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
          continue;
        }
        if (a.startsWith('--expression=') || /^-e.+/.test(a)) {
          hasExplicitExpr = true;
          skipIndices.add(i);
          continue;
        }
        if (a === '-f' || a === '--file' || a.startsWith('--file=') || /^-f.+/.test(a)) {
          hasExplicitExpr = true;
          if (a === '-f' || a === '--file') i++;
          continue;
        }
        if (a === '-i') {
          // BSD sed `-i ''` takes a backup extension arg
          if (i + 1 < rest.length && (rest[i + 1] === '' || /^\.[A-Za-z0-9_-]+$/.test(rest[i + 1]!))) {
            skipIndices.add(i + 1);
            i++;
          }
          continue;
        }
        continue;
      }
      if (!hasExplicitExpr) {
        skipIndices.add(i);
        hasExplicitExpr = true;
      }
    }
    return { skipIndices, codeIndices };
  }

  if (verbBase === 'awk' || verbBase === 'gawk' || verbBase === 'mawk' || verbBase === 'nawk') {
    let hasFromFile = false;
    let stopFlags = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!stopFlags && a === '--') { stopFlags = true; continue; }
      if (!stopFlags && a.startsWith('-') && a !== '-') {
        if (a === '-f' || a === '--file') { hasFromFile = true; i++; continue; }
        if (a === '-F' || a === '-v') {
          if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
          continue;
        }
        continue;
      }
      if (!hasFromFile) {
        skipIndices.add(i);
        break;
      }
    }
    return { skipIndices, codeIndices };
  }

  if (verbBase === 'git') {
    let k = 0;
    while (k < rest.length && rest[k]!.startsWith('-')) {
      const a = rest[k]!;
      if ((a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') && k + 1 < rest.length) k += 2;
      else k++;
    }
    const sub = rest[k];
    if (sub === 'grep') {
      classifySearchPatternArgs(rest, k + 1, skipIndices);
    } else if (sub === 'commit' || sub === 'tag' || sub === 'notes') {
      for (let i = k + 1; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--') break;
        if (a === '-m' || a === '--message' || /^-[A-Za-z]*m$/.test(a)) {
          if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
        } else if (a.startsWith('--message=') || /^-[A-Za-z]*m.+/.test(a)) {
          skipIndices.add(i);
        }
      }
    } else if (sub === 'log' || sub === 'rev-list' || sub === 'shortlog' || sub === 'reflog' || sub === 'blame' || sub === 'diff' || sub === 'show') {
      for (let i = k + 1; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--') break;
        if (a === '--grep' || a === '-S' || a === '-G' || a === '--author' || a === '--committer' || a === '--format' || a === '--pretty') {
          if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
        } else if (/^--(?:grep|author|committer|format|pretty)=/.test(a) || /^-[SG].+/.test(a)) {
          skipIndices.add(i);
        }
      }
    }
    return { skipIndices, codeIndices };
  }

  if (TEST_RUNNER_VERBS.has(verbBase) || PKG_RUNNER_VERBS.has(verbBase)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '-t' || a === '--testNamePattern' || a === '-g' || a === '--grep' || a === '-k') {
        if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
      } else if (/^--(?:testNamePattern|grep)=/.test(a) || /^-[tgk].+/.test(a)) {
        skipIndices.add(i);
      }
    }
    if (verbBase === 'bun') {
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--') break;
        if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') {
          if (i + 1 < rest.length) { codeIndices.add(i + 1); i++; }
        } else if (a.startsWith('--eval=') || a.startsWith('--print=')) {
          codeIndices.add(i);
        }
      }
    }
    return { skipIndices, codeIndices };
  }

  if (verbBase === 'gh') {
    const isApi = rest[0] === 'api';
    let skippedApiEndpoint = false;
    for (let i = isApi ? 1 : 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '--') break;
      if (a === '-t' || a === '--title' || a === '-b' || a === '--body' || a === '--notes') {
        if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
      } else if (/^--(?:title|body|notes)=/.test(a)) {
        skipIndices.add(i);
      } else if (isApi && (a === '-q' || a === '--jq' || a === '-f' || a === '-F' || a === '--raw-field' || a === '--field' || a === '-H' || a === '--header' || a === '-X' || a === '--method')) {
        if (i + 1 < rest.length) { skipIndices.add(i + 1); i++; }
      } else if (isApi && /^--(?:jq|raw-field|field|header|method)=/.test(a)) {
        skipIndices.add(i);
      } else if (isApi && !a.startsWith('-') && !skippedApiEndpoint) {
        skipIndices.add(i);
        skippedApiEndpoint = true;
      }
    }
    return { skipIndices, codeIndices };
  }

  if (INLINE_CODE_VERBS.has(verbBase)) {
    if (verbBase === 'deno' && rest[0] === 'eval') {
      for (let i = 1; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--') {
          if (i + 1 < rest.length) codeIndices.add(i + 1);
          break;
        }
        if (a.startsWith('-')) continue;
        codeIndices.add(i);
        break;
      }
      return { skipIndices, codeIndices };
    }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '--') break;
      const isCodeFlag = verbBase === 'php'
        ? (a === '-r' || a === '-R' || a === '-B' || a === '-E')
        : verbBase === 'perl'
          ? (a === '-e' || a === '-E')
          : (verbBase === 'python' || verbBase === 'python3')
            ? (a === '-c')
            : verbBase === 'ruby'
              ? (a === '-e')
              : (a === '-e' || a === '--eval' || a === '-p' || a === '--print');
      if (isCodeFlag) {
        if (i + 1 < rest.length) { codeIndices.add(i + 1); i++; }
      } else if (a.startsWith('--eval=') || a.startsWith('--print=')) {
        codeIndices.add(i);
      }
    }
  }

  return { skipIndices, codeIndices };
}

/**
 * Detects obvious outside-workspace file paths, redirections, `cd` / `env -C` targets, and outside-directory
 * environment variables (`$TMPDIR`, `$NVM_DIR`, `$XDG_*_HOME`, `$PWD`, `$OLDPWD`) in `run_command` and reports a
 * concise top-level directory scope (e.g. `/etc`, `~/Documents`) in the auto-refusal reason so the agent can work
 * around it inside the workspace.
 *
 * Because `run_command` always executes inside macOS kernel `sandbox-exec`, this pre-check intentionally skips
 * non-path arguments (`rg`/`grep` patterns, `git commit -m`/`git log --grep`, `vitest -t`, `sed`/`awk`/`jq` scripts,
 * `node -e`/`python3 -c` inline code, `echo`/`printf` text) and dynamic nested shells/variables (`sh -c "$CMD"`,
 * `cd "$dir"`) rather than running whole-command string scans that break routine development commands.
 */
function inspectOutsideWorkspaceAccess(
  cmd: string,
  cwdAbs: string,
  extraDirs: string[] | undefined,
  home: string,
): { outside: boolean; reason?: string } {
  const homeAbs = path.resolve(home);
  const homeReal = realOf(homeAbs);
  const allowedRoots = [cwdAbs, ...(extraDirs ?? []), '/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2'].map((r) => path.resolve(r));
  const allowedRealRoots = allowedRoots.map(realOf);
  const isAllowed = (p: string): boolean =>
    STRICT_EXEC_DIRS.some((d) => p === d || p.startsWith(`${d}/`))
    || STRICT_CELLAR_BIN_RE.test(p)
    || allowedRoots.some((r) => withinDir(p, r))
    || allowedRealRoots.some((r) => withinDir(p, r));

  const expandHomeLocal = (p: string): string => {
    if (p === '~') return home;
    if (p.startsWith('~/')) return path.join(home, p.slice(2));
    if (p.startsWith('$HOME')) return path.join(home, p.slice(5));
    if (p.startsWith('${HOME}')) return path.join(home, p.slice(7));
    return p;
  };
  const resolvePhys = (p: string, base: string): { abs: string; phys: string; globParentEscape: boolean } => {
    const rel = expandHomeLocal(p.replace(/^\$\{?HOME\}?/, '~'));
    const abs = path.resolve(base, rel);
    let phys = path.isAbsolute(rel) ? '/' : realOf(base);
    let globParentEscape = false;
    const segs = rel.split('/');
    for (const [i, seg] of segs.entries()) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { phys = path.dirname(phys); continue; }
      if (/[*?[]/.test(seg) && segs.slice(i + 1).includes('..')) {
        globParentEscape = true;
      }
      phys = realOf(path.join(phys, seg));
    }
    return { abs, phys, globParentEscape };
  };

  let foundOutside = false;
  const scopes = new Set<string>();
  let touchesSensitive = false;
  const classifyTarget = (target: string) => {
    foundOutside = true;
    if (target === homeAbs || target === homeReal) {
      touchesSensitive = true;
      return;
    }
    if (withinDir(target, homeAbs) || withinDir(target, homeReal)) {
      const baseHome = withinDir(target, homeReal) ? homeReal : homeAbs;
      const relHome = path.relative(baseHome, target);
      const first = relHome.split(path.sep)[0] ?? '';
      if (!first || first.startsWith('.')) {
        touchesSensitive = true;
      } else {
        scopes.add(`~/${first}`);
      }
      return;
    }
    const norm = target.replace(/^\/private\/(tmp|var|etc)(?=\/|$)/, '/$1');
    const first = norm.split('/').filter(Boolean)[0];
    if (!first) {
      touchesSensitive = true;
    } else {
      scopes.add(`/${first}`);
    }
  };

  const isPathWord = (w: string): boolean => {
    if (!w) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return false;
    // Ignore human text with spaces containing a slash (e.g. `"fix A / B"`, `"GET /health"`) unless it actually starts like a path.
    if (/\s/.test(w) && !/^(?:\/|~\/|\$\{?HOME\}?\/|\.{1,2}\/)/.test(w)) return false;
    return w.includes('/') || w === '..' || /^(~|\$\{?HOME\}?)(?:$|\/)/.test(w);
  };

  const checkPathAtBase = (w: string, base: string): void => {
    const { abs, phys, globParentEscape } = resolvePhys(w, base);
    if (globParentEscape) {
      foundOutside = true;
      touchesSensitive = true;
      return;
    }
    if (!isAllowed(abs)) classifyTarget(abs);
    if (!isAllowed(phys)) classifyTarget(phys);
  };

  const checkWordAgainstCwds = (rawVal: string, dynamic: boolean, cwds: Iterable<string>): void => {
    const w = rawVal.trim();
    if (!w) return;
    if (/^file:/i.test(w)) {
      foundOutside = true;
      touchesSensitive = true;
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return;
    if (dynamic && OUTSIDE_DIR_ENV_VAR_RE.test(w)) {
      foundOutside = true;
      touchesSensitive = true;
      return;
    }
    if (dynamic && /^~(?![/\s]|$)/.test(w)) {
      foundOutside = true;
      touchesSensitive = true;
      return;
    }
    const checkOne = (cand: string) => {
      if (!isPathWord(cand)) return;
      if (cand.startsWith('/')) {
        // Ignore virtual/URL paths whose top-level root segment does not exist on disk (e.g. `/my-app/`, `/repos/owner/repo`),
        // matching `policy.ts:327-328` (kernel `sandbox-exec` still enforces real filesystem confinement).
        const top = path.normalize(cand).split('/')[1] ?? '';
        if (top && !fsSync.existsSync(`/${top}`)) return;
      }
      if (/^(\/|~|\$)/.test(cand)) {
        checkPathAtBase(cand, cwdAbs);
        return;
      }
      for (const base of cwds) checkPathAtBase(cand, base);
    };
    checkOne(w);
    if (w.startsWith('-') && !NON_PATH_ATTACHED_FLAG_RE.test(w)) {
      const eq = w.indexOf('=');
      if (eq > 0) {
        checkOne(w.slice(eq + 1));
      } else {
        const opt = /^-+([A-Za-z]+)(.+)$/.exec(w);
        if (opt) {
          for (let k = 0; k <= opt[1]!.length; k++) {
            const v = opt[1]!.slice(k) + opt[2]!;
            checkOne(v);
          }
        }
      }
    }
  };

  const walkScopeCmd = (
    targetCmd: string,
    initialCwds: Iterable<string>,
    depth: number,
    inCmdSub = false,
  ): { finalCwds: Set<string>; allCwds: Set<string> } => {
    const tracker = createConfinedCwdTracker(initialCwds);
    const allCwds = new Set(initialCwds);
    const recordAllCwds = (cwds: Iterable<string>) => {
      for (const c of cwds) {
        allCwds.add(c);
        if (allCwds.size > 32) {
          foundOutside = true;
          touchesSensitive = true;
          return;
        }
      }
    };
    let sawCdpath = false;
    let prevOp: string | null = null;

    for (const ns of parseShellSegmentsWithNested(targetCmd)) {
      const cleanedWords = ns.words
        .map((w) => w.value.replace(/^[({]+/, '').replace(/[)}]+$/, ''))
        .filter(Boolean);
      if (cleanedWords.some((w) => /^CDPATH=/.test(w))) {
        sawCdpath = true;
      }
      const verbTok = !ns.queryOnly && ns.verbIdx < ns.words.length
        ? ns.words[ns.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '')
        : '';
      const verbBase = verbTok ? path.basename(verbTok).toLowerCase() : '';
      if (verbBase === 'pushd' || verbBase === 'popd') {
        foundOutside = true;
        touchesSensitive = true;
      }

      let cdTargetAbs: ((base: string) => string) | null = null;
      let cdNegated = false;
      const cdParsed = parseConfinedCdTarget(cleanedWords);
      if (cdParsed.kind === 'invalid' || (cdParsed.kind === 'target' && sawCdpath)) {
        foundOutside = true;
        touchesSensitive = true;
      } else if (cdParsed.kind === 'target') {
        const t = cdParsed.target;
        const tWord = ns.words.find((w) => w.value === t);
        if (tWord?.dynamic && OUTSIDE_DIR_ENV_VAR_RE.test(t)) {
          foundOutside = true;
          touchesSensitive = true;
        } else if (!tWord?.dynamic || !/\$/.test(t)) {
          if (/^(\/|~|\$)/.test(t)) checkPathAtBase(t, cwdAbs);
          else for (const base of tracker.curCwds) checkPathAtBase(t, base);
          const expanded = expandHomeLocal(t.replace(/^\$\{?HOME\}?/, '~'));
          cdTargetAbs = (base: string) => path.resolve(base, expanded);
          cdNegated = cdParsed.negated;
        }
      }

      let scriptInitialCwds: Set<string> = tracker.curCwds;
      if (ns.envChdirs.length > 0) {
        let curChdirCwds = new Set(tracker.curCwds);
        for (const ch of ns.envChdirs) {
          if (ch.dynamic && OUTSIDE_DIR_ENV_VAR_RE.test(ch.value)) {
            foundOutside = true;
            touchesSensitive = true;
            break;
          }
          if (!ch.dynamic || !/\$/.test(ch.value)) {
            if (/^(\/|~|\$)/.test(ch.value)) checkPathAtBase(ch.value, cwdAbs);
            else for (const base of curChdirCwds) checkPathAtBase(ch.value, base);
            const expanded = expandHomeLocal(ch.value.replace(/^\$\{?HOME\}?/, '~'));
            const nextSet = new Set<string>();
            for (const b of curChdirCwds) nextSet.add(path.resolve(b, expanded));
            recordAllCwds(nextSet);
            curChdirCwds = nextSet;
          }
        }
        scriptInitialCwds = curChdirCwds;
      }

      // Redirections are always file paths opened by the outer shell.
      for (const r of ns.redirs) {
        checkWordAgainstCwds(r.outerTarget || r.target, r.dynamic, tracker.curCwds);
      }

      const rest = !ns.queryOnly && ns.verbIdx < ns.words.length
        ? ns.words.slice(ns.verbIdx + 1).map((w) => w.value)
        : [];
      const { skipIndices, codeIndices } = verbBase && !(inCmdSub && (verbBase === 'echo' || verbBase === 'printf'))
        ? classifyNonPathArgs(verbBase, rest)
        : { skipIndices: new Set<number>(), codeIndices: new Set<number>() };
      const skipWordIndices = new Set<number>([...ns.scriptWordIndices, ...ns.envChdirWordIndices]);
      for (const idx of skipIndices) skipWordIndices.add(ns.verbIdx + 1 + idx);
      for (const idx of codeIndices) skipWordIndices.add(ns.verbIdx + 1 + idx);

      for (let wi = 0; wi < ns.words.length; wi++) {
        if (skipWordIndices.has(wi)) continue;
        // Skip env-assignment tokens before the verb (`VAR=val`); only real command args/redirs access files.
        if (wi < ns.verbIdx && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ns.words[wi]!.value)) continue;
        const word = ns.words[wi]!;
        const cwds = wi >= ns.verbIdx ? scriptInitialCwds : tracker.curCwds;
        checkWordAgainstCwds(word.outerValue || word.value, Boolean(word.dynamic), cwds);
      }

      if (depth < MAX_NESTED_SHELL_DEPTH) {
        for (const entry of ns.scripts) {
          const inner = walkScopeCmd(entry.script, scriptInitialCwds, depth + 1, entry.kind === 'cmdsub');
          recordAllCwds(inner.allCwds);
          if (entry.kind === 'subshell' && ns.extraArgs.length > 0) {
            for (const arg of ns.extraArgs) {
              checkWordAgainstCwds(arg, false, inner.allCwds);
            }
          }
          if (entry.kind === 'eval' && ns.op !== '|' && ns.op !== '|&' && ns.op !== '&') {
            if (!ns.inSubshell && prevOp !== '|' && prevOp !== '|&') {
              tracker.curCwds = new Set(inner.finalCwds);
            } else {
              tracker.curCwds = new Set([...tracker.curCwds, ...inner.finalCwds]);
            }
          }
        }
      }

      if (!advanceConfinedCwdTracker(tracker, cdTargetAbs, prevOp, ns.op, ns.inSubshell, cdNegated)) {
        foundOutside = true;
        touchesSensitive = true;
        break;
      }
      recordAllCwds(tracker.curCwds);
      prevOp = ns.op;
    }
    return { finalCwds: tracker.curCwds, allCwds };
  };

  walkScopeCmd(cmd, [cwdAbs], 0);

  if (!foundOutside) return { outside: false };
  if (touchesSensitive || scopes.size === 0) {
    return { outside: true, reason: '작업 폴더 밖 경로에는 접근할 수 없어요.' };
  }
  const scopeLabel = [...scopes].sort().slice(0, 4).join(', ');
  return {
    outside: true,
    reason: `작업 폴더 밖 경로(${scopeLabel})에는 접근할 수 없어요.`,
  };
}

/**
 * Best-effort heuristic detecting command substitution (`$(...)`, backticks), dynamic-decoding obfuscation
 * (`eval`, `base64 -d`/`--decode`), and inline interpreter execution (`python -c`, `node -e`, `bun -e`,
 * `deno eval`, `tsx -e`, `ts-node -e`, `perl -e`, `ruby -e`, `php -r`, `osascript`, or piped/heredoc/stdin
 * script execution) across both raw and quote/escape-normalized command text. Used by `isReadOnlyCacheSafeCommand`
 * to invalidate the per-turn workspace secret-file cache after any non-trivial command.
 */
function hasShellSubshellOrObfuscation(cmd: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && cmd[i + 1] === '(')) return true;
  }
  const norm = normalizeShellQuotes(cmd);
  for (const { seg } of splitShellSegmentsWithSep(norm)) {
    const tokens = tokenizeConfinedSegmentWords(seg);
    if (tokens.length === 0) continue;
    const verbIdx = stripLeadingEnvAndWrappers(tokens);
    if (verbIdx >= tokens.length) continue;
    const verbTok = tokens[verbIdx]!.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok).toLowerCase();
    const rest = tokens.slice(verbIdx + 1).map((t) => t.replace(/[)}]+$/, ''));
    if (verbBase === 'eval') return true;
    if (verbBase === 'base64') {
      for (const a of rest) {
        if (a === '--') break;
        if (/^-[A-Za-z]*[dD][A-Za-z]*$/.test(a) || a === '--decode') return true;
      }
    }
  }
  return hasInlineInterpreterCode(cmd);
}

/**
 * Detects inline code execution via scripting interpreters (`python -c`, `node`/`bun`/`ts-node -e|-p|--eval|--print`,
 * `tsx -e|--eval`, `deno eval`, `perl -e|-E`, `ruby -e`, `php -r`, `osascript`) as well as stdin execution via
 * pipe receiver (`| python3`), heredoc (`<<`), here-string (`<<<`), or `-` for `SCRIPT_EXEC_VERBS`.
 */
function hasInlineInterpreterCode(cmd: string): boolean {
  const matchesRaw = (text: string): boolean =>
    /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?python(?:\d+(?:\.\d+)?)?\b[^|;&\n]*(?:\s-[A-Za-z]*c(?:[\s|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?(?:node(?:js)?|bun|ts-node)\b[^|;&\n]*(?:\s-[A-Za-z]*[ep](?:[\s|;&)'"]|$)|\s--(?:eval|print)(?:[\s=|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?tsx\b[^|;&\n]*(?:\s-[A-Za-z]*e(?:[\s|;&)'"]|$)|\s--eval(?:[\s=|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?deno\b[^|;&\n]*\seval(?:[\s|;&)'"]|$)/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?perl\b[^|;&\n]*(?:\s-[A-Za-z]*[eE](?:[\s|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?ruby\b[^|;&\n]*(?:\s-[A-Za-z]*e(?:[\s|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?php\b[^|;&\n]*(?:\s-[A-Za-z]*r(?:[\s|;&)'"]|$))/i.test(text)
    || /(?:^|[;&|(\s])(?:[^\s;&|()]*\/)?osascript\b/i.test(text);
  if (matchesRaw(cmd)) return true;

  const norm = normalizeShellQuotes(cmd);
  for (const { seg, prevSep } of splitShellSegmentsWithSep(norm)) {
    const hasHereRedir = /<<</.test(seg) || /(?<!<)<<(?!<)/.test(seg);
    const tokens = tokenizeConfinedSegmentWords(seg);
    if (tokens.length === 0) continue;
    const verbIdx = stripLeadingEnvAndWrappers(tokens);
    if (verbIdx >= tokens.length) continue;
    const verbTok = tokens[verbIdx]!.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbRawBase = path.basename(verbTok).toLowerCase();
    const verbBase = verbRawBase.replace(/\d+(?:\.\d+)*$/, '');
    const rest = tokens.slice(verbIdx + 1).map((t) => t.replace(/[)}]+$/, ''));

    if (verbRawBase === 'osascript') return true;
    const isScriptExec = SCRIPT_EXEC_VERBS.has(verbRawBase) || SCRIPT_EXEC_VERBS.has(verbBase);
    if (isScriptExec) {
      if (prevSep === '|' || prevSep === '|&') return true;
      if (hasHereRedir || rest.some((a) => a === '-')) return true;
    }

    if (verbBase === 'python') {
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k]!;
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*c/.test(a)) return true;
        if ((a === '-m' || a === '-W' || a === '-X') && k + 1 < rest.length) k++;
      }
    } else if (verbRawBase === 'node' || verbRawBase === 'nodejs' || verbRawBase === 'bun' || verbRawBase === 'ts-node') {
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k]!;
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*[ep]$/.test(a) || /^-[ep]\S/.test(a) || /^--(?:eval|print)(?:=|$)/.test(a)) return true;
        if ((a === '-r' || a === '-C' || a === '-P' || a === '--require' || a === '--preload') && k + 1 < rest.length) k++;
      }
    } else if (verbRawBase === 'tsx') {
      for (const a of rest) {
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*e$/.test(a) || /^-e\S/.test(a) || /^--eval(?:=|$)/.test(a)) return true;
      }
    } else if (verbRawBase === 'deno') {
      for (const a of rest) {
        if (a === '--') break;
        if (a.startsWith('-')) continue;
        if (a === 'eval') return true;
        break;
      }
    } else if (verbRawBase === 'perl') {
      for (const a of rest) {
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*[eE]/.test(a)) return true;
      }
    } else if (verbRawBase === 'ruby') {
      for (const a of rest) {
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*e/.test(a)) return true;
      }
    } else if (verbRawBase === 'php') {
      for (const a of rest) {
        if (a === '--' || !a.startsWith('-')) break;
        if (/^-[A-Za-z]*r/.test(a)) return true;
      }
    }
  }
  return false;
}

const SECRET_DOT_PROBES = [
  '.env', '.envrc', '.env.local', '.env.production',
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
];
/** Extensionless secret filenames probed even when a glob has no `.` (avoids matching common prefixes like `app*`, `server*`, `auth*`). */
const SECRET_BARE_FILE_PROBES = [
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'keychain_dump',
];
/** Secret file extensions matched only against the extension glob after the last `.` (when not purely wildcard `.*`). */
const SECRET_EXTENSIONS = [
  'pem', 'key', 'p12', 'pfx', 'keystore', 'jks', 'p8', 'mobileprovision',
];
/** Secret filenames with common non-secret extensions (`.json`/`.yaml`/`.yml`/`.toml`/`.txt`/`.plist`); only probed when the glob contains `.` and a non-wildcard stem so `*.txt`, `*.json`, and `auth*` do not false-positive. */
const SECRET_NAMED_FILE_PROBES = [
  '.env', '.envrc',
  'credential.json', 'credentials.json', 'credentials.yaml', 'credentials.yml', 'credentials.toml', 'credentials.txt', 'credentials.plist',
  'secret.json', 'secrets.json', 'secret.yaml', 'secrets.yaml', 'secret.yml', 'secrets.yml', 'secrets.toml', 'secrets.txt', 'secrets.plist',
  'auth.json',
  'keychain_dump.txt',
];
const SCRIPT_EXEC_VERBS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'source', '.',
  'python', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'deno', 'bun', 'tsx', 'ts-node',
]);

/**
 * Quote-aware shell de-obfuscation for secret/guard inspection: removes `\\\r?\n` line continuations outside
 * single quotes (`echo pwn > .e\\\nnv`, `gr\\\nep -r`), strips quote pairs (`cat .e""nv`), and unescapes
 * backslash-escaped characters (`cat .e\nv`).
 */
function normalizeShellQuotes(cmd: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const nxt = cmd[i + 1]!;
        if (nxt === '\n') { i++; continue; }
        if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
        if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
          out += nxt;
          i++;
          continue;
        }
        out += ch;
        continue;
      }
      if (ch === '"') quote = null;
      else out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const nxt = cmd[i + 1]!;
      if (nxt === '\n') { i++; continue; }
      if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
      if (!/\s/.test(nxt)) {
        out += nxt;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

type BraceExpandResult =
  | { kind: 'none' }
  | { kind: 'expanded'; values: string[] }
  | { kind: 'overflow' };

/**
 * Expands bounded shell brace expressions (e.g. `.{e,}nv` -> `['.env', '.nv']`) for secret-path inspection.
 * Returns `{ kind: 'overflow' }` when exceeding branch or nesting-depth caps so callers fail closed instead of open.
 */
function expandSimpleBraces(tok: string): BraceExpandResult {
  if (!tok.includes('{') || !tok.includes('}')) return { kind: 'none' };
  const expanded = expandGlobBraces(tok);
  if (expanded === null) return { kind: 'overflow' };
  if (expanded.length === 1 && expanded[0] === tok) return { kind: 'none' };
  return { kind: 'expanded', values: expanded };
}

function globTokenMatchesSecret(tok: string): boolean {
  if (!tok || !/[*?[]/.test(tok)) return false;
  // Fail closed when a single unquoted glob token is overly complex (excessive length/wildcards) so adversarial globs
  // cannot bypass secret-file inspection or stall the event loop.
  if (tok.length > MAX_GLOB_PATTERN_CHARS || countGlobWildcards(tok) > MAX_GLOB_WILDCARDS) return true;
  const segs = tok.split('/').filter(Boolean);
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si]!;
    if (!/[*?[]/.test(seg) || /^[*?]+(?:\.[*?]+)?$/.test(seg)) continue;
    // Case-insensitive matching covers macOS APFS case-insensitive filenames (`cat .EN?`, `cat Server.PE?`, `cat ID_RS?`).
    const compiled = compileGlobRegExp(seg, { allowInvalidRange: true, ignoreCase: true });
    if (!compiled.ok) return true;
    if (seg.startsWith('.') || seg.startsWith('[')) {
      if (SECRET_DOT_PROBES.some((p) => compiled.re.test(p))) return true;
    }
    if (!seg.startsWith('.') && si === segs.length - 1) {
      if (SECRET_BARE_FILE_PROBES.some((p) => compiled.re.test(p))) return true;
      const dotIdx = seg.lastIndexOf('.');
      if (dotIdx >= 0) {
        const extGlob = seg.slice(dotIdx + 1);
        if (extGlob && !/^[*?]+$/.test(extGlob)) {
          const extCompiled = compileGlobRegExp(extGlob, { allowInvalidRange: true, ignoreCase: true });
          if (!extCompiled.ok || SECRET_EXTENSIONS.some((e) => extCompiled.re.test(e))) return true;
        }
        if (!/^[*?]+\.[^*?[]+$/.test(seg) && SECRET_NAMED_FILE_PROBES.some((p) => compiled.re.test(p))) return true;
      }
    }
  }
  return false;
}

/**
 * Tokenizes a shell command while tracking single/double quote and backslash state so glob/brace secret checks only
 * inspect tokens containing unquoted shell glob (`*`, `?`, `[`) or brace (`{`) metacharacters. Fully quoted strings
 * like `git commit -m "[dev-studio] fix"` or long JSON literals (`'[{"id":...}]'`) are not misclassified as globs,
 * while mixed tokens like `cat .e""n?` and line-continued tokens like `cat .e\\\nn?` still retain `hasUnquotedGlob: true`.
 */
function tokenizeShellForSecretScan(
  cmd: string,
): { value: string; hasUnquotedGlob: boolean; hasUnquotedBrace: boolean }[] {
  const out: { value: string; hasUnquotedGlob: boolean; hasUnquotedBrace: boolean }[] = [];
  let quote: "'" | '"' | null = null;
  let cur = '';
  let hasUnquotedGlob = false;
  let hasUnquotedBrace = false;
  const flush = () => {
    if (cur) out.push({ value: cur, hasUnquotedGlob, hasUnquotedBrace });
    cur = '';
    hasUnquotedGlob = false;
    hasUnquotedBrace = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const nxt = cmd[i + 1]!;
        if (nxt === '\n') { i++; continue; }
        if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
        cur += nxt;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const nxt = cmd[i + 1]!;
      if (nxt === '\n') { i++; continue; }
      if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
      cur += nxt;
      i++;
      continue;
    }
    if (/[\s|;&<>()=]/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '*' || ch === '?' || ch === '[') hasUnquotedGlob = true;
    if (ch === '{') hasUnquotedBrace = true;
    cur += ch;
  }
  flush();
  return out;
}

/**
 * File-path-only secret matcher (omits shell-command rules like bare `env`/`printenv`/`security`/`gh auth`/`op read`
 * and skips ordinary source-code extensions like `src/llm/keychain.ts`) so output redaction, `git show <rev>:<path>`,
 * and per-token command inspection do not false-positive on code property accesses (`obj.key`), diffs, or TS errors.
 */
const SECRET_FILE_PATH_RE = new RegExp([
  String.raw`(^|[/\\*])\.env(?:rc)?(?!\.(example|sample|template|dist)$)(\.[\w.-]+)?($|[/\\*])`,
  String.raw`(^|[/\\])[^/\\\s'"]+\.(pem|key|p12|pfx|keystore|jks|mobileprovision|p8)$`,
  String.raw`(^|[/\\])(id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|\.)`,
  String.raw`(^|[/\\])\.(ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc|git-credentials)(?:[/\\]|$)`,
  String.raw`(^|[/\\._-])(credentials?|secrets?)\.(json|ya?ml|toml|txt|plist)$`,
  String.raw`\.claude/\.credentials|\.codex/auth\.json|\.gemini/oauth|(^|[/\\._-])auth\.json$`,
].join('|'), 'i');
const SECRET_KEYCHAIN_FILE_RE = /(?:\.keychain(?:-db)?$|(?:^|[/\\._-])keychain[^/\\]*\.(?:txt|json|ya?ml|toml|plist|xml|csv|dump|bak|backup|old|raw|bin|db|sqlite3?|log|out|env|cfg|conf|ini)$|(?:^|[/\\._-])keychain[_.-](?:dump|export|backup|bak|secrets?|creds?|credentials?|passwords?)$)/i;
const AX_ENV_ACCESS_RE = /(?:\$\{?AX_[A-Z0-9_]+\}?|\b(?:process\.env|os\.environ|ENV)\s*(?:\.\s*|\[\s*['"])AX_[A-Z0-9_]+\b)/;
const AX_SHELL_VAR_RE = /\$\{?AX_[A-Z0-9_]+\}?/;
const SECRET_CLI_SECURITY_RE = /^(find|dump|export|add|delete)-(generic|internet)?-?password\b|^(find|dump|export)-(certificate|keychain|identity)\b/i;
const SECRET_CLI_GH_AUTH_RE = /^auth\s+(token|status\s+--show-token|refresh|login|logout)\b/i;
const SEARCH_PATTERN_VERBS = new Set(['rg', 'grep', 'egrep', 'fgrep']);
const INLINE_CODE_VERBS = new Set(['node', 'nodejs', 'python', 'python3', 'perl', 'ruby', 'php', 'deno', 'bun', 'tsx', 'ts-node']);

const SYSTEM_CA_BUNDLE_PATH_RE = /^(?:(?:\/private)?\/etc\/ssl\/(?:cert\.pem|certs\/[A-Za-z0-9._-]+\.pem)|\/(?:opt\/homebrew|usr\/local)\/(?:etc\/(?:ca-certificates|openssl(?:@[0-9.]+)?)\/cert\.pem|Cellar\/ca-certificates\/[A-Za-z0-9._-]+\/share\/ca-certificates\/cacert\.pem))$/;
const SYSTEM_CA_ALLOWED_DIRS = [
  '/etc/ssl',
  '/private/etc/ssl',
  '/opt/homebrew/etc/ca-certificates',
  '/opt/homebrew/Cellar/ca-certificates',
  '/usr/local/etc/ca-certificates',
  '/usr/local/Cellar/ca-certificates',
] as const;

function isSecretFilePath(p: string): boolean {
  if (!p) return false;
  if (SYSTEM_CA_BUNDLE_PATH_RE.test(p)) return false;
  if (SECRET_FILE_PATH_RE.test(p)) return true;
  if (SECRET_KEYCHAIN_FILE_RE.test(p) && !isSourceKvOnlyFile(p)) return true;
  return false;
}

/**
 * Inspects inline code passed via `node -e` / `python3 -c` for literal secret file paths (e.g. `'.env'`, `'server.key'`)
 * and `AX_*` env accesses while ignoring code property accesses (`item.key`, `d.key`) per `policy.ts:313`.
 */
function inlineCodeHasSecretFileRef(code: string): boolean {
  if (AX_ENV_ACCESS_RE.test(code)) return true;
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`/g)) {
    const lit = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!lit || /[(){}\[\];=,<>`]/.test(lit)) continue;
    if (isSecretFilePath(lit)) return true;
  }
  return false;
}

function commandTokenMatchesSecretFile(rawTok: string, verbBase: string): boolean {
  if (!rawTok) return false;
  if (isSecretFilePath(rawTok)) return true;
  // Option-attached paths (`--file=.env`, `-f.env`), skipping known non-path flags (`--grep=.env`, `-t...`, etc.)
  if (rawTok.startsWith('-')) {
    if (NON_PATH_ATTACHED_FLAG_RE.test(rawTok)) return false;
    const eq = rawTok.indexOf('=');
    if (eq > 0 && isSecretFilePath(rawTok.slice(eq + 1))) return true;
    const shortOpt = /^-[A-Za-z](.+)$/.exec(rawTok);
    if (shortOpt?.[1] && isSecretFilePath(shortOpt[1])) return true;
    return false;
  }
  // Git revision:path syntax (`git show HEAD:.env`, `git cat-file -p HEAD:certs/server.key`)
  if (verbBase === 'git' && rawTok.includes(':')) {
    const afterColon = rawTok.slice(rawTok.indexOf(':') + 1);
    if (isSecretFilePath(afterColon)) return true;
  }
  return false;
}

function hasSecretCommandRefSingle(cmd: string): boolean {
  // Keep bare `env` / `printenv` (and sensitive `printenv <KEY>`) blocked for `policy.ts` parity and defense-in-depth,
  // while `hasBareEnvOrPrintenvVerb` allows targeted non-sensitive lookups like `printenv NODE_ENV`.
  if (hasBareEnvOrPrintenvVerb(cmd)) return true;

  const segs = parseShellSegmentsWithNested(cmd);
  for (let si = 0; si < segs.length; si++) {
    const ns = segs[si]!;
    for (const r of ns.redirs) {
      if (isSecretFilePath(r.target)) return true;
      if (r.dynamic && AX_SHELL_VAR_RE.test(r.outerTarget || r.target)) return true;
    }
    if (ns.queryOnly || ns.verbIdx >= ns.words.length) continue;
    const verbTok = ns.words[ns.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok).toLowerCase();
    const restWords = ns.words.slice(ns.verbIdx + 1);
    const rest = restWords.map((w) => w.value);

    if (verbBase === 'security' && SECRET_CLI_SECURITY_RE.test(rest.join(' '))) return true;
    if ((verbBase === 'gh' || verbBase === 'glab') && SECRET_CLI_GH_AUTH_RE.test(rest.join(' '))) return true;
    if (verbBase === '1password' || (verbBase === 'op' && /^(read|item|signin)$/i.test(rest[0] ?? ''))) return true;

    // If `echo`/`printf` pipes directly into an interpreter (`echo 'open(".env")' | python3`), inspect its payload as inline code.
    if ((verbBase === 'echo' || verbBase === 'printf') && (ns.op === '|' || ns.op === '|&')) {
      const nextSeg = segs[si + 1];
      if (nextSeg && !nextSeg.queryOnly && nextSeg.verbIdx < nextSeg.words.length) {
        const nextVerb = path.basename(nextSeg.words[nextSeg.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '')).toLowerCase();
        if (INLINE_CODE_VERBS.has(nextVerb) && rest.some((a) => inlineCodeHasSecretFileRef(a))) {
          return true;
        }
      }
    }

    const { skipIndices, codeIndices } = classifyNonPathArgs(verbBase, rest);

    for (let i = 0; i < restWords.length; i++) {
      const word = restWords[i]!;
      const arg = word.value;
      // Still block dynamic `$AX_*` shell variable expansion even in `echo $AX_SUB_TOKEN` (while skipping single-quoted/search literals).
      if (word.dynamic && AX_SHELL_VAR_RE.test(word.outerValue || arg) && !SEARCH_PATTERN_VERBS.has(verbBase)) {
        return true;
      }
      if (arg.startsWith('--eval=') && INLINE_CODE_VERBS.has(verbBase)) {
        if (inlineCodeHasSecretFileRef(arg.slice('--eval='.length))) return true;
        continue;
      }
      if (codeIndices.has(i)) {
        if (inlineCodeHasSecretFileRef(arg)) return true;
        continue;
      }
      if (skipIndices.has(i)) continue;
      if (commandTokenMatchesSecretFile(arg, verbBase)) return true;
    }
  }

  // Keep commas attached inside brace tokens (`.{e,}nv`) so bounded brace expansion can inspect every branch,
  // but only run brace/glob expansion on tokens whose metacharacters appear outside shell quotes.
  for (const { value: rawTok, hasUnquotedGlob, hasUnquotedBrace } of tokenizeShellForSecretScan(cmd)) {
    if (!rawTok) continue;
    if (hasUnquotedBrace) {
      const braceExpanded = expandSimpleBraces(rawTok);
      if (braceExpanded.kind === 'overflow') return true;
      if (braceExpanded.kind === 'expanded') {
        for (const cand of braceExpanded.values) {
          if (isSecretFilePath(cand) || (hasUnquotedGlob && globTokenMatchesSecret(cand))) return true;
        }
        continue;
      }
    }
    if (!hasUnquotedGlob) continue;
    for (const tok of rawTok.split(',')) {
      if (globTokenMatchesSecret(tok)) return true;
    }
  }
  return false;
}

/**
 * Best-effort check for direct, quote/escape-obfuscated, brace-expanded, glob-expanded, or nested-shell
 * (`sh -c`, `bash -c`, `eval`, `$(...)`) secret references in `run_command` (e.g. `cat .e""nv`, `cat .{e,}nv`,
 * `cat .en?`, `sh -c 'cat .en? | base64'`, `cat *.pe?`, `printenv`, `$AX_*`).
 */
function hasSecretCommandRef(cmd: string): boolean {
  if (hasSecretCommandRefSingle(cmd)) return true;
  const nested = collectNestedShellScripts(cmd);
  for (const script of nested.scripts) {
    if (hasSecretCommandRefSingle(script)) return true;
  }
  // Extra positional args passed to `sh -c <script> <arg0> <arg1>...` may be expanded unquoted via `$1`/`$@` inside.
  for (const arg of nested.extraArgs) {
    if (!arg) continue;
    if (isSecretFilePath(arg)) return true;
    const braceExpanded = expandSimpleBraces(arg);
    if (braceExpanded.kind === 'overflow') return true;
    if (braceExpanded.kind === 'expanded' && braceExpanded.values.some((c) => isSecretFilePath(c) || globTokenMatchesSecret(c))) {
      return true;
    }
    for (const tok of arg.split(',')) {
      if (globTokenMatchesSecret(tok)) return true;
    }
  }
  return false;
}

/**
 * Skips leading shell control keywords, `VAR=val` env assignments, and command wrappers (`env`, `command`,
 * `nohup`, `time`, `nice`, `timeout`, `exec`, `builtin`, `stdbuf`) via `policy.ts`'s shared `skipShellWrappers`
 * and returns the index of the actual command verb token (or `tokens.length` for query-only `command -v`/`-V`).
 */
function stripLeadingEnvAndWrappers(tokens: readonly string[]): number {
  return skipShellWrappers(tokens.map((value) => ({ value })), false).verbIdx;
}

interface ShellSegment {
  seg: string;
  prevSep: string;
}

/**
 * Splits a quote-normalized shell command on `;`, `&&`, `||`, `|&`, `|`, `\n`, and background `&`
 * via `policy.ts`'s shared `splitConfinedShellOps`, recording each segment's preceding separator so callers
 * can detect pipe receivers (`|`, `|&`).
 */
function splitShellSegmentsWithSep(norm: string): ShellSegment[] {
  const parts = splitConfinedShellOps(norm);
  return parts.map((p, idx) => ({ seg: p.seg, prevSep: idx > 0 ? (parts[idx - 1]!.op ?? '') : '' }));
}

function splitShellSegments(norm: string): string[] {
  return splitShellSegmentsWithSep(norm).map((s) => s.seg);
}

/**
 * Detects `.git/hooks` / `.git/config` references, dangerous `git config` / `git -c` keys (`core.hooksPath`,
 * `core.fsmonitor` except safe `core.fsmonitor=false`, `core.pager`, `core.editor`, `core.sshCommand`, `core.askPass`,
 * `core.gitProxy`, `core.worktree`, `credential.helper`, `diff.external`, `include.path`, `includeIf.*.path`,
 * `gpg.program`, `uploadpack.packObjectsHook`, `filter.*.clean|smudge|process`, shell `!` aliases), and git config/exec
 * env var assignments (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_SSH_COMMAND`, etc.)
 * using parsed shell segments so `rg "core.fsmonitor"`, `git commit -m "fix core.hooksPath"`,
 * `npx vitest run -t "blocks .git/hooks"`, and `git -c core.fsmonitor=false status` work cleanly.
 */
const GIT_META_PATH_RE = /(?:^|[/\\])\.git\/(?:hooks|config(?:\.worktree)?)(?:$|[/\\])/i;
const GIT_DANGEROUS_CONFIG_KEY_RE = /^(?:core\.(?:hooksPath|fsmonitor|pager|editor|sshCommand|askPass|gitProxy|worktree)|credential\.helper|diff\.external|sequence\.editor|merge\.tool|include\.path|includeIf\.[^=\s]+\.path|gpg(?:\.[^=\s]+)?\.program|uploadpack\.packObjectsHook|filter\.[^=\s]+\.(?:clean|smudge|process))$/i;
const GIT_DANGEROUS_ALIAS_KEY_RE = /^alias\.[^=\s]+$/i;
const GIT_DANGEROUS_ENV_ASSIGN_RE = /^(?:GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|GLOBAL|SYSTEM)|GIT_(?:SSH_COMMAND|EXTERNAL_DIFF|PROXY_COMMAND))=/i;
const GIT_SAFE_BOOL_FALSE_RE = /^(?:false|0|no|off)$/i;

const GIT_SENSITIVE_CHILDREN = ['hooks', 'config', 'config.worktree'];

function isDangerousGitConfigEntry(rawKey: string, rawVal?: string): boolean {
  const key = rawKey.trim();
  if (!key) return false;
  if (key.toLowerCase() === 'core.fsmonitor' && rawVal !== undefined && GIT_SAFE_BOOL_FALSE_RE.test(rawVal.trim())) {
    return false;
  }
  if (GIT_DANGEROUS_CONFIG_KEY_RE.test(key)) return true;
  if (GIT_DANGEROUS_ALIAS_KEY_RE.test(key) && rawVal !== undefined && rawVal.trimStart().startsWith('!')) {
    return true;
  }
  return false;
}

function tokenMatchesGitMetaPath(rawTok: string): boolean {
  if (!rawTok) return false;
  if (GIT_META_PATH_RE.test(rawTok)) return true;
  if (rawTok.startsWith('-') && !NON_PATH_ATTACHED_FLAG_RE.test(rawTok)) {
    const eq = rawTok.indexOf('=');
    if (eq > 0 && GIT_META_PATH_RE.test(rawTok.slice(eq + 1))) return true;
    const shortOpt = /^-[A-Za-z](.+)$/.exec(rawTok);
    if (shortOpt?.[1] && GIT_META_PATH_RE.test(shortOpt[1])) return true;
  }
  return false;
}

function inlineCodeHasGitMetaPathRef(code: string): boolean {
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`/g)) {
    const lit = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!lit || /[(){}\[\];=,<>`]/.test(lit)) continue;
    if (GIT_META_PATH_RE.test(lit)) return true;
  }
  return false;
}

function globTokenMatchesGitHookOrConfig(tok: string): boolean {
  if (!tok || !/[*?[]/.test(tok)) return false;
  const segs = tok.split('/').filter(Boolean);
  for (let i = 0; i + 1 < segs.length; i++) {
    const seg = segs[i]!;
    if (!globMatchesGitSegment(seg)) continue;
    const next = segs[i + 1]!;
    const nextLower = next.toLowerCase();
    if (nextLower === 'hooks' || nextLower === 'config' || nextLower === 'config.worktree') return true;
    if (/[*?[]/.test(next)) {
      const compiled = compileGlobRegExp(next, { allowInvalidRange: true, ignoreCase: true });
      if (!compiled.ok || GIT_SENSITIVE_CHILDREN.some((c) => compiled.re.test(c))) return true;
    }
  }
  return false;
}

function hasGitHookOrConfigCommandRefSingle(cmd: string): boolean {
  for (const ns of parseShellSegmentsWithNested(cmd)) {
    for (const r of ns.redirs) {
      if (GIT_META_PATH_RE.test(r.target)) return true;
    }
    for (let wi = 0; wi < ns.verbIdx && wi < ns.words.length; wi++) {
      if (GIT_DANGEROUS_ENV_ASSIGN_RE.test(ns.words[wi]!.value)) return true;
    }
    if (ns.queryOnly || ns.verbIdx >= ns.words.length) continue;
    const verbTok = ns.words[ns.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok).toLowerCase();
    const rest = ns.words.slice(ns.verbIdx + 1).map((w) => w.value);

    if (verbBase === 'export' || verbBase === 'declare' || verbBase === 'typeset') {
      if (rest.some((a) => GIT_DANGEROUS_ENV_ASSIGN_RE.test(a))) return true;
    }

    if (verbBase === 'git') {
      let k = 0;
      while (k < rest.length && rest[k]!.startsWith('-')) {
        const a = rest[k]!;
        if (a === '-c' && k + 1 < rest.length) {
          const kv = rest[k + 1]!;
          const eq = kv.indexOf('=');
          const key = eq >= 0 ? kv.slice(0, eq) : kv;
          const val = eq >= 0 ? kv.slice(eq + 1) : undefined;
          if (isDangerousGitConfigEntry(key, val)) return true;
          k += 2;
          continue;
        }
        if (/^-c.+/.test(a)) {
          const kv = a.slice(2);
          const eq = kv.indexOf('=');
          const key = eq >= 0 ? kv.slice(0, eq) : kv;
          const val = eq >= 0 ? kv.slice(eq + 1) : undefined;
          if (isDangerousGitConfigEntry(key, val)) return true;
          k++;
          continue;
        }
        if (a === '--config-env' && k + 1 < rest.length) {
          const key = rest[k + 1]!.split('=')[0] ?? '';
          if (isDangerousGitConfigEntry(key)) return true;
          k += 2;
          continue;
        }
        if (a.startsWith('--config-env=')) {
          const key = a.slice('--config-env='.length).split('=')[0] ?? '';
          if (isDangerousGitConfigEntry(key)) return true;
          k++;
          continue;
        }
        if ((a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') && k + 1 < rest.length) {
          k += 2;
        } else {
          k++;
        }
      }
      const sub = rest[k];
      if (sub === 'config') {
        const positionals: string[] = [];
        for (let i = k + 1; i < rest.length; i++) {
          const a = rest[i]!;
          if (a === '--') {
            positionals.push(...rest.slice(i + 1));
            break;
          }
          if (a === '-f' || a === '--file' || a === '--blob') {
            if (i + 1 < rest.length && tokenMatchesGitMetaPath(rest[i + 1]!)) return true;
            i++;
            continue;
          }
          if (a.startsWith('--file=') && tokenMatchesGitMetaPath(a.slice('--file='.length))) return true;
          if (a.startsWith('-')) continue;
          positionals.push(a);
        }
        // `git config [sub-action like set/get] <key> [value]`
        const keyOffset = positionals[0] && /^(?:set|get|unset|list|rename-section|remove-section)$/i.test(positionals[0]) ? 1 : 0;
        const cfgKey = positionals[keyOffset];
        const cfgVal = positionals[keyOffset + 1];
        if (cfgKey && isDangerousGitConfigEntry(cfgKey, cfgVal)) return true;
      }
    }

    const { skipIndices, codeIndices } = classifyNonPathArgs(verbBase, rest);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg.startsWith('--eval=') && INLINE_CODE_VERBS.has(verbBase)) {
        if (inlineCodeHasGitMetaPathRef(arg.slice('--eval='.length))) return true;
        continue;
      }
      if (codeIndices.has(i)) {
        if (inlineCodeHasGitMetaPathRef(arg)) return true;
        continue;
      }
      if (skipIndices.has(i)) continue;
      if (tokenMatchesGitMetaPath(arg)) return true;
    }
  }

  for (const { value: rawTok, hasUnquotedGlob, hasUnquotedBrace } of tokenizeShellForSecretScan(cmd)) {
    if (!rawTok) continue;
    if (hasUnquotedBrace) {
      const braceExpanded = expandSimpleBraces(rawTok);
      if (braceExpanded.kind === 'overflow') return true;
      if (braceExpanded.kind === 'expanded') {
        for (const cand of braceExpanded.values) {
          if (GIT_META_PATH_RE.test(cand) || (hasUnquotedGlob && globTokenMatchesGitHookOrConfig(cand))) return true;
        }
        continue;
      }
    }
    if (!hasUnquotedGlob) continue;
    for (const tok of rawTok.split(',')) {
      if (globTokenMatchesGitHookOrConfig(tok)) return true;
    }
  }
  return false;
}

function hasGitHookOrConfigCommandRef(cmd: string): boolean {
  if (hasGitHookOrConfigCommandRefSingle(cmd)) return true;
  const nested = collectNestedShellScripts(cmd);
  for (const script of nested.scripts) {
    if (hasGitHookOrConfigCommandRefSingle(script)) return true;
  }
  for (const arg of nested.extraArgs) {
    if (!arg) continue;
    if (GIT_META_PATH_RE.test(arg) || globTokenMatchesGitHookOrConfig(arg)) return true;
  }
  return false;
}

/**
 * Detects Git object-store reading commands (`git archive`, `git cat-file -p / --batch* / <rev>:<secret>`,
 * and `git show <rev>:<secret>`) that bypass filename-based Seatbelt `file-read*` rules by reading directly
 * from `.git/objects` packfiles. Routine filesystem commands (`grep -r`, `rg`, `find -exec`, `xargs`, `tar`,
 * brace expansion like `mkdir -p src/{a,b}`) are left to macOS `sandbox-exec` kernel confinement + output
 * value redaction so having `.env` in a repo never breaks everyday development commands.
 */
function hasRecursiveSecretReadCommandSingle(cmd: string): boolean {
  for (const ns of parseShellSegmentsWithNested(cmd)) {
    if (ns.queryOnly || ns.verbIdx >= ns.words.length) continue;
    const verbTok = ns.words[ns.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok);
    if (verbBase !== 'git') continue;
    const rest = ns.words.slice(ns.verbIdx + 1).map((w) => w.value.replace(/[)}]+$/, ''));

    let k = 0;
    while (k < rest.length) {
      const a = rest[k]!;
      if (!a.startsWith('-')) break;
      if (
        (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree'
          || a === '--namespace' || a === '--super-prefix' || a === '--config-env' || a === '--attr-source')
        && k + 1 < rest.length
      ) {
        k += 2;
      } else {
        k++;
      }
    }
    const sub = rest[k];
    if (sub === 'archive') return true;
    if (sub === 'cat-file') {
      for (let j = k + 1; j < rest.length; j++) {
        const arg = rest[j]!;
        if (
          arg === '--batch'
          || arg === '--batch-all-objects'
          || arg.startsWith('--batch=')
          || arg === '--batch-command'
          || /^-[A-Za-z]*p[A-Za-z]*$/.test(arg)
        ) {
          return true;
        }
        if (!arg.startsWith('-') && arg.includes(':')) {
          const targetPath = arg.slice(arg.indexOf(':') + 1);
          if (isSecretFilePath(targetPath)) return true;
        }
      }
    } else if (sub === 'show') {
      for (let j = k + 1; j < rest.length; j++) {
        const arg = rest[j]!;
        if (!arg.startsWith('-') && arg.includes(':')) {
          const targetPath = arg.slice(arg.indexOf(':') + 1);
          if (isSecretFilePath(targetPath)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Detects Git object-store commands (`git archive`, `git cat-file -p/--batch*`, `git show <rev>:<secret>`)
 * that can dump secret files stored in `.git/objects` despite kernel filename rules, including when wrapped
 * in `VAR=val`, command wrappers, or nested shells (`sh -c`, `bash -c`, `eval`, `$(...)`).
 */
function hasRecursiveSecretReadCommand(cmd: string): boolean {
  if (hasRecursiveSecretReadCommandSingle(cmd)) return true;
  for (const script of collectNestedShellScripts(cmd).scripts) {
    if (hasRecursiveSecretReadCommandSingle(script)) return true;
  }
  return false;
}

/** Lock/sourcemap extensions skipped completely from secret-value scanning so they never consume scan budget or corrupt output. */
const SKIP_SECRET_VALUE_EXTS = new Set(['.lock', '.map']);
/**
 * Source/documentation extensions restricted to explicit `SECRET_VALUE_KEY_RE` KV extraction so normal code
 * (e.g. `src/keychain_helper.ts`) never corrupts `read_file` with `[가림]`, while secret files with script/code
 * extensions (e.g. `.env.sh`, `keychain_settings.py`, `keychain_config.php`) still redact real secret assignments.
 */
const SOURCE_KV_ONLY_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.scala',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.cs', '.php', '.lua', '.zig', '.ex', '.exs', '.erl', '.dart',
  '.sh', '.bash', '.zsh', '.fish', '.ps1',
  '.md', '.mdx', '.rst', '.adoc',
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.svg', '.vue', '.svelte',
  '.sql', '.graphql', '.gql', '.proto',
]);
const SHELL_SCRIPT_EXTS = new Set(['.sh', '.bash', '.zsh', '.fish']);
const RAW_SECRET_FILE_EXTS = new Set(['.pem', '.key', '.p8', '.p12', '.pfx', '.token', '.secret', '.asc', '.gpg']);
const RAW_SECRET_BASENAME_RE = /^(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|\.git-credentials|\.npmrc|\.yarnrc|\.pypirc)$/i;
const STRONG_SECRET_VALUE_KEY_RE = /^(?:DATABASE_URL|PGPASSWORD|REDIS_URL)$|(?:^|_)(?:TOKEN|API_?KEY|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|DSN|WEBHOOK(?:_URL)?|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?(?:KEY|TOKEN|SECRET|PASS)|SIGNING_?KEY|ENCRYPTION_?KEY|CLIENT_?SECRET|COOKIE_?SECRET|SESSION_?SECRET|JWT_?SECRET|BEARER)S?(?:$|_)|(?:^|_)(?:PW|PIN|SALT)S?$/i;
const BROAD_SECRET_VALUE_KEY_RE = /(?:^|_)(?:KEY|AUTH)S?$/i;
const NON_SECRET_META_KEY_RE = /(?:^|_)(?:HEADER|LABEL|FIELD|TYPE|MODE|SCHEME|PREFIX|ALG|ALGORITHM|FORMAT)S?$/i;
const NON_SECRET_PATH_OR_ORIGIN_KEY_RE = /^(?:NEXT_PUBLIC|VITE|PUBLIC|REACT_APP|NUXT_PUBLIC)_|(?:^|_)(?:DIR|PATH|ROOT|ORIGINS?|DOMAINS?|NAMES?|MODELS?|IMAGES?|BUCKETS?|VERSIONS?|TAGS?|DB|DATABASE|HOST|PORT|REGION|ZONE|ENV|STAGE|BRANCH|REPO|PROJECT|APP|SERVICE|TOPIC|QUEUE|TABLE|SCHEMA|INDEX|PREFIX|SUFFIX|LOCALE|LANG|TZ|TIMEZONE|EMAIL|USER|USERNAME|OWNER|AUTHOR|ORG|TEAM|ID)S?$/i;
const NON_SECRET_FILESYSTEM_PATH_RE = /^(?:\/(?:Users|home|var|tmp|private|opt|usr|etc|Library|Applications|Volumes|srv|mnt)\/[^\s:@]+|\.{1,2}\/[^\s:@]+)$/;
const NON_SECRET_URL_OR_DOMAIN_LIST_RE = /^(?:https?:\/\/[^:@/\s,]+(?::\d+)?(?:\/[^\s?,]*)?(?:,https?:\/\/[^:@/\s,]+(?::\d+)?(?:\/[^\s?,]*)?)+|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{2,5})?(?:,[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{2,5})?)*)$/i;
const SHORT_PLAIN_IDENT_RE = /^[a-z][a-z_-]*$/i;
const TRIVIAL_NON_SECRET_VALUES = new Set([
  'true', 'false', 'null', 'undefined', 'none', 'empty', 'default', 'unknown',
  'localhost', '127.0.0.1', '0.0.0.0', 'example.com',
  'development', 'production', 'staging', 'testing', 'preview', 'sandbox', 'local',
  'postgres', 'postgresql', 'mysql', 'mariadb', 'sqlite', 'sqlite3', 'mongodb', 'redis', 'memcached',
  'info', 'debug', 'warn', 'warning', 'error', 'fatal', 'trace', 'verbose', 'silent',
  'utf8', 'utf-8', 'ascii', 'json', 'text', 'html', 'plain', 'enabled', 'disabled',
  'service_account', 'authorized_user', 'bearer', 'basic', 'oauth', 'oauth2',
  'password', 'changeme', 'secret', 'authorization', 'placeholder', 'example', 'sample', 'test', 'admin', 'root', 'user',
]);
const CREDENTIAL_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const KNOWN_TOKEN_PREFIX_RE = /^(?:sk-|pk_|rk_|gh[pousr]_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.|glpat-|npm_|pypi-|hf_|r8_|Bearer\s+\S)/;
const NON_SECRET_LITERAL_RE = new RegExp([
  String.raw`^(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)/[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)?$`,
  String.raw`^https?://[^:@/\s]+(?::\d+)?(?:/[^\s?]*)?$`,
  String.raw`^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp)://(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:/[^\s?]*)?$`,
  String.raw`^[a-z]{2,3}_[A-Z]{2}(?:\.[A-Za-z0-9-]+)?$`,
  String.raw`^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$`,
  String.raw`^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`,
  String.raw`^[a-z]{2}-[a-z]+-\d+$`,
  String.raw`^[a-z0-9.-]+:\d{2,5}$`,
].join('|'));

function isSkippedSecretValueFile(rel: string): boolean {
  const ext = path.extname(rel).toLowerCase();
  return Boolean(ext && SKIP_SECRET_VALUE_EXTS.has(ext));
}

function isSourceKvOnlyFile(rel: string): boolean {
  const ext = path.extname(rel).toLowerCase();
  return Boolean(ext && SOURCE_KV_ONLY_EXTS.has(ext));
}

function normalizeSecretKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.]+/g, '_');
}

function isSecretValueKey(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeSecretKey(key);
  if (NON_SECRET_META_KEY_RE.test(normalized)) return false;
  return STRONG_SECRET_VALUE_KEY_RE.test(normalized) || BROAD_SECRET_VALUE_KEY_RE.test(normalized);
}

function isBroadSecretValueKey(key: string): boolean {
  if (!key) return false;
  const normalized = normalizeSecretKey(key);
  return !STRONG_SECRET_VALUE_KEY_RE.test(normalized) && BROAD_SECRET_VALUE_KEY_RE.test(normalized);
}

/** pnpm and similar package managers hardlink every file under `node_modules/` from a content-addressed store. */
function isNodeModulesHardlinkExempt(rel: string): boolean {
  const norm = rel.replace(/\\/g, '/');
  return norm === 'node_modules' || norm.startsWith('node_modules/') || norm.includes('/node_modules/');
}

function hasNulByte(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isRawSecretKeyFile(rel: string): boolean {
  const ext = path.extname(rel).toLowerCase();
  if (RAW_SECRET_FILE_EXTS.has(ext)) return true;
  return RAW_SECRET_BASENAME_RE.test(path.basename(rel));
}

function looksLikeSecretValue(v: string): boolean {
  if (v.length < MIN_SECRET_VALUE_LEN) return false;
  if (TRIVIAL_NON_SECRET_VALUES.has(v.toLowerCase())) return false;
  if (CREDENTIAL_URL_RE.test(v) || KNOWN_TOKEN_PREFIX_RE.test(v)) return true;
  if (NON_SECRET_LITERAL_RE.test(v)) return false;
  if (NON_SECRET_FILESYSTEM_PATH_RE.test(v) || NON_SECRET_URL_OR_DOMAIN_LIST_RE.test(v)) return false;
  if (/\s/.test(v)) return false;
  if (/^[A-Za-z][A-Za-z_-]*$/.test(v)) return false;
  // Simple lowercase/digit identifiers or Docker/model tags (`orca-api-v2`, `claude-3-5-sonnet`,
  // `node:22-alpine`, `my-bucket-2026`, `orca_prod_2`) are ordinary config values, not secrets.
  if (/^[a-z0-9][a-z0-9._:-]*$/.test(v) && !/^[0-9a-f]{32,}$/.test(v)) return false;
  const hasAlpha = /[A-Za-z]/.test(v);
  const hasDigit = /\d/.test(v);
  const hasUpper = /[A-Z]/.test(v);
  const hasLower = /[a-z]/.test(v);
  const hasSym = /[^A-Za-z0-9_-]/.test(v);
  if (v.length >= 32 && /^[0-9a-fA-F]+$/.test(v)) return true;
  if (v.length >= 16 && hasUpper && hasLower && hasDigit) return true;
  if (v.length >= 20 && hasAlpha && (hasDigit || hasSym) && ((hasUpper && hasLower) || hasSym)) return true;
  return false;
}

/**
 * Extracts secret values (length >= 8) from a workspace secret config/key/credential file (`.env*`, `*.pem`,
 * `.npmrc`, credentials JSON/YAML, etc.) so command/grep/unapproved-read outputs can redact raw secret values
 * even when indirectly read via shell tricks, without corrupting normal source code identifiers (`development`, `postgres`, etc.).
 */
function extractSecretValuesFromFile(rel: string, text: string, out: Set<string>): void {
  if (isSkippedSecretValueFile(rel)) return;

  const addRawVal = (raw: string) => {
    if (out.size >= MAX_EXTRACTED_SECRET_VALUES) return;
    const v = raw.trim();
    if (v.length < MIN_SECRET_VALUE_LEN) return;
    if (TRIVIAL_NON_SECRET_VALUES.has(v.toLowerCase())) return;
    out.add(v);
  };

  const addPemBlocks = (src: string) => {
    const pemRe = /-----BEGIN [A-Z0-9 ]+-----([\s\S]*?)-----END [A-Z0-9 ]+-----/g;
    let m: RegExpExecArray | null;
    while ((m = pemRe.exec(src)) !== null) {
      const body = m[1]!.trim();
      addRawVal(body);
      for (const line of body.split(/\r?\n/)) addRawVal(line);
    }
  };

  const addKvVal = (key: string, raw: string, keyOnly = false) => {
    if (out.size >= MAX_EXTRACTED_SECRET_VALUES) return;
    const v = raw.trim();
    if (v.length < MIN_SECRET_VALUE_LEN) return;
    if (TRIVIAL_NON_SECRET_VALUES.has(v.toLowerCase())) return;
    if (v.includes('-----BEGIN')) addPemBlocks(v);
    if (isSecretValueKey(key)) {
      if (NON_SECRET_LITERAL_RE.test(v) && !CREDENTIAL_URL_RE.test(v)) return;
      // Avoid redacting ordinary lowercase identifiers/config values (e.g. `SERVICE_KEY = 'dev-studio'`,
      // `AUTH = 'required'`, `DEFAULT_KEY=template`) in source files or broad `KEY`/`AUTH` keys while still
      // extracting tokens, digit/mixed-case secrets, and long passphrases (>= 16 chars).
      if ((keyOnly || isBroadSecretValueKey(key)) && v.length < 16 && SHORT_PLAIN_IDENT_RE.test(v)) return;
      out.add(v);
      return;
    }
    if (!keyOnly && looksLikeSecretValue(v)) {
      if (key && NON_SECRET_PATH_OR_ORIGIN_KEY_RE.test(normalizeSecretKey(key)) && !CREDENTIAL_URL_RE.test(v) && !KNOWN_TOKEN_PREFIX_RE.test(v)) {
        return;
      }
      out.add(v);
    }
  };

  // 1) PEM / private key blocks (both full body and individual lines so partial reads are redacted too).
  if (text.includes('-----BEGIN')) {
    addPemBlocks(text);
  }

  // 1b) Source/script extensions matched by `isSecretPath` (e.g. `.env.sh`, `keychain_settings.py`,
  // `keychain_config.php`, `src/keychain_helper.ts`): only extract literal KV values whose key matches
  // `SECRET_VALUE_KEY_RE` so normal source identifiers are never redacted.
  if (isSourceKvOnlyFile(rel)) {
    const ext = path.extname(rel).toLowerCase();
    const isShellScript = SHELL_SCRIPT_EXTS.has(ext);
    for (const rawLine of text.split(/\r?\n/)) {
      if (out.size >= MAX_EXTRACTED_SECRET_VALUES) break;
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith('/*')) continue;
      const phpDef = /^define\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*,\s*(['"])([^'"]+)\2\s*\)/.exec(line);
      if (phpDef) {
        addKvVal(phpDef[1]!, phpDef[3]!, true);
        continue;
      }
      const kv = /^(?:export\s+)?(?:(?:const|let|var)\s+)?\$?([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*(.+)$/.exec(line);
      if (!kv || !isSecretValueKey(kv[1]!)) continue;
      const rhsRaw = kv[2]!.trim();
      const dq = /^"([^"]*)"\s*[;,]?\s*(?:(?:#|\/\/).*)?$/.exec(rhsRaw);
      const sq = !dq ? /^'([^']*)'\s*[;,]?\s*(?:(?:#|\/\/).*)?$/.exec(rhsRaw) : null;
      if (dq) {
        if (!/\$\{?[A-Za-z_]/.test(dq[1]!)) addKvVal(kv[1]!, dq[1]!, true);
      } else if (sq) {
        addKvVal(kv[1]!, sq[1]!, true);
      } else if (isShellScript) {
        const unquoted = rhsRaw.replace(/\s+#.*$/, '').trim();
        if (unquoted && !/[\s$()`]/.test(unquoted)) {
          addKvVal(kv[1]!, unquoted, true);
        }
      }
    }
    return;
  }

  // 2) JSON credential/auth files: collect sensitive key values or credential-like string leaves, then return.
  const trimmedAll = text.trim();
  if (rel.toLowerCase().endsWith('.json') || trimmedAll.startsWith('{') || trimmedAll.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmedAll) as unknown;
      let nodes = 0;
      const walkJson = (val: unknown, depth: number, parentKey: string) => {
        if (depth > 10 || ++nodes > 2_000 || out.size >= MAX_EXTRACTED_SECRET_VALUES) return;
        if (typeof val === 'string') {
          addKvVal(parentKey, val);
        } else if (Array.isArray(val)) {
          for (const item of val) walkJson(item, depth + 1, parentKey);
        } else if (val && typeof val === 'object') {
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            walkJson(v, depth + 1, k);
          }
        }
      };
      walkJson(parsed, 0, '');
      return;
    } catch { /* fall through to line parser */ }
  }

  // 3) Line-based `.env` / `.npmrc` / `.yarnrc` / `.pypirc` / YAML / INI / `.netrc` (raw-line fallback restricted to pure key/token files).
  const allowRawLines = isRawSecretKeyFile(rel);
  for (const rawLine of text.split(/\r?\n/)) {
    if (out.size >= MAX_EXTRACTED_SECRET_VALUES) break;
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('-----BEGIN') || line.startsWith('-----END')) continue;
    const kv = /^(?:-\s+)?(?:export\s+)?(?:\/\/\S+?:)?['"]?([A-Za-z_][A-Za-z0-9_.-]*)['"]?\s*[:=]\s*(.+)$/.exec(line);
    if (kv) {
      let rhs = kv[2]!.trim();
      const dq = /^"([^"]*)"(?:\s+#.*)?$/.exec(rhs);
      const sq = !dq ? /^'([^']*)'(?:\s+#.*)?$/.exec(rhs) : null;
      if (dq) {
        rhs = dq[1]!;
      } else if (sq) {
        rhs = sq[1]!;
      } else {
        rhs = rhs.replace(/\s+#.*$/, '').trim();
      }
      addKvVal(kv[1]!, rhs);
      continue;
    }
    const netrc = /\bpassword\s+(\S+)/i.exec(line);
    if (netrc) {
      addRawVal(netrc[1]!);
      continue;
    }
    const rhsMatch = /(?:[=:]\s*|\s+)["']?([^\s"']+)["']?(?:\s+#.*)?$/.exec(line);
    const rhsCandidate = rhsMatch?.[1] ?? '';
    if (CREDENTIAL_URL_RE.test(line) || KNOWN_TOKEN_PREFIX_RE.test(line)) {
      addRawVal(line);
    } else if (rhsCandidate && (CREDENTIAL_URL_RE.test(rhsCandidate) || KNOWN_TOKEN_PREFIX_RE.test(rhsCandidate))) {
      addRawVal(rhsCandidate);
    } else if (allowRawLines && !/^[{}\[\],"]+$/.test(line)) {
      addRawVal(line);
    }
  }
}

/** Replaces any extracted workspace secret values with `[가림]` (longest first, immune to regex metacharacters). */
function redactWorkspaceSecretValues(text: string, values: readonly string[]): string {
  if (!text || values.length === 0) return text;
  let out = text;
  for (const val of values) {
    if (out.includes(val)) out = out.split(val).join('[가림]');
  }
  return out;
}

const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

function isPlausibleGrepPath(p: string): boolean {
  if (!p) return false;
  if (/^\s|\s$/.test(p)) return false;
  if (/^[+-]\s/.test(p)) return false;
  if (/[{}'"();,=`]/.test(p)) return false;
  if (/\s{2,}/.test(p)) return false;
  return true;
}

/**
 * Redacts grep/rg/git-grep style `path:line:content`, `path-line-content` (`-C` context), `path\0...`,
 * or dot/slash-prefixed `path:content` output lines whose path matches `isSecretFilePath` (including ANSI-colored
 * output), without corrupting TS errors, diffs, JS/YAML objects (`  env: ...`, `error: invalid config.key: ...`),
 * or source code paths like `src/llm/keychain.ts:42:10`.
 */
function redactSecretPathOutputLines(text: string): string {
  if (!text) return text;
  const matchesSecretPrefix = (cand: string, requireExplicitPathShape: boolean): boolean => {
    if (!isPlausibleGrepPath(cand)) return false;
    if (requireExplicitPathShape && !cand.startsWith('.') && !cand.includes('/')) return false;
    return isSecretFilePath(cand);
  };
  return text.split('\n').map((line) => {
    const clean = line.includes('\x1b') ? line.replace(ANSI_CSI_RE, '') : line;
    const nulM = /^(?:\.\/)?([^\0:\r\n]+)\0/.exec(clean);
    if (nulM && matchesSecretPrefix(nulM[1]!, false)) return '[비밀 파일 출력 생략]';
    const lineM = /^(?:\.\/)?([^\0:\r\n]+):\d+:/.exec(clean);
    if (lineM && matchesSecretPrefix(lineM[1]!, false)) return '[비밀 파일 출력 생략]';
    const ctxM = /^(?:\.\/)?([^\0:\r\n]+)-\d+-/.exec(clean);
    if (ctxM && matchesSecretPrefix(ctxM[1]!, false)) return '[비밀 파일 출력 생략]';
    const plainM = /^(?:\.\/)?([^\0:\r\n]+):/.exec(clean);
    if (plainM && matchesSecretPrefix(plainM[1]!, true)) return '[비밀 파일 출력 생략]';

    const gitNulM = /^[^\s\0:]+:(?:\.\/)?([^\0:\r\n]+)\0/.exec(clean);
    if (gitNulM && matchesSecretPrefix(gitNulM[1]!, false)) return '[비밀 파일 출력 생략]';
    const gitLineM = /^[^\s\0:]+:(?:\.\/)?([^\0:\r\n]+):\d+:/.exec(clean);
    if (gitLineM && matchesSecretPrefix(gitLineM[1]!, false)) return '[비밀 파일 출력 생략]';
    const gitCtxM = /^[^\s\0:]+:(?:\.\/)?([^\0:\r\n]+)-\d+-/.exec(clean);
    if (gitCtxM && matchesSecretPrefix(gitCtxM[1]!, false)) return '[비밀 파일 출력 생략]';
    const gitPlainM = /^[^\s\0:]+:(?:\.\/)?([^\0:\r\n]+):/.exec(clean);
    if (gitPlainM && matchesSecretPrefix(gitPlainM[1]!, true)) return '[비밀 파일 출력 생략]';
    return line;
  }).join('\n');
}

const STDIO_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2']);
const WRITE_REDIR_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '&>|', '<>']);

/** Extracts file targets written via quote-aware shell redirection (`>`, `>>`, `>|`, `&>`, `<>`) or a `tee` command verb in one parsed segment. */
function extractShellWriteTargetsFromSeg(ns: NestedShellSegment): string[] {
  const targets: string[] = [];
  for (const r of ns.redirs) {
    if (!WRITE_REDIR_OPS.has(r.op)) continue;
    const t = r.target;
    if (!t || t.startsWith('&') || STDIO_DEVICES.has(t)) continue;
    targets.push(t);
  }
  if (!ns.queryOnly && ns.verbIdx < ns.words.length) {
    const verbTok = ns.words[ns.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    if (path.basename(verbTok) === 'tee') {
      let stopFlags = false;
      for (let j = ns.verbIdx + 1; j < ns.words.length; j++) {
        const arg = ns.words[j]!.value.replace(/[)}]+$/, '');
        if (!arg) continue;
        if (!stopFlags && arg === '--') { stopFlags = true; continue; }
        if (!stopFlags && arg.startsWith('-')) continue;
        if (!STDIO_DEVICES.has(arg)) targets.push(arg);
      }
    }
  }
  return targets;
}

function parseCdTarget(
  tokens: readonly string[],
  verbIdx: number,
): { kind: 'none' } | { kind: 'dir'; target: string } | { kind: 'dynamic'; raw: string } {
  const cleanedSlice = tokens.slice(verbIdx).map((t) => t.replace(/^[({]+/, '').replace(/[)}]+$/, '')).filter(Boolean);
  const parsed = parseConfinedCdTarget(cleanedSlice);
  if (parsed.kind === 'none') return { kind: 'none' };
  if (parsed.kind === 'invalid') return { kind: 'dynamic', raw: '-' };
  const raw = parsed.target;
  if (/\$|[*?[]/.test(raw)) return { kind: 'dynamic', raw };
  if (raw === '~') return { kind: 'dir', target: os.homedir() };
  if (raw.startsWith('~/')) return { kind: 'dir', target: path.join(os.homedir(), raw.slice(2)) };
  return { kind: 'dir', target: raw };
}

function globMatchesGitSegment(raw: string): boolean {
  for (const seg of raw.split('/').filter(Boolean)) {
    if (seg.toLowerCase() === '.git') return true;
    if (!/[*?[]/.test(seg)) continue;
    // In POSIX/sh globs, wildcards like `*` do not match dotfiles such as `.git`; only inspect segments starting with `.` or `[`.
    if (!seg.startsWith('.') && !seg.startsWith('[')) continue;
    const compiled = compileGlobRegExp(seg, { allowInvalidRange: true, ignoreCase: true });
    if (!compiled.ok || compiled.re.test('.git')) return true;
  }
  return false;
}

function countLeadingSubshellOpens(seg: string): number {
  const m = /^\s*(\(+)/.exec(seg);
  return m ? m[1]!.length : 0;
}

function countTrailingSubshellCloses(seg: string): number {
  const m = /(\)+)\s*$/.exec(seg);
  return m ? m[1]!.length : 0;
}

const GIT_ALIAS_OR_COPY_VERBS = new Set(['ln', 'cp', 'mv', 'install', 'rsync']);

/**
 * Quote-aware inspection of shell `cd` transitions, `.git` aliasing (`ln`/`cp`/`mv`/`rsync` referencing `.git`),
 * and redirect/`tee` write targets across all segments of `cmd` (including nested `sh -c`/`bash -c`/`eval`/`$(...)`
 * scripts), resolving relative write paths against the tracked working directory (handling subshell `(...)` scopes)
 * and flagging navigation into `.git` or writes after dynamic `cd` (`cd -`, `cd $VAR`, globs).
 */
function inspectCommandWritesAndCd(
  cmd: string,
  cwdAbs: string,
  rootReal: string,
  depth = 0,
): { targets: string[]; entersGitMeta: boolean; hasDynamicCd: boolean; dynamicCdWithWrite: boolean } {
  const targets: string[] = [];
  let cur = cwdAbs;
  const cwdStack: string[] = [];
  let entersGitMeta = false;
  let hasDynamicCd = false;
  let dynamicCdWithWrite = false;

  const checkGitArgValue = (val: string, baseDir: string): boolean => {
    if (!val) return false;
    if (globMatchesGitSegment(val)) {
      entersGitMeta = true;
      return true;
    }
    const abs = path.resolve(baseDir, val);
    if (isGitMetaPath(path.relative(rootReal, abs)) || isGitMetaPath(path.relative(rootReal, realOf(abs)))) {
      entersGitMeta = true;
      return true;
    }
    return false;
  };

  const GIT_ALIAS_PATH_LONG_OPT_RE = /^--(?:target-directory|backup-dir|compare-dest|copy-dest|link-dest|temp-dir|partial-dir|files-from|exclude-from|include-from)=/;
  const inspectGitAliasArgs = (tokens: readonly string[], verbIdx: number, baseDir: string) => {
    const verbTok = tokens[verbIdx]!.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok);
    if (!GIT_ALIAS_OR_COPY_VERBS.has(verbBase)) return;
    let stopFlags = false;
    for (let k = verbIdx + 1; k < tokens.length; k++) {
      const a = tokens[k]!.replace(/[)}]+$/, '');
      if (!a) continue;
      if (!stopFlags && a === '--') { stopFlags = true; continue; }
      if (!stopFlags && a.startsWith('-') && a !== '-') {
        // Skip rsync filter/exclude/include pattern options so `rsync -av --exclude=.git src/ dist/` is not misclassified.
        if (verbBase === 'rsync') {
          if (a === '--exclude' || a === '--include' || a === '--filter' || a === '-f') {
            k++;
            continue;
          }
          if (/^--(?:exclude|include|filter)=/.test(a) || /^-f.+/.test(a)) continue;
        }
        // Inspect attached target-directory/path option values (`cp -t.git/hooks`, `cp --target-directory=.git/hooks`, `rsync --backup-dir=...`).
        if (a.startsWith('--')) {
          if (GIT_ALIAS_PATH_LONG_OPT_RE.test(a)) {
            const eq = a.indexOf('=');
            if (eq > 2 && checkGitArgValue(a.slice(eq + 1), baseDir)) return;
          }
        } else {
          const tMatch = /^-[A-Za-z]*t(.+)$/.exec(a);
          if (tMatch?.[1] && checkGitArgValue(tMatch[1], baseDir)) return;
        }
        continue;
      }
      if (checkGitArgValue(a, baseDir)) return;
    }
  };

  const checkEnvChdir = (ch: { value: string; dynamic: boolean }, baseDir: string): string | null => {
    const rawDir = ch.value;
    if (ch.dynamic || /\$|[*?[]/.test(rawDir)) {
      hasDynamicCd = true;
      if (globMatchesGitSegment(rawDir)) entersGitMeta = true;
      return null;
    }
    const expandedDir = rawDir === '~'
      ? os.homedir()
      : rawDir.startsWith('~/') ? path.join(os.homedir(), rawDir.slice(2)) : rawDir;
    const absCh = path.resolve(baseDir, expandedDir);
    if (isGitMetaPath(path.relative(rootReal, absCh)) || isGitMetaPath(path.relative(rootReal, realOf(absCh)))) {
      entersGitMeta = true;
    }
    return absCh;
  };

  for (const ns of parseShellSegmentsWithNested(cmd)) {
    const opens = countLeadingSubshellOpens(ns.raw);
    for (let o = 0; o < opens; o++) cwdStack.push(cur);

    const tokens = ns.words.map((w) => w.value);
    let chBase = cur;
    for (const ch of ns.envChdirs) {
      const nextDir = checkEnvChdir(ch, chBase);
      if (nextDir) chBase = nextDir;
    }

    if (!ns.queryOnly && ns.verbIdx < tokens.length) {
      const cdRes = parseCdTarget(tokens, ns.verbIdx);
      if (cdRes.kind === 'dir') {
        cur = path.resolve(cur, cdRes.target);
        const relCur = path.relative(rootReal, realOf(cur));
        if (isGitMetaPath(relCur)) entersGitMeta = true;
      } else if (cdRes.kind === 'dynamic') {
        hasDynamicCd = true;
        if (globMatchesGitSegment(cdRes.raw)) entersGitMeta = true;
      } else {
        inspectGitAliasArgs(tokens, ns.verbIdx, chBase);
      }
    }

    const segWrites = extractShellWriteTargetsFromSeg(ns);
    if (segWrites.length > 0 && hasDynamicCd) dynamicCdWithWrite = true;
    for (const raw of segWrites) {
      if (globMatchesGitSegment(raw)) entersGitMeta = true;
      const abs = path.resolve(cur, raw);
      const real = realOf(abs);
      if (withinDir(real, rootReal)) targets.push(real);
    }

    if (depth < MAX_NESTED_SHELL_DEPTH) {
      for (const entry of ns.scripts) {
        const sub = inspectCommandWritesAndCd(entry.script, chBase, rootReal, depth + 1);
        if (sub.entersGitMeta) entersGitMeta = true;
        if (sub.dynamicCdWithWrite) dynamicCdWithWrite = true;
        if (hasDynamicCd && sub.targets.length > 0) dynamicCdWithWrite = true;
        if (entry.kind === 'eval' && sub.hasDynamicCd) hasDynamicCd = true;
        for (const t of sub.targets) targets.push(t);
      }
    }

    const closes = countTrailingSubshellCloses(ns.raw);
    for (let c = 0; c < closes && cwdStack.length > 0; c++) {
      cur = cwdStack.pop()!;
    }
  }

  return { targets, entersGitMeta, hasDynamicCd, dynamicCdWithWrite };
}

const READ_ONLY_CACHE_VERBS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg',
  'pwd', 'echo', 'printf', 'stat', 'file', 'which', 'type', 'true', 'false',
  'test', '[', 'cd', 'cut', 'tr', 'rev', 'nl', 'dirname', 'basename',
  'realpath', 'readlink', 'diff', 'cmp', 'comm', 'uname', 'date', 'id', 'whoami',
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'grep', 'blame',
  'describe', 'shortlog', 'rev-list', 'cat-file', 'ls-tree',
]);

/**
 * Returns true ONLY when every segment of `cmd` is provably read-only (no subshell/obfuscation,
 * no non-stdio output redirection, and every command verb is in the strict read-only allowlist).
 * Any other command (e.g. `unzip`, `tar`, `git checkout`, `git stash pop`, `npm run ...`) returns
 * false so the per-turn workspace secret-file cache is invalidated immediately after execution.
 */
function isReadOnlyCacheSafeCommand(cmd: string): boolean {
  if (hasShellSubshellOrObfuscation(cmd)) return false;
  const stripBenignStdioRedir = (s: string) =>
    s
      .replace(/[012]?>&[12](?=[\s;|&)]|$)/g, ' ')
      .replace(/(?:[012]|&)?>\s*\/dev\/(?:null|stdout|stderr)(?=[\s;|&)]|$)/g, ' ');
  const norm = normalizeShellQuotes(cmd);
  if (stripBenignStdioRedir(cmd).includes('>') || stripBenignStdioRedir(norm).includes('>')) {
    return false;
  }
  for (const seg of splitShellSegments(norm)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const verbIdx = stripLeadingEnvAndWrappers(tokens);
    if (verbIdx >= tokens.length) return false;
    const verbTok = tokens[verbIdx]!.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    const verbBase = path.basename(verbTok);
    if (READ_ONLY_CACHE_VERBS.has(verbBase)) continue;
    if (verbBase === 'git') {
      const rest = tokens.slice(verbIdx + 1).map((t) => t.replace(/[)}]+$/, ''));
      let k = 0;
      while (k < rest.length) {
        const a = rest[k]!;
        if (!a.startsWith('-')) break;
        if (a === '-c' || a.startsWith('--config-env')) return false;
        if ((a === '-C' || a === '--git-dir' || a === '--work-tree') && k + 1 < rest.length) {
          k += 2;
        } else {
          k++;
        }
      }
      const sub = rest[k];
      if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
      if (rest.slice(k + 1).some((a) => a === '--output' || a.startsWith('--output='))) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** Awaits `input.askPermission(ask)` while resolving immediately to `'deny'` if `signal` aborts (cancel or turn timeout). */
function awaitPermission(
  ask: PermissionAsk,
  input: AgentTurnInput,
  signal: AbortSignal,
): Promise<PermissionDecision> {
  if (signal.aborted) return Promise.resolve('deny');
  return new Promise<PermissionDecision>((resolve) => {
    const onAbort = () => resolve('deny');
    signal.addEventListener('abort', onAbort, { once: true });
    input.askPermission(ask)
      .then((d) => {
        signal.removeEventListener('abort', onAbort);
        resolve(d);
      })
      .catch(() => {
        signal.removeEventListener('abort', onAbort);
        resolve('deny');
      });
  });
}

const liveChildPids = new Set<number>();
let exitHookRegistered = false;

/** Sends `signal` to process group `-pid` (falling back to `pid` unless `groupOnly`). Returns true if any process was signaled. */
function killProcessGroup(pid: number, signal: NodeJS.Signals, groupOnly = false): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EPERM') return true;
    if (groupOnly) return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** Terminates all live detached process groups spawned by `ApiAgentConnection` (called on daemon/devnode shutdown and process exit). */
export function cleanupAllLiveChildPids(): void {
  for (const p of liveChildPids) killProcessGroup(p, 'SIGKILL', true);
  liveChildPids.clear();
}

function registerChildPid(pid: number | undefined, ownedSet: Set<number>): void {
  if (!pid) return;
  ownedSet.add(pid);
  liveChildPids.add(pid);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', cleanupAllLiveChildPids);
  }
}

function unregisterChildPid(pid: number | undefined, ownedSet: Set<number>): void {
  if (!pid) return;
  ownedSet.delete(pid);
  liveChildPids.delete(pid);
}

const SANDBOX_CLT_BIN_DIRS = [
  '/Library/Developer/CommandLineTools/usr/bin',
  '/Applications/Xcode.app/Contents/Developer/usr/bin',
];

const TOOL_OUTPUT_QUOTED_SECRET_RE = /(["'])((?:api|access|secret|private|client)[_-]?(?:key|secret|token)|token|secret|password|passwd|pwd|pw|pin|otp|authorization|bearer|cookie|session)\1\s*[:=]\s*(["'])(?:\\[\s\S]|(?!\3)[^\\])+\3/gi;
const TOOL_OUTPUT_SECRET_KV_RE = /\b(password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|비밀번호|암호)(\s*[=:]\s*)(\S+)/gi;
const TOOL_OUTPUT_KNOWN_SECRET_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];
const TOOL_OUTPUT_LONG_TOKEN_RE = /(?<![A-Za-z0-9/])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9/])/g;
const DEV_HEX_DIGEST_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DEV_SRI_HASH_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=_-]{32,}$/i;

/**
 * Masks credentials and secret-shaped tokens in developer tool output (`run_command`, `grep`) while preserving
 * everyday developer artifacts that `maskSensitiveText` over-masks: 40/64-char hex git/SHA-256 digests,
 * `sha256-/sha384-/sha512-` lockfile integrity hashes, and commit author emails.
 */
function maskToolOutputText(text: string): string {
  let out = text.replace(
    TOOL_OUTPUT_QUOTED_SECRET_RE,
    (_m, q: string, k: string, v: string) => `${q}${k}${q}:${v}[가림]${v}`,
  );
  out = out.replace(TOOL_OUTPUT_SECRET_KV_RE, '$1$2[가림]');
  for (const re of TOOL_OUTPUT_KNOWN_SECRET_SHAPES) out = out.replace(re, '[가림]');
  out = out.replace(TOOL_OUTPUT_LONG_TOKEN_RE, (m, offset: number, full: string) => {
    if (DEV_HEX_DIGEST_RE.test(m) || DEV_SRI_HASH_RE.test(m)) return m;
    const before = full.slice(Math.max(0, offset - 100), offset);
    if (/(?:^|[^A-Za-z0-9_-])sha(?:256|384|512)-[A-Za-z0-9+/=_-]*$/i.test(before)) return m;
    return '[가림]';
  });
  return redactSecrets(out);
}

function sandboxExecEnv(
  extraEnv: Record<string, string | undefined> | undefined,
  sandboxTmpDir: string,
): NodeJS.ProcessEnv {
  const env = defaultExecEnv(extraEnv);
  const realNodeBin = path.dirname(realOf(process.execPath));
  const cltBins = SANDBOX_CLT_BIN_DIRS.filter((d) => fsSync.existsSync(d));
  const userToolchainBins = resolveHomeToolchainBinDirs(os.homedir());
  // Prepend resolved Node bin dir (for fnm/nvm), existing non-secret user toolchain bins (~/.local/bin, ~/.cargo/bin,
  // ~/.pyenv/shims, ~/.volta/bin, etc.), Homebrew, and Apple CLT/Xcode usr/bin before `/usr/bin` so git/python3 bypass xcrun shims.
  const pathParts = [
    realNodeBin,
    ...userToolchainBins,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...cltBins,
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  env.PATH = [...new Set(pathParts)].join(':');
  const realHome = os.homedir();
  const toolchainHomes: readonly [string, string][] = [
    ['CARGO_HOME', '.cargo'],
    ['RUSTUP_HOME', '.rustup'],
    ['PYENV_ROOT', '.pyenv'],
    ['VOLTA_HOME', '.volta'],
    ['ASDF_DATA_DIR', '.asdf'],
  ];
  for (const [varName, rel] of toolchainHomes) {
    if (!env[varName]) {
      const dir = path.join(realHome, rel);
      if (fsSync.existsSync(dir)) env[varName] = dir;
    }
  }
  env.TMPDIR = sandboxTmpDir;
  env.XDG_CACHE_HOME = path.join(sandboxTmpDir, '.cache');
  // Prevent `git` from failing on denied `$HOME/.gitconfig` reads when opt-in `DEV_API_AGENT_SANDBOX=1` runs with real `$HOME`.
  if (!env.GIT_CONFIG_GLOBAL) env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}

function defaultExecEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const home = os.homedir();
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || isSensitiveEnvKey(k)) continue;
    env[k] = v;
  }
  if (!env.HOME) env.HOME = home;
  const realNodeBin = path.dirname(realOf(process.execPath));
  const pathParts = [
    realNodeBin,
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  env.PATH = [...new Set(pathParts)].join(':');
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else if (!isSensitiveEnvKey(k)) env[k] = v;
    }
  }
  return env;
}

// Negative globs only: positive globs in ripgrep restrict searches exclusively to those patterns.
// Leave `.env.*` and non-DB `*keychain*` filtering to `consumeLine`'s `isSecretFilePath` check so benign
// `.env.{example,sample,template,dist}` and normal source files (`src/llm/keychain.ts`) stay searchable.
const RG_SECRET_EXCLUDES = [
  '!.env', '!.envrc',
  '!*.pem', '!*.key', '!*.p12', '!*.pfx', '!*.p8', '!*.keystore', '!*.jks',
  '!id_rsa', '!id_rsa.*', '!id_ed25519', '!id_ed25519.*', '!*.keychain', '!*.keychain-db', '!*auth.json',
  '!.git', '!.git/**', '!**/.git/**',
];

// Positive secret-file globs for the per-turn `rg --files --hidden --no-ignore` workspace check (negative exclusions last).
// Passed with `--iglob` so uppercase/mixed-case files (`.ENV`, `Secrets.json`, `Server.PEM`) and prefixed credential
// files (`app-credentials.json`, `prod-secrets.yaml`, `gcp-auth.json`) match `policy.ts` `SECRET_RE` (re-filtered by `isSecretPath`).
const RG_SECRET_FIND_GLOBS = [
  '.env', '.env.*', '.envrc',
  '!.env.example', '!.env.sample', '!.env.template', '!.env.dist',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.p8', '*.keystore', '*.jks', '*.mobileprovision',
  'id_rsa', 'id_rsa.*', 'id_ed25519', 'id_ed25519.*', 'id_ecdsa', 'id_ecdsa.*', 'id_dsa', 'id_dsa.*',
  '*keychain*',
  '*credentials.*', '*credential.*', '*secrets.*', '*secret.*',
  '*auth.json',
  '.npmrc', '.netrc', '.pypirc', '.git-credentials',
  '**/.ssh/**', '**/.aws/**', '**/.gnupg/**', '**/.kube/**', '**/.docker/**',
  '**/.claude/.credentials', '**/.gemini/oauth*',
  '!**/.git/**', '!**/node_modules/**', '!**/.next/**', '!**/.turbo/**', '!**/dist/**', '!**/build/**', '!**/.cache/**',
];

interface WorkspaceSecretInfo {
  hasSecretFiles: boolean;
  values: string[];
  scanIncomplete: boolean;
}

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

  constructor(
    vendor: ApiVendor,
    readonly spec: AgentSpec,
    private readonly deps: ApiAgentDeps,
  ) {
    this.vendor = vendor;
    this.history.push({
      role: 'system',
      content: buildSystemPrompt(spec.cwd, spec.readOnly, Boolean(spec.plan)),
    });
  }

  get ref(): string | undefined { return this._ref; }
  get alive(): boolean { return this._alive; }
  get busy(): boolean { return this._busy; }

  private get isReadOnlyMode(): boolean {
    return Boolean(this.spec.plan || this.spec.readOnly);
  }

  async start(): Promise<void> {
    if (this.closed) return;
    if (this.deps.apiCaller) {
      this._ref = this.spec.resumeId || `${this.vendor}-${crypto.randomUUID().slice(0, 12)}`;
      this._alive = true;
      this.lastUsed = Date.now();
      return;
    }
    if (this.deps.disabledReason) {
      throw new Error(this.deps.disabledReason);
    }
    const meta = API_VENDORS[this.vendor];
    const key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
    if (this.closed) return;
    if (!key) {
      throw new Error(`${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.`);
    }
    const configuredBase = typeof this.deps.baseUrl === 'function' ? this.deps.baseUrl(this.vendor) : this.deps.baseUrl;
    const base = resolveApiBaseUrl(this.vendor, configuredBase);
    if (validateHttpsBaseUrl(base) !== 'ok') {
      throw new Error(`${meta.label} HTTPS 엔드포인트가 필요해요.`);
    }
    if (this.closed) return;
    this.baseUrl = base;
    this._ref = this.spec.resumeId || `${this.vendor}-${crypto.randomUUID().slice(0, 12)}`;
    this._alive = true;
    this.lastUsed = Date.now();
  }

  async prompt(input: AgentTurnInput): Promise<AgentTurnResult> {
    const meta = API_VENDORS[this.vendor];
    if (!this._alive) return { ok: false, error: `${meta.label} 연결이 열려 있지 않아요.` };
    if (this._busy) return { ok: false, error: '이미 실행 중이에요.' };
    if (input.images?.length) {
      return { ok: false, error: `${meta.label} 에이전트 모드는 이미지 첨부를 지원하지 않아요.` };
    }

    this._busy = true;
    this.cancelled = false;
    this.turnSecretInfo = undefined;
    this.lastUsed = Date.now();
    const ctl = new AbortController();
    this.abort = ctl;
    const started = Date.now();

    const maxIterations = Math.max(1, this.deps.maxIterations ?? DEFAULT_MAX_ITERATIONS);
    const maxTurnMs = Math.max(50, this.deps.maxTurnDurationMs ?? DEFAULT_MAX_TURN_MS);
    const maxTotalTokens = Math.max(1_000, this.deps.maxTotalTokens ?? DEFAULT_MAX_TOTAL_TOKENS);
    // Track active turn execution time excluding time spent awaiting an injected `askPermission` callback
    // (in DevRunner, API agents set `noApprovalCard: true` per OWNER RULE so `askPermission` resolves immediately without owner cards).
    let turnTimedOut = false;
    let turnEnded = false;
    let activeElapsedMs = 0;
    let activeSince: number | null = started;
    let turnTimer: NodeJS.Timeout | undefined;
    const elapsedActiveMs = () => activeElapsedMs + (activeSince !== null ? Date.now() - activeSince : 0);
    const armTurnTimer = () => {
      if (turnTimer) { clearTimeout(turnTimer); turnTimer = undefined; }
      if (turnEnded || turnTimedOut || ctl.signal.aborted) return;
      const remaining = maxTurnMs - elapsedActiveMs();
      if (remaining <= 0) {
        turnTimedOut = true;
        ctl.abort();
        return;
      }
      turnTimer = setTimeout(() => {
        turnTimedOut = true;
        ctl.abort();
      }, remaining);
      turnTimer.unref?.();
    };
    const pauseTurnTimer = () => {
      if (activeSince !== null) {
        activeElapsedMs += Date.now() - activeSince;
        activeSince = null;
      }
      if (turnTimer) { clearTimeout(turnTimer); turnTimer = undefined; }
    };
    const resumeTurnTimer = () => {
      if (turnEnded || turnTimedOut || ctl.signal.aborted) return;
      if (activeSince === null) activeSince = Date.now();
      armTurnTimer();
    };
    armTurnTimer();
    const turnInput: AgentTurnInput = {
      ...input,
      askPermission: async (ask) => {
        pauseTurnTimer();
        try {
          return await input.askPermission(ask);
        } finally {
          resumeTurnTimer();
        }
      },
    };
    const modelName = this.spec.model.model?.trim() || API_CHAT_DEV_MODELS[this.vendor][0]!.model;
    const configuredContextBytes = this.deps.maxContextBytes ?? this.deps.maxContextChars ?? DEFAULT_MAX_CONTEXT_BYTES;
    let activeMaxContextBytes = Math.max(
      2_048,
      Math.min(configuredContextBytes, modelContextByteBudget(this.vendor, modelName)),
    );
    let contextOverflowRetries = 0;
    const proxySessionId = this.spec.sessionId || this._ref;
    const tools = this.isReadOnlyMode ? API_AGENT_READ_TOOLS : API_AGENT_ALL_TOOLS;

    let anyResponseReceived = false;
    let totalIn = 0;
    let totalOut = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalReasoning = 0;
    let totalCostUsd: number | undefined;
    let lastContextTokens = 0;
    let lastPromptChars = 0;
    let fullText = '';

    const buildTurnUsage = (fallbackEstimate: boolean): DevTurnUsage | undefined => {
      let tokensIn = totalIn;
      let tokensOut = totalOut;
      if (fallbackEstimate) {
        if (tokensIn === 0 && tokensOut === 0 && lastPromptChars > 0) {
          tokensIn = Math.max(1, Math.ceil(lastPromptChars / 4));
        }
        if (tokensOut === 0 && fullText.length > 0) {
          tokensOut = Math.max(1, Math.ceil(fullText.length / 4));
        }
      }
      if (
        tokensIn === 0 && tokensOut === 0 && totalCacheRead === 0 && totalCacheWrite === 0
        && totalReasoning === 0 && totalCostUsd === undefined
      ) {
        return undefined;
      }
      const costUsd = totalCostUsd ?? estimateUsd(this.vendor, modelName, tokensIn, tokensOut, totalCacheRead, totalCacheWrite);
      const estKrw = Math.round(costUsd * KRW_PER_USD * 100) / 100;
      const acct = defaultAccountForVendor(this.vendor);
      const ctxWin = modelContextWindow(this.vendor, modelName);
      return {
        ...(tokensIn > 0 ? { inputTokens: tokensIn } : {}),
        ...(tokensOut > 0 ? { outputTokens: tokensOut } : {}),
        ...(totalCacheRead > 0 ? { cacheReadTokens: totalCacheRead } : {}),
        ...(totalCacheWrite > 0 ? { cacheWriteTokens: totalCacheWrite } : {}),
        ...(totalReasoning > 0 ? { reasoningTokens: totalReasoning } : {}),
        ...(costUsd > 0 ? { costUsd } : {}),
        ...(estKrw > 0 ? { estKrw } : {}),
        ...(lastContextTokens > 0 ? { contextTokens: lastContextTokens } : {}),
        ...(ctxWin ? { contextWindow: ctxWin } : {}),
        durationMs: Date.now() - started,
        ...(acct ? { account: acct } : {}),
      };
    };

    const emitPartialUsageOnError = () => {
      if (!anyResponseReceived) return;
      const partial = buildTurnUsage(true);
      if (partial) input.onEvent({ kind: 'result', text: '', usage: partial, isError: true });
    };

    const outboundText = this.deps.maskOutbound === false ? input.text : maskSensitiveText(input.text);
    const userMsg: DevApiChatMessage = { role: 'user', content: outboundText };
    let currentUserIdx = this.history.length;
    const loopMessages: DevApiChatMessage[] = [...this.history, userMsg];
    const executedTools: string[] = [];
    const usedToolCallIds = new Set<string>();

    const formatExecutedTools = (): string => {
      if (executedTools.length === 0) return '';
      const list = executedTools.length > 40
        ? [...executedTools.slice(0, 10), `…(+${executedTools.length - 40}건)`, ...executedTools.slice(-30)]
        : executedTools;
      return clipText(list.join(', '), 2400);
    };

    // Note: normal-completion turns pass `formatExecutedTools()` as an internal prefix to `commitHistory` (below at final answer),
    // and interrupted turns pass it via `commitInterrupted`, so follow-up turns retain the list of files/commands already run.
    let historyCommitted = false;
    const commitHistory = (assistantContent: string) => {
      if (historyCommitted) return;
      historyCommitted = true;
      this.history.push(userMsg, { role: 'assistant', content: assistantContent });
      if (this.history.length > 81) {
        const drop = this.history.length - 81;
        this.history.splice(1, drop % 2 === 0 ? drop : drop + 1);
      }
    };

    const commitInterrupted = (reason: string) => {
      const toolsNote = formatExecutedTools();
      const marker = toolsNote
        ? `[중단됨: ${reason}. 수행한 도구: ${toolsNote}]`
        : `[중단됨: ${reason}]`;
      const body = fullText.trim() ? `${fullText}\n\n${marker}` : marker;
      commitHistory(body);
    };

    const turnTimeoutResult = (): AgentTurnResult => {
      const durationLabel = maxTurnMs >= 60_000
        ? `${Math.round(maxTurnMs / 60_000)}분`
        : `${Math.max(1, Math.round(maxTurnMs / 1_000))}초`;
      const msg = `최대 실행 시간(${durationLabel})에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`;
      if (executedTools.length > 0 || fullText.trim()) commitInterrupted('최대 실행 시간 도달');
      emitPartialUsageOnError();
      return { ok: false, error: msg, ...(fullText.trim() ? { text: fullText } : {}) };
    };

    const checkTerminated = (): AgentTurnResult | undefined => {
      if (this.cancelled) {
        if (executedTools.length > 0) commitInterrupted('사용자 중지');
        emitPartialUsageOnError();
        return { ok: false, cancelled: true };
      }
      if (!this._alive) {
        if (executedTools.length > 0) commitInterrupted('연결 종료');
        emitPartialUsageOnError();
        return { ok: false, error: `${meta.label} 연결이 닫혔어요.` };
      }
      if (turnTimedOut) {
        return turnTimeoutResult();
      }
      if (ctl.signal.aborted) {
        if (executedTools.length > 0) commitInterrupted('사용자 중지');
        emitPartialUsageOnError();
        return { ok: false, cancelled: true };
      }
      return undefined;
    };

    try {
      for (let iter = 0; iter < maxIterations; iter++) {
        const earlyStop = checkTerminated();
        if (earlyStop) return earlyStop;
        if (elapsedActiveMs() >= maxTurnMs) {
          turnTimedOut = true;
          return turnTimeoutResult();
        }
        // Cumulative processed-token cost guardrail (sums prompt + completion tokens across every round in this turn).
        if (totalIn + totalOut >= maxTotalTokens) {
          const msg = `한 턴 누적 처리 토큰 상한(${maxTotalTokens.toLocaleString()} 토큰)에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`;
          commitInterrupted('누적 처리 토큰 상한 도달');
          emitPartialUsageOnError();
          return { ok: false, error: msg, ...(fullText ? { text: fullText } : {}) };
        }

        let key: string | undefined;
        if (!this.deps.apiCaller) {
          key = (await this.deps.providerKey(this.vendor).catch(() => undefined))?.trim();
          const keyStop = checkTerminated();
          if (keyStop) return keyStop;
          if (!key) {
            this._alive = false;
            if (executedTools.length > 0) commitInterrupted('API 키 누락');
            emitPartialUsageOnError();
            return { ok: false, error: `${meta.label} API 키가 없어요. 키체인(ax-devstudio / ${apiVendorSecret(this.vendor)}) 또는 앱 설정에서 키를 넣어 주세요.` };
          }
        }

        const checkBudgetGate = async (): Promise<AgentTurnResult | undefined> => {
          if (!this.deps.checkBudget) return undefined;
          let budgetOk: boolean;
          try {
            budgetOk = await this.deps.checkBudget(this.vendor, ctl.signal);
          } catch (err) {
            const budgetErrStop = checkTerminated();
            if (budgetErrStop) return budgetErrStop;
            if (executedTools.length > 0) commitInterrupted('예산 확인 오류');
            emitPartialUsageOnError();
            if (isHubUnreachableError(err)) return { ok: false, error: err.message };
            return { ok: false, error: `${meta.label} 예산 확인 중 오류가 발생했어요.` };
          }
          const budgetStop = checkTerminated();
          if (budgetStop) return budgetStop;
          if (!budgetOk) {
            if (executedTools.length > 0) commitInterrupted('예산 한도 도달');
            emitPartialUsageOnError();
            return { ok: false, error: `${meta.label} 일일·월간 예산 한도에 도달했어요.` };
          }
          return undefined;
        };

        const budgetBlock = await checkBudgetGate();
        if (budgetBlock) return budgetBlock;

        const fetchFn = this.deps.fetch ?? globalThis.fetch;
        let response: Response | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          currentUserIdx = compactLoopMessages(loopMessages, activeMaxContextBytes, currentUserIdx, tools);
          lastPromptChars = estimateMsgChars(loopMessages);

          const res = this.deps.apiCaller
            ? await this.deps.apiCaller.chat({
                vendor: this.vendor,
                model: modelName,
                messages: loopMessages,
                stream: true,
                tools,
                tool_choice: 'auto',
                signal: ctl.signal,
                ...(proxySessionId ? { sessionId: proxySessionId } : {}),
              })
            : await fetchFn(`${this.baseUrl}/chat/completions`, {
                method: 'POST',
                signal: ctl.signal,
                redirect: 'error',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${key}`,
                },
                body: JSON.stringify({
                  model: modelName,
                  messages: loopMessages,
                  tools,
                  tool_choice: 'auto',
                  stream: true,
                  stream_options: { include_usage: true },
                }),
              });

          const postFetchStop = checkTerminated();
          if (postFetchStop) {
            await res.body?.cancel().catch(() => undefined);
            return postFetchStop;
          }
          if (res.ok) {
            response = res;
            break;
          }

          let errMsg = '';
          let isContextOverflow = false;
          if (this.deps.apiCaller) {
            const errJson = await res.json().catch(() => undefined) as {
              error?: unknown;
              message?: unknown;
              upstreamStatus?: unknown;
              upstreamErrorCode?: unknown;
            } | undefined;
            if (typeof errJson?.message === 'string' && errJson.message.trim()) {
              errMsg = clipText(errJson.message.trim(), 1200);
            } else if (res.status === 400 && errJson?.error === 'shape') {
              errMsg = '허브(서버 맥)가 도구 호출 요청 형식을 인식하지 못했어요. 허브를 최신 버전으로 업데이트해 주세요.';
            }
            isContextOverflow = res.status === 413
              || errJson?.error === 'too_large'
              || errJson?.upstreamStatus === 413
              || errJson?.upstreamErrorCode === 'context_length_exceeded'
              || (errJson?.upstreamStatus === 400 && isContextLengthErrorText(errMsg))
              || (res.status === 400 && isContextLengthErrorText(errMsg));
          } else if (res.status === 400 || res.status === 413) {
            const errSnippet = await readBoundedResponseText(res, 4096);
            isContextOverflow = res.status === 413 || isContextLengthErrorText(errSnippet);
          } else {
            await res.body?.cancel().catch(() => undefined);
          }

          const postErrBodyStop = checkTerminated();
          if (postErrBodyStop) return postErrBodyStop;

          if (isContextOverflow && attempt === 0 && contextOverflowRetries < MAX_CONTEXT_OVERFLOW_RETRIES) {
            const beforeBytes = estimateRequestBytes(loopMessages, tools);
            const tighterBytes = Math.max(2_048, Math.floor(Math.min(activeMaxContextBytes, beforeBytes) * 0.5));
            currentUserIdx = compactLoopMessages(loopMessages, tighterBytes, currentUserIdx, tools);
            const afterBytes = estimateRequestBytes(loopMessages, tools);
            if (afterBytes < beforeBytes) {
              activeMaxContextBytes = tighterBytes;
              contextOverflowRetries++;
              const retryStop = checkTerminated();
              if (retryStop) return retryStop;
              const retryBudgetBlock = await checkBudgetGate();
              if (retryBudgetBlock) return retryBudgetBlock;
              continue;
            }
          }

          if (!errMsg) {
            errMsg = `${this.vendor} HTTP ${res.status}${httpErrorHint(res.status)}`;
          }
          if (executedTools.length > 0) commitInterrupted(`HTTP ${res.status}`);
          emitPartialUsageOnError();
          return { ok: false, error: errMsg };
        }
        if (!response) {
          if (executedTools.length > 0) commitInterrupted('응답 없음');
          emitPartialUsageOnError();
          return { ok: false, error: `${meta.label} 응답을 받지 못했어요.` };
        }
        anyResponseReceived = true;

        let stepSepPending = fullText.length > 0 && !/\s$/.test(fullText);
        const onTextDelta = (chunk: string) => {
          if (!chunk) return;
          if (stepSepPending) {
            fullText += '\n\n';
            input.onEvent({ kind: 'delta', text: '\n\n' });
            stepSepPending = false;
          }
          fullText += chunk;
          input.onEvent({ kind: 'delta', text: chunk });
        };

        const step = await this.readModelResponse(response, iter, onTextDelta, usedToolCallIds);
        if (step.usage) {
          const u = extractOpenAiUsage(step.usage);
          totalIn += u.tokensIn;
          totalOut += u.tokensOut;
          totalCacheRead += u.cacheReadTokens;
          totalCacheWrite += u.cacheWriteTokens;
          totalReasoning += u.reasoningTokens;
          if (u.tokensIn > 0) lastContextTokens = u.tokensIn;
          const stepCostUsd = u.billedUsd
            ?? estimateUsd(this.vendor, modelName, u.tokensIn, u.tokensOut, u.cacheReadTokens, u.cacheWriteTokens);
          totalCostUsd = (totalCostUsd ?? 0) + stepCostUsd;
        }

        const postReadStop = checkTerminated();
        if (postReadStop) return postReadStop;
        if (step.streamTruncated) {
          if (executedTools.length > 0 || fullText.trim()) commitInterrupted('스트림 응답 끊김');
          emitPartialUsageOnError();
          return {
            ok: false,
            error: `${meta.label} 스트림 응답이 중간에 끊겼어요. 이어서 진행하려면 다시 요청해 주세요.`,
            ...(fullText.trim() ? { text: fullText } : {}),
          };
        }
        if (step.finishReason === 'length') {
          if (executedTools.length > 0 || fullText.trim()) commitInterrupted('최대 출력 길이 도달');
          emitPartialUsageOnError();
          return {
            ok: false,
            error: `${meta.label} 응답이 최대 출력 길이에 도달해 중간에 잘렸어요. 이어서 진행하려면 다시 요청해 주세요.`,
            ...(fullText.trim() ? { text: fullText } : {}),
          };
        }

        // No tool calls -> final answer!
        if (step.toolCalls.length === 0) {
          if (!fullText.trim()) {
            if (executedTools.length > 0) commitInterrupted('빈 응답');
            const emptyUsage = buildTurnUsage(false);
            if (emptyUsage) input.onEvent({ kind: 'result', text: '', usage: emptyUsage, isError: true });
            return { ok: false, error: `${meta.label} 응답이 비어 있어요.` };
          }
          // Commit user + final assistant answer (with executed tool summary clearly separated as an internal
          // note prefix so follow-up turns know what changed without mimicking the tag in user-visible replies),
          // keeping alternating user/assistant history and omitting reasoning_content per DeepSeek spec.
          const toolsNote = formatExecutedTools();
          commitHistory(
            toolsNote
              ? `(내부 기록 — 사용자 답변에 출력하지 마세요: [수행한 도구: ${toolsNote}])\n\n${fullText}`
              : fullText,
          );

          const acct = defaultAccountForVendor(this.vendor);
          const turnUsage: DevTurnUsage = buildTurnUsage(false) ?? {
            durationMs: Date.now() - started,
            ...(acct ? { account: acct } : {}),
          };
          input.onEvent({ kind: 'result', text: fullText, usage: turnUsage });
          return { ok: true, text: fullText };
        }

        // Do not execute side-effecting tools on the final iteration when no subsequent model turn can see their outputs.
        if (iter === maxIterations - 1) {
          break;
        }

        // Normalize empty or malformed non-JSON arguments to `'{}'` before pushing to `loopMessages` so OpenAI-compatible
        // providers do not reject the follow-up turn with HTTP 400, and summarize large `write_file`/`edit_file` bodies
        // (> 4 KiB) so parallel large file writes cannot blow the context budget or hub 2 MiB cap on the next round;
        // `executeToolCall` still receives the original raw `step.toolCalls` arguments.
        const toolCallsForHistory: DevApiToolCall[] = step.toolCalls.map((tc) => {
          const trimmedArgs = tc.function.arguments.trim();
          if (trimmedArgs) {
            try {
              const parsed = JSON.parse(trimmedArgs);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                if (tc.function.name === 'write_file' || tc.function.name === 'edit_file') {
                  return summarizeBulkyToolCallArgs(tc, 4_096);
                }
                return tc;
              }
            } catch { /* fall through to '{}' */ }
          }
          return { ...tc, function: { ...tc.function, arguments: '{}' } };
        });

        // Record assistant tool_calls message (preserving reasoning_content for DeepSeek multi-turn thinking).
        loopMessages.push({
          role: 'assistant',
          content: step.text || null,
          ...(step.reasoning ? { reasoning_content: step.reasoning } : {}),
          tool_calls: toolCallsForHistory,
        });

        // Execute each requested tool sequentially so edits/commands are deterministic (and any `ask`-mode permission checks stay ordered).
        for (const tc of step.toolCalls) {
          const preToolStop = checkTerminated();
          if (preToolStop) return preToolStop;
          const { output: resultStr, logEntry, abortedBeforeExec } = await this.executeToolCall(tc, turnInput, ctl.signal, fullText.length);
          if (!abortedBeforeExec) executedTools.push(logEntry);
          const postToolStop = checkTerminated();
          if (postToolStop) return postToolStop;
          // Per task brief, `maskOutbound` applies to user prompts as well as `run_command` and `grep` outputs (masked
          // inside `toolRunCommand` / `toolGrep`), while `read_file` skips general `maskOutbound` so normal workspace
          // source code stays intact for `edit_file` exact matches, and redacts extracted workspace secret values
          // (`redactWorkspaceSecretValues`). Secret protection is enforced at tool boundaries: disallowed secret paths,
          // hard links, `.git/` metadata writes, and outside-workspace/secret/recursive-secret commands are auto-refused
          // immediately with a short Korean reason, and sensitive env vars are stripped in `defaultExecEnv`.
          loopMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: clipText(resultStr, MAX_TOOL_RESULT_CHARS),
          });
        }
      }

      const preMaxIterStop = checkTerminated();
      if (preMaxIterStop) return preMaxIterStop;

      // Hit maxIterations while the model kept requesting tools.
      const stopMsg = `최대 반복 횟수(${maxIterations}회)에 도달해 작업을 중단했어요. 이어서 진행하려면 다시 요청해 주세요.`;
      commitInterrupted(`최대 반복 횟수(${maxIterations}회) 도달`);
      emitPartialUsageOnError();
      return { ok: false, error: stopMsg, ...(fullText.trim() ? { text: fullText } : {}) };
    } catch (e) {
      const terminated = checkTerminated();
      if (terminated) return terminated;
      emitPartialUsageOnError();
      const errMsg = clipText((e as Error)?.message || `${meta.label} 요청 실패`, 1200);
      if (executedTools.length > 0) commitInterrupted(clipText(errMsg, 120));
      return { ok: false, error: errMsg };
    } finally {
      turnEnded = true;
      if (turnTimer) clearTimeout(turnTimer);
      this._busy = false;
      this.abort = undefined;
      this.turnSecretInfo = undefined;
      this.lastUsed = Date.now();
    }
  }

  private async readModelResponse(
    response: Response,
    iter: number,
    onDelta: (text: string) => void,
    usedToolCallIds: Set<string>,
  ): Promise<ParsedModelTurn> {
    let text = '';
    let reasoning = '';
    let finishReason: string | undefined;
    let sawSseDone = false;
    let streamOverflow = false;
    let usage: OpenAiUsageRaw | undefined;
    const tcMap = new Map<number, { id: string; name: string; arguments: string }>();
    let lastTcIdx = -1;

    const consumeSseLine = (rawLine: string) => {
      if (streamOverflow) return;
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') { sawSseDone = true; return; }
      try {
        const obj = JSON.parse(payload) as {
          choices?: {
            delta?: {
              content?: string;
              reasoning_content?: string;
              tool_calls?: {
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }[];
            };
            finish_reason?: string | null;
          }[];
          usage?: OpenAiUsageRaw;
        };
        const first = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
        const delta = first?.delta;
        if (typeof delta?.content === 'string' && delta.content) {
          if (text.length + delta.content.length > MAX_STREAM_TEXT_CHARS) {
            const remain = MAX_STREAM_TEXT_CHARS - text.length;
            if (remain > 0) {
              const slice = delta.content.slice(0, remain);
              text += slice;
              onDelta(slice);
            }
            streamOverflow = true;
            return;
          }
          text += delta.content;
          onDelta(delta.content);
        }
        if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content) {
          if (reasoning.length + delta.reasoning_content.length > MAX_STREAM_REASONING_CHARS) {
            streamOverflow = true;
            return;
          }
          reasoning += delta.reasoning_content;
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            let idx: number;
            if (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0) {
              idx = tc.index;
            } else {
              const prev = lastTcIdx >= 0 ? tcMap.get(lastTcIdx) : undefined;
              const hasNewId = typeof tc.id === 'string' && tc.id.length > 0
                && (!prev
                  || (prev.id.length > 0 && prev.id !== tc.id)
                  || (typeof tc.function?.name === 'string' && tc.function.name.length > 0 && prev.name.length > 0));
              idx = hasNewId || lastTcIdx < 0 ? Math.max(tcMap.size, lastTcIdx + 1) : lastTcIdx;
            }
            lastTcIdx = idx;
            let entry = tcMap.get(idx);
            if (!entry) {
              if (tcMap.size >= MAX_TOOL_CALLS_PER_MSG) continue;
              entry = { id: '', name: '', arguments: '' };
              tcMap.set(idx, entry);
            }
            if (typeof tc.id === 'string' && tc.id && !entry.id) entry.id = tc.id.slice(0, MAX_TOOL_CALL_ID_LEN);
            if (typeof tc.function?.name === 'string' && tc.function.name && entry.name.length < MAX_TOOL_NAME_ACCUM_CHARS) {
              entry.name += tc.function.name.slice(0, MAX_TOOL_NAME_ACCUM_CHARS - entry.name.length);
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
              if (entry.arguments.length + tc.function.arguments.length > MAX_TOOL_ARGS_CHARS) {
                streamOverflow = true;
                return;
              }
              entry.arguments += tc.function.arguments;
            }
          }
        }
        if (typeof first?.finish_reason === 'string' && first.finish_reason) {
          finishReason = first.finish_reason;
        }
        if (hasPositiveOpenAiUsage(obj.usage)) usage = obj.usage;
      } catch { /* ignore malformed SSE chunk */ }
    };

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream') && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          const searchStart = buf.length;
          buf += decoded;
          let nl = buf.indexOf('\n', searchStart);
          let lineStart = 0;
          while (nl >= 0) {
            if (nl - lineStart > MAX_SSE_LINE_CHARS) {
              streamOverflow = true;
              break;
            }
            consumeSseLine(buf.slice(lineStart, nl));
            lineStart = nl + 1;
            if (streamOverflow) break;
            nl = buf.indexOf('\n', lineStart);
          }
          if (lineStart > 0) buf = buf.slice(lineStart);
          if (!streamOverflow && buf.length > MAX_SSE_LINE_CHARS) {
            streamOverflow = true;
          }
          if (streamOverflow) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
        if (!streamOverflow) {
          buf += decoder.decode();
          if (buf.length > MAX_SSE_LINE_CHARS) {
            streamOverflow = true;
          } else if (buf.trim()) {
            consumeSseLine(buf);
          }
        }
      } catch (err) {
        await reader.cancel().catch(() => undefined);
        throw err;
      }
      const toolCalls: DevApiToolCall[] = [...tcMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, e]) => e.name.trim().length > 0)
        .slice(0, MAX_TOOL_CALLS_PER_MSG)
        .map(([idx, e]) => ({
          id: uniqueToolCallId(e.id, iter, idx, usedToolCallIds),
          type: 'function',
          function: { name: sanitizeToolName(e.name), arguments: e.arguments.trim() ? e.arguments : '{}' },
        }));
      return { text, reasoning, toolCalls, finishReason, streamTruncated: streamOverflow || (!sawSseDone && !finishReason), usage };
    }

    const maxJsonBytes = MAX_STREAM_TEXT_CHARS + MAX_TOOL_ARGS_CHARS;
    const rawJson = await readBoundedResponseText(response, maxJsonBytes + 1);
    if (Buffer.byteLength(rawJson, 'utf8') > maxJsonBytes) {
      return { text: '', reasoning: '', toolCalls: [], streamTruncated: true };
    }
    const body = JSON.parse(rawJson) as {
      choices?: {
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: unknown } }[];
        };
        finish_reason?: string | null;
      }[];
      usage?: OpenAiUsageRaw;
    };
    const first = Array.isArray(body.choices) ? body.choices[0] : undefined;
    text = typeof first?.message?.content === 'string' ? first.message.content : '';
    if (text) onDelta(text);
    reasoning = typeof first?.message?.reasoning_content === 'string' ? first.message.reasoning_content : '';
    finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : undefined;
    usage = hasPositiveOpenAiUsage(body.usage) ? body.usage : undefined;
    const rawTcs = Array.isArray(first?.message?.tool_calls) ? first.message.tool_calls : [];
    const toolCalls: DevApiToolCall[] = [];
    for (let i = 0; i < rawTcs.length && toolCalls.length < MAX_TOOL_CALLS_PER_MSG; i++) {
      const tc = rawTcs[i]!;
      const rawName = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!rawName) continue;
      const args = typeof tc.function?.arguments === 'string'
        ? (tc.function.arguments.trim() ? tc.function.arguments : '{}')
        : tc.function?.arguments != null ? JSON.stringify(tc.function.arguments) : '{}';
      toolCalls.push({
        id: uniqueToolCallId(tc.id, iter, i, usedToolCallIds),
        type: 'function',
        function: { name: sanitizeToolName(rawName), arguments: args },
      });
    }
    return { text, reasoning, toolCalls, finishReason, usage };
  }

  private async executeToolCall(
    tc: DevApiToolCall,
    input: AgentTurnInput,
    signal: AbortSignal,
    textAt: number,
  ): Promise<{ output: string; logEntry: string; abortedBeforeExec?: boolean }> {
    const rawName = tc.function.name;
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    try {
      const parsed = JSON.parse(tc.function.arguments || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        parseError = '도구 인자가 JSON 객체가 아니에요.';
      }
    } catch (e) {
      parseError = `도구 인자 JSON 파싱 실패: ${(e as Error).message}`;
    }

    const name = normalizedToolName(rawName);
    const rawSummary = toolSummary(rawName, args);
    const summary = this.deps.maskOutbound !== false && (rawName === 'run_command' || rawName === 'grep')
      ? maskToolOutputText(rawSummary)
      : rawSummary;
    const baseLog = `${rawName}(${clipText(summary, 100)})`;
    const rawPathArg = typeof args.path === 'string' ? args.path.trim() : '';
    const resolvedForSecret = rawPathArg ? resolveWorkspacePath(this.spec.cwd, rawPathArg) : undefined;
    const rawCmdArg = typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : '';
    const isSecretToolTarget = Boolean(
      (resolvedForSecret?.ok
        ? isSecretWorkspacePath(resolvedForSecret)
        : (rawPathArg && isSecretFilePath(rawPathArg)))
      || (rawName === 'run_command' && hasSecretCommandRef(rawCmdArg)),
    );
    const clippedInput = (rawName === 'write_file' || rawName === 'edit_file') && isSecretToolTarget
      ? JSON.stringify({ path: resolvedForSecret?.ok ? secretDisplayPath(resolvedForSecret) : rawPathArg })
      : clipText(maskSensitiveText(clipText(tc.function.arguments || '{}', 4_000)), 2000);
    const emit = (status: DevTool['status'], output?: string, diff?: string) => {
      const safeOutput = output !== undefined
        ? clipText(
            isSecretToolTarget
              ? redactWorkspaceSecretValues(maskSensitiveText(clipText(output, 4_000)), this.turnSecretInfo?.values ?? [])
              : output,
            2000,
          )
        : undefined;
      input.onEvent({
        kind: 'tool',
        tool: {
          id: tc.id,
          name,
          summary,
          input: clippedInput,
          ...(safeOutput !== undefined ? { output: safeOutput } : {}),
          status,
          textAt,
          ...(diff ? { diff } : {}),
        },
      });
    };

    emit('running');
    if (parseError) {
      emit('error', parseError);
      return { output: `Error: ${parseError}`, logEntry: `${baseLog} [실패]` };
    }

    try {
      const res = await this.dispatchTool(tc.id, rawName, args, input, signal);
      emit(res.ok ? 'done' : 'error', res.output, res.diff);
      return {
        output: res.output,
        logEntry: res.ok ? baseLog : `${baseLog} [실패]`,
        ...(res.abortedBeforeExec ? { abortedBeforeExec: true } : {}),
      };
    } catch (err) {
      const msg = `Error: ${(err as Error)?.message || '도구 실행 실패'}`;
      emit('error', msg);
      return { output: msg, logEntry: `${baseLog} [실패]` };
    }
  }

  private async dispatchTool(
    id: string,
    rawName: string,
    args: Record<string, unknown>,
    input: AgentTurnInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; diff?: string; abortedBeforeExec?: boolean }> {
    switch (rawName) {
      case 'read_file': return this.toolReadFile(args, signal);
      case 'list_dir': return this.toolListDir(args);
      case 'glob': return this.toolGlob(args, signal);
      case 'grep': return this.toolGrep(args, signal);
      case 'write_file': return this.toolWriteFile(id, args, input, signal);
      case 'edit_file': return this.toolEditFile(id, args, input, signal);
      case 'run_command': return this.toolRunCommand(id, args, input, signal);
      default:
        return { ok: false, output: `Error: 지원하지 않는 도구예요: ${rawName}` };
    }
  }

  private async toolReadFile(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean }> {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath) return { ok: false, output: 'Error: path가 필요해요.' };
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    if (isSecretWorkspacePath(resolved)) {
      const displayPath = secretDisplayPath(resolved);
      return { ok: false, output: `Error: 비밀 정보 파일(${displayPath})은 읽을 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    }
    if (isGitMetaWorkspacePath(resolved)) {
      return { ok: false, output: `Error: .git/config 등 Git 내부 메타데이터(${resolved.rel})는 읽을 수 없어요. 필요한 Git 정보는 git 명령(status/log/branch 등)으로 확인하세요.` };
    }

    const readRes = await readFileNoFollow(resolved.real, MAX_READ_BYTES);
    if (!readRes.ok) {
      if (readRes.reason === 'not_found') return { ok: false, output: `Error: 파일을 찾을 수 없어요: ${resolved.rel}` };
      if (readRes.reason === 'is_dir') return { ok: false, output: `Error: 디렉터리예요. list_dir("${resolved.rel}")를 사용해 주세요.` };
      if (readRes.reason === 'symlink') return { ok: false, output: `Error: 심볼릭 링크 대상은 읽을 수 없어요: ${resolved.rel}` };
      if (readRes.reason === 'not_regular') return { ok: false, output: `Error: 일반 파일이 아니에요: ${resolved.rel}` };
      if (readRes.reason === 'too_large') {
        return { ok: false, output: `Error: 파일이 너무 커요 (${readRes.size} bytes, 최대 ${MAX_READ_BYTES} bytes).` };
      }
      return { ok: false, output: `Error: 파일을 읽을 수 없어요: ${resolved.rel}` };
    }
    // A hard link inside the workspace can alias a secret file outside it under a normal filename (realpath and
    // isSecretPath cannot detect this). Auto-refuse immediately instead of sending its contents to an external API,
    // except under `node_modules/` where package managers like pnpm legitimately hardlink every file from their store.
    if (readRes.nlink > 1 && !isNodeModulesHardlinkExempt(resolved.rel)) {
      return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})은 읽을 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
    }
    const buf = readRes.buf;
    if (hasNulByte(buf)) {
      return { ok: false, output: `Error: 바이너리 파일은 읽을 수 없어요: ${resolved.rel}` };
    }

    const text = buf.toString('utf8');
    const allLines = text.split('\n');
    const offset = typeof args.offset === 'number' && Number.isFinite(args.offset)
      ? Math.max(1, Math.floor(args.offset))
      : 1;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(MAX_READ_LINES, Math.floor(args.limit)))
      : DEFAULT_READ_LINES;

    const startIdx = Math.min(offset - 1, allLines.length);
    const endIdx = Math.min(startIdx + limit, allLines.length);
    const outLines: string[] = [];
    let chars = 0;
    let clippedByChars = false;
    let lastShown = startIdx;
    // Reserve headroom for the truncation footer so `clipText(..., MAX_TOOL_RESULT_CHARS)` never chops it off.
    const readCharBudget = MAX_READ_OUTPUT_CHARS - 200;
    for (let i = startIdx; i < endIdx; i++) {
      const formatted = `${i + 1}: ${allLines[i]!}`;
      if (chars + formatted.length + 1 > readCharBudget) {
        if (outLines.length === 0) {
          outLines.push(`${formatted.slice(0, readCharBudget)}…`);
          lastShown = i + 1;
        }
        clippedByChars = true;
        break;
      }
      outLines.push(formatted);
      chars += formatted.length + 1;
      lastShown = i + 1;
    }
    let output = outLines.join('\n');
    if (clippedByChars || endIdx < allLines.length) {
      output += `\n[... truncated: showing lines ${startIdx + 1}-${lastShown} of ${allLines.length}; use offset/limit to read more]`;
    }
    // Warm per-turn workspace secret cache so normal-file reads redact extracted workspace secret values
    // (regardless of `maskOutbound`) without mangling ordinary source code.
    const secretInfo = await this.getWorkspaceSecretInfo(path.resolve(this.spec.cwd), signal);
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    output = redactWorkspaceSecretValues(output, secretInfo.values);
    return { ok: true, output };
  }

  private async toolListDir(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '.';
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath || '.');
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(resolved.real, { withFileTypes: true });
    } catch {
      return { ok: false, output: `Error: 디렉터리를 읽을 수 없어요: ${resolved.rel}` };
    }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
    });
    const shown = entries.slice(0, MAX_LIST_ENTRIES).map((e) => {
      if (e.isDirectory()) return `${e.name}/`;
      if (e.isSymbolicLink()) return `${e.name}@`;
      return e.name;
    });
    let output = shown.join('\n') || '(empty directory)';
    if (entries.length > MAX_LIST_ENTRIES) {
      output += `\n[... truncated: showing ${MAX_LIST_ENTRIES} of ${entries.length} entries]`;
    }
    return { ok: true, output };
  }

  private async toolGlob(args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean }> {
    const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
    if (!pattern) return { ok: false, output: 'Error: pattern이 필요해요.' };
    if (pattern.startsWith('/') || pattern.startsWith('~') || pattern.split(/[\\/]/).includes('..')) {
      return { ok: false, output: 'Error: 작업 폴더 밖을 가리키는 glob 패턴은 허용되지 않아요.' };
    }
    const baseRaw = typeof args.path === 'string' ? args.path.trim() : '.';
    const resolved = resolveWorkspacePath(this.spec.cwd, baseRaw || '.');
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    const compiled = compileGlobRegExp(pattern);
    if (!compiled.ok) return { ok: false, output: `Error: ${compiled.error}` };
    try {
      const baseSt = await fs.lstat(resolved.real);
      if (!baseSt.isDirectory()) {
        return { ok: false, output: `Error: 디렉터리가 아니에요: ${resolved.rel}` };
      }
    } catch {
      return { ok: false, output: `Error: 경로를 찾을 수 없어요: ${resolved.rel}` };
    }
    const re = compiled.re;
    const rootReal = realOf(path.resolve(this.spec.cwd));
    const matches: string[] = [];
    let visited = 0;
    let truncated = false;

    const walk = async (dirReal: string, relBase: string): Promise<void> => {
      if (signal.aborted || truncated) return;
      if (visited >= MAX_GLOB_VISITED) {
        truncated = true;
        return;
      }
      let entries: fsSync.Dirent[];
      try {
        entries = await fs.readdir(dirReal, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (signal.aborted || truncated) return;
        visited++;
        if (visited > MAX_GLOB_VISITED) { truncated = true; return; }
        if (e.isSymbolicLink()) continue; // never follow symlinks during glob
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        const full = path.join(dirReal, e.name);
        if (!withinDir(full, rootReal)) continue;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) && !pattern.includes(e.name)) continue;
          await walk(full, rel);
        } else if (re.test(rel)) {
          if (matches.length >= MAX_GLOB_RESULTS) { truncated = true; return; }
          const workspaceRel = path.relative(rootReal, full).replace(/\\/g, '/');
          matches.push(workspaceRel);
        }
      }
    };

    await walk(resolved.real, '');
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    if (!matches.length) return { ok: true, output: '(no matches)' };
    let output = matches.join('\n');
    if (truncated) output += `\n[... truncated at ${matches.length} matches]`;
    return { ok: true, output };
  }

  private async toolGrep(args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean }> {
    const pattern = typeof args.pattern === 'string' ? args.pattern : '';
    if (!pattern) return { ok: false, output: 'Error: pattern이 필요해요.' };
    const targetRaw = typeof args.path === 'string' ? args.path.trim() : '.';
    const resolved = resolveWorkspacePath(this.spec.cwd, targetRaw || '.');
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    const globFilter = typeof args.glob === 'string' ? args.glob.trim() : '';
    if (globFilter && (globFilter.startsWith('/') || globFilter.split(/[\\/]/).includes('..'))) {
      return { ok: false, output: 'Error: 유효하지 않은 glob 필터예요.' };
    }

    let st: fsSync.Stats;
    try {
      st = await fs.lstat(resolved.real);
    } catch {
      return { ok: false, output: `Error: 경로를 찾을 수 없어요: ${resolved.rel}` };
    }
    if (!st.isFile() && !st.isDirectory()) {
      return { ok: false, output: `Error: 일반 파일이나 디렉터리가 아니에요: ${resolved.rel}` };
    }
    if (isSecretWorkspacePath(resolved)) {
      return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(resolved)})은 검색할 수 없어요.` };
    }
    if (isGitMetaWorkspacePath(resolved)) {
      return { ok: false, output: `Error: .git/config 등 Git 내부 메타데이터(${resolved.rel})는 검색할 수 없어요.` };
    }
    if (st.isFile() && st.nlink > 1 && !isNodeModulesHardlinkExempt(resolved.rel)) {
      return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})은 검색할 수 없어요.` };
    }

    const cwdAbs = path.resolve(this.spec.cwd);
    const rootReal = realOf(cwdAbs);
    const rgBin = this.deps.rgBin ?? 'rg';
    const rgResult = await this.tryRipgrep(rgBin, pattern, resolved.real, rootReal, globFilter, signal);
    const rawResult = rgResult !== 'enoent'
      ? rgResult
      : await this.jsGrepFallback(pattern, resolved.real, st.isFile(), rootReal, globFilter, signal);
    if (rawResult.ok) {
      const secretInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
      if (signal.aborted || this.cancelled) {
        return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
      }
      const valRedacted = redactWorkspaceSecretValues(rawResult.output, secretInfo.values);
      return {
        ok: true,
        output: this.deps.maskOutbound !== false ? maskToolOutputText(valRedacted) : valRedacted,
      };
    }
    return rawResult;
  }

  private tryRipgrep(
    rgBin: string,
    pattern: string,
    targetReal: string,
    rootReal: string,
    globFilter: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean } | 'enoent'> {
    if (signal.aborted || this.cancelled) {
      return Promise.resolve({ ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true });
    }
    return new Promise((resolve) => {
      const rgArgs = [
        '--no-config',
        '--no-heading',
        '--line-number',
        '--color=never',
        '--max-columns=300',
        '--max-count=50',
        '--no-follow',
        '--with-filename',
        '--null',
      ];
      // Push user glob BEFORE negative secret excludes because ripgrep gives later `--glob`/`--iglob` rules precedence.
      if (globFilter) rgArgs.push('--glob', globFilter);
      for (const ex of RG_SECRET_EXCLUDES) rgArgs.push('--iglob', ex);
      rgArgs.push('--', pattern, targetReal);

      const child = spawn(rgBin, rgArgs, {
        cwd: rootReal,
        env: defaultExecEnv(this.spec.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const filtered: string[] = [];
      let chars = 0;
      let truncated = false;
      let stoppedEarly = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let stdoutBuf = '';
      let stderr = '';
      let killTimer: NodeJS.Timeout | undefined;

      const killChild = () => {
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        killTimer ??= setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
        }, 1_000);
        killTimer.unref?.();
      };

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => { aborted = true; killChild(); };
      signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => { timedOut = true; killChild(); }, 20_000);
      timeoutTimer.unref?.();

      const nlinkBlockedCache = new Map<string, boolean>();
      const isBlockedHardlinkOrSymlink = (filePath: string, relFile: string): boolean => {
        const absFile = path.isAbsolute(filePath) ? filePath : path.resolve(rootReal, filePath);
        const cached = nlinkBlockedCache.get(absFile);
        if (cached !== undefined) return cached;
        let blocked = true;
        try {
          const st = fsSync.lstatSync(absFile);
          blocked = st.isSymbolicLink() || (st.nlink > 1 && !isNodeModulesHardlinkExempt(relFile));
        } catch {
          blocked = true;
        }
        nlinkBlockedCache.set(absFile, blocked);
        return blocked;
      };

      const consumeLine = (rawLine: string) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line || stoppedEarly) return;
        const nulIdx = line.indexOf('\0');
        let relLine: string;
        if (nulIdx > 0) {
          const rawFile = line.slice(0, nulIdx);
          const rest = line.slice(nulIdx + 1);
          const relFile = rawFile.startsWith(`${rootReal}${path.sep}`)
            ? rawFile.slice(rootReal.length + 1)
            : rawFile;
          if (isSecretFilePath(relFile) || isGitMetaPath(relFile)) return;
          if (isBlockedHardlinkOrSymlink(rawFile, relFile)) return;
          relLine = `${relFile}:${rest}`;
        } else {
          relLine = line.startsWith(`${rootReal}${path.sep}`)
            ? line.slice(rootReal.length + 1)
            : line;
          const colonIdx = relLine.indexOf(':');
          const filePart = colonIdx > 0 ? relLine.slice(0, colonIdx) : relLine;
          if (isSecretFilePath(filePart) || isGitMetaPath(filePart)) return;
          if (isBlockedHardlinkOrSymlink(filePart, filePart)) return;
        }
        if (filtered.length >= MAX_GREP_RESULTS || chars + relLine.length + 1 > MAX_GREP_OUTPUT_CHARS) {
          truncated = true;
          stoppedEarly = true;
          killChild();
          return;
        }
        filtered.push(relLine);
        chars += relLine.length + 1;
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (stoppedEarly) return;
        stdoutBuf += chunk;
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0 && !stoppedEarly) {
          consumeLine(stdoutBuf.slice(0, nl));
          stdoutBuf = stdoutBuf.slice(nl + 1);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length < 2_000) stderr += chunk.slice(0, 2_000 - stderr.length);
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          resolve('enoent');
          return;
        }
        resolve({ ok: false, output: `Error: grep 실패: ${clipText(err.message, 500)}` });
      });

      child.on('close', (code, killSig) => {
        if (settled) return;
        settled = true;
        if (!stoppedEarly && stdoutBuf) consumeLine(stdoutBuf);
        cleanup();
        if (aborted || signal.aborted) {
          resolve({ ok: false, output: 'Error: 검색이 중지되었어요.' });
          return;
        }
        if (stoppedEarly) {
          if (!filtered.length) {
            resolve({ ok: true, output: '(no matches)' });
            return;
          }
          resolve({ ok: true, output: `${filtered.join('\n')}\n[... truncated at ${filtered.length} matches]` });
          return;
        }
        if (timedOut) {
          resolve({ ok: false, output: 'Error: grep 실패: 검색 시간이 초과되었어요.' });
          return;
        }
        if (code !== 0 && code !== 1) {
          resolve({ ok: false, output: `Error: grep 실패: ${clipText((stderr || `exit ${code ?? killSig ?? 'unknown'}`).trim(), 500)}` });
          return;
        }
        if (!filtered.length) {
          resolve({ ok: true, output: '(no matches)' });
          return;
        }
        let output = filtered.join('\n');
        if (truncated) output += `\n[... truncated at ${filtered.length} matches]`;
        resolve({ ok: true, output });
      });
    });
  }

  private async jsGrepFallback(
    pattern: string,
    targetReal: string,
    isSingleFile: boolean,
    rootReal: string,
    globFilter: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean }> {
    if (isReDoSRisky(pattern)) {
      return { ok: false, output: 'Error: 복잡하거나 안전하지 않은 정규식 패턴이에요. 단순한 패턴을 사용해 주세요.' };
    }
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      return { ok: false, output: `Error: 정규식 오류: ${(e as Error).message}` };
    }
    let globRe: GlobMatcher | undefined;
    let globNegated = false;
    if (globFilter) {
      globNegated = globFilter.startsWith('!');
      const rawGlob = globNegated ? globFilter.slice(1) : globFilter;
      if (rawGlob) {
        const compiledGlob = compileGlobRegExp(rawGlob.includes('/') ? rawGlob : `**/${rawGlob}`);
        if (!compiledGlob.ok) return { ok: false, output: `Error: ${compiledGlob.error}` };
        globRe = compiledGlob.re;
      }
    }
    const results: string[] = [];
    let chars = 0;
    let truncated = false;
    let timedOut = false;
    const deadline = Date.now() + MAX_JS_GREP_MS;

    const searchFile = async (fileReal: string) => {
      if (signal.aborted || truncated || timedOut) return;
      if (Date.now() >= deadline) { timedOut = true; return; }
      const rel = path.relative(rootReal, fileReal).replace(/\\/g, '/');
      if (isSecretFilePath(rel) || isGitMetaPath(rel)) return;
      if (globRe && (globNegated ? globRe.test(rel) : !globRe.test(rel))) return;
      const readRes = await readFileNoFollow(fileReal, 512 * 1024);
      if (!readRes.ok || (readRes.nlink > 1 && !isNodeModulesHardlinkExempt(rel))) return;
      const buf = readRes.buf;
      for (let i = 0; i < Math.min(buf.length, 4096); i++) if (buf[i] === 0) return;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if ((i & 63) === 0 && Date.now() >= deadline) { timedOut = true; return; }
        const rawLine = lines[i]!;
        const line = rawLine.length > MAX_JS_GREP_LINE_CHARS ? rawLine.slice(0, MAX_JS_GREP_LINE_CHARS) : rawLine;
        if (re.test(line)) {
          const hit = `${rel}:${i + 1}:${clipText(line, 300)}`;
          if (results.length >= MAX_GREP_RESULTS || chars + hit.length + 1 > MAX_GREP_OUTPUT_CHARS) {
            truncated = true;
            return;
          }
          results.push(hit);
          chars += hit.length + 1;
        }
      }
    };

    if (isSingleFile) {
      await searchFile(targetReal);
    } else {
      const walk = async (dir: string): Promise<void> => {
        if (signal.aborted || truncated || timedOut) return;
        if (Date.now() >= deadline) { timedOut = true; return; }
        let entries: fsSync.Dirent[];
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (signal.aborted || truncated || timedOut) return;
          if (e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (!withinDir(full, rootReal)) continue;
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            await walk(full);
          } else {
            await searchFile(full);
          }
        }
      };
      await walk(targetReal);
    }

    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    if (timedOut && !results.length) {
      return { ok: false, output: 'Error: grep 실패: 검색 시간이 초과되었어요.' };
    }
    if (!results.length) return { ok: true, output: '(no matches)' };
    let output = results.join('\n');
    if (truncated) output += `\n[... truncated at ${results.length} matches]`;
    else if (timedOut) output += '\n[... truncated: search time limit reached]';
    return { ok: true, output };
  }

  private async toolWriteFile(
    id: string,
    args: Record<string, unknown>,
    input: AgentTurnInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; diff?: string; abortedBeforeExec?: boolean }> {
    if (this.isReadOnlyMode) {
      return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 파일을 쓸 수 없어요.' };
    }
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const content = typeof args.content === 'string' ? args.content : undefined;
    if (!rawPath || content === undefined) {
      return { ok: false, output: 'Error: path와 content가 필요해요.' };
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      return { ok: false, output: `Error: 파일 크기가 상한(${MAX_WRITE_BYTES} bytes)을 넘었어요.` };
    }
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    if (isSecretWorkspacePath(resolved)) {
      return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(resolved)})에는 쓸 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    }
    if (isGitMetaWorkspacePath(resolved)) {
      return { ok: false, output: `Error: .git/hooks·.git/config 등 Git 내부 메타데이터(${resolved.rel})는 수정할 수 없어요.` };
    }
    try {
      const preStat = await fs.lstat(resolved.real);
      if (preStat.isFile() && preStat.nlink > 1) {
        return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})에는 쓸 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
      }
    } catch { /* missing/unreadable target is handled below */ }
    let runnerDenyReason: string | undefined;
    const ask: PermissionAsk = {
      id,
      tool: 'Write',
      title: resolved.rel,
      detail: clipText(JSON.stringify({ path: resolved.rel, bytes }), 1500),
      paths: [path.resolve(this.spec.cwd, resolved.rel)],
      kind: 'edit',
      noApprovalCard: true,
      onDenyReason: (r: string) => { runnerDenyReason = r; },
    };
    const decision = await awaitPermission(ask, input, signal);
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    if (decision === 'deny') {
      return {
        ok: false,
        output: runnerDenyReason
          ? `Error: 파일 쓰기(${resolved.rel})가 거부되었어요 — ${runnerDenyReason} 작업 폴더 안의 다른 방법으로 진행하세요.`
          : `Error: 파일 쓰기(${resolved.rel})가 거부되었어요. 작업 폴더 안의 다른 방법으로 진행하세요.`,
      };
    }

    // Re-check workspace confinement, target identity, and secret/.git status after async permission check.
    const verified = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!verified.ok) return { ok: false, output: `Error: ${verified.error}` };
    if (isSecretWorkspacePath(verified)) {
      return { ok: false, output: `Error: 경로가 비밀 정보 파일(${secretDisplayPath(verified)})로 바뀌어 쓰기를 거부했어요.` };
    }
    if (isGitMetaWorkspacePath(verified)) {
      return { ok: false, output: `Error: 경로가 Git 내부 메타데이터(${verified.rel})로 바뀌어 쓰기를 거부했어요.` };
    }
    if (verified.real !== resolved.real) {
      return { ok: false, output: `Error: 경로 대상(${resolved.rel})이 변경되어 쓰기를 거부했어요.` };
    }

    let before = '';
    const prevRead = await readFileNoFollow(verified.real, MAX_READ_BYTES);
    if (prevRead.ok) {
      if (prevRead.nlink > 1) {
        return { ok: false, output: `Error: 하드 링크 파일(${verified.rel})에는 쓸 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
      }
      before = prevRead.buf.toString('utf8');
    } else if (prevRead.reason === 'is_dir') {
      return { ok: false, output: `Error: 디렉터리 경로에는 쓸 수 없어요: ${verified.rel}` };
    } else if (prevRead.reason === 'symlink') {
      return { ok: false, output: `Error: 심볼릭 링크 대상에는 쓸 수 없어요: ${verified.rel}` };
    } else if (prevRead.reason === 'not_regular') {
      return { ok: false, output: `Error: 일반 파일이 아니에요: ${verified.rel}` };
    } else if (prevRead.reason === 'too_large') {
      return { ok: false, output: `Error: 기존 파일이 너무 커서(${prevRead.size} bytes) write_file로 덮어쓸 수 없어요: ${verified.rel}` };
    } else if (prevRead.reason !== 'not_found') {
      return { ok: false, output: `Error: 기존 파일을 확인할 수 없어 덮어쓰기를 거부했어요: ${verified.rel}` };
    }

    const parentDir = path.dirname(verified.real);
    const rootReal = realOf(path.resolve(this.spec.cwd));
    if (!(await ensureWorkspaceDirNoSymlink(rootReal, parentDir))) {
      return { ok: false, output: `Error: 상위 폴더가 심볼릭 링크로 변경되어 쓰기를 거부했어요: ${verified.rel}` };
    }
    try {
      await writeFileNoFollow(verified.real, content);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') return { ok: false, output: `Error: 심볼릭 링크 대상에는 쓸 수 없어요: ${verified.rel}` };
      if (code === 'EISDIR') return { ok: false, output: `Error: 디렉터리 경로에는 쓸 수 없어요: ${verified.rel}` };
      if (code === 'EINVAL' || code === 'ENXIO') return { ok: false, output: `Error: 일반 파일이 아니에요: ${verified.rel}` };
      throw e;
    }
    const diff = lineDiff(before, content, verified.rel);
    return { ok: true, output: `Wrote ${verified.rel} (${bytes} bytes)`, ...(diff ? { diff } : {}) };
  }

  private async toolEditFile(
    id: string,
    args: Record<string, unknown>,
    input: AgentTurnInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; diff?: string; abortedBeforeExec?: boolean }> {
    if (this.isReadOnlyMode) {
      return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 파일을 수정할 수 없어요.' };
    }
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const oldStr = typeof args.old === 'string'
      ? args.old
      : typeof args.old_string === 'string' ? args.old_string : undefined;
    const newStr = typeof args.new === 'string'
      ? args.new
      : typeof args.new_string === 'string' ? args.new_string : undefined;
    const replaceAll = args.replace_all === true;

    if (!rawPath || oldStr === undefined || newStr === undefined) {
      return { ok: false, output: 'Error: path, old, new가 필요해요.' };
    }
    if (!oldStr) {
      return { ok: false, output: 'Error: old 문자열은 비어 있을 수 없어요.' };
    }
    if (oldStr === newStr) {
      return { ok: false, output: 'Error: old와 new가 같아요.' };
    }
    const resolved = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!resolved.ok) return { ok: false, output: `Error: ${resolved.error}` };

    if (isSecretWorkspacePath(resolved)) {
      return { ok: false, output: `Error: 비밀 정보 파일(${secretDisplayPath(resolved)})은 수정할 수 없어요. 작업 폴더 안의 다른 파일로 진행하세요.` };
    }
    if (isGitMetaWorkspacePath(resolved)) {
      return { ok: false, output: `Error: .git/hooks·.git/config 등 Git 내부 메타데이터(${resolved.rel})는 수정할 수 없어요.` };
    }
    try {
      const preStat = await fs.lstat(resolved.real);
      if (preStat.isFile() && preStat.nlink > 1) {
        return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})은 수정할 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
      }
    } catch { /* let readFileNoFollow report missing/unreadable files cleanly */ }

    const preRead = await readFileNoFollow(resolved.real, MAX_READ_BYTES);
    if (!preRead.ok) {
      if (preRead.reason === 'not_found') return { ok: false, output: `Error: 파일을 찾을 수 없어요: ${resolved.rel}` };
      if (preRead.reason === 'is_dir') return { ok: false, output: `Error: 디렉터리는 수정할 수 없어요: ${resolved.rel}` };
      if (preRead.reason === 'symlink') return { ok: false, output: `Error: 심볼릭 링크 대상은 읽을 수 없어요: ${resolved.rel}` };
      if (preRead.reason === 'not_regular') return { ok: false, output: `Error: 일반 파일이 아니에요: ${resolved.rel}` };
      if (preRead.reason === 'too_large') return { ok: false, output: `Error: 파일이 너무 커요 (${preRead.size} bytes).` };
      return { ok: false, output: `Error: 파일을 읽을 수 없어요: ${resolved.rel}` };
    }
    if (preRead.nlink > 1) {
      return { ok: false, output: `Error: 하드 링크 파일(${resolved.rel})은 수정할 수 없어요. 작업 폴더 안의 일반 파일로 진행하세요.` };
    }
    if (hasNulByte(preRead.buf)) {
      return { ok: false, output: `Error: 바이너리 파일은 수정할 수 없어요: ${resolved.rel}` };
    }
    const before = preRead.buf.toString('utf8');

    const hits = countOccurrences(before, oldStr);
    if (hits === 0) {
      const redactHint = oldStr.includes('[가림]')
        ? ' (이전 read_file 출력에서 비밀 값이 [가림]으로 치환된 줄일 수 있어요.)'
        : ' (비밀 값이 가려진 줄일 수 있으니 주변 문맥을 확인해 주세요.)';
      return { ok: false, output: `Error: ${resolved.rel}에서 지정한 old 문자열을 찾지 못했어요. read_file로 정확한 내용을 확인해 주세요.${redactHint}` };
    }
    if (hits > 1 && !replaceAll) {
      return { ok: false, output: `Error: old 문자열이 ${resolved.rel}에 ${hits}번 나와요. 더 긴 문맥을 지정하거나 replace_all: true를 사용해 주세요.` };
    }

    let runnerDenyReason: string | undefined;
    const ask: PermissionAsk = {
      id,
      tool: 'Edit',
      title: resolved.rel,
      // Pass metadata only (matching `toolWriteFile`) so `policy.ts`'s `autoVerdict` does not run `SECRET_RE`
      // over ordinary source code diffs containing identifiers like `e.key`, `keychain`, or `.env`.
      detail: JSON.stringify({
        path: resolved.rel,
        oldBytes: Buffer.byteLength(oldStr, 'utf8'),
        newBytes: Buffer.byteLength(newStr, 'utf8'),
      }),
      paths: [path.resolve(this.spec.cwd, resolved.rel)],
      kind: 'edit',
      noApprovalCard: true,
      onDenyReason: (r: string) => { runnerDenyReason = r; },
    };
    const decision = await awaitPermission(ask, input, signal);
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    if (decision === 'deny') {
      return {
        ok: false,
        output: runnerDenyReason
          ? `Error: 파일 수정(${resolved.rel})이 거부되었어요 — ${runnerDenyReason} 작업 폴더 안의 다른 방법으로 진행하세요.`
          : `Error: 파일 수정(${resolved.rel})이 거부되었어요. 작업 폴더 안의 다른 방법으로 진행하세요.`,
      };
    }

    const verified = resolveWorkspacePath(this.spec.cwd, rawPath);
    if (!verified.ok) return { ok: false, output: `Error: ${verified.error}` };
    if (isSecretWorkspacePath(verified)) {
      return { ok: false, output: `Error: 경로가 비밀 정보 파일(${secretDisplayPath(verified)})로 바뀌어 수정을 거부했어요.` };
    }
    if (isGitMetaWorkspacePath(verified)) {
      return { ok: false, output: `Error: 경로가 Git 내부 메타데이터(${verified.rel})로 바뀌어 수정을 거부했어요.` };
    }
    if (verified.real !== resolved.real) {
      return { ok: false, output: `Error: 경로 대상(${resolved.rel})이 변경되어 수정을 거부했어요.` };
    }
    const curRead = await readFileNoFollow(verified.real, MAX_READ_BYTES);
    if (!curRead.ok) {
      if (curRead.reason === 'not_found') return { ok: false, output: `Error: 파일을 찾을 수 없어요: ${verified.rel}` };
      if (curRead.reason === 'is_dir') return { ok: false, output: `Error: 디렉터리는 수정할 수 없어요: ${verified.rel}` };
      if (curRead.reason === 'symlink') return { ok: false, output: `Error: 심볼릭 링크 대상은 읽을 수 없어요: ${verified.rel}` };
      if (curRead.reason === 'not_regular') return { ok: false, output: `Error: 일반 파일이 아니에요: ${verified.rel}` };
      if (curRead.reason === 'too_large') return { ok: false, output: `Error: 파일이 너무 커요 (${curRead.size} bytes).` };
      return { ok: false, output: `Error: 파일을 읽을 수 없어요: ${verified.rel}` };
    }
    if (curRead.nlink > 1) {
      return { ok: false, output: `Error: 파일(${verified.rel})이 하드 링크로 변경되어 수정을 거부했어요.` };
    }
    if (hasNulByte(curRead.buf)) {
      return { ok: false, output: `Error: 바이너리 파일은 수정할 수 없어요: ${verified.rel}` };
    }
    const current = curRead.buf.toString('utf8');
    if (current !== before) {
      return { ok: false, output: `Error: 파일(${verified.rel}) 내용이 변경되었어요. read_file로 최신 내용을 확인해 주세요.` };
    }

    const after = replaceAll
      ? before.split(oldStr).join(newStr)
      : (() => {
          const idx = before.indexOf(oldStr);
          return before.slice(0, idx) + newStr + before.slice(idx + oldStr.length);
        })();
    if (Buffer.byteLength(after, 'utf8') > MAX_WRITE_BYTES) {
      return { ok: false, output: `Error: 수정된 파일 크기가 상한(${MAX_WRITE_BYTES} bytes)을 넘었어요.` };
    }

    try {
      await writeFileNoFollow(verified.real, after);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') return { ok: false, output: `Error: 심볼릭 링크 대상에는 쓸 수 없어요: ${verified.rel}` };
      if (code === 'EISDIR') return { ok: false, output: `Error: 디렉터리 경로에는 쓸 수 없어요: ${verified.rel}` };
      if (code === 'EINVAL' || code === 'ENXIO') return { ok: false, output: `Error: 일반 파일이 아니에요: ${verified.rel}` };
      throw e;
    }
    const diff = lineDiff(before, after, verified.rel);
    return {
      ok: true,
      output: `Edited ${verified.rel} (${replaceAll ? `${hits} replacements` : '1 replacement'})`,
      ...(diff ? { diff } : {}),
    };
  }

  /**
   * Scans the workspace (once per turn, cached until invalidated by secret writes/commands) for secret files
   * (`.env*`, `*.pem`, `.ssh/**`, etc.) and extracts their secret values (length >= 8) for value-based output redaction.
   * Fails closed (`hasSecretFiles: true, scanIncomplete: true`) on timeout, error, or JS-walk truncation (> 5,000 entries).
   */
  private async getWorkspaceSecretInfo(cwdAbs: string, signal: AbortSignal): Promise<WorkspaceSecretInfo> {
    if (this.turnSecretInfo !== undefined) return this.turnSecretInfo;
    if (signal.aborted) return { hasSecretFiles: true, values: [], scanIncomplete: true };
    const rootReal = realOf(cwdAbs);
    const rgBin = this.deps.rgBin ?? 'rg';
    const rgResult = await new Promise<{ hasSecretFiles: boolean; scanIncomplete: boolean; files: { rel: string; full: string }[] } | 'enoent'>((resolve) => {
      const rgArgs = ['--no-config', '--files', '--hidden', '--no-ignore', '--max-depth', '6'];
      for (const g of RG_SECRET_FIND_GLOBS) rgArgs.push('--iglob', g);
      rgArgs.push('--', rootReal);
      const child = spawn(rgBin, rgArgs, {
        cwd: rootReal,
        env: defaultExecEnv(this.spec.env),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let settled = false;
      let hasSecretFiles = false;
      const files: { rel: string; full: string }[] = [];
      let buf = '';
      let killTimer: NodeJS.Timeout | undefined;
      const done = (val: { hasSecretFiles: boolean; scanIncomplete: boolean; files: { rel: string; full: string }[] } | 'enoent') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const killChild = () => {
        try { child.stdout.destroy(); } catch { /* ignore */ }
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        killTimer ??= setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
        }, 1_000);
        killTimer.unref?.();
      };
      const clearKillTimer = () => { if (killTimer) clearTimeout(killTimer); };
      child.once('exit', clearKillTimer);
      child.once('error', clearKillTimer);
      const onAbort = () => { killChild(); done({ hasSecretFiles: true, scanIncomplete: true, files }); };
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { killChild(); done({ hasSecretFiles: true, scanIncomplete: true, files }); }, 3_000);
      timer.unref?.();

      const checkLine = (raw: string) => {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (!line) return;
        const rel = line.startsWith(`${rootReal}${path.sep}`) ? line.slice(rootReal.length + 1) : line;
        if (isSecretFilePath(rel)) {
          hasSecretFiles = true;
          if (isSkippedSecretValueFile(rel)) return;
          const full = path.isAbsolute(line) ? line : path.join(rootReal, rel);
          if (files.length < MAX_SECRET_SCAN_FILES) {
            files.push({ rel, full });
          } else {
            killChild();
            done({ hasSecretFiles: true, scanIncomplete: true, files });
          }
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl >= 0 && !settled) {
          checkLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
      });
      child.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') done('enoent');
        else done({ hasSecretFiles: true, scanIncomplete: true, files });
      });
      child.on('close', (code) => {
        if (!settled && buf) checkLine(buf);
        const badExit = !(code === 0 || code === 1);
        if (hasSecretFiles || badExit) {
          done({ hasSecretFiles: true, scanIncomplete: badExit, files });
          return;
        }
        done({ hasSecretFiles: false, scanIncomplete: false, files });
      });
    });

    let hasSecretFiles = false;
    let scanIncomplete = false;
    let foundFiles: { rel: string; full: string }[] = [];
    if (rgResult !== 'enoent') {
      hasSecretFiles = rgResult.hasSecretFiles;
      scanIncomplete = rgResult.scanIncomplete;
      foundFiles = rgResult.files;
    } else {
      const maxWalkEntries = this.deps.maxSecretWalkEntries ?? 5_000;
      let visited = 0;
      let truncated = false;
      const walk = async (dir: string, relBase: string, depth: number): Promise<void> => {
        if (signal.aborted) { hasSecretFiles = true; scanIncomplete = true; return; }
        if (depth > 6) return;
        if (visited >= maxWalkEntries) { truncated = true; return; }
        let entries: fsSync.Dirent[];
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          visited++;
          if (visited > maxWalkEntries) { truncated = true; return; }
          const rel = relBase ? `${relBase}/${e.name}` : e.name;
          const full = path.join(dir, e.name);
          if (isSecretFilePath(rel)) {
            hasSecretFiles = true;
            if (!e.isSymbolicLink() && !e.isDirectory() && !isSkippedSecretValueFile(rel)) {
              if (foundFiles.length < MAX_SECRET_SCAN_FILES) {
                foundFiles.push({ rel, full });
              } else {
                // Match the `rg` scan path: hitting `MAX_SECRET_SCAN_FILES` stops early and marks `scanIncomplete` fail-closed.
                scanIncomplete = true;
                truncated = true;
                return;
              }
            }
          }
          if (e.isSymbolicLink()) continue;
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            await walk(full, rel, depth + 1);
            if (truncated) return;
          }
        }
      };
      await walk(rootReal, '', 0);
      if (truncated) {
        hasSecretFiles = true;
        scanIncomplete = true;
      }
    }

    const valueSet = new Set<string>();
    for (const f of foundFiles) {
      if (signal.aborted || valueSet.size >= MAX_EXTRACTED_SECRET_VALUES) break;
      const r = await readFileNoFollow(f.full, MAX_SECRET_SCAN_FILE_BYTES);
      if (!r.ok) continue;
      let isBinary = false;
      const probe = Math.min(r.buf.length, 4096);
      for (let i = 0; i < probe; i++) {
        if (r.buf[i] === 0) { isBinary = true; break; }
      }
      if (isBinary) continue;
      extractSecretValuesFromFile(f.rel, r.buf.toString('utf8'), valueSet);
    }
    const values = [...valueSet].sort((a, b) => b.length - a.length);
    const info: WorkspaceSecretInfo = { hasSecretFiles, values, scanIncomplete };
    if (!signal.aborted) this.turnSecretInfo = info;
    return info;
  }

  private async toolRunCommand(
    id: string,
    args: Record<string, unknown>,
    input: AgentTurnInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: string; abortedBeforeExec?: boolean }> {
    if (this.isReadOnlyMode) {
      return { ok: false, output: 'Error: 계획 모드(읽기 전용)에서는 명령을 실행할 수 없어요.' };
    }
    const cmd = typeof args.cmd === 'string'
      ? args.cmd.trim()
      : typeof args.command === 'string' ? args.command.trim() : '';
    if (!cmd) return { ok: false, output: 'Error: cmd가 필요해요.' };

    const timeoutSec = typeof args.timeout_s === 'number' && Number.isFinite(args.timeout_s)
      ? Math.max(1, Math.min(MAX_CMD_TIMEOUT_S, Math.floor(args.timeout_s)))
      : (this.deps.defaultCommandTimeoutSec ?? DEFAULT_CMD_TIMEOUT_S);

    const cwdAbs = path.resolve(this.spec.cwd);
    const rootReal = realOf(cwdAbs);
    const secret = hasSecretCommandRef(cmd);
    let recursiveSecretInfo: WorkspaceSecretInfo | undefined;
    if (!secret && hasRecursiveSecretReadCommand(cmd)) {
      recursiveSecretInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
      if (signal.aborted || this.cancelled) {
        return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
      }
    }
    const recursiveSecretRead = Boolean(recursiveSecretInfo?.hasSecretFiles);
    // Reuse policy's workspace-confinement path detector with `strictCwd: true` so `/tmp`, `/private/tmp`,
    // `/var/folders`, `/etc`, `/Library`, and non-stdio `/dev/*` are excluded (only `cwd`, optional `attachDir`,
    // standard executable binary dirs, and `/dev/null|stdout|stderr` stay allowed).
    const extraDirs = this.spec.attachDir ? [this.spec.attachDir] : undefined;
    const outsideAllowed = [
      ...(extraDirs ?? []),
      ...SYSTEM_CA_ALLOWED_DIRS,
      process.execPath,
      path.dirname(realOf(process.execPath)),
      ...SANDBOX_CLT_BIN_DIRS.filter((d) => fsSync.existsSync(d)),
      ...resolveHomeToolchainBinDirs(os.homedir()),
    ];
    const outsideCheck = inspectOutsideWorkspaceAccess(cmd, cwdAbs, outsideAllowed, os.homedir());
    const preWriteCheck = inspectCommandWritesAndCd(cmd, cwdAbs, rootReal);
    const gitMetaCmd = hasGitHookOrConfigCommandRef(cmd)
      || preWriteCheck.entersGitMeta
      || preWriteCheck.targets.some((t) => isGitMetaPath(path.relative(rootReal, t)));

    // Per the owner rule (no owner approval cards / ask-wait paths), auto-refuse disallowed command targets
    // immediately with a short Korean reason so the agent can work around them inside the workspace.
    // Dynamic nested shells (`sh -c "$CMD"`, `bash -c "for f in ...; do echo $f; done"`) and dynamic `cd` writes
    // (`cd "$dir" && make > out.log`) are intentionally left to the macOS kernel `sandbox-exec` boundary below
    // rather than rejected statically, avoiding false positives on routine development scripts.
    const autoDenyReason = secret
      ? '비밀 정보 파일이나 민감 환경변수에는 접근할 수 없어요.'
      : gitMetaCmd
        ? '.git/hooks·.git/config 등 Git 내부 메타데이터나 위험한 git 설정은 수정·참조할 수 없어요.'
        : recursiveSecretRead
          ? (recursiveSecretInfo?.scanIncomplete
              ? '작업 폴더 비밀 파일 검사가 완료되지 않아 재귀·간접 읽기/아카이브 명령을 실행할 수 없어요(grep·glob 도구를 사용하세요).'
              : '작업 폴더에 비밀 파일이 있어 재귀·간접 읽기/아카이브 명령을 실행할 수 없어요(grep·glob 도구를 사용하세요).')
          : outsideCheck.outside
            ? (outsideCheck.reason ?? '작업 폴더 밖 경로에는 접근할 수 없어요.')
            : undefined;
    if (autoDenyReason) {
      return {
        ok: false,
        output: `Error: 명령이 자동 거부됐어요 — ${autoDenyReason} 작업 폴더 안의 다른 방법으로 진행하세요.`,
      };
    }

    const useKernelSandbox = isKernelSandboxEnabled();
    if (useKernelSandbox && !isSandboxExecAvailable()) {
      const warmed = await ensureSandboxExecAvailable(3_000);
      if (signal.aborted || this.cancelled) {
        return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
      }
      if (!warmed) {
        return {
          ok: false,
          output: 'Error: 명령이 자동 거부됐어요 — macOS 샌드박스(sandbox-exec)를 사용할 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.',
        };
      }
    }

    let cmdToRun = cmd;
    let rewrittenByPolicy = false;
    let runnerDenyReason: string | undefined;
    const ask: PermissionAsk = {
      id,
      tool: 'Bash',
      title: clipText(cmd.replace(/\s+/g, ' '), 200),
      detail: clipText(cmd, 1500),
      command: cmd,
      cwd: cwdAbs,
      kind: 'execute',
      noApprovalCard: true,
      canRewriteCommand: true,
      rewriteCommand: (rewritten: string) => { cmdToRun = rewritten; rewrittenByPolicy = true; },
      onDenyReason: (r: string) => { runnerDenyReason = r; },
    };
    const decision = await awaitPermission(ask, input, signal);
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }
    if (decision === 'deny') {
      // Prefer the exact Korean reason reported by the runner (e.g. confined bot auto-deny with branch/OUTWARD context);
      // fall back to static `commandReason` with `prBase: () => null` so `gh pr merge` never re-runs blocking `gh` I/O.
      const policyReason = runnerDenyReason
        || commandReason(cmd, { cwd: cwdAbs, home: os.homedir(), ...(extraDirs ? { extraDirs } : {}), prBase: () => null });
      return {
        ok: false,
        output: policyReason
          ? `Error: 명령 실행이 거부되었어요 — ${policyReason} 작업 폴더 안의 다른 방법으로 진행하세요.`
          : 'Error: 명령 실행이 거부되었어요. 작업 폴더 안의 다른 방법으로 진행하세요.',
      };
    }

    // Collect workspace secret values (cached per turn) before running so stdout/stderr always redact them
    // regardless of `maskOutbound`, even if the command reads a secret file via an indirect shell idiom.
    const secretInfo = await this.getWorkspaceSecretInfo(cwdAbs, signal);
    const secretValues = secretInfo.values;
    if (signal.aborted || this.cancelled) {
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }

    let sandboxProfile: string | null = null;
    let sandboxTmpDir: string | undefined;
    let effectiveCmd = cmdToRun;
    const cleanupSandboxTmp = () => {
      if (!sandboxTmpDir) return;
      const dir = sandboxTmpDir;
      sandboxTmpDir = undefined;
      void fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    };
    if (useKernelSandbox) {
      // Avoid nested `sandbox-exec` (macOS rejects `sandbox_apply` inside an existing sandbox): if policy rewrote a
      // read-only Python command into `sandbox-exec`, run the validated command under our workspace-confined read-only profile.
      const isPolicyReadOnlyPython = rewrittenByPolicy && cmdToRun.includes(SANDBOX_EXEC_BIN);
      effectiveCmd = isPolicyReadOnlyPython ? cmd : cmdToRun;
      try {
        sandboxTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-api-agent-tmp-'));
      } catch {
        return {
          ok: false,
          output: 'Error: 명령이 자동 거부됐어요 — 샌드박스 임시 폴더를 만들 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.',
        };
      }
      sandboxProfile = buildWorkspaceCommandSandboxProfile({
        cwd: cwdAbs,
        ...(extraDirs ? { extraReadDirs: extraDirs } : {}),
        tmpHomeDir: sandboxTmpDir,
        home: os.homedir(),
        readOnly: isPolicyReadOnlyPython,
      });
      if (!sandboxProfile) {
        cleanupSandboxTmp();
        return {
          ok: false,
          output: 'Error: 명령이 자동 거부됐어요 — 작업 폴더 경로에 샌드박스 프로필을 적용할 수 없어 명령을 실행할 수 없어요. 파일 읽기·편집 도구로 진행하세요.',
        };
      }
    }
    if (signal.aborted || this.cancelled) {
      cleanupSandboxTmp();
      return { ok: false, output: 'Error: 실행이 중지되었어요.', abortedBeforeExec: true };
    }

    return new Promise((resolve) => {
      const spawnChild = () => sandboxProfile
        ? spawn(SANDBOX_EXEC_BIN, ['-p', sandboxProfile, '--', '/bin/sh', '-c', effectiveCmd], {
            cwd: cwdAbs,
            env: sandboxExecEnv(this.spec.env, sandboxTmpDir!),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: true,
          })
        : spawn('/bin/sh', ['-c', effectiveCmd], {
            cwd: cwdAbs,
            env: defaultExecEnv(this.spec.env),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: true,
          });
      let child: ReturnType<typeof spawnChild>;
      try {
        child = spawnChild();
      } catch (err) {
        cleanupSandboxTmp();
        resolve({ ok: false, output: `Error: 명령을 시작하지 못했어요: ${(err as Error)?.message || 'spawn failed'}` });
        return;
      }
      registerChildPid(child.pid, this.activeChildPids);

      let stdout = '';
      let stderr = '';
      let outTruncated = false;
      let errTruncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let closeGraceTimer: NodeJS.Timeout | undefined;
      let sigkillGraceTimer: NodeJS.Timeout | undefined;

      const forceClosePipesAndFinish = (code: number | null) => {
        if (settled) return;
        try { child.stdout.destroy(); } catch { /* ignore */ }
        try { child.stderr.destroy(); } catch { /* ignore */ }
        finish(code);
      };

      const killTree = () => {
        if (!child.pid) return;
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer ??= setTimeout(() => {
          if (child.pid) killProcessGroup(child.pid, 'SIGKILL');
          // Even after SIGKILL, a setsid/double-forked grandchild may keep stdout/stderr pipes open so `'close'` never
          // arrives; destroy the pipes after a short grace window so `prompt()` never stalls with `_busy = true`.
          sigkillGraceTimer ??= setTimeout(() => forceClosePipesAndFinish(-1), 500);
          sigkillGraceTimer.unref?.();
        }, 2_000);
        killTimer.unref?.();
      };

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (closeGraceTimer) clearTimeout(closeGraceTimer);
        if (sigkillGraceTimer) clearTimeout(sigkillGraceTimer);
        signal.removeEventListener('abort', onAbort);
        // Clean up any lingering background processes in the detached command's process group (e.g. `sleep 30 &`),
        // escalating to SIGKILL after a short grace period so orphans cannot survive past `run_command` or race TOCTOU checks.
        const pid = child.pid;
        let bgCleaned = false;
        if (pid) {
          const leaderExited = child.exitCode !== null || child.signalCode !== null;
          const groupAlive = killProcessGroup(pid, 'SIGTERM', leaderExited);
          if (!groupAlive) {
            unregisterChildPid(pid, this.activeChildPids);
            cleanupSandboxTmp();
          } else {
            if (!aborted && !timedOut) bgCleaned = true;
            const cleanupTimer = setTimeout(() => {
              killProcessGroup(pid, 'SIGKILL', true);
              unregisterChildPid(pid, this.activeChildPids);
              cleanupSandboxTmp();
            }, 500);
            cleanupTimer.unref?.();
          }
        } else {
          cleanupSandboxTmp();
        }
        const parts: string[] = [];
        if (aborted) parts.push('Status: aborted');
        else if (timedOut) parts.push(`Status: timed out after ${timeoutSec}s`);
        else parts.push(`Exit code: ${code ?? -1}`);
        const rawOut = this.deps.maskOutbound === false && !secretInfo.scanIncomplete
          ? stdout
          : maskToolOutputText(redactSecretPathOutputLines(stdout));
        const rawErr = this.deps.maskOutbound === false && !secretInfo.scanIncomplete
          ? stderr
          : maskToolOutputText(redactSecretPathOutputLines(stderr));
        const outText = redactWorkspaceSecretValues(rawOut, secretValues);
        const errText = redactWorkspaceSecretValues(rawErr, secretValues);
        if (outText) parts.push(`STDOUT:\n${outText}${outTruncated ? '\n[... stdout truncated]' : ''}`);
        if (errText) parts.push(`STDERR:\n${errText}${errTruncated ? '\n[... stderr truncated]' : ''}`);
        if (bgCleaned) parts.push('[백그라운드 프로세스는 명령 종료 시 정리됨]');
        const ok = !aborted && !timedOut && code === 0;
        // Keep the per-turn secret-file cache only for provably read-only commands (`ls`, `cat`, `git status`, etc.);
        // check the original `cmd` (not a `sandbox-exec`-rewritten wrapper) so read-only wrapped commands keep the cache,
        // and invalidate after any command that could create/extract/checkout secret files (`unzip`, `tar`, `git checkout`, etc.).
        // Clearing `turnSecretInfo` triggers at most one lazy rescan on the next tool call (re-cached immediately);
        // the strict read-only allowlist is intentional so side-effecting commands without `>` cannot leave a stale cache.
        if (hasSecretCommandRef(cmd) || !isReadOnlyCacheSafeCommand(cmd)) {
          this.turnSecretInfo = undefined;
        }
        resolve({ ok, output: parts.join('\n') });
      };

      const onAbort = () => { aborted = true; killTree(); };
      if (signal.aborted || this.cancelled) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => { timedOut = true; killTree(); }, timeoutSec * 1000);
      timeoutTimer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (stdout.length >= MAX_CMD_OUTPUT_CHARS) { outTruncated = true; return; }
        const remain = MAX_CMD_OUTPUT_CHARS - stdout.length;
        if (chunk.length > remain) { stdout += chunk.slice(0, remain); outTruncated = true; }
        else stdout += chunk;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length >= MAX_CMD_OUTPUT_CHARS) { errTruncated = true; return; }
        const remain = MAX_CMD_OUTPUT_CHARS - stderr.length;
        if (chunk.length > remain) { stderr += chunk.slice(0, remain); errTruncated = true; }
        else stderr += chunk;
      });
      child.on('error', (err) => {
        stderr += err.message;
        finish(-1);
      });
      // If the shell exits while a detached/setsid grandchild still holds stdout/stderr open, `'close'` will never fire.
      // Give buffered pipe data a short grace window to drain, then destroy the pipes and settle the command.
      child.on('exit', (code) => {
        if (settled) return;
        closeGraceTimer ??= setTimeout(() => forceClosePipesAndFinish(code), 500);
        closeGraceTimer.unref?.();
      });
      child.on('close', (code) => finish(code));
    });
  }

  cancel(): void {
    if (!this._busy) return;
    this.cancelled = true;
    this.abort?.abort();
  }

  close(): void {
    this.closed = true;
    this._alive = false;
    this.abort?.abort();
    const pids = [...this.activeChildPids];
    for (const pid of pids) killProcessGroup(pid, 'SIGTERM', true);
    if (pids.length > 0) {
      const killTimer = setTimeout(() => {
        for (const pid of pids) {
          if (this.activeChildPids.has(pid)) {
            killProcessGroup(pid, 'SIGKILL', true);
            unregisterChildPid(pid, this.activeChildPids);
          }
        }
      }, 2_000);
      killTimer.unref?.();
    }
  }
}
