/**
 * Auto mode for live coding agents (Claude, Codex, Antigravity, API agents): one rule for which asks still need the owner.
 *
 * Routine work inside the workspace is allowed without a card; a card stays for:
 * - irreversible/destructive actions (rm -rf outside workspace, force push, force-delete branch, delete repo, drop DB)
 * - production (push/merge into default branch, production deploys, publishing, messages/mail, payments, workflow dispatch)
 * - touching secrets or credentials
 * - anything outside the session's workspace (and sudo / system changes)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeReadOnlyPython, trySandboxedReadOnlyPython, type ReadOnlyPythonOptions } from './policy-python.js';
import type { PermissionAsk } from './types.js';

export type ApprovalMode = 'auto' | 'ask';
export interface PolicyContext {
  cwd: string;
  extraDirs?: string[];
  branch?: string;
  home?: string;
  anywhere?: boolean;
  confined?: boolean;
  strictCwd?: boolean;
  ghUser?: string;
  prBase?: (sel: string | undefined, repo: string | undefined, cwd: string, ghUser?: string) => PrTarget | null;
  sandboxAvailable?: boolean;
  pythonBin?: string;
}
export type AutoVerdict =
  | { decision: 'allow'; sandboxedCommand?: string }
  | { decision: 'ask'; reason: string; sandboxUnavailable?: boolean };
export interface HereDoc { body: string; quoted: boolean }
export interface PrTarget { base: string; defaultBranch?: string }
export type ConfinedReasonCode = 'escape_or_file_url' | 'var_path' | 'dir_stack' | 'outside_cd' | 'outside_path';
export interface ConfinedReasonDetail { code: ConfinedReasonCode; reason: string }
export interface ShellWrapperWord { value: string; outerValue?: string; dynamic?: boolean }
export interface ShellRedir { op: string; target: string; outerTarget: string; dynamic: boolean }
export interface SkipShellWrappersResult {
  verbIdx: number; queryOnly: boolean; sawEnvWrapper: boolean; envSplitStrings: string[];
  envChdirs: { value: string; dynamic: boolean }[]; envChdirWordIndices: number[]; scriptWordIndices: number[]; opaque: boolean;
}
export interface NestedShellScriptEntry { script: string; kind: 'subshell' | 'eval' | 'cmdsub' }
export interface NestedShellSegment {
  raw: string; op: string | null; words: ShellWrapperWord[]; redirs: ShellRedir[]; verbIdx: number;
  queryOnly: boolean; sawEnvWrapper: boolean; hasCmdSub: boolean; scripts: NestedShellScriptEntry[];
  extraArgs: string[]; envChdirs: { value: string; dynamic: boolean }[]; envChdirWordIndices: number[];
  scriptWordIndices: number[]; opaque: boolean; inSubshell: boolean;
}
export interface ConfinedCwdTracker { curCwds: Set<string>; failCwds: Set<string>; doneCwds: Set<string>; listStartCwds: Set<string> }

const set = (s: string) => new Set(s.trim().split(/\s+/));
const SYSTEM_DIRS = ['/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/Library', '/private/var/db', '/cores', '/opt/homebrew/etc'];
const TOOL_DIRS = ['/opt/homebrew', '/usr/local', '/nix', '/dev', '/tmp', '/private/tmp'];
export const STRICT_EXEC_DIRS = ['/usr/bin', '/bin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin', '/nix'];
export const STRICT_CELLAR_BIN_RE = /^\/(?:opt\/homebrew|usr\/local)\/(?:Cellar\/[^/]+\/[^/]+(?:\/Frameworks\/[^/]+\.framework\/Versions\/[^/]+)?\/bin|(?:Cellar\/[^/]+\/[^/]+\/libexec\/)?lib\/node_modules\/(?:@[^/]+\/)?[^/]+\/bin)(?:\/|$)/;
const DEFAULT_BRANCHES = set('main master trunk production prod release');
const MAX_CONFINED_CWDS = 32;
export const MAX_NESTED_SHELL_DEPTH = 3;

export const SECRET_RE = new RegExp([
  String.raw`(^|[\s/'"=<(\x60;|&{,:*])\.env(?:rc)?(?!\.(example|sample|template|dist)\b)(\.[\w.-]+)?($|[\s'";|&><)\x60},:*])`,
  String.raw`\.(pem|key|p12|pfx|keystore|jks|mobileprovision|p8)\b`,
  String.raw`(^|[/\s'"=<(\x60;|&:*])(id_rsa|id_ed25519|id_ecdsa|id_dsa)\b`,
  String.raw`(^|[/\s'"~<=\x60(|;&{,:*])\.(ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc|git-credentials)\b`,
  String.raw`\b(credentials?|secrets?)\.(json|ya?ml|toml|txt|plist)\b`,
  String.raw`\bsecurity\s+(find|dump|export|add|delete)-(generic|internet)?-?password\b`,
  String.raw`\bsecurity\s+(find|dump|export)-(certificate|keychain|identity)\b`,
  String.raw`\b(gh|glab)\s+auth\s+(token|status\s+--show-token|refresh|login|logout)\b`,
  String.raw`\b(printenv|env)\s*($|[|>;&])`,
  String.raw`\bkeychain\b|(?:^|[\s/'"=._-])keychain(?:[\s/'"=._-]|$)`,
  String.raw`\b1password\b|\bop\s+(read|item|signin)\b`,
  String.raw`\.claude/\.credentials|\.codex/auth\.json|\.gemini/oauth|auth\.json\b`,
].join('|'), 'i');

export const SENSITIVE_ENV_RE = /^(?:AX_|DATABASE_URL$|PGPASSWORD$|REDIS_URL$|ANTHROPIC_|OPENAI_|DEEPSEEK_|MOONSHOT_|KIMI_|GEMINI_|AWS_)|(?:^|_)(?:TOKEN|API_?KEY|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN|WEBHOOK(?:_URL)?|AUTH)S?(?:$|_)/i;
const SYSTEM_CA_BUNDLE_PATH_BODY = String.raw`(?:(?:\/private)?\/etc\/ssl\/(?:cert\.pem|certs\/[A-Za-z0-9._-]+\.pem)|\/(?:opt\/homebrew|usr\/local)\/(?:etc\/(?:ca-certificates|openssl(?:@[0-9.]+)?)\/cert\.pem|Cellar\/ca-certificates\/[A-Za-z0-9._-]+\/share\/ca-certificates\/cacert\.pem))`;
export const SYSTEM_CA_BUNDLE_TOKEN_RE = new RegExp(`(^|[\\s'"=])${SYSTEM_CA_BUNDLE_PATH_BODY}(?=$|[\\s'"|;&>)])`, 'g');
export const SYSTEM_CA_BUNDLE_EXACT_RE = new RegExp(`^${SYSTEM_CA_BUNDLE_PATH_BODY}$`);
const stripPublicSystemCaPaths = (s: string) => s.replace(SYSTEM_CA_BUNDLE_TOKEN_RE, '$1');
export const isSecretPath = (p: string): boolean => SECRET_RE.test(stripPublicSystemCaPaths(p));

const OUTWARD_RE = new RegExp([
  String.raw`\b(npm|pnpm|yarn|bun)\s+publish\b`,
  String.raw`\b(cargo|gem|twine|poetry|flit)\s+(publish|push|upload)\b`,
  String.raw`\bdocker\s+(push|login)\b`,
  String.raw`\bvercel\b[^|;&]*(--prod\b|\bpromote\b|--target(=|\s+)['"]?production\b|--environment(=|\s+)['"]?production\b)`,
  String.raw`\bnetlify\b[^|;&]*(\bdeploy\b|--prod\b|\bpromote\b)`,
  String.raw`\b(fly|flyctl|railway|heroku|wrangler|firebase|amplify|serverless|sls|cdk|sam)\s+(deploy|publish|release)\b`,
  String.raw`\b(terraform|tofu|pulumi)\s+(apply|destroy|up)\b`,
  String.raw`\bkubectl\s+(apply|delete|rollout|scale|replace|patch|create)\b`,
  String.raw`\bhelm\s+(install|upgrade|uninstall|delete|rollback)\b`,
  String.raw`\b(eas)\s+(submit|update|build)\b`,
  String.raw`\bfastlane\b|\baltool\b|\bxcrun\s+notarytool\s+submit\b|\btransporter\b`,
  String.raw`\bgh\s+(release\s+create|repo\s+(create|edit|rename|archive)|secret|variable)\b`,
  String.raw`\bgh\s+api\b[^|;&]*(-X|--method)\s*(POST|PUT|PATCH|DELETE)\b`,
  String.raw`\bgh\s+api\b[^|;&]*\s(-[fF]|--field|--raw-field|--input)(\s|=|\S)`,
  String.raw`\bgh\s+(gist|release|repo)\s+(create|comment|edit|close|delete|reopen|review|lock|transfer)\b`,
  String.raw`\bgh\s+(issue|pr|label)\s+(delete|lock|transfer)\b`,
  String.raw`\bgh\s+pr\s+close\b[^|;&]*\s(-d|--delete-branch)\b`,
  String.raw`\b(sendmail|mailx?|mutt|msmtp)\b|\bosascript\b[^|;&]*\b(Messages|Mail|send)\b|\bstripe\b|\bpaypal\b`,
  String.raw`\b(ssh|scp|rsync|sftp)\b[^|;&]*@|\blaunchctl\s+(kickstart|bootstrap|bootout|load|unload|kill)\b`,
].join('|'), 'i');

const DB_DROP_RE = /\b(drop\s+(database|schema|table)|truncate\s+(table\s+)?\w|dropdb|db:drop|db:reset|migrate:fresh|flushall|flushdb)\b/i;
const DEVICE_POWER_RE = /(^|[;&|(\n]\s*)(?:xcrun\s+simctl|simctl)\s+(?:shutdown|boot)(?=[\s;&|)]|$)|(^|[;&|(\n]\s*)adb(?:\s+-[sdet](?:\s+[\w.:-]+)?)*\s+reboot(?=[\s;&|)]|$)/g;
const SYSTEM_RE = /(^|[;&|]\s*|\s)(sudo|doas|su)\s|\b(defaults\s+(write|delete)|scutil\s+--set|networksetup|pmset|csrutil|spctl|systemsetup|diskutil\s+(erase|partition|unmount)|mkfs|dd\s+if=|crontab\s+-[re]|chsh)\b|\b(shutdown|reboot|halt)\b|\b(brew|port)\s+(install|uninstall|remove|upgrade|untap)\b|\b(npm|pnpm|yarn)\s+(i|install|add|rm|remove|uninstall)\b[^|;&]*\s(-g|--global)\b|\bpip3?\s+install\b[^|;&]*--user\b/i;
const SUBST_RE = /(?:\$|[<>])\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g;
const isLocalHost = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost') || h.endsWith('.test');

function networkWrite(cmd: string): boolean {
  for (const seg of segments(cmd)) {
    if (!/^\s*(curl|wget|http|https|xh)\b/.test(seg)) continue;
    const writes = /\s-[A-Za-z]*[dFT]/.test(seg) || /\s(-d|--data[\w-]*|-F|--form[\w-]*|-T|--upload-file|--json|--post-data|--post-file|--body-data)(\s|=)|\s(-X|--request|--method)\s*(POST|PUT|PATCH|DELETE)\b|^\s*(http|https|xh)\s+(POST|PUT|PATCH|DELETE)\b/i.test(seg);
    if (!writes) continue;
    const hosts = [...seg.matchAll(/https?:\/\/([^/\s'":]+)/gi)].map((m) => m[1]!.toLowerCase());
    if (!hosts.length || hosts.some((h) => !isLocalHost(h))) return true;
  }
  return false;
}

export function segments(cmd: string): string[] {
  const out: string[] = [];
  let cur = '', quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      if (c === quote) quote = null;
      cur += c; continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
    if (c === '#' && (i === 0 || /[\s;&|]/.test(cmd[i - 1]!))) { while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++; continue; }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && cmd[i + 1] !== '>' && cmd[i - 1] !== '>')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function extractHeredocs(cmd: string): { text: string; docs: HereDoc[] } {
  const docs: HereDoc[] = [];
  if (/\(\(/.test(cmd)) return { text: cmd, docs };
  const pending: { delim: string; strip: boolean; n: number }[] = [];
  let out = '', quote: '"' | "'" | null = null, tick = false, depth = 0;
  for (let i = 0; i < cmd.length; ) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { out += c + cmd[i + 1]; i += 2; continue; }
      if (c === quote) quote = null;
      out += c; i++; continue;
    }
    if (c === '"' || c === "'") { quote = c; out += c; i++; continue; }
    if (c === '\\' && i + 1 < cmd.length) { out += c + cmd[i + 1]; i += 2; continue; }
    if (c === '`') tick = !tick; else if (c === '(') depth++; else if (c === ')') depth--;
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]!))) {
      const end = cmd.indexOf('\n', i);
      out += cmd.slice(i, end < 0 ? cmd.length : end);
      i = end < 0 ? cmd.length : end; continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && cmd[i - 1] !== '<') {
      if (tick || depth > 0) return { text: cmd, docs: [] };
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([\w.-]+))/.exec(cmd.slice(i));
      const delim = m?.[2] ?? m?.[3] ?? m?.[5] ?? '';
      if (m && /^[\w.-]+$/.test(delim) && !/^[^\s;&|<>)]/.test(cmd.slice(i + m[0].length))) {
        const n = docs.length;
        docs.push({ body: '', quoted: m[2] !== undefined || m[3] !== undefined || m[4] === '\\' });
        pending.push({ delim, strip: m[1] === '-', n });
        out += `<<${m[1]}__HD${n}__`; i += m[0].length; continue;
      }
    }
    if (c === '\n' && pending.length) {
      out += c; i++;
      for (const p of pending) {
        const lines: string[] = [];
        while (i < cmd.length) {
          const end = cmd.indexOf('\n', i);
          const line = cmd.slice(i, end < 0 ? cmd.length : end);
          i = end < 0 ? cmd.length : end + 1;
          if (!docs[p.n]!.quoted && line.endsWith('\\')) return { text: cmd, docs: [] };
          if ((p.strip ? line.replace(/^\t+/, '') : line) === p.delim) break;
          lines.push(line);
        }
        docs[p.n]!.body = lines.join('\n');
      }
      pending.length = 0; continue;
    }
    out += c; i++;
  }
  return { text: out, docs };
}

const HEREDOC_DATA_VERBS = set('cat tee wc grep egrep fgrep rg sort uniq head tail tr cut base64 pbcopy column nl true :');
const HEREDOC_RISKY_RE = /\b(?:subprocess|child_process|pty|ctypes|cffi|importlib|__import__|requests|urllib\d?|http\.client|httpx|aiohttp|socket|smtplib|ftplib|telnetlib|paramiko|webbrowser|XMLHttpRequest|WebSocket|expanduser|expandvars|homedir|getpass|keyring|chmod|chown|lchown|setxattr|symlink\w*|worker_threads|dgram|globalThis|Deno|Bun)\b|\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*|kill\w*|chdir|environ|getenv|setuid|chroot|startfile)\b|\bfrom\s+(?:os|shutil|pty|posix|nt|builtins)\s+import\b(?![^\n]*^)[^\n]*\b(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*|kill\w*|environ|getenv|chdir|rmtree|chown|chmod|\*)\b|\bimport\s+(?:os|shutil|posix|nt|builtins)\s+as\b|\b(?:getattr|__builtins__|globals|locals|vars|posix|_posixsubprocess|multiprocessing|create_subprocess_\w+)\b|\bnt\.\w+|\bPath\.home\b|\bprocess\.(?:env|chdir|kill|binding|dlopen|mainModule)\b|(?<![.\w$])(?:exec|eval|compile|fetch|system|popen|spawn|execSync|execFileSync|spawnSync|Function|import)\s*\(|\b(?:require\s*\(|from)\s*['"](?:node:)?(?:child_process|net|http|https|http2|dgram|tls|vm|worker_threads|cluster)['"]/;
const HEREDOC_DB_RE = /\b(?:sqlite3|psycopg\d?|pymysql|MySQLdb|mysql|sqlalchemy|asyncpg|pg|better-sqlite3|mongodb|pymongo|redis|prisma|knex|sequelize|duckdb)\b/i;

export function heredocCodeReason(raw: string, ctx: PolicyContext): string | null {
  const code = raw.replace(/\\\n/g, ' ').replace(/([\w)\]])\s*\.\s*(?=[A-Za-z_$])/g, '$1.');
  if (SYSTEM_RE.test(code) || OUTWARD_RE.test(code)) return '시스템 명령이나 배포를 실행할 수 있는 코드예요.';
  if (DB_DROP_RE.test(code) || HEREDOC_DB_RE.test(code)) return '데이터베이스에 바로 닿는 코드를 실행해요.';
  if (HEREDOC_RISKY_RE.test(code)) return '파일 고치기 말고 다른 일(프로그램 실행·네트워크·환경 변수)을 하는 코드를 바로 실행해요.';
  const long: string[] = [];
  const plain = code.replace(/'''([\s\S]*?)'''|"""([\s\S]*?)"""|`((?:[^`\\]|\\.)*)`/g, (_q, a, b, c) => {
    long.push(a ?? b ?? c ?? '');
    return `"" ${[...(c ?? '').matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' ')}`;
  });
  const lits = [...[...plain.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1] ?? m[2] ?? ''), ...long];
  let secretWord = false;
  const cands = lits.flatMap((rawLit) => {
    const lit = rawLit.replace(/\$\{[^}]*\}/g, '_');
    if (!lit.includes('\n')) return [lit];
    const lines = lit.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const l of lines) {
      const isCode = /[(){}\[\];=<>`]|&&|\|\|/.test(l);
      for (const x of l.split(/\s+/)) {
        if (!/[(){}\[\];=,<>`]/.test(x) && !(isCode && /^[A-Za-z_$][\w$]*\.(key|pem|p8|p12|pfx|jks|keystore)$/.test(x)) && SECRET_RE.test(x)) secretWord = true;
      }
    }
    return lines.filter((l) => !/\s/.test(l) || (l.includes('/') && !/[(){}\[\];=,<>`]/.test(l)));
  });
  if (secretWord) return '비밀 정보(키·토큰·인증 파일)에 닿는 코드예요.';
  for (const lit of cands) {
    if (!lit) continue;
    if (SECRET_RE.test(lit)) return '비밀 정보(키·토큰·인증 파일)에 닿는 코드예요.';
    const abs = lit.startsWith('/');
    if (!abs && !lit.startsWith('~') && !lit.startsWith('$HOME') && !lit.includes('/') && !/^[\w.-]+$/.test(lit)) continue;
    const top = path.normalize(lit).split('/')[1] ?? '';
    if (abs && top && !fs.existsSync(`/${top}`)) continue;
    if (!insideWorkspace(lit, ctx)) return '작업 폴더 밖의 파일을 다루는 코드예요.';
  }
  return null;
}

export function words(seg: string): string[] {
  const out: string[] = [];
  const part = /"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g;
  for (const m of seg.matchAll(/(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+))+/g)) {
    out.push([...m[0].matchAll(part)].map((x) => x[1] ?? x[2] ?? (x[3] ? x[3].replace(/\\(.)/g, '$1') : '')).join(''));
  }
  return out;
}

export const expandHome = (p: string, home: string) =>
  p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p.startsWith('${HOME}') ? path.join(home, p.slice(7)) : p.startsWith('$HOME') ? path.join(home, p.slice(5)) : p;

export const withinDir = (target: string, root: string) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

export function realOf(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...tail.reverse()); }
    catch { const up = path.dirname(cur); if (up === cur) return p; tail.push(path.basename(cur)); cur = up; }
  }
  return p;
}

export function insideWorkspace(p: string, ctx: PolicyContext, o: { place?: boolean } = {}): boolean {
  const home = ctx.home ?? os.homedir();
  const raw = expandHome(p.trim(), home);
  if (!raw) return true;
  const abs = path.resolve(ctx.cwd, raw);
  const stdio = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2'];
  const roots = ctx.strictCwd ? [ctx.cwd, ...(ctx.extraDirs ?? []), ...stdio] : [ctx.cwd, ...(ctx.extraDirs ?? []), os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', ...stdio];
  if (!ctx.anywhere) return roots.some((r) => withinDir(abs, path.resolve(r))) && roots.some((r) => withinDir(realOf(abs), realOf(path.resolve(r))));
  const glob = /[*?[]/.exec(abs);
  const target = glob ? path.join(path.dirname(abs.slice(0, glob.index + 1)), '_any_') : abs;
  const real = realOf(target);
  const isSys = (x: string) => SYSTEM_DIRS.some((d) => withinDir(x, d)) && !x.startsWith('/usr/local/');
  if (!o.place && SYSTEM_DIRS.some((d) => [target, real].some((x) => d.startsWith(`${x}/`)))) return false;
  if (glob && !o.place && SYSTEM_DIRS.some((d) => [path.dirname(target), realOf(path.dirname(target))].some((par) => path.dirname(d) === par))) return false;
  const homes = [home, realOf(home)];
  const isTop = (x: string) => x === '/' || path.dirname(x) === '/' || ['/Users', path.dirname(home)].some((u) => x === u || path.dirname(x) === u) || homes.some((h) => x === h || path.dirname(x) === h);
  return !isSys(target) && !isSys(real) && (!!o.place || (!isTop(target) && !isTop(real)));
}

const rootPlace = (p: string, ctx: PolicyContext) => {
  const home = ctx.home ?? os.homedir(), x = path.resolve(p);
  return [home, realOf(home), '/', '/Users', path.dirname(home)].includes(x) || [home, '/', '/Users'].includes(realOf(x));
};
const pathLike = (w: string) => !!w && !w.startsWith('-') && !/^[a-z]+:\/\//i.test(w) && (w.startsWith('/') || w.startsWith('~') || w.startsWith('$HOME') || w.startsWith('..') || w.includes('/'));

const WRITE_VERBS = set('rm rmdir mv cp ln chmod chown chgrp touch mkdir tee truncate unlink install rsync shred srm trash');
const DELETE_VERBS = set('rm rmdir shred unlink trash');
const INLINE_UNSAFE_RE = /\b(import|require|from|open|Path|pathlib|os|fs|sys|io|shutil|glob|process|child|globalThis|eval|exec|compile|__import__|Function|system|spawn|fetch|XMLHttpRequest|http|https|net|socket|Deno|Bun|File|Dir|write|mkdir|touch|unlink|remove|rename|chmod|chown|symlink|link|copy|move|IO|Kernel|`|%x|tell|application|do)\b|\$\(|`/;
const SHELLS = set('bash sh zsh dash ksh fish');
const INTERPRETERS = set('python python3 node perl ruby deno bun php osascript');
const RISKY_CODE_RE = /\b(rmtree|unlink|rmdir|remove|rmSync|rm\s*\(|writeFile|appendFile|write_text|write_bytes|open\s*\([^)]*['"][wa]|subprocess|child_process|exec(Sync|File)?\s*\(|spawn|system\s*\(|popen|requests\.(post|put|patch|delete)|fetch\s*\(|urllib|http\.request|https\.request|socket|do shell script|chmod|chown|rename)/i;

function pythonStdinOnly(code: string): string {
  const m = /^\s*import\s+(?:json|sys|re)(?:\s*,\s*(?:json|sys|re))*\s*(?:;|\n)/.exec(code);
  if (!m) return code;
  const rest = code.slice(m[0].length);
  return /__|\b(?:getattr|setattr|vars|globals|locals|breakpoint|help|input)\b/.test(rest) ? code : rest.replace(/\bsys\.(?:stdin|argv)\b/g, '_');
}

const GH_TOKEN_CALL = String.raw`\$\(\s*gh\s+auth\s+token(?:\s+--(?:user|hostname)(?:\s+|=)[\w.-]+)*\s*\)`;
const TOKEN_NAMES = String.raw`(?:GH_TOKEN|GITHUB_TOKEN)`;
const TOKEN_ENV_RE = new RegExp(String.raw`(^|[;&|(\n]\s*)((?:export\s+)?${TOKEN_NAMES}=)"?${GH_TOKEN_CALL}"?(?=[\s;&|)]|$)`, 'g');
const TOKEN_GIT_HELPER_RE = new RegExp(String.raw`\bgit\s+-c\s+credential\.helper=(?:''|"")?\s+-c\s+'credential\.helper=!f\(\)\s*\{\s*echo\s+"?username=[\w.-]+"?;\s*echo\s+"?password=${GH_TOKEN_CALL}"?;?\s*\};\s*f'\s+`, 'g');
const HELPER_MARK = 'git __gh_helper__ ';
const GH_SAFE_RE = /^gh\s+(?:pr\s+(?:list|view|diff|checks|status)|run\s+(?:list|view|watch)|issue\s+(?:list|view|status)|repo\s+(?:view|list)|api|workflow\s+(?:list|view)|release\s+(?:list|view)|label\s+list|search\s+(?:prs|issues|repos|code|commits)|status|cache\s+list)(?=\s|$)(?![^]*(?:--hostname|--web|--editor|--checkout|--browser|\s-[a-zA-Z]*[we]\b|\s-[a-zA-Z]*[XfF]|--method|--field|--raw-field|--input|:\/\/))/;
const GH_COLLAB_RE = /^gh\s+(?:pr\s+(?:create|comment|edit|review|ready|merge|close|reopen)|issue\s+(?:create|comment|edit|close|reopen)|run\s+(?:rerun|cancel))(?=\s|$)(?![^]*(?:--hostname|--web|--editor|--browser|--body-file|--admin|\s-[a-zA-Z]*[weF]\b|:\/\/))/;
const FILTER_RE = /^(?:(?:tail|head)(?:\s+(?:-n\s*\d+|-c\s*\d+|-\d+|\d+|-[fqv]))*|wc(?:\s+-[lwcm]+)?|grep(?:\s+-[EiFvnocwxh]+)*\s+[\w.:/=,@#%+-]+)$/;
const HELPER_GIT_RE = /^git __gh_helper__ (?:fetch(?:\s+(?:-q|-v|--quiet|--verbose|--prune|-p|--tags|--no-tags|--no-recurse-submodules))*\s+origin(?:\s+[\w.\/:+][\w.\/:+-]*)*|push(?:\s+(?:-q|-u|-v|--quiet|--verbose|--set-upstream|--tags|--no-recurse-submodules))*\s+(?:origin|https:\/\/github\.com\/[\w.\/-]+)(?:\s+[\w.\/:+][\w.\/:+-]*)*|ls-remote(?:\s+(?:-q|--quiet|--heads|--tags|--refs))*\s+(?:origin|https:\/\/github\.com\/[\w.\/-]+)(?:\s+[\w.\/*][\w.\/*-]*)*)(?:\s+(?:2>&1|[12]?>\s*\/dev\/null))*$/;
const GITHUB_HTTPS_RE = /^https:\/\/github\.com\/[\w.\/-]+$/;
const TEXT_ARG_RE = /(\s(?:--title|--body|--jq|--json|--template|--subject|--message|-[tbqm]))(?:\s+|=)("(?:[^"$`\\!\n]|\\")*"|'[^'\n]*')/g;
const TOKEN_LEAK_RE = /\bset\s+(-[a-zA-Z]*x|-o\s+xtrace)|\b(bash|sh|zsh)\s+-[a-zA-Z]*x|BASH_XTRACEFD|\b(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GH_HOST)\b(?!=x\b)|\b(export|declare|typeset)\s+-[a-zA-Z]*p\b|\bset\s*($|[|>;&])|\b(printenv|env|compgen|getenv|environ)\b|process\.env|ENV\[|\/proc\/|\bps\s/;
const LEAD_VERBS = set('cat head tail grep egrep fgrep rg wc ls jq sort cut tr diff stat file pwd true');
const ghEnvHostOk = (env: NodeJS.ProcessEnv = process.env) => !(env.GH_HOST && env.GH_HOST !== 'github.com') && !(env.GH_REPO && !/^[\w.-]+\/[\w.-]+$/.test(env.GH_REPO));
const configRow = (l: string) => { const k = l.indexOf(' '); return k < 0 ? [l.toLowerCase(), ''] as const : [l.slice(0, k).toLowerCase(), l.slice(k + 1).trim()] as const; };
const ghSetupGitHelper = (k: string, v: string) => /^credential\.https:\/\/(gist\.)?github\.com\.helper$/.test(k) && (v === '' || /^!(\/[\w.\/-]+\/)?gh auth git-credential$/.test(v));

function gitConfigRows(cwd: string, pattern: string, home?: string): (readonly [string, string])[] | null {
  try {
    return execFileSync('git', ['-C', cwd, 'config', '--get-regexp', pattern], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      env: home ? { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') } : process.env,
    }).split('\n').map((l) => l.trim()).filter(Boolean).map(configRow);
  } catch { return null; }
}

export function ghHostIsGitHub(cwd: string, home?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!ghEnvHostOk(env)) return false;
  const rows = gitConfigRows(cwd, String.raw`^(remote\..*\.(url|pushurl)|url\..*\.(insteadof|pushinsteadof))$`, home);
  return !!rows?.length && !rows.some(([k]) => k.startsWith('url.')) && rows.every(([, v]) => /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.\/-]+$/.test(v));
}

export function originIsGitHub(cwd: string, home?: string): boolean {
  const rows = gitConfigRows(cwd, String.raw`^(remote\.origin\.(url|pushurl)|url\..*\.(insteadof|pushinsteadof)|credential\..+\.helper|submodule\..+|push\.recursesubmodules)$`, home);
  if (!rows || rows.some(([k, v]) => k.startsWith('url.') || (k.startsWith('credential.') && !ghSetupGitHelper(k, v)) || k.startsWith('submodule.') || k === 'push.recursesubmodules') || fs.existsSync(path.join(cwd, '.gitmodules'))) return false;
  const urls = rows.filter(([k]) => k === 'remote.origin.url' || k === 'remote.origin.pushurl').map(([, v]) => v.replace(/\.git$/, ''));
  return urls.length > 0 && urls.every((u) => GITHUB_HTTPS_RE.test(u));
}

function ghRepoArgsPlain(cmd: string): boolean {
  const ws = cmd.split(/\s+/);
  if (ws.some((w) => /^[\w-]+(\.[\w-]+)+\/[^/]+\/|localhost|ghe\.com|ghe\.io/i.test(w))) return false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    if (!/^(-R|--repo|-[a-zA-Z]*R)/.test(w)) continue;
    const val = w === '-R' || w === '--repo' ? ws[++i] : /^--repo=(.*)$/.exec(w)?.[1];
    if (!val || !/^[\w.-]+\/[\w.-]+$/.test(val)) return false;
  }
  return true;
}

function defaultPrBase(sel: string | undefined, repo: string | undefined, cwd: string, ghUser?: string): PrTarget | null {
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.GH_REPO; delete env.GH_HOST;
    if (ghUser) env.GH_TOKEN = execFileSync('gh', ['auth', 'token', '--user', ghUser], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const run = (a: string[]) => execFileSync('gh', a, { cwd, env, encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [base, url] = run(['pr', 'view', ...(sel ? [sel] : []), ...(repo ? ['--repo', repo] : []), '--json', 'baseRefName,url', '-q', '.baseRefName + " " + .url']).split(' ');
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(url ?? '');
    if (!base || !/^[\w./-]+$/.test(base) || !m) return null;
    const def = run(['repo', 'view', m[1]!, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']);
    return /^[\w./-]+$/.test(def) ? { base, defaultBranch: def } : null;
  } catch { return null; }
}

export function prMergeReason(args: string[], ctx: PolicyContext, branchMoved = false): string | null {
  let sel: string | undefined, repo: string | undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === '-R' || a === '--repo') { repo = args[++k] ?? ''; continue; }
    if (a.startsWith('--repo=')) { repo = a.slice(7); continue; }
    if (/^(--squash|--merge|--rebase|-s|-m|-r|--delete-branch|-d|--auto)$/.test(a)) continue;
    if (a.startsWith('-')) return '병합 옵션을 확인해야 해요.';
    if (sel !== undefined) return '어느 PR을 병합하는지 확인이 필요해요.';
    sel = a;
  }
  if ((sel !== undefined && !/^\d{1,7}$/.test(sel)) || (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) || (!sel && branchMoved)) return '어느 PR을 병합하는지 확인이 필요해요.';
  const t = (ctx.prBase ?? defaultPrBase)(sel, repo, ctx.cwd, ctx.ghUser);
  if (!t) return '어느 브랜치로 병합하는지 확인하지 못했어요.';
  return DEFAULT_BRANCHES.has(t.base) || t.base === t.defaultBranch ? `운영 배포예요 (${t.base}로 병합).` : null;
}

export const workflowRunReason = (_args: string[]): string | null => '워크플로를 직접 실행해요 (어디에 배포하는지 확인이 필요해요).';

export function withoutTokenHandoff(text: string, ctx: PolicyContext): string {
  const uses = [...text.matchAll(TOKEN_ENV_RE), ...text.matchAll(TOKEN_GIT_HELPER_RE), ...text.matchAll(/\bgit\s+-C\s+[\w.\/@+-]+\s+-c\s+credential\.helper=/g)];
  let leadLen = 0;
  if (uses.length) {
    const first = Math.min(...uses.map((m) => m.index! + (m[1]?.length ?? 0)));
    let q: string | null = null;
    const cuts: number[] = [];
    for (let i = 0; i < first; i++) {
      const c = text[i]!;
      if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
      if (c === '\\') { i++; continue; }
      if (c === '"' || c === "'" || c === '`') { q = c; continue; }
      if ('$()<>\n'.includes(c)) { cuts.length = 0; break; }
      if (c === ';') cuts.push(i + 1);
      else if (c === '&' && text[i + 1] === '&') { cuts.push(i + 2); i++; }
    }
    for (const cut of cuts.reverse()) {
      if (segments(text.slice(0, cut)).every((seg) => /^sleep\s+\d+(?:\.\d+)?[smh]?$/.test(seg) || (() => { const w = words(seg); return LEAD_VERBS.has(w[0] ?? '') && readOnlyCommand(w[0]!, w.slice(1)); })())) {
        leadLen = cut + (/^\s*/.exec(text.slice(cut))?.[0].length ?? 0);
        break;
      }
    }
  }
  const lead = text.slice(0, leadLen);
  const body = text.slice(leadLen).replace(/^git\s+-C\s+([\w.\/@+-]+)\s+(?=-c\s+credential\.helper=)/, 'cd $1 && git ');
  const bodyUses = [...body.matchAll(TOKEN_ENV_RE), ...body.matchAll(TOKEN_GIT_HELPER_RE)];
  let cut = body.length;
  if (bodyUses.length && !bodyUses.some((m) => /export/.test(m[0]))) {
    let q: string | null = null, depth = 0;
    for (let i = Math.max(...bodyUses.map((m) => m.index! + m[0].length)); i < body.length; i++) {
      const c = body[i]!;
      if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
      if (c === '\\') { i++; continue; }
      if (c === '"' || c === "'" || c === '`') { q = c; continue; }
      if (c === '(') depth++; else if (c === ')') depth--;
      else if (depth === 0 && (c === ';' || c === '\n' || (c === '&' && body[i + 1] === '&') || (c === '|' && body[i + 1] === '|'))) { cut = i; break; }
    }
  }
  const head = body.slice(0, cut);
  if (TOKEN_LEAK_RE.test(body.slice(cut)) || /\bgh\s+auth\b/.test(body.slice(cut))) return text;
  const r = handoffCore(head, ctx);
  return r === head ? text : lead + r + body.slice(cut);
}

