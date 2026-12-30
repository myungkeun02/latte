/**
 * Deterministic pre-PR safety and quality gates.
 *
 * These checks are pure (no I/O, no model calls), so every path that opens a PR can run them identically:
 * - secret leakage in added diff lines (findings are redacted; raw tokens are never returned)
 * - high-risk paths that need explicit approval before merge
 * - UI change detection and before/after visual evidence
 * - CI pass and a reviewer from a different model family than the author
 */
import type { ModelFamily } from './external-hooks.js';

export type PrePrSensitivity = 'sensitive' | 'masked' | 'public';

export type SecretKind =
  | 'anthropic_key'
  | 'openai_key'
  | 'stripe_key'
  | 'github_token'
  | 'aws_access_key'
  | 'google_api_key'
  | 'slack_token'
  | 'private_key'
  | 'database_url';

export interface SecretFinding {
  kind: SecretKind;
  /** 1-based line number in the diff text. */
  line: number;
  /** Redacted token: a short scheme prefix plus `***`. Never contains the raw secret. */
  redacted: string;
}

interface SecretPattern {
  kind: SecretKind;
  re: RegExp;
  redact: (token: string) => string;
}

const redactGeneric = (prefixLen: number) => (token: string) => `${token.slice(0, prefixLen)}***`;
const redactUntil = (ch: string) => (token: string) => {
  const i = token.indexOf(ch);
  return `${i >= 0 ? token.slice(0, i + 1) : token.slice(0, 4)}***`;
};

/** High-confidence credential patterns, checked against added lines only. Order avoids overlapping matches. */
const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'anthropic_key',
    re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}/g,
    redact: redactGeneric(7),
  },
  {
    kind: 'openai_key',
    re: /(?<![A-Za-z0-9_-])sk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{16,}/g,
    redact: (token) => `${token.startsWith('sk-proj-') ? 'sk-proj-' : 'sk-'}***`,
  },
  {
    kind: 'stripe_key',
    re: /(?<![A-Za-z0-9_-])(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,})/g,
    redact: (token) => {
      if (token.startsWith('whsec_')) return 'whsec_***';
      const parts = token.split('_');
      return `${parts[0]}_${parts[1]}_***`;
    },
  },
  {
    kind: 'github_token',
    re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,})/g,
    redact: (token) => {
      if (token.startsWith('github_pat_')) return 'github_pat_***';
      const i = token.indexOf('_');
      return `${token.slice(0, i + 1)}***`;
    },
  },
  {
    kind: 'aws_access_key',
    re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    redact: () => 'AKIA***',
  },
  {
    kind: 'google_api_key',
    re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{16,}/g,
    redact: () => 'AIza***',
  },
  {
    kind: 'slack_token',
    re: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{8,}/g,
    redact: redactUntil('-'),
  },
  {
    kind: 'private_key',
    re: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/g,
    redact: () => '-----BEGIN PRIVATE KEY-----***',
  },
];

const ENV_TEMPLATE_RE = /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]*\}\}|%\{[^}]*\}|<[^>]*>)$/;
const PLACEHOLDER_CRED_RE = /^(?:app|user|username|postgres|postgresql|mysql|redis|mongo|mongodb|root|admin|password|pass|passwd|pwd|secret|changeme|change_me|example|sample|dummy|test|testing|dev|local|localhost|placeholder|redacted|none|null|your[_-]?(?:user|username|password|pass|pwd|secret|token)|\*+|x+|\.\.\.)$/i;

/** Database/cache URLs carrying userinfo (`user:pass@host`, `:pass@host`, or token-as-user `@host`). */
const DB_URL_RE = /\b(postgres(?:ql)?(?:\+[a-z0-9._-]+)?|mysql2?(?:\+[a-z0-9._-]+)?|rediss?|mongodb(?:\+srv)?):\/\/([^\s'"`<>/@]+)@(\[[^\s\]'"`<>]+\]|[^\s'"`<>/?#@:]+)/gi;

/** Extracts the credential portion after the first `:` outside template delimiters (`${...}`, `{{...}}`, `%{...}`, `<...>`). */
function extractUserinfoSecret(userinfo: string): string {
  let braceDepth = 0;
  let angleDepth = 0;
  for (let i = 0; i < userinfo.length; i++) {
    const ch = userinfo[i]!;
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === ':' && braceDepth === 0 && angleDepth === 0) {
      return userinfo.slice(i + 1);
    }
  }
  return userinfo;
}

function isPlaceholderCred(value: string): boolean {
  const v = value.trim();
  if (!v || v.length < 2) return true;
  return ENV_TEMPLATE_RE.test(v) || PLACEHOLDER_CRED_RE.test(v);
}

function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost'
    || h.endsWith('.localhost')
    || h === '127.0.0.1'
    || h === '::1'
    || h === '0.0.0.0'
    || h === 'host.docker.internal'
    || h === 'testdb';
}

/**
 * Scans added lines (`+`, excluding `+++` headers) for high-confidence secrets.
 * Localhost and placeholder database fixtures (e.g. `postgres://app:app@127.0.0.1:5432/app_test`) are ignored.
 * Findings are always redacted to a short prefix + `***`; the raw secret value never appears in the result.
 */
export function detectDiffSecrets(diffText: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  const lines = String(diffText ?? '').split(/\r?\n/);
  const push = (kind: SecretKind, line: number, redacted: string) => {
    const key = `${kind}:${line}:${redacted}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ kind, line, redacted });
  };

  lines.forEach((rawLine, idx) => {
    if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) return;
    const content = rawLine.slice(1);
    const lineNo = idx + 1;

    for (const pattern of SECRET_PATTERNS) {
      for (const m of content.matchAll(pattern.re)) {
        const token = m[0];
        const redacted = pattern.redact(token);
        if (!redacted.includes('***')) continue;
        push(pattern.kind, lineNo, redacted);
      }
    }

    for (const m of content.matchAll(DB_URL_RE)) {
      const scheme = m[1]!.toLowerCase();
      const userinfo = m[2]!;
      const host = m[3]!;
      if (isLocalHost(host)) continue;
      const secret = extractUserinfoSecret(userinfo);
      if (isPlaceholderCred(secret)) continue;
      push('database_url', lineNo, `${scheme}://***`);
    }
  });

  return findings;
}

