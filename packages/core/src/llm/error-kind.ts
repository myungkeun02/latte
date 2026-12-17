export type LlmErrorKind =
  | 'login_expired' | 'quota' | 'timeout' | 'network' | 'no_output' | 'invalid_output'
  | 'spawn_missing' | 'sensitivity_blocked' | 'routing_blocked' | 'http_5xx' | 'other';

const TABLE: readonly (readonly [LlmErrorKind, RegExp])[] = [
  ['login_expired', /로그인 만료|login expired|not logged in|please sign in|unauthori[sz]ed|401|invalid api key|authentication|failed to authenticate|OAuth session expired/i],
  ['quota', /usage limit|rate.?limit|quota|한도|429|exceeded|budget exhausted/i],
  ['timeout', /timeout|timed out|ETIMEDOUT/i],
  ['timeout', /SIGTERM|exit 143|process_killed/i],
  ['network', /ENOTFOUND|ECONNRESET|ECONNREFUSED|getaddrinfo|can't reach|Reconnecting|routing discovery failed|fetch failed/i],
  ['spawn_missing', /spawn \S+ ENOENT|ENOENT/i],
  ['sensitivity_blocked', /sensitivity_blocked/i],
  ['routing_blocked', /all .*blocked|vendor budget cap|policy\/price missing/i],
  ['http_5xx', /HTTP 5\d\d|\b50[234]\b/],
  ['no_output', /wrote no output|empty output|empty response/i],
  ['invalid_output', /not JSON|invalid structured output|invalid JSON response|schema/i],
];

export function llmErrorKind(error: string | null | undefined): LlmErrorKind | null {
  if (error == null) return null;
  for (const [kind, re] of TABLE) if (re.test(error)) return kind;
  return 'other';
}
