import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmErrorKind } from '../src/errors.js';
import { KeyPoolManager } from '../src/services/keyPool.js';
import {
  buildOpenAIMessages,
  createOpenAIProvider,
  parseOpenAIResponse,
  parseRateLimitHeaders,
  resolveBaseUrl,
} from '../src/services/providers/openaiCompatible.js';

const MESSAGES = [{ role: 'user', text: 'Halo' }];

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function streamResponse(events) {
  const body = [...events, '[DONE]'].map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const okBody = (content = 'jawaban') => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

function makeProvider({ keys = ['k1', 'k2'], fetchImpl, config = {} }) {
  const keyPool = new KeyPoolManager(keys);
  const calls = [];
  const provider = createOpenAIProvider({
    keyPool,
    getConfig: () => ({
      llmProvider: 'groq',
      llmModel: 'llama-uji',
      llmBaseUrl: '',
      llmTimeoutMs: 5000,
      llmAttemptTimeoutMs: 200,
      llmMaxAttempts: 4,
      llmMaxOutputTokens: 100,
      llmModelChoices: [{ value: 'llama-uji', label: 'Llama uji' }],
      ...config,
    }),
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return fetchImpl(url, init, calls.length);
    },
    sleep: async () => {},
  });
  return { provider, keyPool, calls };
}

test('OpenAI-compatible - sukses dan memakai base URL Groq otomatis', async () => {
  const { provider, calls } = makeProvider({ fetchImpl: () => jsonResponse(okBody('halo')) });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'halo');
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer k1');
  assert.equal(calls[0].body.model, 'llama-uji');
});

