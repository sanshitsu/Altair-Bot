import { getConfiguredModelCatalog } from '../../config.js';
import { DEFAULT_MODEL_CATALOG, DEFAULT_VISION_MODEL_BY_PROVIDER } from '../../constants.js';
import { LlmError, LlmErrorKind } from '../../errors.js';
import { classifyError, parseDurationMs, parseRetryAfterHeader } from '../llmErrors.js';
import { logger } from '../../utils/logger.js';
import { jitter, raceWithAbort, sleep as defaultSleep } from './common.js';

/** Sisa waktu minimum (ms) agar sebuah percobaan baru masih bermakna. */
const MIN_ATTEMPT_MS = 300;

function parseOptionalInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Mengekstrak metadata kuota real-time dari header HTTP provider OpenAI-compatible (mis. Groq).
 *
 * @param {Headers | { get?: (name: string) => string | null } | null | undefined} headers
 */
export function parseRateLimitHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const limitRequests = parseOptionalInt(headers.get('x-ratelimit-limit-requests'));
  const limitTokens = parseOptionalInt(headers.get('x-ratelimit-limit-tokens'));
  const remainingRequests = parseOptionalInt(headers.get('x-ratelimit-remaining-requests'));
  const remainingTokens = parseOptionalInt(headers.get('x-ratelimit-remaining-tokens'));
  const resetRequestsMs = parseDurationMs(headers.get('x-ratelimit-reset-requests'));
  const resetTokensMs = parseDurationMs(headers.get('x-ratelimit-reset-tokens'));

  if (
    limitRequests === null &&
    limitTokens === null &&
    remainingRequests === null &&
    remainingTokens === null &&
    resetRequestsMs === null &&
    resetTokensMs === null
  ) {
    return null;
  }

  return {
    limitRequests,
    limitTokens,
    remainingRequests,
    remainingTokens,
    resetRequestsMs,
    resetTokensMs,
  };
}

function isGroqVisionModel(modelName) {
  const m = String(modelName || '').trim().toLowerCase();
  if (!m) return false;
  return m === String(DEFAULT_VISION_MODEL_BY_PROVIDER.groq || '').toLowerCase()
    || /vision|scout|maverick|qwen3\.8/i.test(m);
}

export function resolveBaseUrl(cfg) {
  let baseUrl = cfg.llmBaseUrl;
  if (!baseUrl) {
    if (cfg.llmProvider === 'groq') baseUrl = 'https://api.groq.com/openai/v1';
    else if (cfg.llmProvider === 'openrouter') baseUrl = 'https://openrouter.ai/api/v1';
    else baseUrl = 'https://api.openai.com/v1';
  }
  return baseUrl.replace(/\/+$/, '');
}

function toOpenAISchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    if (key === 'type' && typeof value === 'string') return [key, value.toLowerCase()];
    if (key === 'properties' && value && typeof value === 'object') {
      return [key, Object.fromEntries(Object.entries(value).map(([name, property]) => [name, toOpenAISchema(property)]))];
    }
    if (key === 'items') return [key, toOpenAISchema(value)];
    return [key, value];
  }));
}

/** Mengubah pesan internal Altair menjadi format chat completions. */
export function buildOpenAIMessages(system, messages) {
  const formatted = [{ role: 'system', content: system }];

  for (const msg of messages ?? []) {
    const role = msg.role === 'assistant' ? 'assistant' : 'user';

    // Endpoint chat completions hanya menerima gambar; video dan berkas terunggah dilewati.
    const images = Array.isArray(msg.images) ? msg.images.filter((img) => String(img.mediaType).startsWith('image/')) : [];
    if (images.length > 0) {
      const contentParts = images.map((img) => ({
        type: 'image_url',
        image_url: { url: `data:${img.mediaType};base64,${img.base64}` },
      }));
      if (msg.text && msg.text.trim()) {
        contentParts.push({ type: 'text', text: msg.text });
      }
      formatted.push({ role, content: contentParts });
    } else if (msg.text && msg.text.trim()) {
      formatted.push({ role, content: msg.text });
    }
  }

  return formatted;
}

