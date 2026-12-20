import { PermissionFlagsBits } from 'discord.js';
import { config } from '../config.js';

/**
 * Memeriksa apakah pemanggil (Message atau Interaction) berhak menjalankan aksi administratif.
 *
 * Urutan pemeriksaan:
 * 1. ID pengguna ada di ADMIN_USER_IDS,
 * 2. pemilik server,
 * 3. izin Administrator (untuk Interaction memakai `memberPermissions` yang dihitung Discord),
 * 4. salah satu role ada di ADMIN_ROLE_IDS.
 *
 * @param {import('discord.js').Message | import('discord.js').CommandInteraction | any} target
 * @returns {Promise<boolean>}
 */
export async function isAdmin(target) {
  if (!target) return false;

  const inGuild = typeof target.inGuild === 'function' ? target.inGuild() : Boolean(target.guild);
  if (!inGuild || !target.guild) return false;

  const userId = target.author?.id || target.user?.id;
  if (!userId) return false;

  if (config.adminUserIds?.includes(userId)) return true;

  // Pemilik server otomatis lolos
  if (target.guild.ownerId && target.guild.ownerId === userId) return true;

  // Izin yang dihitung Discord untuk interaksi (paling andal)
  if (typeof target.memberPermissions?.has === 'function' && target.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    return true;
  }

  // Gunakan member dari cache atau fetch
  let member = target.member;
  if (!member && target.guild?.members?.fetch) {
    member = await target.guild.members.fetch(userId).catch(() => null);
  }

  // `permissions` bisa berupa string pada member API mentah; hanya PermissionsBitField yang punya `has`
  if (typeof member?.permissions?.has === 'function' && member.permissions.has(PermissionFlagsBits.Administrator)) {
    return true;
  }

  if (config.adminRoleIds?.length > 0) {
    const roles = member?.roles?.cache;
    if (roles && typeof roles.has === 'function' && config.adminRoleIds.some((roleId) => roles.has(roleId))) {
      return true;
    }
  }

  return false;
}
