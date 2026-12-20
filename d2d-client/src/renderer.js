// Renderer UI — D2D Multimedia V3 (Ultra-Compact Dark Matte Bento + Team Sync + RBAC + Plane 2-Way).
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const taskModel = window.d2dTaskModel;
const icons = window.d2dIcons;

function makeIcon(name, className = 'fi-icon') {
  return icons ? icons.createSvg(name, className) : document.createTextNode('');
}

const appState = {
  authenticated: false,
  deviceName: 'PC',
  authFlow: { challengeId: '', pendingDiscordId: '', pendingMember: '', busy: false },
  view: 'board', // board | history | recap | settings
  today: '',
  todayLabel: '',
  timezone: 'Asia/Jakarta',
  defaultDeadlineTime: '18:00',
  categories: taskModel.DEFAULT_CATEGORIES,
  members: [],
  memberRoles: {},
  roster: [],
  selectedMember: '',
  actor: { name: '', discordId: '', role: 'member', isLeader: false },
  viewingMember: '', // member name or '__all__'
  attendance: 'Masuk',
  tasks: [],
  teamState: null,
  statusFilter: 'all',
  categoryFilter: 'all',
  searchQuery: '',
  sentToday: {},
  sentForMember: null,
  hasUnsyncedChanges: false,
  sending: false,
  online: false,
  configValid: false,
  planeConfigured: false,
  planeAutoSync: true,
  planeSyncing: false,
  planePushingIds: new Set(),
  prefs: { member: '', minimizeToTray: true, theme: 'dark', reminderTimes: ['16:45', '17:30'] },
  ota: null,
  checkingUpdate: false,
  saveTimer: null,
  searchTimer: null,
  quickAddDeadlineDateDirty: false,
  quickAddDeadlineTimeDirty: false,
  pendingSoftDeletes: new Map(),
  delegateContext: null,
  historyState: { member: '', date: '', availableDates: [] },
  recapState: { mode: 'daily', date: '', content: '' },
};

function makeEl(tag, className = '', textValue = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textValue) el.textContent = textValue;
  return el;
}

function hexToRgba(hex, alpha = 0.14) {
  const clean = String(hex || '#64748B').replace('#', '');
  if (clean.length !== 6) return `rgba(100, 116, 139, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getCurrentLocalDateString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getCurrentLocalTimeString(now = new Date()) {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

function formatClock(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
}

function toast(message, type = 'info', { durationMs = 4000, actionLabel = '', onAction = null } = {}) {
  const region = $('#toasts');
  const item = makeEl('div', `toast ${type}`);
  item.append(makeEl('span', '', String(message ?? '')));

  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    item.remove();
  };

  if (actionLabel && typeof onAction === 'function') {
    const btn = makeEl('button', 'toast-undo-btn', actionLabel);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      dismiss();
      onAction();
    });
    item.append(btn);
  }

  region.append(item);
  timer = setTimeout(dismiss, durationMs);
  return { element: item, dismiss };
}

function setUnsynced(dirty) {
  appState.hasUnsyncedChanges = Boolean(dirty);
  if (window.d2dClient?.setUnsyncedState) {
    void window.d2dClient.setUnsyncedState(appState.hasUnsyncedChanges);
  }
}

function isViewingAllTeam() {
  return appState.viewingMember === '__all__';
}

function getActiveViewingMemberName() {
  if (appState.viewingMember && appState.viewingMember !== '__all__') return appState.viewingMember;
  return appState.selectedMember;
}

function canEditViewingTarget(targetMember = getActiveViewingMemberName()) {
  if (isViewingAllTeam()) return false;
  return taskModel.canEditMemberTasks(appState.actor, targetMember, appState.memberRoles);
}

function getMemberRecordFromTeam(memberName) {
  const list = appState.teamState?.members || [];
  return list.find((m) => m.name === memberName) || null;
}

function getTasksForMember(memberName) {
  if (memberName === appState.selectedMember) return appState.tasks;
  const serverEntry = getMemberRecordFromTeam(memberName);
  return Array.isArray(serverEntry?.tasks) ? taskModel.sortTasks(serverEntry.tasks) : [];
}

function setTasksForMember(memberName, nextTasks) {
  const sorted = taskModel.sortTasks(nextTasks);
  if (memberName === appState.selectedMember) appState.tasks = sorted;
  const serverEntry = getMemberRecordFromTeam(memberName);
  if (serverEntry) {
    serverEntry.tasks = sorted;
    serverEntry.counts = taskModel.countTasksByStatus(sorted, appState.today);
  }
}

function getDisplayTasksWithOwner() {
  if (isViewingAllTeam()) {
    const out = [];
    const members = appState.teamState?.members || appState.members.map((name) => ({ name }));
    for (const m of members) {
      for (const t of getTasksForMember(m.name)) {
        out.push({ task: t, owner: m.name });
      }
    }
    return out;
  }
  const target = getActiveViewingMemberName();
  return getTasksForMember(target).map((task) => ({ task, owner: target }));
}

function populateGroupedCategorySelect(selectEl, selectedValue, { includeAllOption = false } = {}) {
  if (!selectEl) return;
  const groups = taskModel.groupCategoriesByParent(appState.categories);
  const frag = document.createDocumentFragment();

  if (includeAllOption) {
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = 'Semua Kategori';
    frag.append(allOpt);
  }

  let hasSelected = includeAllOption && selectedValue === 'all';
  for (const grp of groups) {
    const optGroup = document.createElement('optgroup');
    optGroup.label = grp.parent;
    if (includeAllOption) {
      const parentOpt = document.createElement('option');
      parentOpt.value = `parent:${grp.parent}`;
      parentOpt.textContent = `Semua ${grp.parent}`;
      if (selectedValue === parentOpt.value) hasSelected = true;
      optGroup.append(parentOpt);
    }
    for (const cat of grp.items) {
      const opt = document.createElement('option');
      opt.value = cat.name;
      opt.textContent = cat.name;
      if (cat.name === selectedValue) hasSelected = true;
      optGroup.append(opt);
    }
    frag.append(optGroup);
  }

  if (selectedValue && !hasSelected) {
    const customOpt = document.createElement('option');
    customOpt.value = selectedValue;
    customOpt.textContent = selectedValue;
    frag.append(customOpt);
  }

  selectEl.replaceChildren(frag);
  selectEl.value = selectedValue || (includeAllOption ? 'all' : (appState.categories[0]?.name || taskModel.DEFAULT_CATEGORY));
}

function styleCategorySelect(selectEl, categoryName) {
  const color = taskModel.getCategoryColor(categoryName, appState.categories);
  selectEl.style.backgroundColor = hexToRgba(color, 0.14);
  selectEl.style.borderColor = hexToRgba(color, 0.42);
  selectEl.style.color = color;
}

function styleStatusSelect(selectEl, statusName) {
  const meta = taskModel.STATUS_META[statusName] || taskModel.STATUS_META['On Progress'];
  selectEl.style.backgroundColor = hexToRgba(meta.color, 0.14);
  selectEl.style.borderColor = hexToRgba(meta.color, 0.44);
  selectEl.style.color = meta.color;
}

function syncQuickAddDeadlineToNow({ force = false } = {}) {
  const dlInput = $('#add-deadline');
  const dlTimeInput = $('#add-deadline-time');
  const now = new Date();
  if (dlInput && (force || (!appState.quickAddDeadlineDateDirty && document.activeElement !== dlInput))) {
    dlInput.value = getCurrentLocalDateString(now);
  }
  if (dlTimeInput && (force || (!appState.quickAddDeadlineTimeDirty && document.activeElement !== dlTimeInput))) {
    dlTimeInput.value = getCurrentLocalTimeString(now);
  }
}

function setConnectionUI(status, labelText) {
  const chip = $('#conn-chip');
  const pip = $('#footer-pip');
  chip.classList.remove('online', 'offline');
  pip.classList.remove('live', 'offline');
  if (status === 'online') { chip.classList.add('online'); pip.classList.add('live'); }
  if (status === 'offline') { chip.classList.add('offline'); pip.classList.add('offline'); }
  $('#conn-label').textContent = labelText;
}

function updateAttendanceDot(dotEl, status) {
  if (!dotEl) return;
  dotEl.className = dotEl.classList.contains('mq-dot') ? 'mq-dot' : 'att-dot';
  const key = taskModel.ATTENDANCE_META[status]?.key || 'masuk';
  if (key !== 'masuk') dotEl.classList.add(`att-${key}`);
}

function renderRoleAndSidebar() {
  const actor = appState.actor;
  $('#profile-avatar').textContent = (actor.name || 'D').slice(0, 1).toUpperCase();
  const profileNameEl = $('#profile-name');
  if (profileNameEl) {
    profileNameEl.textContent = actor.name || '—';
    profileNameEl.title = actor.discordId ? `Discord ID: ${actor.discordId}` : '';
  }

  const roleBadge = $('#actor-role-badge');
  roleBadge.className = 'role-badge';
  if (actor.role === 'leader') {
    roleBadge.textContent = 'LEAD';
    roleBadge.classList.add('leader');
  } else if (actor.role === 'co-leader') {
    roleBadge.textContent = 'CO';
    roleBadge.classList.add('co-leader');
  } else {
    roleBadge.textContent = 'MBR';
  }

  const isLeader = Boolean(actor.isLeader);
  $('#nav-recap').hidden = !isLeader;
  $('#btn-header-recap-now').hidden = !isLeader;
  $('#add-delegate-to').hidden = !isLeader;

  if (!isLeader && appState.view === 'recap') {
    switchView('board');
  }

  $('#self-attendance-select').value = appState.attendance || 'Masuk';
  updateAttendanceDot($('#self-att-dot'), appState.attendance);

  if (isLeader) {
    const delSelect = $('#add-delegate-to');
    const prev = delSelect.value;
    const opts = [
      { value: '', label: 'Delegasi...' },
      ...appState.members.map((m) => ({ value: m, label: `→ ${m}` })),
    ];
    delSelect.replaceChildren(...opts.map((o) => {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      return opt;
    }));
    delSelect.value = opts.some((o) => o.value === prev) ? prev : '';
  }
}

function applyThemeUI(theme = 'dark') {
  const normalized = theme === 'light' ? 'light' : 'dark';
  appState.prefs = { ...appState.prefs, theme: normalized };
  if (normalized === 'light') {
    document.documentElement.setAttribute('data-theme', 'light');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }

  const toggleBtn = $('#btn-theme-toggle');
  const toggleIcon = $('#theme-toggle-icon');
  if (toggleIcon) {
    toggleIcon.replaceChildren(makeIcon(normalized === 'light' ? 'moon' : 'sun'));
  }
  if (toggleBtn) {
    const label = normalized === 'light' ? 'Ganti ke Dark Mode' : 'Ganti ke Light Mode';
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', label);
  }
  $$('#theme-mode-toggle .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeOption === normalized);
  });
}

async function setThemePreference(nextTheme) {
  const normalized = nextTheme === 'light' ? 'light' : 'dark';
  applyThemeUI(normalized);
  try {
    const res = await window.d2dClient.savePrefs({ theme: normalized });
    if (res?.ok && res.prefs) appState.prefs = res.prefs;
  } catch {
    /* ignore */
  }
}

function renderFooterVersion() {
  const el = $('#footer-version');
  if (!el) return;
  const ota = appState.ota;
  if (!ota) {
    el.textContent = 'D2D MULTIMEDIA';
    return;
  }
  const versionPart = ota.appVersion ? `v${ota.appVersion}` : '';
  const hashPart = ota.shortHash ? `#${ota.shortHash}` : '';
  const modePart = ota.source === 'ota' ? 'OTA' : (ota.enabled ? 'LOCAL' : 'DEV');
  el.textContent = `D2D • ${[versionPart, hashPart, modePart].filter(Boolean).join(' • ')}`;

  const serverInfo = $('#settings-server-info');
  if (serverInfo) {
    const urls = (ota.serverUrls || []).join(', ') || 'Belum diatur';
    serverInfo.textContent = `Server LAN: ${urls} · ${versionPart} ${hashPart}`;
  }
}

