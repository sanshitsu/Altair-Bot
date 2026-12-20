// Klien Discord Webhook untuk D2D Member Launcher V2 (?wait=true & PATCH edit sync tanpa kolom Besok).
const {
  countTasksByStatus,
  migrateLegacyRecordToTasks,
  normalizeTaskList,
} = require('./taskModel.js');

const D2D_LAUNCHER_FOOTER_V1 = 'D2D_LAUNCHER_V1';
const D2D_LAUNCHER_FOOTER = 'D2D_LAUNCHER_V2';
const EMBED_FIELD_LIMIT = 1024;
const COLOR_SUBMITTED = 0x58a6ff;
const COLOR_ALL_DONE = 0x22c55e;
const COLOR_HAS_BLOCKER = 0xef4444;
const COLOR_EDITED = 0x3fb950;
const SNOWFLAKE_RE = /^\d{17,20}$/;

function normalizeFieldValue(value, fallback = '-') {
  const cleaned = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= EMBED_FIELD_LIMIT) return cleaned;
  return `${cleaned.slice(0, EMBED_FIELD_LIMIT - 4).trimEnd()} ...`;
}

function validateReportPayload(report, { categories, defaultDeadlineTime } = {}) {
  const member = String(report?.member ?? '').trim();
  const date = String(report?.date ?? '').trim();
  const rawUid = String(report?.discordUserId ?? report?.discord_user_id ?? '').trim();
  const discordUserId = SNOWFLAKE_RE.test(rawUid) ? rawUid : null;

  if (!member) {
    return { ok: false, error: 'Pilih nama member Multimedia terlebih dahulu.' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, error: 'Tanggal laporan tidak valid.' };
  }

  let tasks = [];
  if (Array.isArray(report?.tasks)) {
    tasks = normalizeTaskList(report.tasks, { today: date, categories, defaultDeadlineTime });
  } else {
    tasks = migrateLegacyRecordToTasks(report, { today: date, categories, defaultDeadlineTime });
  }

  if (tasks.length === 0) {
    return { ok: false, error: 'Tambahkan minimal satu task pada daftar D2D hari ini.' };
  }

  return {
    ok: true,
    data: {
      member,
      discordUserId,
      date,
      tasks,
      planeVerified: report?.planeVerified === true,
    },
  };
}

function formatTaskEmbedEntry(task) {
  const metaParts = [];
  if (task.deadline) {
    const dlText = task.deadline_time ? `${task.deadline} ${task.deadline_time}` : task.deadline;
    metaParts.push(`\`DL: ${dlText}\``);
  }
  if (task.is_backlog) {
    metaParts.push('`Backlog`');
  }
  if (task.task_id) {
    metaParts.push(`\`#${task.task_id}\``);
  }
  const suffix = metaParts.length ? ` · ${metaParts.join(' · ')}` : '';
  const safeCategory = String(task.category || 'D2D / Umum').replace(/[\[\]]/g, '').trim() || 'D2D / Umum';
  const line1 = `- **[${safeCategory}]** ${task.title}${suffix}`;
  if (task.notes) {
    return `${line1}\n  ↳ Catatan: ${task.notes}`;
  }
  return line1;
}

function chunkTaskEntriesToFields(baseName, tasks) {
  if (!tasks.length) return [];
  const fields = [];
  let currentChunk = [];
  let currentLength = 0;

  const flush = () => {
    if (!currentChunk.length) return;
    const fieldName = fields.length === 0 ? baseName : `${baseName} (${fields.length + 1})`;
    fields.push({
      name: fieldName,
      value: normalizeFieldValue(currentChunk.join('\n'), '-'),
      inline: false,
    });
    currentChunk = [];
    currentLength = 0;
  };

  for (const task of tasks) {
    const entry = formatTaskEmbedEntry(task);
    const safeEntry = entry.length > EMBED_FIELD_LIMIT
      ? `${entry.slice(0, EMBED_FIELD_LIMIT - 4).trimEnd()} ...`
      : entry;
    const addedLen = currentChunk.length === 0 ? safeEntry.length : safeEntry.length + 1;
    if (currentChunk.length > 0 && currentLength + addedLen > EMBED_FIELD_LIMIT) {
      flush();
    }
    currentChunk.push(safeEntry);
    currentLength += currentChunk.length === 1 ? safeEntry.length : safeEntry.length + 1;
  }
  flush();
  return fields;
}

