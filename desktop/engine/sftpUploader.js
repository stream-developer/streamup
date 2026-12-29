/**
 * Resumable, chunk-aware SFTP uploader honoring anonymity/speed balance:
 *   - Uploads to randomized `.up_<hash>.part` temp file (when profile enables it)
 *   - Resumes from remote `.part` byte offset if interrupted
 *   - Applies dynamic chunk sizing & optional startup jitter
 *   - Atomic SFTP RENAME upon 100% completion + size check
 *   - Optional timestamp stripping (does NOT forward local mtime/atime)
 */
const fs = require('fs');
const posixPath = require('path').posix;
const {
  resolvePrivacyProfile,
  randomTempFilename,
  pickChunkSize,
  pickJitterMs,
} = require('./privacyProfile');
const {
  normalizeRemotePath,
  ensureRemoteDir,
  sftpStat,
  sftpRename,
  sftpUnlink,
} = require('./sshTransport');

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Aborted'));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildRemotePaths(item, profile) {
  const rel = String(item.relativePath || item.filename).replace(/\\/g, '/').replace(/^\/+/, '');
  const base = normalizeRemotePath(item.remoteBaseDir || '/');
  const finalPath = normalizeRemotePath(posixPath.join(base, rel));
  const remoteDir = posixPath.dirname(finalPath);

  let tempName = item.tempRemoteName;
  if (!tempName) {
    tempName = profile.randomizeTempName
      ? randomTempFilename(item.filename)
      : `.${posixPath.basename(finalPath)}.part`;
  }
  const tempPath = normalizeRemotePath(posixPath.join(remoteDir, tempName));
  return { remoteDir, finalPath, tempPath, tempName };
}

function openRemoteWriteStream(sftp, remotePath, flags, mode) {
  return sftp.createWriteStream(remotePath, {
    flags,
    mode: mode || 0o644,
    autoClose: true,
  });
}

/**
 * Uploads a single local file via an active SFTP handle.
 */
