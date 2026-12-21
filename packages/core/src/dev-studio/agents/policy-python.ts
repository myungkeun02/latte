/**
 * Narrowed read-only Python pre-filter & exact-shape hook.
 * Layer 1 (`policy-python-sandbox.ts`) enforces kernel `sandbox-exec` (no write/net/fork/secrets) + `python3 -I`.
 * Layer 2 (this file) accepts only `python3 -I -c '<code>'` or `python3 -I <worktree-script>` and pre-filters unsafe Python.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSandboxedPythonCommand, isSandboxExecAvailable, isSandboxSecretPath,
  readOnlyPythonSandboxProfile, resolveTrustedPythonBin, TRUSTED_PY_BIN_PREFIX_RE,
} from './policy-python-sandbox.js';
import type { PermissionAsk } from './types.js';

export type PyToken =
  | { kind: 'IDENT'; value: string }
  | { kind: 'NUMBER'; value: string }
  | { kind: 'OP'; value: string }
  | { kind: 'NEWLINE' }
  | { kind: 'STRING'; value: string }
  | { kind: 'BYTES'; value: string }
  | { kind: 'FSTRING'; literals: string[]; exprs: PyToken[][] };

const set = (s: string) => new Set(s.trim().split(/\s+/));
const MAX_PY_CODE_LEN = 4096;
const MULTI_OPS = set('**= //= >>= <<= == != <= >= := += -= *= /= %= &= |= ^= -> ** // << >>');
export const READ_PY_MODULES = set('json re collections datetime math itertools statistics csv textwrap pprint glob os pathlib sys hashlib base64 string unicodedata difflib fnmatch plistlib calendar decimal heapq bisect');
const FS_MODULES = set('os pathlib glob fnmatch');
export const READ_OS_ATTRS = set('path listdir walk scandir stat lstat getcwd sep linesep curdir pardir name');
export const READ_OS_PATH_ATTRS = set('abspath altsep basename commonpath commonprefix curdir dirname exists expanduser extsep getatime getctime getmtime getsize isabs isdir isfile islink ismount join lexists normcase normpath pardir pathsep realpath relpath samefile sep split splitdrive splitext');
export const READ_SYS_ATTRS = set('argv stdin stdout stderr exit version version_info platform maxsize');
const READ_PATHLIB_ATTRS = set('Path PurePath PurePosixPath PureWindowsPath');
const TRUSTED_BUILTINS = set('str bytes bytearray sorted reversed list tuple dict set frozenset iter enumerate filter map zip range len sum int float bool abs round min max print open repr ascii format isinstance issubclass callable chr ord hasattr next any all slice object super Decimal Path PurePath PurePosixPath PureWindowsPath os sys re glob pathlib');
const ALLOWED_ATTRS = new Set([
  ...set('strip lstrip rstrip split rsplit splitlines join replace find rfind index rindex count startswith endswith lower upper title capitalize casefold swapcase encode decode isdigit isalpha isalnum isspace islower isupper isnumeric isdecimal isascii isprintable istitle removeprefix removesuffix partition rpartition zfill ljust rjust center expandtabs format get keys values items pop popitem setdefault update append extend insert sort reverse clear add discard union intersection difference symmetric_difference issubset issuperset isdisjoint most_common elements subtract total appendleft extendleft popleft rotate copy bit_length bit_count to_bytes from_bytes is_integer as_integer_ratio quantize normalize real imag read readline readlines close seek tell readable seekable flush encoding isatty write name mode open read_text read_bytes exists is_file is_dir is_symlink is_absolute is_relative_to stat lstat resolve expanduser absolute as_posix as_uri glob rglob iterdir joinpath relative_to match samefile readlink home cwd parent parents parts stem suffix suffixes anchor drive root path st_size st_mtime st_ctime st_atime st_mode st_uid st_gid st_nlink st_ino st_dev compile search findall finditer sub subn fullmatch escape group groups groupdict start end span string IGNORECASE MULTILINE DOTALL VERBOSE ASCII UNICODE I M S X A U load loads dumps JSONDecodeError reader DictReader Sniffer field_size_limit FMT_XML FMT_BINARY iglob has_magic fnmatch fnmatchcase filter translate Counter defaultdict OrderedDict deque ChainMap datetime date time timedelta timezone now utcnow today fromtimestamp utcfromtimestamp fromisoformat strptime strftime isoformat timestamp total_seconds year month day hour minute second microsecond days seconds microseconds weekday isoweekday isocalendar tzinfo utcoffset utc astimezone monthrange isleap month_name day_name timegm ceil floor trunc sqrt isqrt pow exp log log2 log10 sin cos tan asin acos atan atan2 hypot fabs fsum prod gcd lcm comb perm factorial isnan isinf isfinite isclose pi e tau inf nan mean fmean median median_low median_high multimode stdev pstdev variance pvariance quantiles Decimal ROUND_HALF_UP ROUND_HALF_EVEN ROUND_DOWN ROUND_UP heappush heappop heapify nlargest nsmallest bisect bisect_left bisect_right insort chain islice groupby product permutations combinations combinations_with_replacement accumulate compress dropwhile takewhile filterfalse zip_longest starmap tee cycle repeat pairwise batched from_iterable md5 sha1 sha256 sha512 sha3_256 blake2b blake2s hexdigest digest b64encode b64decode urlsafe_b64encode urlsafe_b64decode b16encode b16decode b32encode b32decode unified_diff context_diff ndiff get_close_matches SequenceMatcher ratio quick_ratio dedent indent fill wrap shorten pprint pformat pp ascii_letters ascii_lowercase ascii_uppercase digits hexdigits octdigits punctuation whitespace printable capwords category east_asian_width is_normalized'),
  ...READ_OS_ATTRS, ...READ_OS_PATH_ATTRS, ...READ_SYS_ATTRS, ...READ_PATHLIB_ATTRS,
]);
const FORBIDDEN_IDENTS = set('eval exec execfile file reload raw_input apply intern type del getattr setattr delattr globals locals vars breakpoint input help license credits copyright memoryview ctypes cffi importlib builtins types cell_contents mro get_type_hints make_dataclass ForwardRef annotations literal_eval attrgetter methodcaller Formatter vformat get_field get_value format_map expandvars environ getenv putenv unsetenv codecs functools copyreg contextlib sre_compile sre_parse posix nt posixpath ntpath genericpath io shutil subprocess socket random enum tempfile signal pty multiprocessing threading concurrent webbrowser smtplib ftplib telnetlib ssl asyncio sqlite3 pickle marshal shelve zipfile tarfile gzip bz2 lzma urllib requests httpx aiohttp http system popen spawn fork kill execv execve execl execlp execle execvp execvpe spawnl spawnle spawnlp spawnlpe spawnv spawnve spawnvp spawnvpe posix_spawn posix_spawnp startfile chdir fchdir chroot setuid setgid seteuid setegid umask write_text write_bytes writelines truncate unlink rmdir mkdir makedirs rename touch chmod lchmod chown lchown symlink_to hardlink_to link_to remove rmtree removedirs utime mknod mkfifo writeFile appendFile child_process with_name with_stem with_suffix with_segments ParserCreate fromhex namedtuple PosixPath WindowsPath case def class global nonlocal');
const FRAME_INTROSPECTION_RE = /^(?:gi|cr|ag|tb|f|co)_/;
const PATHLIB_MUTATE_ATTRS = set('replace copy copy_into move move_into');
const CONTROL_HEADER_KWS = set('if elif else for while try except finally with def');
const VALID_STR_PREFIXES = new Set(['', 'r', 'u', 'b', 'f', 'rf', 'fr', 'rb', 'br']);
const STR_PREFIX_RE = /([rRuUbBfF]{0,2})(?:"""|'''|"|')/y;
const NUMBER_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?\d*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?)/y;
const SIMPLE_ESCAPES: Record<string, string> = { '\\': '\\', "'": "'", '"': '"', n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b', f: '\f', v: '\v' };
export const UNSAFE_GLOB_RE = /(?:^|\/)\.[^/]*[*?[]|^~[^/]*\/[^/]*[*?[]|^\/__home__\/[^/]*[*?[]/;

export function isSecretPath(s: string, secretRe: RegExp): boolean {
  const strip = (x: string) => x.replace(/\/+$/, '') || x;
  const norm = path.posix.normalize(s);
  return secretRe.test(s) || secretRe.test(strip(s)) || secretRe.test(norm) || secretRe.test(strip(norm));
}

function decodePythonEscapes(raw: string): string | null {
  let bad = false;
  const out = raw.replace(/\\(\r\n|\r|\n|N|x[0-9a-fA-F]{0,2}|u[0-9a-fA-F]{0,4}|U[0-9a-fA-F]{0,8}|[0-7]{1,3}|[\s\S]|$)/g, (m, g: string) => {
    if (!g || g === 'N') { bad = true; return ''; }
    if (g === '\n' || g === '\r' || g === '\r\n') return '';
    if (g in SIMPLE_ESCAPES) return SIMPLE_ESCAPES[g]!;
    if (g[0] === 'x' || g[0] === 'u' || g[0] === 'U') {
      const want = g[0] === 'x' ? 3 : g[0] === 'u' ? 5 : 9;
      if (g.length !== want) { bad = true; return ''; }
      const cp = parseInt(g.slice(1), 16);
      if (cp > 0x10ffff) { bad = true; return ''; }
      return g[0] === 'U' ? String.fromCodePoint(cp) : String.fromCharCode(cp);
    }
    if (g[0]! >= '0' && g[0]! <= '7') return String.fromCharCode(parseInt(g, 8) & 0xff);
    return m;
  });
  return bad ? null : out;
}

function parseFStringBody(body: string, isRaw: boolean, depth: number, inSpec = false): { literals: string[]; exprs: PyToken[][] } | null {
  if (depth > 3) return null;
  const literals: string[] = [];
  const exprs: PyToken[][] = [];
  let lit = '';
  for (let i = 0; i < body.length; ) {
    const c = body[i]!;
    if (c === '\\') { if (i + 1 >= body.length) return null; lit += c + body[i + 1]!; i += 2; continue; }
    if (!inSpec && ((c === '{' && body[i + 1] === '{') || (c === '}' && body[i + 1] === '}'))) { lit += c; i += 2; continue; }
    if (c === '}') return null;
    if (c !== '{') { lit += c; i++; continue; }
    const dec = isRaw ? lit : decodePythonEscapes(lit);
    if (dec === null) return null;
    literals.push(dec); lit = ''; i++;
    let d = 1, q: string | null = null, colonIdx = -1, bangIdx = -1;
    const exprStart = i;
    while (i < body.length && d > 0) {
      const ch = body[i]!;
      if (q) { if (ch === '\\') i += 2; else if (body.startsWith(q, i)) { i += q.length; q = null; } else i++; continue; }
      if (body.startsWith('"""', i) || body.startsWith("'''", i)) { q = body.slice(i, i + 3); i += 3; continue; }
      if (ch === '"' || ch === "'") { q = ch; i++; continue; }
      if (ch === '(' || ch === '[' || ch === '{') d++;
      else if (ch === ')' || ch === ']') d--;
      else if (ch === '}') { if (--d === 0) break; }
      else if (d === 1 && ch === '!' && body[i + 1] !== '=' && bangIdx < 0 && colonIdx < 0) bangIdx = i;
      else if (d === 1 && ch === ':' && body[i + 1] !== '=' && colonIdx < 0) colonIdx = i;
      i++;
    }
    if (d !== 0 || q !== null) return null;
    const rawExpr = body.slice(exprStart, bangIdx >= 0 ? bangIdx : colonIdx >= 0 ? colonIdx : i).replace(/=\s*$/, '');
    const exprToks = tokenizePython(rawExpr, depth + 1);
    if (!exprToks?.length) return null;
    exprs.push(exprToks);
    if (colonIdx >= 0) {
      const spec = parseFStringBody(body.slice(colonIdx + 1, i), isRaw, depth + 1, true);
      if (!spec) return null;
      literals.push(...spec.literals); exprs.push(...spec.exprs);
    }
    i++;
  }
  const tail = isRaw ? lit : decodePythonEscapes(lit);
  if (tail === null) return null;
  literals.push(tail);
  return { literals, exprs };
}

export function tokenizePython(rawCode: string, depth = 0): PyToken[] | null {
  const code = rawCode.replace(/\r\n?/g, '\n');
  const out: PyToken[] = [];
  const stack: string[] = [];
  const closeFor: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  for (let i = 0; i < code.length; ) {
    const c = code[i]!;
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === '\\') { if (code[i + 1] === '\n') { i += 2; continue; } return null; }
    if (c === '\n') { if (!stack.length) out.push({ kind: 'NEWLINE' }); i++; continue; }
    if (c === '#') { while (i < code.length && code[i] !== '\n') i++; continue; }
    STR_PREFIX_RE.lastIndex = i;
    const pm = STR_PREFIX_RE.exec(code);
    if (pm) {
      const prefix = pm[1]!.toLowerCase();
      if (!VALID_STR_PREFIXES.has(prefix)) return null;
      const qStart = i + prefix.length;
      const quote = code.startsWith('"""', qStart) ? '"""' : code.startsWith("'''", qStart) ? "'''" : code[qStart]!;
      let j = qStart + quote.length, rawBody = '', closed = false;
      while (j < code.length) {
        if (code[j] === '\\') { if (j + 1 >= code.length) return null; rawBody += code[j]! + code[j + 1]!; j += 2; continue; }
        if (code.startsWith(quote, j)) { closed = true; j += quote.length; break; }
        if (quote.length === 1 && code[j] === '\n') return null;
        rawBody += code[j++]!;
      }
      if (!closed) return null;
      i = j;
      if (prefix.includes('f')) {
        const parsed = parseFStringBody(rawBody, prefix.includes('r'), depth);
        if (!parsed) return null;
        out.push({ kind: 'FSTRING', ...parsed });
      } else {
        const value = prefix.includes('r') ? rawBody : decodePythonEscapes(rawBody);
        if (value === null) return null;
        out.push({ kind: prefix.includes('b') ? 'BYTES' : 'STRING', value });
      }
      continue;
    }
    if (c.charCodeAt(0) > 0x7f) return null;
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < code.length && /[A-Za-z0-9_]/.test(code[j]!)) j++;
      if (j < code.length && (code[j] === '"' || code[j] === "'")) return null;
      out.push({ kind: 'IDENT', value: code.slice(i, j) }); i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(code[i + 1] ?? ''))) {
      NUMBER_RE.lastIndex = i;
      const m = NUMBER_RE.exec(code);
      if (!m) return null;
      out.push({ kind: 'NUMBER', value: m[0]! }); i += m[0]!.length; continue;
    }
    if (c in closeFor) { stack.push(closeFor[c]!); out.push({ kind: 'OP', value: c }); i++; continue; }
    if (c === ')' || c === ']' || c === '}') { if (stack.pop() !== c) return null; out.push({ kind: 'OP', value: c }); i++; continue; }
    const op = MULTI_OPS.has(code.slice(i, i + 3)) ? code.slice(i, i + 3) : MULTI_OPS.has(code.slice(i, i + 2)) ? code.slice(i, i + 2) : '.,:;+-*/%@&|^~<>=!?'.includes(c) ? c : '';
    if (!op) return null;
    out.push({ kind: 'OP', value: op }); i += op.length;
  }
  return stack.length === 0 ? out : null;
}

