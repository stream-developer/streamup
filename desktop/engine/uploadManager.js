/**
 * Upload manager modeled after FileZilla's reliable SFTP queue architecture:
 *   - Strict global simultaneous-transfer limit (default: 1, configurable 1-10)
 *   - Dedicated SSH/SFTP session per active upload (no shared 2MB window deadlock,
 *     isolated from the remote directory browsing session)
 *   - Automatic retry with wait interval and gap-free resume on transient errors
 *   - Wake-lock hooks, post-upload actions, quota limits, and clean shutdown
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const SpeedLimiter = require('./speedLimiter');
const { detectCategory } = require('./store');
const { resolvePrivacyProfile, redactSensitive } = require('./privacyProfile');
const { createSftpSession, sftpReaddir, ensureRemoteDir } = require('./sshTransport');
const { uploadFileViaSftp } = require('./sftpUploader');

function secureOverwriteAndDelete(filePath, passes = 1) {
  if (!fs.existsSync(filePath)) return;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0 && passes > 0 && stat.size <= 512 * 1024 * 1024) {
      const fd = fs.openSync(filePath, 'r+');
      try {
        const chunk = Buffer.alloc(64 * 1024);
        let written = 0;
        while (written < stat.size) {
          crypto.randomFillSync(chunk);
          const toWrite = Math.min(chunk.length, stat.size - written);
          fs.writeSync(fd, chunk, 0, toWrite, written);
          written += toWrite;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Still unlink even if overwrite is unsupported
  }
  fs.unlinkSync(filePath);
}

function clampSimultaneous(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(10, Math.round(n)));
}

class UploadManager extends EventEmitter {
  constructor(store, { onPowerSaveChange, sessionFactory, uploaderFn } = {}) {
    super();
    this.store = store;
    this.onPowerSaveChange = onPowerSaveChange || null;
    this.sessionFactory = sessionFactory || createSftpSession;
    this.uploaderFn = uploaderFn || uploadFileViaSftp;
    this.scheduler = null;
    this.globalLimiter = new SpeedLimiter((store.settings.globalSpeedLimitKbps || 0) * 1024);
    this.itemLimiters = new Map();
    this.activeControllers = new Map(); // id -> AbortController
    this.retryTimers = new Map(); // id -> timeout handle
    // Dedicated browsing session (isolated from active upload sessions, just like FileZilla)
    this.browseSession = null;
    this.browseSessionPromise = null;
    this.browseIdleTimer = null;
  }

  attachScheduler(scheduler) {
    this.scheduler = scheduler;
  }

  getUploads() {
    return this.store.uploads;
  }

  getUpload(id) {
    return this.store.uploads.find((u) => u.id === id) || null;
  }

  getMaxSimultaneous() {
    return clampSimultaneous(this.store.settings.maxSimultaneousUploads ?? 1);
  }

  getSettings() {
    return {
      ...this.store.settings,
      maxSimultaneousUploads: this.getMaxSimultaneous(),
      hasTargetPassword: this.store.hasSecret('target_password'),
      hasTargetPassphrase: this.store.hasSecret('target_passphrase'),
      hasJumpPassword: this.store.hasSecret('jump_password'),
      hasJumpPassphrase: this.store.hasSecret('jump_passphrase'),
      hasSocksPassword: this.store.hasSecret('socks_password'),
      privacyProfile: resolvePrivacyProfile(this.store.settings.anonymityWeight),
    };
  }

  updateSettings(patch) {
    const cleanPatch = { ...patch };
    const secretFields = [
      ['targetPassword', 'target_password'],
      ['targetPassphrase', 'target_passphrase'],
      ['jumpPassword', 'jump_password'],
      ['jumpPassphrase', 'jump_passphrase'],
      ['socksPassword', 'socks_password'],
    ];
    for (const [prop, storeKey] of secretFields) {
      if (Object.prototype.hasOwnProperty.call(cleanPatch, prop)) {
        const val = cleanPatch[prop];
        if (val !== undefined && val !== null) {
          this.store.setSecret(storeKey, val);
        }
        delete cleanPatch[prop];
      }
    }
    delete cleanPatch.hasTargetPassword;
    delete cleanPatch.hasTargetPassphrase;
    delete cleanPatch.hasJumpPassword;
    delete cleanPatch.hasJumpPassphrase;
    delete cleanPatch.hasSocksPassword;
    delete cleanPatch.privacyProfile;

    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'maxSimultaneousUploads')) {
      cleanPatch.maxSimultaneousUploads = clampSimultaneous(cleanPatch.maxSimultaneousUploads);
    }

    const connKeys = [
      'transportMode', 'killSwitch', 'host', 'port', 'username', 'authMode', 'keyPath',
      'pinnedFingerprint', 'socksHost', 'socksPort', 'socksUser',
      'jumpHost', 'jumpPort', 'jumpUsername', 'jumpAuthMode', 'jumpKeyPath',
      'jumpViaSocks5', 'jumpPinnedFingerprint', 'anonymityWeight',
    ];
    const mustResetBrowse = connKeys.some((k) => Object.prototype.hasOwnProperty.call(cleanPatch, k));

    Object.assign(this.store.settings, cleanPatch);
    this.store.saveSettings();

    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'globalSpeedLimitKbps')) {
      this.globalLimiter.setLimit((Number(cleanPatch.globalSpeedLimitKbps) || 0) * 1024);
    }
    if (mustResetBrowse) {
      this.closeBrowseSession();
    }
    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'maxSimultaneousUploads')) {
      this.processAllQueues();
    }

    return this.getSettings();
  }

  getQuotaStatus() {
    const s = this.store.settings;
    const usedBytes = this.store.getUsageBytesInWindow(s.quotaWindowHours || 5);
    const maxBytes = Math.max(1, Number(s.quotaMaxMb) || 2048) * 1024 * 1024;
    return {
      enabled: Boolean(s.quotaEnabled),
      usedBytes,
      maxBytes,
      windowHours: s.quotaWindowHours || 5,
      exceeded: Boolean(s.quotaEnabled && usedBytes >= maxBytes),
    };
  }

  _sanitizeMsg(msg) {
    return this.store.settings.redactLogs ? redactSensitive(msg) : String(msg || '');
  }

  _updateWakeLock() {
    if (!this.onPowerSaveChange) return;
    const shouldHold = Boolean(this.store.settings.preventSleep && this.activeControllers.size > 0);
    this.onPowerSaveChange(shouldHold);
  }

  _scheduleBrowseIdleDisconnect() {
    if (this.browseIdleTimer) clearTimeout(this.browseIdleTimer);
    if (!this.browseSession) return;
    const profile = resolvePrivacyProfile(this.store.settings.anonymityWeight);
    const delay = profile.idleDisconnectMs || 15000;
    this.browseIdleTimer = setTimeout(() => {
      this.closeBrowseSession();
    }, delay);
  }

  closeBrowseSession() {
    if (this.browseIdleTimer) {
      clearTimeout(this.browseIdleTimer);
      this.browseIdleTimer = null;
    }
    if (this.browseSession) {
      try { this.browseSession.close(); } catch {}
      this.browseSession = null;
    }
    this.browseSessionPromise = null;
  }

  closeSession() {
    this.closeBrowseSession();
  }

  _onFingerprint(role, fp) {
    if (role === 'target' && !this.store.settings.pinnedFingerprint) {
      this.store.settings.pinnedFingerprint = fp;
      this.store.saveSettings();
      this.emit('settings-updated', this.getSettings());
    } else if (role === 'jump' && !this.store.settings.jumpPinnedFingerprint) {
      this.store.settings.jumpPinnedFingerprint = fp;
      this.store.saveSettings();
      this.emit('settings-updated', this.getSettings());
    }
  }

  async _openDedicatedSession() {
    return this.sessionFactory({
      settings: this.store.settings,
      secretResolver: (scope) => this.store.getSecretsForScope(scope),
      onFingerprintObserved: (role, fp) => this._onFingerprint(role, fp),
    });
  }

  async _getBrowseSession() {
    if (this.browseIdleTimer) {
      clearTimeout(this.browseIdleTimer);
      this.browseIdleTimer = null;
    }
    if (this.browseSession) return this.browseSession;
    if (this.browseSessionPromise) return this.browseSessionPromise;

    this.browseSessionPromise = this._openDedicatedSession()
      .then((sess) => {
        this.browseSession = sess;
        this.browseSessionPromise = null;
        if (sess.sshClient) {
          sess.sshClient.on('close', () => {
            if (this.browseSession === sess) this.browseSession = null;
          });
          sess.sshClient.on('error', () => {
            if (this.browseSession === sess) this.browseSession = null;
          });
        }
        return sess;
      })
      .catch((err) => {
        this.browseSessionPromise = null;
        throw err;
      });

    return this.browseSessionPromise;
  }

  async testConnection(overrideSettings = null) {
    const cfg = overrideSettings ? { ...this.store.settings, ...overrideSettings } : this.store.settings;
    const tempSecretResolver = (scope) => {
      const base = this.store.getSecretsForScope(scope);
      if (!overrideSettings) return base;
      if (scope === 'target') {
        return {
          password: overrideSettings.targetPassword || base.password,
          passphrase: overrideSettings.targetPassphrase || base.passphrase,
        };
      }
      if (scope === 'jump') {
        return {
          password: overrideSettings.jumpPassword || base.password,
          passphrase: overrideSettings.jumpPassphrase || base.passphrase,
        };
      }
      if (scope === 'socks') {
        return {
          password: overrideSettings.socksPassword || base.password,
        };
      }
      return base;
    };

    const sess = await this.sessionFactory({
      settings: cfg,
      secretResolver: tempSecretResolver,
    });
    try {
      let remoteOk = true;
      let remoteItems = 0;
      const dest = (cfg.remoteDestDir || '').trim();
      if (dest) {
        const list = await sftpReaddir(sess.sftp, dest).catch(() => null);
        if (list === null) remoteOk = false;
        else remoteItems = list.length;
      }
      return {
        ok: true,
        latencyMs: sess.latencyMs,
        fingerprint: sess.fingerprint,
        jumpFingerprint: sess.jumpFingerprint,
        transportLabel: sess.transportLabel,
        remoteDirExists: remoteOk,
        remoteItems,
        profileLabel: sess.profile.label,
      };
    } finally {
      sess.close();
    }
  }

  async listRemoteDir(remoteDir) {
    const sess = await this._getBrowseSession();
    try {
      const list = await sftpReaddir(sess.sftp, remoteDir || '/');
      return list
        .filter((e) => e.filename && e.filename !== '.' && e.filename !== '..')
        .map((e) => ({
          name: e.filename,
          isDir: e.longname ? e.longname.startsWith('d') : (e.attrs && (e.attrs.mode & 0o040000) !== 0),
          size: e.attrs ? e.attrs.size : 0,
        }))
        .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    } finally {
      this._scheduleBrowseIdleDisconnect();
    }
  }

  async createRemoteDir(remoteDir) {
    const sess = await this._getBrowseSession();
    try {
      await ensureRemoteDir(sess.sftp, remoteDir);
      return true;
    } finally {
      this._scheduleBrowseIdleDisconnect();
    }
  }

  addUpload({
    localPath,
    relativePath,
    remoteBaseDir,
    queueId = 'main',
    startNow = true,
    category,
    ruleName,
  }) {
    if (!localPath || !fs.existsSync(localPath)) {
      throw new Error('Archivo local no encontrado');
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile()) {
      throw new Error('La ruta indicada no es un archivo');
    }

    const existing = this.store.uploads.find(
      (u) => u.localPath === localPath && u.status !== 'Complete'
    );
    if (existing) {
      if (startNow && existing.status !== 'Uploading' && existing.status !== 'Connecting') {
        existing.status = 'Queued';
        existing.phase = 'En cola';
        this.store.saveUploads();
        this.emit('upload-updated', existing);
        this.processQueue(existing.queueId);
      }
      return existing;
    }

    const filename = path.basename(localPath);
    const id = `up_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const destBase = (remoteBaseDir || this.store.settings.remoteDestDir || '/').trim();
    const rel = (relativePath || filename).replace(/\\/g, '/');

    const rec = {
      id,
      filename,
      localPath,
      relativePath: rel,
      remoteBaseDir: destBase,
      remotePath: '',
      tempRemoteName: '',
      resumeOffset: 0,
      ruleName: ruleName || 'Manual',
      category: category || detectCategory(filename),
      queueId,
      totalSize: stat.size,
      uploaded: 0,
      speed: 0,
      eta: 0,
      status: startNow ? 'Queued' : 'Paused',
      phase: startNow ? 'En cola' : 'Pausado',
      error: '',
      resumeSupported: true,
      speedLimitKbps: 0,
      retries: 0,
      createdAt: Date.now(),
      lastTryAt: null,
      segments: [],
      shutdownWhenDone: false,
    };

    this.store.uploads.push(rec);
    this.store.saveUploads();
    this.emit('upload-added', rec);

    // Always honor maxSimultaneousUploads via processQueue (never start all at once!)
    if (startNow) {
      this.processQueue(queueId);
    }
    return rec;
  }

  setItemSpeedLimit(id, kbps) {
    const item = this.getUpload(id);
    if (!item) return null;
    item.speedLimitKbps = Math.max(0, Number(kbps) || 0);
    const lim = this.itemLimiters.get(id);
    if (lim) lim.setLimit(item.speedLimitKbps * 1024);
    this.store.saveUploads();
    this.emit('upload-updated', item);
    return item;
  }

  _clearRetryTimer(id) {
    const t = this.retryTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.retryTimers.delete(id);
    }
  }

  pauseUpload(id) {
    this._clearRetryTimer(id);
    const item = this.getUpload(id);
    if (!item) return null;
    const ctrl = this.activeControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      this.activeControllers.delete(id);
    }
    if (item.status !== 'Complete') {
      item.status = 'Paused';
      item.speed = 0;
      item.phase = 'Pausado';
      this.store.saveUploads();
      this.emit('upload-updated', item);
    }
    this._updateWakeLock();
    // Free slot for next queued file
    this.processAllQueues();
    return item;
  }

  pauseAll() {
    for (const u of this.store.uploads) {
      if (
        u.status === 'Uploading' ||
        u.status === 'Connecting' ||
        u.status === 'Verifying' ||
        u.status === 'Queued'
      ) {
        this._clearRetryTimer(u.id);
        const ctrl = this.activeControllers.get(u.id);
        if (ctrl) {
          ctrl.abort();
          this.activeControllers.delete(u.id);
        }
        u.status = 'Paused';
        u.speed = 0;
        u.phase = 'Pausado';
        this.emit('upload-updated', u);
      }
    }
    this.store.saveUploads();
    this._updateWakeLock();
  }

  deleteUpload(id, deleteLocalFile = false) {
    this._clearRetryTimer(id);
    const item = this.getUpload(id);
    if (!item) return false;
    const ctrl = this.activeControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      this.activeControllers.delete(id);
    }
    if (deleteLocalFile && item.localPath && fs.existsSync(item.localPath)) {
      try {
        if (this.store.settings.secureDelete) {
          secureOverwriteAndDelete(item.localPath, 1);
        } else {
          fs.unlinkSync(item.localPath);
        }
      } catch {}
    }
    this.store.uploads = this.store.uploads.filter((u) => u.id !== id);
    this.itemLimiters.delete(id);
    this.store.saveUploads();
    this.emit('upload-removed', id);
    this._updateWakeLock();
    this.processAllQueues();
    return true;
  }

  deleteCompleted() {
    const removedIds = this.store.uploads.filter((u) => u.status === 'Complete').map((u) => u.id);
    this.store.uploads = this.store.uploads.filter((u) => u.status !== 'Complete');
    for (const id of removedIds) {
      this.itemLimiters.delete(id);
      this.emit('upload-removed', id);
    }
    this.store.saveUploads();
  }

  /**
   * Starts an upload if a global slot is free; otherwise enqueues it cleanly.
   */
  startUpload(id, { bypassLimit = false } = {}) {
    const item = this.getUpload(id);
    if (!item || item.status === 'Complete' || this.activeControllers.has(id)) return item;
    this._clearRetryTimer(id);

    const quota = this.getQuotaStatus();
    if (quota.exceeded) {
      item.status = 'Paused';
      item.phase = 'Cuota de subida alcanzada';
      this.store.saveUploads();
      this.emit('upload-updated', item);
      return item;
    }

    const maxGlobal = this.getMaxSimultaneous();
    if (!bypassLimit && this.activeControllers.size >= maxGlobal) {
      item.status = 'Queued';
      item.phase = `En cola (límite: ${maxGlobal} simultánea(s))`;
      item.speed = 0;
      item.eta = 0;
      this.store.saveUploads();
      this.emit('upload-updated', item);
      return item;
    }

    this._launchUploadWorker(item);
    return item;
  }

  _launchUploadWorker(item) {
    const id = item.id;
    const ctrl = new AbortController();
    this.activeControllers.set(id, ctrl);
    this._updateWakeLock();

    item.status = 'Connecting';
    item.error = '';
    item.phase = 'Abriendo sesión SSH dedicada...';
    item.lastTryAt = Date.now();
    this.store.saveUploads();
    this.emit('upload-updated', item);

    const itemLimiter = new SpeedLimiter((item.speedLimitKbps || 0) * 1024);
    this.itemLimiters.set(id, itemLimiter);

    (async () => {
      let dedicatedSession = null;
      try {
        dedicatedSession = await this._openDedicatedSession();
        if (ctrl.signal.aborted) throw new Error('Aborted');

        item.status = 'Uploading';
        item.phase = `Enviando vía ${dedicatedSession.transportLabel}...`;
        this.emit('upload-updated', item);

        let tempSaved = Boolean(item.tempRemoteName);
        await this.uploaderFn({
          sftp: dedicatedSession.sftp,
          item,
          settings: this.store.settings,
          globalLimiter: this.globalLimiter,
          itemLimiter,
          signal: ctrl.signal,
          onProgress: (updated, deltaBytes) => {
            if (!tempSaved && updated.tempRemoteName) {
              tempSaved = true;
              this.store.saveUploads();
            }
            if (deltaBytes) this.store.recordUsageBytes(deltaBytes);
            this.emit('upload-progress', updated);
          },
        });

        item.status = 'Complete';
        item.phase = 'Completado y verificado';
        item.speed = 0;
        item.eta = 0;
        item.retries = 0;
        this.store.saveUsage();
        this.store.saveUploads();
        this.emit('upload-updated', item);

        this._runPostUploadAction(item);

        if (item.shutdownWhenDone && this.scheduler) {
          this.scheduler.executePowerAction('shutdown');
        }
      } catch (err) {
        if (ctrl.signal.aborted || err.message === 'Aborted') {
          if (item.status !== 'Complete') {
            item.status = 'Paused';
            item.phase = 'Pausado';
            item.speed = 0;
            this.store.saveUploads();
            this.emit('upload-updated', item);
          }
        } else {
          const maxRetries = Math.max(0, Number(this.store.settings.maxRetries ?? 5));
          const retryDelaySec = Math.max(1, Number(this.store.settings.retryIntervalSec ?? 5));
          const sanitized = this._sanitizeMsg(err.message);

          if ((item.retries || 0) < maxRetries) {
            item.retries = (item.retries || 0) + 1;
            item.status = 'Queued';
            item.speed = 0;
            item.eta = 0;
            item.error = sanitized;
            item.phase = `Reintento ${item.retries}/${maxRetries} en ${retryDelaySec}s...`;
            this.store.saveUploads();
            this.emit('upload-updated', item);

            const t = setTimeout(() => {
              this.retryTimers.delete(id);
              const stillThere = this.getUpload(id);
              if (stillThere && stillThere.status === 'Queued') {
                this.processQueue(stillThere.queueId);
              }
            }, retryDelaySec * 1000);
            this.retryTimers.set(id, t);
          } else {
            item.status = 'Error';
            item.error = sanitized;
            item.phase = 'Error';
            item.speed = 0;
            this.store.saveUploads();
            this.emit('upload-updated', item);
          }
        }
      } finally {
        if (dedicatedSession) {
          try { dedicatedSession.close(); } catch {}
        }
        this.activeControllers.delete(id);
        this._updateWakeLock();
        this.processAllQueues();
      }
    })();
  }

  _runPostUploadAction(item) {
    const action = this.store.settings.postUploadAction || 'keep';
    if (action === 'keep' || !item.localPath || !fs.existsSync(item.localPath)) return;

    try {
      if (action === 'delete') {
        if (this.store.settings.secureDelete) {
          secureOverwriteAndDelete(item.localPath, 1);
        } else {
          fs.unlinkSync(item.localPath);
        }
      } else if (action === 'move') {
        const archive = (this.store.settings.uploadedArchiveDir || '').trim();
        if (archive) {
          const target = path.join(archive, item.relativePath || item.filename);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(item.localPath, target);
        }
      }
    } catch {
      // Keep original file if archive/delete fails
    }
  }

  processAllQueues() {
    const maxGlobal = this.getMaxSimultaneous();
    while (this.activeControllers.size < maxGlobal) {
      const next = this.store.uploads.find((u) => {
        if (this.activeControllers.has(u.id)) return false;
        if (this.retryTimers.has(u.id)) return false;
        if (u.status === 'Queued') return true;
        const q = this.store.queues.find((item) => item.id === u.queueId);
        return Boolean(q && q.running && u.status === 'Paused');
      });
      if (!next) break;
      this.startUpload(next.id, { bypassLimit: true });
    }
  }

  processQueue(queueId = 'main') {
    const maxGlobal = this.getMaxSimultaneous();
    const q = this.store.queues.find((item) => item.id === queueId);
    const maxQueue = q && q.maxConcurrent ? Math.min(maxGlobal, q.maxConcurrent) : maxGlobal;

    while (this.activeControllers.size < maxGlobal) {
      const activeInQueue = this.store.uploads.filter(
        (u) => u.queueId === queueId && this.activeControllers.has(u.id)
      ).length;
      if (activeInQueue >= maxQueue) break;

      const next = this.store.uploads.find((u) => {
        if (u.queueId !== queueId) return false;
        if (this.activeControllers.has(u.id)) return false;
        if (this.retryTimers.has(u.id)) return false;
        return u.status === 'Queued' || (q && q.running && u.status === 'Paused');
      });
      if (!next) break;
      this.startUpload(next.id, { bypassLimit: true });
    }
  }

  shutdown() {
    for (const [, t] of this.retryTimers) {
      clearTimeout(t);
    }
    this.retryTimers.clear();
    for (const [, ctrl] of this.activeControllers) {
      try { ctrl.abort(); } catch {}
    }
    this.activeControllers.clear();
    if (this.store.settings.clearCompletedOnExit) {
      this.store.uploads = this.store.uploads.filter((u) => u.status !== 'Complete');
      this.store.saveUploads();
    }
    this.closeBrowseSession();
    this._updateWakeLock();
  }
}

module.exports = {
  UploadManager,
  secureOverwriteAndDelete,
  clampSimultaneous,
};
