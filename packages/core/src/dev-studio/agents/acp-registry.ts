/**
 * Declarative registry for ACP-speaking coding CLIs (JSON-RPC 2.0 over stdio).
 * Adding a new ACP-compatible CLI is a single small entry here — launch flags, env, permission mode ids,
 * and install paths live in one place while `AcpConnection` handles keep-alive, cancel, usage, and policy.
 *
 * Adapted from Orca's ACP launch registry (stablyai/orca, MIT: src/main/acp/launch/acp-launch-registry.ts,
 * src/main/acp/acp-dialects/opencode-dialect.ts, src/main/gemini/gemini-acp-launch-spec.ts,
 * src/main/kimi/kimi-acp-launch-spec.ts, src/main/cursor/cursor-acp-launch-spec.ts,
 * src/main/copilot/copilot-acp-launch-spec.ts, src/main/qwen-code/qwen-code-acp-launch-spec.ts).
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyBin } from '../../llm/agy.js';
import type { AcpVendor } from '../types.js';
import type { AgentSpec } from './types.js';

export interface AcpCliSpec {
  readonly vendor: AcpVendor;
  readonly label: string;
  readonly command: string;
  /** Optional environment variable overriding the binary path (e.g. OPENCODE_BIN). */
  readonly envBin?: string;
  /** Extra directories to probe beyond ~/.local/bin and /opt/homebrew/bin. */
  readonly extraDirs?: (home: string) => string[];
  /** CLI arguments to launch the ACP stdio server. */
  readonly args: (spec: AgentSpec) => string[];
  /** Process env additions/overrides for clean non-interactive ACP behavior (static or per-spec). */
  readonly env?: Readonly<Record<string, string | undefined>> | ((spec: AgentSpec) => Readonly<Record<string, string | undefined>>);
  /**
   * True when the CLI enforces read-only/plan mode via ACP `modes` or a CLI flag/env override
   * (agy, opencode, gemini). CLIs without native enforcement refuse read-only/plan sessions safely.
   */
  readonly supportsReadOnly?: boolean;
  /**
   * True when AX explicitly enforces interactive Ask approval mode (preventing user-level auto-approve/yolo
   * configs from bypassing `askPermission`). CLIs without verified enforcement require `bypass` sessions.
   */
  readonly supportsAskMode?: boolean;
  /**
   * True when the CLI itself receives a bypass flag in `args` (agy `--dangerously-skip-permissions`,
   * grok `--always-approve`). False when full-access bypass approves individual `session/request_permission`
   * calls inside `AcpConnection` (OpenCode, Gemini, Cursor, Copilot, Qwen, Kimi).
   */
  readonly bypassFlag?: boolean;
  /** ACP `session/set_mode` mode ids; omitted when the CLI manages modes via flags/config instead. */
  readonly modes?: { readonly default: string; readonly plan: string };
  /** `agy` JSON-encodes individual string args and uses CommandLine/Cwd; `standard` uses rawInput.command/cwd. */
  readonly argStyle?: 'agy' | 'standard';
  /** Custom binary resolver (used by agy to share `resolveAgyBin`). */
  readonly resolveBin?: () => string;
  /** Normalizes provider-specific `rawOutput` shapes (e.g. OpenCode `rawOutput.metadata.output`). */
  readonly extractOutput?: (rawOutput: unknown) => string;
  /** Exact MCP tool naming format emitted by this CLI (prevents auto-allowing same-named tools from other servers). */
  readonly mcpToolName?: (server: string, tool: string) => string;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function openCodeOutput(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  const r = rec(rawOutput);
  if (typeof r.output === 'string') return r.output;
  if (typeof r.stdout === 'string') return r.stdout;
  const meta = rec(r.metadata);
  if (typeof meta.output === 'string') return meta.output;
  return rawOutput !== undefined ? JSON.stringify(rawOutput) : '';
}