const isEndStmt = (t?: PyToken) => !t || t.kind === 'NEWLINE' || (t.kind === 'OP' && t.value === ';');
const isOp = (t: PyToken | undefined, v: string): t is { kind: 'OP'; value: string } => t?.kind === 'OP' && t.value === v;
const isId = (t: PyToken | undefined, v?: string): t is { kind: 'IDENT'; value: string } => t?.kind === 'IDENT' && (v === undefined || t.value === v);
const allStreams = (tokens: PyToken[]): PyToken[][] => [tokens, ...tokens.flatMap((t) => (t.kind === 'FSTRING' ? t.exprs.flatMap(allStreams) : []))];

function hasSecretOrDunderLiteral(tokens: PyToken[], secretRe: RegExp): boolean {
  const bad = (s: string) => /__\w+__/.test(s) || isSecretPath(s, secretRe) || secretRe.test([...s].reverse().join(''));
  for (const stream of allStreams(tokens)) {
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind === 'STRING' || t.kind === 'BYTES') {
        if (bad(t.value)) return true;
        let folded = t.value, j = i;
        while (j + 1 < stream.length) {
          const nxt = stream[j + 1]!;
          if (nxt.kind === 'STRING' || nxt.kind === 'BYTES') { folded += nxt.value; j++; continue; }
          if (isOp(nxt, '+') && (stream[j + 2]?.kind === 'STRING' || stream[j + 2]?.kind === 'BYTES')) { folded += (stream[j + 2] as { value: string }).value; j += 2; continue; }
          break;
        }
        if (j > i && bad(folded)) return true;
      } else if (t.kind === 'FSTRING') {
        if (bad(t.literals.join('')) || t.literals.some(bad)) return true;
      } else if (isOp(t, '[') || isOp(t, '(')) {
        const close = t.value === '[' ? ']' : ')', parts: string[] = [];
        let ok = true;
        for (let j = i + 1; j < stream.length; j++) {
          const u = stream[j]!;
          if (isOp(u, close)) break;
          if (isOp(u, ',')) continue;
          if (u.kind === 'STRING' || u.kind === 'BYTES') parts.push(u.value); else { ok = false; break; }
        }
        if (ok && parts.length >= 2 && (bad(parts.join('')) || isSecretPath(parts.join('/'), secretRe))) return true;
      }
    }
  }
  return false;
}

