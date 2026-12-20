import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import { config } from '../src/config.js';
import { findSlashCommand } from '../src/commands/index.js';
import { handleD2DInteraction } from '../src/handlers/d2d.js';
import { D2DReportStore } from '../src/services/d2dReports.js';
import { onInteractionCreate } from '../src/events/interactionCreate.js';

function createInteraction({
  customId = null,
  values = [],
  mainTask = 'Mulmed',
  text = 'Desain poster\nRevisi banner',
  userId = '100000000000000001',
  channelId = 'reports',
  threadContext = false,
  selectedDate = null,
  now,
} = {}) {
  const ops = [];
  const reportMessages = [];
  const reportChannelIds = [];
  const dmMessages = [];
  const threadMessages = new Map();
  const threadOptions = [];
  const addedMembers = [];
  let threadMessageId = 0;
  const thread = {
    id: `private-thread-${userId}`,
    archived: false,
    locked: false,
    isThread: () => true,
    members: { add: async (id) => addedMembers.push(id) },
    messages: {
      fetch: async (id) => {
        const message = threadMessages.get(id);
        if (!message) {
          const error = new Error('Unknown Message');
          error.code = 10008;
          throw error;
        }
        return message;
      },
    },
    send: async (payload) => {
      const message = {
        id: `dashboard-${++threadMessageId}`,
        payload,
        edit: async (nextPayload) => {
          message.payload = nextPayload;
          return message;
        },
      };
      threadMessages.set(message.id, message);
      return message;
    },
    setLocked: async (locked) => { thread.locked = locked; },
    setArchived: async (archived) => { thread.archived = archived; },
  };
  const parentChannel = {
    id: config.d2dReminderChannelId,
    isTextBased: () => true,
    send: async (payload) => {
      reportMessages.push(payload);
      reportChannelIds.push(config.d2dReminderChannelId);
      return { id: `channel-message-${reportMessages.length}` };
    },
    threads: {
      create: async (options) => {
        threadOptions.push(options);
        return thread;
      },
    },
  };
  const interaction = {
    customId,
    options: { getString: (name) => name === 'tanggal' ? selectedDate : null },
    guildId: 'guild-d2d',
    channelId,
    channel: threadContext ? thread : undefined,
    user: { id: userId, username: userId === '100000000000000002' ? 'bob' : 'alice' },
    member: { displayName: 'Alice Discord' },
    client: {
      channels: {
        fetch: async (id) => {
          if (id === config.d2dReminderChannelId) return parentChannel;
          if (id === thread.id) return thread;
          return {
            id,
            isTextBased: () => true,
            send: async (payload) => {
              reportMessages.push(payload);
              reportChannelIds.push(id);
              return { id: `channel-message-${reportMessages.length}` };
            },
          };
        },
      },
      users: {
        fetch: async (id) => ({
          id,
          send: async (payload) => {
            dmMessages.push({ userId: id, payload });
            return { id: `dm-${dmMessages.length}` };
          },
        }),
      },
    },
    values,
    fields: {
      getTextInputValue: (id) => id === 'mainTask' ? mainTask : text,
    },
    inGuild: () => true,
    reply: async (payload) => ops.push({ type: 'reply', payload }),
    update: async (payload) => ops.push({ type: 'update', payload }),
    showModal: async (modal) => ops.push({ type: 'modal', modal }),
    deferReply: async (payload) => ops.push({ type: 'defer', payload }),
    editReply: async (payload) => ops.push({ type: 'edit', payload }),
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isMessageContextMenuCommand: () => false,
    isButton: () => Boolean(customId && !customId.startsWith('d2d:select:') && !customId.startsWith('d2d:modal:')),
    isUserSelectMenu: () => false,
    isStringSelectMenu: () => Boolean(
      customId?.startsWith('d2d:select:') || customId?.startsWith('d2d:category:')
    ),
    isModalSubmit: () => Boolean(customId?.startsWith('d2d:modal:')),
  };
  return {
    interaction,
    ops,
    reportMessages,
    reportChannelIds,
    dmMessages,
    thread,
    threadOptions,
    addedMembers,
    threadMessages,
  };
}

function createStore() {
  return new D2DReportStore({
    filePath: null,
    now: () => new Date('2026-12-02T09:10:00+07:00'),
    loggerInstance: { warn() {}, info() {}, error() {} },
  });
}

