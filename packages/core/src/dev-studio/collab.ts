/**
 * Collaboration harness (devstudio round 3): AIs from different vendors (claude / codex / agy) talk and build together
 * inside one studio session, over the runner's per-vendor invocation, run slot and bus.
 *
 *   discuss  round-robin; each member gets a compact prompt (transcript tail + the other members' latest turns, labelled
 *            by model), answers them by name and ends with `AGREE: yes|no`; stops early when every member agrees, then
 *            members[0] writes a short conclusion (collabRole 'summary'). Read-only turns.
 *   build    members[0] implements; every other member (each from another model family — Anthropic / OpenAI / Google,
 *            so agy's Claude never reviews Claude) reviews `git diff` with the structured review schema, one after
 *            the other; all must pass. changes_requested → members[0] fixes (all open issues at once), up to maxFixes;
 *            ends `done` (approved) or `needs_owner`.
 *   ship     build, then the test command (or the repo's own test script, 15 min) — failures go back to members[0] —
 *            then commit on `ax/<slug>` (never main), push (never --force), `gh pr create` (Korean body), and an owner
 *            approval card posted by the hub. `gh pr merge --merge` runs ONLY when the owner answers that card "merge";
 *            "보류" leaves the PR open.
 *
 * Every step has a timeout and a plain Korean `detail` when it fails; the state lives in the session file (a daemon
 * restart shows a running pipeline as stopped) and every step is audited (DB on the hub + a JSONL file everywhere).
 * Prompt bodies are never logged or audited.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ActiveRun, DevRunner } from './runner.js';
import { LANGUAGE_RULE } from './runner.js';
import { buildAgentPath } from './tools-rule.js';
import { listStudioSessions, loadStudioSession, saveStudioSession } from './scanner.js';
import { FAMILY_KO, modelFamily } from './external-hooks.js';
import {
  publicCollab, resolveDevModel,
  type CollabKind, type CollabRole, type CollabStage, type CollabStatus, type CollabStep, type DevCollab, type DevReviewPayload, type DevTurn,
  type StoredCollab,
} from './types.js';

// ---- process runner for git / gh / test commands ----

export interface CollabExecResult { ok: boolean; stdout: string; stderr: string; code: number | null; aborted?: boolean; timedOut?: boolean }
export type CollabExec = (bin: string, args: string[], opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string; noCredentials?: boolean }) => Promise<CollabExecResult>;

/**
 * Environment for the test command: no way to push or call GitHub as the owner (credential helpers off, ssh off,
 * every push URL broken, gh on an empty config with a dead token). Pushing and merging happen only in the guarded steps.
 */
export function noCredentialEnv(): Record<string, string> {
  return {
    GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', GIT_SSH_COMMAND: '/usr/bin/false', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'url.no-push-from-tests://.pushInsteadOf', GIT_CONFIG_VALUE_1: '',
    GH_TOKEN: 'disabled-for-tests', GITHUB_TOKEN: 'disabled-for-tests', GH_CONFIG_DIR: path.join(os.tmpdir(), 'ax-collab-no-gh'),
  };
}

const OUT_CAP = 200_000;

/** No shell; its own process group so a timeout or stop also ends the test runner's children. */
export const defaultCollabExec: CollabExec = (bin, args, opts) => new Promise((resolve) => {
  if (!opts.cwd || !fsSync.existsSync(opts.cwd)) {
    resolve({ ok: false, stdout: '', stderr: '작업 폴더가 없어요.', code: null });
    return;
  }
  const home = os.homedir();
  if (opts.signal?.aborted) {
    resolve({ ok: false, stdout: '', stderr: '', code: null, aborted: true });
    return;
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: buildAgentPath(process.env.PATH, home),
    CI: '1', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', FORCE_COLOR: '0',
  };
  if (opts.noCredentials) {
    for (const k of ['SSH_AUTH_SOCK', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[k];
    Object.assign(env, noCredentialEnv());
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, args, { cwd: opts.cwd, env, detached: true, stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  } catch (e) {
    resolve({ ok: false, stdout: '', stderr: (e as Error).message, code: null });
    return;
  }
  if (opts.input !== undefined && child.stdin) {
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input);
  }
  let stdout = '';
  let stderr = '';
  let settled = false;
  const killTree = () => {
    try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    const hard = setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000);
    hard.unref?.();
  };
  const finish = (r: CollabExecResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
    resolve(r);
  };
  const onAbort = () => { killTree(); finish({ ok: false, stdout, stderr, code: null, aborted: true }); };
  const timer = setTimeout(() => { killTree(); finish({ ok: false, stdout, stderr, code: null, timedOut: true }); }, opts.timeoutMs);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdout!.on('data', (c: Buffer) => { stdout = (stdout + c.toString('utf8')).slice(-OUT_CAP); });
  child.stderr!.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-OUT_CAP); });
  child.on('error', (e) => finish({ ok: false, stdout, stderr: e.message, code: null }));
  child.on('close', (code) => finish({ ok: code === 0, stdout, stderr, code }));
});

// ---- spec ----

export interface CollabSpec {
  kind: CollabKind; members: string[]; rounds: number; maxFixes: number; testCommand?: string; title?: string;
  /**
   * Ship through to the PR even when reviewers still ask for changes after maxFixes:
   * the open issues are listed in the PR body and the merge card, and nothing merges without the owner's answer.
   */
  finish?: boolean;
  /** Started by an automated path (bot/coordinator), not the owner explicitly: allows devnode API fallback. */
  automated?: boolean;
}

const DEFAULT_TIMEOUTS = {
  discuss: 10 * 60_000,
  implement: 20 * 60_000,
  review: 6 * 60_000,
  test: 15 * 60_000,
  git: 60_000,
  push: 2 * 60_000,
  gh: 2 * 60_000,
} as const;
type TimeoutKey = keyof typeof DEFAULT_TIMEOUTS;

export const APPROVAL_TTL_MS = 48 * 3600_000;
const DIFF_CAP = 60_000;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'production', 'release', 'trunk']);
const SECRET_FILE_RE = /(^|\/)(\.env(\..*)?|.*\.pem|.*\.key|.*\.p8|.*\.p12|id_rsa|id_ed25519|credentials\.json|.*\.keystore|\.npmrc|\.netrc)$/i;

function badInput(code: string, easy: string): Error {
  return Object.assign(new Error(code), { status: 400, code, easy });
}

/** Test runners a `testCommand` may start with (never git / gh / a shell). */
const TEST_BINS = new Set([
  'pnpm', 'npm', 'yarn', 'bun', 'npx', 'node', 'deno', 'vitest', 'jest', 'tsc', 'make', 'swift', 'xcodebuild', 'cargo', 'go',
  'python', 'python3', 'pytest', 'uv', 'poetry', 'tox', 'gradle', './gradlew', 'mvn', './mvnw', 'flutter', 'dart', 'bundle',
  'rake', 'rspec', 'mix', 'dotnet', 'ctest',
]);
/** Words that never belong in a test command (shipping is the pipeline's own guarded step). */
const TEST_FORBIDDEN_WORDS = new Set(['git', 'gh', 'push', 'merge', 'publish', 'deploy', 'release', 'sudo', 'rm', 'curl', 'wget', 'ssh', 'scp']);

/** `testCommand` → argv (no shell): plain words only, a known test runner first, nothing that ships. */
export function parseTestCommand(raw: string): string[] | null {
  const t = raw.trim();
  if (!t || t.length > 200 || !/^[A-Za-z0-9 ._:/=@+,-]+$/.test(t)) return null;
  const argv = t.split(/\s+/);
  if (!TEST_BINS.has(argv[0]!)) return null;
  if (argv.some((w) => TEST_FORBIDDEN_WORDS.has(w.toLowerCase()))) return null;
  return argv;
}

/** Validates `send {collab}` (400 with a Korean message when it can't run). */
export function parseCollabSpec(raw: unknown): CollabSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badInput('invalid_input', '협업 설정을 확인해 주세요.');
  const b = raw as Record<string, unknown>;
  const kind = b.kind;
  if (kind !== 'discuss' && kind !== 'build' && kind !== 'ship') throw badInput('invalid_input', '협업 종류는 discuss, build, ship 중 하나예요.');
  const list = Array.isArray(b.members) ? b.members.filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 120) : [];
  const members = [...new Set(list.map((m) => resolveDevModel(m).id))].slice(0, 4);
  if (members.length < 2) throw badInput('invalid_input', '함께할 모델을 두 개 이상 골라 주세요.');
  if (kind !== 'discuss' && members.slice(1).some((m) => modelFamily(m) === modelFamily(members[0]!))) {
    throw badInput('same_vendor', '검토는 구현한 모델과 다른 회사 모델이 해야 해요. 첫 번째(구현) 모델과 다른 회사(Claude / Codex / Gemini) 모델만 검토자로 골라 주세요.');
  }
  const int = (v: unknown, def: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def);
  let testCommand: string | undefined;
  if (typeof b.testCommand === 'string' && b.testCommand.trim()) {
    if (!parseTestCommand(b.testCommand)) throw badInput('invalid_input', '테스트 명령은 pnpm / npm / swift / cargo 같은 테스트 도구로 시작하고 영문·숫자와 . _ : / = @ + , - 만 쓸 수 있어요(셸 기호, git·gh·push는 안 돼요).');
    testCommand = b.testCommand.trim();
  }
  const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return {
    kind, members,
    rounds: int(b.rounds, 3, 1, 6),
    maxFixes: int(b.maxFixes, 2, 0, 10),
    ...(b.finish === true ? { finish: true } : {}),
    ...(b.automated === true ? { automated: true } : {}),
    ...(testCommand ? { testCommand } : {}),
    ...(title ? { title } : {}),
  };
}

// ---- pure helpers (unit-tested) ----

/** The member's agree flag (`AGREE: yes|no`, `"agree": true`, `동의: 예`) — the last one wins; the marker line is removed. */
export function parseAgree(text: string): { agree?: boolean; text: string } {
  const pats = [
    /\bAGREE\s*[:=：]\s*\**\s*(yes|no|true|false|y|n)\b/gi,
    /"agree"\s*:\s*(true|false)/gi,
    /(?:^|\n)\s*\**\s*동의\s*[:：]\s*\**\s*(예|네|아니오|아니요|yes|no)/gi,
  ];
  let best: { index: number; end: number; yes: boolean } | undefined;
  for (const re of pats) {
    for (const m of text.matchAll(re)) {
      const w = m[1]!.toLowerCase();
      const yes = ['yes', 'true', 'y', '예', '네'].includes(w);
      if (!best || m.index! > best.index) best = { index: m.index!, end: m.index! + m[0].length, yes };
    }
  }
  if (!best) return { text };
  // drop the marker's own line when it is at the end (`AGREE: yes` / ```{"agree": true}```)
  const lineStart = text.lastIndexOf('\n', best.index) + 1;
  const lineEndRaw = text.indexOf('\n', best.end);
  const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
  const after = text.slice(lineEnd).replace(/```/g, '').trim();
  let cleaned = after ? text : text.slice(0, lineStart);
  cleaned = cleaned.replace(/```(?:json)?\s*$/i, '').trimEnd();
  return { agree: best.yes, text: cleaned || text.trim() };
}

/** How a member is called in a discussion: its vendor word, or the model id when two members share a vendor. */
export function mentionHandle(modelId: string, members: string[]): string {
  const v = resolveDevModel(modelId).vendor;
  return members.filter((m) => resolveDevModel(m).vendor === v).length > 1 ? `@${modelId}` : `@${v}`;
}

