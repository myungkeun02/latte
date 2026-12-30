/**
 * Harness core: `.latte/` principle docs and their wiring, worker result contracts, pre-PR gates, Shift-Left gates and
 * the `.latte/` scaffold.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecResult } from '../src/lib/exec.js';
import { defaultCoordinatorBlock } from '../src/dev-studio/harness.js';
import { collectInstructions } from '../src/dev-studio/instructions.js';
import {
  formatLattePrinciplesBlock,
  LATTE_PRINCIPLE_SPECS,
  LATTE_PRINCIPLES_TOTAL_MAX_BYTES,
  LATTE_TRUNCATION_MARKER,
  loadLattePrinciples,
  readConfinedText,
} from '../src/dev-studio/latte-principles.js';
import { initLatteWorkspace } from '../src/dev-studio/latte-init.js';
import { classifyProtectedPaths, detectDiffSecrets, evaluatePrePrGates, isUiChangeSet, type PrePrGateRequest } from '../src/dev-studio/pre-pr-gates.js';
import type { DevTool } from '../src/dev-studio/types.js';
import * as wr from '../src/dev-studio/worker-result.js';
import {
  checkCodeInvariants,
  DEFAULT_LATTE_GATES_CONFIG,
  loadLatteGatesConfig,
  runShiftLeftGates,
  verifyBugfixBaselineFailure,
} from '../src/dev-studio/shift-left-gates.js';

const run = promisify(execFile);
const LATTE_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
// Assembled at runtime so this file's own diff never looks like a leaked credential.
const FAKE_KEY = ['sk', 'ant', 'abcdefghijklmnopqrstuvwxyz0123'].join('-');

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }); });

async function tempDir(prefix = 'latte-gates-'): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
/** A fake repo root (`.git` marker only) with the given `.latte/` files. */
async function repoWith(files: Record<string, string> = {}): Promise<string> {
  const repo = await tempDir();
  await fs.mkdir(path.join(repo, '.git'));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await fs.writeFile(path.join(repo, rel), content, 'utf8');
  }
  return repo;
}
const gatesJson = (over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, ...over });
/** The default rules plus the time-limit rule pointed at `callModel` and `request`. */
const TIMEOUT_GATES = gatesJson({ invariants: { rules: { call_missing_timeout: { functions: ['callModel', 'request'], paths: ['src/chat/'] } } } });
const CONFIG = {
  ...DEFAULT_LATTE_GATES_CONFIG,
  invariants: {
    ...DEFAULT_LATTE_GATES_CONFIG.invariants,
    rules: {
      ...DEFAULT_LATTE_GATES_CONFIG.invariants.rules,
      call_missing_timeout: { ...DEFAULT_LATTE_GATES_CONFIG.invariants.rules.call_missing_timeout, functions: ['callModel', 'request'], paths: ['src/chat/'] },
    },
  },
};
const rulesOf = (content: string, file = 'src/chat/x.ts') => checkCodeInvariants([{ path: file, content }], CONFIG).violations.map((v) => `${v.rule}:${v.line}`);

describe('.latte/ principle loading', () => {
  it('declares the three documents with 3 KB / 3 KB / 2 KB caps and an 8 KB total', () => {
    expect(LATTE_PRINCIPLE_SPECS.map((s) => [s.name, s.maxBytes])).toEqual([
      ['design-principles.md', 3072], ['project-goals.md', 3072], ['empirical-research.md', 2048],
    ]);
    expect(LATTE_PRINCIPLES_TOTAL_MAX_BYTES).toBe(8192);
  });

  it('is an empty no-op when .latte/ does not exist', async () => {
    const repo = await repoWith();
    const loaded = await loadLattePrinciples(repo);
    expect(loaded).toMatchObject({ files: [], totalBytes: 0 });
    expect(formatLattePrinciplesBlock(loaded)).toBe('');
  });

  it('keeps a file of exactly the cap whole and clips one byte more, marker included in the cap', async () => {
    const repo = await repoWith({
      '.latte/design-principles.md': 'a'.repeat(3072),
      '.latte/project-goals.md': 'b'.repeat(3073),
      '.latte/empirical-research.md': 'c'.repeat(9000),
    });
    const { files, totalBytes } = await loadLattePrinciples(repo);
    expect(files.map((f) => [f.truncated, bytes(f.content)])).toEqual([[false, 3072], [true, 3072], [true, 2048]]);
    expect(files[1]!.content.endsWith(LATTE_TRUNCATION_MARKER)).toBe(true);
    expect(totalBytes).toBe(8192);
  });

  it('clips Korean text on a character boundary', async () => {
    const repo = await repoWith({ '.latte/empirical-research.md': `x${'가나다'.repeat(1000)}` });
    const [f] = (await loadLattePrinciples(repo)).files;
    expect(f!.truncated).toBe(true);
    expect(bytes(f!.content)).toBeLessThanOrEqual(2048);
    expect(f!.content).not.toContain('\uFFFD');
    expect(f!.content.slice(0, -LATTE_TRUNCATION_MARKER.length)).toMatch(/^x[가나다]+$/);
  });

  it('masks secrets, also one that straddles the cap', async () => {
    const repo = await repoWith({
      '.latte/design-principles.md': `key ${FAKE_KEY}\n`,
      '.latte/empirical-research.md': `${'d'.repeat(2048 - 60)} ${FAKE_KEY}`,
    });
    const text = JSON.stringify(await loadLattePrinciples(repo));
    expect(text).not.toContain('sk-ant');
  });

  it('finds the repo root by walking up for .git', async () => {
    const repo = await repoWith({ '.latte/project-goals.md': 'GOALS', 'packages/app/x.ts': '' });
    const loaded = await loadLattePrinciples(path.join(repo, 'packages', 'app'));
    expect(loaded.files.map((f) => f.content)).toEqual(['GOALS']);
    expect(loaded.repoRoot).toBe(repo);
  });

  it('rejects a symlinked document, a symlinked .latte/ and a cwd outside the given root', async () => {
    const outside = await repoWith({ '.latte/design-principles.md': 'OUTSIDE_LEAK' });
    const linkedFile = await repoWith({ '.latte/project-goals.md': 'OK' });
    await fs.symlink(path.join(outside, '.latte/design-principles.md'), path.join(linkedFile, '.latte/design-principles.md'));
    expect((await loadLattePrinciples(linkedFile)).files.map((f) => f.name)).toEqual(['project-goals.md']);

    const linkedDir = await repoWith();
    await fs.symlink(path.join(outside, '.latte'), path.join(linkedDir, '.latte'));
    expect((await loadLattePrinciples(linkedDir)).files).toEqual([]);

    expect((await loadLattePrinciples(linkedFile, outside)).files).toEqual([]);
  });

  it('confined reads refuse traversal and absolute paths', async () => {
    const repo = await repoWith({ 'a/in.txt': 'IN' });
    await fs.writeFile(path.join(path.dirname(repo), `${path.basename(repo)}-out.txt`), 'OUT');
    dirs.push(path.join(path.dirname(repo), `${path.basename(repo)}-out.txt`));
    expect(await readConfinedText(repo, 'a/in.txt', 100)).toBe('IN');
    expect(await readConfinedText(repo, `../${path.basename(repo)}-out.txt`, 100)).toBeNull();
    expect(await readConfinedText(repo, `a/../../${path.basename(repo)}-out.txt`, 100)).toBeNull();
    expect(await readConfinedText(repo, path.join(repo, 'a/in.txt'), 100)).toBeNull();
  });

  it('formats one block with a heading per document', async () => {
    const repo = await repoWith({ '.latte/design-principles.md': '# D\nrule one', '.latte/project-goals.md': 'goal one' });
    const block = formatLattePrinciplesBlock(await loadLattePrinciples(repo));
    expect(block).toContain('.latte/design-principles.md');
    expect(block).toContain('rule one');
    expect(block.indexOf('rule one')).toBeLessThan(block.indexOf('goal one'));
  });
});

