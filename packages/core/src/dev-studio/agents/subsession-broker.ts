/**
 * Where `propose_subsession` calls land. Each live agent is started with the `ax` stdio MCP server
 * (subsession-mcp.mjs) and that session's token; the server forwards every call here over a Unix socket (only this
 * user can open it), the token says which dev session asked, and `handle` answers once the owner decided.
 *
 * One surface for all three CLIs: Claude (`--mcp-config`), Codex app-server (`config.mcp_servers`) and agy ACP
 * (`mcpServers` on session/new) all start stdio MCP servers, so the tool, its wording and its checks are the same.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** A stdio MCP server for a CLI to start (each adapter writes it in its own config shape). */
export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The tool's full name inside Claude Code (`mcp__<server>__<tool>`), allowed without a permission card. */
export const SUBSESSION_TOOL = 'propose_subsession';
export const CLAUDE_SUBSESSION_TOOL = `mcp__ax__${SUBSESSION_TOOL}`;
/** Asks another AI a read-only question and returns its answer in the same turn (see consult.ts). */
export const CONSULT_TOOL = 'consult_agent';
export const CLAUDE_CONSULT_TOOL = `mcp__ax__${CONSULT_TOOL}`;
/** Coordinator → worker orchestration tools (see orchestration.ts). */
export const ORCHESTRATE_TOOLS = ['orchestrate_plan', 'worker_status', 'worker_read', 'worker_send'] as const;
/** Live status report & owner question tools (callable via MCP or `ax agent` CLI). */
export const REPORT_STATUS_TOOL = 'report_status';
export const ASK_OWNER_TOOL = 'ask_owner';
/** Opens a web page in the owner's app browser-live screen without blocking (MCP-only). */
export const BROWSER_SHOW_TOOL = 'browser_show';
/** On-demand cleanup of this coordinator's finished child sessions (MCP-only). */
export const CLEANUP_CHILDREN_TOOL = 'cleanup_children';
/** Registers a GitHub PR CI completion wait so AX wakes this session when checks finish (MCP-only). */
export const WAIT_FOR_CI_TOOL = 'wait_for_ci';
/** Built-in iOS Simulator control tools (MCP-only). */
export const SIMULATOR_TOOLS = ['sim_status', 'sim_boot', 'sim_screenshot', 'sim_open_url', 'sim_launch'] as const;
/** Built-in autonomous Chromium / aside browser QA tool (MCP-only). */
export const BROWSER_QA_TOOL = 'browser_qa';
/** Built-in Nano Banana 3 image & logo generation tool (MCP-only). */
export const GENERATE_IMAGE_TOOL = 'generate_image';
/** Our tools: answered by the runner (the owner's card, consultant, orchestration desk, browser-live, CI wake, simulator, browser QA, or Nano Banana 3 image generation), so the CLI needs no permission prompt. */
export const AX_TOOLS: readonly string[] = [
  SUBSESSION_TOOL,
  CONSULT_TOOL,
  ...ORCHESTRATE_TOOLS,
  REPORT_STATUS_TOOL,
  ASK_OWNER_TOOL,
  BROWSER_SHOW_TOOL,
  CLEANUP_CHILDREN_TOOL,
  WAIT_FOR_CI_TOOL,
  ...SIMULATOR_TOOLS,
  BROWSER_QA_TOOL,
  GENERATE_IMAGE_TOOL,
];
/** Tools allowed for restricted shell tokens (confined/bot/ask sessions): status/read/report only. */
export const CLI_RESTRICTED_TOOLS: readonly string[] = [REPORT_STATUS_TOOL, 'worker_status', 'worker_read'];
/**
 * Tools allowed for owner shell tokens (`ax agent` CLI): strictly narrower than `AX_TOOLS`.
 * Excludes unapproved worker spawning (`orchestrate_plan`), worker steering (`worker_send`), and external AI calls (`consult_agent`)
 * which remain MCP-only so child processes (`npm test`, repo scripts) inheriting shell env cannot act silently.
 * `propose_subsession` is safe here because it always requires an interactive owner approval card.
 */