/** Mengekstrak teks dari respons chat completions (mendukung `content` berupa array). */
export function parseOpenAIResponse(data) {
  if (data?.error && !data?.choices?.length) {
    const error = new Error(data.error.message || JSON.stringify(data.error).slice(0, 300));
    error.status = Number(data.error.code) || undefined;
    throw error;
  }

  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  const text = Array.isArray(content)
    ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
    : typeof content === 'string'
      ? content
      : '';

  const finishReason = choice?.finish_reason ?? null;
  const functionCalls = (choice?.message?.tool_calls ?? [])
    .filter((call) => call?.type === 'function' && call.function?.name)
    .map((call) => {
      let args = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        args = {};
      }
      return { name: call.function.name, args };
    });
  if (choice?.message?.function_call?.name) {
    let args = {};
    try {
      args = JSON.parse(choice.message.function_call.arguments || '{}');
    } catch {
      args = {};
    }
    functionCalls.push({ name: choice.message.function_call.name, args });
  }

  return {
    text,
    functionCalls,
    finishReason,
    blockReason: null,
    blocked: !text.trim() && finishReason === 'content_filter',
    truncated: finishReason === 'length',
    usage: data?.usage
      ? {
          promptTokens: data.usage.prompt_tokens ?? null,
          completionTokens: data.usage.completion_tokens ?? null,
          thoughtsTokens: null,
          totalTokens: data.usage.total_tokens ?? null,
        }
      : null,
  };
}

async function readOpenAIStream(response, signal, onText) {
  if (!response.body) throw new Error('Respons streaming tidak memiliki body.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let finishReason = null;
  let usage = null;
  let streamDone = false;

  const processLine = async (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      streamDone = true;
      return;
    }

    const event = JSON.parse(data);
    const choice = event.choices?.[0];
    const content = choice?.delta?.content;
    const delta = Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
      : typeof content === 'string'
        ? content
        : '';

    if (delta) {
      text += delta;
      await onText(delta);
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (event.usage || event.x_groq?.usage) usage = event.usage || event.x_groq?.usage;
  };

  try {
    while (!streamDone) {
      const { value, done } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        await processLine(line);
        if (streamDone) break;
      }
    }

    buffer += decoder.decode();
    if (!streamDone && buffer) await processLine(buffer);
  } finally {
    reader.releaseLock();
  }

  return parseOpenAIResponse({
    choices: [{ message: { content: text }, finish_reason: finishReason }],
    usage,
  });
}

/**
 * Membuat fungsi `generate` untuk provider OpenAI-compatible (OpenAI, Groq, OpenRouter, Ollama, dll.)
 * dengan rotasi API key, cooldown saat 429/401/403, dan timeout yang mencakup pembacaan body.
 *
 * @param {{
 *   keyPool: import('../keyPool.js').KeyPoolManager,
 *   getConfig: () => any,
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   onUsage?: (event: { model: string, usage: object | null, success: boolean, retryAfterMs: number | null }) => Promise<void>,
 * }} deps
 */
