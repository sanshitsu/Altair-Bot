import { ApplicationIntegrationType, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { config } from '../config.js';
import { DISCORD_LIMITS } from '../constants.js';
import { UserFacingError } from '../errors.js';
import { channelLabel } from '../handlers/context.js';
import { processAttachmentList } from '../services/attachments.js';
import { detectDiscordRoomKind } from '../services/channelContext.js';
import { buildContextHeader } from '../services/prompt.js';
import { tooLongText, unsupportedFilesText } from '../ui/messages.js';

/** Batas panjang opsi teks slash command (mengikuti MAX_INPUT_CHARS, maksimum Discord 6000). */
export const MAX_TEXT_OPTION = Math.min(config.maxInputChars, DISCORD_LIMITS.optionStringMax);

/**
 * Pembuat dasar slash command Altair: hanya tersedia di dalam server (guild).
 * Memakai `setContexts` / `setIntegrationTypes` (pengganti `setDMPermission` yang sudah deprecated).
 */
export function createSlash(name, description) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall);
}

/** Opsi teks bebas dengan validasi panjang di sisi Discord. */
export function addTextOption(builder, { name, description, required = false }) {
  return builder.addStringOption((option) =>
    option
      .setName(name)
      .setDescription(description)
      .setRequired(required)
      .setMinLength(1)
      .setMaxLength(MAX_TEXT_OPTION)
  );
}

export function addAttachmentOption(builder, { name = 'draft', description }) {
  return builder.addAttachmentOption((option) =>
    option.setName(name).setDescription(description).setRequired(false)
  );
}

export function addChoiceOption(builder, { name, description, required = false, choices }) {
  return builder.addStringOption((option) =>
    option.setName(name).setDescription(description).setRequired(required).addChoices(...choices)
  );
}

/** Membaca opsi teks dan memastikan tidak melebihi batas (pertahanan berlapis di sisi Altair). */
export function readText(interaction, name, required = false) {
  const value = interaction.options.getString(name, required);
  if (value && value.length > config.maxInputChars) {
    throw new UserFacingError(tooLongText(value.length, config.maxInputChars).replace(/^⚠️\s*/, ''));
  }
  return value;
}

/** Baris pembuka blok [KONTEKS] untuk interaksi. */
export function interactionHeader(interaction) {
  const authorName = interaction.member?.displayName || interaction.user.username;
  const baseHeader = buildContextHeader({
    channelName: channelLabel(interaction.channel),
    authorName,
    authorUsername: interaction.user.username,
  });
  const roomKind = detectDiscordRoomKind(interaction.channel);
  const guildName = interaction.guild?.name || interaction.guildId || '-';
  const rawTopic = String(interaction.channel?.topic || interaction.channel?.parent?.topic || '').replace(/\s+/g, ' ').trim();
  const topic = rawTopic ? (rawTopic.length > 72 ? `${rawTopic.slice(0, 71)}…` : rawTopic) : '-';
  return `${baseHeader}\n[Ctx: Server=${guildName} | ${channelLabel(interaction.channel)} (${roomKind}) | Topik: ${topic}]`;
}

/**
 * Memproses satu lampiran opsi slash command.
 *
 * @returns {Promise<{ images: any[], imageRefs: any[], metadataBlock: string, warnings: string[] }>}
 */
export async function collectAttachment(attachment) {
  if (!attachment) return { images: [], imageRefs: [], metadataBlock: '', warnings: [] };

  const processed = await processAttachmentList([attachment]);
  const warnings = [
    ...processed.errors,
    ...(processed.unsupportedFiles.length > 0 ? [unsupportedFilesText(processed.unsupportedFiles)] : []),
  ];

  return {
    images: processed.images,
    imageRefs: processed.imageRefs,
    metadataBlock: processed.metadataBlock,
    warnings,
  };
}