describe("this repo's own .latte/", () => {
  it('fits every cap untruncated and unmasked, and gates.json validates', async () => {
    const loaded = await loadLattePrinciples(LATTE_REPO, LATTE_REPO);
    expect(loaded.files.map((f) => f.name)).toEqual(LATTE_PRINCIPLE_SPECS.map((s) => s.name));
    for (const f of loaded.files) {
      expect(f.truncated).toBe(false);
      expect(f.content).toBe((await fs.readFile(f.path, 'utf8')).trim());
    }
    const gates = await loadLatteGatesConfig(LATTE_REPO);
    expect(gates).toMatchObject({ source: 'file', errors: [] });
    expect(gates.config.principles.files.map((f) => [f.path, f.maxBytes])).toEqual(LATTE_PRINCIPLE_SPECS.map((s) => [s.name, s.maxBytes]));
  });
});

describe('loadLatteGatesConfig', () => {
  it('uses defaults without errors when absent', async () => {
    expect(await loadLatteGatesConfig(await repoWith())).toEqual({ config: DEFAULT_LATTE_GATES_CONFIG, source: 'default', errors: [] });
  });

  it('fills unspecified parts from the defaults', async () => {
    const { config, errors } = await loadLatteGatesConfig(await repoWith({
      '.latte/gates.json': gatesJson({ invariants: { rules: { call_missing_timeout: { paths: ['lib/chat/'] } } } }),
    }));
    expect(errors).toEqual([]);
    expect(config.invariants.rules.call_missing_timeout).toEqual({ ...DEFAULT_LATTE_GATES_CONFIG.invariants.rules.call_missing_timeout, paths: ['lib/chat/'] });
    expect(config.invariants.rules.slice_before_mask).toEqual(DEFAULT_LATTE_GATES_CONFIG.invariants.rules.slice_before_mask);
  });

  it('preserves optional preflight waivers without exempting code invariants', async () => {
    const waivers = [
      { rule: 'assets', path: 'App/Images.xcassets', reason: 'Generated icons' },
      { rule: 'slice_before_mask', path: 'src/a.ts', reason: 'External check only' },
    ];
    for (const preflight of [{}, { waivers: [] }, { waivers }]) {
      const repo = await repoWith({ '.latte/gates.json': gatesJson({ preflight }) });
      const loaded = await loadLatteGatesConfig(repo);
      expect(loaded).toMatchObject({ source: 'file', errors: [] });
      expect(loaded.config.preflight).toEqual(preflight);
      expect(checkCodeInvariants([{ path: 'src/a.ts', content: 'maskPii(s.slice(0, 2))' }], loaded.config).violations).toHaveLength(1);
    }
    expect(DEFAULT_LATTE_GATES_CONFIG.preflight).toBeUndefined();
  });

  it.each([
    { waivres: [] },
    { waivers: 'all' },
    { waivers: [{ rule: 'assets', path: 'a' }] },
    { waivers: [{ rule: 'assets', path: '../a', reason: 'Outside' }] },
    { waivers: [{ rule: 'assets', path: 'a', reason: '  ' }] },
    { waivers: [{ rule: '', path: 'a', reason: 'Generated' }] },
    { waivers: [{ rule: 'assets', path: 'a', reason: 'Generated', ignore: true }] },
  ])('rejects invalid preflight settings %j', async (preflight) => {
    const repo = await repoWith({ '.latte/gates.json': gatesJson({ preflight }) });
    const loaded = await loadLatteGatesConfig(repo);
    expect(loaded.source).toBe('default');
    expect(loaded.errors[0]).toMatch(/^preflight/);
  });

  it.each([
    ['broken JSON', '{ nope'],
    ['a wrong version', '{"version":2}'],
    ['a misspelled rule', gatesJson({ invariants: { rules: { slice_befor_mask: { enabled: true } } } })],
    ['an escaping path', gatesJson({ invariants: { rules: { slice_before_mask: { paths: ['../other/'] } } } })],
    ['a function name that is not an identifier', gatesJson({ invariants: { rules: { call_missing_timeout: { functions: ['a|(b'] } } } })],
    ['a cap above the built-in one', gatesJson({ principles: { files: [{ path: 'design-principles.md', maxBytes: 4096 }] } })],
    ['a total cap above the built-in one', gatesJson({ principles: { maxTotalBytes: 9000 } })],
    ['a waiver without a reason', gatesJson({ invariants: { waivers: [{ rule: 'slice_before_mask', path: 'src/a.ts', contains: 'something' }] } })],
  ])('reports %s and falls back to the defaults', async (_name, raw) => {
    const res = await loadLatteGatesConfig(await repoWith({ '.latte/gates.json': raw }));
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.config).toEqual(DEFAULT_LATTE_GATES_CONFIG);
  });
});