test('/d2d - membuat private thread per member dan dashboard embed tanpa duplikasi', async () => {
  const store = createStore();
  const { interaction, ops, thread, threadOptions, addedMembers, threadMessages } = createInteraction();

  await findSlashCommand('d2d').execute(interaction, { store });
  assert.equal(ops[0].type, 'reply');
  assert.match(ops[0].payload.content, /<#private-thread-100000000000000001>/);
  assert.equal(threadOptions.length, 1);
  assert.equal(threadOptions[0].type, ChannelType.PrivateThread);
  assert.equal(threadOptions[0].invitable, false);
  assert.deepEqual(addedMembers, ['100000000000000001']);
  assert.equal(threadMessages.size, 1);
  const dashboard = [...threadMessages.values()][0].payload;
  assert.equal(dashboard.embeds[0].data.description.includes('Alice'), true);
  assert.equal(dashboard.components.length, 1);
  const dashboardButtons = dashboard.components[0].toJSON().components;
  assert.equal(dashboardButtons.length, 4);
  assert.deepEqual(dashboardButtons.map(({ label }) => label), [
    'Tambah Task',
    'Tandai Selesai',
    'Hapus Task',
    'Kirim Laporan',
  ]);
  assert.deepEqual(dashboardButtons.map(({ style }) => style), [1, 3, 2, 4]);
  assert.equal(dashboardButtons[0].custom_id, 'd2d:add:2026-12-02');
  assert.equal(dashboardButtons[2].custom_id, 'd2d:remove:2026-12-02');
  assert.equal(dashboardButtons[3].custom_id, 'd2d:publish:2026-12-02');
  assert.equal(store.getWorkspace('guild-d2d', '100000000000000001', 'Alice Discord').threadId, thread.id);

  await findSlashCommand('d2d').execute(interaction, { store });
  assert.equal(threadOptions.length, 1);
  assert.equal(threadMessages.size, 1);

  const { interaction: bobInteraction, thread: bobThread } = createInteraction({
    userId: '100000000000000002',
  });
  await findSlashCommand('d2d').execute(bobInteraction, { store });
  assert.notEqual(bobThread.id, thread.id);
  assert.equal(store.getWorkspace('guild-d2d', '100000000000000002', 'Bob').threadId, bobThread.id);
});

test('/d2d tanggal kemarin membuka thread dan mengirim laporan ke arsip tanggal yang benar', async () => {
  let now = new Date('2026-12-01T18:00:00+07:00');
  const store = new D2DReportStore({
    filePath: null,
    now: () => now,
    loggerInstance: { warn() {}, info() {}, error() {} },
  });
  store.addSubTasks('guild-d2d', '100000000000000001', 'Alice', 'today', 'Mulmed', 'Backlog lama');
  now = new Date('2026-12-02T09:10:00+07:00');
  store.getReport('guild-d2d', '100000000000000001', 'Alice');

  const command = findSlashCommand('d2d');
  const option = command.data.toJSON().options.find(({ name }) => name === 'tanggal');
  assert.deepEqual(option.choices.map(({ value }) => value), ['hari_ini', 'kemarin']);
  const { interaction: openInteraction, threadOptions, threadMessages } = createInteraction({
    selectedDate: 'kemarin',
  });
  await command.execute(openInteraction, { store, now: () => now });
  assert.match(threadOptions[0].name, /1 Desember 2026/);
  const dashboard = [...threadMessages.values()][0].payload;
  assert.equal(dashboard.components[0].toJSON().components[3].custom_id, 'd2d:publish:2026-12-01');

  const { interaction: modalSubmit } = createInteraction({
    customId: 'd2d:modal:add:done:2026-12-01',
    mainTask: 'Mulmed',
    text: 'Selesai kemarin',
  });
  await handleD2DInteraction(modalSubmit, { store, now: () => now });

  now = new Date('2026-12-02T09:29:00+07:00');
  const { interaction: publish, reportMessages } = createInteraction({
    customId: 'd2d:publish:2026-12-01',
  });
  await handleD2DInteraction(publish, { store, now: () => now });

  assert.equal(reportMessages.length, 1);
  assert.match(reportMessages[0].embeds[0].data.title, /Selasa, 1 Desember 2026/);
  assert.equal(store.getReport('guild-d2d', '100000000000000001', 'Alice', '2026-12-01').submitted, true);
  assert.deepEqual(store.getReport('guild-d2d', '100000000000000001', 'Alice').today, [{
    name: 'Mulmed',
    tasks: [{ text: 'Backlog lama', status: 'pending' }],
  }]);
});

test('D2D interaction - menolak kontrol dari thread anggota lain', async () => {
  const store = createStore();
  store.setWorkspace('guild-d2d', '100000000000000001', 'Alice', {
    threadId: 'private-thread-100000000000000001',
    dashboardMessageId: 'dashboard-1',
  });
  const { interaction, ops } = createInteraction({
    customId: 'd2d:add:today',
    channelId: 'another-members-thread',
    threadContext: true,
  });

  await handleD2DInteraction(interaction, { store });
  assert.equal(ops[0].type, 'reply');
  assert.match(ops[0].payload.content, /bukan ruang laporan D2D pribadi/);
});

test('D2D interaction - menolak perubahan laporan kemarin setelah rekap pukul 09.30', async () => {
  const store = createStore();
  store.getReport('guild-d2d', '100000000000000001', 'Alice', '2026-12-01');
  const { interaction, ops } = createInteraction({
    customId: 'd2d:add:today:2026-12-01',
  });

  await handleD2DInteraction(interaction, {
    store,
    now: () => new Date('2026-12-02T09:30:00+07:00'),
  });

  assert.equal(ops[0].type, 'reply');
  assert.match(ops[0].payload.content, /ditutup setelah rekap pukul 09\.30/);
  assert.equal(store.getReport('guild-d2d', '100000000000000001', 'Alice', '2026-12-01').today.length, 0);
});

test('D2D interaction - modal mengelompokkan task dan dropdown menandai satu selesai', async () => {
  const store = createStore();
  const now = () => new Date('2026-12-02T12:00:00+07:00');
  const { interaction: addButton, ops: addButtonOps } = createInteraction({
    customId: 'd2d:add:2026-12-02',
  });
  await handleD2DInteraction(addButton, { store, now });
  assert.equal(addButtonOps[0].type, 'reply');
  const categoryMenu = addButtonOps[0].payload.components[0].toJSON().components[0];
  assert.equal(categoryMenu.custom_id, 'd2d:category:add:2026-12-02');
  assert.deepEqual(categoryMenu.options.map(({ value }) => value), ['done', 'today']);

  const { interaction: categorySelection, ops: categoryOps } = createInteraction({
    customId: categoryMenu.custom_id,
    values: ['today'],
  });
  await handleD2DInteraction(categorySelection, { store, now });
  assert.equal(categoryOps[0].type, 'modal');
  assert.equal(categoryOps[0].modal.components.length, 2);
  assert.equal(categoryOps[0].modal.data.custom_id, 'd2d:modal:add:today:2026-12-02');

  const { interaction: modalSubmit, ops: modalOps } = createInteraction({
    customId: 'd2d:modal:add:today:2026-12-02',
    mainTask: 'Mulmed',
    text: 'Desain poster\nRevisi banner',
  });
  await handleD2DInteraction(modalSubmit, { store, now });
  assert.equal(modalOps[0].type, 'reply');
  assert.ok(modalOps[0].payload.embeds);
  assert.match(modalOps[0].payload.embeds[0].data.fields[1].value, /\*\*\[Mulmed\]\*\*/);

  const { interaction: markButton, ops: markOps } = createInteraction({
    customId: 'd2d:mark:today:2026-12-02',
  });
  await handleD2DInteraction(markButton, { store, now });
  assert.equal(markOps[0].type, 'reply');
  const menu = markOps[0].payload.components[0].toJSON().components[0];
  assert.equal(menu.custom_id, 'd2d:select:mark:today:2026-12-02');
  assert.match(menu.options[0].value, /^id:/);

  const { interaction: selection, ops: selectionOps } = createInteraction({
    customId: menu.custom_id,
    values: ['0:0'],
  });
  await onInteractionCreate(selection, { store, now });
  assert.equal(selectionOps[0].type, 'update');
  assert.match(selectionOps[0].payload.embeds[0].data.description, /1\/2 Task Selesai/);
});

test('D2D interaction - hapus task memakai menu kategori lalu menu item secara ephemeral', async () => {
  const store = createStore();
  const now = () => new Date('2026-12-02T12:00:00+07:00');
  store.addSubTasks('guild-d2d', '100000000000000001', 'Alice', 'done', 'Mulmed', 'Selesai');
  const { interaction: removeButton, ops: removeOps } = createInteraction({
    customId: 'd2d:remove:2026-12-02',
  });
  await handleD2DInteraction(removeButton, { store, now });
  assert.equal(removeOps[0].type, 'reply');
  assert.equal(removeOps[0].payload.flags, 64);
  const categoryMenu = removeOps[0].payload.components[0].toJSON().components[0];

  const { interaction: categorySelection, ops: categoryOps } = createInteraction({
    customId: categoryMenu.custom_id,
    values: ['done'],
  });
  await handleD2DInteraction(categorySelection, { store, now });
  assert.equal(categoryOps[0].type, 'update');
  const taskMenu = categoryOps[0].payload.components[0].toJSON().components[0];
  assert.equal(taskMenu.custom_id, 'd2d:select:remove:done:2026-12-02');

  const { interaction: taskSelection } = createInteraction({
    customId: taskMenu.custom_id,
    values: ['0:0'],
  });
  await handleD2DInteraction(taskSelection, { store, now });
  assert.deepEqual(store.getReport('guild-d2d', '100000000000000001', 'Alice').done, []);
});

test('D2D interaction - mengirim laporan ke channel D2D lalu menutup thread', async () => {
  const store = createStore();
  store.addSubTasks('guild-d2d', '100000000000000001', 'Alice', 'done', 'Offset', 'Desain poster');
  store.addSubTasks('guild-d2d', '100000000000000001', 'Alice', 'today', 'Cover', 'Revisi banner');
  const { interaction, ops, reportMessages, reportChannelIds, dmMessages, thread } = createInteraction({
    customId: 'd2d:publish',
    threadContext: true,
    channelId: 'private-thread-100000000000000001',
  });
  store.setWorkspace('guild-d2d', '100000000000000001', 'Alice Discord', {
    threadId: thread.id,
    dashboardMessageId: null,
  });

  await handleD2DInteraction(interaction, {
    store,
    now: () => new Date('2026-12-02T18:50:00+07:00'),
  });

  assert.equal(ops[0].type, 'defer');
  assert.equal(reportMessages.length, 1);
  assert.deepEqual(reportChannelIds, [config.d2dReminderChannelId]);
  assert.equal(reportMessages[0].embeds[0].data.title, 'D2D Report — Rabu, 2 Desember 2026');
  assert.equal(reportMessages[0].embeds[0].data.footer.text, 'Laporan D2D');
  assert.match(reportMessages[0].embeds[0].data.fields[0].value, /Desain poster/);
  assert.match(reportMessages[0].embeds[0].data.fields[1].value, /Revisi banner/);
  assert.equal(reportMessages[0].embeds[0].data.fields.some((f) => /Besok/i.test(f.name)), false);
  assert.equal(reportMessages[0].allowedMentions.parse.length, 0);
  assert.equal(store.getReport('guild-d2d', '100000000000000001', 'Alice').submitted, true);
  assert.equal(dmMessages.length, 0, 'rekap menunggu semua anggota mengirim laporan');
  assert.equal(thread.locked, true);
  assert.equal(thread.archived, true);
  assert.match(ops[1].payload.content, /telah dikirim/);
});

test('D2D interaction - tidak mengirim rekap sebelum jadwal meskipun semua anggota submit', async () => {
  const store = createStore();
  for (const userId of [
    '100000000000000002',
    '100000000000000003',
    '100000000000000004',
    '100000000000000005',
  ]) {
    store.markSubmitted('guild-d2d', userId, 'Anggota');
  }
  const { interaction, reportMessages, reportChannelIds, dmMessages } = createInteraction({ customId: 'd2d:publish' });

  await handleD2DInteraction(interaction, {
    store,
    now: () => new Date('2026-12-02T18:50:00+07:00'),
  });

  assert.equal(dmMessages.length, 0);
  assert.equal(reportMessages.length, 1);
  assert.deepEqual(reportChannelIds, [config.d2dReminderChannelId]);
  assert.doesNotMatch(reportMessages[0].content || '', /Rekap otomatis laporan D2D/);
});

test('D2D interaction - menolak pengiriman laporan di luar jam kerja tanpa mengirim ke channel', async () => {
  const store = createStore();
  const { interaction, ops, reportMessages } = createInteraction({ customId: 'd2d:publish' });

  await handleD2DInteraction(interaction, {
    store,
    now: () => new Date('2026-12-02T19:01:00+07:00'),
  });

  assert.equal(ops.length, 1);
  assert.match(ops[0].payload.content, /09\.00–19\.00 WIB/);
  assert.equal(reportMessages.length, 0);
});
