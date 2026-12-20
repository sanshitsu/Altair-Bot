import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { D2DReportStore } from '../src/services/d2dReports.js';
import {
  D2D_LAUNCHER_FOOTER,
  D2D_LAUNCHER_FOOTER_V1,
  backfillD2DWebhookMessages,
  isD2DLauncherWebhookMessage,
  syncD2DWebhookMessage,
} from '../src/services/d2dWebhookSync.js';
import { deliverD2DRecap } from '../src/services/d2dRecap.js';
import {
  generateD2DPlaintextRecap,
  sanitizePlaintextForNotepad,
} from '../src/services/d2dPlaintextRecap.js';
import { deliverD2DDeadlineReminders } from '../src/services/d2dDeadlineReminder.js';
import { handleD2DLauncherRequest } from '../src/services/d2dLauncher.js';
import { onMessageCreate } from '../src/events/messageCreate.js';
import { rekapD2DCommand } from '../src/commands/d2dRecap.js';

const noLog = { info() {}, warn() {}, error() {}, debug() {} };
const fixedNow = () => new Date('2026-12-18T16:30:00+07:00');
const guildId = '200000000000000001';
const channelId = '300000000000000003';

function makeV2WebhookMessage({
  id = '1580000000000000010',
  webhookId = '999888777666555444',
  msgChannelId = channelId,
  footer = `${D2D_LAUNCHER_FOOTER} | uid:100000000000000002`,
  member = 'Bob',
  tanggal = '2026-12-18',
  selesai = '- **[Offset]** Finalisasi KV Nataru · `#t_done1`\n  ↳ Catatan: Approved',
  onProgress = '- **[Singpost]** Revisi bumper animasi · `DL: 2026-12-19 18:00` · `Backlog` · `#t_prog2`',
  blocker = '- **[Cover]** Revisi cover buku · `DL: 2026-12-18 17:00` · `#t_blk3`\n  ↳ Catatan: Menunggu revisi copy dari marketing',
} = {}) {
  const fields = [
    { name: 'Member', value: member },
    { name: 'Tanggal', value: tanggal },
    ...(selesai ? [{ name: 'Selesai', value: selesai }] : []),
    ...(onProgress ? [{ name: 'On Progress', value: onProgress }] : []),
    ...(blocker ? [{ name: 'Blocker', value: blocker }] : []),
  ];
  return {
    id,
    guildId,
    channelId: msgChannelId,
    webhookId,
    system: false,
    author: { id: webhookId, bot: true, username: 'D2D Multimedia' },
    createdTimestamp: fixedNow().getTime(),
    embeds: [
      {
        title: `Laporan D2D — ${member}`,
        fields,
        footer: { text: footer },
      },
    ],
  };
}