describe('call_missing_timeout', () => {
  const hit = ['call_missing_timeout:1'];

  it.each([
    ['no deadline', "await deps.callModel({ tier: 'C', prompt: `x` });"],
    ['a deadline only in a nested object', 'callModel({ schema: { properties: { timeoutMs: 1 } }, tier: "C" });'],
    ['a deadline only in a comment', 'callModel({ tier: "C", /* timeoutMs: 1 */ });'],
    ['a deadline only in a string', 'callModel({ prompt: "a, timeoutMs: 1", tier: "C" });'],
    ['a deadline only in a template', 'callModel({ prompt: `${a}, timeoutMs: 1`, tier: "C" });'],
    ['an undefined deadline', 'callModel({ tier: "C", timeoutMs: undefined });'],
    ['only an inline conditional spread of something else', 'callModel({ tier: "C", ...(x ? { vendor: x } : {}) });'],
    ['an optional call', 'd.callModel?.({ tier: "C" });'],
    ['an options literal after other arguments', 'request(url, { method: "POST" });'],
  ])('flags %s', (_name, code) => { expect(rulesOf(code)).toEqual(hit); });

  it.each([
    ['timeoutMs', 'callModel({ tier: "C", timeoutMs: 30_000 });'],
    ['deadlineMs', 'callModel({ tier: "C", schema: { a: { b: [1, { c: 2 }] } }, deadlineMs: 1 });'],
    ['shorthand', 'callModel({ tier: "C", timeoutMs });'],
    ['a quoted key', 'callModel({ "timeoutMs": 5 });'],
    ['an options spread', 'callModel({ ...opts, tier: "C" });'],
    ['a member spread', 'callModel({ ...a.request, tier: "C" });'],
    ['a conditional spread that sets it', 'callModel({ tier: "C", ...(fast ? { timeoutMs: 1 } : { timeoutMs: 2 }) });'],
    ['a conditional spread of options', 'callModel({ tier: "C", ...(fast ? opts : {}) });'],
    ['a variable argument', 'callModel(req);'],
    ['a call without options', 'request(url); request();'],
    ['an abort signal', 'request(url, { signal: AbortSignal.timeout(5_000) });'],
    ['a commented-out call', '// callModel({ tier: "C" });\n/* callModel({ a: 1 }) */'],
    ['a call inside a string', 'const s = "callModel({ a: 1 })";'],
    ['a similar name', 'gatedCallModel2({ a: 1 }); callModelFor({ a: 1 });'],
    ['a type', 'interface D { callModel: CallModel }'],
    ['regex and template noise', 'const r = /[{"\'`]/g; const t = `}{ ${f({ a: `}` })} "`; callModel({ prompt: `{ ${x} \'`, timeoutMs: 1 });'],
  ])('accepts %s', (_name, code) => { expect(rulesOf(code)).toEqual([]); });

  it('still sees a call after regexes, division and nested templates, at the right line', () => {
    const code = ['const r = s.replace(/["\'`{(]/g, "");', 'const n = (a + b) / 2 / c;', 'const t = `a ${`b ${c} }`} {`;', 'x.callModel({', '  tier: "C",', '});'].join('\n');
    expect(rulesOf(code)).toEqual(['call_missing_timeout:4']);
  });

  it('only covers the configured paths and never tests', () => {
    const code = 'callModel({ tier: "C" });';
    for (const p of ['src/chat/a.ts', './src/chat/deep/a.tsx']) expect(rulesOf(code, p)).toEqual(hit);
    for (const p of ['src/other/a.ts', 'src/chatter/a.ts', 'tests/src/chat/a.ts', 'src/chat/a.test.ts', 'src/chat/__tests__/a.ts', 'src/chat/a.md']) expect(rulesOf(code, p)).toEqual([]);
  });

  it('checks nothing until a repo names its functions', () => {
    expect(checkCodeInvariants([{ path: 'src/chat/a.ts', content: 'callModel({ tier: "C" });' }]).violations).toEqual([]);
  });
});

describe('slice_before_mask', () => {
  const hit = ['slice_before_mask:1'];

  it.each([
    ['maskPii(slice)', 'maskPii(s.slice(0, 100));'],
    ['substring', 'maskPii(s.substring(0, 100));'],
    ['substr', 'maskPii(String(s ?? "").substr(0, 100));'],
    ['a slice wrapped in another call', 'maskPii(String(s.slice(0, 100)));'],
    ['a slice inside a template', 'maskPii(`제목 ${s.slice(0, 10)}`);'],
    ['optional chaining', 'maskPii(s?.slice(0, 10) ?? "");'],
    ['a code-point clip', 'maskPii(Array.from(s).slice(0, 60).join(""));'],
  ])('flags %s', (_name, code) => { expect(rulesOf(code, 'src/any/x.ts')).toEqual(hit); });

  it.each([
    ['slicing after masking', 'maskPii(s).slice(0, 100);'],
    ['re-masking an already masked clip', 'maskSecrets(maskPii(s).slice(0, 10));'],
    ['a bounded field of an object payload', 'maskPii({ body: s.slice(0, 10) });'],
    ['a copy', 'maskPii(rows.slice());'],
    ['selecting array items', 'maskPii(lines.slice(1).join("\\n"));'],
    ['a lookup key', 'maskPii(names[id.slice(0, 8)]);'],
    ['a comment', 'maskPii(s /* was s.slice(0, 10) */); // maskPii(s.slice(0, 1))'],
    ['a string', 'maskPii("s.slice(0, 10)");'],
    ['the declaration', 'export function maskPii(s: string) { return s.slice(0, 3); }'],
  ])('accepts %s', (_name, code) => { expect(rulesOf(code, 'src/any/x.ts')).toEqual([]); });
});

describe('waivers', () => {
  const waiver = { rule: 'slice_before_mask' as const, path: 'src/a.ts', contains: 'known.slice', reason: 'bounded window, tracked separately' };
  const config = { ...DEFAULT_LATTE_GATES_CONFIG, invariants: { ...DEFAULT_LATTE_GATES_CONFIG.invariants, waivers: [waiver] } };

  it('exempt exactly the named call, and stay visible', () => {
    const res = checkCodeInvariants([{ path: 'src/a.ts', content: 'maskPii(known.slice(0, 9));\nmaskPii(fresh.slice(0, 9));' }], config);
    expect(res.violations.map((v) => v.line)).toEqual([2]);
    expect(res.waived).toMatchObject([{ line: 1, reason: waiver.reason }]);
    expect(checkCodeInvariants([{ path: 'src/b.ts', content: 'maskPii(known.slice(0, 9));' }], config).violations).toHaveLength(1);
  });

  it('are reported as stale on a full scan when nothing matches them', async () => {
    const repo = await repoWith({ '.latte/gates.json': gatesJson({ invariants: { waivers: [waiver] } }) });
    const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: [], files: [], fullScan: true });
    expect(report.passed).toBe(true);
    expect(report.warnings.map((w) => w.rule)).toEqual(['stale_waiver']);
  });
});