function splitCallArgs(tokens: PyToken[], openIdx: number): { args: PyToken[][]; closeIdx: number } | null {
  let depth = 0, closeIdx = -1;
  for (let i = openIdx; i < tokens.length; i++) {
    if (isOp(tokens[i], '(')) depth++;
    else if (isOp(tokens[i], ')') && --depth === 0) { closeIdx = i; break; }
  }
  if (closeIdx < 0) return null;
  const args: PyToken[][] = [];
  let cur: PyToken[] = [];
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const t = tokens[i]!;
    if (t.kind === 'OP' && '([{'.includes(t.value)) depth++;
    else if (t.kind === 'OP' && ')]}'.includes(t.value)) depth--;
    else if (isOp(t, ',') && depth === 0) { args.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length) args.push(cur);
  return { args, closeIdx };
}

function parseAndValidateImports(tokens: PyToken[], confined: boolean) {
  const imports = new Set<string>(), importIdx = new Set<number>(), importedNames = new Map<string, string>();
  const fail = { ok: false, imports, importIdx, importedNames };
  const readAlias = (j: number) => {
    if (!isId(tokens[j], 'as')) return { alias: undefined as string | undefined, next: j };
    importIdx.add(j++);
    if (!isId(tokens[j])) return null;
    importIdx.add(j);
    return { alias: (tokens[j] as { value: string }).value, next: j + 1 };
  };
  const readMod = (s: number) => {
    if (!isId(tokens[s])) return null;
    let mod = (tokens[s] as { value: string }).value, j = s + 1;
    importIdx.add(s);
    while (isOp(tokens[j], '.') && isId(tokens[j + 1])) { importIdx.add(j); importIdx.add(j + 1); mod += '.' + (tokens[j + 1] as { value: string }).value; j += 2; }
    const top = mod.split('.')[0]!;
    if (!READ_PY_MODULES.has(top) || (confined && FS_MODULES.has(top)) || (mod.includes('.') && mod !== 'os.path')) return null;
    imports.add(top);
    return { mod, next: j };
  };
  let atStart = true, sawBlock = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isEndStmt(t)) { atStart = true; continue; }
    if (atStart && t.kind === 'IDENT' && CONTROL_HEADER_KWS.has(t.value)) sawBlock = true;
    if (!isId(t, 'import') && !isId(t, 'from')) { atStart = false; continue; }
    if (!atStart || sawBlock) return fail;
    importIdx.add(i);
    if (t.value === 'import') {
      let j = i + 1, count = 0;
      while (j < tokens.length && !isEndStmt(tokens[j])) {
        const m = readMod(j);
        if (!m) return fail;
        const a = readAlias(m.next);
        if (!a) return fail;
        j = a.next;
        if (a.alias && (/^(?:os|sys|os\.path|pathlib|re|glob)$/.test(m.mod) || TRUSTED_BUILTINS.has(a.alias) || a.alias.startsWith('_'))) return fail;
        count++;
        if (isOp(tokens[j], ',')) { importIdx.add(j++); continue; }
        if (!isEndStmt(tokens[j])) return fail;
        break;
      }
      if (!count) return fail;
      i = j - 1;
    } else {
      const m = readMod(i + 1);
      if (!m || !isId(tokens[m.next], 'import')) return fail;
      let j = m.next, paren = false, count = 0;
      importIdx.add(j++);
      if (isOp(tokens[j], '(')) { paren = true; importIdx.add(j++); }
      while (j < tokens.length) {
        if (paren && isOp(tokens[j], ')')) { importIdx.add(j++); paren = false; break; }
        if (!paren && isEndStmt(tokens[j])) break;
        if (!isId(tokens[j])) return fail;
        const sym = (tokens[j] as { value: string }).value;
        importIdx.add(j++);
        if (sym.startsWith('_') || FORBIDDEN_IDENTS.has(sym) || FRAME_INTROSPECTION_RE.test(sym) || !ALLOWED_ATTRS.has(sym) || (sym === 'compile' && m.mod !== 're')) return fail;
        const a = readAlias(j);
        if (!a || (a.alias && (a.alias.startsWith('_') || TRUSTED_BUILTINS.has(a.alias)))) return fail;
        j = a.next;
        if ((m.mod === 'os' && (!READ_OS_ATTRS.has(sym) || (a.alias && sym !== 'path'))) || (m.mod === 'sys' && (!READ_SYS_ATTRS.has(sym) || a.alias))
          || (m.mod === 'os.path' && !READ_OS_PATH_ATTRS.has(sym)) || (m.mod === 'pathlib' && (!READ_PATHLIB_ATTRS.has(sym) || a.alias))
          || (!/^(?:os|sys|os\.path|pathlib)$/.test(m.mod) && sym !== m.mod && READ_PY_MODULES.has(sym))) return fail;
        importedNames.set(a.alias ?? sym, `${m.mod}.${sym}`);
        count++;
        if (isOp(tokens[j], ',')) { importIdx.add(j++); continue; }
        if (paren) { if (isOp(tokens[j], ')')) { importIdx.add(j++); paren = false; break; } return fail; }
        if (!isEndStmt(tokens[j])) return fail;
        break;
      }
      if (paren || !count) return fail;
      i = j - 1;
    }
    atStart = false;
  }
  return allStreams(tokens).slice(1).some((s) => s.some((t) => isId(t, 'import') || isId(t, 'from'))) ? fail : { ok: true, imports, importIdx, importedNames };
}

