import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmError, LlmErrorKind } from '../src/errors.js';
import { KeyPoolManager } from '../src/services/keyPool.js';
import { buildGeminiContents, createGeminiProvider } from '../src/services/providers/gemini.js';
import { buildOpenAIMessages } from '../src/services/providers/openaiCompatible.js';

const ok = (text = 'jawaban') => ({ text, candidates: [{ finishReason: 'STOP' }] });
const fail = (status, message = 'galat') => Object.assign(new Error(message), { status });

function makeProvider({ keys = ['k1', 'k2'], handler = () => ok(), files = {} } = {}) {
  const keyPool = new KeyPoolManager(keys);
  const calls = [];
  const fileCalls = { upload: [], get: [], delete: [] };
  const provider = createGeminiProvider({
    keyPool,
    getConfig: () => ({ llmModel: 'model-utama', llmTimeoutMs: 5000, llmAttemptTimeoutMs: 1000, llmMaxAttempts: 8, llmMaxOutputTokens: 100 }),
    clientFactory: (apiKey) => ({
      models: {
        generateContent: async (opts) => {
          calls.push({ apiKey, model: opts.model, contents: opts.contents });
          return handler({ apiKey, ...opts });
        },
      },
      files: {
        upload: async (opts) => {
          fileCalls.upload.push({ apiKey, ...opts });
          return files.upload ? files.upload(opts) : { name: 'files/abc', uri: 'https://files/abc', mimeType: opts.config.mimeType, state: 'ACTIVE' };
        },
        get: async (opts) => {
          fileCalls.get.push({ apiKey, ...opts });
          return files.get(opts, fileCalls.get.length);
        },
        delete: async (opts) => {
          fileCalls.delete.push({ apiKey, ...opts });
          if (files.deleteError) throw files.deleteError;
        },
      },
    }),
    sleep: async () => {},
  });
  return { provider, keyPool, calls, fileCalls };
}

const VIDEO_MESSAGE = (key) => [{ role: 'user', text: 'QC video ini', files: [{ fileUri: 'https://files/abc', mimeType: 'video/mp4', key }] }];

