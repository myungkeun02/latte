/**
 * macOS kernel `sandbox-exec` (Seatbelt SBPL v1) boundary for read-only Python (`python3 -I`)
 * and workspace `run_command` execution (default-deny writes/network/secrets, env scrubbing).
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const PROBE_PROFILE = '(version 1) (deny default) (allow file-read*) (allow file-map-executable) (allow sysctl-read) (allow process-exec* (literal "/usr/bin/true"))';
const FAILURE_CACHE_TTL_MS = 60_000;

let cachedSandboxAvailable: { ok: boolean; expiresAt?: number } | undefined;
let testSandboxOverride: boolean | undefined;
let testPythonBinOverride: string | undefined;
let warmInFlight = false;
let warmPromise: Promise<boolean> | undefined;
let warmGen = 0;

export function isSandboxExecAvailable(): boolean {
  if (testSandboxOverride !== undefined) return testSandboxOverride;
  if (cachedSandboxAvailable) {
    if (cachedSandboxAvailable.ok || (cachedSandboxAvailable.expiresAt ?? 0) > Date.now()) return cachedSandboxAvailable.ok;
    cachedSandboxAvailable = { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS };
    warmSandboxExecAvailability();
    return false;
  }
  if (warmInFlight) return false;
  if (process.platform !== 'darwin') { cachedSandboxAvailable = { ok: false, expiresAt: Infinity }; return false; }
  try {
    fs.accessSync(SANDBOX_EXEC_BIN, fs.constants.X_OK);
    execFileSync(SANDBOX_EXEC_BIN, ['-p', PROBE_PROFILE, '--', '/usr/bin/true'], { timeout: 3000, stdio: 'ignore' });
    cachedSandboxAvailable = { ok: true };
  } catch { cachedSandboxAvailable = { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS }; }
  return cachedSandboxAvailable.ok;
}

export function warmSandboxExecAvailability(): void {
  if (testSandboxOverride !== undefined || cachedSandboxAvailable?.ok || warmInFlight || process.platform !== 'darwin') return;
  warmInFlight = true;
  const gen = warmGen;
  warmPromise = new Promise<boolean>((resolve) => {
    execFile(SANDBOX_EXEC_BIN, ['-p', PROBE_PROFILE, '--', '/usr/bin/true'], { timeout: 3000 }, (err) => {
      if (gen !== warmGen) { resolve(false); return; }
      warmInFlight = false; warmPromise = undefined;
      if (testSandboxOverride !== undefined) { resolve(testSandboxOverride); return; }
      if (cachedSandboxAvailable?.ok) { resolve(true); return; }
      cachedSandboxAvailable = err ? { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS } : { ok: true };
      resolve(cachedSandboxAvailable.ok);
    });
  });
}

export async function ensureSandboxExecAvailable(timeoutMs = 3_000): Promise<boolean> {
  if (isSandboxExecAvailable()) return true;
  if (testSandboxOverride !== undefined || process.platform !== 'darwin') return false;
  if (!warmInFlight) warmSandboxExecAvailability();
  const pending = warmPromise;
  if (!pending) return isSandboxExecAvailable();
  let timer: NodeJS.Timeout | undefined;
  const ok = await Promise.race([pending, new Promise<boolean>((r) => { timer = setTimeout(() => r(false), timeoutMs); timer.unref?.(); })]);
  if (timer) clearTimeout(timer);
  return ok || isSandboxExecAvailable();
}

export function setSandboxExecAvailableForTest(override: boolean | undefined): void {
  warmGen++; warmInFlight = false; warmPromise = undefined; testSandboxOverride = override;
  if (override === undefined) cachedSandboxAvailable = undefined;
}

export function setTrustedPythonBinForTest(binPath: string | undefined): void { testPythonBinOverride = binPath; }

const sbplLiteral = (p: string): string | null => !path.isAbsolute(p) || /["\\\r\n\t\0]/.test(p) || /[^\x20-\x7e]/.test(p) ? null : `"${p}"`;
const sbplWorkspaceLiteral = (p: string): string | null => !path.isAbsolute(p) || /["\\\x00-\x1f\x7f]/.test(p) ? null : `"${p}"`;

function safeRealPath(p: string): string {
  const abs = path.resolve(p), tail: string[] = [];
  for (let cur = abs; ; ) {
    try { const real = fs.realpathSync.native(cur); return tail.length ? path.join(real, ...tail.reverse()) : real; }
    catch { const parent = path.dirname(cur); if (parent === cur) return abs; tail.push(path.basename(cur)); cur = parent; }
  }
}

const pathPair = (p: string): string[] => [...new Set([path.resolve(p), safeRealPath(p)])];
const isExecutable = (p: string): boolean => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };

export const TRUSTED_PY_BIN_PREFIX_RE = /^(?:(?:\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin|\/Library\/Developer\/CommandLineTools\/usr\/bin|\/Applications\/Xcode\.app\/Contents\/Developer\/usr\/bin|\/Library\/Frameworks\/Python\.framework\/Versions\/3(?:\.\d+)*\/bin)\/python3(?:\.\d+)*)$/;
export const TRUSTED_PY_REAL_PREFIX_RE = /^(?:\/usr\/bin\/python3(?:\.\d+)*$|\/usr\/local\/bin\/python3(?:\.\d+)*$|\/usr\/local\/(?:Cellar|opt)\/python@3\.\d+\/|\/usr\/local\/Frameworks\/Python\.framework\/|\/opt\/homebrew\/bin\/python3(?:\.\d+)*$|\/opt\/homebrew\/(?:Cellar|opt)\/python@3\.\d+\/|\/opt\/homebrew\/Frameworks\/Python\.framework\/|\/Library\/Frameworks\/Python\.framework\/|\/Library\/Developer\/CommandLineTools\/(?:usr\/bin\/python3(?:\.\d+)*$|Library\/Frameworks\/Python3\.framework\/)|\/Applications\/Xcode\.app\/Contents\/Developer\/(?:usr\/bin\/python3(?:\.\d+)*$|Library\/Frameworks\/Python3\.framework\/))/;

function unwrapApplePythonShim(binPath: string): string | null {
  if (binPath !== '/usr/bin/python3') return binPath;
  for (const d of ['/Library/Developer/CommandLineTools/usr/bin/python3', '/Applications/Xcode.app/Contents/Developer/usr/bin/python3']) {
    if (isExecutable(d) && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(d))) return d;
  }
  return null;
}

export function resolveTrustedPythonBin(rawVerb: string): string | null {
  if (!rawVerb || /["\\\r\n\t\0]/.test(rawVerb) || /[^\x20-\x7e]/.test(rawVerb)) return null;
  if (rawVerb.includes('/')) {
    if (!rawVerb.startsWith('/') || path.posix.normalize(rawVerb) !== rawVerb || !TRUSTED_PY_BIN_PREFIX_RE.test(rawVerb)) return null;
    if (testPythonBinOverride && TRUSTED_PY_BIN_PREFIX_RE.test(testPythonBinOverride)) return testPythonBinOverride;
    if (!isExecutable(rawVerb)) return null;
    const unwrapped = unwrapApplePythonShim(rawVerb);
    return unwrapped && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(unwrapped)) ? unwrapped : null;
  }
  if (!/^python3(?:\.\d+)*$/.test(rawVerb)) return null;
  if (testPythonBinOverride && TRUSTED_PY_BIN_PREFIX_RE.test(testPythonBinOverride)) return testPythonBinOverride;
  const nonSys = (process.env.PATH ?? '').split(':').filter((d) => d && path.resolve(d) !== '/usr/bin');
  const candidates = [
    ...nonSys.map((d) => path.join(d, rawVerb)), `/opt/homebrew/bin/${rawVerb}`, `/usr/local/bin/${rawVerb}`,
    `/Library/Developer/CommandLineTools/usr/bin/${rawVerb}`, `/Applications/Xcode.app/Contents/Developer/usr/bin/${rawVerb}`, `/usr/bin/${rawVerb}`,
  ];
  const seen = new Set<string>();
  for (const cand of candidates) {
    const abs = path.resolve(cand);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!TRUSTED_PY_BIN_PREFIX_RE.test(abs) || !isExecutable(abs)) continue;
    const unwrapped = unwrapApplePythonShim(abs);
    if (unwrapped && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(unwrapped))) return unwrapped;
  }
  return null;
}

const SECRET_HOME_SUBPATHS = [
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.git-credentials', '.npmrc', '.pypirc',
  '.config/gh', '.config/gcloud', '.config/op', '.azure', '.terraform.d', '.codex', '.aside',
  '.zsh_history', '.bash_history', 'Library/Keychains', 'Library/Cookies',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
  'Library/Application Support/Arc', 'Library/Application Support/BraveSoftware',
  '.vercel', '.config/netlify', '.claude/.credentials.json', '.gemini/oauth_creds.json',
  '.ax-devstudio/accounts', '.ax-devstudio/devices.json', '.ax-devstudio/devnode', '.ax-devstudio/profiles',
  '.cargo/credentials', '.cargo/credentials.toml',
];
const SANDBOX_DOTENV_PATH_RE = /\/\.env(?:rc)?(?:$|\.|\/)/i;
const SANDBOX_OTHER_SECRET_PATH_RE = /\.(?:pem|key|p12|pfx|jks|keystore|p8|mobileprovision|keychain(?:-db)?)$|\/id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)|[/_.-](?:credentials?|secrets?)\.(?:json|ya?ml|toml|txt|plist)$|\/auth\.json$|\/desktop\.token$|\/\.claude\/\.credentials|\/\.gemini\/oauth|\/\.(?:ssh|aws|gnupg|kube|docker)(?:\/|$)|\/\.env(?:rc)?\/|\/\.(?:netrc|npmrc|pypirc|git-credentials)$/i;
const BENIGN_DOTENV_TEMPLATE_RE = /\/\.env\.(?:example|sample|template|dist)$/i;

export function isSandboxSecretPath(targetPath: string, home?: string): boolean {
  const secretRoots = new Set<string>();
  for (const h of pathPair(home ?? os.homedir())) {
    for (const rel of SECRET_HOME_SUBPATHS) {
      const joined = path.join(h, rel);
      secretRoots.add(joined.toLowerCase()); secretRoots.add(safeRealPath(joined).toLowerCase());
    }
  }
  for (const cand of pathPair(targetPath)) {
    const lc = cand.toLowerCase();
    for (const root of secretRoots) if (lc === root || lc.startsWith(`${root}/`)) return true;
    if (SANDBOX_OTHER_SECRET_PATH_RE.test(cand)) return true;
    if (SANDBOX_DOTENV_PATH_RE.test(cand) && !BENIGN_DOTENV_TEMPLATE_RE.test(cand)) return true;
  }
  return false;
}

const MACH_ALLOW = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership',
  'com.apple.system.DirectoryService.libinfo_v1', 'com.apple.system.DirectoryService.membership',
  'com.apple.system.logger', 'com.apple.logd', 'com.apple.diagnosticd',
];
const MACH_ALLOW_NETWORK = ['com.apple.dnssd.service', 'com.apple.SystemConfiguration.configd', 'com.apple.trustd.agent'];
const HOME_TOOLCHAIN_READ_SUBPATHS = ['.local/bin', '.local/share/uv', '.local/share/pipx', '.cargo', '.rustup', '.pyenv', '.volta', '.asdf', '.mise', '.local/share/mise', '.fnm', '.nvm', '.bun', '.deno', 'go/bin'] as const;
const HOME_TOOLCHAIN_BIN_SUBPATHS = ['.local/bin', '.cargo/bin', '.pyenv/shims', '.pyenv/bin', '.volta/bin', '.asdf/shims', '.mise/shims', '.local/share/mise/shims', '.bun/bin', '.deno/bin', 'go/bin'] as const;

function resolveSafeHomeToolchainDirs(relSubpaths: readonly string[], home?: string): string[] {
  const rawHome = home ?? os.homedir(), homeRoots = pathPair(rawHome), out: string[] = [], seen = new Set<string>();
  for (const rel of relSubpaths) {
    const joined = path.resolve(rawHome, rel);
    if (!fs.existsSync(joined)) continue;
    const real = safeRealPath(joined);
    if (joined === '/' || real === '/' || joined === '/Users' || real === '/Users'
      || homeRoots.some((h) => joined === h || real === h) || isSandboxSecretPath(joined, rawHome) || isSandboxSecretPath(real, rawHome)) continue;
    if (!seen.has(joined)) { seen.add(joined); out.push(joined); }
  }
  return out;
}

export const resolveHomeToolchainBinDirs = (home?: string): string[] => resolveSafeHomeToolchainDirs(HOME_TOOLCHAIN_BIN_SUBPATHS, home);

export interface ReadOnlyPythonSandboxOpts { home?: string; confined?: boolean; allowedRoots?: readonly string[]; }
export interface WorkspaceCommandSandboxOpts { cwd: string; extraReadDirs?: readonly string[]; tmpHomeDir?: string; home?: string; nodeExecPath?: string; readOnly?: boolean; }

const SANDBOX_DOTENV_SBPL = '(regex #"/\\.[eE][nN][vV]([rR][cC])?($|\\.|/)")';
const SANDBOX_BENIGN_DOTENV_SBPL = '(regex #"/\\.[eE][nN][vV]\\.([eE][xX][aA][mM][pP][lL][eE]|[sS][aA][mM][pP][lL][eE]|[tT][eE][mM][pP][lL][aA][tT][eE]|[dD][iI][sS][tT])$")';
const SANDBOX_OTHER_SECRET_SBPL = [
  '(regex #"\\.([pP][eE][mM]|[kK][eE][yY]|[pP]12|[pP][fF][xX]|[jJ][kK][sS]|[kK][eE][yY][sS][tT][oO][rR][eE]|[pP]8|[mM][oO][bB][iI][lL][eE][pP][rR][oO][vV][iI][sS][iI][oO][nN])$")',
  '(regex #"/[iI][dD]_([rR][sS][aA]|[eE][dD]25519|[eE][cC][dD][sS][aA]|[dD][sS][aA])($|\\.)")',
  '(regex #"[/_.-]([cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]?|[sS][eE][cC][rR][eE][tT][sS]?)\\.([jJ][sS][oO][nN]|[yY][aA]?[mM][lL]|[tT][oO][mM][lL]|[tT][xX][tT]|[pP][lL][iI][sS][tT])$")',
  '(regex #"/[aA][uU][tT][hH]\\.[jJ][sS][oO][nN]$")', '(regex #"/[dD][eE][sS][kK][tT][oO][pP]\\.[tT][oO][kK][eE][nN]$")',
  '(regex #"/\\.[cC][lL][aA][uU][dD][eE]/\\.[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]")', '(regex #"/\\.[gG][eE][mM][iI][nN][iI]/[oO][aA][uU][tT][hH]")',
  '(regex #"/\\.([sS][sS][hH]|[aA][wW][sS]|[gG][nN][uU][pP][gG]|[kK][uU][bB][eE]|[dD][oO][cC][kK][eE][rR])(/|$)")',
  '(regex #"/\\.[eE][nN][vV]([rR][cC])?/")', '(regex #"/\\.([nN][eE][tT][rR][cC]|[nN][pP][mM][rR][cC]|[pP][yY][pP][iI][rR][cC]|[gG][iI][tT]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS])$")',
].join(' ');
const KEYCHAIN_SBPL = [
  '(regex #"\\.[kK][eE][yY][cC][hH][aA][iI][nN](-[dD][bB])?$")',
  '(regex #"[/_.-][kK][eE][yY][cC][hH][aA][iI][nN][^/]*\\.([tT][xX][tT]|[jJ][sS][oO][nN]|[yY][aA]?[mM][lL]|[tT][oO][mM][lL]|[pP][lL][iI][sS][tT]|[xX][mM][lL]|[cC][sS][vV]|[dD][uU][mM][pP]|[bB][aA][kK]|[bB][aA][cC][kK][uU][pP]|[oO][lL][dD]|[rR][aA][wW]|[bB][iI][nN]|[dD][bB]|[sS][qQ][lL][iI][tT][eE]3?|[lL][oO][gG]|[oO][uU][tT]|[eE][nN][vV]|[cC][fF][gG]|[cC][oO][nN][fF]|[iI][nN][iI])$")',
  '(regex #"[/_.-][kK][eE][yY][cC][hH][aA][iI][nN][_.-]([dD][uU][mM][pP]|[eE][xX][pP][oO][rR][tT]|[bB][aA][cC][kK][uU][pP]|[bB][aA][kK]|[sS][eE][cC][rR][eE][tT][sS]?|[cC][rR][eE][dD][sS]?|[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]?|[pP][aA][sS][sS][wW][oO][rR][dD][sS]?)$")',
].join(' ');
const GIT_META_WRITE_DENY_SBPL = '(regex #"/\\.[gG][iI][tT]/([hH][oO][oO][kK][sS]|[cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[wW][oO][rR][kK][tT][rR][eE][eE][sS]/[^/]+/([cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[hH][oO][oO][kK][sS]|[gG][iI][tT][dD][iI][rR]|[cC][oO][mM][mM][oO][nN][dD][iI][rR]))($|[/.])")';
const WORKSPACE_CA_READ_SBPL = '(allow file-read* (literal "/private/etc/ssl/cert.pem") (literal "/etc/ssl/cert.pem") (subpath "/private/etc/ssl/certs") (subpath "/opt/homebrew/etc/ca-certificates") (subpath "/opt/homebrew/Cellar/ca-certificates") (regex #"^/opt/homebrew/etc/openssl(@[0-9.]+)?(/|$)") (subpath "/usr/local/etc/ca-certificates") (subpath "/usr/local/Cellar/ca-certificates") (regex #"^/usr/local/etc/openssl(@[0-9.]+)?(/|$)") (subpath "/System/Library/Security"))';
const PYTHON_EXEC_SBPL = '(allow process-exec* '
  + '(regex #"^/usr/bin/python3(\\.[0-9]+)*$") (regex #"^/usr/local/bin/python3(\\.[0-9]+)*$") (regex #"^/opt/homebrew/bin/python3(\\.[0-9]+)*$") '
  + '(regex #"^/Library/Developer/CommandLineTools/usr/bin/python3(\\.[0-9]+)*$") (subpath "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework") '
  + '(regex #"^/Applications/Xcode\\.app/Contents/Developer/usr/bin/python3(\\.[0-9]+)*$") (subpath "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework") '
  + '(subpath "/Library/Frameworks/Python.framework") (subpath "/opt/homebrew/Frameworks/Python.framework") (subpath "/usr/local/Frameworks/Python.framework") '
  + '(regex #"^/opt/homebrew/Cellar/python@3\\.[0-9]+/") (regex #"^/usr/local/Cellar/python@3\\.[0-9]+/") '
  + '(regex #"^/opt/homebrew/opt/python@3\\.[0-9]+/") (regex #"^/usr/local/opt/python@3\\.[0-9]+/"))';

const WORKSPACE_CMD_READ_SYSTEM_SUBPATHS = [
  '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/sbin', '/usr/share', '/bin', '/sbin',
  '/System/Library', '/System/Volumes/Preboot/Cryptexes', '/Library/Developer/CommandLineTools',
  '/Applications/Xcode.app', '/Library/Frameworks', '/Library/Apple',
  '/opt/homebrew/bin', '/opt/homebrew/lib', '/opt/homebrew/Cellar', '/opt/homebrew/opt', '/opt/homebrew/Frameworks', '/opt/homebrew/share', '/opt/homebrew/etc',
  '/usr/local/bin', '/usr/local/lib', '/usr/local/Cellar', '/usr/local/opt', '/usr/local/Frameworks', '/usr/local/share', '/usr/local/etc',
  '/nix', '/dev/fd', '/private/etc/ssl', '/private/var/db/timezone', '/private/var/select',
] as const;

const sbplCiPath = (p: string): string =>
  [...p].map((ch) => (/[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch)).join('');

function collectSecretSubpaths(homeRoots: readonly string[], rels: readonly string[], encode: (p: string) => string | null): string[] | null {
  const out = new Set<string>();
  for (const h of homeRoots) {
    if (!encode(h)) return null;
    for (const rel of rels) {
      const joined = path.join(h, rel);
      for (const cand of [joined, safeRealPath(joined)]) {
        const lit = encode(cand);
        if (!lit) return null;
        out.add(`(subpath ${lit})`);
      }
    }
  }
  return [...out];
}

function resolveGitWorktreeDirs(cwd: string, rawHome: string, homeRoots: readonly string[]): { gitDirs: string[]; commonDirs: string[] } | null {
  let dotGitFilePath: string | null = null;
  for (let cur = path.resolve(cwd); ; cur = path.dirname(cur)) {
    const dotGit = path.join(cur, '.git');
    try { const st = fs.lstatSync(dotGit); if (st.isFile()) { dotGitFilePath = dotGit; break; } if (st.isDirectory()) return null; } catch { /* walk up */ }
    if (path.dirname(cur) === cur) break;
  }
  if (!dotGitFilePath) return null;
  let out: string;
  try {
    out = execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'rev-parse', '--absolute-git-dir', '--git-common-dir'], {
      timeout: 2_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch { return null; }
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2 || !path.isAbsolute(lines[0]!)) return null;
  const [gitDir, commonDir] = [path.resolve(lines[0]!), path.resolve(cwd, lines[1]!)];
  const [realGitDir, realCommonDir] = [safeRealPath(gitDir), safeRealPath(commonDir)];
  if (realGitDir === realCommonDir || !realGitDir.startsWith(`${realCommonDir}/worktrees/`)) return null;
  const [gitDirs, commonDirs] = [new Set([gitDir, realGitDir]), new Set([commonDir, realCommonDir])];
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGitFilePath, 'utf8').slice(0, 4096));
    if (m?.[1]) {
      const logicalGit = path.resolve(path.dirname(dotGitFilePath), m[1].trim());
      if (safeRealPath(logicalGit) === realGitDir) {
        gitDirs.add(logicalGit);
        try {
          const commonRel = fs.readFileSync(path.join(realGitDir, 'commondir'), 'utf8').trim();
          const logicalCommon = commonRel ? path.resolve(logicalGit, commonRel) : '';
          if (logicalCommon && safeRealPath(logicalCommon) === realCommonDir) commonDirs.add(logicalCommon);
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  for (const dir of [...gitDirs, ...commonDirs]) {
    if (dir === '/' || dir === '/Users' || homeRoots.includes(dir) || isSandboxSecretPath(dir, rawHome) || !sbplWorkspaceLiteral(dir)) return null;
  }
  return { gitDirs: [...gitDirs], commonDirs: [...commonDirs] };
}

function gitDirWriteDenies(dir: string, isWorktreeGitDir: boolean): string[] {
  const literals = ['config', 'config.lock', 'config.worktree', 'config.worktree.lock', ...(isWorktreeGitDir ? ['gitdir', 'commondir'] : [])];
  const extraRegex = isWorktreeGitDir ? '|[gG][iI][tT][dD][iI][rR]|[cC][oO][mM][mM][oO][nN][dD][iI][rR]' : '';
  return [
    `(subpath ${sbplWorkspaceLiteral(path.join(dir, 'hooks'))!})`,
    ...literals.map((f) => `(literal ${sbplWorkspaceLiteral(path.join(dir, f))!})`),
    `(regex #"^${sbplCiPath(dir)}/([cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[hH][oO][oO][kK][sS]${extraRegex})($|[/.])")`,
  ];
}

export function buildWorkspaceCommandSandboxProfile(opts: WorkspaceCommandSandboxOpts): string | null {
  const rawHome = opts.home ?? os.homedir(), homeRoots = pathPair(rawHome);
  const secretSubpaths = collectSecretSubpaths(homeRoots, [...SECRET_HOME_SUBPATHS, '.config'], sbplWorkspaceLiteral);
  if (!secretSubpaths) return null;

  const readSubpaths = new Set<string>(WORKSPACE_CMD_READ_SYSTEM_SUBPATHS);
  const writeSubpaths = new Set<string>(), writeLiterals = new Set<string>();
  const cwdLits: string[] = [], unixSocketPaths = new Set<string>();
  const addDir = (dir: string, writable: boolean, trackSocket: boolean, collectLit?: string[]): boolean => {
    for (const p of pathPair(dir)) {
      const lit = sbplWorkspaceLiteral(p);
      if (!lit) return false;
      readSubpaths.add(p);
      if (writable && !opts.readOnly) writeSubpaths.add(p);
      if (trackSocket) unixSocketPaths.add(p);
      collectLit?.push(lit);
    }
    return true;
  };
  if (!addDir(opts.cwd, true, true, cwdLits)) return null;
  for (const extra of opts.extraReadDirs ?? []) if (extra && !addDir(extra, false, false)) return null;
  if (opts.tmpHomeDir && !addDir(opts.tmpHomeDir, true, true)) return null;

  const gitWorktree = resolveGitWorktreeDirs(opts.cwd, rawHome, homeRoots);
  const gitDenyUnlink: string[] = [], gitDenyWrite: string[] = [];
  if (gitWorktree) {
    for (const c of gitWorktree.commonDirs) {
      const lit = sbplWorkspaceLiteral(c);
      if (!lit) return null;
      readSubpaths.add(c); gitDenyUnlink.push(`(literal ${lit})`); gitDenyWrite.push(...gitDirWriteDenies(c, false));
      if (!opts.readOnly) {
        for (const sub of ['objects', 'refs', 'logs']) writeSubpaths.add(path.join(c, sub));
        for (const f of ['packed-refs', 'packed-refs.lock', 'packed-refs.new']) writeLiterals.add(path.join(c, f));
      }
    }
    for (const g of gitWorktree.gitDirs) {
      const lit = sbplWorkspaceLiteral(g);
      if (!lit) return null;
      readSubpaths.add(g); gitDenyUnlink.push(`(literal ${lit})`); gitDenyWrite.push(...gitDirWriteDenies(g, true));
      if (!opts.readOnly) writeSubpaths.add(g);
    }
  }

  const nodeBinDir = path.dirname(safeRealPath(opts.nodeExecPath ?? process.execPath));
  const nodePrefix = path.basename(nodeBinDir) === 'bin' ? path.dirname(nodeBinDir) : nodeBinDir;
  if (!WORKSPACE_CMD_READ_SYSTEM_SUBPATHS.some((d) => nodePrefix === d || nodePrefix.startsWith(`${d}/`))
    && nodePrefix !== '/' && nodePrefix !== '/Users' && !homeRoots.includes(nodePrefix)
    && !isSandboxSecretPath(nodePrefix, rawHome) && sbplWorkspaceLiteral(nodePrefix)) readSubpaths.add(nodePrefix);
  for (const tcDir of resolveSafeHomeToolchainDirs(HOME_TOOLCHAIN_READ_SUBPATHS, rawHome)) {
    for (const p of [...new Set([tcDir, safeRealPath(tcDir)])]) if (sbplWorkspaceLiteral(p) && !isSandboxSecretPath(p, rawHome)) readSubpaths.add(p);
  }

  const readSubpathExprs: string[] = [];
  const metadataAncestors = new Set<string>(['/', '/private', '/private/var', '/private/tmp', '/var', '/tmp', '/Users', '/dev', '/etc', '/private/etc', '/Library', '/Library/Preferences', ...(!opts.readOnly ? ['/private/var/run', '/var/run'] : [])]);
  for (const p of readSubpaths) {
    const lit = sbplWorkspaceLiteral(p);
    if (!lit) return null;
    readSubpathExprs.push(`(subpath ${lit})`);
    for (let cur = path.dirname(p); cur && cur !== path.dirname(cur); cur = path.dirname(cur)) metadataAncestors.add(cur);
  }
  const metadataExprs: string[] = [];
  for (const a of metadataAncestors) { const lit = sbplWorkspaceLiteral(a); if (!lit) return null; metadataExprs.push(`(literal ${lit})`); }

  const writeExprs = [...[...writeSubpaths].map((p) => `(subpath ${sbplWorkspaceLiteral(p)!})`), ...[...writeLiterals].map((p) => `(literal ${sbplWorkspaceLiteral(p)!})`)];
  const benignDotenvRules = cwdLits.map((lit) => `(require-all (subpath ${lit}) ${SANDBOX_BENIGN_DOTENV_SBPL})`);
  const unixLocalFilters = [...unixSocketPaths].map((p) => `(local unix-socket (subpath ${sbplWorkspaceLiteral(p)!}))`);
  const networkRules = ['(deny network*)', ...(!opts.readOnly ? [
    ...(unixLocalFilters.length ? [`(allow network-bind network-inbound ${unixLocalFilters.join(' ')})`] : []),
    '(allow network-bind network-inbound (local ip "localhost:*"))', '(allow network-outbound)',
  ] : [])];
  const netRead = opts.readOnly ? '' : ' (literal "/private/etc/resolv.conf") (literal "/etc/resolv.conf") (literal "/private/var/run/resolv.conf")';
  const machServices = opts.readOnly ? MACH_ALLOW : [...MACH_ALLOW, ...MACH_ALLOW_NETWORK];
  const secretsDeny = `${SANDBOX_OTHER_SECRET_SBPL} ${KEYCHAIN_SBPL} ${secretSubpaths.join(' ')}`;

  return [
    '(version 1)', '(deny default)',
    `(allow file-read-metadata ${metadataExprs.join(' ')})`,
    `(allow file-read* (literal "/") ${readSubpathExprs.join(' ')} (literal "/Library/Preferences/com.apple.dt.Xcode.plist") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/stdin") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (literal "/private/etc/localtime") (literal "/etc/localtime") (literal "/private/etc/hosts") (literal "/etc/hosts")${netRead})`,
    `(deny file-read* ${SANDBOX_DOTENV_SBPL})`,
    ...(benignDotenvRules.length ? [`(allow file-read* ${benignDotenvRules.join(' ')})`] : []),
    `(deny file-read* ${secretsDeny})`,
    ...(!opts.readOnly ? [WORKSPACE_CA_READ_SBPL] : []),
    '(deny file-write*)',
    `(allow file-write* ${writeExprs.join(' ')} (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty"))`,
    `(deny file-write* ${SANDBOX_DOTENV_SBPL})`,
    ...(!opts.readOnly && benignDotenvRules.length ? [`(allow file-write* ${benignDotenvRules.join(' ')})`] : []),
    `(deny file-write* ${secretsDeny})`,
    `(deny file-write-unlink (regex #"/\\.[gG][iI][tT]$")${gitDenyUnlink.length ? ` ${gitDenyUnlink.join(' ')}` : ''})`,
    '(deny file-write-data (regex #"/\\.[gG][iI][tT]$"))',
    `(deny file-write* ${GIT_META_WRITE_DENY_SBPL}${gitWorktree && gitDenyWrite.length ? ` ${gitDenyWrite.join(' ')}` : ''})`,
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/tty"))',
    ...networkRules, '(allow process-fork)', '(allow process-exec*)', '(allow file-map-executable)', '(allow sysctl-read)',
    '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))',
    `(allow mach-lookup ${machServices.map((n) => `(global-name "${n}")`).join(' ')})`,
  ].join('\n');
}

export function readOnlyPythonSandboxProfile(opts: ReadOnlyPythonSandboxOpts = {}): string | null {
  const homeRoots = pathPair(opts.home ?? os.homedir());
  const secretSubpaths = collectSecretSubpaths(homeRoots, SECRET_HOME_SUBPATHS, sbplLiteral);
  if (!secretSubpaths) return null;
  const lines = ['(version 1)', '(deny default)', '(allow file-read*)', '(allow file-map-executable)'];
  if (opts.confined) {
    const allowed: string[] = [];
    for (const root of opts.allowedRoots ?? []) for (const p of pathPair(root)) { const lit = sbplLiteral(p); if (!lit) return null; allowed.push(lit); }
    const homeDenies = homeRoots.map((h) => `(subpath ${sbplLiteral(h)!})`).join(' ');
    const allowedSubs = [...new Set(allowed)].map((l) => `(subpath ${l})`).join(' ');
    lines.push(
      `(deny file-read* (subpath "/Users") ${homeDenies} (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders") (subpath "/Volumes") (subpath "/Library/Application Support") (subpath "/opt/homebrew/var") (subpath "/usr/local/var") (subpath "/opt/homebrew/etc") (subpath "/usr/local/etc"))`,
      ...(allowedSubs ? [`(allow file-read* ${allowedSubs})`] : []),
      `(deny file-read* ${secretSubpaths.join(' ')} ${SANDBOX_DOTENV_SBPL} ${SANDBOX_OTHER_SECRET_SBPL})`,
    );
  } else {
    lines.push(`(deny file-read* ${SANDBOX_DOTENV_SBPL})`, `(allow file-read* ${SANDBOX_BENIGN_DOTENV_SBPL})`, `(deny file-read* ${SANDBOX_OTHER_SECRET_SBPL} ${secretSubpaths.join(' ')})`);
  }
  lines.push(
    '(deny file-write*)', '(allow file-write* (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2"))',
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2"))',
    '(deny network*)', '(deny process-fork)', PYTHON_EXEC_SBPL, '(allow sysctl-read)',
    '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))',
    `(allow mach-lookup ${MACH_ALLOW.map((n) => `(global-name "${n}")`).join(' ')})`,
  );
  return lines.join('\n');
}

export const shellSingleQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

type SandboxedPythonBase = { bin: string; profile: string; home?: string };
export type SandboxedPythonSpec = (SandboxedPythonBase & { mode: 'inline'; code: string }) | (SandboxedPythonBase & { mode: 'script'; scriptPath: string });

export const buildSandboxedPythonCommand = (spec: SandboxedPythonSpec): string => [
  '\\command', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'LC_CTYPE=UTF-8',
  shellSingleQuote(`HOME=${spec.home ?? os.homedir()}`), SANDBOX_EXEC_BIN, '-p', shellSingleQuote(spec.profile),
  '--', shellSingleQuote(spec.bin), '-I',
  ...(spec.mode === 'inline' ? ['-c', shellSingleQuote(spec.code)] : [shellSingleQuote(spec.scriptPath)]),
].join(' ');
