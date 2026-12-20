import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EmbedBuilder } from 'discord.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getPlaneUserId as lookupPlaneUserId } from './planeMembers.js';

export const D2D_MEMBERS = Object.freeze({
  '100000000000000001': 'Alice',
  '100000000000000002': 'Bob',
  '100000000000000003': 'Charlie',
  '100000000000000004': 'Diana',
  '100000000000000005': 'Evan',
});

export const D2D_MEMBER_ROLES = Object.freeze({
  '100000000000000001': 'leader',
  '100000000000000002': 'co-leader',
  '100000000000000003': 'member',
  '100000000000000004': 'member',
  '100000000000000005': 'member',
});

export const D2D_ATTENDANCE_STATUSES = Object.freeze(['Masuk', 'Izin', 'Cuti', 'Sakit', 'Libur']);

export const D2D_DEFAULT_CATEGORIES = Object.freeze([
  // Digital Design
  { name: 'Single Post Feed', parent: 'Digital Design', color: '#8B5CF6' },
  { name: 'Announcement / Pengumuman', parent: 'Digital Design', color: '#8B5CF6' },
  { name: 'Monthly Design / Kalender Rilis', parent: 'Digital Design', color: '#8B5CF6' },
  { name: 'Kolase Feed Media Sosial', parent: 'Digital Design', color: '#8B5CF6' },
  { name: 'Cover', parent: 'Digital Design', color: '#F97316' },
  { name: 'Singpost', parent: 'Digital Design', color: '#8B5CF6' },
  // Kolase & Revisi Image
  { name: 'Kolase Multi-Produk', parent: 'Kolase & Revisi Image', color: '#EC4899' },
  { name: 'Sensor Gambar Figure/Merch', parent: 'Kolase & Revisi Image', color: '#EC4899' },
  { name: 'Revisi Image / Cutout', parent: 'Kolase & Revisi Image', color: '#EC4899' },
  // Promotional Design
  { name: 'Thematic Sale', parent: 'Promotional Design', color: '#F59E0B' },
  { name: 'Special Sale / Flash Sale', parent: 'Promotional Design', color: '#F59E0B' },
  { name: 'Campaign / Pre-Order Launch', parent: 'Promotional Design', color: '#F59E0B' },
  { name: 'Giveaway & Komunitas', parent: 'Promotional Design', color: '#F59E0B' },
  // Single Printing
  { name: 'Single Print', parent: 'Single Printing', color: '#06B6D4' },
  { name: 'Standee Akrilik / Figure', parent: 'Single Printing', color: '#06B6D4' },
  { name: 'X-Banner / Roll-up Banner', parent: 'Single Printing', color: '#06B6D4' },
  { name: 'Store Design / POS Display', parent: 'Single Printing', color: '#06B6D4' },
  { name: 'Wallpaper / Wall Graphic', parent: 'Single Printing', color: '#06B6D4' },
  // Offset Printing
  { name: 'Offset', parent: 'Offset Printing', color: '#3B82F6' },
  { name: 'Dus Kemasan (Packaging Box)', parent: 'Offset Printing', color: '#3B82F6' },
  { name: 'Brosur Lipat', parent: 'Offset Printing', color: '#3B82F6' },
  { name: 'Paper Bag', parent: 'Offset Printing', color: '#3B82F6' },
  { name: 'Postcard / Art Card', parent: 'Offset Printing', color: '#3B82F6' },
  { name: 'Kipas Promosi', parent: 'Offset Printing', color: '#3B82F6' },
  // Event Design
  { name: 'Backdrop Panggung', parent: 'Event Design', color: '#10B981' },
  { name: 'Branding Booth & Pameran', parent: 'Event Design', color: '#10B981' },
  { name: 'Signage & Wayfinding', parent: 'Event Design', color: '#10B981' },
  { name: 'Key Visual (KV) Event', parent: 'Event Design', color: '#10B981' },
  // Umum & Lainnya
  { name: 'D2D / Umum', parent: 'Umum & Lainnya', color: '#64748B' },
  { name: 'Extra', parent: 'Umum & Lainnya', color: '#EC4899' },
]);

export const D2D_TASK_STATUSES = Object.freeze(['Plan', 'On Progress', 'Blocker', 'Done']);
export const D2D_DEFAULT_CATEGORY = 'D2D / Umum';
export const D2D_DEFAULT_DEADLINE_TIME = '18:00';
export const D2D_TASK_LIMIT = 50;
export const D2D_MAIN_TASK_LIMIT = 100;
export const D2D_NOTES_LIMIT = 300;

const HISTORY_LIMIT_DAYS = 30;
const DONE_COLOR = 0x22c55e;
const IN_PROGRESS_COLOR = 0xf59e0b;
const BLOCKER_COLOR = 0xef4444;
const EMPTY_COLOR = 0x747f8d;
const EMPTY_PLACEHOLDER_RE = /^(?:-|–|—|none|n\/a|nihil|tidak ada|belum ada|kosong|\.+)$/i;
const SNOWFLAKE_RE = /^\d{17,20}$/;
const SHORT_MONTHS_ID = Object.freeze([
  'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
  'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des',
]);

export function findD2DMemberByNameOrId(memberInput) {
  const raw = String(memberInput ?? '').trim();
  if (!raw) return null;
  if (Object.hasOwn(D2D_MEMBERS, raw)) {
    return { userId: raw, name: D2D_MEMBERS[raw] };
  }
  const normalized = raw.normalize('NFKC').toLocaleLowerCase('id-ID');
  for (const [userId, name] of Object.entries(D2D_MEMBERS)) {
    if (name.normalize('NFKC').toLocaleLowerCase('id-ID') === normalized) {
      return { userId, name };
    }
  }
  return null;
}

function normalizeGroupName(name) {
  return String(name ?? '').normalize('NFKC').trim().toLocaleLowerCase('id-ID');
}

function normalizeOptionalText(value, maxLen = 1500) {
  const cleaned = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned || EMPTY_PLACEHOLDER_RE.test(cleaned)) return '';
  return cleaned.slice(0, maxLen);
}

