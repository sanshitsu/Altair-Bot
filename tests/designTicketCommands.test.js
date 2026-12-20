import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { findSlashCommand } from '../src/commands/index.js';

function makeInteraction(commandName, optionValues, attachments = {}) {
  const operations = [];
  const ticketMessage = {
    id: 'control-message',
    author: { id: 'bot-1' },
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
    parentId: 'task-room',
    name: '',
    async send(payload) {
      if (payload.embeds) {
        ticketMessage.embeds = payload.embeds.map((embed) => embed.toJSON());
        ticketMessage.components = payload.components;
        return ticketMessage;
      }
      return { id: 'thread-reply' };
    },
  };
  const anchor = {
    hasThread: false,
    async startThread(options) {
      thread.name = options.name;
      return thread;
    },
  };
  const room = {
    id: 'task-room',
    name: 'altair-room',
    isTextBased: () => true,
    send: async () => anchor,
  };
  const interaction = {
    commandName,
    guildId: 'guild-1',
    guild: { channels: { cache: { find: (predicate) => [room].find(predicate) } } },
    channel: { id: 'source-channel' },
    client: { user: { id: 'bot-1' }, channels: { fetch: async () => room } },
    user: { id: '123456789012345678', username: 'penguji' },
    member: { displayName: 'Penguji' },
    options: {
      getString: (name) => optionValues[name] ?? null,
      getAttachment: (name) => attachments[name] ?? null,
    },
    async deferReply(payload) {
      operations.push(['deferReply', payload]);
    },
    async editReply(payload) {
      operations.push(['editReply', payload]);
    },
  };
  return { interaction, operations, thread, ticketMessage };
}

for (const testCase of [
  {
    command: 'cek-desain',
    options: { catatan: 'Periksa tipografi poster', deadline: '2026-12-01' },
    attachmentOption: 'file_desain',
    ticketType: 'Cek Desain',
  },
  {
    command: 'buat-task',
    options: { brief: 'Buat banner promo', deadline: '2026-12-05' },
    attachmentOption: 'referensi',
    ticketType: 'Task',
  },
]) {
  test(`/${testCase.command} membuat tiket bersama dan membalas ephemeral dengan tautan`, async () => {
    const attachment = {
      id: 'attachment-1',
      name: 'contoh.png',
      url: 'https://cdn.discordapp.com/attachments/1/2/contoh.png',
      size: 12,
    };
    const { interaction, operations, thread, ticketMessage } = makeInteraction(
      testCase.command,
      testCase.options,
      { [testCase.attachmentOption]: attachment }
    );
    let analyzedPrompt;
    let analyzedAttachments;

    await findSlashCommand(testCase.command).execute(interaction, {
      copyAttachments: async () => [],
      generateAIResponse: async (source, { promptText }) => {
        analyzedPrompt = promptText;
        analyzedAttachments = [...source.attachments.values()];
        return 'Analisis awal desain.';
      },
    });

    assert.equal(operations[0][0], 'deferReply');
    assert.equal(operations[0][1].flags, MessageFlags.Ephemeral);
    assert.equal(thread.name.startsWith(`[OPEN] ${testCase.ticketType} - Penguji -`), true);
    assert.match(analyzedPrompt, new RegExp(`Deadline pengerjaan: ${testCase.options.deadline}`));
    assert.equal(analyzedAttachments.length, 1);
    assert.equal(ticketMessage.embeds[0].fields.find((field) => field.name === 'Status').value, 'Open / Unassigned');
    assert.equal(ticketMessage.embeds[0].fields.find((field) => field.name === 'Deadline').value, testCase.options.deadline);
    const response = operations.at(-1)[1];
    assert.match(response.content, /https:\/\/discord\.com\/channels\/guild-1\/thread-1/);
    assert.deepEqual(response.allowedMentions.parse, []);
  });
}