test('OpenAI-compatible - streaming mengirim delta dan mengembalikan teks lengkap', async () => {
  const { provider, calls } = makeProvider({
    fetchImpl: () => streamResponse([
      { choices: [{ delta: { content: 'halo ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'dunia' }, finish_reason: 'stop' }] },
    ]),
  });
  const chunks = [];
  const result = await provider({ system: 's', messages: MESSAGES, onText: (chunk) => chunks.push(chunk) });

  assert.equal(calls[0].body.stream, true);
  assert.deepEqual(chunks, ['halo ', 'dunia']);
  assert.equal(result.text, 'halo dunia');
  assert.equal(result.finishReason, 'stop');
});

test('OpenAI-compatible - tidak mengulang streaming setelah sebagian teks dikirim', async () => {
  const encoder = new TextEncoder();
  const { provider, calls } = makeProvider({
    keys: ['k1'],
    fetchImpl: () => {
      let chunkSent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (chunkSent) {
            controller.error(new TypeError('fetch failed'));
          } else {
            chunkSent = true;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'sebagian' } }] })}\n\n`));
          }
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const chunks = [];

  await assert.rejects(
    provider({ system: 's', messages: MESSAGES, onText: (chunk) => chunks.push(chunk) }),
    (err) => err.kind === LlmErrorKind.NETWORK
  );
  assert.deepEqual(chunks, ['sebagian']);
  assert.equal(calls.length, 1);
});

test('OpenAI-compatible - 429 → key diistirahatkan dan KEY LAIN dipakai (failover sungguhan)', async () => {
  const { provider, keyPool, calls } = makeProvider({
    fetchImpl: (_url, init) =>
      init.headers.Authorization === 'Bearer k1'
        ? jsonResponse({ error: { message: 'rate limit' } }, { status: 429, headers: { 'retry-after': '30' } })
        : jsonResponse(okBody('dari key 2')),
  });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'dari key 2');
  assert.equal(result.keyUsedIndex, 2);
  assert.equal(calls.length, 2);
  assert.equal(keyPool.getStatus('llama-uji').readyKeys, 1);
});

test('OpenAI-compatible - model alternatif dicoba pada key yang sama sebelum rotasi key', async () => {
  const { provider, calls } = makeProvider({
    config: { llmModelChoices: [{ value: 'llama-uji' }, { value: 'llama-cadangan' }] },
    fetchImpl: (_url, init) =>
      init.headers.Authorization === 'Bearer k1' && JSON.parse(init.body).model === 'llama-uji'
        ? jsonResponse({ error: { message: 'rate limit' } }, { status: 429 })
        : jsonResponse(okBody('dari model cadangan')),
  });

  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'dari model cadangan');
  assert.equal(result.modelUsed, 'llama-cadangan');
  assert.deepEqual(calls.map((call) => [call.headers.Authorization, call.body.model]), [
    ['Bearer k1', 'llama-uji'],
    ['Bearer k1', 'llama-cadangan'],
  ]);
});

test('OpenAI-compatible - key berikutnya dipakai setelah semua model pada key awal habis', async () => {
  const { provider, calls } = makeProvider({
    config: { llmModelChoices: [{ value: 'llama-uji' }, { value: 'llama-cadangan' }] },
    fetchImpl: (_url, init) =>
      init.headers.Authorization === 'Bearer k1'
        ? jsonResponse({ error: { message: 'rate limit' } }, { status: 429 })
        : jsonResponse(okBody('dari key kedua')),
  });

  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'dari key kedua');
  assert.deepEqual(calls.map((call) => [call.headers.Authorization, call.body.model]), [
    ['Bearer k1', 'llama-uji'],
    ['Bearer k1', 'llama-cadangan'],
    ['Bearer k2', 'llama-uji'],
  ]);
});

test('OpenAI-compatible - 401 → key diistirahatkan dan key lain dicoba', async () => {
  const { provider } = makeProvider({
    fetchImpl: (_url, init) =>
      init.headers.Authorization === 'Bearer k1' ? jsonResponse({}, { status: 401 }) : jsonResponse(okBody()),
  });
  assert.equal((await provider({ system: 's', messages: MESSAGES })).keyUsedIndex, 2);
});

test('OpenAI-compatible - body yang macet tidak lagi menahan permintaan selamanya', async () => {
  const stalled = () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: () => new Promise(() => {}),
    text: () => new Promise(() => {}),
  });
  const { provider } = makeProvider({ keys: ['k1'], fetchImpl: stalled, config: { llmAttemptTimeoutMs: 50 } });

  const startedAt = Date.now();
  await assert.rejects(provider({ system: 's', messages: MESSAGES }), (err) => err.kind === LlmErrorKind.TIMEOUT);
  assert.ok(Date.now() - startedAt < 2000);
});

test('OpenAI-compatible - 500 dicoba ulang sekali, pesan galat tidak membawa seluruh body', async () => {
  const longBody = 'X'.repeat(5000);
  const { provider, calls } = makeProvider({
    keys: ['k1'],
    fetchImpl: () => new Response(longBody, { status: 500 }),
  });

  await assert.rejects(provider({ system: 's', messages: MESSAGES }), (err) => {
    assert.equal(err.kind, LlmErrorKind.UNAVAILABLE);
    assert.ok(err.message.length < 400);
    return true;
  });
  assert.equal(calls.length, 2);
});

test('OpenAI-compatible - 404 beralih ke key berikutnya setelah model pada key pertama habis', async () => {
  const { provider, calls } = makeProvider({ fetchImpl: () => jsonResponse({ error: 'x' }, { status: 404 }) });
  await assert.rejects(provider({ system: 's', messages: MESSAGES }), (err) => err.kind === LlmErrorKind.NOT_FOUND);
  assert.deepEqual(calls.map((call) => call.headers.Authorization), ['Bearer k1', 'Bearer k2']);
});

test('parseOpenAIResponse - content berupa array, content_filter, panjang, dan error di body 200', () => {
  assert.equal(parseOpenAIResponse({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }).text, 'ab');
  assert.equal(parseOpenAIResponse({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }).blocked, true);
  assert.equal(parseOpenAIResponse({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }).truncated, true);
  assert.throws(() => parseOpenAIResponse({ error: { message: 'kuota habis', code: 429 } }), /kuota habis/);
});

test('OpenAI-compatible - function call non-streaming dikirim dengan skema JSON yang valid dan diparsing', async () => {
  const tool = { name: 'cari_gambar', description: 'cari', parameters: { type: 'OBJECT', properties: { query: { type: 'STRING' } } } };
  const { provider, calls } = makeProvider({
    fetchImpl: () => jsonResponse({
      choices: [{
        message: {
          content: 'Saya carikan.',
          tool_calls: [{
            type: 'function',
            function: { name: 'cari_gambar', arguments: '{"query":"kucing","jumlah":1}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }),
  });
  const result = await provider({ system: 's', messages: MESSAGES, tools: [tool], onText: () => {} });

  assert.deepEqual(calls[0].body.tools, [{
    type: 'function',
    function: { ...tool, parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  }]);
  assert.equal(calls[0].body.stream, undefined);
  assert.deepEqual(result.functionCalls, [{ name: 'cari_gambar', args: { query: 'kucing', jumlah: 1 } }]);
});

test('buildOpenAIMessages & resolveBaseUrl', () => {
  const messages = buildOpenAIMessages('sistem', [
    { role: 'user', text: 'lihat', images: [{ mediaType: 'image/png', base64: 'QUJD' }] },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: '   ' },
  ]);
  assert.equal(messages.length, 3);
  assert.equal(messages[1].content[0].image_url.url, 'data:image/png;base64,QUJD');

  assert.equal(resolveBaseUrl({ llmProvider: 'openrouter', llmBaseUrl: '' }), 'https://openrouter.ai/api/v1');
  assert.equal(resolveBaseUrl({ llmProvider: 'openai', llmBaseUrl: 'http://localhost:11434/v1/' }), 'http://localhost:11434/v1');
  assert.equal(resolveBaseUrl({ llmProvider: 'openai', llmBaseUrl: '' }), 'https://api.openai.com/v1');
});

test('OpenAI-compatible - memparsing header x-ratelimit, mengirim ke onUsage, dan memakai reset-tokens saat 429', async () => {
  const usageEvents = [];
  const keyPool = new KeyPoolManager(['k1']);
  let count = 0;
  const provider = createOpenAIProvider({
    keyPool,
    getConfig: () => ({
      llmProvider: 'groq',
      llmModel: 'qwen/qwen3.8-27b',
      llmBaseUrl: '',
      llmTimeoutMs: 5000,
      llmAttemptTimeoutMs: 500,
      llmMaxAttempts: 4,
      llmMaxOutputTokens: 200,
      llmModelChoices: [{ value: 'qwen/qwen3.8-27b' }],
    }),
    fetchImpl: async () => {
      count++;
      if (count === 1) {
        return jsonResponse(
          { error: { message: 'Rate limit reached' } },
          {
            status: 429,
            headers: {
              'x-ratelimit-limit-requests': '1000',
              'x-ratelimit-limit-tokens': '8000',
              'x-ratelimit-remaining-requests': '990',
              'x-ratelimit-remaining-tokens': '0',
              'x-ratelimit-reset-tokens': '500ms',
            },
          }
        );
      }
      return jsonResponse(okBody('pulih'), {
        headers: {
          'x-ratelimit-limit-requests': '1000',
          'x-ratelimit-limit-tokens': '8000',
          'x-ratelimit-remaining-requests': '989',
          'x-ratelimit-remaining-tokens': '7900',
          'x-ratelimit-reset-tokens': '250ms',
        },
      });
    },
    onUsage: async (event) => usageEvents.push(event),
    sleep: async () => {},
  });

  const parsedHeaders = parseRateLimitHeaders(new Headers({
    'x-ratelimit-limit-requests': '1000',
    'x-ratelimit-limit-tokens': '8000',
    'x-ratelimit-remaining-tokens': '7500',
    'x-ratelimit-reset-tokens': '1.5s',
  }));
  assert.equal(parsedHeaders.limitTokens, 8000);
  assert.equal(parsedHeaders.resetTokensMs, 1500);

  await assert.rejects(provider({ system: 's', messages: MESSAGES }), (err) => {
    assert.equal(err.kind, LlmErrorKind.RATE_LIMIT);
    assert.equal(err.retryAfterMs, 500);
    return true;
  });
  assert.equal(usageEvents[0].rateLimit.limitTokens, 8000);
  assert.equal(usageEvents[0].retryAfterMs, 500);
});

test('OpenAI-compatible - Groq vision tidak fallback ke model teks saja & gpt-oss memakai reasoning_effort low pada max_tokens kecil', async () => {
  const { provider, calls } = makeProvider({
    keys: ['k1'],
    config: {
      llmProvider: 'groq',
      llmModel: 'qwen/qwen3.8-27b',
      llmVisionModel: 'qwen/qwen3.8-27b',
      llmModelChoices: [
        { value: 'qwen/qwen3.8-27b' },
        { value: 'openai/gpt-oss-120b' },
      ],
    },
    fetchImpl: () => jsonResponse({ error: { message: 'rate limit' } }, { status: 429 }),
  });

  await assert.rejects(
    provider({
      system: 's',
      messages: [{ role: 'user', text: 'cek gambar', images: [{ mediaType: 'image/png', base64: 'QUJD' }] }],
    }),
    (err) => err.kind === LlmErrorKind.RATE_LIMIT
  );
  assert.deepEqual(calls.map((c) => c.body.model), ['qwen/qwen3.8-27b']);

  const { provider: reasoningProvider, calls: reasoningCalls } = makeProvider({
    keys: ['k1'],
    config: {
      llmProvider: 'groq',
      llmModel: 'openai/gpt-oss-20b',
      llmModelChoices: [{ value: 'openai/gpt-oss-20b' }],
    },
    fetchImpl: () => jsonResponse(okBody('siap')),
  });
  await reasoningProvider({ system: 's', messages: MESSAGES, maxOutputTokens: 128 });
  assert.equal(reasoningCalls[0].body.reasoning_effort, 'low');
});
