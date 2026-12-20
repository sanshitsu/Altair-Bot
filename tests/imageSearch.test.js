import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG_BYTES } from './helpers/fakes.js';
import { clearImageSearchCache, searchAndDownloadImages } from '../src/services/imageSearch.js';

const safeResolve = async () => [{ address: '93.184.216.34' }];

function braveResponse(items) {
  return new Response(JSON.stringify({ results: items }), {
    headers: { 'content-type': 'application/json' },
  });
}

const braveItem = (index = 1) => ({
  title: `Gambar ${index}`,
  properties: { url: `https://images.example/${index}.png` },
  page_fetched: `https://source.example/page/${index}`,
});

test('Pencarian Brave - SafeSearch ketat, token hanya di header, gambar paralel diunduh dan cache dipakai', async () => {
  clearImageSearchCache();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('api.search.brave.com')) return braveResponse([braveItem(1), braveItem(2), braveItem(3)]);
    return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
  };
  const options = {
    fetchImpl,
    apiKey: 'secret-image-token',
    provider: 'brave',
    resolveHost: safeResolve,
    cacheTtlMs: 180000,
  };

  const results = await searchAndDownloadImages('kucing', 3, options);
  assert.equal(results.files.length, 3);
  assert.ok(calls[0].url.includes('/res/v1/images/search'));
  assert.equal(new URL(calls[0].url).searchParams.get('safesearch'), 'strict');
  assert.equal(calls[0].options.headers['X-Subscription-Token'], 'secret-image-token');
  assert.ok(!calls[0].url.includes('secret-image-token'), 'token tidak menjadi query URL');

  const before = calls.length;
  const cached = await searchAndDownloadImages('kucing', 3, options);
  assert.equal(cached.files.length, 3);
  assert.equal(calls.length, before, 'hasil unduhan ikut tercache sehingga tidak ada round-trip kedua');
});

test('Pencarian Brave - hanya menerima HTTPS dan gambar image/* di bawah batas unggah', async () => {
  clearImageSearchCache();
  let downloads = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('api.search.brave.com')) {
      return braveResponse([
        braveItem(1),
        { properties: { url: 'http://images.example/insecure.png' }, page_fetched: 'https://source.example/2' },
        { properties: { url: 'https://images.example/not-image' }, page_fetched: 'https://source.example/3' },
        { properties: { url: 'https://images.example/too-big' }, page_fetched: 'https://source.example/4' },
      ]);
    }
    downloads++;
    if (String(url).endsWith('/not-image')) return new Response('no', { headers: { 'content-type': 'text/html' } });
    if (String(url).endsWith('/too-big')) {
      return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png', 'content-length': '1000' } });
    }
    return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
  };

  const results = await searchAndDownloadImages('pemandangan', 4, {
    fetchImpl,
    apiKey: 'test-key',
    provider: 'brave',
    maxUploadBytes: 100,
    resolveHost: safeResolve,
  });
  assert.equal(results.files.length, 1);
  assert.equal(results.fallbacks.length, 2, 'kegagalan download aman menyediakan fallback embed');
  assert.equal(downloads, 3);
});

test('Pencarian Brave - key kosong/salah dan hasil kosong ditangani eksplisit; query berbahaya ditolak', async () => {
  clearImageSearchCache();
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return braveResponse([]);
  };
  await assert.rejects(searchAndDownloadImages('kucing', 1, { fetchImpl, apiKey: '' }), /belum dikonfigurasi/);
  assert.equal(called, false);

  await assert.rejects(searchAndDownloadImages('kucing', 1, {
    fetchImpl: async () => new Response('{}', { status: 401 }),
    apiKey: 'bad-key',
    provider: 'brave',
  }), /Kunci pencarian gambar ditolak/);
  assert.deepEqual(await searchAndDownloadImages('tidak ada', 1, {
    fetchImpl,
    apiKey: 'valid-key',
    provider: 'brave',
  }), { query: 'tidak ada', files: [], fallbacks: [] });
  await assert.rejects(searchAndDownloadImages('explicit sex', 1, { apiKey: 'k' }), /tidak akan mencari/);
});

