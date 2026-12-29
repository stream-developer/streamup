/**
 * Computes effective anonymity/security vs. speed parameters from a single
 * 0..100 anonymityWeight slider (default: 60% anonymity / 40% speed).
 */
const crypto = require('crypto');

const AVAILABLE_CIPHERS = new Set(crypto.getCiphers());

function filterSupportedCiphers(list) {
  const c = AVAILABLE_CIPHERS;
  return list.filter((sshCipher) => {
    if (sshCipher === 'chacha20-poly1305@openssh.com') {
      return c.has('chacha20') && c.has('chacha20-poly1305');
    }
    if (sshCipher === 'aes256-gcm@openssh.com') return AVAILABLE_CIPHERS.has('aes-256-gcm');
    if (sshCipher === 'aes128-gcm@openssh.com') return AVAILABLE_CIPHERS.has('aes-128-gcm');
    if (sshCipher === 'aes256-ctr') return AVAILABLE_CIPHERS.has('aes-256-ctr');
    if (sshCipher === 'aes192-ctr') return AVAILABLE_CIPHERS.has('aes-192-ctr');
    if (sshCipher === 'aes128-ctr') return AVAILABLE_CIPHERS.has('aes-128-ctr');
    return true;
  });
}

const HARDENED_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group14-sha256',
  ],
  cipher: filterSupportedCiphers([
    'chacha20-poly1305@openssh.com',
    'aes256-gcm@openssh.com',
    'aes128-gcm@openssh.com',
    'aes256-ctr',
    'aes192-ctr',
    'aes128-ctr',
  ]),
  hmac: [
    'hmac-sha2-256-etm@openssh.com',
    'hmac-sha2-512-etm@openssh.com',
    'hmac-sha2-256',
    'hmac-sha2-512',
  ],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'rsa-sha2-512',
    'rsa-sha2-256',
  ],
  compress: ['none'], // Disable compression to reduce CRIME/BREACH-style size leaks
};

const STRICT_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
  ],
  cipher: filterSupportedCiphers([
    'aes256-gcm@openssh.com',
    'aes128-gcm@openssh.com',
    'chacha20-poly1305@openssh.com',
  ]),
  hmac: [
    'hmac-sha2-256-etm@openssh.com',
    'hmac-sha2-512-etm@openssh.com',
  ],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'rsa-sha2-512',
  ],
  compress: ['none'],
};

function clampWeight(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 60;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * Translates anonymityWeight (0 = max speed, 100 = max anonymity) into concrete
 * runtime settings. Default 60 = 60% anonymity / 40% speed.
 */
function resolvePrivacyProfile(anonymityWeight = 60) {
  const anon = clampWeight(anonymityWeight);
  const speed = 100 - anon;

  if (anon >= 80) {
    return {
      anonymityWeight: anon,
      speedWeight: speed,
      label: 'Sigilo Máximo',
      strictCiphers: true,
      algorithms: STRICT_ALGORITHMS,
      maxConcurrentUploads: 1,
      sftpConcurrency: 4,
      sftpInFlight: 8,
      chunkMinBytes: 16 * 1024,
      chunkMaxBytes: 32 * 1024,
      jitterMinMs: 800,
      jitterMaxMs: 3200,
      randomizeTempName: true,
      stripTimestamps: true,
      idleDisconnectMs: 5000,
      disableHistory: true,
      secureDeletePasses: 1,
      killSwitchDefault: true,
      remoteDnsOnly: true,
    };
  }

  if (anon >= 55) {
    // Includes the default 60% anonymity / 40% speed profile
    // Uses 32 pipelined SFTP writes (24-32 KB varied frames) to reach FileZilla-like speeds
    // inside the strict AES-256-GCM encrypted tunnel without weakening anonymity.
    return {
      anonymityWeight: anon,
      speedWeight: speed,
      label: 'Equilibrio Sigilo (60/40)',
      strictCiphers: true,
      algorithms: STRICT_ALGORITHMS,
      maxConcurrentUploads: 2,
      sftpConcurrency: 4,
      sftpInFlight: 32,
      chunkMinBytes: 24 * 1024,
      chunkMaxBytes: 32 * 1024,
      jitterMinMs: 300,
      jitterMaxMs: 1800,
      randomizeTempName: true,
      stripTimestamps: true,
      idleDisconnectMs: 15000,
      disableHistory: false,
      secureDeletePasses: 1,
      killSwitchDefault: true,
      remoteDnsOnly: true,
    };
  }

  if (anon >= 30) {
    return {
      anonymityWeight: anon,
      speedWeight: speed,
      label: 'Velocidad Segura',
      strictCiphers: false,
      algorithms: HARDENED_ALGORITHMS,
      maxConcurrentUploads: 3,
      sftpConcurrency: 6,
      sftpInFlight: 48,
      chunkMinBytes: 32 * 1024,
      chunkMaxBytes: 32 * 1024,
      jitterMinMs: 0,
      jitterMaxMs: 400,
      randomizeTempName: true,
      stripTimestamps: false,
      idleDisconnectMs: 45000,
      disableHistory: false,
      secureDeletePasses: 0,
      killSwitchDefault: true,
      remoteDnsOnly: true,
    };
  }

  return {
    anonymityWeight: anon,
    speedWeight: speed,
    label: 'Velocidad Máxima',
    strictCiphers: false,
    algorithms: HARDENED_ALGORITHMS,
    maxConcurrentUploads: 4,
    sftpConcurrency: 8,
    sftpInFlight: 64,
    chunkMinBytes: 32 * 1024,
    chunkMaxBytes: 32 * 1024,
    jitterMinMs: 0,
    jitterMaxMs: 0,
    randomizeTempName: false,
    stripTimestamps: false,
    idleDisconnectMs: 120000,
    disableHistory: false,
    secureDeletePasses: 0,
    killSwitchDefault: true,
    remoteDnsOnly: false,
  };
}

function randomTempFilename(originalName) {
  const hash = crypto.randomBytes(10).toString('hex');
  return `.up_${hash}.part`;
}

function pickChunkSize(profile) {
  const min = profile.chunkMinBytes;
  const max = profile.chunkMaxBytes;
  if (max <= min) return min;
  // Align to 4KB blocks for clean disk/network IO while varying packet sizing
  const steps = Math.max(1, Math.floor((max - min) / 4096));
  const pick = crypto.randomInt(0, steps + 1);
  return min + pick * 4096;
}

function pickJitterMs(profile) {
  const min = profile.jitterMinMs || 0;
  const max = profile.jitterMaxMs || 0;
  if (max <= min) return Math.max(0, min);
  return crypto.randomInt(min, max + 1);
}

function redactSensitive(text) {
  let s = String(text || '');
  // Redact typical Unix/Windows user home directories
  s = s.replace(/([A-Za-z]:\\Users\\)[^\\/\s]+/g, '$1***');
  s = s.replace(/(\/home\/)[^/\s]+/g, '$1***');
  // Redact potential IPv4 addresses in error messages when anonymizing logs
  s = s.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, '$1.$2.x.x');
  return s;
}

function computeHostFingerprint(hostKeyBuf) {
  const digest = crypto.createHash('sha256').update(hostKeyBuf).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

module.exports = {
  HARDENED_ALGORITHMS,
  STRICT_ALGORITHMS,
  clampWeight,
  resolvePrivacyProfile,
  randomTempFilename,
  pickChunkSize,
  pickJitterMs,
  redactSensitive,
  computeHostFingerprint,
};
