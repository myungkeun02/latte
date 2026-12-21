/**
 * Multi-model Dev Studio runner (devstudio v2):
 *   - runs coding prompts through Claude Code (`claude`), Codex (`codex exec`) and Antigravity (`agy`) inside the
 *     session's repo, streaming text deltas and tool calls onto the DevBus as they happen;
 *   - multi-agent sessions: `participants[]`, `send {targets, mode: each|relay}` and @mentions run several models in
 *     turn over one shared transcript (each CLI continues its own session id when it has one);
 *   - inter-session messages (`message`), child sessions in their own git worktree (`fork`) that report back to the
 *     parent, cross-model review (`review`) and one-click `applyReview`;
 *   - live status (`running` / `reviewing`) and clean cancellation (`stop`).
 * Prompt bodies are never logged.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { extractStructuredJson } from '../llm/gemini.js';
import { maskSensitiveText } from '../lib/mask.js';
import { estimateKrw, KRW_PER_USD } from '../llm/price.js';
import { llmErrorKind } from '../llm/error-kind.js';
import { AgentPool, defaultConnectionFactory } from './agents/pool.js';
import { killProcessGroup } from './agents/wire.js';
import { isAcpInstalled } from './agents/acp-registry.js';
import { ApiAgentConnection } from './agents/api-agent.js';
import { ApiChatConnection } from './agents/api-chat.js';
import { isHubUnreachableError, type DevApiCaller } from './hub-api-proxy.js';
import { isApiVendor, runOpenAiCompat } from '../llm/openai-compat.js';
import type { ApiVendor } from '../llm/types.js';
import { defaultAccountForVendor } from '../llm/accounts.js';
import { autoVerdict, type ApprovalMode, type PolicyContext } from './agents/policy.js';
import { warmSandboxExecAvailability } from './agents/policy-python-sandbox.js';
import type { DevApprovalMode, DevEffort, DevIssueRef, DevOwnerAsk } from './types.js';
import { expandSlashCommand, loadRepoPluginManifest } from './plugin-manifest.js';
import type { AgentConnection, AgentTurnResult, PermissionAsk, PermissionDecision, SelfTurnSink } from './agents/types.js';
import { isImageAttachment, type AttachStore } from './attach.js';
import { DevBus } from './bus.js';
import { interruptedResumePrompt, isSessionResumable, LiveTurnJournal, MAX_RESUME_ATTEMPTS } from './live-journal.js';
import { CollabRunner, type CollabExec } from './collab.js';
import { DevProjectStore, isCoordinatorCapableModel, isProjectMainSession, projectCoordinatorBlock, type DevStudioProject } from './dev-projects.js';
import { defaultCoordinatorBlock, recommendOrchestrationRoles } from './harness.js';
import { buildInvocation } from './invocation.js';
import { OrchestrationDesk } from './orchestration.js';
import type { PrCache } from './prs.js';
import { findMatchingChild, normalizeFeatureKey, SubsessionDesk, type FindReusableChildQuery } from './subsessions.js';
import { ConsultDesk } from './consult.js';
import {
  ExternalScanner, externalSummary, gitCmd, gitSnapshot, isAllowedRepoPath, listStudioSessions, loadStudioSession, mergeTurns, overlaySummary,
  saveStudioSession, sourceOfId, studioSummary,
} from './scanner.js';
import { mergeClaudeRateLimit, StreamParser, type RunEvent } from './stream-parse.js';
import { ASIDE_BROWSER_RULE, asideBrowserRule, buildAgentPath, hasAside, installedClis, toolsRule } from './tools-rule.js';
import { AUTO_FALLBACK_MIN_WAIT_MS, pickFallbackModel, suggestFallbackModel, type ClaudeAccountChoice, type DevAccountRouter } from './fallback.js';
import { applyWorktreeSetup } from './worktree-setup.js';
import {
  AUTO_CONTINUE_GRACE_MS, buildUsageLimitState, detectUsageLimit, usageLimitContinuePrompt,
} from './usage-limit.js';
import { devRateLimitKey } from './opencode-usage.js';
import { buildDevUsageEvent, defaultDevAccount, DevUsageLedger, type DevUsageEvent } from './usage-rollup.js';
import {
  devModels, isDirectApiModel, resolveDevModel, resolveSpokenDevModel,
  type DevModelOption, type DevPermission, type DevRateLimitReading, type DevReviewPayload, type DevSubsessionProposal,
  type DevSessionStatus, type DevSessionSummary, type DevTool, type DevTurn, type DevTurnUsage, type DevWorkerRole,
  type DevQueuedMessage, type DevUsageLimitState, type HostId, type StoredStudioSession, type Vendor,
  type DevChildReportSender, type DevCleanupChildrenHandler, type DevWaitForCiHandler,
} from './types.js';

/**
 * False only when the agy CLI's own store is there and has no such conversation (a desktop-app conversation, or one
 * that was cleaned up). Unknown layouts (no store folder) count as present: the run then finds out itself.
 */
export function agyCliHasConversation(home: string, id: string): boolean {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return true;
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  if (!fsSync.existsSync(dir)) return true;
  return fsSync.existsSync(path.join(dir, `${id}.db`)) || fsSync.existsSync(path.join(dir, `${id}.pb`));
}

/** A CLI's answer that the session it was asked to continue no longer exists (agy: "trajectory not found"). */
export function isStaleResume(text: string): boolean {
  return /trajectory not found|conversation not found|session not found|no conversation found|thread not found|no rollout found|could not find (the )?(session|conversation)/i.test(text);
}

const execFileAsync = promisify(execFile);

