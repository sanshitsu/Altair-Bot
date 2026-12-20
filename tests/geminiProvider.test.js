import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmErrorKind } from '../src/errors.js';
import { KeyPoolManager } from '../src/services/keyPool.js';
import {
  buildGeminiContents,
  createGeminiProvider,
  normalizeContents,
  parseGeminiResponse,
} from '../src/services/providers/gemini.js';

const MESSAGES = [{ role: 'user', text: 'Halo Altair' }];

function makeProvider({ keys = ['k1', 'k2'], handler, streamHandler, config = {} }) {
  const keyPool = new KeyPoolManager(keys);
  const calls = [];
  const provider = createGeminiProvider({
    keyPool,
    getConfig: () => ({
      llmModel: 'model-utama',
      llmTimeoutMs: 5000,
      llmAttemptTimeoutMs: 1000,
      llmMaxAttempts: 8,
      llmMaxOutputTokens: 100,
      ...config,
    }),
    clientFactory: (apiKey) => {
      const models = {
        generateContent: async (opts) => {
          calls.push({ apiKey, model: opts.model, config: opts.config });
          return handler({ apiKey, ...opts }, calls.length);
        },
      };
      if (streamHandler) {
        models.generateContentStream = async (opts) => {
          calls.push({ apiKey, model: opts.model, config: opts.config });
          return streamHandler({ apiKey, ...opts }, calls.length);
        };
      }
      return { models };
    },
    sleep: async () => {},
  });
  return { provider, keyPool, calls };
}

const ok = (text = 'jawaban') => ({ text, candidates: [{ finishReason: 'STOP' }] });
const fail = (status, message = 'galat') => Object.assign(new Error(message), { status });

test('Gemini - sukses pada percobaan pertama', async () => {
  const { provider, calls } = makeProvider({ handler: () => ok('halo!') });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'halo!');
  assert.equal(result.modelUsed, 'model-utama');
  assert.equal(result.keyUsedIndex, 1);
  assert.equal(calls.length, 1);
});

test('Gemini 4 - mengatur thinking medium tanpa parameter sampling yang tidak didukung', async () => {
  const { provider, calls } = makeProvider({
    config: { llmModel: 'gemini-4-flash' },
    handler: () => ok(),
  });

  await provider({ system: 's', messages: MESSAGES });

  assert.equal(calls[0].model, 'gemini-4-flash');
  assert.equal(calls[0].config.thinkingConfig.thinkingLevel, 'medium');
  assert.equal(Object.hasOwn(calls[0].config, 'temperature'), false);
});

test('Gemini 3 - tidak mengirim parameter sampling yang sudah tidak didukung', async () => {
  for (const model of ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash']) {
    const { provider, calls } = makeProvider({
      config: { llmModel: model },
      handler: () => ok(),
    });

    await provider({ system: 's', messages: MESSAGES });

    assert.equal(calls[0].config.temperature, undefined, `${model} tidak menerima temperature`);
    assert.equal(calls[0].config.topP, undefined, `${model} tidak menerima topP`);
    assert.equal(calls[0].config.topK, undefined, `${model} tidak menerima topK`);
    assert.equal(calls[0].config.thinkingConfig, undefined, `${model} memakai thinking default`);
  }
});

test('Gemini 2 - mempertahankan temperature untuk model yang kompatibel', async () => {
  const { provider, calls } = makeProvider({
    config: { llmModel: 'gemini-2.5-flash' },
    handler: () => ok(),
  });

  await provider({ system: 's', messages: MESSAGES });

  assert.equal(calls[0].config.temperature, 0.2);
  assert.equal(calls[0].config.thinkingConfig, undefined);
});

test('Gemini - streaming mengirim delta dan mengembalikan teks lengkap', async () => {
  const { provider } = makeProvider({
    streamHandler: async function* () {
      yield { text: 'halo ' };
      yield { text: 'dunia', candidates: [{ finishReason: 'STOP' }] };
    },
  });
  const chunks = [];
  const result = await provider({ system: 's', messages: MESSAGES, onText: (chunk) => chunks.push(chunk) });

  assert.deepEqual(chunks, ['halo ', 'dunia']);
  assert.equal(result.text, 'halo dunia');
  assert.equal(result.finishReason, 'STOP');
});

test('Gemini - tidak mengulang permintaan streaming setelah sebagian teks dikirim', async () => {
  const { provider, calls } = makeProvider({
    streamHandler: async function* () {
      yield { text: 'sebagian' };
      throw fail(503, 'stream terputus');
    },
  });
  const chunks = [];

  await assert.rejects(
    provider({ system: 's', messages: MESSAGES, onText: (chunk) => chunks.push(chunk) }),
    (err) => err.kind === LlmErrorKind.UNAVAILABLE
  );
  assert.deepEqual(chunks, ['sebagian']);
  assert.equal(calls.length, 1, 'tidak boleh menggabungkan jawaban dari percobaan ulang');
});

