/**
 * `consult_agent`: a working agent asks another AI a question and gets the answer back in the same turn.
 *
 *   agent calls `consult_agent` (agents/subsession-mcp.mjs → SubsessionBroker → here)
 *     → the question is stored as a turn of the asking AI (`collabRole: 'consult'`, `to` the consultant), so the owner
 *       sees it in the session
 *     → the consultant runs one read-only turn in the same folder (`runOne` with `readOnly`, `keepResume`, `side`):
 *       no edits, every permission ask denied, no `ax` tools (so no consults or proposals of its own)
 *     → its answer is stored as its own turn and returned as the tool result; the asking agent goes on with it
 *
 * Bounds: only during a running turn; at most MAX_PER_TURN questions per turn; one at a time per session; each ends
 * after TIMEOUT_MS; the owner's stop (or the agent giving up on the call) stops it. No owner card: a read-only
 * question changes nothing. Each (asking vendor, consultant model) keeps its own CLI conversation, so follow-up
 * questions continue it. Audited without the question or the answer.
 */
import crypto from 'node:crypto';
import type { DevRunner } from './runner.js';
import { loadStudioSession, saveStudioSession } from './scanner.js';
import { DEV_MODELS, DEV_VENDORS, OPENCODE_DEV_MODELS, defaultModelForVendor, resolveDevModel, resolveSpokenDevModel, type DevModelOption, type DevTurn, type Vendor } from './types.js';

export const MAX_CONSULTS_PER_TURN = 6;
const TIMEOUT_MS = 10 * 60_000;
const MAX_QUESTION = 12_000;
const MAX_ANSWER = 20_000;
const MAX_FILES = 20;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Any registered dev vendor name or `<vendor>:<model>` id; null for anything else. */
export function consultModel(ai: unknown): DevModelOption | null {
  const v = str(ai).trim().toLowerCase();
  const spoken = resolveSpokenDevModel(v);
  if (spoken) return spoken;
  if ((DEV_VENDORS as readonly string[]).includes(v)) return defaultModelForVendor(v as Vendor);
  const colon = v.indexOf(':');
  if (colon > 0 && (DEV_VENDORS as readonly string[]).includes(v.slice(0, colon))) {
    const vendor = v.slice(0, colon);
    const m = resolveDevModel(v);
    if (m.vendor === vendor && (m.id.toLowerCase() === v || v === `${vendor}:default` || DEV_MODELS.some((d) => d.id.toLowerCase() === v) || OPENCODE_DEV_MODELS.some((d) => d.id.toLowerCase() === m.id.toLowerCase()))) return m;
  }
  return null;
}

/** The consultant's prompt (agent to agent, English). */
export function consultPrompt(input: { asker: string; cwd: string; question: string; files: string[] }): string {
  return [
    `Another AI agent (${input.asker}) working in ${input.cwd} asks for your view. It has not shared its conversation: `
      + 'the question below is all the context you get.',
    'You are read-only here: read files and run read-only checks if they help, but do not edit, create or delete anything, '
      + 'and do not run anything that changes state. Answer the question directly: what you would do and why, and any '
      + 'risk or mistake it may be missing. Be concise. Answer in English.',
    ...(input.files.length ? [`Files it points to (relative to ${input.cwd}):\n${input.files.map((f) => `- ${f}`).join('\n')}`] : []),
    `Question:\n${input.question}`,
  ].join('\n\n');
}

