/**
 * Collaboration harness (discuss / build / ship): cross-vendor AI discussion, implementation,
 * cross-family review, test loop, PR creation, and SHA-pinned owner merge approval.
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
import { clip, oneLine } from './internal/json-store.js';
import {
  publicCollab, resolveDevModel,
  type CollabKind, type CollabRole, type CollabStage, type CollabStatus, type CollabStep, type DevCollab,
  type DevReviewPayload, type DevTurn, type DevTurnUsage, type StoredCollab, type StoredStudioSession,
} from './types.js';

export interface CollabExecResult { ok: boolean; stdout: string; stderr: string; code: number | null; aborted?: boolean; timedOut?: boolean }
export type CollabExec = (bin: string, args: string[], opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string; noCredentials?: boolean }) => Promise<CollabExecResult>;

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

export const defaultCollabExec: CollabExec = (bin, args, opts) => new Promise((resolve) => {
  if (!opts.cwd || !fsSync.existsSync(opts.cwd)) { resolve({ ok: false, stdout: '', stderr: '작업 폴더가 없어요.', code: null }); return; }
  if (opts.signal?.aborted) { resolve({ ok: false, stdout: '', stderr: '', code: null, aborted: true }); return; }
  const env: Record<string, string | undefined> = {
    ...process.env, PATH: buildAgentPath(process.env.PATH, os.homedir()),
    CI: '1', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', FORCE_COLOR: '0',
  };
  if (opts.noCredentials) {
    for (const k of ['SSH_AUTH_SOCK', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[k];
    Object.assign(env, noCredentialEnv());
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, args, { cwd: opts.cwd, env, detached: true, stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  } catch (e) { resolve({ ok: false, stdout: '', stderr: (e as Error).message, code: null }); return; }
  if (opts.input !== undefined && child.stdin) { child.stdin.on('error', () => undefined); child.stdin.end(opts.input); }
  let stdout = '', stderr = '', settled = false;
  const killTree = () => {
    try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref?.();
  };
  const finish = (r: CollabExecResult) => {
    if (settled) return;
    settled = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); resolve(r);
  };
  const onAbort = () => { killTree(); finish({ ok: false, stdout, stderr, code: null, aborted: true }); };
  const timer = setTimeout(() => { killTree(); finish({ ok: false, stdout, stderr, code: null, timedOut: true }); }, opts.timeoutMs);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdout!.on('data', (c: Buffer) => { stdout = (stdout + c.toString('utf8')).slice(-OUT_CAP); });
  child.stderr!.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-OUT_CAP); });
  child.on('error', (e) => finish({ ok: false, stdout, stderr: e.message, code: null }));
  child.on('close', (code) => finish({ ok: code === 0, stdout, stderr, code }));
});

export interface CollabSpec {
  kind: CollabKind; members: string[]; rounds: number; maxFixes: number; testCommand?: string; title?: string; finish?: boolean; automated?: boolean;
}

const DEFAULT_TIMEOUTS = { discuss: 10 * 60_000, implement: 20 * 60_000, review: 6 * 60_000, test: 15 * 60_000, git: 60_000, push: 2 * 60_000, gh: 2 * 60_000 } as const;
type TimeoutKey = keyof typeof DEFAULT_TIMEOUTS;

export const APPROVAL_TTL_MS = 48 * 3600_000;
const DIFF_CAP = 60_000;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'production', 'release', 'trunk']);
const SECRET_FILE_RE = /(^|\/)(\.env(\..*)?|.*\.pem|.*\.key|.*\.p8|.*\.p12|id_rsa|id_ed25519|credentials\.json|.*\.keystore|\.npmrc|\.netrc)$/i;
const NOISY_DIFF_FILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Package\.resolved|Podfile\.lock|poetry\.lock|composer\.lock|go\.sum)$|\.(?:min\.js|min\.css|map)$/i;
const TEST_BINS = new Set(['pnpm', 'npm', 'yarn', 'bun', 'npx', 'node', 'deno', 'vitest', 'jest', 'tsc', 'make', 'swift', 'xcodebuild', 'cargo', 'go', 'python', 'python3', 'pytest', 'uv', 'poetry', 'tox', 'gradle', './gradlew', 'mvn', './mvnw', 'flutter', 'dart', 'bundle', 'rake', 'rspec', 'mix', 'dotnet', 'ctest']);
const TEST_FORBIDDEN_WORDS = new Set(['git', 'gh', 'push', 'merge', 'publish', 'deploy', 'release', 'sudo', 'rm', 'curl', 'wget', 'ssh', 'scp']);
const VERDICT_KO: Record<DevReviewPayload['verdict'], string> = { approved: '승인', changes_requested: '수정 요청', comment: '의견' };
const BLOCKED_MARKER_RE = /^막힘\s*[:：]\s*/;
const RESOLVED_MARKER_RE = /^(?:이미\s*해결됨|ALREADY_RESOLVED)\s*[:：]\s*/i;

const badInput = (code: string, easy: string): Error => Object.assign(new Error(code), { status: 400, code, easy });
const label = (modelId: string): string => resolveDevModel(modelId).label;
const labels = (ids: string[]): string => ids.map(label).join(' · ');
const slug = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'task';

export function parseTestCommand(raw: string): string[] | null {
  const t = raw.trim();
  if (!t || t.length > 200 || !/^[A-Za-z0-9 ._:/=@+,-]+$/.test(t)) return null;
  const argv = t.split(/\s+/);
  return TEST_BINS.has(argv[0]!) && !argv.some((w) => TEST_FORBIDDEN_WORDS.has(w.toLowerCase())) ? argv : null;
}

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
  const title = typeof b.title === 'string' ? oneLine(b.title).slice(0, 80) : '';
  return {
    kind, members, rounds: int(b.rounds, 3, 1, 6), maxFixes: int(b.maxFixes, 2, 0, 10),
    ...(b.finish === true ? { finish: true } : {}), ...(b.automated === true ? { automated: true } : {}),
    ...(testCommand ? { testCommand } : {}), ...(title ? { title } : {}),
  };
}

export function parseAgree(text: string): { agree?: boolean; text: string } {
  let best: { index: number; end: number; yes: boolean } | undefined;
  for (const re of [/\bAGREE\s*[:=：]\s*\**\s*(yes|no|true|false|y|n)\b/gi, /"agree"\s*:\s*(true|false)/gi, /(?:^|\n)\s*\**\s*동의\s*[:：]\s*\**\s*(예|네|아니오|아니요|yes|no)/gi]) {
    for (const m of text.matchAll(re)) {
      const yes = ['yes', 'true', 'y', '예', '네'].includes(m[1]!.toLowerCase());
      if (!best || m.index! > best.index) best = { index: m.index!, end: m.index! + m[0].length, yes };
    }
  }
  if (!best) return { text };
  const lineStart = text.lastIndexOf('\n', best.index) + 1;
  const lineEndRaw = text.indexOf('\n', best.end);
  const after = text.slice(lineEndRaw < 0 ? text.length : lineEndRaw).replace(/```/g, '').trim();
  const cleaned = (after ? text : text.slice(0, lineStart)).replace(/```(?:json)?\s*$/i, '').trimEnd();
  return { agree: best.yes, text: cleaned || text.trim() };
}

export function mentionHandle(modelId: string, members: string[]): string {
  const v = resolveDevModel(modelId).vendor;
  return members.filter((m) => resolveDevModel(m).vendor === v).length > 1 ? `@${modelId}` : `@${v}`;
}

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

