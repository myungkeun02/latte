/**
 * Built-in Chromium Browser Testing + `aside` CLI Integration (`execFile` only, no shell interpolation).
 *
 * Detects installed browser QA engines (`aside` CLI, Playwright, system Chrome/Chromium) and runs
 * safe `http://` / `https://` render verification + PNG screenshot capture.
 */
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parsePngDimensions } from './simulator.js';
import { findAsideDir } from './tools-rule.js';

const execFileAsync = promisify(execFileCb);

export type BrowserQaExec = (
  bin: string,
  args: readonly string[],
  opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const defaultBrowserExec: BrowserQaExec = async (bin, args, opts) => {
  const res = await execFileAsync(bin, [...args], {
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    env: opts.env,
    encoding: 'utf8',
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

export interface BrowserQaStatus {
  available: boolean;
  preferredEngine: 'aside' | 'chromium' | 'none';
  aside: { installed: boolean; path?: string };
  chromium: { installed: boolean; path?: string; source?: 'system' | 'playwright' };
  playwrightInstalled: boolean;
}

export interface DetectBrowserEnginesOpts {
  pathEnv?: string;
  userHome?: string;
  asideBinEnv?: string;
  platform?: NodeJS.Platform;
  /** Override executable check (primarily for unit tests). */
  isExecutable?: (filePath: string) => boolean;
  /** Override directory listing (primarily for unit tests). */
  readDir?: (dirPath: string) => string[];
}

export interface BrowserQaInput {
  url: string;
  screenshotPath?: string;
  waitMs?: number;
  checkSelector?: string;
  engine?: 'auto' | 'aside' | 'chromium';
}

export interface BrowserQaResult {
  ok: boolean;
  engine: 'aside' | 'chromium' | 'none';
  url: string;
  title?: string;
  domLength?: number;
  selector?: string;
  selectorMatched?: boolean;
  screenshotPath?: string;
  screenshotBase64?: string;
  mimeType?: 'image/png';
  width?: number;
  height?: number;
  summary?: string;
  error?: string;
}

export interface BrowserQaExecOpts extends DetectBrowserEnginesOpts {
  exec?: BrowserQaExec;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Validates that `rawUrl` is strictly an `http://` or `https://` URL with a non-empty hostname. */
export function validateBrowserQaUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-') || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'Invalid URL format.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Malformed URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Only http:// and https:// URLs are allowed (got ${parsed.protocol}).` };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL must include a hostname.' };
  }
  return { ok: true, url: parsed.toString() };
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    if (!fsSync.statSync(filePath).isFile()) return false;
    fsSync.accessSync(filePath, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultReadDir(dirPath: string): string[] {
  try {
    return fsSync.readdirSync(dirPath);
  } catch {
    return [];
  }
}

const MAC_CHROME_PATHS: readonly string[] = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const LINUX_CHROME_PATHS: readonly string[] = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
];

function findPlaywrightChromium(
  userHome: string,
  platform: NodeJS.Platform,
  isExecutable: (p: string) => boolean,
  readDir: (d: string) => string[],
): string | undefined {
  const cacheRoot = platform === 'darwin'
    ? path.join(userHome, 'Library', 'Caches', 'ms-playwright')
    : path.join(userHome, '.cache', 'ms-playwright');
  const entries = readDir(cacheRoot)
    .filter((name) => /^chromium(?:_headless_shell)?-\d+/i.test(name))
    .sort()
    .reverse();

  for (const dir of entries) {
    const base = path.join(cacheRoot, dir);
    const candidates = platform === 'darwin'
      ? [
          path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          path.join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
          path.join(base, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
          path.join(base, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        ]
      : [
          path.join(base, 'chrome-linux', 'chrome'),
          path.join(base, 'chrome-linux64', 'chrome'),
          path.join(base, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        ];
    for (const c of candidates) {
      if (isExecutable(c)) return c;
    }
  }
  return undefined;
}

function findOnPath(binName: string, pathEnv: string | undefined, isExecutable: (p: string) => boolean): string | undefined {
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** Detects installed browser QA engines (`aside` CLI, Playwright, and system Chrome/Chromium). */
export function detectBrowserEngines(opts: DetectBrowserEnginesOpts = {}): BrowserQaStatus {
  const userHome = opts.userHome ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const pathEnv = opts.pathEnv ?? process.env.PATH;
  const isExecutable = opts.isExecutable ?? defaultIsExecutable;
  const readDir = opts.readDir ?? defaultReadDir;

  // 1. `aside` CLI detection
  let asidePath: string | undefined;
  if (opts.isExecutable) {
    const explicit = opts.asideBinEnv?.trim();
    if (explicit && path.isAbsolute(explicit) && path.basename(explicit) === 'aside' && isExecutable(explicit)) {
      asidePath = explicit;
    } else {
      const dirs = [
        ...(pathEnv ?? '').split(path.delimiter).filter(Boolean),
        path.join(userHome, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(userHome, '.aside', 'bin'),
      ];
      for (const d of dirs) {
        const c = path.join(d, 'aside');
        if (isExecutable(c)) {
          asidePath = c;
          break;
        }
      }
    }
  } else {
    const asideDir = findAsideDir(pathEnv, [
      path.join(userHome, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(userHome, '.aside', 'bin'),
    ], opts.asideBinEnv);
    if (asideDir) asidePath = path.join(asideDir, 'aside');
  }

  // 2. Playwright CLI / cached browser detection
  const playwrightCli = findOnPath('playwright', pathEnv, isExecutable);
  const playwrightChromium = findPlaywrightChromium(userHome, platform, isExecutable, readDir);
  const playwrightInstalled = Boolean(playwrightCli || playwrightChromium);

  // 3. System Chrome / Chromium detection
  let systemChrome: string | undefined;
  const systemPaths = platform === 'darwin' ? MAC_CHROME_PATHS : LINUX_CHROME_PATHS;
  for (const p of systemPaths) {
    if (isExecutable(p)) {
      systemChrome = p;
      break;
    }
  }
  if (!systemChrome) {
    for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
      const hit = findOnPath(bin, pathEnv, isExecutable);
      if (hit) {
        systemChrome = hit;
        break;
      }
    }
  }

  const chromiumPath = systemChrome ?? playwrightChromium;
  const chromiumSource: 'system' | 'playwright' | undefined = systemChrome
    ? 'system'
    : playwrightChromium
      ? 'playwright'
      : undefined;

  const preferredEngine: BrowserQaStatus['preferredEngine'] = asidePath
    ? 'aside'
    : chromiumPath
      ? 'chromium'
      : 'none';

  return {
    available: preferredEngine !== 'none',
    preferredEngine,
    aside: asidePath ? { installed: true, path: asidePath } : { installed: false },
    chromium: chromiumPath
      ? { installed: true, path: chromiumPath, ...(chromiumSource ? { source: chromiumSource } : {}) }
      : { installed: false },
    playwrightInstalled,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extracts `<title>` text from rendered DOM HTML. */
export function extractHtmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return undefined;
  const cleaned = m[1]!.replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

/** Lightweight selector match check against rendered DOM HTML (`#id`, `.class`, `[attr="val"]`, `tag`). */
export function checkDomSelector(html: string, selector: string): boolean {
  const clean = selector.trim();
  if (!clean) return true;
  // Support simple CSS selector segments separated by whitespace/combinators: verify every segment appears.
  const segments = clean.split(/[\s>+~]+/).filter(Boolean);
  if (!segments.length) return true;

  return segments.every((seg) => {
    const idMatch = /#([A-Za-z0-9_-]+)/.exec(seg);
    const classMatches = [...seg.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]!);
    const attrMatch = /\[([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/.exec(seg);
    const tagMatch = /^([A-Za-z][A-Za-z0-9-]*)/.exec(seg);

    let matchedAnyToken = false;
    if (idMatch) {
      matchedAnyToken = true;
      const re = new RegExp(`\\bid\\s*=\\s*(?:"${escapeRegExp(idMatch[1]!)}"|'${escapeRegExp(idMatch[1]!)}')`, 'i');
      if (!re.test(html)) return false;
    }
    for (const cls of classMatches) {
      matchedAnyToken = true;
      const re = new RegExp(`\\bclass\\s*=\\s*(?:"[^"]*\\b${escapeRegExp(cls)}\\b[^"]*"|'[^']*\\b${escapeRegExp(cls)}\\b[^']*')`, 'i');
      if (!re.test(html)) return false;
    }
    if (attrMatch) {
      matchedAnyToken = true;
      const attrName = escapeRegExp(attrMatch[1]!);
      const attrVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
      const re = attrVal !== undefined
        ? new RegExp(`\\b${attrName}\\s*=\\s*(?:"${escapeRegExp(attrVal)}"|'${escapeRegExp(attrVal)}'|${escapeRegExp(attrVal)})`, 'i')
        : new RegExp(`\\b${attrName}(?:\\s*=|[\\s/>])`, 'i');
      if (!re.test(html)) return false;
    }
    if (tagMatch) {
      matchedAnyToken = true;
      const re = new RegExp(`<${escapeRegExp(tagMatch[1]!)}(?:[\\s/>])`, 'i');
      if (!re.test(html)) return false;
    }
    return matchedAnyToken ? true : html.includes(seg);
  });
}

async function runWithChromium(
  chromeBin: string,
  url: string,
  screenshotFile: string,
  keepFile: boolean,
  waitMs: number,
  checkSelector: string | undefined,
  runExec: BrowserQaExec,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<BrowserQaResult> {
  const baseFlags = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--window-size=1280,800',
    ...(waitMs > 0 ? [`--virtual-time-budget=${waitMs}`] : []),
  ];

  // 1. Capture PNG screenshot
  await runExec(chromeBin, [...baseFlags, `--screenshot=${screenshotFile}`, url], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });

  let png: Buffer | undefined;
  try {
    png = await fs.readFile(screenshotFile);
  } catch {
    png = undefined;
  }

  // 2. Dump rendered DOM for title & selector verification (best-effort)
  let domHtml = '';
  try {
    const domRes = await runExec(chromeBin, [...baseFlags, '--dump-dom', url], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    domHtml = domRes.stdout;
  } catch {
    /* screenshot alone still useful */
  }

  const title = domHtml ? extractHtmlTitle(domHtml) : undefined;
  const domLength = domHtml ? domHtml.length : undefined;
  const selectorMatched = checkSelector ? (domHtml ? checkDomSelector(domHtml, checkSelector) : false) : undefined;
  const dims = png ? parsePngDimensions(png) : {};
  const ok = Boolean(png && png.length > 0 && (selectorMatched !== false));

  return {
    ok,
    engine: 'chromium',
    url,
    ...(title ? { title } : {}),
    ...(domLength !== undefined ? { domLength } : {}),
    ...(checkSelector ? { selector: checkSelector, selectorMatched } : {}),
    ...(keepFile && png?.length ? { screenshotPath: screenshotFile } : {}),
    ...(png?.length ? { screenshotBase64: png.toString('base64'), mimeType: 'image/png' as const } : {}),
    ...(dims.width !== undefined ? { width: dims.width } : {}),
    ...(dims.height !== undefined ? { height: dims.height } : {}),
    summary: ok
      ? `Rendered ${url}${title ? ` ("${title}")` : ''} via headless Chromium${dims.width && dims.height ? ` (${dims.width}x${dims.height})` : ''}.`
      : selectorMatched === false
        ? `Page rendered, but selector "${checkSelector}" was not found in DOM.`
        : 'Headless Chromium did not produce a screenshot.',
    ...(!ok && selectorMatched === false ? { error: `Selector not found: ${checkSelector}` } : {}),
  };
}

async function runWithAside(
  asideBin: string,
  url: string,
  screenshotFile: string,
  keepFile: boolean,
  checkSelector: string | undefined,
  runExec: BrowserQaExec,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<BrowserQaResult> {
  const timeoutSec = Math.max(15, Math.min(90, Math.ceil(timeoutMs / 1000)));
  const selectorNote = checkSelector ? ` Verify whether selector "${checkSelector}" is present on the page.` : '';
  const prompt = `Open ${url}, confirm it renders without errors, take a screenshot and save it to ${screenshotFile}.${selectorNote} Reply concisely with the page title and render status.`;

  const { stdout } = await runExec(asideBin, ['--json', '--timeout', `${timeoutSec}s`, prompt], {
    timeout: timeoutMs + 5_000,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });

  let summary = stdout.trim().slice(0, 800);
  try {
    const parsed = JSON.parse(stdout) as { answer?: unknown; text?: unknown; outcome?: unknown };
    const text = typeof parsed.answer === 'string'
      ? parsed.answer
      : typeof parsed.text === 'string'
        ? parsed.text
        : undefined;
    if (text) summary = text.trim().slice(0, 800);
  } catch {
    /* plain text stdout */
  }

  let png: Buffer | undefined;
  try {
    png = await fs.readFile(screenshotFile);
  } catch {
    png = undefined;
  }
  const dims = png ? parsePngDimensions(png) : {};

  return {
    ok: true,
    engine: 'aside',
    url,
    ...(checkSelector ? { selector: checkSelector } : {}),
    ...(keepFile && png?.length ? { screenshotPath: screenshotFile } : {}),
    ...(png?.length ? { screenshotBase64: png.toString('base64'), mimeType: 'image/png' as const } : {}),
    ...(dims.width !== undefined ? { width: dims.width } : {}),
    ...(dims.height !== undefined ? { height: dims.height } : {}),
    summary: summary || `Verified ${url} via aside CLI.`,
  };
}

/**
 * Runs browser QA against an `http://` or `https://` URL using `aside` CLI (when available)
 * or headless Chrome/Chromium (`--headless=new --screenshot --dump-dom`) via safe `execFile`.
 */
export async function runBrowserQa(
  input: BrowserQaInput,
  opts: BrowserQaExecOpts = {},
): Promise<BrowserQaResult> {
  const checked = validateBrowserQaUrl(input.url);
  if (!checked.ok) {
    return { ok: false, engine: 'none', url: input.url, error: checked.error };
  }

  const status = detectBrowserEngines(opts);
  const requested = input.engine ?? 'auto';
  const useAside = requested === 'aside' || (requested === 'auto' && status.aside.installed);
  const useChromium = requested === 'chromium' || (requested === 'auto' && !status.aside.installed && status.chromium.installed);

  if (requested === 'aside' && !status.aside.installed) {
    return { ok: false, engine: 'none', url: checked.url, error: 'aside CLI is not installed on this host.' };
  }
  if (requested === 'chromium' && !status.chromium.installed) {
    return { ok: false, engine: 'none', url: checked.url, error: 'No Chromium or Chrome binary is installed on this host.' };
  }
  if (!useAside && !useChromium) {
    return {
      ok: false,
      engine: 'none',
      url: checked.url,
      error: 'No browser QA engine found (install `aside` CLI, Google Chrome, Chromium, or Playwright).',
    };
  }

  const waitMs = Math.max(0, Math.min(15_000, Math.round(input.waitMs ?? 1_500)));
  const timeoutMs = Math.max(5_000, Math.min(60_000, opts.timeoutMs ?? 25_000));
  const checkSelector = input.checkSelector?.trim() || undefined;
  const keepFile = Boolean(input.screenshotPath?.trim());
  const screenshotFile = keepFile
    ? path.resolve(input.screenshotPath!.trim())
    : path.join(os.tmpdir(), `ax-browser-qa-${randomBytes(8).toString('hex')}.png`);

  if (keepFile) {
    await fs.mkdir(path.dirname(screenshotFile), { recursive: true });
  }

  const runExec = opts.exec ?? defaultBrowserExec;
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, NO_COLOR: '1' };

  try {
    if (useAside && status.aside.path) {
      try {
        const res = await runWithAside(
          status.aside.path,
          checked.url,
          screenshotFile,
          keepFile,
          checkSelector,
          runExec,
          timeoutMs,
          env,
        );
        // If aside ran without saving the requested screenshot and headless Chromium is available,
        // supplement with deterministic headless Chromium capture in auto mode.
        if (requested === 'auto' && !res.screenshotBase64 && status.chromium.path) {
          return await runWithChromium(
            status.chromium.path,
            checked.url,
            screenshotFile,
            keepFile,
            waitMs,
            checkSelector,
            runExec,
            timeoutMs,
            env,
          );
        }
        return res;
      } catch (asideErr) {
        if (requested === 'auto' && status.chromium.path) {
          return await runWithChromium(
            status.chromium.path,
            checked.url,
            screenshotFile,
            keepFile,
            waitMs,
            checkSelector,
            runExec,
            timeoutMs,
            env,
          );
        }
        const msg = asideErr instanceof Error ? asideErr.message : String(asideErr);
        return { ok: false, engine: 'aside', url: checked.url, error: msg.slice(0, 300) };
      }
    }

    return await runWithChromium(
      status.chromium.path!,
      checked.url,
      screenshotFile,
      keepFile,
      waitMs,
      checkSelector,
      runExec,
      timeoutMs,
      env,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      engine: useAside ? 'aside' : 'chromium',
      url: checked.url,
      error: msg.slice(0, 300),
    };
  } finally {
    if (!keepFile) {
      await fs.unlink(screenshotFile).catch(() => undefined);
    }
  }
}
