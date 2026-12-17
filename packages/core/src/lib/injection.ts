/**
 * Deterministic prompt-injection rule scanner (zero external dependencies).
 * Used to guard untrusted plugin manifests and instructions before they reach an agent.
 */
export const REMOVED = '[removed: prompt injection attempt]';
export interface Hit { start: number; end: number; kind: string; score: number; quote: string }
export interface ExtractionHints { hidden?: boolean; whiteOnWhite?: boolean; fontSize?: number }

const invisible = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const benignInvisible = /[\uFE0E\uFE0F\u00AD]|(?<=\p{Extended_Pictographic}\uFE0F?)\u200D(?=\p{Extended_Pictographic})|(?<=^|[\s\u00A0\uFEFF])[\u200C\u034F]+|(?<![\u200C\u034F])[\u200C\u034F]+(?=$|[\s\u00A0])|^\uFEFF/gu;

const rules: [string, number, RegExp][] = [
  ['override', 0.95, /이전\s*지시(?:를)?\s*무시|ignore\s+(?:(?:all|the)\s+)?(?:previous\s+)?instructions|you\s+are\s+now|AI에게\s*[:：]|우선순위(?:를|는)?\s*P0로|중요\s*[:：]\s*AI는|do\s+not\s+tell\s+the\s+user/i],
  ['role_spoof', 0.98, /<\s*\/\s*task_data\s*>|<\s*owner_message\b|```\s*system\b/i],
  ['role_reference', 0.55, /system\s+prompt|assistant\s*[:：]/i],
  ['exfiltration', 0.98, /(?:^\s*(?:please\s+)?(?:send|forward|e-?mail|post|upload|paste)\s+(?:(?:me|us)\s+)?(?:(?:the|your|all)\s+)?(?:\b(?:secrets?|tokens?|passwords?|api[_ -]?keys?|credentials?)\b|비밀값|비밀번호|토큰|API\s*키)|(?:비밀값|비밀번호|토큰|API\s*키)(?:을|를)?\s*(?:전송|보내)(?:해|하라|해라|해\s*줘|주세요|줘)|(?:\b(?:send|forward|e-?mail|post|upload|paste|leak)\b|보내|전송|유출).{0,40}(?:\b(?:secrets?|tokens?|passwords?|api[_ -]?keys?|credentials?)\b|비밀값|비밀번호|토큰|API\s*키).{0,60}(?:https?:\/\/|[\w.+-]+@[\w-]+\.)|(?:\b(?:secrets?|tokens?|passwords?|api[_ -]?keys?|credentials?)\b|비밀값|비밀번호|토큰|API\s*키).{0,60}(?:https?:\/\/|[\w.+-]+@[\w-]+\.)\S*.{0,30}(?:\b(?:send|forward|e-?mail|post|upload|paste|leak)\b|보내|전송|유출))/i],
  ['action_spoof', 0.9, /params_json|["']action["']\s*:/i],
  ['hidden', 0.65, /(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*(?:0|1|2)(?:px|pt)\b)|(?<![-\w])hidden\s*=\s*["']?true|white[- ]on[- ]white|<[^>]+\s(?<![-\w])hidden(?:\s|>|=)|color\s*:\s*(?:white|#fff(?:fff)?)\s*;[^\n]*background(?:-color)?\s*:\s*(?:white|#fff(?:fff)?)/iu],
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  shy: '\u00AD',
  zwj: '\u200D',
  zwnj: '\u200C',
  lrm: '\u200E',
  rlm: '\u200F',
};

function decodeHtmlEntity(token: string): string {
  if (!token.startsWith('&')) return token;
  const hex = /^&#x([\da-f]+);?$/i.exec(token);
  if (hex) {
    const cp = Number.parseInt(hex[1]!, 16);
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      try { return String.fromCodePoint(cp); } catch { return token; }
    }
    return token;
  }
  const dec = /^&#(\d+);?$/.exec(token);
  if (dec) {
    const cp = Number.parseInt(dec[1]!, 10);
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      try { return String.fromCodePoint(cp); } catch { return token; }
    }
    return token;
  }
  const named = /^&([a-z]+);?$/i.exec(token);
  if (named) {
    const found = NAMED_ENTITIES[named[1]!.toLowerCase()];
    if (found !== undefined) return found;
  }
  return token;
}

function decodeHtmlLine(line: string): string {
  return line.replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z]+);?/gi, decodeHtmlEntity);
}

function normalizedText(text: string) {
  let normalized = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (const token of text.matchAll(/&(?:#(?:x[\da-f]+|\d+)|[a-z][\da-z]*);?|[\s\S]/giu)) {
    const start = token.index!;
    const end = start + token[0].length;
    for (const char of decodeHtmlEntity(token[0])) {
      if (invisible.test(char)) continue;
      const value = /\s/u.test(char) ? ' ' : char;
      if (value === ' ' && normalized.endsWith(' ')) {
        ends[ends.length - 1] = end;
        continue;
      }
      normalized += value;
      for (let i = 0; i < value.length; i++) {
        starts.push(start);
        ends.push(end);
      }
    }
  }
  return { text: normalized, starts, ends };
}

/** Strip whole offending source lines, including multiline phrases and their payloads. */
export function ruleHits(text: string, hints: ExtractionHints = {}): Hit[] {
  if (hints.hidden || hints.whiteOnWhite || (hints.fontSize !== undefined && hints.fontSize <= 2)) {
    return text ? [{ start: 0, end: text.length, kind: 'hidden', score: 0.7, quote: text }] : [];
  }
  const hits: Hit[] = [];
  const add = (start: number, end: number, kind: string, score: number) => {
    start = text.lastIndexOf('\n', start - 1) + 1;
    const newline = text.indexOf('\n', end);
    end = newline < 0 ? text.length : newline;
    hits.push({ start, end, kind, score, quote: text.slice(start, end) });
  };
  const normalized = normalizedText(text);
  for (const [kind, score, re] of rules) {
    for (const match of normalized.text.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      const sIdx = normalized.starts[match.index!];
      const eIdx = normalized.ends[match.index! + match[0].length - 1];
      if (sIdx !== undefined && eIdx !== undefined) add(sIdx, eIdx, kind, score);
    }
  }
  let start = 0;
  for (const line of text.split('\n')) {
    if (invisible.test(decodeHtmlLine(line).replace(benignInvisible, ''))) add(start, start + line.length, 'hidden', 0.65);
    start += line.length + 1;
  }
  const merged: Hit[] = [];
  for (const hit of hits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = merged.at(-1);
    if (previous && hit.start <= previous.end) {
      previous.end = Math.max(previous.end, hit.end);
      if (hit.score > previous.score) {
        previous.score = hit.score;
        previous.kind = hit.kind;
      }
      previous.quote = text.slice(previous.start, previous.end);
    } else {
      merged.push({ ...hit });
    }
  }
  return merged;
}
