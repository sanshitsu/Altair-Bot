import test from 'node:test';
import assert from 'node:assert/strict';
import { findSlashCommand } from '../src/commands/index.js';
import { config } from '../src/config.js';
import { onInteractionCreate } from '../src/events/interactionCreate.js';
import { handleTaskInteraction, handleTaskMessage } from '../src/handlers/taskWorkflow.js';

const CHANNEL_ID = '300000000000000005';
const WORK_INTENT = {
  is_work_task: true,
  ticket_type: 'CEK_DESAIN',
  thread_title: 'Banner Biru Desain',
  response: 'Saya akan membuat tiket QC desain.',
};
const CHAT_INTENT = {
  is_work_task: false,
  ticket_type: 'OBROLAN',
  thread_title: '',
  response: 'Jawaban obrolan dari Altair.',
};
const analyzeAs = (intent) => async () => intent;

function makeThread() {
  const sent = [];
  const lifecycle = [];
  const controlMessage = {
    id: 'control-message',
    author: { id: 'bot1' },
    embeds: [],
    components: [],
    async edit(payload) {
      this.embeds = payload.embeds.map((embed) => embed.toJSON());
      this.components = payload.components;
      return this;
    },
  };
  const thread = {
    id: 'thread-1',
    guildId: 'guild-1',
    parentId: CHANNEL_ID,
    name: '',
    isThread: () => true,
    messages: { fetch: async () => controlMessage },
    async send(payload) {
      sent.push(payload);
      if (payload.embeds) {
        controlMessage.embeds = payload.embeds.map((embed) => embed.toJSON());
        controlMessage.components = payload.components;
        return controlMessage;
      }
      return { id: `thread-message-${sent.length}` };
    },
    async setName(name) {
      lifecycle.push(['name', name]);
      this.name = name;
    },
    async setArchived(value) {
      lifecycle.push(['archived', value]);
    },
    async setLocked(value) {
      lifecycle.push(['locked', value]);
    },
  };
  return { thread, sent, lifecycle, controlMessage };
}

function makeAnchor(thread) {
  return {
    id: 'anchor-message',
    hasThread: false,
    startOptions: null,
    async startThread(options) {
      this.startOptions = options;
      thread.name = options.name;
      return thread;
    },
  };
}

function makeSource({
  channelId = CHANNEL_ID,
  content = '<@bot1> Tolong cek desain banner promosi hari ini',
  attachments = [],
} = {}) {
  const { thread, sent, lifecycle, controlMessage } = makeThread();
  const replies = [];
  const channel = {
    id: channelId,
    isTextBased: () => true,
    send: async () => makeAnchor(thread),
  };
  const anchor = makeAnchor(thread);
  const message = {
    channelId,
    channel,
    guildId: 'guild-1',
    content,
    url: 'https://discord.com/channels/guild-1/source-channel/source-message',
    author: { id: '123456789012345678', username: 'pemberi-tugas', bot: false },
    member: { displayName: 'Pemberi Tugas' },
    attachments: new Map(attachments.map((attachment) => [attachment.id, attachment])),
    client: { user: { id: 'bot1' } },
    inGuild: () => true,
    reply: async (payload) => replies.push(payload),
    ...anchor,
  };
  return { message, thread, sent, lifecycle, controlMessage, channel, replies };
}

function interactionFor({ thread, controlMessage, customId, userId = 'design-member', roles = ['design-team'] }) {
  const ops = [];
  const interaction = {
    customId,
    channel: thread,
    channelId: thread.id,
    guildId: thread.guildId,
    user: { id: userId, bot: false },
    member: { roles: { cache: new Map(roles.map((roleId) => [roleId, {}])) } },
    client: { user: { id: 'bot1' } },
    message: controlMessage,
    guild: {
      members: {
        fetch: async (id) => ({
          id,
          displayName: 'Desainer',
          user: { bot: false },
          roles: { cache: new Map([['design-team', {}]]) },
        }),
      },
    },
    inGuild: () => true,
    isButton: () => true,
    isUserSelectMenu: () => false,
    async reply(payload) {
      ops.push(['reply', payload]);
    },
    async deferReply(payload) {
      ops.push(['deferReply', payload]);
    },
    async editReply(payload) {
      ops.push(['editReply', payload]);
    },
  };
  return { interaction, ops };
}

