const state = {
  uploads: [],
  settings: {},
  queues: [],
  quota: {},
  watcherRunning: false,
  selectedId: null,
  statusModalId: null,
  statusDetailsOpen: true,
  filter: 'all',
  search: '',
  selectedSchedId: 'main',
  tempRules: [],
  remoteCurrentPath: '/',
  remoteReturnTarget: 'primary', // 'primary' | 'add' | ruleIndex
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n <= 0) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function formatSpeed(bps) {
  const n = Number(bps || 0);
  if (n <= 0) return '';
  return `${formatBytes(n)}/s`;
}

function formatEta(sec) {
  const s = Number(sec || 0);
  if (s <= 0) return '';
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function translateStatus(item) {
  if (item.status === 'Complete') return 'Completado';
  if (item.status === 'Paused') return 'Pausado';
  if (item.status === 'Queued') return item.phase && item.phase.startsWith('Reintento') ? item.phase : 'En cola';
  if (item.status === 'Connecting') return 'Conectando...';
  if (item.status === 'Verifying') return 'Verificando...';
  if (item.status === 'Error') return `Error: ${item.error || 'fallo'}`;
  if (item.status === 'Uploading') {
    if (item.totalSize > 0) {
      const pct = Math.min(100, (item.uploaded / item.totalSize) * 100).toFixed(1);
      return `${pct}%`;
    }
    return item.phase || 'Subiendo...';
  }
  return item.status;
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}

function updateTopPills() {
  const s = state.settings;
  const anon = Number.isFinite(Number(s.anonymityWeight)) ? Number(s.anonymityWeight) : 60;
  const modeMap = {
    direct: 'SFTP Directo',
    socks5: 'SOCKS5/Tor',
    jump: s.jumpViaSocks5 ? 'Tor → ProxyJump' : 'ProxyJump',
  };
  const modeLabel = modeMap[s.transportMode || 'direct'] || 'SFTP';
  const ks = s.killSwitch !== false && s.transportMode !== 'direct' ? ' · KS' : '';
  $('transport-pill').textContent = `🛡 ${modeLabel}${ks} · ${anon}/${100 - anon}`;

  const wp = $('watch-pill');
  const btnW = $('btn-toggle-watch');
  if (state.watcherRunning) {
    wp.textContent = 'Vigilante: Activo';
    wp.classList.add('active');
    btnW.textContent = 'Pausar vigilante';
  } else {
    wp.textContent = 'Vigilante: Inactivo';
    wp.classList.remove('active');
    btnW.textContent = 'Activar vigilante';
  }
}

function getFilteredUploads() {
  return state.uploads.filter((u) => {
    if (state.filter === 'unfinished' && u.status === 'Complete') return false;
    if (state.filter === 'finished' && u.status !== 'Complete') return false;
    if (state.filter.startsWith('cat:')) {
      const cat = state.filter.slice(4);
      if (u.category !== cat) return false;
    }
    if (state.filter.startsWith('queue:')) {
      const qid = state.filter.slice(6);
      if (u.queueId !== qid) return false;
    }
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${u.filename} ${u.localPath || ''} ${u.remotePath || ''} ${u.ruleName || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateCounts() {
  const counts = {
    all: state.uploads.length,
    Compressed: 0,
    Documents: 0,
    Music: 0,
    Programs: 0,
    Video: 0,
    Other: 0,
    unfinished: 0,
    finished: 0,
  };
  for (const u of state.uploads) {
    if (counts[u.category] !== undefined) counts[u.category]++;
    else counts.Other++;
    if (u.status === 'Complete') counts.finished++;
    else counts.unfinished++;
  }
  for (const [k, v] of Object.entries(counts)) {
    const el = $(`cnt-${k}`);
    if (el) el.textContent = String(v);
  }
}

function renderQueueTree() {
  const ul = $('queue-tree');
  ul.innerHTML = '';
  for (const q of state.queues) {
    const li = document.createElement('li');
    const filterKey = `queue:${q.id}`;
    li.className = `tree-item${state.filter === filterKey ? ' active' : ''}`;
    li.dataset.filter = filterKey;
    const count = state.uploads.filter((u) => u.queueId === q.id).length;
    li.innerHTML = `<span>${q.running ? '▶' : '🗂'} ${q.name}</span><span class="tree-count">${count}</span>`;
    li.addEventListener('click', () => selectSidebarFilter(filterKey));
    ul.appendChild(li);
  }
}

function renderTable() {
  updateCounts();
  renderQueueTree();
  updateTopPills();
  const list = getFilteredUploads();
  const tbody = $('uploads-tbody');
  tbody.innerHTML = '';

  let totalSpeed = 0;
  for (const item of list) {
    if (item.status === 'Uploading') totalSpeed += item.speed || 0;
    const tr = document.createElement('tr');
    if (item.id === state.selectedId) tr.classList.add('selected');

    const destInfo = item.remotePath || item.remoteBaseDir || item.ruleName || '-';

    tr.innerHTML = `
      <td title="${item.localPath || item.filename}">${item.filename}</td>
      <td>${item.queueId === 'main' ? 'P' : item.queueId === 'sync' ? 'S' : 'Q'}</td>
      <td>${item.totalSize > 0 ? formatBytes(item.totalSize) : '-'}</td>
      <td><span class="status-badge status-${item.status}">${translateStatus(item)}</span></td>
      <td>${item.status === 'Uploading' ? formatEta(item.eta) : ''}</td>
      <td>${item.status === 'Uploading' ? formatSpeed(item.speed) : ''}</td>
      <td>${formatDate(item.lastTryAt)}</td>
      <td title="${destInfo}">${destInfo}</td>
    `;

    tr.addEventListener('click', () => {
      state.selectedId = item.id;
      renderTable();
    });

    tr.addEventListener('dblclick', () => {
      state.selectedId = item.id;
      openStatusModal(item.id);
    });

    tr.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      state.selectedId = item.id;
      renderTable();
      showContextMenu(e.clientX, e.clientY);
    });

    tbody.appendChild(tr);
  }

  const activeCount = state.uploads.filter((u) => u.status === 'Uploading' || u.status === 'Connecting' || u.status === 'Verifying').length;
  const queuedCount = state.uploads.filter((u) => u.status === 'Queued').length;
  const maxSim = state.settings.maxSimultaneousUploads || 1;
  $('status-summary').textContent = `${list.length} elemento(s) · ${activeCount}/${maxSim} activa(s) · ${queuedCount} en cola`;
  $('status-speed').textContent = `Velocidad total: ${formatSpeed(totalSpeed) || '0 KB/s'}`;

  if (state.statusModalId) {
    const activeItem = state.uploads.find((u) => u.id === state.statusModalId);
    if (activeItem) renderStatusModalContent(activeItem);
  }
}

function selectSidebarFilter(filterKey) {
  state.filter = filterKey;
  document.querySelectorAll('.sidebar .tree-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.filter === filterKey);
  });
  renderTable();
}

function showContextMenu(x, y) {
  const menu = $('context-menu');
  menu.hidden = false;
  menu.style.left = `${Math.min(x, window.innerWidth - 225)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 230)}px`;
}

function hideContextMenu() {
  $('context-menu').hidden = true;
}

function openModal(id) {
  $(id).hidden = false;
}

function closeModal(id) {
  $(id).hidden = true;
  if (id === 'modal-status') state.statusModalId = null;
}

function activateTabGroup(containerSelector, targetPanelId) {
  const container = document.querySelector(containerSelector);
  if (!container) return;
  container.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === targetPanelId);
  });
  const modal = container.closest('.modal');
  if (modal) {
    modal.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === targetPanelId);
    });
  }
}

