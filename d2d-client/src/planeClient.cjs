// Klien Plane REST API untuk D2D Member Launcher (auto-sync task milik member yang login, dicocokkan lewat UUID assignee).
const {
  DEFAULT_CATEGORY,
  DEFAULT_DEADLINE_TIME,
  normalizeDeadlineDate,
  normalizeDeadlineTime,
  normalizeNotes,
  normalizeTask,
  normalizeTextKey,
  resolveCategoryName,
  sortTasks,
  splitPlaneTasksByOwner,
} = require('./taskModel.js');
const {
  extractAssigneeIds,
  filterIssuesForMember,
  isStaleUpdate,
  redactSecret,
} = require('./planeFilter.cjs');

const DEFAULT_PLANE_BASE_URL = 'https://api.plane.so';
const DEFAULT_PLANE_WORKSPACE = '';
const DEFAULT_PLANE_PROJECT_ID = '';
const DEFAULT_PLANE_TIMEOUT_MS = 12000;
const PLANE_TASK_ID_PREFIX = 'pl_';

const BLOCKER_STATE_RE = /\b(?:block(?:ed|er)?|hold|on[\s-]?hold|tahan|kendala|stuck|waiting|wait|revisi[\s-]?brief)\b/i;
const DONE_STATE_RE = /\b(?:done|selesai|completed?|finished?|closed|shipped|approved)\b/i;
const CANCELLED_STATE_RE = /\b(?:cancel(?:led|ed)?|batal|archived?|duplicate|wont\s*fix|won't\s*fix)\b/i;
const PLAN_STATE_RE = /\b(?:backlog|todo|to[\s-]?do|plan(?:ned)?|triage|unstarted|queued?)\b/i;
const PROGRESS_STATE_RE = /\b(?:in[\s-]?progress|progress|doing|working|active|started)\b/i;

const projectStatesCache = new Map();
const STATES_CACHE_TTL_MS = 5 * 60 * 1000;

function normalizePlaneConfig(rawPlane, examplePlane = {}) {
  const src = rawPlane && typeof rawPlane === 'object' ? rawPlane : {};
  const fallback = examplePlane && typeof examplePlane === 'object' ? examplePlane : {};

  const rawBaseUrl = String(src.baseUrl ?? fallback.baseUrl ?? DEFAULT_PLANE_BASE_URL).trim();
  const baseUrl = rawBaseUrl.replace(/\/+$/, '') || DEFAULT_PLANE_BASE_URL;
  const workspaceSlug = String(src.workspaceSlug ?? fallback.workspaceSlug ?? DEFAULT_PLANE_WORKSPACE).trim() || DEFAULT_PLANE_WORKSPACE;
  const projectId = String(src.projectId ?? fallback.projectId ?? DEFAULT_PLANE_PROJECT_ID).trim() || DEFAULT_PLANE_PROJECT_ID;
  const apiKey = String(src.apiKey ?? '').trim();
  const autoSync = src.autoSync !== undefined
    ? Boolean(src.autoSync)
    : (fallback.autoSync !== undefined ? Boolean(fallback.autoSync) : true);

  const configured = Boolean(apiKey && !apiKey.includes('ISI_PLANE_API_KEY') && workspaceSlug && projectId);

  return {
    baseUrl,
    workspaceSlug,
    projectId,
    apiKey,
    autoSync,
    configured,
    projectUrl: `https://app.plane.so/${workspaceSlug}/projects/${projectId}/issues`,
  };
}

function extractResults(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.results)) return payload.results;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.items)) return payload.items;
  }
  return [];
}

