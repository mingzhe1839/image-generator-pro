const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const NodeCache = require('node-cache');
const FormData = require('form-data');
const logger = require('./logger');
const { resolveAppPath, resolveRuntimeAssetPath } = require('./appPaths');

// 本地放大库（2K/4K 插值放大用）。可选依赖：未安装时跳过放大，保存原生尺寸
let sharp = null;
try {
  sharp = require('sharp');
} catch (e) {
  logger.warn('未检测到 sharp（本地放大库），2K/4K 选项将保存原生尺寸图片');
}

// 模型尺寸约束：最终输出自动规整到合法尺寸
//  - 宽高均为 16 的倍数
//  - 最大边长 6336px
//  - 宽高比不超过 3:1
//  - 总像素限制 655360 ~ 17203200（覆盖 4K 校准表中的最大尺寸 3584×4800）
const MAX_EDGE = 6336;
const MIN_PIXELS = 655360;
const MAX_PIXELS = 17203200;

// 把任意尺寸规整到模型合法尺寸：仅做 16 倍数与 3:1 比例约束、上限校验；
// 超限不再自动缩小（避免静默降级），直接抛错让用户手动改/重试。
function normalizeSize(w, h) {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  // 1) 宽高比 ≤ 3:1
  if (w > h * 3) w = Math.round(h * 3);
  if (h > w * 3) h = Math.round(w * 3);
  // 2) 长边 ≤ MAX_EDGE 与总像素范围校验：超出直接报错（不自动缩放）
  const longEdge = Math.max(w, h);
  const pix = w * h;
  if (longEdge > MAX_EDGE) {
    throw new Error(`尺寸 ${w}x${h} 长边 ${longEdge} 超过上限 ${MAX_EDGE}px，请改用更小尺寸`);
  }
  if (pix > MAX_PIXELS) {
    throw new Error(`尺寸 ${w}x${h} 总像素 ${pix} 超过上限 ${MAX_PIXELS}，请改用更小尺寸`);
  }
  // 3) 规整到 16 的倍数
  w = Math.max(16, Math.round(w / 16) * 16);
  h = Math.max(16, Math.round(h / 16) * 16);
  // 4) 规整后若越界（四舍五入上浮可能踩线）再次校验并报错，不静默压缩
  if (Math.max(w, h) > MAX_EDGE) {
    throw new Error(`尺寸 ${w}x${h} 规整后长边超过上限 ${MAX_EDGE}px，请改用更小尺寸`);
  }
  if (w * h > MAX_PIXELS) {
    throw new Error(`尺寸 ${w}x${h} 规整后总像素超过上限 ${MAX_PIXELS}，请改用更小尺寸`);
  }
  return { w, h };
}

// 解析 'WxH' → { w, h }（非法返回 null）
function parseSize(str) {
  const m = String(str || '').trim().toLowerCase().match(/^(\d+)\s*[x×]\s*(\d+)$/);
  if (!m) return null;
  const w = parseInt(m[1], 10);
  const h = parseInt(m[2], 10);
  if (!w || !h || w < 16 || h < 16) return null;
  return { w, h };
}

// 按长边判断放大档位后缀（2K=2560 / 4K=4096 体系）
function upscaleSuffix(longEdge) {
  if (longEdge >= 2816) return '4k';
  if (longEdge >= 2048) return '2k';
  return 'up';
}

// ===== 真实超分（Real-ESRGAN ncnn-vulkan） =====
// 引擎目录：程序目录下的 realesrgan\ 或 realesrgan\nihui-realsr\ 等（自动探测）
const REALSR_DIR_CANDIDATES = [
  resolveRuntimeAssetPath('realesrgan'),
  resolveRuntimeAssetPath('realesrgan', 'realsr-ncnn-vulkan-20220728-windows'),
  resolveRuntimeAssetPath('realesrgan', 'realsr-ncnn-vulkan-windows'),
  resolveRuntimeAssetPath('realesrgan', 'realesrgan-ncnn-vulkan-v0.2.0-windows')
];
const REALSR_EXE_NAMES = ['realsr-ncnn-vulkan.exe', 'realesrgan-ncnn-vulkan.exe'];

// 探测真实超分引擎是否可用（返回 exe 绝对路径；找不到返回 null）
function findRealSR() {
  if (findRealSR.cached !== undefined) return findRealSR.cached;
  let found = null;
  for (const dir of REALSR_DIR_CANDIDATES) {
    if (!fs.existsSync(dir)) continue;
    // 递归在该目录及子目录找 exe
    const stack = [dir];
    while (stack.length && !found) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
      for (const entry of entries) {
        if (entry.isDirectory()) { stack.push(path.join(cur, entry.name)); }
        else if (entry.isFile() && REALSR_EXE_NAMES.includes(entry.name)) {
          found = path.join(cur, entry.name);
          break;
        }
      }
    }
    if (found) break;
  }
  findRealSR.cached = found;
  if (found) logger.info(`检测到真实超分引擎: ${found}`);
  else logger.info('未检测到真实超分引擎（realsr-ncnn-vulkan），放大将回退 sharp 插值');
  return found;
}

