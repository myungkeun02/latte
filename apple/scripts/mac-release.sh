#!/usr/bin/env bash
# Builds a portable Release Latte.app with an esbuild-bundled local daemon (no hardcoded local paths),
# re-signs inner binaries and the app bundle, optionally notarizes + staples, and packages
# dist/Latte-<version>-macOS-arm64.zip (+ optional .dmg) with .sha256 checksums for GitHub Releases.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APPLE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$APPLE_DIR/.." && pwd)"

VERSION="${1:-v0.1.0}"
MARKETING_VERSION="${VERSION#v}"
BUILD="$(date +%Y%m%d%H%M)"
COMMIT="$(git -C "$REPO_DIR" rev-parse --short=10 HEAD 2>/dev/null || echo 'dev')"
CREATE_DMG="${CREATE_DMG:-1}"
SIGN_ID="${DEVELOPER_ID_APP:-${AX_SIGN_IDENTITY:-}}"

echo "==> Building TypeScript workspace (version $VERSION / $MARKETING_VERSION)..."
pnpm --dir "$REPO_DIR" build >/dev/null

echo "==> Generating Xcode project & building Release Latte.app..."
cd "$APPLE_DIR"
xcodegen generate >/dev/null

SIGN_ARGS=(CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=)
if [ -n "${AX_TEAM_ID:-}" ]; then
  SIGN_ARGS=(DEVELOPMENT_TEAM="$AX_TEAM_ID")
fi

mkdir -p "$APPLE_DIR/build/release-mac"
XCODE_LOG="$APPLE_DIR/build/release-mac/xcodebuild.log"

set +e
/usr/bin/lockf -k /tmp/ax-devstudio-xcode.lock xcodebuild \
  -project AXDevStudio.xcodeproj \
  -scheme AXDevStudioMac \
  -configuration Release \
  -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath build/release-mac \
  "${SIGN_ARGS[@]}" \
  AX_MARKETING_VERSION="$MARKETING_VERSION" \
  AX_BUILD="$BUILD" \
  AX_GIT_COMMIT="$COMMIT" \
  build >"$XCODE_LOG" 2>&1
XCODE_STATUS=$?
set -e

if [ "$XCODE_STATUS" -ne 0 ]; then
  echo "error: xcodebuild failed (exit $XCODE_STATUS). Last 100 lines of $XCODE_LOG:" >&2
  tail -n 100 "$XCODE_LOG" >&2
  exit "$XCODE_STATUS"
fi
grep -E "BUILD (SUCCEEDED|FAILED)" "$XCODE_LOG" || true

APP="$APPLE_DIR/build/release-mac/Build/Products/Release/Latte.app"
[ -d "$APP" ] || { echo "error: missing built app at $APP" >&2; exit 1; }

echo "==> Bundling portable standalone daemon into Latte.app/Contents/Resources/..."
DAEMON_RES="$APP/Contents/Resources/daemon"
BIN_RES="$APP/Contents/Resources/bin"
mkdir -p "$DAEMON_RES/agents" "$BIN_RES"

DAEMON_VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).version" "$REPO_DIR/packages/daemon/package.json")"
pnpm --dir "$REPO_DIR" exec esbuild "$REPO_DIR/packages/daemon/dist/cli.js" \
  --bundle \
  --platform=node \
  --target=node22 \
  --format=esm \
  --define:__LATTE_DAEMON_VERSION__="\"${DAEMON_VERSION}\"" \
  --outfile="$DAEMON_RES/cli.mjs" \
  --banner:js='import { createRequire as __latteCreateRequire } from "node:module"; const require = __latteCreateRequire(import.meta.url);' \
  --external:node:*

# Copy standalone stdio MCP bridge script where subsession-broker & instructions expect it
MCP_SRC="$REPO_DIR/packages/core/dist/dev-studio/agents/subsession-mcp.mjs"
cp "$MCP_SRC" "$DAEMON_RES/subsession-mcp.mjs"
cp "$MCP_SRC" "$DAEMON_RES/agents/subsession-mcp.mjs"

