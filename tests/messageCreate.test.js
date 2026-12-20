import test from 'node:test';
import assert from 'node:assert/strict';
import { onMessageCreate } from '../src/events/messageCreate.js';
import { createFakeMessage, makeGenerate } from './helpers/fakes.js';

function createMessage({
  content = 'reply text',
  reference = { messageId: 'message-ref' },
  authorId = 'user-1',
  authorBot = false,
  guildId = 'guild-1',
  targetAuthorId = 'bot-1',
  botId = 'bot-1',
} = {}) {
  const fetched = [];
  const replies = [];
  const targetMessage = {
    id: reference?.messageId,
    content: 'Altair message',
    author: { id: targetAuthorId, bot: targetAuthorId === botId, username: 'Altair' },
  };
  const message = {
    content,
    reference,
    guildId,
    channelId: 'channel-1',
    author: { id: authorId, bot: authorBot },
    inGuild: () => Boolean(guildId),
    channel: {
      messages: {
        fetch: async (id) => {
          fetched.push(id);
          return targetMessage;
        },
      },
    },
    reply: async (payload) => replies.push(payload),
    client: { user: { id: botId } },
  };
  return { message, targetMessage, fetched, replies };
}

test('messageCreate - reply ke pesan Altair menjalankan handler tanpa mention dan memberi pesan rujukan', async () => {
  const { message, targetMessage, fetched } = createMessage();
  const calls = [];

  await onMessageCreate(message, {
    handleTaskMessage: async () => false,
    handle: async (...args) => calls.push(args),
  });

  assert.deepEqual(fetched, ['message-ref']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], message);
  assert.equal(calls[0][1], 'reply text');
  assert.equal(calls[0][2].referencedMessage, targetMessage);
});

test('messageCreate - reply tanpa mention meneruskan konteks ke proses AI', async () => {
  const { message } = createFakeMessage();
  message.channel.isThread = () => true;
  message.channel.parentId = '300000000000000005';
  message.reference = { messageId: 'altair-message' };
  message.channel.messages.fetch = async () => ({
    id: 'altair-message',
    content: 'Pengingat: waktunya makan siang.',
    author: { id: 'bot1', bot: true, username: 'Altair' },
    attachments: new Map(),
  });
  const { generate, calls } = makeGenerate({ text: 'Iya, jangan sampai telat makan.' });

  await onMessageCreate(message, {
    handleMentionOptions: { generate },
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].messages.at(-1).text.includes('[PESAN YANG DI-REPLY] (dari Altair):\nPengingat: waktunya makan siang.'));
});

test('messageCreate - reply ke pesan pengguna lain tidak menjalankan handler', async () => {
  const { message, fetched } = createMessage({ targetAuthorId: 'another-user' });
  let called = false;

  await onMessageCreate(message, {
    handle: async () => { called = true; },
  });

  assert.deepEqual(fetched, ['message-ref']);
  assert.equal(called, false);
});

test('messageCreate - pesan biasa tanpa mention atau reply Altair diabaikan', async () => {
  const { message } = createMessage({ content: 'obrolan biasa', reference: null });
  let called = false;

  await onMessageCreate(message, {
    handle: async () => { called = true; },
  });

  assert.equal(called, false);
});