function renderTeamSidebar() {
  const membersData = appState.teamState?.members || appState.members.map((name) => ({
    name,
    role: appState.memberRoles?.[name] || taskModel.getMemberRole(name),
    attendance: name === appState.selectedMember ? appState.attendance : 'Masuk',
    submitted: Boolean(appState.sentToday?.[name]),
    tasks: getTasksForMember(name),
    counts: taskModel.countTasksByStatus(getTasksForMember(name), appState.today),
  }));

  let expectedCount = 0;
  let submittedCount = 0;
  for (const m of membersData) {
    if ((m.attendance || 'Masuk') === 'Masuk') {
      expectedCount += 1;
      if (m.submitted) submittedCount += 1;
    }
  }

  $('#team-report-ratio').textContent = `${submittedCount}/${expectedCount}`;
  const pct = expectedCount > 0 ? Math.round((submittedCount / expectedCount) * 100) : 0;
  $('#team-progress-fill').style.width = `${pct}%`;
  $('#btn-view-all-team').classList.toggle('active', isViewingAllTeam());

  const listEl = $('#member-queue-list');
  const frag = document.createDocumentFragment();

  for (const m of membersData) {
    const counts = m.counts || taskModel.countTasksByStatus(m.tasks || [], appState.today);
    const att = m.attendance || 'Masuk';
    const isActive = appState.view === 'board' && !isViewingAllTeam() && getActiveViewingMemberName() === m.name;

    const btn = makeEl('button', `member-queue-item${isActive ? ' active' : ''}`);
    btn.type = 'button';

    const dot = makeEl('span', 'mq-dot');
    updateAttendanceDot(dot, att);

    const label = m.name === appState.selectedMember ? `${m.name} (Anda)` : m.name;
    const nameEl = makeEl('span', 'mq-name', label);

    const metaEl = makeEl('span', 'mq-meta');
    if (att !== 'Masuk') {
      metaEl.classList.add('absent');
      metaEl.textContent = att;
    } else if (m.submitted) {
      metaEl.classList.add('submitted');
      metaEl.append(makeEl('span', '', `${counts.done}/${counts.total}`), makeIcon('check'));
    } else {
      metaEl.textContent = `${counts.done}/${counts.total}`;
    }

    btn.append(dot, nameEl, metaEl);
    btn.addEventListener('click', () => {
      appState.viewingMember = m.name;
      appState.statusFilter = 'all';
      if (appState.view !== 'board') switchView('board');
      else renderBoard();
    });
    frag.append(btn);
  }

  listEl.replaceChildren(frag);
}

function renderSummaryBar() {
  const viewingAll = isViewingAllTeam();
  const targetMember = getActiveViewingMemberName();
  const editable = canEditViewingTarget(targetMember);
  const isSelf = targetMember === appState.selectedMember;
  const targetRecord = getMemberRecordFromTeam(targetMember);
  const targetAttendance = isSelf ? appState.attendance : (targetRecord?.attendance || 'Masuk');

  $('#viewing-title').textContent = viewingAll
    ? 'Semua Tim Multimedia'
    : (isSelf ? `${targetMember} (Task Saya)` : targetMember);

  $('#readonly-pill').hidden = viewingAll || editable;

  const viewAttSelect = $('#viewing-attendance-select');
  if (!viewingAll && !isSelf && appState.actor.isLeader) {
    viewAttSelect.hidden = false;
    viewAttSelect.value = targetAttendance;
  } else {
    viewAttSelect.hidden = true;
  }

  $('#quick-add-form').hidden = viewingAll || !editable;

  const entries = getDisplayTasksWithOwner();
  const rawTasks = entries.map((e) => e.task);
  const counts = taskModel.countTasksByStatus(rawTasks, appState.today);

  $('#count-all').textContent = String(counts.total);
  $('#count-plan').textContent = String(counts.plan);
  $('#count-progress').textContent = String(counts.onProgress);
  $('#count-blocker').textContent = String(counts.blocker);
  $('#count-done').textContent = String(counts.done);

  $$('#filter-pills .filter-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === appState.statusFilter);
  });

  const sent = isSelf ? appState.sentForMember : (targetRecord?.submitted ? { sentAt: targetRecord.updatedAt } : null);
  const statusPill = $('#submit-status');
  statusPill.className = 'status-lime-pill';

  if (viewingAll) {
    statusPill.textContent = `${counts.done}/${counts.total} selesai`;
    statusPill.classList.add('sent');
  } else if (targetAttendance !== 'Masuk') {
    statusPill.textContent = targetAttendance;
    statusPill.classList.add('absent');
  } else if (sent) {
    if (isSelf && appState.hasUnsyncedChanges) {
      statusPill.textContent = 'Perlu Update';
      statusPill.classList.add('dirty');
    } else {
      statusPill.textContent = `Terkirim · ${formatClock(sent.updatedAt || sent.sentAt)}`;
      statusPill.classList.add('sent');
    }
  } else {
    statusPill.textContent = 'Belum dikirim';
  }

  const metaParts = [];
  if (counts.backlog > 0) metaParts.push(`${counts.backlog} backlog`);
  if (counts.urgent > 0) metaParts.push(`${counts.urgent} DL mepet`);
  if (appState.categoryFilter !== 'all') metaParts.push(appState.categoryFilter.replace(/^parent:/, ''));
  $('#backlog-meta').textContent = metaParts.join(' · ');

  const submitBtn = $('#btn-submit');
  const submitLabel = $('#submit-label');
  if (viewingAll || !editable) {
    submitBtn.hidden = true;
  } else {
    submitBtn.hidden = false;
    const hasSent = isSelf ? Boolean(appState.sentForMember) : Boolean(targetRecord?.submitted);
    submitLabel.textContent = appState.sending
      ? (hasSent ? 'Memperbarui...' : 'Mengirim...')
      : (hasSent ? 'Update Laporan' : 'Kirim Laporan');
    submitBtn.disabled = appState.sending || !appState.configValid || rawTasks.length === 0;
  }
  $('#submit-spinner').hidden = !appState.sending;

  $('#footer-sync').textContent = appState.sentForMember
    ? `Sync: ${appState.sentForMember.messageId}`
    : 'Sync: —';
}

