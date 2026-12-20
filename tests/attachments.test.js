import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAttachments,
  downloadImages,
  normalizeMime,
  processAttachmentList,
  sniffImageType,
  toAttachmentRef,
} from '../src/services/attachments.js';
import { PNG_BYTES, makeAttachment, pngResponse, stubFetch } from './helpers/fakes.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(32)]);

test('sniffImageType - mengenali tipe gambar dari magic bytes', () => {
  assert.equal(sniffImageType(PNG_BYTES), 'image/png');
  assert.equal(sniffImageType(JPEG), 'image/jpeg');
  assert.equal(sniffImageType(GIF), 'image/gif');
  assert.equal(sniffImageType(WEBP), 'image/webp');
  assert.equal(sniffImageType(Buffer.from('<html>bukan gambar sama sekali</html>')), null);
  assert.equal(sniffImageType(Buffer.alloc(4)), null);
});

test('normalizeMime - membuang parameter dan huruf besar', () => {
  assert.equal(normalizeMime('Image/PNG; charset=binary'), 'image/png');
  assert.equal(normalizeMime(undefined), '');
});

test('classifyAttachments - memisahkan gambar yang didukung dan berkas lain', () => {
  const { valid, unsupported } = classifyAttachments([
    makeAttachment({ name: 'a.png' }),
    makeAttachment({ name: 'b.JPG', contentType: '' }),
    makeAttachment({ name: 'brief.pdf', contentType: 'application/pdf' }),
    makeAttachment({ name: 'voice-message.ogg', contentType: 'audio/ogg' }),
  ]);

  assert.equal(valid.length, 2);
  assert.deepEqual(unsupported, ['brief.pdf', 'voice-message.ogg']);
});

test('downloadImages - sukses: base64, tipe dari isi berkas, dan metadata bernomor', async () => {
  const ref = toAttachmentRef(makeAttachment({ name: 'kolase.png', width: 1080, height: 1350 }));
  const result = await downloadImages([ref], { fetchImpl: async () => pngResponse() });

  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, 'image/png');
  assert.equal(Buffer.from(result.images[0].base64, 'base64').length, PNG_BYTES.length);
  assert.match(result.metadataBlock, /^\[METADATA LAMPIRAN\]\n1\. kolase\.png — 1080×1350 px \(rasio 4:5/);
  assert.deepEqual(result.errors, []);
});

test('downloadImages - berkas berlabel gambar tetapi isinya bukan gambar ditolak', async () => {
  const ref = toAttachmentRef(makeAttachment({ name: 'palsu.png' }));
  const result = await downloadImages([ref], { fetchImpl: async () => new Response('<html>halaman login</html>') });

  assert.equal(result.images.length, 0);
  assert.match(result.errors[0], /bukan gambar yang valid/);
});

test('downloadImages - batas ukuran per gambar (deklarasi & isi nyata)', async () => {
  const declaredBig = toAttachmentRef(makeAttachment({ name: 'besar.png', size: 5000 }));
  const result1 = await downloadImages([declaredBig], { maxImageBytes: 1000, fetchImpl: async () => pngResponse() });
  assert.match(result1.errors[0], /melebihi batas ukuran/);

  // Ukuran yang dideklarasikan kecil, tetapi isi sebenarnya besar → tetap ditolak saat dibaca
  const liar = toAttachmentRef(makeAttachment({ name: 'bohong.png', size: 10 }));
  const result2 = await downloadImages([liar], {
    maxImageBytes: 100,
    fetchImpl: async () => new Response(Buffer.concat([PNG_BYTES, Buffer.alloc(500)])),
  });
  assert.equal(result2.images.length, 0);
  assert.match(result2.errors[0], /Gagal mengunduh/);
});

test('downloadImages - batas jumlah gambar dan total ukuran', async () => {
  const refs = [1, 2, 3, 4].map((i) => toAttachmentRef(makeAttachment({ name: `g${i}.png`, size: 100 })));

  const limitedCount = await downloadImages(refs, { maxImages: 2, fetchImpl: async () => pngResponse() });
  assert.equal(limitedCount.images.length, 2);
  assert.match(limitedCount.errors[0], /Maksimal 2 gambar/);

  const limitedTotal = await downloadImages(refs, { maxTotalBytes: 250, fetchImpl: async () => pngResponse() });
  assert.equal(limitedTotal.images.length, 2);
  assert.ok(limitedTotal.errors.some((e) => /total ukuran/.test(e)));
});