test('messageCreate - mention tetap diproses walau reply bukan ke pesan Altair', async () => {
  const { message } = createMessage({
    content: '<@bot-1> halo',
    targetAuthorId: 'another-user',
  });
  const calls = [];

  await onMessageCreate(message, {
    handleTaskMessage: async () => false,
    handle: async (...args) => calls.push(args),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'halo');
  assert.equal(calls[0][2].referencedMessage.id, 'message-ref');
});

test('messageCreate - typing dimulai sebelum validasi intent untuk mention langsung', async () => {
  const { message, channel } = createFakeMessage({ content: '<@bot1> halo' });
  let typingStarted = false;
  let typingWasStartedBeforeIntent = false;
  channel.sendTyping = async () => { typingStarted = true; };
  message.mentions = { has: () => true };

  await onMessageCreate(message, {
    analyzeMessageIntent: async () => {
      typingWasStartedBeforeIntent = typingStarted;
      return { is_work_task: false };
    },
    handle: async () => {},
  });

  assert.equal(typingWasStartedBeforeIntent, true);
});

test('messageCreate - mention chat di dalam thread dibalas pada channel thread', async () => {
  const { message, ops } = createFakeMessage({
    content: '<@bot1> halo dari thread',
  });
  const { generate, calls } = makeGenerate();
  message.channel.isThread = () => true;
  message.channel.parentId = '300000000000000005';
  message.mentions = { has: (user) => user.id === 'bot1' };
  let repliedInsideThread = false;
  const reply = message.reply.bind(message);
  message.reply = async (...args) => {
    repliedInsideThread = message.channel.isThread();
    return reply(...args);
  };

  await onMessageCreate(message, { handleMentionOptions: { generate } });

  assert.equal(calls.length, 1);
  assert.equal(repliedInsideThread, true);
  assert.ok(ops.some((operation) => operation.op === 'reply'));
});

test('messageCreate - permintaan QC di thread tiket tidak membuat thread baru', async () => {
  const { message } = createFakeMessage({
    content: '<@bot1> cek desain revisi terbaru',
  });
  message.channel.isThread = () => true;
  message.channel.parentId = '300000000000000005';
  message.mentions = { has: (user) => user.id === 'bot1' };
  let ticketHandlerCalled = false;
  const chatCalls = [];

  await onMessageCreate(message, {
    handleTaskMessage: async () => {
      ticketHandlerCalled = true;
      return true;
    },
    handle: async (...args) => chatCalls.push(args),
  });

  assert.equal(ticketHandlerCalled, false);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0][1], 'cek desain revisi terbaru');
});

test('messageCreate - mention saat reply mengambil pesan rujukan melalui fetchReference', async () => {
  const { message } = createMessage({
    content: '<@bot-1> cek desain',
    reference: { messageId: 'original-message' },
    targetAuthorId: 'member-a',
  });
  const original = {
    id: 'original-message',
    content: 'Brief dan poster acara.',
    author: { id: 'member-a' },
    attachments: new Map([['image-1', { id: 'image-1', name: 'poster.png' }]]),
  };
  let fetchReferenceCalled = false;
  let receivedContext;
  message.fetchReference = async () => {
    fetchReferenceCalled = true;
    return original;
  };
  message.mentions = { has: () => true };

  await onMessageCreate(message, {
    handleTaskMessage: async (_message, workflowDeps) => {
      receivedContext = workflowDeps;
      return true;
    },
  });

  assert.equal(fetchReferenceCalled, true);
  assert.equal(receivedContext.referencedMessage, original);
  assert.equal(receivedContext.text, 'cek desain');
});

test('messageCreate - teks mention tanpa mention pengguna bot tidak diproses', async () => {
  const { message } = createMessage({
    content: '<@bot-1> cek desain',
    reference: null,
  });
  message.mentions = { has: () => false };
  let called = false;

  await onMessageCreate(message, {
    handleTaskMessage: async () => false,
    handle: async () => { called = true; },
  });

  assert.equal(called, false);
});

test('messageCreate - pertanyaan tentang review desain diteruskan ke chat, bukan tiket', async () => {
  const { message } = createMessage({
    content: '<@bot-1> Apa itu review desain?',
    reference: null,
  });
  const chatCalls = [];

  await onMessageCreate(message, {
    analyzeMessageIntent: async () => ({
      is_work_task: false,
      ticket_type: 'OBROLAN',
      thread_title: '',
      response: 'Penjelasan tentang review desain.',
    }),
    handle: async (...args) => chatCalls.push(args),
  });

  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0][1], 'Apa itu review desain?');
});

test('messageCreate - mention sapaan malam langsung ke chat tanpa memanggil handler tiket', async () => {
  const { message } = createMessage({
    content: '<@bot-1> selamat malam',
    reference: null,
  });
  let ticketHandlerCalled = false;
  const chatCalls = [];

  await onMessageCreate(message, {
    handleTaskMessage: async () => {
      ticketHandlerCalled = true;
      return true;
    },
    handle: async (...args) => chatCalls.push(args),
  });

  assert.equal(ticketHandlerCalled, false);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0][1], 'selamat malam');
});