export function discussPrompt(p: { topic: string; me: string; members: string[]; round: number; rounds: number; before: DevTurn[]; latest: Map<string, DevTurn> }): string {
  const others = p.members.filter((m) => m !== p.me);
  const tail = transcriptTail(p.before, 3000);
  const heard = others.map((m) => p.latest.get(m)).filter((t): t is DevTurn => Boolean(t));
  const mine = p.latest.get(p.me);
  return [
    `[협업 토론 · ${p.round}/${p.rounds}라운드] 당신은 ${label(p.me)}(${mentionHandle(p.me, p.members)})입니다.`,
    `함께 토론하는 다른 AI: ${others.map((m) => `${label(m)} ${mentionHandle(m, p.members)}`).join(', ')}.`,
    `주제(사용자 요청):\n${p.topic}`,
    ...(tail ? [`이 세션의 이전 대화(최근 부분):\n${tail}`] : []),
    heard.length
      ? `다른 참여자들의 최신 발언:\n${heard.map((t) => `[${label(t.model!)} ${mentionHandle(t.model!, p.members)}${t.agree === true ? ' · 동의' : t.agree === false ? ' · 이견' : ''}]\n${t.text.slice(0, 2500)}`).join('\n\n')}`
      : '당신이 처음 발언해요. 주제에 대한 당신의 안을 먼저 제시하세요.',
    ...(mine ? [`당신의 직전 발언(요약 참고용):\n${mine.text.slice(0, 1200)}`] : []),
    ['규칙:', '- 파일을 고치거나 명령을 실행하지 말고 의견만 말하세요.',
      `- 다른 참여자의 말에 이름을 불러(${others.map((m) => mentionHandle(m, p.members)).join(' ')}) 직접 답하세요. 동의하면 왜 동의하는지, 아니면 무엇이 다른지 짧게.`,
      '- 한국어로 600자 안팎.', '- 마지막 줄은 반드시 `AGREE: yes`(다른 참여자의 최신 안에 동의하고 더 논의할 게 없음) 또는 `AGREE: no` 중 하나만 쓰세요.'].join('\n'),
  ].join('\n\n');
}

export function summaryPrompt(p: { topic: string; turns: DevTurn[]; consensus: boolean }): string {
  return [
    '[협업 토론 · 결론] 방금 끝난 여러 AI의 토론을 사용자에게 짧게 정리하세요. 파일은 고치지 마세요.',
    `주제:\n${p.topic}`, `토론 내용:\n${transcriptTail(p.turns, 9000)}`,
    p.consensus ? '모두 동의로 끝났어요.' : '합의하지 못하고 라운드가 끝났어요. 남은 이견을 분명히 적으세요.',
    '형식(한국어, 5줄 이내): 결론 / 합의한 것 / 남은 이견(없으면 생략) / 다음 할 일.',
  ].join('\n\n');
}

export const withLanguageRule = (prompt: string): string => (prompt.includes(LANGUAGE_RULE) ? prompt : `${prompt}\n\n${LANGUAGE_RULE}`);
export const QUICK_CHECKS = '확인: 테스트 전체는 구현이 끝난 뒤 파이프라인이 따로 돌려요. 직접 확인할 때는 바뀐 부분과 관련된 테스트 파일이나 타입 검사처럼 몇 분 안에 끝나는 것만 돌리고, 전체 테스트 스위트·빌드처럼 오래 걸리는 명령은 돌리지 마세요.';
export const IMPLEMENT_RETRY_TAG = '[협업 빌드 · 구현 재요청]';
export const REVIEW_RETRY = '직전 답이 비었거나 형식이 달랐어요. 명령은 실행하지 말고 위 diff와 요약만 보고, 스키마에 맞는 JSON 하나만 답하세요.';

export function implementPrompt(p: { task: string; me: string; reviewer: string; reviewers?: string[]; before: DevTurn[] }): string {
  const tail = transcriptTail(p.before, 4000);
  return [
    `[협업 빌드 · 구현] 당신은 ${label(p.me)}입니다. 아래 작업을 이 저장소에서 직접 구현하세요. 끝나면 ${labels(p.reviewers?.length ? p.reviewers : [p.reviewer])}가 git diff로 교차 검토해요.`,
    `작업:\n${p.task}`,
    ...(tail ? [`이 세션의 이전 대화(최근 부분):\n${tail}`] : []),
    '규칙: 파일만 수정하세요. git commit / push / 브랜치 변경은 하지 마세요(파이프라인이 해요). 비밀 정보(.env, 키)는 만들거나 고치지 마세요.',
    QUICK_CHECKS, '끝나면 무엇을 왜 바꿨는지 5줄 이내로 요약하세요.',
  ].join('\n\n');
}

export function implementRetryPrompt(task: string): string {
  return [
    `${IMPLEMENT_RETRY_TAG} 직전 차례가 끝났는데 저장소에서 바뀐 파일이 하나도 없어요. 계획·질문·조사만으로는 이 단계가 끝나지 않아요.`,
    `작업:\n${clip(task, 1500)}`,
    '지금 이 저장소의 파일을 직접 고쳐 작업을 구현하세요. 규칙은 앞과 같아요(커밋·푸시·브랜치 변경 금지, 비밀 정보 금지).',
    '대상 PR이 이미 머지·종료됐거나 요청한 변경이 코드에 이미 반영돼 고칠 게 없으면 파일을 고치지 말고, 답의 첫 줄을 "이미 해결됨: <이유>"로 쓰세요.',
    '필요한 자료나 권한이 없어 정말 진행할 수 없을 때만 파일을 고치지 말고, 답의 첫 줄을 "막힘: <이유와 사용자가 해 줄 일>"로 쓰세요.',
  ].join('\n\n');
}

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
  return fallback.resolved || fallback.blocked ? fallback : (primary.line ? primary : fallback);
}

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

const formatIssues = (review: DevReviewPayload) => review.issues.map((i, n) => `${n + 1}. [${i.severity.toUpperCase()}]${i.file ? ` ${i.file}:` : ''} ${i.detail}`).join('\n');

export function fixPrompt(p: { me: string; reviewer: string; review: DevReviewPayload }): string {
  const issues = formatIssues(p.review);
  return [
    `[협업 빌드 · 수정] ${label(p.reviewer)}의 교차 검토 결과를 반영해서 코드를 고치세요. 당신은 ${label(p.me)}입니다.`,
    `검토 요약: ${p.review.summary}`,
    issues ? `지적 항목:\n${issues}` : '',
    '규칙: 파일만 수정하세요(git commit / push 금지). 동의하지 않는 지적은 고치지 말고 이유를 적으세요. 끝나면 무엇을 고쳤는지 5줄 이내로.',
    QUICK_CHECKS,
  ].filter(Boolean).join('\n\n');
}

export function fixPromptAll(me: string, open: { reviewer: string; review: DevReviewPayload }[]): string {
  if (open.length === 1) return fixPrompt({ me, reviewer: open[0]!.reviewer, review: open[0]!.review });
  return [
    `[협업 빌드 · 수정] ${labels(open.map((o) => o.reviewer))}의 교차 검토 결과를 모두 반영해서 코드를 고치세요. 당신은 ${label(me)}입니다.`,
    ...open.map(({ reviewer, review }) => {
      const issues = formatIssues(review);
      return [`### ${label(reviewer)}`, `검토 요약: ${review.summary}`, issues ? `지적 항목:\n${issues}` : ''].filter(Boolean).join('\n');
    }),
    '규칙: 파일만 수정하세요(git commit / push 금지). 동의하지 않는 지적은 고치지 말고 이유를 적으세요. 끝나면 무엇을 고쳤는지 5줄 이내로.',
    QUICK_CHECKS,
  ].join('\n\n');
}

export function testFixPrompt(p: { me: string; command: string; output: string }): string {
  return [
    `[협업 배포 · 테스트 수정] 테스트가 실패했어요. 당신은 ${label(p.me)}입니다. 원인을 찾아 코드를 고치세요.`,
    `명령: ${p.command}`, `출력(끝부분):\n${p.output}`,
    '규칙: 테스트를 끄거나 지우지 말고 원인을 고치세요. 파일만 수정(git commit / push 금지). 끝나면 5줄 이내로 요약.',
    QUICK_CHECKS,
  ].join('\n\n');
}

export async function detectTestCommand(repoPath: string): Promise<string[] | null> {
  const has = (f: string) => fsSync.existsSync(path.join(repoPath, f));
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(repoPath, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    const t = pkg.scripts?.test;
    if (typeof t === 'string' && t.trim() && !/no test specified/.test(t)) {
      return has('pnpm-lock.yaml') ? ['pnpm', 'test'] : has('yarn.lock') ? ['yarn', 'test'] : (has('bun.lockb') || has('bun.lock')) ? ['bun', 'run', 'test'] : ['npm', 'test'];
    }
  } catch { /* no package.json */ }
  if (has('Package.swift')) return ['swift', 'test'];
  if (has('Cargo.toml')) return ['cargo', 'test'];
  if (has('go.mod')) return ['go', 'test', './...'];
  try { if (/^test\s*:/m.test(await fs.readFile(path.join(repoPath, 'Makefile'), 'utf8'))) return ['make', 'test']; } catch { /* no Makefile */ }
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg')) return ['python3', '-m', 'pytest', '-q'];
  return null;
}

