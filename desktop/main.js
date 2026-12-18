const { app, BrowserWindow, session, nativeTheme } = require("electron");
const path = require("node:path");
const { startLocalLightingServer } = require("./local-server.js");

nativeTheme.themeSource = "dark";

let mainWindow = null;
let serverHandle = null;

async function createWindow() {
  const port = Number(process.env.LUMEN_PORT || 4789);
  const webDistDir = path.join(__dirname, "web");
  const dataDir = app.getPath("userData");
  serverHandle = await startLocalLightingServer({
    port,
    mode: process.env.LUMEN_MODE || "live",
    staticDir: webDistDir,
    appDir: __dirname,
    dataDir,
    onRestart: () => {
      if (serverHandle) {
        try { serverHandle.close(); } catch {}
      }
      app.relaunch();
      app.exit(0);
    },
  });

  // Allow embedded <webview> to load local HTTP DMX node & Luminex config pages
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    delete headers["x-frame-options"];
    delete headers["X-Frame-Options"];
    callback({ responseHeaders: headers });
  });

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    title: "LumenScope — sACN & Art-Net Monitor",
    backgroundColor: "#0c0e12",
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  const targetUrl = process.env.LUMEN_DEV_URL || `http://127.0.0.1:${port}`;
  await mainWindow.loadURL(targetUrl);

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  if (serverHandle) serverHandle.close();
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
