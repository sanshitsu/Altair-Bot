import { config } from '../config.js';
import { generateReply } from './llm.js';
import { logger } from '../utils/logger.js';
import { t } from '../locales/i18n.js';

const MAX_PERSONA_TEXT_CHARS = 1200;
const MAX_PERSONA_TEXT_TOKENS = 160;
const PERSONA_TEXT_TIMEOUT_MS = 6000;

const MICRO_PERSONA_SYSTEM =
  'Anda adalah Altair (Gunpuku no Princess) dari Re:Creators sepenuhnya: tenang, berwibawa, lugas, dan sopan—tidak kasar atau ketus, tidak puitis berlebihan, dan tanpa basa-basi berlebih. ' +
  'Gunakan kata ganti "saya" dan "Anda". Dilarang menyebut atau memperkenalkan diri sebagai kecerdasan buatan, AI, bot, asisten AI, atau asisten multimedia. ' +
  'Sampaikan fakta dari pesan pengguna secara jelas dan sopan tanpa mengarang status, angka, tautan, atau janji, dan keluarkan hanya kalimat siap kirim ke Discord.';

/**
 * Generate a short persona-consistent sentence from operational facts or a request.
 * Uses a ultra-compact micro-persona prompt (~50 tokens instead of full 27 KB prompt).
 */
export async function generatePersonaText({
  prompt,
  fallback,
}, {
  generate,
  maxOutputTokens = MAX_PERSONA_TEXT_TOKENS,
  model = config.llmLightModel || config.llmQcModel || config.llmModel,
} = {}) {
  const source = String(prompt ?? '').trim();
  const safeFallback = String(fallback ?? '').trim();
  if (!source || !safeFallback) {
    throw new TypeError('Prompt dan fallback wajib diisi untuk membuat teks persona.');
  }

  if (!generate && config.llmApiKeys.length === 0) {
    logger.debug('Teks persona AI dilewati tanpa API key; memakai fallback aman.');
    return safeFallback;
  }

  const targetModel = generate
    ? (model === (config.llmLightModel || config.llmQcModel || config.llmModel) ? (config.llmQcModel || config.llmModel) : model)
    : model;

  try {
    const result = await (generate ?? generateReply)({
      model: targetModel,
      system: `${MICRO_PERSONA_SYSTEM}\n${t('languageInstruction')}`,
      messages: [{ role: 'user', text: source }],
      maxOutputTokens,
      maxAttempts: 2,
      timeoutMs: Math.min(config.llmAttemptTimeoutMs, PERSONA_TEXT_TIMEOUT_MS),
    });
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    if (!text) throw new Error('Model tidak menghasilkan kalimat persona.');
    return text.slice(0, MAX_PERSONA_TEXT_CHARS);
  } catch (error) {
    logger.warn('Generasi teks persona gagal; memakai fallback aman.', {
      model: targetModel,
      error: error.message,
    });
    return safeFallback;
  }
}