test('messageCreate - event dengan ID sama hanya menghasilkan satu balasan', async () => {
  const { message } = createMessage({
    content: '<@bot-1> selamat malam',
    reference: null,
  });
  message.id = 'discord-message-duplicate';
  const chatCalls = [];
  const deps = { handle: async (...args) => chatCalls.push(args) };

  await onMessageCreate(message, deps);
  await onMessageCreate(message, deps);

  assert.equal(chatCalls.length, 1);
});

test('messageCreate - lock per pengguna menahan generasi paralel dan dibuka setelah selesai', async () => {
  const first = createMessage({ content: '<@bot-1> halo', reference: null });
  first.message.id = 'lock-user-first';
  first.message.channel.isThread = () => true;
  const second = createMessage({ content: '<@bot-1> halo lagi', reference: null });
  second.message.id = 'lock-user-second';
  second.message.channel.isThread = () => true;
  const third = createMessage({ content: '<@bot-1> halo lagi', reference: null });
  third.message.id = 'lock-user-third';
  third.message.channel.isThread = () => true;

  let markStarted;
  let releaseFirst;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const firstWork = new Promise((resolve) => { releaseFirst = resolve; });
  let callCount = 0;
  const firstRun = onMessageCreate(first.message, {
    handle: async () => {
      callCount += 1;
      markStarted();
      await firstWork;
    },
  });

  await started;
  await onMessageCreate(second.message, { handle: async () => { callCount += 1; } });
  assert.equal(callCount, 1);

  releaseFirst();
  await firstRun;
  await onMessageCreate(third.message, { handle: async () => { callCount += 1; } });
  assert.equal(callCount, 2);
});

test('messageCreate - lock per pengguna selalu dilepas setelah handler melempar error', async () => {
  const first = createMessage({ content: '<@bot-1> halo', reference: null });
  first.message.id = 'lock-user-error';
  first.message.channel.isThread = () => true;
  await assert.rejects(onMessageCreate(first.message, {
    handle: async () => { throw new Error('test failure'); },
  }), /test failure/);

  const retry = createMessage({ content: '<@bot-1> halo lagi', reference: null });
  retry.message.id = 'lock-user-after-error';
  retry.message.channel.isThread = () => true;
  let called = false;
  await onMessageCreate(retry.message, { handle: async () => { called = true; } });
  assert.equal(called, true);
});

test('messageCreate - pesan dalam thread selalu melanjutkan chat tanpa classifier atau ticket handler', async () => {
  const { message } = createMessage({
    content: '<@bot-1> buat task desain baru',
    reference: null,
  });
  message.channel.isThread = () => true;
  let ticketHandlerCalled = false;
  const chatCalls = [];

  await onMessageCreate(message, {
    handleTaskMessage: async () => {
      ticketHandlerCalled = true;
      return true;
    },
    handle: async (...args) => chatCalls.push(args),
  });

  assert.equal(ticketHandlerCalled, false);
  assert.equal(chatCalls.length, 1);
});

test('messageCreate - tiket hanya diteruskan setelah intent menyatakan work-task secara eksplisit', async () => {
  const { message } = createMessage({
    content: '<@bot-1> tolong cek desain ini',
    reference: null,
  });
  const calls = [];

  await onMessageCreate(message, {
    analyzeMessageIntent: async () => ({
      is_work_task: true,
      ticket_type: 'CEK_DESAIN',
      thread_title: 'Poster Acara Baru',
      response: '',
    }),
    handleTaskMessage: async (...args) => calls.push(args),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].intent.is_work_task, true);
});

test('messageCreate - gagal membaca reply pada percakapan antar-member (tanpa mention) tidak mengirim pesan error nyasar', async () => {
  const { message, replies } = createMessage({
    content: 'iya setuju sama yang tadi',
    reference: { messageId: 'deleted-msg' },
    targetAuthorId: 'another-user',
  });
  message.fetchReference = async () => {
    throw new Error('Unknown Message');
  };
  let handlerCalled = false;

  await onMessageCreate(message, {
    handle: async () => { handlerCalled = true; },
  });

  assert.equal(handlerCalled, false);
  assert.equal(replies.length, 0, 'tidak boleh menyela percakapan member lain');
});

