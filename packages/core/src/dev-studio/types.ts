/** Multi-model Dev Studio types shared by the scanner, runner, hub, and views API. */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedOptionalAcpVendors } from './agents/acp-registry.js';
import type { EffectiveReviewVerdict, EvidenceAssessment, QualityVerdict, SpecVerdict, TaskKind, WorkerVerdict } from './worker-result.js';
import type { DevLiveInfo } from './external-hooks.js';
import { formatModelDisplayName, getLiveModelCatalog } from './model-catalog.js';
import { codexHomeDir } from '../llm/codex-auth.js';

export type AcpVendor = 'agy' | 'opencode' | 'gemini' | 'kimi' | 'grok' | 'cursor' | 'copilot' | 'qwen';
export type Vendor = 'claude' | 'codex' | 'deepseek' | AcpVendor;
export type HostId = string;
export type DevSessionSource = 'studio' | 'claude-code' | 'codex' | 'antigravity';
export type DevSessionStatus = 'idle' | 'running' | 'reviewing' | 'error';

export interface DevModelOption { id: string; label: string; vendor: Vendor; model: string; summary: string }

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

const byId = (list: readonly DevModelOption[], id: string): DevModelOption => list.find((m) => m.id === id)!;
const CLAUDE_OPUS = byId(DEV_MODELS, 'claude:opus');
const CLAUDE_SONNET = byId(DEV_MODELS, 'claude:sonnet');
const CLAUDE_HAIKU = byId(DEV_MODELS, 'claude:haiku');
const AGY_NEON_HIGH = byId(DEV_MODELS, 'agy:gemini-4-neon-high');
const AGY_NEON_MED = byId(DEV_MODELS, 'agy:gemini-4-neon-medium');
const CODEX_DEFAULT = byId(DEV_MODELS, 'codex:default');
const OPENCODE_DEFAULT = byId(OPENCODE_DEV_MODELS, 'opencode:default');
const OPENCODE_DEEPSEEK_FLASH = byId(OPENCODE_DEV_MODELS, 'opencode:opencode-go/deepseek-v4.1-flash');
const OPENCODE_DEEPSEEK_PRO = byId(OPENCODE_DEV_MODELS, 'opencode:opencode-go/deepseek-v4-pro');
const OPENCODE_KIMI_PRO = byId(OPENCODE_DEV_MODELS, 'opencode:opencode-go/kimi-k3.1-pro');

const acpDefault = (vendor: AcpVendor, label: string, org: string): readonly DevModelOption[] => [
  { id: `${vendor}:default`, label, vendor, model: '', summary: `${org} · ACP 코딩 에이전트` },
];

export const ACP_CLI_DEV_MODELS: Readonly<Partial<Record<AcpVendor, readonly DevModelOption[]>>> = {
  opencode: OPENCODE_DEV_MODELS,
  gemini: acpDefault('gemini', 'Gemini CLI (ACP)', 'Google Gemini CLI'),
  kimi: acpDefault('kimi', 'Kimi CLI (ACP)', 'Moonshot Kimi CLI'),
  grok: acpDefault('grok', 'Grok CLI (ACP)', 'xAI Grok CLI'),
  cursor: acpDefault('cursor', 'Cursor Agent (ACP)', 'Cursor CLI'),
  copilot: acpDefault('copilot', 'GitHub Copilot (ACP)', 'GitHub Copilot CLI'),
  qwen: acpDefault('qwen', 'Qwen Code (ACP)', 'Alibaba Qwen Code CLI'),
};

export const API_CHAT_DEV_MODELS: Readonly<Record<'deepseek' | 'kimi', readonly DevModelOption[]>> = {
  deepseek: [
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
  ...Object.entries(ACP_CLI_DEV_MODELS).flatMap(([k, v]) => (k === 'opencode' ? [] : (v ?? []))),
];

export const DEV_VENDORS: readonly Vendor[] = ['claude', 'codex', 'agy', 'opencode', 'deepseek', 'kimi', 'gemini', 'grok', 'cursor', 'copilot', 'qwen'];
const MODEL_ID_RE = /^(claude|codex|agy|opencode|deepseek|kimi|gemini|grok|cursor|copilot|qwen):([A-Za-z0-9][A-Za-z0-9._-]{0,79}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}){0,3})$/;
const VENDOR_PREFIX_LABEL: Record<Vendor, string> = {
  claude: 'Claude', codex: 'Codex', agy: 'agy', opencode: 'OpenCode', deepseek: 'DeepSeek',
  kimi: 'Kimi', gemini: 'Gemini', grok: 'Grok', cursor: 'Cursor', copilot: 'Copilot', qwen: 'Qwen',
};