function formatCallIsSafe(stream: PyToken[], dotIdx: number): boolean {
  const prev = stream[dotIdx - 1], before = stream[dotIdx - 2];
  if (!prev || prev.kind !== 'STRING' || !isOp(stream[dotIdx + 2], '(') || prev.value.includes('__')
    || (before && (before.kind === 'STRING' || before.kind === 'BYTES' || before.kind === 'FSTRING'))) return false;
  const rest = prev.value.replace(/\{\{|\}\}/g, '').replace(/\{[A-Za-z0-9_]*(?:![rsa])?(?::[^{}]*)?\}/g, '');
  return !rest.includes('{') && !rest.includes('}');
}

const isPathCtorUse = (s: PyToken[], i: number) =>
  isOp(s[i + 1], '(') || (isOp(s[i + 1], '.') && (isId(s[i + 2], 'home') || isId(s[i + 2], 'cwd')));

function opensAreReadOnly(tokens: PyToken[], hasPathlib: boolean, confined: boolean): boolean {
  for (const stream of allStreams(tokens)) {
    for (let i = 0; i < stream.length; i++) {
      if (!isId(stream[i], 'open')) continue;
      if (confined || !isOp(stream[i + 1], '(')) return false;
      const parsed = splitCallArgs(stream, i + 1);
      if (!parsed) return false;
      const isMethod = isOp(stream[i - 1], '.');
      if (isMethod && !hasPathlib) return false;
      const pos: PyToken[][] = [], kw = new Map<string, PyToken[]>();
      for (const arg of parsed.args) {
        if (!arg.length || isOp(arg[0], '*') || isOp(arg[0], '**')) return false;
        if (arg.length >= 3 && arg[0]!.kind === 'IDENT' && isOp(arg[1], '=')) {
          const k = arg[0]!.value;
          if (!/^(?:mode|encoding|errors|newline|buffering)$/.test(k) || kw.has(k)) return false;
          kw.set(k, arg.slice(2));
        } else pos.push(arg);
      }
      const modeAt = isMethod ? 0 : 1;
      if ((!isMethod && pos.length < 1) || pos.length > modeAt + 1 || (pos[modeAt] && kw.has('mode'))) return false;
      let mode = pos[modeAt] ?? kw.get('mode');
      if (mode) {
        while (mode.length >= 2 && isOp(mode[0], '(') && isOp(mode[mode.length - 1], ')')) mode = mode.slice(1, -1);
        if (mode.length !== 1 || mode[0]!.kind !== 'STRING' || !/^(?:[bt]*r[btU]*|U)$/.test(mode[0]!.value)) return false;
      }
    }
  }
  return true;
}

