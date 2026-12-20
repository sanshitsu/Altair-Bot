import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import {
  d2dReportStore,
  deriveTasksFromLegacyGroups,
  diffCalendarDays,
  formatD2DDate,
  getCurrentD2DDateKey,
  getD2DParentCategory,
  getDeadlineUrgency,
  normalizeD2DTasks,
} from './d2dReports.js';
import { generateReply } from './llm.js';
import { logger } from '../utils/logger.js';

const DIVIDER_HEAVY = '='.repeat(70);
const DIVIDER_LIGHT = '-'.repeat(70);
const MAX_MEMBER_COMPACT_CHARS = 520;
const AI_SUMMARY_MAX_TOKENS = 280;
const AI_SUMMARY_TIMEOUT_MS = 18000;

/**
 * Menghapus seluruh simbol Markdown agar output 100% polos dan rapi di Notepad Windows.
 */
export function sanitizePlaintextForNotepad(text) {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // Buang fenced code block markers
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
    .replace(/```/g, '')
    // Ubah tautan Markdown [label](url) -> label (url)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    // Buang heading Markdown di awal baris
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    // Buang blockquote
    .replace(/^[ \t]*>[ \t]?/gm, '')
    // Buang bold/underline/strikethrough/backtick
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    // Buang italic tunggal yang mengapit teks (*kata* atau _kata_) tanpa merusak snake_case
    .replace(/(^|[\s([{"'])\*([^*\n]+?)\*(?=$|[\s)\]}"'.,:;!?])/g, '$1$2')
    .replace(/(^|[\s([{"'])_([^_\n]+?)_(?=$|[\s)\]}"'.,:;!?])/g, '$1$2')
    // Ubah bullet asterisk di awal baris menjadi tanda strip (-)
    .replace(/^([ \t]*)\*[ \t]+/gm, '$1- ')
    // Hapus sisa karakter markdown yang masih tersisa
    .replace(/\*\*|__|```|`/g, '')
    .replace(/#{2,}/g, '')
    // Rapikan spasi ganda di tengah baris (tanpa merusak indentasi awal baris), spasi akhir baris, dan baris kosong berlebih
    .replace(/(\S)[ \t]{2,}/g, '$1 ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return normalized;
}

export function toWindowsCRLF(text) {
  return `${String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')}\r\n`;
}

export function getD2DRecapFilePath(dateKey, exportsDir = config.d2dExportsDir) {
  const safeDate = String(dateKey ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDate)) {
    throw new Error('Format tanggal rekap harus YYYY-MM-DD.');
  }
  return path.join(exportsDir, `D2D_Multimedia_${safeDate}.txt`);
}

function formatDeadlineTag(task, dateKey) {
  if (!task.deadline) return '';
  const urgency = getDeadlineUrgency(task.deadline, task.status, dateKey);
  if (urgency.state === 'overdue') {
    return `(OVERDUE ${Math.abs(urgency.daysDiff)} HARI - DL: ${urgency.label})`;
  }
  if (urgency.state === 'today') {
    return `(DEADLINE HARI INI - DL: ${urgency.label})`;
  }
  if (urgency.state === 'soon') {
    return `(DEADLINE BESOK - DL: ${urgency.label})`;
  }
  if (task.status !== 'Done') {
    return `(DL: ${urgency.label})`;
  }
  return '';
}

function formatTaskPlainLine(task, dateKey) {
  const category = sanitizePlaintextForNotepad(task.category || 'D2D / Umum');
  const status = sanitizePlaintextForNotepad(task.status || 'On Progress');
  const title = sanitizePlaintextForNotepad(task.title || '');
  const notes = sanitizePlaintextForNotepad(task.notes || '');
  const dlTag = formatDeadlineTag(task, dateKey);
  const backlogTag = task.is_backlog ? '[Backlog] ' : '';

  const parts = [`[${category}] [${status}] ${backlogTag}${title}`];
  if (dlTag) parts.push(dlTag);
  if (notes) parts.push(`- Catatan: ${notes}`);
  return parts.join(' ');
}

function flattenMemberReport(report, dateKey) {
  const rawTasks = Array.isArray(report.tasks) && report.tasks.length > 0
    ? normalizeD2DTasks(report.tasks, { today: dateKey })
    : deriveTasksFromLegacyGroups({
        done: report.done,
        today: report.today,
        blockers: report.blockers,
        date: dateKey,
      });

  const doneItems = [];
  const inProgressItems = [];
  const planItems = [];
  const blockerItems = [];
  const urgentDeadlineItems = [];

  for (const task of rawTasks) {
    const line = formatTaskPlainLine(task, dateKey);
    if (task.status === 'Done') {
      doneItems.push({ task, line });
    } else if (task.status === 'Blocker') {
      blockerItems.push({ task, line });
    } else if (task.status === 'Plan') {
      planItems.push({ task, line });
    } else {
      inProgressItems.push({ task, line });
    }

    if (task.status !== 'Done' && task.deadline) {
      const urgency = getDeadlineUrgency(task.deadline, task.status, dateKey);
      if (['overdue', 'today', 'soon'].includes(urgency.state)) {
        urgentDeadlineItems.push({ task, urgency, line });
      }
    }
  }

  const extraNotes = sanitizePlaintextForNotepad(report.notes ?? '')
    .split('\n')
    .map((line) => line.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean);

  return {
    name: sanitizePlaintextForNotepad(report.name || 'Anggota'),
    submitted: Boolean(report.submitted),
    attendance: report.attendance || 'Masuk',
    source: report.source || (report.submitted ? 'discord' : null),
    tasks: rawTasks,
    doneItems,
    inProgressItems,
    planItems,
    blockerItems,
    urgentDeadlineItems,
    extraNotes,
  };
}

/**
 * Pre-processing & peringkasan input D2D harian sebelum dikirim ke AI agar super hemat token.
 * Murni D2D hari itu (tanpa Rencana Besok), menyertakan [Kategori], [Status], Notes, dan penanda Deadline mepet/overdue.
 */
export function buildCompactAiInput(dateKey, flattenedReports, timeZone = config.timezone) {
  const submitted = flattenedReports.filter((item) => item.submitted);
  const absent = flattenedReports.filter((item) => !item.submitted && item.attendance && item.attendance !== 'Masuk');
  const missing = flattenedReports
    .filter((item) => !item.submitted && (!item.attendance || item.attendance === 'Masuk'))
    .map((item) => item.name);
  const lines = [
    `Tanggal: ${formatD2DDate(dateKey, timeZone)} (${dateKey})`,
    `Pelapor: ${submitted.length}/${flattenedReports.length - absent.length}`,
    absent.length ? `Izin/Cuti/Sakit/Libur: ${absent.map((a) => `${a.name} (${a.attendance})`).join(', ')}` : '',
    missing.length ? `Belum lapor: ${missing.join(', ')}` : 'Belum lapor: tidak ada',
  ].filter(Boolean);

  for (const item of submitted) {
    const ordered = [
      ...item.blockerItems,
      ...item.urgentDeadlineItems.filter((u) => u.task.status !== 'Blocker'),
      ...item.doneItems,
      ...item.inProgressItems.filter((p) => !item.urgentDeadlineItems.some((u) => u.task.task_id === p.task.task_id)),
      ...item.planItems.filter((p) => !item.urgentDeadlineItems.some((u) => u.task.task_id === p.task.task_id)),
    ];
    const seen = new Set();
    const uniqueLines = [];
    for (const entry of ordered) {
      const key = entry.line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueLines.push(entry.line);
      if (uniqueLines.length >= 8) break;
    }
    const compact = `${item.name} -> ${uniqueLines.join(' | ') || 'Tidak ada rincian task'}`;
    lines.push(compact.slice(0, MAX_MEMBER_COMPACT_CHARS));
  }
  return lines.join('\n');
}

function buildFallbackExecutiveSummary(flattenedReports) {
  const submitted = flattenedReports.filter((item) => item.submitted);
  const total = flattenedReports.length;
  const totalDone = submitted.reduce((sum, item) => sum + item.doneItems.length, 0);
  const totalProgress = submitted.reduce((sum, item) => sum + item.inProgressItems.length, 0);
  const totalPlan = submitted.reduce((sum, item) => sum + (item.planItems?.length || 0), 0);
  const totalBlocker = submitted.reduce((sum, item) => sum + item.blockerItems.length, 0);
  const urgentList = submitted.flatMap((item) =>
    item.urgentDeadlineItems.map((u) => `${item.name} - [${u.task.category}] ${u.task.title} (${u.urgency.badge})`)
  );
  const blockerList = submitted.flatMap((item) =>
    item.blockerItems.map((b) => `${item.name}: ${b.task.title}${b.task.notes ? ` (${b.task.notes})` : ''}`)
  );

  if (submitted.length === 0) {
    return [
      `- Belum ada laporan D2D yang masuk dari Divisi Multimedia (${submitted.length}/${total} member).`,
      '- Tim diharapkan segera mengirimkan laporan melalui D2D Member Launcher atau Discord.',
    ].join('\n');
  }

  const planSuffix = totalPlan > 0 ? `, ${totalPlan} Plan` : '';
  const lines = [
    `- Total pelapor: ${submitted.length} dari ${total} member Multimedia (${totalDone} Done, ${totalProgress} On Progress${planSuffix}, ${totalBlocker} Blocker).`,
    blockerList.length > 0
      ? `- Sorotan Blocker: ${blockerList.slice(0, 3).join('; ')}.`
      : '- Sorotan Blocker: Tidak ada kendala/blocker yang dilaporkan hari ini.',
    urgentList.length > 0
      ? `- Perhatian Deadline: ${urgentList.slice(0, 3).join('; ')}.`
      : '- Perhatian Deadline: Tidak ada pekerjaan overdue atau deadline mendesak.',
  ];
  return lines.join('\n');
}

async function generateExecutiveSummary(dateKey, flattenedReports, {
  generate = generateReply,
  timeZone = config.timezone,
  loggerInstance = logger,
  allowAi = true,
} = {}) {
  const fallback = buildFallbackExecutiveSummary(flattenedReports);
  const submitted = flattenedReports.filter((item) => item.submitted);
  if (!allowAi || submitted.length === 0) {
    return { text: fallback, usedAi: false };
  }
  if (generate === generateReply && config.llmApiKeys.length === 0 && config.fallbackProviders.length === 0) {
    return { text: fallback, usedAi: false };
  }

  const compactInput = buildCompactAiInput(dateKey, flattenedReports, timeZone);
  const systemPrompt = [
    'Anda adalah asisten rekap laporan D2D harian Divisi Multimedia.',
    'Tulis RINGKASAN EKSEKUTIF murni untuk hari ini (tanpa rencana besok) dalam bahasa Indonesia profesional.',
    'Aturan ketat:',
    '- Maksimal 3 sampai 4 baris padat, setiap baris diawali tanda strip (- ).',
    '- Mencakup: jumlah member melapor, fokus pekerjaan utama berdasarkan [Kategori] dan [Status], highlight [Blocker] beserta notes-nya, serta sorotan task yang deadline mepet/overdue (jika ada).',
    '- DILARANG keras memakai simbol Markdown (**, ##, __, *, backtick) dan jangan mengarang data di luar input.',
    '- Keluarkan hanya poin ringkasan tanpa judul atau pembuka.',
  ].join('\n');

  try {
    const result = await generate({
      model: config.llmLightModel || config.llmModel,
      system: systemPrompt,
      messages: [{ role: 'user', text: compactInput }],
      maxOutputTokens: AI_SUMMARY_MAX_TOKENS,
      maxAttempts: 3,
      timeoutMs: Math.min(config.llmAttemptTimeoutMs, AI_SUMMARY_TIMEOUT_MS),
    });

    const cleaned = sanitizePlaintextForNotepad(result?.text ?? '');
    if (!cleaned) {
      return { text: fallback, usedAi: false };
    }

    const lines = cleaned
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4)
      .map((line) => (line.startsWith('- ') ? line : `- ${line.replace(/^[-•\d.)\s]+/, '')}`));

    return {
      text: lines.length > 0 ? lines.join('\n') : fallback,
      usedAi: lines.length > 0,
    };
  } catch (error) {
    loggerInstance.warn('Gagal menyusun ringkasan AI untuk rekap D2D; memakai ringkasan deterministik.', {
      dateKey,
      error: error.message,
    });
    return { text: fallback, usedAi: false };
  }
}

