import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoArchiveSweeper, inspectMergedSessionWorktree } from '../src/dev-studio/auto-archive.js';
import {
  computeWorktreeDiffStamp,
  RACY_WRITE_MARGIN_MS,
  SettledDiffCache,
} from '../src/dev-studio/internal/diff-cache.js';
import {
  GitAdmissionQueue,
  readOnlyGitEnv,
  waitForIndexLockRelease,
} from '../src/dev-studio/internal/git-exec.js';
import { isHeadEquivalentToMergedPr } from '../src/dev-studio/internal/git-merge-equivalence.js';
import {
  LSOF_LISTEN_ARGS,
  parseLsofListeners,
  parseNetstatListeners,
  PreviewService,
} from '../src/dev-studio/preview.js';
import {
  AX_TRASH_PREFIX,
  inspectWorktree,
  removeSessionWorktree,
  sweepAxTrash,
} from '../src/dev-studio/worktree-cleanup.js';
import { WorktreeLabelProxy } from '../src/dev-studio/worktree-proxy.js';
import {
  applyWorktreeSetup,
  buildWorktreeEnv,
  trustWorktreeConfig,
  WORKTREE_CONFIG_FILE,
  worktreeConfigHash,
  worktreePortOffset,
} from '../src/dev-studio/worktree-setup.js';
import type { DevSessionSummary } from '../src/dev-studio/types.js';

const execFileAsync = promisify(execFile);

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const git = (cwd: string, args: string[]) => execFileAsync('git', args, { cwd });

async function initGitRepo(dir: string, branch = 'main'): Promise<string> {
  await git(dir, ['init', '-b', branch]);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test']);
  await fs.writeFile(path.join(dir, 'README.md'), 'init\n', 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'init']);
  return (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Wave 5A.1: readOnlyGitEnv, GitAdmissionQueue & waitForIndexLockRelease', () => {
  it('injects non-locking non-interactive env vars without mutating baseEnv', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', CUSTOM: '1' };
    const env = readOnlyGitEnv(base);
    expect(env.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(env.GIT_NO_LAZY_FETCH).toBe('1');
    expect(env.GIT_ALLOW_PROTOCOL).toBe('');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
    expect(env.CUSTOM).toBe('1');
    expect(base.GIT_OPTIONAL_LOCKS).toBeUndefined();
  });

  it('reserves interactive headroom per lane and promotes aged waiters after 15s', async () => {
    let clock = 1_000_000;
    const queue = new GitAdmissionQueue({ now: () => clock, agingMs: 15_000 });

    // Fill all 4 base slots on `general` with background jobs
    const releases: Array<() => void> = [];
    for (let i = 0; i < 4; i++) {
      releases.push(await queue.acquire('general', 'background'));
    }
    expect(queue.stats().general.active).toBe(4);

    // 5th background job must queue (base=4 reached)
    let bg5Started = false;
    const order: string[] = [];
    const bg5P = queue.acquire('general', 'background').then((rel) => {
      bg5Started = true;
      order.push('bg5');
      return rel;
    });
    await Promise.resolve();
    expect(bg5Started).toBe(false);
    expect(queue.stats().general.queued).toBe(1);

    // Interactive jobs use the +2 headroom immediately!
    const int1 = await queue.acquire('general', 'interactive');
    const int2 = await queue.acquire('general', 'interactive');
    expect(queue.stats().general.active).toBe(6);

    // Advance clock 16s so bg5 ages from background(0) -> rank 1, beating a newly queued background job
    clock += 16_000;
    const bg6P = queue.acquire('general', 'background').then((rel) => { order.push('bg6'); return rel; });
    const normP = queue.acquire('general', 'normal').then((rel) => { order.push('normal'); return rel; });

    // Release headroom + 3 base slots so queued jobs drain in priority+aging order
    int1();
    int2();
    releases.pop()!();
    releases.pop()!();
    releases.pop()!();

    const [r5, rNorm, r6] = await Promise.all([bg5P, normP, bg6P]);
    // bg5 aged to rank 1 with earlier seq than norm (also rank 1), both beat fresh bg6 (rank 0)
    expect(order[0]).toBe('bg5');
    expect(order[1]).toBe('normal');
    expect(order[2]).toBe('bg6');

    r5();
    rNorm();
    r6();
    releases.pop()!();
    expect(queue.stats().general).toMatchObject({ active: 0, queued: 0 });
  });

  it('waits for index.lock release and flags unchanged stale locks', async () => {
    const repo = await makeTempDir('ax-lock-');
    await initGitRepo(repo);
    const gitDir = path.join(repo, '.git');
    const lockFile = path.join(gitDir, 'index.lock');

    // No lock -> immediate release
    expect(await waitForIndexLockRelease(gitDir)).toMatchObject({ released: true, stale: false });

    // Transient lock released after 40ms
    await fs.writeFile(lockFile, 'busy', 'utf8');
    setTimeout(() => { void fs.unlink(lockFile).catch(() => undefined); }, 40);
    const ok = await waitForIndexLockRelease(gitDir, { pollMs: 15, maxWaitMs: 500 });
    expect(ok.released).toBe(true);
    expect(ok.stale).toBe(false);

    // Persistent unchanged lock -> stale: true
    await fs.writeFile(lockFile, 'stuck', 'utf8');
    const stale = await waitForIndexLockRelease(gitDir, { pollMs: 15, maxWaitMs: 60 });
    expect(stale.released).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.signature).toMatch(/^\d+(\.\d+)?:\d+$/);
  });
});