function handoffCore(text: string, ctx: PolicyContext): string {
  const out = text.replace(TOKEN_ENV_RE, '$1$2x').replace(TOKEN_GIT_HELPER_RE, HELPER_MARK);
  if (out === text || TOKEN_LEAK_RE.test(out) || /\bgh\s+auth\b/.test(out)) return text;
  const plain = out.replace(TEXT_ARG_RE, '$1 Q').replace(/(\bgrep(?:\s+-[EiFvnocwxh]+)*\s+)("[^"$`\\!\n]*"|'[^'\n]*')/g, '$1Q');
  if (/["'`$\\(){}*?[\]~!]/.test(plain) || /&/.test(plain.replace(/&&|[0-9]?>&[0-9]/g, ''))) return text;
  let cwd = ctx.cwd, exported = false, used = false, between = false, allAnd = true;
  const parts = plain.split(/(&&|\|\||[;|\n])/);
  const expRe = new RegExp(String.raw`^export\s+${TOKEN_NAMES}=x$`), inlRe = new RegExp(String.raw`^${TOKEN_NAMES}=x\s+(?=\S)`);
  for (let pi = 0; pi < parts.length; pi += 2) {
    if (pi > 0 && parts[pi - 1] !== '&&') allAnd = false;
    const seg = parts[pi]!.trim();
    if (!seg) continue;
    const cd = /^cd\s+([\w.\/@+-]+)$/.exec(seg);
    if (cd) { if (!allAnd || parts[pi + 1] !== '&&') return text; cwd = path.resolve(cwd, cd[1]!); continue; }
    const here: PolicyContext = { ...ctx, cwd };
    if (expRe.test(seg)) { exported = true; used = true; continue; }
    const inline = inlRe.test(seg);
    const cmd = seg.replace(inlRe, '').replace(/^timeout\s+\d+[smhd]?\s+(?=gh\s)/, '');
    if (!exported && !inline && !cmd.startsWith(HELPER_MARK.trim())) {
      if (!used || /=/.test(cmd.split(/\s/)[0] ?? '') || /^(export|declare|typeset|readonly|local)\b/.test(cmd)) return text;
      between = true; continue;
    }
    if (between || /=/.test(cmd.split(/\s/)[0] ?? '')) return text;
    used = true;
    if (cmd.startsWith(HELPER_MARK.trim())) { if (!HELPER_GIT_RE.test(cmd) || !originIsGitHub(here.cwd, here.home)) return text; continue; }
    if ((GH_SAFE_RE.test(cmd) || GH_COLLAB_RE.test(cmd)) && ghRepoArgsPlain(cmd)) {
      const hostFree = /^gh\s+(api|search|status)(?=\s|$)/.test(cmd) || /(^|\s)(-R|--repo)(\s|=)/.test(cmd);
      if (hostFree ? !ghEnvHostOk() : !ghHostIsGitHub(here.cwd, here.home)) return text;
      continue;
    }
    if (!FILTER_RE.test(cmd)) return text;
  }
  return out.replaceAll(HELPER_MARK, 'git ');
}

