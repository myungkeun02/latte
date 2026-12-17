/**
 * Narrowed read-only Python pre-filter & exact-shape hook (owner 2026-12-09).
 *
 * Layered security model (invariant):
 * - Layer 1 (Security boundary): macOS `sandbox-exec` default-deny SBPL profile + `python3 -I` + `env -u __PYVENV_LAUNCHER__`
 *   (`policy-python-sandbox.ts`) enforces no filesystem writes, no network, no process fork/exec, and no secret reads at the kernel level.
 * - Layer 2 (Fast fail-closed pre-filter): `parseStrictPythonCommand` accepts ONLY a single simple command (no pipes,
 *   `;`, `&&`, `||`, redirections, substitutions, loops, wrappers, or extra flags) of exact shape
 *   `python3 -I -c '<code>'` or `python3 -I <script under worktree>`, and `analyzeReadOnlyPython` verifies the Python source
 *   contains no writes, network, exec, unsafe modules, or secret paths.
 * - Anything outside this exact shape returns `null` so `policy.ts` falls through to `origin/main` unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSandboxedPythonCommand,
  isSandboxExecAvailable,
  isSandboxSecretPath,
  readOnlyPythonSandboxProfile,
  resolveTrustedPythonBin,
  TRUSTED_PY_BIN_PREFIX_RE,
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

const MULTI_OPS = new Set([
  '**=', '//=', '>>=', '<<=', '==', '!=', '<=', '>=', ':=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '->', '**', '//', '<<', '>>',
]);
const AUG_ASSIGN_OPS = new Set(['+=', '-=', '*=', '/=', '%=', '**=', '//=', '&=', '|=', '^=', '>>=', '<<=']);

/** Maximum source length analyzed by `analyzeReadOnlyPython` (caps worst-case sync policy cost). */
const MAX_PY_CODE_LEN = 4096;

/** Modules a read-only one-liner may import: parsing, text, maths, dates, listing files. */
export const READ_PY_MODULES = new Set([
  'json', 're', 'collections', 'datetime', 'math', 'itertools', 'statistics', 'csv', 'textwrap', 'pprint',
  'glob', 'os', 'pathlib', 'sys', 'hashlib', 'base64', 'string', 'unicodedata', 'difflib', 'fnmatch', 'plistlib',
  'calendar', 'decimal', 'heapq', 'bisect',
]);

/** Filesystem-touching modules disallowed in confined (bot) sessions. */
const FS_MODULES = new Set(['os', 'pathlib', 'glob', 'fnmatch']);

export const READ_OS_ATTRS = new Set([
  'path', 'listdir', 'walk', 'scandir', 'stat', 'lstat', 'getcwd', 'sep', 'linesep', 'curdir', 'pardir', 'name',
]);

export const READ_OS_PATH_ATTRS = new Set([
  'abspath', 'altsep', 'basename', 'commonpath', 'commonprefix', 'curdir', 'dirname', 'exists', 'expanduser',
  'extsep', 'getatime', 'getctime', 'getmtime', 'getsize', 'isabs', 'isdir', 'isfile', 'islink', 'ismount',
  'join', 'lexists', 'normcase', 'normpath', 'pardir', 'pathsep', 'realpath', 'relpath', 'samefile',
  'sep', 'split', 'splitdrive', 'splitext',
]);

export const READ_SYS_ATTRS = new Set([
  'argv', 'stdin', 'stdout', 'stderr', 'exit', 'version', 'version_info', 'platform', 'maxsize',
]);

const READ_PATHLIB_ATTRS = new Set(['Path', 'PurePath', 'PurePosixPath', 'PureWindowsPath']);

/** Builtin & trusted names that may never be shadowed by assignment, `for`, `as`, `lambda`, or import alias. */
const TRUSTED_BUILTINS = new Set([
  'str', 'bytes', 'bytearray', 'sorted', 'reversed', 'list', 'tuple', 'dict', 'set', 'frozenset',
  'iter', 'enumerate', 'filter', 'map', 'zip', 'range', 'len', 'sum', 'int', 'float', 'bool', 'abs',
  'round', 'min', 'max', 'print', 'open', 'repr', 'ascii', 'format', 'isinstance', 'issubclass',
  'callable', 'chr', 'ord', 'hasattr', 'next', 'any', 'all', 'slice', 'object', 'super', 'Decimal',
  'Path', 'PurePath', 'PurePosixPath', 'PureWindowsPath', 'os', 'sys', 're', 'glob', 'pathlib',
]);

/**
 * Explicit allowlist for every attribute access (`obj.attr`) in a read-only one-liner.
 * Anything outside this set — including frame/code/generator/coroutine/traceback introspection
 * (`gi_frame`, `f_builtins`, `cr_frame`, `co_*`), submodule re-exports (`csv.types`, `json.codecs`,
 * `glob.os`), and write/delete/chmod methods — is refused by construction.
 */
const ALLOWED_ATTRS = new Set([
  // str / bytes read-only methods
  'strip', 'lstrip', 'rstrip', 'split', 'rsplit', 'splitlines', 'join', 'replace', 'find', 'rfind', 'index', 'rindex',
  'count', 'startswith', 'endswith', 'lower', 'upper', 'title', 'capitalize', 'casefold', 'swapcase', 'encode', 'decode',
  'isdigit', 'isalpha', 'isalnum', 'isspace', 'islower', 'isupper', 'isnumeric', 'isdecimal', 'isascii', 'isprintable',
  'istitle', 'removeprefix', 'removesuffix', 'partition', 'rpartition', 'zfill', 'ljust', 'rjust', 'center', 'expandtabs',
  'format',
  // dict / list / tuple / set / Counter / deque methods
  'get', 'keys', 'values', 'items', 'pop', 'popitem', 'setdefault', 'update', 'append', 'extend', 'insert', 'sort',
  'reverse', 'clear', 'add', 'discard', 'union', 'intersection', 'difference', 'symmetric_difference', 'issubset',
  'issuperset', 'isdisjoint', 'most_common', 'elements', 'subtract', 'total', 'appendleft', 'extendleft', 'popleft',
  'rotate', 'copy',
  // int / float / Decimal
  'bit_length', 'bit_count', 'to_bytes', 'from_bytes', 'is_integer', 'as_integer_ratio', 'quantize', 'normalize',
  'real', 'imag',
  // file / sys.stdin / sys.stdout / sys.stderr (write is further gated to sys.stdout/sys.stderr only)
  'read', 'readline', 'readlines', 'close', 'seek', 'tell', 'readable', 'seekable', 'flush', 'encoding', 'isatty',
  'write', 'name', 'mode',
  // Path / DirEntry / stat_result read-only attributes & methods
  'open', 'read_text', 'read_bytes', 'exists', 'is_file', 'is_dir', 'is_symlink', 'is_absolute', 'is_relative_to',
  'stat', 'lstat', 'resolve', 'expanduser', 'absolute', 'as_posix', 'as_uri', 'glob', 'rglob', 'iterdir', 'joinpath',
  'relative_to', 'match', 'samefile', 'readlink', 'home', 'cwd', 'parent', 'parents', 'parts', 'stem', 'suffix',
  'suffixes', 'anchor', 'drive', 'root', 'path', 'st_size', 'st_mtime', 'st_ctime', 'st_atime', 'st_mode', 'st_uid',
  'st_gid', 'st_nlink', 'st_ino', 'st_dev',
  // re & Match (`compile` is gated specifically to `re.compile`)
  'compile', 'search', 'findall', 'finditer', 'sub', 'subn', 'fullmatch', 'escape', 'group', 'groups', 'groupdict',
  'start', 'end', 'span', 'string', 'IGNORECASE', 'MULTILINE', 'DOTALL', 'VERBOSE', 'ASCII', 'UNICODE', 'I', 'M', 'S', 'X', 'A', 'U',
  // json / csv / plistlib
  'load', 'loads', 'dumps', 'JSONDecodeError', 'reader', 'DictReader', 'Sniffer', 'field_size_limit', 'FMT_XML', 'FMT_BINARY',
  // os / os.path / sys / pathlib classes
  ...READ_OS_ATTRS, ...READ_OS_PATH_ATTRS, ...READ_SYS_ATTRS, ...READ_PATHLIB_ATTRS,
  // glob / fnmatch
  'iglob', 'has_magic', 'fnmatch', 'fnmatchcase', 'filter', 'translate',
  // collections
  'Counter', 'defaultdict', 'OrderedDict', 'deque', 'ChainMap',
  // datetime / calendar
  'datetime', 'date', 'time', 'timedelta', 'timezone', 'now', 'utcnow', 'today', 'fromtimestamp', 'utcfromtimestamp',
  'fromisoformat', 'strptime', 'strftime', 'isoformat', 'timestamp', 'total_seconds', 'year', 'month', 'day', 'hour',
  'minute', 'second', 'microsecond', 'days', 'seconds', 'microseconds', 'weekday', 'isoweekday', 'isocalendar',
  'tzinfo', 'utcoffset', 'utc', 'astimezone', 'monthrange', 'isleap', 'month_name', 'day_name', 'timegm',
  // math / statistics / decimal / heapq / bisect
  'ceil', 'floor', 'trunc', 'sqrt', 'isqrt', 'pow', 'exp', 'log', 'log2', 'log10', 'sin', 'cos', 'tan', 'asin', 'acos',
  'atan', 'atan2', 'hypot', 'fabs', 'fsum', 'prod', 'gcd', 'lcm', 'comb', 'perm', 'factorial', 'isnan', 'isinf',
  'isfinite', 'isclose', 'pi', 'e', 'tau', 'inf', 'nan', 'mean', 'fmean', 'median', 'median_low', 'median_high',
  'multimode', 'stdev', 'pstdev', 'variance', 'pvariance', 'quantiles', 'Decimal', 'ROUND_HALF_UP', 'ROUND_HALF_EVEN',
  'ROUND_DOWN', 'ROUND_UP', 'heappush', 'heappop', 'heapify', 'nlargest', 'nsmallest', 'bisect', 'bisect_left',
  'bisect_right', 'insort',
  // itertools
  'chain', 'islice', 'groupby', 'product', 'permutations', 'combinations', 'combinations_with_replacement', 'accumulate',
  'compress', 'dropwhile', 'takewhile', 'filterfalse', 'zip_longest', 'starmap', 'tee', 'cycle', 'repeat', 'pairwise',
  'batched', 'from_iterable',
  // hashlib / base64 / difflib / textwrap / pprint / string / unicodedata
  'md5', 'sha1', 'sha256', 'sha512', 'sha3_256', 'blake2b', 'blake2s', 'hexdigest', 'digest', 'b64encode', 'b64decode',
  'urlsafe_b64encode', 'urlsafe_b64decode', 'b16encode', 'b16decode', 'b32encode', 'b32decode', 'unified_diff',
  'context_diff', 'ndiff', 'get_close_matches', 'SequenceMatcher', 'ratio', 'quick_ratio', 'dedent', 'indent', 'fill',
  'wrap', 'shorten', 'pprint', 'pformat', 'pp', 'ascii_letters', 'ascii_lowercase', 'ascii_uppercase', 'digits',
  'hexdigits', 'octdigits', 'punctuation', 'whitespace', 'printable', 'capwords', 'category', 'east_asian_width',
  'is_normalized',
]);

/** Identifiers forbidden anywhere in code (dynamic exec, reflection, `type`/`del`, Python 2 builtins, frame introspection, env leaks, writes, process/net APIs). */
const FORBIDDEN_IDENTS = new Set([
  // dynamic code, reflection, `type` (extracts `_io.FileIO` / creates classes), `del` (un-shadows builtins) & Python 2 builtins
  'eval', 'exec', 'execfile', 'file', 'reload', 'raw_input', 'apply', 'intern', 'type', 'del',
  'getattr', 'setattr', 'delattr', 'globals', 'locals', 'vars',
  'breakpoint', 'input', 'help', 'license', 'credits', 'copyright', 'memoryview',
  'ctypes', 'cffi', 'importlib', 'builtins', 'types', 'cell_contents', 'mro',
  'get_type_hints', 'make_dataclass', 'ForwardRef', 'annotations', 'literal_eval', 'attrgetter', 'methodcaller',
  // format-string object-traversal gadgets
  'Formatter', 'vformat', 'get_field', 'get_value', 'format_map',
  // environment / secret leaks
  'expandvars', 'environ', 'getenv', 'putenv', 'unsetenv',
  // stdlib submodules re-exported by allowlisted modules
  'codecs', 'functools', 'copyreg', 'contextlib', 'sre_compile', 'sre_parse',
  'posix', 'nt', 'posixpath', 'ntpath', 'genericpath', 'io', 'shutil', 'subprocess', 'socket', 'random', 'enum',
  // non-read-only stdlib / third-party modules
  'tempfile', 'signal', 'pty', 'multiprocessing', 'threading', 'concurrent', 'webbrowser', 'smtplib', 'ftplib',
  'telnetlib', 'ssl', 'asyncio', 'sqlite3', 'pickle', 'marshal', 'shelve', 'zipfile', 'tarfile', 'gzip', 'bz2', 'lzma',
  'urllib', 'requests', 'httpx', 'aiohttp', 'http',
  // OS process / privilege APIs
  'system', 'popen', 'spawn', 'fork', 'kill', 'execv', 'execve', 'execl', 'execlp', 'execle', 'execvp', 'execvpe',
  'spawnl', 'spawnle', 'spawnlp', 'spawnlpe', 'spawnv', 'spawnve', 'spawnvp', 'spawnvpe', 'posix_spawn', 'posix_spawnp',
  'startfile', 'chdir', 'fchdir', 'chroot', 'setuid', 'setgid', 'seteuid', 'setegid', 'umask',
  // file-mutation methods/APIs
  'write_text', 'write_bytes', 'writelines', 'truncate', 'unlink', 'rmdir', 'mkdir', 'makedirs', 'rename', 'touch',
  'chmod', 'lchmod', 'chown', 'lchown', 'symlink_to', 'hardlink_to', 'link_to', 'remove', 'rmtree', 'removedirs',
  'utime', 'mknod', 'mkfifo', 'writeFile', 'appendFile', 'child_process',
  // path-mutation helpers, CLI entrypoints, hex byte construction, pattern-matching & definitions unnecessary in one-liners
  'with_name', 'with_stem', 'with_suffix', 'with_segments', 'ParserCreate', 'fromhex', 'namedtuple',
  'PosixPath', 'WindowsPath', 'case', 'def', 'class', 'global', 'nonlocal',
]);

/** Non-dunder frame/code/generator/coroutine/traceback introspection attributes (defense in depth beside ALLOWED_ATTRS). */
const FRAME_INTROSPECTION_RE = /^(?:gi|cr|ag|tb|f|co)_/;

/** Methods that mutate or copy when `pathlib` is in play (`str.replace` / `dict.copy` are fine without pathlib). */
const PATHLIB_MUTATE_ATTRS = new Set(['replace', 'copy', 'copy_into', 'move', 'move_into']);

/** Container type constructors that expose unbound mutating methods (`list.append(files, x)`). */
const CONTAINER_TYPE_NAMES = new Set(['list', 'dict', 'set', 'bytearray', 'deque', 'Counter', 'defaultdict', 'OrderedDict', 'ChainMap']);

/** Collection-mutating methods that can insert, remove, or reorder elements in a list/deque/set/dict. */
const COLLECTION_MUTATE_METHODS = new Set([
  'append', 'extend', 'insert', 'appendleft', 'extendleft', 'add', 'update', 'setdefault',
  'pop', 'popleft', 'remove', 'clear', 'reverse', 'sort', 'rotate',
]);

/** Module functions that mutate their first-argument list in place. */
const INPLACE_LIST_FUNCS = new Set(['heappush', 'heappushpop', 'heapreplace', 'insort', 'insort_left', 'insort_right']);

