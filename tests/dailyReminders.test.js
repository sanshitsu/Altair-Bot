import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCustomReminder, startDailyReminders } from '../src/services/dailyReminders.js';

const expectedSchedules = [
  { cronExpression: '0 9 * * *' },
  { cronExpression: '30 9 * * *' },
  { cronExpression: '30 9 * * *' },
  { cronExpression: '30 15 * * *' },
  { cronExpression: '0 12 * * *' },
  { cronExpression: '0 18 * * *' },
  { cronExpression: '0 19 * * *' },
  { cronExpression: '50 18 * * *' },
  { cronExpression: '0 9 * * 1-5' },
];

function reportsForYesterday() {
  const deliveredUserIds = new Set();
  return {
    getReportsForDate(guildId, date) {
      assert.equal(guildId, 'guild-target');
      assert.equal(date, '2026-12-01');
      return [{
        userId: '100000000000000001',
        date,
        name: 'Alice',
        done: [],
        today: [],
        tomorrow: [],
        submitted: true,
      }];
    },
    getRecapDeliveredIds: () => [...deliveredUserIds],
    markRecapDelivered: (guildId, date, targetId) => deliveredUserIds.add(targetId),
    getActiveDeadlineTasks: () => [],
    markDeadlineReminded: () => {},
  };
}

function fakeScheduler() {
  const tasks = [];
  return {
    tasks,
    schedule(expression, callback, options) {
      const task = { expression, callback, options, stopped: false, stop() { this.stopped = true; } };
      tasks.push(task);
      return task;
    },
  };
}

function fakeClient({ dmSend } = {}) {
  const channelMessages = [];
  const dmMessages = [];
  const fetchedChannels = [];
  const client = {
    channels: {
      fetch: async (id) => {
        fetchedChannels.push(id);
        return {
          id,
          guildId: 'guild-target',
          isTextBased: () => true,
          send: async (payload) => {
            channelMessages.push({ channelId: id, payload });
            return { id: `channel-message-${channelMessages.length}` };
          },
        };
      },
    },
    users: {
      fetch: async (id) => ({
        id,
        send: async (payload) => {
          if (dmSend) await dmSend(id, payload);
          dmMessages.push({ userId: id, payload });
          return { id: `dm-message-${dmMessages.length}` };
        },
      }),
    },
  };
  return { client, channelMessages, dmMessages, fetchedChannels };
}

test('scheduler mengirim rekap gabungan via DM pada 09.30 dengan embed + .txt tanpa channel rekap', async () => {
  const scheduler = fakeScheduler();
  const { client, channelMessages, dmMessages, fetchedChannels } = fakeClient();
  const recorded = [];
  const loggerCalls = [];
  const generated = [];
  const recapDmUsers = ['100000000000000001', '100000000000000002'];

  const stop = startDailyReminders(client, {
    channelId: 'channel-target',
    d2dChannelId: 'd2d-channel-target',
    d2dRecapChannelId: 'd2d-recap-target',
    d2dRecapDmUserIds: recapDmUsers,
    d2dGuildId: 'guild-target',
    schedule: scheduler.schedule,
    recordMessage: (...args) => recorded.push(args),
    generateText: async ({ prompt }) => {
      generated.push(prompt);
      return `Narasi pengingat ${generated.length} dari Altair.`;
    },
    generatePlaintextRecap: async ({ dateKey }) => ({
      content: `LAPORAN D2D ${dateKey}\r\n===`,
      filePath: `/exports/d2d/D2D_Multimedia_${dateKey}.txt`,
    }),
    reportStore: reportsForYesterday(),
    now: () => new Date('2026-12-02T09:30:00+07:00'),
    loggerInstance: {
      info: (...args) => loggerCalls.push(args),
      warn: (...args) => loggerCalls.push(args),
      error: (...args) => loggerCalls.push(args),
    },
  });

  assert.deepEqual(
    scheduler.tasks.map(({ expression, options }) => [expression, options.timezone]),
    expectedSchedules.map(({ cronExpression }) => [cronExpression, 'Asia/Jakarta'])
  );
  for (const task of scheduler.tasks) await task.callback();

  assert.deepEqual(dmMessages.map(({ userId }) => userId), recapDmUsers);
  assert.deepEqual(
    fetchedChannels,
    [
      'channel-target',
      'channel-target',
      'channel-target',
      'channel-target',
      'd2d-channel-target',
    ]
  );

  const channelRecap = channelMessages.find(({ payload }) => payload.content?.startsWith('Rekap otomatis laporan D2D'));
  assert.equal(channelRecap, undefined);
  for (const dmRecap of dmMessages) {
    assert.match(dmRecap.payload.content, /^Rekap otomatis laporan D2D/);
    assert.equal(dmRecap.payload.embeds.length, 2);
    assert.match(dmRecap.payload.embeds[0].data.title, /Selasa, 1 Desember 2026/);
    assert.match(dmRecap.payload.embeds[0].data.description, /1\/1 anggota/);
    assert.deepEqual(dmRecap.payload.allowedMentions.parse, []);
    assert.equal(dmRecap.payload.files.length, 1);
    assert.equal(dmRecap.payload.files[0].name, 'D2D_Multimedia_2026-12-01.txt');
  }
  const expectedContent = [
    '@everyone Narasi pengingat 1 dari Altair.',
    '@everyone Narasi pengingat 2 dari Altair.',
    '@everyone Narasi pengingat 3 dari Altair.',
    '@everyone Narasi pengingat 4 dari Altair.',
    '@everyone Narasi pengingat 5 dari Altair.',
  ];
  const reminderMessages = channelMessages.filter(({ payload }) => payload.content?.startsWith('@everyone'));
  assert.deepEqual(reminderMessages.map(({ payload }) => payload.content), expectedContent);
  assert.ok(reminderMessages.every(({ payload }) => payload.allowedMentions.parse.includes('everyone')));
  assert.ok(reminderMessages.slice(0, 4).every(({ payload }) => payload.files === undefined));
  assert.equal(reminderMessages[4].payload.files.length, 1, 'pengingat D2D menyertakan satu gambar');
  assert.equal(reminderMessages[4].payload.files[0].name, 'laporan-d2d.jpg');
  assert.match(reminderMessages[4].payload.files[0].attachment, /assets[\\/]reminders[\\/]d2d-reminder\.jpg$/);
  assert.equal(reminderMessages[4].payload.components[0].toJSON().components[0].custom_id, 'd2d:open');
  assert.equal(generated.length, 5, 'rekap tidak meminta generasi AI');
  assert.deepEqual(
    recorded.map(([guildId, channelId, message]) => [guildId, channelId, message.role, message.text]),
    expectedContent.map((content, index) => [
      'guild-target',
      index === 4 ? 'd2d-channel-target' : 'channel-target',
      'assistant',
      content,
    ])
  );

  stop();
  assert.ok(scheduler.tasks.every((task) => task.stopped));
  assert.equal(loggerCalls.filter(([message]) => message === 'Pengingat otomatis terkirim').length, 5);
});

