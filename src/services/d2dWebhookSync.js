import { config } from '../config.js';
import {
  D2D_DEFAULT_CATEGORY,
  d2dReportStore,
  findD2DMemberByNameOrId,
  getCurrentD2DDateKey,
  normalizeD2DCategory,
  normalizeD2DTask,
  normalizeDeadlineTime,
  normalizeIsoDate,
} from './d2dReports.js';
import { logger } from '../utils/logger.js';

export const D2D_LAUNCHER_FOOTER_V1 = 'D2D_LAUNCHER_V1';
export const D2D_LAUNCHER_FOOTER_V2 = 'D2D_LAUNCHER_V2';
export const D2D_LAUNCHER_FOOTER = D2D_LAUNCHER_FOOTER_V2;

const SNOWFLAKE_RE = /^\d{17,20}$/;

const FIELD_ALIAS_MAP = new Map([
  ['member', 'member'],
  ['nama', 'member'],
  ['nama member', 'member'],
  ['tanggal', 'tanggal'],
  ['date', 'tanggal'],
  ['selesai', 'selesai'],
  ['selesai (done)', 'selesai'],
  ['done', 'selesai'],
  ['on progress', 'onProgress'],
  ['onprogress', 'onProgress'],
  ['sedang dikerjakan', 'onProgress'],
  ['hari ini', 'onProgress'],
  ['today', 'onProgress'],
  ['plan', 'plan'],
  ['rencana', 'plan'],
  ['planned', 'plan'],
  ['blocker', 'blocker'],
  ['blocker / kendala', 'blocker'],
  ['kendala', 'kendala'],
  ['kendala / blocker', 'kendala'],
  ['kendala/blocker', 'kendala'],
  ['catatan', 'catatan'],
  ['catatan tambahan', 'catatan'],
  ['notes', 'catatan'],
]);

let warnedMissingWebhookAllowlist = false;