/** Hidden-dot or home-root (`~/`, `~user/`, anchored `/__home__/`) glob wildcard (`~/.s?h/id_*`, `~/*`, `~user/*`, `.*`). */
export const UNSAFE_GLOB_RE = /(?:^|\/)\.[^/]*[*?[]|^~[^/]*\/[^/]*[*?[]|^\/__home__\/[^/]*[*?[]/;

/** Python `posixpath.normpath`: collapses slashes and drops trailing `/` (except root `'/'`). */
function posixNormpath(p: string): string {
  const n = path.posix.normalize(p);
  return n.length > 1 ? n.replace(/\/+$/, '') : n;
}

/** Python `posixpath.dirname`: splits at the last `/`, stripping trailing `/` unless all `/`. */
function posixDirname(p: string): string {
  const i = p.lastIndexOf('/');
  if (i < 0) return '';
  const head = p.slice(0, i + 1);
  if (/^\/+$/.test(head)) return head;
  return head.replace(/\/+$/, '');
}

/** Test a candidate path string (raw, trailing-slash-stripped, and posix-normalized) against `secretRe`. */
export function isSecretPath(s: string, secretRe: RegExp): boolean {
  const strip = (x: string) => x.replace(/\/+$/, '') || x;
  const norm = path.posix.normalize(s);
  return secretRe.test(s) || secretRe.test(strip(s)) || secretRe.test(norm) || secretRe.test(strip(norm));
}

/** Decode Python escape sequences inside a non-raw string/bytes body. Returns null on `\N{...}` or invalid escapes. */
function decodePythonEscapes(raw: string): string | null {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c !== '\\') { out += c; continue; }
    if (i + 1 >= raw.length) return null;
    const n = raw[++i]!;
    if (n === '\n') continue;
    if (n === '\r') { if (raw[i + 1] === '\n') i++; continue; }
    if (n === '\\') { out += '\\'; continue; }
    if (n === "'") { out += "'"; continue; }
    if (n === '"') { out += '"'; continue; }
    if (n === 'n') { out += '\n'; continue; }
    if (n === 'r') { out += '\r'; continue; }
    if (n === 't') { out += '\t'; continue; }
    if (n === 'a') { out += '\x07'; continue; }
    if (n === 'b') { out += '\b'; continue; }
    if (n === 'f') { out += '\f'; continue; }
    if (n === 'v') { out += '\v'; continue; }
    if (n === 'N') return null;
    if (n === 'x') {
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (n === 'u') {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
      continue;
    }
    if (n === 'U') {
      const hex = raw.slice(i + 1, i + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 8;
      continue;
    }
    if (n >= '0' && n <= '7') {
      let oct = n;
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') oct += raw[++i]!;
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') oct += raw[++i]!;
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      continue;
    }
    out += '\\' + n;
  }
  return out;
}

/** Parse the inside of an f-string into literal parts and tokenized `{expr}` slices. Fails closed on nested f-strings or unbalanced syntax. */
function parseFStringBody(body: string, isRaw: boolean, depth: number, inFormatSpec = false): { literals: string[]; exprs: PyToken[][] } | null {
  if (depth > 2) return null;
  const literals: string[] = [];
  const exprs: PyToken[][] = [];
  let cur = '';
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c === '\\' && !isRaw && i + 1 < body.length && body[i + 1] !== '{' && body[i + 1] !== '}') {
      cur += c + body[++i]!;
      i++;
      continue;
    }
    if (c === '{') {
      // CPython PEP 498/701: `{{` only escapes `{` in outer literal text, NEVER inside a format specifier (`f"{1:{{expr}}}"` evaluates `{expr}`!)
      if (!inFormatSpec && body[i + 1] === '{') { cur += '{'; i += 2; continue; }
      const decoded = isRaw ? cur : decodePythonEscapes(cur);
      if (decoded === null) return null;
      literals.push(decoded);
      cur = '';
      i++;
      let pDepth = 0, bDepth = 0, cDepth = 0;
      let q = '';
      const start = i;
      let specAt = -1;
      let convAt = -1;
      const nestedSpecStack: { inSpec: boolean; pDepth: number; bDepth: number; cDepth: number }[] = [];
      for (; i < body.length; i++) {
        const ch = body[i]!;
        if (specAt >= 0) {
          const top = nestedSpecStack[nestedSpecStack.length - 1];
          if (top && !top.inSpec) {
            if (q) {
              if (ch === '\\' && i + 1 < body.length) { i++; continue; }
              if (body.startsWith(q, i)) { i += q.length - 1; q = ''; }
              continue;
            }
            if (body.startsWith('"""', i) || body.startsWith("'''", i)) { q = body.slice(i, i + 3); i += 2; continue; }
            if (ch === '"' || ch === "'") { q = ch; continue; }
            if (ch === '(') { top.pDepth++; continue; }
            if (ch === ')') { if (--top.pDepth < 0) return null; continue; }
            if (ch === '[') { top.bDepth++; continue; }
            if (ch === ']') { if (--top.bDepth < 0) return null; continue; }
            if (ch === '{') { top.cDepth++; continue; }
            if (ch === '}') {
              if (top.cDepth > 0) { top.cDepth--; continue; }
              nestedSpecStack.pop();
              cDepth--;
              continue;
            }
            if (ch === ':' && top.pDepth === 0 && top.bDepth === 0 && top.cDepth === 0) { top.inSpec = true; continue; }
            continue;
          }
          if (ch === '{') { nestedSpecStack.push({ inSpec: false, pDepth: 0, bDepth: 0, cDepth: 0 }); cDepth++; }
          else if (ch === '}') {
            if (cDepth > 0) { nestedSpecStack.pop(); cDepth--; continue; }
            break;
          }
          continue;
        }
        if (q) {
          if (ch === '\\' && i + 1 < body.length) { i++; continue; }
          if (body.startsWith(q, i)) { i += q.length - 1; q = ''; }
          continue;
        }
        if (body.startsWith('"""', i) || body.startsWith("'''", i)) { q = body.slice(i, i + 3); i += 2; continue; }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === '#') return null;
        if (ch === '(') pDepth++;
        else if (ch === ')') { if (--pDepth < 0) return null; }
        else if (ch === '[') bDepth++;
        else if (ch === ']') { if (--bDepth < 0) return null; }
        else if (ch === '{') cDepth++;
        else if (ch === '}') {
          if (cDepth > 0) { cDepth--; continue; }
          if (pDepth !== 0 || bDepth !== 0) return null;
          break;
        } else if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
          if (ch === ':' && specAt < 0) specAt = i;
          else if (ch === '!' && body[i + 1] !== '=' && specAt < 0 && convAt < 0) convAt = i;
        }
      }
      if (i >= body.length || body[i] !== '}' || q) return null;
      if (convAt >= 0) {
        const convEnd = specAt >= 0 ? specAt : i;
        if (!/^[rsa]$/.test(body.slice(convAt + 1, convEnd))) return null;
      }
      const exprEnd = convAt >= 0 ? convAt : specAt >= 0 ? specAt : i;
      let exprText = body.slice(start, exprEnd).trim();
      if (exprText.endsWith('=') && !/[=!<>]=$/.test(exprText)) exprText = exprText.slice(0, -1).trim();
      if (!exprText) return null;
      const exprToks = tokenizePython(exprText, depth + 1);
      if (!exprToks || exprToks.length === 0) return null;
      if (exprToks.some((t) => t.kind === 'FSTRING')) return null;
      exprs.push(exprToks);
      if (specAt >= 0) {
        const spec = body.slice(specAt + 1, i);
        if (spec.includes('{') || spec.includes('}')) {
          const sub = parseFStringBody(spec, isRaw, depth + 1, true);
          if (!sub) return null;
          literals.push(...sub.literals);
          exprs.push(...sub.exprs);
        }
      }
      i++;
      continue;
    }
    if (c === '}') {
      if (!inFormatSpec && body[i + 1] === '}') { cur += '}'; i += 2; continue; }
      return null;
    }
    cur += c;
    i++;
  }
  const decoded = isRaw ? cur : decodePythonEscapes(cur);
  if (decoded === null) return null;
  literals.push(decoded);
  return { literals, exprs };
}

const VALID_STR_PREFIXES = new Set(['', 'r', 'u', 'b', 'f', 'rf', 'fr', 'rb', 'br']);

/**
 * Pure-ASCII-outside-strings Python tokenizer. Normalizes `\r\n` and lone `\r` to `\n` (matching CPython's
 * `translate_newlines`) and fails closed on unknown string prefixes (Python 3.14 `t"..."`), unbalanced brackets,
 * or non-ASCII identifiers.
 */
