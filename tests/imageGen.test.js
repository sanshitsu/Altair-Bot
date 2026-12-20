import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { UserFacingError } from '../src/errors.js';
import { handleImageGenCommand, parseImageGenCommand } from '../src/commands/imageGen.js';
import { onMessageCreate } from '../src/events/messageCreate.js';
import { handleMention } from '../src/handlers/mention.js';
import {
  extractGeneratedImagePath,
  generateImageWithAntigravity,
} from '../src/services/antigravityBridge.js';
import {
  buildGeneratedFilename,
  detectAspectRatio,
  generateImage,
  normalizeImagePrompt,
  refineImagePromptWithGemini,
  resetGeminiImageCooldown,
} from '../src/services/imageGeneration.js';
import { createFakeMessage, makeGenerate } from './helpers/fakes.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64'
);

test('parseImageGenCommand - mengenali berbagai format command buatkan gambar', () => {
  assert.deepEqual(
    parseImageGenCommand('buatkan gambar kucing cyberpunk di malam hari'),
    { prompt: 'kucing cyberpunk di malam hari', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('buatkan gambar + kucing cyberpunk di malam hari'),
    { prompt: 'kucing cyberpunk di malam hari', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('buatkan gambar+naga biru'),
    { prompt: 'naga biru', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('buatkan saya gambar warung kopi malam'),
    { prompt: 'warung kopi malam', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('buatin gambar kucing pakai batik'),
    { prompt: 'kucing pakai batik', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('generate gambar kota futuristik'),
    { prompt: 'kota futuristik', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('BUATKAN GAMBAR: pemandangan gunung saat senja'),
    { prompt: 'pemandangan gunung saat senja', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('<@bot1>, buatkan gambar + ilustrasi kedai kopi', { botId: 'bot1', hasBotMention: true }),
    { prompt: 'ilustrasi kedai kopi', isMention: true }
  );
  assert.deepEqual(
    parseImageGenCommand('<@!bot1> tolong buatkan aku gambar robot futuristik', { botId: 'bot1', hasBotMention: true }),
    { prompt: 'robot futuristik', isMention: true }
  );
  assert.deepEqual(
    parseImageGenCommand('<@bot1> halo tolong bikin gambar karakter anime', { botId: 'bot1', hasBotMention: true }),
    { prompt: 'karakter anime', isMention: true }
  );
  assert.deepEqual(
    parseImageGenCommand('<@bot1> gambarin kucing lucu di luar angkasa', { botId: 'bot1', hasBotMention: true }),
    { prompt: 'kucing lucu di luar angkasa', isMention: true }
  );
  assert.deepEqual(
    parseImageGenCommand('buatkan gambar'),
    { prompt: '', isMention: false }
  );
  assert.deepEqual(
    parseImageGenCommand('buatkan gambar +'),
    { prompt: '', isMention: false }
  );
});

test('parseImageGenCommand - tidak salah menangkap pesan biasa atau command lain', () => {
  assert.equal(parseImageGenCommand('buatkan gambarnya yang lebih terang ya'), null);
  assert.equal(parseImageGenCommand('buatkan file index.html untuk landing page'), null);
  assert.equal(parseImageGenCommand('carikan gambar kucing lucu'), null);
  assert.equal(parseImageGenCommand('tolong buatkan gambar banner promo'), null);
  assert.equal(parseImageGenCommand('<@user2> buatkan gambar banner promo', { botId: 'bot1', hasBotMention: false }), null);
  assert.equal(parseImageGenCommand('halo altair apa kabar'), null);
});

test('imageGeneration - validasi prompt, rasio aspek, dan nama berkas', () => {
  assert.equal(normalizeImagePrompt('  kucing   cyberpunk  '), 'kucing cyberpunk');
  assert.throws(() => normalizeImagePrompt('   '), UserFacingError);
  assert.throws(() => normalizeImagePrompt('a'.repeat(1001)), UserFacingError);
  assert.throws(() => normalizeImagePrompt('buat gambar pornografi eksplisit'), UserFacingError);

  assert.deepEqual(detectAspectRatio('pemandangan kota neon 16:9'), {
    aspectRatio: '16:9',
    width: 1280,
    height: 720,
    openaiSize: '1536x1024',
  });
  assert.deepEqual(detectAspectRatio('wallpaper hp langit malam'), {
    aspectRatio: '9:16',
    width: 720,
    height: 1280,
    openaiSize: '1024x1536',
  });
  assert.deepEqual(detectAspectRatio('kucing tidur di sofa'), {
    aspectRatio: null,
    width: 1024,
    height: 1024,
    openaiSize: '1024x1024',
  });

  assert.equal(buildGeneratedFilename('Kucing Cyberpunk 2099!', 'image/png'), 'altair-kucing-cyberpunk-2099.png');
  assert.equal(buildGeneratedFilename('!!!', 'image/jpeg'), 'altair-generated.jpg');
});

test('refineImagePromptWithGemini - menerjemahkan maksud Indonesia + konteks reply + gambar referensi dengan akurat', async () => {
  let receivedCall = null;
  const refined = await refineImagePromptWithGemini('kucing oren pakai batik minum es teh gaya anime', {
    referencedText: 'Nuansa warung pinggir jalan malam hari yang hangat',
    referenceImages: [{ base64: TINY_PNG.toString('base64'), mediaType: 'image/png' }],
    generate: async (params) => {
      receivedCall = params;
      return {
        text: JSON.stringify({
          prompt: 'Anime illustration of a cute orange tabby cat wearing traditional brown batik shirt drinking iced tea at a warm Indonesian street stall at night',
          aspectRatio: '3:4',
          summary: 'Ilustrasi anime kucing oren berbaju batik sedang minum es teh di warung malam.',
        }),
      };
    },
  });

  assert.equal(refined.refined, true);
  assert.equal(refined.aspectRatio, '3:4');
  assert.match(refined.prompt, /orange tabby cat/);
  assert.match(refined.summary, /kucing oren berbaju batik/);
  assert.match(receivedCall.messages[0].text, /Nuansa warung pinggir jalan/);
  assert.equal(receivedCall.messages[0].images.length, 1);
});

test('refineImagePromptWithGemini - fallback aman ke prompt asli jika LLM gagal', async () => {
  const refined = await refineImagePromptWithGemini('naga biru di atas gunung', {
    generate: async () => { throw new Error('network error'); },
  });

  assert.equal(refined.refined, false);
  assert.equal(refined.prompt, 'naga biru di atas gunung');
});

test('generateImage - menyempurnakan prompt dengan Gemini lalu mengirim prompt akurat ke generator', async () => {
  resetGeminiImageCooldown();
  const fetchedUrls = [];

  const result = await generateImage('kucing pakai blangkon minum kopi di angkringan', {
    provider: 'pollinations',
    refineWithGemini: true,
    generateLlm: async () => ({
      text: JSON.stringify({
        prompt: 'Detailed illustration of an orange cat wearing a traditional Javanese blangkon hat drinking hot coffee at a cozy night angkringan stall',
        aspectRatio: '16:9',
        summary: 'Ilustrasi kucing berblangkon sedang minum kopi di angkringan malam.',
      }),
    }),
    fetchImpl: async (url) => {
      fetchedUrls.push(String(url));
      return new Response(TINY_PNG, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    },
    random: () => 0.5,
  });

  assert.equal(result.promptRefined, true);
  assert.equal(result.aspectRatio, '16:9');
  assert.equal(result.summary, 'Ilustrasi kucing berblangkon sedang minum kopi di angkringan malam.');
  assert.match(fetchedUrls[0], /Javanese%20blangkon/);
  assert.match(fetchedUrls[0], /width=1280&height=720/);
  assert.deepEqual(result.buffer, TINY_PNG);
});

test('generateImage - provider gemini menggunakan generateContent inlineData', async () => {
  resetGeminiImageCooldown();
  const requests = [];
  const clientFactory = () => ({
    models: {
      generateContent: async (req) => {
        requests.push(req);
        return {
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { text: 'Berikut gambarnya.' },
                  { inlineData: { mimeType: 'image/png', data: TINY_PNG.toString('base64') } },
                ],
              },
            },
          ],
        };
      },
    },
  });

  const result = await generateImage('kucing astronot di bulan 16:9', {
    provider: 'gemini',
    model: 'gemini-3.1-flash-image',
    apiKey: 'AIzaSyFakeGeminiKeyForTesting123456',
    refineWithGemini: false,
    clientFactory,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'gemini-3.1-flash-image');
  assert.deepEqual(requests[0].config.responseModalities, ['IMAGE', 'TEXT']);
  assert.deepEqual(requests[0].config.imageConfig, { aspectRatio: '16:9' });
  assert.equal(result.provider, 'gemini');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.filename, 'altair-kucing-astronot-di-bulan-16-9.png');
  assert.deepEqual(result.buffer, TINY_PNG);
});

test('generateImage - provider gemini mendukung model imagen via generateImages', async () => {
  resetGeminiImageCooldown();
  const requests = [];
  const clientFactory = () => ({
    models: {
      generateImages: async (req) => {
        requests.push(req);
        return {
          generatedImages: [
            { image: { imageBytes: TINY_PNG.toString('base64'), mimeType: 'image/png' } },
          ],
        };
      },
    },
  });

  const result = await generateImage('pedang kristal bersinar', {
    provider: 'gemini',
    model: 'imagen-4.0-generate-001',
    apiKey: 'AIzaSyFakeGeminiKeyForTesting123456',
    refineWithGemini: false,
    clientFactory,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'imagen-4.0-generate-001');
  assert.equal(requests[0].prompt, 'pedang kristal bersinar');
  assert.equal(result.provider, 'gemini');
  assert.deepEqual(result.buffer, TINY_PNG);
});

test('generateImage - mode auto menandai cooldown key 429 Gemini dan langsung fallback ke Pollinations', async () => {
  resetGeminiImageCooldown();
  let geminiCalls = 0;
  const fetchedUrls = [];
  const clientFactory = () => ({
    models: {
      generateContent: async () => {
        geminiCalls++;
        throw new Error('429 RESOURCE_EXHAUSTED: You exceeded your current quota');
      },
    },
  });

  const fetchImpl = async (url) => {
    fetchedUrls.push(String(url));
    return new Response(TINY_PNG, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  const opts = {
    provider: 'auto',
    apiKey: 'AIzaSyFakeGeminiKeyQuotaTest1234567',
    refineWithGemini: false,
    cfg: { llmProvider: 'gemini', llmApiKeys: [] },
    clientFactory,
    fetchImpl,
    random: () => 0.123456,
  };

  const first = await generateImage('kafe Jepang saat hujan 9:16', opts);
  assert.equal(first.provider, 'pollinations');
  assert.equal(geminiCalls, 1, 'langsung berhenti di 429 tanpa membuang percobaan ke model lain di key sama');
  assert.match(fetchedUrls[0], /width=720&height=1280/);

  // Panggilan kedua pada key yang sama langsung melewati Gemini selama cooldown aktif
  const second = await generateImage('langit berbintang', opts);
  assert.equal(second.provider, 'pollinations');
  assert.equal(geminiCalls, 1, 'key 429 tidak dicoba ulang selama masa cooldown');
  resetGeminiImageCooldown();
});

test('generateImage - Pollinations HTTP 402 FREE_LIMIT langsung memberi pesan jelas tanpa retry sia-sia', async () => {
  let fetchCalls = 0;
  await assert.rejects(
    generateImage('pemandangan pantai', {
      provider: 'pollinations',
      refineWithGemini: false,
      fetchImpl: async () => {
        fetchCalls++;
        return new Response(
          JSON.stringify({ error: { code: 'FREE_LIMIT', message: 'Free limit reached. Retry after 25s.' } }),
          { status: 402, headers: { 'content-type': 'application/json' } }
        );
      },
    }),
    (err) => err instanceof UserFacingError && /25s/.test(err.message)
  );
  assert.equal(fetchCalls, 1);
});

test('generateImage - mode auto tidak fallback jika Gemini memblokir demi keamanan', async () => {
  resetGeminiImageCooldown();
  let fetchCalled = false;
  const clientFactory = () => ({
    models: {
      generateContent: async () => ({
        candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [] } }],
      }),
    },
  });

  await assert.rejects(
    generateImage('adegan berbahaya terlarang', {
      provider: 'auto',
      apiKey: 'AIzaSyFakeGeminiKeySafety1234567890',
      refineWithGemini: false,
      cfg: { llmProvider: 'gemini', llmApiKeys: [] },
      clientFactory,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      },
    }),
    UserFacingError
  );
  assert.equal(fetchCalled, false);
});

test('generateImage - memperkecil gambar otomatis bila melebihi maxUploadBytes', async () => {
  const oversized = Buffer.alloc(5000, 1);
  const shrunkBuf = Buffer.from([1, 2, 3, 4]);
  let shrinkCalled = false;

  const result = await generateImage('poster neon kota', {
    provider: 'pollinations',
    refineWithGemini: false,
    maxUploadBytes: 1024,
    fetchImpl: async () => new Response(oversized, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }),
    shrinkImage: async (buf, { maxBytes }) => {
      shrinkCalled = true;
      assert.equal(buf.length, 5000);
      assert.equal(maxBytes, 1024);
      return { buffer: shrunkBuf, mediaType: 'image/jpeg', width: 512, height: 512 };
    },
  });

  assert.equal(shrinkCalled, true);
  assert.deepEqual(result.buffer, shrunkBuf);
  assert.equal(result.mimeType, 'image/jpeg');
  assert.match(result.filename, /\.jpg$/);
});

test('generateImage - provider openai mendukung b64_json', async () => {
  let sentBody = null;
  const result = await generateImage('gunung bersalju minimalis', {
    provider: 'openai',
    apiKey: 'sk-test-key',
    baseUrl: 'https://api.example.com/v1',
    refineWithGemini: false,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.example.com/v1/images/generations');
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(sentBody.prompt, 'gunung bersalju minimalis');
  assert.equal(result.provider, 'openai');
  assert.deepEqual(result.buffer, TINY_PNG);
});

test('messageCreate - command "buatkan gambar + konteks" membalas pesan awal dengan lampiran gambar dan ringkasan Gemini', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-img-1',
    userId: 'user-img-1',
    content: 'buatkan gambar + kucing cyberpunk di kota neon',
  });
  let mentionCalled = false;
  let capturedPrompt = null;

  await onMessageCreate(message, {
    handle: async () => { mentionCalled = true; },
    imageGenCommand: {
      generateImage: async (prompt) => {
        capturedPrompt = prompt;
        return {
          buffer: TINY_PNG,
          mimeType: 'image/png',
          extension: 'png',
          filename: 'altair-kucing-cyberpunk.png',
          prompt,
          summary: 'Ilustrasi kucing cyberpunk di tengah kota neon malam hari.',
          provider: 'pollinations',
          model: 'flux',
        };
      },
    },
  });

  assert.equal(mentionCalled, false);
  assert.equal(capturedPrompt, 'kucing cyberpunk di kota neon');
  const replyOp = ops.find((op) => op.op === 'reply');
  assert.ok(replyOp, 'harus membalas (reply) pesan command awal');
  assert.match(replyOp.payload.content, /Ilustrasi kucing cyberpunk/);
  assert.match(replyOp.payload.content, /kucing cyberpunk di kota neon/);
  assert.deepEqual(replyOp.payload.allowedMentions, { parse: [], repliedUser: true });
  assert.equal(replyOp.payload.files.length, 1);
  assert.ok(replyOp.payload.files[0] instanceof AttachmentBuilder);
  assert.equal(replyOp.payload.files[0].name, 'altair-kucing-cyberpunk.png');
});

test('messageCreate - mention "@Altair, buatkan gambar ..." dan konteks reply diteruskan ke generator', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-img-2',
    userId: 'user-img-2',
    content: '<@bot1>, buatkan gambar versi malam hari',
  });
  message.mentions = { has: (user) => user?.id === 'bot1' };
  message.reference = { messageId: 'ref-brief-1' };
  let capturedOpts = null;

  await onMessageCreate(message, {
    handle: async () => { throw new Error('tidak boleh masuk handleMention'); },
    imageGenCommand: {
      fetchReference: async () => ({
        id: 'ref-brief-1',
        content: 'Kedai kopi minimalis bergaya Jepang dengan lampu kuning hangat',
        attachments: new Map(),
      }),
      generateImage: async (prompt, opts) => {
        capturedOpts = { prompt, ...opts };
        return {
          buffer: TINY_PNG,
          mimeType: 'image/png',
          extension: 'png',
          filename: 'altair-versi-malam-hari.png',
          prompt,
          provider: 'gemini',
          model: 'gemini-3.1-flash-image',
        };
      },
    },
  });

  assert.equal(capturedOpts.prompt, 'versi malam hari');
  assert.match(capturedOpts.referencedText, /Kedai kopi minimalis/);
  const replyOp = ops.find((op) => op.op === 'reply');
  assert.ok(replyOp);
  assert.equal(replyOp.payload.files[0].name, 'altair-versi-malam-hari.png');
});

