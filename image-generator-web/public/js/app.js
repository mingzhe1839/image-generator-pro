/* ===== 主应用逻辑：Socket.IO、接口配置抽屉、参考图拖拽粘贴、画廊筛选与并发进度 ===== */
const socket = io({ transports: ['websocket', 'polling'] });
const generationPanels = new Map();

const promptInput = document.getElementById('prompt');
const qualitySelect = document.getElementById('quality');
const nInput = document.getElementById('n');
const nHint = document.getElementById('nHint');
const refImagesInput = document.getElementById('refImages');
const refImagesInfo = document.getElementById('refImagesInfo');
const refImagesList = document.getElementById('refImagesList');
const clearRefImages = document.getElementById('clearRefImages');
const refDropzone = document.getElementById('refDropzone');
const generateBtn = document.getElementById('generateBtn');
const generateBtnLabel = document.getElementById('generateBtnLabel');
const generationProgress = document.getElementById('generationProgress');
const imageGrid = document.getElementById('imageGrid');
const logContainer = document.getElementById('logContainer');
const interfaceList = document.getElementById('interfaceList');

let editingIndex = -1;
let editCopy = null;
let customModelIndex = -1;

// ===== 主题与顶栏状态 =====
function applyTheme(dark, save) {
  document.documentElement.classList.toggle('dark', dark);
  document.body.classList.toggle('dark', dark);
  const btn = document.getElementById('themeToggle');
  if (btn) btn.textContent = dark ? '浅色模式' : '深色模式';
  if (save) {
    try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch (e) {}
  }
}

function toggleTheme() {
  applyTheme(!document.body.classList.contains('dark'), true);
}

(function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('theme'); } catch (e) {}
  applyTheme(saved === 'light' ? false : true, false);
})();

function setConn(online) {
  const box = document.getElementById('connStatus');
  const txt = document.getElementById('connText');
  if (!box || !txt) return;
  box.classList.toggle('online', online);
  txt.textContent = online ? '服务已连接' : '已断开';
}

async function refreshRestorerStatus() {
  const box = document.getElementById('engineStatus');
  const txt = document.getElementById('engineText');
  if (!box || !txt) return;
  try {
    const resp = await fetch('/api/restorer-status');
    const data = await resp.json();
    box.classList.remove('online', 'warn');
    if (data.gpuOnline) {
      box.classList.add('online');
      txt.textContent = `GPU 超分 (${data.model || 'general'})`;
    } else if (data.fallbackReady) {
      box.classList.add('warn');
      txt.textContent = 'RealSR 离线超分';
    } else {
      txt.textContent = 'Sharp 基础放大';
    }
  } catch (e) {
    txt.textContent = '超分未知';
  }
}

// ===== 抽屉与弹窗开关 =====
function openDrawer(which) {
  closeDrawers();
  const id = which === 'logs' ? 'drawerLogs' : 'drawerInterfaces';
  document.getElementById(id).classList.add('active');
}

function closeDrawers() {
  document.getElementById('drawerInterfaces').classList.remove('active');
  document.getElementById('drawerLogs').classList.remove('active');
}

function openHistoryModal() {
  renderHistory();
  document.getElementById('historyModal').classList.add('active');
}

function closeHistoryModal() {
  document.getElementById('historyModal').classList.remove('active');
}

// ===== 提示词字数与快捷键 =====
function updatePromptCount() {
  document.getElementById('promptCount').textContent = `${promptInput.value.length} 字`;
}

function clearPrompt() {
  promptInput.value = '';
  updatePromptCount();
  promptInput.focus();
}

promptInput.addEventListener('input', updatePromptCount);
promptInput.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    generate();
  }
});

// ===== 参考图管理（文件选择 / 拖拽 / 粘贴 / 画廊导入） =====
function renderReferenceFiles() {
  const files = window.AppState.refFiles || [];
  refImagesInfo.textContent = files.length > 0
    ? `已选 ${files.length} 张参考图（图生图模式）`
    : '点击选择、拖入图片或 Ctrl+V 粘贴（文生图模式）';
  clearRefImages.style.display = files.length > 0 ? 'inline-block' : 'none';
  refImagesList.style.display = files.length > 0 ? 'flex' : 'none';
  refImagesList.innerHTML = '';
  files.forEach((file, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'ref-thumb';
    wrap.title = file.name;
    const img = document.createElement('img');
    img.src = URL.createObjectURL(file);
    img.onload = () => URL.revokeObjectURL(img.src);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.onclick = (ev) => {
      ev.stopPropagation();
      removeReferenceFile(index);
    };
    wrap.appendChild(img);
    wrap.appendChild(btn);
    refImagesList.appendChild(wrap);
  });
}

