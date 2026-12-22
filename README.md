# AI Image Studio Pro（AI 生图工具 Pro）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933.svg)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-3.11%20(optional%20GPU)-3776AB.svg)](https://www.python.org/)

> Local-first multi-endpoint AI image generation studio with reference images, lightbox preview, and 3-tier 2K/4K local upscaling.

仅绑定本机 `127.0.0.1:3082` 的本地 AI 生图与超分工作台，支持多 OpenAI 兼容接口并发出图、文生图 / 拖拽粘贴参考图生图、灯箱预览以及本地 2K/4K 三级放大。

## 核心亮点

- **多接口并发对比**：在同一界面配置多个 OpenAI 兼容生图端点，勾选后并发生成并直观对比效果。
- **拖拽 / 粘贴图生图**：支持多张参考图拖入、剪贴板粘贴或直接把画廊成图重新填回参考图与提示词。
- **本地三级 2K / 4K 超分流水线**：
  1. 可选 Python GPU 超分微服务（Real-ESRGAN / NMKD + 可选 GFPGAN 人脸修复，支持并发互斥锁与 OOM 自动清理缓存）；
  2. 离线 Real-ESRGAN (`realsr-ncnn-vulkan`) 兜底；
  3. Sharp Lanczos3 高质量插值兜底。
- **本地安全与可靠性**：强制校验 `Host` 与 Socket.IO `Origin`（防止 DNS Rebinding 与 CSWSH 窃取本地配置）；`config.json` 与 `image-meta.json` 使用临时文件 + `rename` 原子写；全新安装默认将元数据放在 `./data/image-meta.json`，避免暴露在静态图片目录下。
- **零构建前端 + 双主题**：纯原生 HTML / CSS / JS，暗夜与柔雾浅色双主题，兼容 Electron 桌面包装。

## 架构概览

```text
Browser (127.0.0.1:3082)  <── WebSocket / REST ──>  Node.js Express + Socket.IO (server.js)
                                                          │
                       ┌──────────────────────────────────┼──────────────────────────────┐
                       ▼                                  ▼                              ▼
              OpenAI-Compatible APIs          Python FastAPI Restorer (8001)     RealSR CLI / Sharp
                 (Multi-Endpoint)             (Real-ESRGAN / GFPGAN, optional)   (Offline Fallback)
```

## 快速开始

### 1. 克隆并安装依赖

```bash
git clone https://github.com/mingzhe1839/image-generator-pro.git
cd image-generator-pro/image-generator-web
npm install
```

### 2. 配置环境变量与接口

```bash
cp .env.example .env
cp config.example.json config.json
```

编辑 `config.json`（或在网页右上角「接口配置」中填写）即可添加你自己的 API Key、Base URL 与模型名。所有私密配置、日志与输出图片均已列入 `.gitignore`。

### 3. 启动工作台

```bash
npm start
```

浏览器打开 `http://127.0.0.1:3082` 即可开始使用（Windows 用户也可双击 `image-generator-web/launcher.vbs` 静默启动）。

- 可选桌面模式：`npm run desktop`
- 语法检查与单元测试：`npm run check && npm test`

## 可选：本地 GPU 超分环境

GPU 超分微服务为**可选项**，不安装时主程序仍可正常生图并通过 Sharp / RealSR 放大。如需启用：

1. 在 `image-generator-web/restorer/` 创建 Python 3.11 虚拟环境并安装 `restorer/requirements.txt`（详见 `restorer/README.md`）。
2. 自行下载对应的第三方模型权重放入 `image-generator-web/restorer/weights/`（如 `RealESRGAN_x4plus.pth`、`RealESRGAN_x4plus_anime_6B.pth` 或 `4x_NMKD-Superscale-SP_178000_G.pth`，以及可选的 `GFPGANv1.3.pth`）。
3. 如使用离线 RealSR 兜底，可自行将 `realsr-ncnn-vulkan` 放入 `image-generator-web/realesrgan/`。

> **第三方说明**：本仓库不包含任何预训练模型权重或第三方可执行文件，相关模型与工具请遵守其各自原作者的开源许可协议。

## 目录结构

```text
.
├── image-generator-web/
│   ├── server.js            # Express + Socket.IO 后端与 Restorer 进程管理
│   ├── imageGenerator.js    # 生图调度、缓存、原子元数据与三级放大流水线
│   ├── logger.js            # Winston 日志与轮转清理
│   ├── appPaths.js          # 运行路径解析
│   ├── electron-main.js     # 可选 Electron 桌面壳
│   ├── public/              # 零构建 Studio 前端（HTML / CSS / JS）
│   ├── restorer/            # 可选 Python FastAPI GPU 超分微服务
│   └── test/                # Node 内置单元测试
├── LICENSE
└── README.md
```

## 开源协议

基于 [MIT License](LICENSE) 开源。