const RUN_TIMEOUT_MS = 20 * 60_000;
/** "20분" / "90초": how long a run stood still, for the owner. */
function spanText(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)}분` : `${Math.round(ms / 1000)}초`;
}
/** A failed turn's text: what it said so far, then why it stopped (one Korean line). */
function failText(why: string, text: string): string {
  return text ? `${text}\n\n실행 오류: ${why}` : `실행 오류: ${why || '응답이 비어 있어요.'}`;
}
/** A live turn may run long (CI, builds, QA) as long as it keeps moving: only this much in all. */
const RUN_HARD_CAP_MS = 4 * 60 * 60_000;
const REVIEW_TIMEOUT_MS = 6 * 60_000;
const CONTEXT_CHARS = 12_000;
/** An approval nobody answers is refused after this long (the agent then carries on without it). */
const PERMISSION_TIMEOUT_MS = 10 * 60_000;
/** At most this many messages wait behind a running turn. */
const QUEUE_MAX = 20;
/** After a stop/timeout, a live agent gets this long to end its turn before its process is closed. */
const CANCEL_GRACE_MS = 15_000;

const ReviewOutSchema = z.object({
  verdict: z.enum(['approved', 'changes_requested', 'comment']),
  summary: z.string().min(1).max(1500),
  issues: z.array(z.object({
    severity: z.enum(['high', 'medium', 'low']),
    file: z.string().max(240).optional(),
    detail: z.string().min(1).max(600),
  })).max(12).default([]),
});

const REVIEW_JSON_SCHEMA = (() => {
  const s = z.toJSONSchema(ReviewOutSchema) as Record<string, unknown>;
  delete s.$schema;
  return JSON.stringify(s);
})();

// ---- CLI process ----

export interface SpawnCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  aborted?: boolean;
}

export type CliInvoker = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal: AbortSignal; onStdout?: (chunk: string) => void; input?: string; env?: Record<string, string | undefined> },
) => Promise<SpawnCliResult>;

export const defaultCliInvoker: CliInvoker = (bin, args, opts) =>
  new Promise((resolve) => {
    const home = os.homedir();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: buildAgentPath(process.env.PATH, home),
    };
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    // never fall back to another directory: an agent that may edit files runs only in the session's repo
    if (!opts.cwd || !fsSync.existsSync(opts.cwd)) {
      resolve({ ok: false, stdout: '', stderr: '작업 폴더가 없어요.', code: null });
      return;
    }
    if (opts.signal.aborted) {
      resolve({ ok: false, stdout: '', stderr: '사용자가 실행을 중지했어요.', code: null, aborted: true });
      return;
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env,
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input);
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const terminateGroup = () => {
      killProcessGroup(child, 'SIGTERM');
      killTimer ??= setTimeout(() => {
        killProcessGroup(child, 'SIGKILL');
      }, 3000);
      killTimer.unref?.();
    };
    const finish = (res: SpawnCliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => {
      terminateGroup();
      finish({ ok: false, stdout, stderr: stderr || '사용자가 실행을 중지했어요.', code: null, aborted: true });
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      terminateGroup();
      finish({ ok: false, stdout, stderr: `${stderr}\n시간 초과(${Math.round(opts.timeoutMs / 1000)}초)`.trim(), code: null });
    }, opts.timeoutMs);

    // Ensure multibyte UTF-8 characters split across chunks decode cleanly via Node's internal StringDecoder.
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (piece: string) => {
      // keep the tail only: streamed JSON is folded by onStdout, stdout is the fallback text
      stdout = (stdout + piece).slice(-400_000);
      opts.onStdout?.(piece);
    });
    child.stderr!.on('data', (piece: string) => {
      if (stderr.length < 40_000) stderr += piece;
    });
    child.on('error', (err) => {
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      finish({ ok: false, stdout, stderr: err.message, code: null });
    });
    child.on('close', (code) => {
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      finish({ ok: code === 0, stdout, stderr, code });
    });
  });

// ---- pure helpers (unit-tested) ----

const VENDOR_WORDS: Record<string, Vendor> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'agy',
  gemini: 'agy',
  antigravity: 'agy',
  opencode: 'opencode',
  deepseek: 'deepseek',
  kimi: 'kimi',
  moonshot: 'kimi',
  grok: 'grok',
  cursor: 'cursor',
  copilot: 'copilot',
  qwen: 'qwen',
};
// Normal turns only fall back to one-shot for CLIs that support session resume + sandbox/mode flags; OpenCode and Gemini CLI
// run live ACP and only use one-shot in read-only reviewCall (`--agent plan` / `--approval-mode plan`).
const ONE_SHOT_VENDORS = new Set<Vendor>(['claude', 'codex', 'agy']);
const ONE_SHOT_REVIEW_VENDORS = new Set<Vendor>(['claude', 'codex', 'agy', 'opencode', 'gemini']);

/**
 * On a non-hub node (devnode / no direct API execution), automated requests from a coordinator, consult, or
 * sub-session should use the OpenCode equivalent for an API-only vendor (DeepSeek/Kimi API) instead of failing.
 * Kimi CLI (`kimi:default`, empty model) is local ACP and is not API-only.
 */
function openCodeFallbackFor(model: DevModelOption): DevModelOption | null {
  if (model.vendor === 'deepseek') return resolveDevModel('opencode:opencode-go/deepseek-v4.1-flash');
  if (model.vendor === 'kimi' && model.model) return resolveDevModel('opencode:opencode-go/kimi-k3.1-pro');
  return null;
}

/**
 * `@claude`, `@codex`, `@agy`, `@opencode`, `@deepseek`, `@kimi`, `@<model id>` in a prompt → target model ids (a vendor
 * word picks that vendor's first participant, else its default model). Mentions are removed from the prompt text.
 */
export function parseMentions(prompt: string, participants: string[]): { targets: string[]; prompt: string } {
  const targets: string[] = [];
  // a mention ends at a space or the end (`@claude/settings.json` is a file, not Claude; allow `/` only after `vendor:`).
  // Spaced spoken aliases like `딥시크 플래시` / `deepseek 4.1` resolve in `resolveDevModel`; `@mentions` stay single-token
  // (`@딥시크플래시`, `@deepseek-flash`) so regular text following an `@vendor` token is never swallowed.
  const stripped = prompt.replace(/(^|\s)@([A-Za-z][A-Za-z0-9._-]{1,40}:[A-Za-z0-9][A-Za-z0-9._/-]{0,120}|[A-Za-z가-힣][A-Za-z0-9가-힣._-]{1,80})(?=[.,!?]*(?:\s|$))/g, (whole, lead: string, word: string) => {
    const lower = word.toLowerCase().replace(/[.,!?]+$/, '');
    // `@gemini` prefers an explicit Gemini CLI participant, then an agy participant, then Gemini CLI if installed, else agy.
    if (lower === 'gemini') {
      const p = participants.find((id) => resolveDevModel(id).vendor === 'gemini')
        ?? participants.find((id) => resolveDevModel(id).vendor === 'agy')
        ?? resolveDevModel(isAcpInstalled('gemini') ? 'gemini' : 'agy').id;
      if (!targets.includes(p)) targets.push(p);
      return lead;
    }
    const vendor = VENDOR_WORDS[lower];
    if (vendor) {
      const p = participants.find((id) => resolveDevModel(id).vendor === vendor) ?? resolveDevModel(vendor).id;
      if (!targets.includes(p)) targets.push(p);
      return lead;
    }
    const spoken = resolveSpokenDevModel(lower);
    if (spoken) {
      if (!targets.includes(spoken.id)) targets.push(spoken.id);
      return lead;
    }
    const prefixMatch = /^(claude|codex|agy|opencode|gemini|deepseek|kimi|grok|cursor|copilot|qwen):/.exec(lower);
    if (prefixMatch) {
      const resolved = resolveDevModel(word);
      if (resolved.vendor === prefixMatch[1]) {
        if (!targets.includes(resolved.id)) targets.push(resolved.id);
        return lead;
      }
    }
    return whole;
  });
  return { targets, prompt: stripped.replace(/[ \t]{2,}/g, ' ').trim() };
}

function speaker(t: DevTurn): string {
  if (t.role === 'user') return '사용자';
  if (t.role === 'message') return `메시지 ← ${t.from?.title ?? '다른 세션'}`;
  if (t.role === 'review') return `검토 · ${t.model ?? ''}`;
  if (t.role === 'system') return '시스템';
  return t.model ? resolveDevModel(t.model).label : '에이전트';
}

/** Strips embedded harness boilerplate and collapses excessive blank lines before sharing context. */
function compactContextText(text: string): string {
  return text
    .replace(LANGUAGE_RULE, '')
    .replace(WAIT_RULE, '')
    .replace(ASIDE_BROWSER_RULE, '')
    .replace(/\(Installed CLIs on this machine:[^)\n]+\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The most recent turns that fit in `budget` characters, oldest first. */
export function transcriptContext(turns: DevTurn[], budget = CONTEXT_CHARS): string {
  const out: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (!t.text || t.status === 'running') continue;
    const cleaned = compactContextText(t.text);
    if (!cleaned) continue;
    const tools = t.tools?.length ? `\n(도구: ${t.tools.slice(0, 8).map((x) => `${x.name} ${x.summary}`.trim()).join(' · ')})` : '';
    const line = `[${speaker(t)}] ${cleaned.slice(0, 2500)}${tools}`;
    if (used + line.length > budget && out.length) break;
    out.unshift(line);
    used += line.length;
  }
  return out.join('\n\n');
}

/**
 * The prompt one target model gets.
 *   - resumed (the CLI keeps its own session): only what other participants said since this model last answered;
 *   - fresh: the recent shared transcript as context;
 *   - relay: the previous target's answer, to build on / review.
 */
/**
 * Appended to every turn: the owner reads Korean, agents talk to each other in English (a sub-session brief, a
 * report wake, anything written only for another AI).
 */
export const LANGUAGE_RULE = '(Language: reply to the owner in Korean. Write anything meant only for another agent, such as a propose_subsession brief, in English.)';
/**
 * Appended to every turn as well: a turn that ends "waiting for CI / the review" leaves the owner with an idle session
 * while background work goes on unseen (live 2026-12-09).
 */
export const WAIT_RULE = "(Background work: do not end your turn just to wait for background jobs, CI, deploys or another agent's review. Wait for them inside this turn (poll or block on them) and report the outcome. If you truly must stop before they finish, say exactly what is still running and what is left to do.)";
/**
 * Appended to every turn when any known operator CLI is installed on this machine, so agents use them directly.
 */
export const TOOLS_RULE = toolsRule(installedClis());

export function buildTurnPrompt(p: {
  contextTurns: DevTurn[];
  model: DevModelOption;
  prompt: string;
  resumed: boolean;
  previous?: { label: string; text: string };
  /** A report wake: the reports are in the prompt itself (in English), so their Korean copies stay out of the context. */
  skipMessages?: boolean;
  /** Operator CLI rule appended after WAIT_RULE (defaults to TOOLS_RULE; pass '' to omit). */
  tools?: string;
  /** Browser rule prepended to fresh turn trailing rules when `aside` exists (defaults to cached host check; pass '' to omit). */
  browser?: string;
  /** Korean coordinator orchestration instructions injected on fresh turns (or resumed turns when project changed). */
  projectBlock?: string;
  /** Re-inject `projectBlock` on a resumed turn when the project's notes/roles/repos changed since last injection. */
  forceProjectBlock?: boolean;
}): string {
  if (p.skipMessages) p = { ...p, contextTurns: p.contextTurns.filter((t) => t.role !== 'message') };
  let context = '';
  const prevTrimmed = p.previous?.text.trim() ?? '';
  if (p.resumed) {
    let lastOwn = -1;
    // a consult answer came from another CLI conversation of the same model: this one has not seen what came before it
    const own = (t: DevTurn) => t.role === 'assistant' && t.model === p.model.id && t.collabRole !== 'consult';
    p.contextTurns.forEach((t, i) => { if (own(t)) lastOwn = i; });
    const since = p.contextTurns.slice(lastOwn + 1).filter((t) => t.role !== 'user' || lastOwn >= 0);
    // Avoid sending `p.previous` twice in relay mode: if it's already in `since`, omit it from `others`.
    const others = since.filter((t) => !own(t) && (!prevTrimmed || t.text.trim() !== prevTrimmed));
    if (others.length && lastOwn >= 0) context = `그 사이 다른 참여자들의 대화:\n${transcriptContext(others, 8000)}`;
  } else if (p.contextTurns.length) {
    const deduped = prevTrimmed ? p.contextTurns.filter((t) => t.text.trim() !== prevTrimmed) : p.contextTurns;
    if (deduped.length) context = `이 세션의 지금까지 대화(여러 AI가 함께 쓰는 공용 대화록):\n${transcriptContext(deduped)}`;
  }
  const tools = p.tools ?? TOOLS_RULE;
  const browser = p.browser ?? asideBrowserRule(hasAside());
  // On resumed turns the CLI already holds ASIDE_BROWSER_RULE, WAIT_RULE, TOOLS_RULE and projectBlock from turn 1; repeating ~700+ chars every turn bloats context O(N^2).
  // When the project config changed since last injection (`forceProjectBlock`), re-inject the updated projectBlock once.
  const trailingRules = p.resumed
    ? [LANGUAGE_RULE, ...(p.forceProjectBlock && p.projectBlock ? [p.projectBlock] : [])]
    : [browser, LANGUAGE_RULE, WAIT_RULE, tools, ...(p.projectBlock ? [p.projectBlock] : [])];
  const parts = [
    context,
    context ? '---' : '',
    p.previous ? `앞 단계 ${p.previous.label}의 답:\n${p.previous.text.slice(0, 8000)}\n\n위 답을 이어받아 처리하세요(검토·보완·구현).` : '',
    context || p.previous ? `새 지시:\n${p.prompt}` : p.prompt,
    ...trailingRules,
  ];
  return parts.filter(Boolean).join('\n\n');
}

/** The text is trimmed when a turn ends: tool positions move back by what was cut at the start. */
export function shiftToolsForTrim(turn: DevTurn): void {
  const lead = turn.text.length - turn.text.trimStart().length;
  if (lead <= 0) return;
  for (const t of turn.tools ?? []) if (t.textAt !== undefined) t.textAt = Math.max(0, t.textAt - lead);
}

export function slugify(s: string): string {
  const ascii = s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return ascii || `task-${crypto.randomBytes(3).toString('hex')}`;
}

/** `git worktree add <repo>/.ax-worktrees/<slug> -b <branch>` (argv for git, cwd = repo root). */
export function worktreeAddArgs(repoRoot: string, slug: string, branch: string, startPoint?: string): { worktreePath: string; args: string[] } {
  const worktreePath = path.join(repoRoot, '.ax-worktrees', slug);
  // from a remote branch: --no-track, so a plain `git push` can never aim at the remote's main
  return { worktreePath, args: ['worktree', 'add', ...(startPoint ? ['--no-track'] : []), worktreePath, '-b', branch, ...(startPoint ? [startPoint] : [])] };
}

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;

// ---- runner ----

export interface RunnerDeps {
  axHome: string;
  /** Optional resolver returning the configured Nano Banana 3 / Gemini API key and default image model. */
  resolveImageConfig?: () => Promise<{ apiKey?: string; model?: string }>;
  /** How often running turns are written to the restart journal (default 3 s). */
  journalFlushMs?: number;
  userHome?: string;
  invoke?: CliInvoker;
  bus?: DevBus;
  attach?: AttachStore;
  scanner?: ExternalScanner;
  /** This machine's host id ('server' on the hub, the node id on a dev node). */
  hostId?: HostId;
  extraRoots?: string[];
  /** Called whenever a session's summary may have changed (status, last line, participants…). */
  onChange?: (sessionId: string) => void;
  /** Collab pipelines: git / gh / test commands (tests pass a fake). */
  exec?: CollabExec;
  /** Audit rows for collab steps (the hub's DB on the server; a JSONL file under axHome everywhere). */
  audit?: (kind: string, ref: string, detail: Record<string, unknown>) => Promise<void>;
  /** A ship pipeline is waiting for the owner's card (the hub posts it). */
  onApprovalNeeded?: (sessionId: string) => void;
  /**
   * Long-lived agent processes (claude stream-json, codex app-server, agy acp). Default: on, unless `invoke` is given
   * (tests with a fake CLI) or AX_DEV_LIVE_AGENTS=0. `false` turns it off; one-shot CLI runs are then used.
   */
  agents?: AgentPool | false;
  /** Called when a live agent waits for the owner's approval (the hub may notify the phone). */
  onPermission?: (sessionId: string, permission: DevPermission) => void;
  /** Called when an agent proposes a sub-session (the hub may notify the phone). */
  onProposal?: (sessionId: string, proposal: DevSubsessionProposal) => void;
  /** Approval timeout, also for sub-session proposals (tests shorten it). */
  permissionTimeoutMs?: number;
  /** How long a cancelled live turn may take to end before its process is closed (tests shorten it). */
  cancelGraceMs?: number;
  /** Grace after a usage-limit reset before auto-continue fires (tests shorten it). */
  usageLimitGraceMs?: number;
  /** Collab step timeouts (tests shorten them). */
  collabTimeouts?: Partial<Record<'discuss' | 'implement' | 'review' | 'test' | 'git' | 'push' | 'gh', number>>;
  /** Optional hook called whenever a Dev Studio turn records token/cost usage. */
  onTurnUsage?: (event: DevUsageEvent) => void;
  /** Optional hook called whenever a Dev Studio CLI reports live 5h/7d rate-limit windows or hits a usage limit. */
  onRateLimit?: (reading: DevRateLimitReading) => void;
  /** Optional multi-account router & vendor availability checker for automatic account/provider fallback. */
  accountRouter?: DevAccountRouter;
  /** Automatically fall back to another healthy provider on long quota holds even for non-confined sessions. */
  autoFallbackOnLimit?: boolean;
  /** Read-only CLI inspection mode: never starts live agents or mutates journal/recovery state on disk. */
  readOnly?: boolean;
  /** Keychain API key resolver for direct API Dev Studio chat/review agents (DeepSeek, Moonshot Kimi). */
  providerKey?: (vendor: ApiVendor) => Promise<string | undefined>;
  /** Pluggable API caller (e.g. devnode proxy through hub so API keys and Postgres budget stay on the hub). */
  apiCaller?: DevApiCaller;
  /** Optional budget check (`daily_krw` / `monthly_krw`) enforced before direct API Dev Studio calls. */
  checkApiBudget?: (vendor: ApiVendor, signal?: AbortSignal) => Promise<boolean>;
  /** Optional configured API base URL resolver (from policy/models.yaml). */
  apiBaseUrl?: (vendor: ApiVendor) => string | undefined;
  /** Optional explicit message when direct API vendors are disabled on this host (e.g. Postgres-less devnode). */
  apiDisabledReason?: string;
  /** HTTP client for direct API Dev Studio chat/review agents. */
  fetch?: typeof fetch;
  /** Whether OpenAI Codex CLI runs are enabled on this host (default true unless explicitly disabled). */
  codexEnabled?: boolean;
  /** Optional supplier of available Dev Studio models for dynamic multi-model team recommendation. */
  availableModels?: () => readonly DevModelOption[];
  /** Opens a web page in the owner's app browser-live screen (`browser_show` MCP tool). */
  browserShow?: import('./types.js').DevBrowserShowHandler;
  /** Shared Dev Studio project registry store (`<axHome>/dev-studio/projects.json`). */
  projectStore?: DevProjectStore;
  /** Optional supplier of archived session IDs (local or `<host>/<id>`), used to avoid reusing archived children. */
  archivedSessions?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  /** Optional shared PR cache (provided by LocalDevService) for worker_status PR inspection. */
  prCache?: PrCache;
  /** Devnode → hub delivery for child reports whose parent session lives on another host. */
  reportParent?: DevChildReportSender;
  /** Hub-routed `cleanup_children` MCP tool handler. */
  cleanupChildren?: DevCleanupChildrenHandler;
  /** Hub-routed `wait_for_ci` registration handler (MCP tool + turn-end auto-detection). */
  waitForCi?: DevWaitForCiHandler;
  /** Child-session silent-turn watchdog threshold (default 20 min, env AX_DEV_STALL_MS / AX_DEV_STALL_MINUTES). */
  stallThresholdMs?: number;
  /** Minimum gap between repeated stall notices for one stall (default 30 min). */
  stallRenotifyMs?: number;
  /** Watchdog tick interval (tests shorten it; default derived from threshold, capped at 60 s). */
  stallCheckIntervalMs?: number;
  /** Live turn silence timeout (default 20 min; tests set it above the watchdog window). */
  runTimeoutMs?: number;
}

export interface ActiveRun {
  status: DevSessionStatus;
  controller: AbortController;
  startedAt: number;
  /** Last live turn stream event/output timestamp (ms); the stall watchdog measures silence from here. */
  lastActivityAt?: number;
  /** The turn streaming right now (shown in reads with its live text). */
  turn?: DevTurn;
  /** The folder that turn runs in (a consult runs there too). */
  cwd?: string;
  /** Turns running beside it (a consultant answering), shown in reads until they are stored. */
  side?: Set<DevTurn>;
  /** Agent-started turns running beside this run: promoted to own the slot if this run finishes first. */
  selfSide?: Set<{ turn: DevTurn; cwd: string; promote: (run: ActiveRun) => void }>;
  /** The run is a turn the agent started on its own (no owner message): see `openSelfTurn`. */
  self?: boolean;
  /** True when the turn was cleanly yielded for an urgent queued steering message ("바로 실행"). */
  steering?: boolean;
  /** Review turn id currently being applied by `applyReview` (used to deduplicate concurrent/double-tapped requests). */
  reviewTurnId?: string;
  /** Orchestration task reference associated with this running turn (keeps queued/reused child completions exact). */
  orchTask?: { runId: string; taskId: string };
  /** Optional custom Korean busy message shown to callers while this slot is held (e.g. git commit/push/PR). */
  busyMessage?: string;
}

export interface SendInput { sessionId: string; prompt: string; targets?: string[]; mode?: 'each' | 'relay'; images?: string[]; model?: string; repoPath?: string }

/** The owner's own session in auto mode: its CLI runs with every permission check skipped (owner 2026-12-09). */
function bypassFor(mode: DevApprovalMode | undefined, confined: boolean | undefined): boolean {
  return (mode ?? 'auto') === 'auto' && !confined;
}

export class DevRunner {
  readonly bus: DevBus;
  readonly scanner: ExternalScanner;
  private readonly invoke: CliInvoker;
  private readonly userHome: string;
  private readonly active = new Map<string, ActiveRun>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Background chains, so tests (and shutdown) can wait for them. */
  readonly pending = new Set<Promise<unknown>>();
  /** Collaboration pipelines (discuss / build / ship) over this runner's per-vendor invocation and run slots. */
  readonly collab: CollabRunner;
  /** Live agent processes (undefined: every run is a one-shot CLI process). */
  readonly agents?: AgentPool;
  /** Approvals waiting for the owner, by permission id. */
  private readonly asks = new Map<string, { sessionId: string; perm: DevPermission; key: string | null; turn: DevTurn; settle: (d: PermissionDecision, state: DevPermission['state']) => void }>();
  /** Approval modes changed while a turn runs (applies to that turn's next asks). */
  private readonly approvalModes = new Map<string, DevApprovalMode>();
  /** Sessions whose approvalMode/effort changed mid-turn and need CLI token rotation once the turn ends. */
  private readonly pendingCliRotate = new Set<string>();
  /** "이 세션 동안 허용": kinds of calls the owner allowed for the rest of a dev session. */
  private readonly sessionAllows = new Map<string, Set<string>>();
  /** Running turns on disk, so a restart mid-turn stores what they had done (see LiveTurnJournal). */
  readonly journal: LiveTurnJournal;
  /** Leftovers of the previous server run being stored; new turns journal only after it. */
  private recovered: Promise<void> = Promise.resolve();
  /** CLI sessions of runs still going, by turn id (see `runningCliIds`). */
  private readonly inFlight = new Map<string, { sessionId: string; vendor: Vendor; ref: () => string | undefined }>();

  /**
   * External ids (`codex:<thread>`…) of CLI sessions that running turns use on behalf of another session. A session's
   * own transcript (an imported CLI session continued here) is not among them: it stays listed as itself.
   */
  runningCliIds(): string[] {
    return [...this.inFlight.values()].flatMap((r) => {
      const ref = r.ref();
      const id = ref ? `${r.vendor}:${ref}` : '';
      return id && id !== r.sessionId ? [id] : [];
    });
  }

  /** Sub-sessions agents propose (`propose_subsession`) and the reports children send back. */
  readonly subsessions: SubsessionDesk;
  /** Coordinator → worker DAG orchestration runs and worker inspection/steering. */
  readonly orchestration: OrchestrationDesk;
  /** `consult_agent`: questions an agent asks another AI mid-turn. */
  readonly consults: ConsultDesk;
  /** Append-only local token/cost usage ledger (`<axHome>/dev-studio/usage-events.jsonl`). */
  readonly usageLedger: DevUsageLedger;
  /** Dev Studio project registry store (`<axHome>/dev-studio/projects.json`). */
  readonly projectStore: DevProjectStore;
  /** Latest rate-limit readings observed on this host, keyed by `<vendor>:<account>`. */
  private readonly latestRateLimits = new Map<string, DevRateLimitReading>();
  /** Optional archived-sessions supplier (`views/devorg`), updated by DevHub when attached late. */
  private archivedSessionsSource?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;

  constructor(readonly deps: RunnerDeps) {
    this.userHome = deps.userHome ?? os.homedir();
    this.invoke = deps.invoke ?? defaultCliInvoker;
    this.archivedSessionsSource = deps.archivedSessions;
    this.usageLedger = new DevUsageLedger(deps.axHome);
    this.projectStore = deps.projectStore ?? new DevProjectStore(path.join(deps.axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
    const liveOff = deps.readOnly === true || deps.agents === false || process.env.AX_DEV_LIVE_AGENTS === '0' || (deps.agents === undefined && deps.invoke !== undefined);
    if (!liveOff) {
      warmSandboxExecAvailability();
      this.agents = deps.agents || new AgentPool(
        deps.providerKey || deps.apiCaller || deps.apiDisabledReason
          ? {
              factory: defaultConnectionFactory(undefined, {
                providerKey: deps.providerKey ?? (async () => undefined),
                ...(deps.apiCaller ? { apiCaller: deps.apiCaller } : {}),
                ...(deps.checkApiBudget ? { checkBudget: deps.checkApiBudget } : {}),
                ...(deps.apiBaseUrl ? { baseUrl: deps.apiBaseUrl } : {}),
                ...(deps.apiDisabledReason ? { disabledReason: deps.apiDisabledReason } : {}),
                ...(deps.fetch ? { fetch: deps.fetch } : {}),
              }),
            }
          : undefined,
      );
    }
    if (this.agents) {
      this.agents.onSelfTurn = (owner, conn) => this.openSelfTurn(owner, conn);
      // the list shows "백그라운드 작업 N개": refresh it when a task starts or reports back, not only on the next turn
      this.agents.onTasksChanged = (owner) => this.changed(owner);
      this.agents.onRateLimit = (_owner, reading) => this.recordRateLimit(reading);
    }
    this.bus = deps.bus ?? new DevBus();
    const devDir = path.join(deps.axHome, 'dev-studio');
    this.journal = new LiveTurnJournal(devDir, deps.journalFlushMs);
    if (!deps.readOnly) {
      this.recovered = this.recoverInterrupted(devDir);
      this.track(this.recovered);
    }
    this.scanner = deps.scanner ?? new ExternalScanner(this.userHome);
    this.collab = new CollabRunner(this);
    this.subsessions = new SubsessionDesk(this);
    if (!deps.readOnly) this.track(this.subsessions.startHydration());
    this.orchestration = new OrchestrationDesk(this);
    this.consults = new ConsultDesk(this);
  }

  get hostId(): HostId {
    return this.deps.hostId ?? 'server';
  }

  /** Latest subscription rate-limit readings reported by CLIs on this host. */
  rateLimits(): DevRateLimitReading[] {
    return [...this.latestRateLimits.values()];
  }

  /** Records a live rate-limit reading and notifies any host listener (e.g. Postgres usage_snapshots). */
  recordRateLimit(reading: DevRateLimitReading): void {
    const acct = reading.account || defaultDevAccount(reading.vendor);
    const normalized: DevRateLimitReading = { ...reading, account: acct };
    // Keep periodic opencode-stats snapshots separate from live rejected/rate-limit events so stats never clobber a block.
    const key = devRateLimitKey(normalized);
    const prev = this.latestRateLimits.get(key);
    // Preserve earlier Claude fiveHour/sevenDay window in memory when persistent connections emit single-window events.
    const cached = prev && reading.vendor === 'claude' ? mergeClaudeRateLimit(prev, normalized) : normalized;
    this.latestRateLimits.set(key, cached);
    try { this.deps.onRateLimit?.(normalized); } catch { /* telemetry never breaks turns */ }
  }

  /** Enriches `turn.usage` with `estKrw` + `account` and records it durably in `usageLedger`. */
  recordTurnUsage(p: {
    sessionId: string;
    sessionTitle?: string;
    repoPath?: string;
    worktree?: boolean;
    turn: DevTurn;
    model: DevModelOption;
    account?: string;
    ok: boolean;
    errorText?: string;
  }): void {
    const u = p.turn.usage;
    if (!u) return;
    const account = p.account || u.account || defaultDevAccount(p.model.vendor, p.model.model);
    const cliModel = p.model.model || p.model.id;
    // estimateKrw defaults to uncachedInput for agy/antigravity via isUncachedInputVendor(vendor).
    // When actual costUsd is already known (> 0), derive estKrw consistently from costUsd * KRW_PER_USD.
    const estKrw = (u.estKrw && u.estKrw > 0)
      ? u.estKrw
      : (u.costUsd && u.costUsd > 0)
        ? Math.round(u.costUsd * KRW_PER_USD * 100) / 100
        : estimateKrw(p.model.vendor, cliModel, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens);
    p.turn.usage = { ...u, account, ...(estKrw > 0 ? { estKrw } : {}) };
    const ev = buildDevUsageEvent({
      id: `${this.hostId}:${p.turn.id}`,
      at: p.turn.at,
      host: this.hostId,
      sessionId: p.sessionId,
      ...(p.sessionTitle ? { sessionTitle: p.sessionTitle } : {}),
      vendor: p.model.vendor,
      model: p.model.id,
      account,
      ...(p.repoPath ? { repoPath: p.repoPath } : {}),
      ...(p.worktree !== undefined ? { worktree: p.worktree } : {}),
      ...(p.turn.collabRole
        ? { collabRole: p.turn.collabRole }
        : p.turn.role === 'review'
          ? { collabRole: 'review' }
          : {}),
      ok: p.ok,
      ...(!p.ok && p.errorText ? { errorKind: llmErrorKind(p.errorText) ?? undefined } : {}),
      usage: p.turn.usage,
      source: 'studio',
    });
    void this.usageLedger.record(ev).catch(() => undefined);
    try { this.deps.onTurnUsage?.(ev); } catch { /* telemetry never breaks turns */ }
  }

  status(sessionId: string): DevSessionStatus {
    return this.active.get(sessionId)?.status ?? 'idle';
  }

  liveTurn(sessionId: string): DevTurn | undefined {
    return this.active.get(sessionId)?.turn;
  }

  /** Last activity timestamp (ms) of the session's live turn; undefined when the session is idle. */
  liveActivityAt(sessionId: string): number | undefined {
    const run = this.active.get(sessionId);
    return run ? (run.lastActivityAt ?? run.startedAt) : undefined;
  }

  /** Sessions with a live run slot on this host (used by the hub-side stall watchdog). */
  runningSessionIds(): string[] {
    return [...this.active.keys()];
  }

  /** Records a live turn stream event/output for the stall watchdog. */
  touchActivity(sessionId: string): void {
    const run = this.active.get(sessionId);
    if (run) run.lastActivityAt = Date.now();
  }

  /** The owner's stop for the session's running turn. */
  runSignal(sessionId: string): AbortSignal | undefined {
    return this.active.get(sessionId)?.controller.signal;
  }

  /** Turns running beside the live one (consultants answering), oldest first. */
  sideTurns(sessionId: string): DevTurn[] {
    return [...(this.active.get(sessionId)?.side ?? [])];
  }

  /** The folder the session's running turn works in. */
  runCwd(sessionId: string): string | undefined {
    return this.active.get(sessionId)?.cwd;
  }

  /** Stores a finished turn in the session and shows it. */
  async storeTurn(sessionId: string, turn: DevTurn): Promise<void> {
    await this.withSession(sessionId, async () => {
      const latest = await loadStudioSession(this.deps.axHome, sessionId);
      if (!latest) return;
      latest.turns.push(turn);
      latest.updatedAt = turn.at;
      await saveStudioSession(this.deps.axHome, latest);
    });
    this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn } });
    this.changed(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  /** True while the session holds an active run, is draining a queued turn, or still has a live busy agent process. */
  isBusy(sessionId: string): boolean {
    return this.active.has(sessionId) || this.draining.has(sessionId) || (this.agents?.hasBusy(sessionId) ?? false);
  }

  async idle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  stop(sessionId: string, reason?: 'steering'): boolean {
    const run = this.active.get(sessionId);
    if (!run) return false;
    run.controller.abort(reason);
    return true;
  }

  /** The owner's answer to an approval card. Returns the updated permission, or null when it is no longer waiting. */
  answerPermission(sessionId: string, permissionId: string, decision: PermissionDecision): DevPermission | null {
    const a = this.asks.get(permissionId);
    if (!a || a.sessionId !== sessionId) return null;
    // a compound command can only be allowed once, whatever the owner tapped
    const d: PermissionDecision = decision === 'allow_session' && !a.key ? 'allow' : decision;
    if (d === 'allow_session' && a.key) {
      const set = this.sessionAllows.get(sessionId) ?? new Set<string>();
      set.add(a.key);
      this.sessionAllows.set(sessionId, set);
    }
    a.settle(d, d === 'deny' ? 'denied' : 'allowed');
    return { ...a.perm };
  }

  /** Pending approvals of a session (shown again after the app reconnects). */
  pendingPermissions(sessionId: string): DevPermission[] {
    return [...this.asks.values()].filter((a) => a.sessionId === sessionId).map((a) => ({ ...a.perm }));
  }

  /** Auto mode of a session and what the shared policy needs to judge its asks (workspace, branch). */
  private async policyFor(sessionId: string, cwd: string): Promise<{ mode: ApprovalMode; ctx: PolicyContext }> {
    const stored = await loadStudioSession(this.deps.axHome, sessionId).catch(() => null);
    const branch = await gitCmd(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000).then((b) => b.trim()).catch(() => '');
    // plan mode is judged like auto: only reads and planning tools get this far, and the policy still guards secrets
    const mode: ApprovalMode = stored?.approvalMode === 'ask' ? 'ask' : 'auto';
    return {
      mode,
      // auto mode reaches the owner's whole Mac (minus OS folders and secrets): edits and deletes there go on unasked.
      // A bot-started (confined) session keeps auto inside its own workspace: anything outside it is the owner's card.
      ctx: { cwd, ...(mode === 'auto' && !stored?.confined ? { anywhere: true } : {}), ...(stored?.confined ? { confined: true } : {}), ...(this.deps.attach ? { extraDirs: [this.deps.attach.dir] } : {}), ...(branch && branch !== 'HEAD' ? { branch } : {}), home: this.userHome },
    };
  }

  /** Puts an agent's ask on the live turn as a card and waits for the owner (or the timeout / stop). */
  private async askOwner(sessionId: string, turn: DevTurn, ask: PermissionAsk, signal: AbortSignal, policy?: { mode: ApprovalMode; ctx: PolicyContext }): Promise<PermissionDecision> {
    // a push is judged against the branch checked out now (the agent may have switched since the turn started)
    if (policy && ask.kind === 'execute' && /\bpush\b/.test(ask.command ?? ask.title)) {
      const dir = ask.cwd || policy.ctx.cwd;
      const branch = await gitCmd(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000).then((b) => b.trim()).catch(() => '');
      // where a bare push really goes (push.default, remote.*.push, upstream): `@{push}` resolves it, e.g. origin/main
      const dest = await gitCmd(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'], 3000).then((b) => b.trim()).catch(() => '');
      const destBranch = dest.includes('/') ? dest.slice(dest.indexOf('/') + 1) : '';
      const remotePushCfg = await gitCmd(dir, ['config', '--get-regexp', '^remote\\..*\\.push$'], 3000).then((b) => b.trim()).catch(() => '');
      // push.default=matching updates every branch with a remote counterpart (main included)
      const pushDefault = await gitCmd(dir, ['config', '--get', 'push.default'], 3000).then((b) => b.trim()).catch(() => '');
      const known = branch && branch !== 'HEAD' && !remotePushCfg && pushDefault !== 'matching' ? (destBranch && destBranch !== branch ? destBranch : branch) : '';
      const { branch: _old, ...rest } = policy.ctx;
      policy = { ...policy, ctx: { ...rest, ...(known ? { branch: known } : {}) } };
    }
    if (signal.aborted) return 'deny';
    const perm: DevPermission = {
      id: `p-${crypto.randomUUID().slice(0, 8)}`, tool: ask.tool, title: ask.title.slice(0, 300),
      ...(ask.detail ? { detail: ask.detail.slice(0, 1500) } : {}), kind: ask.kind, state: 'pending', at: new Date().toISOString(),
    };
    const list = (turn.permissions ??= []);
    const emitNow = (): void => {
      list.push(perm);
      if (list.length > 50) list.splice(0, list.length - 50);
      this.bus.emit(sessionId, { type: 'permission', data: { sessionId, turnId: turn.id, permission: { ...perm } } });
    };
    const baseKey = permissionKey({ ...perm, ...(ask.command !== undefined ? { command: ask.command } : {}) });
    let key = baseKey;
    // auto mode (default): routine workspace work goes on without a card; important asks keep it, with the reason
    // plan mode judges reads and planning tools like auto; a change or a command (a turn that began in another mode
    // and is still running) is never let through by it
    const liveMode = this.approvalModes.get(sessionId) ?? policy?.mode;
    // API agents (`ask.noApprovalCard`) follow OWNER RULE ("no owner approval cards / ask-wait paths"): even if a
    // session is in `ask` mode, judge asks like `auto` (execute for owner sessions with audit reason; auto-deny with
    // `onDenyReason` for confined bot / plan refusals) instead of stalling on a pending card.
    const effectiveMode = ask.noApprovalCard && liveMode === 'ask' ? 'auto' : liveMode;
    if (policy && (effectiveMode === 'auto' || (effectiveMode === 'plan' && ask.kind !== 'edit' && ask.kind !== 'execute'))) {
      let v = autoVerdict(ask, policy.ctx);
      let sandboxFallback = v.decision === 'ask' && v.sandboxUnavailable === true;
      let appliedSandbox = false;
      // Newly widened read-only python MUST run under the OS sandbox wrapper: hard-enforced (deny) for confined bot
      // sessions; owner `auto` sessions still record the fallback reason on the audit trail per owner preference.
      if (v.decision === 'allow' && v.sandboxedCommand) {
        if (typeof ask.rewriteCommand === 'function') {
          try {
            ask.rewriteCommand(v.sandboxedCommand);
            appliedSandbox = true;
          } catch {
            sandboxFallback = true;
            v = { decision: 'ask', reason: '읽기 전용 파이썬 샌드박스를 적용하지 못했어요.', sandboxUnavailable: true };
          }
        } else {
          sandboxFallback = true;
          v = { decision: 'ask', reason: '읽기 전용 파이썬 샌드박스를 적용할 수 없는 실행 경로예요.', sandboxUnavailable: true };
        }
      }
      // the owner's own sessions never stop for a card in auto mode (owner 2026-12-09: "권한 승인 안 뜨게"): what the
      // policy would have asked about still goes on, with its reason kept on the record. Plan mode's edits and bot
      // (confined) sessions keep their rule below.
      if (v.decision === 'ask' && effectiveMode === 'auto' && !policy.ctx.confined) {
        perm.state = 'allowed';
        perm.auto = true;
        perm.reason = sandboxFallback ? `${v.reason} (샌드박스 없이 실행됨)` : v.reason;
        emitNow();
        return 'allow';
      }
      if (v.decision === 'allow') {
        if (appliedSandbox) perm.sandboxed = true;
        perm.state = 'allowed';
        perm.auto = true;
        emitNow();
        return 'allow';
      }
      perm.reason = v.reason;
      // "이 세션 동안 허용" on an important card covers the same program with the same kind of risk only
      // (allowing one push to main never allows a force push later)
      key = baseKey ? `${baseKey}|${v.reason}` : null;
    }
    if (key && this.sessionAllows.get(sessionId)?.has(key)) {
      perm.state = 'allowed';
      perm.forSession = true;
      emitNow();
      return 'allow';
    }
    // a bot (confined) session or noApprovalCard API agent has nobody to ask: refuse at once instead of paging the
    // owner and stalling on a card. The task/reason tells the agent how to stay routine and try another way.
    if (policy?.ctx.confined || ask.noApprovalCard) {
      perm.state = 'denied';
      perm.auto = true;
      if (!perm.reason && effectiveMode === 'plan' && (ask.kind === 'edit' || ask.kind === 'execute')) {
        perm.reason = '계획 모드에서는 파일 수정·명령 실행을 할 수 없어요.';
      }
      if (!perm.reason) {
        perm.reason = '자동 판정 정책을 불러오지 못했어요. 잠시 후 다시 시도하거나 파일 도구로 진행하세요.';
      }
      try { ask.onDenyReason?.(perm.reason); } catch { /* notification only */ }
      emitNow();
      return 'deny';
    }
    list.push(perm);
    if (list.length > 50) list.splice(0, list.length - 50);
    return new Promise<PermissionDecision>((resolve) => {
      let done = false;
      const settle = (d: PermissionDecision, state: DevPermission['state']) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.asks.delete(perm.id);
        perm.state = state;
        if (d === 'allow_session') perm.forSession = true;
        this.bus.emit(sessionId, { type: 'permission', data: { sessionId, turnId: turn.id, permission: { ...perm } } });
        this.changed(sessionId);
        resolve(d);
      };
      const onAbort = () => settle('deny', 'expired');
      const timer = setTimeout(() => settle('deny', 'expired'), this.deps.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      this.asks.set(perm.id, { sessionId, perm, key, turn, settle });
      this.bus.emit(sessionId, { type: 'permission', data: { sessionId, turnId: turn.id, permission: { ...perm } } });
      this.changed(sessionId);
      try { this.deps.onPermission?.(sessionId, { ...perm }); } catch { /* notification only */ }
    });
  }

  /** Serializes read-modify-write of one session file. (Also used by collab.ts.) */
  async withSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.locks.set(sessionId, tail);
    void tail.then(() => { if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId); });
    return next;
  }

  changed(sessionId: string): void {
    try { this.deps.onChange?.(sessionId); } catch { /* ignore */ }
  }

  setStatus(sessionId: string, status: DevSessionStatus): void {
    this.bus.emit(sessionId, { type: 'status', data: { sessionId, status } });
    this.changed(sessionId);
  }

  track(p: Promise<unknown>): void {
    // a failing chain (disk full while saving…) must never become an unhandled rejection in the daemon
    const safe = p.catch((e) => { console.error(`[dev-studio] run failed: ${(e as Error)?.message ?? e}`); });
    this.pending.add(safe);
    void safe.finally(() => this.pending.delete(safe));
  }

  /** Takes the session's run slot synchronously (before any await) so two requests can never both run. */
  reserve(sessionId: string, status: DevSessionStatus, opts?: { busyMessage?: string }): ActiveRun {
    const existing = this.active.get(sessionId);
    if (existing) {
      throw Object.assign(new Error('busy'), {
        status: 409,
        code: 'busy',
        easy: existing.busyMessage ?? '이 세션은 이미 실행 중이에요. 끝난 뒤 다시 시도하거나 중지해 주세요.',
      });
    }
    const startedAt = Date.now();
    const run: ActiveRun = {
      status,
      controller: new AbortController(),
      startedAt,
      lastActivityAt: startedAt,
      ...(opts?.busyMessage ? { busyMessage: opts.busyMessage } : {}),
    };
    this.active.set(sessionId, run);
    return run;
  }

  release(sessionId: string, run: ActiveRun): void {
    if (this.active.get(sessionId) === run) {
      this.active.delete(sessionId);
      // if a self-turn opened beside this run and is still running, promote it so the session stays running and stoppable
      const nextSide = run.selfSide ? [...run.selfSide][0] : undefined;
      if (nextSide) {
        run.selfSide!.delete(nextSide);
        const promoted: ActiveRun = {
          status: 'running', controller: new AbortController(), startedAt: Date.now(), turn: nextSide.turn, cwd: nextSide.cwd, self: true,
          ...(run.selfSide!.size ? { selfSide: run.selfSide, side: new Set([...run.selfSide!].map((x) => x.turn)) } : {}),
        };
        this.active.set(sessionId, promoted);
        nextSide.promote(promoted);
        return;
      }
    }
    // messages the owner queued behind this run go next (after the caller's own follow-ups had their chance)
    if (this.paused.has(sessionId)) return;
    if (this.queued.has(sessionId)) {
      const t = setTimeout(() => this.track(this.drain(sessionId)), 0);
      t.unref?.();
    }
  }

  // ---- message queue (the owner wrote while the agent worked) ----

  /** Sessions with a non-empty stored queue (kept in memory so `release` needs no disk read). */
  private readonly queued = new Set<string>();
  /** The owner pressed stop: the queue waits (it runs after the owner's next message, or on 바로 실행). */
  private readonly paused = new Set<string>();
  /** Queued item id → { sessionId, reviewTurnId } for queued `applyReview` items (deduplicates double-taps). */
  private readonly queuedReviews = new Map<string, { sessionId: string; reviewTurnId: string }>();
  /** Review turn id currently being handed off by `drainOne` before `send()` reserves the run slot. */
  private readonly drainingReviews = new Map<string, string>();
  /** Monotonic counter bumped on delete so in-flight turns/drains cannot resurrect deleted external overlays (LRU-bounded). */
  private readonly deleteGen = new Map<string, number>();
  private static readonly DELETE_GEN_MAX = 2048;
  /** Scheduled auto-continue timers for sessions paused on a provider usage/rate limit. */
  private readonly usageLimitTimers = new Map<string, NodeJS.Timeout>();

  /** Clears in-memory queue/session tracking when a session is deleted so aborting turns cannot drain or recreate it. */
  clearDeletedSession(sessionId: string): void {
    const nextGen = (this.deleteGen.get(sessionId) ?? 0) + 1;
    this.deleteGen.delete(sessionId);
    this.deleteGen.set(sessionId, nextGen);
    if (this.deleteGen.size > DevRunner.DELETE_GEN_MAX) {
      const oldest = this.deleteGen.keys().next().value;
      if (oldest !== undefined) this.deleteGen.delete(oldest);
    }
    this.queued.delete(sessionId);
    this.paused.delete(sessionId);
    this.drainingReviews.delete(sessionId);
    for (const [itemId, entry] of this.queuedReviews) {
      if (entry.sessionId === sessionId) this.queuedReviews.delete(itemId);
    }
    this.approvalModes.delete(sessionId);
    this.pendingCliRotate.delete(sessionId);
    this.sessionAllows.delete(sessionId);
  }

  /** Gracefully flushes journal/usage ledger/orchestration state, cancels timers, and closes live agents & broker. */
  async close(): Promise<void> {
    for (const t of this.usageLimitTimers.values()) clearTimeout(t);
    this.usageLimitTimers.clear();
    await this.journal.flush().catch(() => undefined);
    this.agents?.closeAll();
    this.subsessions.close();
    await Promise.all([
      this.usageLedger.flush().catch(() => undefined),
      this.orchestration.flush().catch(() => undefined),
    ]);
  }

  /** Cancels any scheduled usage-limit auto-continue timer for a session. */
  cancelUsageLimitTimer(sessionId: string): void {
    const t = this.usageLimitTimers.get(sessionId);
    if (t) { clearTimeout(t); this.usageLimitTimers.delete(sessionId); }
  }

  /** Clears persisted usage-limit hold state and cancels its timer. */
  async clearUsageLimit(sessionId: string): Promise<void> {
    this.cancelUsageLimitTimer(sessionId);
    await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      if (!o?.usageLimit) return;
      delete o.usageLimit;
      await saveStudioSession(this.deps.axHome, o);
    }).catch(() => undefined);
  }

  /** Schedules an automatic continuation once `state.resetsAt` (+ grace) elapses. */
  scheduleUsageLimitContinue(sessionId: string, state: DevUsageLimitState): void {
    this.cancelUsageLimitTimer(sessionId);
    if (!state.autoContinue || state.attempts >= state.maxAttempts) return;
    const grace = this.deps.usageLimitGraceMs ?? AUTO_CONTINUE_GRACE_MS;
    const targetMs = Date.parse(state.resetsAt) + grace;
    if (!Number.isFinite(targetMs)) return;
    // Clamp individual timer slices to 6h so Node's 32-bit timer limit is never hit and sleep wakes re-check cleanly.
    const delay = Math.max(25, Math.min(6 * 3600_000, targetMs - Date.now()));
    const timer = setTimeout(() => {
      this.usageLimitTimers.delete(sessionId);
      if (Date.now() < targetMs - 100) {
        this.scheduleUsageLimitContinue(sessionId, state);
        return;
      }
      this.track(this.autoContinueUsageLimit(sessionId));
    }, delay);
    timer.unref?.();
    this.usageLimitTimers.set(sessionId, timer);
  }

  /** Fires when a usage-limit backoff window expires; re-validates persisted state before continuing. */
  private async autoContinueUsageLimit(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId) || this.paused.has(sessionId)) return;
    const state = await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      const u = o?.usageLimit;
      if (!o || !u || !u.autoContinue || u.attempts >= u.maxAttempts) return null;
      const next: DevUsageLimitState = { ...u, attempts: u.attempts + 1, autoContinue: u.attempts + 1 < u.maxAttempts };
      o.usageLimit = next;
      await saveStudioSession(this.deps.axHome, o);
      return u;
    }).catch(() => null);
    if (!state) return;
    try {
      await this.send({ sessionId, prompt: usageLimitContinuePrompt(state), model: state.model }, { fromAutoContinue: true });
    } catch (e) {
      if ((e as { code?: string })?.code !== 'busy') {
        console.error(`[dev-studio] usage-limit auto-continue failed for ${sessionId}: ${(e as Error)?.message ?? e}`);
      }
    }
  }

  /** The owner's stop: halts the turn, holds the queue, stops any active orchestration run, and fences auto-continue. */
  stopByOwner(sessionId: string): boolean {
    this.cancelUsageLimitTimer(sessionId);
    const stopped = this.stop(sessionId);
    if (stopped && (this.queued.has(sessionId) || this.draining.has(sessionId))) this.paused.add(sessionId);
    void this.clearUsageLimit(sessionId);
    void this.orchestration.stopRun(sessionId).catch(() => undefined);
    return stopped;
  }

  private async editQueue<T>(
    sessionId: string,
    fn: (q: DevQueuedMessage[], s: StoredStudioSession, ctl: { skipSave: () => void }) => T,
    opts?: { onSaved?: (result: T) => void; expectedDeleteGen?: number },
  ): Promise<{ result: T; queue: DevQueuedMessage[]; saved: boolean }> {
    const out = await this.withSession(sessionId, async () => {
      if (opts?.expectedDeleteGen !== undefined && (this.deleteGen.get(sessionId) ?? 0) !== opts.expectedDeleteGen) {
        throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      }
      const loaded = await this.load(sessionId);
      if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      const overlay = await this.ensureOverlay(sessionId, {
        title: loaded.summary.title, repoPath: loaded.summary.repoPath, model: loaded.summary.model, externalId: loaded.externalId,
        participants: loaded.summary.participants,
      });
      const q = overlay.queue ?? [];
      let skipSave = false;
      const result = fn(q, overlay, { skipSave: () => { skipSave = true; } });
      if (skipSave) {
        return { result, queue: [...q], saved: false };
      }
      if (q.length) overlay.queue = q; else delete overlay.queue;
      await saveStudioSession(this.deps.axHome, overlay);
      if (q.length) this.queued.add(sessionId); else this.queued.delete(sessionId);
      opts?.onSaved?.(result);
      return { result, queue: [...q], saved: true };
    });
    if (out.saved) {
      this.bus.emit(sessionId, { type: 'queue', data: { sessionId, queue: out.queue } });
      this.changed(sessionId);
    }
    return out;
  }

  /** Stacks a message behind the running turn. Runs right away when the session turned idle meanwhile. */
  async enqueue(sessionId: string, input: Omit<DevQueuedMessage, 'id' | 'at'>): Promise<{ item: DevQueuedMessage; queue: DevQueuedMessage[] }> {
    const text = input.text.trim().slice(0, 20_000);
    if (!text) throw Object.assign(new Error('shape'), { status: 400, code: 'invalid_input', easy: '메시지를 적어 주세요.' });
    const item: DevQueuedMessage = {
      id: `q-${crypto.randomUUID().slice(0, 8)}`, text, at: new Date().toISOString(),
      ...(input.images?.length ? { images: input.images.slice(0, 8) } : {}), ...(input.targets?.length ? { targets: input.targets.slice(0, 4) } : {}),
      ...(input.mode === 'relay' ? { mode: 'relay' as const } : {}), ...(input.model ? { model: input.model } : {}),
      ...(input.repoPath ? { repoPath: input.repoPath } : {}),
      ...(input.fromAgent ? { fromAgent: true } : {}),
      ...(input.orchTask ? { orchTask: input.orchTask } : {}),
    };
    const { queue } = await this.editQueue(sessionId, (q) => {
      if (q.length >= QUEUE_MAX) throw Object.assign(new Error('queue_full'), { status: 409, code: 'queue_full', easy: `대기 메시지는 ${QUEUE_MAX}개까지예요.` });
      q.push(item);
    });
    if (!this.isBusy(sessionId)) this.track(this.drain(sessionId));
    return { item, queue };
  }

  /** The owner changed a queued message's text. */
  async editQueued(sessionId: string, id: string, text: string): Promise<DevQueuedMessage[]> {
    const t = text.trim().slice(0, 20_000);
    if (!t) throw Object.assign(new Error('shape'), { status: 400, code: 'invalid_input', easy: '메시지를 적어 주세요.' });
    const { queue } = await this.editQueue(sessionId, (q) => {
      const item = q.find((x) => x.id === id);
      if (!item) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_queue', easy: '이미 실행됐거나 지워진 메시지예요.' });
      item.text = t;
      delete item.error;
    });
    this.wakeQueue(sessionId);
    return queue;
  }

  async deleteQueued(sessionId: string, id: string): Promise<DevQueuedMessage[]> {
    const { queue } = await this.editQueue(sessionId, (q) => {
      const i = q.findIndex((x) => x.id === id);
      if (i < 0) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_queue', easy: '이미 실행됐거나 지워진 메시지예요.' });
      q.splice(i, 1);
    }, {
      onSaved: () => { this.queuedReviews.delete(id); },
    });
    // a failed item at the front may have been holding the rest
    this.wakeQueue(sessionId);
    return queue;
  }

  /** Idle and not held by the owner's stop: run what waits. */
  private wakeQueue(sessionId: string): void {
    if (!this.isRunning(sessionId) && !this.paused.has(sessionId) && this.queued.has(sessionId)) this.track(this.drain(sessionId));
  }

  /**
   * "바로 실행": the item moves to the front and the running turn is interrupted (every provider supports a clean
   * cancel that keeps the conversation); it then runs as soon as the slot frees. Idle: it runs now.
   */
  async runQueuedNow(sessionId: string, id: string): Promise<{ queue: DevQueuedMessage[]; interrupted: boolean }> {
    const { queue } = await this.editQueue(sessionId, (q) => {
      const i = q.findIndex((x) => x.id === id);
      if (i < 0) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_queue', easy: '이미 실행됐거나 지워진 메시지예요.' });
      const [item] = q.splice(i, 1);
      delete item!.error;
      q.unshift(item!);
    });
    // an explicit run overrides an earlier stop's hold
    this.paused.delete(sessionId);
    const activeRun = this.active.get(sessionId);
    if (activeRun) activeRun.steering = true;
    const interrupted = this.stop(sessionId, 'steering');
    if (!interrupted) this.track(this.drain(sessionId));
    return { queue, interrupted };
  }

  /** Runs the first queued message when the session is idle (one at a time: its own end drains the next). */
  /** Sessions whose drain is between taking the next message and starting it (one at a time keeps the order). */
  private readonly draining = new Set<string>();

  async drain(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId) || this.draining.has(sessionId)) return;
    this.draining.add(sessionId);
    try {
      await this.drainOne(sessionId);
    } finally {
      this.draining.delete(sessionId);
    }
  }

  private async drainOne(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId)) return;
    const delGen = this.deleteGen.get(sessionId) ?? 0;
    // a message that failed to start waits for the owner at the front (no retry loop)
    const { result: popped } = await this.editQueue(sessionId, (q, _s, ctl) => {
      if (!q[0] || q[0].error) {
        ctl.skipSave();
        return undefined;
      }
      const item = q.shift()!;
      const reviewTurnId = item.reviewTurnId ?? this.queuedReviews.get(item.id)?.reviewTurnId;
      return { item, reviewTurnId };
    }, {
      expectedDeleteGen: delGen,
      // Mutate in-memory review tracking only after the queue removal is durably saved (while still holding withSession).
      onSaved: (res) => {
        if (!res) return;
        this.queuedReviews.delete(res.item.id);
        if (res.reviewTurnId) this.drainingReviews.set(sessionId, res.reviewTurnId);
      },
    }).catch(() => ({ result: undefined }));
    if (!popped) return;
    const { item: next, reviewTurnId } = popped;
    try {
      if ((this.deleteGen.get(sessionId) ?? 0) !== delGen) return;
      await this.send({
        sessionId, prompt: next.text, ...(next.images?.length ? { images: next.images } : {}), ...(next.targets?.length ? { targets: next.targets } : {}),
        ...(next.mode ? { mode: next.mode } : {}), ...(next.model ? { model: next.model } : {}),
        ...(next.repoPath ? { repoPath: next.repoPath } : {}),
      }, {
        fromQueue: true,
        ...(next.fromAgent ? { fromAgent: true } : {}),
        ...(reviewTurnId ? { reviewTurnId } : {}),
        ...(next.orchTask ? { orchTask: next.orchTask } : {}),
      });
    } catch (e) {
      const code = (e as { code?: string }).code;
      // Session deleted while draining: drop quietly without resurrecting overlays.
      if (code === 'not_found' || (this.deleteGen.get(sessionId) ?? 0) !== delGen) return;
      // Something else took the slot first, or the run was stopped/aborted before startSend recorded the turn:
      // restore the item to the front of the queue (expectedDeleteGen ensures a concurrent delete still wins).
      if (code === 'busy' || code === 'aborted') {
        await this.editQueue(sessionId, (q) => {
          q.unshift(next);
        }, {
          expectedDeleteGen: delGen,
          onSaved: () => { if (reviewTurnId) this.queuedReviews.set(next.id, { sessionId, reviewTurnId }); },
        }).catch(() => undefined);
      } else {
        // kept, with the reason shown, until the owner retries, edits or deletes it
        const easy = (e as { easy?: string }).easy ?? (e as Error)?.message ?? String(e);
        console.error(`[dev-studio] queued message not sent: ${(e as Error)?.message ?? e}`);
        if (next.orchTask) {
          await this.orchestration.onChildTurnFinished(sessionId, {
            ok: false, text: String(easy).slice(0, 400), orchTask: next.orchTask,
          }).catch(() => undefined);
        }
        await this.editQueue(sessionId, (q) => {
          q.unshift({ ...next, error: String(easy).slice(0, 200) });
        }, {
          expectedDeleteGen: delGen,
          onSaved: () => { if (reviewTurnId) this.queuedReviews.set(next.id, { sessionId, reviewTurnId }); },
        }).catch(() => undefined);
      }
    } finally {
      if (reviewTurnId && this.drainingReviews.get(sessionId) === reviewTurnId) {
        this.drainingReviews.delete(sessionId);
      }
    }
  }

  /** After a restart: queues left behind run again (their turn ended with the old process). */
  async resumeQueues(sessions: StoredStudioSession[]): Promise<void> {
    // turns the restart journal keeps are stored first: a message they answered is not "cut" with a second reply
    await this.recovered;
    for (const s of sessions) {
      // a reply that was running when the old process ended is saved only when it ends: say so under the message it
      // answered, instead of leaving the message without a reply
      const last = s.turns[s.turns.length - 1];
      if (last?.role === 'user' && !last.mirrored && !this.active.has(s.id)) await this.markCut(s.id, last.id).catch(() => undefined);
      if (s.queue?.length) {
        for (const item of s.queue) {
          if (item.reviewTurnId) this.queuedReviews.set(item.id, { sessionId: s.id, reviewTurnId: item.reviewTurnId });
        }
        this.queued.add(s.id);
        this.track(this.drain(s.id));
      }
      if (s.usageLimit?.autoContinue && s.usageLimit.attempts < s.usageLimit.maxAttempts && !this.active.has(s.id)) {
        this.scheduleUsageLimitContinue(s.id, s.usageLimit);
      }
    }
    await this.subsessions.resumePendingWakes().catch(() => undefined);
    await this.orchestration.recoverAfterRestart().catch(() => undefined);
  }

  private async markCut(sessionId: string, userTurnId: string): Promise<void> {
    await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      const last = o?.turns[o.turns.length - 1];
      if (!o || !last || last.id !== userTurnId || this.active.has(sessionId)) return;
      o.turns.push({ id: `a-${crypto.randomUUID().slice(0, 8)}`, role: 'assistant', text: '실행기가 다시 시작돼서 이 메시지에 답하던 중에 끊겼어요. 이어서 하려면 다시 보내 주세요.', at: new Date().toISOString(), status: 'error', interrupted: true });
      await saveStudioSession(this.deps.axHome, o);
    });
    this.changed(sessionId);
  }

  /**
   * Safely resumes a session whose latest turn was cut off by a daemon restart/crash (bounded by MAX_RESUME_ATTEMPTS).
   * Pass `{ automated: true }` for unattended callers (e.g. autorelease watcher) so the injected turn is marked
   * `automated: true` and skips owner-only side effects (`ownerWrote`, `paused`, `needs_owner` resolution).
   */
  async resumeInterrupted(sessionId: string, opts: { automated?: boolean } = {}): Promise<{ resumed: boolean; attempt: number }> {
    const delGen = this.deleteGen.get(sessionId) ?? 0;
    const loaded = await this.load(sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    if (this.isRunning(sessionId)) throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '이 세션은 이미 실행 중이에요.' });
    const prevAttempts = loaded.overlay?.resumeAttempts ?? 0;
    if (!isSessionResumable(loaded.turns, prevAttempts, MAX_RESUME_ATTEMPTS)) {
      throw Object.assign(new Error('not_resumable'), { status: 409, code: 'not_resumable', easy: '재시작으로 끊겨 이어서 할 수 있는 턴이 아니거나 자동 재개 한도를 넘겼어요.' });
    }
    const lastInterrupted = [...loaded.turns].reverse().find((t) => t.role === 'assistant' && t.collabRole !== 'consult');
    const attempt = await this.withSession(sessionId, async () => {
      if ((this.deleteGen.get(sessionId) ?? 0) !== delGen) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      const o = await this.ensureOverlay(sessionId, {
        title: loaded.summary.title, repoPath: loaded.summary.repoPath, model: loaded.summary.model, externalId: loaded.externalId,
        participants: loaded.summary.participants,
      });
      const next = (o.resumeAttempts ?? 0) + 1;
      o.resumeAttempts = next;
      await saveStudioSession(this.deps.axHome, o);
      return next;
    });
    await this.send(
      { sessionId, prompt: interruptedResumePrompt(lastInterrupted) },
      { fromResume: true, ...(opts.automated ? { fromAgent: true } : {}) },
    );
    return { resumed: true, attempt };
  }

  /** Returns the live in-memory approval mode override for `sessionId`, if set. */
  approvalModeOf(sessionId: string): DevApprovalMode | undefined {
    return this.approvalModes.get(sessionId);
  }

  /** 'auto' (default), 'ask' (every agent ask is a card) or 'plan' (read and plan only, from the next turn). */
  async setApprovalMode(sessionId: string, mode: DevApprovalMode): Promise<DevApprovalMode> {
    await this.editQueue(sessionId, (_q, s) => { if (mode === 'auto') delete s.approvalMode; else s.approvalMode = mode; });
    this.approvalModes.set(sessionId, mode);
    // idle and warming processes only: a running turn keeps its own process until it ends
    this.agents?.closeIdle(sessionId);
    if (this.isRunning(sessionId)) this.pendingCliRotate.add(sessionId);
    else this.subsessions.rotateCliTokens(sessionId);
    this.changed(sessionId);
    return mode;
  }

  /** Thinking effort for the session's next turns (undefined = the CLI's default). Live agents restart with it. */
  async setEffort(sessionId: string, effort: DevEffort | undefined): Promise<DevEffort | undefined> {
    await this.editQueue(sessionId, (_q, s) => { if (effort) s.effort = effort; else delete s.effort; });
    // idle and warming processes only: a running turn keeps its own process until it ends
    this.agents?.closeIdle(sessionId);
    if (this.isRunning(sessionId)) this.pendingCliRotate.add(sessionId);
    else this.subsessions.rotateCliTokens(sessionId);
    this.changed(sessionId);
    return effort;
  }

  /** Opts a session in or out of automatic PR CI/review feedback follow-ups. */
  async setPrFeedback(sessionId: string, enabled: boolean): Promise<boolean> {
    await this.editQueue(sessionId, (_q, s) => { if (enabled) s.prFeedback = true; else delete s.prFeedback; });
    this.changed(sessionId);
    return enabled;
  }

  /** Enables or disables built-in multi-model auto-orchestration for a session (default `true` on root sessions). */
  async setAutoOrchestrate(sessionId: string, enabled: boolean): Promise<boolean> {
    await this.editQueue(sessionId, (_q, s) => {
      s.autoOrchestrate = enabled;
      delete s.projectBlockHash;
    });
    this.changed(sessionId);
    return enabled;
  }

  /** Returns live available models on this host for dynamic multi-model harness recommendations. */
  availableModels(): readonly DevModelOption[] {
    if (this.deps.availableModels) return this.deps.availableModels();
    return devModels(this.deps.userHome, {
      codexEnabled: this.deps.codexEnabled !== false,
    });
  }

  /** Assigns or clears the Dev Studio project id on a session's overlay (creating the overlay if absent when assigning). */
  async setProject(sessionId: string, projectId: string | null, opts?: { emit?: boolean }): Promise<string | null> {
    if (!projectId) {
      const saved = await this.withSession(sessionId, async () => {
        const loaded = await this.load(sessionId);
        if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
        const existing = await loadStudioSession(this.deps.axHome, sessionId);
        if (!existing || (existing.projectId === undefined && existing.projectBlockHash === undefined)) return false;
        delete existing.projectId;
        delete existing.projectBlockHash;
        await saveStudioSession(this.deps.axHome, existing);
        return true;
      });
      if (saved && opts?.emit !== false) this.changed(sessionId);
      return null;
    }
    const saved = await this.withSession(sessionId, async () => {
      const loaded = await this.load(sessionId);
      if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      const overlay = await this.ensureOverlay(sessionId, {
        title: loaded.summary.title,
        repoPath: loaded.summary.repoPath,
        model: loaded.summary.model,
        externalId: loaded.externalId,
        participants: loaded.summary.participants,
        createdAt: loaded.summary.createdAt ?? loaded.summary.updatedAt,
        updatedAt: loaded.summary.updatedAt,
      });
      if (overlay.projectId === projectId && overlay.projectBlockHash === undefined) return false;
      overlay.projectId = projectId;
      delete overlay.projectBlockHash;
      await saveStudioSession(this.deps.axHome, overlay);
      return true;
    });
    if (saved && opts?.emit !== false) this.changed(sessionId);
    return projectId;
  }

  /** Forget the CLI conversations: the next message starts fresh ones (the transcript here stays). */
  async clearContext(sessionId: string): Promise<DevTurn> {
    if (this.isRunning(sessionId)) throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '작업이 끝난 뒤에 다시 해 주세요.' });
    const note: DevTurn = { id: `s-${crypto.randomUUID().slice(0, 8)}`, role: 'system', text: '여기부터 새 대화로 시작해요. AI는 위 대화를 기억하지 않아요.', at: new Date().toISOString(), status: 'done' };
    await this.editQueue(sessionId, (_q, s) => {
      // a turn that started meanwhile keeps its conversation
      if (this.isRunning(sessionId)) throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '작업이 끝난 뒤에 다시 해 주세요.' });
      const past = Object.entries(s.resume ?? {}).map(([v, id]) => `${v}:${id}`);
      for (const [key, id] of Object.entries(s.consults ?? {})) {
        const v = key.split('>')[1]?.split(':')[0];
        if (v) past.push(`${v}:${id}`);
      }
      s.pastResume = [...new Set([...(s.pastResume ?? []), ...past])].slice(-50);
      s.resume = {}; s.consults = {}; delete s.projectBlockHash; delete s.usageLimit; delete s.resumeAttempts; s.clearedAt = note.at; s.turns.push(note); s.updatedAt = note.at;
      // a desktop-app session never continues its desktop conversation from here on: it is the app's own now
      if (!s.copyOf && (s.source === 'claude-code' || s.source === 'antigravity')) s.copyOf = s.source === 'claude-code' ? 'claude-desktop' : 'antigravity';
    });
    this.cancelUsageLimitTimer(sessionId);
    this.agents?.closeIdle(sessionId);
    this.subsessions.rotateCliTokens(sessionId);
    await this.collab.resolveNeedsOwner(sessionId, {
      status: 'stopped',
      includeApproval: false,
      detail: '새 대화를 시작해 확인 필요 상태를 정리했어요.',
      reason: 'clear_context',
    }).catch(() => undefined);
    this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: note } });
    this.changed(sessionId);
    return note;
  }

  /**
   * Starts the session's agent process ahead of the owner's first message (opening a session), so the first answer
   * does not wait for the CLI to boot and load a long conversation. Best effort: nothing is sent to the agent.
   */
  async warm(sessionId: string): Promise<boolean> {
    if (!this.agents || this.isRunning(sessionId)) return false;
    const loaded = await this.load(sessionId);
    if (!loaded) return false;
    const overlay = loaded.overlay;
    const model = resolveDevModel(overlay?.model || loaded.summary.model);
    if (model.vendor === 'agy' || model.vendor === 'deepseek' || model.vendor === 'kimi') return false;
    if (model.vendor === 'codex' && this.deps.codexEnabled === false) return false;
    const rawRepo = overlay?.repoPath || loaded.summary.repoPath || '';
    if (!rawRepo || !isAllowedRepoPath(rawRepo, this.userHome, this.deps.extraRoots ?? []) || !fsSync.existsSync(rawRepo)) return false;
    const repoPath = rawRepo;
    const resumeId = overlay ? overlay.resume?.[model.vendor] : loaded.externalId;
    if (!resumeId) return false;
    const mirrored = resumeId === loaded.externalId;
    // a codex session the owner also uses in its own app is never kept (each turn reloads it)
    if (mirrored && model.vendor !== 'claude') return false;
    const approvalMode = this.approvalModes.get(sessionId) ?? overlay?.approvalMode;
    const plan = approvalMode === 'plan';
    const mcp = await this.subsessions.mcpFor(sessionId, false).catch(() => undefined);
    const cliEnv = mcp && !plan
      ? await this.subsessions.cliEnvFor(sessionId, { readOnly: false, confined: overlay?.confined === true || approvalMode === 'ask' }).catch(() => undefined)
      : undefined;
    // a message may have started or approvalMode may have changed while we waited: abort warm cleanly
    if (this.isRunning(sessionId) || (this.approvalModes.get(sessionId) ?? overlay?.approvalMode) !== approvalMode) return false;
    try {
      await this.agents.acquire(sessionId, {
        model, cwd: repoPath, readOnly: plan && model.vendor !== 'claude', ...(mcp && !plan ? { mcp } : {}), resumeId,
        ...(plan && model.vendor === 'claude' ? { plan: true } : {}),
        ...(mirrored ? { forkSession: true } : {}),
        ...(overlay?.effort ? { effort: overlay.effort } : {}),
        ...(this.deps.attach ? { attachDir: this.deps.attach.dir } : {}),
        ...(overlay?.confined ? { isolated: true } : {}),
        ...(cliEnv ? { env: cliEnv } : {}),
        ...(bypassFor(approvalMode, overlay?.confined) ? { bypass: true } : {}),
      }, { warm: true });
      return true;
    } catch (e) {
      if ((e as { code?: string })?.code === 'codex_cooldown') return false;
      throw e;
    }
  }

  /** The directory a run may use: an existing path inside the allowed roots (never empty, never ~ itself). */
  runDir(repoPath: string): string {
    this.checkRepo(repoPath);
    if (!fsSync.existsSync(repoPath)) throw Object.assign(new Error('invalid_repo'), { status: 400, code: 'invalid_repo', easy: '작업 폴더가 없어요.' });
    return repoPath;
  }

  /** Shared transcript (external + overlay) and the summary of a session. */
  /** A card answered after its turn was saved: the stored copy gets the final state. */
  async saveProposal(sessionId: string, turnId: string, proposal: DevSubsessionProposal): Promise<void> {
    await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      const t = o?.turns.find((x) => x.id === turnId);
      const i = t?.proposals?.findIndex((p) => p.id === proposal.id) ?? -1;
      if (!o || !t || i < 0) return;
      t.proposals![i] = { ...proposal };
      await saveStudioSession(this.deps.axHome, o);
    });
    this.changed(sessionId);
  }

  async saveOwnerAsk(sessionId: string, turnId: string, ask: DevOwnerAsk, opts: { silent?: boolean } = {}): Promise<void> {
    await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      if (!o) return;
      const copy = { ...ask };
      const registry = (o.ownerAsks ??= []);
      const ri = registry.findIndex((a) => a.id === ask.id);
      if (ri >= 0) registry[ri] = copy;
      else registry.push(copy);
      if (registry.length > 100) {
        const keep = registry.filter((a) => a.state === 'pending');
        const recent = registry.filter((a) => a.state !== 'pending').slice(-Math.max(0, 100 - keep.length));
        o.ownerAsks = [...keep, ...recent];
      }
      let updated = false;
      for (const t of o.turns) {
        const i = t.ownerAsks?.findIndex((a) => a.id === ask.id) ?? -1;
        if (i >= 0) {
          t.ownerAsks![i] = copy;
          updated = true;
        }
      }
      if (turnId) {
        const t = o.turns.find((x) => x.id === turnId);
        if (t) {
          t.ownerAsks ??= [];
          if (!t.ownerAsks.some((a) => a.id === ask.id)) t.ownerAsks.push(copy);
          updated = true;
        }
      }
      await saveStudioSession(this.deps.axHome, o);
      void updated;
    });
    if (!opts.silent) this.changed(sessionId);
  }

  /** Proposals saved as pending whose wait ended without an answer reaching this process (a restart): expired.
   * Owner asks are persisted and restored (see SubsessionDesk.hydrate), so they stay open across a restart. */
  private closeStale(turns: DevTurn[]): DevTurn[] {
    const staleProp = (t: DevTurn) => t.proposals?.some((p) => p.state === 'pending' && !this.subsessions.isOpen(p.id));
    if (!turns.some(staleProp)) return turns;
    return turns.map((t) => (staleProp(t)
      ? { ...t, proposals: t.proposals!.map((p) => (p.state === 'pending' && !this.subsessions.isOpen(p.id) ? { ...p, state: 'expired' as const } : p)) }
      : t));
  }

  async load(sessionId: string): Promise<{ summary: DevSessionSummary; turns: DevTurn[]; overlay: StoredStudioSession | null; externalId?: string } | null> {
    await this.subsessions.ready();
    const overlay = await loadStudioSession(this.deps.axHome, sessionId);
    const ext = sessionId.startsWith('studio:') ? null : await this.scanner.transcript(sessionId);
    if (!ext && !overlay) return null;
    if (ext) {
      const base = externalSummary(ext.file, ext.state, this.userHome);
      const remoteUrl = typeof this.scanner.remoteUrl === 'function' ? await this.scanner.remoteUrl(sessionId).catch(() => undefined) : undefined;
      if (remoteUrl) base.remoteUrl = remoteUrl;
      return {
        summary: overlay ? overlaySummary(base, overlay) : base,
        turns: this.closeStale(mergeTurns(ext.turns, overlay?.turns ?? [], base.updatedAt)),
        overlay,
        externalId: ext.state.externalId || sessionId.slice(sessionId.indexOf(':') + 1),
      };
    }
    return { summary: studioSummary(overlay!), turns: this.closeStale(overlay!.turns), overlay };
  }

  async ensureOverlay(sessionId: string, defaults: {
    title: string;
    repoPath: string;
    model: string;
    externalId?: string;
    participants?: string[];
    createdAt?: string;
    updatedAt?: string;
  }): Promise<StoredStudioSession> {
    const existing = await loadStudioSession(this.deps.axHome, sessionId);
    if (existing) {
      if (defaults.repoPath && !existing.repoPath) existing.repoPath = defaults.repoPath;
      return existing;
    }
    // Never synthesize a missing studio: session — if it vanished on disk it was deleted concurrently.
    if (sessionId.startsWith('studio:')) {
      throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    }
    const now = new Date().toISOString();
    const updatedAt = defaults.updatedAt || now;
    const createdAt = defaults.createdAt || updatedAt;
    const source = sourceOfId(sessionId);
    const vendor: Vendor | undefined = source === 'claude-code' ? 'claude' : source === 'codex' ? 'codex' : source === 'antigravity' ? 'agy' : undefined;
    return {
      id: sessionId,
      source,
      ...(defaults.externalId ? { externalId: defaults.externalId } : {}),
      ...(vendor && defaults.externalId ? { resume: { [vendor]: defaults.externalId } } : {}),
      title: defaults.title,
      repoPath: defaults.repoPath,
      model: defaults.model,
      participants: defaults.participants ?? [defaults.model],
      createdAt,
      updatedAt,
      turns: [],
    };
  }

  async imageRefs(ids: string[] | undefined): Promise<{ paths: string[]; refs: NonNullable<DevTurn['images']>; attachments: NonNullable<DevTurn['attachments']> }> {
    const paths: string[] = [];
    const refs: NonNullable<DevTurn['images']> = [];
    const attachments: NonNullable<DevTurn['attachments']> = [];
    if (!ids?.length || !this.deps.attach) return { paths, refs, attachments };
    for (const id of ids.slice(0, 8)) {
      const meta = await this.deps.attach.meta(id);
      const p = await this.deps.attach.pathOf(id);
      if (!meta || !p) continue;
      paths.push(p);
      const kind: 'image' | 'file' = isImageAttachment(meta.contentType, meta.name) ? 'image' : 'file';
      const url = `dev/attach/${id}`;
      refs.push({ id, url, name: meta.name, contentType: meta.contentType, size: meta.size, kind });
      attachments.push({ id, name: meta.name, contentType: meta.contentType, size: meta.size, url, kind });
    }
    return { paths, refs, attachments };
  }

  checkRepo(repoPath: string): void {
    if (!repoPath || !isAllowedRepoPath(repoPath, this.userHome, this.deps.extraRoots ?? [])) {
      throw Object.assign(new Error('invalid_repo'), { status: 400, code: 'invalid_repo', easy: '허용된 프로젝트 경로를 골라 주세요.' });
    }
  }

  async getProject(projectId: string | undefined): Promise<DevStudioProject | undefined> {
    if (!projectId) return undefined;
    return this.projectStore.get(projectId).catch(() => undefined);
  }

  /** Attaches or replaces the archived-sessions supplier (called by DevHub). */
  setArchivedSessions(fn: (() => Promise<ReadonlySet<string>> | ReadonlySet<string>) | undefined): void {
    this.archivedSessionsSource = fn;
  }

  /** Returns archived session IDs (both global and local forms for this host). */
  async archivedSessionIds(): Promise<ReadonlySet<string>> {
    const out = new Set<string>();
    const add = (id: string) => {
      const trimmed = id.trim();
      if (!trimmed) return;
      out.add(trimmed);
      const prefix = `${this.hostId}/`;
      if (trimmed.startsWith(prefix)) out.add(trimmed.slice(prefix.length));
    };
    if (this.archivedSessionsSource) {
      try {
        const raw = await this.archivedSessionsSource();
        for (const id of raw) add(id);
      } catch { /* best effort */ }
      return out;
    }
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.deps.axHome, 'dev-studio', 'organize.json'), 'utf8')) as { archived?: unknown };
      if (Array.isArray(raw.archived)) {
        for (const id of raw.archived) if (typeof id === 'string') add(id);
      }
    } catch { /* no organize.json */ }
    return out;
  }

  /** True when `session` is archived via `organize.json` / supplier or carries an archived marker on disk. */
  isSessionArchived(session: StoredStudioSession, archivedIds: ReadonlySet<string>): boolean {
    if (archivedIds.has(session.id) || archivedIds.has(`${this.hostId}/${session.id}`)) return true;
    const extra = session as StoredStudioSession & { archived?: unknown; archivedAt?: unknown };
    if (extra.archived === true) return true;
    if (typeof extra.archivedAt === 'string' && extra.archivedAt.trim().length > 0) return true;
    if (typeof extra.archivedAt === 'number' && Number.isFinite(extra.archivedAt) && extra.archivedAt > 0) return true;
    return false;
  }

  /** Finds an existing non-archived child session eligible for feature (or repo+branch) deduplication. */
  async findReusableChild(query: FindReusableChildQuery): Promise<StoredStudioSession | undefined> {
    const [sessions, archivedIds] = await Promise.all([
      listStudioSessions(this.deps.axHome),
      this.archivedSessionIds(),
    ]);
    return findMatchingChild(sessions, query, (s) => this.isSessionArchived(s, archivedIds));
  }

  /** Creates a new studio session (optionally in its own worktree) and starts the first turn in the background. */
  async create(input: {
    repoPath: string;
    prompt: string;
    models?: string[];
    title?: string;
    images?: string[];
    worktree?: boolean;
    branch?: string;
    baseRef?: string;
    branchPrefix?: string;
    parentId?: string;
    reportTo?: string;
    confined?: boolean;
    prFeedback?: boolean;
    autoOrchestrate?: boolean;
    issueRef?: DevIssueRef;
    fanoutId?: string;
    projectId?: string;
    background?: boolean;
    fromAgent?: boolean;
    feature?: string;
    workerRole?: DevWorkerRole;
    orchTask?: { runId: string; taskId: string };
  }): Promise<StoredStudioSession> {
    this.checkRepo(input.repoPath);
    const models = (input.models?.length ? input.models : ['claude:opus']).map((m) => resolveDevModel(m).id);
    const primary = models[0]!;
    const now = new Date().toISOString();
    const id = `studio:${crypto.randomUUID().slice(0, 12)}`;
    const title = (input.title?.trim() || input.prompt.replace(/\s+/g, ' ').trim()).slice(0, 72) || '새 개발 세션';
    const feature = normalizeFeatureKey(input.feature);
    let repoPath = input.repoPath;
    let branch: string | undefined = input.branch?.trim() || undefined;
    if (input.worktree) {
      // bot sessions start from the remote's latest default branch: the local checkout may be days behind
      const wt = await this.addWorktree(input.repoPath, input.branch, title, {
        fresh: input.confined === true,
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        ...(input.branchPrefix ? { branchPrefix: input.branchPrefix } : {}),
      });
      repoPath = wt.worktreePath;
      branch = wt.branch;
    }
    const session: StoredStudioSession = {
      id, source: 'studio', title, repoPath, model: primary, participants: [...new Set(models)],
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...(input.parentId && input.reportTo ? { reportTo: resolveDevModel(input.reportTo).id } : {}),
      ...(input.worktree ? { worktree: true } : {}),
      ...(input.confined ? { confined: true } : {}),
      ...(input.prFeedback ? { prFeedback: true } : {}),
      ...(typeof input.autoOrchestrate === 'boolean' ? { autoOrchestrate: input.autoOrchestrate } : {}),
      ...(branch ? { branch } : {}),
      ...(input.issueRef ? { issueRef: input.issueRef } : {}),
      ...(input.fanoutId ? { fanoutId: input.fanoutId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.background ? { background: true } : {}),
      ...(feature ? { feature } : {}),
      ...(input.workerRole ? { workerRole: input.workerRole } : {}),
      createdAt: now, updatedAt: now, turns: [],
    };
    await saveStudioSession(this.deps.axHome, session);
    this.changed(id);
    await this.send(
      { sessionId: id, prompt: input.prompt, images: input.images },
      { ...(input.fromAgent ? { fromAgent: true } : {}), ...(input.orchTask ? { orchTask: input.orchTask } : {}) },
    );
    return (await loadStudioSession(this.deps.axHome, id)) ?? session;
  }

  /** `git worktree add <repoRoot>/.ax-worktrees/<slug> -b <branch>` on the repo that holds `repoPath`. */
  async addWorktree(
    repoPath: string,
    branchIn: string | undefined,
    title: string,
    o: { fresh?: boolean; baseRef?: string; branchPrefix?: string } = {},
  ): Promise<{ worktreePath: string; branch: string }> {
    this.checkRepo(repoPath);
    // the primary checkout (a worktree's parent repo when forking from a worktree session)
    const common = (await gitCmd(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    let repoRoot = common.endsWith('/.git') ? path.dirname(common) : (await gitCmd(repoPath, ['rev-parse', '--show-toplevel'])).trim();
    // git answers with real paths; keep the caller's spelling when it is the same directory
    try { if (fsSync.realpathSync(repoPath) === fsSync.realpathSync(repoRoot)) repoRoot = repoPath; } catch { /* keep git's */ }
    if (!repoRoot) throw Object.assign(new Error('not_git'), { status: 400, code: 'not_git', easy: 'git 저장소가 아니에요.' });
    this.checkRepo(repoRoot);
    const slug = `${slugify(title)}-${crypto.randomBytes(2).toString('hex')}`;
    const prefix = o.branchPrefix?.trim().replace(/\/+$/, '');
    if (prefix && (prefix.length > 40 || !BRANCH_RE.test(prefix) || prefix.includes('..') || prefix.startsWith('-') || prefix.startsWith('/'))) {
      throw Object.assign(new Error('branch_prefix'), { status: 400, code: 'invalid_branch', easy: '브랜치 접두사를 확인해 주세요.' });
    }
    const branch = branchIn?.trim() || `${prefix || 'ax'}/${slug}`;
    if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.startsWith('-')) {
      throw Object.assign(new Error('branch'), { status: 400, code: 'invalid_branch', easy: '브랜치 이름을 확인해 주세요.' });
    }
    let startPoint: string | undefined;
    if (o.baseRef?.trim()) {
      const ref = o.baseRef.trim();
      if (!BRANCH_RE.test(ref) || ref.includes('..') || ref.startsWith('-')) {
        throw Object.assign(new Error('base_ref'), { status: 400, code: 'invalid_base_ref', easy: '기준 브랜치(ref) 이름을 확인해 주세요.' });
      }
      const verified = (await gitCmd(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
      if (!verified) {
        throw Object.assign(new Error('base_ref'), { status: 400, code: 'invalid_base_ref', easy: `기준 ref("${ref}")를 찾지 못했어요.` });
      }
      startPoint = ref;
    } else if (o.fresh) {
      startPoint = await this.freshBase(repoRoot);
    }
    const { worktreePath, args } = worktreeAddArgs(repoRoot, slug, branch, startPoint);
    try {
      await execFileAsync('git', args, { cwd: repoRoot, timeout: 30_000 });
    } catch (e) {
      throw Object.assign(new Error('worktree_failed'), { status: 409, code: 'worktree_failed', easy: `작업 트리를 만들지 못했어요: ${String((e as { stderr?: unknown }).stderr ?? '').trim().slice(0, 200)}` });
    }
    // keep the parent checkout's `git status` clean (local-only exclude)
    try {
      const exclude = path.join(common.endsWith('/.git') ? common : path.join(repoRoot, '.git'), 'info', 'exclude');
      const cur = await fs.readFile(exclude, 'utf8').catch(() => '');
      if (!cur.split('\n').includes('.ax-worktrees/')) {
        await fs.mkdir(path.dirname(exclude), { recursive: true });
        await fs.appendFile(exclude, `${cur && !cur.endsWith('\n') ? '\n' : ''}.ax-worktrees/\n`);
      }
    } catch { /* cosmetic */ }
    // Optional per-repo `.ax-worktree.json` setup hook (copyFiles, symlinks; commands gated by per-repo config hash trust).
    await applyWorktreeSetup({ repoRoot, worktreePath, axHome: this.deps.axHome, allowCommands: !o.fresh }).catch(() => undefined);
    return { worktreePath, branch };
  }

  /** `origin/<default branch>` after a fetch, or undefined (no origin, offline): then the local HEAD is used. */
  private async freshBase(repoRoot: string): Promise<string | undefined> {
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin'], { cwd: repoRoot, timeout: 60_000 });
    } catch { return undefined; }
    for (const ref of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', '--abbrev-ref', ref], { cwd: repoRoot, timeout: 4000 });
        const name = String(stdout).trim();
        if (name && name !== 'HEAD' && BRANCH_RE.test(name)) return name;
      } catch { /* next */ }
    }
    return undefined;
  }

  /**
   * Appends the owner's prompt and runs the target models in turn (background).
   * - `fromReport`: a child's report woke this session
   * - `fromAutoContinue`: usage-limit backoff retry or orchestration retry
   * - `fromAgent`: coordinator `worker_send` or inter-session message
   * - `fromResume`: owner-triggered `resume` of an interrupted turn (clears `needs_owner` while keeping `resumeAttempts`)
   */
  async send(input: SendInput, opts: { fromReport?: boolean; fromQueue?: boolean; fromAutoContinue?: boolean; fromAgent?: boolean; fromResume?: boolean; reviewTurnId?: string; orchTask?: { runId: string; taskId: string } } = {}): Promise<void> {
    if (!opts.fromReport && !opts.fromAutoContinue && !opts.fromAgent) {
      this.subsessions.ownerWrote(input.sessionId);
      // Owner writing manually (or clicking Resume) fences any pending usage-limit auto-continue chain.
      this.cancelUsageLimitTimer(input.sessionId);
    }
    // the owner wrote again after a stop: the held queue may go on after this turn
    if (!opts.fromReport && !opts.fromQueue && !opts.fromAutoContinue && !opts.fromAgent) this.paused.delete(input.sessionId);
    const run = this.reserve(input.sessionId, 'running');
    if (opts.reviewTurnId) run.reviewTurnId = opts.reviewTurnId;
    if (opts.orchTask) {
      run.orchTask = opts.orchTask;
      this.orchestration.markTaskStarted(opts.orchTask);
    }
    try {
      await this.startSend(input, run, opts.fromReport === true, opts.fromAutoContinue === true, opts.fromAgent === true, opts.fromResume === true);
    } catch (e) {
      this.release(input.sessionId, run);
      throw e;
    }
  }

  private async startSend(input: SendInput, run: ActiveRun, fromReport = false, fromAutoContinue = false, fromAgent = false, fromResume = false): Promise<void> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0;
    const loaded = await this.load(input.sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    const repoPath = this.runDir(input.repoPath || loaded.summary.repoPath || '');
    const participants0 = loaded.overlay?.participants?.length ? loaded.overlay.participants : (loaded.summary.participants ?? [loaded.summary.model]);
    const mention = parseMentions(input.prompt, participants0);
    let targets = [...(input.targets ?? []), ...mention.targets].map((t) => resolveDevModel(t).id);
    if (!targets.length) targets = [resolveDevModel(input.model || loaded.overlay?.model || loaded.summary.model).id];
    targets = [...new Set(targets)].slice(0, 4);
    const mode = input.mode === 'relay' ? 'relay' : 'each';
    const prompt = mention.prompt || input.prompt.trim();
    const { paths, refs, attachments } = await this.imageRefs(input.images);

    const controller = run.controller;
    // Only an owner-written turn clears `needs_owner` — automated wakes (child reports, inter-agent sends,
    // usage-limit auto-continue) must never silently close a blocked pipeline the owner has not seen.
    if (!fromReport && !fromAutoContinue && !fromAgent && loaded.overlay?.collab?.status === 'needs_owner' && loaded.overlay.collab.stage !== 'approval') {
      await this.collab.resolveNeedsOwner(input.sessionId, {
        status: 'done',
        includeApproval: false,
        detail: '새 대화가 이어져 확인 필요 상태를 정리했어요.',
        reason: 'new_turn',
      }).catch(() => undefined);
    }
    const userTurn: DevTurn = await this.withSession(input.sessionId, async () => {
        if (controller.signal.aborted) throw Object.assign(new Error('aborted'), { status: 409, code: 'aborted', easy: '실행이 중지됐어요.' });
        if ((this.deleteGen.get(input.sessionId) ?? 0) !== delGen) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
        const overlay = await this.ensureOverlay(input.sessionId, {
          title: loaded.summary.title || prompt.slice(0, 72), repoPath, model: targets[0]!, externalId: loaded.externalId, participants: participants0,
        });
        overlay.participants = [...new Set([...(overlay.participants ?? participants0), ...targets])];
        if (input.model && targets.length === 1) overlay.model = targets[0]!;
        if (!fromReport && !fromAutoContinue && !fromAgent) {
          delete overlay.usageLimit;
          if (!fromResume) delete overlay.resumeAttempts;
        }
        const now = new Date().toISOString();
        const turn: DevTurn = {
          id: `u-${crypto.randomUUID().slice(0, 8)}`, role: 'user', text: prompt, at: now, status: 'done',
          ...(refs.length ? { images: refs } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(fromReport ? { fromReport: true } : {}),
          ...((fromAgent || fromAutoContinue) ? { automated: true } : {}),
        };
        const first = resolveDevModel(targets[0]);
        // claude continues a desktop session in a fork (never mirrored); other CLIs write into the same session
        if (loaded.externalId && overlay.resume?.[first.vendor] === loaded.externalId
          // only when the CLI really writes into that transcript: Antigravity app conversations get a CLI copy instead
          && (first.vendor === 'codex' || (first.vendor === 'agy' && agyCliHasConversation(this.userHome, loaded.externalId)))) turn.mirrored = true;
        overlay.turns.push(turn);
        overlay.updatedAt = now;
        await saveStudioSession(this.deps.axHome, overlay);
        return turn;
      });
    this.bus.emit(input.sessionId, { type: 'turn', data: { sessionId: input.sessionId, turn: userTurn } });
    this.setStatus(input.sessionId, 'running');

    // after "새 대화로 시작" (clearContext) the agents get only what came after it
    const clearedAt = loaded.overlay?.clearedAt;
    const contextBefore = clearedAt ? loaded.turns.filter((t) => t.at > clearedAt) : loaded.turns;
    const chain = (async () => {
      let previous: { label: string; text: string } | undefined;
      let lastText = '';
      let lastOk = true;
      let lastAborted = false;
      let lastTurnId: string | undefined;
      let lastModelId: string | undefined;
      let lastTurnToolText = '';
      // Declarative repo plugin slash command expansion (`.ax/plugin.yaml` or `.ax/commands/*.md`), once per non-confined owner turn.
      // Never expand agent/report/auto-continue/confined messages, and never let repo manifests override the owner's target model/vendor.
      const pluginHit = !fromReport && !fromAutoContinue && !fromAgent && !fromResume && !loaded.overlay?.confined && prompt.startsWith('/') && !/^\/compact(\s|$)/.test(prompt)
        ? expandSlashCommand(loadRepoPluginManifest(repoPath), prompt)
        : { matched: false as const };
      const effectivePrompt = pluginHit.matched ? pluginHit.prompt : prompt;
      try {
        for (const target of targets) {
          if (controller.signal.aborted) break;
          const model = resolveDevModel(target);
          const fresh = await this.load(input.sessionId);
          const overlay = fresh?.overlay;
          const automatedRun = fromReport || fromAutoContinue || fromAgent || Boolean(loaded.summary.parentId || loaded.overlay?.parentId);
          // When an automated devnode run falls back to OpenCode, its CLI session is stored under the fallback vendor.
          const resumeModel = this.deps.apiDisabledReason && automatedRun ? (openCodeFallbackFor(model) ?? model) : model;
          const resumeId = overlay?.resume?.[resumeModel.vendor];
          const contextTurns = mode === 'relay' ? (fresh?.turns ?? contextBefore).filter((t) => t.id !== userTurn.id && (!clearedAt || t.at > clearedAt)) : contextBefore;
          // `/compact` goes to Claude Code as is (its own command); anything wrapped around it would make it plain text
          const slash = model.vendor === 'claude' && !!resumeId && /^\/compact(\s|$)/.test(effectivePrompt);
          const sessionSource = overlay?.source ?? fresh?.summary.source ?? loaded.summary.source;
          const coordinatorCapable = isCoordinatorCapableModel(model.id, { source: sessionSource });
          const isRootSession = !overlay?.parentId && !loaded.summary.parentId && !overlay?.confined && !loaded.summary.confined;
          const autoOrchestrateEnabled = overlay?.autoOrchestrate !== false;
          const sessionProject = overlay?.projectId && isRootSession && coordinatorCapable && autoOrchestrateEnabled
            ? await this.getProject(overlay.projectId)
            : undefined;
          const isMain = Boolean(sessionProject && isProjectMainSession(sessionProject, input.sessionId, this.hostId));
          const projectBlock = isRootSession && coordinatorCapable && autoOrchestrateEnabled
            ? sessionProject
              ? (sessionProject.orchestration !== 'off' ? projectCoordinatorBlock(sessionProject, { isMain }) : undefined)
              : defaultCoordinatorBlock(recommendOrchestrationRoles(this.availableModels()), { hasAside: hasAside() })
            : undefined;
          const projectBlockHash = projectBlock
            ? crypto.createHash('sha256').update(projectBlock).digest('hex').slice(0, 16)
            : undefined;
          const projectBlockStale = Boolean(projectBlockHash && overlay?.projectBlockHash?.[model.vendor] !== projectBlockHash);
          const runPrompt = slash ? effectivePrompt : buildTurnPrompt({
            contextTurns, model, prompt: effectivePrompt, resumed: !!resumeId,
            ...(mode === 'relay' && previous ? { previous } : {}),
            ...(fromReport ? { skipMessages: true } : {}),
            ...(projectBlock ? { projectBlock } : {}),
            ...(projectBlockStale ? { forceProjectBlock: true } : {}),
          });
          const freshPrompt = resumeId ? buildTurnPrompt({
            contextTurns, model, prompt: effectivePrompt, resumed: false,
            ...(mode === 'relay' && previous ? { previous } : {}),
            ...(fromReport ? { skipMessages: true } : {}),
            ...(projectBlock ? { projectBlock } : {}),
          }) : undefined;
          const res = await this.runOne(input.sessionId, model, runPrompt, {
            repoPath, controller, images: paths, resumeId,
            mirrored: !!resumeId && resumeId === loaded.externalId,
            ...(pluginHit.matched && pluginHit.command.readOnly ? { readOnly: true } : {}),
            ...(freshPrompt ? { freshPrompt } : {}),
            ...(projectBlockHash && !slash ? { projectBlockHash } : {}),
            ...(automatedRun ? { automated: true } : {}),
          });
          lastText = res.text;
          lastOk = res.ok;
          lastAborted = res.aborted === true;
          lastTurnId = res.turn.id;
          lastModelId = model.id;
          lastTurnToolText = (res.turn.tools ?? [])
            .map((t) => [t.summary, t.output].filter(Boolean).join('\n'))
            .filter(Boolean)
            .join('\n')
            .slice(0, 8000);
          if (res.ok) previous = { label: model.label, text: res.text };
        }
      } finally {
        this.subsessions.clearStatusNote(input.sessionId);
        if (this.pendingCliRotate.delete(input.sessionId)) {
          this.agents?.closeIdle(input.sessionId);
          this.subsessions.rotateCliTokens(input.sessionId);
        }
        this.release(input.sessionId, run);
        this.setStatus(input.sessionId, this.isRunning(input.sessionId) ? this.status(input.sessionId) : 'idle');
      }
      const after = await loadStudioSession(this.deps.axHome, input.sessionId).catch(() => null);
      const usageLimited = Boolean(after?.usageLimit?.autoContinue);
      const handledByOrch = await this.orchestration.onChildTurnFinished(input.sessionId, {
        ok: lastOk, text: lastText, aborted: lastAborted, usageLimited,
        ...(run.orchTask ? { orchTask: run.orchTask } : {}),
      }).catch(() => false);
      if (!handledByOrch) {
        const reportId = lastTurnId ?? run.turn?.id ?? `turn-${crypto.randomUUID().slice(0, 8)}`;
        if (lastOk) await this.subsessions.report(input.sessionId, lastText, reportId).catch(() => undefined);
        else if (!lastAborted && !usageLimited) await this.subsessions.reportFailure(input.sessionId, lastText, reportId).catch(() => undefined);
      }
      if (lastOk && !lastAborted && !usageLimited && !fromReport && !after?.parentId && !after?.confined) {
        const isWakePrompt = /^\s*(?:\[CI (?:완료|대기 시간 초과)\]|(?:A|\d+)\s+sub-session\s+(?:report|update)s?\s+arrived)/i.test(prompt);
        const fallbackText = [lastTurnToolText, isWakePrompt ? '' : prompt].filter(Boolean).join('\n');
        await this.subsessions.detectAndRegisterCiWaits(input.sessionId, lastText, {
          ...(lastModelId ? { model: lastModelId } : {}),
          ...(fallbackText ? { fallbackText } : {}),
        }).catch(() => undefined);
      }
      // reports of its own children that came in while this session ran
      await this.subsessions.wake(input.sessionId).catch(() => undefined);
    })();
    this.track(chain);
  }

  /** Adds a text delta or a tool update to a turn and streams it. */
  private streamInto(sessionId: string, turn: DevTurn, ev: Extract<RunEvent, { kind: 'delta' | 'tool' }>): void {
    this.touchActivity(sessionId);
    this.journal.touch(turn.id);
    if (ev.kind === 'delta') {
      turn.text += ev.text;
      this.bus.emit(sessionId, { type: 'delta', data: { sessionId, turnId: turn.id, text: ev.text } });
      return;
    }
    const tools = (turn.tools ??= []);
    const i = tools.findIndex((t) => t.id === ev.tool.id);
    if (i >= 0) tools[i] = ev.tool; else tools.push(ev.tool);
    if (tools.length > 300) tools.splice(0, tools.length - 300);
    this.bus.emit(sessionId, { type: 'tool', data: { sessionId, turnId: turn.id, tool: ev.tool } });
  }

  /** Journals a turn once the previous run's leftovers are stored (they would otherwise be overwritten). */
  private journalBegin(sessionId: string, turn: DevTurn): void {
    void this.recovered.then(() => { if (this.inFlight.has(turn.id) || turn.status === 'running') this.journal.begin(sessionId, turn); });
  }

  /** Stores the turns a previous server run left unfinished (restart mid-turn) in their sessions, marked interrupted. */
  private async recoverInterrupted(devDir: string): Promise<void> {
    const left = await LiveTurnJournal.takeLeftovers(devDir);
    for (const { sessionId, turn } of left) {
      await this.withSession(sessionId, async () => {
        const latest = await loadStudioSession(this.deps.axHome, sessionId);
        if (!latest || latest.turns.some((t) => t.id === turn.id)) return;
        latest.turns.push(turn);
        if (!latest.updatedAt || latest.updatedAt < turn.at) latest.updatedAt = turn.at;
        await saveStudioSession(this.deps.axHome, latest);
      }).catch(() => undefined);
      this.changed(sessionId);
    }
  }

  /** Background tasks the session's live agents started that have not reported back yet (CI watches, sub-agents…). */
  backgroundTasks(sessionId: string): number {
    return this.agents?.pendingTasks(sessionId) ?? 0;
  }

  /**
   * A kept-alive agent started a turn on its own, with no owner message: a background task it was waiting for (CI, a
   * cross-review, a sub-agent) reported back and the CLI went on (live 2026-12-09: the owner's turn ended with "CI
   * 결과를 기다리고 있어요", then the agent merged and deployed while the app showed the session idle). It is shown and
   * stored like any assistant turn, marked `self`, and the session is `running` meanwhile: it holds the run slot, so
   * the owner's messages wait in the queue and go next. While an owner turn holds the slot (its message not yet taken
   * up by the CLI), it runs beside that turn instead.
   */
  private openSelfTurn(sessionId: string, conn: AgentConnection): SelfTurnSink {
    const model = conn.spec.model;
    const turn: DevTurn = { id: `a-${crypto.randomUUID().slice(0, 8)}`, role: 'assistant', model: model.id, vendor: model.vendor, text: '', at: new Date().toISOString(), status: 'running', tools: [], self: true };
    let run = this.active.get(sessionId);
    let own: ActiveRun | undefined;
    let hostRun: ActiveRun | undefined;
    let sideEntry: { turn: DevTurn; cwd: string; promote: (nextRun: ActiveRun) => void } | undefined;
    if (!run) {
      own = run = { status: 'running', controller: new AbortController(), startedAt: Date.now(), turn, cwd: conn.spec.cwd, self: true };
      this.active.set(sessionId, run);
    } else {
      hostRun = run;
      (run.side ??= new Set()).add(turn);
    }
    let signal = run.controller.signal;
    const started = Date.now();
    let ended = false;
    let errorText = '';
    let resultText = '';
    let killTimer: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;
    let policy: ReturnType<DevRunner['policyFor']> | undefined;
    const cancel = () => {
      conn.cancel();
      // a CLI that does not end the turn within the grace period is closed (the turn then ends with it)
      killTimer ??= setTimeout(() => {
        if (ended) return;
        this.agents?.discard(conn);
        sink.end({ ok: false, cancelled: true, error: '에이전트가 멈추지 않아 프로세스를 닫았어요.' });
      }, this.deps.cancelGraceMs ?? CANCEL_GRACE_MS);
      killTimer.unref?.();
    };
    const arm = () => {
      if (timer) clearTimeout(timer);
      const baseIdleMs = this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS;
      const idleMs = Math.max(baseIdleMs, this.subsessions.stallThreshold + 60_000);
      timer = setTimeout(() => { errorText ||= `시간 초과: ${spanText(idleMs)} 동안 아무 진행이 없어 멈췄어요.`; cancel(); }, idleMs);
      timer.unref?.();
    };
    if (hostRun) {
      sideEntry = {
        turn, cwd: conn.spec.cwd,
        promote: (nextRun) => {
          if (ended) return;
          signal.removeEventListener('abort', cancel);
          hostRun = undefined;
          own = nextRun;
          signal = nextRun.controller.signal;
          if (signal.aborted) cancel();
          else signal.addEventListener('abort', cancel, { once: true });
          this.changed(sessionId);
        },
      };
      (hostRun.selfSide ??= new Set()).add(sideEntry);
    }
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    this.touchActivity(sessionId);
    this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: { ...turn, tools: [] } } });
    this.journalBegin(sessionId, turn);
    if (own) this.setStatus(sessionId, 'running');
    else this.changed(sessionId);
    arm();
    const sink: SelfTurnSink = {
      onEvent: (ev) => {
        if (ended) return;
        arm();
        this.touchActivity(sessionId);
        if (ev.kind === 'delta' || ev.kind === 'tool') this.streamInto(sessionId, turn, ev);
        else if (ev.kind === 'result') {
          if (ev.text) resultText = ev.text;
          if (ev.usage && Object.keys(ev.usage).length) turn.usage = ev.usage;
          if (ev.isError) errorText ||= ev.text ?? '';
        } else if (ev.kind === 'rate_limit') {
          this.recordRateLimit(ev.reading);
        } else if (ev.kind === 'error') errorText = ev.message;
      },
      askPermission: (ask) => {
        if (ended) return Promise.resolve('deny' as const);
        if (timer) clearTimeout(timer);
        policy ??= this.policyFor(sessionId, conn.spec.cwd);
        return policy.then((p) => this.askOwner(sessionId, turn, ask, signal, p)).finally(() => { if (!ended) arm(); });
      },
      end: (r) => {
        if (ended) return;
        ended = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (sideEntry) hostRun?.selfSide?.delete(sideEntry);
        signal.removeEventListener('abort', cancel);
        this.track(this.finishSelfTurn(sessionId, turn, r, { own, signal, errorText, resultText, started, cwd: conn.spec.cwd, readOnly: conn.spec.readOnly }));
      },
    };
    return sink;
  }

  /** Stores an agent-started turn when it ends, frees the run slot it held, and tells a parent session about it. */
  private async finishSelfTurn(sessionId: string, turn: DevTurn, r: AgentTurnResult, o: { own?: ActiveRun; signal: AbortSignal; errorText: string; resultText: string; started: number; cwd: string; readOnly: boolean }): Promise<void> {
    try {
      const aborted = o.signal.aborted || (r.cancelled === true && !o.errorText);
      const steering = aborted && (o.signal.reason === 'steering' || o.own?.steering === true);
      const ok = r.ok && !o.errorText;
      shiftToolsForTrim(turn);
      let text = turn.text.trim() || (r.text ?? o.resultText).trim();
      if (!ok && !steering) text = failText(aborted ? '사용자가 실행을 중지했어요.' : (o.errorText || r.error || '').slice(0, 1200), text);
      turn.text = text || (steering ? '새 메시지로 전환했어요.' : '작업을 마쳤어요.');
      turn.status = ok || steering ? 'done' : 'error';
      if (!ok && aborted && !steering) turn.aborted = true;
      turn.at = new Date().toISOString();
      turn.usage = { ...(turn.usage ?? {}), durationMs: turn.usage?.durationMs ?? Date.now() - o.started };
      for (const t of turn.tools ?? []) if (t.status === 'running') t.status = ok ? 'done' : 'error';
      if (!turn.tools?.length) delete turn.tools;
      // asks of this turn nobody answered end with it
      for (const [id, a] of this.asks) if (a.turn === turn) { a.settle('deny', 'expired'); this.asks.delete(id); }
      await this.subsessions.endTurn(turn, { closeCards: o.signal.aborted }).catch(() => undefined);
      const snap = !o.readOnly ? await gitSnapshot(o.cwd).catch(() => null) : null;
      if (snap?.diffStat) turn.diffStat = snap.diffStat;
      await this.withSession(sessionId, async () => {
        const latest = await loadStudioSession(this.deps.axHome, sessionId);
        if (!latest) return;
        this.recordTurnUsage({
          sessionId, sessionTitle: latest.title, repoPath: latest.repoPath || o.cwd, worktree: latest.worktree,
          turn, model: resolveDevModel(turn.model), ok, ...(o.errorText ? { errorText: o.errorText } : {}),
        });
        latest.turns.push(turn);
        latest.updatedAt = turn.at;
        await saveStudioSession(this.deps.axHome, latest);
      });
    } finally {
      this.journal.end(turn.id);
      const run = this.active.get(sessionId);
      if (run?.turn === turn) delete run.turn;
      run?.side?.delete(turn);
      this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn } });
      if (o.own) {
        this.release(sessionId, o.own);
        this.setStatus(sessionId, this.isRunning(sessionId) ? this.status(sessionId) : 'idle');
      } else {
        this.changed(sessionId);
      }
    }
    // a child that went on by itself (CI came back, it merged…) reports to orchestration or its parent like after an owner turn
    const handledByOrch = await this.orchestration.onChildTurnFinished(sessionId, {
      ok: turn.status === 'done', text: turn.text, aborted: turn.aborted === true,
    }).catch(() => false);
    if (!handledByOrch && turn.status === 'done') await this.subsessions.report(sessionId, turn.text, turn.id).catch(() => undefined);
    else if (!handledByOrch && turn.status === 'error' && !turn.aborted) await this.subsessions.reportFailure(sessionId, turn.text, turn.id).catch(() => undefined);
    if (turn.status === 'done') {
      const after = await loadStudioSession(this.deps.axHome, sessionId).catch(() => null);
      if (!after?.parentId && !after?.confined) {
        const toolText = (turn.tools ?? [])
          .map((t) => [t.summary, t.output].filter(Boolean).join('\n'))
          .filter(Boolean)
          .join('\n')
          .slice(0, 8000);
        await this.subsessions.detectAndRegisterCiWaits(sessionId, turn.text, {
          ...(turn.model ? { model: turn.model } : {}),
          ...(toolText ? { fallbackText: toolText } : {}),
        }).catch(() => undefined);
      }
    }
    await this.subsessions.wake(sessionId).catch(() => undefined);
  }

  /**
   * One target model answering inside the session; streams to the bus and stores the final turn.
   * Collab pipelines add: `readOnly` (no edits), `keepResume` (the session's own resume ids stay untouched; the new CLI
   * session id is returned instead), `extra` turn fields (collabRole, to), `finalize` (edit the turn before it is stored).
   */
  async runOne(
    sessionId: string,
    model: DevModelOption,
    prompt: string,
    opts: {
      repoPath: string; controller: AbortController; images: string[]; resumeId?: string; mirrored: boolean;
      /** The prompt for a new CLI session, used when `resumeId` turns out to be gone (defaults to `prompt`). */
      freshPrompt?: string;
      readOnly?: boolean; keepResume?: boolean; extra?: Partial<DevTurn>; finalize?: (turn: DevTurn) => void; timeoutMs?: number;
      /** Runs beside the session's live turn (a consult): that turn stays the live one. */
      side?: boolean;
      /** Automated request (coordinator/consult/sub-session), not the owner explicitly: enables devnode API fallback. */
      automated?: boolean;
      /** Short hash of the `projectCoordinatorBlock` included in this turn, stored per vendor on clean completion. */
      projectBlockHash?: string;
    },
  ): Promise<{ ok: boolean; text: string; sessionRef?: string; aborted?: boolean; turn: DevTurn }> {
    const now = new Date().toISOString();
    // A non-hub node cannot run direct API vendors (hub-only). For automated requests (consult, coordinator worker,
    // sub-session) prefer the OpenCode equivalent; an owner's explicit API model choice still runs/fails as chosen.
    const automated = opts.automated === true || opts.side === true || opts.extra?.collabRole === 'consult';
    if (this.deps.apiDisabledReason && automated) {
      const fallback = openCodeFallbackFor(model);
      if (fallback) {
        console.error(`[dev-studio] automated ${model.vendor} request on this node uses ${fallback.id} (API models run on the hub)`);
        model = fallback;
      }
    }
    const turn: DevTurn = { id: `a-${crypto.randomUUID().slice(0, 8)}`, role: 'assistant', model: model.id, vendor: model.vendor, text: '', at: now, status: 'running', tools: [], ...(opts.extra ?? {}) };
    if (opts.mirrored) turn.mirrored = true;
    this.touchActivity(sessionId);
    const run = this.active.get(sessionId);
    if (run && !opts.side) { run.turn = turn; run.cwd = opts.repoPath; }
    if (run && opts.side) (run.side ??= new Set()).add(turn);
    this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: { ...turn, tools: [] } } });

    if (model.vendor === 'codex' && this.deps.codexEnabled === false) {
      turn.status = 'error';
      turn.text = failText('이 노드에서는 Codex가 꺼져 있어요. Codex가 로그인된 노드에서 실행하거나 codex.enabled 설정을 확인해 주세요.', '');
      turn.at = new Date().toISOString();
      opts.finalize?.(turn);
      await this.withSession(sessionId, async () => {
        const latest = await loadStudioSession(this.deps.axHome, sessionId);
        if (!latest) return;
        latest.turns.push(turn);
        latest.updatedAt = turn.at;
        await saveStudioSession(this.deps.axHome, latest);
      });
      const r = this.active.get(sessionId);
      if (r?.turn === turn) delete r.turn;
      r?.side?.delete(turn);
      const { mirrored: _m, ...pub } = turn;
      this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: pub } });
      this.changed(sessionId);
      return { ok: false, text: turn.text, turn };
    }
    let activeModel = model;
    let parser = new StreamParser(activeModel.vendor);
    let sessionRef: string | undefined;
    let liveRef: () => string | undefined = () => undefined;
    // this run's CLI session belongs to this studio session from the start: listed under it, not as its own row,
    // even while the turn is still running (its resume id is stored only when the turn ends)
    this.inFlight.set(turn.id, { sessionId, vendor: activeModel.vendor, ref: () => liveRef() ?? sessionRef });
    this.journalBegin(sessionId, turn);
    let resultText = '';
    let errorText = '';
    const apply = (events: ReturnType<StreamParser['feed']>) => {
      for (const ev of events) {
        if (ev.kind === 'delta' || ev.kind === 'tool') {
          this.streamInto(sessionId, turn, ev);
        } else if (ev.kind === 'session') {
          sessionRef = ev.id;
        } else if (ev.kind === 'result') {
          if (ev.text) resultText = ev.text;
          if (ev.usage && Object.keys(ev.usage).length) turn.usage = ev.usage;
          if (ev.isError) errorText ||= ev.text ?? '';
        } else if (ev.kind === 'rate_limit') {
          this.recordRateLimit(ev.reading);
        } else if (ev.kind === 'error') {
          errorText = ev.message;
        }
      }
    };

    const started = Date.now();
    let ok = false;
    let aborted = false;
    const fail = failText;
    let resumeId = opts.resumeId;
    let runPrompt = prompt;
    const stored = await loadStudioSession(this.deps.axHome, sessionId).catch(() => null);
    // plan mode is the owner's chat turns only (collab pipelines keep their own resume ids and steps)
    const plan = !opts.readOnly && !opts.keepResume && (this.approvalModes.get(sessionId) ?? stored?.approvalMode) === 'plan';
    if (plan && activeModel.vendor !== 'claude') {
      // codex / agy run read-only in plan mode: say so, or they try edits and only hit refusals
      const planRule = '[계획 모드] 지금은 파일을 바꾸거나 명령을 실행하지 마세요. 필요한 곳을 읽고, 무엇을 어떤 순서로 바꿀지 단계별 계획만 적어 주세요. 주인이 확인한 뒤에 진행합니다.';
      runPrompt = `${planRule}\n\n${runPrompt}`;
      if (opts.freshPrompt) opts = { ...opts, freshPrompt: `${planRule}\n\n${opts.freshPrompt}` };
    }
    const effort = stored?.effort;
    // a Claude desktop-app session continues in a fork: the desktop app keeps its conversation in memory and would
    // branch past ours, so writing into its session only hides our turns there (and it never lists our sessions)
    const forkSession = activeModel.vendor === 'claude' && !!resumeId && opts.mirrored;
    let copyNote: StoredStudioSession['copyOf'] | undefined = forkSession && !stored?.copyOf ? 'claude-desktop' : undefined;
    if (forkSession) { opts = { ...opts, mirrored: false }; delete turn.mirrored; }
    // a conversation started in the Antigravity desktop app lives in its own store (~/.gemini/antigravity); the agy CLI
    // only continues its own (~/.gemini/antigravity-cli) and answers "trajectory not found" for the others
    if (activeModel.vendor === 'agy' && resumeId && !agyCliHasConversation(this.userHome, resumeId)) {
      resumeId = undefined;
      runPrompt = opts.freshPrompt ?? prompt;
      delete turn.mirrored;
      opts = { ...opts, mirrored: false };
      if (!stored?.copyOf) copyNote = 'antigravity';
    }
    let claudeChoice: ClaudeAccountChoice | null = null;
    if (activeModel.vendor === 'claude' && this.deps.accountRouter?.pickClaudeAccount) {
      claudeChoice = await this.deps.accountRouter.pickClaudeAccount().catch(() => null);
    }
    const MAX_TURN_ATTEMPTS = 5;
    const triedClaudeAccounts = new Set<string>();
    let providerFallbackDone = false;
    let fallbackNote: DevTurn | undefined;
    let staleConn: AgentConnection | undefined;
    const appendFallbackWorkspaceState = async (basePrompt: string): Promise<string> => {
      try {
        const [st, stat] = await Promise.all([
          gitCmd(opts.repoPath, ['status', '--short'], 3000).catch(() => ''),
          gitCmd(opts.repoPath, ['diff', '--stat'], 3000).catch(() => ''),
        ]);
        const statusTrim = st.trim().slice(0, 2000);
        const diffTrim = stat.trim().slice(0, 2000);
        if (!statusTrim && !diffTrim) return basePrompt;
        return [
          basePrompt,
          '[Workspace state before fallback — verify existing edits and continue without duplicating completed work:]',
          ...(statusTrim ? [`git status --short:\n${statusTrim}`] : []),
          ...(diffTrim ? [`git diff --stat:\n${diffTrim}`] : []),
        ].join('\n\n');
      } catch {
        return basePrompt;
      }
    };
    for (let attempt = 0; attempt < MAX_TURN_ATTEMPTS; attempt++) {
      const accountEnv = activeModel.vendor === 'claude' && claudeChoice
        ? { CLAUDE_CONFIG_DIR: claudeChoice.configDir, ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: claudeChoice.oauthToken || undefined }
        : undefined;
      // a live agent process when one can be had; a one-shot CLI run otherwise (only for vendors supporting one-shot)
      let live: { conn: AgentConnection; reused: boolean } | undefined;
      let liveError: string | undefined;
      if (this.agents && !opts.controller.signal.aborted) {
        try {
          const mcp = await this.subsessions.mcpFor(sessionId, opts.readOnly === true);
          const curMode = this.approvalModes.get(sessionId) ?? stored?.approvalMode;
          const directApi = isDirectApiModel(activeModel);
          // Direct API agents do not run the local `ax agent` subsession CLI; omit `AX_SUB_TOKEN`/`AX_SUB_SOCKET` from
          // their child env, while keeping `cliEnv` for local CLI/ACP agents (including `kimi:default`).
          const cliEnv = mcp && !plan && !directApi
            ? await this.subsessions.cliEnvFor(sessionId, { readOnly: opts.readOnly === true, confined: stored?.confined === true || curMode === 'ask' })
            : undefined;
          const mergedEnv: Record<string, string | undefined> | undefined = (accountEnv || cliEnv)
            ? { ...(accountEnv ?? {}), ...(cliEnv ?? {}) }
            : undefined;
          // Per brief, direct API models use single-shot `ApiChatConnection` only for `review`/`consult` roles; other
          // roles (including read-only collab `summary`) keep `ApiAgentConnection` so they can inspect workspace files.
          // Gate on `directApi` so local CLI/ACP pool keys never churn on `chatOnly`.
          const chatOnly = directApi && (opts.extra?.collabRole === 'review' || opts.extra?.collabRole === 'consult');
          live = await this.agents.acquire(sessionId, {
            sessionId,
            model: activeModel, cwd: opts.repoPath, readOnly: opts.readOnly === true || (plan && activeModel.vendor !== 'claude'), ...(mcp && !plan ? { mcp } : {}),
            ...(resumeId ? { resumeId: resumeId } : {}),
            // Intentional: direct API models also receive `plan: true` (alongside `readOnly`) so `ApiAgentConnection`
            // switches its system prompt and read-only toolset consistently with Claude.
            ...(plan && (activeModel.vendor === 'claude' || directApi) ? { plan: true } : {}),
            ...(chatOnly ? { chatOnly: true } : {}),
            ...(forkSession && resumeId ? { forkSession: true } : {}),
            ...(effort ? { effort } : {}),
            ...(this.deps.attach ? { attachDir: this.deps.attach.dir } : {}),
            ...(stored?.confined ? { isolated: true } : {}),
            ...(claudeChoice ? { account: claudeChoice.account } : {}),
            ...(mergedEnv ? { env: mergedEnv } : {}),
            ...(!opts.readOnly && bypassFor(this.approvalModes.get(sessionId) ?? stored?.approvalMode, stored?.confined) ? { bypass: true } : {}),
          });
        } catch (e) {
          liveError = (e as Error)?.message ?? String(e);
          if (ONE_SHOT_VENDORS.has(activeModel.vendor)) {
            console.error(`[dev-studio] live ${activeModel.vendor} agent unavailable, one-shot run instead: ${liveError}`);
          } else {
            console.error(`[dev-studio] live ${activeModel.vendor} agent failed: ${liveError}`);
          }
        }
      }
      const isSteeringAbort = () => opts.controller.signal.reason === 'steering' || run?.steering === true;
      if (live && opts.controller.signal.aborted) {
        // stopped while the process was starting: send nothing
        aborted = true;
        if (!isSteeringAbort()) turn.text = fail('사용자가 실행을 중지했어요.', turn.text.trim());
        if (opts.mirrored) this.agents?.discard(live.conn);
      } else if (live) {
        const conn = live.conn;
        staleConn = conn;
        liveRef = () => conn.ref;
        const signal = opts.controller.signal;
        const policy = await this.policyFor(sessionId, opts.repoPath);
        if (signal.aborted) {
          aborted = true;
          if (!isSteeringAbort()) turn.text = fail('사용자가 실행을 중지했어요.', turn.text.trim());
          if (opts.mirrored) this.agents?.discard(conn);
          break;
        }
        // cancel first; a CLI that does not end the turn within the grace period is closed (the turn then ends with it)
        let killTimer: NodeJS.Timeout | undefined;
        let settled = false;
        // settles the turn even if the closed process never reports its exit (a child still holding its pipes)
        let forceEnd!: (r: AgentTurnResult) => void;
        const forced = new Promise<AgentTurnResult>((r) => { forceEnd = r; });
        const cancel = () => {
          conn.cancel();
          killTimer ??= setTimeout(() => {
            if (!conn.busy) return;
            this.agents?.discard(conn);
            forceEnd({ ok: false, cancelled: true, error: '에이전트가 멈추지 않아 프로세스를 닫았어요.' });
          }, this.deps.cancelGraceMs ?? CANCEL_GRACE_MS);
          killTimer.unref?.();
        };
        signal.addEventListener('abort', cancel, { once: true });
        // a live turn ends when it stops moving (no output, tool or answer for this long), or at the hard cap; time spent
        // waiting for the owner's answer to a card does not count
        const baseIdleMs = opts.timeoutMs ?? this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS;
        // A child's silent-turn watchdog must get its notice out before the generic silence timeout cancels the turn.
        const idleMs = opts.timeoutMs ?? (stored?.parentId ? Math.max(baseIdleMs, this.subsessions.stallThreshold + 60_000) : baseIdleMs);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { errorText ||= `시간 초과: ${spanText(idleMs)} 동안 아무 진행이 없어 멈췄어요.`; cancel(); }, idleMs);
          timer.unref?.();
        };
        arm();
        const hardTimer = setTimeout(() => { errorText ||= `시간 초과: 한 턴은 최대 ${Math.round(RUN_HARD_CAP_MS / 3_600_000)}시간까지 실행해요.`; cancel(); }, Math.max(idleMs, RUN_HARD_CAP_MS));
        hardTimer.unref?.();
        try {
          // ApiChatConnection / ApiAgentConnection keep history only in memory: when a fresh connection is created after
          // idle eviction or daemon restart (`!live.reused`), pass the full transcript (`opts.freshPrompt`) so conversation context survives.
          const effectivePrompt = !live.reused && opts.freshPrompt && (conn instanceof ApiChatConnection || conn instanceof ApiAgentConnection) ? opts.freshPrompt : runPrompt;
          const res = await Promise.race([conn.prompt({
            text: effectivePrompt, images: opts.images,
            // a closed agent's late output or asks must not touch a turn that already ended
            onEvent: (ev) => {
              if (!settled) { arm(); if (ev.kind !== 'permission') this.touchActivity(sessionId); }
              if (!settled && ev.kind !== 'permission') apply([ev]);
            },
            askPermission: (ask) => {
              if (settled) return Promise.resolve('deny' as const);
              if (timer) clearTimeout(timer);
              return this.askOwner(sessionId, turn, ask, signal, policy).finally(() => { if (!settled) arm(); });
            },
          }), forced]);
          // a fork has its own id only once the CLI said so; the desktop session's id is never taken as ours
          if (conn.ref && !(forkSession && conn.ref === resumeId)) sessionRef = conn.ref;
          else if (forkSession) this.agents?.discard(conn);
          if (res.text) resultText = res.text;
          aborted = signal.aborted || (res.cancelled === true && !errorText);
          const steering = aborted && isSteeringAbort();
          ok = res.ok && !errorText;
          shiftToolsForTrim(turn);
          let text = turn.text.trim() || resultText.trim();
          if (!ok && !steering) text = fail(aborted ? '사용자가 실행을 중지했어요.' : (errorText || res.error || '').slice(0, 1200), text);
          turn.text = text || (steering ? '새 메시지로 전환했어요.' : '작업을 마쳤어요.');
        } catch (err) {
          turn.text = `${turn.text}\n\n실행 오류: ${(err as Error)?.message ?? String(err)}`.trim();
        } finally {
          settled = true;
          clearTimeout(timer);
          clearTimeout(hardTimer);
          if (killTimer) clearTimeout(killTimer);
          signal.removeEventListener('abort', cancel);
          // asks of this turn nobody answered end with it
          for (const [id, a] of this.asks) if (a.turn === turn) { a.settle('deny', 'expired'); this.asks.delete(id); }
          // the owner's stop closes its cards; an agent that ended its turn without waiting leaves them open
          await this.subsessions.endTurn(turn, { closeCards: signal.aborted, sessionId });
          if (this.pendingCliRotate.delete(sessionId)) {
            this.agents?.discard(conn);
            this.subsessions.rotateCliTokens(sessionId);
          }
          // the owner may also continue this CLI session in its own app: never answer the next message from a stale copy
          if (opts.mirrored) this.agents?.discard(conn);
        }
      } else if (!ONE_SHOT_VENDORS.has(activeModel.vendor)) {
        ok = false;
        turn.text = fail(liveError || `${activeModel.label} 라이브 에이전트를 시작하지 못했어요.`, turn.text.trim());
      } else {
        const { bin, args, stdin } = buildInvocation(activeModel, runPrompt, {
          ...(resumeId ? { resumeId: resumeId } : {}),
          ...(opts.readOnly ? { readOnly: true } : {}),
          ...(plan ? { plan: true } : {}),
          ...(forkSession && resumeId ? { forkSession: true } : {}),
          ...(effort ? { effort } : {}),
          ...(opts.images.length ? { images: opts.images, ...(this.deps.attach ? { attachDir: this.deps.attach.dir } : {}) } : {}),
          ...(stored?.confined ? { isolated: true } : {}),
        });
        const oneShotEnv = activeModel.vendor === 'gemini'
          ? { ...(accountEnv ?? {}), NO_BROWSER: 'true' }
          : accountEnv;
        try {
          const res = await this.invoke(bin, args, { cwd: opts.repoPath, timeoutMs: opts.timeoutMs ?? this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS, signal: opts.controller.signal, onStdout: (c) => { this.touchActivity(sessionId); apply(parser.feed(c)); }, ...(stdin !== undefined ? { input: stdin } : {}), ...(oneShotEnv ? { env: oneShotEnv } : {}) });
          apply(parser.end());
          aborted = res.aborted === true || opts.controller.signal.aborted;
          const steering = aborted && isSteeringAbort();
          ok = res.ok && !errorText;
          shiftToolsForTrim(turn);
          let text = turn.text.trim() || resultText.trim();
          // a CLI that printed plain text (older builds, test doubles)
          if (!text && res.stdout.trim() && !res.stdout.trim().startsWith('{')) text = res.stdout.trim().slice(0, 20_000);
          if (!ok && !steering) text = fail(res.aborted ? '사용자가 실행을 중지했어요.' : (errorText || res.stderr.trim()).slice(0, 1200), text);
          turn.text = text || (steering ? '새 메시지로 전환했어요.' : '작업을 마쳤어요.');
        } catch (err) {
          turn.text = `${turn.text}\n\n실행 오류: ${(err as Error)?.message ?? String(err)}`.trim();
        }
      }
      // the CLI no longer has the session it was told to continue (agy after a restart: "trajectory not found"):
      // start a new CLI session once, with the full context, instead of failing every later message
      if (!ok && !aborted && resumeId && attempt === 0 && isStaleResume(`${errorText}\n${turn.text}`)) {
        console.error(`[dev-studio] ${activeModel.vendor} session ${resumeId} is gone; starting a new one`);
        if (staleConn) this.agents?.discard(staleConn);
        staleConn = undefined;
        resumeId = undefined;
        runPrompt = opts.freshPrompt ?? prompt;
        copyNote = undefined;
        turn.text = '';
        turn.tools = [];
        delete turn.usage;
        delete turn.mirrored;
        errorText = '';
        resultText = '';
        sessionRef = undefined;
        liveRef = () => undefined;
        this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: { ...turn, tools: [] } } });
        continue;
      }
      // Automatic account rotation (Claude account A → B) and cross-provider fallback when exhausted.
      if (!ok && !aborted && !opts.side && !opts.keepResume) {
        const hitLimit = detectUsageLimit(errorText || turn.text, activeModel.vendor);
        if (hitLimit) {
          const failedAcct = claudeChoice?.account ?? defaultDevAccount(activeModel.vendor, activeModel.model);
          this.recordRateLimit({
            vendor: activeModel.vendor,
            account: failedAcct,
            status: 'rejected',
            fiveHour: { utilization: 1, resetsAt: Math.floor(hitLimit.resetsAt.getTime() / 1000) },
            raw: { source: 'dev-studio', kind: hitLimit.kind, reason: hitLimit.reason, resetsAt: Math.floor(hitLimit.resetsAt.getTime() / 1000) },
            at: new Date().toISOString(),
          });
          // 1) Try another healthy account of the same vendor (Claude multi-account rotation)
          if (activeModel.vendor === 'claude' && this.deps.accountRouter?.pickClaudeAccount) {
            triedClaudeAccounts.add(failedAcct);
            const nextAcct = await this.deps.accountRouter.pickClaudeAccount([...triedClaudeAccounts]).catch(() => null);
            if (nextAcct && !triedClaudeAccounts.has(nextAcct.account)) {
              if (staleConn) this.agents?.discard(staleConn);
              staleConn = undefined;
              claudeChoice = nextAcct;
              resumeId = undefined;
              runPrompt = await appendFallbackWorkspaceState(opts.freshPrompt ?? prompt);
              turn.text = '';
              turn.tools = [];
              delete turn.usage;
              delete turn.mirrored;
              errorText = '';
              resultText = '';
              sessionRef = undefined;
              liveRef = () => undefined;
              parser = new StreamParser(activeModel.vendor);
              this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: { ...turn, tools: [] } } });
              continue;
            }
          }
          // 2) Cross-provider fallback for autonomous/bot sessions or when explicitly enabled (and wait >= 5 min)
          const allowCross = stored?.confined === true || this.deps.autoFallbackOnLimit === true;
          const waitMs = hitLimit.resetsAt.getTime() - Date.now();
          if (!providerFallbackDone && allowCross && waitMs >= AUTO_FALLBACK_MIN_WAIT_MS) {
            const fb = await pickFallbackModel(activeModel.id, {
              excludeVendors: this.deps.codexEnabled === false ? [activeModel.vendor, 'codex'] : [activeModel.vendor],
              isVendorAvailable: this.deps.accountRouter?.isVendorAvailable,
            });
            if (fb) {
              providerFallbackDone = true;
              const prevLabel = activeModel.label;
              if (staleConn) this.agents?.discard(staleConn);
              staleConn = undefined;
              activeModel = fb;
              claudeChoice = fb.vendor === 'claude' && this.deps.accountRouter?.pickClaudeAccount
                ? await this.deps.accountRouter.pickClaudeAccount([...triedClaudeAccounts]).catch(() => null)
                : null;
              resumeId = undefined;
              runPrompt = await appendFallbackWorkspaceState(opts.freshPrompt ?? prompt);
              turn.model = fb.id;
              turn.vendor = fb.vendor;
              turn.text = '';
              turn.tools = [];
              delete turn.usage;
              delete turn.mirrored;
              errorText = '';
              resultText = '';
              sessionRef = undefined;
              liveRef = () => undefined;
              parser = new StreamParser(fb.vendor);
              this.inFlight.set(turn.id, { sessionId, vendor: fb.vendor, ref: () => liveRef() ?? sessionRef });
              fallbackNote = {
                id: `s-${crypto.randomUUID().slice(0, 8)}`, role: 'system', at: new Date().toISOString(), status: 'done',
                text: `${prevLabel} 사용 한도에 도달해 ${fb.label}(으)로 자동 전환해서 이어가요.`,
              };
              this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: { ...turn, tools: [] } } });
              continue;
            }
          }
        }
      }
      break;
    }
    // a CLI that ignored --fork-session wrote into the owner's own conversation: nothing was copied
    if (forkSession && sessionRef === resumeId) sessionRef = undefined;
    const steering = aborted && (opts.controller.signal.reason === 'steering' || run?.steering === true);
    turn.status = ok || steering ? 'done' : 'error';
    if (!ok && aborted && !steering) turn.aborted = true;
    turn.at = new Date().toISOString();
    if (!turn.usage) {
      const partial = parser.partialUsage();
      if (partial) turn.usage = partial;
    }
    turn.usage = { ...(turn.usage ?? {}), durationMs: turn.usage?.durationMs ?? Date.now() - started };
    for (const t of turn.tools ?? []) if (t.status === 'running') t.status = ok ? 'done' : 'error';
    if (!turn.tools?.length) delete turn.tools;
    const snap = opts.repoPath && !opts.readOnly ? await gitSnapshot(opts.repoPath) : null;
    let noteTurn: DevTurn | undefined;
    if (snap?.diffStat) turn.diffStat = snap.diffStat;
    try { opts.finalize?.(turn); } catch { /* the turn is stored as is */ }

    const detectedLimit = !ok && !aborted && !opts.side && !opts.keepResume
      ? detectUsageLimit(errorText || turn.text, activeModel.vendor)
      : null;
    if (detectedLimit) {
      // Feed Dev Studio usage-limit hits into rate-limit telemetry & backpressure immediately.
      this.recordRateLimit({
        vendor: activeModel.vendor,
        account: claudeChoice?.account ?? turn.usage?.account ?? defaultDevAccount(activeModel.vendor, activeModel.model),
        status: 'rejected',
        fiveHour: { utilization: 1, resetsAt: Math.floor(detectedLimit.resetsAt.getTime() / 1000) },
        raw: { source: 'dev-studio', kind: detectedLimit.kind, reason: detectedLimit.reason, resetsAt: Math.floor(detectedLimit.resetsAt.getTime() / 1000) },
        at: turn.at,
      });
    }
    let nextUsageLimit: DevUsageLimitState | undefined;
    this.recordTurnUsage({
      sessionId, sessionTitle: stored?.title, repoPath: opts.repoPath, worktree: stored?.worktree,
      turn, model: activeModel, ...(claudeChoice ? { account: claudeChoice.account } : {}),
      ok, ...(errorText ? { errorText } : !ok ? { errorText: turn.text.slice(0, 300) } : {}),
    });
    await this.withSession(sessionId, async () => {
      const latest = await loadStudioSession(this.deps.axHome, sessionId);
      if (!latest) return;
      if (fallbackNote) latest.turns.push(fallbackNote);
      latest.turns.push(turn);
      if (providerFallbackDone) {
        latest.model = activeModel.id;
        latest.participants = [...new Set([...(latest.participants ?? [latest.model]), activeModel.id])];
      }
      if (copyNote && !latest.copyOf && sessionRef) {
        latest.copyOf = copyNote;
        // after the answer (apps already show that turn live): the note reads as "from here on"
        noteTurn = {
          id: `s-${crypto.randomUUID().slice(0, 8)}`, role: 'system', at: turn.at, status: 'done',
          text: copyNote === 'claude-desktop'
            ? '이 대화는 앱 전용 사본으로 이어가고 있어요. Claude 데스크톱 앱에는 보이지 않아요(데스크톱 대화는 그대로예요).'
            : 'Antigravity 앱의 대화는 이어받을 수 없어 앱 전용 새 대화로 이어가고 있어요(앞 내용은 전달했어요). Antigravity 앱에는 보이지 않아요.',
        };
        latest.turns.push(noteTurn);
      }
      if (sessionRef && !opts.keepResume) latest.resume = { ...(latest.resume ?? {}), [activeModel.vendor]: sessionRef };
      if (ok && opts.projectBlockHash && !opts.keepResume && isCoordinatorCapableModel(activeModel.id, { source: latest.source })) {
        latest.projectBlockHash = { ...(latest.projectBlockHash ?? {}), [activeModel.vendor]: opts.projectBlockHash };
      }
      if (!opts.side && !opts.keepResume) {
        if (ok) {
          delete latest.usageLimit;
          delete latest.resumeAttempts;
        } else if (detectedLimit) {
          const suggestion = suggestFallbackModel(activeModel.id, this.deps.codexEnabled === false ? ['codex'] : []);
          nextUsageLimit = {
            ...buildUsageLimitState({ vendor: activeModel.vendor, model: activeModel.id, detected: detectedLimit, previous: latest.usageLimit }),
            ...(suggestion ? { fallbackModel: suggestion.id, fallbackReason: `${suggestion.label}(으)로 바로 전환할 수 있어요.` } : {}),
          };
          latest.usageLimit = nextUsageLimit;
        }
      }
      latest.updatedAt = turn.at;
      await saveStudioSession(this.deps.axHome, latest);
    }).finally(() => { this.inFlight.delete(turn.id); this.journal.end(turn.id); });
    if (!opts.side && !opts.keepResume) {
      if (ok) this.cancelUsageLimitTimer(sessionId);
      else if (nextUsageLimit) this.scheduleUsageLimitContinue(sessionId, nextUsageLimit);
    }
    const r = this.active.get(sessionId);
    if (r?.turn === turn) delete r.turn;
    r?.side?.delete(turn);
    // (opts.controller belongs to this run; the slot itself is released by the caller)
    const { mirrored: _m, ...pub } = turn;
    if (fallbackNote) this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: fallbackNote } });
    this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: pub } });
    if (noteTurn) this.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn: noteTurn } });
    this.changed(sessionId);
    return { ok, text: turn.text, ...(sessionRef ? { sessionRef } : {}), ...(aborted ? { aborted } : {}), turn };
  }

  /**
   * One read-only structured review call (the `review` action and collab review steps): the reviewer answers the
   * review JSON schema. `ok:false` = the CLI failed (aborted / timed out / error), with a plain Korean `error`.
   */
  async reviewCall(reviewer: DevModelOption, prompt: string, opts: { repoPath: string; signal: AbortSignal; timeoutMs?: number; sessionId?: string }): Promise<{ ok: boolean; review: DevReviewPayload; error?: string; aborted?: boolean; valid?: boolean; usage?: DevTurnUsage }> {
    const started = Date.now();
    if (reviewer.vendor === 'codex' && this.deps.codexEnabled === false) {
      const error = '이 노드에서는 Codex가 꺼져 있어요. config.json의 codex.enabled를 확인해 주세요.';
      return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: 0 } };
    }
    if (reviewer.vendor === 'kimi' && !reviewer.model) {
      const error = 'Kimi CLI(kimi:default)는 원샷 코드 리뷰를 지원하지 않아요. API 모델(kimi:kimi-k2.5)을 선택해 주세요.';
      return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: 0 } };
    }
    if (isApiVendor(reviewer.vendor)) {
      if (!this.deps.apiCaller) {
        if (this.deps.apiDisabledReason) {
          return { ok: false, review: { verdict: 'comment', summary: this.deps.apiDisabledReason, issues: [] }, error: this.deps.apiDisabledReason, usage: { durationMs: 0 } };
        }
        if (!this.deps.providerKey) {
          const error = `${reviewer.label} API 키가 설정되지 않았어요. 키체인 또는 앱 AI 연결에서 키를 넣어 주세요.`;
          return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: 0 } };
        }
      }
      if (this.deps.checkApiBudget) {
        let budgetOk: boolean;
        try {
          budgetOk = await this.deps.checkApiBudget(reviewer.vendor, opts.signal);
        } catch (err) {
          if (opts.signal.aborted) {
            const error = '사용자가 실행을 중지했어요.';
            return { ok: false, aborted: true, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: Date.now() - started } };
          }
          if (isHubUnreachableError(err)) {
            return { ok: false, review: { verdict: 'comment', summary: err.message, issues: [] }, error: err.message, usage: { durationMs: Date.now() - started } };
          }
          const error = `${reviewer.label} 예산 확인 중 오류가 발생했어요.`;
          return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: Date.now() - started } };
        }
        if (!budgetOk) {
          const error = `${reviewer.label} 일일·월간 예산 한도에 도달했어요.`;
          return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: 0 } };
        }
      }
      const timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
      try {
        // Mask secrets/PII before sending code diffs to external API providers (models.yaml allowed_sensitivity: [masked, public]).
        const maskedPrompt = maskSensitiveText(prompt);
        const system = 'You are a strict senior code reviewer. Reply with JSON matching the schema.';
        const schema = JSON.parse(REVIEW_JSON_SCHEMA) as Record<string, unknown>;
        const out = this.deps.apiCaller
          ? await this.deps.apiCaller.review({
              vendor: reviewer.vendor,
              model: reviewer.model,
              system,
              prompt: maskedPrompt,
              schema,
              timeoutMs,
              signal: opts.signal,
              ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
            })
          : await runOpenAiCompat({
              spec: { vendor: reviewer.vendor, model: reviewer.model },
              tier: 'A',
              agent: 'dev-studio',
              purpose: 'devstudio.review',
              sensitivity: 'masked',
              system,
              prompt: maskedPrompt,
              schema,
              timeoutMs,
            }, {
              vendor: reviewer.vendor,
              key: await this.deps.providerKey!(reviewer.vendor).catch(() => undefined),
              ...(this.deps.apiBaseUrl ? { baseUrl: this.deps.apiBaseUrl(reviewer.vendor) } : {}),
              timeoutMs,
              signal: opts.signal,
              fetch: this.deps.fetch ?? globalThis.fetch,
            });
        const acct = defaultAccountForVendor(reviewer.vendor);
        const usage: DevTurnUsage = {
          ...(out.tokensIn ? { inputTokens: out.tokensIn } : {}),
          ...(out.tokensOut ? { outputTokens: out.tokensOut } : {}),
          ...(out.cacheReadTokens ? { cacheReadTokens: out.cacheReadTokens } : {}),
          ...(out.cacheWriteTokens ? { cacheWriteTokens: out.cacheWriteTokens } : {}),
          ...(out.reasoningTokens ? { reasoningTokens: out.reasoningTokens } : {}),
          ...(out.costUsd ? { costUsd: out.costUsd } : {}),
          ...(out.costKrw ? { estKrw: out.costKrw } : {}),
          durationMs: Date.now() - started,
          ...(acct ? { account: acct } : {}),
        };
        if (opts.signal.aborted) {
          const error = '사용자가 실행을 중지했어요.';
          return { ok: false, aborted: true, review: { verdict: 'comment', summary: error, issues: [] }, error, usage };
        }
        if (!out.ok || !out.output) {
          const error = `검토 실행 실패: ${out.error ?? '응답이 없어요.'}`;
          return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage };
        }
        const strict = parseReviewStrict(JSON.stringify(out.output));
        return { ok: true, review: strict ?? parseReviewResponse(JSON.stringify(out.output)), valid: strict !== null, usage };
      } catch (err) {
        if (opts.signal.aborted) {
          const error = '사용자가 실행을 중지했어요.';
          return { ok: false, aborted: true, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: Date.now() - started } };
        }
        const error = `검토 오류: ${(err as Error)?.message ?? String(err)}`;
        return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: Date.now() - started } };
      }
    }
    if (!ONE_SHOT_REVIEW_VENDORS.has(reviewer.vendor)) {
      const error = `${reviewer.label}는 원샷 코드 리뷰를 지원하지 않아요.`;
      return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: 0 } };
    }
    const { bin, args, stdin } = buildInvocation(reviewer, prompt, { readOnlyJsonSchema: REVIEW_JSON_SCHEMA });
    const reviewEnv = reviewer.vendor === 'opencode'
      ? { OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","webfetch":"deny"}', OPENCODE_ENABLE_QUESTION_TOOL: 'false' }
      : reviewer.vendor === 'gemini'
        ? { NO_BROWSER: 'true' }
        : undefined;
    try {
      const res = await this.invoke(bin, args, {
        cwd: opts.repoPath,
        timeoutMs: opts.timeoutMs ?? REVIEW_TIMEOUT_MS,
        signal: opts.signal,
        ...(stdin !== undefined ? { input: stdin } : {}),
        ...(reviewEnv ? { env: reviewEnv } : {}),
      });
      let out = res.stdout;
      let usage: DevTurnUsage | undefined;
      if (reviewer.vendor === 'codex' || reviewer.vendor === 'opencode') {
        const p = new StreamParser(reviewer.vendor);
        const evs = [...p.feed(res.stdout), ...p.end()];
        out = p.answer || res.stdout;
        const rev = evs.find((e): e is Extract<RunEvent, { kind: 'result' }> => e.kind === 'result' && Boolean(e.usage));
        if (rev?.usage) usage = rev.usage;
      } else {
        usage = extractOneShotUsage(reviewer.vendor, res.stdout);
      }
      const durationMs = usage?.durationMs ?? Date.now() - started;
      usage = { ...(usage ?? {}), durationMs };
      if (!res.ok) {
        const error = res.aborted ? '사용자가 실행을 중지했어요.' : `검토 실행 실패: ${(res.stderr || res.stdout).trim().slice(0, 500) || '응답이 없어요.'}`;
        return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, ...(res.aborted ? { aborted: true } : {}), usage };
      }
      const strict = parseReviewStrict(out);
      return { ok: true, review: strict ?? parseReviewResponse(out), valid: strict !== null, usage };
    } catch (err) {
      const error = `검토 오류: ${(err as Error)?.message ?? String(err)}`;
      return { ok: false, review: { verdict: 'comment', summary: error, issues: [] }, error, usage: { durationMs: Date.now() - started } };
    }
  }

  /** Adds a `role:'message'` turn from another session; `run` makes the primary model answer it (background). */
  async message(input: { toSessionId: string; text: string; from?: { sessionId: string; title: string; host: HostId }; run?: boolean }): Promise<{ turn: DevTurn; running: boolean }> {
    const delGen = this.deleteGen.get(input.toSessionId) ?? 0;
    const loaded = await this.load(input.toSessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '받는 세션을 찾지 못했어요.' });
    const text = input.text.trim().slice(0, 8000);
    if (!text) throw Object.assign(new Error('shape'), { status: 400, code: 'invalid_input', easy: '메시지를 적어 주세요.' });
    // a run needs an allowed repo: refuse before the message is stored
    if (input.run) this.runDir(loaded.summary.repoPath || '');
    const turn: DevTurn = {
      id: `m-${crypto.randomUUID().slice(0, 8)}`, role: 'message', text, at: new Date().toISOString(), status: 'done',
      from: input.from ?? { sessionId: '', title: '사용자', host: this.hostId },
    };
    await this.withSession(input.toSessionId, async () => {
      if ((this.deleteGen.get(input.toSessionId) ?? 0) !== delGen) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '받는 세션을 찾지 못했어요.' });
      const overlay = await this.ensureOverlay(input.toSessionId, {
        title: loaded.summary.title, repoPath: loaded.summary.repoPath, model: loaded.summary.model, externalId: loaded.externalId,
        participants: loaded.summary.participants,
      });
      overlay.turns.push(turn);
      overlay.unreadMessages = (overlay.unreadMessages ?? 0) + 1;
      overlay.updatedAt = turn.at;
      await saveStudioSession(this.deps.axHome, overlay);
    });
    this.bus.emit(input.toSessionId, { type: 'turn', data: { sessionId: input.toSessionId, turn } });
    this.changed(input.toSessionId);
    if (!input.run) return { turn, running: false };
    try {
      // Messages originating from another session are automated agent-to-agent wakes (`fromAgent: true`):
      // they preserve owner-only state (`needs_owner`, `paused`, `usageLimit` until a turn succeeds) and mark
      // the user turn `automated: true` without attaching `from` to the user bubble (the `role:'message'` turn
      // above already carries `from`).
      const fromOtherSession = Boolean(input.from?.sessionId);
      await this.send({
        sessionId: input.toSessionId,
        prompt: `다른 세션 "${turn.from?.title ?? ''}"에서 메시지가 왔어요. 읽고 답해 주세요(답은 그 세션에 전달돼요):\n\n${text}`,
      }, fromOtherSession ? { fromAgent: true } : {});
    } catch (e) {
      // already running: the message stays in the transcript, nobody answers it now
      if ((e as { code?: string }).code === 'busy') return { turn, running: false };
      throw e;
    }
    return { turn, running: true };
  }

  async markRead(sessionId: string): Promise<void> {
    await this.withSession(sessionId, async () => {
      const o = await loadStudioSession(this.deps.axHome, sessionId);
      if (!o?.unreadMessages) return;
      o.unreadMessages = 0;
      await saveStudioSession(this.deps.axHome, o);
    });
  }

  async setParticipants(sessionId: string, model: string, add: boolean): Promise<string[]> {
    const delGen = this.deleteGen.get(sessionId) ?? 0;
    const loaded = await this.load(sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    const id = resolveDevModel(model).id;
    return this.withSession(sessionId, async () => {
      if ((this.deleteGen.get(sessionId) ?? 0) !== delGen) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      const overlay = await this.ensureOverlay(sessionId, {
        title: loaded.summary.title, repoPath: loaded.summary.repoPath, model: loaded.summary.model, externalId: loaded.externalId,
        participants: loaded.summary.participants,
      });
      const cur = overlay.participants?.length ? overlay.participants : [overlay.model];
      let next = add ? [...new Set([...cur, id])] : cur.filter((p) => p !== id);
      if (!next.length) next = [overlay.model];
      overlay.participants = next;
      if (!next.includes(overlay.model)) overlay.model = next[0]!;
      overlay.updatedAt = new Date().toISOString();
      await saveStudioSession(this.deps.axHome, overlay);
      this.changed(sessionId);
      return next;
    });
  }

  /** Child session from a parent: own worktree + branch on the same host, parentId set, first turn started. */
  async fork(input: {
    parentId: string;
    prompt: string;
    model?: string;
    repoPath?: string;
    worktree?: boolean;
    branch?: string;
    title?: string;
    images?: string[];
    withContext?: boolean;
    reportTo?: string;
    projectId?: string;
    background?: boolean;
    fromAgent?: boolean;
    feature?: string;
    workerRole?: DevWorkerRole;
    orchTask?: { runId: string; taskId: string };
  }): Promise<StoredStudioSession> {
    const parent = await this.load(input.parentId);
    if (!parent) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '부모 세션을 찾지 못했어요.' });
    const repoPath = input.repoPath || parent.summary.repoPath;
    this.checkRepo(repoPath);
    const title = (input.title?.trim() || input.prompt.replace(/\s+/g, ' ').trim()).slice(0, 72) || '하위 작업';
    const projectId = input.projectId ?? parent.overlay?.projectId ?? parent.summary.projectId;
    // Per owner rule (2026-12-15): children are always created in `auto` mode — never inherit `ask`/`plan`
    // from the parent, and manual owner forks stay `auto` too (no owner approval cards on child sessions).
    // an agent's proposal carries a brief written for the child: the parent's chat would only be noise
    const parentContext = input.withContext === false ? '' : transcriptContext(parent.turns, 6000);
    const prompt = parentContext
      ? `부모 세션 "${parent.summary.title}"의 최근 대화:\n${parentContext}\n\n---\n\n이 하위 세션에서 할 일:\n${input.prompt.trim()}`
      : input.prompt.trim();
    return this.create({
      repoPath, prompt, title, models: [input.model || parent.summary.model],
      worktree: input.worktree !== false, ...(input.branch ? { branch: input.branch } : {}), parentId: input.parentId,
      ...(input.reportTo ? { reportTo: input.reportTo } : {}),
      ...(input.images ? { images: input.images } : {}),
      ...(projectId ? { projectId } : {}),
      ...(input.background ? { background: true } : {}),
      ...(input.fromAgent ? { fromAgent: true } : {}),
      ...(input.feature ? { feature: input.feature } : {}),
      ...(input.workerRole ? { workerRole: input.workerRole } : {}),
      ...(input.orchTask ? { orchTask: input.orchTask } : {}),
    });
  }

  /** Calls a DIFFERENT model inside the same session to review recent turns + live git diff. */
  async review(input: { sessionId: string; reviewerModelId: string; focus?: string; repoPath?: string }): Promise<void> {
    const run = this.reserve(input.sessionId, 'reviewing');
    try {
      await this.startReview(input, run);
    } catch (e) {
      this.release(input.sessionId, run);
      throw e;
    }
  }

  private async startReview(input: { sessionId: string; reviewerModelId: string; focus?: string; repoPath?: string }, run: ActiveRun): Promise<void> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0;
    const loaded = await this.load(input.sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    const repoPath = this.runDir(input.repoPath || loaded.summary.repoPath || '');
    const reviewer = resolveDevModel(input.reviewerModelId);
    const now = new Date().toISOString();
    const targetTurnId = loaded.turns.filter((t) => t.role === 'assistant').at(-1)?.id;
    const placeholder: DevTurn = { id: `r-${crypto.randomUUID().slice(0, 8)}`, role: 'review', model: reviewer.id, vendor: reviewer.vendor, text: `${reviewer.label} 교차 검토 중…`, at: now, status: 'running' };
    run.turn = placeholder;
    if (loaded.overlay?.collab?.status === 'needs_owner' && loaded.overlay.collab.stage !== 'approval') {
      await this.collab.resolveNeedsOwner(input.sessionId, {
        status: 'done',
        includeApproval: false,
        detail: '새 검토가 시작돼 확인 필요 상태를 정리했어요.',
        reason: 'new_turn',
      }).catch(() => undefined);
    }
    await this.withSession(input.sessionId, async () => {
      if (run.controller.signal.aborted) throw Object.assign(new Error('aborted'), { status: 409, code: 'aborted', easy: '실행이 중지됐어요.' });
      if ((this.deleteGen.get(input.sessionId) ?? 0) !== delGen) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
      const overlay = await this.ensureOverlay(input.sessionId, { title: loaded.summary.title, repoPath, model: loaded.summary.model, externalId: loaded.externalId, participants: loaded.summary.participants });
      overlay.updatedAt = now;
      await saveStudioSession(this.deps.axHome, overlay);
    });
    this.bus.emit(input.sessionId, { type: 'turn', data: { sessionId: input.sessionId, turn: placeholder } });
    this.setStatus(input.sessionId, 'reviewing');

    const recentTurns = loaded.turns.slice(-8).map((t) => `[${t.role} · ${t.model ?? ''}] ${t.text.slice(0, 1200)}`).join('\n\n');
    const REVIEW_LOCKFILE_EXCLUDES = [
      ':!package-lock.json',
      ':!pnpm-lock.yaml',
      ':!yarn.lock',
      ':!bun.lockb',
      ':!bun.lock',
      ':!Cargo.lock',
      ':!Podfile.lock',
      ':!Package.resolved',
      ':!poetry.lock',
      ':!Gemfile.lock',
      ':!go.sum',
    ];
    const snap = await gitSnapshot(repoPath);
    const worktreeDiff = (await gitCmd(repoPath, ['diff', 'HEAD', '--', '.', ...REVIEW_LOCKFILE_EXCLUDES], 8000).catch(() => '')).trim();
    let branchDiff = '';
    try {
      const curBranch = (await gitCmd(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000)).trim();
      if (curBranch && curBranch !== 'HEAD' && curBranch !== 'main' && curBranch !== 'master') {
        let baseRef = '';
        for (const cand of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
          const ok = await gitCmd(repoPath, ['rev-parse', '--verify', '--quiet', cand], 2000).then((s) => Boolean(s.trim()), () => false);
          if (ok) { baseRef = cand; break; }
        }
        if (baseRef) {
          branchDiff = (await gitCmd(repoPath, ['diff', `${baseRef}...HEAD`, '--', '.', ...REVIEW_LOCKFILE_EXCLUDES], 8000).catch(() => '')).trim();
        }
      }
    } catch { /* non-git or single-commit repo */ }
    const combinedDiff = [
      branchDiff ? `### Committed branch diff:\n${branchDiff.slice(0, 12_000)}` : '',
      worktreeDiff ? `### Working tree diff:\n${worktreeDiff.slice(0, 8_000)}` : (!branchDiff && snap.diff ? snap.diff.slice(0, 16_000) : ''),
    ].filter(Boolean).join('\n\n');
    const reviewPrompt = [
      '당신은 시니어 코드 리뷰어입니다. 다른 모델이 진행한 세션과 현재 git diff를 읽기 전용으로 교차 검토하세요.',
      '반드시 JSON 스키마에 맞춰 verdict("approved" | "changes_requested" | "comment"), summary(한국어 핵심 요약), issues([{ severity, file?, detail }])만 반환하세요.',
      input.focus?.trim() ? `중점 검토 요청: ${input.focus.trim()}` : '',
      `레포: ${loaded.summary.repoName} (${repoPath})`,
      snap.status ? `git status:\n${snap.status}` : '',
      combinedDiff ? `git diff:\n${combinedDiff.slice(0, 16_000)}` : '(현재 작업 트리 및 브랜치에 diff 없음 — 최근 대화와 구현 내용을 검토)',
      `최근 세션 대화:\n${recentTurns}`,
    ].filter(Boolean).join('\n\n');
    const chain = (async () => {
      const turn = placeholder;
      try {
        const res = await this.reviewCall(reviewer, reviewPrompt, { repoPath, signal: run.controller.signal, sessionId: input.sessionId });
        const result: Partial<DevTurn> = {
          review: { ...res.review, ...(targetTurnId ? { targetTurnId } : {}) },
          text: res.review.summary,
          status: res.ok ? 'done' : 'error',
          ...(res.usage ? { usage: res.usage } : {}),
          // the owner stopped the review: an 'error' turn that is not a failure (lastTurnStatus 'stopped')
          ...(!res.ok && (res.aborted || run.controller.signal.aborted) ? { aborted: true } : {}),
          at: new Date().toISOString(),
        };
        const finishedTurn: DevTurn = { ...turn, ...result };
        this.recordTurnUsage({
          sessionId: input.sessionId, sessionTitle: loaded.summary.title, repoPath, worktree: loaded.summary.worktree,
          turn: finishedTurn, model: reviewer, ok: res.ok, ...(res.error ? { errorText: res.error } : {}),
        });
        result.usage = finishedTurn.usage;
        // Store first, then show it as finished: the live turn stays `running` until the review is on disk, so an
        // applyReview right after it is "done" always finds it (was a 404 race).
        try {
          await this.withSession(input.sessionId, async () => {
            const latest = await loadStudioSession(this.deps.axHome, input.sessionId);
            if (!latest) return;
            latest.turns.push({ ...turn, ...result });
            latest.updatedAt = result.at!;
            await saveStudioSession(this.deps.axHome, latest);
          });
        } finally {
          Object.assign(turn, result);
        }
      } finally {
        this.release(input.sessionId, run);
        this.bus.emit(input.sessionId, { type: 'turn', data: { sessionId: input.sessionId, turn } });
        this.setStatus(input.sessionId, this.isRunning(input.sessionId) ? this.status(input.sessionId) : 'idle');
      }
    })();
    this.track(chain);
  }

  /** Feeds a review turn's issues right back into the coding model in the same session, queueing cleanly on busy and deduplicating identical reviewTurnId. */
  async applyReview(input: { sessionId: string; reviewTurnId: string; executorModelId?: string }): Promise<{ queued?: DevQueuedMessage; queue?: DevQueuedMessage[]; deduplicated?: boolean }> {
    const delGen = this.deleteGen.get(input.sessionId) ?? 0;
    const loaded = await this.load(input.sessionId);
    if (!loaded || (this.deleteGen.get(input.sessionId) ?? 0) !== delGen) {
      throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    }
    const rev = loaded.turns.find((t) => t.id === input.reviewTurnId && t.role === 'review');
    if (!rev) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '검토 결과를 찾지 못했어요.' });
    const issuesText = (rev.review?.issues ?? [])
      .map((i, idx) => `${idx + 1}. [${i.severity.toUpperCase()}]${i.file ? ` ${i.file}:` : ''} ${i.detail}`)
      .join('\n');
    const prompt = [
      `${resolveDevModel(rev.model).label} 교차 검토 결과를 반영해서 코드를 수정하고 검증해 주세요.`,
      `검토 요약: ${rev.review?.summary ?? rev.text}`,
      ...(issuesText ? [`지적 항목:\n${issuesText}`] : []),
    ].join('\n\n');
    const model = input.executorModelId || loaded.overlay?.model || loaded.summary.model;
    const isReviewInFlight = () =>
      this.active.get(input.sessionId)?.reviewTurnId === input.reviewTurnId
      || this.drainingReviews.get(input.sessionId) === input.reviewTurnId;
    if (isReviewInFlight()) {
      return { deduplicated: true };
    }
    const isReviewQueued = () =>
      [...this.queuedReviews.values()].some((v) => v.sessionId === input.sessionId && v.reviewTurnId === input.reviewTurnId)
      || (loaded.overlay?.queue?.some((x) => x.reviewTurnId === input.reviewTurnId) ?? false);
    const queueIt = async (): Promise<{ queued?: DevQueuedMessage; queue?: DevQueuedMessage[]; deduplicated?: boolean }> => {
      if (isReviewInFlight()) {
        return { deduplicated: true };
      }
      const { result, queue } = await this.editQueue(input.sessionId, (q, _s, ctl) => {
        if (isReviewInFlight()) {
          ctl.skipSave();
          return { deduplicated: true as const, item: undefined };
        }
        const existing = q.find((x) => x.reviewTurnId === input.reviewTurnId || this.queuedReviews.get(x.id)?.reviewTurnId === input.reviewTurnId);
        if (existing) {
          ctl.skipSave();
          return { deduplicated: true as const, item: existing };
        }
        if (q.length >= QUEUE_MAX) {
          throw Object.assign(new Error('queue_full'), { status: 409, code: 'queue_full', easy: `대기 메시지는 ${QUEUE_MAX}개까지예요.` });
        }
        const item: DevQueuedMessage = {
          id: `q-${crypto.randomUUID().slice(0, 8)}`, text: prompt, at: new Date().toISOString(),
          ...(model ? { model } : {}),
          reviewTurnId: input.reviewTurnId,
        };
        q.push(item);
        return { deduplicated: false as const, item };
      }, {
        expectedDeleteGen: delGen,
        onSaved: (res) => {
          if (!res.deduplicated && res.item) {
            this.queuedReviews.set(res.item.id, { sessionId: input.sessionId, reviewTurnId: input.reviewTurnId });
          }
        },
      });
      if (!result.deduplicated && !this.isRunning(input.sessionId)) this.track(this.drain(input.sessionId));
      return {
        ...(result.deduplicated ? { deduplicated: true } : {}),
        ...(result.item ? { queued: result.item, queue } : {}),
      };
    };
    if (this.isRunning(input.sessionId) || this.draining.has(input.sessionId) || isReviewQueued()) return queueIt();
    if ((this.deleteGen.get(input.sessionId) ?? 0) !== delGen) {
      throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    }
    try {
      await this.send({ sessionId: input.sessionId, prompt, model }, { reviewTurnId: input.reviewTurnId });
      return {};
    } catch (e) {
      if ((e as { code?: string }).code === 'busy') return queueIt();
      throw e;
    }
  }
}

