// Layanan integrasi Plane REST API untuk Altair Bot (membaca & sinkronisasi task member Multimedia).
import { config } from '../config.js';
import {
  D2D_DEFAULT_CATEGORY,
  D2D_DEFAULT_DEADLINE_TIME,
  D2D_MEMBERS,
  d2dReportStore,
  findD2DMemberByNameOrId,
  getCurrentD2DDateKey,
  normalizeD2DCategory,
  normalizeD2DStatus,
  normalizeD2DTask,
  isPlaneD2DTask,
  normalizeIsoDate,
} from './d2dReports.js';
import { extractAssigneeIds, filterIssuesForMember, isStaleUpdate, redactSecret } from './planeFilter.js';
import { loadPlaneMembers, resolvePlaneAccess } from './planeMembers.js';
import { getPlaneTaskCache } from './planeTaskCache.js';

export const DEFAULT_PLANE_BASE_URL = 'https://api.plane.so';
export const DEFAULT_PLANE_WORKSPACE = '';
export const DEFAULT_PLANE_PROJECT_ID = '';
export const PLANE_TASK_ID_PREFIX = 'pl_';

const STATUS_SORT_RANK = Object.freeze({
  'On Progress': 0,
  Blocker: 1,
  Done: 2,
});

const BLOCKER_STATE_RE = /\b(?:block(?:ed|er)?|hold|on[\s-]?hold|tahan|kendala|stuck|waiting|wait)\b/i;
const DONE_STATE_RE = /\b(?:done|selesai|completed?|finished?|closed|shipped|approved)\b/i;
const CANCELLED_STATE_RE = /\b(?:cancel(?:led|ed)?|batal|archived?|duplicate|wont\s*fix|won't\s*fix)\b/i;

function extractResults(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.results)) return payload.results;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.items)) return payload.items;
  }
  return [];
}

function extractIsoDatePrefix(value) {
  const match = String(value ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? normalizeIsoDate(match[1]) : null;
}

export function makePlaneTaskId(planeIssueId) {
  const compact = String(planeIssueId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
  return `${PLANE_TASK_ID_PREFIX}${compact || 'item'}`;
}

export function mapPlaneStateToD2D(stateObj) {
  const name = String(stateObj?.name ?? stateObj ?? '').trim();
  const group = String(stateObj?.group ?? '').trim().toLowerCase();

  if (group === 'cancelled' || CANCELLED_STATE_RE.test(name)) {
    return { status: null, skip: true, stateName: name };
  }
  if (BLOCKER_STATE_RE.test(name)) {
    return { status: 'Blocker', skip: false, stateName: name };
  }
  if (group === 'completed' || DONE_STATE_RE.test(name)) {
    return { status: 'Done', skip: false, stateName: name };
  }
  return { status: 'On Progress', skip: false, stateName: name };
}

export function sortPlaneTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  return list
    .map((task, index) => ({ task, index }))
    .sort((a, b) => {
      const rankA = STATUS_SORT_RANK[normalizeD2DStatus(a.task?.status)] ?? 0;
      const rankB = STATUS_SORT_RANK[normalizeD2DStatus(b.task?.status)] ?? 0;
      if (rankA !== rankB) return rankA - rankB;

      const dlA = a.task?.deadline ? `${a.task.deadline}T${a.task.deadline_time || '23:59'}` : null;
      const dlB = b.task?.deadline ? `${b.task.deadline}T${b.task.deadline_time || '23:59'}` : null;
      if (dlA && !dlB) return -1;
      if (!dlA && dlB) return 1;
      if (dlA && dlB && dlA !== dlB) return dlA < dlB ? -1 : 1;

      return a.index - b.index;
    })
    .map(({ task }) => task);
}

async function fetchPlaneJson(url, apiKey, { fetchImpl = globalThis.fetch, timeoutMs = config.planeTimeoutMs || 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-API-Key': apiKey,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const err = new Error(`Plane API error (HTTP ${response.status})${bodyText ? `: ${redactSecret(bodyText, apiKey).slice(0, 140)}` : ''}`);
      err.status = response.status;
      throw err;
    }
    return await response.json();
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`Koneksi ke Plane API melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik).`);
    }
    error.message = redactSecret(error?.message, apiKey);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPaginatedPlaneItems(baseEndpoint, apiKey, options = {}) {
  const maxPages = options.maxPages ?? 20;
  const items = [];
  let complete = false;
  let cursor = null;

  for (let page = 0; page < maxPages; page += 1) {
    const url = new URL(baseEndpoint);
    if (cursor) url.searchParams.set('cursor', cursor);
    const payload = await fetchPlaneJson(url.toString(), apiKey, options);
    const batch = extractResults(payload);
    items.push(...batch);
    const hasNext = Boolean(payload?.next_page_results) && Boolean(payload?.next_cursor);
    if (!hasNext) {
      complete = true;
      break;
    }
    if (batch.length === 0) break;
    cursor = String(payload.next_cursor);
  }

  return { items, complete };
}