function appendReferenceFiles(fileList) {
  const valid = Array.from(fileList || []).filter(f => /^image\/(png|jpeg|webp)$/i.test(f.type) || /\.(png|jpe?g|webp)$/i.test(f.name));
  if (!valid.length) return;
  window.AppState.refFiles = window.AppState.refFiles.concat(valid);
  renderReferenceFiles();
}

function removeReferenceFile(index) {
  window.AppState.refFiles = window.AppState.refFiles.filter((_, i) => i !== index);
  if (!window.AppState.refFiles.length) refImagesInput.value = '';
  renderReferenceFiles();
}

async function addReferenceFromUrl(url, filename) {
  try {
    const resp = await fetch(url);
    const blob = await resp.blob();
    const mime = blob.type || 'image/png';
    const file = new File([blob], filename || 'reference.png', { type: mime });
    appendReferenceFiles([file]);
    showStatus('generateStatus', `已将 ${filename} 设为参考图`, 'success', 2200);
  } catch (e) {
    showStatus('generateStatus', `读取图片失败: ${e.message}`, 'error');
  }
}

clearRefImages.addEventListener('click', () => {
  window.AppState.refFiles = [];
  refImagesInput.value = '';
  renderReferenceFiles();
});
refImagesInput.addEventListener('change', () => {
  appendReferenceFiles(refImagesInput.files);
  refImagesInput.value = '';
});
refDropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  refDropzone.classList.add('dragover');
});
refDropzone.addEventListener('dragleave', () => refDropzone.classList.remove('dragover'));
refDropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  refDropzone.classList.remove('dragover');
  if (e.dataTransfer && e.dataTransfer.files) appendReferenceFiles(e.dataTransfer.files);
});
window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const imgs = [];
  for (const it of items) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) imgs.push(f);
    }
  }
  if (imgs.length) appendReferenceFiles(imgs);
});

// ===== 尺寸控制 =====
function getSizeState() {
  return {
    k: window.AppState.currentK,
    ratio: window.AppState.currentRatio,
    customW: document.getElementById('customW').value,
    customH: document.getElementById('customH').value
  };
}

function renderSizeSelection() {
  const sel = computeSizeSelection();
  const preview = document.getElementById('sizePreview');
  const warn = document.getElementById('sizeWarn');
  const note = document.getElementById('sizeNote');
  if (sel.warn) {
    preview.textContent = '无效尺寸';
    warn.style.display = 'block';
    warn.textContent = sel.warn;
    note.style.display = 'none';
    return;
  }
  if (sel.promptControlled) {
    warn.style.display = 'none';
    preview.textContent = '提示词控制';
    note.style.display = 'block';
    note.textContent = '不发送尺寸参数，请在提示词中直接写明比例';
    return;
  }
  warn.style.display = 'none';
  note.style.display = 'none';
  document.querySelectorAll('#ratioGrid button').forEach(b => {
    const pair = SIZE_TABLE[window.AppState.currentK] && SIZE_TABLE[window.AppState.currentK][b.dataset.ratio];
    b.textContent = pair ? `${b.dataset.ratio} (${pair[0]}×${pair[1]})` : b.dataset.ratio;
  });
  preview.textContent = sel.size.replace('x', '×');
}

function rememberSizeQuality() {
  try {
    localStorage.setItem(SIZE_STATE_KEY, JSON.stringify(getSizeState()));
    const sel = computeSizeSelection();
    if (sel.size) localStorage.setItem(SIZE_KEY, sel.size);
    localStorage.setItem(QUALITY_KEY, qualitySelect.value);
  } catch (e) {}
}

function switchK(k) {
  window.AppState.currentK = k;
  document.querySelectorAll('#resTabs button').forEach(b => b.classList.toggle('active', b.dataset.k === k));
  const isCustom = k === 'custom';
  const isPrompt = k === 'prompt';
  document.getElementById('ratioGrid').style.display = (isCustom || isPrompt) ? 'none' : 'flex';
  document.getElementById('customRow').style.display = isCustom ? 'flex' : 'none';
  renderSizeSelection();
  rememberSizeQuality();
}

function switchRatio(r) {
  window.AppState.currentRatio = r;
  document.querySelectorAll('#ratioGrid button').forEach(b => b.classList.toggle('active', b.dataset.ratio === r));
  renderSizeSelection();
  rememberSizeQuality();
}

function applySizeState(state) {
  if (!state || !state.k) { switchK('1K'); switchRatio('1:1'); return; }
  if (state.k === 'custom') {
    if (state.customW) document.getElementById('customW').value = state.customW;
    if (state.customH) document.getElementById('customH').value = state.customH;
    switchK('custom');
  } else if (state.k === 'prompt') {
    switchK('prompt');
  } else if (SIZE_TABLE[state.k]) {
    switchK(state.k);
    switchRatio(RATIOS[state.ratio] ? state.ratio : '1:1');
  } else {
    switchK('1K'); switchRatio('1:1');
  }
}

