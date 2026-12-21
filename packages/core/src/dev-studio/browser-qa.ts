/** Built-in Chromium Browser QA + `aside` CLI integration (`execFile` only, no shell interpolation). */
import { execFile as execFileCb } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { rec, trimStr } from './internal/json-store.js';
import { OWN_PORTS } from './preview.js';
import { parsePngDimensions } from './simulator.js';
import { findAsideDir } from './tools-rule.js';

const execFileAsync = promisify(execFileCb);

export type BrowserQaExec = (
  bin: string, args: readonly string[], opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const defaultBrowserExec: BrowserQaExec = async (bin, args, opts) => {
  const res = await execFileAsync(bin, [...args], { ...opts, encoding: 'utf8' });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

export interface BrowserQaStatus {
  available: boolean; preferredEngine: 'aside' | 'chromium' | 'none';
  aside: { installed: boolean; path?: string };
  chromium: { installed: boolean; path?: string; source?: 'system' | 'playwright' };
  playwrightInstalled: boolean;
}
export interface DetectBrowserEnginesOpts {
  pathEnv?: string; userHome?: string; asideBinEnv?: string; platform?: NodeJS.Platform;
  isExecutable?: (filePath: string) => boolean; readDir?: (dirPath: string) => string[];
}
export interface BrowserQaInput {
  url: string; screenshotPath?: string; waitMs?: number; checkSelector?: string; engine?: 'auto' | 'aside' | 'chromium';
}
export interface BrowserQaResult {
  ok: boolean; engine: 'aside' | 'chromium' | 'none'; url: string; title?: string; domLength?: number;
  selector?: string; selectorMatched?: boolean; screenshotPath?: string; screenshotBase64?: string;
  mimeType?: 'image/png'; width?: number; height?: number; summary?: string; error?: string;
}
export interface BrowserQaExecOpts extends DetectBrowserEnginesOpts {
  exec?: BrowserQaExec; timeoutMs?: number; env?: NodeJS.ProcessEnv; ownPorts?: ReadonlySet<number>; allowAside?: boolean;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_SELECTOR_LEN = 200;
const SAFE_CSS_SELECTOR_RE = /^[A-Za-z0-9_#.\- >+~:,[\]="'*^$|()]+$/;
const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'metadata']);

function isBlockedMetadataOrUnspecifiedIp(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) return true;
  return (
    host === '0.0.0.0' || /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)
    || host === '::' || /^0(?::0){1,7}$/.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)
    || /^::ffff:(?:169\.254\.\d{1,3}\.\d{1,3}|a9fe:[0-9a-f]{1,4}|0\.0\.0\.0|0:0)$/i.test(host)
  );
}

const bad = (error: string) => ({ ok: false as const, error });

export function validateCssSelector(rawSelector: string): { ok: true; selector: string } | { ok: false; error: string } {
  const clean = rawSelector.trim();
  if (!clean) return bad('CSS selector cannot be empty.');
  if (clean.length > MAX_SELECTOR_LEN) return bad(`CSS selector exceeds maximum length of ${MAX_SELECTOR_LEN} characters.`);
  if (CONTROL_CHAR_RE.test(clean) || !SAFE_CSS_SELECTOR_RE.test(clean)) return bad('CSS selector contains disallowed characters.');
  if (/\$\(|\b(?:http|https|javascript|file):/i.test(clean)) return bad('CSS selector contains disallowed sequence.');

  let brackets = 0;
  let parens = 0;
  let quote: '"' | "'" | null = null;
  for (const ch of clean) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") {
      if (brackets <= 0) return bad('Quotes in CSS selector are only allowed inside attribute brackets [...].');
      quote = ch;
    } else if (ch === '[') brackets++;
    else if (ch === ']') { if (--brackets < 0) return bad('Unbalanced brackets in CSS selector.'); }
    else if (ch === '(') parens++;
    else if (ch === ')') { if (--parens < 0) return bad('Unbalanced parentheses in CSS selector.'); }
  }
  if (quote || brackets !== 0 || parens !== 0) return bad('Unbalanced quotes, brackets, or parentheses in CSS selector.');
  return { ok: true, selector: clean };
}

