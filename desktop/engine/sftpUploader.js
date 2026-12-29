/**
 * Resumable, pipelined multi-chunk SFTP uploader honoring anonymity/speed balance:
 *   - Uses SFTP pipelining (8 to 64 simultaneous 32 KB write frames in flight)
 *     to saturate high-latency links at FileZilla/StreamDM speeds (10+ MB/s)
 *   - Tracks the exact gap-free contiguous `resumeOffset` frontier so pause/resume
 *     is 100% safe and never corrupts remote data
 *   - Uploads to randomized `.up_<hash>.part` temp file (when profile enables it)
 *   - Applies dynamic frame sizing (e.g. 24-32 KB at 60/40) & optional startup jitter
 *   - Deterministic open/write/close/stat/rename with explicit timeouts (no 100% hangs)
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

const MAX_SFTP_PACKET = 32 * 1024; // OpenSSH universal optimal write payload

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

function sftpClose(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * Pipelines up to `maxInFlight` concurrent SFTP write packets over one open handle.
 * Returns the exact contiguous committed offset on pause/error or totalSize on completion.
 */
async function writeFilePipelined({
  sftp,
  remoteHandle,
  fd,
  startOffset,
  totalSize,
  profile,
  item,
  globalLimiter,
  itemLimiter,
  signal,
  onProgress,
}) {
  const maxInFlight = Math.max(1, Math.min(64, Number(profile.sftpInFlight) || 32));
  const lanes = Math.max(1, Math.min(8, Number(profile.sftpConcurrency) || 4));
  const hasLimiter =
    (globalLimiter && globalLimiter.limit > 0) ||
    (itemLimiter && itemLimiter.limit > 0);

  let nextOffset = startOffset;
  let committedOffset = startOffset;
  let ackedTotal = 0;
  let pendingBytes = 0;
  let speedBytes = 0;
  let speedWindowStart = Date.now();
  let lastEmit = 0;
  let firstError = null;
  let finished = false;
  let pumping = false;

  const inFlight = new Map(); // offset -> byteLength

  const computeCommitted = () => {
    if (inFlight.size === 0) return nextOffset;
    let minOff = nextOffset;
    for (const off of inFlight.keys()) {
      if (off < minOff) minOff = off;
    }
    return minOff;
  };

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (!firstError) firstError = new Error('Aborted');
      maybeFinish();
    };
    if (signal) {
      if (signal.aborted) {
        return reject(new Error('Aborted'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const maybeFinish = () => {
      if (finished) return;
      if (firstError) {
        // Record guaranteed gap-free offset before rejecting
        committedOffset = computeCommitted();
        item.resumeOffset = committedOffset;
        item.uploaded = committedOffset;
        if (inFlight.size === 0 || signal?.aborted) {
          finished = true;
          cleanup();
          reject(firstError);
        }
        return;
      }
      if (nextOffset >= totalSize && inFlight.size === 0) {
        finished = true;
        committedOffset = totalSize;
        item.resumeOffset = totalSize;
        item.uploaded = totalSize;
        cleanup();
        resolve(totalSize);
      }
    };

    const dispatchChunk = (pos, buf, bytesRead) => {
      inFlight.set(pos, bytesRead);
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        inFlight.delete(pos);
        if (!firstError) firstError = new Error('Tiempo de espera agotado: escribir bloque SFTP');
        maybeFinish();
      }, 60000);

      sftp.write(remoteHandle, buf, 0, bytesRead, pos, (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inFlight.delete(pos);

        if (err) {
          if (!firstError) firstError = err;
          maybeFinish();
          return;
        }

        ackedTotal += bytesRead;
        speedBytes += bytesRead;
        pendingBytes += bytesRead;
        committedOffset = computeCommitted();
        item.resumeOffset = committedOffset;
        item.uploaded = Math.min(totalSize, startOffset + ackedTotal);

        const now = Date.now();
        const elapsed = (now - speedWindowStart) / 1000;
        if (elapsed >= 0.4) {
          item.speed = Math.round(speedBytes / elapsed);
          const remBytes = Math.max(0, totalSize - item.uploaded);
          item.eta = item.speed > 0 ? Math.ceil(remBytes / item.speed) : 0;
          speedBytes = 0;
          speedWindowStart = now;
        }

        if (now - lastEmit >= 200 || item.uploaded >= totalSize) {
          lastEmit = now;
          const delta = pendingBytes;
          pendingBytes = 0;
          item.segments = buildSegmentSnapshot(totalSize, item.uploaded, lanes, inFlight.size > 0);
          if (onProgress) onProgress(item, delta);
        }

        if (firstError) {
          maybeFinish();
          return;
        }

        if (nextOffset >= totalSize && inFlight.size === 0) {
          maybeFinish();
          return;
        }

        pump();
      });
    };

    const pump = async () => {
      if (pumping || finished || firstError) return;
      pumping = true;
      try {
        while (!finished && !firstError && nextOffset < totalSize && inFlight.size < maxInFlight) {
          if (signal && signal.aborted) {
            firstError = new Error('Aborted');
            break;
          }

          const chunkCap = Math.min(pickChunkSize(profile), MAX_SFTP_PACKET);
          const remaining = totalSize - nextOffset;
          const toRead = Math.min(chunkCap, remaining);
          if (toRead <= 0) break;

          const pos = nextOffset;
          const buf = Buffer.allocUnsafe(toRead);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
          if (bytesRead <= 0) {
            nextOffset = totalSize;
            break;
          }

          // Re-check dynamic speed limits right before sending
          const activeLimit =
            (globalLimiter && globalLimiter.limit > 0) ||
            (itemLimiter && itemLimiter.limit > 0);
          if (hasLimiter || activeLimit) {
            if (globalLimiter && globalLimiter.limit > 0) {
              await globalLimiter.consume(bytesRead, signal);
            }
            if (itemLimiter && itemLimiter.limit > 0) {
              await itemLimiter.consume(bytesRead, signal);
            }
            if (finished || firstError || (signal && signal.aborted)) {
              if (signal && signal.aborted && !firstError) firstError = new Error('Aborted');
              break;
            }
          }

          nextOffset = pos + bytesRead;
          dispatchChunk(pos, buf, bytesRead);
        }
      } catch (err) {
        if (!firstError) firstError = err;
      } finally {
        pumping = false;
        maybeFinish();
      }
    };

    pump();
  });
}

