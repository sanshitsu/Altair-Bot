import { GoogleGenAI } from '@google/genai';
import { config, detectProviderFromApiKey } from '../config.js';
import { UserFacingError } from '../errors.js';
import { logger } from '../utils/logger.js';
import { generateImageWithAntigravity } from './antigravityBridge.js';
import { shrinkToFit } from './imageTools.js';
import { generateReply } from './llm.js';
import { raceWithAbort, sleep } from './providers/common.js';

const MAX_PROMPT_CHARS = 1000;
const MAX_REFINED_PROMPT_CHARS = 520;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const GEMINI_IMAGE_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
const BOT_USER_AGENT = 'AltairDiscordBot/2.1 (+https://github.com/Altair-Discord-Bot)';
const SUPPORTED_PROVIDERS = new Set(['auto', 'antigravity', 'gemini', 'pollinations', 'openai']);
const DEFAULT_POLLINATIONS_MODEL = 'flux';
const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-1';

/** Model image-generation Gemini terbaru yang tersedia di Google AI Studio. */
export const DEFAULT_GEMINI_IMAGE_MODELS = Object.freeze([
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-lite-image',
  'gemini-2.5-flash-image',
  'gemini-3-pro-image',
  'gemini-nano-banana-3',
  'gemini-nano-banana-2.1',
]);

export const IMAGE_GEN_FUNCTION = Object.freeze({
  name: 'buat_gambar',
  description:
    'Buat (generate) gambar baru sesuai permintaan visual pengguna. Gunakan fungsi ini (BUKAN cari_gambar) setiap kali pengguna meminta dibuatkan, digambarkan, diilustrasikan, dirender, atau di-generate gambar baru. Susun prompt bahasa Inggris yang sangat akurat, rinci, dan setia terhadap semua detail permintaan pengguna (subjek, ekspresi, pakaian, pose, latar, gaya visual, warna, pencahayaan, teks jika diminta) tanpa menambah elemen asing. Tolak konten seksual eksplisit, NSFW, atau kekerasan grafis. Tulis pengantar singkat 1 kalimat tanpa mengklaim gambar telah terkirim.',
  parameters: {
    type: 'OBJECT',
    properties: {
      prompt: {
        type: 'STRING',
        description:
          'Prompt visual bahasa Inggris yang akurat, spesifik, dan setia pada permintaan pengguna (maksimal ~450 karakter).',
      },
      konteks_asli: {
        type: 'STRING',
        description: 'Ringkasan 1 kalimat dalam bahasa Indonesia tentang gambar yang dibuat sesuai maksud pengguna.',
      },
      rasio: {
        type: 'STRING',
        description: 'Rasio aspek gambar yang paling sesuai: 1:1, 16:9, 9:16, 4:3, atau 3:4 (opsional, bawaan 1:1).',
      },
    },
    required: ['prompt'],
  },
});

const BLOCKING_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'RECITATION',
]);

const ASPECT_RATIO_DIMENSIONS = Object.freeze({
  '1:1': { width: 1024, height: 1024, openaiSize: '1024x1024' },
  '16:9': { width: 1280, height: 720, openaiSize: '1536x1024' },
  '9:16': { width: 720, height: 1280, openaiSize: '1024x1536' },
  '4:3': { width: 1152, height: 896, openaiSize: '1536x1024' },
  '3:4': { width: 896, height: 1152, openaiSize: '1024x1536' },
});

const PROHIBITED_PROMPT = /\b(?:porn(?:ographic)?|porno(?:grafi)?|explicit\s+sex|sexually?\s+explicit|konten\s+seksual|nude|nudes|telanjang|bugil|hentai|nsfw|child\s*porn|csam|gore|darah\s+sadis|mayat|graphic\s+violence|dismember(?:ment)?|decapitat(?:ion|ed)|potongan\s+tubuh)\b/i;

const MIME_TO_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