test('handleMention - function calling buat_gambar menghasilkan dan melampirkan gambar langsung ke reply', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-tool-img-1',
    userId: 'user-tool-img-1',
    channelId: 'ch-tool-img-1',
    content: '<@bot1> aku ingin kamu memvisualisasikan naga emas di atas candi',
  });
  const { generate, calls } = makeGenerate({
    text: 'Saya wujudkan ilustrasi naga emas di atas candi tersebut.',
    functionCalls: [
      {
        name: 'buat_gambar',
        args: {
          prompt: 'Epic golden dragon flying above Prambanan temple at sunset, cinematic fantasy art',
          konteks_asli: 'Naga emas terbang di atas candi saat matahari terbenam',
          rasio: '16:9',
        },
      },
    ],
  });
  let receivedGenArgs = null;

  await handleMention(message, 'aku ingin kamu memvisualisasikan naga emas di atas candi', {
    generate,
    generateImage: async (prompt, opts) => {
      receivedGenArgs = { prompt, ...opts };
      return {
        buffer: TINY_PNG,
        mimeType: 'image/png',
        extension: 'png',
        filename: 'altair-naga-emas.png',
        prompt,
        provider: 'pollinations',
        model: 'flux',
      };
    },
  });

  assert.ok(calls[0].tools.some((t) => t.name === 'buat_gambar'));
  assert.equal(receivedGenArgs.aspectRatio, '16:9');
  assert.equal(receivedGenArgs.refineWithGemini, false);
  const replyOp = ops.find((op) => op.op === 'reply');
  assert.ok(replyOp);
  assert.equal(replyOp.payload.files.length, 1);
  assert.equal(replyOp.payload.files[0].name, 'altair-naga-emas.png');
});

