import fs from 'node:fs';
import { config } from '../config.js';
import {
  buildD2DReportEmbed,
  D2D_ATTENDANCE_STATUSES,
  D2D_DEFAULT_CATEGORIES,
  D2D_MEMBERS,
  D2D_TASK_STATUSES,
  d2dReportStore,
  getCurrentD2DDateKey,
  getPreviousD2DDate,
  isD2DLateSubmissionOpen,
  isWithinD2DWorkHours,
} from './d2dReports.js';
import {
  generateD2DPlaintextRecap,
  generateD2DWeeklyPlaintextRecap,
  getD2DRecapFilePath,
} from './d2dPlaintextRecap.js';
import { deliverD2DRecap } from './d2dRecap.js';
import { backfillD2DWebhookMessages } from './d2dWebhookSync.js';
import { logger } from '../utils/logger.js';

function getMember(memberId) {
  if (typeof memberId !== 'string' || !Object.hasOwn(D2D_MEMBERS, memberId)) {
    throw new Error('Pilih anggota D2D yang valid pada pengaturan Launcher.');
  }
  return { userId: memberId, name: D2D_MEMBERS[memberId] };
}

function getReportDate(date, currentTime, timeZone) {
  if (date !== 'today' && date !== 'yesterday') {
    throw new Error('Pilih tanggal hari ini atau kemarin.');
  }
  const today = getCurrentD2DDateKey(currentTime, timeZone);
  return { today, dateKey: date === 'today' ? today : getPreviousD2DDate(currentTime, timeZone) };
}

function canEditReport(dateKey, today, currentTime, timeZone) {
  return dateKey === today || (
    dateKey === getPreviousD2DDate(currentTime, timeZone) && isD2DLateSubmissionOpen(currentTime, timeZone)
  );
}

function buildState({ memberId, date, store, now, timeZone, guildId }) {
  if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
  const member = getMember(memberId);
  const currentTime = now();
  const { today, dateKey } = getReportDate(date, currentTime, timeZone);
  const report = store.getReport(guildId, member.userId, member.name, dateKey);
  const canEdit = canEditReport(dateKey, today, currentTime, timeZone);
  return {
    member,
    members: Object.entries(D2D_MEMBERS).map(([userId, name]) => ({ userId, name })),
    categories: D2D_DEFAULT_CATEGORIES,
    statuses: D2D_TASK_STATUSES,
    date,
    dateKey,
    today,
    report,
    teamReports: store.getReportsForDate(guildId, dateKey),
    canEdit,
    canSubmit: canEdit && !report.submitted && isWithinD2DWorkHours(currentTime, timeZone),
    timeZone,
  };
}

