import { MessageFlags } from 'discord.js';
import { createDesignTicketFromInteraction } from '../handlers/taskWorkflow.js';
import { UserFacingError } from '../errors.js';
import { generatePersonaText } from '../services/personaText.js';
import { logger } from '../utils/logger.js';
import { addAttachmentOption, addTextOption, createSlash } from './shared.js';

function makeDesignTicketCommand({ name, description, ticketType, textOption, attachmentOption }) {
  const data = createSlash(name, description);
  addTextOption(data, {
    name: textOption,
    description: ticketType === 'Task' ? 'Instruksi tugas desain' : 'Catatan desain yang ingin dicek',
    required: true,
  });
  addAttachmentOption(data, {
    name: attachmentOption,
    description: ticketType === 'Task' ? 'Lampiran referensi atau aset' : 'Lampirkan gambar desain untuk QC',
  });
  addTextOption(data, {
    name: 'deadline',
    description: 'Tenggat waktu revisi atau pengerjaan',
  });

  return {
    data,

    async execute(interaction, deps = {}) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const thread = await createDesignTicketFromInteraction(interaction, {
          textOption,
          attachmentOption,
          ticketType,
          deps: deps.taskWorkflow ?? deps,
        });
        const url = `https://discord.com/channels/${interaction.guildId}/${thread.id}`;
        const confirmation = await generatePersonaText({
          prompt: `Konfirmasikan secara singkat dan tegas sebagai Altair bahwa tiket ${ticketType === 'Task' ? 'task desain' : 'QC desain'} telah dibuat. Jangan sertakan tautan; tautan tiket akan ditampilkan terpisah.`,
          fallback: `Tiket ${ticketType === 'Task' ? 'task' : 'QC desain'} telah saya buat.`,
        }, { generate: deps.generatePersonaText });
        await interaction.editReply({
          content: `${confirmation}\n[Buka thread tiket](${url})`,
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        logger.error(`Gagal membuat tiket lewat /${name}`, {
          guildId: interaction.guildId,
          userId: interaction.user.id,
          error: err.message,
          stack: err.stack,
        });
        await interaction.editReply({
          content: err instanceof UserFacingError
            ? `⚠️ ${err.message}`
            : '⚠️ Tiket tidak dapat dibuat. Pastikan Altair dapat mengakses channel altair-room dan membuat thread.',
          allowedMentions: { parse: [] },
        });
      }
    },
  };
}

export const cekDesainCommand = makeDesignTicketCommand({
  name: 'cek-desain',
  description: 'Buat tiket QC desain di altair-room',
  ticketType: 'Cek Desain',
  textOption: 'catatan',
  attachmentOption: 'file_desain',
});

export const buatTaskCommand = makeDesignTicketCommand({
  name: 'buat-task',
  description: 'Buat tiket pembagian tugas desain di altair-room',
  ticketType: 'Task',
  textOption: 'brief',
  attachmentOption: 'referensi',
});