function applySizeString(str) {
  const m = String(str || '').match(/^(\d+)[x×](\d+)$/i);
  if (!m) { switchK('1K'); switchRatio('1:1'); return; }
  const w = parseInt(m[1], 10), h = parseInt(m[2], 10);
  for (const k of ['1K', '2K', '4K']) {
    for (const [ratio, [rw, rh]] of Object.entries(SIZE_TABLE[k])) {
      if ((rw === w && rh === h) || (rw === h && rh === w)) {
        switchK(k); switchRatio(ratio); return;
      }
    }
  }
  switchK('custom');
  document.getElementById('customW').value = w;
  document.getElementById('customH').value = h;
  renderSizeSelection();
}

document.querySelectorAll('#resTabs button').forEach(b => b.addEventListener('click', () => switchK(b.dataset.k)));
document.querySelectorAll('#ratioGrid button').forEach(b => b.addEventListener('click', () => switchRatio(b.dataset.ratio)));
document.getElementById('customW').addEventListener('input', () => { renderSizeSelection(); rememberSizeQuality(); });
document.getElementById('customH').addEventListener('input', () => { renderSizeSelection(); rememberSizeQuality(); });
qualitySelect.addEventListener('change', rememberSizeQuality);
nInput.addEventListener('input', updateNHint);

(function restoreSizeQuality() {
  try {
    const savedQ = localStorage.getItem(QUALITY_KEY);
    if (savedQ && Array.from(qualitySelect.options).some(o => o.value === savedQ)) qualitySelect.value = savedQ;
    const raw = localStorage.getItem(SIZE_STATE_KEY);
    if (raw) {
      const st = JSON.parse(raw);
      if (st && st.k) { applySizeState(st); renderSizeSelection(); return; }
    }
    const s = localStorage.getItem(SIZE_KEY);
    if (s) applySizeString(s);
  } catch (e) {}
  renderSizeSelection();
})();

// ===== 接口配置管理 =====
try { window.AppState.multiMode = localStorage.getItem(MULTI_MODE_KEY) === '1'; } catch (e) {}
document.getElementById('multiModeToggle').checked = window.AppState.multiMode;

function toggleMultiMode(event) {
  window.AppState.multiMode = Boolean(event.target.checked);
  try { localStorage.setItem(MULTI_MODE_KEY, window.AppState.multiMode ? '1' : '0'); } catch (e) {}
  if (!window.AppState.multiMode) enforceSingleMode();
  renderInterfaces();
  updateSelectedCount();
}

function enforceSingleMode() {
  if (window.AppState.multiMode) return;
  let kept = false;
  window.AppState.interfaces.forEach(iface => {
    if (isUsable(iface)) {
      if (kept) {
        iface.selected = false;
        saveSelectedMemory(iface);
      } else {
        kept = true;
      }
    }
  });
}

function updateSelectedCount() {
  const active = window.AppState.interfaces.filter(isUsable);
  document.getElementById('selectedCount').textContent = `已选 ${active.length} 个`;
  document.getElementById('topInterfaceCount').textContent = `${active.length}`;
  document.getElementById('modeLabel').textContent = window.AppState.multiMode ? '多接口' : '单接口';
  const summaryEl = document.getElementById('activeIfaceSummary');
  if (active.length === 0) summaryEl.textContent = '未选择接口（点此配置）';
  else if (active.length === 1) summaryEl.textContent = `${active[0].name} · ${active[0].model}`;
  else summaryEl.textContent = `已并行启用 ${active.length} 个接口`;
  updateNHint();
}

function updateNHint() {
  const per = Math.max(1, Math.min(parseInt(nInput.value, 10) || 1, 4));
  const cnt = window.AppState.interfaces.filter(isUsable).length;
  nHint.textContent = `最多 ${cnt * per} 张`;
}

