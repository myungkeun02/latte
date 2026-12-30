/**
 * Shift-Left gates: mechanical invariants checked on the working tree before a PR exists, instead of by a reviewer after.
 * `.latte/gates.json` declares which rules run where; the format carries no repo-specific meaning, so any repo can use it.
 * Everything here is deterministic (no model calls). The rules read source text with a small lexer, not a parser: they
 * check exactly the call shapes described at each rule and stay silent about anything else.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { defaultExec, type Exec, type ExecResult } from '../lib/exec.js';
import { redactSecrets } from '../lib/redact.js';
import { maskSecrets } from './instructions.js';
import { confinedFileStat, LATTE_DIR, LATTE_PRINCIPLE_SPECS, LATTE_PRINCIPLES_TOTAL_MAX_BYTES, readConfinedText } from './latte-principles.js';
import {
  classifyProtectedPaths,
  detectDiffSecrets,
  evaluatePrePrGates,
  isUiChangeSet,
  pathCovered,
  type PrePrGateRequest,
  type PrePrGateResult,
  type SecretFinding,
} from './pre-pr-gates.js';

// ---------------------------------------------------------------------------------------------------------------------
// .latte/gates.json

export const LATTE_GATES_FILE = `${LATTE_DIR}/gates.json`;
export type CodeRuleId = 'call_missing_timeout' | 'slice_before_mask';
export type GateSeverity = 'error' | 'warning';

const relPath = z.string().min(1).refine(
  (p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'),
  'must be a repo-relative path without ".."',
);
const identifier = z.string().regex(/^[A-Za-z_$][\w$]*$/, 'must be a plain function or key name');
const severity = z.enum(['error', 'warning']);
const ruleBase = {
  enabled: z.boolean().default(true),
  severity: severity.default('error'),
};
/** Files or directories the rule covers. Empty means the whole repo. */
const rulePaths = z.array(relPath).default([]);

const GatesSchema = z.strictObject({
  version: z.literal(1),
  /** Size caps of the principle docs, paths relative to `.latte/`. A repo can lower the built-in caps, not raise them. */
  principles: z.strictObject({
    maxTotalBytes: z.int().positive().max(LATTE_PRINCIPLES_TOTAL_MAX_BYTES).default(LATTE_PRINCIPLES_TOTAL_MAX_BYTES),
    files: z.array(z.strictObject({ path: relPath, maxBytes: z.int().positive() }).refine(
      (f) => f.maxBytes <= (LATTE_PRINCIPLE_SPECS.find((s) => s.name === f.path)?.maxBytes ?? LATTE_PRINCIPLES_TOTAL_MAX_BYTES),
      'maxBytes is above the built-in cap',
    )).default(LATTE_PRINCIPLE_SPECS.map((s) => ({ path: s.name, maxBytes: s.maxBytes }))),
  }).prefault({}),
  invariants: z.strictObject({
    rules: z.strictObject({
      /** Calls of `functions` whose options literal sets none of `keys`. Checks nothing until a repo names functions. */
      call_missing_timeout: z.strictObject({
        ...ruleBase,
        paths: rulePaths,
        functions: z.array(identifier).default([]),
        keys: z.array(identifier).min(1).default(['timeoutMs', 'deadlineMs', 'timeout', 'signal']),
      }).prefault({}),
      /** Text clipped inside the argument of one of the masking `functions`. */
      slice_before_mask: z.strictObject({
        ...ruleBase,
        paths: rulePaths,
        functions: z.array(identifier).default(['maskSecrets', 'redactSecrets', 'maskPii']),
      }).prefault({}),
      diff_secrets: z.strictObject(ruleBase).prefault({}),
      /** `extraPaths` adds a repo's own high-risk files or directories to the generic ones. */
      protected_paths: z.strictObject({ ...ruleBase, severity: severity.default('warning'), extraPaths: rulePaths }).prefault({}),
    }).prefault({}),
    /** Known exceptions: one call each, named by text it contains, with the reason it is acceptable. */
    waivers: z.array(z.strictObject({
      rule: z.enum(['call_missing_timeout', 'slice_before_mask']),
      path: relPath,
      contains: z.string().min(8),
      reason: z.string().min(10),
    })).default([]),
  }).prefault({}),
  /** Exceptions for repository-specific preflight tools. These never waive the built-in invariants. */
  preflight: z.strictObject({
    waivers: z.array(z.strictObject({
      rule: z.string().trim().min(1),
      path: relPath,
      reason: z.string().trim().min(1),
    })).optional(),
  }).optional(),
  /** Default verification commands for a change in this repo. Declarative: nothing here executes them. */
  verify: z.strictObject({ commands: z.array(z.string().min(1)).default([]) }).prefault({}),
});

