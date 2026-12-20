const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  LocalD2DStorage,
  isValidWebhookUrl,
  loadExternalConfig,
  saveExternalConfig,
  savePlaneConfig,
} = require('../src/storage.cjs');
const planeClient = require('../src/planeClient.cjs');
const {
  D2D_LAUNCHER_FOOTER,
  buildWebhookPayload,
  sendOrEditWebhookReport,
  validateReportPayload,
} = require('../src/webhookClient.cjs');
const taskModel = require('../src/taskModel.js');

test('d2d-client taskModel - CRUD 1-list, warna kategori, urgency deadline, dan Auto-Backlog', () => {
  const opts = { today: '2026-12-18', categories: taskModel.DEFAULT_CATEGORIES };
  let list = [];
  list = taskModel.addTaskToList(list, {
    title: 'Desain KV Nataru',
    category: 'Offset',
    status: 'Done',
    deadline: '2026-12-18',
    notes: 'Approved lead',
  }, opts);
  list = taskModel.addTaskToList(list, {
    title: 'Cetak kartu ucapan',
    category: 'Single Print',
    status: 'On Progress',
    deadline: '2026-12-19',
    deadline_time: '17:00',
    notes: 'Proofing warna',
  }, opts);
  list = taskModel.addTaskToList(list, {
    title: 'Revisi cover katalog',
    category: 'Cover',
    status: 'Blocker',
    deadline: '2026-12-17',
    notes: 'Menunggu logo vector',
  }, opts);

  assert.equal(list.length, 3);
  assert.equal(taskModel.getCategoryColor('Offset'), '#3B82F6');
  assert.equal(taskModel.getCategoryColor('Extra'), '#EC4899');

  // Cek urgency deadline (Done -> tidak merah/oranye; H-1 -> soon; lewat -> overdue)
  assert.equal(taskModel.getDeadlineUrgency('2026-12-18', 'Done', '2026-12-18').state, 'done');
  assert.equal(taskModel.getDeadlineUrgency('2026-12-19', 'On Progress', '2026-12-18').state, 'soon');
  assert.equal(taskModel.getDeadlineUrgency('2026-12-18', 'On Progress', '2026-12-18').state, 'today');
  assert.equal(taskModel.getDeadlineUrgency('2026-12-17', 'Blocker', '2026-12-18').state, 'overdue');

  // Auto-Backlog keesokan harinya (2026-12-19): Done otomatis hilang, On Progress & Blocker carry-over
  const rolled = taskModel.rolloverTasksForDate(list, '2026-12-18', '2026-12-19', {
    categories: taskModel.DEFAULT_CATEGORIES,
  });
  assert.equal(rolled.length, 2);
  assert.ok(rolled.every((t) => t.is_backlog === true));
  assert.ok(rolled.every((t) => t.status !== 'Done'));
  assert.equal(rolled[0].task_id, list[1].task_id);
  assert.equal(rolled[0].deadline, '2026-12-19');
  assert.equal(rolled[1].status, 'Blocker');
  assert.equal(rolled[1].notes, 'Menunggu logo vector');

  // Tandai carry-over pertama sebagai Done di hari ke-2 -> tetap tampil hari itu, lalu hilang di hari ke-3
  const day2Updated = taskModel.updateTaskInList(rolled, rolled[0].task_id, { status: 'Done' }, {
    today: '2026-12-19',
    categories: taskModel.DEFAULT_CATEGORIES,
  });
  assert.equal(day2Updated.length, 2);
  assert.equal(day2Updated[0].completed_date, '2026-12-19');

  const day3Rolled = taskModel.rolloverTasksForDate(day2Updated, '2026-12-19', '2026-12-20', {
    categories: taskModel.DEFAULT_CATEGORIES,
  });
  assert.equal(day3Rolled.length, 1);
  assert.equal(day3Rolled[0].task_id, list[2].task_id);
});

