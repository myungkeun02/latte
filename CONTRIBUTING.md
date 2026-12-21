# Contributing to Latte

Thank you for your interest in contributing to **Latte** (monorepo packages `@ax-devstudio/*`)!

## Prerequisites

- **Node.js >= 22.13** (Node 24 LTS recommended for unflagged `node:sqlite`) and **pnpm**
- For Apple native apps (`apple/`): **macOS 26.1+**, **Xcode 26+**, and [`xcodegen`](https://github.com/yonaskolb/XcodeGen)

## Development Workflow

```bash
# Install all workspace dependencies
pnpm install

# Build and typecheck every TypeScript package
pnpm build
pnpm typecheck

# Run all backend & relay unit/integration tests
pnpm test

# Run Swift StudioCore tests
swift test --package-path apple/Packages/StudioCore
```

## Guidelines

1. **Zero Personal / Proprietary Data**: Never commit personal paths, API keys, `.p8` APNs keys, internal hostnames, or hardcoded account IDs.
2. **Test Your Changes**:
   - Backend (`packages/core`, `packages/latte`, `packages/daemon`, `services/relay-push`): add Vitest tests and ensure `pnpm typecheck && pnpm test` passes.
   - Apple (`apple/`): ensure `swift test` in `apple/Packages/StudioCore` and `xcodebuild` compile checks pass.
3. **Keep Packages Decoupled**:
   - `@ax-devstudio/core` stays database-free.
   - `@ax-devstudio/latte` communicates with DevStudio exclusively through `DevStudioBridge`.
   - `@ax-devstudio/relay-push` stays stateless with respect to session data and never logs auth/cookie/body contents.
