import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMedia, collectMedia, formatVideoLine, processVideos, videoMimeFor } from '../src/services/media.js';
import { formatDuration, readMp4Info } from '../src/services/mp4.js';
import { DownloadError, downloadToFile, newTempPath, sweepStaleTempFiles } from '../src/services/tempFiles.js';
import { buildMp4, tempFile } from './helpers/builders.js';
import { makeAttachment, PNG_BYTES, stubFetch } from './helpers/fakes.js';

const att = (name, extra = {}) => makeAttachment({ name, contentType: '', ...extra });
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'altair-media-test-'));
const ref = (name, size, extra = {}) => ({ id: name, name, url: `https://cdn.test/${name}`, size, contentType: '', width: null, height: null, ...extra });

/** Unduhan palsu: menulis isi tetap ke tujuan. */
const fakeDownload = (content) => async (_url, dest) => {
  fs.writeFileSync(dest, content);
  return { path: dest, size: content.length };
};

test('classifyMedia - memilah gambar, video, dan format yang tidak didukung', () => {
  const list = [
    att('a.png', { contentType: 'image/png' }),
    att('b.JPG'),
    att('poster.PSD', { contentType: 'image/vnd.adobe.photoshop' }),
    att('logo.ai', { contentType: 'application/postscript' }),
    att('desain.fig', { contentType: 'application/octet-stream' }),
    att('besar.psb'),
    att('klip.mp4', { contentType: 'video/mp4' }),
    att('klip.MOV'),
    att('klip.webm'),
    att('brief.pdf', { contentType: 'application/pdf' }),
    att('arsip.zip'),
    att('anim.gif', { contentType: 'image/gif' }),
  ];
  const { images, videos, unsupported } = classifyMedia(list);
  assert.deepEqual(images.map((x) => x.name), ['a.png', 'b.JPG', 'anim.gif']);
  assert.deepEqual(videos.map((x) => x.name), ['klip.mp4', 'klip.MOV', 'klip.webm']);
  assert.deepEqual(unsupported, ['poster.PSD', 'logo.ai', 'desain.fig', 'besar.psb', 'brief.pdf', 'arsip.zip']);
  assert.deepEqual(classifyMedia(undefined), { images: [], videos: [], unsupported: [] });
});

test('videoMimeFor - memetakan ke nama MIME yang diterima Gemini', () => {
  assert.equal(videoMimeFor({ name: 'a.mp4', contentType: 'video/mp4' }), 'video/mp4');
  assert.equal(videoMimeFor({ name: 'a.mov', contentType: 'video/quicktime' }), 'video/mov');
  assert.equal(videoMimeFor({ name: 'a.avi', contentType: '' }), 'video/avi');
  assert.equal(videoMimeFor({ name: 'a.wmv', contentType: 'video/x-ms-wmv' }), 'video/wmv');
  assert.equal(videoMimeFor({ name: 'a.webm', contentType: 'application/octet-stream' }), 'video/webm');
});

test('MP4 - durasi dibaca dari mvhd (moov di akhir maupun di awal, versi 0 dan 1)', async () => {
  for (const options of [{ moovFirst: false }, { moovFirst: true }, { version: 1, moovFirst: false }, { timescale: 600, durationSec: 90 }]) {
    const info = await readMp4Info(tempFile('a.mp4', buildMp4(options)));
    near(info.durationSec, options.durationSec ?? 12.5);
  }
  assert.equal(await readMp4Info(tempFile('x.mp4', Buffer.from('bukan mp4 sama sekali, hanya teks biasa'))), null);
  assert.equal(await readMp4Info('/tidak/ada.mp4'), null);
  assert.equal(formatDuration(83.4), '1:23');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatDuration(-3), '0:00');
});

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.01, `${actual} ≈ ${expected}`);
}

