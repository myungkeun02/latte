# Changelog

All notable changes to **Latte** are documented in this file.

## [Unreleased]

- **`latte init [dir]`**: Scaffolds `.latte/` (design principles, project goals, research rules, `gates.json`) in any repository. Existing files are kept unless `--force` is given.
- **Harness core**: `@ax-devstudio/core` exports `.latte/` principle loading, worker and reviewer result contracts with evidence checks, and deterministic pre-PR gates (secrets, protected paths, static rules, bugfix baseline proof).
- **Host telemetry**: The daemon reports its Mac's live CPU load and available memory, and the host strip's status dot turns orange or red under resource pressure even where the numbers do not fit.
- **Accessibility**: Host chips read out the host's status and CPU/RAM pressure instead of relying on the dot color. A host reported as offline never counts as under pressure.
- **Security**: On a shared Cloud Relay, authenticated requests (API, live streams, terminal, simulator screenshots) never follow a redirect out of the paired `/r/<machine>` path, including percent-encoded traversal. File downloads refuse HTTPS to HTTP downgrades and non-HTTP(S) redirects, and drop `CF-Access-Jwt-Assertion` with the other credentials when they leave the server.
- **Web preview**: Client-side routes (React, Next, Vite) update Back/Forward, the address bar and Reload. Public addresses typed without a scheme open over HTTPS. `localhost` links, redirects and form posts inside a proxied preview go through the hub, and the error and blank-page notices can be closed.
- **Fix**: The daemon removes temp files left by interrupted state writes, and the session search index waits for a locked database instead of failing.
- **Fix**: The daemon CLI now also runs when it is started through a symlinked bin (`latte`, `ax-devstudio`).

## [0.1.0] - 2026-12-18

### Highlights
- **Apple-Native Multi-AI Orchestration Studio (`Latte.app`)**: Native SwiftUI macOS, iPadOS, iOS 26.1+ (Liquid Glass) app + Widgets with zero Electron overhead and a custom flocked-plush Welsh Corgi app icon.
- **Built-In Multi-Model Cross-Review Harness**: Enabled by default on root sessions with dynamic live model discovery (`claude`, `codex`, `agy`, `opencode`, `gemini`), parallel git worktree DAG orchestration (`orchestrate_plan`), mandatory cross-vendor code review, and a per-session `자동 협업` toggle.
- **Autonomous Visual QA**: Right-side **Live iOS Simulator Pane** (`xcrun simctl` + `sim_status`/`sim_boot`/`sim_screenshot`/`sim_open_url` MCP tools) and **Browser Preview + Design Mode** (`aside` CLI / Chromium `browser_qa` MCP tool).
- **Session-First Developer Workspace**: Unified session sidebar with Main-Session Working Rollup (`>` expandable subsession trees), inline attached & generated image previews (`ImageGalleryViewer`), built-in `FileViewer`, Diff Annotator, and embedded SwiftTerm PTY terminal.
- **Dual Remote Connection Modes (Cloud Relay & Tailscale)**: Self-hostable lightweight **Cloud Relay + Centralized APNs Push Server** (`services/relay-push`) plus built-in **Tailscale** auto-detection and mode-aware QR pairing in a redesigned 4-category Settings interface.
- **Dev-Only Control Tower (Latte)**: Resilient JSON repair + structured card choreography, 14 dev tools, inline `LatteAsk`, and proactive status monitoring backed by zero-Postgres `node:sqlite`.
- **Safe CLI Version Checker & Auto-Updater**: Checks and safely upgrades `claude`, `codex`, `opencode`, `gemini`, `agy`, and `aside` using allowlisted `execFile` calls, immediately refreshing the live model catalog.
- **Hardened SSE & Reconnect Stability**: 60s client keepalive watchdog, `waitsForConnectivity = true`, macOS wake/`NWPathMonitor` auto-reconnect, 4s disconnect grace period, exponential backoff with jitter, and tuned 95s HTTP `keepAliveTimeout`.
