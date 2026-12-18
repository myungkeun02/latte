#!/usr/bin/env bash
# One-line macOS installer for Latte (downloads latest GitHub Release to /Applications/Latte.app).
# Usage: curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
set -euo pipefail

REPO="myungkeun02/latte"
ARCH="$(uname -m)"
if [ "$(uname -s)" != "Darwin" ]; then
  echo "Latte.app is a native macOS app. For Linux daemon setup, clone https://github.com/$REPO and run: pnpm install && pnpm build" >&2
  exit 1
fi
if [ "$ARCH" != "arm64" ]; then
  echo "Prebuilt Latte.app targets Apple Silicon (arm64). Please build from source on Intel Macs." >&2
  exit 1
fi

echo "==> Checking latest Latte release..."
ASSET_URL="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" \
  | grep -Eo 'https://github\.com/[^"]+-macOS-arm64\.zip' \
  | head -n 1 || true)"

if [ -z "$ASSET_URL" ]; then
  echo "Could not find a macOS release asset. Check https://github.com/$REPO/releases" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Downloading $ASSET_URL..."
curl -fL --progress-bar "$ASSET_URL" -o "$TMP_DIR/Latte.zip"
ditto -x -k "$TMP_DIR/Latte.zip" "$TMP_DIR/extracted"

if [ ! -d "$TMP_DIR/extracted/Latte.app" ]; then
  echo "error: Latte.app not found in downloaded archive" >&2
  exit 1
fi

pkill -x Latte >/dev/null 2>&1 || true
sleep 0.4
rm -rf /Applications/Latte.app
mv "$TMP_DIR/extracted/Latte.app" /Applications/Latte.app
xattr -dr com.apple.quarantine /Applications/Latte.app >/dev/null 2>&1 || true

echo "==> Installed /Applications/Latte.app!"
echo "Launching Latte..."
open /Applications/Latte.app
