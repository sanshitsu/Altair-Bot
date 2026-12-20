import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSearchResults, searchWeb } from '../src/services/webSearch.js';
import { handleMention, parseSearchRequest } from '../src/handlers/mention.js';
import { createFakeMessage } from './helpers/fakes.js';

test('pencarian - mengenali permintaan gambar dan topik eksplisit', () => {
  assert.deepEqual(parseSearchRequest('carikan gambar kucing oren'), {
    type: 'image',
    query: 'kucing oren',
  });
  assert.deepEqual(parseSearchRequest('cari topik tentang desain grafis'), {
    type: 'topic',
    query: 'desain grafis',
  });
  assert.equal(parseSearchRequest('apa kabar'), null);
});

test('pencarian gambar mention - permintaan dilewatkan ke model dengan function calling', async () => {
  const { message } = createFakeMessage();
  const calls = [];
  await handleMention(message, 'cari gambar kucing', {
    generate: async (params) => {
      calls.push(params);
      return { text: 'Saya memahami permintaan Anda.', functionCalls: [] };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools[0].name, 'cari_gambar');
  assert.ok(calls[0].messages.at(-1).text.includes('[PESAN]\ncari gambar kucing'));
});

test('pencarian topik - mengambil hasil Wikipedia dan membersihkan snippet', async () => {
  let requested;
  const results = await searchWeb('kucing', {
    fetchImpl: async (url) => {
      requested = String(url);
      return {
        ok: true,
        json: async () => ({
          query: {
            search: [{ title: 'Kucing', snippet: 'Hewan <b>mamalia</b> &amp; domestik.' }],
          },
        }),
      };
    },
  });
  assert.match(requested, /wikipedia\.org\/w\/api\.php/);
  assert.equal(results[0].snippet, 'Hewan mamalia & domestik.');
  assert.match(results[0].url, /wiki\/Kucing/);
});

test('pencarian gambar - mengambil URL gambar dan halaman sumber', async () => {
  const results = await searchWeb('kucing', {
    type: 'image',
    fetchImpl: async (url) => {
      assert.match(String(url), /commons\.wikimedia\.org/);
      return {
        ok: true,
        json: async () => ({
          query: {
            pages: {
              1: {
                title: 'File:Cat.jpg',
                imageinfo: [{
                  thumburl: 'https://upload.wikimedia.org/cat.jpg',
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Cat.jpg',
                }],
              },
            },
          },
        }),
      };
    },
  });
  assert.deepEqual(results, [{
    title: 'Cat.jpg',
    imageUrl: 'https://upload.wikimedia.org/cat.jpg',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Cat.jpg',
  }]);
  assert.match(formatSearchResults('kucing', results, 'image'), /upload\.wikimedia\.org/);
});

test('pencarian - menolak query kosong, terlalu panjang, dan status HTTP gagal', async () => {
  await assert.rejects(searchWeb('  '), /kata kunci/i);
  await assert.rejects(searchWeb('x'.repeat(201)), /maksimal 200/);
  await assert.rejects(
    searchWeb('kucing', {
      fetchImpl: async () => ({ ok: false, status: 503 }),
    }),
    /HTTP 503/
  );
});
