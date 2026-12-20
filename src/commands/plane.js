import { EmbedBuilder, MessageFlags } from 'discord.js';
import { config } from '../config.js';
import { D2D_MEMBERS, getCurrentD2DDateKey } from '../services/d2dReports.js';
import { fetchPlaneMultimediaTasks, syncPlaneTasksToD2D } from '../services/plane.js';
import { createSlash } from './shared.js';

const STATUS_ICON = Object.freeze({
  'On Progress': '🟡',
  Blocker: '🔴',
  Done: '🟢',
});

const MEMBER_CHOICES = Object.values(D2D_MEMBERS).map((name) => ({ name, value: name }));

function formatMemberTasksField(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return '_Tidak ada task aktif di Plane._';
  }
  const lines = [];
  let charCount = 0;
  for (const task of tasks) {
    const icon = STATUS_ICON[task.status] || '🟡';
    const dl = task.deadline ? ` · \`DL: ${task.deadline}\`` : '';
    const line = `${icon} **[${task.category}]** ${task.title}${dl}`;
    if (charCount + line.length + 1 > 990) {
      lines.push(`_...dan ${tasks.length - lines.length} task lainnya._`);
      break;
    }
    lines.push(line);
    charCount += line.length + 1;
  }
  return lines.join('\n');
}

export const planeCommand = {
  data: createSlash('plane', 'Baca atau sinkronkan task Plane milik Anda')
    .addStringOption((option) =>
      option
        .setName('member')
        .setDescription('Khusus lead: lihat task member lain (default: task Anda)')
        .setRequired(false)
        .addChoices(...MEMBER_CHOICES)
    )
    .addBooleanOption((option) =>
      option
        .setName('sync_d2d')
        .setDescription('Sinkronkan task Plane ke laporan D2D hari ini')
        .setRequired(false)
    )
    .addBooleanOption((option) =>
      option
        .setName('semua_tim')
        .setDescription('Khusus lead: rekap task seluruh tim Multimedia')
        .setRequired(false)
    ),
  async execute(interaction, deps = {}) {
    const member = interaction.options?.getString?.('member') || null;
    const syncD2D = Boolean(interaction.options?.getBoolean?.('sync_d2d'));
    const team = !member && Boolean(interaction.options?.getBoolean?.('semua_tim'));
    const requesterId = interaction.user?.id ?? null;
    const now = deps.now ?? (() => new Date());
    const dateKey = getCurrentD2DDateKey(now(), deps.timeZone ?? config.timezone);

    await interaction.deferReply({ allowedMentions: { parse: [] } });

    try {
      const result = syncD2D
        ? await (deps.syncPlane ?? syncPlaneTasksToD2D)({
            guildId: interaction.guildId || config.discordGuildId,
            dateKey,
            store: deps.store,
            ...(deps.plane ?? {}),
            requesterId,
            member,
            team,
          })
        : await (deps.fetchPlane ?? fetchPlaneMultimediaTasks)({
            today: dateKey,
            ...(deps.plane ?? {}),
            requesterId,
            member,
            team,
          });

      if (!result.ok) {
        await interaction.editReply({
          content: result.error || 'Gagal membaca task dari Plane.',
          allowedMentions: { parse: [] },
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setTitle(team ? 'Task Plane — Divisi Multimedia' : `Task Plane — ${result.members[0]?.name ?? 'Anda'}`)
        .setURL(result.projectUrl)
        .setColor(0x58a6ff)
        .setDescription(
          syncD2D
            ? `Tersinkron ke D2D (${dateKey}): **${result.totalTasks}** task (+${result.addedCount} baru, ${result.updatedCount} diperbarui, ${result.removedCount} dibersihkan).`
            : `Total **${result.totalTasks}** task aktif/hari ini (${dateKey}) dari workspace \`${result.workspaceSlug}\`.`
        )
        .setTimestamp(new Date(result.fetchedAt || Date.now()));

      for (const entry of result.members) {
        embed.addFields({
          name: `${entry.name} (${entry.tasks.length})`,
          value: formatMemberTasksField(entry.tasks),
          inline: false,
        });
      }

      await interaction.editReply({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await interaction.editReply({
        content: `Gagal membaca Plane: ${error?.message || 'kesalahan tidak diketahui'}`,
        flags: MessageFlags.SuppressNotifications,
        allowedMentions: { parse: [] },
      });
    }
  },
};