function buildWebhookPayload(report, { isEdit = false } = {}) {
  const timestamp = new Date().toISOString();
  const tasks = Array.isArray(report?.tasks) ? report.tasks : [];
  const counts = countTasksByStatus(tasks, report?.date || '');

  const doneTasks = tasks.filter((t) => t.status === 'Done');
  const progressTasks = tasks.filter((t) => t.status === 'On Progress');
  const planTasks = tasks.filter((t) => t.status === 'Plan');
  const blockerTasks = tasks.filter((t) => t.status === 'Blocker');

  const summaryParts = [
    `${counts.done} Done`,
    `${counts.onProgress} On Progress`,
    ...(counts.plan > 0 ? [`${counts.plan} Plan`] : []),
    ...(counts.blocker > 0 ? [`${counts.blocker} Blocker`] : []),
  ];

  const fields = [
    { name: 'Member', value: normalizeFieldValue(report.member), inline: true },
    { name: 'Tanggal', value: normalizeFieldValue(report.date), inline: true },
    { name: 'Ringkasan', value: summaryParts.join(' · '), inline: true },
    ...chunkTaskEntriesToFields('Selesai', doneTasks),
    ...chunkTaskEntriesToFields('On Progress', progressTasks),
    ...chunkTaskEntriesToFields('Plan', planTasks),
    ...chunkTaskEntriesToFields('Blocker', blockerTasks),
  ];

  const color = counts.blocker > 0
    ? COLOR_HAS_BLOCKER
    : counts.total > 0 && counts.done === counts.total
      ? COLOR_ALL_DONE
      : isEdit
        ? COLOR_EDITED
        : COLOR_SUBMITTED;

  const uid = report?.discordUserId && SNOWFLAKE_RE.test(String(report.discordUserId))
    ? String(report.discordUserId)
    : null;
  // plane:verified = seluruh task Plane di laporan ini sudah dicocokkan dengan UUID pelapor
  const footerText = [
    D2D_LAUNCHER_FOOTER,
    ...(uid ? [`uid:${uid}`] : []),
    ...(uid && report?.planeVerified === true ? ['plane:verified'] : []),
  ].join(' | ');

  return {
    username: 'D2D Multimedia',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: isEdit
          ? `Laporan D2D (Update) — ${report.member}`
          : `Laporan D2D — ${report.member}`,
        color,
        fields,
        footer: {
          text: footerText,
        },
        timestamp,
      },
    ],
  };
}

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`Koneksi ke Discord melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik). Data lokal Anda tetap tersimpan.`);
    }
    throw new Error(`Gagal menghubungi Discord Webhook: ${error.message || 'kesalahan jaringan'}. Data lokal Anda tetap tersimpan.`);
  } finally {
    clearTimeout(timer);
  }
}

function stripWebhookQuery(webhookUrl) {
  const url = new URL(webhookUrl);
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

async function checkWebhookConnection(webhookUrl, { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const baseUrl = stripWebhookQuery(webhookUrl);
  const response = await fetchWithTimeout(fetchImpl, baseUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  }, timeoutMs);

  if (!response.ok) {
    throw new Error(`Webhook tidak dapat diakses (HTTP ${response.status}). Periksa webhookUrl di config.json.`);
  }
  const info = await response.json().catch(() => ({}));
  return {
    ok: true,
    webhookId: info?.id || '',
    webhookName: info?.name || 'Discord Webhook',
    channelId: info?.channel_id || '',
  };
}

async function sendOrEditWebhookReport({
  webhookUrl,
  report,
  existingMessageId = null,
  timeoutMs = 10000,
  fetchImpl = globalThis.fetch,
  categories,
  defaultDeadlineTime,
}) {
  const validated = validateReportPayload(report, { categories, defaultDeadlineTime });
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  const baseUrl = stripWebhookQuery(webhookUrl);
  const cleanMessageId = typeof existingMessageId === 'string' && /^\d{17,20}$/.test(existingMessageId.trim())
    ? existingMessageId.trim()
    : null;

  if (cleanMessageId) {
    const patchUrl = `${baseUrl}/messages/${cleanMessageId}`;
    const patchResponse = await fetchWithTimeout(fetchImpl, patchUrl, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(buildWebhookPayload(validated.data, { isEdit: true })),
    }, timeoutMs);

    if (patchResponse.ok) {
      const updated = await patchResponse.json().catch(() => ({}));
      return {
        ok: true,
        mode: 'edit',
        messageId: String(updated?.id || cleanMessageId),
        data: validated.data,
      };
    }

    // Jika pesan sebelumnya dihapus di Discord (404), lanjut kirim ulang sebagai pesan baru
    if (patchResponse.status !== 404) {
      const errText = await patchResponse.text().catch(() => '');
      throw new Error(`Gagal memperbarui laporan di Discord (HTTP ${patchResponse.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`);
    }
  }

  const postUrl = `${baseUrl}?wait=true`;
  const postResponse = await fetchWithTimeout(fetchImpl, postUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(buildWebhookPayload(validated.data, { isEdit: false })),
  }, timeoutMs);

  if (!postResponse.ok) {
    const errText = await postResponse.text().catch(() => '');
    throw new Error(`Gagal mengirim laporan ke Discord (HTTP ${postResponse.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`);
  }

  const created = await postResponse.json().catch(() => null);
  const messageId = created?.id ? String(created.id) : '';
  if (!messageId) {
    throw new Error('Discord tidak mengembalikan message_id (?wait=true).');
  }

  return {
    ok: true,
    mode: cleanMessageId ? 'recreated' : 'create',
    messageId,
    data: validated.data,
  };
}

module.exports = {
  D2D_LAUNCHER_FOOTER,
  D2D_LAUNCHER_FOOTER_V1,
  buildWebhookPayload,
  checkWebhookConnection,
  formatTaskEmbedEntry,
  sendOrEditWebhookReport,
  validateReportPayload,
};
