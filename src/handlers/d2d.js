import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { config } from '../config.js';
import {
  buildD2DReportEmbed,
  d2dReportStore,
  formatD2DDate,
  D2D_TASK_LIMIT,
  getCurrentD2DDateKey,
  getPreviousD2DDate,
  isD2DLateSubmissionOpen,
  isWithinD2DWorkHours,
} from '../services/d2dReports.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
const threadSetupInFlight = new Map();
const DASHBOARD_BUTTONS = [
  ['add', 'Tambah Task', ButtonStyle.Primary],
  ['mark:today', 'Tandai Selesai', ButtonStyle.Success],
  ['remove', 'Hapus Task', ButtonStyle.Secondary],
  ['publish', 'Kirim Laporan', ButtonStyle.Danger],
];

function getDisplayName(interaction) {
  return interaction.member?.displayName
    ?? interaction.member?.user?.globalName
    ?? interaction.user?.globalName
    ?? interaction.user?.username
    ?? 'Anggota';
}

function getDateKeyFromCustomId(customId) {
  return String(customId ?? '').split(':').reverse()
    .find((part) => /^\d{4}-\d{2}-\d{2}$/.test(part));
}

function getReport(interaction, store, dateKey = getDateKeyFromCustomId(interaction.customId)) {
  return store.getReport(interaction.guildId, interaction.user.id, getDisplayName(interaction), dateKey);
}

function isReportEditable(dateKey, now) {
  if (!dateKey) return true;
  const date = now();
  const today = getCurrentD2DDateKey(date, config.timezone);
  return dateKey === today
    || (dateKey === getPreviousD2DDate(date, config.timezone) && isD2DLateSubmissionOpen(date, config.timezone));
}

export function buildD2DDashboard(report) {
  const buttons = DASHBOARD_BUTTONS.map(([action, label, style]) =>
    new ButtonBuilder()
      .setCustomId(`d2d:${action}:${report.date}`)
      .setLabel(label)
      .setStyle(style)
  );
  return {
    embeds: [buildD2DReportEmbed(report)],
    components: [new ActionRowBuilder().addComponents(buttons)],
    allowedMentions: { parse: [] },
  };
}

function makeThreadName(report) {
  const date = formatD2DDate(report.date);
  return `D2D • ${report.name} • ${date}`.slice(0, 100);
}

function isMissingDiscordResource(error) {
  return error?.code === 10003 || error?.code === 10008;
}

async function ensureD2DThread(interaction, store, report) {
  const setupKey = `${interaction.guildId}:${interaction.user.id}:${report.date}`;
  const existingSetup = threadSetupInFlight.get(setupKey);
  if (existingSetup) return existingSetup;

  const setup = createOrUpdateD2DThread(interaction, store, report);
  threadSetupInFlight.set(setupKey, setup);
  try {
    return await setup;
  } finally {
    if (threadSetupInFlight.get(setupKey) === setup) threadSetupInFlight.delete(setupKey);
  }
}

async function createOrUpdateD2DThread(interaction, store, report) {
  const userId = interaction.user.id;
  const displayName = getDisplayName(interaction);
  let workspace = store.getWorkspace(interaction.guildId, userId, displayName, report.date);
  let thread = null;

  if (workspace.threadId) {
    try {
      thread = await interaction.client.channels.fetch(workspace.threadId);
      if (thread && typeof thread.isThread === 'function' && !thread.isThread()) thread = null;
    } catch (error) {
      if (!isMissingDiscordResource(error)) throw error;
    }
  }

  if (!thread) {
    const channelId = config.d2dReminderChannelId;
    const parent = await interaction.client.channels.fetch(channelId);
    if (!parent?.isTextBased() || !parent.threads?.create) {
      throw new Error(`Channel D2D ${channelId} tidak mendukung private thread.`);
    }
    thread = await parent.threads.create({
      name: makeThreadName(report),
      type: ChannelType.PrivateThread,
      invitable: false,
      autoArchiveDuration: 1440,
      reason: `Ruang laporan D2D harian untuk ${report.name}`,
    });
    await thread.members.add(userId);
    store.setWorkspace(interaction.guildId, userId, displayName, {
      threadId: thread.id,
      dashboardMessageId: null,
    }, report.date);
    workspace = { threadId: thread.id, dashboardMessageId: null };
  } else {
    if (thread.archived) await thread.setArchived(false);
    await thread.members.add(userId);
  }

  const dashboardPayload = buildD2DDashboard(report);
  let dashboardMessage = null;
  if (workspace.dashboardMessageId) {
    try {
      dashboardMessage = await thread.messages.fetch(workspace.dashboardMessageId);
    } catch (error) {
      if (!isMissingDiscordResource(error)) throw error;
    }
  }

  if (dashboardMessage) {
    await dashboardMessage.edit(dashboardPayload);
  } else {
    dashboardMessage = await thread.send(dashboardPayload);
    store.setWorkspace(interaction.guildId, userId, displayName, {
      threadId: thread.id,
      dashboardMessageId: dashboardMessage.id,
    }, report.date);
  }
  return thread;
}