describe('Wave 5A.2: WorktreeDiffStamp 2000ms racy-write guard & SettledDiffCache generation fence', () => {
  it('refuses caching inside the 2000ms racy window and hits cache once settled', async () => {
    const repo = await makeTempDir('ax-stamp-');
    const headOid = await initGitRepo(repo);

    // Immediately after writes -> within 2000ms racy window -> settled: false
    const nowReal = Date.now();
    const racy = await computeWorktreeDiffStamp(repo, { now: () => nowReal });
    expect(racy).not.toBeNull();
    expect(racy!.headOid).toBe(headOid);
    expect(racy!.settled).toBe(false);

    let clock = racy!.newestTimestampMs + 500;
    const cache = new SettledDiffCache<string>({ now: () => clock });
    let runs = 0;

    // Racy write window -> cache refuses to store, recomputes every call
    await cache.getOrCompute(repo, async () => `diff-${++runs}`);
    await cache.getOrCompute(repo, async () => `diff-${++runs}`);
    expect(runs).toBe(2);
    expect(cache.stats().size).toBe(0);

    // Advance past 2000ms racy-write margin -> settled and cached!
    clock = racy!.newestTimestampMs + RACY_WRITE_MARGIN_MS + 100;
    const v1 = await cache.getOrCompute(repo, async () => `diff-${++runs}`);
    const v2 = await cache.getOrCompute(repo, async () => `diff-${++runs}`);
    expect(v1).toBe('diff-3');
    expect(v2).toBe('diff-3');
    expect(runs).toBe(3);
    expect(cache.stats().size).toBe(1);

    // File mutation invalidates stamp even without calling cache.invalidate()
    await fs.writeFile(path.join(repo, 'README.md'), 'updated content\n', 'utf8');
    const afterMut = await computeWorktreeDiffStamp(repo, { now: () => Date.now() + 5_000 });
    expect(afterMut!.stamp).not.toBe(racy!.stamp);

    // Idle eviction after 10 min
    clock += 10 * 60_000 + 1;
    expect(cache.get(repo, racy!.stamp)).toBeUndefined();
  });

  it('fences cache writes with generation counter when invalidated mid-read', async () => {
    const repo = await makeTempDir('ax-fence-');
    await initGitRepo(repo);
    const baseStamp = await computeWorktreeDiffStamp(repo, { now: () => Date.now() + 10_000 });
    expect(baseStamp?.settled).toBe(true);

    const clock = baseStamp!.newestTimestampMs + 5_000;
    const cache = new SettledDiffCache<string>({ now: () => clock });
    let computeCalls = 0;

    const staleVal = await cache.getOrCompute(repo, async () => {
      computeCalls += 1;
      // Mutation occurs during the read -> generation increments!
      cache.invalidate(repo);
      return 'stale-diff';
    });
    expect(staleVal).toBe('stale-diff');
    expect(cache.stats().size).toBe(0); // Must NOT poison cache!

    const freshVal = await cache.getOrCompute(repo, async () => {
      computeCalls += 1;
      return 'fresh-diff';
    });
    expect(freshVal).toBe('fresh-diff');
    expect(computeCalls).toBe(2);
    expect(cache.stats().size).toBe(1);
  });
});