export async function handleD2DLauncherRequest(client, request, {
  store = d2dReportStore,
  now = () => new Date(),
  timeZone = config.timezone,
  guildId = config.discordGuildId,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  recapDmUserIds = config.d2dRecapDmUserIds,
  exportsDir = config.d2dExportsDir,
  generate,
  deliverRecap = deliverD2DRecap,
  backfillWebhooks = backfillD2DWebhookMessages,
} = {}) {
  const tryBackfill = async (requestedDate) => {
    if (typeof backfillWebhooks !== 'function') return;
    try {
      await backfillWebhooks(client, {
        store,
        channelId,
        allowedWebhookIds,
        guildId,
        timeZone,
        now,
        targetDateKeys: [requestedDate],
      });
    } catch (err) {
      logger.warn('Backfill webhook D2D untuk Altair Launcher gagal; melanjutkan dengan data tersimpan.', {
        guildId,
        channelId,
        dateKey: requestedDate,
        error: err.message,
      });
    }
  };
  if (request.command === 'd2d:members') {
    return {
      ok: true,
      members: Object.entries(D2D_MEMBERS).map(([userId, name]) => ({ userId, name })),
      categories: D2D_DEFAULT_CATEGORIES,
      statuses: D2D_TASK_STATUSES,
      attendanceStatuses: D2D_ATTENDANCE_STATUSES,
    };
  }

  if (request.command === 'd2d:set-attendance') {
    if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
    const member = getMember(request.memberId);
    const currentTime = now();
    const today = getCurrentD2DDateKey(currentTime, timeZone);
    const requestedDate = typeof request.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.dateKey.trim())
      ? request.dateKey.trim()
      : today;
    const saved = store.setMemberAttendance(guildId, member.userId, member.name, request.status || 'Masuk', requestedDate);
    return { ok: true, ...saved };
  }

  if (request.command === 'd2d:weekly-recap-txt') {
    if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
    const currentTime = now();
    const today = getCurrentD2DDateKey(currentTime, timeZone);
    const requestedDate = typeof request.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.dateKey.trim())
      ? request.dateKey.trim()
      : today;
    const recap = await generateD2DWeeklyPlaintextRecap({
      guildId,
      dateKey: requestedDate,
      store,
      timeZone,
      now,
      exportsDir,
    });
    return {
      ok: true,
      ...recap,
      recapFilePath: recap.filePath,
      recapFileExists: true,
    };
  }

  if (request.command === 'd2d:monitor') {
    if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
    const currentTime = now();
    const today = getCurrentD2DDateKey(currentTime, timeZone);
    const requestedDate = typeof request.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.dateKey.trim())
      ? request.dateKey.trim()
      : today;
    await tryBackfill(requestedDate);
    const teamReports = store.getReportsForDate(guildId, requestedDate);
    const recapFilePath = getD2DRecapFilePath(requestedDate, exportsDir);
    return {
      ok: true,
      dateKey: requestedDate,
      today,
      timeZone,
      categories: D2D_DEFAULT_CATEGORIES,
      submittedCount: teamReports.filter((item) => item.submitted).length,
      totalMembers: teamReports.length,
      teamReports,
      recapFilePath,
      recapFileExists: fs.existsSync(recapFilePath),
    };
  }

  if (request.command === 'd2d:recap-txt') {
    if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
    const currentTime = now();
    const today = getCurrentD2DDateKey(currentTime, timeZone);
    const requestedDate = typeof request.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.dateKey.trim())
      ? request.dateKey.trim()
      : today;
    await tryBackfill(requestedDate);
    const recap = await generateD2DPlaintextRecap({
      guildId,
      dateKey: requestedDate,
      store,
      ...(generate ? { generate } : {}),
      timeZone,
      now,
      exportsDir,
    });
    return {
      ok: true,
      ...recap,
      recapFilePath: recap.filePath,
      recapFileExists: true,
    };
  }

  if (request.command === 'd2d:recap-now') {
    if (!guildId) throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk fitur D2D.');
    const recipients = [...new Set(
      (Array.isArray(recapDmUserIds) ? recapDmUserIds : [])
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
    )];
    if (recipients.length === 0) {
      throw new Error('Penerima DM rekap D2D (D2D_RECAP_DM_USER_IDS) belum dikonfigurasi di .env.');
    }
    const currentTime = now();
    const today = getCurrentD2DDateKey(currentTime, timeZone);
    const requestedDate = typeof request.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(request.dateKey.trim())
      ? request.dateKey.trim()
      : today;
    const delivery = await deliverRecap(client, {
      guildId,
      dateKey: requestedDate,
      force: true,
      resend: request.resend !== false,
      manual: true,
      alsoSendToChannel: Boolean(request.alsoSendToChannel),
      reportStore: store,
      recipientUserIds: recipients,
      channelId,
      allowedWebhookIds,
      timeZone,
      now,
      exportsDir,
      includeTxtAttachment: true,
      backfillWebhooks,
      generatePlaintextRecap: (opts) => generateD2DPlaintextRecap({
        ...opts,
        now,
        ...(generate ? { generate } : {}),
      }),
    });
    const recapFilePath = delivery.recapFilePath || getD2DRecapFilePath(requestedDate, exportsDir);
    return {
      ok: true,
      dateKey: requestedDate,
      deliveredCount: delivery.deliveredCount ?? 0,
      deliveredUserIds: delivery.deliveredUserIds ?? [],
      failedUserIds: delivery.failedUserIds ?? [],
      alreadyDelivered: Boolean(delivery.alreadyDelivered),
      filePath: recapFilePath,
      recapFilePath,
      recapFileExists: fs.existsSync(recapFilePath),
      content: delivery.recapContent || '',
      submittedCount: delivery.submittedCount ?? 0,
      totalMembers: delivery.totalMembers ?? 0,
      missingMembers: delivery.missingMembers ?? [],
      reports: delivery.reports ?? store.getReportsForDate(guildId, requestedDate),
    };
  }

  const stateRequest = {
    memberId: request.memberId,
    date: request.date ?? 'today',
    store,
    now,
    timeZone,
    guildId,
  };

  if (request.command === 'd2d:get') {
    return { ok: true, ...buildState(stateRequest) };
  }

  if (request.command === 'd2d:submit') {
    const state = buildState(stateRequest);
    if (!state.canSubmit) {
      throw new Error(state.report.submitted
        ? 'Laporan ini sudah dikirim.'
        : 'Laporan D2D hanya dapat dikirim pada jam kerja, pukul 09.00–19.00 WIB.');
    }
    if (!channelId) throw new Error('Channel laporan D2D belum dikonfigurasi.');
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased() || typeof channel.send !== 'function') {
      throw new Error(`Channel laporan D2D ${channelId} tidak dapat menerima pesan.`);
    }
    await channel.send({
      embeds: [buildD2DReportEmbed({ ...state.report, submitted: true }, { timeZone })],
      allowedMentions: { parse: [] },
    });
    store.markSubmitted(guildId, state.member.userId, state.member.name, state.dateKey);
    return { ok: true, ...buildState(stateRequest) };
  }

  const currentState = buildState(stateRequest);
  if (!currentState.canEdit) {
    throw new Error('Laporan hanya dapat diubah untuk hari ini atau sebelum rekap kemarin pukul 09.30.');
  }
  const { member } = currentState;
  const dateKey = currentState.dateKey;

  if (request.command === 'd2d:add-task') {
    if (!request.task || typeof request.task !== 'object') {
      throw new Error('Informasi task D2D tidak valid.');
    }
    store.addStructuredTask(guildId, member.userId, member.name, request.task, dateKey);
  } else if (request.command === 'd2d:update-task') {
    if (typeof request.taskId !== 'string' || !request.taskId.trim() || !request.patch || typeof request.patch !== 'object') {
      throw new Error('Task D2D yang dipilih tidak valid.');
    }
    store.updateStructuredTask(guildId, member.userId, member.name, request.taskId.trim(), request.patch, dateKey);
  } else if (request.command === 'd2d:remove-task') {
    if (typeof request.taskId !== 'string' || !request.taskId.trim()) {
      throw new Error('Task D2D yang dipilih tidak valid.');
    }
    store.removeStructuredTask(guildId, member.userId, member.name, request.taskId.trim(), dateKey);
  } else if (request.command === 'd2d:add') {
    const { category, mainTask, tasks } = request;
    if (!['done', 'today'].includes(category)
      || typeof mainTask !== 'string' || mainTask.length > 100
      || typeof tasks !== 'string' || tasks.length > 4000) {
      throw new Error('Informasi task D2D tidak valid.');
    }
    store.addSubTasks(guildId, member.userId, member.name, category, mainTask, tasks, dateKey);
  } else if (request.command === 'd2d:mark') {
    if (!Number.isInteger(request.groupIndex) || !Number.isInteger(request.taskIndex)) {
      throw new Error('Task D2D yang dipilih tidak valid.');
    }
    store.markSubTaskDone(guildId, member.userId, member.name, request.groupIndex, request.taskIndex, dateKey);
  } else if (request.command === 'd2d:remove') {
    if (!['done', 'today'].includes(request.category)
      || !Number.isInteger(request.groupIndex) || !Number.isInteger(request.taskIndex)) {
      throw new Error('Task D2D yang dipilih tidak valid.');
    }
    store.removeSubTask(
      guildId,
      member.userId,
      member.name,
      request.category,
      request.groupIndex,
      request.taskIndex,
      dateKey
    );
  } else {
    throw new Error('Aksi D2D tidak dikenal.');
  }

  return { ok: true, ...buildState(stateRequest) };
}