export const CLI_OWNER_TOOLS: readonly string[] = [REPORT_STATUS_TOOL, ASK_OWNER_TOOL, 'worker_status', 'worker_read', SUBSESSION_TOOL];
export const CLAUDE_AX_TOOLS = AX_TOOLS.map((t) => `mcp__ax__${t}`).join(',');

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'subsession-mcp.mjs');
/** macOS limits a socket path to 104 bytes. */
const MAX_SOCKET_PATH = 100;
const MAX_REQUEST = 64 * 1024;
const MAX_RESPONSE = 16 * 1024 * 1024;
const REQUEST_READ_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 15 * 60_000;

export interface SubsessionImageBlock {
  data: string;
  mimeType: string;
}

export interface SubsessionToolResult {
  text: string;
  images?: SubsessionImageBlock[];
}

export type SubsessionHandler = (
  sessionId: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  tool: string,
  meta?: { isCli: boolean },
) => Promise<string | SubsessionToolResult>;

export class SubsessionBroker {
  private listener?: net.Server;
  private ready?: Promise<void>;
  private readonly tokens = new Map<string, string>();
  private readonly cliTokens = new Map<string, string>();
  private readonly owners = new Map<string, { sessionId: string; allowed: readonly string[]; isCli: boolean }>();
  readonly socketPath: string;
  private readonly fallbackDir?: string;

