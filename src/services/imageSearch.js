import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { config } from '../config.js';
import { UserFacingError } from '../errors.js';

const MAX_QUERY_CHARS = 200;
const DEFAULT_COUNT = 1;
const MAX_COUNT = 10;
const MAX_CACHE_ENTRIES = 100;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const BOT_USER_AGENT = 'AltairDiscordBot/2.1 (+https://github.com/Altair-Discord-Bot)';
const SUPPORTED_IMAGE_PROVIDERS = new Set(['auto', 'brave', 'openverse', 'wikimedia', 'wikipedia']);

const resultCache = new Map();
let cachedBytes = 0;

export const IMAGE_SEARCH_FUNCTION = Object.freeze({
  name: 'cari_gambar',
  description:
    'Cari dan unduh gambar/foto yang sudah ada di internet sesuai permintaan pencarian visual eksplisit pengguna (mis. cari gambar/referensi/foto). JANGAN gunakan fungsi ini jika pengguna meminta dibuatkan/digambarkan/di-generate gambar baru (gunakan buat_gambar untuk itu). Tolak konten seksual eksplisit, gore, atau foto/informasi privat orang biasa. Gunakan kata kunci spesifik dan ringkas (bahasa Inggris sangat dianjurkan agar hasil internet lebih luas & akurat). Jumlah 1–10; jika pengguna meminta lebih dari 10, panggil beberapa kali dengan maksimal 10 tiap panggilan. Tulis pengantar singkat tanpa mengklaim gambar telah terkirim.',
  parameters: {
    type: 'OBJECT',
    properties: {
      query: { type: 'STRING', description: 'Kata kunci gambar yang spesifik; bahasa Inggris dianjurkan untuk hasil lebih akurat.' },
      jumlah: { type: 'INTEGER', description: 'Jumlah hasil yang diminta, dari 1 sampai 10; bawaan 1.' },
    },
    required: ['query'],
  },
});

const PROHIBITED_QUERY = /\b(?:porn(?:ographic)?|porno(?:grafi)?|explicit\s+sex|sexually?\s+explicit|konten\s+seksual|nude|nudes|telanjang|bugil|hentai|child\s*porn|gore|darah|mayat|graphic\s+violence|dismember(?:ment)?|decapitat(?:ion|ed)|potongan\s+tubuh|foto\s+(?:pribadi|intim)|gambar\s+intim|orang\s+biasa|private\s+(?:person|individual)|ordinary\s+person|dox(?:x)?|alamat\s+rumah|nomor\s+telepon)\b|foto.{0,40}(?:tanpa\s+izin|pribadi|rahasia)/i;

function normalizeQuery(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new UserFacingError('Kata kunci gambar belum tersedia.');
  }
  const term = query.trim().replace(/\s+/g, ' ');
  if (term.length > MAX_QUERY_CHARS) {
    throw new UserFacingError(`Kata kunci gambar maksimal ${MAX_QUERY_CHARS} karakter.`);
  }
  if (PROHIBITED_QUERY.test(term)) {
    throw new UserFacingError('Saya tidak akan mencari gambar seksual eksplisit, gore, atau materi yang melanggar privasi seseorang.');
  }
  return term;
}

function validateCount(count) {
  if (count === undefined || count === null) return DEFAULT_COUNT;
  const value = Number(count);
  if (!Number.isInteger(value) || value < 1 || value > MAX_COUNT) {
    throw new UserFacingError('Jumlah gambar harus berupa bilangan bulat dari 1 sampai 10.');
  }
  return value;
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function isPrivateAddress(address) {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (
        b === 168 ||
        (b === 0 && (octets[2] === 0 || octets[2] === 2)) ||
        (b === 88 && octets[2] === 99)
      )) ||
      (a === 198 && ((b === 18 || b === 19) || (b === 51 && octets[2] === 100))) ||
      (a === 203 && b === 0 && octets[2] === 113);
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::' || normalized === '::1' ||
      normalized.startsWith('::ffff:') || normalized.startsWith('2001:db8:') ||
      normalized.startsWith('fc') || normalized.startsWith('fd') ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb') ||
      normalized.startsWith('ff');
  }
  return true;
}

async function assertPublicHttpsUrl(url, resolveHost) {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Host privat tidak diizinkan.');
  }
  const addresses = isIP(host) ? [{ address: host }] : await resolveHost(host);
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('Alamat gambar tidak dapat diverifikasi sebagai host publik.');
  }
}

