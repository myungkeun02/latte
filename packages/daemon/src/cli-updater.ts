/**
 * Safe, allowlisted CLI version checker and updater for coding & QA agents.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { refreshLiveModelCatalog } from '@ax-devstudio/core';

const execFileAsync = promisify(execFile);

export type ManagedCliId = 'claude' | 'codex' | 'opencode' | 'gemini' | 'agy' | 'aside';
export type CliInstallMethod = 'native' | 'npm' | 'brew' | 'brew-cask' | 'app-managed' | 'unknown' | 'not-installed';

export interface CliToolVersionInfo {
  id: ManagedCliId;
  label: string;
  installed: boolean;
  path?: string;
  resolvedPath?: string;
  method: CliInstallMethod;
  currentVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
  updateCommandPreview?: string;
  note?: string;
  error?: string;
}

export interface CliToolsSnapshot {
  checkedAt: string;
  tools: CliToolVersionInfo[];
}

export interface CliUpdateResult {
  id: ManagedCliId;
  ok: boolean;
  updated: boolean;
  method: CliInstallMethod;
  beforeVersion?: string;
  afterVersion?: string;
  message: string;
  output?: string;
  modelsRefreshed?: boolean;
}

export interface CliUpdaterDeps {
  execFile?: (cmd: string, args: string[], opts?: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number }) => Promise<{ stdout: string; stderr: string }>;
  fetchImpl?: typeof fetch;
  refreshCatalog?: (opts: { userHome: string; force: boolean }) => Promise<unknown>;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
}

export interface UpdateCommandSpec {
  cmd: string;
  args: string[];
  preview: string;
}

interface CliMeta {
  label: string;
  npm?: string;
  brew?: { name: string; cask?: boolean };
  nativeArg?: string;
}

const CLI_META: Record<ManagedCliId, CliMeta> = {
  claude: { label: 'Claude Code', npm: '@anthropic-ai/claude-code', brew: { name: 'claude-code', cask: true }, nativeArg: 'update' },
  codex: { label: 'OpenAI Codex', npm: '@openai/codex', brew: { name: 'codex' } },
  opencode: { label: 'OpenCode', npm: 'opencode-ai', brew: { name: 'opencode' }, nativeArg: 'upgrade' },
  gemini: { label: 'Gemini CLI', npm: '@google/gemini-cli', brew: { name: 'gemini-cli' } },
  agy: { label: 'Antigravity (agy)' },
  aside: { label: 'Aside Browser CLI', nativeArg: 'update' },
};

export const MANAGED_CLI_IDS: readonly ManagedCliId[] = ['claude', 'codex', 'opencode', 'gemini', 'agy', 'aside'];

const CACHE_TTL_MS = 30 * 60_000;
const cachedSnapshots = new Map<string, { at: number; value: CliToolsSnapshot }>();
const activeUpdates = new Map<ManagedCliId, Promise<CliUpdateResult>>();
const packageManagerLocks = new Map<string, Promise<void>>();

async function withPackageManagerLock<T>(pmKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = packageManagerLocks.get(pmKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => { release = r; });
  const tail = prev.catch(() => undefined).then(() => current);
  packageManagerLocks.set(pmKey, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (packageManagerLocks.get(pmKey) === tail) packageManagerLocks.delete(pmKey);
  }
}

export function resetCliUpdateCache(): void {
  cachedSnapshots.clear();
}

export function extractSemver(raw: string): string | undefined {
  return /\bv?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw)?.[1];
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '0.0.0', pre] = v.replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const [pa, pb] = [parse(a), parse(b)];
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length, 3); i++) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  return pa.pre && pb.pre ? (pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0) : 0;
}

function searchDirsFor(userHome: string, env: NodeJS.ProcessEnv): string[] {
  return [...new Set([
    ...(env.PATH ?? '').split(path.delimiter).filter(Boolean),
    path.join(userHome, '.local', 'bin'),
    path.join(userHome, '.aside', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin',
  ])];
}

async function findExecutable(cmd: string, userHome: string, env: NodeJS.ProcessEnv): Promise<{ binPath: string; resolvedPath: string } | null> {
  for (const dir of searchDirsFor(userHome, env)) {
    const candidate = path.join(dir, cmd);
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return { binPath: candidate, resolvedPath: await fs.realpath(candidate).catch(() => candidate) };
    } catch { /* continue */ }
  }
  return null;
}

export function detectInstallMethod(id: ManagedCliId, binPath: string, resolvedPath: string): CliInstallMethod {
  if (id === 'agy') return 'app-managed';
  const c = `${binPath}\n${resolvedPath}`.toLowerCase();
  if (c.includes('/cellar/')) return 'brew';
  if (c.includes('/caskroom/')) return 'brew-cask';
  if (c.includes('/node_modules/')) return 'npm';
  if (id === 'opencode' || id === 'aside' || (id === 'claude' && (c.includes('/.local/share/claude/') || c.includes('/.local/bin/claude')))) {
    return 'native';
  }
  return 'unknown';
}

