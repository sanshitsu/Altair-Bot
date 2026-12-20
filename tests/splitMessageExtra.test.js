import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanModelChunkMarkers, splitIntoChunks, splitMessage } from '../src/utils/splitMessage.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('cleanModelChunkMarkers - hanya baris penanda murni yang dibuang; "(1/2) cangkir" tetap utuh (bug lama)', () => {
  const resep = 'Bahan:\n(1/2) cangkir gula\n(2/3) cangkir tepung';
  assert.equal(cleanModelChunkMarkers(resep), resep);

  assert.equal(cleanModelChunkMarkers('(1/3)\nIsi pertama\n(2/3)\nIsi kedua'), 'Isi pertama\nIsi kedua');
});

test('splitIntoChunks - tidak memutus pasangan surrogate (emoji) saat terpaksa memotong keras', () => {
  const chunks = splitIntoChunks('😀'.repeat(2000), 600);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.equal(LONE_SURROGATE.test(chunk), false);
});

test('splitIntoChunks - CRLF dinormalkan', () => {
  assert.equal(splitIntoChunks('a\r\nb')[0], 'a\nb');
});

test('splitMessage - SEMUA pecahan selalu ≤ 2000 karakter dan blok kode seimbang (uji berbagai bentuk)', () => {
  const shapes = [
    'kata '.repeat(2000),
    'baris pendek\n'.repeat(900),
    `Pengantar\n\`\`\`js\n${'const x = 1;\n'.repeat(500)}\`\`\`\nPenutup`,
    `${'paragraf panjang '.repeat(60)}\n\n`.repeat(15),
    `\`\`\`\n${'x'.repeat(5000)}\n\`\`\``,
    'ẞ'.repeat(4000),
  ];

  for (const text of shapes) {
    for (const limit of [500, 1000, 1800, 1900, 5000]) {
      const parts = splitMessage(text, limit);
      for (const part of parts) {
        assert.ok(part.length <= 2000, `pecahan ${part.length} melebihi 2000 (limit ${limit})`);
        assert.equal((part.match(/```/g) ?? []).length % 2, 0, 'blok kode tidak seimbang');
      }
    }
  }
});

test('splitIntoChunks - batas embed 4000: setiap bagian muat dalam 4096', () => {
  const text = `${'x'.repeat(100)}\n\n`.repeat(200);
  const parts = splitIntoChunks(text, 3800, { maxLimit: 4000, reserve: 60 });
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(part.length <= 4096);
});
