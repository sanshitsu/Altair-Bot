const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregateModelUsage, nextPacificMidnight, pacificDateKey } = require('../src/usageMetrics.cjs');

test('daily usage follows the AI Studio Pacific Time calendar day', () => {
  assert.equal(pacificDateKey('2026-06-05T06:59:59.000Z'), '2026-06-04');
  assert.equal(pacificDateKey('2026-06-05T07:00:00.000Z'), '2026-06-05');
  assert.equal(nextPacificMidnight(Date.parse('2026-06-05T06:30:00.000Z')), Date.parse('2026-06-05T07:00:00.000Z'));

  const events = [
    { model: 'gemini-flash', timestamp: '2026-06-05T06:59:59.000Z', inputTokens: 10, outputTokens: 4, success: true },
    { model: 'gemini-flash', timestamp: '2026-06-05T07:00:00.000Z', inputTokens: 20, outputTokens: 8, success: false },
  ];
  assert.equal(aggregateModelUsage(events, 'gemini-flash', Date.parse('2026-06-05T07:01:00.000Z')).requestsDay, 1);
});

test('minute token totals and provider-scoped events are aggregated independently', () => {
  const now = Date.parse('2026-06-05T18:00:00.000Z');
  const events = [
    { model: 'flash', provider: 'gemini', timestamp: new Date(now - 30_000).toISOString(), inputTokens: 12, outputTokens: 8, success: true },
    { model: 'flash', provider: 'openai', timestamp: new Date(now - 20_000).toISOString(), inputTokens: 50, outputTokens: 50, success: false },
    { model: 'flash', provider: 'gemini', timestamp: new Date(now - 61_000).toISOString(), inputTokens: 99, outputTokens: 99, success: true },
  ];
  const usage = aggregateModelUsage(events, 'flash', now, 'gemini');
  assert.equal(usage.requestsMinute, 1);
  assert.equal(usage.tokensMinute, 20);
  assert.equal(usage.requestsDay, 2);
  assert.equal(usage.success, true);
  assert.equal(usage.rateLimit, null);
});

test('latest provider rateLimit headers are surfaced for live quota display', () => {
  const now = Date.parse('2026-06-05T18:00:00.000Z');
  const events = [
    {
      model: 'qwen/qwen3.8-27b',
      provider: 'groq',
      timestamp: new Date(now - 20_000).toISOString(),
      inputTokens: 100,
      outputTokens: 20,
      success: true,
      rateLimit: { limitTokens: 8000, limitRequests: 1000, remainingTokens: 7880, remainingRequests: 999 },
    },
  ];
  const usage = aggregateModelUsage(events, 'qwen/qwen3.8-27b', now, 'groq');
  assert.equal(usage.rateLimit.limitTokens, 8000);
  assert.equal(usage.rateLimit.limitRequests, 1000);
});
