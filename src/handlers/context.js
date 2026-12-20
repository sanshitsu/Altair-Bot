import { UserFacingError } from '../errors.js';
import { detectTaskFromChannelName } from '../services/prompt.js';
import { truncate } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/** "#nama-channel" untuk blok [KONTEKS]. */
export function channelLabel(channel) {
  return channel?.name ? `#${channel.name}` : 'Unknown Channel';
}

/** Mengenali task dari nama channel (atau channel induk bila berada di dalam thread). */
export function detectTaskFromChannel(channel) {
  return detectTaskFromChannelName(channel?.name) ?? detectTaskFromChannelName(channel?.parent?.name);
}

export function scopeFromMessage(message) {
  return {
    guildId: message.guildId ?? null,
    channelId: message.channelId,
    userId: message.author.id,
    authorName: message.member?.displayName || message.author.username,
  };
}

export function scopeFromInteraction(interaction) {
  return {
    guildId: interaction.guildId ?? null,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    authorName: interaction.member?.displayName || interaction.user.username,
  };
}

/**
 * Catatan ringkas untuk riwayat percakapan (bukan prompt lengkap), mis.
 * "[/kolase] | jenis: Kolase Multi-Produk | catatan: ... [gambar: draft.png]"
 *
 * @param {string} commandLabel
 * @param {Array<[string, string | null | undefined]>} entries
 * @param {Array<{ filename?: string }>} images
 */
export function buildSessionNote(commandLabel, entries = [], images = []) {
  const parts = [commandLabel];
  for (const [key, value] of entries) {
    if (value) parts.push(`${key}: ${truncate(String(value), 200)}`);
  }
  let note = parts.join(' | ');
  if (images.length > 0) {
    note += ` ${images.map((img) => `[gambar: ${img.filename ?? 'gambar'}]`).join(' ')}`;
  }
  return note;
}

/** Mencatat kegagalan dengan tingkat yang sesuai (kesalahan pengguna tidak perlu stack trace). */
export function logFailure(message, err, meta = {}) {
  if (err instanceof UserFacingError) {
    logger.warn(message, { ...meta, error: err.message });
    return;
  }
  logger.error(message, {
    ...meta,
    kind: err?.kind,
    status: err?.status,
    error: err?.message ?? String(err),
    stack: err?.stack,
  });
}