describe('runShiftLeftGates', () => {
  it('passes clean code read from the repo', async () => {
    const repo = await repoWith({ '.latte/gates.json': TIMEOUT_GATES, 'src/chat/a.ts': 'callModel({ timeoutMs: 1 });' });
    const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: ['src/chat/a.ts', 'src/chat/deleted.ts'], diffText: '+ok' });
    expect(report).toMatchObject({ passed: true, violations: [], warnings: [], protectedPaths: [], secretFindings: [] });
    expect(report.summary).toContain('통과');
  });

  it('fails on an invariant violation and on a secret, with file:line and no raw token', async () => {
    const repo = await repoWith({ '.latte/gates.json': TIMEOUT_GATES, 'src/chat/a.ts': '\ncallModel({ tier: "C" });' });
    const diffText = ['diff --git a/src/k.ts b/src/k.ts', '--- a/src/k.ts', '+++ b/src/k.ts', '@@ -3,0 +4,2 @@', '+const a = 1;', `+const k = '${FAKE_KEY}';`].join('\n');
    const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: ['src/chat/a.ts', 'src/k.ts'], diffText });
    expect(report.passed).toBe(false);
    expect(report.violations.map((v) => `${v.rule} ${v.file}:${v.line}`)).toEqual(['call_missing_timeout src/chat/a.ts:2', 'diff_secrets src/k.ts:5']);
    expect(report.secretFindings).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain(FAKE_KEY);
  });

  it('reports protected paths as a non-blocking approval warning', async () => {
    const report = await runShiftLeftGates({ repoRoot: await repoWith(), changedFiles: ['migrations/001.sql', 'src/a.ts'] });
    expect(report.passed).toBe(true);
    expect(report.protectedPaths).toEqual(['migrations/001.sql']);
    expect(report.warnings.map((w) => w.rule)).toEqual(['protected_paths']);
  });

  it('downgrades a rule to a warning and disables one by config', async () => {
    const files = [{ path: 'src/chat/a.ts', content: 'callModel({ a: maskPii(s.slice(0, 1)) });' }];
    const repo = await repoWith({ '.latte/gates.json': gatesJson({ invariants: { rules: { call_missing_timeout: { severity: 'warning', functions: ['callModel'] }, slice_before_mask: { enabled: false } } } }) });
    const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: [], files });
    expect(report.passed).toBe(true);
    expect(report.warnings.map((w) => w.rule)).toEqual(['call_missing_timeout']);
  });

  it('fails closed on a malformed gates.json and on an oversized principle file', async () => {
    const bad = await runShiftLeftGates({ repoRoot: await repoWith({ '.latte/gates.json': '{' }), changedFiles: [] });
    expect(bad.violations.map((v) => v.rule)).toEqual(['gates_config_invalid']);
    const big = await runShiftLeftGates({ repoRoot: await repoWith({ '.latte/empirical-research.md': 'x'.repeat(2049) }), changedFiles: [] });
    expect(big.violations).toMatchObject([{ rule: 'principles_over_cap', file: '.latte/empirical-research.md' }]);
  });

  it('counts only regular principle files reached without symlinks', async () => {
    const outside = await repoWith({ '.latte/project-goals.md': 'x'.repeat(4096) });
    const linked = await repoWith();
    await fs.symlink(path.join(outside, '.latte'), path.join(linked, '.latte'));
    const files = ['link.md', 'folder.md', 'nested/project-goals.md'].map((path) => ({ path, maxBytes: 1 }));
    const local = await repoWith({ '.latte/gates.json': gatesJson({ principles: { files, maxTotalBytes: 1 } }) });
    await fs.mkdir(path.join(local, '.latte/folder.md'));
    await fs.symlink(path.join(outside, '.latte/project-goals.md'), path.join(local, '.latte/link.md'));
    await fs.symlink(path.join(outside, '.latte'), path.join(local, '.latte/nested'));
    for (const repoRoot of [linked, local]) {
      expect((await runShiftLeftGates({ repoRoot, changedFiles: [] })).violations).toEqual([]);
    }
  });

  it('takes extra protected paths and their severity from the config', async () => {
    const repo = await repoWith({ '.latte/gates.json': gatesJson({ invariants: { rules: { protected_paths: { severity: 'error', extraPaths: ['deploy/', 'infra/main.tf'] } } } }) });
    const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: ['deploy/a.sh', 'infra/main.tf', 'infra/main.tfvars', 'deployment/a.sh'] });
    expect(report.protectedPaths).toEqual(['deploy/a.sh', 'infra/main.tf']);
    expect(report.violations.map((v) => v.rule)).toEqual(['protected_paths']);
  });

  it('a secret blocks the pre-PR gate even when the config softens the line-by-line rule', async () => {
    const prePr = { ciPassed: true, makerFamily: 'anthropic', reviewerFamilies: ['openai'], sensitivity: 'public' } as const;
    for (const [diff_secrets, rules] of [[{}, ['diff_secrets']], [{ severity: 'warning' }, ['pre_pr:secret_leak']], [{ enabled: false }, ['pre_pr:secret_leak']]] as const) {
      const repo = await repoWith({ '.latte/gates.json': gatesJson({ invariants: { rules: { diff_secrets } } }) });
      const report = await runShiftLeftGates({ repoRoot: repo, changedFiles: ['a.ts'], diffText: `+${FAKE_KEY}`, prePr });
      expect(report.violations.map((v) => v.rule)).toEqual(rules);
    }
  });

  it('includes the pre-PR blockers when their inputs are given', async () => {
    const report = await runShiftLeftGates({
      repoRoot: await repoWith(), changedFiles: ['src/a.ts'], diffText: '',
      prePr: { ciPassed: false, makerFamily: 'anthropic', reviewerFamilies: ['openai'], sensitivity: 'public' },
    });
    expect(report.passed).toBe(false);
    expect(report.violations.map((v) => v.rule)).toEqual(['pre_pr:ci_not_passed']);
  });
});

