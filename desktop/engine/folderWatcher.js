/**
 * Cross-platform folder watcher with stability verification.
 * Scans the configured source folder(s) recursively, waits until files stop
 * changing size/mtime for `stabilityWaitSec`, and ignores partial/temp files.
 */
const fs = require('fs');
const path = require('path');

function parseIgnoreExtensions(raw) {
  return new Set(
    String(raw || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.startsWith('.') ? s : `.${s}`))
  );
}

function shouldIgnoreFile(filePath, ignoreSet) {
  const base = path.basename(filePath);
  if (!base) return true;
  if (base.startsWith('.up_') && base.endsWith('.part')) return true;
  if (base === 'Thumbs.db' || base === '.DS_Store' || base === 'desktop.ini') return true;
  const ext = path.extname(base).toLowerCase();
  return ignoreSet.has(ext);
}

function walkDirRecursive(dirPath, results = []) {
  if (!dirPath || !fs.existsSync(dirPath)) return results;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkDirRecursive(full, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

class FolderWatcher {
  constructor({ store, onStableFile }) {
    this.store = store;
    this.onStableFile = onStableFile;
    this.timer = null;
    this.fsWatchers = [];
    this.candidates = new Map(); // filePath -> { size, mtimeMs, stableSince }
    this.dispatched = new Set(); // filePath -> already handed to queue in this watch cycle
    this.running = false;
  }

  getActiveRules() {
    const s = this.store.settings;
    const rules = [];
    if (s.sourceDir && s.remoteDestDir) {
      rules.push({
        id: 'primary',
        name: 'Carpeta principal',
        sourceDir: s.sourceDir,
        remoteDestDir: s.remoteDestDir,
        preserveSubdirs: s.preserveSubdirs !== false,
      });
    }
    if (Array.isArray(s.folderRules)) {
      for (const r of s.folderRules) {
        if (r && r.enabled !== false && r.sourceDir && r.remoteDestDir) {
          rules.push({
            id: r.id || r.name || r.sourceDir,
            name: r.name || path.basename(r.sourceDir),
            sourceDir: r.sourceDir,
            remoteDestDir: r.remoteDestDir,
            preserveSubdirs: r.preserveSubdirs !== false,
          });
        }
      }
    }
    return rules;
  }

  start() {
    this.stop();
    if (!this.store.settings.watchEnabled) return;
    const rules = this.getActiveRules();
    if (rules.length === 0) return;

    this.running = true;
    const pollMs = Math.max(2000, (Number(this.store.settings.pollIntervalSec) || 10) * 1000);

    // Attach lightweight fs.watch hints (works best on Windows/macOS; polling guarantees Linux parity)
    for (const rule of rules) {
      try {
        if (fs.existsSync(rule.sourceDir)) {
          const w = fs.watch(rule.sourceDir, { recursive: process.platform === 'win32' || process.platform === 'darwin' }, () => {
            this._scheduleQuickScan();
          });
          w.on('error', () => {});
          this.fsWatchers.push(w);
        }
      } catch {
        // Fallback solely to polling
      }
    }

    this.timer = setInterval(() => this.scanOnce(), pollMs);
    this.scanOnce();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this._quickScanTimer) {
      clearTimeout(this._quickScanTimer);
      this._quickScanTimer = null;
    }
    for (const w of this.fsWatchers) {
      try { w.close(); } catch {}
    }
    this.fsWatchers = [];
  }

  forgetFile(filePath) {
    this.dispatched.delete(filePath);
    this.candidates.delete(filePath);
  }

  _scheduleQuickScan() {
    if (!this.running || this._quickScanTimer) return;
    this._quickScanTimer = setTimeout(() => {
      this._quickScanTimer = null;
      this.scanOnce();
    }, 1000);
  }

  scanOnce() {
    const s = this.store.settings;
    const rules = this.getActiveRules();
    const ignoreSet = parseIgnoreExtensions(s.ignoreExtensions);
    const stabilityMs = Math.max(0, Number(s.stabilityWaitSec ?? 5)) * 1000;
    const now = Date.now();
    const seen = new Set();

    for (const rule of rules) {
      const files = walkDirRecursive(rule.sourceDir);
      for (const filePath of files) {
        if (shouldIgnoreFile(filePath, ignoreSet)) continue;
        seen.add(filePath);
        if (this.dispatched.has(filePath)) continue;

        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;

        const prev = this.candidates.get(filePath);
        if (!prev || prev.size !== stat.size || prev.mtimeMs !== stat.mtimeMs) {
          this.candidates.set(filePath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            stableSince: now,
          });
          continue;
        }

        if (now - prev.stableSince >= stabilityMs) {
          this.dispatched.add(filePath);
          this.candidates.delete(filePath);
          const relPath = rule.preserveSubdirs
            ? path.relative(rule.sourceDir, filePath).replace(/\\/g, '/')
            : path.basename(filePath);
          if (this.onStableFile) {
            this.onStableFile({
              localPath: filePath,
              relativePath: relPath,
              remoteBaseDir: rule.remoteDestDir,
              ruleName: rule.name,
              size: stat.size,
            });
          }
        }
      }
    }

    // Prune deleted files from tracking maps
    for (const fp of [...this.candidates.keys()]) {
      if (!seen.has(fp)) this.candidates.delete(fp);
    }
    for (const fp of [...this.dispatched]) {
      if (!seen.has(fp)) this.dispatched.delete(fp);
    }
  }
}

module.exports = {
  FolderWatcher,
  parseIgnoreExtensions,
  shouldIgnoreFile,
  walkDirRecursive,
};
