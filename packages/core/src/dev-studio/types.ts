/**
 * Multi-model Dev Studio types shared by the scanner, runner, hub and `views/devstudio` API
 * (devstudio v2 contract: docs/features/devstudio-v2.md).
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedOptionalAcpVendors } from './agents/acp-registry.js';
import { formatModelDisplayName, getLiveModelCatalog } from './model-catalog.js';
import { codexHomeDir } from '../llm/codex-auth.js';

/** ACP-speaking coding CLIs registered in `src/dev-studio/agents/acp-registry.ts`. */
export type AcpVendor = 'agy' | 'opencode' | 'gemini' | 'kimi' | 'grok' | 'cursor' | 'copilot' | 'qwen';
export type Vendor = 'claude' | 'codex' | 'deepseek' | AcpVendor;
export type HostId = string;
export type DevSessionSource = 'studio' | 'claude-code' | 'codex' | 'antigravity';
export type DevSessionStatus = 'idle' | 'running' | 'reviewing' | 'error';

export interface DevModelOption {
  id: string;
  label: string;
  vendor: Vendor;
  /** CLI model name; '' = the CLI's own configured default (codex, opencode, etc.). */
  model: string;
  summary: string;
}

/** Verified core model IDs matching `claude`, `agy models` and `codex` CLI output. */
export const DEV_MODELS: readonly DevModelOption[] = [
  { id: 'claude:opus', label: 'Claude Opus 5.5', vendor: 'claude', model: 'claude-opus-5-5', summary: '깊은 설계 · 복잡한 구현 · 정밀 검토' },
  { id: 'claude:sonnet', label: 'Claude Sonnet 5.5', vendor: 'claude', model: 'claude-sonnet-5-5', summary: '빠른 구현 · 리팩터링 · 일반 작업' },
  { id: 'claude:haiku', label: 'Claude Haiku 5.5', vendor: 'claude', model: 'claude-haiku-5-5', summary: '초고속 응답 · 간단한 수정 · 경량 작업' },
  { id: 'agy:gemini-4-neon-high', label: 'Gemini 4 Neon High (agy)', vendor: 'agy', model: 'gemini-4-neon-high', summary: '교차 검토 · 넓은 맥락 분석 · 구현' },
  { id: 'agy:gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh (agy)', vendor: 'agy', model: 'gemini-4-neon-xhigh', summary: '최고 수준 추론 · 복잡한 아키텍처 설계' },
  { id: 'agy:gemini-4-neon-medium', label: 'Gemini 4 Neon Med (agy)', vendor: 'agy', model: 'gemini-4-neon-medium', summary: '빠른 분석 · 수정 · 교차 검토' },
  { id: 'agy:gemini-4-carbon-high', label: 'Gemini 4 Carbon High (agy)', vendor: 'agy', model: 'gemini-4-carbon-high', summary: '균형 잡힌 고성능 분석 · 구현' },
  { id: 'agy:gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen High (agy)', vendor: 'agy', model: 'gemini-4-hydrogen-high', summary: '경량 고속 · 빠른 반복 작업' },
  { id: 'agy:gemini-pro-orchestrator-neon', label: 'Orchestrator Neon (agy)', vendor: 'agy', model: 'gemini-pro-orchestrator-neon', summary: '멀티 에이전트 조율 · 오케스트레이션' },
  { id: 'agy:claude-opus-5-5-high', label: 'Claude Opus 5.5 High (agy)', vendor: 'agy', model: 'claude-opus-5-5-high', summary: 'agy 경유 Claude Opus 5.5 고성능 실행' },
  { id: 'agy:claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 High (agy)', vendor: 'agy', model: 'claude-sonnet-5-5-high', summary: 'agy 경유 Claude Sonnet 5.5 빠른 구현' },
  { id: 'codex:default', label: 'Codex (기본 모델)', vendor: 'codex', model: '', summary: 'OpenAI Codex · 구현 · 교차 검토' },
];

