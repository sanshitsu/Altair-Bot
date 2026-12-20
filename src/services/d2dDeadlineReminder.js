import { EmbedBuilder } from 'discord.js';
import { config } from '../config.js';
import {
  d2dReportStore,
  formatD2DDate,
  getCurrentD2DDateKey,
} from './d2dReports.js';
import { backfillD2DWebhookMessages } from './d2dWebhookSync.js';
import { scheduleD2DDmAutoDelete } from './d2dDmAutoDelete.js';
import { logger } from '../utils/logger.js';

const COLOR_CRITICAL = 0xef4444;
const COLOR_WARNING = 0xf59e0b;
const FIELD_LIMIT = 1024;
const SNOWFLAKE_RE = /^\d{17,20}$/;

function truncateFieldValue(text, limit = FIELD_LIMIT) {
  if (text.length <= limit) return text;
  const suffix = '\n… beberapa task tidak ditampilkan';
  return `${text.slice(0, limit - suffix.length).trimEnd()}${suffix}`;
}

function formatDeadlineTaskLine(task) {
  const memberTag = task.discord_user_id && SNOWFLAKE_RE.test(task.discord_user_id)
    ? `<@${task.discord_user_id}>`
    : `**${task.member}**`;
  const dlTime = task.deadline_time ? ` ${task.deadline_time}` : '';
  const overdueDetail = task.stage === 'overdue' && Number.isFinite(task.daysDiff)
    ? ` · lewat ${Math.abs(task.daysDiff)} hari`
    : '';
  const line1 = `- ${memberTag} · **[${task.category}]** ${task.title} (\`${task.status}\` · DL: ${task.urgencyLabel}${dlTime}${overdueDetail})`;
  return task.notes ? `${line1}\n  ↳ Catatan: ${task.notes}` : line1;
}

export function buildDeadlineReminderPayload(dueTasks, dateKey, timeZone = config.timezone) {
  const overdue = dueTasks.filter((t) => t.stage === 'overdue');
  const dueToday = dueTasks.filter((t) => t.stage === 'h-0');
  const dueTomorrow = dueTasks.filter((t) => t.stage === 'h-1');

  const mentionUserIds = [...new Set(
    dueTasks
      .map((t) => t.discord_user_id)
      .filter((id) => typeof id === 'string' && SNOWFLAKE_RE.test(id))
  )];

  const fields = [];
  if (overdue.length > 0) {
    fields.push({
      name: `🔴 Overdue / Lewat Deadline (${overdue.length})`,
      value: truncateFieldValue(overdue.map(formatDeadlineTaskLine).join('\n')),
      inline: false,
    });
  }
  if (dueToday.length > 0) {
    fields.push({
      name: `🟠 Deadline Hari Ini — Prioritas Tinggi (${dueToday.length})`,
      value: truncateFieldValue(dueToday.map(formatDeadlineTaskLine).join('\n')),
      inline: false,
    });
  }
  if (dueTomorrow.length > 0) {
    fields.push({
      name: `🟡 H-1 Deadline Besok (${dueTomorrow.length})`,
      value: truncateFieldValue(dueTomorrow.map(formatDeadlineTaskLine).join('\n')),
      inline: false,
    });
  }

  const embed = new EmbedBuilder()
    .setColor(overdue.length > 0 || dueToday.length > 0 ? COLOR_CRITICAL : COLOR_WARNING)
    .setTitle(`Pengingat Deadline D2D — ${formatD2DDate(dateKey, timeZone)}`.slice(0, 256))
    .setDescription(
      `Terdapat **${dueTasks.length} task aktif** yang mendekati atau melewati tenggat waktu. Segera selesaikan atau laporkan kendalanya.`
    )
    .addFields(fields)
    .setFooter({
      text: 'Ubah status task ke Done lalu klik Update Laporan di D2D Launcher untuk menghentikan pengingat.',
    })
    .setTimestamp(new Date());

  const mentionText = mentionUserIds.length > 0
    ? mentionUserIds.map((id) => `<@${id}>`).join(' ')
    : [...new Set(dueTasks.map((t) => `**${t.member}**`))].join(', ');

  return {
    content: `⏰ **Pengingat Deadline D2D** — ${mentionText}`,
    embeds: [embed],
    allowedMentions: { parse: [], users: mentionUserIds },
    mentionUserIds,
  };
}

