#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20+ is required on macOS. Install via https://nodejs.org or: brew install node"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "Installing Electron for macOS..."
  npm install
fi

echo "Starting LumenScope in Live macOS Network Mode (sACN UDP 5568 + Art-Net UDP 6454)..."
LUMEN_MODE=live npm start