async function fetchBraveResults(query, count, { fetchImpl, apiKey, timeoutMs }) {
  if (!apiKey) {
    throw new UserFacingError('Pencarian gambar belum dikonfigurasi. Minta administrator memeriksa akses layanan pencarian.');
  }

  const url = new URL('https://api.search.brave.com/res/v1/images/search');
  url.search = new URLSearchParams({ q: query, count: String(count), safesearch: 'strict' });
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UserFacingError('Pencarian gambar melewati batas waktu atau tidak dapat dijangkau.');
  }

  if (response.status === 401 || response.status === 403) {
    throw new UserFacingError('Kunci pencarian gambar ditolak. Minta administrator memeriksa konfigurasi layanan.');
  }
  if (response.status === 429) {
    throw new UserFacingError('Kuota pencarian gambar sedang habis. Coba lagi setelah layanan pulih.');
  }
  if (!response.ok) {
    throw new UserFacingError('Layanan pencarian gambar gagal merespons. Coba lagi nanti.');
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new UserFacingError('Layanan pencarian gambar mengirim respons yang tidak dapat dibaca.');
  }

  return (data?.results ?? [])
    .map((item) => ({
      imageUrl: item?.properties?.url ?? item?.url,
      sourceUrl: item?.page_fetched ?? (
        item?.meta_url?.scheme && item?.meta_url?.hostname
          ? `${item.meta_url.scheme}://${item.meta_url.hostname}${item.meta_url.path ?? ''}`
          : item?.sourceUrl
      ),
    }))
    .filter((item) => safeHttpsUrl(item.imageUrl) && safeHttpsUrl(item.sourceUrl))
    .slice(0, count);
}

async function fetchOpenverseResults(query, count, { fetchImpl, timeoutMs }) {
  const url = new URL('https://api.openverse.org/v1/images/');
  url.search = new URLSearchParams({
    q: query,
    page_size: String(Math.min(20, Math.max(count, 4))),
    mature: 'false',
  });
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': BOT_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UserFacingError('Pencarian gambar Openverse melewati batas waktu atau tidak dapat dijangkau.');
  }
  if (!response.ok) {
    throw new UserFacingError('Layanan pencarian gambar Openverse gagal merespons. Coba lagi nanti.');
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new UserFacingError('Layanan pencarian gambar Openverse mengirim respons yang tidak dapat dibaca.');
  }

  return (data?.results ?? [])
    .map((item) => ({
      imageUrl: item?.thumbnail || item?.url,
      sourceUrl: item?.foreign_landing_url || item?.url,
    }))
    .filter((item) => safeHttpsUrl(item.imageUrl) && safeHttpsUrl(item.sourceUrl))
    .slice(0, count);
}

async function fetchWikimediaResults(query, count, { fetchImpl, timeoutMs }) {
  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.search = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: `filetype:bitmap ${query}`,
    gsrnamespace: '6',
    gsrlimit: String(count),
    prop: 'imageinfo',
    iiprop: 'url',
    iiurlwidth: '900',
    format: 'json',
  });
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': BOT_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UserFacingError('Pencarian gambar melewati batas waktu atau tidak dapat dijangkau.');
  }
  if (!response.ok) throw new UserFacingError('Layanan pencarian gambar gagal merespons. Coba lagi nanti.');

  let data;
  try {
    data = await response.json();
  } catch {
    throw new UserFacingError('Layanan pencarian gambar mengirim respons yang tidak dapat dibaca.');
  }
  return Object.values(data?.query?.pages ?? [])
    .map((page) => ({
      imageUrl: page?.imageinfo?.[0]?.thumburl ?? page?.imageinfo?.[0]?.url,
      sourceUrl: page?.imageinfo?.[0]?.descriptionurl,
    }))
    .filter((item) => safeHttpsUrl(item.imageUrl) && safeHttpsUrl(item.sourceUrl))
    .slice(0, count);
}

async function fetchWikipediaPageImages(query, count, { fetchImpl, timeoutMs, lang = 'en' }) {
  const host = lang === 'id' ? 'id.wikipedia.org' : 'en.wikipedia.org';
  const url = new URL(`https://${host}/w/api.php`);
  url.search = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: query,
    gsrlimit: String(Math.min(10, Math.max(count, 4))),
    prop: 'pageimages|info',
    piprop: 'thumbnail|original',
    pithumbsize: '900',
    inprop: 'url',
    format: 'json',
  });
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': BOT_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UserFacingError('Pencarian gambar Wikipedia melewati batas waktu atau tidak dapat dijangkau.');
  }
  if (!response.ok) {
    throw new UserFacingError('Layanan pencarian gambar Wikipedia gagal merespons. Coba lagi nanti.');
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new UserFacingError('Layanan pencarian gambar Wikipedia mengirim respons yang tidak dapat dibaca.');
  }

  return Object.values(data?.query?.pages ?? [])
    .sort((a, b) => (a?.index ?? 999) - (b?.index ?? 999))
    .map((page) => ({
      imageUrl: page?.thumbnail?.source ?? page?.original?.source,
      sourceUrl: page?.fullurl,
    }))
    .filter((item) => safeHttpsUrl(item.imageUrl) && safeHttpsUrl(item.sourceUrl))
    .slice(0, count);
}