export interface ReadOnlyPythonOptions { confined?: boolean; rootCwd?: boolean; argv?: string[]; allowSysArgv?: boolean }

function nonStringTextOf(tokens: PyToken[]): string {
  return tokens.map((t) => (t.kind === 'IDENT' || t.kind === 'NUMBER' || t.kind === 'OP' ? t.value : t.kind === 'NEWLINE' ? '\n' : t.kind === 'FSTRING' ? t.exprs.map(nonStringTextOf).join(' ') : ' ')).join(' ');
}

export function analyzeReadOnlyPython(code: string, secretRe: RegExp, opts: ReadOnlyPythonOptions = {}): { ok: boolean; imports: Set<string>; nonStringText: string } {
  const confined = !!opts.confined, rootCwd = !!opts.rootCwd, allowSysArgv = opts.allowSysArgv !== false;
  const fail = { ok: false, imports: new Set<string>(), nonStringText: '' };
  if (!code.trim() || code.length > MAX_PY_CODE_LEN || code.charCodeAt(0) === 0xfeff) return fail;
  if (code.split(/\r\n|\n|\r/, 2).some((l) => /^\s*#.*coding[:=]/i.test(l))) return fail;
  const tokens = tokenizePython(code);
  if (!tokens?.length || hasSecretOrDunderLiteral(tokens, secretRe)) return fail;

  const imp = parseAndValidateImports(tokens, confined);
  if (!imp.ok) return fail;
  const hasPathlib = imp.imports.has('pathlib') || tokens.some((t) => t.kind === 'IDENT' && READ_PATHLIB_ATTRS.has(t.value));
  if (confined && hasPathlib) return fail;

  const globWalkFns = set('glob rglob iglob walk listdir scandir');
  for (const [si, stream] of allStreams(tokens).entries()) {
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind === 'STRING' && UNSAFE_GLOB_RE.test(t.value)) return fail;
      if (t.kind !== 'IDENT') continue;
      if (t.value.includes('__') || FORBIDDEN_IDENTS.has(t.value) || FRAME_INTROSPECTION_RE.test(t.value)) return fail;
      if (!allowSysArgv && ((t.value === 'argv' && isOp(stream[i - 1], '.') && isId(stream[i - 2], 'sys')) || imp.importedNames.get(t.value) === 'sys.argv')) return fail;
      if (globWalkFns.has(t.value) && isOp(stream[i + 1], '(')) {
        if (confined) return fail;
        const p = splitCallArgs(stream, i + 1);
        if (!p || p.args.some((a) => a.some((tok) => tok.kind === 'STRING' && (UNSAFE_GLOB_RE.test(tok.value) || (rootCwd && /^[./~]/.test(tok.value)))))) return fail;
      }
      if (t.value === 'home' && isOp(stream[i - 1], '.') && (confined || rootCwd)) return fail;
      if (isOp(stream[i - 1], '.')) {
        if (t.value.startsWith('_') || !ALLOWED_ATTRS.has(t.value) || (hasPathlib && PATHLIB_MUTATE_ATTRS.has(t.value))) return fail;
        if (t.value === 'compile' && !(isId(stream[i - 2], 're') && isOp(stream[i + 1], '('))) return fail;
        if (t.value === 'write' && !(isId(stream[i - 4], 'sys') && isOp(stream[i - 3], '.') && (isId(stream[i - 2], 'stdout') || isId(stream[i - 2], 'stderr')))) return fail;
        if (t.value === 'format' && !formatCallIsSafe(stream, i - 1)) return fail;
        if (READ_PATHLIB_ATTRS.has(t.value) && !isPathCtorUse(stream, i)) return fail;
        continue;
      }
      if (si === 0 && imp.importIdx.has(i)) continue;
      if ((t.value === 'compile' && imp.importedNames.get('compile') !== 're.compile') || t.value === 'match') return fail;
      if (t.value === 'os') {
        if (confined || !isOp(stream[i + 1], '.') || !isId(stream[i + 2]) || !READ_OS_ATTRS.has((stream[i + 2] as { value: string }).value)) return fail;
        if (isId(stream[i + 2], 'path') && isOp(stream[i + 3], '.') && (!isId(stream[i + 4]) || !READ_OS_PATH_ATTRS.has((stream[i + 4] as { value: string }).value))) return fail;
      }
      if (t.value === 'sys' && (!isOp(stream[i + 1], '.') || !isId(stream[i + 2]) || !READ_SYS_ATTRS.has((stream[i + 2] as { value: string }).value))) return fail;
      if (READ_PATHLIB_ATTRS.has(t.value) && !isPathCtorUse(stream, i)) return fail;
    }
  }
  return opensAreReadOnly(tokens, hasPathlib, confined) ? { ok: true, imports: imp.imports, nonStringText: nonStringTextOf(tokens) } : fail;
}

