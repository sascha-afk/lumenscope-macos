const http = require("node:http");
const dgram = require("node:dgram");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const ACN_ID = Buffer.from([0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00]);
const ARTNET_HDR = Buffer.from([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00]);

const OUI = {
  "00:1d:c1": "Luminex Network Intelligence",
  "00:1b:c5": "MA Lighting Technology",
  "00:50:c2": "ETC (Electronic Theatre Controls)",
  "00:0e:8f": "Robe Lighting",
  "00:17:61": "ChamSys",
  "00:1e:c0": "Enttec",
  "ac:de:48": "Apple",
  "a4:83:e7": "Apple",
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

function vendorForMac(mac) {
  if (!mac) return "Network Device";
  const prefix = mac.toLowerCase().split(":").map((p) => p.padStart(2, "0")).slice(0, 3).join(":");
  return OUI[prefix] || "Network Device";
}

function modelFromAdvertisedText(...values) {
  const text = values.filter(Boolean).join(" ");
  const patterns = [
    /\bGigaCore\s*[0-9A-Za-z-]+/i,
    /\bLumiNode\s*\d+[A-Za-z]?/i,
    /\bgrandMA3?\s+(?:Full-Size|Light|Compact|onPC|Command Wing|Replay Unit)\b/i,
    /\bMegaPointe\b/i,
    /\bMAC\s+Aura\s+(?:XB|PXL|XIP)?/i,
    /\bResolume\s+Arena\b/i,
    /\bETC\s+(?:Eos|Ion|Gio|Paradigm)\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[0].trim();
  }
  return null;
}

function readUtf8Z(buf, start, len) {
  const s = buf.subarray(start, Math.min(buf.length, start + len));
  const z = s.indexOf(0);
  return (z >= 0 ? s.subarray(0, z) : s).toString("utf8").trim();
}

function sacnMcast(u) {
  return `239.255.${(u >> 8) & 0xff}.${u & 0xff}`;
}

function buildArtPoll() {
  const b = Buffer.alloc(14);
  ARTNET_HDR.copy(b, 0);
  b.writeUInt16LE(0x2000, 8);
  b.writeUInt16BE(14, 10);
  b.writeUInt8(0x02, 12);
  return b;
}

function defaultDataDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "LumenScope");
  }
  return path.join(os.homedir(), ".lumenscope");
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function readBodyJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

