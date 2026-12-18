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

xcodegen generate >/dev/null

SIGN_ARGS=(CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=)
if [ -n "${AX_TEAM_ID:-}" ]; then
  SIGN_ARGS=(DEVELOPMENT_TEAM="$AX_TEAM_ID")
fi

/usr/bin/lockf -k /tmp/ax-devstudio-xcode.lock xcodebuild \
  -project AXDevStudio.xcodeproj \
  -scheme AXDevStudioMac \
  -configuration Release \
  -destination 'platform=macOS' \
  -derivedDataPath build/mac \
  "${SIGN_ARGS[@]}" \
  AX_BUILD="$BUILD" \
  AX_GIT_COMMIT="$COMMIT" \
  build | grep -E "error:|BUILD (SUCCEEDED|FAILED)"

APP="build/mac/Build/Products/Release/Latte.app"
[ -d "$APP" ] || { echo "error: missing built app at $APP" >&2; exit 1; }

# Bundle a lightweight launcher for the local workspace daemon so first-run "Start Daemon" works immediately.
DAEMON_CLI="$REPO_DIR/packages/daemon/dist/cli.js"
NODE_BIN="$(command -v node || true)"
if [ -f "$DAEMON_CLI" ] && [ -n "$NODE_BIN" ]; then
  mkdir -p "$APP/Contents/Resources/bin"
  cat > "$APP/Contents/Resources/bin/ax-devstudio" <<EOF
#!/usr/bin/env bash
exec "${NODE_BIN}" "${DAEMON_CLI}" "\$@"
EOF
  chmod +x "$APP/Contents/Resources/bin/ax-devstudio"
fi

# Re-sign bundle cleanly after adding resources (ad-hoc unless AX_TEAM_ID is set)
if [ -z "${AX_TEAM_ID:-}" ]; then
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