export class ConsultDesk {
  /** Questions asked per running turn. */
  private readonly counts = new WeakMap<DevTurn, number>();
  /** One consult at a time per session. */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly runner: DevRunner) {}

  /** The tool call. Returns the text the asking agent gets; throws for calls it should not make. */
  async ask(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const turn = this.runner.liveTurn(sessionId);
    if (!turn) throw new Error('This session is not running a turn, so it cannot consult another AI now.');
    const question = str(args.question).trim();
    if (!question) throw new Error('"question" is required.');
    if (question.length > MAX_QUESTION) throw new Error(`The question is too long (at most ${MAX_QUESTION} characters). Shorten it or point to files.`);
    const model = consultModel(args.ai);
    if (!model) throw new Error('"ai" must be a supported vendor (e.g. "claude", "codex", "agy", "opencode", "gemini", "deepseek", "kimi") or model id such as "codex:gpt-5.5".');
    const asker = resolveDevModel(turn.model);
    if (model.id === asker.id) throw new Error('That is you. Ask a different AI.');
    const n = this.counts.get(turn) ?? 0;
    if (n >= MAX_CONSULTS_PER_TURN) return `Not asked: you already consulted ${MAX_CONSULTS_PER_TURN} times this turn. Decide with what you have.`;
    this.counts.set(turn, n + 1);
    const files = (Array.isArray(args.files) ? args.files : []).map(str).map((f) => f.trim()).filter(Boolean).slice(0, MAX_FILES).map((f) => f.slice(0, 300));

    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const mine = prev.catch(() => undefined).then(() => this.run(sessionId, turn, asker, model, question, files, signal));
    this.chains.set(sessionId, mine);
    try {
      return await mine;
    } finally {
      if (this.chains.get(sessionId) === mine) this.chains.delete(sessionId);
    }
  }

  private async run(sessionId: string, asking: DevTurn, asker: DevModelOption, model: DevModelOption, question: string, files: string[], signal: AbortSignal): Promise<string> {
    const ownerSignal = this.runner.runSignal(sessionId);
    if (signal.aborted || ownerSignal?.aborted || this.runner.liveTurn(sessionId) !== asking) throw new Error('The turn ended before the question could be asked.');
    const session = await loadStudioSession(this.runner.deps.axHome, sessionId);
    if (!session) throw new Error('This session is gone.');
    const cwd = this.runner.runCwd(sessionId) ?? session.repoPath;
    const key = `${asker.vendor}>${model.id}`;
    const resumeId = session.consults?.[key];

    const q: DevTurn = {
      id: `q-${crypto.randomUUID().slice(0, 8)}`, role: 'assistant', model: asker.id, vendor: asker.vendor,
      text: question + (files.length ? `\n\n참고 파일: ${files.join(', ')}` : ''), at: new Date().toISOString(),
      status: 'done', collabRole: 'consult', to: [model.id],
    };
    await this.runner.storeTurn(sessionId, q);

    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    ownerSignal?.addEventListener('abort', stop, { once: true });
    // a stop while the session file was read or the question stored (abort events are not replayed)
    const started = Date.now();
    try {
      if (signal.aborted || ownerSignal?.aborted || this.runner.liveTurn(sessionId) !== asking) throw new Error('The consultation was stopped.');
      const res = await this.runner.runOne(sessionId, model, consultPrompt({ asker: asker.label, cwd, question, files }), {
        repoPath: cwd, controller, images: [], mirrored: false, readOnly: true, keepResume: true, side: true, automated: true,
        ...(resumeId ? { resumeId } : {}),
        extra: { collabRole: 'consult', to: [asker.id] }, timeoutMs: TIMEOUT_MS,
      });
      if (res.sessionRef && res.sessionRef !== resumeId) {
        await this.runner.withSession(sessionId, async () => {
          const latest = await loadStudioSession(this.runner.deps.axHome, sessionId);
          if (!latest) return;
          latest.consults = { ...(latest.consults ?? {}), [key]: res.sessionRef! };
          await saveStudioSession(this.runner.deps.axHome, latest);
        }).catch(() => undefined);
      }
      try {
        await this.runner.deps.audit?.('devstudio.consult', sessionId, { from: asker.id, to: model.id, toVendor: model.vendor, ok: res.ok, aborted: res.aborted === true, ms: Date.now() - started, resumed: !!resumeId });
      } catch { /* best effort */ }
      if (res.aborted) throw new Error('The consultation was stopped.');
      const text = res.text.length > MAX_ANSWER ? `${res.text.slice(0, MAX_ANSWER)}…` : res.text;
      return res.ok ? `${model.label} answered:\n\n${text}` : `${model.label} could not answer. What came back:\n\n${text}`;
    } finally {
      signal.removeEventListener('abort', stop);
      ownerSignal?.removeEventListener('abort', stop);
    }
  }
}
