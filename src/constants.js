/**
 * Konstanta identitas, teks tetap, dan batas Discord untuk Altair.
 */

export const BOT_NAME = 'Altair';

/**
 * Kalimat baku Altair untuk kondisi sistem (plan §6). Dipakai bersama oleh seluruh jalur
 * (mention, slash command, tombol) agar suara persona konsisten dan mudah diuji.
 */
import { t } from './locales/i18n.js';

export const ALTAIR_TEXT = Object.freeze({
  get emptyInput() { return t('emptyInput'); },
  get busy() { return t('busy'); },
  get systemFailure() { return t('systemFailure'); },
  get emptyAnswer() { return t('emptyAnswer'); },
});

/** Batas keras Discord yang relevan bagi Altair. */
export const DISCORD_LIMITS = Object.freeze({
  content: 2000,
  embedTitle: 256,
  embedDescription: 4096,
  embedFooter: 2048,
  embedTotal: 6000,
  buttonLabel: 80,
  customId: 100,
  autocompleteChoices: 25,
  choiceName: 100,
  optionStringMax: 6000,
});

/** Palet warna embed Altair. */
export const COLORS = Object.freeze({
  neutral: 0x5b6eae,
  success: 0x2ecc71,
  warning: 0xf1c40f,
  danger: 0xe74c3c,
  info: 0x3498db,
});

/** Tipe gambar yang dapat diproses Altair. */
export const SUPPORTED_IMAGE_MIME = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** Video yang dapat dianalisis (Gemini mendukung mp4, mov, webm, avi, mpeg, wmv, flv, 3gp). */
export const VIDEO_EXTENSION_TO_MIME = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
});

/** Penyedia LLM yang memakai protokol OpenAI-compatible. */
export const OPENAI_COMPATIBLE_PROVIDERS = Object.freeze(['openai', 'groq', 'openrouter']);

/** Seluruh penyedia LLM yang didukung. */
export const SUPPORTED_PROVIDERS = Object.freeze(['gemini', ...OPENAI_COMPATIBLE_PROVIDERS]);

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/** Katalog model bawaan per provider (dapat diganti lewat LLM_MODEL_CHOICES). */
export const DEFAULT_MODEL_CATALOG = Object.freeze({
  gemini: [
    { value: DEFAULT_GEMINI_MODEL, label: 'Gemini 3.5 Flash Lite — paling cepat & hemat token (utama)' },
    { value: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash — stabil & seimbang (standar)' },
    { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash — paling teliti & mendalam' },
  ],
  groq: [
    { value: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B — utama, cepat & multimodal gambar (QC)' },
    { value: 'openai/gpt-oss-120b', label: 'GPT OSS 120B — penalaran mendalam' },
    { value: 'openai/gpt-oss-20b', label: 'GPT OSS 20B — ringan & hemat token' },
  ],
  openrouter: [
    { value: 'google/gemini-2.0-flash-exp:free', label: 'Gemini 2.0 Flash Exp (gratis, multimodal)' },
    { value: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B Instruct (gratis)' },
    { value: 'qwen/qwen-2.5-72b-instruct:free', label: 'Qwen 2.5 72B Instruct (gratis)' },
  ],
  openai: [],
});

/** Model vision bawaan untuk provider non-Gemini saat memeriksa gambar. */
export const DEFAULT_VISION_MODEL_BY_PROVIDER = Object.freeze({
  gemini: DEFAULT_GEMINI_MODEL,
  groq: 'qwen/qwen3.8-27b',
  openrouter: 'google/gemini-2.0-flash-exp:free',
});