test('messageCreate - reply dari bot lain ke pesan Altair merespon sesuai ketikan bot lain tanpa memicu tiket', async () => {
  const { message, targetMessage, fetched } = createMessage({
    content: 'Halo Altair, menurutmu anime musim ini mana yang paling menarik?',
    authorId: 'other-bot-1',
    authorBot: true,
    targetAuthorId: 'bot-1',
    botId: 'bot-1',
  });
  message.id = 'bot-reply-1';
  let intentCalled = false;
  let ticketCalled = false;
  const calls = [];

  await onMessageCreate(message, {
    analyzeMessageIntent: async () => {
      intentCalled = true;
      return { is_work_task: true, ticket_type: 'TASK_BARU' };
    },
    handleTaskMessage: async () => {
      ticketCalled = true;
      return true;
    },
    handle: async (...args) => calls.push(args),
  });

  assert.deepEqual(fetched, ['message-ref']);
  assert.equal(intentCalled, false);
  assert.equal(ticketCalled, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'Halo Altair, menurutmu anime musim ini mana yang paling menarik?');
  assert.equal(calls[0][2].referencedMessage, targetMessage);
});

test('messageCreate - reply dari bot lain diteruskan penuh ke AI dan membalas tanpa tombol aksi', async () => {
  const { message, ops } = createFakeMessage({
    content: '<@bot1> coba kasih pendapat singkat soal desain minimalis',
    authorId: 'partner-bot',
    channelId: 'bot-chat-e2e',
  });
  message.author = { id: 'partner-bot', bot: true, username: 'PartnerBot' };
  message.member = { displayName: 'PartnerBot' };
  message.mentions = { has: (user) => user.id === 'bot1', repliedUser: { id: 'bot1' } };
  message.reference = { messageId: 'altair-embed-msg' };
  message.channel.messages.fetch = async (arg) => {
    if (arg === 'altair-embed-msg') {
      return {
        id: 'altair-embed-msg',
        content: '',
        embeds: [{ description: 'Desain yang bersih selalu menonjolkan fokus utama.' }],
        author: { id: 'bot1', bot: true, username: 'Altair' },
        attachments: new Map(),
      };
    }
    return new Map();
  };
  const { generate, calls } = makeGenerate({ text: 'Desain minimalis menuntut disiplin ruang kosong dan hierarki.' });

  await onMessageCreate(message, {
    handleMentionOptions: { generate },
  });

  assert.equal(calls.length, 1);
  const prompt = calls[0].messages.at(-1).text;
  assert.ok(prompt.includes('[PESAN YANG DI-REPLY] (dari Altair):\nDesain yang bersih selalu menonjolkan fokus utama.'));
  assert.ok(prompt.includes('[KETIKAN LANJUTAN USER]\ncoba kasih pendapat singkat soal desain minimalis'));
  assert.ok(prompt.includes('[PESAN]\ncoba kasih pendapat singkat soal desain minimalis'));
  assert.equal(ops.at(-1).op, 'reply');
  assert.equal(ops.at(-1).payload.content, 'Desain minimalis menuntut disiplin ruang kosong dan hierarki.');
  assert.equal(ops.at(-1).payload.components, undefined);
});