const PROMPT_ARCHITECT_SYSTEM = [
  'Anda adalah AI Visual Prompt Architect berbasis Gemini untuk menghasilkan gambar yang 100% akurat sesuai maksud pengguna.',
  'Tugas Anda:',
  '1. Pahami maksud inti permintaan pengguna (termasuk bahasa Indonesia santai, budaya lokal seperti batik/blangkon/warteg/angkringan, karakter anime/game beserta ciri visual khasnya, gaya desain/ilustrasi/foto, dan konteks pesan yang di-reply atau gambar referensi bila dilampirkan).',
  '2. Ubah menjadi SATU prompt visual bahasa Inggris yang sangat akurat, konkret, jelas, dan setia terhadap SEMUA detail pengguna (subjek utama, jumlah objek, pose, ekspresi, pakaian, latar belakang, gaya visual, pencahayaan, komposisi, palet warna).',
  '3. DILARANG mengubah subjek, menghilangkan detail penting, atau mengarang objek asing yang tidak diminta pengguna. Bila pengguna meminta tulisan/teks tertentu di dalam gambar, pertahankan teks itu persis di dalam tanda kutip.',
  '4. Jaga panjang prompt bahasa Inggris di rentang 120–420 karakter agar tajam dan tidak terpotong.',
  '5. Pilih rasio aspek paling cocok dari: "1:1", "16:9", "9:16", "4:3", "3:4" (mis. wallpaper PC/banner/lanskap -> "16:9", story IG/wallpaper HP/potret tinggi -> "9:16", poster/feed potret -> "3:4", default -> "1:1").',
  '6. Jika permintaan meminta konten seksual eksplisit, NSFW, atau kekerasan grafis (gore), kembalikan {"blocked":true,"reason":"..."}.',
  '7. Balas HANYA JSON valid tanpa markdown fence, persis format:',
  '{"prompt":"...","aspectRatio":"1:1","summary":"Ringkasan 1 kalimat bahasa Indonesia yang akurat tentang gambar yang dibuat"}',
].join('\n');

/** Cooldown singkat per API key jika endpoint gambar Gemini terkena 429/billing limit. */
const geminiImageKeyCooldown = new Map();

export function resetGeminiImageCooldown() {
  geminiImageKeyCooldown.clear();
}

function isGeminiImageKeyCoolingDown(key, now = Date.now()) {
  const until = geminiImageKeyCooldown.get(key);
  if (!until) return false;
  if (until <= now) {
    geminiImageKeyCooldown.delete(key);
    return false;
  }
  return true;
}

function markGeminiImageKeyCooldown(key, durationMs = GEMINI_IMAGE_QUOTA_COOLDOWN_MS, now = Date.now()) {
  if (!key) return;
  geminiImageKeyCooldown.set(key, now + durationMs);
}

/**
 * Validasi dan normalisasi konteks prompt pembuatan gambar.
 *
 * @param {string} prompt
 * @returns {string}
 */
export function normalizeImagePrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new UserFacingError('Konteks gambar yang ingin dibuat belum diisi.');
  }
  const normalized = prompt.trim().replace(/\s+/g, ' ');
  if (normalized.length > MAX_PROMPT_CHARS) {
    throw new UserFacingError(`Konteks gambar terlalu panjang (maksimal ${MAX_PROMPT_CHARS} karakter).`);
  }
  if (PROHIBITED_PROMPT.test(normalized)) {
    throw new UserFacingError('Saya tidak dapat membuat gambar yang mengandung konten seksual eksplisit, NSFW, atau kekerasan grafis.');
  }
  return normalized;
}

/**
 * Mendeteksi rasio aspek eksplisit atau petunjuk orientasi dalam prompt.
 *
 * @param {string} prompt
 * @param {string | null} [preferredRatio]
 * @returns {{ aspectRatio: string | null, width: number, height: number, openaiSize: string }}
 */
