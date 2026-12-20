import { GoogleGenAI } from '@google/genai';
import { DEFAULT_GEMINI_MODEL } from '../../constants.js';
import { LlmError, LlmErrorKind } from '../../errors.js';
import { classifyError } from '../llmErrors.js';
import { logger } from '../../utils/logger.js';
import { jitter, raceWithAbort, sleep as defaultSleep } from './common.js';

/** Model Gemini yang tersedia sebagai fallback berurutan. */
export const GEMINI_FREE_MODELS = [
  DEFAULT_GEMINI_MODEL,
  'gemini-3.6-flash',
  'gemini-3.8-flash',
];

/** Sisa waktu minimum (ms) agar sebuah percobaan baru masih bermakna. */
const MIN_ATTEMPT_MS = 300;

const BLOCKING_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'RECITATION',
]);

/**
 * Normalisasi struktur pesan agar selalu valid untuk Gemini API:
 * dimulai dari role `user`, berselang-seling, dan diakhiri role `user`.
 */
export function normalizeContents(contents) {
  const filtered = contents.filter((c) => Array.isArray(c.parts) && c.parts.length > 0);
  if (filtered.length === 0) return filtered;

  const normalized = [];
  for (const msg of filtered) {
    if (normalized.length === 0) {
      if (msg.role === 'model') continue;
      normalized.push(msg);
    } else {
      const prev = normalized[normalized.length - 1];
      if (prev.role === msg.role) {
        normalized[normalized.length - 1] = {
          role: prev.role,
          parts: [...prev.parts, ...msg.parts],
        };
      } else {
        normalized.push(msg);
      }
    }
  }

  while (normalized.length > 0 && normalized[normalized.length - 1].role === 'model') {
    normalized.pop();
  }

  return normalized;
}

/** Mengubah pesan internal Altair menjadi `contents` Gemini. */
export function buildGeminiContents(messages) {
  const raw = messages.map((msg) => {
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts = [];

    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        parts.push({ inlineData: { mimeType: img.mediaType, data: img.base64 } });
      }
    }

    if (Array.isArray(msg.files)) {
      for (const file of msg.files) {
        parts.push({ fileData: { fileUri: file.fileUri, mimeType: file.mimeType } });
      }
    }

    if (msg.text && msg.text.trim()) {
      parts.push({ text: msg.text });
    }

    return { role, parts };
  });

  return normalizeContents(raw);
}

/** Mengekstrak teks, alasan selesai, dan penggunaan token dari respons Gemini. */
export function parseGeminiResponse(response) {
  const candidate = response?.candidates?.[0];

  let text = '';
  try {
    text = response?.text ?? '';
  } catch {
    text = '';
  }

  const finishReason = candidate?.finishReason ? String(candidate.finishReason) : null;
  const blockReason = response?.promptFeedback?.blockReason ? String(response.promptFeedback.blockReason) : null;
  const blocked = !text.trim() && (Boolean(blockReason) || (finishReason !== null && BLOCKING_FINISH_REASONS.has(finishReason)));
  const usage = response?.usageMetadata;
  const functionCalls = (candidate?.content?.parts ?? [])
    .filter((part) => part?.functionCall?.name)
    .map((part) => ({
      name: part.functionCall.name,
      args: part.functionCall.args ?? {},
    }));

  return {
    text,
    functionCalls,
    finishReason,
    blockReason,
    blocked,
    truncated: finishReason === 'MAX_TOKENS',
    usage: usage
      ? {
          promptTokens: usage.promptTokenCount ?? null,
          completionTokens: usage.candidatesTokenCount ?? null,
          thoughtsTokens: usage.thoughtsTokenCount ?? null,
          totalTokens: usage.totalTokenCount ?? null,
        }
      : null,
  };
}

