/**
 * OS-level macOS `sandbox-exec` boundary for auto-approved read-only `python3 -I -c '<code>'`
 * and `python3 -I <worktree-script>` commands.
 *
 * Security model (layered defense):
 * - Layer 1 (Security boundary, enforced by the macOS kernel via `sandbox-exec` + `python3 -I`):
 *   - Default-deny SBPL profile:
 *     - `file-write*`: denied everywhere except `/dev/null`, `/dev/fd/1`, and `/dev/fd/2`.
 *     - `network*`: denied completely (no TCP, UDP, DNS, or Unix sockets).
 *     - `process-fork`: denied completely.
 *     - `process-exec*`: denied everywhere except trusted system/Homebrew/Xcode/Python.framework `python3*` binaries.
 *     - `mach-lookup`: minimal libinfo/logging allowlist only (no Keychain, LaunchServices, pasteboard, cfprefsd, DNS).
 *     - `file-read*`: blocks secret directories/files (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`,
 *       `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`, `~/.config/gh`, `~/.config/gcloud`, `~/.config/op`,
 *       `~/.azure`, `~/.terraform.d`, `~/.codex`, `~/.aside`, `~/.zsh_history`, `~/.bash_history`, `~/Library/Keychains`,
 *       `~/Library/Cookies`, Chrome profiles, `~/.claude/.credentials.json`, `~/.gemini/oauth_creds.json`,
 *       `~/.ax-devstudio/accounts`, `.env`/`.envrc` except `.example`/`.sample`/`.template`,
 *       `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.jks`/`*.keystore`/`*.p8`/`*.mobileprovision`,
 *       `id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`, `credentials.*`/`secrets.*`/`auth.json`) including symlink targets.
 *     - In `confined` (bot) mode, `file-read*` additionally denies `/Users`, home, `/private/tmp`, `/private/var/folders`,
 *       `/Volumes`, `/Library/Application Support`, and Homebrew/usr-local `var`/`etc` outside `allowedRoots`.
 *   - Always runs with `-I` (CPython isolated mode: ignores `PYTHON*` env vars, cwd/script dir on `sys.path`,
 *     and user site-packages) and `env -u __PYVENV_LAUNCHER__` (ignores macOS venv launcher hooks).
 *   - If `sandbox-exec` is unavailable (non-macOS or probe fails) or cannot be applied to the agent transport,
 *     the narrowed read-only python hook does not auto-approve and falls through to `main`'s existing policy.
 *   - Known host constraint: `isSandboxExecAvailable()` probes from the daemon process. If an external agent CLI
 *     enables its own nested macOS Seatbelt sandbox around Bash (`sandbox.enabled`), nested `sandbox-exec` calls
 *     may fail with `sandbox_apply: Operation not permitted`, so `ClaudeConnection` reports `canRewriteCommand: false`.
 * - Layer 2 (Fast fail-closed pre-filter): `policy-python.ts` (strict single-command parser + static Python analyzer).
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';

/** Minimal SBPL probe verifying `sandbox-exec` actually executes and enforces a default-deny profile on this host. */
const PROBE_PROFILE = [
  '(version 1)',
  '(deny default)',
  '(allow file-read*)',
  '(allow file-map-executable)',
  '(allow sysctl-read)',
  '(allow process-exec* (literal "/usr/bin/true"))',
].join(' ');

/** Transient probe failures expire after 60s so temporary host load never permanently disables sandboxing. */
const FAILURE_CACHE_TTL_MS = 60_000;

let cachedSandboxAvailable: { ok: boolean; expiresAt?: number } | undefined;
let testSandboxOverride: boolean | undefined;
let testPythonBinOverride: string | undefined;
let warmInFlight = false;
let warmPromise: Promise<boolean> | undefined;
let warmGen = 0;

/**
 * Returns true only on macOS when `/usr/bin/sandbox-exec` exists and passes a live probe.
 * Positive results are cached for the process lifetime; transient failures use a 60s TTL.
 * If an async warm-up probe is currently in flight, fails closed (`false`) instead of blocking the event loop.
 */
export function isSandboxExecAvailable(): boolean {
  if (testSandboxOverride !== undefined) return testSandboxOverride;
  if (cachedSandboxAvailable) {
    if (cachedSandboxAvailable.ok || (cachedSandboxAvailable.expiresAt ?? 0) > Date.now()) {
      return cachedSandboxAvailable.ok;
    }
    // Expired transient failure: trigger non-blocking async re-probe instead of stalling the event loop with execFileSync.
    cachedSandboxAvailable = { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS };
    warmSandboxExecAvailability();
    return false;
  }
  if (warmInFlight) return false;
  if (process.platform !== 'darwin') {
    cachedSandboxAvailable = { ok: false, expiresAt: Infinity };
    return false;
  }
  try {
    fs.accessSync(SANDBOX_EXEC_BIN, fs.constants.X_OK);
    execFileSync(SANDBOX_EXEC_BIN, ['-p', PROBE_PROFILE, '--', '/usr/bin/true'], {
      timeout: 3000,
      stdio: 'ignore',
    });
    cachedSandboxAvailable = { ok: true };
  } catch {
    cachedSandboxAvailable = { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS };
  }
  return cachedSandboxAvailable.ok;
}

/**
 * Asynchronously warms the `sandbox-exec` probe cache at daemon startup so the first permission
 * check does not block the event loop with `execFileSync`.
 */
export function warmSandboxExecAvailability(): void {
  if (testSandboxOverride !== undefined || cachedSandboxAvailable?.ok || warmInFlight || process.platform !== 'darwin') return;
  warmInFlight = true;
  const gen = warmGen;
  warmPromise = new Promise<boolean>((resolve) => {
    execFile(SANDBOX_EXEC_BIN, ['-p', PROBE_PROFILE, '--', '/usr/bin/true'], { timeout: 3000 }, (err) => {
      if (gen !== warmGen) {
        resolve(false);
        return;
      }
      warmInFlight = false;
      warmPromise = undefined;
      if (testSandboxOverride !== undefined) {
        resolve(testSandboxOverride);
        return;
      }
      if (cachedSandboxAvailable?.ok) {
        resolve(true);
        return;
      }
      cachedSandboxAvailable = err
        ? { ok: false, expiresAt: Date.now() + FAILURE_CACHE_TTL_MS }
        : { ok: true };
      resolve(cachedSandboxAvailable.ok);
    });
  });
}

