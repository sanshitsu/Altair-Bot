import { REST, Routes } from 'discord.js';
import { config } from '../src/config.js';
import { getAllCommandsData } from '../src/commands/index.js';

/**
 * Registrasi manual slash command + menu konteks Altair.
 *
 * Pemakaian:
 *   npm run deploy-commands                  -> otomatis: guild jika DISCORD_GUILD_ID diisi, selain itu global
 *   npm run deploy-commands -- --guild       -> paksa ke server (butuh DISCORD_GUILD_ID)
 *   npm run deploy-commands -- --global      -> paksa global
 *   npm run deploy-commands -- --clear-guild -> hapus semua perintah di server (mis. duplikat lama)
 *   npm run deploy-commands -- --clear-global-> hapus semua perintah global
 */

const args = new Set(process.argv.slice(2));
const token = config.discordToken;

if (!token) {
  console.error('❌ DISCORD_TOKEN belum diatur di file .env');
  process.exit(1);
}

/** ID aplikasi dapat diturunkan dari token (bagian pertama token adalah ID bot dalam base64). */
function resolveClientId() {
  if (config.discordClientId) return config.discordClientId;
  try {
    const derived = Buffer.from(token.split('.')[0], 'base64').toString('utf-8');
    return /^\d{15,25}$/.test(derived) ? derived : '';
  } catch {
    return '';
  }
}

const clientId = resolveClientId();
const guildId = config.discordGuildId;

if (!clientId) {
  console.error('❌ DISCORD_CLIENT_ID tidak ditemukan dan tidak dapat diturunkan dari token.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);

async function deploy() {
  try {
    if (args.has('--clear-guild')) {
      if (!guildId) throw new Error('DISCORD_GUILD_ID belum diatur.');
      await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: [] });
      console.log(`🧹 Semua perintah di server ${guildId} dihapus.`);
      return;
    }

    if (args.has('--clear-global')) {
      await rest.put(Routes.applicationCommands(clientId), { body: [] });
      console.log('🧹 Semua perintah global dihapus.');
      return;
    }

    const commands = getAllCommandsData();
    const useGuild = args.has('--guild') || (!args.has('--global') && Boolean(guildId));

    console.log(`Mengunggah ${commands.length} perintah Altair ke Discord...`);

    if (useGuild) {
      if (!guildId) throw new Error('DISCORD_GUILD_ID belum diatur untuk mode --guild.');
      console.log(`Target: server ${guildId} (instan)`);
      await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: commands });
      console.log('✅ Berhasil mendaftarkan perintah ke server.');
    } else {
      console.log('Target: global (semua server)');
      await rest.put(Routes.applicationCommands(clientId), { body: commands });
      console.log('✅ Berhasil mendaftarkan perintah secara global.');
    }
  } catch (error) {
    console.error('❌ Gagal mendaftarkan perintah:', error?.message ?? error);
    process.exit(1);
  }
}

deploy();