export async function showD2DDashboard(interaction, {
  store = d2dReportStore,
  reportDate,
  now = () => new Date(),
} = {}) {
  if (reportDate && !isReportEditable(reportDate, now)) {
    await interaction.reply({
      content: 'Laporan kemarin sudah ditutup setelah rekap pukul 09.30 WIB.',
      ...EPHEMERAL,
    });
    return;
  }
  const report = getReport(interaction, store, reportDate);
  const thread = await ensureD2DThread(interaction, store, report);
  await interaction.reply({
    content: `Ruang laporan D2D pribadi Anda: <#${thread.id}>`,
    ...EPHEMERAL,
  });
}

function buildTaskSelect(report, action, list) {
  const options = (report.tasks ?? [])
    .filter((task) => (list === 'done' ? task.status === 'Done' : task.status !== 'Done'))
    .slice(0, D2D_TASK_LIMIT)
    .map((task) => {
      const label = `${task.category} — ${task.title}`;
      return {
        label: label.length > 100 ? `${label.slice(0, 97)}...` : label,
        value: `id:${task.task_id}`,
      };
    });
  if (!options.length) return null;

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`d2d:select:${action}:${list}:${report.date}`)
    .setPlaceholder('Pilih task')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(options);

  return {
    content: `Pilih task yang ingin ${action === 'mark' ? 'ditandai selesai' : 'dihapus'}:`,
    components: [new ActionRowBuilder().addComponents(menu)],
    ...EPHEMERAL,
  };
}

function buildTaskCategorySelect(action, report) {
  const isAdd = action === 'add';
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`d2d:category:${action}:${report.date}`)
    .setPlaceholder(isAdd ? 'Pilih kategori task' : 'Pilih kategori yang akan dihapus')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      { label: 'Selesai', value: 'done', description: 'Task yang sudah selesai hari ini' },
      { label: 'On Progress', value: 'today', description: 'Task yang sedang dikerjakan hari ini' }
    );
  return {
    content: isAdd
      ? 'Pilih kategori untuk task baru:'
      : 'Pilih kategori task yang ingin dihapus:',
    components: [new ActionRowBuilder().addComponents(menu)],
    ...EPHEMERAL,
  };
}

