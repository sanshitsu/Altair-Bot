import { LlmError, LlmErrorKind } from '../errors.js';

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;

/** Mengambil status HTTP dari berbagai bentuk error (SDK Google, fetch, dll.). */
export function extractStatus(err) {
  const candidates = [err?.status, err?.statusCode, err?.response?.status, err?.error?.code];
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }

  const message = String(err?.message ?? '');
  const patterns = [/"code"\s*:\s*(\d{3})/, /\bHTTP\s+(\d{3})\b/i, /\bstatus(?:\s*code)?[:=\s]+(\d{3})\b/i];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Mengurai string durasi ala Go/Groq seperti "577ms", "12.5s", "1m26.4s", "2h3m4s" menjadi milidetik.
 *
 * @param {string | number | null | undefined} value
 * @returns {number | null}
 */
export function parseDurationMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.min(Math.max(0, Math.ceil(Number(text) * 1000)), MAX_RETRY_AFTER_MS);
  }
  const tokenPattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;
  let totalMs = 0;
  let matched = false;
  let match;
  while ((match = tokenPattern.exec(text)) !== null) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 'ms') totalMs += amount;
    else if (unit === 's') totalMs += amount * 1000;
    else if (unit === 'm') totalMs += amount * 60 * 1000;
    else if (unit === 'h') totalMs += amount * 60 * 60 * 1000;
  }
  if (!matched || !Number.isFinite(totalMs)) return null;
  return Math.min(Math.max(0, Math.ceil(totalMs)), MAX_RETRY_AFTER_MS);
}

/** Mengurai header Retry-After (detik atau tanggal HTTP) menjadi milidetik. */
export function parseRetryAfterHeader(value) {
  if (value === undefined || value === null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(Math.max(0, seconds * 1000), MAX_RETRY_AFTER_MS);
  const date = Date.parse(String(value));
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
  return parseDurationMs(value);
}

/** Mengambil saran waktu tunggu dari error (properti, atau teks pesan Gemini/Groq). */
export function parseRetryAfterMs(err, message = String(err?.message ?? '')) {
  if (Number.isFinite(err?.retryAfterMs)) return Math.min(err.retryAfterMs, MAX_RETRY_AFTER_MS);

  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  if (delay) return Math.min(Math.ceil(Number(delay[1]) * 1000), MAX_RETRY_AFTER_MS);

  const hint = /(?:retry|try again) in ((?:\d+(?:\.\d+)?\s*(?:ms|h|m|s)\s*)+)/i.exec(message);
  if (hint) {
    const parsed = parseDurationMs(hint[1].replace(/\s+/g, ''));
    if (parsed !== null) return parsed;
  }

  return null;
}

/**
 * Mengklasifikasikan error mentah dari provider LLM menjadi LlmError terstruktur.
 *
 * @param {unknown} err
 * @param {{ timedOut?: boolean }} [options]
 * @returns {LlmError}
 */
export function classifyError(err, { timedOut = false } = {}) {
  if (err instanceof LlmError) return err;

  const message = String(err?.message ?? err ?? '');
  const status = extractStatus(err);
  const retryAfterMs = parseRetryAfterMs(err, message);
  const make = (kind) => new LlmError(message || kind, { kind, status, retryAfterMs, cause: err });

  if (timedOut || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return make(LlmErrorKind.TIMEOUT);
  }

  const causeCode = err?.cause?.code ?? err?.code;
  if (NETWORK_CODES.has(causeCode) || /fetch failed|network error|socket hang up|getaddrinfo/i.test(message)) {
    return make(LlmErrorKind.NETWORK);
  }

  if (
    status === 401 ||
    status === 403 ||
    /api[_ ]key (?:not valid|invalid)|api_key_invalid|permission_denied|unregistered callers|invalid api key|incorrect api key|unauthorized|authentication/i.test(
      message
    )
  ) {
    return make(LlmErrorKind.AUTH);
  }

  if (
    status === 429 ||
    /resource_exhausted|rate limit|too many requests|quota/i.test(message) ||
    (status === 413 && /tokens per minute|requests per|TPM|RPM|RPD|\bLimit\s+\d+/i.test(message))
  ) {
    const daily = /per\s?day|daily|perday|\bRPD\b/i.test(message);
    return make(daily ? LlmErrorKind.QUOTA : LlmErrorKind.RATE_LIMIT);
  }

  if (
    status === 404 ||
    /not_found|model_not_found|model_decommissioned|decommissioned|no longer available|no longer supported|is not found|does not exist/i.test(
      message
    )
  ) {
    return make(LlmErrorKind.NOT_FOUND);
  }

  if (status === 400 || status === 413 || status === 422 || /invalid_argument|bad request|payload size|too large/i.test(message)) {
    return make(LlmErrorKind.BAD_REQUEST);
  }

  if ((status !== null && status >= 500) || status === 408 || /unavailable|overloaded|high demand|internal error|deadline_exceeded/i.test(message)) {
    return make(LlmErrorKind.UNAVAILABLE);
  }

  return make(LlmErrorKind.UNKNOWN);
}
