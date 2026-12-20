import { UserFacingError } from '../errors.js';

const MAX_QUERY_CHARS = 200;
const RESULT_LIMIT = 5;

function cleanText(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'AltairDiscordBot/1.0 (Wikimedia search)' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new UserFacingError(`Pencarian internet gagal (HTTP ${response.status}). Coba lagi nanti.`);
  }
  return response.json();
}

export async function searchWeb(query, {
  type = 'topic',
  fetchImpl = fetch,
} = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new UserFacingError('Tuliskan kata kunci yang ingin dicari.');
  }
  const term = query.trim();
  if (term.length > MAX_QUERY_CHARS) {
    throw new UserFacingError(`Kata kunci pencarian maksimal ${MAX_QUERY_CHARS} karakter.`);
  }
  if (!['topic', 'image'].includes(type)) {
    throw new TypeError(`Jenis pencarian tidak didukung: ${type}`);
  }

  const encoded = encodeURIComponent(term);
  if (type === 'image') {
    const url = new URL('https://commons.wikimedia.org/w/api.php');
    url.search = new URLSearchParams({
      action: 'query',
      generator: 'search',
      gsrsearch: `filetype:bitmap ${term}`,
      gsrnamespace: '6',
      gsrlimit: String(RESULT_LIMIT),
      prop: 'imageinfo',
      iiprop: 'url',
      iiurlwidth: '900',
      format: 'json',
    });
    const data = await fetchJson(url, fetchImpl);
    return Object.values(data.query?.pages ?? [])
      .map((page) => ({
        title: cleanText(page.title?.replace(/^File:/, '')),
        imageUrl: page.imageinfo?.[0]?.thumburl || page.imageinfo?.[0]?.url,
        sourceUrl: page.imageinfo?.[0]?.descriptionurl,
      }))
      .filter(({ imageUrl, sourceUrl }) => imageUrl && sourceUrl);
  }

  const url = `https://id.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=${RESULT_LIMIT}&format=json`;
  const data = await fetchJson(url, fetchImpl);
  return (data.query?.search ?? []).map((item) => ({
    title: cleanText(item.title),
    snippet: cleanText(item.snippet),
    url: `https://id.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
  }));
}

export function formatSearchResults(query, results, type) {
  if (!results.length) return `Tidak ada hasil ${type === 'image' ? 'gambar' : 'topik'} untuk "${query}".`;
  if (type === 'image') {
    return [
      `Hasil pencarian gambar untuk "${query}":`,
      ...results.map(({ title, imageUrl, sourceUrl }, index) =>
        `${index + 1}. **${title}**\n${imageUrl}\nSumber: ${sourceUrl}`
      ),
    ].join('\n\n').slice(0, 1900);
  }
  return [
    `Hasil pencarian topik untuk "${query}":`,
    ...results.map(({ title, snippet, url }, index) =>
      `${index + 1}. **${title}**\n${snippet}\n${url}`
    ),
  ].join('\n\n').slice(0, 1900);
}
