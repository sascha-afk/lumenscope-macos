# LumenScope for macOS

Real-time macOS lighting network analyzer for **sACN (E1.31)**, **Art-Net 4**, VLAN client discovery, **Luminex GigaCore** VLAN ID & VLAN Name detection, DMX Output TX console, and an embedded browser for DMX node web configuration.

## Quick Start on macOS

1. Make sure **Node.js 20+** is installed (`brew install node` or https://nodejs.org).
2. Open Terminal in this folder and run:
   ```bash
   chmod +x start-mac.sh build-dmg.sh
   ./start-mac.sh
   ```

## Build a Standalone `.dmg` Installer on Your Mac

To create a drag-to-Applications `.dmg` file you can share with your team:

```bash
# Build for this Mac's architecture (Apple Silicon or Intel)
./build-dmg.sh

# Or build both Apple Silicon (arm64) and Intel (x64) .dmg installers
./build-dmg.sh --all
```

The finished installer(s) appear in `dist/LumenScope-<version>-<arch>.dmg` and Finder opens the `dist` folder automatically.

> **Unsigned `.dmg` note:** If you don't have an Apple Developer ID certificate configured, macOS Gatekeeper may warn on first launch on another Mac—just right-click **LumenScope.app → Open** once to trust it.

## User Data & Updates

- Settings and local data are stored outside the app in `~/Library/Application Support/LumenScope` so updating the app never overwrites your library.
- Paste your published Replit URL into **Mac Setup → Team Update Server URL** so LumenScope checks for new releases automatically whenever the Mac has internet access (and stays silent on offline show VLANs).

## Ports & Permissions

- **UDP 5568** — sACN (ANSI E1.31) multicast (`239.255.x.x`) and unicast
- **UDP 6454** — Art-Net 4 (`ArtPoll`, `ArtPollReply`, `ArtDmx`)
- **LLDP (Ethertype 0x88CC)** — Passive VLAN ID (PVID), VLAN Name, and Luminex GigaCore switch/port detection
  - macOS requires BPF read access for `tcpdump` to hear LLDP frames. Install Wireshark's **ChmodBPF** package once (no sudo needed after that), or run with `sudo LUMEN_MODE=live npm start`.
- **Luminex GigaCore API** — Add any GigaCore switch IP in the GigaCore tab to pull Group names, VLAN IDs, and port assignments directly over HTTP.
- **Embedded Browser** — Uses Electron's native `<webview>` tag so clicking any DMX Node (LumiNode, Enttec, Swisson, GigaCore, etc.) opens `http://<ip>` directly inside LumenScope without iframe restrictions.