export function validateBrowserQaUrl(
  rawUrl: string, opts: { ownPorts?: ReadonlySet<number> } = {},
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-') || CONTROL_CHAR_RE.test(trimmed)) return bad('Invalid URL format.');
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return bad('Malformed URL.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return bad(`Only http:// and https:// URLs are allowed (got ${parsed.protocol}).`);
  if (parsed.username || parsed.password) return bad('URLs with embedded credentials are not allowed.');
  if (!parsed.hostname) return bad('URL must include a hostname.');
  if (isBlockedMetadataOrUnspecifiedIp(parsed.hostname)) return bad(`Blocked host address: ${parsed.hostname}`);
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (Number.isInteger(port) && (opts.ownPorts ?? OWN_PORTS).has(port)) return bad(`Access to internal daemon port ${port} is blocked.`);
  return { ok: true, url: parsed.toString() };
}

const defaultIsExecutable = (p: string): boolean => {
  try { if (!fsSync.statSync(p).isFile()) return false; fsSync.accessSync(p, fsSync.constants.X_OK); return true; } catch { return false; }
};
const defaultReadDir = (d: string): string[] => { try { return fsSync.readdirSync(d); } catch { return []; } };

const MAC_CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const LINUX_CHROME_PATHS = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];

function findPlaywrightChromium(
  userHome: string, platform: NodeJS.Platform, isExec: (p: string) => boolean, readDir: (d: string) => string[],
): string | undefined {
  const root = platform === 'darwin' ? path.join(userHome, 'Library', 'Caches', 'ms-playwright') : path.join(userHome, '.cache', 'ms-playwright');
  const rels = platform === 'darwin'
    ? [
        ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
        ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
      ]
    : [['chrome-linux', 'chrome'], ['chrome-linux64', 'chrome'], ['chrome-headless-shell-linux64', 'chrome-headless-shell']];
  for (const dir of readDir(root).filter((n) => /^chromium(?:_headless_shell)?-\d+/i.test(n)).sort().reverse()) {
    const hit = rels.map((rel) => path.join(root, dir, ...rel)).find(isExec);
    if (hit) return hit;
  }
  return undefined;
}

const findOnPath = (bin: string, pathEnv: string | undefined, isExec: (p: string) => boolean): string | undefined =>
  (pathEnv ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, bin)).find(isExec);

