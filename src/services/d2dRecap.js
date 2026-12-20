import { AttachmentBuilder } from 'discord.js';
import { config } from '../config.js';
import {
  buildD2DRecapEmbeds,
  d2dReportStore,
} from './d2dReports.js';
import { generateD2DPlaintextRecap } from './d2dPlaintextRecap.js';
import { backfillD2DWebhookMessages } from './d2dWebhookSync.js';
import { scheduleD2DDmAutoDelete } from './d2dDmAutoDelete.js';
import { logger } from '../utils/logger.js';

const deliveriesInFlight = new WeakMap();

export async function deliverD2DRecap(client, {
  guildId,
  dateKey,
  force = false,
  resend = false,
  manual = false,
  alsoSendToChannel = false,
  reportStore = d2dReportStore,
  recipientUserIds = config.d2dRecapDmUserIds,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  timeZone = config.timezone,
  now = () => new Date(),
  exportsDir = config.d2dExportsDir,
  includeTxtAttachment = true,
  generatePlaintextRecap = generateD2DPlaintextRecap,
  backfillWebhooks = backfillD2DWebhookMessages,
  loggerInstance = logger,
} = {}) {
  const recipients = [...new Set(
    (Array.isArray(recipientUserIds) ? recipientUserIds : [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  )];
  if (!guildId || !dateKey || recipients.length === 0) {
    throw new TypeError('ID server, tanggal, dan daftar user ID penerima DM wajib tersedia untuk rekap D2D.');
  }

  let storeDeliveries = deliveriesInFlight.get(reportStore);
  if (!storeDeliveries) {
    storeDeliveries = new Map();
    deliveriesInFlight.set(reportStore, storeDeliveries);
  }
  const deliveryKey = `${guildId}:${dateKey}`;
  const runningDelivery = storeDeliveries.get(deliveryKey);
  if (runningDelivery) {
    await runningDelivery;
    if (!force) return { deliveredCount: 0, alreadyInFlight: true };
    return deliverD2DRecap(client, {
      guildId,
      dateKey,
      force,
      resend,
      manual,
      reportStore,
      recipientUserIds: recipients,
      channelId,
      allowedWebhookIds,
      timeZone,
      now,
      exportsDir,
      includeTxtAttachment,
      generatePlaintextRecap,
      backfillWebhooks,
      loggerInstance,
    });
  }

  const delivery = (async () => {
    if (typeof backfillWebhooks === 'function') {
      try {
        await backfillWebhooks(client, {
          store: reportStore,
          channelId,
          allowedWebhookIds,
          guildId,
          timeZone,
          now,
          loggerInstance,
          targetDateKeys: [dateKey],
        });
      } catch (err) {
        loggerInstance.warn('Backfill webhook D2D sebelum rekap gagal; melanjutkan dengan data tersimpan.', {
          guildId,
          reportDate: dateKey,
          error: err.message,
        });
      }
    }
    const reports = reportStore.getReportsForDate(guildId, dateKey);
    if (!force && (!reports.length || !reports.every(({ submitted }) => submitted))) {
      return { deliveredCount: 0, waitingForMembers: true };
    }
    const sentTargetIds = new Set(reportStore.getRecapDeliveredIds(guildId, dateKey));
    const pendingUserIds = resend
      ? recipients
      : recipients.filter((userId) => !sentTargetIds.has(userId));
    if (pendingUserIds.length === 0) {
      return { deliveredCount: 0, alreadyDelivered: true };
    }

    let txtAttachment = null;
    let recapFilePath = null;
    let recapContent = '';
    if (includeTxtAttachment && typeof generatePlaintextRecap === 'function') {
      try {
        const recapTxt = await generatePlaintextRecap({
          guildId,
          dateKey,
          store: reportStore,
          timeZone,
          exportsDir,
          loggerInstance,
        });
        if (typeof recapTxt?.content === 'string' && recapTxt.content.trim()) {
          recapContent = recapTxt.content;
          recapFilePath = recapTxt.filePath ?? null;
          txtAttachment = {
            buffer: Buffer.from(recapTxt.content, 'utf8'),
            name: `D2D_Multimedia_${dateKey}.txt`,
          };
        }
      } catch (err) {
        loggerInstance.warn('Gagal menyusun lampiran .txt untuk DM rekap D2D; tetap mengirim embed.', {
          guildId,
          reportDate: dateKey,
          error: err.message,
        });
      }
    }

    const embeds = buildD2DRecapEmbeds(dateKey, reports, timeZone, {
      footerText: manual
        ? 'Rekap D2D langsung (tanpa menunggu pukul 09.30 WIB)'
        : 'Dibuat otomatis pukul 09.30 WIB',
    });
    const deliveredUserIds = [];
    const failedDeliveries = [];
    let channelMessageId = null;

    if (alsoSendToChannel && channelId) {
      try {
        const ch = await client.channels.fetch(channelId);
        if (ch?.isTextBased() && typeof ch.send === 'function') {
          const channelPayload = {
            content: `📋 **Rekap D2D Multimedia — ${dateKey}**`,
            embeds,
            allowedMentions: { parse: [] },
            ...(txtAttachment
              ? { files: [new AttachmentBuilder(txtAttachment.buffer, { name: txtAttachment.name })] }
              : {}),
          };
          const sentCh = await ch.send(channelPayload);
          channelMessageId = sentCh?.id ?? null;
          loggerInstance.info('Rekap D2D terkirim ke Channel D2D', {
            channelId,
            reportDate: dateKey,
            messageId: channelMessageId,
          });
        }
      } catch (err) {
        loggerInstance.error('Gagal mengirim rekap D2D ke Channel D2D', {
          channelId,
          reportDate: dateKey,
          error: err.message,
        });
      }
    }

    for (const userId of pendingUserIds) {
      try {
        const user = await client.users.fetch(userId);
        if (!user || typeof user.send !== 'function') {
          throw new Error(`Pengguna Discord ${userId} tidak dapat menerima DM.`);
        }
        const payload = {
          content: manual
            ? `Rekap langsung laporan D2D tanggal ${dateKey} (dikirim tanpa menunggu pukul 09.30 WIB).\n*🔒 DM privasi D2D ini akan terhapus otomatis dalam 6 jam.*`
            : `Rekap otomatis laporan D2D tanggal ${dateKey}.\n*🔒 DM privasi D2D ini akan terhapus otomatis dalam 6 jam.*`,
          embeds,
          allowedMentions: { parse: [] },
          ...(txtAttachment
            ? { files: [new AttachmentBuilder(txtAttachment.buffer, { name: txtAttachment.name })] }
            : {}),
        };
        const sentMessage = await user.send(payload);
        try {
          scheduleD2DDmAutoDelete({
            channelId: sentMessage?.channelId || sentMessage?.channel?.id,
            messageId: sentMessage?.id,
            kind: 'recap',
          });
        } catch {
          /* non-critical */
        }
        reportStore.markRecapDelivered(guildId, dateKey, userId);
        deliveredUserIds.push(userId);
        loggerInstance.info('Rekap D2D terkirim via DM', {
          userId,
          reportDate: dateKey,
          messageId: sentMessage?.id,
          hasTxtAttachment: Boolean(txtAttachment),
          manual,
          timeZone,
        });
      } catch (err) {
        failedDeliveries.push({ userId, error: err });
        loggerInstance.error('Gagal mengirim rekap D2D via DM', {
          userId,
          reportDate: dateKey,
          error: err.message,
          errorCode: err.code,
        });
      }
    }

    if (deliveredUserIds.length === 0 && failedDeliveries.length > 0) {
      throw failedDeliveries[0].error;
    }

    return {
      deliveredCount: deliveredUserIds.length,
      deliveredUserIds,
      failedUserIds: failedDeliveries.map(({ userId }) => userId),
      channelMessageId,
      recapFilePath,
      recapContent,
      submittedCount: reports.filter((item) => item.submitted).length,
      totalMembers: reports.length,
      missingMembers: reports.filter((item) => !item.submitted).map((item) => item.name),
      reports,
      waitingForMembers: false,
    };
  })();

  storeDeliveries.set(deliveryKey, delivery);
  try {
    return await delivery;
  } finally {
    if (storeDeliveries.get(deliveryKey) === delivery) storeDeliveries.delete(deliveryKey);
  }
}