/**
 * Mengecek seluruh task D2D aktif yang belum Done dan memiliki deadline (H-1, Hari-H, atau Overdue),
 * menyaring anti-spam (`last_reminded_date` + `reminded_stage` per `task_id`), lalu mengirim pengingat.
 */
export async function deliverD2DDeadlineReminders(client, {
  guildId = config.discordGuildId,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  reportStore = d2dReportStore,
  timeZone = config.timezone,
  now = () => new Date(),
  backfillWebhooks = backfillD2DWebhookMessages,
  loggerInstance = logger,
} = {}) {
  if (!channelId) {
    return { sent: false, remindedCount: 0, skippedCount: 0, reason: 'missing_channel' };
  }

  const currentTime = now();
  const todayKey = getCurrentD2DDateKey(currentTime, timeZone);

  let targetGuildId = String(guildId ?? '').trim();
  let channel = null;
  if (!targetGuildId) {
    channel = await client.channels.fetch(channelId);
    targetGuildId = String(channel?.guildId ?? channel?.guild?.id ?? '').trim();
  }
  if (!targetGuildId) {
    return { sent: false, remindedCount: 0, skippedCount: 0, reason: 'missing_guild' };
  }

  if (typeof backfillWebhooks === 'function') {
    try {
      await backfillWebhooks(client, {
        store: reportStore,
        channelId,
        allowedWebhookIds,
        guildId: targetGuildId,
        timeZone,
        now,
        loggerInstance,
        targetDateKeys: [todayKey],
      });
    } catch (err) {
      loggerInstance.warn('Backfill webhook D2D sebelum pengingat deadline gagal; melanjutkan dengan data tersimpan.', {
        guildId: targetGuildId,
        channelId,
        dateKey: todayKey,
        error: err.message,
      });
    }
  }

  const candidates = reportStore.getActiveDeadlineTasks(targetGuildId, todayKey);
  const dueTasks = candidates.filter((task) => !(
    task.last_reminded_date === todayKey && task.reminded_stage === task.stage
  ));

  if (dueTasks.length === 0) {
    return {
      sent: false,
      dateKey: todayKey,
      remindedCount: 0,
      skippedCount: candidates.length,
    };
  }

  if (!channel) {
    channel = await client.channels.fetch(channelId);
  }
  if (!channel?.isTextBased() || typeof channel.send !== 'function') {
    throw new Error(`Channel D2D ${channelId} bukan channel teks yang dapat menerima pengingat deadline.`);
  }

  const payload = buildDeadlineReminderPayload(dueTasks, todayKey, timeZone);
  const sentMessage = await channel.send({
    content: payload.content,
    embeds: payload.embeds,
    allowedMentions: payload.allowedMentions,
  });

  for (const task of dueTasks) {
    reportStore.markDeadlineReminded(targetGuildId, task.task_id, {
      date: todayKey,
      stage: task.stage,
    });
  }

  loggerInstance.info('Pengingat deadline D2D terkirim', {
    guildId: targetGuildId,
    channelId,
    dateKey: todayKey,
    remindedCount: dueTasks.length,
    skippedCount: candidates.length - dueTasks.length,
    mentionedUserIds: payload.mentionUserIds,
    messageId: sentMessage?.id ?? null,
  });

  return {
    sent: true,
    dateKey: todayKey,
    messageId: sentMessage?.id ?? null,
    remindedCount: dueTasks.length,
    skippedCount: candidates.length - dueTasks.length,
    taskIds: dueTasks.map((t) => t.task_id),
    mentionedUserIds: payload.mentionUserIds,
  };
}

/**
 * Mengirim DM pribadi via Discord ke pemilik task untuk semua task belum `Done`
 * yang sudah melewati deadline lebih dari 1 hari (`deadline < today - 1 hari`).
 * Anti-spam: maksimal 1x DM reminder per `task_id` per hari.
 */
