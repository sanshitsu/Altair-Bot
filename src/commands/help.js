import { buildHelpPayload } from '../ui/panels.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { generatePersonaText } from '../services/personaText.js';
import { createSlash } from './shared.js';

export const helpCommand = {
  data: createSlash('help', 'Tampilkan panduan singkat menggunakan Altair'),

  async execute(interaction, deps = {}) {
    const botMention = interaction.client?.user ? `<@${interaction.client.user.id}>` : '@Altair';
    const intro = await generatePersonaText({
      prompt: `Buat pengantar panduan Altair 1-2 kalimat dengan nada tegas dan lugas khas Altair dari Re:Creators (tidak puitis berlebihan). Fakta: Altair menangani percakapan, pemeriksaan desain, audit brief, diskusi konsep, hingga pengelolaan task. Pengguna memanggil Altair dengan mention ${botMention}; gambar/video draft dapat dilampirkan untuk QC. Jangan tulis daftar command karena akan ditampilkan terpisah.`,
      fallback: 'Saya Altair. Saya menangani percakapan, pemeriksaan desain, audit brief, diskusi konsep, hingga pengelolaan task.',
    }, { generate: deps.generatePersonaText });
    await safeEphemeralReply(interaction, buildHelpPayload({ botMention, intro }));
  },
};
