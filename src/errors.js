/**
 * Kelas error terstruktur agar penanganan kegagalan di Altair tidak bergantung
 * pada pencocokan string pesan error yang rapuh.
 */

/** Error yang pesannya aman & memang ditujukan untuk ditampilkan ke pengguna. */
export class UserFacingError extends Error {
  /**
   * @param {string} message Pesan siap tampil (bahasa Indonesia)
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'UserFacingError';
  }
}

export const LlmErrorKind = Object.freeze({
  RATE_LIMIT: 'rate_limit',
  QUOTA: 'quota',
  AUTH: 'auth',
  NOT_FOUND: 'not_found',
  UNAVAILABLE: 'unavailable',
  TIMEOUT: 'timeout',
  NETWORK: 'network',
  BAD_REQUEST: 'bad_request',
  EMPTY_INPUT: 'empty_input',
  BLOCKED: 'blocked',
  UNKNOWN: 'unknown',
});

const RETRYABLE_KINDS = new Set([
  LlmErrorKind.RATE_LIMIT,
  LlmErrorKind.QUOTA,
  LlmErrorKind.UNAVAILABLE,
  LlmErrorKind.TIMEOUT,
  LlmErrorKind.NETWORK,
]);

/** Error dari layanan model bahasa, sudah terklasifikasi. */
export class LlmError extends Error {
  /**
   * @param {string} message
   * @param {{ kind?: string, status?: number | null, retryAfterMs?: number | null, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'LlmError';
    this.kind = options.kind ?? LlmErrorKind.UNKNOWN;
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }

  get retryable() {
    return RETRYABLE_KINDS.has(this.kind);
  }
}
