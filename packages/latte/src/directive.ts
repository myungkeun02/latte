/**
 * Turn Model Pinning for Dev Latte.
 *
 * Detects explicit developer requests in a message ("클로드로", "코덱스로", "제미나이로",
 * "딥시크로", "use claude", "with codex", "switch to gemini", etc.) and routes that turn
 * to the requested vendor/model. A mere mention ("코덱스 요금 얼마야?", "how is claude?")
 * is NOT treated as an order.
 */

import type { LlmVendor } from './bridge.js';

export interface ModelDirective {
  /** Human-readable model label shown in replies and system prompts. */
  label: string;
  vendor: LlmVendor;
  model?: string;
  /** Present when the user requested a model that is disabled/unavailable in this environment. */
  unsupported?: string;
}

export interface DetectModelDirectiveOptions {
  /** Vendors that are explicitly disabled or unavailable in the current environment. */
  disabledVendors?: Partial<Record<LlmVendor, string>>;
}

const KO_ORDER_AFTER =
  /^[^.?!\n]{0,20}?(?:(?:모델|에이전트|api|API)\s*(?:으로|로)|으로|로(?:\s|$|[,.!?])|써서|써\s*줘|이용해|이용하|사용해|사용하|돌려|해\s*줘|해봐)/i;

const EN_ORDER_BEFORE =
  /(?:\b(?:use|using|with|via|ask|run\s+(?:with|on)|switch\s+to|route\s+to|try)\s+)$/i;

const EN_ORDER_AFTER =
  /^(?:\s+(?:model|cli|agent))?\s*(?:to\s+\w+|for\s+this|please|instead|\b(?:now|here)\b|:|,)/i;

interface PatternSpec {
  re: RegExp;
  directive: ModelDirective;
}

const MENTION_PATTERNS: PatternSpec[] = [
  { re: /(?:^|\s)@claude\b/i, directive: { label: 'Claude', vendor: 'claude' } },
  { re: /(?:^|\s)@codex\b/i, directive: { label: 'Codex', vendor: 'codex' } },
  { re: /(?:^|\s)@gemini\b/i, directive: { label: 'Gemini', vendor: 'gemini' } },
  { re: /(?:^|\s)@opencode\b/i, directive: { label: 'OpenCode', vendor: 'opencode' } },
  { re: /(?:^|\s)@agy\b/i, directive: { label: 'Antigravity CLI', vendor: 'agy' } },
  { re: /(?:^|\s)@deepseek\b/i, directive: { label: 'DeepSeek', vendor: 'deepseek' } },
];

const PATTERNS: PatternSpec[] = [
  {
    re: /\bclaude\s*opus\b|클로드\s*오퍼스|오퍼스/i,
    directive: { label: 'Claude Opus', vendor: 'claude', model: 'claude-opus-4-6' },
  },
  {
    re: /\bclaude\s*sonnet\b|클로드\s*소넷|소넷/i,
    directive: { label: 'Claude Sonnet', vendor: 'claude', model: 'claude-sonnet-4-6' },
  },
  {
    re: /\bclaude\b|클로드/i,
    directive: { label: 'Claude', vendor: 'claude' },
  },
  {
    re: /\bcodex\b|코덱스|\bgpt[-\s]?5\b|\bgpt[-\s]?4o\b|지피티/i,
    directive: { label: 'Codex', vendor: 'codex' },
  },
  {
    re: /\bgemini\b|제미나이|제미니/i,
    directive: { label: 'Gemini', vendor: 'gemini' },
  },
  {
    re: /\bopen\s*code\b|오픈\s*코드/i,
    directive: { label: 'OpenCode', vendor: 'opencode' },
  },
  {
    re: /\bdeep\s*seek\b|딥\s*시크|딥\s*식/i,
    directive: { label: 'DeepSeek', vendor: 'deepseek' },
  },
  {
    re: /\bagy\b|안티그래비티/i,
    directive: { label: 'Antigravity CLI', vendor: 'agy' },
  },
];

/**
 * Extracts an explicit turn model directive from a developer message, or `null` if none.
 */
export function detectModelDirective(
  text: string,
  opts?: DetectModelDirectiveOptions,
): ModelDirective | null {
  const t = text.trim();
  if (!t) return null;

  for (const { re, directive } of MENTION_PATTERNS) {
    if (!re.test(t)) continue;
    const disabledReason = opts?.disabledVendors?.[directive.vendor];
    if (disabledReason) {
      return { ...directive, unsupported: disabledReason };
    }
    return { ...directive };
  }

  for (const { re, directive } of PATTERNS) {
    const m = re.exec(t);
    if (!m) continue;

    const before = t.slice(0, m.index);
    const after = t.slice(m.index + m[0].length);
    const isOrder =
      KO_ORDER_AFTER.test(after) || EN_ORDER_BEFORE.test(before) || EN_ORDER_AFTER.test(after);

    if (!isOrder) continue;

    const disabledReason = opts?.disabledVendors?.[directive.vendor];
    if (disabledReason) {
      return { ...directive, unsupported: disabledReason };
    }
    return { ...directive };
  }
  return null;
}

/**
 * System prompt addendum when a turn is pinned to a user-selected model.
 */
export function formatDirectivePrompt(directive: ModelDirective): string {
  if (directive.unsupported) {
    return (
      `\n[Model Directive Unavailable] The developer asked to run this turn with ${directive.label}, ` +
      `but it is currently unavailable (${directive.unsupported}). State this clearly in the first sentence ` +
      `and offer to proceed with the default model instead.`
    );
  }
  return (
    `\n[Model Directive] The developer explicitly pinned this turn to ${directive.label}. ` +
    `You are executing on ${directive.label}. Perform the requested analysis or orchestration directly ` +
    `using tool outputs — do not silently ignore the model choice.`
  );
}
