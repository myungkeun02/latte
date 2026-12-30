/**
 * Blind cross-review: what a reviewer reads must not say who wrote the change (a reviewer that knows the author's model
 * judges the author, not the diff). Pure text helpers, no I/O.
 *
 * Two strengths, because the same words carry two meanings in this repo:
 *   - `redactImplementerIdentity` removes every model / vendor / session mention. For reports, titles and errors.
 *   - `redactAuthorship` removes them only where they name the author. For the reviewer's own task brief: it is the bar the
 *     diff is judged against, and "add claude:opus to the catalog" must stay readable.
 * File paths keep their names in both (the reviewer sees them in the diff anyway), minus the worktree directory, whose
 * slug is built from the implementer's task title.
 */
export const REDACTED = '[redacted]';

const VENDORS = 'claude|anthropic|opus|sonnet|haiku|fable|codex|openai|chatgpt|gpt|gemini|google|neon|antigravity|agy|deepseek|opencode|kimi|moonshot|grok|xai|copilot|qwen|glm|minimax';
/**
 * Vendor or model word with its version / id tail: `claude:opus`, `gpt-6-astra`, `Opus 5.6`, `opencode:opencode-go/deepseek-v4.1-flash`.
 * `_` joins a code identifier (`google_api_key`), which stays whole unless every part is a model word (`claude_opus`).
 */
const ID_TAIL = String.raw`(?:[-.:/][A-Za-z0-9]+)*`;
const MODEL = String.raw`(?<![A-Za-z0-9_])(?:(?:${VENDORS})(?:_(?:${VENDORS}))*(?:v?\d+)?${ID_TAIL}(?:[ \t]v?\d+${ID_TAIL})?|cursor(?::default|\s(?:Agent|CLI)))(?![A-Za-z0-9_])`;
const KOREAN_MODEL = '클로드|앤트로픽|앤쓰로픽|오퍼스|소네트|소넷|하이쿠|코덱스|오픈에이아이|오픈AI|제미나이|제미니|구글|네온|안티그래비티|딥시크|오픈코드';
const IDENTITY = `(?:${MODEL}|${KOREAN_MODEL})(?:\\s+(?:Flash|Pro|Astra|Sol|Luna|Reasoner|CLI|M\\d+)(?![A-Za-z]))?(?:\\s*\\((?:low|medium|high|xhigh|max|agy|api|acp|기본 모델)\\))?`;
/** One or more adjacent mentions: `Claude Opus 5.6`, `Codex / Gemini`. */
const IDENTITIES = `(?:${IDENTITY})(?:[\\s·/+&,]{0,8}(?:${IDENTITY})){0,6}`;

const SESSION = '(?<![A-Za-z0-9])(?:studio:[A-Za-z0-9][\\w-]*|(?:session|cse|thread)_[A-Za-z0-9]{6,}|(?:[a-z]+:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![A-Za-z0-9])';
/** Kept verbatim: PR / commit links and file names. */
const KEEP = 'https://github\\.com/[\\w.-]+/[\\w.-]+/(?:pull/\\d+|commit/[0-9a-f]{7,40})|(?<![\\w.@/-])(?:[\\w.@-]*/)*[\\w.@-]+\\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|toml|sql|sh|py|rb|go|rs|java|kts?|swift|css|html|diff|patch|log|txt)(?![A-Za-z0-9])';

const TRAILER_RE = new RegExp(`^.*(?:Co-Authored-By\\s*:|Signed-off-by\\s*:|Generated (?:with|by) \\[?(?:${VENDORS})).*$`, 'gim');
/** The lookbehind starts a match only at the beginning of a path (no rescan from every character). */
const WORKTREE_RE = /(?:(?<![^\s`'"(=:])[^\s`'"(=:]*\/)?\.(?:ax-worktrees|worktrees|claude\/worktrees)\/[^/\s`'")]+(?:\/|(?=[\s`'")]|$))/g;
const SESSION_RE = new RegExp(SESSION, 'gi');
const FULL_RE = new RegExp(`(${KEEP})|${SESSION}|${IDENTITIES}`, 'gi');
/** One model word inside a slug, where `-` and `_` separate words: `rev-claude-opus`, `impl_codex`, `x-gpt-6.2-sol`. */
const SLUG_RE = new RegExp(`(?<![A-Za-z0-9])(?:${VENDORS})(?:[-_.]?v?\\d+(?:[-_.]\\d+)*)?(?:[-_.](?:${VENDORS}|low|medium|high|xhigh|flash|pro|astra|sol|luna|reasoner))*(?![A-Za-z0-9])|${KOREAN_MODEL}`, 'gi');

function stripTraces(text: string): string {
  return text.replace(TRAILER_RE, '').replace(WORKTREE_RE, '');
}

/** Removes every model id, vendor name, session id, worktree path and co-author trailer. */
export function redactImplementerIdentity(text: string): string {
  return stripTraces(text)
    .replace(FULL_RE, (m, keep: string | undefined) => (keep ? m : REDACTED))
    .replace(/\[redacted\](?:[\s·/+&,]*\[redacted\])+/g, REDACTED);
}

/** True when a branch, task id or feature slug names a model or vendor (generated branches are slugs of task titles). */
export function slugNamesImplementer(slug: string): boolean {
  return slug.search(SLUG_RE) >= 0;
}

