/**
 * Builds the argv for one coding CLI run (pure; unit-tested). Every coding run streams JSON so text deltas and tool
 * calls can be shown live; review runs keep a read-only mode with a JSON schema.
 *
 * Prompts never travel as a bare argv word (a markdown list "- …" would parse as an option): claude reads it from stdin,
 * agy gets `--print=<prompt>` (one word), codex gets it after `--`.
 *
 *   claude  -p (prompt on stdin) --model m --output-format stream-json --verbose --include-partial-messages
 *           --permission-mode acceptEdits --allowedTools <DEV_CHECK_TOOLS> [--resume id] [--add-dir attachDir]
 *   codex   exec --json -s workspace-write [-m model] [-i img]… -- <prompt>
 *           exec resume --json -c sandbox_mode="workspace-write" [-m model] [-i img]… -- <id> <prompt>
 *   agy     --print=<prompt> --model m --output-format stream-json --mode accept-edits [--conversation id] [--add-dir dir]
 *
 * `readOnly` (collab discussion turns): claude `--permission-mode default` (non-interactive: edits are refused), codex `-s read-only`, agy `--mode plan`.
 *
 * Never a `--dangerously-*` flag: codex stays in the workspace-write sandbox, claude/agy auto-accept edits only.
 * Claude coding runs may also run the checks below without asking (a non-interactive run cannot ask, so without them
 * "npm test" just waits and fails): tests, type checks, lints, builds and `git status`. No push, no install, no
 * network tool, no xcodebuild (heavy builds go through the build lock). A test script runs whatever the repo says,
 * exactly like the collab pipeline's own test step on the same code; that is the accepted trust boundary here.
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyBin } from '../llm/agy.js';
import { resolveAcpBin } from './agents/acp-registry.js';
import type { DevModelOption } from './types.js';

export interface InvocationOpts {
  /** CLI session id to continue (claude --resume, codex exec resume, agy --conversation). */
  resumeId?: string;
  /** Absolute image paths (attachments). claude/agy: named in the prompt; codex: `-i`. */
  images?: string[];
  /** Read-only review run returning JSON matching this schema (non-streaming). */
  readOnlyJsonSchema?: string;
  /** Streaming run that must not edit files (collab discussion): claude/agy plan mode, codex read-only sandbox. */
  readOnly?: boolean;
  /** Plan mode (claude `--permission-mode plan`; others read-only). */
  plan?: boolean;
  /** Continue `resumeId` in a new CLI session (claude `--fork-session`). */
  forkSession?: boolean;
  /** Thinking effort (claude `--effort`). */
  effort?: string;
  /** Directory the attachments live in (claude/agy `--add-dir` so the agent may read them). */
  attachDir?: string;
  /** A bot-started session: claude loads none of the Mac owner's own MCP servers (`--strict-mcp-config`). */
  isolated?: boolean;
}

/** Commands a Claude coding run may run unasked: checking its own work, never changing anything outside the repo. */
export const DEV_CHECK_TOOLS = [
  // git: only `status` (branch -D/-f, diff/log/show --output, --ext-diff all change or run things; prefixes cannot tell)
  'git status',
  'npm test', 'npm run test', 'npm run typecheck', 'npm run lint', 'npm run build',
  // `pnpm exec` runs local binaries only; `npx`/`npm exec` may download and install a package, so they are not here
  'pnpm test', 'pnpm run test', 'pnpm typecheck', 'pnpm run typecheck', 'pnpm lint', 'pnpm run lint', 'pnpm build', 'pnpm run build', 'pnpm exec vitest', 'pnpm exec tsc', 'pnpm exec jest', 'pnpm exec eslint',
  'yarn test', 'bun test', 'node --test',
  'pytest', 'python -m pytest', 'python3 -m pytest',
  'go test', 'go build', 'go vet', 'cargo test', 'cargo build', 'cargo check', 'swift build', 'swift test', 'make test',
].map((c) => `Bash(${c}:*)`).join(',');

const EFFORT_RE = /^(low|medium|high|xhigh|max)$/;
/** codex reasoning efforts go up to xhigh. */
export function codexEffort(e: string): string {
  return e === 'max' ? 'xhigh' : e;
}
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function firstExisting(candidates: (string | undefined)[], fallback: string): string {
  for (const c of candidates) if (c && fsSync.existsSync(c)) return c;
  return fallback;
}