export function createOpenAIProvider({
  keyPool,
  getConfig,
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleep = defaultSleep,
  onUsage = async () => {},
}) {
  async function attemptOnce({ url, headers, payload, timeoutMs, onText }) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await raceWithAbort(
        fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        }),
        controller.signal
      );

      const rateLimit = parseRateLimitHeaders(response.headers);

      if (!response.ok) {
        const bodyText = await raceWithAbort(response.text(), controller.signal).catch(() => '');
        const error = new Error(`HTTP ${response.status}: ${bodyText.slice(0, 300)}`);
        error.status = response.status;
        error.rateLimit = rateLimit;
        error.retryAfterMs =
          parseRetryAfterHeader(response.headers?.get?.('retry-after')) ??
          (rateLimit?.remainingTokens === 0 && Number.isFinite(rateLimit?.resetTokensMs)
            ? rateLimit.resetTokensMs
            : null) ??
          (rateLimit?.remainingRequests === 0 && Number.isFinite(rateLimit?.resetRequestsMs)
            ? rateLimit.resetRequestsMs
            : null);
        throw error;
      }

      if (onText) {
        const streamedResult = await readOpenAIStream(response, controller.signal, onText);
        return { ...streamedResult, rateLimit };
      }

      // `json()` ikut dibatasi signal: body yang macet tidak lagi menahan permintaan selamanya
      return { ...parseOpenAIResponse(await raceWithAbort(response.json(), controller.signal)), rateLimit };
    } catch (err) {
      const classified = classifyError(err, { timedOut });
      if (err?.rateLimit) classified.rateLimit = err.rateLimit;
      throw classified;
    } finally {
      clearTimeout(timer);
    }
  }

  return async function generate({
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
    const hasImages = (messages ?? []).some(
      (msg) => Array.isArray(msg.images) && msg.images.some((img) => String(img.mediaType).startsWith('image/'))
    );
    const catalogValues = getConfiguredModelCatalog(cfg).map((choice) => choice.value).filter(Boolean);
    const payloadModel = model
      || (hasImages && cfg.llmVisionModel ? cfg.llmVisionModel : '')
      || cfg.llmModel
      || DEFAULT_MODEL_CATALOG[cfg.llmProvider]?.[0]?.value
      || 'qwen/qwen3.8-27b';
    const visionPreferred = hasImages && cfg.llmProvider === 'groq'
      ? catalogValues.filter(isGroqVisionModel)
      : [];
    const models = allowFallback === false
      ? [payloadModel]
      : hasImages && cfg.llmProvider === 'groq' && visionPreferred.length > 0
        ? [...new Set([...(isGroqVisionModel(payloadModel) ? [payloadModel] : []), ...visionPreferred])]
        : [...new Set([payloadModel, ...visionPreferred, ...catalogValues])];
    const url = `${resolveBaseUrl(cfg)}/chat/completions`;

    const formatted = buildOpenAIMessages(system, messages);
    if (formatted.length <= 1) {
      throw new LlmError('Tidak ada konten pesan yang valid untuk dikirim ke LLM.', {
        kind: LlmErrorKind.EMPTY_INPUT,
      });
    }

    const deadline = Date.now() + (requestedTimeoutMs ?? cfg.llmTimeoutMs);
    const maxAttempts = requestedMaxAttempts ?? cfg.llmMaxAttempts ?? 4;
    let lastError = null;
    let attempts = 0;
    let streamed = false;
    const forwardText = onText && !tools?.length
      ? async (text) => {
          streamed = true;
          await onText(text);
        }
      : null;

    const triedKeys = new Set();
    outer: while (triedKeys.size < keyPool.keys.length) {
      if (attempts >= maxAttempts || Date.now() >= deadline) break;

      const pick = keyPool.getNextKey();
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

      const headers = { 'Content-Type': 'application/json' };
      if (pick.key) headers.Authorization = `Bearer ${pick.key}`;
      if (cfg.llmProvider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://github.com/Altair-Discord-Bot';
        headers['X-Title'] = 'Altair';
      }

      let keyRejected = false;
      for (const currentModel of models) {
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
          const effectiveMaxTokens = maxOutputTokens ?? cfg.llmMaxOutputTokens;
          const payload = {
            model: currentModel,
            messages: formatted,
            max_tokens: effectiveMaxTokens,
            temperature: 0.2,
            ...(cfg.llmProvider === 'groq' && /^openai\/gpt-oss-/i.test(currentModel) && effectiveMaxTokens <= 512
              ? { reasoning_effort: 'low' }
              : {}),
            ...(tools?.length
              ? {
                  tools: tools.map((tool) => ({
                    type: 'function',
                    function: { ...tool, parameters: toOpenAISchema(tool.parameters) },
                  })),
                  tool_choice: 'auto',
                }
              : {}),
            ...(onText && !tools?.length ? { stream: true } : {}),
          };

          try {
            const result = await attemptOnce({ url, headers, payload, timeoutMs, onText: forwardText });
            await onUsage({
              model: currentModel,
              usage: result.usage,
              success: true,
              retryAfterMs: null,
              rateLimit: result.rateLimit ?? null,
            });
            logger.info('Respon OpenAI-compatible sukses', {
              provider: cfg.llmProvider,
              model: currentModel,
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
                : err.kind === 'rate_limit'
                  ? 60000
                  : err.kind === 'quota'
                    ? 600000
                    : null,
              rateLimit: err?.rateLimit ?? null,
            });
            lastError = err;
            logger.warn('Percobaan OpenAI-compatible gagal', {
              provider: cfg.llmProvider,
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
              const backoffMs = Math.min(2500, jitter(500 * 2 ** Math.min(attempts - 1, 2)));
              await sleep(backoffMs);
              continue;
            }
            break;
          }
        }
        if (keyRejected) break;
      }
    }

    if (
      !streamed &&
      attempts < maxAttempts &&
      lastError?.kind === LlmErrorKind.RATE_LIMIT
    ) {
      const waitMs = Math.min(
        ...models.map((m) => keyPool.earliestReadyInMs(m)).filter((ms) => ms > 0)
      );
      if (Number.isFinite(waitMs) && waitMs <= 3500 && Date.now() + waitMs + MIN_ATTEMPT_MS < deadline) {
        await sleep(jitter(waitMs + 150));
        for (const recoveryModel of models) {
          if (attempts >= maxAttempts || Date.now() + MIN_ATTEMPT_MS >= deadline) break;
          const pick = keyPool.getNextKey(recoveryModel);
          if (pick.coolingDown || !keyPool.isReady(pick.key, recoveryModel)) continue;
          const headers = { 'Content-Type': 'application/json' };
          if (pick.key) headers.Authorization = `Bearer ${pick.key}`;
          if (cfg.llmProvider === 'openrouter') {
            headers['HTTP-Referer'] = 'https://github.com/Altair-Discord-Bot';
            headers['X-Title'] = 'Altair';
          }
          attempts++;
          const recoveryMaxTokens = maxOutputTokens ?? cfg.llmMaxOutputTokens;
          const payload = {
            model: recoveryModel,
            messages: formatted,
            max_tokens: recoveryMaxTokens,
            temperature: 0.2,
            ...(cfg.llmProvider === 'groq' && /^openai\/gpt-oss-/i.test(recoveryModel) && recoveryMaxTokens <= 512
              ? { reasoning_effort: 'low' }
              : {}),
            ...(tools?.length
              ? {
                  tools: tools.map((tool) => ({
                    type: 'function',
                    function: { ...tool, parameters: toOpenAISchema(tool.parameters) },
                  })),
                  tool_choice: 'auto',
                }
              : {}),
            ...(onText && !tools?.length ? { stream: true } : {}),
          };
          try {
            const result = await attemptOnce({
              url,
              headers,
              payload,
              timeoutMs: Math.min(cfg.llmAttemptTimeoutMs ?? 30000, deadline - Date.now()),
              onText: forwardText,
            });
            await onUsage({
              model: recoveryModel,
              usage: result.usage,
              success: true,
              retryAfterMs: null,
              rateLimit: result.rateLimit ?? null,
            });
            return { ...result, modelUsed: recoveryModel, keyUsedIndex: pick.index + 1 };
          } catch (retryErr) {
            lastError = retryErr;
            if (streamed) throw retryErr;
          }
        }
      }
    }

    throw lastError ?? new LlmError('Layanan model tidak memberikan respons.', { kind: LlmErrorKind.UNKNOWN });
  };
}
