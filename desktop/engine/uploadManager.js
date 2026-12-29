/**
 * Upload manager coordinating queue processing, SSH session reuse with idle
 * disconnect, wake-lock hooks, post-upload actions, retries, and quota limits.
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
      // Single-pass overwrite capped for huge multi-GB videos to keep SSD/HDD healthy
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

class UploadManager extends EventEmitter {
  constructor(store, { onPowerSaveChange } = {}) {
    super();
    this.store = store;
    this.onPowerSaveChange = onPowerSaveChange || null;
    this.scheduler = null;
    this.globalLimiter = new SpeedLimiter((store.settings.globalSpeedLimitKbps || 0) * 1024);
    this.itemLimiters = new Map();
    this.activeControllers = new Map(); // id -> AbortController
    this.session = null;
    this.sessionPromise = null;
    this.idleTimer = null;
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

  getSettings() {
    return {
      ...this.store.settings,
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
    // Never write raw secret fields into settings.json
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

    // Close cached session if connection/security parameters changed
    const connKeys = [
      'transportMode', 'killSwitch', 'host', 'port', 'username', 'authMode', 'keyPath',
      'pinnedFingerprint', 'socksHost', 'socksPort', 'socksUser',
      'jumpHost', 'jumpPort', 'jumpUsername', 'jumpAuthMode', 'jumpKeyPath',
      'jumpViaSocks5', 'jumpPinnedFingerprint', 'anonymityWeight',
    ];
    const mustResetSession = connKeys.some((k) => Object.prototype.hasOwnProperty.call(cleanPatch, k));

    Object.assign(this.store.settings, cleanPatch);
    this.store.saveSettings();

    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'globalSpeedLimitKbps')) {
      this.globalLimiter.setLimit((Number(cleanPatch.globalSpeedLimitKbps) || 0) * 1024);
    }
    if (mustResetSession) {
      this.closeSession();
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

  _scheduleIdleDisconnect() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.activeControllers.size > 0 || !this.session) return;
    const profile = resolvePrivacyProfile(this.store.settings.anonymityWeight);
    const delay = profile.idleDisconnectMs || 15000;
    this.idleTimer = setTimeout(() => {
      if (this.activeControllers.size === 0) {
        this.closeSession();
      }
    }, delay);
  }

  closeSession() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.session) {
      try { this.session.close(); } catch {}
      this.session = null;
    }
    this.sessionPromise = null;
  }

  async _getSession() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.session) return this.session;
    if (this.sessionPromise) return this.sessionPromise;

    this.sessionPromise = createSftpSession({
      settings: this.store.settings,
      secretResolver: (scope) => this.store.getSecretsForScope(scope),
      onFingerprintObserved: (role, fp) => {
        if (role === 'target' && !this.store.settings.pinnedFingerprint) {
          this.store.settings.pinnedFingerprint = fp;
          this.store.saveSettings();
          this.emit('settings-updated', this.getSettings());
        } else if (role === 'jump' && !this.store.settings.jumpPinnedFingerprint) {
          this.store.settings.jumpPinnedFingerprint = fp;
          this.store.saveSettings();
          this.emit('settings-updated', this.getSettings());
        }
      },
    })
      .then((sess) => {
        this.session = sess;
        this.sessionPromise = null;
        sess.sshClient.on('close', () => {
          if (this.session === sess) this.session = null;
        });
        sess.sshClient.on('error', () => {
          if (this.session === sess) this.session = null;
        });
        return sess;
      })
      .catch((err) => {
        this.sessionPromise = null;
        throw err;
      });

    return this.sessionPromise;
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

    const sess = await createSftpSession({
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
    const sess = await this._getSession();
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
      this._scheduleIdleDisconnect();
    }
  }

  async createRemoteDir(remoteDir) {
    const sess = await this._getSession();
    try {
      await ensureRemoteDir(sess.sftp, remoteDir);
      return true;
    } finally {
      this._scheduleIdleDisconnect();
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

    // Deduplicate active entries for the exact same localPath
    const existing = this.store.uploads.find(
      (u) => u.localPath === localPath && u.status !== 'Complete'
    );
    if (existing) {
      if (startNow && existing.status !== 'Uploading') {
        this.startUpload(existing.id);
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
      ruleName: ruleName || 'Manual',
      category: category || detectCategory(filename),
      queueId,
      totalSize: stat.size,
      uploaded: 0,
      speed: 0,
      eta: 0,
      status: 'Queued',
      phase: 'En cola',
      error: '',
      resumeSupported: true,
      speedLimitKbps: 0,
      retries: 0,
      createdAt: Date.now(),
      lastTryAt: null,
      segments: [],
      shutdownWhenDone: false,
    };

    this.store.uploads.unshift(rec);
    this.store.saveUploads();
    this.emit('upload-added', rec);

    if (startNow) {
      this.startUpload(rec.id);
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

  pauseUpload(id) {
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
    this._scheduleIdleDisconnect();
    return item;
  }

  pauseAll() {
    for (const u of this.store.uploads) {
      if (u.status === 'Uploading' || u.status === 'Connecting' || u.status === 'Queued') {
        this.pauseUpload(u.id);
      }
    }
  }

  deleteUpload(id, deleteLocalFile = false) {
    this.pauseUpload(id);
    const item = this.getUpload(id);
    if (!item) return false;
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

  async startUpload(id) {
    const item = this.getUpload(id);
    if (!item || item.status === 'Complete' || this.activeControllers.has(id)) return item;

    const quota = this.getQuotaStatus();
    if (quota.exceeded) {
      item.status = 'Paused';
      item.phase = 'Cuota de subida alcanzada';
      this.store.saveUploads();
      this.emit('upload-updated', item);
      return item;
    }

    const ctrl = new AbortController();
    this.activeControllers.set(id, ctrl);
    this._updateWakeLock();

    item.status = 'Connecting';
    item.error = '';
    item.phase = 'Abriendo túnel SSH/SFTP...';
    item.lastTryAt = Date.now();
    this.store.saveUploads();
    this.emit('upload-updated', item);

    const itemLimiter = new SpeedLimiter((item.speedLimitKbps || 0) * 1024);
    this.itemLimiters.set(id, itemLimiter);

    (async () => {
      try {
        const sess = await this._getSession();
        if (ctrl.signal.aborted) throw new Error('Aborted');

        item.status = 'Uploading';
        item.phase = `Enviando vía ${sess.transportLabel}...`;
        this.emit('upload-updated', item);

        let tempSaved = Boolean(item.tempRemoteName);
        await uploadFileViaSftp({
          sftp: sess.sftp,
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
          item.status = 'Error';
          item.error = this._sanitizeMsg(err.message);
          item.phase = 'Error';
          item.speed = 0;
          this.store.saveUploads();
          this.emit('upload-updated', item);
          // Reset cached SSH session on transport errors
          this.closeSession();
        }
      } finally {
        this.activeControllers.delete(id);
        this._updateWakeLock();
        this._scheduleIdleDisconnect();
        this.processQueue(item.queueId);
      }
    })();

    return item;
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

  processQueue(queueId = 'main') {
    const profile = resolvePrivacyProfile(this.store.settings.anonymityWeight);
    const q = this.store.queues.find((item) => item.id === queueId);
    const maxConcurrent = q
      ? Math.min(q.maxConcurrent || profile.maxConcurrentUploads, profile.maxConcurrentUploads + 1)
      : profile.maxConcurrentUploads;

    const activeCount = this.store.uploads.filter(
      (u) => u.queueId === queueId && this.activeControllers.has(u.id)
    ).length;

    const slots = Math.max(0, maxConcurrent - activeCount);
    if (slots === 0) return;

    const pending = this.store.uploads.filter(
      (u) => u.queueId === queueId && (u.status === 'Queued' || (q && q.running && u.status === 'Paused'))
    );
    for (const item of pending.slice(0, slots)) {
      this.startUpload(item.id);
    }
  }

  shutdown() {
    for (const [, ctrl] of this.activeControllers) {
      try { ctrl.abort(); } catch {}
    }
    this.activeControllers.clear();
    if (this.store.settings.clearCompletedOnExit) {
      this.store.uploads = this.store.uploads.filter((u) => u.status !== 'Complete');
      this.store.saveUploads();
    }
    this.closeSession();
    this._updateWakeLock();
  }
}

module.exports = {
  UploadManager,
  secureOverwriteAndDelete,
};
