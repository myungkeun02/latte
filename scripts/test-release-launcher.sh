#!/usr/bin/env bash
# Regression tests for the bundled CLI launcher embedded in apple/scripts/mac-release.sh.
# Verifies direct execution, relative/absolute/multi-hop symlink resolution, and install
# paths containing spaces using only Bash 3.2-compatible shell logic.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MAC_RELEASE="$REPO_DIR/apple/scripts/mac-release.sh"

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to run release launcher tests" >&2
  exit 1
fi

if [ ! -f "$MAC_RELEASE" ]; then
  echo "error: missing $MAC_RELEASE" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/latte-launcher-test.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

# Mirror the packaged .app layout under a directory path containing spaces.
APP="$TMP_ROOT/My Apps/Latte.app"
BIN_DIR="$APP/Contents/Resources/bin"
DAEMON_DIR="$APP/Contents/Resources/daemon"
mkdir -p "$BIN_DIR" "$DAEMON_DIR"

# Extract the exact launcher heredoc that mac-release.sh bundles into the app.
awk '
  index($0, "cat > \"$BIN_RES/ax-devstudio\" <<") > 0 { capture = 1; next }
  capture && $0 == "EOF" { exit }
  capture { print }
' "$MAC_RELEASE" > "$BIN_DIR/ax-devstudio"

if [ ! -s "$BIN_DIR/ax-devstudio" ] || ! grep -q '^#!/usr/bin/env bash' "$BIN_DIR/ax-devstudio"; then
  echo "error: failed to extract bundled CLI launcher from $MAC_RELEASE" >&2
  exit 1
fi
chmod +x "$BIN_DIR/ax-devstudio"

# Minimal stand-in for the bundled daemon CLI (the launcher only needs --version / --help).
cat > "$DAEMON_DIR/cli.mjs" <<'EOF'
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  console.log("0.0.0-test");
  process.exit(0);
}
if (args.length === 1 && args[0] === "--help") {
  console.log("Usage: ax-devstudio [options]");
  process.exit(0);
}
console.error(`unexpected arguments: ${args.join(" ")}`);
process.exit(2);
EOF

PASSED=0
FAILED=0

check_cli() {
  local label="$1"
  local cli="$2"
  local mode="$3"
  local expected="$4"
  local output=""
  local status=0

  if output="$("$cli" "$mode" 2>&1)"; then
    status=0
  else
    status=$?
  fi

  if [ "$status" -eq 0 ] && [ "$output" = "$expected" ]; then
    printf 'ok - %s (%s)\n' "$label" "$mode"
    PASSED=$((PASSED + 1))
  else
    printf 'not ok - %s (%s): exit=%s output=%s\n' "$label" "$mode" "$status" "$output" >&2
    FAILED=$((FAILED + 1))
  fi
}

check_case() {
  local label="$1"
  local cli="$2"
  check_cli "$label" "$cli" "--version" "0.0.0-test"
  check_cli "$label" "$cli" "--help" "Usage: ax-devstudio [options]"
}

LAUNCHER="$BIN_DIR/ax-devstudio"

# 1. Direct execution with spaces in the app install path.
check_case "direct execution" "$LAUNCHER"

# 2. Single relative symlink (link and target both under paths containing spaces).
REL_LINK_DIR="$TMP_ROOT/Link Dir/relative"
mkdir -p "$REL_LINK_DIR"
REL_LINK="$REL_LINK_DIR/latte"
ln -s "../../My Apps/Latte.app/Contents/Resources/bin/ax-devstudio" "$REL_LINK"
check_case "single relative symlink" "$REL_LINK"

# 3. Single absolute symlink.
ABS_LINK_DIR="$TMP_ROOT/Link Dir/absolute"
mkdir -p "$ABS_LINK_DIR"
ABS_LINK="$ABS_LINK_DIR/latte"
ln -s "$LAUNCHER" "$ABS_LINK"
check_case "single absolute symlink" "$ABS_LINK"

# 4. Multi-hop chained symlinks mixing absolute, bare relative, and spaced relative targets.
CHAIN_DIR="$TMP_ROOT/Link Dir/chain"
mkdir -p "$CHAIN_DIR"
ln -s "../../My Apps/Latte.app/Contents/Resources/bin/ax-devstudio" "$CHAIN_DIR/hop3"
ln -s "hop3" "$CHAIN_DIR/hop2"
ln -s "$CHAIN_DIR/hop2" "$CHAIN_DIR/hop1"
check_case "multi-hop chained symlinks" "$CHAIN_DIR/hop1"

# 5. Directory path containing spaces invoked through a spaced symlink path.
SPACE_LINK_DIR="$TMP_ROOT/Applications/My Apps/bin"
mkdir -p "$SPACE_LINK_DIR"
SPACE_LINK="$SPACE_LINK_DIR/Latte CLI"
ln -s "$LAUNCHER" "$SPACE_LINK"
check_case "directory path containing spaces" "$SPACE_LINK"

# 6. Bare command name resolved through PATH to a symlink (e.g. /usr/local/bin/latte).
PATH_LINK_DIR="$TMP_ROOT/Applications/My Apps/path-bin"
mkdir -p "$PATH_LINK_DIR"
ln -s "$LAUNCHER" "$PATH_LINK_DIR/latte-path-test"
PATH="$PATH_LINK_DIR:$PATH"
export PATH
check_case "PATH invocation through symlink" "latte-path-test"

printf '\n%d passed, %d failed\n' "$PASSED" "$FAILED"
if [ "$FAILED" -ne 0 ]; then
  exit 1
fi
