import { MessageFlags } from 'discord.js';
import { createTaskTicketFromInteraction } from '../handlers/taskWorkflow.js';
import { logger } from '../utils/logger.js';
import { generatePersonaText } from '../services/personaText.js';
import { addAttachmentOption, addTextOption, createSlash } from './shared.js';

const data = createSlash('task-ticket', 'Buat thread task dan pengecekan desain di altair-room');
addTextOption(data, {
  name: 'brief',
  description: 'Ringkasan brief atau instruksi pengecekan desain',
});
addAttachmentOption(data, {
  name: 'draft',
  description: 'Lampirkan gambar desain untuk pengecekan',
});

export const taskTicketCommand = {
  data,

  async execute(interaction, deps = {}) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const thread = await createTaskTicketFromInteraction(interaction, deps.taskWorkflow ?? deps);
      const confirmation = await generatePersonaText({
        prompt: 'Konfirmasikan secara singkat dan tegas sebagai Altair bahwa task desain telah dibuat. Jangan sebut tautan; kanal task akan ditampilkan terpisah.',
        fallback: 'Task desain telah saya buat.',
      }, { generate: deps.generatePersonaText });
      await interaction.editReply({
        content: `${confirmation}\n<#${thread.id}>`,
        allowedMentions: { parse: [] },
      });
    } catch (err) {
      logger.error('Gagal membuat task-ticket lewat slash command', {
        guildId: interaction.guildId,
        userId: interaction.user.id,
        error: err.message,
        stack: err.stack,
      });
      await interaction.editReply({
        content: err.message?.startsWith('Brief atau gambar') ? `⚠️ ${err.message}` : '⚠️ Task tidak dapat dibuat. Pastikan Altair memiliki izin membuat thread, mengirim pesan, dan mengunggah lampiran di altair-room.',
        allowedMentions: { parse: [] },
      });
    }
  },
};