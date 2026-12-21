/**
 * Dynamic live AI model catalog prober for AX Dev Studio.
 *
 * Safely probes installed local coding CLIs (`codex`, `claude`, `agy`, `opencode`, and optional ACP CLIs)
 * with a 10-minute TTL cache and short per-CLI timeouts, falling back gracefully to curated latest defaults
 * whenever a CLI is missing, offline, or slow.
 */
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
/** Short negative cache TTL when a CLI model probe fails so transient outages retry promptly. */
export const MODEL_CATALOG_NEGATIVE_TTL_MS = 45_000;
export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 6_000;

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const SAFE_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_OPENCODE_MODEL_RE = /^opencode-go\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/;

export interface LiveModelSourceStatus {
  installed: boolean;
  probed: boolean;
  count: number;
  error?: string;
}

export interface LiveModelCatalogSnapshot {
  updatedAt: string;
  updatedAtMs: number;
  userHome: string;
  codexModel: string | null;
  claudeModels: DevModelOption[];
  agyModels: DevModelOption[];
  opencodeModels: DevModelOption[];
  installedOptionalAcp: AcpVendor[];
  sources: {
    codex: LiveModelSourceStatus;
    claude: LiveModelSourceStatus;
    agy: LiveModelSourceStatus;
    opencode: LiveModelSourceStatus;
    optionalAcp: Partial<Record<AcpVendor, boolean>>;
  };
}