function resolveIssueCategory(issue, labelById) {
  const rawLabels = Array.isArray(issue?.labels)
    ? issue.labels
    : Array.isArray(issue?.label_details)
      ? issue.label_details
      : [];
  const names = rawLabels
    .map((item) => {
      if (typeof item === 'string') return labelById.get(item)?.name || '';
      if (item && typeof item === 'object') return String(item.name ?? labelById.get(item.id)?.name ?? '');
      return '';
    })
    .map((n) => n.trim())
    .filter(Boolean);

  if (names.length === 0) return D2D_DEFAULT_CATEGORY;
  return normalizeD2DCategory(names[0]);
}

export function isPlaneConfigured(opts = {}) {
  const apiKey = String(opts.apiKey ?? config.planeApiKey ?? '').trim();
  const workspace = String(opts.workspaceSlug ?? config.planeWorkspaceSlug ?? DEFAULT_PLANE_WORKSPACE).trim();
  const projectId = String(opts.projectId ?? config.planeProjectId ?? DEFAULT_PLANE_PROJECT_ID).trim();
  return Boolean(apiKey && workspace && projectId);
}

/**
 * Mengambil task aktif (dan Done hari ini) dari proyek Plane Multimedia untuk pemohon.
 * Kepemilikan hanya dari UUID assignee; member lain atau seluruh tim khusus role "lead".
 * `ownedIssues` berisi issue mentah per member untuk rekonsiliasi; jangan diteruskan ke AI.
 */
