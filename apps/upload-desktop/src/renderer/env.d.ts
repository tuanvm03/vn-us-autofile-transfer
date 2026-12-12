import type { DesktopElectronApi } from '../shared-ipc.js';

declare global {
  interface Window {
    autofileDesktop: DesktopElectronApi;
  }
}

export {};
