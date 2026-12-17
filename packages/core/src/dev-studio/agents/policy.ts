/**
 * Auto mode for live coding agents (Claude, Codex, Antigravity alike): one rule for which asks still need the owner.
 *
 * Every permission ask of every provider reaches `DevRunner.askOwner`; in auto mode (the default) it calls
 * `autoVerdict` first. Routine work inside the session's workspace is allowed without a card; a card stays only for
 *   - irreversible or destructive actions (rm -rf outside the workspace, force push, force-deleting a branch, deleting a
 *     repo, dropping a DB)
 *   - production: push or merge into the default branch (main…), production deploys, store submission, publishing,
 *     sending messages or mail, payments, dispatching workflows. Everything up to QA is the agent's own work (owner,
 *     2026-12-06: "완성하고 최종 배포하는 것만 물어봐"): PRs and their comments/reviews, merging into qa/dev branches,
 *     re-running CI, deleting merged branches
 *   - touching secrets or credentials
 *   - anything outside the session's workspace (and sudo / system changes)
 * The CLIs keep their own sandboxes underneath (codex workspace-write, claude acceptEdits, agy accept-edits): this only
 * decides what the owner is asked about. A session may switch back to "ask everything" (`approvalMode: 'ask'`).
 *
 * Since 2026-12-09 the owner's own sessions (not bot ones) no longer stop on an `ask` verdict in auto mode: runner.ts
 * lets it through and keeps the reason on the record. Bot (confined) sessions still get these asks denied.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeReadOnlyPython, trySandboxedReadOnlyPython, type ReadOnlyPythonOptions } from './policy-python.js';
import type { PermissionAsk } from './types.js';

export type ApprovalMode = 'auto' | 'ask';

export interface PolicyContext {
  /** The session's workspace (its repo or worktree). */
  cwd: string;
  /** Other directories the agent may touch (attachments). */
  extraDirs?: string[];
  /** Branch checked out in the workspace, when known (a bare `git push` on main is a push to main). */
  branch?: string;
  /** Home directory (tests pass one). */
  home?: string;
  /**
   * Auto mode's reach: any folder of the owner's own Mac counts as workspace (reading, editing, deleting there goes on
   * without a card, like Claude's own auto mode). The OS's folders, secrets, `rm` of a whole home/root, pushes to main,
   * deploys, sends, payments, sudo and dropping databases still ask.
   */
  anywhere?: boolean;
  /**
   * A bot-started session (bot-work.ts): any path a command names must stay in the workspace (or the OS / tool
   * folders), reads included, so a bot of one company never reads another project's files unasked.
   */
  confined?: boolean;
  /**
   * When true, exclude shared temp dirs (`os.tmpdir()`, `/tmp`, `/private/tmp`, `/var/folders`) from allowed
   * workspace roots in `insideWorkspace` (retaining `ctx.cwd`, `ctx.extraDirs`, and `/dev/null|stdout|stderr`),
   * and narrow `confinedReason`'s external allowlist to executable binary dirs (`/usr/bin`, `/bin`, `/sbin`,
   * `/opt/homebrew/bin`, `/usr/local/bin`, `/nix`) — excluding `/etc`, `/Library`, `/opt/homebrew/etc`, and other `/dev/*`.
   */
  strictCwd?: boolean;
  /** The gh account the line hands its token from (`gh auth token --user <x>`): PR lookups go as that account. */
  ghUser?: string;
  /** Base branch of a PR (`gh pr merge <sel>`), null when unknown. Tests pass one; by default gh is asked. */
  prBase?: (sel: string | undefined, repo: string | undefined, cwd: string, ghUser?: string) => PrTarget | null;
  /** Test-only override for macOS `sandbox-exec` availability (defaults to live probe). */
  sandboxAvailable?: boolean;
  /** Test-only override for trusted Python 3 executable path (defaults to `resolveTrustedPythonBin`). */
  pythonBin?: string;
}

/** The OS's own folders: never "workspace", even with `anywhere`. */
const SYSTEM_DIRS = ['/System', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/Library', '/private/var/db', '/cores', '/opt/homebrew/etc'];

/** `ask`: show the owner a card, with `reason` (Korean, one line) saying why. When `sandboxedCommand` is set, auto-approval requires running that wrapped command under `sandbox-exec`. */
export type AutoVerdict =
  | { decision: 'allow'; sandboxedCommand?: string }
  | { decision: 'ask'; reason: string; sandboxUnavailable?: boolean };

const DEFAULT_BRANCHES = new Set(['main', 'master', 'trunk', 'production', 'prod', 'release']);

/** Files and stores that hold secrets. Matched against paths and command text. */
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
  // Also match `_`-delimited keychain filenames (e.g. `keychain_dump.txt`) where `\b` does not fire; fail-closed trade-off.
  String.raw`\bkeychain\b|(?:^|[\s/'"=._-])keychain(?:[\s/'"=._-]|$)`,
  String.raw`\b1password\b|\bop\s+(read|item|signin)\b`,
  String.raw`\.claude/\.credentials|\.codex/auth\.json|\.gemini/oauth|auth\.json\b`,
].join('|'), 'i');

/** Public OS/Homebrew CA certificate bundles that end in `.pem` and are not private credentials. */
const SYSTEM_CA_BUNDLE_PATH_BODY = String.raw`(?:(?:\/private)?\/etc\/ssl\/(?:cert\.pem|certs\/[A-Za-z0-9._-]+\.pem)|\/(?:opt\/homebrew|usr\/local)\/(?:etc\/(?:ca-certificates|openssl(?:@[0-9.]+)?)\/cert\.pem|Cellar\/ca-certificates\/[A-Za-z0-9._-]+\/share\/ca-certificates\/cacert\.pem))`;
export const SYSTEM_CA_BUNDLE_TOKEN_RE = new RegExp(`(^|[\\s'"=])${SYSTEM_CA_BUNDLE_PATH_BODY}(?=$|[\\s'"|;&>)])`, 'g');
const SYSTEM_CA_BUNDLE_EXACT_RE = new RegExp(`^${SYSTEM_CA_BUNDLE_PATH_BODY}$`);

function stripPublicSystemCaPaths(s: string): string {
  return s.replace(SYSTEM_CA_BUNDLE_TOKEN_RE, '$1');
}

/** True when a file path or command text names a secret/credential file (.env*, *.pem, SSH keys, keychain dumps, auth files). */
export function isSecretPath(p: string): boolean {
  return SECRET_RE.test(stripPublicSystemCaPaths(p));
}

/** Deploy / publish / release commands: they reach people or production. */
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
  // PRs and issues are the agent's own work up to QA (create, comment, review, edit, close); deleting or moving is not
  String.raw`\bgh\s+(gist|release|repo)\s+(create|comment|edit|close|delete|reopen|review|lock|transfer)\b`,
  String.raw`\bgh\s+(issue|pr|label)\s+(delete|lock|transfer)\b`,
  // closing a PR with --delete-branch deletes an unmerged branch too
  String.raw`\bgh\s+pr\s+close\b[^|;&]*\s(-d|--delete-branch)\b`,
  String.raw`\b(sendmail|mailx?|mutt|msmtp)\b`,
  String.raw`\bosascript\b[^|;&]*\b(Messages|Mail|send)\b`,
  String.raw`\bstripe\b|\bpaypal\b`,
  String.raw`\b(ssh|scp|rsync|sftp)\b[^|;&]*@`,
  String.raw`\blaunchctl\s+(kickstart|bootstrap|bootout|load|unload|kill)\b`,
].join('|'), 'i');

/** Database destruction. */
const DB_DROP_RE = /\b(drop\s+(database|schema|table)|truncate\s+(table\s+)?\w|dropdb|db:drop|db:reset|migrate:fresh|flushall|flushdb)\b/i;

/** System changes outside any workspace. */
/** A simulator or device switched off or restarted (`xcrun simctl shutdown <id>`, `adb -s x reboot`): not this Mac. */
const DEVICE_POWER_RE = /(^|[;&|(\n]\s*)(?:xcrun\s+simctl|simctl)\s+(?:shutdown|boot)(?=[\s;&|)]|$)|(^|[;&|(\n]\s*)adb(?:\s+-[sdet](?:\s+[\w.:-]+)?)*\s+reboot(?=[\s;&|)]|$)/g;

const SYSTEM_RE = /(^|[;&|]\s*|\s)(sudo|doas|su)\s|\b(defaults\s+(write|delete)|scutil\s+--set|networksetup|pmset|csrutil|spctl|systemsetup|diskutil\s+(erase|partition|unmount)|mkfs|dd\s+if=|crontab\s+-[re]|chsh)\b|\b(shutdown|reboot|halt)\b|\b(brew|port)\s+(install|uninstall|remove|upgrade|untap)\b|\b(npm|pnpm|yarn)\s+(i|install|add|rm|remove|uninstall)\b[^|;&]*\s(-g|--global)\b|\bpip3?\s+install\b[^|;&]*--user\b/i;

/** Network writes: curl/wget sending data or a non-GET method, to a host that is not this machine. */
function networkWrite(cmd: string): boolean {
  for (const seg of segments(cmd)) {
    if (!/^\s*(curl|wget|http|https|xh)\b/.test(seg)) continue;
    // short flags with attached values or bundled (`-dhello`, `-sTfile`): case matters (-f is not -F)
    const writes = /\s-[A-Za-z]*[dFT]/.test(seg) || /\s(-d|--data[\w-]*|-F|--form[\w-]*|-T|--upload-file|--json|--post-data|--post-file|--body-data)(\s|=)|\s(-X|--request|--method)\s*(POST|PUT|PATCH|DELETE)\b|^\s*(http|https|xh)\s+(POST|PUT|PATCH|DELETE)\b/i.test(seg);
    if (!writes) continue;
    const hosts = [...seg.matchAll(/https?:\/\/([^/\s'":]+)/gi)].map((m) => m[1]!.toLowerCase());
    if (!hosts.length || hosts.some((h) => !isLocalHost(h))) return true;
  }
  return false;
}

function isLocalHost(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost') || h.endsWith('.test');
}

/** Splits a shell line into simple commands (on ; && || | & and newlines outside quotes). */
export function segments(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
    // shell `#` comments run to end-of-line; skipping them prevents an apostrophe in `# don't ...` from swallowing later lines
    if (c === '#' && (i === 0 || /[\s;&|]/.test(cmd[i - 1]!))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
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

/** A here-document taken out of a shell line: its body, and whether the shell expands `$(…)`/backticks inside it. */
export interface HereDoc { body: string; quoted: boolean }

/**
 * Takes here-document bodies (`cmd <<'EOF' … EOF`) out of a shell line: the body is input to one command, not more
 * commands, so it must not be split into segments. Each `<<WORD` becomes `<<__HD<n>__` so the command it feeds can
 * be found again.
 */
export function extractHeredocs(cmd: string): { text: string; docs: HereDoc[] } {
  const docs: HereDoc[] = [];
  // arithmetic (`$((1 << 2))`, `(( x <<= 1 ))`) shifts, it opens no here-document: such a line is left whole
  if (/\(\(/.test(cmd)) return { text: cmd, docs };
  const pending: { delim: string; strip: boolean; n: number }[] = [];
  let out = '';
  let quote: '"' | "'" | null = null;
  // inside `…` or ( … ) / $( … ): a here-document there belongs to a command we do not follow, so the line is left whole
  let tick = false;
  let depth = 0;
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { out += c + cmd[i + 1]; i += 2; continue; }
      if (c === quote) quote = null;
      out += c; i++;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; out += c; i++; continue; }
    if (c === '\\' && i + 1 < cmd.length) { out += c + cmd[i + 1]; i += 2; continue; }
    if (c === '`') tick = !tick;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    // a comment (`# <<EOF`) opens no here-document: it runs to the end of its line
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]!))) {
      const end = cmd.indexOf('\n', i);
      out += cmd.slice(i, end < 0 ? cmd.length : end);
      i = end < 0 ? cmd.length : end;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && cmd[i - 1] !== '<') {
      if (tick || depth > 0) return { text: cmd, docs: [] };
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([\w.-]+))/.exec(cmd.slice(i));
      // a delimiter of mixed parts (`E'OF'`) is not parsed here: its body stays on the line and is judged as commands
      // only plain delimiters (`EOF`, `'EOF'`, `"PY_END"`): escapes or other characters in one are not decoded here
      if (m && /^[\w.-]+$/.test(m[2] ?? m[3] ?? m[5] ?? '') && !/^[^\s;&|<>)]/.test(cmd.slice(i + m[0].length))) {
        const n = docs.length;
        docs.push({ body: '', quoted: m[2] !== undefined || m[3] !== undefined || m[4] === '\\' });
        pending.push({ delim: m[2] ?? m[3] ?? m[5] ?? '', strip: m[1] === '-', n });
        out += `<<${m[1]}__HD${n}__`;
        i += m[0].length;
        continue;
      }
    }
    if (c === '\n' && pending.length) {
      out += c; i++;
      // bodies follow the line, one after another, each up to its own terminator line
      for (const p of pending) {
        const lines: string[] = [];
        while (i < cmd.length) {
          const end = cmd.indexOf('\n', i);
          const line = cmd.slice(i, end < 0 ? cmd.length : end);
          i = end < 0 ? cmd.length : end + 1;
          // an unquoted body joins `\`-ended lines before looking for the delimiter: not followed here, the line stays whole
          if (!docs[p.n]!.quoted && line.endsWith('\\')) return { text: cmd, docs: [] };
          if ((p.strip ? line.replace(/^\t+/, '') : line) === p.delim) break;
          lines.push(line);
        }
        docs[p.n]!.body = lines.join('\n');
      }
      pending.length = 0;
      continue;
    }
    out += c; i++;
  }
  return { text: out, docs };
}

/** Programs that only take a here-document as data (text to show, write, search or attach). */
const HEREDOC_DATA_VERBS = new Set(['cat', 'tee', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'sort', 'uniq', 'head', 'tail', 'tr', 'cut', 'base64', 'pbcopy',
  'column', 'nl', 'true', ':']);

/** Code fed to python/node on stdin that runs processes, talks to the network, reaches for secrets or builds code. */
const HEREDOC_RISKY_RE = new RegExp([
  String.raw`\b(?:subprocess|child_process|pty|ctypes|cffi|importlib|__import__|requests|urllib\d?|http\.client|httpx|aiohttp|socket|smtplib|ftplib`,
  String.raw`|telnetlib|paramiko|webbrowser|XMLHttpRequest|WebSocket|expanduser|expandvars|homedir|getpass|keyring|chmod|chown|lchown|setxattr`,
  String.raw`|symlink\w*|worker_threads|dgram|globalThis|Deno|Bun)\b`,
  String.raw`|\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*|kill\w*|chdir|environ|getenv|setuid|chroot|startfile)\b`,
  // a process API brought in under another name (`from os import system as run`, `import os as o`, `getattr(os, …)`)
  String.raw`|\bfrom\s+(?:os|shutil|pty|posix|nt|builtins)\s+import\b(?![^\n]*^)[^\n]*\b(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*|kill\w*|environ|getenv|chdir|rmtree|chown|chmod|\*)\b`,
  String.raw`|\bimport\s+(?:os|shutil|posix|nt|builtins)\s+as\b|\b(?:getattr|__builtins__|globals|locals|vars)\b`,
  String.raw`|\b(?:posix|_posixsubprocess|multiprocessing|create_subprocess_\w+)\b|\bnt\.\w+`,
  String.raw`|\bPath\.home\b|\bprocess\.(?:env|chdir|kill|binding|dlopen|mainModule)\b`,
  String.raw`|(?<![.\w$])(?:exec|eval|compile|fetch|system|popen|spawn|execSync|execFileSync|spawnSync|Function|import)\s*\(`,
  String.raw`|\brequire\s*\(\s*['"](?:node:)?(?:child_process|net|http|https|http2|dgram|tls|vm|worker_threads|cluster)['"]`,
  String.raw`|\bfrom\s+['"](?:node:)?(?:child_process|net|http|https|http2|dgram|tls|vm|worker_threads|cluster)['"]`,
].join(''));