export function outputTail(r: { stdout: string; stderr: string }, chars = 4000): string {
  const all = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  return all.length > chars ? `…${all.slice(-chars)}` : all;
}

export function isSafeShipBranch(branch: string): boolean {
  return /^ax\/[A-Za-z0-9._/-]{1,90}$/.test(branch) && !branch.includes('..') && !branch.endsWith('/') && !branch.endsWith('.lock') && !PROTECTED_BRANCHES.has(branch.slice(3));
}

export function prBody(p: {
  task: string; implementer: string; reviewer: string; reviewers?: string[];
  reviews: { round: number; review: DevReviewPayload; reviewer?: string }[];
  test: { command?: string; passed: boolean | null; attempts: number; tail: string }; branch: string;
  unresolved?: { reviewer: string; review: DevReviewPayload }[];
}): string {
  const open = (p.unresolved ?? []).flatMap((u) => u.review.issues.map((i) => `- [${i.severity}] ${label(u.reviewer)}: ${i.file ? `${i.file}: ` : ''}${clip(i.detail, 300)}`));
  const reviews = p.reviews.map((r) => `- ${r.round}차${r.reviewer && (p.reviewers?.length ?? 0) > 1 ? ` · ${label(r.reviewer)}` : ''} · ${VERDICT_KO[r.review.verdict]} — ${clip(r.review.summary, 300)}${r.review.issues.length ? ` (지적 ${r.review.issues.length}건)` : ''}`);
  const test = p.test.passed === null ? '- 테스트 스크립트를 찾지 못해 건너뛰었어요.' : `- 명령: \`${p.test.command}\`\n- 결과: ${p.test.passed ? '통과' : '실패'} (${p.test.attempts}번 실행)`;
  return [
    '## 요약', clip(p.task, 600), '',
    '## 협업', `- 구현: ${label(p.implementer)} (\`${p.implementer}\`)`,
    `- 교차 검토: ${(p.reviewers?.length ? p.reviewers : [p.reviewer]).map((r) => `${label(r)} (\`${r}\`)`).join(', ')}`,
    ...reviews, '',
    ...(open.length ? ['', '## 남은 검토 의견 (승인되지 않은 채 진행)', ...open.slice(0, 30)] : []),
    '', '## 테스트', test,
    ...(p.test.tail ? ['', '<details><summary>테스트 출력 끝부분</summary>', '', '```', p.test.tail.slice(-1500).replace(/```/g, "'''"), '```', '</details>'] : []),
    '', '## 머지', `브랜치 \`${p.branch}\`. 주인 승인 카드에서 **merge**를 골라야 머지돼요(보류하면 PR은 열어 둬요).`,
    '', '🤖 AX Dev Studio 협업 파이프라인이 만들었어요.',
  ].join('\n');
}

class PipelineEnd extends Error {
  constructor(readonly status: CollabStatus, readonly detail: string, readonly extra?: Record<string, unknown>) { super(status); }
}

interface Ctx {
  sessionId: string; repoPath: string; run: ActiveRun; state: StoredCollab; before: DevTurn[]; images: string[];
  task: string; reviews: { round: number; review: DevReviewPayload; reviewer?: string }[];
  lastImplementText: string; emptyFixRetried?: boolean; unresolved?: { reviewer: string; review: DevReviewPayload }[]; tree?: string;
}

export interface PendingApproval {
  sessionId: string; token: string; title: string; repoName: string; branch?: string; prUrl?: string; prNumber: number;
  summary: string; expiresAt: string; members: string[];
}

export function stripNoisyDiffSections(diff: string): { diff: string; omitted: string[] } {
  if (!diff.includes('diff --git ')) return { diff, omitted: [] };
  const kept: string[] = [];
  const omitted: string[] = [];
  for (const chunk of diff.split(/(?=^diff --git )/m)) {
    const m = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
    const file = m?.[2] ?? m?.[1] ?? '';
    if (file && NOISY_DIFF_FILE_RE.test(file)) {
      let adds = 0, dels = 0;
      for (const line of chunk.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) adds++;
        else if (line.startsWith('-') && !line.startsWith('---')) dels++;
      }
      omitted.push(`${file} (+${adds}/-${dels})`);
    } else kept.push(chunk);
  }
  return omitted.length ? { diff: kept.join('') + `\n(리뷰 토큰 절약을 위해 생략된 락파일/생성 파일: ${omitted.join(', ')})\n`, omitted } : { diff, omitted };
}