export const ACP_CLI_REGISTRY: Readonly<Record<AcpVendor, AcpCliSpec>> = {
  agy: {
    vendor: 'agy',
    label: 'Antigravity',
    command: 'agy',
    resolveBin: resolveAgyBin,
    args: (spec) => (spec.bypass && !spec.readOnly && !spec.plan ? ['acp', '--dangerously-skip-permissions'] : ['acp']),
    bypassFlag: true,
    supportsReadOnly: true,
    supportsAskMode: true,
    modes: { default: 'accept-edits', plan: 'plan' },
    argStyle: 'agy',
    mcpToolName: (server, tool) => `mcp_${server}_${tool}`,
  },
  opencode: {
    vendor: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    envBin: 'OPENCODE_BIN',
    extraDirs: (home) => [path.join(home, '.opencode', 'bin')],
    // OpenCode ACP has no CLI bypass flag; bypass mode auto-approves permission requests per call.
    // Force OPENCODE_PERMISSION so non-bypass sessions always ask AX instead of silently editing/running bash.
    args: () => ['acp'],
    env: (spec) => ({
      OPENCODE_CLIENT: 'acp',
      OPENCODE_ENABLE_QUESTION_TOOL: 'false',
      ...(spec.readOnly || spec.plan
        ? { OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","webfetch":"deny"}' }
        : !spec.bypass
          ? { OPENCODE_PERMISSION: '{"edit":"ask","bash":"ask","webfetch":"ask"}' }
          : {}),
    }),
    bypassFlag: false,
    supportsReadOnly: true,
    supportsAskMode: true,
    modes: { default: 'build', plan: 'plan' },
    argStyle: 'standard',
    extractOutput: openCodeOutput,
    mcpToolName: (server, tool) => `${server}_${tool}`,
  },
  gemini: {
    vendor: 'gemini',
    label: 'Gemini CLI',
    command: 'gemini',
    envBin: 'GEMINI_BIN',
    args: (spec) => ['--acp', '--approval-mode', spec.readOnly || spec.plan ? 'plan' : 'default'],
    // Prevent headless Gemini CLI from attempting to open an interactive browser window.
    env: { NO_BROWSER: 'true' },
    bypassFlag: false,
    supportsReadOnly: true,
    supportsAskMode: true,
    argStyle: 'standard',
  },
  kimi: {
    vendor: 'kimi',
    label: 'Kimi CLI',
    command: 'kimi',
    envBin: 'KIMI_BIN',
    extraDirs: (home) => [path.join(home, '.kimi-code', 'bin')],
    args: () => ['acp'],
    env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    bypassFlag: false,
    argStyle: 'standard',
  },
  grok: {
    vendor: 'grok',
    label: 'Grok',
    command: 'grok',
    envBin: 'GROK_BIN',
    extraDirs: (home) => [path.join(home, '.grok', 'bin')],
    args: (spec) => ['agent', ...(spec.bypass && !spec.readOnly && !spec.plan ? ['--always-approve'] : []), 'stdio'],
    bypassFlag: true,
    argStyle: 'standard',
  },
  cursor: {
    vendor: 'cursor',
    label: 'Cursor',
    command: 'cursor-agent',
    envBin: 'CURSOR_AGENT_BIN',
    args: () => ['--disable-auto-update', 'acp'],
    bypassFlag: false,
    argStyle: 'standard',
  },
  copilot: {
    vendor: 'copilot',
    label: 'Copilot',
    command: 'copilot',
    envBin: 'COPILOT_BIN',
    args: () => ['--acp'],
    // Scrubbing inherited allow-all flags avoids widening Ask mode or aborting startup (Orca copilot-acp-launch-spec).
    env: { COPILOT_ALLOW_ALL: undefined, COPILOT_ASSISTED_APPROVAL: undefined },
    bypassFlag: false,
    argStyle: 'standard',
  },
  qwen: {
    vendor: 'qwen',
    label: 'Qwen Code',
    command: 'qwen',
    envBin: 'QWEN_BIN',
    args: () => ['--acp'],
    bypassFlag: false,
    argStyle: 'standard',
  },
};

export const ACP_VENDORS = Object.keys(ACP_CLI_REGISTRY) as readonly AcpVendor[];

export function isAcpVendor(vendor: string): vendor is AcpVendor {
  return Object.prototype.hasOwnProperty.call(ACP_CLI_REGISTRY, vendor);
}

export function acpSpecFor(vendor: AcpVendor): AcpCliSpec {
  return ACP_CLI_REGISTRY[vendor];
}

/** Resolves CLI-specific environment overrides for an ACP launch spec. */
export function resolveAcpEnv(cli: AcpCliSpec, spec: AgentSpec): Readonly<Record<string, string | undefined>> | undefined {
  if (!cli.env) return undefined;
  return typeof cli.env === 'function' ? cli.env(spec) : cli.env;
}

function candidatePaths(spec: AcpCliSpec, home: string): string[] {
  const fromEnv = spec.envBin ? process.env[spec.envBin]?.trim() : undefined;
  const extra = (spec.extraDirs?.(home) ?? []).map((d) => path.join(d, spec.command));
  return [
    ...(fromEnv ? [fromEnv] : []),
    ...extra,
    path.join(home, '.local', 'bin', spec.command),
    `/opt/homebrew/bin/${spec.command}`,
    `/usr/local/bin/${spec.command}`,
  ];
}

/** Resolves the installed binary path for an ACP vendor, falling back to bare command name on PATH. */
export function resolveAcpBin(vendor: AcpVendor, home = os.homedir()): string {
  const spec = ACP_CLI_REGISTRY[vendor];
  if (spec.resolveBin) return spec.resolveBin();
  for (const p of candidatePaths(spec, home)) {
    if (p && fsSync.existsSync(p)) return p;
  }
  return spec.command;
}

/** Fast synchronous check whether an ACP CLI binary is installed in any standard location on this host. */
export function isAcpInstalled(vendor: AcpVendor, home = os.homedir()): boolean {
  const spec = ACP_CLI_REGISTRY[vendor];
  if (spec.resolveBin) {
    const resolved = spec.resolveBin();
    return resolved !== spec.command && fsSync.existsSync(resolved);
  }
  return candidatePaths(spec, home).some((p) => Boolean(p) && fsSync.existsSync(p));
}

/** Returns optional ACP vendors (excluding core `agy`) currently installed on this host. */
export function installedOptionalAcpVendors(home = os.homedir()): AcpVendor[] {
  return ACP_VENDORS.filter((v) => v !== 'agy' && isAcpInstalled(v, home));
}
