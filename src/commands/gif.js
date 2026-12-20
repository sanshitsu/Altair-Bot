import {
  GIFS,
  GIF_KEYWORDS,
  buildAnimeGifSearchQuery,
  executeGifTool,
  getAltairGif,
  isAnimeTenorUrl,
  resolveAltairMood,
  searchTenorGifs,
} from '../services/gifs.js';
import { addChoiceOption, createSlash } from './shared.js';

const ALTAIR_GIF_CHOICES = [
  { name: 'Random Altair (Re:Creators)', value: 'random' },
  { name: 'Smug / Menyeringai', value: 'smug' },
  { name: 'Holopsicon / Aksi Pedang', value: 'holopsicon' },
  { name: 'Marah / Mengamuk', value: 'marah' },
  { name: 'Kaget / Terkejut', value: 'kaget' },
  { name: 'Diam / Menatap', value: 'diam' },
  { name: 'Sedih / Murung', value: 'sedih' },
  { name: 'Senang / Suka', value: 'senang' },
  { name: 'Kucing', value: 'kucing' },
  { name: 'Sok Imut', value: 'sok imut' },
  { name: 'Muncul / Sapa', value: 'muncul' },
];

const STICKER_MENTION_RE = /^(?:(?:tolong|coba|bisa)\s+)?(?:(?:kirim(?:kan)?|kasih|minta|cari(?:kan)?)\s+)?(?:stiker|sticker)\s+gif(?:\s+(?:tentang|topik|untuk|:)?\s*(.+))?$/i;
const ALTAIR_GIF_MENTION_RE = /^(?:(?:tolong|coba|bisa)\s+)?(?:(?:kirim(?:kan)?|kasih|minta|cari(?:kan)?)\s+)?gif(?:\s+(.+))?$/i;

/**
 * Mengenali perintah mention untuk GIF Altair Re:Creators atau sticker GIF berdasarkan topik.
 * @param {string} rawText
 * @returns {{ kind: 'legacy', keyword: string } | { kind: 'altair', mood: string } | { kind: 'sticker', topic: string } | null}
 */
export function parseGifMention(rawText) {
  const content = String(rawText ?? '').trim();
  if (!content) return null;

  const lower = content.toLowerCase();
  if (lower === 'random' || GIF_KEYWORDS.includes(lower)) {
    return { kind: 'legacy', keyword: lower };
  }

  const stickerMatch = content.match(STICKER_MENTION_RE);
  if (stickerMatch) {
    const topic = String(stickerMatch[1] ?? '').trim();
    return { kind: 'sticker', topic: topic || 'altair re creators' };
  }

  const gifMatch = content.match(ALTAIR_GIF_MENTION_RE);
  if (gifMatch) {
    const rest = String(gifMatch[1] ?? '').trim();
    if (!rest) return { kind: 'altair', mood: 'random' };

    const stripped = rest
      .replace(/\b(?:re:?creators?|gunpuku(?:\s+no\s+(?:himegimi|princess))?|anime)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const mood = resolveAltairMood(stripped || rest);
    if (mood) {
      return { kind: 'altair', mood };
    }
    if (/\baltair\b/i.test(rest)) {
      return { kind: 'altair', mood: 'random' };
    }
    return { kind: 'sticker', topic: rest };
  }

  return null;
}

/**
 * Menangani mention bot dengan mood GIF Altair Re:Creators atau permintaan sticker GIF.
 * @param {import('discord.js').Message} message
 * @param {{ random?: () => number, searchTenor?: typeof searchTenorGifs, fetchImpl?: typeof fetch }} [options]
 */
export async function handleGifCommand(message, { random = Math.random, searchTenor, fetchImpl } = {}) {
  const botUser = message.client?.user;
  if (!botUser || typeof message.mentions?.has !== 'function' || !message.mentions.has(botUser)) {
    return false;
  }

  const content = String(message.content ?? '')
    .replace(new RegExp(`<@!?${botUser.id}>`, 'g'), '')
    .trim();
  const parsed = parseGifMention(content);
  if (!parsed) return false;

  let url;
  if (parsed.kind === 'legacy') {
    if (parsed.keyword === 'random') {
      const index = Math.floor(random() * GIF_KEYWORDS.length);
      url = GIFS[GIF_KEYWORDS[index]];
    } else {
      url = GIFS[parsed.keyword];
    }
  } else if (parsed.kind === 'altair') {
    url = getAltairGif(parsed.mood, { random });
  } else {
    try {
      const result = await executeGifTool(
        { jenis: 'stiker', topik: parsed.topic },
        { random, ...(searchTenor ? { searchTenor } : {}), ...(fetchImpl ? { fetchImpl } : {}) }
      );
      url = result.url;
    } catch {
      url = getAltairGif('random', { random });
    }
  }

  await message.reply({
    content: url,
    allowedMentions: { parse: [] },
  });
  return true;
}

const data = createSlash('gif', 'Kirim GIF anime (Altair Re:Creators atau GIF/stiker anime sesuai topik)');
addChoiceOption(data, {
  name: 'kategori',
  description: 'Ekspresi atau adegan GIF Altair (Re:Creators)',
  required: false,
  choices: ALTAIR_GIF_CHOICES,
});
data.addStringOption((option) =>
  option
    .setName('topik')
    .setDescription('Topik GIF/stiker anime (mis. ngopi, semangat, kucing; khusus anime)')
    .setRequired(false)
    .setMinLength(1)
    .setMaxLength(100)
);
data.addBooleanOption((option) =>
  option
    .setName('stiker')
    .setDescription('Gunakan mode sticker GIF anime untuk pencarian topik (bawaan: ya)')
    .setRequired(false)
);

export const gifCommand = {
  data,

  async execute(interaction, deps = {}) {
    const kategori = interaction.options.getString('kategori');
    const topik = interaction.options.getString('topik')?.trim() || '';
    const stikerOption = interaction.options.getBoolean('stiker');
    const random = deps.random ?? Math.random;

    if (!topik) {
      const url = getAltairGif(kategori || 'random', { random });
      await interaction.reply({
        content: url,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.deferReply();
    try {
      const useSticker = stikerOption ?? true;
      let url = null;
      if (useSticker) {
        const result = await executeGifTool(
          { jenis: 'stiker', topik },
          {
            random,
            ...(deps.searchTenor ? { searchTenor: deps.searchTenor } : {}),
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          }
        );
        url = result.url;
      } else {
        const animeQuery = buildAnimeGifSearchQuery(topik);
        const results = await (deps.searchTenor ?? searchTenorGifs)(animeQuery, {
          mode: 'gif',
          limit: 8,
          animeOnly: true,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        const animeResults = (results ?? []).filter((candidate) => isAnimeTenorUrl(candidate));
        const topCount = Math.min(animeResults.length, 6);
        const pickedIndex = topCount > 0
          ? Math.min(topCount - 1, Math.max(0, Math.floor(random() * topCount)))
          : -1;
        url = (pickedIndex >= 0 ? animeResults[pickedIndex] : null) || getAltairGif(kategori || 'random', { random });
      }

      await interaction.editReply({
        content: url,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await interaction.editReply({
        content: error?.message || 'Gagal mencari GIF untuk topik tersebut.',
        allowedMentions: { parse: [] },
      });
    }
  },
};

export { GIF_KEYWORDS };
