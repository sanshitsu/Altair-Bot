import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { analyzeAttachments } from '../src/services/analysis.js';
import { normalizeGuideline } from '../src/services/brand/guideline.js';
import { loadSharp } from '../src/services/imageTools.js';
import { PNG_BYTES } from './helpers/fakes.js';
import { makeAttachment } from './helpers/fakes.js';

const sharp = await loadSharp();
const needSharp = { skip: sharp ? false : 'sharp tidak tersedia' };
const cfg = { ...config, maxFileBytes: 0, maxImageBytes: 0, maxTotalImageBytes: 0, llmInlineBytes: 15 * 1024 * 1024, brandAttachReferences: false };

const solidPng = (color, width = 200, height = 200) => sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
const attach = (name, body, extra = {}) => makeAttachment({ name, url: `https://cdn.test/${name}`, size: body.length, contentType: '', width: null, height: null, ...extra });

const GUIDE = normalizeGuideline(
  {
    brand: 'Toko Uji',
    colors: [{ name: 'Biru Utama', hex: '#1E40AF' }],
    fonts: [{ family: 'Montserrat' }],
    forbiddenFonts: ['Comic Sans MS'],
    assets: [{ name: 'Logo Utama' }],
  },
  { baseDir: os.tmpdir() }
);

test('Analisis - berkas mentah tidak diunduh atau diperiksa dan dilaporkan sebagai format tidak didukung', async () => {
  let fetchCalls = 0;
  const a = await analyzeAttachments({
    attachments: [attach('poster.psd', Buffer.from('raw file'))],
    text: 'inspeksi file ini untuk dicetak',
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('tidak seharusnya mengunduh berkas mentah');
    },
    config: cfg,
    deps: { getGuideline: () => null },
  });

  assert.equal(fetchCalls, 0);
  assert.equal(a.hasMaterial, false);
  assert.deepEqual(a.counts, { images: 0, videos: 0 });
  assert.deepEqual(a.unsupportedFiles, ['poster.psd']);
  assert.deepEqual(a.blocks, []);
  await a.cleanup();
});

test('Analisis - permintaan safe-zone tidak membuat overlay atau menambah isi pada prompt', async () => {
  const a = await analyzeAttachments({
    attachments: [attach('draft.png', PNG_BYTES, { contentType: 'image/png' })],
    text: 'tolong overlay safe-zone IG Reels untuk draft ini',
    fetchImpl: async () => new Response(PNG_BYTES, { headers: { 'content-length': String(PNG_BYTES.length) } }),
    config: cfg,
    deps: { getGuideline: () => null },
  });

  assert.equal(a.images.length, 1);
  assert.deepEqual(a.blocks, []);
  assert.equal(a.metadataBlock.startsWith('[METADATA LAMPIRAN]'), true);
  assert.equal('outputFiles' in a, false);
  assert.deepEqual(a.warnings, []);
  await a.cleanup();
});

test('Analisis - validasi brand pada gambar: warna "hampir sama" ditandai ❌ dan logo referensi dilampirkan', needSharp, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-an-'));
  const logo = await solidPng('#1E40AF', 300, 120);
  fs.writeFileSync(path.join(dir, 'logo.png'), logo);
  const guide = normalizeGuideline(
    { brand: 'Toko Uji', colors: [{ name: 'Biru Utama', hex: '#1E40AF' }], assets: [{ name: 'Logo Utama', file: 'logo.png' }] },
    { baseDir: dir }
  );
  const near = await solidPng('#2A55C8');
  const a = await analyzeAttachments({
    attachments: [attach('banner.png', near, { contentType: 'image/png', width: 200, height: 200 })],
    text: 'QC banner ini',
    fetchImpl: async () => new Response(near, { headers: { 'content-length': String(near.length) } }),
    config: { ...cfg, brandAttachReferences: true },
    deps: { getGuideline: () => guide },
  });
  try {
    assert.match(a.blocks.join('\n'), /❌ banner\.png: warna `#2A55C8` \(100%\) mendekati Biru Utama `#1E40AF`/);
    assert.equal(a.images.length, 2, 'gambar pengguna + 1 logo referensi');
    assert.equal(a.images[1].filename, 'REFERENSI Logo Utama');
    assert.match(a.metadataBlock, /2\. REFERENSI logo resmi "Logo Utama" \(aset resmi pembanding/);
  } finally {
    await a.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Analisis - tanpa lampiran: tidak ada bahan, blok, atau metadata', async () => {
  let guidelineReads = 0;
  const a = await analyzeAttachments({
    attachments: [],
    text: 'halo',
    config: cfg,
    deps: { getGuideline: () => { guidelineReads++; return GUIDE; } },
  });
  assert.equal(a.hasMaterial, false);
  assert.deepEqual(a.blocks, []);
  assert.equal(a.metadataBlock, '');
  assert.equal(guidelineReads, 0, 'permintaan teks tidak memuat pedoman brand');
  await a.cleanup();
});