export function buildUpdateCommand(id: ManagedCliId, method: CliInstallMethod, binPath?: string): UpdateCommandSpec | null {
  if (id === 'agy' || method === 'not-installed' || method === 'app-managed') return null;
  const meta = CLI_META[id];
  if (meta.nativeArg && (method === 'native' || method === 'unknown')) {
    return { cmd: binPath || id, args: [meta.nativeArg], preview: `${id} ${meta.nativeArg}` };
  }
  if ((method === 'brew' || method === 'brew-cask') && meta.brew) {
    const args = meta.brew.cask || method === 'brew-cask' ? ['upgrade', '--cask', meta.brew.name] : ['upgrade', meta.brew.name];
    return { cmd: 'brew', args, preview: `brew ${args.join(' ')}` };
  }
  if (method === 'npm' && meta.npm) {
    return { cmd: 'npm', args: ['install', '-g', `${meta.npm}@latest`], preview: `npm install -g ${meta.npm}@latest` };
  }
  return null;
}

async function defaultExecFile(cmd: string, args: string[], opts?: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number }) {
  const res = await execFileAsync(cmd, args, { timeout: opts?.timeout ?? 5000, env: opts?.env, maxBuffer: opts?.maxBuffer ?? 2 * 1024 * 1024 });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

async function fetchJsonWithTimeout(url: string, accept: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { headers: { Accept: accept }, signal: controller.signal });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNpmLatestVersion(pkg: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const encoded = pkg.startsWith('@')
    ? pkg.split('/').map((part, idx) => (idx === 0 ? `@${encodeURIComponent(part.slice(1))}` : encodeURIComponent(part))).join('/')
    : encodeURIComponent(pkg);
  const json = await fetchJsonWithTimeout(`https://registry.npmjs.org/${encoded}/latest`, 'application/json', fetchImpl);
  return typeof json?.version === 'string' ? extractSemver(json.version) : undefined;
}

async function fetchAsideLatestVersion(binPath: string, runExec: NonNullable<CliUpdaterDeps['execFile']>, fetchImpl: typeof fetch, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await runExec(binPath, ['update', '--check'], { timeout: 4000, env });
    const parsed = extractSemver(`${stdout}\n${stderr}`);
    if (parsed) return parsed;
  } catch { /* fallback */ }
  const json = await fetchJsonWithTimeout('https://api.github.com/repos/aside-sh/aside/releases/latest', 'application/vnd.github+json', fetchImpl);
  const raw = typeof json?.tag_name === 'string' ? json.tag_name : typeof json?.name === 'string' ? json.name : '';
  return raw ? extractSemver(raw) : undefined;
}

async function fetchBrewLatestVersion(formula: string, cask: boolean, runExec: NonNullable<CliUpdaterDeps['execFile']>, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout } = await runExec('brew', cask ? ['info', '--cask', '--json=v2', formula] : ['info', '--json=v2', formula], { timeout: 6000, env });
    const parsed = JSON.parse(stdout) as { formulae?: Array<{ versions?: { stable?: string } }>; casks?: Array<{ version?: string }> };
    const raw = cask ? parsed.casks?.[0]?.version : parsed.formulae?.[0]?.versions?.stable;
    return typeof raw === 'string' ? extractSemver(raw) : undefined;
  } catch {
    return undefined;
  }
}

async function probeSingleCli(id: ManagedCliId, deps: CliUpdaterDeps): Promise<CliToolVersionInfo> {
  const userHome = deps.userHome ?? os.homedir();
  const env = { ...process.env, ...deps.env, NO_COLOR: '1' };
  const runExec = deps.execFile ?? defaultExecFile;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const meta = CLI_META[id];

  const found = await findExecutable(id, userHome, env);
  if (!found) {
    return {
      id, label: meta.label, installed: false, method: 'not-installed', updateAvailable: false, canAutoUpdate: false,
      ...(id === 'aside' ? { note: '웹 브라우저 자율 테스트용 CLI예요. 미설치 시 내장 Chromium 헤드리스 테스트로 자동 동작해요.' } : {}),
    };
  }

  const method = detectInstallMethod(id, found.binPath, found.resolvedPath);
  const updateSpec = buildUpdateCommand(id, method, found.binPath);
  let currentVersion: string | undefined;
  try {
    const { stdout, stderr } = await runExec(found.binPath, ['--version'], { timeout: 4000, env });
    currentVersion = extractSemver(`${stdout}\n${stderr}`);
  } catch { /* ignore */ }

  let latestVersion: string | undefined;
  let note: string | undefined;
  if (id === 'agy') {
    note = 'Antigravity 앱 업데이트를 통해 자동 갱신돼요.';
  } else if (id === 'aside') {
    note = '웹 브라우저 자율 QA 및 스크린샷 검증에 사용해요.';
    latestVersion = await fetchAsideLatestVersion(found.binPath, runExec, fetchImpl, env);
  } else if ((method === 'brew' || method === 'brew-cask') && meta.brew) {
    latestVersion = (await fetchBrewLatestVersion(meta.brew.name, Boolean(meta.brew.cask || method === 'brew-cask'), runExec, env))
      ?? (meta.npm ? await fetchNpmLatestVersion(meta.npm, fetchImpl) : undefined);
  } else if (meta.npm) {
    latestVersion = await fetchNpmLatestVersion(meta.npm, fetchImpl);
  }

  return {
    id, label: meta.label, installed: true, path: found.binPath, resolvedPath: found.resolvedPath, method,
    currentVersion, latestVersion,
    updateAvailable: Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0),
    canAutoUpdate: updateSpec !== null,
    updateCommandPreview: updateSpec?.preview,
    note,
  };
}