/** OpenCode CLI (ACP) models exposed when `opencode` is installed on the host. */
// Flagship model IDs verified against `opencode models` (`opencode-go/*`).
export const OPENCODE_DEV_MODELS: readonly DevModelOption[] = [
  { id: 'opencode:default', label: 'OpenCode (기본 모델)', vendor: 'opencode', model: '', summary: 'OpenCode CLI · ACP 코딩 에이전트' },
  { id: 'opencode:opencode-go/gpt-6-luna', label: 'OpenCode · GPT-6 Luna', vendor: 'opencode', model: 'opencode-go/gpt-6-luna', summary: 'OpenCode 구독 · OpenAI GPT-6 Luna 플래그십 코딩·설계' },
  { id: 'opencode:opencode-go/deepseek-v4.1-flash', label: 'OpenCode · DeepSeek V4.1 Flash', vendor: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', summary: 'OpenCode 구독 · DeepSeek 최신 · 파일을 직접 읽고 고치는 코딩·전수 검토' },
  { id: 'opencode:opencode-go/deepseek-v4-pro', label: 'OpenCode · DeepSeek V4 Pro', vendor: 'opencode', model: 'opencode-go/deepseek-v4-pro', summary: 'OpenCode 구독 · DeepSeek V4 Pro 고성능 추론·교차 검토' },
  { id: 'opencode:opencode-go/kimi-k3.1-pro', label: 'OpenCode · Kimi K3.1 Pro', vendor: 'opencode', model: 'opencode-go/kimi-k3.1-pro', summary: 'OpenCode 구독 · Moonshot Kimi K3.1 Pro 코딩·교차 검토' },
  { id: 'opencode:opencode-go/qwen4-max', label: 'OpenCode · Qwen 4 Max', vendor: 'opencode', model: 'opencode-go/qwen4-max', summary: 'OpenCode 구독 · Alibaba Qwen 4 Max 플래그십 코딩·분석' },
  { id: 'opencode:opencode-go/glm-5.4', label: 'OpenCode · GLM 5.4', vendor: 'opencode', model: 'opencode-go/glm-5.4', summary: 'OpenCode 구독 · Zhipu GLM 5.4 최신 코딩·추론' },
  { id: 'opencode:opencode-go/grok-4.7', label: 'OpenCode · Grok 4.7', vendor: 'opencode', model: 'opencode-go/grok-4.7', summary: 'OpenCode 구독 · xAI Grok 4.7 코딩·교차 검토' },
  { id: 'opencode:opencode-go/minimax-m4', label: 'OpenCode · MiniMax M4', vendor: 'opencode', model: 'opencode-go/minimax-m4', summary: 'OpenCode 구독 · MiniMax M4 고속 코딩·리팩터링' },
  { id: 'opencode:opencode-go/claude-haiku-5-5', label: 'OpenCode · Claude Haiku 5.5', vendor: 'opencode', model: 'opencode-go/claude-haiku-5-5', summary: 'OpenCode 구독 · Anthropic Claude Haiku 5.5 초고속 실행' },
];

const CLAUDE_OPUS = DEV_MODELS.find((m) => m.id === 'claude:opus')!;
const CLAUDE_SONNET = DEV_MODELS.find((m) => m.id === 'claude:sonnet')!;
const CLAUDE_HAIKU = DEV_MODELS.find((m) => m.id === 'claude:haiku')!;
const AGY_NEON_HIGH = DEV_MODELS.find((m) => m.id === 'agy:gemini-4-neon-high')!;
const AGY_NEON_MED = DEV_MODELS.find((m) => m.id === 'agy:gemini-4-neon-medium')!;
const CODEX_DEFAULT = DEV_MODELS.find((m) => m.id === 'codex:default')!;
const OPENCODE_DEFAULT = OPENCODE_DEV_MODELS.find((m) => m.id === 'opencode:default')!;
const OPENCODE_DEEPSEEK_FLASH = OPENCODE_DEV_MODELS.find((m) => m.id === 'opencode:opencode-go/deepseek-v4.1-flash')!;
const OPENCODE_DEEPSEEK_PRO = OPENCODE_DEV_MODELS.find((m) => m.id === 'opencode:opencode-go/deepseek-v4-pro')!;
const OPENCODE_KIMI_PRO = OPENCODE_DEV_MODELS.find((m) => m.id === 'opencode:opencode-go/kimi-k3.1-pro')!;

/** Optional ACP CLI default models shown automatically when the corresponding CLI binary is installed. */
export const ACP_CLI_DEV_MODELS: Readonly<Partial<Record<AcpVendor, readonly DevModelOption[]>>> = {
  opencode: OPENCODE_DEV_MODELS,
  gemini: [{ id: 'gemini:default', label: 'Gemini CLI (ACP)', vendor: 'gemini', model: '', summary: 'Google Gemini CLI · ACP 코딩 에이전트' }],
  kimi: [{ id: 'kimi:default', label: 'Kimi CLI (ACP)', vendor: 'kimi', model: '', summary: 'Moonshot Kimi CLI · ACP 코딩 에이전트' }],
  grok: [{ id: 'grok:default', label: 'Grok CLI (ACP)', vendor: 'grok', model: '', summary: 'xAI Grok CLI · ACP 코딩 에이전트' }],
  cursor: [{ id: 'cursor:default', label: 'Cursor Agent (ACP)', vendor: 'cursor', model: '', summary: 'Cursor CLI · ACP 코딩 에이전트' }],
  copilot: [{ id: 'copilot:default', label: 'GitHub Copilot (ACP)', vendor: 'copilot', model: '', summary: 'GitHub Copilot CLI · ACP 코딩 에이전트' }],
  qwen: [{ id: 'qwen:default', label: 'Qwen Code (ACP)', vendor: 'qwen', model: '', summary: 'Alibaba Qwen Code CLI · ACP 코딩 에이전트' }],
};

/** Direct API coding-agent models (DeepSeek, Moonshot Kimi) exposed when the vendor's Keychain API key is present. */
export const API_CHAT_DEV_MODELS: Readonly<Record<'deepseek' | 'kimi', readonly DevModelOption[]>> = {
  deepseek: [
    // Verified 2026-12-15 via official DeepSeek API docs (2026-12-14 update): model ID `deepseek-flash`
    // (DeepSeek-V4.1-Flash-1214, 1M context, 384K max output; legacy `deepseek-v4-flash` routes to the same model).
    // Intentionally placed first so `defaultModelForVendor('deepseek')` defaults to V4.1 Flash.
    { id: 'deepseek:deepseek-flash', label: 'DeepSeek V4.1 Flash (API)', vendor: 'deepseek', model: 'deepseek-flash', summary: 'DeepSeek 최신 · 1M 문맥 · 파일 읽기·수정·명령 실행 코딩 에이전트' },
    { id: 'deepseek:deepseek-chat', label: 'DeepSeek Chat (API)', vendor: 'deepseek', model: 'deepseek-chat', summary: 'DeepSeek API · 빠르고 저렴한 파일 읽기·수정·명령 실행 에이전트' },
    { id: 'deepseek:deepseek-reasoner', label: 'DeepSeek Reasoner (API)', vendor: 'deepseek', model: 'deepseek-reasoner', summary: 'DeepSeek API · 깊은 추론 · 파일 읽기·수정·교차 검토 에이전트' },
  ],
  kimi: [
    { id: 'kimi:kimi-k2.5', label: 'Kimi K2.5 (API)', vendor: 'kimi', model: 'kimi-k2.5', summary: 'Moonshot API · 파일 읽기·수정·명령 실행 코딩 에이전트' },
  ],
};

const ALL_KNOWN_DEV_MODELS: readonly DevModelOption[] = [
  ...DEV_MODELS,
  ...OPENCODE_DEV_MODELS,
  ...API_CHAT_DEV_MODELS.deepseek,
  ...API_CHAT_DEV_MODELS.kimi,
  ...(ACP_CLI_DEV_MODELS.gemini ?? []),
  ...(ACP_CLI_DEV_MODELS.kimi ?? []),
  ...(ACP_CLI_DEV_MODELS.grok ?? []),
  ...(ACP_CLI_DEV_MODELS.cursor ?? []),
  ...(ACP_CLI_DEV_MODELS.copilot ?? []),
  ...(ACP_CLI_DEV_MODELS.qwen ?? []),
];

export const DEV_VENDORS: readonly Vendor[] = ['claude', 'codex', 'agy', 'opencode', 'deepseek', 'kimi', 'gemini', 'grok', 'cursor', 'copilot', 'qwen'];

const MODEL_ID_RE = /^(claude|codex|agy|opencode|deepseek|kimi|gemini|grok|cursor|copilot|qwen):([A-Za-z0-9][A-Za-z0-9._-]{0,79}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}){0,3})$/;

const VENDOR_PREFIX_LABEL: Record<Vendor, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'agy',
  opencode: 'OpenCode',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  gemini: 'Gemini',
  grok: 'Grok',
  cursor: 'Cursor',
  copilot: 'Copilot',
  qwen: 'Qwen',
};

/** Safe model identifier shape accepted from local `config.toml` and remote `/dev/v1/health`. */
export const CODEX_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** Validates a Codex model name (e.g. from `config.toml` or remote `/dev/v1/health`), returning `undefined` when invalid. */
export function sanitizeCodexModelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return CODEX_MODEL_NAME_RE.test(trimmed) ? trimmed : undefined;
}

/** Reads `model = "…"` from `$CODEX_HOME/config.toml` or `<userHome>/.codex/config.toml` (uncached helper for per-home lookups). */
export function readCodexConfiguredModel(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const raw = fsSync.readFileSync(path.join(codexHomeDir(userHome, env), 'config.toml'), 'utf8');
    // only the top-level `model = "x"` line (before the first [table]); nothing else of the file is kept
    const top = raw.split(/^\s*\[/m)[0] ?? '';
    const m = /^\s*model\s*=\s*"([^"\r\n]+)"\s*$/m.exec(top);
    return sanitizeCodexModelName(m?.[1]) ?? null;
  } catch {
    return null;
  }
}

/** The model `codex` uses by default (`model = "…"` in ~/.codex/config.toml), freshly read on each lookup. */
export function codexConfiguredModel(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  return readCodexConfiguredModel(userHome, env);
}

function codexLabelFor(modelName: string): string {
  const formatted = formatModelDisplayName(modelName);
  return formatted ? `Codex · ${formatted}` : `Codex ${modelName}`;
}