function openStatusModal(id) {
  const item = state.uploads.find((u) => u.id === id);
  if (!item) return;
  state.statusModalId = id;
  $('st-limit-enabled').checked = (item.speedLimitKbps || 0) > 0;
  $('st-limit-kbps').value = item.speedLimitKbps || 500;
  $('st-done-shutdown').checked = Boolean(item.shutdownWhenDone);
  renderStatusModalContent(item);
  openModal('modal-status');
}

function renderStatusModalContent(item) {
  let pct = 0;
  if (item.status === 'Complete') pct = 100;
  else if (item.totalSize > 0) pct = Math.min(100, (item.uploaded / item.totalSize) * 100);

  $('st-window-title').textContent = `${pct.toFixed(0)}% ${item.filename}`;
  $('st-url').textContent = `${item.localPath}  →  ${item.remotePath || item.remoteBaseDir || '/'}`;
  $('st-status').textContent =
    item.status === 'Uploading' || item.status === 'Connecting'
      ? (item.phase || 'Enviando...')
      : translateStatus(item);
  $('st-size').textContent = item.totalSize > 0 ? formatBytes(item.totalSize) : '-';
  $('st-uploaded').textContent = `${formatBytes(item.uploaded)} (${pct.toFixed(2)}%)`;
  $('st-speed').textContent = formatSpeed(item.speed) || '0 KB/s';
  $('st-eta').textContent = item.status === 'Complete' ? '0 s' : formatEta(item.eta) || '-';
  $('st-resume').textContent = item.resumeSupported ? 'Sí (reanuda .part remoto)' : 'No';
  $('st-progress-bar').style.width = `${pct}%`;

  const pauseBtn = $('st-btn-pause-resume');
  if (item.status === 'Uploading' || item.status === 'Connecting') {
    pauseBtn.textContent = 'Pausar';
    pauseBtn.hidden = false;
  } else if (item.status === 'Complete') {
    pauseBtn.hidden = true;
  } else {
    pauseBtn.textContent = 'Reanudar';
    pauseBtn.hidden = false;
  }

  const segMap = $('st-seg-map');
  const segTbody = $('st-seg-tbody');
  const segs = Array.isArray(item.segments) ? item.segments : [];
  segMap.innerHTML = '';
  segTbody.innerHTML = '';

  if (segs.length === 0) {
    const block = document.createElement('div');
    block.className = 'seg-block';
    block.innerHTML = `<div class="seg-block-fill" style="width:${pct}%"></div>`;
    segMap.appendChild(block);
  } else {
    for (const s of segs) {
      const sPct = s.size > 0 ? Math.min(100, (s.downloaded / s.size) * 100) : item.status === 'Complete' ? 100 : 0;
      const block = document.createElement('div');
      block.className = 'seg-block';
      block.innerHTML = `<div class="seg-block-fill" style="width:${sPct}%"></div>`;
      segMap.appendChild(block);

      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${s.id}</td><td>${formatBytes(s.downloaded)}</td><td>${s.status || '-'}</td>`;
      segTbody.appendChild(tr);
    }
  }
}

function openAddModal() {
  $('add-local-path').value = '';
  $('add-remote-dir').value = state.settings.remoteDestDir || '';
  $('add-category').value = '';
  $('add-queue').value = 'main';
  $('add-note').textContent = '';
  $('add-note').classList.remove('error');
  openModal('modal-add');
}

async function submitAddUpload(startNow) {
  const localPath = $('add-local-path').value.trim();
  if (!localPath) {
    $('add-note').textContent = 'Selecciona un archivo local primero.';
    $('add-note').classList.add('error');
    return;
  }
  try {
    const rec = await window.streamup.addUpload({
      localPath,
      remoteBaseDir: $('add-remote-dir').value.trim() || state.settings.remoteDestDir || '/',
      category: $('add-category').value || undefined,
      queueId: $('add-queue').value || 'main',
      startNow,
    });
    state.selectedId = rec.id;
    closeModal('modal-add');
    await refreshState();
  } catch (err) {
    $('add-note').textContent = err.message;
    $('add-note').classList.add('error');
  }
}

function syncAuthBoxes() {
  const mode = $('opt-auth-mode').value;
  $('opt-auth-key-box').hidden = mode !== 'key';
  $('opt-auth-password-box').hidden = mode !== 'password';
  $('opt-auth-interactive-box').hidden = mode !== 'interactive';
}

function syncTransportBoxes() {
  const mode = $('opt-transport-mode').value;
  $('opt-socks-box').hidden = mode !== 'socks5' && !(mode === 'jump' && $('opt-jump-via-socks').checked);
  $('opt-jump-box').hidden = mode !== 'jump';
}

function syncPostActionBoxes() {
  $('opt-archive-wrap').style.opacity = $('opt-post-action').value === 'move' ? '1' : '0.45';
}

async function renderPrivacyPreview(weight) {
  const p = await window.streamup.previewPrivacy(weight);
  $('priv-label-pill').textContent = `${p.anonymityWeight}% Anonimato / ${p.speedWeight}% Velocidad — ${p.label}`;
  $('priv-metrics-grid').innerHTML = `
    <div><span>Cifrados SSH:</span> <strong>${p.strictCiphers ? 'AEAD Estricto (AES-256-GCM / AES-128-GCM)' : 'Endurecido (AES-GCM / AES-CTR)'}</strong></div>
    <div><span>Subidas paralelas:</span> <strong>${p.maxConcurrentUploads} archivo(s)</strong></div>
    <div><span>Pipeline SFTP:</span> <strong>${p.sftpInFlight || 32} bloques en paralelo</strong></div>
    <div><span>Tamaño de bloque:</span> <strong>${Math.round(p.chunkMinBytes / 1024)}–${Math.round(p.chunkMaxBytes / 1024)} KB</strong></div>
    <div><span>Jitter inicial:</span> <strong>${p.jitterMinMs}–${p.jitterMaxMs} ms</strong></div>
    <div><span>Archivo temporal:</span> <strong>${p.randomizeTempName ? '.up_<hash>.part aleatorio' : 'Nombre .part normal'}</strong></div>
    <div><span>Omitir fechas locales:</span> <strong>${p.stripTimestamps ? 'Sí (privado)' : 'No'}</strong></div>
    <div><span>Desconexión inactiva:</span> <strong>${Math.round(p.idleDisconnectMs / 1000)} s</strong></div>
    <div><span>DNS remoto (SOCKS5):</span> <strong>${p.remoteDnsOnly ? 'Forzado (sin fugas)' : 'Opcional'}</strong></div>
  `;
}

function renderRulesList() {
  const wrap = $('opt-rules-list');
  wrap.innerHTML = '';
  if (state.tempRules.length === 0) {
    wrap.innerHTML = '<div class="hint-text">No hay reglas adicionales. Se usará la carpeta de origen y destino principales.</div>';
    return;
  }
  state.tempRules.forEach((rule, idx) => {
    const row = document.createElement('div');
    row.className = 'rule-row';
    row.innerHTML = `
      <input type="text" class="rule-src" data-idx="${idx}" value="${rule.sourceDir || ''}" placeholder="Origen local" />
      <input type="text" class="rule-dst" data-idx="${idx}" value="${rule.remoteDestDir || ''}" placeholder="Destino remoto" />
      <button class="btn btn-sm rule-del" data-idx="${idx}">✕</button>
    `;
    wrap.appendChild(row);
  });
  wrap.querySelectorAll('.rule-src').forEach((el) => {
    el.addEventListener('input', (e) => {
      state.tempRules[Number(e.target.dataset.idx)].sourceDir = e.target.value;
    });
  });
  wrap.querySelectorAll('.rule-dst').forEach((el) => {
    el.addEventListener('input', (e) => {
      state.tempRules[Number(e.target.dataset.idx)].remoteDestDir = e.target.value;
    });
  });
  wrap.querySelectorAll('.rule-del').forEach((el) => {
    el.addEventListener('click', (e) => {
      state.tempRules.splice(Number(e.target.dataset.idx), 1);
      renderRulesList();
    });
  });
}

function openOptionsModal(initialTab = 'opt-tab-ssh') {
  const s = state.settings;
  $('opt-host').value = s.host || '';
  $('opt-port').value = s.port || 22;
  $('opt-username').value = s.username || '';
  $('opt-auth-mode').value = s.authMode || 'key';
  $('opt-key-path').value = s.keyPath || '';
  $('opt-key-passphrase').value = '';
  $('opt-password').value = '';
  $('opt-interactive-secret').value = '';
  $('opt-target-fp').textContent = s.pinnedFingerprint || 'Se fijará automáticamente en la primera conexión (TOFU)';
  $('opt-test-note').textContent = '';
  $('opt-test-note').classList.remove('error');

  $('opt-transport-mode').value = s.transportMode || 'direct';
  $('opt-kill-switch').checked = s.killSwitch !== false;
  $('opt-socks-host').value = s.socksHost || '127.0.0.1';
  $('opt-socks-port').value = s.socksPort || 9050;
  $('opt-socks-user').value = s.socksUser || '';
  $('opt-socks-password').value = '';

  $('opt-jump-host').value = s.jumpHost || '';
  $('opt-jump-port').value = s.jumpPort || 22;
  $('opt-jump-user').value = s.jumpUsername || '';
  $('opt-jump-auth').value = s.jumpAuthMode || 'key';
  $('opt-jump-key').value = s.jumpKeyPath || '';
  $('opt-jump-secret').value = '';
  $('opt-jump-via-socks').checked = Boolean(s.jumpViaSocks5);
  $('opt-jump-fp').textContent = s.jumpPinnedFingerprint ? `Huella del puente: ${s.jumpPinnedFingerprint}` : 'Huella del puente: pendiente (TOFU)';

  $('opt-source-dir').value = s.sourceDir || '';
  $('opt-remote-dir').value = s.remoteDestDir || '';
  $('opt-stability').value = s.stabilityWaitSec ?? 5;
  $('opt-ignore-ext').value = s.ignoreExtensions || '.part,.tmp,.crdownload,.download,.opdownload,.streamdm';
  $('opt-watch-enabled').checked = Boolean(s.watchEnabled);
  $('opt-autostart').checked = s.autoStartUploads !== false;
  $('opt-preserve-subdirs').checked = s.preserveSubdirs !== false;
  $('opt-post-action').value = s.postUploadAction || 'keep';
  $('opt-archive-dir').value = s.uploadedArchiveDir || '';
  $('opt-secure-delete').checked = s.secureDelete !== false;

  state.tempRules = Array.isArray(s.folderRules) ? s.folderRules.map((r) => ({ ...r })) : [];
  renderRulesList();

  const anonWeight = Number.isFinite(Number(s.anonymityWeight)) ? Number(s.anonymityWeight) : 60;
  $('opt-anon-slider').value = String(anonWeight);
  $('opt-max-simultaneous').value = s.maxSimultaneousUploads || 1;
  $('opt-max-retries').value = s.maxRetries ?? 5;
  $('opt-retry-interval').value = s.retryIntervalSec ?? 5;
  $('opt-speed').value = s.globalSpeedLimitKbps || 0;
  $('opt-theme').value = s.theme || 'dark';
  $('opt-prevent-sleep').checked = s.preventSleep !== false;
  $('opt-redact-logs').checked = s.redactLogs !== false;
  $('opt-clear-exit').checked = Boolean(s.clearCompletedOnExit);

  syncAuthBoxes();
  syncTransportBoxes();
  syncPostActionBoxes();
  renderPrivacyPreview(anonWeight);
  activateTabGroup('#opt-tabs', initialTab);
  openModal('modal-options');
}

function collectOptionsPatch() {
  const patch = {
    host: $('opt-host').value.trim(),
    port: Math.max(1, Math.min(65535, Number($('opt-port').value) || 22)),
    username: $('opt-username').value.trim(),
    authMode: $('opt-auth-mode').value,
    keyPath: $('opt-key-path').value.trim(),

    transportMode: $('opt-transport-mode').value,
    killSwitch: $('opt-kill-switch').checked,
    socksHost: $('opt-socks-host').value.trim() || '127.0.0.1',
    socksPort: Math.max(1, Math.min(65535, Number($('opt-socks-port').value) || 9050)),
    socksUser: $('opt-socks-user').value.trim(),

    jumpHost: $('opt-jump-host').value.trim(),
    jumpPort: Math.max(1, Math.min(65535, Number($('opt-jump-port').value) || 22)),
    jumpUsername: $('opt-jump-user').value.trim(),
    jumpAuthMode: $('opt-jump-auth').value,
    jumpKeyPath: $('opt-jump-key').value.trim(),
    jumpViaSocks5: $('opt-jump-via-socks').checked,

    sourceDir: $('opt-source-dir').value.trim(),
    remoteDestDir: $('opt-remote-dir').value.trim(),
    stabilityWaitSec: Math.max(0, Number($('opt-stability').value) || 0),
    ignoreExtensions: $('opt-ignore-ext').value.trim(),
    watchEnabled: $('opt-watch-enabled').checked,
    autoStartUploads: $('opt-autostart').checked,
    preserveSubdirs: $('opt-preserve-subdirs').checked,
    postUploadAction: $('opt-post-action').value,
    uploadedArchiveDir: $('opt-archive-dir').value.trim(),
    secureDelete: $('opt-secure-delete').checked,
    folderRules: state.tempRules.filter((r) => r.sourceDir && r.remoteDestDir),

    anonymityWeight: Number($('opt-anon-slider').value),
    maxSimultaneousUploads: Math.max(1, Math.min(10, Number($('opt-max-simultaneous').value) || 1)),
    maxRetries: Math.max(0, Math.min(99, Number($('opt-max-retries').value) || 0)),
    retryIntervalSec: Math.max(1, Math.min(300, Number($('opt-retry-interval').value) || 5)),
    globalSpeedLimitKbps: Math.max(0, Number($('opt-speed').value) || 0),
    theme: $('opt-theme').value,
    preventSleep: $('opt-prevent-sleep').checked,
    redactLogs: $('opt-redact-logs').checked,
    clearCompletedOnExit: $('opt-clear-exit').checked,
  };

  if ($('opt-key-passphrase').value) patch.targetPassphrase = $('opt-key-passphrase').value;
  if ($('opt-password').value) patch.targetPassword = $('opt-password').value;
  if ($('opt-socks-password').value) patch.socksPassword = $('opt-socks-password').value;
  if ($('opt-jump-secret').value) {
    if ($('opt-jump-auth').value === 'password') patch.jumpPassword = $('opt-jump-secret').value;
    else patch.jumpPassphrase = $('opt-jump-secret').value;
  }
  return patch;
}

async function saveOptionsModal() {
  const patch = collectOptionsPatch();
  if ($('opt-auth-mode').value === 'interactive' && $('opt-interactive-secret').value) {
    await window.streamup.setEphemeralSecret('target_password', $('opt-interactive-secret').value);
  }
  state.settings = await window.streamup.updateSettings(patch);
  applyTheme(state.settings.theme);
  await refreshState();
  closeModal('modal-options');
}

async function testConnection() {
  const note = $('opt-test-note');
  note.classList.remove('error');
  note.textContent = 'Conectando y verificando transporte cifrado...';
  const patch = collectOptionsPatch();
  try {
    const res = await window.streamup.testConnection(patch);
    const dirNote = res.remoteDirExists ? `Carpeta destino OK (${res.remoteItems} elementos)` : 'La carpeta destino se creará al subir';
    note.textContent = `✓ Conectado vía ${res.transportLabel} (${res.latencyMs} ms) · ${dirNote}`;
    if (res.fingerprint) $('opt-target-fp').textContent = res.fingerprint;
  } catch (err) {
    note.classList.add('error');
    note.textContent = `✕ ${err.message}`;
  }
}

async function openRemoteBrowser(target = 'primary') {
  state.remoteReturnTarget = target;
  const startPath = state.settings.remoteDestDir || '/';
  state.remoteCurrentPath = startPath;
  $('rem-path').value = startPath;
  openModal('modal-remote');
  await loadRemoteDir(startPath);
}

async function loadRemoteDir(dirPath) {
  const status = $('rem-status');
  status.classList.remove('error');
  status.textContent = 'Cargando directorio remoto...';
  const tbody = $('rem-tbody');
  tbody.innerHTML = '';
  try {
    const entries = await window.streamup.listRemoteDir(dirPath);
    state.remoteCurrentPath = dirPath || '/';
    $('rem-path').value = state.remoteCurrentPath;
    for (const e of entries) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${e.isDir ? '📁 ' : '📄 '}${e.name}</td>
        <td>${e.isDir ? 'Carpeta' : 'Archivo'}</td>
        <td>${e.isDir ? '-' : formatBytes(e.size)}</td>
      `;
      if (e.isDir) {
        tr.addEventListener('dblclick', () => {
          const next = state.remoteCurrentPath.endsWith('/')
            ? `${state.remoteCurrentPath}${e.name}`
            : `${state.remoteCurrentPath}/${e.name}`;
          loadRemoteDir(next);
        });
      }
      tbody.appendChild(tr);
    }
    status.textContent = `${entries.length} elemento(s) en ${state.remoteCurrentPath}`;
  } catch (err) {
    status.classList.add('error');
    status.textContent = `Error: ${err.message}`;
  }
}