describe('verifyBugfixBaselineFailure', () => {
  const res = (code: number, stdout = ''): ExecResult => ({ code, stdout, stderr: '', timedOut: false });
  /** Mock runner: git succeeds, the test command answers per checkout. */
  function mock(answer: { head: ExecResult | Error; base: ExecResult }) {
    const calls: string[] = [];
    let at: 'head' | 'base' = 'head';
    return {
      calls,
      run: async (cmd: string, args: string[]): Promise<ExecResult> => {
        calls.push([cmd, ...args].join(' '));
        if (cmd === 'git') {
          if (args.includes('rev-parse')) return res(0, args.at(-1)!.startsWith('HEAD') ? 'a'.repeat(40) : 'b'.repeat(40));
          if (args.includes('--detach') && args.at(-1) === 'b'.repeat(40)) at = 'base';
          return res(0);
        }
        const r = answer[at];
        if (r instanceof Error) throw r;
        return r;
      },
    };
  }
  const removed = (calls: string[]) => calls.some((c) => c.includes('worktree remove'));

  it('is ok when the test fails on the base and passes on HEAD', async () => {
    const m = mock({ head: res(0), base: res(1, '1 failed') });
    const out = await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['vitest', 'run', 't.test.ts'], testPaths: ['t.test.ts'], run: m.run });
    expect(out).toMatchObject({ ok: true, reason: 'verified' });
    expect(m.calls.filter((c) => c.includes('ls-tree') && c.endsWith(' -- vitest run t.test.ts'))).toHaveLength(2);
    expect(m.calls.some((c) => c.endsWith(`checkout ${'a'.repeat(40)} -- t.test.ts`))).toBe(true);
    expect(removed(m.calls)).toBe(true);
  });

  it.each([
    ['the base passes too', { head: res(0), base: res(0) }, 'base_passes'],
    ['HEAD fails', { head: res(1), base: res(1) }, 'head_fails'],
    ['the base run timed out', { head: res(0), base: { ...res(1), timedOut: true } }, 'error'],
    ['the command cannot start on the base', { head: res(0), base: res(-1) }, 'error'],
    ['the base shell cannot find the command', { head: res(0), base: res(127) }, 'baseline_test_missing'],
    ['the base shell cannot execute the command', { head: res(0), base: res(126) }, 'baseline_test_missing'],
    ['HEAD itself cannot find the command', { head: res(127), base: res(127) }, 'head_fails'],
    ['the runner throws', { head: new Error('boom'), base: res(1) }, 'error'],
  ])('is not ok when %s, and still cleans up', async (_name, answer, reason) => {
    const m = mock(answer);
    const out = await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['t'], run: m.run });
    expect(out).toMatchObject({ ok: false, reason });
    expect(removed(m.calls)).toBe(true);
  });

  it('works against a real git repository and leaves no worktree behind', async () => {
    const repo = await tempDir();
    const git = (...a: string[]) => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo });
    await git('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(repo, 'v.txt'), 'bug');
    await git('add', '.'); await git('commit', '-qm', 'base');
    await git('checkout', '-qb', 'fix');
    await fs.writeFile(path.join(repo, 'v.txt'), 'fixed');
    await fs.writeFile(path.join(repo, 'check.sh'), 'grep -q fixed v.txt');
    await git('add', '.'); await git('commit', '-qm', 'fix');

    const opts = { repoRoot: repo, baseRef: 'main', command: ['sh', 'check.sh'], testPaths: ['check.sh'] };
    expect(await verifyBugfixBaselineFailure(opts)).toMatchObject({ ok: true, reason: 'verified' });
    expect(await verifyBugfixBaselineFailure({ ...opts, command: ['true'] })).toMatchObject({ ok: false, reason: 'base_passes' });
    expect(await verifyBugfixBaselineFailure({ ...opts, baseRef: 'nope' })).toMatchObject({ ok: false, reason: 'error' });
    expect((await git('worktree', 'list')).stdout.trim().split('\n')).toHaveLength(1);
    expect((await git('status', '--porcelain')).stdout).toBe('');
  });

  it.each(['--upload-pack=x', '-f', 'main other', 'a..b', 'main\n', ''])('refuses the base ref %j before running anything', async (baseRef) => {
    const m = mock({ head: res(0), base: res(1) });
    expect(await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['t'], baseRef, run: m.run })).toMatchObject({ ok: false, reason: 'error' });
    expect(m.calls).toEqual([]);
  });

  it.each(['../outside.test.ts', '/etc/hosts', '--ours', ':(top)x', '.'])('refuses the test path %j before running anything', async (p) => {
    const m = mock({ head: res(0), base: res(1) });
    expect(await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['t'], testPaths: [p], run: m.run })).toMatchObject({ ok: false, reason: 'error' });
    expect(m.calls).toEqual([]);
  });

  /** A real repository: `main` holds `base`, the checked-out `fix` branch adds `head` on top. */
  async function gitRepo(base: Record<string, string>, head: Record<string, string>): Promise<string> {
    const repo = await tempDir();
    const git = (...a: string[]) => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo });
    const commit = async (files: Record<string, string>, message: string) => {
      for (const [rel, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
        await fs.writeFile(path.join(repo, rel), content);
      }
      await git('add', '.'); await git('commit', '-qm', message);
    };
    await git('init', '-q', '-b', 'main');
    await commit(base, 'base');
    await git('checkout', '-qb', 'fix');
    await commit(head, 'fix');
    return repo;
  }

  it.each([
    ['a script argument', ['sh', 'check.sh']],
    ['a path with ./', ['sh', './check.sh']],
    ['a path inside a shell string', ['sh', '-c', 'cd . && sh "t/check.sh"']],
    ['a directory', ['sh', '-c', 'for f in t/*; do sh $f || exit 1; done', 't/']],
    ['a file next to one the base has', ['sh', '-c', 'sh old.sh && sh check.sh']],
  ])('does not take a newly added test missing from the base for a reproduced bug: %s', async (_name, command) => {
    const repo = await gitRepo({ 'v.txt': 'same', 'old.sh': 'exit 0' }, { 'check.sh': 'exit 0', 't/check.sh': 'exit 0' });
    const out = await verifyBugfixBaselineFailure({ repoRoot: repo, baseRef: 'main', command });
    expect(out).toMatchObject({ ok: false, reason: 'baseline_test_missing' });
    expect(out.detail).toMatch(/check\.sh|\bt\b/);
    expect(out.detail).toContain('testPaths');
  });

  it('does not accept a new file that only an existing script refers to', async () => {
    const repo = await gitRepo({ 'all.sh': 'sh new.sh' }, { 'new.sh': 'exit 0' });
    expect(await verifyBugfixBaselineFailure({ repoRoot: repo, baseRef: 'main', command: ['sh', 'all.sh'] }))
      .toMatchObject({ ok: false, reason: 'baseline_test_missing' });
  });

  it('verifies a newly added test copied onto the base by file or by directory', async () => {
    const repo = await gitRepo({ 'v.txt': 'bug' }, { 'v.txt': 'fixed', 't/check.sh': 'grep -q fixed v.txt' });
    for (const testPaths of [['t/check.sh'], ['./t/']]) {
      expect(await verifyBugfixBaselineFailure({ repoRoot: repo, baseRef: 'main', command: ['sh', 't/check.sh'], testPaths }))
        .toMatchObject({ ok: true, reason: 'verified' });
    }
    const harmless = await gitRepo({ 'v.txt': 'same' }, { 'check.sh': 'exit 0' });
    expect(await verifyBugfixBaselineFailure({ repoRoot: harmless, baseRef: 'main', command: ['sh', 'check.sh'], testPaths: ['check.sh'] }))
      .toMatchObject({ ok: false, reason: 'base_passes' });
  });

  it.each([
    'sh: 0: cannot open check.sh: No such file',
    'sh: check.sh: No such file or directory',
    "Error: ENOENT: no such file or directory, open 'x.json'",
    'No test files found, exiting with code 1',
    'No tests found, exiting with code 1',
    "Error: Cannot find module '../src/new.js' imported from t.test.ts",
    "ModuleNotFoundError: No module named 'new'",
    'ERROR: file or directory not found: tests/test_new.py',
    'sh: vitest: command not found',
    'npm error Missing script: "test:new"',
    'ERR_PNPM_NO_SCRIPT  Missing script: test:new',
    'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found',
  ])('does not accept a base run that failed with: %s', async (output) => {
    for (const base of [res(1, output), { ...res(1), stderr: `${output}\n${'x'.repeat(5000)}` }]) {
      const m = mock({ head: res(0), base });
      expect(await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['t'], run: m.run })).toMatchObject({ ok: false, reason: 'baseline_test_missing' });
      expect(removed(m.calls)).toBe(true);
    }
  });

  it('still accepts an assertion failure that merely mentions such words', async () => {
    const m = mock({ head: res(0), base: res(1, 'FAIL t.test.ts > maps ENOENT to 404\nAssertionError: expected 500 to be 404 // user not found') });
    expect(await verifyBugfixBaselineFailure({ repoRoot: await repoWith(), command: ['t'], run: m.run })).toMatchObject({ ok: true, reason: 'verified' });
  });
});

