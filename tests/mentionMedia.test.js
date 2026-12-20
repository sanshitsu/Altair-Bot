import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { LlmError, LlmErrorKind } from '../src/errors.js';
import { handleMention } from '../src/handlers/mention.js';
import { limiter } from '../src/services/limiter.js';
import { MENTION_GREETINGS, MSG } from '../src/ui/messages.js';
import { buildMp4 } from './helpers/builders.js';
import { createFakeMessage, makeAttachment, makeGenerate, PNG_BYTES, stubFetch } from './helpers/fakes.js';

config.responseStyle = 'auto';
limiter.cooldownMs = 0;

const textOf = (payload) => payload.content || payload.embeds?.[0]?.toJSON().description || '';
const withoutUserMention = (content) => content.replace(/\n<@[^>]+>$/, '');
const attach = (name, body, extra = {}) => makeAttachment({ name, url: `https://cdn.test/${name}`, size: body.length, contentType: '', width: null, height: null, ...extra });
const route = (files) => async (url) => {
  const name = decodeURIComponent(String(url).split('/').pop());
  return files.has(name) ? new Response(files.get(name), { headers: { 'content-length': String(files.get(name).length) } }) : new Response('x', { status: 404 });
};

test('Mention + berkas mentah: unsupported, tidak diproses, dan cooldown dikembalikan', async () => {
  limiter.cooldownMs = 5000;
  const { message, ops } = createFakeMessage({ attachments: [attach('poster.psd', Buffer.from('raw'))] });
  const { generate, calls } = makeGenerate();

  await handleMention(message, '', { generate });

  assert.equal(calls.length, 0);
  assert.match(textOf(ops.at(-1).payload), /poster\.psd/);
  assert.match(textOf(ops.at(-1).payload), /formatnya tidak didukung/);
  assert.equal(limiter.activeCount, 0);
  limiter.cooldownMs = 0;
});

test('Mention + permintaan overlay safe-zone: tidak membuat atau mengirim overlay', async () => {
  const draft = PNG_BYTES;
  const restore = stubFetch(route(new Map([['draft.png', draft]])));
  try {
    const { message, ops } = createFakeMessage({ attachments: [attach('draft.png', draft, { contentType: 'image/png', width: 1080, height: 1920 })] });
    const { generate, calls } = makeGenerate({ text: 'Berikut hasil QC.' });
    await handleMention(message, 'tolong overlay safe-zone IG Reels untuk draft ini', { generate, analysis: { getGuideline: () => null } });

    assert.equal(calls[0].messages.at(-1).images.length, 1, 'hanya draft asli yang dikirim ke model');
    assert.ok(!calls[0].messages.at(-1).text.includes('[SAFE-ZONE:'));
    assert.equal(ops.at(-1).payload.files, undefined);
  } finally {
    restore();
  }
});

test('Mention + video kecil: dikirim inline ke model beserta metadata dan durasi', async () => {
  const mp4 = buildMp4({ durationSec: 42 });
  const restore = stubFetch(route(new Map([['reels.mp4', mp4]])));
  try {
    const { message } = createFakeMessage({ attachments: [attach('reels.mp4', mp4, { contentType: 'video/mp4', width: 1080, height: 1920 })] });
    const { generate, calls } = makeGenerate();
    await handleMention(message, 'QC video reels ini', { generate, analysis: { getGuideline: () => null, video: { canAnalyze: () => true } } });
    const last = calls[0].messages.at(-1);
    assert.equal(last.images.length, 1);
    assert.equal(last.images[0].mediaType, 'video/mp4');
    assert.match(last.text, /\[video\] reels\.mp4 — 1080×1920 px .*durasi 0:42.*isi video dianalisis langsung/);
  } finally {
    restore();
  }
});

test('Mention + kegagalan model tetap berujung pesan galat persona', async () => {
  const { message, ops } = createFakeMessage();
  const generate = async () => {
    throw new LlmError('timeout', { kind: LlmErrorKind.TIMEOUT });
  };
  await handleMention(message, 'halo', { generate });
  assert.equal(withoutUserMention(ops.at(-1).payload.content), MSG.systemFailure);
});

test('Mention - batas konkurensi per channel: pengguna lain di channel ramai diminta bersabar', async () => {
  const original = limiter.maxPerChannel;
  limiter.maxPerChannel = 1;
  try {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const a = createFakeMessage({ authorId: 'u-a', channelId: 'c-ramai' });
    const b = createFakeMessage({ authorId: 'u-b', channelId: 'c-ramai' });
    const c = createFakeMessage({ authorId: 'u-c', channelId: 'c-lain' });
    const slow = makeGenerate(async () => {
      await gate;
      return { text: 'selesai' };
    });
    const fast = makeGenerate({ text: 'cepat' });

    const first = handleMention(a.message, 'pertama', { generate: slow.generate });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handleMention(b.message, 'kedua', { generate: fast.generate });
    await handleMention(c.message, 'ketiga di channel lain', { generate: fast.generate });
    release();
    await first;

    assert.match(b.ops.at(-1).payload.content, /Channel ini sedang padat/);
    assert.equal(fast.calls.length, 1, 'hanya channel lain yang dilayani');
    assert.equal(limiter.activeCount, 0);
    assert.equal(limiter.channelActive.size, 0);
  } finally {
    limiter.maxPerChannel = original;
  }
});

test('Mention - mention kosong memakai salah satu sapaan acak', async () => {
  const { message, ops } = createFakeMessage();
  await handleMention(message, '', { generate: makeGenerate().generate });
  assert.ok(MENTION_GREETINGS.includes(withoutUserMention(ops[0].payload.content)));
});

test('Mention - jawaban model kosong memakai kalimat baku analisis tidak memadai', async () => {
  const { message, ops } = createFakeMessage();
  const { generate } = makeGenerate({ text: '' });
  await handleMention(message, 'halo', { generate });
  assert.match(ops.at(-1).payload.content, /Belum ada jawaban yang layak disampaikan/);
});

test('Mention - jawaban menggunakan kata ganti saya dan Anda', async () => {
  const { message, ops } = createFakeMessage();
  const { generate } = makeGenerate({ text: 'Saya sudah memeriksa karya Anda. Teks "Anda hebat" dibiarkan.' });
  await handleMention(message, 'tolong cek', { generate });
  assert.equal(
    withoutUserMention(ops.at(-1).payload.content),
    'Saya sudah memeriksa karya Anda. Teks "Anda hebat" dibiarkan.'
  );
});
