const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('streamup', {
  getState: () => ipcRenderer.invoke('up:get-state'),
  previewPrivacy: (weight) => ipcRenderer.invoke('up:preview-privacy', weight),

  addUpload: (payload) => ipcRenderer.invoke('up:add-upload', payload),
  startUpload: (id) => ipcRenderer.invoke('up:start-upload', id),
  pauseUpload: (id) => ipcRenderer.invoke('up:pause-upload', id),
  pauseAll: () => ipcRenderer.invoke('up:pause-all'),
  deleteUpload: (id, deleteFile = false) => ipcRenderer.invoke('up:delete-upload', { id, deleteFile }),
  deleteCompleted: () => ipcRenderer.invoke('up:delete-completed'),
  setItemSpeedLimit: (id, kbps) => ipcRenderer.invoke('up:set-item-limit', { id, kbps }),
  updateUpload: (id, patch) => ipcRenderer.invoke('up:update-upload', { id, patch }),
  updateSettings: (patch) => ipcRenderer.invoke('up:update-settings', patch),
  setEphemeralSecret: (key, value) => ipcRenderer.invoke('up:set-ephemeral-secret', { key, value }),

  testConnection: (overrideSettings) => ipcRenderer.invoke('up:test-connection', overrideSettings),
  resetFingerprint: (role) => ipcRenderer.invoke('up:reset-fingerprint', role),
  listRemoteDir: (remoteDir) => ipcRenderer.invoke('up:list-remote', remoteDir),
  createRemoteDir: (remoteDir) => ipcRenderer.invoke('up:mkdir-remote', remoteDir),
  scanNow: () => ipcRenderer.invoke('up:scan-now'),
  toggleWatch: (enabled) => ipcRenderer.invoke('up:toggle-watch', enabled),

  getQueues: () => ipcRenderer.invoke('up:queues-get'),
  createQueue: (name) => ipcRenderer.invoke('up:queue-create', name),
  updateQueue: (id, patch) => ipcRenderer.invoke('up:queue-update', { id, patch }),
  deleteQueue: (id) => ipcRenderer.invoke('up:queue-delete', id),
  startQueue: (id) => ipcRenderer.invoke('up:queue-start', id),
  stopQueue: (id) => ipcRenderer.invoke('up:queue-stop', id),

  showInFolder: (filePath) => ipcRenderer.invoke('up:show-in-folder', filePath),
  openPath: (dirPath) => ipcRenderer.invoke('up:open-path', dirPath),
  chooseDirectory: () => ipcRenderer.invoke('up:choose-directory'),
  chooseFile: (options) => ipcRenderer.invoke('up:choose-file', options),

  onUploadAdded: (cb) => ipcRenderer.on('up:upload-added', (_, data) => cb(data)),
  onUploadUpdated: (cb) => ipcRenderer.on('up:upload-updated', (_, data) => cb(data)),
  onUploadProgress: (cb) => ipcRenderer.on('up:upload-progress', (_, data) => cb(data)),
  onUploadRemoved: (cb) => ipcRenderer.on('up:upload-removed', (_, id) => cb(id)),
  onSettingsUpdated: (cb) => ipcRenderer.on('up:settings-updated', (_, data) => cb(data)),
  onWatcherState: (cb) => ipcRenderer.on('up:watcher-state', (_, data) => cb(data)),
});