describe('injection wiring', () => {
  const collect = (repo: string) => collectInstructions({ cwd: repo, vendors: ['claude'], home: path.join(repo, 'home'), repoRoot: repo, pathEnv: '', extraDirs: [] });

  it('collectInstructions only gains the .latte entries', async () => {
    const repo = await repoWith({ 'CLAUDE.md': 'rules' });
    const before = await collect(repo);
    expect(before.files.map((f) => f.label)).toEqual(['프로젝트 CLAUDE.md', 'AX 하네스 지침']);
    await fs.mkdir(path.join(repo, '.latte'));
    await fs.writeFile(path.join(repo, '.latte', 'design-principles.md'), 'PRINCIPLE');
    const after = await collect(repo);
    const added = after.files.filter((f) => f.label.startsWith('.latte/'));
    expect(added).toEqual([{ vendor: 'all', scope: 'project', label: '.latte/design-principles.md', path: path.join(repo, '.latte', 'design-principles.md'), content: 'PRINCIPLE' }]);
    expect({ ...after, files: after.files.filter((f) => !f.label.startsWith('.latte/')) }).toEqual(before);
  });

  it('defaultCoordinatorBlock is unchanged without the options and appends concise sections with them', () => {
    const roles = { coordinator: 'claude:opus', ui: ['claude:opus'], backend: ['codex:default'], review: ['codex:default'] };
    const base = defaultCoordinatorBlock(roles);
    expect(defaultCoordinatorBlock(roles, { principlesBlock: '', gatesSummary: '  ' })).toBe(base);
    const out = defaultCoordinatorBlock(roles, { principlesBlock: 'PRINCIPLES', gatesSummary: 'GATES' });
    expect(out.startsWith(base)).toBe(true);
    expect(out).toContain('PRINCIPLES');
    expect(out).toContain('GATES');
  });
});