function openSchedulerModal() {
  renderSchedulerList();
  selectSchedItem(state.selectedSchedId || 'main');
  openModal('modal-scheduler');
}

function renderSchedulerList() {
  const ul = $('sched-list');
  ul.innerHTML = '';
  for (const q of state.queues) {
    const li = document.createElement('li');
    li.textContent = q.name;
    if (state.selectedSchedId === q.id) li.classList.add('active');
    li.addEventListener('click', () => selectSchedItem(q.id));
    ul.appendChild(li);
  }
  const limLi = document.createElement('li');
  limLi.textContent = 'Límites de subida';
  if (state.selectedSchedId === '__limits__') limLi.classList.add('active');
  limLi.addEventListener('click', () => selectSchedItem('__limits__'));
  ul.appendChild(limLi);
}

function selectSchedItem(id) {
  state.selectedSchedId = id;
  renderSchedulerList();
  if (id === '__limits__') {
    $('sched-right-queue').hidden = true;
    $('sched-right-limits').hidden = false;
    $('ql-enabled').checked = Boolean(state.settings.quotaEnabled);
    $('ql-max-mb').value = state.settings.quotaMaxMb || 2048;
    $('ql-hours').value = state.settings.quotaWindowHours || 5;
    const usedMb = ((state.quota.usedBytes || 0) / (1024 * 1024)).toFixed(2);
    $('ql-usage-note').textContent = `Uso actual en la ventana: ${usedMb} MB`;
    return;
  }

  $('sched-right-queue').hidden = false;
  $('sched-right-limits').hidden = true;
  const q = state.queues.find((item) => item.id === id) || state.queues[0];
  if (!q) return;
  $('sched-q-title').textContent = q.name;
  document.querySelectorAll('input[name="sched-mode"]').forEach((r) => {
    r.checked = r.value === (q.mode || 'one-time');
  });
  $('sq-startup').checked = Boolean(q.startOnStartup);
  $('sq-start-at').checked = Boolean(q.startAtEnabled);
  $('sq-start-time').value = q.startAtTime || '23:00:00';
  $('sq-repeat').checked = Boolean(q.repeatEnabled);
  $('sq-rep-h').value = q.repeatHours || 2;
  $('sq-rep-m').value = q.repeatMinutes || 0;
  $('sq-stop-at').checked = Boolean(q.stopAtEnabled);
  $('sq-stop-time').value = q.stopAtTime || '07:30:00';
  $('sq-concurrent').value = q.maxConcurrent || 2;
  $('sq-retries').value = q.retries ?? 10;
  $('sq-exit-done').checked = Boolean(q.exitWhenDone);
  $('sq-shutdown-done').checked = Boolean(q.shutdownWhenDone);
  $('sq-shutdown-mode').value = q.shutdownMode || 'shutdown';
  document.querySelectorAll('#sq-days input[type="checkbox"]').forEach((cb) => {
    const idx = Number(cb.dataset.day);
    cb.checked = !Array.isArray(q.days) || q.days[idx] !== false;
  });
}

