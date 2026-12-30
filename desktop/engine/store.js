const fs = require('fs');
const path = require('path');

const CATEGORY_MAP = {
  Compressed: ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso'],
  Documents: ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv', '.epub', '.srt', '.ass'],
  Music: ['.mp3', '.flac', '.wav', '.aac', '.ogg', '.m4a', '.opus', '.wma'],
  Programs: ['.exe', '.msi', '.appimage', '.deb', '.rpm', '.dmg', '.sh', '.bat', '.apk'],
  Video: ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.ogv', '.m4v', '.ts', '.m2ts'],
};

function detectCategory(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  for (const [cat, exts] of Object.entries(CATEGORY_MAP)) {
    if (exts.includes(ext)) return cat;
  }
  return 'Other';
}

function defaultSettings() {
  return {
    // Visual & general
    theme: 'dark',
    preventSleep: true,
    globalSpeedLimitKbps: 0,
    maxSimultaneousUploads: 1, // FileZilla-style default (1-10) ideal for large videos
    maxRetries: 5,
    retryIntervalSec: 5,
    quotaEnabled: false,
    quotaMaxMb: 2048,
    quotaWindowHours: 5,

    // Privacy / Speed Balance (default: 60% Anonymity / 40% Speed)
    anonymityWeight: 60,
    redactLogs: true,
    clearCompletedOnExit: false,

    // Connection & Encapsulation
    transportMode: 'direct', // 'direct' | 'socks5' | 'jump'
    killSwitch: true,
    host: '',
    port: 22,
    username: '',
    authMode: 'key', // 'key' | 'password' | 'interactive'
    keyPath: '',
    pinnedFingerprint: '',

    // SOCKS5 / Tor Proxy
    socksHost: '127.0.0.1',
    socksPort: 9050,
    socksUser: '',

    // ProxyJump (Bastion SSH)
    jumpHost: '',
    jumpPort: 22,
    jumpUsername: '',
    jumpAuthMode: 'key',
    jumpKeyPath: '',
    jumpViaSocks5: false,
    jumpPinnedFingerprint: '',

    // Folder Settings (generic for any user)
    sourceDir: '',
    remoteDestDir: '',
    preserveSubdirs: true,
    watchEnabled: false,
    autoStartUploads: true,
    stabilityWaitSec: 5,
    pollIntervalSec: 10,
    ignoreExtensions: '.part,.tmp,.crdownload,.download,.opdownload,.streamdm',

    // Additional optional folder mappings: [{ id, name, sourceDir, remoteDestDir, enabled }]
    folderRules: [],

    // Post-upload actions
    postUploadAction: 'keep', // 'keep' | 'move' | 'delete'
    uploadedArchiveDir: '',
    secureDelete: true,
  };
}

function defaultQueues() {
  return [
    {
      id: 'main',
      name: 'Cola principal de subida',
      maxConcurrent: 1,
      mode: 'one-time',
      startOnStartup: false,
      startAtEnabled: false,
      startAtTime: '23:00:00',
      repeatEnabled: false,
      repeatHours: 2,
      repeatMinutes: 0,
      days: [true, true, true, true, true, true, true],
      stopAtEnabled: false,
      stopAtTime: '07:30:00',
      retries: 10,
      exitWhenDone: false,
      shutdownWhenDone: false,
      shutdownMode: 'shutdown',
      running: false,
    },
    {
      id: 'sync',
      name: 'Cola de sincronización',
      maxConcurrent: 1,
      mode: 'periodic',
      startOnStartup: false,
      startAtEnabled: false,
      startAtTime: '01:00:00',
      repeatEnabled: false,
      repeatHours: 1,
      repeatMinutes: 0,
      days: [true, true, true, true, true, true, true],
      stopAtEnabled: false,
      stopAtTime: '07:30:00',
      retries: 10,
      exitWhenDone: false,
      shutdownWhenDone: false,
      shutdownMode: 'shutdown',
      running: false,
    },
  ];
}