export function detectBrowserEngines(opts: DetectBrowserEnginesOpts = {}): BrowserQaStatus {
  const userHome = opts.userHome ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const pathEnv = opts.pathEnv ?? process.env.PATH;
  const isExec = opts.isExecutable ?? defaultIsExecutable;
  const readDir = opts.readDir ?? defaultReadDir;
  const extraAsideDirs = [path.join(userHome, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(userHome, '.aside', 'bin')];

  let asidePath: string | undefined;
  if (opts.isExecutable) {
    const explicit = opts.asideBinEnv?.trim();
    asidePath = explicit && path.isAbsolute(explicit) && path.basename(explicit) === 'aside' && isExec(explicit)
      ? explicit
      : [...(pathEnv ?? '').split(path.delimiter).filter(Boolean), ...extraAsideDirs].map((d) => path.join(d, 'aside')).find(isExec);
  } else {
    const asideDir = findAsideDir(pathEnv, extraAsideDirs, opts.asideBinEnv);
    if (asideDir) asidePath = path.join(asideDir, 'aside');
  }

  const playwrightChromium = findPlaywrightChromium(userHome, platform, isExec, readDir);
  const playwrightInstalled = Boolean(findOnPath('playwright', pathEnv, isExec) || playwrightChromium);
  const systemChrome = (platform === 'darwin' ? MAC_CHROME_PATHS : LINUX_CHROME_PATHS).find(isExec)
    ?? ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'].map((b) => findOnPath(b, pathEnv, isExec)).find(Boolean);
  const chromiumPath = systemChrome ?? playwrightChromium;
  const chromiumSource: 'system' | 'playwright' | undefined = systemChrome ? 'system' : playwrightChromium ? 'playwright' : undefined;
  const preferredEngine: BrowserQaStatus['preferredEngine'] = asidePath ? 'aside' : chromiumPath ? 'chromium' : 'none';

  return {
    available: preferredEngine !== 'none',
    preferredEngine,
    aside: asidePath ? { installed: true, path: asidePath } : { installed: false },
    chromium: chromiumPath ? { installed: true, path: chromiumPath, ...(chromiumSource ? { source: chromiumSource } : {}) } : { installed: false },
    playwrightInstalled,
  };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const extractHtmlTitle = (html: string): string | undefined =>
  /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim() || undefined;

export function checkDomSelector(html: string, selector: string): boolean {
  const segments = selector.trim().split(/[\s>+~]+/).filter(Boolean);
  if (!segments.length) return true;
  return segments.every((seg) => {
    let matched = false;
    const check = (re: RegExp) => ((matched = true), re.test(html));
    const id = /#([A-Za-z0-9_-]+)/.exec(seg)?.[1];
    if (id && !check(new RegExp(`\\bid\\s*=\\s*(?:"${escapeRegExp(id)}"|'${escapeRegExp(id)}')`, 'i'))) return false;
    for (const m of seg.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      if (!check(new RegExp(`\\bclass\\s*=\\s*(?:"[^"]*\\b${escapeRegExp(m[1]!)}\\b[^"]*"|'[^']*\\b${escapeRegExp(m[1]!)}\\b[^']*')`, 'i'))) return false;
    }
    const attr = /\[([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/.exec(seg);
    if (attr) {
      const name = escapeRegExp(attr[1]!);
      const val = attr[2] ?? attr[3] ?? attr[4];
      const re = val !== undefined
        ? new RegExp(`\\b${name}\\s*=\\s*(?:"${escapeRegExp(val)}"|'${escapeRegExp(val)}'|${escapeRegExp(val)})`, 'i')
        : new RegExp(`\\b${name}(?:\\s*=|[\\s/>])`, 'i');
      if (!check(re)) return false;
    }
    const tag = /^([A-Za-z][A-Za-z0-9-]*)/.exec(seg)?.[1];
    if (tag && !check(new RegExp(`<${escapeRegExp(tag)}(?:[\\s/>])`, 'i'))) return false;
    return matched || html.includes(seg);
  });
}

interface QaRunCtx {
  url: string; screenshotFile: string; keepFile: boolean; waitMs: number;
  checkSelector?: string; runExec: BrowserQaExec; timeoutMs: number; env: NodeJS.ProcessEnv;
}

async function readScreenshotMeta(file: string, keepFile: boolean) {
  const png = await fs.readFile(file).catch(() => undefined);
  const dims = png ? parsePngDimensions(png) : {};
  return {
    png, dims,
    fields: {
      ...(keepFile && png?.length ? { screenshotPath: file } : {}),
      ...(png?.length ? { screenshotBase64: png.toString('base64'), mimeType: 'image/png' as const } : {}),
      ...(dims.width !== undefined ? { width: dims.width } : {}),
      ...(dims.height !== undefined ? { height: dims.height } : {}),
    },
  };
}

async function runWithChromium(chromeBin: string, ctx: QaRunCtx): Promise<BrowserQaResult> {
  const baseFlags = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--window-size=1280,800',
    ...(ctx.waitMs > 0 ? [`--virtual-time-budget=${ctx.waitMs}`] : []),
  ];
  await ctx.runExec(chromeBin, [...baseFlags, `--screenshot=${ctx.screenshotFile}`, ctx.url], { timeout: ctx.timeoutMs, maxBuffer: 4 * 1024 * 1024, env: ctx.env });
  const shot = await readScreenshotMeta(ctx.screenshotFile, ctx.keepFile);
  const domHtml = await ctx.runExec(chromeBin, [...baseFlags, '--dump-dom', ctx.url], { timeout: ctx.timeoutMs, maxBuffer: 8 * 1024 * 1024, env: ctx.env })
    .then((r) => r.stdout).catch(() => '');

  const title = domHtml ? extractHtmlTitle(domHtml) : undefined;
  const selectorMatched = ctx.checkSelector ? (domHtml ? checkDomSelector(domHtml, ctx.checkSelector) : false) : undefined;
  const ok = Boolean(shot.png?.length && selectorMatched !== false);
  return {
    ok, engine: 'chromium', url: ctx.url,
    ...(title ? { title } : {}), ...(domHtml ? { domLength: domHtml.length } : {}),
    ...(ctx.checkSelector ? { selector: ctx.checkSelector, selectorMatched } : {}),
    ...shot.fields,
    summary: ok
      ? `Rendered ${ctx.url}${title ? ` ("${title}")` : ''} via headless Chromium${shot.dims.width && shot.dims.height ? ` (${shot.dims.width}x${shot.dims.height})` : ''}.`
      : selectorMatched === false
        ? `Page rendered, but selector "${ctx.checkSelector}" was not found in DOM.`
        : 'Headless Chromium did not produce a screenshot.',
    ...(!ok && selectorMatched === false ? { error: `Selector not found: ${ctx.checkSelector}` } : {}),
  };
}

const ASIDE_RENDER_FAIL_RE = /\b(?:ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_TIMED_OUT|ERR_SSL_|failed to (?:load|open|navigate|render)|could not (?:load|open|connect|reach)|unable to (?:load|open|connect|reach)|navigation failed|page crashed|RENDER_OK\s*:\s*false)\b/i;
const ASIDE_SELECTOR_FALSE_RE = /\b(?:SELECTOR_MATCHED\s*:\s*false|selector[_\s-]+(?:was\s+)?not\s+found|selector\s+(?:did\s+not|didn't)\s+match|element\s+not\s+found|not\s+present\s+on\s+the\s+page|missing\s+from\s+(?:the\s+)?(?:page|dom))\b/i;
const ASIDE_SELECTOR_TRUE_RE = /\b(?:SELECTOR_MATCHED\s*:\s*true|selector\s+(?:is\s+)?(?:present|found|matched)|element\s+(?:is\s+)?(?:present|found|matched))\b/i;

async function runWithAside(asideBin: string, ctx: QaRunCtx): Promise<BrowserQaResult> {
  const timeoutSec = Math.max(15, Math.min(90, Math.ceil(ctx.timeoutMs / 1000)));
  const selectorNote = ctx.checkSelector
    ? ` Also check whether the literal CSS selector ${JSON.stringify(ctx.checkSelector)} matches any element in the DOM and include "SELECTOR_MATCHED: true" or "SELECTOR_MATCHED: false".`
    : '';
  const prompt = `Open ${ctx.url}, confirm it renders without errors, take a screenshot and save it to ${ctx.screenshotFile}.${selectorNote} Include "RENDER_OK: true" or "RENDER_OK: false" and reply concisely with the page title and render status.`;

  const { stdout } = await ctx.runExec(asideBin, ['--json', '--timeout', `${timeoutSec}s`, prompt], {
    timeout: ctx.timeoutMs + 5_000, maxBuffer: 4 * 1024 * 1024, env: ctx.env,
  });

  let summary = stdout.trim().slice(0, 800);
  let explicitOk: boolean | undefined;
  let explicitError: string | undefined;
  let selectorMatched: boolean | undefined;
  let title: string | undefined;
  try {
    const p = rec(JSON.parse(stdout));
    if (typeof p.ok === 'boolean') explicitOk = p.ok;
    if (/^(?:error|failed|fail)$/i.test(trimStr(p.status)) || /^(?:error|failed|fail|blocked)$/i.test(trimStr(p.outcome))) explicitOk = false;
    if (trimStr(p.error)) { explicitOk = false; explicitError = trimStr(p.error).slice(0, 300); }
    if (trimStr(p.title)) title = trimStr(p.title).slice(0, 200);
    if (typeof p.selectorMatched === 'boolean') selectorMatched = p.selectorMatched;
    else if (typeof p.selector_matched === 'boolean') selectorMatched = p.selector_matched;
    const text = typeof p.answer === 'string' ? p.answer : typeof p.text === 'string' ? p.text : '';
    if (text) summary = text.trim().slice(0, 800);
  } catch { /* plain text stdout */ }

  const shot = await readScreenshotMeta(ctx.screenshotFile, ctx.keepFile);
  if (ctx.checkSelector && selectorMatched === undefined) {
    if (ASIDE_SELECTOR_FALSE_RE.test(summary)) selectorMatched = false;
    else if (ASIDE_SELECTOR_TRUE_RE.test(summary)) selectorMatched = true;
  }
  const renderFailed = explicitOk === false || (explicitOk === undefined && ASIDE_RENDER_FAIL_RE.test(summary)) || (!summary && !shot.png?.length);
  const ok = !renderFailed && selectorMatched !== false;
  const error = !ok
    ? (explicitError ?? (selectorMatched === false ? `Selector not found: ${ctx.checkSelector}` : summary || 'aside browser QA reported a render failure.'))
    : undefined;

  return {
    ok, engine: 'aside', url: ctx.url, ...(title ? { title } : {}),
    ...(ctx.checkSelector ? { selector: ctx.checkSelector, ...(selectorMatched !== undefined ? { selectorMatched } : {}) } : {}),
    ...shot.fields,
    summary: summary || (ok ? `Verified ${ctx.url} via aside CLI.` : `Failed to verify ${ctx.url} via aside CLI.`),
    ...(error ? { error } : {}),
  };
}

export async function runBrowserQa(input: BrowserQaInput, opts: BrowserQaExecOpts = {}): Promise<BrowserQaResult> {
  const checked = validateBrowserQaUrl(input.url, opts.ownPorts ? { ownPorts: opts.ownPorts } : undefined);
  if (!checked.ok) return { ok: false, engine: 'none', url: input.url, error: checked.error };
  const fail = (error: string, engine: BrowserQaResult['engine'] = 'none'): BrowserQaResult => ({ ok: false, engine, url: checked.url, error });

  let checkSelector: string | undefined;
  if (input.checkSelector?.trim()) {
    const sel = validateCssSelector(input.checkSelector);
    if (!sel.ok) return fail(sel.error);
    checkSelector = sel.selector;
  }

  const allowAside = opts.allowAside !== false;
  const status = detectBrowserEngines(opts);
  const requested = input.engine ?? 'auto';
  if (requested === 'aside' && !allowAside) return fail('aside CLI is disabled for confined sessions.');
  const asideAvailable = allowAside && status.aside.installed;
  const useAside = requested === 'aside' || (requested === 'auto' && asideAvailable);
  const useChromium = requested === 'chromium' || (requested === 'auto' && !asideAvailable && status.chromium.installed);

  if (requested === 'aside' && !status.aside.installed) return fail('aside CLI is not installed on this host.');
  if (requested === 'chromium' && !status.chromium.installed) return fail('No Chromium or Chrome binary is installed on this host.');
  if (!useAside && !useChromium) return fail('No browser QA engine found (install `aside` CLI, Google Chrome, Chromium, or Playwright).');

  const keepFile = Boolean(input.screenshotPath?.trim());
  const screenshotFile = keepFile
    ? path.resolve(input.screenshotPath!.trim())
    : path.join(os.tmpdir(), `ax-browser-qa-${randomBytes(8).toString('hex')}.png`);
  if (keepFile) await fs.mkdir(path.dirname(screenshotFile), { recursive: true });

  const ctx: QaRunCtx = {
    url: checked.url, screenshotFile, keepFile, checkSelector,
    waitMs: Math.max(0, Math.min(15_000, Math.round(input.waitMs ?? 1_500))),
    timeoutMs: Math.max(5_000, Math.min(60_000, opts.timeoutMs ?? 25_000)),
    runExec: opts.exec ?? defaultBrowserExec,
    env: { ...process.env, ...opts.env, NO_COLOR: '1' },
  };
  try {
    if (useAside && status.aside.path) {
      try {
        const res = await runWithAside(status.aside.path, ctx);
        if (requested === 'auto' && !res.screenshotBase64 && status.chromium.path) return await runWithChromium(status.chromium.path, ctx);
        return res;
      } catch (asideErr) {
        if (requested === 'auto' && status.chromium.path) return await runWithChromium(status.chromium.path, ctx);
        return fail((asideErr instanceof Error ? asideErr.message : String(asideErr)).slice(0, 300), 'aside');
      }
    }
    return await runWithChromium(status.chromium.path!, ctx);
  } catch (err) {
    return fail((err instanceof Error ? err.message : String(err)).slice(0, 300), useAside ? 'aside' : 'chromium');
  } finally {
    if (!keepFile) await fs.unlink(screenshotFile).catch(() => undefined);
  }
}