test('scheduler mengirim rekap D2D via DM pada 09.30 ke dua user ID', async () => {
  const scheduler = fakeScheduler();
  const { client, channelMessages, dmMessages } = fakeClient();
  const recapDmUsers = ['100000000000000001', '100000000000000002'];
  const stop = startDailyReminders(client, {
    channelId: 'channel-target',
    d2dChannelId: 'd2d-channel-target',
    d2dRecapChannelId: 'd2d-recap-target',
    d2dRecapDmUserIds: recapDmUsers,
    d2dGuildId: 'guild-target',
    schedule: scheduler.schedule,
    generatePlaintextRecap: async ({ dateKey }) => ({
      content: `LAPORAN D2D ${dateKey}\r\n===`,
      filePath: `/exports/d2d/D2D_Multimedia_${dateKey}.txt`,
    }),
    reportStore: reportsForYesterday(),
    now: () => new Date('2026-12-02T09:30:00+07:00'),
    loggerInstance: { info() {}, warn() {}, error() {} },
  });

  await scheduler.tasks[1].callback();
  assert.equal(channelMessages.length, 0);
  assert.deepEqual(dmMessages.map(({ userId }) => userId), recapDmUsers);
  assert.match(dmMessages[0].payload.content, /Rekap otomatis laporan D2D/);
  assert.equal(dmMessages[0].payload.files[0].name, 'D2D_Multimedia_2026-12-01.txt');
  stop();
});

test('scheduler kegagalan channel D2D tidak menghentikan pengingat umum', async () => {
  const scheduler = fakeScheduler();
  const fetchCalls = [];
  const errors = [];
  const { client } = fakeClient();
  client.channels.fetch = async (id) => {
    fetchCalls.push(id);
    if (id === 'broken-d2d-channel') {
      const error = new Error('Unknown Channel');
      error.code = 10003;
      throw error;
    }
    return {
      id,
      isTextBased: () => true,
      send: async () => ({}),
    };
  };
  const stop = startDailyReminders(client, {
    channelId: 'general-channel',
    d2dChannelId: 'broken-d2d-channel',
    d2dGuildId: 'guild-target',
    schedule: scheduler.schedule,
    reportStore: reportsForYesterday(),
    loggerInstance: { info() {}, warn() {}, error: (...args) => errors.push(args) },
  });

  await scheduler.tasks[7].callback();
  await scheduler.tasks[0].callback();

  assert.deepEqual(fetchCalls, ['broken-d2d-channel', 'general-channel']);
  assert.match(errors[0][1].action, /D2D_REMINDER_CHANNEL_ID/);
  stop();
});

