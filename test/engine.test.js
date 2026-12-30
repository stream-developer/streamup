const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  resolvePrivacyProfile,
  randomTempFilename,
  pickChunkSize,
  pickJitterMs,
  redactSensitive,
  computeHostFingerprint,
} = require('../desktop/engine/privacyProfile');
const { Store, detectCategory } = require('../desktop/engine/store');
const { FolderWatcher, parseIgnoreExtensions, shouldIgnoreFile } = require('../desktop/engine/folderWatcher');
const { buildRemotePaths, buildSegmentSnapshot, uploadFileViaSftp } = require('../desktop/engine/sftpUploader');
const { normalizeRemotePath } = require('../desktop/engine/sshTransport');
const { UploadManager } = require('../desktop/engine/uploadManager');
const SpeedLimiter = require('../desktop/engine/speedLimiter');

test('resolvePrivacyProfile defaults to 60% anonymity / 40% speed', () => {
  const p = resolvePrivacyProfile(60);
  assert.equal(p.anonymityWeight, 60);
  assert.equal(p.speedWeight, 40);
  assert.equal(p.strictCiphers, true);
  assert.equal(p.randomizeTempName, true);
  assert.equal(p.stripTimestamps, true);
  assert.equal(p.remoteDnsOnly, true);
  assert.equal(p.maxConcurrentUploads, 2);
  assert.ok(p.jitterMinMs > 0 && p.jitterMaxMs >= p.jitterMinMs);

  const fast = resolvePrivacyProfile(10);
  assert.equal(fast.strictCiphers, false);
  assert.equal(fast.randomizeTempName, false);
  assert.ok(fast.maxConcurrentUploads > p.maxConcurrentUploads);

  const maxAnon = resolvePrivacyProfile(95);
  assert.equal(maxAnon.maxConcurrentUploads, 1);
  assert.equal(maxAnon.disableHistory, true);
});

test('randomTempFilename and chunk/jitter helpers respect bounds', () => {
  const p = resolvePrivacyProfile(60);
  const name1 = randomTempFilename('video.mp4');
  const name2 = randomTempFilename('video.mp4');
  assert.match(name1, /^\.up_[0-9a-f]{20}\.part$/);
  assert.notEqual(name1, name2);

  for (let i = 0; i < 20; i++) {
    const chunk = pickChunkSize(p);
    assert.ok(chunk >= p.chunkMinBytes && chunk <= p.chunkMaxBytes);
    const jitter = pickJitterMs(p);
    assert.ok(jitter >= p.jitterMinMs && jitter <= p.jitterMaxMs);
  }
});

test('redactSensitive masks usernames and IPv4 octets', () => {
  const out = redactSensitive('Error reading C:\\Users\\Alice\\id_ed25519 connecting to 10.20.30.40 and /home/bob/video.mp4');
  assert.ok(!out.includes('Alice'));
  assert.ok(!out.includes('bob'));
  assert.ok(!out.includes('10.20.30.40'));
  assert.ok(out.includes('10.20.x.x'));
});

test('computeHostFingerprint returns SHA256 base64 without padding', () => {
  const fp = computeHostFingerprint(Buffer.from('test-host-key'));
  assert.ok(fp.startsWith('SHA256:'));
  assert.ok(!fp.endsWith('='));
});

test('normalizeRemotePath and buildRemotePaths preserve subdirs and obfuscate temp file', () => {
  assert.equal(normalizeRemotePath('var\\lib\\uploads\\'), '/var/lib/uploads/');
  const p = resolvePrivacyProfile(60);
  const built = buildRemotePaths(
    { filename: 'movie.mp4', relativePath: 'videos/movie.mp4', remoteBaseDir: '/srv/uploads' },
    p
  );
  assert.equal(built.finalPath, '/srv/uploads/videos/movie.mp4');
  assert.equal(built.remoteDir, '/srv/uploads/videos');
  assert.match(built.tempName, /^\.up_[0-9a-f]{20}\.part$/);
});

test('buildSegmentSnapshot splits progress cleanly', () => {
  const segs = buildSegmentSnapshot(1000, 500, 4);
  assert.equal(segs.length, 4);
  assert.equal(segs[0].status, 'Completado');
  assert.equal(segs[1].status, 'Completado');
  assert.equal(segs[2].status, 'En espera');
  assert.equal(segs[3].status, 'En espera');
});

test('detectCategory and ignore extensions work accurately', () => {
  assert.equal(detectCategory('film.mkv'), 'Video');
  assert.equal(detectCategory('track.flac'), 'Music');
  assert.equal(detectCategory('archive.7z'), 'Compressed');
  const ignores = parseIgnoreExtensions('.part, .tmp, .streamdm');
  assert.equal(shouldIgnoreFile('/tmp/a.part', ignores), true);
  assert.equal(shouldIgnoreFile('/tmp/.up_abc123.part', ignores), true);
  assert.equal(shouldIgnoreFile('/tmp/video.mp4', ignores), false);
});

