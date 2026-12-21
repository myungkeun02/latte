/**
 * One internal shape for a long-lived coding agent process, whatever its protocol:
 *   - Claude Code: `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`
 *   - Codex:       `codex app-server` (JSON-RPC 2.0 over stdio)
 *   - Antigravity: `agy acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio)
 * The runner only sees `AgentConnection` and `AgentEvent`; the app sees the same DevStream events as before plus
 * `permission`. Official binaries only, started as they ship; we never read or copy their login tokens.
 */
import type { RunEvent } from '../stream-parse.js';
import type { McpServerSpec } from './subsession-broker.js';
import type { DevEffort, DevModelOption, DevRateLimitReading, Vendor } from '../types.js';

/** What the agent wants to do and is waiting for the owner to allow. */
export interface PermissionAsk {
  /** Our id for this ask (unique per connection). */
  id: string;
  /** Normalized tool name (Bash, Edit, Write…). */
  tool: string;
  /** One line for the card: the command, the file… */
  title: string;
  /** Longer detail (command with cwd, diff preview…), clipped. */
  detail?: string;
  /** The full command line for `execute` asks (what "이 세션 동안 허용" is checked against; never clipped). */
  command?: string;
  /** Where the command runs, when the CLI says (Codex / agy): judged against the workspace, relative paths resolve from it. */
  cwd?: string;
  /** Target paths extracted from the unclipped JSON tool input (survives `detail` clipping so file bodies are never scanned). */
  paths?: string[];
  /** `edit` | `execute` | `read` | `fetch` | `other`: what kind of action. */
  kind: 'edit' | 'execute' | 'read' | 'fetch' | 'other';
  /** Whether this agent transport can execute a policy-rewritten command (e.g. Claude Bash `updatedInput`). */
  canRewriteCommand?: boolean;
  /** Called by the runner when policy auto-approves a command only under an OS sandbox wrapper (e.g. `sandbox-exec`). */
  rewriteCommand?: (command: string) => void;
  /** Called by the runner when policy auto-denies the ask (e.g. confined bot session) with the Korean policy reason. */
  onDenyReason?: (reason: string) => void;
  /** When true (API agents per OWNER RULE), never pause on an owner approval card: judge `ask` mode like `auto` and immediately auto-deny policy refusals via `onDenyReason`. */
  noApprovalCard?: boolean;
}

export type PermissionDecision = 'allow' | 'allow_session' | 'deny';

export type SteerResult = 'injected' | 'promptRequired' | 'unsupported';

export type AgentEvent = RunEvent | { kind: 'permission'; ask: PermissionAsk };

export interface AgentTurnInput {
  text: string;
  /** Absolute image paths (attachments). */
  images: string[];
  /** Called for every event while the turn runs. */
  onEvent: (e: AgentEvent) => void;
  /** Asked when the agent needs approval; resolves with the owner's (or the policy's) decision. */
  askPermission: (ask: PermissionAsk) => Promise<PermissionDecision>;
}

export interface AgentTurnResult {
  ok: boolean;
  /** The turn was cancelled (stop / timeout). */
  cancelled?: boolean;
  /** Final answer text when the protocol reports one separately from deltas. */
  text?: string;
  error?: string;
}

/**
 * A turn the agent started on its own, with no owner message: a background task (CI watch, a sub-agent, a reviewer)
 * reported back and the kept-alive CLI went on working (live 2026-12-09: "CI 결과를 기다리고 있어요" ended the owner's
 * turn, then the CLI merged and deployed with nothing shown). The runner shows it as an agent-started turn.
 */
export interface SelfTurnSink {
  onEvent: (e: RunEvent) => void;
  /** Asks the owner (or the policy) like an owner turn does. */
  askPermission: (ask: PermissionAsk) => Promise<PermissionDecision>;
  /** The CLI ended that turn (its own `result` / `turn/completed`), or the process died / was stopped. */
  end: (r: AgentTurnResult) => void;
}