export interface DevModelsOpts {
  /** Override installed optional ACP vendors (defaults to fast local filesystem probe). */
  installedAcp?: readonly AcpVendor[];
  /** Direct API chat vendors whose Keychain keys are configured on this host. */
  apiVendors?: readonly ('deepseek' | 'kimi')[];
  /** Include OpenAI Codex models (false omits Codex when `codex.enabled` is off or no Codex node is available). */
  codexEnabled?: boolean;
  /** Override Codex default model name (e.g. reported by a remote devnode's `~/.codex/config.toml`). */
  codexModel?: string | null;
}

/** The model list served to apps: dynamically probed live CLI models merged with curated defaults + installed ACP CLIs + configured direct API chat models. */
export function devModels(userHome?: string, opts?: DevModelsOpts): DevModelOption[] {
  const effectiveHome = userHome ?? os.homedir();
  const snapshot = getLiveModelCatalog();
  const live = snapshot && snapshot.userHome === effectiveHome ? snapshot : null;

  const out: DevModelOption[] = [];
  const seen = new Set<string>();
  const add = (list: readonly DevModelOption[] | undefined) => {
    for (const m of list ?? []) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        out.push({ ...m });
      }
    }
  };

  // 1. Claude models (live probed or curated latest 5.5 defaults)
  add(live?.claudeModels.length ? live.claudeModels : DEV_MODELS.filter((m) => m.vendor === 'claude'));

  // 2. Antigravity (`agy`) models (live `agy models` output or curated Gemini 4 / Claude 5.5 defaults)
  add(live?.agyModels.length ? live.agyModels : DEV_MODELS.filter((m) => m.vendor === 'agy'));

  // 3. Codex (always reads ~/.codex/config.toml freshly unless explicitly overridden via opts.codexModel)
  const codexOn = opts?.codexEnabled !== false;
  if (codexOn) {
    const codex = opts?.codexModel !== undefined
      ? opts.codexModel
      : (readCodexConfiguredModel(effectiveHome) ?? live?.codexModel ?? null);
    if (codex) {
      add([{
        ...CODEX_DEFAULT,
        id: `codex:${codex}`,
        label: codexLabelFor(codex),
        model: codex,
      }]);
    } else {
      add([CODEX_DEFAULT]);
    }
  }

  // 4. Installed optional ACP CLIs (`opencode`, `gemini`, `kimi`, `grok`, `cursor`, `copilot`, `qwen`)
  const installed = opts?.installedAcp ?? (live ? live.installedOptionalAcp : installedOptionalAcpVendors(effectiveHome));
  for (const v of installed) {
    if (v === 'opencode') {
      add([OPENCODE_DEFAULT]);
      add(live?.opencodeModels.length ? live.opencodeModels : OPENCODE_DEV_MODELS.slice(1));
    } else {
      add(ACP_CLI_DEV_MODELS[v]);
    }
  }

  // 5. Configured direct API chat models
  for (const v of opts?.apiVendors ?? []) add(API_CHAT_DEV_MODELS[v]);

  return out;
}

/**
 * Spoken/owner aliases for DeepSeek work. The owner's rule is that DeepSeek work runs on OpenCode DeepSeek V4.1
 * Flash (`opencode:opencode-go/deepseek-v4.1-flash`), which works on every host (no hub-only API dependency).
 * Explicit canonical API model ids (`deepseek:deepseek-flash|chat|reasoner`) are NOT spoken aliases and resolve
 * to themselves (see `resolveDevModel`).
 */
const DEEPSEEK_FLASH_ALIAS_RE = /^(?:deepseek(?:[:\s._-]+deepseek)?(?:[-_\s]*v?(?:4\.1|4)(?:[-_\s]*(?:flash|pro))?|[-_\s]*(?:flash|chat|pro))?|v?4\.1[-_\s]*(?:flash|pro)|(?:딥\s*시크|딥\s*식)(?:[\s._-]*v?(?:4(?:\.1)?)(?:[\s._-]*(?:플래시|flash|프로|pro))?|[\s._-]*(?:플래시|flash|chat|프로|pro))?)$/i;
const CANONICAL_DEEPSEEK_API_RE = /^deepseek:(?:deepseek-flash|deepseek-chat|deepseek-reasoner)$/i;

/** Resolves spoken or legacy model aliases (e.g. `deepseek`, `딥시크`, `deepseek 4.1`, `v4.1 flash`, `딥시크 플래시`, `deepseek-v4-flash`) when recognized. */
export function resolveSpokenDevModel(raw: string | undefined): DevModelOption | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (CANONICAL_DEEPSEEK_API_RE.test(trimmed)) return undefined;
  if (DEEPSEEK_FLASH_ALIAS_RE.test(trimmed)) return /pro|프로/i.test(trimmed) ? OPENCODE_DEEPSEEK_PRO : OPENCODE_DEEPSEEK_FLASH;
  return undefined;
}

/**
 * Normalizes a non-canonical OpenCode model name to the closest known OpenCode model:
 * - DeepSeek names mentioning `pro` -> deepseek-v4-pro
 * - other DeepSeek names (flash/4.1/v4.1/chat/legacy/missing `opencode-go/` prefix) -> deepseek-v4.1-flash
 * - Kimi names -> kimi-k3.1-pro
 * Returns `undefined` for unknown providers/models (caller keeps existing pass-through behavior so custom
 * OpenCode provider models such as `opencode:openai/gpt-5.4` still work).
 */
function normalizeOpenCodeModel(name: string): DevModelOption | undefined {
  const lower = name.toLowerCase();
  const liveOpenCode = getLiveModelCatalog()?.opencodeModels ?? [];
  const exactLive = liveOpenCode.find((m) => m.model && m.model.toLowerCase() === lower);
  if (exactLive) return exactLive;
  const exact = OPENCODE_DEV_MODELS.find((m) => m.model && m.model.toLowerCase() === lower);
  if (exact) return exact;
  if (/kimi|moonshot/i.test(lower)) return OPENCODE_KIMI_PRO;
  if (/deepseek/i.test(lower)) return /pro/i.test(lower) ? OPENCODE_DEEPSEEK_PRO : OPENCODE_DEEPSEEK_FLASH;
  return undefined;
}