function sumUsage(a: DevTurnUsage, b: DevTurnUsage): DevTurnUsage {
  const num = (k: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens' | 'costUsd') =>
    (a[k] || b[k] ? { [k]: (a[k] ?? 0) + (b[k] ?? 0) } : {});
  return {
    ...num('inputTokens'), ...num('outputTokens'), ...num('cacheReadTokens'), ...num('cacheWriteTokens'), ...num('reasoningTokens'), ...num('costUsd'),
    ...(a.estKrw || b.estKrw ? { estKrw: Math.round(((a.estKrw ?? 0) + (b.estKrw ?? 0)) * 100) / 100 } : {}),
    ...(b.account ?? a.account ? { account: b.account ?? a.account } : {}),
    durationMs: (a.durationMs ?? 0) + (b.durationMs ?? 0),
  };
}

export class CollabRunner {
  private readonly waiting = new Map<string, string>();
  private indexed?: Promise<void>;
  private readonly trees = new Map<string, string>();

  constructor(private readonly r: DevRunner) {}

  private ensureIndex(): Promise<void> {
    this.indexed ??= (async () => {
      for (const s of await listStudioSessions(this.axHome)) {
        const a = s.collab?.approval;
        if (a && !a.decided && s.collab?.status === 'needs_owner') this.waiting.set(a.token, s.id);
      }
    })().catch(() => { this.indexed = undefined; });
    return this.indexed;
  }

  private get exec(): CollabExec { return this.r.deps.exec ?? defaultCollabExec; }
  private timeout(k: TimeoutKey): number { return this.r.deps.collabTimeouts?.[k] ?? DEFAULT_TIMEOUTS[k]; }
  private get axHome(): string { return this.r.deps.axHome; }

  private async audit(kind: string, ref: string, detail: Record<string, unknown>): Promise<void> {
    try {
      const file = path.join(this.axHome, 'dev-studio', 'collab-audit.jsonl');
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), host: this.r.hostId, kind, ref, ...detail })}\n`, { mode: 0o600 });
    } catch { /* best effort */ }
    try { await this.r.deps.audit?.(kind, ref, detail); } catch { /* best effort */ }
  }

  private emitCollab(sessionId: string, collab: StoredCollab): void {
    this.r.bus.emit(sessionId, { type: 'collab', data: { sessionId, collab: publicCollab(collab)! } });
    this.r.changed(sessionId);
  }

  private async mutateSessionCollab(sessionId: string, fn: (s: StoredStudioSession, c: StoredCollab) => boolean): Promise<StoredCollab | undefined> {
    let changed: StoredCollab | undefined;
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId);
      if (!s?.collab || !fn(s, s.collab)) return;
      await saveStudioSession(this.axHome, s);
      changed = s.collab;
    });
    if (changed) this.emitCollab(sessionId, changed);
    return changed;
  }

  private async save(sessionId: string, state: StoredCollab): Promise<void> {
    state.updatedAt = new Date().toISOString();
    let written = false;
    await this.r.withSession(sessionId, async () => {
      const latest = await loadStudioSession(this.axHome, sessionId);
      if (!latest || (latest.collab && latest.collab.runId !== state.runId)) return;
      latest.collab = state;
      latest.updatedAt = state.updatedAt;
      await saveStudioSession(this.axHome, latest);
      written = true;
    });
    if (written) this.emitCollab(sessionId, state);
  }

  private async begin(ctx: Ctx, stage: CollabStage, detail?: string): Promise<void> {
    const st = ctx.state;
    st.stage = stage;
    const step: CollabStep = { stage, status: 'running', at: new Date().toISOString(), ...(detail ? { detail } : {}) };
    const i = st.steps.findIndex((s) => s.stage === stage && s.status === 'pending');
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
    if (step) { step.status = status; step.at = new Date().toISOString(); if (detail) step.detail = detail; else delete step.detail; }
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
        s.status = status === 'done' ? 'done' : 'failed'; s.at = at;
        if (status === 'stopped') s.detail = '중지했어요.';
      }
    }
    await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status, stage: state.stage, detail: detail.slice(0, 300), ...(extraAudit ?? {}) });
    await this.save(sessionId, state);
  }

  private stopCheck(ctx: Ctx): void {
    if (ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
  }

  private async appendTurn(sessionId: string, turn: DevTurn): Promise<void> {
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

  private note(sessionId: string, role: CollabRole, text: string, status: 'done' | 'error' = 'done'): Promise<void> {
    return this.appendTurn(sessionId, { id: `s-${crypto.randomUUID().slice(0, 8)}`, role: 'system', text, at: new Date().toISOString(), status, collabRole: role });
  }

  private async turn(ctx: Ctx, modelId: string, prompt: string, o: { role: CollabRole; to?: string[]; readOnly?: boolean; timeout: TimeoutKey; finalize?: (t: DevTurn) => void; images?: string[] }) {
    this.stopCheck(ctx);
    const resumeId = ctx.state.resume?.[modelId];
    const res = await this.r.runOne(ctx.sessionId, resolveDevModel(modelId), withLanguageRule(prompt), {
      repoPath: ctx.repoPath, controller: ctx.run.controller, images: o.images ?? [], ...(resumeId ? { resumeId } : {}),
      mirrored: false, keepResume: true, readOnly: o.readOnly === true, timeoutMs: this.timeout(o.timeout),
      ...(ctx.state.automated ? { automated: true } : {}),
      extra: { collabRole: o.role, ...(o.to?.length ? { to: o.to } : {}) },
      ...(o.finalize ? { finalize: o.finalize } : {}),
    });
    if (res.sessionRef) ctx.state.resume = { ...(ctx.state.resume ?? {}), [modelId]: res.sessionRef };
    if (res.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!res.ok) throw new PipelineEnd('failed', `${label(modelId)}가 응답하지 못했어요: ${clip(res.text.replace(/^[\s\S]*실행 오류:\s*/, ''), 240) || '응답이 비어 있어요.'}`);
    return res;
  }

  private git(ctx: Ctx, args: string[], k: TimeoutKey = 'git'): Promise<CollabExecResult> {
    return this.exec('git', args, { cwd: ctx.repoPath, timeoutMs: this.timeout(k), signal: ctx.run.controller.signal });
  }

  private why(r: CollabExecResult, k: TimeoutKey): string {
    if (r.aborted) return '중지했어요.';
    if (r.timedOut) return `시간 초과(${Math.round(this.timeout(k) / 1000)}초)`;
    return clip(outputTail(r, 600), 300) || `종료 코드 ${r.code ?? '?'}`;
  }

  async start(input: { sessionId: string; prompt: string; spec: CollabSpec; images?: string[]; repoPath?: string }): Promise<void> {
    const run = this.r.reserve(input.sessionId, 'running');
    try { await this.startInner(input, run); } catch (e) { this.r.release(input.sessionId, run); throw e; }
  }

  private async startInner(input: { sessionId: string; prompt: string; spec: CollabSpec; images?: string[]; repoPath?: string }, run: ActiveRun): Promise<void> {
    const loaded = await this.r.load(input.sessionId);
    if (!loaded) throw Object.assign(new Error('not_found'), { status: 404, code: 'not_found', easy: '세션을 찾지 못했어요.' });
    const repoPath = this.r.runDir(input.repoPath || loaded.summary.repoPath || '');
    const spec = input.spec;
    let tree: string | undefined;
    if (spec.kind !== 'discuss') {
      const top = await this.exec('git', ['rev-parse', '--show-toplevel'], { cwd: repoPath, timeoutMs: this.timeout('git') });
      const root = top.ok && top.stdout.trim() ? top.stdout.trim() : repoPath;
      try { tree = fsSync.realpathSync(root); } catch { tree = path.resolve(root); }
      const holder = this.trees.get(tree);
      if (holder && holder !== input.sessionId) {
        throw Object.assign(new Error('busy'), { status: 409, code: 'busy', easy: '같은 저장소(작업 트리)에서 다른 세션의 협업 작업이 돌고 있어요. 끝난 뒤 다시 시도하거나 작업 트리를 나눠(fork) 주세요.' });
      }
      this.trees.set(tree, input.sessionId);
    }
    try {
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
        ...(spec.finish ? { finish: true } : {}), ...(spec.automated ? { automated: true } : {}),
        ...(spec.testCommand ? { testCommand: spec.testCommand } : {}), startedAt: now, updatedAt: now,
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
    } catch (e) {
      if (tree && this.trees.get(tree) === input.sessionId) this.trees.delete(tree);
      throw e;
    }
  }

  private async pipeline(ctx: Ctx): Promise<void> {
    try {
      if (ctx.state.kind === 'discuss') await this.discuss(ctx);
      else await this.build(ctx);
    } catch (e) {
      const end = ctx.run.controller.signal.aborted ? (e instanceof PipelineEnd && e.status === 'stopped' ? e : new PipelineEnd('stopped', '중지했어요.'))
        : e instanceof PipelineEnd ? e : new PipelineEnd('failed', `예상하지 못한 오류로 멈췄어요: ${clip((e as Error)?.message ?? String(e), 200)}`);
      const running = [...ctx.state.steps].reverse().find((s) => s.status === 'running');
      if (running && end.status !== 'stopped') {
        running.status = end.status === 'done' ? 'done' : 'failed'; running.detail = end.detail; running.at = new Date().toISOString();
      }
      await this.finish(ctx.sessionId, ctx.state, end.status, end.detail, end.extra).catch(() => undefined);
    } finally {
      if (ctx.tree && this.trees.get(ctx.tree) === ctx.sessionId) this.trees.delete(ctx.tree);
      this.r.release(ctx.sessionId, ctx.run);
      this.r.setStatus(ctx.sessionId, 'idle');
    }
  }

  private async discuss(ctx: Ctx): Promise<void> {
    const st = ctx.state;
    const latest = new Map<string, DevTurn>();
    const spoken: DevTurn[] = [];
    let consensus = false;
    for (let round = 1; round <= st.rounds && !consensus; round++) {
      st.round = round;
      await this.begin(ctx, 'discuss', `${round}라운드`);
      for (const m of st.members) {
        const res = await this.turn(ctx, m, discussPrompt({ topic: ctx.task, me: m, members: st.members, round, rounds: st.rounds, before: ctx.before, latest }), {
          role: 'discuss', to: st.members.filter((x) => x !== m), readOnly: true, timeout: 'discuss',
          ...(round === 1 && m === st.members[0] && ctx.images.length ? { images: ctx.images } : {}),
          finalize: (t) => { const a = parseAgree(t.text); t.text = a.text; if (a.agree !== undefined) t.agree = a.agree; },
        });
        latest.set(m, res.turn); spoken.push(res.turn);
        if (st.members.every((x) => latest.get(x)?.agree === true)) { consensus = true; break; }
      }
      await this.end(ctx, 'done', consensus ? `${round}라운드 · 모두 동의` : `${round}라운드`);
    }
    await this.begin(ctx, 'summary');
    await this.turn(ctx, st.members[0]!, summaryPrompt({ topic: ctx.task, turns: spoken, consensus }), { role: 'summary', readOnly: true, timeout: 'discuss' });
    await this.end(ctx, 'done');
    await this.finish(ctx.sessionId, st, 'done', consensus ? `${st.round}라운드에서 모두 동의했어요.` : `${st.rounds}라운드 안에 합의하지 못했어요. 결론에 남은 이견을 적었어요.`);
  }

  private async preflight(ctx: Ctx): Promise<void> {
    const st = ctx.state;
    if (!(await this.git(ctx, ['rev-parse', '--show-toplevel'])).ok) throw new PipelineEnd('failed', '이 폴더는 git 저장소가 아니라 변경을 검토할 수 없어요.');
    const head = await this.git(ctx, ['rev-parse', 'HEAD']);
    if (head.ok) st.base = head.stdout.trim();
    const br = await this.git(ctx, ['rev-parse', '--abbrev-ref', 'HEAD']);
    st.origBranch = br.ok ? br.stdout.trim() : '';
    if (st.kind !== 'ship') return;
    if (!st.base) throw new PipelineEnd('failed', '첫 커밋이 없는 저장소라 PR을 만들 수 없어요.');
    if (!st.origBranch || st.origBranch === 'HEAD') throw new PipelineEnd('failed', '브랜치가 아닌 커밋(detached HEAD)에 있어요. 브랜치로 옮긴 뒤 다시 시도해 주세요.');
    const dirty = await this.git(ctx, ['status', '--porcelain']);
    if (!dirty.ok) throw new PipelineEnd('failed', `git 상태를 읽지 못했어요: ${this.why(dirty, 'git')}`);
    const n = dirty.stdout.split('\n').filter(Boolean).length;
    if (n) throw new PipelineEnd('failed', `작업 트리에 아직 커밋하지 않은 변경이 ${n}개 있어요. 파이프라인이 만든 변경만 커밋하려면 먼저 정리해 주세요.`);
    const origin = await this.git(ctx, ['remote', 'get-url', 'origin']);
    if (!origin.ok || !origin.stdout.trim()) throw new PipelineEnd('failed', '원격 저장소(origin)가 없어 PR을 만들 수 없어요.');
  }

  private async diff(ctx: Ctx): Promise<{ text: string; truncated: boolean; files: number }> {
    const diffArgs = ctx.state.base ? ['diff', '--no-color', '--no-ext-diff', ctx.state.base, '--'] : ['diff', '--no-color', '--no-ext-diff'];
    const untrackedArgs = ['ls-files', '--others', '--exclude-standard', '-z'];
    let tracked = await this.git(ctx, diffArgs);
    let untracked = tracked.ok ? await this.git(ctx, untrackedArgs) : undefined;
    if (!tracked.ok || !untracked?.ok) {
      if (tracked.aborted || untracked?.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
      await new Promise<void>((r) => setTimeout(r, 150).unref?.());
      this.stopCheck(ctx);
      if (!tracked.ok) tracked = await this.git(ctx, diffArgs);
      if (tracked.ok && !untracked?.ok) untracked = await this.git(ctx, untrackedArgs);
    }
    if (!tracked.ok) { if (tracked.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.'); throw new PipelineEnd('failed', `git diff를 읽지 못했어요: ${this.why(tracked, 'git')}`); }
    if (!untracked?.ok) { if (untracked?.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.'); throw new PipelineEnd('failed', `git ls-files를 읽지 못했어요: ${this.why(untracked!, 'git')}`); }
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
    return { text: text.length > DIFF_CAP ? text.slice(0, DIFF_CAP) : text, truncated: text.length > DIFF_CAP, files: files.length };
  }

  private emptyDiffError(impl: string, said: { blocked: boolean; resolved?: true; line: string }, phase: 'fix' | 'review' | 'implement'): PipelineEnd {
    if (phase === 'fix') {
      if (said.blocked) return new PipelineEnd('needs_owner', `${label(impl)}가 수정하지 못하고 멈췄어요: ${said.line}`);
      return new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요. 확인해 주세요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
    }
    if (said.resolved) return new PipelineEnd('done', `이미 해결되어 변경할 코드가 없어요(검토자 미확인): ${said.line}`, { alreadyResolved: true });
    if (said.blocked) return new PipelineEnd('needs_owner', `${label(impl)}가 구현하지 못하고 멈췄어요: ${said.line}`);
    return new PipelineEnd('failed', phase === 'implement'
      ? `${label(impl)}에게 두 번 요청했지만 바뀐 파일이 없어요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`
      : `${label(impl)}의 구현에서 바뀐 파일이 없어 검토할 게 없어요.${said.line ? ` 구현자 답: "${said.line}"` : ''}`);
  }

  private async review(ctx: Ctx, reviewerId: string): Promise<DevReviewPayload> {
    const st = ctx.state, impl = st.members[0]!, reviewer = resolveDevModel(reviewerId);
    const d = await this.diff(ctx);
    if (!d.text.trim()) throw this.emptyDiffError(impl, implementerSaid(ctx.lastImplementText), ctx.reviews.length > 0 ? 'fix' : 'review');
    const turn: DevTurn = {
      id: `r-${crypto.randomUUID().slice(0, 8)}`, role: 'review', model: reviewer.id, vendor: reviewer.vendor,
      text: `${reviewer.label} 교차 검토 중…`, at: new Date().toISOString(), status: 'running', collabRole: 'review', to: [impl],
    };
    ctx.run.turn = turn; ctx.run.status = 'reviewing';
    this.r.bus.emit(ctx.sessionId, { type: 'turn', data: { sessionId: ctx.sessionId, turn } });
    this.r.setStatus(ctx.sessionId, 'reviewing');
    const prompt = reviewPrompt({
      task: ctx.task, implementer: impl, summary: ctx.lastImplementText, diff: d.text, truncated: d.truncated, round: st.round,
      previous: ctx.reviews.filter((r) => !r.reviewer || r.reviewer === reviewerId).map((r) => r.review),
    });
    const call = (text: string) => this.r.reviewCall(reviewer, text, { repoPath: ctx.repoPath, signal: ctx.run.controller.signal, timeoutMs: this.timeout('review'), sessionId: ctx.sessionId });
    let res = await call(prompt);
    const firstUsage = res.usage;
    if (res.ok && res.valid === false && !res.aborted && !ctx.run.controller.signal.aborted) {
      res = await call(`${prompt}\n\n${REVIEW_RETRY}`);
      if (firstUsage && res.usage) res.usage = sumUsage(firstUsage, res.usage);
    }
    turn.review = res.review; turn.text = res.review.summary; turn.status = res.ok ? 'done' : 'error'; turn.at = new Date().toISOString();
    if (res.usage) turn.usage = res.usage;
    if (!res.ok && (res.aborted || ctx.run.controller.signal.aborted)) turn.aborted = true;
    this.r.recordTurnUsage({ sessionId: ctx.sessionId, sessionTitle: st.title, repoPath: ctx.repoPath, turn, model: reviewer, ok: res.ok, ...(res.error ? { errorText: res.error } : {}) });
    if (ctx.run.turn === turn) delete ctx.run.turn;
    ctx.run.status = 'running';
    await this.appendTurn(ctx.sessionId, turn);
    this.r.setStatus(ctx.sessionId, 'running');
    if (res.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!res.ok) throw new PipelineEnd('failed', `${reviewer.label} 검토가 실패했어요: ${clip(res.error ?? '', 240)}`);
    if (res.valid === false) throw new PipelineEnd('failed', `${reviewer.label}의 검토 답을 해석하지 못했어요(형식이 달라요). 다시 시도해 주세요.`);
    return res.review;
  }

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
        const pass = rev.verdict === 'approved' || (rev.verdict === 'comment' && !rev.issues.some((i) => i.severity === 'high'));
        await this.end(ctx, 'done', `${st.round}차${reviewers.length > 1 ? ` · ${label(reviewer)}` : ''} · ${VERDICT_KO[rev.verdict]}${rev.issues.length ? ` · 지적 ${rev.issues.length}건` : ''}`);
        if (!pass) open.push({ reviewer, review: rev });
      }
      if (!open.length) { delete ctx.unresolved; return fixes > 0; }
      if (fixes >= st.maxFixes) {
        if (st.finish && st.kind === 'ship') {
          ctx.unresolved = open;
          await this.note(ctx.sessionId, 'review', `${st.maxFixes}번 고친 뒤에도 ${labels(open.map((o) => o.reviewer))}가 승인하지 않았어요. 남은 의견을 PR에 적고 계속 진행할게요.`);
          return fixes > 0;
        }
        st.stage = 'review';
        throw new PipelineEnd('needs_owner', `${st.maxFixes}번 고친 뒤에도 ${labels(open.map((o) => o.reviewer))}가 승인하지 않았어요. 검토 의견을 보고 정해 주세요.`);
      }
      fixes += 1;
      const impl = st.members[0]!;
      await this.begin(ctx, 'fix', `${fixes}/${st.maxFixes}번째 수정`);
      const res = await this.turn(ctx, impl, fixPromptAll(impl, open), { role: 'fix', to: open.map((o) => o.reviewer), timeout: 'implement' });
      ctx.lastImplementText = res.text;
      await this.end(ctx, 'done', `${fixes}/${st.maxFixes}번째 수정`);

      if (!(await this.diff(ctx)).text.trim()) {
        const firstSaid = implementerSaid(res.text);
        st.stage = 'fix';
        if (firstSaid.blocked) throw this.emptyDiffError(impl, firstSaid, 'fix');
        if (firstSaid.resolved) throw new PipelineEnd('needs_owner', `수정 결과 변경이 모두 사라졌어요(구현자: 이미 해결됨 — 확인 필요): ${firstSaid.line}`);
        if (!ctx.emptyFixRetried && fixes < st.maxFixes) {
          ctx.emptyFixRetried = true;
          fixes += 1;
          await this.begin(ctx, 'fix', `${fixes}/${st.maxFixes}번째 재수정`);
          const retryPrompt = `${fixPromptAll(impl, open)}\n\n직전 수정 결과 저장소에 바뀐 파일이 하나도 남지 않았어요. 위 검토 의견을 반영해 파일을 직접 수정하세요.\n\n변경이 불필요하거나 진행할 수 없다면 파일을 고치지 말고, 첫 줄을 "이미 해결됨: <이유>" 또는 "막힘: <이유>"로 쓰세요.`;
          const again = await this.turn(ctx, impl, retryPrompt, { role: 'fix', to: open.map((o) => o.reviewer), timeout: 'implement' });
          ctx.lastImplementText = again.text;
          await this.end(ctx, 'done', `${fixes}/${st.maxFixes}번째 재수정`);
          if (!(await this.diff(ctx)).text.trim()) { st.stage = 'fix'; throw this.emptyDiffError(impl, resolveImplementerSaid(again.text, res.text), 'fix'); }
        } else {
          throw this.emptyDiffError(impl, firstSaid, 'fix');
        }
      }
    }
  }

  private async testLoop(ctx: Ctx, out: { command?: string; passed: boolean | null; attempts: number; tail: string }): Promise<boolean> {
    const st = ctx.state;
    const argv = st.testCommand ? parseTestCommand(st.testCommand) : await detectTestCommand(ctx.repoPath);
    if (!argv) {
      await this.begin(ctx, 'test'); await this.end(ctx, 'skipped', '테스트 스크립트를 찾지 못해 건너뛰었어요.');
      await this.note(ctx.sessionId, 'test', '테스트 스크립트를 찾지 못해 테스트를 건너뛰었어요.');
      out.passed = null; return false;
    }
    const command = argv.join(' ');
    out.command = command;
    let fixes = 0, changed = false;
    for (;;) {
      this.stopCheck(ctx);
      await this.begin(ctx, 'test', command);
      const r = await this.exec(argv[0]!, argv.slice(1), { cwd: ctx.repoPath, timeoutMs: this.timeout('test'), signal: ctx.run.controller.signal, noCredentials: true });
      out.attempts += 1;
      if (r.aborted || ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요.');
      out.tail = outputTail(r);
      if (r.ok) {
        out.passed = true; await this.end(ctx, 'done', `통과 · ${command}`);
        await this.note(ctx.sessionId, 'test', `테스트 통과: \`${command}\`\n\n${out.tail.slice(-1200)}`);
        return changed;
      }
      out.passed = false;
      const why = r.timedOut ? `시간 초과(${Math.round(this.timeout('test') / 60_000)}분)` : `실패(종료 코드 ${r.code ?? '?'})`;
      await this.end(ctx, 'failed', `${why} · ${command}`);
      await this.note(ctx.sessionId, 'test', `테스트 ${why}: \`${command}\`\n\n${out.tail.slice(-1500)}`, 'error');
      if (fixes >= st.maxFixes) { st.stage = 'test'; throw new PipelineEnd('needs_owner', `${st.maxFixes}번 고친 뒤에도 테스트가 통과하지 못했어요(${why}). 출력을 보고 정해 주세요.`); }
      fixes += 1; changed = true;
      await this.begin(ctx, 'fix', `테스트 수정 ${fixes}/${st.maxFixes}`);
      const res = await this.turn(ctx, st.members[0]!, testFixPrompt({ me: st.members[0]!, command, output: out.tail }), { role: 'fix', timeout: 'implement' });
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
      const again = await this.turn(ctx, impl, implementRetryPrompt(ctx.task), { role: 'implement', to: st.members.slice(1), timeout: 'implement' });
      ctx.lastImplementText = again.text;
      if (!(await this.diff(ctx)).text.trim()) {
        const said = resolveImplementerSaid(again.text, res.text);
        if (said.resolved) {
          await this.end(ctx, 'done', `이미 해결됨(검토자 미확인) · ${said.line}`);
          await this.finish(ctx.sessionId, st, 'done', `이미 해결되어 변경할 코드가 없어요(검토자 미확인): ${said.line}`, { alreadyResolved: true });
          return;
        }
        throw this.emptyDiffError(impl, said, 'implement');
      }
    }
    await this.end(ctx, 'done');
    await this.reviewLoop(ctx);
    if (st.kind === 'build') { await this.finish(ctx.sessionId, st, 'done', `${labels(st.members.slice(1))}가 승인했어요.`); return; }
    const test: { command?: string; passed: boolean | null; attempts: number; tail: string } = { passed: null, attempts: 0, tail: '' };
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
    await this.begin(ctx, 'commit');
    const current = (await this.git(ctx, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    let branch = current;
    if (!current.startsWith('ax/')) {
      branch = `ax/${slug(st.title ?? ctx.task)}-${crypto.randomBytes(2).toString('hex')}`;
      const sw = await this.git(ctx, ['switch', '-c', branch]);
      if (!sw.ok) throw new PipelineEnd('failed', `브랜치 ${branch}를 만들지 못했어요: ${this.why(sw, 'git')}`);
    }
    if (!isSafeShipBranch(branch)) throw new PipelineEnd('failed', `안전하지 않은 브랜치(${branch})라 커밋하지 않았어요.`);
    st.branch = branch;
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
    if (!staged.length && (await this.git(ctx, ['rev-parse', 'HEAD'])).stdout.trim() === st.base) throw new PipelineEnd('failed', '커밋할 변경이 없어요.');
    if (staged.length) {
      const c = await this.git(ctx, ['commit', '-q', '-m', `${clip(st.title ?? ctx.task, 72)}\n\nax 협업 파이프라인 · 구현 ${st.members[0]} · 검토 ${st.members.slice(1).join(', ')}`]);
      if (!c.ok) throw new PipelineEnd('failed', `커밋하지 못했어요: ${this.why(c, 'git')}`);
    }
    await this.end(ctx, 'done', `${branch} · ${(await this.git(ctx, ['rev-parse', '--short', 'HEAD'])).stdout.trim()}`);

    await this.begin(ctx, 'pr');
    if (!isSafeShipBranch(branch)) throw new PipelineEnd('failed', `안전하지 않은 브랜치(${branch})라 푸시하지 않았어요.`);
    const push = await this.git(ctx, ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], 'push');
    if (!push.ok) throw new PipelineEnd(push.aborted ? 'stopped' : 'failed', push.aborted ? '중지했어요.' : `푸시하지 못했어요: ${this.why(push, 'push')}`);
    let base = st.origBranch && st.origBranch !== 'HEAD' && !st.origBranch.startsWith('ax/') ? st.origBranch : '';
    if (!base) {
      const def = await this.git(ctx, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
      base = (def.ok ? def.stdout.trim().replace(/^origin\//, '') : '') || 'main';
    }
    const body = prBody({ task: ctx.task, implementer: st.members[0]!, reviewer: st.members[1]!, reviewers: st.members.slice(1), reviews: ctx.reviews, test, branch, ...(ctx.unresolved?.length ? { unresolved: ctx.unresolved } : {}) });
    const gh = (args: string[]) => this.exec('gh', args, { cwd: ctx.repoPath, timeoutMs: this.timeout('gh'), signal: ctx.run.controller.signal });
    const created = await gh(['pr', 'create', '--base', base, '--head', branch, '--title', clip(st.title ?? ctx.task, 100), '--body', body]);
    let url = /https:\/\/\S+\/pull\/\d+/.exec(created.stdout)?.[0];
    if (!url && /already exists/i.test(`${created.stdout}\n${created.stderr}`)) {
      const view = await gh(['pr', 'view', branch, '--json', 'url']);
      try { url = (JSON.parse(view.stdout) as { url?: string }).url; } catch { /* no url */ }
      if (url) {
        let edited = await gh(['pr', 'edit', branch, '--body', body]);
        if (!edited.ok && !edited.aborted) edited = await gh(['pr', 'edit', branch, '--body', body]);
        if (edited.aborted) throw new PipelineEnd('stopped', '중지했어요.');
        if (!edited.ok) throw new PipelineEnd('failed', `이미 열린 PR의 설명을 고치지 못했어요: ${this.why(edited, 'gh')}`);
      }
    }
    if (created.aborted) throw new PipelineEnd('stopped', '중지했어요.');
    if (!url) throw new PipelineEnd('failed', `PR을 만들지 못했어요: ${this.why(created, 'gh')}`);
    const prNumber = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
    const headSha = (await this.git(ctx, ['rev-parse', 'HEAD'])).stdout.trim();
    st.prUrl = url; st.prNumber = prNumber;
    await this.end(ctx, 'done', `#${prNumber} → ${base}`);
    await this.note(ctx.sessionId, 'ship', `PR을 열었어요: ${url}\n브랜치 ${branch} → ${base}. 주인 승인 카드에서 merge를 골라야 머지돼요.`);

    if (ctx.run.controller.signal.aborted) throw new PipelineEnd('stopped', '중지했어요. PR은 열어 뒀어요.');
    const verdicts = ctx.reviews.map((r) => `${r.round}차${r.reviewer && st.members.length > 2 ? ` ${FAMILY_KO[modelFamily(r.reviewer)]}` : ''} ${VERDICT_KO[r.review.verdict]}`).join(' → ');
    const testLine = test.passed === null ? '테스트 없음(건너뜀)' : test.passed ? `테스트 통과 (${test.command})` : '테스트 실패';
    st.approval = {
      token: crypto.randomBytes(12).toString('hex'), expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
      prNumber, prUrl: url, repoPath: ctx.repoPath, ...(/^[0-9a-f]{40}$/.test(headSha) ? { headSha } : {}),
      summary: `구현 ${label(st.members[0]!)} · 검토 ${labels(st.members.slice(1))}: ${verdicts} · ${testLine}${ctx.unresolved?.length ? ` · 승인 안 된 의견 ${ctx.unresolved.reduce((n, u) => n + u.review.issues.length, 0)}건 남음(PR 본문 참고)` : ''}`,
    };
    await this.begin(ctx, 'approval', '주인 승인 카드를 기다려요 (merge / 보류)');
    st.status = 'needs_owner'; st.detail = 'PR을 열었어요. 승인 카드에서 merge 또는 보류를 골라 주세요.';
    await this.audit('devstudio.collab.approval_requested', ctx.sessionId, { runId: st.runId, prUrl: url, branch });
    await this.save(ctx.sessionId, st);
    this.waiting.set(st.approval.token, ctx.sessionId);
    if (ctx.run.controller.signal.aborted) { await this.cancelApproval(ctx.sessionId); return; }
    try { this.r.deps.onApprovalNeeded?.(ctx.sessionId); } catch { /* sweep finds it */ }
  }

  async pending(): Promise<PendingApproval[]> {
    await this.ensureIndex();
    const out: PendingApproval[] = [];
    const now = Date.now();
    for (const [token, sessionId] of [...this.waiting]) {
      const s = await loadStudioSession(this.axHome, sessionId);
      const c = s?.collab, a = c?.approval;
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
    const changed = await this.mutateSessionCollab(sessionId, (_s, c) => {
      if (!c.approval || c.approval.token !== token || c.approval.cardPostedAt) return false;
      c.approval.cardPostedAt = new Date().toISOString(); c.cardId = cardId; c.updatedAt = c.approval.cardPostedAt;
      return true;
    });
    if (!changed) return false;
    await this.audit('devstudio.collab.card_posted', sessionId, { runId: changed.runId, cardId });
    return true;
  }

  async decide(token: string, decision: 'merge' | 'hold'): Promise<{ ok: boolean; text: string; sessionId?: string; retry?: boolean }> {
    if (!/^[0-9a-f]{24}$/.test(token)) return { ok: false, text: '승인 카드 정보가 올바르지 않아요.' };
    await this.ensureIndex();
    const sessionId = this.waiting.get(token) ?? (await listStudioSessions(this.axHome)).find((s) => s.collab?.approval?.token === token)?.id;
    if (!sessionId) return { ok: false, text: '이 승인 카드의 작업을 찾지 못했어요(새 작업이 시작됐거나 세션이 지워졌어요).' };
    let run: ActiveRun;
    try { run = this.r.reserve(sessionId, 'running'); }
    catch { return { ok: false, retry: true, text: '이 세션이 지금 다른 작업을 실행 중이에요. 끝난 뒤 다시 눌러 주세요.', sessionId }; }
    try { return await this.decideHeld(sessionId, token, decision, run); }
    finally { this.r.release(sessionId, run); this.r.setStatus(sessionId, 'idle'); }
  }

  private markMergedState(c: StoredCollab, prNumber: number, stepAt: string, mergedAt = stepAt): void {
    const step = c.steps.find((x) => x.stage === 'approval' && x.status === 'running');
    if (step) { step.status = 'done'; step.detail = '주인이 merge를 골랐어요.'; step.at = stepAt; }
    c.steps.push({ stage: 'merged', status: 'done', at: mergedAt, detail: `#${prNumber} 머지` });
    c.stage = 'merged'; c.status = 'done'; c.detail = `PR #${prNumber}을 머지했어요.`;
  }

  private async decideHeld(sessionId: string, token: string, decision: 'merge' | 'hold', run: ActiveRun): Promise<{ ok: boolean; text: string; sessionId?: string }> {
    let claimed: { state: StoredCollab; repoPath: string } | undefined;
    let refusal = '';
    await this.r.withSession(sessionId, async () => {
      const s = await loadStudioSession(this.axHome, sessionId), c = s?.collab, a = c?.approval;
      if (!s || !c || !a || a.token !== token) { refusal = '이 승인 카드의 작업을 찾지 못했어요.'; return; }
      if (a.decided === 'cancelled' || c.status === 'stopped') { refusal = '중지된 작업이라 머지하지 않았어요. PR은 열려 있어요.'; return; }
      if (a.decided) { refusal = a.decided === 'merge' ? '이미 머지를 골랐어요.' : a.decided === 'hold' ? '이미 보류했어요.' : '카드가 만료됐어요. PR은 GitHub에서 직접 확인해 주세요.'; return; }
      const now = new Date().toISOString();
      if (Date.parse(a.expiresAt) <= Date.now()) {
        a.decided = 'expired'; a.decidedAt = now; c.updatedAt = now;
        const step = c.steps.find((x) => x.stage === 'approval' && x.status === 'running');
        if (step) { step.status = 'failed'; step.detail = '승인 카드가 만료됐어요 — PR은 열려 있어요.'; step.at = now; }
        c.detail = '승인 카드가 만료됐어요. PR은 GitHub에서 직접 확인해 주세요.';
        await saveStudioSession(this.axHome, s);
        refusal = '카드가 만료됐어요. PR은 열려 있으니 GitHub에서 직접 확인해 주세요.';
        return;
      }
      a.decided = decision; a.decidedAt = now; if (decision === 'merge') a.merging = true; c.updatedAt = now;
      await saveStudioSession(this.axHome, s);
      claimed = { state: c, repoPath: a.repoPath || s.repoPath };
    });
    this.waiting.delete(token);
    if (!claimed) {
      await this.audit('devstudio.collab.decide_refused', sessionId, { decision, reason: refusal.slice(0, 120) });
      const latest = await loadStudioSession(this.axHome, sessionId);
      if (latest?.collab) this.emitCollab(sessionId, latest.collab);
      return { ok: false, text: refusal, sessionId };
    }
    const { state, repoPath } = claimed, a = state.approval!, at = new Date().toISOString();
    await this.audit('devstudio.collab.decide', sessionId, { runId: state.runId, decision, prNumber: a.prNumber });
    const step = state.steps.find((x) => x.stage === 'approval' && x.status === 'running');
    const finishDecide = async (opts: { ok: boolean; status: CollabStatus; stage: CollabStage; detail: string; auditDetail?: string; note: string; noteStatus?: 'done' | 'error'; text: string }) => {
      state.status = opts.status; state.detail = opts.detail;
      await this.audit('devstudio.collab.end', sessionId, { runId: state.runId, kind: state.kind, status: opts.status, stage: opts.stage, ...(opts.auditDetail ? { detail: opts.auditDetail } : {}) });
      await this.save(sessionId, state);
      await this.note(sessionId, 'ship', opts.note, opts.noteStatus);
      return { ok: opts.ok, text: opts.text, sessionId };
    };
    if (decision === 'hold') {
      if (step) { step.status = 'skipped'; step.detail = '보류 — PR은 열어 뒀어요.'; step.at = at; }
      return finishDecide({ ok: true, status: 'done', stage: 'approval', detail: '보류했어요. PR은 열려 있어요.', auditDetail: 'hold', note: `주인이 보류했어요. PR은 열어 뒀어요: ${state.prUrl ?? ''}`, text: `⏸ 보류했어요. PR #${a.prNumber}은 열어 뒀어요.` });
    }
    const fail = (why: string, status: CollabStatus = 'failed') => {
      delete a.merging;
      if (step) { step.status = 'failed'; step.detail = `머지하지 못했어요: ${why}`; step.at = new Date().toISOString(); }
      return finishDecide({ ok: false, status, stage: 'approval', detail: `머지하지 못했어요: ${why}. PR은 열려 있어요.`, auditDetail: why.slice(0, 300), note: `머지하지 못했어요: ${why}`, noteStatus: 'error', text: `머지하지 못했어요: ${why}. PR은 열려 있어요.` });
    };
    if (!a.headSha || !(a.prUrl || state.prUrl)) return fail('PR이나 검토한 커밋 정보가 없어요. GitHub에서 직접 확인해 주세요');
    let cwd: string;
    try { cwd = this.r.runDir(repoPath); } catch { return fail('저장소 폴더를 찾지 못했어요'); }
    this.r.setStatus(sessionId, 'running');
    const merged = await this.exec('gh', ['pr', 'merge', (a.prUrl || state.prUrl)!, '--merge', '--match-head-commit', a.headSha], { cwd, timeoutMs: this.timeout('gh'), signal: run.controller.signal });
    if (!merged.ok) return merged.aborted ? fail('머지 도중 중지했어요 — GitHub에서 PR 상태를 확인해 주세요', 'stopped') : fail(this.why(merged, 'gh'));
    delete a.merging;
    this.markMergedState(state, a.prNumber, at, new Date().toISOString());
    return finishDecide({ ok: true, status: 'done', stage: 'merged', detail: state.detail!, note: `주인 승인으로 PR을 머지했어요: ${state.prUrl ?? ''}`, text: `✅ PR #${a.prNumber}을 머지했어요.` });
  }

  private async closeNeedsOwner(
    sessionId: string,
    opts: { status: 'done' | 'stopped'; detail?: string; includeApproval: boolean; checkMerging: boolean; approvalStepDetail?: string; auditKind: string; auditDetail: (c: StoredCollab) => Record<string, unknown> },
  ): Promise<boolean> {
    const changed = await this.mutateSessionCollab(sessionId, (_s, c) => {
      if (c.status !== 'needs_owner' || (c.stage === 'approval' && !opts.includeApproval) || (opts.checkMerging && c.approval?.merging)) return false;
      const at = new Date().toISOString();
      if (c.approval && !c.approval.decided) { c.approval.decided = 'cancelled'; c.approval.decidedAt = at; this.waiting.delete(c.approval.token); }
      for (const st of c.steps) {
        if (st.status === 'running') {
          st.status = 'skipped'; st.at = at;
          st.detail = opts.approvalStepDetail && st.stage === 'approval' ? opts.approvalStepDetail : (opts.detail ?? (opts.status === 'done' ? '정리됐어요.' : '중지했어요.'));
        } else if (st.status === 'pending') st.status = 'skipped';
      }
      c.status = opts.status;
      c.detail = opts.detail ?? (opts.status === 'done' ? '확인 필요 상태가 정리됐어요.' : (c.prUrl ? '중지했어요. PR은 열어 뒀어요.' : '중지했어요.'));
      c.updatedAt = at;
      return true;
    });
    if (!changed) return false;
    await this.audit(opts.auditKind, sessionId, opts.auditDetail(changed));
    return true;
  }

  resolveNeedsOwner(sessionId: string, opts: { status?: 'done' | 'stopped'; detail?: string; includeApproval?: boolean; reason?: string } = {}): Promise<boolean> {
    const status = opts.status === 'stopped' ? 'stopped' : 'done';
    return this.closeNeedsOwner(sessionId, {
      status, detail: opts.detail, includeApproval: opts.includeApproval === true, checkMerging: true,
      auditKind: 'devstudio.collab.resolved',
      auditDetail: (c) => ({ runId: c.runId, kind: c.kind, status, stage: c.stage, reason: opts.reason ?? 'resolved' }),
    });
  }

  cancelApproval(sessionId: string): Promise<boolean> {
    return this.closeNeedsOwner(sessionId, {
      status: 'stopped', includeApproval: true, checkMerging: false, approvalStepDetail: '중지 — PR은 열어 뒀어요.',
      auditKind: 'devstudio.collab.end',
      auditDetail: (c) => ({ runId: c.runId, kind: c.kind, status: 'stopped', stage: c.stage, detail: 'stop' }),
    });
  }

  private async reconcileMerge(sessionId: string): Promise<boolean> {
    const s0 = await loadStudioSession(this.axHome, sessionId);
    const a0 = s0?.collab?.approval;
    if (!s0 || !a0?.merging) return false;
    let state = '';
    const url = a0.prUrl || s0.collab?.prUrl;
    if (url) {
      try {
        const v = await this.exec('gh', ['pr', 'view', url, '--json', 'state'], { cwd: this.r.runDir(a0.repoPath || s0.repoPath), timeoutMs: this.timeout('gh') });
        state = v.ok ? String((JSON.parse(v.stdout) as { state?: unknown }).state ?? '') : '';
      } catch { state = ''; }
    }
    const fixed = await this.mutateSessionCollab(sessionId, (_s, c) => {
      const a = c.approval;
      if (!a?.merging) return false;
      const at = new Date().toISOString();
      delete a.merging;
      if (state === 'MERGED') {
        this.markMergedState(c, a.prNumber, at);
      } else {
        const step = c.steps.find((x) => x.stage === 'approval' && x.status === 'running');
        a.token = crypto.randomBytes(12).toString('hex'); a.expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
        delete a.decided; delete a.decidedAt; delete a.cardPostedAt; delete c.cardId;
        c.status = 'needs_owner'; c.detail = '머지하는 중에 서버가 다시 시작됐어요. 승인 카드를 다시 올렸어요.';
        if (step) { step.detail = c.detail; step.at = at; }
        this.waiting.set(a.token, sessionId);
      }
      c.updatedAt = at;
      return true;
    });
    if (!fixed) return false;
    await this.audit('devstudio.collab.merge_reconciled', sessionId, { runId: fixed.runId, githubState: state || 'unknown' });
    return true;
  }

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
        await this.audit('devstudio.collab.end', s.id, { runId: fixed.runId, kind: fixed.kind, status: 'stopped', stage: fixed.stage, detail: 'restart' });
      }
    }
    return n;
  }
}

export const RESTART_DETAIL = '서버(데몬)가 다시 시작돼서 작업이 멈췄어요. 다시 보내 주세요.';

export function markInterrupted<T extends StoredCollab | DevCollab>(c: T): T {
  const at = new Date().toISOString();
  for (const s of c.steps) {
    if (s.status === 'running') { s.status = 'failed'; s.detail = '서버가 다시 시작돼서 멈췄어요.'; s.at = at; }
    else if (s.status === 'pending') s.status = 'skipped';
  }
  c.status = 'stopped'; c.detail = RESTART_DETAIL;
  return c;
}
