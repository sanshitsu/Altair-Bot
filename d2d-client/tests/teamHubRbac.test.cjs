const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createUpdateServer } = require('../server/updateServer.cjs');
const {
  delegateTaskViaHub,
  fetchAuthMe,
  fetchCentralTeamConfig,
  fetchRecapPreview,
  fetchTeamHistory,
  fetchTeamState,
  logoutFromHub,
  pushMemberTasksToHub,
  requestDiscordOtp,
  triggerSendRecapNow,
  updateAttendanceViaHub,
  verifyDiscordOtp,
} = require('../src/teamClient.cjs');
const { loadExternalConfig, mergeCentralTeamConfig } = require('../src/storage.cjs');
const { DEFAULT_PLANE_PROJECT_ID, pushPlaneTaskStatus, resolvePlaneStateForD2DStatus } = require('../src/planeClient.cjs');

const ALICE = { name: 'Alice', discordId: '100000000000000001' };
const BOB = { name: 'Bob', discordId: '100000000000000002' };
const DIANA = { name: 'Diana', discordId: '100000000000000004' };
const EVAN = { name: 'Evan', discordId: '100000000000000005' };

async function loginTestMember(urls, memberObj, deviceName = 'PC-TEST') {
  const req = await requestDiscordOtp(urls, { discordId: memberObj.discordId, deviceName });
  assert.equal(req.ok, true, `requestDiscordOtp(${memberObj.name}) failed: ${req.error}`);
  assert.ok(req.challengeId);
  assert.equal(req.member, memberObj.name);
  assert.match(String(req._testCode || ''), /^\d{6}$/);

  const ver = await verifyDiscordOtp(urls, {
    challengeId: req.challengeId,
    code: req._testCode,
    deviceName,
  });
  assert.equal(ver.ok, true, `verifyDiscordOtp(${memberObj.name}) failed: ${ver.error}`);
  assert.ok(ver.token && ver.token.length >= 64);
  assert.equal(ver.user.name, memberObj.name);
  assert.equal(ver.user.discordId, memberObj.discordId);
  return ver.token;
}