/** Why python/node code given on stdin needs the owner: plain file edits with paths in the workspace go on. */
export function heredocCodeReason(raw: string, ctx: PolicyContext): string | null {
  // `os .system`, `os.\\\n system`: attribute access with spaces or continued lines reads as one name
  const code = raw.replace(/\\\n/g, ' ').replace(/([\w)\]])\s*\.\s*(?=[A-Za-z_$])/g, '$1.');
  // what the whole line was judged for before: host commands, deploys and database drops named anywhere in the code
  if (SYSTEM_RE.test(code) || OUTWARD_RE.test(code)) return '시스템 명령이나 배포를 실행할 수 있는 코드예요.';
  // a database is not a file edit: any client library or destructive SQL asks
  if (DB_DROP_RE.test(code) || /\b(?:sqlite3|psycopg\d?|pymysql|MySQLdb|mysql|sqlalchemy|asyncpg|pg|better-sqlite3|mongodb|pymongo|redis|prisma|knex|sequelize|duckdb)\b/i.test(code)) return '데이터베이스에 바로 닿는 코드를 실행해요.';
  if (HEREDOC_RISKY_RE.test(code)) return '파일 고치기 말고 다른 일(프로그램 실행·네트워크·환경 변수)을 하는 코드를 바로 실행해요.';
  // the text a script writes ('''…''', """…""", `…`) is content, not paths: only the plain string literals name files
  // (one with no spaces in it may still be a file name: `open('''.env''')`)
  const long: string[] = [];
  const plain = code.replace(/'''([\s\S]*?)'''|"""([\s\S]*?)"""|`((?:[^`\\]|\\.)*)`/g, (_q, a, b, c) => {
    long.push(a ?? b ?? c ?? '');
    // a template's `${…}` parts run as code: they stay in the code to be read
    return `"" ${[...(c ?? '').matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' ')}`;
  });
  const lits = [...[...plain.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1] ?? m[2] ?? ''), ...long];
  // one-line strings may be paths, spaces and all (`my folder/.env`, `/etc/a b`); in text over several lines, a line that is
  // one word may still be a file name (`'''\n/etc/hosts\n'''.strip()`)
  let secretWord = false;
  const cands = lits.flatMap((raw) => {
    // a template's `${…}` parts are filled in when it runs: judge the text around them
    const lit = raw.replace(/\$\{[^}]*\}/g, '_');
    // (or a path with spaces, `my folder/.env`); a line of code (`it.tag == push.key`) is not
    if (!lit.includes('\n')) return [lit];
    const lines = lit.split('\n').map((l) => l.trim()).filter(Boolean);
    // each word of a line may be a file name too (`'''.env README.md'''.split()`), but not a member of code (`push.key`)
    for (const l of lines) {
      // in a line of code (`it.tag == push.key`) a dotted name is a member; in a plain list (`server.key README.md`) a file
      const codeLine = /[(){}\[\];=<>`]|&&|\|\|/.test(l);
      for (const x of l.split(/\s+/)) {
        if (/[(){}\[\];=,<>`]/.test(x) || (codeLine && /^[A-Za-z_$][\w$]*\.(key|pem|p8|p12|pfx|jks|keystore)$/.test(x))) continue;
        if (SECRET_RE.test(x)) secretWord = true;
      }
    }
    return lines.filter((l) => !/\s/.test(l) || (l.includes('/') && !/[(){}\[\];=,<>`]/.test(l)));
  });
  if (secretWord) return '비밀 정보(키·토큰·인증 파일)에 닿는 코드예요.';
  for (const lit of cands) {
    if (!lit) continue;
    if (SECRET_RE.test(lit)) return '비밀 정보(키·토큰·인증 파일)에 닿는 코드예요.';
    const abs = lit.startsWith('/');
    // a relative name is checked too: a link in the workspace may lead outside (`linked/hosts` with linked -> /etc)
    if (!abs && !lit.startsWith('~') && !lit.startsWith('$HOME') && !lit.includes('/') && !/^[\w.-]+$/.test(lit)) continue;
    // an absolute string that is no place on this disk (`/api/v1`, `/**`, `/// a comment`) is text, not a path
    const top = path.normalize(lit).split('/')[1] ?? '';
    if (abs && top && !fs.existsSync(`/${top}`)) continue;
    if (!insideWorkspace(lit, ctx)) return '작업 폴더 밖의 파일을 다루는 코드예요.';
  }
  return null;
}

/** Shell words of one simple command (single/double quotes respected, no expansion). */
export function words(seg: string): string[] {
  // a word may mix quoted and plain parts (`FOO="a b"`, `--x='y z'`): quotes are dropped, their text kept as is
  const out: string[] = [];
  const re = /(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+))+/g;
  const part = /"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g;
  for (const m of seg.matchAll(re)) out.push([...m[0].matchAll(part)].map((x) => x[1] ?? x[2] ?? (x[3] ? x[3].replace(/\\(.)/g, '$1') : '')).join(''));
  return out;
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  if (p.startsWith('$HOME')) return path.join(home, p.slice(5));
  return p;
}

/** True when `p` (absolute, or relative to cwd) stays inside the workspace, an extra dir or a temp dir. */
export function insideWorkspace(p: string, ctx: PolicyContext, o: { place?: boolean } = {}): boolean {
  const home = ctx.home ?? os.homedir();
  const raw = expandHome(p.trim(), home);
  if (!raw) return true;
  const abs = path.resolve(ctx.cwd, raw);
  const roots = ctx.strictCwd
    ? [ctx.cwd, ...(ctx.extraDirs ?? []), '/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2']
    : [ctx.cwd, ...(ctx.extraDirs ?? []), os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2'];
  const within = (x: string, r: string) => x === r || x.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
  // a symlink inside the workspace may lead outside: compare real paths too
  const inRoots = roots.some((r) => within(abs, path.resolve(r))) && roots.some((r) => within(realOf(abs), realOf(path.resolve(r))));
  // anywhere: every folder but the OS ones is a place to work, and only the top folders (home, its own folders, /Users)
  // are kept from being changed as a whole, the workspace included when it is one of them (`cd ~ && rm -rf Documents`)
  if (ctx.anywhere) {
    // a wildcard (`~/*`, `/Users/o/D*`) stands for every entry of the folder it sits in: judge that folder's entries
    const glob = /[*?[]/.exec(abs);
    const target = glob ? path.join(path.dirname(abs.slice(0, glob.index + 1)), '_any_') : abs;
    const real = realOf(target);
    const sys = (x: string) => SYSTEM_DIRS.some((d) => x === d || x.startsWith(`${d}/`)) && !x.startsWith('/usr/local/');
    // a folder holding an OS folder (`/opt/homebrew` holds /opt/homebrew/etc) goes with it when it is changed as a whole
    if (!o.place && SYSTEM_DIRS.some((d) => [target, real].some((x) => d.startsWith(`${x}/`)))) return false;
    // a wildcard may also pick an OS folder sitting in that folder (`/opt/homebrew/e?c` → /opt/homebrew/etc)
    if (glob && !o.place) {
      const parents = [path.dirname(target), realOf(path.dirname(target))];
      if (SYSTEM_DIRS.some((d) => parents.some((p) => path.dirname(d) === p))) return false;
    }
    // the disk root, the users folder, the home folder and its own top folders (Documents, Desktop, dev …) are never
    // routine targets; what is inside them is
    const homes = [home, realOf(home)];
    const top = (x: string) => x === '/' || path.dirname(x) === '/' || ['/Users', path.dirname(home)].some((u) => x === u || path.dirname(x) === u)
      || homes.some((h) => x === h || path.dirname(x) === h);
    // a place to work from (`cd ~/project`, a cwd) is fine anywhere but the OS folders; top folders are only kept from
    // being changed as a whole
    return !sys(target) && !sys(real) && (!!o.place || (!top(target) && !top(real)));
  }
  return inRoots;
}

/** The disk root, the users folder or the home folder: in anywhere mode, a place where only reading goes on. */
function rootPlace(p: string, ctx: PolicyContext): boolean {
  const home = ctx.home ?? os.homedir();
  const x = path.resolve(p);
  return [home, realOf(home), '/', '/Users', path.dirname(home)].includes(x) || [home, '/', '/Users'].includes(realOf(x));
}

/** The real path of `p`: its nearest existing ancestor resolved (symlinks followed), the rest appended as is. */
export function realOf(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return p;
      tail.push(path.basename(cur));
      cur = up;
    }
  }
  return p;
}

/** A word that looks like a path argument (not a flag, URL, glob-only or git ref). */
function pathLike(w: string): boolean {
  return !!w && !w.startsWith('-') && !/^[a-z]+:\/\//i.test(w) && (w.startsWith('/') || w.startsWith('~') || w.startsWith('$HOME') || w.startsWith('..') || w.includes('/'));
}

const WRITE_VERBS = new Set(['rm', 'rmdir', 'mv', 'cp', 'ln', 'chmod', 'chown', 'chgrp', 'touch', 'mkdir', 'tee', 'truncate', 'unlink', 'install', 'rsync', 'shred', 'srm', 'trash']);

const WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'xargs', 'nice', 'timeout', 'caffeinate', 'exec', 'builtin', 'stdbuf', 'ionice', 'chronic']);
/** Wrapper options that take the next word as their value. */
const WRAPPER_VALUE_OPTS = new Set(['-s', '--signal', '-k', '--kill-after', '-n', '--adjustment', '-u', '--unset', '-C', '--chdir', '-I', '-L', '-P', '-i', '-o', '-e', '-c', '-t', '-w']);
/** Inline code is allowed only without these (modules, files, processes, network, dynamic code). */
const INLINE_UNSAFE_RE = /\b(import|require|from|open|Path|pathlib|os|fs|sys|io|shutil|glob|process|child|globalThis|eval|exec|compile|__import__|Function|system|spawn|fetch|XMLHttpRequest|http|https|net|socket|Deno|Bun|File|Dir|write|mkdir|touch|unlink|remove|rename|chmod|chown|symlink|link|copy|move|IO|Kernel|`|%x|tell|application|do)\b|\$\(|`/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'deno', 'bun', 'php', 'osascript']);
/** Inline code that deletes files, writes outside, runs processes or talks to the network: not judged, the owner is asked. */
const RISKY_CODE_RE = /\b(rmtree|unlink|rmdir|remove|rmSync|rm\s*\(|writeFile|appendFile|write_text|write_bytes|open\s*\([^)]*['"][wa]|subprocess|child_process|exec(Sync|File)?\s*\(|spawn|system\s*\(|popen|requests\.(post|put|patch|delete)|fetch\s*\(|urllib|http\.request|https\.request|socket|do shell script|chmod|chown|rename)/i;

/**
 * `import json,sys; d=json.load(sys.stdin); print(…)`: a python one-liner that only imports json/sys/re and uses sys for
 * stdin/argv reads what it is piped and prints. Returns the code with that import and those uses taken out, for the usual
 * check; anything else (other sys use, dunders, getattr) is left in, so it still asks.
 */
function pythonStdinOnly(code: string): string {
  const m = /^\s*import\s+(?:json|sys|re)(?:\s*,\s*(?:json|sys|re))*\s*(?:;|\n)/.exec(code);
  if (!m) return code;
  const rest = code.slice(m[0].length);
  if (/__|\b(?:getattr|setattr|vars|globals|locals|breakpoint|help|input)\b/.test(rest)) return code;
  return rest.replace(/\bsys\.(?:stdin|argv)\b/g, '_');
}

/** `$(…)`, `<(…)`, `>(…)` and backticks: commands of their own. */
const SUBST_RE = /(?:\$|[<>])\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g;

/** `gh auth token` handed straight to gh or git (`GH_TOKEN=$(gh auth token)`, a git credential helper that echoes `password=$(gh auth token)`). */
const GH_TOKEN_CALL = String.raw`\$\(\s*gh\s+auth\s+token(?:\s+--(?:user|hostname)(?:\s+|=)[\w.-]+)*\s*\)`;
const TOKEN_NAMES = String.raw`(?:GH_TOKEN|GITHUB_TOKEN)`;
/** Only as a command's own leading assignment (`GH_TOKEN=$(…) gh …`, `export GH_TOKEN=$(…); gh …`), never as an argument (`echo GH_TOKEN=$(…)`). */
const TOKEN_ENV_RE = new RegExp(String.raw`(^|[;&|(\n]\s*)((?:export\s+)?${TOKEN_NAMES}=)"?${GH_TOKEN_CALL}"?(?=[\s;&|)]|$)`, 'g');
/** The standard one-shot git helper after clearing the configured ones (nothing else may store the token), single-quoted (no early expansion). */
const TOKEN_GIT_HELPER_RE = new RegExp(String.raw`\bgit\s+-c\s+credential\.helper=(?:''|"")?\s+-c\s+'credential\.helper=!f\(\)\s*\{\s*echo\s+"?username=[\w.-]+"?;\s*echo\s+"?password=${GH_TOKEN_CALL}"?;?\s*\};\s*f'\s+`, 'g');
const HELPER_MARK = 'git __gh_helper__ ';
/** Read-only gh commands that only talk to GitHub's API (`gh api` as a GET on a relative path): nothing that opens a browser or editor, runs git, or reaches another host. */
const GH_SAFE_RE = /^gh\s+(?:pr\s+(?:list|view|diff|checks|status)|run\s+(?:list|view|watch)|issue\s+(?:list|view|status)|repo\s+(?:view|list)|api|workflow\s+(?:list|view)|release\s+(?:list|view)|label\s+list|search\s+(?:prs|issues|repos|code|commits)|status|cache\s+list)(?=\s|$)(?![^]*(?:--hostname|--web|--editor|--checkout|--browser|\s-[a-zA-Z]*[we]\b|\s-[a-zA-Z]*[XfF]|--method|--field|--raw-field|--input|:\/\/))/;
/**
 * Where gh goes when no repository is named: it infers the host from the workspace's remotes (and GH_HOST/GH_REPO).
 * True only when every remote is github.com, nothing rewrites URLs, and no host is set in the environment.
 */
const ghEnvHostOk = (env: NodeJS.ProcessEnv = process.env) =>
  !(env.GH_HOST && env.GH_HOST !== 'github.com') && !(env.GH_REPO && !/^[\w.-]+\/[\w.-]+$/.test(env.GH_REPO));

export function ghHostIsGitHub(cwd: string, home?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!ghEnvHostOk(env)) return false;
  let out: string;
  try {
    out = execFileSync('git', ['-C', cwd, 'config', '--get-regexp', String.raw`^(remote\..*\.(url|pushurl)|url\..*\.(insteadof|pushinsteadof))$`], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      env: home ? { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') } : process.env,
    });
  } catch { return false; }
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean).map(configRow);
  if (rows.length === 0 || rows.some(([k]) => k.startsWith('url.'))) return false;
  return rows.every(([, v]) => /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.\/-]+$/.test(v));
}

/** No other host named: every `--repo`/`-R` value and positional repository is a plain `owner/name` (github.com). */
function ghRepoArgsPlain(cmd: string): boolean {
  const words = cmd.split(/\s+/);
  // a positional `HOST/OWNER/REPO` (or any word naming another GitHub host)
  if (words.some((w) => /^[\w-]+(\.[\w-]+)+\/[^/]+\/|localhost|ghe\.com|ghe\.io/i.test(w))) return false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w) continue;
    if (!/^(-R|--repo)/.test(w) && !/^-[a-zA-Z]*R/.test(w)) continue;
    const value = w === '-R' || w === '--repo' ? words[++i] : /^--repo=(.*)$/.exec(w)?.[1];
    if (!value || !/^[\w.-]+\/[\w.-]+$/.test(value)) return false;
  }
  return true;
}

