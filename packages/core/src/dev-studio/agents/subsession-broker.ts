/**
 * Unix-socket broker for AX stdio MCP tools (`subsession-mcp.mjs`) and scoped `ax agent` CLI tokens.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rec } from '../internal/json-store.js';

export interface McpServerSpec { name: string; command: string; args: string[]; env: Record<string, string>; }
export interface SubsessionImageBlock { data: string; mimeType: string; }
export interface SubsessionToolResult { text: string; images?: SubsessionImageBlock[]; }
export type SubsessionHandler = (sessionId: string, args: Record<string, unknown>, signal: AbortSignal, tool: string, meta?: { isCli: boolean }) => Promise<string | SubsessionToolResult>;

export const SUBSESSION_TOOL = 'propose_subsession', CLAUDE_SUBSESSION_TOOL = `mcp__ax__${SUBSESSION_TOOL}`;
export const CONSULT_TOOL = 'consult_agent', CLAUDE_CONSULT_TOOL = `mcp__ax__${CONSULT_TOOL}`;
export const ORCHESTRATE_TOOLS = ['orchestrate_plan', 'worker_status', 'worker_read', 'worker_send'] as const;
export const REPORT_STATUS_TOOL = 'report_status', ASK_OWNER_TOOL = 'ask_owner', BROWSER_SHOW_TOOL = 'browser_show';
export const CLEANUP_CHILDREN_TOOL = 'cleanup_children', WAIT_FOR_CI_TOOL = 'wait_for_ci';
export const SIMULATOR_TOOLS = ['sim_status', 'sim_boot', 'sim_screenshot', 'sim_open_url', 'sim_launch'] as const;
export const BROWSER_QA_TOOL = 'browser_qa', GENERATE_IMAGE_TOOL = 'generate_image';
export const AX_TOOLS: readonly string[] = [
  SUBSESSION_TOOL, CONSULT_TOOL, ...ORCHESTRATE_TOOLS, REPORT_STATUS_TOOL, ASK_OWNER_TOOL,
  BROWSER_SHOW_TOOL, CLEANUP_CHILDREN_TOOL, WAIT_FOR_CI_TOOL, ...SIMULATOR_TOOLS, BROWSER_QA_TOOL, GENERATE_IMAGE_TOOL,
];
export const CLI_RESTRICTED_TOOLS: readonly string[] = [REPORT_STATUS_TOOL, 'worker_status', 'worker_read'];
export const CLI_OWNER_TOOLS: readonly string[] = [REPORT_STATUS_TOOL, ASK_OWNER_TOOL, 'worker_status', 'worker_read', SUBSESSION_TOOL];
export const CLAUDE_AX_TOOLS = AX_TOOLS.map((t) => `mcp__ax__${t}`).join(',');

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'subsession-mcp.mjs');
const MAX_SOCKET_PATH = 100, MAX_REQUEST = 64 * 1024, MAX_RESPONSE = 16 * 1024 * 1024;
const REQUEST_READ_TIMEOUT_MS = 15_000, CALL_TIMEOUT_MS = 15 * 60_000;

interface TokenOwner { sessionId: string; allowed: readonly string[]; isCli: boolean; buf: Buffer; }

export class SubsessionBroker {
  private listener?: net.Server;
  private ready?: Promise<void>;
  private readonly tokens = new Map<string, string>();
  private readonly cliTokens = new Map<string, string>();
  private readonly owners = new Map<string, TokenOwner>();
  readonly socketPath: string;
  private readonly fallbackDir?: string;

  constructor(dir: string, private readonly handle: SubsessionHandler) {
    const preferred = path.join(dir, 'dev-sub.sock');
    if (preferred.length <= MAX_SOCKET_PATH) { this.socketPath = preferred; return; }
    const hash = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 10);
    const tmpDir = path.join(os.tmpdir(), `ax-sub-${hash}`);
    this.fallbackDir = path.join(tmpDir, 's.sock').length <= MAX_SOCKET_PATH ? tmpDir : path.join('/tmp', `ax-sub-${hash.slice(0, 8)}`);
    this.socketPath = path.join(this.fallbackDir, 's.sock');
  }

  private issueToken(store: Map<string, string>, key: string, sessionId: string, allowed: readonly string[], isCli: boolean): string {
    let token = store.get(key);
    if (!token) {
      token = crypto.randomBytes(24).toString('hex');
      store.set(key, token);
      this.owners.set(token, { sessionId, allowed, isCli, buf: Buffer.from(token, 'utf8') });
    }
    return token;
  }

  private dropToken(store: Map<string, string>, key: string): void {
    const tok = store.get(key);
    if (tok) { store.delete(key); this.owners.delete(tok); }
  }

  private findOwner(token: unknown): TokenOwner | undefined {
    if (typeof token !== 'string' || !token) return undefined;
    const probe = Buffer.from(token, 'utf8');
    let match: TokenOwner | undefined;
    for (const owner of this.owners.values()) if (owner.buf.length === probe.length && crypto.timingSafeEqual(owner.buf, probe)) match = owner;
    return match;
  }

  server(sessionId: string): McpServerSpec {
    const token = this.issueToken(this.tokens, sessionId, sessionId, AX_TOOLS, false);
    return { name: 'ax', command: process.execPath, args: [BRIDGE], env: { AX_SUB_SOCKET: this.socketPath, AX_SUB_TOKEN: token } };
  }

  cliEnv(sessionId: string, opts: { restricted?: boolean } = {}): Record<string, string> {
    const token = this.issueToken(this.cliTokens, `${sessionId}:${opts.restricted ? 'r' : 'o'}`, sessionId, opts.restricted ? CLI_RESTRICTED_TOOLS : CLI_OWNER_TOOLS, true);
    return { AX_SUB_SOCKET: this.socketPath, AX_SUB_TOKEN: token, AX_SESSION_ID: sessionId };
  }

  rotateCli(sessionId: string): void { this.dropToken(this.cliTokens, `${sessionId}:r`); this.dropToken(this.cliTokens, `${sessionId}:o`); }
  revoke(sessionId: string): void { this.dropToken(this.tokens, sessionId); this.rotateCli(sessionId); }

  start(): Promise<void> {
    this.ready ??= new Promise<void>((resolve, reject) => {
      const sockDir = path.dirname(this.socketPath);
      fsSync.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      try { fsSync.chmodSync(sockDir, 0o700); } catch { /* best effort */ }
      try { fsSync.unlinkSync(this.socketPath); } catch { /* none */ }
      const srv = net.createServer((sock) => this.serve(sock));
      srv.once('error', reject);
      srv.listen(this.socketPath, () => { try { fsSync.chmodSync(this.socketPath, 0o600); } catch { /* 0700 dir */ } srv.off('error', reject); resolve(); });
      srv.unref();
      this.listener = srv;
    });
    return this.ready;
  }

  close(): void {
    this.listener?.close(); this.listener = undefined; this.ready = undefined;
    try { fsSync.unlinkSync(this.socketPath); } catch { /* gone */ }
    if (this.fallbackDir) { try { fsSync.rmdirSync(this.fallbackDir); } catch { /* gone */ } }
  }

  private serve(sock: net.Socket): void {
    const ctrl = new AbortController();
    let buf = '', started = false;
    const answer = (r: { text?: string; images?: SubsessionImageBlock[]; error?: string }) => {
      if (sock.destroyed) return;
      let payload = `${JSON.stringify(r)}\n`;
      if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE) {
        if (r.images?.length) payload = `${JSON.stringify({ text: r.text ?? '', ...(r.error ? { error: r.error } : {}) })}\n`;
        if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE) payload = `${JSON.stringify({ error: 'Response too large.' })}\n`;
      }
      sock.end(payload);
    };
    sock.setTimeout(REQUEST_READ_TIMEOUT_MS, () => { ctrl.abort(); answer({ error: started ? 'Tool execution timed out.' : 'Request read timed out.' }); sock.destroy(); });
    sock.on('close', () => ctrl.abort());
    sock.on('error', () => ctrl.abort());
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      if (started) return;
      buf += chunk;
      if (buf.length > MAX_REQUEST) { started = true; answer({ error: 'Request too large.' }); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      started = true; sock.setTimeout(CALL_TIMEOUT_MS);
      let req: { token?: unknown; tool?: unknown; args?: unknown } | null;
      try { req = JSON.parse(buf.slice(0, nl)) as typeof req; } catch { req = null; }
      if (!req || typeof req !== 'object') return answer({ error: 'Bad request.' });
      const owner = this.findOwner(req.token);
      if (!owner) return answer({ error: 'This agent is not connected to an AX session.' });
      const tool = typeof req.tool === 'string' && AX_TOOLS.includes(req.tool) ? req.tool : '';
      if (!tool) return answer({ error: 'Unknown tool.' });
      if (!owner.allowed.includes(tool)) return answer({ error: `Tool "${tool}" is not allowed for this shell token.` });
      this.handle(owner.sessionId, rec(req.args), ctrl.signal, tool, { isCli: owner.isCli }).then(
        (res) => {
          if (typeof res === 'string') return answer({ text: res });
          const images = Array.isArray(res.images) ? res.images.filter((i) => i && typeof i.data === 'string' && typeof i.mimeType === 'string' && i.data.length > 0) : undefined;
          answer({ text: res.text, ...(images?.length ? { images } : {}) });
        },
        (e: unknown) => answer({ error: (e as Error)?.message || 'Failed.' }),
      );
    });
  }
}