function scheduleSaveForMember(targetMember, { markDirty = true } = {}) {
  if (markDirty && targetMember === appState.selectedMember) {
    setUnsynced(true);
    renderSummaryBar();
  }
  clearTimeout(appState.saveTimer);
  $('#save-status').textContent = 'Menyimpan...';
  appState.saveTimer = setTimeout(async () => {
    try {
      const res = await window.d2dClient.saveTasks({
        member: targetMember,
        targetMember,
        tasks: getTasksForMember(targetMember),
      });
      if (res.ok) {
        $('#save-status').textContent = `Tersimpan ${formatClock(res.updatedAt)}`;
      } else if (res.unauthorized) {
        handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
      } else if (res.forbidden) {
        toast(res.error || 'Akses ditolak.', 'error');
      }
    } catch {
      $('#save-status').textContent = 'Gagal simpan';
    }
  }, 180);
}

async function triggerPlaneStatusPushIfLinked(task, nextStatus) {
  if (!task?.plane_issue_id || !appState.planeConfigured || !window.d2dClient?.pushPlaneStatus) return;
  appState.planePushingIds.add(task.task_id);
  renderTaskList();
  try {
    const res = await window.d2dClient.pushPlaneStatus({
      planeIssueId: task.plane_issue_id,
      status: nextStatus,
    });
    if (res?.ok) {
      toast(`Plane ter-update → ${res.planeStateName || nextStatus}`, 'success', { durationMs: 2400 });
    } else if (!res?.skipped && !res?.notConfigured) {
      toast(`Plane push gagal: ${res?.error || 'offline'}`, 'info', { durationMs: 3200 });
    }
  } catch {
    toast('Gagal mendorong status ke Plane.', 'info', { durationMs: 3000 });
  } finally {
    appState.planePushingIds.delete(task.task_id);
    renderTaskList();
  }
}

function handleSoftDeleteTask(ownerMember, task) {
  const nextList = taskModel.removeTaskFromList(getTasksForMember(ownerMember), task.task_id);
  setTasksForMember(ownerMember, nextList);
  renderBoard();

  toast(`Dihapus: "${task.title.slice(0, 38)}"`, 'info', {
    durationMs: 6000,
    actionLabel: 'Undo',
    onAction: () => {
      const pending = appState.pendingSoftDeletes.get(task.task_id);
      if (!pending) return;
      clearTimeout(pending.timer);
      appState.pendingSoftDeletes.delete(task.task_id);
      setTasksForMember(ownerMember, taskModel.sortTasks([...getTasksForMember(ownerMember), task]));
      renderBoard();
      scheduleSaveForMember(ownerMember);
      toast('Penghapusan dibatalkan.', 'success', { durationMs: 2000 });
    },
  });

  const timer = setTimeout(() => {
    appState.pendingSoftDeletes.delete(task.task_id);
    scheduleSaveForMember(ownerMember);
  }, 6000);

  appState.pendingSoftDeletes.set(task.task_id, { timer, task, ownerMember });
}

function openDelegateModal(fromMember, task) {
  if (!appState.actor.isLeader) return;
  appState.delegateContext = { fromMember, task };
  $('#delegate-task-preview').textContent = `[${task.category}] ${task.title}`;
  const select = $('#delegate-target-select');
  select.replaceChildren(...appState.members.map((name) => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name === fromMember ? `${name} (Saat ini)` : name;
    return opt;
  }));
  select.value = appState.members.find((m) => m !== fromMember) || appState.members[0];
  $('#delegate-modal').hidden = false;
}

function closeDelegateModal() {
  appState.delegateContext = null;
  $('#delegate-modal').hidden = true;
}

async function confirmDelegateModal() {
  const ctx = appState.delegateContext;
  if (!ctx) return;
  const targetMember = $('#delegate-target-select').value;
  if (!targetMember) return;
  closeDelegateModal();

  const res = await window.d2dClient.delegateTask({
    fromMember: ctx.fromMember,
    targetMember,
    date: appState.today,
    taskId: ctx.task.task_id,
    task: ctx.task,
  });
  if (res.ok) {
    if (res.teamState) appState.teamState = res.teamState;
    if (ctx.fromMember === appState.selectedMember && targetMember !== appState.selectedMember) {
      appState.tasks = appState.tasks.filter((t) => t.task_id !== ctx.task.task_id);
      scheduleSaveForMember(appState.selectedMember, { markDirty: true });
    } else if (targetMember === appState.selectedMember && Array.isArray(res.tasks)) {
      appState.tasks = taskModel.sortTasks(res.tasks);
    }
    toast(`Didelegasikan ke ${targetMember}.`, 'success');
    renderBoard();
  } else if (res.unauthorized) {
    handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
  } else {
    toast(res.error || 'Gagal mendelegasikan task.', 'error');
  }
}

function createDeadlineCell(task, ownerMember, editable) {
  const cell = makeEl('div', 'task-deadline-cell');
  const urgency = taskModel.getDeadlineUrgency(task.deadline, task.status, appState.today);
  const group = makeEl('div', `dl-editor-group state-${urgency.state}`);

  group.append(makeIcon('calendar', 'fi-icon'));

  const dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.className = 'inline-date-raw';
  dateInput.value = task.deadline || '';
  dateInput.disabled = !editable || appState.sending;
  dateInput.title = 'Tanggal Deadline';

  const timeInput = document.createElement('input');
  timeInput.type = 'time';
  timeInput.className = 'inline-time-raw';
  timeInput.value = task.deadline ? (task.deadline_time || appState.defaultDeadlineTime) : '';
  timeInput.disabled = !editable || appState.sending || !task.deadline;
  timeInput.hidden = !task.deadline;
  timeInput.title = 'Jam Deadline';

  const commitDeadline = (nextDate, nextTime) => {
    try {
      const updated = taskModel.updateTaskInList(
        getTasksForMember(ownerMember),
        task.task_id,
        {
          deadline: nextDate || null,
          deadline_time: nextDate ? (nextTime || task.deadline_time || appState.defaultDeadlineTime) : null,
        },
        { today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime }
      );
      setTasksForMember(ownerMember, updated);
      renderBoard();
      scheduleSaveForMember(ownerMember);
    } catch (error) {
      toast(error.message || 'Gagal mengubah deadline.', 'error');
    }
  };

  dateInput.addEventListener('change', () => commitDeadline(dateInput.value, timeInput.value));
  timeInput.addEventListener('change', () => {
    if (!dateInput.value) return;
    commitDeadline(dateInput.value, timeInput.value);
  });

  group.append(dateInput, timeInput);
  cell.append(group);

  if (urgency.badge) {
    cell.append(makeEl('span', `dl-urgency-chip state-${urgency.state}`, urgency.badge));
  }

  if (task.deadline && editable && !appState.sending) {
    const clearBtn = makeEl('button', 'row-icon-btn');
    clearBtn.type = 'button';
    clearBtn.title = 'Hapus deadline';
    clearBtn.append(makeIcon('close'));
    clearBtn.addEventListener('click', () => commitDeadline(null, null));
    cell.append(clearBtn);
  }

  return cell;
}