test('d2dWebhookSync - menerima webhook V2 terstruktur & V1 legacy, serta update tanpa duplikasi', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-webhook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });

  // Tolak webhook tidak resmi atau channel lain atau footer salah
  assert.equal(isD2DLauncherWebhookMessage(makeV2WebhookMessage({ webhookId: '111111111111111111' }), {
    channelId,
    allowedWebhookIds: ['999888777666555444'],
  }), false);
  assert.equal(isD2DLauncherWebhookMessage(makeV2WebhookMessage({ msgChannelId: '111111111111111111' }), {
    channelId,
    allowedWebhookIds: ['999888777666555444'],
  }), false);
  assert.equal(isD2DLauncherWebhookMessage(makeV2WebhookMessage({ footer: 'OTHER_FOOTER' }), {
    channelId,
    allowedWebhookIds: ['999888777666555444'],
  }), false);
  // Terima V1 legacy footer juga
  assert.equal(isD2DLauncherWebhookMessage(makeV2WebhookMessage({ footer: D2D_LAUNCHER_FOOTER_V1 }), {
    channelId,
    allowedWebhookIds: ['999888777666555444'],
  }), true);

  // Sinkron create V2
  const emittedEvents = [];
  const created = await syncD2DWebhookMessage(makeV2WebhookMessage(), {
    store,
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    guildId,
    now: fixedNow,
    loggerInstance: noLog,
    emitLauncherEvent: (event) => emittedEvents.push(event),
  });
  assert.equal(created.handled, true);
  assert.equal(created.userId, '100000000000000002');
  assert.equal(created.name, 'Bob');
  assert.equal(created.report.submitted, true);
  assert.equal(created.report.source, 'd2d-launcher');
  assert.equal(created.report.tasks.length, 3);

  const progTask = created.report.tasks.find((item) => item.task_id === 't_prog2');
  assert.equal(progTask.category, 'Singpost');
  assert.equal(progTask.status, 'On Progress');
  assert.equal(progTask.deadline, '2026-12-19');
  assert.equal(progTask.deadline_time, '18:00');
  assert.equal(progTask.is_backlog, true);

  const blkTask = created.report.tasks.find((item) => item.task_id === 't_blk3');
  assert.equal(blkTask.category, 'Cover');
  assert.equal(blkTask.status, 'Blocker');
  assert.equal(blkTask.deadline, '2026-12-18');
  assert.equal(blkTask.notes, 'Menunggu revisi copy dari marketing');

  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0].isUpdate, false);

  // Sinkron edit (PATCH / messageUpdate): task blocker diubah jadi Done -> tidak duplikat
  const edited = await syncD2DWebhookMessage(makeV2WebhookMessage({
    selesai: '- **[Offset]** Finalisasi KV Nataru · `#t_done1`\n- **[Cover]** Revisi cover buku · `DL: 2026-12-18 17:00` · `#t_blk3`\n  ↳ Catatan: Selesai dikirim',
    onProgress: '- **[Singpost]** Revisi bumper animasi · `DL: 2026-12-19 18:00` · `Backlog` · `#t_prog2`',
    blocker: '',
  }), {
    store,
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    guildId,
    now: fixedNow,
    loggerInstance: noLog,
    emitLauncherEvent: (event) => emittedEvents.push(event),
    isUpdate: true,
  });
  assert.equal(edited.handled, true);
  assert.equal(edited.updated, true);
  assert.equal(emittedEvents[1].isUpdate, true);

  const bob = store.getReportsForDate(guildId, '2026-12-18').find((item) => item.name === 'Bob');
  assert.equal(bob.tasks.filter((item) => item.status === 'Done').length, 2);
  assert.equal(bob.tasks.find((item) => item.task_id === 't_blk3').status, 'Done');
});

