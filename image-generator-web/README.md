# Image Generator Pro

A personal, localhost-only image generation desktop tool for OpenAI-compatible, Azure, and proxy APIs. It supports text-to-image, image-to-image, multiple selected interfaces, local history, and optional 2K/4K enlargement from the image preview.

## Security And Private Data

This project is intended for one user's computer:

- The local server binds to `127.0.0.1` only.
- LAN access and firewall rules are not included.
- The desktop EXE never contains your `config.json`, `.env`, images, metadata, or logs.
- API keys are stored in `%APPDATA%\\ImageGeneratorPro` when running the EXE.
- In source mode, `config.json` and `.env` stay in the project folder and are ignored by Git.

## Run From Source

Requirements: Node.js 20 or later.

```bash
npm install
copy .env.example .env
copy config.example.json config.json
npm start
```

Open `http://localhost:3082`. Configure API interfaces in the app. Relative paths are resolved from the project directory, so the source folder can be moved without changing the working directory.

Logs are kept for 7 days by default. Older rotated `image-generator.log.*` and
`error.log.*` files are removed when the service starts. Change
`LOG_RETENTION_DAYS` in `.env` to adjust the retention period; the two current
log files are always preserved.

## Build The Single EXE

```bash
npm install
npm run build:win
```

The result is:

```text
release\\ImageGeneratorPro-2.2.0-portable.exe
```

This is a single Windows portable EXE. Double-click it to open the desktop application. It includes Electron, the local server, Sharp, and the Real-ESRGAN resources. No Node.js installation or external browser is required.

The EXE stores user data under:

```text
%APPDATA%\\ImageGeneratorPro
```

That directory contains the interface configuration, generated images, metadata, and logs. You can move the EXE to another folder without moving or embedding any private key. The EXE itself is about 146 MB because it includes Chromium and native image-processing libraries.

## Generate Behavior

`每个接口生成数量` means the number requested from **each selected interface**. If two interfaces are selected and the value is `2`, the tool requests up to four upstream images. Some upstream providers charge for `n` images but return fewer images; the tool reports this mismatch in its progress output.

The generation form only requests original images. 2K and 4K enlargement remains available in the image preview dialog, where it operates on an existing local image.

### Optional GPU Restorer

The local AI restorer is available for 1K, 2K, and 4K originals. Images already
at or above the selected target are skipped automatically. The Python service in
`restorer/` is started automatically by the Node server when Python 3.11 and
`restorer/weights/RealESRGAN_x4plus.pth` are available. It is stopped together
with the Node server. Set `RESTORER_AUTO_START=false` to disable this behavior,
or set `RESTORER_URL` to reuse another compatible service.

## Verification

```bash
npm run check
npm run audit
npm run build:win
```

## Project Layout

```text
public/index.html     Studio UI shell (left composer + right gallery + drawers)
public/css/app.css    Dark/light studio design tokens & layout
public/js/state.js    Persistent state, size normalization, helpers
public/js/preview.js  Lightbox viewer, zoom/pan, 2K/4K upscale, keyboard nav
public/js/app.js      Socket.IO client, drag/paste reference images, gallery
server.js             Local HTTP and Socket.IO entry point
imageGenerator.js     Upstream API requests, caching, image persistence
electron-main.js      Desktop window and embedded local server
appPaths.js           Portable and user-data path resolution
electron-builder.json Single-file Windows build configuration
.env.example          Local runtime settings template
config.example.json   Empty API-interface configuration template
```