test('handleImageGenCommand - command tanpa konteks memberi panduan tanpa memanggil generator', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-img-empty',
    userId: 'user-img-empty',
    content: 'buatkan gambar',
  });
  let called = false;

  const handled = await handleImageGenCommand(message, {
    generateImage: async () => { called = true; },
  });

  assert.equal(handled, true);
  assert.equal(called, false);
  assert.match(ops[0].payload.content, /Sertakan konteks gambar/);
});

test('handleImageGenCommand - tanpa izin AttachFiles memberi pesan jelas', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-img-perm',
    userId: 'user-img-perm',
    content: 'buatkan gambar taman bunga',
  });
  message.channel.guild = { members: { me: { id: 'bot1' } } };
  message.channel.permissionsFor = () => ({
    has: (flag) => flag !== PermissionFlagsBits.AttachFiles,
  });
  let called = false;

  const handled = await handleImageGenCommand(message, {
    generateImage: async () => { called = true; },
  });

  assert.equal(handled, true);
  assert.equal(called, false);
  assert.match(ops[0].payload.content, /Attach Files/);
});

test('handleImageGenCommand - UserFacingError dibalas rapi ke command awal', async () => {
  const { message, ops } = createFakeMessage({
    id: 'msg-img-err',
    userId: 'user-img-err',
    content: 'buatkan gambar konten terlarang',
  });

  const handled = await handleImageGenCommand(message, {
    generateImage: async () => {
      throw new UserFacingError('Permintaan gambar ditolak.');
    },
  });

  assert.equal(handled, true);
  const replyOp = ops.find((op) => op.op === 'reply');
  assert.equal(replyOp.payload.content, 'Permintaan gambar ditolak.');
});