test('Gemini - model cadangan dicoba pada key yang sama sebelum rotasi API key', async () => {
  const { provider, keyPool, calls } = makeProvider({
    handler: ({ model }) => {
      if (model === 'model-utama') throw fail(429, 'RESOURCE_EXHAUSTED');
      return ok('dari model cadangan');
    },
  });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.keyUsedIndex, 1);
  assert.equal(result.modelUsed, 'gemini-3.5-flash-lite');
  assert.deepEqual(calls.map((c) => [c.apiKey, c.model]), [
    ['k1', 'model-utama'],
    ['k1', 'gemini-3.5-flash-lite'],
  ]);
  assert.equal(keyPool.getStatus('model-utama').readyKeys, 1);
  assert.equal(keyPool.getStatus('model-lain').readyKeys, 2);
});

test('Gemini - API key berikutnya dipakai setelah semua model pada key awal habis', async () => {
  const { provider, calls } = makeProvider({
    config: { llmModel: 'gemini-3.6-flash' },
    handler: ({ apiKey }) => {
      if (apiKey === 'k1') throw fail(429, 'RESOURCE_EXHAUSTED');
      return ok('dari key kedua');
    },
  });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'dari key kedua');
  assert.equal(result.keyUsedIndex, 2);
  assert.deepEqual(calls.map((c) => [c.apiKey, c.model]), [
    ['k1', 'gemini-3.6-flash'],
    ['k1', 'gemini-3.5-flash-lite'],
    ['k1', 'gemini-3.8-flash'],
    ['k2', 'gemini-3.6-flash'],
  ]);
});

test('Gemini - mencoba seluruh kombinasi model dan API key sebelum gagal', async () => {
  const keys = ['k1', 'k2', 'k3', 'k4'];
  const { provider, calls } = makeProvider({
    keys,
    config: { llmModel: 'gemini-3.5-flash-lite', llmMaxAttempts: 12 },
    handler: () => { throw fail(404, 'model tidak tersedia untuk key ini'); },
  });

  await assert.rejects(provider({ system: 's', messages: MESSAGES }));

  assert.equal(calls.length, 12);
  assert.deepEqual(
    [...new Set(calls.map((call) => call.apiKey))],
    keys,
    'semua API key dikunjungi sebelum permintaan dinyatakan gagal'
  );
  assert.deepEqual(
    calls.map((call) => call.model),
    Array.from({ length: 4 }, () => ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash']).flat()
  );
});

test('Gemini - key ditolak (403) → key diistirahatkan global dan key lain dipakai', async () => {
  const { provider, keyPool } = makeProvider({
    handler: ({ apiKey }) => {
      if (apiKey === 'k1') throw fail(403, 'PERMISSION_DENIED');
      return ok();
    },
  });
  await provider({ system: 's', messages: MESSAGES });

  assert.equal(keyPool.hasReadyKey('model-apa-saja'), true);
  assert.equal(keyPool.getStatus().readyKeys, 1);
});

test('Gemini - gangguan sesaat (503) dicoba ulang sekali pada model yang sama', async () => {
  const { provider, calls } = makeProvider({
    keys: ['k1'],
    handler: (_opts, n) => {
      if (n === 1) throw fail(503, 'overloaded');
      return ok('pulih');
    },
  });
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'pulih');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, calls[1].model);
});

test('Gemini - model cadangan dicoba bila model utama menolak permintaan', async () => {
  const { provider, calls } = makeProvider({
    keys: ['k1'],
    handler: ({ model }) => {
      if (model === 'model-utama') throw fail(400, 'INVALID_ARGUMENT: model tidak mendukung permintaan');
      return ok('dari fallback');
    },
  });

  const result = await provider({ system: 's', messages: MESSAGES });
  assert.equal(result.text, 'dari fallback');
  assert.equal(result.modelUsed, 'gemini-3.5-flash-lite');
  assert.deepEqual(calls.map((call) => call.model), ['model-utama', 'gemini-3.5-flash-lite']);
});

test('Gemini - timeout nyata: AbortSignal diteruskan ke SDK dan Altair pindah ke percobaan berikutnya', async () => {
  const signals = [];
  const { provider } = makeProvider({
    config: { llmAttemptTimeoutMs: 60 },
    handler: (opts, n) => {
      signals.push(opts.config.abortSignal);
      if (n === 1) return new Promise(() => {}); // macet selamanya
      return ok('setelah timeout');
    },
  });

  const startedAt = Date.now();
  const result = await provider({ system: 's', messages: MESSAGES });

  assert.equal(result.text, 'setelah timeout');
  assert.ok(Date.now() - startedAt < 1500, 'tidak boleh menunggu tanpa batas');
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0].aborted, true);
});