export const CODEX_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function sanitizeCodexModelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return CODEX_MODEL_NAME_RE.test(trimmed) ? trimmed : undefined;
}

export function readCodexConfiguredModel(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const raw = fsSync.readFileSync(path.join(codexHomeDir(userHome, env), 'config.toml'), 'utf8');
    const top = raw.split(/^\s*\[/m)[0] ?? '';
    const m = /^\s*model\s*=\s*"([^"\r\n]+)"\s*$/m.exec(top);
    return sanitizeCodexModelName(m?.[1]) ?? null;
  } catch {
    return null;
  }
}

export function codexConfiguredModel(userHome = os.homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  return readCodexConfiguredModel(userHome, env);
}

function codexLabelFor(modelName: string): string {
  const formatted = formatModelDisplayName(modelName);
  return formatted ? `Codex · ${formatted}` : `Codex ${modelName}`;
}

function codexDefaultOption(): DevModelOption {
  const codex = readCodexConfiguredModel();
  return codex ? { ...CODEX_DEFAULT, label: codexLabelFor(codex) } : CODEX_DEFAULT;
}

export interface DevModelsOpts {
  installedAcp?: readonly AcpVendor[];
  apiVendors?: readonly ('deepseek' | 'kimi')[];
  codexEnabled?: boolean;
  codexModel?: string | null;
}

export function devModels(userHome?: string, opts?: DevModelsOpts): DevModelOption[] {
  const effectiveHome = userHome ?? os.homedir();
  const snapshot = getLiveModelCatalog();
  const live = snapshot && snapshot.userHome === effectiveHome ? snapshot : null;

  const out: DevModelOption[] = [];
  const seen = new Set<string>();
  const add = (list: readonly DevModelOption[] | undefined) => {
    for (const m of list ?? []) {
      if (!seen.has(m.id)) { seen.add(m.id); out.push({ ...m }); }
    }
  };

  add(live?.claudeModels.length ? live.claudeModels : DEV_MODELS.filter((m) => m.vendor === 'claude'));
  add(live?.agyModels.length ? live.agyModels : DEV_MODELS.filter((m) => m.vendor === 'agy'));

  if (opts?.codexEnabled !== false) {
    const codex = opts?.codexModel !== undefined
      ? opts.codexModel
      : (readCodexConfiguredModel(effectiveHome) ?? live?.codexModel ?? null);
    add([codex ? { ...CODEX_DEFAULT, id: `codex:${codex}`, label: codexLabelFor(codex), model: codex } : CODEX_DEFAULT]);
  }

  const installed = opts?.installedAcp ?? (live ? live.installedOptionalAcp : installedOptionalAcpVendors(effectiveHome));
  for (const v of installed) {
    if (v === 'opencode') {
      add([OPENCODE_DEFAULT]);
      add(live?.opencodeModels.length ? live.opencodeModels : OPENCODE_DEV_MODELS.slice(1));
    } else {
      add(ACP_CLI_DEV_MODELS[v]);
    }
  }
  for (const v of opts?.apiVendors ?? []) add(API_CHAT_DEV_MODELS[v]);
  return out;
}

const DEEPSEEK_FLASH_ALIAS_RE = /^(?:deepseek(?:[:\s._-]+deepseek)?(?:[-_\s]*v?(?:4\.1|4)(?:[-_\s]*(?:flash|pro))?|[-_\s]*(?:flash|chat|pro))?|v?4\.1[-_\s]*(?:flash|pro)|(?:딥\s*시크|딥\s*식)(?:[\s._-]*v?(?:4(?:\.1)?)(?:[\s._-]*(?:플래시|flash|프로|pro))?|[\s._-]*(?:플래시|flash|chat|프로|pro))?)$/i;
const CANONICAL_DEEPSEEK_API_RE = /^deepseek:(?:deepseek-flash|deepseek-chat|deepseek-reasoner)$/i;