test('downloadImages - HTTP error dan kegagalan jaringan menghasilkan pesan ramah, bukan exception', async () => {
  const ref = toAttachmentRef(makeAttachment({ name: 'x.png' }));

  const http404 = await downloadImages([ref], { fetchImpl: async () => new Response('', { status: 404 }) });
  assert.equal(http404.images.length, 0);
  assert.match(http404.errors[0], /Gagal mengunduh gambar "x\.png"/);

  const network = await downloadImages([ref], {
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.match(network.errors[0], /Gagal mengunduh/);
});

test('processAttachmentList - menggabungkan klasifikasi dan unduhan', async () => {
  const restore = stubFetch(async () => pngResponse());
  try {
    const result = await processAttachmentList([
      makeAttachment({ name: 'draft.png' }),
      makeAttachment({ name: 'brief.docx', contentType: 'application/vnd.openxmlformats' }),
    ]);

    assert.equal(result.images.length, 1);
    assert.equal(result.imageRefs.length, 1);
    assert.deepEqual(result.unsupportedFiles, ['brief.docx']);
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ */
/* Media tanpa batas ukuran, anggaran inline, dan gambar sangat besar  */
/* ------------------------------------------------------------------ */

import { loadSharp } from '../src/services/imageTools.js';

const sharpModule = await loadSharp();
const needSharp = { skip: sharpModule ? false : 'sharp tidak tersedia' };

/** PNG berisi gradasi + derau halus: besar sebagai PNG, tetapi mengecil wajar sebagai JPEG. */
async function noisyPng(size) {
  const raw = Buffer.alloc(size * size * 3);
  let seed = 12345;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const noise = (seed >> 16) % 12;
      const o = (y * size + x) * 3;
      raw[o] = Math.min(255, (x * 255) / size + noise);
      raw[o + 1] = Math.min(255, (y * 255) / size + noise);
      raw[o + 2] = Math.min(255, 128 + noise);
    }
  }
  return sharpModule(raw, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
}

test('downloadImages - batas 0 berarti tanpa batas: gambar berukuran sangat besar menurut Discord tidak ditolak', async () => {
  const refs = [{ id: '1', name: 'raksasa.png', url: 'https://cdn.test/a.png', size: 40 * 1024 * 1024, contentType: 'image/png', width: 9000, height: 9000 }];
  const result = await downloadImages(refs, {
    maxImageBytes: 0,
    maxTotalBytes: 0,
    inlineBudgetBytes: 64 * 1024 * 1024,
    fetchImpl: async () => new Response(PNG_BYTES),
  });
  assert.equal(result.images.length, 1);
  assert.deepEqual(result.errors, []);
});

test('downloadImages - batas hingga yang positif tetap ditegakkan', async () => {
  const refs = [{ id: '1', name: 'a.png', url: 'https://cdn.test/a.png', size: 5000, contentType: 'image/png', width: 10, height: 10 }];
  const result = await downloadImages(refs, { maxImageBytes: 1000, maxTotalBytes: 0, fetchImpl: async () => new Response(PNG_BYTES) });
  assert.equal(result.images.length, 0);
  assert.match(result.errors[0], /melebihi batas ukuran \(1000 B\)/);
});

test('downloadImages - muatan melebihi anggaran inline: gambar diperkecil otomatis, asli tidak dikirim', needSharp, async () => {
  const big = await noisyPng(1500);
  assert.ok(big.length > 1.5 * 1024 * 1024, `PNG uji cukup besar (${big.length})`);
  const refs = [{ id: '1', name: 'besar.png', url: 'https://cdn.test/besar.png', size: big.length, contentType: 'image/png', width: 1500, height: 1500 }];

  const result = await downloadImages(refs, { maxImageBytes: 0, maxTotalBytes: 0, inlineBudgetBytes: 1024 * 1024, fetchImpl: async () => new Response(big) });

  assert.deepEqual(result.errors, []);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, 'image/jpeg');
  const sent = Buffer.from(result.images[0].base64, 'base64');
  assert.ok(Math.ceil((sent.length * 4) / 3) <= 1024 * 1024, 'muatan base64 muat anggaran');
  assert.ok(sent.length < big.length);
  assert.match(result.metadataBlock, /1500×1500 px .*diperkecil menjadi \d+×\d+ px untuk analisis \(berkas asli /);
});

test('downloadImages - muat anggaran: gambar dikirim apa adanya tanpa diproses ulang', needSharp, async () => {
  const small = await sharpModule({ create: { width: 64, height: 64, channels: 3, background: '#1E40AF' } }).png().toBuffer();
  const refs = [{ id: '1', name: 'kecil.png', url: 'https://cdn.test/k.png', size: small.length, contentType: 'image/png', width: 64, height: 64 }];
  const result = await downloadImages(refs, { inlineBudgetBytes: 1024 * 1024, fetchImpl: async () => new Response(small) });
  assert.equal(result.images[0].mediaType, 'image/png');
  assert.equal(result.images[0].base64, small.toString('base64'), 'bit-per-bit identik dengan aslinya');
  assert.ok(!result.metadataBlock.includes('diperkecil'));
});

test('downloadImages - gambar > 64 MB dialirkan ke disk lalu diperkecil dari jalur berkas; berkas sementara dihapus', needSharp, async () => {
  const real = await noisyPng(900);
  const refs = [{ id: '1', name: 'poster-raksasa.png', url: 'https://cdn.test/p.png', size: 70 * 1024 * 1024, contentType: 'image/png', width: 9000, height: 9000 }];
  const result = await downloadImages(refs, {
    maxImageBytes: 0,
    maxTotalBytes: 0,
    inlineBudgetBytes: 2 * 1024 * 1024,
    fetchImpl: async () => new Response(real, { headers: { 'content-length': String(real.length) } }),
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mediaType, 'image/jpeg');
  assert.match(result.metadataBlock, /9000×9000 px .*diperkecil menjadi/);
});

test('downloadImages - gambar raksasa yang tak dapat dibaca/diperkecil dilewati dengan keterangan, bukan menjatuhkan permintaan', needSharp, async () => {
  const refs = [{ id: '1', name: 'rusak.png', url: 'https://cdn.test/r.png', size: 70 * 1024 * 1024, contentType: 'image/png', width: 9000, height: 9000 }];
  const result = await downloadImages(refs, { maxImageBytes: 0, maxTotalBytes: 0, inlineBudgetBytes: 1024 * 1024, fetchImpl: async () => new Response(PNG_BYTES) });
  assert.equal(result.images.length, 0);
  assert.match(result.errors[0], /"rusak\.png" terlalu besar untuk dianalisis dan tidak dapat diperkecil/);
});