test('messageCreate - reply dari bot lain yang memakai embed tanpa content polos tetap dibaca', async () => {
  const { message } = createMessage({
    content: '',
    authorId: 'embed-bot',
    authorBot: true,
    targetAuthorId: 'bot-1',
    botId: 'bot-1',
  });
  message.id = 'bot-embed-reply';
  message.embeds = [{ title: 'Pertanyaan', description: 'Bagaimana warna aksen terbaik untuk poster malam?' }];
  const calls = [];

  await onMessageCreate(message, {
    handle: async (...args) => calls.push(args),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'Pertanyaan\nBagaimana warna aksen terbaik untuk poster malam?');
});

test('messageCreate - bot lain yang hanya mengirim pesan biasa, mention tanpa reply, reply ke selain Altair, webhook, atau diri sendiri diabaikan', async () => {
  const cases = [
    // Bot lain tanpa reply (meski mention Altair)
    createMessage({ content: '<@bot-1> halo', reference: null, authorId: 'other-bot', authorBot: true }).message,
    // Bot lain reply ke member lain (meski mention Altair)
    createMessage({ content: '<@bot-1> halo', reference: { messageId: 'ref-x' }, authorId: 'other-bot', authorBot: true, targetAuthorId: 'user-2' }).message,
    // Altair sendiri (mencegah self-loop)
    createMessage({ content: 'balasan sendiri', reference: { messageId: 'ref-self' }, authorId: 'bot-1', authorBot: true, targetAuthorId: 'bot-1' }).message,
    // Webhook reply ke Altair
    Object.assign(createMessage({ content: 'dari webhook', authorId: 'hook-1', authorBot: true, targetAuthorId: 'bot-1' }).message, { webhookId: 'wh-1' }),
    // Bot lain reply kosong tanpa teks, embed, maupun lampiran
    createMessage({ content: '   ', authorId: 'empty-bot', authorBot: true, targetAuthorId: 'bot-1' }).message,
  ];

  let called = 0;
  for (const [index, msg] of cases.entries()) {
    msg.id = `ignored-bot-case-${index}`;
    await onMessageCreate(msg, { handle: async () => { called += 1; } });
  }

  assert.equal(called, 0);
});

test('messageCreate - batas balasan beruntun bot-ke-bot mencegah infinite loop dan reset saat manusia ikut bicara', async () => {
  let nowMs = 10000;
  let calls = 0;
  const makeBotReply = (id) => {
    const { message } = createMessage({
      content: `balasan ${id}`,
      authorId: 'loop-bot',
      authorBot: true,
      targetAuthorId: 'bot-1',
      botId: 'bot-1',
    });
    message.id = id;
    message.channelId = 'loop-channel';
    return message;
  };
  const deps = {
    botReplyMaxTurns: 2,
    botReplyWindowMs: 60000,
    now: () => nowMs,
    handle: async () => { calls += 1; },
  };

  await onMessageCreate(makeBotReply('loop-1'), deps);
  await onMessageCreate(makeBotReply('loop-2'), deps);
  await onMessageCreate(makeBotReply('loop-3'), deps);
  assert.equal(calls, 2, 'balasan ke-3 beruntun ditahan untuk mencegah infinite loop');

  // Manusia mengirim pesan di channel yang sama -> counter di-reset
  const { message: humanMsg } = createMessage({
    content: 'halo semua',
    reference: null,
    authorId: 'human-1',
    authorBot: false,
  });
  humanMsg.id = 'human-reset-1';
  humanMsg.channelId = 'loop-channel';
  await onMessageCreate(humanMsg, deps);

  await onMessageCreate(makeBotReply('loop-4'), deps);
  assert.equal(calls, 3, 'setelah manusia berbicara, bot lain dapat dibalas kembali');
});

test('messageCreate - reply bot lain dengan kata "help" atau "kolase ..." tetap dijawab sebagai obrolan, bukan command', async () => {
  for (const [index, text] of ['help', 'kolase warna apa yang cocok?'].entries()) {
    const { message } = createFakeMessage({
      content: text,
      authorId: `chat-bot-${index}`,
      channelId: `bot-no-cmd-${index}`,
    });
    message.author = { id: `chat-bot-${index}`, bot: true, username: 'ChatBot' };
    message.member = { displayName: 'ChatBot' };
    message.reference = { messageId: `altair-ref-${index}` };
    message.channel.messages.fetch = async (arg) => {
      if (arg === `altair-ref-${index}`) {
        return {
          id: `altair-ref-${index}`,
          content: 'Ada yang ingin dibahas?',
          author: { id: 'bot1', bot: true, username: 'Altair' },
          attachments: new Map(),
        };
      }
      return new Map();
    };
    const { generate, calls } = makeGenerate({ text: 'Jawaban obrolan natural.' });

    await onMessageCreate(message, { handleMentionOptions: { generate } });

    assert.equal(calls.length, 1);
    const prompt = calls[0].messages.at(-1).text;
    assert.ok(prompt.includes(`[PESAN]\n${text}`), `kata "${text}" harus tetap utuh sebagai obrolan`);
  }
});
