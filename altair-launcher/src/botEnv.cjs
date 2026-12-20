const fs = require('node:fs');
const path = require('node:path');

const PROVIDER_ENV_KEY = {
  gemini: 'GEMINI_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

function getEnvValue(name, fileText = '') {
  const match = String(fileText || '').match(new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`, 'm'));
  if (!match) return '';
  return match[1].replace(/^(['"])(.*)\1$/, '$2').split('#')[0].trim();
}

function detectKeyProvider(key) {
  const trimmed = String(key || '').trim();
  if (/^gsk_[A-Za-z0-9_-]{20,}$/.test(trimmed)) return 'groq';
  if (/^sk-or-v1-[A-Za-z0-9_-]{20,}$/.test(trimmed)) return 'openrouter';
  if (/^(?:AIza|AQ\.)[A-Za-z0-9_.-]{20,}$/.test(trimmed)) return 'gemini';
  return '';
}

function parseKeys(raw) {
  return [...new Set(String(raw || '').split(',').map((key) => key.trim()).filter(Boolean))];
}

function getPrimaryApiKey(fileText = '', configuredProvider = '') {
  const provider = String(configuredProvider || getEnvValue('LLM_PROVIDER', fileText) || 'gemini').trim().toLowerCase();
  const primaryOrder = ['LLM_API_KEY', 'LLM_API_KEYS'];
  const providerEnv = PROVIDER_ENV_KEY[provider];

  for (const name of primaryOrder) {
    const keys = parseKeys(getEnvValue(name, fileText));
    if (!keys.length) continue;
    const matching = keys.filter((key) => {
      const detected = detectKeyProvider(key);
      return !detected || detected === provider;
    });
    if (matching.length) {
      return { value: matching[0], source: name, count: matching.length, keys: matching };
    }
    if (providerEnv) {
      const providerKeys = parseKeys(getEnvValue(providerEnv, fileText));
      if (providerKeys.length) {
        return { value: providerKeys[0], source: providerEnv, count: providerKeys.length, keys: providerKeys };
      }
    }
    return { value: keys[0], source: name, count: keys.length, keys };
  }

  for (const name of ['GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY']) {
    const keys = parseKeys(getEnvValue(name, fileText));
    if (keys.length) return { value: keys[0], source: name, count: keys.length, keys };
  }

  return { value: '', source: '', count: 0, keys: [] };
}

function normalizeDir(dir) {
  if (!dir || typeof dir !== 'string') return '';
  try {
    return path.resolve(dir).toLowerCase();
  } catch {
    return '';
  }
}

function isBotProjectDir(candidate, existsSync = fs.existsSync) {
  if (!candidate || typeof candidate !== 'string') return false;
  return Boolean(
    existsSync(path.join(candidate, 'Altair.cmd')) &&
    existsSync(path.join(candidate, 'package.json'))
  );
}

function findContainingBotFolder(startDirs = [], existsSync = fs.existsSync, maxDepth = 6) {
  const seen = new Set();
  for (const start of startDirs) {
    if (!start || typeof start !== 'string') continue;
    let current = path.resolve(start);
    for (let depth = 0; depth <= maxDepth; depth++) {
      const key = normalizeDir(current);
      if (key && !seen.has(key)) {
        seen.add(key);
        if (isBotProjectDir(current, existsSync)) return current;
      }
      const parent = path.dirname(current);
      if (!parent || parent === current) break;
      current = parent;
    }
  }
  return '';
}

function resolveBotFolder({
  savedBotPath = '',
  savedLauncherRoot = '',
  startDirs = [],
  existsSync = fs.existsSync,
} = {}) {
  const localBotRoot = findContainingBotFolder(startDirs, existsSync);
  const validSaved = isBotProjectDir(savedBotPath, existsSync) ? path.resolve(savedBotPath) : '';

  if (localBotRoot) {
    const sameLauncher = normalizeDir(savedLauncherRoot) === normalizeDir(localBotRoot);
    if (validSaved && sameLauncher) {
      return { botRoot: validSaved, launcherRoot: localBotRoot };
    }
    return { botRoot: localBotRoot, launcherRoot: localBotRoot };
  }

  if (validSaved) {
    return { botRoot: validSaved, launcherRoot: savedLauncherRoot || '' };
  }

  return { botRoot: '', launcherRoot: savedLauncherRoot || '' };
}

module.exports = {
  getEnvValue,
  detectKeyProvider,
  getPrimaryApiKey,
  isBotProjectDir,
  findContainingBotFolder,
  resolveBotFolder,
};
