import { describe, expect, it } from 'vitest';
import {
  allowedDevAsk,
  decideAsk,
  isClarifyingAsk,
  isShortFollowup,
  oneQuestion,
} from '../src/ask-policy.js';
import { buildReplyEvents, formatPlainReply } from '../src/choreography.js';
import { detectModelDirective, formatDirectivePrompt } from '../src/directive.js';

describe('ask-policy (Act-First / Anti-Menu)', () => {
  it('flags lazy menu replies and forces read-only inspection first', () => {
    const draft = {
      reply: '어떤 프로젝트 상태를 확인해 드릴까요? 알려 주세요.',
      tool_calls: [],
    };
    expect(isClarifyingAsk(draft.reply)).toBe(true);

    const decision = decideAsk('지금 개발 현황 어때?', draft, 0);
    expect(decision.rewrite).toBe(true);
    expect(decision.reason).toBe('pure_menu_ask');
    expect(decision.suggestedReadTools).toContain('dev.status');
  });

  it('flags English lazy menus and suggests PR tools when PRs are mentioned', () => {
    const draft = {
      reply: 'What would you like me to do with the pull requests?',
      tool_calls: [],
    };
    const decision = decideAsk('check open PRs and CI status', draft, 0);
    expect(decision.rewrite).toBe(true);
    expect(decision.suggestedReadTools).toContain('dev.prs');
  });

  it('allows asking without rewrite for destructive or external operations', () => {
    expect(
      allowedDevAsk('force push to main branch', { reply: 'Force push?', tool_calls: [] }),
    ).toBe('destructive');
    expect(
      allowedDevAsk('PR #42 머지해줘', { reply: 'PR #42를 머지할까요?', tool_calls: [] }),
    ).toBe('external');

    const decision = decideAsk(
      'merge PR #42 now',
      { reply: 'Confirm merging PR #42 into main?', tool_calls: [] },
      0,
    );
    expect(decision.rewrite).toBe(false);
    expect(decision.reason).toBe('external');
  });

  it('does not rewrite when an inspection tool is already called in the plan', () => {
    const decision = decideAsk(
      'check status',
      { reply: 'Checking now — which project first?', tool_calls: [{ tool: 'dev.status' }] },
      0,
    );
    expect(decision.rewrite).toBe(false);
    expect(decision.reason).toBe('attempt_present');
  });

  it('trims multi-question replies down to one question and detects short follow-ups', () => {
    const trimmed = oneQuestion(
      'Checked api-server. Should I run tests first? Or should I open a PR? Want Codex to review?',
    );
    expect(trimmed).toBe('Checked api-server. Should I run tests first?');

    expect(isShortFollowup('응 진행해')).toBe(true);
    expect(isShortFollowup('yes')).toBe(true);
    expect(isShortFollowup('현황')).toBe(false);
    expect(isShortFollowup('status?')).toBe(false);
  });
});

describe('directive (Turn Model Pinning)', () => {
  it('detects explicit Korean and English model directives', () => {
    expect(detectModelDirective('클로드로 src/auth/jwt.ts 분석해줘')).toMatchObject({
      vendor: 'claude',
      label: 'Claude',
    });
    expect(detectModelDirective('코덱스로 PR #42 리뷰해줘')).toMatchObject({
      vendor: 'codex',
      label: 'Codex',
    });
    expect(detectModelDirective('제미나이로 요약해')).toMatchObject({
      vendor: 'gemini',
      label: 'Gemini',
    });
    expect(detectModelDirective('딥시크로 코드 체크해줘')).toMatchObject({
      vendor: 'deepseek',
      label: 'DeepSeek',
    });
    expect(detectModelDirective('use claude to inspect the failing tests')).toMatchObject({
      vendor: 'claude',
    });
    expect(detectModelDirective('review this diff with codex')).toMatchObject({
      vendor: 'codex',
    });
  });

  it('ignores mere mentions that are not model orders', () => {
    expect(detectModelDirective('클로드 사용량 어때?')).toBeNull();
    expect(detectModelDirective('how much quota does codex have left?')).toBeNull();
  });

  it('marks disabled vendors as unsupported with clear system prompt', () => {
    const d = detectModelDirective('딥시크로 리뷰해줘', {
      disabledVendors: { deepseek: 'OpenAI-compatible endpoint not configured' },
    });
    expect(d?.unsupported).toContain('not configured');
    expect(formatDirectivePrompt(d!)).toContain('Model Directive Unavailable');
  });
});

describe('choreography (Native AppEvent replies)', () => {
  it('collapses short simple replies into a single native MessageEvent bubble', () => {
    const events = buildReplyEvents(
      {
        summary: 'All 3 tests pass in `src/auth/jwt.ts:42`.',
        sections: [],
        choices: [],
        nextActions: ['Open PR', 'Run lint'],
      },
      { model: 'Claude' },
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('message');
    expect(events[0]?.text).toContain('src/auth/jwt.ts:42');
    expect(events[0]?.nextActions).toEqual(['Open PR', 'Run lint']);
    expect(events[0]?.model).toBe('Claude');
  });

  it('emits structured analytical events with ack, sections, structuredCard, and followup chips', () => {
    const rich = {
      ack: 'Inspecting CI & open PRs.',
      summary: 'PR #42 is ready to merge; 1 attention item is blocking `local/sess-1`.',
      sections: [
        { heading: 'Open PRs', body: 'PR #42 (`feat/jwt-refresh`) — CI green, APPROVED.' },
        { heading: 'Blockers', body: '`local/sess-1` waiting permission for `pnpm test:integration`.' },
      ],
      card: {
        kind: 'checklist' as const,
        title: 'Release Checklist',
        items: [
          { label: 'Unit tests', detail: 'Passing (42/42)' },
          { label: 'Merge PR #42', detail: 'Awaiting approval' },
        ],
      },
      followup: 'Want me to approve the integration test permission first?',
      choices: [
        { id: 'yes', label: 'Approve permission' },
        { id: 'later', label: 'Wait' },
      ],
      nextActions: ['Merge PR #42', 'Inspect local/sess-1'],
    };

    const events = buildReplyEvents(rich);
    expect(events).toHaveLength(3);
    expect(events[0]?.text).toBe('Inspecting CI & open PRs.');
    expect(events[1]?.text).toBe(rich.summary);
    expect(events[1]?.text).not.toContain('Open PRs');
    expect(events[1]?.text).not.toContain('Release Checklist');
    expect(events[1]?.fallbackText).toContain('Open PRs');
    expect(events[1]?.fallbackText).toContain('Release Checklist');
    expect(events[1]?.sections).toHaveLength(2);
    expect(events[1]?.structuredCard?.kind).toBe('checklist');
    expect(events[2]?.text).toContain('approve the integration test');
    expect(events[2]?.choices).toHaveLength(2);
    expect(events[2]?.nextActions).toEqual(['Merge PR #42', 'Inspect local/sess-1']);

    const plain = formatPlainReply(rich);
    expect(plain).toContain('[Release Checklist]');
  });
});