export async function checkCliUpdates(opts: { fresh?: boolean } & CliUpdaterDeps = {}): Promise<CliToolsSnapshot> {
  const cacheKey = path.resolve(opts.userHome ?? os.homedir());
  const cacheEligible = !opts.execFile && !opts.fetchImpl && !opts.env;
  if (!opts.fresh && cacheEligible) {
    const hit = cachedSnapshots.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  }
  const snapshot: CliToolsSnapshot = { checkedAt: new Date().toISOString(), tools: await Promise.all(MANAGED_CLI_IDS.map((id) => probeSingleCli(id, opts))) };
  if (cacheEligible) cachedSnapshots.set(cacheKey, { at: Date.now(), value: snapshot });
  return snapshot;
}

export async function updateCliTool(id: ManagedCliId, deps: CliUpdaterDeps = {}): Promise<CliUpdateResult> {
  const existing = activeUpdates.get(id);
  if (existing) return existing;

  const task = (async (): Promise<CliUpdateResult> => {
    const userHome = deps.userHome ?? os.homedir();
    const env = { ...process.env, ...deps.env, NO_COLOR: '1', PATH: searchDirsFor(userHome, { ...process.env, ...deps.env }).join(path.delimiter) };
    const runExec = deps.execFile ?? defaultExecFile;
    const before = await probeSingleCli(id, deps);
    if (!before.installed) return { id, ok: false, updated: false, method: 'not-installed', message: `${before.label} CLI가 설치되어 있지 않아요.` };

    const spec = buildUpdateCommand(id, before.method, before.path);
    if (!spec) {
      return {
        id, ok: false, updated: false, method: before.method, beforeVersion: before.currentVersion, afterVersion: before.currentVersion,
        message: before.note ?? `${before.label}은(는) 자동 업데이트를 지원하지 않는 설치 방식이에요.`,
      };
    }

    try {
      const pmLockKey = spec.cmd === 'brew' || spec.cmd === 'npm' ? spec.cmd : `tool:${id}`;
      const { stdout, stderr } = await withPackageManagerLock(pmLockKey, () => runExec(spec.cmd, spec.args, { timeout: 180_000, env, maxBuffer: 4 * 1024 * 1024 }));
      const output = `${stdout}\n${stderr}`.trim().slice(-2000) || undefined;
      resetCliUpdateCache();
      const after = await probeSingleCli(id, deps);
      let modelsRefreshed = false;
      try { await (deps.refreshCatalog ?? refreshLiveModelCatalog)({ userHome, force: true }); modelsRefreshed = true; } catch { /* non-fatal */ }
      const updated = Boolean(before.currentVersion && after.currentVersion && compareSemver(before.currentVersion, after.currentVersion) < 0);
      return {
        id, ok: true, updated, method: before.method, beforeVersion: before.currentVersion, afterVersion: after.currentVersion, output, modelsRefreshed,
        message: updated
          ? `${before.label} ${before.currentVersion} → ${after.currentVersion} 업데이트 완료`
          : `${before.label}이(가) 이미 최신 버전(${after.currentVersion ?? '확인됨'})이에요.`,
      };
    } catch (err) {
      return {
        id, ok: false, updated: false, method: before.method, beforeVersion: before.currentVersion,
        message: `${before.label} 업데이트 실패: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
      };
    }
  })();

  activeUpdates.set(id, task);
  try { return await task; } finally { activeUpdates.delete(id); }
}

export async function updateAllCliTools(opts: { onlyOutdated?: boolean } & CliUpdaterDeps = {}): Promise<CliUpdateResult[]> {
  const snap = await checkCliUpdates({ fresh: true, ...opts });
  const results: CliUpdateResult[] = [];
  for (const t of snap.tools) {
    if (t.installed && t.canAutoUpdate && (!opts.onlyOutdated || t.updateAvailable)) results.push(await updateCliTool(t.id, opts));
  }
  return results;
}
