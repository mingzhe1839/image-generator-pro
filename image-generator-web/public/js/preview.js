/* ===== 全屏灯箱预览（缩放、平移、2K/4K 本地超分、键盘切换、一键设为参考图） ===== */
let previewFilename = '';
let previewZoom = 0;
let previewPrompt = '';
window.__previewPanning = false;

function applyPreviewZoom() {
  const img = document.getElementById('previewImg');
  img.style.transform = 'none';
  if (previewZoom > 0 && img.naturalWidth > 0) {
    img.style.width = `${Math.round(img.naturalWidth * previewZoom)}px`;
    img.style.height = 'auto';
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
  } else {
    img.style.width = '';
    img.style.height = '';
    img.style.maxWidth = '100%';
    img.style.maxHeight = '68vh';
  }
  updatePreviewZoomLabel();
}

function getPreviewFitWidth(img) {
  const wrap = document.getElementById('previewWrap');
  const aspect = img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 1;
  return Math.min(wrap.clientWidth, img.naturalWidth, Math.round(window.innerHeight * 0.68) * aspect);
}

function updatePreviewZoomLabel() {
  const label = document.getElementById('previewZoomLabel');
  if (!label) return;
  const img = document.getElementById('previewImg');
  if (previewZoom > 0 && img.naturalWidth > 0) {
    const fitW = getPreviewFitWidth(img);
    if (fitW > 0) {
      label.textContent = `${Math.round((img.clientWidth / fitW) * 100)}%`;
      return;
    }
  }
  label.textContent = '适配';
}

function resetPreviewZoom() {
  previewZoom = 0;
  applyPreviewZoom();
  const wrap = document.getElementById('previewWrap');
  if (wrap) { wrap.scrollLeft = 0; wrap.scrollTop = 0; }
}

function openPreview(url, filename) {
  previewFilename = filename;
  resetPreviewZoom();
  const img = document.getElementById('previewImg');
  img.src = url;
  img.alt = filename;
  document.getElementById('previewName').textContent = filename;

  previewPrompt = typeof window.AppState.promptByFilename[filename] === 'string'
    ? window.AppState.promptByFilename[filename].trim()
    : '';
  const box = document.getElementById('previewPromptBox');
  const textEl = document.getElementById('previewPromptText');
  if (previewPrompt) {
    textEl.textContent = previewPrompt;
    box.style.display = '';
  } else {
    textEl.textContent = '';
    box.style.display = 'none';
  }
  document.getElementById('previewModal').classList.add('active');
}

function closePreview() {
  document.getElementById('previewModal').classList.remove('active');
  document.getElementById('previewImg').src = '';
  previewFilename = '';
  previewPrompt = '';
  resetPreviewZoom();
  const dbtn = document.getElementById('previewDeleteBtn');
  if (dbtn) {
    dbtn.dataset.armed = '';
    dbtn.textContent = '删除';
  }
}

function stepPreview(delta) {
  const list = window.AppState.allImages || [];
  if (!list.length || !previewFilename) return;
  const idx = list.findIndex(i => i.filename === previewFilename);
  if (idx < 0) return;
  const next = list[(idx + delta + list.length) % list.length];
  if (next) openPreview(next.url, next.filename);
}

function downloadPreview() {
  const img = document.getElementById('previewImg');
  if (img.src && img.src.startsWith('http')) window.open(img.src, '_blank');
}

function copyPreviewPrompt() {
  if (!previewPrompt) return;
  navigator.clipboard.writeText(previewPrompt).then(() => {
    showStatus('generateStatus', '已复制提示词到剪贴板', 'success', 2000);
  }).catch(() => {});
}

function reusePreviewPrompt() {
  if (!previewPrompt) return;
  const el = document.getElementById('prompt');
  el.value = previewPrompt;
  el.dispatchEvent(new Event('input'));
  closePreview();
  showStatus('generateStatus', '已填回提示词到创作台', 'success', 2000);
}

async function usePreviewAsRef() {
  if (!previewFilename) return;
  await addReferenceFromUrl(`/images/${encodeURIComponent(previewFilename)}`, previewFilename);
  closePreview();
}

function deletePreview() {
  if (!previewFilename) return;
  const btn = document.getElementById('previewDeleteBtn');
  if (btn.dataset.armed !== '1') {
    armDeleteButton(btn, '确认删除？');
    return;
  }
  deleteImage(previewFilename, null);
}

