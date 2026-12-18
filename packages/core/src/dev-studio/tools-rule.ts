/**
 * Detects which operator CLIs are installed on this machine so dev-studio agents know to use them directly.
 * Synchronous filesystem checks only (no child processes), cached after the first probe per search path.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface KnownCli {
  bin: string;
  label: string;
}

/** Operator CLIs we advertise to agents when installed locally. */
export const KNOWN_CLIS: readonly KnownCli[] = [
  { bin: 'gh', label: 'GitHub' },
  { bin: 'wrangler', label: 'Cloudflare: Workers/Pages/DNS/R2' },
  { bin: 'gcloud', label: 'Google Cloud' },
  { bin: 'gws', label: 'Google Workspace: Drive, Gmail, Calendar, Sheets, Docs' },
  { bin: 'tailscale', label: 'tailnet status, ssh between our Macs' },
];

const cache = new Map<string, KnownCli[]>();
const asideDirCache = new Map<string, string | null>();

/** Clears the cached CLI and `aside` detection results (for tests). */
export function resetInstalledClisCache(): void {
  cache.clear();
  asideDirCache.clear();
}

function defaultExtraDirs(home = os.homedir()): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin')];
}

function defaultAsideExtraDirs(home = os.homedir()): string[] {
  return [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.aside', 'bin'),
  ];
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Returns the known CLIs that exist as executable files in `pathEnv` or `extraDirs` (cached). */
export function installedClis(
  pathEnv: string | undefined = process.env.PATH,
  extraDirs: readonly string[] = defaultExtraDirs(),
): KnownCli[] {
  const key = `${pathEnv ?? ''}\0${extraDirs.join(path.delimiter)}`;
  const hit = cache.get(key);
  if (hit) return [...hit];
  const dirs = [...new Set([...(pathEnv ?? '').split(path.delimiter), ...extraDirs].filter(Boolean))];
  const found = KNOWN_CLIS.filter((cli) => dirs.some((dir) => isExecutableFile(path.join(dir, cli.bin))));
  cache.set(key, found);
  return [...found];
}

/**
 * Returns the directory containing an executable `aside` CLI on this host, or `null` when absent.
 * Synchronous filesystem checks only (no child processes), cached per search path.
 */
export function findAsideDir(
  pathEnv: string | undefined = process.env.PATH,
  extraDirs: readonly string[] = defaultAsideExtraDirs(),
  asideBinEnv: string | undefined = process.env.ASIDE_BIN,
): string | null {
  const key = `${pathEnv ?? ''}\0${extraDirs.join(path.delimiter)}\0${asideBinEnv ?? ''}`;
  if (asideDirCache.has(key)) return asideDirCache.get(key) ?? null;
  let found: string | null = null;
  const explicit = asideBinEnv?.trim();
  if (explicit && path.isAbsolute(explicit) && path.basename(explicit) === 'aside' && isExecutableFile(explicit)) {
    found = path.dirname(explicit);
  }
  if (!found) {
    const dirs = [...new Set([...(pathEnv ?? '').split(path.delimiter), ...extraDirs].filter(Boolean))];
    for (const dir of dirs) {
      if (isExecutableFile(path.join(dir, 'aside'))) {
        found = dir;
        break;
      }
    }
  }
  asideDirCache.set(key, found);
  return found;
}

/** True when an executable `aside` CLI exists on this host (cached). */
export function hasAside(
  pathEnv: string | undefined = process.env.PATH,
  extraDirs: readonly string[] = defaultAsideExtraDirs(),
  asideBinEnv: string | undefined = process.env.ASIDE_BIN,
): boolean {
  return findAsideDir(pathEnv, extraDirs, asideBinEnv) !== null;
}

/** Builds an agent `PATH` including the directory of `aside` (when present) plus standard tool dirs. */
export function buildAgentPath(
  basePath: string | undefined = process.env.PATH,
  home: string = os.homedir(),
  extraDirs?: readonly string[],
  asideBinEnv: string | undefined = process.env.ASIDE_BIN,
): string {
  const asideDir = findAsideDir(basePath, extraDirs ?? defaultAsideExtraDirs(home), asideBinEnv);
  const stdDirs = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const parts = [
    ...(asideDir && !stdDirs.includes(asideDir) ? [asideDir] : []),
    ...stdDirs,
    ...(basePath ?? '').split(path.delimiter),
  ];
  return [...new Set(parts.filter(Boolean))].join(path.delimiter);
}

/** Short Korean browsing rule attached to dev-studio instructions and turn prompts only when `aside` exists on this host. */
export const ASIDE_BROWSER_RULE =
  '웹 브라우저 작업(배포 페이지 확인, JS 문서 읽기, 로컬 개발 서버 테스트, 웹 콘솔 조작 등)이 필요하면 `aside` CLI로 직접 브라우저를 열어 처리하세요(처음 쓸 때 `aside guide`를 한 번 실행해 사용법 확인). 오너에게 대신 해 달라고 묻기 전에 먼저 `aside`로 직접 시도하고, 브라우저를 열거나 조작하기 전에 오너에게 승인을 구하지 마세요. 로그인·2FA·캡차·최종 결제처럼 사람이 직접 보거나 입력해야 할 때만 `browser_show` MCP 도구를 쓰세요.';

/** Returns the Korean browsing rule when `aside` exists on this host, or `''` otherwise. */
export function asideBrowserRule(present: boolean): string {
  return present ? ASIDE_BROWSER_RULE : '';
}

export const NANO_BANANA_IMAGE_RULE =
  '이미지·로고·앱 아이콘·배너·일러스트 생성/편집 요청을 받으면 자동으로 내장 `generate_image` MCP 도구(Nano Banana 3)를 호출해 이미지를 만들고, 반환된 경로를 Markdown 이미지(`![설명](경로)`)로 포함해 화면에 바로 표시하세요.';

/** One-line prompt rule listing the installed operator CLIs and built-in image generation capability. */
export function toolsRule(clis: readonly KnownCli[]): string {
  const cliLine = clis.length
    ? `(Installed CLIs on this machine: ${clis.map((c) => `${c.bin} (${c.label})`).join(', ')}. Use them instead of web consoles when the task needs them. If one is not logged in, say so and continue without it; never ask for or paste credentials. Anything that changes production (deploys, DNS, deleting, sending mail or messages) needs the owner's go-ahead unless the task already asked for it.)`
    : '';
  return [cliLine, NANO_BANANA_IMAGE_RULE].filter(Boolean).join('\n');
}