/** Text filters on gh's output, with plain options only (no script files, no programs to run). */
const FILTER_RE = /^(?:(?:tail|head)(?:\s+(?:-n\s*\d+|-c\s*\d+|-\d+|\d+|-[fqv]))*|wc(?:\s+-[lwcm]+)?|grep(?:\s+-[EiFvnocwxh]+)*\s+[\w.:/=,@#%+-]+)$/;
/** The helper only for a push (or ls-remote) to GitHub: `origin` named (checked below) or a github.com URL, never a remote picked by git. */
const HELPER_GIT_RE = /^git __gh_helper__ (?:fetch(?:\s+(?:-q|-v|--quiet|--verbose|--prune|-p|--tags|--no-tags|--no-recurse-submodules))*\s+origin(?:\s+[\w.\/:+][\w.\/:+-]*)*|push(?:\s+(?:-q|-u|-v|--quiet|--verbose|--set-upstream|--tags|--no-recurse-submodules))*\s+(?:origin|https:\/\/github\.com\/[\w.\/-]+)(?:\s+[\w.\/:+][\w.\/:+-]*)*|ls-remote(?:\s+(?:-q|--quiet|--heads|--tags|--refs))*\s+(?:origin|https:\/\/github\.com\/[\w.\/-]+)(?:\s+[\w.\/*][\w.\/*-]*)*)(?:\s+(?:2>&1|[12]?>\s*\/dev\/null))*$/;
const GITHUB_HTTPS_RE = /^https:\/\/github\.com\/[\w.\/-]+$/;

/** One `git config --get-regexp` line: a key with no value prints no space. */
const configRow = (l: string) => { const k = l.indexOf(' '); return k < 0 ? [l.toLowerCase(), ''] as const : [l.slice(0, k).toLowerCase(), l.slice(k + 1).trim()] as const; };

/** What `gh auth setup-git` writes: gh's own helper for github.com (it answers only for its hosts and stores nothing). */
const ghSetupGitHelper = (key: string, value: string) =>
  /^credential\.https:\/\/(gist\.)?github\.com\.helper$/.test(key) && (value === '' || /^!(\/[\w.\/-]+\/)?gh auth git-credential$/.test(value));

/**
 * True only when git itself (every config scope: system, global, repo, worktree) says every URL of `origin` is
 * https://github.com/… and nothing rewrites URLs. Anything unreadable counts as no.
 */
export function originIsGitHub(cwd: string, home?: string): boolean {
  let out: string;
  try {
    out = execFileSync('git', ['-C', cwd, 'config', '--get-regexp', String.raw`^(remote\.origin\.(url|pushurl)|url\..*\.(insteadof|pushinsteadof)|credential\..+\.helper|submodule\..+|push\.recursesubmodules)$`], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      env: home ? { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') } : process.env,
    });
  } catch { return false; }
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean).map(configRow);
  // URL rewrites, or a helper bound to a URL (the empty reset does not clear those): no
  if (rows.some(([k, v]) => k.startsWith('url.') || (k.startsWith('credential.') && !ghSetupGitHelper(k, v)))) return false;
  // submodules carry the helper to their own remotes
  if (rows.some(([k]) => k.startsWith('submodule.') || k === 'push.recursesubmodules') || fs.existsSync(path.join(cwd, '.gitmodules'))) return false;
  const urls = rows.filter(([k]) => k === 'remote.origin.url' || k === 'remote.origin.pushurl').map(([, v]) => v.replace(/\.git$/, ''));
  return urls.length > 0 && urls.every((u) => GITHUB_HTTPS_RE.test(u));
}

/** Shell tracing, or the variable named again, or the environment read or dumped. */

/** Where a PR merges: its base, and the repository's default branch (the production one, whatever its name). */
export interface PrTarget { base: string; defaultBranch?: string }

/** Looked up afresh on every ask (a PR's base can change between two asks); short timeouts, as the policy is synchronous. */
function defaultPrBase(sel: string | undefined, repo: string | undefined, cwd: string, ghUser?: string): PrTarget | null {
  return lookupPr(sel, repo, cwd, ghUser);
}

function lookupPr(sel: string | undefined, repo: string | undefined, cwd: string, ghUser?: string): PrTarget | null {
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // only the token account may change who asks; nothing else from the daemon's environment picks the repository
    delete env.GH_REPO;
    delete env.GH_HOST;
    if (ghUser) env.GH_TOKEN = execFileSync('gh', ['auth', 'token', '--user', ghUser], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const run = (args: string[]) => execFileSync('gh', args, { cwd, env, encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [base, url] = run(['pr', 'view', ...(sel ? [sel] : []), ...(repo ? ['--repo', repo] : []), '--json', 'baseRefName,url', '-q', '.baseRefName + " " + .url']).split(' ');
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(url ?? '');
    if (!base || !/^[\w./-]+$/.test(base) || !m) return null;
    const def = run(['repo', 'view', m[1]!, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']);
    if (!/^[\w./-]+$/.test(def)) return null;
    return { base, defaultBranch: def };
  } catch {
    return null;
  }
}

/**
 * `gh pr merge …`: into the default branch (or main/master/production/release) is a production release and asks; into
 * qa/dev it goes on. Only the plain form is judged (a PR number, a merge method, --delete-branch/--auto, --repo
 * owner/name); anything else (other options, bundled flags, --admin) asks.
 */
export function prMergeReason(args: string[], ctx: PolicyContext, branchMoved = false): string | null {
  let sel: string | undefined;
  let repo: string | undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === '-R' || a === '--repo') { repo = args[k + 1] ?? ''; k++; continue; }
    if (a.startsWith('--repo=')) { repo = a.slice(7); continue; }
    if (/^(--squash|--merge|--rebase|-s|-m|-r|--delete-branch|-d|--auto)$/.test(a)) continue;
    if (a.startsWith('-')) return '병합 옵션을 확인해야 해요.';
    if (sel !== undefined) return '어느 PR을 병합하는지 확인이 필요해요.';
    sel = a;
  }
  if ((sel !== undefined && !/^\d{1,7}$/.test(sel)) || (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo))) return '어느 PR을 병합하는지 확인이 필요해요.';
  // no number means the checked-out branch's PR: after a checkout/switch/cd on this line we cannot know which one
  if (!sel && branchMoved) return '어느 PR을 병합하는지 확인이 필요해요.';
  const t = (ctx.prBase ?? defaultPrBase)(sel, repo, ctx.cwd, ctx.ghUser);
  if (!t) return '어느 브랜치로 병합하는지 확인하지 못했어요.';
  return DEFAULT_BRANCHES.has(t.base) || t.base === t.defaultBranch ? `운영 배포예요 (${t.base}로 병합).` : null;
}

/**
 * `gh workflow run …`: what a dispatched workflow deploys cannot be told from the command (its `--ref` picks the
 * revision, not the destination), so it stays the owner's call. QA deploys go through merges into qa; CI re-runs
 * (`gh run rerun`) go on.
 */
export function workflowRunReason(_args: string[]): string | null {
  return '워크플로를 직접 실행해요 (어디에 배포하는지 확인이 필요해요).';
}

/** The value of a text option (title, body, jq filter, json fields…) in plain quotes: no expansion can happen in it. */
const TEXT_ARG_RE = /(\s(?:--title|--body|--jq|--json|--template|--subject|--message|-[tbqm]))(?:\s+|=)("(?:[^"$`\\!\n]|\\")*"|'[^'\n]*')/g;

/**
 * gh commands that are the agent's own work on GitHub up to QA (PRs, issues, CI re-runs, merges whose base is then
 * checked): the token may go to them. No file bodies (`--body-file`), editors or browsers.
 */
const GH_COLLAB_RE = /^gh\s+(?:pr\s+(?:create|comment|edit|review|ready|merge|close|reopen)|issue\s+(?:create|comment|edit|close|reopen)|run\s+(?:rerun|cancel))(?=\s|$)(?![^]*(?:--hostname|--web|--editor|--browser|--body-file|--admin|\s-[a-zA-Z]*[weF]\b|:\/\/))/;

const TOKEN_LEAK_RE = /\bset\s+(-[a-zA-Z]*x|-o\s+xtrace)|\b(bash|sh|zsh)\s+-[a-zA-Z]*x|BASH_XTRACEFD|\b(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GH_HOST)\b(?!=x\b)|\b(export|declare|typeset)\s+-[a-zA-Z]*p\b|\bset\s*($|[|>;&])|\b(printenv|env|compgen|getenv|environ)\b|process\.env|ENV\[|\/proc\/|\bps\s/;

/**
 * Only the token's hand-off to gh/git is rewritten to a placeholder; the rest of the line is judged as usual.
 * Every command the token can reach must take it straight to GitHub: a gh command, a text filter on its output,
 * or git with the helper sending to GitHub. Anything else on the line keeps the secret check.
 */
export function withoutTokenHandoff(text: string, ctx: PolicyContext): string {
  // commands before the first hand-off that only wait or read (`sleep 20;`, `cat log | tail -5;`, `git diff --stat;`) change
  // nothing the hand-off checks read: they are left to the usual rules
  const lead = text.slice(0, readOnlyLead(text));
  // `git -C dir -c credential.helper=… push` is the helper run in that folder
  const body = text.slice(lead.length).replace(/^git\s+-C\s+([\w.\/@+-]+)\s+(?=-c\s+credential\.helper=)/, 'cd $1 && git ');
  // what runs after the last command the token was handed to (`; echo $?`, `&& sed …`) never sees it when it was not
  // exported, and runs once that command is done: it is left to the usual rules
  const cut = tokenTailStart(body);
  const head = body.slice(0, cut);
  // the rest may still read a token the shell already holds (`echo "$GH_TOKEN"`, `env`)
  if (TOKEN_LEAK_RE.test(body.slice(cut)) || /\bgh\s+auth\b/.test(body.slice(cut))) return text;
  const r = handoffCore(head, ctx);
  return r === head ? text : lead + r + body.slice(cut);
}

const LEAD_VERBS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'ls', 'jq', 'sort', 'cut', 'tr', 'diff', 'stat', 'file', 'pwd', 'true']);

/** Length of the commands before the first token hand-off that only wait or read (0 when any other command is there). */
function readOnlyLead(text: string): number {
  const uses = [...text.matchAll(TOKEN_ENV_RE), ...text.matchAll(TOKEN_GIT_HELPER_RE), ...text.matchAll(/\bgit\s+-C\s+[\w.\/@+-]+\s+-c\s+credential\.helper=/g)];
  if (!uses.length) return 0;
  const first = Math.min(...uses.map((m) => m.index! + (m[1]?.length ?? 0)));
  // the last `;`/`&&` before it, outside quotes
  let quote: string | null = null;
  const cuts: number[] = [];
  for (let i = 0; i < first; i++) {
    const c = text[i]!;
    if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = null; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '$' || c === '(' || c === ')' || c === '<' || c === '>' || c === '\n') return 0;
    if (c === ';') cuts.push(i + 1);
    else if (c === '&' && text[i + 1] === '&') { cuts.push(i + 2); i++; }
  }
  // the longest run of such commands (`sleep 20; cd /repo && GH_TOKEN=…`: the `cd` stays with the hand-off)
  for (const cut of cuts.reverse()) if (readOnlyRun(text.slice(0, cut))) return cut + (/^\s*/.exec(text.slice(cut))?.[0].length ?? 0);
  return 0;
}

function readOnlyRun(text: string): boolean {
  for (const seg of segments(text)) {
    // (git is not among them: a repository's config can make even `git diff` run a helper)
    if (/^sleep\s+\d+(?:\.\d+)?[smh]?$/.test(seg)) continue;
    const w = words(seg);
    const verb = w[0] ?? '';
    // separate programs that only read (no shell builtin that could set a variable, like `printf -v PATH …`)
    if (!LEAD_VERBS.has(verb) || !readOnlyCommand(verb, w.slice(1))) return false;
  }
  return true;
}

/** Where the commands after the last inline token hand-off start (the end of the line when there are none, or it is exported). */
function tokenTailStart(text: string): number {
  const uses = [...text.matchAll(TOKEN_ENV_RE), ...text.matchAll(TOKEN_GIT_HELPER_RE)];
  if (!uses.length || uses.some((m) => /export/.test(m[0]))) return text.length;
  let i = Math.max(...uses.map((m) => m.index! + m[0].length));
  let quote: string | null = null;
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '\\') { i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === ';' || c === '\n' || (c === '&' && text[i + 1] === '&') || (c === '|' && text[i + 1] === '|'))) return i;
  }
  return text.length;
}

function handoffCore(text: string, ctx: PolicyContext): string {
  const out = text.replace(TOKEN_ENV_RE, '$1$2x').replace(TOKEN_GIT_HELPER_RE, HELPER_MARK);
  if (out === text || TOKEN_LEAK_RE.test(out) || /\bgh\s+auth\b/.test(out)) return text;
  // the text of a title/body/jq/json option in plain quotes runs nothing (no $, backticks or escapes in it): judged as a word
  const plain = out.replace(TEXT_ARG_RE, '$1 Q')
    // a quoted pattern given to grep (`| grep -v "^remote:"`) is a word too: grep only reads it
    .replace(/(\bgrep(?:\s+-[EiFvnocwxh]+)*\s+)("[^"$`\\!\n]*"|'[^'\n]*')/g, '$1Q');
  // no quoting, substitution, grouping, globbing or background jobs left to hide a command in: plain words and && ; | only
  if (/["'`$\\(){}*?[\]~!]/.test(plain) || /&/.test(plain.replace(/&&|[0-9]?>&[0-9]/g, ''))) return text;
  // where each command runs (`cd /repo && …` moves the rest of the line)
  let cwd = ctx.cwd;
  // once exported, every later command of the line has the token in its environment
  let exported = false;
  // before the token is used, nothing but `cd` may run: an earlier command could change the remotes the checks read
  let used = false;
  let between = false;
  // every command on the line must be one of these: nothing else may set up the environment or receive the token
  // the line in commands and the operators between them (`cd` moves the rest only when everything up to it and the
  // operator right after it is `&&`: in a pipe or after `||`/`;` it may not have run, or ran elsewhere)
  const parts = plain.split(/(&&|\|\||[;|\n])/);
  let allAnd = true;
  for (let pi = 0; pi < parts.length; pi += 2) {
    const raw = parts[pi]!;
    const before = pi > 0 ? parts[pi - 1] : undefined;
    const after = parts[pi + 1];
    if (before !== undefined && before !== '&&') allAnd = false;
    const seg = raw.trim();
    if (!seg) continue;
    const cd = /^cd\s+([\w.\/@+-]+)$/.exec(seg);
    if (cd) {
      if (!allAnd || after !== '&&') return text;
      cwd = path.resolve(cwd, cd[1]!);
      continue;
    }
    const here: PolicyContext = { ...ctx, cwd };
    if (new RegExp(String.raw`^export\s+${TOKEN_NAMES}=x$`).test(seg)) { exported = true; used = true; continue; }
    const inline = new RegExp(String.raw`^${TOKEN_NAMES}=x\s+(?=\S)`).test(seg);
    // `timeout 580 gh …` only bounds how long it runs
    const cmd = seg.replace(new RegExp(String.raw`^${TOKEN_NAMES}=x\s+(?=\S)`), '').replace(/^timeout\s+\d+[smhd]?\s+(?=gh\s)/, '');
    // a command the token never reaches (no export before it, not handed to it): judged by the usual rules afterwards
    if (!exported && !inline && !cmd.startsWith('git __gh_helper__')) {
      if (!used || /=/.test(cmd.split(/\s/)[0] ?? '') || /^(export|declare|typeset|readonly|local)\b/.test(cmd)) return text;
      between = true;
      continue;
    }
    // a command run between two uses could change what the next use's checks read
    if (between) return text;
    used = true;
    if (/=/.test(cmd.split(/\s/)[0] ?? '')) return text;
    if (cmd.startsWith('git __gh_helper__')) {
      if (!HELPER_GIT_RE.test(cmd) || !originIsGitHub(here.cwd, here.home)) return text;
      continue;
    }
    // a repository named with a host (`--repo other.host/o/r`) would take the token elsewhere
    if ((GH_SAFE_RE.test(cmd) || GH_COLLAB_RE.test(cmd)) && ghRepoArgsPlain(cmd)) {
      // gh api/search/status go to github.com unless GH_HOST says otherwise; the rest infer the host from the remotes
      const hostFree = /^gh\s+(api|search|status)(?=\s|$)/.test(cmd) || /(^|\s)(-R|--repo)(\s|=)/.test(cmd);
      if (hostFree ? !ghEnvHostOk() : !ghHostIsGitHub(here.cwd, here.home)) return text;
      continue;
    }
    if (FILTER_RE.test(cmd)) continue;
    return text;
  }
  return out.replaceAll(HELPER_MARK, 'git ');
}

/** Why a shell command needs the owner, or null when it is routine workspace work. */
export function commandReason(cmd: string, ctx: PolicyContext, depth = 0): string | null {
  // the account a token is handed from (`gh auth token --user x`): PR lookups go as it
  const user = depth === 0 ? /\bgh\s+auth\s+token\b[^)]*?--user(?:\s+|=)([\w.-]+)/.exec(cmd)?.[1] : undefined;
  if (user && !ctx.ghUser) ctx = { ...ctx, ghUser: user };
  const start = ctx;
  // here-document bodies are input to one command, not more commands: judged with the command they feed
  const { text: bare, docs } = extractHeredocs(cmd.trim());
  const text = depth === 0 ? withoutTokenHandoff(bare, ctx) : bare;
  if (!text) return null;
  if (depth > 4) return '여러 겹으로 감싼 명령이라 내용을 확인해야 해요.';
  // command substitutions run too: judge their contents
  for (const m of text.matchAll(SUBST_RE)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (inner) {
      const r = commandReason(inner, ctx, depth + 1);
      if (r) return r;
    }
  }
  if (SECRET_RE.test(stripPublicSystemCaPaths(text)) || hasBareEnvOrPrintenvVerb(text)) return '비밀 정보(키·토큰·인증 파일)에 닿는 명령이에요.';
  if (DB_DROP_RE.test(text)) return '데이터베이스를 지우는 명령이에요.';
  if (SYSTEM_RE.test(text.replace(DEVICE_POWER_RE, '$1$2device-power'))) return '이 컴퓨터의 시스템 설정이나 전역 설치를 바꾸는 명령이에요.';
  if (OUTWARD_RE.test(text)) return '배포·게시·전송처럼 밖으로 나가는 명령이에요.';
  if (networkWrite(text)) return '외부 서버로 데이터를 보내는 요청이에요.';
  // the branch may change inside this very line: a later implicit push cannot trust the branch we knew
  let branchMoved = false;
  // `cd` moves the following commands: track where they run
  let here: PolicyContext = ctx;
  // after `cd` out of the workspace, only reading commands may follow on the same line (`cd ~/x && ls`)
  let outside = !!ctx.anywhere && rootPlace(ctx.cwd, ctx);
  // here-documents judged with their command; any left over (a function body, a skipped form) are judged as commands
  const checked = new Set<number>();
  for (const seg of segments(text)) {
    // after a `cd`, a substitution runs from the new place: judge it there too (`cd ~ && echo "$(rm -rf Documents)"`)
    if (here !== start) {
      for (const m of seg.matchAll(SUBST_RE)) {
        const inner = (m[1] ?? m[2] ?? '').trim();
        const r = inner ? commandReason(inner, here, depth + 1) : null;
        if (r) return r;
      }
    }
    // redirections that write outside the workspace (`> ~/.zshrc`), whatever the command
    // a quoted word on its own is text (`sed 's/x/<id>/g'`); a quote inside a word may be part of a target (`."/../etc/x"`)
    const unquoted = seg.replace(/(>\|?\s*)?('[^']*'|"(?:[^"\\]|\\.)*")/g, (q, r, _x, at: number) => (r || (at > 0 && !/\s/.test(seg[at - 1]!)) ? q : "''"));
    for (const m of unquoted.matchAll(/(?:(?:^|[^<>&\d])\d?|&)>>?\|?\s*([^\s;&|]+)/g)) {
      const dest = m[1]!.replace(/^["']|["']$/g, '');
      if (dest.startsWith('&')) continue;
      if (outside && dest !== '/dev/null') return '작업 폴더 밖의 파일에 쓰는 명령이에요.';
      if (dest.includes('$') || !insideWorkspace(dest, here)) return '작업 폴더 밖의 파일에 쓰는 명령이에요.';
    }
    let w = words(seg.replace(/\d*<<-?__HD\d+__/g, " "));
    // shell control words (`if x; then …; fi`, `while …; do …; done`, `{ …; }`, `( … )`, `! cmd`): judge the command they carry
    while (w.length && /^(if|then|else|elif|while|until|do|!|\{|\(|time)$/.test(w[0]!)) w = w.slice(1);
    if (w.length && /^\(/.test(w[0]!)) w = [w[0]!.slice(1), ...w.slice(1)].filter(Boolean);
    if (!w.length || /^(fi|done|esac|\}|\)|;;)$/.test(w[0]!)) continue;
    if (/^(for|case|select|function)$/.test(w[0]!) || /^\w+\(\)$/.test(w[0]!)) continue;
    // `cd /elsewhere && …`, `git -C /elsewhere …`, `env FOO=1 cmd`: look at the real verb
    let i = 0;
    let assigned = false;
    // wrappers (`env FOO=1`, `timeout --signal=TERM 60`, `nice -n 5`): skip them with their options to the real program
    for (;;) {
      const x = w[i];
      if (x === undefined) break;
      if (/^\w+=/.test(x)) { assigned = true; i++; continue; }
      if (!WRAPPERS.has(x)) break;
      i++;
      while (i < w.length && w[i]!.startsWith('-')) {
        const opt = w[i]!;
        // `env -C dir` / `--chdir=dir`: the program runs there
        const chdir = opt === '-C' || opt === '--chdir' ? w[i + 1] : opt.startsWith('--chdir=') ? opt.slice(8) : /^-C./.test(opt) ? opt.slice(2) : undefined;
        if (chdir !== undefined && (x === 'env' || opt.startsWith('--chdir'))) {
          if (!chdir || chdir.includes('$') || !insideWorkspace(chdir, here, { place: true })) return '작업 폴더 밖에서 실행하는 명령이에요.';
          here = { ...here, cwd: path.resolve(here.cwd, expandHome(chdir, here.home ?? os.homedir())), extraDirs: [here.cwd, ...(here.extraDirs ?? [])] };
          // same rule as `cd`: home, / and /Users are look-only places
          if (here.anywhere && rootPlace(here.cwd, here)) outside = true;
        }
        i += WRAPPER_VALUE_OPTS.has(opt) || opt === '--chdir' ? 2 : 1;
      }
      if (x === 'timeout' && /^\d/.test(w[i] ?? '')) i++;
      if (x === 'env') while (i < w.length && /^\w+=/.test(w[i]!)) { assigned = true; i++; }
    }
    const verb = (w[i] ?? '').replace(/^.*\//, '');
    if (/^(sudo|doas|su|pkexec|runas)$/.test(verb)) return '관리자 권한으로 실행하는 명령이에요.';
    const args = w.slice(i + 1);
    const ctx = here;
    for (const hm of seg.matchAll(/<<-?__HD(\d+)__/g)) {
      checked.add(Number(hm[1]));
      const doc = docs[Number(hm[1])];
      // piped on (`cat <<EOF | bash`): the next program gets the body too
      // the program the output is piped on to (`| head`), or '?' when it cannot be told (`>(bash)`, `| sudo …`)
      // every program down the pipe (`| cat | bash`): the first that is not a plain reader is the one that counts
      const to = new RegExp(String.raw`<<-?__HD${hm[1]}__[^\n]*?(?<!\|)\|(?!\|)([^\n;&]*(?:\|(?!\|)[^\n;&]*)*)`).exec(text.replace(/\\\n/g, ' '));
      const consumers = to ? to[1]!.split('|').map((c) => (words(c)[0] ?? '?').replace(/^.*\//, '') || '?') : [];
      const piped = /[<>]\(/.test(seg) || (to && /[<>]\(/.test(to[1]!)) ? '?' : to ? (consumers.find((c) => !HEREDOC_DATA_VERBS.has(c)) ?? consumers[0] ?? '?') : undefined;
      const r = doc ? heredocReason(doc, verb, args, ctx, depth, piped) : null;
      if (r) return r;
      // a body written to a file that the same line goes on to name (`cat > run.sh <<EOF … bash run.sh`) may be run: judged as commands
      if (doc) {
        const outs = [...seg.matchAll(/>>?\|?\s*([^\s;&|<>]+)/g)].map((m) => m[1]!).concat(verb === 'tee' ? args.filter((a) => !a.startsWith('-')) : []);
        const rest = text.slice(text.indexOf(hm[0]) + hm[0].length);
        const written = outs.map((o) => path.basename(o.replace(/["']/g, ''))).filter((b) => b && !/^(null|stdout|stderr)$/.test(b));
        // named again, or anything that runs a script follows (`bash run.*`, `./x`, `source …`)
        if (written.length && (written.some((b) => rest.includes(b)) || /(^|[\s;&|(])(bash|sh|zsh|dash|ksh|fish|source|\.|exec|eval|python\d*(\.\d+)?|node|perl|ruby|php|osascript|make)(\s|$)|(^|[\s;&|(])\.?\.?\/[^\s]*/.test(rest))) {
          const r2 = commandReason(doc.body, ctx, depth + 1);
          if (r2) return r2;
        }
      }
    }
    if (outside && verb !== 'cd' && verb !== 'pushd') {
      // a variable set for the program (GIT_CONFIG_*, PAGER, LESSOPEN …) can make a reader run something: not routine
      // a substitution (`$(…)`, backticks, `<(…)`) runs a command of its own from here: judged nowhere else, so it asks
      if (assigned || /\$\(|`|[<>]\(/.test(seg) || !readOnlyCommand(verb, args)) return '작업 폴더 밖으로 이동해서 실행하는 명령이에요.';
      continue;
    }
    // a sed script file may write anywhere (`w ~/.zshrc`, `e cmd`) and we cannot see it
    if (verb === 'sed' && args.some((x) => /^-[a-zA-Z]*f/.test(x) || x.startsWith('--file'))) return '내용을 볼 수 없는 sed 스크립트 파일을 실행해요.';
    if (/^(curl|wget|http|https|xh)$/.test(verb) && networkWrite([verb, ...args.map((a) => (/\s/.test(a) ? `'${a}'` : a))].join(' '))) return '외부 서버로 데이터를 보내는 요청이에요.';
    if (SHELLS.has(verb)) {
      const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      if (ci >= 0) {
        const r = commandReason(args[ci + 1] ?? '', ctx, depth + 1);
        if (r) return r;
        continue;
      }
      // a script file runs whatever it holds: fine inside the workspace
      const script = args.find((a) => !a.startsWith('-'));
      if (script && !insideWorkspace(script, ctx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (verb === 'eval' || verb === 'source' || verb === '.') {
      if (verb === 'eval') {
        const r = commandReason(args.join(' '), ctx, depth + 1);
        if (r) return r;
      } else if (args[0] && !insideWorkspace(args[0], ctx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (INTERPRETERS.has(verb.replace(/\d+(\.\d+)*$/, '')) || INTERPRETERS.has(verb)) {
      const ci = args.findIndex((a) => a === '-c' || a === '-e' || a === '--eval' || a === '-p' || a === '--print');
      if (ci >= 0) {
        const code = args[ci + 1] ?? '';
        // only plainly harmless one-liners go on (arithmetic, printing, JSON): anything that imports, opens or calls out asks
        const judged = /^python/.test(verb) ? pythonStdinOnly(code) : code;
        if (RISKY_CODE_RE.test(code) || INLINE_UNSAFE_RE.test(judged)) return '파일을 지우거나 바꾸거나 밖으로 보낼 수 있는 코드를 바로 실행해요.';
        continue;
      }
      const script = args.find((a) => !a.startsWith('-'));
      if (script && pathLike(script) && !insideWorkspace(script, ctx)) return '작업 폴더 밖의 스크립트를 실행해요.';
      continue;
    }
    if (verb === 'cd' || verb === 'pushd' || verb === 'popd') {
      const dest = args.find((a) => !a.startsWith('-') || a === '-');
      // bare `cd` is home, `cd -` / `popd` / `$VAR` cannot be known here
      if (verb === 'popd' || !dest || dest === '-' || dest.includes('$') || dest.includes('`')) return '작업 폴더 밖으로 이동해서 실행하는 명령이에요.';
      // outside the workspace: looking around is fine (the rest of the line must only read), changing things asks
      const to = path.resolve(ctx.cwd, expandHome(dest, ctx.home ?? os.homedir()));
      // home, / and /Users are places to look around, not to change things: bare names there are the top folders
      if (outside || !insideWorkspace(dest, ctx, { place: true }) || (ctx.anywhere && rootPlace(to, ctx))) outside = true;
      here = { ...ctx, cwd: to, extraDirs: [ctx.cwd, ...(ctx.extraDirs ?? [])] };
      branchMoved = true;
      continue;
    }
    if (verb === 'git') {
      const r = gitReason(args, ctx, branchMoved);
      if (r) return r;
      const sub = args.find((a) => !a.startsWith('-'));
      if (sub === 'checkout' || sub === 'switch' || sub === 'co' || sub === 'rebase' || sub === 'worktree') branchMoved = true;
      continue;
    }
    if (verb === 'gh' && /^repo$/.test(args[0] ?? '') && /^delete$/.test(args[1] ?? '')) return '저장소를 지우는 명령이에요.';
    if (verb === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
      // the base is looked up before the line runs: any other command on the line (a base edit, a config copy…) could
      // change what it merges, so the merge goes on alone (after a `cd` and the token hand-off only)
      const others = segments(text).map((x) => x.trim()).filter((x) => x && !/^cd\s+[\w./@+-]+$/.test(x) && !new RegExp(String.raw`^export\s+${TOKEN_NAMES}=x$`).test(x));
      // and only `&&` joins it to them (a `cd` in a pipe or after `||` may not move it)
      if (others.length !== 1 || /[|;&\n]/.test(text.replace(/&&/g, ' '))) return '병합은 다른 명령 없이 따로 실행해야 확인할 수 있어요.';
      // a repository/host chosen by the environment (on this line or the daemon's own) is not the one looked up
      if (/\b(GH_REPO|GH_HOST|GH_CONFIG_DIR|GH_ENTERPRISE_TOKEN|GITHUB_REPOSITORY)\b/.test(text) || process.env.GH_REPO || process.env.GH_HOST) return '병합 대상을 바꾸는 환경 변수가 있어요.';
      // a variable set for gh (GH_REPO, GH_HOST…) changes what it merges: only the token hand-off is plain
      if (w.slice(0, i).some((x) => /^\w+=/.test(x) && !/^(GH_TOKEN|GITHUB_TOKEN)=x$/.test(x))) return '병합 대상을 바꾸는 환경 변수가 붙어 있어요.';
      const r = prMergeReason(args.slice(2), ctx, branchMoved);
      if (r) return r;
      continue;
    }
    if (verb === 'gh' && args[0] === 'workflow' && args[1] === 'run') {
      const r = workflowRunReason(args.slice(2));
      if (r) return r;
      continue;
    }
    if (verb === 'find' && args.some((a) => a === '-delete' || /^-(exec|execdir|ok|okdir)$/.test(a))) {
      // the starting points are every operand before the first expression word (`find Documents -delete`, `find . …`);
      // none means the current folder
      // leading options come first (`-H -L -P -E -X -d -s -x`, `-D x`, `-O3`, `-f path`): skip them, keeping `-f` paths
      const roots: string[] = [];
      let j = 0;
      for (; j < args.length; j++) {
        const x = args[j]!;
        if (x === '-f') { if (args[j + 1]) roots.push(args[j + 1]!); j++; continue; }
        if (x === '-D') { j++; continue; }
        if (/^-([HLPEXdsx]+|O\d*)$/.test(x)) continue;
        break;
      }
      const rest = args.slice(j);
      const first = rest.findIndex((a) => a.startsWith('-') || a === '(' || a === '\\(' || a === '!');
      roots.push(...(first < 0 ? rest : rest.slice(0, first)));
      if (!roots.length) roots.push('.');
      if (roots.some((p) => p.includes('$') || p.includes('`') || !insideWorkspace(p, ctx))) return '작업 폴더 밖의 파일을 지우거나 바꾸는 명령이에요.';
      // the commands find runs are judged like any other
      for (let k = 0; k < args.length; k++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(args[k]!)) continue;
        const end = args.findIndex((a, j) => j > k && (a === ';' || a === '\\;' || a === '+'));
        const inner = args.slice(k + 1, end < 0 ? undefined : end).map((a) => (a === '{}' ? 'FILE' : /\s/.test(a) ? `'${a}'` : a)).join(' ');
        const r = commandReason(inner, ctx, depth + 1);
        if (r) return r;
      }
      continue;
    }
    if (WRITE_VERBS.has(verb)) {
      const targets = args.filter((a) => !a.startsWith('-'));
      if (targets.some((t) => t.includes('$') || t.includes('`'))) return '대상 경로를 변수로 정해서 어디를 바꾸는지 알 수 없어요.';
      if (verb === 'rm' && targets.some((t) => t === '/' || t === '~' || t === '*' || t === '.' || t === '..' || /^\/\*?$/.test(t) || /^~\/?\*?$/.test(t) || t === '$HOME')) return '폴더 전체를 지우는 명령이에요.';
      // every operand counts (a bare name may be a symlink leading outside)
      if (targets.some((t) => !insideWorkspace(t, ctx))) {
        return verb === 'rm' || verb === 'rmdir' || verb === 'shred' || verb === 'unlink' || verb === 'trash' ? '작업 폴더 밖의 파일을 지우는 명령이에요.' : '작업 폴더 밖의 파일을 바꾸는 명령이에요.';
      }
      continue;
    }
    // any other program naming a path outside the workspace: only known read-only tools go on without a card
    // (we cannot tell where e.g. `sed -i`, `curl -o`, `tar -x -C` or a build tool writes)
    const outsideArg = args.some((a, idx) => {
      // `--out=/x`, `of=/x`, and short options with the path attached (`-o/x`, `-o~/x`)
      const attached = /^-[A-Za-z]+([/~].*)$/.exec(a);
      const v = attached ? attached[1]! : a.includes('=') ? a.slice(a.indexOf('=') + 1) : a;
      // Public OS/Homebrew CA bundle passed via read-only TLS flags (`--cacert`, `--capath`)
      if (SYSTEM_CA_BUNDLE_EXACT_RE.test(v) && (
        a.startsWith('--cacert=') || a.startsWith('--capath=')
        || (idx > 0 && (args[idx - 1] === '--cacert' || args[idx - 1] === '--capath'))
      )) return false;
      return pathLike(v) && !insideWorkspace(v, ctx);
    });
    if (outsideArg) {
      const readOnly = READ_VERBS.has(verb) && !(verb === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place') || /(^|;)\s*w\s/.test(a)))
        && !(verb === 'sort' && args.some((a) => a === '-o' || a.startsWith('--output')))
        && !(verb === 'find' && args.some((a) => /^-(fprint|fprint0|fprintf|fls|ok|okdir|execdir)$/.test(a)));
      if (!readOnly) return '작업 폴더 밖의 파일을 다룰 수 있는 명령이에요.';
    }
  }
  for (const [n, doc] of docs.entries()) {
    if (checked.has(n)) continue;
    const r = commandReason(doc.body, ctx, depth + 1);
    if (r) return r;
  }
  return null;
}

/** Why the body of a here-document needs the owner, given the command it feeds. */
function heredocReason(doc: HereDoc, verb: string, args: string[], ctx: PolicyContext, depth: number, piped?: string): string | null {
  // output piped on to anything but a plain reader (`| bash`, `| psql`) may run what the body makes
  if (piped && !HEREDOC_DATA_VERBS.has(piped) && (INTERPRETERS.has(verb.replace(/\d+(\.\d+)*$/, '')) || INTERPRETERS.has(verb))) return '코드의 출력을 다른 프로그램이 실행할 수 있어요.';
  // an unquoted delimiter (`<<EOF`) lets the shell run `$(…)` and backticks in the body first
  // nested or quoted parentheses in a substitution are not followed here: an unquoted body with any substitution asks
  if (!doc.quoted && /\$\(|`/.test(doc.body)) return '내용 안에서 실행되는 명령(`$(…)`)이 있어요.';
  if (!doc.quoted) {
    for (const m of doc.body.matchAll(SUBST_RE)) {
      const inner = (m[1] ?? m[2] ?? '').trim();
      const r = inner ? commandReason(inner, ctx, depth + 1) : null;
      if (r) return r;
    }
  }
  if (INTERPRETERS.has(verb.replace(/\d+(\.\d+)*$/, '')) || INTERPRETERS.has(verb)) {
    // `python3 - <<EOF`: the body is the program; with a script or -c it is only that program's input
    // redirections (`> /dev/null`, `2>&1`) are the shell's, not the program's operands
    const own: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (/^(\d*|&)(>>?|<)\|?$/.test(a)) { i++; continue; }
      if (/^(\d*|&)(>>?|<)/.test(a)) continue;
      own.push(a);
    }
    // `-i` reads stdin as more code after the script or -c (`python3 -i -c pass <<EOF`)
    const code = stdinProgram(own) || own.some((a) => /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a) || a === '--interactive');
    if (!code) return null;
    if (!/^(python\d*(\.\d+)*|node)$/.test(verb)) return '파일을 지우거나 바꾸거나 밖으로 보낼 수 있는 코드를 바로 실행해요.';
    return heredocCodeReason(doc.body, ctx);
  }
  // git and gh only where the body is a message: a commit message, a PR/issue body or comment
  const message = (verb === 'git' && args[0] === 'commit' && args.some((a) => a === '-F' || a === '--file=-' || /^-[a-zA-Z]*F$/.test(a)))
    || (verb === 'gh' && /^(pr|issue)$/.test(args[0] ?? '') && /^(create|comment|edit|review)$/.test(args[1] ?? '') && args.some((a) => a === '--body-file' || a === '-F' || a === '--body-file=-'));
  if ((HEREDOC_DATA_VERBS.has(verb) || message) && (!piped || HEREDOC_DATA_VERBS.has(piped))) return null;
  // anything else (a shell, ssh, a database client …) may run the body as commands
  return commandReason(doc.body, ctx, depth + 1);
}

const STDIN_PATH_RE = /^\/(dev\/(stdin|fd\/\d+)|proc\/self\/fd\/\d+)$/;

/** True when an interpreter reads its program from stdin: no script operand before `-` (`python3 - arg`, `node -`). */
function stdinProgram(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // `-`, or stdin under another name (`/dev/stdin`, `/dev/fd/0`): the program is the body
    if (a === '-' || STDIN_PATH_RE.test(a)) return true;
    // `-c code` / `-e code` before the program: the body is only input (after `-` they are the program's arguments)
    if (/^(-c|-e|--eval|-p|--print)$/.test(a) || /^--(eval|print)=/.test(a)) return false;
    if (a === '--') return args[i + 1] === undefined || args[i + 1] === '-' || STDIN_PATH_RE.test(args[i + 1]!);
    if (!a.startsWith('-')) return false;
    // options that take the next word as their value (`-W ignore`, `-X dev`, `-r mod`)
    if (/^(-[WXQr]|--require|--import|--input-type|--conditions|-C|--loader|--experimental-loader|--env-file|--title)$/.test(a)) { i++; continue; }
    // any other option may take a value we do not know of (`--check-hash-based-pycs always`): the body is judged as code
    if (!/^-[bBdEhiIOqsSuvx]+$|^--(version|help|no-warnings|trace-warnings|enable-source-maps|experimental-[\w-]+|no-deprecation|throw-deprecation|pending-deprecation|preserve-symlinks)$/.test(a)) return true;
  }
  return true;
}

/** Programs that only read: they may name paths outside the workspace (secrets are caught earlier). */
const READ_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'wc', 'file', 'stat', 'diff', 'cmp', 'du', 'df',
  'tree', 'jq', 'sort', 'uniq', 'cut', 'tr', 'readlink', 'realpath', 'basename', 'dirname', 'which', 'type', 'echo', 'printf', 'test', '[', 'md5', 'md5sum',
  'shasum', 'sha256sum', 'otool', 'nm', 'strings', 'xxd', 'hexdump', 'od', 'mdls', 'sed', 'column', 'nl', 'fd', 'find']);

/** Git subcommands that only read (no option that writes a file or runs a program). `reflog` only as `reflog [show]`. */

/**
 * Programs that only read, whatever their arguments (after the checks below): a narrower list than READ_VERBS,
 * leaving out tools that write when given a second operand or an output flag (uniq IN OUT, xxd IN OUT, tree -o, fd -x).
 */
const LOOK_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'wc', 'file', 'stat', 'diff', 'cmp', 'du', 'df',
  'jq', 'sort', 'cut', 'tr', 'readlink', 'realpath', 'basename', 'dirname', 'which', 'type', 'echo', 'printf', 'test', '[', 'md5', 'md5sum',
  'shasum', 'sha256sum', 'mdls', 'sed', 'nl', 'find', 'pwd', 'true', ':']);

/** True when the command only reads, wherever it points (secrets were checked on the whole line before). */
export function readOnlyCommand(verb: string, args: string[]): boolean {
  // git runs helpers its repository config names (diff.external, textconv, filters, fsmonitor, pager) even for a
  // plain `git diff`: away from the workspace it is never judged read-only
  if (verb === 'git') return false;
  if (!LOOK_VERBS.has(verb)) return false;
  // `sed -f script` runs commands we cannot see (`w file`)
  // a write / run command in the script, after any address or flag (`1w f`, `/x/w f`, `s/a/b/w f`, `s/a/b/e`, `$W f`)
  if (verb === 'sed' && args.some((a) => /^-[a-zA-Z]*[if]/.test(a) || a.startsWith('--in-place') || a.startsWith('--file')
    || /(^|[\d$/;{}!,\s])\s*[wWe](\s|$|;|})/.test(a))) return false;
  if (verb === 'sort' && args.some((a) => /^-[a-zA-Z]*o/.test(a) || a.startsWith('--output') || a.startsWith('--compress-program'))) return false;
  // `--pre` and `--hostname-bin` name programs ripgrep runs
  if (verb === 'rg' && args.some((a) => a.startsWith('--pre') || a.startsWith('--hostname-bin'))) return false;
  if (verb === 'find' && args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a))) return false;
  return true;
}

function gitReason(args: string[], ctx: PolicyContext, branchMoved0 = false): string | null {
  // global options before the subcommand: -C dir, -c k=v, --git-dir=…
  let branchMoved = branchMoved0;
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if ((a === '-C' || a === '--git-dir' || a === '--work-tree') && args[i + 1]) {
      if (args[i + 1]!.includes('$') || !insideWorkspace(args[i + 1]!, ctx)) return '작업 폴더 밖의 저장소를 다루는 명령이에요.';
      // another repository (a nested one, a submodule): its branch is not the one we know
      branchMoved = true;
      i += 2;
      continue;
    }
    if (a === '-c') {
      // configuration that decides where a push goes (or rewrites remotes) is not judged here
      if (/^(remote\.|push\.|branch\.|url\.|alias\.|core\.(hooksPath|sshCommand|gitProxy)|credential\.)/i.test(args[i + 1] ?? '')) return '푸시 대상이나 원격 설정을 바꿔서 실행하는 git 명령이에요.';
      i += 2;
      continue;
    }
    if (/^-C./.test(a)) {
      const dir = a.slice(2);
      if (dir.includes('$') || !insideWorkspace(dir, ctx)) return '작업 폴더 밖의 저장소를 다루는 명령이에요.';
      branchMoved = true;
      i++;
      continue;
    }
    if (/^--(git-dir|work-tree)=/.test(a)) {
      if (!insideWorkspace(a.split('=')[1] ?? '', ctx)) return '작업 폴더 밖의 저장소를 다루는 명령이에요.';
      branchMoved = true;
    }
    i++;
  }
  const sub = args[i] ?? '';
  const rest = args.slice(i + 1);
  if (sub === 'push') {
    if (rest.some((a) => a === '-f' || a === '--force' || a.startsWith('--force-with-lease') || a === '--force-if-includes' || /^-[a-zA-Z]*f/.test(a) || a === '--mirror')) return '강제 푸시(force push)는 되돌리기 어려워요.';
    if (rest.some((a) => a === '-d' || a === '--delete' || a === '--prune') || rest.some((a) => /^:[^/]/.test(a))) return '원격 브랜치를 지우는 푸시예요.';
    // `--repo=<remote>` / `--repo <remote>` names the remote: every positional is then a refspec
    let repoOpt = false;
    const positional: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k]!;
      if (a === '--repo' || a === '-o' || a === '--push-option' || a === '--receive-pack' || a === '--exec') { if (a === '--repo') repoOpt = true; k++; continue; }
      if (a.startsWith('--repo=')) { repoOpt = true; continue; }
      if (a.startsWith('-')) continue;
      positional.push(a);
    }
    if (positional.some((r) => r.startsWith('+'))) return '강제 푸시(force push)는 되돌리기 어려워요.';
    const specs = repoOpt ? positional : positional.slice(1);
    if (specs.some((r) => r === ':' || r.includes('*'))) return '여러 브랜치를 한꺼번에 푸시할 수 있는 지정이에요.';
    const refspecs = repoOpt ? positional : positional.slice(1);
    const targetsDefault = refspecs.some((r) => {
      const dst = (r.includes(':') ? r.split(':').pop()! : r).replace(/^\+/, '').replace(/^refs\/heads\//, '');
      const implicit = dst === 'HEAD' || dst === '@';
      return r.startsWith('+') || DEFAULT_BRANCHES.has(dst) || (implicit && (branchMoved || !ctx.branch || DEFAULT_BRANCHES.has(ctx.branch)));
    });
    if (targetsDefault) return branchMoved ? '어느 브랜치로 푸시하는지 확인이 필요해요.' : '기본 브랜치(main)로 바로 푸시해요.';
    if (!refspecs.length && (branchMoved || !ctx.branch || DEFAULT_BRANCHES.has(ctx.branch))) return ctx.branch && !branchMoved ? '기본 브랜치(main)로 바로 푸시해요.' : '어느 브랜치로 푸시하는지 확인이 필요해요.';
    if (rest.includes('--all') || rest.includes('--tags')) return '모든 브랜치나 태그를 한꺼번에 푸시해요.';
    return null;
  }
  // `git branch -d` deletes merged branches only (git refuses the rest): routine cleanup; forcing it asks
  if (sub === 'branch' && rest.some((a) => a === '-d' || a === '-D' || a === '--delete' || /^-[a-zA-Z]*[dD]/.test(a))
    && rest.some((a) => a === '-D' || a === '--force' || /^-[a-zA-Z]*[Df]/.test(a))) return '브랜치를 강제로 지우는 명령이에요.';
  if (sub === 'tag' && rest.some((a) => a === '-d' || a === '--delete')) return '태그를 지우는 명령이에요.';
  if (sub === 'remote' && /^(remove|rm|set-url)$/.test(rest[0] ?? '')) return '원격 저장소 설정을 바꾸는 명령이에요.';
  if (sub === 'config' && rest.some((a) => a === '--global' || a === '--system')) return '전역 git 설정을 바꾸는 명령이에요.';
  // local config that decides where a push goes, what runs on git events, or what a command means
  if (sub === 'config') {
    const reading = rest.some((a) => /^(--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--get-urlmatch)$/.test(a));
    const key = rest.find((a) => !a.startsWith('-')) ?? '';
    if (!reading && /^(remote\.|push\.|branch\.|url\.|alias\.|core\.(hooksPath|sshCommand|gitProxy|fsmonitor|editor|pager)|credential\.|include)/i.test(key)) return '푸시 대상이나 실행 동작을 바꾸는 git 설정이에요.';
  }
  if (sub === 'filter-branch' || sub === 'filter-repo') return '저장소 기록 전체를 다시 쓰는 명령이에요.';
  if (sub === 'update-ref' && rest.includes('-d')) return 'git 참조를 지우는 명령이에요.';
  if (sub === 'worktree' && /^(remove|prune)$/.test(rest[0] ?? '') && rest.slice(1).some((a) => pathLike(a) && !insideWorkspace(a, ctx))) return '다른 작업 폴더를 지우는 명령이에요.';
  return null;
}

/** Paths an ask names (edit/read targets), from its title and detail: absolute, ~, and relative ones that look like files. */
export function askPaths(ask: PermissionAsk): string[] {
  // a tool input in JSON names its target in its path fields; the rest is content (a file's text, a comment's `/**`)
  // and is not a place the tool touches
  const named = ask.paths ?? jsonPaths(ask.detail);
  const cands = [ask.title, ...(named ? [] : ask.detail ? ask.detail.split('\n').slice(0, 3) : [])];
  const out: string[] = [];
  for (const c of cands) {
    for (const w of words(c)) {
      const cleaned = w.replace(/^(path|file|위치|file_path|notebook_path)[:=]/i, '').replace(/[,):]+$/, '').replace(/^\(/, '');
      if (!cleaned || /^[a-z]+:\/\//i.test(cleaned)) continue;
      if (cleaned.startsWith('/') || cleaned.startsWith('~') || cleaned.startsWith('$HOME') || cleaned.startsWith('./') || cleaned.startsWith('../') || cleaned === '..'
        || (cleaned.includes('/') && !cleaned.includes(' ')) || /^[\w.@-]+\.[A-Za-z0-9]{1,8}$/.test(cleaned)) out.push(cleaned);
    }
  }
  if (named) out.push(...named);
  return out;
}

/** Path fields of a JSON tool input (`file_path`, `path`, `notebook_path`…), or null when it is not one with them. */
const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'notebook_path', 'notebookPath', 'target_file', 'targetFile', 'TargetFile', 'AbsolutePath', 'DirectoryPath'];
export function jsonPaths(detail?: string): string[] | null {
  if (!detail || !detail.trimStart().startsWith('{')) return null;
  let j: unknown;
  try { j = JSON.parse(detail); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const found = PATH_KEYS.filter((k) => k in o);
  if (!found.length) return null;
  // a path field that is not a plain string: we cannot tell where it writes, so it is judged as the disk root (asks)
  if (found.some((k) => typeof o[k] !== 'string' || !(o[k] as string).trim())) return ['/'];
  return found.map((k) => (o[k] as string).trim());
}

const OUTWARD_TOOL_RE = /(^|[_\W])(send|post|publish|deploy|delete|remove|drop|pay|payment|charge|refund|transfer|email|mail|message|reply|tweet|invite|share|merge|release)([_\W]|$)/i;

/**
 * The auto-mode decision for one ask. `ask` keeps the card (with the reason); `allow` answers it without the owner.
 * Pure: the same ask and context always give the same answer.
 */
/** Folders a confined command may still name: the OS and installed tools (no project data lives there). */
/** Plus the shared scratch folders: scratch files there hold no project data, and asking the owner for them only stalls bots. */
const TOOL_DIRS = ['/opt/homebrew', '/usr/local', '/nix', '/dev', '/tmp', '/private/tmp'];
/** Under `strictCwd`, allow only executable binary folders outside the workspace (standard stdio `/dev/null|stdout|stderr|fd/1|fd/2` come from `insideWorkspace`). */
export const STRICT_EXEC_DIRS = ['/usr/bin', '/bin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin', '/nix'];
/** Homebrew symlink targets under Cellar (`/<prefix>/Cellar/<pkg>/<ver>[/Frameworks/<fw>.framework/Versions/<v>]/bin/...`) or global npm bins (`/<prefix>/[Cellar/<pkg>/<ver>/libexec/]lib/node_modules/<pkg>/bin/...`) allowed when `strictCwd` resolves executable binaries. */
export const STRICT_CELLAR_BIN_RE = /^\/(?:opt\/homebrew|usr\/local)\/(?:Cellar\/[^/]+\/[^/]+(?:\/Frameworks\/[^/]+\.framework\/Versions\/[^/]+)?\/bin|(?:Cellar\/[^/]+\/[^/]+\/libexec\/)?lib\/node_modules\/(?:@[^/]+\/)?[^/]+\/bin)(?:\/|$)/;

export type ConfinedReasonCode =
  | 'escape_or_file_url'
  | 'var_path'
  | 'dir_stack'
  | 'outside_cd'
  | 'outside_path';

export interface ConfinedReasonDetail {
  code: ConfinedReasonCode;
  reason: string;
}

/** Max distinct candidate working directories tracked across `;` / `||` branches before failing closed. */
const MAX_CONFINED_CWDS = 32;
/** Max recursion depth when inspecting nested shell invocations (`sh -c`, `bash -c`, `eval`, `$(...)`). */
export const MAX_NESTED_SHELL_DEPTH = 3;

export const CONFINED_SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
const CONFINED_CD_WRAPPERS = new Set(['builtin', 'command', 'time']);
export const NESTED_SHELL_CMD_WRAPPERS = new Set([
  'env', 'command', 'nohup', 'time', 'nice', 'timeout', 'exec', 'builtin', 'stdbuf', 'caffeinate', 'arch',
]);
const NESTED_SHELL_WRAPPER_LONG_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['--unset', '--chdir']),
  nice: new Set(['--adjustment']),
  timeout: new Set(['--signal', '--kill-after']),
};
const NESTED_SHELL_WRAPPER_SHORT_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['u', 'P', 'C']),
  nice: new Set(['n']),
  timeout: new Set(['s', 'k']),
  stdbuf: new Set(['i', 'o', 'e']),
  exec: new Set(['a']),
  caffeinate: new Set(['t', 'w']),
};
const NESTED_SHELL_VERBS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh']);

export interface ShellWrapperWord {
  value: string;
  outerValue?: string;
  dynamic?: boolean;
}

export interface ShellRedir {
  op: string;
  target: string;
  outerTarget: string;
  dynamic: boolean;
}

export interface SkipShellWrappersResult {
  verbIdx: number;
  queryOnly: boolean;
  sawEnvWrapper: boolean;
  envSplitStrings: string[];
  envChdirs: { value: string; dynamic: boolean }[];
  envChdirWordIndices: number[];
  scriptWordIndices: number[];
  opaque: boolean;
}

/**
 * Single source of truth for skipping leading shell control keywords (`if`/`then`/`do`/`!`),
 * `VAR=val` env assignments, and command wrappers (`env`, `command`, `nohup`, `time`, `nice`,
 * `timeout`, `exec`, `builtin`, `stdbuf`) with their long and bundled short options (`env -P`,
 * `env -iu`, `env -iP`, `env -S<str>`, `env -iS <str>`, `env -C`/`--chdir`, `exec -ca`,
 * `command -v`/`-V`). Used by both `parseShellSegmentsWithNested` and `api-agent.ts`.
 */
export function skipShellWrappers(
  words: readonly ShellWrapperWord[],
  unclosed = false,
): SkipShellWrappersResult {
  const envSplitStrings: string[] = [];
  const envChdirs: { value: string; dynamic: boolean }[] = [];
  const envChdirWordIndices: number[] = [];
  const scriptWordIndices: number[] = [];
  let opaque = false;
  let queryOnly = false;
  let sawEnvWrapper = false;
  let idx = 0;

  const quoteShellArg = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const pushEnvSplitString = (baseStr: string, dynamicBase: boolean, restWords: readonly ShellWrapperWord[], fromIdx: number) => {
    if (dynamicBase || unclosed || restWords.some((rw) => rw.dynamic)) {
      opaque = true;
      return;
    }
    for (let k = fromIdx; k < words.length; k++) scriptWordIndices.push(k);
    const combined = restWords.length > 0
      ? `${baseStr} ${restWords.map((rw) => quoteShellArg(rw.value)).join(' ')}`
      : baseStr;
    if (combined.trim()) envSplitStrings.push(combined);
  };

  while (idx < words.length) {
    const w = words[idx]!;
    const cleaned = w.value.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    if (!cleaned) { idx++; continue; }
    if (CONFINED_SHELL_KEYWORDS.has(cleaned)) { idx++; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) { idx++; continue; }
    const base = path.basename(cleaned);
    if (!NESTED_SHELL_CMD_WRAPPERS.has(base)) break;
    if (base === 'env') sawEnvWrapper = true;

    idx++;
    const longValFlags = NESTED_SHELL_WRAPPER_LONG_VALUE_FLAGS[base];
    const shortValFlags = NESTED_SHELL_WRAPPER_SHORT_VALUE_FLAGS[base];
    let envSplitConsumedRest = false;
    while (idx < words.length) {
      const opt = words[idx]!;
      const val = opt.value;
      if (val === '--') { idx++; break; }
      // POSIX/BSD `env - <cmd>` is a synonym for `env -i <cmd>`.
      if (val === '-') {
        if (base === 'env') { idx++; continue; }
        break;
      }
      if (!val.startsWith('-')) break;
      if (base === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(val)) {
        queryOnly = true;
        return { verbIdx: words.length, queryOnly, sawEnvWrapper, envSplitStrings, envChdirs, envChdirWordIndices, scriptWordIndices, opaque };
      }
      if (base === 'arch') {
        idx++;
        if ((val === '-arch' || val === '-e' || val === '-d' || val === '-u') && idx < words.length) idx++;
        continue;
      }
      if (val.startsWith('--')) {
        if (base === 'env' && (val === '--split-string' || val.startsWith('--split-string='))) {
          if (val.startsWith('--split-string=')) {
            const str = val.slice('--split-string='.length);
            const restWords = words.slice(idx + 1);
            pushEnvSplitString(str, Boolean(opt.dynamic), restWords, idx);
          } else {
            const nextArg = words[idx + 1];
            if (!nextArg) opaque = true;
            else pushEnvSplitString(nextArg.value, Boolean(nextArg.dynamic), words.slice(idx + 2), idx + 1);
          }
          idx = words.length;
          envSplitConsumedRest = true;
          break;
        }
        if (base === 'env' && (val === '--chdir' || val.startsWith('--chdir='))) {
          if (val.startsWith('--chdir=')) {
            envChdirs.push({ value: val.slice('--chdir='.length), dynamic: Boolean(opt.dynamic) });
            envChdirWordIndices.push(idx);
            idx++;
          } else {
            const nextArg = words[idx + 1];
            if (nextArg) {
              envChdirs.push({ value: nextArg.value, dynamic: Boolean(nextArg.dynamic) });
              envChdirWordIndices.push(idx + 1);
            }
            idx += nextArg ? 2 : 1;
          }
          continue;
        }
        idx++;
        if (longValFlags?.has(val) && idx < words.length) idx++;
        continue;
      }
      if (/^-[A-Za-z]/.test(val)) {
        let consumed = false;
        for (let j = 1; j < val.length; j++) {
          const ch = val[j]!;
          if (base === 'env' && ch === 'S') {
            const restStr = val.slice(j + 1);
            if (restStr.length > 0) {
              pushEnvSplitString(restStr, Boolean(opt.dynamic), words.slice(idx + 1), idx);
            } else {
              const nextArg = words[idx + 1];
              if (!nextArg) opaque = true;
              else pushEnvSplitString(nextArg.value, Boolean(nextArg.dynamic), words.slice(idx + 2), idx + 1);
            }
            idx = words.length;
            envSplitConsumedRest = true;
            consumed = true;
            break;
          }
          if (shortValFlags?.has(ch)) {
            const attached = val.slice(j + 1);
            if (attached.length > 0) {
              if (base === 'env' && ch === 'C') {
                envChdirs.push({ value: attached, dynamic: Boolean(opt.dynamic) });
                envChdirWordIndices.push(idx);
              }
              idx++;
            } else {
              const nextArg = words[idx + 1];
              if (base === 'env' && ch === 'C' && nextArg) {
                envChdirs.push({ value: nextArg.value, dynamic: Boolean(nextArg.dynamic) });
                envChdirWordIndices.push(idx + 1);
              }
              idx += nextArg ? 2 : 1;
            }
            consumed = true;
            break;
          }
        }
        if (envSplitConsumedRest) break;
        if (!consumed) idx++;
        continue;
      }
      idx++;
    }
    if (envSplitConsumedRest) break;
    if (base === 'timeout' && idx < words.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(words[idx]!.value)) {
      idx++;
    }
  }

  return { verbIdx: idx, queryOnly, sawEnvWrapper, envSplitStrings, envChdirs, envChdirWordIndices, scriptWordIndices, opaque };
}

/**
 * Splits quote-stripped shell command text into segments while preserving the trailing control operator
 * (`&&`, `||`, `|&`, `;`, `|`, background `&`, `\n`). Does not split on redirection `&` (`2>&1`, `&>`)
 * or POSIX noclobber redirection `>|` (`echo x >| file`).
 */
export function splitConfinedShellOps(text: string): { seg: string; op: string | null }[] {
  const out: { seg: string; op: string | null }[] = [];
  const re = /&&|\|\||(?<!>)\|&|;|(?<!>)\||(?<![<>])&(?![>&])|\n/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ seg: text.slice(last, m.index), op: m[0]! });
    last = m.index + m[0]!.length;
  }
  out.push({ seg: text.slice(last), op: null });
  return out;
}

/**
 * Strips redirection operators (and their targets) from a quote-stripped shell segment and returns
 * whitespace-delimited command words (preserving `VAR=val` assignments intact) with leading `(`/`{`
 * and trailing `)`/`}` trimmed.
 */
export function tokenizeConfinedSegmentWords(seg: string): string[] {
  // Require a word boundary before leading fd digits so `cd dir2>/dev/null` keeps `dir2` intact instead of splitting `2>`.
  const padded = seg.replace(/(?:(?:(?<![^\s;|&()])\d+)?&?>\||(?:(?<![^\s;|&()])\d+|&)?>>|(?:(?<![^\s;|&()])\d+)?[<>]&|(?:(?<![^\s;|&()])\d+)?<>|(?:(?<![^\s;|&()])\d+)?<<<|(?:(?<![^\s;|&()])\d+)?<<-?|(?:(?<![^\s;|&()])\d+|&)?>|(?:(?<![^\s;|&()])\d+)?<)/g, ' $& ');
  const raw = padded.trim().split(/\s+/).filter(Boolean);
  const redirOpRe = /^(?:\d*&?>\||(?:\d+|&)?>>|\d*[<>]&|\d*<>|\d*<<<|\d*<<-?|(?:\d+|&)?>|\d*<)$/;
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]!;
    if (redirOpRe.test(tok)) {
      i++; // skip redirection target
      continue;
    }
    const cleaned = tok.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * Parses a `cd` invocation from whitespace-split command words (preserving `VAR=val` tokens),
 * skipping shell control keywords (`if`/`then`/`else`/`elif`/`do`/`while`/`until`/`!`),
 * `VAR=val` env assignments, and `builtin`/`command`/`time` wrappers (with options such as `-p`, `--`),
 * then skipping POSIX/macOS `cd` flags (`-[LPe@]+`, `--`) and flagging `cd -`, `CDPATH=` overrides,
 * zsh 2-argument `cd <old> <new>`, or unknown flags as `invalid`.
 */
export function parseConfinedCdTarget(
  words: readonly string[],
): { kind: 'none' } | { kind: 'invalid' } | { kind: 'target'; target: string; negated: boolean } {
  let i = 0;
  let negated = false;
  let hasCdpathAssign = false;
  while (i < words.length) {
    const w = words[i]!;
    if (CONFINED_SHELL_KEYWORDS.has(w)) {
      if (w === '!') negated = !negated;
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      if (w.startsWith('CDPATH=')) hasCdpathAssign = true;
      i++;
      continue;
    }
    if (CONFINED_CD_WRAPPERS.has(w)) {
      const wrapper = w;
      i++;
      while (i < words.length) {
        const opt = words[i]!;
        if (opt === '--') { i++; break; }
        if (!opt.startsWith('-') || opt === '-') break;
        if (wrapper === 'command' && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(opt)) {
          return { kind: 'none' };
        }
        i++;
      }
      continue;
    }
    break;
  }
  if (words[i] !== 'cd') return { kind: 'none' };
  if (hasCdpathAssign) return { kind: 'invalid' };
  i++;
  while (i < words.length) {
    const a = words[i]!;
    if (a === '--') { i++; break; }
    if (a === '-') return { kind: 'invalid' };
    if (/^-[LPe@]+$/.test(a)) { i++; continue; }
    if (a.startsWith('-')) return { kind: 'invalid' };
    break;
  }
  // Reject zsh 2-argument substitution `cd <old> <new>` (or any extra positional args).
  if (words.length > i + 1) return { kind: 'invalid' };
  const target = words[i] ?? '~';
  if (target === '-') return { kind: 'invalid' };
  return { kind: 'target', target, negated };
}

/** Convenience wrapper that strips redirections and grouping delimiters before calling `parseConfinedCdTarget`. */
export function parseConfinedCdFromSegment(
  seg: string,
): { kind: 'none' } | { kind: 'invalid' } | { kind: 'target'; target: string; negated: boolean } {
  return parseConfinedCdTarget(tokenizeConfinedSegmentWords(seg));
}

export interface NestedShellScriptEntry {
  script: string;
  kind: 'subshell' | 'eval' | 'cmdsub';
}

export interface NestedShellSegment {
  raw: string;
  op: string | null;
  words: ShellWrapperWord[];
  redirs: ShellRedir[];
  verbIdx: number;
  queryOnly: boolean;
  sawEnvWrapper: boolean;
  hasCmdSub: boolean;
  scripts: NestedShellScriptEntry[];
  extraArgs: string[];
  envChdirs: { value: string; dynamic: boolean }[];
  envChdirWordIndices: number[];
  scriptWordIndices: number[];
  opaque: boolean;
  /** True when any unquoted `(` subshell opened on or before this segment is active. */
  inSubshell: boolean;
}

interface ParsedShellWord {
  value: string;
  outerValue: string;
  dynamic: boolean;
  isRedir?: boolean;
}

/**
 * Quote-aware shell segment splitter and nested-shell extractor (`sh`/`bash`/`zsh`/`dash`/`ksh`/`fish` `-c`,
 * `eval`, `env -S`, and command substitutions `$(...)` / backticks). Preserves unquoted control operators
 * (including noclobber `>|` without mis-splitting it as a pipe) and marks unparseable/dynamic `-c`/`eval`
 * invocations as `opaque: true` so callers can fail closed.
 */
export function parseShellSegmentsWithNested(cmd: string): NestedShellSegment[] {
  const segments: { raw: string; op: string | null; words: ParsedShellWord[]; cmdSubs: string[]; unclosed: boolean; inSubshell: boolean }[] = [];
  let quote: "'" | '"' | null = null;
  let curWord = '';
  let curWordOuter = '';
  let curWordActive = false;
  let curWordDynamic = false;
  let segWords: ParsedShellWord[] = [];
  let segCmdSubs: string[] = [];
  let segStart = 0;
  let segUnclosed = false;
  let parenDepth = 0;
  let segInSubshell = false;

  const flushWord = () => {
    if (curWordActive) {
      segWords.push({ value: curWord, outerValue: curWordOuter, dynamic: curWordDynamic });
      curWord = '';
      curWordOuter = '';
      curWordActive = false;
      curWordDynamic = false;
    }
  };
  const flushSeg = (endIdx: number, op: string | null, nextStart: number) => {
    flushWord();
    segments.push({
      raw: cmd.slice(segStart, endIdx),
      op,
      words: segWords,
      cmdSubs: segCmdSubs,
      unclosed: segUnclosed,
      inSubshell: segInSubshell || parenDepth > 0,
    });
    segWords = [];
    segCmdSubs = [];
    segUnclosed = false;
    segInSubshell = parenDepth > 0;
    segStart = nextStart;
  };

  const scanDollarParen = (
    startIdx: number,
  ): { endIdx: number; inner: string; unclosed: boolean; isDoubleParenArith: boolean } => {
    let depth = 1;
    let q: "'" | '"' | null = null;
    const startsDouble = cmd[startIdx + 2] === '(';
    let droppedToOneBeforeClose = false;
    for (let j = startIdx + 2; j < cmd.length; j++) {
      const c = cmd[j]!;
      if (q === "'") {
        if (c === "'") q = null;
        continue;
      }
      if (q === '"') {
        if (c === '\\' && j + 1 < cmd.length) { j++; continue; }
        if (c === '"') q = null;
        continue;
      }
      if (c === '\\' && j + 1 < cmd.length) { j++; continue; }
      if (c === "'" || c === '"') { q = c; continue; }
      if (c === '#' && (j === startIdx + 2 || /[\s;&|(\n]/.test(cmd[j - 1]!))) {
        while (j + 1 < cmd.length && cmd[j + 1] !== '\n') j++;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) {
          const isDoubleParenArith = startsDouble && !droppedToOneBeforeClose && cmd[j - 1] === ')';
          return { endIdx: j, inner: cmd.slice(startIdx + 2, j), unclosed: false, isDoubleParenArith };
        }
        if (depth === 1 && startsDouble && cmd[j + 1] !== ')') {
          droppedToOneBeforeClose = true;
        }
      }
    }
    return { endIdx: cmd.length - 1, inner: cmd.slice(startIdx + 2), unclosed: true, isDoubleParenArith: false };
  };

  const scanBacktick = (startIdx: number, inDoubleQuote: boolean): { endIdx: number; inner: string; unclosed: boolean } => {
    let inner = '';
    for (let j = startIdx + 1; j < cmd.length; j++) {
      const c = cmd[j]!;
      if (c === '\\' && j + 1 < cmd.length) {
        const nxt = cmd[j + 1]!;
        if (nxt === '$' || nxt === '`' || nxt === '\\' || (inDoubleQuote && nxt === '"')) {
          inner += nxt;
        } else {
          inner += '\\' + nxt;
        }
        j++;
        continue;
      }
      if (c === '`') return { endIdx: j, inner, unclosed: false };
      inner += c;
    }
    return { endIdx: cmd.length - 1, inner, unclosed: true };
  };

  // Status/count/pid shell parameters (`$?`, `$#`, `$$`, `$!`, `$-`) cannot inject arbitrary path text,
  // so `sh -c "npm test && echo $?"` stays statically inspectable rather than opaque, while positional
  // arguments (`$0`-`$9`) and named/array/brace expansions remain dynamic so `$1$1/...` and `$1/...` are caught.
  const isDollarExpansionStart = (nextCh: string | undefined): boolean =>
    Boolean(nextCh && /[A-Za-z0-9_@*{(]/.test(nextCh));

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else { curWord += ch; curWordOuter += ch; curWordActive = true; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const nxt = cmd[i + 1]!;
        if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
        if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
          curWord += nxt;
          curWordOuter += nxt;
        } else if (nxt !== '\n') {
          curWord += '\\' + nxt;
          curWordOuter += '\\' + nxt;
        }
        curWordActive = true;
        i++;
        continue;
      }
      if (ch === '"') { quote = null; continue; }
      if (ch === '$' && cmd[i + 1] === '(') {
        const sub = scanDollarParen(i);
        if (cmd[i + 2] === '(' && sub.isDoubleParenArith && !/\$\(|`/.test(sub.inner)) {
          const span = cmd.slice(i, sub.endIdx + 1);
          curWordDynamic = true;
          curWordActive = true;
          curWord += span;
          curWordOuter += span;
          i = sub.endIdx;
          continue;
        }
        segCmdSubs.push(sub.inner);
        if (sub.unclosed) segUnclosed = true;
        curWordDynamic = true;
        curWordActive = true;
        curWord += cmd.slice(i, sub.endIdx + 1);
        curWordOuter += ' ';
        i = sub.endIdx;
        continue;
      }
      if (ch === '`') {
        const sub = scanBacktick(i, true);
        segCmdSubs.push(sub.inner);
        if (sub.unclosed) segUnclosed = true;
        curWordDynamic = true;
        curWordActive = true;
        curWord += cmd.slice(i, sub.endIdx + 1);
        curWordOuter += ' ';
        i = sub.endIdx;
        continue;
      }
      if (ch === '$' && isDollarExpansionStart(cmd[i + 1])) curWordDynamic = true;
      curWord += ch;
      curWordOuter += ch;
      curWordActive = true;
      continue;
    }

    // Unquoted state
    if (ch === '$' && cmd[i + 1] === "'") {
      curWordDynamic = true;
      curWordActive = true;
      let j = i + 2;
      let closed = false;
      for (; j < cmd.length; j++) {
        if (cmd[j] === '\\' && j + 1 < cmd.length) { j++; continue; }
        if (cmd[j] === "'") { closed = true; break; }
      }
      if (!closed) segUnclosed = true;
      const span = cmd.slice(i, closed ? j + 1 : cmd.length);
      curWord += span;
      curWordOuter += span;
      i = closed ? j : cmd.length - 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      curWordActive = true;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const nxt = cmd[i + 1]!;
      if (nxt === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
      if (nxt !== '\n') {
        curWord += nxt;
        curWordOuter += nxt;
        curWordActive = true;
      }
      i++;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      const sub = scanDollarParen(i);
      if (cmd[i + 2] === '(' && sub.isDoubleParenArith && !/\$\(|`/.test(sub.inner)) {
        const span = cmd.slice(i, sub.endIdx + 1);
        curWordDynamic = true;
        curWordActive = true;
        curWord += span;
        curWordOuter += span;
        i = sub.endIdx;
        continue;
      }
      segCmdSubs.push(sub.inner);
      if (sub.unclosed) segUnclosed = true;
      curWordDynamic = true;
      curWordActive = true;
      curWord += cmd.slice(i, sub.endIdx + 1);
      curWordOuter += ' ';
      i = sub.endIdx;
      continue;
    }
    if (ch === '`') {
      const sub = scanBacktick(i, false);
      segCmdSubs.push(sub.inner);
      if (sub.unclosed) segUnclosed = true;
      curWordDynamic = true;
      curWordActive = true;
      curWord += cmd.slice(i, sub.endIdx + 1);
      curWordOuter += ' ';
      i = sub.endIdx;
      continue;
    }
    if (ch === '#' && !curWordActive) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '\n') {
      flushSeg(i, '\n', i + 1);
      continue;
    }
    if (ch === ';') {
      flushSeg(i, ';', i + 1);
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      flushSeg(i, '&&', i + 2);
      i++;
      continue;
    }
    if (ch === '|' && cmd[i + 1] === '|') {
      flushSeg(i, '||', i + 2);
      i++;
      continue;
    }
    if (ch === '|' && cmd[i + 1] === '&' && cmd[i - 1] !== '>') {
      flushSeg(i, '|&', i + 2);
      i++;
      continue;
    }
    if (ch === '|' && cmd[i - 1] !== '>') {
      flushSeg(i, '|', i + 1);
      continue;
    }
    // Redirections: `&>`, `&>>`, `&>|`, `>`, `>>`, `>|`, `>&`, `<`, `<<`, `<<<`, `<>`, `<&`
    if (ch === '&' && cmd[i + 1] === '>') {
      flushWord();
      if (cmd[i + 2] === '>' || cmd[i + 2] === '|') {
        const op = cmd.slice(i, i + 3);
        segWords.push({ value: op, outerValue: op, dynamic: false, isRedir: true });
        i += 2;
      } else {
        segWords.push({ value: '&>', outerValue: '&>', dynamic: false, isRedir: true });
        i++;
      }
      continue;
    }
    if (ch === '&' && cmd[i - 1] !== '<' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>' && cmd[i + 1] !== '&') {
      flushSeg(i, '&', i + 1);
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Process substitution `<(cmd)` / `>(cmd)` runs `cmd` in a subshell and expands to a path argument.
      if (cmd[i + 1] === '(') {
        const sub = scanDollarParen(i);
        segCmdSubs.push(sub.inner);
        if (sub.unclosed) segUnclosed = true;
        curWordDynamic = true;
        curWordActive = true;
        curWord += cmd.slice(i, sub.endIdx + 1);
        curWordOuter += ' ';
        i = sub.endIdx;
        continue;
      }
      // If `curWord` is purely digits (fd prefix like `2>`), drop it as part of the redirection operator.
      if (curWordActive && /^\d+$/.test(curWord)) {
        curWord = '';
        curWordOuter = '';
        curWordActive = false;
        curWordDynamic = false;
      } else {
        flushWord();
      }
      if (cmd[i + 1] === '&') {
        const op = `${ch}&`;
        segWords.push({ value: op, outerValue: op, dynamic: false, isRedir: true });
        i++;
        continue;
      }
      if (ch === '>' && (cmd[i + 1] === '>' || cmd[i + 1] === '|')) {
        const op = cmd.slice(i, i + 2);
        segWords.push({ value: op, outerValue: op, dynamic: false, isRedir: true });
        i++;
        continue;
      }
      if (ch === '<' && cmd[i + 1] === '<') {
        if (cmd[i + 2] === '<' || cmd[i + 2] === '-') {
          const op = cmd.slice(i, i + 3);
          segWords.push({ value: op, outerValue: op, dynamic: false, isRedir: true });
          i += 2;
        } else {
          segWords.push({ value: '<<', outerValue: '<<', dynamic: false, isRedir: true });
          i++;
        }
        continue;
      }
      if (ch === '<' && cmd[i + 1] === '>') {
        segWords.push({ value: '<>', outerValue: '<>', dynamic: false, isRedir: true });
        i++;
        continue;
      }
      segWords.push({ value: ch, outerValue: ch, dynamic: false, isRedir: true });
      continue;
    }
    if (ch === '(') {
      flushWord();
      parenDepth++;
      segInSubshell = true;
      continue;
    }
    if (ch === ')') {
      flushWord();
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }
    if (ch === '$' && isDollarExpansionStart(cmd[i + 1])) curWordDynamic = true;
    curWord += ch;
    curWordOuter += ch;
    curWordActive = true;
  }
  if (quote !== null) segUnclosed = true;
  flushSeg(cmd.length, null, cmd.length);

  return segments.map((s) => {
    const scripts: NestedShellScriptEntry[] = s.cmdSubs.map((script) => ({ script, kind: 'cmdsub' }));
    const extraArgs: string[] = [];
    const scriptWordIndices: number[] = [];
    let opaque = false;

    // Strip redirections + their target tokens before inspecting the command verb, while recording structured `redirs`.
    const words: ParsedShellWord[] = [];
    const redirs: ShellRedir[] = [];
    for (let i = 0; i < s.words.length; i++) {
      const w = s.words[i]!;
      if (w.isRedir) {
        const next = s.words[i + 1];
        if (next && !next.isRedir) {
          redirs.push({ op: w.value, target: next.value, outerTarget: next.outerValue, dynamic: next.dynamic });
          i++;
        }
        continue;
      }
      words.push(w);
    }

    // Skip leading `{`/`}`, shell control keywords, `VAR=val` assignments, and command wrappers via shared parser
    const wrapped = skipShellWrappers(words, s.unclosed);
    if (wrapped.opaque) opaque = true;
    for (const swIdx of wrapped.scriptWordIndices) scriptWordIndices.push(swIdx);
    for (const splitScript of wrapped.envSplitStrings) {
      scripts.push({ script: splitScript, kind: 'subshell' });
    }
    const idx = wrapped.verbIdx;
    const queryOnlyCommand = wrapped.queryOnly;

    if (!queryOnlyCommand && idx < words.length) {
      const verbWord = words[idx]!;
      const verbBase = path.basename(verbWord.value.replace(/^[({]+/, '').replace(/[)}]+$/, '')).toLowerCase();
      const rest = words.slice(idx + 1);
      if (NESTED_SHELL_VERBS.has(verbBase)) {
        let hasC = false;
        let inlineScript: { value: string; dynamic: boolean; wordIdx: number } | null = null;
        let sawDynamicFlag = false;
        let k = 0;
        while (k < rest.length) {
          const tok = rest[k]!;
          if (tok.value === '--') { k++; break; }
          if (tok.dynamic) sawDynamicFlag = true;
          if (!tok.value.startsWith('-') && !(tok.value.startsWith('+') && tok.value.length > 1)) break;
          if (tok.value === '-') { k++; break; }
          if (tok.value === '-o' || tok.value === '+o' || tok.value === '-O' || tok.value === '+O' || tok.value === '--rcfile' || tok.value === '--init-file') {
            k += 2;
            continue;
          }
          if (tok.value === '--command') {
            hasC = true;
            k++;
            break;
          }
          if (tok.value.startsWith('--command=')) {
            hasC = true;
            inlineScript = { value: tok.value.slice('--command='.length), dynamic: tok.dynamic, wordIdx: idx + 1 + k };
            k++;
            break;
          }
          if (/^-[A-Za-z]+$/.test(tok.value)) {
            if (tok.value.includes('c')) hasC = true;
            if (tok.value.endsWith('o') || tok.value.endsWith('O')) { k += 2; continue; }
            k++;
            continue;
          }
          k++;
        }
        if (sawDynamicFlag) {
          opaque = true;
        } else if (hasC) {
          if (s.unclosed) {
            opaque = true;
          } else if (inlineScript) {
            if (inlineScript.dynamic) opaque = true;
            else {
              scriptWordIndices.push(inlineScript.wordIdx);
              scripts.push({ script: inlineScript.value, kind: 'subshell' });
              for (let j = k; j < rest.length; j++) extraArgs.push(rest[j]!.value);
            }
          } else if (k < rest.length) {
            const scriptWord = rest[k]!;
            if (scriptWord.dynamic) {
              opaque = true;
            } else {
              scriptWordIndices.push(idx + 1 + k);
              scripts.push({ script: scriptWord.value, kind: 'subshell' });
              for (let j = k + 1; j < rest.length; j++) extraArgs.push(rest[j]!.value);
            }
          }
        }
      } else if (verbBase === 'eval') {
        const evalStart = rest[0]?.value === '--' ? 1 : 0;
        const evalArgs = rest.slice(evalStart);
        if (evalArgs.length > 0) {
          if (s.unclosed || evalArgs.some((a) => a.dynamic)) {
            opaque = true;
          } else {
            for (let j = evalStart; j < rest.length; j++) scriptWordIndices.push(idx + 1 + j);
            scripts.push({ script: evalArgs.map((a) => a.value).join(' '), kind: 'eval' });
          }
        }
      }
    }

    return {
      raw: s.raw,
      op: s.op,
      words: words.map(({ value, outerValue, dynamic }) => ({ value, outerValue, dynamic })),
      redirs,
      verbIdx: idx,
      queryOnly: queryOnlyCommand,
      sawEnvWrapper: wrapped.sawEnvWrapper,
      hasCmdSub: s.cmdSubs.length > 0,
      scripts,
      extraArgs,
      envChdirs: wrapped.envChdirs,
      envChdirWordIndices: wrapped.envChdirWordIndices,
      scriptWordIndices,
      opaque,
      inSubshell: s.inSubshell,
    };
  });
}

const SENSITIVE_PRINTENV_KEY_RE = /^(?:AX_|DATABASE_URL$|PGPASSWORD$|REDIS_URL$|ANTHROPIC_|OPENAI_|DEEPSEEK_|MOONSHOT_|KIMI_|GEMINI_|AWS_)|(?:^|_)(?:TOKEN|API_?KEY|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|DSN|WEBHOOK(?:_URL)?|AUTH)S?(?:$|_)/i;

/**
 * Quote-aware check for bare `env` (dumping the environment with no command verb, e.g. `env`, `(env)`, `command env`,
 * `env -i`, `env FOO=$(true)`, `env -S "FOO=1"`, `echo $(env)`) or bare/sensitive `printenv` invocations, including inside nested
 * shells/command substitutions, without false-positiving on quoted text like `git commit -m "fix(env): ..."`, `rg "(env)" src/`,
 * or targeted non-sensitive lookups like `printenv NODE_ENV`.
 */
export function hasBareEnvOrPrintenvVerb(cmd: string, depth = 0, underEnv = false): boolean {
  if (depth > MAX_NESTED_SHELL_DEPTH) return false;
  for (const seg of parseShellSegmentsWithNested(cmd)) {
    if (!seg.queryOnly) {
      if (seg.verbIdx < seg.words.length) {
        const verb = path.basename(seg.words[seg.verbIdx]!.value.replace(/^[({]+/, '').replace(/[)}]+$/, '')).toLowerCase();
        if (verb === 'printenv') {
          const restWords = seg.words.slice(seg.verbIdx + 1);
          const varNames: string[] = [];
          let unsafeArg = false;
          let stopFlags = false;
          for (const w of restWords) {
            const v = w.value;
            if (w.dynamic) { unsafeArg = true; break; }
            if (!stopFlags && v === '--') { stopFlags = true; continue; }
            if (!stopFlags && (v === '-0' || v === '--null')) continue;
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) || SENSITIVE_PRINTENV_KEY_RE.test(v)) {
              unsafeArg = true;
              break;
            }
            varNames.push(v);
          }
          if (unsafeArg || varNames.length === 0) return true;
        }
      } else if (
        (seg.sawEnvWrapper || underEnv)
        && !seg.scripts.some((e) => e.kind === 'subshell')
        && !seg.opaque
      ) {
        return true;
      }
    }
    for (const entry of seg.scripts) {
      const passUnderEnv = entry.kind === 'subshell' && seg.sawEnvWrapper && seg.verbIdx >= seg.words.length;
      if (hasBareEnvOrPrintenvVerb(entry.script, depth + 1, passUnderEnv)) return true;
    }
  }
  return false;
}

/**
 * Recursively collects all statically extracted nested shell scripts (up to `MAX_NESTED_SHELL_DEPTH`),
 * extra positional arguments passed to `-c`, and whether any nested shell / `eval` was dynamic,
 * unparseable, or exceeded the nesting depth cap (`opaque: true`).
 */
export function collectNestedShellScripts(
  cmd: string,
  depth = 0,
): { scripts: string[]; extraArgs: string[]; opaque: boolean } {
  const scripts: string[] = [];
  const extraArgs: string[] = [];
  let opaque = false;
  for (const seg of parseShellSegmentsWithNested(cmd)) {
    if (seg.opaque) opaque = true;
    for (const a of seg.extraArgs) extraArgs.push(a);
    for (const entry of seg.scripts) {
      if (depth >= MAX_NESTED_SHELL_DEPTH) {
        opaque = true;
        continue;
      }
      scripts.push(entry.script);
      const sub = collectNestedShellScripts(entry.script, depth + 1);
      if (sub.opaque) opaque = true;
      for (const s of sub.scripts) scripts.push(s);
      for (const a of sub.extraArgs) extraArgs.push(a);
    }
  }
  return { scripts, extraArgs, opaque };
}

/**
 * Advances candidate working-directory sets across shell control operators so:
 * - `|` / `|&` left-hand side and `&` background lists never change the parent shell's cwd,
 * - `;` / `||` / `\n` retain prior cwds because an earlier `cd` may have failed or been skipped,
 * - `&&` chains narrow `curCwds` on `cd` success while preserving pre-`cd` cwds in `failCwds` for later `||`/`;`/`\n`,
 * - `(...)` subshells never narrow away prior cwds.
 */
export interface ConfinedCwdTracker {
  curCwds: Set<string>;
  failCwds: Set<string>;
  doneCwds: Set<string>;
  listStartCwds: Set<string>;
}

export function createConfinedCwdTracker(cwd: string | Iterable<string>): ConfinedCwdTracker {
  const initial = typeof cwd === 'string' ? [cwd] : [...cwd];
  return {
    curCwds: new Set(initial),
    failCwds: new Set(),
    doneCwds: new Set(),
    listStartCwds: new Set(initial),
  };
}

/** Returns false when tracked cwd fan-out exceeds `MAX_CONFINED_CWDS` (caller must fail closed). */
export function advanceConfinedCwdTracker(
  st: ConfinedCwdTracker,
  cdTargetAbs: ((base: string) => string) | null,
  prevOp: string | null,
  nextOp: string | null,
  inSubshell: boolean,
  negatedCd = false,
): boolean {
  let segSuccessCwds = st.curCwds;
  let segFailCwds = st.curCwds;
  if (cdTargetAbs) {
    // Pipe LHS (`cd a | ...`) and background (`cd a & ...`) run `cd` in a child process and never alter parent cwd.
    if (nextOp !== '|' && nextOp !== '|&' && nextOp !== '&') {
      const nextSet = new Set<string>();
      for (const b of st.curCwds) nextSet.add(cdTargetAbs(b));
      // Inside `(...)` subshells, pipe RHS (`... | cd a`), or negated `! cd a` (which inverts exit code so
      // `&&` runs on `cd` failure in the old cwd), keep both old and new cwds.
      if (negatedCd) {
        const both = new Set([...st.curCwds, ...nextSet]);
        segSuccessCwds = both;
        segFailCwds = both;
      } else if (inSubshell || prevOp === '|' || prevOp === '|&') {
        segSuccessCwds = new Set([...st.curCwds, ...nextSet]);
      } else {
        segSuccessCwds = nextSet;
      }
    }
  }
  if (nextOp === '&&') {
    for (const b of segFailCwds) st.failCwds.add(b);
    // Left-associative AND-OR list (`A || B && C` = `(A || B) && C`): if `A` succeeded, `B` was skipped and `C` runs with `doneCwds`.
    st.curCwds = new Set([...st.doneCwds, ...segSuccessCwds]);
    st.doneCwds = new Set();
  } else if (nextOp === '||') {
    for (const b of segSuccessCwds) st.doneCwds.add(b);
    st.curCwds = new Set([...st.failCwds, ...segFailCwds]);
    st.failCwds = new Set();
  } else if (nextOp === ';' || nextOp === '\n') {
    st.curCwds = new Set([...st.doneCwds, ...st.failCwds, ...segSuccessCwds, ...segFailCwds]);
    st.doneCwds = new Set();
    st.failCwds = new Set();
    st.listStartCwds = new Set(st.curCwds);
  } else if (nextOp === '&') {
    // `&` backgrounds the entire preceding AND-OR list in a subshell; parent shell remains at `listStartCwds`.
    st.curCwds = new Set(st.listStartCwds);
    st.doneCwds = new Set();
    st.failCwds = new Set();
    st.listStartCwds = new Set(st.curCwds);
  } else if (nextOp === '|' || nextOp === '|&') {
    st.curCwds = segSuccessCwds;
  } else if (nextOp === null) {
    // Terminal segment (e.g. `eval 'cd ..'` without trailing `;`): fold final reachable cwds into `curCwds`.
    st.curCwds = new Set([...st.doneCwds, ...st.failCwds, ...segSuccessCwds, ...segFailCwds]);
    st.doneCwds = new Set();
    st.failCwds = new Set();
  }
  return st.curCwds.size <= MAX_CONFINED_CWDS
    && st.failCwds.size <= MAX_CONFINED_CWDS
    && st.doneCwds.size <= MAX_CONFINED_CWDS;
}

function hasAnsiCQuote(cmd: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && cmd[i + 1] === "'") return true;
    if (ch === "'" || ch === '"') quote = ch;
  }
  return false;
}

function confinedReasonDetailInternal(
  cmd: string,
  ctx: PolicyContext,
  initialCwds: Iterable<string>,
  depth: number,
): { detail: ConfinedReasonDetail | null; finalCwds: Set<string>; allCwds: Set<string> } {
  const home = ctx.home ?? os.homedir();
  const emptyCwds = new Set(initialCwds);
  const allCwds = new Set(emptyCwds);
  const recordAllCwds = (cwds: Iterable<string>): boolean => {
    for (const c of cwds) {
      allCwds.add(c);
      if (allCwds.size > MAX_CONFINED_CWDS) return false;
    }
    return true;
  };
  // escapes that hide a path from the text (`\/x`, `$'\057x'`, `\x2f`, `\u002f`, `printf '\057'`) and local file URLs
  // Use quote-aware `hasAnsiCQuote` so single-quoted regex anchors like `rg 'export$' src/` do not false-positive on `$'`.
  if (/\\[\/0-7xuU]|file:/i.test(cmd) || hasAnsiCQuote(cmd)) {
    return {
      detail: { code: 'escape_or_file_url', reason: '봇 세션 명령에 경로를 숨길 수 있는 표기(이스케이프·file:)가 있어요.' },
      finalCwds: emptyCwds,
      allCwds,
    };
  }
  // backslashes and quotes only quote here (`\../x`, `src"/.."/x` are plain paths to the shell): drop them before reading paths
  const text = cmd.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '');
  if (/\$\{(?!HOME\})/.test(text) || /\$(?!HOME\b)[A-Za-z_]\w*\/|\$HOME(?=[^\s/'"`;&|<>(){},=:]|$)|\bcd\s+\$(?!HOME\b)/.test(text)) {
    return { detail: { code: 'var_path', reason: '봇 세션이 변수로 된 경로를 써요.' }, finalCwds: emptyCwds, allCwds };
  }
  // a variable glued to more text (`$PWD:h/x`, `$OLDPWD..`) or a `~user` / `~+` / `~-` expansion can name any folder
  if (/\$(?!HOME\b)[A-Za-z_]\w*[^\w\s;&|)\]}]/.test(text) || /(?:^|[\s=:<>(])~(?![\/\s;&|)]|$)/.test(text)) {
    return { detail: { code: 'var_path', reason: '봇 세션이 변수로 된 경로를 써요.' }, finalCwds: emptyCwds, allCwds };
  }
  const allowedExternalDirs = ctx.strictCwd ? STRICT_EXEC_DIRS : [...SYSTEM_DIRS, ...TOOL_DIRS];
  const allowedAt = (abs: string) =>
    allowedExternalDirs.some((d) => abs === d || abs.startsWith(`${d}/`))
    || (ctx.strictCwd === true && STRICT_CELLAR_BIN_RE.test(abs))
    || insideWorkspace(abs, { ...ctx, anywhere: false });
  const inside = (p: string, base: string) => {
    const rel = expandHome(p.replace(/^\$\{?HOME\}?/, '~'), home);
    // the kernel walks `a/..` through a's real folder, so `node_modules/../x` can leave through a symlink: walk it the same way
    let phys = path.isAbsolute(rel) ? '/' : realOf(base);
    const segs = rel.split('/');
    for (const [i, seg] of segs.entries()) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { phys = path.dirname(phys); continue; }
      if (/[*?[]/.test(seg) && segs.slice(i + 1).includes('..')) return false; // a glob before `..` could be any folder
      phys = realOf(path.join(phys, seg));
    }
    const realRoots = [ctx.cwd, ...(ctx.extraDirs ?? [])].map(realOf);
    return allowedAt(path.resolve(base, rel)) && (allowedAt(phys) || realRoots.some((r) => phys === r || phys.startsWith(`${r}/`)));
  };
  // every word that looks like a path (has a slash, starts at ~ or $HOME, or is `..`) must stay inside.
  // Relative words must stay inside from every candidate working directory reachable at that segment (accounting for
  // failed `cd` across `;`/`||`/`\n`, pipeline/background subshells `|`/`|&`/`&`, and `(...)`). pushd/popd/`cd -`/unknown
  // `cd` flags are rejected as `dir_stack`.
  if (/(?:^|[\s;&|(])(?:pushd|popd)\b|\bcd\s+-(?=$|[\s;&|)])/.test(text)) {
    return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: emptyCwds, allCwds };
  }
  const isPath = (w: string) => w.includes('/') || w === '..' || /^(~|\$\{?HOME\}?)/.test(w);
  const hasOutsidePathWord = (w: string, okFn: (p: string) => boolean): boolean => {
    if (isPath(w) && !okFn(w)) return true;
    // an option with its value attached (`-f/x`, `-xvf../x`): the value may start after any of the option letters
    const opt = /^-+([A-Za-z]+)(.+)$/.exec(w);
    if (opt) {
      for (let k = 0; k <= opt[1]!.length; k++) {
        const v = opt[1]!.slice(k) + opt[2]!;
        if (isPath(v) && !okFn(v)) return true;
      }
    }
    return false;
  };
  // Unified quote-aware pass: tracks `cd`, `env -C`/`--chdir`, and recursive nested shell invocations
  // (`sh -c`, `bash -c`, `eval`, `$(...)`, backticks, `<(...)`/`>(...)`) without allowing quoted `; cd ...`
  // or quoted `(` strings to forge or distort cwd tracking.
  const tracker = createConfinedCwdTracker(emptyCwds);
  let sawCdpath = false;
  let prevOp: string | null = null;
  const nestedSegs = parseShellSegmentsWithNested(cmd);
  const CONFINED_PATH_ENV_VAR_RE = /^(?:PWD|OLDPWD|dirstack|TMPDIR|NVM_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME)$/;

  for (const ns of nestedSegs) {
    if (ns.opaque) {
      return {
        detail: { code: 'var_path', reason: '봇 세션이 동적이거나 해석할 수 없는 중첩 쉘 명령을 실행해요.' },
        finalCwds: tracker.curCwds,
        allCwds,
      };
    }

    const cleanedWords = ns.words
      .map((w) => w.value.replace(/^[({]+/, '').replace(/[)}]+$/, ''))
      .filter(Boolean);
    if (cleanedWords.some((w) => /^CDPATH=/.test(w))) {
      sawCdpath = true;
    }

    const ok = (w: string) => (/^(\/|~|\$)/.test(w)
      ? inside(w, ctx.cwd)
      : [...tracker.curCwds].every((b) => inside(w, b)));
    let cdTargetAbs: ((base: string) => string) | null = null;
    let cdNegated = false;
    const cdParsed = parseConfinedCdTarget(cleanedWords);
    if (cdParsed.kind === 'invalid' || (cdParsed.kind === 'target' && sawCdpath)) {
      return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: tracker.curCwds, allCwds };
    }
    if (cdParsed.kind === 'target') {
      const t = cdParsed.target;
      if (!ok(t)) {
        return { detail: { code: 'outside_cd', reason: '봇 세션이 작업 폴더 밖으로 이동해요.' }, finalCwds: tracker.curCwds, allCwds };
      }
      const expanded = expandHome(t.replace(/^\$\{?HOME\}?/, '~'), home);
      cdTargetAbs = (base: string) => path.resolve(base, expanded);
      cdNegated = cdParsed.negated;
    }

    // Resolve `env -C <dir>` / `--chdir=<dir>` before scanning command arguments so `env -C src cat ../package.json`
    // and `env -C src sh -c 'cat ../package.json'` validate command args against `scriptInitialCwds` rather than outer cwd.
    let scriptInitialCwds: Set<string> = tracker.curCwds;
    if (ns.envChdirs.length > 0) {
      let curChdirCwds = new Set(tracker.curCwds);
      for (const ch of ns.envChdirs) {
        if (ch.dynamic || /\$|[*?[]/.test(ch.value)) {
          return { detail: { code: 'var_path', reason: '봇 세션이 변수로 된 경로를 써요.' }, finalCwds: tracker.curCwds, allCwds };
        }
        const okChdir = (w: string) => (/^(\/|~|\$)/.test(w)
          ? inside(w, ctx.cwd)
          : [...curChdirCwds].every((b) => inside(w, b)));
        if (!okChdir(ch.value)) {
          return { detail: { code: 'outside_cd', reason: '봇 세션이 작업 폴더 밖으로 이동해요.' }, finalCwds: tracker.curCwds, allCwds };
        }
        const expanded = expandHome(ch.value.replace(/^\$\{?HOME\}?/, '~'), home);
        const nextSet = new Set<string>();
        for (const b of curChdirCwds) nextSet.add(path.resolve(b, expanded));
        if (nextSet.size > MAX_CONFINED_CWDS || !recordAllCwds(nextSet)) {
          return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: tracker.curCwds, allCwds };
        }
        curChdirCwds = nextSet;
      }
      scriptInitialCwds = curChdirCwds;
    }

    const okCmd = ns.envChdirs.length > 0
      ? (w: string) => (/^(\/|~|\$)/.test(w)
          ? inside(w, ctx.cwd)
          : [...scriptInitialCwds].every((b) => inside(w, b)))
      : ok;

    const checkOuterToken = (rawTok: string, okFn: (p: string) => boolean, dynamic: boolean): ConfinedReasonDetail | null => {
      const stripped = rawTok.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '');
      for (const w of stripped.split(/[\s`<>(){},=:]+/).filter(Boolean)) {
        // Only inspect shell variable expansions on dynamic (non-single-quoted) words, ignoring regex anchors (`foo$`).
        // Matches `origin/main`: allow ordinary shell variables (`$x`, `$f`, `$F`, `$FOO`, `$10`, `$?`) while blocking
        // directory/path env vars (`$PWD`, `$OLDPWD`, `$dirstack`, `$TMPDIR`, `$NVM_DIR`, `$XDG_*_HOME`) and glued expansions (`$1$1`).
        if (
          dynamic
          && /\$(?=[A-Za-z_{0-9?#@*!$-])/.test(w)
          && !/^\$\{?HOME\}?(\/[^$]*)?$/.test(w)
          && !/^\$(?:[0-9]+|[?#@*!$-])$/.test(w)
          && !(/^\$([A-Za-z_]\w*)$/.test(w) && !CONFINED_PATH_ENV_VAR_RE.test(w.slice(1)))
        ) {
          return { code: 'var_path', reason: '봇 세션이 변수로 된 경로를 써요.' };
        }
        if (hasOutsidePathWord(w, okFn)) {
          return { code: 'outside_path', reason: '봇 세션이 작업 폴더 밖의 파일·폴더에 닿아요.' };
        }
      }
      return null;
    };

    // Redirections are opened by the parent shell before `env -C` runs, so validate them against outer `ok`.
    for (const r of ns.redirs) {
      const detail = checkOuterToken(r.outerTarget, ok, r.dynamic);
      if (detail) return { detail, finalCwds: tracker.curCwds, allCwds };
    }

    // Validate non-script tokens: wrapper words use outer `ok`, command words (`>= verbIdx`) use `okCmd`,
    // and script tokens already recursively verified via `ns.scripts` (or `env -C` dirs already verified above) are skipped.
    const skipIndices = new Set<number>([...ns.scriptWordIndices, ...ns.envChdirWordIndices]);
    for (let wi = 0; wi < ns.words.length; wi++) {
      if (skipIndices.has(wi)) continue;
      const word = ns.words[wi]!;
      const detail = checkOuterToken(word.outerValue ?? word.value, wi >= ns.verbIdx ? okCmd : ok, Boolean(word.dynamic));
      if (detail) return { detail, finalCwds: tracker.curCwds, allCwds };
    }

    for (const entry of ns.scripts) {
      if (depth >= MAX_NESTED_SHELL_DEPTH) {
        return {
          detail: { code: 'var_path', reason: '봇 세션이 너무 깊게 중첩된 쉘 명령을 실행해요.' },
          finalCwds: tracker.curCwds,
          allCwds,
        };
      }
      const inner = confinedReasonDetailInternal(entry.script, ctx, scriptInitialCwds, depth + 1);
      if (inner.detail) return inner;
      if (!recordAllCwds(inner.allCwds)) {
        return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: tracker.curCwds, allCwds };
      }
      // Verify `sh -c '<script>' _ <arg1>...` / `fish --command='...' <arg1>...` positional `extraArgs` against every
      // working directory reachable during the inner script's execution so inner `cd` cannot make a relative arg escape.
      if (entry.kind === 'subshell' && ns.extraArgs.length > 0) {
        const okInner = (w: string) => (/^(\/|~|\$)/.test(w)
          ? inside(w, ctx.cwd)
          : [...inner.allCwds].every((b) => inside(w, b)));
        for (const arg of ns.extraArgs) {
          const cleanArg = arg.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]*/gi, ' ').replace(/[\\'"]/g, '');
          for (const w of cleanArg.split(/[\s`<>(){},=:]+/).filter(Boolean)) {
            if (hasOutsidePathWord(w, okInner)) {
              return {
                detail: { code: 'outside_path', reason: '봇 세션이 작업 폴더 밖의 파일·폴더에 닿아요.' },
                finalCwds: tracker.curCwds,
                allCwds,
              };
            }
          }
        }
      }
      if (entry.kind === 'eval') {
        for (const c of inner.finalCwds) tracker.curCwds.add(c);
        if (tracker.curCwds.size > MAX_CONFINED_CWDS || !recordAllCwds(tracker.curCwds)) {
          return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: tracker.curCwds, allCwds };
        }
      }
    }

    if (!advanceConfinedCwdTracker(tracker, cdTargetAbs, prevOp, ns.op, ns.inSubshell, cdNegated) || !recordAllCwds(tracker.curCwds)) {
      return { detail: { code: 'dir_stack', reason: '봇 세션이 작업 폴더를 옮겨요.' }, finalCwds: tracker.curCwds, allCwds };
    }
    prevOp = ns.op;
  }

  return { detail: null, finalCwds: tracker.curCwds, allCwds };
}

/**
 * Structured variant of `confinedReason` returning a stable `code` alongside the user-facing Korean `reason`,
 * so callers (e.g. `api-agent.ts` outside-workspace scope classification) do not match on localized strings.
 */
export function confinedReasonDetail(cmd: string, ctx: PolicyContext): ConfinedReasonDetail | null {
  return confinedReasonDetailInternal(cmd, ctx, [ctx.cwd], 0).detail;
}

/**
 * Confined sessions: the first path anywhere in the command text (quoted, redirected, inside `sh -c "…"`, after `=`)
 * that leaves the workspace, or null. Text-based on purpose: whatever wraps it, a path that is written down is seen.
 * Relative `..` paths may also resolve from a `cd` target inside the workspace (`cd src && cat ../package.json`).
 * A guardrail, not a sandbox: it catches paths written down (and the usual ways of hiding one); the CLIs' own sandboxes
 * (codex workspace-write, agy) still decide what their built-in tools read.
 */
export function confinedReason(cmd: string, ctx: PolicyContext): string | null {
  return confinedReasonDetail(cmd, ctx)?.reason ?? null;
}

export function autoVerdict(ask: PermissionAsk, ctx0: PolicyContext): AutoVerdict {
  const blob = [ask.title, ask.detail ?? '', ask.command ?? ''].join('\n');
  if (ctx0.confined && ask.kind === 'execute') {
    const r = confinedReason(ask.command ?? ask.title, ctx0);
    if (r) return { decision: 'ask', reason: r };
  }
  // where it runs: outside the workspace is the owner's call; inside, relative paths resolve from there
  if (ask.cwd && !insideWorkspace(ask.cwd, ctx0, { place: true })) return { decision: 'ask', reason: '작업 폴더 밖에서 실행해요.' };
  const ctx: PolicyContext = ask.cwd ? { ...ctx0, cwd: path.resolve(ctx0.cwd, ask.cwd), extraDirs: [ctx0.cwd, ...(ctx0.extraDirs ?? [])] } : ctx0;
  if (ask.kind === 'execute') {
    const cmd = ask.command ?? ask.title;
    // Narrowed early hook: strictly `python3 -I -c '<code>'` or `python3 -I <worktree-script>` under macOS sandbox-exec.
    // Everything else falls through to main's existing `commandReason` unchanged.
    const py = trySandboxedReadOnlyPython(cmd, ask, ctx, {
      secretRe: SECRET_RE,
      worktreeRoot: ctx0.cwd,
      confinedRoots: ctx0.confined ? [ctx0.cwd, ...(ctx0.extraDirs ?? [])] : undefined,
      rootCwd: rootPlace(ctx.cwd, ctx),
    });
    if (py?.decision === 'allow') return py;
    const reason = commandReason(cmd, ctx);
    if (!reason) return { decision: 'allow' };
    return py?.sandboxUnavailable
      ? { decision: 'ask', reason: `${reason} (${py.reason})`, sandboxUnavailable: true }
      : { decision: 'ask', reason };
  }
  // Non-execute asks (read/edit/fetch/MCP): catch secret/credential paths and keychain dumps via `isSecretPath` (`SECRET_RE`).
  if (isSecretPath(blob)) return { decision: 'ask', reason: '비밀 정보(키·토큰·인증 파일)에 닿아요.' };
  if (ask.kind === 'edit' || ask.kind === 'read') {
    const paths = askPaths(ask);
    // an edit whose target we cannot see is not judged routine
    if (!paths.length && ask.kind === 'edit') return { decision: 'ask', reason: '어느 파일을 바꾸는지 확인이 필요해요.' };
    const outside = paths.find((p) => !insideWorkspace(p, ctx));
    if (outside) return { decision: 'ask', reason: ask.kind === 'edit' ? '작업 폴더 밖의 파일을 바꿔요.' : '작업 폴더 밖의 파일을 읽어요.' };
    return { decision: 'allow' };
  }
  if (ask.kind === 'fetch') {
    // reading the web is routine; sending data out is not
    if (/\b(POST|PUT|PATCH|DELETE)\b/.test(blob)) return { decision: 'ask', reason: '외부 서버로 데이터를 보내는 요청이에요.' };
    return { decision: 'allow' };
  }
  // other tools (MCP…): only tools that plainly read go on; anything else (create, update, send, delete…) is the owner's call
  if (OUTWARD_TOOL_RE.test(ask.tool) || OUTWARD_TOOL_RE.test(ask.title.split(/\s/)[0] ?? '')) return { decision: 'ask', reason: '밖으로 보내거나 지우는 도구예요.' };
  if (OUTWARD_RE.test(blob) || DB_DROP_RE.test(blob)) return { decision: 'ask', reason: '배포·게시·삭제처럼 되돌리기 어려운 작업이에요.' };
  if (SAFE_AGENT_TOOLS.has(ask.tool) || readOnlyToolName(ask.tool)) return { decision: 'allow' };
  // anywhere widens this Mac's files only: a connected service's tool (MCP) that is not plainly a read stays the owner's call
  if (ctx0.anywhere && !/^mcp(__|:|_)/i.test(ask.tool)) return { decision: 'allow' };
  return { decision: 'ask', reason: '무엇을 바꾸는지 확인되지 않은 도구예요.' };
}

/** The CLIs' own bookkeeping tools: they touch nothing outside the agent. */
const SAFE_AGENT_TOOLS = new Set(['Task', 'Agent', 'TodoWrite', 'TodoRead', 'ExitPlanMode', 'EnterPlanMode', 'BashOutput', 'KillShell', 'KillBash', 'TaskOutput', 'TaskStop']);

/** `mcp__server__get_issue`, `search_docs`, `list-files`…: the action word says it only reads. */
export function readOnlyToolName(tool: string): boolean {
  const action = tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '').replace(/^mcp_[a-z0-9-]+_/i, '');
  return /^(get|list|search|read|fetch|query|view|show|find|describe|lookup|look_up|resolve|inspect|count|status|whoami|browse|preview|diff|log|history|check|validate|explain|summari[sz]e)([_\-A-Z]|$)/i.test(action);
}

/** Static read-only check for Python source (used by the narrowed sandboxed python hook and tests). */
export function readOnlyPython(code: string, opts?: ReadOnlyPythonOptions): boolean {
  return analyzeReadOnlyPython(code, SECRET_RE, opts).ok;
}
