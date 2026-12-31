import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_SOURCE_BYTES,
  readSourceFiles,
  readSourceFilesWithCoverage,
  runShiftLeftGates,
} from '../src/dev-studio/shift-left-gates.js';

const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true });
  }
});

async function repoWith(files: Record<string, string | Buffer> = {}): Promise<string> {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'latte-coverage-')));
  dirs.push(repo);
  await fs.mkdir(path.join(repo, '.git'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return repo;
}

describe('shift-left-gates file coverage telemetry', () => {
  it('counts normal checked source files in coverage.scannedFiles', async () => {
    const repo = await repoWith({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'README.md': '# Not a TS source file\n',
    });

    const report = await runShiftLeftGates({
      repoRoot: repo,
      changedFiles: ['src/a.ts', 'src/b.ts', 'README.md'],
    });

    expect(report.passed).toBe(true);
    expect(report.coverage).toEqual({
      scannedFiles: 2,
      truncatedFiles: 0,
      skippedFiles: 0,
    });
  });

  it('counts oversized (>4MiB) source files in coverage.truncatedFiles while still scanning the prefix', async () => {
    const prefix = 'maskPii(secret.slice(0, 4));\n';
    const padding = 'a'.repeat(MAX_SOURCE_BYTES + 128);
    const repo = await repoWith({
      'src/normal.ts': 'export const ok = true;\n',
      'src/oversized.ts': `${prefix}// ${padding}\n`,
    });

    const report = await runShiftLeftGates({
      repoRoot: repo,
      changedFiles: ['src/normal.ts', 'src/oversized.ts'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toMatchObject([{ rule: 'slice_before_mask', file: 'src/oversized.ts', line: 1 }]);
    expect(report.coverage).toEqual({
      scannedFiles: 2,
      truncatedFiles: 1,
      skippedFiles: 0,
    });
  });

  it('counts missing, symlinked, and non-regular checked source paths in coverage.skippedFiles', async () => {
    const outside = await repoWith({ 'outside.ts': 'export const leak = 1;\n' });
    const repo = await repoWith({
      'src/ok.ts': 'export const ok = 1;\n',
    });
    await fs.symlink(path.join(outside, 'outside.ts'), path.join(repo, 'src/linked.ts'));
    await fs.mkdir(path.join(repo, 'src/dir-as-file.ts'), { recursive: true });

    const report = await runShiftLeftGates({
      repoRoot: repo,
      changedFiles: ['src/ok.ts', 'src/missing.ts', 'src/linked.ts', 'src/dir-as-file.ts'],
    });

    expect(report.passed).toBe(true);
    expect(report.coverage).toEqual({
      scannedFiles: 1,
      truncatedFiles: 0,
      skippedFiles: 3,
    });
  });

  it('does not skip source files containing a NUL character so gate violations cannot be bypassed', async () => {
    const repo = await repoWith({
      'src/with-nul.ts': Buffer.from('const tag = "\0";\nmaskPii(secret.slice(0, 4));\n', 'utf8'),
    });

    const report = await runShiftLeftGates({
      repoRoot: repo,
      changedFiles: ['src/with-nul.ts'],
    });

    expect(report.passed).toBe(false);
    expect(report.violations).toMatchObject([{ rule: 'slice_before_mask', file: 'src/with-nul.ts', line: 2 }]);
    expect(report.coverage).toEqual({
      scannedFiles: 1,
      truncatedFiles: 0,
      skippedFiles: 0,
    });
  });

  it('keeps readSourceFiles backwards-compatible while exposing readSourceFilesWithCoverage', async () => {
    const repo = await repoWith({
      'src/one.ts': 'export const one = 1;\n',
      'src/huge.ts': `// ${'x'.repeat(MAX_SOURCE_BYTES + 64)}\n`,
    });

    const compat = await readSourceFiles(repo, ['src/one.ts', 'src/huge.ts', 'src/missing.ts']);
    expect(compat.map((f) => f.path)).toEqual(['src/one.ts', 'src/huge.ts']);

    const detailed = await readSourceFilesWithCoverage(repo, ['src/one.ts', 'src/huge.ts', 'src/missing.ts']);
    expect(detailed.files.map((f) => f.path)).toEqual(['src/one.ts', 'src/huge.ts']);
    expect(detailed.coverage).toEqual({
      scannedFiles: 2,
      truncatedFiles: 1,
      skippedFiles: 1,
    });
  });
});
