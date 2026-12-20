// Standalone HTTP LAN OTA Update Server + Team Sync & RBAC API Hub khusus untuk D2D Multimedia (d2d-client).
// Berjalan independen tanpa perlu Bot Altair menyala, dan TIDAK menyentuh Altair Launcher.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { TeamSyncStore, getLocalDateKey } = require('./teamSyncStore.cjs');
const { AuthStore } = require('./authStore.cjs');
const { getPlaneUserId } = require('./planeMembers.cjs');
const { countTasksByStatus, diffCalendarDays, getDeadlineUrgency, getParentCategory } = require('../src/taskModel.js');

const DEFAULT_PORT = 3847;
const DEFAULT_HOST = '::';
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html', '.css', '.json', '.svg', '.png']);
const EXCLUDED_SRC_FILES = new Set(['main.js', 'otaUpdater.cjs']);
const BLOCKED_BASENAMES = new Set(['config.json', '.env']);

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function getLocalNetworkUrls(port = DEFAULT_PORT) {
  const urls = [];
  const hostname = os.hostname();
  if (hostname) {
    urls.push(`http://${hostname}:${port}`);
  }
  const interfaces = os.networkInterfaces();
  const seenIps = new Set();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.internal || entry.family !== 'IPv4') continue;
      if (entry.address.startsWith('169.254.')) continue;
      if (seenIps.has(entry.address)) continue;
      seenIps.add(entry.address);
      urls.push(`http://${entry.address}:${port}`);
    }
  }
  return urls;
}