function normalizeFieldName(name) {
  // Strip trailing chunk suffix like "On Progress (2)" -> "on progress"
  return String(name ?? '')
    .replace(/\s*\(\d+\)\s*$/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function normalizeD2DDateInput(rawDate, timeZone = config.timezone, now = () => new Date()) {
  const value = String(rawDate ?? '').trim();
  const isoMatch = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const dmyMatch = value.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (dmyMatch) {
    const [, day, month, year] = dmyMatch;
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  return getCurrentD2DDateKey(now(), timeZone);
}

export function isD2DLauncherFooter(footerText) {
  const trimmed = String(footerText ?? '').trim();
  return trimmed === D2D_LAUNCHER_FOOTER_V1
    || trimmed === D2D_LAUNCHER_FOOTER_V2
    || trimmed.startsWith(`${D2D_LAUNCHER_FOOTER_V2} |`);
}

export function extractDiscordUserIdFromFooter(footerText) {
  const match = String(footerText ?? '').match(/\buid:(\d{17,20})\b/);
  return match && SNOWFLAKE_RE.test(match[1]) ? match[1] : null;
}

export function findD2DLauncherEmbed(embeds) {
  if (!Array.isArray(embeds) || embeds.length === 0) return null;
  for (const embed of embeds) {
    const footerText = String(embed?.footer?.text ?? embed?.data?.footer?.text ?? '').trim();
    if (isD2DLauncherFooter(footerText)) return embed;
  }
  return null;
}

export function isD2DLauncherWebhookMessage(message, {
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
} = {}) {
  if (!message || !message.webhookId) return false;
  if (channelId && String(message.channelId ?? message.channel?.id ?? '') !== String(channelId)) {
    return false;
  }
  const webhookId = String(message.webhookId).trim();
  if (!webhookId) return false;

  const allowlist = Array.isArray(allowedWebhookIds)
    ? allowedWebhookIds.map((id) => String(id).trim()).filter(Boolean)
    : [];
  if (allowlist.length > 0 && !allowlist.includes(webhookId)) {
    return false;
  }

  return Boolean(findD2DLauncherEmbed(message.embeds));
}

/**
 * Mem-parse blok baris task V2 dari field embed:
 * `- **[Offset]** Desain banner · \`DL: 2026-12-20 18:00\` · \`Backlog\` · \`#t_abc123\``
 * `  ↳ Catatan: Menunggu revisi`
 */
export function parseStructuredTaskLines(rawText, status, dateKey) {
  const cleaned = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned || cleaned === '-') return [];
  const lines = cleaned.split('\n');
  const tasks = [];
  let currentGroup = D2D_DEFAULT_CATEGORY;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === '-') continue;

    // Baris catatan lanjutan untuk task sebelumnya
    const noteMatch = line.match(/^(?:↳\s*)?Catatan:\s*(.+)$/i);
    if (noteMatch && tasks.length > 0) {
      const noteText = noteMatch[1].trim();
      if (noteText) {
        tasks[tasks.length - 1].notes = tasks[tasks.length - 1].notes
          ? `${tasks[tasks.length - 1].notes} ${noteText}`.slice(0, 300)
          : noteText.slice(0, 300);
      }
      continue;
    }

    // Legacy bold heading (**Nama Grup**)
    const boldHeading = line.match(/^\*\*([^[\]]+?)\*\*$/);
    if (boldHeading && boldHeading[1].trim()) {
      currentGroup = normalizeD2DCategory(boldHeading[1].trim());
      continue;
    }

    // Strip leading bullet
    let body = line.replace(/^\s*(?:[-*•✅↪]|\d+[.)])\s*/, '').trim();
    if (!body) continue;

    // Extract leading **[Category]** or [Category]
    let category = currentGroup;
    const catMatch = body.match(/^(?:\*\*\[([^\]]+)\]\*\*|\[([^\]]+)\])\s+(.+)$/);
    if (catMatch) {
      category = normalizeD2DCategory(catMatch[1] || catMatch[2]);
      body = catMatch[3].trim();
    }

    // Peel off trailing metadata tokens from right to left
    let taskId = null;
    let isBacklog = false;
    let deadline = null;
    let deadlineTime = null;

    let peeled = true;
    while (peeled) {
      peeled = false;
      const idMatch = body.match(/\s*·\s*`#([a-zA-Z0-9_-]+)`\s*$/);
      if (idMatch) {
        taskId = idMatch[1];
        body = body.slice(0, idMatch.index).trim();
        peeled = true;
        continue;
      }
      const backlogMatch = body.match(/\s*·\s*`?\[?Backlog\]?`?\s*$/i);
      if (backlogMatch) {
        isBacklog = true;
        body = body.slice(0, backlogMatch.index).trim();
        peeled = true;
        continue;
      }
      const dlMatch = body.match(/\s*·\s*`?DL:\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?`?\s*$/i);
      if (dlMatch) {
        deadline = normalizeIsoDate(dlMatch[1]);
        deadlineTime = dlMatch[2] ? normalizeDeadlineTime(dlMatch[2]) : null;
        body = body.slice(0, dlMatch.index).trim();
        peeled = true;
      }
    }

    const normalized = normalizeD2DTask({
      ...(taskId ? { task_id: taskId } : {}),
      title: body,
      category,
      status,
      deadline,
      deadline_time: deadlineTime,
      notes: '',
      is_backlog: isBacklog,
      origin_date: dateKey,
      completed_date: status === 'Done' ? dateKey : null,
    }, { today: dateKey });

    if (normalized) tasks.push(normalized);
  }

  return tasks;
}