// 用真实超分把图片放大到目标长边（保持原图比例）。成功返回 {ok,path}；失败/无引擎返回 {ok:false}
async function runRealSRUpscale(srcPath, outPath, targetLong) {
  let realSR = null;
  try { realSR = findRealSR(); } catch (e) { realSR = null; }
  if (!realSR || !sharp) return { ok: false, reason: 'no-engine' };

  // 读取原图尺寸
  const meta = await sharp(srcPath).metadata();
  const curW = meta.width || 0, curH = meta.height || 0;
  if (!curW || !curH) return { ok: false, reason: 'no-meta' };

  // Real-ESRGAN 以整数倍放大（-s 4 → 4x）。算出放大倍数：让 4x 后长边 >= 目标长边，
  // 再 resize 到精确目标长边（保持比例）
  const s = 4;
  await new Promise((resolve, reject) => {
    const proc = cp.spawn(realSR, [
      '-i', srcPath,
      '-o', outPath,
      '-s', String(s),
      '-g', '0',
      '-j', '2:2:2',
      '-f', 'png'
    ], { windowsHide: true, cwd: path.dirname(realSR), stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr.on('data', d => { errBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`RealSR 退出码 ${code}: ${errBuf.slice(-300)}`));
    });
  });
  return { ok: true, stage: 'realesrgan' };
}

// 可选 Python GPU 后端（ai-image-restorer）：未配置或服务不可用时返回失败，继续使用本地 RealSR。
async function runPythonRestorer(srcPath, outPath) {
  const serviceUrl = String(process.env.RESTORER_URL || '').trim().replace(/\/+$/, '');
  if (!serviceUrl) return { ok: false, reason: 'not-configured' };
  const form = new FormData();
  form.append('file', fs.createReadStream(srcPath), { filename: path.basename(srcPath), contentType: 'image/png' });
  const faceEnhance = String(process.env.RESTORER_FACE_ENHANCE || 'false').toLowerCase() === 'true';
  const response = await axios.post(`${serviceUrl}/enhance`, form, {
    headers: form.getHeaders(),
    params: { face_enhance: faceEnhance },
    responseType: 'arraybuffer',
    timeout: 300000,
    maxContentLength: 100 * 1024 * 1024,
    maxBodyLength: 100 * 1024 * 1024
  });
  fs.writeFileSync(outPath, Buffer.from(response.data));
  return { ok: true, stage: 'ai-image-restorer' };
}

class ImageGenerator {
  constructor() {
    // 输出目录：支持相对（基于程序目录解析）与绝对路径
    const outputDirEnv = process.env.IMAGE_OUTPUT_DIR || './generated_images';
    this.outputDir = resolveAppPath(outputDirEnv, './generated_images');
    this.apiTimeout = parseInt(process.env.API_TIMEOUT, 10) || 180000; // 默认 3 分钟（中转站排队慢）
    this.azureApiVersion = process.env.AZURE_API_VERSION || '2024-02-01';
    this.maxRetries = parseInt(process.env.API_MAX_RETRIES, 10) || 2;
    this.cache = new NodeCache({
      stdTTL: 3600, // 缓存1小时
      checkperiod: 120
    });

    // 确保输出目录存在
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
      logger.info(`创建输出目录: ${this.outputDir}`);
    }