const CMD_TEXT_RULES: readonly [(t: string) => boolean, string][] = [
  [(t) => SECRET_RE.test(stripPublicSystemCaPaths(t)) || hasBareEnvOrPrintenvVerb(t), '비밀 정보(키·토큰·인증 파일)에 닿는 명령이에요.'],
  [(t) => DB_DROP_RE.test(t), '데이터베이스를 지우는 명령이에요.'],
  [(t) => SYSTEM_RE.test(t.replace(DEVICE_POWER_RE, '$1$2device-power')), '이 컴퓨터의 시스템 설정이나 전역 설치를 바꾸는 명령이에요.'],
  [(t) => OUTWARD_RE.test(t), '배포·게시·전송처럼 밖으로 나가는 명령이에요.'],
  [networkWrite, '외부 서버로 데이터를 보내는 요청이에요.'],
];

export function commandReason(cmd: string, ctx: PolicyContext, depth = 0): string | null {
  const user = depth === 0 ? /\bgh\s+auth\s+token\b[^)]*?--user(?:\s+|=)([\w.-]+)/.exec(cmd)?.[1] : undefined;
  if (user && !ctx.ghUser) ctx = { ...ctx, ghUser: user };
  const start = ctx;
  const { text: bare, docs } = extractHeredocs(cmd.trim());
  const text = depth === 0 ? withoutTokenHandoff(bare, ctx) : bare;
  if (!text) return null;
  if (depth > 4) return '여러 겹으로 감싼 명령이라 내용을 확인해야 해요.';
  for (const m of text.matchAll(SUBST_RE)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (inner) { const r = commandReason(inner, ctx, depth + 1); if (r) return r; }
  }
  for (const [test, reason] of CMD_TEXT_RULES) if (test(text)) return reason;

  let branchMoved = false, here: PolicyContext = ctx, outside = !!ctx.anywhere && rootPlace(ctx.cwd, ctx);
  const checked = new Set<number>();

  for (const seg of segments(text)) {
    if (here !== start) {
      for (const m of seg.matchAll(SUBST_RE)) {
        const inner = (m[1] ?? m[2] ?? '').trim();
        if (inner) { const r = commandReason(inner, here, depth + 1); if (r) return r; }
      }
    }
    const unquoted = seg.replace(/(>\|?\s*)?('[^']*'|"(?:[^"\\]|\\.)*")/g, (q, r, _x, at: number) => (r || (at > 0 && !/\s/.test(seg[at - 1]!)) ? q : "''"));
    for (const m of unquoted.matchAll(/(?:(?:^|[^<>&\d])\d?|&)>>?\|?\s*([^\s;&|]+)/g)) {
      const dest = m[1]!.replace(/^["']|["']$/g, '');
      if (!dest.startsWith('&') && ((outside && dest !== '/dev/null') || dest.includes('$') || !insideWorkspace(dest, here))) {
        return '작업 폴더 밖의 파일에 쓰는 명령이에요.';
      }
    }

    let w = words(seg.replace(/\d*<<-?__HD\d+__/g, ' '));
    while (w.length && /^(if|then|else|elif|while|until|do|!|\{|\(|time)$/.test(w[0]!)) w = w.slice(1);
    if (w.length && /^\(/.test(w[0]!)) w = [w[0]!.slice(1), ...w.slice(1)].filter(Boolean);
    if (!w.length || /^(fi|done|esac|\}|\)|;;|for|case|select|function)$/.test(w[0]!) || /^\w+\(\)$/.test(w[0]!)) continue;

    // Reuse shared `skipShellWrappers` (also handling `xargs`/`ionice`/`chronic` via `EXTRA_POLICY_WRAPPERS`)
    const wrap = skipShellWrappers(w.map((value) => ({ value })));
    for (const ch of wrap.envChdirs) {
      if (!ch.value || ch.value.includes('$') || !insideWorkspace(ch.value, here, { place: true })) return '작업 폴더 밖에서 실행하는 명령이에요.';
      here = { ...here, cwd: path.resolve(here.cwd, expandHome(ch.value, here.home ?? os.homedir())), extraDirs: [here.cwd, ...(here.extraDirs ?? [])] };
      if (here.anywhere && rootPlace(here.cwd, here)) outside = true;
    }
    let i = wrap.verbIdx;
    while (i < w.length && /^(xargs|ionice|chronic)$/.test(w[i]!)) {
      i++;
      while (i < w.length && w[i]!.startsWith('-')) i += /^-[ILP]$/.test(w[i]!) ? 2 : 1;
    }
    const assigned = w.slice(0, i).some((x) => /^\w+=/.test(x));
    const verb = (w[i] ?? '').replace(/^.*\//, '');
    if (/^(sudo|doas|su|pkexec|runas)$/.test(verb)) return '관리자 권한으로 실행하는 명령이에요.';
    const args = w.slice(i + 1);
    const curCtx = here;

    for (const hm of seg.matchAll(/<<-?__HD(\d+)__/g)) {
      checked.add(Number(hm[1]));
      const doc = docs[Number(hm[1])];
      const to = new RegExp(String.raw`<<-?__HD${hm[1]}__[^\n]*?(?<!\|)\|(?!\|)([^\n;&]*(?:\|(?!\|)[^\n;&]*)*)`).exec(text.replace(/\\\n/g, ' '));
      const consumers = to ? to[1]!.split('|').map((c) => (words(c)[0] ?? '?').replace(/^.*\//, '') || '?') : [];
      const piped = /[<>]\(/.test(seg) || (to && /[<>]\(/.test(to[1]!)) ? '?' : to ? (consumers.find((c) => !HEREDOC_DATA_VERBS.has(c)) ?? consumers[0] ?? '?') : undefined;
      const r = doc ? heredocReason(doc, verb, args, curCtx, depth, piped) : null;
      if (r) return r;
      if (doc) {
        const outs = [...seg.matchAll(/>>?\|?\s*([^\s;&|<>]+)/g)].map((m) => m[1]!).concat(verb === 'tee' ? args.filter((a) => !a.startsWith('-')) : []);
        const rest = text.slice(text.indexOf(hm[0]) + hm[0].length);
        const written = outs.map((o) => path.basename(o.replace(/["']/g, ''))).filter((b) => b && !/^(null|stdout|stderr)$/.test(b));
        if (written.length && (written.some((b) => rest.includes(b)) || /(^|[\s;&|(])(bash|sh|zsh|dash|ksh|fish|source|\.|exec|eval|python\d*(\.\d+)?|node|perl|ruby|php|osascript|make)(\s|$)|(^|[\s;&|(])\.?\.?\/[^\s]*/.test(rest))) {
          const r2 = commandReason(doc.body, curCtx, depth + 1);
          if (r2) return r2;
        }
      }
    }

    if (outside && verb !== 'cd' && verb !== 'pushd') {
      if (assigned || /\$\(|`|[<>]\(/.test(seg) || !readOnlyCommand(verb, args)) return '작업 폴더 밖으로 이동해서 실행하는 명령이에요.';
      continue;
    }
    if (verb === 'sed' && args.some((x) => /^-[a-zA-Z]*f/.test(x) || x.startsWith('--file'))) return '내용을 볼 수 없는 sed 스크립트 파일을 실행해요.';
    if (/^(curl|wget|http|https|xh)$/.test(verb) && networkWrite([verb, ...args.map((a) => (/\s/.test(a) ? `'${a}'` : a))].join(' '))) return '외부 서버로 데이터를 보내는 요청이에요.';
    if (SHELLS.has(verb)) {
      const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      if (ci >= 0) { const r = commandReason(args[ci + 1] ?? '', curCtx, depth + 1); if (r) return r; continue; }
      const script = args.find((a) => !a.startsWith('-'));
      if (script && !insideWorkspace(script, curCtx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (verb === 'eval' || verb === 'source' || verb === '.') {
      if (verb === 'eval') { const r = commandReason(args.join(' '), curCtx, depth + 1); if (r) return r; }
      else if (args[0] && !insideWorkspace(args[0], curCtx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (INTERPRETERS.has(verb.replace(/\d+(\.\d+)*$/, '')) || INTERPRETERS.has(verb)) {
      const ci = args.findIndex((a) => /^(-[cep]|--eval|--print)$/.test(a));
      if (ci >= 0) {
        const code = args[ci + 1] ?? '';
        if (RISKY_CODE_RE.test(code) || INLINE_UNSAFE_RE.test(/^python/.test(verb) ? pythonStdinOnly(code) : code)) return '파일을 지우거나 바꾸거나 밖으로 보낼 수 있는 코드를 바로 실행해요.';
        continue;
      }
      const script = args.find((a) => !a.startsWith('-'));
      if (script && pathLike(script) && !insideWorkspace(script, curCtx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (verb === 'cd' || verb === 'pushd' || verb === 'popd') {
      const dest = args.find((a) => !a.startsWith('-') || a === '-');
      if (verb === 'popd' || !dest || dest === '-' || dest.includes('$') || dest.includes('`')) return '작업 폴더 밖으로 이동해서 실행하는 명령이에요.';
      const to = path.resolve(curCtx.cwd, expandHome(dest, curCtx.home ?? os.homedir()));
      if (outside || !insideWorkspace(dest, curCtx, { place: true }) || (curCtx.anywhere && rootPlace(to, curCtx))) outside = true;
      here = { ...curCtx, cwd: to, extraDirs: [curCtx.cwd, ...(curCtx.extraDirs ?? [])] };
      branchMoved = true; continue;
    }
    if (verb === 'git') {
      const r = gitReason(args, curCtx, branchMoved);
      if (r) return r;
      if (/^(checkout|switch|co|rebase|worktree)$/.test(args.find((a) => !a.startsWith('-')) ?? '')) branchMoved = true;
      continue;
    }
    if (verb === 'gh') {
      if (args[0] === 'repo' && args[1] === 'delete') return '저장소를 지우는 명령이에요.';
      if (args[0] === 'workflow' && args[1] === 'run') return workflowRunReason(args.slice(2));
      if (args[0] === 'pr' && args[1] === 'merge') {
        const others = segments(text).map((x) => x.trim()).filter((x) => x && !/^cd\s+[\w./@+-]+$/.test(x) && !new RegExp(String.raw`^export\s+${TOKEN_NAMES}=x$`).test(x));
        if (others.length !== 1 || /[|;&\n]/.test(text.replace(/&&/g, ' '))) return '병합은 다른 명령 없이 따로 실행해야 확인할 수 있어요.';
        if (/\b(GH_REPO|GH_HOST|GH_CONFIG_DIR|GH_ENTERPRISE_TOKEN|GITHUB_REPOSITORY)\b/.test(text) || process.env.GH_REPO || process.env.GH_HOST) return '병합 대상을 바꾸는 환경 변수가 있어요.';
        if (w.slice(0, i).some((x) => /^\w+=/.test(x) && !/^(GH_TOKEN|GITHUB_TOKEN)=x$/.test(x))) return '병합 대상을 바꾸는 환경 변수가 붙어 있어요.';
        const r = prMergeReason(args.slice(2), curCtx, branchMoved);
        if (r) return r;
        continue;
      }
    }
    if (verb === 'find' && args.some((a) => a === '-delete' || /^-(exec|execdir|ok|okdir)$/.test(a))) {
      const roots: string[] = [];
      let j = 0;
      for (; j < args.length; j++) {
        const x = args[j]!;
        if (x === '-f') { if (args[++j]) roots.push(args[j]!); continue; }
        if (x === '-D') { j++; continue; }
        if (/^-([HLPEXdsx]+|O\d*)$/.test(x)) continue;
        break;
      }
      const rest = args.slice(j);
      const first = rest.findIndex((a) => a.startsWith('-') || a === '(' || a === '\\(' || a === '!');
      roots.push(...(first < 0 ? rest : rest.slice(0, first)));
      if (!roots.length) roots.push('.');
      if (roots.some((p) => p.includes('$') || p.includes('`') || !insideWorkspace(p, curCtx))) return '작업 폴더 밖의 파일을 지우거나 바꾸는 명령이에요.';
      for (let k = 0; k < args.length; k++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(args[k]!)) continue;
        const end = args.findIndex((a, idx2) => idx2 > k && (a === ';' || a === '\\;' || a === '+'));
        const r = commandReason(args.slice(k + 1, end < 0 ? undefined : end).map((a) => (a === '{}' ? 'FILE' : /\s/.test(a) ? `'${a}'` : a)).join(' '), curCtx, depth + 1);
        if (r) return r;
      }
      continue;
    }
    if (WRITE_VERBS.has(verb)) {
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.some((t) => t.includes('$') || t.includes('`'))) return '대상 경로를 변수로 정해서 어디를 바꾸는지 알 수 없어요.';
      if (verb === 'rm' && targets.some((t) => /^(?:\/\*?|~\/?\*?|\*|\.{1,2}|\$HOME)$/.test(t))) return '폴더 전체를 지우는 명령이에요.';
      if (targets.some((t) => !insideWorkspace(t, curCtx))) return DELETE_VERBS.has(verb) ? '작업 폴더 밖의 파일을 지우는 명령이에요.' : '작업 폴더 밖의 파일을 바꾸는 명령이에요.';
      continue;
    }
    const outsideArg = args.some((a, idx) => {
      const v = /^-[A-Za-z]+([/~].*)$/.exec(a)?.[1] ?? (a.includes('=') ? a.slice(a.indexOf('=') + 1) : a);
      if (SYSTEM_CA_BUNDLE_EXACT_RE.test(v) && (a.startsWith('--cacert=') || a.startsWith('--capath=') || (idx > 0 && /^--ca(cert|path)$/.test(args[idx - 1]!)))) return false;
      return pathLike(v) && !insideWorkspace(v, curCtx);
    });
    if (outsideArg) {
      const ro = READ_VERBS.has(verb)
        && !(verb === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place') || /(^|;)\s*w\s/.test(a)))
        && !(verb === 'sort' && args.some((a) => a === '-o' || a.startsWith('--output')))
        && !(verb === 'find' && args.some((a) => /^-(fprint|fprint0|fprintf|fls|ok|okdir|execdir)$/.test(a)));
      if (!ro) return '작업 폴더 밖의 파일을 다룰 수 있는 명령이에요.';
    }
  }
  for (const [n, doc] of docs.entries()) if (!checked.has(n)) { const r = commandReason(doc.body, ctx, depth + 1); if (r) return r; }
  return null;
}

function heredocReason(doc: HereDoc, verb: string, args: string[], ctx: PolicyContext, depth: number, piped?: string): string | null {
  const isInterp = INTERPRETERS.has(verb.replace(/\d+(\.\d+)*$/, '')) || INTERPRETERS.has(verb);
  if (piped && !HEREDOC_DATA_VERBS.has(piped) && isInterp) return '코드의 출력을 다른 프로그램이 실행할 수 있어요.';
  if (!doc.quoted && /\$\(|`/.test(doc.body)) return '내용 안에서 실행되는 명령(`$(…)`)이 있어요.';
  if (isInterp) {
    const own: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (/^(\d*|&)(>>?|<)\|?$/.test(args[i]!)) { i++; continue; }
      if (!/^(\d*|&)(>>?|<)/.test(args[i]!)) own.push(args[i]!);
    }
    if (!stdinProgram(own) && !own.some((a) => /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a) || a === '--interactive')) return null;
    return /^(python\d*(\.\d+)*|node)$/.test(verb) ? heredocCodeReason(doc.body, ctx) : '파일을 지우거나 바꾸거나 밖으로 보낼 수 있는 코드를 바로 실행해요.';
  }
  const message = (verb === 'git' && args[0] === 'commit' && args.some((a) => a === '-F' || a === '--file=-' || /^-[a-zA-Z]*F$/.test(a)))
    || (verb === 'gh' && /^(pr|issue)$/.test(args[0] ?? '') && /^(create|comment|edit|review)$/.test(args[1] ?? '') && args.some((a) => a === '--body-file' || a === '-F' || a === '--body-file=-'));
  return (HEREDOC_DATA_VERBS.has(verb) || message) && (!piped || HEREDOC_DATA_VERBS.has(piped)) ? null : commandReason(doc.body, ctx, depth + 1);
}

const STDIN_PATH_RE = /^\/(dev\/(stdin|fd\/\d+)|proc\/self\/fd\/\d+)$/;
function stdinProgram(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-' || STDIN_PATH_RE.test(a)) return true;
    if (/^(-[cep]|--eval|--print)$/.test(a) || /^--(eval|print)=/.test(a)) return false;
    if (a === '--') return args[i + 1] === undefined || args[i + 1] === '-' || STDIN_PATH_RE.test(args[i + 1]!);
    if (!a.startsWith('-')) return false;
    if (/^(-[WXQrC]|--(?:require|import|input-type|conditions|loader|experimental-loader|env-file|title))$/.test(a)) { i++; continue; }
    if (!/^-[bBdEhiIOqsSuvx]+$|^--(version|help|no-warnings|trace-warnings|enable-source-maps|experimental-[\w-]+|no-deprecation|throw-deprecation|pending-deprecation|preserve-symlinks)$/.test(a)) return true;
  }
  return true;
}

const READ_VERBS = set('ls cat head tail less more grep egrep fgrep rg ag wc file stat diff cmp du df tree jq sort uniq cut tr readlink realpath basename dirname which type echo printf test [ md5 md5sum shasum sha256sum otool nm strings xxd hexdump od mdls sed column nl fd find');
const LOOK_VERBS = set('ls cat head tail grep egrep fgrep rg ag wc file stat diff cmp du df jq sort cut tr readlink realpath basename dirname which type echo printf test [ md5 md5sum shasum sha256sum mdls sed nl find pwd true :');
const READ_ONLY_DENY_RULES: Readonly<Record<string, (a: string) => boolean>> = {
  sed: (a) => /^-[a-zA-Z]*[if]/.test(a) || a.startsWith('--in-place') || a.startsWith('--file') || /(^|[\d$/;{}!,\s])\s*[wWe](\s|$|;|})/.test(a),
  sort: (a) => /^-[a-zA-Z]*o/.test(a) || a.startsWith('--output') || a.startsWith('--compress-program'),
  rg: (a) => a.startsWith('--pre') || a.startsWith('--hostname-bin'),
  find: (a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a),
};
export function readOnlyCommand(verb: string, args: string[]): boolean {
  if (verb === 'git' || !LOOK_VERBS.has(verb)) return false;
  const deny = READ_ONLY_DENY_RULES[verb];
  return !deny || !args.some(deny);
}

const GIT_DANGEROUS_CFG_RE = /^(remote\.|push\.|branch\.|url\.|alias\.|core\.(hooksPath|sshCommand|gitProxy)|credential\.)/i;
const GIT_LOCAL_CFG_RE = /^(remote\.|push\.|branch\.|url\.|alias\.|core\.(hooksPath|sshCommand|gitProxy|fsmonitor|editor|pager)|credential\.|include)/i;

function gitReason(args: string[], ctx: PolicyContext, branchMoved0 = false): string | null {
  let branchMoved = branchMoved0, i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if ((a === '-C' || a === '--git-dir' || a === '--work-tree') && args[i + 1]) {
      if (args[i + 1]!.includes('$') || !insideWorkspace(args[i + 1]!, ctx)) return '작업 폴더 밖의 저장소를 다루는 명령이에요.';
      branchMoved = true; i += 2; continue;
    }
    if (a === '-c') { if (GIT_DANGEROUS_CFG_RE.test(args[i + 1] ?? '')) return '푸시 대상이나 원격 설정을 바꿔서 실행하는 git 명령이에요.'; i += 2; continue; }
    if (/^-C./.test(a) || /^--(git-dir|work-tree)=/.test(a)) {
      const dir = a.startsWith('-C') ? a.slice(2) : a.split('=')[1] ?? '';
      if (dir.includes('$') || !insideWorkspace(dir, ctx)) return '작업 폴더 밖의 저장소를 다루는 명령이에요.';
      branchMoved = true;
    }
    i++;
  }
  const sub = args[i] ?? '', rest = args.slice(i + 1);
  if (sub === 'push') {
    if (rest.some((a) => /^(-[a-zA-Z]*f|--force(?:-(?:with-lease|if-includes))?|--mirror)$/.test(a) || a.startsWith('--force-with-lease='))) return '강제 푸시(force push)는 되돌리기 어려워요.';
    if (rest.some((a) => a === '-d' || a === '--delete' || a === '--prune' || /^:[^/]/.test(a))) return '원격 브랜치를 지우는 푸시예요.';
    let repoOpt = false;
    const pos: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k]!;
      if (/^(--repo|-o|--push-option|--receive-pack|--exec)$/.test(a)) { if (a === '--repo') repoOpt = true; k++; continue; }
      if (a.startsWith('--repo=')) { repoOpt = true; continue; }
      if (!a.startsWith('-')) pos.push(a);
    }
    if (pos.some((r) => r.startsWith('+'))) return '강제 푸시(force push)는 되돌리기 어려워요.';
    const specs = repoOpt ? pos : pos.slice(1);
    if (specs.some((r) => r === ':' || r.includes('*'))) return '여러 브랜치를 한꺼번에 푸시할 수 있는 지정이에요.';
    const targetsDefault = specs.some((r) => {
      const dst = (r.includes(':') ? r.split(':').pop()! : r).replace(/^\+/, '').replace(/^refs\/heads\//, '');
      return r.startsWith('+') || DEFAULT_BRANCHES.has(dst) || ((dst === 'HEAD' || dst === '@') && (branchMoved || !ctx.branch || DEFAULT_BRANCHES.has(ctx.branch)));
    });
    if (targetsDefault) return branchMoved ? '어느 브랜치로 푸시하는지 확인이 필요해요.' : '기본 브랜치(main)로 바로 푸시해요.';
    if (!specs.length && (branchMoved || !ctx.branch || DEFAULT_BRANCHES.has(ctx.branch))) return ctx.branch && !branchMoved ? '기본 브랜치(main)로 바로 푸시해요.' : '어느 브랜치로 푸시하는지 확인이 필요해요.';
    return rest.includes('--all') || rest.includes('--tags') ? '모든 브랜치나 태그를 한꺼번에 푸시해요.' : null;
  }
  const rules: readonly [boolean, string][] = [
    [sub === 'branch' && rest.some((a) => /^(-[a-zA-Z]*[dD]|--delete)$/.test(a)) && rest.some((a) => /^(-[a-zA-Z]*[Df]|--force)$/.test(a)), '브랜치를 강제로 지우는 명령이에요.'],
    [sub === 'tag' && rest.some((a) => a === '-d' || a === '--delete'), '태그를 지우는 명령이에요.'],
    [sub === 'remote' && /^(remove|rm|set-url)$/.test(rest[0] ?? ''), '원격 저장소 설정을 바꾸는 명령이에요.'],
    [sub === 'config' && rest.some((a) => a === '--global' || a === '--system'), '전역 git 설정을 바꾸는 명령이에요.'],
    [sub === 'config' && !rest.some((a) => /^(--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--get-urlmatch)$/.test(a)) && GIT_LOCAL_CFG_RE.test(rest.find((a) => !a.startsWith('-')) ?? ''), '푸시 대상이나 실행 동작을 바꾸는 git 설정이에요.'],
    [sub === 'filter-branch' || sub === 'filter-repo', '저장소 기록 전체를 다시 쓰는 명령이에요.'],
    [sub === 'update-ref' && rest.includes('-d'), 'git 참조를 지우는 명령이에요.'],
    [sub === 'worktree' && /^(remove|prune)$/.test(rest[0] ?? '') && rest.slice(1).some((a) => pathLike(a) && !insideWorkspace(a, ctx)), '다른 작업 폴더를 지우는 명령이에요.'],
  ];
  return rules.find(([hit]) => hit)?.[1] ?? null;
}

const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'notebook_path', 'notebookPath', 'target_file', 'targetFile', 'TargetFile', 'AbsolutePath', 'DirectoryPath'];
export function jsonPaths(detail?: string): string[] | null {
  if (!detail?.trimStart().startsWith('{')) return null;
  let j: unknown;
  try { j = JSON.parse(detail); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const found = PATH_KEYS.filter((k) => k in o);
  if (!found.length) return null;
  return found.some((k) => typeof o[k] !== 'string' || !(o[k] as string).trim()) ? ['/'] : found.map((k) => (o[k] as string).trim());
}

export function askPaths(ask: PermissionAsk): string[] {
  const named = ask.paths ?? jsonPaths(ask.detail);
  const out: string[] = [];
  for (const c of [ask.title, ...(named ? [] : ask.detail ? ask.detail.split('\n').slice(0, 3) : [])]) {
    for (const w of words(c)) {
      const cleaned = w.replace(/^(path|file|위치|file_path|notebook_path)[:=]/i, '').replace(/[,):]+$/, '').replace(/^\(/, '');
      if (cleaned && !/^[a-z]+:\/\//i.test(cleaned) && (cleaned.startsWith('/') || cleaned.startsWith('~') || cleaned.startsWith('$HOME') || cleaned.startsWith('./') || cleaned.startsWith('../') || cleaned === '..' || (cleaned.includes('/') && !cleaned.includes(' ')) || /^[\w.@-]+\.[A-Za-z0-9]{1,8}$/.test(cleaned))) out.push(cleaned);
    }
  }
  return named ? [...out, ...named] : out;
}

export const CONFINED_SHELL_KEYWORDS = set('if then else elif do while until !');
const CONFINED_CD_WRAPPERS = set('builtin command time');
export const NESTED_SHELL_CMD_WRAPPERS = set('env command nohup time nice timeout exec builtin stdbuf caffeinate arch');
const WRAPPER_LONG_VAL: Readonly<Record<string, ReadonlySet<string>>> = { env: set('--unset --chdir'), nice: set('--adjustment'), timeout: set('--signal --kill-after') };
const WRAPPER_SHORT_VAL: Readonly<Record<string, ReadonlySet<string>>> = { env: set('u P C'), nice: set('n'), timeout: set('s k'), stdbuf: set('i o e'), exec: set('a'), caffeinate: set('t w') };
const NESTED_SHELL_VERBS = set('sh bash zsh dash ksh mksh ash fish csh tcsh');
const stripGroup = (s: string) => s.replace(/^[({]+/, '').replace(/[)}]+$/, '');

export function skipShellWrappers(wordsIn: readonly ShellWrapperWord[], unclosed = false): SkipShellWrappersResult {
  const envSplitStrings: string[] = [], envChdirs: { value: string; dynamic: boolean }[] = [];
  const envChdirWordIndices: number[] = [], scriptWordIndices: number[] = [];
  let opaque = false, sawEnvWrapper = false, idx = 0;
  const pushSplit = (baseStr: string, dyn: boolean, rest: readonly ShellWrapperWord[], fromIdx: number) => {
    if (dyn || unclosed || rest.some((r) => r.dynamic)) { opaque = true; return; }
    for (let k = fromIdx; k < wordsIn.length; k++) scriptWordIndices.push(k);
    const combined = rest.length ? `${baseStr} ${rest.map((r) => `'${r.value.replace(/'/g, "'\\''")}'`).join(' ')}` : baseStr;
    if (combined.trim()) envSplitStrings.push(combined);
  };
  while (idx < wordsIn.length) {
    const cleaned = stripGroup(wordsIn[idx]!.value);
    if (!cleaned || CONFINED_SHELL_KEYWORDS.has(cleaned) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) { idx++; continue; }
    const base = path.basename(cleaned);
    if (!NESTED_SHELL_CMD_WRAPPERS.has(base)) break;
    if (base === 'env') sawEnvWrapper = true;
    idx++;
    let consumedRest = false;
    while (idx < wordsIn.length) {
      const opt = wordsIn[idx]!, val = opt.value;
      if (val === '--') { idx++; break; }
      if (val === '-') { if (base === 'env') { idx++; continue; } break; }
      if (!val.startsWith('-')) break;
      if (base === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(val)) {
        return { verbIdx: wordsIn.length, queryOnly: true, sawEnvWrapper, envSplitStrings, envChdirs, envChdirWordIndices, scriptWordIndices, opaque };
      }
      if (base === 'arch') { idx += /^-(arch|e|d|u)$/.test(val) && idx + 1 < wordsIn.length ? 2 : 1; continue; }
      if (val.startsWith('--')) {
        if (base === 'env' && (val === '--split-string' || val.startsWith('--split-string='))) {
          if (val.startsWith('--split-string=')) pushSplit(val.slice(15), Boolean(opt.dynamic), wordsIn.slice(idx + 1), idx);
          else if (!wordsIn[idx + 1]) opaque = true;
          else pushSplit(wordsIn[idx + 1]!.value, Boolean(wordsIn[idx + 1]!.dynamic), wordsIn.slice(idx + 2), idx + 1);
          idx = wordsIn.length; consumedRest = true; break;
        }
        if (base === 'env' && (val === '--chdir' || val.startsWith('--chdir='))) {
          if (val.startsWith('--chdir=')) { envChdirs.push({ value: val.slice(8), dynamic: Boolean(opt.dynamic) }); envChdirWordIndices.push(idx++); }
          else { const n = wordsIn[idx + 1]; if (n) { envChdirs.push({ value: n.value, dynamic: Boolean(n.dynamic) }); envChdirWordIndices.push(idx + 1); } idx += n ? 2 : 1; }
          continue;
        }
        idx += WRAPPER_LONG_VAL[base]?.has(val) && idx + 1 < wordsIn.length ? 2 : 1; continue;
      }
      if (/^-[A-Za-z]/.test(val)) {
        let handled = false;
        for (let j = 1; j < val.length; j++) {
          const ch = val[j]!;
          if (base === 'env' && ch === 'S') {
            const restStr = val.slice(j + 1);
            if (restStr) pushSplit(restStr, Boolean(opt.dynamic), wordsIn.slice(idx + 1), idx);
            else if (!wordsIn[idx + 1]) opaque = true;
            else pushSplit(wordsIn[idx + 1]!.value, Boolean(wordsIn[idx + 1]!.dynamic), wordsIn.slice(idx + 2), idx + 1);
            idx = wordsIn.length; consumedRest = true; handled = true; break;
          }
          if (WRAPPER_SHORT_VAL[base]?.has(ch)) {
            const attached = val.slice(j + 1);
            if (attached) { if (base === 'env' && ch === 'C') { envChdirs.push({ value: attached, dynamic: Boolean(opt.dynamic) }); envChdirWordIndices.push(idx); } idx++; }
            else { const n = wordsIn[idx + 1]; if (base === 'env' && ch === 'C' && n) { envChdirs.push({ value: n.value, dynamic: Boolean(n.dynamic) }); envChdirWordIndices.push(idx + 1); } idx += n ? 2 : 1; }
            handled = true; break;
          }
        }
        if (consumedRest) break;
        if (!handled) idx++; continue;
      }
      idx++;
    }
    if (consumedRest) break;
    if (base === 'timeout' && idx < wordsIn.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(wordsIn[idx]!.value)) idx++;
  }
  return { verbIdx: idx, queryOnly: false, sawEnvWrapper, envSplitStrings, envChdirs, envChdirWordIndices, scriptWordIndices, opaque };
}

export function splitConfinedShellOps(text: string): { seg: string; op: string | null }[] {
  const out: { seg: string; op: string | null }[] = [];
  const re = /&&|\|\||(?<!>)\|&|;|(?<!>)\||(?<![<>])&(?![>&])|\n/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) { out.push({ seg: text.slice(last, m.index), op: m[0]! }); last = m.index + m[0]!.length; }
  out.push({ seg: text.slice(last), op: null });
  return out;
}

export function tokenizeConfinedSegmentWords(seg: string): string[] {
  const padded = seg.replace(/(?:(?:(?<![^\s;|&()])\d+)?&?>\||(?:(?<![^\s;|&()])\d+|&)?>>|(?:(?<![^\s;|&()])\d+)?[<>]&|(?:(?<![^\s;|&()])\d+)?<>|(?:(?<![^\s;|&()])\d+)?<<<|(?:(?<![^\s;|&()])\d+)?<<-?|(?:(?<![^\s;|&()])\d+|&)?>|(?:(?<![^\s;|&()])\d+)?<)/g, ' $& ');
  const raw = padded.trim().split(/\s+/).filter(Boolean);
  const redirOpRe = /^(?:\d*&?>\||(?:\d+|&)?>>|\d*[<>]&|\d*<>|\d*<<<|\d*<<-?|(?:\d+|&)?>|\d*<)$/;
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (redirOpRe.test(raw[i]!)) { i++; continue; }
    const cleaned = stripGroup(raw[i]!);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function parseConfinedCdTarget(ws: readonly string[]): { kind: 'none' } | { kind: 'invalid' } | { kind: 'target'; target: string; negated: boolean } {
  let i = 0, negated = false, hasCdpath = false;
  while (i < ws.length) {
    const w = ws[i]!;
    if (CONFINED_SHELL_KEYWORDS.has(w)) { if (w === '!') negated = !negated; i++; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { if (w.startsWith('CDPATH=')) hasCdpath = true; i++; continue; }
    if (CONFINED_CD_WRAPPERS.has(w)) {
      i++;
      while (i < ws.length && ws[i]!.startsWith('-') && ws[i] !== '-') {
        const opt = ws[i++]!;
        if (opt === '--') break;
        if (w === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(opt)) return { kind: 'none' };
      }
      continue;
    }
    break;
  }
  if (ws[i] !== 'cd') return { kind: 'none' };
  if (hasCdpath) return { kind: 'invalid' };
  for (i++; i < ws.length; i++) {
    const a = ws[i]!;
    if (a === '--') { i++; break; }
    if (a === '-') return { kind: 'invalid' };
    if (/^-[LPe@]+$/.test(a)) continue;
    if (a.startsWith('-')) return { kind: 'invalid' };
    break;
  }
  if (ws.length > i + 1) return { kind: 'invalid' };
  const target = ws[i] ?? '~';
  return target === '-' ? { kind: 'invalid' } : { kind: 'target', target, negated };
}

export const parseConfinedCdFromSegment = (seg: string) => parseConfinedCdTarget(tokenizeConfinedSegmentWords(seg));

interface ParsedWord { value: string; outerValue: string; dynamic: boolean; isRedir?: boolean }

export function parseShellSegmentsWithNested(cmd: string): NestedShellSegment[] {
  const rawSegs: { raw: string; op: string | null; words: ParsedWord[]; cmdSubs: string[]; unclosed: boolean; inSubshell: boolean }[] = [];
  let quote: "'" | '"' | null = null, cur = '', curOuter = '', active = false, dyn = false;
  let segWords: ParsedWord[] = [], segCmdSubs: string[] = [], segStart = 0, unclosed = false, parenDepth = 0, segInSub = false;
  const resetWord = () => { cur = ''; curOuter = ''; active = false; dyn = false; };
  const flushWord = () => { if (active) { segWords.push({ value: cur, outerValue: curOuter, dynamic: dyn }); resetWord(); } };
  const pushRedir = (op: string) => segWords.push({ value: op, outerValue: op, dynamic: false, isRedir: true });
  const flushSeg = (endIdx: number, op: string | null, nextStart: number) => {
    flushWord();
    rawSegs.push({ raw: cmd.slice(segStart, endIdx), op, words: segWords, cmdSubs: segCmdSubs, unclosed, inSubshell: segInSub || parenDepth > 0 });
    segWords = []; segCmdSubs = []; unclosed = false; segInSub = parenDepth > 0; segStart = nextStart;
  };
  const consumeSub = (i: number, inDq: boolean): number => {
    if (cmd[i] === '`') {
      let inner = '', endIdx = cmd.length - 1, unc = true;
      for (let j = i + 1; j < cmd.length; j++) {
        const c = cmd[j]!;
        if (c === '\\' && j + 1 < cmd.length) { const n = cmd[++j]!; inner += (n === '$' || n === '`' || n === '\\' || (inDq && n === '"')) ? n : `\\${n}`; continue; }
        if (c === '`') { endIdx = j; unc = false; break; }
        inner += c;
      }
      segCmdSubs.push(inner); if (unc) unclosed = true;
      dyn = true; active = true; cur += cmd.slice(i, endIdx + 1); curOuter += ' ';
      return endIdx;
    }
    let depth = 1, q: "'" | '"' | null = null, dropped = false, endIdx = cmd.length - 1, unc = true;
    const startsDouble = cmd[i + 2] === '(';
    for (let j = i + 2; j < cmd.length; j++) {
      const c = cmd[j]!;
      if (q === "'") { if (c === "'") q = null; continue; }
      if (q === '"') { if (c === '\\' && j + 1 < cmd.length) j++; else if (c === '"') q = null; continue; }
      if (c === '\\' && j + 1 < cmd.length) { j++; continue; }
      if (c === "'" || c === '"') { q = c; continue; }
      if (c === '#' && (j === i + 2 || /[\s;&|(\n]/.test(cmd[j - 1]!))) { while (j + 1 < cmd.length && cmd[j + 1] !== '\n') j++; continue; }
      if (c === '(') depth++;
      else if (c === ')') {
        if (--depth === 0) { endIdx = j; unc = false; break; }
        if (depth === 1 && startsDouble && cmd[j + 1] !== ')') dropped = true;
      }
    }
    const inner = cmd.slice(i + 2, unc ? cmd.length : endIdx);
    const isArith = !unc && cmd[i] === '$' && startsDouble && !dropped && cmd[endIdx - 1] === ')' && !/\$\(|`/.test(inner);
    dyn = true; active = true;
    if (isArith) { const span = cmd.slice(i, endIdx + 1); cur += span; curOuter += span; return endIdx; }
    segCmdSubs.push(inner); if (unc) unclosed = true;
    cur += cmd.slice(i, endIdx + 1); curOuter += ' ';
    return endIdx;
  };
  const isDollarExp = (n?: string) => Boolean(n && /[A-Za-z0-9_@*{(]/.test(n));

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") { if (ch === "'") quote = null; else { cur += ch; curOuter += ch; active = true; } continue; }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const nxt = cmd[++i]!;
        if (nxt === '\r' && cmd[i + 1] === '\n') { i++; continue; }
        if (nxt !== '\n') { const s = '"\\$`'.includes(nxt) ? nxt : `\\${nxt}`; cur += s; curOuter += s; }
        active = true; continue;
      }
      if (ch === '"') { quote = null; continue; }
      if ((ch === '$' && cmd[i + 1] === '(') || ch === '`') { i = consumeSub(i, true); continue; }
      if (ch === '$' && isDollarExp(cmd[i + 1])) dyn = true;
      cur += ch; curOuter += ch; active = true; continue;
    }
    if (ch === '$' && cmd[i + 1] === "'") {
      dyn = true; active = true;
      let j = i + 2, closed = false;
      for (; j < cmd.length; j++) { if (cmd[j] === '\\' && j + 1 < cmd.length) j++; else if (cmd[j] === "'") { closed = true; break; } }
      if (!closed) unclosed = true;
      const span = cmd.slice(i, closed ? j + 1 : cmd.length);
      cur += span; curOuter += span; i = closed ? j : cmd.length - 1; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; active = true; continue; }
    if (ch === '\\' && i + 1 < cmd.length) {
      const nxt = cmd[++i]!;
      if (nxt === '\r' && cmd[i + 1] === '\n') { i++; continue; }
      if (nxt !== '\n') { cur += nxt; curOuter += nxt; active = true; }
      continue;
    }
    if ((ch === '$' && cmd[i + 1] === '(') || ch === '`' || ((ch === '<' || ch === '>') && cmd[i + 1] === '(')) { i = consumeSub(i, false); continue; }
    if (ch === '#' && !active) { while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++; continue; }
    if (ch === '\n' || ch === ';') { flushSeg(i, ch, i + 1); continue; }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|') || (ch === '|' && cmd[i + 1] === '&' && cmd[i - 1] !== '>')) { flushSeg(i, cmd.slice(i, i + 2), i + 2); i++; continue; }
    if (ch === '|' && cmd[i - 1] !== '>') { flushSeg(i, '|', i + 1); continue; }
    if (ch === '&' && cmd[i + 1] === '>') { flushWord(); const len = cmd[i + 2] === '>' || cmd[i + 2] === '|' ? 3 : 2; pushRedir(cmd.slice(i, i + len)); i += len - 1; continue; }
    if (ch === '&' && cmd[i - 1] !== '<' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>' && cmd[i + 1] !== '&') { flushSeg(i, '&', i + 1); continue; }
    if (ch === '>' || ch === '<') {
      if (active && /^\d+$/.test(cur)) resetWord(); else flushWord();
      const op = cmd[i + 1] === '&' ? `${ch}&` : ch === '>' && (cmd[i + 1] === '>' || cmd[i + 1] === '|') ? cmd.slice(i, i + 2)
        : ch === '<' && cmd[i + 1] === '<' ? (cmd[i + 2] === '<' || cmd[i + 2] === '-' ? cmd.slice(i, i + 3) : '<<') : ch === '<' && cmd[i + 1] === '>' ? '<>' : ch;
      pushRedir(op); i += op.length - 1; continue;
    }
    if (ch === '(') { flushWord(); parenDepth++; segInSub = true; continue; }
    if (ch === ')') { flushWord(); if (parenDepth > 0) parenDepth--; continue; }
    if (/\s/.test(ch)) { flushWord(); continue; }
    if (ch === '$' && isDollarExp(cmd[i + 1])) dyn = true;
    cur += ch; curOuter += ch; active = true;
  }
  if (quote !== null) unclosed = true;
  flushSeg(cmd.length, null, cmd.length);

  return rawSegs.map((s) => {
    const scripts: NestedShellScriptEntry[] = s.cmdSubs.map((script) => ({ script, kind: 'cmdsub' }));
    const extraArgs: string[] = [], scriptWordIndices: number[] = [], segW: ParsedWord[] = [], redirs: ShellRedir[] = [];
    for (let i = 0; i < s.words.length; i++) {
      const w = s.words[i]!;
      if (w.isRedir) { const next = s.words[i + 1]; if (next && !next.isRedir) { redirs.push({ op: w.value, target: next.value, outerTarget: next.outerValue, dynamic: next.dynamic }); i++; } continue; }
      segW.push(w);
    }
    const wrapped = skipShellWrappers(segW, s.unclosed);
    let opaque = wrapped.opaque;
    scriptWordIndices.push(...wrapped.scriptWordIndices);
    for (const sp of wrapped.envSplitStrings) scripts.push({ script: sp, kind: 'subshell' });
    const idx = wrapped.verbIdx;
    if (!wrapped.queryOnly && idx < segW.length) {
      const verbBase = path.basename(stripGroup(segW[idx]!.value)).toLowerCase(), rest = segW.slice(idx + 1);
      if (NESTED_SHELL_VERBS.has(verbBase)) {
        let hasC = false, sawDynFlag = false, k = 0;
        let inlineScript: { value: string; dynamic: boolean; wordIdx: number } | null = null;
        while (k < rest.length) {
          const tok = rest[k]!;
          if (tok.value === '--' || tok.value === '-') { k++; break; }
          if (tok.dynamic) sawDynFlag = true;
          if (!tok.value.startsWith('-') && !(tok.value.startsWith('+') && tok.value.length > 1)) break;
          if (/^([+-][oO]|--rcfile|--init-file)$/.test(tok.value)) { k += 2; continue; }
          if (tok.value === '--command') { hasC = true; k++; break; }
          if (tok.value.startsWith('--command=')) { hasC = true; inlineScript = { value: tok.value.slice(10), dynamic: tok.dynamic, wordIdx: idx + 1 + k }; k++; break; }
          if (/^-[A-Za-z]+$/.test(tok.value)) { if (tok.value.includes('c')) hasC = true; k += /[oO]$/.test(tok.value) ? 2 : 1; continue; }
          k++;
        }
        if (sawDynFlag) opaque = true;
        else if (hasC) {
          const picked = inlineScript ?? (k < rest.length ? { value: rest[k]!.value, dynamic: rest[k]!.dynamic, wordIdx: idx + 1 + k } : null);
          if (s.unclosed || picked?.dynamic) opaque = true;
          else if (picked) {
            scriptWordIndices.push(picked.wordIdx); scripts.push({ script: picked.value, kind: 'subshell' });
            for (let j = inlineScript ? k : k + 1; j < rest.length; j++) extraArgs.push(rest[j]!.value);
          }
        }
      } else if (verbBase === 'eval') {
        const st = rest[0]?.value === '--' ? 1 : 0, evArgs = rest.slice(st);
        if (evArgs.length) {
          if (s.unclosed || evArgs.some((a) => a.dynamic)) opaque = true;
          else { for (let j = st; j < rest.length; j++) scriptWordIndices.push(idx + 1 + j); scripts.push({ script: evArgs.map((a) => a.value).join(' '), kind: 'eval' }); }
        }
      }
    }
    return {
      raw: s.raw, op: s.op, words: segW.map(({ value, outerValue, dynamic }) => ({ value, outerValue, dynamic })),
      redirs, verbIdx: idx, queryOnly: wrapped.queryOnly, sawEnvWrapper: wrapped.sawEnvWrapper,
      hasCmdSub: s.cmdSubs.length > 0, scripts, extraArgs, envChdirs: wrapped.envChdirs,
      envChdirWordIndices: wrapped.envChdirWordIndices, scriptWordIndices, opaque, inSubshell: s.inSubshell,
    };
  });
}

export function hasBareEnvOrPrintenvVerb(cmd: string, depth = 0, underEnv = false): boolean {
  if (depth > MAX_NESTED_SHELL_DEPTH) return false;
  for (const seg of parseShellSegmentsWithNested(cmd)) {
    if (!seg.queryOnly) {
      if (seg.verbIdx < seg.words.length) {
        if (path.basename(stripGroup(seg.words[seg.verbIdx]!.value)).toLowerCase() === 'printenv') {
          let count = 0, stop = false;
          for (const w of seg.words.slice(seg.verbIdx + 1)) {
            if (w.dynamic) return true;
            if (!stop && w.value === '--') { stop = true; continue; }
            if (!stop && (w.value === '-0' || w.value === '--null')) continue;
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(w.value) || SENSITIVE_ENV_RE.test(w.value)) return true;
            count++;
          }
          if (count === 0) return true;
        }
      } else if ((seg.sawEnvWrapper || underEnv) && !seg.scripts.some((e) => e.kind === 'subshell') && !seg.opaque) return true;
    }
    for (const e of seg.scripts) {
      if (hasBareEnvOrPrintenvVerb(e.script, depth + 1, e.kind === 'subshell' && seg.sawEnvWrapper && seg.verbIdx >= seg.words.length)) return true;
    }
  }
  return false;
}

export function collectNestedShellScripts(cmd: string, depth = 0): { scripts: string[]; extraArgs: string[]; opaque: boolean } {
  const scripts: string[] = [], extraArgs: string[] = [];
  let opaque = false;
  for (const seg of parseShellSegmentsWithNested(cmd)) {
    if (seg.opaque) opaque = true;
    extraArgs.push(...seg.extraArgs);
    for (const e of seg.scripts) {
      if (depth >= MAX_NESTED_SHELL_DEPTH) { opaque = true; continue; }
      scripts.push(e.script);
      const sub = collectNestedShellScripts(e.script, depth + 1);
      if (sub.opaque) opaque = true;
      scripts.push(...sub.scripts); extraArgs.push(...sub.extraArgs);
    }
  }
  return { scripts, extraArgs, opaque };
}

export function createConfinedCwdTracker(cwd: string | Iterable<string>): ConfinedCwdTracker {
  const init = typeof cwd === 'string' ? [cwd] : [...cwd];
  return { curCwds: new Set(init), failCwds: new Set(), doneCwds: new Set(), listStartCwds: new Set(init) };
}

export function advanceConfinedCwdTracker(st: ConfinedCwdTracker, cdTargetAbs: ((b: string) => string) | null, prevOp: string | null, nextOp: string | null, inSubshell: boolean, negatedCd = false): boolean {
  let okCwds = st.curCwds, failCwds = st.curCwds;
  if (cdTargetAbs && nextOp !== '|' && nextOp !== '|&' && nextOp !== '&') {
    const next = new Set([...st.curCwds].map(cdTargetAbs));
    if (negatedCd) { okCwds = new Set([...st.curCwds, ...next]); failCwds = okCwds; }
    else okCwds = inSubshell || prevOp === '|' || prevOp === '|&' ? new Set([...st.curCwds, ...next]) : next;
  }
  if (nextOp === '&&') { for (const b of failCwds) st.failCwds.add(b); st.curCwds = new Set([...st.doneCwds, ...okCwds]); st.doneCwds = new Set(); }
  else if (nextOp === '||') { for (const b of okCwds) st.doneCwds.add(b); st.curCwds = new Set([...st.failCwds, ...failCwds]); st.failCwds = new Set(); }
  else if (nextOp === ';' || nextOp === '\n' || nextOp === null) { st.curCwds = new Set([...st.doneCwds, ...st.failCwds, ...okCwds, ...failCwds]); st.doneCwds = new Set(); st.failCwds = new Set(); if (nextOp !== null) st.listStartCwds = new Set(st.curCwds); }
  else if (nextOp === '&') { st.curCwds = new Set(st.listStartCwds); st.doneCwds = new Set(); st.failCwds = new Set(); st.listStartCwds = new Set(st.curCwds); }
  else if (nextOp === '|' || nextOp === '|&') st.curCwds = okCwds;
  return st.curCwds.size <= MAX_CONFINED_CWDS && st.failCwds.size <= MAX_CONFINED_CWDS && st.doneCwds.size <= MAX_CONFINED_CWDS;
}

function hasAnsiCQuote(cmd: string): boolean {
  let q: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (q === '"') { if (ch === '\\') i++; else if (ch === '"') q = null; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && cmd[i + 1] === "'") return true;
    if (ch === "'" || ch === '"') q = ch;
  }
  return false;
}

const CONFINED_PATH_ENV_VAR_RE = /^(?:PWD|OLDPWD|dirstack|TMPDIR|NVM_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME)$/;

function confinedReasonDetailInternal(cmd: string, ctx: PolicyContext, initialCwds: Iterable<string>, depth: number): { detail: ConfinedReasonDetail | null; finalCwds: Set<string>; allCwds: Set<string> } {
  const home = ctx.home ?? os.homedir(), emptyCwds = new Set(initialCwds), allCwds = new Set(emptyCwds);
  const fail = (code: ConfinedReasonCode, reason: string, finalCwds = emptyCwds) => ({ detail: { code, reason }, finalCwds, allCwds });
  const record = (cwds: Iterable<string>) => { for (const c of cwds) { allCwds.add(c); if (allCwds.size > MAX_CONFINED_CWDS) return false; } return true; };

  if (/\\[\/0-7xuU]|file:/i.test(cmd) || hasAnsiCQuote(cmd)) return fail('escape_or_file_url', '봇 세션 명령에 경로를 숨길 수 있는 표기(이스케이프·file:)가 있어요.');
  const text = cmd.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '');
  if (/\$\{(?!HOME\})|\$(?!HOME\b)[A-Za-z_]\w*(?:\/|[^\w\s;&|)\]}])|\$HOME(?=[^\s/'"`;&|<>(){},=:]|$)|\bcd\s+\$(?!HOME\b)|(?:^|[\s=:<>(])~(?![\/\s;&|)]|$)/.test(text)) return fail('var_path', '봇 세션이 변수로 된 경로를 써요.');
  if (/(?:^|[\s;&|(])(?:pushd|popd)\b|\bcd\s+-(?=$|[\s;&|)])/.test(text)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.');

  const extDirs = ctx.strictCwd ? STRICT_EXEC_DIRS : [...SYSTEM_DIRS, ...TOOL_DIRS];
  const allowedAt = (abs: string) => extDirs.some((d) => withinDir(abs, d)) || (ctx.strictCwd === true && STRICT_CELLAR_BIN_RE.test(abs)) || insideWorkspace(abs, { ...ctx, anywhere: false });
  const realRoots = [ctx.cwd, ...(ctx.extraDirs ?? [])].map(realOf);
  const inside = (p: string, base: string) => {
    const rel = expandHome(p.replace(/^\$\{?HOME\}?/, '~'), home);
    let phys = path.isAbsolute(rel) ? '/' : realOf(base);
    const segs = rel.split('/');
    for (const [i, seg] of segs.entries()) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { phys = path.dirname(phys); continue; }
      if (/[*?[]/.test(seg) && segs.slice(i + 1).includes('..')) return false;
      phys = realOf(path.join(phys, seg));
    }
    return allowedAt(path.resolve(base, rel)) && (allowedAt(phys) || realRoots.some((r) => withinDir(phys, r)));
  };
  const isPath = (w: string) => w.includes('/') || w === '..' || /^(~|\$\{?HOME\}?)/.test(w);
  const outsideWord = (w: string, okFn: (p: string) => boolean): boolean => {
    if (isPath(w) && !okFn(w)) return true;
    const opt = /^-+([A-Za-z]+)(.+)$/.exec(w);
    if (opt) for (let k = 0; k <= opt[1]!.length; k++) if (isPath(opt[1]!.slice(k) + opt[2]!) && !okFn(opt[1]!.slice(k) + opt[2]!)) return true;
    return false;
  };
  const okFor = (cwds: Iterable<string>) => (w: string) => /^(\/|~|\$)/.test(w) ? inside(w, ctx.cwd) : [...cwds].every((b) => inside(w, b));

  const tracker = createConfinedCwdTracker(emptyCwds);
  let sawCdpath = false, prevOp: string | null = null;
  for (const ns of parseShellSegmentsWithNested(cmd)) {
    if (ns.opaque) return fail('var_path', '봇 세션이 동적이거나 해석할 수 없는 중첩 쉘 명령을 실행해요.', tracker.curCwds);
    const cleaned = ns.words.map((w) => stripGroup(w.value)).filter(Boolean);
    if (cleaned.some((w) => w.startsWith('CDPATH='))) sawCdpath = true;
    const ok = okFor(tracker.curCwds);
    let cdTargetAbs: ((b: string) => string) | null = null, cdNeg = false;
    const cd = parseConfinedCdTarget(cleaned);
    if (cd.kind === 'invalid' || (cd.kind === 'target' && sawCdpath)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.', tracker.curCwds);
    if (cd.kind === 'target') {
      if (!ok(cd.target)) return fail('outside_cd', '봇 세션이 작업 폴더 밖으로 이동해요.', tracker.curCwds);
      const exp = expandHome(cd.target.replace(/^\$\{?HOME\}?/, '~'), home);
      cdTargetAbs = (b) => path.resolve(b, exp); cdNeg = cd.negated;
    }
    let scriptCwds = tracker.curCwds;
    if (ns.envChdirs.length) {
      let curCh = new Set(tracker.curCwds);
      for (const ch of ns.envChdirs) {
        if (ch.dynamic || /\$|[*?[]/.test(ch.value)) return fail('var_path', '봇 세션이 변수로 된 경로를 써요.', tracker.curCwds);
        if (!okFor(curCh)(ch.value)) return fail('outside_cd', '봇 세션이 작업 폴더 밖으로 이동해요.', tracker.curCwds);
        const exp = expandHome(ch.value.replace(/^\$\{?HOME\}?/, '~'), home);
        curCh = new Set([...curCh].map((b) => path.resolve(b, exp)));
        if (curCh.size > MAX_CONFINED_CWDS || !record(curCh)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.', tracker.curCwds);
      }
      scriptCwds = curCh;
    }
    const okCmd = ns.envChdirs.length ? okFor(scriptCwds) : ok;
    const checkTok = (rawTok: string, okFn: (p: string) => boolean, dynamic: boolean): ConfinedReasonDetail | null => {
      for (const w of rawTok.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '').split(/[\s`<>(){},=:]+/).filter(Boolean)) {
        if (dynamic && /\$(?=[A-Za-z_{0-9?#@*!$-])/.test(w) && !/^\$\{?HOME\}?(\/[^$]*)?$/.test(w) && !/^\$(?:[0-9]+|[?#@*!$-])$/.test(w) && !(/^\$([A-Za-z_]\w*)$/.test(w) && !CONFINED_PATH_ENV_VAR_RE.test(w.slice(1)))) {
          return { code: 'var_path', reason: '봇 세션이 변수로 된 경로를 써요.' };
        }
        if (outsideWord(w, okFn)) return { code: 'outside_path', reason: '봇 세션이 작업 폴더 밖의 파일·폴더에 닿아요.' };
      }
      return null;
    };
    for (const r of ns.redirs) { const d = checkTok(r.outerTarget, ok, r.dynamic); if (d) return { detail: d, finalCwds: tracker.curCwds, allCwds }; }
    const skip = new Set<number>([...ns.scriptWordIndices, ...ns.envChdirWordIndices]);
    for (let wi = 0; wi < ns.words.length; wi++) {
      if (skip.has(wi)) continue;
      const w = ns.words[wi]!;
      const d = checkTok(w.outerValue ?? w.value, wi >= ns.verbIdx ? okCmd : ok, Boolean(w.dynamic));
      if (d) return { detail: d, finalCwds: tracker.curCwds, allCwds };
    }
    for (const e of ns.scripts) {
      if (depth >= MAX_NESTED_SHELL_DEPTH) return fail('var_path', '봇 세션이 너무 깊게 중첩된 쉘 명령을 실행해요.', tracker.curCwds);
      const inner = confinedReasonDetailInternal(e.script, ctx, scriptCwds, depth + 1);
      if (inner.detail) return inner;
      if (!record(inner.allCwds)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.', tracker.curCwds);
      if (e.kind === 'subshell' && ns.extraArgs.length) {
        const okInner = okFor(inner.allCwds);
        for (const arg of ns.extraArgs) {
          for (const w of arg.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '').split(/[\s`<>(){},=:]+/).filter(Boolean)) {
            if (outsideWord(w, okInner)) return fail('outside_path', '봇 세션이 작업 폴더 밖의 파일·폴더에 닿아요.', tracker.curCwds);
          }
        }
      }
      if (e.kind === 'eval') {
        for (const c of inner.finalCwds) tracker.curCwds.add(c);
        if (tracker.curCwds.size > MAX_CONFINED_CWDS || !record(tracker.curCwds)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.', tracker.curCwds);
      }
    }
    if (!advanceConfinedCwdTracker(tracker, cdTargetAbs, prevOp, ns.op, ns.inSubshell, cdNeg) || !record(tracker.curCwds)) return fail('dir_stack', '봇 세션이 작업 폴더를 옮겨요.', tracker.curCwds);
    prevOp = ns.op;
  }
  return { detail: null, finalCwds: tracker.curCwds, allCwds };
}

export const confinedReasonDetail = (cmd: string, ctx: PolicyContext): ConfinedReasonDetail | null => confinedReasonDetailInternal(cmd, ctx, [ctx.cwd], 0).detail;
export const confinedReason = (cmd: string, ctx: PolicyContext): string | null => confinedReasonDetail(cmd, ctx)?.reason ?? null;

const OUTWARD_TOOL_RE = /(^|[_\W])(send|post|publish|deploy|delete|remove|drop|pay|payment|charge|refund|transfer|email|mail|message|reply|tweet|invite|share|merge|release)([_\W]|$)/i;
const SAFE_AGENT_TOOLS = set('Task Agent TodoWrite TodoRead ExitPlanMode EnterPlanMode BashOutput KillShell KillBash TaskOutput TaskStop');

export function autoVerdict(ask: PermissionAsk, ctx0: PolicyContext): AutoVerdict {
  const blob = [ask.title, ask.detail ?? '', ask.command ?? ''].join('\n');
  if (ctx0.confined && ask.kind === 'execute') { const r = confinedReason(ask.command ?? ask.title, ctx0); if (r) return { decision: 'ask', reason: r }; }
  if (ask.cwd && !insideWorkspace(ask.cwd, ctx0, { place: true })) return { decision: 'ask', reason: '작업 폴더 밖에서 실행해요.' };
  const ctx: PolicyContext = ask.cwd ? { ...ctx0, cwd: path.resolve(ctx0.cwd, ask.cwd), extraDirs: [ctx0.cwd, ...(ctx0.extraDirs ?? [])] } : ctx0;
  if (ask.kind === 'execute') {
    const cmd = ask.command ?? ask.title;
    const py = trySandboxedReadOnlyPython(cmd, ask, ctx, { secretRe: SECRET_RE, worktreeRoot: ctx0.cwd, confinedRoots: ctx0.confined ? [ctx0.cwd, ...(ctx0.extraDirs ?? [])] : undefined, rootCwd: rootPlace(ctx.cwd, ctx) });
    if (py?.decision === 'allow') return py;
    const reason = commandReason(cmd, ctx);
    if (!reason) return { decision: 'allow' };
    return py?.sandboxUnavailable ? { decision: 'ask', reason: `${reason} (${py.reason})`, sandboxUnavailable: true } : { decision: 'ask', reason };
  }
  if (isSecretPath(blob)) return { decision: 'ask', reason: '비밀 정보(키·토큰·인증 파일)에 닿아요.' };
  if (ask.kind === 'edit' || ask.kind === 'read') {
    const paths = askPaths(ask);
    if (!paths.length && ask.kind === 'edit') return { decision: 'ask', reason: '어느 파일을 바꾸는지 확인이 필요해요.' };
    if (paths.some((p) => !insideWorkspace(p, ctx))) return { decision: 'ask', reason: ask.kind === 'edit' ? '작업 폴더 밖의 파일을 바꿔요.' : '작업 폴더 밖의 파일을 읽어요.' };
    return { decision: 'allow' };
  }
  if (ask.kind === 'fetch') return /\b(POST|PUT|PATCH|DELETE)\b/.test(blob) ? { decision: 'ask', reason: '외부 서버로 데이터를 보내는 요청이에요.' } : { decision: 'allow' };
  if (OUTWARD_TOOL_RE.test(ask.tool) || OUTWARD_TOOL_RE.test(ask.title.split(/\s/)[0] ?? '')) return { decision: 'ask', reason: '밖으로 보내거나 지우는 도구예요.' };
  if (OUTWARD_RE.test(blob) || DB_DROP_RE.test(blob)) return { decision: 'ask', reason: '배포·게시·삭제처럼 되돌리기 어려운 작업이에요.' };
  if (SAFE_AGENT_TOOLS.has(ask.tool) || readOnlyToolName(ask.tool) || (ctx0.anywhere && !/^mcp(__|:|_)/i.test(ask.tool))) return { decision: 'allow' };
  return { decision: 'ask', reason: '무엇을 바꾸는지 확인되지 않은 도구예요.' };
}

export function readOnlyToolName(tool: string): boolean {
  const action = tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '').replace(/^mcp_[a-z0-9-]+_/i, '');
  return /^(get|list|search|read|fetch|query|view|show|find|describe|lookup|look_up|resolve|inspect|count|status|whoami|browse|preview|diff|log|history|check|validate|explain|summari[sz]e)([_\-A-Z]|$)/i.test(action);
}

export const readOnlyPython = (code: string, opts?: ReadOnlyPythonOptions): boolean => analyzeReadOnlyPython(code, SECRET_RE, opts).ok;