function formatSourceLabel(source) {
  if (source === 'd2d-launcher') return 'D2D Launcher';
  if (source === 'discord') return 'Discord';
  return 'Sistem Altair';
}

function formatPrintedAt(date, timeZone) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

function formatPlaintextDocument({ dateKey, summaryText, flattenedReports, timeZone, printedAt }) {
  const dateLabel = formatD2DDate(dateKey, timeZone);
  const submitted = flattenedReports.filter((item) => item.submitted);
  const absent = flattenedReports.filter((item) => !item.submitted && item.attendance && item.attendance !== 'Masuk');
  const missing = flattenedReports.filter((item) => !item.submitted && (!item.attendance || item.attendance === 'Masuk'));
  const allUrgent = submitted.flatMap((member) =>
    member.urgentDeadlineItems.map((u) => ({ member: member.name, ...u }))
  );

  const dividerMember = '  ' + '- '.repeat(34).trim();
  const blocks = [
    DIVIDER_HEAVY,
    '',
    `  LAPORAN D2D DIVISI MULTIMEDIA - ${dateLabel}`,
    '',
    DIVIDER_HEAVY,
    '',
    '',
    'RINGKASAN EKSEKUTIF',
    DIVIDER_LIGHT,
    '',
    sanitizePlaintextForNotepad(summaryText),
  ];

  if (allUrgent.length > 0) {
    blocks.push(
      '',
      '',
      'SOROTAN DEADLINE MEPET / OVERDUE',
      DIVIDER_LIGHT,
      ''
    );
    allUrgent.forEach((item, uIdx) => {
      blocks.push(`  - ${item.member}: ${item.line}`);
      if (uIdx < allUrgent.length - 1) blocks.push('');
    });
  }

  blocks.push(
    '',
    '',
    'RINCIAN PER MEMBER',
    DIVIDER_LIGHT,
    ''
  );

  if (submitted.length === 0) {
    blocks.push('  - Belum ada laporan member yang masuk pada tanggal ini.');
  } else {
    submitted.forEach((member, index) => {
      const planLabel = member.planItems?.length ? `, ${member.planItems.length} Plan` : '';
      const countsLabel = `${member.doneItems.length} Done, ${member.inProgressItems.length} On Progress${planLabel}, ${member.blockerItems.length} Blocker`;
      blocks.push(`  ${index + 1}. ${member.name.toUpperCase()}`);
      blocks.push(`     Sumber    : Via ${formatSourceLabel(member.source)}`);
      blocks.push(`     Ringkasan : ${countsLabel}`);
      blocks.push('');

      const orderedTasks = [
        ...member.blockerItems,
        ...member.inProgressItems,
        ...(member.planItems || []),
        ...member.doneItems,
      ];
      if (orderedTasks.length > 0) {
        orderedTasks.forEach((item, tIdx) => {
          blocks.push(`     - ${item.line}`);
          if (tIdx < orderedTasks.length - 1) blocks.push('');
        });
      } else {
        blocks.push('     - Tidak ada rincian task.');
      }

      if (member.extraNotes.length > 0) {
        blocks.push('', '     Catatan Tambahan:');
        for (const note of member.extraNotes) blocks.push(`     - ${note}`);
      }

      if (index < submitted.length - 1) {
        blocks.push('', dividerMember, '');
      }
    });
  }

  if (absent.length > 0) {
    blocks.push(
      '',
      '',
      'STATUS KEHADIRAN (IZIN / CUTI / SAKIT / LIBUR)',
      DIVIDER_LIGHT,
      ''
    );
    for (const member of absent) {
      blocks.push(`  - ${member.name}: ${member.attendance}`);
    }
  }

  blocks.push(
    '',
    '',
    'DAFTAR MEMBER BELUM MELAPOR',
    DIVIDER_LIGHT,
    ''
  );
  if (missing.length > 0) {
    for (const member of missing) {
      blocks.push(`  - ${member.name}`);
    }
  } else {
    blocks.push('  - Tidak ada (seluruh member masuk telah melapor).');
  }

  blocks.push(
    '',
    '',
    DIVIDER_HEAVY,
    `  Dibuat oleh Altair D2D Recap  |  ${formatPrintedAt(printedAt, timeZone)} WIB`,
    DIVIDER_HEAVY
  );

  // Sanitize final text untuk menjamin 0 simbol Markdown sebelum menulis file
  const sanitized = sanitizePlaintextForNotepad(blocks.join('\n'));
  return toWindowsCRLF(sanitized);
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {}
    throw error;
  }
}

