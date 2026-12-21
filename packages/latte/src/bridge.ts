/**
 * Bridge interfaces connecting @ax-devstudio/latte to the host DevStudio hub (`DevHub` in
 * `@ax-devstudio/daemon`) and to local CLI or OpenAI-compatible LLM executors.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

/* -------------------------------------------------------------------------- */
/*  DevStudioBridge Types                                                      */
/* -------------------------------------------------------------------------- */

export type DevSessionStatus =
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'waiting_owner'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'archived';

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

export interface ListSessionsOpts {
  project?: string;
  host?: string;
  status?: DevSessionStatus | 'active' | 'all';
  limit?: number;
}

export type DevAttentionKind =
  | 'permission'
  | 'owner_ask'
  | 'pr_approval'
  | 'blocker'
  | 'ci_failure'
  | 'usage_limit';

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

export interface ListPrsOpts {
  project?: string;
  repo?: string;
  sessionId?: string;
  state?: 'OPEN' | 'MERGED' | 'CLOSED' | 'ALL';
}

export interface DevUsageProviderWindow {
  provider: string;
  /** Percentage of the rolling 5-hour quota used (0..100). */
  fiveHourPct?: number;
  fiveHourResetsAt?: string;
  /** Percentage of the rolling 7-day quota used (0..100). */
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
  /** Role-to-model mapping, e.g. `{ lead: 'claude', review: 'codex', fast: 'gemini' }`. */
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
    | 'session_updated'
    | 'session_completed'
    | 'session_failed'
    | 'attention_added'
    | 'attention_resolved'
    | 'pr_ready'
    | 'ci_failed'
    | 'usage_warning';
  sessionId?: string;
  project?: string;
  summary?: DevSessionSummary;
  attention?: DevAttentionItem;
  pr?: DevPullRequest;
  message?: string;
  urgent?: boolean;
  at: string;
}

export interface FileSearchMatch {
  relPath: string;
  line?: number;
  preview?: string;
}

export interface FileSnippet {
  repoPath: string;
  relPath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
}

/**
 * Clean bridge interface between `@ax-devstudio/latte` and `DevHub` inside `@ax-devstudio/daemon`.
 */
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
  readFileSnippet(
    repoPath: string,
    relPath: string,
    startLine?: number,
    endLine?: number,
  ): Promise<FileSnippet | null>;
}

/* -------------------------------------------------------------------------- */
/*  LlmExecutor & LocalCliLlmExecutor                                          */
/* -------------------------------------------------------------------------- */

export type LlmVendor = 'claude' | 'codex' | 'gemini' | 'opencode' | 'agy' | 'deepseek' | 'openai-compat';

export interface LlmImageRef {
  path?: string;
  url?: string;
  name?: string;
  contentType?: string;
}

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
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface LlmExecutor {
  complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export interface OpenAiCompatConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  headers?: Record<string, string>;
}

export interface LocalCliLlmExecutorOptions {
  /** Preferred order of providers to try when `req.vendor` is not specified. */
  preferredOrder?: LlmVendor[];
  /** Explicit executable overrides (e.g. `{ claude: '/usr/local/bin/claude' }`). */
  binaries?: Partial<Record<'claude' | 'codex' | 'agy' | 'gemini' | 'opencode', string>>;
  /** Optional OpenAI-compatible HTTP endpoint (Ollama, LM Studio, vLLM, DeepSeek, etc.). */
  openAiCompat?: OpenAiCompatConfig;
  /** Default command timeout in milliseconds (default: 120_000). */
  defaultTimeoutMs?: number;
  /** Optional default working directory for spawned CLI processes (falls back to `os.tmpdir()`). */
  cwd?: string;
  /** Optional dynamic working directory resolver (e.g. first registered project's `repoPath`). */
  resolveCwd?: () => string | undefined | Promise<string | undefined>;
  /** Custom exec runner (for dependency injection in tests). */
  execRunner?: (
    bin: string,
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; input?: string; cwd?: string },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Custom fetch function (for dependency injection in tests). */
  fetchFn?: typeof fetch;
  /** Custom binary availability checker. */
  hasBinary?: (name: string) => boolean;
}

const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;

