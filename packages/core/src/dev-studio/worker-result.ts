/**
 * Worker / reviewer result contracts and the evidence gate.
 *
 * The core rule: a claim without evidence is not a state. Workers end their final message with `EVIDENCE:` (the exact
 * commands they ran and what happened) and `VERDICT: PASS | ISSUES | BLOCKED`; every claimed command is cross-checked
 * against the tool calls that actually completed in that turn (`assessEvidence`), so "verified" means a command really
 * ran, not that a worker said so. Reviewers block only on proven findings (`BLOCKING:` bullets with `repro:`);
 * everything else is a non-blocking `NITS:` line, because review loops drift once unproven possibilities can block.
 *
 * Everything here is pure (no I/O), so every caller shares one parser.
 */
import type { DevTool, DevWorkerRole } from './types.js';

/** Every role a result can be reported for: the dispatchable worker roles plus the read-only spec and performance roles. */
export type WorkerResultRole = DevWorkerRole | 'formalize' | 'perf';

/** Appended to every non-review worker brief (English, agent-facing). <= 11 lines. */
export const WORKER_RESULT_CONTRACT = [
  'Result contract (Latte parses these labels at the end of your final message):',
  '- `EVIDENCE:` then one bullet per check you actually ran in this turn: `<exact command>` → <outcome> (e.g. `pnpm exec tsc --noEmit` → exit 0).',
  '- List only commands you really ran; Latte cross-checks them against this turn\'s tool calls. A check you did not run is not evidence.',
  '- Read-only task (no files edited): write `EVIDENCE: n/a (read-only)`.',
  '- Last line: `VERDICT: PASS` (done and verified), `VERDICT: ISSUES` (done, something failed or is unverified: say what) or `VERDICT: BLOCKED` (cannot finish: say what you need).',
].join('\n');

/** Appended to every review worker brief (English, agent-facing). <= 11 lines. */
export const REVIEWER_CONTRACT = [
  'Reviewer contract (Latte parses these labels):',
  '- Review only this change\'s diff against its base. The task brief is the whole bar; add no requirement it did not ask for.',
  '- A finding blocks only if proven: (1) a command that fails at this head, (2) a user-visible bug, (3) data loss or secret exposure, (4) a new test that still passes with the change reverted.',
  '- List each blocking finding under `BLOCKING:` as one bullet with `repro:` = the exact command you ran and the output it printed (or the concrete user-visible / data-loss / security scenario).',
  '- Everything you did not prove goes under `NITS:` and does not block. Problems the base branch already has go under `PRE_EXISTING:`, one line each.',
  '- Report independent axes when applicable: `SPEC_VERDICT: PASS` or `SPEC_VERDICT: FAIL` (requirements/contract adherence) and `QUALITY_VERDICT: PASS` or `QUALITY_VERDICT: BLOCK` (bugs/security/tests).',
  '- End with `REVIEWED_HEAD: <full sha>` then `VERDICT: PASS` or `VERDICT: BLOCK`. BLOCK (or SPEC_VERDICT: FAIL / QUALITY_VERDICT: BLOCK) needs at least one BLOCKING bullet with repro.',
].join('\n');

/** Appended to every `formalize` worker brief (read-only; English, agent-facing). */
export const FORMALIZER_CONTRACT = [
  'Formalizer contract (read-only task):',
  '- Turn the request below, plus the repo\'s `.latte/` principles when present, into a spec another agent can implement without asking back. Read the code you need; do NOT edit files, commit, push or open a PR.',
  '- Report exactly these sections, concise and testable: `Spec` (behavior and interfaces), `Acceptance Criteria` (numbered, each checkable), `Non-Goals`, `Test Contract` (the tests or commands that prove each criterion).',
  '- State every assumption you made. If the request cannot be decided without the user, name the open question and use `VERDICT: BLOCKED`.',
  '- End with `EVIDENCE: n/a (read-only)` and a last line of `VERDICT: PASS` or `VERDICT: BLOCKED`.',
].join('\n');

