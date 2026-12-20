// Team Sync Store + Server-Side RBAC Engine untuk D2D Multimedia LAN Hub (PC Server).
// Menyimpan task tim harian, delegasi langsung, kehadiran member, riwayat, dan config terpusat.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  ATTENDANCE_STATUSES,
  DEFAULT_CATEGORIES,
  DEFAULT_DEADLINE_TIME,
  TEAM_ROSTER,
  addTaskToList,
  countTasksByStatus,
  getMemberRole,
  isLeaderRole,
  normalizeAttendanceStatus,
  normalizeCategories,
  normalizeRole,
  normalizeTaskList,
  normalizeTextKey,
  removeTaskFromList,
  rolloverTasksForDate,
  sortTasks,
  splitPlaneTasksByOwner,
  updateTaskInList,
} = require('../src/taskModel.js');

const { getPlaneUserId } = require('./planeMembers.cjs');

const HISTORY_RETENTION_DAYS = 45;
const SNOWFLAKE_RE = /^\d{17,20}$/;

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function getLocalDateKey(date = new Date(), timeZone = 'Asia/Jakarta') {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

class TeamSyncStore {
  constructor({
    clientRootDir = path.resolve(__dirname, '..'),
    dataDir = path.resolve(__dirname, '..', '..', 'data'),
    timeZone = 'Asia/Jakarta',
    planeMembersPath = undefined,
  } = {}) {
    this.planeMembersPath = planeMembersPath;
    this.clientRootDir = clientRootDir;
    this.dataDir = dataDir;
    this.timeZone = timeZone;
    this.hubPath = path.join(dataDir, 'd2d-team-hub.json');
    this.attendancePath = path.join(dataDir, 'd2d-attendance.json');
    this.recapTriggerPath = path.join(dataDir, 'd2d-recap-trigger.json');
    this.lastRecapSentAt = 0;
  }

  getCentralTeamConfig() {
    const exampleCfg = readJsonSafe(path.join(this.clientRootDir, 'config.example.json'), {}) || {};
    const localCfg = readJsonSafe(path.join(this.clientRootDir, 'config.json'), {}) || {};
    const teamOverrideCfg = readJsonSafe(path.join(this.dataDir, 'd2d-team-config.json'), {}) || {};

    const memberDiscordIds = Object.fromEntries(TEAM_ROSTER.map((m) => [m.name, m.discordId]));
    const memberRoles = Object.fromEntries(TEAM_ROSTER.map((m) => [m.name, m.role]));
    const memberUsernames = Object.fromEntries(TEAM_ROSTER.map((m) => [m.name, m.username || '']));

    for (const src of [exampleCfg, localCfg, teamOverrideCfg]) {
      if (src?.memberDiscordIds && typeof src.memberDiscordIds === 'object') {
        for (const [name, id] of Object.entries(src.memberDiscordIds)) {
          if (name.trim() && SNOWFLAKE_RE.test(String(id ?? '').trim())) {
            memberDiscordIds[name.trim()] = String(id).trim();
          }
        }
      }
      if (src?.memberRoles && typeof src.memberRoles === 'object') {
        for (const [name, role] of Object.entries(src.memberRoles)) {
          if (name.trim()) memberRoles[name.trim()] = normalizeRole(role);
        }
      }
    }

    const rawMembers = (Array.isArray(teamOverrideCfg.members) && teamOverrideCfg.members.length > 0 && teamOverrideCfg.members)
      || (Array.isArray(localCfg.members) && localCfg.members.length > 0 && localCfg.members)
      || (Array.isArray(exampleCfg.members) && exampleCfg.members.length > 0 && exampleCfg.members)
      || TEAM_ROSTER.map((m) => m.name);

    const members = [];
    const seen = new Set();
    for (const entry of rawMembers) {
      const name = typeof entry === 'string' ? entry.trim() : String(entry?.name ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (typeof entry === 'object' && entry) {
        if (SNOWFLAKE_RE.test(String(entry.discordId ?? entry.discord_id ?? '').trim())) {
          memberDiscordIds[name] = String(entry.discordId ?? entry.discord_id).trim();
        }
        if (entry.role) memberRoles[name] = normalizeRole(entry.role);
      }
      if (!memberRoles[name]) {
        memberRoles[name] = getMemberRole(memberDiscordIds[name] || name);
      }
      members.push(name);
    }

    const rawCategories = (Array.isArray(teamOverrideCfg.categories) && teamOverrideCfg.categories.length > 0 && teamOverrideCfg.categories)
      || (Array.isArray(localCfg.categories) && localCfg.categories.length > 0 && localCfg.categories)
      || (Array.isArray(exampleCfg.categories) && exampleCfg.categories.length > 0 && exampleCfg.categories)
      || DEFAULT_CATEGORIES;
    const categories = normalizeCategories(rawCategories);

    const roster = members.map((name) => ({
      name,
      discordId: memberDiscordIds[name] || '',
      username: memberUsernames[name] || '',
      role: memberRoles[name] || getMemberRole(memberDiscordIds[name] || name),
    }));

    const payloadWithoutVersion = {
      members,
      memberDiscordIds,
      memberRoles,
      roster,
      categories,
      attendanceStatuses: [...ATTENDANCE_STATUSES],
      defaultDeadlineTime: localCfg.defaultDeadlineTime || exampleCfg.defaultDeadlineTime || DEFAULT_DEADLINE_TIME,
      timezone: localCfg.timezone || exampleCfg.timezone || this.timeZone,
      reminderTimes: Array.isArray(teamOverrideCfg.reminderTimes) && teamOverrideCfg.reminderTimes.length > 0
        ? teamOverrideCfg.reminderTimes
        : ['16:45', '17:30'],
    };
    const configVersion = sha256Text(JSON.stringify(payloadWithoutVersion)).slice(0, 12);

    return {
      ...payloadWithoutVersion,
      configVersion,
      updatedAt: new Date().toISOString(),
    };
  }

  resolveActor({ actorId = '', actorName = '' } = {}) {
    const cfg = this.getCentralTeamConfig();
    const cleanId = String(actorId ?? '').trim();
    const cleanName = String(actorName ?? '').trim();

    let match = null;
    if (cleanId && SNOWFLAKE_RE.test(cleanId)) {
      match = cfg.roster.find((m) => m.discordId === cleanId) || null;
    }
    if (!match && cleanName) {
      const key = normalizeTextKey(cleanName);
      match = cfg.roster.find((m) => normalizeTextKey(m.name) === key) || null;
    }
    if (!match) return null;
    return {
      name: match.name,
      discordId: match.discordId,
      role: match.role,
      isLeader: isLeaderRole(match.role),
    };
  }

  /** Membuang task Plane yang tidak di-assign ke member (fail-closed bila mapping belum ada). */
  #keepOwnedTasks(tasks, memberObj) {
    return splitPlaneTasksByOwner(tasks, getPlaneUserId(memberObj.discordId, this.planeMembersPath)).owned;
  }

  resolveTargetMember(memberInput) {
    const cfg = this.getCentralTeamConfig();
    const raw = String(memberInput ?? '').trim();
    if (!raw) return null;
    const key = normalizeTextKey(raw);
    return cfg.roster.find(
      (m) => m.discordId === raw || normalizeTextKey(m.name) === key
    ) || null;
  }

  #readHub() {
    const raw = readJsonSafe(this.hubPath, null);
    if (!raw || typeof raw !== 'object') {
      return { version: 1, dates: {}, delegations: [] };
    }
    return {
      version: 1,
      dates: raw.dates && typeof raw.dates === 'object' ? raw.dates : {},
      delegations: Array.isArray(raw.delegations) ? raw.delegations : [],
    };
  }

  #saveHub(hub) {
    const keys = Object.keys(hub.dates).sort();
    while (keys.length > HISTORY_RETENTION_DAYS) {
      delete hub.dates[keys.shift()];
    }
    if (Array.isArray(hub.delegations) && hub.delegations.length > 100) {
      hub.delegations = hub.delegations.slice(-100);
    }
    writeJsonAtomic(this.hubPath, hub);
  }

  #mirrorAttendanceFile(hub) {
    const dates = {};
    for (const [dateKey, dayMap] of Object.entries(hub.dates || {})) {
      if (!dayMap || typeof dayMap !== 'object') continue;
      const dayAttendance = {};
      for (const [memberName, entry] of Object.entries(dayMap)) {
        if (entry?.attendance && entry.attendance !== 'Masuk') {
          dayAttendance[memberName] = {
            status: normalizeAttendanceStatus(entry.attendance),
            discordId: entry.discordId || '',
            updatedAt: entry.attendanceUpdatedAt || entry.updatedAt || new Date().toISOString(),
          };
        }
      }
      if (Object.keys(dayAttendance).length > 0) {
        dates[dateKey] = dayAttendance;
      }
    }
    writeJsonAtomic(this.attendancePath, { version: 1, dates });
  }

  #findLatestPreviousMemberEntry(hub, memberName, beforeDateKey) {
    const prevDates = Object.keys(hub.dates)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < beforeDateKey)
      .sort()
      .reverse();
    for (const d of prevDates) {
      const entry = hub.dates[d]?.[memberName];
      if (entry && Array.isArray(entry.tasks)) {
        return { date: d, entry };
      }
    }
    return null;
  }

  #ensureMemberDayEntry(hub, dateKey, memberObj, cfg) {
    if (!hub.dates[dateKey] || typeof hub.dates[dateKey] !== 'object') {
      hub.dates[dateKey] = {};
    }
    let entry = hub.dates[dateKey][memberObj.name];
    if (!entry) {
      const prev = this.#findLatestPreviousMemberEntry(hub, memberObj.name, dateKey);
      const carried = prev
        ? rolloverTasksForDate(prev.entry.tasks, prev.date, dateKey, {
            categories: cfg.categories,
            defaultDeadlineTime: cfg.defaultDeadlineTime,
          })
        : [];
      entry = {
        member: memberObj.name,
        discordId: memberObj.discordId,
        date: dateKey,
        tasks: sortTasks(carried),
        submitted: false,
        attendance: 'Masuk',
        messageId: null,
        updatedAt: prev ? new Date().toISOString() : null,
      };
      hub.dates[dateKey][memberObj.name] = entry;
      return { entry, mutated: true };
    }
    return { entry, mutated: false };
  }

  getTeamState(dateKey = getLocalDateKey(new Date(), this.timeZone)) {
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), this.timeZone);
    const cfg = this.getCentralTeamConfig();
    const hub = this.#readHub();
    let mutated = false;

    const membersState = [];
    for (const memberObj of cfg.roster) {
      const res = this.#ensureMemberDayEntry(hub, safeDate, memberObj, cfg);
      if (res.mutated) mutated = true;
      const entry = res.entry;
      const allTasks = sortTasks(normalizeTaskList(entry.tasks || [], {
        today: safeDate,
        categories: cfg.categories,
        defaultDeadlineTime: cfg.defaultDeadlineTime,
      }));
      // Riwayat sebelum fitur ini tidak menyimpan assignee_ids, jadi hanya hari berjalan yang difilter.
      const tasks = safeDate >= getLocalDateKey(new Date(), this.timeZone)
        ? this.#keepOwnedTasks(allTasks, memberObj)
        : allTasks;
      const counts = countTasksByStatus(tasks, safeDate);
      membersState.push({
        name: memberObj.name,
        discordId: memberObj.discordId,
        username: memberObj.username,
        role: memberObj.role,
        date: safeDate,
        attendance: normalizeAttendanceStatus(entry.attendance),
        submitted: Boolean(entry.submitted),
        messageId: entry.messageId || null,
        updatedAt: entry.updatedAt || null,
        tasks,
        counts,
      });
    }

    if (mutated) {
      this.#saveHub(hub);
    }

    const activeWorkers = membersState.filter((m) => m.attendance === 'Masuk');
    const submittedCount = activeWorkers.filter((m) => m.submitted).length;
    const recentDelegations = (hub.delegations || []).filter((d) => d.date === safeDate);

    return {
      ok: true,
      date: safeDate,
      configVersion: cfg.configVersion,
      submittedCount,
      expectedCount: activeWorkers.length,
      totalMembers: membersState.length,
      members: membersState,
      delegations: recentDelegations,
      serverTime: new Date().toISOString(),
    };
  }

  saveMemberTasks({ actor, targetMember, dateKey, tasks, submitted = undefined, messageId = undefined }) {
    if (!actor) {
      const err = new Error('Identitas member tidak valid.');
      err.statusCode = 401;
      throw err;
    }
    const target = this.resolveTargetMember(targetMember);
    if (!target) {
      const err = new Error('Target member tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    if (!actor.isLeader && normalizeTextKey(actor.name) !== normalizeTextKey(target.name)) {
      const err = new Error('Akses ditolak: hanya Leader atau Co-Leader yang dapat mengubah task member lain.');
      err.statusCode = 403;
      throw err;
    }

    const cfg = this.getCentralTeamConfig();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), cfg.timezone);
    const hub = this.#readHub();
    const { entry } = this.#ensureMemberDayEntry(hub, safeDate, target, cfg);

    const normalized = this.#keepOwnedTasks(sortTasks(normalizeTaskList(tasks || [], {
      today: safeDate,
      categories: cfg.categories,
      defaultDeadlineTime: cfg.defaultDeadlineTime,
    })), target);

    entry.tasks = normalized;
    entry.updatedAt = new Date().toISOString();
    if (submitted !== undefined) entry.submitted = Boolean(submitted);
    if (messageId !== undefined) entry.messageId = messageId ? String(messageId) : entry.messageId;
    hub.dates[safeDate][target.name] = entry;
    this.#saveHub(hub);

    return {
      ok: true,
      member: target.name,
      date: safeDate,
      tasks: normalized,
      submitted: entry.submitted,
      updatedAt: entry.updatedAt,
    };
  }

  updateSingleTask({ actor, targetMember, dateKey, taskId, patch }) {
    if (!actor) {
      const err = new Error('Identitas member tidak valid.');
      err.statusCode = 401;
      throw err;
    }
    const target = this.resolveTargetMember(targetMember);
    if (!target) {
      const err = new Error('Target member tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    if (!actor.isLeader && normalizeTextKey(actor.name) !== normalizeTextKey(target.name)) {
      const err = new Error('Akses ditolak: hanya Leader atau Co-Leader yang dapat mengubah task member lain.');
      err.statusCode = 403;
      throw err;
    }

    const cfg = this.getCentralTeamConfig();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), cfg.timezone);
    const hub = this.#readHub();
    const { entry } = this.#ensureMemberDayEntry(hub, safeDate, target, cfg);

    const updated = sortTasks(updateTaskInList(entry.tasks || [], taskId, patch || {}, {
      today: safeDate,
      categories: cfg.categories,
      defaultDeadlineTime: cfg.defaultDeadlineTime,
    }));
    entry.tasks = updated;
    entry.updatedAt = new Date().toISOString();
    hub.dates[safeDate][target.name] = entry;
    this.#saveHub(hub);

    return { ok: true, member: target.name, date: safeDate, tasks: updated, updatedAt: entry.updatedAt };
  }

  deleteSingleTask({ actor, targetMember, dateKey, taskId }) {
    if (!actor) {
      const err = new Error('Identitas member tidak valid.');
      err.statusCode = 401;
      throw err;
    }
    const target = this.resolveTargetMember(targetMember);
    if (!target) {
      const err = new Error('Target member tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    if (!actor.isLeader && normalizeTextKey(actor.name) !== normalizeTextKey(target.name)) {
      const err = new Error('Akses ditolak: hanya Leader atau Co-Leader yang dapat menghapus task member lain.');
      err.statusCode = 403;
      throw err;
    }

    const cfg = this.getCentralTeamConfig();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), cfg.timezone);
    const hub = this.#readHub();
    const { entry } = this.#ensureMemberDayEntry(hub, safeDate, target, cfg);

    const next = removeTaskFromList(entry.tasks || [], taskId);
    entry.tasks = sortTasks(next);
    entry.updatedAt = new Date().toISOString();
    hub.dates[safeDate][target.name] = entry;
    this.#saveHub(hub);

    return { ok: true, member: target.name, date: safeDate, tasks: entry.tasks, updatedAt: entry.updatedAt };
  }

  delegateTask({ actor, fromMember = null, targetMember, dateKey, taskId = null, task = null }) {
    if (!actor) {
      const err = new Error('Identitas member tidak valid.');
      err.statusCode = 401;
      throw err;
    }
    if (!actor.isLeader) {
      const err = new Error('Akses ditolak: fitur delegasi task hanya tersedia untuk Leader dan Co-Leader.');
      err.statusCode = 403;
      throw err;
    }
    const target = this.resolveTargetMember(targetMember);
    if (!target) {
      const err = new Error('Target member delegasi tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const cfg = this.getCentralTeamConfig();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), cfg.timezone);
    const hub = this.#readHub();

    let payloadTask = task;
    if (fromMember && taskId) {
      const source = this.resolveTargetMember(fromMember);
      if (source) {
        const { entry: sourceEntry } = this.#ensureMemberDayEntry(hub, safeDate, source, cfg);
        const found = (sourceEntry.tasks || []).find((t) => t.task_id === taskId);
        if (found) {
          payloadTask = { ...found, ...(task || {}) };
          if (source.name !== target.name) {
            sourceEntry.tasks = sourceEntry.tasks.filter((t) => t.task_id !== taskId);
            sourceEntry.updatedAt = new Date().toISOString();
          }
        }
      }
    }

    if (!payloadTask || !String(payloadTask.title ?? '').trim()) {
      const err = new Error('Judul task untuk delegasi wajib diisi.');
      err.statusCode = 400;
      throw err;
    }
    if (this.#keepOwnedTasks([payloadTask], target).length === 0) {
      const err = new Error(`Task Plane ini belum di-assign ke ${target.name}. Ubah assignee-nya di Plane.`);
      err.statusCode = 409;
      throw err;
    }

    const { entry: targetEntry } = this.#ensureMemberDayEntry(hub, safeDate, target, cfg);
    const delegatedMeta = {
      name: actor.name,
      discordId: actor.discordId,
      role: actor.role,
    };

    const existingIndex = (targetEntry.tasks || []).findIndex((t) => t.task_id === payloadTask.task_id);
    let delegatedTask;
    if (existingIndex >= 0) {
      targetEntry.tasks[existingIndex] = {
        ...targetEntry.tasks[existingIndex],
        ...payloadTask,
        delegated_by: delegatedMeta,
      };
      targetEntry.tasks = sortTasks(normalizeTaskList(targetEntry.tasks, {
        today: safeDate,
        categories: cfg.categories,
        defaultDeadlineTime: cfg.defaultDeadlineTime,
      }));
      delegatedTask = targetEntry.tasks.find((t) => t.task_id === payloadTask.task_id) || targetEntry.tasks[0];
    } else {
      const nextList = addTaskToList(targetEntry.tasks || [], {
        ...payloadTask,
        delegated_by: delegatedMeta,
      }, {
        today: safeDate,
        categories: cfg.categories,
        defaultDeadlineTime: cfg.defaultDeadlineTime,
      });
      delegatedTask = nextList[nextList.length - 1];
      targetEntry.tasks = sortTasks(nextList);
    }

    const nowIso = new Date().toISOString();
    targetEntry.updatedAt = nowIso;
    hub.dates[safeDate][target.name] = targetEntry;

    const delegationEvent = {
      id: `del_${crypto.randomUUID().slice(0, 8)}`,
      date: safeDate,
      taskId: delegatedTask.task_id,
      title: delegatedTask.title,
      from: actor.name,
      fromRole: actor.role,
      to: target.name,
      createdAt: nowIso,
    };
    hub.delegations.push(delegationEvent);
    this.#saveHub(hub);

    return {
      ok: true,
      targetMember: target.name,
      task: delegatedTask,
      tasks: targetEntry.tasks,
      delegation: delegationEvent,
    };
  }

  setAttendance({ actor, targetMember, dateKey, status }) {
    if (!actor) {
      const err = new Error('Identitas member tidak valid.');
      err.statusCode = 401;
      throw err;
    }
    const target = this.resolveTargetMember(targetMember || actor.name);
    if (!target) {
      const err = new Error('Member tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    if (!actor.isLeader && normalizeTextKey(actor.name) !== normalizeTextKey(target.name)) {
      const err = new Error('Akses ditolak: hanya Leader atau Co-Leader yang dapat mengubah status kehadiran member lain.');
      err.statusCode = 403;
      throw err;
    }

    const cfg = this.getCentralTeamConfig();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))
      ? String(dateKey)
      : getLocalDateKey(new Date(), cfg.timezone);
    const normalized = normalizeAttendanceStatus(status);
    const hub = this.#readHub();
    const { entry } = this.#ensureMemberDayEntry(hub, safeDate, target, cfg);
    entry.attendance = normalized;
    entry.attendanceUpdatedAt = new Date().toISOString();
    hub.dates[safeDate][target.name] = entry;
    this.#saveHub(hub);
    this.#mirrorAttendanceFile(hub);

    return {
      ok: true,
      member: target.name,
      date: safeDate,
      attendance: normalized,
      updatedAt: entry.attendanceUpdatedAt,
    };
  }

  getHistory({ member = null, dateKey = null, days = 14 } = {}) {
    const hub = this.#readHub();
    const allDates = Object.keys(hub.dates)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse();

    if (dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      const bucket = hub.dates[dateKey] || {};
      if (member) {
        const target = this.resolveTargetMember(member);
        const name = target?.name || member;
        const entry = bucket[name] || { member: name, date: dateKey, tasks: [], attendance: 'Masuk', submitted: false };
        return { ok: true, date: dateKey, availableDates: allDates.slice(0, days), entry };
      }
      return { ok: true, date: dateKey, availableDates: allDates.slice(0, days), entries: bucket };
    }

    const limitedDates = allDates.slice(0, Math.max(1, Math.min(35, Number(days) || 14)));
    const items = limitedDates.map((d) => {
      const bucket = hub.dates[d] || {};
      if (member) {
        const target = this.resolveTargetMember(member);
        const name = target?.name || member;
        const entry = bucket[name];
        return {
          date: d,
          member: name,
          attendance: normalizeAttendanceStatus(entry?.attendance),
          submitted: Boolean(entry?.submitted),
          tasks: Array.isArray(entry?.tasks) ? entry.tasks : [],
        };
      }
      return {
        date: d,
        members: Object.values(bucket).map((entry) => ({
          member: entry.member,
          attendance: normalizeAttendanceStatus(entry.attendance),
          submitted: Boolean(entry.submitted),
          taskCount: Array.isArray(entry.tasks) ? entry.tasks.length : 0,
        })),
      };
    });

    return { ok: true, availableDates: limitedDates, items };
  }

  getDatesRange(startDateKey, endDateKey) {
    const hub = this.#readHub();
    const cfg = this.getCentralTeamConfig();
    const dates = Object.keys(hub.dates)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= startDateKey && d <= endDateKey)
      .sort();

    return {
      cfg,
      dates,
      byDate: Object.fromEntries(dates.map((d) => [d, hub.dates[d] || {}])),
    };
  }

  queueRecapTrigger({ actor, mode = 'daily', dateKey }) {
    if (!actor || !actor.isLeader) {
      const err = new Error('Akses ditolak: hanya Leader atau Co-Leader yang dapat mengirim rekap.');
      err.statusCode = 403;
      throw err;
    }
    const nowMs = Date.now();
    const cooldownMs = 15_000;
    if (nowMs - this.lastRecapSentAt < cooldownMs) {
      const remain = Math.ceil((cooldownMs - (nowMs - this.lastRecapSentAt)) / 1000);
      const err = new Error(`Mohon tunggu ${remain} detik sebelum mengirim rekap lagi (anti double-send).`);
      err.statusCode = 429;
      throw err;
    }
    this.lastRecapSentAt = nowMs;
    const trigger = {
      requestId: `recap_${crypto.randomUUID().slice(0, 10)}`,
      mode: mode === 'weekly' ? 'weekly' : 'daily',
      dateKey: dateKey || getLocalDateKey(new Date(), this.timeZone),
      requestedBy: {
        name: actor.name,
        discordId: actor.discordId,
        role: actor.role,
      },
      requestedAt: nowMs,
      status: 'pending',
    };
    writeJsonAtomic(this.recapTriggerPath, trigger);
    return trigger;
  }
}

module.exports = {
  TeamSyncStore,
  getLocalDateKey,
};
