/**
 * Act-First / Anti-Menu Policy for Dev Latte.
 * Forces read-only inspection before asking clarifying menus; allows asking only for
 * destructive/external operations or genuine write disambiguation, capped to one question.
 */

export const READ_ONLY_DEV_TOOLS = new Set<string>([
  'dev.status', 'dev.attention', 'dev.prs', 'dev.sessions',
  'dev.projects', 'dev.usage', 'files.search', 'files.read',
]);

export const MUTATING_DEV_TOOLS = new Set<string>([
  'dev.start', 'dev.stop', 'dev.steer',
  'dev.attention.resolve', 'dev.attention.snooze',
  'memory.remember', 'memory.forget',
]);

export interface PlanSummaryForPolicy {
  reply: string;
  question?: { text: string; options?: string[] } | null;
  tool_calls: { tool: string; args?: Record<string, unknown> }[];
}

export type AllowedAskReason = 'destructive' | 'external' | 'ambiguous_write';

export interface AskPolicyDecision {
  rewrite: boolean;
  reason:
    | AllowedAskReason
    | 'no_ask'
    | 'attempt_present'
    | 'pure_menu_ask'
    | 'needs_inspection'
    | 'already_inspected';
  suggestedReadTools: string[];
}

const CLARIFYING_ASK_RE = new RegExp(
  [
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

const TOOL_HINTS: readonly [RegExp, string][] = [
  [/\b(?:pr|prs|pull\s*request|ci|merge|review)\b|피알|머지|리뷰/i, 'dev.prs'],
  [/\b(?:attention|approval|approve|permission|block|waiting|stuck)\b|승인|권한|대기|막힌|블로커/i, 'dev.attention'],
  [/\b(?:usage|quota|limit|token|burn|rate|cost)\b|사용량|토큰|한도|쿼터|비용/i, 'dev.usage'],
  [/\b(?:project|repo|workspace|model)\b|프로젝트|레포|모델/i, 'dev.projects'],
  [/\b(?:session|turn|log|diff|worktree)\b|세션|턴|로그/i, 'dev.sessions'],
];

export function isClarifyingAsk(reply: string, question?: { text: string } | null): boolean {
  return Boolean(question?.text?.trim()) || CLARIFYING_ASK_RE.test(reply);
}

export function allowedDevAsk(
  message: string,
  plan: Pick<PlanSummaryForPolicy, 'reply' | 'question' | 'tool_calls'>,
): AllowedAskReason | null {
  const combined = `${message}\n${plan.question?.text ?? ''}`;
  if (DESTRUCTIVE_RE.test(combined) || plan.tool_calls.some((t) => t.tool === 'dev.stop')) return 'destructive';
  if (EXTERNAL_RE.test(combined)) return 'external';
  return null;
}

export function suggestReadToolsForMessage(message: string): string[] {
  const tools = new Set<string>(TOOL_HINTS.filter(([re]) => re.test(message)).map(([, t]) => t));
  if (tools.size === 0) tools.add('dev.status').add('dev.attention');
  else tools.add('dev.status');
  return [...tools];
}

export function decideAsk(
  message: string,
  plan: PlanSummaryForPolicy,
  readToolsAlreadyRan = 0,
): AskPolicyDecision {
  const keep = (reason: AskPolicyDecision['reason']): AskPolicyDecision => ({
    rewrite: false,
    reason,
    suggestedReadTools: [],
  });
  if (!isClarifyingAsk(plan.reply, plan.question)) return keep('no_ask');
  const allowed = allowedDevAsk(message, plan);
  if (allowed) return keep(allowed);
  if (plan.tool_calls.some((t) => t.tool !== 'ask')) return keep('attempt_present');
  if (readToolsAlreadyRan > 0) return keep(WRITE_INTENT_RE.test(message) ? 'ambiguous_write' : 'already_inspected');
  return {
    rewrite: true,
    reason: WRITE_INTENT_RE.test(message) ? 'needs_inspection' : 'pure_menu_ask',
    suggestedReadTools: suggestReadToolsForMessage(message),
  };
}

/** Keeps at most ONE question sentence, preserving fenced code blocks and line breaks. */
export function oneQuestion(reply: string): string {
  if (!reply) return '';
  let seenQuestion = false;
  const out = reply.split(/(```[\s\S]*?```)/g).map((seg) => {
    if (!seg || (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6)) return seg;
    return seg
      .split('\n')
      .map((line) => {
        if (!line.trim()) return line;
        const kept = line
          .split(/(?<=[.!?。…])\s+/)
          .filter((s) => {
            if (!s.trim()) return false;
            const isQ = /\?\s*$/.test(s.trim()) || CLARIFYING_ASK_RE.test(s);
            if (!isQ) return true;
            if (seenQuestion) return false;
            seenQuestion = true;
            return true;
          });
        return kept.join(' ');
      })
      .filter((line, idx, arr) => line !== '' || (idx > 0 && idx < arr.length - 1))
      .join('\n');
  });
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export function withoutQuestion<P extends { reply: string; question?: unknown }>(plan: P): P {
  const reply = plan.reply
    .split(/(?<=[.!?。])\s+|\n+/)
    .filter((s) => s.trim() && !/\?\s*$/.test(s.trim()))
    .join(' ')
    .trim();
  return { ...plan, reply, question: null };
}

export function isShortFollowup(message: string): boolean {
  const t = message.trim();
  return Boolean(t) && t.length <= 12 && !/[?？]$/.test(t) &&
    !/(?:status|prs|usage|attention|현황|상태|요약|정리|목록|피알)/i.test(t);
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