test('d2dDeadlineReminder - mengirim pengingat H-1, Hari-H, Overdue dengan @mention, anti-spam, dan auto-stop saat Done', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = () => new Date('2026-12-18T09:30:00+07:00');
  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now,
    loggerInstance: noLog,
  });

  // Bob memiliki 3 task aktif: Overdue (17 Des), Hari-H (18 Des), H-1 (19 Des), + 1 task jauh (25 Des) + 1 Done (18 Des)
  store.upsertWebhookReport(guildId, {
    member: 'Bob',
    discordUserId: '100000000000000002',
    dateKey: '2026-12-18',
    tasks: [
      { task_id: 't_over', title: 'Cetak brosur telat', category: 'Offset', status: 'Blocker', deadline: '2026-12-17', notes: 'Mesin antre' },
      { task_id: 't_today', title: 'Banner promo hari ini', category: 'Cover', status: 'On Progress', deadline: '2026-12-18', deadline_time: '17:00' },
      { task_id: 't_h1', title: 'Singpost besok', category: 'Singpost', status: 'On Progress', deadline: '2026-12-19', deadline_time: '18:00' },
      { task_id: 't_far', title: 'Task minggu depan', category: 'Extra', status: 'On Progress', deadline: '2026-12-25' },
      { task_id: 't_done', title: 'Sudah selesai hari ini', category: 'Offset', status: 'Done', deadline: '2026-12-18' },
    ],
    webhookMessageId: '1580000000000000500',
  });

  const sentMessages = [];
  const fakeClient = {
    channels: {
      async fetch(id) {
        return {
          id,
          guildId,
          isTextBased: () => true,
          async send(payload) {
            sentMessages.push(payload);
            return { id: `rem-${sentMessages.length}` };
          },
        };
      },
    },
  };

  // Run #1 (09:30 WIB): kirim pengingat untuk 3 task (overdue, h-0, h-1), abaikan task jauh & Done
  const firstRun = await deliverD2DDeadlineReminders(fakeClient, {
    guildId,
    channelId,
    reportStore: store,
    timeZone: 'Asia/Jakarta',
    now,
    loggerInstance: noLog,
  });
  assert.equal(firstRun.sent, true);
  assert.equal(firstRun.remindedCount, 3);
  assert.deepEqual(firstRun.mentionedUserIds, ['100000000000000002']);
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].content, /<@100000000000000002>/);
  assert.deepEqual(sentMessages[0].allowedMentions.users, ['100000000000000002']);
  const embedFields = sentMessages[0].embeds[0].toJSON().fields;
  assert.equal(embedFields.length, 3);
  assert.match(embedFields[0].name, /Overdue/);
  assert.match(embedFields[1].name, /Hari Ini/);
  assert.match(embedFields[2].name, /H-1/);

  // Run #2 di hari yang sama (15:30 WIB): anti-spam mencegah kirim ulang untuk tahap yang sama
  const secondRun = await deliverD2DDeadlineReminders(fakeClient, {
    guildId,
    channelId,
    reportStore: store,
    timeZone: 'Asia/Jakarta',
    now: () => new Date('2026-12-18T15:30:00+07:00'),
    loggerInstance: noLog,
  });
  assert.equal(secondRun.sent, false);
  assert.equal(secondRun.remindedCount, 0);
  assert.equal(secondRun.skippedCount, 3);
  assert.equal(sentMessages.length, 1);

  // Auto-stop: Bob menandai semua task kritis sebagai Done lalu Update Laporan
  store.upsertWebhookReport(guildId, {
    member: 'Bob',
    discordUserId: '100000000000000002',
    dateKey: '2026-12-18',
    tasks: [
      { task_id: 't_over', title: 'Cetak brosur telat', category: 'Offset', status: 'Done', deadline: '2026-12-17' },
      { task_id: 't_today', title: 'Banner promo hari ini', category: 'Cover', status: 'Done', deadline: '2026-12-18' },
      { task_id: 't_h1', title: 'Singpost besok', category: 'Singpost', status: 'Done', deadline: '2026-12-19' },
    ],
    webhookMessageId: '1580000000000000500',
  });

  // Hari berikutnya (2026-12-19): tidak ada pengingat sama sekali karena sudah Done
  const nextDayRun = await deliverD2DDeadlineReminders(fakeClient, {
    guildId,
    channelId,
    reportStore: store,
    timeZone: 'Asia/Jakarta',
    now: () => new Date('2026-12-19T09:30:00+07:00'),
    loggerInstance: noLog,
  });
  assert.equal(nextDayRun.sent, false);
  assert.equal(nextDayRun.remindedCount, 0);
});

test('onMessageCreate - meneruskan pesan webhook ke syncD2DWebhook tanpa masuk ke pipeline chat', async () => {
  let called = false;
  let chatCalled = false;
  await onMessageCreate(makeV2WebhookMessage(), {
    syncD2DWebhook: async () => {
      called = true;
      return { handled: true };
    },
    handle: async () => {
      chatCalled = true;
    },
  });
  assert.equal(called, true);
  assert.equal(chatCalled, false);
});