export type ModelProbeExecFile = (
  file: string,
  args: readonly string[],
  opts: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface RefreshLiveModelCatalogOpts {
  userHome?: string;
  /** Bypass the 10-minute TTL cache and force a fresh probe. */
  force?: boolean;
  /** Per-CLI timeout in milliseconds (default: 3000ms). */
  timeoutMs?: number;
  /** Optional custom `execFile` implementation (primarily for tests). */
  execFile?: ModelProbeExecFile;
  /** Optional environment overrides (primarily for tests). */
  env?: NodeJS.ProcessEnv;
}

const CURATED_CLAUDE_MODELS: readonly DevModelOption[] = [
  { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '깊은 설계 · 복잡한 구현 · 정밀 검토' },
  { id: 'claude:sonnet', label: 'Claude Sonnet 5.5', vendor: 'claude', model: 'claude-sonnet-5-5', summary: '빠른 구현 · 리팩터링 · 일반 작업' },
  { id: 'claude:haiku', label: 'Claude Haiku 5.5', vendor: 'claude', model: 'claude-haiku-5-5', summary: '초고속 응답 · 간단한 수정 · 경량 작업' },
];

interface CuratedMeta {
  label: string;
  summary: string;
}

/** Priority-ordered curated Antigravity (`agy`) models. */
const CURATED_AGY_ORDER: readonly string[] = [
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-neon-medium',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-high',
  'gemini-pro-orchestrator-neon',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-high',
];

const CURATED_AGY_META: Readonly<Record<string, CuratedMeta>> = {
  'gemini-4-neon-high': { label: 'Gemini 4 Neon High (agy)', summary: '교차 검토 · 넓은 맥락 분석 · 구현' },
  'gemini-4-neon-xhigh': { label: 'Gemini 4 Neon XHigh (agy)', summary: '최고 수준 추론 · 복잡한 아키텍처 설계' },
  'gemini-4-neon-medium': { label: 'Gemini 4 Neon Med (agy)', summary: '빠른 분석 · 수정 · 교차 검토' },
  'gemini-4-carbon-high': { label: 'Gemini 4 Carbon High (agy)', summary: '균형 잡힌 고성능 분석 · 구현' },
  'gemini-4-hydrogen-high': { label: 'Gemini 4 Hydrogen High (agy)', summary: '경량 고속 · 빠른 반복 작업' },
  'gemini-pro-orchestrator-neon': { label: 'Orchestrator Neon (agy)', summary: '멀티 에이전트 조율 · 오케스트레이션' },
  'claude-opus-5-5-high': { label: 'Claude Opus 5.5 High (agy)', summary: 'agy 경유 Claude Opus 5.5 고성능 실행' },
  'claude-sonnet-5-5-high': { label: 'Claude Sonnet 5.5 High (agy)', summary: 'agy 경유 Claude Sonnet 5.5 빠른 구현' },
};

/** Lower-effort or redundant variants of curated `agy` families that are omitted from the picker. */
const AGY_SKIP_VARIANTS = new Set<string>([
  'gemini-4-neon-low',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
]);

const DEFAULT_CURATED_AGY_MODELS: readonly DevModelOption[] = CURATED_AGY_ORDER.map((model) => ({
  id: `agy:${model}`,
  label: CURATED_AGY_META[model]!.label,
  vendor: 'agy',
  model,
  summary: CURATED_AGY_META[model]!.summary,
}));

/** Priority-ordered curated OpenCode Go flagship models. */
const CURATED_OPENCODE_ORDER: readonly string[] = [
  'opencode-go/gpt-6-luna',
  'opencode-go/deepseek-v4.1-flash',
  'opencode-go/deepseek-v4-pro',
  'opencode-go/kimi-k3.1-pro',
  'opencode-go/qwen4-max',
  'opencode-go/glm-5.4',
  'opencode-go/grok-4.7',
  'opencode-go/minimax-m4',
  'opencode-go/claude-haiku-5-5',
];

const CURATED_OPENCODE_META: Readonly<Record<string, CuratedMeta>> = {
  'opencode-go/gpt-6-luna': {
    label: 'OpenCode · GPT-6 Luna',
    summary: 'OpenCode 구독 · OpenAI GPT-6 Luna 플래그십 코딩·설계',
  },
  'opencode-go/deepseek-v4.1-flash': {
    label: 'OpenCode · DeepSeek V4.1 Flash',
    summary: 'OpenCode 구독 · DeepSeek 최신 · 파일을 직접 읽고 고치는 코딩·전수 검토',
  },
  'opencode-go/deepseek-v4-pro': {
    label: 'OpenCode · DeepSeek V4 Pro',
    summary: 'OpenCode 구독 · DeepSeek V4 Pro 고성능 추론·교차 검토',
  },
  'opencode-go/kimi-k3.1-pro': {
    label: 'OpenCode · Kimi K3.1 Pro',
    summary: 'OpenCode 구독 · Moonshot Kimi K3.1 Pro 코딩·교차 검토',
  },
  'opencode-go/qwen4-max': {
    label: 'OpenCode · Qwen 4 Max',
    summary: 'OpenCode 구독 · Alibaba Qwen 4 Max 플래그십 코딩·분석',
  },
  'opencode-go/glm-5.4': {
    label: 'OpenCode · GLM 5.4',
    summary: 'OpenCode 구독 · Zhipu GLM 5.4 최신 코딩·추론',
  },
  'opencode-go/grok-4.7': {
    label: 'OpenCode · Grok 4.7',
    summary: 'OpenCode 구독 · xAI Grok 4.7 코딩·교차 검토',
  },
  'opencode-go/minimax-m4': {
    label: 'OpenCode · MiniMax M4',
    summary: 'OpenCode 구독 · MiniMax M4 고속 코딩·리팩터링',
  },
  'opencode-go/claude-haiku-5-5': {
    label: 'OpenCode · Claude Haiku 5.5',
    summary: 'OpenCode 구독 · Anthropic Claude Haiku 5.5 초고속 실행',
  },
};

const DEFAULT_CURATED_OPENCODE_MODELS: readonly DevModelOption[] = CURATED_OPENCODE_ORDER.map((model) => ({
  id: `opencode:${model}`,
  label: CURATED_OPENCODE_META[model]!.label,
  vendor: 'opencode',
  model,
  summary: CURATED_OPENCODE_META[model]!.summary,
}));

const BRAND_TOKENS: Readonly<Record<string, string>> = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  qwen: 'Qwen',
  grok: 'Grok',
  minimax: 'MiniMax',
  claude: 'Claude',
  gemini: 'Gemini',
  codex: 'Codex',
  xhigh: 'XHigh',
  vl: 'VL',
  ai: 'AI',
  pro: 'Pro',
  max: 'Max',
  flash: 'Flash',
  fast: 'Fast',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  med: 'Med',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  neon: 'Neon',
  carbon: 'Carbon',
  hydrogen: 'Hydrogen',
  argon: 'Argon',
  astra: 'Astra',
  luna: 'Luna',
  mini: 'Mini',
  nano: 'Nano',
  ultra: 'Ultra',
  turbo: 'Turbo',
  lite: 'Lite',
  plus: 'Plus',
  orchestrator: 'Orchestrator',
};

