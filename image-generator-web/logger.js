const winston = require('winston');
const path = require('path');
const fs = require('fs');
const { resolveAppPath } = require('./appPaths');

// 确保日志目录存在（相对路径基于程序目录解析，避免 cwd 变化导致日志散落）
const logDirEnv = process.env.LOG_DIR || './logs';
const logDir = resolveAppPath(logDirEnv, './logs');
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

// 清理超过保留期限的历史日志；当前正在写入的两个主日志文件始终保留。
const logRetentionDays = Math.max(1, parseInt(process.env.LOG_RETENTION_DAYS, 10) || 7);
const logCutoff = Date.now() - logRetentionDays * 24 * 60 * 60 * 1000;
const activeLogFiles = new Set(['image-generator.log', 'error.log']);
const logEntryStart = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[/;

function pruneActiveLog(filePath) {
  if (!fs.existsSync(filePath)) return;
  const source = fs.readFileSync(filePath, 'utf8');
  const lines = source.split(/\r?\n/);
  const blocks = [];
  let block = [];
  let blockTime = null;
  for (const line of lines) {
    const match = line.match(logEntryStart);
    if (match) {
      if (block.length > 0) blocks.push({ lines: block, time: blockTime });
      block = [line];
      blockTime = Date.parse(match[1].replace(' ', 'T'));
    } else if (block.length > 0 || line) {
      block.push(line);
    }
  }
  if (block.length > 0) blocks.push({ lines: block, time: blockTime });
  const retained = blocks
    .filter(item => !item.time || item.time >= logCutoff)
    .flatMap(item => item.lines);
  const next = retained.length > 0 ? retained.join('\n') + '\n' : '';
  if (next !== source) fs.writeFileSync(filePath, next, 'utf8');
}

try {
  for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(image-generator|error)\d*\.log(\..+)?$/i.test(entry.name)) continue;
    const filePath = path.join(logDir, entry.name);
    if (activeLogFiles.has(entry.name)) {
      pruneActiveLog(filePath);
      continue;
    }
    const stat = fs.statSync(filePath);
    if (stat.mtimeMs < logCutoff) fs.unlinkSync(filePath);
  }
} catch (error) {
  // 日志清理失败不应阻止主服务启动。
  console.warn(`日志自动清理失败: ${error.message}`);
}

// 自定义日志格式
const logFormat = winston.format.combine(
  winston.format.timestamp({
    format: 'YYYY-MM-DD HH:mm:ss'
  }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ level, message, timestamp, stack, ...meta }) => {
    let log = `${timestamp} [${level.toUpperCase()}]: ${message}`;
    if (stack) {
      log += `\n${stack}`;
    }
    if (Object.keys(meta).length > 0) {
      log += `\n${JSON.stringify(meta, null, 2)}`;
    }
    return log;
  })
);

// 创建 logger 实例
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: logFormat,
  transports: [
    // 控制台输出
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        logFormat
      )
    }),
    // 文件输出 - 所有日志
    new winston.transports.File({
      filename: path.join(logDir, 'image-generator.log'),
      maxsize: 5242880, // 5MB
      maxFiles: 5
    }),
    // 文件输出 - 错误日志
    new winston.transports.File({
      filename: path.join(logDir, 'error.log'),
      level: 'error',
      maxsize: 5242880,
      maxFiles: 5
    })
  ]
});

module.exports = logger;