test('d2dPlaintextRecap - menyertakan [Kategori], [Status], Notes, Deadline mepet/overdue tanpa Rencana Besok & 0 Markdown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-recap-txt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });

  // Bob melapor via D2D Launcher V2 dengan kategori, blocker notes, dan deadline
  store.upsertWebhookReport(guildId, {
    member: 'Bob',
    discordUserId: '100000000000000002',
    dateKey: '2026-12-18',
    tasks: [
      { task_id: 't_1', title: 'Finalisasi KV Nataru', category: 'Offset', status: 'Done', deadline: null, notes: '' },
      { task_id: 't_2', title: 'Animasi bumper akhir tahun', category: 'Singpost', status: 'On Progress', deadline: '2026-12-19', notes: 'Render 60%' },
      { task_id: 't_3', title: 'Revisi cover katalog', category: 'Cover', status: 'Blocker', deadline: '2026-12-17', notes: 'File font baru belum dikirim tim brand' },
    ],
    webhookMessageId: '1580000000000000100',
  });
  // Alice melapor via Discord
  store.addSubTasks(guildId, '100000000000000001', 'Alice', 'done', 'Extra', 'Desain carousel promo');
  store.markSubmitted(guildId, '100000000000000001', 'Alice', '2026-12-18', { source: 'discord' });

  const fakeGenerate = async () => ({
    text: '## Ringkasan\n- **2 dari 5 member** Multimedia telah melapor hari ini.\n- Fokus utama: `KV Nataru` dan *carousel promo*.\n- Blocker: __File font baru__ belum diterima Bob (overdue).',
  });

  const exportsDir = path.join(dir, 'exports', 'd2d');
  const recap = await generateD2DPlaintextRecap({
    guildId,
    dateKey: '2026-12-18',
    store,
    generate: fakeGenerate,
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    exportsDir,
    loggerInstance: noLog,
  });

  assert.equal(recap.usedAi, true);
  assert.equal(recap.submittedCount, 2);
  assert.equal(recap.totalMembers, 5);
  assert.deepEqual(recap.missingMembers, ['Charlie', 'Diana', 'Evan']);
  assert.equal(path.basename(recap.filePath), 'D2D_Multimedia_2026-12-18.txt');
  assert.equal(fs.existsSync(recap.filePath), true);

  const fileContent = fs.readFileSync(recap.filePath, 'utf8');
  assert.ok(fileContent.includes('\r\n'), 'harus memakai line ending CRLF Windows');
  assert.match(fileContent, /LAPORAN D2D DIVISI MULTIMEDIA - Jumat, 18 Desember 2026/);
  assert.match(fileContent, /RINGKASAN EKSEKUTIF/);
  assert.match(fileContent, /SOROTAN DEADLINE MEPET \/ OVERDUE/);
  assert.match(fileContent, /\[Cover\] \[Blocker\] Revisi cover katalog \(OVERDUE 1 HARI - DL: 17 Des\) - Catatan: File font baru belum dikirim tim brand/);
  assert.match(fileContent, /\[Singpost\] \[On Progress\] Animasi bumper akhir tahun \(DEADLINE BESOK - DL: 19 Des\)/);
  assert.match(fileContent, /\[Offset\] \[Done\] Finalisasi KV Nataru/);
  assert.doesNotMatch(fileContent, /Rencana Besok/i);
  assert.ok(!/(\*\*|##|__|```|`)/.test(fileContent), 'tidak boleh ada simbol Markdown tersisa');
  assert.equal(sanitizePlaintextForNotepad('**Halo** ## _dunia_ `kode`'), 'Halo dunia kode');
});

test('d2dLauncher & /rekap-d2d - mendukung d2d:monitor, d2d:recap-txt, d2d:recap-now, dan lampiran slash command', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });
  store.upsertWebhookReport(guildId, {
    member: 'Charlie',
    dateKey: '2026-12-18',
    tasks: [
      { task_id: 'k_1', title: 'Layout katalog cetak', category: 'Offset', status: 'Done' },
      { task_id: 'k_2', title: 'Proofing warna CMYK', category: 'Single Print', status: 'On Progress', deadline: '2026-12-19' },
    ],
    webhookMessageId: '1580000000000000200',
  });

  const exportsDir = path.join(dir, 'exports', 'd2d');
  const monitorBefore = await handleD2DLauncherRequest({}, { command: 'd2d:monitor', dateKey: '2026-12-18' }, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    guildId,
    exportsDir,
  });
  assert.equal(monitorBefore.ok, true);
  assert.equal(monitorBefore.submittedCount, 1);
  assert.equal(monitorBefore.recapFileExists, false);
  const charlieReport = monitorBefore.teamReports.find((r) => r.name === 'Charlie');
  assert.equal(charlieReport.tasks.length, 2);

  const recapResult = await handleD2DLauncherRequest({}, { command: 'd2d:recap-txt', dateKey: '2026-12-18' }, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    guildId,
    exportsDir,
    generate: async () => ({ text: '- 1/5 member melapor. Fokus pada layout katalog cetak.' }),
  });
  assert.equal(recapResult.ok, true);
  assert.equal(recapResult.recapFileExists, true);

  let editedPayload = null;
  const fakeInteraction = {
    guildId,
    options: { getString: () => '2026-12-18' },
    async deferReply() {},
    async editReply(payload) { editedPayload = payload; },
  };
  await rekapD2DCommand.execute(fakeInteraction, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    exportsDir,
    generate: async () => ({ text: '- Ringkasan singkat 1/5 member.' }),
  });
  assert.ok(editedPayload);
  assert.equal(editedPayload.files.length, 1);
  assert.equal(editedPayload.files[0].name, 'D2D_Multimedia_2026-12-18.txt');

  // Rekap langsung via Altair Launcher (d2d:recap-now) tanpa menunggu pukul 09.30
  const sentDms = [];
  const fakeClient = {
    users: {
      async fetch(id) {
        return {
          id,
          async send(payload) {
            sentDms.push({ id, payload });
            return { id: `dm-${sentDms.length}` };
          },
        };
      },
    },
  };
  const immediateRecap = await handleD2DLauncherRequest(fakeClient, {
    command: 'd2d:recap-now',
    dateKey: '2026-12-18',
  }, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    guildId,
    recapDmUserIds: ['100000000000000002'],
    exportsDir,
    generate: async () => ({ text: '- 1/5 member melapor. Rekap dikirim langsung.' }),
  });
  assert.equal(immediateRecap.ok, true);
  assert.equal(immediateRecap.deliveredCount, 1);
  assert.equal(sentDms.length, 1);
  assert.match(sentDms[0].payload.content, /Rekap langsung/);
  assert.equal(sentDms[0].payload.files.length, 1);

  const resentRecap = await handleD2DLauncherRequest(fakeClient, {
    command: 'd2d:recap-now',
    dateKey: '2026-12-18',
    resend: true,
  }, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    guildId,
    recapDmUserIds: ['100000000000000002'],
    exportsDir,
    generate: async () => ({ text: '- Rekap ulang langsung.' }),
  });
  assert.equal(resentRecap.ok, true);
  assert.equal(resentRecap.deliveredCount, 1);
  assert.equal(sentDms.length, 2);

  let dmReplyPayload = null;
  const fakeDmInteraction = {
    guildId,
    client: fakeClient,
    options: {
      getString: () => '2026-12-18',
      getBoolean: (name) => name === 'kirim_dm',
    },
    async deferReply() {},
    async editReply(payload) { dmReplyPayload = payload; },
  };
  await rekapD2DCommand.execute(fakeDmInteraction, {
    store,
    now: fixedNow,
    timeZone: 'Asia/Jakarta',
    exportsDir,
    recipientUserIds: ['100000000000000002'],
    generate: async () => ({ text: '- Rekap via slash command + DM.' }),
  });
  assert.ok(dmReplyPayload);
  assert.match(dmReplyPayload.content, /Rekap langsung terkirim ke 1 penerima DM/);
  assert.equal(sentDms.length, 3);
});

