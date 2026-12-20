import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildD2DRecapEmbeds,
  buildD2DReportEmbed,
  D2DReportStore,
  getPreviousD2DDate,
  getCurrentD2DDateKey,
  isD2DLateSubmissionOpen,
  isWithinD2DWorkHours,
  parseD2DTasks,
} from '../src/services/d2dReports.js';

const memberId = '100000000000000001';
const noLog = { warn() {}, info() {}, error() {} };
const fixedDate = () => new Date('2026-12-02T09:00:00+07:00');

test('D2D store - mengelola task terstruktur 1-list tanpa kolom Besok', () => {
  const store = new D2DReportStore({ filePath: null, now: fixedDate, loggerInstance: noLog });

  store.addSubTasks('guild-a', memberId, 'Nama Discord', 'today', 'Offset', 'Desain poster\nRevisi banner');
  store.addSubTasks('guild-a', memberId, 'Nama Discord', 'today', ' offset ', 'Finalisasi desain');
  store.markSubTaskDone('guild-a', memberId, 'Nama Discord', 0, 0);
  assert.throws(
    () => store.addSubTasks('guild-a', memberId, 'Nama Discord', 'tomorrow', 'Extra', 'Harus ditolak'),
    /tidak dikenal/
  );

  const report = store.getReport('guild-a', memberId, 'Nama Discord');
  assert.equal(report.name, 'Alice');
  assert.equal(report.tasks.length, 3);
  assert.equal(report.tasks.filter((t) => t.status === 'Done').length, 1);
  assert.equal(report.tasks.filter((t) => t.status === 'On Progress').length, 2);
  assert.equal(report.submitted, false, 'perubahan tugas belum dianggap terkirim');
  store.markSubmitted('guild-a', memberId, 'Nama Discord');
  assert.equal(store.getReport('guild-a', memberId, 'Nama Discord').submitted, true);
});

test('D2D store - migrasi data v1 ke v4 dan Auto-Backlog membawa task On Progress/Blocker tanpa Done atau Besok', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-'));
  const filePath = path.join(directory, 'reports.json');
  let now = new Date('2026-12-02T20:00:00+07:00');
  try {
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      records: {
        [`guild-b:${memberId}`]: {
          date: '2026-12-02',
          name: 'Alice',
          done: ['Tugas selesai'],
          today: ['Tugas tertunda'],
          tomorrow: ['Rencana besok lama'],
        },
      },
    }));
    const first = new D2DReportStore({ filePath, now: () => now, loggerInstance: noLog });
    const day1 = first.getReport('guild-b', memberId, 'Alice');
    assert.equal(day1.tasks.length, 2);
    assert.equal(day1.tasks.filter((t) => t.status === 'Done').length, 1);

    now = new Date('2026-12-03T09:10:00+07:00');
    const restored = new D2DReportStore({ filePath, now: () => now, loggerInstance: noLog });
    const report = restored.getReport('guild-b', memberId, 'Alice');
    assert.equal(report.date, '2026-12-03');
    // Hanya tugas belum selesai yang otomatis carry-over dengan is_backlog=true; Done & tomorrow tidak ikut
    assert.equal(report.tasks.length, 1);
    assert.equal(report.tasks[0].title, 'Tugas tertunda');
    assert.equal(report.tasks[0].is_backlog, true);
    assert.equal(report.tasks[0].status, 'On Progress');

    const currentEmbed = buildD2DReportEmbed(report).toJSON();
    assert.equal(currentEmbed.fields.some((f) => /Besok/i.test(f.name)), false);
    assert.match(currentEmbed.fields.find((f) => f.name === 'On Progress').value, /\[Backlog\]/);

    assert.equal(restored.getReportsForDate('guild-b', '2026-12-02')[0].submitted, false);
    restored.markRecapDelivered('guild-b', '2026-12-02', 'd2d-channel');
    const persisted = new D2DReportStore({ filePath, now: () => now, loggerInstance: noLog });
    assert.deepEqual(persisted.getRecapDeliveredIds('guild-b', '2026-12-02'), ['d2d-channel']);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).version, 4);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('D2D store - rekap menyertakan daftar anggota yang belum mengirim laporan', () => {
  const store = new D2DReportStore({ filePath: null, now: fixedDate, loggerInstance: noLog });
  store.addSubTasks('guild-c', memberId, 'Alice', 'today', 'Offset', 'Desain materi');
  store.markSubmitted('guild-c', memberId, 'Alice');

  const reports = store.getReportsForDate('guild-c', '2026-12-02');
  const embeds = buildD2DRecapEmbeds('2026-12-02', reports);
  assert.equal(reports.length, 5);
  assert.equal(reports.filter(({ submitted }) => submitted).length, 1);
  assert.equal(embeds.length, 6);
  assert.match(embeds[0].toJSON().description, /1\/5 anggota/);
  assert.match(embeds[2].toJSON().title, /Belum Lapor/);
  store.markRecapDelivered('guild-c', '2026-12-02', 'd2d-channel');
  assert.deepEqual(store.getRecapDeliveredIds('guild-c', '2026-12-02'), ['d2d-channel']);
});

