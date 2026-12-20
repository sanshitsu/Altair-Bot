import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { D2DReportStore } from '../src/services/d2dReports.js';
import { deliverD2DOverdueDmReminders } from '../src/services/d2dDeadlineReminder.js';
import {
  generateD2DPlaintextRecap,
  generateD2DWeeklyPlaintextRecap,
} from '../src/services/d2dPlaintextRecap.js';
import { deliverD2DRecap } from '../src/services/d2dRecap.js';
import { parseD2DWebhookEmbed } from '../src/services/d2dWebhookSync.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-final-'));
}

test('deliverD2DOverdueDmReminders - kirim DM untuk overdue > 1 hari, skip <= 1 hari, dan anti-spam 1x/hari', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = () => new Date('2026-12-19T02:00:00Z'); // 09:00 WIB
  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    now,
    timeZone: 'Asia/Jakarta',
  });

  store.upsertWebhookReport('guild-1', {
    member: 'Bob',
    discordUserId: '100000000000000002',
    dateKey: '2026-12-19',
    tasks: [
      {
        task_id: 't_late2',
        title: 'Revisi Packaging Box',
        category: 'Dus Kemasan (Packaging Box)',
        status: 'On Progress',
        deadline: '2026-12-17', // H-2 (lewat 2 hari -> HARUS DM)
        deadline_time: '18:00',
      },
      {
        task_id: 't_late1',
        title: 'Banner Kemarin',
        category: 'X-Banner / Roll-up Banner',
        status: 'On Progress',
        deadline: '2026-12-18', // H-1 (lewat 1 hari -> TIDAK DM overdue > 1 hari)
        deadline_time: '18:00',
      },
      {
        task_id: 't_done_old',
        title: 'Task Selesai',
        category: 'Cover',
        status: 'Done',
        deadline: '2026-12-15',
      },
    ],
  });

  const sentDms = [];
  const fakeClient = {
    users: {
      async fetch(uid) {
        return {
          id: uid,
          async send(payload) {
            sentDms.push({ uid, payload });
            return { id: `dm-${sentDms.length}` };
          },
        };
      },
    },
  };

  const first = await deliverD2DOverdueDmReminders(fakeClient, {
    guildId: 'guild-1',
    channelId: null,
    reportStore: store,
    now,
    backfillWebhooks: null,
  });

  assert.equal(first.sentCount, 1);
  assert.equal(first.remindedTaskCount, 1);
  assert.deepEqual(first.deliveredUserIds, ['100000000000000002']);
  assert.equal(sentDms.length, 1);
  assert.match(sentDms[0].payload.embeds[0].data.description, /Revisi Packaging Box/);
  assert.doesNotMatch(sentDms[0].payload.embeds[0].data.description, /Banner Kemarin/);

  // Jalankan kedua kali di hari yang sama -> anti-spam (0 DM terkirim)
  const second = await deliverD2DOverdueDmReminders(fakeClient, {
    guildId: 'guild-1',
    channelId: null,
    reportStore: store,
    now,
    backfillWebhooks: null,
  });
  assert.equal(second.sentCount, 0);
  assert.equal(sentDms.length, 1);
});

