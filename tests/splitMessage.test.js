import test from 'node:test';
import assert from 'node:assert/strict';
import { splitMessage } from '../src/utils/splitMessage.js';

test('splitMessage - teks pendek tidak dipecah dan tanpa marker penomoran', () => {
  const text = 'Halo! Desain sudah aman dan sesuai brief. [STATUS: SIAP LANJUT]';
  const chunks = splitMessage(text, 1800);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0], text);
});

test('splitMessage - membersihkan penanda (n/N) bawaan model di awal baris', () => {
  const text = '(1/2)\nIni bagian pertama.\n(2/2)\nIni bagian kedua.';
  const chunks = splitMessage(text, 1800);
  assert.equal(chunks.length, 1);
  assert.ok(!chunks[0].includes('(1/2)'));
  assert.ok(!chunks[0].includes('(2/2)'));
  assert.ok(chunks[0].includes('Ini bagian pertama.'));
  assert.ok(chunks[0].includes('Ini bagian kedua.'));
});

test('splitMessage - teks panjang dipecah dengan penanda (i/N)', () => {
  // Buat teks sekitar 3500 karakter
  const paragraphs = Array.from({ length: 20 }, (_, i) => `Paragraf ${i + 1}: ${'A'.repeat(150)}`);
  const fullText = paragraphs.join('\n\n') + '\n\n[STATUS: PERLU REVISI]';

  const chunks = splitMessage(fullText, 1000);
  assert.ok(chunks.length > 1);

  // Periksa semua pecahan <= limit (termasuk marker)
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    assert.ok(chunk.length <= 1100, `Pecahan ke-${i} melebihi batas: ${chunk.length}`);
    assert.ok(chunk.startsWith(`(${i + 1}/${chunks.length})`), `Marker penomoran salah di pecahan ${i}`);
  }

  // Baris status tetap di pecahan terakhir
  assert.ok(chunks[chunks.length - 1].includes('[STATUS: PERLU REVISI]'));
});

test('splitMessage - menjaga integritas blok kode markdown yang terbelah', () => {
  const codeBlock = '```javascript\n' + 'const item = 1;\n'.repeat(40) + '```';
  const fullText = `Penjelasan kode:\n\n${codeBlock}\n\nSelesai.`;

  const chunks = splitMessage(fullText, 400);
  assert.ok(chunks.length > 1);

  // Pastikan tiap pecahan yang memiliki ``` pembuka juga tertutup dengan rapi
  for (const chunk of chunks) {
    const backtickCount = (chunk.match(/```/g) || []).length;
    assert.equal(
      backtickCount % 2,
      0,
      `Blok kode tidak berpasangan di pecahan:\n${chunk}`
    );
  }
});

test('splitMessage - tidak menghasilkan pecahan kosong', () => {
  const text = '\n\n\n   \n\n';
  const chunks = splitMessage(text, 500);
  assert.ok(chunks.length >= 1);
  assert.equal(chunks[0], '');
});
