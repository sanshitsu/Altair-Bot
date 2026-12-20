import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config, getConfiguredModelCatalog } from '../config.js';
import { OPENAI_COMPATIBLE_PROVIDERS } from '../constants.js';
import { LlmError, LlmErrorKind, UserFacingError } from '../errors.js';
import { PROJECT_ROOT } from '../paths.js';
import { isValidModelName } from '../utils/parseUtility.js';
import { logger } from '../utils/logger.js';
import { KeyPoolManager } from './keyPool.js';
import { createGeminiProvider, GEMINI_FREE_MODELS } from './providers/gemini.js';
import { createOpenAIProvider } from './providers/openaiCompatible.js';

/**
 * Fasad layanan LLM Altair. Implementasi provider berada di ./providers/*,
 * file ini menyatukannya, mendukung fallback lintas-provider bila beberapa jenis key tersedia,
 * dan mempertahankan API publik yang lama.
 */

export { KeyPoolManager, GEMINI_FREE_MODELS };

export const keyPool = new KeyPoolManager(config.llmApiKeys);
const fallbackRunners = new Map();

const geminiProvider = createGeminiProvider({
  keyPool,
  getConfig: () => config,
  onUsage: (event) => writeUsageEvent({ ...event, provider: 'gemini' }),
});
const openAIProvider = createOpenAIProvider({
  keyPool,
  getConfig: () => config,
  onUsage: (event) => writeUsageEvent({ ...event, provider: config.llmProvider }),
});

const CROSS_PROVIDER_FAILOVER_KINDS = new Set([
  LlmErrorKind.RATE_LIMIT,
  LlmErrorKind.QUOTA,
  LlmErrorKind.AUTH,
  LlmErrorKind.UNAVAILABLE,
  LlmErrorKind.TIMEOUT,
  LlmErrorKind.NETWORK,
  LlmErrorKind.NOT_FOUND,
]);

function getFallbackRunner(fb) {
  const cacheKey = `${fb.provider}:${fb.apiKeys.join(',')}`;
  if (!fallbackRunners.has(cacheKey)) {
    const fbPool = new KeyPoolManager(fb.apiKeys);
    const getFbConfig = () => ({
      ...config,
      llmProvider: fb.provider,
      llmApiKeys: fb.apiKeys,
      llmApiKey: fb.apiKeys[0] || '',
      llmBaseUrl: fb.baseUrl || '',
      llmModel: fb.model,
      llmQcModel: fb.qcModel || '',
      llmVisionModel: fb.qcModel || '',
      llmModelChoices: [],
    });
    const runner = OPENAI_COMPATIBLE_PROVIDERS.includes(fb.provider)
      ? createOpenAIProvider({
          keyPool: fbPool,
          getConfig: getFbConfig,
          onUsage: (event) => writeUsageEvent({ ...event, provider: fb.provider }),
        })
      : createGeminiProvider({
          keyPool: fbPool,
          getConfig: getFbConfig,
          onUsage: (event) => writeUsageEvent({ ...event, provider: 'gemini' }),
        });
    fallbackRunners.set(cacheKey, runner);
  }
  return fallbackRunners.get(cacheKey);
}

/**
 * Adapter utama LLM dengan dukungan fallback model & lintas-provider.
 */
export async function generateReply(params = {}) {
  let streamedAny = false;
  const wrappedParams = params.onText
    ? {
        ...params,
        onText: async (chunk) => {
          streamedAny = true;
          await params.onText(chunk);
        },
      }
    : params;

  const primaryRunner = OPENAI_COMPATIBLE_PROVIDERS.includes(config.llmProvider)
    ? openAIProvider
    : geminiProvider;

  try {
    return await primaryRunner(wrappedParams);
  } catch (primaryErr) {
    const canFailover =
      params.allowFallback !== false &&
      !streamedAny &&
      Array.isArray(config.fallbackProviders) &&
      config.fallbackProviders.length > 0 &&
      CROSS_PROVIDER_FAILOVER_KINDS.has(primaryErr?.kind);

    if (!canFailover) throw primaryErr;

    const hasMedia = (params.messages ?? []).some(
      (m) => (Array.isArray(m.images) && m.images.length > 0) || (Array.isArray(m.files) && m.files.length > 0)
    );
    const hasUploadedFiles = (params.messages ?? []).some(
      (m) => Array.isArray(m.files) && m.files.length > 0
    );

    let lastErr = primaryErr;
    for (const fb of config.fallbackProviders) {
      if (hasUploadedFiles && fb.provider !== 'gemini') continue;
      logger.warn('Beralih ke provider fallback karena provider utama mengalami gangguan/limit', {
        fromProvider: config.llmProvider,
        toProvider: fb.provider,
        reason: lastErr?.kind,
      });
      try {
        const fbRunner = getFallbackRunner(fb);
        const fbModel = hasMedia && fb.qcModel ? fb.qcModel : fb.model;
        return await fbRunner({
          ...wrappedParams,
          model: fbModel || undefined,
        });
      } catch (fbErr) {
        lastErr = fbErr;
        if (streamedAny) throw fbErr;
      }
    }
    throw lastErr;
  }
}

