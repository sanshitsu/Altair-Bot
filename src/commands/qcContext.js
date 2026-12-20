import { ApplicationCommandType, ApplicationIntegrationType, ContextMenuCommandBuilder, InteractionContextType } from 'discord.js';
import { UserFacingError } from '../errors.js';
import { buildSessionNote, detectTaskFromChannel } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { processAttachmentList } from '../services/attachments.js';
import { getTaskMeta } from '../services/prompt.js';
import { MSG, unsupportedFilesText } from '../ui/messages.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { interactionHeader } from './shared.js';

/**
 * Menu konteks pesan: klik kanan sebuah pesan → Aplikasi → "QC Gambar Ini".
 * Task dikenali otomatis dari nama channel (kolase-task, offset-printing, dst.).
 */
export const qcContextCommand = {
  data: new ContextMenuCommandBuilder()
    .setName('QC Gambar Ini')
    .setType(ApplicationCommandType.Message)
    .setContexts(InteractionContextType.Guild)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall),

  /** @param {import('discord.js').MessageContextMenuCommandInteraction} interaction */
  async execute(interaction, deps = {}) {
    const target = interaction.targetMessage;
    const attachments = target?.attachments?.size > 0 ? [...target.attachments.values()] : [];

    if (attachments.length === 0) {
      await safeEphemeralReply(interaction, MSG.noImageInMessage);
      return;
    }

    await runLlmInteraction(interaction, {
      deps,
      label: 'context:qc',
      buildRequest: async () => {
        const processed = await processAttachmentList(attachments);

        if (processed.images.length === 0) {
          throw new UserFacingError(MSG.noUsableImage.replace(/^⚠️\s*/, ''));
        }

        const taskKey = detectTaskFromChannel(interaction.channel);
        const meta = getTaskMeta(taskKey);
        const targetAuthor = target.member?.displayName || target.author?.username || 'User';
        const targetText = target.content?.trim();

        const lines = [interactionHeader(interaction)];
        if (meta) lines.push(`[TASK KHUSUS: ${meta.name}]`);
        lines.push(processed.metadataBlock);
        lines.push('[PESAN]\n(User meminta QC / review terhadap lampiran gambar di atas)');
        lines.push(`[PESAN YANG DI-QC] (dari ${targetAuthor}):\n${targetText || '(Pesan hanya berisi lampiran media)'}`);

        return {
          taskKey,
          promptText: lines.join('\n\n'),
          images: processed.images,
          imageRefs: processed.imageRefs,
          warnings: [
            ...processed.errors,
            ...(processed.unsupportedFiles.length > 0 ? [unsupportedFilesText(processed.unsupportedFiles)] : []),
          ],
          sessionNote: buildSessionNote(`[QC Gambar Ini] pesan dari ${targetAuthor}`, [['teks', targetText]], processed.images),
          title: meta?.name ?? 'QC Gambar',
        };
      },
    });
  },
};
