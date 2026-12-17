import os from 'node:os';
import path from 'node:path';
import { codexSessionsDirOf } from './codex-auth.js';
import type { Vendor } from './types.js';

export type AccountVendor = Vendor | 'codex';
export type AccountId = 'claude-default' | 'gemini-pro' | 'agy-cli' | 'codex-cli' | 'deepseek-api' | 'kimi-api' | (string & {});

export interface Account {
  id: AccountId;
  vendor: AccountVendor;
  planUsd: number;
  label: string;
}

export const ACCOUNTS: readonly Account[] = [
  { id: 'claude-default', vendor: 'claude', planUsd: 0, label: 'Claude CLI' },
  { id: 'gemini-pro', vendor: 'gemini', planUsd: 0, label: 'Gemini CLI' },
];

export const RETIRED_ACCOUNTS: readonly AccountId[] = [];

export function isRetiredAccount(id: string): boolean {
  return (RETIRED_ACCOUNTS as readonly string[]).includes(id);
}

export const MODEL_ACCOUNTS: readonly Account[] = [
  ...ACCOUNTS,
  { id: 'agy-cli', vendor: 'agy', planUsd: 0, label: 'Antigravity CLI' },
  { id: 'codex-cli', vendor: 'codex', planUsd: 0, label: 'Codex CLI' },
  { id: 'deepseek-api', vendor: 'deepseek', planUsd: 0, label: 'DeepSeek API' },
  { id: 'kimi-api', vendor: 'kimi', planUsd: 0, label: 'Moonshot Kimi API' },
];

export function defaultAccountForVendor(vendor: AccountVendor): AccountId | null {
  if (vendor === 'claude') return 'claude-default';
  if (vendor === 'gemini') return 'gemini-pro';
  if (vendor === 'agy') return 'agy-cli';
  if (vendor === 'codex') return 'codex-cli';
  if (vendor === 'deepseek') return 'deepseek-api';
  if (vendor === 'kimi') return 'kimi-api';
  return null;
}

export const CLAUDE_ACCOUNT_IDS = ACCOUNTS.filter((a) => a.vendor === 'claude').map((a) => a.id);

export function claudeConfigDir(home: string, id: AccountId): string {
  return path.join(home, 'accounts', id);
}

export function claudeConfigDirDisplay(id: AccountId): string {
  return `~/.ax-devstudio/accounts/${id}`;
}

export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return codexSessionsDirOf(env.HOME ?? os.homedir(), env);
}
