import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCli } from '../src/cli.js';

const FILES = ['.latte/design-principles.md', '.latte/project-goals.md', '.latte/empirical-research.md', '.latte/gates.json'];
const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let dir: string;
beforeEach(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'latte-init-'))); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function init(...args: string[]): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  await createCli().parseAsync(['node', 'latte', 'init', ...args]);
  const out = log.mock.calls.map((c) => c.join(' ')).join('\n');
  log.mockRestore();
  return out;
}
const goals = () => fs.readFile(path.join(dir, '.latte/project-goals.md'), 'utf8');

describe('latte init', () => {
  it('creates the files, keeps them on a second run, and overwrites with --force', async () => {
    const first = await init(dir, '--name', 'Demo App');
    for (const f of FILES) expect(first).toContain(`wrote ${f}`);
    expect(await goals()).toMatch(/^# Demo App: /);

    await fs.writeFile(path.join(dir, '.latte/project-goals.md'), 'MINE');
    const second = await init(dir);
    expect(second).not.toContain('wrote');
    for (const f of FILES) expect(second).toContain(`kept  ${f}`);
    expect(await goals()).toBe('MINE');

    expect(await init(dir, '--force')).toContain('wrote .latte/project-goals.md');
    expect(await goals()).toContain(path.basename(dir));
  });

  it('prints only JSON with --json', async () => {
    expect(JSON.parse(await init(dir, '--json'))).toEqual({ ok: true, created: FILES, skipped: [], root: dir });
    expect(JSON.parse(await init(dir, '--json'))).toEqual({ ok: true, created: [], skipped: FILES, root: dir });
  });

  it('uses the current directory by default', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    expect(JSON.parse(await init('--json'))).toMatchObject({ root: dir, created: FILES });
  });

  it('fails on a symlinked .latte', async () => {
    await fs.mkdir(path.join(dir, 'elsewhere'));
    await fs.symlink(path.join(dir, 'elsewhere'), path.join(dir, '.latte'));
    await expect(init(dir)).rejects.toThrow('symlink');
    expect(await fs.readdir(path.join(dir, 'elsewhere'))).toEqual([]);
  });

  it('runs when started through a symlink named like the installed command', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(PACKAGE, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    expect(pkg.bin).toEqual({ 'ax-devstudio': './dist/cli.js', latte: './dist/cli.js' });
    const bin = path.join(dir, 'latte');
    await fs.symlink(path.join(PACKAGE, 'src/cli.ts'), bin);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', bin, '--version'], { cwd: PACKAGE, timeout: 30_000 });
    expect(stdout.trim()).toBe('0.1.0');
  }, 40_000);
});
