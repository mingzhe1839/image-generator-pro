# image-gen 维护规范

## 架构说明

- **后端**：`image-generator-web/server.js` + `imageGenerator.js`（仅监听 `127.0.0.1`，接口配置保存于 `config.json`）。
- **前端**：纯原生静态资源模块化拆分，无需构建工具：
  - `public/index.html`：工作台骨架（顶栏 + 左控右画两栏 + 配置/日志抽屉 + 历史/接口/灯箱弹窗）
  - `public/css/app.css`：暗夜/柔雾双主题样式与响应式布局
  - `public/js/state.js`：`localStorage` 记忆键、尺寸校验与 `SIZE_TABLE`
  - `public/js/preview.js`：灯箱缩放平移、2K/4K 超分、键盘切换与填回参考图/提示词
  - `public/js/app.js`：Socket.IO 通信、拖拽/粘贴参考图、并发进度与画廊过滤

## 保护与安全红线

1. **严禁删除以下运行时目录与私密数据**：
   - `image-generator-web/gfpgan/`（186 MB，供 `restorer/service.py` 开启人脸增强时加载）
   - `image-generator-web/restorer/.venv/` 与 `restorer/weights/`（~5.9 GB，CUDA PyTorch 与权重）
   - `image-generator-web/realesrgan/realsr-ncnn-vulkan-20220728-windows/`
   - `image-generator-web/config.json`、`.env`、`image-meta.json` 及 `image-generator-images/`
2. **禁止泄露 API Key**：`.env`、`config.json`、`logs/`、`image-generator-images/` 已列入 `.gitignore`，提交前必须核查暂存区。
3. **兼容所有既有本地记忆键**：修改前端状态逻辑时，保持 `localStorage` 中 `imageGenSize`、`imageGenSizeState`、`imageGenQuality`、`imageGenModelMemory`、`imageGenModelsMemory`、`imageGenSelectedMemory`、`imageGenMultiMode`、`imageGenLogs`、`imageGenHistory`、`theme` 键名不变。

## 验证命令

在 `image-generator-web/` 下执行：

```powershell
npm run check
node --check public/js/state.js
node --check public/js/preview.js
node --check public/js/app.js
```