test('loadConfig - memuat konfigurasi IMAGE_GEN_* dengan nilai bawaan dan override', () => {
  const defaults = loadConfig({ env: {} });
  assert.equal(defaults.imageGenProvider, 'auto');
  assert.equal(defaults.imageGenModel, '');
  assert.equal(defaults.imageGenTimeoutMs, 90000);

  const custom = loadConfig({
    env: {
      IMAGE_GEN_PROVIDER: 'antigravity',
      IMAGE_GEN_MODEL: 'flux',
      IMAGE_GEN_API_KEY: 'secret-img-key',
      IMAGE_GEN_TIMEOUT_MS: '45000',
    },
  });
  assert.equal(custom.imageGenProvider, 'antigravity');
  assert.equal(custom.imageGenModel, 'flux');
  assert.equal(custom.imageGenApiKey, 'secret-img-key');
  assert.equal(custom.imageGenTimeoutMs, 45000);
});

test('extractGeneratedImagePath - hanya menerima gambar di direktori aman (brain/tmpdir) dan menolak path luar', () => {
  const safeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-img-safe-'));
  const safeFile = path.join(safeDir, 'hasil_123.png');
  fs.writeFileSync(safeFile, TINY_PNG);

  try {
    const found = extractGeneratedImagePath({
      responseText: `Gambar siap:\n${safeFile}\nSUMMARY: Kucing lucu`,
      allowedDirs: [safeDir],
    });
    assert.equal(found, path.resolve(safeFile));

    const blocked = extractGeneratedImagePath({
      responseText: 'C:\\Windows\\System32\\secret.png',
      allowedDirs: [safeDir],
    });
    assert.equal(blocked, null);
  } finally {
    fs.rmSync(safeDir, { recursive: true, force: true });
  }
});

