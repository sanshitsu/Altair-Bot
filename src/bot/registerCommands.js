import { config } from '../config.js';
import { getAllCommandsData } from '../commands/index.js';
import { logger } from '../utils/logger.js';

/**
 * Sinkronisasi slash command + menu konteks ke Discord.
 *
 * - Jika DISCORD_GUILD_ID diisi → hanya ke server tersebut (instan, cocok untuk pengujian).
 * - Jika kosong → global (semua server; propagasi bisa memakan waktu beberapa saat).
 *
 * Tidak lagi mendaftarkan ke kedua lingkup sekaligus, karena itu membuat setiap perintah
 * muncul ganda di server pengujian.
 *
 * @param {import('discord.js').Client<true>} client
 * @param {{ guildId?: string }} [options]
 * @returns {Promise<{ scope: 'guild' | 'global', count: number, guildId?: string }>}
 */
export async function registerCommands(client, { guildId = config.discordGuildId } = {}) {
  const data = getAllCommandsData();

  if (guildId) {
    const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));

    if (guild) {
      await guild.commands.set(data);
      logger.info(`✅ ${data.length} perintah terdaftar ke server (guild: ${guildId})`);
      return { scope: 'guild', count: data.length, guildId };
    }

    logger.warn('DISCORD_GUILD_ID tidak ditemukan di daftar server Altair; beralih ke pendaftaran global', { guildId });
  }

  await client.application.commands.set(data);
  logger.info(`✅ ${data.length} perintah terdaftar secara global`);
  return { scope: 'global', count: data.length };
}