# Portable launcher (resolves Node >= 22.13 from Homebrew / nvm / volta / asdf / mise / PATH;
# automatically adds --experimental-sqlite for Node 22.5..22.12).
cat > "$BIN_RES/ax-devstudio" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Resolve the real launcher path (Bash 3.2 compatible; never assumes readlink -f):
# handles direct execution, relative/absolute symlinks, multi-hop chains, and paths with spaces.
SOURCE="${BASH_SOURCE[0]}"
case "$SOURCE" in
  */*) ;;
  *) SOURCE="$(command -v -- "$SOURCE" || printf '%s' "$SOURCE")" ;;
esac
while [ -L "$SOURCE" ]; do
  LINK_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  case "$SOURCE" in
    /*) ;;
    *) SOURCE="$LINK_DIR/$SOURCE" ;;
  esac
done
SELF_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
RES_DIR="$(cd -P "$SELF_DIR/.." && pwd)"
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
  echo "Node.js >= 22.13 is required to run the local Latte daemon. Install via: brew install node" >&2
  exit 127
fi

NODE_VER="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || echo '0.0.0')"
NODE_MAJOR="${NODE_VER%%.*}"
NODE_REST="${NODE_VER#*.}"
NODE_MINOR="${NODE_REST%%.*}"

EXTRA_NODE_FLAGS=()
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 5 ]; }; then
  echo "Node.js >= 22.13 is required (found v${NODE_VER}). Please upgrade Node.js (e.g. brew install node)." >&2
  exit 127
elif [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 13 ]; then
  EXTRA_NODE_FLAGS+=(--experimental-sqlite)
fi

exec "$NODE_BIN" ${EXTRA_NODE_FLAGS[@]+"${EXTRA_NODE_FLAGS[@]}"} "$RES_DIR/daemon/cli.mjs" "$@"
EOF
chmod +x "$BIN_RES/ax-devstudio"

# Smoke-test bundled portable daemon launcher (must match packages/daemon/package.json, never 0.0.0)
BUNDLED_VER="$("$BIN_RES/ax-devstudio" --version)"
if [ -z "$BUNDLED_VER" ] || [ "$BUNDLED_VER" = "0.0.0" ] || [ "$BUNDLED_VER" != "$DAEMON_VERSION" ]; then
  echo "error: bundled ax-devstudio --version produced unexpected output: '${BUNDLED_VER}' (expected '${DAEMON_VERSION}')" >&2
  exit 1
fi
echo "==> Bundled daemon smoke test OK: $BUNDLED_VER"

# ALWAYS re-sign inner binaries first, then the outer .app AFTER injecting Resources/daemon & Resources/bin
echo "==> Re-signing Latte.app..."
MAC_ENTITLEMENTS="$APPLE_DIR/Apps/macOS/AXStudioMac.entitlements"
if [ -n "$SIGN_ID" ]; then
  SIGN_FLAGS=(--force --options runtime --timestamp --sign "$SIGN_ID")
  # Sign embedded frameworks / dylibs / executables inside-out
  if [ -d "$APP/Contents/Frameworks" ]; then
    find "$APP/Contents/Frameworks" \( -type f -perm +111 -o -name "*.dylib" \) -print0 \
      | xargs -0 -I{} codesign "${SIGN_FLAGS[@]}" "{}"
  fi
  codesign "${SIGN_FLAGS[@]}" "$BIN_RES/ax-devstudio"
  codesign "${SIGN_FLAGS[@]}" --entitlements "$MAC_ENTITLEMENTS" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
else
  # Ad-hoc signature (local / unsigned release builds)
  codesign --force --sign - "$BIN_RES/ax-devstudio" >/dev/null 2>&1 || true
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1
  codesign --verify --deep --strict "$APP"
fi

OUT_DIR="$REPO_DIR/dist"
mkdir -p "$OUT_DIR"
ZIP_PATH="$OUT_DIR/Latte-${VERSION}-macOS-arm64.zip"
rm -f "$ZIP_PATH" "${ZIP_PATH}.sha256"

ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP_PATH"

notarize_archive() {
  local target_file="$1"
  if [ -n "${NOTARY_KEYCHAIN_PROFILE:-}" ]; then
    echo "==> Notarizing $(basename "$target_file") via keychain profile..."
    xcrun notarytool submit "$target_file" \
      --keychain-profile "$NOTARY_KEYCHAIN_PROFILE" \
      --wait
    return 0
  elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ]; then
    echo "==> Notarizing $(basename "$target_file") via Apple ID credentials..."
    xcrun notarytool submit "$target_file" \
      --apple-id "$APPLE_ID" \
      --team-id "$APPLE_TEAM_ID" \
      --password "$APPLE_APP_PASSWORD" \
      --wait
    return 0
  fi
  return 1
}

NOTARIZED=0
if [ -n "$SIGN_ID" ] && notarize_archive "$ZIP_PATH"; then
  NOTARIZED=1
  echo "==> Stapling notarization ticket to Latte.app..."
  xcrun stapler staple "$APP"
  rm -f "$ZIP_PATH"
  ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP_PATH"
fi

(cd "$OUT_DIR" && shasum -a 256 "$(basename "$ZIP_PATH")" > "$(basename "$ZIP_PATH").sha256")

# Optional DMG creation
if [ "$CREATE_DMG" = "1" ] && command -v hdiutil >/dev/null 2>&1; then
  DMG_PATH="$OUT_DIR/Latte-${VERSION}-macOS-arm64.dmg"
  DMG_STAGE="$(mktemp -d)"
  trap 'rm -rf "$DMG_STAGE"' EXIT
  cp -R "$APP" "$DMG_STAGE/Latte.app"
  ln -s /Applications "$DMG_STAGE/Applications"
  rm -f "$DMG_PATH" "${DMG_PATH}.sha256"
  echo "==> Creating $(basename "$DMG_PATH")..."
  hdiutil create -volname "Latte ${VERSION}" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null
  if [ -n "$SIGN_ID" ]; then
    codesign --force --timestamp --sign "$SIGN_ID" "$DMG_PATH"
    if [ "$NOTARIZED" = "1" ] && notarize_archive "$DMG_PATH"; then
      xcrun stapler staple "$DMG_PATH"
    fi
  fi
  (cd "$OUT_DIR" && shasum -a 256 "$(basename "$DMG_PATH")" > "$(basename "$DMG_PATH").sha256")
  echo "Packaged DMG: $DMG_PATH"
  cat "${DMG_PATH}.sha256"
fi

rm -rf "$APPLE_DIR/build/release-mac"

echo "Packaged ZIP: $ZIP_PATH"
cat "${ZIP_PATH}.sha256"
