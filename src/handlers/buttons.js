import { ACTIONS, parseCustomId } from '../ui/components.js';
import { MSG } from '../ui/messages.js';
import { replyStore } from '../ui/replyStore.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { runLlmInteraction } from './llmInteraction.js';

/**
 * Menangani klik tombol aksi di bawah jawaban Altair.
 *
 * @param {import('discord.js').ButtonInteraction} interaction
 * @returns {Promise<boolean>} true jika tombol ini milik Altair
 */
export async function handleButton(interaction, deps = {}) {
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) return false;

  const entry = replyStore.get(parsed.token);
  if (!entry) {
    await safeEphemeralReply(interaction, MSG.buttonExpired);
    return true;
  }

  if (entry.ownerId !== interaction.user.id) {
    await safeEphemeralReply(interaction, MSG.buttonNotOwner);
    return true;
  }

  if (parsed.action === ACTIONS.CHECKLIST) {
    await runLlmInteraction(interaction, {
      label: 'button:checklist',
      deps,
      buildRequest: async () => ({
        taskKey: entry.taskKey,
        promptText: MSG.followUpChecklist,
        images: [],
        history: entry.history,
        topicMemory: entry.topicMemory,
        extraMessages: [
          { role: 'user', text: entry.promptText },
          { role: 'assistant', text: entry.answerText },
        ],
        sessionNote: '[tombol] checklist revisi dari hasil sebelumnya',
        saveSession: true,
        title: entry.title ? `${entry.title} — Checklist Revisi` : 'Checklist Revisi',
      }),
    });
    return true;
  }

  return true;
}