test('Gemini Files - buildGeminiContents menyertakan fileData (video terunggah) sebelum teks', () => {
  const contents = buildGeminiContents([
    {
      role: 'user',
      text: 'QC ini',
      images: [{ mediaType: 'image/png', base64: 'AAAA' }],
      files: [{ fileUri: 'https://files/abc', mimeType: 'video/mp4', key: 'k1' }],
    },
  ]);
  assert.deepEqual(contents[0].parts, [
    { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
    { fileData: { fileUri: 'https://files/abc', mimeType: 'video/mp4' } },
    { text: 'QC ini' },
  ]);
});

test('Gemini Files - permintaan dengan video terunggah hanya memakai key pengunggahnya (bukan rotasi)', async () => {
  const { provider, calls } = makeProvider();
  const result = await provider({ system: 's', messages: VIDEO_MESSAGE('k2') });
  assert.equal(result.text, 'jawaban');
  assert.deepEqual(calls.map((c) => c.apiKey), ['k2']);
  assert.ok(calls[0].contents[0].parts.some((p) => p.fileData?.fileUri === 'https://files/abc'));
});

test('Gemini Files - key pengunggah terkena limit: tidak berpindah ke key lain (berkas tidak valid di sana)', async () => {
  const { provider, calls } = makeProvider({
    handler: ({ apiKey }) => {
      throw fail(429, 'RESOURCE_EXHAUSTED');
    },
  });
  await assert.rejects(provider({ system: 's', messages: VIDEO_MESSAGE('k2'), allowFallback: false }), (err) => err instanceof LlmError);
  assert.ok(calls.length >= 1);
  assert.ok(calls.every((c) => c.apiKey === 'k2'), 'tidak pernah memakai key lain');
});

test('Gemini Files - berkas dari beberapa key sekaligus ditolak sebagai permintaan tak valid', async () => {
  const { provider, calls } = makeProvider();
  const messages = [{ role: 'user', text: 'x', files: [{ fileUri: 'a', mimeType: 'video/mp4', key: 'k1' }, { fileUri: 'b', mimeType: 'video/mp4', key: 'k2' }] }];
  await assert.rejects(provider({ system: 's', messages }), (err) => err.kind === LlmErrorKind.BAD_REQUEST);
  assert.equal(calls.length, 0);
});

test('Gemini Files - tanpa berkas terunggah, model dicoba sebelum rotasi key normal', async () => {
  const { provider, calls } = makeProvider({
    handler: ({ apiKey }) => {
      if (apiKey === 'k1') throw fail(429, 'RESOURCE_EXHAUSTED');
      return ok();
    },
  });
  await provider({ system: 's', messages: [{ role: 'user', text: 'halo' }] });
  assert.deepEqual(calls.map((c) => [c.apiKey, c.model]), [
    ['k1', 'model-utama'],
    ['k1', 'gemini-3.5-flash-lite'],
    ['k1', 'gemini-3.6-flash'],
    ['k1', 'gemini-3.8-flash'],
    ['k2', 'model-utama'],
  ]);
});

test('Gemini Files - uploadFile menunggu status ACTIVE (polling) dan mengembalikan uri, nama, dan key', async () => {
  const states = ['PROCESSING', 'PROCESSING', 'ACTIVE'];
  const { provider, fileCalls } = makeProvider({
    files: {
      upload: (opts) => ({ name: 'files/vid1', uri: 'https://files/vid1', mimeType: opts.config.mimeType, state: 'PROCESSING' }),
      get: (_opts, n) => ({ name: 'files/vid1', uri: 'https://files/vid1', mimeType: 'video/mp4', state: states[n - 1] }),
    },
  });
  const file = await provider.uploadFile({ path: '/tmp/klip.mp4', mimeType: 'video/mp4', displayName: 'klip.mp4', timeoutMs: 5000 });

  assert.deepEqual(file, { fileUri: 'https://files/vid1', mimeType: 'video/mp4', name: 'files/vid1', key: 'k1' });
  assert.equal(fileCalls.upload[0].file, '/tmp/klip.mp4');
  assert.equal(fileCalls.upload[0].config.displayName, 'klip.mp4');
  assert.ok(fileCalls.upload[0].config.abortSignal instanceof AbortSignal);
  assert.equal(fileCalls.get.length, 3);
  assert.deepEqual(fileCalls.get.map((c) => c.name), ['files/vid1', 'files/vid1', 'files/vid1']);
});

test('Gemini Files - uploadFile: status FAILED → galat; pemrosesan terlalu lama → timeout; galat SDK diklasifikasi', async () => {
  const failed = makeProvider({ files: { upload: () => ({ name: 'files/x', uri: 'u', state: 'FAILED' }) } });
  await assert.rejects(failed.provider.uploadFile({ path: '/x.mp4', mimeType: 'video/mp4' }), (e) => e.kind === LlmErrorKind.BAD_REQUEST);

  const slow = makeProvider({
    files: {
      upload: () => ({ name: 'files/x', uri: 'u', state: 'PROCESSING' }),
      get: () => ({ name: 'files/x', uri: 'u', state: 'PROCESSING' }),
    },
  });
  await assert.rejects(slow.provider.uploadFile({ path: '/x.mp4', mimeType: 'video/mp4', timeoutMs: 40 }), (e) => e.kind === LlmErrorKind.TIMEOUT);

  const denied = makeProvider({
    files: {
      upload: () => {
        throw fail(403, 'API key ditolak');
      },
    },
  });
  await assert.rejects(denied.provider.uploadFile({ path: '/x.mp4', mimeType: 'video/mp4' }), (e) => e.kind === LlmErrorKind.AUTH);
});

test('Gemini Files - deleteFile memanggil API dengan key pengunggah dan tidak pernah melempar galat', async () => {
  const good = makeProvider();
  await good.provider.deleteFile({ name: 'files/abc', key: 'k2' });
  assert.deepEqual(good.fileCalls.delete, [{ apiKey: 'k2', name: 'files/abc' }]);

  const broken = makeProvider({ files: { deleteError: new Error('sudah terhapus') } });
  await assert.doesNotReject(broken.provider.deleteFile({ name: 'files/abc', key: 'k1' }));
});

test('Provider OpenAI-compatible - video dan berkas terunggah dilewati; hanya gambar yang dikirim', () => {
  const messages = buildOpenAIMessages('sistem', [
    {
      role: 'user',
      text: 'QC',
      images: [{ mediaType: 'image/png', base64: 'AAAA' }, { mediaType: 'video/mp4', base64: 'BBBB' }],
      files: [{ fileUri: 'u', mimeType: 'video/mp4' }],
    },
  ]);
  const content = messages.at(-1).content;
  assert.ok(Array.isArray(content));
  assert.equal(content.filter((p) => p.type === 'image_url').length, 1);
  assert.ok(content.some((p) => p.type === 'text' && p.text === 'QC'));
  assert.ok(!JSON.stringify(messages).includes('BBBB'));
});
