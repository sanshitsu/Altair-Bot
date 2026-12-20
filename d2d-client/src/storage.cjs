// Penyimpanan lokal aman di %APPDATA%\D2D-Multimedia\ dengan Auto-Backlog & config.json eksternal.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  DEFAULT_CATEGORIES,
  DEFAULT_DEADLINE_TIME,
  TEAM_ROSTER,
  getMemberRole,
  migrateLegacyRecordToTasks,
  normalizeAttendanceStatus,
  normalizeCategories,
  normalizeDeadlineTime,
  normalizeRole,
  normalizeTaskList,
  rolloverTasksForDate,
} = require('./taskModel.js');
const { normalizePlaneConfig } = require('./planeClient.cjs');

function normalizeServerUrlString(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function parseUpdateServerUrls(rawConfig, exampleConfig) {
  const candidates = [];
  const collect = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    if (typeof cfg.updateServerUrl === 'string') candidates.push(cfg.updateServerUrl);
    if (Array.isArray(cfg.updateServerUrl)) candidates.push(...cfg.updateServerUrl);
    if (Array.isArray(cfg.updateServerUrls)) candidates.push(...cfg.updateServerUrls);
  };
  collect(rawConfig);
  if (candidates.length === 0) {
    collect(exampleConfig);
  }
  const seen = new Set();
  const urls = [];
  for (const item of candidates) {
    const clean = normalizeServerUrlString(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    urls.push(clean);
  }
  return urls;
}

const DEFAULT_MEMBERS = TEAM_ROSTER.map((m) => m.name);
const DEFAULT_MEMBER_DISCORD_IDS = Object.fromEntries(TEAM_ROSTER.map((m) => [m.name, m.discordId]));
const DEFAULT_MEMBER_ROLES = Object.fromEntries(TEAM_ROSTER.map((m) => [m.name, m.role]));
const DEFAULT_TIMEOUT_MS = 10000;
const SNOWFLAKE_RE = /^\d{17,20}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getAppDataDir(env = process.env) {
  const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'D2D-Multimedia');
}

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {}
    throw error;
  }
}

function isValidWebhookUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('ISI_WEBHOOK_ID') || trimmed.includes('ISI_WEBHOOK_TOKEN')) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && /(?:^|\.)(?:discord\.com|discordapp\.com)$/i.test(url.hostname)
      && /^\/api(?:\/v\d+)?\/webhooks\/\d{17,20}\/[^/\s]+$/i.test(url.pathname.replace(/\/+$/, ''));
  } catch {
    return false;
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
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}