function label(modelId: string): string {
  return resolveDevModel(modelId).label;
}

/** "A · B" for the reviewers of a build/ship (members after the implementer). */
function labels(ids: string[]): string {
  return ids.map(label).join(' · ');
}

/** The most recent turns that fit in `budget` characters, oldest first (compact transcript tail). */
export function transcriptTail(turns: DevTurn[], budget: number): string {
  const out: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (!t.text || t.status === 'running') continue;
    const who = t.role === 'user' ? '사용자' : t.role === 'review' ? `검토 · ${t.model ? label(t.model) : ''}` : t.role === 'system' ? '시스템' : t.role === 'message' ? '다른 세션' : t.model ? label(t.model) : '에이전트';
    const line = `[${who}] ${t.text.slice(0, 1500)}`;
    if (used + line.length > budget && out.length) break;
    out.unshift(line);
    used += line.length;
  }
  return out.join('\n\n');
}

export function discussPrompt(p: {
  topic: string; me: string; members: string[]; round: number; rounds: number; before: DevTurn[]; latest: Map<string, DevTurn>;
}): string {
  const others = p.members.filter((m) => m !== p.me);
  const lines = [
    `[협업 토론 · ${p.round}/${p.rounds}라운드] 당신은 ${label(p.me)}(${mentionHandle(p.me, p.members)})입니다.`,
    `함께 토론하는 다른 AI: ${others.map((m) => `${label(m)} ${mentionHandle(m, p.members)}`).join(', ')}.`,
    `주제(사용자 요청):\n${p.topic}`,
  ];
  const tail = transcriptTail(p.before, 3000);
  if (tail) lines.push(`이 세션의 이전 대화(최근 부분):\n${tail}`);
  const heard = others.map((m) => p.latest.get(m)).filter((t): t is DevTurn => !!t);
  if (heard.length) {
    lines.push(`다른 참여자들의 최신 발언:\n${heard.map((t) => `[${label(t.model!)} ${mentionHandle(t.model!, p.members)}${t.agree === true ? ' · 동의' : t.agree === false ? ' · 이견' : ''}]\n${t.text.slice(0, 2500)}`).join('\n\n')}`);
  } else {
    lines.push('당신이 처음 발언해요. 주제에 대한 당신의 안을 먼저 제시하세요.');
  }
  const mine = p.latest.get(p.me);
  if (mine) lines.push(`당신의 직전 발언(요약 참고용):\n${mine.text.slice(0, 1200)}`);
  lines.push([
    '규칙:',
    '- 파일을 고치거나 명령을 실행하지 말고 의견만 말하세요.',
    `- 다른 참여자의 말에 이름을 불러(${others.map((m) => mentionHandle(m, p.members)).join(' ')}) 직접 답하세요. 동의하면 왜 동의하는지, 아니면 무엇이 다른지 짧게.`,
    '- 한국어로 600자 안팎.',
    '- 마지막 줄은 반드시 `AGREE: yes`(다른 참여자의 최신 안에 동의하고 더 논의할 게 없음) 또는 `AGREE: no` 중 하나만 쓰세요.',
  ].join('\n'));
  return lines.join('\n\n');
}

export function summaryPrompt(p: { topic: string; turns: DevTurn[]; consensus: boolean }): string {
  return [
    '[협업 토론 · 결론] 방금 끝난 여러 AI의 토론을 사용자에게 짧게 정리하세요. 파일은 고치지 마세요.',
    `주제:\n${p.topic}`,
    `토론 내용:\n${transcriptTail(p.turns, 9000)}`,
    p.consensus ? '모두 동의로 끝났어요.' : '합의하지 못하고 라운드가 끝났어요. 남은 이견을 분명히 적으세요.',
    '형식(한국어, 5줄 이내): 결론 / 합의한 것 / 남은 이견(없으면 생략) / 다음 할 일.',
  ].join('\n\n');
}

/**
 * Implement/fix turns have a time limit (TIMEOUTS.implement); the pipeline runs the test command itself afterwards.
 * A full suite started inside the turn can eat that whole limit (a bot run timed out at 20 min on `npm test`).
 */
/** Appends the owner-language rule (answers in Korean) once; review prompts already ask for a Korean summary too. */
export function withLanguageRule(prompt: string): string {
  return prompt.includes(LANGUAGE_RULE) ? prompt : `${prompt}\n\n${LANGUAGE_RULE}`;
}

export const QUICK_CHECKS = '확인: 테스트 전체는 구현이 끝난 뒤 파이프라인이 따로 돌려요. 직접 확인할 때는 바뀐 부분과 관련된 테스트 파일이나 타입 검사처럼 몇 분 안에 끝나는 것만 돌리고, 전체 테스트 스위트·빌드처럼 오래 걸리는 명령은 돌리지 마세요.';

export function implementPrompt(p: { task: string; me: string; reviewer: string; reviewers?: string[]; before: DevTurn[] }): string {
  const tail = transcriptTail(p.before, 4000);
  return [
    `[협업 빌드 · 구현] 당신은 ${label(p.me)}입니다. 아래 작업을 이 저장소에서 직접 구현하세요. 끝나면 ${labels(p.reviewers?.length ? p.reviewers : [p.reviewer])}가 git diff로 교차 검토해요.`,
    `작업:\n${p.task}`,
    tail ? `이 세션의 이전 대화(최근 부분):\n${tail}` : '',
    '규칙: 파일만 수정하세요. git commit / push / 브랜치 변경은 하지 마세요(파이프라인이 해요). 비밀 정보(.env, 키)는 만들거나 고치지 마세요.',
    QUICK_CHECKS,
    '끝나면 무엇을 왜 바꿨는지 5줄 이내로 요약하세요.',
  ].filter(Boolean).join('\n\n');
}

/**
 * Second ask after an implement turn that changed no file (when the implementer only searched for a
 * missing spec and stopped, and the run failed as "nothing to review" with no word of why).
 */
export const IMPLEMENT_RETRY_TAG = '[협업 빌드 · 구현 재요청]';
export function implementRetryPrompt(task: string): string {
  return [
    `${IMPLEMENT_RETRY_TAG} 직전 차례가 끝났는데 저장소에서 바뀐 파일이 하나도 없어요. 계획·질문·조사만으로는 이 단계가 끝나지 않아요.`,
    `작업:\n${clip(task, 1500)}`,
    '지금 이 저장소의 파일을 직접 고쳐 작업을 구현하세요. 규칙은 앞과 같아요(커밋·푸시·브랜치 변경 금지, 비밀 정보 금지).',
    '대상 PR이 이미 머지·종료됐거나 요청한 변경이 코드에 이미 반영돼 고칠 게 없으면 파일을 고치지 말고, 답의 첫 줄을 "이미 해결됨: <이유>"로 쓰세요.',
    '필요한 자료나 권한이 없어 정말 진행할 수 없을 때만 파일을 고치지 말고, 답의 첫 줄을 "막힘: <이유와 사용자가 해 줄 일>"로 쓰세요.',
  ].join('\n\n');
}

const BLOCKED_MARKER_RE = /^막힘\s*[:：]\s*/;
const RESOLVED_MARKER_RE = /^(?:이미\s*해결됨|ALREADY_RESOLVED)\s*[:：]\s*/i;

/**
 * What the implementer said, for a failure/resolution message: scans top-to-bottom so the first explicit marker
 * (`막힘:` or `이미 해결됨:` / `ALREADY_RESOLVED:`) wins (never lets a body bullet override a top-line `막힘:`).
 */