/** Appended to every `perf` worker brief next to `WORKER_RESULT_CONTRACT` (English, agent-facing). */
export const PERF_DEMON_CONTRACT = [
  'Performance contract (code-changing task):',
  '- Measure before you change anything: name the workload, the metric and the baseline. Never report an estimated number.',
  '- Compare the two versions interleaved in ABBA order (before, after, after, before), repeated until the difference is larger than the spread, on the same machine and input.',
  '- `EVIDENCE:` must list the benchmark command with real before/after timings (median and spread) and the measured counters that explain them (calls, queries, bytes, allocations, cache hits).',
  '- `EVIDENCE:` must also list the correctness checks (tests, identical output) that pass after the change. A speedup that changes behavior is a regression.',
  '- No measurable gain: revert the change and report `VERDICT: ISSUES` with the numbers.',
].join('\n');

/** Roles that never change files (so no PR of their own, no review needed, no empty-patch gate). */
export function isReadOnlyRole(role: WorkerResultRole | undefined): boolean {
  return role === 'review' || role === 'formalize';
}

/** Appended to round >= 2 re-review briefs to prevent scope creep outside the fix delta. */
export const SCOPED_REREVIEW_CONTRACT = [
  'Scoped re-review contract (round >= 2):',
  '- Review ONLY the delta `prevReviewedHead..headSha` and verify whether each previous `BLOCKING:` finding is fixed.',
  '- Do NOT expand scope into untouched or previously approved code.',
  '- If you notice a new issue outside the delta, write it on its own line prefixed `OUT_OF_SCOPE:` (logged as a non-blocking deferred minor; MUST NOT flip `VERDICT` to `BLOCK`).',
  '- End with `SPEC_VERDICT: PASS|FAIL`, `QUALITY_VERDICT: PASS|BLOCK`, `REVIEWED_HEAD: <full sha>`, and `VERDICT: PASS` or `VERDICT: BLOCK`.',
].join('\n');

/** Short follow-up sent once when a worker finished without an `EVIDENCE:` block. */
export const EVIDENCE_FOLLOW_UP = 'Your final message has no `EVIDENCE:` block. Do not redo the work. Reply with only `EVIDENCE:` bullets (`<exact command you ran>` → <outcome>; run the relevant check now if you never ran one) and the final `VERDICT:` line. If this task changed no files, reply `EVIDENCE: n/a (read-only)`.';

/** Short follow-up sent once when file edits occurred after the last verified check (`stale` evidence). */
export const STALE_EVIDENCE_FOLLOW_UP = 'Your verification commands ran before your final file edit, so the evidence is stale. Re-run the relevant typecheck/test command now after the final edit, then reply with updated `EVIDENCE:` bullets and the final `VERDICT:` line.';

/** Short follow-up sent once when a code-changing task completed with 0 mutating tools and no diff changes. */
export const EMPTY_PATCH_FOLLOW_UP = 'This code-changing task reported completion with no file edits and no git diff changes (`empty_patch`). Apply and commit the required changes (then re-verify with `EVIDENCE:` and `VERDICT:`), or explicitly explain why no code changes were needed / report `VERDICT: BLOCKED` if blocked.';

/** Human-readable explanation when evidence is stale (edits occurred after the last verification command). */
export const STALE_EVIDENCE_REASON = '마지막 테스트/빌드 검증 명령 이후에 파일 수정이 발생하여 증거가 만료(stale)되었습니다.';

/** Sentence added to the next attempt after two identical failures. */
export const PREMISE_CHECK_DIRECTIVE = 'Two attempts failed the same way. State the shared assumption, test it directly, then try a different fix.';

export type TaskKind = 'implement' | 'bugfix' | 'refactor' | 'investigate';
export const TASK_KINDS: readonly TaskKind[] = ['implement', 'bugfix', 'refactor', 'investigate'];

export function normalizeTaskKind(raw: unknown): TaskKind | undefined {
  return typeof raw === 'string' && (TASK_KINDS as readonly string[]).includes(raw.trim().toLowerCase())
    ? (raw.trim().toLowerCase() as TaskKind)
    : undefined;
}