function renderInterfaces() {
  sanitizeSelection();
  const list = window.AppState.interfaces;
  if (!list.length) {
    interfaceList.innerHTML = '<div class="empty-state" style="padding:24px;"><p>暂无接口配置</p><span>点击右上角「+ 添加接口」</span></div>';
    return;
  }
  interfaceList.innerHTML = list.map((iface, index) => {
    const missing = getMissingFields(iface);
    const on = isUsable(iface);
    const locked = missing.length > 0;
    return `
      <div class="interface-item ${on ? 'active' : ''}" id="interface-${index}">
        <div class="interface-header">
          <div class="left">
            <label class="switch ${locked ? 'locked' : ''}" title="${locked ? '请补全：' + missing.join('、') : '启用或关闭'}">
              <input type="checkbox" ${on ? 'checked' : ''} onchange="toggleSelect(${index}, event)">
              <span class="track"></span>
            </label>
            <div style="min-width:0;">
              <div class="name">${escapeHtml(iface.name) || `接口 ${index + 1}`}</div>
              <div class="model">${escapeHtml(iface.model) || '未配置模型'}${locked ? '<span class="incomplete-hint">信息不全</span>' : ''}</div>
            </div>
          </div>
          <div class="actions">
            <button type="button" class="mini-btn" onclick="testInterface(${index})" title="测试 Key 与模型">测试</button>
            <button type="button" class="mini-btn" onclick="openEditModal(${index})">编辑</button>
            <button type="button" class="mini-btn danger" onclick="removeInterface(${index})">删除</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

function toggleSelect(index, event) {
  event.stopPropagation();
  const iface = window.AppState.interfaces[index];
  const missing = getMissingFields(iface);
  if (iface.selected && missing.length > 0) {
    iface.selected = false;
    saveSelectedMemory(iface);
    renderInterfaces();
    updateSelectedCount();
    return;
  }
  if (missing.length > 0) {
    openEditModal(index);
    showEditWarning(`请填写：${missing.join('、')}`);
    const input = document.querySelector(`#interface-${index} .switch input`);
    if (input) input.checked = false;
    return;
  }
  iface.selected = !iface.selected;
  if (iface.selected && !window.AppState.multiMode) {
    window.AppState.interfaces.forEach((it, i) => {
      if (i !== index && it.selected) {
        it.selected = false;
        saveSelectedMemory(it);
      }
    });
  }
  saveSelectedMemory(iface);
  renderInterfaces();
  updateSelectedCount();
}

function saveConfig() {
  socket.emit('updateInterfaces', window.AppState.interfaces);
  addLog('配置已保存', 'info');
}

function openAddModal() {
  document.getElementById('addModal').classList.add('active');
  document.getElementById('newName').value = `接口 ${window.AppState.interfaces.length + 1}`;
  document.getElementById('newApiKey').value = '';
  document.getElementById('newName').focus();
}

function closeAddModal() {
  document.getElementById('addModal').classList.remove('active');
}

function confirmAddInterface() {
  const name = document.getElementById('newName').value.trim();
  const baseUrl = document.getElementById('newBaseUrl').value.trim();
  const apiKey = document.getElementById('newApiKey').value.trim();
  const model = document.getElementById('newModel').value.trim();
  if (!name) { alert('请输入接口名称'); return; }
  window.AppState.interfaces.push({
    name,
    baseUrl: baseUrl || 'https://api.openai.com/v1',
    apiKey,
    model: model || 'gpt-image-2',
    selected: false
  });
  renderInterfaces();
  updateSelectedCount();
  closeAddModal();
  saveConfig();
}

function removeInterface(index) {
  window.AppState.interfaces.splice(index, 1);
  renderInterfaces();
  updateSelectedCount();
  saveConfig();
}

async function testInterface(index) {
  const iface = window.AppState.interfaces[index];
  if (!iface || !iface.apiKey) { alert('请先填写 API Key 再测试'); return; }
  try {
    showStatus('configStatus', '正在探测 Key 与可用模型...', 'info', 0);
    const resp = await fetch('/api/test-interface', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: iface.baseUrl, apiKey: iface.apiKey })
    });
    const data = await resp.json();
    showStatus('configStatus', data.message, data.success ? 'success' : 'error', data.success ? 12000 : 0);
    addLog(`接口 ${index + 1} 测试: ${data.message}`, data.success ? 'info' : 'error');
    if (data.success && data.models && data.models.length > 0) {
      iface.detectedModels = data.models;
      iface.imageModels = data.imageModels || [];
      saveModelsMemory(iface);
      saveModelMemory(iface);
      openEditModal(index);
    }
  } catch (e) {
    showStatus('configStatus', `测试失败: ${e.message}`, 'error');
  }
}

function openEditModal(index) {
  editingIndex = index;
  const iface = window.AppState.interfaces[index];
  if (!iface) return;
  editCopy = JSON.parse(JSON.stringify(iface));
  document.getElementById('editName').value = editCopy.name || '';
  document.getElementById('editBaseUrl').value = editCopy.baseUrl || '';
  document.getElementById('editApiKey').value = editCopy.apiKey || '';
  populateEditModelSelect();
  clearEditWarning();
  document.getElementById('editInterfaceModal').classList.add('active');
}

function closeEditModal() {
  document.getElementById('editInterfaceModal').classList.remove('active');
  clearEditWarning();
  editingIndex = -1;
  editCopy = null;
}

function syncEditSelectionState() {
  if (editingIndex < 0 || !editCopy) return;
  const iface = window.AppState.interfaces[editingIndex];
  editCopy.name = document.getElementById('editName').value.trim();
  editCopy.baseUrl = document.getElementById('editBaseUrl').value.trim();
  editCopy.apiKey = document.getElementById('editApiKey').value.trim();
  if (getMissingFields(editCopy).length > 0 && iface && iface.selected) {
    iface.selected = false;
    editCopy.selected = false;
    saveSelectedMemory(iface);
    renderInterfaces();
    updateSelectedCount();
  }
}