export type LatteGatesConfig = z.infer<typeof GatesSchema>;
export const DEFAULT_LATTE_GATES_CONFIG: LatteGatesConfig = GatesSchema.parse({ version: 1 });

export interface LoadedLatteGates {
  config: LatteGatesConfig;
  source: 'file' | 'default';
  /** Non-empty when the file exists but cannot be used; `config` is then the default. */
  errors: string[];
}

/** Loads `.latte/gates.json`. A missing file means the defaults; a malformed one is reported, never thrown. */
export async function loadLatteGatesConfig(repoRoot: string): Promise<LoadedLatteGates> {
  const file = path.join(repoRoot, LATTE_GATES_FILE);
  if (!await fs.lstat(file).then(() => true, () => false)) return { config: DEFAULT_LATTE_GATES_CONFIG, source: 'default', errors: [] };
  const invalid = (...errors: string[]): LoadedLatteGates => ({ config: DEFAULT_LATTE_GATES_CONFIG, source: 'default', errors });
  const raw = await readConfinedText(repoRoot, LATTE_GATES_FILE, 256 * 1024);
  if (raw === null) return invalid('not a readable regular file inside the repo (symlinks are not followed)');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return invalid('invalid JSON');
  }
  const parsed = GatesSchema.safeParse(json);
  if (!parsed.success) return invalid(...parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  return { config: parsed.data, source: 'file', errors: [] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Lexing

const REGEX_KEYWORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|await|yield|instanceof)$/;

/** Whether a `/` after `before` (code only, comments and strings already blank) starts a regex literal. */
function startsRegex(before: string, next: string): boolean {
  const prev = before.trimEnd();
  const last = prev.at(-1);
  if (last === undefined) return true;
  if (/[\w$]/.test(last)) return REGEX_KEYWORD.test(prev);
  if (last === ')' || last === ']' || last === '<') return false; // `<` is a JSX closing tag
  if (last === '}') return next !== '>'; // `{x} />`
  if (last === '!') return !/[\w$)\]]!$/.test(prev); // `x! / 2`
  return !/(?:\+\+|--)$/.test(prev);
}

/**
 * Returns `src` at the same length with everything that is not code (comments, string, regex and template text) replaced
 * by spaces. Newlines stay. A template's `${expr}` stays as code in parentheses, since its value is part of the string.
 */
function blankNonCode(src: string): string {
  const out = src.split('');
  const blank = (from: number, to: number) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  const braces: ('{' | '${')[] = [];
  let i = 0;
  /** Blanks template text from `i` up to the closing backtick or into the next `${`. */
  const template = () => {
    const from = i;
    while (i < src.length) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') { i++; blank(from, Math.min(i, src.length)); return; }
      if (src[i] === '$' && src[i + 1] === '{') {
        blank(from, i + 1);
        out[i + 1] = '(';
        braces.push('${');
        i += 2;
        return;
      }
      i++;
    }
    blank(from, src.length);
  };
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    const from = i;
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      blank(from, i);
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      blank(from, i);
    } else if (c === '"' || c === "'") {
      i++;
      while (i < src.length && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
      i = Math.min(src[i] === c ? i + 1 : i, src.length);
      blank(from, i);
    } else if (c === '`') {
      out[i++] = ' ';
      template();
    } else if (c === '/' && startsRegex(out.slice(Math.max(0, i - 200), i).join(''), n ?? '')) {
      let inClass = false;
      let k = i + 1;
      while (k < src.length && src[k] !== '\n' && (inClass || src[k] !== '/')) {
        if (src[k] === '\\') k++;
        else if (src[k] === '[') inClass = true;
        else if (src[k] === ']') inClass = false;
        k++;
      }
      if (src[k] === '/') {
        i = k + 1;
        blank(from, i);
      } else i++;
    } else {
      if (c === '{') braces.push('{');
      i++;
      if (c === '}' && braces.pop() === '${') {
        out[from] = ')';
        template();
      }
    }
  }
  return out.join('');
}

const OPEN = '([{';
const CLOSE = ')]}';

/** Index of the bracket that closes the one at `open`, or -1. */
function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (OPEN.includes(code[i]!)) depth++;
    else if (CLOSE.includes(code[i]!) && --depth === 0) return i;
  }
  return -1;
}