async function fetchPlaneJson(url, apiKey, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_PLANE_TIMEOUT_MS } = {}) {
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
    if (error?.message) error.message = redactSecret(error.message, apiKey);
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
    if (cursor) {
      url.searchParams.set('cursor', cursor);
    }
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

function mapPlaneStateToD2D(stateObj) {
  const name = String(stateObj?.name ?? stateObj ?? '').trim();
  const group = String(stateObj?.group ?? '').trim().toLowerCase();

  if (group === 'cancelled' || CANCELLED_STATE_RE.test(name)) {
    return { status: null, skip: true };
  }
  if (BLOCKER_STATE_RE.test(name)) {
    return { status: 'Blocker', skip: false };
  }
  if (group === 'completed' || DONE_STATE_RE.test(name)) {
    return { status: 'Done', skip: false };
  }
  if (group === 'backlog' || group === 'unstarted' || PLAN_STATE_RE.test(name)) {
    return { status: 'Plan', skip: false };
  }
  return { status: 'On Progress', skip: false };
}

function resolvePlaneStateForD2DStatus(d2dStatus, statesList = []) {
  const states = Array.isArray(statesList) ? statesList.filter((s) => s && s.id) : [];
  if (states.length === 0) return null;

  const byGroup = (grp) => states.filter((s) => String(s.group || '').toLowerCase() === grp);
  const nonCancelled = states.filter((s) => String(s.group || '').toLowerCase() !== 'cancelled' && !CANCELLED_STATE_RE.test(String(s.name || '')));

  if (d2dStatus === 'Done') {
    return byGroup('completed')[0]
      || nonCancelled.find((s) => DONE_STATE_RE.test(String(s.name || '')))
      || null;
  }

  if (d2dStatus === 'Blocker') {
    return nonCancelled.find((s) => BLOCKER_STATE_RE.test(String(s.name || '')))
      || nonCancelled.find((s) => /\b(?:review|in[\s-]?review|pending)\b/i.test(String(s.name || '')))
      || byGroup('started').find((s) => !PROGRESS_STATE_RE.test(String(s.name || '')))
      || byGroup('started')[0]
      || null;
  }

  if (d2dStatus === 'Plan') {
    return byGroup('unstarted')[0]
      || byGroup('backlog')[0]
      || nonCancelled.find((s) => PLAN_STATE_RE.test(String(s.name || '')))
      || null;
  }

  // On Progress
  return byGroup('started').find((s) => PROGRESS_STATE_RE.test(String(s.name || '')) && !BLOCKER_STATE_RE.test(String(s.name || '')))
    || byGroup('started').find((s) => !BLOCKER_STATE_RE.test(String(s.name || '')))
    || nonCancelled.find((s) => PROGRESS_STATE_RE.test(String(s.name || '')))
    || byGroup('started')[0]
    || null;
}

function buildPlaneIssueUrl(planeConfig, issueId) {
  const cfg = normalizePlaneConfig(planeConfig);
  const cleanId = String(issueId ?? '').trim();
  if (!cleanId) return cfg.projectUrl;
  return `https://app.plane.so/${encodeURIComponent(cfg.workspaceSlug)}/projects/${encodeURIComponent(cfg.projectId)}/issues/${encodeURIComponent(cleanId)}`;
}

async function patchPlaneJson(url, apiKey, body, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_PLANE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        'X-API-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const err = new Error(`Plane API PATCH error (HTTP ${response.status})${bodyText ? `: ${redactSecret(bodyText, apiKey).slice(0, 140)}` : ''}`);
      err.status = response.status;
      throw err;
    }
    return await response.json().catch(() => ({}));
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`Push status ke Plane melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik).`);
    }
    if (error?.message) error.message = redactSecret(error.message, apiKey);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function pushPlaneTaskStatus({
  planeConfig,
  planeIssueId,
  status,
  planeUserId = '',
  isLeader = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_PLANE_TIMEOUT_MS,
  bypassCache = false,
} = {}) {
  const cfg = normalizePlaneConfig(planeConfig);
  if (!cfg.configured) {
    return { ok: false, notConfigured: true, error: 'Plane API Key belum diisi.' };
  }
  const cleanIssueId = String(planeIssueId ?? '').trim();
  if (!cleanIssueId) {
    return { ok: false, skipped: true, error: 'Task ini tidak memiliki plane_issue_id.' };
  }

  if (!planeUserId && !isLeader) {
    return { ok: false, needsIdentity: true, error: 'Identitas Plane belum tersedia di PC ini.' };
  }

  const projectBase = `${cfg.baseUrl}/api/v1/workspaces/${encodeURIComponent(cfg.workspaceSlug)}/projects/${encodeURIComponent(cfg.projectId)}`;

  // Cek ulang assignee terbaru di Plane sebelum mengubah apa pun (leader boleh mewakili tim).
  if (!isLeader) {
    const readIssue = (issuePath) => fetchPlaneJson(
      `${projectBase}/${issuePath}/${encodeURIComponent(cleanIssueId)}/`,
      cfg.apiKey,
      { fetchImpl, timeoutMs }
    );
    const issue = await readIssue('work-items').catch((error) => {
      if (error?.status !== 404) throw error;
      return readIssue('issues');
    });
    if (filterIssuesForMember([issue], { plane_user_id: planeUserId }, [cfg.projectId]).length === 0) {
      return { ok: false, forbidden: true, error: 'Task Plane ini tidak di-assign ke Anda.' };
    }
  }

  const cacheKey = `${cfg.baseUrl}|${cfg.workspaceSlug}|${cfg.projectId}`;
  const cached = !bypassCache ? projectStatesCache.get(cacheKey) : null;
  let statesList = null;

  if (cached && Date.now() - cached.fetchedAt < STATES_CACHE_TTL_MS) {
    statesList = cached.states;
  } else {
    const statesRes = await fetchPlaneJson(`${projectBase}/states/`, cfg.apiKey, { fetchImpl, timeoutMs });
    statesList = extractResults(statesRes);
    projectStatesCache.set(cacheKey, { states: statesList, fetchedAt: Date.now() });
  }

  const targetState = resolvePlaneStateForD2DStatus(status, statesList);
  if (!targetState) {
    return { ok: false, error: `State Plane yang cocok untuk status "${status}" tidak ditemukan.` };
  }

  try {
    await patchPlaneJson(`${projectBase}/work-items/${encodeURIComponent(cleanIssueId)}/`, cfg.apiKey, { state: targetState.id }, { fetchImpl, timeoutMs });
  } catch (error) {
    if (error?.status === 404) {
      await patchPlaneJson(`${projectBase}/issues/${encodeURIComponent(cleanIssueId)}/`, cfg.apiKey, { state: targetState.id }, { fetchImpl, timeoutMs });
    } else {
      throw error;
    }
  }

  return {
    ok: true,
    planeIssueId: cleanIssueId,
    status,
    planeStateId: targetState.id,
    planeStateName: targetState.name || '',
    syncedAt: new Date().toISOString(),
  };
}

