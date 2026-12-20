// 14 skenario isolasi task Plane per member (fail-closed, UUID murni).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import './testSetup.js';
import { createAltairToolHandler } from '../src/handlers/tools.js';
import { handleD2DInteraction } from '../src/handlers/d2d.js';
import { D2DReportStore } from '../src/services/d2dReports.js';
import { parseD2DWebhookEmbed } from '../src/services/d2dWebhookSync.js';
import {
  filterIssuesForMember,
  reconcileMemberBucket,
  redactSecret,
  routeIssueEvent,
  verifyPlaneSignature,
} from '../src/services/planeFilter.js';
import { loadPlaneMembers, validatePlaneMembers } from '../src/services/planeMembers.js';
import { PlaneTaskCache } from '../src/services/planeTaskCache.js';
import { executePlaneTasksTool, makePlaneTaskId, syncPlaneTasksToD2D } from '../src/services/plane.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = '11111111-1111-4111-8111-111111111111';
const BOB = { discord: '100000000000000001', plane: 'aaaaaaaa-0000-4000-8000-000000000001' };
const ALICE = { discord: '100000000000000002', plane: 'aaaaaaaa-0000-4000-8000-000000000002' };
const EVAN = { discord: '100000000000000003', plane: 'aaaaaaaa-0000-4000-8000-000000000003' };
const ISSUE_ID = 'bbbbbbbb-0000-4000-8000-000000000001';

const MEMBERS = validatePlaneMembers({
  allowed_project_ids: [PROJECT],
  members: {
    [BOB.discord]: { name: 'Bob', role: 'member', plane_user_id: BOB.plane },
    [ALICE.discord]: { name: 'Alice', role: 'lead', plane_user_id: ALICE.plane },
    [EVAN.discord]: { name: 'Evan', role: 'member', plane_user_id: EVAN.plane },
  },
});

const cfgOf = (member) => MEMBERS.members[member.discord];
const issue = (extra = {}) => ({
  id: ISSUE_ID,
  name: 'Poster',
  project: PROJECT,
  assignees: [BOB.plane],
  updated_at: '2026-12-19T03:00:00Z',
  ...extra,
});
const owned = (issues, member, projects = [PROJECT]) => filterIssuesForMember(issues, cfgOf(member), projects);
const routesOf = (payload, buckets = {}) => routeIssueEvent(payload, MEMBERS, buckets)
  .map(({ discordId, action }) => [discordId, action])
  .sort();

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plane-filter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakePlane(issues, { status = 200, body = '' } = {}) {
  return async (url) => {
    if (status !== 200) return { ok: false, status, async text() { return body; } };
    const results = url.includes('/work-items/') ? issues : [];
    return { ok: true, status: 200, async json() { return { results }; }, async text() { return ''; } };
  };
}

test('01 task milik member lain ditolak untuk Bob', () => {
  assert.deepEqual(owned([issue({ assignees: [EVAN.plane] })], BOB), []);
  assert.equal(owned([issue()], BOB).length, 1);
});

test('02 created_by Alice dengan assignee Evan hanya masuk ke Evan', () => {
  const items = [issue({ created_by: ALICE.plane, updated_by: ALICE.plane, assignees: [EVAN.plane] })];
  assert.deepEqual(owned(items, ALICE), []);
  assert.equal(owned(items, EVAN).length, 1);
});

test('03 task tanpa assignee diabaikan', () => {
  for (const assignees of [[], null, undefined]) {
    assert.deepEqual(owned([issue({ assignees })], BOB), []);
  }
});

test('04 tanpa mapping atau plane_user_id kosong menghasilkan []', () => {
  for (const cfg of [undefined, {}, { plane_user_id: '' }]) {
    assert.deepEqual(filterIssuesForMember([issue()], cfg, [PROJECT]), []);
  }
  assert.equal(validatePlaneMembers(null).ok, false);
  assert.equal(loadPlaneMembers(path.join(os.tmpdir(), 'tidak-ada', 'plane-members.json')).ok, false);
  const duplicate = validatePlaneMembers({
    allowed_project_ids: [PROJECT],
    members: {
      [BOB.discord]: { name: 'A', plane_user_id: BOB.plane },
      [EVAN.discord]: { name: 'B', plane_user_id: BOB.plane },
    },
  });
  assert.deepEqual(duplicate.members, {});
});

test('05 allowed_project_ids kosong tertutup kecuali diizinkan eksplisit', () => {
  assert.deepEqual(owned([issue()], BOB, []), []);
  assert.deepEqual(routeIssueEvent({ action: 'update', data: issue() }, { ...MEMBERS, allowed_project_ids: [] }), []);
  assert.equal(filterIssuesForMember([issue()], cfgOf(BOB), [], { allowUnscopedProjects: true }).length, 1);
  assert.deepEqual(owned([issue({ project: 'project-lain' })], BOB), []);
});