export async function generateD2DPlaintextRecap({
  guildId = config.discordGuildId,
  dateKey,
  store = d2dReportStore,
  generate = generateReply,
  timeZone = config.timezone,
  now = () => new Date(),
  exportsDir = config.d2dExportsDir,
  loggerInstance = logger,
  allowAi = true,
  writeToDisk = true,
} = {}) {
  const targetGuildId = String(guildId ?? '').trim();
  if (!targetGuildId) {
    throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk rekap D2D.');
  }
  const currentTime = now();
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? '').trim())
    ? String(dateKey).trim()
    : getCurrentD2DDateKey(currentTime, timeZone);

  const reports = store.getReportsForDate(targetGuildId, targetDate);
  const flattenedReports = reports.map((report) => flattenMemberReport(report, targetDate));
  const summary = await generateExecutiveSummary(targetDate, flattenedReports, {
    generate,
    timeZone,
    loggerInstance,
    allowAi,
  });

  const content = formatPlaintextDocument({
    dateKey: targetDate,
    summaryText: summary.text,
    flattenedReports,
    timeZone,
    printedAt: currentTime,
  });

  const filePath = getD2DRecapFilePath(targetDate, exportsDir);
  if (writeToDisk) {
    writeFileAtomic(filePath, content);
    loggerInstance.info('Rekap plaintext D2D berhasil disimpan', {
      dateKey: targetDate,
      filePath,
      usedAi: summary.usedAi,
      submittedCount: flattenedReports.filter((item) => item.submitted).length,
      totalMembers: flattenedReports.length,
    });
  }

  return {
    dateKey: targetDate,
    filePath,
    content,
    usedAi: summary.usedAi,
    submittedCount: flattenedReports.filter((item) => item.submitted).length,
    totalMembers: flattenedReports.length,
    absentMembers: flattenedReports
      .filter((item) => !item.submitted && item.attendance && item.attendance !== 'Masuk')
      .map((item) => ({ name: item.name, attendance: item.attendance })),
    missingMembers: flattenedReports
      .filter((item) => !item.submitted && (!item.attendance || item.attendance === 'Masuk'))
      .map((item) => item.name),
    reports,
  };
}