/** A task id, feature or other slug without model words: `rev-claude-opus-login` → `rev-login`. */
export function blindSlug(slug: string, fallback: string): string {
  if (!slugNamesImplementer(slug)) return slug;
  const out = slug.replace(SLUG_RE, '').replace(/([-_./])[-_./]+/g, '$1').replace(/^[-_./]+|[-_./]+$/g, '');
  return /[\p{L}\p{N}]/u.test(out) ? out : fallback;
}

/** Stands for a removed identity while a title is cleaned (never in real text). */
const MARK = '\uE000';
const CLOSER: Readonly<Record<string, string>> = { '[': ']', '(': ')', '（': '）' };

/**
 * Drops the parts of every balanced bracket group that hold a `MARK`, and the group itself when nothing is left. Works on
 * whole groups, so nested brackets never leave a stray closer.
 */
function cleanGroups(title: string): string {
  let out = '';
  for (let i = 0; i < title.length; i++) {
    if (!CLOSER[title[i]!]) { out += title[i]; continue; }
    const parts: string[] = [];
    const expected = [CLOSER[title[i]!]!];
    let part = '';
    let end = i + 1;
    for (; end < title.length; end++) {
      const c = title[end]!;
      if (c === expected.at(-1)) { expected.pop(); if (!expected.length) break; }
      else if (CLOSER[c]) expected.push(CLOSER[c]!);
      if (expected.length === 1 && /[·|,/]/.test(c)) { parts.push(part.trim()); part = ''; } else part += c;
    }
    if (expected.length) { out += title[i]; continue; } // never closed: plain text
    const group = title.slice(i, end + 1);
    const kept = [...parts, part.trim()].filter((p) => p && !p.includes(MARK));
    out += !group.includes(MARK) ? group : kept.length ? `${title[i]}${kept.join(' · ')}${title[end]}` : '';
    i = end;
  }
  return out;
}

/** Title without author tags: `[Phase 2 구현 · Claude Opus] 로그인 수정` → `[Phase 2 구현] 로그인 수정`. */
export function blindTitle(title: string, fallback = 'Implementation artifact'): string {
  const out = cleanGroups(redactImplementerIdentity(title).split(REDACTED).join(MARK)).split(MARK).join(' ')
    .replace(/\s+/g, ' ').replace(/^[\s·|:,/—–-]+|[\s·|:,/—–-]+$/g, '').trim();
  return /[\p{L}\p{N}]/u.test(out) ? out : fallback;
}

/** Title of a blind reviewer's session: it becomes the worktree directory and branch name, so slug words go too. */
export function blindSessionTitle(id: string, title: string): string {
  const words = blindTitle(title, '교차 검수').replace(SLUG_RE, '').replace(/\s+/g, ' ').trim();
  return `[${blindSlug(id, 'review')}] ${words || '교차 검수'}`;
}

const AUTHOR_NOUN = 'implementer|implementor|author|coder|구현자|작성자|작업자|(?:implementer|author|worker)\\s+(?:model|session)|구현\\s*모델|작성\\s*모델|worker(?=\\s*[:=(—-])';
const AUTHORED = 'written|authored|implemented|made|built|created|produced|done|opened|coded|developed|fixed|submitted';
/** "PR" as a word: the patterns ignore case, so without the boundary it also matches providers, prompt, project… */
const PULL = 'PR(?![A-Za-z0-9_])';
const WORK_NOUN = `implementation|implementer|author|${PULL}|pull request|patch|diff|work|changes?`;
// Match the optional attribution and the model list once. A failed work-noun check must
// never cause the engine to repartition adjacent model IDs or their version segments.
const AUTHOR_LABEL = String.raw`(?<![A-Za-z])(?:${AUTHOR_NOUN})(?:은|는|이|가)?\s*(?:(?:is|was|=|:|-|—|\()\s*)?`;
const BY_AUTHOR = String.raw`\b(?:${AUTHORED}|(?:${PULL}|pull request|patch|diff|branch)(?:\s+\S+){0,3}?)\s+by\s+`;
const AUTHORSHIP_RE = new RegExp(`(${KEEP})|(${AUTHOR_LABEL}|${BY_AUTHOR})?${IDENTITIES}`, 'gi');
const WORK_AFTER = new RegExp([
  String.raw`^(?:['’]s)?\s+(?:${WORK_NOUN})\b`,
  String.raw`^['’]s\s+(?:code|commits?|branch|solution|fix(?:es)?)\b`,
  String.raw`^(?:이|가|의)\s*(?:구현|작성|작업|만든|수정|변경|개발|${PULL}|브랜치)`,
  String.raw`^\s*(?:구현|작성|작업|${PULL})`,
].join('|'), 'i');
/** A bracketed tag that names a role and a model, e.g. `[구현 · Claude Opus]`. */
const TAG_RE = /[[(（][^\])）\n]{0,120}[\])）]/g;
const ROLE_WORD_RE = /구현|작성|작업|담당|\bimplement(?:er|ed|ation)?\b|\bauthor(?:ed)?\b|\bworker\b|\bwritten\b/i;

/** Removes model / vendor names only where the text says who wrote the change, plus session ids, trailers and worktrees. */
export function redactAuthorship(text: string): string {
  const out = stripTraces(text).replace(SESSION_RE, REDACTED)
    .replace(TAG_RE, (tag) => (ROLE_WORD_RE.test(tag) ? redactImplementerIdentity(tag) : tag));
  return out.replace(AUTHORSHIP_RE, (match, keep: string | undefined, lead: string | undefined, offset: number) => {
    if (keep) return keep;
    if (lead) return lead + REDACTED;
    return WORK_AFTER.test(out.slice(offset + match.length)) ? REDACTED : match;
  });
}