test('Store persists settings and encrypts secrets via codec', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamup-test-'));
  try {
    const codec = {
      encrypt: (s) => `ENC:${Buffer.from(s).toString('base64')}`,
      decrypt: (b) => Buffer.from(b.replace(/^ENC:/, ''), 'base64').toString('utf8'),
    };
    const store = new Store(tmpDir, { secretCodec: codec });
    assert.equal(store.settings.anonymityWeight, 60);
    store.setSecret('target_password', 'super-secret');
    assert.equal(store.getSecret('target_password'), 'super-secret');

    const rawSecrets = fs.readFileSync(path.join(tmpDir, 'secrets.json'), 'utf8');
    assert.ok(!rawSecrets.includes('super-secret'));

    store.setEphemeralSecret('target_password', 'ram-only');
    assert.equal(store.getSecret('target_password'), 'ram-only');
    const rawSecrets2 = fs.readFileSync(path.join(tmpDir, 'secrets.json'), 'utf8');
    assert.ok(!rawSecrets2.includes('ram-only'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FolderWatcher detects stable files and preserves relative path', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamup-watch-'));
  const dataDir = path.join(tmpDir, 'data');
  const srcDir = path.join(tmpDir, 'src');
  fs.mkdirSync(path.join(srcDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'sub', 'clip.mp4'), 'hello');
  fs.writeFileSync(path.join(srcDir, 'sub', 'half.part'), 'ignore');

  const store = new Store(dataDir);
  store.settings.sourceDir = srcDir;
  store.settings.remoteDestDir = '/remote/inbox';
  store.settings.stabilityWaitSec = 0;

  const found = [];
  const watcher = new FolderWatcher({
    store,
    onStableFile: (info) => found.push(info),
  });

  // First scan registers candidate, second scan confirms stability
  watcher.scanOnce();
  assert.equal(found.length, 0);
  watcher.scanOnce();
  assert.equal(found.length, 1);
  assert.equal(found[0].relativePath, 'sub/clip.mp4');
  assert.equal(found[0].remoteBaseDir, '/remote/inbox');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SpeedLimiter allows unlimited mode instantly', async () => {
  const lim = new SpeedLimiter(0);
  const start = Date.now();
  await lim.consume(1024 * 1024);
  assert.ok(Date.now() - start < 100);
});