export function resolveSpokenDevModel(raw: string | undefined): DevModelOption | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || CANONICAL_DEEPSEEK_API_RE.test(trimmed)) return undefined;
  if (DEEPSEEK_FLASH_ALIAS_RE.test(trimmed)) return /pro|프로/i.test(trimmed) ? OPENCODE_DEEPSEEK_PRO : OPENCODE_DEEPSEEK_FLASH;
  return undefined;
}

function normalizeOpenCodeModel(name: string): DevModelOption | undefined {
  const lower = name.toLowerCase();
  const exact = [...(getLiveModelCatalog()?.opencodeModels ?? []), ...OPENCODE_DEV_MODELS]
    .find((m) => m.model && m.model.toLowerCase() === lower);
  if (exact) return exact;
  if (/kimi|moonshot/i.test(lower)) return OPENCODE_KIMI_PRO;
  if (/deepseek/i.test(lower)) return /pro/i.test(lower) ? OPENCODE_DEEPSEEK_PRO : OPENCODE_DEEPSEEK_FLASH;
  return undefined;
}

export function resolveDevModel(id: string | undefined): DevModelOption {
  if (!id) return CLAUDE_OPUS;
  if (id === 'agy:gemini-3.5-pro') return AGY_NEON_HIGH;
  if (id === 'agy:gemini-3.5-flash') return AGY_NEON_MED;
  if (id === 'codex:default') return codexDefaultOption();

  const live = getLiveModelCatalog();
  if (live) {
    const hit = live.claudeModels.find((m) => m.id === id)
      ?? live.agyModels.find((m) => m.id === id)
      ?? live.opencodeModels.find((m) => m.id === id);
    if (hit) return hit;
  }
  const known = ALL_KNOWN_DEV_MODELS.find((m) => m.id === id);
  if (known) return known;
  const spoken = resolveSpokenDevModel(id);
  if (spoken) return spoken;
  if ((DEV_VENDORS as readonly string[]).includes(id)) return defaultModelForVendor(id as Vendor);

  const m = MODEL_ID_RE.exec(id);
  if (!m) return CLAUDE_OPUS;
  const vendor = m[1] as Vendor;
  const name = m[2]!;
  if (vendor === 'claude') return name.includes('haiku') ? CLAUDE_HAIKU : name.includes('sonnet') ? CLAUDE_SONNET : CLAUDE_OPUS;
  if (vendor === 'codex') {
    return name === 'default'
      ? codexDefaultOption()
      : { id, label: codexLabelFor(name), vendor: 'codex', model: name, summary: CODEX_DEFAULT.summary };
  }
  if (vendor === 'opencode') {
    return normalizeOpenCodeModel(name)
      ?? (name === 'default'
        ? OPENCODE_DEFAULT
        : { id, label: `OpenCode · ${formatModelDisplayName(name)}`, vendor: 'opencode', model: name, summary: 'OpenCode CLI · ACP 코딩 에이전트' });
  }
  if (name === 'default') return defaultModelForVendor(vendor);
  return { id, label: `${VENDOR_PREFIX_LABEL[vendor]} ${name}`, vendor, model: name, summary: '' };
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
  return ACP_CLI_DEV_MODELS[vendor]?.[0] ?? CLAUDE_OPUS;
}

export function isDirectApiModel(model: Pick<DevModelOption, 'vendor' | 'model'>): boolean {
  return model.vendor === 'deepseek' || (model.vendor === 'kimi' && Boolean(model.model.trim()));
}

export function defaultReviewerFor(executorId: string | undefined): DevModelOption {
  return resolveDevModel(executorId).vendor === 'claude' ? AGY_NEON_HIGH : CLAUDE_OPUS;
}

