import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildUpdateCommand,
  checkCliUpdates,
  compareSemver,
  detectInstallMethod,
  extractSemver,
  resetCliUpdateCache,
  updateCliTool,
} from '../src/cli-updater.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  resetCliUpdateCache();
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('CLI version checker and safe updater', () => {
  it('extracts and compares semver strings accurately', () => {
    expect(extractSemver('2.1.333 (Claude Code)')).toBe('2.1.333');
    expect(extractSemver('codex-cli 0.172.0')).toBe('0.172.0');
    expect(extractSemver('opencode v2.5.1')).toBe('2.5.1');
    expect(extractSemver('2.26.1218.1125')).toBe('2.26.1218.1125');
    expect(compareSemver('0.172.0', '0.173.0')).toBe(-1);
    expect(compareSemver('2.26.1218.1125', '2.26.1218.1200')).toBe(-1);
    expect(compareSemver('2.5.1', '2.5.1')).toBe(0);
    expect(compareSemver('2.6.0', '2.5.9')).toBe(1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
  });

  it('detects install methods and builds strictly allowlisted commands', () => {
    expect(detectInstallMethod('claude', '/Users/u/.local/bin/claude', '/Users/u/.local/share/claude/versions/2.1.333')).toBe('native');
    expect(detectInstallMethod('codex', '/opt/homebrew/bin/codex', '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js')).toBe('npm');
    expect(detectInstallMethod('opencode', '/opt/homebrew/bin/opencode', '/opt/homebrew/Cellar/opencode/2.5.1/bin/opencode')).toBe('brew');
    expect(detectInstallMethod('gemini', '/opt/homebrew/bin/gemini', '/opt/homebrew/Cellar/gemini-cli/0.71.1/bin/gemini')).toBe('brew');
    expect(detectInstallMethod('agy', '/Users/u/.local/bin/agy', '/Users/u/.local/bin/agy')).toBe('app-managed');
    expect(detectInstallMethod('aside', '/Users/u/.local/bin/aside', '/Users/u/.local/bin/aside')).toBe('native');

    expect(buildUpdateCommand('claude', 'native', '/bin/claude')).toEqual({
      cmd: '/bin/claude',
      args: ['update'],
      preview: 'claude update',
    });
    expect(buildUpdateCommand('codex', 'npm')).toEqual({
      cmd: 'npm',
      args: ['install', '-g', '@openai/codex@latest'],
      preview: 'npm install -g @openai/codex@latest',
    });
    expect(buildUpdateCommand('opencode', 'brew')).toEqual({
      cmd: 'brew',
      args: ['upgrade', 'opencode'],
      preview: 'brew upgrade opencode',
    });
    expect(buildUpdateCommand('gemini', 'brew')).toEqual({
      cmd: 'brew',
      args: ['upgrade', 'gemini-cli'],
      preview: 'brew upgrade gemini-cli',
    });
    expect(buildUpdateCommand('agy', 'app-managed')).toBeNull();
    expect(buildUpdateCommand('aside', 'native', '/Users/u/.local/bin/aside')).toEqual({
      cmd: '/Users/u/.local/bin/aside',
      args: ['update'],
      preview: 'aside update',
    });
  });

  it('detects outdated versions and runs allowlisted update safely', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ax-cli-upd-'));
    tmpDirs.push(home);
    const binDir = path.join(home, '.local', 'bin');
    const claudeDir = path.join(home, '.local', 'share', 'claude', 'versions');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(claudeDir, { recursive: true });
    const claudeReal = path.join(claudeDir, '2.1.333');
    await fs.writeFile(claudeReal, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.symlink(claudeReal, path.join(binDir, 'claude'));

    let currentVer = '2.1.333';
    const ran: Array<{ cmd: string; args: string[] }> = [];
    const mockExec = async (cmd: string, args: string[]) => {
      ran.push({ cmd, args });
      if (args[0] === '--version') return { stdout: `${currentVer} (Claude Code)\n`, stderr: '' };
      if (args[0] === 'update') {
        currentVer = '2.1.340';
        return { stdout: 'Updated Claude Code to 2.1.340\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const mockFetch = (async () =>
      new Response(JSON.stringify({ version: '2.1.340' }), { status: 200 })) as unknown as typeof fetch;

    const env = { PATH: binDir };
    const snap = await checkCliUpdates({ fresh: true, userHome: home, env, execFile: mockExec, fetchImpl: mockFetch });
    const claude = snap.tools.find((t) => t.id === 'claude');
    expect(claude?.installed).toBe(true);
    expect(claude?.currentVersion).toBe('2.1.333');
    expect(claude?.latestVersion).toBe('2.1.340');
    expect(claude?.updateAvailable).toBe(true);
    expect(claude?.canAutoUpdate).toBe(true);

    const res = await updateCliTool('claude', {
      userHome: home,
      env,
      execFile: mockExec,
      fetchImpl: mockFetch,
      refreshCatalog: async () => undefined,
    });
    expect(res.ok).toBe(true);
    expect(res.updated).toBe(true);
    expect(res.beforeVersion).toBe('2.1.333');
    expect(res.afterVersion).toBe('2.1.340');
    expect(ran.some((r) => r.args[0] === 'update')).toBe(true);
  });
});