test('d2d-client storage - menyimpan tasks per member, auto-backlog lintas hari, dan migrasi draft lama tanpa Besok', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-client-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Simulasikan draft.json format lama (v1) dengan kolom tomorrow
  fs.writeFileSync(path.join(dir, 'draft.json'), JSON.stringify({
    date: '2026-12-17',
    member: 'Bob',
    board: {
      done: [{ name: 'Singpost', tasks: [{ text: 'Sudah beres kemarin', status: 'done' }] }],
      today: [{ name: 'Offset', tasks: [{ text: 'Lanjut cetak brosur', status: 'pending' }] }],
      tomorrow: [{ name: 'Extra', tasks: [{ text: 'Harus diabaikan', status: 'pending' }] }],
    },
    blockers: '',
    notes: '',
  }));

  const storage = new LocalD2DStorage(dir);
  storage.savePrefs({ member: 'Bob' });
  assert.equal(storage.getPrefs().member, 'Bob');

  // Buka di hari baru (2026-12-18): migrasi v1 + rollover otomatis -> Done hilang, tomorrow diabaikan, pending jadi backlog
  const ws = storage.getMemberWorkspace('Bob', '2026-12-18');
  assert.equal(ws.rolledOver, true);
  assert.equal(ws.tasks.length, 1);
  assert.equal(ws.tasks[0].title, 'Lanjut cetak brosur');
  assert.equal(ws.tasks[0].category, 'Offset');
  assert.equal(ws.tasks[0].is_backlog, true);
  assert.equal(ws.tasks.some((item) => item.title.includes('diabaikan')), false);

  storage.saveSentEntry('2026-12-18', 'Bob', {
    messageId: '1580000000000000001',
    discordUserId: '100000000000000002',
    tasks: ws.tasks,
  });
  assert.equal(storage.getSentEntry('2026-12-18', 'Bob').messageId, '1580000000000000001');
  assert.equal(storage.getSentEntry('2026-12-19', 'Bob'), null);
});

test('d2d-client config - memuat kategori warna & memberDiscordIds serta mempertahankan saat saveExternalConfig', (t) => {
  const primaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-client-primary-'));
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-client-fallback-'));
  t.after(() => {
    fs.rmSync(primaryDir, { recursive: true, force: true });
    fs.rmSync(fallbackDir, { recursive: true, force: true });
  });

  assert.equal(isValidWebhookUrl('https://discord.com/api/webhooks/ISI_WEBHOOK_ID/ISI_WEBHOOK_TOKEN'), false);
  assert.equal(isValidWebhookUrl('https://discord.com/api/webhooks/123456789012345678/abcDEF123456'), true);

  const examplePath = path.resolve(__dirname, '..', 'config.example.json');
  const saved = saveExternalConfig({
    webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/valid-token-abc',
    targetDir: fallbackDir,
    examplePath,
  });
  assert.equal(saved.ok, true);
  assert.ok(saved.config.categories.length >= 25);
  assert.equal(saved.config.memberDiscordIds.Bob, '100000000000000002');
  assert.equal(saved.config.memberRoles.Alice, 'leader');
  assert.equal(saved.config.memberRoles.Bob, 'co-leader');

  // Primary memiliki placeholder, fallback memiliki config valid -> fallback dipilih
  fs.writeFileSync(path.join(primaryDir, 'config.json'), JSON.stringify({
    webhookUrl: 'https://discord.com/api/webhooks/ISI_WEBHOOK_ID/ISI_WEBHOOK_TOKEN',
  }));
  const loaded = loadExternalConfig({ searchDirs: [primaryDir, fallbackDir], examplePath });
  assert.equal(loaded.configValid, true);
  assert.equal(loaded.configPath, path.join(fallbackDir, 'config.json'));
  const offsetCat = loaded.categories.find((c) => c.name === 'Offset');
  assert.equal(offsetCat?.color, '#3B82F6');
  assert.equal(offsetCat?.parent, 'Offset Printing');
  const digitalCat = loaded.categories.find((c) => c.name === 'Single Post Feed');
  assert.equal(digitalCat?.parent, 'Digital Design');
  assert.equal(loaded.memberDiscordIds.Alice, '100000000000000001');
});