export type DevHostHealth = 'healthy' | 'degraded' | 'offline';
export interface DevHost {
  id: HostId; label: string; online: boolean; lastSeenAt?: string; latencyMs?: number;
  activeAgents?: number; uptimeSec?: number; health?: DevHostHealth; lastError?: string;
  consecutiveFailures?: number; codexEnabled?: boolean; codexModel?: string;
  loadAvg1m?: number; cpuCount?: number; totalMemMb?: number; freeMemMb?: number;
}

export interface DevRepoInfo { id: string; name: string; path: string; host?: HostId; branch: string; dirtyCount: number; remote?: string }
export interface DevReviewIssue { severity: 'high' | 'medium' | 'low'; file?: string; detail: string }
export interface DevReviewPayload { verdict: 'approved' | 'changes_requested' | 'comment'; summary: string; issues: DevReviewIssue[]; targetTurnId?: string }

export interface DevTool {
  id: string; name: string; summary: string; input?: string; output?: string;
  status: 'running' | 'done' | 'error'; subagentId?: string; textAt?: number; diff?: string;
}

export interface DevSubagent { id: string; title: string; model?: string; status: 'idle' | 'running'; turnCount: number; lastLine: string; updatedAt?: string }

export interface DevTurnUsage {
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number;
  reasoningTokens?: number; costUsd?: number; estKrw?: number; durationMs?: number;
  contextTokens?: number; contextWindow?: number; account?: string;
}

export interface DevRateLimitWindow { utilization: number; resetsAt?: number; estimated?: boolean }
export interface DevRateLimitReading {
  vendor: Vendor; account?: string; status?: string;
  fiveHour?: DevRateLimitWindow; sevenDay?: DevRateLimitWindow; raw?: unknown; at: string;
}

export type DevApprovalMode = 'auto' | 'ask' | 'plan';
export const DEV_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type DevEffort = typeof DEV_EFFORTS[number];

export interface DevTurnAttachment { id: string; name: string; contentType: string; size?: number; url: string; kind?: 'image' | 'file' }

export interface DevTurn {
  id: string; role: 'user' | 'assistant' | 'review' | 'tool' | 'system' | 'message';
  model?: string; vendor?: Vendor | string; text: string; at: string;
  status?: 'running' | 'done' | 'error'; aborted?: boolean; interrupted?: boolean;
  diffStat?: string; tools?: DevTool[];
  images?: { id: string; url: string; name?: string; contentType?: string; size?: number; kind?: 'image' | 'file' }[];
  attachments?: DevTurnAttachment[];
  from?: { sessionId: string; title: string; host: HostId };
  review?: DevReviewPayload; usage?: DevTurnUsage;
  collabRole?: CollabRole; to?: string[]; agree?: boolean;
  permissions?: DevPermission[]; proposals?: DevSubsessionProposal[]; ownerAsks?: DevOwnerAsk[];
  mirrored?: boolean; fromReport?: boolean; automated?: boolean; self?: boolean;
}

export interface DevPermission {
  id: string; tool: string; title: string; detail?: string;
  kind: 'edit' | 'execute' | 'read' | 'fetch' | 'other';
  state: 'pending' | 'allowed' | 'denied' | 'expired';
  forSession?: boolean; auto?: boolean; sandboxed?: boolean; reason?: string; at: string;
}

export type DevWorkerRole = 'implement' | 'review' | 'formalize' | 'perf';

export interface DevSubsessionProposal {
  id: string; title: string; brief: string; model: string; worktree: boolean;
  feature?: string; role?: DevWorkerRole; branch?: string;
  state: 'pending' | 'created' | 'declined' | 'expired'; childId?: string; at: string;
}

export interface DevOwnerAsk {
  id: string; question: string; options?: string[]; allowText?: boolean; urgent?: boolean;
  state: 'pending' | 'answered' | 'expired'; answer?: string; choice?: string;
  sessionId?: string; askerTitle?: string; parentSessionId?: string; parentTitle?: string;
  model?: string; at: string; answeredAt?: string; expiresAt?: string;
}