/** Index of the bracket that opens the one at `close`, or -1. */
function openOf(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (CLOSE.includes(code[i]!)) depth++;
    else if (OPEN.includes(code[i]!) && --depth === 0) return i;
  }
  return -1;
}

interface Span { from: number; to: number }

/** The top-level comma-separated parts between two brackets (exclusive). */
function splitTopLevel(code: string, open: number, close: number): Span[] {
  const parts: Span[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = from; i < close; i++) {
    if (OPEN.includes(code[i]!)) depth++;
    else if (CLOSE.includes(code[i]!)) depth--;
    else if (code[i] === ',' && depth === 0) {
      parts.push({ from, to: i });
      from = i + 1;
    }
  }
  if (code.slice(from, close).trim() || parts.length === 0) parts.push({ from, to: close });
  return parts;
}

interface Call { name: string; start: number; end: number; args: Span[] }

/** Calls of the named functions (`f(…)`, `x.f(…)`, `f?.(…)`, `f<T>(…)`), not their declarations. */
function findCalls(code: string, names: string): Call[] {
  const calls: Call[] = [];
  for (const m of code.matchAll(new RegExp(`(?<![\\w$])(${names})(?![\\w$])\\s*!?(?:\\?\\.)?\\s*(?:<[^<>()]*>\\s*)?\\(`, 'g'))) {
    if (/\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, m.index - 40), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const close = closeOf(code, open);
    if (close >= 0) calls.push({ name: m[1]!, start: m.index, end: close + 1, args: splitTopLevel(code, open, close) });
  }
  return calls;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rules

interface SourceText { src: string; code: string }
interface RawHit { at: number; call: Call; message: string }
type Rules = LatteGatesConfig['invariants']['rules'];

const anyOf = (names: readonly string[]) => names.map((n) => n.replace(/\$/g, '\\$')).join('|');

/**
 * Whether a spread can bring one of the keys along. `...opts` can (its content is unknown here), and so does an inline
 * literal that names one; `...(x ? { vendor: x } : {})` shows its whole content and has none.
 */
function spreadMaySet(expr: string, setsKey: RegExp): boolean {
  if (setsKey.test(expr)) return true;
  let rest = expr;
  for (let open = rest.indexOf('{'); open >= 0; open = rest.indexOf('{')) {
    const close = closeOf(rest, open);
    if (close < 0) return true;
    rest = rest.slice(0, open) + rest.slice(close + 1);
  }
  return !/(?:^|\?\s*:|&&|\|\||\?\?)[\s()]*$/.test(rest);
}

/**
 * `callModel({…})`, `request(url, {…})`: a configured function whose last argument is an object literal that names no
 * time limit, so it inherits whatever default the callee has. Any other last argument is unknown here and not reported.
 */
function callWithoutTimeout({ src, code }: SourceText, rules: Rules): RawHit[] {
  const { functions, keys } = rules.call_missing_timeout;
  if (!functions.length) return [];
  const names = anyOf(keys);
  const setsKey = new RegExp(`(?<![\\w$.])(?:${names})(?![\\w$])\\s*(?:[,}]|$|:(?!\\s*undefined\\s*(?:[,}]|$)))`);
  const startsWithKey = new RegExp(`^(?:${names})(?![\\w$])`);
  const quotedKey = new RegExp(`^\\s*(['"])(?:${names})\\1\\s*:`);
  return findCalls(code, anyOf(functions)).flatMap((call): RawHit[] => {
    const arg = call.args.at(-1)!;
    const open = arg.from + code.slice(arg.from, arg.to).search(/\S/);
    if (open < arg.from || code[open] !== '{') return [];
    const bounded = splitTopLevel(code, open, closeOf(code, open)).some((p) => {
      const text = code.slice(p.from, p.to).trim();
      if (text.startsWith('...')) return spreadMaySet(text.slice(3), setsKey);
      if (startsWithKey.test(text)) return setsKey.test(text);
      // a quoted key is blank in `code`: what is left starts at its colon
      return text.startsWith(':') && quotedKey.test(src.slice(p.from, p.to));
    });
    if (bounded) return [];
    return [{ at: call.start, call, message: `${call.name}() without ${keys.join(' or ')}: pass an explicit time limit` }];
  });
}

/** What a slice of a list (not of a string) is followed by; `.join('')` puts clipped characters back together. */
const LIST_METHOD = /^\s*(?:\?\.|\.)\s*(?:map|filter|flatMap|forEach|some|every|find|reduce|join)\s*\(/;
const JOIN_NOTHING = /^\s*(?:\?\.|\.)\s*join\s*\(\s*(?:''|""|``)\s*\)/;

/**
 * A string clipped inside the text given to a masking function: the cut can leave half an e-mail address or token, which
 * no longer looks like one and passes unmasked. Mask first, then clip.
 * Only the text itself counts, not a field of an object payload (`mask({ body: s.slice(0, n) })`).
 */
function sliceInsideMask({ src, code }: SourceText, rules: Rules): RawHit[] {
  const { functions } = rules.slice_before_mask;
  if (!functions.length) return [];
  const names = anyOf(functions);
  const hits = new Map<number, RawHit>();
  for (const call of findCalls(code, names)) {
    const arg = call.args[0]!;
    for (const m of code.slice(arg.from, arg.to).matchAll(/(?:\?\.|\.)\s*(slice|substring|substr)\s*\(/g)) {
      const at = arg.from + m.index;
      const open = at + m[0].length - 1;
      const close = closeOf(code, open);
      if (close < 0 || !src.slice(open + 1, close).trim()) continue; // `.slice()` copies
      if (LIST_METHOD.test(code.slice(close + 1, arg.to)) && !JOIN_NOTHING.test(src.slice(close + 1, arg.to))) continue;
      if (insideIndexOrObject(code, arg.from, at) || isMasked(code, at, names)) continue;
      if (!hits.has(at)) hits.set(at, { at, call, message: `.${m[1]}() inside ${call.name}(): mask the whole text first, then clip the result` });
    }
  }
  return [...hits.values()];
}

/** Whether `at` lies in an index expression (`names[id.slice(0, 8)]`) or in braces that open after `from`. */
function insideIndexOrObject(code: string, from: number, at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= from; i--) {
    if (CLOSE.includes(code[i]!)) depth++;
    else if (OPEN.includes(code[i]!)) {
      if (depth > 0) depth--;
      else if (code[i] === '{') return true;
      else if (code[i] === '[' && /[\w$)\].]\s*$/.test(code.slice(Math.max(0, i - 20), i))) return true;
    }
  }
  return false;
}

