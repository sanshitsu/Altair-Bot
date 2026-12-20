import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { generatePersonaText } from './personaText.js';
import { addChannelMessage } from './session.js';
import { logger } from '../utils/logger.js';
import { PROJECT_ROOT } from '../paths.js';
import { config } from '../config.js';
import {
  d2dReportStore,
  getPreviousD2DDate,
} from './d2dReports.js';
import { deliverD2DRecap } from './d2dRecap.js';
import {
  deliverD2DDeadlineReminders,
  deliverD2DOverdueDmReminders,
} from './d2dDeadlineReminder.js';

const D2D_IMAGE_PATH = path.join(PROJECT_ROOT, 'assets', 'reminders', 'd2d-reminder.jpg');
const D2D_BUTTONS = [
  new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('d2d:open')
      .setLabel('Buka laporan D2D')
      .setStyle(ButtonStyle.Primary)
  ),
];

const REMINDERS = [
  {
    id: 'today-task',
    cronExpression: '0 9 * * *',
    prompt: 'Tulis pengingat pagi yang tegas, lugas, dan berwibawa khas Altair untuk meninjau prioritas serta tenggat tugas hari ini. Tidak puitis berlebihan.',
    fallback: 'Tinjau prioritas dan tenggat Anda sebelum memulai hari ini.',
  },
  {
    id: 'd2d-auto-recap',
    kind: 'd2d-recap',
    channel: 'd2d-recap-dm',
    cronExpression: '30 9 * * *',
  },
  {
    id: 'd2d-deadline-morning',
    kind: 'd2d-deadline',
    channel: 'd2d',
    cronExpression: '30 9 * * *',
  },
  {
    id: 'd2d-deadline-afternoon',
    kind: 'd2d-deadline',
    channel: 'd2d',
    cronExpression: '30 15 * * *',
  },
  {
    id: 'lunch-break',
    cronExpression: '0 12 * * *',
    prompt: 'Tulis pengingat istirahat makan siang yang tegas dan lugas khas Altair. Minta mereka berhenti sejenak dan makan tanpa bertele-tele.',
    fallback: 'Sudah waktunya makan siang. Berhenti sejenak dan isi tenaga Anda sebelum melanjutkan.',
  },
  {
    id: 'end-of-day',
    cronExpression: '0 18 * * *',
    prompt: 'Tulis pengingat sore yang tegas khas Altair untuk meninjau progres, membereskan sisa pekerjaan, dan melaporkan kendala sebelum hari berakhir.',
    fallback: 'Tinjau progres Anda sekarang. Selesaikan yang tersisa dan laporkan kendala sebelum hari berakhir.',
  },
  {
    id: 'workday-ended',
    cronExpression: '0 19 * * *',
    prompt: 'Tulis pengingat penutupan hari yang tegas dan ringkas khas Altair. Minta mereka menuntaskan tugas atau melaporkan sisanya, lalu beristirahat.',
    fallback: 'Hari kerja telah usai. Tuntaskan sisa tugas atau laporkan statusnya, lalu beristirahatlah.',
  },
  {
    id: 'd2d-report',
    channel: 'd2d',
    cronExpression: '50 18 * * *',
    prompt: 'Tulis pengingat singkat dan tegas khas Altair agar segera melaporkan pekerjaan hari ini untuk D2D beserta progres dan kendala.',
    fallback: 'Waktunya laporan D2D. Laporkan pekerjaan yang selesai hari ini beserta progres dan kendala yang ada.',
    imagePath: D2D_IMAGE_PATH,
    components: D2D_BUTTONS,
  },
  {
    id: 'd2d-overdue-dm',
    kind: 'd2d-overdue-dm',
    channel: 'd2d-dm',
    cronExpression: '0 9 * * 1-5',
  },
];

const CUSTOM_REMINDER_PATH = path.join(PROJECT_ROOT, 'data', 'launcher-reminder.json');

export function normalizeCustomReminder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Pengaturan pengingat tidak valid.');
  }
  const { enabled, time, channelId, purpose, message } = value;
  const safeTime = typeof time === 'string' ? time.trim() : '';
  const safeChannelId = typeof channelId === 'string' ? channelId.trim() : '';
  const safePurpose = typeof purpose === 'string' ? purpose.trim() : '';
  const safeMessage = typeof message === 'string' ? message.trim() : '';
  if (typeof enabled !== 'boolean' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(safeTime)) {
    throw new TypeError('Status atau jam pengingat tidak valid.');
  }
  if (enabled && !/^\d{17,20}$/.test(safeChannelId)) {
    throw new TypeError('ID channel pengingat harus berupa ID Discord yang valid.');
  }
  if (!safePurpose || safePurpose.length > 500 || !safeMessage || safeMessage.length > 500) {
    throw new TypeError('Tujuan dan kalimat pengingat harus berisi 1-500 karakter.');
  }
  return {
    enabled,
    time: safeTime,
    channelId: safeChannelId,
    purpose: safePurpose,
    message: safeMessage,
  };
}