/** Extracts token/cost usage from a one-shot `--output-format json` review response (Claude or agy). */
export function extractOneShotUsage(vendor: Vendor, stdout: string): DevTurnUsage | undefined {
  const s = stdout.trim();
  const start = s.indexOf('{');
  if (start < 0) return undefined;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(s.slice(start)) as Record<string, unknown>; } catch { return undefined; }
  const u = (obj.usage && typeof obj.usage === 'object' ? obj.usage : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  if (vendor === 'claude') {
    const baseIn = n(u.input_tokens);
    const cr = n(u.cache_read_input_tokens);
    const cw = n(u.cache_creation_input_tokens);
    const totalIn = baseIn !== undefined || cr !== undefined || cw !== undefined ? (baseIn ?? 0) + (cr ?? 0) + (cw ?? 0) : undefined;
    const out = n(u.output_tokens);
    const costUsd = n(obj.total_cost_usd);
    const durationMs = n(obj.duration_ms);
    const res: DevTurnUsage = {
      ...(totalIn !== undefined ? { inputTokens: totalIn } : {}),
      ...(out !== undefined ? { outputTokens: out } : {}),
      ...(cr !== undefined && cr > 0 ? { cacheReadTokens: cr } : {}),
      ...(cw !== undefined && cw > 0 ? { cacheWriteTokens: cw } : {}),
      ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
    return Object.keys(res).length ? res : undefined;
  }
  if (vendor === 'gemini') {
    const stats = obj.stats && typeof obj.stats === 'object' ? (obj.stats as Record<string, unknown>) : undefined;
    const models = stats?.models && typeof stats.models === 'object' ? (stats.models as Record<string, { tokens?: Record<string, unknown> }>) : undefined;
    if (models) {
      let inTok = 0; let outTok = 0; let cacheRead = 0; let thoughts = 0;
      for (const m of Object.values(models)) {
        const t = m?.tokens ?? {};
        inTok += n(t.prompt) ?? n(t.input) ?? 0;
        const th = n(t.thoughts) ?? 0;
        thoughts += th;
        outTok += (n(t.candidates) ?? 0) + th;
        cacheRead += n(t.cached) ?? n(t.cached_tokens) ?? n(t.cache_read_tokens) ?? 0;
      }
      const res: DevTurnUsage = {
        ...(inTok > 0 ? { inputTokens: inTok } : {}),
        ...(outTok > 0 ? { outputTokens: outTok } : {}),
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        ...(thoughts > 0 ? { reasoningTokens: thoughts } : {}),
      };
      return Object.keys(res).length ? res : undefined;
    }
  }
  const inTok = n(u.input_tokens);
  const think = n(u.thinking_tokens);
  const rawOut = n(u.output_tokens);
  const out = rawOut !== undefined || think !== undefined ? (rawOut ?? 0) + (think ?? 0) : undefined;
  const cr = n(u.cache_read_tokens);
  const cw = n(u.cache_creation_tokens) ?? n(u.cache_write_tokens);
  const secs = n(obj.duration_seconds);
  const res: DevTurnUsage = {
    ...(inTok !== undefined ? { inputTokens: inTok } : {}),
    ...(out !== undefined ? { outputTokens: out } : {}),
    ...(cr !== undefined && cr > 0 ? { cacheReadTokens: cr } : {}),
    ...(cw !== undefined && cw > 0 ? { cacheWriteTokens: cw } : {}),
    ...(think !== undefined && think > 0 ? { reasoningTokens: think } : {}),
    ...(secs !== undefined ? { durationMs: Math.round(secs * 1000) } : {}),
  };
  return Object.keys(res).length ? res : undefined;
}

export function parseReviewResponse(stdout: string): DevReviewPayload {
  return parseReviewStrict(stdout) ?? { verdict: 'comment', summary: stdout.trim().slice(0, 1400) || '검토 응답을 해석하지 못했어요.', issues: [] };
}

/** The review JSON when the answer really matches the schema; null otherwise (collab pipelines fail closed on it). */
export function parseReviewStrict(stdout: string): DevReviewPayload | null {
  const tryParse = (raw: unknown): DevReviewPayload | null => {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const candidate = rec.structured_output ?? rec.result ?? rec.response ?? rec;
    if (typeof candidate === 'string') {
      const inner = extractStructuredJson(candidate);
      const p = ReviewOutSchema.safeParse(inner);
      if (p.success) return p.data;
    }
    const direct = ReviewOutSchema.safeParse(candidate);
    return direct.success ? direct.data : null;
  };
  try {
    const hit = tryParse(JSON.parse(stdout));
    if (hit) return hit;
  } catch { /* fall through */ }
  try {
    return tryParse(extractStructuredJson(stdout));
  } catch {
    return null;
  }
}

/** One program with plain arguments: no chaining, pipes, substitution, redirection, background or line breaks. */
export function isSimpleCommand(cmd: string): boolean {
  const c = cmd.trim();
  return !!c && !/[;&|`<>\n\r]|\$\(|\$\{/.test(c);
}

/**
 * What "이 세션 동안 허용" covers: the same tool and, for commands, the same program (first word) — only for a simple
 * command (`npm i x` may allow `npm test` later, never `npm -v && curl …`). null: this ask can only be allowed once.
 */
export function permissionKey(p: { tool: string; title: string; kind: string; command?: string }): string | null {
  if (p.kind !== 'execute') return p.tool;
  const cmd = p.command ?? p.title;
  if (!isSimpleCommand(cmd)) return null;
  return `${p.tool}:${cmd.trim().split(/\s+/)[0] ?? ''}`;
}

/** Type re-export for callers that only need the tool shape. */
export type { DevTool };
