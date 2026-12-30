import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCli } from '../src/cli.js';

const run = promisify(execFile);
const pkg = fileURLToPath(new URL('../', import.meta.url));
let dir: string;
const originalExitCode = process.exitCode;
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'latte-check-')));
});
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(file: string, text: string) {
  const target = path.join(dir, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
}

async function check(...args: string[]) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  process.exitCode = 0;
  await createCli().parseAsync(['node', 'latte', 'check', ...args]);
  const stdout = log.mock.calls.map((c) => c.join(' ')).join('\n');
  log.mockRestore();
  return { code: process.exitCode, stdout };
}

describe('latte check', () => {
  it.each(['latte', 'ax-devstudio'])('uses the invoked name in %s help', async (name) => {
    const bin = path.join(dir, name);
    await fs.symlink(path.join(pkg, 'src/cli.ts'), bin);
    const { stdout } = await run(process.execPath, ['--import', 'tsx', bin, '--help'], { cwd: pkg, timeout: 30_000 });
    expect(stdout).toContain(`Usage: ${name} `);
    expect(stdout).toContain('check [options] [dir]');
  }, 40_000);
});

const git = (...args: string[]) => run('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, timeout: 10_000 });
const bad = 'maskPii(text.slice(0, 4));';

describe('gate reports', () => {
  it('defaults to cwd, loads preflight settings and keeps the document text out of JSON', async () => {
    await write('.latte/project-goals.md', 'Private goal');
    await write('.latte/gates.json', JSON.stringify({
      version: 1, preflight: { waivers: [{ rule: 'assets', path: 'images', reason: 'Generated' }] },
      verify: { commands: ['touch should-not-run'] },
    }));
    await write('node_modules/module/index.js', bad);
    await write('dist/bundle.js', bad);
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const { code, stdout } = await check('--json');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      passed: true, violations: [], configSource: 'file', principles: { count: 1, totalBytes: 12 },
    });
    expect(stdout).not.toContain('Private goal');
    expect(await fs.readdir(dir)).not.toContain('should-not-run');
  });

  it('prints failing rules and line numbers in a directory without Git', async () => {
    await write('src/example.ts', '\n' + bad);
    const { code, stdout } = await check(dir);
    expect(code).toBe(1);
    expect(stdout).toContain('FAIL');
    expect(stdout).toContain('error slice_before_mask src/example.ts:2');
  });

  it('reports malformed settings and oversized documents together', async () => {
    await write('.latte/gates.json', '{');
    await write('.latte/project-goals.md', 'x'.repeat(3073));
    const { code, stdout } = await check(dir, '--json');
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      passed: false, violations: [{ rule: 'gates_config_invalid' }, { rule: 'principles_over_cap' }],
    });
  });

  it('fails on warnings only in strict mode, keeping severity and summary consistent', async () => {
    await write('.latte/gates.json', JSON.stringify({
      version: 1, invariants: { rules: { slice_before_mask: { severity: 'warning' } } },
    }));
    await write('app.ts', bad);
    expect(await check(dir)).toMatchObject({ code: 0, stdout: expect.stringContaining('warning slice_before_mask') });
    const { code, stdout } = await check(dir, '--strict', '--json');
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      passed: false, summary: expect.stringContaining('FAIL'), violations: [], warnings: [{ rule: 'slice_before_mask' }],
    });
  });

  it('reports stale waivers only on full scans', async () => {
    await git('init', '-q');
    await write('.latte/gates.json', JSON.stringify({
      version: 1, invariants: { waivers: [
        { rule: 'slice_before_mask', path: 'src/old.ts', contains: 'text.slice', reason: 'Old exception' },
      ] },
    }));
    await git('add', '.');
    await git('commit', '-qm', 'initial');
    expect((await check(dir)).stdout).toContain('stale_waiver');
    expect(await check(dir, '--changed', '--strict')).toMatchObject({ code: 0 });
  });

  it('checks untracked sources on a full scan and respects ignores and unchanged protected paths', async () => {
    await git('init', '-q');
    await write('.gitignore', 'generated/\n');
    await write('generated/bundle.js', bad);
    await write('migrations/old.sql', '');
    await write('src/new.ts', bad);
    const { stdout } = await check(dir, '--json');
    expect(JSON.parse(stdout)).toMatchObject({ violations: [{ file: 'src/new.ts' }], protectedPaths: [] });
  });

  it('limits --changed to the diff, including staged paths, deletions and unstaged edits', async () => {
    await git('init', '-q', '-b', 'main');
    await write('existing.ts', bad);
    await write('migrations/old.sql', 'old');
    await write('src/file with spaces.ts', 'ok');
    await git('add', '.');
    await git('commit', '-qm', 'initial');
    await write('src/file with spaces.ts', bad);
    await git('commit', '-qam', 'change');
    expect(await check(dir, '--changed')).toMatchObject({ code: 0 });
    expect((await check(dir, '--changed', 'HEAD~1')).stdout).toContain('src/file with spaces.ts:1');
    await fs.unlink(path.join(dir, 'migrations/old.sql'));
    await write('src/file with spaces.ts', '\n' + bad);
    const token = ['sk', 'ant', 'abcdefghijklmnopqrstuvwxyz0123'].join('-');
    await write('added.txt', token);
    await git('add', 'added.txt');
    const { code, stdout } = await check(dir, '--changed', '--json');
    expect(code).toBe(1);
    expect(stdout).not.toContain(token);
    expect(JSON.parse(stdout)).toMatchObject({
      violations: [{ file: 'src/file with spaces.ts', line: 2 }, { rule: 'diff_secrets', file: 'added.txt', line: 1 }],
      protectedPaths: ['migrations/old.sql'],
    });
  }, 30_000);

  it('fails with machine-readable errors for a missing directory and an invalid base', async () => {
    await git('init', '-q');
    for (const args of [[path.join(dir, 'missing')], [dir, '--changed', 'unknown'], [dir, '--changed=--help']]) {
      const { code, stdout } = await check(...args, '--json');
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ passed: false, error: expect.any(String) });
    }
  });

  it('preserves full-scan coverage telemetry for truncated and skipped files in JSON output', async () => {
    await git('init', '-q');
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'latte-check-outside-')));
    try {
      await fs.writeFile(path.join(outside, 'external.ts'), 'export const external = 1;\n');
      await write('src/ok.ts', 'export const ok = 1;\n');
      await write('src/oversized.ts', `// ${'a'.repeat(4 * 1024 * 1024 + 64)}\n`);
      await fs.symlink(path.join(outside, 'external.ts'), path.join(dir, 'src/linked.ts'));
      const { code, stdout } = await check(dir, '--json');
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        passed: true,
        coverage: { scannedFiles: 2, truncatedFiles: 1, skippedFiles: 1 },
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