test('generateImageWithAntigravity - menjalankan agy stream-json, membaca hasil PNG valid, dan membersihkan file sementara', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-agy-unit-'));
  const outFile = path.join(tempDir, 'cat_result.png');
  fs.writeFileSync(outFile, TINY_PNG);

  let capturedInput = '';
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = {
      on: () => {},
      end: (chunk) => {
        capturedInput = String(chunk);
        queueMicrotask(() => {
          const event = JSON.stringify({
            event: 'result',
            result: {
              status: 'SUCCESS',
              conversation_id: 'conv-img-1',
              response: `${outFile}\nSUMMARY: Seekor kucing memakai blangkon.`,
            },
          });
          child.stdout.emit('data', `${event}\n`);
          child.emit('close', 0);
        });
      },
    };
    child.kill = () => {};
    return child;
  };

  try {
    const result = await generateImageWithAntigravity({
      prompt: 'kucing pakai blangkon',
      aspectRatio: '1:1',
      spawnImpl,
    });

    assert.match(capturedInput, /image-generator/);
    assert.match(capturedInput, /kucing pakai blangkon/);
    assert.equal(result.provider, 'antigravity');
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.summary, 'Seekor kucing memakai blangkon.');
    assert.deepEqual(result.buffer, TINY_PNG);
    assert.equal(fs.existsSync(outFile), false, 'file hasil sementara dibersihkan setelah dibaca');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('generateImage - provider antigravity dan mode auto memprioritaskan akun Gemini Pro (Antigravity)', async () => {
  let agyCalled = 0;
  let fetchCalled = false;

  const result = await generateImage('kucing cyberpunk 16:9', {
    provider: 'auto',
    antigravityEnabled: true,
    generateAntigravityImage: async (params) => {
      agyCalled++;
      assert.equal(params.prompt, 'kucing cyberpunk 16:9');
      assert.equal(params.aspectRatio, '16:9');
      return {
        buffer: TINY_PNG,
        mimeType: 'image/png',
        summary: 'Ilustrasi kucing cyberpunk rasio 16:9.',
        provider: 'antigravity',
        model: 'gemini-pro-image (antigravity/nano-banana)',
      };
    },
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });

  assert.equal(agyCalled, 1);
  assert.equal(fetchCalled, false);
  assert.equal(result.provider, 'antigravity');
  assert.equal(result.aspectRatio, '16:9');
  assert.equal(result.summary, 'Ilustrasi kucing cyberpunk rasio 16:9.');
  assert.deepEqual(result.buffer, TINY_PNG);
});