class Store {
  constructor(dataDir, { secretCodec } = {}) {
    this.dataDir = dataDir;
    this.secretCodec = secretCodec || null; // { encrypt(str)->b64, decrypt(b64)->str }
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.uploadsFile = path.join(this.dataDir, 'uploads.json');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.queuesFile = path.join(this.dataDir, 'queues.json');
    this.usageFile = path.join(this.dataDir, 'usage.json');
    this.secretsFile = path.join(this.dataDir, 'secrets.json');

    this.settings = this._readJson(this.settingsFile, defaultSettings());
    this.uploads = this._readJson(this.uploadsFile, []);
    this.queues = this._readJson(this.queuesFile, defaultQueues());
    this.usage = this._readJson(this.usageFile, { events: [] });
    this.secrets = this._readJson(this.secretsFile, {});
    this.ephemeralSecrets = {}; // Never written to disk (used for interactive mode)

    let dirty = false;
    for (const u of this.uploads) {
      if (u.status === 'Uploading' || u.status === 'Connecting' || u.status === 'Verifying') {
        u.status = 'Paused';
        u.speed = 0;
        dirty = true;
      }
    }
    if (dirty) this.saveUploads();
  }

  _readJson(filePath, fallback) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(fallback)) {
          return Array.isArray(parsed) ? parsed : fallback;
        }
        return { ...fallback, ...parsed };
      }
    } catch {
      // ignore corrupt store file
    }
    return fallback;
  }

  _writeJson(filePath, data) {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  saveUploads() {
    this._writeJson(this.uploadsFile, this.uploads);
  }

  saveSettings() {
    this._writeJson(this.settingsFile, this.settings);
  }

  saveQueues() {
    this._writeJson(this.queuesFile, this.queues);
  }

  saveUsage() {
    this._writeJson(this.usageFile, this.usage);
  }

  setSecret(key, value) {
    const clean = String(value || '');
    if (!clean) {
      delete this.secrets[key];
      this._writeJson(this.secretsFile, this.secrets);
      return;
    }
    if (this.secretCodec && this.secretCodec.encrypt) {
      this.secrets[key] = { enc: true, val: this.secretCodec.encrypt(clean) };
    } else {
      // Fallback obfuscation only for headless tests without Electron safeStorage
      this.secrets[key] = { enc: false, val: Buffer.from(clean, 'utf8').toString('base64') };
    }
    this._writeJson(this.secretsFile, this.secrets);
  }

  getSecret(key) {
    if (this.ephemeralSecrets[key]) return this.ephemeralSecrets[key];
    const entry = this.secrets[key];
    if (!entry) return '';
    try {
      if (entry.enc && this.secretCodec && this.secretCodec.decrypt) {
        return this.secretCodec.decrypt(entry.val);
      }
      return Buffer.from(entry.val, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }

  setEphemeralSecret(key, value) {
    if (!value) delete this.ephemeralSecrets[key];
    else this.ephemeralSecrets[key] = String(value);
  }

  hasSecret(key) {
    return Boolean(this.ephemeralSecrets[key] || this.secrets[key]);
  }

  getSecretsForScope(scope) {
    if (scope === 'target') {
      return {
        password: this.getSecret('target_password'),
        passphrase: this.getSecret('target_passphrase'),
      };
    }
    if (scope === 'jump') {
      return {
        password: this.getSecret('jump_password'),
        passphrase: this.getSecret('jump_passphrase'),
      };
    }
    if (scope === 'socks') {
      return {
        password: this.getSecret('socks_password'),
      };
    }
    return {};
  }

  recordUsageBytes(bytes) {
    if (!bytes || bytes <= 0) return;
    const now = Date.now();
    const bucketTs = Math.floor(now / 60000) * 60000;
    const last = this.usage.events[this.usage.events.length - 1];
    if (last && last.ts === bucketTs) {
      last.bytes += bytes;
    } else {
      this.usage.events.push({ ts: bucketTs, bytes });
    }
    const cutoff = now - 72 * 3600 * 1000;
    if (this.usage.events.length > 500) {
      this.usage.events = this.usage.events.filter((e) => e.ts >= cutoff);
    }
  }

  getUsageBytesInWindow(hours) {
    const cutoff = Date.now() - Math.max(1, Number(hours || 1)) * 3600 * 1000;
    let total = 0;
    for (const ev of this.usage.events) {
      if (ev.ts >= cutoff) total += ev.bytes;
    }
    return total;
  }
}

module.exports = {
  Store,
  detectCategory,
  defaultSettings,
  defaultQueues,
};