test('Pencarian Wikimedia dapat dipilih tanpa Brave API key', async () => {
  clearImageSearchCache();
  let requested;
  const results = await searchAndDownloadImages('kucing', 1, {
    provider: 'wikimedia',
    fetchImpl: async (url) => {
      if (String(url).includes('commons.wikimedia.org')) requested = String(url);
      return new Response(JSON.stringify({
        query: { pages: { one: { imageinfo: [{
          thumburl: 'https://images.example/cat.jpg',
          descriptionurl: 'https://commons.wikimedia.org/wiki/File:Cat.jpg',
        }] } } },
      }), { headers: { 'content-type': 'application/json' } });
    },
    resolveHost: safeResolve,
  });
  assert.match(requested, /commons\.wikimedia\.org/);
  assert.equal(results.fallbacks.length, 1, 'respons selain gambar langsung tetap jatuh ke embed');
});

test('Pencarian Openverse & Wikipedia & Auto bekerja tanpa API key, mendukung redirect HTTPS aman dan ekstensi file benar', async () => {
  clearImageSearchCache();
  const seenUrls = [];
  const fetchImpl = async (url, options) => {
    const href = String(url);
    seenUrls.push({ href, ua: options?.headers?.['User-Agent'] });
    if (href.includes('api.openverse.org')) {
      return new Response(JSON.stringify({
        results: [{
          thumbnail: 'https://cdn.example/redirect-img',
          foreign_landing_url: 'https://openverse.org/image/abc',
        }],
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (href.includes('commons.wikimedia.org')) {
      return new Response(JSON.stringify({
        query: {
          pages: {
            1: {
              imageinfo: [{
                thumburl: 'https://upload.example/wiki.png',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Wiki.png',
              }],
            },
          },
        },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (href.includes('wikipedia.org')) {
      return new Response(JSON.stringify({
        query: {
          pages: {
            2: {
              index: 1,
              fullurl: 'https://en.wikipedia.org/wiki/Nebula',
              thumbnail: { source: 'https://upload.example/nebula.jpg' },
            },
          },
        },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (href === 'https://cdn.example/redirect-img') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://cdn.example/final.png' },
      });
    }
    return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
  };

  const results = await searchAndDownloadImages('nebula', 2, {
    provider: 'auto',
    apiKey: '',
    fetchImpl,
    resolveHost: safeResolve,
  });

  assert.equal(results.files.length, 2);
  assert.equal(results.files[0].name, 'altair-gambar.png', 'nama berkas memakai titik ekstensi agar Discord menampilkannya');
  assert.ok(seenUrls.some((entry) => entry.href.includes('api.openverse.org') && /mature=false/.test(entry.href)));
  assert.ok(seenUrls.some((entry) => entry.href.includes('commons.wikimedia.org') && /AltairDiscordBot/.test(entry.ua ?? '')));
  assert.ok(seenUrls.some((entry) => entry.href === 'https://cdn.example/final.png'), 'redirect HTTPS publik diikuti dengan aman');
});

test('Redirect ke host privat diblokir demi keamanan SSRF', async () => {
  clearImageSearchCache();
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.includes('api.openverse.org')) {
      return new Response(JSON.stringify({
        results: [{
          thumbnail: 'https://cdn.example/evil-redirect',
          foreign_landing_url: 'https://openverse.org/image/evil',
        }],
      }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, {
      status: 302,
      headers: { location: 'https://127.0.0.1/secret.png' },
    });
  };

  const results = await searchAndDownloadImages('test', 1, {
    provider: 'openverse',
    fetchImpl,
    resolveHost: safeResolve,
  });
  assert.equal(results.files.length, 0);
});