export function parseD2DWebhookEmbed(embed, {
  timeZone = config.timezone,
  now = () => new Date(),
} = {}) {
  const rawFields = Array.isArray(embed?.fields)
    ? embed.fields
    : Array.isArray(embed?.data?.fields)
      ? embed.data.fields
      : [];
  const footerText = String(embed?.footer?.text ?? embed?.data?.footer?.text ?? '').trim();
  const isV2 = footerText === D2D_LAUNCHER_FOOTER_V2 || footerText.startsWith(`${D2D_LAUNCHER_FOOTER_V2} |`);
  const discordUserId = extractDiscordUserIdFromFooter(footerText);

  const buckets = {
    member: [],
    tanggal: [],
    selesai: [],
    onProgress: [],
    plan: [],
    blocker: [],
    kendala: [],
    catatan: [],
  };

  for (const field of rawFields) {
    const key = FIELD_ALIAS_MAP.get(normalizeFieldName(field?.name));
    if (!key) continue;
    const val = String(field?.value ?? '').trim();
    if (val) buckets[key].push(val);
  }

  const member = buckets.member[0] || '';
  if (!member) {
    throw new Error('Embed D2D Launcher tidak memiliki field Member yang valid.');
  }

  const dateKey = normalizeD2DDateInput(buckets.tanggal[0] || '', timeZone, now);
  const selesaiText = buckets.selesai.join('\n');
  const onProgressText = buckets.onProgress.join('\n');
  const planText = buckets.plan.join('\n');
  const blockerSectionText = buckets.blocker.join('\n');
  const legacyKendalaText = buckets.kendala.join('\n');
  const catatanText = buckets.catatan.join('\n');

  if (isV2 || blockerSectionText || planText) {
    // Penanda dari D2D client bahwa seluruh task Plane sudah dicocokkan dengan UUID pelapor.
    const planeVerified = /\|\s*plane:verified\b/.test(footerText);
    const tasks = [
      ...parseStructuredTaskLines(selesaiText, 'Done', dateKey),
      ...parseStructuredTaskLines(onProgressText, 'On Progress', dateKey),
      ...parseStructuredTaskLines(planText, 'Plan', dateKey),
      ...parseStructuredTaskLines(blockerSectionText, 'Blocker', dateKey),
    ].map((task) => (planeVerified && task.source === 'plane' ? { ...task, plane_verified: true } : task));
    return {
      member,
      discordUserId,
      dateKey,
      tasks,
      doneText: selesaiText,
      inProgressText: onProgressText,
      blockersText: legacyKendalaText,
      notesText: catatanText,
    };
  }

  // Fallback kompatibel untuk format D2D_LAUNCHER_V1 (mengabaikan Rencana Besok)
  return {
    member,
    discordUserId,
    dateKey,
    doneText: selesaiText,
    inProgressText: onProgressText,
    blockersText: legacyKendalaText,
    notesText: catatanText,
  };
}

function defaultEmitLauncherEvent(payload) {
  try {
    process.stdout.write(`[[LAUNCHER_EVENT]]${JSON.stringify(payload)}\n`);
  } catch {
    /* non-critical */
  }
}