test('mention cek desain di task-room membuat thread dengan Embed, status, requester, dan tiga tombol', async () => {
  const { message, thread, sent, controlMessage } = makeSource();
  let aiPrompt;

  const handled = await handleTaskMessage(message, {
    analyzeMessageIntent: analyzeAs(WORK_INTENT),
    generateAIResponse: async (_message, { promptText }) => {
      aiPrompt = promptText;
      return 'Ringkasan brief dan hasil QC awal.';
    },
  });

  assert.equal(handled, true);
  assert.match(thread.name, /^\[OPEN\] Cek Desain - Pemberi Tugas - (?:[\p{L}\p{N}]+ ){2,3}[\p{L}\p{N}]+$/u);
  assert.equal(aiPrompt, '[JENIS TIKET: Cek Desain]\n\n[PERMINTAAN MEMBER]\nTolong cek desain banner promosi hari ini');
  assert.equal(sent.length, 1);
  assert.equal(controlMessage.embeds[0].title, 'Cek Desain / QC');
  assert.equal(controlMessage.embeds[0].description, 'Ringkasan brief dan hasil QC awal.');
  assert.deepEqual(
    controlMessage.embeds[0].fields.map(({ name, value }) => [name, value]),
    [['Status', 'Open / Unassigned'], ['Pemberi Tugas', '<@123456789012345678>']]
  );
  assert.equal(controlMessage.components[0].components.length, 3);
  assert.deepEqual(sent[0].allowedMentions.parse, []);
});

test('mention QC dari channel lain disalin ke altair-room sebelum thread dibuat', async () => {
  const { message, thread, controlMessage, replies } = makeSource({
    channelId: 'other-channel',
    content: '<@bot1> QC desain ini, tolong cek brief',
    attachments: [{
      id: 'draft-1',
      name: 'draft.png',
      url: 'https://cdn.discordapp.com/attachments/1/2/draft.png',
      size: 12,
    }],
  });
  let copiedPayload;
  const imageBytes = Buffer.from('design-image');
  const targetChannel = {
    id: CHANNEL_ID,
    isTextBased: () => true,
    send: async (payload) => {
      copiedPayload = payload;
      return makeAnchor(thread);
    },
  };

  await handleTaskMessage(message, {
    analyzeMessageIntent: analyzeAs(WORK_INTENT),
    fetchTargetChannel: async (id) => {
      assert.equal(id, CHANNEL_ID);
      return targetChannel;
    },
    fetchImpl: async (url) => {
      assert.equal(url.hostname, 'cdn.discordapp.com');
      return new Response(imageBytes, { status: 200 });
    },
    generateAIResponse: async () => 'QC awal selesai.',
  });

  assert.match(copiedPayload.content, /QC desain ini, tolong cek brief/);
  assert.match(copiedPayload.content, /Pesan sumber: https:\/\/discord\.com\/channels/);
  assert.deepEqual(copiedPayload.allowedMentions.parse, []);
  assert.equal(copiedPayload.files.length, 1);
  assert.equal(copiedPayload.files[0].name, 'draft.png');
  assert.deepEqual(copiedPayload.files[0].attachment, imageBytes);
  assert.equal(thread.parentId, CHANNEL_ID);
  assert.equal(controlMessage.embeds[0].description, 'QC awal selesai.');
  assert.match(replies[0].content, /Tiket pengecekan desain telah saya buat/);
  assert.deepEqual(replies[0].allowedMentions.parse, []);
});

