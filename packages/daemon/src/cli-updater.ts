/**
 * Safe, allowlisted CLI version checker and updater for coding & QA agents
 * (`claude`, `codex`, `opencode`, `gemini`, `agy`, `aside`).
 *
 * Security invariants:
 * - Never executes shell strings (`execFile` only with static, allowlisted arguments).
 * - Never runs `curl | sh` or arbitrary remote install scripts.
 * - Serializes updates per tool to prevent concurrent package-manager corruption.
 * - Immediately refreshes the live AI model catalog after any successful upgrade.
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
  execFile?: (
    cmd: string,
    args: string[],
    opts?: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  fetchImpl?: typeof fetch;
  refreshCatalog?: (opts: { userHome: string; force: boolean }) => Promise<unknown>;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
}

export const MANAGED_CLI_IDS: readonly ManagedCliId[] = ['claude', 'codex', 'opencode', 'gemini', 'agy', 'aside'];

const CLI_LABELS: Record<ManagedCliId, string> = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  agy: 'Antigravity (agy)',
  aside: 'Aside Browser CLI',
};

const NPM_PACKAGES: Partial<Record<ManagedCliId, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  opencode: 'opencode-ai',
  gemini: '@google/gemini-cli',
};

const BREW_FORMULAS: Partial<Record<ManagedCliId, { name: string; cask?: boolean }>> = {
  claude: { name: 'claude-code', cask: true },
  codex: { name: 'codex' },
  opencode: { name: 'opencode' },
  gemini: { name: 'gemini-cli' },
};

const CACHE_TTL_MS = 30 * 60_000;
const cachedSnapshots = new Map<string, { at: number; value: CliToolsSnapshot }>();
const activeUpdates = new Map<ManagedCliId, Promise<CliUpdateResult>>();
const packageManagerLocks = new Map<string, Promise<void>>();

async function withPackageManagerLock<T>(pmKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = packageManagerLocks.get(pmKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => undefined).then(() => current);
  packageManagerLocks.set(pmKey, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (packageManagerLocks.get(pmKey) === tail) {
      packageManagerLocks.delete(pmKey);
    }
  }
}

export function resetCliUpdateCache(): void {
  cachedSnapshots.clear();
}

/** Extracts a normalized `X.Y.Z` (or `X.Y.Z.W`, with optional prerelease) version token from CLI `--version` output. */
export function extractSemver(raw: string): string | undefined {
  const m = /\bv?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw);
  return m?.[1];
}

/** Compares two semver/numeric version strings (`-1` if a < b, `0` if equal, `1` if a > b). */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '0.0.0', pre] = v.replace(/^v/, '').split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < len; i++) {
    const av = pa.nums[i] ?? 0;
    const bv = pb.nums[i] ?? 0;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && pb.pre) return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
  return 0;
}

