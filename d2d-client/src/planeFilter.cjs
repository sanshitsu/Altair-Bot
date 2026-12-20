"use strict";

// Filter kepemilikan task Plane (fail-closed). Satu sumber untuk D2D client, PC Server, dan bot
// (bot memakainya lewat src/services/planeFilter.js).
// Catatan OTA: .exe lama menganggap file ini "UI-only". Bila HANYA file ini yang diubah,
// ubah juga planeClient.cjs agar aplikasi member ikut restart.
const crypto = require("node:crypto");

function extractIdList(raw) {
  if (raw === null || raw === undefined) return [];

  if (Array.isArray(raw)) {
    const out = raw
      .flatMap((entry) => {
        if (typeof entry === "string") return [entry.trim()];
        if (entry && typeof entry === "object") {
          return [String(entry.id ?? entry.member_id ?? "").trim()];
        }
        return [];
      })
      .filter(Boolean);
    return Array.from(new Set(out));
  }

  if (typeof raw === "object") {
    const id = String(raw.id ?? raw.member_id ?? "").trim();
    return id ? [id] : [];
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        return extractIdList(JSON.parse(trimmed));
      } catch {
        // lanjut ke pemisahan koma jika bukan JSON valid
      }
    }
    return Array.from(
      new Set(
        trimmed
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)
      )
    );
  }

  return [];
}

function extractIssueId(issue) {
  return String(issue?.id ?? issue?.plane_issue_id ?? "").trim();
}

function extractProjectId(issue) {
  const raw = issue?.project ?? issue?.project_id ?? issue?.project_detail?.id ?? "";
  // `project` bisa berupa objek bila API dipanggil dengan ?expand=project
  return String(raw && typeof raw === "object" ? raw.id ?? "" : raw).trim();
}

function hasAssigneeField(issue) {
  if (!issue || typeof issue !== "object") return false;
  return (
    Object.prototype.hasOwnProperty.call(issue, "assignees") ||
    Object.prototype.hasOwnProperty.call(issue, "assignee_ids")
  );
}

function extractAssigneeIds(issue) {
  const fromAssignees = extractIdList(issue?.assignees);
  const fromAssigneeIds = extractIdList(issue?.assignee_ids);
  return Array.from(new Set([...fromAssignees, ...fromAssigneeIds]));
}