test('mention obrolan biasa tidak membuat tiket, termasuk di altair-room', async () => {
  const { message, thread, replies } = makeSource({
    content: '<@bot1> ukuran poster A3 berapa px?',
  });
  let analyzed = false;

  const handled = await handleTaskMessage(message, {
    analyzeMessageIntent: analyzeAs(CHAT_INTENT),
    generateAIResponse: async () => {
      analyzed = true;
      return 'Tidak boleh dipanggil.';
    },
  });

  assert.equal(handled, false);
  assert.equal(analyzed, false);
  assert.equal(thread.name, '');
  assert.equal(replies.length, 0);
});

test('pesan non-mention di altair-room tidak membuat tiket', async () => {
  const { message, thread } = makeSource({
    content: 'cek desain banner ini',
  });

  const handled = await handleTaskMessage(message, {
    generateAIResponse: async () => 'Tidak boleh dipanggil.',
  });

  assert.equal(handled, false);
  assert.equal(thread.name, '');
});

test('pertanyaan informasional tentang QC desain tidak membuat tiket', async () => {
  const { message, thread, replies } = makeSource({
    channelId: 'other-channel',
    content: '<@bot1> Apa itu review desain dan bagaimana cara melakukannya?',
  });

  const handled = await handleTaskMessage(message, {
    analyzeMessageIntent: analyzeAs(CHAT_INTENT),
    generateAIResponse: async () => 'Tidak boleh dipanggil.',
  });

  assert.equal(handled, false);
  assert.equal(thread.name, '');
  assert.equal(replies.length, 0);
});

test('mention dengan perintah cek desain membuat tiket meski dikirim dari channel lain', async () => {
  const { message, thread } = makeSource({
    channelId: 'other-channel',
    content: '<@bot1> REVIEW DESAIN ini',
  });
  const targetChannel = {
    id: CHANNEL_ID,
    isTextBased: () => true,
    send: async () => makeAnchor(thread),
  };

  const handled = await handleTaskMessage(message, {
    analyzeMessageIntent: analyzeAs(WORK_INTENT),
    fetchTargetChannel: async () => targetChannel,
    generateAIResponse: async () => 'QC selesai.',
  });

  assert.equal(handled, true);
  assert.match(thread.name, /^\[OPEN\] Cek Desain - /);
});

test('mention yang me-reply brief dan lampiran member lain memakai keduanya untuk analisis tiket', async () => {
  const { message, thread } = makeSource({
    channelId: 'other-channel',
    content: '<@bot1> cek desain',
  });
  const repliedAttachment = {
    id: 'replied-image',
    name: 'draft-reply.png',
    url: 'https://cdn.discordapp.com/attachments/1/3/draft-reply.png',
    size: 12,
    contentType: 'image/png',
  };
  const referencedMessage = {
    content: 'Poster acara, ukuran A3.',
    author: { id: 'author-a', username: 'Designer A' },
    member: { displayName: 'Designer A' },
    attachments: new Map([[repliedAttachment.id, repliedAttachment]]),
  };
  const targetChannel = {
    id: CHANNEL_ID,
    isTextBased: () => true,
    send: async () => makeAnchor(thread),
  };
  let classifierContext;
  let aiPrompt;
  let analyzedAttachments;

  await handleTaskMessage(message, {
    referencedMessage,
    analyzeMessageIntent: async (_message, context) => {
      classifierContext = context;
      return WORK_INTENT;
    },
    fetchTargetChannel: async () => targetChannel,
    copyAttachments: async (attachments) => {
      assert.equal(attachments[0], repliedAttachment);
      return [];
    },
    generateAIResponse: async (source, { promptText }) => {
      aiPrompt = promptText;
      analyzedAttachments = [...source.attachments.values()];
      return 'QC poster selesai.';
    },
  });

  assert.equal(classifierContext.text, 'cek desain');
  assert.equal(classifierContext.referencedMessage, referencedMessage);
  assert.match(aiPrompt, /Poster acara, ukuran A3/);
  assert.deepEqual(analyzedAttachments, [repliedAttachment]);
});

