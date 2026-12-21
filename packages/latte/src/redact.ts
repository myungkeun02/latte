/**
 * Secret-only redaction for Dev Latte: preserves file paths, branches, SHAs,
 * commands, and error messages while redacting actual credentials and tokens.
 */

type ReplaceFn = (match: string, ...groups: string[]) => string;

const SECRET_RULES: readonly [RegExp, string | ReplaceFn][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bsk(?:[-_](?:proj|ant|live|test|svcacct))?[-_][A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, '[REDACTED_HF_TOKEN]'],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED_NPM_TOKEN]'],
  [/(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi, (_m, p: string) => `${p}[REDACTED_TOKEN]`],
  [/(\bBasic\s+)([A-Za-z0-9+/=]{12,})/gi, (_m, p: string) => `${p}[REDACTED_TOKEN]`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [/((?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|mysql|amqps?):\/\/(?:[^/\s:@]*:)?)(?:[^/\s@]+)(@)/gi, (_m, h: string, at: string) => `${h}[REDACTED]${at}`],
  [/(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, (_m, h: string, _s: string, at: string) => `${h}[REDACTED]${at}`],
  [/(\b[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD)\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi, (_m, h: string, _v: string, t: string) => `${h}[REDACTED]${t}`],
];

export function redactSecrets(input: string): string {
  if (!input) return input;
  return SECRET_RULES.reduce(
    (out, [re, repl]) => (typeof repl === 'string' ? out.replace(re, repl) : out.replace(re, repl)),
    input,
  );
}
