import { AttachmentBuilder, MessageFlags } from 'discord.js';
import { config } from '../config.js';
import { getCurrentD2DDateKey, getPreviousD2DDate } from '../services/d2dReports.js';
import { generateD2DPlaintextRecap } from '../services/d2dPlaintextRecap.js';
import { deliverD2DRecap } from '../services/d2dRecap.js';
import { backfillD2DWebhookMessages } from '../services/d2dWebhookSync.js';
import { logger } from '../utils/logger.js';
import { createSlash } from './shared.js';

function resolveRequestedDate(rawInput, now, timeZone) {
  const value = String(rawInput ?? '').trim().toLowerCase();
  if (!value || value === 'hari_ini' || value === 'today') {
    return getCurrentD2DDateKey(now(), timeZone);
  }
  if (value === 'kemarin' || value === 'yesterday') {
    return getPreviousD2DDate(now(), timeZone);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  throw new Error('Format tanggal tidak valid. Gunakan YYYY-MM-DD (mis. 2026-12-18), "hari_ini", atau "kemarin".');
}

export const rekapD2DCommand = {
  data: createSlash('rekap-d2d', 'Buat rekap D2D Divisi Multimedia ke format teks polos (.txt)')
    .addStringOption((option) =>
      option
        .setName('tanggal')
        .setDescription('Tanggal rekap YYYY-MM-DD, "hari_ini", atau "kemarin" (default: hari ini)')
        .setRequired(false)
        .setMaxLength(20)
    )
    .addBooleanOption((option) =>
      option
        .setName('kirim_dm')
        .setDescription('Kirim rekap langsung ke DM penerima tanpa menunggu pukul 09.30 WIB')
        .setRequired(false)
    ),
  async execute(interaction, deps = {}) {
    const now = deps.now ?? (() => new Date());
    const timeZone = deps.timeZone ?? config.timezone;
    const rawDate = interaction.options?.getString?.('tanggal');
    const sendDmNow = Boolean(interaction.options?.getBoolean?.('kirim_dm'));

    let dateKey;
    try {
      dateKey = resolveRequestedDate(rawDate, now, timeZone);
    } catch (error) {
      await interaction.reply({
        content: error.message,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }

    await interaction.deferReply({ allowedMentions: { parse: [] } });
    const targetGuildId = interaction.guildId || config.discordGuildId;
    const backfillFn = deps.backfillWebhooks === undefined ? backfillD2DWebhookMessages : deps.backfillWebhooks;
    if (typeof backfillFn === 'function') {
      try {
        await backfillFn(interaction.client, {
          store: deps.store,
          channelId: deps.channelId,
          allowedWebhookIds: deps.allowedWebhookIds,
          guildId: targetGuildId,
          timeZone,
          now,
          targetDateKeys: [dateKey],
        });
      } catch (err) {
        logger.warn('Backfill webhook D2D sebelum /rekap-d2d gagal; melanjutkan dengan data tersimpan.', {
          guildId: targetGuildId,
          dateKey,
          error: err.message,
        });
      }
    }
    const recap = await (deps.generateRecap ?? generateD2DPlaintextRecap)({
      guildId: targetGuildId,
      dateKey,
      store: deps.store,
      generate: deps.generate,
      timeZone,
      now,
      exportsDir: deps.exportsDir,
    });

    const filename = `D2D_Multimedia_${recap.dateKey}.txt`;
    const attachment = new AttachmentBuilder(Buffer.from(recap.content, 'utf8'), { name: filename });
    const missingLine = recap.missingMembers.length > 0
      ? `Belum melapor: ${recap.missingMembers.join(', ')}`
      : 'Semua member Multimedia sudah melapor.';

    let dmSummaryLine = '';
    if (sendDmNow) {
      const recipients = deps.recipientUserIds ?? config.d2dRecapDmUserIds;
      if (!Array.isArray(recipients) || recipients.length === 0) {
        dmSummaryLine = 'DM rekap dilewati: D2D_RECAP_DM_USER_IDS belum dikonfigurasi.';
      } else {
        const delivery = await (deps.deliverRecap ?? deliverD2DRecap)(interaction.client, {
          guildId: targetGuildId,
          dateKey: recap.dateKey,
          force: true,
          resend: true,
          manual: true,
          reportStore: deps.store,
          recipientUserIds: recipients,
          timeZone,
          now,
          exportsDir: deps.exportsDir,
          includeTxtAttachment: true,
          backfillWebhooks: null,
          generatePlaintextRecap: async () => recap,
        });
        dmSummaryLine = `Rekap langsung terkirim ke ${delivery.deliveredCount} penerima DM (tanpa menunggu pukul 09.30 WIB).`;
      }
    }

    await interaction.editReply({
      content: [
        `Rekap D2D Divisi Multimedia (${recap.dateKey}) berhasil dibuat.`,
        `Pelapor: ${recap.submittedCount}/${recap.totalMembers} member | ${missingLine}`,
        ...(dmSummaryLine ? [dmSummaryLine] : []),
        `File siap Notepad terlampir: ${filename}`,
      ].join('\n'),
      files: [attachment],
      allowedMentions: { parse: [] },
    });
  },
};