test('pesan tanpa mention bot di luar altair-room tidak membuat tiket', async () => {
  const { message, thread } = makeSource({
    channelId: 'other-channel',
    content: 'cek desain ini',
  });

  const handled = await handleTaskMessage(message, {
    generateAIResponse: async () => 'Tidak boleh dipanggil.',
  });

  assert.equal(handled, false);
  assert.equal(thread.name, '');
});

test('anggota tim desain dapat assign, menandai selesai, dan menutup thread', async () => {
  const previousDesignRoles = config.designTeamRoleIds;
  config.designTeamRoleIds = ['design-team'];
  try {
    const { message, thread, sent, controlMessage, lifecycle } = makeSource();
    await handleTaskMessage(message, { analyzeMessageIntent: analyzeAs(WORK_INTENT), generateAIResponse: async () => 'QC awal.' });

    const assign = interactionFor({
      thread,
      controlMessage,
      customId: 'altair-task:assign',
    });
    await onInteractionCreate(assign.interaction);
    const menu = assign.ops[0][1].components[0].components[0].toJSON();
    assert.equal(menu.type, 5);
    assert.match(menu.custom_id, /^altair-task:assignee:thread-1:control-message$/);
    assert.equal(assign.ops[0][1].flags, 64);

    const selection = interactionFor({
      thread,
      controlMessage,
      customId: menu.custom_id,
    });
    selection.interaction.isButton = () => false;
    selection.interaction.isUserSelectMenu = () => true;
    selection.interaction.values = ['designer-1'];
    await onInteractionCreate(selection.interaction);
    assert.equal(controlMessage.embeds[0].fields[0].value, 'In Progress - Assigned to <@designer-1>');
    assert.equal(sent.at(-1).content, '<@designer-1> Anda saya tugaskan menangani task ini.');
    assert.deepEqual(sent.at(-1).allowedMentions.users, ['designer-1']);

    const done = interactionFor({ thread, controlMessage, customId: 'altair-task:done' });
    await handleTaskInteraction(done.interaction);
    assert.equal(thread.name.startsWith('[DONE]'), true);
    assert.equal(controlMessage.embeds[0].fields[0].value, 'Done / Approved');
    assert.equal(controlMessage.embeds[0].color, 0x2ecc71);
    assert.equal(controlMessage.components[0].components[0].data.disabled, true);

    const close = interactionFor({ thread, controlMessage, customId: 'altair-task:close' });
    await handleTaskInteraction(close.interaction);
    assert.deepEqual(lifecycle.slice(-2), [['locked', true], ['archived', true]]);
    assert.equal(controlMessage.embeds[0].fields[0].value, 'Closed');
    assert.match(sent.at(-1).content, /Task telah ditutup/);
    assert.equal(config.taskChannelId, CHANNEL_ID);
  } finally {
    config.designTeamRoleIds = previousDesignRoles;
  }
});

test('anggota lain tidak dapat menggunakan tombol tiket', async () => {
  const previousDesignRoles = config.designTeamRoleIds;
  config.designTeamRoleIds = ['design-team'];
  try {
    const { message, thread, controlMessage } = makeSource();
    await handleTaskMessage(message, { analyzeMessageIntent: analyzeAs(WORK_INTENT), generateAIResponse: async () => 'QC awal.' });
    const unauthorized = interactionFor({
      thread,
      controlMessage,
      customId: 'altair-task:done',
      userId: 'unrelated-member',
      roles: [],
    });

    await assert.rejects(
      handleTaskInteraction(unauthorized.interaction),
      /Hanya pemberi tugas, admin, atau tim desain/
    );
  } finally {
    config.designTeamRoleIds = previousDesignRoles;
  }
});

test('slash command task-ticket terdaftar untuk brief dan lampiran desain', () => {
  const command = findSlashCommand('task-ticket');
  assert.ok(command);
  assert.equal(command.data.name, 'task-ticket');
  assert.deepEqual(
    command.data.options.map((option) => option.name),
    ['brief', 'draft']
  );
});