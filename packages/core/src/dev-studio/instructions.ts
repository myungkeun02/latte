/**
 * What a dev session's agent loads besides the owner's message, shown read-only in the session detail ("지침·메모리"):
 *   - Claude: CLAUDE.md (user ~/.claude, the workspace and its ancestors, CLAUDE.local.md, .claude/CLAUDE.md),
 *     the project memory dir (~/.claude/projects/<cwd>/memory/MEMORY.md + file names), the system prompt we pass (none).
 *   - Codex: AGENTS.md (~/.codex, the repo root down to the workspace, AGENTS.override.md) and only the instruction keys
 *     of ~/.codex/config.toml (`instructions`, `developer_instructions`, `model_instructions_file`).
 *   - Antigravity: GEMINI.md / AGENTS.md (~/.gemini, the workspace and its ancestors).
 *   - The repo's `.latte/` principle docs, when it has any.
 *   - Ours: the harness brief every turn carries (language rule, wait rule, installed CLIs rule, the `ax` MCP tool) and, for a child, its brief.
 * Never secrets: only these files are read (never settings, env, auth or credential files), every text is masked for
 * tokens and keys, and config.toml contributes its instruction strings only.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asideBrowserRule, hasAside, installedClis, toolsRule } from './tools-rule.js';
export { ASIDE_BROWSER_RULE, asideBrowserRule } from './tools-rule.js';
import { loadLattePrinciples } from './latte-principles.js';
import type { Vendor } from './types.js';

export interface DevInstructionFile {
  /** Who loads it: one vendor, or every agent of the session ('all': our harness). */
  vendor: Vendor | 'all';
  /** user | project | ancestor | memory | config | harness | brief */
  scope: 'user' | 'project' | 'ancestor' | 'memory' | 'config' | 'harness' | 'brief';
  /** Short Korean label for the row. */
  label: string;
  /** Absolute path ('' for text we pass ourselves). */
  path: string;
  /** Masked content, clipped. */
  content: string;
  truncated?: boolean;
}

export interface DevInstructions {
  cwd: string;
  files: DevInstructionFile[];
  /** Lines the view shows under the list (what is not shown and why). */
  notes: string[];
}

const MAX_FILE_CHARS = 40_000;