/** Whether the expression right before `at` is itself a call of a masking function. */
function isMasked(code: string, at: number, names: string): boolean {
  const before = code.slice(0, at).trimEnd();
  if (!before.endsWith(')')) return false;
  return new RegExp(`(?<![\\w$])(?:${names})\\s*$`).test(before.slice(0, Math.max(0, openOf(before, before.length - 1))).slice(-80));
}

const CODE_RULES: Record<CodeRuleId, (s: SourceText, rules: Rules) => RawHit[]> = {
  call_missing_timeout: callWithoutTimeout,
  slice_before_mask: sliceInsideMask,
};
const CODE_RULE_IDS = Object.keys(CODE_RULES) as CodeRuleId[];

export interface GateFinding {
  /** A code rule, `diff_secrets`, `protected_paths`, `principles_over_cap`, `gates_config_invalid`, `stale_waiver` or `pre_pr:<blocker>`. */
  rule: string;
  severity: GateSeverity;
  message: string;
  file?: string;
  /** 1-based. */
  line?: number;
}
export type WaivedFinding = GateFinding & { reason: string };

export interface CodeInvariantResult {
  /** Error-level findings. */
  violations: GateFinding[];
  warnings: GateFinding[];
  waived: WaivedFinding[];
}

const normalize = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const covers = (paths: readonly string[], file: string) => !paths.length || pathCovered(paths.map(normalize), file);

/** JS/TS source that is neither a declaration file nor a test. */
export function isCheckedSource(file: string): boolean {
  const p = normalize(file);
  return /\.[cm]?[jt]sx?$/.test(p) && !/\.d\.[cm]?ts$/.test(p) && !/\.(?:test|spec)\.[^/]+$/.test(p)
    && !p.split('/').some((seg) => seg === 'tests' || seg === 'test' || seg === '__tests__');
}

