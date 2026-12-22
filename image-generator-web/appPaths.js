const path = require('path');

const CODE_ROOT = __dirname;
const APP_ROOT = process.env.IMAGE_GENERATOR_APP_ROOT ||
  (process.pkg ? path.dirname(process.execPath) : CODE_ROOT);
const RUNTIME_ASSET_ROOT = process.env.IMAGE_GENERATOR_RUNTIME_ASSET_ROOT || CODE_ROOT;

function resolveAppPath(value, fallback) {
  const target = value || fallback;
  return path.isAbsolute(target) ? target : path.resolve(APP_ROOT, target);
}

function resolveResourcePath(...parts) {
  return path.join(CODE_ROOT, ...parts);
}

function resolveRuntimeAssetPath(...parts) {
  return path.join(RUNTIME_ASSET_ROOT, ...parts);
}

module.exports = {
  APP_ROOT,
  CODE_ROOT,
  resolveAppPath,
  resolveResourcePath,
  resolveRuntimeAssetPath
};