export function resolveClaudeBin(): string {
  const home = os.homedir();
  return firstExisting([process.env.CLAUDE_BIN?.trim(), path.join(home, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'], 'claude');
}

export function resolveCodexBin(): string {
  const home = os.homedir();
  return firstExisting([process.env.CODEX_BIN?.trim(), path.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex'], 'codex');
}

/** Appends attachment paths to the prompt for CLIs that read files by path. */
export function promptWithImages(prompt: string, images: string[] | undefined): string {
  if (!images?.length) return prompt;
  return `${prompt}\n\n첨부 이미지(파일 경로, 읽어서 참고하세요):\n${images.map((p) => `- ${p}`).join('\n')}`;
}

export function buildInvocation(model: DevModelOption, prompt: string, opts: InvocationOpts = {}): { bin: string; args: string[]; stdin?: string } {
  if (model.model.startsWith('-')) throw Object.assign(new Error('model'), { status: 400, code: 'invalid_model' });
  const resumeId = opts.resumeId && SESSION_ID_RE.test(opts.resumeId) ? opts.resumeId : undefined;
  if (model.vendor === 'claude') {
    const args = ['-p', '--model', model.model];
    if (opts.readOnlyJsonSchema) {
      args.push('--output-format', 'json', '--json-schema', opts.readOnlyJsonSchema, '--permission-mode', 'plan');
    } else {
      args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', opts.plan ? 'plan' : opts.readOnly ? 'default' : 'acceptEdits');
      if (!opts.readOnly && !opts.plan) args.push('--allowedTools', DEV_CHECK_TOOLS);
      if (resumeId) args.push('--resume', resumeId);
      if (resumeId && opts.forkSession) args.push('--fork-session');
      if (opts.effort && EFFORT_RE.test(opts.effort)) args.push('--effort', opts.effort);
      if (opts.isolated) args.push('--strict-mcp-config');
    }
    if (opts.attachDir && opts.images?.length) args.push('--add-dir', opts.attachDir);
    return { bin: resolveClaudeBin(), args, stdin: promptWithImages(prompt, opts.images) };
  }
  if (model.vendor === 'codex') {
    const args = ['exec'];
    if (resumeId && !opts.readOnlyJsonSchema) args.push('resume');
    args.push('--json', '--skip-git-repo-check');
    // `exec resume` has no -s flag; the same sandbox is set through the config override.
    const sandbox = opts.readOnlyJsonSchema || opts.readOnly || opts.plan ? 'read-only' : 'workspace-write';
    if (opts.effort && EFFORT_RE.test(opts.effort) && !opts.readOnlyJsonSchema) args.push('-c', `model_reasoning_effort="${codexEffort(opts.effort)}"`);
    if (opts.readOnlyJsonSchema) args.push('-s', 'read-only');
    else if (resumeId) args.push('-c', `sandbox_mode="${sandbox}"`);
    else args.push('-s', sandbox);
    if (model.model) args.push('-m', model.model);
    for (const img of opts.images ?? []) args.push('-i', img);
    args.push('--');
    if (resumeId && !opts.readOnlyJsonSchema) args.push(resumeId);
    args.push(opts.readOnlyJsonSchema ? `${prompt}\n\n반드시 다음 JSON 스키마에 맞는 JSON 하나만 답하세요:\n${opts.readOnlyJsonSchema}` : prompt);
    return { bin: resolveCodexBin(), args };
  }
  if (model.vendor === 'opencode') {
    const args = ['run', '--format', 'json'];
    if (opts.readOnlyJsonSchema || opts.readOnly || opts.plan) args.push('--agent', 'plan');
    if (model.model) args.push('--model', model.model);
    if (resumeId && !opts.readOnlyJsonSchema) args.push('--session', resumeId);
    for (const img of opts.images ?? []) args.push('--file', img);
    const fullPrompt = opts.readOnlyJsonSchema
      ? `${prompt}\n\n반드시 다음 JSON 스키마에 맞는 JSON 하나만 답하세요:\n${opts.readOnlyJsonSchema}`
      : prompt;
    args.push('--', fullPrompt);
    return { bin: resolveAcpBin('opencode'), args };
  }
  if (model.vendor === 'gemini') {
    const fullPrompt = opts.readOnlyJsonSchema
      ? `${prompt}\n\n반드시 다음 JSON 스키마에 맞는 JSON 하나만 답하세요:\n${opts.readOnlyJsonSchema}`
      : promptWithImages(prompt, opts.images);
    const args = ['-p', fullPrompt, '--output-format', opts.readOnlyJsonSchema ? 'json' : 'stream-json', '--approval-mode', opts.readOnlyJsonSchema || opts.readOnly || opts.plan ? 'plan' : 'default'];
    if (model.model) args.push('--model', model.model);
    return { bin: resolveAcpBin('gemini'), args };
  }
  if (model.vendor === 'agy') {
    const args = [`--print=${promptWithImages(prompt, opts.images)}`, '--model', model.model];
    if (opts.readOnlyJsonSchema) {
      args.push('--output-format', 'json', '--json-schema', opts.readOnlyJsonSchema, '--mode', 'plan');
    } else {
      // Verified agy CLI flag: `--mode accept-edits` enables non-interactive code edits
      args.push('--output-format', 'stream-json', '--mode', opts.readOnly || opts.plan ? 'plan' : 'accept-edits');
      if (resumeId) args.push('--conversation', resumeId);
    }
    if (opts.attachDir && opts.images?.length) args.push('--add-dir', opts.attachDir);
    return { bin: resolveAgyBin(), args };
  }
  throw new Error(`${model.vendor} does not support one-shot CLI invocation`);
}