export function getD2DWeeklyRecapFilePath(dateKey, exportsDir = config.d2dExportsDir) {
  const safeDate = String(dateKey ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDate)) {
    throw new Error('Format tanggal rekap mingguan harus YYYY-MM-DD.');
  }
  return path.join(exportsDir, `D2D_Multimedia_Weekly_${safeDate}.txt`);
}

function getWeekDateKeys(referenceDateKey, includeSaturday = true) {
  const [year, month, day] = String(referenceDateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day, 12));
  const dayOfWeek = dt.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const mondayMs = dt.getTime() + diffToMonday * 86400000;
  const totalDays = includeSaturday ? 6 : 5;
  const keys = [];
  for (let i = 0; i < totalDays; i += 1) {
    keys.push(new Date(mondayMs + i * 86400000).toISOString().slice(0, 10));
  }
  return keys;
}

/**
 * Generator Rekap Mingguan (Senin-Sabtu) ke format plaintext (.txt) siap Notepad:
 * 1. Total task selesai (Done) & rekap kehadiran per member
 * 2. Proporsi jumlah & persentase task per kategori/sub-kategori
 * 3. Daftar Blocker Mengendap (> 2 hari) beserta pemilik & lama hari mengendap
 */
export async function generateD2DWeeklyPlaintextRecap({
  guildId = config.discordGuildId,
  dateKey,
  store = d2dReportStore,
  timeZone = config.timezone,
  now = () => new Date(),
  exportsDir = config.d2dExportsDir,
  includeSaturday = true,
  loggerInstance = logger,
  writeToDisk = true,
} = {}) {
  const targetGuildId = String(guildId ?? '').trim();
  if (!targetGuildId) {
    throw new Error('DISCORD_GUILD_ID belum dikonfigurasi untuk rekap mingguan D2D.');
  }
  const currentTime = now();
  const refDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? '').trim())
    ? String(dateKey).trim()
    : getCurrentD2DDateKey(currentTime, timeZone);

  const weekDates = getWeekDateKeys(refDate, includeSaturday);
  const startDate = weekDates[0];
  const endDate = weekDates[weekDates.length - 1];

  const memberDone = new Map();
  const memberAttendance = new Map();
  const categoryCounts = new Map();
  const seenDoneTaskIds = new Set();
  const seenCategoryTaskIds = new Set();
  const staleBlockers = new Map();

  for (const d of weekDates) {
    const dayReports = store.getReportsForDate(targetGuildId, d);
    for (const report of dayReports) {
      const name = sanitizePlaintextForNotepad(report.name || 'Anggota');
      if (!memberDone.has(name)) memberDone.set(name, 0);
      if (!memberAttendance.has(name)) {
        memberAttendance.set(name, { Masuk: 0, Izin: 0, Cuti: 0, Sakit: 0, Libur: 0, reportedDays: 0 });
      }
      const attMap = memberAttendance.get(name);
      const att = report.attendance || 'Masuk';
      attMap[att] = (attMap[att] || 0) + 1;
      if (report.submitted) attMap.reportedDays += 1;

      const tasks = Array.isArray(report.tasks) ? normalizeD2DTasks(report.tasks, { today: d }) : [];
      for (const task of tasks) {
        const uniq = `${name}::${task.task_id}`;
        if (!seenCategoryTaskIds.has(uniq)) {
          seenCategoryTaskIds.add(uniq);
          const parent = task.parent_category || getD2DParentCategory(task.category);
          const label = parent && parent !== task.category ? `${parent} > ${task.category}` : task.category;
          categoryCounts.set(label, (categoryCounts.get(label) || 0) + 1);
        }
        if (task.status === 'Done' && !seenDoneTaskIds.has(uniq)) {
          seenDoneTaskIds.add(uniq);
          memberDone.set(name, (memberDone.get(name) || 0) + 1);
        }
        if (task.status === 'Blocker') {
          const since = task.blocker_since || task.origin_date || d;
          const daysStuck = diffCalendarDays(since, refDate);
          if (daysStuck !== null && daysStuck > 2) {
            staleBlockers.set(uniq, {
              member: name,
              category: task.category,
              title: sanitizePlaintextForNotepad(task.title),
              notes: sanitizePlaintextForNotepad(task.notes || ''),
              since,
              daysStuck,
            });
          }
        } else if (staleBlockers.has(uniq)) {
          staleBlockers.delete(uniq);
        }
      }
    }
  }

  const totalCategorized = [...categoryCounts.values()].reduce((s, n) => s + n, 0);
  const sortedCategories = [...categoryCounts.entries()].sort((a, b) => b[1] - a[1]);
  const blockerList = [...staleBlockers.values()].sort((a, b) => b.daysStuck - a.daysStuck);

  const blocks = [
    DIVIDER_HEAVY,
    '',
    `  REKAP MINGGUAN D2D DIVISI MULTIMEDIA (${startDate} s/d ${endDate})`,
    '',
    DIVIDER_HEAVY,
    '',
    '',
    '1. TOTAL TASK SELESAI (DONE) & KEHADIRAN PER MEMBER',
    DIVIDER_LIGHT,
    '',
  ];

  for (const [name, doneCount] of memberDone.entries()) {
    const att = memberAttendance.get(name) || {};
    const absenceList = ['Izin', 'Cuti', 'Sakit', 'Libur']
      .filter((k) => (att[k] || 0) > 0)
      .map((k) => `${k} ${att[k]}h`);
    const attSummary = absenceList.length > 0
      ? `Lapor ${att.reportedDays || 0} hari  |  ${absenceList.join(', ')}`
      : `Lapor ${att.reportedDays || 0} hari  |  Hadir penuh`;
    blocks.push(`  - ${name}: ${doneCount} task selesai (${attSummary})`);
  }

  blocks.push(
    '',
    '',
    '2. PROPORSI BEBAN KERJA PER KATEGORI / SUB-KATEGORI',
    DIVIDER_LIGHT,
    ''
  );
  if (sortedCategories.length === 0) {
    blocks.push('  - Belum ada data task tercatat pada rentang minggu ini.');
  } else {
    for (const [label, count] of sortedCategories) {
      const pct = totalCategorized > 0 ? Math.round((count / totalCategorized) * 100) : 0;
      blocks.push(`  - ${label}: ${count} task (${pct}%)`);
    }
  }

  blocks.push(
    '',
    '',
    '3. DAFTAR BLOCKER MENGENDAP (> 2 HARI)',
    DIVIDER_LIGHT,
    ''
  );
  if (blockerList.length === 0) {
    blocks.push('  - Tidak ada blocker yang mengendap lebih dari 2 hari.');
  } else {
    blockerList.forEach((b, bIdx) => {
      blocks.push(`  - ${b.member} | [${b.category}] ${b.title} (Mengendap ${b.daysStuck} hari sejak ${b.since})`);
      if (b.notes) {
        blocks.push(`    Catatan: ${b.notes}`);
      }
      if (bIdx < blockerList.length - 1) blocks.push('');
    });
  }

  blocks.push(
    '',
    '',
    DIVIDER_HEAVY,
    `  Dibuat oleh Altair Weekly D2D Recap  |  ${formatPrintedAt(currentTime, timeZone)} WIB`,
    DIVIDER_HEAVY
  );

  const content = toWindowsCRLF(sanitizePlaintextForNotepad(blocks.join('\n')));
  const filePath = getD2DWeeklyRecapFilePath(refDate, exportsDir);

  if (writeToDisk) {
    writeFileAtomic(filePath, content);
    loggerInstance.info('Rekap mingguan D2D berhasil disimpan', {
      startDate,
      endDate,
      filePath,
      staleBlockerCount: blockerList.length,
    });
  }

  return {
    startDate,
    endDate,
    dateKey: refDate,
    filePath,
    content,
    totalTasks: totalCategorized,
    staleBlockerCount: blockerList.length,
    staleBlockers: blockerList,
  };
}
