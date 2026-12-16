const { contextBridge, shell } = require("electron");

contextBridge.exposeInMainWorld("lumenScope", {
  isElectron: true,
  platform: process.platform,
  openExternal: (url) => shell.openExternal(url),
});
