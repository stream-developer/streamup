/**
 * Hardened SSH/SFTP transport layer supporting:
 *   - Direct SFTP (modern AEAD ciphers)
 *   - Proxy SOCKS5 / Tor (remote DNS resolution to prevent DNS leaks, .onion compatible)
 *   - ProxyJump / SSH Bastion (nested encrypted tunnel, optionally routed through SOCKS5/Tor)
 *   - Strict Kill-Switch (never falls back to direct connection on proxy/jump failure)
 *   - Host Key Pinning (TOFU + strict SHA-256 fingerprint verification)
 */
const fs = require('fs');
const posixPath = require('path').posix;
const { Client: SshClient } = require('ssh2');
const { SocksClient } = require('socks');
const {
  resolvePrivacyProfile,
  computeHostFingerprint,
} = require('./privacyProfile');

function normalizeRemotePath(p) {
  let s = String(p || '/').replace(/\\/g, '/').trim();
  if (!s.startsWith('/')) s = `/${s}`;
  return posixPath.normalize(s);
}

function buildAuthOptions(cfg, secretResolver, prefix = 'target') {
  const opts = {};
  const mode = cfg.authMode || 'key';
  const secret = secretResolver ? secretResolver(prefix) : {};

  if (mode === 'key') {
    const keyPath = (cfg.keyPath || '').trim();
    if (!keyPath) {
      throw new Error('Ruta de archivo de clave privada no configurada');
    }
    if (!fs.existsSync(keyPath)) {
      throw new Error(`No se encontró el archivo de clave: ${keyPath}`);
    }
    opts.privateKey = fs.readFileSync(keyPath);
    const passphrase = secret.passphrase || cfg.passphrase || '';
    if (passphrase) opts.passphrase = passphrase;
  } else if (mode === 'password') {
    const password = secret.password || cfg.password || '';
    if (!password) {
      throw new Error('Contraseña no configurada para autenticación SSH');
    }
    opts.password = password;
  } else if (mode === 'interactive') {
    opts.tryKeyboard = true;
    const interactiveSecret = secret.password || secret.passphrase || '';
    if (interactiveSecret) opts.password = interactiveSecret;
  } else {
    throw new Error(`Modo de autenticación SSH no soportado: ${mode}`);
  }
  return opts;
}

async function openSocksSocket(proxyCfg, targetHost, targetPort, timeoutMs = 20000) {
  const host = (proxyCfg.host || '127.0.0.1').trim();
  const port = Number(proxyCfg.port) || 9050;
  if (!host || port < 1 || port > 65535) {
    throw new Error('Configuración de proxy SOCKS5/Tor inválida');
  }

  // Note: `socks` uses type 5 with domain string directly in destination.host,
  // performing REMOTE DNS resolution (equivalent to socks5h:// / Tor safe routing).
  const proxy = {
    host,
    port,
    type: 5,
  };
  if (proxyCfg.user) {
    proxy.userId = proxyCfg.user;
    if (proxyCfg.password) proxy.password = proxyCfg.password;
  }

  const info = await SocksClient.createConnection({
    proxy,
    command: 'connect',
    destination: {
      host: String(targetHost).trim(),
      port: Number(targetPort) || 22,
    },
    timeout: timeoutMs,
  });

  const socket = info.socket;
  if (socket && typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }
  return socket;
}

function connectSshClient(config, { hostKeyCheck } = {}) {
  return new Promise((resolve, reject) => {
    const client = new SshClient();
    let settled = false;

    const cleanupError = (err) => {
      if (settled) return;
      settled = true;
      try { client.end(); } catch {}
      try { client.destroy(); } catch {}
      reject(err);
    };

    client.on('ready', () => {
      if (settled) return;
      settled = true;
      resolve(client);
    });

    client.on('error', (err) => cleanupError(err));
    client.on('end', () => {
      if (!settled) cleanupError(new Error('Conexión SSH cerrada antes de autenticarse'));
    });

    if (config.tryKeyboard) {
      client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
        if (config.password) {
          finish(prompts.map(() => config.password));
        } else {
          finish(prompts.map(() => ''));
        }
      });
    }

    const connectOpts = { ...config };
    if (hostKeyCheck) {
      connectOpts.hostVerifier = (key) => {
        try {
          const fp = computeHostFingerprint(key);
          return hostKeyCheck(fp);
        } catch {
          return false;
        }
      };
    }

    try {
      client.connect(connectOpts);
    } catch (err) {
      cleanupError(err);
    }
  });
}