export async function fetchPlaneMultimediaTasks({
  requesterId = null,
  member = null,
  team = false,
  includeOldDone = false,
  today = getCurrentD2DDateKey(new Date(), config.timezone),
  apiKey = config.planeApiKey,
  baseUrl = config.planeBaseUrl || DEFAULT_PLANE_BASE_URL,
  workspaceSlug = config.planeWorkspaceSlug || DEFAULT_PLANE_WORKSPACE,
  projectId = config.planeProjectId || DEFAULT_PLANE_PROJECT_ID,
  membersConfig = loadPlaneMembers(),
  fetchImpl = globalThis.fetch,
  timeoutMs = config.planeTimeoutMs || 12000,
} = {}) {
  const cleanKey = String(apiKey ?? '').trim();
  if (!cleanKey) {
    return {
      ok: false,
      notConfigured: true,
      error: 'PLANE_API_KEY belum diisi di file .env Altair.',
      members: [],
      totalTasks: 0,
    };
  }

  const targetMember = member ? findD2DMemberByNameOrId(member) : null;
  if (member && !targetMember) {
    return {
      ok: false,
      error: `Member "${member}" tidak ditemukan dalam daftar Multimedia (${Object.values(D2D_MEMBERS).join(', ')}).`,
      members: [],
      totalTasks: 0,
    };
  }

  const access = resolvePlaneAccess(membersConfig, {
    requesterId,
    targetUserId: targetMember?.userId ?? null,
    team,
  });
  if (!access.ok) {
    return { ...access, members: [], totalTasks: 0 };
  }

  const cleanBase = String(baseUrl || DEFAULT_PLANE_BASE_URL).replace(/\/+$/, '');
  const projectBase = `${cleanBase}/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}`;
  const reqOpts = { fetchImpl, timeoutMs };

  const [statesRes, labelsRes, { items: rawItems, complete }] = await Promise.all([
    fetchPlaneJson(`${projectBase}/states/`, cleanKey, reqOpts).catch(() => null),
    fetchPlaneJson(`${projectBase}/labels/`, cleanKey, reqOpts).catch(() => null),
    fetchPaginatedPlaneItems(`${projectBase}/work-items/?expand=assignees,state,labels&per_page=100`, cleanKey, reqOpts)
      .catch((error) => {
        if (error?.status === 404) {
          return fetchPaginatedPlaneItems(`${projectBase}/issues/?expand=assignees,state,labels&per_page=100`, cleanKey, reqOpts);
        }
        throw error;
      }),
  ]);

  const stateById = new Map();
  for (const st of extractResults(statesRes)) {
    if (st?.id) stateById.set(String(st.id), st);
  }
  const labelById = new Map();
  for (const lb of extractResults(labelsRes)) {
    if (lb?.id) labelById.set(String(lb.id), lb);
  }
  const memberEntries = access.userIds.map((userId) => [
    userId,
    D2D_MEMBERS[userId] ?? membersConfig.members[userId].name,
  ]);
  const tasksByMember = new Map();
  const ownedIssues = new Map();

  for (const [userId, memberName] of memberEntries) {
    const tasks = [];
    const owned = [];
    tasksByMember.set(memberName, tasks);
    ownedIssues.set(userId, owned);

    for (const issue of filterIssuesForMember(rawItems, membersConfig.members[userId], membersConfig.allowed_project_ids)) {
      if (issue.archived_at || issue.deleted_at) continue;

      const stateObj = typeof issue.state === 'string'
        ? (stateById.get(issue.state) || issue.state_detail || { name: '' })
        : (issue.state || issue.state_detail || {});
      const { status, skip, stateName } = mapPlaneStateToD2D(stateObj);
      if (skip || !status) continue;
      owned.push(issue);

      const completedDate = extractIsoDatePrefix(issue.completed_at) || extractIsoDatePrefix(issue.updated_at);
      if (!includeOldDone && status === 'Done' && today && completedDate && completedDate < today) {
        continue;
      }

      const deadline = extractIsoDatePrefix(issue.target_date);
      const normalized = normalizeD2DTask({
        task_id: makePlaneTaskId(issue.id),
        title: String(issue.name ?? '').trim(),
        category: resolveIssueCategory(issue, labelById),
        status,
        deadline,
        deadline_time: deadline ? D2D_DEFAULT_DEADLINE_TIME : null,
        notes: '',
        origin_date: extractIsoDatePrefix(issue.created_at) || today,
        completed_date: status === 'Done' ? (completedDate || today) : null,
        plane_issue_id: String(issue.id),
        assignee_ids: extractAssigneeIds(issue),
        updated_at: issue.updated_at,
        source: 'plane',
      }, { today });
      if (normalized) {
        tasks.push({
          ...normalized,
          planeStateName: stateName || status,
          sequenceId: issue.sequence_id ?? null,
        });
      }
    }
  }

  const members = memberEntries.map(([userId, name]) => ({
    userId,
    name,
    tasks: sortPlaneTasks(tasksByMember.get(name) || []),
  }));
  const totalTasks = members.reduce((sum, entry) => sum + entry.tasks.length, 0);

  return {
    ok: true,
    workspaceSlug,
    projectId,
    projectUrl: `https://app.plane.so/${workspaceSlug}/projects/${projectId}/issues`,
    today,
    totalScanned: rawItems.length,
    totalTasks,
    members,
    ownedIssues,
    complete,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Menyinkronkan task dari Plane ke penyimpanan D2D Altair tanpa menyentuh task manual.
 * Task Plane yang sudah tidak di-assign ke member ikut dibersihkan.
 */
export async function syncPlaneTasksToD2D({
  requesterId = null,
  guildId = config.discordGuildId,
  dateKey = getCurrentD2DDateKey(new Date(), config.timezone),
  member = null,
  team = false,
  store = d2dReportStore,
  cache = getPlaneTaskCache(),
  membersConfig = loadPlaneMembers(),
  ...planeOpts
} = {}) {
  const fetched = await fetchPlaneMultimediaTasks({
    requesterId,
    member,
    team,
    membersConfig,
    today: dateKey,
    ...planeOpts,
  });
  if (!fetched.ok) return fetched;

  let addedCount = 0;
  let updatedCount = 0;
  let removedCount = 0;

  for (const entry of fetched.members) {
    const currentReport = store.getReport(guildId, entry.userId, entry.name, dateKey);
    const existingById = new Map((currentReport.tasks || []).map((t) => [t.task_id, t]));

    // Pembersihan hanya aman bila seluruh halaman Plane berhasil dibaca.
    if (fetched.complete) {
      const owned = fetched.ownedIssues.get(entry.userId);
      cache.reconcile(entry.userId, owned, membersConfig.members[entry.userId], membersConfig.allowed_project_ids);
      const ownedTaskIds = new Set(owned.map((issue) => makePlaneTaskId(issue.id)));
      for (const task of existingById.values()) {
        if (!isPlaneD2DTask(task) || ownedTaskIds.has(task.task_id)) continue;
        store.removeStructuredTask(guildId, entry.userId, entry.name, task.task_id, dateKey);
        removedCount += 1;
      }
    }

    for (const task of entry.tasks) {
      const existing = existingById.get(task.task_id);
      if (existing && isStaleUpdate(task, existing)) continue;
      if (existing) {
        const patch = {
          title: task.title,
          category: task.category,
          status: task.status,
          deadline: task.deadline,
          plane_issue_id: task.plane_issue_id,
          assignee_ids: task.assignee_ids,
          updated_at: task.updated_at,
        };
        const changed = existing.title !== patch.title
          || existing.category !== patch.category
          || existing.status !== patch.status
          || existing.deadline !== patch.deadline
          || String(existing.assignee_ids ?? '') !== String(patch.assignee_ids);
        if (changed) {
          store.updateStructuredTask(guildId, entry.userId, entry.name, task.task_id, patch, dateKey);
          updatedCount += 1;
        }
      } else {
        store.addStructuredTask(guildId, entry.userId, entry.name, task, dateKey);
        addedCount += 1;
      }
    }
  }

  return {
    ...fetched,
    syncedToD2D: true,
    addedCount,
    updatedCount,
    removedCount,
  };
}

export function formatPlaneSummaryForLLM(result) {
  if (!result?.ok) {
    return result?.error || 'Gagal membaca data task dari Plane.';
  }
  const lines = [
    `Data task Plane workspace "${result.workspaceSlug}" (project ${result.projectId}, tanggal ${result.today}):`,
    `Total task aktif/hari ini untuk Multimedia: ${result.totalTasks}`,
  ];
  for (const m of result.members) {
    lines.push(`\n## ${m.name} (${m.tasks.length} task)`);
    if (m.tasks.length === 0) {
      lines.push('- Tidak ada task aktif');
      continue;
    }
    for (const task of m.tasks) {
      const dl = task.deadline ? ` | DL: ${task.deadline}` : '';
      lines.push(`- [${task.status}] [${task.category}] ${task.title}${dl}`);
    }
  }
  return lines.join('\n');
}

export const PLANE_TASKS_FUNCTION = Object.freeze({
  name: 'baca_task_plane',
  description:
    'Membaca daftar task/issue terbaru dari Plane milik pengguna yang bertanya. Gunakan saat pengguna menanyakan task, progress, blocker, atau deadline di Plane. Task member lain hanya tersedia untuk lead.',
  parameters: {
    type: 'object',
    properties: {
      member: {
        type: 'string',
        description:
          'Opsional, khusus lead: nama member tim lain yang terdaftar. Kosongkan untuk task milik pengguna sendiri.',
      },
      semua_tim: {
        type: 'boolean',
        description: 'Opsional, khusus lead: true untuk rekap task seluruh tim Multimedia.',
      },
    },
    required: [],
  },
});

export async function executePlaneTasksTool(args = {}, deps = {}) {
  const member = typeof args?.member === 'string' && args.member.trim() ? args.member.trim() : null;
  const result = await (deps.fetchPlaneTasks ?? fetchPlaneMultimediaTasks)({
    ...(deps.plane ?? {}),
    // Identitas berasal dari Discord, tidak pernah dari argumen AI.
    requesterId: deps.requesterId ?? null,
    member,
    team: !member && args?.semua_tim === true,
  });
  return {
    ok: result.ok,
    summary: formatPlaneSummaryForLLM(result),
    totalTasks: result.totalTasks ?? 0,
    members: result.members ?? [],
    error: result.error || null,
  };
}