test('d2d-client webhookClient - POST ?wait=true & PATCH edit V2 tanpa Rencana Besok + metadata task_id & uid', async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url, method: init.method, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: '1580000000000000099' };
      },
    };
  };

  assert.equal(validateReportPayload({ member: 'Bob', date: '2026-12-18', tasks: [] }).ok, false);

  const tasks = [
    {
      task_id: 't_done01',
      title: 'Finalisasi KV Nataru',
      category: 'Offset',
      status: 'Done',
      deadline: null,
      notes: 'Siap cetak',
      is_backlog: false,
    },
    {
      task_id: 't_prog02',
      title: 'Export banner IG',
      category: 'Singpost',
      status: 'On Progress',
      deadline: '2026-12-20',
      deadline_time: '18:00',
      notes: '',
      is_backlog: true,
    },
    {
      task_id: 't_blk03',
      title: 'Revisi cover',
      category: 'Cover',
      status: 'Blocker',
      deadline: '2026-12-18',
      deadline_time: '17:00',
      notes: 'Menunggu aset logo',
      is_backlog: false,
    },
  ];

  const created = await sendOrEditWebhookReport({
    webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/token-abc',
    report: {
      member: 'Bob',
      discordUserId: '100000000000000002',
      date: '2026-12-18',
      tasks,
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(created.mode, 'create');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'https://discord.com/api/webhooks/123456789012345678/token-abc?wait=true');
  const embed = requests[0].body.embeds[0];
  assert.equal(embed.footer.text, `${D2D_LAUNCHER_FOOTER} | uid:100000000000000002`);
  const fieldNames = embed.fields.map((f) => f.name);
  assert.deepEqual(fieldNames, ['Member', 'Tanggal', 'Ringkasan', 'Selesai', 'On Progress', 'Blocker']);
  assert.equal(fieldNames.includes('Rencana Besok'), false);
  const progressField = embed.fields.find((f) => f.name === 'On Progress').value;
  assert.match(progressField, /\*\*\[Singpost\]\*\*/);
  assert.match(progressField, /DL: 2026-12-20 18:00/);
  assert.match(progressField, /`Backlog`/);
  assert.match(progressField, /`#t_prog02`/);

  const edited = await sendOrEditWebhookReport({
    webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/token-abc',
    report: {
      member: 'Bob',
      discordUserId: '100000000000000002',
      date: '2026-12-18',
      tasks: tasks.map((t) => (t.task_id === 't_blk03' ? { ...t, status: 'Done' } : t)),
    },
    existingMessageId: '1580000000000000099',
    fetchImpl: fakeFetch,
  });

  assert.equal(edited.mode, 'edit');
  assert.equal(requests[1].method, 'PATCH');
  assert.equal(requests[1].url, 'https://discord.com/api/webhooks/123456789012345678/token-abc/messages/1580000000000000099');
  assert.match(buildWebhookPayload(edited.data, { isEdit: true }).embeds[0].footer.text, /^D2D_LAUNCHER_V2/);
});

test('d2d-client taskModel.sortTasks - On Progress atas, Blocker tengah, Done bawah, urut deadline terdekat', () => {
  const input = [
    { task_id: 'done_no_dl', title: 'Done tanpa DL', status: 'Done', deadline: null },
    { task_id: 'blk_late', title: 'Blocker 21 Des', status: 'Blocker', deadline: '2026-12-21', deadline_time: '18:00' },
    { task_id: 'prog_no_dl', title: 'Progress tanpa DL', status: 'On Progress', deadline: null },
    { task_id: 'prog_late', title: 'Progress 21 Des', status: 'On Progress', deadline: '2026-12-21', deadline_time: '18:00' },
    { task_id: 'done_early', title: 'Done 18 Des', status: 'Done', deadline: '2026-12-18', deadline_time: '10:00' },
    { task_id: 'blk_no_dl', title: 'Blocker tanpa DL', status: 'Blocker', deadline: null },
    { task_id: 'prog_today_pm', title: 'Progress Hari H sore', status: 'On Progress', deadline: '2026-12-18', deadline_time: '17:00' },
    { task_id: 'prog_today_am', title: 'Progress Hari H pagi', status: 'On Progress', deadline: '2026-12-18', deadline_time: '09:00' },
    { task_id: 'blk_early', title: 'Blocker 19 Des', status: 'Blocker', deadline: '2026-12-19', deadline_time: '12:00' },
    { task_id: 'prog_overdue', title: 'Progress Lewat', status: 'On Progress', deadline: '2026-12-17', deadline_time: '18:00' },
  ];

  const sorted = taskModel.sortTasks(input);
  assert.deepEqual(
    sorted.map((t) => t.task_id),
    [
      'prog_overdue',
      'prog_today_am',
      'prog_today_pm',
      'prog_late',
      'prog_no_dl',
      'blk_early',
      'blk_late',
      'blk_no_dl',
      'done_early',
      'done_no_dl',
    ]
  );

  // Pastikan urutan asli dipertahankan jika status & deadline identik (stable sort)
  const same = [
    { task_id: 'first', title: 'Pertama', status: 'On Progress', deadline: '2026-12-20', deadline_time: '15:00' },
    { task_id: 'second', title: 'Kedua', status: 'On Progress', deadline: '2026-12-20', deadline_time: '15:00' },
  ];
  assert.deepEqual(taskModel.sortTasks(same).map((t) => t.task_id), ['first', 'second']);
});

