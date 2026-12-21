/**
 * Act-First / Anti-Menu Policy for Dev Latte.
 *
 * Core principle:
 * - Never respond with a lazy "what would you like me to do?" / "어떻게 해드릴까요?" menu
 *   when read-only inspection tools (`dev.status`, `dev.attention`, `dev.prs`, `dev.sessions`,
 *   `dev.projects`, `dev.usage`, `files.search`, `files.read`) can gather real facts first.
 * - Only pause and ask before acting when the request involves a destructive operation,
 *   an external side effect (PR merge, deploy, publish, push), or genuinely ambiguous write intent.
 * - When a question IS needed, ask at most ONE crisp question carrying the best guess.
 */

export const READ_ONLY_DEV_TOOLS = new Set<string>([
  'dev.status',
  'dev.attention',
  'dev.prs',
  'dev.sessions',
  'dev.projects',
  'dev.usage',
  'files.search',
  'files.read',
]);

export const MUTATING_DEV_TOOLS = new Set<string>([
  'dev.start',
  'dev.stop',
  'dev.steer',
  'dev.attention.resolve',
  'dev.attention.snooze',
  'memory.remember',
  'memory.forget',
]);

export interface PlanSummaryForPolicy {
  reply: string;
  question?: { text: string; options?: string[] } | null;
  tool_calls: { tool: string; args?: Record<string, unknown> }[];
}

export type AllowedAskReason = 'destructive' | 'external' | 'ambiguous_write';

/** Detects lazy menu / clarifying-only replies (Korean & English). */
const CLARIFYING_ASK_RE = new RegExp(
  [
    // Korean clarifying / menu patterns
    '알려\\s*주(?:시면|세요|실\\s*수|실래요)',
    '말씀해\\s*주(?:시면|세요)',
    '확인해\\s*주(?:시면|세요)',
    '무엇을\\s*(?:도와|원하|해\\s*드릴)',
    '뭘\\s*(?:도와|원하|말씀|해\\s*드릴)',
    '어떤\\s*[가-힣\\s]{0,16}(?:인가요|일까요|건가요|원하|먼저)',
    '어느\\s*[가-힣\\s]{0,12}(?:인가요|일까요|건지|건가요|프로젝트)',
    '어떻게\\s*(?:처리할까요|진행할까요|해\\s*드릴까요)',
    '(?:진행|시작|확인|조회)할까요\\?',
    '선택해\\s*주(?:시면|세요)',
    '정보가\\s*(?:없어서|필요)',
    // English clarifying / menu patterns
    'what\\s+would\\s+you\\s+like\\s+(?:me\\s+to\\s+do|to\\s+do)',
    'how\\s+(?:would\\s+you\\s+like|can\\s+i\\s+help|should\\s+i\\s+proceed)',
    'which\\s+(?:one|project|session|repo|pr|option|branch)',
    'please\\s+(?:let\\s+me\\s+know|specify|clarify|choose)',
    'could\\s+you\\s+(?:tell\\s+me|clarify|specify)',
    'would\\s+you\\s+like\\s+me\\s+to\\s+(?:check|inspect|list|look)',
    'confirm\\s+[^?!.]{1,80}\\?',
    'should\\s+i\\s+[^?!.]{1,80}\\?',
  ].join('|'),
  'i',
);

const DESTRUCTIVE_RE =
  /\b(?:rm\s+-rf|force[\s-]?push|--force|reset\s+--hard|drop\s+table|delete\s+(?:branch|repo|all)|wipe|purge|kill\s+all|stop\s+all)\b|강제\s*푸시|완전\s*삭제|영구\s*삭제|브랜치\s*삭제|전부\s*중지|초기화/i;

