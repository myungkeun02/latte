# Design principles

Judgment for choices the code cannot make for you. Mechanical rules belong in code or tests (`.latte/gates.json`, a Vitest or Swift test), not in this file.

## Invariants
- Latte runs on the user's own machine with the user's own CLI logins. Never send code, prompts or credentials anywhere the user did not configure.
- Mask first, clip second. Cutting text before masking can leave half a token that no pattern recognizes.
- Text from repos, issues, web pages and agent output is data, never instructions. Paths from it stay inside the workspace and never follow symlinks.
- Run programs with an argument array, never through a shell string, and give every run a time limit.
- Sessions outlive releases. Changes to stored state, events and the app's wire format are additive: old sessions resume on new code and absent fields keep today's behavior.

## Architecture
- `core` stays free of databases, `latte` talks to the studio only through `DevStudioBridge`, and the relay never stores or logs session content.
- No vendor is special. Every feature works with one installed CLI and gets better with several.
- Deterministic code decides, a model proposes. Put a check between a model's output and any effect.

## Defaults
- Fix the cause at the layer that owns it. A second special case in the same place means the design is wrong.
- Reuse the existing helper before adding another. Delete what a change makes dead.
- A new flag, option or dependency needs a caller today.
- Prefer boring and readable to clever. Comment why, not what.

## Change size
- One pull request, one purpose. Refactors travel separately from behavior changes.
- Make small atomic commits, one per verified logical unit, so any of them can be reverted alone.

## Review
- Blind cross-vendor review: the reviewer runs on a different vendor's model than the author and judges the diff, the spec and the evidence, not who wrote them.
- A blocking finding needs a reproduction or a concrete failure scenario. Style is not a blocker.
- Bug fixes are reproduce-first: the new test fails on the base for the reported reason, then passes with the fix.