export interface DevOpenAsk extends DevOwnerAsk { sessionId: string; host?: HostId }
export interface DevRepoCommandSummary { name: string; description: string; argsHint?: string; model?: string; readOnly?: boolean }
export interface DevRepoSkillSummary { name: string; description: string; file: string }
export interface DevRepoPlugins { name?: string; description?: string; commands: DevRepoCommandSummary[]; skills: DevRepoSkillSummary[] }

export interface DevUsageLimitState {
  vendor: Vendor; model: string; kind: 'quota' | 'rate_limit'; reason: string;
  hitAt: string; resetsAt: string; autoContinue: boolean; attempts: number; maxAttempts: number;
  fallbackModel?: string; fallbackReason?: string;
}

export interface DevOrchestrationTaskSummary {
  kind?: TaskKind;
  workerVerdict?: WorkerVerdict;
  evidenceStatus?: EvidenceAssessment;
  evidenceFlagged?: boolean;
  evidenceReason?: string;
  emptyPatch?: boolean;
  hasDiffChanges?: boolean;
  toolSummary?: string;
  reviewVerdict?: EffectiveReviewVerdict;
  reviewVerified?: boolean;
  specVerdict?: SpecVerdict;
  qualityVerdict?: QualityVerdict;
  reviewedHead?: string;
  outOfScopeNotes?: string[];
  id: string; title: string; status: 'pending' | 'ready' | 'dispatched' | 'completed' | 'failed' | 'blocked';
  attempts: number; maxAttempts: number; deps: string[]; workerSessionId?: string;
  feature?: string; role?: DevWorkerRole; reused?: boolean; branch?: string; repo?: string; model?: string; error?: string;
  offloadedTo?: string;
}

export interface DevOrchestrationSummary {
  runId: string; objective: string; status: 'running' | 'completed' | 'failed' | 'stopped';
  total: number; done: number; active: number; failed: number; blocked: number;
  completedAt?: string; tasks?: DevOrchestrationTaskSummary[];
}

export interface DevPrLink { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; checks: 'success' | 'failure' | 'pending' | 'none'; url: string }
export interface DevIssueRef { source: 'github' | 'linear'; identifier: string; number?: number; url: string; title?: string }
export interface DevIssueLabel { name: string; color?: string }

export interface DevIssue {
  source: 'github' | 'linear'; id: string; number?: number; identifier: string; title: string;
  body?: string; state: string; url: string; author?: string; labels: DevIssueLabel[];
  assignees: string[]; updatedAt: string; priority?: number; suggestedBranch?: string; linkedSessionId?: string;
}

export interface DevIssueList { issues: DevIssue[]; linearEnabled: boolean; linearError?: string; githubError?: string }

export type DevFanoutStatus = 'running' | 'ready' | 'picked' | 'merged' | 'discarded';
export interface DevFanoutVariant {
  sessionId: string; model: string; branch: string; worktreePath: string;
  status: 'running' | 'done' | 'error' | 'picked' | 'discarded'; pickedHunks?: number; error?: string;
}
export interface DevFanoutGroup {
  id: string; host?: HostId; title: string; prompt: string; repoPath: string;
  baseRef?: string; baseSha?: string; branchPrefix?: string; status: DevFanoutStatus;
  winnerSessionId?: string; variants: DevFanoutVariant[]; createdAt: string; updatedAt: string;
}
export interface DevFanoutSummary { groupId: string; variantCount: number; status: DevFanoutStatus; isWinner?: boolean }
export interface DevFanoutCompareVariant { variant: DevFanoutVariant; session?: DevSessionSummary; diff: DevDiff }
export interface DevFanoutCompare { group: DevFanoutGroup; variants: DevFanoutCompareVariant[] }

export interface DevGitStatus {
  branch: string; upstream?: string; ahead: number; behind: number;
  staged: number; unstaged: number; untracked: number; clean: boolean;
}

export const DEV_BROWSER_SHOW_REASONS = ['login', 'captcha', 'payment', 'check', 'other'] as const;
export type DevBrowserShowReason = (typeof DEV_BROWSER_SHOW_REASONS)[number];
export type DevSessionLive = DevLiveInfo;
export interface DevBrowserShowRequest { url: string; reason: DevBrowserShowReason; note?: string }
export type DevBrowserShowResult =
  | { ok: true; live: DevSessionLive; message: string }
  | { ok: false; code: 'disabled' | 'busy' | 'stopped' | 'invalid'; message: string };
