const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("__computerOverlay", {
  takeover: () => ipcRenderer.send("computer-overlay:action", "takeover"),
  handback: () => ipcRenderer.send("computer-overlay:action", "handback"),
  resumeAfterUnlock: () => ipcRenderer.send("computer-overlay:action", "resumeAfterUnlock"),
  stop: () => ipcRenderer.send("computer-overlay:action", "stop"),
  onState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = (_e, state) => cb(state);
    ipcRenderer.on("computer-overlay:state", listener);
    return () => ipcRenderer.removeListener("computer-overlay:state", listener);
  },
});
