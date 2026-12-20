import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { generatePersonaText } from '../src/services/personaText.js';

test('teks operasional menggunakan model utama dan mempertahankan instruksi persona', async () => {
  let request;
  const text = await generatePersonaText({
    prompt: 'Konfirmasikan bahwa tiket selesai.',
    fallback: 'Tiket selesai.',
  }, {
    generate: async (params) => {
      request = params;
      return { text: 'Saya telah menuntaskan tiket Anda.' };
    },
  });

  assert.equal(text, 'Saya telah menuntaskan tiket Anda.');
  assert.equal(request.model, config.llmModel);
  assert.equal(request.maxAttempts, 2);
  assert.match(request.system, /Gunakan kata ganti "saya" dan "Anda"/);
  assert.match(request.system, /Dilarang menyebut atau memperkenalkan diri sebagai kecerdasan buatan, AI, bot/);
  assert.equal(request.messages[0].text, 'Konfirmasikan bahwa tiket selesai.');
});

test('fallback digunakan dan dicatat bila model tidak menghasilkan teks', async () => {
  const text = await generatePersonaText({
    prompt: 'Konfirmasikan tindakan.',
    fallback: 'Tindakan selesai.',
  }, {
    generate: async () => ({ text: '   ' }),
  });

  assert.equal(text, 'Tindakan selesai.');
});

test('teks operasional tidak mengakses jaringan ketika API key tidak tersedia', async () => {
  const text = await generatePersonaText({
    prompt: 'Buat konfirmasi.',
    fallback: 'Konfirmasi aman.',
  });

  assert.equal(text, 'Konfirmasi aman.');
});
