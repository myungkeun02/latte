# AX DevStudio

> **Open-source, Apple-native Multi-AI Coding Orchestration Studio** — orchestrate Claude Code, OpenAI Codex, Antigravity (`agy`), OpenCode, Gemini CLI, DeepSeek, and Kimi across your Mac(s) and iPhone with a Dev-Only Control Tower (**Latte**), Zero-Postgres local daemon, and self-hostable Cloud Relay & APNs Push server.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org)
[![Apple Platforms](https://img.shields.io/badge/Apple-macOS%20%7C%20iPadOS%20%7C%20iOS%2026.1%2B-black.svg)](#apple-native-app)

---

## Why AX DevStudio?

Modern AI-assisted engineering quickly fragments across terminal windows, multiple AI vendors, git worktrees, and machines. **AX DevStudio** unifies them into one fast, native, zero-Electron workflow:

- **True Cross-Vendor Collaboration**: Invoke Claude Code, Codex, Antigravity (`agy`), OpenCode, DeepSeek, and Kimi in the same session (`@mentions`, `each` / `relay` modes, cross-family `discuss` / `build` / `ship` pipelines with mandatory cross-vendor review, and in-turn `consult_agent` second opinions).
- **Keep-Alive Official CLI Pool + Unified Auto-Mode Safety**: Keeps official CLI binaries warm (`claude stream-json`, `codex app-server`, `acp`) with zero `--dangerously-*` bypasses. One shared permission policy engine auto-approves safe in-workspace work and escalates destructive/external/secret operations to owner approval cards.
- **Dev-Only Control Tower ("Latte")**: A dedicated engineering chief-of-staff that monitors sessions, PRs, CI checks, and rate limits; speaks in exact file paths and error logs; supports on-device Apple Speech voice control; and attaches inline via `LatteAsk` on any Diff, PR, Session, or Attention item.
- **Orca-Parity Review & Orchestration Harness**:
  - Coordinator → Worker **Task DAG orchestration** (up to 12 tasks, 3-strike circuit breaker, 11 stdio MCP tools)
  - Parallel **Worktree Fan-out Compare** with hunk-level cherry-picking and protected-branch merge guards
  - **Inline Diff Annotator** & Git Commit / Hook-Fix / Push / PR / CI-Fix loop
  - **Resizable Split Workspace** (Chat, Diff, Browser Preview + **Design Mode** DOM/React Fiber grabber, Embedded PTY Terminal, PRs, GitHub/Linear Issues)
  - Unified **"Needs You" Attention Queue** + 5h/7d **Subscription Rate-Limit & Burn-Rate Monitor** with auto-continue & fallback
- **Mac + iPhone Anywhere (Zero Tailscale Required)**: Pair your iPhone in 10 seconds by scanning a QR code using the lightweight, self-hostable **Cloud Relay + Centralized APNs Push Server** — complete with Dynamic Island Live Activities, lock-screen `DEV_PERM`/`DEV_ASK` approvals, subdomain-isolated `WKWebView` previews, and WebSocket PTY terminals.

---

## Architecture

```mermaid
flowchart TB
    subgraph Apple["Apple Native Apps (SwiftUI · macOS / iPadOS / iOS 26.1+)"]
        App["Latte Control Tower · Dev Studio · Attention Inbox · Fleet & Usage"]
        Tools["Diff Annotator · Fan-out Compare · Browser Design Mode · SwiftTerm PTY"]
    end

    subgraph Cloud["services/relay-push (Self-Hostable Cloud Relay & APNs Push)"]
        Relay["*.relay.<domain> Subdomain Router + Multiplexed Tunnel"]
        Push["Centralized APNs HTTP/2 Service (Alert + Live Activity)"]
    end

    subgraph Daemon["packages/daemon (Zero-Postgres Local Mac/Linux Daemon)"]
        Core["packages/core — DevHub · AgentPool · Policy · Orchestration · Worktrees"]
        Latte["packages/latte — Dev-Only Latte (node:sqlite + 14 Dev Tools + Proactive)"]
        PTY["WebSocket PTY (/m/v1/app/dev/pty) + Local Preview Proxy"]
    end

    Apple <-->|"HTTPS / SSE / WSS PTY\n(LAN Direct or Cloud Relay)"| Relay
    Relay <==>|"Outbound Persistent TLS Tunnel"| Daemon
    Daemon -->|"POST /v1/push/send"| Push
    Push -->|"APNs Alert & Dynamic Island"| Apple
    Daemon <--> Core
    Daemon <--> Latte
    Daemon <--> PTY
```

---

## Monorepo Layout

| Path | Package | Description |
|---|---|---|
| `packages/core` | `@ax-devstudio/core` | Zero-DB multi-AI DevStudio engine (session scanner, keep-alive `AgentPool`, Auto-Mode policy, `CollabRunner`, `OrchestrationDesk`, `FanoutDesk`, `PrFeedbackWatcher`, `CiWakeWatcher`, `DevHub`, `devnode`). |
| `packages/latte` | `@ax-devstudio/latte` | Zero-Postgres Dev-Only Latte Control Tower (`node:sqlite`, Act-First planner, 14 dev tools, proactive `planFlush`, inline `LatteAsk` HTTP/SSE). |
| `packages/daemon` | `@ax-devstudio/daemon` | Standalone HTTP/SSE/PTY daemon, pairing & QR generator, Relay tunnel client, Push/LiveActivity monitor, and `ax-devstudio` CLI. |
| `services/relay-push` | `@ax-devstudio/relay-push` | Lightweight, privacy-by-design Cloud Relay (subdomain routing preserving `WKWebView` `ax_web` cookies, zero-buffered SSE, 423 lockout) + APNs HTTP/2 Push server (`Dockerfile` + `fly.toml.example`). |
| `apple` | `AXDevStudio` + `StudioCore` | Native SwiftUI macOS / iPadOS / iOS / Widgets apps (XcodeGen + Swift Package). |

---

## Quick Start

### Prerequisites
- **Node.js 22+** (Node 24 recommended for built-in `node:sqlite`) and **pnpm**
- At least one supported coding CLI installed (`claude`, `codex`, `agy`, `opencode`, `gemini`) or an OpenAI-compatible API key
- For Apple native apps: **macOS 26.1+ / Xcode 27+** and [`xcodegen`](https://github.com/yonaskolb/XcodeGen)

### 1. Install, Build & Test the Backend Workspace

```bash
pnpm install
pnpm build
pnpm test
```

### 2. Check Your Local AI Environment

```bash
node packages/daemon/dist/cli.js doctor
```

### 3. Start the Local Daemon & Generate a Pairing QR Code

```bash
# Terminal 1: Start the local daemon (HTTP + SSE + Dev-Latte + PTY)
node packages/daemon/dist/cli.js serve

# Terminal 2: Generate a 6-digit pairing QR code for iPhone / iPad / Mac
node packages/daemon/dist/cli.js pair
```

### 4. (Optional) Self-Host the Cloud Relay & APNs Push Server

See [`services/relay-push/README.md`](./services/relay-push/README.md) for local testing, Docker, and Fly.io one-command deployment:

```bash
pnpm --filter @ax-devstudio/relay-push dev
```

Then register your Mac and connect your daemon to your relay:

```bash
# 1. Register your machine with the Cloud Relay (saves ~/.ax-devstudio/relay.json with mode 0600)
node packages/daemon/dist/cli.js relay register --relay https://relay.example.com --token "$AX_RELAY_REG_TOKEN"

# 2. Start the daemon connected to the relay (auto-registers if open registration is enabled)
node packages/daemon/dist/cli.js serve --relay https://relay.example.com
```

### 5. Build the Apple Native App (macOS / iPadOS / iOS)

```bash
cd apple
swift test --package-path Packages/StudioCore
xcodegen generate
open AXDevStudio.xcodeproj
```

---

## Security & Privacy

- **Zero-telemetry local-first execution**: Your source code, transcripts, and CLI credentials stay on your own machine (`~/.ax-devstudio/`).
- **No credential exfiltration**: Official CLI binaries are executed directly using your existing login; API keys and tokens are automatically masked from prompts, logs, and instructions views.
- **Privacy-by-design Relay**: `services/relay-push` never logs request/response bodies, `Authorization` headers, cookies, or push tokens, and isolates `WKWebView` origins per machine via subdomains.

---

## Contributing

Contributions, bug reports, and new ACP CLI provider adapters are warmly welcome! See [`CONTRIBUTING.md`](./CONTRIBUTING.md) to get started.

## License

[MIT](./LICENSE)
