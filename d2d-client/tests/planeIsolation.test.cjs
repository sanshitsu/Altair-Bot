// Tes end-to-end isolasi Plane: IPC aplikasi (Electron tiruan) + PC Server asli + Plane API tiruan.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createUpdateServer } = require('../server/updateServer.cjs');
const { requestTeamHub } = require('../src/teamClient.cjs');
const { LocalD2DStorage, getLocalDateKey } = require('../src/storage.cjs');
const planeClient = require('../src/planeClient.cjs');

const BOB = { id: '100000000000000002', plane: 'aaaaaaaa-0000-4000-8000-000000000001' };
const EVAN = { id: '100000000000000005', plane: 'aaaaaaaa-0000-4000-8000-000000000002' };
const PROJECT = '00000000-0000-4000-8000-000000000000';
const MINE = 'bbbbbbbb-0000-4000-8000-000000000001';
const THEIRS = 'cccccccc-0000-4000-8000-000000000002';

const issue = (id, name, assignee) => ({
  id,
  name,
  project: PROJECT,
  state: { id: 'st-prog', name: 'In Progress', group: 'started' },
  assignees: [{ id: assignee, email: 'rahasia@contoh.test' }],
  updated_at: new Date().toISOString(),
});

function createFakeElectron(handlers, sent) {
  class BrowserWindow {
    constructor() {
      this.webContents = { send: (channel, data) => sent.push({ channel, data }), once() {} };
    }
    on() {} loadFile() {} isDestroyed() { return false; } isVisible() { return true; } isMinimized() { return false; }
  }
  return {
    app: { isPackaged: false, getVersion: () => '0.0.0', on() {}, quit() {} },
    BrowserWindow,
    Menu: { buildFromTemplate: () => ({}) },
    Notification: null,
    Tray: class { setToolTip() {} setContextMenu() {} on() {} destroy() {} },
    dialog: {},
    ipcMain: { handle: (channel, fn) => handlers.set(channel, (...args) => fn({}, ...args)) },
    nativeImage: { createFromPath: () => ({}), createEmpty: () => ({}) },
    shell: {},
  };
}