function populateEditModelSelect() {
  const sel = document.getElementById('editModel');
  if (!editCopy) return;
  const list = (editCopy.detectedModels || []).filter(Boolean);
  const current = editCopy.model || '';
  let html = '';
  if (current && !list.includes(current)) {
    html += `<option value="__current__" selected>${escapeHtml(current)}（当前）</option>`;
  }
  for (const m of list) {
    const isImg = (editCopy.imageModels || []).includes(m);
    html += `<option value="${escapeHtml(m)}" ${current === m ? 'selected' : ''}>${escapeHtml(m)}${isImg ? ' [生图]' : ''}</option>`;
  }
  html += '<option value="__custom__">自定义模型...</option>';
  sel.innerHTML = html;
}

function onEditModelSelect(value) {
  if (!editCopy) return;
  if (value === '__custom__') { openCustomModelModal(-1, editCopy.model || ''); return; }
  if (value && value !== '__current__') editCopy.model = value;
}

function showEditWarning(msg) {
  const w = document.getElementById('editWarning');
  w.textContent = msg;
  w.style.display = 'inline';
}

function clearEditWarning() {
  const w = document.getElementById('editWarning');
  w.textContent = '';
  w.style.display = 'none';
}

function confirmInterfaceEdit() {
  if (editingIndex < 0 || !editCopy) return;
  editCopy.name = document.getElementById('editName').value.trim();
  editCopy.baseUrl = document.getElementById('editBaseUrl').value.trim();
  editCopy.apiKey = document.getElementById('editApiKey').value.trim();
  const missing = getMissingFields(editCopy);
  if (missing.length > 0) { showEditWarning(`请填写：${missing.join('、')}`); return; }
  window.AppState.interfaces[editingIndex] = editCopy;
  saveModelMemory(editCopy);
  saveModelsMemory(editCopy);
  renderInterfaces();
  updateSelectedCount();
  saveConfig();
  closeEditModal();
}

function openCustomModelModal(index, defaultValue) {
  customModelIndex = index;
  document.getElementById('customModelInput').value = defaultValue || '';
  document.getElementById('customModelModal').classList.add('active');
  document.getElementById('customModelInput').focus();
}

function closeCustomModelModal() {
  document.getElementById('customModelModal').classList.remove('active');
  customModelIndex = -1;
}

function confirmCustomModel() {
  const name = document.getElementById('customModelInput').value.trim();
  if (!name) { alert('请输入模型名称'); return; }
  if (editingIndex >= 0 && editCopy) {
    editCopy.model = name;
    populateEditModelSelect();
  } else if (customModelIndex >= 0 && window.AppState.interfaces[customModelIndex]) {
    window.AppState.interfaces[customModelIndex].model = name;
    saveModelMemory(window.AppState.interfaces[customModelIndex]);
    renderInterfaces();
  }
  closeCustomModelModal();
}

