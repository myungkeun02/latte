<div align="center">

<img src="./docs/assets/latte-corgi-icon.png" alt="Latte — Apple-Native Multi-AI Coding Studio" width="140" />

# Latte

### Apple-Native Multi-AI Coding Orchestration Studio

**Give one task to one session. Latte fans it out across different AI models, has a different vendor's model review the result blind, runs live Browser & iOS Simulator QA, and reports back to your Mac and iPhone.**

[![CI](https://github.com/myungkeun02/latte/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/myungkeun02/latte/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/myungkeun02/latte?style=flat-square&color=111111&label=macOS%20Download)](https://github.com/myungkeun02/latte/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![Apple Platforms](https://img.shields.io/badge/Apple-macOS%20%7C%20iPadOS%20%7C%20iOS%2026.1%2B-111111.svg?style=flat-square&logo=apple)](./apple)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Electron](https://img.shields.io/badge/UI-100%25%20Native%20SwiftUI-F05138.svg?style=flat-square&logo=swift&logoColor=white)](#-apple-native-experience)

**English · [한국어](./README.ko.md)**

[Features](#-why-latte) · [Cross-Review Harness](#-built-in-multi-model-cross-review-harness) · [Architecture](#%EF%B8%8F-architecture) · [Quick Start](#-quick-start) · [CLI Reference](#%EF%B8%8F-cli-reference) · [Contributing](./CONTRIBUTING.md)

</div>

---

## ✨ Why Latte?

AI coding workflows today shatter across half a dozen terminals, separate vendor CLIs, manual git worktrees, unreviewed agent diffs, and tethered desks. **Latte** brings everything into one native, zero-Electron Apple studio built around a simple premise:

> **One prompt in. Multi-model execution, cross-vendor verification, and visual QA out.**

| | What Latte Does Out of the Box |
|---|---|
| 🤖 **Built-In Multi-Model Harness** | On by default for root sessions. Splits multi-file work into parallel **git worktree subsessions** using the **AI CLIs installed on your Mac** (`Claude`, `Codex`, `Antigravity`, `OpenCode`, `Gemini`) and adds **blind cross-vendor review** (`Anthropic` ↔ `OpenAI` ↔ `Google` / `DeepSeek`), capped at 2 rounds before it asks you. |
| 📐 **Repo Judgment in `.latte/`** | `latte init` scaffolds three short principle docs and a gate config. Spec writers and reviewers get the same principles in their prompt, under a hard 8 KB cap. |
| ⚡ **Latte Control Tower** | A dedicated engineering chief-of-staff that monitors running sessions, open PRs, CI checks, and rate limits, answers inline on any Diff/PR/Session via `LatteAsk`, and supports on-device Apple Speech voice commands. |
| 🧪 **Autonomous Browser & iOS Simulator QA** | Built-in right-side **Live iOS Simulator** (`xcrun simctl`) and **Browser Preview + Design Mode** (`aside` CLI / Chromium QA) let agents boot simulators, capture screenshots, test live DOM/UI, and verify visually before declaring done. |
| 🗂️ **Familiar Session-First Workspace** | Clean developer sidebar with **Main-Session Working Rollup** (when subsessions work, the root session rises cleanly to the top; expand `>` to inspect nested worker trees), inline attached & generated image previews, built-in `FileViewer`, PTY terminal, and diff annotator. |
| 📱 **Mac + iPhone Anywhere (Cloud Relay or Tailscale)** | Choose between **Cloud Relay** (QR pairing without Tailscale via `services/relay-push`) or direct **Tailscale** (auto-detected Tailnet HTTPS/IP) right in Settings — with Dynamic Island Live Activities, lock-screen `DEV_PERM` / `DEV_ASK` approvals, and remote WebSocket PTY terminals. |
| 🔄 **Live Model Discovery & Safe CLI Updater** | Dynamically probes installed CLIs for their latest models and checks `claude`, `codex`, `opencode`, `gemini`, `agy`, and `aside`, updating all but `agy` (which updates through its own app) with allowlisted `execFile` calls, never `curl \| sh`. |

---

## 🧠 Built-In Multi-Model Cross-Review Harness

**Latte** ships its orchestration and review rules in the runtime ([`harness.ts`](./packages/core/src/dev-studio/harness.ts), [`orchestration.ts`](./packages/core/src/dev-studio/orchestration.ts)) and turns them **on by default** for root sessions that run a coordinator-capable model. The coordinator plans the work and adds the review tasks; the runtime then moves each review to a different vendor when one is available, hides the author and counts the rounds. One click in the composer turns this off per session.

```mermaid
flowchart TB
    Owner["You: one task"] --> Coord["Coordinator session"]
    Coord -->|"Question or 1-file fix"| Direct["Answer or fix directly"]
    Coord -->|"orchestrate_plan"| Spec
    Docs[".latte/ principle docs<br/>latte init, 8 KB total cap"] -.-> Spec
    Docs -.-> Review

    subgraph Runtime["orchestrate_plan run"]
        Spec["formalize (optional)<br/>read-only spec"] --> Impl["implement<br/>own git worktree"]
        Spec --> Perf["perf<br/>ABBA benchmark"]
        Impl --> Review["review: blind, cross-vendor<br/>SPEC_VERDICT + QUALITY_VERDICT"]
        Perf -->|"review required"| Review
    end

    Review -->|"BLOCK with repro"| Coord
    Coord -->|"worker_send: fixes"| Impl
    Review -->|"Unresolved after 2 rounds"| Ask["ask_owner: you decide"]
    Review -->|"PASS resets the round count"| Synth["Coordinator<br/>final tests, Browser / Simulator QA, report"]

    subgraph CoreApi["@ax-devstudio/core API (opt-in, you call it)"]
        Evidence["worker-result<br/>evidence cross-check"] --> Gates["shift-left-gates + pre-pr-gates"]
        Gates --> Lander["LanderQueue<br/>up to 3 exact-SHA PASS PRs"]
        Lander --> Merge["Squash-merge PR<br/>no direct push to main"]
        Compare["FanoutDesk.blindCompare<br/>Variant A / B"]
        Eval["skill-eval<br/>keep / cut / investigate"]
    end

    Synth -.-> Evidence
```

> The *orchestrate_plan run* works out of the box. Run Shift-Left gates with `latte check` or use the *core API* in your scripts and CI. `.latte/`, `latte init`, the new roles and blind review landed on `main` after `v0.2.0`, so [build from source](#option-b-build-from-source) to use them today.

### Repo judgment: `.latte/` and `latte init`

**Code, types, and tests enforce mechanics; `.latte/` holds only short, durable judgment.** `latte init` writes four files, and this repository uses the same ones:

| File | Holds |
|---|---|
| [`.latte/design-principles.md`](./.latte/design-principles.md) | Invariants, defaults, change size and review rules (up to 3 KB) |
| [`.latte/project-goals.md`](./.latte/project-goals.md) | Priority order, non-goals and what "done" means (up to 3 KB) |
| [`.latte/empirical-research.md`](./.latte/empirical-research.md) | How to verify claims, bugs and performance (up to 2 KB) |
| [`.latte/gates.json`](./.latte/gates.json) | Machine-checked rules for the Shift-Left gates |

The three docs are added to the prompt of each `formalize` and `review` task in an `orchestrate_plan` run. The loader caps them at 8 KB in total, refuses symlinks and paths outside the repo, and masks secrets before it clips. `latte init` keeps existing files unless you pass `--force`.

Run `latte check [dir]` to validate the principle caps and gate configuration and scan JS/TS sources. The directory defaults to the current directory. In Git repositories the scan includes tracked and non-ignored untracked sources. Use `--changed [baseRef]` to check tracked changes against a commit (default `HEAD`), including protected paths and secrets in added lines. Stage new files first. The command exits 0 on success and 1 on errors. With `--strict`, warnings also fail the check.

External preflight tools can store exceptions in `.latte/gates.json` under `preflight.waivers`. Each entry needs a rule name, a repo-relative path and a reason, such as `{"rule":"assets","path":"App/Icons","reason":"Generated at build time"}`. These entries leave Latte's built-in gates unchanged. The check never runs `verify.commands`.

### Worker roles

Each `orchestrate_plan` task has one role:

| Role | Contract |
|---|---|
| `formalize` | Read-only brief: turns a request into a spec, numbered acceptance criteria, non-goals and a test contract. |
| `implement` | The default. Makes the change, by default in its own git worktree, and reports what it verified. |
| `perf` | Measures first, compares versions interleaved in ABBA order, and reverts when there is no measurable gain. A plan is rejected if no reviewer from another vendor depends on the `perf` task. |
| `review` | Judges two independent axes: `SPEC_VERDICT` (does it meet the brief?) and `QUALITY_VERDICT` (bugs, security, tests). Failing either one blocks. |

### Blind cross-vendor review

- **Different vendor**: if a review task depends on work from its own model family, Latte moves it to another family when a suitable one is available. With only one vendor available, the coordinator is told to get an independent check or verify the work itself.
- **Blind by default** (`blindReview: true`): model and vendor names, session IDs, worktree paths and co-author trailers are stripped from the implementer's report. Titles and slugs lose their model names, and a branch name that contains one is withheld. The task brief keeps requirements that mention a model and loses only authorship, session IDs, worktree paths and commit trailers. File names and PR links stay, so this does not stop a reviewer who looks up the author.
- **Proven findings only**: reviewers are instructed to block only with a `repro:` and to list everything else as a non-blocking nit. This is a prompt contract: the runtime acts on the verdict and does not check the repro itself.
- **2-round cap** (`maxReviewRounds`, 1–10): within a coordinator session, rounds are counted per feature or PR, and a `PASS` resets the count. When the cap is reached without a `PASS`, further reviews are blocked and the coordinator is told to bring you the decision.

### Core API: gates, merge queue and evals

These modules are exported from [`@ax-devstudio/core`](./packages/core/src/index.ts):

| Module | What it does |
|---|---|
| [`worker-result.ts`](./packages/core/src/dev-studio/worker-result.ts) | Compares claimed `EVIDENCE:` commands with the tool calls that really finished: `verified`, `stale` (files were edited after the check) or `claimed` (nothing backs it). `assessCompletionPatch` flags an `empty_patch`: "done" with no edits and no diff. |
| [`pre-pr-gates.ts`](./packages/core/src/dev-studio/pre-pr-gates.ts) | Blocks on secrets in added lines, failed CI, a missing cross-vendor review and, when required, missing before/after UI evidence (or hands that one to you for approval). Flags protected paths for approval. |
| [`shift-left-gates.ts`](./packages/core/src/dev-studio/shift-left-gates.ts) | Runs the `.latte/gates.json` rules before a PR exists. For reproduce-first bug fixes, `verifyBugfixBaselineFailure` returns `ok` only if the test passes on `HEAD` and fails on the base. It fails closed on timeouts, errors and missing files. |
| [`lander.ts`](./packages/core/src/dev-studio/lander.ts) | `LanderQueue` is a single-writer merge queue (per repository, within one process). It takes only PRs whose review passed at the exact head SHA, squashes up to 3 onto a throwaway worktree with local hooks off for its own merge commits, runs your `verify`, and bisects a failing batch with `O(log N)` split depth. It lands PRs only through your `mergePr` squash callback and never pushes to `main`. |
| [`fanout.ts`](./packages/core/src/dev-studio/fanout.ts) | `FanoutDesk.blindCompare` shuffles and relabels fan-out results as `Variant A`, `Variant B`, and so on. Inside code lines it redacts only specific model IDs and the variants' own session, branch and path names, so ordinary identifiers such as `cursor` survive. The reveal map is returned separately. |
| [`skill-eval.ts`](./packages/core/src/dev-studio/skill-eval.ts) | Runs the same cases with and without a prompt rule, then recommends `keep`, `cut` (no lift, only extra prompt bytes) or `investigate`. |

### Also built in

- **Dynamic team recommendation**: [`model-catalog.ts`](./packages/core/src/dev-studio/model-catalog.ts) asks installed CLIs for their models where they support it and falls back to a curated list. [`harness.ts`](./packages/core/src/dev-studio/harness.ts) then recommends coordinator, UI, backend and review models across vendors.
- **3-strike circuit breaker & auto-wake**: a failing worker is tried up to 3 times, rate-limit waits don't count, and Latte wakes the main session once with one report when all tasks settle.
- **`ax` MCP server**: agents in normal (not plan or read-only) sessions get the same stdio tools across Claude, Codex, and ACP CLIs:
  - Orchestration: `orchestrate_plan`, `worker_status`, `worker_read`, `worker_send`, `propose_subsession`, `consult_agent`, `cleanup_children`, `wait_for_ci`
  - Visual & interactive QA: `browser_show`, `browser_qa` (`aside` / Chromium), `sim_status`, `sim_boot`, `sim_launch`, `sim_screenshot`, `sim_open_url`
  - Media: `generate_image`
  - Owner interaction: `report_status`, `ask_owner`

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
        Relay["*.relay.example.com Subdomain Router + Multiplexed Tunnel"]
        Push["Centralized APNs HTTP/2 Service (Alert + Live Activity)"]
    end

    subgraph Daemon["packages/daemon (Zero-Postgres Local Mac/Linux Daemon)"]
        Core["packages/core — Harness · Roles & Blind Review · .latte/ Principles · Gates & Lander API · AgentPool · Policy · Simulator · Browser QA"]
        Latte["packages/latte — Dev-Only Latte (node:sqlite + 18 Tools + Proactive)"]
        Updater["CLI Version Checker & Safe Allowlisted Updater + Live Model Catalog"]
        PTY["WebSocket PTY (/m/v1/app/dev/pty) + Local Preview Proxy"]
    end

    Apple <-->|"HTTPS / SSE / WSS PTY\n(Localhost, Tailscale, or Cloud Relay)"| Relay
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
| [`packages/core`](./packages/core) | `@ax-devstudio/core` | DevStudio engine with no external database: live model catalog, cross-review harness (`harness.ts`, `orchestration.ts`, `blind-review.ts`, `worker-result.ts`), `.latte/` loader and scaffolder (`latte-principles.ts`, `latte-init.ts`), gates (`pre-pr-gates.ts`, `shift-left-gates.ts`), merge queue (`lander.ts`), `skill-eval.ts`, keep-alive `AgentPool`, Auto-Mode safety policy, `CollabRunner`, `FanoutDesk`, `simulator.ts` (`simctl`), `browser-qa.ts` (`aside`/Chromium), `DevHub`, and stdio `ax` MCP server. |
| [`packages/latte`](./packages/latte) | `@ax-devstudio/latte` | Zero-Postgres Dev-Only Control Tower (`node:sqlite`, Act-First planner, 18 built-in tools, proactive briefings, inline `LatteAsk`, HTTP/SSE API). |
| [`packages/daemon`](./packages/daemon) | `@ax-devstudio/daemon` | Standalone HTTP/SSE/PTY daemon, QR pairing, Relay tunnel client, Push/Live Activity monitor, safe CLI updater, and the CLI, installed under two names for the same binary: `latte` and `ax-devstudio`. |
| [`services/relay-push`](./services/relay-push) | `@ax-devstudio/relay-push` | Privacy-by-design Cloud Relay (per-machine subdomain isolation, zero-buffered SSE, lockout guard) + APNs HTTP/2 Push server (`Dockerfile`, `docker-compose.yml`, `Caddyfile.example`, `fly.toml.example`). |
| [`.latte`](./.latte) | n/a | This repository's own principle docs and gate config, in the format `latte init` writes. |
| [`apple`](./apple) | `Latte` (`AXDevStudio`) + `StudioCore` | Native SwiftUI macOS / iPadOS / iOS / Widgets apps (XcodeGen + Swift Package). |

---

## ⚖️ How Latte Compares

| | **Latte** | **[Orca](https://github.com/stablyai/orca)** |
|---|---|---|
| **App Stack** | **Native SwiftUI, no Electron** (macOS / iPadOS / iOS 26.1+, Liquid Glass, Dynamic Island, Widgets) | Electron desktop app for macOS, Windows and Linux, plus iOS and Android apps |
| **Default Workflow** | **Auto-orchestration on by default**: give one task, and it is split across model families, by default in git worktrees | One agent splits the work and starts worker agents in their own workspaces |
| **Repo Judgment** | **`.latte/` + `latte init`**: three principle docs shared by spec writers and reviewers, 8 KB cap | Bots keep `SOUL.md` and `MEMORY.md` in plain Markdown |
| **Review** | **Blind cross-vendor review**, two verdict axes, reviewers told to block only with a repro, 2-round cap, then you decide | Annotate diff lines and send feedback back to an agent |
| **Gates & Merging** | **Shift-Left gates and the `Lander` merge queue**, as a core API you wire in | Sends failing checks and PR comments back to an agent to fix |
| **Visual QA** | Live iOS Simulator + Browser / Design Mode with agent MCP tools (`sim_*`, `browser_qa`) | iOS Simulator / Android emulator + browser Design Mode |
| **Remote Companion** | Self-hostable Cloud Relay or Tailscale, native iOS app with lock-screen approvals & Dynamic Island | Remote server, SSH hosts and cloud VMs, with iOS and Android apps |

<sub>The Orca column summarizes its public README as of December 2026. Both projects move fast, so check theirs for the current list.</sub>

---

## 🚀 Quick Start

### Option A: One-Line macOS Install (Apple Silicon · No Xcode Required)

Requires **macOS 26.1+** and **Node.js 22.13+** (`brew install node`):

```bash
curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
```

The installer verifies the release archive's SHA-256 checksum (`shasum -a 256 -c`), installs to `/Applications` (falling back to `~/Applications` if non-writable), and supports pinning a tag via `LATTE_VERSION=v0.2.0`. Or download `Latte-v0.2.0-macOS-arm64.zip` (or `.dmg`) directly from [GitHub Releases](https://github.com/myungkeun02/latte/releases/latest) and drag `Latte.app` into `/Applications`.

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
pnpm build       # first: other packages read @ax-devstudio/core types from its dist/
pnpm typecheck
pnpm test
```

### 2. Build & Install the Native macOS App

```bash
# Builds Release Latte.app and installs it to /Applications.
# Keep the checkout: this build's daemon launcher runs packages/daemon/dist from it.
apple/scripts/mac-install.sh
open /Applications/Latte.app
```

On first launch, **Latte** automatically starts the local daemon, connects over `127.0.0.1`, discovers your installed AI CLIs and latest models, and greets you with a single-screen onboarding sheet.

### 3. Pair Your iPhone / iPad (Optional)

By default the daemon listens only on `127.0.0.1`, so a phone needs one of these two connections. Pick one in Settings, then click the QR icon (`⇧⌘P`) in the sidebar footer and scan it from the iOS app.

- **Tailscale**: Expose the daemon to your tailnet with `tailscale serve --bg http://127.0.0.1:47620`.
- **Self-hosted Cloud Relay**: Deploy the relay with Docker Compose + Caddy or Fly.io as described in [`services/relay-push/README.md`](./services/relay-push/README.md), then connect your Mac:

```bash
# 1. Register your Mac (stores credentials in ~/.ax-devstudio/relay.json with mode 0600)
node packages/daemon/dist/cli.js relay register --relay https://relay.example.com --token "$AX_RELAY_REG_TOKEN"

# 2. Serve connected to the relay (stop the daemon the app started first: same port)
node packages/daemon/dist/cli.js serve --relay https://relay.example.com
```

To work on the relay itself, `pnpm dev:relay` runs it locally on port `8787`.

---

## 🛠️ CLI Reference

`@ax-devstudio/daemon` provides one CLI under two names, `latte` and `ax-devstudio`. From a source checkout, build it and add an alias:

```bash
pnpm build
alias latte="node $PWD/packages/daemon/dist/cli.js"
```

```bash
# Scaffold .latte/ (three principle docs + gates.json) in a repo; existing files are kept
latte init path/to/repo          # options: --name <projectName>, --force, --json

# Check the repository or report only changes against a base commit
latte check path/to/repo
latte check --changed origin/main --strict --json

# Inspect installed AI CLIs, logins, versions and local sessions
latte doctor                     # options: --json, --no-scan

# Start the local daemon (HTTP + SSE + Dev-Latte + PTY + Simulator/Browser QA)
latte serve                      # options: --port, --host, --relay <url>

# Generate a QR code and 6-digit code to pair an iPhone / iPad / Mac through your relay
latte pair --relay https://relay.example.com

# Check installed vs. latest versions of claude, codex, opencode, gemini, aside (agy: installed only)
latte cli status

# Safely update one CLI, or every outdated CLI that supports it, and refresh the model catalog
latte cli update codex
latte cli update all
```

`latte relay register` registers this machine with a Cloud Relay, and `latte devnode serve` runs a headless remote node. Add `--help` to any command for all options.

The macOS app bundles the same CLI at `/Applications/Latte.app/Contents/Resources/bin/ax-devstudio`. The `v0.2.0` build predates `init`, so use a source checkout for that command.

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