function formatToken(token: string): string {
  const lower = token.toLowerCase();
  const known = BRAND_TOKENS[lower];
  if (known) return known;
  // Version tokens like v4.1, k3.1, m4, o3 -> uppercase leading letter
  if (/^[a-z]\d+(?:\.\d+)*$/i.test(token)) {
    return `${token[0]!.toUpperCase()}${token.slice(1)}`;
  }
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  return `${token[0]!.toUpperCase()}${token.slice(1)}`;
}

/**
 * Formats a raw model identifier into a clean human-readable display name.
 * Examples:
 * - `gpt-6-astra` -> `GPT-6 Astra`
 * - `opencode-go/gpt-6-luna` -> `GPT-6 Luna`
 * - `opencode-go/qwen4-max` -> `Qwen 4 Max`
 * - `opencode-go/deepseek-v4.1-flash` -> `DeepSeek V4.1 Flash`
 * - `claude-haiku-5-5` -> `Claude Haiku 5.5`
 */
export function formatModelDisplayName(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  if (!trimmed) return '';
  const slug = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  if (!slug) return trimmed;

  // Claude family: claude-opus-5-5, claude-sonnet-5-5-high, claude-haiku-5-5
  const claudeMatch = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-(low|medium|high|xhigh|max))?$/i.exec(slug);
  if (claudeMatch) {
    const tier = formatToken(claudeMatch[1]!);
    const ver = `${claudeMatch[2]}.${claudeMatch[3]}`;
    const effort = claudeMatch[4] ? ` (${formatToken(claudeMatch[4])})` : '';
    return `Claude ${tier} ${ver}${effort}`;
  }

  // Orchestrator models: gemini-pro-orchestrator-neon
  if (/^gemini-pro-orchestrator-neon$/i.test(slug)) return 'Orchestrator (Neon)';
  if (/^gemini-pro-orchestrator$/i.test(slug)) return 'Orchestrator (Carbon)';

  // GPT family: gpt-6-astra -> GPT-6 Astra, gpt-5.6-luna -> GPT-5.6 Luna
  const gptMatch = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (gptMatch) {
    const rest = gptMatch[2]
      ? ` ${gptMatch[2].split(/[-_]+/).filter(Boolean).map(formatToken).join(' ')}`
      : '';
    return `GPT-${gptMatch[1]}${rest}`;
  }

  // Qwen compact family: qwen4-max -> Qwen 4 Max, qwen3.8-flash -> Qwen 3.8 Flash
  const qwenMatch = /^qwen(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (qwenMatch) {
    const rest = qwenMatch[2]
      ? ` ${qwenMatch[2].split(/[-_]+/).filter(Boolean).map(formatToken).join(' ')}`
      : '';
    return `Qwen ${qwenMatch[1]}${rest}`;
  }

  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map(formatToken)
    .join(' ');
}

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_RE, '');
}

/**
 * Parses `agy models` stdout (`<id>\t<label>` lines) and returns curated + newly released latest models.
 */
