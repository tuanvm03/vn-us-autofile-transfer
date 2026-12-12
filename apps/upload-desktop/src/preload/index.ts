import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { DesktopAppStateDto, DesktopElectronApi } from '../shared-ipc.js';

const api: DesktopElectronApi = {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  updateSettings: (input) => ipcRenderer.invoke('desktop:update-settings', input),
  login: (input) => ipcRenderer.invoke('desktop:login', input),
  logout: () => ipcRenderer.invoke('desktop:logout'),
  refreshDeviceApproval: () => ipcRenderer.invoke('desktop:refresh-approval'),
  pickWatchFolder: () => ipcRenderer.invoke('desktop:pick-watch-folder'),
  openWatchFolder: () => ipcRenderer.invoke('desktop:open-watch-folder'),
  pickAndEnqueueManualItems: () => ipcRenderer.invoke('desktop:pick-manual-items'),
  resolveDedupConflict: (input) =>
    ipcRenderer.invoke('desktop:resolve-dedup', input),
  retryJob: (localJobId) => ipcRenderer.invoke('desktop:retry-job', localJobId),
  cancelJob: (localJobId) => ipcRenderer.invoke('desktop:cancel-job', localJobId),
  clearFinishedJobs: () => ipcRenderer.invoke('desktop:clear-finished'),
  onStateChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, state: DesktopAppStateDto) => {
      listener(state);
    };
    ipcRenderer.on('desktop:state-changed', handler);
    return () => {
      ipcRenderer.removeListener('desktop:state-changed', handler);
    };
  },
};

contextBridge.exposeInMainWorld('autofileDesktop', api);