test('d2d-client planeClient - tarik task member dari Plane, skip cancelled/done lama, merge aman dengan task lokal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-plane-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const TEST_PROJECT_ID = '00000000-0000-4000-8000-000000000000';
  const fakeFetch = async (url) => {
    const okJson = (data) => ({ ok: true, status: 200, async json() { return data; }, async text() { return JSON.stringify(data); } });
    if (url.endsWith('/states/')) {
      return okJson({
        results: [
          { id: 'st-prog', name: 'In Progress', group: 'started' },
          { id: 'st-hold', name: 'On Hold / Blocker', group: 'started' },
          { id: 'st-done', name: 'Done', group: 'completed' },
          { id: 'st-cancel', name: 'Cancelled', group: 'cancelled' },
        ],
      });
    }
    if (url.endsWith('/labels/')) {
      return okJson({
        results: [
          { id: 'lb-extra', name: 'Extra' },
          { id: 'lb-offset', name: 'Offset' },
        ],
      });
    }
    if (url.includes('/work-items/')) {
      return okJson({
        results: [
          {
            id: 'aaaa-1111-2222',
            name: 'Giveaway Anime Winter',
            state: 'st-prog',
            labels: ['lb-extra'],
            project: TEST_PROJECT_ID,
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
            target_date: '2026-12-19',
          },
          {
            id: 'bbbb-3333-4444',
            name: 'Logo Demo Event 2026',
            state: 'st-hold',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
            target_date: '2026-12-21',
          },
          {
            id: 'cccc-5555-6666',
            name: 'Task Lama Sudah Done',
            state: 'st-done',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
            completed_at: '2026-12-15T10:00:00Z',
          },
          {
            id: 'dddd-7777-8888',
            name: 'Task Dibatalkan',
            state: 'st-cancel',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
          },
          {
            id: 'eeee-9999-0000',
            name: 'Task Milik Alice',
            state: 'st-prog',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001' }],
            target_date: '2026-12-18',
          },
        ],
        next_page_results: false,
      });
    }
    return { ok: false, status: 404, async text() { return 'not found'; } };
  };

  const fetched = await planeClient.fetchPlaneTasksForMember({
    planeConfig: {
      apiKey: 'plane_api_test123',
      workspaceSlug: 'demo-workspace',
      projectId: '00000000-0000-4000-8000-000000000000',
    },
    planeUserId: 'aaaaaaaa-0000-4000-8000-000000000002',
    today: '2026-12-18',
    categories: taskModel.DEFAULT_CATEGORIES,
    fetchImpl: fakeFetch,
  });

  assert.equal(fetched.ok, true);
  assert.equal(fetched.tasks.length, 2);
  assert.equal(fetched.tasks[0].title, 'Giveaway Anime Winter');
  assert.equal(fetched.tasks[0].status, 'On Progress');
  assert.equal(fetched.tasks[0].category, 'Extra');
  assert.equal(fetched.tasks[0].deadline, '2026-12-19');
  assert.equal(fetched.tasks[1].title, 'Logo Demo Event 2026');
  assert.equal(fetched.tasks[1].status, 'Blocker');

  // Merge dengan task lokal + catatan manual pada task Plane yang sudah ada
  const localTasks = [
    {
      task_id: 't_local01',
      title: 'Task Manual Lokal',
      category: 'Cover',
      status: 'On Progress',
      deadline: '2026-12-18',
      deadline_time: '16:00',
      notes: 'Manual',
      is_backlog: false,
    },
    {
      task_id: fetched.tasks[1].task_id,
      title: 'Logo Demo Event 2026 (lama)',
      category: 'Offset',
      status: 'On Progress',
      deadline: '2026-12-21',
      deadline_time: '15:00',
      notes: 'Tahan dulu dari lead',
      is_backlog: false,
    },
  ];
  const merged = planeClient.mergePlaneTasksIntoLocal(localTasks, fetched.tasks, { today: '2026-12-18' });
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.updatedCount, 1);
  assert.equal(merged.tasks.length, 3);
  // Auto-sorted: On Progress (18 Des lokal, 19 Des Plane) -> Blocker (21 Des Plane)
  assert.deepEqual(
    merged.tasks.map((item) => item.title),
    ['Task Manual Lokal', 'Giveaway Anime Winter', 'Logo Demo Event 2026']
  );
  // Catatan manual & jam deadline lokal pada task Plane tetap dipertahankan
  assert.equal(merged.tasks[2].notes, 'Tahan dulu dari lead');
  assert.equal(merged.tasks[2].deadline_time, '15:00');

  // savePlaneConfig menyimpan apiKey tanpa merusak config lainnya
  const examplePath = path.resolve(__dirname, '..', 'config.example.json');
  const savedPlane = savePlaneConfig({
    apiKey: 'plane_api_saved999',
    targetDir: dir,
    examplePath,
  });
  assert.equal(savedPlane.ok, true);
  assert.equal(savedPlane.config.plane.apiKey, 'plane_api_saved999');
  assert.equal(savedPlane.config.plane.workspaceSlug, 'your-workspace');
  assert.equal(savedPlane.config.plane.projectId, '00000000-0000-4000-8000-000000000000');
});