export function parseAgyModelsOutput(stdout: string): DevModelOption[] {
  const discovered = new Map<string, string>();
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let id = '';
    let label = '';
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})\s{2,}(.+)$/.exec(line);
      if (m) {
        id = m[1]!.trim();
        label = m[2]!.trim();
      }
    }
    if (!id || !SAFE_MODEL_SLUG_RE.test(id)) continue;
    if (!discovered.has(id)) discovered.set(id, label || formatModelDisplayName(id));
  }

  if (discovered.size === 0) return [];

  const out: DevModelOption[] = [];
  const seen = new Set<string>();

  // 1. Curated priority models that actually exist in `agy models`
  for (const model of CURATED_AGY_ORDER) {
    if (!discovered.has(model)) continue;
    const meta = CURATED_AGY_META[model]!;
    seen.add(model);
    out.push({
      id: `agy:${model}`,
      label: meta.label,
      vendor: 'agy',
      model,
      summary: meta.summary,
    });
  }

  // 2. Any newly released `gemini-4+` / `claude-*` models returned by `agy models`
  const hasHigherTier = (modelId: string): boolean => {
    const base = modelId.replace(/-(low|medium)$/i, '');
    if (base === modelId) return false;
    return discovered.has(`${base}-high`) || discovered.has(`${base}-xhigh`);
  };

  for (const [model, rawLabel] of discovered) {
    if (seen.has(model) || AGY_SKIP_VARIANTS.has(model)) continue;
    const isLatestFamily = /^(?:gemini-(?:2\.5|[3-9]|\d{2,})|gemini-pro-orchestrator|claude-)/i.test(model);
    if (!isLatestFamily) continue;
    // Skip redundant `-low` variants when a higher tier of the same model family exists
    if (/-low$/i.test(model) && hasHigherTier(model)) continue;

    seen.add(model);
    const cleanLabel = rawLabel.endsWith('(agy)') ? rawLabel : `${rawLabel} (agy)`;
    const summary = /^claude-/i.test(model)
      ? 'agy 경유 Claude 최신 모델 실행'
      : 'Antigravity 최신 모델 · 코딩 · 교차 검토';
    out.push({
      id: `agy:${model}`,
      label: cleanLabel,
      vendor: 'agy',
      model,
      summary,
    });
  }

  return out;
}

const OPENCODE_NOISE_RE = /(?:^|[-/])(?:free|contributor|big-pickle|longcat|iceman|beam|subq|flint|muse|step|hy4|mimo|nemotron)(?:$|[-.])/i;
const OPENCODE_NEW_FLAGSHIP_RE = /^(?:gpt-(?:[5-9]|\d{2,})|deepseek-v(?:[3-9]|\d{2,})|kimi-k(?:2\.5|[3-9]|\d{2,})|qwen(?:[4-9]|\d{2,})|glm-(?:5\.[4-9]|[6-9])|grok-(?:4\.[7-9]|[5-9])|minimax-m(?:[4-9]|\d{2,})|gemini-(?:2\.5|[3-9]|\d{2,})|claude-(?:opus|sonnet|haiku)-(?:[4-9]|\d{2,}))/i;

/**
 * Parses `opencode models` stdout and returns prioritized live `opencode-go/*` flagship models
 * with human-readable labels and Korean summaries.
 */
export function parseOpenCodeModelsOutput(stdout: string): DevModelOption[] {
  const discovered = new Map<string, string>(); // full `opencode-go/<slug>` -> slug
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Take first whitespace-delimited token in case CLI adds trailing metadata
    const token = line.split(/\s+/)[0] ?? '';
    const m = SAFE_OPENCODE_MODEL_RE.exec(token);
    if (!m) continue;
    const full = `opencode-go/${m[1]!}`;
    if (!discovered.has(full)) discovered.set(full, m[1]!);
  }

  if (discovered.size === 0) return [];

  const out: DevModelOption[] = [];
  const seen = new Set<string>();

  // 1. Curated flagship models in priority order
  for (const full of CURATED_OPENCODE_ORDER) {
    if (!discovered.has(full)) continue;
    const meta = CURATED_OPENCODE_META[full]!;
    seen.add(full);
    out.push({
      id: `opencode:${full}`,
      label: meta.label,
      vendor: 'opencode',
      model: full,
      summary: meta.summary,
    });
  }

  // 2. Any newly released flagship `opencode-go/*` models
  for (const [full, slug] of discovered) {
    if (seen.has(full)) continue;
    if (OPENCODE_NOISE_RE.test(slug) || /-fast$/i.test(slug)) continue;
    if (!OPENCODE_NEW_FLAGSHIP_RE.test(slug)) continue;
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
  try {
    fsSync.accessSync(p, fsSync.constants.X_OK);
    return fsSync.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Checks whether a binary path or bare command name exists and is executable on PATH. */
export function isCommandAvailable(binOrCmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!binOrCmd) return false;
  if (binOrCmd.includes('/') || binOrCmd.includes(path.sep)) {
    return isExecutableFile(binOrCmd);
  }
  const pathVar = env.PATH ?? '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, binOrCmd))) return true;
  }
  return false;
}