const RISKY_CODE_NO_OPEN_RE = /\b(rmtree|unlink|rmdir|remove|rmSync|rm\s*\(|writeFile|appendFile|write_text|write_bytes|subprocess|child_process|exec(?:Sync|File)?\s*\(|spawn|system\s*\(|popen|requests\.(?:post|put|patch|delete)|fetch\s*\(|urllib|http\.request|https\.request|socket|do shell script|chmod|chown|rename)\b/i;
const FORBIDDEN_UNQUOTED_CHAR_RE = /['"\\;|&<>(){}$`*?[\]~!#]/;

function tokenizeStrictSimpleCommand(rawCmd: string): { value: string; quote: "'" | '"' | null }[] | null {
  if (!rawCmd || rawCmd.includes('\0')) return null;
  const s = rawCmd.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!s) return null;
  const out: { value: string; quote: "'" | '"' | null }[] = [];
  for (let i = 0; i < s.length; ) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (out.length >= 4) return null;
    const c = s[i]!;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0 || (end + 1 < s.length && s[end + 1] !== ' ' && s[end + 1] !== '\t')) return null;
      out.push({ value: s.slice(i + 1, end), quote: "'" }); i = end + 1;
    } else if (c === '"') {
      let val = '', closed = false;
      for (i++; i < s.length; i++) {
        const ch = s[i]!;
        if (ch === '"') { closed = true; i++; break; }
        if ('$`!\r'.includes(ch)) return null;
        if (ch === '\\') { const nx = s[++i]; if (!nx || '\n\r$`!'.includes(nx)) return null; val += nx === '"' || nx === '\\' ? nx : `\\${nx}`; }
        else val += ch;
      }
      if (!closed || (i < s.length && s[i] !== ' ' && s[i] !== '\t')) return null;
      out.push({ value: val, quote: '"' });
    } else {
      const start = i;
      while (i < s.length && s[i] !== ' ' && s[i] !== '\t') {
        const ch = s[i]!;
        if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || FORBIDDEN_UNQUOTED_CHAR_RE.test(ch) || (i === start && ch === '=')) return null;
        i++;
      }
      out.push({ value: s.slice(start, i), quote: null });
    }
  }
  return out;
}

