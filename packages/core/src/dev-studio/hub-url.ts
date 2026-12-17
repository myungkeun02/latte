/**
 * Dependency-free helpers for validating and safely logging devnode↔hub callback URLs
 * and tailnet/loopback peer addresses. Kept as a leaf module so `src/config.ts` does not
 * pull in the Dev Studio / LLM dependency graph.
 */

/** Loopback or a Tailscale address (CGNAT 100.64.0.0/10 or the tailnet ULA fd7a:115c:a1e0::/48). */
export function isLoopbackOrTailnet(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (a === '127.0.0.1' || a === '::1') return true;
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (m) {
    const second = Number(m[1]);
    return second >= 64 && second <= 127;
  }
  return /^fd7a:115c:a1e0:/i.test(a);
}

/** Validates a hub callback URL: `https:` anywhere, or `http:` only on loopback / tailnet (`*.ts.net`, 100.64/10, fd7a:115c:a1e0::/48). */
export function validateHubCallbackUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 300) return undefined;
  let u: URL;
  try { u = new URL(trimmed); } catch { return undefined; }
  if (u.username || u.password || !u.hostname) return undefined;
  const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  if (u.protocol === 'https:') return clean;
  if (u.protocol !== 'http:') return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (host === 'localhost' || host.endsWith('.ts.net') || isLoopbackOrTailnet(host)) ? clean : undefined;
}

/** Strips userinfo/query/hash before logging a rejected URL so embedded credentials never leak to stderr. */
export function redactUrlForLog(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '[empty]';
  try {
    const u = new URL(trimmed);
    const cred = u.username || u.password ? '[redacted]@' : '';
    return `${u.protocol}//${cred}${u.host}${u.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}