test('downloadToFile - menulis berkas, memeriksa kelengkapan, dan menolak ukuran berlebih', async () => {
  const dir = tmpDir();
  const dest = path.join(dir, 'ok.bin');
  const body = Buffer.alloc(5000, 7);
  const ok = await downloadToFile('https://x/a', dest, { fetchImpl: async () => new Response(body, { headers: { 'content-length': '5000' } }) });
  assert.equal(ok.size, 5000);
  assert.equal(fs.readFileSync(dest).length, 5000);

  const truncated = path.join(dir, 'cut.bin');
  await assert.rejects(
    downloadToFile('https://x/b', truncated, { fetchImpl: async () => new Response(body.subarray(0, 100), { headers: { 'content-length': '5000' } }) }),
    (e) => e instanceof DownloadError && e.code === 'incomplete'
  );
  assert.equal(fs.existsSync(truncated), false);

  const big = path.join(dir, 'big.bin');
  await assert.rejects(downloadToFile('https://x/c', big, { maxBytes: 1000, fetchImpl: async () => new Response(body) }), (e) => e.code === 'too_large');
  await assert.rejects(downloadToFile('https://x/d', big, { fetchImpl: async () => new Response('x', { status: 404 }) }), /HTTP 404/);
  assert.equal(fs.existsSync(big), false);
});

test('downloadToFile - unduhan yang macet diputus oleh pemutus stall', async () => {
  const dest = path.join(tmpDir(), 'stall.bin');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });
  const started = Date.now();
  await assert.rejects(downloadToFile('https://x/stall', dest, { stallMs: 80, fetchImpl: async () => new Response(stream) }), /terhenti/);
  assert.ok(Date.now() - started < 3000);
  assert.equal(fs.existsSync(dest), false);
});