/**
 * Membuat fungsi `generate` untuk Gemini dengan:
 * - rotasi multi-API-key dan cooldown per model,
 * - fallback model gratis berurutan,
 * - timeout nyata (AbortSignal diteruskan ke SDK) + batas waktu total,
 * - klasifikasi error terstruktur (tanpa mencocokkan string rapuh).
 *
 * @param {{
 *   keyPool: import('../keyPool.js').KeyPoolManager,
 *   getConfig: () => any,
 *   clientFactory?: (apiKey: string) => any,
 *   sleep?: (ms: number) => Promise<void>,
 *   onUsage?: (event: { model: string, usage: object | null, success: boolean, retryAfterMs: number | null }) => Promise<void>,
 * }} deps
 */
export function createGeminiProvider({
  keyPool,
  getConfig,
  clientFactory = (apiKey) => new GoogleGenAI({ apiKey }),
  sleep = defaultSleep,
  onUsage = async () => {},
}) {
  const clients = new Map();
  const MAX_CACHED_CLIENTS = 32;

  function getClient(key) {
    if (!clients.has(key)) {
      if (clients.size >= MAX_CACHED_CLIENTS) {
        clients.delete(clients.keys().next().value);
      }
      clients.set(key, clientFactory(key));
    }
    return clients.get(key);
  }

  async function attemptOnce({ key, model, contents, system, maxOutputTokens, timeoutMs, onText, tools }) {
    const controller = new AbortController();
    const modelGeneration = Number(/^gemini-(\d+)/.exec(model)?.[1] ?? 0);
    const generationConfig = modelGeneration === 4
      ? { thinkingConfig: { thinkingLevel: 'medium' } }
      : modelGeneration >= 3
        ? {}
        : { temperature: 0.2 };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const request = {
        model,
        contents,
        config: {
          systemInstruction: system,
          maxOutputTokens,
          ...(tools?.length ? { tools: [{ functionDeclarations: structuredClone(tools) }] } : {}),
          ...generationConfig,
          abortSignal: controller.signal,
        },
      };

      if (onText) {
        const stream = await raceWithAbort(getClient(key).models.generateContentStream(request), controller.signal);
        let text = '';
        let lastResponse = null;

        while (true) {
          const { value, done } = await raceWithAbort(stream.next(), controller.signal);
          if (done) break;
          lastResponse = value;
          const delta = value?.text ?? '';
          if (delta) {
            text += delta;
            await onText(delta);
          }
        }

        return { ...parseGeminiResponse(lastResponse), text };
      }

      const response = await raceWithAbort(getClient(key).models.generateContent(request), controller.signal);
      return parseGeminiResponse(response);
    } catch (err) {
      throw classifyError(err, { timedOut });
    } finally {
      clearTimeout(timer);
    }
  }

  async function generate({
    system,
    messages,
    model,
    allowFallback = true,
    maxOutputTokens,
    maxAttempts: requestedMaxAttempts,
    timeoutMs: requestedTimeoutMs,
    onText,
    tools,
  } = {}) {
    const cfg = getConfig();
    const primaryModel = model || cfg.llmModel || DEFAULT_GEMINI_MODEL;
    const candidates = allowFallback
      ? [primaryModel, ...GEMINI_FREE_MODELS.filter((m) => m !== primaryModel)]
      : [primaryModel];

    const contents = buildGeminiContents(messages ?? []);
    if (contents.length === 0) {
      throw new LlmError('Tidak ada konten pesan yang valid untuk dikirim ke LLM.', {
        kind: LlmErrorKind.EMPTY_INPUT,
      });
    }

    // Berkas hasil unggah Files API hanya valid untuk key yang mengunggahnya → pakai key itu saja
    const pinnedKeys = new Set((messages ?? []).flatMap((m) => m.files ?? []).map((f) => f.key).filter(Boolean));
    const pinnedKey = pinnedKeys.size === 1 ? [...pinnedKeys][0] : null;
    if (pinnedKeys.size > 1) {
      throw new LlmError('Media terunggah berasal dari beberapa key sekaligus; permintaan tidak dapat diproses.', {
        kind: LlmErrorKind.BAD_REQUEST,
      });
    }

    const deadline = Date.now() + (requestedTimeoutMs ?? cfg.llmTimeoutMs);
    const maxAttempts = requestedMaxAttempts ?? cfg.llmMaxAttempts ?? 12;
    const tokens = maxOutputTokens ?? cfg.llmMaxOutputTokens;

    let attempts = 0;
    let lastError = null;
    let streamed = false;
    const forwardText = onText
      ? async (text) => {
          streamed = true;
          await onText(text);
        }
      : null;

    const pinnedPick = pinnedKey
      ? {
          key: pinnedKey,
          index: Math.max(0, keyPool.keys.indexOf(pinnedKey)),
          total: keyPool.keys.length,
          coolingDown: false,
        }
      : null;
    const triedKeys = new Set();
    const maxKeys = pinnedKey ? 1 : keyPool.keys.length;

    outer: while (triedKeys.size < maxKeys) {
      if (attempts >= maxAttempts || Date.now() >= deadline) break;

      const pick = pinnedPick ?? keyPool.getNextKey();
      if (!pinnedKey) {
        if (pick.coolingDown) {
          lastError =
            lastError ??
            new LlmError('Seluruh API key sedang dalam cooldown.', {
              kind: LlmErrorKind.RATE_LIMIT,
              retryAfterMs: keyPool.earliestReadyInMs(),
            });
          break;
        }
        if (triedKeys.has(pick.key)) break;
        triedKeys.add(pick.key);
      }

      let keyRejected = false;
      for (const currentModel of candidates) {
        if (attempts >= maxAttempts || Date.now() >= deadline) break outer;
        if (!keyPool.isReady(pick.key, currentModel)) {
          lastError =
            lastError ??
            new LlmError(`API key sedang cooldown untuk model ${currentModel}.`, {
              kind: LlmErrorKind.RATE_LIMIT,
              retryAfterMs: keyPool.earliestReadyInMs(currentModel),
            });
          continue;
        }

        let transientRetried = false;
        while (true) {
          const remainingMs = deadline - Date.now();
          if (remainingMs < MIN_ATTEMPT_MS) break outer;

          attempts++;
          const timeoutMs = Math.min(cfg.llmAttemptTimeoutMs ?? 30000, remainingMs);

          try {
            const result = await attemptOnce({
              key: pick.key,
              model: currentModel,
              contents,
              system,
              maxOutputTokens: tokens,
              timeoutMs,
              onText: forwardText,
              tools,
            });

            await onUsage({ model: currentModel, usage: result.usage, success: true, retryAfterMs: null });
            logger.info('Respon Gemini sukses', {
              modelUsed: currentModel,
              keyIndex: pick.index + 1,
              attempts,
            });
            return { ...result, modelUsed: currentModel, keyUsedIndex: pick.index + 1 };
          } catch (err) {
            if (streamed) throw err;
            await onUsage({
              model: currentModel,
              usage: null,
              success: false,
              retryAfterMs: Number.isFinite(err?.retryAfterMs)
                ? err.retryAfterMs
                : err.kind === LlmErrorKind.RATE_LIMIT
                  ? 60000
                  : err.kind === LlmErrorKind.QUOTA
                    ? 600000
                    : null,
            });
            lastError = err;
            logger.warn('Percobaan Gemini gagal', {
              model: currentModel,
              keyIndex: pick.index + 1,
              kind: err.kind,
              status: err.status,
              error: String(err.message).slice(0, 160),
            });

            if (err.kind === LlmErrorKind.RATE_LIMIT || err.kind === LlmErrorKind.QUOTA) {
              const fallbackMs = err.kind === LlmErrorKind.QUOTA ? 10 * 60 * 1000 : 60 * 1000;
              keyPool.markCooldown(pick.key, err.retryAfterMs ?? fallbackMs, currentModel);
              break;
            }

            if (err.kind === LlmErrorKind.AUTH) {
              keyPool.markCooldown(pick.key, 10 * 60 * 1000);
              keyRejected = true;
              break;
            }

            if (
              !transientRetried &&
              (err.kind === LlmErrorKind.UNAVAILABLE || err.kind === LlmErrorKind.NETWORK)
            ) {
              transientRetried = true;
              const backoffMs = Math.min(2000, jitter(350 * 2 ** Math.min(attempts - 1, 2)));
              await sleep(backoffMs);
              continue;
            }
            break;
          }
        }
        if (keyRejected) break;
      }

      if (pinnedKey) break;
    }

    // Backoff singkat terukur bila seluruh model/key kena rate-limit dengan waktu pulih sangat dekat (<= 3.5s)
    if (
      !streamed &&
      attempts < maxAttempts &&
      lastError?.kind === LlmErrorKind.RATE_LIMIT
    ) {
      const waitMs = Math.min(
        ...candidates.map((m) => keyPool.earliestReadyInMs(m)).filter((ms) => ms > 0)
      );
      if (Number.isFinite(waitMs) && waitMs <= 3500 && Date.now() + waitMs + MIN_ATTEMPT_MS < deadline) {
        await sleep(jitter(waitMs + 120));
        for (const recoveryModel of candidates) {
          if (attempts >= maxAttempts || Date.now() + MIN_ATTEMPT_MS >= deadline) break;
          const pick = pinnedPick ?? keyPool.getNextKey(recoveryModel);
          if (pick.coolingDown || !keyPool.isReady(pick.key, recoveryModel)) continue;
          attempts++;
          try {
            const result = await attemptOnce({
              key: pick.key,
              model: recoveryModel,
              contents,
              system,
              maxOutputTokens: tokens,
              timeoutMs: Math.min(cfg.llmAttemptTimeoutMs ?? 30000, deadline - Date.now()),
              onText: forwardText,
              tools,
            });
            await onUsage({ model: recoveryModel, usage: result.usage, success: true, retryAfterMs: null });
            return { ...result, modelUsed: recoveryModel, keyUsedIndex: pick.index + 1 };
          } catch (retryErr) {
            lastError = retryErr;
            if (streamed) throw retryErr;
          }
        }
      }
    }

    throw lastError ?? new LlmError('Layanan model tidak memberikan respons.', { kind: LlmErrorKind.UNKNOWN });
  }

  /**
   * Mengunggah berkas (mis. video besar) ke Gemini Files API dan menunggu hingga siap dipakai.
   * Berkas dialirkan dari disk oleh SDK, bukan dimuat ke memori.
   *
   * @param {{ path: string, mimeType: string, displayName?: string, timeoutMs?: number, pollMs?: number }} params
   * @returns {Promise<{ fileUri: string, mimeType: string, name: string, key: string }>}
   */
  generate.uploadFile = async function uploadFile({ path, mimeType, displayName, timeoutMs = 240000, pollMs = 2000 }) {
    const pick = keyPool.getNextKey(null);
    const client = getClient(pick.key);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const deadline = Date.now() + timeoutMs;

    try {
      let file = await raceWithAbort(
        client.files.upload({ file: path, config: { mimeType, displayName, abortSignal: controller.signal } }),
        controller.signal
      );
      while (file?.state && String(file.state) === 'PROCESSING') {
        if (Date.now() >= deadline) {
          timedOut = true;
          throw new Error('Pemrosesan berkas di layanan model melewati batas waktu.');
        }
        await sleep(pollMs);
        file = await raceWithAbort(client.files.get({ name: file.name }), controller.signal);
      }
      if (!file?.uri || (file.state && String(file.state) === 'FAILED')) {
        throw new LlmError('Layanan model gagal memproses berkas yang diunggah.', { kind: LlmErrorKind.BAD_REQUEST });
      }
      return { fileUri: file.uri, mimeType: file.mimeType || mimeType, name: file.name, key: pick.key };
    } catch (err) {
      throw classifyError(err, { timedOut });
    } finally {
      clearTimeout(timer);
    }
  };

  /** Menghapus berkas yang diunggah (upaya terbaik; berkas juga kedaluwarsa otomatis setelah 48 jam). */
  generate.deleteFile = async function deleteFile({ name, key }) {
    try {
      await getClient(key).files.delete({ name });
    } catch (err) {
      logger.debug?.('Berkas terunggah tidak dapat dihapus (akan kedaluwarsa otomatis)', { name, error: err.message });
    }
  };

  return generate;
}