async function upscalePreview(tier) {
  if (!previewFilename) return;
  const tierKey = tier === '4k' ? '4k' : '2k';
  const tierLabel = tier === '4k' ? '4K' : '2K';
  const btn = document.getElementById('previewUpscale' + tierKey);
  if (!btn) return;
  const original = btn.textContent;
  let flashed = false;
  const restore = () => {
    clearTimeout(btn._flashTimer);
    btn.textContent = original;
    btn.disabled = false;
  };
  const flash = (text, ms = 2200) => {
    flashed = true;
    btn.textContent = text;
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(restore, ms);
  };
  btn.disabled = true;
  btn.textContent = '放大中...';
  try {
    const resp = await fetch('/api/upscale', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: previewFilename, tier: tierKey })
    });
    const data = await resp.json();
    if (data.success) {
      if (data.noop) {
        const msg = data.message || `图片已达 ${tierLabel}，无需放大`;
        showStatus('generateStatus', msg, 'warn');
        addLog(msg, 'warn');
        flash('无需放大');
      } else if (data.filename && data.filename !== previewFilename) {
        const rawPrompt = window.AppState.promptByFilename[previewFilename] || '';
        setPromptForFile(data.filename, rawPrompt);
        document.getElementById('previewImg').src = data.url || ('/images/' + encodeURIComponent(data.filename));
        document.getElementById('previewName').textContent = data.filename;
        previewFilename = data.filename;
        resetPreviewZoom();
        addLog(`已生成 ${tierLabel} 放大图: ${data.filename}`, 'info');
        showStatus('generateStatus', `已生成 ${tierLabel} 放大图（长边 ${data.width || '?'}px）`, 'success');
        loadImages();
        flash('已完成');
      }
    } else {
      const errMsg = data.error || '未知错误';
      showStatus('generateStatus', `放大失败: ${errMsg}`, 'error');
      addLog(`放大失败: ${errMsg}`, 'error');
      flash('失败');
    }
  } catch (e) {
    showStatus('generateStatus', `放大失败: ${e.message}`, 'error');
    addLog(`放大失败: ${e.message}`, 'error');
    flash('失败');
  } finally {
    if (!flashed) restore();
  }
}

(function initPreviewInteractions() {
  const previewWrap = document.getElementById('previewWrap');
  const previewImg = document.getElementById('previewImg');

  previewWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!previewImg.naturalWidth) return;
    const fitScale = getPreviewFitWidth(previewImg) / previewImg.naturalWidth;
    const curScale = previewImg.clientWidth / previewImg.naturalWidth;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const newScale = curScale * factor;
    const newZoom = newScale <= fitScale * 1.005 ? 0 : Math.min(5, newScale);
    if (newZoom === previewZoom) return;
    const rect = previewWrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const imgRect = previewImg.getBoundingClientRect();
    const ix = (mx - (imgRect.left - rect.left) + previewWrap.scrollLeft) / curScale;
    const iy = (my - (imgRect.top - rect.top) + previewWrap.scrollTop) / curScale;
    previewZoom = newZoom;
    applyPreviewZoom();
    const newScaleV = previewImg.clientWidth / previewImg.naturalWidth;
    const nRect = previewImg.getBoundingClientRect();
    previewWrap.scrollLeft = ix * newScaleV + (nRect.left - rect.left) - mx;
    previewWrap.scrollTop = iy * newScaleV + (nRect.top - rect.top) - my;
  }, { passive: false });

  previewImg.addEventListener('dblclick', resetPreviewZoom);
  previewImg.addEventListener('dragstart', (e) => e.preventDefault());

  let dragging = false, sx = 0, sy = 0, sl = 0, st = 0;
  previewWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const rect = previewWrap.getBoundingClientRect();
    if (rect.right - e.clientX < 16 || rect.bottom - e.clientY < 16) return;
    e.preventDefault();
    dragging = true;
    window.__previewPanning = false;
    sx = e.clientX; sy = e.clientY;
    sl = previewWrap.scrollLeft; st = previewWrap.scrollTop;
    previewWrap.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    previewWrap.scrollLeft = sl - (e.clientX - sx);
    previewWrap.scrollTop = st - (e.clientY - sy);
    window.__previewPanning = true;
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    previewWrap.style.cursor = 'zoom-in';
    setTimeout(() => { window.__previewPanning = false; }, 0);
  };
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);

  window.addEventListener('keydown', (e) => {
    if (!document.getElementById('previewModal').classList.contains('active')) return;
    if (e.key === 'Escape') closePreview();
    else if (e.key === 'ArrowLeft') stepPreview(-1);
    else if (e.key === 'ArrowRight') stepPreview(1);
  });
})();
