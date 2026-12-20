import { EmbedBuilder } from 'discord.js';
import { BOT_NAME, COLORS, DISCORD_LIMITS } from '../constants.js';
import { config } from '../config.js';
import { truncate } from '../utils/format.js';
import { splitIntoChunks, splitMessage } from '../utils/splitMessage.js';
import { parseStatus } from '../utils/status.js';

/**
 * Memilih gaya tampilan jawaban.
 * - "embed" / "plain": dipaksa lewat RESPONSE_STYLE.
 * - "auto": embed untuk hasil QC/audit (ada status atau task) atau jawaban panjang; selain itu teks biasa.
 */
export function chooseStyle({ style = config.responseStyle, text = '', taskKey = null, status = null } = {}) {
  if (style === 'embed' || style === 'plain') return style;
  if (status || taskKey || text.length > 900) return 'embed';
  return 'plain';
}

/**
 * Mengubah jawaban menjadi satu atau beberapa payload pesan Discord yang selalu
 * berada dalam batas Discord (embed: 4.096 karakter, pesan biasa: 2.000 karakter).
 *
 * @param {string} text
 * @param {{
 *   title?: string | null, taskKey?: string | null, style?: string, warnings?: string[],
 *   canEmbed?: boolean, status?: { label: string, tone: string } | null,
 *   embedChunkSize?: number, chunkSize?: number,
 * }} [options]
 * @returns {Array<{ content?: string, embeds?: EmbedBuilder[], components?: any[] }>}
 */
export function buildAnswerPayloads(text, options = {}) {
  const {
    title = null,
    taskKey = null,
    style = config.responseStyle,
    warnings = [],
    canEmbed = true,
    embedChunkSize = config.embedChunkSize,
    chunkSize = config.chunkSize,
  } = options;
  const status = options.status === undefined ? parseStatus(text) : options.status;

  const warningBlock = warnings.length > 0 ? `${warnings.map((w) => `- ⚠️ ${w}`).join('\n')}\n\n` : '';
  const body = `${warningBlock}${text}`;

  const resolved = canEmbed ? chooseStyle({ style, text: body, taskKey, status }) : 'plain';

  if (resolved === 'plain') {
    return splitMessage(body, chunkSize).map((content) => ({ content }));
  }

  const chunks = splitIntoChunks(body, embedChunkSize, {
    maxLimit: DISCORD_LIMITS.embedDescription - 96,
    reserve: 60,
  });
  const color = status ? COLORS[status.tone] ?? COLORS.neutral : COLORS.neutral;

  return chunks.map((chunk, index) => {
    const embed = new EmbedBuilder().setColor(color).setDescription(chunk);

    if (index === 0 && title && !status) {
      embed.setTitle(truncate(title, DISCORD_LIMITS.embedTitle));
    }

    const footer = [];
    if (chunks.length > 1 && index < chunks.length - 1) footer.push(`Bagian ${index + 1}/${chunks.length}`);
    else if (!status) footer.push(BOT_NAME);
    if (footer.length > 0) embed.setFooter({ text: truncate(footer.join(' • '), DISCORD_LIMITS.embedFooter) });

    return { embeds: [embed] };
  });
}

/**
 * Panel informasi (bantuan, status, model) — dapat tampil sebagai embed atau teks biasa.
 *
 * @param {{ title: string, lines: string[], color?: number }} panel
 * @param {boolean} asEmbed
 */
export function buildPanelPayload({ title, lines, color = COLORS.neutral }, asEmbed = true) {
  if (!asEmbed) {
    return { content: truncate([title, ...lines].join('\n'), DISCORD_LIMITS.content) };
  }

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(truncate(title, DISCORD_LIMITS.embedTitle))
    .setDescription(truncate(lines.join('\n'), DISCORD_LIMITS.embedDescription - 96))
    .setFooter({ text: BOT_NAME });
  return { embeds: [embed] };
}
