/** Dynamic live AI model catalog prober with 10-minute TTL cache and curated fallbacks. */
import { execFile as execFileCb } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isCodexBinInstalled } from '../llm/codex-auth.js';
import { resolveAgyBin } from '../llm/agy.js';
import { ACP_CLI_REGISTRY, ACP_VENDORS, isAcpInstalled, resolveAcpBin } from './agents/acp-registry.js';
import { resolveClaudeBin } from './invocation.js';
import { readCodexConfiguredModel, type AcpVendor, type DevModelOption } from './types.js';

const execFileAsync = promisify(execFileCb);

export const MODEL_CATALOG_TTL_MS = 10 * 60_000;
export const MODEL_CATALOG_NEGATIVE_TTL_MS = 45_000;
export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 6_000;

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const SAFE_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_OPENCODE_MODEL_RE = /^opencode-go\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/;
const OPENCODE_NOISE_RE = /(?:^|[-/])(?:free|contributor|big-pickle|longcat|iceman|beam|subq|flint|muse|step|hy4|mimo|nemotron)(?:$|[-.])/i;
const OPENCODE_NEW_FLAGSHIP_RE = /^(?:gpt-(?:[5-9]|\d{2,})|deepseek-v(?:[3-9]|\d{2,})|kimi-k(?:2\.5|[3-9]|\d{2,})|qwen(?:[4-9]|\d{2,})|glm-(?:5\.[4-9]|[6-9])|grok-(?:4\.[7-9]|[5-9])|minimax-m(?:[4-9]|\d{2,})|gemini-(?:2\.5|[3-9]|\d{2,})|claude-(?:opus|sonnet|haiku)-(?:[4-9]|\d{2,}))/i;

export interface LiveModelSourceStatus { installed: boolean; probed: boolean; count: number; error?: string }

export interface LiveModelCatalogSnapshot {
  updatedAt: string; updatedAtMs: number; userHome: string; codexModel: string | null;
  claudeModels: DevModelOption[]; agyModels: DevModelOption[]; opencodeModels: DevModelOption[];
  installedOptionalAcp: AcpVendor[];
  sources: {
    codex: LiveModelSourceStatus; claude: LiveModelSourceStatus;
    agy: LiveModelSourceStatus; opencode: LiveModelSourceStatus;
    optionalAcp: Partial<Record<AcpVendor, boolean>>;
  };
}

