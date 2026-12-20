import { handleAutocomplete, handleContextMenuCommand, handleSlashCommand } from '../commands/slashHandlers.js';
import { handleButton } from '../handlers/buttons.js';
import { handleD2DInteraction } from '../handlers/d2d.js';
import { logFailure } from '../handlers/context.js';
import { handleTaskInteraction } from '../handlers/taskWorkflow.js';
import { MSG, describeError } from '../ui/messages.js';
import { safeEphemeralReply } from '../ui/responder.js';

/**
 * Router untuk seluruh jenis interaksi Discord:
 * slash command, menu konteks pesan, tombol, dan autocomplete.
 * Kegagalan apa pun berakhir dengan pesan ramah — tidak pernah "diam" tanpa respons.
 *
 * @param {import('discord.js').Interaction} interaction
 */
export async function onInteractionCreate(interaction, deps = {}) {
  if (!interaction) return;

  try {
    if (interaction.isAutocomplete?.()) {
      await handleAutocomplete(interaction);
      return;
    }

    const isSlash = interaction.isChatInputCommand?.();
    const isContext = interaction.isMessageContextMenuCommand?.();
    const isButton = interaction.isButton?.();
    const isUserSelect = interaction.isUserSelectMenu?.();
    const isStringSelect = interaction.isStringSelectMenu?.();
    const isModalSubmit = interaction.isModalSubmit?.();
    if (!isSlash && !isContext && !isButton && !isUserSelect && !isStringSelect && !isModalSubmit) return;

    // Altair hanya melayani di dalam server
    if (typeof interaction.inGuild === 'function' && !interaction.inGuild()) {
      await safeEphemeralReply(interaction, MSG.guildOnly);
      return;
    }

    if (isSlash) {
      await handleSlashCommand(interaction, deps);
    } else if (isContext) {
      await handleContextMenuCommand(interaction, deps);
    } else if (isButton || isUserSelect || isStringSelect || isModalSubmit) {
      const d2dHandled = await handleD2DInteraction(interaction, deps);
      if (d2dHandled) return;

      if (isModalSubmit || isStringSelect) return;
      const handled = await handleTaskInteraction(interaction, deps);
      if (!handled && isButton) await handleButton(interaction, deps);
    }
  } catch (err) {
    logFailure('Error tak tertangani di interactionCreate', err, {
      userId: interaction.user?.id,
      command: interaction.commandName ?? interaction.customId,
    });
    await safeEphemeralReply(interaction, describeError(err));
  }
}