export function detectAspectRatio(prompt, preferredRatio = null) {
  const normalizedPreferred = String(preferredRatio ?? '').trim();
  if (Object.hasOwn(ASPECT_RATIO_DIMENSIONS, normalizedPreferred)) {
    const dims = ASPECT_RATIO_DIMENSIONS[normalizedPreferred];
    return {
      aspectRatio: normalizedPreferred,
      width: dims.width,
      height: dims.height,
      openaiSize: dims.openaiSize,
    };
  }

  const text = String(prompt ?? '');
  const explicitMatch = text.match(/\b(16:9|9:16|4:3|3:4|1:1)\b/);
  let ratio = explicitMatch?.[1] ?? null;

  if (!ratio) {
    if (/\b(?:wallpaper\s*(?:pc|desktop|laptop)|youtube\s*thumbnail|banner\s*(?:web|youtube|wide)|lanskap|landscape|widescreen|cinematic\s*wide)\b/i.test(text)) {
      ratio = '16:9';
    } else if (/\b(?:story\s*(?:ig|instagram|wa|whatsapp)|ig\s*story|wallpaper\s*(?:hp|phone|mobile)|tiktok|reels|vertikal|vertical)\b/i.test(text)) {
      ratio = '9:16';
    } else if (/\b(?:poster|flyer|feed\s*(?:ig|instagram)|potret|portrait)\b/i.test(text)) {
      ratio = '3:4';
    }
  }

  const dims = ASPECT_RATIO_DIMENSIONS[ratio] ?? ASPECT_RATIO_DIMENSIONS['1:1'];
  return {
    aspectRatio: ratio,
    width: dims.width,
    height: dims.height,
    openaiSize: dims.openaiSize,
  };
}

