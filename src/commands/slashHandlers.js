import { MSG } from '../ui/messages.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { findContextCommand, findSlashCommand } from './index.js';

/**
 * Meneruskan slash command ke modul perintahnya.
 *
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 */
export async function handleSlashCommand(interaction, deps = {}) {
  const command = findSlashCommand(interaction.commandName);
  if (!command) {
    await safeEphemeralReply(interaction, MSG.unknownCommand);
    return;
  }
  await command.execute(interaction, deps);
}

/**
 * Meneruskan menu konteks pesan ke modul perintahnya.
 *
 * @param {import('discord.js').MessageContextMenuCommandInteraction} interaction
 */
export async function handleContextMenuCommand(interaction, deps = {}) {
  const command = findContextCommand(interaction.commandName);
  if (!command) {
    await safeEphemeralReply(interaction, MSG.unknownCommand);
    return;
  }
  await command.execute(interaction, deps);
}

/**
 * Meneruskan permintaan autocomplete ke modul perintah (bila mendukung).
 *
 * @param {import('discord.js').AutocompleteInteraction} interaction
 */
export async function handleAutocomplete(interaction) {
  const command = findSlashCommand(interaction.commandName);
  if (typeof command?.autocomplete !== 'function') {
    try {
      await interaction.respond([]);
    } catch {
      /* abaikan */
    }
    return;
  }
  await command.autocomplete(interaction);
}
