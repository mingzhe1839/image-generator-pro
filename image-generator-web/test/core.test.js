const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('logger rotation regex matches Winston numbered log files', () => {
  const re = /^(image-generator|error)\d*\.log(\..+)?$/i;
  assert.equal(re.test('image-generator.log'), true);
  assert.equal(re.test('image-generator1.log'), true);
  assert.equal(re.test('error2.log'), true);
  assert.equal(re.test('image-generator.log.1'), true);
  assert.equal(re.test('other.log'), false);
});

test('ImageGenerator defaults metaPath outside outputDir on clean installs and saves atomically', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'imggen-test-'));
  const prevRoot = process.env.IMAGE_GENERATOR_APP_ROOT;
  const prevOut = process.env.IMAGE_OUTPUT_DIR;
  const prevMeta = process.env.IMAGE_META_PATH;
  const prevLog = process.env.LOG_DIR;
  try {
    process.env.IMAGE_GENERATOR_APP_ROOT = tmpRoot;
    process.env.IMAGE_OUTPUT_DIR = path.join(tmpRoot, 'images');
    process.env.LOG_DIR = path.join(tmpRoot, 'logs');
    delete process.env.IMAGE_META_PATH;

    // Clear module cache so appPaths resolves against tmpRoot
    for (const key of Object.keys(require.cache)) {
      if (key.includes('image-generator-web')) delete require.cache[key];
    }
    const ImageGenerator = require('../imageGenerator');
    const gen = new ImageGenerator();

    assert.equal(path.dirname(gen.metaPath), path.join(tmpRoot, 'data'));
    gen.recordImageMeta('sample.png', { prompt: 'hello world', model: 'test-model' });

    assert.equal(fs.existsSync(gen.metaPath), true);
    assert.equal(fs.existsSync(`${gen.metaPath}.tmp`), false);
    const saved = JSON.parse(fs.readFileSync(gen.metaPath, 'utf-8'));
    assert.equal(saved['sample.png'].prompt, 'hello world');
    assert.equal(gen.getImageMeta('sample.png').model, 'test-model');
  } finally {
    if (prevRoot === undefined) delete process.env.IMAGE_GENERATOR_APP_ROOT;
    else process.env.IMAGE_GENERATOR_APP_ROOT = prevRoot;
    if (prevOut === undefined) delete process.env.IMAGE_OUTPUT_DIR;
    else process.env.IMAGE_OUTPUT_DIR = prevOut;
    if (prevMeta === undefined) delete process.env.IMAGE_META_PATH;
    else process.env.IMAGE_META_PATH = prevMeta;
    if (prevLog === undefined) delete process.env.LOG_DIR;
    else process.env.LOG_DIR = prevLog;
    for (const key of Object.keys(require.cache)) {
      if (key.includes('image-generator-web')) delete require.cache[key];
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