export function resolveDevModel(id: string | undefined): DevModelOption {
  if (!id) return CLAUDE_OPUS;
  // Backward-compatible aliases for earlier model ids
  if (id === 'agy:gemini-3.5-pro') return AGY_NEON_HIGH;
  if (id === 'agy:gemini-3.5-flash') return AGY_NEON_MED;
  // Special handling for `codex:default` so it carries the live configured model label when available
  if (id === 'codex:default') {
    const codex = readCodexConfiguredModel();
    return codex ? { ...CODEX_DEFAULT, label: codexLabelFor(codex) } : CODEX_DEFAULT;
  }
  // Exact live-probed model match wins so dynamically discovered models keep rich labels & summaries
  const live = getLiveModelCatalog();
  if (live) {
    const liveHit =
      live.claudeModels.find((m) => m.id === id) ??
      live.agyModels.find((m) => m.id === id) ??
      live.opencodeModels.find((m) => m.id === id);
    if (liveHit) return liveHit;
  }
  // Exact known canonical ids win over spoken aliases (e.g. explicit API ids `deepseek:deepseek-flash` stay API).
  const known = ALL_KNOWN_DEV_MODELS.find((m) => m.id === id);
  if (known) return known;
  const spoken = resolveSpokenDevModel(id);
  if (spoken) return spoken;
  if ((DEV_VENDORS as readonly string[]).includes(id)) return defaultModelForVendor(id as Vendor);
  const m = MODEL_ID_RE.exec(id);
  if (m) {
    const vendor = m[1] as Vendor;
    const name = m[2]!;
    if (vendor === 'claude') {
      // claude:<cli model name> (e.g. claude:claude-opus-5-5) maps onto the known tiers
      if (name.includes('haiku')) return CLAUDE_HAIKU;
      return name.includes('sonnet') ? CLAUDE_SONNET : CLAUDE_OPUS;
    }
    if (vendor === 'codex') {
      if (name === 'default') {
        const codex = readCodexConfiguredModel();
        return codex ? { ...CODEX_DEFAULT, label: codexLabelFor(codex) } : CODEX_DEFAULT;
      }
      return { id, label: codexLabelFor(name), vendor: 'codex', model: name, summary: CODEX_DEFAULT.summary };
    }
    if (vendor === 'opencode') {
      const normalized = normalizeOpenCodeModel(name);
      if (normalized) return normalized;
      if (name === 'default') return OPENCODE_DEFAULT;
      return { id, label: `OpenCode · ${formatModelDisplayName(name)}`, vendor: 'opencode', model: name, summary: 'OpenCode CLI · ACP 코딩 에이전트' };
    }
    if (name === 'default') return defaultModelForVendor(vendor);
    return { id, label: `${VENDOR_PREFIX_LABEL[vendor]} ${name}`, vendor, model: name, summary: '' };
  }
  return CLAUDE_OPUS;
}

export function defaultModelForVendor(vendor: Vendor): DevModelOption {
  if (vendor === 'claude') return CLAUDE_OPUS;
  if (vendor === 'agy') return AGY_NEON_HIGH;
  if (vendor === 'codex') {
    const codex = codexConfiguredModel();
    return codex ? resolveDevModel(`codex:${codex}`) : CODEX_DEFAULT;
  }
  if (vendor === 'opencode') return OPENCODE_DEFAULT;
  if (vendor === 'deepseek') return API_CHAT_DEV_MODELS.deepseek[0]!;
  if (vendor === 'kimi') return API_CHAT_DEV_MODELS.kimi[0]!;
  const cli = ACP_CLI_DEV_MODELS[vendor]?.[0];
  if (cli) return cli;
  return CLAUDE_OPUS;
}

/** True when `model` runs via direct HTTPS API (`deepseek:*`, `kimi:kimi-k2.5`) rather than a local CLI/ACP (`kimi:default`). */
export function isDirectApiModel(model: Pick<DevModelOption, 'vendor' | 'model'>): boolean {
  return model.vendor === 'deepseek' || (model.vendor === 'kimi' && Boolean(model.model.trim()));
}

/** Suggests a different vendor for cross-model review (Claude <-> Gemini/agy, others -> Claude). */
export function defaultReviewerFor(executorId: string | undefined): DevModelOption {
  const exec = resolveDevModel(executorId);
  return exec.vendor === 'claude' ? AGY_NEON_HIGH : CLAUDE_OPUS;
}

export type DevHostHealth = 'healthy' | 'degraded' | 'offline';

export interface DevHost {
  id: HostId;
  label: string;
  online: boolean;
  lastSeenAt?: string;
  /** Round-trip latency in milliseconds measured by the hub (0 for the local server host). */
  latencyMs?: number;
  /** Number of currently running/reviewing sessions on this host. */
  activeAgents?: number;
  /** Process uptime in seconds reported by the host. */
  uptimeSec?: number;
  /** Derived connection health: healthy | degraded (slow/errors) | offline. */
  health?: DevHostHealth;
  /** Short sanitized error note when degraded or offline. */
  lastError?: string;
  /** Consecutive failure count while degraded or after flipping offline (omitted when healthy/0). */
  consecutiveFailures?: number;
  /** True when OpenAI Codex CLI is enabled and ready on this host. */
  codexEnabled?: boolean;
  /** Default Codex model configured in `~/.codex/config.toml` on this host, if any. */
  codexModel?: string;
}

export interface DevRepoInfo {
  id: string;
  name: string;
  path: string;
  host?: HostId;
  branch: string;
  dirtyCount: number;
  remote?: string;
}

export interface DevReviewIssue {
  severity: 'high' | 'medium' | 'low';
  file?: string;
  detail: string;
}

export interface DevReviewPayload {
  verdict: 'approved' | 'changes_requested' | 'comment';
  summary: string;
  issues: DevReviewIssue[];
  targetTurnId?: string;
}

export interface DevTool {
  id: string;
  name: string;
  summary: string;
  input?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
  /** This call started a sub-agent: open its transcript with `views/devstudio?session=<id>&subagent=<subagentId>`. */
  subagentId?: string;
  /** Length of the turn's `text` when this call started: apps interleave text and tool calls in order with it. */
  textAt?: number;
  /** File edits: changed lines, each prefixed `-` (removed), `+` (added) or ` ` (context); `@@ path` starts a file. */
  diff?: string;
}

/** A sub-agent run inside a session (Claude Agent/Task tool, Codex sub-agent thread, Antigravity invoke_subagent). */
export interface DevSubagent { id: string; title: string; model?: string; status: 'idle' | 'running'; turnCount: number; lastLine: string; updatedAt?: string }

export interface DevTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** API list-price equivalent in KRW (visibility for subscription CLIs). */
  estKrw?: number;
  durationMs?: number;
  /** Tokens the conversation fills after this turn (last model call: input + cache), and the model's window. */
  contextTokens?: number;
  contextWindow?: number;
  /** Account id used for this turn when known (e.g. claude-default, agy-cli, codex-cli). */
  account?: string;
}

/** Live rate-limit window reading reported by a coding CLI (Claude `rate_limit_event`, Codex `account/rateLimits/updated`, Antigravity `agy -p /usage`). */
export interface DevRateLimitWindow {
  /** Utilization fraction 0..1. */
  utilization: number;
  /** Unix epoch seconds when the window resets, if reported. */
  resetsAt?: number;
  /** True when derived from counted local usage rather than a live provider quota API reading. */
  estimated?: boolean;
}

export interface DevRateLimitReading {
  vendor: Vendor;
  account?: string;
  status?: string;
  fiveHour?: DevRateLimitWindow;
  sevenDay?: DevRateLimitWindow;
  raw?: unknown;
  at: string;
}

/** How a session's agents may act: auto (routine work runs), ask (every ask is a card), plan (read and plan only). */
export type DevApprovalMode = 'auto' | 'ask' | 'plan';
export const DEV_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type DevEffort = typeof DEV_EFFORTS[number];

export interface DevTurnAttachment {
  id: string;
  name: string;
  contentType: string;
  size?: number;
  url: string;
  kind?: 'image' | 'file';
}