/** Masks things that look like credentials. Errs on the side of masking. */
export function maskSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[비공개 키 가림]')
    .replace(/\b(sk|pk|rk)-(ant-|proj-|live_|test_)?[A-Za-z0-9_-]{16,}/g, '[키 가림]')
    .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}/g, '[키 가림]')
    .replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[토큰 가림]')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[토큰 가림]')
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[키 가림]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[키 가림]')
    .replace(/\bya29\.[0-9A-Za-z_-]{20,}/g, '[토큰 가림]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[토큰 가림]')
    .replace(/\b(npm_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|shpat_[a-f0-9]{32}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|lin_api_[A-Za-z0-9]{20,})/g, '[토큰 가림]')
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[가림]@')
    .replace(/((?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|private[_-]?key|client[_-]?secret|access[_-]?key|auth)[\w-]*\s*[:=]\s*)(["']?)[^\s"'`,;]{6,}\2/gi, '$1$2[가림]$2');
}

async function readText(p: string): Promise<{ content: string; truncated: boolean } | null> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return null;
    const fh = await fs.open(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, MAX_FILE_CHARS * 4));
      await fh.read(buf, 0, buf.length, 0);
      const text = buf.toString('utf8');
      const truncated = st.size > buf.length || text.length > MAX_FILE_CHARS;
      return { content: maskSecrets(text.slice(0, MAX_FILE_CHARS)), truncated };
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** The workspace and its ancestors, nearest first, stopping at the filesystem root. */
function ancestors(cwd: string): string[] {
  const out: string[] = [];
  let d = path.resolve(cwd);
  for (;;) {
    out.push(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return out;
}

/** Claude's per-project folder name: the absolute path with every non-alphanumeric character as '-'. */
export function claudeProjectKey(cwd: string): string {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

/** `key = "…"` / `key = """…"""` / `key = '''…'''` string values of one top-level TOML key (nothing else is read). */
export function tomlString(toml: string, key: string): string | null {
  // only before the first table header: these keys are top-level
  const top = toml.split(/^\s*\[/m)[0] ?? '';
  const re = new RegExp(`^\\s*${key}\\s*=\\s*("""([\\s\\S]*?)"""|'''([\\s\\S]*?)'''|"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`, 'm');
  const m = re.exec(top);
  if (!m) return null;
  const raw = m[2] ?? m[3] ?? m[5] ?? (m[4] ?? '').replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  return raw;
}

async function harnessText(opts?: { pathEnv?: string; extraDirs?: readonly string[]; asideBinEnv?: string }): Promise<string> {
  const tools = toolsRule(installedClis(opts?.pathEnv, opts?.extraDirs));
  const browser = asideBrowserRule(hasAside(opts?.pathEnv, opts?.extraDirs, opts?.asideBinEnv));
  const lines = [
    ...(browser ? [`웹 브라우저 사용: ${browser}`] : []),
    '모든 턴에 붙는 규칙: (Language: reply to the owner in Korean. Write anything meant only for another agent, such as a propose_subsession brief, in English.)',
    "모든 턴에 붙는 규칙: (Background work: do not end your turn just to wait for background jobs, CI, deploys or another agent's review. Wait for them inside this turn (poll or block on them) and report the outcome. If you truly must stop before they finish, say exactly what is still running and what is left to do.)",
    ...(tools ? [`모든 턴에 붙는 규칙: ${tools}`] : []),
    '에이전트가 턴을 끝낸 뒤 백그라운드 작업이 끝나 스스로 이어서 일하면, 그 턴도 "에이전트가 이어서 진행"으로 보여요.',
    '처음 이어받는 모델에게는 이 세션의 공용 대화록(최근 대화)이 함께 전달돼요.',
  ];
  try {
    const mjs = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'agents', 'subsession-mcp.mjs'), 'utf8');
    const m = /description:\s*\[([\s\S]*?)\]\.join/.exec(mjs);
    const desc = m ? [...m[1]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]!.replace(/\\'/g, "'")).join(' ') : '';
    lines.push(`ax MCP 도구 propose_subsession: ${desc || '하위 세션을 제안해요(사용자가 승인해야 만들어져요).'}`);
  } catch {
    lines.push('ax MCP 도구 propose_subsession: 하위 세션을 제안해요(사용자가 승인해야 만들어져요).');
  }
  lines.push(
    '기본 멀티모델 자동 오케스트레이션 하네스: 루트 세션은 별도 프로젝트를 연결하지 않아도 기본적으로 자동 오케스트레이션(autoOrchestrate)이 켜져 있어요. 단순 질문·파일 1개 수준의 수정은 직접 처리하고, 복합 기능·리팩터링은 `orchestrate_plan` MCP 도구로 설치된 여러 회사(model family) 모델의 하위 세션에 병렬 위임한 뒤 서로 다른 회사 모델(`role: "review"`)로 교차 검토를 거쳐 통합·보고해요(세션별로 끌 수 있어요).',
  );
  lines.push(
    'ax MCP 도구 orchestrate_plan / worker_status / worker_read / worker_send / consult_agent: 복합 작업을 DAG로 분할해 멀티모델 하위 세션으로 병렬 실행하고, 교차 검토 지적 사항은 `worker_send`로 원래 워커 세션에 돌려 수정·재검증해요.',
  );
  lines.push(
    'ax MCP 도구 browser_qa / browser_show: 웹·프론트엔드 변경 시 `aside` CLI(설치된 경우) 또는 내장 Chromium 헤드리스 `browser_qa`로 렌더링·DOM·스크린샷을 자율 검증하고, 로그인·2FA·캡차·최종 결제처럼 사람이 직접 보거나 입력해야 하는 페이지만 `browser_show`로 앱 브라우저 화면에 띄워요.',
  );
  lines.push(
    'ax MCP 도구 sim_status / sim_boot / sim_screenshot / sim_open_url: iOS·SwiftUI 변경 시 iOS 시뮬레이터를 부팅하고 URL/딥링크를 열며 라이브 스크린샷을 저장해 시각적으로 검증해요.',
  );
  lines.push('권한: 자동 모드에서는 작업 폴더 안의 일상 작업은 바로 허용하고, 되돌리기 어려운 작업·외부로 나가는 작업·비밀 정보·작업 폴더 밖 작업만 사용자에게 물어요.');
  return lines.join('\n\n');
}

export async function collectInstructions(opts: {
  cwd: string;
  vendors: Vendor[];
  home?: string;
  brief?: string;
  repoRoot?: string;
  pathEnv?: string;
  extraDirs?: readonly string[];
  asideBinEnv?: string;
  projectInstructions?: string;
  projectInstructionsLabel?: string;
}): Promise<DevInstructions> {
  const home = opts.home ?? os.homedir();
  const cwd = path.resolve(opts.cwd || home);
  const vendors = [...new Set(opts.vendors)];
  const files: DevInstructionFile[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  const add = async (vendor: DevInstructionFile['vendor'], scope: DevInstructionFile['scope'], label: string, p: string) => {
    const key = `${vendor}:${p}`;
    if (seen.has(key)) return;
    seen.add(key);
    const r = await readText(p);
    if (r && r.content.trim()) {
      files.push({ vendor, scope, label, path: p, content: r.content, ...(r.truncated ? { truncated: true } : {}) });
      return true;
    }
    return false;
  };
  const chain = ancestors(cwd);
  const scopeOf = (dir: string): DevInstructionFile['scope'] => (dir === cwd ? 'project' : 'ancestor');

  if (vendors.includes('claude')) {
    await add('claude', 'user', '사용자 CLAUDE.md', path.join(home, '.claude', 'CLAUDE.md'));
    for (const dir of chain) {
      if (dir === home) continue; // ~/CLAUDE.md is not read by Claude Code; ~/.claude/CLAUDE.md is (above)
      const sc = scopeOf(dir);
      await add('claude', sc, sc === 'project' ? '프로젝트 CLAUDE.md' : '상위 폴더 CLAUDE.md', path.join(dir, 'CLAUDE.md'));
      await add('claude', sc, sc === 'project' ? '프로젝트 CLAUDE.local.md' : '상위 폴더 CLAUDE.local.md', path.join(dir, 'CLAUDE.local.md'));
      await add('claude', sc, sc === 'project' ? '프로젝트 .claude/CLAUDE.md' : '상위 폴더 .claude/CLAUDE.md', path.join(dir, '.claude', 'CLAUDE.md'));
    }
    const memDir = path.join(home, '.claude', 'projects', claudeProjectKey(cwd), 'memory');
    await add('claude', 'memory', '메모리 MEMORY.md', path.join(memDir, 'MEMORY.md'));
    try {
      const names = (await fs.readdir(memDir)).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').sort();
      if (names.length) files.push({ vendor: 'claude', scope: 'memory', label: `메모리 파일 ${names.length}개`, path: memDir, content: names.join('\n') });
    } catch { /* no memory yet */ }
    notes.push('Claude 시스템 프롬프트: 추가로 넘기는 것 없음(--system-prompt / --append-system-prompt 미사용). CLI 기본 프롬프트 그대로예요.');
  }

  if (vendors.includes('codex')) {
    // an override replaces the plain file at the same level
    if (!(await add('codex', 'user', '사용자 AGENTS.override.md', path.join(home, '.codex', 'AGENTS.override.md')))) await add('codex', 'user', '사용자 AGENTS.md', path.join(home, '.codex', 'AGENTS.md'));
    // Codex reads AGENTS.md from the repo root down to the working directory
    const root = opts.repoRoot ? path.resolve(opts.repoRoot) : cwd;
    for (const dir of [...chain].reverse()) {
      if (!(dir === root || dir.startsWith(`${root}${path.sep}`)) && dir !== cwd) continue;
      const sc = scopeOf(dir);
      if (!(await add('codex', sc, sc === 'project' ? '프로젝트 AGENTS.override.md' : '상위 폴더 AGENTS.override.md', path.join(dir, 'AGENTS.override.md')))) {
        await add('codex', sc, sc === 'project' ? '프로젝트 AGENTS.md' : '상위 폴더 AGENTS.md', path.join(dir, 'AGENTS.md'));
      }
    }
    const cfgPath = path.join(home, '.codex', 'config.toml');
    try {
      const toml = await fs.readFile(cfgPath, 'utf8');
      for (const key of ['instructions', 'developer_instructions']) {
        const v = tomlString(toml, key);
        if (v?.trim()) files.push({ vendor: 'codex', scope: 'config', label: `config.toml의 ${key}`, path: cfgPath, content: maskSecrets(v.slice(0, MAX_FILE_CHARS)) });
      }
      const extra = tomlString(toml, 'model_instructions_file') ?? tomlString(toml, 'experimental_instructions_file');
      if (extra?.trim()) {
        const p = path.resolve(path.dirname(cfgPath), extra.replace(/^~(?=\/)/, home));
        if (!/\.(env|json|toml|ya?ml|plist)$/i.test(p)) await add('codex', 'config', '모델 지침 파일(config.toml)', p);
      }
    } catch { /* no config */ }
    notes.push('Codex config.toml은 지침 항목만 보여 줘요(나머지 설정·환경 변수는 표시하지 않아요).');
  }

  if (vendors.includes('agy') || vendors.includes('gemini')) {
    const v = vendors.includes('agy') ? 'agy' : 'gemini';
    await add(v, 'user', '사용자 GEMINI.md', path.join(home, '.gemini', 'GEMINI.md'));
    await add(v, 'user', '사용자 AGENTS.md', path.join(home, '.gemini', 'AGENTS.md'));
    for (const dir of chain) {
      if (dir === home) continue;
      const sc = scopeOf(dir);
      await add(v, sc, sc === 'project' ? '프로젝트 GEMINI.md' : '상위 폴더 GEMINI.md', path.join(dir, 'GEMINI.md'));
      await add(v, sc, sc === 'project' ? '프로젝트 AGENTS.md' : '상위 폴더 AGENTS.md', path.join(dir, 'AGENTS.md'));
    }
  }

  if (vendors.includes('opencode')) {
    await add('opencode', 'user', '사용자 OpenCode AGENTS.md', path.join(home, '.config', 'opencode', 'AGENTS.md'));
    for (const dir of chain) {
      if (dir === home) continue;
      const sc = scopeOf(dir);
      await add('opencode', sc, sc === 'project' ? '프로젝트 AGENTS.md' : '상위 폴더 AGENTS.md', path.join(dir, 'AGENTS.md'));
      await add('opencode', sc, sc === 'project' ? '프로젝트 CLAUDE.md' : '상위 폴더 CLAUDE.md', path.join(dir, 'CLAUDE.md'));
    }
  }

  files.push({
    vendor: 'all',
    scope: 'harness',
    label: 'AX 하네스 지침',
    path: '',
    content: await harnessText({
      ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
      ...(opts.extraDirs !== undefined ? { extraDirs: opts.extraDirs } : {}),
      ...(opts.asideBinEnv !== undefined ? { asideBinEnv: opts.asideBinEnv } : {}),
    }),
  });
  for (const f of (await loadLattePrinciples(cwd, opts.repoRoot)).files) {
    files.push({ vendor: 'all', scope: 'project', label: f.label, path: f.path, content: f.content, ...(f.truncated ? { truncated: true } : {}) });
  }
  if (opts.projectInstructions?.trim()) {
    files.push({ vendor: 'all', scope: 'project', label: opts.projectInstructionsLabel ?? '프로젝트 오케스트레이션 지침', path: '', content: maskSecrets(opts.projectInstructions.trim().slice(0, MAX_FILE_CHARS)) });
  }
  if (opts.brief?.trim()) files.push({ vendor: 'all', scope: 'brief', label: '하위 세션 브리프', path: '', content: maskSecrets(opts.brief.trim().slice(0, MAX_FILE_CHARS)) });
  notes.push('설정·환경 변수·인증 파일은 보여 주지 않고, 토큰과 키처럼 보이는 값은 가려요.');
  return { cwd, files, notes };
}