async function uploadFileViaSftp({
  sftp,
  item,
  settings,
  globalLimiter,
  itemLimiter,
  signal,
  onProgress,
}) {
  const profile = resolvePrivacyProfile(settings.anonymityWeight);
  const localPath = item.localPath;
  if (!fs.existsSync(localPath)) {
    throw new Error('El archivo local ya no existe');
  }
  const localStat = fs.statSync(localPath);
  const totalSize = localStat.size;
  item.totalSize = totalSize;

  const { remoteDir, finalPath, tempPath, tempName } = buildRemotePaths(item, profile);
  item.tempRemoteName = tempName;
  item.remotePath = finalPath;

  // Startup jitter to decouple watcher timing from wire bursts (e.g. 300-1800ms at 60/40)
  const jitter = pickJitterMs(profile);
  if (jitter > 0) {
    item.phase = `Aplicando jitter (${jitter} ms)...`;
    if (onProgress) onProgress(item);
    await sleepAbortable(jitter, signal);
  }

  item.phase = 'Preparando carpeta remota...';
  if (onProgress) onProgress(item);
  await ensureRemoteDir(sftp, remoteDir);

  // Check for existing partial remote upload to resume seamlessly
  let offset = 0;
  try {
    const rStat = await sftpStat(sftp, tempPath);
    if (rStat && Number.isFinite(rStat.size)) {
      if (rStat.size > 0 && rStat.size < totalSize) {
        offset = rStat.size;
      } else if (rStat.size === totalSize && totalSize > 0) {
        offset = totalSize;
      } else if (rStat.size > totalSize) {
        await sftpUnlink(sftp, tempPath).catch(() => {});
        offset = 0;
      }
    }
  } catch {
    offset = 0;
  }

  item.uploaded = offset;
  item.resumeSupported = true;
  item.segments = buildSegmentSnapshot(totalSize, offset, profile.sftpConcurrency);

  if (offset < totalSize || totalSize === 0) {
    item.phase = offset > 0 ? `Reanudando desde ${offset} bytes...` : 'Subiendo datos cifrados...';
    if (onProgress) onProgress(item);

    const flags = offset > 0 ? 'r+' : 'w';
    const ws = sftp.createWriteStream(tempPath, {
      flags,
      start: offset > 0 ? offset : undefined,
      mode: 0o644,
      autoClose: true,
    });

    const fd = fs.openSync(localPath, 'r');
    let sent = offset;
    let speedBytes = 0;
    let speedWindowStart = Date.now();
    let lastEmit = 0;

    try {
      while (sent < totalSize || (totalSize === 0 && sent === 0)) {
        if (signal && signal.aborted) {
          throw new Error('Aborted');
        }

        const chunkCap = pickChunkSize(profile);
        const remaining = totalSize - sent;
        const toRead = totalSize === 0 ? 0 : Math.min(chunkCap, remaining);

        if (toRead === 0) break;

        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, sent);
        if (bytesRead <= 0) break;
        const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);

        if (globalLimiter) await globalLimiter.consume(bytesRead, signal);
        if (itemLimiter) await itemLimiter.consume(bytesRead, signal);

        await new Promise((resolve, reject) => {
          const onError = (err) => reject(err);
          ws.once('error', onError);
          const ok = ws.write(slice, (err) => {
            ws.removeListener('error', onError);
            if (err) return reject(err);
            resolve();
          });
          if (!ok) {
            ws.once('drain', () => {
              ws.removeListener('error', onError);
            });
          }
        });

        sent += bytesRead;
        speedBytes += bytesRead;
        item.uploaded = sent;

        const now = Date.now();
        const elapsed = (now - speedWindowStart) / 1000;
        if (elapsed >= 0.4) {
          item.speed = Math.round(speedBytes / elapsed);
          const remBytes = Math.max(0, totalSize - sent);
          item.eta = item.speed > 0 ? Math.ceil(remBytes / item.speed) : 0;
          speedBytes = 0;
          speedWindowStart = now;
        }

        if (now - lastEmit >= 200 || sent >= totalSize) {
          lastEmit = now;
          item.segments = buildSegmentSnapshot(totalSize, sent, profile.sftpConcurrency);
          if (onProgress) onProgress(item, bytesRead);
        }
      }

      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(() => resolve());
      });
    } catch (err) {
      try { ws.destroy(); } catch {}
      throw err;
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  // Verify remote temporary file size before atomic rename
  item.phase = 'Verificando integridad remota...';
  if (onProgress) onProgress(item);
  const verifyStat = await sftpStat(sftp, tempPath);
  if (verifyStat.size !== totalSize) {
    throw new Error(`Tamaño remoto inconsistente (${verifyStat.size} != ${totalSize})`);
  }

  // Replace existing destination safely if needed, then atomic rename
  item.phase = 'Finalizando archivo (rename atómico)...';
  if (onProgress) onProgress(item);
  try {
    await sftpRename(sftp, tempPath, finalPath);
  } catch {
    await sftpUnlink(sftp, finalPath).catch(() => {});
    await sftpRename(sftp, tempPath, finalPath);
  }

  // Note: When profile.stripTimestamps is true (default at 60/40), we intentionally
  // do NOT call sftp.utimes() so local filesystem timestamps aren't leaked remotely.

  item.uploaded = totalSize;
  item.speed = 0;
  item.eta = 0;
  item.tempRemoteName = '';
  item.segments = buildSegmentSnapshot(totalSize, totalSize, profile.sftpConcurrency);
  return { remotePath: finalPath, size: totalSize, verified: true };
}

function buildSegmentSnapshot(totalSize, uploaded, count = 4) {
  const n = Math.max(1, Math.min(8, Number(count) || 4));
  if (totalSize <= 0) {
    return [{ id: 1, size: 1, downloaded: uploaded >= 0 ? 1 : 0, status: uploaded >= 0 ? 'Completado' : 'En espera' }];
  }
  const partSize = Math.ceil(totalSize / n);
  const segs = [];
  for (let i = 0; i < n; i++) {
    const start = i * partSize;
    const end = Math.min(totalSize, start + partSize);
    const size = Math.max(0, end - start);
    const done = Math.max(0, Math.min(size, uploaded - start));
    let status = 'En espera';
    if (done >= size && size > 0) status = 'Completado';
    else if (done > 0) status = 'Enviando...';
    segs.push({ id: i + 1, size, downloaded: done, status });
  }
  return segs;
}

module.exports = {
  buildRemotePaths,
  buildSegmentSnapshot,
  uploadFileViaSftp,
};