/** Runs the enabled code rules over the given files (repo-relative paths). Pure. */
export function checkCodeInvariants(
  files: readonly { path: string; content: string }[],
  config: LatteGatesConfig = DEFAULT_LATTE_GATES_CONFIG,
): CodeInvariantResult {
  const result: CodeInvariantResult = { violations: [], warnings: [], waived: [] };
  const { rules, waivers } = config.invariants;
  for (const { path: rawPath, content: src } of files) {
    const file = normalize(rawPath);
    if (!isCheckedSource(file)) continue;
    const active = CODE_RULE_IDS.filter((id) => rules[id].enabled && covers(rules[id].paths, file));
    if (!active.length) continue;
    const text: SourceText = { src, code: blankNonCode(src) };
    const found = active
      .flatMap((id) => CODE_RULES[id](text, rules).map((hit) => ({ id, ...hit })))
      .sort((a, b) => a.at - b.at);
    for (const { id, at, call, message } of found) {
      const finding: GateFinding = { rule: id, severity: rules[id].severity, message, file, line: src.slice(0, at).split('\n').length };
      const waiver = waivers.find((w) => w.rule === id && normalize(w.path) === file && src.slice(call.start, call.end).includes(w.contains));
      if (waiver) result.waived.push({ ...finding, reason: waiver.reason });
      else (finding.severity === 'error' ? result.violations : result.warnings).push(finding);
    }
  }
  return result;
}

/** Maps 1-based line numbers of a unified diff to the new file and line they add. */
function diffLocations(diffText: string, findings: SecretFinding[]): Map<number, { file: string; line: number }> {
  // A large patch may contain millions of additions but only a handful of findings.
  const wanted = new Set(findings.map((finding) => finding.line));
  const at = new Map<number, { file: string; line: number }>();
  let file = '';
  let line = 0;
  let inHunk = false;
  diffText.split(/\r?\n/).forEach((text, i) => {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
    } else if (text.startsWith('diff --git ')) {
      inHunk = false;
    } else if (!inHunk) {
      if (text.startsWith('+++ ')) file = text.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
    } else if (text.startsWith('+')) {
      if (wanted.has(i + 1)) at.set(i + 1, { file, line });
      line++;
    } else if (!text.startsWith('-') && !text.startsWith('\\')) line++;
  });
  return at;
}

// ---------------------------------------------------------------------------------------------------------------------
// Combined report

export interface ShiftLeftGateOptions {
  repoRoot: string;
  /** Reuse the configuration already loaded for this report, including any validation errors. */
  gates?: LoadedLatteGates;
  /** PR creation treats whole-file rules as advisory until a repository opts in. */
  forPrCreation?: boolean;
  /** Repo-relative changed paths, deletions included. */
  changedFiles: string[];
  /** Unified diff of the change, for the secret scan. */
  diffText?: string;
  /** Files to scan instead of reading `changedFiles` from the repo. */
  files?: readonly { path: string; content: string }[];
  /** Optional pre-computed file coverage counters when `files` came from `readSourceFilesWithCoverage`. */
  fileCoverage?: ShiftLeftScanCoverage;
  /** `files` is every source file of the repo, so a waiver that matched nothing is out of date. */
  fullScan?: boolean;
  /** Also evaluate the pre-PR gates (CI, cross-vendor review, visual evidence) with these inputs. */
  prePr?: Omit<PrePrGateRequest, 'changedFiles' | 'diffText'>;
}

export interface ShiftLeftScanCoverage {
  /** Checked source files read and scanned by the invariant rules. */
  scannedFiles: number;
  /** Subset of scanned files exceeding the 4 MiB cap and truncated before scanning. */
  truncatedFiles: number;
  /** Checked source files skipped (missing, unreadable, non-regular, symlinked, or outside repo). */
  skippedFiles: number;
}

export interface ShiftLeftReport {
  /** True when there is no error-level violation. */
  passed: boolean;
  violations: GateFinding[];
  warnings: GateFinding[];
  waived: WaivedFinding[];
  /** Changed paths that need explicit approval before merge. */
  protectedPaths: string[];
  secretFindings: SecretFinding[];
  isUiChange: boolean;
  prePr?: PrePrGateResult;
  /** Transparent file-scanning coverage counters (non-breaking optional telemetry). */
  coverage?: ShiftLeftScanCoverage;
  /** One Korean line. */
  summary: string;
}

export const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

export interface ReadSourceFilesResult {
  files: { path: string; content: string }[];
  coverage: ShiftLeftScanCoverage;
}

/**
 * Reads checked source files among `paths` and returns coverage counters:
 * missing, symlinked, outside-repo, non-regular, or unreadable files increment `skippedFiles`;
 * files exceeding `MAX_SOURCE_BYTES` (4 MiB) are scanned up to the cap and increment `truncatedFiles`.
 */
