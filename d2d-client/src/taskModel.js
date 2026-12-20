// Model task D2D V3 (1-List + Status Plan + Kategori Hierarkis Bot Altair + RBAC + Auto-Backlog).
(function initD2DTaskModel(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.d2dTaskModel = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const D2D_TASK_LIMIT = 50;
  const D2D_TITLE_LIMIT = 180;
  const D2D_NOTES_LIMIT = 300;
  const DEFAULT_CATEGORY = 'D2D / Umum';
  const DEFAULT_STATUS = 'On Progress';
  const DEFAULT_DEADLINE_TIME = '18:00';

  const TEAM_ROSTER = Object.freeze([
    { name: 'Alice', username: '@alice', discordId: '100000000000000001', role: 'leader' },
    { name: 'Bob', username: '@bob', discordId: '100000000000000002', role: 'co-leader' },
    { name: 'Charlie', username: '@charlie', discordId: '100000000000000003', role: 'member' },
    { name: 'Diana', username: '@diana', discordId: '100000000000000004', role: 'member' },
    { name: 'Evan', username: '@evan', discordId: '100000000000000005', role: 'member' },
  ]);

  const ATTENDANCE_STATUSES = Object.freeze(['Masuk', 'Izin', 'Cuti', 'Sakit', 'Libur']);

  const ATTENDANCE_META = Object.freeze({
    Masuk: { label: 'Masuk', color: '#3FB950', key: 'masuk', requiresReport: true },
    Izin: { label: 'Izin', color: '#58A6FF', key: 'izin', requiresReport: false },
    Cuti: { label: 'Cuti', color: '#A78BFA', key: 'cuti', requiresReport: false },
    Sakit: { label: 'Sakit', color: '#F85149', key: 'sakit', requiresReport: false },
    Libur: { label: 'Libur', color: '#98AAB9', key: 'libur', requiresReport: false },
  });

  // Kategori hierarkis yang disinkronkan dengan katalog task Bot Altair (src/commands/tasks.js)
  // sambil mempertahankan kompatibilitas kategori legacy D2D (Offset, Single Print, Singpost, Cover, Extra).
  const DEFAULT_CATEGORIES = Object.freeze([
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

  const TASK_STATUSES = Object.freeze(['Plan', 'On Progress', 'Blocker', 'Done']);

  const STATUS_META = Object.freeze({
    Plan: { label: 'Plan', color: '#60A5FA', key: 'plan' },
    'On Progress': { label: 'On Progress', color: '#FBBF24', key: 'on-progress' },
    Blocker: { label: 'Blocker', color: '#F87171', key: 'blocker' },
    Done: { label: 'Done', color: '#34D399', key: 'done' },
  });

  const STATUS_SORT_RANK = Object.freeze({
    'On Progress': 0,
    Blocker: 1,
    Plan: 2,
    Done: 3,
  });

  const SHORT_MONTHS_ID = Object.freeze([
    'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
    'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des',
  ]);

  const EMPTY_PLACEHOLDER_RE = /^(?:-|–|—|none|n\/a|nihil|tidak ada|belum ada|kosong|\.+)$/i;
  const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

  function normalizeTextKey(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('id-ID');
  }

  function generateTaskId() {
    const timePart = Date.now().toString(36).slice(-5);
    const randPart = Math.floor(Math.random() * 0xfffff).toString(36).padStart(4, '0').slice(0, 4);
    return `t_${timePart}${randPart}`;
  }

  function normalizeRole(rawRole) {
    const key = normalizeTextKey(rawRole);
    if (key === 'leader') return 'leader';
    if (key === 'co-leader' || key === 'coleader' || key === 'co_leader') return 'co-leader';
    return 'member';
  }

  function getMemberRole(memberOrId, memberRoles = null) {
    const key = normalizeTextKey(memberOrId);
    if (!key) return 'member';
    if (memberRoles && typeof memberRoles === 'object') {
      for (const [k, v] of Object.entries(memberRoles)) {
        if (normalizeTextKey(k) === key) return normalizeRole(v);
      }
    }
    const found = TEAM_ROSTER.find(
      (m) => normalizeTextKey(m.name) === key || normalizeTextKey(m.discordId) === key
    );
    return found ? found.role : 'member';
  }

  function isLeaderRole(role) {
    const normalized = normalizeRole(role);
    return normalized === 'leader' || normalized === 'co-leader';
  }

  function canEditMemberTasks(actor, targetMember, memberRoles = null) {
    const actorName = typeof actor === 'string' ? actor : (actor?.name || '');
    const actorId = typeof actor === 'object' ? (actor?.discordId || actor?.discordUserId || '') : '';
    const actorRole = typeof actor === 'object' && actor?.role
      ? normalizeRole(actor.role)
      : getMemberRole(actorId || actorName, memberRoles);
    if (isLeaderRole(actorRole)) return true;
    return normalizeTextKey(actorName) !== '' && normalizeTextKey(actorName) === normalizeTextKey(targetMember);
  }

  function normalizeAttendanceStatus(rawStatus) {
    const key = normalizeTextKey(rawStatus);
    if (key === 'izin') return 'Izin';
    if (key === 'cuti') return 'Cuti';
    if (key === 'sakit') return 'Sakit';
    if (key === 'libur' || key === 'off') return 'Libur';
    return 'Masuk';
  }

  function normalizeCategories(rawCategories) {
    if (!Array.isArray(rawCategories) || rawCategories.length === 0) {
      return DEFAULT_CATEGORIES.map((item) => ({ ...item }));
    }
    const seen = new Set();
    const list = [];
    for (const item of rawCategories) {
      const name = typeof item === 'string'
        ? item.trim()
        : typeof item?.name === 'string'
          ? item.name.trim()
          : '';
      if (!name) continue;
      const key = normalizeTextKey(name);
      if (seen.has(key)) continue;
      seen.add(key);
      const rawColor = typeof item?.color === 'string' ? item.color.trim() : '';
      const fallbackDefault = DEFAULT_CATEGORIES.find((d) => normalizeTextKey(d.name) === key);
      const color = HEX_COLOR_RE.test(rawColor)
        ? rawColor.toUpperCase()
        : fallbackDefault?.color || '#64748B';
      const parent = (typeof item?.parent === 'string' && item.parent.trim())
        || (typeof item?.parentCategory === 'string' && item.parentCategory.trim())
        || fallbackDefault?.parent
        || 'Umum & Lainnya';
      list.push({ name: name.slice(0, 48), parent: parent.slice(0, 40), color });
    }
    return list.length > 0 ? list : DEFAULT_CATEGORIES.map((item) => ({ ...item }));
  }

  function groupCategoriesByParent(categories = DEFAULT_CATEGORIES) {
    const safeCategories = normalizeCategories(categories);
    const groups = [];
    const byKey = new Map();
    for (const cat of safeCategories) {
      const parentName = cat.parent || 'Umum & Lainnya';
      const key = normalizeTextKey(parentName);
      let grp = byKey.get(key);
      if (!grp) {
        grp = { parent: parentName, color: cat.color, items: [] };
        byKey.set(key, grp);
        groups.push(grp);
      }
      grp.items.push(cat);
    }
    return groups;
  }

  function getParentCategory(categoryName, categories = DEFAULT_CATEGORIES) {
    const safeCategories = normalizeCategories(categories);
    const key = normalizeTextKey(categoryName);
    const match = safeCategories.find((c) => normalizeTextKey(c.name) === key);
    if (match?.parent) return match.parent;
    const defaultMatch = DEFAULT_CATEGORIES.find((c) => normalizeTextKey(c.name) === key);
    return defaultMatch?.parent || 'Umum & Lainnya';
  }

  function resolveCategoryName(rawCategory, categories = DEFAULT_CATEGORIES) {
    const safeCategories = normalizeCategories(categories);
    const cleaned = String(rawCategory ?? '').trim();
    if (!cleaned) return safeCategories.find((c) => c.name === DEFAULT_CATEGORY)?.name || safeCategories[0].name;
    const key = normalizeTextKey(cleaned);
    const exact = safeCategories.find((c) => normalizeTextKey(c.name) === key);
    if (exact) return exact.name;
    if (key.includes('singpost') || key.includes('signpost')) {
      return safeCategories.find((c) => normalizeTextKey(c.name) === 'singpost')?.name
        || safeCategories.find((c) => normalizeTextKey(c.name) === 'single post feed')?.name
        || cleaned.slice(0, 48);
    }
    if (key === 'umum' || key === 'd2d' || key === 'd2d harian') {
      return safeCategories.find((c) => normalizeTextKey(c.name) === 'd2d / umum')?.name || DEFAULT_CATEGORY;
    }
    return cleaned.slice(0, 48);
  }

  function getCategoryColor(categoryName, categories = DEFAULT_CATEGORIES) {
    const safeCategories = normalizeCategories(categories);
    const key = normalizeTextKey(categoryName);
    const match = safeCategories.find((c) => normalizeTextKey(c.name) === key);
    return match?.color || '#64748B';
  }

  function normalizeStatus(rawStatus) {
    const key = normalizeTextKey(rawStatus);
    if (key === 'done' || key === 'selesai' || key === 'completed') return 'Done';
    if (key === 'blocker' || key === 'kendala' || key === 'blocked') return 'Blocker';
    if (key === 'plan' || key === 'planned' || key === 'rencana' || key === 'todo' || key === 'to do' || key === 'backlog') return 'Plan';
    return 'On Progress';
  }

  function normalizeDeadlineDate(rawDate) {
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

  function normalizeDeadlineTime(rawTime) {
    const cleaned = String(rawTime ?? '').trim();
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(cleaned) ? cleaned : null;
  }

  function normalizeNotes(rawNotes) {
    const cleaned = String(rawNotes ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned || EMPTY_PLACEHOLDER_RE.test(cleaned)) return '';
    return cleaned.slice(0, D2D_NOTES_LIMIT);
  }

  function normalizeDelegatedBy(rawDelegated) {
    if (!rawDelegated) return null;
    if (typeof rawDelegated === 'string' && rawDelegated.trim()) {
      const name = rawDelegated.trim().slice(0, 40);
      return { name, discordId: '', role: getMemberRole(name) };
    }
    if (typeof rawDelegated === 'object') {
      const name = String(rawDelegated.name ?? '').trim().slice(0, 40);
      if (!name) return null;
      const discordId = String(rawDelegated.discordId ?? rawDelegated.discordUserId ?? '').trim();
      const role = normalizeRole(rawDelegated.role || getMemberRole(discordId || name));
      return { name, discordId, role };
    }
    return null;
  }

  function normalizeSafeHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  /** Task dari Plane dikenali dari plane_issue_id atau prefix task_id "pl_". */
  function isPlaneTask(task) {
    return Boolean(task?.plane_issue_id) || String(task?.task_id ?? '').startsWith('pl_');
  }

  /**
   * Fail-closed: task manual selalu lolos, task Plane hanya bila UUID pemilik ada di assignee_ids.
   * Dipakai sebelum render, kirim laporan, dan sinkronisasi ke PC Server.
   */
  function splitPlaneTasksByOwner(tasks, planeUserId) {
    const owned = [];
    const hidden = [];
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const isOwned = !isPlaneTask(task)
        || (Boolean(planeUserId) && Array.isArray(task.assignee_ids) && task.assignee_ids.includes(planeUserId));
      (isOwned ? owned : hidden).push(task);
    }
    return { owned, hidden };
  }

  function normalizePlaneOwnership(raw, isPlane) {
    if (!isPlane) return { source: 'manual' };
    const assigneeIds = Array.isArray(raw.assignee_ids)
      ? [...new Set(raw.assignee_ids.filter((id) => typeof id === 'string').map((id) => id.trim().slice(0, 64)).filter(Boolean))].slice(0, 20)
      : [];
    return {
      source: 'plane',
      ...(assigneeIds.length > 0 ? { assignee_ids: assigneeIds } : {}),
      ...(Number.isFinite(Date.parse(raw.updated_at)) ? { updated_at: String(raw.updated_at) } : {}),
    };
  }

  function normalizeTask(raw, {
    today = '',
    categories = DEFAULT_CATEGORIES,
    defaultDeadlineTime = DEFAULT_DEADLINE_TIME,
  } = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title ?? raw.text ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, D2D_TITLE_LIMIT);
    if (!title || EMPTY_PLACEHOLDER_RE.test(title)) return null;

    const status = normalizeStatus(raw.status);
    const deadline = normalizeDeadlineDate(raw.deadline);
    const deadlineTime = deadline
      ? (normalizeDeadlineTime(raw.deadline_time ?? raw.deadlineTime) || normalizeDeadlineTime(defaultDeadlineTime) || DEFAULT_DEADLINE_TIME)
      : null;
    const rawId = typeof raw.task_id === 'string' && raw.task_id.trim()
      ? raw.task_id.trim()
      : typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : generateTaskId();
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || generateTaskId();
    const originDate = normalizeDeadlineDate(raw.origin_date ?? raw.originDate) || normalizeDeadlineDate(today) || null;
    const completedDate = status === 'Done'
      ? (normalizeDeadlineDate(raw.completed_date ?? raw.completedDate) || normalizeDeadlineDate(today) || null)
      : null;
    const blockerSince = status === 'Blocker'
      ? (normalizeDeadlineDate(raw.blocker_since ?? raw.blockerSince) || normalizeDeadlineDate(today) || originDate || null)
      : null;
    const resolvedCategory = resolveCategoryName(raw.category, categories);
    const parentCategory = (typeof raw.parent_category === 'string' && raw.parent_category.trim())
      || (typeof raw.parentCategory === 'string' && raw.parentCategory.trim())
      || getParentCategory(resolvedCategory, categories);
    const delegatedBy = normalizeDelegatedBy(raw.delegated_by ?? raw.delegatedBy);
    const planeIssueId = typeof (raw.plane_issue_id ?? raw.planeIssueId) === 'string'
      && String(raw.plane_issue_id ?? raw.planeIssueId).trim()
      ? String(raw.plane_issue_id ?? raw.planeIssueId).trim().slice(0, 64)
      : null;
    const planeUrl = normalizeSafeHttpUrl(raw.plane_url ?? raw.planeUrl);
    const planeSequenceId = raw.plane_sequence_id ?? raw.planeSequenceId ?? null;

    return {
      task_id: safeId,
      title,
      category: resolvedCategory,
      parent_category: parentCategory,
      status,
      deadline,
      deadline_time: deadlineTime,
      notes: normalizeNotes(raw.notes),
      is_backlog: Boolean(raw.is_backlog ?? raw.isBacklog),
      origin_date: originDate,
      completed_date: completedDate,
      blocker_since: blockerSince,
      ...normalizePlaneOwnership(raw, isPlaneTask({ plane_issue_id: planeIssueId, task_id: safeId })),
      ...(delegatedBy ? { delegated_by: delegatedBy } : {}),
      ...(planeIssueId ? { plane_issue_id: planeIssueId } : {}),
      ...(planeUrl ? { plane_url: planeUrl } : {}),
      ...(planeSequenceId !== null && planeSequenceId !== '' ? { plane_sequence_id: String(planeSequenceId) } : {}),
    };
  }

  function normalizeTaskList(rawList, options = {}) {
    if (!Array.isArray(rawList)) return [];
    const seenIds = new Set();
    const tasks = [];
    for (const item of rawList) {
      if (tasks.length >= D2D_TASK_LIMIT) break;
      const normalized = normalizeTask(item, options);
      if (!normalized) continue;
      if (seenIds.has(normalized.task_id)) {
        normalized.task_id = generateTaskId();
      }
      seenIds.add(normalized.task_id);
      tasks.push(normalized);
    }
    return tasks;
  }

  function createTask(input, options = {}) {
    const title = String(input?.title ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title) {
      throw new Error('Judul task wajib diisi.');
    }
    if (title.length > D2D_TITLE_LIMIT) {
      throw new Error(`Judul task maksimal ${D2D_TITLE_LIMIT} karakter.`);
    }
    const task = normalizeTask({
      ...input,
      task_id: input?.task_id || generateTaskId(),
      title,
      is_backlog: Boolean(input?.is_backlog),
    }, options);
    if (!task) {
      throw new Error('Judul task tidak valid.');
    }
    return task;
  }

  function addTaskToList(tasks, input, options = {}) {
    const safeList = normalizeTaskList(tasks, options);
    if (safeList.length >= D2D_TASK_LIMIT) {
      throw new Error(`Maksimal ${D2D_TASK_LIMIT} task per hari.`);
    }
    const created = createTask(input, options);
    return [...safeList, created];
  }

  function updateTaskInList(tasks, taskId, patch, options = {}) {
    const safeList = normalizeTaskList(tasks, options);
    let found = false;
    const next = safeList.map((task) => {
      if (task.task_id !== taskId) return task;
      found = true;
      const nextStatus = patch.status !== undefined ? normalizeStatus(patch.status) : task.status;
      const nextDeadline = patch.deadline !== undefined
        ? normalizeDeadlineDate(patch.deadline)
        : task.deadline;
      const nextDeadlineTime = nextDeadline
        ? (patch.deadline_time !== undefined
          ? (normalizeDeadlineTime(patch.deadline_time) || options.defaultDeadlineTime || DEFAULT_DEADLINE_TIME)
          : (task.deadline_time || options.defaultDeadlineTime || DEFAULT_DEADLINE_TIME))
        : null;
      const nextTitle = patch.title !== undefined
        ? String(patch.title ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, D2D_TITLE_LIMIT)
        : task.title;
      const safeTitle = nextTitle && !EMPTY_PLACEHOLDER_RE.test(nextTitle) ? nextTitle : task.title;
      const nextCategory = patch.category !== undefined
        ? resolveCategoryName(patch.category, options.categories)
        : task.category;
      const nextParentCategory = patch.category !== undefined
        ? getParentCategory(nextCategory, options.categories)
        : (task.parent_category || getParentCategory(nextCategory, options.categories));
      const nextBlockerSince = nextStatus === 'Blocker'
        ? (task.status === 'Blocker'
          ? (task.blocker_since || normalizeDeadlineDate(options.today) || null)
          : (normalizeDeadlineDate(options.today) || null))
        : null;

      return {
        ...task,
        title: safeTitle,
        category: nextCategory,
        parent_category: nextParentCategory,
        status: nextStatus,
        deadline: nextDeadline,
        deadline_time: nextDeadlineTime,
        notes: patch.notes !== undefined ? normalizeNotes(patch.notes) : task.notes,
        completed_date: nextStatus === 'Done'
          ? (task.status === 'Done' ? (task.completed_date || normalizeDeadlineDate(options.today) || null) : (normalizeDeadlineDate(options.today) || null))
          : null,
        blocker_since: nextBlockerSince,
      };
    });
    if (!found) {
      throw new Error('Task tidak ditemukan.');
    }
    return next;
  }

  function removeTaskFromList(tasks, taskId) {
    const list = Array.isArray(tasks) ? tasks : [];
    const next = list.filter((task) => task?.task_id !== taskId);
    if (next.length === list.length) {
      throw new Error('Task tidak ditemukan.');
    }
    return next;
  }

  /**
   * Mekanisme Auto-Backlog saat hari berganti:
   * - Task berstatus `Done` (dari hari sebelumnya) otomatis disembunyikan (auto-hide).
   * - Task berstatus `Plan` / `On Progress` / `Blocker` otomatis masuk daftar aktif hari baru dengan `is_backlog: true`.
   */
  function rolloverTasksForDate(tasks, lastDate, today, options = {}) {
    const safeList = normalizeTaskList(tasks, { ...options, today: lastDate || today });
    const safeToday = normalizeDeadlineDate(today);
    const safeLastDate = normalizeDeadlineDate(lastDate);

    if (!safeToday || !safeLastDate || safeLastDate >= safeToday) {
      return safeList.filter((task) => !(task.status === 'Done' && task.completed_date && safeToday && task.completed_date < safeToday));
    }

    const carriedOver = [];
    for (const task of safeList) {
      if (task.status === 'Done') continue;
      carriedOver.push({
        ...task,
        is_backlog: true,
        origin_date: task.origin_date || safeLastDate,
        completed_date: null,
      });
    }
    return carriedOver;
  }

  function parseLegacyTextLines(rawText, status, { today = '', categories = DEFAULT_CATEGORIES } = {}) {
    const cleaned = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
    if (!cleaned || EMPTY_PLACEHOLDER_RE.test(cleaned)) return [];
    const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let currentCategory = DEFAULT_CATEGORY;
    const out = [];
    for (const line of lines) {
      const boldHeading = line.match(/^\*\*(.+?)\*\*$/);
      if (boldHeading && boldHeading[1].trim()) {
        currentCategory = resolveCategoryName(boldHeading[1].trim(), categories);
        continue;
      }
      const bracketHeading = line.match(/^\[(.+?)\]$/);
      if (bracketHeading && bracketHeading[1].trim()) {
        currentCategory = resolveCategoryName(bracketHeading[1].trim(), categories);
        continue;
      }
      const text = line.replace(/^\s*(?:[-*•✅↪]|\d+[.)])\s*/, '').trim();
      if (!text || EMPTY_PLACEHOLDER_RE.test(text)) continue;
      const normalized = normalizeTask({
        title: text,
        category: currentCategory,
        status,
        origin_date: today,
      }, { today, categories });
      if (normalized) out.push(normalized);
    }
    return out;
  }

  function migrateLegacyRecordToTasks(record, { today = '', categories = DEFAULT_CATEGORIES, defaultDeadlineTime = DEFAULT_DEADLINE_TIME } = {}) {
    if (!record || typeof record !== 'object') return [];
    const opts = { today: record.date || today, categories, defaultDeadlineTime };
    if (Array.isArray(record.tasks)) {
      return normalizeTaskList(record.tasks, opts);
    }

    const tasks = [];
    const seenTitle = new Set();
    const pushUnique = (task) => {
      if (!task || tasks.length >= D2D_TASK_LIMIT) return;
      const key = `${normalizeTextKey(task.category)}::${normalizeTextKey(task.title)}`;
      if (seenTitle.has(key)) return;
      seenTitle.add(key);
      tasks.push(task);
    };

    if (record.board && typeof record.board === 'object') {
      for (const group of Array.isArray(record.board.done) ? record.board.done : []) {
        const category = resolveCategoryName(group?.name, categories);
        for (const t of Array.isArray(group?.tasks) ? group.tasks : []) {
          const text = typeof t === 'string' ? t : t?.text;
          pushUnique(normalizeTask({ title: text, category, status: 'Done' }, opts));
        }
      }
      for (const group of Array.isArray(record.board.today) ? record.board.today : []) {
        const category = resolveCategoryName(group?.name, categories);
        for (const t of Array.isArray(group?.tasks) ? group.tasks : []) {
          const text = typeof t === 'string' ? t : t?.text;
          const status = t?.status === 'done' ? 'Done' : 'On Progress';
          pushUnique(normalizeTask({ title: text, category, status }, opts));
        }
      }
    } else {
      for (const t of parseLegacyTextLines(record.done, 'Done', opts)) pushUnique(t);
      for (const t of parseLegacyTextLines(record.inProgress, 'On Progress', opts)) pushUnique(t);
    }

    const legacyBlocker = normalizeNotes(record.blockers);
    if (legacyBlocker) {
      const firstInProgress = tasks.find((t) => t.status === 'On Progress');
      if (firstInProgress && !firstInProgress.notes) {
        firstInProgress.status = 'Blocker';
        firstInProgress.notes = legacyBlocker;
      } else {
        pushUnique(normalizeTask({
          title: legacyBlocker.slice(0, D2D_TITLE_LIMIT),
          category: DEFAULT_CATEGORY,
          status: 'Blocker',
          notes: legacyBlocker,
        }, opts));
      }
    }

    return tasks;
  }

  function diffCalendarDays(fromDateKey, toDateKey) {
    const a = normalizeDeadlineDate(fromDateKey);
    const b = normalizeDeadlineDate(toDateKey);
    if (!a || !b) return null;
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    const utcA = Date.UTC(ay, am - 1, ad);
    const utcB = Date.UTC(by, bm - 1, bd);
    return Math.round((utcB - utcA) / 86400000);
  }

  function formatShortDate(dateKey) {
    const safe = normalizeDeadlineDate(dateKey);
    if (!safe) return '';
    const [, month, day] = safe.split('-').map(Number);
    return `${day} ${SHORT_MONTHS_ID[month - 1] || month}`;
  }

  function getDeadlineUrgency(deadline, status, today) {
    const safeDeadline = normalizeDeadlineDate(deadline);
    if (!safeDeadline) {
      return { state: 'none', daysDiff: null, label: '', badge: '' };
    }
    const label = formatShortDate(safeDeadline);
    if (normalizeStatus(status) === 'Done') {
      return { state: 'done', daysDiff: null, label, badge: '' };
    }
    const daysDiff = diffCalendarDays(today, safeDeadline);
    if (daysDiff === null) {
      return { state: 'upcoming', daysDiff: null, label, badge: '' };
    }
    if (daysDiff < 0) {
      return { state: 'overdue', daysDiff, label, badge: `Lewat ${Math.abs(daysDiff)}h` };
    }
    if (daysDiff === 0) {
      return { state: 'today', daysDiff: 0, label, badge: 'Hari H' };
    }
    if (daysDiff === 1) {
      return { state: 'soon', daysDiff: 1, label, badge: 'H-1' };
    }
    return { state: 'upcoming', daysDiff, label, badge: '' };
  }

  function getDeadlineSortKey(task) {
    const date = normalizeDeadlineDate(task?.deadline);
    if (!date) return null;
    const time = normalizeDeadlineTime(task?.deadline_time ?? task?.deadlineTime) || '23:59';
    return `${date}T${time}`;
  }

  /**
   * Auto-sort daftar task:
   * 1. Prioritas status: On Progress (atas) -> Blocker -> Plan -> Done (bawah).
   * 2. Di dalam status yang sama: deadline terdekat di atas, tanpa deadline di bawah.
   * 3. Jika status & deadline sama, urutan asli dipertahankan (stable sort).
   */
  function sortTasks(tasks) {
    const list = Array.isArray(tasks) ? tasks : [];
    return list
      .map((task, index) => ({ task, index }))
      .sort((a, b) => {
        const rankA = STATUS_SORT_RANK[normalizeStatus(a.task?.status)] ?? 0;
        const rankB = STATUS_SORT_RANK[normalizeStatus(b.task?.status)] ?? 0;
        if (rankA !== rankB) return rankA - rankB;

        const dlA = getDeadlineSortKey(a.task);
        const dlB = getDeadlineSortKey(b.task);
        if (dlA && !dlB) return -1;
        if (!dlA && dlB) return 1;
        if (dlA && dlB && dlA !== dlB) return dlA < dlB ? -1 : 1;

        return a.index - b.index;
      })
      .map(({ task }) => task);
  }

  function countTasksByStatus(tasks, today = '') {
    const list = Array.isArray(tasks) ? tasks : [];
    let plan = 0;
    let onProgress = 0;
    let blocker = 0;
    let done = 0;
    let backlog = 0;
    let urgent = 0;
    let overdue = 0;
    for (const task of list) {
      const status = normalizeStatus(task?.status);
      if (status === 'Done') done += 1;
      else if (status === 'Blocker') blocker += 1;
      else if (status === 'Plan') plan += 1;
      else onProgress += 1;
      if (task?.is_backlog) backlog += 1;
      if (today && status !== 'Done' && task?.deadline) {
        const urgency = getDeadlineUrgency(task.deadline, status, today);
        if (urgency.state === 'overdue') overdue += 1;
        if (['overdue', 'today', 'soon'].includes(urgency.state)) urgent += 1;
      }
    }
    return {
      total: list.length,
      plan,
      onProgress,
      blocker,
      done,
      backlog,
      urgent,
      overdue,
    };
  }

  return {
    ATTENDANCE_META,
    ATTENDANCE_STATUSES,
    D2D_NOTES_LIMIT,
    D2D_TASK_LIMIT,
    D2D_TITLE_LIMIT,
    DEFAULT_CATEGORIES,
    DEFAULT_CATEGORY,
    DEFAULT_DEADLINE_TIME,
    DEFAULT_STATUS,
    STATUS_META,
    TASK_STATUSES,
    TEAM_ROSTER,
    addTaskToList,
    canEditMemberTasks,
    countTasksByStatus,
    createTask,
    diffCalendarDays,
    formatShortDate,
    generateTaskId,
    getCategoryColor,
    getDeadlineUrgency,
    getMemberRole,
    getParentCategory,
    groupCategoriesByParent,
    isLeaderRole,
    isPlaneTask,
    splitPlaneTasksByOwner,
    migrateLegacyRecordToTasks,
    normalizeAttendanceStatus,
    normalizeCategories,
    normalizeDeadlineDate,
    normalizeDeadlineTime,
    normalizeNotes,
    normalizeRole,
    normalizeStatus,
    normalizeTask,
    normalizeTaskList,
    normalizeTextKey,
    removeTaskFromList,
    resolveCategoryName,
    rolloverTasksForDate,
    sortTasks,
    updateTaskInList,
  };
});
