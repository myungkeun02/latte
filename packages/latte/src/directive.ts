/**
 * Turn Model Pinning for Dev Latte.
 * Detects explicit developer model directives ("클로드로", "use claude", "@codex", etc.)
 * while ignoring mere mentions ("클로드 사용량 어때?").
 */

import type { LlmVendor } from './bridge.js';

export interface ModelDirective {
  label: string;
  vendor: LlmVendor;
  model?: string;
  unsupported?: string;
}

export interface DetectModelDirectiveOptions {
  disabledVendors?: Partial<Record<LlmVendor, string>>;
}

const KO_ORDER_AFTER =
  /^[^.?!\n]{0,20}?(?:(?:모델|에이전트|api|API)\s*(?:으로|로)|으로|로(?:\s|$|[,.!?])|써서|써\s*줘|이용해|이용하|사용해|사용하|돌려|해\s*줘|해봐)/i;
const EN_ORDER_BEFORE = /(?:\b(?:use|using|with|via|ask|run\s+(?:with|on)|switch\s+to|route\s+to|try)\s+)$/i;
const EN_ORDER_AFTER = /^(?:\s+(?:model|cli|agent))?\s*(?:to\s+\w+|for\s+this|please|instead|\b(?:now|here)\b|:|,)/i;

const MENTION_PATTERNS: readonly [RegExp, ModelDirective][] = [
  [/(?:^|\s)@claude\b/i, { label: 'Claude', vendor: 'claude' }],
  [/(?:^|\s)@codex\b/i, { label: 'Codex', vendor: 'codex' }],
  [/(?:^|\s)@gemini\b/i, { label: 'Gemini', vendor: 'gemini' }],
  [/(?:^|\s)@opencode\b/i, { label: 'OpenCode', vendor: 'opencode' }],
  [/(?:^|\s)@agy\b/i, { label: 'Antigravity CLI', vendor: 'agy' }],
  [/(?:^|\s)@deepseek\b/i, { label: 'DeepSeek', vendor: 'deepseek' }],
];

const ORDER_PATTERNS: readonly [RegExp, ModelDirective][] = [
  [/\bclaude\s*opus\b|클로드\s*오퍼스|오퍼스/i, { label: 'Claude Opus', vendor: 'claude', model: 'claude-opus-4-6' }],
  [/\bclaude\s*sonnet\b|클로드\s*소넷|소넷/i, { label: 'Claude Sonnet', vendor: 'claude', model: 'claude-sonnet-4-6' }],
  [/\bclaude\b|클로드/i, { label: 'Claude', vendor: 'claude' }],
  [/\bcodex\b|코덱스|\bgpt[-\s]?5\b|\bgpt[-\s]?4o\b|지피티/i, { label: 'Codex', vendor: 'codex' }],
  [/\bgemini\b|제미나이|제미니/i, { label: 'Gemini', vendor: 'gemini' }],
  [/\bopen\s*code\b|오픈\s*코드/i, { label: 'OpenCode', vendor: 'opencode' }],
  [/\bdeep\s*seek\b|딥\s*시크|딥\s*식/i, { label: 'DeepSeek', vendor: 'deepseek' }],
  [/\bagy\b|안티그래비티/i, { label: 'Antigravity CLI', vendor: 'agy' }],
];

function applyAvailability(directive: ModelDirective, opts?: DetectModelDirectiveOptions): ModelDirective {
  const disabledReason = opts?.disabledVendors?.[directive.vendor];
  return disabledReason ? { ...directive, unsupported: disabledReason } : { ...directive };
}

export function detectModelDirective(text: string, opts?: DetectModelDirectiveOptions): ModelDirective | null {
  const t = text.trim();
  if (!t) return null;

  for (const [re, directive] of MENTION_PATTERNS) {
    if (re.test(t)) return applyAvailability(directive, opts);
  }

  for (const [re, directive] of ORDER_PATTERNS) {
    const m = re.exec(t);
    if (!m) continue;
    const before = t.slice(0, m.index);
    const after = t.slice(m.index + m[0].length);
    if (KO_ORDER_AFTER.test(after) || EN_ORDER_BEFORE.test(before) || EN_ORDER_AFTER.test(after)) {
      return applyAvailability(directive, opts);
    }
  }
  return null;
}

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
