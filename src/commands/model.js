import { MessageFlags } from 'discord.js';
import { config } from '../config.js';
import { isAdmin } from '../guards/adminOnly.js';
import { switchModel } from '../handlers/modelSwitch.js';
import {
  checkAntigravityHealth,
  getAntigravityQuickChoices,
  getAntigravityStatusSummary,
} from '../services/antigravityBridge.js';
import { getModelCatalog, keyPool } from '../services/llm.js';
import { generatePersonaText } from '../services/personaText.js';
import { MSG } from '../ui/messages.js';
import { buildModelPayload } from '../ui/panels.js';
import { withSafeMentions, safeEphemeralReply } from '../ui/responder.js';
import { truncate } from '../utils/format.js';
import { isValidModelName } from '../utils/parseUtility.js';
import { logFailure } from '../handlers/context.js';
import { describeError } from '../ui/messages.js';
import { createSlash } from './shared.js';

const data = createSlash('model', 'Cek status mesin AI & kunci API Altair, atau ganti model/mode (admin)');
data.addStringOption((option) =>
  option
    .setName('pilihan')
    .setDescription('Model API, antigravity:<model>, atau mode:<direct|auto|always|tool> (admin)')
    .setRequired(false)
    .setAutocomplete(true)
    .setMaxLength(100)
);

function buildDefaultModelGuidance(antigravity) {
  if (antigravity?.enabled && antigravity.mode === 'direct') {
    return `Obrolan utama saya beroperasi langsung lewat akun Gemini Pro AI (Antigravity \`${antigravity.model || 'bawaan akun'}\`); mesin API \`${config.llmModel}\` menangani QC media, tool, dan cadangan.`;
  }
  return `Saya beroperasi menggunakan model ${config.llmModel}.`;
}

export const modelCommand = {
  data,

  async execute(interaction, deps = {}) {
    const choice = interaction.options.getString('pilihan');
    const admin = await isAdmin(interaction);

    // Tanpa pilihan: tampilkan status mesin AI. Detail kunci (tersamar) hanya untuk admin.
    if (!choice) {
      let available;
      if (config.antigravityEnabled) {
        const health = await (deps.checkAntigravityHealth ?? checkAntigravityHealth)().catch(() => ({ available: null }));
        available = health?.available ?? null;
      }
      const antigravity = getAntigravityStatusSummary({ available });
      const defaultGuidance = buildDefaultModelGuidance(antigravity);
      const guidance = typeof deps.generatePersonaText === 'function'
        ? await generatePersonaText({
            prompt: `Berikan satu kalimat singkat dan tegas tentang status mesin Altair. Fakta: ${defaultGuidance}; jangan sebut detail API key.`,
            fallback: defaultGuidance,
          }, { generate: deps.generatePersonaText })
        : defaultGuidance;
      await safeEphemeralReply(
        interaction,
        buildModelPayload({
          provider: config.llmProvider,
          model: config.llmModel,
          qcModel: config.llmQcModel,
          poolStatus: keyPool.getStatus(config.llmModel),
          catalog: getModelCatalog(),
          admin,
          guidance,
          antigravity,
          antigravityChoices: getAntigravityQuickChoices(config.antigravityEnabled),
          fallbackProviders: config.fallbackProviders,
          imageGenProvider: config.imageGenProvider,
        })
      );
      return;
    }

    // Mengganti model/mode berlaku untuk SELURUH server → wajib administrator
    if (!admin) {
      await safeEphemeralReply(interaction, MSG.adminOnlyModel);
      return;
    }

    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await (deps.switchModel ?? switchModel)(choice);
      if (!result?.ok) {
        await interaction.editReply(withSafeMentions({ content: result?.text || 'Pergantian model gagal.' }));
        return;
      }
      if (result.target === 'antigravity-mode' || result.target === 'antigravity-model') {
        await interaction.editReply(withSafeMentions({ content: result.text }));
        return;
      }
      const confirmation = await generatePersonaText({
        prompt: `Beri konfirmasi singkat dan tegas bahwa model berikut berhasil diuji dan diaktifkan: ${choice}. Jangan ubah atau menghilangkan ID model.`,
        fallback: 'Model baru telah saya aktifkan.',
      }, { generate: deps.generatePersonaText });
      await interaction.editReply(withSafeMentions({ content: `${confirmation}\n\`${choice}\`` }));
    } catch (err) {
      logFailure('Gagal mengganti model lewat /model', err, { userId: interaction.user.id });
      try {
        await interaction.editReply(withSafeMentions({ content: describeError(err) }));
      } catch {
        /* interaksi sudah tidak valid */
      }
    }
  },

  /** Saran model: opsi Gemini Pro AI (Antigravity) + katalog provider API + teks yang sedang diketik. */
  async autocomplete(interaction) {
    const typed = String(interaction.options.getFocused() ?? '').trim();
    const needle = typed.toLowerCase();

    const combinedCatalog = [
      ...getModelCatalog(),
      ...getAntigravityQuickChoices(config.antigravityEnabled),
    ];

    const suggestions = combinedCatalog
      .filter((item) => item.value.length <= 100)
      .filter((item) => !needle || item.value.toLowerCase().includes(needle) || item.label.toLowerCase().includes(needle))
      .slice(0, 24)
      .map((item) => ({ name: truncate(item.label, 100), value: item.value }));

    if (typed && isValidModelName(typed) && typed.length <= 100 && !suggestions.some((s) => s.value === typed)) {
      suggestions.push({ name: truncate(`Gunakan "${typed}"`, 100), value: typed });
    }

    try {
      await interaction.respond(suggestions.slice(0, 25));
    } catch {
      /* autocomplete kedaluwarsa: abaikan */
    }
  },
};