  constructor(dir: string, private readonly handle: SubsessionHandler) {
    const preferred = path.join(dir, 'dev-sub.sock');
    if (preferred.length <= MAX_SOCKET_PATH) {
      this.socketPath = preferred;
    } else {
      const hash = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 10);
      const tmpCandidateDir = path.join(os.tmpdir(), `ax-sub-${hash}`);
      const tmpCandidateSock = path.join(tmpCandidateDir, 's.sock');
      if (tmpCandidateSock.length <= MAX_SOCKET_PATH) {
        this.fallbackDir = tmpCandidateDir;
        this.socketPath = tmpCandidateSock;
      } else {
        const shortDir = path.join('/tmp', `ax-sub-${hash.slice(0, 8)}`);
        this.fallbackDir = shortDir;
        this.socketPath = path.join(shortDir, 's.sock');
      }
    }
  }

  /** The MCP server a live agent of `sessionId` is started with (same token for every process of that session). */
  server(sessionId: string): McpServerSpec {
    let token = this.tokens.get(sessionId);
    if (!token) {
      token = crypto.randomBytes(24).toString('hex');
      this.tokens.set(sessionId, token);
      this.owners.set(token, { sessionId, allowed: AX_TOOLS, isCli: false });
    }
    return { name: 'ax', command: process.execPath, args: [BRIDGE], env: { AX_SUB_SOCKET: this.socketPath, AX_SUB_TOKEN: token } };
  }

  /**
   * Scoped shell token for `ax agent` CLI (lives for the pooled process lifetime; revoked on session delete or mode change).
   * Calls carrying a CLI token are additionally gated to active turns in SubsessionDesk so leftover background processes cannot act while idle.
   */
  cliEnv(sessionId: string, opts: { restricted?: boolean } = {}): Record<string, string> {
    const key = `${sessionId}:${opts.restricted ? 'r' : 'o'}`;
    let token = this.cliTokens.get(key);
    if (!token) {
      token = crypto.randomBytes(24).toString('hex');
      this.cliTokens.set(key, token);
      this.owners.set(token, { sessionId, allowed: opts.restricted ? CLI_RESTRICTED_TOOLS : CLI_OWNER_TOOLS, isCli: true });
    }
    return { AX_SUB_SOCKET: this.socketPath, AX_SUB_TOKEN: token, AX_SESSION_ID: sessionId };
  }

  /** Rotates CLI shell tokens for `sessionId` on approvalMode/effort change, clearContext, or session delete (idle-turn gating is enforced by `SubsessionDesk`'s liveTurn check). */
  rotateCli(sessionId: string): void {
    for (const suffix of ['r', 'o']) {
      const k = `${sessionId}:${suffix}`;
      const cliToken = this.cliTokens.get(k);
      if (cliToken) {
        this.cliTokens.delete(k);
        this.owners.delete(cliToken);
      }
    }
  }

  /** Revokes all MCP and CLI shell tokens issued for `sessionId` (called when a session is deleted). */
  revoke(sessionId: string): void {
    const mcpToken = this.tokens.get(sessionId);
    if (mcpToken) {
      this.tokens.delete(sessionId);
      this.owners.delete(mcpToken);
    }
    this.rotateCli(sessionId);
  }

  /** Listens once; later calls wait for the same start. */
  start(): Promise<void> {
    this.ready ??= new Promise<void>((resolve, reject) => {
      const sockDir = path.dirname(this.socketPath);
      fsSync.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      try { fsSync.chmodSync(sockDir, 0o700); } catch { /* best effort */ }
      // a socket left by a previous run of this process
      try { fsSync.unlinkSync(this.socketPath); } catch { /* none */ }
      const srv = net.createServer((sock) => this.serve(sock));
      srv.once('error', reject);
      srv.listen(this.socketPath, () => {
        try { fsSync.chmodSync(this.socketPath, 0o600); } catch { /* best effort: the folder is 0700 */ }
        srv.off('error', reject);
        resolve();
      });
      srv.unref();
      this.listener = srv;
    });
    return this.ready;
  }

  close(): void {
    this.listener?.close();
    this.listener = undefined;
    this.ready = undefined;
    try { fsSync.unlinkSync(this.socketPath); } catch { /* gone */ }
    if (this.fallbackDir) {
      try { fsSync.rmdirSync(this.fallbackDir); } catch { /* non-empty or gone */ }
    }
  }

  private serve(sock: net.Socket): void {
    const ctrl = new AbortController();
    let buf = '';
    let started = false;
    const answer = (r: { text?: string; images?: SubsessionImageBlock[]; error?: string }) => {
      if (sock.destroyed) return;
      let payload = `${JSON.stringify(r)}\n`;
      if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE) {
        if (r.images?.length) {
          payload = `${JSON.stringify({ text: r.text ?? '', ...(r.error ? { error: r.error } : {}) })}\n`;
        }
        if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE) {
          payload = `${JSON.stringify({ error: 'Response too large.' })}\n`;
        }
      }
      sock.end(payload);
    };
    // the agent gave up (its own tool timeout, stop, exit): whoever waits for the owner stops waiting
    sock.setTimeout(REQUEST_READ_TIMEOUT_MS, () => {
      ctrl.abort();
      answer({ error: started ? 'Tool execution timed out.' : 'Request read timed out.' });
      sock.destroy();
    });
    sock.on('close', () => ctrl.abort());
    sock.on('error', () => ctrl.abort());
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      if (started) return;
      buf += chunk;
      if (buf.length > MAX_REQUEST) { started = true; answer({ error: 'Request too large.' }); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      started = true;
      sock.setTimeout(CALL_TIMEOUT_MS);
      let req: { token?: unknown; tool?: unknown; args?: unknown } | null;
      try { req = JSON.parse(buf.slice(0, nl)) as typeof req; } catch { req = null; }
      if (!req || typeof req !== 'object') { answer({ error: 'Bad request.' }); return; }
      const owner = typeof req.token === 'string' ? this.owners.get(req.token) : undefined;
      if (!owner) { answer({ error: 'This agent is not connected to an AX session.' }); return; }
      const tool = typeof req.tool === 'string' && AX_TOOLS.includes(req.tool) ? req.tool : '';
      if (!tool) { answer({ error: 'Unknown tool.' }); return; }
      if (!owner.allowed.includes(tool)) { answer({ error: `Tool "${tool}" is not allowed for this shell token.` }); return; }
      const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args as Record<string, unknown> : {};
      this.handle(owner.sessionId, args, ctrl.signal, tool, { isCli: owner.isCli }).then(
        (res) => {
          if (typeof res === 'string') {
            answer({ text: res });
          } else {
            const images = Array.isArray(res.images)
              ? res.images.filter((img) => img && typeof img.data === 'string' && typeof img.mimeType === 'string' && img.data.length > 0)
              : undefined;
            answer({ text: res.text, ...(images?.length ? { images } : {}) });
          }
        },
        (e: unknown) => answer({ error: (e as Error)?.message || 'Failed.' }),
      );
    });
  }
}