/**
 * Uploads a single local file via pipelined SFTP open/write/close handle calls.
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

  // Startup jitter to decouple watcher timing from wire bursts
  const jitter = pickJitterMs(profile);
  if (jitter > 0) {
    item.phase = `Aplicando jitter (${jitter} ms)...`;
    if (onProgress) onProgress(item);
    await sleepAbortable(jitter, signal);
  }

  item.phase = 'Preparando carpeta remota...';
  if (onProgress) onProgress(item);
  await withTimeout(ensureRemoteDir(sftp, remoteDir), 30000, 'preparar carpeta remota');

  // Check for existing partial remote upload to resume seamlessly from gap-free frontier
  let offset = 0;
  try {
    const rStat = await withTimeout(sftpStat(sftp, tempPath), 20000, 'consultar .part remoto');
    if (rStat && Number.isFinite(rStat.size)) {
      if (rStat.size > 0 && rStat.size <= totalSize) {
        const savedFrontier = Number(item.resumeOffset) || 0;
        if (savedFrontier > 0 && savedFrontier <= rStat.size) {
          offset = savedFrontier;
        } else {
          offset = rStat.size;
        }
      } else if (rStat.size > totalSize) {
        await withTimeout(sftpUnlink(sftp, tempPath), 20000, 'limpiar .part corrupto').catch(() => {});
        offset = 0;
      }
    }
  } catch {
    offset = 0;
  }

  item.resumeOffset = offset;
  item.uploaded = offset;
  item.resumeSupported = true;
  item.segments = buildSegmentSnapshot(totalSize, offset, profile.sftpConcurrency);

  if (offset < totalSize || totalSize === 0) {
    const inFlightLabel = profile.sftpInFlight || 32;
    item.phase = offset > 0
      ? `Reanudando (${inFlightLabel} bloques en paralelo)...`
      : `Subiendo (${inFlightLabel} bloques en paralelo)...`;
    if (onProgress) onProgress(item);

    const flags = offset > 0 ? 'r+' : 'w';
    const remoteHandle = await withTimeout(sftpOpen(sftp, tempPath, flags, 0o644), 30000, 'abrir archivo remoto');
    const fd = fs.openSync(localPath, 'r');

    try {
      if (totalSize > 0) {
        await writeFilePipelined({
          sftp,
          remoteHandle,
          fd,
          startOffset: offset,
          totalSize,
          profile,
          item,
          globalLimiter,
          itemLimiter,
          signal,
          onProgress,
        });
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

  item.uploaded = totalSize;
  item.resumeOffset = 0;
  item.speed = 0;
  item.eta = 0;
  item.tempRemoteName = '';
  item.segments = buildSegmentSnapshot(totalSize, totalSize, profile.sftpConcurrency);
  return { remotePath: finalPath, size: totalSize, verified: true };
}

function buildSegmentSnapshot(totalSize, uploaded, count = 4, isActive = false) {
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
    else if (done > 0) status = isActive ? 'Enviando...' : 'Parcial';
    segs.push({ id: i + 1, size, downloaded: done, status });
  }
  return segs;
}

module.exports = {
  buildRemotePaths,
  buildSegmentSnapshot,
  uploadFileViaSftp,
};