test('06 assignees berupa UUID maupun objek {id} sama-sama terbaca', () => {
  assert.equal(owned([issue({ assignees: [{ id: BOB.plane, display_name: 'x' }] })], BOB).length, 1);
  assert.equal(owned([issue({ assignees: undefined, assignee_ids: [BOB.plane] })], BOB).length, 1);
  // Nama yang mirip tidak pernah dianggap sama
  assert.deepEqual(owned([issue({ assignees: [{ id: EVAN.plane, display_name: 'Bob' }] })], BOB), []);
});

test('07 reassign dengan activity (CSV dan JSON string) memindahkan task', () => {
  for (const old of [`${BOB.plane},${ALICE.plane}`, JSON.stringify([BOB.plane])]) {
    const routes = routesOf({
      action: 'update',
      data: issue({ assignees: [EVAN.plane] }),
      activity: { field: 'assignees', old_value: old, new_value: EVAN.plane },
    });
    assert.ok(routes.some(([id, action]) => id === BOB.discord && action === 'remove'));
    assert.ok(routes.some(([id, action]) => id === EVAN.discord && action === 'upsert'));
  }
});

test('08 reassign tanpa activity menghapus pemilik lama, payload parsial tidak menghapus', () => {
  const buckets = { [BOB.discord]: { [ISSUE_ID]: issue({ source: 'plane', updated_at: '2026-12-19T01:00:00Z' }) } };
  assert.deepEqual(routesOf({ action: 'update', data: issue({ assignees: [EVAN.plane] }) }, buckets), [
    [BOB.discord, 'remove'],
    [EVAN.discord, 'upsert'],
  ]);
  const partial = issue({ name: 'Judul baru' });
  delete partial.assignees;
  assert.deepEqual(routesOf({ action: 'update', data: partial }, buckets), []);
});

test('09 multi-assignee masuk ke setiap pemiliknya saja', () => {
  const data = issue({ assignees: [BOB.plane, EVAN.plane] });
  assert.deepEqual(routesOf({ action: 'create', data }), [[BOB.discord, 'upsert'], [EVAN.discord, 'upsert']]);
  assert.deepEqual(owned([data], ALICE), []);
});

test('10 delete termasuk payload minimal menghapus dari cache', (t) => {
  const cache = new PlaneTaskCache({ filePath: path.join(tempDir(t), 'plane-tasks.json') });
  cache.applyEvent({ action: 'create', data: issue() }, MEMBERS);
  assert.ok(cache.getBucket(BOB.discord)[ISSUE_ID]);
  cache.applyEvent({ action: 'delete', data: { id: ISSUE_ID } }, MEMBERS);
  assert.deepEqual(new PlaneTaskCache({ filePath: cache.filePath }).getBucket(BOB.discord), {});
});

test('11 event out-of-order diabaikan', (t) => {
  const cache = new PlaneTaskCache({ filePath: path.join(tempDir(t), 'plane-tasks.json') });
  cache.applyEvent({ action: 'create', data: issue({ name: 'Terbaru' }) }, MEMBERS);
  cache.applyEvent({ action: 'update', data: issue({ name: 'Lama', updated_at: '2026-12-18T00:00:00Z' }) }, MEMBERS);
  assert.equal(cache.getBucket(BOB.discord)[ISSUE_ID].name, 'Terbaru');
});

test('12 rekonsiliasi membuang task lepas, menjaga catatan lokal dan task manual', () => {
  const existing = {
    [ISSUE_ID]: issue({ source: 'plane', notes: 'catatan', updated_at: '2026-12-19T01:00:00Z' }),
    lepas: issue({ id: 'lepas', source: 'plane' }),
    manual: { source: 'manual', title: 'Task manual' },
  };
  const fresh = [issue({ name: 'Poster v2' }), issue({ id: 'lepas', assignees: [EVAN.plane] })];
  const { nextBucket, removedIds } = reconcileMemberBucket(fresh, existing, cfgOf(BOB), [PROJECT]);
  assert.deepEqual(removedIds, ['lepas']);
  assert.equal(nextBucket[ISSUE_ID].notes, 'catatan');
  assert.equal(nextBucket[ISSUE_ID].name, 'Poster v2');
  assert.equal(nextBucket.manual.title, 'Task manual');
});

