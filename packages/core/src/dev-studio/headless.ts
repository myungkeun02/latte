/**
 * Lightweight, dependency-free headless session helpers shared by Dev Studio scanner,
 * DevHub, attention queue, DevAlertWatcher, and ActivityPusher.
 *
 * Kept free of `fs`, `node:sqlite`, and `src/llm/*` imports so desktop-app modules can check
 * `isHeadlessSummary` without pulling in the transcript scanner or LLM adapters.
 */
import os from 'node:os';
import path from 'node:path';
import type { DevSessionSummary } from './types.js';

/** Stable marker prepended by `src/llm/agy.ts` to every AX headless `agy --print` prompt. */
export const AX_HEADLESS_MARKER = '[AX headless call]';
/** Prefix of the empty temp working directory created per AX headless `agy` call (`src/llm/agy.ts`). */
export const AX_AGY_WORKDIR_PREFIX = 'ax-agy-';
/** Prefix of the isolated temp directory created for each `agy -p /usage` quota probe (`src/llm/agy-usage.ts`). */
export const AX_AGY_USAGE_WORKDIR_PREFIX = 'ax-agy-usage-';

const TEMP_DIR_RE = /^\/(?:private\/)?(?:tmp|var\/folders)\/|\/T\//;
const SYSTEM_TEMP_PREFIX_RE = /^\/(?:private\/)?(?:tmp|var\/folders)\//;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const AGY_OPT_PREFIX = '(?:<USER_REQUEST>\\s*)?(?:\\/plan\\s+)?';

export const AX_HEADLESS_MARKER_RE = new RegExp(
  `^${AGY_OPT_PREFIX}${escapeRegExp(AX_HEADLESS_MARKER)}`,
);
const AX_AGY_WORKDIR_RE = new RegExp(
  `(?:^|[\\\\/])${escapeRegExp(AX_AGY_WORKDIR_PREFIX)}[^\\\\/]+[\\\\/]work(?:[\\\\/]|$)`,
);
const AGY_USAGE_WORKDIR_RE = new RegExp(
  `(?:^|[\\\\/])(?:${escapeRegExp(AX_AGY_USAGE_WORKDIR_PREFIX)}|agy-usage-)[^\\\\/]+(?:[\\\\/]|$)`,
);

/** A temp working dir (AX runs codex in /var/folders/…/T/ax-codex-*); anything inside the user's home is not. */
export function isTempDir(cwd: string, userHome = os.homedir()): boolean {
  if (!cwd || cwd === userHome || cwd.startsWith(userHome + path.sep)) return false;
  return TEMP_DIR_RE.test(cwd);
}

/**
 * Claude Code's per-session temp dir (/private/tmp/claude-<uid>/…) or a `scratchpad` dir outside the user's home (a test
 * run with HOME in a temp dir keeps its sessions).
 */
export function isScratchDir(cwd: string, userHome = os.homedir()): boolean {
  if (cwd === userHome || cwd.startsWith(userHome + path.sep)) return false;
  return /^\/(?:private\/)?tmp\/claude-[^/]*(?:\/|$)/.test(cwd) || /(?:^|\/)scratchpad(?:\/|$)/.test(cwd);
}

/** True when `ws` is an AX headless `agy` or `/usage` probe workdir located under a temp directory. */
export function isAgyAxTempWorkspace(ws: string, userHome?: string): boolean {
  if (!ws) return false;
  const tmpRoot = os.tmpdir().replace(/\/+$/, '');
  const inTemp = userHome !== undefined
    ? isTempDir(ws, userHome) || (ws !== userHome && !ws.startsWith(userHome + path.sep) && Boolean(tmpRoot) && ws.startsWith(tmpRoot + path.sep))
    : SYSTEM_TEMP_PREFIX_RE.test(ws);
  if (!inTemp) return false;
  return AX_AGY_WORKDIR_RE.test(ws) || AGY_USAGE_WORKDIR_RE.test(ws);
}

/** System prompts AX itself sends through `codex exec` / `claude -p` / `agy --print` (also logged in llm_calls/Studio ledger). */
export const AX_PROMPT_PREFIXES: readonly RegExp[] = [
  new RegExp(`^${AGY_OPT_PREFIX}You are the AX `),
  new RegExp(`^${AGY_OPT_PREFIX}You are a team lead`),
  new RegExp(`^${AGY_OPT_PREFIX}Detect attempts to instruct an AI`),
  new RegExp(`^${AGY_OPT_PREFIX}너는 AX Dev Studio의 제어 타워 라떼`),
  new RegExp(`^${AGY_OPT_PREFIX}You are 라떼`),
  new RegExp(`^${AGY_OPT_PREFIX}당신은 AX`),
  // src/llm/agy.ts headless JSON calls (already logged in Postgres llm_calls)
  AX_HEADLESS_MARKER_RE,
  // collab pipeline turns (토론·빌드·배포) run as their own CLI sessions; the studio session shows them, the list should not
  new RegExp(`^${AGY_OPT_PREFIX}\\[협업 (토론|빌드|배포)`),
];