const STR_PREFIX_RE = /([rRuUbBfF]{0,2})(?:"""|'''|"|')/y;
const NUMBER_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?\d*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?)/y;

export function tokenizePython(rawCode: string, depth = 0): PyToken[] | null {
  const code = rawCode.replace(/\r\n?/g, '\n');
  const out: PyToken[] = [];
  const stack: string[] = [];
  const matchClose: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === '\\') {
      if (code[i + 1] === '\n') { i += 2; continue; }
      return null;
    }
    if (c === '\n') {
      if (stack.length === 0) out.push({ kind: 'NEWLINE' });
      i++;
      continue;
    }
    if (c === '#') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    STR_PREFIX_RE.lastIndex = i;
    const prefMatch = STR_PREFIX_RE.exec(code);
    if (prefMatch) {
      const prefix = prefMatch[1]!.toLowerCase();
      if (!VALID_STR_PREFIXES.has(prefix)) return null;
      const qStart = i + prefix.length;
      const quote = code.startsWith('"""', qStart) ? '"""' : code.startsWith("'''", qStart) ? "'''" : code[qStart]!;
      const isRaw = prefix.includes('r');
      const isBytes = prefix.includes('b');
      const isF = prefix.includes('f');
      let j = qStart + quote.length;
      let rawBody = '';
      let closed = false;
      while (j < code.length) {
        if (code[j] === '\\') {
          if (j + 1 >= code.length) return null;
          rawBody += code[j]! + code[j + 1]!;
          j += 2;
          continue;
        }
        if (code.startsWith(quote, j)) { closed = true; j += quote.length; break; }
        if (quote.length === 1 && code[j] === '\n') return null;
        rawBody += code[j]!;
        j++;
      }
      if (!closed) return null;
      i = j;
      if (isF) {
        const parsed = parseFStringBody(rawBody, isRaw, depth);
        if (!parsed) return null;
        out.push({ kind: 'FSTRING', literals: parsed.literals, exprs: parsed.exprs });
      } else {
        const value = isRaw ? rawBody : decodePythonEscapes(rawBody);
        if (value === null) return null;
        out.push({ kind: isBytes ? 'BYTES' : 'STRING', value });
      }
      continue;
    }
    if (c.charCodeAt(0) > 0x7f) return null;
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < code.length && /[A-Za-z0-9_]/.test(code[j]!)) j++;
      if (j < code.length && (code[j] === '"' || code[j] === "'")) return null;
      out.push({ kind: 'IDENT', value: code.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(code[i + 1] ?? ''))) {
      NUMBER_RE.lastIndex = i;
      const m = NUMBER_RE.exec(code);
      if (!m) return null;
      out.push({ kind: 'NUMBER', value: m[0]! });
      i += m[0]!.length;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      stack.push(matchClose[c]!);
      out.push({ kind: 'OP', value: c });
      i++;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (!stack.length || stack.pop() !== c) return null;
      out.push({ kind: 'OP', value: c });
      i++;
      continue;
    }
    const op3 = code.slice(i, i + 3);
    if (MULTI_OPS.has(op3)) { out.push({ kind: 'OP', value: op3 }); i += 3; continue; }
    const op2 = code.slice(i, i + 2);
    if (MULTI_OPS.has(op2)) { out.push({ kind: 'OP', value: op2 }); i += 2; continue; }
    if ('.,:;+-*/%@&|^~<>=!?'.includes(c)) {
      out.push({ kind: 'OP', value: c });
      i++;
      continue;
    }
    return null;
  }
  if (stack.length > 0) return null;
  return out;
}

/** Collect every token stream (top-level + nested f-string expressions). */
function allStreams(tokens: PyToken[]): PyToken[][] {
  const res: PyToken[][] = [tokens];
  for (const t of tokens) {
    if (t.kind === 'FSTRING') {
      for (const e of t.exprs) res.push(...allStreams(e));
    }
  }
  return res;
}

/** Check decoded string literals, reversed strings, adjacent/concatenated literals, dunder strings, and literal lists. */
function hasSecretOrDunderLiteral(tokens: PyToken[], secretRe: RegExp): boolean {
  const dunderStr = /__\w+__/;
  for (const stream of allStreams(tokens)) {
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind === 'STRING' || t.kind === 'BYTES') {
        if (dunderStr.test(t.value)) return true;
        if (isSecretPath(t.value, secretRe) || secretRe.test([...t.value].reverse().join(''))) return true;
        let folded = t.value;
        let j = i;
        while (j + 1 < stream.length) {
          const next = stream[j + 1]!;
          if (next.kind === 'STRING' || next.kind === 'BYTES') { folded += next.value; j++; continue; }
          if (next.kind === 'OP' && next.value === '+' && j + 2 < stream.length) {
            const after = stream[j + 2]!;
            if (after.kind === 'STRING' || after.kind === 'BYTES') { folded += after.value; j += 2; continue; }
          }
          break;
        }
        if (j > i && (dunderStr.test(folded) || isSecretPath(folded, secretRe) || secretRe.test([...folded].reverse().join('')))) return true;
      } else if (t.kind === 'FSTRING') {
        const joined = t.literals.join('');
        if (dunderStr.test(joined) || isSecretPath(joined, secretRe) || t.literals.some((s) => dunderStr.test(s) || isSecretPath(s, secretRe))) return true;
      } else if (t.kind === 'OP' && (t.value === '[' || t.value === '(')) {
        const close = t.value === '[' ? ']' : ')';
        const parts: string[] = [];
        let ok = true;
        for (let j = i + 1; j < stream.length; j++) {
          const u = stream[j]!;
          if (u.kind === 'OP' && u.value === close) break;
          if (u.kind === 'OP' && u.value === ',') continue;
          if (u.kind === 'STRING' || u.kind === 'BYTES') { parts.push(u.value); continue; }
          ok = false;
          break;
        }
        if (ok && parts.length >= 2) {
          const flat = parts.join('');
          const slash = parts.join('/');
          if (dunderStr.test(flat) || isSecretPath(flat, secretRe) || isSecretPath(slash, secretRe) || secretRe.test([...flat].reverse().join(''))) return true;
        }
      }
    }
  }
  return false;
}

/** Find matching closing delimiter index starting at open delimiter index `openIdx`. */
function findClose(tokens: PyToken[], openIdx: number): number {
  const open = (tokens[openIdx] as { kind: 'OP'; value: string }).value;
  const close = open === '(' ? ')' : open === '[' ? ']' : '}';
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'OP' && t.value === open) depth++;
    else if (t.kind === 'OP' && t.value === close) { if (--depth === 0) return i; }
  }
  return -1;
}

/** Split call arguments inside `(` at `openIdx` through matching `)`. */
function splitCallArgs(tokens: PyToken[], openIdx: number): { args: PyToken[][]; closeIdx: number } | null {
  const closeIdx = findClose(tokens, openIdx);
  if (closeIdx < 0) return null;
  const args: PyToken[][] = [];
  let cur: PyToken[] = [];
  let depth = 0;
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const t = tokens[i]!;
    if (t.kind === 'OP' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.kind === 'OP' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
    else if (t.kind === 'OP' && t.value === ',' && depth === 0) {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) args.push(cur);
  return { args, closeIdx };
}

/** Parse top-level imports before any control-flow block, validating every module and symbol against allowlists. */
function parseAndValidateImports(
  tokens: PyToken[],
  confined: boolean,
): { ok: boolean; imports: Set<string>; importTokenIndices: Set<number>; importedNames: Map<string, string> } {
  const imports = new Set<string>();
  const importTokenIndices = new Set<number>();
  const importedNames = new Map<string, string>();
  const fail = { ok: false, imports, importTokenIndices, importedNames };

  let atStmtStart = true;
  let sawBlockHeader = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'NEWLINE' || (t.kind === 'OP' && t.value === ';')) { atStmtStart = true; continue; }
    if (atStmtStart && t.kind === 'IDENT' && CONTROL_HEADER_KWS.has(t.value)) sawBlockHeader = true;
    if (t.kind === 'IDENT' && t.value === 'import') {
      if (!atStmtStart || sawBlockHeader) return fail;
      importTokenIndices.add(i);
      let j = i + 1;
      let count = 0;
      while (j < tokens.length) {
        const cur = tokens[j]!;
        if (cur.kind === 'NEWLINE' || (cur.kind === 'OP' && cur.value === ';')) break;
        if (cur.kind !== 'IDENT') return fail;
        let mod = cur.value;
        importTokenIndices.add(j++);
        while (j + 1 < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === '.' && tokens[j + 1]!.kind === 'IDENT') {
          importTokenIndices.add(j);
          importTokenIndices.add(j + 1);
          mod += '.' + (tokens[j + 1] as { value: string }).value;
          j += 2;
        }
        const top = mod.split('.')[0]!;
        if (!READ_PY_MODULES.has(top) || (confined && FS_MODULES.has(top))) return fail;
        if (mod.includes('.') && mod !== 'os.path') return fail;
        imports.add(top);
        let alias: string | undefined;
        if (j < tokens.length && tokens[j]!.kind === 'IDENT' && (tokens[j] as { value: string }).value === 'as') {
          importTokenIndices.add(j++);
          if (j >= tokens.length || tokens[j]!.kind !== 'IDENT') return fail;
          alias = (tokens[j] as { value: string }).value;
          importTokenIndices.add(j++);
          if (mod === 'os' || mod === 'sys' || mod === 'os.path' || mod === 'pathlib' || mod === 're' || mod === 'glob'
            || TRUSTED_BUILTINS.has(alias) || alias.startsWith('_')) return fail;
        }
        count++;
        if (j < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === ',') {
          importTokenIndices.add(j++);
          continue;
        }
        if (j < tokens.length && tokens[j]!.kind !== 'NEWLINE' && !(tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === ';')) return fail;
        break;
      }
      if (count === 0) return fail;
      i = j - 1;
      atStmtStart = false;
      continue;
    }
    if (t.kind === 'IDENT' && t.value === 'from') {
      if (!atStmtStart || sawBlockHeader) return fail;
      importTokenIndices.add(i);
      let j = i + 1;
      if (j >= tokens.length || tokens[j]!.kind !== 'IDENT') return fail;
      let mod = (tokens[j] as { value: string }).value;
      importTokenIndices.add(j++);
      while (j + 1 < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === '.' && tokens[j + 1]!.kind === 'IDENT') {
        importTokenIndices.add(j);
        importTokenIndices.add(j + 1);
        mod += '.' + (tokens[j + 1] as { value: string }).value;
        j += 2;
      }
      const top = mod.split('.')[0]!;
      if (!READ_PY_MODULES.has(top) || (confined && FS_MODULES.has(top))) return fail;
      if (mod.includes('.') && mod !== 'os.path') return fail;
      if (j >= tokens.length || tokens[j]!.kind !== 'IDENT' || (tokens[j] as { value: string }).value !== 'import') return fail;
      importTokenIndices.add(j++);
      imports.add(top);

      let paren = false;
      if (j < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === '(') {
        paren = true;
        importTokenIndices.add(j++);
      }
      let count = 0;
      while (j < tokens.length) {
        const cur = tokens[j]!;
        if (paren && cur.kind === 'OP' && cur.value === ')') { importTokenIndices.add(j++); paren = false; break; }
        if (!paren && (cur.kind === 'NEWLINE' || (cur.kind === 'OP' && cur.value === ';'))) break;
        if (cur.kind !== 'IDENT') return fail;
        const sym = cur.value;
        importTokenIndices.add(j++);
        if (sym.startsWith('_') || FORBIDDEN_IDENTS.has(sym) || FRAME_INTROSPECTION_RE.test(sym) || !ALLOWED_ATTRS.has(sym)) return fail;
        if (sym === 'compile' && mod !== 're') return fail;
        let alias: string | undefined;
        if (j < tokens.length && tokens[j]!.kind === 'IDENT' && (tokens[j] as { value: string }).value === 'as') {
          importTokenIndices.add(j++);
          if (j >= tokens.length || tokens[j]!.kind !== 'IDENT') return fail;
          alias = (tokens[j] as { value: string }).value;
          importTokenIndices.add(j++);
          if (alias.startsWith('_') || TRUSTED_BUILTINS.has(alias)) return fail;
        }
        if (mod === 'os') {
          if (!READ_OS_ATTRS.has(sym) || (alias && sym !== 'path')) return fail;
        } else if (mod === 'sys') {
          if (!READ_SYS_ATTRS.has(sym) || alias) return fail;
        } else if (mod === 'os.path') {
          if (!READ_OS_PATH_ATTRS.has(sym)) return fail;
        } else if (mod === 'pathlib') {
          if (!READ_PATHLIB_ATTRS.has(sym) || alias) return fail;
        } else {
          if (sym !== mod && READ_PY_MODULES.has(sym)) return fail;
        }
        importedNames.set(alias ?? sym, `${mod}.${sym}`);
        count++;
        if (j < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === ',') {
          importTokenIndices.add(j++);
          continue;
        }
        if (paren) {
          if (j < tokens.length && tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === ')') {
            importTokenIndices.add(j++);
            paren = false;
            break;
          }
          return fail;
        }
        if (j < tokens.length && tokens[j]!.kind !== 'NEWLINE' && !(tokens[j]!.kind === 'OP' && (tokens[j] as { value: string }).value === ';')) return fail;
        break;
      }
      if (paren || count === 0) return fail;
      i = j - 1;
      atStmtStart = false;
      continue;
    }
    atStmtStart = false;
  }
  for (const stream of allStreams(tokens).slice(1)) {
    if (stream.some((t) => t.kind === 'IDENT' && (t.value === 'import' || t.value === 'from'))) return fail;
  }
  return { ok: true, imports, importTokenIndices, importedNames };
}

/** Check `.format(...)` calls: only a single plain string literal receiver with simple placeholders (no `.`, `[`, `__`, or nested `{` specs). */
function formatCallIsSafe(stream: PyToken[], dotIdx: number): boolean {
  const prev = stream[dotIdx - 1];
  const beforePrev = dotIdx >= 2 ? stream[dotIdx - 2] : undefined;
  const after = stream[dotIdx + 2];
  if (!prev || prev.kind !== 'STRING' || !after || after.kind !== 'OP' || after.value !== '(') return false;
  if (beforePrev && (beforePrev.kind === 'STRING' || beforePrev.kind === 'BYTES' || beforePrev.kind === 'FSTRING')) return false;
  if (prev.value.includes('__')) return false;
  const stripped = prev.value.replace(/\{\{|\}\}/g, '');
  let rest = stripped;
  for (const m of stripped.matchAll(/\{[^{}]*\}/g)) {
    if (!/^\{[A-Za-z0-9_]*(?:![rsa])?(?::[^{}]*)?\}$/.test(m[0]!)) return false;
    rest = rest.replace(m[0]!, '');
  }
  if (rest.includes('{') || rest.includes('}')) return false;
  return true;
}

/** True when `Path`/`PurePath` at `idx` is called directly (`Path(...)`) or via `.home()`/`.cwd()` (refuses aliasing `P = Path`). */
function isPathCtorUse(stream: PyToken[], idx: number): boolean {
  const next = stream[idx + 1];
  const directCall = next?.kind === 'OP' && next.value === '(';
  const classMethod = next?.kind === 'OP' && next.value === '.' && stream[idx + 2]?.kind === 'IDENT'
    && ((stream[idx + 2] as { value: string }).value === 'home' || (stream[idx + 2] as { value: string }).value === 'cwd');
  return directCall || classMethod;
}

/** Strip matching outer parentheses around a token slice. */
function stripParens(toks: PyToken[]): PyToken[] {
  let out = toks;
  while (out.length >= 2 && out[0]!.kind === 'OP' && out[0]!.value === '(' && findClose(out, 0) === out.length - 1) {
    out = out.slice(1, -1);
  }
  return out;
}

const WRAPPER_ITER_FUNCS = new Set(['sorted', 'reversed', 'list', 'tuple', 'iter', 'enumerate', 'filter']);
const SAFE_PATH_WRAP_QUALIFIED = new Set([
  'os.path.join', 'os.path.abspath', 'os.path.realpath', 'os.path.expanduser',
  'os.path.dirname', 'os.path.basename', 'os.path.normpath',
]);
const SAFE_PATH_METHODS = new Set(['resolve', 'expanduser', 'absolute', 'joinpath']);
const NUMERIC_FUNCS = new Set(['len', 'sum', 'int', 'float', 'abs', 'round', 'Decimal']);
const CONTROL_HEADER_KWS = new Set(['if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally', 'with', 'def']);

/** Compute Python `Path(p).stem` on a posix path string. */
function posixStem(p: string): string {
  const base = path.posix.basename(p);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return base;
  return base.slice(0, dot);
}

/** Resolve a leading dotted callee name (e.g. `os.path.join` or imported `join` -> `os.path.join`). */
function resolveCallee(toks: PyToken[], openIdx: number, importedNames: Map<string, string>): string | null {
  const parts: string[] = [];
  for (let i = 0; i < openIdx; i++) {
    const t = toks[i]!;
    if (i % 2 === 0) {
      if (t.kind !== 'IDENT') return null;
      parts.push(t.value);
    } else if (t.kind !== 'OP' || t.value !== '.') return null;
  }
  if (!parts.length) return null;
  if (parts.length === 1) return importedNames.get(parts[0]!) ?? parts[0]!;
  if (parts.length === 2 && importedNames.has(parts[0]!)) return `${importedNames.get(parts[0]!)}.${parts[1]!}`;
  return parts.join('.');
}

const PY_KEYWORDS_RE = /^(?:in|and|or|not|if|else|for|while|return|assert|yield|raise|from|import|as|is|lambda|None|True|False)$/;

/** Reconstruct the full chained receiver expression immediately preceding `.attr` at token index `attrIdx`. */
function extractReceiver(stream: PyToken[], attrIdx: number): PyToken[] {
  if (attrIdx < 2) return [];
  const rEnd = attrIdx - 1;
  let rStart = rEnd;
  for (;;) {
    const prev = stream[rStart - 1];
    if (!prev) break;
    if (prev.kind === 'OP' && (prev.value === ')' || prev.value === ']' || prev.value === '}')) {
      const open = prev.value === ')' ? '(' : prev.value === ']' ? '[' : '{';
      let dep = 0;
      let k = rStart - 1;
      for (; k >= 0; k--) {
        const u = stream[k]!;
        if (u.kind === 'OP' && u.value === prev.value) dep++;
        else if (u.kind === 'OP' && u.value === open) { if (--dep === 0) break; }
      }
      rStart = Math.max(0, k);
      if (rStart > 0 && stream[rStart - 1]!.kind === 'IDENT' && !PY_KEYWORDS_RE.test((stream[rStart - 1] as { value: string }).value)) rStart--;
      const before = rStart > 0 ? stream[rStart - 1] : undefined;
      if (before?.kind === 'OP' && before.value === '.') { rStart--; continue; }
      if (before?.kind === 'OP' && (before.value === ')' || before.value === ']' || before.value === '}')) continue;
      break;
    }
    if (prev.kind === 'IDENT' || prev.kind === 'STRING') {
      if (prev.kind === 'IDENT' && PY_KEYWORDS_RE.test(prev.value)) break;
      rStart--;
      const before = rStart > 0 ? stream[rStart - 1] : undefined;
      if (before?.kind === 'OP' && before.value === '.') { rStart--; continue; }
      if (before?.kind === 'OP' && (before.value === ')' || before.value === ']' || before.value === '}')) continue;
      break;
    }
    break;
  }
  return stream.slice(rStart, rEnd);
}

/** Collect all non-attribute user variable identifiers in a token slice (excluding trusted builtins/modules). */
function collectNonAttrIdents(toks: PyToken[], trustedNames: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind !== 'IDENT') continue;
    if (i > 0 && toks[i - 1]!.kind === 'OP' && (toks[i - 1] as { value: string }).value === '.') continue;
    if (trustedNames.has(t.value)) continue;
    if (/^(?:and|or|not|if|else|for|in|is|None|True|False|lambda)$/.test(t.value)) continue;
    out.push(t.value);
  }
  return out;
}

/**
 * True if a binding target slice (`(str) = ...`, `str, = [...]`, `for [str, z] in ...`, `with x as (str, z):`)
 * directly binds any trusted builtin/imported name (outside `.attr` and subscript index expressions `a[...]`).
 */
function targetShadowsTrusted(toks: PyToken[], trustedNames: Set<string>): boolean {
  let subDepth = 0;
  const bracketStack: boolean[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === 'OP') {
      if (t.value === '[') {
        const prev = i > 0 ? toks[i - 1] : undefined;
        // `[` after an IDENT / `)` / `]` is a subscript index (`a[int(0)] = 1`); otherwise list destructuring (`[str, z] = ...`)
        const isSubscript = Boolean(prev && (prev.kind === 'IDENT' || (prev.kind === 'OP' && (prev.value === ')' || prev.value === ']'))));
        bracketStack.push(isSubscript);
        if (isSubscript) subDepth++;
      } else if (t.value === ']') {
        if (bracketStack.pop() && subDepth > 0) subDepth--;
      }
      continue;
    }
    if (subDepth > 0 || t.kind !== 'IDENT') continue;
    if (i > 0 && toks[i - 1]!.kind === 'OP' && (toks[i - 1] as { value: string }).value === '.') continue;
    if (trustedNames.has(t.value)) return true;
  }
  return false;
}

/** True when a token slice is clearly a numeric expression (not a Path or string), so `/` is arithmetic division. */
function isClearlyNumeric(raw: PyToken[]): boolean {
  const toks = stripParens(raw);
  if (!toks.length) return false;
  if (toks.length === 1 && toks[0]!.kind === 'NUMBER') return true;
  if (toks.length >= 3 && toks[0]!.kind === 'IDENT' && NUMERIC_FUNCS.has(toks[0]!.value)
    && toks[1]!.kind === 'OP' && toks[1]!.value === '(' && findClose(toks, 1) === toks.length - 1) return true;
  if (toks.some((t) => t.kind === 'STRING' || t.kind === 'BYTES' || t.kind === 'FSTRING')) return false;
  if (toks.every((t) => t.kind === 'NUMBER' || (t.kind === 'OP' && /^[+\-*/%()]$|^(\*\*|\/\/)$/.test(t.value)))) return true;
  return false;
}

/** Matches `~`, `~/...`, `~user`, `~user/...`, `~+`, `~-`. */
const TILDE_PREFIX_RE = /^~[^/]*(?:\/|$)/;

/** Normalize a candidate path for root/home walk detection, stripping leading `./`, collapsing `//`, and expanding `~` / `~user` to `/__home__`. */
function normForWalkCheck(p: string): string {
  const cleaned = p.replace(/^(?:\.\/)+/, '');
  if (TILDE_PREFIX_RE.test(cleaned)) {
    const slash = cleaned.indexOf('/');
    const rest = slash >= 0 ? cleaned.slice(slash + 1) : '';
    return rest ? posixNormpath('/__home__/' + rest) : '/__home__';
  }
  return posixNormpath(cleaned.replace(/^\/+/, '/'));
}

/** Anchor an expanded/resolved path to an absolute sentinel so `.parent`/`dirname` can never collapse back to relative `.`. */
function anchorAbsolute(p: string): string {
  const cleaned = p.replace(/^(?:\.\/)+/, '');
  if (TILDE_PREFIX_RE.test(cleaned)) {
    const slash = cleaned.indexOf('/');
    const rest = slash >= 0 ? cleaned.slice(slash + 1) : '';
    return rest ? posixNormpath('/__home__/' + rest) : '/__home__';
  }
  if (cleaned.startsWith('/')) return posixNormpath(cleaned.replace(/^\/+/, '/'));
  return posixNormpath('/__abs__/cwd/' + cleaned);
}

/** True when any candidate literal uses hidden-dot wildcards (`~/.s?h/id_*`, `.*`) or scans the entire home/disk root (fail closed when `exactLiterals === null` on recursive/root scans). */
function isUnsafeGlobOrWalk(
  raw: PyToken[],
  exactLiterals: string[] | 'OVERFLOW' | null,
  partialLiterals: string[] | 'OVERFLOW' | null,
  isWalkOrRootScan: boolean,
): boolean {
  if (exactLiterals === 'OVERFLOW' || partialLiterals === 'OVERFLOW') return true;
  if (isWalkOrRootScan && exactLiterals === null) return true;
  const check = (lits: string[] | null) => {
    if (!lits) return false;
    for (const lit of lits) {
      if (UNSAFE_GLOB_RE.test(lit)) return true;
      const norm = normForWalkCheck(lit);
      if (UNSAFE_GLOB_RE.test(norm)) return true;
      if (isWalkOrRootScan && (norm === '/' || norm === '/__home__' || norm === '/__abs__' || /^\/(?:Users|home)$/i.test(norm))) return true;
    }
    return false;
  };
  if (check(exactLiterals) || check(partialLiterals)) return true;
  if (isWalkOrRootScan) {
    const toks = stripParens(raw);
    if (toks.some((t, idx) => t.kind === 'IDENT' && t.value === 'home' && idx > 0 && toks[idx - 1]!.kind === 'OP' && (toks[idx - 1] as { value: string }).value === '.')) return true;
    if (toks.some((t) => t.kind === 'STRING' && (t.value === '~' || t.value === '~/'))) return true;
  }
  return false;
}

/** True when every candidate literal root/pattern is safe for yielding readable file paths: relative literal, no `..`, no leading `/` or `~`, no hidden wildcard, and cwd is not a root/outside place. */
function isSafeListingRoots(literals: string[] | 'OVERFLOW' | null, rootCwd: boolean): boolean {
  if (rootCwd || literals === null || literals === 'OVERFLOW' || literals.length === 0) return false;
  return literals.every((lit) => !!lit && !lit.startsWith('/') && !lit.startsWith('~') && !lit.split('/').includes('..') && !UNSAFE_GLOB_RE.test(lit));
}

/** Cartesian product of string arrays joined using Python `posixpath.join` semantics (leading `/` discards prefix, empty `a` does not prepend `/`), capped at 64 combinations. */
function joinLiteralProduct(groups: string[][]): string[] | 'OVERFLOW' {
  let acc: string[] = [''];
  for (let g = 0; g < groups.length; g++) {
    const next: string[] = [];
    for (const a of acc) {
      for (const b of groups[g]!) {
        next.push(g === 0 || !a || b.startsWith('/') ? b : b ? `${a}/${b}` : a);
        if (next.length > 64) return 'OVERFLOW';
      }
    }
    acc = next;
  }
  return acc;
}

/**
 * Validate variable bindings (forbidding builtin/import shadowing & container mutations), path arguments to
 * filesystem-reading APIs, content-reading Path methods, and non-numeric `/` joins.
 */
function validateBindingsAndPaths(
  tokens: PyToken[],
  imports: Set<string>,
  importedNames: Map<string, string>,
  importTokenIndices: Set<number>,
  hasPathlib: boolean,
  secretRe: RegExp,
  rootCwd: boolean,
  confined: boolean,
  argv?: string[],
  allowSysArgv = true,
): boolean {
  const trustedNames = new Set<string>([...TRUSTED_BUILTINS, ...imports, ...importedNames.keys()]);

  type Binding =
    | { kind: 'expr'; toks: PyToken[] }
    | { kind: 'iter'; iterToks: PyToken[]; targetIdx: number; targetCount: number }
    | { kind: 'unsafe' };
  const bindings = new Map<string, Binding[]>();
  const directAliasAdj = new Map<string, Set<string>>();
  const containsAdj = new Map<string, Set<string>>();
  const extractedFrom = new Map<string, Set<string>>();
  const shallowMutated = new Set<string>();
  const deepMutated = new Set<string>();
  const lambdaParams = new Set<string>();
  const mayBeType = new Set<string>();
  const pendingMutateCalls: { recIds: string[]; argIds: string[] }[] = [];
  const sysArgvAliases = new Set<string>([...importedNames.entries()].filter(([, v]) => v === 'sys.argv').map(([k]) => k));
  let shadowedTrusted = false;
  let untraceableMutation = false;

  const toksHaveContainerTypeValue = (toks: PyToken[]): boolean => {
    for (let j = 0; j < toks.length; j++) {
      const u = toks[j]!;
      if (u.kind !== 'IDENT') continue;
      const isCall = toks[j + 1]?.kind === 'OP' && (toks[j + 1] as { value: string }).value === '(';
      if (!isCall && CONTAINER_TYPE_NAMES.has(u.value)) return true;
      const canon = importedNames.get(u.value);
      if (!isCall && canon && CONTAINER_TYPE_NAMES.has(canon.includes('.') ? canon.slice(canon.lastIndexOf('.') + 1) : canon)) return true;
    }
    return false;
  };

  const toksReferenceSysArgv = (toks: PyToken[]): boolean => {
    for (let j = 0; j < toks.length; j++) {
      const u = toks[j]!;
      if (u.kind !== 'IDENT') continue;
      const isAttr = j > 0 && toks[j - 1]!.kind === 'OP' && (toks[j - 1] as { value: string }).value === '.';
      if (!isAttr && sysArgvAliases.has(u.value)) return true;
      if (!isAttr && u.value === 'sys' && toks[j + 1]?.kind === 'OP' && (toks[j + 1] as { value: string }).value === '.'
        && toks[j + 2]?.kind === 'IDENT' && (toks[j + 2] as { value: string }).value === 'argv') return true;
    }
    return false;
  };

  const addEdge = (map: Map<string, Set<string>>, a: string, b: string) => {
    if (a === b) return;
    (map.get(a) ?? (map.set(a, new Set()), map.get(a)!)).add(b);
  };
  const linkDirectAlias = (a: string, b: string) => {
    addEdge(directAliasAdj, a, b);
    addEdge(directAliasAdj, b, a);
  };
  const addBinding = (name: string, b: Binding) => {
    if (trustedNames.has(name)) { shadowedTrusted = true; return; }
    const list = bindings.get(name) ?? [];
    list.push(b);
    bindings.set(name, list);
  };
  /** Collect non-attribute user variable identifiers outside `open(...)` calls. */
  const collectRhsIdents = (rhs: PyToken[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < rhs.length; i++) {
      const u = rhs[i]!;
      if (u.kind === 'IDENT' && u.value === 'open' && rhs[i + 1]?.kind === 'OP' && (rhs[i + 1] as { value: string }).value === '(') {
        const end = findClose(rhs, i + 1);
        if (end > i) { i = end; continue; }
      }
      if (u.kind !== 'IDENT') continue;
      if (i > 0 && rhs[i - 1]!.kind === 'OP' && (rhs[i - 1] as { value: string }).value === '.') continue;
      if (trustedNames.has(u.value) || PY_KEYWORDS_RE.test(u.value)) continue;
      out.push(u.value);
    }
    return out;
  };
  const isContainerLiteral = (raw: PyToken[]): boolean => {
    const t = stripParens(raw);
    return t.length >= 2 && t[0]!.kind === 'OP' && (t[0]!.value === '[' || t[0]!.value === '{' || t[0]!.value === '(') && findClose(t, 0) === t.length - 1;
  };
  const recordContains = (container: string, expr: PyToken[]) => {
    for (const id of collectRhsIdents(expr)) addEdge(containsAdj, container, id);
  };
  const recordExtracted = (elem: string, containerExpr: PyToken[]) => {
    for (const id of collectRhsIdents(containerExpr)) addEdge(extractedFrom, elem, id);
  };
  /** Link `target` to every user variable referenced in `rhs` (container literal -> `containsAdj`; other -> direct alias + `extractedFrom`). */
  const recordAliasRefs = (target: string, rhs: PyToken[]) => {
    if (isContainerLiteral(rhs)) {
      recordContains(target, rhs);
    } else {
      for (const id of collectRhsIdents(rhs)) {
        linkDirectAlias(target, id);
        addEdge(extractedFrom, target, id);
      }
    }
  };

  const all = allStreams(tokens);
  for (let si = 0; si < all.length; si++) {
    const stream = all[si]!;
    let bracketDepth = 0;
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind === 'OP' && (t.value === '(' || t.value === '[' || t.value === '{')) bracketDepth++;
      else if (t.kind === 'OP' && (t.value === ')' || t.value === ']' || t.value === '}')) bracketDepth = Math.max(0, bracketDepth - 1);
      if (si === 0 && importTokenIndices.has(i)) continue;
      // Guard `sys.argv` (and `from sys import argv` aliases): it is a mutable list in Python, so only read-only
      // `sys.argv[...]` subscripts/slices and `len(sys.argv)` are allowed (no `.append`/`.reverse`/`.pop`/aliasing/`heappush`/writes).
      const isSysArgvRef = (t.kind === 'IDENT' && !(i > 0 && stream[i - 1]!.kind === 'OP' && (stream[i - 1] as { value: string }).value === '.')
        && ((t.value === 'sys' && stream[i + 1]?.kind === 'OP' && (stream[i + 1] as { value: string }).value === '.'
          && stream[i + 2]?.kind === 'IDENT' && (stream[i + 2] as { value: string }).value === 'argv')
          || sysArgvAliases.has(t.value)));
      if (isSysArgvRef) {
        const endIdx = t.value === 'sys' ? i + 2 : i;
        const after = stream[endIdx + 1];
        const isLenCall = i >= 2 && stream[i - 2]!.kind === 'IDENT' && (stream[i - 2] as { value: string }).value === 'len'
          && stream[i - 1]!.kind === 'OP' && (stream[i - 1] as { value: string }).value === '('
          && after?.kind === 'OP' && after.value === ')';
        if (after?.kind === 'OP' && after.value === '[') {
          const closeIdx = findClose(stream, endIdx + 1);
          const afterSub = closeIdx >= 0 ? stream[closeIdx + 1] : undefined;
          if (closeIdx < 0 || (afterSub?.kind === 'OP' && (afterSub.value === '=' || AUG_ASSIGN_OPS.has(afterSub.value)))) {
            untraceableMutation = true;
          }
        } else if (!isLenCall) {
          untraceableMutation = true;
        }
      }
      if (t.kind === 'IDENT' && t.value === 'lambda') {
        let dep = 0;
        let inDefault = false;
        let curParam: string | null = null;
        let defaultStart = -1;
        const flushDefault = (endIdx: number) => {
          if (curParam && defaultStart >= 0 && endIdx > defaultStart) {
            recordAliasRefs(curParam, stream.slice(defaultStart, endIdx));
          }
          defaultStart = -1;
        };
        for (let k = i + 1; k < stream.length; k++) {
          const p = stream[k]!;
          if (p.kind === 'OP' && (p.value === '(' || p.value === '[' || p.value === '{')) dep++;
          else if (p.kind === 'OP' && (p.value === ')' || p.value === ']' || p.value === '}')) dep--;
          else if (dep === 0 && p.kind === 'OP' && p.value === ':') { flushDefault(k); break; }
          else if (dep === 0 && p.kind === 'OP' && p.value === '=') { inDefault = true; defaultStart = k + 1; }
          else if (dep === 0 && p.kind === 'OP' && p.value === ',') { flushDefault(k); inDefault = false; curParam = null; }
          else if (dep === 0 && !inDefault && p.kind === 'IDENT') {
            curParam = p.value;
            lambdaParams.add(p.value);
            addBinding(p.value, { kind: 'unsafe' });
          }
        }
      }
      if (t.kind === 'IDENT' && t.value === 'as') {
        let dep = 0;
        let end = i + 1;
        for (; end < stream.length; end++) {
          const u = stream[end]!;
          if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) dep++;
          else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) {
            if (dep === 0) break;
            dep--;
          } else if (dep === 0 && (u.kind === 'NEWLINE' || (u.kind === 'OP' && (u.value === ':' || u.value === ';' || u.value === ',')))) break;
        }
        const targetToks = stream.slice(i + 1, end);
        if (toksReferenceSysArgv(targetToks)) untraceableMutation = true;
        if (targetToks.length === 1 && targetToks[0]!.kind === 'IDENT') {
          addBinding(targetToks[0]!.value, { kind: 'unsafe' });
        } else {
          if (targetShadowsTrusted(targetToks, trustedNames)) shadowedTrusted = true;
          const ids = collectNonAttrIdents(targetToks, trustedNames);
          if (!ids.length) untraceableMutation = true;
          for (const id of ids) { deepMutated.add(id); addBinding(id, { kind: 'unsafe' }); }
        }
      }
      // collection mutation methods: distinguish simple receiver (`out.append(p)`) vs subscripted/complex/unbound (`list.append(files, x)`, `box[0].append(x)`)
      if (t.kind === 'IDENT' && COLLECTION_MUTATE_METHODS.has(t.value) && i > 0 && stream[i - 1]!.kind === 'OP' && (stream[i - 1] as { value: string }).value === '.') {
        const recv = extractReceiver(stream, i);
        const recIds = collectNonAttrIdents(recv, trustedNames);
        const hasTrustedInRecv = recv.some((u, idx) => u.kind === 'IDENT'
          && !(idx > 0 && recv[idx - 1]!.kind === 'OP' && (recv[idx - 1] as { value: string }).value === '.')
          && trustedNames.has(u.value));
        const parsedCall = stream[i + 1]?.kind === 'OP' && (stream[i + 1] as { value: string }).value === '('
          ? splitCallArgs(stream, i + 1)
          : null;
        if (!parsedCall) {
          // non-call reference (`map(box.append, [files])`, `fn = box.append`) hides future container mutations
          untraceableMutation = true;
        }
        const argIds = parsedCall ? parsedCall.args.flatMap((a) => collectNonAttrIdents(a, trustedNames)) : [];
        if (hasTrustedInRecv) {
          // unbound method (`list.append(files, x)`, `(dummy or list).append(files, x)`): target is in args
          if (!argIds.length) untraceableMutation = true;
          for (const id of [...recIds, ...argIds]) { deepMutated.add(id); addBinding(id, { kind: 'unsafe' }); }
        } else {
          if (!recIds.length) untraceableMutation = true;
          const simpleRecv = recv.length === 1 && recv[0]!.kind === 'IDENT';
          for (const id of recIds) {
            if (simpleRecv) shallowMutated.add(id);
            else deepMutated.add(id);
            addBinding(id, { kind: 'unsafe' });
            for (const aid of argIds) addEdge(containsAdj, id, aid);
          }
          pendingMutateCalls.push({ recIds, argIds });
        }
      }
      // in-place list functions (`heapq.heappush`, `bisect.insort`, imported aliases): disallow bare references & taint all arg idents
      if (t.kind === 'IDENT') {
        const isAttr = i > 0 && stream[i - 1]!.kind === 'OP' && (stream[i - 1] as { value: string }).value === '.';
        const canon = isAttr ? t.value : (importedNames.get(t.value) ?? t.value);
        const fnTail = canon.includes('.') ? canon.slice(canon.lastIndexOf('.') + 1) : canon;
        if (INPLACE_LIST_FUNCS.has(t.value) || INPLACE_LIST_FUNCS.has(fnTail)) {
          if (stream[i + 1]?.kind === 'OP' && (stream[i + 1] as { value: string }).value === '(') {
            const parsed = splitCallArgs(stream, i + 1);
            const allArgIds: string[] = [];
            for (const a of parsed?.args ?? []) {
              const val = a.length >= 3 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '=' ? a.slice(2) : a;
              allArgIds.push(...collectNonAttrIdents(val, trustedNames));
            }
            if (!allArgIds.length) untraceableMutation = true;
            for (const id of allArgIds) { deepMutated.add(id); addBinding(id, { kind: 'unsafe' }); }
          } else {
            untraceableMutation = true;
          }
        }
      }
      if (t.kind === 'IDENT' && t.value === 'for') {
        const targets: string[] = [];
        let k = i + 1;
        let okTargets = true;
        while (k < stream.length && !(stream[k]!.kind === 'IDENT' && (stream[k] as { value: string }).value === 'in')) {
          const u = stream[k]!;
          if (u.kind === 'IDENT') targets.push(u.value);
          else if (!(u.kind === 'OP' && (u.value === ',' || u.value === '(' || u.value === ')'))) okTargets = false;
          k++;
        }
        let iterToks: PyToken[] = [];
        if (k < stream.length && stream[k]!.kind === 'IDENT' && (stream[k] as { value: string }).value === 'in') {
          const iterStart = k + 1;
          let depth = 0;
          let iterEnd = iterStart;
          for (; iterEnd < stream.length; iterEnd++) {
            const u = stream[iterEnd]!;
            if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) depth++;
            else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) {
              if (depth === 0) break;
              depth--;
            } else if (depth === 0) {
              if (u.kind === 'NEWLINE' || (u.kind === 'OP' && (u.value === ':' || u.value === ';'))) break;
              // only stop at comprehension clauses (`[x for a in b if c]`); top-level `for` statements may use ternary `a if cond else b`
              if (bracketDepth > 0 && u.kind === 'IDENT' && (u.value === 'if' || u.value === 'for')) break;
            }
          }
          iterToks = stream.slice(iterStart, iterEnd);
        }
        if (!okTargets) {
          const rawTargets = stream.slice(i + 1, k);
          if (toksReferenceSysArgv(rawTargets)) untraceableMutation = true;
          if (targetShadowsTrusted(rawTargets, trustedNames)) shadowedTrusted = true;
          const ids = collectNonAttrIdents(rawTargets, trustedNames);
          if (!ids.length) untraceableMutation = true;
          for (const name of ids) {
            deepMutated.add(name);
            addBinding(name, { kind: 'unsafe' });
            if (iterToks.length) {
              recordExtracted(name, iterToks);
              recordContains(name, iterToks);
              if (toksHaveContainerTypeValue(iterToks)) mayBeType.add(name);
            }
          }
        } else if (targets.length > 0 && iterToks.length > 0) {
          targets.forEach((name, idx) => {
            addBinding(name, { kind: 'iter', iterToks, targetIdx: idx, targetCount: targets.length });
            recordExtracted(name, iterToks);
            if (toksHaveContainerTypeValue(iterToks)) mayBeType.add(name);
          });
        }
      }
      if (t.kind === 'OP' && t.value === ':=' && i > 0 && stream[i - 1]!.kind === 'IDENT') {
        const name = (stream[i - 1] as { value: string }).value;
        let depth = 0;
        let end = i + 1;
        for (; end < stream.length; end++) {
          const u = stream[end]!;
          if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) depth++;
          else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) {
            if (depth === 0) break;
            depth--;
          } else if (depth === 0 && (u.kind === 'NEWLINE' || (u.kind === 'OP' && (u.value === ';' || u.value === ',' || u.value === ':')))) break;
        }
        const rhs = stream.slice(i + 1, end);
        addBinding(name, { kind: 'expr', toks: rhs });
        recordAliasRefs(name, rhs);
        if (toksHaveContainerTypeValue(rhs)) mayBeType.add(name);
      }
      if (t.kind === 'OP' && AUG_ASSIGN_OPS.has(t.value) && i > 0) {
        let depth = 0;
        let rhsEnd = i + 1;
        for (; rhsEnd < stream.length; rhsEnd++) {
          const u = stream[rhsEnd]!;
          if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) depth++;
          else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) {
            if (depth === 0) break;
            depth--;
          } else if (depth === 0 && (u.kind === 'NEWLINE' || (u.kind === 'OP' && u.value === ';'))) break;
        }
        const rhs = stream.slice(i + 1, rhsEnd);
        let lhsStart = i - 1;
        let bDepth = 0;
        for (; lhsStart >= 0; lhsStart--) {
          const u = stream[lhsStart]!;
          if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) bDepth++;
          else if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) {
            if (bDepth === 0) { lhsStart++; break; }
            bDepth--;
          } else if (bDepth === 0 && (u.kind === 'NEWLINE' || (u.kind === 'OP' && (u.value === ';' || u.value === ':')))) {
            lhsStart++;
            break;
          }
        }
        if (lhsStart < 0) lhsStart = 0;
        const lhs = stream.slice(lhsStart, i);
        if (toksReferenceSysArgv(lhs)) untraceableMutation = true;
        if (targetShadowsTrusted(lhs, trustedNames)) shadowedTrusted = true;
        const ids = collectNonAttrIdents(lhs, trustedNames);
        if (!ids.length) untraceableMutation = true;
        if (lhs.length === 1 && lhs[0]!.kind === 'IDENT') {
          const name = (lhs[0] as { value: string }).value;
          shallowMutated.add(name);
          addBinding(name, { kind: 'unsafe' });
          recordContains(name, rhs);
        } else {
          for (const id of ids) { deepMutated.add(id); addBinding(id, { kind: 'unsafe' }); recordContains(id, rhs); }
        }
      }
    }
    let stmtStart = 0;
    let pDepth = 0;
    for (let i = 0; i <= stream.length; i++) {
      const t = stream[i];
      if (t && t.kind === 'OP' && (t.value === '(' || t.value === '[' || t.value === '{')) pDepth++;
      else if (t && t.kind === 'OP' && (t.value === ')' || t.value === ']' || t.value === '}')) pDepth--;
      const isEnd = !t || (pDepth === 0 && (t.kind === 'NEWLINE' || (t.kind === 'OP' && t.value === ';')));
      if (!isEnd) continue;
      let bodyStart = stmtStart;
      while (bodyStart < i && stream[bodyStart]!.kind === 'IDENT' && CONTROL_HEADER_KWS.has((stream[bodyStart] as { value: string }).value)) {
        let d = 0;
        let lambdaPending = 0;
        let colon = -1;
        for (let k = bodyStart; k < i; k++) {
          const u = stream[k]!;
          if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) d++;
          else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) d--;
          else if (d === 0 && u.kind === 'IDENT' && u.value === 'lambda') lambdaPending++;
          else if (d === 0 && u.kind === 'OP' && u.value === ':') {
            if (lambdaPending > 0) { lambdaPending--; continue; }
            colon = k;
            break;
          }
        }
        if (colon < 0) break;
        bodyStart = colon + 1;
      }
      const eqIndices: number[] = [];
      let d = 0;
      for (let k = bodyStart; k < i; k++) {
        const u = stream[k]!;
        if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) d++;
        else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) d--;
        else if (d === 0 && u.kind === 'OP' && u.value === '=') eqIndices.push(k);
      }
      if (eqIndices.length > 0) {
        const rhs = stream.slice(eqIndices[eqIndices.length - 1]! + 1, i);
        let segStart = bodyStart;
        for (const eqIdx of eqIndices) {
          const rawTarget = stream.slice(segStart, eqIdx);
          const target = rawTarget.length >= 2 && rawTarget[0]!.kind === 'IDENT' && rawTarget[1]!.kind === 'OP' && rawTarget[1]!.value === ':'
            ? rawTarget.slice(0, 1)
            : rawTarget;
          if (target.length === 1 && target[0]!.kind === 'IDENT') {
            addBinding(target[0]!.value, { kind: 'expr', toks: rhs });
            recordAliasRefs(target[0]!.value, rhs);
            if (toksHaveContainerTypeValue(rhs)) mayBeType.add(target[0]!.value);
          } else {
            if (toksReferenceSysArgv(rawTarget)) untraceableMutation = true;
            if (targetShadowsTrusted(rawTarget, trustedNames)) shadowedTrusted = true;
            const hasSubOrAttr = rawTarget.some((u) => u.kind === 'OP' && (u.value === '[' || u.value === '.'));
            const ids = collectNonAttrIdents(rawTarget, trustedNames);
            if (hasSubOrAttr && !ids.length) untraceableMutation = true;
            const rhsHasType = toksHaveContainerTypeValue(rhs);
            for (const id of ids) {
              if (hasSubOrAttr) {
                deepMutated.add(id);
                recordContains(id, rhs);
              } else {
                recordExtracted(id, rhs);
              }
              if (rhsHasType) mayBeType.add(id);
              addBinding(id, { kind: 'unsafe' });
            }
          }
          segStart = eqIdx + 1;
        }
      }
      stmtStart = i + 1;
    }
  }
  if (shadowedTrusted || untraceableMutation) return false;
  if (confined) return true;

  // Propagate container-type aliases (`L = list`, `box = [list]; for L in box: L.append(files, x)`) and taint their call args
  const typeQueue = [...mayBeType];
  while (typeQueue.length) {
    const cur = typeQueue.shift()!;
    for (const nb of directAliasAdj.get(cur) ?? []) {
      if (!mayBeType.has(nb)) { mayBeType.add(nb); typeQueue.push(nb); }
    }
    for (const [elem, containers] of extractedFrom) {
      if (containers.has(cur) && !mayBeType.has(elem)) { mayBeType.add(elem); typeQueue.push(elem); }
    }
    for (const [container, elems] of containsAdj) {
      if (elems.has(cur) && !mayBeType.has(container)) { mayBeType.add(container); typeQueue.push(container); }
    }
  }
  for (const call of pendingMutateCalls) {
    if (call.recIds.some((id) => mayBeType.has(id))) {
      if (!call.argIds.length) return false;
      for (const id of [...call.recIds, ...call.argIds]) { deepMutated.add(id); addBinding(id, { kind: 'unsafe' }); }
    }
  }

  // Propagate shallow mutations across direct aliases & extractedFrom, and deep mutations across direct aliases + containsAdj + extractedFrom
  const shallowQueue = [...shallowMutated];
  const deepQueue = [...deepMutated];
  while (shallowQueue.length || deepQueue.length) {
    while (shallowQueue.length) {
      const cur = shallowQueue.shift()!;
      for (const nb of directAliasAdj.get(cur) ?? []) {
        if (!shallowMutated.has(nb)) { shallowMutated.add(nb); shallowQueue.push(nb); }
      }
      for (const container of extractedFrom.get(cur) ?? []) {
        if (!deepMutated.has(container)) { deepMutated.add(container); deepQueue.push(container); }
      }
    }
    while (deepQueue.length) {
      const cur = deepQueue.shift()!;
      if (!shallowMutated.has(cur)) { shallowMutated.add(cur); shallowQueue.push(cur); }
      for (const nb of directAliasAdj.get(cur) ?? []) {
        if (!deepMutated.has(nb)) { deepMutated.add(nb); deepQueue.push(nb); }
      }
      for (const elem of containsAdj.get(cur) ?? []) {
        if (!deepMutated.has(elem)) { deepMutated.add(elem); deepQueue.push(elem); }
      }
      for (const container of extractedFrom.get(cur) ?? []) {
        if (!deepMutated.has(container)) { deepMutated.add(container); deepQueue.push(container); }
      }
    }
  }
  for (const v of shallowMutated) addBinding(v, { kind: 'unsafe' });
  for (const v of deepMutated) addBinding(v, { kind: 'unsafe' });
  // Mutating any lambda parameter (or alias thereof) could mutate a caller-supplied safe path container (`(lambda x: x.append(...))(files)`)
  for (const lp of lambdaParams) {
    if (shallowMutated.has(lp) || deepMutated.has(lp)) return false;
  }

  // 2. Fixed-point classification of safe path variables, safe path iterables, and multi-value known literal sets
  const safePathVars = new Set<string>();
  const safePathIters = new Set<string>();
  const knownLits = new Map<string, Set<string>>();
  const knownIterLits = new Map<string, Set<string>>();
  const hasUnknownLit = new Set<string>();
  const hasUnknownIterLit = new Set<string>();
  const unknownSysArgvVars = new Set<string>();

  // Intentionally recognize explicit `sys.argv[...]` only for safe-path indexing (`from sys import argv` fails closed conservatively).
  const parseSysArgvIndex = (toks: PyToken[]): number | null => {
    if (toks.length >= 5 && toks[0]!.kind === 'IDENT' && toks[0]!.value === 'sys'
      && toks[1]!.kind === 'OP' && toks[1]!.value === '.'
      && toks[2]!.kind === 'IDENT' && toks[2]!.value === 'argv'
      && toks[3]!.kind === 'OP' && toks[3]!.value === '[' && findClose(toks, 3) === toks.length - 1) {
      const idx = toks.slice(4, -1);
      if (idx.length === 1 && idx[0]!.kind === 'NUMBER' && /^\d+$/.test(idx[0]!.value)) return Number(idx[0]!.value);
      if (idx.length === 2 && idx[0]!.kind === 'OP' && idx[0]!.value === '-' && idx[1]!.kind === 'NUMBER' && /^\d+$/.test(idx[1]!.value)) {
        return -Number(idx[1]!.value);
      }
    }
    return null;
  };
  const resolveSysArgvLiteral = (idx: number): string[] | null => {
    if (!allowSysArgv || argv === undefined) return null;
    const full = ['-c', ...argv];
    const pos = idx < 0 ? full.length + idx : idx;
    if (pos < 0 || pos >= full.length) return null;
    return [full[pos]!];
  };
  const exprUsesUnknownSysArgv = (raw: PyToken[]): boolean => {
    const t = stripParens(raw);
    for (let i = 0; i < t.length; i++) {
      const u = t[i]!;
      if (u.kind === 'IDENT' && !(i > 0 && t[i - 1]!.kind === 'OP' && (t[i - 1] as { value: string }).value === '.')) {
        if (unknownSysArgvVars.has(u.value)) return true;
        if (u.value === 'sys' && t[i + 1]?.kind === 'OP' && (t[i + 1] as { value: string }).value === '.'
          && t[i + 2]?.kind === 'IDENT' && (t[i + 2] as { value: string }).value === 'argv'
          && t[i + 3]?.kind === 'OP' && (t[i + 3] as { value: string }).value === '[') {
          const close = findClose(t, i + 3);
          if (close > i + 3) {
            const idx = parseSysArgvIndex(t.slice(i, close + 1));
            if (idx === null || resolveSysArgvLiteral(idx) === null) return true;
          }
        }
      }
    }
    return false;
  };

  const isPathlibCtorCallee = (callee: string): boolean =>
    READ_PATHLIB_ATTRS.has(callee) || (callee.startsWith('pathlib.') && READ_PATHLIB_ATTRS.has(callee.slice('pathlib.'.length)));

  /** Statically evaluate all candidate path strings for an expression (`'OVERFLOW'` if >64 combinations). */
  const literalsOf = (raw: PyToken[], depth = 0, allowPartial = false): string[] | 'OVERFLOW' | null => {
    if (depth > 8) return null;
    const t = stripParens(raw);
    if (!t.length) return null;
    if (t.length === 1 && t[0]!.kind === 'STRING') return [t[0]!.value];
    if (t.length === 1 && t[0]!.kind === 'IDENT') {
      if (!allowPartial && hasUnknownLit.has(t[0]!.value)) return null;
      const s = knownLits.get(t[0]!.value);
      return s && s.size > 0 ? [...s] : null;
    }
    const argvIdx = parseSysArgvIndex(t);
    if (argvIdx !== null) return resolveSysArgvLiteral(argvIdx);
    if (t.length >= 3 && t[t.length - 2]!.kind === 'OP' && (t[t.length - 2] as { value: string }).value === '.' && t[t.length - 1]!.kind === 'IDENT') {
      const attr = (t[t.length - 1] as { value: string }).value;
      const base = literalsOf(t.slice(0, -2), depth + 1, allowPartial);
      if (base === 'OVERFLOW') return 'OVERFLOW';
      if (base !== null) {
        if (attr === 'parent') return base.map((b) => posixDirname(posixNormpath(b)) || '.');
        if (attr === 'name') return base.map((b) => path.posix.basename(posixNormpath(b)));
        if (attr === 'stem') return base.map((b) => posixStem(posixNormpath(b)));
        if (attr === 'path') return base;
      }
    }
    let d = 0;
    const parts: PyToken[][] = [];
    let s = 0;
    for (let i = 0; i < t.length; i++) {
      const u = t[i]!;
      if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) d++;
      else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) d--;
      else if (d === 0 && u.kind === 'OP' && u.value === '/') { parts.push(t.slice(s, i)); s = i + 1; }
    }
    if (parts.length > 0) {
      parts.push(t.slice(s));
      const vals = parts.map((p) => literalsOf(p, depth + 1, allowPartial));
      if (vals.some((v) => v === 'OVERFLOW')) return 'OVERFLOW';
      if (vals.every((v): v is string[] => Array.isArray(v))) return joinLiteralProduct(vals);
      return null;
    }
    if (t[t.length - 1]!.kind === 'OP' && (t[t.length - 1] as { value: string }).value === ')') {
      let openIdx = -1;
      let dep = 0;
      for (let i = t.length - 1; i >= 0; i--) {
        const u = t[i]!;
        if (u.kind === 'OP' && u.value === ')') dep++;
        else if (u.kind === 'OP' && u.value === '(') { if (--dep === 0) { openIdx = i; break; } }
      }
      if (openIdx > 0) {
        const parsed = splitCallArgs(t, openIdx);
        if (parsed && parsed.closeIdx === t.length - 1) {
          const callee = resolveCallee(t, openIdx, importedNames);
          if (callee === 'Path.home' || callee === 'pathlib.Path.home') return ['/__home__'];
          if (callee === 'Path.cwd' || callee === 'pathlib.Path.cwd') return ['/__abs__/cwd'];
          if (callee && (isPathlibCtorCallee(callee) || callee === 'os.path.join')) {
            if (parsed.args.length === 0 && isPathlibCtorCallee(callee)) return ['.'];
            const vals = parsed.args.map((a) => literalsOf(a, depth + 1, allowPartial));
            if (vals.some((v) => v === 'OVERFLOW')) return 'OVERFLOW';
            if (vals.length && vals.every((v): v is string[] => Array.isArray(v))) return joinLiteralProduct(vals);
          }
          if (callee && parsed.args.length === 1) {
            const inner = literalsOf(parsed.args[0]!, depth + 1, allowPartial);
            if (inner === 'OVERFLOW') return 'OVERFLOW';
            if (inner !== null) {
              if (callee === 'str') return inner;
              if (callee === 'os.path.abspath' || callee === 'os.path.realpath' || callee === 'os.path.expanduser') return inner.map(anchorAbsolute);
              if (callee === 'os.path.dirname') return inner.map(posixDirname);
              if (callee === 'os.path.basename') return inner.map((x) => path.posix.basename(x));
              if (callee === 'os.path.normpath') return inner.map(posixNormpath);
            }
          }
          if (openIdx >= 2 && t[openIdx - 2]!.kind === 'OP' && (t[openIdx - 2] as { value: string }).value === '.' && t[openIdx - 1]!.kind === 'IDENT') {
            const meth = (t[openIdx - 1] as { value: string }).value;
            const base = literalsOf(t.slice(0, openIdx - 2), depth + 1, allowPartial);
            if (base === 'OVERFLOW') return 'OVERFLOW';
            if (base !== null) {
              if (meth === 'joinpath') {
                const vals = parsed.args.map((a) => literalsOf(a, depth + 1, allowPartial));
                if (vals.some((v) => v === 'OVERFLOW')) return 'OVERFLOW';
                if (vals.length && vals.every((v): v is string[] => Array.isArray(v))) return joinLiteralProduct([base, ...vals]);
              }
              if (meth === 'resolve' || meth === 'expanduser' || meth === 'absolute') return base.map(anchorAbsolute);
            }
          }
        }
      }
    }
    return null;
  };

  const isUnsafeDevPath = (s: string): boolean => {
    const n = posixNormpath(s.replace(/^\/+/, '/')).toLowerCase();
    return n.startsWith('/dev/') && n !== '/dev/null' && n !== '/dev/stdin';
  };
  const hasSecretDerived = (lits: string[] | 'OVERFLOW' | null): boolean =>
    lits === 'OVERFLOW' || (lits !== null && lits.some((s) => isSecretPath(s, secretRe) || isUnsafeDevPath(s)));

  const hasSecretJoinedGroups = (groups: (string[] | 'OVERFLOW' | null)[]): boolean => {
    if (groups.some((g) => g === 'OVERFLOW')) return true;
    const known = groups.filter((g): g is string[] => Array.isArray(g) && g.length > 0);
    if (known.length < 2) return false;
    return hasSecretDerived(joinLiteralProduct(known));
  };

  const isSafePathExpr = (raw: PyToken[], depth = 0): boolean => {
    if (depth > 8) return false;
    const toks = stripParens(raw);
    if (!toks.length) return false;
    if (hasSecretDerived(literalsOf(toks, 0, true))) return false;
    if (toks.length === 1 && toks[0]!.kind === 'STRING') return true;
    if (toks.length === 1 && toks[0]!.kind === 'IDENT') return safePathVars.has(toks[0]!.value);
    if (toks.length === 3 && toks[0]!.kind === 'IDENT' && safePathVars.has(toks[0]!.value)
      && toks[1]!.kind === 'OP' && toks[1]!.value === '.'
      && toks[2]!.kind === 'IDENT' && /^(?:path|parent|name)$/.test(toks[2]!.value)) {
      if (toks[2]!.value !== 'path' && unknownSysArgvVars.has(toks[0]!.value)) return false;
      return true;
    }
    if (parseSysArgvIndex(toks) !== null) return allowSysArgv;
    let d = 0;
    const slashParts: PyToken[][] = [];
    let partStart = 0;
    for (let i = 0; i < toks.length; i++) {
      const u = toks[i]!;
      if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) d++;
      else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) d--;
      else if (d === 0 && u.kind === 'OP' && u.value === '/') {
        slashParts.push(toks.slice(partStart, i));
        partStart = i + 1;
      }
    }
    if (slashParts.length > 0) {
      slashParts.push(toks.slice(partStart));
      if (slashParts.some((p) => exprUsesUnknownSysArgv(p))) return false;
      if (!slashParts.every((p) => isSafePathExpr(p, depth + 1))) return false;
      if (hasSecretJoinedGroups(slashParts.map((p) => literalsOf(p, 0, true)))) return false;
      return true;
    }
    if (toks[toks.length - 1]!.kind === 'OP' && (toks[toks.length - 1] as { value: string }).value === ')') {
      let openIdx = -1;
      let dep = 0;
      for (let i = toks.length - 1; i >= 0; i--) {
        const u = toks[i]!;
        if (u.kind === 'OP' && u.value === ')') dep++;
        else if (u.kind === 'OP' && u.value === '(') { if (--dep === 0) { openIdx = i; break; } }
      }
      if (openIdx <= 0) return false;
      const parsed = splitCallArgs(toks, openIdx);
      if (!parsed || parsed.closeIdx !== toks.length - 1) return false;
      if (parsed.args.some((a) => a.length > 0 && a[0]!.kind === 'OP' && (a[0]!.value === '*' || a[0]!.value === '**'))) return false;
      const callee = resolveCallee(toks, openIdx, importedNames);
      if (callee) {
        if (callee === 'Path.home' || callee === 'pathlib.Path.home' || callee === 'Path.cwd' || callee === 'pathlib.Path.cwd') return parsed.args.length === 0;
        if (callee === 'str') return parsed.args.length === 1 && isSafePathExpr(parsed.args[0]!, depth + 1);
        const isPathCtor = isPathlibCtorCallee(callee);
        if (isPathCtor || SAFE_PATH_WRAP_QUALIFIED.has(callee)) {
          if (parsed.args.length === 0 && isPathCtor) return true;
          if (!parsed.args.length || !parsed.args.every((a) => isSafePathExpr(a, depth + 1))) return false;
          // Without known CLI argv literals, forbid joining/dirname/abspath/etc. on sys.argv
          if ((!isPathCtor || parsed.args.length > 1) && parsed.args.some((a) => exprUsesUnknownSysArgv(a))) return false;
          if (hasSecretJoinedGroups(parsed.args.map((a) => literalsOf(a, 0, true)))) return false;
          return true;
        }
      }
      if (openIdx >= 2 && toks[openIdx - 2]!.kind === 'OP' && (toks[openIdx - 2] as { value: string }).value === '.'
        && toks[openIdx - 1]!.kind === 'IDENT' && SAFE_PATH_METHODS.has((toks[openIdx - 1] as { value: string }).value)) {
        const recv = toks.slice(0, openIdx - 2);
        if (!isSafePathExpr(recv, depth + 1)) return false;
        const meth = (toks[openIdx - 1] as { value: string }).value;
        if (meth === 'joinpath') {
          if (exprUsesUnknownSysArgv(recv) || parsed.args.some((a) => exprUsesUnknownSysArgv(a))) return false;
          if (!parsed.args.length || !parsed.args.every((a) => isSafePathExpr(a, depth + 1))) return false;
          if (hasSecretJoinedGroups([literalsOf(recv, 0, true), ...parsed.args.map((a) => literalsOf(a, 0, true))])) return false;
          return true;
        }
        return parsed.args.length === 0;
      }
    }
    return false;
  };

  /**
   * Extract element candidate literals from an iterable expression, unwrapping slices, wrapper iterators
   * (`enumerate`, `sorted`, `list`, `reversed`, `tuple`, `iter`, `filter`), `sys.argv[...]`, and iterable variables.
   */
  const literalListElems = (raw: PyToken[], depth = 0): { lits: string[]; exact: boolean } | 'OVERFLOW' | null => {
    if (depth > 8) return null;
    const toks = stripParens(raw);
    if (!toks.length) return null;
    if (toks[toks.length - 1]!.kind === 'OP' && (toks[toks.length - 1] as { value: string }).value === ']') {
      let dep = 0;
      let lb = -1;
      for (let i = toks.length - 1; i >= 0; i--) {
        const u = toks[i]!;
        if (u.kind === 'OP' && u.value === ']') dep++;
        else if (u.kind === 'OP' && u.value === '[') { if (--dep === 0) { lb = i; break; } }
      }
      if (lb > 0) {
        const base = toks.slice(0, lb);
        if (base.length === 3 && base[0]!.kind === 'IDENT' && base[0]!.value === 'sys'
          && base[1]!.kind === 'OP' && base[1]!.value === '.'
          && base[2]!.kind === 'IDENT' && base[2]!.value === 'argv') {
          if (!allowSysArgv || argv === undefined) return null;
          if (argv.length > 64) return 'OVERFLOW';
          return { lits: [...argv], exact: true };
        }
        return literalListElems(base, depth + 1);
      }
    }
    if (toks.length === 1 && toks[0]!.kind === 'IDENT') {
      const s = knownIterLits.get(toks[0]!.value);
      return s && s.size > 0 ? { lits: [...s], exact: !hasUnknownIterLit.has(toks[0]!.value) } : null;
    }
    if (toks.length >= 2 && toks[0]!.kind === 'OP' && (toks[0]!.value === '[' || toks[0]!.value === '(' || toks[0]!.value === '{') && findClose(toks, 0) === toks.length - 1) {
      const inner = splitCallArgs(toks, 0);
      if (!inner || !inner.args.length) return null;
      const out: string[] = [];
      let exact = true;
      for (const a of inner.args) {
        const lits = literalsOf(a, 0, true);
        if (lits === 'OVERFLOW') return 'OVERFLOW';
        if (lits === null) { exact = false; continue; }
        if (literalsOf(a, 0, false) === null) exact = false;
        out.push(...lits);
        if (out.length > 64) return 'OVERFLOW';
      }
      return out.length > 0 ? { lits: out, exact } : null;
    }
    if (toks[toks.length - 1]!.kind === 'OP' && (toks[toks.length - 1] as { value: string }).value === ')') {
      let openIdx = -1;
      let dep = 0;
      for (let i = toks.length - 1; i >= 0; i--) {
        const u = toks[i]!;
        if (u.kind === 'OP' && u.value === ')') dep++;
        else if (u.kind === 'OP' && u.value === '(') { if (--dep === 0) { openIdx = i; break; } }
      }
      if (openIdx > 0) {
        const parsed = splitCallArgs(toks, openIdx);
        if (parsed && parsed.closeIdx === toks.length - 1) {
          const callee = resolveCallee(toks, openIdx, importedNames);
          if (callee && WRAPPER_ITER_FUNCS.has(callee)) {
            const argIdx = callee === 'filter' ? 1 : 0;
            const inner = parsed.args[argIdx];
            if (inner) return literalListElems(inner, depth + 1);
          }
        }
      }
    }
    return null;
  };

  const classifyIter = (raw: PyToken[], depth = 0): 'none' | 'paths' | 'enumerate' => {
    if (depth > 6) return 'none';
    let toks = stripParens(raw);
    if (!toks.length) return 'none';
    if (toks[toks.length - 1]!.kind === 'OP' && (toks[toks.length - 1] as { value: string }).value === ']') {
      let dep = 0;
      let lb = -1;
      for (let i = toks.length - 1; i >= 0; i--) {
        const u = toks[i]!;
        if (u.kind === 'OP' && u.value === ']') dep++;
        else if (u.kind === 'OP' && u.value === '[') { if (--dep === 0) { lb = i; break; } }
      }
      if (lb > 0) {
        const base = toks.slice(0, lb);
        if (base.length === 3 && base[0]!.kind === 'IDENT' && base[0]!.value === 'sys'
          && base[1]!.kind === 'OP' && base[1]!.value === '.'
          && base[2]!.kind === 'IDENT' && base[2]!.value === 'argv') return allowSysArgv ? 'paths' : 'none';
        toks = base;
      }
    }
    if (toks.length === 1 && toks[0]!.kind === 'IDENT') return safePathIters.has(toks[0]!.value) ? 'paths' : 'none';
    if (toks.length >= 2 && toks[0]!.kind === 'OP' && (toks[0]!.value === '[' || toks[0]!.value === '(') && findClose(toks, 0) === toks.length - 1) {
      const inner = splitCallArgs(toks, 0);
      if (inner && inner.args.length > 0 && inner.args.every((a) => isSafePathExpr(a, depth + 1))) return 'paths';
      return 'none';
    }
    if (toks[toks.length - 1]!.kind === 'OP' && (toks[toks.length - 1] as { value: string }).value === ')') {
      let openIdx = -1;
      let dep = 0;
      for (let i = toks.length - 1; i >= 0; i--) {
        const u = toks[i]!;
        if (u.kind === 'OP' && u.value === ')') dep++;
        else if (u.kind === 'OP' && u.value === '(') { if (--dep === 0) { openIdx = i; break; } }
      }
      if (openIdx <= 0) return 'none';
      const parsed = splitCallArgs(toks, openIdx);
      if (!parsed || parsed.closeIdx !== toks.length - 1) return 'none';
      const callee = resolveCallee(toks, openIdx, importedNames);
      // Only `glob.glob` / `glob.iglob` (without `include_hidden`) skip leading dotfiles (`.env`, `.git`, `.aws`) like shell `*`.
      // `os.listdir`, `os.scandir`, `os.walk`, `Path.iterdir`, `Path.glob`, and `Path.rglob` all return dotfiles, so they remain
      // allowed for metadata/counting/printing only — never as content-reading (`open`/`read_text`) path sources.
      // Residual risk: `glob.glob('*.json')` can match non-dot workspace files like `credentials.json`, matching shell `cat *.json`.
      if (callee === 'glob.glob' || callee === 'glob.iglob') {
        let rootDirLits: string[] | 'OVERFLOW' | null = null;
        let patLits: string[] | 'OVERFLOW' | null = null;
        for (const a of parsed.args) {
          if (a.length > 0 && a[0]!.kind === 'OP' && (a[0]!.value === '*' || a[0]!.value === '**')) return 'none';
          if (a.length >= 3 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '=') {
            const k = a[0]!.value;
            if (k === 'dir_fd' || k === 'include_hidden') return 'none';
            if (k === 'root_dir' || k === 'pathname' || k === 'pattern') {
              const val = a.slice(2);
              const lits = literalsOf(val, 0, false);
              if (!isSafePathExpr(val, depth + 1) || !isSafeListingRoots(lits, rootCwd)) return 'none';
              if (k === 'root_dir') rootDirLits = lits;
              else patLits = lits;
            }
          }
        }
        const pos = parsed.args.filter((a) => !(a.length >= 2 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '='));
        if (pos.length > 0) {
          const lits = literalsOf(pos[0]!, 0, false);
          if (!isSafePathExpr(pos[0]!, depth + 1) || !isSafeListingRoots(lits, rootCwd)) return 'none';
          patLits = lits;
        }
        if (!isSafeListingRoots(patLits, rootCwd)) return 'none';
        if (rootDirLits && patLits && hasSecretJoinedGroups([rootDirLits, patLits])) return 'none';
        return 'paths';
      }
      if (callee && WRAPPER_ITER_FUNCS.has(callee)) {
        const argIdx = callee === 'filter' ? 1 : 0;
        const inner = parsed.args[argIdx];
        if (!inner) return 'none';
        const c = classifyIter(inner, depth + 1);
        if (c === 'none') return 'none';
        return callee === 'enumerate' ? 'enumerate' : c;
      }
    }
    return 'none';
  };

  let litOverflow = false;
  let converged = false;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const [name, list] of bindings) {
      if (list.some((b) => b.kind === 'unsafe')) continue;
      const curSet = knownLits.get(name) ?? new Set<string>();
      const prevSize = curSet.size;
      const curIterSet = knownIterLits.get(name) ?? new Set<string>();
      const prevIterSize = curIterSet.size;
      for (const b of list) {
        if (b.kind === 'expr') {
          const lits = literalsOf(b.toks, 0, true);
          if (lits === 'OVERFLOW') { litOverflow = true; break; }
          if (lits) {
            for (const v of lits) curSet.add(v);
            if (literalsOf(b.toks, 0, false) === null) hasUnknownLit.add(name);
          } else {
            hasUnknownLit.add(name);
          }
          const elems = literalListElems(b.toks);
          if (elems === 'OVERFLOW') { litOverflow = true; break; }
          if (elems) {
            for (const v of elems.lits) curIterSet.add(v);
            if (!elems.exact) hasUnknownIterLit.add(name);
          } else {
            hasUnknownIterLit.add(name);
          }
          if (exprUsesUnknownSysArgv(b.toks) && !unknownSysArgvVars.has(name)) {
            unknownSysArgvVars.add(name);
            changed = true;
          }
        } else if (b.kind === 'iter') {
          const iterClass = classifyIter(b.iterToks);
          const isPathElem = b.targetCount === 1 || (iterClass === 'enumerate' && b.targetCount === 2 && b.targetIdx === 1);
          if (isPathElem) {
            const elems = literalListElems(b.iterToks);
            if (elems === 'OVERFLOW') { litOverflow = true; break; }
            if (elems) {
              for (const v of elems.lits) curSet.add(v);
              if (!elems.exact) hasUnknownLit.add(name);
            } else {
              hasUnknownLit.add(name);
            }
            if (exprUsesUnknownSysArgv(b.iterToks) && !unknownSysArgvVars.has(name)) {
              unknownSysArgvVars.add(name);
              changed = true;
            }
          }
        }
      }
      if (curSet.size > 64 || curIterSet.size > 64) litOverflow = true;
      if (litOverflow) return false;
      if (curSet.size > prevSize) { knownLits.set(name, curSet); changed = true; }
      if (curIterSet.size > prevIterSize) { knownIterLits.set(name, curIterSet); changed = true; }

      if (!safePathVars.has(name)) {
        const allSafe = list.every((b) => {
          if (b.kind === 'expr') return isSafePathExpr(b.toks);
          if (b.kind === 'iter') {
            const c = classifyIter(b.iterToks);
            if (c === 'paths' && b.targetCount === 1) return true;
            if (c === 'enumerate' && b.targetCount === 2 && b.targetIdx === 1) return true;
          }
          return false;
        });
        if (allSafe) { safePathVars.add(name); changed = true; }
      }
      if (!safePathIters.has(name)) {
        const allIter = list.every((b) => b.kind === 'expr' && classifyIter(b.toks) === 'paths');
        if (allIter) { safePathIters.add(name); changed = true; }
      }
    }
    if (!changed) { converged = true; break; }
  }
  if (!converged) return false;
  for (const set of knownLits.values()) {
    for (const lit of set) if (isSecretPath(lit, secretRe)) return false;
  }

  // 3. Validate every call to filesystem-reading APIs, content-reading Path methods, and every non-numeric `/` when pathlib is imported
  for (let si = 0; si < all.length; si++) {
    const stream = all[si]!;
    for (let i = 0; i < stream.length; i++) {
      if (si === 0 && importTokenIndices.has(i)) continue;
      const t = stream[i]!;
      if (t.kind === 'IDENT') {
        const next = stream[i + 1];
        const prev = i > 0 ? stream[i - 1] : undefined;
        const isAttr = prev?.kind === 'OP' && prev.value === '.';
        const canon = isAttr ? t.value : (importedNames.get(t.value) ?? t.value);
        const isListingFn = /^(?:os\.)?(?:listdir|walk|scandir)$/.test(canon) || /^(?:glob\.)?(?:glob|iglob)$/.test(canon) || (isAttr && (t.value === 'glob' || t.value === 'rglob' || t.value === 'iterdir'));

        if (next?.kind === 'OP' && next.value === '(') {
          const parsed = splitCallArgs(stream, i + 1);
          if (!parsed) return false;
          const pos = parsed.args.filter((a) => !(a.length >= 2 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '='));
          const hasStar = parsed.args.some((a) => a.length > 0 && a[0]!.kind === 'OP' && (a[0]!.value === '*' || a[0]!.value === '**'));
          if (t.value === 'open' && !isAttr) {
            if (hasStar || !pos.length || !isSafePathExpr(pos[0]!)) return false;
          }
          if (isAttr && (t.value === 'read_text' || t.value === 'read_bytes' || t.value === 'open') && hasPathlib) {
            const recv = extractReceiver(stream, i);
            if (!recv.length || !isSafePathExpr(recv)) return false;
          }
          if (READ_PATHLIB_ATTRS.has(t.value)) {
            if (hasStar || pos.length !== parsed.args.length) return false;
            if (pos.length > 1 && pos.some((a) => exprUsesUnknownSysArgv(a))) return false;
            if (pos.length > 0 && !pos.every((a) => isSafePathExpr(a))) return false;
            if (hasSecretJoinedGroups(pos.map((a) => literalsOf(a, 0, true)))) return false;
          }
          if (isAttr && t.value === 'joinpath' && hasPathlib) {
            if (hasStar || pos.length !== parsed.args.length || !pos.length || !pos.every((a) => isSafePathExpr(a))) return false;
            const recv = extractReceiver(stream, i);
            if (!recv.length || exprUsesUnknownSysArgv(recv) || pos.some((a) => exprUsesUnknownSysArgv(a))) return false;
            if (hasSecretJoinedGroups([literalsOf(recv, 0, true), ...pos.map((a) => literalsOf(a, 0, true))])) return false;
          }
          if (isListingFn) {
            if (hasStar) return false;
            const hasRecOrRoot = parsed.args.some((a) => a.length >= 3 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '=' && (a[0]!.value === 'recursive' || a[0]!.value === 'root_dir'));
            const posExactLits = pos.length > 0 ? literalsOf(pos[0]!, 0, false) : null;
            const posPartialLits = pos.length > 0 ? literalsOf(pos[0]!, 0, true) : null;
            const hasDoubleStar = Array.isArray(posPartialLits) && posPartialLits.some((s) => s.includes('**'));
            const isWalk = canon === 'os.walk' || t.value === 'walk' || t.value === 'rglob' || t.value === 'iterdir' || hasRecOrRoot || hasDoubleStar;
            if (pos.length > 0) {
              if (exprUsesUnknownSysArgv(pos[0]!) || !isSafePathExpr(pos[0]!) || isUnsafeGlobOrWalk(pos[0]!, posExactLits, posPartialLits, isWalk)) return false;
            }
            let recvPartialLits: string[] | 'OVERFLOW' | null = null;
            if (isAttr) {
              const recv = extractReceiver(stream, i);
              const isModuleRecv = recv.length === 1 && recv[0]!.kind === 'IDENT' && (recv[0]!.value === 'os' || recv[0]!.value === 'glob');
              if (!recv.length) return false;
              if (!isModuleRecv) {
                recvPartialLits = literalsOf(recv, 0, true);
                if (exprUsesUnknownSysArgv(recv) || !isSafePathExpr(recv) || isUnsafeGlobOrWalk(recv, literalsOf(recv, 0, false), recvPartialLits, true)) return false;
              }
            }
            let rootDirPartialLits: string[] | 'OVERFLOW' | null = null;
            let patPartialLits: string[] | 'OVERFLOW' | null = posPartialLits;
            for (const a of parsed.args) {
              if (a.length >= 3 && a[0]!.kind === 'IDENT' && a[1]!.kind === 'OP' && a[1]!.value === '=') {
                const k = a[0]!.value;
                if (k === 'dir_fd' || k === 'include_hidden') return false;
                if (/^(?:path|top|pathname|pattern|root_dir)$/.test(k)) {
                  const val = a.slice(2);
                  const valPartial = literalsOf(val, 0, true);
                  if (exprUsesUnknownSysArgv(val) || !isSafePathExpr(val) || isUnsafeGlobOrWalk(val, literalsOf(val, 0, false), valPartial, isWalk || k === 'root_dir')) return false;
                  if (k === 'root_dir') rootDirPartialLits = valPartial;
                  if (k === 'pathname' || k === 'pattern') patPartialLits = valPartial;
                }
              }
            }
            // Check combined `(root_dir, pathname)` and `(Path_recv, pattern)` against secret paths (`.claude/.credentials`, `.gemini/oauth*`)
            if (rootDirPartialLits && patPartialLits && hasSecretJoinedGroups([rootDirPartialLits, patPartialLits])) return false;
            if (recvPartialLits && patPartialLits && hasSecretJoinedGroups([recvPartialLits, patPartialLits])) return false;
          }
        } else {
          if (isAttr && (t.value === 'joinpath' || t.value === 'rglob' || t.value === 'iterdir' || t.value === 'read_text' || t.value === 'read_bytes') && hasPathlib) return false;
          if (isListingFn && !(t.value === 'glob' && next?.kind === 'OP' && next.value === '.')) return false;
        }
      }
      if (hasPathlib && t.kind === 'OP' && t.value === '/') {
        let head = i;
        let depBack = 0;
        const chain: PyToken[][] = [];
        let segEnd = i;
        for (let k = i - 1; k >= 0; k--) {
          const u = stream[k]!;
          if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) depBack++;
          else if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) {
            if (depBack === 0) { head = k + 1; break; }
            depBack--;
          } else if (depBack === 0) {
            if (u.kind === 'OP' && u.value === '/') {
              chain.unshift(stream.slice(k + 1, segEnd));
              segEnd = k;
            } else if (u.kind === 'NEWLINE' || (u.kind === 'OP' && /[,;:=+\-*<>!&|^]/.test(u.value))
              || (u.kind === 'IDENT' && /^(?:return|in|if|else|and|or|not|for|while|assert|print)$/.test(u.value))) {
              head = k + 1;
              break;
            }
          }
          if (k === 0) head = 0;
        }
        const firstSeg = stripParens(stream.slice(head, segEnd));
        let dep = 0;
        let end = i + 1;
        for (; end < stream.length; end++) {
          const u = stream[end]!;
          if (u.kind === 'OP' && (u.value === '(' || u.value === '[' || u.value === '{')) dep++;
          else if (u.kind === 'OP' && (u.value === ')' || u.value === ']' || u.value === '}')) {
            if (dep === 0) break;
            dep--;
          } else if (dep === 0 && (u.kind === 'NEWLINE' || (u.kind === 'OP' && (u.value === ',' || u.value === ';' || u.value === ':' || u.value === '/')))) {
            break;
          }
        }
        const rhs = stream.slice(i + 1, end);
        const allSegs = [firstSeg, ...chain, rhs];
        if (!allSegs.every((s) => isClearlyNumeric(s))) {
          if (allSegs.some((s) => exprUsesUnknownSysArgv(s))) return false;
          if (!allSegs.every((s) => isSafePathExpr(s))) return false;
          if (hasSecretJoinedGroups(allSegs.map((s) => literalsOf(s, 0, true)))) return false;
        }
      }
    }
  }
  return true;
}

/** Validate every `open(...)` / `.open(...)` call across all token streams. */
function opensAreReadOnly(tokens: PyToken[], hasPathlib: boolean, confined: boolean): boolean {
  for (const stream of allStreams(tokens)) {
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind !== 'IDENT' || t.value !== 'open') continue;
      if (confined) return false;
      const next = stream[i + 1];
      if (!next || next.kind !== 'OP' || next.value !== '(') return false;
      const parsed = splitCallArgs(stream, i + 1);
      if (!parsed) return false;
      const isMethod = i > 0 && stream[i - 1]!.kind === 'OP' && (stream[i - 1] as { value: string }).value === '.';
      if (isMethod && !hasPathlib) return false;

      const positional: PyToken[][] = [];
      const kw = new Map<string, PyToken[]>();
      for (const arg of parsed.args) {
        if (!arg.length) return false;
        if (arg[0]!.kind === 'OP' && (arg[0]!.value === '*' || arg[0]!.value === '**')) return false;
        if (arg.length >= 3 && arg[0]!.kind === 'IDENT' && arg[1]!.kind === 'OP' && arg[1]!.value === '=') {
          const k = arg[0]!.value;
          if (!/^(?:mode|encoding|errors|newline|buffering)$/.test(k) || kw.has(k)) return false;
          kw.set(k, arg.slice(2));
        } else {
          positional.push(arg);
        }
      }
      const modeAt = isMethod ? 0 : 1;
      if (!isMethod && positional.length < 1) return false;
      if (positional.length > modeAt + 1) return false;
      const posMode = positional[modeAt];
      const kwMode = kw.get('mode');
      if (posMode && kwMode) return false;
      const mode = posMode ?? kwMode;
      if (mode !== undefined) {
        const mToks = stripParens(mode);
        if (mToks.length !== 1 || mToks[0]!.kind !== 'STRING') return false;
        if (!/^(?:[bt]*r[btU]*|U)$/.test(mToks[0]!.value)) return false;
      }
    }
  }
  return true;
}

export interface ReadOnlyPythonOptions {
  confined?: boolean;
  rootCwd?: boolean;
  /** Decoded CLI arguments following `python3 -c <code>` (`sys.argv[1:]`), already checked for shell expansion & secrets. */
  argv?: string[];
  /** False when runtime `sys.argv` arguments are not statically verified (always false in the narrowed hook). */
  allowSysArgv?: boolean;
}

/** Flatten non-string tokens (including f-string expression tokens) into spaced text for defense-in-depth regex checks without string-literal false positives. */
function nonStringTextOf(tokens: PyToken[]): string {
  const parts: string[] = [];
  const walk = (ts: PyToken[]) => {
    for (const t of ts) {
      if (t.kind === 'IDENT' || t.kind === 'NUMBER' || t.kind === 'OP') parts.push(t.value);
      else if (t.kind === 'NEWLINE') parts.push('\n');
      else if (t.kind === 'FSTRING') {
        for (const e of t.exprs) {
          parts.push(' ');
          walk(e);
        }
      } else {
        parts.push(' ');
      }
    }
  };
  walk(tokens);
  return parts.join(' ');
}

/**
 * Analyze a Python one-liner for strict read-only safety.
 * When `opts.confined` is true (bot sessions), filesystem modules (`os`, `pathlib`, `glob`, `fnmatch`) and `open` are refused.
 * When `opts.rootCwd` is true (outside workspace, home, `/`, or `/Users`), listing-derived paths from `.` are not trusted for content reads.
 */
export function analyzeReadOnlyPython(
  code: string,
  secretRe: RegExp,
  opts: ReadOnlyPythonOptions = {},
): { ok: boolean; imports: Set<string>; nonStringText: string } {
  const confined = !!opts.confined;
  const rootCwd = !!opts.rootCwd;
  const allowSysArgv = opts.allowSysArgv !== false;
  const fail = { ok: false, imports: new Set<string>(), nonStringText: '' };
  if (!code.trim() || code.length > MAX_PY_CODE_LEN) return fail;
  // Reject UTF-8 BOM and PEP 263 coding cookies on lines 1-2 (CPython honors them in BOTH `-c` and script files,
  // allowing codecs like `utf-7` or `unicode_escape` to hide arbitrary code inside pure ASCII).
  if (code.charCodeAt(0) === 0xfeff) return fail;
  const headLines = code.split(/\r\n|\n|\r/, 2);
  if (headLines.some((l) => /^\s*#.*coding[:=]/i.test(l))) return fail;
  const tokens = tokenizePython(code);
  if (!tokens || tokens.length === 0) return fail;
  if (hasSecretOrDunderLiteral(tokens, secretRe)) return fail;

  const imp = parseAndValidateImports(tokens, confined);
  if (!imp.ok) return fail;
  const hasPathlib = imp.imports.has('pathlib') || tokens.some((t) => t.kind === 'IDENT' && READ_PATHLIB_ATTRS.has(t.value));
  if (confined && hasPathlib) return fail;

  const streams = allStreams(tokens);
  for (let si = 0; si < streams.length; si++) {
    const stream = streams[si]!;
    const isTop = si === 0;
    for (let i = 0; i < stream.length; i++) {
      const t = stream[i]!;
      if (t.kind !== 'IDENT') continue;
      if (t.value.includes('__')) return fail;
      if (FORBIDDEN_IDENTS.has(t.value) || FRAME_INTROSPECTION_RE.test(t.value)) return fail;

      const prev = i > 0 ? stream[i - 1] : undefined;
      const next = stream[i + 1];
      const isAttr = prev?.kind === 'OP' && prev.value === '.';

      if (isAttr) {
        if (t.value.startsWith('_') || !ALLOWED_ATTRS.has(t.value)) return fail;
        if (hasPathlib && PATHLIB_MUTATE_ATTRS.has(t.value)) return fail;
        if (t.value === 'compile') {
          const isReCompile = i >= 2 && stream[i - 2]!.kind === 'IDENT' && (stream[i - 2] as { value: string }).value === 're'
            && next?.kind === 'OP' && next.value === '(';
          if (!isReCompile) return fail;
        }
        if (t.value === 'write') {
          const okStdout = i >= 4
            && stream[i - 4]!.kind === 'IDENT' && (stream[i - 4] as { value: string }).value === 'sys'
            && stream[i - 3]!.kind === 'OP' && (stream[i - 3] as { value: string }).value === '.'
            && stream[i - 2]!.kind === 'IDENT' && ((stream[i - 2] as { value: string }).value === 'stdout' || (stream[i - 2] as { value: string }).value === 'stderr');
          if (!okStdout) return fail;
        }
        if (t.value === 'format' && !formatCallIsSafe(stream, i - 1)) return fail;
        if (READ_PATHLIB_ATTRS.has(t.value) && !isPathCtorUse(stream, i)) return fail;
        continue;
      }

      if (isTop && imp.importTokenIndices.has(i)) continue;

      if (t.value === 'compile' && imp.importedNames.get('compile') !== 're.compile') return fail;
      if (t.value === 'match') return fail;

      if (t.value === 'os') {
        if (confined || !next || next.kind !== 'OP' || next.value !== '.') return fail;
        const attr = stream[i + 2];
        if (!attr || attr.kind !== 'IDENT' || !READ_OS_ATTRS.has(attr.value)) return fail;
        if (attr.value === 'path' && stream[i + 3]?.kind === 'OP' && (stream[i + 3] as { value: string }).value === '.') {
          const pAttr = stream[i + 4];
          if (!pAttr || pAttr.kind !== 'IDENT' || !READ_OS_PATH_ATTRS.has(pAttr.value)) return fail;
        }
      }
      if (t.value === 'sys') {
        if (!next || next.kind !== 'OP' || next.value !== '.') return fail;
        const attr = stream[i + 2];
        if (!attr || attr.kind !== 'IDENT' || !READ_SYS_ATTRS.has(attr.value)) return fail;
      }
      if (READ_PATHLIB_ATTRS.has(t.value) && !isPathCtorUse(stream, i)) return fail;
    }
  }

  if (!opensAreReadOnly(tokens, hasPathlib, confined)) return fail;
  if (!validateBindingsAndPaths(tokens, imp.imports, imp.importedNames, imp.importTokenIndices, hasPathlib, secretRe, rootCwd, confined, opts.argv, allowSysArgv)) return fail;
  return { ok: true, imports: imp.imports, nonStringText: nonStringTextOf(tokens) };
}

/** Defense-in-depth regex applied only to non-string Python tokens (`analysis.nonStringText`). */
const RISKY_CODE_NO_OPEN_RE = /\b(rmtree|unlink|rmdir|remove|rmSync|rm\s*\(|writeFile|appendFile|write_text|write_bytes|subprocess|child_process|exec(?:Sync|File)?\s*\(|spawn|system\s*\(|popen|requests\.(?:post|put|patch|delete)|fetch\s*\(|urllib|http\.request|https\.request|socket|do shell script|chmod|chown|rename)\b/i;

/** Characters forbidden anywhere in an unquoted token of a strict single simple command. */
const FORBIDDEN_UNQUOTED_CHAR_RE = /['"\\;|&<>(){}$`*?[\]~!#]/;

interface StrictShellWord {
  value: string;
  quote: "'" | '"' | null;
}

/**
 * Tokenize ONLY a single simple shell command with zero shell operators, pipes, redirections, substitutions,
 * globs, braces, tildes, escapes, comments, newlines, or mixed/adjacent quotes.
 * Returns `null` (fail closed) on anything outside this strict subset.
 */
function tokenizeStrictSimpleCommand(rawCmd: string): StrictShellWord[] | null {
  if (!rawCmd || rawCmd.includes('\0')) return null;
  const s = rawCmd.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!s) return null;
  const out: StrictShellWord[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (out.length >= 4) return null;
    const c = s[i]!;
    if (c === "'") {
      i++;
      const start = i;
      while (i < s.length && s[i] !== "'") i++;
      if (i >= s.length) return null; // unclosed single quote
      const value = s.slice(start, i);
      i++; // closing quote
      if (i < s.length && s[i] !== ' ' && s[i] !== '\t') return null; // no adjacent/mixed quotes
      out.push({ value, quote: "'" });
      continue;
    }
    if (c === '"') {
      i++;
      let value = '';
      let closed = false;
      while (i < s.length) {
        const ch = s[i]!;
        if (ch === '"') { closed = true; i++; break; }
        // Refuse all double-quote expansions (`$`, backticks, interactive `!`) and bare `\r`
        if (ch === '$' || ch === '`' || ch === '!' || ch === '\r') return null;
        if (ch === '\\') {
          if (i + 1 >= s.length) return null;
          const nx = s[i + 1]!;
          // Refuse line continuations and escaped expansion chars to eliminate any shell parser desync
          if (nx === '\n' || nx === '\r' || nx === '$' || nx === '`' || nx === '!') return null;
          value += nx === '"' || nx === '\\' ? nx : `\\${nx}`;
          i += 2;
          continue;
        }
        value += ch;
        i++;
      }
      if (!closed) return null;
      if (i < s.length && s[i] !== ' ' && s[i] !== '\t') return null; // no adjacent/mixed quotes
      out.push({ value, quote: '"' });
      continue;
    }
    const start = i;
    while (i < s.length && s[i] !== ' ' && s[i] !== '\t') {
      const ch = s[i]!;
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f || FORBIDDEN_UNQUOTED_CHAR_RE.test(ch)) return null;
      if (i === start && ch === '=') return null; // zsh `=cmd` path expansion
      i++;
    }
    out.push({ value: s.slice(start, i), quote: null });
  }
  return out;
}

export type StrictPythonCommand =
  | { mode: 'inline'; rawBin: string; code: string }
  | { mode: 'script'; rawBin: string; scriptArg: string };

/**
 * Parse ONLY the exact allowed read-only Python shapes:
 *   1. `python3 -I -c '<code>'` (or expansion-free `"<code>"`)
 *   2. `python3 -I <script>`
 * where `python3` is bare `python3` / `python3.x` or a normalized trusted absolute path.
 * Any pipes, `;`, `&&`, `||`, redirections, substitutions, loops, wrappers, extra flags, or trailing args return `null`.
 */
export function parseStrictPythonCommand(rawCmd: string): StrictPythonCommand | null {
  const tokens = tokenizeStrictSimpleCommand(rawCmd);
  if (!tokens || (tokens.length !== 3 && tokens.length !== 4)) return null;

  const binTok = tokens[0]!;
  if (binTok.quote !== null) return null;
  const rawBin = binTok.value;
  const isBarePy3 = /^python3(?:\.\d+)*$/.test(rawBin);
  const isTrustedAbsPy3 = rawBin.startsWith('/') && path.posix.normalize(rawBin) === rawBin && TRUSTED_PY_BIN_PREFIX_RE.test(rawBin);
  if (!isBarePy3 && !isTrustedAbsPy3) return null;

  const flagTok = tokens[1]!;
  if (flagTok.quote !== null || flagTok.value !== '-I') return null;

  if (tokens.length === 4) {
    const cTok = tokens[2]!;
    const codeTok = tokens[3]!;
    if (cTok.quote !== null || cTok.value !== '-c') return null;
    if (codeTok.quote !== "'" && codeTok.quote !== '"') return null;
    return { mode: 'inline', rawBin, code: codeTok.value };
  }

  const scriptTok = tokens[2]!;
  const scriptArg = scriptTok.value;
  if (!scriptArg || scriptArg.startsWith('-') || scriptArg.startsWith('~') || /[\r\n\0]/.test(scriptArg)) return null;
  if (scriptArg.split('/').includes('..')) return null;
  return { mode: 'script', rawBin, scriptArg };
}

function isStrictlyWithin(child: string, dir: string): boolean {
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  return child.startsWith(prefix);
}

/**
 * Resolve and read a Python script strictly inside `worktreeRoot` (following symlinks and rejecting escapes,
 * secret paths, non-regular files, oversized files, binary/NUL bytes, UTF-8 BOM, and PEP 263 coding cookies).
 */
function readWorktreeScript(
  scriptArg: string,
  execCwd: string,
  worktreeRoot: string,
  home: string | undefined,
  secretRe: RegExp,
): { realScript: string; code: string } | null {
  let realWorktree: string;
  const absWorktree = path.resolve(worktreeRoot);
  try {
    realWorktree = fs.realpathSync.native(absWorktree);
  } catch {
    return null;
  }
  const absScript = path.resolve(execCwd, scriptArg);
  if (!isStrictlyWithin(absScript, absWorktree) && !isStrictlyWithin(absScript, realWorktree)) return null;
  let realScript: string;
  try {
    realScript = fs.realpathSync.native(absScript);
  } catch {
    return null;
  }
  if (!isStrictlyWithin(realScript, realWorktree) || /[\r\n\0]/.test(realScript)) return null;
  if (isSecretPath(scriptArg, secretRe) || isSecretPath(absScript, secretRe) || isSecretPath(realScript, secretRe)) return null;
  if (isSandboxSecretPath(absScript, home) || isSandboxSecretPath(realScript, home)) return null;

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(realScript, openFlags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > MAX_PY_CODE_LEN) return null;
    const buf = Buffer.alloc(MAX_PY_CODE_LEN + 1);
    let total = 0;
    while (total <= MAX_PY_CODE_LEN) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total === 0 || total > MAX_PY_CODE_LEN) return null;
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) return null;
    // Reject UTF-8 BOM before TextDecoder (whose default `ignoreBOM: false` would otherwise strip it)
    if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) return null;
    let code: string;
    try {
      code = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice);
    } catch {
      return null;
    }
    // Reject PEP 263 coding cookies on lines 1-2 so CPython cannot re-decode with another codec (e.g. rot_13/utf-7).
    const headLines = code.split(/\r\n|\n|\r/, 2);
    if (headLines.some((l) => /^\s*#.*coding[:=]/i.test(l))) return null;
    return { realScript, code };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export interface SandboxedPythonContext {
  cwd: string;
  extraDirs?: string[];
  home?: string;
  confined?: boolean;
  sandboxAvailable?: boolean;
  pythonBin?: string;
}

export interface SandboxedPythonHookOpts {
  secretRe: RegExp;
  worktreeRoot: string;
  confinedRoots?: readonly string[];
  rootCwd: boolean;
}

export type SandboxedPythonHookResult =
  | { decision: 'allow'; sandboxedCommand: string }
  | { decision: 'ask'; reason: string; sandboxUnavailable: true };

/**
 * Isolated early hook for `policy.ts`: auto-approves ONLY single simple commands matching
 * `python3 -I -c '<code>'` or `python3 -I <script under worktree>` when static Python analysis passes
 * AND execution is wrapped in macOS `sandbox-exec` read-only SBPL.
 * Returns `null` on anything outside this exact shape or when static analysis fails so `policy.ts`
 * falls through to `origin/main` unchanged (guaranteeing zero regressions vs `origin/main`).
 */
export function trySandboxedReadOnlyPython(
  cmd: string,
  ask: PermissionAsk,
  ctx: SandboxedPythonContext,
  opts: SandboxedPythonHookOpts,
): SandboxedPythonHookResult | null {
  const parsed = parseStrictPythonCommand(cmd);
  if (!parsed) return null;
  if (opts.secretRe.test(cmd) || isSecretPath(ctx.cwd, opts.secretRe) || isSandboxSecretPath(ctx.cwd, ctx.home)) {
    return null;
  }

  let code: string;
  let realScript: string | undefined;
  if (parsed.mode === 'inline') {
    code = parsed.code;
  } else {
    // Persistent shells (e.g. Claude Bash) keep cwd across prior `cd` calls without reporting `ask.cwd`.
    // Never rewrite a relative script path against `ctx0.cwd` when `ask.cwd` is unknown — it could execute a different file.
    if (!path.isAbsolute(parsed.scriptArg) && !ask.cwd) return null;
    const loaded = readWorktreeScript(parsed.scriptArg, ctx.cwd, opts.worktreeRoot, ctx.home, opts.secretRe);
    if (!loaded) return null;
    code = loaded.code;
    realScript = loaded.realScript;
  }

  const analysis = analyzeReadOnlyPython(code, opts.secretRe, {
    confined: !!ctx.confined,
    rootCwd: opts.rootCwd,
    allowSysArgv: false,
  });
  if (!analysis.ok || RISKY_CODE_NO_OPEN_RE.test(analysis.nonStringText)) {
    return null;
  }

  if (ask.canRewriteCommand === false) {
    return { decision: 'ask', reason: '읽기 전용 파이썬 샌드박스를 적용할 수 없는 실행 경로예요.', sandboxUnavailable: true };
  }
  const sbOk = ctx.sandboxAvailable ?? isSandboxExecAvailable();
  if (!sbOk) {
    return { decision: 'ask', reason: '읽기 전용 파이썬 샌드박스(macOS sandbox-exec)를 사용할 수 없어요.', sandboxUnavailable: true };
  }
  const pyBin = ctx.pythonBin !== undefined
    ? (TRUSTED_PY_BIN_PREFIX_RE.test(ctx.pythonBin) ? ctx.pythonBin : null)
    : resolveTrustedPythonBin(parsed.rawBin);
  if (!pyBin) {
    return { decision: 'ask', reason: '신뢰할 수 있는 파이썬 3 바이너리를 찾을 수 없어요.', sandboxUnavailable: true };
  }
  const profile = readOnlyPythonSandboxProfile({
    home: ctx.home,
    confined: ctx.confined,
    allowedRoots: opts.confinedRoots,
  });
  if (!profile) {
    return { decision: 'ask', reason: '경로에 ASCII가 아닌 문자가 있어 파이썬 샌드박스 프로필을 만들 수 없어요.', sandboxUnavailable: true };
  }

  const sandboxedCommand = parsed.mode === 'inline'
    ? buildSandboxedPythonCommand({ bin: pyBin, mode: 'inline', code, profile, home: ctx.home })
    : buildSandboxedPythonCommand({ bin: pyBin, mode: 'script', scriptPath: realScript!, profile, home: ctx.home });

  return { decision: 'allow', sandboxedCommand };
}