function matchesFilters(task) {
  if (appState.statusFilter !== 'all' && task.status !== appState.statusFilter) return false;
  if (appState.categoryFilter !== 'all') {
    if (appState.categoryFilter.startsWith('parent:')) {
      const targetParent = appState.categoryFilter.slice('parent:'.length);
      const taskParent = task.parent_category || taskModel.getParentCategory(task.category, appState.categories);
      if (taskParent !== targetParent) return false;
    } else if (task.category !== appState.categoryFilter) {
      return false;
    }
  }
  const q = appState.searchQuery.trim().toLowerCase();
  if (q) {
    const haystack = [
      task.title,
      task.category,
      task.parent_category,
      task.notes,
      task.delegated_by?.name,
      task.plane_sequence_id ? `#${task.plane_sequence_id}` : '',
    ].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

function renderTaskList() {
  const listEl = $('#task-list');
  const viewingAll = isViewingAllTeam();
  const entries = getDisplayTasksWithOwner().filter(({ task }) => matchesFilters(task));

  if (entries.length === 0) {
    listEl.replaceChildren(makeEl(
      'div',
      'empty-state',
      appState.searchQuery || appState.categoryFilter !== 'all' || appState.statusFilter !== 'all'
        ? 'Tidak ada task yang cocok dengan filter.'
        : 'Belum ada task. Ketik di bar tambah di atas atau tekan Ctrl+K.'
    ));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const { task, owner } of entries) {
    const editable = canEditViewingTarget(owner);
    const row = makeEl('div', `task-row status-${taskModel.STATUS_META[task.status]?.key || 'on-progress'}`);

    // --- Row 1: Status + Wide Editable Title + Category + Actions ---
    const topRow = makeEl('div', 'task-row-top');

    const statusSelect = document.createElement('select');
    statusSelect.className = 'inline-select status-select';
    statusSelect.disabled = !editable || appState.sending;
    for (const st of taskModel.TASK_STATUSES) {
      const opt = document.createElement('option');
      opt.value = st;
      opt.textContent = st;
      statusSelect.append(opt);
    }
    statusSelect.value = task.status;
    styleStatusSelect(statusSelect, task.status);
    statusSelect.addEventListener('change', () => {
      const nextStatus = statusSelect.value;
      const next = taskModel.updateTaskInList(getTasksForMember(owner), task.task_id, { status: nextStatus }, {
        today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime,
      });
      setTasksForMember(owner, next);
      renderBoard();
      scheduleSaveForMember(owner);
      void triggerPlaneStatusPushIfLinked(task, nextStatus);
    });

    const titleWrap = makeEl('div', 'task-title-wrap');
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'inline-title-input';
    titleInput.value = task.title;
    titleInput.maxLength = taskModel.D2D_TITLE_LIMIT;
    titleInput.disabled = !editable || appState.sending;
    titleInput.addEventListener('change', () => {
      const val = titleInput.value.trim();
      if (!val) { titleInput.value = task.title; return; }
      const next = taskModel.updateTaskInList(getTasksForMember(owner), task.task_id, { title: val }, {
        today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime,
      });
      setTasksForMember(owner, next);
      scheduleSaveForMember(owner);
    });
    titleWrap.append(titleInput);

    const catSelect = document.createElement('select');
    catSelect.className = 'inline-select category-select';
    catSelect.disabled = !editable || appState.sending;
    populateGroupedCategorySelect(catSelect, task.category);
    styleCategorySelect(catSelect, task.category);
    catSelect.addEventListener('change', () => {
      const next = taskModel.updateTaskInList(getTasksForMember(owner), task.task_id, { category: catSelect.value }, {
        today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime,
      });
      setTasksForMember(owner, next);
      styleCategorySelect(catSelect, catSelect.value);
      scheduleSaveForMember(owner);
    });

    const actions = makeEl('div', 'row-actions');
    if (appState.actor.isLeader && !appState.sending) {
      const delBtn = makeEl('button', 'row-icon-btn');
      delBtn.type = 'button';
      delBtn.title = 'Delegasikan task ke member lain';
      delBtn.append(makeIcon('delegate'));
      delBtn.addEventListener('click', () => openDelegateModal(owner, task));
      actions.append(delBtn);
    }
    if (editable && !appState.sending) {
      const rmBtn = makeEl('button', 'row-icon-btn danger');
      rmBtn.type = 'button';
      rmBtn.title = 'Hapus task (dapat di-Undo 6 detik)';
      rmBtn.append(makeIcon('trash'));
      rmBtn.addEventListener('click', () => handleSoftDeleteTask(owner, task));
      actions.append(rmBtn);
    }

    topRow.append(statusSelect, titleWrap, catSelect, actions);

    // --- Row 2: Deadline Date+Time + Wide Notes + Tags ---
    const bottomRow = makeEl('div', 'task-row-bottom');
    const dlCell = createDeadlineCell(task, owner, editable);

    const notesWrap = makeEl('div', 'inline-notes-wrap');
    notesWrap.append(makeIcon('note', 'fi-icon'));
    const notesInput = document.createElement('input');
    notesInput.type = 'text';
    notesInput.className = 'inline-notes-input';
    notesInput.value = task.notes || '';
    notesInput.placeholder = editable ? 'Catatan / kendala (opsional)...' : '—';
    notesInput.maxLength = taskModel.D2D_NOTES_LIMIT;
    notesInput.disabled = !editable || appState.sending;
    notesInput.addEventListener('change', () => {
      const next = taskModel.updateTaskInList(getTasksForMember(owner), task.task_id, { notes: notesInput.value }, {
        today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime,
      });
      setTasksForMember(owner, next);
      scheduleSaveForMember(owner);
    });
    notesWrap.append(notesInput);

    bottomRow.append(dlCell, notesWrap);

    const badges = makeEl('div', 'task-badges-row');
    if (viewingAll) {
      const ownerTag = makeEl('span', 'mini-tag owner');
      ownerTag.append(makeIcon('user'), makeEl('span', '', owner));
      badges.append(ownerTag);
    }
    if (task.is_backlog) badges.append(makeEl('span', 'mini-tag backlog', 'Backlog'));
    if (task.delegated_by?.name) {
      const delTag = makeEl('span', 'mini-tag delegated');
      delTag.append(makeIcon('delegate'), makeEl('span', '', `Delegasi: ${task.delegated_by.name}`));
      badges.append(delTag);
    }
    if (task.plane_url) {
      const planeBtn = makeEl('button', 'mini-tag plane-link-btn');
      planeBtn.type = 'button';
      planeBtn.title = 'Buka tiket Plane di browser';
      planeBtn.append(
        makeEl('span', '', task.plane_sequence_id ? `Plane #${task.plane_sequence_id}` : 'Plane'),
        makeIcon('external')
      );
      planeBtn.addEventListener('click', () => { void window.d2dClient.openExternalUrl(task.plane_url); });
      badges.append(planeBtn);
    }
    if (appState.planePushingIds.has(task.task_id)) {
      badges.append(makeEl('span', 'mini-tag plane-syncing', 'Sync Plane...'));
    }
    if (badges.childNodes.length > 0) bottomRow.append(badges);

    row.append(topRow, bottomRow);
    frag.append(row);
  }

  listEl.replaceChildren(frag);
}

function renderBoard() {
  renderRoleAndSidebar();
  renderTeamSidebar();
  renderSummaryBar();
  renderTaskList();
}

function switchView(viewName) {
  if (viewName === 'recap' && !appState.actor.isLeader) {
    toast('Menu Rekap D2D khusus untuk Leader & Co-Leader.', 'error');
    return;
  }
  appState.view = viewName;
  $$('#sidebar-nav .nav-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  $('#view-board').hidden = viewName !== 'board';
  $('#view-history').hidden = viewName !== 'history';
  $('#view-recap').hidden = viewName !== 'recap';
  $('#view-settings').hidden = viewName !== 'settings';

  if (viewName === 'board') renderBoard();
  else if (viewName === 'history') void loadHistoryView();
  else if (viewName === 'recap') void loadRecapPreview();
}

async function handleQuickAdd(event) {
  event.preventDefault();
  const targetMember = getActiveViewingMemberName();
  if (!canEditViewingTarget(targetMember)) {
    toast('Akses ditolak.', 'error');
    return;
  }

  const title = $('#add-title').value.trim();
  if (!title) return;
  const category = $('#add-category').value;
  const deadline = $('#add-deadline').value || null;
  const deadlineTime = deadline ? ($('#add-deadline-time').value || appState.defaultDeadlineTime) : null;
  const status = $('#add-status').value;
  const notes = $('#add-notes').value.trim();
  const delegateTarget = appState.actor.isLeader ? $('#add-delegate-to').value : '';

  if (delegateTarget && delegateTarget !== targetMember) {
    const res = await window.d2dClient.delegateTask({
      targetMember: delegateTarget,
      date: appState.today,
      task: { title, category, deadline, deadline_time: deadlineTime, status, notes },
    });
    if (res.ok) {
      if (res.teamState) appState.teamState = res.teamState;
      $('#add-title').value = '';
      $('#add-notes').value = '';
      $('#add-delegate-to').value = '';
      toast(`Didelegasikan ke ${delegateTarget}.`, 'success');
      renderBoard();
    } else if (res.unauthorized) {
      handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
    } else {
      toast(res.error || 'Gagal mendelegasikan task.', 'error');
    }
    return;
  }

  try {
    const next = taskModel.addTaskToList(getTasksForMember(targetMember), {
      title, category, deadline, deadline_time: deadlineTime, status, notes,
    }, { today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime });
    setTasksForMember(targetMember, next);
    $('#add-title').value = '';
    $('#add-notes').value = '';
    appState.quickAddDeadlineDateDirty = false;
    appState.quickAddDeadlineTimeDirty = false;
    syncQuickAddDeadlineToNow({ force: true });
    renderBoard();
    scheduleSaveForMember(targetMember);
    $('#add-title').focus();
  } catch (error) {
    toast(error.message || 'Gagal menambah task.', 'error');
  }
}

async function handleSubmit({ closeAfter = false } = {}) {
  const targetMember = getActiveViewingMemberName();
  if (appState.sending || !canEditViewingTarget(targetMember)) return;

  const tasks = getTasksForMember(targetMember);
  if (tasks.length === 0) {
    toast('Tambahkan minimal 1 task sebelum mengirim laporan.', 'error');
    return;
  }

  appState.sending = true;
  renderSummaryBar();
  try {
    const res = await window.d2dClient.submitReport({ member: targetMember, tasks, closeAfter });
    if (res.ok) {
      setTasksForMember(targetMember, res.tasks || tasks);
      if (targetMember === appState.selectedMember) {
        appState.sentForMember = res.entry;
        appState.sentToday = res.sentToday || appState.sentToday;
        setUnsynced(false);
      }
      if (res.teamState) appState.teamState = res.teamState;
      toast(res.mode === 'edit' ? `Laporan ${targetMember} diperbarui.` : `Laporan ${targetMember} terkirim!`, 'success');
    } else {
      toast(res.error || 'Gagal mengirim laporan.', 'error');
    }
  } catch (error) {
    toast(error.message || 'Gagal mengirim laporan.', 'error');
  } finally {
    appState.sending = false;
    renderBoard();
  }
}

async function checkConnection({ silent = false } = {}) {
  setConnectionUI('checking', 'Cek...');
  try {
    const res = await window.d2dClient.checkConnection();
    appState.online = Boolean(res.online);
    appState.configValid = Boolean(res.configValid);
    if (res.online) {
      setConnectionUI('online', 'Terhubung');
      $('#config-banner').hidden = true;
      if (!silent) toast(`Webhook aktif (${res.webhookName || 'OK'}).`, 'success');
    } else {
      setConnectionUI('offline', res.configValid ? 'Offline' : 'Config');
      if (!res.configValid) {
        $('#config-error-text').textContent = res.error || 'Webhook belum valid.';
        $('#config-banner').hidden = false;
      }
      if (!silent) toast(res.error || 'Gagal terhubung ke Discord.', 'error');
    }
  } catch (error) {
    setConnectionUI('offline', 'Offline');
    if (!silent) toast(error.message || 'Gagal cek koneksi.', 'error');
  }
  renderSummaryBar();
}

let lastPlaneSyncAt = 0;

function setPlaneIdentityReady(ready) {
  appState.planeIdentityReady = Boolean(ready);
  $('#plane-identity-banner').hidden = !appState.authenticated || !appState.planeConfigured || appState.planeIdentityReady;
}

async function syncPlaneTasks({ silent = false, memberOverride = '' } = {}) {
  if (appState.planeSyncing) return;
  // Plane selalu disinkronkan untuk akun yang login, apa pun papan yang sedang dibuka.
  const targetMember = memberOverride || appState.selectedMember;
  if (!targetMember) return;
  if (!appState.planeConfigured) {
    if (!silent) {
      switchView('settings');
      toast('Masukkan Plane Token di Pengaturan terlebih dahulu.', 'info');
    }
    return;
  }
  if (!appState.planeIdentityReady) {
    if (!silent) toast('Identitas Plane belum ada. Isi Plane User ID di Pengaturan.', 'info');
    return;
  }
  appState.planeSyncing = true;
  lastPlaneSyncAt = Date.now();
  if (!silent) {
    $('#plane-spinner').hidden = false;
    $('#plane-sync-label').textContent = 'Sync...';
  }
  try {
    const res = await window.d2dClient.syncPlane(targetMember);
    if (res.ok) {
      const changed = res.addedCount > 0 || res.updatedCount > 0;
      if (!silent || res.changed) {
        setTasksForMember(targetMember, res.tasks || []);
        renderBoard();
      }
      if (!silent || changed) {
        const doneSuffix = res.completedCount > 0 ? ` (${res.completedCount} otomatis Done)` : '';
        toast(`Plane (${targetMember}): +${res.addedCount} baru, ${res.updatedCount} update${doneSuffix}.`, 'success');
      }
    } else if (!silent) {
      toast(res.error || 'Gagal sync Plane.', 'error');
    }
  } finally {
    appState.planeSyncing = false;
    $('#plane-spinner').hidden = true;
    $('#plane-sync-label').textContent = 'Sync Plane';
  }
}

async function loadHistoryView(explicitDate = '') {
  const memberSelect = $('#history-member-select');
  if (memberSelect.options.length === 0) {
    memberSelect.replaceChildren(...appState.members.map((name) => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      return opt;
    }));
    memberSelect.value = appState.historyState.member || appState.selectedMember;
  }

  const member = memberSelect.value || appState.selectedMember;
  appState.historyState.member = member;
  const requestedDate = explicitDate || $('#history-date-input').value || '';

  const res = await window.d2dClient.getHistory({ member, date: requestedDate, days: 14 });
  if (!res.ok) { toast(res.error || 'Gagal memuat riwayat.', 'error'); return; }

  const dates = Array.isArray(res.availableDates) ? res.availableDates : [];
  const activeDate = requestedDate || dates.find((d) => d !== appState.today) || dates[0] || appState.today;
  $('#history-date-input').value = activeDate;

  const chipFrag = document.createDocumentFragment();
  for (const d of dates.slice(0, 10)) {
    const btn = makeEl('button', `date-chip-btn${d === activeDate ? ' active' : ''}`, d === appState.today ? `${d} (Hari Ini)` : d);
    btn.type = 'button';
    btn.addEventListener('click', () => { $('#history-date-input').value = d; void loadHistoryView(d); });
    chipFrag.append(btn);
  }
  $('#history-date-chips').replaceChildren(chipFrag);

  let tasks = [];
  if (res.entry && Array.isArray(res.entry.tasks)) tasks = res.entry.tasks;
  else if (Array.isArray(res.items)) tasks = res.items.find((it) => it.date === activeDate)?.tasks || [];

  const listEl = $('#history-list');
  if (tasks.length === 0) {
    listEl.replaceChildren(makeEl('div', 'empty-state', `Tidak ada riwayat ${member} pada ${activeDate}.`));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const t of tasks) {
    const row = makeEl('div', 'history-row');
    const info = makeEl('div');
    info.append(
      makeEl('div', 'history-row-title', `[${t.category}] ${t.title}`),
      makeEl('div', 'history-row-meta', `${t.status}${t.deadline ? ` · DL: ${t.deadline}` : ''}${t.notes ? ` · ${t.notes}` : ''}`)
    );
    const copyBtn = makeEl('button', 'btn ghost xs', '+ Salin ke Hari Ini');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => {
      const next = taskModel.addTaskToList(appState.tasks, {
        title: t.title, category: t.category, status: 'On Progress', notes: t.notes || '',
      }, { today: appState.today, categories: appState.categories, defaultDeadlineTime: appState.defaultDeadlineTime });
      setTasksForMember(appState.selectedMember, next);
      scheduleSaveForMember(appState.selectedMember);
      toast(`"${t.title}" disalin ke hari ini.`, 'success');
    });
    row.append(info, copyBtn);
    frag.append(row);
  }
  listEl.replaceChildren(frag);
}

async function loadRecapPreview() {
  if (!appState.actor.isLeader) return;
  const mode = appState.recapState.mode || 'daily';
  const date = $('#recap-date-input').value || appState.today;
  $('#recap-date-input').value = date;
  $('#recap-meta').textContent = 'Menyusun pratinjau...';

  const res = await window.d2dClient.recapPreview({ mode, date });
  if (res.ok) {
    appState.recapState.content = res.content || '';
    appState.recapState.date = date;
    $('#recap-preview').textContent = res.content || '(Kosong)';
    $('#recap-meta').textContent = mode === 'weekly'
      ? `Mingguan ${res.startDate} s/d ${res.endDate} · ${res.staleBlockerCount} blocker > 2h`
      : `Harian ${res.dateKey} · ${res.submittedCount}/${res.expectedCount} member aktif melapor`;
  } else if (res.unauthorized) {
    handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
  } else {
    $('#recap-meta').textContent = res.error || 'Gagal memuat rekap.';
    $('#recap-preview').textContent = res.error || 'Pastikan PC Server LAN aktif.';
  }
}

async function handleSendRecapNow(mode = appState.recapState.mode || 'daily') {
  if (!appState.actor.isLeader) { toast('Khusus Leader & Co-Leader.', 'error'); return; }
  const date = $('#recap-date-input')?.value || appState.today;
  const label = mode === 'weekly' ? 'Rekap Mingguan' : `Rekap Harian (${date})`;
  if (!window.confirm(`Kirim ${label} ke Channel D2D dan DM penerima rekap sekarang?`)) return;

  const res = await window.d2dClient.sendRecapNow({ mode, date });
  if (res.ok) {
    if (res.content) {
      appState.recapState.content = res.content;
      const preview = $('#recap-preview');
      if (preview) preview.textContent = res.content;
    }
    toast(`${label} dikirim ke Channel D2D & DM penerima rekap.`, 'success');
  } else if (res.unauthorized) {
    handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
  } else {
    toast(res.error || 'Gagal mengirim rekap.', 'error');
  }
}

let autoUpdateTimer = null;
let autoUpdateApplying = false;
let pendingAutoUpdateInfo = null;

function isUserActivelyTyping() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

async function applyUpdateImmediately(updateInfo) {
  if (autoUpdateApplying) return;
  autoUpdateApplying = true;
  clearTimeout(autoUpdateTimer);
  pendingAutoUpdateInfo = null;
  try {
    if (appState.authenticated && appState.selectedMember) {
      try {
        await window.d2dClient.saveTasks({ member: appState.selectedMember, tasks: appState.tasks });
      } catch {}
    }
    await window.d2dClient.applyUpdate();
  } catch {
    autoUpdateApplying = false;
    showUpdateBanner(updateInfo);
  }
}

function scheduleAutoApplyUpdate(updateInfo) {
  if (!updateInfo) return;
  pendingAutoUpdateInfo = updateInfo;
  clearTimeout(autoUpdateTimer);

  // Jika user sedang mengetik atau mengirim laporan, tunggu sampai selesai lalu langsung terapkan otomatis tanpa klik!
  if (isUserActivelyTyping() || appState.sending) {
    autoUpdateTimer = setTimeout(() => {
      if (pendingAutoUpdateInfo) scheduleAutoApplyUpdate(pendingAutoUpdateInfo);
    }, 1000);
    return;
  }

  toast(`Menerapkan update #${updateInfo?.shortHash || 'baru'} secara otomatis...`, 'info', { durationMs: 1800 });
  autoUpdateTimer = setTimeout(() => {
    void applyUpdateImmediately(updateInfo);
  }, 350);
}

function showUpdateBanner(updateInfo) {
  const banner = $('#update-banner');
  if (!banner) return;
  $('#update-banner-text').textContent = `Update #${updateInfo?.shortHash || 'baru'} dari PC server siap diterapkan.`;
  banner.hidden = false;
}

async function handleCheckUpdate() {
  if (appState.checkingUpdate || !window.d2dClient?.checkUpdate) return;
  appState.checkingUpdate = true;
  const btn = $('#btn-check-update');
  if (btn) { btn.disabled = true; btn.textContent = 'Mengecek...'; }
  try {
    const res = await window.d2dClient.checkUpdate();
    if (res?.devMode) toast('Mode development: file lokal langsung aktif.', 'info');
    else if (res?.ok && res.updated) {
      scheduleAutoApplyUpdate(res.pendingUpdate || res);
    }
    else if (res?.ok && res.upToDate) toast(`Sudah versi terbaru (#${res.shortHash || ''}).`, 'success');
    else toast(res?.error || 'Server update PC tidak terjangkau.', 'info');
  } finally {
    appState.checkingUpdate = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Cek Update'; }
  }
}

function setAuthError(message = '') {
  const errEl = $('#auth-error');
  if (!errEl) return;
  const text = String(message || '').trim();
  errEl.textContent = text;
  errEl.hidden = !text;
}

function showAuthStep(step = 'select') {
  const selectStep = $('#auth-step-select');
  const otpStep = $('#auth-step-otp');
  if (selectStep) selectStep.hidden = step !== 'select';
  if (otpStep) otpStep.hidden = step !== 'otp';
}

function showAuthScreen({ reason = '' } = {}) {
  appState.authenticated = false;
  appState.authFlow = { challengeId: '', pendingDiscordId: '', pendingMember: '', busy: false };
  $('#auth-device-name').textContent = appState.deviceName || 'PC';
  const idInput = $('#auth-discord-id');
  if (idInput) idInput.value = '';
  setAuthError(reason);
  showAuthStep('select');
  $('#auth-otp-input').value = '';
  $('#auth-screen').hidden = false;
  idInput?.focus();
}

function hideAuthScreen() {
  setAuthError('');
  $('#auth-otp-input').value = '';
  $('#auth-screen').hidden = true;
}

function handleUnauthorized(res, fallbackMsg = 'Sesi login Discord berakhir. Silakan login ulang.') {
  toast(res?.error || fallbackMsg, 'error');
  showAuthScreen({ reason: res?.error || fallbackMsg });
}

function setAuthBusy(busy, mode = 'request') {
  appState.authFlow.busy = Boolean(busy);
  $('#btn-request-otp').disabled = Boolean(busy);
  $('#btn-verify-otp').disabled = Boolean(busy);
  $('#btn-resend-otp').disabled = Boolean(busy);
  $('#btn-auth-back').disabled = Boolean(busy);
  $('#auth-req-spinner').hidden = !(busy && mode === 'request');
  $('#auth-verify-spinner').hidden = !(busy && mode === 'verify');
  $('#auth-req-label').textContent = (busy && mode === 'request') ? 'Mengirim ke Discord...' : 'Kirim Kode ke DM Discord';
  $('#auth-verify-label').textContent = (busy && mode === 'verify') ? 'Memverifikasi...' : 'Verifikasi & Masuk';
}

async function handleRequestOtp({ resend = false } = {}) {
  if (appState.authFlow.busy) return;
  const rawId = resend
    ? (appState.authFlow.pendingDiscordId || $('#auth-discord-id')?.value || '')
    : ($('#auth-discord-id')?.value || '');
  const discordId = String(rawId).replace(/\D+/g, '').trim();
  if (!/^\d{17,20}$/.test(discordId)) {
    setAuthError('Masukkan Discord User ID yang valid (17–20 digit angka).');
    $('#auth-discord-id')?.focus();
    return;
  }

  setAuthError('');
  setAuthBusy(true, 'request');
  try {
    const res = await window.d2dClient.authRequestOtp(discordId);
    if (!res?.ok || !res.challengeId) {
      setAuthError(res?.error || 'Gagal mengirim kode OTP ke DM Discord. Pastikan PC Server & Bot Altair aktif.');
      return;
    }
    appState.authFlow.challengeId = res.challengeId;
    appState.authFlow.pendingDiscordId = discordId;
    appState.authFlow.pendingMember = res.member || discordId;
    const infoEl = $('#auth-otp-info');
    if (infoEl) {
      infoEl.replaceChildren(
        document.createTextNode('Akun terdeteksi: '),
        makeEl('strong', '', appState.authFlow.pendingMember),
        document.createTextNode('. Kode 6 digit telah dikirim ke DM Discord Anda (berlaku 3 menit):')
      );
    }
    $('#auth-otp-input').value = '';
    showAuthStep('otp');
    $('#auth-otp-input').focus();
    toast(`Kode OTP dikirim ke DM Discord ${appState.authFlow.pendingMember}.`, 'success', { durationMs: 3200 });
  } catch (error) {
    setAuthError(error?.message || 'Gagal menghubungi PC Server.');
  } finally {
    setAuthBusy(false, 'request');
  }
}

async function handleVerifyOtp() {
  if (appState.authFlow.busy) return;
  const rawCode = String($('#auth-otp-input').value || '').replace(/\D+/g, '');
  if (rawCode.length !== 6) {
    setAuthError('Masukkan 6 digit angka kode OTP dari DM Discord.');
    $('#auth-otp-input').focus();
    return;
  }
  if (!appState.authFlow.challengeId) {
    setAuthError('Sesi OTP tidak ditemukan. Minta kode baru terlebih dahulu.');
    showAuthStep('select');
    return;
  }

  setAuthError('');
  setAuthBusy(true, 'verify');
  try {
    const res = await window.d2dClient.authVerifyOtp({
      challengeId: appState.authFlow.challengeId,
      code: rawCode,
    });
    if (!res?.ok || !res.authenticated) {
      setAuthError(res?.error || 'Kode OTP salah atau sudah kedaluwarsa.');
      $('#auth-otp-input').select();
      return;
    }
    applyInitData(res, { fromLogin: true });
    toast(`Berhasil masuk sebagai ${appState.actor.name}!`, 'success');
  } catch (error) {
    setAuthError(error?.message || 'Gagal memverifikasi kode OTP.');
  } finally {
    setAuthBusy(false, 'verify');
  }
}

async function handleLogout() {
  if (!appState.authenticated) return;
  const label = appState.actor.name || 'akun ini';
  if (!window.confirm(`Keluar dari akun ${label} di PC ini?\nUntuk masuk kembali, Anda perlu verifikasi kode OTP Discord.`)) {
    return;
  }
  try {
    if (appState.hasUnsyncedChanges && appState.selectedMember) {
      await window.d2dClient.saveTasks({ member: appState.selectedMember, tasks: appState.tasks }).catch(() => {});
    }
    await window.d2dClient.authLogout();
  } catch {}
  appState.selectedMember = '';
  appState.viewingMember = '';
  appState.actor = { name: '', discordId: '', role: 'member', isLeader: false, authenticated: false };
  appState.tasks = [];
  appState.sentForMember = null;
  setUnsynced(false);
  switchView('board');
  showAuthScreen();
  toast('Anda telah logout dari D2D Multimedia.', 'info');
}

function applyInitData(data, { fromLogin = false } = {}) {
  appState.authenticated = Boolean(data.authenticated);
  appState.deviceName = data.deviceName || appState.deviceName || 'PC';
  appState.today = data.today;
  appState.todayLabel = data.todayLabel || data.today;
  appState.timezone = data.timezone || 'Asia/Jakarta';
  appState.defaultDeadlineTime = data.defaultDeadlineTime || taskModel.DEFAULT_DEADLINE_TIME;
  appState.categories = taskModel.normalizeCategories(data.categories);
  appState.members = data.members || [];
  appState.memberRoles = data.memberRoles || {};
  appState.roster = data.roster || [];
  appState.selectedMember = data.selectedMember || '';
  appState.viewingMember = appState.selectedMember;
  appState.actor = data.actor || { name: '', discordId: '', role: 'member', isLeader: false, authenticated: false };
  appState.attendance = data.attendance || 'Masuk';
  appState.tasks = taskModel.sortTasks(data.tasks || []);
  appState.teamState = data.teamState || null;
  appState.sentToday = data.sentToday || {};
  appState.sentForMember = data.sentForMember || null;
  appState.configValid = Boolean(data.configStatus?.valid);
  appState.planeConfigured = Boolean(data.plane?.configured);
  appState.planeAutoSync = data.plane?.autoSync !== false;
  setPlaneIdentityReady(data.plane?.identityReady);
  appState.prefs = data.prefs || appState.prefs;
  appState.ota = data.ota || null;
  applyThemeUI(appState.prefs?.theme || 'dark');

  $('#app-title').textContent = data.appTitle || 'D2D Multimedia';
  $('#today-label').textContent = appState.todayLabel;
  $('#date-iso').textContent = appState.today;
  $('#recap-date-input').value = appState.today;
  $('#pref-minimize-tray').checked = appState.prefs.minimizeToTray !== false;
  $('#pref-reminder-times').value = (appState.prefs.reminderTimes || ['16:45', '17:30']).join(', ');

  populateGroupedCategorySelect($('#add-category'), appState.categories[0]?.name || taskModel.DEFAULT_CATEGORY);
  populateGroupedCategorySelect($('#category-filter'), 'all', { includeAllOption: true });
  styleCategorySelect($('#add-category'), $('#add-category').value);
  styleStatusSelect($('#add-status'), $('#add-status').value);
  syncQuickAddDeadlineToNow({ force: true });

  renderFooterVersion();
  renderBoard();

  if (!appState.authenticated) {
    showAuthScreen();
    return;
  }

  hideAuthScreen();
  setUnsynced(false);
  if (fromLogin) {
    appState.viewingMember = appState.selectedMember;
    switchView('board');
  }

  if (data.rolledOver && data.carriedCount > 0) toast(`${data.carriedCount} task backlog dimuat.`, 'info');
  if (!fromLogin && data.ota?.startupUpdated) toast(`Otomatis terupdate ke #${data.ota.shortHash}.`, 'success');
  if (data.ota?.pendingUpdate) scheduleAutoApplyUpdate(data.ota.pendingUpdate);
  if (!appState.configValid) {
    $('#config-error-text').textContent = data.configStatus?.error || 'config.json belum valid.';
    $('#config-banner').hidden = false;
    setConnectionUI('offline', 'Config');
  } else {
    setTimeout(() => { void checkConnection({ silent: true }); }, 250);
  }
  if (appState.planeConfigured && appState.planeAutoSync && appState.selectedMember) {
    setTimeout(() => { void syncPlaneTasks({ silent: true }); }, 1200);
  }
}

function bindGlobalShortcuts() {
  window.addEventListener('keydown', (event) => {
    if (!appState.authenticated) return;
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (appState.view === 'board') void handleSubmit();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (appState.view !== 'board') switchView('board');
      if (!canEditViewingTarget()) { appState.viewingMember = appState.selectedMember; renderBoard(); }
      $('#add-title')?.focus();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      $('#search-input')?.focus();
      $('#search-input')?.select();
      return;
    }
    if (event.key === 'Escape') {
      if (!$('#delegate-modal').hidden) closeDelegateModal();
      else if (appState.searchQuery) { appState.searchQuery = ''; $('#search-input').value = ''; renderTaskList(); }
    }
  });
}