    // 图片生成参数元数据（filename → { prompt, model, size, quality, timestamp, source }）
    // 优先使用 IMAGE_META_PATH；否则若输出目录已存在旧版 image-meta.json 则向后兼容继续读取，
    // 全新安装默认存放于 ./data/image-meta.json，避免暴露在静态 /images 目录下。
    const metaPathEnv = process.env.IMAGE_META_PATH;
    const legacyMetaPath = path.join(this.outputDir, 'image-meta.json');
    this.metaPath = metaPathEnv
      ? resolveAppPath(metaPathEnv, './data/image-meta.json')
      : (fs.existsSync(legacyMetaPath) ? legacyMetaPath : resolveAppPath('./data/image-meta.json'));
    const metaDir = path.dirname(this.metaPath);
    if (!fs.existsSync(metaDir)) {
      fs.mkdirSync(metaDir, { recursive: true });
    }
    this.imageMeta = this._loadImageMeta();
  }

  // ==================== 图片元数据（提示词等） ====================

  // 从磁盘加载元数据（损坏/缺失时回退空对象）
  _loadImageMeta() {
    try {
      if (fs.existsSync(this.metaPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.metaPath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      logger.warn('读取图片元数据失败，已忽略', { error: e.message });
    }
    return {};
  }

  // 保存元数据到磁盘（临时文件 + rename 真原子写）
  _saveImageMeta() {
    const tmpPath = `${this.metaPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.imageMeta, null, 2), 'utf-8');
      fs.renameSync(tmpPath, this.metaPath);
    } catch (e) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
      logger.warn('保存图片元数据失败', { error: e.message });
    }
  }

  // 记录某张图片的生成参数（filename 为最终落盘文件名）
  recordImageMeta(filename, meta) {
    if (!filename) return;
    this.imageMeta[filename] = {
      prompt: String(meta.prompt || ''),
      model: meta.model || '',
      size: meta.size || '',
      quality: meta.quality || '',
      timestamp: meta.timestamp || Date.now(),
      source: meta.source || ''
    };
    this._saveImageMeta();
  }

  // 查询单张图片的元数据
  getImageMeta(filename) {
    if (!filename) return null;
    return this.imageMeta[filename] || null;
  }

  // 查询全部元数据（副本，防止外部修改内部状态）
  getAllImageMeta() {
    return { ...this.imageMeta };
  }

  // 删除某张图片的元数据
  removeImageMeta(filename) {
    if (filename && this.imageMeta[filename]) {
      delete this.imageMeta[filename];
      this._saveImageMeta();
    }
  }

  /**
   * 生成图片
   * @param {Object} options - 生成选项
   * @param {Array} options.interfaces - 接口配置数组
   * @param {string} options.prompt - 图片描述
   * @param {string} options.size - 图片尺寸
   * @param {string} options.quality - 质量
   * @param {number} options.n - 每个接口生成数量
   * @param {Array} options.referenceImages - 参考图（图生图模式）：[{ data: base64, mimeType, filename }]
   * @param {function} options.onProgress - 进度回调
   * @returns {Promise<Object>} - 生成结果
   */
  async generate(options = {}) {
    const {
      interfaces = [],
      prompt,
      size = null,
      quality = '',
      n = 1,
      referenceImages,
      onProgress
    } = options;

    if (!prompt) {
      throw new Error('Prompt is required');
    }

    if (interfaces.length === 0) {
      throw new Error('至少需要一个接口配置');
    }

    // 数量钳制在 1-10，防止 0 或超大值
    const count = Math.max(1, Math.min(parseInt(n, 10) || 1, 4));
    const refs = Array.isArray(referenceImages) && referenceImages.length > 0 ? referenceImages : undefined;

    // 检查缓存
    const cacheKey = this._generateCacheKey({ interfaces, prompt, size, quality, n: count, referenceImages: refs, outputTier: options.outputTier });
    const cachedResult = this.cache.get(cacheKey);
    if (cachedResult) {
      logger.info('使用缓存结果', { cacheKey });
      if (onProgress) onProgress('使用缓存结果...');
      return cachedResult;
    }

    logger.info('开始生成图片', {
      interfacesCount: interfaces.length,
      prompt: prompt.substring(0, 100) + (prompt.length > 100 ? '...' : ''),
      size,
      quality,
      n: count
    });

    // ===== 尺寸策略 =====
    // 1) 档位目标（tierTarget）：客户端算好的目标尺寸（固定档位 / 自定义）。
    //    请求上游时只做 16 倍数规整（不压像素下限）。
    // 2) 请求尺寸：固定档位/自定义原样发给上游；提示词控制模式不发送 size。
    // 3) 上游拒收时【不自动回退尺寸】，错误如实抛出，由用户手动重试。
    // 4) 输出尺寸（outputTier）：original=原图（上游返回即存）；2k/4k=生成结果再本地插值放大到对应长边。
    const parsedSize = parseSize(size);
    const tierTarget = parsedSize ? normalizeSize(parsedSize.w, parsedSize.h) : null;
    const tierLong = tierTarget ? Math.max(tierTarget.w, tierTarget.h) : 0;
    // 请求尺寸：固定预设原样发送（例如 1920x1080 的 1080 并非 16 的倍数）；
    // 自定义尺寸由前端校验 16 的倍数，后端只负责解析和上限检查。
    const reqW = parsedSize ? parsedSize.w : 0;
    const reqH = parsedSize ? parsedSize.h : 0;
    const requestSize = parsedSize ? `${reqW}x${reqH}` : (size || '');
    // 不自动回退降级：fallbackSize 只保留给「请求完全无 size」时的默认（应不会发生）
    const fallbackSize = '1024x1024';
    // 输出尺寸（本地放大目标）：仅当用户显式选择 outputTier=2k/4k 时计算；不因被拒自动兜底
    const outputLong = options.outputTier === '4k' ? 4096 : (options.outputTier === '2k' ? 2560 : 0);
    let upscaleTarget = null;
    if (outputLong > 0 && reqW > 0 && reqH > 0) {
      // 按请求尺寸（客户端比例，已 16 倍数规整）放大到输出长边，保持用户所选比例
      const r = reqW / reqH;
      const tw = reqW >= reqH ? outputLong : Math.round(outputLong * r);
      const th = reqW >= reqH ? Math.round(outputLong / r) : outputLong;
      upscaleTarget = normalizeSize(tw, th);
    }
    const finalLong = upscaleTarget ? Math.max(upscaleTarget.w, upscaleTarget.h) : 0;
    if (tierTarget) {
      logger.info(`档位目标: ${requestSize}，直接请求上游（不自动回退）；输出尺寸: ${outputLong > 0 ? (outputLong >= 4096 ? '4K' : '2K') + ' 放大' : '原图'}，最终放大目标 ${upscaleTarget ? `${upscaleTarget.w}x${upscaleTarget.h}` : '无'}`);
    } else if (!requestSize) {
      logger.info('提示词控制比例：请求上游时不发送 size 参数');
    }
    if (finalLong > 0 && !sharp) {
      logger.warn('未安装 sharp，本地放大不可用（输出尺寸将保持上游返回）');
    }

    const allResults = [];
    const errors = [];
    const warnings = [];

    // 并行调用所有接口
    const promises = interfaces.map(async (iface, index) => {
      const { apiKey, baseUrl, model } = iface;

      if (!apiKey) {
        const error = `接口 ${index + 1}: API Key 为空`;
        errors.push(error);
        if (onProgress) onProgress(error);
        return [];
      }

      try {
        if (onProgress) onProgress(`接口 ${index + 1}: 开始生成...`);

        const images = await this._generateFromInterface({
          apiKey,
          baseUrl: baseUrl || 'https://api.openai.com/v1',
          model: model || 'gpt-image-2',
          prompt,
          size: requestSize,
          fallbackSize,
          quality,
          n: count,
          referenceImages: refs,
          onProgress: (msg) => {
            if (onProgress) onProgress(`接口 ${index + 1}: ${msg}`);
          }
        });

        if (images.length < count) {
          const warning = `接口 ${index + 1}: 上游请求 ${count} 张但只返回 ${images.length} 张，可能已按多张计费，请检查该接口的 n 参数支持情况`;
          warnings.push(warning);
          logger.warn(warning);
          if (onProgress) onProgress(warning);
        }

        // 保存图片（支持 b64_json 与 url 两种返回）
        const savedImages = [];
        // 输出尺寸放大档（_2k/_4k/_up 后缀，便于识别）；无放大则用原始扩展名
        const tierSuffix = finalLong > 1792 ? `_${upscaleSuffix(finalLong)}` : '';
        for (let i = 0; i < images.length; i++) {
          const imageData = images[i];
          const rawExt = this._detectExtension(imageData.url);
          const rand = Math.random().toString(36).slice(2, 6);
          const baseName = `image_${index + 1}_${Date.now()}_${i + 1}_${rand}`;
          let filename = `${baseName}${tierSuffix}.${rawExt}`;
          let filepath = path.join(this.outputDir, filename);

          if (imageData.b64_json) {
            await fs.promises.writeFile(filepath, Buffer.from(imageData.b64_json, 'base64'));
          } else if (imageData.url) {
            await this.downloadImage(imageData.url, filename);
          } else {
            throw new Error('接口返回的数据中没有图片内容（既无 b64_json 也无 url）');
          }

          // 本地放大：仅当存在放大目标（输出尺寸 2K/4K 放大）且上游返回小于目标时执行——
          // 真实超分（Real-ESRGAN）优先，失败回退 sharp lanczos 插值，PNG 输出，保持原图比例。
          // 输出尺寸=原图且 1K 档：上游只给 1024² 时直接保留（不裁成异形损失画面）
          if (upscaleTarget && sharp) {
            const meta2 = await sharp(filepath).metadata();
            const rw = meta2.width || 0;
            const rh = meta2.height || 0;
            if (rw < upscaleTarget.w || rh < upscaleTarget.h) {
              if (onProgress) onProgress(`接口 ${index + 1}: 上游返回 ${rw}×${rh}，本地放大至 ${upscaleTarget.w}×${upscaleTarget.h}（真实超分/插值，PNG）...`);
              const pngName = `${baseName}${tierSuffix}.png`;
              const pngPath = path.join(this.outputDir, pngName);
              const tmpPath = pngPath + '.upscaled.tmp';
              // 先尝试真实超分（4x → 缩到目标），失败则 lanczos 插值回退
              let usedRealSR = false;
              try {
                const realSRTmp = pngPath + '.realesrgan.tmp.png';
                const realSR = await runRealSRUpscale(filepath, realSRTmp, Math.max(upscaleTarget.w, upscaleTarget.h));
                if (realSR.ok && fs.existsSync(realSRTmp)) {
                  await sharp(realSRTmp)
                    .resize(upscaleTarget.w, upscaleTarget.h, { kernel: 'lanczos3', fit: 'cover', position: 'centre' })
                    .png()
                    .toFile(tmpPath);
                  try { fs.unlinkSync(realSRTmp); } catch (e) { /* ignore */ }
                  usedRealSR = true;
                } else {
                  throw new Error(realSR.reason || 'no-engine');
                }
              } catch (e) {
                logger.warn(`真实超分不可用（${e.message}），生成流回退 lanczos 插值放大`);
                await sharp(filepath)
                  .resize(upscaleTarget.w, upscaleTarget.h, { kernel: 'lanczos3', fit: 'cover', position: 'centre' })
                  .sharpen()
                  .png()
                  .toFile(tmpPath);
              }
              await fs.promises.rename(tmpPath, pngPath);
              if (pngPath !== filepath) {
                try { fs.unlinkSync(filepath); } catch (e) { /* ignore */ }
              }
              filename = pngName;
              filepath = pngPath;
              logger.info(`图片已本地放大: ${filename} (${rw}x${rh} → ${upscaleTarget.w}x${upscaleTarget.h})${usedRealSR ? ' [Real-ESRGAN]' : ''}`);
            }
          } else if (upscaleTarget && !sharp) {
            logger.warn(`未安装 sharp，无法本地放大，已保存上游返回尺寸: ${filename}`);
          }

          let finalWidth = 0;
          let finalHeight = 0;
          if (sharp) {
            try {
              const finalMeta = await sharp(filepath).metadata();
              finalWidth = finalMeta.width || 0;
              finalHeight = finalMeta.height || 0;
            } catch (e) { /* 尺寸读取失败不影响图片保存 */ }
          }
          savedImages.push({
            path: filepath,
            filename,
            interfaceIndex: index + 1,
            model: model || 'gpt-image-2',
            prompt,
            width: finalWidth,
            height: finalHeight,
            revised_prompt: imageData.revised_prompt
          });

          // 记录生成参数元数据（预览放大时回显提示词，便于再次使用）
          this.recordImageMeta(filename, {
            prompt,
            model: model || 'gpt-image-2',
            size: requestSize,
            quality: quality || '',
            timestamp: Date.now()
          });

          logger.info(`图片已保存: ${filename}`);
          if (onProgress) onProgress(`接口 ${index + 1}: 图片 ${i + 1}/${images.length} 已保存`);
        }

        return savedImages;

      } catch (error) {
        // 把中转站返回的详细错误信息一并展示，方便定位问题
        const detail = this._extractErrorMessage(error);
        const errorMsg = `接口 ${index + 1} 失败: ${error.message}${detail ? ` — ${detail}` : ''}`;
        errors.push(errorMsg);
        logger.error(errorMsg, { error: error.message, detail });
        if (onProgress) onProgress(errorMsg);
        return [];
      }
    });

    // 等待所有接口完成
    const results = await Promise.all(promises);
    results.forEach(images => allResults.push(...images));

    const finalResult = {
      success: allResults.length > 0,
      images: allResults,
      errors: errors.length > 0 ? errors : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
      totalGenerated: allResults.length
    };

    // 缓存结果
    if (allResults.length > 0) {
      this.cache.set(cacheKey, finalResult);
      logger.info('结果已缓存', { cacheKey });
    }

    logger.info('图片生成完成', {
      totalGenerated: allResults.length,
      errorsCount: errors.length,
      warningsCount: warnings.length,
      outputDir: this.outputDir
    });

    return finalResult;
  }

  /**
   * 从单个接口生成图片
   * 兼容性处理：
   *  - OpenAI 标准格式（Bearer 认证）
   *  - Azure OpenAI（api-key 头 + api-version 查询参数）
   *  - 中转站返回 url 或 b64_json 都支持
   *  - 文生图（/images/generations，JSON）与图生图（/images/edits，multipart）双通道
   *  - 部分模型/中转站不认 response_format / quality / size / n 参数时自动降级重试
   */
  async _generateFromInterface(options) {
    const { apiKey, baseUrl, model, prompt, size, quality, n, referenceImages, onProgress, fallbackSize } = options;
    const normalizedBase = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const isAzure = /azure/i.test(normalizedBase);
    const isEdit = Array.isArray(referenceImages) && referenceImages.length > 0;

    const headers = { 'Content-Type': 'application/json' };
    if (isAzure) {
      headers['api-key'] = apiKey;
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const action = isEdit ? 'edits' : 'generations';
    let endpoint = isAzure
      ? `${normalizedBase}/images/${action}?api-version=${this.azureApiVersion}`
      : `${normalizedBase}/images/${action}`;

    // 请求体：先带全参数，遇到中转站/模型不支持时逐级降级
    const payload = { model, prompt, n };
    if (size) payload.size = size;
    if (quality) payload.quality = quality;
    let withFormat = true; // response_format: 'b64_json'

    let lastError = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      let body;
      let requestHeaders = headers;
      if (isEdit) {
        // 图生图：multipart/form-data
        body = this._buildEditForm(payload, withFormat, referenceImages);
        requestHeaders = { ...headers, ...body.getHeaders() };
      } else {
        body = { ...payload };
        if (withFormat) body.response_format = 'b64_json';
      }

      try {
        const response = await this._requestWithRetry(endpoint, body, requestHeaders);
        const items = this._normalizeImages(response.data);
        if (items.length > 0) {
          return items;
        }

        // 响应成功但解析不出图片（如中转站返回 HTML 页面/空 data/未知结构）：
        // 记录返回内容，并按路径/参数逐级降级重试
        lastError = Object.assign(
          new Error(`接口返回的数据为空（返回内容: ${this._describeResponse(response.data)}）`),
          { noRetry: true }
        );
        // 返回 HTML 说明路径不对（部分中转站把缺 /v1 的路径当网页请求）→ 补上 /v1 重试
        if (!isAzure && !/\/v1\/images\//.test(endpoint) && this._looksLikeHtml(response.data)) {
          endpoint = `${normalizedBase}/v1/images/${action}`;
          if (onProgress) onProgress(`接口路径缺少 /v1，已切换为 /v1/images/${action} 重试...`);
          continue;
        }
        if (payload.quality) {
          delete payload.quality;
          if (onProgress) onProgress('该模型不支持 quality 参数，已移除后重试...');
          continue;
        }
        if (withFormat) {
          withFormat = false;
          if (onProgress) onProgress('该中转站不支持 b64_json，已切换为 URL 模式重试...');
          continue;
        }
        // 尺寸不回退：请求什么尺寸就坚持什么尺寸，无法解析时直接交给最终报错（不自动改尺寸）
        if (payload.n > 1) {
          payload.n = 1;
          if (onProgress) onProgress('该模型仅支持 n=1，已改为单张重试...');
          continue;
        }
        throw lastError;
      } catch (error) {
        if (error.noRetry) throw error;
        lastError = error;

        const status = error.response && error.response.status;
        const message = this._extractErrorMessage(error);

        // 中转站/模型不认某些参数时，降级重试（仅针对 400/422 类参数错误）
        if (status === 400 || status === 422) {
          if (withFormat && /response_format|b64_json/i.test(message)) {
            withFormat = false;
            if (onProgress) onProgress('该中转站不支持 b64_json，已切换为 URL 模式重试...');
            continue;
          }
          if (payload.quality && /quality/i.test(message)) {
            delete payload.quality;
            if (onProgress) onProgress('该模型不支持 quality 参数，已移除后重试...');
            continue;
          }
          // 尺寸不支持：不自动回退缩放，把原始报错如实抛出，由用户手动换尺寸/重试
          if (payload.size && /size|resolution/i.test(message)) {
            if (onProgress) onProgress(`该模型不支持尺寸 ${size}: ${message}`);
            throw Object.assign(new Error(`尺寸 ${size} 不被上游支持: ${message}`), { noRetry: true });
          }
          if (payload.n > 1 && /n\b|count|数量/i.test(message)) {
            payload.n = 1;
            if (onProgress) onProgress('该模型仅支持 n=1，已改为单张重试...');
            continue;
          }
        }
        throw error;
      }
    }
    throw lastError || new Error('多次尝试后仍然失败');
  }

  /**
   * 构建图生图的 multipart 表单（OpenAI 兼容 /images/edits）
   */
  _buildEditForm(payload, withFormat, referenceImages) {
    const fd = new FormData();
    fd.append('model', payload.model);
    fd.append('prompt', payload.prompt);
    fd.append('n', String(payload.n));
    if (payload.size) fd.append('size', payload.size);
    if (payload.quality) fd.append('quality', payload.quality);
    if (withFormat) fd.append('response_format', 'b64_json');

    const single = referenceImages.length === 1;
    for (const img of referenceImages) {
      const buffer = Buffer.from(img.data || '', 'base64');
      const mime = img.mimeType || 'image/png';
      const filename = img.filename || `ref_${Date.now()}.png`;
      // 单图用 image，多图用 image[]（与中转站文档一致）
      fd.append(single ? 'image' : 'image[]', buffer, { filename, contentType: mime });
    }
    return fd;
  }

  /**
   * 判断响应是否为 HTML 页面（说明请求被当成了网页请求）
   */
  _looksLikeHtml(data) {
    return typeof data === 'string' && /^\s*</.test(data);
  }

  /**
   * 简要描述接口返回的内容（用于错误提示，方便排查）
   */
  _describeResponse(data) {
    if (typeof data === 'string') return data.slice(0, 120);
    try {
      const s = JSON.stringify(data);
      return s ? s.slice(0, 120) : '(空)';
    } catch (e) {
      return '(无法序列化)';
    }
  }

  /**
   * 带重试的 POST 请求（429 限流 / 5xx 服务端错误 / 超时 自动重试）
   */
  async _requestWithRetry(url, body, headers) {
    const maxRetries = this.maxRetries;
    for (let attempt = 0; ; attempt++) {
      try {
        return await axios.post(url, body, { headers, timeout: this.apiTimeout });
      } catch (error) {
        const status = error.response && error.response.status;
        const retriable =
          status === 429 ||
          (status >= 500 && status <= 599) ||
          (!status && error.code === 'ECONNABORTED');
        if (!retriable || attempt >= maxRetries) throw error;

        const wait = 1000 * (attempt + 1);
        logger.warn(`请求失败，${wait}ms 后重试`, { status, attempt: attempt + 1, url });
        await new Promise(resolve => setTimeout(resolve, wait));
      }
    }
  }

  /**
   * 归一化接口返回的图片数据（兼容多种返回结构）
   *  - { data: [ { b64_json } ] }   OpenAI 标准
   *  - { data: [ { url } ] }        大部分中转站
   *  - 直接返回数组
   *  - url 为 data:image 数据 URI
   */
  _normalizeImages(data) {
    // 兼容标准 OpenAI、部分中转站的 data/images/results 包装，以及单图对象。
    let items = data;
    for (let depth = 0; depth < 4 && items && !Array.isArray(items); depth++) {
      if (Array.isArray(items.data)) items = items.data;
      else if (Array.isArray(items.images)) items = items.images;
      else if (Array.isArray(items.results)) items = items.results;
      else if (items.data && typeof items.data === 'object') items = items.data;
      else if (items.image && typeof items.image === 'object') items = [items.image];
      else break;
    }
    if (!Array.isArray(items)) return [];

    const result = [];
    for (const item of items) {
      if (!item) continue;
      const url = typeof item === 'string' ? item : item.url;
      const b64 = typeof item === 'object' ? (item.b64_json || item.base64 || item.b64) : null;
      const revisedPrompt = typeof item === 'object' ? item.revised_prompt : undefined;

      // data URI 形式的 url → 转成 base64 处理
      if (typeof url === 'string' && url.startsWith('data:image')) {
        const m = url.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
        if (m) {
          result.push({ b64_json: m[1], revised_prompt: revisedPrompt });
          continue;
        }
      }

      if (b64 || url) {
        result.push({ b64_json: b64, url, revised_prompt: revisedPrompt });
      }
    }
    return result;
  }

  /**
   * 根据 url 推断图片扩展名（默认 png）
   */
  _detectExtension(url) {
    if (url && typeof url === 'string') {
      const m = /\.(png|jpe?g|webp|gif)(\?|$)/i.exec(url);
      if (m) return m[1].toLowerCase().replace('jpeg', 'jpg');
    }
    return 'png';
  }

  /**
   * 从 axios 错误中提取中转站返回的错误详情
   */
  _extractErrorMessage(error) {
    const data = error && error.response && error.response.data;
    if (!data) return '';
    try {
      if (typeof data === 'string') return data.slice(0, 500);
      if (data.error) {
        if (typeof data.error === 'string') return data.error.slice(0, 500);
        if (data.error.message) return String(data.error.message).slice(0, 500);
        return JSON.stringify(data.error).slice(0, 500);
      }
      if (data.message) return String(data.message).slice(0, 500);
      return JSON.stringify(data).slice(0, 500);
    } catch (e) {
      return '';
    }
  }

  /**
   * 生成缓存键（包含 baseUrl，避免不同中转站同模型串缓存）
   */
  _generateCacheKey(options) {
    const { interfaces, prompt, size, quality, n, referenceImages, outputTier } = options;
    const keyData = {
      interfaces: interfaces.map(i => ({
        baseUrl: String(i.baseUrl || '').replace(/\/+$/, ''),
        model: i.model
      })),
      prompt,
      size,
      quality,
      n,
      outputTier: outputTier || 'original'
    };
    // 图生图：参考图内容哈希也计入缓存 key，不同参考图不串缓存
    if (Array.isArray(referenceImages) && referenceImages.length > 0) {
      keyData.referenceImages = referenceImages.map(img => {
        const hash = crypto.createHash('md5');
        hash.update(img.data || '');
        return `${img.mimeType || 'image/png'}:${hash.digest('hex')}`;
      });
    }
    return JSON.stringify(keyData);
  }

  /**
   * 清除缓存
   */
  clearCache() {
    this.cache.flushAll();
    logger.info('缓存已清除');
  }

  /**
   * 独立放大任意已生成的图片（传统插值，PNG 输出）——预览弹窗「2K / 4K」按钮用。
   * 与生成时的尺寸无关：无论原图是什么分辨率/尺寸，都可按档位处理。
   * @param {string} filename - 原图文件名
   * @param {string} tier - 目标档位：'2k'（长边 2560）| '4k'（长边 4096），保持原图比例
   * @returns {Promise<{filename, url, width, height, noop?, message?}>}
   */
  async upscaleImage(filename, tier) {
    if (!sharp) throw new Error('未安装 sharp（本地放大库），无法放大');
    const safeName = path.basename(String(filename || ''));
    if (!safeName || !/\.(png|jpe?g|webp|gif)$/i.test(safeName)) {
      throw new Error('无效的文件名');
    }
    const srcPath = path.join(this.outputDir, safeName);
    if (!fs.existsSync(srcPath)) throw new Error('文件不存在: ' + safeName);

    const meta = await sharp(srcPath).metadata();
    const curW = meta.width || 0;
    const curH = meta.height || 0;
    const curLong = Math.max(curW, curH);

    // 所有原图档位都允许进入超分；已达到目标档位时下面会直接返回 noop。

    const tierKey = String(tier || '2k').toLowerCase() === '4k' ? '4k' : '2k';
    const targetLong = tierKey === '4k' ? 4096 : 2560;
    const tierLabel = tierKey === '4k' ? '4K' : '2K';

    // 原图已达目标档：不再重复处理（超分/插值放大不会新增真实细节，可能不如原图）
    if (curLong >= targetLong) {
      logger.info(`图片已达 ${tierLabel} 档（长边 ${curLong}），无需放大: ${safeName}`);
      return {
        filename: safeName,
        url: `/images/${safeName}`,
        width: curW,
        height: curH,
        noop: true,
        message: `原图长边 ${curLong}px 已达 ${tierLabel} 档（≥${targetLong}），无需放大`
      };
    }

    // 按原图比例放大到目标长边（长边定目标、宽随原图比例，绝不变形），再规整到合法尺寸
    const s = targetLong / curLong;
    const target = normalizeSize(Math.round(curW * s), Math.round(curH * s));
    if (target.w <= curW && target.h <= curH) {
      throw new Error(`图片已达上限（最大边长 ${MAX_EDGE}px），无法继续放大`);
    }

    const parsed = path.parse(safeName);
    // 去掉原文件名里已有的档位后缀（_2k/_4k/_up），避免出现 _2k_2k.png 这种重复后缀
    const base = parsed.name.replace(/_(2k|4k|up)$/i, '');
    let outName = `${base}_${tierKey}.png`;
    if (outName === safeName) {
      outName = `${base}_${tierKey}_up.png`;
    }
    const outPath = path.join(this.outputDir, outName);
    const outTmpPath = `${outPath}.tmp.png`;

    // 【放大执行】配置了 Python GPU 后端时优先，否则使用现有 Real-ESRGAN，再回退 Sharp 插值。
    const realSRPath = outPath + '.realesrgan.tmp.png';
    try {
      const aiRestorer = await runPythonRestorer(srcPath, realSRPath);
      const realSR = aiRestorer.ok ? aiRestorer : await runRealSRUpscale(srcPath, realSRPath, targetLong);
      if (realSR.ok && fs.existsSync(realSRPath)) {
        // Real-ESRGAN 输出的是 4x/可能超大，用 sharp 缩到精确目标长边（保持比例、lanczos 高质量）
        await sharp(realSRPath)
          .resize(target.w, target.h, { kernel: 'lanczos3', fit: 'cover', position: 'centre' })
          .png()
          .toFile(outTmpPath);
        fs.renameSync(outTmpPath, outPath);
        try { fs.unlinkSync(realSRPath); } catch (e) { /* ignore */ }
        logger.info(`图片已真实超分放大: ${safeName} ${tierLabel} → ${outName} (${target.w}x${target.h}) [${realSR.stage}]`);
      } else {
        throw realSR.reason ? new Error(realSR.reason) : new Error('no-engine');
      }
    } catch (e) {
      try { if (fs.existsSync(realSRPath)) fs.unlinkSync(realSRPath); } catch (e2) { /* ignore */ }
      try { if (fs.existsSync(outTmpPath)) fs.unlinkSync(outTmpPath); } catch (e2) { /* ignore */ }
      logger.warn(`真实超分不可用（${e.message}），回退 sharp lanczos 插值放大: ${safeName}`);
      await sharp(srcPath)
        .resize(target.w, target.h, { kernel: 'lanczos3', fit: 'cover', position: 'centre' })
        .sharpen()
        .png()
        .toFile(outTmpPath);
      fs.renameSync(outTmpPath, outPath);
    }
    // 放大结果继承原图元数据（提示词等），便于预览时回显
    const srcMeta = this.getImageMeta(safeName);
    if (srcMeta) {
      this.recordImageMeta(outName, {
        prompt: srcMeta.prompt,
        model: srcMeta.model,
        size: `${target.w}x${target.h}`,
        quality: srcMeta.quality,
        timestamp: Date.now(),
        source: safeName
      });
    }
    logger.info(`图片已放大: ${safeName} ${tierLabel} → ${outName} (${target.w}x${target.h})`);
    return { filename: outName, url: `/images/${encodeURIComponent(outName)}`, width: target.w, height: target.h };
  }

  /**
   * 检测本地 Real-ESRGAN ncnn-vulkan 兜底引擎是否可用
   */
  hasRealSR() {
    try {
      return Boolean(findRealSR());
    } catch (e) {
      return false;
    }
  }

  /**
   * 获取缓存统计
   */
  getCacheStats() {
    return this.cache.getStats();
  }

  /**
   * 从 URL 下载图片（流式写入，避免大图占用内存）
   */
  async downloadImage(url, filename) {
    const filepath = path.join(this.outputDir, filename);

    logger.info('下载图片', { url, filepath });

    try {
      const response = await axios({
        method: 'get',
        url,
        responseType: 'stream',
        timeout: 120000,
        maxRedirects: 5,
        headers: { Accept: 'image/*,*/*;q=0.8' }
      });

      if (response.status < 200 || response.status >= 300) {
        throw new Error(`下载失败: HTTP ${response.status}`);
      }

      const writer = fs.createWriteStream(filepath);
      return await new Promise((resolve, reject) => {
        response.data.on('error', reject);
        writer.on('finish', () => {
          logger.info(`图片下载完成: ${filename}`);
          resolve(filepath);
        });
        writer.on('error', reject);
        response.data.pipe(writer);
      });
    } catch (error) {
      logger.error('图片下载失败', { error: error.message, url });
      // 清理可能残留的部分文件
      try {
        if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
      } catch (e) { /* ignore */ }
      throw error;
    }
  }
}

module.exports = ImageGenerator;