/** Kind-specific 3-line directive added to the worker brief (implement: none). */
export function kindDirective(kind: TaskKind | undefined): string {
  if (kind === 'bugfix') {
    return [
      'Task kind: bugfix.',
      'Reproduce first: run a check that fails because of the bug before changing code, then the same check passing after the fix.',
      'EVIDENCE must show that check failing before and passing after. A guard is a fix only if the guarded state is legitimate.',
    ].join('\n');
  }
  if (kind === 'refactor') {
    return [
      'Task kind: refactor.',
      'Pin current behavior with a test before moving code; add no new behavior.',
      'EVIDENCE shows the pinning test passing before and after the change.',
    ].join('\n');
  }
  if (kind === 'investigate') {
    return [
      'Task kind: investigate (read-only).',
      'Do not edit files, commit, push or open a PR. Report findings with file:line references.',
      'End with `EVIDENCE: n/a (read-only)` and a VERDICT line.',
    ].join('\n');
  }
  return '';
}

export type WorkerVerdict = 'PASS' | 'ISSUES' | 'BLOCKED';
export type ReviewerVerdict = 'PASS' | 'BLOCK';
export type SpecVerdict = 'PASS' | 'FAIL';
export type QualityVerdict = 'PASS' | 'BLOCK';
export type EffectiveReviewVerdict = 'PASS' | 'BLOCK' | 'UNKNOWN';
export type EvidenceAssessment = 'verified' | 'stale' | 'claimed' | 'none' | 'n/a';

export interface ParsedWorkerResult {
  role: WorkerResultRole;
  /** Worker: PASS | ISSUES | BLOCKED. Reviewer: effective PASS | BLOCK (accounts for SPEC_VERDICT & QUALITY_VERDICT). */
  verdict?: WorkerVerdict | ReviewerVerdict;
  /** Reviewer: independent requirements/contract verdict (`SPEC_VERDICT: PASS | FAIL`). */
  specVerdict?: SpecVerdict;
  /** Reviewer: independent bugs/security/tests verdict (`QUALITY_VERDICT: PASS | BLOCK`). */
  qualityVerdict?: QualityVerdict;
  /** Reviewer: non-blocking deferred notes prefixed `OUT_OF_SCOPE:` (round >= 2 scoped re-review). */
  outOfScopeNotes?: string[];
  /** True when the message has an `EVIDENCE:` label at all. */
  hasEvidence: boolean;
  /** `EVIDENCE: n/a (read-only)`. */
  readOnly: boolean;
  /** Evidence bullets (inline remainder of the label included), markdown stripped. */
  evidence: string[];
  /** Commands named by the evidence bullets (backticked spans, else the text before the outcome arrow). */
  commands: string[];
  /** Reviewer: last `REVIEWED_HEAD:` sha. */
  reviewedHead?: string;
}

export interface ParsedReviewResult {
  specVerdict?: SpecVerdict;
  qualityVerdict?: QualityVerdict;
  /** Effective overall verdict: PASS, BLOCK, or UNKNOWN when no verdict labels were present. */
  verdict: EffectiveReviewVerdict;
  reviewedHead?: string;
  outOfScopeNotes: string[];
}

const LABEL_LINE_RE = /^\s*(?:[-*>]\s*)?(?:#{1,6}\s*)?[*_`]*([A-Z][A-Z_]{2,30})[*_`]*\s*:/;
const EVIDENCE_LINE_RE = /^\s*(?:[-*>]\s*)?(?:#{1,6}\s*)?[*_`]*EVIDENCE[*_`]*\s*:[*_`]*\s*(.*)$/i;
const BULLET_RE = /^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/;
const WORKER_VERDICT_RE = /^[\s>*_`#-]*VERDICT[\s:*_`=>-]{0,8}(PASS|ISSUES|BLOCKED)[\s*_`.!]*$/gim;
const REVIEW_VERDICT_RE = /^[\s>*_`#-]*VERDICT[\s:*_`=>-]{0,8}(PASS|BLOCK)[\s*_`.!]*$/gim;
const SPEC_VERDICT_RE = /^[\s>*_`#-]*SPEC_VERDICT[\s:*_`=>-]{0,8}(PASS|FAIL)[\s*_`.!]*$/gim;
const QUALITY_VERDICT_RE = /^[\s>*_`#-]*QUALITY_VERDICT[\s:*_`=>-]{0,8}(PASS|BLOCK)[\s*_`.!]*$/gim;
const OUT_OF_SCOPE_LINE_RE = /^\s*(?:[-*+•>]\s*)?(?:\d+[.)]\s+)?[*_`]*OUT_OF_SCOPE[*_`]*\s*:[*_`]*\s*(.+)$/gim;
const EMPTY_NOTE_RE = /^(?:none|n\/?a|없음)(?=$|[\s.,;:)])/i;

/** Extracts `OUT_OF_SCOPE:` non-blocking deferred notes from a review body (fenced code blocks ignored). */
export function extractOutOfScopeNotes(text: string | undefined): string[] {
  const body = stripFences((text ?? '').replace(/\r/g, ''));
  const notes: string[] = [];
  for (const m of body.matchAll(OUT_OF_SCOPE_LINE_RE)) {
    const cleaned = cleanItem(m[1] ?? '');
    if (!cleaned || EMPTY_NOTE_RE.test(cleaned.replace(/[`*_]/g, ''))) continue;
    notes.push(cleaned);
  }
  return [...new Set(notes)];
}

