#!/usr/bin/env bash
# Builds a portable Release Latte.app with an esbuild-bundled local daemon (no hardcoded local paths)
# and packages it into dist/Latte-<version>-macOS-arm64.zip + .sha256 for GitHub Releases.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APPLE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$APPLE_DIR/.." && pwd)"

VERSION="${1:-v0.1.0}"
BUILD="$(date +%Y%m%d%H%M)"
COMMIT="$(git -C "$REPO_DIR" rev-parse --short=10 HEAD 2>/dev/null || echo 'dev')"

echo "==> Building TypeScript workspace..."
pnpm --dir "$REPO_DIR" build >/dev/null

ESBUILD_BIN="$(find "$REPO_DIR/node_modules/.pnpm" -path "*/esbuild/bin/esbuild" -type f 2>/dev/null | head -n 1 || true)"
[ -x "$ESBUILD_BIN" ] || { echo "error: esbuild binary not found in node_modules" >&2; exit 1; }

echo "==> Generating Xcode project & building Release Latte.app..."
cd "$APPLE_DIR"
xcodegen generate >/dev/null

SIGN_ARGS=(CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=)
if [ -n "${AX_TEAM_ID:-}" ]; then
  SIGN_ARGS=(DEVELOPMENT_TEAM="$AX_TEAM_ID")
fi

/usr/bin/lockf -k /tmp/ax-devstudio-xcode.lock xcodebuild \
  -project AXDevStudio.xcodeproj \
  -scheme AXDevStudioMac \
  -configuration Release \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath build/release-mac \
  "${SIGN_ARGS[@]}" \
  AX_BUILD="$BUILD" \
  AX_GIT_COMMIT="$COMMIT" \
  build | grep -E "error:|BUILD (SUCCEEDED|FAILED)"

APP="build/release-mac/Build/Products/Release/Latte.app"
[ -d "$APP" ] || { echo "error: missing built app at $APP" >&2; exit 1; }

echo "==> Bundling portable standalone daemon into Latte.app/Contents/Resources/..."
DAEMON_RES="$APP/Contents/Resources/daemon"
BIN_RES="$APP/Contents/Resources/bin"
mkdir -p "$DAEMON_RES/agents" "$BIN_RES"

"$ESBUILD_BIN" "$REPO_DIR/packages/daemon/dist/cli.js" \
  --bundle \
  --platform=node \
  --target=node22 \
  --format=esm \
  --outfile="$DAEMON_RES/cli.mjs" \
  --banner:js='import { createRequire as __latteCreateRequire } from "node:module"; const require = __latteCreateRequire(import.meta.url);' \
  --external:node:*

# Copy standalone stdio MCP bridge script where subsession-broker & instructions expect it
MCP_SRC="$REPO_DIR/packages/core/dist/dev-studio/agents/subsession-mcp.mjs"
cp "$MCP_SRC" "$DAEMON_RES/subsession-mcp.mjs"
cp "$MCP_SRC" "$DAEMON_RES/agents/subsession-mcp.mjs"

# Portable launcher (resolves node from Homebrew / nvm / volta / system PATH on any Mac)
cat > "$BIN_RES/ax-devstudio" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
RES_DIR="$(cd "$SELF_DIR/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:$PATH"
if ! command -v node >/dev/null 2>&1; then
  for cand in "$HOME"/.nvm/versions/node/v*/bin/node; do
    if [ -x "$cand" ]; then
      export PATH="$(dirname "$cand"):$PATH"
      break
    fi
  done
fi
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Node.js 22+ is required to run the local Latte daemon. Install via: brew install node" >&2
  exit 127
fi
exec "$NODE_BIN" "$RES_DIR/daemon/cli.mjs" "$@"
EOF
chmod +x "$BIN_RES/ax-devstudio"

# Smoke-test bundled portable daemon launcher (must print non-empty semver)
BUNDLED_VER="$("$BIN_RES/ax-devstudio" --version)"
if [ -z "$BUNDLED_VER" ]; then
  echo "error: bundled ax-devstudio --version produced empty output" >&2
  exit 1
fi
echo "==> Bundled daemon smoke test OK: $BUNDLED_VER"

# Re-sign bundle cleanly after adding resources
if [ -z "${AX_TEAM_ID:-}" ]; then
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1
fi

OUT_DIR="$REPO_DIR/dist"
mkdir -p "$OUT_DIR"
ZIP_PATH="$OUT_DIR/Latte-${VERSION}-macOS-arm64.zip"
rm -f "$ZIP_PATH" "${ZIP_PATH}.sha256"

ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP_PATH"
(cd "$OUT_DIR" && shasum -a 256 "$(basename "$ZIP_PATH")" > "$(basename "$ZIP_PATH").sha256")
rm -rf build/release-mac

echo "Packaged: $ZIP_PATH"
cat "${ZIP_PATH}.sha256"
