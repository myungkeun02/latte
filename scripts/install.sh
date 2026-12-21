#!/usr/bin/env bash
# One-line macOS installer for Latte (downloads a GitHub Release, verifies SHA-256, and installs Latte.app).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/myungkeun02/latte/main/scripts/install.sh | bash
# Optional env vars:
#   LATTE_VERSION=v0.1.0      Pin a specific release tag (default: latest)
#   LATTE_INSTALL_DIR=...     Override install directory (default: /Applications, fallback: ~/Applications)
#   LATTE_LINK_CLI=0          Skip symlinking /usr/local/bin/latte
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

if [ -n "${LATTE_VERSION:-}" ]; then
  RELEASE_API="https://api.github.com/repos/$REPO/releases/tags/${LATTE_VERSION}"
  echo "==> Checking Latte release ${LATTE_VERSION}..."
else
  RELEASE_API="https://api.github.com/repos/$REPO/releases/latest"
  echo "==> Checking latest Latte release..."
fi

RELEASE_JSON="$(curl -fsSL "$RELEASE_API")"

ASSET_URL="$(printf '%s\n' "$RELEASE_JSON" \
  | grep -Eo 'https://github\.com/[^"]+-macOS-arm64\.zip' \
  | head -n 1 || true)"

SHA_URL="$(printf '%s\n' "$RELEASE_JSON" \
  | grep -Eo 'https://github\.com/[^"]+-macOS-arm64\.zip\.sha256' \
  | head -n 1 || true)"

if [ -z "$ASSET_URL" ]; then
  echo "error: Could not find a macOS arm64 release archive. Check https://github.com/$REPO/releases" >&2
  exit 1
fi

if [ -z "$SHA_URL" ]; then
  echo "error: Could not find a .sha256 checksum asset for $ASSET_URL. Refusing unverified install." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ZIP_NAME="$(basename "$ASSET_URL")"
SHA_NAME="$(basename "$SHA_URL")"

echo "==> Downloading $ZIP_NAME and checksum..."
curl -fL --progress-bar "$ASSET_URL" -o "$TMP_DIR/$ZIP_NAME"
curl -fsSL "$SHA_URL" -o "$TMP_DIR/$SHA_NAME"

echo "==> Verifying SHA-256 checksum..."
(cd "$TMP_DIR" && shasum -a 256 -c "$SHA_NAME")

ditto -x -k "$TMP_DIR/$ZIP_NAME" "$TMP_DIR/extracted"

if [ ! -d "$TMP_DIR/extracted/Latte.app" ]; then
  echo "error: Latte.app not found in downloaded archive" >&2
  exit 1
fi

# Determine install target (/Applications if writable, otherwise ~/Applications)
if [ -n "${LATTE_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$LATTE_INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
elif [ -w "/Applications" ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="$HOME/Applications"
  mkdir -p "$INSTALL_DIR"
  echo "==> /Applications is not writable; installing into $INSTALL_DIR"
fi

TARGET_APP="$INSTALL_DIR/Latte.app"

pkill -x Latte >/dev/null 2>&1 || true
sleep 0.4
rm -rf "$TARGET_APP"
mv "$TMP_DIR/extracted/Latte.app" "$TARGET_APP"
xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true

# Optionally symlink /usr/local/bin/latte -> bundled CLI launcher
CLI_BIN="$TARGET_APP/Contents/Resources/bin/ax-devstudio"
if [ "${LATTE_LINK_CLI:-1}" != "0" ] && [ -x "$CLI_BIN" ]; then
  if [ -d "/usr/local/bin" ] && [ -w "/usr/local/bin" ]; then
    ln -sf "$CLI_BIN" /usr/local/bin/latte
    echo "==> Linked CLI: /usr/local/bin/latte -> $CLI_BIN"
  else
    echo "Tip: Link the CLI with: sudo ln -sf \"$CLI_BIN\" /usr/local/bin/latte"
  fi
fi

# Helpful runtime check (Latte daemon requires Node.js >= 22.13)
if ! command -v node >/dev/null 2>&1; then
  echo "Note: Node.js >= 22.13 is required to run the local Latte daemon. Install via: brew install node"
fi

echo "==> Installed $TARGET_APP!"
echo "Launching Latte..."
open "$TARGET_APP"