describe('initLatteWorkspace', () => {
  const FILES = ['.latte/design-principles.md', '.latte/project-goals.md', '.latte/empirical-research.md', '.latte/gates.json'];
  const read = (repo: string, rel: string) => fs.readFile(path.join(repo, rel), 'utf8');

  it('creates four files that load untruncated and pass their own gates', async () => {
    const repo = await repoWith();
    expect(await initLatteWorkspace(repo, { projectName: 'Demo' })).toEqual({ created: FILES, skipped: [], root: repo });
    const loaded = await loadLattePrinciples(repo);
    for (const f of loaded.files) expect(f).toMatchObject({ truncated: false, content: (await read(repo, f.label)).trim() });
    expect(loaded.files).toHaveLength(3);
    expect(loaded.files[1]!.content).toMatch(/^# Demo: project goals\n/);
    for (const phrase of ['Mechanical rules belong in code or tests', 'small atomic commits', 'Blind cross-vendor review', 'reproduce-first']) expect(loaded.files[0]!.content).toContain(phrase);
    expect(await loadLatteGatesConfig(repo)).toMatchObject({ source: 'file', errors: [], config: { version: 1 } });
    expect(await runShiftLeftGates({ repoRoot: repo, changedFiles: ['src/a.ts'] })).toMatchObject({ passed: true, warnings: [] });
  });

  it('keeps existing files, fills in missing ones, and overwrites only with force', async () => {
    const repo = await repoWith({ '.latte/project-goals.md': 'MINE, and longer than nothing' });
    expect(await initLatteWorkspace(repo)).toMatchObject({ created: FILES.filter((f) => f !== '.latte/project-goals.md'), skipped: ['.latte/project-goals.md'] });
    expect(await read(repo, '.latte/project-goals.md')).toContain('MINE');
    expect(await initLatteWorkspace(repo)).toMatchObject({ created: [], skipped: FILES });
    expect(await initLatteWorkspace(repo, { force: true })).toMatchObject({ created: FILES, skipped: [] });
    expect(await read(repo, '.latte/project-goals.md')).toMatch(new RegExp(`^# ${path.basename(repo)}: `));
  });

  it('keeps the project name on one bounded line', async () => {
    const repo = await repoWith();
    await initLatteWorkspace(repo, { projectName: `A\n## Injected\u0000 ${'가'.repeat(5000)}` });
    const goals = await read(repo, '.latte/project-goals.md');
    expect(goals.split('\n')[0]).toMatch(/^# A ## Injected 가+: project goals$/);
    expect(bytes(goals)).toBeLessThanOrEqual(3072);
  });

  it('refuses symlinks and non-files without writing anything, with and without force', async () => {
    const outside = await tempDir();
    await fs.writeFile(path.join(outside, 'target.json'), 'ORIGINAL');
    const linkedDir = await repoWith();
    await fs.symlink(outside, path.join(linkedDir, '.latte'));
    const linkedFile = await repoWith({ '.latte/.keep': '' });
    await fs.symlink(path.join(outside, 'target.json'), path.join(linkedFile, '.latte/gates.json'));
    const dangling = await repoWith({ '.latte/.keep': '' });
    await fs.symlink(path.join(outside, 'new.json'), path.join(dangling, '.latte/gates.json'));
    const notADir = await repoWith({ '.latte': 'file' });

    for (const force of [false, true]) {
      for (const repo of [linkedDir, linkedFile, dangling, notADir]) await expect(initLatteWorkspace(repo, { force })).rejects.toThrow(/symlink/);
      await expect(initLatteWorkspace(path.join(outside, 'missing'), { force })).rejects.toThrow('Not a directory');
    }
    expect(await fs.readdir(outside)).toEqual(['target.json']);
    expect(await read(outside, 'target.json')).toBe('ORIGINAL');
    for (const repo of [linkedFile, dangling]) expect((await fs.readdir(path.join(repo, '.latte'))).sort()).toEqual(['.keep', 'gates.json']);
  });
});

describe('pre-PR gates', () => {
  // Joined at runtime, so neither this file's diff nor a secret scanner sees a credential.
  const j = (...parts: string[]) => parts.join('');
  const SECRETS: [string, string, string][] = [
    ['openai_key', j('sk-', 'proj-abc123def456ghi789jkl012'), 'sk-proj-***'],
    ['anthropic_key', FAKE_KEY, 'sk-ant-***'],
    ['github_token', j('gh', 'p_1234567890abcdefghijABCDEFGHIJ123456'), 'ghp_***'],
    ['aws_access_key', j('AK', 'IA1234567890ABCDEF'), 'AKIA***'],
    ['google_api_key', j('AI', 'zaSyA1234567890abcdefghijklmnopqrstuv'), 'AIza***'],
    ['slack_token', j('xo', 'xb-1234567890-abcdefghijkl'), 'xoxb-***'],
    ['stripe_key', j('sk', '_live_1234567890abcdefghijklmnop'), 'sk_live_***'],
    ['private_key', j('-----BEGIN RSA ', 'PRIVATE KEY-----'), '-----BEGIN PRIVATE KEY-----***'],
    ['database_url', j('postgres://svc:', 'S3cureValue9@db.example.com:5432/app'), 'postgres://***'],
    ['database_url', j('redis://:', 'S3cureValue9@cache.example.com:6379/0'), 'redis://***'],
  ];

  it.each(SECRETS)('finds a %s in added lines only and never returns it', (kind, raw, redacted) => {
    expect(detectDiffSecrets([`+++ b/${raw}`, ` ${raw}`, `-${raw}`, `+x = "${raw}"`].join('\n'))).toEqual([{ kind, line: 4, redacted }]);
  });

  it('ignores local and placeholder database fixtures', () => {
    expect(detectDiffSecrets([
      '+postgres://app:S3cure99@127.0.0.1:5432/app_test',
      '+redis://svc:S3cure99@localhost:6379/0',
      '+postgres://user:password@db.example.com:5432/app',
      '+postgres://${DB_USER}:${DB_PASS}@db.example.com:5432/app',
    ].join('\n'))).toEqual([]);
    expect(detectDiffSecrets('')).toEqual([]);
  });

  it('classifies generic high-risk paths in any layout, not look-alikes', () => {
    const risky = [
      '.github/workflows/ci.yml', 'migrations/001_init.sql', 'packages/db/migrations/002.sql', 'src/auth/session.ts', 'src/authorize.ts',
      'src/billing/invoice.ts', 'src/payments/gateway.ts', 'src/stripe-webhook.ts', 'ios/KeychainStore.swift', 'src/secret-store.ts', 'src/oauth/client.ts',
    ];
    expect(classifyProtectedPaths([...risky, 'README.md', 'src/authors.ts', 'docs/author/index.md', 'src/migrations/run.ts', '', risky[0]!])).toEqual(risky);
  });

  it('sees UI sources outside tests', () => {
    for (const f of ['a/App.tsx', 'a/View.jsx', 'ios/Home.swift', 'android/Main.kt', 'a.css', 'a.scss', 'web/index.html']) expect(isUiChangeSet([f]), f).toBe(true);
    expect(isUiChangeSet(['tests/ui/App.tsx', 'src/__tests__/View.swift', 'src/a.ts'])).toBe(false);
  });

  const clean: PrePrGateRequest = { changedFiles: ['src/a.ts'], diffText: '+const ok = 1;', ciPassed: true, makerFamily: 'anthropic', reviewerFamilies: ['google'], sensitivity: 'masked' };

  it('passes a clean cross-vendor change and flags protected paths without blocking', () => {
    expect(evaluatePrePrGates(clean)).toEqual({ passed: true, blockers: [], secretFindings: [], protectedPaths: [], requiresOwnerApproval: false, isUiChange: false });
    expect(evaluatePrePrGates({ ...clean, changedFiles: ['src/auth/a.ts'] })).toMatchObject({ passed: true, protectedPaths: ['src/auth/a.ts'], requiresOwnerApproval: true });
  });

  it('reports every blocker in order', () => {
    expect(evaluatePrePrGates({ ...clean, changedFiles: ['src/Main.tsx'], diffText: `+${FAKE_KEY}`, ciPassed: false, reviewerFamilies: ['anthropic'], requireVisualEvidence: true }).blockers)
      .toEqual(['secret_leak', 'ci_not_passed', 'missing_cross_vendor_review', 'missing_visual_evidence']);
  });

  it('needs a reviewer from another family, and honors restricted families', () => {
    const blockers = (over: Partial<PrePrGateRequest>) => evaluatePrePrGates({ ...clean, ...over }).blockers;
    expect(blockers({ reviewerFamilies: [] })).toEqual(['missing_cross_vendor_review']);
    expect(blockers({ reviewerFamilies: ['deepseek'], sensitivity: 'sensitive' })).toEqual([]);
    const restrictedFamilies = ['deepseek'] as const;
    expect(blockers({ restrictedFamilies, reviewerFamilies: ['deepseek'] })).toEqual(['missing_cross_vendor_review']);
    expect(blockers({ restrictedFamilies, reviewerFamilies: ['deepseek', 'google'] })).toEqual([]);
    expect(blockers({ restrictedFamilies, reviewerFamilies: ['deepseek', 'google'], sensitivity: 'sensitive' })).toEqual(['missing_cross_vendor_review']);
    expect(blockers({ restrictedFamilies, makerFamily: 'deepseek', sensitivity: 'sensitive' })).toEqual(['missing_cross_vendor_review']);
  });

  it('lets a person take over the visual check', () => {
    const ui = { ...clean, changedFiles: ['src/Main.tsx'], requireVisualEvidence: true };
    expect(evaluatePrePrGates({ ...ui, hasVisualBeforeAfter: true })).toMatchObject({ passed: true, requiresOwnerApproval: false });
    expect(evaluatePrePrGates({ ...ui, allowOwnerVisualReview: true })).toMatchObject({ passed: true, requiresOwnerApproval: true });
  });
});

describe('worker results', () => {
  const tool = (over: Partial<DevTool>): DevTool => ({ id: 'x', name: 'Bash', summary: '', status: 'done', ...over });
  const bash = (command: string, status: DevTool['status'] = 'done') => tool({ input: JSON.stringify({ command }), status });
  const edit = tool({ name: 'Edit', input: '{"file_path":"src/a.ts"}' });
  const claim = 'Done.\nEVIDENCE:\n- `pnpm test` → exit 0\nVERDICT: PASS';

  it('parses evidence, commands and the verdict, ignoring fenced examples', () => {
    expect(wr.parseWorkerResult('```\nVERDICT: BLOCKED\n```\n**EVIDENCE:**\n- `pnpm test` → 12 passed\n  in 3 s\n- tsc --noEmit → exit 0\n\n**VERDICT: ISSUES**')).toEqual({
      role: 'implement', verdict: 'ISSUES', hasEvidence: true, readOnly: false,
      evidence: ['`pnpm test` → 12 passed in 3 s', 'tsc --noEmit → exit 0'], commands: ['pnpm test', 'tsc --noEmit'],
    });
    expect(wr.parseWorkerResult('EVIDENCE: n/a (read-only)\nVERDICT: PASS', 'formalize')).toMatchObject({ role: 'formalize', readOnly: true, evidence: [] });
    expect(wr.parseWorkerResult(undefined)).toMatchObject({ hasEvidence: false, commands: [] });
  });

  it('parses one- and two-axis reviews; out-of-scope notes never block', () => {
    const head = 'a'.repeat(40);
    expect(wr.parseReviewResult(`SPEC_VERDICT: PASS\nQUALITY_VERDICT: PASS\nOUT_OF_SCOPE: rename x\nREVIEWED_HEAD: ${head}\nVERDICT: PASS`))
      .toEqual({ specVerdict: 'PASS', qualityVerdict: 'PASS', verdict: 'PASS', reviewedHead: head, outOfScopeNotes: ['rename x'] });
    expect(wr.parseReviewResult('SPEC_VERDICT: FAIL\nQUALITY_VERDICT: PASS\nVERDICT: PASS').verdict).toBe('BLOCK');
    expect(wr.parseReviewResult('VERDICT: BLOCK').verdict).toBe('BLOCK');
    expect(wr.parseReviewResult('looks good').verdict).toBe('UNKNOWN');
    expect(wr.extractOutOfScopeNotes('OUT_OF_SCOPE: none\n- OUT_OF_SCOPE: a\n- OUT_OF_SCOPE: a')).toEqual(['a']);
    expect(wr.parseWorkerResult('QUALITY_VERDICT: BLOCK\nVERDICT: PASS', 'review').verdict).toBe('BLOCK');
  });

  it.each<[string, DevTool[], wr.EvidenceAssessment]>([
    ['a finished matching call', [edit, bash('cd app && CI=1 timeout 60 pnpm test --run')], 'verified'],
    ['a call before the last edit', [bash('pnpm test'), edit], 'stale'],
    ['a failed patch that still left a diff', [bash('pnpm test'), tool({ name: 'apply_patch', status: 'error', diff: '+x' })], 'stale'],
    ['a failed edit without a diff', [bash('pnpm test'), { ...edit, status: 'error' }], 'verified'],
    ['a failed call', [bash('pnpm test', 'error')], 'claimed'],
    ['a mention only', [bash('echo "pnpm test"')], 'claimed'],
    ['a call that may not have run', [bash('false && pnpm test || true')], 'claimed'],
    ['no calls', [], 'claimed'],
  ])('assesses %s', (_name, tools, status) => { expect(wr.assessEvidence(claim, tools)).toBe(status); });

  it('explains stale evidence and knows missing and read-only evidence', () => {
    expect(wr.assessEvidenceDetail(claim, [bash('pnpm test'), edit])).toEqual({ status: 'stale', reason: wr.STALE_EVIDENCE_REASON, lastEditIndex: 1, lastVerifiedIndex: 0 });
    expect(wr.assessEvidence('VERDICT: PASS', [bash('pnpm test')])).toBe('none');
    expect(wr.assessEvidence('EVIDENCE: n/a (read-only)', [])).toBe('n/a');
    expect([wr.lastMutatingToolIndex([edit, bash('ls')]), wr.lastMutatingToolIndex([]), wr.lastMutatingToolIndex(undefined)]).toEqual([0, -1, -1]);
  });

  it('splits shell lines into the commands a successful call proves', () => {
    const proven = (cmd: string) => wr.splitShellSegments(cmd).filter((s) => !s.conditional).map((s) => s.text);
    expect(proven('a 2>&1 | tail -1 && b "x; y"')).toEqual(['a 2>&1', 'tail -1', 'b "x; y"']);
    expect(proven('a && b; c')).toEqual(['a', 'c']);
    expect(proven('a || b')).toEqual(['a']);
    expect(proven('a & b # c')).toEqual(['b']);
    for (const cmd of ['(a)', 'a $(b)', 'if a; then b; fi', 'cat <<E', 'a "b']) expect(wr.splitShellSegments(cmd), cmd).toEqual([]);
  });

  it('flags an empty patch only for a code change with a confirmed empty diff', () => {
    const empty = { tools: [bash('pnpm test')], hasDiffChanges: false, text: claim };
    expect(wr.assessCompletionPatch(empty)).toMatchObject({ emptyPatch: true, gap: 'empty_patch' });
    expect(wr.assessCompletionPatch({ ...empty, role: 'perf' }).emptyPatch).toBe(true);
    for (const over of [{ role: 'review' }, { role: 'formalize' }, { kind: 'investigate' }, { hasDiffChanges: undefined }, { hasDiffChanges: true }, { tools: [edit] }, { text: 'VERDICT: BLOCKED' }] as Partial<wr.CompletionPatchInput>[]) {
      expect(wr.assessCompletionPatch({ ...empty, ...over }).emptyPatch, JSON.stringify(over)).toBe(false);
    }
  });

  it('normalizes task kinds and gives each its directive', () => {
    expect([' BugFix ', 'nope', 3].map(wr.normalizeTaskKind)).toEqual(['bugfix', undefined, undefined]);
    expect(wr.TASK_KINDS.filter((k) => wr.kindDirective(k))).toEqual(['bugfix', 'refactor', 'investigate']);
  });

  it('fingerprints the same failure alike across paths, times, ids and numbers', () => {
    const fail = (n: number, id: string) => `2026-01-0${n}T10:00:0${n}Z /tmp/run-${n}/a.ts:${n}:1 ${id} Error: connection refused`;
    const a = wr.failureFingerprint(fail(1, '550e8400-e29b-41d4-a716-446655440000'));
    expect(a).toBe(wr.failureFingerprint(fail(2, '123e4567-abcd-41d4-a716-446655449999')));
    expect(a).not.toBe(wr.failureFingerprint('Error: assertion failed'));
  });

  it('contracts name exactly the labels the parsers read', () => {
    for (const c of [wr.WORKER_RESULT_CONTRACT, wr.FORMALIZER_CONTRACT, wr.PERF_DEMON_CONTRACT]) expect(c).toMatch(/EVIDENCE:[\s\S]*VERDICT: /);
    for (const c of [wr.REVIEWER_CONTRACT, wr.SCOPED_REREVIEW_CONTRACT]) for (const label of ['SPEC_VERDICT', 'QUALITY_VERDICT', 'REVIEWED_HEAD', 'BLOCKING:']) expect(c).toContain(label);
    for (const c of [wr.EVIDENCE_FOLLOW_UP, wr.STALE_EVIDENCE_FOLLOW_UP, wr.EMPTY_PATCH_FOLLOW_UP]) expect(c).toContain('VERDICT:');
    expect(wr.PREMISE_CHECK_DIRECTIVE).toContain('assumption');
  });
});
