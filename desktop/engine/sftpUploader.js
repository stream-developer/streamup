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

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Tiempo de espera agotado: ${label}`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function sftpOpen(sftp, remotePath, flags, mode = 0o644) {
  return new Promise((resolve, reject) => {
    sftp.open(remotePath, flags, mode, (err, handle) => {
      if (err) return reject(err);
      resolve(handle);
    });
  });
}

function sftpWriteChunk(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.write(handle, buffer, offset, length, position, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sftpClose(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * Uploads a single local file via explicit SFTP open/write/close handle calls.
 * Deterministic ACK per chunk avoids ssh2 WriteStream.end() hangs at 100%.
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
  await withTimeout(ensureRemoteDir(sftp, remoteDir), 30000, 'preparar carpeta remota');

  // Check for existing partial remote upload to resume seamlessly
  let offset = 0;
  try {
    const rStat = await withTimeout(sftpStat(sftp, tempPath), 20000, 'consultar .part remoto');
    if (rStat && Number.isFinite(rStat.size)) {
      if (rStat.size > 0 && rStat.size < totalSize) {
        offset = rStat.size;
      } else if (rStat.size === totalSize && totalSize > 0) {
        offset = totalSize;
      } else if (rStat.size > totalSize) {
        await withTimeout(sftpUnlink(sftp, tempPath), 20000, 'limpiar .part corrupto').catch(() => {});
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
    const remoteHandle = await withTimeout(sftpOpen(sftp, tempPath, flags, 0o644), 30000, 'abrir archivo remoto');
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

        // OpenSSH max standard SFTP write packet payload is 32KB-64KB;
        // we read a dynamic chunk per profile and slice cleanly up to 32KB per ACKed frame
        // (or use sftp.write with exact byte offset position).
        const chunkCap = Math.min(pickChunkSize(profile), 64 * 1024);
        const remaining = totalSize - sent;
        const toRead = totalSize === 0 ? 0 : Math.min(chunkCap, remaining);

        if (toRead === 0) break;

        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, sent);
        if (bytesRead <= 0) break;

        if (globalLimiter) await globalLimiter.consume(bytesRead, signal);
        if (itemLimiter) await itemLimiter.consume(bytesRead, signal);

        await withTimeout(
          sftpWriteChunk(sftp, remoteHandle, buf, 0, bytesRead, sent),
          45000,
          'escribir bloque SFTP'
        );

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
    } finally {
      try { fs.closeSync(fd); } catch {}
      await withTimeout(sftpClose(sftp, remoteHandle), 30000, 'cerrar archivo remoto').catch(() => {});
    }
  }

  // Verify remote temporary file size before atomic rename
  item.status = 'Verifying';
  item.speed = 0;
  item.eta = 0;
  item.phase = 'Verificando integridad remota...';
  if (onProgress) onProgress(item);
  const verifyStat = await withTimeout(sftpStat(sftp, tempPath), 30000, 'verificar tamaño remoto');
  if (verifyStat.size !== totalSize) {
    throw new Error(`Tamaño remoto inconsistente (${verifyStat.size} != ${totalSize})`);
  }

  // Replace existing destination safely if needed, then atomic rename
  item.phase = 'Renombrando archivo final...';
  if (onProgress) onProgress(item);
  try {
    await withTimeout(sftpRename(sftp, tempPath, finalPath), 30000, 'renombrar archivo remoto');
  } catch {
    await withTimeout(sftpUnlink(sftp, finalPath), 20000, 'reemplazar archivo destino').catch(() => {});
    await withTimeout(sftpRename(sftp, tempPath, finalPath), 30000, 'renombrar archivo remoto');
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
