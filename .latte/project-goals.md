# Latte: project goals

Latte is an open-source, Apple-native studio for running several AI coding CLIs together: a local daemon, native macOS and iOS apps, and an optional self-hosted relay. Developers trust it with their repositories and logins, so trust is the product.

## Priority order
When goals conflict, the higher one wins.
1. **Safety and no data loss.** No leaked secret, no lost session or uncommitted work, no external effect the user did not approve.
2. **Reliability.** Running, resumed and remote sessions survive restarts, reconnects and upgrades.
3. **Fast verification.** Short feedback loops for agents and people, never by skipping a check.
4. **New features.** Worth it on top of the three above.

## Non-goals
- A hosted service that Latte needs in order to work. The relay is optional and self-hostable.
- Replacing the vendor CLIs or handling their credentials. Latte starts them as the user would.
- A web or Electron client.

## What "done" means
- The behavior was exercised, not only compiled. The evidence names the exact command and its result.
- `pnpm typecheck`, `pnpm build` and the related tests pass on the committed HEAD. App changes also pass `swift test`.
- A bug fix comes with a test that fails without it.
- Anything skipped, unverified or found on the way is stated in the pull request.

## Verification bar by area
- **core** (sessions, orchestration, worktrees): omitted options give identical output, and a crash, timeout or restart neither loses nor repeats a turn.
- **daemon** (HTTP, SSE, pairing): requests without a valid token are refused, and older apps keep working.
- **relay-push**: no session content, token or cookie in storage or logs.
- **apple**: checked on a simulator or a Mac with a screenshot, in light and dark appearance.

Tests never need a real account, a paid model call or network access.