function collectQueueForm() {
  const modeRadio = document.querySelector('input[name="sched-mode"]:checked');
  const days = [0, 1, 2, 3, 4, 5, 6].map((idx) => {
    const cb = document.querySelector(`#sq-days input[data-day="${idx}"]`);
    return cb ? cb.checked : true;
  });
  return {
    mode: modeRadio ? modeRadio.value : 'one-time',
    startOnStartup: $('sq-startup').checked,
    startAtEnabled: $('sq-start-at').checked,
    startAtTime: $('sq-start-time').value.trim() || '23:00:00',
    repeatEnabled: $('sq-repeat').checked,
    repeatHours: Number($('sq-rep-h').value) || 0,
    repeatMinutes: Number($('sq-rep-m').value) || 0,
    days,
    stopAtEnabled: $('sq-stop-at').checked,
    stopAtTime: $('sq-stop-time').value.trim() || '07:30:00',
    maxConcurrent: Math.max(1, Number($('sq-concurrent').value) || 2),
    retries: Math.max(0, Number($('sq-retries').value) || 0),
    exitWhenDone: $('sq-exit-done').checked,
    shutdownWhenDone: $('sq-shutdown-done').checked,
    shutdownMode: $('sq-shutdown-mode').value,
  };
}

async function refreshState() {
  const s = await window.streamup.getState();
  state.uploads = s.uploads || [];
  state.settings = s.settings || {};
  state.queues = s.queues || [];
  state.quota = s.quota || {};
  state.watcherRunning = Boolean(s.watcherRunning);
  applyTheme(state.settings.theme);
  if (state.quota.exceeded) {
    $('quota-banner').hidden = false;
    $('quota-banner').textContent = `⚠ Cuota alcanzada (${(state.quota.usedBytes / 1048576).toFixed(1)} MB)`;
  } else {
    $('quota-banner').hidden = true;
  }
  renderTable();
}

