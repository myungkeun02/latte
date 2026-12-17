/**
 * Clean, generic host/extension hook interfaces for `@ax-devstudio/core`.
 * Replaces closed-source Discord / company / browser-live imports with minimal, strongly-typed contracts.
 */
import type { ApiVendor } from '../llm/types.js';
import { resolveDevModel, type HostId } from './types.js';

// ---- Approval cards (replaces Discord UI cards) ----

export interface ApprovalCardEvent {
  cardId: string;
  host: HostId;
  sessionId: string;
  title: string;
  summary: string;
  repoName: string;
  branch?: string;
  prUrl?: string;
  prNumber?: number;
  hostLabel?: string;
  options: readonly ['merge', 'hold'];
}

export type ApprovalCardPoster = (event: ApprovalCardEvent) => Promise<void>;

export interface ApprovalDecisionResult {
  ok: boolean;
  retry?: boolean;
  text: string;
  sessionId?: string;
}

// ---- Optional browser-live integration ----

export const HANDOFF_REASONS = ['login', 'payment', 'consent', 'captcha', 'check', 'other'] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export interface DevLiveInfo {
  view: 'browser-live';
  url: string;
  reason: HandoffReason;
  at: string;
}

export interface BrowserLiveHub {
  devSessionLive(): { sessionId: string; live: DevLiveInfo } | undefined;
  subscribe(listener: () => void): () => void;
  unavailableReason(): Promise<'stopped' | 'busy' | null>;
  isBusyFor(): boolean;
  state(): { live: boolean; pending?: { url: string; reason: HandoffReason; at: string } };
  offer(url: string, reason: HandoffReason, origin?: { devSessionId?: string }): boolean;
  dropDevSessionPending(sessionId: string): void;
}

// ---- Optional external automation / work hooks ----

export interface BotWork {
  id: string;
  sessionId: string;
  phase: string;
  title: string;
  by: string;
  byName?: string;
  project?: string;
  detail?: string;
  prUrl?: string;
  updatedAt: string;
}

export interface BotTriggerProposal {
  id: string;
  status: string;
  source: string;
  title: string;
  project?: string;
  botName: string;
  summary: string;
  createdAt: string;
}

// ---- Auto-archive config ----

export interface AutoArchiveConfig {
  enabled?: boolean;
  dryRun?: boolean;
  failureGraceMinutes?: number;
  mergedGraceMinutes?: number;
  noPrGraceMinutes?: number;
  idleHours?: number;
  unknownNoticeHours?: number;
  unarchiveWindowDays?: number;
  maxArchivesPerSweep?: number;
  intervalSec?: number;
}

// ---- Optional model table (for hub-api-proxy extra allowlists) ----

export interface ModelTableEntry {
  vendor?: string;
  model?: string;
}

export interface ModelTable {
  S?: Partial<Record<ApiVendor, ModelTableEntry>>;
  A?: Partial<Record<ApiVendor, ModelTableEntry>>;
  B?: Partial<Record<ApiVendor, ModelTableEntry>>;
  C?: Partial<Record<ApiVendor, ModelTableEntry>>;
  candidates?: Partial<Record<'S' | 'A' | 'B' | 'C', readonly ModelTableEntry[]>>;
  purposeModels?: Record<string, { spec: ModelTableEntry }>;
  pinnedModels?: Record<string, ModelTableEntry>;
}

// ---- Model family classification (cross-model review helpers) ----

export type ModelFamily = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'moonshot' | 'opencode' | 'xai' | 'alibaba';

export function modelFamily(modelId: string): ModelFamily {
  const m = resolveDevModel(modelId);
  if (m.vendor === 'claude') return 'anthropic';
  if (m.vendor === 'codex') return 'openai';
  if (m.vendor === 'deepseek') return 'deepseek';
  if (m.vendor === 'kimi') return 'moonshot';
  if (m.vendor === 'gemini') return 'google';
  if (m.vendor === 'grok') return 'xai';
  if (m.vendor === 'qwen') return 'alibaba';
  if (m.vendor === 'agy') return /claude|opus|sonnet|haiku/i.test(m.model) ? 'anthropic' : 'google';
  if (/claude|opus|sonnet|haiku/i.test(m.model)) return 'anthropic';
  if (/deepseek/i.test(m.model)) return 'deepseek';
  if (/kimi|moonshot/i.test(m.model)) return 'moonshot';
  if (/gemini|gemma/i.test(m.model)) return 'google';
  if (/gpt|codex|\bo[134]\b/i.test(m.model)) return 'openai';
  if (/grok/i.test(m.model)) return 'xai';
  if (/qwen/i.test(m.model)) return 'alibaba';
  return 'opencode';
}

export const FAMILY_KO: Record<ModelFamily, string> = {
  anthropic: 'Claude',
  openai: 'Codex',
  google: 'Gemini',
  deepseek: 'DeepSeek',
  moonshot: 'Kimi',
  opencode: 'OpenCode',
  xai: 'Grok',
  alibaba: 'Qwen',
};
