import { inspect } from 'node:util';

const LOG_LEVELS = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const BOT_TAG = 'Altair';

let levelOverride = null;
const secrets = new Set();

/**
 * Mendaftarkan nilai rahasia (token / API key) agar otomatis disamarkan di seluruh log.
 *
 * @param {string} value
 */
export function registerSecret(value) {
  if (typeof value === 'string' && value.trim().length >= 8) {
    secrets.add(value.trim());
  }
}

/**
 * Mengganti seluruh kemunculan nilai rahasia terdaftar dengan `***`.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (typeof text !== 'string') return text;
  let output = text;
  for (const secret of secrets) {
    output = output.split(secret).join('***');
  }
  return output
    .replace(/\b(?:AIza|gsk_)[0-9A-Za-z_-]{20,}\b/g, '***')
    .replace(/\bAQ\.[0-9A-Za-z_.-]{20,}\b/g, '***')
    .replace(/\bsk-or-v1-[0-9A-Za-z_-]{20,}\b/g, '***')
    .replace(/\b\d{17,20}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}\b/g, '***');
}

export function setLogLevel(level) {
  if (LOG_LEVELS[level] !== undefined) {
    levelOverride = level;
  }
}

// Level dibaca saat dibutuhkan (bukan saat modul dimuat) agar tidak bergantung pada urutan import dotenv.
function currentLevel() {
  return levelOverride ?? (process.env.LOG_LEVEL || 'info').toLowerCase();
}

function shouldLog(level) {
  const currentPriority = LOG_LEVELS[currentLevel()] ?? 1;
  const targetPriority = LOG_LEVELS[level] ?? 1;
  return targetPriority >= currentPriority;
}

const SENSITIVE_KEYS = new Set([
  'base64',
  'data',
  'content',
  'rawtext',
  'prompt',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'password',
]);

/**
 * Membuang field sensitif dan mengubah Error menjadi objek yang bisa diserialisasi.
 *
 * @param {unknown} meta
 */
export function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object') return meta;
  const sanitized = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    sanitized[key] = value instanceof Error ? { name: value.name, message: value.message } : value;
  }
  return sanitized;
}

function safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return inspect(value, { depth: 2, breakLength: Infinity });
  }
}

function formatMessage(level, msg, meta) {
  const timestamp = new Date().toISOString();
  const metaStr = meta ? ` ${safeStringify(sanitizeMeta(meta))}` : '';
  return redactSecrets(`[${timestamp}] [${level.toUpperCase()}] [${BOT_TAG}] ${msg}${metaStr}`);
}

export const logger = {
  debug(msg, meta) {
    if (shouldLog('debug')) console.debug(formatMessage('debug', msg, meta));
  },
  info(msg, meta) {
    if (shouldLog('info')) console.info(formatMessage('info', msg, meta));
  },
  warn(msg, meta) {
    if (shouldLog('warn')) console.warn(formatMessage('warn', msg, meta));
  },
  error(msg, meta) {
    if (shouldLog('error')) console.error(formatMessage('error', msg, meta));
  },
};
