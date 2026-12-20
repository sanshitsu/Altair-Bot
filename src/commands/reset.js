import { resetSession } from '../services/session.js';
import { MSG } from '../ui/messages.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { createSlash } from './shared.js';

export const resetCommand = {
  data: createSlash('reset', 'Reset riwayat percakapan sesi di channel ini'),

  async execute(interaction) {
    const deleted = resetSession(interaction.guildId, interaction.channelId, interaction.user.id);
    await safeEphemeralReply(interaction, deleted ? MSG.resetDone : MSG.resetNone);
  },
};