export function readCustomReminder(filePath = CUSTOM_REMINDER_PATH) {
  try {
    return normalizeCustomReminder(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    logger.warn('Pengaturan pengingat Launcher tidak dapat dimuat; memakai jadwal bawaan.', {
      error: error.message,
    });
    return null;
  }
}

function createFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

export function startDailyReminders(client, {
  channelId,
  d2dChannelId = channelId,
  d2dRecapChannelId = d2dChannelId,
  d2dRecapDmUserIds = config.d2dRecapDmUserIds,
  d2dGuildId,
  timeZone = 'Asia/Jakarta',
  schedule = cron.schedule,
  recordMessage = addChannelMessage,
  loggerInstance = logger,
  generateText = generatePersonaText,
  generatePlaintextRecap,
  deliverDeadlineReminders = deliverD2DDeadlineReminders,
  deliverOverdueDmReminders = deliverD2DOverdueDmReminders,
  reportStore = d2dReportStore,
  now = () => new Date(),
  customReminder = null,
} = {}) {
  const reminderSettings = customReminder === null ? null : normalizeCustomReminder(customReminder);
  if (!channelId && !reminderSettings?.enabled) {
    loggerInstance.warn('Pengingat otomatis tidak aktif: TARGET_CHANNEL_ID belum diatur');
    return () => {};
  }

  let effectiveTimeZone = timeZone;
  try {
    createFormatter(timeZone);
  } catch (err) {
    loggerInstance.warn('Zona waktu pengingat tidak valid; memakai Asia/Jakarta', {
      timeZone,
      error: err.message,
    });
    effectiveTimeZone = 'Asia/Jakarta';
  }

  const unavailableChannels = new Map();
  const UNAVAILABLE_TTL_MS = 6 * 60 * 60 * 1000;
  const inFlight = new Set();
  const tasks = [];
  const reminders = reminderSettings
    ? [
      ...REMINDERS.filter((reminder) => reminder.id !== 'today-task'),
      ...(reminderSettings.enabled ? [{
        id: 'today-task',
        targetChannelId: reminderSettings.channelId,
        cronExpression: `${reminderSettings.time.slice(3)} ${reminderSettings.time.slice(0, 2)} * * *`,
        prompt: reminderSettings.purpose,
        fallback: reminderSettings.message,
        mentionEveryone: false,
      }] : []),
    ]
    : REMINDERS;

  const deliverReminder = async (reminder) => {
    const isRecap = reminder.kind === 'd2d-recap';
    const isDeadline = reminder.kind === 'd2d-deadline';
    const isOverdueDm = reminder.kind === 'd2d-overdue-dm';
    if (inFlight.has(reminder.id)) return;

    if (isOverdueDm) {
      inFlight.add(reminder.id);
      try {
        await deliverOverdueDmReminders(client, {
          guildId: d2dGuildId,
          channelId: d2dChannelId || channelId,
          reportStore,
          timeZone: effectiveTimeZone,
          now,
          loggerInstance,
        });
      } catch (err) {
        loggerInstance.error('Gagal mengirim DM pengingat overdue D2D (> 1 hari)', {
          reminder: reminder.id,
          error: err.message,
        });
      } finally {
        inFlight.delete(reminder.id);
      }
      return;
    }

    if (isDeadline) {
      const targetChannelId = d2dChannelId || channelId;
      if (!targetChannelId) return;
      inFlight.add(reminder.id);
      try {
        await deliverDeadlineReminders(client, {
          guildId: d2dGuildId,
          channelId: targetChannelId,
          reportStore,
          timeZone: effectiveTimeZone,
          now,
          loggerInstance,
        });
      } catch (err) {
        loggerInstance.error('Gagal mengirim pengingat deadline D2D', {
          reminder: reminder.id,
          channelId: targetChannelId,
          error: err.message,
          errorCode: err.code,
          status: err.status,
          stack: err.stack,
        });
      } finally {
        inFlight.delete(reminder.id);
      }
      return;
    }

    if (isRecap) {
      const recipients = [...new Set(
        (Array.isArray(d2dRecapDmUserIds) ? d2dRecapDmUserIds : [])
          .map((id) => String(id ?? '').trim())
          .filter(Boolean)
      )];
      if (recipients.length === 0) return;
      inFlight.add(reminder.id);
      try {
        let guildId = d2dGuildId;
        if (!guildId) {
          const fallbackChannelId = d2dChannelId || channelId;
          if (fallbackChannelId) {
            const fallbackChannel = await client.channels.fetch(fallbackChannelId);
            guildId = fallbackChannel?.guildId ?? fallbackChannel?.guild?.id;
          }
        }
        if (!guildId) throw new Error('ID server diperlukan untuk pengiriman rekap D2D.');
        await deliverD2DRecap(client, {
          guildId,
          dateKey: getPreviousD2DDate(now(), effectiveTimeZone),
          force: true,
          reportStore,
          recipientUserIds: recipients,
          channelId: d2dChannelId || channelId,
          timeZone: effectiveTimeZone,
          now,
          loggerInstance,
          ...(generatePlaintextRecap ? { generatePlaintextRecap } : {}),
        });
      } catch (err) {
        loggerInstance.error('Gagal mengirim pengingat otomatis', {
          reminder: reminder.id,
          recipientUserIds: recipients,
          error: err.message,
          errorCode: err.code,
          status: err.status,
          stack: err.stack,
        });
      } finally {
        inFlight.delete(reminder.id);
      }
      return;
    }

    const targetChannelId = reminder.targetChannelId ?? (reminder.channel === 'd2d' ? d2dChannelId : channelId);
    const blockedUntil = unavailableChannels.get(targetChannelId) ?? 0;
    if (blockedUntil > 0 && Date.now() >= blockedUntil) unavailableChannels.delete(targetChannelId);
    if (!targetChannelId || unavailableChannels.has(targetChannelId)) return;
    inFlight.add(reminder.id);

    try {
      const channel = await client.channels.fetch(targetChannelId);
      if (!channel?.isTextBased() || typeof channel.send !== 'function') {
        throw new Error(`Channel ${targetChannelId} bukan channel teks yang dapat menerima pesan`);
      }
      const generatedText = reminder.staticText ?? await generateText({
        prompt: reminder.prompt,
        fallback: reminder.fallback,
      });
      const content = reminder.mentionEveryone === false ? generatedText : `@everyone ${generatedText}`;
      const files = reminder.imagePath
        ? [new AttachmentBuilder(reminder.imagePath, { name: 'laporan-d2d.jpg' })]
        : [];
      const payload = {
        content,
        allowedMentions: { parse: reminder.mentionEveryone === false ? [] : ['everyone'] },
        ...(files.length > 0 ? { files } : {}),
        ...(reminder.components ? { components: reminder.components } : {}),
      };
      const sentMessage = await channel.send(payload);

      try {
        recordMessage(channel.guildId ?? channel.guild?.id ?? null, channel.id ?? targetChannelId, {
          role: 'assistant',
          text: content,
          ...(sentMessage?.id ? { messageId: sentMessage.id } : {}),
        });
      } catch (err) {
        loggerInstance.error('Pengingat terkirim, tetapi gagal disimpan ke memori channel', {
          reminder: reminder.id,
          channelId: targetChannelId,
          error: err.message,
          stack: err.stack,
        });
      }

      loggerInstance.info('Pengingat otomatis terkirim', {
        reminder: reminder.id,
        channelId: targetChannelId,
        timeZone: effectiveTimeZone,
      });
    } catch (err) {
      const errorContext = {
        reminder: reminder.id,
        channelId: targetChannelId,
        error: err.message,
        errorCode: err.code,
        status: err.status,
        stack: err.stack,
      };
      if (err.code === 10003) {
        if (unavailableChannels.size >= 200) {
          unavailableChannels.delete(unavailableChannels.keys().next().value);
        }
        unavailableChannels.set(targetChannelId, Date.now() + UNAVAILABLE_TTL_MS);
        loggerInstance.error('Pengingat otomatis dinonaktifkan: channel tidak ditemukan atau tidak dapat diakses', {
          ...errorContext,
          action:
            reminder.targetChannelId
              ? 'Periksa ID channel pada pengaturan Pengingat harian Launcher dan pastikan bot memiliki akses.'
              : `Periksa ${reminder.channel === 'd2d-recap' ? 'D2D_RECAP_CHANNEL_ID' : reminder.channel === 'd2d' ? 'D2D_REMINDER_CHANNEL_ID' : 'TARGET_CHANNEL_ID'}, pastikan ID berasal dari channel teks, bot tergabung di server, dan channel belum dihapus.`,
        });
      } else {
        loggerInstance.error('Gagal mengirim pengingat otomatis', errorContext);
      }
    } finally {
      inFlight.delete(reminder.id);
    }
  };

  try {
    for (const reminder of reminders) {
      tasks.push(
        schedule(reminder.cronExpression, () => deliverReminder(reminder), { timezone: effectiveTimeZone })
      );
    }
  } catch (err) {
    for (const task of tasks) task.stop();
    loggerInstance.error('Gagal menjadwalkan pengingat otomatis dengan node-cron', {
      error: err.message,
      stack: err.stack,
    });
    throw err;
  }

  loggerInstance.info('Pengingat otomatis diaktifkan', {
    channelId,
    d2dChannelId,
    d2dRecapDmUserIds,
    timeZone: effectiveTimeZone,
    schedule: reminders.map(({ id, kind, cronExpression, channel, targetChannelId }) => ({
      id,
      cronExpression,
      destination: kind === 'd2d-recap'
        ? (Array.isArray(d2dRecapDmUserIds) ? d2dRecapDmUserIds.map((uid) => `dm:${uid}`).join(',') : '')
        : (targetChannelId ?? (channel === 'd2d' ? d2dChannelId : channelId)),
    })),
  });

  return () => {
    for (const task of tasks) task.stop();
  };
}
