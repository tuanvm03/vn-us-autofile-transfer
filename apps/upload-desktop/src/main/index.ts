import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DesktopTransferCoordinator } from './coordinator.js';

let mainWindow: BrowserWindow | null = null;
let coordinator: DesktopTransferCoordinator | null = null;

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    title: 'AutoFile VN → US Upload Client',
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const devServerUrl = process.env['VITE_DEV_SERVER_URL'];
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(join(__dirname, '../dist-renderer/index.html'));
  }

  win.on('closed', () => {
    mainWindow = null;
  });

  return win;
}

function registerIpcHandlers(coord: DesktopTransferCoordinator): void {
  ipcMain.handle('desktop:get-state', () => coord.getState());

  ipcMain.handle('desktop:update-settings', (_e, input) =>
    coord.updateSettings(input),
  );

  ipcMain.handle('desktop:login', (_e, input) => coord.login(input));

  ipcMain.handle('desktop:logout', () => coord.logout());

  ipcMain.handle('desktop:refresh-approval', () =>
    coord.refreshDeviceApproval(),
  );

  ipcMain.handle('desktop:pick-watch-folder', async () => {
    if (!mainWindow) return coord.getState();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Chọn thư mục Outbox tự động gửi hàng sang Mỹ',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!res.canceled && res.filePaths[0]) {
      return coord.updateSettings({ watchFolderPath: res.filePaths[0] });
    }
    return coord.getState();
  });

  ipcMain.handle('desktop:open-watch-folder', async () => {
    const folder = coord.getState().watchFolderPath;
    mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
  });

  ipcMain.handle('desktop:pick-manual-items', async () => {
    if (!mainWindow) return;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Chọn File hoặc Thư mục cần gửi ngay sang Mỹ',
      properties: ['openFile', 'openDirectory', 'multiSelections'],
    });
    if (!res.canceled) {
      for (const itemPath of res.filePaths) {
        await coord.enqueueManualItem(itemPath);
      }
    }
  });

  ipcMain.handle(
    'desktop:resolve-dedup',
    (_e, input: { localJobId: string; action: 'SKIP' | 'FORCE_RESEND' }) =>
      coord.resolveDedupConflict(input.localJobId, input.action),
  );

  ipcMain.handle('desktop:retry-job', (_e, localJobId: string) =>
    coord.retryJob(localJobId),
  );

  ipcMain.handle('desktop:cancel-job', (_e, localJobId: string) =>
    coord.cancelJob(localJobId),
  );

  ipcMain.handle('desktop:clear-finished', () => {
    coord.clearFinishedJobs();
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    coordinator = new DesktopTransferCoordinator({
      dataDir: join(app.getPath('userData'), 'AutoFileVN'),
      onStateChanged: (state) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('desktop:state-changed', state);
        }
      },
    });

    registerIpcHandlers(coordinator);
    mainWindow = createMainWindow();
    await coordinator.initialize();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    if (coordinator) {
      const c = coordinator;
      coordinator = null;
      void c.shutdown();
    }
  });
}