test('13 menu memakai task_id saat daftar bergeser, dan tanpa user.json task Plane tidak dirender', async (t) => {
  const dir = tempDir(t);
  const now = () => new Date('2026-12-19T12:00:00+07:00');
  const store = new D2DReportStore({ filePath: path.join(dir, 'reports.json'), now });
  for (const title of ['Pertama', 'Kedua']) {
    store.addStructuredTask('g1', BOB.discord, 'Bob', { title, category: 'Cover', status: 'On Progress' }, '2026-12-19');
  }
  const replies = [];
  const interact = (customId, values) => handleD2DInteraction({
    customId,
    values,
    guildId: 'g1',
    user: { id: BOB.discord, username: 'ribob' },
    member: { displayName: 'Bob' },
    channel: { isThread: () => false },
    reply: async (payload) => replies.push(payload),
    update: async (payload) => replies.push(payload),
  }, { store, now });

  await interact('d2d:mark:today:2026-12-19');
  const menu = replies[0].components[0].toJSON().components[0];
  const second = menu.options.find((option) => option.label.includes('Kedua'));
  // Task pertama hilang dari daftar setelah menu terbuka
  const first = store.getReport('g1', BOB.discord, 'Bob', '2026-12-19').tasks.find((x) => x.title === 'Pertama');
  store.removeStructuredTask('g1', BOB.discord, 'Bob', first.task_id, '2026-12-19');
  await interact(menu.custom_id, [second.value]);
  const tasks = store.getReport('g1', BOB.discord, 'Bob', '2026-12-19').tasks;
  assert.deepEqual(tasks.map((x) => [x.title, x.status]), [['Kedua', 'Done']]);

  const { LocalD2DStorage } = require('../d2d-client/src/storage.cjs');
  const { splitPlaneTasksByOwner } = require('../d2d-client/src/taskModel.js');
  const storage = new LocalD2DStorage(dir);
  const local = [
    { task_id: 'pl_1', title: 'Plane', assignee_ids: [BOB.plane] },
    { task_id: 't_1', title: 'Manual' },
  ];
  const render = () => splitPlaneTasksByOwner(local, storage.getPlaneUserId(BOB.discord)).owned.map((x) => x.title);
  assert.deepEqual(render(), ['Manual']);
  storage.saveUserIdentity({ discordId: BOB.discord, planeUserId: BOB.plane, displayName: 'Bob' });
  assert.deepEqual(render(), ['Plane', 'Manual']);
  // user.json milik akun lain tidak berlaku
  assert.equal(storage.getPlaneUserId(EVAN.discord), '');
});

test('14 fetch-plane-members lolos node --check, aman di-require, dan menyaring rahasia', () => {
  const script = path.join(ROOT, 'scripts', 'fetch-plane-members.cjs');
  assert.equal(spawnSync(process.execPath, ['--check', script]).status, 0);
  const loaded = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', script], { encoding: 'utf8' });
  assert.equal(loaded.status, 0);
  assert.equal(loaded.stdout + loaded.stderr, '');
  const { normalizeMember, sanitize } = require(script);
  const cleaned = sanitize('gagal plane_api_rahasia123 selesai', 'plane_api_rahasia123');
  assert.match(cleaned, /\[REDACTED\]/);
  assert.doesNotMatch(cleaned, /rahasia/);
  const member = normalizeMember({ id: 'membership-1', member: { id: BOB.plane, display_name: 'R' } });
  assert.equal(member.plane_user_id, BOB.plane);
  assert.equal(member.membership_record_id, 'membership-1');
});

test('webhook Plane: tanda tangan HMAC diverifikasi dan input rusak ditolak', () => {
  const body = Buffer.from('{"action":"update"}');
  const good = crypto.createHmac('sha256', 'rahasia').update(body).digest('hex');
  assert.deepEqual(verifyPlaneSignature(body, good, 'rahasia'), { ok: true, bypassed: false });
  assert.equal(verifyPlaneSignature(Buffer.from('{}'), good, 'rahasia').ok, false);
  for (const bad of ['', undefined, 'abc', 'z'.repeat(64)]) {
    assert.equal(verifyPlaneSignature(body, bad, 'rahasia').ok, false);
  }
  assert.equal(verifyPlaneSignature(body, '', '').bypassed, true);
  assert.equal(redactSecret('x KUNCI y', 'KUNCI'), 'x [REDACTED] y');
});