export async function deliverD2DOverdueDmReminders(client, {
  guildId = config.discordGuildId,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  reportStore = d2dReportStore,
  timeZone = config.timezone,
  now = () => new Date(),
  backfillWebhooks = backfillD2DWebhookMessages,
  loggerInstance = logger,
} = {}) {
  const currentTime = now();
  const todayKey = getCurrentD2DDateKey(currentTime, timeZone);

  let targetGuildId = String(guildId ?? '').trim();
  if (!targetGuildId && channelId) {
    try {
      const ch = await client.channels.fetch(channelId);
      targetGuildId = String(ch?.guildId ?? ch?.guild?.id ?? '').trim();
    } catch {}
  }
  if (!targetGuildId) {
    return { sentCount: 0, remindedTaskCount: 0, reason: 'missing_guild' };
  }

  if (typeof backfillWebhooks === 'function' && channelId) {
    try {
      await backfillWebhooks(client, {
        store: reportStore,
        channelId,
        allowedWebhookIds,
        guildId: targetGuildId,
        timeZone,
        now,
        loggerInstance,
        targetDateKeys: [todayKey],
      });
    } catch (err) {
      loggerInstance.warn('Backfill webhook sebelum DM overdue gagal; melanjutkan dengan data tersimpan.', {
        guildId: targetGuildId,
        error: err.message,
      });
    }
  }

  const overdueTasks = typeof reportStore.getOverdueDmTasks === 'function'
    ? reportStore.getOverdueDmTasks(targetGuildId, todayKey)
    : [];

  if (overdueTasks.length === 0) {
    return { sentCount: 0, remindedTaskCount: 0, dateKey: todayKey };
  }

  const byUser = new Map();
  for (const task of overdueTasks) {
    const uid = String(task.discord_user_id || '').trim();
    if (!SNOWFLAKE_RE.test(uid)) continue;
    if (!byUser.has(uid)) byUser.set(uid, { member: task.member, tasks: [] });
    byUser.get(uid).tasks.push(task);
  }

  const deliveredUserIds = [];
  const failedUserIds = [];
  let remindedTaskCount = 0;

  for (const [userId, group] of byUser.entries()) {
    try {
      const user = await client.users.fetch(userId);
      if (!user || typeof user.send !== 'function') {
        throw new Error(`Pengguna ${userId} tidak dapat menerima DM.`);
      }
      const lines = group.tasks.map((task) => {
        const daysLate = Math.abs(task.daysDiff);
        const dlText = task.deadline_time ? `${task.deadline} ${task.deadline_time}` : task.deadline;
        const note = task.notes ? `\n  ↳ Catatan: ${task.notes}` : '';
        return `- **[${task.category}]** ${task.title} (\`${task.status}\` · DL: ${dlText} · **lewat ${daysLate} hari**)${note}`;
      });

      const embed = new EmbedBuilder()
        .setColor(COLOR_CRITICAL)
        .setTitle(`⚠️ Pengingat Task Overdue (> 1 Hari) — ${formatD2DDate(todayKey, timeZone)}`.slice(0, 256))
        .setDescription(
          `Halo **${group.member}**, berikut daftar task D2D kamu yang sudah melewati tenggat lebih dari 1 hari dan belum berstatus \`Done\`:\n\n${truncateFieldValue(lines.join('\n'), 3500)}`
        )
        .setFooter({ text: 'Ubah status ke Done di D2D Multimedia lalu Update Laporan untuk menghentikan DM ini • Terhapus otomatis dalam 5 jam.' })
        .setTimestamp(currentTime);

      const sentDm = await user.send({
        content: `⏰ **Pengingat Pribadi D2D Overdue** — ${group.tasks.length} task melewati tenggat > 1 hari.`,
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
      try {
        scheduleD2DDmAutoDelete({
          channelId: sentDm?.channelId || sentDm?.channel?.id,
          messageId: sentDm?.id,
          kind: 'overdue',
        });
      } catch {
        /* non-critical */
      }

      for (const task of group.tasks) {
        reportStore.markOverdueDmReminded(targetGuildId, task.task_id, todayKey);
        remindedTaskCount += 1;
      }
      deliveredUserIds.push(userId);
      loggerInstance.info('DM Overdue D2D (> 1 hari) terkirim', {
        userId,
        member: group.member,
        taskCount: group.tasks.length,
        dateKey: todayKey,
      });
    } catch (err) {
      failedUserIds.push(userId);
      loggerInstance.error('Gagal mengirim DM Overdue D2D', {
        userId,
        member: group.member,
        error: err.message,
      });
    }
  }

  return {
    sentCount: deliveredUserIds.length,
    remindedTaskCount,
    deliveredUserIds,
    failedUserIds,
    dateKey: todayKey,
  };
}