function isExistingDir(dir?: string): dir is string {
  if (!dir?.trim()) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function spawnCliWithStdin(
  bin: string,
  args: string[],
  runOpts: {
    timeoutMs: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    input?: string;
    cwd?: string;
    killGraceMs?: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Declare timers BEFORE checking runOpts.signal?.aborted to avoid TDZ ReferenceError
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    if (runOpts.signal?.aborted) {
      reject(new Error(`CLI execution aborted (${bin})`));
      return;
    }

    const safeCwd = isExistingDir(runOpts.cwd) ? runOpts.cwd : os.tmpdir();
    const child = spawn(bin, args, {
      cwd: safeCwd,
      env: runOpts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let exited = false;
    const killGraceMs = runOpts.killGraceMs ?? 2_000;

    const clearKillTimer = () => {
      exited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    // Promise settlement: clears execution timer & abort listener, but leaves killTimer
    // alive until the child process actually exits so SIGKILL still fires if SIGTERM is ignored.
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      runOpts.signal?.removeEventListener('abort', onAbort);
      if (err) {
        reject(err);
      } else {
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      }
    };

    const terminate = (reason: Error) => {
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (!exited && child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }
          }, killGraceMs);
          killTimer.unref?.();
        }
      }
      finish(reason);
    };

    const onAbort = () => {
      terminate(new Error(`CLI execution aborted (${bin})`));
    };
    if (runOpts.signal?.aborted) {
      onAbort();
      return;
    }
    runOpts.signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      terminate(new Error(`CLI execution timed out after ${runOpts.timeoutMs}ms (${bin})`));
    }, runOpts.timeoutMs);
    timer.unref?.();

    child.once('exit', clearKillTimer);
    child.once('close', clearKillTimer);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_CLI_BUFFER_BYTES) {
        terminate(new Error(`CLI stdout exceeded ${MAX_CLI_BUFFER_BYTES} bytes (${bin})`));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes <= MAX_CLI_BUFFER_BYTES) {
        errChunks.push(chunk);
      }
    });

    child.on('error', (err) => {
      clearKillTimer();
      finish(err);
    });

    child.on('close', (code, signal) => {
      clearKillTimer();
      if (settled) return;
      if (code === 0) {
        finish();
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 400);
        finish(
          new Error(
            `CLI ${bin} exited with ${code !== null ? `code ${code}` : `signal ${signal}`}${stderr ? `: ${stderr}` : ''}`,
          ),
        );
      }
    });

    child.stdin.on('error', () => {
      /* ignore EPIPE if child exits before reading stdin */
    });
    if (runOpts.input !== undefined && runOpts.input.length > 0) {
      child.stdin.write(runOpts.input, 'utf8');
    }
    child.stdin.end();
  });
}

const COMMON_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