test('attendance + status Plan + Weekly Recap (.txt) dengan proporsi kategori & blocker > 2 hari', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = () => new Date('2026-12-19T05:00:00Z');
  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    now,
    timeZone: 'Asia/Jakarta',
  });

  // Set Charlie Cuti
  store.setMemberAttendance('guild-1', '100000000000000003', 'Charlie', 'Cuti', '2026-12-19');

  // Alice lapor dengan status Plan + Done + Blocker mengendap 4 hari
  store.upsertWebhookReport('guild-1', {
    member: 'Alice',
    discordUserId: '100000000000000001',
    dateKey: '2026-12-19',
    tasks: [
      {
        task_id: 't_plan1',
        title: 'Konsep Campaign Tahun Baru',
        category: 'Campaign / Pre-Order Launch',
        status: 'Plan',
      },
      {
        task_id: 't_done1',
        title: 'Single Post Rilis Figure',
        category: 'Single Post Feed',
        status: 'Done',
      },
      {
        task_id: 't_blk_old',
        title: 'Approval Die-Cut Packaging Box',
        category: 'Dus Kemasan (Packaging Box)',
        status: 'Blocker',
        blocker_since: '2026-12-15',
        origin_date: '2026-12-15',
        notes: 'Menunggu konfirmasi vendor cetak',
      },
    ],
  });

  const daily = await generateD2DPlaintextRecap({
    guildId: 'guild-1',
    dateKey: '2026-12-19',
    store,
    allowAi: false,
    exportsDir: path.join(dir, 'exports'),
    now,
  });

  assert.match(daily.content, /\[Plan\] Konsep Campaign Tahun Baru/);
  assert.match(daily.content, /STATUS KEHADIRAN \(IZIN \/ CUTI \/ SAKIT \/ LIBUR\)/);
  assert.match(daily.content, /- Charlie: Cuti/);
  assert.ok(!daily.missingMembers.includes('Charlie'));

  const weekly = await generateD2DWeeklyPlaintextRecap({
    guildId: 'guild-1',
    dateKey: '2026-12-19',
    store,
    exportsDir: path.join(dir, 'exports'),
    now,
  });

  assert.equal(weekly.staleBlockerCount, 1);
  assert.match(weekly.content, /REKAP MINGGUAN D2D DIVISI MULTIMEDIA/);
  assert.match(weekly.content, /Alice: 1 task selesai/);
  assert.match(weekly.content, /Charlie: 0 task selesai .*Cuti 1h/);
  assert.match(weekly.content, /Digital Design > Single Post Feed/);
  assert.match(weekly.content, /Approval Die-Cut Packaging Box \(Mengendap 4 hari sejak 2026-12-15\)/);
  assert.doesNotMatch(weekly.content, /\*\*|```|##/);
});

test('parseD2DWebhookEmbed membaca status Plan dan deliverD2DRecap alsoSendToChannel mengirim ke Channel + DM', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const parsed = parseD2DWebhookEmbed({
    fields: [
      { name: 'Member', value: 'Bob' },
      { name: 'Tanggal', value: '2026-12-19' },
      { name: 'Plan', value: '- **[Single Post Feed]** Draft Postingan · `#t_p1`' },
    ],
    footer: { text: 'D2D_LAUNCHER_V2 | uid:100000000000000002' },
  });
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].status, 'Plan');
  assert.equal(parsed.tasks[0].category, 'Single Post Feed');

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    now: () => new Date('2026-12-19T05:00:00Z'),
  });
  store.upsertWebhookReport('guild-1', {
    member: 'Bob',
    discordUserId: '100000000000000002',
    dateKey: '2026-12-19',
    tasks: parsed.tasks,
  });

  let channelSent = 0;
  let dmSent = 0;
  const fakeClient = {
    channels: {
      async fetch() {
        return {
          isTextBased: () => true,
          async send() { channelSent += 1; return { id: 'ch-msg-1' }; },
        };
      },
    },
    users: {
      async fetch() {
        return {
          async send() { dmSent += 1; return { id: 'dm-msg-1' }; },
        };
      },
    },
  };

  const delivery = await deliverD2DRecap(fakeClient, {
    guildId: 'guild-1',
    dateKey: '2026-12-19',
    force: true,
    resend: true,
    manual: true,
    alsoSendToChannel: true,
    reportStore: store,
    recipientUserIds: ['100000000000000001', '100000000000000002'],
    channelId: 'ch-d2d',
    exportsDir: path.join(dir, 'exports'),
    backfillWebhooks: null,
  });

  assert.equal(channelSent, 1);
  assert.equal(dmSent, 2);
  assert.equal(delivery.channelMessageId, 'ch-msg-1');
  assert.equal(delivery.deliveredCount, 2);
});
