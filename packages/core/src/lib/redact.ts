/**
 * Password / OTP shape redaction for untrusted text, tool parameters, and output.
 */
const LABEL = String.raw`(?:(?<![A-Za-z])(?:password|passwd|passcode|pwd|pw|pin|otp|one[- ]time (?:pass)?code|verification code|security code)(?![A-Za-z])|비밀번호|비번|암호|인증 ?번호|인증 ?코드|보안 ?코드|일회용 ?(?:비밀번호|코드))`;
const LABELLED = new RegExp(String.raw`(${LABEL}["']?\s*(?:is\s*)?[:：=]\s*["']?)([^\s"',;}]+)`, 'gi');
const IS_FORM = new RegExp(String.raw`(${LABEL}(?:\s+is\s+|\s*(?:는|은)\s+)["']?)(\S{2,})`, 'gi');
const NOT_A_VALUE = /^(?:required|incorrect|invalid|wrong|missing|too|not|no|empty|case|expired|expiring|weak|strong|needed|optional|changed|reset|saved|issued|enter|entered|input|type|none|null|n\/a|hidden|masked|placeholder|your|my|the|a|an|here|forgot|forgotten|show|hide|change|update|updated|set|new|old|current|confirm|verify|login|sign|field|must|should|min|max|minimum|maximum|length|characters?|chars?|same|different|still|now|being|correct|ok|okay|fine|good|bad|sent|stored|shown|locked|unknown|needs?|requires?)(?:s|d|ed|ing)?$/i;
const NOT_A_VALUE_KO = /^(?:입력|필수|확인|변경|재설정|찾기|없음|미입력|선택|영문|숫자|특수|문자|일치|불일치|오류|틀|잘못|만료|설정|등록|저장|표시|숨기|보기|안내|가림|조합|대소문자|이상|이하|최소|최대|사용|재입력|다시|바뀌|바뀐|바꿨|바꾸|바꿔|바꿀|필요|틀렸|틀려|맞|모르|몰라|몰랐|기억|잊|까먹|초기화|잠겼|잠김|잠금|유출|노출|공유|알려|보내|뭐|어디|없|있|같|다르|달라|너무|아직|이미|그대로|동일|똑같|길|짧|복잡|쉬|어려|나중|다음|뭔지|어떻게|왜|정상|비어|빈칸|변경됨|재발급|발급|요청|만들|생성)[가-힣]*$/;
const QUOTED = new RegExp(
  String.raw`(${LABEL}["']?\s*(?:is\s+|(?:는|은)\s*|[:：=]\s*))` +
    String.raw`("[^"\n]*"?|'[^'\n]*'?|“[^”\n]*”?|”[^”\n]*”?|‘[^’\n]*’?|’[^’\n]*’?|「[^」\n]*」?|\x60[^\x60\n]*\x60?)`,
  'gi',
);
const CLOSE_OF: Record<string, string> = { '"': '"', "'": "'", '“': '”', '”': '”', '‘': '’', '’': '’', '「': '」', '`': '`' };
function maskQuoted(m: string, head: string, span: string): string {
  const open = span[0]!;
  const close = CLOSE_OF[open];
  const closed = span.length >= 2 && close !== undefined && span.endsWith(close);
  const inner = closed ? span.slice(1, -1) : span.slice(1);
  if (inner.trim() === '') return m;
  return `${head}${open}${MASK}${closed ? close : ''}`;
}
const MASK_ONLY = /^[*•●·.x_\-]+$/i;
const LENGTH_RULE = /^\d{1,2}\s*(?:[~\-]\s*\d{1,2})?\s*(?:자|글자|chars?|characters?)?(?:\s|$|이상|이하)/i;

function isInstructionOrPlaceholder(value: string): boolean {
  const inner = value.replace(/^[[(<{"'`]+/, '').replace(/[\])>}"'`.,!?;:~…]+$/, '');
  if (inner.length === 0) return true;
  if (MASK_ONLY.test(inner) || LENGTH_RULE.test(inner)) return true;
  return NOT_A_VALUE.test(inner) || NOT_A_VALUE_KO.test(inner);
}
const labelledSecret = (value: string): boolean => value.length >= 2 && !isInstructionOrPlaceholder(value);
const proseSecret = labelledSecret;
const pairSecret = (value: string): boolean => /^[!-~]{4,}$/.test(value) && !isInstructionOrPlaceholder(value);

const LABELLED_CODE = new RegExp(String.raw`(${LABEL}\s*(?:is\s+|는\s*|은\s*|[:：=]\s*)?["'\[(]?)(\d{4,8})(?!\d)`, 'gi');
const BARE_CODE = /^([ \t]*)\d{6,8}([ \t]*)$/gm;
const PAIR = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\s*[/|:]\s*)(\S+)/g;

const MASK = '[redacted]';

export interface RedactOptions {
  bareCodes?: boolean;
}
export const PAGE_OUTPUT: RedactOptions = { bareCodes: true };

export function redactSecrets(s: string, opts: RedactOptions = {}): string {
  return s
    .replace(QUOTED, maskQuoted)
    .replace(LABELLED, (m, label: string, value: string) => (labelledSecret(value) ? `${label}${MASK}` : m))
    .replace(IS_FORM, (m, label: string, value: string) => (proseSecret(value) ? `${label}${MASK}` : m))
    .replace(LABELLED_CODE, (_m, label: string) => `${label}${MASK}`)
    .replace(BARE_CODE, (m, a: string, b: string) => (opts.bareCodes ? `${a}${MASK}${b}` : m))
    .replace(PAIR, (m, head: string, value: string) => (pairSecret(value) ? `${head}${MASK}` : m));
}

const hasSecret = (s: string, opts: RedactOptions = {}): boolean => redactSecrets(s, opts) !== s;

const SECRET_KEY = /^(?:pw|pwd|pin|otp|pass)$|password|passwd|passcode|passphrase|secret|token|api_?key|credential|otp_?code|verification_?code|security_?code|비밀번호|비번|암호|인증번호|인증코드|보안코드/i;
export const isSecretKey = (k: string): boolean => SECRET_KEY.test(k.trim());

const keyValueSecret = (v: unknown): boolean => {
  if (v === null || v === undefined || typeof v === 'boolean') return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
};

function strings(v: unknown, out: string[] = [], depth = 0, keyHit: { hit: boolean } = { hit: false }): string[] {
  if (depth > 5) return out;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1, keyHit);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (isSecretKey(k) && keyValueSecret(x)) keyHit.hit = true;
      out.push(`${k}: ${typeof x === 'string' || typeof x === 'number' ? String(x) : ''}`);
      strings(x, out, depth + 1, keyHit);
    }
  }
  return out;
}

export function containsSecretShape(r: unknown, opts: RedactOptions = {}): boolean {
  const keyHit = { hit: false };
  const all = strings(r, [], 0, keyHit);
  return keyHit.hit || all.some((s) => hasSecret(s, opts));
}

export function redactDeep<T>(v: T, opts: RedactOptions = {}): T {
  if (typeof v === 'string') return redactSecrets(v, opts) as T;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, opts)) as T;
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecretKey(k) && keyValueSecret(x) ? MASK : redactDeep(x, opts)])) as T;
  }
  return v;
}

export function maskParams<T>(params: T): T {
  return redactDeep(params);
}