test('PC Server LAN Hub - Discord DM OTP Auth, Anti-Spoof 401, Logout Revocation, RBAC, Delegasi, Attendance & Rekap', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-hub-data-'));
  const clientConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-hub-cfg-'));
  const server = createUpdateServer({
    clientRootDir: path.resolve(__dirname, '..'),
    dataDir,
    port: 0,
    host: '127.0.0.1',
    otpDeliveryMode: 'test-auto',
    logger: { info() {}, error() {} },
  });

  try {
    const { port } = await server.start();
    const urls = [`http://127.0.0.1:${port}`];

    // 0. Anti-Spoof: Tanpa Bearer token (meski memalsukan header X-D2D-Actor-Id = Alice), semua API sensitif WAJIB 401!
    const spoofSave = await pushMemberTasksToHub(urls, {
      actor: ALICE,
      authToken: '',
      targetMember: 'Alice',
      date: '2026-12-19',
      tasks: [{ title: 'Spoofed', category: 'Extra', status: 'Done' }],
    });
    assert.equal(spoofSave.ok, false);
    assert.equal(spoofSave.unauthorized, true);
    assert.equal(spoofSave.statusCode, 401);

    const spoofDelegate = await delegateTaskViaHub(urls, {
      actor: ALICE,
      authToken: 'fake_invalid_token_12345678901234567890123456789012',
      targetMember: 'Evan',
      date: '2026-12-19',
      task: { title: 'Spoofed Delegate', category: 'Cover', status: 'Plan' },
    });
    assert.equal(spoofDelegate.ok, false);
    assert.equal(spoofDelegate.unauthorized, true);
    assert.equal(spoofDelegate.statusCode, 401);

    const spoofRecap = await fetchRecapPreview(urls, {
      actor: ALICE,
      authToken: '',
      mode: 'daily',
      date: '2026-12-19',
    });
    assert.equal(spoofRecap.ok, false);
    assert.equal(spoofRecap.unauthorized, true);
    assert.equal(spoofRecap.statusCode, 401);

    const spoofSendRecap = await triggerSendRecapNow(urls, {
      actor: ALICE,
      authToken: '',
      mode: 'daily',
      date: '2026-12-19',
    });
    assert.equal(spoofSendRecap.ok, false);
    assert.equal(spoofSendRecap.unauthorized, true);
    assert.equal(spoofSendRecap.statusCode, 401);

    // 0b. Login berdasarkan Discord User ID: ID tak valid (400), ID tak terdaftar (404), OTP valid -> langsung resolve akun sendiri
    const invalidIdReq = await requestDiscordOtp(urls, { discordId: 'Alice', deviceName: 'PC-Anon' });
    assert.equal(invalidIdReq.ok, false);
    assert.equal(invalidIdReq.statusCode, 400);

    const unknownIdReq = await requestDiscordOtp(urls, { discordId: '999999999999999999', deviceName: 'PC-Anon' });
    assert.equal(unknownIdReq.ok, false);
    assert.equal(unknownIdReq.statusCode, 404);

    // Format mention <@ID> otomatis dibersihkan menjadi Discord User ID
    const dianaOtpReq = await requestDiscordOtp(urls, { discordId: `<@${DIANA.discordId}>`, deviceName: 'PC-Diana' });
    assert.equal(dianaOtpReq.ok, true);
    assert.equal(dianaOtpReq.member, 'Diana');
    const wrongCode = dianaOtpReq._testCode === '111111' ? '222222' : '111111';
    const wrongVer = await verifyDiscordOtp(urls, { challengeId: dianaOtpReq.challengeId, code: wrongCode });
    assert.equal(wrongVer.ok, false);
    assert.equal(wrongVer.statusCode, 401);

    const dianaVer = await verifyDiscordOtp(urls, { challengeId: dianaOtpReq.challengeId, code: dianaOtpReq._testCode });
    assert.equal(dianaVer.ok, true);
    assert.equal(dianaVer.user.name, 'Diana');
    assert.equal(dianaVer.user.discordId, DIANA.discordId);
    const dianaToken = dianaVer.token;

    // Single-use OTP: replay ditolak
    const replayVer = await verifyDiscordOtp(urls, { challengeId: dianaOtpReq.challengeId, code: dianaOtpReq._testCode });
    assert.equal(replayVer.ok, false);
    assert.equal(replayVer.statusCode, 400);

    // Pastikan raw token TIDAK pernah tersimpan plaintext di disk (hanya SHA-256 hash)
    const sessionsDisk = fs.readFileSync(path.join(dataDir, 'd2d-auth-sessions.json'), 'utf8');
    assert.equal(sessionsDisk.includes(dianaToken), false);

    const dianaMe = await fetchAuthMe(urls, { authToken: dianaToken });
    assert.equal(dianaMe.ok, true);
    assert.equal(dianaMe.user.name, 'Diana');
    assert.equal(dianaMe.user.role, 'member');

    // Login Alice & Bob via Discord User ID masing-masing
    const aliceToken = await loginTestMember(urls, ALICE, 'PC-Alice');
    const bobToken = await loginTestMember(urls, BOB, 'PC-Bob');

    // 1. Central Team Config & Non-Destructive Merge
    const teamCfg = await fetchCentralTeamConfig(urls);
    assert.equal(teamCfg.ok, true);
    assert.ok(teamCfg.configVersion);
    assert.equal(teamCfg.memberRoles.Alice, 'leader');
    assert.equal(teamCfg.memberRoles.Bob, 'co-leader');
    assert.equal(teamCfg.memberRoles.Diana, 'member');
    assert.ok(teamCfg.categories.some((c) => c.parent === 'Digital Design'));

    const existingConfigPath = path.join(clientConfigDir, 'config.json');
    fs.writeFileSync(existingConfigPath, JSON.stringify({
      webhookUrl: 'https://discord.com/api/webhooks/111111111111111111/personalWebhook',
      updateServerUrl: urls[0],
      plane: { apiKey: 'plane_api_personal_secret_999' },
      members: ['Bob'],
      categories: [{ name: 'Lama', color: '#111111' }],
    }), 'utf8');

    const merged = mergeCentralTeamConfig({
      serverConfig: teamCfg,
      existingConfigPath,
      targetDir: clientConfigDir,
    });
    assert.equal(merged.ok, true);
    const reloaded = loadExternalConfig({ searchDirs: [clientConfigDir] });
    assert.equal(reloaded.plane.apiKey, 'plane_api_personal_secret_999');
    assert.equal(reloaded.webhookUrl, 'https://discord.com/api/webhooks/111111111111111111/personalWebhook');
    assert.equal(reloaded.members.length, 5);
    assert.ok(reloaded.categories.some((c) => c.name === 'Single Post Feed'));

    // 2. RBAC dengan Bearer Token: Diana (member) bisa simpan task sendiri, tapi DITOLAK (403) edit task Alice / delegasi / rekap
    const dianaSelf = await pushMemberTasksToHub(urls, {
      actor: DIANA,
      authToken: dianaToken,
      targetMember: 'Diana',
      date: '2026-12-19',
      tasks: [{ task_id: 't_diana1', title: 'Layout Poster Event', category: 'Backdrop Panggung', status: 'Plan' }],
    });
    assert.equal(dianaSelf.ok, true);

    const dianaEditAlice = await pushMemberTasksToHub(urls, {
      actor: DIANA,
      authToken: dianaToken,
      targetMember: 'Alice',
      date: '2026-12-19',
      tasks: [{ title: 'Hack Task', category: 'Extra', status: 'Done' }],
    });
    assert.equal(dianaEditAlice.ok, false);
    assert.equal(dianaEditAlice.forbidden, true);
    assert.equal(dianaEditAlice.statusCode, 403);

    const dianaDelegate = await delegateTaskViaHub(urls, {
      actor: DIANA,
      authToken: dianaToken,
      targetMember: 'Evan',
      date: '2026-12-19',
      task: { title: 'Tidak boleh delegasi', category: 'Cover', status: 'Plan' },
    });
    assert.equal(dianaDelegate.ok, false);
    assert.equal(dianaDelegate.forbidden, true);

    const dianaRecap = await fetchRecapPreview(urls, { actor: DIANA, authToken: dianaToken, mode: 'daily', date: '2026-12-19' });
    assert.equal(dianaRecap.ok, false);
    assert.equal(dianaRecap.forbidden, true);

    const dianaAttOther = await updateAttendanceViaHub(urls, {
      actor: DIANA,
      authToken: dianaToken,
      targetMember: 'Evan',
      date: '2026-12-19',
      status: 'Cuti',
    });
    assert.equal(dianaAttOther.ok, false);
    assert.equal(dianaAttOther.forbidden, true);

    // 3. Leader (Alice) & Co-Leader (Bob) bisa delegasi, edit member lain, atur kehadiran, & rekap
    const aliceDelegate = await delegateTaskViaHub(urls, {
      actor: ALICE,
      authToken: aliceToken,
      targetMember: 'Evan',
      date: '2026-12-19',
      task: {
        title: 'Desain Single Post Promo Akhir Tahun',
        category: 'Single Post Feed',
        status: 'On Progress',
        deadline: '2026-12-20',
      },
    });
    assert.equal(aliceDelegate.ok, true);
    assert.equal(aliceDelegate.task.delegated_by.name, 'Alice');

    const bobSetAtt = await updateAttendanceViaHub(urls, {
      actor: BOB,
      authToken: bobToken,
      targetMember: 'Charlie',
      date: '2026-12-19',
      status: 'Cuti',
    });
    assert.equal(bobSetAtt.ok, true);
    assert.equal(bobSetAtt.attendance, 'Cuti');

    const state = await fetchTeamState(urls, { date: '2026-12-19' });
    assert.equal(state.ok, true);
    assert.equal(state.members.length, 5);
    assert.equal(state.expectedCount, 4); // Charlie Cuti
    const evanState = state.members.find((m) => m.name === 'Evan');
    assert.equal(evanState.tasks.length, 1);
    assert.equal(evanState.tasks[0].delegated_by.name, 'Alice');

    // 4. History & Recap (Daily + Weekly + Send Recap Now + Cooldown)
    const history = await fetchTeamHistory(urls, { member: 'Diana', days: 7 });
    assert.equal(history.ok, true);
    assert.ok(history.availableDates.includes('2026-12-19'));

    const dailyRecap = await fetchRecapPreview(urls, { actor: BOB, authToken: bobToken, mode: 'daily', date: '2026-12-19' });
    assert.equal(dailyRecap.ok, true);
    assert.match(dailyRecap.content, /Charlie: Cuti/);
    assert.doesNotMatch(dailyRecap.content, /DAFTAR MEMBER BELUM MELAPOR[\s\S]*- Charlie/);

    const weeklyRecap = await fetchRecapPreview(urls, { actor: ALICE, authToken: aliceToken, mode: 'weekly', date: '2026-12-19' });
    assert.equal(weeklyRecap.ok, true);
    assert.match(weeklyRecap.content, /REKAP MINGGUAN D2D DIVISI MULTIMEDIA/);
    assert.match(weeklyRecap.content, /PROPORSI BEBAN KERJA PER KATEGORI/);

    const sendNow = await triggerSendRecapNow(urls, { actor: ALICE, authToken: aliceToken, mode: 'daily', date: '2026-12-19' });
    assert.equal(sendNow.ok, true);
    assert.equal(sendNow.queued, true);
    assert.ok(fs.existsSync(path.join(dataDir, 'd2d-recap-trigger.json')));

    // Anti double-send cooldown (429)
    const sendAgain = await triggerSendRecapNow(urls, { actor: ALICE, authToken: aliceToken, mode: 'daily', date: '2026-12-19' });
    assert.equal(sendAgain.ok, false);
    assert.equal(sendAgain.statusCode, 429);

    // 5. Logout mencabut token secara permanen di server -> request selanjutnya 401
    const logoutRes = await logoutFromHub(urls, { authToken: dianaToken });
    assert.equal(logoutRes.ok, true);

    const dianaAfterLogout = await fetchAuthMe(urls, { authToken: dianaToken });
    assert.equal(dianaAfterLogout.ok, false);
    assert.equal(dianaAfterLogout.unauthorized, true);
    assert.equal(dianaAfterLogout.statusCode, 401);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(clientConfigDir, { recursive: true, force: true });
  }
});

