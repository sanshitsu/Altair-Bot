// Loader mapping discord_id -> plane_user_id (config/plane-members.json), fail-closed.
// Dipakai PC Server dan bot (lewat src/services/planeMembers.js).
const fs = require('node:fs');
const path = require('node:path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SNOWFLAKE_RE = /^\d{17,20}$/;
const DEFAULT_PLANE_MEMBERS_PATH = path.resolve(__dirname, '..', '..', 'config', 'plane-members.json');

function isPlaneUuid(value) {
  return UUID_RE.test(String(value ?? '').trim());
}

function validatePlaneMembers(raw) {
  const result = { ok: false, error: '', allowed_project_ids: [], members: {}, rejected: [] };
  if (!raw || typeof raw !== 'object') {
    result.error = 'config/plane-members.json belum ada atau format JSON-nya tidak valid.';
    return result;
  }

  const projects = Array.isArray(raw.allowed_project_ids) ? raw.allowed_project_ids : [];
  result.allowed_project_ids = [...new Set(projects.map((id) => String(id ?? '').trim()).filter(isPlaneUuid))];

  const entries = Object.entries(raw.members && typeof raw.members === 'object' ? raw.members : {});
  const ownerCount = new Map();
  for (const [, member] of entries) {
    const id = String(member?.plane_user_id ?? '').trim().toLowerCase();
    ownerCount.set(id, (ownerCount.get(id) || 0) + 1);
  }

  for (const [discordId, member] of entries) {
    const planeUserId = String(member?.plane_user_id ?? '').trim().toLowerCase();
    const name = String(member?.name ?? '').trim();
    let reason = '';
    if (!SNOWFLAKE_RE.test(discordId)) reason = 'Discord ID tidak valid';
    else if (!isPlaneUuid(planeUserId)) reason = 'plane_user_id bukan UUID';
    // Satu akun Plane untuk dua member berarti task saling bocor: tolak keduanya.
    else if (ownerCount.get(planeUserId) > 1) reason = 'plane_user_id dipakai lebih dari satu member';
    if (reason) {
      result.rejected.push({ key: discordId, name, reason });
      continue;
    }
    result.members[discordId] = {
      name,
      handle: String(member?.handle ?? '').trim(),
      role: member?.role === 'lead' ? 'lead' : 'member',
      plane_user_id: planeUserId,
    };
  }

  if (result.allowed_project_ids.length === 0) {
    result.error = 'allowed_project_ids pada config/plane-members.json kosong atau tidak valid.';
    result.members = {};
  } else if (Object.keys(result.members).length === 0) {
    result.error = 'config/plane-members.json tidak memiliki member dengan plane_user_id yang valid.';
  } else {
    result.ok = true;
  }
  return result;
}

const cacheByPath = new Map();

/** Membaca ulang file hanya bila mtime/ukuran berubah, jadi edit config langsung berlaku. */
function loadPlaneMembers(filePath = DEFAULT_PLANE_MEMBERS_PATH) {
  let stamp = 'missing';
  try {
    const stat = fs.statSync(filePath);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    /* file belum ada */
  }
  const cached = cacheByPath.get(filePath);
  if (cached?.stamp === stamp) return cached.value;

  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    /* ditangani validatePlaneMembers */
  }
  const value = validatePlaneMembers(raw);
  cacheByPath.set(filePath, { stamp, value });
  return value;
}

function getPlaneUserId(discordId, filePath = DEFAULT_PLANE_MEMBERS_PATH) {
  const cfg = loadPlaneMembers(filePath);
  return (cfg.ok && cfg.members[String(discordId ?? '').trim()]?.plane_user_id) || '';
}

module.exports = {
  DEFAULT_PLANE_MEMBERS_PATH,
  getPlaneUserId,
  isPlaneUuid,
  loadPlaneMembers,
  validatePlaneMembers,
};