export function implementerSaid(text: string): { blocked: boolean; resolved?: true; line: string } {
  const lines = text.split('\n').map((l) => l.replace(/\*\*|__/g, '').replace(/^[\s>*#-]+/, '').trim()).filter(Boolean);
  for (const l of lines) {
    if (BLOCKED_MARKER_RE.test(l)) return { blocked: true, line: clip(l.replace(BLOCKED_MARKER_RE, ''), 200) };
    if (RESOLVED_MARKER_RE.test(l)) return { blocked: false, resolved: true, line: clip(l.replace(RESOLVED_MARKER_RE, ''), 200) };
  }
  return { blocked: false, line: clip(lines[0] ?? '', 200) };
}

function resolveImplementerSaid(primaryText: string, fallbackText?: string): { blocked: boolean; resolved?: true; line: string } {
  const primary = implementerSaid(primaryText);
  if (primary.resolved || primary.blocked || !fallbackText) return primary;
  const fallback = implementerSaid(fallbackText);
  if (fallback.resolved || fallback.blocked) return fallback;
  return primary.line ? primary : fallback;
}

/** Second ask after an answer that was empty or not the review schema. */
export const REVIEW_RETRY = '직전 답이 비었거나 형식이 달랐어요. 명령은 실행하지 말고 위 diff와 요약만 보고, 스키마에 맞는 JSON 하나만 답하세요.';

export function reviewPrompt(p: { task: string; implementer: string; summary: string; diff: string; truncated: boolean; round: number; previous: DevReviewPayload[] }): string {
  return [
    `당신은 시니어 코드 리뷰어입니다. ${label(p.implementer)}가 구현한 변경을 읽기 전용으로 교차 검토하세요 (${p.round}차 검토).`,
    '반드시 JSON 스키마에 맞춰 verdict("approved" | "changes_requested" | "comment"), summary(한국어 핵심 요약), issues([{ severity, file?, detail }])만 반환하세요.',
    '정확성·보안·데이터 손실 위험을 먼저 보세요. 꼭 고쳐야 할 것이 없으면 approved.',
    '읽기 전용 검토라 명령 실행(테스트·빌드)은 막혀 있어요. 파일 읽기와 아래 diff로 판단하세요. 테스트는 파이프라인이 따로 돌려요.',
    `작업:\n${p.task}`,
    p.summary ? `구현자 요약:\n${p.summary.slice(0, 2000)}` : '',
    p.previous.length ? `이전 검토 의견:\n${p.previous.map((r, i) => `${i + 1}차 ${r.verdict}: ${r.summary}`).join('\n')}` : '',
    `git diff${p.truncated ? ' (너무 길어 앞부분만)' : ''}:\n${p.diff}`,
  ].filter(Boolean).join('\n\n');
}

/** One fix turn for every reviewer that did not pass this round (a single reviewer = fixPrompt as before). */
export function fixPromptAll(me: string, open: { reviewer: string; review: DevReviewPayload }[]): string {
  if (open.length === 1) return fixPrompt({ me, reviewer: open[0]!.reviewer, review: open[0]!.review });
  const parts = open.map(({ reviewer, review }) => {
    const issues = review.issues.map((i, n) => `${n + 1}. [${i.severity.toUpperCase()}]${i.file ? ` ${i.file}:` : ''} ${i.detail}`).join('\n');
    return [`### ${label(reviewer)}`, `검토 요약: ${review.summary}`, issues ? `지적 항목:\n${issues}` : ''].filter(Boolean).join('\n');
  });
  return [
    `[협업 빌드 · 수정] ${labels(open.map((o) => o.reviewer))}의 교차 검토 결과를 모두 반영해서 코드를 고치세요. 당신은 ${label(me)}입니다.`,
    ...parts,
    '규칙: 파일만 수정하세요(git commit / push 금지). 동의하지 않는 지적은 고치지 말고 이유를 적으세요. 끝나면 무엇을 고쳤는지 5줄 이내로.',
    QUICK_CHECKS,
  ].join('\n\n');
}

export function fixPrompt(p: { me: string; reviewer: string; review: DevReviewPayload }): string {
  const issues = p.review.issues.map((i, n) => `${n + 1}. [${i.severity.toUpperCase()}]${i.file ? ` ${i.file}:` : ''} ${i.detail}`).join('\n');
  return [
    `[협업 빌드 · 수정] ${label(p.reviewer)}의 교차 검토 결과를 반영해서 코드를 고치세요. 당신은 ${label(p.me)}입니다.`,
    `검토 요약: ${p.review.summary}`,
    issues ? `지적 항목:\n${issues}` : '',
    '규칙: 파일만 수정하세요(git commit / push 금지). 동의하지 않는 지적은 고치지 말고 이유를 적으세요. 끝나면 무엇을 고쳤는지 5줄 이내로.',
    QUICK_CHECKS,
  ].filter(Boolean).join('\n\n');
}

export function testFixPrompt(p: { me: string; command: string; output: string }): string {
  return [
    `[협업 배포 · 테스트 수정] 테스트가 실패했어요. 당신은 ${label(p.me)}입니다. 원인을 찾아 코드를 고치세요.`,
    `명령: ${p.command}`,
    `출력(끝부분):\n${p.output}`,
    '규칙: 테스트를 끄거나 지우지 말고 원인을 고치세요. 파일만 수정(git commit / push 금지). 끝나면 5줄 이내로 요약.',
    QUICK_CHECKS,
  ].join('\n\n');
}

/** The repo's own test script (no shell): package.json `test` with its package manager, swift/cargo/go/make/pytest. */
export async function detectTestCommand(repoPath: string): Promise<string[] | null> {
  const has = (f: string) => fsSync.existsSync(path.join(repoPath, f));
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(repoPath, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    const t = pkg.scripts?.test;
    if (typeof t === 'string' && t.trim() && !/no test specified/.test(t)) {
      if (has('pnpm-lock.yaml')) return ['pnpm', 'test'];
      if (has('yarn.lock')) return ['yarn', 'test'];
      if (has('bun.lockb') || has('bun.lock')) return ['bun', 'run', 'test'];
      return ['npm', 'test'];
    }
  } catch { /* no package.json */ }
  if (has('Package.swift')) return ['swift', 'test'];
  if (has('Cargo.toml')) return ['cargo', 'test'];
  if (has('go.mod')) return ['go', 'test', './...'];
  try {
    if (/^test\s*:/m.test(await fs.readFile(path.join(repoPath, 'Makefile'), 'utf8'))) return ['make', 'test'];
  } catch { /* no Makefile */ }
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg')) return ['python3', '-m', 'pytest', '-q'];
  return null;
}

/** The last lines of a command's output (what a person would look at). */
export function outputTail(r: { stdout: string; stderr: string }, chars = 4000): string {
  const all = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  return all.length > chars ? `…${all.slice(-chars)}` : all;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export function isSafeShipBranch(branch: string): boolean {
  return /^ax\/[A-Za-z0-9._/-]{1,90}$/.test(branch) && !branch.includes('..') && !branch.endsWith('/') && !branch.endsWith('.lock')
    && !PROTECTED_BRANCHES.has(branch.slice(3));
}

function slug(s: string): string {
  const ascii = s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return ascii || 'task';
}

const VERDICT_KO: Record<DevReviewPayload['verdict'], string> = { approved: '승인', changes_requested: '수정 요청', comment: '의견' };

export function prBody(p: {
  task: string; implementer: string; reviewer: string; reviewers?: string[]; reviews: { round: number; review: DevReviewPayload; reviewer?: string }[];
  test: { command?: string; passed: boolean | null; attempts: number; tail: string }; branch: string;
  unresolved?: { reviewer: string; review: DevReviewPayload }[];
}): string {
  const open = (p.unresolved ?? []).flatMap((u) => u.review.issues.map((i) => `- [${i.severity}] ${label(u.reviewer)}: ${i.file ? `${i.file}: ` : ''}${clip(i.detail, 300)}`));
  const reviews = p.reviews.map((r) => `- ${r.round}차${r.reviewer && (p.reviewers?.length ?? 0) > 1 ? ` · ${label(r.reviewer)}` : ''} · ${VERDICT_KO[r.review.verdict]} — ${clip(r.review.summary, 300)}${r.review.issues.length ? ` (지적 ${r.review.issues.length}건)` : ''}`);
  const test = p.test.passed === null
    ? '- 테스트 스크립트를 찾지 못해 건너뛰었어요.'
    : `- 명령: \`${p.test.command}\`\n- 결과: ${p.test.passed ? '통과' : '실패'} (${p.test.attempts}번 실행)`;
  return [
    '## 요약',
    clip(p.task, 600),
    '',
    '## 협업',
    `- 구현: ${label(p.implementer)} (\`${p.implementer}\`)`,
    `- 교차 검토: ${(p.reviewers?.length ? p.reviewers : [p.reviewer]).map((r) => `${label(r)} (\`${r}\`)`).join(', ')}`,
    ...reviews,
    '',
    ...(open.length ? ['', '## 남은 검토 의견 (승인되지 않은 채 진행)', ...open.slice(0, 30)] : []),
    '',
    '## 테스트',
    test,
    ...(p.test.tail ? ['', '<details><summary>테스트 출력 끝부분</summary>', '', '```', p.test.tail.slice(-1500).replace(/```/g, "'''"), '```', '</details>'] : []),
    '',
    '## 머지',
    `브랜치 \`${p.branch}\`. 주인 승인 카드에서 **merge**를 골라야 머지돼요(보류하면 PR은 열어 둬요).`,
    '',
    '🤖 AX Dev Studio 협업 파이프라인이 만들었어요.',
  ].join('\n');
}

// ---- pipeline ----

class PipelineEnd extends Error {
  constructor(readonly status: CollabStatus, readonly detail: string, readonly extra?: Record<string, unknown>) { super(status); }
}

interface Ctx {
  sessionId: string;
  repoPath: string;
  run: ActiveRun;
  state: StoredCollab;
  before: DevTurn[];
  images: string[];
  task: string;
  reviews: { round: number; review: DevReviewPayload; reviewer?: string }[];
  lastImplementText: string;
  /** Whether a post-review fix turn that emptied the diff has already used its one-time fix retry. */
  emptyFixRetried?: boolean;
  /** Reviews still asking for changes when a finish-mode ship went on (listed in the PR body and the merge card). */
  unresolved?: { reviewer: string; review: DevReviewPayload }[];
  /** The working tree this build/ship holds (released when the pipeline ends). */
  tree?: string;
}

export interface PendingApproval {
  sessionId: string; token: string; title: string; repoName: string; branch?: string; prUrl?: string; prNumber: number;
  summary: string; expiresAt: string; members: string[];
}

/** Lockfiles and generated/minified bundles whose massive diffs waste reviewer tokens and truncate real code. */
const NOISY_DIFF_FILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Package\.resolved|Podfile\.lock|poetry\.lock|composer\.lock|go\.sum)$|\.(?:min\.js|min\.css|map)$/i;

/**
 * Strips lockfile / minified-bundle sections from a unified `git diff`, replacing them with a concise 1-line summary
 * so cross-model reviewers spend their context budget on actual code changes.
 */
export function stripNoisyDiffSections(diff: string): { diff: string; omitted: string[] } {
  if (!diff.includes('diff --git ')) return { diff, omitted: [] };
  const chunks = diff.split(/(?=^diff --git )/m);
  const kept: string[] = [];
  const omitted: string[] = [];
  for (const chunk of chunks) {
    const m = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    const file = m?.[2] ?? m?.[1] ?? '';
    if (file && NOISY_DIFF_FILE_RE.test(file)) {
      let adds = 0, dels = 0;
      for (const line of chunk.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) adds++;
        else if (line.startsWith('-') && !line.startsWith('---')) dels++;
      }
      omitted.push(`${file} (+${adds}/-${dels})`);
    } else {
      kept.push(chunk);
    }
  }
  if (!omitted.length) return { diff, omitted };
  const body = kept.join('');
  const note = `\n(리뷰 토큰 절약을 위해 생략된 락파일/생성 파일: ${omitted.join(', ')})\n`;
  return { diff: body + note, omitted };
}

export class CollabRunner {
  /** Approval token → session id of every ship pipeline waiting for its card (built by one scan, then kept current). */
  private readonly waiting = new Map<string, string>();
  private indexed?: Promise<void>;
  /** Working tree (real path) → session running a build/ship there: two pipelines never edit and commit one tree. */
  private readonly trees = new Map<string, string>();

  constructor(private readonly r: DevRunner) {}

  /** One scan of the session files at first use (recover() at start, or the hub's first sweep). */
  private ensureIndex(): Promise<void> {
    this.indexed ??= (async () => {
      for (const s of await listStudioSessions(this.axHome)) {
        const a = s.collab?.approval;
        if (a && !a.decided && s.collab?.status === 'needs_owner') this.waiting.set(a.token, s.id);
      }
    })().catch(() => { this.indexed = undefined; });
    return this.indexed;
  }

  private get exec(): CollabExec {
    return this.r.deps.exec ?? defaultCollabExec;
  }

  private timeout(k: TimeoutKey): number {
    return this.r.deps.collabTimeouts?.[k] ?? DEFAULT_TIMEOUTS[k];
  }

  private get axHome(): string {
    return this.r.deps.axHome;
  }

  /** Audit: the hub's DB (when given) and a local JSONL file (dev nodes have no DB). Never prompt bodies. */
  private async audit(kind: string, ref: string, detail: Record<string, unknown>): Promise<void> {
    const row = { at: new Date().toISOString(), host: this.r.hostId, kind, ref, ...detail };
    try {
      const file = path.join(this.axHome, 'dev-studio', 'collab-audit.jsonl');
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.appendFile(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch { /* best effort */ }
    try { await this.r.deps.audit?.(kind, ref, detail); } catch { /* best effort */ }
  }

  /** Persists the state with the session and tells the stream (`event: collab`) and the summary listeners. */
  private async save(sessionId: string, state: StoredCollab): Promise<void> {
    state.updatedAt = new Date().toISOString();
    let written = false;
    await this.r.withSession(sessionId, async () => {
      const latest = await loadStudioSession(this.axHome, sessionId);
      // a newer pipeline of this session replaced this one (e.g. started while a merge ran): never write over it
      if (!latest || (latest.collab && latest.collab.runId !== state.runId)) return;
      latest.collab = state;
      latest.updatedAt = state.updatedAt;
      await saveStudioSession(this.axHome, latest);
      written = true;
    });
    if (!written) return;
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(state)! } });
    this.r.changed(sessionId);
  }

  private async begin(ctx: Ctx, stage: CollabStage, detail?: string): Promise<void> {
    const st = ctx.state;
    st.stage = stage;
    const at = new Date().toISOString();
    const i = st.steps.findIndex((s) => s.stage === stage && s.status === 'pending');
    const step: CollabStep = { stage, status: 'running', at, ...(detail ? { detail } : {}) };
    if (i >= 0) st.steps[i] = step;
    else {
      const firstPending = st.steps.findIndex((s) => s.status === 'pending');
      if (firstPending >= 0) st.steps.splice(firstPending, 0, step); else st.steps.push(step);
    }
    await this.audit('devstudio.collab.step', ctx.sessionId, { runId: st.runId, kind: st.kind, stage, status: 'running' });
    await this.save(ctx.sessionId, st);
  }

  private async end(ctx: Ctx, status: CollabStep['status'], detail?: string): Promise<void> {
    const st = ctx.state;
    const step = [...st.steps].reverse().find((s) => s.status === 'running');
    if (step) {
      step.status = status;
      step.at = new Date().toISOString();
      if (detail) step.detail = detail; else delete step.detail;
    }
    await this.audit('devstudio.collab.step', ctx.sessionId, { runId: st.runId, kind: st.kind, stage: step?.stage ?? st.stage, status, ...(detail ? { detail: detail.slice(0, 300) } : {}) });
    await this.save(ctx.sessionId, st);
  }

  private async finish(sessionId: string, state: StoredCollab, status: CollabStatus, detail: string, extraAudit?: Record<string, unknown>): Promise<void> {
    state.status = status;
    state.detail = detail;
    const at = new Date().toISOString();
    for (const s of state.steps) {
      if (s.status === 'pending') s.status = 'skipped';
      else if (s.status === 'running' && !(status === 'needs_owner' && s.stage === 'approval')) {
        s.status = status === 'done' ? 'done' : 'failed';
        s.at = at;
        if (status === 'stopped') s.detail = '중지했어요.';
      }
    }
    await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status, stage: state.stage, detail: detail.slice(0, 300), ...(extraAudit ?? {}) });
    await this.save(sessionId, state);
  }

  private stopCheck(ctx: Ctx): void {
    if (ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
  }

  /** A pipeline note in the transcript (test results, PR, merge). */
  private async note(sessionId: string, role: CollabRole, text: string, status: 'done' | 'error' = 'done'): Promise<void> {
    const turn: DevTurn = { id: `s-${crypto.randomUUID().slice(0, 8)}`, role: 'system', text, at: new Date().toISOString(), status, collabRole: role };
    await this.r.withSession(sessionId, async () => {
      const latest = await loadStudioSession(this.axHome, sessionId);
      if (!latest) return;
      latest.turns.push(turn);
      latest.updatedAt = turn.at;
      await saveStudioSession(this.axHome, latest);
    });
    this.r.bus.emit(sessionId, { type: 'turn', data: { sessionId, turn } });
    this.r.changed(sessionId);
  }

  /** One member's streamed turn (its own CLI session continues across this pipeline only). */
  private async turn(ctx: Ctx, modelId: string, prompt: string, o: { role: CollabRole; to?: string[]; readOnly?: boolean; timeout: TimeoutKey; finalize?: (t: DevTurn) => void; images?: string[] }) {
    this.stopCheck(ctx);
    const model = resolveDevModel(modelId);
    const resumeId = ctx.state.resume?.[modelId];
    // the owner reads these turns in the app: pipeline prompts carry the same language rule as an ordinary turn
    const res = await this.r.runOne(ctx.sessionId, model, withLanguageRule(prompt), {
      repoPath: ctx.repoPath, controller: ctx.run.controller, images: o.images ?? [], ...(resumeId ? { resumeId } : {}), mirrored: false,
      keepResume: true, readOnly: o.readOnly === true, timeoutMs: this.timeout(o.timeout),
      ...(ctx.state.automated ? { automated: true } : {}),
      extra: { collabRole: o.role, ...(o.to?.length ? { to: o.to } : {}) },
      ...(o.finalize ? { finalize: o.finalize } : {}),
    });
    if (res.sessionRef) ctx.state.resume = { ...(ctx.state.resume ?? {}), [modelId]: res.sessionRef };
    if (res.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!res.ok) {
      const why = clip(res.text.replace(/^[\s\S]*실행 오류:\s*/, ''), 240) || '응답이 비어 있어요.';
      throw new PipelineEnd('failed', `${label(modelId)}가 응답하지 못했어요: ${why}`);
    }
    return res;
  }

  private async git(ctx: Ctx, args: string[], k: TimeoutKey = 'git'): Promise<CollabExecResult> {
    return this.exec('git', args, { cwd: ctx.repoPath, timeoutMs: this.timeout(k), signal: ctx.run.controller.signal });
  }

  private why(r: CollabExecResult, k: TimeoutKey): string {
    if (r.aborted) return '중지했어요.';
    if (r.timedOut) return `시간 초과(${Math.round(this.timeout(k) / 1000)}초)`;
    return clip(outputTail(r, 600), 300) || `종료 코드 ${r.code ?? '?'}`;
  }

  // ---- start ----

  /** `send {collab}`: takes the run slot synchronously (409 busy), stores the owner's line and starts the pipeline. */
  async start(input: { sessionId: string; prompt: string; spec: CollabSpec; images?: string[]; repoPath?: string }): Promise<void> {
    const run = this.r.reserve(input.sessionId, 'running');
    try {
      await this.startInner(input, run);
    } catch (e) {
      this.r.release(input.sessionId, run);
      throw e;
    }
  }

  private async startInner(input: { sessionId: string; prompt: string; spec: CollabSpec; images?: string[]; repoPath?: string }, run: ActiveRun): Promise<void> {
    const loaded = await this.r.load(input.sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    const repoPath = this.r.runDir(input.repoPath || loaded.summary.repoPath || '');
    const spec = input.spec;
    let tree: string | undefined;
    if (spec.kind !== 'discuss') {
      // keyed by the git worktree root (a subdirectory of the same checkout shares its index, HEAD and branch)
      const top = await this.exec('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, timeoutMs: this.timeout('git') });
      const root = top.ok && top.stdout.trim() ? top.stdout.trim() : repoPath;
      try { tree = fsSync.realpathSync(root); } catch { tree = path.resolve(root); }
      // check and take with no await in between
      const holder = this.trees.get(tree);
      if (holder && holder !== input.sessionId) {
        throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '같은 저장소(작업 트리)에서 다른 세션의 협업 작업이 돌고 있어요. 끝난 뒤 다시 시도하거나 작업 트리를 나눠(fork) 주세요.' });
      }
      this.trees.set(tree, input.sessionId);
    }
    try {
      await this.startPipeline(input, run, loaded, repoPath, tree);
    } catch (e) {
      if (tree && this.trees.get(tree) === input.sessionId) this.trees.delete(tree);
      throw e;
    }
  }

  private async startPipeline(
    input: { sessionId: string; prompt: string; spec: CollabSpec; images?: string[] }, run: ActiveRun,
    loaded: NonNullable<Awaited<ReturnType<DevRunner['load']>>>, repoPath: string, tree: string | undefined,
  ): Promise<void> {
    const spec = input.spec;
    const task = input.prompt.trim();
    const { paths, refs } = await this.r.imageRefs(input.images);
    const now = new Date().toISOString();
    const title = spec.title || clip(task, 72) || '협업 작업';
    const stages: CollabStage[] = spec.kind === 'discuss'
      ? [...Array.from({ length: spec.rounds }, () => 'discuss' as const), 'summary']
      : spec.kind === 'build' ? ['implement', 'review'] : ['implement', 'review', 'test', 'commit', 'pr', 'approval'];
    const state: StoredCollab = {
      kind: spec.kind, members: spec.members, status: 'running', round: 0, stage: stages[0]!,
      steps: stages.map((stage) => ({ stage, status: 'pending' as const })),
      title, runId: crypto.randomUUID().slice(0, 12), prompt: task.slice(0, 4000), rounds: spec.rounds, maxFixes: spec.maxFixes,
      ...(spec.finish ? { finish: true } : {}),
      ...(spec.automated ? { automated: true } : {}),
      ...(spec.testCommand ? { testCommand: spec.testCommand } : {}),
      startedAt: now, updatedAt: now,
    };
    const userTurn: DevTurn = { id: `u-${crypto.randomUUID().slice(0, 8)}`, role: 'user', text: task, at: now, status: 'done', to: spec.members, ...(refs.length ? { images: refs } : {}) };
    await this.r.withSession(input.sessionId, async () => {
      if (run.controller.signal.aborted) throw Object.assign(new Error('aborted'), { status: 409, code: 'aborted', easy: '실행이 중지됐어요.' });
      const overlay = await this.r.ensureOverlay(input.sessionId, {
        title: loaded.summary.title || title, repoPath, model: spec.members[0]!, externalId: loaded.externalId, participants: loaded.summary.participants,
      });
      overlay.participants = [...new Set([...(overlay.participants ?? []), ...spec.members])];
      overlay.turns.push(userTurn);
      if (overlay.collab?.approval?.token) this.waiting.delete(overlay.collab.approval.token);
      overlay.collab = state;
      overlay.updatedAt = now;
      await saveStudioSession(this.axHome, overlay);
    });
    this.r.bus.emit(input.sessionId, { type: 'turn', data: { sessionId: input.sessionId, turn: userTurn } });
    this.r.bus.emit(input.sessionId, { type: 'collab', data: { sessionId: input.sessionId, collab: publicCollab(state)! } });
    this.r.setStatus(input.sessionId, 'running');
    await this.audit('devstudio.collab.start', input.sessionId, { runId: state.runId, kind: spec.kind, members: spec.members, rounds: spec.rounds, maxFixes: spec.maxFixes, testCommand: spec.testCommand ?? '' });

    const ctx: Ctx = { sessionId: input.sessionId, repoPath, run, state, before: loaded.overlay?.clearedAt ? loaded.turns.filter((t) => t.at > loaded.overlay!.clearedAt!) : loaded.turns, images: paths, task, reviews: [], lastImplementText: '', ...(tree ? { tree } : {}) };
    this.r.track(this.pipeline(ctx));
  }

  private async pipeline(ctx: Ctx): Promise<void> {
    try {
      if (ctx.state.kind === 'discuss') await this.discuss(ctx);
      else await this.build(ctx);
    } catch (e) {
      // a stop can surface as any step's failure (an aborted git call…): it is reported as stopped, never failed
      const end = ctx.run.controller.signal.aborted ? (e instanceof PipelineEnd && e.status === 'stopped' ? e : new PipelineEnd('stopped', '중지했어요.'))
        : e instanceof PipelineEnd ? e : new PipelineEnd('failed', `예상하지 못한 오류로 멈췄어요: ${clip((e as Error)?.message ?? String(e), 200)}`);
      // a step that was running is the one that failed (its detail says why)
      const running = [...ctx.state.steps].reverse().find((s) => s.status === 'running');
      if (running && end.status !== 'stopped') {
        running.status = end.status === 'done' ? 'done' : 'failed';
        running.detail = end.detail;
        running.at = new Date().toISOString();
      }
      await this.finish(ctx.sessionId, ctx.state, end.status, end.detail, end.extra).catch(() => undefined);
    } finally {
      if (ctx.tree && this.trees.get(ctx.tree) === ctx.sessionId) this.trees.delete(ctx.tree);
      this.r.release(ctx.sessionId, ctx.run);
      this.r.setStatus(ctx.sessionId, 'idle');
    }
  }

  // ---- discuss ----

  private async discuss(ctx: Ctx): Promise<void> {
    const st = ctx.state;
    const latest = new Map<string, DevTurn>();
    const spoken: DevTurn[] = [];
    let consensus = false;
    for (let round = 1; round <= st.rounds && !consensus; round++) {
      st.round = round;
      await this.begin(ctx, 'discuss', `${round}라운드`);
      for (const m of st.members) {
        const prompt = discussPrompt({ topic: ctx.task, me: m, members: st.members, round, rounds: st.rounds, before: ctx.before, latest });
        const res = await this.turn(ctx, m, prompt, {
          role: 'discuss', to: st.members.filter((x) => x !== m), readOnly: true, timeout: 'discuss',
          ...(round === 1 && m === st.members[0] && ctx.images.length ? { images: ctx.images } : {}),
          finalize: (t) => { const a = parseAgree(t.text); t.text = a.text; if (a.agree !== undefined) t.agree = a.agree; },
        });
        latest.set(m, res.turn);
        spoken.push(res.turn);
        if (st.members.every((x) => latest.get(x)?.agree === true)) { consensus = true; break; }
      }
      await this.end(ctx, 'done', consensus ? `${round}라운드 · 모두 동의` : `${round}라운드`);
    }
    await this.begin(ctx, 'summary');
    await this.turn(ctx, st.members[0]!, summaryPrompt({ topic: ctx.task, turns: spoken, consensus }), { role: 'summary', readOnly: true, timeout: 'discuss' });
    await this.end(ctx, 'done');
    await this.finish(ctx.sessionId, st, 'done', consensus ? `${st.round}라운드에서 모두 동의했어요.` : `${st.rounds}라운드 안에 합의하지 못했어요. 결론에 남은 이견을 적었어요.`);
  }

  // ---- build / ship ----

  private async preflight(ctx: Ctx): Promise<void> {
    const st = ctx.state;
    const top = await this.git(ctx, ['rev-parse', '--show-toplevel']);
    if (!top.ok) throw new PipelineEnd('failed', '이 폴더는 git 저장소가 아니라 변경을 검토할 수 없어요.');
    const head = await this.git(ctx, ['rev-parse', 'HEAD']);
    if (head.ok) st.base = head.stdout.trim();
    const br = await this.git(ctx, ['rev-parse', '--abbrev-ref', 'HEAD']);
    st.origBranch = br.ok ? br.stdout.trim() : '';
    if (st.kind !== 'ship') return;
    if (!st.base) throw new PipelineEnd('failed', '첫 커밋이 없는 저장소라 PR을 만들 수 없어요.');
    if (!st.origBranch || st.origBranch === 'HEAD') throw new PipelineEnd('failed', '브랜치가 아닌 커밋(detached HEAD)에 있어요. 브랜치로 옮긴 뒤 다시 시도해 주세요.');
    const dirty = await this.git(ctx, ['status', '--porcelain']);
    const n = dirty.stdout.split('\n').filter(Boolean).length;
    if (!dirty.ok) throw new PipelineEnd('failed', `git 상태를 읽지 못했어요: ${this.why(dirty, 'git')}`);
    if (n) throw new PipelineEnd('failed', `작업 트리에 아직 커밋하지 않은 변경이 ${n}개 있어요. 파이프라인이 만든 변경만 커밋하려면 먼저 정리해 주세요.`);
    const origin = await this.git(ctx, ['remote', 'get-url', 'origin']);
    if (!origin.ok || !origin.stdout.trim()) throw new PipelineEnd('failed', '원격 저장소(origin)가 없어 PR을 만들 수 없어요.');
  }

  /** `git diff <base>` plus untracked files (capped). */
  private async diff(ctx: Ctx): Promise<{ text: string; truncated: boolean; files: number }> {
    const base = ctx.state.base;
    const diffArgs = base ? ['diff', '--no-color', '--no-ext-diff', base, '--'] : ['diff', '--no-color', '--no-ext-diff'];
    const untrackedArgs = ['ls-files', '--others', '--exclude-standard', '-z'];
    let tracked = await this.git(ctx, diffArgs);
    let untracked = tracked.ok ? await this.git(ctx, untrackedArgs) : undefined;
    if (!tracked.ok || !untracked?.ok) {
      if (tracked.aborted || untracked?.aborted || ctx.run.controller.signal.aborted) {
        throw new PipelineEnd('stopped', '중지했어요.');
      }
      // Retry once for transient git errors (e.g. brief .git/index.lock contention).
      await new Promise<void>((r) => { const t = setTimeout(r, 150); t.unref?.(); });
      this.stopCheck(ctx);
      if (!tracked.ok) tracked = await this.git(ctx, diffArgs);
      if (tracked.ok && !untracked?.ok) untracked = await this.git(ctx, untrackedArgs);
    }
    if (!tracked.ok) {
      if (tracked.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
      throw new PipelineEnd('failed', `git diff를 읽지 못했어요: ${this.why(tracked, 'git')}`);
    }
    if (!untracked?.ok) {
      if (untracked?.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
      throw new PipelineEnd('failed', `git ls-files를 읽지 못했어요: ${this.why(untracked!, 'git')}`);
    }
    let text = stripNoisyDiffSections(tracked.stdout).diff;
    const files = untracked.stdout.split('\0').filter(Boolean);
    const root = path.resolve(ctx.repoPath);
    for (const rel of files.slice(0, 40)) {
      if (text.length > DIFF_CAP) break;
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root + path.sep)) continue;
      try {
        const st = await fs.lstat(abs);
        if (!st.isFile()) continue;
        if (SECRET_FILE_RE.test(rel)) { text += `\n--- /dev/null\n+++ b/${rel}\n(비밀 정보로 보이는 새 파일 — 내용 생략)\n`; continue; }
        if (NOISY_DIFF_FILE_RE.test(rel)) { text += `\n--- /dev/null\n+++ b/${rel}\n(락파일/생성 파일 — 리뷰 토큰 절약을 위해 생략)\n`; continue; }
        if (st.size > 80_000) { text += `\n--- /dev/null\n+++ b/${rel}\n(새 파일 ${st.size} bytes — 내용 생략)\n`; continue; }
        const buf = await fs.readFile(abs);
        if (buf.subarray(0, 8000).includes(0)) { text += `\n--- /dev/null\n+++ b/${rel}\n(바이너리 새 파일)\n`; continue; }
        text += `\ndiff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${buf.toString('utf8').split('\n').map((l) => `+${l}`).join('\n')}\n`;
      } catch { /* vanished */ }
    }
    if (files.length > 40) text += `\n(새 파일 ${files.length - 40}개 더 있음)\n`;
    const truncated = text.length > DIFF_CAP;
    return { text: truncated ? text.slice(0, DIFF_CAP) : text, truncated, files: files.length };
  }

  private async review(ctx: Ctx, reviewerId: string): Promise<DevReviewPayload> {
    const st = ctx.state;
    const impl = st.members[0]!;
    const reviewer = resolveDevModel(reviewerId);
    const d = await this.diff(ctx);
    if (!d.text.trim()) {
      const said = implementerSaid(ctx.lastImplementText);
      // After a prior review (e.g. a fix or test-fix turn emptied the diff), never auto-close as `done` without
      // reviewer approval — surface to the owner instead of bypassing the review gate or skipping ship PR/merge.
      if (ctx.reviews.length > 0) {
        if (said.blocked) {
          throw new PipelineEnd('needs_owner', `${label(impl)}가 수정하지 못하고 멈췄어요: ${said.line}`);
        }
        throw new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요. 확인해 주세요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
      }
      if (said.resolved) {
        throw new PipelineEnd('done', `이미 해결되어 변경할 코드가 없어요(검토자 미확인): ${said.line}`, { alreadyResolved: true });
      }
      if (said.blocked) {
        throw new PipelineEnd('needs_owner', `${label(impl)}가 구현하지 못하고 멈췄어요: ${said.line}`);
      }
      throw new PipelineEnd('failed', `${label(impl)}의 구현에서 바뀐 파일이 없어 검토할 게 없어요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
    }
    const placeholder: DevTurn = {
      id: `r-${crypto.randomUUID().slice(0, 8)}`, role: 'review', model: reviewer.id, vendor: reviewer.vendor,
      text: `${reviewer.label} 교차 검토 중…`, at: new Date().toISOString(), status: 'running', collabRole: 'review', to: [impl],
    };
    ctx.run.turn = placeholder;
    ctx.run.status = 'reviewing';
    this.r.bus.emit(ctx.sessionId, { type: 'turn', data: { sessionId: ctx.sessionId, turn: placeholder } });
    this.r.setStatus(ctx.sessionId, 'reviewing');
    const prompt = reviewPrompt({
      task: ctx.task, implementer: impl, summary: ctx.lastImplementText, diff: d.text, truncated: d.truncated, round: st.round,
      previous: ctx.reviews.filter((r) => !r.reviewer || r.reviewer === reviewerId).map((r) => r.review),
    });
    const call = (text: string) => this.r.reviewCall(reviewer, text, { repoPath: ctx.repoPath, signal: ctx.run.controller.signal, timeoutMs: this.timeout('review'), sessionId: ctx.sessionId });
    let res = await call(prompt);
    const firstUsage = res.usage;
    // an empty or off-schema answer (agy once tried a blocked command and ended with no text) gets one more ask
    if (res.ok && res.valid === false && !res.aborted && !ctx.run.controller.signal.aborted) {
      res = await call(`${prompt}\n\n${REVIEW_RETRY}`);
      if (firstUsage && res.usage) {
        res.usage = {
          ...(firstUsage.inputTokens || res.usage.inputTokens ? { inputTokens: (firstUsage.inputTokens ?? 0) + (res.usage.inputTokens ?? 0) } : {}),
          ...(firstUsage.outputTokens || res.usage.outputTokens ? { outputTokens: (firstUsage.outputTokens ?? 0) + (res.usage.outputTokens ?? 0) } : {}),
          ...(firstUsage.cacheReadTokens || res.usage.cacheReadTokens ? { cacheReadTokens: (firstUsage.cacheReadTokens ?? 0) + (res.usage.cacheReadTokens ?? 0) } : {}),
          ...(firstUsage.cacheWriteTokens || res.usage.cacheWriteTokens ? { cacheWriteTokens: (firstUsage.cacheWriteTokens ?? 0) + (res.usage.cacheWriteTokens ?? 0) } : {}),
          ...(firstUsage.reasoningTokens || res.usage.reasoningTokens ? { reasoningTokens: (firstUsage.reasoningTokens ?? 0) + (res.usage.reasoningTokens ?? 0) } : {}),
          ...(firstUsage.costUsd || res.usage.costUsd ? { costUsd: (firstUsage.costUsd ?? 0) + (res.usage.costUsd ?? 0) } : {}),
          ...(firstUsage.estKrw || res.usage.estKrw ? { estKrw: Math.round(((firstUsage.estKrw ?? 0) + (res.usage.estKrw ?? 0)) * 100) / 100 } : {}),
          ...(res.usage.account ?? firstUsage.account ? { account: res.usage.account ?? firstUsage.account } : {}),
          durationMs: (firstUsage.durationMs ?? 0) + (res.usage.durationMs ?? 0),
        };
      }
    }
    const turn = placeholder;
    turn.review = res.review;
    turn.text = res.review.summary;
    turn.status = res.ok ? 'done' : 'error';
    if (res.usage) turn.usage = res.usage;
    if (!res.ok && (res.aborted || ctx.run.controller.signal.aborted)) turn.aborted = true;
    turn.at = new Date().toISOString();
    this.r.recordTurnUsage({
      sessionId: ctx.sessionId, sessionTitle: st.title, repoPath: ctx.repoPath,
      turn, model: reviewer, ok: res.ok, ...(res.error ? { errorText: res.error } : {}),
    });
    await this.r.withSession(ctx.sessionId, async () => {
      const latest = await loadStudioSession(this.axHome, ctx.sessionId);
      if (!latest) return;
      latest.turns.push(turn);
      latest.updatedAt = turn.at;
      await saveStudioSession(this.axHome, latest);
    });
    if (ctx.run.turn === turn) delete ctx.run.turn;
    ctx.run.status = 'running';
    this.r.bus.emit(ctx.sessionId, { type: 'turn', data: { sessionId: ctx.sessionId, turn } });
    this.r.setStatus(ctx.sessionId, 'running');
    if (res.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!res.ok) throw new PipelineEnd('failed', `${reviewer.label} 검토가 실패했어요: ${clip(res.error ?? '', 240)}`);
    // an answer that is not the review schema never counts as a pass
    if (res.valid === false) throw new PipelineEnd('failed', `${reviewer.label}의 검토 답을 해석하지 못했어요(형식이 달라요). 다시 시도해 주세요.`);
    return res.review;
  }

  /**
   * review → fix → review … until every reviewer (members after the implementer, each another model family) passes;
   * `needs_owner` when maxFixes runs out. A reviewer that already passed is asked again after a fix (the code changed).
   * Returns whether it fixed anything.
   */
  private async reviewLoop(ctx: Ctx): Promise<boolean> {
    const st = ctx.state;
    const reviewers = st.members.slice(1);
    let fixes = 0;
    for (;;) {
      this.stopCheck(ctx);
      st.round += 1;
      const open: { reviewer: string; review: DevReviewPayload }[] = [];
      for (const reviewer of reviewers) {
        this.stopCheck(ctx);
        await this.begin(ctx, 'review', `${st.round}차 검토${reviewers.length > 1 ? ` · ${label(reviewer)}` : ''}`);
        const rev = await this.review(ctx, reviewer);
        ctx.reviews.push({ round: st.round, review: rev, reviewer });
        const high = rev.issues.filter((i) => i.severity === 'high').length;
        const pass = rev.verdict === 'approved' || (rev.verdict === 'comment' && high === 0);
        await this.end(ctx, 'done', `${st.round}차${reviewers.length > 1 ? ` · ${label(reviewer)}` : ''} · ${VERDICT_KO[rev.verdict]}${rev.issues.length ? ` · 지적 ${rev.issues.length}건` : ''}`);
        if (!pass) open.push({ reviewer, review: rev });
      }
      if (!open.length) { delete ctx.unresolved; return fixes > 0; }
      if (fixes >= st.maxFixes && st.finish && st.kind === 'ship') {
        // finish mode: ship with the open issues written down; the owner sees them before any merge
        ctx.unresolved = open;
        await this.note(ctx.sessionId, 'review', `${st.maxFixes}번 고친 뒤에도 ${labels(open.map((o) => o.reviewer))}가 승인하지 않았어요. 남은 의견을 PR에 적고 계속 진행할게요.`);
        return fixes > 0;
      }
      if (fixes >= st.maxFixes) {
        st.stage = 'review';
        throw new PipelineEnd('needs_owner', `${st.maxFixes}번 고친 뒤에도 ${labels(open.map((o) => o.reviewer))}가 승인하지 않았어요. 검토 의견을 보고 정해 주세요.`);
      }
      fixes += 1;
      await this.begin(ctx, 'fix', `${fixes}/${st.maxFixes}번째 수정`);
      const res = await this.turn(ctx, st.members[0]!, fixPromptAll(st.members[0]!, open), { role: 'fix', to: open.map((o) => o.reviewer), timeout: 'implement' });
      ctx.lastImplementText = res.text;
      await this.end(ctx, 'done', `${fixes}/${st.maxFixes}번째 수정`);

      // If the fix turn reverted/emptied all changes, handle it here inside the fix stage (never bypass the review
      // gate with `done` and never re-run `implementRetryPrompt` inside the next review stage).
      if (!(await this.diff(ctx)).text.trim()) {
        const impl = st.members[0]!;
        const firstSaid = implementerSaid(res.text);
        if (firstSaid.blocked) {
          st.stage = 'fix';
          throw new PipelineEnd('needs_owner', `${label(impl)}가 수정하지 못하고 멈췄어요: ${firstSaid.line}`);
        }
        if (firstSaid.resolved) {
          st.stage = 'fix';
          throw new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요(구현자: 이미 해결됨 — 확인 필요): ${firstSaid.line}`);
        }
        if (!ctx.emptyFixRetried && fixes < st.maxFixes) {
          ctx.emptyFixRetried = true;
          // Intentionally counts against `st.maxFixes` so empty-diff retries stay bounded by the session's fix budget.
          fixes += 1;
          await this.begin(ctx, 'fix', `${fixes}/${st.maxFixes}번째 재수정`);
          const retryPrompt = [
            fixPromptAll(impl, open),
            '직전 수정 결과 저장소에 바뀐 파일이 하나도 남지 않았어요. 위 검토 의견을 반영해 파일을 직접 수정하세요.',
            '변경이 불필요하거나 진행할 수 없다면 파일을 고치지 말고, 첫 줄을 "이미 해결됨: <이유>" 또는 "막힘: <이유>"로 쓰세요.',
          ].join('\n\n');
          const again = await this.turn(ctx, impl, retryPrompt, { role: 'fix', to: open.map((o) => o.reviewer), timeout: 'implement' });
          ctx.lastImplementText = again.text;
          await this.end(ctx, 'done', `${fixes}/${st.maxFixes}번째 재수정`);
          if (!(await this.diff(ctx)).text.trim()) {
            const said = resolveImplementerSaid(again.text, res.text);
            st.stage = 'fix';
            if (said.blocked) {
              throw new PipelineEnd('needs_owner', `${label(impl)}가 수정하지 못하고 멈췄어요: ${said.line}`);
            }
            throw new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요. 확인해 주세요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
          }
        } else {
          st.stage = 'fix';
          throw new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요. 확인해 주세요.${firstSaid.line ? ` 구현자 답: "${firstSaid.line}"` : ''}`);
        }
      }
    }
  }

  /** Runs the tests, sending failures back to members[0]. Returns whether code changed (a re-review is due). */
  private async testLoop(ctx: Ctx, out: { command?: string; passed: boolean | null; attempts: number; tail: string }): Promise<boolean> {
    const st = ctx.state;
    const argv = st.testCommand ? parseTestCommand(st.testCommand) : await detectTestCommand(ctx.repoPath);
    if (!argv) {
      await this.begin(ctx, 'test');
      await this.end(ctx, 'skipped', '테스트 스크립트를 찾지 못해 건너뛰었어요.');
      await this.note(ctx.sessionId, 'test', '테스트 스크립트를 찾지 못해 테스트를 건너뛰었어요.');
      out.passed = null;
      return false;
    }
    const command = argv.join(' ');
    out.command = command;
    let fixes = 0;
    let changed = false;
    for (;;) {
      this.stopCheck(ctx);
      await this.begin(ctx, 'test', command);
      // the test run can't push or reach GitHub as the owner (a test script the AI edited included)
      const r = await this.exec(argv[0]!, argv.slice(1), { cwd: ctx.repoPath, timeoutMs: this.timeout('test'), signal: ctx.run.controller.signal, noCredentials: true });
      out.attempts += 1;
      if (r.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
      const tail = outputTail(r);
      out.tail = tail;
      if (r.ok) {
        out.passed = true;
        await this.end(ctx, 'done', `통과 · ${command}`);
        await this.note(ctx.sessionId, 'test', `테스트 통과: \`${command}\`\n\n${tail.slice(-1200)}`);
        return changed;
      }
      out.passed = false;
      const why = r.timedOut ? `시간 초과(${Math.round(this.timeout('test') / 60_000)}분)` : `실패(종료 코드 ${r.code ?? '?'})`;
      await this.end(ctx, 'failed', `${why} · ${command}`);
      await this.note(ctx.sessionId, 'test', `테스트 ${why}: \`${command}\`\n\n${tail.slice(-1500)}`, 'error');
      if (fixes >= st.maxFixes) {
        st.stage = 'test';
        throw new PipelineEnd('needs_owner', `${st.maxFixes}번 고친 뒤에도 테스트가 통과하지 못했어요(${why}). 출력을 보고 정해 주세요.`);
      }
      fixes += 1;
      changed = true;
      await this.begin(ctx, 'fix', `테스트 수정 ${fixes}/${st.maxFixes}`);
      const res = await this.turn(ctx, st.members[0]!, testFixPrompt({ me: st.members[0]!, command, output: tail }), { role: 'fix', timeout: 'implement' });
      ctx.lastImplementText = res.text;
      await this.end(ctx, 'done', `테스트 수정 ${fixes}/${st.maxFixes}`);
    }
  }

  private async build(ctx: Ctx): Promise<void> {
    const st = ctx.state;
    await this.begin(ctx, 'implement');
    await this.preflight(ctx);
    const impl = st.members[0]!;
    const res = await this.turn(ctx, impl, implementPrompt({ task: ctx.task, me: impl, reviewer: st.members[1]!, reviewers: st.members.slice(1), before: ctx.before }), {
      role: 'implement', to: st.members.slice(1), timeout: 'implement', ...(ctx.images.length ? { images: ctx.images } : {}),
    });
    ctx.lastImplementText = res.text;
    if (!(await this.diff(ctx)).text.trim()) {
      // no file changed: one explicit ask to edit (or to say plainly why it can't) before the run ends
      const again = await this.turn(ctx, impl, implementRetryPrompt(ctx.task), { role: 'implement', to: st.members.slice(1), timeout: 'implement' });
      ctx.lastImplementText = again.text;
      if (!(await this.diff(ctx)).text.trim()) {
        const said = resolveImplementerSaid(again.text, res.text);
        if (said.resolved) {
          // Keep existing CollabStatus ('done') for SwiftUI compatibility; mark `alreadyResolved` in audit and label
          // the owner-facing detail explicitly as unverified by a reviewer (avoids adding an extra cross-review turn
          // beyond task scope while keeping the no-diff fast path honest).
          await this.end(ctx, 'done', `이미 해결됨(검토자 미확인) · ${said.line}`);
          await this.finish(ctx.sessionId, st, 'done', `이미 해결되어 변경할 코드가 없어요(검토자 미확인): ${said.line}`, { alreadyResolved: true });
          return;
        }
        if (said.blocked) throw new PipelineEnd('needs_owner', `${label(impl)}가 구현하지 못하고 멈췄어요: ${said.line}`);
        throw new PipelineEnd('failed', `${label(impl)}에게 두 번 요청했지만 바뀐 파일이 없어요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
      }
    }
    await this.end(ctx, 'done');
    await this.reviewLoop(ctx);
    if (st.kind === 'build') {
      await this.finish(ctx.sessionId, st, 'done', `${labels(st.members.slice(1))}가 승인했어요.`);
      return;
    }
    // ship: tests (a test fix gets one more cross-vendor review of the final diff)
    const test = { passed: null as boolean | null, attempts: 0, tail: '' } as { command?: string; passed: boolean | null; attempts: number; tail: string };
    // a test fix is reviewed again; a review fix is tested again — at most twice around
    let changed = await this.testLoop(ctx, test);
    for (let cycle = 0; changed; cycle++) {
      if (cycle >= 2) throw new PipelineEnd('needs_owner', '테스트 수정과 재검토를 두 번 오갔지만 끝나지 않았어요. 확인해 주세요.');
      if (!(await this.reviewLoop(ctx))) break;
      changed = await this.testLoop(ctx, test);
    }
    await this.ship(ctx, test);
  }

  private async ship(ctx: Ctx, test: { command?: string; passed: boolean | null; attempts: number; tail: string }): Promise<void> {
    const st = ctx.state;
    // ---- commit on ax/<slug> ----
    await this.begin(ctx, 'commit');
    const cur = await this.git(ctx, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const current = cur.stdout.trim();
    let branch = current;
    if (!current.startsWith('ax/')) {
      branch = `ax/${slug(st.title ?? ctx.task)}-${crypto.randomBytes(2).toString('hex')}`;
      const sw = await this.git(ctx, ['switch', '-c', branch]);
      if (!sw.ok) throw new PipelineEnd('failed', `브랜치 ${branch}를 만들지 못했어요: ${this.why(sw, 'git')}`);
    }
    if (!isSafeShipBranch(branch)) throw new PipelineEnd('failed', `안전하지 않은 브랜치(${branch})라 커밋하지 않았어요.`);
    st.branch = branch;
    // an implementer that committed on the original branch anyway: those commits now live on ax/…, the original goes back
    if (st.origBranch && st.origBranch !== branch && st.base && !st.origBranch.startsWith('ax/')) {
      const orig = await this.git(ctx, ['rev-parse', `refs/heads/${st.origBranch}`]);
      if (orig.ok && orig.stdout.trim() !== st.base) await this.git(ctx, ['branch', '-f', '--', st.origBranch, st.base]);
    }
    const add = await this.git(ctx, ['add', '-A']);
    if (!add.ok) throw new PipelineEnd('failed', `변경을 스테이징하지 못했어요: ${this.why(add, 'git')}`);
    const staged = (await this.git(ctx, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean);
    const secrets = staged.filter((f) => SECRET_FILE_RE.test(f));
    if (secrets.length) {
      await this.git(ctx, ['reset', '-q', '--', ...secrets]);
      throw new PipelineEnd('needs_owner', `비밀 정보로 보이는 파일(${secrets.slice(0, 3).join(', ')})이 있어 커밋하지 않았어요. 확인해 주세요.`);
    }
    const head = (await this.git(ctx, ['rev-parse', 'HEAD'])).stdout.trim();
    if (!staged.length && head === st.base) throw new PipelineEnd('failed', '커밋할 변경이 없어요.');
    if (staged.length) {
      const msg = `${clip(st.title ?? ctx.task, 72)}\n\nax 협업 파이프라인 · 구현 ${st.members[0]} · 검토 ${st.members.slice(1).join(', ')}`;
      const c = await this.git(ctx, ['commit', '-q', '-m', msg]);
      if (!c.ok) throw new PipelineEnd('failed', `커밋하지 못했어요: ${this.why(c, 'git')}`);
    }
    const sha = (await this.git(ctx, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
    await this.end(ctx, 'done', `${branch} · ${sha}`);

    // ---- push (never --force, never main) + PR ----
    await this.begin(ctx, 'pr');
    if (!isSafeShipBranch(branch)) throw new PipelineEnd('failed', `안전하지 않은 브랜치(${branch})라 푸시하지 않았어요.`);
    const push = await this.git(ctx, ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], 'push');
    if (!push.ok) throw new PipelineEnd(push.aborted ? 'stopped' : 'failed', push.aborted ? '중지했어요.' : `푸시하지 못했어요: ${this.why(push, 'push')}`);
    let base = st.origBranch && st.origBranch !== 'HEAD' && !st.origBranch.startsWith('ax/') ? st.origBranch : '';
    if (!base) {
      const def = await this.git(ctx, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
      base = def.ok ? def.stdout.trim().replace(/^origin\//, '') : '';
      if (!base) base = 'main';
    }
    const body = prBody({ task: ctx.task, implementer: st.members[0]!, reviewer: st.members[1]!, reviewers: st.members.slice(1), reviews: ctx.reviews, test, branch, ...(ctx.unresolved?.length ? { unresolved: ctx.unresolved } : {}) });
    const gh = (args: string[]) => this.exec('gh', args, { cwd: ctx.repoPath, timeoutMs: this.timeout('gh'), signal: ctx.run.controller.signal });
    const title = clip(st.title ?? ctx.task, 100);
    const created = await gh(['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body]);
    let url = /https:\/\/\S+\/pull\/\d+/.exec(created.stdout)?.[0];
    if (!url && /already exists/i.test(`${created.stdout}\n${created.stderr}`)) {
      const view = await gh(['pr', 'view', branch, '--json', 'url']);
      try { url = (JSON.parse(view.stdout) as { url?: string }).url; } catch { /* no url */ }
      // the reused PR gets this run's body (its review story and any open issues the owner decides on)
      if (url) {
        let edited = await gh(['pr', 'edit', branch, '--body', body]);
        if (!edited.ok && !edited.aborted) edited = await gh(['pr', 'edit', branch, '--body', body]);
        if (edited.aborted) throw new PipelineEnd('stopped', '중지했어요.');
        // never ask for a merge while the PR still shows an old story (finish mode points the owner at it)
        if (!edited.ok) throw new PipelineEnd('failed', `이미 열린 PR의 설명을 고치지 못했어요: ${this.why(edited, 'gh')}`);
      }
    }
    if (created.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!url) throw new PipelineEnd('failed', `PR을 만들지 못했어요: ${this.why(created, 'gh')}`);
    const prNumber = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
    const headSha = (await this.git(ctx, ['rev-parse', 'HEAD'])).stdout.trim();
    st.prUrl = url;
    st.prNumber = prNumber;
    await this.end(ctx, 'done', `#${prNumber} → ${base}`);
    await this.note(ctx.sessionId, 'ship', `PR을 열었어요: ${url}\n브랜치 ${branch} → ${base}. 주인 승인 카드에서 merge를 골라야 머지돼요.`);

    // ---- owner approval (the hub posts the card; nothing merges without its answer) ----
    if (ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요. PR은 열어 뒀어요.');
    const verdicts = ctx.reviews.map((r) => `${r.round}차${r.reviewer && st.members.length > 2 ? ` ${FAMILY_KO[modelFamily(r.reviewer)]}` : ''} ${VERDICT_KO[r.review.verdict]}`).join(' → ');
    const testLine = test.passed === null ? '테스트 없음(건너뜀)' : test.passed ? `테스트 통과 (${test.command})` : '테스트 실패';
    st.approval = {
      token: crypto.randomBytes(12).toString('hex'),
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
      prNumber,
      prUrl: url,
      repoPath: ctx.repoPath,
      ...(/^[0-9a-f]{40}$/.test(headSha) ? { headSha } : {}),
      summary: `구현 ${label(st.members[0]!)} · 검토 ${labels(st.members.slice(1))}: ${verdicts} · ${testLine}${ctx.unresolved?.length ? ` · 승인 안 된 의견 ${ctx.unresolved.reduce((n, u) => n + u.review.issues.length, 0)}건 남음(PR 본문 참고)` : ''}`,
    };
    await this.begin(ctx, 'approval', '주인 승인 카드를 기다려요 (merge / 보류)');
    st.status = 'needs_owner';
    st.detail = 'PR을 열었어요. 승인 카드에서 merge 또는 보류를 골라 주세요.';
    await this.audit('devstudio.collab.approval_requested', ctx.sessionId, { runId: st.runId, prUrl: url, branch });
    await this.save(ctx.sessionId, st);
    this.waiting.set(st.approval.token, ctx.sessionId);
    // a stop that came while the card was being prepared: the card must not work
    if (ctx.run.controller.signal.aborted) {
      await this.cancelApproval(ctx.sessionId);
      return;
    }
    try { this.r.deps.onApprovalNeeded?.(ctx.sessionId); } catch { /* the hub's sweep finds it anyway */ }
  }

  // ---- owner approval card (called by the hub) ----

  /** Ship pipelines waiting for a card that the hub has not posted yet. */
  async pending(): Promise<PendingApproval[]> {
    await this.ensureIndex();
    const out: PendingApproval[] = [];
    const now = Date.now();
    for (const [token, sessionId] of [...this.waiting]) {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab;
      const a = c?.approval;
      if (!s || !c || !a || a.token !== token || a.decided || c.status !== 'needs_owner') { this.waiting.delete(token); continue; }
      if (a.cardPostedAt || Date.parse(a.expiresAt) <= now) continue;
      out.push({
        sessionId: s.id, token: a.token, title: c.title ?? s.title, repoName: path.basename(s.repoPath || ''), prNumber: a.prNumber,
        ...(c.branch ? { branch: c.branch } : {}), ...(c.prUrl ? { prUrl: c.prUrl } : {}), summary: a.summary, expiresAt: a.expiresAt, members: c.members,
      });
    }
    return out;
  }

  async cardPosted(sessionId: string, token: string, cardId: string): Promise<boolean> {
    let changed: StoredCollab | undefined;
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      const a = s?.collab?.approval;
      if (!s?.collab || !a || a.token !== token || a.cardPostedAt) return;
      a.cardPostedAt = new Date().toISOString();
      s.collab.cardId = cardId;
      s.collab.updatedAt = a.cardPostedAt;
      await saveStudioSession(this.axHome, s);
      changed = s.collab;
    });
    if (!changed) return false;
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(changed)! } });
    this.r.changed(sessionId);
    await this.audit('devstudio.collab.card_posted', sessionId, { runId: (changed as StoredCollab).runId, cardId });
    return true;
  }

  /**
   * The owner's card answer (the hub already checked it is the owner). Takes the session's run slot (a busy session →
   * `retry`, the card stays open), then claims the answer once under the session lock before anything runs: a second
   * answer, an expired card or a stopped pipeline never merges. The merge is bound to the PR URL and the exact commit
   * that was reviewed and tested (`--match-head-commit`); `stop` aborts it.
   */
  async decide(token: string, decision: 'merge' | 'hold'): Promise<{ ok: boolean; text: string; sessionId?: string; retry?: boolean }> {
    if (!/^[0-9a-f]{24}$/.test(token)) return { ok: false, text: '승인 카드 정보가 올바르지 않아요.' };
    await this.ensureIndex();
    // decided cards are no longer indexed: find them by a scan so a second answer gets a clear reply
    const sessionId = this.waiting.get(token) ?? (await listStudioSessions(this.axHome)).find((s) => s.collab?.approval?.token === token)?.id;
    if (!sessionId) return { ok: false, text: '이 승인 카드의 작업을 찾지 못했어요(새 작업이 시작됐거나 세션이 지워졌어요).' };
    let run: ActiveRun;
    try {
      run = this.r.reserve(sessionId, 'running');
    } catch {
      return { ok: false, retry: true, text: '이 세션이 지금 다른 작업을 실행 중이에요. 끝난 뒤 다시 눌러 주세요.', sessionId };
    }
    try {
      return await this.decideHeld(sessionId, token, decision, run);
    } finally {
      this.r.release(sessionId, run);
      this.r.setStatus(sessionId, 'idle');
    }
  }

  private async decideHeld(sessionId: string, token: string, decision: 'merge' | 'hold', run: ActiveRun): Promise<{ ok: boolean; text: string; sessionId?: string }> {
    let claimed: { state: StoredCollab; repoPath: string } | undefined;
    let refusal = '';
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab;
      const a = c?.approval;
      if (!s || !c || !a || a.token !== token) { refusal = '이 승인 카드의 작업을 찾지 못했어요.'; return; }
      if (a.decided === 'cancelled' || c.status === 'stopped') { refusal = '중지된 작업이라 머지하지 않았어요. PR은 열려 있어요.'; return; }
      if (a.decided) { refusal = a.decided === 'merge' ? '이미 머지를 골랐어요.' : a.decided === 'hold' ? '이미 보류했어요.' : '카드가 만료됐어요. PR은 GitHub에서 직접 확인해 주세요.'; return; }
      const now = new Date().toISOString();
      if (Date.parse(a.expiresAt) <= Date.now()) {
        a.decided = 'expired';
        a.decidedAt = now;
        const step = c.steps.find((x) => x.stage === 'approval' && x.status === 'running');
        if (step) { step.status = 'failed'; step.detail = '승인 카드가 만료됐어요 — PR은 열려 있어요.'; step.at = now; }
        c.detail = '승인 카드가 만료됐어요. PR은 GitHub에서 직접 확인해 주세요.';
        c.updatedAt = now;
        await saveStudioSession(this.axHome, s);
        refusal = '카드가 만료됐어요. PR은 열려 있으니 GitHub에서 직접 확인해 주세요.';
        return;
      }
      a.decided = decision;
      a.decidedAt = now;
      if (decision === 'merge') a.merging = true;
      c.updatedAt = now;
      await saveStudioSession(this.axHome, s);
      claimed = { state: c, repoPath: a.repoPath || s.repoPath };
    });
    this.waiting.delete(token);
    if (!claimed) {
      await this.audit('devstudio.collab.decide_refused', sessionId, { decision, reason: refusal.slice(0, 120) });
      const latest = await loadStudioSession(this.axHome, sessionId);
      if (latest?.collab) {
        this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(latest.collab)! } });
        this.r.changed(sessionId);
      }
      return { ok: false, text: refusal, sessionId };
    }
    const { state, repoPath } = claimed as { state: StoredCollab; repoPath: string };
    const a = state.approval!;
    await this.audit('devstudio.collab.decide', sessionId, { runId: state.runId, decision, prNumber: a.prNumber });
    const step = state.steps.find((x) => x.stage === 'approval' && x.status === 'running');
    const at = new Date().toISOString();
    if (decision === 'hold') {
      if (step) { step.status = 'skipped'; step.detail = '보류 — PR은 열어 뒀어요.'; step.at = at; }
      state.status = 'done';
      state.detail = '보류했어요. PR은 열려 있어요.';
      await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status: 'done', stage: 'approval', detail: 'hold' });
      await this.save(sessionId, state);
      await this.note(sessionId, 'ship', `주인이 보류했어요. PR은 열어 뒀어요: ${state.prUrl ?? ''}`);
      return { ok: true, text: `⏸ 보류했어요. PR #${a.prNumber}은 열어 뒀어요.`, sessionId };
    }
    const fail = async (why: string, status: CollabStatus = 'failed') => {
      delete a.merging;
      if (step) { step.status = 'failed'; step.detail = `머지하지 못했어요: ${why}`; step.at = new Date().toISOString(); }
      state.status = status;
      state.detail = `머지하지 못했어요: ${why}. PR은 열려 있어요.`;
      await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status, stage: 'approval', detail: why.slice(0, 300) });
      await this.save(sessionId, state);
      await this.note(sessionId, 'ship', `머지하지 못했어요: ${why}`, 'error');
      return { ok: false, text: `머지하지 못했어요: ${why}. PR은 열려 있어요.`, sessionId };
    };
    if (!a.headSha || !(a.prUrl || state.prUrl)) return fail('PR이나 검토한 커밋 정보가 없어요. GitHub에서 직접 확인해 주세요');
    let cwd: string;
    try { cwd = this.r.runDir(repoPath); } catch { return fail('저장소 폴더를 찾지 못했어요'); }
    this.r.setStatus(sessionId, 'running');
    // the PR by URL (never a bare number in whatever repo), and only if its head is still the commit we reviewed
    const merged = await this.exec('gh', ['pr', 'merge', (a.prUrl || state.prUrl)!, '--merge', '--match-head-commit', a.headSha], {
      cwd, timeoutMs: this.timeout('gh'), signal: run.controller.signal,
    });
    if (!merged.ok) {
      if (merged.aborted) return fail('머지 도중 중지했어요 — GitHub에서 PR 상태를 확인해 주세요', 'stopped');
      return fail(this.why(merged, 'gh'));
    }
    delete a.merging;
    if (step) { step.status = 'done'; step.detail = '주인이 merge를 골랐어요.'; step.at = at; }
    state.steps.push({ stage: 'merged', status: 'done', at: new Date().toISOString(), detail: `#${a.prNumber} 머지` });
    state.stage = 'merged';
    state.status = 'done';
    state.detail = `PR #${a.prNumber}을 머지했어요.`;
    await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status: 'done', stage: 'merged' });
    await this.save(sessionId, state);
    await this.note(sessionId, 'ship', `주인 승인으로 PR을 머지했어요: ${state.prUrl ?? ''}`);
    return { ok: true, text: `✅ PR #${a.prNumber}을 머지했어요.`, sessionId };
  }

  /**
   * Resolves a session's `needs_owner` collab state when the cause is gone (PR merged/closed, new turn, archive,
   * owner dismiss/resolve, TTL expiry, or clearContext). When `includeApproval` is false, a live merge-approval
   * card (`stage === 'approval'`) is left untouched.
   */
  async resolveNeedsOwner(
    sessionId: string,
    opts: { status?: 'done' | 'stopped'; detail?: string; includeApproval?: boolean; reason?: string } = {},
  ): Promise<boolean> {
    let changed: StoredCollab | undefined;
    const nextStatus: CollabStatus = opts.status === 'stopped' ? 'stopped' : 'done';
    const includeApproval = opts.includeApproval === true;
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab;
      if (!s || !c || c.status !== 'needs_owner') return;
      if (c.stage === 'approval' && !includeApproval) return;
      if (c.approval?.merging) return;
      const at = new Date().toISOString();
      if (c.approval && !c.approval.decided) {
        c.approval.decided = 'cancelled';
        c.approval.decidedAt = at;
        this.waiting.delete(c.approval.token);
      }
      for (const st of c.steps) {
        if (st.status === 'running') {
          st.status = 'skipped';
          st.detail = opts.detail ?? (nextStatus === 'done' ? '정리됐어요.' : '중지했어요.');
          st.at = at;
        } else if (st.status === 'pending') {
          st.status = 'skipped';
        }
      }
      c.status = nextStatus;
      c.detail = opts.detail ?? (nextStatus === 'done' ? '확인 필요 상태가 정리됐어요.' : (c.prUrl ? '중지했어요. PR은 열어 뒀어요.' : '중지했어요.'));
      c.updatedAt = at;
      await saveStudioSession(this.axHome, s);
      changed = c;
    });
    if (!changed) return false;
    await this.audit('devstudio.collab.resolved', sessionId, {
      runId: (changed as StoredCollab).runId,
      kind: (changed as StoredCollab).kind,
      status: nextStatus,
      stage: (changed as StoredCollab).stage,
      reason: opts.reason ?? 'resolved',
    });
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(changed)! } });
    this.r.changed(sessionId);
    return true;
  }

  /** `stop` while a ship pipeline waits for the owner: the card stops working (the PR stays open). */
  async cancelApproval(sessionId: string): Promise<boolean> {
    let changed: StoredCollab | undefined;
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab;
      if (!s || !c || c.status !== 'needs_owner') return;
      const at = new Date().toISOString();
      if (c.approval && !c.approval.decided) { c.approval.decided = 'cancelled'; c.approval.decidedAt = at; this.waiting.delete(c.approval.token); }
      for (const st of c.steps) {
        if (st.status === 'running') { st.status = 'skipped'; st.detail = st.stage === 'approval' ? '중지 — PR은 열어 뒀어요.' : '중지했어요.'; st.at = at; }
        else if (st.status === 'pending') st.status = 'skipped';
      }
      c.status = 'stopped';
      c.detail = c.prUrl ? '중지했어요. PR은 열어 뒀어요.' : '중지했어요.';
      c.updatedAt = at;
      await saveStudioSession(this.axHome, s);
      changed = c;
    });
    if (!changed) return false;
    await this.audit('devstudio.collab.end', sessionId, { runId: (changed as StoredCollab).runId, kind: (changed as StoredCollab).kind, status: 'stopped', stage: (changed as StoredCollab).stage, detail: 'stop' });
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(changed)! } });
    this.r.changed(sessionId);
    return true;
  }

  /**
   * A merge that was running when the daemon stopped: GitHub says whether it happened. Merged → done; otherwise (or
   * unknown) a fresh card is armed — nothing is merged again without a new owner answer.
   */
  private async reconcileMerge(sessionId: string): Promise<boolean> {
    const s0 = await loadStudioSession(this.axHome, sessionId);
    const a0 = s0?.collab?.approval;
    if (!s0 || !a0?.merging) return false;
    let state = '';
    const url = a0.prUrl || s0.collab?.prUrl;
    if (url) {
      try {
        const cwd = this.r.runDir(a0.repoPath || s0.repoPath);
        const v = await this.exec('gh', ['pr', 'view', url, '--json', 'state'], { cwd, timeoutMs: this.timeout('gh') });
        state = v.ok ? String((JSON.parse(v.stdout) as { state?: unknown }).state ?? '') : '';
      } catch { state = ''; }
    }
    let fixed: StoredCollab | undefined;
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab;
      const a = c?.approval;
      if (!s || !c || !a?.merging) return;
      const at = new Date().toISOString();
      delete a.merging;
      const step = c.steps.find((x) => x.stage === 'approval' && x.status === 'running');
      if (state === 'MERGED') {
        if (step) { step.status = 'done'; step.detail = '주인이 merge를 골랐어요.'; step.at = at; }
        c.steps.push({ stage: 'merged', status: 'done', at, detail: `#${a.prNumber} 머지` });
        c.stage = 'merged';
        c.status = 'done';
        c.detail = `PR #${a.prNumber}을 머지했어요.`;
      } else {
        // not merged (or unknown): a fresh card, the old answer does not carry over
        a.token = crypto.randomBytes(12).toString('hex');
        a.expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
        delete a.decided; delete a.decidedAt; delete a.cardPostedAt;
        delete c.cardId;
        c.status = 'needs_owner';
        c.detail = '머지하는 중에 서버가 다시 시작됐어요. 승인 카드를 다시 올렸어요.';
        if (step) { step.detail = c.detail; step.at = at; }
        this.waiting.set(a.token, sessionId);
      }
      c.updatedAt = at;
      await saveStudioSession(this.axHome, s);
      fixed = c;
    });
    if (!fixed) return false;
    await this.audit('devstudio.collab.merge_reconciled', sessionId, { runId: (fixed as StoredCollab).runId, githubState: state || 'unknown' });
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(fixed)! } });
    this.r.changed(sessionId);
    return true;
  }

  /** At start: a pipeline the file says is running but no run of this process owns stopped with the daemon. */
  async recover(): Promise<number> {
    let n = 0;
    await this.ensureIndex();
    for (const s of await listStudioSessions(this.axHome)) {
      if (s.collab?.approval?.merging && !this.r.isRunning(s.id)) { if (await this.reconcileMerge(s.id)) n++; continue; }
      if (s.collab?.status !== 'running' || this.r.isRunning(s.id)) continue;
      let fixed: StoredCollab | undefined;
      await this.r.withSession(s.id, async () => {
        const cur = await loadStudioSession(this.axHome, s.id);
        if (!cur?.collab || cur.collab.status !== 'running' || this.r.isRunning(s.id)) return;
        markInterrupted(cur.collab);
        await saveStudioSession(this.axHome, cur);
        fixed = cur.collab;
      });
      if (fixed) {
        n++;
        await this.audit('devstudio.collab.end', s.id, { runId: (fixed as StoredCollab).runId, kind: (fixed as StoredCollab).kind, status: 'stopped', stage: (fixed as StoredCollab).stage, detail: 'restart' });
      }
    }
    return n;
  }
}

export const RESTART_DETAIL = '서버(데몬)가 다시 시작돼서 작업이 멈췄어요. 다시 보내 주세요.';

/** A `running` pipeline nobody runs any more → `stopped` (what reads show, and what recover() stores). */
export function markInterrupted<T extends StoredCollab | DevCollab>(c: T): T {
  const at = new Date().toISOString();
  for (const s of c.steps) {
    if (s.status === 'running') { s.status = 'failed'; s.detail = '서버가 다시 시작돼서 멈췄어요.'; s.at = at; }
    else if (s.status === 'pending') s.status = 'skipped';
  }
  c.status = 'stopped';
  c.detail = RESTART_DETAIL;
  return c;
}