export type ModelProbeExecFile = (
  file: string,
  args: readonly string[],
  opts: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface RefreshLiveModelCatalogOpts {
  userHome?: string; force?: boolean; timeoutMs?: number;
  execFile?: ModelProbeExecFile; env?: NodeJS.ProcessEnv;
}

const CURATED_CLAUDE_MODELS: readonly DevModelOption[] = [
  { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '깊은 설계 · 복잡한 구현 · 정밀 검토' },
  { id: 'claude:sonnet', label: 'Claude Sonnet 5.5', vendor: 'claude', model: 'claude-sonnet-5-5', summary: '빠른 구현 · 리팩터링 · 일반 작업' },
  { id: 'claude:haiku', label: 'Claude Haiku 5.5', vendor: 'claude', model: 'claude-haiku-5-5', summary: '초고속 응답 · 간단한 수정 · 경량 작업' },
];

const CURATED_AGY: readonly [model: string, label: string, summary: string][] = [
  ['gemini-4-neon-high', 'Gemini 4 Neon High (agy)', '교차 검토 · 넓은 맥락 분석 · 구현'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon XHigh (agy)', '최고 수준 추론 · 복잡한 아키텍처 설계'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon Med (agy)', '빠른 분석 · 수정 · 교차 검토'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon High (agy)', '균형 잡힌 고성능 분석 · 구현'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen High (agy)', '경량 고속 · 빠른 반복 작업'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator Neon (agy)', '멀티 에이전트 조율 · 오케스트레이션'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 High (agy)', 'agy 경유 Claude Opus 5.5 고성능 실행'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 High (agy)', 'agy 경유 Claude Sonnet 5.5 빠른 구현'],
];

const AGY_SKIP_VARIANTS = new Set<string>([
  'gemini-4-neon-low', 'gemini-4-carbon-low', 'gemini-4-carbon-medium',
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator', 'claude-opus-5-5-low', 'claude-opus-5-5-medium',
  'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium',
]);

const DEFAULT_CURATED_AGY_MODELS: readonly DevModelOption[] = CURATED_AGY.map(([model, label, summary]) => ({
  id: `agy:${model}`, label, vendor: 'agy', model, summary,
}));

const CURATED_OPENCODE: readonly [model: string, label: string, summary: string][] = [
  ['opencode-go/gpt-6-luna', 'OpenCode · GPT-6 Luna', 'OpenCode 구독 · OpenAI GPT-6 Luna 플래그십 코딩·설계'],
  ['opencode-go/deepseek-v4.1-flash', 'OpenCode · DeepSeek V4.1 Flash', 'OpenCode 구독 · DeepSeek 최신 · 파일을 직접 읽고 고치는 코딩·전수 검토'],
  ['opencode-go/deepseek-v4-pro', 'OpenCode · DeepSeek V4 Pro', 'OpenCode 구독 · DeepSeek V4 Pro 고성능 추론·교차 검토'],
  ['opencode-go/kimi-k3.1-pro', 'OpenCode · Kimi K3.1 Pro', 'OpenCode 구독 · Moonshot Kimi K3.1 Pro 코딩·교차 검토'],
  ['opencode-go/qwen4-max', 'OpenCode · Qwen 4 Max', 'OpenCode 구독 · Alibaba Qwen 4 Max 플래그십 코딩·분석'],
  ['opencode-go/glm-5.4', 'OpenCode · GLM 5.4', 'OpenCode 구독 · Zhipu GLM 5.4 최신 코딩·추론'],
  ['opencode-go/grok-4.7', 'OpenCode · Grok 4.7', 'OpenCode 구독 · xAI Grok 4.7 코딩·교차 검토'],
  ['opencode-go/minimax-m4', 'OpenCode · MiniMax M4', 'OpenCode 구독 · MiniMax M4 고속 코딩·리팩터링'],
  ['opencode-go/claude-haiku-5-5', 'OpenCode · Claude Haiku 5.5', 'OpenCode 구독 · Anthropic Claude Haiku 5.5 초고속 실행'],
];

const DEFAULT_CURATED_OPENCODE_MODELS: readonly DevModelOption[] = CURATED_OPENCODE.map(([model, label, summary]) => ({
  id: `opencode:${model}`, label, vendor: 'opencode', model, summary,
}));

const BRAND_TOKENS: Readonly<Record<string, string>> = {
  gpt: 'GPT', glm: 'GLM', deepseek: 'DeepSeek', kimi: 'Kimi', qwen: 'Qwen', grok: 'Grok',
  minimax: 'MiniMax', claude: 'Claude', gemini: 'Gemini', codex: 'Codex', xhigh: 'XHigh',
  vl: 'VL', ai: 'AI', pro: 'Pro', max: 'Max', flash: 'Flash', fast: 'Fast', high: 'High',
  medium: 'Medium', low: 'Low', med: 'Med', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku',
  neon: 'Neon', carbon: 'Carbon', hydrogen: 'Hydrogen', argon: 'Argon', astra: 'Astra',
  luna: 'Luna', mini: 'Mini', nano: 'Nano', ultra: 'Ultra', turbo: 'Turbo', lite: 'Lite',
  plus: 'Plus', orchestrator: 'Orchestrator',
};

function formatToken(token: string): string {
  const known = BRAND_TOKENS[token.toLowerCase()];
  if (known) return known;
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  return `${token[0]!.toUpperCase()}${token.slice(1)}`;
}

const formatParts = (s: string): string => s.split(/[-_]+/).filter(Boolean).map(formatToken).join(' ');

export function formatModelDisplayName(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  if (!trimmed) return '';
  const slug = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  if (!slug) return trimmed;

  const claude = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-(low|medium|high|xhigh|max))?$/i.exec(slug);
  if (claude) {
    const effort = claude[4] ? ` (${formatToken(claude[4])})` : '';
    return `Claude ${formatToken(claude[1]!)} ${claude[2]}.${claude[3]}${effort}`;
  }
  if (/^gemini-pro-orchestrator-neon$/i.test(slug)) return 'Orchestrator (Neon)';
  if (/^gemini-pro-orchestrator$/i.test(slug)) return 'Orchestrator (Carbon)';

  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${formatParts(gpt[2])}` : ''}`;

  const qwen = /^qwen(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (qwen) return `Qwen ${qwen[1]}${qwen[2] ? ` ${formatParts(qwen[2])}` : ''}`;

  return formatParts(slug);
}

const stripAnsi = (raw: string): string => raw.replace(ANSI_RE, '');

export function parseAgyModelsOutput(stdout: string): DevModelOption[] {
  const discovered = new Map<string, string>();
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    let id = '';
    let label = '';
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})\s{2,}(.+)$/.exec(line);
      if (m) { id = m[1]!.trim(); label = m[2]!.trim(); }
    }
    if (id && SAFE_MODEL_SLUG_RE.test(id) && !discovered.has(id)) {
      discovered.set(id, label || formatModelDisplayName(id));
    }
  }
  if (discovered.size === 0) return [];

  const out: DevModelOption[] = [];
  const seen = new Set<string>();
  for (const [model, label, summary] of CURATED_AGY) {
    if (!discovered.has(model)) continue;
    seen.add(model);
    out.push({ id: `agy:${model}`, label, vendor: 'agy', model, summary });
  }

  const hasHigherTier = (id: string): boolean => {
    const base = id.replace(/-(low|medium)$/i, '');
    return base !== id && (discovered.has(`${base}-high`) || discovered.has(`${base}-xhigh`));
  };

  for (const [model, rawLabel] of discovered) {
    if (seen.has(model) || AGY_SKIP_VARIANTS.has(model)) continue;
    if (!/^(?:gemini-(?:2\.5|[3-9]|\d{2,})|gemini-pro-orchestrator|claude-)/i.test(model)) continue;
    if (/-low$/i.test(model) && hasHigherTier(model)) continue;
    seen.add(model);
    out.push({
      id: `agy:${model}`,
      label: rawLabel.endsWith('(agy)') ? rawLabel : `${rawLabel} (agy)`,
      vendor: 'agy',
      model,
      summary: /^claude-/i.test(model) ? 'agy 경유 Claude 최신 모델 실행' : 'Antigravity 최신 모델 · 코딩 · 교차 검토',
    });
  }
  return out;
}