export type DevBrowserShowHandler = (sessionId: string, req: DevBrowserShowRequest) => Promise<DevBrowserShowResult>;

export interface DevChildReportPayload {
  parentId: string; childId: string; childTitle: string; childBranch?: string; childHost?: HostId;
  reportId: string; messageText: string; wakeText: string; to?: string; update?: boolean;
}
export type DevChildReportSender = (payload: DevChildReportPayload) => Promise<boolean | void>;

export interface DevCleanupChildrenRequest { dryRun: boolean; olderThanMinutes?: number }
export type DevCleanupChildrenHandler = (sessionId: string, req: DevCleanupChildrenRequest) => Promise<string>;

export interface DevCiWaitSummary {
  id: string; prNumber: number; repo: string; prUrl?: string; note?: string;
  registeredAt: string; source: 'tool' | 'auto'; lastState?: 'pending' | 'no_checks' | 'error'; lastCheckedAt?: string;
}
export interface DevWaitForCiRequest {
  pr: number | string; repo?: string; note?: string; source?: 'tool' | 'auto';
  repoPath?: string; repoRemote?: string; model?: string;
}
export interface DevWaitForCiResult { ok: boolean; wait?: DevCiWaitSummary; duplicate?: boolean; message: string }
export type DevWaitForCiHandler = (sessionId: string, req: DevWaitForCiRequest) => Promise<DevWaitForCiResult>;

export interface RecommendedOrchestrationTeam { coordinator: string; ui: string[]; backend: string[]; review: string[] }

export interface DevSessionSummary {
  id: string; host?: HostId; source: DevSessionSource; title: string;
  repoName: string; repoPath: string; repoRemote?: string; branch?: string;
  model: string; participants?: string[]; status: DevSessionStatus;
  updatedAt: string; createdAt?: string; turnCount: number; lastLine: string;
  parentId?: string; worktree?: boolean; pr?: DevPrLink; unreadMessages?: number;
  backgroundTasks?: number;
  waiting?: { kind: 'permission' | 'proposal' | 'owner_ask'; id: string; title: string; count: number; since?: string };
  openAsks?: number; latestAsk?: DevOwnerAsk; statusNote?: string; stalledSince?: string;
  approvalMode?: DevApprovalMode; effort?: DevEffort;
  copyOf?: 'claude-desktop' | 'antigravity'; remoteUrl?: string; continuedIn?: string;
  clearedAt?: string; confined?: boolean; queue?: DevQueuedMessage[]; deletable?: boolean;
  collab?: DevCollab; lastTurnStatus?: 'done' | 'error' | 'stopped'; resumable?: boolean;
  usageLimit?: DevUsageLimitState; orchestration?: DevOrchestrationSummary;
  prFeedback?: boolean; issueRef?: DevIssueRef; fanoutId?: string; fanout?: DevFanoutSummary;
  projectId?: string; projectMain?: true; background?: boolean; feature?: string;
  workerRole?: DevWorkerRole; headless?: boolean; live?: DevSessionLive;
  ciWaits?: DevCiWaitSummary[]; autoOrchestrate?: boolean; recommendedTeam?: RecommendedOrchestrationTeam;
}

export interface DevSessionAttachInfo { cwd: string; vendor: Vendor; cliSessionId?: string; command: string; resumable: boolean }

export interface DevSessionDetail extends DevSessionSummary {
  turns: DevTurn[]; firstIndex: number; hasMore: boolean;
  gitStatus: string; gitDiffStat: string; gitDiff: string;
  subagents?: DevSubagent[]; streamSeq?: number; attach?: DevSessionAttachInfo; plugins?: DevRepoPlugins;
}