const EXTERNAL_RE =
  /\b(?:merge\s+(?:pr|pull\s+request|#\d+)|deploy|publish|release|ship\s+to\s+prod|push\s+to\s+main|comment\s+on\s+pr)\b|머지|배포|퍼블리시|릴리즈|프로덕션/i;

const WRITE_INTENT_RE =
  /\b(?:start|create|implement|fix|refactor|build|ship|steer|stop|cancel|kill)\b|구현|수정|고쳐|만들어|시작|중지|멈춰|바꿔/i;

export function isClarifyingAsk(reply: string, question?: { text: string } | null): boolean {
  if (question?.text?.trim()) return true;
  return CLARIFYING_ASK_RE.test(reply);
}

/**
 * Returns the policy reason if asking the developer is explicitly justified, or `null`
 * if Latte should act/inspect first instead of asking.
 */
export function allowedDevAsk(
  message: string,
  plan: Pick<PlanSummaryForPolicy, 'reply' | 'question' | 'tool_calls'>,
): AllowedAskReason | null {
  const combined = `${message}\n${plan.question?.text ?? ''}`;
  if (DESTRUCTIVE_RE.test(combined)) return 'destructive';
  if (EXTERNAL_RE.test(combined)) return 'external';
  if (plan.tool_calls.some((t) => t.tool === 'dev.stop')) return 'destructive';
  return null;
}

export interface AskPolicyDecision {
  /** True when the draft reply is a lazy menu / premature ask and should be rewritten into read-only inspection first. */
  rewrite: boolean;
  reason:
    | AllowedAskReason
    | 'no_ask'
    | 'attempt_present'
    | 'pure_menu_ask'
    | 'needs_inspection'
    | 'already_inspected';
  /** Suggested read-only tools to run automatically before answering. */
  suggestedReadTools: string[];
}

/** Suggests the most relevant read-only tools based on the developer's message. */
export function suggestReadToolsForMessage(message: string): string[] {
  const tools = new Set<string>();
  if (/\b(?:pr|prs|pull\s*request|ci|merge|review)\b|피알|머지|리뷰/i.test(message)) {
    tools.add('dev.prs');
  }
  if (/\b(?:attention|approval|approve|permission|block|waiting|stuck)\b|승인|권한|대기|막힌|블로커/i.test(message)) {
    tools.add('dev.attention');
  }
  if (/\b(?:usage|quota|limit|token|burn|rate|cost)\b|사용량|토큰|한도|쿼터|비용/i.test(message)) {
    tools.add('dev.usage');
  }
  if (/\b(?:project|repo|workspace|model)\b|프로젝트|레포|모델/i.test(message)) {
    tools.add('dev.projects');
  }
  if (/\b(?:session|turn|log|diff|worktree)\b|세션|턴|로그/i.test(message)) {
    tools.add('dev.sessions');
  }
  if (tools.size === 0) {
    tools.add('dev.status');
    tools.add('dev.attention');
  } else {
    tools.add('dev.status');
  }
  return [...tools];
}

/**
 * Decides whether a draft Chief plan violates the Act-First / Anti-Menu policy.
 *
 * @param message The developer's input message
 * @param plan The draft plan from the LLM
 * @param readToolsAlreadyRan Number of read-only tool calls already executed in this turn
 */
export function decideAsk(
  message: string,
  plan: PlanSummaryForPolicy,
  readToolsAlreadyRan = 0,
): AskPolicyDecision {
  if (!isClarifyingAsk(plan.reply, plan.question)) {
    return { rewrite: false, reason: 'no_ask', suggestedReadTools: [] };
  }

  const allowed = allowedDevAsk(message, plan);
  if (allowed) {
    return { rewrite: false, reason: allowed, suggestedReadTools: [] };
  }

  // Already running a real inspection or action alongside a question
  if (plan.tool_calls.some((t) => t.tool !== 'ask')) {
    return { rewrite: false, reason: 'attempt_present', suggestedReadTools: [] };
  }

  // If we already ran read-only tools in this turn and still genuinely need write disambiguation, allow one concise question
  if (readToolsAlreadyRan > 0 && WRITE_INTENT_RE.test(message)) {
    return { rewrite: false, reason: 'ambiguous_write', suggestedReadTools: [] };
  }

  if (readToolsAlreadyRan > 0) {
    return { rewrite: false, reason: 'already_inspected', suggestedReadTools: [] };
  }

  const suggestedReadTools = suggestReadToolsForMessage(message);
  return {
    rewrite: true,
    reason: WRITE_INTENT_RE.test(message) ? 'needs_inspection' : 'pure_menu_ask',
    suggestedReadTools,
  };
}

/**
 * Keeps at most ONE question sentence in a reply ("ask one crisp question at a time"),
 * preserving fenced code blocks (```...```) and intentional line breaks.
 */
export function oneQuestion(reply: string): string {
  if (!reply) return '';
  let seenQuestion = false;
  // Split while preserving fenced code blocks intact
  const segments = reply.split(/(```[\s\S]*?```)/g);
  const outSegments: string[] = [];

  for (const seg of segments) {
    if (!seg) continue;
    if (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) {
      outSegments.push(seg);
      continue;
    }

    const lines = seg.split('\n');
    const keptLines: string[] = [];
    for (const line of lines) {
      if (!line.trim()) {
        keptLines.push(line);
        continue;
      }
      const sentences = line.split(/(?<=[.!?。…])\s+/).filter((s) => s.trim());
      const keptSentences: string[] = [];
      for (const s of sentences) {
        const isQ = /\?\s*$/.test(s.trim()) || CLARIFYING_ASK_RE.test(s);
        if (!isQ) {
          keptSentences.push(s);
        } else if (!seenQuestion) {
          seenQuestion = true;
          keptSentences.push(s);
        }
      }
      if (keptSentences.length > 0) {
        keptLines.push(keptSentences.join(' '));
      }
    }
    outSegments.push(keptLines.join('\n'));
  }

  return outSegments.join('').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strips trailing question sentences when an action has already been taken and no question is warranted.
 */
export function withoutQuestion<P extends { reply: string; question?: unknown }>(plan: P): P {
  const reply = plan.reply
    .split(/(?<=[.!?。])\s+|\n+/)
    .filter((s) => s.trim() && !/\?\s*$/.test(s.trim()))
    .join(' ')
    .trim();
  return { ...plan, reply, question: null };
}

/**
 * Short 1–2 word follow-ups ("응", "진행해", "yes", "2번") add to the previous developer request
 * rather than asking for a global status dump.
 */
export function isShortFollowup(message: string): boolean {
  const t = message.trim();
  if (!t || t.length > 12) return false;
  if (/[?？]$/.test(t)) return false;
  if (/(?:status|prs|usage|attention|현황|상태|요약|정리|목록|피알)/i.test(t)) return false;
  return true;
}

export function followupNote(previousUserMessage: string): string {
  const snippet = previousUserMessage.replace(/\s+/g, ' ').trim().slice(0, 200);
  return (
    `[Short Follow-up] The developer's short reply is a direct continuation of their immediately preceding request ` +
    `"${snippet}". Continue only that request — do not dump unrelated sessions, PRs, or usage summaries.`
  );
}

export const REWRITE_SYSTEM_PROMPT = `
[Act-First / Anti-Menu Rewrite]
Your previous draft asked a clarifying menu question without inspecting the current workspace/DevStudio state.
Rewrite the plan:
1. Call read-only inspection tools first (dev.status, dev.attention, dev.prs, dev.sessions, dev.projects, dev.usage, files.search, files.read) to gather concrete facts.
2. Answer directly with exact file paths, branch names, session IDs, PR numbers, and test/error details — never invent a menu of "what would you like me to do?".
3. Only ask a single concise question with your best guess as the first option if a destructive/external action or genuinely ambiguous write target requires confirmation.
`.trim();
