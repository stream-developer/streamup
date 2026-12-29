const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  shell,
  dialog,
  nativeImage,
  safeStorage,
  powerSaveBlocker,
} = require('electron');
const { Store } = require('./engine/store');
const { UploadManager } = require('./engine/uploadManager');
const { FolderWatcher } = require('./engine/folderWatcher');
const { resolvePrivacyProfile } = require('./engine/privacyProfile');
const Scheduler = require('./engine/scheduler');

const isSmokeTest = process.argv.includes('--smoke-test');

let mainWindow = null;
let tray = null;
let store = null;
let uploadManager = null;
let folderWatcher = null;
let scheduler = null;
let powerSaveId = null;
let isQuitting = false;

function getDataDir() {
  if (process.env.STREAMUP_DATA_DIR) {
    return process.env.STREAMUP_DATA_DIR;
  }
  return path.join(app.getPath('userData'), 'streamup-data');
}

function buildSecretCodec() {
  return {
    encrypt: (plain) => {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.encryptString(plain).toString('base64');
      }
      return Buffer.from(plain, 'utf8').toString('base64');
    },
    decrypt: (b64) => {
      const buf = Buffer.from(b64, 'base64');
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(buf);
      }
      return buf.toString('utf8');
    },
  };
}

function setWakeLock(active) {
  if (active) {
    if (powerSaveId === null || !powerSaveBlocker.isStarted(powerSaveId)) {
      powerSaveId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } else if (powerSaveId !== null) {
    try { powerSaveBlocker.stop(powerSaveId); } catch {}
    powerSaveId = null;
  }
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 700,
    minWidth: 880,
    minHeight: 540,
    show: !isSmokeTest,
    title: 'StreamUP — Gestor Seguro de Subidas SFTP',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (e) => {
    if (!isQuitting && !isSmokeTest && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  if (isSmokeTest) return;
  const trayPath = path.join(__dirname, 'assets', 'tray.png');
  if (!fs.existsSync(trayPath)) return;
  const img = nativeImage.createFromPath(trayPath);
  tray = new Tray(img);
  tray.setToolTip('StreamUP — Subidas SFTP Seguras');
  const menu = Menu.buildFromTemplate([
    { label: 'Abrir StreamUP', click: () => focusMainWindow() },
    { label: 'Escanear carpeta ahora', click: () => folderWatcher && folderWatcher.scanOnce() },
    { label: 'Pausar todas', click: () => uploadManager && uploadManager.pauseAll() },
    { type: 'separator' },
    {
      label: 'Salir',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => focusMainWindow());
}

function registerIpc() {
  ipcMain.handle('up:get-state', () => ({
    uploads: uploadManager.getUploads(),
    settings: uploadManager.getSettings(),
    queues: scheduler.getQueues(),
    quota: uploadManager.getQuotaStatus(),
    watcherRunning: Boolean(folderWatcher && folderWatcher.running),
    platform: process.platform,
    safeStorageAvailable: Boolean(safeStorage && safeStorage.isEncryptionAvailable()),
  }));

  ipcMain.handle('up:preview-privacy', (_, weight) => resolvePrivacyProfile(weight));

  ipcMain.handle('up:add-upload', (_, payload) => {
    return uploadManager.addUpload(payload);
  });

  ipcMain.handle('up:start-upload', (_, id) => {
    return uploadManager.startUpload(id);
  });

  ipcMain.handle('up:pause-upload', (_, id) => {
    return uploadManager.pauseUpload(id);
  });

  ipcMain.handle('up:pause-all', () => {
    uploadManager.pauseAll();
    return true;
  });

  ipcMain.handle('up:delete-upload', (_, { id, deleteFile }) => {
    return uploadManager.deleteUpload(id, Boolean(deleteFile));
  });

  ipcMain.handle('up:delete-completed', () => {
    uploadManager.deleteCompleted();
    return true;
  });

  ipcMain.handle('up:set-item-limit', (_, { id, kbps }) => {
    return uploadManager.setItemSpeedLimit(id, kbps);
  });

  ipcMain.handle('up:update-upload', (_, { id, patch }) => {
    const item = uploadManager.getUpload(id);
    if (!item) return null;
    Object.assign(item, patch);
    store.saveUploads();
    sendToRenderer('up:upload-updated', item);
    return item;
  });

  ipcMain.handle('up:update-settings', (_, patch) => {
    const updated = uploadManager.updateSettings(patch);
    if (folderWatcher) folderWatcher.start();
    sendToRenderer('up:settings-updated', updated);
    sendToRenderer('up:watcher-state', Boolean(folderWatcher && folderWatcher.running));
    return updated;
  });

  ipcMain.handle('up:set-ephemeral-secret', (_, { key, value }) => {
    store.setEphemeralSecret(key, value);
    return true;
  });

  ipcMain.handle('up:test-connection', async (_, overrideSettings) => {
    return uploadManager.testConnection(overrideSettings || null);
  });

  ipcMain.handle('up:reset-fingerprint', (_, role) => {
    if (role === 'jump') {
      store.settings.jumpPinnedFingerprint = '';
    } else {
      store.settings.pinnedFingerprint = '';
    }
    store.saveSettings();
    const updated = uploadManager.getSettings();
    sendToRenderer('up:settings-updated', updated);
    return updated;
  });

  ipcMain.handle('up:list-remote', async (_, remoteDir) => {
    return uploadManager.listRemoteDir(remoteDir);
  });

  ipcMain.handle('up:mkdir-remote', async (_, remoteDir) => {
    return uploadManager.createRemoteDir(remoteDir);
  });

  ipcMain.handle('up:scan-now', () => {
    if (folderWatcher) folderWatcher.scanOnce();
    return true;
  });

  ipcMain.handle('up:toggle-watch', (_, enabled) => {
    const updated = uploadManager.updateSettings({ watchEnabled: Boolean(enabled) });
    if (folderWatcher) folderWatcher.start();
    sendToRenderer('up:watcher-state', Boolean(folderWatcher && folderWatcher.running));
    return updated;
  });

  ipcMain.handle('up:queues-get', () => scheduler.getQueues());
  ipcMain.handle('up:queue-create', (_, name) => scheduler.createQueue(name));
  ipcMain.handle('up:queue-update', (_, { id, patch }) => scheduler.updateQueue(id, patch));
  ipcMain.handle('up:queue-delete', (_, id) => {
    scheduler.deleteQueue(id);
    return scheduler.getQueues();
  });
  ipcMain.handle('up:queue-start', (_, id) => {
    scheduler.startQueue(id);
    return scheduler.getQueues();
  });
  ipcMain.handle('up:queue-stop', (_, id) => {
    scheduler.stopQueue(id);
    return scheduler.getQueues();
  });

  ipcMain.handle('up:show-in-folder', (_, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    return false;
  });

  ipcMain.handle('up:open-path', async (_, dirPath) => {
    if (dirPath && fs.existsSync(dirPath)) {
      await shell.openPath(dirPath);
      return true;
    }
    return false;
  });

  ipcMain.handle('up:choose-directory', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('up:choose-file', async (_, options = {}) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: options.title || 'Seleccionar archivo',
      properties: ['openFile'],
      filters: options.filters || undefined,
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });
}

async function boot() {
  store = new Store(getDataDir(), { secretCodec: buildSecretCodec() });
  uploadManager = new UploadManager(store, { onPowerSaveChange: setWakeLock });
  scheduler = new Scheduler({
    store,
    uploadManager,
    onExitApp: () => {
      isQuitting = true;
      app.quit();
    },
  });
  uploadManager.attachScheduler(scheduler);

  folderWatcher = new FolderWatcher({
    store,
    onStableFile: (fileInfo) => {
      uploadManager.addUpload({
        localPath: fileInfo.localPath,
        relativePath: fileInfo.relativePath,
        remoteBaseDir: fileInfo.remoteBaseDir,
        ruleName: fileInfo.ruleName,
        queueId: 'main',
        startNow: Boolean(store.settings.autoStartUploads),
      });
    },
  });

  uploadManager.on('upload-added', (item) => sendToRenderer('up:upload-added', item));
  uploadManager.on('upload-updated', (item) => sendToRenderer('up:upload-updated', item));
  uploadManager.on('upload-progress', (item) => sendToRenderer('up:upload-progress', item));
  uploadManager.on('upload-removed', (id) => sendToRenderer('up:upload-removed', id));
  uploadManager.on('settings-updated', (s) => sendToRenderer('up:settings-updated', s));

  scheduler.start();
  folderWatcher.start();
  registerIpc();
  createWindow();
  createTray();

  if (isSmokeTest) {
    console.log('STREAMUP_SMOKE_OK');
    setTimeout(() => {
      isQuitting = true;
      app.quit();
    }, 1500);
  }
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.streamup.app');
}

const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => focusMainWindow());
  app.whenReady().then(boot).catch((err) => {
    console.error('StreamUP boot failed:', err);
    app.exit(1);
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  if (folderWatcher) folderWatcher.stop();
  if (scheduler) scheduler.stop();
  if (uploadManager) uploadManager.shutdown();
  setWakeLock(false);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
