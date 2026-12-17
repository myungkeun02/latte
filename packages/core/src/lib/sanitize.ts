/** Escapes angle brackets so untrusted text cannot spoof XML tags inside prompts. */
export function escapeTaskData(s: string): string {
  return s.replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MOBILE = /(?:\+?82[-\s]?)?0?1[016789][-\s.]?\d{3,4}[-\s.]?\d{4}/g;
const LANDLINE = /\b0\d{1,2}[-\s.]\d{3,4}[-\s.]\d{4}\b/g;

/** Mask e-mail addresses and phone numbers. Over-masking is acceptable; under-masking is not. */
export function maskPii(s: string): string {
  return s.replace(EMAIL, '[email]').replace(MOBILE, '[phone]').replace(LANDLINE, '[phone]');
}

export function stripNul(s: string): string {
  return s.replace(/\u0000/g, '');
}

/** Cut to at most maxBytes of UTF-8 without leaving a broken trailing character. */
export function clipBytes(s: string, maxBytes: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= maxBytes) return s;
  return b.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

/** "Name <a@b.c>" → "a@b.c" (lower-case); a bare address is returned lower-cased; empty → "". */
export function senderAddress(sender: string | null | undefined): string {
  if (!sender) return '';
  const m = sender.match(/<([^>]+)>/);
  return (m?.[1] ?? sender).trim().toLowerCase();
}