test('tool AI hanya memberi task milik penanya dan mengabaikan identitas dari argumen', async () => {
  const plane = {
    apiKey: 'plane_api_test',
    today: '2026-12-19',
    membersConfig: MEMBERS,
    fetchImpl: fakePlane([issue({ name: 'Milik Bob' }), issue({ id: 'lain', name: 'Milik Evan', assignees: [EVAN.plane] })]),
  };
  const ask = (requesterId, args = {}) => executePlaneTasksTool(args, { plane, requesterId });

  const own = await ask(BOB.discord);
  assert.match(own.summary, /Milik Bob/);
  assert.doesNotMatch(JSON.stringify(own), /Milik Evan/);

  for (const res of [
    await ask(BOB.discord, { semua_tim: true }),
    await ask(null),
    await ask('999999999999999999'),
    await ask(null, { requesterId: ALICE.discord }),
  ]) {
    assert.equal(res.ok, false);
    assert.doesNotMatch(JSON.stringify(res), /Milik/);
  }

  const lead = await ask(ALICE.discord, { semua_tim: true });
  assert.match(lead.summary, /Milik Bob/);
  assert.match(lead.summary, /Milik Evan/);
  assert.equal((await ask(ALICE.discord)).totalTasks ?? 0, 0);

  // Handler yang dipakai mention & /chat meneruskan ID Discord pengirim
  const handler = createAltairToolHandler({ requesterId: BOB.discord, deps: { plane } });
  const viaHandler = JSON.stringify(await handler('baca_task_plane', {}));
  assert.match(viaHandler, /Milik Bob/);
  assert.doesNotMatch(viaHandler, /Milik Evan/);
});

test('token Plane tidak bocor lewat pesan error', async () => {
  const plane = {
    apiKey: 'plane_api_sangat_rahasia',
    membersConfig: MEMBERS,
    fetchImpl: fakePlane([], { status: 500, body: 'server echo plane_api_sangat_rahasia' }),
  };
  const result = await executePlaneTasksTool({}, { plane, requesterId: BOB.discord })
    .then((res) => JSON.stringify(res), (error) => error.message);
  assert.doesNotMatch(result, /sangat_rahasia/);
});

test('sync bot membersihkan task Plane yang di-reassign tanpa menyentuh task manual', async (t) => {
  const dir = tempDir(t);
  const store = new D2DReportStore({ filePath: path.join(dir, 'reports.json'), now: () => new Date('2026-12-19T05:00:00Z') });
  const cache = new PlaneTaskCache({ filePath: path.join(dir, 'plane-tasks.json') });
  store.addStructuredTask('g1', BOB.discord, 'Bob', { title: 'Manual', category: 'Cover' }, '2026-12-19');
  const sync = (items) => syncPlaneTasksToD2D({
    requesterId: BOB.discord, guildId: 'g1', dateKey: '2026-12-19', store, cache,
    membersConfig: MEMBERS, apiKey: 'k', fetchImpl: fakePlane(items),
  });
  assert.equal((await sync([issue()])).addedCount, 1);
  const moved = await sync([issue({ assignees: [EVAN.plane], updated_at: '2026-12-19T04:00:00Z' })]);
  assert.equal(moved.removedCount, 1);
  assert.deepEqual(store.getReport('g1', BOB.discord, 'Bob', '2026-12-19').tasks.map((x) => x.title), ['Manual']);
  assert.deepEqual(cache.getBucket(BOB.discord), {});
});

test('reminder deadline hanya untuk task Plane yang kepemilikannya terbukti', (t) => {
  const now = () => new Date('2026-12-19T05:00:00Z');
  const store = new D2DReportStore({
    filePath: path.join(tempDir(t), 'reports.json'),
    now,
    getPlaneUserId: (id) => MEMBERS.members[id]?.plane_user_id ?? '',
  });
  const add = (extra) => store.addStructuredTask('g1', BOB.discord, 'Bob', {
    category: 'Cover', status: 'On Progress', deadline: '2026-12-19', ...extra,
  }, '2026-12-19');
  add({ title: 'Manual' });
  add({ title: 'Plane sendiri', task_id: makePlaneTaskId('a1'), assignee_ids: [BOB.plane] });
  add({ title: 'Plane orang lain', task_id: makePlaneTaskId('a2'), assignee_ids: [EVAN.plane] });
  add({ title: 'Plane tak terbukti', task_id: makePlaneTaskId('a3') });
  const titles = JSON.stringify(store.getActiveDeadlineTasks('g1', '2026-12-19'));
  assert.match(titles, /Manual/);
  assert.match(titles, /Plane sendiri/);
  assert.doesNotMatch(titles, /orang lain|tak terbukti/);
});

test('footer plane:verified dari D2D client dikenali bot', () => {
  const { buildWebhookPayload } = require('../d2d-client/src/webhookClient.cjs');
  const parse = (planeVerified) => {
    const payload = buildWebhookPayload({
      member: 'Bob',
      discordUserId: BOB.discord,
      date: '2026-12-19',
      planeVerified,
      tasks: [{ task_id: 'pl_abc', title: 'Poster', category: 'Cover', status: 'On Progress', deadline: '2026-12-20' }],
    });
    return parseD2DWebhookEmbed(payload.embeds[0]);
  };
  assert.equal(parse(true).tasks[0].plane_verified, true);
  assert.equal(parse(true).discordUserId, BOB.discord);
  assert.equal(parse(false).tasks[0].plane_verified, undefined);
});