test('D2D store - laporan kemarin dapat dilengkapi tanpa mengubah laporan hari ini', () => {
  let now = new Date('2026-12-01T18:00:00+07:00');
  const store = new D2DReportStore({
    filePath: null,
    now: () => now,
    loggerInstance: noLog,
  });
  store.addSubTasks('guild-history', memberId, 'Alice', 'today', 'Offset', 'Backlog lama');
  now = new Date('2026-12-02T09:10:00+07:00');
  const todayReport = store.getReport('guild-history', memberId, 'Alice');

  const yesterday = store.getReport('guild-history', memberId, 'Alice', '2026-12-01');
  assert.equal(yesterday.submitted, false);
  store.addSubTasks(
    'guild-history',
    memberId,
    'Alice',
    'done',
    'Offset',
    'Pekerjaan selesai kemarin',
    '2026-12-01'
  );
  store.markSubmitted('guild-history', memberId, 'Alice', '2026-12-01');

  assert.equal(store.getReport('guild-history', memberId, 'Alice', '2026-12-01').submitted, true);
  assert.equal(store.getReport('guild-history', memberId, 'Alice').date, todayReport.date);
  assert.equal(store.getReport('guild-history', memberId, 'Alice').tasks[0].title, 'Backlog lama');
  assert.equal(store.getReportsForDate('guild-history', '2026-12-01')[0].userId, memberId);
  assert.throws(
    () => store.getReport('guild-history', memberId, 'Alice', '2026-11-30'),
    /hari ini atau kemarin/
  );
});

test('D2D formatting - embed menampilkan kategori, status, deadline, notes tanpa Rencana Besok', () => {
  const embed = buildD2DReportEmbed({
    date: '2026-12-02',
    name: 'Alice',
    tasks: [
      {
        task_id: 't_1',
        title: 'GWP Nataru Seeru',
        category: 'Offset',
        status: 'Done',
        deadline: '2026-12-02',
        notes: '',
        is_backlog: false,
      },
      {
        task_id: 't_2',
        title: 'Nataru Seeru Special Sale',
        category: 'Cover',
        status: 'On Progress',
        deadline: '2026-12-03',
        notes: 'Menunggu approval',
        is_backlog: true,
      },
    ],
    updatedAt: '2026-12-02T02:00:00.000Z',
    submitted: true,
  }).toJSON();

  assert.equal(embed.color, 0xf59e0b);
  assert.match(embed.description, /Progres: \*\*1\/2 Task Selesai\*\*/);
  assert.equal(embed.fields.some((f) => /Besok/i.test(f.name)), false);
  assert.match(embed.fields[0].value, /\*\*\[Offset\]\*\* GWP Nataru Seeru/);
  assert.match(embed.fields[1].value, /\*\*\[Cover\]\*\* Nataru Seeru Special Sale/);
  assert.match(embed.fields[1].value, /\[Backlog\]/);
  assert.match(embed.fields[1].value, /H-1/);
  assert.equal(embed.timestamp, '2026-12-02T02:00:00.000Z');
});

test('D2D task parser - membuang bullet, deduplikasi, dan menolak tugas yang terlalu panjang', () => {
  assert.deepEqual(parseD2DTasks('1. Satu\n- Dua\nSatu'), ['Satu', 'Dua']);
  assert.throws(() => parseD2DTasks('x'.repeat(181)), /180 karakter/);
});

test('D2D work hours - menerima 09.00 sampai 19.00 WIB dan menolak di luar rentang', () => {
  const at = (time) => new Date(`2026-12-02T${time}:00+07:00`);
  assert.equal(isWithinD2DWorkHours(at('08:59')), false);
  assert.equal(isWithinD2DWorkHours(at('09:00')), true);
  assert.equal(isWithinD2DWorkHours(at('18:59')), true);
  assert.equal(isWithinD2DWorkHours(at('19:00')), true);
  assert.equal(isWithinD2DWorkHours(at('19:01')), false);
  assert.equal(getPreviousD2DDate(new Date('2026-12-03T09:00:00+07:00')), '2026-12-02');
  assert.equal(getCurrentD2DDateKey(new Date('2026-12-03T09:00:00+07:00')), '2026-12-03');
  assert.equal(isD2DLateSubmissionOpen(at('08:59')), false);
  assert.equal(isD2DLateSubmissionOpen(at('09:00')), true);
  assert.equal(isD2DLateSubmissionOpen(at('09:29')), true);
  assert.equal(isD2DLateSubmissionOpen(at('09:30')), false);
});