async function initialize() {
  if (icons?.hydrateIcons) icons.hydrateIcons(document);
  const data = await window.d2dClient.init();
  applyInitData(data, { fromLogin: false });

  // Discord DM OTP Login Screen Events
  $('#auth-step-select').addEventListener('submit', (e) => {
    e.preventDefault();
    void handleRequestOtp({ resend: false });
  });
  $('#auth-step-otp').addEventListener('submit', (e) => {
    e.preventDefault();
    void handleVerifyOtp();
  });
  $('#auth-discord-id').addEventListener('input', (e) => {
    const cleaned = String(e.target.value || '').replace(/\D+/g, '').slice(0, 20);
    if (e.target.value !== cleaned) e.target.value = cleaned;
  });
  $('#auth-otp-input').addEventListener('input', (e) => {
    const cleaned = String(e.target.value || '').replace(/\D+/g, '').slice(0, 6);
    if (e.target.value !== cleaned) e.target.value = cleaned;
  });
  $('#btn-resend-otp').addEventListener('click', () => { void handleRequestOtp({ resend: true }); });
  $('#btn-auth-back').addEventListener('click', () => {
    appState.authFlow.challengeId = '';
    setAuthError('');
    showAuthStep('select');
    $('#auth-discord-id')?.focus();
  });
  $('#btn-logout').addEventListener('click', () => { void handleLogout(); });

  $$('#sidebar-nav .nav-pill').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('#self-attendance-select').addEventListener('change', async (e) => {
    if (!appState.authenticated) return;
    const nextStatus = e.target.value;
    appState.attendance = nextStatus;
    updateAttendanceDot($('#self-att-dot'), nextStatus);
    const res = await window.d2dClient.setAttendance({ targetMember: appState.selectedMember, date: appState.today, status: nextStatus });
    if (res.ok) {
      if (res.teamState) appState.teamState = res.teamState;
      toast(`Kehadiran: ${nextStatus}.`, 'success', { durationMs: 2200 });
      renderBoard();
    } else if (res.unauthorized) {
      handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
    } else toast(res.error || 'Gagal simpan kehadiran.', 'error');
  });

  $('#viewing-attendance-select').addEventListener('change', async (e) => {
    if (!appState.authenticated) return;
    const targetMember = getActiveViewingMemberName();
    const res = await window.d2dClient.setAttendance({ targetMember, date: appState.today, status: e.target.value });
    if (res.ok) {
      if (res.teamState) appState.teamState = res.teamState;
      toast(`Kehadiran ${targetMember}: ${e.target.value}.`, 'success');
      renderBoard();
    } else if (res.unauthorized) {
      handleUnauthorized(res, 'Sesi Discord berakhir. Silakan login ulang.');
    } else toast(res.error || 'Gagal ubah kehadiran.', 'error');
  });

  $('#search-input').addEventListener('input', (e) => {
    clearTimeout(appState.searchTimer);
    appState.searchTimer = setTimeout(() => { appState.searchQuery = e.target.value || ''; renderTaskList(); }, 150);
  });

  $('#category-filter').addEventListener('change', (e) => {
    appState.categoryFilter = e.target.value || 'all';
    renderSummaryBar();
    renderTaskList();
  });

  $$('#filter-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.statusFilter = btn.dataset.filter || 'all';
      renderSummaryBar();
      renderTaskList();
    });
  });

  $('#add-category').addEventListener('change', (e) => styleCategorySelect(e.target, e.target.value));
  $('#add-status').addEventListener('change', (e) => styleStatusSelect(e.target, e.target.value));
  $('#add-deadline').addEventListener('input', () => { appState.quickAddDeadlineDateDirty = true; });
  $('#add-deadline-time').addEventListener('input', () => { appState.quickAddDeadlineTimeDirty = true; });
  $('#quick-add-form').addEventListener('submit', handleQuickAdd);

  $('#btn-view-all-team').addEventListener('click', () => {
    appState.viewingMember = '__all__';
    if (appState.view !== 'board') switchView('board');
    else renderBoard();
  });

  $('#btn-refresh-team').addEventListener('click', async () => {
    const res = await window.d2dClient.getTeamState(appState.today);
    if (res?.ok) { appState.teamState = res; renderBoard(); toast('Data tim disegarkan.', 'success', { durationMs: 1800 }); }
    else toast(res?.error || 'PC Server sedang offline.', 'info');
  });

  $('#btn-submit').addEventListener('click', () => { void handleSubmit(); });
  $('#btn-theme-toggle')?.addEventListener('click', () => {
    const next = appState.prefs?.theme === 'light' ? 'dark' : 'light';
    void setThemePreference(next);
  });
  $$('#theme-mode-toggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      void setThemePreference(btn.dataset.themeOption === 'light' ? 'light' : 'dark');
    });
  });
  $('#btn-sync-plane').addEventListener('click', () => { void syncPlaneTasks({ silent: false }); });
  $('#btn-header-recap-now').addEventListener('click', () => { void handleSendRecapNow('daily'); });
  $('#btn-goto-settings').addEventListener('click', () => switchView('settings'));

  $('#history-member-select').addEventListener('change', () => { void loadHistoryView(); });
  $('#btn-refresh-history').addEventListener('click', () => { void loadHistoryView($('#history-date-input').value); });

  $$('#recap-mode-toggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.recapState.mode = btn.dataset.mode === 'weekly' ? 'weekly' : 'daily';
      $$('#recap-mode-toggle .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      void loadRecapPreview();
    });
  });
  $('#btn-refresh-recap').addEventListener('click', () => { void loadRecapPreview(); });
  $('#btn-copy-recap').addEventListener('click', async () => {
    if (!appState.recapState.content) return;
    await navigator.clipboard.writeText(appState.recapState.content);
    toast('Teks rekap disalin.', 'success');
  });
  $('#btn-open-recap-notepad').addEventListener('click', async () => {
    const res = await window.d2dClient.openRecapNotepad({
      mode: appState.recapState.mode,
      date: appState.recapState.date || appState.today,
      content: appState.recapState.content,
    });
    if (res.ok) toast('Dibuka di Notepad.', 'success');
    else toast(res.error || 'Gagal buka Notepad.', 'error');
  });
  $('#btn-send-recap-now').addEventListener('click', () => { void handleSendRecapNow(appState.recapState.mode); });

  $('#btn-open-config-dir').addEventListener('click', () => window.d2dClient.openConfigDir());
  $('#btn-recheck').addEventListener('click', () => { void checkConnection({ silent: false }); });
  $('#btn-save-webhook').addEventListener('click', async () => {
    const res = await window.d2dClient.saveWebhook($('#webhook-url-input').value);
    if (res.ok) {
      appState.configValid = Boolean(res.configValid);
      appState.online = Boolean(res.online);
      setConnectionUI(res.online ? 'online' : 'offline', res.online ? 'Terhubung' : 'Offline');
      $('#config-banner').hidden = Boolean(res.configValid);
      toast(res.online ? 'Webhook tersimpan & aktif!' : (res.error || 'Webhook tersimpan.'), res.online ? 'success' : 'info');
    } else toast(res.error || 'Webhook tidak valid.', 'error');
  });
  $('#btn-save-plane-key').addEventListener('click', async () => {
    const res = await window.d2dClient.savePlaneKey($('#plane-key-input').value);
    if (res.ok) {
      appState.planeConfigured = Boolean(res.configured);
      setPlaneIdentityReady(appState.planeIdentityReady);
      toast(res.connected ? `Plane terhubung (${res.projectName || 'OK'})!` : (res.error || 'Token tersimpan.'), res.connected ? 'success' : 'info');
      if (res.connected) void syncPlaneTasks({ silent: false });
    } else toast(res.error || 'Gagal simpan Plane API Key.', 'error');
  });
  $('#btn-save-plane-user-id').addEventListener('click', async () => {
    const res = await window.d2dClient.savePlaneUserId($('#plane-user-id-input').value);
    if (res.ok) {
      setPlaneIdentityReady(true);
      toast('Plane User ID tersimpan.', 'success');
      void syncPlaneTasks({ silent: false });
    } else toast(res.error || 'Gagal simpan Plane User ID.', 'error');
  });
  $('#btn-goto-plane-identity').addEventListener('click', () => switchView('settings'));
  $('#btn-save-prefs').addEventListener('click', async () => {
    const times = $('#pref-reminder-times').value.split(',').map((t) => t.trim()).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
    const res = await window.d2dClient.savePrefs({
      minimizeToTray: $('#pref-minimize-tray').checked,
      reminderTimes: times.length > 0 ? times : ['16:45', '17:30'],
    });
    if (res.ok) { appState.prefs = res.prefs; toast('Preferensi tersimpan.', 'success'); }
  });
  $('#btn-sync-team-config').addEventListener('click', async () => {
    const res = await window.d2dClient.syncTeamConfig();
    if (res.ok) toast(res.changed ? `Config tim terupdate (#${res.configVersion}).` : 'Config tim sudah terbaru.', 'success');
    else toast(res.error || 'Server LAN offline.', 'info');
  });
  $('#btn-check-update').addEventListener('click', () => { void handleCheckUpdate(); });
  $('#btn-check-update-settings').addEventListener('click', () => { void handleCheckUpdate(); });
  $('#btn-apply-update').addEventListener('click', async () => {
    if (appState.authenticated && appState.selectedMember) {
      try { await window.d2dClient.saveTasks({ member: appState.selectedMember, tasks: appState.tasks }); } catch {}
    }
    await window.d2dClient.applyUpdate();
  });
  $('#btn-dismiss-update').addEventListener('click', () => { $('#update-banner').hidden = true; });

  $('#btn-delegate-cancel').addEventListener('click', closeDelegateModal);
  $('#btn-delegate-confirm').addEventListener('click', () => { void confirmDelegateModal(); });
  $('#delegate-modal').addEventListener('click', (e) => { if (e.target === $('#delegate-modal')) closeDelegateModal(); });

  window.d2dClient.onUpdateReady?.((info) => { scheduleAutoApplyUpdate(info); });
  window.d2dClient.onAuthInvalidated?.((info) => {
    handleUnauthorized({ unauthorized: true }, info?.error || 'Sesi Discord berakhir. Silakan login ulang.');
  });
  window.d2dClient.onConfigUpdated?.((cfgUpdate) => {
    if (!cfgUpdate) return;
    if (cfgUpdate.planeIdentityReady) {
      setPlaneIdentityReady(true);
      void syncPlaneTasks({ silent: true });
    }
    if (Array.isArray(cfgUpdate.members)) appState.members = cfgUpdate.members;
    if (cfgUpdate.memberRoles) appState.memberRoles = cfgUpdate.memberRoles;
    if (Array.isArray(cfgUpdate.roster)) appState.roster = cfgUpdate.roster;
    if (Array.isArray(cfgUpdate.categories)) {
      appState.categories = taskModel.normalizeCategories(cfgUpdate.categories);
      populateGroupedCategorySelect($('#add-category'), $('#add-category').value || appState.categories[0]?.name || taskModel.DEFAULT_CATEGORY);
      populateGroupedCategorySelect($('#category-filter'), appState.categoryFilter || 'all', { includeAllOption: true });
    }
    if (appState.authenticated && appState.view === 'board') renderBoard();
  });
  window.d2dClient.onTeamStateUpdated?.((state) => {
    if (!state?.ok) return;
    appState.teamState = state;
    let ownTasksChanged = false;
    const selfServer = (state.members || []).find((m) => m.name === appState.selectedMember);
    if (selfServer && Array.isArray(selfServer.tasks)) {
      const localIds = new Set(appState.tasks.map((t) => t.task_id));
      const newDelegated = selfServer.tasks.filter((t) => !localIds.has(t.task_id) && t.delegated_by);
      if (newDelegated.length > 0) {
        appState.tasks = taskModel.sortTasks([...appState.tasks, ...newDelegated]);
        ownTasksChanged = true;
      } else if (appState.tasks.length === 0 && selfServer.tasks.length > 0) {
        appState.tasks = taskModel.sortTasks(selfServer.tasks);
        ownTasksChanged = true;
      }
      if (selfServer.attendance && selfServer.attendance !== appState.attendance) {
        appState.attendance = selfServer.attendance;
        ownTasksChanged = true;
      }
    }
    if (appState.view === 'board') {
      renderTeamSidebar();
      if (ownTasksChanged || getActiveViewingMemberName() !== appState.selectedMember || isViewingAllTeam()) {
        renderSummaryBar();
        renderTaskList();
      }
    }
  });
  window.d2dClient.onDelegationReceived?.((del) => { toast(`Delegasi dari ${del.from}: "${del.title}"`, 'info', { durationMs: 6000 }); });
  window.d2dClient.onTrayTriggerSubmit?.((opts) => { appState.viewingMember = appState.selectedMember; void handleSubmit({ closeAfter: Boolean(opts?.closeAfter) }); });

  bindGlobalShortcuts();

  // Auto-sync Plane saat kembali ke jendela aplikasi (cooldown 15 detik) & berkala tiap 45 detik
  window.addEventListener('focus', () => {
    if (pendingAutoUpdateInfo && !isUserActivelyTyping() && !appState.sending) {
      scheduleAutoApplyUpdate(pendingAutoUpdateInfo);
    }
    if (!appState.authenticated || !appState.planeConfigured || !appState.planeAutoSync || !appState.selectedMember) return;
    if (Date.now() - lastPlaneSyncAt < 15_000) return;
    void syncPlaneTasks({ silent: true, memberOverride: appState.selectedMember });
  });

  setInterval(() => {
    if (document.hidden) return;
    if (!appState.authenticated || !appState.planeConfigured || !appState.planeAutoSync || !appState.selectedMember) return;
    if (isUserActivelyTyping() || appState.sending) return;
    void syncPlaneTasks({ silent: true, memberOverride: appState.selectedMember });
  }, 45_000);

  setInterval(() => {
    if (!document.hidden) syncQuickAddDeadlineToNow();
  }, 20_000);
  setInterval(async () => {
    if (!appState.authenticated || !appState.selectedMember) return;
    const res = await window.d2dClient.checkRollover(appState.selectedMember);
    if (res?.ok && res.today && res.today !== appState.today) {
      appState.today = res.today;
      appState.todayLabel = res.todayLabel || res.today;
      appState.tasks = taskModel.sortTasks(res.tasks || []);
      appState.sentForMember = res.sentForMember || null;
      setUnsynced(false);
      $('#today-label').textContent = appState.todayLabel;
      $('#date-iso').textContent = appState.today;
      renderBoard();
    }
  }, 60_000);
}

initialize().catch((error) => {
  toast(error.message || 'Gagal memuat D2D Multimedia.', 'error');
});