/**
 * Async companion to `isSandboxExecAvailable()` for async callers (`api-agent.ts` `run_command`):
 * awaits an in-flight warm-up probe (or triggers one if the previous probe transiently failed) up to
 * `timeoutMs` so the first command after startup or transient load does not spuriously fail closed.
 */
export async function ensureSandboxExecAvailable(timeoutMs = 3_000): Promise<boolean> {
  if (isSandboxExecAvailable()) return true;
  if (testSandboxOverride !== undefined || process.platform !== 'darwin') return false;
  if (!warmInFlight) {
    warmSandboxExecAvailability();
  }
  const pending = warmPromise;
  if (!pending) return isSandboxExecAvailable();
  let timer: NodeJS.Timeout | undefined;
  const ok = await Promise.race([
    pending,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return ok || isSandboxExecAvailable();
}

/** Test-only override to simulate `sandbox-exec` availability/unavailability without spawning or mutating `process.platform`. */
export function setSandboxExecAvailableForTest(override: boolean | undefined): void {
  warmGen++;
  warmInFlight = false;
  warmPromise = undefined;
  testSandboxOverride = override;
  if (override === undefined) cachedSandboxAvailable = undefined;
}

/** Test-only override for `resolveTrustedPythonBin` so hermetic unit/runner tests run identically on non-macOS / non-CLT hosts. */
export function setTrustedPythonBinForTest(binPath: string | undefined): void {
  testPythonBinOverride = binPath;
}

/**
 * Validate an absolute path can be embedded safely as an SBPL string literal.
 * Intentionally restricts paths to printable ASCII (`\x20-\x7e`, no quotes/backslashes/controls) to fail closed
 * against SBPL byte/UTF-8 encoding ambiguity across macOS Seatbelt versions.
 */
function sbplLiteral(p: string): string | null {
  if (!path.isAbsolute(p) || /["\\\r\n\t\0]/.test(p) || /[^\x20-\x7e]/.test(p)) return null;
  return `"${p}"`;
}

/**
 * Validate an absolute path can be embedded safely as an SBPL string literal for workspace commands.
 * Allows UTF-8 paths (e.g. Korean folder names on macOS) while rejecting quotes, backslashes, and ASCII control chars.
 */
function sbplWorkspaceLiteral(p: string): string | null {
  if (!path.isAbsolute(p) || /["\\\x00-\x1f\x7f]/.test(p)) return null;
  return `"${p}"`;
}

/**
 * Canonical path walking up to the deepest existing ancestor (matching `policy.ts`'s `realOf`),
 * so non-existent subpaths under `/tmp` or `/var` still resolve to `/private/tmp/...` / `/private/var/...`.
 */
function safeRealPath(p: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Trusted executable paths for system / Homebrew / Python.org / Apple CLT & Xcode python3 binaries (single source of truth).
 * Matches the SBPL `process-exec*` allowlist so any accepted binary path is guaranteed executable under the sandbox.
 */
export const TRUSTED_PY_BIN_PREFIX_RE = /^(?:(?:\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin|\/Library\/Developer\/CommandLineTools\/usr\/bin|\/Applications\/Xcode\.app\/Contents\/Developer\/usr\/bin|\/Library\/Frameworks\/Python\.framework\/Versions\/3(?:\.\d+)*\/bin)\/python3(?:\.\d+)*)$/;
export const TRUSTED_PY_REAL_PREFIX_RE = /^(?:\/usr\/bin\/python3(?:\.\d+)*$|\/usr\/local\/bin\/python3(?:\.\d+)*$|\/usr\/local\/(?:Cellar|opt)\/python@3\.\d+\/|\/usr\/local\/Frameworks\/Python\.framework\/|\/opt\/homebrew\/bin\/python3(?:\.\d+)*$|\/opt\/homebrew\/(?:Cellar|opt)\/python@3\.\d+\/|\/opt\/homebrew\/Frameworks\/Python\.framework\/|\/Library\/Frameworks\/Python\.framework\/|\/Library\/Developer\/CommandLineTools\/(?:usr\/bin\/python3(?:\.\d+)*$|Library\/Frameworks\/Python3\.framework\/)|\/Applications\/Xcode\.app\/Contents\/Developer\/(?:usr\/bin\/python3(?:\.\d+)*$|Library\/Frameworks\/Python3\.framework\/))/;

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve Apple's `/usr/bin/python3` xcrun shim directly to the underlying CLT or Xcode binary so
 * `sandbox-exec` with `(deny process-fork)` never triggers `xcrun` / `xcodebuild` spawns.
 * Returns `null` (fail closed) on macOS if `/usr/bin/python3` is the xcrun shim and neither CLT nor Xcode python3 exists.
 */
function unwrapApplePythonShim(binPath: string): string | null {
  if (binPath !== '/usr/bin/python3') return binPath;
  for (const direct of [
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  ]) {
    if (isExecutable(direct) && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(direct))) return direct;
  }
  return null;
}

/**
 * Resolves a validated `python3` / `python3.x` verb (bare or explicit trusted path) to an absolute
 * executable path on disk that matches our SBPL `process-exec*` allowlist.
 * Note: bare `python3` is resolved against trusted prefixes on the daemon's `PATH` (not an agent shell venv),
 * intentionally pinning execution to a trusted system/Homebrew/CLT/Xcode interpreter.
 * Returns `null` (fail closed) if no trusted Python 3 binary can be resolved.
 */
export function resolveTrustedPythonBin(rawVerb: string): string | null {
  if (!rawVerb || /["\\\r\n\t\0]/.test(rawVerb) || /[^\x20-\x7e]/.test(rawVerb)) return null;
  if (rawVerb.includes('/')) {
    if (!rawVerb.startsWith('/') || path.posix.normalize(rawVerb) !== rawVerb) return null;
    if (!TRUSTED_PY_BIN_PREFIX_RE.test(rawVerb)) return null;
    if (testPythonBinOverride && TRUSTED_PY_BIN_PREFIX_RE.test(testPythonBinOverride)) return testPythonBinOverride;
    if (!isExecutable(rawVerb)) return null;
    const unwrapped = unwrapApplePythonShim(rawVerb);
    return unwrapped && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(unwrapped)) ? unwrapped : null;
  }
  if (!/^python3(?:\.\d+)*$/.test(rawVerb)) return null;
  if (testPythonBinOverride && TRUSTED_PY_BIN_PREFIX_RE.test(testPythonBinOverride)) return testPythonBinOverride;
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  // Prefer Homebrew / non-`/usr/bin` interpreters over `/usr/bin/python3` (CLT 3.9) even when launched under launchd's minimal PATH.
  const nonSystemPathDirs = pathDirs.filter((d) => path.resolve(d) !== '/usr/bin');
  const candidates = [
    ...nonSystemPathDirs.map((d) => path.join(d, rawVerb)),
    `/opt/homebrew/bin/${rawVerb}`,
    `/usr/local/bin/${rawVerb}`,
    `/Library/Developer/CommandLineTools/usr/bin/${rawVerb}`,
    `/Applications/Xcode.app/Contents/Developer/usr/bin/${rawVerb}`,
    `/usr/bin/${rawVerb}`,
  ];
  const seen = new Set<string>();
  for (const cand of candidates) {
    const abs = path.resolve(cand);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!TRUSTED_PY_BIN_PREFIX_RE.test(abs)) continue;
    if (!isExecutable(abs)) continue;
    const unwrapped = unwrapApplePythonShim(abs);
    if (unwrapped && TRUSTED_PY_REAL_PREFIX_RE.test(safeRealPath(unwrapped))) return unwrapped;
  }
  return null;
}

/** Home-relative secret paths denied at the kernel level (both logical and symlink-resolved targets). */
const SECRET_HOME_SUBPATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.config/gh',
  '.config/gcloud',
  '.config/op',
  '.azure',
  '.terraform.d',
  '.codex',
  '.aside',
  '.zsh_history',
  '.bash_history',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/Arc',
  'Library/Application Support/BraveSoftware',
  '.vercel',
  '.config/netlify',
  '.claude/.credentials.json',
  '.gemini/oauth_creds.json',
  '.ax-devstudio/accounts',
  '.ax-devstudio/devices.json',
  '.ax-devstudio/devnode',
  '.ax-devstudio/profiles',
  '.cargo/credentials',
  '.cargo/credentials.toml',
];

/** JS mirror of the SBPL secret filename/path regexes used to validate worktree script paths and `ctx.cwd`. */
const SANDBOX_DOTENV_PATH_RE = /\/\.env(?:rc)?(?:$|\.|\/)/i;
const SANDBOX_OTHER_SECRET_PATH_RE = /\.(?:pem|key|p12|pfx|jks|keystore|p8|mobileprovision|keychain(?:-db)?)$|\/id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)|[/_.-](?:credentials?|secrets?)\.(?:json|ya?ml|toml|txt|plist)$|\/auth\.json$|\/desktop\.token$|\/\.claude\/\.credentials|\/\.gemini\/oauth|\/\.(?:ssh|aws|gnupg|kube|docker)(?:\/|$)|\/\.env(?:rc)?\/|\/\.(?:netrc|npmrc|pypirc|git-credentials)$/i;
const BENIGN_DOTENV_TEMPLATE_RE = /\/\.env\.(?:example|sample|template|dist)$/i;

/**
 * True if `targetPath` (or its symlink-resolved realpath) falls inside any `SECRET_HOME_SUBPATHS` entry
 * (including symlinked dotfiles under `home`, compared case-insensitively for macOS APFS) or matches the SBPL secret file patterns.
 * Used to guard worktree script paths and `ctx.cwd` before invoking `sandbox-exec`.
 */
export function isSandboxSecretPath(targetPath: string, home?: string): boolean {
  const rawHome = home ?? os.homedir();
  const homeRoots = [...new Set([path.resolve(rawHome), safeRealPath(rawHome)])];
  const secretRoots = new Set<string>();
  for (const h of homeRoots) {
    for (const rel of SECRET_HOME_SUBPATHS) {
      const joined = path.join(h, rel);
      secretRoots.add(joined.toLowerCase());
      secretRoots.add(safeRealPath(joined).toLowerCase());
    }
  }
  const candidates = [...new Set([path.resolve(targetPath), safeRealPath(targetPath)])];
  for (const cand of candidates) {
    const lc = cand.toLowerCase();
    for (const root of secretRoots) {
      if (lc === root || lc.startsWith(`${root}/`)) return true;
    }
    if (SANDBOX_OTHER_SECRET_PATH_RE.test(cand)) return true;
    if (SANDBOX_DOTENV_PATH_RE.test(cand) && !BENIGN_DOTENV_TEMPLATE_RE.test(cand)) return true;
  }
  return false;
}

const MACH_ALLOW = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.DirectoryService.libinfo_v1',
  'com.apple.system.DirectoryService.membership',
  'com.apple.system.logger',
  'com.apple.logd',
  'com.apple.diagnosticd',
];

/** Additional Mach services enabled only for writable `run_command` sandboxes so DNS & HTTPS TLS verification work. */
const MACH_ALLOW_NETWORK = [
  'com.apple.dnssd.service',
  'com.apple.SystemConfiguration.configd',
  'com.apple.trustd.agent',
];

/** Standard user-installed developer toolchain roots under `$HOME` allowed read-only in workspace sandboxes when present. */
const HOME_TOOLCHAIN_READ_SUBPATHS = [
  '.local/bin',
  '.local/share/uv',
  '.local/share/pipx',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.volta',
  '.asdf',
  '.mise',
  '.local/share/mise',
  '.fnm',
  '.nvm',
  '.bun',
  '.deno',
  'go/bin',
] as const;

const HOME_TOOLCHAIN_BIN_SUBPATHS = [
  '.local/bin',
  '.cargo/bin',
  '.pyenv/shims',
  '.pyenv/bin',
  '.volta/bin',
  '.asdf/shims',
  '.mise/shims',
  '.local/share/mise/shims',
  '.bun/bin',
  '.deno/bin',
  'go/bin',
] as const;

function resolveSafeHomeToolchainDirs(relSubpaths: readonly string[], home?: string): string[] {
  const rawHome = home ?? os.homedir();
  const homeRoots = [...new Set([path.resolve(rawHome), safeRealPath(rawHome)])];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rel of relSubpaths) {
    const joined = path.resolve(rawHome, rel);
    if (!fs.existsSync(joined)) continue;
    const real = safeRealPath(joined);
    if (
      joined === '/' || real === '/'
      || joined === '/Users' || real === '/Users'
      || homeRoots.some((h) => joined === h || real === h)
      || isSandboxSecretPath(joined, rawHome)
      || isSandboxSecretPath(real, rawHome)
    ) {
      continue;
    }
    if (!seen.has(joined)) {
      seen.add(joined);
      out.push(joined);
    }
  }
  return out;
}

/** Returns existing, non-secret user toolchain `bin`/`shims` directories under `home` for sandboxed `PATH` construction. */
export function resolveHomeToolchainBinDirs(home?: string): string[] {
  return resolveSafeHomeToolchainDirs(HOME_TOOLCHAIN_BIN_SUBPATHS, home);
}

export interface ReadOnlyPythonSandboxOpts {
  /** User home directory (used for home-relative secret denials). */
  home?: string;
  /** When true (bot session), deny user/shared/volume data trees (`/Users`, home, `/private/tmp`, `/private/var/folders`, `/Volumes`, `/Library/Application Support`, Homebrew/usr-local `var`/`etc`) except `allowedRoots`. */
  confined?: boolean;
  /** Additional readable directory roots when `confined` is true (typically workspace `cwd` and `extraDirs`). */
  allowedRoots?: readonly string[];
}

const SANDBOX_DOTENV_SBPL = '(regex #"/\\.[eE][nN][vV]([rR][cC])?($|\\.|/)")';
const SANDBOX_BENIGN_DOTENV_SBPL = '(regex #"/\\.[eE][nN][vV]\\.([eE][xX][aA][mM][pP][lL][eE]|[sS][aA][mM][pP][lL][eE]|[tT][eE][mM][pP][lL][aA][tT][eE]|[dD][iI][sS][tT])$")';
const SANDBOX_OTHER_SECRET_SBPL = [
  '(regex #"\\.([pP][eE][mM]|[kK][eE][yY]|[pP]12|[pP][fF][xX]|[jJ][kK][sS]|[kK][eE][yY][sS][tT][oO][rR][eE]|[pP]8|[mM][oO][bB][iI][lL][eE][pP][rR][oO][vV][iI][sS][iI][oO][nN])$")',
  '(regex #"/[iI][dD]_([rR][sS][aA]|[eE][dD]25519|[eE][cC][dD][sS][aA]|[dD][sS][aA])($|\\.)")',
  '(regex #"[/_.-]([cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]?|[sS][eE][cC][rR][eE][tT][sS]?)\\.([jJ][sS][oO][nN]|[yY][aA]?[mM][lL]|[tT][oO][mM][lL]|[tT][xX][tT]|[pP][lL][iI][sS][tT])$")',
  '(regex #"/[aA][uU][tT][hH]\\.[jJ][sS][oO][nN]$")',
  '(regex #"/[dD][eE][sS][kK][tT][oO][pP]\\.[tT][oO][kK][eE][nN]$")',
  '(regex #"/\\.[cC][lL][aA][uU][dD][eE]/\\.[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]")',
  '(regex #"/\\.[gG][eE][mM][iI][nN][iI]/[oO][aA][uU][tT][hH]")',
  '(regex #"/\\.([sS][sS][hH]|[aA][wW][sS]|[gG][nN][uU][pP][gG]|[kK][uU][bB][eE]|[dD][oO][cC][kK][eE][rR])(/|$)")',
  '(regex #"/\\.[eE][nN][vV]([rR][cC])?/")',
  '(regex #"/\\.([nN][eE][tT][rR][cC]|[nN][pP][mM][rR][cC]|[pP][yY][pP][iI][rR][cC]|[gG][iI][tT]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS])$")',
].join(' ');

const WORKSPACE_CMD_READ_SYSTEM_SUBPATHS = [
  '/usr/bin',
  '/usr/lib',
  '/usr/libexec',
  '/usr/sbin',
  '/usr/share',
  '/bin',
  '/sbin',
  '/System/Library',
  '/System/Volumes/Preboot/Cryptexes',
  '/Library/Developer/CommandLineTools',
  // Full Xcode bundle (no user secrets) so direct `/usr/bin/git`, `/usr/bin/xcrun`, `/usr/bin/clang` shims can load SharedFrameworks/Frameworks/PlugIns.
  '/Applications/Xcode.app',
  '/Library/Frameworks',
  '/Library/Apple',
  '/opt/homebrew/bin',
  '/opt/homebrew/lib',
  '/opt/homebrew/Cellar',
  '/opt/homebrew/opt',
  '/opt/homebrew/Frameworks',
  '/opt/homebrew/share',
  '/opt/homebrew/etc',
  '/usr/local/bin',
  '/usr/local/lib',
  '/usr/local/Cellar',
  '/usr/local/opt',
  '/usr/local/Frameworks',
  '/usr/local/share',
  '/usr/local/etc',
  '/nix',
  '/dev/fd',
  '/private/etc/ssl',
  '/private/var/db/timezone',
  '/private/var/select',
] as const;

function sbplCaseInsensitiveRegexPath(p: string): string {
  let out = '';
  for (const ch of p) {
    if (/[A-Za-z]/.test(ch)) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    } else if (/[\\^$.*+?()[\]{}|]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

interface WorkspaceGitWorktreeDirs {
  gitDirs: string[];
  commonDirs: string[];
}

/**
 * Detects a linked git worktree whose `.git` is a pointer file referencing a gitdir/common-dir outside `cwd`.
 * Runs `git -C cwd rev-parse` outside the sandbox with a short timeout ONLY after walking up from `cwd` and
 * finding a `.git` regular file (so normal repos and non-repo temp directories pay 0 spawn cost).
 * Also collects the verified logical (pre-symlink) path from the `.git` pointer file so macOS Seatbelt allows
 * traversing symlink ancestors (e.g. `~/dev/repo -> ~/dev/workspace/repo`) when git opens the pointer target.
 */
function resolveGitWorktreeDirs(cwd: string, rawHome: string, homeRoots: readonly string[]): WorkspaceGitWorktreeDirs | null {
  let cur = path.resolve(cwd);
  let dotGitFilePath: string | null = null;
  for (;;) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isFile()) {
        dotGitFilePath = dotGit;
        break;
      }
      if (st.isDirectory()) return null;
    } catch { /* keep walking up */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!dotGitFilePath) return null;

  let out: string;
  try {
    out = execFileSync(
      'git',
      ['-C', cwd, '-c', 'core.fsmonitor=false', 'rev-parse', '--absolute-git-dir', '--git-common-dir'],
      {
        timeout: 2_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
  } catch {
    return null;
  }

  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const [rawGitDir, rawCommonDir] = [lines[0]!, lines[1]!];
  if (!path.isAbsolute(rawGitDir)) return null;
  const gitDir = path.resolve(rawGitDir);
  const commonDir = path.resolve(cwd, rawCommonDir);
  const realGitDir = safeRealPath(gitDir);
  const realCommonDir = safeRealPath(commonDir);

  // Only grant external gitdir access for genuine linked worktrees (`<commonDir>/worktrees/<slug>`).
  if (realGitDir === realCommonDir || !realGitDir.startsWith(`${realCommonDir}/worktrees/`)) return null;

  const gitDirs = new Set<string>([gitDir, realGitDir]);
  const commonDirs = new Set<string>([commonDir, realCommonDir]);
  // Include verified logical (pre-symlink) paths from `.git` and `commondir` so symlinked repo parents traverse cleanly.
  try {
    const pointerRaw = fs.readFileSync(dotGitFilePath, 'utf8').slice(0, 4096);
    const m = /^gitdir:\s*(.+)$/m.exec(pointerRaw);
    if (m?.[1]) {
      const logicalGitDir = path.resolve(path.dirname(dotGitFilePath), m[1].trim());
      if (safeRealPath(logicalGitDir) === realGitDir) {
        gitDirs.add(logicalGitDir);
        try {
          const commonRel = fs.readFileSync(path.join(realGitDir, 'commondir'), 'utf8').trim();
          if (commonRel) {
            const logicalCommonDir = path.resolve(logicalGitDir, commonRel);
            if (safeRealPath(logicalCommonDir) === realCommonDir) {
              commonDirs.add(logicalCommonDir);
            }
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  for (const dir of [...gitDirs, ...commonDirs]) {
    if (
      dir === '/'
      || dir === '/Users'
      || homeRoots.some((h) => dir === h)
      || isSandboxSecretPath(dir, rawHome)
      || !sbplWorkspaceLiteral(dir)
    ) {
      return null;
    }
  }
  return { gitDirs: [...gitDirs], commonDirs: [...commonDirs] };
}

export interface WorkspaceCommandSandboxOpts {
  /** Workspace root directory (readable and writable unless `readOnly` is true). */
  cwd: string;
  /** Optional read-only extra directories (e.g. session `attachDir`). */
  extraReadDirs?: readonly string[];
  /** Ephemeral per-command temp/HOME directory (readable and writable unless `readOnly` is true). */
  tmpHomeDir?: string;
  /** User home directory for explicit secret-subpath denials (defaults to `os.homedir()`). */
  home?: string;
  /** Current Node.js executable path (defaults to `process.execPath`) so fnm/nvm-installed Node can run. */
  nodeExecPath?: string;
  /** When true (e.g. policy-approved read-only Python), deny all filesystem writes except stdio devices. */
  readOnly?: boolean;
}

/**
 * Generates a default-deny macOS SBPL v1 profile for API agent `run_command` execution:
 * - `file-read*`: allowlisted strictly to `cwd`, optional `extraReadDirs` (`attachDir`), linked git worktree
 *   common/gitdir (when `cwd` is inside a git worktree), ephemeral `tmpHomeDir`, system/Homebrew/CLT/Node/user
 *   toolchain runtime directories, and stdio/SSL/timezone/DNS metadata — denying `$HOME`, `/Users`, shared
 *   `/tmp`/`/var/folders`, `/etc/passwd`, and all secret files/directories (including `.env*`, `.envrc`, `*.pem`,
 *   `*.key`, `id_*`, `credentials.*`, `*.keychain(-db)?`, keychain dumps, `~/.ssh`, `~/.aws`, `~/.gnupg`,
 *   `~/.config`, `~/Library/Keychains`, `~/.netrc`, `~/.git-credentials`), while preserving benign
 *   `.env.{example,sample,template,dist}` inside `cwd` and ordinary source files (e.g. `src/llm/keychain.ts`).
 * - `file-write*`: restricted strictly to `cwd`, ephemeral `tmpHomeDir`, narrow git worktree metadata (`objects`,
 *   `refs`, `logs`, `packed-refs*`, `worktrees/<slug>`), and stdio devices (or stdio only when `readOnly`), with
 *   secret files (blocking rename-to-leak), `.git` rename/overwrite, `.git/hooks`, `.git/config`, and
 *   `config.worktree` writes denied at the kernel level (case-insensitively for APFS).
 * - `network*`: when `readOnly`, denied completely; when writable, allows outbound connections (`npm/pip/cargo`,
 *   `git fetch/pull/push`, `gh`, HTTPS APIs) plus loopback `localhost:*` and workspace/`tmpHomeDir` Unix sockets
 *   (for `tsx` IPC pipes and local test servers), while keeping filesystem secret/outside-workspace boundaries intact.
 * Returns `null` (fail closed) if any required path cannot be safely encoded in SBPL.
 */
export function buildWorkspaceCommandSandboxProfile(opts: WorkspaceCommandSandboxOpts): string | null {
  const rawHome = opts.home ?? os.homedir();
  const homeRoots = [...new Set([path.resolve(rawHome), safeRealPath(rawHome)])];
  const secretSubpathSet = new Set<string>();
  const homeDenies = [...SECRET_HOME_SUBPATHS, '.config'];
  for (const h of homeRoots) {
    if (!sbplWorkspaceLiteral(h)) return null;
    for (const rel of homeDenies) {
      const joined = path.join(h, rel);
      for (const candidate of [joined, safeRealPath(joined)]) {
        const lit = sbplWorkspaceLiteral(candidate);
        if (!lit) return null;
        secretSubpathSet.add(`(subpath ${lit})`);
      }
    }
  }

  const readSubpaths = new Set<string>(WORKSPACE_CMD_READ_SYSTEM_SUBPATHS);
  const writeSubpaths = new Set<string>();
  const writeLiterals = new Set<string>();
  const cwdLits: string[] = [];
  const cwdPaths = new Set<string>();
  const tmpHomePaths = new Set<string>();

  for (const p of [...new Set([path.resolve(opts.cwd), safeRealPath(opts.cwd)])]) {
    const lit = sbplWorkspaceLiteral(p);
    if (!lit) return null;
    cwdLits.push(lit);
    cwdPaths.add(p);
    readSubpaths.add(p);
    if (!opts.readOnly) writeSubpaths.add(p);
  }

  for (const extra of opts.extraReadDirs ?? []) {
    if (!extra) continue;
    for (const p of [...new Set([path.resolve(extra), safeRealPath(extra)])]) {
      if (!sbplWorkspaceLiteral(p)) return null;
      readSubpaths.add(p);
    }
  }

  if (opts.tmpHomeDir) {
    for (const p of [...new Set([path.resolve(opts.tmpHomeDir), safeRealPath(opts.tmpHomeDir)])]) {
      if (!sbplWorkspaceLiteral(p)) return null;
      tmpHomePaths.add(p);
      readSubpaths.add(p);
      if (!opts.readOnly) writeSubpaths.add(p);
    }
  }

  const gitWorktree = resolveGitWorktreeDirs(opts.cwd, rawHome, homeRoots);
  const gitWorktreeDenyUnlink: string[] = [];
  const gitWorktreeDenyWrite: string[] = [];
  if (gitWorktree) {
    for (const c of gitWorktree.commonDirs) {
      const cLit = sbplWorkspaceLiteral(c);
      if (!cLit) return null;
      readSubpaths.add(c);
      gitWorktreeDenyUnlink.push(`(literal ${cLit})`);
      gitWorktreeDenyWrite.push(
        `(subpath ${sbplWorkspaceLiteral(path.join(c, 'hooks'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(c, 'config'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(c, 'config.lock'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(c, 'config.worktree'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(c, 'config.worktree.lock'))!})`,
        `(regex #"^${sbplCaseInsensitiveRegexPath(c)}/([cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[hH][oO][oO][kK][sS])($|[/.])")`,
      );
      if (!opts.readOnly) {
        writeSubpaths.add(path.join(c, 'objects'));
        writeSubpaths.add(path.join(c, 'refs'));
        writeSubpaths.add(path.join(c, 'logs'));
        writeLiterals.add(path.join(c, 'packed-refs'));
        writeLiterals.add(path.join(c, 'packed-refs.lock'));
        writeLiterals.add(path.join(c, 'packed-refs.new'));
      }
    }
    for (const g of gitWorktree.gitDirs) {
      const gLit = sbplWorkspaceLiteral(g);
      if (!gLit) return null;
      readSubpaths.add(g);
      gitWorktreeDenyUnlink.push(`(literal ${gLit})`);
      gitWorktreeDenyWrite.push(
        `(subpath ${sbplWorkspaceLiteral(path.join(g, 'hooks'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'config'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'config.lock'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'config.worktree'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'config.worktree.lock'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'gitdir'))!})`,
        `(literal ${sbplWorkspaceLiteral(path.join(g, 'commondir'))!})`,
        `(regex #"^${sbplCaseInsensitiveRegexPath(g)}/([cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[hH][oO][oO][kK][sS]|[gG][iI][tT][dD][iI][rR]|[cC][oO][mM][mM][oO][nN][dD][iI][rR])($|[/.])")`,
      );
      if (!opts.readOnly) {
        writeSubpaths.add(g);
      }
    }
  }

  // Allow the specific Node.js installation prefix (e.g. fnm/nvm version dir) when installed outside standard system/Homebrew dirs,
  // without ever opening `$HOME`, `/Users`, `/`, or any secret subpath.
  const realNode = safeRealPath(opts.nodeExecPath ?? process.execPath);
  const nodeBinDir = path.dirname(realNode);
  const nodePrefix = path.basename(nodeBinDir) === 'bin' ? path.dirname(nodeBinDir) : nodeBinDir;
  const alreadyCovered = WORKSPACE_CMD_READ_SYSTEM_SUBPATHS.some(
    (d) => nodePrefix === d || nodePrefix.startsWith(`${d}/`),
  );
  const isUnsafePrefix = nodePrefix === '/'
    || nodePrefix === '/Users'
    || homeRoots.some((h) => nodePrefix === h)
    || isSandboxSecretPath(nodePrefix, rawHome);
  if (!alreadyCovered && !isUnsafePrefix && sbplWorkspaceLiteral(nodePrefix)) {
    readSubpaths.add(nodePrefix);
  }
  // Allow existing, non-secret user developer toolchain dirs (`~/.local/bin`, `~/.cargo`, `~/.rustup`, `~/.pyenv`, `~/.volta`, etc.) read-only.
  for (const tcDir of resolveSafeHomeToolchainDirs(HOME_TOOLCHAIN_READ_SUBPATHS, rawHome)) {
    for (const p of [...new Set([tcDir, safeRealPath(tcDir)])]) {
      if (sbplWorkspaceLiteral(p) && !isSandboxSecretPath(p, rawHome)) {
        readSubpaths.add(p);
      }
    }
  }

  const readSubpathExprs: string[] = [];
  const metadataAncestors = new Set<string>([
    '/', '/private', '/private/var', '/private/tmp', '/var', '/tmp', '/Users', '/dev', '/etc', '/private/etc', '/Library', '/Library/Preferences',
    ...(!opts.readOnly ? ['/private/var/run', '/var/run'] : []),
  ]);
  for (const p of readSubpaths) {
    const lit = sbplWorkspaceLiteral(p);
    if (!lit) return null;
    readSubpathExprs.push(`(subpath ${lit})`);
    let cur = path.dirname(p);
    while (cur && cur !== path.dirname(cur)) {
      metadataAncestors.add(cur);
      cur = path.dirname(cur);
    }
  }
  const metadataExprs: string[] = [];
  for (const a of metadataAncestors) {
    const lit = sbplWorkspaceLiteral(a);
    if (!lit) return null;
    metadataExprs.push(`(literal ${lit})`);
  }

  const writeExprs = [
    ...[...writeSubpaths].map((p) => `(subpath ${sbplWorkspaceLiteral(p)!})`),
    ...[...writeLiterals].map((p) => `(literal ${sbplWorkspaceLiteral(p)!})`),
  ];
  const benignDotenvRules = cwdLits.map((lit) => `(require-all (subpath ${lit}) ${SANDBOX_BENIGN_DOTENV_SBPL})`);
  // Match actual keychain DBs (`*.keychain`, `*.keychain-db`) and non-source keychain dumps/exports (while `~/Library/Keychains`
  // is already denied via `SECRET_HOME_SUBPATHS`), so ordinary source files like `src/llm/keychain.ts` and `tests/keychain.test.ts` work.
  const keychainRegex = [
    '(regex #"\\.[kK][eE][yY][cC][hH][aA][iI][nN](-[dD][bB])?$")',
    '(regex #"[/_.-][kK][eE][yY][cC][hH][aA][iI][nN][^/]*\\.([tT][xX][tT]|[jJ][sS][oO][nN]|[yY][aA]?[mM][lL]|[tT][oO][mM][lL]|[pP][lL][iI][sS][tT]|[xX][mM][lL]|[cC][sS][vV]|[dD][uU][mM][pP]|[bB][aA][kK]|[bB][aA][cC][kK][uU][pP]|[oO][lL][dD]|[rR][aA][wW]|[bB][iI][nN]|[dD][bB]|[sS][qQ][lL][iI][tT][eE]3?|[lL][oO][gG]|[oO][uU][tT]|[eE][nN][vV]|[cC][fF][gG]|[cC][oO][nN][fF]|[iI][nN][iI])$")',
    '(regex #"[/_.-][kK][eE][yY][cC][hH][aA][iI][nN][_.-]([dD][uU][mM][pP]|[eE][xX][pP][oO][rR][tT]|[bB][aA][cC][kK][uU][pP]|[bB][aA][kK]|[sS][eE][cC][rR][eE][tT][sS]?|[cC][rR][eE][dD][sS]?|[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]?|[pP][aA][sS][sS][wW][oO][rR][dD][sS]?)$")',
  ].join(' ');
  const gitMetaWriteDenyRegex = '(regex #"/\\.[gG][iI][tT]/([hH][oO][oO][kK][sS]|[cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[wW][oO][rR][kK][tT][rR][eE][eE][sS]/[^/]+/([cC][oO][nN][fF][iI][gG](\\.[wW][oO][rR][kK][tT][rR][eE][eE])?|[hH][oO][oO][kK][sS]|[gG][iI][tT][dD][iI][rR]|[cC][oO][mM][mM][oO][nN][dD][iI][rR]))($|[/.])")';
  const unixSocketPaths = new Set<string>([...cwdPaths, ...tmpHomePaths]);
  const unixLocalFilters = [...unixSocketPaths].map((p) => `(local unix-socket (subpath ${sbplWorkspaceLiteral(p)!}))`);
  const networkRules: string[] = ['(deny network*)'];
  if (!opts.readOnly) {
    if (unixLocalFilters.length) {
      networkRules.push(`(allow network-bind network-inbound ${unixLocalFilters.join(' ')})`);
    }
    networkRules.push(
      '(allow network-bind network-inbound (local ip "localhost:*"))',
      '(allow network-outbound)',
    );
  }
  const networkReadLiterals = !opts.readOnly
    ? ' (literal "/private/etc/resolv.conf") (literal "/etc/resolv.conf") (literal "/private/var/run/resolv.conf")'
    : '';
  const machServices = opts.readOnly ? MACH_ALLOW : [...MACH_ALLOW, ...MACH_ALLOW_NETWORK];

  return [
    '(version 1)',
    '(deny default)',
    `(allow file-read-metadata ${metadataExprs.join(' ')})`,
    `(allow file-read* (literal "/") ${readSubpathExprs.join(' ')} (literal "/Library/Preferences/com.apple.dt.Xcode.plist") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/stdin") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (literal "/private/etc/localtime") (literal "/etc/localtime") (literal "/private/etc/hosts") (literal "/etc/hosts")${networkReadLiterals})`,
    `(deny file-read* ${SANDBOX_DOTENV_SBPL})`,
    ...(benignDotenvRules.length ? [`(allow file-read* ${benignDotenvRules.join(' ')})`] : []),
    `(deny file-read* ${SANDBOX_OTHER_SECRET_SBPL} ${keychainRegex} ${[...secretSubpathSet].join(' ')})`,
    ...(!opts.readOnly
      ? ['(allow file-read* (literal "/private/etc/ssl/cert.pem") (literal "/etc/ssl/cert.pem") (subpath "/private/etc/ssl/certs") (subpath "/opt/homebrew/etc/ca-certificates") (subpath "/opt/homebrew/Cellar/ca-certificates") (regex #"^/opt/homebrew/etc/openssl(@[0-9.]+)?(/|$)") (subpath "/usr/local/etc/ca-certificates") (subpath "/usr/local/Cellar/ca-certificates") (regex #"^/usr/local/etc/openssl(@[0-9.]+)?(/|$)") (subpath "/System/Library/Security"))']
      : []),
    '(deny file-write*)',
    `(allow file-write* ${writeExprs.join(' ')} (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty"))`,
    `(deny file-write* ${SANDBOX_DOTENV_SBPL})`,
    ...(!opts.readOnly && benignDotenvRules.length ? [`(allow file-write* ${benignDotenvRules.join(' ')})`] : []),
    `(deny file-write* ${SANDBOX_OTHER_SECRET_SBPL} ${keychainRegex} ${[...secretSubpathSet].join(' ')})`,
    `(deny file-write-unlink (regex #"/\\.[gG][iI][tT]$")${gitWorktreeDenyUnlink.length ? ` ${gitWorktreeDenyUnlink.join(' ')}` : ''})`,
    '(deny file-write-data (regex #"/\\.[gG][iI][tT]$"))',
    `(deny file-write* ${gitMetaWriteDenyRegex}${gitWorktree && gitWorktreeDenyWrite.length ? ` ${gitWorktreeDenyWrite.join(' ')}` : ''})`,
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2") (literal "/dev/tty"))',
    ...networkRules,
    '(allow process-fork)',
    '(allow process-exec*)',
    '(allow file-map-executable)',
    '(allow sysctl-read)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    `(allow mach-lookup ${machServices.map((n) => `(global-name "${n}")`).join(' ')})`,
  ].join('\n');
}

/**
 * Generates a macOS SBPL v1 read-only profile for auto-approved `python3 -c` execution.
 * Returns `null` (fail closed) if any required path cannot be safely encoded in SBPL.
 */
export function readOnlyPythonSandboxProfile(opts: ReadOnlyPythonSandboxOpts = {}): string | null {
  const rawHome = opts.home ?? os.homedir();
  const homeRoots = [...new Set([path.resolve(rawHome), safeRealPath(rawHome)])];
  const secretSubpathSet = new Set<string>();
  for (const h of homeRoots) {
    if (!sbplLiteral(h)) return null;
    for (const rel of SECRET_HOME_SUBPATHS) {
      const joined = path.join(h, rel);
      // Include both logical and symlink-resolved realpath so symlinked dotfiles (`~/.aws -> ~/dotfiles/aws`) stay denied by Seatbelt vnode matching.
      for (const candidate of [joined, safeRealPath(joined)]) {
        const lit = sbplLiteral(candidate);
        if (!lit) return null;
        secretSubpathSet.add(`(subpath ${lit})`);
      }
    }
  }
  const secretSubpaths = [...secretSubpathSet];

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow file-read*)',
    '(allow file-map-executable)',
  ];

  const dotenvRegex = SANDBOX_DOTENV_SBPL;
  const otherSecretRegexes = SANDBOX_OTHER_SECRET_SBPL;
  const secretRegexes = `${dotenvRegex} ${otherSecretRegexes}`;

  if (opts.confined) {
    const allowed: string[] = [];
    for (const root of opts.allowedRoots ?? []) {
      for (const p of [path.resolve(root), safeRealPath(root)]) {
        const lit = sbplLiteral(p);
        if (!lit) return null;
        allowed.push(lit);
      }
    }
    const homeDenies = homeRoots.map((h) => `(subpath ${sbplLiteral(h)!})`).join(' ');
    const allowedSubs = [...new Set(allowed)].map((l) => `(subpath ${l})`).join(' ');
    lines.push(
      `(deny file-read* (subpath "/Users") ${homeDenies} (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders") (subpath "/Volumes") (subpath "/Library/Application Support") (subpath "/opt/homebrew/var") (subpath "/usr/local/var") (subpath "/opt/homebrew/etc") (subpath "/usr/local/etc"))`,
      ...(allowedSubs ? [`(allow file-read* ${allowedSubs})`] : []),
      // Last-match-wins secret denials (no global .env.example re-allow in confined mode so other projects stay unreachable).
      `(deny file-read* ${secretSubpaths.join(' ')} ${secretRegexes})`,
    );
  } else {
    // Deny .env*, re-allow benign .env templates, then deny all other secret regexes (including non-$HOME .aws/.ssh) and home secret subpaths LAST.
    lines.push(
      `(deny file-read* ${dotenvRegex})`,
      '(allow file-read* (regex #"/\\.[eE][nN][vV]\\.([eE][xX][aA][mM][pP][lL][eE]|[sS][aA][mM][pP][lL][eE]|[tT][eE][mM][pP][lL][aA][tT][eE]|[dD][iI][sS][tT])$"))',
      `(deny file-read* ${otherSecretRegexes} ${secretSubpaths.join(' ')})`,
    );
  }

  lines.push(
    // No filesystem writes anywhere except /dev/null and stdout/stderr (/dev/fd/1, /dev/fd/2); inherited fd 3+ stays denied.
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2"))',
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/fd/1") (literal "/dev/fd/2"))',
    // No networking of any kind (no TCP/UDP/DNS/Unix sockets).
    '(deny network*)',
    // No child process spawning; exec restricted solely to trusted Python 3 interpreters/frameworks.
    '(deny process-fork)',
    '(allow process-exec* '
      + '(regex #"^/usr/bin/python3(\\.[0-9]+)*$") '
      + '(regex #"^/usr/local/bin/python3(\\.[0-9]+)*$") '
      + '(regex #"^/opt/homebrew/bin/python3(\\.[0-9]+)*$") '
      + '(regex #"^/Library/Developer/CommandLineTools/usr/bin/python3(\\.[0-9]+)*$") '
      + '(subpath "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework") '
      + '(regex #"^/Applications/Xcode\\.app/Contents/Developer/usr/bin/python3(\\.[0-9]+)*$") '
      + '(subpath "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework") '
      + '(subpath "/Library/Frameworks/Python.framework") '
      + '(subpath "/opt/homebrew/Frameworks/Python.framework") '
      + '(subpath "/usr/local/Frameworks/Python.framework") '
      + '(regex #"^/opt/homebrew/Cellar/python@3\\.[0-9]+/") '
      + '(regex #"^/usr/local/Cellar/python@3\\.[0-9]+/") '
      + '(regex #"^/opt/homebrew/opt/python@3\\.[0-9]+/") '
      + '(regex #"^/usr/local/opt/python@3\\.[0-9]+/"))',
    '(allow sysctl-read)',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    `(allow mach-lookup ${MACH_ALLOW.map((n) => `(global-name "${n}")`).join(' ')})`,
  );

  return lines.join('\n');
}

/** POSIX single-quote escaping: safely quotes any string with zero shell expansion. */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export type SandboxedPythonSpec =
  | {
      /** Trusted absolute Python 3 binary path (from `resolveTrustedPythonBin`). */
      bin: string;
      mode: 'inline';
      /** Decoded Python `-c` source code. */
      code: string;
      /** SBPL profile text from `readOnlyPythonSandboxProfile`. */
      profile: string;
      /** User home directory passed as `HOME` in the scrubbed environment (defaults to `os.homedir()`). */
      home?: string;
    }
  | {
      /** Trusted absolute Python 3 binary path (from `resolveTrustedPythonBin`). */
      bin: string;
      mode: 'script';
      /** Canonical absolute path to a validated read-only script inside the worktree. */
      scriptPath: string;
      /** SBPL profile text from `readOnlyPythonSandboxProfile`. */
      profile: string;
      /** User home directory passed as `HOME` in the scrubbed environment (defaults to `os.homedir()`). */
      home?: string;
    };

/**
 * Reconstructs one validated read-only `python3 -I -c '<code>'` or `python3 -I <worktree-script>` command
 * wrapped in `\command /usr/bin/env -i PATH=... LC_CTYPE=UTF-8 HOME=... /usr/bin/sandbox-exec`.
 * `\command` bypasses alias expansion on `command` and function lookup on `/usr/bin/env`;
 * `-i` scrubs all inherited environment secrets (API keys, tokens, `PYTHONPATH`, `__PYVENV_LAUNCHER__`, `DYLD_*`);
 * every dynamic argument is single-quoted so the outer shell performs zero expansion.
 */
export function buildSandboxedPythonCommand(spec: SandboxedPythonSpec): string {
  const home = spec.home ?? os.homedir();
  const parts = [
    '\\command',
    '/usr/bin/env',
    '-i',
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
    'LC_CTYPE=UTF-8',
    shellSingleQuote(`HOME=${home}`),
    SANDBOX_EXEC_BIN,
    '-p',
    shellSingleQuote(spec.profile),
    '--',
    shellSingleQuote(spec.bin),
    '-I',
  ];
  if (spec.mode === 'inline') {
    parts.push('-c', shellSingleQuote(spec.code));
  } else {
    parts.push(shellSingleQuote(spec.scriptPath));
  }
  return parts.join(' ');
}