function mapPlaneLabelsToCategory(rawLabels, labelById, categories) {
  const list = Array.isArray(rawLabels) ? rawLabels : [];
  const labelNames = list
    .map((item) => {
      if (typeof item === 'string') return labelById.get(item)?.name || '';
      if (item && typeof item === 'object') return String(item.name ?? labelById.get(item.id)?.name ?? '');
      return '';
    })
    .map((n) => n.trim())
    .filter(Boolean);

  // Prioritaskan label yang cocok persis dengan kategori D2D terdaftar
  const knownKeys = new Set((categories || []).map((c) => normalizeTextKey(c.name)));
  for (const name of labelNames) {
    const resolved = resolveCategoryName(name, categories);
    if (knownKeys.has(normalizeTextKey(resolved))) {
      return resolved;
    }
  }
  // Jika ada label custom (mis. "Content Creator"), gunakan label pertama
  if (labelNames.length > 0) {
    return resolveCategoryName(labelNames[0], categories);
  }
  return resolveCategoryName(DEFAULT_CATEGORY, categories);
}

function makePlaneTaskId(planeIssueId) {
  const compact = String(planeIssueId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
  return `${PLANE_TASK_ID_PREFIX}${compact || 'item'}`;
}

function extractIsoDatePrefix(value) {
  const match = String(value ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? normalizeDeadlineDate(match[1]) : null;
}

function extractLocalDateKey(value, timeZone = 'Asia/Jakarta') {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  // Tanggal polos YYYY-MM-DD (seperti target_date) langsung dipakai tanpa konversi zona waktu
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return normalizeDeadlineDate(raw);
  }
  const parsed = new Date(raw);
  if (Number.isFinite(parsed.getTime())) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(parsed);
      const map = Object.fromEntries(parts.map(({ type, value: v }) => [type, v]));
      if (map.year && map.month && map.day) {
        return normalizeDeadlineDate(`${map.year}-${map.month}-${map.day}`);
      }
    } catch {
      /* fallback below */
    }
  }
  return extractIsoDatePrefix(raw);
}

