import dotenv from 'dotenv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT, resolveFromRoot } from './paths.js';
import { registerSecret } from './utils/logger.js';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_VISION_MODEL_BY_PROVIDER,
  SUPPORTED_PROVIDERS,
} from './constants.js';

// Muat .env dari direktori kerja, lalu dari root proyek (nilai yang sudah ada tidak ditimpa).
dotenv.config({ quiet: true });
dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true });

/**
 * Mengenali provider dari pola prefix API key resmi yang tidak ambigu.
 * Mengembalikan null untuk kunci generik/kustom/pengujian agar tidak mengganggu konfigurasi manual.
 *
 * @param {string} key
 * @returns {'gemini' | 'groq' | 'openrouter' | null}
 */
export function detectProviderFromApiKey(key) {
  if (!key || typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (/^gsk_[A-Za-z0-9_-]{20,}$/.test(trimmed)) return 'groq';
  if (/^sk-or-v1-[A-Za-z0-9_-]{20,}$/.test(trimmed)) return 'openrouter';
  if (/^(?:AIza|AQ\.)[A-Za-z0-9_.-]{20,}$/.test(trimmed)) return 'gemini';
  return null;
}

function defaultBaseUrlFor(provider) {
  if (provider === 'groq') return 'https://api.groq.com/openai/v1';
  if (provider === 'openrouter') return 'https://openrouter.ai/api/v1';
  return '';
}

function isModelClearlyForOtherProvider(modelName, targetProvider) {
  if (!modelName) return true;
  const lower = modelName.trim().toLowerCase();
  if (targetProvider === 'groq' && (lower.startsWith('gemini-') || lower.startsWith('gpt-') || lower.includes(':free'))) return true;
  if (targetProvider === 'gemini' && (lower.startsWith('llama-') || lower.includes('/'))) return true;
  return false;
}

/**
 * Parsing daftar API key jika dipisah koma (duplikat dibuang).
 * Contoh: "key1, key2, key3" -> ["key1", "key2", "key3"]
 */
export function parseApiKeys(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const keys = raw
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  return [...new Set(keys)];
}

/**
 * Membaca bilangan bulat dari env dengan batas min/max.
 * Berbeda dari `parseInt(x) || default`, nilai 0 yang sah tetap dihormati.
 */
export function parseIntEnv(raw, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function parseBoolEnv(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'ya', 'on'].includes(String(raw).trim().toLowerCase());
}

/** Memecah daftar yang dipisah koma/spasi (mis. ID admin). */
export function parseList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

export function extractWebhookIdFromUrl(rawUrl) {
  const match = String(rawUrl ?? '').trim().match(/\/webhooks\/(\d{17,20})(?:\/|$)/i);
  return match ? match[1] : '';
}

/** "modelA, modelB" -> [{ value, label }] */
export function parseModelChoices(raw) {
  return parseList(raw).map((value) => ({ value, label: value }));
}

export function loadConfig(options = { validate: false }) {
  const env = options.env ?? process.env;
  const warnings = [];

  const rawApiKeys = env.LLM_API_KEY || env.LLM_API_KEYS || env.GEMINI_API_KEY || env.GROQ_API_KEY || env.OPENROUTER_API_KEY || '';
  const parsedPrimaryKeys = parseApiKeys(rawApiKeys);

  let provider = (env.LLM_PROVIDER || 'gemini').trim().toLowerCase();
  let llmApiKeys = parsedPrimaryKeys;
  const extraProviderKeys = {
    gemini: parseApiKeys(env.GEMINI_API_KEY || ''),
    groq: parseApiKeys(env.GROQ_API_KEY || ''),
    openrouter: parseApiKeys(env.OPENROUTER_API_KEY || ''),
  };

  // Pisahkan key berdasarkan prefix resmi bila pengguna mencampur beberapa provider atau salah menyetel LLM_PROVIDER
  if (SUPPORTED_PROVIDERS.includes(provider) && parsedPrimaryKeys.length > 0) {
    const detectedByKey = parsedPrimaryKeys.map((key) => ({ key, detected: detectProviderFromApiKey(key) }));
    const matchingPrimary = detectedByKey
      .filter(({ detected }) => detected === null || detected === provider)
      .map(({ key }) => key);
    const mismatched = detectedByKey.filter(({ detected }) => detected !== null && detected !== provider);

    for (const { key, detected } of mismatched) {
      if (detected && extraProviderKeys[detected] && !extraProviderKeys[detected].includes(key)) {
        extraProviderKeys[detected].push(key);
      }
    }

    if (matchingPrimary.length === 0 && mismatched.length > 0) {
      if (extraProviderKeys[provider]?.length > 0) {
        llmApiKeys = [...extraProviderKeys[provider]];
      } else {
        const autoProvider = mismatched[0].detected;
        warnings.push(
          `LLM_API_KEY terdeteksi berformat "${autoProvider}" sedangkan LLM_PROVIDER="${provider}"; provider aktif diselaraskan otomatis ke "${autoProvider}".`
        );
        provider = autoProvider;
        llmApiKeys = detectedByKey
          .filter(({ detected }) => detected === null || detected === autoProvider)
          .map(({ key }) => key);
      }
    } else if (matchingPrimary.length > 0 && mismatched.length > 0) {
      llmApiKeys = matchingPrimary;
      warnings.push(
        `Sebagian kunci pada LLM_API_KEY berformat provider lain dan dipindahkan otomatis ke pool fallback.`
      );
    }
  }

  const fallbackProviders = [];
  for (const candidateProvider of ['gemini', 'groq', 'openrouter']) {
    if (candidateProvider === provider) continue;
    const candidateKeys = extraProviderKeys[candidateProvider] ?? [];
    if (candidateKeys.length > 0) {
      fallbackProviders.push({
        provider: candidateProvider,
        apiKeys: candidateKeys,
        baseUrl: defaultBaseUrlFor(candidateProvider),
        model: DEFAULT_MODEL_CATALOG[candidateProvider]?.[0]?.value || '',
        qcModel: DEFAULT_VISION_MODEL_BY_PROVIDER[candidateProvider] || '',
      });
    }
  }

  const llmModelChoices = parseModelChoices(env.LLM_MODEL_CHOICES);
  const defaultQcModel = DEFAULT_VISION_MODEL_BY_PROVIDER[provider] || DEFAULT_GEMINI_MODEL;
  const llmQcModelExplicit = Boolean((env.LLM_QC_MODEL || '').trim());
  const qcModelIsListed = llmModelChoices.length === 0 || llmModelChoices.some((choice) => choice.value === defaultQcModel);
  const requestedModel = (env.LLM_MODEL || '').trim();
  const modelIncompatible = Boolean(requestedModel) && isModelClearlyForOtherProvider(requestedModel, provider);
  if (modelIncompatible && (!env.LLM_PROVIDER || env.LLM_PROVIDER.trim().toLowerCase() === provider)) {
    warnings.push(
      `LLM_MODEL="${requestedModel}" tidak cocok untuk provider "${provider}"; memakai model bawaan provider.`
    );
  }
  const useProviderDefaultModel = !requestedModel || modelIncompatible;
  const defaultModel = useProviderDefaultModel
    ? (provider === 'gemini'
        ? DEFAULT_GEMINI_MODEL
        : DEFAULT_MODEL_CATALOG[provider]?.[0]?.value || '')
    : requestedModel;

  // URL fallback otomatis untuk provider gratis terkemuka
  let defaultBaseUrl = env.LLM_BASE_URL || '';
  if (!defaultBaseUrl) {
    defaultBaseUrl = defaultBaseUrlFor(provider);
  }

  let sessionScope = (env.SESSION_SCOPE || 'user').trim().toLowerCase();
  if (!['user', 'channel'].includes(sessionScope)) {
    warnings.push(`SESSION_SCOPE "${sessionScope}" tidak dikenal, memakai "user".`);
    sessionScope = 'user';
  }

  let responseStyle = (env.RESPONSE_STYLE || 'auto').trim().toLowerCase();
  if (!['auto', 'embed', 'plain'].includes(responseStyle)) {
    warnings.push(`RESPONSE_STYLE "${responseStyle}" tidak dikenal, memakai "auto".`);
    responseStyle = 'auto';
  }

  let antigravityMode = (env.ANTIGRAVITY_MODE || 'auto').trim().toLowerCase();
  if (!['auto', 'always', 'tool', 'direct'].includes(antigravityMode)) {
    warnings.push(`ANTIGRAVITY_MODE "${antigravityMode}" tidak dikenal, memakai "auto".`);
    antigravityMode = 'auto';
  }

  let antigravityEffort = (env.ANTIGRAVITY_EFFORT || 'medium').trim().toLowerCase();
  if (!['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(antigravityEffort)) {
    warnings.push(`ANTIGRAVITY_EFFORT "${antigravityEffort}" tidak dikenal, memakai "medium".`);
    antigravityEffort = 'medium';
  }

  // Altair hanya menjawab @mention. Prefix teks lama (mis. "!chat") tidak lagi dipakai.
  const requestedPrefix = (env.COMMAND_PREFIX || '').trim();
  if (requestedPrefix && requestedPrefix.toLowerCase() !== '@mention') {
    warnings.push(`COMMAND_PREFIX "${requestedPrefix}" diabaikan: Altair hanya menjawab @mention.`);
  }

  const MB = 1024 * 1024;

  const config = {
    discordToken: env.DISCORD_TOKEN || '',
    discordClientId: env.DISCORD_CLIENT_ID || '',
    discordGuildId: env.DISCORD_GUILD_ID || '',
    commandPrefix: '@mention',
    llmProvider: provider,
    botLang: (env.BOT_LANG || 'id').trim().toLowerCase() === 'en' ? 'en' : 'id',
    llmApiKeys,
    llmApiKey: llmApiKeys[0] || '',
    fallbackProviders,
    llmModel: defaultModel,
    llmModelChoices,
    llmQcModel: llmQcModelExplicit
      ? env.LLM_QC_MODEL.trim()
      : provider === 'gemini' && qcModelIsListed
        ? defaultQcModel
        : provider !== 'gemini' && qcModelIsListed && DEFAULT_VISION_MODEL_BY_PROVIDER[provider]
          ? ''
          : '',
    llmVisionModel: llmQcModelExplicit
      ? env.LLM_QC_MODEL.trim()
      : qcModelIsListed
        ? (DEFAULT_VISION_MODEL_BY_PROVIDER[provider] || '')
        : '',
    llmLightModel: env.LLM_LIGHT_MODEL?.trim() || (
      provider === 'groq' ? 'qwen/qwen3.8-27b' : provider === 'gemini' ? DEFAULT_GEMINI_MODEL : ''
    ),
    llmQcModelExplicit,
    llmBaseUrl: defaultBaseUrl,
    llmTimeoutMs: parseIntEnv(env.LLM_TIMEOUT_MS, 60000, { min: 5000, max: 300000 }),
    llmAttemptTimeoutMs: parseIntEnv(env.LLM_ATTEMPT_TIMEOUT_MS, 30000, { min: 3000, max: 120000 }),
    llmMaxAttempts: parseIntEnv(env.LLM_MAX_ATTEMPTS, 12, { min: 1, max: 12 }),
    llmMaxOutputTokens: parseIntEnv(env.LLM_MAX_OUTPUT_TOKENS, 8192, { min: 64, max: 65536 }),
    pythonExecutable: env.PYTHON_EXECUTABLE || 'python',
    intentClassifierTimeoutMs: parseIntEnv(env.INTENT_CLASSIFIER_TIMEOUT_MS, 3000, { min: 100, max: 30000 }),
    systemPromptPath: env.SYSTEM_PROMPT_PATH || './src/prompts/system-prompt.md',
    codeGameModulePath: env.CODE_GAME_MODULE_PATH || './src/prompts/code-game-module.md',
    chatCooldownMs: parseIntEnv(env.CHAT_COOLDOWN_MS, 2000, { min: 0, max: 600000 }),
    botReplyMaxTurns: parseIntEnv(env.BOT_REPLY_MAX_TURNS, 5, { min: 0, max: 100 }),
    botReplyWindowMs: parseIntEnv(env.BOT_REPLY_WINDOW_MS, 60000, { min: 1000, max: 3600000 }),
    requestQueueWaitMs: parseIntEnv(env.REQUEST_QUEUE_WAIT_MS, 2000, { min: 0, max: 15000 }),
    maxConcurrentRequests: parseIntEnv(env.MAX_CONCURRENT_REQUESTS, 6, { min: 1, max: 100 }),
    maxInputChars: parseIntEnv(env.MAX_INPUT_CHARS, 6000, { min: 50, max: 100000 }),
    maxImages: parseIntEnv(env.MAX_IMAGES, 8, { min: 0, max: 10 }),
    // Batas media: 0 = TANPA BATAS (bawaan). Gambar besar diperkecil otomatis; video dialirkan ke disk.
    maxImageBytes: parseIntEnv(env.MAX_IMAGE_BYTES, 0, { min: 0 }),
    maxTotalImageBytes: parseIntEnv(env.MAX_TOTAL_IMAGE_BYTES, 0, { min: 0 }),
    maxFileBytes: parseIntEnv(env.MAX_FILE_BYTES, 0, { min: 0 }),
    // Anggaran muatan inline ke model (setelah base64). Di atas ini gambar diperkecil / video diunggah lewat Files API.
    llmInlineBytes: parseIntEnv(env.LLM_INLINE_BYTES, 15 * MB, { min: MB, max: 19 * MB }),
    llmUploadTimeoutMs: parseIntEnv(env.LLM_UPLOAD_TIMEOUT_MS, 240000, { min: 10000, max: 900000 }),
    tempDir: env.TEMP_DIR ? resolveFromRoot(env.TEMP_DIR) : path.join(os.tmpdir(), 'altair-media'),
    brandGuidelinePath: env.BRAND_GUIDELINE_PATH || './brand/brand-guideline.json',
    brandAttachReferences: parseBoolEnv(env.BRAND_ATTACH_REFERENCES, true),
    channelMaxConcurrent: parseIntEnv(env.CHANNEL_MAX_CONCURRENT, 3, { min: 1, max: 100 }),
    sessionMaxMessages: parseIntEnv(env.SESSION_MAX_MESSAGES, 8, { min: 0, max: 100 }),
    channelContextMessages: parseIntEnv(env.CHANNEL_CONTEXT_MESSAGES, 6, { min: 0, max: 100 }),
    channelContextMessageChars: parseIntEnv(env.CHANNEL_CONTEXT_MESSAGE_CHARS, 320, { min: 100, max: 4000 }),
    sessionTtlMs: parseIntEnv(env.SESSION_TTL_MS, 1800000, { min: 1000 }), // 30 menit
    sessionMaxChars: parseIntEnv(env.SESSION_MAX_CHARS, 8000, { min: 500 }),
    sessionMaxSessions: parseIntEnv(env.SESSION_MAX_SESSIONS, 500, { min: 10 }),
    sessionScope,
    sessionPersist: parseBoolEnv(env.SESSION_PERSIST, false),
    dataDir: resolveFromRoot(env.DATA_DIR || './data'),
    chunkSize: parseIntEnv(env.CHUNK_SIZE, 1800, { min: 500, max: 1900 }),
    embedChunkSize: parseIntEnv(env.EMBED_CHUNK_SIZE, 3800, { min: 1000, max: 4000 }),
    responseStyle,
    imageSearchProvider: (env.IMAGE_SEARCH_PROVIDER || 'brave').trim().toLowerCase(),
    imageSearchApiKey: (env.IMAGE_SEARCH_API_KEY || '').trim(),
    imageSearchTimeoutMs: parseIntEnv(env.IMAGE_SEARCH_TIMEOUT_MS, 5000, { min: 1000, max: 30000 }),
    imageSearchCacheTtlMs: parseIntEnv(env.IMAGE_SEARCH_CACHE_TTL_MS, 180000, { min: 0, max: 3600000 }),
    imageSearchMaxUploadBytes: parseIntEnv(env.IMAGE_SEARCH_MAX_UPLOAD_BYTES, 10 * MB, { min: 1024, max: 100 * MB }),
    imageGenProvider: (env.IMAGE_GEN_PROVIDER || 'auto').trim().toLowerCase(),
    imageGenModel: (env.IMAGE_GEN_MODEL || '').trim(),
    imageGenApiKey: (env.IMAGE_GEN_API_KEY || env.POLLINATIONS_API_KEY || '').trim(),
    imageGenBaseUrl: (env.IMAGE_GEN_BASE_URL || '').trim(),
    imageGenTimeoutMs: parseIntEnv(env.IMAGE_GEN_TIMEOUT_MS, 90000, { min: 5000, max: 180000 }),
    imageGenMaxUploadBytes: parseIntEnv(env.IMAGE_GEN_MAX_UPLOAD_BYTES, 10 * MB, { min: 1024, max: 100 * MB }),
    antigravityEnabled: parseBoolEnv(env.ANTIGRAVITY_ENABLED, false),
    antigravityMode,
    antigravityExecutable: (env.ANTIGRAVITY_EXECUTABLE || 'agy').trim() || 'agy',
    antigravityModel: (env.ANTIGRAVITY_MODEL || '').trim(),
    antigravityEffort,
    antigravityTimeoutMs: parseIntEnv(env.ANTIGRAVITY_TIMEOUT_MS, 45000, { min: 5000, max: 180000 }),
    antigravityMaxConcurrent: parseIntEnv(env.ANTIGRAVITY_MAX_CONCURRENT, 2, { min: 1, max: 10 }),
    antigravityFallbackOnLlmError: parseBoolEnv(env.ANTIGRAVITY_FALLBACK_ON_LLM_ERROR, true),
    adminUserIds: parseList(env.ADMIN_USER_IDS),
    adminRoleIds: parseList(env.ADMIN_ROLE_IDS),
    designTeamRoleIds: parseList(env.DESIGN_TEAM_ROLE_IDS),
    dailyReminderChannelId:
      env.TARGET_CHANNEL_ID || env.DAILY_REMINDER_CHANNEL_ID || '',
    d2dReminderChannelId: env.D2D_REMINDER_CHANNEL_ID || '',
    d2dRecapChannelId: env.D2D_RECAP_CHANNEL_ID || '',
    d2dRecapDmUserIds: parseList(env.D2D_RECAP_DM_USER_IDS || ''),
    announcementChannelIds: parseList(env.ANNOUNCEMENT_CHANNEL_IDS || ''),
    d2dWebhookUrl: (env.D2D_WEBHOOK_URL || '').trim(),
    d2dWebhookIds: [...new Set([
      ...parseList(env.D2D_WEBHOOK_ID),
      ...parseList(env.D2D_WEBHOOK_IDS),
      ...[extractWebhookIdFromUrl(env.D2D_WEBHOOK_URL)].filter(Boolean),
    ])],
    d2dExportsDir: resolveFromRoot(env.D2D_EXPORTS_DIR || './exports/d2d'),
    planeApiKey: (env.PLANE_API_KEY || '').trim(),
    planeBaseUrl: (env.PLANE_BASE_URL || 'https://api.plane.so').trim().replace(/\/+$/, '') || 'https://api.plane.so',
    planeWorkspaceSlug: (env.PLANE_WORKSPACE_SLUG || '').trim(),
    planeProjectId: (env.PLANE_PROJECT_ID || '').trim(),
    planeTimeoutMs: parseIntEnv(env.PLANE_TIMEOUT_MS, 12000, { min: 3000, max: 30000 }),
    gifChannelIds: parseList(env.GIF_CHANNEL_ID || ''),
    gifAutoReply: parseBoolEnv(env.GIF_AUTO_REPLY, true),
    gifReplyCooldownMs: parseIntEnv(env.GIF_REPLY_COOLDOWN_MS, 90000, { min: 0, max: 3600000 }),
    gifSearchTimeoutMs: parseIntEnv(env.GIF_SEARCH_TIMEOUT_MS, 4000, { min: 1000, max: 15000 }),
    tenorApiKey: (env.TENOR_API_KEY || '').trim(),
    taskChannelId: env.TASK_CHANNEL_ID || '',
    timezone: env.ALTAIR_TIMEZONE || 'Asia/Jakarta',
    logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),
    warnings,
  };

  if (options.validate) {
    const errors = [];
    if (!config.discordToken) {
      errors.push('DISCORD_TOKEN wajib diisi di file .env');
    }
    if (config.llmApiKeys.length === 0) {
      errors.push('LLM_API_KEY (atau GEMINI_API_KEY) wajib diisi di file .env');
    }
    if (!SUPPORTED_PROVIDERS.includes(config.llmProvider)) {
      errors.push(
        `LLM_PROVIDER "${config.llmProvider}" tidak dikenal. Pilihan: ${SUPPORTED_PROVIDERS.join(', ')}`
      );
    }
    if (config.systemPromptPath) {
      const resolvedPath = resolveFromRoot(config.systemPromptPath);
      if (!fs.existsSync(resolvedPath)) {
        errors.push(`File system prompt tidak ditemukan di: ${resolvedPath}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(`Konfigurasi tidak lengkap / tidak valid:\n- ${errors.join('\n- ')}`);
    }
  }

  return config;
}

/** Katalog model aktif: LLM_MODEL_CHOICES (jika diisi) menggantikan katalog bawaan provider. */
export function getConfiguredModelCatalog(cfg) {
  if (cfg.llmModelChoices?.length) return cfg.llmModelChoices;
  return DEFAULT_MODEL_CATALOG[cfg.llmProvider] ?? [];
}

export const config = loadConfig({ validate: false });

// Samarkan token & API key di seluruh log
registerSecret(config.discordToken);
for (const key of config.llmApiKeys) registerSecret(key);
for (const fb of config.fallbackProviders) {
  for (const key of fb.apiKeys) registerSecret(key);
}
registerSecret(config.imageSearchApiKey);
registerSecret(config.imageGenApiKey);
registerSecret(config.tenorApiKey);
registerSecret(config.d2dWebhookUrl);
registerSecret(config.planeApiKey);