export interface DevTurn {
  id: string;
  role: 'user' | 'assistant' | 'review' | 'tool' | 'system' | 'message';
  model?: string;
  vendor?: Vendor | string;
  text: string;
  at: string;
  status?: 'running' | 'done' | 'error';
  /** The owner (or a stop) ended this turn: status is 'error' but nothing went wrong. */
  aborted?: boolean;
  /** Interrupted mid-turn by a daemon restart/crash (recoverable via `resume`). */
  interrupted?: boolean;
  diffStat?: string;
  tools?: DevTool[];
  images?: { id: string; url: string; name?: string; contentType?: string; size?: number; kind?: 'image' | 'file' }[];
  attachments?: DevTurnAttachment[];
  from?: { sessionId: string; title: string; host: HostId };
  review?: DevReviewPayload;
  usage?: DevTurnUsage;
  /** Collaboration pipeline turns (round 3): what this turn was in the pipeline. */
  collabRole?: CollabRole;
  /** Model ids this turn addresses (collab discuss: the other members). */
  to?: string[];
  /** Collab discuss: the member's structured agree flag (`AGREE: yes|no` on its last line, stripped from `text`). */
  agree?: boolean;
  /** What the agent asked the owner to allow during this turn (live agents), latest last. */
  permissions?: DevPermission[];
  /** Sub-sessions the agent proposed during this turn (created only when the owner says so), latest last. */
  proposals?: DevSubsessionProposal[];
  /** Questions the agent asked the owner during this turn (`ask_owner` MCP / `ax agent ask`), latest last. */
  ownerAsks?: DevOwnerAsk[];
  /**
   * Internal: produced by resuming the same external CLI session, so the external transcript will hold it too once
   * the CLI wrote it (merged views drop the overlay copy then). Never sent to apps.
   */
  mirrored?: boolean;
  /**
   * A user turn the owner did not write: sub-session reports woke the session (agent to agent, in English). Apps show
   * it as a small report marker, not as the owner's bubble; the reports themselves are the `message` turns before it.
   */
  fromReport?: boolean;
  /**
   * True when this user turn was started automatically (coordinator `worker_send`, inter-session message, or
   * usage-limit auto-continue) rather than written by the owner. Used to avoid falsely clearing `needs_owner`.
   */
  automated?: boolean;
  /**
   * An assistant turn the agent started on its own, with no owner message before it: a background task it waited for
   * (CI, a cross-review, a sub-agent) reported back and the kept-alive CLI went on. Apps label it "에이전트가 이어서
   * 진행" instead of reading it as the answer to the message above.
   */
  self?: boolean;
}

/** One approval the agent is waiting for (or got): shown as a card on the live turn; answered by `permission`. */
export interface DevPermission {
  id: string;
  /** Normalized tool name: Bash, Edit, Write… */
  tool: string;
  /** One line: the command, the file. */
  title: string;
  detail?: string;
  kind: 'edit' | 'execute' | 'read' | 'fetch' | 'other';
  state: 'pending' | 'allowed' | 'denied' | 'expired';
  /** The owner chose "이 세션 동안 허용" (same kind of call is allowed without asking until the session ends). */
  forSession?: boolean;
  /** Allowed by auto mode without asking (shown as a small line, not a card). */
  auto?: boolean;
  /** True when auto-approval wrapped the executed command under an OS sandbox (e.g. `sandbox-exec`). */
  sandboxed?: boolean;
  /** Why auto mode still asks the owner (one Korean line): destructive, outward, secrets, outside the workspace. */
  reason?: string;
  at: string;
}

/** Worker role for child session deduplication ('implement' default, or 'review'). */
export type DevWorkerRole = 'implement' | 'review';

/**
 * An agent's proposal to split work into a sub-session (the `propose_subsession` tool, any vendor). Nothing starts
 * until the owner answers `subsession`; the child then gets `parentId` = the proposing session.
 */
export interface DevSubsessionProposal {
  id: string;
  /** Short name for the child (the owner may change it). */
  title: string;
  /** What the child should do, written by the parent agent for the child. */
  brief: string;
  /** Model id for the child (the owner may change it). */
  model: string;
  /** The child works in its own worktree + branch (true) or in the parent's checkout. */
  worktree: boolean;
  /** Optional short kebab-case feature slug (e.g. "auto-archive"). */
  feature?: string;
  /** Optional worker role ('implement' | 'review'). */
  role?: DevWorkerRole;
  /** Optional target branch name for deduplication / worktree creation. */
  branch?: string;
  state: 'pending' | 'created' | 'declined' | 'expired';
  /** The child session once created. */
  childId?: string;
  at: string;
}

/** Question/decision request an agent sends to the owner (`ask_owner` MCP or `ax agent ask`). */
export interface DevOwnerAsk {
  id: string;
  question: string;
  /** 2-4 quick-reply choices (direction/requirement decisions only). */
  options?: string[];
  /** Free-text answer is always available (default true). */
  allowText?: boolean;
  urgent?: boolean;
  state: 'pending' | 'answered' | 'expired';
  /** The owner's answer text (same as `choice` when an option was tapped). */
  answer?: string;
  /** The option label the owner tapped, when answered from `options`. */
  choice?: string;
  /** Session that asked (local id on a devnode, global id through the hub). */
  sessionId?: string;
  askerTitle?: string;
  /** Coordinator/main session a child's card is also shown under. */
  parentSessionId?: string;
  parentTitle?: string;
  /** Model that asked; the answer wakes this AI when set. */
  model?: string;
  at: string;
  answeredAt?: string;
  /** When an unanswered question expires. */
  expiresAt?: string;
}

/** An open owner question listed across sessions (`GET views/devstudio?asks=1`). */
export interface DevOpenAsk extends DevOwnerAsk {
  sessionId: string;
  host?: HostId;
}

/** Declarative per-repo slash command summary (`.ax/plugin.yaml` or `.ax/commands/*.md`). */
export interface DevRepoCommandSummary {
  name: string;
  description: string;
  argsHint?: string;
  model?: string;
  readOnly?: boolean;
}

/** Declarative per-repo skill summary (`.ax/plugin.yaml` or `.ax/skills/<name>/SKILL.md`). */
export interface DevRepoSkillSummary {
  name: string;
  description: string;
  file: string;
}

export interface DevRepoPlugins {
  name?: string;
  description?: string;
  commands: DevRepoCommandSummary[];
  skills: DevRepoSkillSummary[];
}

/** Persisted provider usage/rate-limit hold for a session, with bounded auto-continue. */
export interface DevUsageLimitState {
  vendor: Vendor;
  model: string;
  kind: 'quota' | 'rate_limit';
  reason: string;
  hitAt: string;
  resetsAt: string;
  autoContinue: boolean;
  attempts: number;
  maxAttempts: number;
  /** Suggested alternative model/provider when the current one is exhausted. */
  fallbackModel?: string;
  fallbackReason?: string;
}

/** Compact per-task state included inside `DevOrchestrationSummary.tasks`. */
export interface DevOrchestrationTaskSummary {
  id: string;
  title: string;
  status: 'pending' | 'ready' | 'dispatched' | 'completed' | 'failed' | 'blocked';
  attempts: number;
  maxAttempts: number;
  deps: string[];
  workerSessionId?: string;
  feature?: string;
  role?: DevWorkerRole;
  reused?: boolean;
  branch?: string;
  repo?: string;
  model?: string;
  error?: string;
}

/** Compact orchestration Run summary attached to a coordinator session summary. */
export interface DevOrchestrationSummary {
  runId: string;
  objective: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  total: number;
  done: number;
  active: number;
  failed: number;
  blocked: number;
  /** When the run settled (aggregated report sent); absent while running. */
  completedAt?: string;
  /** Per-task DAG state (id, title, status, attempts, deps, workerSessionId, error). Additive & backward-compatible. */
  tasks?: DevOrchestrationTaskSummary[];
}