describe('Wave 5A.3: Squash/Rebase Merge Equivalence, O(1) Rename-to-Trash & Auto-Archive', () => {
  it('proves squash-merged worktree equivalence via quarantine dir, cleans up without --force, and integrates with auto-archive', async () => {
    const repo = await makeTempDir('ax-squash-');
    await initGitRepo(repo, 'main');

    const wtPath = path.join(repo, '.ax-worktrees', 'feat-squash');
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    await git(repo, ['worktree', 'add', '-b', 'ax/feat-squash', wtPath]);

    // Make 2 commits on feature branch
    await fs.writeFile(path.join(wtPath, 'feature.ts'), 'export const a = 1;\n', 'utf8');
    await git(wtPath, ['add', '.']);
    await git(wtPath, ['commit', '-m', 'feat part 1']);
    await fs.writeFile(path.join(wtPath, 'feature.ts'), 'export const a = 2;\n', 'utf8');
    await git(wtPath, ['add', '.']);
    await git(wtPath, ['commit', '-m', 'feat part 2']);
    const featHeadSha = (await git(wtPath, ['rev-parse', 'HEAD'])).stdout.trim();

    // Squash-merge onto main + add an unrelated commit on main afterwards
    await fs.writeFile(path.join(repo, 'feature.ts'), 'export const a = 2;\n', 'utf8');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'feat: squash merge (#42)']);
    await fs.writeFile(path.join(repo, 'other.txt'), 'unrelated\n', 'utf8');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'chore: unrelated main commit']);

    // Count real git objects before equivalence check to verify quarantine leaves .git/objects untouched
    const countObjects = async () => (await git(repo, ['count-objects'])).stdout.trim();
    const beforeObjs = await countObjects();

    // rev-list still shows 2 commits ahead because squash created a different SHA
    expect(Number((await git(wtPath, ['rev-list', '--count', 'main..HEAD'])).stdout.trim())).toBe(2);

    // Quarantine merge-tree proves equivalence!
    expect(await isHeadEquivalentToMergedPr({ repoPath: wtPath, baseBranch: 'main', prHeadSha: featHeadSha, headSha: featHeadSha })).toBe(true);
    expect(await countObjects()).toBe(beforeObjs);

    // inspectWorktree & inspectMergedSessionWorktree detect unpushed: false, mergeEquivalent: true
    const inspected = await inspectWorktree(wtPath, { prHeadSha: featHeadSha });
    expect(inspected).toMatchObject({ exists: true, dirty: false, unpushed: false, branch: 'ax/feat-squash', mergeEquivalent: true });

    const mergedWt = await inspectMergedSessionWorktree(wtPath, [{ number: 42, state: 'MERGED', headSha: featHeadSha }]);
    expect(mergedWt?.unpushed).toBe(false);
    expect(mergedWt?.mergeEquivalent).toBe(true);

    // AutoArchiveSweeper archives the squash-merged session and marks worktreeSafeToClean: true
    const archivedIds: string[] = [];
    const now = new Date('2026-12-21T12:00:00Z');
    const session: DevSessionSummary = {
      id: 'child-squash',
      parentId: 'coord-1',
      source: 'studio',
      title: 'Squash feature',
      repoName: 'repo',
      repoPath: wtPath,
      model: 'claude:sonnet',
      status: 'idle',
      updatedAt: '2026-12-21T11:00:00Z',
      turnCount: 2,
      lastLine: 'done',
      worktree: true,
    };
    const sweeper = new AutoArchiveSweeper({
      listSessions: async () => [session],
      archivedSessionIds: async () => new Set(),
      fetchPr: async () => ({
        ghStatus: 'ok',
        pr: { number: 42, state: 'MERGED', headSha: featHeadSha, mergedAt: '2026-12-21T11:00:00Z' },
      }),
      archive: (ids) => { archivedIds.push(...ids); },
      now: () => now,
      enabled: true,
      dryRun: false,
      log: () => undefined,
    });
    const tick = await sweeper.tick();
    expect(archivedIds).toEqual(['child-squash']);
    expect(tick.archived[0]?.audit).toMatchObject({ worktreeSafeToClean: true, worktreeMergeEquivalent: true });

    // O(1) rename-to-trash removes squash-merged worktree WITHOUT force: true and deletes ax/feat-squash branch!
    const removed = await removeSessionWorktree(wtPath, { prHeadSha: featHeadSha, awaitTrashRm: true });
    expect(removed.removed).toBe(true);
    expect(removed.trashPath).toContain(AX_TRASH_PREFIX);
    expect(await fs.stat(wtPath).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(removed.trashPath!).then(() => true, () => false)).toBe(false);
    expect((await git(repo, ['branch', '--list', 'ax/feat-squash'])).stdout.trim()).toBe('');
  });

  it('rejects merge equivalence when unmerged local commits exist and sweeps abandoned .ax-trash dirs', async () => {
    const repo = await makeTempDir('ax-unmerged-');
    await initGitRepo(repo, 'main');
    const wtRoot = path.join(repo, '.ax-worktrees');
    const wtPath = path.join(wtRoot, 'feat-extra');
    await fs.mkdir(wtRoot, { recursive: true });
    await git(repo, ['worktree', 'add', '-b', 'ax/feat-extra', wtPath]);

    await fs.writeFile(path.join(wtPath, 'f.txt'), 'v1\n', 'utf8');
    await git(wtPath, ['add', '.']);
    await git(wtPath, ['commit', '-m', 'part 1']);
    const prHeadSha = (await git(wtPath, ['rev-parse', 'HEAD'])).stdout.trim();

    // Squash-merge v1 onto main
    await fs.writeFile(path.join(repo, 'f.txt'), 'v1\n', 'utf8');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'squash v1']);

    // Add extra local commit AFTER PR merged -> must NOT be considered merge-equivalent!
    await fs.writeFile(path.join(wtPath, 'extra.txt'), 'unmerged\n', 'utf8');
    await git(wtPath, ['add', '.']);
    await git(wtPath, ['commit', '-m', 'local followup']);

    expect(await isHeadEquivalentToMergedPr({ repoPath: wtPath, baseBranch: 'main', prHeadSha })).toBe(false);
    const inspected = await inspectWorktree(wtPath, { prHeadSha });
    expect(inspected.unpushed).toBe(true);
    expect(await removeSessionWorktree(wtPath, { prHeadSha })).toEqual({ removed: false, reason: 'unpushed' });

    // Crash-resumed trash sweep deletes .ax-trash-<uuid> dirs but leaves normal dirs & symlinks untouched
    const trashDir = path.join(wtRoot, `${AX_TRASH_PREFIX}11111111-2222-3333-4444-555555555555`);
    const victimDir = await makeTempDir('ax-victim-');
    const symlinkTrash = path.join(wtRoot, `${AX_TRASH_PREFIX}aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`);
    await fs.mkdir(trashDir, { recursive: true });
    await fs.writeFile(path.join(trashDir, 'junk.txt'), 'x', 'utf8');
    await fs.symlink(victimDir, symlinkTrash);

    const swept = await sweepAxTrash(wtRoot);
    expect(swept.swept).toEqual([trashDir]);
    expect(await fs.stat(trashDir).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(victimDir).then(() => true, () => false)).toBe(true);
  });
});