export async function syncD2DWebhookMessage(message, {
  store = d2dReportStore,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  guildId = config.discordGuildId,
  timeZone = config.timezone,
  now = () => new Date(),
  loggerInstance = logger,
  emitLauncherEvent = defaultEmitLauncherEvent,
  isUpdate = false,
} = {}) {
  if (!message) return { handled: false };

  let resolvedMessage = message;
  if (resolvedMessage.partial && typeof resolvedMessage.fetch === 'function') {
    resolvedMessage = await resolvedMessage.fetch();
  }

  if (!isD2DLauncherWebhookMessage(resolvedMessage, { channelId, allowedWebhookIds })) {
    return { handled: false };
  }

  const allowlist = Array.isArray(allowedWebhookIds)
    ? allowedWebhookIds.map((id) => String(id).trim()).filter(Boolean)
    : [];
  if (allowlist.length === 0 && !warnedMissingWebhookAllowlist) {
    warnedMissingWebhookAllowlist = true;
    loggerInstance.warn(
      'D2D_WEBHOOK_ID belum diatur di .env; menerima pesan D2D_LAUNCHER di channel D2D. Disarankan menyetel D2D_WEBHOOK_ID untuk validasi ketat.',
      { webhookId: resolvedMessage.webhookId, channelId: resolvedMessage.channelId }
    );
  }

  const embed = findD2DLauncherEmbed(resolvedMessage.embeds);
  const parsed = parseD2DWebhookEmbed(embed, { timeZone, now });
  const targetGuildId = String(resolvedMessage.guildId ?? resolvedMessage.guild?.id ?? guildId ?? '').trim();
  if (!targetGuildId) {
    throw new Error('ID server Discord tidak ditemukan untuk sinkronisasi webhook D2D.');
  }

  const timestampMs = resolvedMessage.editedTimestamp ?? resolvedMessage.createdTimestamp ?? null;
  const updatedAt = Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : now().toISOString();

  const result = store.upsertWebhookReport(targetGuildId, {
    ...parsed,
    webhookMessageId: resolvedMessage.id ? String(resolvedMessage.id) : null,
    updatedAt,
  });

  const wasUpdated = Boolean(isUpdate || result.updated);
  const teamReports = store.getReportsForDate(targetGuildId, result.dateKey);
  const submittedMembers = teamReports
    .filter((item) => item.submitted)
    .map((item) => ({
      name: item.name,
      source: item.source || 'discord',
      updatedAt: item.updatedAt || null,
    }));
  const launcherSubmittedMembers = submittedMembers
    .filter((item) => item.source === 'd2d-launcher')
    .map((item) => item.name);
  const missingMembers = teamReports
    .filter((item) => !item.submitted)
    .map((item) => item.name);

  const notification = {
    type: 'd2d-submission',
    member: result.name,
    userId: result.userId,
    dateKey: result.dateKey,
    isUpdate: wasUpdated,
    source: 'd2d-launcher',
    updatedAt,
    submittedCount: submittedMembers.length,
    totalMembers: teamReports.length,
    submittedMembers,
    launcherSubmittedMembers,
    missingMembers,
  };

  if (typeof emitLauncherEvent === 'function') {
    emitLauncherEvent(notification);
  }

  loggerInstance.info(
    wasUpdated
      ? 'Laporan D2D dari D2D Member Launcher diperbarui'
      : 'Laporan D2D dari D2D Member Launcher tersinkron',
    {
      guildId: targetGuildId,
      userId: result.userId,
      member: result.name,
      dateKey: result.dateKey,
      taskCount: result.report?.tasks?.length ?? 0,
      messageId: resolvedMessage.id ?? null,
      webhookId: resolvedMessage.webhookId,
      isUpdate: wasUpdated,
    }
  );

  return { handled: true, ...result, notification };
}

const backfillInFlight = new WeakMap();
const DAY_MS = 24 * 60 * 60 * 1000;

function getMessageTimestampMs(message) {
  const edited = message?.editedTimestamp;
  if (Number.isFinite(edited)) return edited;
  const created = message?.createdTimestamp;
  if (Number.isFinite(created)) return created;
  return 0;
}

function compareMessagesChronologically(a, b) {
  const tsDiff = getMessageTimestampMs(a) - getMessageTimestampMs(b);
  if (tsDiff !== 0) return tsDiff;
  const idA = String(a?.id ?? '');
  const idB = String(b?.id ?? '');
  if (SNOWFLAKE_RE.test(idA) && SNOWFLAKE_RE.test(idB)) {
    const bigA = BigInt(idA);
    const bigB = BigInt(idB);
    return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
  }
  return idA.localeCompare(idB);
}

function resolveWebhookUserId(parsed) {
  const explicitDiscordId = typeof parsed?.discordUserId === 'string' && SNOWFLAKE_RE.test(parsed.discordUserId.trim())
    ? parsed.discordUserId.trim()
    : null;
  const resolved = (explicitDiscordId ? findD2DMemberByNameOrId(explicitDiscordId) : null)
    || findD2DMemberByNameOrId(parsed?.member);
  const slug = String(parsed?.member ?? '')
    .trim()
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'member';
  return explicitDiscordId ?? resolved?.userId ?? `launcher:${slug}`;
}

function extractFetchedMessages(batch) {
  if (!batch) return [];
  if (Array.isArray(batch)) return batch.filter(Boolean);
  if (typeof batch.values === 'function') return [...batch.values()].filter(Boolean);
  return [];
}

function findOldestMessageInBatch(messages) {
  let oldest = null;
  for (const msg of messages) {
    if (!msg?.id) continue;
    if (!oldest) {
      oldest = msg;
      continue;
    }
    const curCreated = Number.isFinite(msg.createdTimestamp) ? msg.createdTimestamp : Infinity;
    const oldCreated = Number.isFinite(oldest.createdTimestamp) ? oldest.createdTimestamp : Infinity;
    if (curCreated < oldCreated) {
      oldest = msg;
    } else if (
      curCreated === oldCreated
      && SNOWFLAKE_RE.test(String(msg.id))
      && SNOWFLAKE_RE.test(String(oldest.id))
      && BigInt(msg.id) < BigInt(oldest.id)
    ) {
      oldest = msg;
    }
  }
  return oldest;
}

