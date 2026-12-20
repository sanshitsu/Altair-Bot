import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmError, LlmErrorKind } from '../src/errors.js';
import { classifyError, extractStatus, parseDurationMs, parseRetryAfterHeader, parseRetryAfterMs } from '../src/services/llmErrors.js';

const geminiBody = (code, status, message) => JSON.stringify({ error: { code, status, message } });

test('classifyError - 429 dengan retryDelay → rate_limit + saran tunggu', () => {
  const err = classifyError({
    status: 429,
    message: geminiBody(429, 'RESOURCE_EXHAUSTED', 'You exceeded your current quota') + ' "retryDelay":"34s"',
  });
  assert.equal(err.kind, LlmErrorKind.RATE_LIMIT);
  assert.equal(err.retryAfterMs, 34000);
});

test('classifyError - kuota harian → quota', () => {
  const err = classifyError({ status: 429, message: 'Quota exceeded for metric ... PerDay' });
  assert.equal(err.kind, LlmErrorKind.QUOTA);
});

test('classifyError - 401/403/API key tidak valid → auth (walau status 400)', () => {
  assert.equal(classifyError({ status: 403, message: 'PERMISSION_DENIED' }).kind, LlmErrorKind.AUTH);
  assert.equal(classifyError({ status: 401, message: 'x' }).kind, LlmErrorKind.AUTH);
  assert.equal(classifyError({ status: 400, message: 'API key not valid. Please pass a valid API key.' }).kind, LlmErrorKind.AUTH);
});

test('classifyError - 404 → not_found, 400 → bad_request, 5xx → unavailable', () => {
  assert.equal(classifyError({ status: 404, message: 'models/x is not found' }).kind, LlmErrorKind.NOT_FOUND);
  assert.equal(classifyError({ status: 400, message: 'INVALID_ARGUMENT: bad image' }).kind, LlmErrorKind.BAD_REQUEST);
  assert.equal(classifyError({ status: 503, message: 'The model is overloaded' }).kind, LlmErrorKind.UNAVAILABLE);
  assert.equal(classifyError({ status: 500, message: 'oops' }).kind, LlmErrorKind.UNAVAILABLE);
});

test('classifyError - timeout dari flag maupun AbortError', () => {
  assert.equal(classifyError(new Error('apa saja'), { timedOut: true }).kind, LlmErrorKind.TIMEOUT);
  const abort = new Error('This operation was aborted');
  abort.name = 'AbortError';
  assert.equal(classifyError(abort).kind, LlmErrorKind.TIMEOUT);
});

test('classifyError - kegagalan jaringan', () => {
  const err = new TypeError('fetch failed');
  err.cause = { code: 'ENOTFOUND' };
  assert.equal(classifyError(err).kind, LlmErrorKind.NETWORK);
});

test('classifyError - angka "404" di dalam teks biasa TIDAK dianggap status HTTP', () => {
  const err = classifyError(new Error('Gambar draft-404.png gagal diproses'));
  assert.equal(err.kind, LlmErrorKind.UNKNOWN);
  assert.equal(err.status, null);
});

test('classifyError - LlmError dikembalikan apa adanya dan retryable sesuai jenis', () => {
  const original = new LlmError('x', { kind: LlmErrorKind.EMPTY_INPUT });
  assert.equal(classifyError(original), original);
  assert.equal(new LlmError('x', { kind: LlmErrorKind.RATE_LIMIT }).retryable, true);
  assert.equal(new LlmError('x', { kind: LlmErrorKind.BAD_REQUEST }).retryable, false);
});

test('extractStatus & parseRetryAfter', () => {
  assert.equal(extractStatus({ message: '{"error":{"code":503}}' }), 503);
  assert.equal(extractStatus({ message: 'HTTP 429: too many' }), 429);
  assert.equal(parseRetryAfterHeader('30'), 30000);
  assert.equal(parseRetryAfterHeader(''), null);
  assert.equal(parseRetryAfterHeader('bukan tanggal'), null);
  assert.ok(parseRetryAfterHeader(new Date(Date.now() + 5000).toUTCString()) <= 5000);
  assert.equal(parseRetryAfterMs({ message: 'Please retry in 12.5s.' }), 12500);
  assert.equal(parseRetryAfterMs({ message: 'Please try again in 450ms.' }), 450);
  assert.equal(parseRetryAfterMs({ message: 'Please try again in 1m26.4s.' }), 86400);
  assert.equal(parseDurationMs('577ms'), 577);
  assert.equal(parseDurationMs('1m26.4s'), 86400);
  assert.equal(parseRetryAfterHeader('2m10s'), 130000);
  assert.equal(parseRetryAfterMs({ retryAfterMs: 99999999 }), 600000);
});

test('classifyError - Groq 413 TPM limit dianggap rate_limit dan 400 decommissioned dianggap not_found', () => {
  const tpmErr = classifyError({
    status: 413,
    message: 'Request too large for model qwen/qwen3.8-27b on tokens per minute (TPM): Limit 8000, Requested 9500.',
  });
  assert.equal(tpmErr.kind, LlmErrorKind.RATE_LIMIT);

  const decommissioned = classifyError({
    status: 400,
    message: 'The model llama-3.2-11b-vision-preview has been decommissioned and is no longer supported.',
  });
  assert.equal(decommissioned.kind, LlmErrorKind.NOT_FOUND);
});