async function fetchProjectMetadata(planeConfig, options = {}) {
  const { baseUrl, workspaceSlug, projectId, apiKey } = planeConfig;
  const projectBase = `${baseUrl}/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}`;

  const [statesRes, labelsRes] = await Promise.allSettled([
    fetchPlaneJson(`${projectBase}/states/`, apiKey, options),
    fetchPlaneJson(`${projectBase}/labels/`, apiKey, options),
  ]);

  const stateById = new Map();
  if (statesRes.status === 'fulfilled') {
    for (const st of extractResults(statesRes.value)) {
      if (st?.id) stateById.set(String(st.id), st);
    }
  }

  const labelById = new Map();
  if (labelsRes.status === 'fulfilled') {
    for (const lb of extractResults(labelsRes.value)) {
      if (lb?.id) labelById.set(String(lb.id), lb);
    }
  }

  return { stateById, labelById };
}

async function fetchRawWorkItems(planeConfig, options = {}) {
  const { baseUrl, workspaceSlug, projectId, apiKey } = planeConfig;
  const projectBase = `${baseUrl}/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}`;

  try {
    return await fetchPaginatedPlaneItems(
      `${projectBase}/work-items/?expand=assignees,state,labels&per_page=100`,
      apiKey,
      options
    );
  } catch (error) {
    if (error?.status === 404) {
      return await fetchPaginatedPlaneItems(
        `${projectBase}/issues/?expand=assignees,state,labels&per_page=100`,
        apiKey,
        options
      );
    }
    throw error;
  }
}