export function generateD2DTaskId() {
  return `t_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

export function normalizeD2DStatus(rawStatus) {
  const key = normalizeGroupName(rawStatus);
  if (key === 'done' || key === 'selesai' || key === 'completed') return 'Done';
  if (key === 'blocker' || key === 'kendala' || key === 'blocked') return 'Blocker';
  if (key === 'plan' || key === 'planned' || key === 'rencana' || key === 'todo' || key === 'to do' || key === 'backlog') return 'Plan';
  return 'On Progress';
}

export function normalizeD2DAttendance(rawStatus) {
  const key = normalizeGroupName(rawStatus);
  if (key === 'izin') return 'Izin';
  if (key === 'cuti') return 'Cuti';
  if (key === 'sakit') return 'Sakit';
  if (key === 'libur' || key === 'off') return 'Libur';
  return 'Masuk';
}

export function getD2DParentCategory(categoryName) {
  const key = normalizeGroupName(categoryName);
  const match = D2D_DEFAULT_CATEGORIES.find((cat) => normalizeGroupName(cat.name) === key);
  return match?.parent || 'Umum & Lainnya';
}

export function normalizeD2DCategory(rawCategory) {
  const cleaned = String(rawCategory ?? '').trim();
  if (!cleaned) return D2D_DEFAULT_CATEGORY;
  const key = normalizeGroupName(cleaned);
  const match = D2D_DEFAULT_CATEGORIES.find((cat) => normalizeGroupName(cat.name) === key);
  if (match) return match.name;
  if (key.includes('singpost') || key.includes('signpost')) return 'Singpost';
  if (key === 'umum' || key === 'd2d' || key === 'd2d harian') return D2D_DEFAULT_CATEGORY;
  return cleaned.slice(0, 40);
}

export function normalizeIsoDate(rawDate) {
  const cleaned = String(rawDate ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return null;
  const [year, month, day] = cleaned.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime())
    || dt.getUTCFullYear() !== year
    || dt.getUTCMonth() !== month - 1
    || dt.getUTCDate() !== day
  ) {
    return null;
  }
  return cleaned;
}

export function normalizeDeadlineTime(rawTime) {
  const cleaned = String(rawTime ?? '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(cleaned) ? cleaned : null;
}

export function diffCalendarDays(fromDateKey, toDateKey) {
  const a = normalizeIsoDate(fromDateKey);
  const b = normalizeIsoDate(toDateKey);
  if (!a || !b) return null;
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

export function formatShortD2DDate(dateKey) {
  const safe = normalizeIsoDate(dateKey);
  if (!safe) return '';
  const [, month, day] = safe.split('-').map(Number);
  return `${day} ${SHORT_MONTHS_ID[month - 1] || month}`;
}

export function getDeadlineUrgency(deadline, status, todayKey) {
  const safeDeadline = normalizeIsoDate(deadline);
  if (!safeDeadline) return { state: 'none', stage: null, daysDiff: null, label: '', badge: '' };
  const label = formatShortD2DDate(safeDeadline);
  if (normalizeD2DStatus(status) === 'Done') {
    return { state: 'done', stage: null, daysDiff: null, label, badge: '' };
  }
  const daysDiff = diffCalendarDays(todayKey, safeDeadline);
  if (daysDiff === null) return { state: 'upcoming', stage: null, daysDiff: null, label, badge: '' };
  if (daysDiff < 0) {
    return {
      state: 'overdue',
      stage: 'overdue',
      daysDiff,
      label,
      badge: `Overdue ${Math.abs(daysDiff)}h`,
    };
  }
  if (daysDiff === 0) {
    return { state: 'today', stage: 'h-0', daysDiff: 0, label, badge: 'Hari H' };
  }
  if (daysDiff === 1) {
    return { state: 'soon', stage: 'h-1', daysDiff: 1, label, badge: 'H-1' };
  }
  return { state: 'upcoming', stage: null, daysDiff, label, badge: '' };
}

export function isPlaneD2DTask(task) {
  return Boolean(task?.plane_issue_id) || String(task?.task_id ?? '').startsWith('pl_');
}

function normalizeAssigneeIds(raw) {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((id) => typeof id === 'string').map((id) => id.trim().slice(0, 64)).filter(Boolean))].slice(0, 20)
    : [];
}

export function normalizeD2DTask(raw, { today = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? raw.text ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!title || EMPTY_PLACEHOLDER_RE.test(title)) return null;

  const status = normalizeD2DStatus(raw.status);
  const deadline = normalizeIsoDate(raw.deadline);
  const deadlineTime = deadline
    ? (normalizeDeadlineTime(raw.deadline_time ?? raw.deadlineTime) || D2D_DEFAULT_DEADLINE_TIME)
    : null;
  const rawId = typeof raw.task_id === 'string' && raw.task_id.trim()
    ? raw.task_id.trim()
    : typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : generateD2DTaskId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || generateD2DTaskId();
  const notes = normalizeOptionalText(raw.notes, D2D_NOTES_LIMIT).replace(/\n+/g, ' ');
  const originDate = normalizeIsoDate(raw.origin_date ?? raw.originDate) || normalizeIsoDate(today) || null;
  const completedDate = status === 'Done'
    ? (normalizeIsoDate(raw.completed_date ?? raw.completedDate) || normalizeIsoDate(today) || null)
    : null;
  const blockerSince = status === 'Blocker'
    ? (normalizeIsoDate(raw.blocker_since ?? raw.blockerSince) || normalizeIsoDate(today) || originDate || null)
    : null;
  const resolvedCategory = normalizeD2DCategory(raw.category);
  const parentCategory = (typeof raw.parent_category === 'string' && raw.parent_category.trim())
    || getD2DParentCategory(resolvedCategory);

  return {
    task_id: safeId,
    title,
    category: resolvedCategory,
    parent_category: parentCategory,
    status,
    deadline,
    deadline_time: deadlineTime,
    notes,
    is_backlog: Boolean(raw.is_backlog ?? raw.isBacklog),
    origin_date: originDate,
    completed_date: completedDate,
    blocker_since: blockerSince,
    ...(raw.delegated_by ? { delegated_by: raw.delegated_by } : {}),
    ...normalizePlaneFields(raw, safeId),
    ...(raw.plane_issue_id ? { plane_issue_id: String(raw.plane_issue_id).slice(0, 64) } : {}),
    ...(raw.plane_url ? { plane_url: String(raw.plane_url).slice(0, 300) } : {}),
  };
}

function normalizePlaneFields(raw, taskId) {
  if (!isPlaneD2DTask({ plane_issue_id: raw.plane_issue_id, task_id: taskId })) return { source: 'manual' };
  const assigneeIds = normalizeAssigneeIds(raw.assignee_ids);
  return {
    source: 'plane',
    ...(assigneeIds.length > 0 ? { assignee_ids: assigneeIds } : {}),
    ...(Number.isFinite(Date.parse(raw.updated_at)) ? { updated_at: String(raw.updated_at) } : {}),
    ...(raw.plane_verified === true ? { plane_verified: true } : {}),
  };
}

export function normalizeD2DTasks(rawList, { today = null } = {}) {
  if (!Array.isArray(rawList)) return [];
  const seenIds = new Set();
  const tasks = [];
  for (const item of rawList) {
    if (tasks.length >= D2D_TASK_LIMIT) break;
    const normalized = normalizeD2DTask(item, { today });
    if (!normalized) continue;
    if (seenIds.has(normalized.task_id)) {
      normalized.task_id = generateD2DTaskId();
    }
    seenIds.add(normalized.task_id);
    tasks.push(normalized);
  }
  return tasks;
}

export function parseWebhookTaskGroups(rawText, defaultStatus = 'pending', fallbackGroup = D2D_DEFAULT_CATEGORY) {
  const cleaned = normalizeOptionalText(rawText, 4000);
  if (!cleaned) return [];
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const groups = [];
  const byKey = new Map();
  let currentGroup = fallbackGroup;
  let totalTasks = 0;

  const pushTask = (groupName, taskText) => {
    if (totalTasks >= D2D_TASK_LIMIT) return;
    const safeGroup = String(groupName || fallbackGroup).trim().slice(0, D2D_MAIN_TASK_LIMIT) || fallbackGroup;
    const safeText = String(taskText ?? '').replace(/^\s*(?:[-*•✅↪]|\d+[.)])\s*/, '').trim().slice(0, 180);
    if (!safeText || EMPTY_PLACEHOLDER_RE.test(safeText)) return;
    const key = normalizeGroupName(safeGroup);
    let target = byKey.get(key);
    if (!target) {
      target = { name: safeGroup, tasks: [] };
      byKey.set(key, target);
      groups.push(target);
    }
    if (!target.tasks.some(({ text }) => normalizeGroupName(text) === normalizeGroupName(safeText))) {
      target.tasks.push({ text: safeText, status: defaultStatus });
      totalTasks += 1;
    }
  };

  for (const line of lines) {
    if (totalTasks >= D2D_TASK_LIMIT) break;
    const boldHeading = line.match(/^\*\*(.+?)\*\*$/);
    if (boldHeading && boldHeading[1].trim()) {
      currentGroup = boldHeading[1].trim();
      continue;
    }
    const bracketHeading = line.match(/^\[(.+?)\]$/);
    if (bracketHeading && bracketHeading[1].trim()) {
      currentGroup = bracketHeading[1].trim();
      continue;
    }
    pushTask(currentGroup, line);
  }
  return groups;
}

export function parseD2DTasks(input) {
  const tasks = String(input ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);

  if (tasks.length === 0) throw new Error('Masukkan setidaknya satu task, masing-masing pada baris terpisah.');
  if (tasks.some((task) => task.length > 180)) throw new Error('Setiap task maksimal 180 karakter.');
  const uniqueTasks = [...new Set(tasks)];
  if (uniqueTasks.length > D2D_TASK_LIMIT) throw new Error(`Maksimal ${D2D_TASK_LIMIT} task per kategori.`);
  return uniqueTasks;
}

function localDateKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function previousD2DDateKey(dateKey) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

export function getPreviousD2DDate(date = new Date(), timeZone = config.timezone) {
  return previousD2DDateKey(localDateKey(date, timeZone));
}

export function getCurrentD2DDateKey(date = new Date(), timeZone = config.timezone) {
  return localDateKey(date, timeZone);
}

export function isD2DLateSubmissionOpen(date = new Date(), timeZone = config.timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  return minutes >= 9 * 60 && minutes < 9 * 60 + 30;
}

function validTaskGroups(value, defaultStatus = 'pending') {
  if (!Array.isArray(value)) return [];
  if (value.every((item) => typeof item === 'string')) {
    const tasks = value
      .filter((task) => task.trim())
      .slice(0, D2D_TASK_LIMIT)
      .map((text) => ({ text: text.slice(0, 180), status: defaultStatus }));
    return tasks.length ? [{ name: D2D_DEFAULT_CATEGORY, tasks }] : [];
  }

  let taskCount = 0;
  const groups = [];
  for (const group of value) {
    if (!group || typeof group.name !== 'string' || !group.name.trim() || !Array.isArray(group.tasks)) continue;
    const name = group.name.trim().slice(0, D2D_MAIN_TASK_LIMIT);
    const tasks = [];
    for (const task of group.tasks) {
      if (taskCount >= D2D_TASK_LIMIT) break;
      const text = typeof task === 'string' ? task : task?.text;
      if (typeof text !== 'string' || !text.trim()) continue;
      tasks.push({
        text: text.trim().slice(0, 180),
        status: task?.status === 'done' ? 'done' : defaultStatus ?? 'pending',
      });
      taskCount++;
    }
    if (tasks.length) groups.push({ name, tasks });
    if (taskCount >= D2D_TASK_LIMIT) break;
  }
  return groups;
}

function cloneGroups(groups, status) {
  return validTaskGroups(groups, status).map(({ name, tasks }) => ({
    name,
    tasks: tasks.map(({ text, status: taskStatus }) => ({ text, status: taskStatus })),
  }));
}

function mergeGroups(...groupLists) {
  const merged = [];
  const byName = new Map();
  for (const group of groupLists.flat()) {
    const key = normalizeGroupName(group.name);
    let target = byName.get(key);
    if (!target) {
      target = { name: group.name, tasks: [] };
      byName.set(key, target);
      merged.push(target);
    }
    for (const task of group.tasks) {
      if (target.tasks.length >= D2D_TASK_LIMIT) break;
      if (!target.tasks.some(({ text }) => normalizeGroupName(text) === normalizeGroupName(task.text))) {
        target.tasks.push({ text: task.text, status: task.status });
      }
    }
  }
  return merged.filter(({ tasks }) => tasks.length);
}

/**
 * Mengonversi format lama (done / today groups) menjadi array `tasks` V4.
 * Kolom `tomorrow` tidak dipakai lagi.
 */
export function deriveTasksFromLegacyGroups({ done = [], today = [], blockers = '', date = null } = {}) {
  const tasks = [];
  const seen = new Set();

  const pushUnique = (rawTask) => {
    const normalized = normalizeD2DTask(rawTask, { today: date });
    if (!normalized) return;
    const key = `${normalizeGroupName(normalized.category)}::${normalizeGroupName(normalized.title)}`;
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push(normalized);
  };

  for (const group of validTaskGroups(done, 'done')) {
    const category = normalizeD2DCategory(group.name);
    for (const task of group.tasks) {
      pushUnique({ title: task.text, category, status: 'Done', origin_date: date, completed_date: date });
    }
  }
  for (const group of validTaskGroups(today, 'pending')) {
    const category = normalizeD2DCategory(group.name);
    for (const task of group.tasks) {
      const status = task.status === 'done' ? 'Done' : 'On Progress';
      pushUnique({
        title: task.text,
        category,
        status,
        origin_date: date,
        completed_date: status === 'Done' ? date : null,
      });
    }
  }

  const safeBlocker = normalizeOptionalText(blockers, D2D_NOTES_LIMIT);
  if (safeBlocker) {
    const firstActive = tasks.find((t) => t.status === 'On Progress' && !t.notes);
    if (firstActive) {
      firstActive.status = 'Blocker';
      firstActive.notes = safeBlocker.replace(/\n+/g, ' ');
    } else {
      pushUnique({
        title: safeBlocker.split('\n')[0].slice(0, 180),
        category: D2D_DEFAULT_CATEGORY,
        status: 'Blocker',
        notes: safeBlocker.replace(/\n+/g, ' '),
        origin_date: date,
      });
    }
  }

  return tasks;
}

/**
 * Menghasilkan representasi `done` dan `today` dari array `tasks` untuk kompatibilitas mundur.
 */
export function deriveLegacyGroupsFromTasks(tasks) {
  const doneGroups = [];
  const todayGroups = [];
  const doneByCat = new Map();
  const todayByCat = new Map();

  for (const task of Array.isArray(tasks) ? tasks : []) {
    const cat = task.category || D2D_DEFAULT_CATEGORY;
    const key = normalizeGroupName(cat);
    if (task.status === 'Done') {
      let grp = doneByCat.get(key);
      if (!grp) {
        grp = { name: cat, tasks: [] };
        doneByCat.set(key, grp);
        doneGroups.push(grp);
      }
      grp.tasks.push({ text: task.title, status: 'done' });
    } else {
      let grp = todayByCat.get(key);
      if (!grp) {
        grp = { name: cat, tasks: [] };
        todayByCat.set(key, grp);
        todayGroups.push(grp);
      }
      grp.tasks.push({ text: task.title, status: 'pending' });
    }
  }

  return { done: doneGroups, today: todayGroups };
}

function resolveSnapshotTasks(record, date) {
  if (Array.isArray(record?.tasks)) {
    return normalizeD2DTasks(record.tasks, { today: date });
  }
  return deriveTasksFromLegacyGroups({
    done: record?.done,
    today: record?.today,
    blockers: record?.blockers,
    date,
  });
}

function cloneSnapshot(record, date = record.date) {
  const tasks = resolveSnapshotTasks(record, date);
  const derived = deriveLegacyGroupsFromTasks(tasks);
  const done = Array.isArray(record?.done) && !Array.isArray(record?.tasks)
    ? cloneGroups(record.done, 'done')
    : derived.done;
  const today = Array.isArray(record?.today) && !Array.isArray(record?.tasks)
    ? cloneGroups(record.today)
    : derived.today;

  const blockerNotes = tasks
    .filter((t) => t.status === 'Blocker')
    .map((t) => (t.notes ? `${t.title}: ${t.notes}` : t.title))
    .join('\n');

  return {
    date,
    name: record.name,
    discordUserId: typeof record.discordUserId === 'string' && SNOWFLAKE_RE.test(record.discordUserId.trim())
      ? record.discordUserId.trim()
      : null,
    tasks: tasks.map((t) => ({ ...t })),
    done,
    today,
    blockers: normalizeOptionalText(record.blockers) || blockerNotes,
    notes: normalizeOptionalText(record.notes),
    source: typeof record.source === 'string' && record.source.trim() ? record.source.trim() : null,
    webhookMessageId: typeof record.webhookMessageId === 'string' && record.webhookMessageId.trim()
      ? record.webhookMessageId.trim()
      : null,
    updatedAt: record.updatedAt ?? null,
    submitted: Boolean(record.submitted),
    attendance: normalizeD2DAttendance(record.attendance),
    threadId: record.threadId ?? null,
    dashboardMessageId: record.dashboardMessageId ?? null,
  };
}

function truncateField(value, limit = 1024) {
  if (value.length <= limit) return value;
  const suffix = '\n… beberapa task tidak ditampilkan';
  return `${value.slice(0, limit - suffix.length).trimEnd()}${suffix}`;
}

function taskCount(groups) {
  return (groups || []).reduce((count, group) => count + (group.tasks?.length || 0), 0);
}

function progressFor(report) {
  const tasks = resolveSnapshotTasks(report, report?.date);
  if (tasks.length > 0) {
    const complete = tasks.filter((t) => t.status === 'Done').length;
    const blockers = tasks.filter((t) => t.status === 'Blocker').length;
    return { complete, total: tasks.length, blockers, ratio: complete / tasks.length };
  }
  const explicitlyDone = taskCount(report.done);
  const todayTasks = (report.today || []).flatMap(({ tasks: list }) => list || []);
  const markedDone = todayTasks.filter(({ status }) => status === 'done').length;
  const total = explicitlyDone + todayTasks.length;
  const complete = explicitlyDone + markedDone;
  return { complete, total, blockers: 0, ratio: total ? complete / total : null };
}

function colorForProgress({ ratio, blockers }) {
  if (blockers > 0) return BLOCKER_COLOR;
  if (ratio === null) return EMPTY_COLOR;
  if (ratio === 1) return DONE_COLOR;
  return IN_PROGRESS_COLOR;
}

function formatTasksForEmbedSection(tasks, todayKey) {
  if (!tasks.length) return 'Belum ada task.';
  return tasks.map((task) => {
    const badges = [];
    if (task.is_backlog) badges.push('[Backlog]');
    if (task.deadline) {
      const urgency = getDeadlineUrgency(task.deadline, task.status, todayKey);
      const dlLabel = urgency.badge
        ? `DL: ${urgency.label} (${urgency.badge})`
        : `DL: ${urgency.label}`;
      badges.push(dlLabel);
    }
    const suffix = badges.length ? ` · ${badges.join(' · ')}` : '';
    const line1 = `- **[${task.category}]** ${task.title}${suffix}`;
    return task.notes ? `${line1}\n  ↳ ${task.notes}` : line1;
  }).join('\n');
}

function syncRecordGroupsFromTasks(record) {
  const derived = deriveLegacyGroupsFromTasks(record.tasks);
  record.done = derived.done;
  record.today = derived.today;
  const blockerLines = record.tasks
    .filter((t) => t.status === 'Blocker')
    .map((t) => (t.notes ? `${t.title}: ${t.notes}` : t.title));
  record.blockers = blockerLines.join('\n');
}

export class D2DReportStore {
  constructor({
    filePath = path.join(config.dataDir, 'd2d-reports.json'),
    timeZone = config.timezone,
    now = () => new Date(),
    loggerInstance = logger,
    getPlaneUserId = lookupPlaneUserId,
  } = {}) {
    this.filePath = filePath;
    this.timeZone = timeZone;
    this.now = now;
    this.logger = loggerInstance;
    this.getPlaneUserId = getPlaneUserId;
    this.recapDeliveries = {};
    this.deadlineReminders = {};
    this.records = this.#load();
    if (this.needsMigration) this.#save();
  }

  #load() {
    if (!this.filePath) return {};
    try {
      const saved = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (![1, 2, 3, 4].includes(saved?.version) || !saved.records || typeof saved.records !== 'object') {
        throw new Error('Format file memori D2D tidak dikenal.');
      }
      this.needsMigration = saved.version < 4;
      const legacyPreV3 = saved.version < 3;
      this.recapDeliveries = saved.recapDeliveries && typeof saved.recapDeliveries === 'object'
        ? Object.fromEntries(Object.entries(saved.recapDeliveries).map(([key, userIds]) => [
            key,
            Array.isArray(userIds) ? [...new Set(userIds.filter((id) => typeof id === 'string'))] : [],
          ]))
        : {};
      this.deadlineReminders = saved.deadlineReminders && typeof saved.deadlineReminders === 'object'
        ? Object.fromEntries(Object.entries(saved.deadlineReminders)
            .filter(([, value]) => value && typeof value === 'object' && typeof value.last_reminded_date === 'string')
            .map(([key, value]) => [key, {
              last_reminded_date: value.last_reminded_date,
              reminded_stage: typeof value.reminded_stage === 'string' ? value.reminded_stage : null,
              reminded_at: typeof value.reminded_at === 'string' ? value.reminded_at : null,
            }]))
        : {};

      return Object.fromEntries(Object.entries(saved.records).map(([key, record]) => {
        const history = record?.history && typeof record.history === 'object'
          ? Object.fromEntries(Object.entries(record.history).map(([date, snapshot]) => [
              date,
              cloneSnapshot({
                ...snapshot,
                submitted: legacyPreV3 ? false : Boolean(snapshot?.submitted),
              }, date),
            ]))
          : {};
        const recDate = typeof record?.date === 'string' ? record.date : null;
        const tasks = resolveSnapshotTasks(record, recDate);
        const derived = deriveLegacyGroupsFromTasks(tasks);
        const normalized = {
          date: recDate,
          name: typeof record?.name === 'string' && record.name.trim() ? record.name : 'Anggota',
          discordUserId: typeof record?.discordUserId === 'string' && SNOWFLAKE_RE.test(record.discordUserId.trim())
            ? record.discordUserId.trim()
            : null,
          tasks,
          done: Array.isArray(record?.tasks) ? derived.done : validTaskGroups(record?.done, 'done'),
          today: Array.isArray(record?.tasks) ? derived.today : validTaskGroups(record?.today),
          blockers: normalizeOptionalText(record?.blockers),
          notes: normalizeOptionalText(record?.notes),
          source: typeof record?.source === 'string' && record.source.trim() ? record.source.trim() : null,
          webhookMessageId: typeof record?.webhookMessageId === 'string' && record.webhookMessageId.trim()
            ? record.webhookMessageId.trim()
            : null,
          history,
          updatedAt: typeof record?.updatedAt === 'string' ? record.updatedAt : null,
          submitted: legacyPreV3 ? false : Boolean(record?.submitted),
          threadId: typeof record?.threadId === 'string' ? record.threadId : null,
          dashboardMessageId: typeof record?.dashboardMessageId === 'string'
            ? record.dashboardMessageId
            : null,
        };
        return [key, normalized];
      }));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn('Memori D2D tidak dapat dimuat; mulai dengan data kosong', {
          path: this.filePath,
          error: error.message,
        });
      }
      return {};
    }
  }

  #save() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify({
        version: 4,
        records: this.records,
        recapDeliveries: this.recapDeliveries,
        deadlineReminders: this.deadlineReminders,
      }), 'utf8');
      fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      try {
        fs.unlinkSync(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          this.logger.warn('Gagal membersihkan file sementara memori D2D', {
            path: temporaryPath,
            error: cleanupError.message,
          });
        }
      }
      throw error;
    }
  }

  #key(guildId, userId) {
    if (!guildId || !userId) throw new TypeError('ID server dan pengguna wajib tersedia untuk laporan D2D.');
    return `${guildId}:${userId}`;
  }

  #trimHistory(history, dateKey) {
    const [year, month, day] = dateKey.split('-').map(Number);
    const minimumDate = new Date(Date.UTC(year, month - 1, day - HISTORY_LIMIT_DAYS))
      .toISOString()
      .slice(0, 10);
    const entries = Object.entries(history)
      .filter(([date]) => date >= minimumDate)
      .sort(([dateA], [dateB]) => dateB.localeCompare(dateA))
      .slice(0, HISTORY_LIMIT_DAYS);
    return Object.fromEntries(entries);
  }

  #rolloverCarryOverTasks(record) {
    const previousTasks = resolveSnapshotTasks(record, record.date);
    return previousTasks
      .filter((task) => task.status !== 'Done')
      .map((task) => ({
        ...task,
        is_backlog: true,
        origin_date: task.origin_date || record.date,
        completed_date: null,
      }));
  }

  #getRecord(guildId, userId, displayName = 'Anggota') {
    const key = this.#key(guildId, userId);
    const currentTime = this.now();
    const today = localDateKey(currentTime, this.timeZone);
    let record = this.records[key];

    if (!record || record.date !== today) {
      const history = record?.history ?? {};
      let carryOverTasks = [];
      if (record?.date) {
        history[record.date] = cloneSnapshot(record);
        // Auto-Backlog: semua task On Progress / Blocker otomatis carried over (Done di-auto-hide)
        if (record.date < today) {
          carryOverTasks = this.#rolloverCarryOverTasks(record);
        }
      }
      const derived = deriveLegacyGroupsFromTasks(carryOverTasks);
      const blockerNotes = carryOverTasks
        .filter((t) => t.status === 'Blocker')
        .map((t) => (t.notes ? `${t.title}: ${t.notes}` : t.title))
        .join('\n');

      record = {
        date: today,
        name: D2D_MEMBERS[userId] ?? displayName,
        discordUserId: record?.discordUserId ?? (SNOWFLAKE_RE.test(userId) ? userId : null),
        tasks: carryOverTasks,
        done: derived.done,
        today: derived.today,
        blockers: blockerNotes,
        notes: '',
        source: null,
        webhookMessageId: null,
        history: this.#trimHistory(history, today),
        updatedAt: currentTime.toISOString(),
        submitted: false,
        threadId: null,
        dashboardMessageId: null,
      };
      this.records[key] = record;
      this.#save();
    } else {
      record.tasks = resolveSnapshotTasks(record, record.date);
      record.done = validTaskGroups(record.done, 'done');
      record.today = validTaskGroups(record.today);
      record.blockers = normalizeOptionalText(record.blockers);
      record.notes = normalizeOptionalText(record.notes);
      record.source = typeof record.source === 'string' && record.source.trim() ? record.source.trim() : null;
      record.webhookMessageId = typeof record.webhookMessageId === 'string' && record.webhookMessageId.trim()
        ? record.webhookMessageId.trim()
        : null;
      record.history ??= {};
      record.name = D2D_MEMBERS[userId] ?? displayName ?? record.name;
      if (!record.discordUserId && SNOWFLAKE_RE.test(userId)) {
        record.discordUserId = userId;
      }
    }
    return record;
  }

  #getRecordForDate(guildId, userId, displayName, dateKey) {
    const currentRecord = this.#getRecord(guildId, userId, displayName);
    if (!dateKey || dateKey === currentRecord.date) return currentRecord;
    if (dateKey !== previousD2DDateKey(currentRecord.date)) {
      throw new Error('Hanya laporan hari ini atau kemarin yang dapat dibuka.');
    }

    let report = currentRecord.history[dateKey];
    if (!report) {
      report = {
        date: dateKey,
        name: currentRecord.name,
        discordUserId: currentRecord.discordUserId ?? null,
        tasks: [],
        done: [],
        today: [],
        blockers: '',
        notes: '',
        source: null,
        webhookMessageId: null,
        updatedAt: null,
        submitted: false,
        threadId: null,
        dashboardMessageId: null,
      };
      currentRecord.history[dateKey] = report;
      this.#save();
    } else {
      report.tasks = resolveSnapshotTasks(report, dateKey);
    }
    return report;
  }

  #touch(record, { submitted = false } = {}) {
    record.updatedAt = this.now().toISOString();
    record.submitted = submitted;
    this.#save();
  }

  markSubmitted(guildId, userId, displayName, dateKey, { source = 'discord' } = {}) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    if (!record.source || source) record.source = source;
    this.#touch(record, { submitted: true });
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  getRecapDeliveredIds(guildId, dateKey) {
    return [...(this.recapDeliveries[`${guildId}:${dateKey}`] ?? [])];
  }

  markRecapDelivered(guildId, dateKey, userId) {
    const key = `${guildId}:${dateKey}`;
    const delivered = this.recapDeliveries[key] ?? [];
    if (!delivered.includes(userId)) {
      this.recapDeliveries[key] = [...delivered, userId];
      const [year, month, day] = dateKey.split('-').map(Number);
      const oldestDate = new Date(Date.UTC(year, month - 1, day - HISTORY_LIMIT_DAYS))
        .toISOString()
        .slice(0, 10);
      for (const existingKey of Object.keys(this.recapDeliveries)) {
        const separatorIndex = existingKey.lastIndexOf(':');
        if (
          existingKey.startsWith(`${guildId}:`)
          && existingKey.slice(separatorIndex + 1) < oldestDate
        ) {
          delete this.recapDeliveries[existingKey];
        }
      }
      this.#save();
    }
  }

  getDeadlineReminderState(guildId, taskId) {
    if (!guildId || !taskId) return null;
    return this.deadlineReminders[`${guildId}:${taskId}`] ?? null;
  }

  markDeadlineReminded(guildId, taskId, { date, stage } = {}) {
    if (!guildId || !taskId || !date || !stage) return;
    const key = `${guildId}:${taskId}`;
    const prev = this.deadlineReminders[key] || {};
    this.deadlineReminders[key] = {
      ...prev,
      last_reminded_date: date,
      reminded_stage: stage,
      reminded_at: this.now().toISOString(),
    };
    const safeDate = normalizeIsoDate(date);
    if (safeDate) {
      const [year, month, day] = safeDate.split('-').map(Number);
      const oldest = new Date(Date.UTC(year, month - 1, day - HISTORY_LIMIT_DAYS)).toISOString().slice(0, 10);
      for (const [entryKey, entryVal] of Object.entries(this.deadlineReminders)) {
        const refDate = entryVal?.last_reminded_date || entryVal?.last_dm_reminded_date;
        if (refDate && refDate < oldest) {
          delete this.deadlineReminders[entryKey];
        }
      }
    }
    this.#save();
  }

  markOverdueDmReminded(guildId, taskId, dateKey) {
    if (!guildId || !taskId || !dateKey) return;
    const key = `${guildId}:${taskId}`;
    const prev = this.deadlineReminders[key] || {};
    this.deadlineReminders[key] = {
      ...prev,
      last_dm_reminded_date: dateKey,
      dm_reminded_at: this.now().toISOString(),
    };
    this.#save();
  }

  /**
   * Mengambil seluruh task aktif (`status !== 'Done'`) dengan `deadline < today - 1 hari` (`daysDiff <= -2`)
   * yang belum menerima DM reminder hari ini (anti-spam 1x/task/hari).
   */
  getOverdueDmTasks(guildId, todayKey = localDateKey(this.now(), this.timeZone)) {
    const active = this.getActiveDeadlineTasks(guildId, todayKey);
    return active.filter((task) => {
      if (task.stage !== 'overdue' || !Number.isFinite(task.daysDiff) || task.daysDiff > -2) {
        return false;
      }
      const remState = this.getDeadlineReminderState(guildId, task.task_id);
      if (remState?.last_dm_reminded_date === todayKey) return false;
      return Boolean(task.discord_user_id && SNOWFLAKE_RE.test(task.discord_user_id));
    });
  }

  #readSharedAttendanceMap(dateKey) {
    try {
      const attPath = path.join(path.dirname(this.filePath), 'd2d-attendance.json');
      if (!fs.existsSync(attPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(attPath, 'utf8'));
      const dayBucket = parsed?.dates?.[dateKey];
      return dayBucket && typeof dayBucket === 'object' ? dayBucket : {};
    } catch {
      return {};
    }
  }

  #writeSharedAttendance(dateKey, memberName, discordId, status) {
    try {
      const attPath = path.join(path.dirname(this.filePath), 'd2d-attendance.json');
      let parsed = { version: 1, dates: {} };
      if (fs.existsSync(attPath)) {
        try { parsed = JSON.parse(fs.readFileSync(attPath, 'utf8')) || parsed; } catch {}
      }
      parsed.dates ??= {};
      parsed.dates[dateKey] ??= {};
      const normalized = normalizeD2DAttendance(status);
      if (normalized === 'Masuk') {
        delete parsed.dates[dateKey][memberName];
      } else {
        parsed.dates[dateKey][memberName] = {
          status: normalized,
          discordId: discordId || '',
          updatedAt: this.now().toISOString(),
        };
      }
      fs.mkdirSync(path.dirname(attPath), { recursive: true });
      fs.writeFileSync(attPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    } catch {
      /* non-critical */
    }
  }

  setMemberAttendance(guildId, userId, displayName, status, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const normalized = normalizeD2DAttendance(status);
    record.attendance = normalized;
    this.#save();
    this.#writeSharedAttendance(record.date, record.name || displayName, userId, normalized);
    return { dateKey: record.date, userId, name: record.name || displayName, attendance: normalized };
  }

  /**
   * Task Plane hanya diingatkan bila kepemilikannya terbukti: UUID member ada di `assignee_ids`,
   * atau D2D client sudah memvalidasinya sebelum laporan dikirim. Task manual selalu lolos.
   */
  #isOwnedByMember(task, userId) {
    if (!isPlaneD2DTask(task)) return true;
    if (task.assignee_ids?.length > 0) return task.assignee_ids.includes(this.getPlaneUserId(userId));
    return task.plane_verified === true;
  }

  /**
   * Mengambil seluruh task aktif (status !== 'Done' dan memiliki `deadline`) untuk guild tertentu
   * yang masuk kategori pengingat deadline: H-1 (`h-1`), Hari-H (`h-0`), atau Overdue (`overdue`).
   */
  getActiveDeadlineTasks(guildId, todayKey = localDateKey(this.now(), this.timeZone)) {
    if (!guildId) return [];
    const results = [];

    for (const [key, record] of Object.entries(this.records)) {
      if (!key.startsWith(`${guildId}:`)) continue;
      if (!record || !record.date) continue;
      const userId = key.slice(guildId.length + 1);
      const recordTasks = resolveSnapshotTasks(record, record.date);

      // Jika record belum rollover ke hari ini, task Done dari hari lalu otomatis di-skip
      const activeTasks = recordTasks.filter((task) =>
        task.status !== 'Done' && Boolean(task.deadline) && this.#isOwnedByMember(task, userId));
      if (!activeTasks.length) continue;

      const resolvedMember = findD2DMemberByNameOrId(userId) || findD2DMemberByNameOrId(record.name);
      const discordUserId = (typeof record.discordUserId === 'string' && SNOWFLAKE_RE.test(record.discordUserId))
        ? record.discordUserId
        : SNOWFLAKE_RE.test(userId)
          ? userId
          : resolvedMember?.userId ?? null;

      for (const task of activeTasks) {
        const urgency = getDeadlineUrgency(task.deadline, task.status, todayKey);
        if (!urgency.stage) continue; // > H-1: belum perlu diingatkan
        const reminderState = this.getDeadlineReminderState(guildId, task.task_id);
        results.push({
          ...task,
          member: record.name || resolvedMember?.name || userId,
          userId,
          discord_user_id: discordUserId,
          stage: urgency.stage,
          daysDiff: urgency.daysDiff,
          urgencyLabel: urgency.label,
          urgencyBadge: urgency.badge,
          last_reminded_date: reminderState?.last_reminded_date ?? null,
          reminded_stage: reminderState?.reminded_stage ?? null,
        });
      }
    }

    const stagePriority = { overdue: 0, 'h-0': 1, 'h-1': 2 };
    results.sort((a, b) => {
      const pDiff = (stagePriority[a.stage] ?? 9) - (stagePriority[b.stage] ?? 9);
      if (pDiff !== 0) return pDiff;
      return String(a.deadline || '').localeCompare(String(b.deadline || ''));
    });

    return results;
  }

  getReport(guildId, userId, displayName, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const snapshot = cloneSnapshot(record, record.date);
    return {
      ...snapshot,
      yesterday: null,
    };
  }

  addStructuredTask(guildId, userId, displayName, taskInput, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    record.tasks = resolveSnapshotTasks(record, record.date);
    if (record.tasks.length >= D2D_TASK_LIMIT) {
      throw new Error(`Maksimal ${D2D_TASK_LIMIT} task per hari.`);
    }
    const created = normalizeD2DTask({
      ...taskInput,
      origin_date: taskInput?.origin_date || record.date,
    }, { today: record.date });
    if (!created) {
      throw new Error('Judul task wajib diisi.');
    }
    record.tasks.push(created);
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  updateStructuredTask(guildId, userId, displayName, taskId, patch, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    record.tasks = resolveSnapshotTasks(record, record.date);
    const target = record.tasks.find((task) => task.task_id === taskId);
    if (!target) {
      throw new Error('Task tidak ditemukan.');
    }
    if (patch.title !== undefined) {
      const safeTitle = String(patch.title ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
      if (safeTitle && !EMPTY_PLACEHOLDER_RE.test(safeTitle)) target.title = safeTitle;
    }
    if (patch.category !== undefined) {
      target.category = normalizeD2DCategory(patch.category);
    }
    if (patch.status !== undefined) {
      const nextStatus = normalizeD2DStatus(patch.status);
      target.status = nextStatus;
      target.completed_date = nextStatus === 'Done' ? (target.completed_date || record.date) : null;
    }
    if (patch.deadline !== undefined) {
      target.deadline = normalizeIsoDate(patch.deadline);
      target.deadline_time = target.deadline
        ? (normalizeDeadlineTime(patch.deadline_time ?? patch.deadlineTime) || target.deadline_time || D2D_DEFAULT_DEADLINE_TIME)
        : null;
    } else if (patch.deadline_time !== undefined && target.deadline) {
      target.deadline_time = normalizeDeadlineTime(patch.deadline_time) || D2D_DEFAULT_DEADLINE_TIME;
    }
    for (const field of ['plane_issue_id', 'assignee_ids', 'updated_at']) {
      if (patch[field] !== undefined) target[field] = patch[field];
    }
    if (patch.notes !== undefined) {
      target.notes = normalizeOptionalText(patch.notes, D2D_NOTES_LIMIT).replace(/\n+/g, ' ');
    }
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  removeStructuredTask(guildId, userId, displayName, taskId, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    record.tasks = resolveSnapshotTasks(record, record.date);
    const index = record.tasks.findIndex((task) => task.task_id === taskId);
    if (index === -1) {
      throw new Error('Task tidak ditemukan.');
    }
    record.tasks.splice(index, 1);
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  addSubTasks(guildId, userId, displayName, list, mainTask, input, dateKey) {
    if (!['done', 'today'].includes(list)) throw new TypeError('Kategori tugas D2D tidak dikenal.');
    const groupName = String(mainTask ?? '').trim();
    if (!groupName) throw new Error('Judul Main Task wajib diisi.');
    if (groupName.length > D2D_MAIN_TASK_LIMIT) {
      throw new Error(`Judul Main Task maksimal ${D2D_MAIN_TASK_LIMIT} karakter.`);
    }
    const tasks = parseD2DTasks(input);
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    record.tasks = resolveSnapshotTasks(record, record.date);
    const category = normalizeD2DCategory(groupName);
    const taskStatus = list === 'done' ? 'Done' : 'On Progress';

    const newItems = tasks.filter((text) =>
      !record.tasks.some((existing) =>
        normalizeGroupName(existing.category) === normalizeGroupName(category)
        && normalizeGroupName(existing.title) === normalizeGroupName(text)
      )
    );
    if (!newItems.length) throw new Error('Semua task tersebut sudah tercatat di kategori ini.');
    if (record.tasks.length + newItems.length > D2D_TASK_LIMIT) {
      throw new Error(`Maksimal ${D2D_TASK_LIMIT} task per hari.`);
    }

    for (const text of newItems) {
      const created = normalizeD2DTask({
        title: text,
        category,
        status: taskStatus,
        origin_date: record.date,
        completed_date: taskStatus === 'Done' ? record.date : null,
      }, { today: record.date });
      if (created) record.tasks.push(created);
    }
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  addTasks(guildId, userId, displayName, list, tasks, dateKey) {
    return this.addSubTasks(guildId, userId, displayName, list, D2D_DEFAULT_CATEGORY, tasks, dateKey);
  }

  markSubTaskDone(guildId, userId, displayName, groupIndex, taskIndex, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const derived = deriveLegacyGroupsFromTasks(resolveSnapshotTasks(record, record.date));
    const group = derived.today[groupIndex];
    const targetText = group?.tasks[taskIndex]?.text;
    if (!group || !targetText) {
      throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    }
    const match = record.tasks.find((t) =>
      t.status !== 'Done'
      && normalizeGroupName(t.category) === normalizeGroupName(group.name)
      && normalizeGroupName(t.title) === normalizeGroupName(targetText)
    );
    if (!match) {
      throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    }
    match.status = 'Done';
    match.completed_date = record.date;
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  markTaskDone(guildId, userId, displayName, index, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const pending = resolveSnapshotTasks(record, record.date).filter((t) => t.status !== 'Done');
    const target = pending[index];
    if (!target) throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    return this.updateStructuredTask(guildId, userId, displayName, target.task_id, { status: 'Done' }, dateKey);
  }

  removeSubTask(guildId, userId, displayName, list, groupIndex, taskIndex, dateKey) {
    if (!['done', 'today'].includes(list)) throw new TypeError('Kategori tugas D2D tidak dikenal.');
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const derived = deriveLegacyGroupsFromTasks(resolveSnapshotTasks(record, record.date));
    const group = derived[list]?.[groupIndex];
    const targetText = group?.tasks?.[taskIndex]?.text;
    if (!group || !targetText) {
      throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    }
    const idx = record.tasks.findIndex((t) =>
      (list === 'done' ? t.status === 'Done' : t.status !== 'Done')
      && normalizeGroupName(t.category) === normalizeGroupName(group.name)
      && normalizeGroupName(t.title) === normalizeGroupName(targetText)
    );
    if (idx === -1) {
      throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    }
    record.tasks.splice(idx, 1);
    syncRecordGroupsFromTasks(record);
    this.#touch(record);
    return this.getReport(guildId, userId, displayName, dateKey);
  }

  removeTask(guildId, userId, displayName, list, index, dateKey) {
    if (!['done', 'today'].includes(list)) throw new TypeError('Kategori tugas D2D tidak dikenal.');
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    const matching = resolveSnapshotTasks(record, record.date).filter((t) =>
      list === 'done' ? t.status === 'Done' : t.status !== 'Done'
    );
    const target = matching[index];
    if (!target) throw new Error('Sub-task sudah berubah atau tidak ditemukan. Buka kembali panel D2D.');
    return this.removeStructuredTask(guildId, userId, displayName, target.task_id, dateKey);
  }

  getWorkspace(guildId, userId, displayName, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    return {
      threadId: record.threadId,
      dashboardMessageId: record.dashboardMessageId,
    };
  }

  setWorkspace(guildId, userId, displayName, { threadId, dashboardMessageId } = {}, dateKey) {
    const record = this.#getRecordForDate(guildId, userId, displayName, dateKey);
    if (threadId !== undefined) record.threadId = threadId;
    if (dashboardMessageId !== undefined) record.dashboardMessageId = dashboardMessageId;
    this.#save();
    return this.getWorkspace(guildId, userId, displayName, dateKey);
  }

  upsertWebhookReport(guildId, {
    member,
    discordUserId = null,
    dateKey,
    tasks = null,
    doneText = '',
    inProgressText = '',
    blockersText = '',
    notesText = '',
    webhookMessageId = null,
    updatedAt = null,
  } = {}) {
    if (!guildId) throw new TypeError('ID server wajib tersedia untuk sinkronisasi laporan D2D.');
    const safeMember = String(member ?? '').trim();
    if (!safeMember) throw new Error('Nama member D2D tidak ditemukan pada pesan webhook.');

    const explicitDiscordId = typeof discordUserId === 'string' && SNOWFLAKE_RE.test(discordUserId.trim())
      ? discordUserId.trim()
      : null;
    const resolved = (explicitDiscordId ? findD2DMemberByNameOrId(explicitDiscordId) : null)
      || findD2DMemberByNameOrId(safeMember);
    const slug = safeMember.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'member';
    const userId = explicitDiscordId ?? resolved?.userId ?? `launcher:${slug}`;
    const canonicalName = resolved?.name ?? safeMember.slice(0, 60);
    const currentTime = this.now();
    const today = localDateKey(currentTime, this.timeZone);
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? '').trim())
      ? String(dateKey).trim()
      : today;
    const timestamp = updatedAt && Number.isFinite(Date.parse(updatedAt))
      ? new Date(updatedAt).toISOString()
      : currentTime.toISOString();
    const safeMessageId = typeof webhookMessageId === 'string' && webhookMessageId.trim()
      ? webhookMessageId.trim()
      : null;

    // Jika pesan webhook yang sama sebelumnya tersimpan di member berbeda, bersihkan referensi lama
    if (safeMessageId) {
      const targetKey = this.#key(guildId, userId);
      for (const [existingKey, existingRecord] of Object.entries(this.records)) {
        if (!existingKey.startsWith(`${guildId}:`) || existingKey === targetKey) continue;
        if (existingRecord.date === targetDate && existingRecord.webhookMessageId === safeMessageId) {
          existingRecord.tasks = [];
          existingRecord.done = [];
          existingRecord.today = [];
          existingRecord.blockers = '';
          existingRecord.notes = '';
          existingRecord.submitted = false;
          existingRecord.webhookMessageId = null;
          existingRecord.source = null;
        }
        if (existingRecord.history?.[targetDate]?.webhookMessageId === safeMessageId) {
          delete existingRecord.history[targetDate];
        }
      }
    }

    const activeRecord = this.#getRecord(guildId, userId, canonicalName);
    let normalizedTasks;
    if (Array.isArray(tasks)) {
      normalizedTasks = normalizeD2DTasks(tasks, { today: targetDate });
    } else {
      const doneGroups = parseWebhookTaskGroups(doneText, 'done');
      const inProgressGroups = parseWebhookTaskGroups(inProgressText, 'pending');
      normalizedTasks = deriveTasksFromLegacyGroups({
        done: doneGroups,
        today: inProgressGroups,
        blockers: blockersText,
        date: targetDate,
      });
    }

    const derivedGroups = deriveLegacyGroupsFromTasks(normalizedTasks);
    const blockersFromTasks = normalizedTasks
      .filter((t) => t.status === 'Blocker')
      .map((t) => (t.notes ? `${t.title}: ${t.notes}` : t.title))
      .join('\n');
    const blockers = normalizeOptionalText(blockersText) || blockersFromTasks;
    const notes = normalizeOptionalText(notesText);

    let wasExisting = false;
    let targetRecord;
    if (targetDate === activeRecord.date) {
      wasExisting = Boolean(activeRecord.submitted || (safeMessageId && activeRecord.webhookMessageId === safeMessageId));
      targetRecord = activeRecord;
    } else {
      activeRecord.history ??= {};
      const existingHistory = activeRecord.history[targetDate];
      wasExisting = Boolean(existingHistory?.submitted || (safeMessageId && existingHistory?.webhookMessageId === safeMessageId));
      targetRecord = existingHistory ?? {
        date: targetDate,
        name: canonicalName,
        discordUserId: explicitDiscordId ?? activeRecord.discordUserId ?? null,
        tasks: [],
        done: [],
        today: [],
        blockers: '',
        notes: '',
        source: null,
        webhookMessageId: null,
        updatedAt: null,
        submitted: false,
        threadId: null,
        dashboardMessageId: null,
      };
      activeRecord.history[targetDate] = targetRecord;
    }

    targetRecord.name = canonicalName;
    if (explicitDiscordId) {
      targetRecord.discordUserId = explicitDiscordId;
      activeRecord.discordUserId = explicitDiscordId;
    }
    targetRecord.tasks = normalizedTasks;
    targetRecord.done = derivedGroups.done;
    targetRecord.today = derivedGroups.today;
    targetRecord.blockers = blockers;
    targetRecord.notes = notes;
    targetRecord.source = 'd2d-launcher';
    targetRecord.webhookMessageId = safeMessageId ?? targetRecord.webhookMessageId ?? null;
    targetRecord.submitted = true;
    targetRecord.updatedAt = timestamp;
    if (targetDate !== activeRecord.date) {
      activeRecord.history = this.#trimHistory(activeRecord.history, activeRecord.date);
    }
    this.#save();

    return {
      userId,
      name: canonicalName,
      dateKey: targetDate,
      updated: wasExisting,
      report: cloneSnapshot(targetRecord, targetDate),
    };
  }

  getReportsForDate(guildId, dateKey) {
    const sharedAtt = this.#readSharedAttendanceMap(dateKey);
    const resolveAtt = (name, recordAtt) => {
      const sharedEntry = sharedAtt[name];
      if (sharedEntry) {
        return normalizeD2DAttendance(typeof sharedEntry === 'string' ? sharedEntry : sharedEntry.status);
      }
      return normalizeD2DAttendance(recordAtt);
    };

    const officialReports = Object.entries(D2D_MEMBERS).map(([userId, name]) => {
      const record = this.records[`${guildId}:${userId}`];
      const snapshot = record?.date === dateKey
        ? cloneSnapshot(record)
        : record?.history?.[dateKey]
          ? cloneSnapshot(record.history[dateKey], dateKey)
          : null;
      if (!snapshot) {
        return {
          userId,
          discordUserId: userId,
          date: dateKey,
          name,
          attendance: resolveAtt(name, 'Masuk'),
          tasks: [],
          done: [],
          today: [],
          blockers: '',
          notes: '',
          source: null,
          webhookMessageId: null,
          updatedAt: null,
          submitted: false,
        };
      }
      return {
        ...snapshot,
        userId,
        discordUserId: snapshot.discordUserId || userId,
        name,
        attendance: resolveAtt(name, snapshot.attendance),
        submitted: Boolean(snapshot.submitted),
      };
    });

    const officialIds = new Set(Object.keys(D2D_MEMBERS));
    const extraReports = [];
    for (const [key, record] of Object.entries(this.records)) {
      if (!key.startsWith(`${guildId}:`)) continue;
      const userId = key.slice(guildId.length + 1);
      if (officialIds.has(userId)) continue;
      const snapshot = record?.date === dateKey
        ? cloneSnapshot(record)
        : record?.history?.[dateKey]
          ? cloneSnapshot(record.history[dateKey], dateKey)
          : null;
      if (!snapshot || !snapshot.submitted) continue;
      extraReports.push({
        ...snapshot,
        userId,
        name: snapshot.name || record.name || userId,
        submitted: true,
      });
    }

    return [...officialReports, ...extraReports];
  }
}

export const d2dReportStore = new D2DReportStore();

export function formatD2DDate(dateKey, timeZone = config.timezone) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(Date.UTC(year, month - 1, day, 12)));
}

export function isWithinD2DWorkHours(date = new Date(), timeZone = config.timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  return minutes >= 9 * 60 && minutes <= 19 * 60;
}

export function buildD2DReportEmbed(report, {
  timeZone = config.timezone,
  title = `D2D Report — ${formatD2DDate(report.date, timeZone)}`,
} = {}) {
  const tasks = resolveSnapshotTasks(report, report.date);
  const progress = progressFor(report);
  const updatedAt = report.updatedAt ? new Date(report.updatedAt) : null;
  const updateLabel = updatedAt && Number.isFinite(updatedAt.getTime())
    ? new Intl.DateTimeFormat('id-ID', {
        timeZone,
        day: '2-digit',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(updatedAt)
    : formatD2DDate(report.date, timeZone);

  const doneTasks = tasks.filter((t) => t.status === 'Done');
  const onProgressTasks = tasks.filter((t) => t.status === 'On Progress');
  const planTasks = tasks.filter((t) => t.status === 'Plan');
  const blockerTasks = tasks.filter((t) => t.status === 'Blocker');

  const fields = [
    {
      name: 'Selesai (Done)',
      value: truncateField(formatTasksForEmbedSection(doneTasks, report.date)),
      inline: false,
    },
    {
      name: 'On Progress',
      value: truncateField(formatTasksForEmbedSection(onProgressTasks, report.date)),
      inline: false,
    },
    ...(planTasks.length > 0 ? [{
      name: 'Plan',
      value: truncateField(formatTasksForEmbedSection(planTasks, report.date)),
      inline: false,
    }] : []),
    ...(blockerTasks.length > 0 ? [{
      name: 'Blocker / Kendala',
      value: truncateField(formatTasksForEmbedSection(blockerTasks, report.date)),
      inline: false,
    }] : []),
    ...(report.notes ? [{
      name: 'Catatan Tambahan',
      value: truncateField(String(report.notes)),
      inline: false,
    }] : []),
  ];

  const embed = new EmbedBuilder()
    .setColor(colorForProgress(progress))
    .setTitle(title.slice(0, 256))
    .setDescription([
      `**${report.name}**`,
      `Pembaruan: ${updateLabel}`,
      `Progres: **${progress.complete}/${progress.total} Task Selesai**${progress.blockers > 0 ? ` · ${progress.blockers} Blocker` : ''}`,
    ].join('\n'))
    .addFields(fields)
    .setFooter({ text: report.submitted === false ? 'Belum mengirim laporan' : 'Laporan D2D' });

  if (updatedAt && Number.isFinite(updatedAt.getTime())) embed.setTimestamp(updatedAt);
  return embed;
}

export function buildD2DRecapEmbeds(dateKey, reports, timeZone = config.timezone, {
  footerText = 'Dibuat otomatis pukul 09.30 WIB',
} = {}) {
  const submittedCount = reports.filter(({ submitted }) => submitted).length;
  const summary = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`Rekap D2D — ${formatD2DDate(dateKey, timeZone)}`)
    .setDescription([
      'Rekap laporan harian D2D Divisi Multimedia.',
      `Laporan masuk: **${submittedCount}/${reports.length} anggota**.`,
    ].join('\n'))
    .setFooter({ text: footerText });
  return [
    summary,
    ...reports.map((report) => buildD2DReportEmbed(report, {
      timeZone,
      title: report.submitted ? report.name : `${report.name} — Belum Lapor`,
    })),
  ];
}
