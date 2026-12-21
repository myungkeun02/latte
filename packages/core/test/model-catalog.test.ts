import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL_PROBE_TIMEOUT_MS,
  DEV_MODELS,
  MODEL_CATALOG_NEGATIVE_TTL_MS,
  OPENCODE_DEV_MODELS,
  devModels,
  formatModelDisplayName,
  getLiveModelCatalog,
  parseAgyModelsOutput,
  parseOpenCodeModelsOutput,
  readCodexConfiguredModel,
  refreshLiveModelCatalog,
  resetLiveModelCatalog,
  resolveDevModel,
} from '../src/index.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetLiveModelCatalog();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Dynamic live AI model catalog', () => {
  it('formats human-readable model display names cleanly', () => {
    expect(formatModelDisplayName('gpt-6-astra')).toBe('GPT-6 Astra');
    expect(formatModelDisplayName('opencode-go/gpt-6-luna')).toBe('GPT-6 Luna');
    expect(formatModelDisplayName('opencode-go/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash');
    expect(formatModelDisplayName('opencode-go/deepseek-v4-pro')).toBe('DeepSeek V4 Pro');
    expect(formatModelDisplayName('opencode-go/kimi-k3.1-pro')).toBe('Kimi K3.1 Pro');
    expect(formatModelDisplayName('opencode-go/qwen4-max')).toBe('Qwen 4 Max');
    expect(formatModelDisplayName('opencode-go/glm-5.4')).toBe('GLM 5.4');
    expect(formatModelDisplayName('opencode-go/grok-4.7')).toBe('Grok 4.7');
    expect(formatModelDisplayName('opencode-go/minimax-m4')).toBe('MiniMax M4');
    expect(formatModelDisplayName('opencode-go/claude-haiku-5-5')).toBe('Claude Haiku 5.5');
    expect(formatModelDisplayName('claude-opus-5-5-high')).toBe('Claude Opus 5.5 (High)');
  });

  it('ships latest Claude 5.5, Gemini 4, and OpenCode Go flagship defaults before first async probe', () => {
    const devIds = DEV_MODELS.map((m) => m.id);
    expect(devIds).toContain('claude:opus');
    expect(devIds).toContain('claude:sonnet');
    expect(devIds).toContain('claude:haiku');
    expect(devIds).toContain('agy:gemini-4-neon-high');
    expect(devIds).toContain('agy:gemini-4-neon-xhigh');
    expect(devIds).toContain('agy:gemini-4-carbon-high');
    expect(devIds).toContain('agy:gemini-4-hydrogen-high');
    expect(devIds).toContain('agy:gemini-pro-orchestrator-neon');
    expect(devIds).toContain('agy:claude-opus-5-5-high');
    expect(devIds).toContain('agy:claude-sonnet-5-5-high');

    const opencodeIds = OPENCODE_DEV_MODELS.map((m) => m.id);
    expect(opencodeIds).toContain('opencode:opencode-go/gpt-6-luna');
    expect(opencodeIds).toContain('opencode:opencode-go/deepseek-v4.1-flash');
    expect(opencodeIds).toContain('opencode:opencode-go/qwen4-max');
    expect(opencodeIds).toContain('opencode:opencode-go/glm-5.4');
    expect(opencodeIds).toContain('opencode:opencode-go/grok-4.7');
    expect(opencodeIds).toContain('opencode:opencode-go/minimax-m4');
    expect(opencodeIds).toContain('opencode:opencode-go/claude-haiku-5-5');
  });

  it('parses `agy models` output with priority curation and surfaces newly released models', () => {
    const sampleStdout = [
      '\u001b[2mFetching available models...\u001b[0m',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
      'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
      'gemini-4-nova-high\tGemini 4 Nova (High)',
      'gemini-4-nova-low\tGemini 4 Nova (Low)',
      'claude-opus-6-0-high\tClaude Opus 6.0 (High)',
    ].join('\n');

    const parsed = parseAgyModelsOutput(sampleStdout);
    const ids = parsed.map((m) => m.id);

    // Priority order preserved
    expect(ids.slice(0, 8)).toEqual([
      'agy:gemini-4-neon-high',
      'agy:gemini-4-neon-xhigh',
      'agy:gemini-4-neon-medium',
      'agy:gemini-4-carbon-high',
      'agy:gemini-4-hydrogen-high',
      'agy:gemini-pro-orchestrator-neon',
      'agy:claude-opus-5-5-high',
      'agy:claude-sonnet-5-5-high',
    ]);

    // Lower-effort duplicates skipped
    expect(ids).not.toContain('agy:gemini-4-neon-low');
    expect(ids).not.toContain('agy:gemini-4-carbon-low');
    expect(ids).not.toContain('agy:claude-opus-5-5-low');
    expect(ids).not.toContain('agy:gemini-4-nova-low');

    // Newly released Gemini 4+ / Claude models automatically included
    expect(ids).toContain('agy:gemini-4-nova-high');
    expect(ids).toContain('agy:claude-opus-6-0-high');
    expect(parsed.find((m) => m.id === 'agy:gemini-4-nova-high')?.label).toBe('Gemini 4 Nova (High) (agy)');
  });

  it('parses `opencode models` output, prioritizes flagship opencode-go/* models, and skips noise', () => {
    const sampleStdout = [
      'opencode-go/beam-contributor',
      'opencode-go/claude-haiku-5-5',
      'opencode-go/deepseek-v4-pro',
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/deepseek-v4.1-flash-fast',
      'opencode-go/gemini-4-argon',
      'opencode-go/glm-5.3',
      'opencode-go/glm-5.4',
      'opencode-go/gpt-4o-mini',
      'opencode-go/gpt-5.6-luna',
      'opencode-go/gpt-6-luna',
      'opencode-go/deepseek-v3.2',
      'opencode-go/claude-sonnet-4-5',
      'opencode-go/gemini-2.5-pro',
      'opencode-go/grok-4.7',
      'opencode-go/iceman-contributor-free',
      'opencode-go/kimi-k3',
      'opencode-go/kimi-k3.1-pro',
      'opencode-go/minimax-m3',
      'opencode-go/minimax-m4',
      'opencode-go/qwen3.8-max',
      'opencode-go/qwen4-max',
      'opencode/big-pickle',
      'opencode/deepseek-v4.1-flash-free',
    ].join('\n');

    const parsed = parseOpenCodeModelsOutput(sampleStdout);
    const ids = parsed.map((m) => m.id);

    expect(ids.slice(0, 9)).toEqual([
      'opencode:opencode-go/gpt-6-luna',
      'opencode:opencode-go/deepseek-v4.1-flash',
      'opencode:opencode-go/deepseek-v4-pro',
      'opencode:opencode-go/kimi-k3.1-pro',
      'opencode:opencode-go/qwen4-max',
      'opencode:opencode-go/glm-5.4',
      'opencode:opencode-go/grok-4.7',
      'opencode:opencode-go/minimax-m4',
      'opencode:opencode-go/claude-haiku-5-5',
    ]);

    // Broadened flagship families (gpt-5, deepseek-v3, gemini-2.5/3/4, claude-4) included automatically
    expect(ids).toContain('opencode:opencode-go/gemini-4-argon');
    expect(ids).toContain('opencode:opencode-go/gpt-5.6-luna');
    expect(ids).toContain('opencode:opencode-go/deepseek-v3.2');
    expect(ids).toContain('opencode:opencode-go/claude-sonnet-4-5');
    expect(ids).toContain('opencode:opencode-go/gemini-2.5-pro');
    expect(parsed.find((m) => m.id === 'opencode:opencode-go/gemini-4-argon')?.label).toBe('OpenCode · Gemini 4 Argon');

    // Noise / free / older models excluded
    expect(ids).not.toContain('opencode:opencode-go/beam-contributor');
    expect(ids).not.toContain('opencode:opencode-go/iceman-contributor-free');
    expect(ids).not.toContain('opencode:opencode/big-pickle');
    expect(ids).not.toContain('opencode:opencode-go/glm-5.3');
    expect(ids).not.toContain('opencode:opencode-go/gpt-4o-mini');

    // Korean summaries present on every entry
    for (const m of parsed) {
      expect(m.summary.length).toBeGreaterThan(5);
      expect(m.label.startsWith('OpenCode · ')).toBe(true);
    }
  });

  it('freshly reads ~/.codex/config.toml without stale cache and formats gpt-6-astra cleanly', async () => {
    const userHome = await makeTempDir('ax-codex-home-');
    const codexDir = path.join(userHome, '.codex');
    await fs.mkdir(codexDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');

    await fs.writeFile(configPath, 'model = "gpt-5-codex"\n[projects."/tmp"]\ntrust_level = "trusted"\n', 'utf8');
    expect(readCodexConfiguredModel(userHome, {})).toBe('gpt-5-codex');

    // Update config.toml on disk and confirm immediate live reflection (no stale boot cache)
    await fs.writeFile(configPath, 'model = "gpt-6-astra"\nservice_tier = "priority"\n', 'utf8');
    expect(readCodexConfiguredModel(userHome, {})).toBe('gpt-6-astra');

    const models = devModels(userHome, { installedAcp: [], codexEnabled: true });
    const codexOpt = models.find((m) => m.vendor === 'codex');
    expect(codexOpt).toBeDefined();
    expect(codexOpt?.id).toBe('codex:gpt-6-astra');
    expect(codexOpt?.model).toBe('gpt-6-astra');
    expect(codexOpt?.label).toBe('Codex · GPT-6 Astra');

    const resolvedExplicit = resolveDevModel('codex:gpt-6-astra');
    expect(resolvedExplicit.id).toBe('codex:gpt-6-astra');
    expect(resolvedExplicit.label).toBe('Codex · GPT-6 Astra');
    expect(resolvedExplicit.model).toBe('gpt-6-astra');
  });

  it('merges dynamically probed models into devModels() cleanly with deduplication and graceful fallback', async () => {
    const userHome = await makeTempDir('ax-live-catalog-');
    await fs.mkdir(path.join(userHome, '.codex'), { recursive: true });
    await fs.writeFile(path.join(userHome, '.codex', 'config.toml'), 'model = "gpt-6-astra"\n', 'utf8');

    const snapshot = await refreshLiveModelCatalog({
      userHome,
      force: true,
      env: { PATH: '' },
      execFile: async (file, args) => {
        if (file.includes('agy') && args[0] === 'models') {
          return {
            stdout: [
              'gemini-4-neon-high\tGemini 4 Neon (High)',
              'gemini-4-nova-xhigh\tGemini 4 Nova (XHigh)',
              'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
            ].join('\n'),
            stderr: '',
          };
        }
        if (file.includes('opencode') && args[0] === 'models') {
          return {
            stdout: [
              'opencode-go/gpt-6-luna',
              'opencode-go/deepseek-v4.1-flash',
              'opencode-go/qwen4-max',
            ].join('\n'),
            stderr: '',
          };
        }
        throw new Error('unexpected command');
      },
    });

    expect(snapshot.codexModel).toBe('gpt-6-astra');
    expect(snapshot.sources.agy.probed).toBe(true);
    expect(snapshot.sources.opencode.probed).toBe(true);
    expect(getLiveModelCatalog()?.updatedAt).toBe(snapshot.updatedAt);

    const merged = devModels(userHome, { installedAcp: ['opencode'], codexEnabled: true });
    const ids = merged.map((m) => m.id);

    // No duplicate IDs
    expect(new Set(ids).size).toBe(ids.length);

    // Dynamically discovered models present
    expect(ids).toContain('agy:gemini-4-nova-xhigh');
    expect(ids).toContain('codex:gpt-6-astra');
    expect(ids).toContain('opencode:default');
    expect(ids).toContain('opencode:opencode-go/gpt-6-luna');
    expect(ids).toContain('opencode:opencode-go/qwen4-max');

    // resolveDevModel resolves dynamically discovered agy model with rich label
    const resolvedDynamic = resolveDevModel('agy:gemini-4-nova-xhigh');
    expect(resolvedDynamic.label).toBe('Gemini 4 Nova (XHigh) (agy)');

    // resolveDevModel handles Claude Haiku 5.5 tier cleanly
    expect(resolveDevModel('claude:claude-haiku-5-5').id).toBe('claude:haiku');

    // Graceful fallback when CLI exec fails / times out
    const fallbackSnap = await refreshLiveModelCatalog({
      userHome,
      force: true,
      env: { PATH: '' },
      execFile: async () => {
        throw new Error('ETIMEDOUT');
      },
    });
    expect(fallbackSnap.agyModels.length).toBeGreaterThan(0);
    expect(fallbackSnap.sources.agy.error).toContain('ETIMEDOUT');
    expect(fallbackSnap.opencodeModels.length).toBeGreaterThan(0);
    expect(fallbackSnap.sources.opencode.error).toContain('ETIMEDOUT');
  });

  it('broadens agy regexes for gemini-2.5/gemini-3 and uses 6s default timeout + 45s negative cache TTL', () => {
    expect(DEFAULT_MODEL_PROBE_TIMEOUT_MS).toBe(6_000);
    expect(MODEL_CATALOG_NEGATIVE_TTL_MS).toBe(45_000);
    const agyParsed = parseAgyModelsOutput([
      'gemini-2.5-pro\tGemini 2.5 Pro',
      'gemini-3-pro\tGemini 3 Pro',
      'claude-sonnet-4-5\tClaude Sonnet 4.5',
    ].join('\n'));
    const ids = agyParsed.map((m) => m.id);
    expect(ids).toContain('agy:gemini-2.5-pro');
    expect(ids).toContain('agy:gemini-3-pro');
    expect(ids).toContain('agy:claude-sonnet-4-5');
  });
});