test('d2d-client planeClient - Revisi Brief jadi Blocker & task selesai di Plane otomatis Done', async () => {
  assert.equal(planeClient.mapPlaneStateToD2D({ name: 'Revisi Brief', group: 'started' }).status, 'Blocker');
  assert.equal(planeClient.mapPlaneStateToD2D({ name: 'Done', group: 'completed' }).status, 'Done');
  assert.equal(planeClient.mapPlaneStateToD2D({ name: 'In Review', group: 'started' }).status, 'On Progress');

  const issueDoneUtc = '11112222-3333-4444-5555-666677778888';
  const issueDoneOldLocal = '99998888-7777-6666-5555-444433332222';
  const TEST_PROJECT_ID = '00000000-0000-4000-8000-000000000000';
  const fakeFetch = async (url) => {
    const okJson = (data) => ({ ok: true, status: 200, async json() { return data; }, async text() { return JSON.stringify(data); } });
    if (url.endsWith('/states/')) {
      return okJson({
        results: [
          { id: 'st-done', name: 'Done', group: 'completed' },
          { id: 'st-rev', name: 'Revisi Brief', group: 'started' },
        ],
      });
    }
    if (url.endsWith('/labels/')) return okJson({ results: [] });
    if (url.includes('/work-items/')) {
      return okJson({
        results: [
          {
            id: issueDoneUtc,
            name: 'Task Selesai Pagi WIB (UTC kemarin)',
            state: 'st-done',
            project: 'proj-1',
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
            // 2026-12-18 18:30 UTC = 2026-12-19 01:30 WIB (hari ini di Asia/Jakarta!)
            completed_at: '2026-12-18T18:30:00Z',
          },
          {
            id: issueDoneOldLocal,
            name: 'Task Backlog Lokal yang Selesai di Plane',
            state: 'st-done',
            project: 'proj-1',
            assignees: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002' }],
            completed_at: '2026-12-18T10:00:00Z',
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const existingLocalId = planeClient.makePlaneTaskId(issueDoneOldLocal);
  const fetched = await planeClient.fetchPlaneTasksForMember({
    planeConfig: { apiKey: 'plane_api_test', workspaceSlug: 'demo-workspace', projectId: 'proj-1' },
    planeUserId: 'aaaaaaaa-0000-4000-8000-000000000002',
    today: '2026-12-19',
    timeZone: 'Asia/Jakarta',
    existingTaskIds: [existingLocalId],
    fetchImpl: fakeFetch,
  });

  assert.equal(fetched.ok, true);
  assert.equal(fetched.tasks.length, 2);
  assert.ok(fetched.tasks.every((t) => t.status === 'Done'));

  const localBefore = [
    {
      task_id: existingLocalId,
      title: 'Task Backlog Lokal yang Selesai di Plane',
      category: 'D2D / Umum',
      status: 'On Progress',
      is_backlog: true,
    },
  ];
  const merged = planeClient.mergePlaneTasksIntoLocal(localBefore, fetched.tasks, { today: '2026-12-19' });
  assert.equal(merged.completedCount, 1);
  const updatedLocal = merged.tasks.find((t) => t.task_id === existingLocalId);
  assert.equal(updatedLocal.status, 'Done');
  assert.equal(updatedLocal.is_backlog, false);
  assert.equal(updatedLocal.completed_date, '2026-12-19');
});