test('scheduler menghentikan pengiriman setelah channel target tidak ditemukan', async () => {
  const scheduler = fakeScheduler();
  const errors = [];
  let fetchCalls = 0;
  const { client } = fakeClient();
  client.channels.fetch = async () => {
    fetchCalls++;
    const error = new Error('Unknown Channel');
    error.code = 10003;
    error.status = 404;
    throw error;
  };

  const stop = startDailyReminders(client, {
    channelId: 'invalid-channel',
    schedule: scheduler.schedule,
    loggerInstance: {
      info() {},
      warn() {},
      error: (...args) => errors.push(args),
    },
  });

  await scheduler.tasks[0].callback();
  await scheduler.tasks[4].callback();
  assert.equal(fetchCalls, 1);
  assert.match(errors[0][0], /channel tidak ditemukan/);
  assert.match(errors[0][1].action, /TARGET_CHANNEL_ID/);
  stop();
});

test('pengaturan Launcher mengganti jam, channel, dan teks pengingat pagi tanpa mention massal', async () => {
  const scheduler = fakeScheduler();
  const { client, channelMessages, fetchedChannels } = fakeClient();
  const generatedPrompts = [];
  const stop = startDailyReminders(client, {
    channelId: '',
    schedule: scheduler.schedule,
    customReminder: {
      enabled: true,
      time: '07:45',
      channelId: '123456789012345678',
      purpose: 'Ingatkan tim meninjau prioritas harian.',
      message: 'Silakan tinjau prioritas hari ini.',
    },
    generateText: async ({ prompt }) => {
      generatedPrompts.push(prompt);
      return 'Saya mengingatkan Anda untuk meninjau prioritas hari ini.';
    },
    loggerInstance: { info() {}, warn() {}, error() {} },
  });

  assert.equal(scheduler.tasks.length, 9);
  assert.ok(scheduler.tasks.some(({ expression }) => expression === '45 07 * * *'));
  await scheduler.tasks.find(({ expression }) => expression === '45 07 * * *').callback();
  assert.deepEqual(fetchedChannels, ['123456789012345678']);
  assert.equal(channelMessages[0].payload.content, 'Saya mengingatkan Anda untuk meninjau prioritas hari ini.');
  assert.deepEqual(channelMessages[0].payload.allowedMentions.parse, []);
  assert.deepEqual(generatedPrompts, ['Ingatkan tim meninjau prioritas harian.']);

  stop();
});

test('validasi pengingat menerima pengaturan nonaktif dan menolak ID channel tidak valid', () => {
  assert.deepEqual(normalizeCustomReminder({
    enabled: false,
    time: '09:00',
    channelId: '',
    purpose: 'Meninjau prioritas.',
    message: 'Silakan meninjau prioritas.',
  }).enabled, false);
  assert.throws(() => normalizeCustomReminder({
    enabled: true,
    time: '09:00',
    channelId: 'invalid',
    purpose: 'Meninjau prioritas.',
    message: 'Silakan meninjau prioritas.',
  }), /ID channel/);
});

test('pengingat pagi dapat dinonaktifkan tanpa menghapus jadwal pengingat lain', () => {
  const scheduler = fakeScheduler();
  const stop = startDailyReminders({ channels: { fetch: async () => null } }, {
    channelId: 'default-channel',
    schedule: scheduler.schedule,
    customReminder: {
      enabled: false,
      time: '09:00',
      channelId: '',
      purpose: 'Meninjau prioritas.',
      message: 'Silakan meninjau prioritas.',
    },
    loggerInstance: { info() {}, warn() {}, error() {} },
  });

  assert.equal(scheduler.tasks.length, 8);
  assert.ok(!scheduler.tasks.some(({ expression }) => expression === '0 9 * * *'));
  stop();
});

test('scheduler deadline D2D berjalan pada 09.30 dan 15.30 WIB serta meneruskan ke deliverDeadlineReminders', async () => {
  const scheduler = fakeScheduler();
  const { client } = fakeClient();
  const calls = [];
  const stop = startDailyReminders(client, {
    channelId: 'channel-target',
    d2dChannelId: 'd2d-channel-target',
    d2dGuildId: 'guild-target',
    schedule: scheduler.schedule,
    deliverDeadlineReminders: async (_client, opts) => {
      calls.push(opts);
      return { sent: true, remindedCount: 1 };
    },
    loggerInstance: { info() {}, warn() {}, error() {} },
  });

  // Index 2 = 09:30 (d2d-deadline-morning), Index 3 = 15:30 (d2d-deadline-afternoon)
  assert.equal(scheduler.tasks[2].expression, '30 9 * * *');
  assert.equal(scheduler.tasks[3].expression, '30 15 * * *');
  await scheduler.tasks[2].callback();
  await scheduler.tasks[3].callback();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].channelId, 'd2d-channel-target');
  assert.equal(calls[1].guildId, 'guild-target');
  stop();
});