function readPackageVersion(clientRootDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(clientRootDir, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function collectSafeFilesFromDir(baseDir, relPrefix, outList) {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    const name = entry.name;
    if (!name || name.startsWith('.') || BLOCKED_BASENAMES.has(name.toLowerCase())) continue;
    const fullPath = path.join(baseDir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;

    if (entry.isDirectory()) {
      collectSafeFilesFromDir(fullPath, relPath, outList);
      continue;
    }
    if (!entry.isFile()) continue;
    if (relPrefix === 'src' && EXCLUDED_SRC_FILES.has(name)) continue;

    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) continue;

    const buffer = fs.readFileSync(fullPath);
    const stat = fs.statSync(fullPath);
    outList.push({
      path: relPath,
      sha256: sha256Buffer(buffer),
      size: buffer.length,
      mtimeMs: Math.round(stat.mtimeMs),
      buffer,
    });
  }
}

function buildD2DBundleSnapshot(clientRootDir = path.resolve(__dirname, '..')) {
  const srcDir = path.join(clientRootDir, 'src');
  const collected = [];
  collectSafeFilesFromDir(srcDir, 'src', collected);

  const exampleConfigPath = path.join(clientRootDir, 'config.example.json');
  if (fs.existsSync(exampleConfigPath)) {
    const buffer = fs.readFileSync(exampleConfigPath);
    const stat = fs.statSync(exampleConfigPath);
    collected.push({
      path: 'config.example.json',
      sha256: sha256Buffer(buffer),
      size: buffer.length,
      mtimeMs: Math.round(stat.mtimeMs),
      buffer,
    });
  }

  collected.sort((a, b) => a.path.localeCompare(b.path));

  const hashInput = collected.map((item) => `${item.path}:${item.sha256}`).join('\n');
  const bundleHash = sha256Buffer(Buffer.from(hashInput, 'utf8'));
  const latestMtimeMs = collected.reduce((max, item) => Math.max(max, item.mtimeMs), 0);
  const totalBytes = collected.reduce((sum, item) => sum + item.size, 0);
  const appVersion = readPackageVersion(clientRootDir);

  return {
    schemaVersion: 1,
    app: 'd2d-multimedia',
    appVersion,
    bundleHash,
    shortHash: bundleHash.slice(0, 8),
    fileCount: collected.length,
    totalBytes,
    updatedAt: latestMtimeMs ? new Date(latestMtimeMs).toISOString() : new Date().toISOString(),
    files: collected,
  };
}

function buildManifestPayload(snapshot) {
  return {
    schemaVersion: snapshot.schemaVersion,
    app: snapshot.app,
    appVersion: snapshot.appVersion,
    bundleHash: snapshot.bundleHash,
    shortHash: snapshot.shortHash,
    fileCount: snapshot.fileCount,
    totalBytes: snapshot.totalBytes,
    updatedAt: snapshot.updatedAt,
    files: snapshot.files.map((item) => ({
      path: item.path,
      sha256: item.sha256,
      size: item.size,
    })),
  };
}

function buildBundlePayload(snapshot) {
  return {
    ...buildManifestPayload(snapshot),
    files: snapshot.files.map((item) => ({
      path: item.path,
      sha256: item.sha256,
      size: item.size,
      encoding: 'base64',
      content: item.buffer.toString('base64'),
    })),
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Payload terlalu besar.');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Format JSON body tidak valid.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function formatDateId(dateKey, timeZone = 'Asia/Jakarta') {
  try {
    const [y, m, d] = String(dateKey).split('-').map(Number);
    return new Intl.DateTimeFormat('id-ID', {
      timeZone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(new Date(Date.UTC(y, m - 1, d, 12)));
  } catch {
    return dateKey;
  }
}

function getWeekBounds(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  const dayOfWeek = dt.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(dt.getTime() + diffToMonday * 86400000);
  const saturday = new Date(monday.getTime() + 5 * 86400000);
  return {
    startDate: monday.toISOString().slice(0, 10),
    endDate: saturday.toISOString().slice(0, 10),
  };
}

function buildDailyRecapText(teamStore, dateKey) {
  const state = teamStore.getTeamState(dateKey);
  const cfg = teamStore.getCentralTeamConfig();
  const dividerHeavy = '='.repeat(72);
  const dividerLight = '-'.repeat(72);
  const dividerMember = '  ' + '- '.repeat(34).trim();

  const absent = state.members.filter((m) => m.attendance !== 'Masuk');
  const active = state.members.filter((m) => m.attendance === 'Masuk');
  const reported = active.filter((m) => m.submitted || m.tasks.length > 0);
  const missing = active.filter((m) => !m.submitted && m.tasks.length === 0);

  const totals = reported.reduce((acc, m) => {
    const c = m.counts || {};
    acc.done += c.done || 0;
    acc.onProgress += c.onProgress || 0;
    acc.plan += c.plan || 0;
    acc.blocker += c.blocker || 0;
    acc.total += (m.tasks || []).length;
    return acc;
  }, { done: 0, onProgress: 0, plan: 0, blocker: 0, total: 0 });

  const lines = [
    dividerHeavy,
    '',
    `  LAPORAN D2D DIVISI MULTIMEDIA`,
    `  Tanggal  : ${formatDateId(state.date, cfg.timezone)}`,
    '',
    dividerHeavy,
    '',
    '',
    'RINGKASAN EKSEKUTIF',
    dividerLight,
    '',
    `  - Kehadiran  : ${active.length} / ${state.totalMembers} Masuk${absent.length ? ` (${absent.map((a) => `${a.name}: ${a.attendance}`).join(', ')})` : ''}`,
    `  - Pelaporan  : ${reported.length} / ${active.length} member aktif sudah melaporkan progres`,
    `  - Total Task : ${totals.total} task (${totals.done} Done  |  ${totals.onProgress} On Progress${totals.plan ? `  |  ${totals.plan} Plan` : ''}  |  ${totals.blocker} Blocker)`,
    '',
    '',
    'RINCIAN PER MEMBER',
    dividerLight,
    '',
  ];

  const statusOrder = [
    { key: 'Blocker', heading: '[BLOCKER]' },
    { key: 'On Progress', heading: '[ON PROGRESS]' },
    { key: 'Plan', heading: '[PLAN]' },
    { key: 'Done', heading: '[DONE]' },
  ];

  if (reported.length === 0) {
    lines.push('  - Belum ada data laporan masuk pada tanggal ini.');
  } else {
    reported.forEach((member, idx) => {
      const c = member.counts || {};
      const statusSummary = `${c.done || 0} Done  |  ${c.onProgress || 0} On Progress${c.plan ? `  |  ${c.plan} Plan` : ''}  |  ${c.blocker || 0} Blocker`;
      lines.push(`  ${idx + 1}. ${member.name.toUpperCase()}`);
      lines.push(`     Ringkasan : ${statusSummary}`);
      lines.push('');

      if (!Array.isArray(member.tasks) || member.tasks.length === 0) {
        lines.push('     - Tidak ada task.');
      } else {
        let printedGroups = 0;
        for (const group of statusOrder) {
          const groupTasks = member.tasks.filter((t) => t.status === group.key);
          if (groupTasks.length === 0) continue;
          if (printedGroups > 0) lines.push('');
          printedGroups += 1;
          lines.push(`     ${group.heading}`);
          groupTasks.forEach((task, tIdx) => {
            lines.push(`       - ${task.title}`);
            lines.push(`         Kategori : ${task.category}`);
            if (task.deadline) {
              const dlText = `${task.deadline}${task.deadline_time ? ` ${task.deadline_time}` : ''}`;
              lines.push(`         Deadline : ${dlText}`);
            }
            if (task.delegated_by?.name) {
              lines.push(`         Delegasi : ${task.delegated_by.name}`);
            }
            if (task.notes) {
              lines.push(`         Catatan  : ${task.notes}`);
            }
            if (tIdx < groupTasks.length - 1) lines.push('');
          });
        }
      }

      if (idx < reported.length - 1) {
        lines.push('', dividerMember, '');
      }
    });
  }

  if (absent.length > 0) {
    lines.push('', '', 'STATUS KEHADIRAN (IZIN / CUTI / SAKIT / LIBUR)', dividerLight, '');
    for (const m of absent) {
      lines.push(`  - ${m.name}: ${m.attendance}`);
    }
  }

  lines.push('', '', 'DAFTAR MEMBER BELUM MELAPOR', dividerLight, '');
  if (missing.length > 0) {
    for (const m of missing) lines.push(`  - ${m.name}`);
  } else {
    lines.push('  - Tidak ada (seluruh member masuk telah melapor).');
  }

  lines.push(
    '',
    '',
    dividerHeavy,
    `  D2D Multimedia Recap  |  Tanggal: ${state.date}`,
    dividerHeavy
  );

  return {
    mode: 'daily',
    dateKey: state.date,
    submittedCount: reported.length,
    expectedCount: active.length,
    absentMembers: absent.map((m) => ({ name: m.name, attendance: m.attendance })),
    missingMembers: missing.map((m) => m.name),
    content: `${lines.join('\r\n')}\r\n`,
  };
}

function buildWeeklyRecapText(teamStore, dateKey) {
  const { startDate, endDate } = getWeekBounds(dateKey);
  const { cfg, dates, byDate } = teamStore.getDatesRange(startDate, endDate);
  const dividerHeavy = '='.repeat(72);
  const dividerLight = '-'.repeat(72);

  const memberDone = new Map();
  const memberAttendance = new Map();
  const categoryCounts = new Map();
  const seenDoneKeys = new Set();
  const seenCategoryTaskIds = new Set();
  const staleBlockers = new Map();

  for (const m of cfg.roster) {
    memberDone.set(m.name, 0);
    memberAttendance.set(m.name, { Masuk: 0, Izin: 0, Cuti: 0, Sakit: 0, Libur: 0 });
  }

  for (const d of dates) {
    const dayBucket = byDate[d] || {};
    for (const m of cfg.roster) {
      const entry = dayBucket[m.name];
      const att = entry?.attendance || 'Masuk';
      const attMap = memberAttendance.get(m.name);
      if (attMap) attMap[att] = (attMap[att] || 0) + 1;

      for (const task of Array.isArray(entry?.tasks) ? entry.tasks : []) {
        const uniqId = `${m.name}::${task.task_id}`;
        if (!seenCategoryTaskIds.has(uniqId)) {
          seenCategoryTaskIds.add(uniqId);
          const parent = task.parent_category || getParentCategory(task.category, cfg.categories);
          const label = parent === task.category ? task.category : `${parent} > ${task.category}`;
          categoryCounts.set(label, (categoryCounts.get(label) || 0) + 1);
        }
        if (task.status === 'Done' && !seenDoneKeys.has(uniqId)) {
          seenDoneKeys.add(uniqId);
          memberDone.set(m.name, (memberDone.get(m.name) || 0) + 1);
        }
        if (task.status === 'Blocker') {
          const since = task.blocker_since || task.origin_date || d;
          const daysStuck = diffCalendarDays(since, dateKey);
          if (daysStuck !== null && daysStuck > 2) {
            staleBlockers.set(uniqId, {
              member: m.name,
              title: task.title,
              category: task.category,
              notes: task.notes || '',
              since,
              daysStuck,
            });
          }
        } else if (staleBlockers.has(uniqId)) {
          staleBlockers.delete(uniqId);
        }
      }
    }
  }

  const totalCategorized = [...categoryCounts.values()].reduce((s, n) => s + n, 0);
  const sortedCategories = [...categoryCounts.entries()].sort((a, b) => b[1] - a[1]);
  const blockerList = [...staleBlockers.values()].sort((a, b) => b.daysStuck - a.daysStuck);

  const lines = [
    dividerHeavy,
    '',
    '  REKAP MINGGUAN D2D DIVISI MULTIMEDIA',
    `  Periode  : ${startDate} s/d ${endDate} (${dates.length} hari tercatat)`,
    '',
    dividerHeavy,
    '',
    '',
    '1. TOTAL TASK SELESAI (DONE) & KEHADIRAN PER MEMBER',
    dividerLight,
    '',
  ];

  const maxNameLen = Math.max(10, ...cfg.roster.map((m) => String(m.name || '').length));
  for (const m of cfg.roster) {
    const done = memberDone.get(m.name) || 0;
    const att = memberAttendance.get(m.name) || {};
    const attNotes = ['Izin', 'Cuti', 'Sakit', 'Libur']
      .filter((k) => (att[k] || 0) > 0)
      .map((k) => `${k}: ${att[k]}h`);
    const attSuffix = attNotes.length > 0
      ? `Ketidakhadiran: ${attNotes.join(', ')}`
      : `Masuk: ${att.Masuk || 0} hari tercatat`;
    const paddedName = String(m.name || '').padEnd(maxNameLen);
    lines.push(`  - ${paddedName} : ${String(done).padStart(2)} task selesai  |  ${attSuffix}`);
  }

  lines.push('', '', '2. PROPORSI BEBAN KERJA PER KATEGORI', dividerLight, '');
  if (sortedCategories.length === 0) {
    lines.push('  - Belum ada data task tercatat pada rentang minggu ini.');
  } else {
    for (const [label, count] of sortedCategories) {
      const pct = totalCategorized > 0 ? Math.round((count / totalCategorized) * 100) : 0;
      lines.push(`  - ${label}`);
      lines.push(`    Jumlah   : ${count} task (${pct}%)`);
      lines.push('');
    }
    if (lines[lines.length - 1] === '') lines.pop();
  }

  lines.push('', '', '3. BLOCKER MENGENDAP (> 2 HARI)', dividerLight, '');
  if (blockerList.length === 0) {
    lines.push('  - Tidak ada blocker yang mengendap lebih dari 2 hari.');
  } else {
    blockerList.forEach((b, bIdx) => {
      lines.push(`  - ${b.member}  |  ${b.title}`);
      lines.push(`    Kategori : ${b.category}`);
      lines.push(`    Durasi   : Mengendap ${b.daysStuck} hari (sejak ${b.since})`);
      if (b.notes) {
        lines.push(`    Catatan  : ${b.notes}`);
      }
      if (bIdx < blockerList.length - 1) lines.push('');
    });
  }

  lines.push(
    '',
    '',
    dividerHeavy,
    `  D2D Multimedia Weekly Recap  |  ${startDate} s/d ${endDate}`,
    dividerHeavy
  );

  return {
    mode: 'weekly',
    startDate,
    endDate,
    daysCovered: dates.length,
    staleBlockerCount: blockerList.length,
    content: `${lines.join('\r\n')}\r\n`,
  };
}

function renderStatusHtml(snapshot, teamConfig, port) {
  const urls = getLocalNetworkUrls(port);
  const urlList = urls.map((u) => `<li><code>${u}</code></li>`).join('');
  const fileRows = snapshot.files
    .map((f) => `<tr><td><code>${f.path}</code></td><td>${(f.size / 1024).toFixed(1)} KB</td><td><code>${f.sha256.slice(0, 12)}</code></td></tr>`)
    .join('');

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <title>D2D Multimedia LAN Hub & OTA Server</title>
  <style>
    body { font-family: Segoe UI, system-ui, sans-serif; background: #0d1117; color: #edf2f7; margin: 32px; line-height: 1.5; }
    .card { background: #151b23; border: 1px solid #253041; border-radius: 12px; padding: 20px; max-width: 820px; }
    code { background: #090d13; padding: 2px 6px; border-radius: 6px; color: #58a6ff; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #253041; }
    .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; background: rgba(63, 185, 80, 0.14); color: #3fb950; border: 1px solid rgba(63, 185, 80, 0.4); font-size: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">ONLINE — D2D MULTIMEDIA HUB + OTA</span>
    <h2 style="margin:10px 0 4px;">D2D Multimedia LAN Server</h2>
    <p style="margin:0 0 14px;color:#98aab9;">Versi <code>${snapshot.appVersion}</code> &bull; Bundle <code>#${snapshot.shortHash}</code> &bull; Config <code>#${teamConfig.configVersion}</code> &bull; ${(snapshot.totalBytes / 1024).toFixed(1)} KB (${snapshot.fileCount} file)</p>
    <p style="margin:0 0 6px;"><strong>Alamat LAN untuk PC member:</strong></p>
    <ul style="margin-top:4px;">${urlList}</ul>
    <table>
      <thead><tr><th>File OTA D2D</th><th>Ukuran</th><th>SHA-256</th></tr></thead>
      <tbody>${fileRows}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function extractBearerToken(req) {
  const header = String(req?.headers?.authorization || '').trim();
  if (!header.toLowerCase().startsWith('bearer ')) return '';
  return header.slice(7).trim();
}

function computeServerCodeHash(serverDir = __dirname) {
  const hash = crypto.createHash('sha256');
  try {
    const files = fs.readdirSync(serverDir)
      .filter((f) => f.endsWith('.cjs') || f.endsWith('.js'))
      .sort();
    for (const f of files) {
      hash.update(f);
      hash.update(fs.readFileSync(path.join(serverDir, f)));
    }
  } catch {
    /* ignore */
  }
  return hash.digest('hex').slice(0, 12);
}

const SERVER_CODE_HASH = computeServerCodeHash(__dirname);

function createUpdateServer({
  clientRootDir = path.resolve(__dirname, '..'),
  dataDir = path.resolve(__dirname, '..', '..', 'data'),
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  logger = console,
  otpDeliveryMode = 'auto',
  otpDeliveryWaitMs = 4500,
  fetchImpl = null,
  planeMembersPath = undefined,
} = {}) {
  const teamStore = new TeamSyncStore({ clientRootDir, dataDir, planeMembersPath });
  // Tiap sesi hanya menerima UUID Plane miliknya sendiri, tidak pernah mapping seluruh tim.
  const withPlaneIdentity = (user) => ({ ...user, planeUserId: getPlaneUserId(user.discordId, planeMembersPath) });
  const authStore = new AuthStore({ dataDir, otpDeliveryMode, otpDeliveryWaitMs, fetchImpl });
  let dmCleanupTimer = null;
  let dmCleanupInFlight = false;

  const resolveAuthenticatedActor = (req) => {
    const token = extractBearerToken(req);
    if (!token) return null;
    return authStore.validateToken(token, (discordId) => teamStore.resolveTargetMember(discordId));
  };

  const server = http.createServer(async (req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid URL' });
      return;
    }

    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // --- OTA & Health Routes ---
      if (method === 'GET' || method === 'HEAD') {
        const snapshot = buildD2DBundleSnapshot(clientRootDir);
        const activePort = server.address()?.port || port;

        if (pathname === '/health' || pathname === '/d2d-update/health') {
          const teamConfig = teamStore.getCentralTeamConfig();
          sendJson(res, 200, {
            ok: true,
            app: snapshot.app,
            appVersion: snapshot.appVersion,
            bundleHash: snapshot.bundleHash,
            shortHash: snapshot.shortHash,
            serverCodeHash: SERVER_CODE_HASH,
            authEnabled: true,
            configVersion: teamConfig.configVersion,
            fileCount: snapshot.fileCount,
            totalBytes: snapshot.totalBytes,
            updatedAt: snapshot.updatedAt,
            hostname: os.hostname(),
            urls: getLocalNetworkUrls(activePort),
          });
          return;
        }

        if (pathname === '/d2d-update/manifest.json') {
          sendJson(res, 200, buildManifestPayload(snapshot));
          return;
        }

        if (pathname === '/d2d-update/bundle.json') {
          const remote = req.socket?.remoteAddress || 'unknown';
          logger?.info?.(`[D2D-OTA] Mengirim bundle #${snapshot.shortHash} (${(snapshot.totalBytes / 1024).toFixed(1)} KB) ke ${remote}`);
          sendJson(res, 200, buildBundlePayload(snapshot));
          return;
        }

        if (pathname === '/' || pathname === '/d2d-update' || pathname === '/d2d-update/') {
          const teamConfig = teamStore.getCentralTeamConfig();
          const html = renderStatusHtml(snapshot, teamConfig, activePort);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(html, 'utf8'),
          });
          res.end(method === 'HEAD' ? undefined : html);
          return;
        }

        // --- Phase 1 & 2: Central Team Config, Team State & History ---
        if (pathname === '/api/config/team') {
          sendJson(res, 200, { ok: true, ...teamStore.getCentralTeamConfig() });
          return;
        }

        if (pathname === '/api/team/state') {
          const date = urlObj.searchParams.get('date') || undefined;
          sendJson(res, 200, teamStore.getTeamState(date));
          return;
        }

        if (pathname === '/api/team/history') {
          const member = urlObj.searchParams.get('member') || null;
          const dateKey = urlObj.searchParams.get('date') || null;
          const days = Number(urlObj.searchParams.get('days') || 14);
          sendJson(res, 200, teamStore.getHistory({ member, dateKey, days }));
          return;
        }

        if (pathname === '/api/auth/me') {
          const user = resolveAuthenticatedActor(req);
          if (!user) {
            sendJson(res, 401, { ok: false, authenticated: false, error: 'Sesi login tidak valid atau telah keluar. Silakan login via Discord.' });
            return;
          }
          sendJson(res, 200, { ok: true, authenticated: true, user: withPlaneIdentity(user) });
          return;
        }

        if (pathname === '/api/recap/preview') {
          const actor = resolveAuthenticatedActor(req);
          if (!actor) {
            sendJson(res, 401, { ok: false, error: 'Login via Discord diperlukan untuk mengakses Rekap D2D.' });
            return;
          }
          if (!actor.isLeader) {
            sendJson(res, 403, { ok: false, error: 'Akses ditolak: menu Rekap D2D khusus untuk Leader dan Co-Leader.' });
            return;
          }
          const mode = urlObj.searchParams.get('mode') === 'weekly' ? 'weekly' : 'daily';
          const dateKey = urlObj.searchParams.get('date') || getLocalDateKey(new Date(), teamStore.timeZone);
          const preview = mode === 'weekly'
            ? buildWeeklyRecapText(teamStore, dateKey)
            : buildDailyRecapText(teamStore, dateKey);
          sendJson(res, 200, { ok: true, ...preview });
          return;
        }
      }

      // --- Auth & Mutating Team API Routes (Strict Bearer Token Auth + Server-Side RBAC) ---
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        const body = await readJsonBody(req);

        if (pathname === '/api/auth/request-otp' && method === 'POST') {
          const rawId = String(body.discordId ?? body.userId ?? '').replace(/\D+/g, '').trim();
          if (!/^\d{17,20}$/.test(rawId)) {
            sendJson(res, 400, { ok: false, error: 'Masukkan Discord User ID yang valid (17–20 digit angka).' });
            return;
          }
          const teamCfg = teamStore.getCentralTeamConfig();
          const target = teamCfg.roster.find((m) => m.discordId === rawId) || null;
          if (!target) {
            sendJson(res, 404, { ok: false, error: 'Discord User ID tidak terdaftar sebagai anggota Divisi Multimedia.' });
            return;
          }
          const result = await authStore.requestOtp({
            memberObj: target,
            deviceName: body.deviceName || 'PC Member',
          });
          logger?.info?.(`[D2D-AUTH] Kode OTP login dikirim via DM Discord ke ${target.name} (${target.discordId} · ${body.deviceName || 'PC'})`);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/auth/verify-otp' && method === 'POST') {
          const result = authStore.verifyOtp({
            challengeId: body.challengeId,
            code: body.code,
            deviceName: body.deviceName || '',
          });
          logger?.info?.(`[D2D-AUTH] Login terverifikasi: ${result.user.name} (${result.user.role})`);
          sendJson(res, 200, { ...result, user: withPlaneIdentity(result.user) });
          return;
        }

        if (pathname === '/api/auth/logout' && method === 'POST') {
          const token = extractBearerToken(req) || String(body.token || '').trim();
          authStore.revokeToken(token);
          sendJson(res, 200, { ok: true, loggedOut: true });
          return;
        }

        // Semua route mutasi wajib membawa Authorization: Bearer <token> yang sah!
        const actor = resolveAuthenticatedActor(req);
        if (!actor) {
          sendJson(res, 401, { ok: false, unauthorized: true, error: 'Sesi login Discord tidak valid atau belum login. Silakan verifikasi login terlebih dahulu.' });
          return;
        }

        if (pathname === '/api/team/tasks' && (method === 'PUT' || method === 'POST')) {
          const result = teamStore.saveMemberTasks({
            actor,
            targetMember: body.targetMember || body.member,
            dateKey: body.date || body.dateKey,
            tasks: body.tasks,
            submitted: body.submitted,
            messageId: body.messageId,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/team/task' && method === 'PATCH') {
          const result = teamStore.updateSingleTask({
            actor,
            targetMember: body.targetMember || body.member,
            dateKey: body.date || body.dateKey,
            taskId: body.taskId || body.task_id,
            patch: body.patch,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/team/task' && method === 'DELETE') {
          const result = teamStore.deleteSingleTask({
            actor,
            targetMember: body.targetMember || body.member,
            dateKey: body.date || body.dateKey,
            taskId: body.taskId || body.task_id,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/team/delegate' && method === 'POST') {
          const result = teamStore.delegateTask({
            actor,
            fromMember: body.fromMember || null,
            targetMember: body.targetMember || body.toMember,
            dateKey: body.date || body.dateKey,
            taskId: body.taskId || body.task_id || null,
            task: body.task || null,
          });
          logger?.info?.(`[D2D-HUB] ${actor?.name} mendelegasikan task "${result.task.title}" ke ${result.targetMember}`);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/team/attendance' && (method === 'PUT' || method === 'POST')) {
          const result = teamStore.setAttendance({
            actor,
            targetMember: body.targetMember || body.member,
            dateKey: body.date || body.dateKey,
            status: body.status || body.attendance,
          });
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/recap/send-now' && method === 'POST') {
          const mode = body.mode === 'weekly' ? 'weekly' : 'daily';
          const dateKey = body.date || body.dateKey || getLocalDateKey(new Date(), teamStore.timeZone);
          const trigger = teamStore.queueRecapTrigger({ actor, mode, dateKey });
          const preview = mode === 'weekly'
            ? buildWeeklyRecapText(teamStore, dateKey)
            : buildDailyRecapText(teamStore, dateKey);
          logger?.info?.(`[D2D-HUB] ${actor?.name} memicu Send Recap Now (${mode}, ${dateKey})`);
          sendJson(res, 200, {
            ok: true,
            queued: true,
            trigger,
            ...preview,
          });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (error) {
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (code >= 500) {
        logger?.error?.('[D2D-HUB] Error:', error.message);
      }
      sendJson(res, code, { ok: false, error: error.message || 'Terjadi kesalahan pada server D2D.' });
    }
  });

  return {
    server,
    teamStore,
    authStore,
    start() {
      return new Promise((resolve, reject) => {
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          if (otpDeliveryMode !== 'test-auto') {
            const runSweep = async () => {
              if (dmCleanupInFlight) return;
              dmCleanupInFlight = true;
              try {
                await authStore.processDueDmDeletes();
              } catch {
                /* ignore */
              } finally {
                dmCleanupInFlight = false;
              }
            };
            void runSweep();
            dmCleanupTimer = setInterval(() => { void runSweep(); }, 30_000);
            if (typeof dmCleanupTimer.unref === 'function') dmCleanupTimer.unref();
          }
          resolve({
            host: typeof addr === 'object' && addr ? addr.address : host,
            port: boundPort,
            urls: getLocalNetworkUrls(boundPort),
          });
        };

        let retriedIpv4 = false;
        const onError = (err) => {
          if (!retriedIpv4 && host === '::' && (err?.code === 'EAFNOSUPPORT' || err?.code === 'EADDRNOTAVAIL')) {
            retriedIpv4 = true;
            server.listen({ port, host: '0.0.0.0' }, onListening);
            return;
          }
          reject(err);
        };

        server.on('error', onError);
        if (host === '::') {
          server.listen({ port, host: '::', ipv6Only: false }, onListening);
        } else {
          server.listen(port, host, onListening);
        }
      });
    },
    stop() {
      if (dmCleanupTimer) {
        clearInterval(dmCleanupTimer);
        dmCleanupTimer = null;
      }
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function parseCliPort(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--port' || argv[i] === '-p') && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  const envPort = Number(env.D2D_UPDATE_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  return DEFAULT_PORT;
}

if (require.main === module) {
  const port = parseCliPort();
  const clientRootDir = path.resolve(__dirname, '..');
  const instance = createUpdateServer({ clientRootDir, port });

  instance.start().then((info) => {
    const snapshot = buildD2DBundleSnapshot(clientRootDir);
    const teamConfig = instance.teamStore.getCentralTeamConfig();
    console.log('==============================================================');
    console.log('  D2D MULTIMEDIA — LAN HUB & OTA UPDATE SERVER (INDEPENDEN)');
    console.log('==============================================================');
    console.log('  Status     : AKTIF (OTA + Team Sync + RBAC + Delegasi + Rekap)');
    console.log(`  Folder Src : ${path.join(clientRootDir, 'src')}`);
    console.log(`  Bundle     : v${snapshot.appVersion} (#${snapshot.shortHash}, ${(snapshot.totalBytes / 1024).toFixed(1)} KB, ${snapshot.fileCount} file)`);
    console.log(`  Team Cfg   : #${teamConfig.configVersion} (${teamConfig.members.length} member, ${teamConfig.categories.length} kategori)`);
    console.log('  Alamat LAN :');
    for (const url of info.urls) {
      console.log(`    - ${url}`);
    }
    console.log('--------------------------------------------------------------');
    console.log('  Tekan Ctrl+C untuk menghentikan server.');
    console.log('==============================================================');
  }).catch((error) => {
    if (error?.code === 'EADDRINUSE') {
      console.error(`[D2D-OTA] Port ${port} sudah digunakan (kemungkinan server update sudah aktif).`);
    } else {
      console.error('[D2D-OTA] Gagal menjalankan server update:', error.message);
    }
    process.exit(1);
  });

  const shutdown = () => {
    console.log('\n[D2D-OTA] Menghentikan server...');
    instance.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  DEFAULT_PORT,
  ALLOWED_EXTENSIONS,
  EXCLUDED_SRC_FILES,
  buildD2DBundleSnapshot,
  buildManifestPayload,
  buildBundlePayload,
  buildDailyRecapText,
  buildWeeklyRecapText,
  createUpdateServer,
  getLocalNetworkUrls,
};