async function waitFor(check, label) {
  for (let i = 0; i < 100; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timeout: ${label}`);
}

test('aplikasi hanya menampilkan, menyimpan, dan mengirim task Plane milik akun yang login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-isolation-'));
  const saved = { APPDATA: process.env.APPDATA, PORTABLE: process.env.PORTABLE_EXECUTABLE_DIR, fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  const mappingPath = path.join(dir, 'plane-members.json');
  const server = createUpdateServer({
    clientRootDir: path.resolve(__dirname, '..'),
    dataDir: path.join(dir, 'data'),
    port: 0,
    host: '127.0.0.1',
    otpDeliveryMode: 'test-auto',
    logger: { info() {}, error() {} },
    planeMembersPath: mappingPath,
  });
  t.after(async () => {
    process.env.APPDATA = saved.APPDATA;
    if (saved.PORTABLE === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR;
    else process.env.PORTABLE_EXECUTABLE_DIR = saved.PORTABLE;
    globalThis.fetch = saved.fetch;
    globalThis.setInterval = saved.setInterval;
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  process.env.APPDATA = dir;
  process.env.PORTABLE_EXECUTABLE_DIR = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/token_tes',
    updateServerUrl: baseUrl,
    plane: { apiKey: 'plane_api_tes', workspaceSlug: 'demo-workspace', projectId: PROJECT },
  }));

  const planeIssues = [issue(MINE, 'Poster Bob', BOB.plane), issue(THEIRS, 'Poster Evan', EVAN.plane)];
  const patched = [];
  const discordPosts = [];
  const json = (data) => ({ ok: true, status: 200, async json() { return data; }, async text() { return JSON.stringify(data); } });
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith(baseUrl)) return saved.fetch(url, init);
    if (href.includes('discord.com')) {
      discordPosts.push(JSON.parse(init.body));
      return json({ id: '999999999999999999' });
    }
    if (init.method === 'PATCH') {
      patched.push(href);
      return json({});
    }
    if (href.endsWith('/states/')) return json({ results: [{ id: 'st-done', name: 'Done', group: 'completed' }] });
    const single = href.match(/\/work-items\/([^/?]+)\/$/);
    if (single) return json(planeIssues.find((x) => x.id === single[1]));
    return json({ results: href.includes('/work-items/') ? planeIssues : [] });
  };
  // Polling dijalankan manual lewat callback yang ditangkap
  const intervals = [];
  globalThis.setInterval = (fn, ms) => {
    if (ms >= 15_000) { intervals.push(fn); return 0; }
    return saved.setInterval(fn, ms);
  };

  // Login asli lewat OTP
  const challenge = await requestTeamHub([baseUrl], '/api/auth/request-otp', { method: 'POST', body: { discordId: BOB.id } });
  const login = await requestTeamHub([baseUrl], '/api/auth/verify-otp', {
    method: 'POST',
    body: { challengeId: challenge.challengeId, code: challenge._testCode },
  });
  assert.equal(login.ok, true, JSON.stringify({ challenge, login }));
  assert.equal(login.user.planeUserId, '');

  const today = getLocalDateKey(new Date());
  const storage = new LocalD2DStorage(path.join(dir, 'D2D-Multimedia'));
  storage.saveAuthSession({ token: login.token, user: login.user });
  const mineId = planeClient.makePlaneTaskId(MINE);
  // Data lama: dua task Plane tanpa assignee_ids, salah satunya milik Evan
  storage.saveMemberTasks('Bob', today, [
    { task_id: 't_manual', title: 'Manual', category: 'Cover' },
    { task_id: mineId, plane_issue_id: MINE, title: 'Poster Bob', category: 'Cover', notes: 'catatan lama' },
    { task_id: planeClient.makePlaneTaskId(THEIRS), plane_issue_id: THEIRS, title: 'Poster Evan', category: 'Cover' },
  ]);

  const handlers = new Map();
  const sent = [];
  require('../src/appMain.js').startApp({ electron: createFakeElectron(handlers, sent) });
  const call = (channel, payload) => handlers.get(channel)(payload);
  const titles = (tasks) => tasks.map((x) => x.title).sort();

  // 1. Belum ada identitas: task Plane tidak dirender dan sync ditolak
  const init = await call('d2d:init');
  assert.deepEqual(titles(init.tasks), ['Manual']);
  assert.equal(init.plane.identityReady, false);
  const blocked = await call('d2d:sync-plane', 'Bob');
  assert.equal(blocked.needsIdentity, true);
  // Menyimpan saat diblokir tidak menghilangkan data yang disembunyikan
  assert.deepEqual(titles((await call('d2d:save-tasks', { member: 'Bob', tasks: init.tasks })).tasks), ['Manual']);
  assert.equal(storage.getMemberWorkspace('Bob', today).tasks.length, 3);

  // 2. Mapping dipasang di PC Server: polling mengisi user.json tanpa login ulang
  fs.writeFileSync(mappingPath, JSON.stringify({
    allowed_project_ids: [PROJECT],
    members: {
      [BOB.id]: { name: 'Bob', role: 'member', plane_user_id: BOB.plane },
      [EVAN.id]: { name: 'Evan', role: 'member', plane_user_id: EVAN.plane },
    },
  }));
  await waitFor(() => {
    intervals.forEach((fn) => fn());
    return fs.existsSync(path.join(storage.baseDir, 'user.json'));
  }, 'user.json');
  assert.deepEqual(storage.getUserIdentity(), { discord_id: BOB.id, plane_user_id: BOB.plane, display_name: 'Bob' });
  assert.ok(sent.some((x) => x.data?.planeIdentityReady));

  // 3. Sync: hanya task milik sendiri, catatan lama kembali, task Evan hilang dari disk
  const synced = await call('d2d:sync-plane', 'Bob');
  assert.equal(synced.ok, true, synced.error);
  assert.equal(synced.changed, true);
  assert.deepEqual(titles(synced.tasks), ['Manual', 'Poster Bob']);
  assert.equal(synced.tasks.find((x) => x.task_id === mineId).notes, 'catatan lama');
  const bucketRaw = fs.readFileSync(path.join(storage.baseDir, 'tasks.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(bucketRaw).tasks), [MINE]);
  assert.doesNotMatch(bucketRaw, /rahasia@contoh/);
  assert.doesNotMatch(fs.readFileSync(path.join(storage.baseDir, 'member_tasks.json'), 'utf8'), /Poster Evan/);
  assert.equal((await call('d2d:sync-plane', 'Evan')).forbidden, true);

  // 4. Laporan Discord: titipan task orang lain dibuang, kunci pesan memakai discord_id:tanggal
  const submit = await call('d2d:submit', {
    member: 'Bob',
    tasks: [...synced.tasks, { task_id: 'pl_titipan', title: 'Titipan', category: 'Cover', assignee_ids: [EVAN.plane] }],
  });
  assert.equal(submit.ok, true, submit.error);
  assert.doesNotMatch(JSON.stringify(discordPosts), /Titipan|Poster Evan/);
  assert.match(discordPosts[0].embeds[0].footer.text, /plane:verified$/);
  const sentRaw = JSON.parse(fs.readFileSync(path.join(storage.baseDir, 'sent_today.json'), 'utf8'));
  assert.deepEqual(Object.keys(sentRaw.entries), [`${BOB.id}:${today}`]);
  assert.equal(submit.sentToday.Bob.messageId, '999999999999999999');

  // 5. PC Server juga menyaring bila klien lama mengirim task orang lain
  const pushed = await requestTeamHub([baseUrl], '/api/team/tasks', {
    method: 'PUT',
    authToken: login.token,
    body: { targetMember: 'Bob', date: today, tasks: [...synced.tasks, { task_id: 'pl_asing', title: 'Asing', category: 'Cover' }] },
  });
  assert.equal(pushed.ok, true, pushed.error);
  const state = await requestTeamHub([baseUrl], `/api/team/state?date=${today}`);
  assert.deepEqual(titles(state.members.find((m) => m.name === 'Bob').tasks), ['Manual', 'Poster Bob']);
  assert.doesNotMatch(JSON.stringify(state), /planeUserId/);

  // 6. Reassign di Plane: hilang pada sync berikutnya, task manual tetap
  planeIssues[0] = issue(MINE, 'Poster Bob', EVAN.plane);
  assert.deepEqual(titles((await call('d2d:sync-plane', 'Bob')).tasks), ['Manual']);
  assert.deepEqual(storage.getPlaneBucket(BOB.plane), {});
});

test('push status ke Plane ditolak bila assignee terbaru bukan pemohon', async () => {
  const patched = [];
  const fetchImpl = async (url, init = {}) => {
    const ok = (data) => ({ ok: true, status: 200, async json() { return data; } });
    if (init.method === 'PATCH') { patched.push(url); return ok({}); }
    if (url.endsWith('/states/')) return ok({ results: [{ id: 'st-done', name: 'Done', group: 'completed' }] });
    return ok(issue(THEIRS, 'Poster Evan', EVAN.plane));
  };
  const push = (extra) => planeClient.pushPlaneTaskStatus({
    planeConfig: { apiKey: 'k', workspaceSlug: 'demo-workspace', projectId: PROJECT }, planeIssueId: THEIRS, status: 'Done', fetchImpl, bypassCache: true, ...extra,
  });
  assert.equal((await push({ planeUserId: BOB.plane })).forbidden, true);
  assert.equal((await push({})).needsIdentity, true);
  assert.equal(patched.length, 0);
  assert.equal((await push({ planeUserId: EVAN.plane })).ok, true);
  assert.equal((await push({ isLeader: true })).ok, true);
  assert.equal(patched.length, 2);
});