export function parseOpenCodeModelsOutput(stdout: string): DevModelOption[] {
  const discovered = new Map<string, string>();
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const token = rawLine.trim().split(/\s+/)[0] ?? '';
    const m = SAFE_OPENCODE_MODEL_RE.exec(token);
    if (!m) continue;
    const full = `opencode-go/${m[1]!}`;
    if (!discovered.has(full)) discovered.set(full, m[1]!);
  }
  if (discovered.size === 0) return [];

  const out: DevModelOption[] = [];
  const seen = new Set<string>();
  for (const [model, label, summary] of CURATED_OPENCODE) {
    if (!discovered.has(model)) continue;
    seen.add(model);
    out.push({ id: `opencode:${model}`, label, vendor: 'opencode', model, summary });
  }
  for (const [full, slug] of discovered) {
    if (seen.has(full) || OPENCODE_NOISE_RE.test(slug) || /-fast$/i.test(slug) || !OPENCODE_NEW_FLAGSHIP_RE.test(slug)) continue;
    seen.add(full);
    const display = formatModelDisplayName(slug);
    out.push({
      id: `opencode:${full}`,
      label: `OpenCode · ${display}`,
      vendor: 'opencode',
      model: full,
      summary: `OpenCode 구독 · ${display} 최신 코딩 에이전트`,
    });
  }
  return out;
}

function isExecutableFile(p: string): boolean {
  try { fsSync.accessSync(p, fsSync.constants.X_OK); return fsSync.statSync(p).isFile(); } catch { return false; }
}

export function isCommandAvailable(binOrCmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!binOrCmd) return false;
  if (binOrCmd.includes('/') || binOrCmd.includes(path.sep)) return isExecutableFile(binOrCmd);
  return (env.PATH ?? '').split(path.delimiter).some((dir) => Boolean(dir) && isExecutableFile(path.join(dir, binOrCmd)));
}

function detectInstalledOptionalAcp(userHome: string, env: NodeJS.ProcessEnv): AcpVendor[] {
  return ACP_VENDORS.filter(
    (v) => v !== 'agy' && (isAcpInstalled(v, userHome) || isCommandAvailable(ACP_CLI_REGISTRY[v].command, env)),
  );
}

