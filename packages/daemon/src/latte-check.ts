import fs from 'node:fs/promises';
import path from 'node:path';
import {
  defaultExec,
  isCheckedSource,
  loadLatteGatesConfig,
  loadLattePrinciples,
  readSourceFilesWithCoverage,
  runShiftLeftGates,
} from '@ax-devstudio/core';

export interface CheckOptions {
  changed?: true | string;
  strict?: boolean;
  json?: boolean;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await defaultExec('git', args, { cwd, timeoutMs: 30_000, maxOutputChars: 32 * 1024 * 1024 });
  if (result.timedOut || result.truncated) throw new Error(`git ${args[0]} exceeded the time or output limit`);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed. Check the repository and base ref.`);
  return result.stdout;
}

async function sourcePaths(root: string): Promise<string[]> {
  if (await fs.lstat(path.join(root, '.git')).then(() => true, () => false)) {
    return (await git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')).split('\0').filter(isCheckedSource);
  }
  // Also support freshly scaffolded directories before git init.
  const files: string[] = [];
  const skip = new Set(['.git', 'node_modules', 'build', 'dist', 'coverage', '.build']);
  async function walk(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !skip.has(entry.name)) await walk(file);
      if (entry.isFile() && isCheckedSource(entry.name)) files.push(path.relative(root, file));
    }
  }
  await walk(root);
  return files;
}

async function scanInputs(root: string, changed: CheckOptions['changed']) {
  if (changed === undefined) {
    // A full scan should not flag unchanged protected paths as edits.
    const { files, coverage } = await readSourceFilesWithCoverage(root, await sourcePaths(root));
    return { changedFiles: [], files, fileCoverage: coverage, fullScan: true };
  }
  const ref = changed === true ? 'HEAD' : changed;
  const base = (await git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--no-color'];
  const changedFiles = (await git(root, ...diff, '--name-only', '-z', base, '--', '.')).split('\0').filter(Boolean);
  const diffText = await git(root, ...diff, '--unified=0', base, '--', '.');
  return { changedFiles, diffText };
}

export async function runLatteCheck(dir: string, opts: CheckOptions): Promise<boolean> {
  const repoRoot = path.resolve(dir);
  if (!(await fs.stat(repoRoot)).isDirectory()) throw new Error('Expected a directory to check');
  const principles = await loadLattePrinciples(repoRoot, repoRoot);
  const gates = await loadLatteGatesConfig(repoRoot);
  const report = await runShiftLeftGates({ repoRoot, gates, ...await scanInputs(repoRoot, opts.changed) });
  const passed = report.passed && !(opts.strict && report.warnings.length);
  const summary = [
    `${passed ? 'PASS' : 'FAIL'}${opts.strict ? ' (strict)' : ''}`,
    `${report.violations.length} errors`, `${report.warnings.length} warnings`, `${report.waived.length} waived`,
    `${principles.files.length} principles`, `config: ${gates.source}`,
  ].join(' · ');
  if (opts.json) {
    console.log(JSON.stringify({
      ...report, passed, summary, configSource: gates.source,
      principles: { count: principles.files.length, totalBytes: principles.totalBytes },
    }, null, 2));
  } else {
    console.log(summary);
    for (const finding of [...report.violations, ...report.warnings]) {
      const where = [finding.file, finding.line].filter(Boolean).join(':');
      console.log(`  ${finding.severity} ${finding.rule}${where ? ' ' + where : ''} — ${finding.message}`);
    }
  }
  return passed;
}
