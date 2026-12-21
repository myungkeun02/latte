/**
 * Bridge interfaces connecting @ax-devstudio/latte to DevHub (`@ax-devstudio/daemon`)
 * and to local CLI or OpenAI-compatible LLM executors.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

export type DevSessionStatus =
  | 'idle' | 'running' | 'waiting_permission' | 'waiting_owner'
  | 'blocked' | 'done' | 'failed' | 'stopped' | 'archived';

export interface DevSessionSummary {
  id: string;
  host?: string;
  project?: string;
  repoPath?: string;
  branch?: string;
  title?: string;
  model?: string;
  agent?: string;
  status: DevSessionStatus;
  phase?: string;
  summary?: string;
  prUrl?: string;
  ciStatus?: 'pending' | 'passing' | 'failing' | 'none';
  updatedAt: string;
  createdAt?: string;
  unreadAttention?: number;
}

export interface DevTurn {
  id?: string;
  role: 'user' | 'assistant' | 'system' | 'tool' | 'message';
  text: string;
  at: string;
  model?: string;
  collabRole?: string;
  automated?: boolean;
  fromReport?: boolean;
}

export interface DevSessionDetail extends DevSessionSummary {
  turns: DevTurn[];
  hasMoreTurns?: boolean;
  worktreePath?: string;
  diffStat?: string;
  lastError?: string;
}

export interface ListSessionsOpts { project?: string; host?: string; status?: DevSessionStatus | 'active' | 'all'; limit?: number }
export type DevAttentionKind = 'permission' | 'owner_ask' | 'pr_approval' | 'blocker' | 'ci_failure' | 'usage_limit';

export interface DevAttentionItem {
  id: string;
  kind: DevAttentionKind;
  sessionId?: string;
  project?: string;
  title: string;
  detail: string;
  urgent?: boolean;
  options?: { id: string; label: string; tone?: 'primary' | 'danger' | 'neutral' }[];
  prUrl?: string;
  createdAt: string;
}

export interface DevPullRequest {
  number: number;
  title: string;
  url: string;
  repo: string;
  project?: string;
  branch: string;
  baseBranch?: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  draft?: boolean;
  ciStatus: 'passing' | 'failing' | 'pending' | 'unknown';
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE';
  sessionId?: string;
  updatedAt: string;
}

export interface ListPrsOpts { project?: string; repo?: string; sessionId?: string; state?: 'OPEN' | 'MERGED' | 'CLOSED' | 'ALL' }

export interface DevUsageProviderWindow {
  provider: string;
  fiveHourPct?: number;
  fiveHourResetsAt?: string;
  sevenDayPct?: number;
  sevenDayResetsAt?: string;
  todayTokens?: number;
  todayCostUsd?: number;
  burnRatePerHour?: number;
  anomaly?: string;
}

export interface DevUsageSnapshot {
  period: '5h' | '7d' | 'today' | 'all';
  capturedAt: string;
  providers: DevUsageProviderWindow[];
  totalTodayTokens?: number;
  totalTodayCostUsd?: number;
  warnings?: string[];
}

export interface DevProjectInfo {
  id: string;
  name: string;
  repoPath: string;
  host?: string;
  defaultBranch?: string;
  description?: string;
  roleModels?: Record<string, string>;
  testCommand?: string;
  rules?: string[];
}

export interface DevHostInfo {
  id: string;
  name: string;
  online: boolean;
  local?: boolean;
  agents?: string[];
  activeSessions?: number;
  lastSeenAt?: string;
}

export interface DevSummaryEvent {
  type:
    | 'session_updated' | 'session_completed' | 'session_failed'
    | 'attention_added' | 'attention_resolved' | 'pr_ready' | 'ci_failed' | 'usage_warning';
  sessionId?: string;
  project?: string;
  summary?: DevSessionSummary;
  attention?: DevAttentionItem;
  pr?: DevPullRequest;
  message?: string;
  urgent?: boolean;
  at: string;
}

export interface FileSearchMatch { relPath: string; line?: number; preview?: string }
export interface FileSnippet { repoPath: string; relPath: string; startLine: number; endLine: number; totalLines: number; content: string }

export interface DevStudioBridge {
  listSessions(opts?: ListSessionsOpts): Promise<DevSessionSummary[]>;
  getSessionDetail(id: string, opts?: { limit?: number; peek?: boolean }): Promise<DevSessionDetail | null>;
  runAction(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
  getAttention(): Promise<DevAttentionItem[]>;
  getPrs(opts?: ListPrsOpts): Promise<DevPullRequest[]>;
  getUsage(period?: '5h' | '7d' | 'today' | 'all'): Promise<DevUsageSnapshot>;
  listProjects(): Promise<DevProjectInfo[]>;
  listHosts(): Promise<DevHostInfo[]>;
  subscribeSummaries(cb: (event: DevSummaryEvent) => void): () => void;
  searchFiles(repoPath: string, q: string): Promise<FileSearchMatch[]>;
  readFileSnippet(repoPath: string, relPath: string, startLine?: number, endLine?: number): Promise<FileSnippet | null>;
}

export type LlmVendor = 'claude' | 'codex' | 'gemini' | 'opencode' | 'agy' | 'deepseek' | 'openai-compat';
type CliVendor = 'claude' | 'codex' | 'agy' | 'gemini' | 'opencode';

export interface LlmImageRef { path?: string; url?: string; name?: string; contentType?: string }
export interface LlmCompletionRequest {
  prompt: string;
  system?: string;
  model?: string;
  vendor?: LlmVendor;
  jsonSchema?: Record<string, unknown>;
  images?: LlmImageRef[];
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
}
export interface LlmCompletionResponse {
  text: string;
  json?: unknown;
  model?: string;
  vendor?: LlmVendor;
  usage?: { inputTokens?: number; outputTokens?: number };
}
export interface LlmExecutor { complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> }
export interface OpenAiCompatConfig { baseUrl: string; apiKey?: string; model: string; headers?: Record<string, string> }
export interface LocalCliLlmExecutorOptions {
  preferredOrder?: LlmVendor[];
  binaries?: Partial<Record<CliVendor, string>>;
  openAiCompat?: OpenAiCompatConfig;
  defaultTimeoutMs?: number;
  cwd?: string;
  resolveCwd?: () => string | undefined | Promise<string | undefined>;
  execRunner?: (
    bin: string,
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; input?: string; cwd?: string },
  ) => Promise<{ stdout: string; stderr: string }>;
  fetchFn?: typeof fetch;
  hasBinary?: (name: string) => boolean;
}

const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;
const COMMON_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

function isExistingDir(dir?: string): dir is string {
  if (!dir?.trim()) return false;
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

export function spawnCliWithStdin(
  bin: string,
  args: string[],
  runOpts: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; input?: string; cwd?: string; killGraceMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Declare timers BEFORE checking signal.aborted to avoid TDZ ReferenceError
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    if (runOpts.signal?.aborted) return reject(new Error(`CLI execution aborted (${bin})`));

    const child = spawn(bin, args, {
      cwd: isExistingDir(runOpts.cwd) ? runOpts.cwd : os.tmpdir(),
      env: runOpts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let [outBytes, errBytes] = [0, 0];
    let [settled, exited] = [false, false];
    const isAlive = () => !exited && child.exitCode === null && child.signalCode === null;
    const clearKillTimer = () => { exited = true; if (killTimer) { clearTimeout(killTimer); killTimer = undefined; } };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      runOpts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') });
    };

    const terminate = (reason: Error) => {
      if (isAlive()) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (isAlive()) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
          }, runOpts.killGraceMs ?? 2_000);
          killTimer.unref?.();
        }
      }
      finish(reason);
    };

    const onAbort = () => terminate(new Error(`CLI execution aborted (${bin})`));
    if (runOpts.signal?.aborted) return onAbort();
    runOpts.signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => terminate(new Error(`CLI execution timed out after ${runOpts.timeoutMs}ms (${bin})`)), runOpts.timeoutMs);
    timer.unref?.();

    child.once('exit', clearKillTimer);
    child.once('close', clearKillTimer);
    child.stdout.on('data', (chunk: Buffer) => {
      if ((outBytes += chunk.length) > MAX_CLI_BUFFER_BYTES) terminate(new Error(`CLI stdout exceeded ${MAX_CLI_BUFFER_BYTES} bytes (${bin})`));
      else outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { if ((errBytes += chunk.length) <= MAX_CLI_BUFFER_BYTES) errChunks.push(chunk); });
    child.on('error', (err) => { clearKillTimer(); finish(err); });
    child.on('close', (code, signal) => {
      clearKillTimer();
      if (settled) return;
      if (code === 0) return finish();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 400);
      finish(new Error(`CLI ${bin} exited with ${code !== null ? `code ${code}` : `signal ${signal}`}${stderr ? `: ${stderr}` : ''}`));
    });
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    if (runOpts.input) child.stdin.write(runOpts.input, 'utf8');
    child.stdin.end();
  });
}

function defaultFindBinary(name: string, override?: string): string | null {
  if (override) return fs.existsSync(override) ? override : null;
  for (const dir of [...(process.env.PATH ?? '').split(':').filter(Boolean), ...COMMON_BIN_DIRS]) {
    const candidate = `${dir}/${name}`;
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* continue */ }
  }
  return null;
}

