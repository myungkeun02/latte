<div align="center">

<img src="./docs/assets/latte-corgi-icon.png" alt="Latte — Apple-Native Multi-AI Coding Studio" width="140" />

# Latte

### Apple-Native Multi-AI Coding Orchestration Studio

**Give one task to one session — Latte automatically fans out across different AI models, enforces cross-vendor code review, runs live Browser & iOS Simulator QA, and reports back to your Mac and iPhone.**

[![CI](https://github.com/myungkeun02/latte/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/myungkeun02/latte/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/myungkeun02/latte?style=flat-square&color=111111&label=macOS%20Download)](https://github.com/myungkeun02/latte/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Apple Platforms](https://img.shields.io/badge/Apple-macOS%20%7C%20iPadOS%20%7C%20iOS%2026.1%2B-111111.svg?style=flat-square&logo=apple)](./apple)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Electron](https://img.shields.io/badge/UI-100%25%20Native%20SwiftUI-F05138.svg?style=flat-square&logo=swift&logoColor=white)](#apple-native-experience)

**English · [한국어](./README.ko.md)**

[Features](#-key-features) · [Auto-Orchestration Harness](#-built-in-multi-model-cross-review-harness) · [Architecture](#-architecture) · [Quick Start](#-quick-start) · [CLI Reference](#-cli-reference) · [Contributing](./CONTRIBUTING.md)

</div>

---

## ✨ Why Latte?

AI coding workflows today shatter across half a dozen terminals, separate vendor CLIs, manual git worktrees, unreviewed agent diffs, and tethered desks. **Latte** brings everything into one native, zero-Electron Apple studio built around a simple premise:

> **One prompt in. Multi-model execution, cross-vendor verification, and visual QA out.**

| | What Latte Does Out of the Box |
|---|---|
| 🤖 **Built-In Multi-Model Harness** | Enabled by default on every root session. Automatically splits multi-file work into parallel **git worktree subsessions** using the best **live-detected models** installed on your Mac (`Claude`, `Codex`, `Antigravity`, `OpenCode`, `Gemini`) and attaches mandatory **cross-family review** (`Anthropic` ↔ `OpenAI` ↔ `Google` / `DeepSeek`). |
| ⚡ **Latte Control Tower** | A dedicated engineering chief-of-staff that monitors running sessions, open PRs, CI checks, and rate limits, answers inline on any Diff/PR/Session via `LatteAsk`, and supports on-device Apple Speech voice commands. |
| 🧪 **Autonomous Browser & iOS Simulator QA** | Built-in right-side **Live iOS Simulator** (`xcrun simctl`) and **Browser Preview + Design Mode** (`aside` CLI / Chromium QA) let agents boot simulators, capture screenshots, test live DOM/UI, and verify visually before declaring done. |
| 🗂️ **Familiar Session-First Workspace** | Clean developer sidebar with **Main-Session Working Rollup** (when subsessions work, the root session rises cleanly to the top; expand `>` to inspect nested worker trees), inline attached & generated image previews, built-in `FileViewer`, PTY terminal, and diff annotator. |
| 📱 **Mac + iPhone Anywhere (Cloud Relay or Tailscale)** | Choose between **Cloud Relay** (zero-Tailscale 10-second QR pairing via `services/relay-push`) or direct **Tailscale** (auto-detected Tailnet HTTPS/IP) right in Settings — with Dynamic Island Live Activities, lock-screen `DEV_PERM` / `DEV_ASK` approvals, and remote WebSocket PTY terminals. |
| 🔄 **Live Model Discovery & Safe CLI Updater** | Dynamically probes installed CLIs for their latest models and checks/updates `claude`, `codex`, `opencode`, `gemini`, `agy`, and `aside` safely (allowlisted `execFile` only — never `curl \| sh`). |

---

## 🧠 Built-In Multi-Model Cross-Review Harness

Unlike tools that leave orchestration up to manual prompts, **Latte** ships with an **Auto-Orchestrate & Cross-Vendor Review Harness** built directly into the runtime (`packages/core/src/dev-studio/harness.ts`) and turned **ON by default** (toggleable per session with one click in the composer):

```mermaid
flowchart LR
    Owner["You: One Task"] --> Coord["Main Coordinator Session"]
    Coord -->|"Simple question / 1-file fix"| Direct["Answer or Fix Directly"]
    Coord -->|"Feature / Refactor (orchestrate_plan)"| W1["Worker 1 (Worktree)\ne.g. Claude Opus · UI"]
    Coord -->|"Parallel Task"| W2["Worker 2 (Worktree)\ne.g. Codex / OpenCode · Backend"]
    W1 --> R1["Cross-Family Reviewer\n(Different Vendor Required)"]
    W2 --> R2["Cross-Family Reviewer\n(Different Vendor Required)"]
    R1 -->|"Findings → worker_send"| W1
    R2 -->|"Findings → worker_send"| W2
    R1 -->|"PASS + Browser / Simulator QA"| Synth["Main Session\nFinal Verification & Report"]
    R2 -->|"PASS + Full Tests"| Synth
```

- **Dynamic Team Recommendation**: Inspects the actual CLIs installed on your machine via `model-catalog.ts` and assigns complementary flagship models across distinct model families — no stale hardcoded model lists.
- **Strict Cross-Vendor Verification**: Reviewers are always selected from a **different model family** than the implementer (`collab.ts` enforces this at code level; `harness.ts` encodes it into every orchestration DAG).
- **3-Strike Circuit Breaker & Auto-Wake**: Worker tasks retry up to 3 times without tripping on rate-limit holds; when all workers settle, Latte wakes the main session once with an aggregated report.
- **Built-In Visual QA Tools (`ax` MCP Server)**: Every agent receives standardized stdio MCP tools across Claude, Codex, and ACP CLIs:
  - Orchestration: `orchestrate_plan`, `worker_status`, `worker_read`, `worker_send`, `propose_subsession`, `consult_agent`, `cleanup_children`, `wait_for_ci`
  - Visual & Interactive QA: `browser_show`, `browser_qa` (`aside` / Chromium), `sim_status`, `sim_boot`, `sim_screenshot`, `sim_open_url`
  - Owner Interaction: `report_status`, `ask_owner`

---

## 🍎 Apple-Native Experience

Built 100% in **SwiftUI** for **macOS, iPadOS, and iOS 26.1+ (Liquid Glass)** — fast startup, low memory footprint, native gestures, keyboard shortcuts, and Widgets:

- **Unified Session-First Sidebar**: `+ 새 세션`, **Latte** control-tower shortcut, attention badge, `작업 중` main-session rollup (`>` expandable subsession trees), session search, compact token/rate-limit footer, and 1-click Settings / CLI Updates / iPhone QR.
- **Resizable Split Workspace**: Pair your session chat side-by-side with **Diff Annotator**, **Browser Preview + Design Mode** (DOM/React Fiber inspector), **Live iOS Simulator Pane**, **Embedded SwiftTerm PTY Terminal**, **PRs**, and **GitHub/Linear Issues**.
- **Inline Attachments, Generated Media & Built-In File Viewer**: Both user-attached and agent-generated images render inline as tappable rounded thumbnails opening the built-in `ImageGalleryViewer`; attached files and workspace paths open directly in `FileViewer` (code, PDF, media, QuickLook).
- **Clean Token & Subscription Rate-Limit Monitor**: Track 5-hour / 7-day windows, burn rate, and per-session token usage across Claude, Codex, OpenCode, and Antigravity with automatic rate-limit wait & fallback.

---

## 🏗️ Architecture

```mermaid
flowchart TB
    subgraph Apple["Apple Native Apps (SwiftUI · macOS / iPadOS / iOS 26.1+)"]
        Shell["Session-First Sidebar · Latte Control Tower · Usage & CLI Updates"]
        Workspace["Dev Session · Diff Annotator · Browser Preview · Live iOS Simulator · PTY"]
    end

    subgraph Cloud["services/relay-push (Optional Self-Hostable Relay & APNs Push)"]
        Relay["*.relay.<domain> Subdomain Router + Multiplexed Tunnel"]
        Push["Centralized APNs HTTP/2 Service (Alert + Live Activity)"]
    end

    subgraph Daemon["packages/daemon (Zero-Postgres Local Mac/Linux Daemon)"]
        Core["packages/core — Harness · AgentPool · Policy · Orchestration · Simulator · Browser QA"]
        Latte["packages/latte — Dev-Only Latte (node:sqlite + 14 Dev Tools + Proactive)"]
        Updater["CLI Version Checker & Safe Allowlisted Updater + Live Model Catalog"]
        PTY["WebSocket PTY (/m/v1/app/dev/pty) + Local Preview Proxy"]
    end

    Apple <-->|"HTTPS / SSE / WSS PTY\n(Localhost, LAN, or Cloud Relay)"| Relay
    Relay <==>|"Outbound Persistent TLS Tunnel"| Daemon
    Daemon -->|"POST /v1/push/send"| Push
    Push -->|"APNs Alert & Dynamic Island"| Apple
    Daemon <--> Core
    Daemon <--> Latte
    Daemon <--> Updater
    Daemon <--> PTY
```

### Monorepo Layout

| Path | Package | Responsibility |
|---|---|---|
| [`packages/core`](./packages/core) | `@ax-devstudio/core` | Zero-DB DevStudio engine: live model catalog, multi-model cross-review harness, keep-alive `AgentPool`, Auto-Mode safety policy, `CollabRunner`, `OrchestrationDesk`, `FanoutDesk`, `simulator.ts` (`simctl`), `browser-qa.ts` (`aside`/Chromium), `DevHub`, and stdio `ax` MCP server. |
| [`packages/latte`](./packages/latte) | `@ax-devstudio/latte` | Zero-Postgres Dev-Only Control Tower (`node:sqlite`, Act-First planner, 14 dev tools, proactive briefings, inline `LatteAsk` HTTP/SSE). |
| [`packages/daemon`](./packages/daemon) | `@ax-devstudio/daemon` | Standalone HTTP/SSE/PTY daemon, QR pairing, Relay tunnel client, Push/Live Activity monitor, safe CLI auto-updater, and `ax-devstudio` CLI. |
| [`services/relay-push`](./services/relay-push) | `@ax-devstudio/relay-push` | Privacy-by-design Cloud Relay (per-machine subdomain isolation, zero-buffered SSE, lockout guard) + APNs HTTP/2 Push server (`Dockerfile`, `docker-compose.yml`, `Caddyfile.example`, `fly.toml.example`). |
| [`apple`](./apple) | `Latte` (`AXDevStudio`) + `StudioCore` | Native SwiftUI macOS / iPadOS / iOS / Widgets apps (XcodeGen + Swift Package). |

---

## ⚖️ How Latte Compares

| | **Latte** | **Orca / Electron Agent IDEs** |
|---|---|---|
| **App Stack** | **100% Native SwiftUI** (macOS / iPadOS / iOS 26.1+, Liquid Glass, Dynamic Island, Widgets) | Electron + React + xterm.js (cross-platform Mac/Win/Linux) |
| **Default Workflow** | **Built-in Auto-Orchestrate + Cross-Vendor Review Harness (ON by default)** — give 1 task, auto-delegates across model families & cross-reviews | Manual multi-terminal / worktree orchestration |
| **Visual QA** | **Right-Side Live iOS Simulator + Browser/Design Mode** with agent MCP tools (`sim_*`, `browser_qa`) | PR / CI status monitoring |
| **Remote Companion** | **Dual Mode (Cloud Relay OR Tailscale)** + native iOS app with lock-screen approvals & Dynamic Island | Web/Expo companion |
| **Operations** | Built-in **Dev Control Tower**, 5h/7d rate-limit monitor + auto-fallback, & **safe CLI auto-updater** | Basic status tracking |

---

## 🚀 Quick Start

### Option A: One-Line macOS Install (Apple Silicon · No Xcode Required)

Requires **macOS 26.1+** and **Node.js 22.13+** (`brew install node`):

```bash
curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
```

The installer verifies the release archive's SHA-256 checksum (`shasum -a 256 -c`), installs to `/Applications` (falling back to `~/Applications` if non-writable), and supports pinning a tag via `LATTE_VERSION=v0.1.0`. Or download `Latte-v0.1.0-macOS-arm64.zip` (or `.dmg`) directly from [GitHub Releases](https://github.com/myungkeun02/latte/releases/latest) and drag `Latte.app` into `/Applications`.

### Option B: Build from Source

### Prerequisites
- **Node.js 22.13+** (Node 24 LTS recommended for unflagged `node:sqlite`) and **pnpm**
- One or more official coding CLIs installed (`claude`, `codex`, `agy`, `opencode`, `gemini`, optionally `aside`)
- For Apple native apps: **macOS 26.1+ / Xcode 26+** and [`xcodegen`](https://github.com/yonaskolb/XcodeGen)

### 1. Clone, Build & Test the Backend

```bash
git clone https://github.com/myungkeun02/latte.git
cd latte
pnpm install
pnpm build
pnpm test
```

### 2. Build & Install the Native macOS App

```bash
# Builds Release Latte.app with bundled local daemon launcher and installs to /Applications
apple/scripts/mac-install.sh
open /Applications/Latte.app
```

On first launch, **Latte** automatically starts the bundled local daemon, connects over `127.0.0.1`, discovers your installed AI CLIs and latest models, and greets you with a single-screen onboarding sheet.

### 3. Pair Your iPhone / iPad (Optional)

- **Same Wi-Fi / LAN**: Click the QR icon (`⇧⌘P`) in the sidebar footer and scan from the iOS app.
- **Anywhere via Self-Hosted Cloud Relay**: See [`services/relay-push/README.md`](./services/relay-push/README.md) for 1-command Docker Compose + Caddy / Fly.io deployment:

```bash
# 1. Start or deploy the relay
pnpm --filter @ax-devstudio/relay-push dev

# 2. Register your Mac (stores credentials in ~/.ax-devstudio/relay.json with mode 0600)
node packages/daemon/dist/cli.js relay register --relay https://relay.example.com --token "$AX_RELAY_REG_TOKEN"

# 3. Serve connected to the relay
node packages/daemon/dist/cli.js serve --relay https://relay.example.com
```

---

## 🛠️ CLI Reference

```bash
# Inspect installed AI CLIs, versions, Node runtime, and workspace health
node packages/daemon/dist/cli.js doctor

# Scaffold .latte/ in a repo: principles agents share + pre-PR gate config (--name, --force, --json)
node packages/daemon/dist/cli.js init path/to/repo

# Start the local daemon (HTTP + SSE + Dev-Latte + PTY + Simulator/Browser QA)
node packages/daemon/dist/cli.js serve

# Generate a 6-digit QR pairing code for iPhone / iPad / Mac
node packages/daemon/dist/cli.js pair

# Check installed vs. latest versions of claude, codex, opencode, gemini, agy, aside
node packages/daemon/dist/cli.js cli status

# Safely update one CLI or all outdated CLIs (and immediately refresh model catalog)
node packages/daemon/dist/cli.js cli update all
```

---

## 🔒 Security & Privacy

- **Local-first, zero telemetry**: Source code, session transcripts, and credentials remain on your machine (`~/.ax-devstudio/`).
- **No `--dangerously-*` bypasses**: Official CLIs run warm under one shared permission policy engine that auto-allows safe in-workspace actions and escalates destructive, secret, or external operations to interactive approval cards.
- **No `curl | sh` updaters**: Every CLI update, Simulator call (`xcrun simctl`), and Browser QA invocation uses strictly allowlisted `execFile` arguments without shell interpolation.
- **Automatic secret masking**: API keys, bearer tokens, private keys, and URL credentials are scrubbed from logs, transcripts, and instruction views.
- **Privacy-by-design Relay**: `services/relay-push` never logs request/response bodies, `Authorization` headers, cookies, or push tokens.

---

## 🤝 Contributing

Contributions, bug reports, UI polish, and new ACP/CLI provider adapters are warmly welcome! Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a pull request.

## 📄 License

Released under the [MIT License](./LICENSE).