function forwardThroughJump(jumpClient, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    jumpClient.forwardOut('127.0.0.1', 0, String(targetHost).trim(), Number(targetPort) || 22, (err, stream) => {
      if (err) return reject(err);
      resolve(stream);
    });
  });
}

function openSftp(sshClient) {
  return new Promise((resolve, reject) => {
    sshClient.sftp((err, sftp) => {
      if (err) return reject(err);
      resolve(sftp);
    });
  });
}

/**
 * Establishes an SSH + SFTP session honoring transport mode, kill-switch,
 * hardened algorithms, and host key pinning.
 */
async function createSftpSession({
  settings,
  secretResolver,
  onFingerprintObserved,
  timeoutMs = 25000,
}) {
  const profile = resolvePrivacyProfile(settings.anonymityWeight);
  const mode = settings.transportMode || 'direct'; // 'direct' | 'socks5' | 'jump'
  const killSwitch = settings.killSwitch !== false;
  const host = (settings.host || '').trim();
  const port = Number(settings.port) || 22;
  const username = (settings.username || '').trim();

  if (!host) throw new Error('Servidor destino no configurado');
  if (!username) throw new Error('Usuario SSH no configurado');

  const authOpts = buildAuthOptions(settings, secretResolver, 'target');
  let targetSock = null;
  let jumpClient = null;
  let lastTargetFp = '';
  let lastJumpFp = '';

  const useSocks = mode === 'socks5' || (mode === 'jump' && Boolean(settings.jumpViaSocks5));
  const useJump = mode === 'jump';

  const startedAt = Date.now();

  try {
    if (useJump) {
      const jumpHost = (settings.jumpHost || '').trim();
      const jumpPort = Number(settings.jumpPort) || 22;
      const jumpUser = (settings.jumpUsername || '').trim();
      if (!jumpHost || !jumpUser) {
        throw new Error('Configuración de ProxyJump incompleta (servidor o usuario del salto)');
      }

      const jumpAuth = buildAuthOptions(
        {
          authMode: settings.jumpAuthMode || 'key',
          keyPath: settings.jumpKeyPath || settings.keyPath,
        },
        secretResolver,
        'jump'
      );

      let jumpSock = null;
      if (useSocks) {
        try {
          jumpSock = await openSocksSocket(
            {
              host: settings.socksHost,
              port: settings.socksPort,
              user: settings.socksUser,
              password: secretResolver ? secretResolver('socks').password : '',
            },
            jumpHost,
            jumpPort,
            timeoutMs
          );
        } catch (err) {
          throw new Error(`Kill-Switch activo: fallo al conectar con Proxy SOCKS5/Tor (${err.message})`);
        }
      }

      const jumpConnectOpts = {
        username: jumpUser,
        readyTimeout: timeoutMs,
        keepaliveInterval: 15000,
        algorithms: profile.algorithms,
        ...jumpAuth,
      };
      if (jumpSock) {
        jumpConnectOpts.sock = jumpSock;
      } else {
        jumpConnectOpts.host = jumpHost;
        jumpConnectOpts.port = jumpPort;
      }

      const pinnedJumpFp = (settings.jumpPinnedFingerprint || '').trim();
      jumpClient = await connectSshClient(jumpConnectOpts, {
        hostKeyCheck: (fp) => {
          lastJumpFp = fp;
          if (!pinnedJumpFp) return true; // TOFU
          return fp === pinnedJumpFp;
        },
      });

      if (onFingerprintObserved && lastJumpFp) {
        onFingerprintObserved('jump', lastJumpFp);
      }

      try {
        targetSock = await forwardThroughJump(jumpClient, host, port);
      } catch (err) {
        if (killSwitch) {
          throw new Error(`Kill-Switch activo: fallo el túnel ProxyJump hacia el destino (${err.message})`);
        }
        throw err;
      }
    } else if (useSocks) {
      try {
        targetSock = await openSocksSocket(
          {
            host: settings.socksHost,
            port: settings.socksPort,
            user: settings.socksUser,
            password: secretResolver ? secretResolver('socks').password : '',
          },
          host,
          port,
          timeoutMs
        );
      } catch (err) {
        throw new Error(`Kill-Switch activo: fallo al conectar con Proxy SOCKS5/Tor (${err.message}). Sin fallback directo.`);
      }
    }

    const targetConnectOpts = {
      username,
      readyTimeout: timeoutMs,
      keepaliveInterval: 15000,
      algorithms: profile.algorithms,
      ...authOpts,
    };
    if (targetSock) {
      targetConnectOpts.sock = targetSock;
    } else {
      targetConnectOpts.host = host;
      targetConnectOpts.port = port;
    }

    const pinnedTargetFp = (settings.pinnedFingerprint || '').trim();
    const sshClient = await connectSshClient(targetConnectOpts, {
      hostKeyCheck: (fp) => {
        lastTargetFp = fp;
        if (!pinnedTargetFp) return true; // TOFU on first connection
        return fp === pinnedTargetFp;
      },
    });

    if (onFingerprintObserved && lastTargetFp) {
      onFingerprintObserved('target', lastTargetFp);
    }

    const sftp = await openSftp(sshClient);
    const latencyMs = Date.now() - startedAt;

    const close = () => {
      try { sftp.end(); } catch {}
      try { sshClient.end(); } catch {}
      if (jumpClient) {
        try { jumpClient.end(); } catch {}
      }
    };

    const transportLabel =
      mode === 'jump'
        ? useSocks ? 'SOCKS5/Tor → ProxyJump → SFTP' : 'ProxyJump → SFTP'
        : mode === 'socks5'
          ? 'SOCKS5/Tor → SFTP'
          : 'SFTP Directo (Cifrado Estricto)';

    return {
      sshClient,
      sftp,
      jumpClient,
      latencyMs,
      fingerprint: lastTargetFp,
      jumpFingerprint: lastJumpFp,
      transportLabel,
      profile,
      close,
    };
  } catch (err) {
    if (jumpClient) {
      try { jumpClient.end(); } catch {}
    }
    if (targetSock && typeof targetSock.destroy === 'function') {
      try { targetSock.destroy(); } catch {}
    }
    throw err;
  }
}