const skipWs = (s: string, i: number) => {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
  return i;
};

/** Repairs common LLM JSON mistakes: unescaped inner quotes, literal newlines/tabs, trailing commas. */
export function repairJsonText(input: string): string {
  const s = input.trim();
  let out = '';
  let inString = false;
  let escaped = false;
  const ESC: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (!inString) { if (ch === '"') inString = true; out += ch; continue; }
    if (escaped) { out += ch; escaped = false; continue; }
    if (ch === '\\') { out += ch; escaped = true; continue; }
    if (ESC[ch]) { out += ESC[ch]; continue; }
    if (ch === '"') {
      const j = skipWs(s, i + 1);
      const next = s[j] ?? '';
      const validClose =
        next === '' || next === '}' || next === ']' || next === ':' ||
        (next === ',' && /^["{[\]}\-tfn0-9]$/.test(s[skipWs(s, j + 1)] ?? ''));
      if (validClose) { inString = false; out += ch; } else { out += '\\"'; }
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tryParseJsonCandidate(slice: string): unknown | undefined {
  const t = slice.trim();
  if (!t) return undefined;
  try { return JSON.parse(t); } catch { /* repair below */ }
  try { return JSON.parse(repairJsonText(t)); } catch { return undefined; }
}

export function extractJsonFromText(raw: string): unknown | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const direct = tryParseJsonCandidate(t);
  if (direct !== undefined) return direct;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fenced?.[1]) {
    const parsed = tryParseJsonCandidate(fenced[1]);
    if (parsed !== undefined) return parsed;
  }
  const [first, last] = [t.indexOf('{'), t.lastIndexOf('}')];
  return first !== -1 && last > first ? tryParseJsonCandidate(t.slice(first, last + 1)) : undefined;
}

const CLI_ARGS: Record<CliVendor, (model?: string) => string[]> = {
  claude: (m) => ['-p', ...(m ? ['--model', m] : []), '--output-format', 'text'],
  codex: (m) => ['exec', '-', ...(m ? ['--model', m] : [])],
  agy: (m) => ['--print=-', ...(m ? ['--model', m] : [])],
  gemini: (m) => ['-p', '', ...(m ? ['--model', m] : [])],
  opencode: (m) => ['run', ...(m ? ['--model', m] : [])],
};

export class LocalCliLlmExecutor implements LlmExecutor {
  private readonly order: LlmVendor[];
  private readonly binaries: Partial<Record<CliVendor, string>>;
  private readonly openAiCompat?: OpenAiCompatConfig;
  private readonly defaultTimeoutMs: number;
  private readonly defaultCwd?: string;
  private readonly resolveCwdFn?: () => string | undefined | Promise<string | undefined>;
  private readonly execRunner: NonNullable<LocalCliLlmExecutorOptions['execRunner']>;
  private readonly fetchFn: typeof fetch;
  private readonly hasBinaryFn?: (name: string) => boolean;

  constructor(opts: LocalCliLlmExecutorOptions = {}) {
    this.order = opts.preferredOrder ?? ['claude', 'codex', 'agy', 'gemini', 'openai-compat'];
    this.binaries = opts.binaries ?? {};
    this.openAiCompat = opts.openAiCompat;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 120_000;
    this.defaultCwd = opts.cwd;
    this.resolveCwdFn = opts.resolveCwd;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.hasBinaryFn = opts.hasBinary;
    this.execRunner = opts.execRunner ?? spawnCliWithStdin;
  }

  private async pickCwd(reqCwd?: string): Promise<string> {
    if (isExistingDir(reqCwd)) return reqCwd;
    try {
      const resolved = await this.resolveCwdFn?.();
      if (isExistingDir(resolved)) return resolved;
    } catch { /* fallback */ }
    return isExistingDir(this.defaultCwd) ? this.defaultCwd : os.tmpdir();
  }

  private resolveBin(cli: CliVendor): string | null {
    const override = this.binaries[cli];
    return this.hasBinaryFn ? (this.hasBinaryFn(override ?? cli) ? (override ?? cli) : null) : defaultFindBinary(cli, override);
  }

  private pickVendor(requested?: LlmVendor): LlmVendor {
    const isAvail = (v: LlmVendor) => (v === 'openai-compat' || v === 'deepseek' ? Boolean(this.openAiCompat) : Boolean(this.resolveBin(v)));
    for (const c of requested ? [requested, ...this.order] : this.order) if (isAvail(c)) return c;
    throw new Error('No local LLM CLI (claude, codex, agy, gemini) or OpenAI-compatible endpoint is configured/available.');
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const vendor = this.pickVendor(req.vendor);
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    if (vendor === 'openai-compat' || vendor === 'deepseek') return this.completeOpenAiCompat(req, vendor, timeoutMs);

    const bin = this.resolveBin(vendor);
    if (!bin) throw new Error(`CLI binary for vendor "${vendor}" was not found on PATH.`);
    const input = [
      req.system?.trim() ? `<system>\n${req.system.trim()}\n</system>` : '',
      req.jsonSchema ? `<output_format>\nRespond with a single valid JSON object matching this JSON Schema (no surrounding commentary):\n${JSON.stringify(req.jsonSchema)}\n</output_format>` : '',
      req.prompt,
    ].filter(Boolean).join('\n\n');

    const { stdout } = await this.execRunner(bin, CLI_ARGS[vendor](req.model), { timeoutMs, signal: req.signal, input, cwd: await this.pickCwd(req.cwd) });
    const text = stdout.trim();
    return { text, json: req.jsonSchema ? extractJsonFromText(text) : undefined, vendor, model: req.model ?? vendor };
  }

  private async completeOpenAiCompat(req: LlmCompletionRequest, vendor: LlmVendor, timeoutMs: number): Promise<LlmCompletionResponse> {
    const cfg = this.openAiCompat;
    if (!cfg) throw new Error('OpenAI-compatible endpoint is not configured.');
    const base = cfg.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages = [
      ...(req.system?.trim() ? [{ role: 'system' as const, content: req.system.trim() }] : []),
      { role: 'user' as const, content: req.jsonSchema ? `${req.prompt}\n\nRespond strictly with JSON matching:\n${JSON.stringify(req.jsonSchema)}` : req.prompt },
    ];
    const body = { model: req.model ?? cfg.model, messages, ...(req.jsonSchema ? { response_format: { type: 'json_object' } } : {}) };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json', ...cfg.headers, ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) };
      const res = await this.fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      if (!res.ok) throw new Error(`OpenAI-compatible request failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 240)}`);
      const data = (await res.json()) as { model?: string; choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      const text = String(data.choices?.[0]?.message?.content ?? '').trim();
      return {
        text,
        json: req.jsonSchema ? extractJsonFromText(text) : undefined,
        vendor,
        model: data.model ?? req.model ?? cfg.model,
        usage: data.usage ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens } : undefined,
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
  }
}