function bindEvents() {
  document.addEventListener('click', () => hideContextMenu());
  document.querySelectorAll('.modal-close, [data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('#category-tree .tree-item').forEach((el) => {
    el.addEventListener('click', () => selectSidebarFilter(el.dataset.filter));
  });
  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value.trim();
    renderTable();
  });

  // Toolbar & Menus
  $('tb-add').addEventListener('click', openAddModal);
  $('menu-add-file').addEventListener('click', openAddModal);
  $('tb-resume').addEventListener('click', () => state.selectedId && window.streamup.startUpload(state.selectedId));
  $('menu-resume-selected').addEventListener('click', () => state.selectedId && window.streamup.startUpload(state.selectedId));
  $('tb-stop').addEventListener('click', () => state.selectedId && window.streamup.pauseUpload(state.selectedId));
  $('tb-stop-all').addEventListener('click', () => window.streamup.pauseAll());
  $('tb-delete').addEventListener('click', () => state.selectedId && window.streamup.deleteUpload(state.selectedId, false));
  $('tb-delete-comp').addEventListener('click', () => window.streamup.deleteCompleted());
  $('tb-options').addEventListener('click', () => openOptionsModal('opt-tab-ssh'));
  $('menu-options').addEventListener('click', () => openOptionsModal('opt-tab-ssh'));
  $('menu-folders').addEventListener('click', () => openOptionsModal('opt-tab-folders'));
  $('menu-privacy').addEventListener('click', () => openOptionsModal('opt-tab-privacy'));
  $('tb-scheduler').addEventListener('click', openSchedulerModal);
  $('tb-start-queue').addEventListener('click', async () => {
    state.queues = await window.streamup.startQueue('main');
    renderTable();
  });
  $('tb-stop-queue').addEventListener('click', async () => {
    state.queues = await window.streamup.stopQueue('main');
    renderTable();
  });
  $('tb-scan').addEventListener('click', () => window.streamup.scanNow());
  $('tb-remote').addEventListener('click', () => openRemoteBrowser('primary'));
  $('btn-toggle-watch').addEventListener('click', async () => {
    state.settings = await window.streamup.toggleWatch(!state.watcherRunning);
    await refreshState();
  });

  const toggleTheme = async () => {
    const next = state.settings.theme === 'light' ? 'dark' : 'light';
    state.settings = await window.streamup.updateSettings({ theme: next });
    applyTheme(next);
  };
  $('btn-theme-toggle').addEventListener('click', toggleTheme);
  $('menu-toggle-theme').addEventListener('click', toggleTheme);

  // Context Menu
  $('context-menu').addEventListener('click', async (e) => {
    const action = e.target.dataset.action;
    if (!action || !state.selectedId) return;
    const item = state.uploads.find((u) => u.id === state.selectedId);
    if (!item) return;
    if (action === 'status') openStatusModal(item.id);
    else if (action === 'resume') await window.streamup.startUpload(item.id);
    else if (action === 'pause') await window.streamup.pauseUpload(item.id);
    else if (action === 'folder') await window.streamup.showInFolder(item.localPath);
    else if (action === 'copy-remote') navigator.clipboard.writeText(item.remotePath || item.remoteBaseDir || '');
    else if (action === 'delete') await window.streamup.deleteUpload(item.id, false);
    else if (action === 'delete-disk') await window.streamup.deleteUpload(item.id, true);
  });

  // Add modal
  $('btn-pick-file').addEventListener('click', async () => {
    const filePath = await window.streamup.chooseFile({ title: 'Seleccionar archivo para subir' });
    if (filePath) $('add-local-path').value = filePath;
  });
  $('btn-add-now').addEventListener('click', () => submitAddUpload(true));
  $('btn-add-later').addEventListener('click', () => submitAddUpload(false));

  // Status modal tabs
  document.querySelectorAll('#modal-status .tab').forEach((tab) => {
    tab.addEventListener('click', () => activateTabGroup('#modal-status .tabs', tab.dataset.tab));
  });
  $('st-toggle-details').addEventListener('click', () => {
    state.statusDetailsOpen = !state.statusDetailsOpen;
    $('st-details-panel').hidden = !state.statusDetailsOpen;
    $('st-toggle-details').textContent = state.statusDetailsOpen ? '<< Ocultar detalles' : 'Mostrar detalles >>';
  });
  $('st-btn-pause-resume').addEventListener('click', async () => {
    const item = state.uploads.find((u) => u.id === state.statusModalId);
    if (!item) return;
    if (item.status === 'Uploading' || item.status === 'Connecting') await window.streamup.pauseUpload(item.id);
    else await window.streamup.startUpload(item.id);
  });
  $('st-btn-open-folder').addEventListener('click', () => {
    const item = state.uploads.find((u) => u.id === state.statusModalId);
    if (item) window.streamup.showInFolder(item.localPath);
  });
  $('st-limit-apply').addEventListener('click', async () => {
    if (!state.statusModalId) return;
    const kbps = $('st-limit-enabled').checked ? Number($('st-limit-kbps').value) || 0 : 0;
    await window.streamup.setItemSpeedLimit(state.statusModalId, kbps);
  });
  $('st-done-shutdown').addEventListener('change', async () => {
    if (state.statusModalId) {
      await window.streamup.updateUpload(state.statusModalId, { shutdownWhenDone: $('st-done-shutdown').checked });
    }
  });

  // Options modal tabs & controls
  document.querySelectorAll('#opt-tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => activateTabGroup('#opt-tabs', tab.dataset.tab));
  });
  $('opt-auth-mode').addEventListener('change', syncAuthBoxes);
  $('opt-transport-mode').addEventListener('change', syncTransportBoxes);
  $('opt-jump-via-socks').addEventListener('change', syncTransportBoxes);
  $('opt-post-action').addEventListener('change', syncPostActionBoxes);
  $('opt-anon-slider').addEventListener('input', (e) => renderPrivacyPreview(Number(e.target.value)));

  $('opt-browse-key').addEventListener('click', async () => {
    const fp = await window.streamup.chooseFile({ title: 'Seleccionar archivo de clave privada SSH' });
    if (fp) $('opt-key-path').value = fp;
  });
  $('opt-browse-jump-key').addEventListener('click', async () => {
    const fp = await window.streamup.chooseFile({ title: 'Seleccionar clave SSH del servidor puente' });
    if (fp) $('opt-jump-key').value = fp;
  });
  $('opt-browse-source').addEventListener('click', async () => {
    const dir = await window.streamup.chooseDirectory();
    if (dir) $('opt-source-dir').value = dir;
  });
  $('opt-browse-archive').addEventListener('click', async () => {
    const dir = await window.streamup.chooseDirectory();
    if (dir) $('opt-archive-dir').value = dir;
  });
  $('opt-browse-remote').addEventListener('click', () => openRemoteBrowser('primary'));
  $('btn-test-conn').addEventListener('click', testConnection);
  $('btn-reset-target-fp').addEventListener('click', async () => {
    state.settings = await window.streamup.resetFingerprint('target');
    $('opt-target-fp').textContent = 'Se fijará automáticamente en la primera conexión (TOFU)';
  });
  $('btn-reset-jump-fp').addEventListener('click', async () => {
    state.settings = await window.streamup.resetFingerprint('jump');
    $('opt-jump-fp').textContent = 'Huella del puente: pendiente (TOFU)';
  });
  $('btn-add-rule').addEventListener('click', () => {
    state.tempRules.push({ id: `r_${Date.now()}`, sourceDir: '', remoteDestDir: '', enabled: true, preserveSubdirs: true });
    renderRulesList();
  });
  $('opt-save').addEventListener('click', saveOptionsModal);

  // Remote browser modal
  $('rem-go').addEventListener('click', () => loadRemoteDir($('rem-path').value.trim() || '/'));
  $('rem-up').addEventListener('click', () => {
    const cur = state.remoteCurrentPath.replace(/\/+$/, '') || '/';
    const idx = cur.lastIndexOf('/');
    const parent = idx <= 0 ? '/' : cur.slice(0, idx);
    loadRemoteDir(parent);
  });
  $('rem-mkdir').addEventListener('click', async () => {
    const name = prompt('Nombre de la nueva carpeta remota:');
    if (!name) return;
    const base = state.remoteCurrentPath.replace(/\/+$/, '');
    const target = `${base}/${name.trim()}`;
    try {
      await window.streamup.createRemoteDir(target);
      await loadRemoteDir(target);
    } catch (err) {
      $('rem-status').classList.add('error');
      $('rem-status').textContent = `Error creando carpeta: ${err.message}`;
    }
  });
  $('rem-select').addEventListener('click', () => {
    if (state.remoteReturnTarget === 'primary') {
      $('opt-remote-dir').value = state.remoteCurrentPath;
    }
    closeModal('modal-remote');
  });

  // Scheduler modal
  $('sched-new-queue').addEventListener('click', async () => {
    const name = prompt('Nombre de la nueva cola:', `Cola ${state.queues.length + 1}`);
    if (!name) return;
    const q = await window.streamup.createQueue(name);
    state.queues = await window.streamup.getQueues();
    selectSchedItem(q.id);
    renderTable();
  });
  $('sched-del-queue').addEventListener('click', async () => {
    if (state.selectedSchedId === 'main' || state.selectedSchedId === 'sync' || state.selectedSchedId === '__limits__') return;
    state.queues = await window.streamup.deleteQueue(state.selectedSchedId);
    selectSchedItem('main');
    renderTable();
  });
  $('sq-save').addEventListener('click', async () => {
    await window.streamup.updateQueue(state.selectedSchedId, collectQueueForm());
    state.queues = await window.streamup.getQueues();
    renderTable();
  });
  $('sq-start-now').addEventListener('click', async () => {
    await window.streamup.updateQueue(state.selectedSchedId, collectQueueForm());
    state.queues = await window.streamup.startQueue(state.selectedSchedId);
    renderTable();
  });
  $('sq-stop-now').addEventListener('click', async () => {
    state.queues = await window.streamup.stopQueue(state.selectedSchedId);
    renderTable();
  });
  $('ql-save').addEventListener('click', async () => {
    state.settings = await window.streamup.updateSettings({
      quotaEnabled: $('ql-enabled').checked,
      quotaMaxMb: Math.max(1, Number($('ql-max-mb').value) || 2048),
      quotaWindowHours: Math.max(1, Number($('ql-hours').value) || 5),
    });
    await refreshState();
    selectSchedItem('__limits__');
  });

  // Real-time IPC push listeners
  window.streamup.onUploadAdded((item) => {
    if (!state.uploads.some((u) => u.id === item.id)) {
      state.uploads.unshift(item);
      renderTable();
    }
  });
  window.streamup.onUploadUpdated((item) => {
    const idx = state.uploads.findIndex((u) => u.id === item.id);
    if (idx !== -1) state.uploads[idx] = item;
    else state.uploads.unshift(item);
    renderTable();
  });
  let progressRenderScheduled = false;
  const scheduleProgressRender = () => {
    if (progressRenderScheduled) return;
    progressRenderScheduled = true;
    setTimeout(() => {
      progressRenderScheduled = false;
      renderTable();
    }, 150);
  };

  window.streamup.onUploadProgress((item) => {
    const idx = state.uploads.findIndex((u) => u.id === item.id);
    if (idx !== -1) state.uploads[idx] = item;
    scheduleProgressRender();
  });
  window.streamup.onUploadRemoved((id) => {
    state.uploads = state.uploads.filter((u) => u.id !== id);
    if (state.selectedId === id) state.selectedId = null;
    renderTable();
  });
  window.streamup.onSettingsUpdated((s) => {
    state.settings = s;
    updateTopPills();
  });
  window.streamup.onWatcherState((running) => {
    state.watcherRunning = Boolean(running);
    updateTopPills();
  });
}

(async function init() {
  bindEvents();
  await refreshState();
})();
