const { spawn } = require('child_process');

function parseTimeHms(hms) {
  const parts = String(hms || '00:00:00')
    .split(':')
    .map((n) => Number(n) || 0);
  return {
    h: parts[0] || 0,
    m: parts[1] || 0,
    s: parts[2] || 0,
  };
}

function sameMinute(now, hms) {
  const { h, m } = parseTimeHms(hms);
  return now.getHours() === h && now.getMinutes() === m;
}

class Scheduler {
  constructor({ store, uploadManager, onExitApp }) {
    this.store = store;
    this.um = uploadManager;
    this.onExitApp = onExitApp;
    this.timer = null;
    this.lastTriggeredMinute = new Map();
    this.lastRepeatAt = new Map();
  }

  start() {
    if (this.timer) return;
    for (const q of this.store.queues) {
      if (q.startOnStartup) {
        this.startQueue(q.id);
      }
    }
    this.timer = setInterval(() => this.tick(), 5000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getQueues() {
    return this.store.queues;
  }

  createQueue(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Nombre de cola requerido');
    const id = `q_${Date.now().toString(36)}`;
    const q = {
      id,
      name: clean,
      maxConcurrent: 2,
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
    };
    this.store.queues.push(q);
    this.store.saveQueues();
    return q;
  }

  updateQueue(queueId, patch) {
    const q = this.store.queues.find((item) => item.id === queueId);
    if (!q) throw new Error(`Cola no encontrada: ${queueId}`);
    Object.assign(q, patch);
    q.id = queueId;
    this.store.saveQueues();
    return q;
  }

  deleteQueue(queueId) {
    if (queueId === 'main' || queueId === 'sync') {
      throw new Error('Las colas predeterminadas no pueden eliminarse');
    }
    this.store.queues = this.store.queues.filter((q) => q.id !== queueId);
    for (const u of this.store.uploads) {
      if (u.queueId === queueId) u.queueId = 'main';
    }
    this.store.saveQueues();
    this.store.saveUploads();
  }

  startQueue(queueId = 'main') {
    const q = this.store.queues.find((item) => item.id === queueId);
    if (!q) return;
    q.running = true;
    this.store.saveQueues();
    this.um.processQueue(queueId);
  }

  stopQueue(queueId = 'main') {
    const q = this.store.queues.find((item) => item.id === queueId);
    if (!q) return;
    q.running = false;
    this.store.saveQueues();
    for (const u of this.store.uploads) {
      if (u.queueId === queueId && (u.status === 'Uploading' || u.status === 'Connecting' || u.status === 'Queued')) {
        this.um.pauseUpload(u.id);
      }
    }
  }

  async tick() {
    const now = new Date();
    const dayIdx = now.getDay();
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;

    for (const q of this.store.queues) {
      const dayEnabled = !Array.isArray(q.days) || q.days[dayIdx] !== false;

      if (q.startAtEnabled && dayEnabled && sameMinute(now, q.startAtTime)) {
        if (this.lastTriggeredMinute.get(`start:${q.id}`) !== minuteKey) {
          this.lastTriggeredMinute.set(`start:${q.id}`, minuteKey);
          this.startQueue(q.id);
        }
      }

      if (q.mode === 'periodic' && q.repeatEnabled && dayEnabled) {
        const intervalMs = Math.max(60000, ((Number(q.repeatHours) || 0) * 3600 + (Number(q.repeatMinutes) || 0) * 60) * 1000);
        const last = this.lastRepeatAt.get(q.id) || 0;
        if (Date.now() - last >= intervalMs) {
          this.lastRepeatAt.set(q.id, Date.now());
          this.startQueue(q.id);
        }
      }

      if (q.stopAtEnabled && sameMinute(now, q.stopAtTime)) {
        if (this.lastTriggeredMinute.get(`stop:${q.id}`) !== minuteKey) {
          this.lastTriggeredMinute.set(`stop:${q.id}`, minuteKey);
          this.stopQueue(q.id);
        }
      }

      if (q.running) {
        const activeOrPending = this.store.uploads.filter(
          (u) => u.queueId === q.id && (u.status === 'Uploading' || u.status === 'Connecting' || u.status === 'Queued')
        );
        if (activeOrPending.length === 0) {
          q.running = false;
          this.store.saveQueues();
          await this._runQueueCompletionActions(q);
        }
      }
    }
  }

  async _runQueueCompletionActions(q) {
    if (q.shutdownWhenDone) {
      this.executePowerAction(q.shutdownMode || 'shutdown');
      return;
    }
    if (q.exitWhenDone && this.onExitApp) {
      this.onExitApp();
    }
  }

  executePowerAction(mode = 'shutdown') {
    if (process.platform === 'win32') {
      if (mode === 'sleep') {
        spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        }).unref();
      } else if (mode === 'restart') {
        spawn('shutdown', ['/r', '/t', '15'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        }).unref();
      } else {
        spawn('shutdown', ['/s', '/t', '15'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        }).unref();
      }
    } else {
      const cmd = mode === 'sleep' ? 'suspend' : mode === 'restart' ? 'reboot' : 'poweroff';
      spawn('systemctl', [cmd], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
  }
}

module.exports = Scheduler;
