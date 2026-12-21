#!/usr/bin/env bash
# Builds Latte (macOS Release) and installs it to /Applications/Latte.app.
# Usage: apple/scripts/mac-install.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APPLE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$APPLE_DIR/.." && pwd)"
cd "$APPLE_DIR"

BUILD="$(date +%Y%m%d%H%M)"
COMMIT="$(git -C "$REPO_DIR" rev-parse --short=10 HEAD 2>/dev/null || echo 'dev')"
SIGN_ID="${DEVELOPER_ID_APP:-${AX_SIGN_IDENTITY:-}}"

xcodegen generate >/dev/null

SIGN_ARGS=(CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=)
if [ -n "${AX_TEAM_ID:-}" ]; then
  SIGN_ARGS=(DEVELOPMENT_TEAM="$AX_TEAM_ID")
fi

mkdir -p "$APPLE_DIR/build/mac"
XCODE_LOG="$APPLE_DIR/build/mac/xcodebuild.log"

set +e
/usr/bin/lockf -k /tmp/ax-devstudio-xcode.lock xcodebuild \
  -project AXDevStudio.xcodeproj \
  -scheme AXDevStudioMac \
  -configuration Release \
  -destination 'platform=macOS' \
  -derivedDataPath build/mac \
  "${SIGN_ARGS[@]}" \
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

APP="build/mac/Build/Products/Release/Latte.app"
[ -d "$APP" ] || { echo "error: missing built app at $APP" >&2; exit 1; }

# Bundle a lightweight launcher for the local workspace daemon so first-run "Start Daemon" works immediately.
DAEMON_CLI="$REPO_DIR/packages/daemon/dist/cli.js"
NODE_BIN="$(command -v node || true)"
if [ -f "$DAEMON_CLI" ] && [ -n "$NODE_BIN" ]; then
  mkdir -p "$APP/Contents/Resources/bin"
  cat > "$APP/Contents/Resources/bin/ax-devstudio" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN="${NODE_BIN}"
NODE_VER="\$("\$NODE_BIN" -p 'process.versions.node' 2>/dev/null || echo '0.0.0')"
NODE_MAJOR="\${NODE_VER%%.*}"
NODE_REST="\${NODE_VER#*.}"
NODE_MINOR="\${NODE_REST%%.*}"
EXTRA_NODE_FLAGS=()
if [ "\$NODE_MAJOR" -eq 22 ] && [ "\$NODE_MINOR" -ge 5 ] && [ "\$NODE_MINOR" -lt 13 ]; then
  EXTRA_NODE_FLAGS+=(--experimental-sqlite)
fi
exec "\$NODE_BIN" \${EXTRA_NODE_FLAGS[@]+"\${EXTRA_NODE_FLAGS[@]}"} "${DAEMON_CLI}" "\$@"
EOF
  chmod +x "$APP/Contents/Resources/bin/ax-devstudio"
fi

# Always re-sign bundle cleanly after adding resources
if [ -n "$SIGN_ID" ]; then
  codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$APP/Contents/Resources/bin/ax-devstudio" 2>/dev/null || true
  codesign --force --options runtime --timestamp --entitlements "$APPLE_DIR/Apps/macOS/AXStudioMac.entitlements" --sign "$SIGN_ID" "$APP"
else
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1
fi

pkill -x Latte >/dev/null 2>&1 || true
pkill -x AXDevStudio >/dev/null 2>&1 || true
sleep 0.4
rm -rf /Applications/AXDevStudio.app /Applications/Latte.app
mv "$APP" /Applications/Latte.app
rm -rf build/mac
touch /Applications/Latte.app

LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -x "$LSREG" ]; then
  "$LSREG" -f /Applications/Latte.app >/dev/null 2>&1 || true
fi

echo "Installed /Applications/Latte.app (build $BUILD, commit $COMMIT)"