test('backfillD2DWebhookMessages - menyinkronkan laporan offline, mendeteksi edit, idempoten, dan tidak menimpa data lebih baru', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });

  // Diana sudah submit lebih baru lewat Discord /d2d pada 16:00 WIB -> tidak boleh ditimpa webhook lama jam 14:00 WIB
  const dianaOlderMs = new Date('2026-12-18T14:00:00+07:00').getTime();
  const dianaNewerDate = () => new Date('2026-12-18T16:00:00+07:00');
  const origNow = store.now;
  store.now = dianaNewerDate;
  store.addSubTasks(guildId, '100000000000000004', 'Diana', 'done', 'Extra', 'Versi terbaru dari Discord');
  store.markSubmitted(guildId, '100000000000000004', 'Diana', '2026-12-18', { source: 'discord' });
  store.now = origNow;

  const bobMsg = makeV2WebhookMessage({
    id: '1580000000000000901',
    member: 'Bob',
    footer: `${D2D_LAUNCHER_FOOTER} | uid:100000000000000002`,
    tanggal: '2026-12-18',
    selesai: '- **[Offset]** Cetak brosur offline · `#t_off1`',
    onProgress: '- **[Cover]** Revisi banner · `DL: 2026-12-18 18:00` · `#t_off2`',
    blocker: '',
  });
  bobMsg.createdTimestamp = new Date('2026-12-18T15:00:00+07:00').getTime();
  bobMsg.editedTimestamp = null;

  const dianaOldWebhook = makeV2WebhookMessage({
    id: '1580000000000000900',
    member: 'Diana',
    footer: `${D2D_LAUNCHER_FOOTER} | uid:100000000000000004`,
    tanggal: '2026-12-18',
    selesai: '- **[Offset]** Versi lama webhook · `#t_old_r`',
    onProgress: '',
    blocker: '',
  });
  dianaOldWebhook.createdTimestamp = dianaOlderMs;
  dianaOldWebhook.editedTimestamp = null;

  const nonWebhookMsg = {
    id: '1580000000000000902',
    guildId,
    channelId,
    webhookId: null,
    createdTimestamp: new Date('2026-12-18T15:30:00+07:00').getTime(),
    embeds: [],
  };

  let fetchedMessages = [nonWebhookMsg, bobMsg, dianaOldWebhook];
  const fakeClient = {
    channels: {
      async fetch(id) {
        return {
          id,
          guildId,
          isTextBased: () => true,
          messages: {
            async fetch() {
              return new Map(fetchedMessages.map((m) => [m.id, m]));
            },
          },
        };
      },
    },
  };

  // Run #1: Bob tersinkron, Diana dilewati karena data lokal lebih baru, non-webhook diabaikan
  const run1 = await backfillD2DWebhookMessages(fakeClient, {
    store,
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    guildId,
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });
  assert.equal(run1.ok, true);
  assert.equal(run1.scannedCount, 3);
  assert.equal(run1.matchedCount, 2);
  assert.equal(run1.syncedCount, 1);
  assert.equal(run1.updatedCount, 0);
  assert.equal(run1.skippedCount, 1);

  const afterRun1 = store.getReportsForDate(guildId, '2026-12-18');
  const bobAfter1 = afterRun1.find((r) => r.name === 'Bob');
  const dianaAfter1 = afterRun1.find((r) => r.name === 'Diana');
  assert.equal(bobAfter1.submitted, true);
  assert.equal(bobAfter1.tasks.length, 2);
  assert.equal(dianaAfter1.source, 'discord');
  assert.match(dianaAfter1.tasks[0].title, /Versi terbaru dari Discord/);

  // Run #2 (idempoten): tidak menyinkronkan ulang pesan yang sama
  const run2 = await backfillD2DWebhookMessages(fakeClient, {
    store,
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    guildId,
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });
  assert.equal(run2.syncedCount, 0);
  assert.equal(run2.updatedCount, 0);
  assert.equal(run2.skippedCount, 2);

  // Bob mengedit laporan webhook saat bot offline (editedTimestamp lebih baru -> status berubah ke Done)
  const bobEdited = makeV2WebhookMessage({
    id: '1580000000000000901',
    member: 'Bob',
    footer: `${D2D_LAUNCHER_FOOTER} | uid:100000000000000002`,
    tanggal: '2026-12-18',
    selesai: '- **[Offset]** Cetak brosur offline · `#t_off1`\n- **[Cover]** Revisi banner · `DL: 2026-12-18 18:00` · `#t_off2`',
    onProgress: '',
    blocker: '',
  });
  bobEdited.createdTimestamp = bobMsg.createdTimestamp;
  bobEdited.editedTimestamp = new Date('2026-12-18T16:20:00+07:00').getTime();
  fetchedMessages = [nonWebhookMsg, bobEdited, dianaOldWebhook];

  const run3 = await backfillD2DWebhookMessages(fakeClient, {
    store,
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    guildId,
    timeZone: 'Asia/Jakarta',
    now: fixedNow,
    loggerInstance: noLog,
  });
  assert.equal(run3.syncedCount, 0);
  assert.equal(run3.updatedCount, 1);
  const bobAfter3 = store.getReportsForDate(guildId, '2026-12-18').find((r) => r.name === 'Bob');
  assert.equal(bobAfter3.tasks.filter((item) => item.status === 'Done').length, 2);
});