function searchDirsFor(userHome: string, env: NodeJS.ProcessEnv): string[] {
  const envDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const extra = [
    path.join(userHome, '.local', 'bin'),
    path.join(userHome, '.aside', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  return [...new Set([...envDirs, ...extra])];
}

async function findExecutable(cmd: string, userHome: string, env: NodeJS.ProcessEnv): Promise<{ binPath: string; resolvedPath: string } | null> {
  for (const dir of searchDirsFor(userHome, env)) {
    const candidate = path.join(dir, cmd);
    try {
      await fs.access(candidate, fs.constants.X_OK);
      const resolvedPath = await fs.realpath(candidate).catch(() => candidate);
      return { binPath: candidate, resolvedPath };
    } catch {
      /* continue */
    }
  }
  return null;
}

/** Determines how a coding CLI was installed based on its binary and realpath. */
export function detectInstallMethod(id: ManagedCliId, binPath: string, resolvedPath: string): CliInstallMethod {
  const combined = `${binPath}\n${resolvedPath}`.toLowerCase();
  if (id === 'agy') {
    return 'app-managed';
  }
  if (combined.includes('/cellar/')) {
    return 'brew';
  }
  if (combined.includes('/caskroom/')) {
    return 'brew-cask';
  }
  if (combined.includes('/node_modules/')) {
    return 'npm';
  }
  if (id === 'claude' && (combined.includes('/.local/share/claude/') || combined.includes('/.local/bin/claude'))) {
    return 'native';
  }
  if (id === 'opencode' || id === 'aside') {
    return 'native';
  }
  return 'unknown';
}

export interface UpdateCommandSpec {
  cmd: string;
  args: string[];
  preview: string;
}

/** Builds a strictly allowlisted `execFile` update command for `(id, method)`. */
export function buildUpdateCommand(
  id: ManagedCliId,
  method: CliInstallMethod,
  binPath?: string,
): UpdateCommandSpec | null {
  if (id === 'agy' || method === 'not-installed' || method === 'app-managed') return null;

  if (id === 'claude' && (method === 'native' || method === 'unknown')) {
    const cmd = binPath || 'claude';
    return { cmd, args: ['update'], preview: 'claude update' };
  }
  if (id === 'opencode' && (method === 'native' || method === 'unknown')) {
    const cmd = binPath || 'opencode';
    return { cmd, args: ['upgrade'], preview: 'opencode upgrade' };
  }
  if (id === 'aside' && (method === 'native' || method === 'unknown')) {
    const cmd = binPath || 'aside';
    return { cmd, args: ['update'], preview: 'aside update' };
  }
  if (method === 'brew' || method === 'brew-cask') {
    const formula = BREW_FORMULAS[id];
    if (!formula) return null;
    const args = formula.cask || method === 'brew-cask' ? ['upgrade', '--cask', formula.name] : ['upgrade', formula.name];
    return { cmd: 'brew', args, preview: `brew ${args.join(' ')}` };
  }
  if (method === 'npm') {
    const pkg = NPM_PACKAGES[id];
    if (!pkg) return null;
    return { cmd: 'npm', args: ['install', '-g', `${pkg}@latest`], preview: `npm install -g ${pkg}@latest` };
  }
  return null;
}

async function defaultExecFile(
  cmd: string,
  args: string[],
  opts?: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(cmd, args, {
    timeout: opts?.timeout ?? 5000,
    env: opts?.env,
    maxBuffer: opts?.maxBuffer ?? 2 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

async function fetchNpmLatestVersion(pkg: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  timer.unref?.();
  try {
    // Scoped packages on npm registry MUST keep the literal `/` before `/latest` (`/@scope/name/latest`).
    const encoded = pkg.startsWith('@')
      ? pkg
          .split('/')
          .map((part, idx) => (idx === 0 ? `@${encodeURIComponent(part.slice(1))}` : encodeURIComponent(part)))
          .join('/')
      : encodeURIComponent(pkg);
    const res = await fetchImpl(`https://registry.npmjs.org/${encoded}/latest`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { version?: unknown };
    return typeof json.version === 'string' ? extractSemver(json.version) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAsideLatestVersion(
  binPath: string,
  runExec: NonNullable<CliUpdaterDeps['execFile']>,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  // Prefer the CLI's own non-mutating check flag if supported, then fallback to GitHub releases API.
  try {
    const { stdout, stderr } = await runExec(binPath, ['update', '--check'], { timeout: 4000, env });
    const parsed = extractSemver(`${stdout}\n${stderr}`);
    if (parsed) return parsed;
  } catch {
    /* fallback */
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  timer.unref?.();
  try {
    const res = await fetchImpl('https://api.github.com/repos/aside-sh/aside/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { tag_name?: unknown; name?: unknown };
    const raw = typeof json.tag_name === 'string' ? json.tag_name : typeof json.name === 'string' ? json.name : '';
    return raw ? extractSemver(raw) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBrewLatestVersion(
  formula: string,
  cask: boolean,
  runExec: NonNullable<CliUpdaterDeps['execFile']>,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const args = cask ? ['info', '--cask', '--json=v2', formula] : ['info', '--json=v2', formula];
    const { stdout } = await runExec('brew', args, { timeout: 6000, env });
    const parsed = JSON.parse(stdout) as {
      formulae?: Array<{ versions?: { stable?: string } }>;
      casks?: Array<{ version?: string }>;
    };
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

  const found = await findExecutable(id, userHome, env);
  if (!found) {
    return {
      id,
      label: CLI_LABELS[id],
      installed: false,
      method: 'not-installed',
      updateAvailable: false,
      canAutoUpdate: false,
      ...(id === 'aside'
        ? { note: '웹 브라우저 자율 테스트용 CLI예요. 미설치 시 내장 Chromium 헤드리스 테스트로 자동 동작해요.' }
        : {}),
    };
  }

  const method = detectInstallMethod(id, found.binPath, found.resolvedPath);
  const updateSpec = buildUpdateCommand(id, method, found.binPath);

  let currentVersion: string | undefined;
  try {
    const { stdout, stderr } = await runExec(found.binPath, ['--version'], { timeout: 4000, env });
    currentVersion = extractSemver(`${stdout}\n${stderr}`);
  } catch {
    /* ignore version parse error */
  }

  let latestVersion: string | undefined;
  let note: string | undefined;

  if (id === 'agy') {
    note = 'Antigravity 앱 업데이트를 통해 자동 갱신돼요.';
  } else if (id === 'aside') {
    note = '웹 브라우저 자율 QA 및 스크린샷 검증에 사용해요.';
    latestVersion = await fetchAsideLatestVersion(found.binPath, runExec, fetchImpl, env);
  } else if (method === 'brew' || method === 'brew-cask') {
    const formula = BREW_FORMULAS[id];
    if (formula) {
      latestVersion = await fetchBrewLatestVersion(formula.name, Boolean(formula.cask || method === 'brew-cask'), runExec, env);
    }
    if (!latestVersion && NPM_PACKAGES[id]) {
      latestVersion = await fetchNpmLatestVersion(NPM_PACKAGES[id]!, fetchImpl);
    }
  } else if (NPM_PACKAGES[id]) {
    latestVersion = await fetchNpmLatestVersion(NPM_PACKAGES[id]!, fetchImpl);
  }

  const updateAvailable =
    Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) < 0);

  return {
    id,
    label: CLI_LABELS[id],
    installed: true,
    path: found.binPath,
    resolvedPath: found.resolvedPath,
    method,
    currentVersion,
    latestVersion,
    updateAvailable,
    canAutoUpdate: updateSpec !== null,
    updateCommandPreview: updateSpec?.preview,
    note,
  };
}

/** Checks installed & latest versions across all supported coding CLIs (30-min cache per userHome unless `fresh: true`). */
export async function checkCliUpdates(
  opts: { fresh?: boolean } & CliUpdaterDeps = {},
): Promise<CliToolsSnapshot> {
  const cacheKey = path.resolve(opts.userHome ?? os.homedir());
  const cacheEligible = !opts.execFile && !opts.fetchImpl && !opts.env;
  if (!opts.fresh && cacheEligible) {
    const hit = cachedSnapshots.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return hit.value;
    }
  }

  const tools = await Promise.all(MANAGED_CLI_IDS.map((id) => probeSingleCli(id, opts)));
  const snapshot: CliToolsSnapshot = {
    checkedAt: new Date().toISOString(),
    tools,
  };
  if (cacheEligible) {
    cachedSnapshots.set(cacheKey, { at: Date.now(), value: snapshot });
  }
  return snapshot;
}

/** Safely upgrades one coding CLI using its detected official package manager / updater. */
export async function updateCliTool(
  id: ManagedCliId,
  deps: CliUpdaterDeps = {},
): Promise<CliUpdateResult> {
  const existing = activeUpdates.get(id);
  if (existing) return existing;

  const task = (async (): Promise<CliUpdateResult> => {
    const userHome = deps.userHome ?? os.homedir();
    const env = {
      ...process.env,
      ...deps.env,
      NO_COLOR: '1',
      PATH: searchDirsFor(userHome, { ...process.env, ...deps.env }).join(path.delimiter),
    };
    const runExec = deps.execFile ?? defaultExecFile;

    const before = await probeSingleCli(id, deps);
    if (!before.installed) {
      return {
        id,
        ok: false,
        updated: false,
        method: 'not-installed',
        message: `${before.label} CLI가 설치되어 있지 않아요.`,
      };
    }

    const spec = buildUpdateCommand(id, before.method, before.path);
    if (!spec) {
      return {
        id,
        ok: false,
        updated: false,
        method: before.method,
        beforeVersion: before.currentVersion,
        afterVersion: before.currentVersion,
        message: before.note ?? `${before.label}은(는) 자동 업데이트를 지원하지 않는 설치 방식이에요.`,
      };
    }

    try {
      const pmLockKey = spec.cmd === 'brew' || spec.cmd === 'npm' ? spec.cmd : `tool:${id}`;
      const { stdout, stderr } = await withPackageManagerLock(pmLockKey, () =>
        runExec(spec.cmd, spec.args, {
          timeout: 180_000,
          env,
          maxBuffer: 4 * 1024 * 1024,
        }),
      );
      const combinedOut = `${stdout}\n${stderr}`.trim().slice(-2000);
      resetCliUpdateCache();
      const after = await probeSingleCli(id, deps);
      let modelsRefreshed = false;
      try {
        const refreshFn = deps.refreshCatalog ?? refreshLiveModelCatalog;
        await refreshFn({ userHome, force: true });
        modelsRefreshed = true;
      } catch {
        /* non-fatal */
      }
      const changed = Boolean(
        before.currentVersion &&
          after.currentVersion &&
          compareSemver(before.currentVersion, after.currentVersion) < 0,
      );
      return {
        id,
        ok: true,
        updated: changed,
        method: before.method,
        beforeVersion: before.currentVersion,
        afterVersion: after.currentVersion,
        message: changed
          ? `${before.label} ${before.currentVersion} → ${after.currentVersion} 업데이트 완료`
          : `${before.label}이(가) 이미 최신 버전(${after.currentVersion ?? '확인됨'})이에요.`,
        output: combinedOut || undefined,
        modelsRefreshed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        id,
        ok: false,
        updated: false,
        method: before.method,
        beforeVersion: before.currentVersion,
        message: `${before.label} 업데이트 실패: ${msg.slice(0, 300)}`,
      };
    }
  })();

  activeUpdates.set(id, task);
  try {
    return await task;
  } finally {
    activeUpdates.delete(id);
  }
}

/** Updates all auto-updatable installed CLIs sequentially (or only those with `updateAvailable`). */
export async function updateAllCliTools(
  opts: { onlyOutdated?: boolean } & CliUpdaterDeps = {},
): Promise<CliUpdateResult[]> {
  const snap = await checkCliUpdates({ fresh: true, ...opts });
  const targets = snap.tools.filter(
    (t) => t.installed && t.canAutoUpdate && (!opts.onlyOutdated || t.updateAvailable),
  );
  const results: CliUpdateResult[] = [];
  for (const t of targets) {
    results.push(await updateCliTool(t.id, opts));
  }
  return results;
}