function detectInstalledOptionalAcp(userHome: string, env: NodeJS.ProcessEnv): AcpVendor[] {
  const installed: AcpVendor[] = [];
  for (const vendor of ACP_VENDORS) {
    if (vendor === 'agy') continue;
    const spec = ACP_CLI_REGISTRY[vendor];
    if (isAcpInstalled(vendor, userHome) || isCommandAvailable(spec.command, env)) {
      installed.push(vendor);
    }
  }
  return installed;
}

async function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], {
    timeout: opts.timeout,
    env: opts.env,
    maxBuffer: opts.maxBuffer,
    encoding: 'utf8',
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

let liveSnapshot: LiveModelCatalogSnapshot | null = null;
let inflightRefresh: Promise<LiveModelCatalogSnapshot> | null = null;
let inflightUserHome: string | null = null;

/** Synchronous getter for the latest cached live model catalog snapshot (null before first probe). */
export function getLiveModelCatalog(): LiveModelCatalogSnapshot | null {
  return liveSnapshot;
}

/** Clears the in-memory live model catalog snapshot (for tests). */
export function resetLiveModelCatalog(): void {
  liveSnapshot = null;
  inflightRefresh = null;
  inflightUserHome = null;
}

/**
 * Probes local AI CLIs in parallel with short timeouts and updates the cached live model catalog.
 * Safe and non-throwing: falls back gracefully to curated defaults when a CLI is absent or times out.
 */
export async function refreshLiveModelCatalog(
  opts: RefreshLiveModelCatalogOpts = {},
): Promise<LiveModelCatalogSnapshot> {
  const userHome = opts.userHome ?? os.homedir();
  const timeoutMs = Math.max(250, Math.min(opts.timeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS, 15_000));
  const env = opts.env ?? process.env;
  const customExec = Boolean(opts.execFile);

  const hasProbeFailure = (snap: LiveModelCatalogSnapshot): boolean =>
    (snap.sources.agy.installed && (!snap.sources.agy.probed || Boolean(snap.sources.agy.error)))
    || (snap.sources.opencode.installed && (!snap.sources.opencode.probed || Boolean(snap.sources.opencode.error)));

  if (
    !opts.force &&
    !customExec &&
    liveSnapshot &&
    liveSnapshot.userHome === userHome
  ) {
    const ttl = hasProbeFailure(liveSnapshot) ? MODEL_CATALOG_NEGATIVE_TTL_MS : MODEL_CATALOG_TTL_MS;
    if (Date.now() - liveSnapshot.updatedAtMs < ttl) {
      return liveSnapshot;
    }
  }

  if (!opts.force && !customExec && inflightRefresh && inflightUserHome === userHome) {
    return inflightRefresh;
  }

  const runExec: ModelProbeExecFile = opts.execFile ?? defaultExecFile;
  const probeEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' };

  const task = (async (): Promise<LiveModelCatalogSnapshot> => {
    // 1. Codex: freshly read ~/.codex/config.toml (never stuck on stale boot cache)
    const codexModel = readCodexConfiguredModel(userHome, env);
    const codexInstalled = isCodexBinInstalled(userHome) || isCommandAvailable('codex', env);
    const codexStatus: LiveModelSourceStatus = {
      installed: codexInstalled,
      probed: true,
      count: codexModel || codexInstalled ? 1 : 0,
    };

    // 2. Claude: detect installed CLI and expose curated Claude 5.5 family
    const claudeBin = resolveClaudeBin();
    const claudeInstalled = isCommandAvailable(claudeBin, env) || isCommandAvailable('claude', env);
    const claudeModels: DevModelOption[] = CURATED_CLAUDE_MODELS.map((m) => ({ ...m }));
    const claudeStatus: LiveModelSourceStatus = {
      installed: claudeInstalled,
      probed: true,
      count: claudeInstalled ? claudeModels.length : 0,
    };

    // 3. Optional ACP CLIs on PATH / standard install locations
    const installedOptionalAcp = detectInstalledOptionalAcp(userHome, env);
    const optionalAcpMap: Partial<Record<AcpVendor, boolean>> = {};
    for (const v of ACP_VENDORS) {
      if (v === 'agy') continue;
      optionalAcpMap[v] = installedOptionalAcp.includes(v);
    }

    // 4. Probe `agy models` and `opencode models` in parallel
    const agyBin = resolveAgyBin({ env: { ...env, HOME: userHome } });
    const agyInstalled = customExec || isCommandAvailable(agyBin, env) || isCommandAvailable('agy', env);

    const opencodeBin = resolveAcpBin('opencode', userHome);
    const opencodeInstalled = customExec || installedOptionalAcp.includes('opencode') || isCommandAvailable(opencodeBin, env);

    const [agyResult, opencodeResult] = await Promise.all([
      (async (): Promise<{ models: DevModelOption[]; status: LiveModelSourceStatus }> => {
        if (!agyInstalled) {
          return {
            models: DEFAULT_CURATED_AGY_MODELS.map((m) => ({ ...m })),
            status: { installed: false, probed: false, count: 0 },
          };
        }
        try {
          const { stdout } = await runExec(agyBin, ['models'], {
            timeout: timeoutMs,
            env: probeEnv,
            maxBuffer: 512 * 1024,
          });
          const parsed = parseAgyModelsOutput(stdout);
          if (parsed.length > 0) {
            return {
              models: parsed,
              status: { installed: true, probed: true, count: parsed.length },
            };
          }
          return {
            models: DEFAULT_CURATED_AGY_MODELS.map((m) => ({ ...m })),
            status: { installed: true, probed: true, count: DEFAULT_CURATED_AGY_MODELS.length, error: 'empty_output' },
          };
        } catch (err) {
          return {
            models: DEFAULT_CURATED_AGY_MODELS.map((m) => ({ ...m })),
            status: {
              installed: true,
              probed: false,
              count: DEFAULT_CURATED_AGY_MODELS.length,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      })(),
      (async (): Promise<{ models: DevModelOption[]; status: LiveModelSourceStatus }> => {
        if (!opencodeInstalled) {
          return {
            models: [],
            status: { installed: false, probed: false, count: 0 },
          };
        }
        try {
          const { stdout } = await runExec(opencodeBin, ['models'], {
            timeout: timeoutMs,
            env: probeEnv,
            maxBuffer: 1024 * 1024,
          });
          const parsed = parseOpenCodeModelsOutput(stdout);
          if (parsed.length > 0) {
            return {
              models: parsed,
              status: { installed: true, probed: true, count: parsed.length },
            };
          }
          return {
            models: DEFAULT_CURATED_OPENCODE_MODELS.map((m) => ({ ...m })),
            status: { installed: true, probed: true, count: DEFAULT_CURATED_OPENCODE_MODELS.length, error: 'empty_output' },
          };
        } catch (err) {
          return {
            models: DEFAULT_CURATED_OPENCODE_MODELS.map((m) => ({ ...m })),
            status: {
              installed: true,
              probed: false,
              count: DEFAULT_CURATED_OPENCODE_MODELS.length,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      })(),
    ]);

    const nowMs = Date.now();
    const snapshot: LiveModelCatalogSnapshot = {
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs,
      userHome,
      codexModel,
      claudeModels,
      agyModels: agyResult.models,
      opencodeModels: opencodeResult.models,
      installedOptionalAcp,
      sources: {
        codex: codexStatus,
        claude: claudeStatus,
        agy: agyResult.status,
        opencode: opencodeResult.status,
        optionalAcp: optionalAcpMap,
      },
    };
    liveSnapshot = snapshot;
    return snapshot;
  })();

  if (!customExec) {
    inflightRefresh = task;
    inflightUserHome = userHome;
  }
  try {
    return await task;
  } finally {
    if (inflightRefresh === task) {
      inflightRefresh = null;
      inflightUserHome = null;
    }
  }
}