function isAllowedProject(issue, allowedProjectIds = [], options = {}) {
  const allowUnscoped = options.allowUnscopedProjects === true;
  if (!Array.isArray(allowedProjectIds) || allowedProjectIds.length === 0) {
    return allowUnscoped;
  }
  const projectId = extractProjectId(issue);
  if (!projectId) return false;
  return allowedProjectIds.map((id) => String(id).trim()).includes(projectId);
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

/**
 * Mengembalikan true jika payload masuk lebih lama dari state yang sudah tersimpan
 * (mencegah webhook out-of-order menimpa data terbaru).
 */
function isStaleUpdate(incomingIssue, existingItem) {
  const incomingMs = parseTimestampMs(incomingIssue?.updated_at);
  const existingMs = parseTimestampMs(existingItem?.updated_at);
  if (incomingMs === null || existingMs === null) return false;
  return incomingMs < existingMs;
}

/**
 * Filter hasil REST API issues/work-items untuk 1 member spesifik (fail-closed).
 */
function filterIssuesForMember(
  issues,
  memberConfig,
  allowedProjectIds = [],
  options = {}
) {
  const targetPlaneId = String(memberConfig?.plane_user_id ?? "").trim();
  if (!Array.isArray(issues) || !targetPlaneId) return [];

  return issues.filter((issue) => {
    if (!isAllowedProject(issue, allowedProjectIds, options)) return false;
    // Hanya cek assignees / assignee_ids, BUKAN created_by / updated_by / display_name
    const assigneeIds = extractAssigneeIds(issue);
    return assigneeIds.includes(targetPlaneId);
  });
}

/**
 * Rekonsiliasi penuh bucket 1 member saat REST polling:
 * - Menambah/memperbarui task Plane milik member (mempertahankan metadata lokal D2D).
 * - Menghapus task Plane (source === "plane") yang sudah tidak di-assign / dihapus di Plane.
 * - Tidak menyentuh task manual lokal (source === "manual").
 */
function reconcileMemberBucket(
  freshIssues,
  existingBucket = {},
  memberConfig,
  allowedProjectIds = [],
  options = {}
) {
  const safeExisting =
    existingBucket && typeof existingBucket === "object" ? existingBucket : {};
  const allowedList = Array.isArray(allowedProjectIds)
    ? allowedProjectIds.map((id) => String(id).trim()).filter(Boolean)
    : [];

  const filtered = filterIssuesForMember(
    freshIssues,
    memberConfig,
    allowedList,
    options
  );

  const nextBucket = {};
  const addedIds = [];
  const updatedIds = [];
  const removedIds = [];
  const activePlaneIds = new Set();

  // Pertahankan task manual lokal atau task di luar scope project yang sedang di-sync
  for (const [id, item] of Object.entries(safeExisting)) {
    const source = item?.source ?? "plane";
    if (source === "manual") {
      nextBucket[id] = item;
      continue;
    }
    const itemProject = extractProjectId(item);
    if (
      allowedList.length > 0 &&
      itemProject &&
      !allowedList.includes(itemProject)
    ) {
      nextBucket[id] = item;
    }
  }

  for (const issue of filtered) {
    const issueId = extractIssueId(issue);
    if (!issueId) continue;
    activePlaneIds.add(issueId);

    const prev = safeExisting[issueId];
    if (prev && isStaleUpdate(issue, prev)) {
      nextBucket[issueId] = prev;
      continue;
    }

    const merged = {
      ...(prev || {}),
      ...issue,
      plane_issue_id: issueId,
      project_id: extractProjectId(issue),
      assignee_ids: extractAssigneeIds(issue),
      source: "plane",
    };
    nextBucket[issueId] = merged;

    if (prev) updatedIds.push(issueId);
    else addedIds.push(issueId);
  }

  // Catat task Plane dalam scope project yang sudah hilang dari daftar assignee
  for (const [id, item] of Object.entries(safeExisting)) {
    const source = item?.source ?? "plane";
    if (source !== "plane") continue;
    if (activePlaneIds.has(id)) continue;
    if (Object.prototype.hasOwnProperty.call(nextBucket, id)) continue;
    removedIds.push(id);
  }

  return { nextBucket, addedIds, updatedIds, removedIds };
}

/**
 * Menentukan aksi webhook Plane untuk 1 member spesifik:
 * "upsert" | "remove" | "ignore"
 */
function resolveWebhookActionForMember(
  payload,
  memberConfig,
  allowedProjectIds = [],
  options = {}
) {
  const targetPlaneId = String(memberConfig?.plane_user_id ?? "").trim();
  const data = payload?.data ?? payload;
  if (!targetPlaneId || !data || typeof data !== "object") return "ignore";

  const eventAction = String(payload?.action ?? "").trim().toLowerCase();
  const isDelete = eventAction === "delete" || eventAction === "deleted";

  if (!isAllowedProject(data, allowedProjectIds, options)) {
    return "ignore";
  }

  const currentAssignees = extractAssigneeIds(data);
  if (currentAssignees.includes(targetPlaneId)) {
    return isDelete ? "remove" : "upsert";
  }

  const activity = payload?.activity;
  const activityField = String(activity?.field ?? "").trim().toLowerCase();
  if (activityField === "assignees" || activityField === "assignee_ids") {
    const oldIds = extractIdList(activity?.old_value);
    if (oldIds.includes(targetPlaneId)) {
      return "remove";
    }
  }

  return "ignore";
}

/**
 * Merutekan 1 event webhook Plane ke seluruh member terdampak:
 * - Mendukung multi-assignee.
 * - Mendukung delete minimal ({ action: "delete", data: { id } }) tanpa assignees/project.
 * - Mendukung deteksi reassign berbasis selisih bucket walau payload tidak membawa objek activity
 *   (hanya bila field assignees/assignee_ids eksplisit hadir di data).
 * - Mengabaikan event out-of-order yang updated_at-nya lebih lama dari bucket eksisting.
 */
function routeIssueEvent(
  payload,
  membersConfig,
  existingTasksByUser = {},
  options = {}
) {
  const members = membersConfig?.members;
  if (!members || typeof members !== "object") return [];

  const allowedProjectIds = Array.isArray(membersConfig?.allowed_project_ids)
    ? membersConfig.allowed_project_ids
    : [];
  const data = payload?.data ?? payload;
  const issueId = extractIssueId(data);
  const eventAction = String(payload?.action ?? "").trim().toLowerCase();
  const isDelete = eventAction === "delete" || eventAction === "deleted";

  const hasAssignees = hasAssigneeField(data);
  const currentAssignees = extractAssigneeIds(data);
  const projectAllowed = isAllowedProject(data, allowedProjectIds, options);
  const routes = [];

  for (const [discordId, memberConfig] of Object.entries(members)) {
    const targetPlaneId = String(memberConfig?.plane_user_id ?? "").trim();
    if (!targetPlaneId) continue;

    const userBucket = existingTasksByUser?.[discordId];
    const existingItem =
      issueId &&
      userBucket &&
      Object.prototype.hasOwnProperty.call(userBucket, issueId)
        ? userBucket[issueId]
        : null;

    if (isDelete && existingItem) {
      routes.push({ discordId, action: "remove", issueId });
      continue;
    }

    if (!isDelete && existingItem && isStaleUpdate(data, existingItem)) {
      continue;
    }

    let action = resolveWebhookActionForMember(
      payload,
      memberConfig,
      allowedProjectIds,
      options
    );

    // Fallback diff-based reassign bila webhook update tidak menyertakan activity
    if (
      action === "ignore" &&
      !isDelete &&
      existingItem &&
      (existingItem.source ?? "plane") === "plane" &&
      projectAllowed &&
      hasAssignees &&
      !currentAssignees.includes(targetPlaneId)
    ) {
      action = "remove";
    }

    if (action !== "ignore") {
      routes.push({ discordId, action, issueId });
    }
  }

  return routes;
}

/**
 * Versi ringkas issue untuk cache lokal: tanpa deskripsi, email, atau profil assignee.
 */
function slimIssue(issue) {
  return {
    id: extractIssueId(issue),
    name: String(issue?.name ?? "").slice(0, 180),
    project_id: extractProjectId(issue),
    assignee_ids: extractAssigneeIds(issue),
    updated_at: issue?.updated_at ?? null,
  };
}

/**
 * Verifikasi HMAC SHA-256 body mentah webhook Plane.
 * Tanpa secret hasilnya { ok: true, bypassed: true } agar pemanggil dapat mencatat peringatan.
 */
function verifyPlaneSignature(rawBody, signature, secret) {
  const cleanSecret = String(secret ?? "").trim();
  if (!cleanSecret) return { ok: true, bypassed: true };
  const given = String(signature ?? "").trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(given)) return { ok: false, bypassed: false };
  const expected = crypto.createHmac("sha256", cleanSecret).update(rawBody ?? "").digest();
  return { ok: crypto.timingSafeEqual(expected, Buffer.from(given, "hex")), bypassed: false };
}

function redactSecret(text, secret) {
  const str = String(text ?? "");
  const clean = String(secret ?? "").trim();
  return clean ? str.split(clean).join("[REDACTED]") : str;
}

module.exports = {
  slimIssue,
  verifyPlaneSignature,
  redactSecret,
  extractIdList,
  extractIssueId,
  extractProjectId,
  hasAssigneeField,
  extractAssigneeIds,
  isAllowedProject,
  isStaleUpdate,
  filterIssuesForMember,
  reconcileMemberBucket,
  resolveWebhookActionForMember,
  routeIssueEvent,
};