/** `auth` also covers `authorize` and `authentication`, but not `author` / `authors`. */
const PROTECTED_SEGMENT_RE = /auth(?!or(?:s|ed|ing|ship)?(?![a-z]))|billing|payment|stripe|keychain|secret|oauth/;

const normalizePath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '').trim();

/** Whether `file` is one of `paths` (exact file) or lies under one of them (directory). */
export function pathCovered(paths: readonly string[], file: string): boolean {
  return paths.some((p) => file === p || file.startsWith(p.endsWith('/') ? p : `${p}/`));
}

function isProtectedPath(p: string): boolean {
  const lower = p.toLowerCase();
  return /(?:^|\/)migrations\/.+\.sql$/.test(lower)
    || /^\.github\/workflows\/.+/.test(lower)
    || lower.split('/').some((seg) => PROTECTED_SEGMENT_RE.test(seg));
}

/**
 * High-risk paths that need explicit approval before merge (a governance list, not a blocker by itself).
 * `extraPaths` adds a repo's own files or directories to the generic ones.
 */
export function classifyProtectedPaths(changedFiles: readonly string[], extraPaths: readonly string[] = []): string[] {
  const extra = extraPaths.map(normalizePath).filter(Boolean);
  const files = (changedFiles ?? []).filter((f) => typeof f === 'string').map(normalizePath).filter(Boolean);
  return [...new Set(files)].filter((f) => isProtectedPath(f) || pathCovered(extra, f));
}

const UI_EXT_RE = /\.(?:tsx|jsx|swift|kt|css|scss|html)$/i;

function isUiSource(rawPath: string): boolean {
  const p = normalizePath(rawPath);
  if (!p) return false;
  const segments = p.split('/');
  if (segments.some((s) => s === 'tests' || s === '__tests__')) return false;
  return UI_EXT_RE.test(segments[segments.length - 1] ?? '');
}

/** True when any changed file is UI source outside `tests/` / `__tests__/`. */
export function isUiChangeSet(changedFiles: readonly string[]): boolean {
  return (changedFiles ?? []).some((f) => typeof f === 'string' && isUiSource(f));
}

export type PrePrBlocker =
  | 'secret_leak'
  | 'ci_not_passed'
  | 'missing_cross_vendor_review'
  | 'missing_visual_evidence';

export interface PrePrGateRequest {
  changedFiles: readonly string[];
  diffText: string;
  ciPassed: boolean;
  /** Model family that wrote the change. */
  makerFamily: ModelFamily;
  /** Families that reviewed it; one other than `makerFamily` is required. */
  reviewerFamilies: readonly ModelFamily[];
  sensitivity: PrePrSensitivity;
  /** Families this repo does not trust as the only reviewer, or with `sensitive` changes at all. Default none. */
  restrictedFamilies?: readonly ModelFamily[];
  /** Repo-specific additions to the generic protected paths. */
  extraProtectedPaths?: readonly string[];
  requireVisualEvidence?: boolean;
  allowOwnerVisualReview?: boolean;
  hasVisualBeforeAfter?: boolean;
  isUiChange?: boolean;
}

export interface PrePrGateResult {
  passed: boolean;
  blockers: PrePrBlocker[];
  secretFindings: SecretFinding[];
  protectedPaths: string[];
  requiresOwnerApproval: boolean;
  isUiChange: boolean;
}

/**
 * Evaluates every deterministic pre-PR gate for one candidate change set.
 * `passed: false` iff at least one blocker fires. Protected paths are a non-blocking governance flag that
 * needs explicit approval before merge or release.
 */
export function evaluatePrePrGates(req: PrePrGateRequest): PrePrGateResult {
  const changed = req.changedFiles ?? [];
  const secretFindings = detectDiffSecrets(req.diffText ?? '');
  const protectedPaths = classifyProtectedPaths(changed, req.extraProtectedPaths);
  const isUi = req.isUiChange ?? isUiChangeSet(changed);
  const blockers: PrePrBlocker[] = [];

  if (secretFindings.length > 0) blockers.push('secret_leak');
  if (req.ciPassed !== true) blockers.push('ci_not_passed');

  const restricted = new Set(req.restrictedFamilies ?? []);
  const crossReviewers = [...new Set((req.reviewerFamilies ?? []).filter((f) => f !== req.makerFamily))];
  const restrictedOnSensitive = req.sensitivity === 'sensitive' && [req.makerFamily, ...crossReviewers].some((f) => restricted.has(f));
  if (crossReviewers.every((f) => restricted.has(f)) || restrictedOnSensitive) {
    blockers.push('missing_cross_vendor_review');
  }

  const missingVisual = isUi && req.requireVisualEvidence === true && req.hasVisualBeforeAfter !== true;
  if (missingVisual && !req.allowOwnerVisualReview) {
    blockers.push('missing_visual_evidence');
  }

  return {
    passed: blockers.length === 0,
    blockers,
    secretFindings,
    protectedPaths,
    requiresOwnerApproval: protectedPaths.length > 0 || (missingVisual && req.allowOwnerVisualReview === true),
    isUiChange: isUi,
  };
}