test('planeClient 2-arah - resolvePlaneStateForD2DStatus dan PATCH pushPlaneTaskStatus', async () => {
  const states = [
    { id: 'st-todo', name: 'Todo', group: 'unstarted' },
    { id: 'st-prog', name: 'In Progress', group: 'started' },
    { id: 'st-hold', name: 'Blocked / Hold', group: 'started' },
    { id: 'st-done', name: 'Done', group: 'completed' },
  ];
  assert.equal(resolvePlaneStateForD2DStatus('Plan', states).id, 'st-todo');
  assert.equal(resolvePlaneStateForD2DStatus('On Progress', states).id, 'st-prog');
  assert.equal(resolvePlaneStateForD2DStatus('Blocker', states).id, 'st-hold');
  assert.equal(resolvePlaneStateForD2DStatus('Done', states).id, 'st-done');

  const patched = [];
  const fakeFetch = async (url, init = {}) => {
    if (url.includes('/states/')) {
      return { ok: true, status: 200, async json() { return { results: states }; } };
    }
    if (init.method === 'GET' && url.endsWith('/work-items/issue-123/')) {
      return { ok: true, status: 200, async json() { return { id: 'issue-123', project: '00000000-0000-4000-8000-000000000000', assignees: ['plane-user-1'] }; } };
    }
    if (init.method === 'PATCH' && url.includes('/work-items/issue-123/')) {
      patched.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, async json() { return { id: 'issue-123', state: 'st-done' }; } };
    }
    return { ok: false, status: 404, async text() { return 'not found'; } };
  };

  const res = await pushPlaneTaskStatus({
    planeConfig: {
      apiKey: 'plane_api_test123',
      workspaceSlug: 'demo-workspace',
      projectId: '00000000-0000-4000-8000-000000000000',
    },
    planeIssueId: 'issue-123',
    planeUserId: 'plane-user-1',
    status: 'Done',
    fetchImpl: fakeFetch,
    bypassCache: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.planeStateId, 'st-done');
  assert.equal(patched.length, 1);
  assert.equal(patched[0].body.state, 'st-done');
});

