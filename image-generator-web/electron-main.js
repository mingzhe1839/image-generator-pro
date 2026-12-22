const { app, BrowserWindow, dialog } = require('electron');
const http = require('http');
const path = require('path');

const APP_NAME = 'ImageGeneratorPro';
const PORT = 3082;
let mainWindow;
let backend;

function waitForServer(url, attempts = 40) {
  return new Promise((resolve, reject) => {
    let remaining = attempts;
    const tryRequest = () => {
      const request = http.get(url, (response) => {
        response.resume();
        resolve();
      });
      request.on('error', () => {
        if (--remaining <= 0) reject(new Error('本地服务启动超时'));
        else setTimeout(tryRequest, 250);
      });
      request.setTimeout(1000, () => request.destroy());
    };
    tryRequest();
  });
}

async function createMainWindow() {
  const appRoot = app.getPath('userData');
  const assetRoot = app.isPackaged ? process.resourcesPath : __dirname;
  process.env.IMAGE_GENERATOR_APP_ROOT = appRoot;
  process.env.IMAGE_GENERATOR_RUNTIME_ASSET_ROOT = assetRoot;
  process.env.PORT = String(PORT);
  process.env.AUTO_SHUTDOWN = 'false';

  try {
    backend = require('./server');
    await waitForServer(`http://127.0.0.1:${PORT}/health`);
  } catch (error) {
    dialog.showErrorBox('启动失败', `${error.message}\n\n请关闭占用 3082 端口的程序后重试。`);
    app.quit();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1420,
    height: 940,
    minWidth: 1050,
    minHeight: 720,
    show: false,
    icon: path.join(assetRoot, 'app.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  await mainWindow.loadURL(`http://127.0.0.1:${PORT}`);
}

const hasSingleLock = app.requestSingleInstanceLock();
if (!hasSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.setName(APP_NAME);
  app.whenReady().then(createMainWindow);
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  if (backend && typeof backend.stopRestorerService === 'function') backend.stopRestorerService();
  if (backend && backend.server && backend.server.listening) backend.server.close();
});