async function writeUsageEvent({
  model,
  provider = config.llmProvider,
  usage = null,
  success,
  retryAfterMs = null,
  rateLimit = null,
}) {
  const event = {
    id: randomUUID(),
    model,
    provider,
    inputTokens: usage?.promptTokens ?? null,
    outputTokens: usage?.completionTokens ?? null,
    timestamp: new Date().toISOString(),
    success,
    retryAfterMs,
    ...(rateLimit ? { rateLimit } : {}),
  };
  const line = `[[USAGE]]${JSON.stringify(event)}`;
  console.log(line);
  try {
    const dataDir = path.join(PROJECT_ROOT, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.appendFile(path.join(dataDir, 'usage.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
  } catch (error) {
    logger.error('Tidak dapat menyimpan event pemakaian model', { error: error.message });
  }
}

/** Apakah provider aktif dapat menganalisis video (hanya Gemini, lewat gambar inline atau Files API)? */
export function supportsVideo() {
  return !OPENAI_COMPATIBLE_PROVIDERS.includes(config.llmProvider);
}

/**
 * Mengunggah berkas besar (video) ke penyedia model agar tidak perlu dikirim inline.
 * Hanya tersedia untuk Gemini (Files API).
 *
 * @param {{ path: string, mimeType: string, displayName?: string }} params
 * @returns {Promise<{ fileUri: string, mimeType: string, name: string, key: string }>}
 */
export async function uploadMediaFile(params) {
  if (!supportsVideo()) {
    throw new UserFacingError('Penyedia model yang aktif tidak mendukung analisis video.');
  }
  return geminiProvider.uploadFile({ ...params, timeoutMs: config.llmUploadTimeoutMs });
}

/** Menghapus berkas terunggah (upaya terbaik, tidak pernah melempar galat). */
export async function deleteUploadedFile(file) {
  if (!file?.name || !file?.key || !supportsVideo()) return;
  await geminiProvider.deleteFile({ name: file.name, key: file.key });
}

/** Katalog model yang ditawarkan untuk provider aktif. */
export function getModelCatalog() {
  return getConfiguredModelCatalog(config);
}

/**
 * Memperbarui model aktif secara runtime (berlaku untuk seluruh server sampai Altair dimulai ulang).
 *
 * @param {string} modelName
 * @returns {string} Model aktif setelah pembaruan
 */
export function setActiveModel(modelName) {
  if (typeof modelName !== 'string') return config.llmModel;

  const trimmed = modelName.trim();
  if (!isValidModelName(trimmed)) {
    throw new UserFacingError('Nama model tidak valid. Gunakan huruf, angka, titik, titik dua, garis miring, atau tanda hubung.');
  }

  config.llmModel = trimmed;
  if (!config.llmQcModelExplicit) config.llmQcModel = trimmed;
  return config.llmModel;
}

/**
 * Menguji satu model dengan permintaan sangat kecil (tanpa fallback) sebelum diaktifkan.
 *
 * @param {string} modelName
 * @returns {Promise<{ ok: boolean, error?: import('../errors.js').LlmError | Error }>}
 */
export async function verifyModel(modelName) {
  try {
    const result = await generateReply({
      system: 'Balas hanya dengan satu kata: siap.',
      messages: [{ role: 'user', text: 'Uji koneksi.' }],
      model: modelName,
      allowFallback: false,
      maxOutputTokens: 128,
    });
    if (!result?.text?.trim()) {
      return {
        ok: false,
        error: new LlmError('Model tidak menghasilkan teks saat diuji.', { kind: LlmErrorKind.UNKNOWN }),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