export interface StoredStudioSession {
  id: string; source: DevSessionSource; externalId?: string; title: string; repoPath: string;
  model: string; participants?: string[]; parentId?: string; reportTo?: string;
  worktree?: boolean; branch?: string; resume?: Partial<Record<Vendor, string>>;
  unreadMessages?: number; createdAt: string; updatedAt: string; turns: DevTurn[];
  collab?: StoredCollab; approvalMode?: DevApprovalMode; effort?: DevEffort;
  copyOf?: 'claude-desktop' | 'antigravity'; clearedAt?: string; pastResume?: string[];
  confined?: boolean; queue?: DevQueuedMessage[]; ownerAsks?: DevOwnerAsk[];
  consults?: Record<string, string>; usageLimit?: DevUsageLimitState; resumeAttempts?: number;
  prFeedback?: boolean; issueRef?: DevIssueRef; fanoutId?: string; projectId?: string;
  background?: boolean; feature?: string; workerRole?: DevWorkerRole;
  projectBlockHash?: Partial<Record<Vendor, string>>;
  autoOrchestrate?: boolean; recommendedTeam?: RecommendedOrchestrationTeam;
}

export interface DevQueuedMessage {
  id: string; text: string; images?: string[]; targets?: string[]; mode?: 'each' | 'relay';
  model?: string; at: string; repoPath?: string; error?: string; fromAgent?: boolean;
  reviewTurnId?: string; orchTask?: { runId: string; taskId: string };
}

export type CollabKind = 'discuss' | 'build' | 'ship';
export type CollabRole = 'implement' | 'review' | 'fix' | 'discuss' | 'summary' | 'test' | 'ship' | 'consult';
export type CollabStage = 'implement' | 'review' | 'fix' | 'test' | 'commit' | 'pr' | 'approval' | 'merged' | 'discuss' | 'summary';
export type CollabStatus = 'running' | 'done' | 'needs_owner' | 'failed' | 'stopped';
export interface CollabStep { stage: CollabStage; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail?: string; at?: string }

export interface DevCollab {
  kind: CollabKind; members: string[]; status: CollabStatus; round: number; stage: CollabStage;
  steps: CollabStep[]; title?: string; branch?: string; prUrl?: string; prNumber?: number;
  cardId?: string; detail?: string; updatedAt?: string; derived?: boolean;
}

export interface StoredCollab extends DevCollab {
  runId: string; prompt: string; rounds: number; maxFixes: number; finish?: boolean;
  automated?: boolean; testCommand?: string; startedAt: string; updatedAt: string;
  base?: string; origBranch?: string; resume?: Record<string, string>;
  approval?: {
    token: string; expiresAt: string; prNumber: number; summary: string; cardPostedAt?: string;
    decided?: 'merge' | 'hold' | 'cancelled' | 'expired'; decidedAt?: string;
    repoPath?: string; headSha?: string; prUrl?: string; merging?: boolean;
  };
}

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

export function isNewerIso(candidate: string | undefined, baseline: string | undefined): boolean {
  if (!candidate || !baseline) return false;
  const c = Date.parse(candidate);
  const b = Date.parse(baseline);
  return Number.isFinite(c) && Number.isFinite(b) ? c > b : candidate > baseline;
}

export interface DevDiffFile { path: string; status: 'M' | 'A' | 'D' | 'R' | '?'; additions: number; deletions: number }
export interface DevDiff { stat: string; files: DevDiffFile[]; patch: string; truncated: boolean; git?: DevGitStatus }
export interface DevPRCheckItem { name: string; state: 'success' | 'failure' | 'pending' | 'none'; url?: string }

export interface DevPR {
  number: number; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean; url: string;
  headRefName: string; baseRefName: string; author: string; reviewDecision?: string; mergeable?: string;
  updatedAt: string; additions: number; deletions: number;
  checks: { state: 'success' | 'failure' | 'pending' | 'none'; passed: number; failed: number; pending: number; items: DevPRCheckItem[] };
}

export interface DevSimulator { host: HostId; udid: string; name: string; runtime: string; state: string }
export interface DevWebPreview { host: HostId; port: number; url: string; title?: string; cwd?: string; command?: string }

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

export function publicTurn(t: DevTurn): DevTurn {
  if (!('mirrored' in t)) return t;
  const { mirrored: _m, ...rest } = t;
  return rest;
}