function mergeCandidates(lists, limit) {
  const seen = new Set();
  const merged = [];
  const maxLen = Math.max(0, ...lists.map((list) => list.length));
  for (let i = 0; i < maxLen && merged.length < limit; i++) {
    for (const list of lists) {
      const item = list[i];
      if (!item) continue;
      const key = item.imageUrl.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}

async function fetchAutoResults(query, count, { fetchImpl, apiKey, timeoutMs }) {
  // Jika Brave API key tersedia, prioritaskan Brave terlebih dahulu.
  if (apiKey) {
    try {
      const braveCandidates = await fetchBraveResults(query, count, { fetchImpl, apiKey, timeoutMs });
      if (braveCandidates.length >= count) return braveCandidates.slice(0, count);
      const openCandidates = await fetchOpenWebCandidates(query, count, { fetchImpl, timeoutMs });
      return mergeCandidates([braveCandidates, openCandidates], count);
    } catch {
      // Lanjutkan ke sumber publik gratis jika Brave sedang limit atau gangguan.
    }
  }

  const candidates = await fetchOpenWebCandidates(query, count, { fetchImpl, timeoutMs });
  return candidates;
}

async function fetchOpenWebCandidates(query, count, { fetchImpl, timeoutMs }) {
  const perSource = Math.min(MAX_COUNT, Math.max(count, 3));
  const settled = await Promise.allSettled([
    fetchOpenverseResults(query, perSource, { fetchImpl, timeoutMs }),
    fetchWikimediaResults(query, perSource, { fetchImpl, timeoutMs }),
    fetchWikipediaPageImages(query, perSource, { fetchImpl, timeoutMs, lang: 'en' }),
    fetchWikipediaPageImages(query, perSource, { fetchImpl, timeoutMs, lang: 'id' }),
  ]);

  const fulfilledLists = settled
    .filter((entry) => entry.status === 'fulfilled')
    .map((entry) => entry.value);

  if (fulfilledLists.length === 0) {
    const firstErr = settled.find((entry) => entry.status === 'rejected')?.reason;
    throw firstErr instanceof UserFacingError
      ? firstErr
      : new UserFacingError('Layanan pencarian gambar internet sedang tidak dapat dijangkau. Coba lagi nanti.');
  }

  return mergeCandidates(fulfilledLists, Math.min(MAX_COUNT + 2, Math.max(count + 2, count)));
}

async function readBoundedBody(response, limit) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new Error('Gambar melampaui batas unggah server.');
  }

  if (!response.body?.getReader) {
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > limit) throw new Error('Gambar melampaui batas unggah server.');
    return data;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error('Gambar melampaui batas unggah server.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchImageWithSafeRedirects(initialUrl, { fetchImpl, timeoutMs, resolveHost }) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHttpsUrl(currentUrl, resolveHost);
    const response = await fetchImpl(currentUrl, {
      headers: { Accept: 'image/*', 'User-Agent': BOT_USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw new Error('Pengalihan tautan gambar tidak didukung.');
      }
      const nextUrl = safeHttpsUrl(new URL(location, currentUrl).href);
      if (!nextUrl) {
        throw new Error('Tautan pengalihan gambar tidak aman.');
      }
      currentUrl = nextUrl;
      continue;
    }
    return { response, finalUrl: currentUrl };
  }
  throw new Error('Pengalihan tautan gambar terlalu banyak.');
}

async function downloadCandidate(candidate, { fetchImpl, timeoutMs, maxUploadBytes, resolveHost }) {
  const imageUrl = safeHttpsUrl(candidate.imageUrl);
  const sourceUrl = safeHttpsUrl(candidate.sourceUrl);
  if (!imageUrl || !sourceUrl) return { candidate, error: 'Tautan hasil tidak aman.' };

  try {
    await assertPublicHttpsUrl(imageUrl, resolveHost);
    await assertPublicHttpsUrl(sourceUrl, resolveHost);
  } catch {
    return { candidate: null, error: 'Tautan hasil tidak aman.' };
  }

  try {
    const { response, finalUrl } = await fetchImageWithSafeRedirects(imageUrl, {
      fetchImpl,
      timeoutMs,
      resolveHost,
    });
    const contentType = (response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!response.ok || !contentType.startsWith('image/')) {
      throw new Error('Sumber tidak mengirim berkas gambar yang valid.');
    }
    const buffer = await readBoundedBody(response, maxUploadBytes);
    if (!buffer.length) throw new Error('Berkas gambar kosong.');
    const extension = ({
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/avif': 'avif',
    })[contentType] ?? 'jpg';
    return {
      candidate: { imageUrl: finalUrl.href, sourceUrl: sourceUrl.href },
      file: {
        buffer,
        contentType,
        name: `altair-gambar.${extension}`,
        imageUrl: finalUrl.href,
        sourceUrl: sourceUrl.href,
      },
    };
  } catch (error) {
    return {
      candidate: { imageUrl: imageUrl.href, sourceUrl: sourceUrl.href },
      error: error.message,
    };
  }
}

function getCached(key, now) {
  const entry = resultCache.get(key);
  if (!entry || entry.expiresAt <= now) {
    if (entry) cachedBytes -= entry.size;
    resultCache.delete(key);
    return null;
  }
  resultCache.delete(key);
  resultCache.set(key, entry);
  return {
    query: entry.results.query,
    files: entry.results.files.map((file) => ({ ...file })),
    fallbacks: entry.results.fallbacks.map((candidate) => ({ ...candidate })),
  };
}

function setCached(key, results, expiresAt) {
  const size = results.files.reduce((total, file) => total + file.buffer.length, 0);
  if (size > MAX_CACHE_BYTES) return;
  const previous = resultCache.get(key);
  if (previous) cachedBytes -= previous.size;
  resultCache.delete(key);
  resultCache.set(key, { results, expiresAt, size });
  cachedBytes += size;
  while (resultCache.size > MAX_CACHE_ENTRIES || cachedBytes > MAX_CACHE_BYTES) {
    const oldestKey = resultCache.keys().next().value;
    const oldest = resultCache.get(oldestKey);
    resultCache.delete(oldestKey);
    cachedBytes -= oldest.size;
  }
}

export async function searchAndDownloadImages(query, count, options = {}) {
  const term = normalizeQuery(query);
  const amount = validateCount(count);
  const providerName = String(options.provider ?? config.imageSearchProvider ?? 'brave').trim().toLowerCase();
  if (!SUPPORTED_IMAGE_PROVIDERS.has(providerName)) {
    throw new UserFacingError(`Provider pencarian gambar "${providerName}" belum didukung.`);
  }

  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? config.imageSearchTimeoutMs;
  const cacheTtlMs = options.cacheTtlMs ?? config.imageSearchCacheTtlMs;
  const maxUploadBytes = options.maxUploadBytes ?? config.imageSearchMaxUploadBytes;
  const key = `${providerName}:${term.toLowerCase()}:${amount}:${maxUploadBytes}`;
  const cached = cacheTtlMs > 0 ? getCached(key, now()) : null;
  if (cached) return cached;

  let candidates;
  if (providerName === 'brave') {
    candidates = await fetchBraveResults(term, amount, {
      fetchImpl,
      apiKey: options.apiKey ?? config.imageSearchApiKey,
      timeoutMs,
    });
  } else if (providerName === 'openverse') {
    candidates = await fetchOpenverseResults(term, amount, { fetchImpl, timeoutMs });
  } else if (providerName === 'wikimedia') {
    candidates = await fetchWikimediaResults(term, amount, { fetchImpl, timeoutMs });
  } else if (providerName === 'wikipedia') {
    candidates = await fetchWikipediaPageImages(term, amount, { fetchImpl, timeoutMs, lang: 'en' });
  } else {
    candidates = await fetchAutoResults(term, amount, {
      fetchImpl,
      apiKey: options.apiKey ?? config.imageSearchApiKey,
      timeoutMs,
    });
  }

  const resolveHost = options.resolveHost ?? ((host) => lookup(host, { all: true, verbatim: true }));
  const outcomes = await Promise.all(candidates.map((candidate) =>
    downloadCandidate(candidate, { fetchImpl, timeoutMs, maxUploadBytes, resolveHost })
  ));
  const downloadedFiles = outcomes.flatMap((outcome) => (outcome.file ? [outcome.file] : [])).slice(0, amount);
  const remaining = Math.max(0, amount - downloadedFiles.length);
  const fallbacks = outcomes
    .filter((outcome) => !outcome.file && outcome.candidate)
    .map((outcome) => outcome.candidate)
    .slice(0, remaining);
  const results = {
    query: term,
    files: downloadedFiles,
    fallbacks,
  };
  if (cacheTtlMs > 0) setCached(key, results, now() + cacheTtlMs);
  return results;
}

export function clearImageSearchCache() {
  resultCache.clear();
  cachedBytes = 0;
}