test('AuthStore - 5x salah OTP lockout (429) & Bot Altair offline (503)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-auth-edge-'));
  const server = createUpdateServer({
    clientRootDir: path.resolve(__dirname, '..'),
    dataDir,
    port: 0,
    host: '127.0.0.1',
    otpDeliveryMode: 'test-auto',
    logger: { info() {}, error() {} },
  });
  const offlineBotServer = createUpdateServer({
    clientRootDir: path.resolve(__dirname, '..'),
    dataDir: path.join(dataDir, 'offline-bot'),
    port: 0,
    host: '127.0.0.1',
    otpDeliveryMode: 'bot-queue',
    otpDeliveryWaitMs: 400,
    logger: { info() {}, error() {} },
  });

  try {
    const { port } = await server.start();
    const urls = [`http://127.0.0.1:${port}`];
    const req = await requestDiscordOtp(urls, { discordId: EVAN.discordId, deviceName: 'PC-Evan' });
    assert.equal(req.ok, true);
    const badCode = req._testCode === '000000' ? '999999' : '000000';

    for (let i = 1; i <= 4; i += 1) {
      const attempt = await verifyDiscordOtp(urls, { challengeId: req.challengeId, code: badCode });
      assert.equal(attempt.ok, false);
      assert.equal(attempt.statusCode, 401);
    }
    const fifth = await verifyDiscordOtp(urls, { challengeId: req.challengeId, code: badCode });
    assert.equal(fifth.ok, false);
    assert.equal(fifth.statusCode, 429);

    // Setelah lockout, bahkan kode yang benar sudah hangus (400)
    const afterLockout = await verifyDiscordOtp(urls, { challengeId: req.challengeId, code: req._testCode });
    assert.equal(afterLockout.ok, false);
    assert.equal(afterLockout.statusCode, 400);

    // Bot Altair offline -> harus cepat balas 503
    const { port: offPort } = await offlineBotServer.start();
    const offRes = await requestDiscordOtp([`http://127.0.0.1:${offPort}`], { discordId: ALICE.discordId, deviceName: 'PC-Alice' });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.statusCode, 503);
    assert.match(offRes.error || '', /Bot Altair/i);

    // Mode 'auto' (Discord REST API langsung pakai Bot Token): kirim DM instan + jadwalkan auto-delete 5m + langsung hapus saat OTP valid
    const restCalls = [];
    const restDeletes = [];
    const restServer = createUpdateServer({
      clientRootDir: path.resolve(__dirname, '..'),
      dataDir: path.join(dataDir, 'rest-bot'),
      port: 0,
      host: '127.0.0.1',
      otpDeliveryMode: 'auto',
      logger: { info() {}, error() {} },
      fetchImpl: async (url, init = {}) => {
        if ((init.method || 'GET').toUpperCase() === 'DELETE') {
          restDeletes.push(url);
          return { ok: true, status: 204, async json() { return {}; } };
        }
        restCalls.push({ url, body: JSON.parse(init.body || '{}') });
        if (url.endsWith('/users/@me/channels')) {
          return { ok: true, status: 200, async json() { return { id: 'dm-chan-bob' }; } };
        }
        return { ok: true, status: 200, async json() { return { id: 'msg-otp-1' }; } };
      },
    });
    const prevToken = process.env.DISCORD_TOKEN;
    process.env.DISCORD_TOKEN = 'fake_discord_bot_token_for_unit_test';
    try {
      const { port: restPort } = await restServer.start();
      const restRes = await requestDiscordOtp([`http://127.0.0.1:${restPort}`], { discordId: BOB.discordId, deviceName: 'D2D-TestServer' });
      assert.equal(restRes.ok, true);
      assert.equal(restRes.member, 'Bob');
      assert.equal(restCalls.length, 2);
      assert.equal(restCalls[0].body.recipient_id, BOB.discordId);
      assert.match(restCalls[1].url, /\/channels\/dm-chan-bob\/messages$/);

      // Pastikan masuk antrean auto-delete fallback 5 menit & terhapus saat sweep jatuh tempo
      const queuePath = path.join(dataDir, 'rest-bot', 'd2d-dm-autodelete.json');
      assert.ok(fs.existsSync(queuePath));
      const queued = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
      assert.equal(queued.items.length, 1);
      assert.equal(queued.items[0].messageId, 'msg-otp-1');

      const sweep = await restServer.authStore.processDueDmDeletes({ now: Date.now() + 6 * 60 * 1000 });
      assert.equal(sweep.deleted, 1);
      assert.equal(sweep.remaining, 0);
      assert.ok(restDeletes.some((u) => u.endsWith('/channels/dm-chan-bob/messages/msg-otp-1')));
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = prevToken;
      await restServer.stop();
    }
  } finally {
    await server.stop();
    await offlineBotServer.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
