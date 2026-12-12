// src/preload/index.ts
var import_electron = require("electron");
var api = {
  getState: () => import_electron.ipcRenderer.invoke("desktop:get-state"),
  updateSettings: (input) => import_electron.ipcRenderer.invoke("desktop:update-settings", input),
  login: (input) => import_electron.ipcRenderer.invoke("desktop:login", input),
  logout: () => import_electron.ipcRenderer.invoke("desktop:logout"),
  refreshDeviceApproval: () => import_electron.ipcRenderer.invoke("desktop:refresh-approval"),
  pickWatchFolder: () => import_electron.ipcRenderer.invoke("desktop:pick-watch-folder"),
  openWatchFolder: () => import_electron.ipcRenderer.invoke("desktop:open-watch-folder"),
  pickAndEnqueueManualItems: () => import_electron.ipcRenderer.invoke("desktop:pick-manual-items"),
  resolveDedupConflict: (input) => import_electron.ipcRenderer.invoke("desktop:resolve-dedup", input),
  retryJob: (localJobId) => import_electron.ipcRenderer.invoke("desktop:retry-job", localJobId),
  cancelJob: (localJobId) => import_electron.ipcRenderer.invoke("desktop:cancel-job", localJobId),
  clearFinishedJobs: () => import_electron.ipcRenderer.invoke("desktop:clear-finished"),
  onStateChanged: (listener) => {
    const handler = (_event, state) => {
      listener(state);
    };
    import_electron.ipcRenderer.on("desktop:state-changed", handler);
    return () => {
      import_electron.ipcRenderer.removeListener("desktop:state-changed", handler);
    };
  }
};
import_electron.contextBridge.exposeInMainWorld("autofileDesktop", api);
//# sourceMappingURL=preload.cjs.map