test('Berkas sementara - nama aman, dan penyapu hanya menghapus berkas yang usang', async () => {
  const dir = tmpDir();
  const p = newTempPath('../../etc/pass wd?.mp4', dir);
  assert.equal(path.dirname(p), dir, 'selalu berada di dalam direktori sementara');
  assert.ok(!/[\\/]/.test(path.basename(p)), 'pemisah jalur pada nama berkas dinetralkan');

  const old = path.join(dir, 'lama.bin');
  const fresh = path.join(dir, 'baru.bin');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(fresh, 'x');
  const past = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  assert.equal(await sweepStaleTempFiles({ dir, maxAgeMs: 3600 * 1000 }), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(await sweepStaleTempFiles({ dir: path.join(dir, 'tidak-ada') }), 0);
});

test('processVideos - video kecil inline, video besar diunggah, dan kegagalan turun menjadi metadata', async () => {
  const mp4 = buildMp4({ durationSec: 23 });
  const uploads = [];
  const result = await processVideos(
    [ref('kecil.mp4', 4000, { width: 1080, height: 1920 }), ref('besar.mov', 40 * 1024 * 1024), ref('gagal.mp4', 30 * 1024 * 1024), ref('raksasa.mp4', 9e9)],
    {
      config: { maxFileBytes: 1024 * 1024 * 1024 },
      inlineBudgetBytes: 1024 * 1024,
      canAnalyze: () => true,
      download: fakeDownload(mp4),
      upload: async (p) => {
        uploads.push(p);
        if (p.displayName === 'gagal.mp4') throw new Error('unggah ditolak');
        return { fileUri: 'https://files/abc', mimeType: p.mimeType, name: 'files/abc', key: 'KEY1' };
      },
    }
  );

  assert.equal(result.metadata[0].mode, 'inline');
  near(result.metadata[0].durationSec, 23);
  assert.equal(result.inlineMedia.length, 1);
  assert.equal(result.inlineMedia[0].mediaType, 'video/mp4');
  assert.equal(Buffer.from(result.inlineMedia[0].base64, 'base64').length, mp4.length);
  assert.equal(result.metadata[1].mode, 'uploaded');
  assert.equal(uploads[0].mimeType, 'video/mov');
  assert.deepEqual(result.fileParts, [{ fileUri: 'https://files/abc', mimeType: 'video/mov', name: 'files/abc', key: 'KEY1' }]);
  assert.equal(result.metadata[2].mode, 'metadata');
  assert.match(result.metadata[2].note, /gagal disiapkan/);
  assert.equal(result.metadata[3].mode, 'metadata');
  assert.match(result.metadata[3].note, /melebihi batas ukuran/);
  assert.equal(result.errors.length, 2);
  result.tempPaths.forEach((p) => fs.rmSync(p, { force: true }));
});

test('processVideos - penyedia tanpa dukungan video hanya menganalisis metadata', async () => {
  const result = await processVideos([ref('a.mp4', 1000)], { canAnalyze: () => false, download: fakeDownload(buildMp4()), config: { maxFileBytes: 0 } });
  assert.equal(result.metadata[0].mode, 'metadata');
  assert.match(result.metadata[0].note, /tidak mendukung video/);
  assert.equal(result.inlineMedia.length + result.fileParts.length, 0);
  result.tempPaths.forEach((p) => fs.rmSync(p, { force: true }));
});

test('formatVideoLine - memuat dimensi, rasio, durasi, ukuran, MIME, dan mode analisis', () => {
  const line = formatVideoLine({ ref: ref('klip.mp4', 12 * 1024 * 1024, { width: 1080, height: 1920 }), mimeType: 'video/mp4', durationSec: 83, mode: 'uploaded', note: null }, 2);
  assert.match(line, /^2\. \[video\] klip\.mp4 — 1080×1920 px \(rasio 9:16 \(Story\/Reels\)\), durasi 1:23, 12\.0 MB, video\/mp4 \(isi video dianalisis \(diunggah ke model\)\)$/);
  assert.match(formatVideoLine({ ref: ref('a.mp4', 10), mimeType: 'video/mp4', durationSec: null, mode: 'metadata', note: 'gagal diunduh' }, 1), /resolusi tidak tercatat, 10 B, video\/mp4 \(hanya metadata — gagal diunduh\)/);
});

test('collectMedia - format mentah tidak diunduh; gambar dan video tetap diproses serta dibersihkan', async () => {
  const fetched = [];
  const restore = stubFetch(async (url) => {
    fetched.push(String(url));
    if (String(url).endsWith('.mp4')) return new Response(buildMp4(), {});
    return new Response(PNG_BYTES, { headers: { 'content-length': String(PNG_BYTES.length) } });
  });
  const uploaded = [];
  try {
    const attachments = [
      makeAttachment({ name: 'draft.png', url: 'https://cdn.test/draft.png' }),
      makeAttachment({ name: 'poster.psd', url: 'https://cdn.test/poster.psd', contentType: 'image/vnd.adobe.photoshop' }),
      makeAttachment({ name: 'logo.ai', url: 'https://cdn.test/logo.ai', contentType: 'application/postscript' }),
      makeAttachment({ name: 'klip.mp4', url: 'https://cdn.test/klip.mp4', size: buildMp4().length, contentType: 'video/mp4' }),
      makeAttachment({ name: 'brief.pdf', contentType: 'application/pdf' }),
    ];
    const media = await collectMedia(attachments, {
      config: { maxFileBytes: 0, llmInlineBytes: 15 * 1024 * 1024 },
      deps: { video: { canAnalyze: () => true, upload: async () => ({ fileUri: 'u', mimeType: 'video/mp4', name: 'files/1', key: 'K' }) }, deleteUploaded: async (f) => uploaded.push(f.name) },
    });

    assert.equal(media.images.length, 1);
    assert.equal(media.videos.metadata.length, 1);
    assert.deepEqual(media.unsupportedFiles, ['poster.psd', 'logo.ai', 'brief.pdf']);
    assert.ok(fetched.every((url) => !url.endsWith('.psd') && !url.endsWith('.ai')), 'berkas mentah tidak pernah diunduh');
    await media.cleanup();
    assert.deepEqual(uploaded, []);
  } finally {
    restore();
  }
});