/**
 * Parses a two-verdict (or legacy single-verdict) review report:
 * - Extracts `SPEC_VERDICT: PASS | FAIL`, `QUALITY_VERDICT: PASS | BLOCK`, legacy `VERDICT: PASS | BLOCK`,
 *   `REVIEWED_HEAD`, and non-blocking `OUT_OF_SCOPE:` deferred notes.
 * - Effective overall verdict is `PASS` ONLY if:
 *   - when `SPEC_VERDICT` or `QUALITY_VERDICT` is present: `specVerdict !== 'FAIL'` AND `qualityVerdict !== 'BLOCK'`
 *     AND `rawVerdict !== 'BLOCK'` (`SPEC_VERDICT: FAIL` blocks even if `QUALITY_VERDICT: PASS`);
 *   - otherwise the legacy `VERDICT:` rule applies unchanged (`UNKNOWN` if absent).
 * - `OUT_OF_SCOPE:` items never flip `verdict` to `BLOCK`.
 */
export function parseReviewResult(text: string | undefined): ParsedReviewResult {
  const body = stripFences((text ?? '').replace(/\r/g, ''));
  const specs = [...body.matchAll(SPEC_VERDICT_RE)].map((m) => m[1]!.toUpperCase() as SpecVerdict);
  const qualities = [...body.matchAll(QUALITY_VERDICT_RE)].map((m) => m[1]!.toUpperCase() as QualityVerdict);
  const rawVerdicts = [...body.matchAll(REVIEW_VERDICT_RE)].map((m) => m[1]!.toUpperCase() as ReviewerVerdict);

  const specVerdict: SpecVerdict | undefined = specs.length ? (specs.includes('FAIL') ? 'FAIL' : 'PASS') : undefined;
  const qualityVerdict: QualityVerdict | undefined = qualities.length ? (qualities.includes('BLOCK') ? 'BLOCK' : 'PASS') : undefined;
  const rawVerdict: ReviewerVerdict | undefined = rawVerdicts.length ? (rawVerdicts.includes('BLOCK') ? 'BLOCK' : 'PASS') : undefined;

  let verdict: EffectiveReviewVerdict = 'UNKNOWN';
  if (specVerdict !== undefined || qualityVerdict !== undefined) {
    verdict = (specVerdict === 'FAIL' || qualityVerdict === 'BLOCK' || rawVerdict === 'BLOCK') ? 'BLOCK' : 'PASS';
  } else if (rawVerdict !== undefined) {
    verdict = rawVerdict;
  }

  let reviewedHead: string | undefined;
  for (const m of body.matchAll(/\bREVIEWED_HEAD\b[\s:*_`=>-]{0,8}([0-9a-f]{7,40})\b/gi)) reviewedHead = m[1]!.toLowerCase();
  const outOfScopeNotes = extractOutOfScopeNotes(text);

  return {
    ...(specVerdict ? { specVerdict } : {}),
    ...(qualityVerdict ? { qualityVerdict } : {}),
    verdict,
    ...(reviewedHead ? { reviewedHead } : {}),
    outOfScopeNotes,
  };
}

function stripFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '));
}

function cleanItem(s: string): string {
  return s.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
}

/** Commands named by an evidence bullet: backticked spans first, else the text before an outcome arrow/colon. */
export function evidenceCommands(item: string): string[] {
  const ticks = [...item.matchAll(/`([^`\n]{2,400})`/g)].map((m) => m[1]!.trim()).filter(Boolean);
  if (ticks.length) return ticks;
  const head = item.split(/\s(?:→|->|=>|—|–)\s|:\s/)[0]?.trim() ?? '';
  return head && head.length >= 3 && /[a-z]/i.test(head) && !/^n\/?a\b/i.test(head) ? [head] : [];
}

/** Parses a worker's (or reviewer's) final message against the result contract. */
export function parseWorkerResult(text: string | undefined, role: WorkerResultRole = 'implement'): ParsedWorkerResult {
  const raw = (text ?? '').replace(/\r/g, '');
  const body = stripFences(raw);
  const lines = body.split('\n');
  let evidenceAt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (EVIDENCE_LINE_RE.test(lines[i]!)) { evidenceAt = i; break; }
  }
  const evidence: string[] = [];
  let readOnly = false;
  if (evidenceAt >= 0) {
    const inline = cleanItem(EVIDENCE_LINE_RE.exec(lines[evidenceAt]!)?.[1] ?? '');
    if (/^n\/?a\b/i.test(inline.replace(/[`*_]/g, ''))) readOnly = true;
    else if (inline && !/^(?:none|없음)(?=$|[\s.,;:)])/i.test(inline)) evidence.push(inline);
    let blankRun = 0;
    for (let i = evidenceAt + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.trim()) { blankRun++; if (blankRun > 1 || evidence.length) break; continue; }
      blankRun = 0;
      const bullet = BULLET_RE.exec(line);
      if (bullet) { evidence.push(cleanItem(bullet[1]!)); continue; }
      if (LABEL_LINE_RE.test(line) || /^\s*#{1,6}\s/.test(line)) break;
      // an indented continuation belongs to the previous bullet
      if (/^\s{2,}\S/.test(line) && evidence.length) { evidence[evidence.length - 1] += ` ${cleanItem(line)}`; continue; }
      break;
    }
  }
  let verdict: ParsedWorkerResult['verdict'];
  let specVerdict: SpecVerdict | undefined;
  let qualityVerdict: QualityVerdict | undefined;
  let outOfScopeNotes: string[] | undefined;
  let reviewedHead: string | undefined;
  if (role === 'review') {
    const rev = parseReviewResult(raw);
    if (rev.verdict !== 'UNKNOWN') verdict = rev.verdict;
    specVerdict = rev.specVerdict;
    qualityVerdict = rev.qualityVerdict;
    outOfScopeNotes = rev.outOfScopeNotes;
    reviewedHead = rev.reviewedHead;
  } else {
    const verdicts = [...body.matchAll(WORKER_VERDICT_RE)].map((m) => m[1]!.toUpperCase());
    if (verdicts.length) {
      verdict = verdicts.includes('BLOCKED') ? 'BLOCKED' : (verdicts.at(-1) as WorkerVerdict);
    }
    for (const m of body.matchAll(/\bREVIEWED_HEAD\b[\s:*_`=>-]{0,8}([0-9a-f]{7,40})\b/gi)) reviewedHead = m[1]!.toLowerCase();
  }
  const commands = [...new Set(evidence.flatMap(evidenceCommands))];
  return {
    role,
    ...(verdict ? { verdict } : {}),
    ...(specVerdict ? { specVerdict } : {}),
    ...(qualityVerdict ? { qualityVerdict } : {}),
    ...(outOfScopeNotes?.length ? { outOfScopeNotes } : {}),
    hasEvidence: evidenceAt >= 0,
    readOnly,
    evidence,
    commands,
    ...(reviewedHead ? { reviewedHead } : {}),
  };
}

function normalizeCommand(s: string): string {
  return s.replace(/^\s*\$\s+/, '').replace(/\\\n/g, ' ').replace(/["']/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Tools that run a shell command (Claude `Bash`, Codex `command_execution` → `Bash`, ACP `run_command`/`shell`…). */
const SHELL_TOOL_RE = /bash|shell|exec|command|terminal/i;

/**
 * Wrappers that only change how a command runs, not what runs: `lockf <file>`, `timeout <n>`, `env`/`VAR=…`,
 * `time`, `nice`, `cd <dir> &&` (handled by the segment split).
 */
const WRAPPER_RE = /^(?:lockf(?:\s+-\S+)*\s+\S+|timeout(?:\s+-\S+)*\s+\S+|env|time|nice(?:\s+-n\s+\S+)?|[a-z_][a-z0-9_]*=\S*)\s+/i;

function stripWrappers(cmd: string): string {
  let out = cmd.trim();
  for (let i = 0; i < 6; i++) {
    const next = out.replace(WRAPPER_RE, '');
    if (next === out) break;
    out = next.trim();
  }
  return out;
}

/**
 * The commands a finished shell tool call actually executed, one per `&&` / `||` / `;` / `|` segment, wrappers
 * stripped. Only the command field counts: a description, an argument or `echo <command>` never does.
 */
function executedCommands(tool: DevTool): string[] {
  if (!SHELL_TOOL_RE.test(tool.name)) return [];
  let cmd = '';
  if (tool.input) {
    try {
      const parsed = JSON.parse(tool.input) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const c = (parsed as Record<string, unknown>).command ?? (parsed as Record<string, unknown>).cmd;
        cmd = typeof c === 'string' ? c : Array.isArray(c) ? c.map(String).join(' ') : '';
      }
    } catch {
      cmd = tool.input; // Codex / ACP record the command text itself
    }
  }
  if (!cmd) cmd = tool.summary ?? '';
  cmd = cmd.replace(/^\/bin\/(?:zsh|bash|sh)\s+-l?c\s+/, '');
  return splitShellSegments(cmd).filter((seg) => !seg.conditional)
    .map((seg) => stripWrappers(normalizeCommand(seg.text))).filter(Boolean);
}

/**
 * Quote-aware split of a shell command line into the simple commands it runs, with `conditional: true` for every
 * command a successful call does NOT prove ran. Operators inside quotes are text (`echo "ok; pnpm test"` is one
 * `echo`); a newline right after `&&` / `||` / `|` continues the line. The command is cut into lists (`;`, `&`,
 * newline) of pipelines joined by `&&` / `||`; every command of a pipeline runs when the pipeline does. Proven:
 *   - the first pipeline of each foreground list (it always runs);
 *   - later pipelines only in the LAST list when it is a pure `&&` chain: a finished (exit 0) call then implies every
 *     link ran. Any `||` in the list (`false && cmd || true`), a later list (`false && cmd; true`) or a background
 *     `&` leaves them unproven.
 * Unquoted `# comments` run to the end of the line and keep the operator state (`true || # x\n cmd` stays one list).
 * Anything this model does not cover returns nothing (no command counts as executed, the evidence stays `claimed`):
 * an unterminated quote, subshells / groups `( )` `{ }`, command substitution `$( )` / backticks, heredocs `<<`, and
 * compound commands (`if`, `for`, `while`, `case`, `function`, `!` …). Evidence commands are simple lines in practice.
 */
/** First word of a compound command / reserved word (the simple list model does not cover these). */
const COMPOUND_WORD_RE = /^(?:if|then|else|elif|fi|while|until|do|done|for|case|esac|select|function|coproc|time\s+-p|!)(?:\s|$)/;

export function splitShellSegments(cmd: string): { text: string; conditional: boolean }[] {
  type Pipeline = string[];
  type List = { pipelines: Pipeline[]; hasOr: boolean; background: boolean };
  const lists: List[] = [];
  let list: List = { pipelines: [[]], hasOr: false, background: false };
  let cur = '';
  let quote: '"' | "'" | '' = '';
  let pendingOperator = false; // the last token was && / || / | (a newline continues the command)
  let unsupported = false;
  const pushCommand = () => {
    const text = cur.trim();
    if (text) {
      if (COMPOUND_WORD_RE.test(text)) unsupported = true;
      list.pipelines.at(-1)!.push(text);
      pendingOperator = false;
    }
    cur = '';
  };
  const endList = (background: boolean) => {
    pushCommand();
    list.background = background;
    list.pipelines = list.pipelines.filter((p) => p.length);
    if (list.pipelines.length) lists.push(list);
    list = { pipelines: [[]], hasOr: false, background: false };
    pendingOperator = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      if (c === quote) quote = '';
      cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    // a comment starts at a word boundary and ends before the newline (which is then handled normally)
    if (c === '#' && (!cur || /\s/.test(cur.at(-1)!))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '`' || c === '(' || c === ')' || (c === '{' && cmd[i - 1] !== '$') || (c === '}' && !/\$\{[^}]*$/.test(cur))) return [];
    if (cmd.slice(i, i + 2) === '<<') return [];
    const two = cmd.slice(i, i + 2);
    if (two === '||' || two === '&&') {
      pushCommand();
      if (two === '||') list.hasOr = true;
      list.pipelines.push([]);
      pendingOperator = true;
      i++;
      continue;
    }
    if (c === '|') { pushCommand(); pendingOperator = true; continue; }
    // `true ||\n cmd`: a newline right after an operator continues the same list
    if (c === '\n' && pendingOperator && !cur.trim()) continue;
    if (c === ';' || c === '\n') { endList(false); continue; }
    // `2>&1`, `>&2`, `&>file`, `<&3` are redirections, not the background operator
    if (c === '&' && (cmd[i - 1] === '>' || cmd[i - 1] === '<' || cmd[i + 1] === '>')) { cur += c; continue; }
    if (c === '&') { endList(true); continue; }
    cur += c;
  }
  if (quote) return [];
  endList(false);
  if (unsupported) return [];
  const out: { text: string; conditional: boolean }[] = [];
  lists.forEach((l, li) => {
    const chainProven = li === lists.length - 1 && !l.hasOr && !l.background;
    l.pipelines.forEach((p, pi) => {
      const proven = !l.background && (pi === 0 || chainProven);
      for (const text of p) out.push({ text, conditional: !proven });
    });
  });
  return out;
}

/** The claimed command is the executed one (same program, same leading arguments), not merely mentioned in it. */
function commandMatches(claimed: string, executed: string): boolean {
  const want = stripWrappers(claimed);
  if (want.length < 2) return false;
  return executed === want || executed.startsWith(`${want} `);
}

/** File-mutating tool names across Claude, Codex, ACP, and Antigravity CLIs. */
export const MUTATING_TOOL_RE = /^(?:Edit|Write|MultiEdit|NotebookEdit|apply_patch|edit_file|write_file|patch)$/i;

/**
 * True when `tool` mutated workspace files: any tool carrying a non-empty `diff` (regardless of status, because a
 * partial/failed patch with a diff still mutated state), or a non-error call to a known file-mutating tool name.
 */
export function isMutatingTool(tool: Pick<DevTool, 'name' | 'status' | 'diff'>): boolean {
  if (tool.diff && tool.diff.trim().length > 0) return true;
  if (tool.status === 'error') return false;
  return MUTATING_TOOL_RE.test(tool.name.trim());
}

/** Index of the last file-mutating tool in `tools` (`-1` when no edits occurred). */
export function lastMutatingToolIndex(tools: readonly DevTool[] | undefined): number {
  const list = tools ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (isMutatingTool(list[i]!)) return i;
  }
  return -1;
}

export interface EvidenceDetail {
  status: EvidenceAssessment;
  reason?: string;
  lastEditIndex: number;
  lastVerifiedIndex: number;
}

/**
 * Detailed evidence assessment including freshness:
 * - `verified`: a claimed verification command completed successfully AFTER the last file-mutating tool (or no edits).
 * - `stale`: a claimed verification command matched, but ONLY BEFORE the final file edit (no verification after edit).
 * - `claimed`: evidence lines exist, but no completed shell tool backs them.
 * - `none`: no evidence block / empty.
 * - `n/a`: explicit read-only (`EVIDENCE: n/a (read-only)`).
 */
export function assessEvidenceDetail(
  text: string | undefined,
  tools: readonly DevTool[] | undefined,
  role: WorkerResultRole = 'implement',
): EvidenceDetail {
  const list = tools ?? [];
  const lastEditIndex = lastMutatingToolIndex(list);
  const parsed = parseWorkerResult(text, role);
  if (parsed.readOnly) return { status: 'n/a', lastEditIndex, lastVerifiedIndex: -1 };
  if (!parsed.hasEvidence || !parsed.evidence.length) return { status: 'none', lastEditIndex, lastVerifiedIndex: -1 };
  const claimed = parsed.commands.map(normalizeCommand).filter((c) => c.length >= 2);
  if (!claimed.length || !list.length) return { status: 'claimed', lastEditIndex, lastVerifiedIndex: -1 };

  let lastVerifiedIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (t.status !== 'done') continue;
    const executed = executedCommands(t);
    if (!executed.length) continue;
    if (claimed.some((c) => executed.some((e) => commandMatches(c, e)))) {
      lastVerifiedIndex = i;
    }
  }
  if (lastVerifiedIndex < 0) return { status: 'claimed', lastEditIndex, lastVerifiedIndex: -1 };
  if (lastEditIndex >= 0 && lastVerifiedIndex <= lastEditIndex) {
    return {
      status: 'stale',
      reason: STALE_EVIDENCE_REASON,
      lastEditIndex,
      lastVerifiedIndex,
    };
  }
  return { status: 'verified', lastEditIndex, lastVerifiedIndex };
}

/**
 * Cross-checks the `EVIDENCE:` commands of a final message against the tool calls that actually completed in that
 * turn: `verified` (a claimed command matches a finished call after the last edit, or no edits), `stale` (matching
 * verification ran only before the final edit), `claimed` (evidence lines but no finished call backs them), `none`
 * (no evidence block / empty), `n/a` (read-only).
 */
export function assessEvidence(text: string | undefined, tools: readonly DevTool[] | undefined, role: WorkerResultRole = 'implement'): EvidenceAssessment {
  return assessEvidenceDetail(text, tools, role).status;
}

export interface CompletionPatchInput {
  /** Whether the task is expected to change code (NOT roles `review` | `formalize`, NOT kind `investigate`). */
  isCodeChanging?: boolean;
  kind?: TaskKind;
  role?: WorkerResultRole;
  tools?: readonly DevTool[];
  /** Explicit git diff / working-tree change probe result (`false` = confirmed zero diff; `undefined` = unknown). */
  hasDiffChanges?: boolean;
  text?: string;
}

export interface CompletionPatchAssessment {
  emptyPatch: boolean;
  gap?: 'empty_patch';
  mutatingToolCount: number;
  reason?: string;
}

/**
 * Empty-patch completion gate: for code-changing tasks, flags `emptyPatch: true` / `gap: 'empty_patch'` when a worker
 * reports completion with 0 file-mutating tool calls AND confirmed `hasDiffChanges === false` (unless explicitly
 * blocked via `VERDICT: BLOCKED`).
 */
export function assessCompletionPatch(input: CompletionPatchInput): CompletionPatchAssessment {
  const codeChanging = input.isCodeChanging ?? (!isReadOnlyRole(input.role) && input.kind !== 'investigate');
  const mutatingToolCount = (input.tools ?? []).filter((t) => isMutatingTool(t)).length;
  if (!codeChanging) return { emptyPatch: false, mutatingToolCount };
  const parsed = parseWorkerResult(input.text, input.role ?? 'implement');
  if (parsed.verdict === 'BLOCKED') return { emptyPatch: false, mutatingToolCount };
  if (mutatingToolCount === 0 && input.hasDiffChanges === false) {
    return {
      emptyPatch: true,
      gap: 'empty_patch',
      mutatingToolCount: 0,
      reason: '코드 변경 작업이 파일 수정 도구 호출과 git diff 변경 없이 완료를 보고했습니다.',
    };
  }
  return { emptyPatch: false, mutatingToolCount };
}

/**
 * Normalized failure fingerprint (UUIDs, ISO timestamps, URLs, paths, shas, hex addresses and numbers removed) so
 * "the same failure" is recognizable even when line numbers, temp paths, timestamps or UUIDs differ.
 */
export function failureFingerprint(text: string | undefined): string {
  return (text ?? '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(?:~|\.{1,2})?\/(?:[\w.@-]+\/)*[\w.@-]+/g, '<path>')
    .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
    .replace(/\b[0-9a-f]{7,64}\b/g, '<sha>')
    .replace(/\d+(?:\.\d+)*/g, '#')
    .replace(/[^\p{L}#<>]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}