export interface DevPrLink { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; checks: 'success' | 'failure' | 'pending' | 'none'; url: string }

/** Reference to a GitHub or Linear issue that seeded a worktree session. */
export interface DevIssueRef {
  source: 'github' | 'linear';
  identifier: string;
  number?: number;
  url: string;
  title?: string;
}

export interface DevIssueLabel {
  name: string;
  color?: string;
}

export interface DevIssue {
  source: 'github' | 'linear';
  id: string;
  number?: number;
  identifier: string;
  title: string;
  body?: string;
  state: string;
  url: string;
  author?: string;
  labels: DevIssueLabel[];
  assignees: string[];
  updatedAt: string;
  priority?: number;
  suggestedBranch?: string;
  linkedSessionId?: string;
}

export interface DevIssueList {
  issues: DevIssue[];
  linearEnabled: boolean;
  linearError?: string;
  githubError?: string;
}

export type DevFanoutStatus = 'running' | 'ready' | 'picked' | 'merged' | 'discarded';

export interface DevFanoutVariant {
  sessionId: string;
  model: string;
  branch: string;
  worktreePath: string;
  status: 'running' | 'done' | 'error' | 'picked' | 'discarded';
  pickedHunks?: number;
  error?: string;
}

export interface DevFanoutGroup {
  id: string;
  host?: HostId;
  title: string;
  prompt: string;
  repoPath: string;
  baseRef?: string;
  baseSha?: string;
  branchPrefix?: string;
  status: DevFanoutStatus;
  winnerSessionId?: string;
  variants: DevFanoutVariant[];
  createdAt: string;
  updatedAt: string;
}

export interface DevFanoutSummary {
  groupId: string;
  variantCount: number;
  status: DevFanoutStatus;
  isWinner?: boolean;
}

export interface DevFanoutCompareVariant {
  variant: DevFanoutVariant;
  session?: DevSessionSummary;
  diff: DevDiff;
}

export interface DevFanoutCompare {
  group: DevFanoutGroup;
  variants: DevFanoutCompareVariant[];
}

export interface DevGitStatus {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  clean: boolean;
}

import type { DevLiveInfo } from './external-hooks.js';

export const DEV_BROWSER_SHOW_REASONS = ['login', 'captcha', 'payment', 'check', 'other'] as const;
export type DevBrowserShowReason = (typeof DEV_BROWSER_SHOW_REASONS)[number];

/** Active or pending app browser screen (`browser-live`) attached to a Dev Studio session. */
export type DevSessionLive = DevLiveInfo;

export interface DevBrowserShowRequest {
  url: string;
  reason: DevBrowserShowReason;
  note?: string;
}

export type DevBrowserShowResult =
  | { ok: true; live: DevSessionLive; message: string }
  | { ok: false; code: 'disabled' | 'busy' | 'stopped' | 'invalid'; message: string };

export type DevBrowserShowHandler = (sessionId: string, req: DevBrowserShowRequest) => Promise<DevBrowserShowResult>;

/**
 * A child-session report/failure/stall notice handed from a devnode to the hub when the parent session lives on
 * another host (for example a remote node child under a hub coordinator). The hub records `messageText` in the parent's
 * transcript and enqueues `wakeText` as a parent wake (deduped by `reportId`).
 */
export interface DevChildReportPayload {
  parentId: string;
  childId: string;
  childTitle: string;
  childBranch?: string;
  childHost?: HostId;
  reportId: string;
  messageText: string;
  wakeText: string;
  to?: string;
  update?: boolean;
}

export type DevChildReportSender = (payload: DevChildReportPayload) => Promise<boolean | void>;

/** `cleanup_children` request from a coordinator's MCP tool (handled by the hub's shared cleanup rules). */
export interface DevCleanupChildrenRequest {
  dryRun: boolean;
  olderThanMinutes?: number;
}

export type DevCleanupChildrenHandler = (sessionId: string, req: DevCleanupChildrenRequest) => Promise<string>;

/** Active PR CI completion wait registered for a Dev Studio session (`wait_for_ci` tool or turn-end auto-detection). */
export interface DevCiWaitSummary {
  id: string;
  prNumber: number;
  /** Canonical GitHub repo slug (`owner/name`). */
  repo: string;
  prUrl?: string;
  note?: string;
  registeredAt: string;
  source: 'tool' | 'auto';
  lastState?: 'pending' | 'no_checks' | 'error';
  lastCheckedAt?: string;
}

/** `wait_for_ci` registration request from an agent tool call or turn-end auto-detection. */
export interface DevWaitForCiRequest {
  pr: number | string;
  repo?: string;
  note?: string;
  source?: 'tool' | 'auto';
  repoPath?: string;
  repoRemote?: string;
  model?: string;
}

export interface DevWaitForCiResult {
  ok: boolean;
  wait?: DevCiWaitSummary;
  duplicate?: boolean;
  message: string;
}

export type DevWaitForCiHandler = (sessionId: string, req: DevWaitForCiRequest) => Promise<DevWaitForCiResult>;

/** Dynamically recommended multi-model team for a host/session's auto-orchestration harness. */
export interface RecommendedOrchestrationTeam {
  coordinator: string;
  ui: string[];
  backend: string[];
  review: string[];
}

