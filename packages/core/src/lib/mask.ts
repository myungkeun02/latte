import { maskPii } from './sanitize.js';
import { redactSecrets } from './redact.js';

const SECRET_KV = /\b(password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|비밀번호|암호)(\s*[=:]\s*)(\S+)/gi;
const SECRET_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /(?<![A-Za-z0-9/])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9/])/g,
];

/** Code-side masking of secret-looking text (tokens, keys, credentials). */
export function maskSecrets(s: string): string {
  let t = s.replace(SECRET_KV, '$1$2[redacted]');
  for (const re of SECRET_SHAPES) t = t.replace(re, '[redacted]');
  return t;
}

/** Quoted credential fields in JSON-ish text, including escaped quotes and multiline/long values. */
const QUOTED_SECRET = /(["'])((?:api|access|secret|private|client)[_-]?(?:key|secret|token)|token|secret|password|passwd|pwd|pw|pin|otp|authorization|bearer|cookie|session)\1\s*[:=]\s*(["'])(?:\\[\s\S]|(?!\3)[^\\])+\3/gi;

/** Shared masking pipeline for external-model input and sanitized transcripts. */
export function maskSensitiveText(text: string): string {
  return maskPii(redactSecrets(maskSecrets(text.replace(
    QUOTED_SECRET,
    (_m, q: string, k: string, v: string) => `${q}${k}${q}:${v}[redacted]${v}`,
  ))));
}