// ===== 生成任务、并发进度与画廊渲染 =====
function updateGenerateButton() {
  const c = window.AppState.activeTaskCount;
  generateBtnLabel.textContent = c > 0 ? `开始生成（进行中 ${c}）` : '开始生成';
  generateBtn.classList.toggle('loading', c > 0);
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}分${String(total % 60).padStart(2, '0')}秒`;
}

function createGenerationPanel(taskId, selected, n) {
  const panel = document.createElement('div');
  panel.className = 'generation-panel';
  panel.innerHTML = `
    <div class="generation-panel-head">
      <span>预计 ${selected.length * n} 张（${selected.length} 接口 × ${n}）</span>
      <span class="generation-timer">0分00秒</span>
    </div>
    <div class="interface-progress-list">
      ${selected.map((iface, i) => `<div class="interface-progress" data-interface-index="${i + 1}"><b>${escapeHtml(iface.name || `接口 ${i + 1}`)}</b> <span class="message">等待中</span></div>`).join('')}
    </div>`;
  generationProgress.prepend(panel);
  const timer = panel.querySelector('.generation-timer');
  const startedAt = Date.now();
  const interval = setInterval(() => { timer.textContent = formatElapsed(Date.now() - startedAt); }, 1000);
  generationPanels.set(taskId, { panel, startedAt, interval, interfaceCount: selected.length });
}

function updateGenerationPanel(taskId, message) {
  const st = generationPanels.get(taskId);
  if (!st) return;
  const m = String(message || '').match(/^接口\s*(\d+)[:：]\s*(.*)$/);
  if (!m) return;
  const item = st.panel.querySelector(`[data-interface-index="${m[1]}"]`);
  if (!item) return;
  item.classList.add('running');
  item.querySelector('.message').textContent = m[2];
}

function finishGenerationPanel(taskId, data) {
  const st = generationPanels.get(taskId);
  if (!st) return;
  clearInterval(st.interval);
  const timer = st.panel.querySelector('.generation-timer');
  if (timer) timer.textContent = `用时 ${formatElapsed(Date.now() - st.startedAt)}`;
  const images = Array.isArray(data && data.images) ? data.images : [];
  const errors = Array.isArray(data && data.errors) ? data.errors : [];
  const hasGlobalFailure = images.length === 0 && errors.length > 0;
  for (let i = 1; i <= st.interfaceCount; i++) {
    const item = st.panel.querySelector(`[data-interface-index="${i}"]`);
    if (!item) continue;
    const cnt = images.filter(img => Number(img.interfaceIndex) === i).length;
    const failed = errors.some(err => new RegExp(`接口\\s*${i}\\s*失败`).test(String(err))) || (hasGlobalFailure && cnt === 0);
    item.classList.remove('running');
    item.classList.add(failed ? 'error' : 'success');
    item.querySelector('.message').textContent = failed ? '失败' : `完成 ${cnt} 张`;
  }
  setTimeout(() => {
    if (st.panel.isConnected) st.panel.remove();
    generationPanels.delete(taskId);
  }, 15000);
}

async function generate() {
  const prompt = promptInput.value.trim();
  if (!prompt) { showStatus('generateStatus', '请输入提示词', 'error'); return; }
  const selected = window.AppState.interfaces.filter(isUsable);
  if (!selected.length) {
    showStatus('generateStatus', '请先在右上角「接口配置」中启用至少一个可用接口', 'error');
    openDrawer('interfaces');
    return;
  }
  const sizeSel = computeSizeSelection();
  if (!sizeSel.size && !sizeSel.promptControlled) {
    showStatus('generateStatus', sizeSel.warn || '请设置有效尺寸', 'error');
    return;
  }
  let referenceImages = [];
  try {
    for (const file of window.AppState.refFiles) {
      referenceImages.push(await fileToBase64(file));
    }
  } catch (e) {
    showStatus('generateStatus', '读取参考图失败', 'error');
    return;
  }

  const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  window.AppState.activeTaskCount++;
  updateGenerateButton();
  const n = Math.max(1, Math.min(parseInt(nInput.value, 10) || 1, 4));
  nInput.value = String(n);
  createGenerationPanel(taskId, selected, n);
  socket.emit('generate', {
    taskId,
    interfaces: selected,
    prompt,
    size: sizeSel.size || undefined,
    outputTier: 'original',
    quality: qualitySelect.value,
    n,
    referenceImages: referenceImages.length ? referenceImages : undefined
  });
  window.AppState.taskMeta.set(taskId, {
    prompt,
    size: sizeSel.size || 'prompt-controlled',
    quality: qualitySelect.value
  });
  addLog(`开始生成: "${prompt.slice(0, 50)}"`, 'info');
}

function renderGalleryFilter() {
  const q = (document.getElementById('gallerySearch').value || '').trim().toLowerCase();
  const list = (window.AppState.allImages || []).filter(img => {
    if (!q) return true;
    const text = `${img.filename || ''} ${img.model || ''} ${img.prompt || ''}`.toLowerCase();
    return text.includes(q);
  });
  document.getElementById('imageCount').textContent = `${list.length} 张`;
  if (!list.length) {
    imageGrid.innerHTML = `<div class="empty-state"><p>${q ? '没有匹配筛选条件的图片' : '还没有生成图片'}</p><span>${q ? '清空筛选词可看全部图片' : '在左侧输入提示词开始创作'}</span></div>`;
    return;
  }
  imageGrid.innerHTML = list.map(img => {
    const url = escapeHtml(img.url);
    const filename = escapeHtml(img.filename);
    const model = escapeHtml(img.model || '本地图片');
    const promptText = escapeHtml(img.prompt || '');
    return `
      <div class="image-item">
        <img src="${url}" alt="${filename}" loading="lazy" data-action="preview" data-url="${url}" data-filename="${filename}">
        <div class="image-hover-bar">
          <div class="hover-group">
            <button type="button" class="tile-btn" data-action="ref" data-url="${url}" data-filename="${filename}">参考图</button>
            ${promptText ? `<button type="button" class="tile-btn" data-action="reuse" data-filename="${filename}">复用词</button>` : ''}
          </div>
          <div class="hover-group">
            <button type="button" class="tile-btn" data-action="download" data-url="${url}" data-filename="${filename}">下载</button>
            <button type="button" class="tile-btn danger" data-action="delete" data-filename="${filename}">删除</button>
          </div>
        </div>
        <div class="image-info">
          <div class="model-line">
            <span>${model}</span>
          </div>
          <div class="prompt-snippet" title="${promptText || filename}">${promptText || filename}</div>
        </div>
      </div>`;
  }).join('');
}

if (imageGrid) {
  imageGrid.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target || !imageGrid.contains(target)) return;
    const action = target.dataset.action;
    const url = target.dataset.url || '';
    const filename = target.dataset.filename || '';
    if (action === 'preview') {
      openPreview(url, filename);
      return;
    }
    event.stopPropagation();
    if (action === 'ref') {
      addReferenceFromUrl(url, filename);
    } else if (action === 'reuse') {
      reuseCardPrompt(filename);
    } else if (action === 'download') {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || 'image.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else if (action === 'delete') {
      deleteImage(filename, target);
    }
  });
}

function reuseCardPrompt(filename) {
  const p = window.AppState.promptByFilename[filename];
  if (!p) return;
  promptInput.value = p;
  updatePromptCount();
  showStatus('generateStatus', '已将图片提示词填入左侧创作台', 'success', 2000);
}

function armDeleteButton(btnEl, armedText) {
  if (!btnEl.dataset.original) btnEl.dataset.original = btnEl.textContent;
  btnEl.dataset.armed = '1';
  btnEl.textContent = armedText;
  clearTimeout(btnEl._armTimer);
  btnEl._armTimer = setTimeout(() => {
    btnEl.dataset.armed = '';
    btnEl.textContent = btnEl.dataset.original;
  }, 3000);
}

async function deleteImage(filename, btnEl) {
  if (!filename) return;
  if (btnEl && btnEl.dataset.armed !== '1') {
    armDeleteButton(btnEl, '确认？');
    return;
  }
  try {
    const resp = await fetch('/api/images/' + encodeURIComponent(filename), { method: 'DELETE' });
    const data = await resp.json();
    if (data.success) {
      window.AppState.allImages = window.AppState.allImages.filter(i => i.filename !== filename);
      delete window.AppState.promptByFilename[filename];
      if (previewFilename === filename) closePreview();
      renderGalleryFilter();
      showStatus('generateStatus', `已删除 ${filename}`, 'success', 2200);
    } else {
      alert('删除失败: ' + (data.error || '未知错误'));
    }
  } catch (e) {
    alert('删除失败: ' + e.message);
  }
}

async function loadImages() {
  try {
    const resp = await fetch('/api/images');
    const data = await resp.json();
    const imgs = Array.isArray(data.images) ? data.images : [];
    imgs.forEach(img => setPromptForFile(img.filename, img.prompt));
    window.AppState.allImages = imgs;
    renderGalleryFilter();
  } catch (e) {
    console.error(e);
  }
}

// ===== 状态条、本地日志与历史记录 =====
const statusTimers = new Map();
function showStatus(elementId, message, type, durationMs) {
  const el = document.getElementById(elementId);
  if (!el) return;
  if (statusTimers.has(elementId)) {
    clearTimeout(statusTimers.get(elementId));
    statusTimers.delete(elementId);
  }
  el.textContent = message;
  el.className = `status-bar active ${type}`;
  if (type === 'success' && durationMs !== 0) {
    const timer = setTimeout(() => {
      el.classList.remove('active');
      statusTimers.delete(elementId);
    }, durationMs || 3000);
    statusTimers.set(elementId, timer);
  }
}

function getLocalLogs() {
  try { return JSON.parse(localStorage.getItem(LOCAL_LOGS_KEY) || '[]'); } catch { return []; }
}

function addLog(message, type = 'info') {
  const logs = getLocalLogs();
  logs.push({ time: new Date().toLocaleTimeString(), message, type });
  if (logs.length > 30) logs.splice(0, logs.length - 30);
  try { localStorage.setItem(LOCAL_LOGS_KEY, JSON.stringify(logs)); } catch (e) {}
  loadLocalLogs();
}

function loadLocalLogs() {
  const logs = getLocalLogs();
  logContainer.innerHTML = logs.length
    ? logs.map(l => `<div class="log-line ${escapeHtml(l.type)}">[${escapeHtml(l.time)}] ${escapeHtml(l.message)}</div>`).join('')
    : '<div class="log-line info">暂无本地日志</div>';
}

function clearLogs() {
  localStorage.removeItem(LOCAL_LOGS_KEY);
  loadLocalLogs();
}

async function loadLogs() {
  try {
    const resp = await fetch('/api/logs');
    const data = await resp.json();
    if (Array.isArray(data.logs) && data.logs.length) {
      logContainer.innerHTML = data.logs.map(line => `<div class="log-line">${escapeHtml(line)}</div>`).join('');
    }
  } catch (e) {}
}

function getHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}

function saveToHistory(prompt, size, quality) {
  const history = getHistory();
  const record = { id: Date.now(), prompt, size, quality, sizeState: getSizeState() };
  const exists = history.find(h => h.prompt === prompt && h.size === size && h.quality === quality);
  if (!exists) {
    history.unshift(record);
    if (history.length > 25) history.pop();
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch (e) {}
  }
}

function renderHistory() {
  const list = getHistory();
  const el = document.getElementById('historyList');
  if (!list.length) {
    el.innerHTML = '<div class="empty-state" style="padding:24px;"><span>暂无历史记录</span></div>';
    return;
  }
  el.innerHTML = list.map(item => `
    <div class="history-item">
      <div class="info">
        <div class="prompt-text" title="${escapeHtml(item.prompt)}">${escapeHtml(item.prompt)}</div>
        <div class="meta">${escapeHtml(item.size)} · ${escapeHtml(item.quality)}</div>
      </div>
      <div style="display:flex;gap:6px;">
        <button type="button" class="mini-btn" onclick="loadFromHistory(${item.id})">填入</button>
        <button type="button" class="mini-btn danger" onclick="deleteFromHistory(${item.id})">删</button>
      </div>
    </div>`).join('');
}

function loadFromHistory(id) {
  const rec = getHistory().find(h => h.id === id);
  if (!rec) return;
  promptInput.value = rec.prompt;
  updatePromptCount();
  if (rec.sizeState && rec.sizeState.k) applySizeState(rec.sizeState);
  else applySizeString(rec.size);
  qualitySelect.value = rec.quality || 'medium';
  rememberSizeQuality();
  closeHistoryModal();
}

function deleteFromHistory(id) {
  const next = getHistory().filter(h => h.id !== id);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch (e) {}
  renderHistory();
}

function clearHistory() {
  if (confirm('确定清空全部历史提示词？')) {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  }
}

// ===== Socket.IO 事件监听 =====
socket.on('connect', () => { setConn(true); addLog('已连接到生图服务', 'info'); });
socket.on('disconnect', () => {
  setConn(false);
  if (window.AppState.activeTaskCount > 0) {
    window.AppState.activeTaskCount = 0;
    window.AppState.taskMeta.clear();
    updateGenerateButton();
    showStatus('generateStatus', '连接断开，未完成任务已中止', 'error');
  }
});

socket.on('config', (cfg) => {
  window.AppState.interfaces = cfg.interfaces || [];
  window.AppState.interfaces.forEach(i => { if (i.selected === undefined) i.selected = true; });
  applyInterfaceMemory();
  enforceSingleMode();
  renderInterfaces();
  updateSelectedCount();
});

socket.on('configUpdated', (cfg) => {
  window.AppState.interfaces = cfg.interfaces || [];
  applyInterfaceMemory();
  enforceSingleMode();
  renderInterfaces();
  updateSelectedCount();
  showStatus('configStatus', '接口配置已保存', 'success');
});

socket.on('generating', (data) => {
  showStatus('generateStatus', data.message, 'info');
  updateGenerationPanel(data && data.taskId, data && data.message);
});

socket.on('generated', (data) => {
  if (data && data.taskId) window.AppState.activeTaskCount = Math.max(0, window.AppState.activeTaskCount - 1);
  updateGenerateButton();
  const meta = data && data.taskId ? window.AppState.taskMeta.get(data.taskId) : null;
  if (data && data.taskId) window.AppState.taskMeta.delete(data.taskId);
  finishGenerationPanel(data && data.taskId, data);

  if (data.success) {
    const actual = Array.isArray(data.images) ? data.images : [];
    actual.forEach(img => {
      setPromptForFile(img.filename, img.prompt);
      if (!window.AppState.allImages.some(x => x.filename === img.filename)) {
        window.AppState.allImages.unshift(img);
      }
    });
    renderGalleryFilter();
    showStatus('generateStatus', `成功生成 ${actual.length} 张图片`, 'success');
    addLog(`生成完成：${actual.length} 张`, 'info');
    if (meta) saveToHistory(meta.prompt, meta.size, meta.quality);
  } else {
    const firstErr = data.errors && data.errors[0];
    showStatus('generateStatus', firstErr ? `生成失败: ${firstErr}` : '生成失败', 'error');
  }
  if (Array.isArray(data.errors)) data.errors.forEach(err => addLog(err, 'error'));
});

socket.on('error', (data) => {
  if (data && data.taskId) {
    window.AppState.activeTaskCount = Math.max(0, window.AppState.activeTaskCount - 1);
    window.AppState.taskMeta.delete(data.taskId);
    finishGenerationPanel(data.taskId, { errors: [data.message || '失败'], images: [] });
  }
  updateGenerateButton();
  const msg = (data && (data.message || data.error)) || '未知错误';
  showStatus('generateStatus', msg, 'error');
  addLog(`错误: ${msg}`, 'error');
});

// 初始化启动
loadImages();
loadLocalLogs();
refreshRestorerStatus();
setInterval(refreshRestorerStatus, 15000);