function defaultFindBinary(name: string, override?: string): string | null {
  if (override) {
    return fs.existsSync(override) ? override : null;
  }
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of [...pathDirs, ...COMMON_BIN_DIRS]) {
    const candidate = `${dir}/${name}`;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * Repairs common LLM JSON syntax mistakes:
 * - Unescaped double quotes inside string values (e.g. `"지금은 "검증" 단계입니다."`)
 * - Raw literal newlines/tabs inside string values
 * - Trailing commas before `}` or `]`
 */
export function repairJsonText(input: string): string {
  const s = input.trim();
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      if (ch === '"') {
        // Peek ahead past whitespace to decide whether this closes the string or is an unescaped inner quote.
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r')) j++;
        const next = j < s.length ? (s[j] ?? '') : '';
        if (next === '' || next === ',' || next === '}' || next === ']' || next === ':') {
          // If next is ',', double-check that after ',' comes a plausible JSON token (not prose like `", 그리고"`).
          if (next === ',') {
            let k = j + 1;
            while (k < s.length && (s[k] === ' ' || s[k] === '\t' || s[k] === '\n' || s[k] === '\r')) k++;
            const afterComma = k < s.length ? (s[k] ?? '') : '';
            const validAfterComma =
              afterComma === '"' ||
              afterComma === '{' ||
              afterComma === '[' ||
              afterComma === ']' ||
              afterComma === '}' ||
              afterComma === '-' ||
              afterComma === 't' ||
              afterComma === 'f' ||
              afterComma === 'n' ||
              (afterComma >= '0' && afterComma <= '9');
            if (!validAfterComma) {
              out += '\\"';
              continue;
            }
          }
          inString = false;
          out += ch;
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }

  // Remove trailing commas before closing brackets/braces outside strings
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tryParseJsonCandidate(slice: string): unknown | undefined {
  const trimmed = slice.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Attempt lightweight repair for unescaped inner quotes / trailing commas
  }
  try {
    return JSON.parse(repairJsonText(trimmed));
  } catch {
    return undefined;
  }
}

/** Extracts the first JSON object or array from an LLM response (handles fenced ```json blocks & quote repair). */
export function extractJsonFromText(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const direct = tryParseJsonCandidate(trimmed);
  if (direct !== undefined) return direct;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    const parsed = tryParseJsonCandidate(fenced[1]);
    if (parsed !== undefined) return parsed;
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const parsed = tryParseJsonCandidate(trimmed.slice(firstBrace, lastBrace + 1));
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function buildCombinedPrompt(req: LlmCompletionRequest): string {
  const parts: string[] = [];
  if (req.system?.trim()) {
    parts.push(`<system>\n${req.system.trim()}\n</system>`);
  }
  if (req.jsonSchema) {
    parts.push(
      `<output_format>\nRespond with a single valid JSON object matching this JSON Schema (no surrounding commentary):\n${JSON.stringify(req.jsonSchema)}\n</output_format>`,
    );
  }
  parts.push(req.prompt);
  return parts.join('\n\n');
}

/**
 * Zero-signup local LLM executor that runs already-installed developer CLIs
 * (`claude -p`, `codex exec`, `agy --print`, `gemini -p`) or an OpenAI-compatible HTTP endpoint.
 */
export class LocalCliLlmExecutor implements LlmExecutor {
  private readonly order: LlmVendor[];
  private readonly binaries: Partial<Record<'claude' | 'codex' | 'agy' | 'gemini' | 'opencode', string>>;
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
    if (this.resolveCwdFn) {
      try {
        const resolved = await this.resolveCwdFn();
        if (isExistingDir(resolved)) return resolved;
      } catch {
        /* fallback */
      }
    }
    if (isExistingDir(this.defaultCwd)) return this.defaultCwd;
    return os.tmpdir();
  }

  private resolveBin(cli: 'claude' | 'codex' | 'agy' | 'gemini' | 'opencode'): string | null {
    const override = this.binaries[cli];
    if (this.hasBinaryFn) {
      return this.hasBinaryFn(override ?? cli) ? (override ?? cli) : null;
    }
    return defaultFindBinary(cli, override);
  }

  private pickVendor(requested?: LlmVendor): LlmVendor {
    if (requested) {
      if (requested === 'openai-compat' || requested === 'deepseek') {
        if (this.openAiCompat) return requested;
      } else if (this.resolveBin(requested)) {
        return requested;
      }
    }
    for (const candidate of this.order) {
      if (candidate === 'openai-compat' || candidate === 'deepseek') {
        if (this.openAiCompat) return candidate;
      } else if (this.resolveBin(candidate)) {
        return candidate;
      }
    }
    throw new Error(
      'No local LLM CLI (claude, codex, agy, gemini) or OpenAI-compatible endpoint is configured/available.',
    );
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const vendor = this.pickVendor(req.vendor);
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;

    if (vendor === 'openai-compat' || vendor === 'deepseek') {
      return this.completeOpenAiCompat(req, vendor, timeoutMs);
    }

    const bin = this.resolveBin(vendor);
    if (!bin) {
      throw new Error(`CLI binary for vendor "${vendor}" was not found on PATH.`);
    }

    const combined = buildCombinedPrompt(req);
    const cwd = await this.pickCwd(req.cwd);
    let args: string[];
    let input: string | undefined = combined;

    switch (vendor) {
      case 'claude': {
        args = ['-p'];
        if (req.model) args.push('--model', req.model);
        args.push('--output-format', 'text');
        break;
      }
      case 'codex': {
        args = ['exec', '-'];
        if (req.model) args.push('--model', req.model);
        break;
      }
      case 'agy': {
        args = ['--print=-'];
        if (req.model) args.push('--model', req.model);
        break;
      }
      case 'gemini': {
        args = ['-p', ''];
        if (req.model) args.push('--model', req.model);
        break;
      }
      case 'opencode': {
        args = ['run'];
        if (req.model) args.push('--model', req.model);
        break;
      }
    }

    const { stdout } = await this.execRunner(bin, args, { timeoutMs, signal: req.signal, input, cwd });
    const text = stdout.trim();
    const json = req.jsonSchema ? extractJsonFromText(text) : undefined;
    return {
      text,
      json,
      vendor,
      model: req.model ?? vendor,
    };
  }

  private async completeOpenAiCompat(
    req: LlmCompletionRequest,
    vendor: LlmVendor,
    timeoutMs: number,
  ): Promise<LlmCompletionResponse> {
    if (!this.openAiCompat) {
      throw new Error('OpenAI-compatible endpoint is not configured.');
    }
    const base = this.openAiCompat.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const messages: { role: 'system' | 'user'; content: string }[] = [];
    if (req.system?.trim()) {
      messages.push({ role: 'system', content: req.system.trim() });
    }
    const userContent = req.jsonSchema
      ? `${req.prompt}\n\nRespond strictly with JSON matching:\n${JSON.stringify(req.jsonSchema)}`
      : req.prompt;
    messages.push({ role: 'user', content: userContent });

    const body: Record<string, unknown> = {
      model: req.model ?? this.openAiCompat.model,
      messages,
    };
    if (req.jsonSchema) {
      body.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(this.openAiCompat.headers ?? {}),
      };
      if (this.openAiCompat.apiKey) {
        headers.authorization = `Bearer ${this.openAiCompat.apiKey}`;
      }
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`OpenAI-compatible request failed (${res.status}): ${errText.slice(0, 240)}`);
      }
      const data = (await res.json()) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = String(data.choices?.[0]?.message?.content ?? '').trim();
      const json = req.jsonSchema ? extractJsonFromText(text) : undefined;
      return {
        text,
        json,
        vendor,
        model: data.model ?? req.model ?? this.openAiCompat.model,
        usage: data.usage
          ? { inputTokens: data.usage.prompt_tokens, outputTokens: data.usage.completion_tokens }
          : undefined,
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
  }
}