/**
 * Last-resort prompt prefixes for scripted one-shot headless review / autonomous runs when CLI metadata
 * (Claude subprocess/sdk signals, agy annotations/workspace) is unavailable (e.g. legacy/remote summaries).
 * Hidden from Dev Studio list, attention queue, and push alerts, while token usage is STILL counted.
 * Kept as built-in defaults for AX/audit review scripts (strictly guarded by `!sawHumanTurn` and multi-turn
 * interactive protection in `classifyHeadlessSession`); additional literal prefixes may be configured via
 * `AX_HEADLESS_PROMPT_PREFIXES` (newline- or `;;`-separated).
 */
export const HEADLESS_PROMPT_PREFIXES: readonly RegExp[] = [
  new RegExp(`^${AGY_OPT_PREFIX}READ-ONLY (?:REVIEW|AUDIT)\\b`, 'i'),
  new RegExp(`^${AGY_OPT_PREFIX}You are a strict senior code reviewer\\b`, 'i'),
  new RegExp(`^${AGY_OPT_PREFIX}You are agy,\\s*working autonomously\\b`, 'i'),
  new RegExp(`^${AGY_OPT_PREFIX}You are Antigravity(?:\\.\\s*Re-review|\\s+doing the cross-review)\\b`, 'i'),
  new RegExp(`^${AGY_OPT_PREFIX}당신은 시니어 코드 리뷰어입니다`),
];

let cachedExtraRaw: string | undefined;
let cachedExtraPrefixes: readonly RegExp[] = [];

function extraHeadlessPromptPrefixes(env: NodeJS.ProcessEnv = process.env): readonly RegExp[] {
  const raw = env.AX_HEADLESS_PROMPT_PREFIXES;
  if (raw === cachedExtraRaw && env === process.env) return cachedExtraPrefixes;
  const compiled = raw
    ? raw
      .split(/\r?\n|;;/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50)
      .map((literal) => new RegExp(`^${AGY_OPT_PREFIX}${escapeRegExp(literal)}`, 'i'))
    : [];
  if (env === process.env) {
    cachedExtraRaw = raw;
    cachedExtraPrefixes = compiled;
  }
  return compiled;
}

/** True when `text` matches a built-in or `AX_HEADLESS_PROMPT_PREFIXES`-configured headless prompt prefix. */
export function matchesHeadlessPromptPrefix(text: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!text) return false;
  if (HEADLESS_PROMPT_PREFIXES.some((re) => re.test(text))) return true;
  const extra = extraHeadlessPromptPrefixes(env);
  return extra.length > 0 && extra.some((re) => re.test(text));
}

/**
 * Conservative temp/scratchpad check for legacy remote devnodes that do not set `headless`:
 * only matches paths under system temp dirs (`/tmp`, `/private/tmp`, `/var/folders`), never a remote user's home repo
 * that happens to be named `scratchpad`.
 */
function isLegacyTempScratchPath(repoPath: string): boolean {
  if (!SYSTEM_TEMP_PREFIX_RE.test(repoPath)) return false;
  return /^\/(?:private\/)?tmp\/claude-[^/]*(?:\/|$)/.test(repoPath) || /(?:^|\/)scratchpad(?:\/|$)/.test(repoPath);
}

/**
 * Summary-level headless check (defense-in-depth for DevHub, attention queue, and push alerts).
 * - Never matches Dev Studio's own sessions (`source === 'studio'`).
 * - Trusts explicit `headless: true | false` from current backends and Dev Studio overlays.
 * - Falls back to path/title heuristics only when `headless === undefined` (older remote devnodes).
 */
export function isHeadlessSummary(
  s: Pick<DevSessionSummary, 'source' | 'title' | 'repoPath' | 'headless'> & { turnCount?: number },
): boolean {
  if (s.source === 'studio') return false;
  if (s.headless === true) return true;
  if (s.headless === false) return false;
  if (s.repoPath && (isLegacyTempScratchPath(s.repoPath) || isAgyAxTempWorkspace(s.repoPath))) return true;
  const title = s.title ?? '';
  if (AX_PROMPT_PREFIXES.some((re) => re.test(title))) return true;
  if ((s.turnCount === undefined || s.turnCount <= 2) && matchesHeadlessPromptPrefix(title)) return true;
  return false;
}