export type StrictPythonCommand =
  | { mode: 'inline'; rawBin: string; code: string }
  | { mode: 'script'; rawBin: string; scriptArg: string };

export function parseStrictPythonCommand(rawCmd: string): StrictPythonCommand | null {
  const tokens = tokenizeStrictSimpleCommand(rawCmd);
  if (!tokens || (tokens.length !== 3 && tokens.length !== 4)) return null;
  const [binTok, flagTok, third, fourth] = tokens;
  if (binTok!.quote !== null || flagTok!.quote !== null || flagTok!.value !== '-I') return null;
  const rawBin = binTok!.value;
  if (!/^python3(?:\.\d+)*$/.test(rawBin) && !(rawBin.startsWith('/') && path.posix.normalize(rawBin) === rawBin && TRUSTED_PY_BIN_PREFIX_RE.test(rawBin))) return null;
  if (tokens.length === 4) {
    return third!.quote === null && third!.value === '-c' && (fourth!.quote === "'" || fourth!.quote === '"') ? { mode: 'inline', rawBin, code: fourth!.value } : null;
  }
  const scriptArg = third!.value;
  return !scriptArg || scriptArg.startsWith('-') || scriptArg.startsWith('~') || /[\r\n\0]/.test(scriptArg) || scriptArg.split('/').includes('..')
    ? null
    : { mode: 'script', rawBin, scriptArg };
}