test('deliverD2DRecap - otomatis backfill laporan webhook offline sebelum mengirim rekap DM, dan tetap jalan jika backfill gagal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-recap-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now: () => new Date('2026-12-19T09:30:00+07:00'),
    loggerInstance: noLog,
  });

  // Evan submit tanggal 2026-12-18 saat bot offline -> hanya ada di riwayat channel Discord
  const evanOfflineMsg = makeV2WebhookMessage({
    id: '1580000000000000950',
    member: 'Evan',
    footer: `${D2D_LAUNCHER_FOOTER} | uid:100000000000000005`,
    tanggal: '2026-12-18',
    selesai: '- **[Single Print]** Finalisasi desain standee · `#t_fat1`',
    onProgress: '',
    blocker: '',
  });
  evanOfflineMsg.createdTimestamp = new Date('2026-12-18T17:15:00+07:00').getTime();

  const sentDms = [];
  const fakeClient = {
    channels: {
      async fetch(id) {
        return {
          id,
          guildId,
          isTextBased: () => true,
          messages: {
            async fetch() {
              return [evanOfflineMsg];
            },
          },
        };
      },
    },
    users: {
      async fetch(id) {
        return {
          id,
          async send(payload) {
            sentDms.push({ id, payload });
            return { id: `dm-${sentDms.length}` };
          },
        };
      },
    },
  };

  const delivery = await deliverD2DRecap(fakeClient, {
    guildId,
    dateKey: '2026-12-18',
    force: true,
    reportStore: store,
    recipientUserIds: ['100000000000000002'],
    channelId,
    allowedWebhookIds: ['999888777666555444'],
    timeZone: 'Asia/Jakarta',
    now: () => new Date('2026-12-19T09:30:00+07:00'),
    exportsDir: path.join(dir, 'exports'),
    loggerInstance: noLog,
  });

  assert.equal(delivery.deliveredCount, 1);
  assert.equal(delivery.submittedCount, 1);
  assert.ok(!delivery.missingMembers.includes('Evan'), 'Evan harus ikut terekap setelah backfill');
  assert.match(delivery.recapContent, /Finalisasi desain standee/);

  // Simulasi backfill melempar error -> rekap DM tetap terkirim memakai data tersimpan
  const fallbackDelivery = await deliverD2DRecap(fakeClient, {
    guildId,
    dateKey: '2026-12-18',
    force: true,
    resend: true,
    reportStore: store,
    recipientUserIds: ['100000000000000002'],
    channelId,
    timeZone: 'Asia/Jakarta',
    now: () => new Date('2026-12-19T09:30:00+07:00'),
    exportsDir: path.join(dir, 'exports'),
    backfillWebhooks: async () => {
      throw new Error('Missing Access');
    },
    loggerInstance: noLog,
  });
  assert.equal(fallbackDelivery.deliveredCount, 1);
  assert.equal(sentDms.length, 2);
});
