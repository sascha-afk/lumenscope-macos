#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: macOS .dmg installers must be built on a Mac (requires Apple's hdiutil)."
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js 20+ and npm are required on macOS. Install via https://nodejs.org or: brew install node"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "Installing Electron & electron-builder..."
  npm install
fi

ARCH_MODE="${1:-current}"
case "$ARCH_MODE" in
  --all)
    BUILD_SCRIPT="build:mac:all"
    LABEL="Apple Silicon (arm64) + Intel (x64)"
    ;;
  --arm64)
    BUILD_SCRIPT="build:mac:arm64"
    LABEL="Apple Silicon (arm64)"
    ;;
  --x64)
    BUILD_SCRIPT="build:mac:x64"
    LABEL="Intel (x64)"
    ;;
  current|"")
    if [ "$(uname -m)" = "arm64" ]; then
      BUILD_SCRIPT="build:mac:arm64"
      LABEL="Apple Silicon (arm64)"
    else
      BUILD_SCRIPT="build:mac:x64"
      LABEL="Intel (x64)"
    fi
    ;;
  -h|--help)
    echo "Usage: ./build-dmg.sh [--all | --arm64 | --x64]"
    echo "  (default)  Build .dmg for this Mac's architecture"
    echo "  --all      Build both Apple Silicon (arm64) and Intel (x64) .dmg files"
    echo "  --arm64    Build Apple Silicon (arm64) .dmg only"
    echo "  --x64      Build Intel (x64) .dmg only"
    exit 0
    ;;
  *)
    echo "Unknown option: $ARCH_MODE (use --all, --arm64, or --x64)"
    exit 1
    ;;
esac

# Allow unsigned local builds when no Apple Developer ID certificate is configured
if [ -z "${CSC_LINK:-}" ] && [ -z "${CSC_NAME:-}" ]; then
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  echo "Building unsigned local .dmg for ${LABEL} (set CSC_LINK/CSC_NAME to code-sign)..."
else
  echo "Building signed .dmg for ${LABEL}..."
fi

npm run "$BUILD_SCRIPT"

echo ""
echo "Built macOS .dmg installer(s):"
ls -lh dist/*.dmg
echo ""
echo "Note for unsigned .dmg files: on first launch on another Mac, right-click LumenScope.app -> Open."
open dist >/dev/null 2>&1 || true
