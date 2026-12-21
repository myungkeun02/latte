/**
 * Secret-only redaction for Dev Latte.
 *
 * Unlike consumer assistant scrubbers, developers WANT exact file paths (`src/auth/jwt.ts:42`),
 * branch names (`feat/oauth-pkce`), commit SHAs, test commands, and error messages.
 * This module ONLY redacts actual credentials, API keys, bearer tokens, and private keys.
 */

interface RedactRule {
  re: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

const SECRET_RULES: RedactRule[] = [
  // PEM private key blocks
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  // OpenAI / Anthropic / Stripe style sk- keys (including sk-proj-, sk-ant-api03-, sk_live_)
  {
    re: /\bsk(?:[-_](?:proj|ant|live|test|svcacct))?[-_][A-Za-z0-9_-]{16,}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  // GitHub classic & fine-grained tokens
  {
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replace: '[REDACTED_GH_TOKEN]',
  },
  {
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: '[REDACTED_GH_TOKEN]',
  },
  // Slack tokens
  {
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: '[REDACTED_SLACK_TOKEN]',
  },
  // Google API keys
  {
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: '[REDACTED_GOOGLE_KEY]',
  },
  // AWS Access Key IDs
  {
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: '[REDACTED_AWS_KEY]',
  },
  // HuggingFace & npm tokens
  {
    re: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replace: '[REDACTED_HF_TOKEN]',
  },
  {
    re: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: '[REDACTED_NPM_TOKEN]',
  },
  // Bearer / Authorization tokens (JWTs or opaque tokens >= 16 chars)
  {
    re: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED_TOKEN]`,
  },
  // Basic auth header tokens
  {
    re: /(\bBasic\s+)([A-Za-z0-9+/=]{12,})/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED_TOKEN]`,
  },
  // Standalone JWT tokens (three base64url segments starting with eyJ)
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED_JWT]',
  },
  // Database / broker connection URIs with credentials (postgres://, redis://, mongodb+srv://, etc.)
  {
    re: /((?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|mysql|amqps?):\/\/(?:[^/\s:@]*:)?)(?:[^/\s@]+)(@)/gi,
    replace: (_m, head: string, at: string) => `${head}[REDACTED]${at}`,
  },
  // Basic auth credentials inside HTTP URLs (https://user:pass@host)
  {
    re: /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replace: (_m, head: string, _secret: string, at: string) => `${head}[REDACTED]${at}`,
  },
  // Inline env/config assignments like API_KEY=..., SECRET=..., PASSWORD=..., TOKEN=...
  {
    re: /(\b[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD)\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi,
    replace: (_m, head: string, _val: string, tail: string) => `${head}[REDACTED]${tail}`,
  },
];

/**
 * Redacts credentials and API tokens while preserving file paths, branch names,
 * commit SHAs, CLI commands, stack traces, and error messages.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const rule of SECRET_RULES) {
    if (typeof rule.replace === 'string') {
      out = out.replace(rule.re, rule.replace);
    } else {
      out = out.replace(rule.re, rule.replace);
    }
  }
  return out;
}