/** Called when the agent starts output with no owner turn; undefined = nobody shows it (output dropped as before). */
export type SelfTurnOpener = () => SelfTurnSink | undefined;

export interface AgentSpec {
  /** Optional Dev Studio session id (used for proxy usage attribution so chat and review share one session_id). */
  sessionId?: string;
  model: DevModelOption;
  cwd: string;
  /** CLI session to continue (claude session id, codex thread id, agy session id). */
  resumeId?: string;
  /** Must not edit files (collab discussion): claude default mode + every ask denied, codex read-only sandbox, agy plan mode. */
  readOnly: boolean;
  /**
   * Auto mode of the owner's own session (not a bot's, not plan, not read-only): the CLI itself skips every permission
   * check (claude `--dangerously-skip-permissions`, codex `danger-full-access` + `never`, agy
   * `--dangerously-skip-permissions`), so nothing stalls on an approval, its own subagents included (owner 2026-12-09).
   */
  bypass?: boolean;
  /** Extra directory the agent may read (attachments). */
  attachDir?: string;
  /** Our `ax` MCP server (the `propose_subsession` tool); never given to read-only runs. */
  mcp?: McpServerSpec;
  /** Plan mode: read and plan only (claude `--permission-mode plan`; codex and agy run read-only). */
  plan?: boolean;
  /** Continue `resumeId` in a new CLI session (claude `--fork-session`): the desktop app's own session stays untouched. */
  forkSession?: boolean;
  /** Thinking effort (claude `--effort`, codex turn effort). */
  effort?: DevEffort;
  /**
   * A bot-started (confined) session: claude loads none of the Mac owner's own MCP servers (`--strict-mcp-config`,
   * ours still comes in through `--mcp-config`). Their tools ask the owner, and no one answers a bot's card.
   */
  isolated?: boolean;
  /** Account id routed for this agent (e.g. claude-default / agy-cli / codex-cli). */
  account?: string;
  /** Optional per-process environment overrides (e.g. CLAUDE_CONFIG_DIR for account switching). */
  env?: Record<string, string | undefined>;
  /** For API vendors (DeepSeek/Kimi): use plain single-turn chat without local coding tools (e.g. review/consult roles). */
  chatOnly?: boolean;
}

export interface AgentConnection {
  readonly vendor: Vendor;
  readonly spec: AgentSpec;
  /** The CLI session id once known (continue it after a restart with `resumeId`). */
  readonly ref: string | undefined;
  /** False once the process exited or failed. */
  readonly alive: boolean;
  /** True while a turn runs (the owner's, or one the agent started on its own). */
  readonly busy: boolean;
  /** Starts the process and the protocol handshake; resolves when it can take a prompt. */
  start(): Promise<void>;
  /** Runs one turn. Only one at a time per connection. */
  prompt(input: AgentTurnInput): Promise<AgentTurnResult>;
  /** Optional mid-turn steering for protocols that support live input injection. */
  steer?(input: AgentTurnInput): Promise<SteerResult>;
  /** Stops the running turn (the owner's or the agent's own); the process stays up for the next one. */
  cancel(): void;
  /** Ends the process. */
  close(): void;
  /** Last time it started or finished a turn (idle eviction). */
  readonly lastUsed: number;
  /** Set by the pool: opens an agent-started turn (see SelfTurnSink). */
  onSelfTurn?: SelfTurnOpener;
  /**
   * Background tasks the agent started that have not reported back yet (claude `task_started` without its
   * `task_notification`). Such a process is not closed as idle: its tasks would be lost with it.
   */
  readonly pendingTasks?: number;
  /** Set by the pool: `pendingTasks` changed (a task started or reported back), so lists can show the new count. */
  onTasksChanged?: () => void;
  /** Set by the pool: the CLI reported live subscription window utilization (5h/7d rate limits). */
  onRateLimit?: (reading: DevRateLimitReading) => void;
}

export function clipText(s: string, n = 2000): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