export interface DevSessionSummary {
  id: string;
  host?: HostId;
  source: DevSessionSource;
  title: string;
  repoName: string;
  repoPath: string;
  repoRemote?: string;
  branch?: string;
  model: string;
  participants?: string[];
  status: DevSessionStatus;
  updatedAt: string;
  createdAt?: string;
  turnCount: number;
  lastLine: string;
  parentId?: string;
  worktree?: boolean;
  pr?: DevPrLink;
  unreadMessages?: number;
  /**
   * Background tasks the session's agent started that have not reported back yet (CI watches, sub-agents, reviews):
   * the agent goes on by itself when they do (an agent-started `self` turn). Apps show "백그라운드 작업 N개 진행 중"
   * on an idle session. Absent when none.
   */
  backgroundTasks?: number;
  /** What the running agent waits for the owner to answer (permission, sub-session, or owner-ask cards), latest first. */
  waiting?: { kind: 'permission' | 'proposal' | 'owner_ask'; id: string; title: string; count: number; since?: string };
  /** Number of open `ask_owner` questions attributed to this session (including child asks routed to a coordinator). */
  openAsks?: number;
  /** Latest open `ask_owner` question for this session (child asks keep their origin in `sessionId`). */
  latestAsk?: DevOwnerAsk;
  /** Latest live status line reported by the agent via `report_status` / `ax agent report`. */
  statusNote?: string;
  /** ISO time when a running child session started producing no output for the stall watchdog. Absent when moving/not stalled. */
  stalledSince?: string;
  /** Approval mode of the session ('auto' when unset). */
  approvalMode?: DevApprovalMode;
  /** Thinking effort the owner picked for this session (the CLI's default when unset). */
  effort?: DevEffort;
  /**
   * This session continues a desktop-app conversation in its own copy (claude: a fork of the desktop session; agy:
   * a new CLI conversation, the Antigravity app keeps its own store). Apps say the desktop app will not show it.
   */
  copyOf?: 'claude-desktop' | 'antigravity';
  /**
   * A Claude desktop session with Remote Control on: `https://claude.ai/code/<session>` opens the same conversation in
   * the Claude app (same context, native approvals). Apps offer it before making a copy.
   */
  remoteUrl?: string;
  /** Claude Code session id that this session was continued in (`continued-in` record; `<host>/claude:<id>` across hosts). */
  continuedIn?: string;
  /** When the owner last started a new conversation here (older turns are not the AIs' context any more). */
  clearedAt?: string;
  /** A bot-started session: auto approval covers its own worktree only, never the rest of the Mac (bot-work.ts). */
  confined?: boolean;
  /** Owner messages queued behind the running turn, in order (run after it). */
  queue?: DevQueuedMessage[];
  deletable?: boolean;
  /** Collaboration harness state (round 3), when the session ran one. */
  collab?: DevCollab;
  /**
   * How the last finished agent turn ended. A failed CLI run leaves the session `idle` (the run is released), so this
   * is what tells a failed turn from a finished one. Absent on old dev nodes and for external CLI sessions.
   */
  lastTurnStatus?: 'done' | 'error' | 'stopped';
  /** True when the last turn was cut off by a server restart and can be resumed safely. */
  resumable?: boolean;
  /** Active provider usage/rate-limit hold (and auto-continue schedule), when waiting on a reset. */
  usageLimit?: DevUsageLimitState;
  /** Active/latest orchestration Run owned by this coordinator session. */
  orchestration?: DevOrchestrationSummary;
  /** Owner opted this session into automatic PR CI/review feedback follow-ups. */
  prFeedback?: boolean;
  /** Linked GitHub/Linear issue that seeded this worktree session. */
  issueRef?: DevIssueRef;
  /** Fan-out group id when this session is one parallel variant of a multi-agent race. */
  fanoutId?: string;
  /** Compact fan-out badge attached by LocalDevService.decorate(). */
  fanout?: DevFanoutSummary;
  /** Dev Studio project id this session belongs to (persisted on studio sessions; children inherit parent's). */
  projectId?: string;
  /** True when this session is designated as its project's main coordinator session. */
  projectMain?: true;
  /** True for orchestrated child sessions created under a project with `orchestration: 'background'`. */
  background?: boolean;
  /** Optional short kebab-case feature slug grouping child sessions & PRs for the same feature. */
  feature?: string;
  /** Optional worker role for child session deduplication ('implement' | 'review'). */
  workerRole?: DevWorkerRole;
  /** True when classified as a headless/automated CLI run; false when explicitly interactive or overlaid in Dev Studio (omitted only by legacy remote nodes). */
  headless?: boolean;
  /** Active or pending app browser screen (`browser-live`) opened by this session (`browser_show`). */
  live?: DevSessionLive;
  /** Active PR CI completion waits registered for this session (`wait_for_ci` / auto-detected). Absent when none. */
  ciWaits?: DevCiWaitSummary[];
  /** Built-in multi-model auto-orchestration toggle (defaults to `true` on root sessions). */
  autoOrchestrate?: boolean;
  /** Dynamically recommended multi-model team for auto-orchestration on this session's host. */
  recommendedTeam?: RecommendedOrchestrationTeam;
}

/** Interactive CLI handoff metadata for chat ↔ terminal continuity (`ax dev attach` and Mac/iPad terminal pane). */
export interface DevSessionAttachInfo {
  cwd: string;
  vendor: Vendor;
  cliSessionId?: string;
  /** Shell-safe interactive CLI command (e.g. `claude --resume 'abc'`). */
  command: string;
  /** True when a provider session ID is known so the CLI resumes the exact conversation. */
  resumable: boolean;
}

export interface DevSessionDetail extends DevSessionSummary {
  turns: DevTurn[];
  firstIndex: number;
  hasMore: boolean;
  gitStatus: string;
  gitDiffStat: string;
  /** v1 field (first 24 KB of `git diff`); v2 apps use `?diff=`. */
  gitDiff: string;
  /** Sub-agents of this session (their turns are not in `turns`). */
  subagents?: DevSubagent[];
  /** Stream event id this snapshot is current up to (open `dev/stream` with it to miss nothing and repeat nothing). */
  streamSeq?: number;
  /** Interactive CLI attach metadata (when the session's workspace path is known and allowed). */
  attach?: DevSessionAttachInfo;
  /** Declarative slash commands and skills declared by this session's repository (`.ax/`). */
  plugins?: DevRepoPlugins;
}

export interface StoredStudioSession {
  id: string;
  source: DevSessionSource;
  externalId?: string;
  title: string;
  repoPath: string;
  model: string;
  participants?: string[];
  parentId?: string;
  /** Sub-session an agent proposed: the parent's AI (model id) that asked for it. Its reports wake that AI. */
  reportTo?: string;
  worktree?: boolean;
  branch?: string;
  /** CLI session ids this studio session continues with (`--resume` / `exec resume` / `--conversation`). */
  resume?: Partial<Record<Vendor, string>>;
  unreadMessages?: number;
  createdAt: string;
  updatedAt: string;
  turns: DevTurn[];
  /** The latest collaboration pipeline (persisted with the session so a restart shows it as stopped). */
  collab?: StoredCollab;
  /** 'auto' (default): routine asks are allowed by the shared policy; 'ask': every ask is a card; 'plan': read and plan only. */
  approvalMode?: DevApprovalMode;
  effort?: DevEffort;
  /** See DevSessionSummary.copyOf. */
  copyOf?: 'claude-desktop' | 'antigravity';
  /** The owner started a new conversation here (clearContext): earlier turns are no longer given to the agents. */
  clearedAt?: string;
  /** CLI sessions (`claude:<id>`…) this session ran through before a new conversation: still listed under it only. */
  pastResume?: string[];
  /** Bot-started: auto mode stays inside the session's workspace (no `anywhere`); outside it the owner is asked. */
  confined?: boolean;
  /** Messages the owner sent while the agent was busy: run in order after the current turn. */
  queue?: DevQueuedMessage[];
  /** Persistent registry of owner questions (open ones survive a server/devnode restart). */
  ownerAsks?: DevOwnerAsk[];
  /** `consult_agent`: the consultant's CLI session per (asking vendor → consultant model), so follow-ups continue it. */
  consults?: Record<string, string>;
  /** Provider usage/rate-limit hold persisted across daemon restarts. */
  usageLimit?: DevUsageLimitState;
  /** Consecutive restart-resume attempts on the same interrupted turn (reset on any clean turn or owner message). */
  resumeAttempts?: number;
  /** Owner opted this session into automatic PR CI/review feedback follow-ups. */
  prFeedback?: boolean;
  /** Linked GitHub/Linear issue that seeded this session. */
  issueRef?: DevIssueRef;
  /** Fan-out group id when created as a parallel worktree variant. */
  fanoutId?: string;
  /** Dev Studio project id this session belongs to (inherited by children). */
  projectId?: string;
  /** True for orchestrated child sessions created under a project with `orchestration: 'background'`. */
  background?: boolean;
  /** Optional short kebab-case feature slug grouping child sessions & PRs for the same feature. */
  feature?: string;
  /** Optional worker role for child session deduplication ('implement' | 'review'). */
  workerRole?: DevWorkerRole;
  /** Short hash of the last coordinator orchestration block injected per vendor, so config/model edits re-inject on resumed turns. */
  projectBlockHash?: Partial<Record<Vendor, string>>;
  /** Built-in multi-model auto-orchestration toggle (defaults to `true` on root sessions when omitted). */
  autoOrchestrate?: boolean;
  /** Optional persisted recommended multi-model team snapshot. */
  recommendedTeam?: RecommendedOrchestrationTeam;
}