test('uploadFileViaSftp uses deterministic open/write/close/stat/rename', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamup-sftp-'));
  const localFile = path.join(tmpDir, 'sample.mp4');
  const payload = Buffer.alloc(150 * 1024, 0x42);
  fs.writeFileSync(localFile, payload);

  const calls = [];
  const files = new Map();
  let handleCounter = 1;
  const mockSftp = {
    stat(p, cb) {
      calls.push(`stat:${path.posix.basename(p)}`);
      if (p === '/srv' || p === '/srv/uploads') return cb(null, { size: 0 });
      if (files.has(p)) return cb(null, { size: files.get(p).length });
      cb(new Error('ENOENT'));
    },
    mkdir(p, cb) {
      calls.push(`mkdir:${p}`);
      cb(null);
    },
    open(p, flags, mode, cb) {
      calls.push(`open:${flags}`);
      if (flags === 'w') files.set(p, Buffer.alloc(0));
      cb(null, { id: handleCounter++, path: p });
    },
    write(handle, buf, off, len, pos, cb) {
      calls.push('write');
      const cur = files.get(handle.path) || Buffer.alloc(0);
      const next = Buffer.alloc(Math.max(cur.length, pos + len));
      cur.copy(next);
      buf.copy(next, pos, off, off + len);
      files.set(handle.path, next);
      cb(null);
    },
    close(handle, cb) {
      calls.push('close');
      cb(null);
    },
    rename(oldP, newP, cb) {
      calls.push('rename');
      files.set(newP, files.get(oldP));
      files.delete(oldP);
      cb(null);
    },
    unlink(p, cb) {
      files.delete(p);
      cb(null);
    },
  };

  try {
    const item = {
      filename: 'sample.mp4',
      localPath: localFile,
      relativePath: 'sample.mp4',
      remoteBaseDir: '/srv/uploads',
      tempRemoteName: '',
    };
    const res = await uploadFileViaSftp({
      sftp: mockSftp,
      item,
      settings: { anonymityWeight: 20 }, // 0 jitter for fast deterministic test
      signal: new AbortController().signal,
    });
    assert.equal(res.verified, true);
    assert.equal(res.size, payload.length);
    assert.equal(files.get('/srv/uploads/sample.mp4').length, payload.length);
    assert.equal(item.tempRemoteName, '');
    assert.ok(calls.includes('open:w'));
    assert.ok(calls.includes('close'));
    assert.ok(calls.includes('rename'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('uploadFileViaSftp pipelines concurrent writes with byte-for-byte integrity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamup-pipe-'));
  const localFile = path.join(tmpDir, 'large.bin');
  const payload = Buffer.alloc(1024 * 1024); // 1 MB = 32 chunks of 32 KB
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  fs.writeFileSync(localFile, payload);

  const files = new Map();
  let inFlightNow = 0;
  let maxInFlight = 0;
  const mockSftp = {
    stat(p, cb) {
      if (p === '/srv' || p === '/srv/uploads') return cb(null, { size: 0 });
      if (files.has(p)) return cb(null, { size: files.get(p).length });
      cb(new Error('ENOENT'));
    },
    mkdir(p, cb) { cb(null); },
    open(p, flags, mode, cb) {
      if (flags === 'w') files.set(p, Buffer.alloc(0));
      cb(null, { path: p });
    },
    write(handle, buf, off, len, pos, cb) {
      inFlightNow++;
      if (inFlightNow > maxInFlight) maxInFlight = inFlightNow;
      setTimeout(() => {
        const cur = files.get(handle.path) || Buffer.alloc(0);
        const next = Buffer.alloc(Math.max(cur.length, pos + len));
        cur.copy(next);
        buf.copy(next, pos, off, off + len);
        files.set(handle.path, next);
        inFlightNow--;
        cb(null);
      }, 30); // simulate 30 ms RTT per packet
    },
    close(handle, cb) { cb(null); },
    rename(oldP, newP, cb) {
      files.set(newP, files.get(oldP));
      files.delete(oldP);
      cb(null);
    },
    unlink(p, cb) { files.delete(p); cb(null); },
  };

  try {
    const start = Date.now();
    const res = await uploadFileViaSftp({
      sftp: mockSftp,
      item: {
        filename: 'large.bin',
        localPath: localFile,
        relativePath: 'large.bin',
        remoteBaseDir: '/srv/uploads',
        tempRemoteName: '',
      },
      settings: { anonymityWeight: 40 }, // 48 in-flight slots, 0 jitter possible max
      signal: new AbortController().signal,
    });
    const elapsedMs = Date.now() - start;
    // Sequential 32 x 30ms would take >= 960ms; pipelined finishes in ~40-500ms!
    assert.equal(res.verified, true);
    assert.ok(maxInFlight >= 16, `Expected pipelining >= 16, got ${maxInFlight}`);
    assert.ok(elapsedMs < 800, `Expected pipelined speed < 800ms, got ${elapsedMs}ms`);
    assert.ok(files.get('/srv/uploads/large.bin').equals(payload));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UploadManager enforces FileZilla-style maxSimultaneousUploads=1 with dedicated sessions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamup-queue-'));
  const dataDir = path.join(tmpDir, 'data');
  const filePaths = [];
  for (let i = 0; i < 5; i++) {
    const fp = path.join(tmpDir, `video${i}.mp4`);
    fs.writeFileSync(fp, `data-${i}`);
    filePaths.push(fp);
  }

  const store = new Store(dataDir);
  store.settings.maxSimultaneousUploads = 1;
  store.settings.remoteDestDir = '/srv/uploads';
  store.settings.maxRetries = 1;
  store.settings.retryIntervalSec = 1;

  let activeSessions = 0;
  let maxActiveSessions = 0;
  let totalSessionsOpened = 0;
  let totalSessionsClosed = 0;

  const um = new UploadManager(store, {
    sessionFactory: async () => {
      activeSessions++;
      totalSessionsOpened++;
      if (activeSessions > maxActiveSessions) maxActiveSessions = activeSessions;
      return {
        sftp: {},
        transportLabel: 'Mock SFTP',
        profile: resolvePrivacyProfile(60),
        close: () => {
          activeSessions--;
          totalSessionsClosed++;
        },
      };
    },
    uploaderFn: async ({ item }) => {
      await new Promise((r) => setTimeout(r, 25));
      item.uploaded = item.totalSize;
      return { remotePath: `/srv/uploads/${item.filename}`, size: item.totalSize, verified: true };
    },
  });

  try {
    // Enqueue 5 files immediately (just like FolderWatcher detecting 5 videos)
    for (const fp of filePaths) {
      um.addUpload({ localPath: fp, startNow: true });
    }
    assert.equal(um.activeControllers.size, 1);
    assert.equal(store.uploads.filter((u) => u.status === 'Queued').length, 4);

    // Wait for all 5 to complete sequentially
    for (let i = 0; i < 60; i++) {
      if (store.uploads.every((u) => u.status === 'Complete')) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(store.uploads.filter((u) => u.status === 'Complete').length, 5);
    assert.equal(maxActiveSessions, 1);
    assert.equal(totalSessionsOpened, 5);
    assert.equal(totalSessionsClosed, 5);
  } finally {
    um.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