function formatReadableDate(dateKey, timeZone = 'Asia/Jakarta') {
  try {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    return new Intl.DateTimeFormat('id-ID', {
      timeZone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(new Date(Date.UTC(year, month - 1, day, 12)));
  } catch {
    return String(dateKey);
  }
}

function parseMembersAndDiscordIds(rawConfig, exampleConfig) {
  const memberDiscordIds = { ...DEFAULT_MEMBER_DISCORD_IDS };
  const memberRoles = { ...DEFAULT_MEMBER_ROLES };

  for (const sourceMap of [exampleConfig?.memberDiscordIds, rawConfig?.memberDiscordIds]) {
    if (!sourceMap || typeof sourceMap !== 'object' || Array.isArray(sourceMap)) continue;
    for (const [name, id] of Object.entries(sourceMap)) {
      const safeName = String(name ?? '').trim();
      const safeId = String(id ?? '').trim();
      if (safeName && SNOWFLAKE_RE.test(safeId)) {
        memberDiscordIds[safeName] = safeId;
      }
    }
  }

  for (const sourceMap of [exampleConfig?.memberRoles, rawConfig?.memberRoles]) {
    if (!sourceMap || typeof sourceMap !== 'object' || Array.isArray(sourceMap)) continue;
    for (const [name, role] of Object.entries(sourceMap)) {
      const safeName = String(name ?? '').trim();
      if (safeName) {
        memberRoles[safeName] = normalizeRole(role);
      }
    }
  }

  const membersRaw = Array.isArray(rawConfig?.members) && rawConfig.members.length > 0
    ? rawConfig.members
    : Array.isArray(exampleConfig?.members) && exampleConfig.members.length > 0
      ? exampleConfig.members
      : DEFAULT_MEMBERS;

  const members = [];
  const seen = new Set();
  for (const item of membersRaw) {
    let name = '';
    if (typeof item === 'string') {
      name = item.trim();
    } else if (item && typeof item === 'object') {
      name = String(item.name ?? '').trim();
      const candidateId = String(item.discord_id ?? item.discordId ?? '').trim();
      if (name && SNOWFLAKE_RE.test(candidateId)) {
        memberDiscordIds[name] = candidateId;
      }
      if (name && item.role) {
        memberRoles[name] = normalizeRole(item.role);
      }
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    members.push(name);
    if (!memberRoles[name]) {
      memberRoles[name] = getMemberRole(memberDiscordIds[name] || name);
    }
  }

  return {
    members: members.length > 0 ? members : [...DEFAULT_MEMBERS],
    memberDiscordIds,
    memberRoles,
  };
}

function loadExternalConfig({
  searchDirs = [],
  examplePath = null,
} = {}) {
  const checkedPaths = [];
  let foundPath = '';
  let rawConfig = null;

  let fallbackFoundPath = '';
  let fallbackRawConfig = null;

  for (const dir of searchDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, 'config.json');
    if (checkedPaths.includes(candidate)) continue;
    checkedPaths.push(candidate);
    if (fs.existsSync(candidate)) {
      const parsed = readJsonSafe(candidate, null);
      const candidateUrl = typeof parsed?.webhookUrl === 'string' ? parsed.webhookUrl.trim() : '';
      if (parsed && typeof parsed === 'object' && isValidWebhookUrl(candidateUrl)) {
        foundPath = candidate;
        rawConfig = parsed;
        break;
      }
      if (!fallbackFoundPath) {
        fallbackFoundPath = candidate;
        fallbackRawConfig = parsed;
      }
    }
  }

  if (!foundPath && fallbackFoundPath) {
    foundPath = fallbackFoundPath;
    rawConfig = fallbackRawConfig;
  }

  const exampleConfig = examplePath && fs.existsSync(examplePath)
    ? readJsonSafe(examplePath, {})
    : {};

  const { members, memberDiscordIds, memberRoles } = parseMembersAndDiscordIds(rawConfig, exampleConfig);
  const categories = normalizeCategories(
    Array.isArray(rawConfig?.categories) && rawConfig.categories.length > 0
      ? rawConfig.categories
      : Array.isArray(exampleConfig?.categories) && exampleConfig.categories.length > 0
        ? exampleConfig.categories
        : DEFAULT_CATEGORIES
  );
  const webhookUrl = typeof rawConfig?.webhookUrl === 'string' ? rawConfig.webhookUrl.trim() : '';
  const timezone = typeof rawConfig?.timezone === 'string' && rawConfig.timezone.trim()
    ? rawConfig.timezone.trim()
    : 'Asia/Jakarta';
  const timeoutCandidate = Number(rawConfig?.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutCandidate) && timeoutCandidate >= 3000 && timeoutCandidate <= 30000
    ? Math.round(timeoutCandidate)
    : DEFAULT_TIMEOUT_MS;
  const appTitle = typeof rawConfig?.appTitle === 'string' && rawConfig.appTitle.trim()
    ? rawConfig.appTitle.trim()
    : 'D2D Multimedia';
  const defaultDeadlineTime = normalizeDeadlineTime(rawConfig?.defaultDeadlineTime)
    || normalizeDeadlineTime(exampleConfig?.defaultDeadlineTime)
    || DEFAULT_DEADLINE_TIME;
  const plane = normalizePlaneConfig(rawConfig?.plane, exampleConfig?.plane);
  const updateServerUrls = parseUpdateServerUrls(rawConfig, exampleConfig);
  const updateServerUrl = updateServerUrls[0] || '';

  let configError = '';
  if (!foundPath) {
    configError = 'File config.json belum ditemukan di sebelah aplikasi. Salin config.example.json menjadi config.json lalu isi webhookUrl Discord.';
  } else if (!rawConfig || typeof rawConfig !== 'object') {
    configError = `Format JSON pada ${foundPath} tidak valid.`;
  } else if (!isValidWebhookUrl(webhookUrl)) {
    configError = 'webhookUrl pada config.json belum diisi dengan URL Discord Webhook yang valid.';
  }

  return {
    configPath: foundPath || checkedPaths[0] || '',
    configFound: Boolean(foundPath),
    configValid: !configError,
    configError,
    webhookUrl,
    members,
    memberDiscordIds,
    memberRoles,
    categories,
    configVersion: typeof rawConfig?.configVersion === 'string' ? rawConfig.configVersion : '',
    defaultDeadlineTime,
    timezone,
    timeoutMs,
    appTitle,
    plane,
    updateServerUrl,
    updateServerUrls,
  };
}

function saveExternalConfig({
  webhookUrl,
  targetDir = '',
  fallbackDir = null,
  existingConfigPath = '',
  examplePath = null,
} = {}) {
  const cleanedUrl = String(webhookUrl ?? '').trim();
  if (!isValidWebhookUrl(cleanedUrl)) {
    throw new Error('URL Discord Webhook tidak valid. Gunakan format https://discord.com/api/webhooks/<ID>/<TOKEN>.');
  }

  const exampleConfig = examplePath && fs.existsSync(examplePath)
    ? readJsonSafe(examplePath, {})
    : {};
  const existingConfig = existingConfigPath && fs.existsSync(existingConfigPath)
    ? readJsonSafe(existingConfigPath, {})
    : {};

  const { members, memberDiscordIds, memberRoles } = parseMembersAndDiscordIds(existingConfig, exampleConfig);
  const categories = normalizeCategories(
    Array.isArray(existingConfig?.categories) && existingConfig.categories.length > 0
      ? existingConfig.categories
      : Array.isArray(exampleConfig?.categories) && exampleConfig.categories.length > 0
        ? exampleConfig.categories
        : DEFAULT_CATEGORIES
  );
  const timeoutCandidate = Number(existingConfig?.timeoutMs ?? exampleConfig?.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutCandidate) && timeoutCandidate >= 3000 && timeoutCandidate <= 30000
    ? Math.round(timeoutCandidate)
    : DEFAULT_TIMEOUT_MS;
  const defaultDeadlineTime = normalizeDeadlineTime(existingConfig?.defaultDeadlineTime)
    || normalizeDeadlineTime(exampleConfig?.defaultDeadlineTime)
    || DEFAULT_DEADLINE_TIME;
  const normalizedPlane = normalizePlaneConfig(existingConfig?.plane, exampleConfig?.plane);
  const updateServerUrls = parseUpdateServerUrls(existingConfig, exampleConfig);

  const nextConfig = {
    webhookUrl: cleanedUrl,
    ...(updateServerUrls.length > 0 ? { updateServerUrl: updateServerUrls[0] } : {}),
    ...(updateServerUrls.length > 1 ? { updateServerUrls } : {}),
    ...(typeof existingConfig?.configVersion === 'string' && existingConfig.configVersion ? { configVersion: existingConfig.configVersion } : {}),
    appTitle: (typeof existingConfig?.appTitle === 'string' && existingConfig.appTitle.trim())
      || (typeof exampleConfig?.appTitle === 'string' && exampleConfig.appTitle.trim())
      || 'D2D Multimedia',
    timezone: (typeof existingConfig?.timezone === 'string' && existingConfig.timezone.trim())
      || (typeof exampleConfig?.timezone === 'string' && exampleConfig.timezone.trim())
      || 'Asia/Jakarta',
    timeoutMs,
    defaultDeadlineTime,
    members,
    memberDiscordIds,
    memberRoles,
    categories,
    plane: {
      baseUrl: normalizedPlane.baseUrl,
      workspaceSlug: normalizedPlane.workspaceSlug,
      projectId: normalizedPlane.projectId,
      apiKey: normalizedPlane.apiKey,
      autoSync: normalizedPlane.autoSync,
    },
  };

  const candidatePaths = [];
  if (existingConfigPath && !existingConfigPath.includes('.asar')) {
    candidatePaths.push(existingConfigPath);
  }
  if (targetDir && !targetDir.includes('.asar')) {
    candidatePaths.push(path.join(targetDir, 'config.json'));
  }
  if (fallbackDir && !fallbackDir.includes('.asar')) {
    candidatePaths.push(path.join(fallbackDir, 'config.json'));
  }

  const uniquePaths = [...new Set(candidatePaths.filter(Boolean))];
  let lastError = null;
  for (const filePath of uniquePaths) {
    try {
      writeJsonAtomic(filePath, nextConfig);
      return { ok: true, configPath: filePath, config: nextConfig };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Gagal menyimpan file config.json.');
}

function savePlaneConfig({
  apiKey,
  targetDir = '',
  fallbackDir = null,
  existingConfigPath = '',
  examplePath = null,
} = {}) {
  const cleanedKey = String(apiKey ?? '').trim();
  if (!cleanedKey) {
    throw new Error('Plane API Key tidak boleh kosong.');
  }

  const exampleConfig = examplePath && fs.existsSync(examplePath)
    ? readJsonSafe(examplePath, {})
    : {};
  const existingConfig = existingConfigPath && fs.existsSync(existingConfigPath)
    ? readJsonSafe(existingConfigPath, {})
    : {};

  const { members, memberDiscordIds, memberRoles } = parseMembersAndDiscordIds(existingConfig, exampleConfig);
  const categories = normalizeCategories(
    Array.isArray(existingConfig?.categories) && existingConfig.categories.length > 0
      ? existingConfig.categories
      : Array.isArray(exampleConfig?.categories) && exampleConfig.categories.length > 0
        ? exampleConfig.categories
        : DEFAULT_CATEGORIES
  );
  const timeoutCandidate = Number(existingConfig?.timeoutMs ?? exampleConfig?.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutCandidate) && timeoutCandidate >= 3000 && timeoutCandidate <= 30000
    ? Math.round(timeoutCandidate)
    : DEFAULT_TIMEOUT_MS;
  const defaultDeadlineTime = normalizeDeadlineTime(existingConfig?.defaultDeadlineTime)
    || normalizeDeadlineTime(exampleConfig?.defaultDeadlineTime)
    || DEFAULT_DEADLINE_TIME;
  const normalizedPlane = normalizePlaneConfig(
    { ...(existingConfig?.plane || {}), apiKey: cleanedKey },
    exampleConfig?.plane
  );
  const updateServerUrls = parseUpdateServerUrls(existingConfig, exampleConfig);

  const nextConfig = {
    webhookUrl: typeof existingConfig?.webhookUrl === 'string' && existingConfig.webhookUrl.trim()
      ? existingConfig.webhookUrl.trim()
      : (typeof exampleConfig?.webhookUrl === 'string' ? exampleConfig.webhookUrl.trim() : ''),
    ...(updateServerUrls.length > 0 ? { updateServerUrl: updateServerUrls[0] } : {}),
    ...(updateServerUrls.length > 1 ? { updateServerUrls } : {}),
    ...(typeof existingConfig?.configVersion === 'string' && existingConfig.configVersion ? { configVersion: existingConfig.configVersion } : {}),
    appTitle: (typeof existingConfig?.appTitle === 'string' && existingConfig.appTitle.trim())
      || (typeof exampleConfig?.appTitle === 'string' && exampleConfig.appTitle.trim())
      || 'D2D Multimedia',
    timezone: (typeof existingConfig?.timezone === 'string' && existingConfig.timezone.trim())
      || (typeof exampleConfig?.timezone === 'string' && exampleConfig.timezone.trim())
      || 'Asia/Jakarta',
    timeoutMs,
    defaultDeadlineTime,
    members,
    memberDiscordIds,
    memberRoles,
    categories,
    plane: {
      baseUrl: normalizedPlane.baseUrl,
      workspaceSlug: normalizedPlane.workspaceSlug,
      projectId: normalizedPlane.projectId,
      apiKey: normalizedPlane.apiKey,
      autoSync: normalizedPlane.autoSync,
    },
  };

  const candidatePaths = [];
  if (existingConfigPath && !existingConfigPath.includes('.asar')) {
    candidatePaths.push(existingConfigPath);
  }
  if (targetDir && !targetDir.includes('.asar')) {
    candidatePaths.push(path.join(targetDir, 'config.json'));
  }
  if (fallbackDir && !fallbackDir.includes('.asar')) {
    candidatePaths.push(path.join(fallbackDir, 'config.json'));
  }

  const uniquePaths = [...new Set(candidatePaths.filter(Boolean))];
  let lastError = null;
  for (const filePath of uniquePaths) {
    try {
      writeJsonAtomic(filePath, nextConfig);
      return { ok: true, configPath: filePath, config: nextConfig };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Gagal menyimpan Plane API Key ke config.json.');
}

/**
 * Non-destructive merge untuk config tim terpusat dari PC Server (`GET /api/config/team`).
 * HANYA menggabungkan field tim (`members`, `memberDiscordIds`, `memberRoles`, `categories`, `configVersion`),
 * dan TIDAK PERNAH menimpa data pribadi (`webhookUrl`, `plane.apiKey`, `updateServerUrl`, `prefs`).
 */
function mergeCentralTeamConfig({
  serverConfig,
  targetDir = '',
  fallbackDir = null,
  existingConfigPath = '',
  examplePath = null,
} = {}) {
  if (!serverConfig || typeof serverConfig !== 'object') {
    throw new Error('Data config tim dari server tidak valid.');
  }

  const exampleConfig = examplePath && fs.existsSync(examplePath)
    ? readJsonSafe(examplePath, {})
    : {};
  let existingConfig = {};
  if (existingConfigPath && fs.existsSync(existingConfigPath)) {
    const parsedExisting = readJsonSafe(existingConfigPath, null);
    if (!parsedExisting || typeof parsedExisting !== 'object') {
      throw new Error(`Lewati sync config tim: format JSON pada ${existingConfigPath} tidak valid.`);
    }
    existingConfig = parsedExisting;
  }

  const parsedTeam = parseMembersAndDiscordIds(
    {
      members: serverConfig.members,
      memberDiscordIds: serverConfig.memberDiscordIds,
      memberRoles: serverConfig.memberRoles,
    },
    existingConfig
  );
  const nextCategories = Array.isArray(serverConfig.categories) && serverConfig.categories.length > 0
    ? normalizeCategories(serverConfig.categories)
    : normalizeCategories(existingConfig?.categories || exampleConfig?.categories || DEFAULT_CATEGORIES);

  const nextConfigVersion = typeof serverConfig.configVersion === 'string'
    ? serverConfig.configVersion.trim()
    : '';
  const updateServerUrls = parseUpdateServerUrls(existingConfig, exampleConfig);
  const normalizedPlane = normalizePlaneConfig(existingConfig?.plane, exampleConfig?.plane);

  const nextConfig = {
    ...existingConfig,
    webhookUrl: typeof existingConfig?.webhookUrl === 'string'
      ? existingConfig.webhookUrl
      : (typeof exampleConfig?.webhookUrl === 'string' ? exampleConfig.webhookUrl : ''),
    ...(updateServerUrls.length > 0 ? { updateServerUrl: updateServerUrls[0] } : {}),
    ...(updateServerUrls.length > 1 ? { updateServerUrls } : {}),
    ...(nextConfigVersion ? { configVersion: nextConfigVersion } : {}),
    appTitle: (typeof existingConfig?.appTitle === 'string' && existingConfig.appTitle.trim())
      || (typeof exampleConfig?.appTitle === 'string' && exampleConfig.appTitle.trim())
      || 'D2D Multimedia',
    timezone: (typeof existingConfig?.timezone === 'string' && existingConfig.timezone.trim())
      || (typeof exampleConfig?.timezone === 'string' && exampleConfig.timezone.trim())
      || 'Asia/Jakarta',
    timeoutMs: Number.isFinite(Number(existingConfig?.timeoutMs))
      ? Number(existingConfig.timeoutMs)
      : DEFAULT_TIMEOUT_MS,
    defaultDeadlineTime: normalizeDeadlineTime(existingConfig?.defaultDeadlineTime)
      || normalizeDeadlineTime(exampleConfig?.defaultDeadlineTime)
      || DEFAULT_DEADLINE_TIME,
    members: parsedTeam.members,
    memberDiscordIds: parsedTeam.memberDiscordIds,
    memberRoles: parsedTeam.memberRoles,
    categories: nextCategories,
    plane: {
      baseUrl: normalizedPlane.baseUrl,
      workspaceSlug: normalizedPlane.workspaceSlug,
      projectId: normalizedPlane.projectId,
      apiKey: normalizedPlane.apiKey,
      autoSync: normalizedPlane.autoSync,
    },
  };

  const candidatePaths = [];
  if (existingConfigPath && !existingConfigPath.includes('.asar')) {
    candidatePaths.push(existingConfigPath);
  }
  if (targetDir && !targetDir.includes('.asar')) {
    candidatePaths.push(path.join(targetDir, 'config.json'));
  }
  if (fallbackDir && !fallbackDir.includes('.asar')) {
    candidatePaths.push(path.join(fallbackDir, 'config.json'));
  }

  const uniquePaths = [...new Set(candidatePaths.filter(Boolean))];
  let lastError = null;
  for (const filePath of uniquePaths) {
    try {
      writeJsonAtomic(filePath, nextConfig);
      return { ok: true, configPath: filePath, config: nextConfig };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Gagal menyimpan sinkronisasi config tim.');
}

class LocalD2DStorage {
  constructor(baseDir = getAppDataDir()) {
    this.baseDir = baseDir;
    this.prefsPath = path.join(baseDir, 'user_prefs.json');
    this.authSessionPath = path.join(baseDir, 'auth_session.json');
    this.memberTasksPath = path.join(baseDir, 'member_tasks.json');
    this.historyPath = path.join(baseDir, 'task_history.json');
    this.attendancePath = path.join(baseDir, 'attendance.json');
    this.draftPath = path.join(baseDir, 'draft.json');
    this.sentTodayPath = path.join(baseDir, 'sent_today.json');
    this.userIdentityPath = path.join(baseDir, 'user.json');
    this.planeTasksPath = path.join(baseDir, 'tasks.json');
  }

  /** Identitas PC ini: { discord_id, plane_user_id, display_name }. Null bila belum valid. */
  getUserIdentity() {
    const raw = readJsonSafe(this.userIdentityPath, null);
    const discordId = String(raw?.discord_id ?? '').trim();
    const planeUserId = String(raw?.plane_user_id ?? '').trim().toLowerCase();
    if (!SNOWFLAKE_RE.test(discordId) || !UUID_RE.test(planeUserId)) return null;
    return { discord_id: discordId, plane_user_id: planeUserId, display_name: String(raw.display_name ?? '').trim() };
  }

  saveUserIdentity({ discordId, planeUserId, displayName = '' }) {
    const next = {
      discord_id: String(discordId ?? '').trim(),
      plane_user_id: String(planeUserId ?? '').trim().toLowerCase(),
      display_name: String(displayName ?? '').trim(),
    };
    if (!SNOWFLAKE_RE.test(next.discord_id)) throw new Error('Discord ID pada sesi login tidak valid.');
    if (!UUID_RE.test(next.plane_user_id)) throw new Error('Plane User ID harus berupa UUID.');
    writeJsonAtomic(this.userIdentityPath, next);
    return next;
  }

  /** UUID Plane untuk akun yang sedang login. Kosong bila user.json milik akun lain. */
  getPlaneUserId(discordId) {
    const identity = this.getUserIdentity();
    return identity && identity.discord_id === String(discordId ?? '').trim() ? identity.plane_user_id : '';
  }

  /** Cache task Plane per plane_issue_id, khusus pemilik yang tercatat di dalamnya. */
  getPlaneBucket(planeUserId) {
    const raw = readJsonSafe(this.planeTasksPath, null);
    return raw?.plane_user_id === planeUserId && raw?.tasks && typeof raw.tasks === 'object' ? raw.tasks : {};
  }

  savePlaneBucket(planeUserId, tasks) {
    writeJsonAtomic(this.planeTasksPath, { version: 1, plane_user_id: planeUserId, tasks });
  }

  getAuthSession() {
    const raw = readJsonSafe(this.authSessionPath, null);
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token.trim() || !raw.user?.name) {
      return null;
    }
    return {
      token: raw.token.trim(),
      user: {
        name: String(raw.user.name).trim(),
        discordId: String(raw.user.discordId || '').trim(),
        role: normalizeRole(raw.user.role || getMemberRole(raw.user.discordId || raw.user.name)),
        isLeader: ['leader', 'co-leader'].includes(normalizeRole(raw.user.role || getMemberRole(raw.user.discordId || raw.user.name))),
      },
      loggedInAt: raw.loggedInAt || null,
    };
  }

  saveAuthSession({ token, user }) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken || !user?.name) {
      throw new Error('Data sesi login tidak valid.');
    }
    const role = normalizeRole(user.role || getMemberRole(user.discordId || user.name));
    const next = {
      token: cleanToken,
      user: {
        name: String(user.name).trim(),
        discordId: String(user.discordId || '').trim(),
        role,
        isLeader: role === 'leader' || role === 'co-leader',
      },
      loggedInAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.authSessionPath, next);
    return next;
  }

  clearAuthSession() {
    try {
      if (fs.existsSync(this.authSessionPath)) fs.unlinkSync(this.authSessionPath);
    } catch {}
  }

  getPrefs() {
    const raw = readJsonSafe(this.prefsPath, {});
    return {
      member: typeof raw?.member === 'string' ? raw.member.trim() : '',
      minimizeToTray: raw?.minimizeToTray !== false,
      theme: raw?.theme === 'light' ? 'light' : 'dark',
      reminderTimes: Array.isArray(raw?.reminderTimes) && raw.reminderTimes.length > 0
        ? raw.reminderTimes
        : ['16:45', '17:30'],
    };
  }

  savePrefs(prefs) {
    const current = this.getPrefs();
    const nextTheme = prefs?.theme === 'light'
      ? 'light'
      : (prefs?.theme === 'dark' ? 'dark' : current.theme);
    const next = {
      member: prefs?.member !== undefined ? String(prefs.member ?? '').trim() : current.member,
      minimizeToTray: prefs?.minimizeToTray !== undefined ? Boolean(prefs.minimizeToTray) : current.minimizeToTray,
      theme: nextTheme,
      reminderTimes: Array.isArray(prefs?.reminderTimes) && prefs.reminderTimes.length > 0
        ? prefs.reminderTimes
        : current.reminderTimes,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.prefsPath, next);
    return next;
  }

  #readHistoryStore() {
    const raw = readJsonSafe(this.historyPath, null);
    if (!raw || typeof raw !== 'object' || typeof raw.dates !== 'object') {
      return { version: 1, dates: {} };
    }
    return { version: 1, dates: raw.dates || {} };
  }

  archiveMemberSnapshot(dateKey, member, tasks, { categories = DEFAULT_CATEGORIES, defaultDeadlineTime = DEFAULT_DEADLINE_TIME } = {}) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))) return;
    const normalized = normalizeTaskList(tasks, { today: dateKey, categories, defaultDeadlineTime });
    const history = this.#readHistoryStore();
    if (!history.dates[dateKey] || typeof history.dates[dateKey] !== 'object') {
      history.dates[dateKey] = {};
    }
    history.dates[dateKey][safeMember] = {
      date: dateKey,
      member: safeMember,
      tasks: normalized,
      updatedAt: new Date().toISOString(),
    };
    const dateKeys = Object.keys(history.dates).sort();
    while (dateKeys.length > 35) {
      const oldest = dateKeys.shift();
      delete history.dates[oldest];
    }
    writeJsonAtomic(this.historyPath, history);
  }

  getHistoryDates(member = null) {
    const history = this.#readHistoryStore();
    const dates = Object.keys(history.dates).sort().reverse();
    if (!member) return dates;
    return dates.filter((d) => history.dates[d]?.[member]);
  }

  getHistoryForDate(dateKey, member = null) {
    const history = this.#readHistoryStore();
    const dayBucket = history.dates[dateKey] || {};
    if (member) {
      return dayBucket[member] || { date: dateKey, member, tasks: [], updatedAt: null };
    }
    return dayBucket;
  }

  getAttendance(dateKey, member = null) {
    const raw = readJsonSafe(this.attendancePath, { dates: {} });
    const dayBucket = raw?.dates?.[dateKey] || {};
    if (member) {
      return normalizeAttendanceStatus(dayBucket[member]?.status || dayBucket[member] || 'Masuk');
    }
    return dayBucket;
  }

  saveAttendance(dateKey, member, status) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey ?? ''))) return 'Masuk';
    const normalized = normalizeAttendanceStatus(status);
    const raw = readJsonSafe(this.attendancePath, { dates: {} });
    const dates = raw && typeof raw.dates === 'object' ? { ...raw.dates } : {};
    if (!dates[dateKey] || typeof dates[dateKey] !== 'object') dates[dateKey] = {};
    dates[dateKey][safeMember] = { status: normalized, updatedAt: new Date().toISOString() };
    const keys = Object.keys(dates).sort();
    while (keys.length > 35) {
      delete dates[keys.shift()];
    }
    writeJsonAtomic(this.attendancePath, { dates });
    return normalized;
  }

  #readMemberTasksStore() {
    const raw = readJsonSafe(this.memberTasksPath, null);
    if (!raw || typeof raw !== 'object' || typeof raw.members !== 'object') {
      return { version: 2, members: {} };
    }
    return {
      version: 2,
      members: raw.members || {},
    };
  }

  #migrateLegacyForMember(member, today, options = {}) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember) return null;

    // Coba migrasi dari draft.json lama atau sent_today.json lama jika cocok member
    const rawDraft = readJsonSafe(this.draftPath, null);
    if (rawDraft && typeof rawDraft === 'object' && String(rawDraft.member ?? '').trim() === safeMember) {
      const migratedTasks = migrateLegacyRecordToTasks(rawDraft, { ...options, today: rawDraft.date || today });
      if (migratedTasks.length > 0) {
        return {
          date: rawDraft.date || today,
          tasks: migratedTasks,
          updatedAt: rawDraft.updatedAt || null,
        };
      }
    }

    const rawSent = readJsonSafe(this.sentTodayPath, null);
    const sentEntry = this.#entriesByMember(rawSent?.entries)[safeMember];
    if (sentEntry && typeof sentEntry === 'object') {
      const migratedTasks = migrateLegacyRecordToTasks(sentEntry, { ...options, today: sentEntry.date || rawSent.date || today });
      if (migratedTasks.length > 0) {
        return {
          date: sentEntry.date || rawSent.date || today,
          tasks: migratedTasks,
          updatedAt: sentEntry.updatedAt || null,
        };
      }
    }

    return null;
  }

  /**
   * Memuat daftar task aktif untuk member pada `today`.
   * Menjalankan Auto-Backlog otomatis bila tanggal berganti:
   * - Task `Done` dari hari sebelumnya otomatis di-hide.
   * - Task `On Progress` / `Blocker` otomatis dibawa ke hari ini dengan `is_backlog: true`.
   */
  getMemberWorkspace(member, today, { categories = DEFAULT_CATEGORIES, defaultDeadlineTime = DEFAULT_DEADLINE_TIME } = {}) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember) {
      return { date: today, tasks: [], updatedAt: null, rolledOver: false, carriedCount: 0 };
    }

    const opts = { today, categories, defaultDeadlineTime };
    const store = this.#readMemberTasksStore();
    let entry = store.members[safeMember];
    let mutated = false;

    if (!entry || typeof entry !== 'object') {
      const migrated = this.#migrateLegacyForMember(safeMember, today, opts);
      if (migrated) {
        entry = migrated;
        mutated = true;
      } else {
        entry = { date: today, tasks: [], updatedAt: null };
      }
    }

    const lastDate = typeof entry.date === 'string' ? entry.date : today;
    const rawTasks = Array.isArray(entry.tasks)
      ? entry.tasks
      : migrateLegacyRecordToTasks(entry, { ...opts, today: lastDate });

    const rolledOver = Boolean(lastDate && today && lastDate < today);
    const nextTasks = rolloverTasksForDate(rawTasks, lastDate, today, opts);
    const carriedCount = rolledOver ? nextTasks.filter((t) => t.is_backlog).length : 0;

    if (rolledOver && lastDate && rawTasks.length > 0) {
      this.archiveMemberSnapshot(lastDate, safeMember, rawTasks, opts);
    }

    if (rolledOver || mutated || lastDate !== today) {
      const updatedAt = rolledOver ? new Date().toISOString() : (entry.updatedAt || null);
      store.members[safeMember] = {
        date: today,
        tasks: nextTasks,
        updatedAt,
      };
      writeJsonAtomic(this.memberTasksPath, store);
      return {
        date: today,
        tasks: nextTasks,
        updatedAt,
        rolledOver,
        carriedCount,
      };
    }

    return {
      date: today,
      tasks: nextTasks,
      updatedAt: entry.updatedAt || null,
      rolledOver: false,
      carriedCount: 0,
    };
  }

  saveMemberTasks(member, today, tasks, { categories = DEFAULT_CATEGORIES, defaultDeadlineTime = DEFAULT_DEADLINE_TIME } = {}) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember) throw new Error('Nama member wajib diisi.');
    const normalized = normalizeTaskList(tasks, { today, categories, defaultDeadlineTime });
    const store = this.#readMemberTasksStore();
    const updatedAt = new Date().toISOString();
    store.members[safeMember] = {
      date: today,
      tasks: normalized,
      updatedAt,
    };
    writeJsonAtomic(this.memberTasksPath, store);
    this.archiveMemberSnapshot(today, safeMember, normalized, { categories, defaultDeadlineTime });
    return {
      date: today,
      member: safeMember,
      tasks: normalized,
      updatedAt,
    };
  }

  /** Kunci di disk: `${discord_id}:${tanggal}` (data lama: nama member). Dibaca per nama member. */
  #entriesByMember(entries) {
    const byMember = {};
    for (const [key, entry] of Object.entries(entries && typeof entries === 'object' ? entries : {})) {
      byMember[entry?.member || key] = entry;
    }
    return byMember;
  }

  getSentToday(dateKey) {
    const raw = readJsonSafe(this.sentTodayPath, null);
    if (!raw || typeof raw !== 'object') {
      return { date: dateKey, entries: {} };
    }
    if (raw.date !== dateKey) {
      return { date: dateKey, entries: {} };
    }
    return { date: dateKey, entries: this.#entriesByMember(raw.entries) };
  }

  getSentEntry(dateKey, member) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember) return null;
    const state = this.getSentToday(dateKey);
    return state.entries[safeMember] || null;
  }

  saveSentEntry(dateKey, member, entry, { categories = DEFAULT_CATEGORIES, defaultDeadlineTime = DEFAULT_DEADLINE_TIME } = {}) {
    const safeMember = String(member ?? '').trim();
    if (!safeMember) throw new Error('Nama member wajib diisi.');
    const state = this.getSentToday(dateKey);
    const normalizedTasks = Array.isArray(entry.tasks)
      ? normalizeTaskList(entry.tasks, { today: dateKey, categories, defaultDeadlineTime })
      : migrateLegacyRecordToTasks(entry, { today: dateKey, categories, defaultDeadlineTime });

    const nextEntry = {
      messageId: String(entry.messageId),
      date: dateKey,
      member: safeMember,
      discordUserId: typeof entry.discordUserId === 'string' && SNOWFLAKE_RE.test(entry.discordUserId.trim())
        ? entry.discordUserId.trim()
        : null,
      tasks: normalizedTasks,
      sentAt: entry.sentAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      revisionCount: Number.isInteger(entry.revisionCount) ? entry.revisionCount : 0,
    };
    const entries = {};
    for (const [name, item] of Object.entries({ ...state.entries, [safeMember]: nextEntry })) {
      entries[item?.discordUserId ? `${item.discordUserId}:${dateKey}` : name] = item;
    }
    const nextState = { date: dateKey, entries };
    writeJsonAtomic(this.sentTodayPath, nextState);
    return nextEntry;
  }
}

module.exports = {
  DEFAULT_MEMBERS,
  DEFAULT_MEMBER_DISCORD_IDS,
  DEFAULT_MEMBER_ROLES,
  DEFAULT_TIMEOUT_MS,
  LocalD2DStorage,
  formatReadableDate,
  getAppDataDir,
  getLocalDateKey,
  isValidWebhookUrl,
  loadExternalConfig,
  mergeCentralTeamConfig,
  saveExternalConfig,
  savePlaneConfig,
};