/** Membuat nama berkas Discord yang rapi dan aman dari prompt pengguna. */
export function buildGeneratedFilename(prompt, mimeType = 'image/png') {
  const ext = MIME_TO_EXT[String(mimeType || '').split(';')[0].trim().toLowerCase()] ?? 'png';
  const slug = String(prompt ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug ? `altair-${slug}.${ext}` : `altair-generated.${ext}`;
}

function parseJsonObject(rawText) {
  const text = String(rawText ?? '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Menggunakan model AI Gemini aktif untuk memahami maksud pengguna secara akurat
 * (termasuk bahasa Indonesia, konteks pesan yang di-reply, dan gambar referensi bila ada)
 * lalu merakit prompt visual bahasa Inggris yang presisi.
 *
 * @param {string} userPrompt
 * @param {{
 *   referencedText?: string,
 *   referenceImages?: Array<{ base64: string, mediaType: string }>,
 *   aspectRatio?: string | null,
 *   generate?: typeof generateReply,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ prompt: string, aspectRatio: string | null, summary: string, refined: boolean }>}
 */
export async function refineImagePromptWithGemini(userPrompt, {
  referencedText = '',
  referenceImages = [],
  aspectRatio = null,
  generate = generateReply,
  timeoutMs = 15000,
} = {}) {
  const cleanUserPrompt = String(userPrompt ?? '').trim();
  const cleanRefText = String(referencedText ?? '').trim().slice(0, 1200);
  const images = Array.isArray(referenceImages) ? referenceImages.slice(0, 2) : [];

  const blocks = [];
  if (cleanRefText) {
    blocks.push(`[KONTEKS PESAN YANG DI-REPLY]\n${cleanRefText}`);
  }
  if (images.length > 0) {
    blocks.push('[GAMBAR REFERENSI DILAMPIRKAN: gunakan detail visual, karakter, gaya, atau komposisi dari gambar referensi ini sesuai permintaan pengguna.]');
  }
  if (aspectRatio) {
    blocks.push(`[RASIO ASPEK DIMINTA]: ${aspectRatio}`);
  }
  blocks.push(`[PERMINTAAN GAMBAR PENGGUNA]\n${cleanUserPrompt}`);

  try {
    const result = await generate({
      system: PROMPT_ARCHITECT_SYSTEM,
      messages: [
        {
          role: 'user',
          text: blocks.join('\n\n'),
          ...(images.length > 0 ? { images } : {}),
        },
      ],
      maxOutputTokens: 512,
      maxAttempts: 2,
      timeoutMs,
    });

    const parsed = parseJsonObject(result?.text);
    if (parsed?.blocked === true) {
      throw new UserFacingError(
        String(parsed.reason || '').trim() ||
        'Saya tidak dapat membuat gambar yang mengandung konten seksual eksplisit, NSFW, atau kekerasan grafis.'
      );
    }

    const refinedPrompt = String(parsed?.prompt ?? '').trim().replace(/\s+/g, ' ');
    if (!refinedPrompt) {
      return { prompt: cleanUserPrompt, aspectRatio, summary: '', refined: false };
    }

    const parsedRatio = String(parsed?.aspectRatio ?? '').trim();
    const finalRatio = Object.hasOwn(ASPECT_RATIO_DIMENSIONS, parsedRatio)
      ? parsedRatio
      : aspectRatio;
    const summary = String(parsed?.summary ?? '').trim().replace(/\s+/g, ' ').slice(0, 220);

    return {
      prompt: refinedPrompt.slice(0, MAX_REFINED_PROMPT_CHARS),
      aspectRatio: finalRatio,
      summary,
      refined: true,
    };
  } catch (err) {
    if (err instanceof UserFacingError) throw err;
    logger.warn('Penyempurnaan prompt gambar dengan Gemini gagal; memakai konteks asli pengguna', {
      error: String(err?.message ?? err).slice(0, 180),
    });
    return { prompt: cleanUserPrompt, aspectRatio, summary: '', refined: false };
  }
}

function collectGeminiKeys({ apiKey, cfg }) {
  const keys = [];
  const pushUnique = (k) => {
    if (typeof k === 'string' && k.trim() && !keys.includes(k.trim())) {
      keys.push(k.trim());
    }
  };

  if (apiKey) {
    const detected = detectProviderFromApiKey(apiKey);
    if (detected === null || detected === 'gemini') pushUnique(apiKey);
  }
  if (cfg.llmProvider === 'gemini') {
    for (const key of cfg.llmApiKeys ?? []) pushUnique(key);
  }
  for (const fb of cfg.fallbackProviders ?? []) {
    if (fb.provider === 'gemini') {
      for (const key of fb.apiKeys ?? []) pushUnique(key);
    }
  }
  return keys;
}

function isQuotaOrBillingError(err) {
  const msg = String(err?.message ?? err ?? '');
  const status = err?.status ?? err?.statusCode ?? err?.code;
  return status === 429 || /429|RESOURCE_EXHAUSTED|quota|billing/i.test(msg);
}

function extractGeminiInlineImage(response) {
  const candidates = response?.candidates ?? [];
  for (const candidate of candidates) {
    const finishReason = candidate?.finishReason ? String(candidate.finishReason) : null;
    for (const part of candidate?.content?.parts ?? []) {
      const inline = part?.inlineData;
      if (inline?.data && String(inline.mimeType || '').toLowerCase().startsWith('image/')) {
        return {
          buffer: Buffer.from(inline.data, 'base64'),
          mimeType: String(inline.mimeType).split(';')[0].trim().toLowerCase(),
        };
      }
    }
    if (finishReason && BLOCKING_FINISH_REASONS.has(finishReason)) {
      throw new UserFacingError('Permintaan gambar ditolak oleh filter keamanan layanan.');
    }
  }

  const blockReason = response?.promptFeedback?.blockReason ? String(response.promptFeedback.blockReason) : null;
  if (blockReason) {
    throw new UserFacingError('Permintaan gambar ditolak oleh filter keamanan layanan.');
  }
  return null;
}

async function callGeminiImageModel({
  client,
  model,
  prompt,
  aspectRatio,
  referenceImages = [],
  timeoutMs,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    if (/^imagen-/i.test(model)) {
      const response = await raceWithAbort(
        client.models.generateImages({
          model,
          prompt,
          config: {
            numberOfImages: 1,
            outputMimeType: 'image/png',
            ...(aspectRatio ? { aspectRatio } : {}),
            abortSignal: controller.signal,
          },
        }),
        controller.signal
      );
      const item = response?.generatedImages?.[0];
      const imageBytes = item?.image?.imageBytes;
      if (!imageBytes) {
        if (item?.raiFilteredReason) {
          throw new UserFacingError('Permintaan gambar ditolak oleh filter keamanan layanan.');
        }
        throw new Error(`Model ${model} tidak mengembalikan data gambar.`);
      }
      const mimeType = String(item?.image?.mimeType || 'image/png').split(';')[0].trim().toLowerCase();
      return {
        buffer: Buffer.from(imageBytes, 'base64'),
        mimeType,
      };
    }

    const parts = [];
    for (const img of referenceImages.slice(0, 2)) {
      if (img?.base64 && img?.mediaType) {
        parts.push({ inlineData: { mimeType: img.mediaType, data: img.base64 } });
      }
    }
    parts.push({ text: `Generate an accurate, high-quality image matching this description: ${prompt}` });

    const response = await raceWithAbort(
      client.models.generateContent({
        model,
        contents: [{ role: 'user', parts }],
        config: {
          responseModalities: ['IMAGE', 'TEXT'],
          ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
          abortSignal: controller.signal,
        },
      }),
      controller.signal
    );

    const extracted = extractGeminiInlineImage(response);
    if (!extracted || !extracted.buffer.length) {
      throw new Error(`Model ${model} tidak mengembalikan data gambar.`);
    }
    return extracted;
  } finally {
    clearTimeout(timer);
  }
}

async function generateWithGemini(prompt, {
  keys,
  model,
  aspectRatio,
  referenceImages = [],
  timeoutMs,
  clientFactory,
  useCooldown = true,
  now = Date.now,
}) {
  if (!keys.length) {
    throw new Error('Tidak ada API key Gemini yang tersedia untuk pembuatan gambar.');
  }

  const models = model ? [model] : DEFAULT_GEMINI_IMAGE_MODELS;
  const deadline = now() + timeoutMs;
  let lastError = null;

  for (const key of keys) {
    if (useCooldown && isGeminiImageKeyCoolingDown(key, now())) {
      lastError = lastError ?? new Error('API key Gemini sedang dalam cooldown kuota generate gambar.');
      continue;
    }

    const client = clientFactory(key);
    for (const currentModel of models) {
      const remainingMs = deadline - now();
      if (remainingMs < 1000) break;

      try {
        const result = await callGeminiImageModel({
          client,
          model: currentModel,
          prompt,
          aspectRatio,
          referenceImages,
          timeoutMs: Math.min(remainingMs, 35000),
        });
        return {
          ...result,
          provider: 'gemini',
          model: currentModel,
        };
      } catch (err) {
        if (err instanceof UserFacingError) throw err;
        lastError = err;
        logger.debug('Percobaan generate gambar Gemini gagal', {
          model: currentModel,
          error: String(err?.message ?? err).slice(0, 180),
        });
        if (isQuotaOrBillingError(err)) {
          if (useCooldown) markGeminiImageKeyCooldown(key, GEMINI_IMAGE_QUOTA_COOLDOWN_MS, now());
          break;
        }
      }
    }
  }

  throw lastError ?? new Error('Layanan pembuatan gambar Gemini tidak merespons.');
}

async function readBoundedBuffer(response, maxBytes) {
  const hardLimit = Math.max(maxBytes * 4, MAX_DOWNLOAD_BYTES);
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > hardLimit) {
    throw new Error('Ukuran gambar hasil terlalu besar.');
  }

  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > hardLimit) throw new Error('Ukuran gambar hasil terlalu besar.');
    return buf;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > hardLimit) {
        await reader.cancel();
        throw new Error('Ukuran gambar hasil terlalu besar.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchPollinationsEndpoint(url, { fetchImpl, headers, timeoutMs, maxUploadBytes }) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'image/*',
      'User-Agent': BOT_USER_AGENT,
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (response.status === 402 || response.status === 429) {
    let retryHint = '';
    try {
      const bodyText = await response.text();
      const retryMatch = bodyText.match(/retry\s+after\s+(\d+\s*s(?:ec(?:ond)?s?)?)/i);
      if (retryMatch) retryHint = ` Coba lagi setelah ${retryMatch[1]}.`;
    } catch {
      // abaikan error baca body
    }
    throw new UserFacingError(
      `Layanan pembuat gambar gratis sedang terkena batas jeda sementara.${retryHint || ' Coba lagi sekitar 30–45 detik lagi.'}`
    );
  }

  if (!response.ok) {
    const err = new Error(`Pollinations mengembalikan status HTTP ${response.status}.`);
    err.status = response.status;
    throw err;
  }

  const contentType = String(response.headers?.get?.('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw new Error(`Pollinations tidak mengembalikan gambar valid (${contentType || 'tanpa content-type'}).`);
  }

  const buffer = await readBoundedBuffer(response, maxUploadBytes);
  if (!buffer.length) {
    throw new Error('Pollinations mengembalikan berkas gambar kosong.');
  }

  return { buffer, mimeType: contentType };
}

async function generateWithPollinations(prompt, {
  model,
  apiKey,
  width,
  height,
  timeoutMs,
  maxUploadBytes,
  fetchImpl,
  random,
  sleepImpl = sleep,
}) {
  const selectedModel = model || DEFAULT_POLLINATIONS_MODEL;
  const seed = Math.floor(random() * 1_000_000_000);
  const safePrompt = String(prompt ?? '').trim().slice(0, MAX_REFINED_PROMPT_CHARS);
  const encodedPrompt = encodeURIComponent(safePrompt);
  const query = new URLSearchParams({
    model: selectedModel,
    width: String(width),
    height: String(height),
    seed: String(seed),
    nologo: 'true',
  });

  const endpoints = [];
  if (apiKey) {
    endpoints.push({
      url: `https://gen.pollinations.ai/image/${encodedPrompt}?${query.toString()}`,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  }
  endpoints.push({
    url: `https://image.pollinations.ai/prompt/${encodedPrompt}?${query.toString()}`,
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });

  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  for (const endpoint of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 1000) break;
      try {
        const result = await fetchPollinationsEndpoint(endpoint.url, {
          fetchImpl,
          headers: endpoint.headers,
          timeoutMs: remainingMs,
          maxUploadBytes,
        });
        return {
          ...result,
          provider: 'pollinations',
          model: selectedModel,
        };
      } catch (err) {
        if (err instanceof UserFacingError) throw err;
        lastError = err;
        logger.debug('Percobaan generate gambar Pollinations gagal', {
          attempt: attempt + 1,
          error: String(err?.message ?? err).slice(0, 180),
        });
        if (attempt === 0 && deadline - Date.now() > 3000) {
          await sleepImpl(1200);
        }
      }
    }
  }

  throw lastError ?? new Error('Layanan pembuatan gambar Pollinations gagal merespons.');
}

async function generateWithOpenAI(prompt, {
  apiKey,
  baseUrl,
  model,
  openaiSize,
  timeoutMs,
  maxUploadBytes,
  fetchImpl,
}) {
  if (!apiKey) {
    throw new UserFacingError('IMAGE_GEN_API_KEY belum dikonfigurasi untuk provider OpenAI.');
  }
  const selectedModel = model || DEFAULT_OPENAI_IMAGE_MODEL;
  const endpoint = `${String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/images/generations`;

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: selectedModel,
      prompt,
      n: 1,
      size: openaiSize,
      response_format: 'b64_json',
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Endpoint image generation mengembalikan status HTTP ${response.status}.`);
  }

  const data = await response.json();
  const item = data?.data?.[0];
  if (item?.b64_json) {
    return {
      buffer: Buffer.from(item.b64_json, 'base64'),
      mimeType: 'image/png',
      provider: 'openai',
      model: selectedModel,
    };
  }
  if (item?.url) {
    const imgResponse = await fetchImpl(item.url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!imgResponse.ok) throw new Error(`Gagal mengunduh gambar hasil (HTTP ${imgResponse.status}).`);
    const contentType = String(imgResponse.headers?.get?.('content-type') ?? 'image/png')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const buffer = await readBoundedBuffer(imgResponse, maxUploadBytes);
    return {
      buffer,
      mimeType: contentType.startsWith('image/') ? contentType : 'image/png',
      provider: 'openai',
      model: selectedModel,
    };
  }

  throw new Error('Endpoint image generation tidak mengembalikan data gambar.');
}

/**
 * Membuat gambar dari konteks teks pengguna dan mengembalikannya sebagai Buffer siap unggah ke Discord.
 *
 * Alur akurasi:
 * 1. (Opsional, aktif secara bawaan) Model AI Gemini memahami maksud bahasa Indonesia, konteks reply,
 *    serta gambar referensi lalu menyusun prompt visual bahasa Inggris yang akurat.
 * 2. Mode `auto` mencoba model gambar Gemini terlebih dahulu bila tersedia, lalu otomatis fallback
 *    ke Pollinations.ai (`flux`) jika kuota model gambar Gemini tidak tersedia.
 *
 * @param {string} prompt
 * @param {{
 *   provider?: string,
 *   model?: string,
 *   apiKey?: string,
 *   baseUrl?: string,
 *   aspectRatio?: string | null,
 *   referencedText?: string,
 *   referenceImages?: Array<{ base64: string, mediaType: string }>,
 *   refineWithGemini?: boolean,
 *   generateLlm?: typeof generateReply,
 *   timeoutMs?: number,
 *   maxUploadBytes?: number,
 *   fetchImpl?: typeof fetch,
 *   clientFactory?: (apiKey: string) => any,
 *   random?: () => number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   useGeminiCooldown?: boolean,
 *   shrinkImage?: typeof shrinkToFit,
 *   cfg?: typeof config,
 * }} [options]
 */
export async function generateImage(prompt, options = {}) {
  const startedAt = Date.now();
  const normalizedPrompt = normalizeImagePrompt(prompt);
  const cfg = options.cfg ?? config;
  const provider = String(options.provider ?? cfg.imageGenProvider ?? 'auto').trim().toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    throw new UserFacingError(`Provider pembuatan gambar "${provider}" belum didukung.`);
  }

  const model = String(options.model ?? cfg.imageGenModel ?? '').trim();
  const apiKey = String(options.apiKey ?? cfg.imageGenApiKey ?? '').trim();
  const baseUrl = String(options.baseUrl ?? cfg.imageGenBaseUrl ?? cfg.llmBaseUrl ?? '').trim();
  const timeoutMs = options.timeoutMs ?? cfg.imageGenTimeoutMs ?? 90000;
  const maxUploadBytes = options.maxUploadBytes ?? cfg.imageGenMaxUploadBytes ?? 10 * 1024 * 1024;
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const clientFactory = options.clientFactory ?? ((key) => new GoogleGenAI({ apiKey: key }));
  const generateAntigravity = options.generateAntigravityImage ?? generateImageWithAntigravity;
  const antigravityEnabled = options.antigravityEnabled ?? Boolean(cfg.antigravityEnabled);
  const random = options.random ?? Math.random;
  const shrinkImage = options.shrinkImage ?? shrinkToFit;
  const referenceImages = Array.isArray(options.referenceImages) ? options.referenceImages : [];
  const referencedText = String(options.referencedText ?? '').trim();
  const initialRatio = detectAspectRatio(normalizedPrompt, options.aspectRatio);

  let generated = null;
  let lastError = null;
  let effectivePrompt = normalizedPrompt;
  let effectiveAspectRatio = initialRatio.aspectRatio;
  let summary = '';
  let promptRefined = false;

  // Jalur utama akun Gemini Pro AI pengguna (Antigravity CLI + Nano Banana)
  if (provider === 'antigravity' || (provider === 'auto' && antigravityEnabled)) {
    try {
      generated = await generateAntigravity({
        prompt: normalizedPrompt,
        referencedText,
        referenceImages,
        aspectRatio: initialRatio.aspectRatio,
        timeoutMs,
      });
      if (generated?.summary) summary = generated.summary;
    } catch (err) {
      if (err instanceof UserFacingError) throw err;
      lastError = err;
      if (provider === 'antigravity') {
        logger.warn('Pembuatan gambar via akun Gemini Pro (Antigravity) gagal', {
          error: String(err?.message ?? err).slice(0, 200),
        });
        throw new UserFacingError(
          'Gagal membuat gambar melalui akun Gemini Pro (Antigravity). Pastikan `agy` aktif dan terautentikasi, lalu coba lagi.'
        );
      }
      logger.warn('Pembuatan gambar via Antigravity gagal pada mode auto; mencoba provider cadangan', {
        error: String(err?.message ?? err).slice(0, 180),
      });
    }
  }

  if (!generated) {
    const shouldRefine = options.refineWithGemini ?? (typeof options.generateLlm === 'function' || Boolean(cfg.llmApiKeys?.length));

    if (shouldRefine) {
      const refined = await refineImagePromptWithGemini(normalizedPrompt, {
        referencedText,
        referenceImages,
        aspectRatio: initialRatio.aspectRatio,
        generate: options.generateLlm ?? generateReply,
        timeoutMs: Math.min(15000, Math.floor(timeoutMs / 2)),
      });
      effectivePrompt = refined.prompt || normalizedPrompt;
      effectiveAspectRatio = refined.aspectRatio ?? initialRatio.aspectRatio;
      summary = refined.summary || '';
      promptRefined = refined.refined;
    }

    const { aspectRatio, width, height, openaiSize } = detectAspectRatio(normalizedPrompt, effectiveAspectRatio);

    if (provider === 'gemini') {
      const keys = collectGeminiKeys({ apiKey, cfg });
      if (!keys.length) {
        throw new UserFacingError('API key Gemini belum tersedia untuk pembuatan gambar.');
      }
      generated = await generateWithGemini(effectivePrompt, {
        keys,
        model,
        aspectRatio,
        referenceImages,
        timeoutMs,
        clientFactory,
        useCooldown: options.useGeminiCooldown ?? false,
      });
    } else if (provider === 'pollinations') {
      generated = await generateWithPollinations(effectivePrompt, {
        model,
        apiKey,
        width,
        height,
        timeoutMs,
        maxUploadBytes,
        fetchImpl,
        random,
        sleepImpl: options.sleepImpl,
      });
    } else if (provider === 'openai') {
      generated = await generateWithOpenAI(effectivePrompt, {
        apiKey: apiKey || cfg.llmApiKey,
        baseUrl,
        model,
        openaiSize,
        timeoutMs,
        maxUploadBytes,
        fetchImpl,
      });
    } else {
      // Mode 'auto': coba Gemini API jika tersedia, fallback otomatis ke Pollinations.ai
      const geminiKeys = collectGeminiKeys({ apiKey, cfg });
      if (geminiKeys.length > 0 && (!model || /^(?:gemini|imagen)-/i.test(model))) {
        try {
          generated = await generateWithGemini(effectivePrompt, {
            keys: geminiKeys,
            model,
            aspectRatio,
            referenceImages,
            timeoutMs: Math.min(timeoutMs, 35000),
            clientFactory,
            useCooldown: options.useGeminiCooldown ?? true,
          });
        } catch (err) {
          if (err instanceof UserFacingError) throw err;
          lastError = err;
          logger.warn('Pembuatan gambar Gemini gagal pada mode auto; beralih ke Pollinations.ai', {
            error: String(err?.message ?? err).slice(0, 180),
          });
        }
      }

      if (!generated) {
        const remainingMs = Math.max(15000, timeoutMs - (Date.now() - startedAt));
        const pollinationsModel = model && !/^(?:gemini|imagen)-/i.test(model) ? model : '';
        const pollinationsKey = detectProviderFromApiKey(apiKey) === 'gemini' ? '' : apiKey;
        try {
          generated = await generateWithPollinations(effectivePrompt, {
            model: pollinationsModel,
            apiKey: pollinationsKey,
            width,
            height,
            timeoutMs: remainingMs,
            maxUploadBytes,
            fetchImpl,
            random,
            sleepImpl: options.sleepImpl,
          });
        } catch (err) {
          if (err instanceof UserFacingError) throw err;
          lastError = err;
        }
      }
    }
  }

  const finalAspectRatio = effectiveAspectRatio || initialRatio.aspectRatio || '1:1';

  if (!generated?.buffer?.length) {
    logger.warn('Seluruh provider pembuatan gambar gagal', {
      provider,
      error: String(lastError?.message ?? lastError ?? 'tidak diketahui').slice(0, 200),
    });
    throw new UserFacingError('Gagal membuat gambar saat ini. Coba lagi beberapa saat lagi atau ubah konteksnya.');
  }

  let finalBuffer = generated.buffer;
  let finalMimeType = generated.mimeType || 'image/png';

  if (finalBuffer.length > maxUploadBytes) {
    const shrunk = await shrinkImage(finalBuffer, { maxBytes: maxUploadBytes });
    if (!shrunk?.buffer?.length) {
      throw new UserFacingError('Ukuran gambar hasil melebihi batas unggah server Discord.');
    }
    finalBuffer = shrunk.buffer;
    finalMimeType = shrunk.mediaType;
  }

  const filename = buildGeneratedFilename(normalizedPrompt, finalMimeType);
  const extension = filename.split('.').pop() || 'png';
  const durationMs = Date.now() - startedAt;

  logger.info('Pembuatan gambar selesai', {
    provider: generated.provider,
    model: generated.model,
    promptRefined,
    aspectRatio: finalAspectRatio,
    bytes: finalBuffer.length,
    durationMs,
  });

  return {
    buffer: finalBuffer,
    mimeType: finalMimeType,
    extension,
    filename,
    prompt: normalizedPrompt,
    refinedPrompt: effectivePrompt,
    summary,
    aspectRatio: finalAspectRatio,
    promptRefined,
    provider: generated.provider,
    model: generated.model,
    durationMs,
  };
}