function readWorktreeScript(scriptArg: string, execCwd: string, worktreeRoot: string, home: string | undefined, secretRe: RegExp): { realScript: string; code: string } | null {
  const within = (c: string, d: string) => c.startsWith(d.endsWith(path.sep) ? d : `${d}${path.sep}`);
  const absWt = path.resolve(worktreeRoot);
  let realScript: string, fd = -1;
  try {
    const realWt = fs.realpathSync.native(absWt), absScript = path.resolve(execCwd, scriptArg);
    if (!within(absScript, absWt) && !within(absScript, realWt)) return null;
    realScript = fs.realpathSync.native(absScript);
    if (!within(realScript, realWt) || /[\r\n\0]/.test(realScript) || isSecretPath(scriptArg, secretRe) || isSecretPath(absScript, secretRe) || isSecretPath(realScript, secretRe) || isSandboxSecretPath(absScript, home) || isSandboxSecretPath(realScript, home)) return null;
    fd = fs.openSync(realScript, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !st.size || st.size > MAX_PY_CODE_LEN) return null;
    const buf = Buffer.alloc(MAX_PY_CODE_LEN + 1);
    let total = 0;
    for (let n; total <= MAX_PY_CODE_LEN && (n = fs.readSync(fd, buf, total, buf.length - total, null)) > 0; ) total += n;
    const slice = buf.subarray(0, total);
    if (!total || total > MAX_PY_CODE_LEN || slice.includes(0) || (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf)) return null;
    const code = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice);
    return code.split(/\r\n|\n|\r/, 2).some((l) => /^\s*#.*coding[:=]/i.test(l)) ? null : { realScript, code };
  } catch { return null; }
  finally { if (fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

export interface SandboxedPythonContext { cwd: string; extraDirs?: string[]; home?: string; confined?: boolean; sandboxAvailable?: boolean; pythonBin?: string }
export interface SandboxedPythonHookOpts { secretRe: RegExp; worktreeRoot: string; confinedRoots?: readonly string[]; rootCwd: boolean }
export type SandboxedPythonHookResult = { decision: 'allow'; sandboxedCommand: string } | { decision: 'ask'; reason: string; sandboxUnavailable: true };

export function trySandboxedReadOnlyPython(cmd: string, ask: PermissionAsk, ctx: SandboxedPythonContext, opts: SandboxedPythonHookOpts): SandboxedPythonHookResult | null {
  const parsed = parseStrictPythonCommand(cmd);
  if (!parsed || opts.secretRe.test(cmd) || isSecretPath(ctx.cwd, opts.secretRe) || isSandboxSecretPath(ctx.cwd, ctx.home)) return null;
  let code: string, realScript: string | undefined;
  if (parsed.mode === 'inline') code = parsed.code;
  else {
    if (!path.isAbsolute(parsed.scriptArg) && !ask.cwd) return null;
    const loaded = readWorktreeScript(parsed.scriptArg, ctx.cwd, opts.worktreeRoot, ctx.home, opts.secretRe);
    if (!loaded) return null;
    ({ code, realScript } = loaded);
  }
  const analysis = analyzeReadOnlyPython(code, opts.secretRe, { confined: !!ctx.confined, rootCwd: opts.rootCwd, allowSysArgv: false });
  if (!analysis.ok || RISKY_CODE_NO_OPEN_RE.test(analysis.nonStringText)) return null;
  const deny = (reason: string): SandboxedPythonHookResult => ({ decision: 'ask', reason, sandboxUnavailable: true });
  if (ask.canRewriteCommand === false) return deny('읽기 전용 파이썬 샌드박스를 적용할 수 없는 실행 경로예요.');
  if (!(ctx.sandboxAvailable ?? isSandboxExecAvailable())) return deny('읽기 전용 파이썬 샌드박스(macOS sandbox-exec)를 사용할 수 없어요.');
  const pyBin = ctx.pythonBin !== undefined ? (TRUSTED_PY_BIN_PREFIX_RE.test(ctx.pythonBin) ? ctx.pythonBin : null) : resolveTrustedPythonBin(parsed.rawBin);
  if (!pyBin) return deny('신뢰할 수 있는 파이썬 3 바이너리를 찾을 수 없어요.');
  const profile = readOnlyPythonSandboxProfile({ home: ctx.home, confined: ctx.confined, allowedRoots: opts.confinedRoots });
  if (!profile) return deny('경로에 ASCII가 아닌 문자가 있어 파이썬 샌드박스 프로필을 만들 수 없어요.');
  return {
    decision: 'allow',
    sandboxedCommand: parsed.mode === 'inline'
      ? buildSandboxedPythonCommand({ bin: pyBin, mode: 'inline', code, profile, home: ctx.home })
      : buildSandboxedPythonCommand({ bin: pyBin, mode: 'script', scriptPath: realScript!, profile, home: ctx.home }),
  };
}