function computeBackfillCutoffMs(nowDate, lookbackDays, targetDateKeys) {
  const safeLookbackDays = Math.max(1, Number(lookbackDays) || 7);
  let cutoffMs = nowDate.getTime() - safeLookbackDays * DAY_MS;

  const rawTargets = Array.isArray(targetDateKeys)
    ? targetDateKeys
    : typeof targetDateKeys === 'string' && targetDateKeys.trim()
      ? [targetDateKeys]
      : [];
  for (const rawKey of rawTargets) {
    const normalized = normalizeIsoDate(rawKey);
    if (!normalized) continue;
    const [year, month, day] = normalized.split('-').map(Number);
    // Sisakan buffer 2 hari sebelum tanggal target agar aman terhadap perbedaan zona waktu.
    const targetCutoff = Date.UTC(year, month - 1, day - 2);
    if (targetCutoff < cutoffMs) cutoffMs = targetCutoff;
  }
  return cutoffMs;
}

/**
 * Memindai riwayat pesan terbaru di channel D2D untuk menangkap laporan webhook
 * dari D2D Multimedia Launcher yang masuk atau diedit saat bot Altair sedang offline.
 */
export async function backfillD2DWebhookMessages(client, {
  store = d2dReportStore,
  channelId = config.d2dReminderChannelId,
  allowedWebhookIds = config.d2dWebhookIds,
  guildId = config.discordGuildId,
  timeZone = config.timezone,
  now = () => new Date(),
  loggerInstance = logger,
  emitLauncherEvent = null,
  targetDateKeys = null,
  lookbackDays = 7,
  pageLimit = 100,
  maxPages = 3,
} = {}) {
  if (!store || typeof store.upsertWebhookReport !== 'function') {
    return {
      ok: false,
      skipped: true,
      reason: 'store_unsupported',
      scannedCount: 0,
      matchedCount: 0,
      syncedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      syncedMembers: [],
    };
  }
  const safeChannelId = String(channelId ?? '').trim();
  if (!safeChannelId) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_channel',
      scannedCount: 0,
      matchedCount: 0,
      syncedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      syncedMembers: [],
    };
  }
  if (!client?.channels || typeof client.channels.fetch !== 'function') {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_client',
      scannedCount: 0,
      matchedCount: 0,
      syncedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      syncedMembers: [],
    };
  }

  const currentTime = now();
  const cutoffMs = computeBackfillCutoffMs(currentTime, lookbackDays, targetDateKeys);
  const cutoffBucket = new Date(cutoffMs).toISOString().slice(0, 10);
  const inFlightKey = `${safeChannelId}:${cutoffBucket}`;

  let storeInFlight = backfillInFlight.get(store);
  if (!storeInFlight) {
    storeInFlight = new Map();
    backfillInFlight.set(store, storeInFlight);
  }
  const existingRun = storeInFlight.get(inFlightKey);
  if (existingRun) {
    return existingRun;
  }

  const run = (async () => {
    const channel = await client.channels.fetch(safeChannelId);
    if (!channel?.isTextBased?.() || !channel.messages || typeof channel.messages.fetch !== 'function') {
      return {
        ok: false,
        skipped: true,
        reason: 'channel_unreadable',
        scannedCount: 0,
        matchedCount: 0,
        syncedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        syncedMembers: [],
      };
    }

    const limit = Math.min(100, Math.max(1, Number(pageLimit) || 100));
    const pages = Math.max(1, Number(maxPages) || 3);
    const seenIds = new Set();
    const matchedMessages = [];
    let scannedCount = 0;
    let before = null;

    for (let page = 0; page < pages; page += 1) {
      const fetchOptions = before ? { limit, before } : { limit };
      const batchRaw = await channel.messages.fetch(fetchOptions);
      const batch = extractFetchedMessages(batchRaw);
      if (batch.length === 0) break;

      for (const msg of batch) {
        const msgId = msg?.id ? String(msg.id) : '';
        if (msgId && seenIds.has(msgId)) continue;
        if (msgId) seenIds.add(msgId);
        scannedCount += 1;

        if (isD2DLauncherWebhookMessage(msg, { channelId: safeChannelId, allowedWebhookIds })) {
          matchedMessages.push(msg);
        }
      }

      if (batch.length < limit) break;
      const oldest = findOldestMessageInBatch(batch);
      if (!oldest?.id || String(oldest.id) === before) break;
      if (Number.isFinite(oldest.createdTimestamp) && oldest.createdTimestamp < cutoffMs) {
        break;
      }
      before = String(oldest.id);
    }

    matchedMessages.sort(compareMessagesChronologically);

    let syncedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const syncedMembers = [];

    for (const msg of matchedMessages) {
      let parsed;
      try {
        const embed = findD2DLauncherEmbed(msg.embeds);
        parsed = parseD2DWebhookEmbed(embed, { timeZone, now });
      } catch (err) {
        loggerInstance.warn('Melewati pesan webhook D2D tidak valid saat backfill', {
          channelId: safeChannelId,
          messageId: msg?.id ?? null,
          error: err.message,
        });
        skippedCount += 1;
        continue;
      }

      const targetGuildId = String(
        msg.guildId ?? msg.guild?.id ?? channel.guildId ?? channel.guild?.id ?? guildId ?? ''
      ).trim();
      if (!targetGuildId) {
        skippedCount += 1;
        continue;
      }

      const userId = resolveWebhookUserId(parsed);
      const teamReports = store.getReportsForDate(targetGuildId, parsed.dateKey);
      const existing = teamReports.find((item) => item.userId === userId) || null;
      const msgMs = getMessageTimestampMs(msg);
      const existingMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : NaN;

      if (existing?.submitted) {
        if (
          existing.webhookMessageId
          && String(existing.webhookMessageId) === String(msg.id)
          && Number.isFinite(existingMs)
          && msgMs > 0
          && msgMs <= existingMs
        ) {
          skippedCount += 1;
          continue;
        }
        if (Number.isFinite(existingMs) && msgMs > 0 && msgMs < existingMs) {
          skippedCount += 1;
          continue;
        }
      }

      try {
        const res = await syncD2DWebhookMessage(msg, {
          store,
          channelId: safeChannelId,
          allowedWebhookIds,
          guildId: targetGuildId,
          timeZone,
          now,
          loggerInstance,
          emitLauncherEvent,
          isUpdate: Boolean(existing?.submitted),
        });
        if (res?.handled) {
          if (existing?.submitted) updatedCount += 1;
          else syncedCount += 1;
          syncedMembers.push({
            member: res.name,
            dateKey: res.dateKey,
            updated: Boolean(existing?.submitted),
            messageId: msg.id ? String(msg.id) : null,
          });
        } else {
          skippedCount += 1;
        }
      } catch (err) {
        loggerInstance.warn('Gagal menyinkronkan pesan webhook D2D saat backfill', {
          channelId: safeChannelId,
          messageId: msg?.id ?? null,
          error: err.message,
        });
        skippedCount += 1;
      }
    }

    if (syncedCount > 0 || updatedCount > 0) {
      loggerInstance.info('Backfill laporan webhook D2D selesai', {
        channelId: safeChannelId,
        scannedCount,
        matchedCount: matchedMessages.length,
        syncedCount,
        updatedCount,
        skippedCount,
        syncedMembers: syncedMembers.map((item) => `${item.member} (${item.dateKey})`),
      });
    } else {
      loggerInstance.debug('Backfill laporan webhook D2D: semua laporan sudah mutakhir', {
        channelId: safeChannelId,
        scannedCount,
        matchedCount: matchedMessages.length,
        skippedCount,
      });
    }

    return {
      ok: true,
      skipped: false,
      scannedCount,
      matchedCount: matchedMessages.length,
      syncedCount,
      updatedCount,
      skippedCount,
      syncedMembers,
    };
  })();

  storeInFlight.set(inFlightKey, run);
  try {
    return await run;
  } finally {
    if (storeInFlight.get(inFlightKey) === run) {
      storeInFlight.delete(inFlightKey);
    }
  }
}