const defaultExecFile: ModelProbeExecFile = async (file, args, opts) => {
  const res = await execFileAsync(file, [...args], { ...opts, encoding: 'utf8' });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

let liveSnapshot: LiveModelCatalogSnapshot | null = null;
let inflightRefresh: Promise<LiveModelCatalogSnapshot> | null = null;
let inflightUserHome: string | null = null;

export const getLiveModelCatalog = (): LiveModelCatalogSnapshot | null => liveSnapshot;

export function resetLiveModelCatalog(): void {
  liveSnapshot = null;
  inflightRefresh = null;
  inflightUserHome = null;
}

async function probeCliModels(opts: {
  installed: boolean;
  bin: string;
  maxBuffer: number;
  timeout: number;
  env: NodeJS.ProcessEnv;
  runExec: ModelProbeExecFile;
  parse: (stdout: string) => DevModelOption[];
  fallback: readonly DevModelOption[];
  uninstalledModels: readonly DevModelOption[];
}): Promise<{ models: DevModelOption[]; status: LiveModelSourceStatus }> {
  const clone = (list: readonly DevModelOption[]) => list.map((m) => ({ ...m }));
  if (!opts.installed) {
    return { models: clone(opts.uninstalledModels), status: { installed: false, probed: false, count: 0 } };
  }
  try {
    const { stdout } = await opts.runExec(opts.bin, ['models'], {
      timeout: opts.timeout, env: opts.env, maxBuffer: opts.maxBuffer,
    });
    const parsed = opts.parse(stdout);
    if (parsed.length > 0) return { models: parsed, status: { installed: true, probed: true, count: parsed.length } };
    return {
      models: clone(opts.fallback),
      status: { installed: true, probed: true, count: opts.fallback.length, error: 'empty_output' },
    };
  } catch (err) {
    return {
      models: clone(opts.fallback),
      status: {
        installed: true, probed: false, count: opts.fallback.length,
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export async function refreshLiveModelCatalog(
  opts: RefreshLiveModelCatalogOpts = {},
): Promise<LiveModelCatalogSnapshot> {
  const userHome = opts.userHome ?? os.homedir();
  const timeout = Math.max(250, Math.min(opts.timeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS, 15_000));
  const env = opts.env ?? process.env;
  const customExec = Boolean(opts.execFile);

  const hasProbeFailure = (s: LiveModelCatalogSnapshot): boolean =>
    (s.sources.agy.installed && (!s.sources.agy.probed || Boolean(s.sources.agy.error)))
    || (s.sources.opencode.installed && (!s.sources.opencode.probed || Boolean(s.sources.opencode.error)));

  if (!opts.force && !customExec && liveSnapshot && liveSnapshot.userHome === userHome) {
    const ttl = hasProbeFailure(liveSnapshot) ? MODEL_CATALOG_NEGATIVE_TTL_MS : MODEL_CATALOG_TTL_MS;
    if (Date.now() - liveSnapshot.updatedAtMs < ttl) return liveSnapshot;
  }
  if (!opts.force && !customExec && inflightRefresh && inflightUserHome === userHome) return inflightRefresh;

  const runExec: ModelProbeExecFile = opts.execFile ?? defaultExecFile;
  const probeEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' };

  const task = (async (): Promise<LiveModelCatalogSnapshot> => {
    const codexModel = readCodexConfiguredModel(userHome, env);
    const codexInstalled = isCodexBinInstalled(userHome) || isCommandAvailable('codex', env);
    const claudeInstalled = isCommandAvailable(resolveClaudeBin(), env) || isCommandAvailable('claude', env);
    const claudeModels = CURATED_CLAUDE_MODELS.map((m) => ({ ...m }));
    const installedOptionalAcp = detectInstalledOptionalAcp(userHome, env);
    const optionalAcp: Partial<Record<AcpVendor, boolean>> = {};
    for (const v of ACP_VENDORS) if (v !== 'agy') optionalAcp[v] = installedOptionalAcp.includes(v);

    const agyBin = resolveAgyBin({ env: { ...env, HOME: userHome } });
    const agyInstalled = customExec || isCommandAvailable(agyBin, env) || isCommandAvailable('agy', env);
    const opencodeBin = resolveAcpBin('opencode', userHome);
    const opencodeInstalled = customExec || installedOptionalAcp.includes('opencode') || isCommandAvailable(opencodeBin, env);

    const [agyRes, opencodeRes] = await Promise.all([
      probeCliModels({
        installed: agyInstalled, bin: agyBin, maxBuffer: 512 * 1024, timeout, env: probeEnv, runExec,
        parse: parseAgyModelsOutput, fallback: DEFAULT_CURATED_AGY_MODELS, uninstalledModels: DEFAULT_CURATED_AGY_MODELS,
      }),
      probeCliModels({
        installed: opencodeInstalled, bin: opencodeBin, maxBuffer: 1024 * 1024, timeout, env: probeEnv, runExec,
        parse: parseOpenCodeModelsOutput, fallback: DEFAULT_CURATED_OPENCODE_MODELS, uninstalledModels: [],
      }),
    ]);

    const nowMs = Date.now();
    const snapshot: LiveModelCatalogSnapshot = {
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs,
      userHome,
      codexModel,
      claudeModels,
      agyModels: agyRes.models,
      opencodeModels: opencodeRes.models,
      installedOptionalAcp,
      sources: {
        codex: { installed: codexInstalled, probed: true, count: codexModel || codexInstalled ? 1 : 0 },
        claude: { installed: claudeInstalled, probed: true, count: claudeInstalled ? claudeModels.length : 0 },
        agy: agyRes.status,
        opencode: opencodeRes.status,
        optionalAcp,
      },
    };
    liveSnapshot = snapshot;
    return snapshot;
  })();

  if (!customExec) { inflightRefresh = task; inflightUserHome = userHome; }
  try {
    return await task;
  } finally {
    if (inflightRefresh === task) { inflightRefresh = null; inflightUserHome = null; }
  }
}