describe('Wave 5A.4: buildWorktreeEnv & APFS CoW Clone in worktree-setup', () => {
  it('builds deterministic LATTE_* env vars and clones cowClonePaths while enforcing Wave 1B guards', async () => {
    const axHome = await makeTempDir('ax-setup-home-');
    const repo = await makeTempDir('ax-setup-repo-');
    const outside = await makeTempDir('ax-setup-outside-');
    const wt = await makeTempDir('ax-setup-wt-');

    const envA = buildWorktreeEnv({ repoRoot: repo, worktreePath: wt, workspaceName: 'feat-ui', sessionId: 'sess-42', baseEnv: { BASE: '1' } });
    const envB = buildWorktreeEnv({ repoRoot: repo, worktreePath: wt, workspaceName: 'feat-ui', sessionId: 'sess-42', baseEnv: { BASE: '1' } });
    expect(envA.LATTE_ROOT_PATH).toBe(path.resolve(repo));
    expect(envA.LATTE_WORKTREE_PATH).toBe(path.resolve(wt));
    expect(envA.LATTE_WORKSPACE_NAME).toBe('feat-ui');
    expect(envA.LATTE_SESSION_ID).toBe('sess-42');
    expect(envA.GIT_TERMINAL_PROMPT).toBe('0');
    expect(envA.LATTE_PORT_OFFSET).toBe(envB.LATTE_PORT_OFFSET);
    const offset = Number(envA.LATTE_PORT_OFFSET);
    expect(offset).toBe(worktreePortOffset('sess-42'));
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThanOrEqual(999);

    // Prepare node_modules directory + symlink escape trap
    await fs.mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    await fs.symlink(outside, path.join(repo, 'escape_dir'));

    const cfgRaw = JSON.stringify({
      cowClonePaths: ['node_modules', 'escape_dir'],
      commands: ['pnpm install'],
    });
    await fs.writeFile(path.join(repo, WORKTREE_CONFIG_FILE), cfgRaw, 'utf8');
    await trustWorktreeConfig(axHome, repo, worktreeConfigHash(cfgRaw));

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const res = await applyWorktreeSetup({
      repoRoot: repo,
      worktreePath: wt,
      axHome,
      allowCommands: true,
      sessionId: 'sess-42',
      workspaceName: 'feat-ui',
      runCommand: async (_bin, _args, _cwd, _timeout, env) => { capturedEnv = env; },
    });

    expect(res.cowCloned).toEqual(['node_modules']);
    expect(res.warnings.some((w) => w.includes('escape_dir'))).toBe(true);
    expect(await fs.readFile(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(capturedEnv?.LATTE_SESSION_ID).toBe('sess-42');
    expect(capturedEnv?.LATTE_PORT_OFFSET).toBe(String(offset));
    expect(capturedEnv?.GIT_TERMINAL_PROMPT).toBe('0');
  });
});

describe('Wave 5A.5: Non-blocking lsof/netstat preview & WorktreeLabelProxy HTTP + WS routing', () => {
  it('uses lsof -O -b -w -Fpcnd, caches by (pid, socketId), and falls back to netstat', async () => {
    const parsed = parseLsofListeners('p100\ncnode\nf12\nd0xabc123\nn127.0.0.1:3000\n');
    expect(parsed).toEqual([{ port: 3000, pid: 100, command: 'node', socketId: '0xabc123' }]);

    const netstatOut = [
      'tcp4  0  0  127.0.0.1.3005  *.*  LISTEN',
      'tcp6  0  0  ::1.4173        *.*  LISTEN',
      'tcp4  0  0  127.0.0.1.47617 *.*  LISTEN',
    ].join('\n');
    expect(parseNetstatListeners(netstatOut)).toEqual([{ port: 3005 }, { port: 4173 }]);

    const calls: Array<{ bin: string; args: string[] }> = [];
    let clock = 10_000;
    let lsofMode: 'first' | 'same-sock' | 'new-sock' | 'empty' = 'first';
    const svc = new PreviewService(
      'local',
      async (bin, args) => {
        calls.push({ bin, args: [...args] });
        if (bin === 'lsof' && args.includes('-iTCP')) {
          if (lsofMode === 'empty') return '';
          const sock = lsofMode === 'new-sock' ? '0xdef456' : '0xabc123';
          return `p100\ncvite\nf9\nd${sock}\nn127.0.0.1:5173\n`;
        }
        if (bin === 'lsof' && args.includes('cwd')) return 'p100\nfcwd\nn/tmp/app\n';
        if (bin === 'netstat') return 'tcp4  0  0  *.4000  *.*  LISTEN\n';
        return '';
      },
      undefined,
      async () => 'Dev App',
      () => clock,
    );

    const first = await svc.web();
    expect(first[0]).toMatchObject({ port: 5173, cwd: '/tmp/app', command: 'vite', title: 'Dev App' });
    expect(calls[0]).toEqual({ bin: 'lsof', args: [...LSOF_LISTEN_ARGS] });
    expect(calls[1]?.args.slice(0, 3)).toEqual(['-O', '-b', '-w']);

    // Same (pid, socketId) after webCache expiry -> reuses CWD cache without re-invoking lsof -d cwd
    clock += 4_000;
    lsofMode = 'same-sock';
    await svc.web();
    expect(calls.filter((c) => c.args.includes('cwd')).length).toBe(1);

    // Different socketId for same PID -> re-queries CWD
    clock += 4_000;
    lsofMode = 'new-sock';
    await svc.web();
    expect(calls.filter((c) => c.args.includes('cwd')).length).toBe(2);

    // Empty lsof output -> falls back to netstat -aln -p tcp
    clock += 4_000;
    lsofMode = 'empty';
    const fallback = await svc.web();
    expect(fallback.map((w) => w.port)).toEqual([4000]);
    expect(calls.some((c) => c.bin === 'netstat' && c.args.join(' ') === '-aln -p tcp')).toBe(true);
  });

  it('streams HTTP without HTML mangling and proxies raw TCP WebSocket upgrades by <slug>.latte.localhost', async () => {
    // Backend server supporting both HTTP and raw WebSocket Upgrade
    const backend = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<head><title>Raw</title></head><a href="/app">host=${req.headers.host}|xfh=${req.headers['x-forwarded-host']}</a>`);
    });
    backend.on('upgrade', (req, socket) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Host: ${req.headers.host}\r\nX-Seen-Xfh: ${req.headers['x-forwarded-host']}\r\n\r\n`,
      );
      socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
      socket.on('end', () => socket.end());
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => {
      backend.closeAllConnections?.();
      backend.close(() => resolve());
    }));
    const backendPort = (backend.address() as net.AddressInfo).port;

    const proxy = new WorktreeLabelProxy();
    const { port: proxyPort } = await proxy.start();
    cleanups.push(() => proxy.close());
    proxy.register('feat-hmr', backendPort);
    expect(proxy.urlFor('feat-hmr')).toBe(`http://feat-hmr.latte.localhost:${proxyPort}/`);

    // 1. Streaming HTTP request preserves raw HTML (no <base> injection) and rewrites Host + X-Forwarded-Host
    const httpRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: '/hello',
        headers: { host: `feat-hmr.latte.localhost:${proxyPort}` },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(httpRes.status).toBe(200);
    expect(httpRes.body).toContain('<head><title>Raw</title></head><a href="/app">');
    expect(httpRes.body).not.toContain('<base ');
    expect(httpRes.body).toContain(`host=127.0.0.1:${backendPort}`);
    expect(httpRes.body).toContain(`xfh=feat-hmr.latte.localhost:${proxyPort}`);

    // 2. Unknown slug returns 404
    const notFoundStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: '/',
        headers: { host: `unknown.latte.localhost:${proxyPort}` },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
    expect(notFoundStatus).toBe(404);

    // 3. Raw TCP WebSocket Upgrade proxying
    const wsOut = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write([
          'GET /__vite_hmr HTTP/1.1',
          `Host: feat-hmr.latte.localhost:${proxyPort}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'));
      });
      let data = '';
      let sentPing = false;
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
        if (!sentPing && data.includes('\r\n\r\n')) {
          sentPing = true;
          sock.write('hmr-ping');
        }
        if (data.includes('echo:hmr-ping')) {
          sock.end();
          resolve(data);
        }
      });
      sock.on('error', reject);
    });
    expect(wsOut).toContain('101 Switching Protocols');
    expect(wsOut).toContain(`X-Seen-Host: 127.0.0.1:${backendPort}`);
    expect(wsOut).toContain(`X-Seen-Xfh: feat-hmr.latte.localhost:${proxyPort}`);
    expect(wsOut).toContain('echo:hmr-ping');
  });
});