async function fetchPlaneTasksForMember({
  planeConfig,
  planeUserId = '',
  today = '',
  timeZone = 'Asia/Jakarta',
  existingTaskIds = null,
  categories,
  defaultDeadlineTime = DEFAULT_DEADLINE_TIME,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_PLANE_TIMEOUT_MS,
} = {}) {
  const cfg = normalizePlaneConfig(planeConfig);
  if (!cfg.configured) {
    return { ok: false, notConfigured: true, tasks: [], error: 'Plane API Key belum diisi di config.json.' };
  }

  if (!String(planeUserId ?? '').trim()) {
    return { ok: false, needsIdentity: true, tasks: [], error: 'Identitas Plane belum tersedia di PC ini.' };
  }

  const existingIdSet = existingTaskIds instanceof Set
    ? existingTaskIds
    : new Set(Array.isArray(existingTaskIds) ? existingTaskIds.map((id) => String(id || '').trim()).filter(Boolean) : []);

  const opts = { fetchImpl, timeoutMs };
  const [{ stateById, labelById }, { items: rawItems, complete }] = await Promise.all([
    fetchProjectMetadata(cfg, opts),
    fetchRawWorkItems(cfg, opts),
  ]);

  const ownedIssues = filterIssuesForMember(rawItems, { plane_user_id: planeUserId }, [cfg.projectId]);
  const ownedIds = new Set(ownedIssues.map((issue) => issue.id));
  const tasks = [];
  for (const issue of ownedIssues) {
    if (issue.archived_at || issue.deleted_at) continue;

    const stateObj = typeof issue.state === 'string'
      ? (stateById.get(issue.state) || issue.state_detail || { name: '' })
      : (issue.state || issue.state_detail || {});
    const { status, skip } = mapPlaneStateToD2D(stateObj);
    if (skip || !status) continue;

    const taskId = makePlaneTaskId(issue.id);
    const alreadyInLocal = existingIdSet.has(taskId);

    // Jangan tarik task Done lama dari hari-hari sebelumnya KECUALI task tersebut sudah ada di daftar lokal
    // agar task lokal yang baru ditandai selesai di Plane selalu otomatis berubah menjadi Done.
    const completedDate = extractLocalDateKey(issue.completed_at, timeZone) || extractLocalDateKey(issue.updated_at, timeZone);
    if (status === 'Done' && !alreadyInLocal && today && completedDate && completedDate < today) {
      continue;
    }

    const deadline = extractIsoDatePrefix(issue.target_date);
    const category = mapPlaneLabelsToCategory(issue.labels || issue.label_details, labelById, categories);

    const normalized = normalizeTask({
      task_id: taskId,
      title: String(issue.name ?? '').trim(),
      category,
      status,
      deadline,
      deadline_time: deadline ? (normalizeDeadlineTime(defaultDeadlineTime) || DEFAULT_DEADLINE_TIME) : null,
      notes: '',
      is_backlog: false,
      origin_date: extractLocalDateKey(issue.created_at, timeZone) || today,
      completed_date: status === 'Done' ? (completedDate || today) : null,
      plane_issue_id: String(issue.id || ''),
      plane_url: buildPlaneIssueUrl(cfg, issue.id),
      plane_sequence_id: issue.sequence_id ?? null,
      assignee_ids: extractAssigneeIds(issue),
      updated_at: issue.updated_at,
    }, { today, categories, defaultDeadlineTime });

    if (normalized) {
      tasks.push(normalized);
    }
  }

  return {
    ok: true,
    tasks: sortTasks(tasks),
    ownedIssues,
    // Task yang terlihat di Plane tetapi sudah bukan milik member ini
    releasedTaskIds: rawItems.filter((issue) => issue?.id && !ownedIds.has(issue.id)).map((issue) => makePlaneTaskId(issue.id)),
    complete,
    totalScanned: rawItems.length,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * Menggabungkan task Plane milik member ke daftar lokal. Task Plane lokal yang kepemilikannya
 * tidak terbukti (data lama / sudah di-reassign) dibuang; task manual tidak disentuh.
 */
function mergePlaneTasksIntoLocal(localTasks, planeTasks, options = {}) {
  const existing = Array.isArray(localTasks) ? localTasks : [];
  const incoming = Array.isArray(planeTasks) ? planeTasks : [];

  const existingById = new Map();
  for (const task of existing) {
    if (task?.task_id) existingById.set(task.task_id, task);
  }

  const incomingIds = new Set();
  const releasedIds = new Set(options.releasedTaskIds || []);
  const { hidden: unverified } = splitPlaneTasksByOwner(existing, options.planeUserId);
  const unverifiedIds = new Set(unverified.map((task) => task.task_id));
  const merged = [];
  let addedCount = 0;
  let updatedCount = 0;
  let completedCount = 0;

  // Pertahankan task lokal non-Plane apa adanya
  for (const task of existing) {
    if (!String(task?.task_id || '').startsWith(PLANE_TASK_ID_PREFIX)) {
      merged.push(task);
    }
  }

  // Merge task dari Plane (pertahankan notes & jam deadline lokal jika sudah ada)
  for (const planeTask of incoming) {
    if (!planeTask?.task_id) continue;
    incomingIds.add(planeTask.task_id);
    const prev = existingById.get(planeTask.task_id);
    if (prev && isStaleUpdate(planeTask, prev)) {
      merged.push(prev);
      continue;
    }
    if (prev) {
      const nextDeadline = planeTask.deadline ?? prev.deadline ?? null;
      const nextDeadlineTime = nextDeadline
        ? (prev.deadline_time || planeTask.deadline_time || options.defaultDeadlineTime || DEFAULT_DEADLINE_TIME)
        : null;
      const becameDone = prev.status !== 'Done' && planeTask.status === 'Done';
      const nextTask = {
        ...prev,
        title: planeTask.title,
        category: planeTask.category,
        status: planeTask.status,
        deadline: nextDeadline,
        deadline_time: nextDeadlineTime,
        notes: normalizeNotes(prev.notes) || normalizeNotes(planeTask.notes),
        is_backlog: planeTask.status === 'Done' ? false : Boolean(prev.is_backlog),
        completed_date: planeTask.status === 'Done'
          ? (becameDone ? (options.today || planeTask.completed_date || null) : (prev.completed_date || planeTask.completed_date || options.today || null))
          : null,
        source: 'plane',
        assignee_ids: planeTask.assignee_ids,
        updated_at: planeTask.updated_at,
        ...(planeTask.plane_issue_id ? { plane_issue_id: planeTask.plane_issue_id } : {}),
        ...(planeTask.plane_url ? { plane_url: planeTask.plane_url } : {}),
        ...(planeTask.plane_sequence_id ? { plane_sequence_id: planeTask.plane_sequence_id } : {}),
      };
      const changed = prev.title !== nextTask.title
        || prev.category !== nextTask.category
        || prev.status !== nextTask.status
        || prev.deadline !== nextTask.deadline;
      if (changed) updatedCount += 1;
      if (becameDone) completedCount += 1;
      merged.push(nextTask);
    } else {
      addedCount += 1;
      merged.push(planeTask);
    }
  }

  // Task Plane milik sendiri yang selesai hari ini (atau belum terbaca penuh) tetap dipertahankan
  for (const task of existing) {
    if (
      String(task?.task_id || '').startsWith(PLANE_TASK_ID_PREFIX)
      && !incomingIds.has(task.task_id)
      && !releasedIds.has(task.task_id)
      && !unverifiedIds.has(task.task_id)
      && (options.complete === false || (task.status === 'Done'
        && (!options.today || !task.completed_date || task.completed_date === options.today)))
    ) {
      merged.push(task);
    }
  }

  return {
    tasks: sortTasks(merged),
    addedCount,
    updatedCount,
    completedCount,
    totalPlaneCount: incoming.length,
  };
}

async function checkPlaneConnection(planeConfig, options = {}) {
  const cfg = normalizePlaneConfig(planeConfig);
  if (!cfg.configured) {
    return { ok: false, notConfigured: true, error: 'Plane API Key belum dikonfigurasi.' };
  }
  const url = `${cfg.baseUrl}/api/v1/workspaces/${encodeURIComponent(cfg.workspaceSlug)}/projects/${encodeURIComponent(cfg.projectId)}/`;
  const data = await fetchPlaneJson(url, cfg.apiKey, options);
  return {
    ok: true,
    projectName: String(data?.name ?? 'Plane Project').trim(),
    identifier: String(data?.identifier ?? '').trim(),
  };
}

module.exports = {
  DEFAULT_PLANE_BASE_URL,
  DEFAULT_PLANE_PROJECT_ID,
  DEFAULT_PLANE_WORKSPACE,
  PLANE_TASK_ID_PREFIX,
  buildPlaneIssueUrl,
  checkPlaneConnection,
  fetchPlaneTasksForMember,
  makePlaneTaskId,
  mapPlaneStateToD2D,
  mergePlaneTasksIntoLocal,
  normalizePlaneConfig,
  pushPlaneTaskStatus,
  resolvePlaneStateForD2DStatus,
};