function buildAddTaskModal(list, dateKey) {
  const labels = {
    done: 'Tambah task selesai',
    today: 'Tambah task hari ini',
  };
  const modal = new ModalBuilder()
    .setCustomId(`d2d:modal:add:${list}:${dateKey}`)
    .setTitle(labels[list]);
  const mainTask = new TextInputBuilder()
    .setCustomId('mainTask')
    .setLabel('Judul Main Task / Project')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Contoh: Mulmed Side / Nataru SALE Related')
    .setRequired(true)
    .setMaxLength(100);
  const subTasks = new TextInputBuilder()
    .setCustomId('subTasks')
    .setLabel('Daftar task (satu per baris)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('GWP Nataru Seeru\nNataru Seeru Special Sale + Last Day')
    .setRequired(true)
    .setMaxLength(4000);
  modal.addComponents(
    new ActionRowBuilder().addComponents(mainTask),
    new ActionRowBuilder().addComponents(subTasks)
  );
  return modal;
}

async function updateThreadDashboard(interaction, store) {
  const dateKey = getDateKeyFromCustomId(interaction.customId);
  const workspace = store.getWorkspace(
    interaction.guildId,
    interaction.user.id,
    getDisplayName(interaction),
    dateKey
  );
  if (!workspace.dashboardMessageId || !interaction.channel?.messages?.fetch) return false;
  let dashboard;
  try {
    dashboard = await interaction.channel.messages.fetch(workspace.dashboardMessageId);
  } catch (error) {
    if (!isMissingDiscordResource(error)) throw error;
  }
  const payload = buildD2DDashboard(getReport(interaction, store, dateKey));
  if (dashboard) {
    await dashboard.edit(payload);
  } else if (typeof interaction.channel.send === 'function') {
    dashboard = await interaction.channel.send(payload);
    store.setWorkspace(interaction.guildId, interaction.user.id, getDisplayName(interaction), {
      dashboardMessageId: dashboard.id,
    }, dateKey);
  } else {
    return false;
  }
  return true;
}

async function acknowledgeTaskChange(interaction, store, message) {
  const dashboardUpdated = await updateThreadDashboard(interaction, store);
  const report = getReport(interaction, store);
  if (interaction.isStringSelectMenu?.()) {
    await interaction.update({
      content: dashboardUpdated ? message : undefined,
      embeds: dashboardUpdated ? [] : [buildD2DReportEmbed(report)],
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (dashboardUpdated) {
    await interaction.reply({ content: message, ...EPHEMERAL });
  } else {
    await interaction.reply({ ...buildD2DDashboard(report), ...EPHEMERAL });
  }
}

async function openTaskSelector(interaction, store, action, list) {
  const report = getReport(interaction, store);
  const payload = buildTaskSelect(report, action, list);
  if (!payload) {
    await interaction.reply({ content: 'Belum ada task pada daftar tersebut.', ...EPHEMERAL });
    return;
  }
  await interaction.reply(payload);
}

async function publishReport(interaction, store, now = () => new Date()) {
  const dateKey = getDateKeyFromCustomId(interaction.customId);
  const currentTime = now();
  const isHistoricalSubmission = dateKey
    && dateKey !== getCurrentD2DDateKey(currentTime, config.timezone);
  const submissionWindowOpen = isHistoricalSubmission
    ? isReportEditable(dateKey, () => currentTime)
    : isWithinD2DWorkHours(currentTime, config.timezone);
  if (!submissionWindowOpen) {
    await interaction.reply({
      content: isHistoricalSubmission
        ? 'Laporan kemarin hanya dapat dikirim sampai rekap pukul 09.30 WIB.'
        : 'Laporan D2D hanya dapat dikirim pada jam kerja, pukul 09.00–19.00 WIB.',
      ...EPHEMERAL,
    });
    return;
  }

  await interaction.deferReply(EPHEMERAL);
  const report = getReport(interaction, store, dateKey);
  const channelId = config.d2dReminderChannelId;
  if (!channelId) throw new Error('Channel laporan D2D belum dikonfigurasi.');

  const channel = await interaction.client.channels.fetch(channelId);
  if (!channel?.isTextBased() || typeof channel.send !== 'function') {
    throw new Error(`Channel laporan D2D ${channelId} tidak dapat menerima pesan.`);
  }
  await channel.send({
    embeds: [buildD2DReportEmbed({ ...report, submitted: true })],
    allowedMentions: { parse: [] },
  });
  const submittedReport = store.markSubmitted(
    interaction.guildId,
    interaction.user.id,
    getDisplayName(interaction),
    report.date
  );
  await updateThreadDashboard(interaction, store);
  const workspace = store.getWorkspace(
    interaction.guildId,
    interaction.user.id,
    getDisplayName(interaction),
    submittedReport.date
  );
  if (workspace.threadId) {
    const thread = interaction.channel?.isThread?.() && interaction.channel.id === workspace.threadId
      ? interaction.channel
      : await interaction.client.channels.fetch(workspace.threadId);
    if (!thread?.isThread?.() || typeof thread.setLocked !== 'function' || typeof thread.setArchived !== 'function') {
      throw new Error(`Thread laporan D2D ${workspace.threadId} tidak dapat ditutup.`);
    }
    await thread.setLocked(true, 'Laporan D2D telah dikirim');
    await thread.setArchived(true, 'Laporan D2D telah dikirim');
  }
  await interaction.editReply({
    content: 'Laporan D2D telah dikirim ke channel target.',
    allowedMentions: { parse: [] },
  });
}

/** Menu baru membawa task_id; menu lama yang masih terbuka membawa posisi "grup:task". */
function parseTaskPosition(value) {
  const [groupIndex, taskIndex] = String(value ?? '').split(':').map(Number);
  if (!Number.isInteger(groupIndex) || !Number.isInteger(taskIndex)) {
    throw new Error('Pilihan task tidak valid. Buka kembali panel D2D.');
  }
  return { groupIndex, taskIndex };
}

export async function handleD2DInteraction(interaction, {
  store = d2dReportStore,
  now,
} = {}) {
  const customId = interaction.customId;
  if (typeof customId !== 'string' || !customId.startsWith('d2d:')) return false;

  const parts = customId.split(':');
  if (parts[1] === 'open') {
    await showD2DDashboard(interaction, { store });
    return true;
  }

  const dateKey = getDateKeyFromCustomId(customId);
  const clock = now ?? (() => new Date());
  if (!isReportEditable(dateKey, clock)) {
    await interaction.reply({
      content: 'Laporan kemarin sudah ditutup setelah rekap pukul 09.30 WIB.',
      ...EPHEMERAL,
    });
    return true;
  }

  if (interaction.channel?.isThread?.()) {
    const workspace = store.getWorkspace(
      interaction.guildId,
      interaction.user.id,
      getDisplayName(interaction),
      dateKey
    );
    if (workspace.threadId !== interaction.channelId) {
      await interaction.reply({ content: 'Thread ini bukan ruang laporan D2D pribadi Anda.', ...EPHEMERAL });
      return true;
    }
  }

  if (parts[1] === 'modal' && parts[2] === 'add') {
    const list = parts[3];
    if (!['done', 'today'].includes(list)) throw new Error('Kategori tugas D2D tidak dikenal.');
    try {
      store.addSubTasks(
        interaction.guildId,
        interaction.user.id,
        getDisplayName(interaction),
        list,
        interaction.fields.getTextInputValue('mainTask'),
        interaction.fields.getTextInputValue('subTasks'),
        dateKey
      );
    } catch (error) {
      await interaction.reply({ content: error.message, ...EPHEMERAL });
      return true;
    }
    await acknowledgeTaskChange(interaction, store, 'Main Task dan task berhasil diperbarui.');
    return true;
  }

  if (parts[1] === 'select') {
    const [, , action, list] = parts;
    if (!['mark:today', 'remove:today', 'remove:done'].includes(`${action}:${list}`)) {
      throw new Error('Pilihan task D2D tidak dikenal.');
    }
    const selected = String(interaction.values?.[0] ?? '');
    if (selected.startsWith('id:')) {
      const target = [interaction.guildId, interaction.user.id, getDisplayName(interaction), selected.slice(3)];
      if (action === 'mark') store.updateStructuredTask(...target, { status: 'Done' }, dateKey);
      else store.removeStructuredTask(...target, dateKey);
      await acknowledgeTaskChange(interaction, store, 'Task berhasil diperbarui.');
      return true;
    }
    const { groupIndex, taskIndex } = parseTaskPosition(selected);
    if (action === 'mark' && list === 'today') {
      store.markSubTaskDone(
        interaction.guildId,
        interaction.user.id,
        getDisplayName(interaction),
        groupIndex,
        taskIndex,
        dateKey
      );
    } else if (action === 'remove' && ['done', 'today'].includes(list)) {
      store.removeSubTask(
        interaction.guildId,
        interaction.user.id,
        getDisplayName(interaction),
        list,
        groupIndex,
        taskIndex,
        dateKey
      );
    } else {
      throw new Error('Pilihan task D2D tidak dikenal.');
    }
    await acknowledgeTaskChange(interaction, store, 'Task berhasil diperbarui.');
    return true;
  }

  if (parts[1] === 'category') {
    const [, , action] = parts;
    const list = interaction.values?.[0];
    if (!['add', 'remove'].includes(action) || !['done', 'today'].includes(list)) {
      throw new Error('Kategori task D2D tidak dikenal.');
    }
    const report = getReport(interaction, store, dateKey);
    if (action === 'add') {
      await interaction.showModal(buildAddTaskModal(list, report.date));
      return true;
    }

    const payload = buildTaskSelect(report, 'remove', list);
    if (!payload) {
      await interaction.update({
        content: 'Belum ada task pada kategori tersebut.',
        components: [],
        allowedMentions: { parse: [] },
      });
      return true;
    }
    await interaction.update({
      content: payload.content,
      components: payload.components,
      allowedMentions: payload.allowedMentions,
    });
    return true;
  }

  if (parts[1] === 'publish') {
    await publishReport(interaction, store, now);
    return true;
  }

  if (parts[1] === 'add' && ['done', 'today'].includes(parts[2])) {
    await interaction.showModal(buildAddTaskModal(parts[2], dateKey ?? getReport(interaction, store).date));
    return true;
  }

  if (parts[1] === 'add') {
    const report = getReport(interaction, store, dateKey);
    await interaction.reply(buildTaskCategorySelect('add', report));
    return true;
  }

  if (parts[1] === 'mark' && parts[2] === 'today') {
    await openTaskSelector(interaction, store, 'mark', 'today');
    return true;
  }

  if (parts[1] === 'remove' && ['done', 'today'].includes(parts[2])) {
    await openTaskSelector(interaction, store, 'remove', parts[2]);
    return true;
  }

  if (parts[1] === 'remove') {
    const report = getReport(interaction, store, dateKey);
    await interaction.reply(buildTaskCategorySelect('remove', report));
    return true;
  }

  return true;
}
