/* ===== 全局状态、尺寸计算与本地存储记忆（兼容全部历史 key） ===== */
const SIZE_TABLE = {
  '1K': { '1:1': [1024, 1024], '16:9': [1280, 720], '9:16': [720, 1280] },
  '2K': { '1:1': [2048, 2048], '16:9': [1920, 1080], '9:16': [1080, 1920] },
  '4K': { '1:1': [4096, 4096], '16:9': [3840, 2160], '9:16': [2160, 3840] }
};

const RATIOS = { '1:1': [1, 1], '16:9': [16, 9], '9:16': [9, 16] };
const MAX_EDGE = 6336;
const MAX_PIXELS = 17203200;

const SIZE_KEY = 'imageGenSize';
const SIZE_STATE_KEY = 'imageGenSizeState';
const QUALITY_KEY = 'imageGenQuality';
const MODEL_MEMORY_KEY = 'imageGenModelMemory';
const MODELS_MEMORY_KEY = 'imageGenModelsMemory';
const SELECTED_MEMORY_KEY = 'imageGenSelectedMemory';
const MULTI_MODE_KEY = 'imageGenMultiMode';
const LOCAL_LOGS_KEY = 'imageGenLogs';
const HISTORY_KEY = 'imageGenHistory';

window.AppState = {
  activeTaskCount: 0,
  taskMeta: new Map(),
  interfaces: [],
  multiMode: false,
  currentK: '1K',
  currentRatio: '1:1',
  allImages: [],
  refFiles: [],
  promptByFilename: {}
};

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeBaseKey(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

function getMissingFields(iface) {
  const missing = [];
  if (!iface || !String(iface.apiKey || '').trim()) missing.push('API Key');
  if (!iface || !String(iface.baseUrl || '').trim()) missing.push('接入地址');
  if (!iface || !String(iface.model || '').trim()) missing.push('模型');
  if (!iface || !String(iface.name || '').trim()) missing.push('名称');
  return missing;
}

function isUsable(iface) {
  return Boolean(iface) && iface.selected === true && getMissingFields(iface).length === 0;
}

function sanitizeSelection() {
  window.AppState.interfaces.forEach(iface => {
    if (getMissingFields(iface).length > 0) iface.selected = false;
  });
}

function saveModelMemory(iface) {
  if (!iface || !iface.baseUrl) return;
  const key = normalizeBaseKey(iface.baseUrl);
  try {
    const mem = JSON.parse(localStorage.getItem(MODEL_MEMORY_KEY) || '{}');
    if (iface.model) mem[key] = iface.model;
    localStorage.setItem(MODEL_MEMORY_KEY, JSON.stringify(mem));
  } catch (e) { /* ignore */ }
}

function saveModelsMemory(iface) {
  if (!iface || !iface.baseUrl || !iface.detectedModels) return;
  const key = normalizeBaseKey(iface.baseUrl);
  try {
    const mem = JSON.parse(localStorage.getItem(MODELS_MEMORY_KEY) || '{}');
    mem[key] = { models: iface.detectedModels, imageModels: iface.imageModels || [] };
    localStorage.setItem(MODELS_MEMORY_KEY, JSON.stringify(mem));
  } catch (e) { /* ignore */ }
}

function saveSelectedMemory(iface) {
  if (!iface || !iface.baseUrl) return;
  const key = normalizeBaseKey(iface.baseUrl);
  try {
    const mem = JSON.parse(localStorage.getItem(SELECTED_MEMORY_KEY) || '{}');
    mem[key] = Boolean(iface.selected);
    localStorage.setItem(SELECTED_MEMORY_KEY, JSON.stringify(mem));
  } catch (e) { /* ignore */ }
}

function applyInterfaceMemory() {
  let mem = {}, modelsMem = {}, selMem = {};
  try {
    mem = JSON.parse(localStorage.getItem(MODEL_MEMORY_KEY) || '{}');
    modelsMem = JSON.parse(localStorage.getItem(MODELS_MEMORY_KEY) || '{}');
    selMem = JSON.parse(localStorage.getItem(SELECTED_MEMORY_KEY) || '{}');
  } catch (e) { /* ignore */ }
  window.AppState.interfaces.forEach(iface => {
    const key = normalizeBaseKey(iface.baseUrl);
    if (mem[key]) iface.model = mem[key];
    if (modelsMem[key]) {
      iface.detectedModels = modelsMem[key].models;
      iface.imageModels = modelsMem[key].imageModels || [];
    }
    if (selMem[key] !== undefined) iface.selected = selMem[key];
  });
  sanitizeSelection();
}

function normalizeSize(w, h) {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  if (w > h * 3) w = Math.round(h * 3);
  if (h > w * 3) h = Math.round(w * 3);
  if (Math.max(w, h) > MAX_EDGE) return { error: `长边 ${Math.max(w, h)} 超过上限 ${MAX_EDGE}px` };
  if (w * h > MAX_PIXELS) return { error: `总像素 ${w * h} 超过上限 ${MAX_PIXELS}` };
  w = Math.max(16, Math.round(w / 16) * 16);
  h = Math.max(16, Math.round(h / 16) * 16);
  if (Math.max(w, h) > MAX_EDGE) return { error: `长边规整后超过上限 ${MAX_EDGE}px` };
  if (w * h > MAX_PIXELS) return { error: `总像素规整后超过上限 ${MAX_PIXELS}` };
  return { w, h };
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

function aspectRatio(w, h) {
  const d = gcd(Math.round(w), Math.round(h));
  return `${Math.round(w / d)}:${Math.round(h / d)}`;
}

function computeSizeSelection() {
  const st = window.AppState;
  if (st.currentK === 'custom') {
    const w = parseInt(document.getElementById('customW').value, 10) || 0;
    const h = parseInt(document.getElementById('customH').value, 10) || 0;
    if (w < 16 || h < 16) return { size: '', warn: '自定义宽高至少 16px' };
    if (w % 16 !== 0 || h % 16 !== 0) return { size: '', warn: '自定义宽高必须是 16 的倍数' };
    const n = normalizeSize(w, h);
    if (n.error) return { size: '', warn: n.error };
    return { size: `${n.w}x${n.h}`, ratio: aspectRatio(n.w, n.h), warn: '' };
  }
  if (st.currentK === 'prompt') {
    return { size: '', ratio: '', promptControlled: true, warn: '' };
  }
  const pair = SIZE_TABLE[st.currentK] && SIZE_TABLE[st.currentK][st.currentRatio];
  if (!pair) return { size: '', warn: '该档位/比例无校准尺寸，请切换或自定义' };
  return { size: `${pair[0]}x${pair[1]}`, ratio: st.currentRatio, warn: '' };
}

function setPromptForFile(filename, prompt) {
  if (filename && typeof prompt === 'string' && prompt.trim()) {
    window.AppState.promptByFilename[filename] = prompt;
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      resolve({ filename: file.name, mimeType: m ? m[1] : 'image/png', data: m ? m[2] : dataUrl });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