function sftpStat(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => {
      if (err) return reject(err);
      resolve(stats);
    });
  });
}

function sftpMkdir(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

async function ensureRemoteDir(sftp, remoteDir) {
  const normalized = normalizeRemotePath(remoteDir);
  if (normalized === '/' || normalized === '.') return;

  const parts = normalized.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    try {
      await sftpStat(sftp, current);
    } catch {
      try {
        await sftpMkdir(sftp, current);
      } catch (err) {
        // Ignore race condition if dir was created concurrently
        try {
          await sftpStat(sftp, current);
        } catch {
          throw err;
        }
      }
    }
  }
}

function sftpReaddir(sftp, remoteDir) {
  return new Promise((resolve, reject) => {
    sftp.readdir(normalizeRemotePath(remoteDir), (err, list) => {
      if (err) return reject(err);
      resolve(list || []);
    });
  });
}

function sftpRename(sftp, oldPath, newPath) {
  return new Promise((resolve, reject) => {
    sftp.rename(oldPath, newPath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sftpUnlink(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

module.exports = {
  normalizeRemotePath,
  openSocksSocket,
  createSftpSession,
  sftpStat,
  sftpMkdir,
  ensureRemoteDir,
  sftpReaddir,
  sftpRename,
  sftpUnlink,
};