/** A message waiting for the current turn to end (kept on the server: survives app and daemon restarts). */
export interface DevQueuedMessage {
  id: string;
  text: string;
  /** Attachment ids (as sent with `send`). */
  images?: string[];
  targets?: string[];
  mode?: 'each' | 'relay';
  model?: string;
  at: string;
  /** The folder the owner chose for this message (a send's repoPath override). */
  repoPath?: string;
  /** It could not start (the folder is gone…): it waits for the owner (바로 실행 tries again, 수정·삭제 work as usual). */
  error?: string;
  /** True when queued by a coordinator via `worker_send` (skips owner-only `.ax/` slash expansion). */
  fromAgent?: boolean;
  /** Review turn id when queued by `applyReview` (persisted so dedup survives daemon restarts). */
  reviewTurnId?: string;
  /** Orchestration task reference when queued onto a busy reused child session. */
  orchTask?: { runId: string; taskId: string };
}

// ---- collaboration harness (round 3) ----

export type CollabKind = 'discuss' | 'build' | 'ship';
export type CollabRole = 'implement' | 'review' | 'fix' | 'discuss' | 'summary' | 'test' | 'ship' | 'consult';
export type CollabStage = 'implement' | 'review' | 'fix' | 'test' | 'commit' | 'pr' | 'approval' | 'merged' | 'discuss' | 'summary';
export type CollabStatus = 'running' | 'done' | 'needs_owner' | 'failed' | 'stopped';
export interface CollabStep { stage: CollabStage; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail?: string; at?: string }

/** What apps see (`collab` on summaries/details and `event: collab`). */
export interface DevCollab {
  kind: CollabKind;
  members: string[];
  status: CollabStatus;
  round: number;
  stage: CollabStage;
  steps: CollabStep[];
  title?: string;
  branch?: string;
  prUrl?: string;
  prNumber?: number;
  /** The owner approval card's key: the card's options are `<cardId>:merge` and `<cardId>:hold`. */
  cardId?: string;
  /** One plain Korean line about the current state (why it failed / what it waits for). */
  detail?: string;
  /** Last timestamp the collab pipeline itself changed state (anchors `collab_blocked` TTL independently of session metadata edits). */
  updatedAt?: string;
  /** True when `status` was projected at read time (e.g. external activity or closed PR view) rather than persisted. */
  derived?: boolean;
}

/** Server-side state (never sent as is: see publicCollab). */
export interface StoredCollab extends DevCollab {
  runId: string;
  prompt: string;
  rounds: number;
  maxFixes: number;
  /** See CollabSpec.finish. */
  finish?: boolean;
  /** Started by an automated path (bot/coordinator), not the owner explicitly. */
  automated?: boolean;
  testCommand?: string;
  startedAt: string;
  updatedAt: string;
  /** HEAD when the pipeline started (diffs are taken against it). */
  base?: string;
  /** The branch the repo was on when the pipeline started. */
  origBranch?: string;
  /** CLI session ids per member model, private to this pipeline (the session's own resume ids stay untouched). */
  resume?: Record<string, string>;
  /** ship: the owner approval card (merge happens only on its answer). */
  approval?: {
    token: string;
    expiresAt: string;
    prNumber: number;
    summary: string;
    cardPostedAt?: string;
    decided?: 'merge' | 'hold' | 'cancelled' | 'expired';
    decidedAt?: string;
    /** The repo the PR was made from and the exact commit that was reviewed, tested and pushed (merge is bound to it). */
    repoPath?: string;
    headSha?: string;
    prUrl?: string;
    /** `gh pr merge` is running (a restart in between is reconciled with GitHub, never merged again blindly). */
    merging?: boolean;
  };
}

/** Strips the server-only fields of a pipeline state. */
export function publicCollab(c: StoredCollab | DevCollab | undefined): DevCollab | undefined {
  if (!c) return undefined;
  const out: DevCollab = {
    kind: c.kind, members: [...c.members], status: c.status, round: c.round, stage: c.stage,
    steps: c.steps.map((s) => ({ ...s })),
  };
  for (const k of ['title', 'branch', 'prUrl', 'prNumber', 'cardId', 'detail', 'updatedAt'] as const) {
    const v = c[k];
    if (v !== undefined && v !== '') (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** True when ISO timestamp `candidate` is strictly newer than `baseline` (falls back to lexicographic order if unparseable). */
export function isNewerIso(candidate: string | undefined, baseline: string | undefined): boolean {
  if (!candidate || !baseline) return false;
  const c = Date.parse(candidate);
  const b = Date.parse(baseline);
  if (Number.isFinite(c) && Number.isFinite(b)) return c > b;
  return candidate > baseline;
}

export interface DevDiffFile { path: string; status: 'M' | 'A' | 'D' | 'R' | '?'; additions: number; deletions: number }
export interface DevDiff { stat: string; files: DevDiffFile[]; patch: string; truncated: boolean; git?: DevGitStatus }

export interface DevPRCheckItem { name: string; state: 'success' | 'failure' | 'pending' | 'none'; url?: string }
export interface DevPR {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  url: string;
  headRefName: string;
  baseRefName: string;
  author: string;
  reviewDecision?: string;
  mergeable?: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  checks: { state: 'success' | 'failure' | 'pending' | 'none'; passed: number; failed: number; pending: number; items: DevPRCheckItem[] };
}

export interface DevSimulator { host: HostId; udid: string; name: string; runtime: string; state: string }
export interface DevWebPreview { host: HostId; port: number; url: string; title?: string; cwd?: string; command?: string }

/** Session stream events (`GET dev/stream?session=`). */
export type DevStreamEvent =
  | { type: 'status'; data: { sessionId: string; status: DevSessionStatus } }
  | { type: 'turn'; data: { sessionId: string; turn: DevTurn } }
  | { type: 'delta'; data: { sessionId: string; turnId: string; text: string } }
  | { type: 'tool'; data: { sessionId: string; turnId: string; tool: DevTool } }
  | { type: 'collab'; data: { sessionId: string; collab: DevCollab } }
  | { type: 'permission'; data: { sessionId: string; turnId: string; permission: DevPermission } }
  | { type: 'queue'; data: { sessionId: string; queue: DevQueuedMessage[] } }
  | { type: 'proposal'; data: { sessionId: string; turnId: string; proposal: DevSubsessionProposal } }
  | { type: 'owner_ask'; data: { sessionId: string; turnId: string; ask: DevOwnerAsk } }
  | { type: 'status_note'; data: { sessionId: string; message: string; phase?: string; progress?: number; at: string } };

/** Strips internal-only fields before a turn leaves the server. */
export function publicTurn(t: DevTurn): DevTurn {
  if (!('mirrored' in t)) return t;
  const { mirrored: _m, ...rest } = t;
  return rest;
}