export async function readSourceFilesWithCoverage(
  repoRoot: string,
  paths: readonly string[],
): Promise<ReadSourceFilesResult> {
  const files: { path: string; content: string }[] = [];
  const coverage: ShiftLeftScanCoverage = { scannedFiles: 0, truncatedFiles: 0, skippedFiles: 0 };
  for (const p of new Set(paths.filter(isCheckedSource).map(normalize))) {
    const stat = await confinedFileStat(repoRoot, p);
    if (!stat) {
      coverage.skippedFiles++;
      continue;
    }
    const content = await readConfinedText(repoRoot, p, MAX_SOURCE_BYTES);
    if (content === null) {
      coverage.skippedFiles++;
      continue;
    }
    files.push({ path: p, content });
    coverage.scannedFiles++;
    if (stat.size > MAX_SOURCE_BYTES) {
      coverage.truncatedFiles++;
    }
  }
  return { files, coverage };
}

/** Reads the checked source files among `paths`; missing files and symlinks are left out. */
export async function readSourceFiles(repoRoot: string, paths: readonly string[]): Promise<{ path: string; content: string }[]> {
  return (await readSourceFilesWithCoverage(repoRoot, paths)).files;
}

async function principleSizeFindings(repoRoot: string, caps: LatteGatesConfig['principles']): Promise<GateFinding[]> {
  const findings: GateFinding[] = [];
  let total = 0;
  for (const { path: rel, maxBytes } of caps.files) {
    const file = `${LATTE_DIR}/${rel}`;
    const size = (await confinedFileStat(repoRoot, file))?.size ?? 0;
    total += size;
    if (size > maxBytes) findings.push({ rule: 'principles_over_cap', severity: 'error', file, message: `${size} bytes, cap ${maxBytes}: agents would get a truncated document` });
  }
  if (total > caps.maxTotalBytes) findings.push({ rule: 'principles_over_cap', severity: 'error', file: `${LATTE_DIR}/`, message: `${total} bytes in total, cap ${caps.maxTotalBytes}` });
  return findings;
}