test('Gemini - seluruh key dalam cooldown → gagal cepat (rate_limit) tanpa memanggil API', async () => {
  const { provider, keyPool, calls } = makeProvider({ handler: () => ok() });
  keyPool.markCooldown('k1', 60000);
  keyPool.markCooldown('k2', 60000);

  await assert.rejects(provider({ system: 's', messages: MESSAGES }), (err) => err.kind === LlmErrorKind.RATE_LIMIT);
  assert.equal(calls.length, 0);
});

test('Gemini - respons diblokir filter keselamatan ditandai blocked', async () => {
  const { provider } = makeProvider({
    handler: () => ({ text: '', candidates: [], promptFeedback: { blockReason: 'SAFETY' } }),
  });
  const result = await provider({ system: 's', messages: MESSAGES });
  assert.equal(result.blocked, true);
  assert.equal(result.text, '');
});

test('Gemini - jawaban terpotong (MAX_TOKENS) ditandai truncated', async () => {
  const { provider } = makeProvider({
    handler: () => ({ text: 'sebagian...', candidates: [{ finishReason: 'MAX_TOKENS' }] }),
  });

  test('Gemini - mengirim deklarasi function calling dan mengembalikan functionCall model', async () => {
    const tool = { name: 'cari_gambar', description: 'cari', parameters: { type: 'OBJECT', properties: {} } };
    const { provider, calls } = makeProvider({
      handler: () => ({
        text: 'Saya carikan.',
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ text: 'Saya carikan.' }, { functionCall: { name: 'cari_gambar', args: { query: 'kucing', jumlah: 1 } } }] },
        }],
      }),
    });
    const result = await provider({ system: 's', messages: MESSAGES, tools: [tool] });

    assert.deepEqual(calls[0].config.tools, [{ functionDeclarations: [tool] }]);
    assert.deepEqual(result.functionCalls, [{ name: 'cari_gambar', args: { query: 'kucing', jumlah: 1 } }]);
  });
  assert.equal((await provider({ system: 's', messages: MESSAGES })).truncated, true);
});

test('Gemini - tanpa konten valid → empty_input', async () => {
  const { provider, calls } = makeProvider({ handler: () => ok() });
  await assert.rejects(provider({ system: 's', messages: [{ role: 'user', text: '   ' }] }), (err) => err.kind === LlmErrorKind.EMPTY_INPUT);
  assert.equal(calls.length, 0);
});

test('Gemini - allowFallback=false hanya mencoba model yang diminta', async () => {
  const { provider, calls } = makeProvider({ handler: () => { throw fail(404, 'model tidak ada'); } });
  await assert.rejects(provider({ system: 's', messages: MESSAGES, model: 'model-uji', allowFallback: false }));
  assert.ok(calls.every((c) => c.model === 'model-uji'));
});

test('normalizeContents/buildGeminiContents - rapi: mulai dari user, berselang, diakhiri user', () => {
  const normalized = normalizeContents([
    { role: 'model', parts: [{ text: 'lama' }] },
    { role: 'user', parts: [{ text: 'a' }] },
    { role: 'user', parts: [{ text: 'b' }] },
    { role: 'model', parts: [{ text: 'c' }] },
  ]);
  assert.deepEqual(normalized.map((c) => c.role), ['user']);
  assert.equal(normalized[0].parts.length, 2);

  const contents = buildGeminiContents([{ role: 'user', text: 'lihat', images: [{ mediaType: 'image/png', base64: 'QUJD' }] }]);
  assert.equal(contents[0].parts[0].inlineData.mimeType, 'image/png');
  assert.equal(contents[0].parts[1].text, 'lihat');
});

test('parseGeminiResponse - ekstrak penggunaan token', () => {
  const parsed = parseGeminiResponse({
    text: 'ok',
    candidates: [{ finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 18 },
  });
  assert.deepEqual(parsed.usage, { promptTokens: 10, completionTokens: 5, thoughtsTokens: 3, totalTokens: 18 });
});


test('Gemini - mengkloning deklarasi tool yang dibekukan (Object.freeze) agar mutasi SDK tidak melempar TypeError', async () => {
  const frozenTool = Object.freeze({
    name: 'cari_gambar',
    description: 'cari',
    parameters: Object.freeze({ type: 'OBJECT', properties: Object.freeze({}) }),
  });
  const { provider } = makeProvider({
    handler: (request) => {
      // Simulasi perilaku @google/genai yang memutasi parameters pada functionDeclarations
      request.config.tools[0].functionDeclarations[0].parameters = { type: 'object', properties: {} };
      return ok('aman');
    },
  });
  const result = await provider({ system: 's', messages: MESSAGES, tools: [frozenTool] });
  assert.equal(result.text, 'aman');
  assert.equal(frozenTool.parameters.type, 'OBJECT');
});