async function startLocalLightingServer({ port = 4789, mode = "live", staticDir, appDir = __dirname, dataDir = defaultDataDir(), onRestart }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsPath = path.join(dataDir, "settings.json");
  const switchesPath = path.join(dataDir, "switches.json");
  const settings = readJsonSafe(settingsPath, { updateServerUrl: process.env.LUMEN_UPDATE_URL || "" });
  const savedSwitches = readJsonSafe(switchesPath, []);

  function readLocalRelease() {
    const pkg = readJsonSafe(path.join(appDir, "package.json"), { version: "1.1.0" });
    const rel = readJsonSafe(path.join(appDir, "release.json"), {});
    return {
      version: rel.version || pkg.version || "1.1.0",
      releasedAt: rel.releasedAt || null,
      releaseNotes: Array.isArray(rel.releaseNotes) ? rel.releaseNotes : [],
    };
  }

  let lastUpdateStatus = null;

  async function checkForUpdates() {
    const local = readLocalRelease();
    const serverUrl = String(settings.updateServerUrl || "").trim().replace(/\/+$/, "");
    const base = {
      runtime: "electron",
      currentVersion: local.version,
      latestVersion: local.version,
      updateAvailable: false,
      releasedAt: local.releasedAt,
      releaseNotes: local.releaseNotes,
      downloadUrl: serverUrl ? `${serverUrl}/api/mac-app/download` : null,
      updateServerUrl: serverUrl,
      dataDir,
      checkedAt: new Date().toISOString(),
    };

    if (!serverUrl) {
      lastUpdateStatus = { ...base, status: "unconfigured" };
      return lastUpdateStatus;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    try {
      const resp = await fetch(`${serverUrl}/api/mac-app/version`, {
        signal: ctrl.signal,
        headers: { Accept: "application/json" },
      });
      clearTimeout(timer);
      if (!resp.ok) {
        lastUpdateStatus = { ...base, status: "error", error: `Update server returned HTTP ${resp.status}` };
        return lastUpdateStatus;
      }
      const remote = await resp.json();
      const latestVersion = typeof remote.version === "string" ? remote.version.trim() : local.version;
      const updateAvailable = compareSemver(latestVersion, local.version) > 0;
      const dl = typeof remote.downloadUrl === "string"
        ? (remote.downloadUrl.startsWith("http") ? remote.downloadUrl : `${serverUrl}${remote.downloadUrl}`)
        : `${serverUrl}/api/mac-app/download`;
      lastUpdateStatus = {
        ...base,
        latestVersion,
        updateAvailable,
        releasedAt: remote.releasedAt || local.releasedAt,
        releaseNotes: Array.isArray(remote.releaseNotes) ? remote.releaseNotes : local.releaseNotes,
        downloadUrl: dl,
        status: updateAvailable ? "update-available" : "up-to-date",
      };
      return lastUpdateStatus;
    } catch {
      clearTimeout(timer);
      // Silently stay offline-safe on air-gapped show VLANs
      lastUpdateStatus = { ...base, status: "offline" };
      return lastUpdateStatus;
    }
  }

  async function applyUpdate() {
    const st = await checkForUpdates();
    if (!st.downloadUrl) {
      throw new Error("Update server URL is not configured.");
    }
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumenscope-update-"));
    const archivePath = path.join(tmpRoot, "LumenScope-macOS.tar.gz");
    try {
      const resp = await fetch(st.downloadUrl);
      if (!resp.ok) throw new Error(`Download failed with HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(archivePath, buf);
      await execFileAsync("tar", ["-xzf", archivePath, "-C", tmpRoot], { timeout: 30000 });
      const extractedDir = path.join(tmpRoot, "desktop");
      if (!fs.existsSync(extractedDir)) {
        throw new Error("Downloaded bundle did not contain desktop/ directory.");
      }
      const filesToCopy = ["main.js", "preload.js", "local-server.js", "package.json", "release.json", "start-mac.sh", "README.md"];
      for (const f of filesToCopy) {
        const src = path.join(extractedDir, f);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(appDir, f));
        }
      }
      const srcWeb = path.join(extractedDir, "web");
      if (fs.existsSync(srcWeb)) {
        const destWeb = path.join(appDir, "web");
        fs.rmSync(destWeb, { recursive: true, force: true });
        fs.cpSync(srcWeb, destWeb, { recursive: true });
      }
      return { ok: true, version: st.latestVersion, restarting: Boolean(onRestart) };
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  }

  let activeMode = mode;
  let activeInterface = "en0";
  const universes = new Map();
  const clients = new Map();
  let lastLldp = null;
  let sacnListening = false;
  let artnetListening = false;
  let lldpListening = false;

  const sacnSock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const artSock = dgram.createSocket({ type: "udp4", reuseAddr: true });

  function touchClient(ip, patch) {
    const now = Date.now();
    let c = clients.get(ip);
    if (!c) {
      c = {
        ip,
        mac: null,
        hostname: null,
        deviceName: patch.deviceName || `Device (${ip})`,
        vendor: patch.vendor || "Network Device",
        model: patch.model || null,
        deviceType: patch.deviceType || "unknown",
        protocols: new Set(),
        txPacketsPerSec: 0,
        sendingUniverses: new Set(),
        receivingUniverses: new Set(),
        hasWebUi: true,
        webPort: 80,
        vlanId: lastLldp?.vlanId ?? null,
        vlanName: lastLldp?.vlanName ?? null,
        switchPort: null,
        firmwareVersion: null,
        nodeReport: null,
        latencyMs: null,
        discoverySource: patch.discoverySource || "LAN",
        lastSeenMs: now,
      };
      clients.set(ip, c);
    }
    Object.assign(c, {
      mac: patch.mac || c.mac,
      hostname: patch.hostname || c.hostname,
      deviceName: patch.deviceName || c.deviceName,
      vendor: patch.vendor || c.vendor,
      model: patch.model || c.model || modelFromAdvertisedText(patch.deviceName, patch.nodeReport),
      deviceType: patch.deviceType || c.deviceType,
      firmwareVersion: patch.firmwareVersion || c.firmwareVersion,
      nodeReport: patch.nodeReport || c.nodeReport,
      lastSeenMs: now,
    });
    return c;
  }

  function ingestUniverse(pkt) {
    const now = Date.now();
    let u = universes.get(pkt.id);
    if (!u) {
      u = {
        ...pkt,
        packetCount: 0,
        windowPackets: 0,
        windowStart: now,
        fps: 0,
        lastSeenMs: now,
        senders: new Map(),
      };
      universes.set(pkt.id, u);
    }
    u.packetCount += 1;
    u.windowPackets += 1;
    u.channels = pkt.channels;
    u.sequence = pkt.sequence;
    u.sourceIp = pkt.sourceIp;
    u.sourceName = pkt.sourceName || u.sourceName;
    u.priority = pkt.priority;
    u.lastSeenMs = now;
    const dt = (now - u.windowStart) / 1000;
    if (dt >= 1) {
      u.fps = Number((u.windowPackets / dt).toFixed(1));
      u.windowPackets = 0;
      u.windowStart = now;
    }
    u.senders.set(pkt.sourceIp, {
      sourceIp: pkt.sourceIp,
      sourceName: u.sourceName,
      priority: u.priority,
      fps: u.fps,
      isPrimary: true,
    });
    const c = touchClient(pkt.sourceIp, {
      deviceName: u.sourceName,
      model: modelFromAdvertisedText(u.sourceName),
      deviceType: "console",
      discoverySource: pkt.protocol === "sacn" ? "sACN (E1.31)" : "Art-Net DMX",
    });
    c.protocols.add(pkt.protocol === "sacn" ? "sACN" : "Art-Net");
    c.sendingUniverses.add(pkt.universe);
    c.txPacketsPerSec = Math.max(c.txPacketsPerSec, u.fps);
  }

  sacnSock.on("error", () => { sacnListening = false; });
  sacnSock.on("message", (buf, rinfo) => {
    if (buf.length < 126 || !buf.subarray(4, 16).equals(ACN_ID)) return;
    if (buf.readUInt32BE(18) !== 4 || buf.readUInt32BE(40) !== 2) return;
    const sourceName = readUtf8Z(buf, 44, 64) || `sACN (${rinfo.address})`;
    const priority = buf.readUInt8(108);
    const sequence = buf.readUInt8(111);
    const universe = buf.readUInt16BE(113);
    const count = Math.min(513, buf.readUInt16BE(123));
    const len = Math.min(512, Math.max(0, Math.min(count - 1, buf.length - 126)));
    const channels = new Array(512).fill(0);
    for (let i = 0; i < len; i++) channels[i] = buf.readUInt8(126 + i);
    ingestUniverse({
      id: `sacn-${universe}`,
      protocol: "sacn",
      universe,
      net: null,
      subnet: null,
      sourceName,
      sourceIp: rinfo.address,
      priority,
      sequence,
      cid: null,
      multicastAddress: sacnMcast(universe),
      channels,
    });
  });
  sacnSock.bind(5568, () => {
    sacnListening = true;
    for (let u = 1; u <= 32; u++) {
      try { sacnSock.addMembership(sacnMcast(u)); } catch {}
    }
  });

  artSock.on("error", () => { artnetListening = false; });
  artSock.on("message", (buf, rinfo) => {
    if (buf.length < 12 || !buf.subarray(0, 8).equals(ARTNET_HDR)) return;
    const op = buf.readUInt16LE(8);
    if (op === 0x5000 && buf.length >= 18) {
      const sequence = buf.readUInt8(12);
      const subUni = buf.readUInt8(14);
      const net = buf.readUInt8(15) & 0x7f;
      const portAddress = (net << 8) | subUni;
      const len = Math.min(512, buf.readUInt16BE(16));
      const channels = new Array(512).fill(0);
      for (let i = 0; i < Math.min(len, buf.length - 18); i++) channels[i] = buf.readUInt8(18 + i);
      ingestUniverse({
        id: `artnet-${portAddress}`,
        protocol: "artnet",
        universe: portAddress,
        net,
        subnet: (subUni >> 4) & 0x0f,
        sourceName: `Art-Net (${rinfo.address})`,
        sourceIp: rinfo.address,
        priority: null,
        sequence,
        cid: null,
        multicastAddress: null,
        channels,
      });
    } else if (op === 0x2100 && buf.length >= 207) {
      const ip = `${buf[10]}.${buf[11]}.${buf[12]}.${buf[13]}`;
      const shortName = readUtf8Z(buf, 26, 18);
      const longName = readUtf8Z(buf, 44, 64);
      const nodeReport = readUtf8Z(buf, 108, 64);
      const mac = Array.from(buf.subarray(201, 207)).map((b) => b.toString(16).padStart(2, "0")).join(":");
      const c = touchClient(ip, {
        mac,
        deviceName: shortName || longName || `Art-Net Node (${ip})`,
        vendor: vendorForMac(mac),
        model: modelFromAdvertisedText(shortName, longName, nodeReport),
        deviceType: "dmx-node",
        firmwareVersion: `${buf[16]}.${buf[17]}`,
        nodeReport,
        discoverySource: "ArtPollReply",
      });
      c.protocols.add("Art-Net");
    }
  });
  artSock.bind(6454, () => {
    artnetListening = true;
    try {
      artSock.setBroadcast(true);
      const poll = buildArtPoll();
      artSock.send(poll, 0, poll.length, 6454, "255.255.255.255");
    } catch {}
  });

  async function scanLocal() {
    if (artnetListening) {
      try {
        const poll = buildArtPoll();
        artSock.send(poll, 0, poll.length, 6454, "255.255.255.255");
      } catch {}
    }
    try {
      const { stdout } = await execFileAsync("arp", ["-a"], { timeout: 2500 });
      for (const line of stdout.split("\n")) {
        const m = line.match(/^(\S+)\s+\(([0-9.]+)\)\s+at\s+([0-9a-f:]+)/i);
        if (!m || m[3] === "ff:ff:ff:ff:ff:ff") continue;
        touchClient(m[2], {
          mac: m[3],
          hostname: m[1] === "?" ? null : m[1],
          vendor: vendorForMac(m[3]),
          discoverySource: "ARP Table",
        });
      }
    } catch {}
    try {
      const { stdout } = await execFileAsync(
        "tcpdump",
        ["-i", activeInterface, "-c", "1", "-v", "-nn", "ether", "proto", "0x88cc"],
        { timeout: 3000 },
      );
      const pvid = stdout.match(/(?:Port VLAN Id|PVID)[^0-9]*(\d+)/i);
      const vname = stdout.match(/VLAN Name[^:]*:\s*([^\n,]+)/i);
      const sname = stdout.match(/System Name[^:]*:\s*([^\n]+)/i);
      const sport = stdout.match(/Port ID[^:]*:\s*([^\n]+)/i);
      const sip = stdout.match(/Management Address[^0-9]*([0-9.]+)/i);
      if (pvid || sname) {
        lldpListening = true;
        lastLldp = {
          vlanId: pvid ? Number(pvid[1]) : null,
          vlanName: vname ? vname[1].trim() : null,
          switchName: sname ? sname[1].trim() : null,
          switchModel: "Luminex GigaCore",
          switchIp: sip ? sip[1] : null,
          switchPort: sport ? sport[1].trim() : null,
        };
      }
    } catch {}
  }

  scanLocal();

  function getInterfaces() {
    const out = [];
    for (const [name, entries] of Object.entries(os.networkInterfaces())) {
      for (const e of entries || []) {
        if (e.family === "IPv4" && !e.internal) {
          out.push({ name, label: name, ip: e.address, netmask: e.netmask, mac: e.mac, isVlanInterface: /^vlan/i.test(name), vlanId: null });
        }
      }
    }
    return out;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const sendJson = (obj, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === "/api/healthz") return sendJson({ status: "ok" });
    if (url.pathname === "/api/status") {
      const ifaces = getInterfaces();
      const cur = ifaces.find((i) => i.name === activeInterface) || ifaces[0] || { name: "en0", ip: "127.0.0.1", netmask: "255.255.255.0" };
      activeInterface = cur.name;
      const nowIso = new Date().toISOString();
      const uArr = Array.from(universes.values());
      const cArr = Array.from(clients.values());
      return sendJson({
        mode: activeMode,
        platform: process.platform,
        localIp: cur.ip,
        subnetMask: cur.netmask,
        cidr: `${cur.ip}/24`,
        gateway: null,
        activeInterface: cur.name,
        interfaces: ifaces,
        sacnListening,
        artnetListening,
        lldpListening,
        sacnPacketsPerSec: Number(uArr.filter((u) => u.protocol === "sacn").reduce((s, u) => s + u.fps, 0).toFixed(1)),
        artnetPacketsPerSec: Number(uArr.filter((u) => u.protocol === "artnet").reduce((s, u) => s + u.fps, 0).toFixed(1)),
        totalClients: cArr.length,
        activeSenders: cArr.filter((c) => c.sendingUniverses.size > 0).length,
        activeUniverses: uArr.length,
        vlan: {
          vlanId: lastLldp?.vlanId ?? null,
          vlanName: lastLldp?.vlanName ?? null,
          detectionMethod: lastLldp?.vlanId ? "lldp" : "unknown",
          switchName: lastLldp?.switchName ?? null,
          switchModel: lastLldp?.switchModel ?? null,
          switchIp: lastLldp?.switchIp ?? null,
          switchPort: lastLldp?.switchPort ?? null,
          groupId: null,
          groupColor: lastLldp?.vlanId ? "#f59e0b" : null,
          lastUpdated: nowIso,
        },
      });
    }

    if (url.pathname === "/api/universes") {
      const now = Date.now();
      return sendJson(
        Array.from(universes.values()).map((u) => ({
          id: u.id,
          protocol: u.protocol,
          universe: u.universe,
          net: u.net,
          subnet: u.subnet,
          sourceName: u.sourceName,
          sourceIp: u.sourceIp,
          priority: u.priority,
          fps: u.fps,
          packetCount: u.packetCount,
          activeChannels: u.channels.filter((v) => v > 0).length,
          peakValue: Math.max(...u.channels),
          previewChannels: Array.from({ length: 32 }, (_, i) => u.channels[i * 8] || 0),
          multicastAddress: u.multicastAddress,
          status: now - u.lastSeenMs < 3000 ? "active" : "stale",
          lastSeen: new Date(u.lastSeenMs).toISOString(),
        })),
      );
    }

    if (url.pathname === "/api/universes/preview-stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      let lastPayload = "";
      let lastSentAt = 0;
      const push = () => {
        const now = Date.now();
        const compact = Array.from(universes.values()).slice(0, 12).map((u) => ({
          id: u.id,
          fps: u.fps,
          previewChannels: Array.from({ length: 48 }, (_, i) => u.channels[Math.floor((i * 512) / 48)] || 0),
        }));
        const payload = JSON.stringify(compact);
        if (payload !== lastPayload || now - lastSentAt >= 500) {
          lastPayload = payload;
          lastSentAt = now;
          res.write(`data: ${payload}\n\n`);
        }
      };
      push();
      const timer = setInterval(push, 33);
      req.on("close", () => {
        clearInterval(timer);
        res.end();
      });
      return;
    }

    if (url.pathname.startsWith("/api/universes/") && url.pathname.endsWith("/stream")) {
      const id = decodeURIComponent(url.pathname.slice("/api/universes/".length, -"/stream".length));
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      let lastPayload = "";
      let lastSentAt = 0;
      const push = () => {
        const u = universes.get(id);
        if (!u) return;
        const now = Date.now();
        const payload = JSON.stringify({
          channels: u.channels,
          fps: u.fps,
          sequence: u.sequence,
          priority: u.priority,
        });
        if (payload !== lastPayload || now - lastSentAt >= 500) {
          lastPayload = payload;
          lastSentAt = now;
          res.write(`data: ${payload}\n\n`);
        }
      };
      push();
      const timer = setInterval(push, 33);
      req.on("close", () => {
        clearInterval(timer);
        res.end();
      });
      return;
    }

    if (url.pathname.startsWith("/api/universes/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/universes/".length));
      const u = universes.get(id);
      if (!u) return sendJson({ error: "Not found" }, 404);
      return sendJson({
        id: u.id,
        protocol: u.protocol,
        universe: u.universe,
        net: u.net,
        subnet: u.subnet,
        sourceName: u.sourceName,
        sourceIp: u.sourceIp,
        priority: u.priority,
        fps: u.fps,
        sequence: u.sequence,
        multicastAddress: u.multicastAddress,
        cid: u.cid,
        channels: u.channels,
        senders: Array.from(u.senders.values()),
        lastSeen: new Date(u.lastSeenMs).toISOString(),
      });
    }

    if (url.pathname === "/api/clients") {
      const now = Date.now();
      return sendJson(
        Array.from(clients.values()).map((c) => ({
          ip: c.ip,
          mac: c.mac,
          hostname: c.hostname,
          deviceName: c.deviceName,
          vendor: c.ip === lastLldp?.switchIp ? "Luminex Network Intelligence" : c.vendor,
          model: c.model || (c.ip === lastLldp?.switchIp ? lastLldp?.switchModel : null),
          deviceType: c.deviceType,
          protocols: Array.from(c.protocols),
          isSendingData: c.sendingUniverses.size > 0 && now - c.lastSeenMs < 5000,
          txPacketsPerSec: c.txPacketsPerSec,
          sendingUniverses: Array.from(c.sendingUniverses),
          receivingUniverses: Array.from(c.receivingUniverses),
          hasWebUi: true,
          webUrl: `http://${c.ip}`,
          webPort: 80,
          vlanId: c.vlanId,
          vlanName: c.vlanName,
          switchPort: c.switchPort,
          firmwareVersion: c.firmwareVersion,
          nodeReport: c.nodeReport,
          latencyMs: c.latencyMs,
          discoverySource: c.discoverySource,
          lastSeen: new Date(c.lastSeenMs).toISOString(),
        })),
      );
    }

    if (url.pathname === "/api/clients/scan" && req.method === "POST") {
      await scanLocal();
      return sendJson({ scannedCount: clients.size, activeSenders: Array.from(clients.values()).filter((c) => c.sendingUniverses.size > 0).length, timestamp: new Date().toISOString() });
    }

    if (url.pathname === "/api/luminex/switches") return sendJson(savedSwitches);
    if (url.pathname === "/api/vlans") return sendJson(lastLldp?.vlanId ? [{ vlanId: lastLldp.vlanId, vlanName: lastLldp.vlanName || `VLAN ${lastLldp.vlanId}`, groupId: null, color: "#f59e0b", subnet: "LAN", isCurrent: true, clientCount: clients.size, activeSenderCount: Array.from(clients.values()).filter((c) => c.sendingUniverses.size > 0).length, switchName: lastLldp.switchName, protocols: ["sACN", "Art-Net"] }] : []);
    if (url.pathname === "/api/traffic/timeline") return sendJson([]);
    if (url.pathname === "/api/mac-app/info") {
      const local = readLocalRelease();
      return sendJson({
        appName: "LumenScope for macOS",
        version: local.version,
        supportedArchitectures: ["Apple Silicon (arm64)", "Intel Mac (x64)"],
        downloadUrl: settings.updateServerUrl ? `${String(settings.updateServerUrl).replace(/\/+$/, "")}/api/mac-app/download` : "/api/mac-app/download",
        portsUsed: ["UDP 5568 (sACN)", "UDP 6454 (Art-Net)", "LLDP 0x88CC"],
        vlanDetectionMethods: ["LLDP", "Luminex GigaCore API", "macOS VLAN"],
        setupSteps: [
          `Running natively on macOS (data stored in ${dataDir}).`,
          "Set your team's Update Server URL below to check for new versions whenever this Mac has internet access.",
          "When on an offline show VLAN, update checks fail silently and never interrupt live traffic.",
        ],
      });
    }

    if (url.pathname === "/api/updates/status" && req.method === "GET") {
      const st = lastUpdateStatus || (await checkForUpdates());
      return sendJson(st);
    }

    if (url.pathname === "/api/updates/check" && req.method === "POST") {
      const st = await checkForUpdates();
      return sendJson(st);
    }

    if (url.pathname === "/api/updates/config" && req.method === "POST") {
      const body = await readBodyJson(req);
      settings.updateServerUrl = typeof body.updateServerUrl === "string"
        ? body.updateServerUrl.trim().replace(/\/+$/, "")
        : "";
      writeJsonSafe(settingsPath, settings);
      const st = await checkForUpdates();
      return sendJson(st);
    }

    if (url.pathname === "/api/updates/apply" && req.method === "POST") {
      try {
        const result = await applyUpdate();
        sendJson(result);
        if (onRestart) {
          setTimeout(() => onRestart(), 800);
        }
        return;
      } catch (err) {
        return sendJson({ ok: false, error: err instanceof Error ? err.message : "Update failed" }, 500);
      }
    }

    // Serve built React frontend from desktop/web/
    if (staticDir && fs.existsSync(staticDir)) {
      const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const filePath = path.join(staticDir, reqPath);
      const target = fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(staticDir, "index.html");
      const ext = path.extname(target);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(target).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    close: () => {
      server.close();
      try { sacnSock.close(); } catch {}
      try { artSock.close(); } catch {}
    },
  };
}

module.exports = { startLocalLightingServer };
