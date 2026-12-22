const { resolveAppPath, resolveResourcePath } = require('./appPaths');
require('dotenv').config({ path: resolveAppPath('.env') });
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const axios = require('axios');
const ImageGenerator = require('./imageGenerator');
const logger = require('./logger');

const app = express();
const PORT = process.env.PORT || 3082;

function isAllowedLocalHost(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${PORT}`,
    `localhost:${PORT}`,
    `[::1]:${PORT}`,
    '127.0.0.1',
    'localhost',
    '[::1]'
  ]);
  return allowed.has(host);
}

function isAllowedLocalOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(String(originHeader));
    if (parsed.protocol !== 'http:') return false;
    return isAllowedLocalHost(parsed.host);
  } catch (e) {
    return false;
  }
}

app.use((req, res, next) => {
  if (!isAllowedLocalHost(req.headers.host)) {
    return res.status(403).json({ error: 'Forbidden host' });
  }
  if (req.headers.origin && !isAllowedLocalOrigin(req.headers.origin)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  return next();
});

const server = http.createServer(app);
const io = new Server(server, {
  // 图生图参考图以 base64 传输可能达数 MB，默认 1MB 上限会直接断开连接
  maxHttpBufferSize: 50 * 1024 * 1024, // 50MB
  allowRequest: (req, callback) => {
    const ok = isAllowedLocalHost(req.headers.host) && isAllowedLocalOrigin(req.headers.origin);
    callback(ok ? null : 'Forbidden origin', ok);
  }
});

app.use(express.json({ limit: '50mb' }));
app.use(express.static(resolveResourcePath('public')));

const generator = new ImageGenerator();

// 自动管理本地 Python GPU 超分服务：网页服务启动时拉起，网页服务退出时一起结束。
const RESTORER_URL = String(process.env.RESTORER_URL || 'http://127.0.0.1:8001').trim().replace(/\/+$/, '');
const RESTORER_MODEL = (() => {
  const value = String(process.env.RESTORER_MODEL || 'general').toLowerCase();
  return ['general', 'anime', 'nmkd'].includes(value) ? value : 'general';
})();
let restorerProcess = null;
let restorerStartPromise = null;

function findPython311() {
  const localPython = resolveResourcePath('restorer', '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(localPython)) return localPython;
  try {
    const result = spawnSync('py', ['-3.11', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    const executable = String(result.stdout || '').trim().split(/\r?\n/).pop();
    if (result.status === 0 && executable && fs.existsSync(executable)) return executable;
  } catch (error) {
    logger.warn(`未找到 Python 3.11: ${error.message}`);
  }
  return null;
}

async function restorerHealthy() {
  try {
    const response = await axios.get(`${RESTORER_URL}/health`, { timeout: 700 });
    return response.status === 200 && response.data && response.data.ok === true;
  } catch (error) {
    return false;
  }
}

async function startRestorerService() {
  if (process.env.RESTORER_AUTO_START === 'false') return;
  const servicePath = resolveResourcePath('restorer', 'service.py');
  const weightName = {
    anime: 'RealESRGAN_x4plus_anime_6B.pth',
    nmkd: '4x_NMKD-Superscale-SP_178000_G.pth'
  }[RESTORER_MODEL] || 'RealESRGAN_x4plus.pth';
  const weightPath = resolveResourcePath('restorer', 'weights', weightName);
  if (!fs.existsSync(servicePath) || !fs.existsSync(weightPath)) {
    logger.info(`未检测到本地 Python 超分服务或 ${weightName}，继续使用现有超分回退方案`);
    return;
  }

  process.env.RESTORER_URL = RESTORER_URL;
  if (await restorerHealthy()) {
    logger.info(`检测到已运行的本地超分服务: ${RESTORER_URL}`);
    return;
  }

  const python = findPython311();
  if (!python) {
    logger.warn('未找到 Python 3.11，本次不自动启动 GPU 超分；生成服务仍可正常使用');
    return;
  }

  const projectRoot = path.dirname(path.dirname(servicePath));
  restorerProcess = spawn(python, [
    '-m', 'uvicorn', 'restorer.service:app',
    '--host', '127.0.0.1', '--port', new URL(RESTORER_URL).port || '8001',
    '--no-access-log'
  ], {
    cwd: projectRoot,
    env: process.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  restorerProcess.stdout.on('data', data => logger.info(`[restorer] ${String(data).trim()}`));
  restorerProcess.stderr.on('data', data => {
    const text = String(data).trim();
    if (!text) return;
    if (/(error|traceback|exception|warning|critical)/i.test(text)) {
      logger.warn(`[restorer] ${text}`);
    } else {
      logger.info(`[restorer] ${text}`);
    }
  });
  restorerProcess.once('error', error => {
    logger.warn(`本地超分服务启动失败: ${error.message}`);
    restorerProcess = null;
    restorerStartPromise = null;
  });
  restorerProcess.once('close', (code, signal) => {
    if (!isShuttingDown && code !== 0) logger.warn(`本地超分服务已退出（code=${code}, signal=${signal || 'none'}）`);
    restorerProcess = null;
    restorerStartPromise = null;
  });
  logger.info(`正在自动启动本地 GPU 超分服务（Python 3.11，${RESTORER_MODEL} 模型）: ${RESTORER_URL}`);
}

function ensureRestorerService() {
  if (!restorerStartPromise) {
    restorerStartPromise = startRestorerService().catch(error => {
      logger.warn(`自动启动本地超分服务失败: ${error.message}`);
    });
  }
  return restorerStartPromise;
}

function stopRestorerService() {
  if (restorerProcess && !restorerProcess.killed) {
    const pid = restorerProcess.pid;
    // Windows 的 venv python.exe 可能再派生一个真实 Python 进程，递归结束
    // 进程树，避免关闭网页后 8001 端口仍被占用。
    if (process.platform === 'win32' && pid) {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); } catch (error) { /* ignore */ }
    } else {
      try { restorerProcess.kill(); } catch (error) { /* ignore */ }
    }
    restorerProcess = null;
  }
}

// 任务状态追踪
let activeTasks = 0;
let isShuttingDown = false;

// 存储接口配置（运行时内存中）
let interfaces = [];

// 加载保存的配置
const configPath = resolveAppPath('config.json');
if (fs.existsSync(configPath)) {
  try {
    const savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    // 加载时同样做完整性清理：旧配置里信息不全却标记为启用的接口，强制取消启用
    interfaces = sanitizeInterfaces(savedConfig.interfaces || []);
    logger.info('已加载保存的配置');
  } catch (error) {
    logger.error('加载配置失败', { error: error.message });
  }
}

// 保存配置（临时文件 + rename 原子写，并保留 .bak 备份）
function saveConfig() {
  const tmpPath = `${configPath}.tmp`;
  const bakPath = `${configPath}.bak`;
  try {
    const payload = JSON.stringify({ interfaces }, null, 2);
    if (fs.existsSync(configPath)) {
      try { fs.copyFileSync(configPath, bakPath); } catch (e) { /* ignore backup error */ }
    }
    fs.writeFileSync(tmpPath, payload, 'utf-8');
    fs.renameSync(tmpPath, configPath);
    logger.info('配置已保存');
  } catch (error) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
    logger.error('保存配置失败', { error: error.message });
  }
}

// 信息不全（API Key/接入地址/模型/名称为空）的接口不允许处于启用状态
function sanitizeInterfaces(list) {
  return (Array.isArray(list) ? list : []).map(i => {
    const iface = i && typeof i === 'object' ? { ...i } : {};
    const incomplete =
      !String(iface.apiKey || '').trim() ||
      !String(iface.baseUrl || '').trim() ||
      !String(iface.model || '').trim() ||
      !String(iface.name || '').trim();
    if (incomplete) iface.selected = false;
    return iface;
  });
}

function usableInterfaces(list) {
  return sanitizeInterfaces(list).filter(iface => iface.selected &&
    String(iface.apiKey || '').trim() &&
    String(iface.baseUrl || '').trim() &&
    String(iface.model || '').trim() &&
    String(iface.name || '').trim());
}

// WebSocket 连接
// WebSocket 连接
io.on('connection', (socket) => {
  logClientEvent('客户端已连接', socket);

  // 发送当前配置
  socket.emit('config', { interfaces });

  // 更新接口配置
  socket.on('updateInterfaces', (newInterfaces) => {
    interfaces = sanitizeInterfaces(newInterfaces);
    saveConfig();
    logger.info('接口配置已更新', { count: interfaces.length });
    socket.emit('configUpdated', { interfaces });
  });

  // 生成图片
  socket.on('generate', async (options) => {
    const safeOptions = options && typeof options === 'object' ? options : {};
    const { interfaces: selectedInterfaces, prompt, size, quality, n, referenceImages, taskId, outputTier } = safeOptions;

    // 与 REST 保持一致：只使用明确勾选且字段完整的接口
    const interfacesToUse = usableInterfaces(
      Array.isArray(selectedInterfaces) ? selectedInterfaces : interfaces
    );

    if (interfacesToUse.length === 0) {
      socket.emit('error', { taskId, message: '请至少选择一个接口' });
      return;
    }

    if (!prompt) {
      socket.emit('error', { taskId, message: '请输入提示词' });
      return;
    }

    activeTasks++;
    socket.emit('generating', { taskId, status: 'start', message: '开始生成...' });

    try {
      const result = await generator.generate({
        interfaces: interfacesToUse,
        prompt,
        size,
        quality,
        n: Math.max(1, Math.min(parseInt(n, 10) || 1, 4)),
        referenceImages,
        outputTier,
        onProgress: (message) => {
          socket.emit('generating', { taskId, status: 'progress', message });
        }
      });

      socket.emit('generated', {
        taskId,
        success: result.success,
        images: result.images.map(img => ({
          path: img.path,
          filename: img.filename,
          url: `/images/${encodeURIComponent(img.filename)}`,
          interfaceIndex: img.interfaceIndex,
          model: img.model,
          width: img.width,
          height: img.height,
          prompt: img.prompt || (generator.getImageMeta(img.filename) || {}).prompt || ''
        })),
        errors: result.errors,
        warnings: result.warnings,
        totalGenerated: result.totalGenerated
      });

    } catch (error) {
      logger.error('生成失败', { error: error.message });
      socket.emit('error', {
        taskId,
        message: error.message,
        details: error.response?.data
      });
    } finally {
      activeTasks--;
      checkShutdown('generate-finished');
    }
  });

  // 清除缓存
  socket.on('clearCache', () => {
    generator.clearCache();
    socket.emit('cacheCleared');
  });

  socket.on('disconnect', (reason) => {
    logClientEvent('客户端已断开', socket, reason);
    // 延迟检查关闭，给重连一些时间（仅启用自动关闭时）
    if (AUTO_SHUTDOWN) {
      setTimeout(() => {
        checkShutdown('client-disconnect');
      }, 5000);
    }
  });
});

// 连接/断开日志节流：防止"连接风暴"刷爆日志，同时附带 UA 与断开原因便于排查
let lastClientLogTime = 0;
let clientLogCount = 0;
const clientDisconnectReasons = {};
function logClientEvent(message, socket, reason) {
  clientLogCount++;
  if (reason) {
    clientDisconnectReasons[reason] = (clientDisconnectReasons[reason] || 0) + 1;
  }
  const now = Date.now();
  if (now - lastClientLogTime > 10000) {
    let ua = '';
    let transport = '';
    try {
      ua = (socket && socket.handshake && socket.handshake.headers && socket.handshake.headers['user-agent']) || '';
      transport = (socket && socket.conn && socket.conn.transport && socket.conn.transport.name) || '';
    } catch (e) { /* ignore */ }
    const reasons = Object.keys(clientDisconnectReasons).map(r => `${r} x${clientDisconnectReasons[r]}`).join(', ');
    if (reasons) {
      logger.info(`客户端连接风暴: 近10秒共 ${clientLogCount} 次, 断开原因: ${reasons}${ua ? `, UA=${ua}` : ''}`);
    } else {
      logger.info(`${message}${clientLogCount > 1 ? `（近10秒共 ${clientLogCount} 次）` : ''}${ua ? ` UA=${ua}` : ''}${transport ? ` transport=${transport}` : ''}`);
    }
    lastClientLogTime = now;
    clientLogCount = 0;
    for (const k of Object.keys(clientDisconnectReasons)) delete clientDisconnectReasons[k];
  }
}

// 可靠地统计已连接的 socket.io 客户端
// （io.engine.clientsCount 会把轮询传输中的瞬时连接也算进去，不可靠）
function connectedClientsCount() {
  try {
    if (io.sockets && io.sockets.sockets && typeof io.sockets.sockets.size === 'number') {
      return io.sockets.sockets.size;
    }
  } catch (e) { /* ignore */ }
  return io.engine.clientsCount;
}

// 自动关闭配置：
//   AUTO_SHUTDOWN=true 时，无客户端且无任务持续 IDLE_SHUTDOWN_SECONDS 秒后自动退出释放资源
//   （激进可设 10~30 秒；常驻可设 600 秒；设为 false 则永不自动退出）
const AUTO_SHUTDOWN = process.env.AUTO_SHUTDOWN === 'true';
const IDLE_SHUTDOWN_SECONDS = parseInt(process.env.IDLE_SHUTDOWN_SECONDS, 10) || 10;

let idleSince = null;
function checkShutdown(reason) {
  if (isShuttingDown) return;

  // 连续空闲计时：客户端数量与任务数都为零时开始累计
  if (connectedClientsCount() === 0 && activeTasks === 0) {
    if (idleSince === null) idleSince = Date.now();
    if (Date.now() - idleSince >= IDLE_SHUTDOWN_SECONDS * 1000) {
      logger.info(`触发自动关闭（${reason}）: 已连续空闲 ${IDLE_SHUTDOWN_SECONDS}s，释放资源`);
      gracefulShutdown();
    }
  } else {
    idleSince = null;
  }
}

// 定期检查关闭状态（仅在启用自动关闭时）
if (AUTO_SHUTDOWN) {
  setInterval(() => {
    if (!isShuttingDown) {
      checkShutdown('定期检查');
    }
  }, 5000); // 每5秒检查一次，检测更及时
}

// 优雅关闭
function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info('正在关闭服务...');

  // 等待所有任务完成
  const checkInterval = setInterval(() => {
    if (activeTasks === 0) {
      clearInterval(checkInterval);
      logger.info('所有任务已完成，关闭服务');
      server.close(() => {
        stopRestorerService();
        process.exit(0);
      });
      
      // 强制关闭超时（清理残留的 keep-alive 连接后退出）
      setTimeout(() => {
        logger.warn('强制关闭');
        try { server.closeAllConnections(); } catch (e) { /* ignore */ }
        try { server.closeIdleConnections(); } catch (e) { /* ignore */ }
        stopRestorerService();
        process.exit(0);
      }, 5000);
    } else {
      logger.info(`等待 ${activeTasks} 个任务完成...`);
    }
  }, 1000);
}

// API 路由

// 获取配置
app.get('/api/config', (req, res) => {
  res.json({ interfaces });
});

// 更新配置
app.post('/api/config', (req, res) => {
  interfaces = sanitizeInterfaces(req.body.interfaces || []);
  saveConfig();
  logger.info('接口配置已更新', { count: interfaces.length });
  res.json({ success: true, interfaces });
});

// 测试接口配置（免费探测：验证 Key 有效性并列出可用模型，不消耗生图额度）
app.post('/api/test-interface', async (req, res) => {
  const { baseUrl, apiKey } = req.body || {};

  if (!apiKey) {
    return res.json({ success: false, message: '请先填写 API Key' });
  }

  const normalizedBase = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const isAzure = /azure/i.test(normalizedBase);

  let url;
  const headers = { 'Content-Type': 'application/json' };
  try {
    if (isAzure) {
      headers['api-key'] = apiKey;
      url = `${normalizedBase}/models?api-version=${process.env.AZURE_API_VERSION || '2024-02-01'}`;
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
      // 部分中转站要求 /v1 前缀，缺省时自动补 /v1/models 兜底
      url = `${normalizedBase}/models`;
    }

    let response;
    try {
      response = await axios.get(url, { headers, timeout: 15000 });
    } catch (firstError) {
      // 路径缺失时重试 /v1/models（兼容 baseUrl 未带 /v1 的配置）
      if (!isAzure && !/\/v1\/models$/.test(url) && firstError.response && (firstError.response.status === 404 || firstError.response.status === 403 || firstError.response.status === 400)) {
        response = await axios.get(`${normalizedBase}/v1/models`, { headers, timeout: 15000 });
      } else {
        throw firstError;
      }
    }
    const data = response.data || {};
    const rawModels = Array.isArray(data) ? data : (data.data || []);
    const models = rawModels
      .map(m => (typeof m === 'string' ? m : (m && (m.id || m.model)) || ''))
      .filter(Boolean)
      .filter((v, i, arr) => arr.indexOf(v) === i); // 去重

    // 标记疑似生图模型（模型名含常见生图关键词）
    const imageKeywords = /image|gpt-image|dall|flux|sdxl|stable|sd-|draw|paint|t2i|midjourney|sana|kolors|hunyuan|nano-banana/i;
    const imageModels = models.filter(m => imageKeywords.test(m));

    const modelText = models.length > 0
      ? (imageModels.length > 0
          ? `可用模型 ${models.length} 个，疑似生图模型: ${imageModels.join(', ')}`
          : `可用模型 ${models.length} 个（未识别出生图模型）: ${models.slice(0, 10).join(', ')}${models.length > 10 ? '...' : ''}`)
      : 'Key 有效，但未返回模型列表（中转站可能不支持该接口）';

    return res.json({
      success: true,
      message: `✅ Key 有效！${modelText}`,
      models,
      imageModels
    });
  } catch (error) {
    const status = error.response && error.response.status;
    let detail = '';
    try {
      const d = error.response && error.response.data;
      if (d) {
        if (typeof d === 'string') detail = d;
        else if (d.error && typeof d.error === 'string') detail = d.error;
        else if (d.error && d.error.message) detail = d.error.message;
        else if (d.message) detail = d.message;
      }
    } catch (e) { /* ignore */ }
    const statusText = status
      ? `HTTP ${status}${status === 401 ? '（Key 无效）' : status === 403 ? '（无权限/模型不可用）' : ''}`
      : '网络错误或超时';
    return res.json({
      success: false,
      message: `❌ 测试失败: ${statusText}${detail ? ` — ${String(detail).slice(0, 300)}` : ''}`
    });
  }
});

// 生成图片（REST API，支持文生图；referenceImages 为图生图参考图 [{ data, mimeType, filename }]）
app.post('/api/generate', async (req, res) => {
  const { prompt, size, quality, n, referenceImages, outputTier, interfaces: requestedInterfaces } = req.body || {};
  const interfacesToUse = usableInterfaces(
    Array.isArray(requestedInterfaces) ? requestedInterfaces : interfaces
  );

  if (interfacesToUse.length === 0) {
    return res.status(400).json({ error: '请至少选择一个完整且已启用的接口' });
  }

  if (!prompt) {
    return res.status(400).json({ error: '请输入提示词' });
  }

  activeTasks++;

  try {
    const result = await generator.generate({
      interfaces: interfacesToUse,
      prompt,
      size,
      quality,
      n: Math.max(1, Math.min(parseInt(n, 10) || 1, 4)),
      referenceImages,
      outputTier
    });

    res.json({
      success: result.success,
      images: result.images.map(img => ({
        path: img.path,
        filename: img.filename,
        url: `/images/${img.filename}`,
        interfaceIndex: img.interfaceIndex,
        model: img.model,
        width: img.width,
        height: img.height,
        prompt: img.prompt || (generator.getImageMeta(img.filename) || {}).prompt || ''
      })),
      errors: result.errors,
      totalGenerated: result.totalGenerated
    });

  } catch (error) {
    logger.error('API 生成失败', { error: error.message });
    res.status(500).json({
      error: 'Image generation failed',
      message: error.message
    });
  } finally {
    activeTasks--;
  }
});

// 获取图片列表（支持 limit 参数，默认最近 200 张）
app.get('/api/images', (req, res) => {
  const imageDir = resolveImageDir();
  const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
  
  try {
    if (!fs.existsSync(imageDir)) {
      return res.json({ images: [] });
    }

    const files = fs.readdirSync(imageDir)
      .filter(file => /\.(png|jpe?g|webp|gif)$/i.test(file))
      .map(file => {
        const filepath = path.join(imageDir, file);
        const stats = fs.statSync(filepath);
        const meta = generator.getImageMeta(file) || {};
        return {
          filename: file,
          url: `/images/${encodeURIComponent(file)}`,
          size: stats.size,
          created: stats.birthtime,
          prompt: meta.prompt || '',
          model: meta.model || ''
        };
      })
      .sort((a, b) => new Date(b.created) - new Date(a.created))
      .slice(0, limit);

    res.json({ images: files });

  } catch (error) {
    logger.error('获取图片列表失败', { error: error.message });
    res.status(500).json({ error: 'Failed to get images' });
  }
});

// 清除缓存
app.post('/api/cache/clear', (req, res) => {
  generator.clearCache();
  res.json({ success: true });
});

// 删除图片（同步删除磁盘上的文件，同时清理缓存防止命中已删文件）
app.delete('/api/images/:filename', (req, res) => {
  const imageDir = resolveImageDir();
  // path.basename 防路径穿越
  const filename = path.basename(String(req.params.filename || ''));

  if (!filename || !/\.(png|jpe?g|webp|gif)$/i.test(filename)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }

  const filepath = path.join(imageDir, filename);
  try {
    if (!fs.existsSync(filepath)) {
      return res.status(404).json({ error: 'File not found' });
    }
    fs.unlinkSync(filepath);
    generator.removeImageMeta(filename); // 同步清理该图的提示词元数据
    generator.clearCache(); // 防止缓存命中已删除的文件
    logger.info(`图片已删除: ${filename}`);
    res.json({ success: true, filename });
  } catch (error) {
    logger.error('删除图片失败', { error: error.message });
    res.status(500).json({ error: 'Failed to delete image' });
  }
});

// 独立放大已生成的图片（传统插值到 2K/4K 档，PNG 输出）——预览弹窗「2K / 4K」按钮
app.post('/api/upscale', async (req, res) => {
  const filename = path.basename(String((req.body && req.body.filename) || ''));
  const tier = String((req.body && req.body.tier) || '2k').toLowerCase() === '4k' ? '4k' : '2k';

  if (!filename || !/\.(png|jpe?g|webp|gif)$/i.test(filename)) {
    return res.status(400).json({ error: '无效的文件名' });
  }

  activeTasks++;
  try {
    if (process.env.RESTORER_AUTO_START !== 'false' && !(await restorerHealthy())) {
      await ensureRestorerService();
    }
    const result = await generator.upscaleImage(filename, tier);
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('图片放大失败', { error: error.message, filename, tier });
    res.status(500).json({ error: error.message });
  } finally {
    activeTasks--;
    checkShutdown('upscale-finished');
  }
});

// 获取缓存统计
app.get('/api/cache/stats', (req, res) => {
  const stats = generator.getCacheStats();
  res.json(stats);
});

// 查看日志（只读取文件尾部，避免大文件全量读）
app.get('/api/logs', (req, res) => {
  const logDirEnv = process.env.LOG_DIR || './logs';
  const logDir = resolveAppPath(logDirEnv, './logs');
  const logFile = path.join(logDir, 'image-generator.log');

  try {
    if (!fs.existsSync(logFile)) {
      return res.json({ logs: [] });
    }

    const fd = fs.openSync(logFile, 'r');
    try {
      const stat = fs.fstatSync(fd);
      const readSize = Math.min(64 * 1024, stat.size); // 最多读尾部 64KB
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
      const text = buffer.toString('utf-8');
      const lines = text.split('\n').filter(line => line.trim()).slice(-200);
      res.json({ logs: lines });
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    logger.error('读取日志失败', { error: error.message });
    res.status(500).json({ error: 'Failed to read logs' });
  }
});

// 本地超分引擎状态只读查询
app.get('/api/restorer-status', async (req, res) => {
  const gpuOnline = await restorerHealthy();
  res.json({
    gpuOnline,
    model: RESTORER_MODEL,
    fallbackReady: Boolean(generator.hasRealSR && generator.hasRealSR())
  });
});

// 健康检查
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    activeTasks,
    connectedClients: connectedClientsCount()
  });
});

// 静态文件服务 - 图片（相对路径基于程序目录解析，兼容相对/绝对 IMAGE_OUTPUT_DIR）
function resolveImageDir() {
  const dir = process.env.IMAGE_OUTPUT_DIR || './generated_images';
  return resolveAppPath(dir, './generated_images');
}
app.use('/images', express.static(resolveImageDir()));

// 端口被占用时给出友好提示（避免裸奔的 EADDRINUSE 堆栈）
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`
╔════════════════════════════════════════════════════════════════════╗
║  ❌ 端口 ${PORT} 已被占用！                                            ║
║                                                                      ║
║  可能原因：服务已经在运行，或该端口被其他程序占用。                     ║
║                                                                      ║
║  解决方法：                                                          ║
║    1. 如果服务已在运行，直接访问 http://localhost:${PORT} 即可        ║
║    2. 如需更换端口，请修改 .env 文件中的 PORT 配置                    ║
╚════════════════════════════════════════════════════════════════════╝`);
    process.exit(1);
  }
  console.error('服务启动失败:', err);
  process.exit(1);
});

// 启动服务
server.listen(PORT, '127.0.0.1', () => {
  ensureRestorerService();
  logger.info(`🚀 生图服务已启动: http://localhost:${PORT}`);
  console.log(`
╔════════════════════════════════════════════════════════════════════╗
║           🖼️  生图工具 Pro 已启动！                                ║
╠════════════════════════════════════════════════════════════════════╣
║  📡 服务地址:  http://localhost:${PORT}                             ║
║  🌐 打开浏览器访问上述地址即可使用                                  ║
║                                                                    ║
║  ✨ 功能特性:                                                      ║
║     - 支持多个接口同时生成                                          ║
║     - 自定义接入地址、API Key、模型                                 ║
║     - 智能缓存                                                     ║
║     - 自动关闭（可选，默认常驻）                                   ║
╚════════════════════════════════════════════════════════════════════╝

📁 图片保存目录: ${process.env.IMAGE_OUTPUT_DIR || './generated_images'}
📝 日志目录: ${resolveAppPath(process.env.LOG_DIR, './logs')}
  `);
});

// 处理进程信号
process.on('unhandledRejection', (err) => {
  logger.error('Unhandled promise rejection', { error: err && err.message ? err.message : String(err) });
});
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('exit', stopRestorerService);

module.exports = { app, server, gracefulShutdown, stopRestorerService };