/** Runs every Shift-Left gate over one change set. */
export async function runShiftLeftGates(opts: ShiftLeftGateOptions): Promise<ShiftLeftReport> {
  const changed = [...new Set(opts.changedFiles.map(normalize))];
  const diffText = opts.diffText ?? '';
  const { config, errors, source } = opts.gates ?? await loadLatteGatesConfig(opts.repoRoot);
  let scannedFilesList: readonly { path: string; content: string }[];
  let coverage: ShiftLeftScanCoverage;
  if (opts.files !== undefined) {
    const filtered: { path: string; content: string }[] = [];
    const computed: ShiftLeftScanCoverage = { scannedFiles: 0, truncatedFiles: 0, skippedFiles: 0 };
    for (const f of opts.files) {
      const normalized = normalize(f.path);
      if (!isCheckedSource(normalized)) continue;
      filtered.push({ path: normalized, content: f.content });
      computed.scannedFiles++;
    }
    scannedFilesList = filtered;
    coverage = opts.fileCoverage ? { ...opts.fileCoverage } : computed;
  } else {
    const read = await readSourceFilesWithCoverage(opts.repoRoot, changed);
    scannedFilesList = read.files;
    coverage = read.coverage;
  }
  const code = checkCodeInvariants(scannedFilesList, config);

  const codeViolations = opts.forPrCreation && source === 'default'
    ? code.violations.map((f): GateFinding => ({ ...f, severity: 'warning' }))
    : code.violations;

  const found: GateFinding[] = [
    ...errors.map((message): GateFinding => ({ rule: 'gates_config_invalid', severity: 'error', file: LATTE_GATES_FILE, message })),
    ...await principleSizeFindings(opts.repoRoot, config.principles),
    ...codeViolations,
    ...code.warnings,
  ];

  const secretRule = config.invariants.rules.diff_secrets;
  const secretFindings = secretRule.enabled ? detectDiffSecrets(diffText) : [];
  const locations = secretFindings.length ? diffLocations(diffText, secretFindings) : undefined;
  for (const s of secretFindings) {
    found.push({ rule: 'diff_secrets', severity: secretRule.severity, message: `${s.kind} in an added line (${s.redacted})`, ...locations?.get(s.line) });
  }

  const protectedRule = config.invariants.rules.protected_paths;
  const protectedPaths = protectedRule.enabled ? classifyProtectedPaths(changed, protectedRule.extraPaths) : [];
  if (protectedPaths.length) {
    found.push({ rule: 'protected_paths', severity: protectedRule.severity, message: `explicit approval needed before merge: ${protectedPaths.join(', ')}` });
  }
  if (opts.fullScan) {
    const stale = config.invariants.waivers.filter((w) => !code.waived.some((f) => f.rule === w.rule && f.file === normalize(w.path) && f.reason === w.reason));
    for (const w of stale) found.push({ rule: 'stale_waiver', severity: 'warning', file: LATTE_GATES_FILE, message: `no ${w.rule} finding in ${w.path} matches "${w.contains}": remove the waiver` });
  }

  const prePr = opts.prePr ? evaluatePrePrGates({ extraProtectedPaths: protectedRule.extraPaths, ...opts.prePr, changedFiles: changed, diffText }) : undefined;
  for (const blocker of prePr?.blockers ?? []) {
    if (blocker === 'secret_leak' && secretRule.enabled && secretRule.severity === 'error') continue; // already listed line by line
    found.push({ rule: `pre_pr:${blocker}`, severity: 'error', message: `pre-PR gate not met: ${blocker}` });
  }

  const violations = found.filter((f) => f.severity === 'error');
  const warnings = found.filter((f) => f.severity === 'warning');
  const passed = violations.length === 0;
  return {
    passed, violations, warnings, waived: code.waived, protectedPaths, secretFindings,
    isUiChange: isUiChangeSet(changed),
    ...(prePr ? { prePr } : {}),
    coverage,
    summary: `Shift-Left 게이트 ${passed ? '통과' : '실패'}: 위반 ${violations.length}건 · 경고 ${warnings.length}건 · 예외 ${code.waived.length}건`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Bugfix proof

export interface BugfixBaselineOptions {
  /** The repository's top-level directory. */
  repoRoot: string;
  /** Test command as argv, run at the worktree's root with `<repoRoot>/node_modules/.bin` on PATH (e.g. `['vitest', 'run', 'tests/x.test.ts']`). */
  command: readonly string[];
  /** Ref without the fix. Default `origin/main`. */
  baseRef?: string;
  /** Files or directories of the fix's test, copied onto the base. Required for every path in `command` the base lacks. */
  testPaths?: readonly string[];
  /** Limit for each run of the command. Default 10 minutes. */
  timeoutMs?: number;
  /** Injectable for tests. */
  run?: Exec;
}

export interface BugfixBaselineResult {
  /** True only when the command passes on HEAD and fails on the base. */
  ok: boolean;
  /** `baseline_test_missing`: the base lacks a file or command the test needs, so its failure says nothing about the bug. */
  reason: 'verified' | 'base_passes' | 'head_fails' | 'baseline_test_missing' | 'error';
  /** Masked output tail that explains the reason. For `verified`: the base failure, to confirm it is the bug itself. */
  detail: string;
}

const GIT_TIMEOUT_MS = 120_000;
/** Commit-ish characters only: no leading `-` (an option), no whitespace, control or glob characters, no `a..b` range. */
const SAFE_REF_RE = /^(?!.*\.\.)[\w@][\w./@{}^~+-]{0,254}$/;

/** Repo-relative form of a path (`./t/` is `t`), or '' for anything that cannot name a file inside the repo. */
function repoPath(raw: string): string {
  const p = path.posix.normalize(raw).replace(/\/+$/, '');
  return !raw || /^[-:/]/.test(raw) || p === '.' || p === '..' || p.startsWith('../') ? '' : p;
}

/** Everything in the command that could be a repo path, also inside `sh -c "…"`, `--flag=path`, `file:12` and `file::test`. */
function commandPaths(command: readonly string[]): string[] {
  const words = command.flatMap((arg) => [arg, ...arg.split(/[\s'"`=;|&()<>]+/)]);
  return [...new Set(words.flatMap((w) => [w, w.replace(/:.*$/, '')]).map(repoPath).filter(Boolean))];
}

/** How shells, Node, Python and test runners say that a file, module, script or command does not exist. */
const NOT_FOUND_OUTPUT = new RegExp([
  'no such file', 'can(?:no|\')t open ', 'ENOENT:', 'command not found', 'command "[^"\\n]*" not found',
  'missing script', 'ERR_PNPM_NO_SCRIPT', 'no test files found', 'no tests? found', 'file or directory not found',
  'cannot find (?:module|package)', 'ERR_MODULE_NOT_FOUND', 'ModuleNotFoundError', 'failed to (?:load url|resolve import)',
].join('|'), 'i');

/**
 * Proves a bugfix test reproduces the bug: it must pass on HEAD and fail on the base. Both runs use one temporary worktree
 * of committed state, HEAD first, so a base failure cannot come from the worktree itself lacking dependencies. The worktree
 * lives under `<repoRoot>/.worktrees/`, where module resolution still reaches the repo's node_modules.
 *
 * A base that fails because something is not there has not reproduced anything. Paths named in the command are compared
 * between both commits up front, and a base run whose output reports a missing file, module or command is not accepted.
 */
export async function verifyBugfixBaselineFailure(opts: BugfixBaselineOptions): Promise<BugfixBaselineResult> {
  const exec = opts.run ?? defaultExec;
  // not `.ax-worktrees/`: the session cleanup sweeps checkouts there that no session refers to
  const parent = path.join(opts.repoRoot, '.worktrees');
  const tail = (r: ExecResult) => redactSecrets(maskSecrets(`${r.stdout}\n${r.stderr}`.trim())).slice(-2000);
  const result = (reason: BugfixBaselineResult['reason'], detail: string): BugfixBaselineResult => ({ ok: reason === 'verified', reason, detail });

  const git = async (cwd: string, ...args: string[]) => {
    const r = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${tail(r) || `exit ${r.code}`}`);
    return r.stdout.trim();
  };
  const [cmd, ...cmdArgs] = opts.command;
  let created = false;
  let dir = '';
  let tree = '';
  try {
    if (!cmd) throw new Error('no test command');
    const baseRef = opts.baseRef ?? 'origin/main';
    if (!SAFE_REF_RE.test(baseRef)) throw new Error(`unusable base ref: ${JSON.stringify(baseRef)}`);
    const testPaths = (opts.testPaths ?? []).map((p) => {
      const rel = repoPath(p);
      if (!rel) throw new Error(`test path is not inside the repo: ${JSON.stringify(p)}`);
      return rel;
    });
    const head = await git(opts.repoRoot, 'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}');
    const base = await git(opts.repoRoot, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`);

    const named = commandPaths(opts.command);
    if (named.length) {
      const present = async (commit: string) => (await git(opts.repoRoot, 'ls-tree', '-z', '--name-only', commit, '--', ...named)).split('\0').filter(Boolean);
      const onBase = new Set(await present(base));
      const missing = (await present(head)).filter((p) => !onBase.has(p)
        && !testPaths.some((c) => c === p || p.startsWith(`${c}/`) || c.startsWith(`${p}/`)));
      if (missing.length) return result('baseline_test_missing', `not on the base: ${missing.join(', ')}. Pass the test files as testPaths to run them there.`);
    }

    created = await fs.mkdir(parent, { recursive: true }) !== undefined;
    dir = await fs.mkdtemp(path.join(parent, 'latte-baseline-'));
    tree = path.join(dir, 'tree');
    await git(opts.repoRoot, 'worktree', 'add', '--detach', tree, head);

    const env = { PATH: [path.join(opts.repoRoot, 'node_modules', '.bin'), process.env.PATH ?? ''].join(path.delimiter) };
    const test = async (where: string) => {
      const r = await exec(cmd, cmdArgs, { cwd: tree, env, timeoutMs: opts.timeoutMs ?? 600_000, processGroup: true });
      // not a test verdict: spawn failure, timeout, a signal
      if (r.timedOut || r.signal || r.code < 0) throw new Error(`test command did not finish on ${where} (${r.timedOut ? 'timeout' : r.signal ?? `exit ${r.code}`}): ${tail(r)}`);
      return r;
    };
    const onHead = await test('HEAD');
    if (onHead.code !== 0) return result('head_fails', tail(onHead));

    await git(tree, 'checkout', '--force', '--detach', base);
    if (testPaths.length) await git(tree, 'checkout', head, '--', ...testPaths);
    const onBase = await test('the base');
    if (onBase.code === 0) return result('base_passes', tail(onBase));
    const notFound = `${onBase.stdout}\n${onBase.stderr}`.split('\n').find((l) => NOT_FOUND_OUTPUT.test(l))
      ?? (onBase.code === 126 || onBase.code === 127 ? `exit ${onBase.code}` : undefined); // shell: cannot execute / not found
    if (notFound !== undefined) {
      return result('baseline_test_missing', `the base run failed because something is missing there, not because of the bug (add it to testPaths if it belongs to the test): ${redactSecrets(maskSecrets(notFound)).trim().slice(0, 300)}\n${tail(onBase)}`);
    }
    return result('verified', tail(onBase));
  } catch (e) {
    return result('error', e instanceof Error ? e.message : String(e));
  } finally {
    if (dir) {
      const remove = () => git(opts.repoRoot, 'worktree', 'remove', '--force', tree);
      await remove().catch(async () => {
        // a half-made tree: delete it by hand, then drop git's record of it, if any
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        await remove().catch(() => undefined);
      });
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      if (created) await fs.rmdir(parent).catch(() => undefined); // only when empty
    }
  }
}
