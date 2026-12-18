# Security Policy

## Reporting a Vulnerability

Latte runs locally with access to your coding workspaces and official AI CLIs, so we take security seriously.

If you discover a security vulnerability (such as path traversal, shell injection, token/secret exposure, or Relay authentication bypass):

1. **Please do NOT open a public GitHub issue** with exploit details.
2. Report it privately using GitHub Security Advisories (`Security` → `Report a vulnerability` on `myungkeun02/latte`).
3. Include reproduction steps, affected file/endpoint, and impact assessment.

## Security Design Principles

- **No `--dangerously-*` CLI bypasses**: All official CLIs run behind one unified Auto-Mode safety policy engine.
- **No `curl | sh` or shell-interpolated updaters**: CLI updates, `xcrun simctl`, `tailscale`, and Chromium QA invocations strictly use allowlisted `execFile` arguments.
- **Realpath workspace containment**: File reads and attachment serving enforce canonical `realpath` bounds and block executable/secret paths.
- **Privacy-by-design Cloud Relay**: `services/relay-push` never logs request/response bodies, `Authorization` headers, cookies, or push tokens.
