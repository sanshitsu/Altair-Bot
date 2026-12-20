/**
 * Objek Discord palsu untuk pengujian: mencatat setiap operasi sehingga tes dapat
 * memeriksa apa yang dikirim Altair tanpa terhubung ke Discord sungguhan.
 */

export const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64),
]);

let fakeId = 0;
const nextFakeId = (prefix) => `${prefix}-${++fakeId}`;

export function makeAttachment(overrides = {}) {
  return {
    id: overrides.id ?? nextFakeId('att'),
    name: 'draft.png',
    url: 'https://cdn.discordapp.com/attachments/1/2/draft.png',
    size: PNG_BYTES.length,
    contentType: 'image/png',
    width: 1080,
    height: 1350,
    ...overrides,
  };
}

/** Mengganti globalThis.fetch sementara; mengembalikan fungsi pemulih. */
const fetchOverrides = [];
let originalFetch;

export function stubFetch(handler) {
  if (typeof handler !== 'function') throw new TypeError('handler harus berupa fungsi');
  if (fetchOverrides.length === 0) originalFetch = globalThis.fetch;

  const override = { handler, restored: false };
  fetchOverrides.push(override);
  globalThis.fetch = handler;
  return () => {
    if (override.restored) return;
    override.restored = true;

    while (fetchOverrides.at(-1)?.restored) fetchOverrides.pop();
    globalThis.fetch = fetchOverrides.at(-1)?.handler ?? originalFetch;
    if (fetchOverrides.length === 0) originalFetch = undefined;
  };
}

export function pngResponse() {
  return new Response(PNG_BYTES, { status: 200, headers: { 'content-length': String(PNG_BYTES.length) } });
}

/** Generator LLM palsu: mengembalikan teks tetap dan mencatat argumennya. */
export function makeGenerate(result = {}) {
  const calls = [];
  const generate = async (params) => {
    calls.push(params);
    const value = typeof result === 'function' ? await result(params, calls.length) : result;
    return {
      text: 'Jawaban uji dari Altair.',
      modelUsed: 'model-uji',
      keyUsedIndex: 1,
      finishReason: 'STOP',
      blocked: false,
      truncated: false,
      usage: null,
      ...value,
    };
  };
  return { generate, calls };
}

export function createFakeMessage({
  content = '',
  authorId = nextFakeId('u'),
  guildId = 'g1',
  channelId = 'c1',
  channelName = 'ngobrol-umum',
  attachments = [],
  isAdmin = false,
  failReply = false,
  failSend = false,
} = {}) {
  const ops = [];

  const channel = {
    id: channelId,
    name: channelName,
    sendTyping: async () => {},
    send: async (payload) => {
      if (failSend) throw new Error('send gagal');
      ops.push({ op: 'send', payload });
      return {};
    },
    messages: {
      fetch: async () => {
        throw new Error('tidak ada');
      },
    },
  };

  const message = {
    id: nextFakeId('msg'),
    content,
    guildId,
    channelId,
    guild: { id: guildId, ownerId: 'owner-lain' },
    inGuild: () => true,
    author: { id: authorId, bot: false, username: 'penguji' },
    member: {
      displayName: 'Penguji',
      permissions: { has: () => isAdmin },
    },
    attachments: new Map(attachments.map((a) => [a.id, a])),
    reference: null,
    client: { user: { id: 'bot1', username: 'Altair' }, ws: { ping: 42 } },
    channel,
    reply: async (payload) => {
      if (failReply) throw new Error('reply gagal');
      ops.push({ op: 'reply', payload });
      return {
        edit: async (editedPayload) => {
          ops.push({ op: 'edit', payload: editedPayload });
        },
      };
    },
  };

  return { message, ops, channel };
}

export function createFakeInteraction({
  commandName = 'chat',
  options = {},
  userId = nextFakeId('u'),
  guildId = 'g1',
  channelId = 'c1',
  channelName = 'ngobrol-umum',
  isAdmin = false,
  isAutocomplete = false,
  failEditReply = false,
  inGuild = true,
  targetMessage = null,
  customId = null,
} = {}) {
  const ops = [];

  const interaction = {
    commandName,
    customId,
    guildId: inGuild ? guildId : null,
    channelId,
    guild: inGuild ? { id: guildId, ownerId: 'owner-lain' } : null,
    user: { id: userId, username: 'penguji' },
    member: { displayName: 'Penguji' },
    memberPermissions: { has: () => isAdmin },
    targetMessage,
    deferred: false,
    replied: false,
    inGuild: () => inGuild,
    channel: {
      id: channelId,
      name: channelName,
      send: async (payload) => {
        ops.push({ op: 'channel.send', payload });
      },
    },
    client: { user: { id: 'bot1', username: 'Altair' }, ws: { ping: 12 } },
    options: {
      getString: (name, required = false) => {
        const value = options[name] ?? null;
        if (required && value === null) throw new Error(`opsi wajib ${name} kosong`);
        return value;
      },
      getAttachment: (name) => options[name] ?? null,
      getFocused: () => options.__focused ?? '',
    },
    isChatInputCommand: () => !isAutocomplete && customId === null && !targetMessage,
    isMessageContextMenuCommand: () => Boolean(targetMessage),
    isButton: () => customId !== null,
    isAutocomplete: () => isAutocomplete,
    deferReply: async (opts) => {
      if (interaction.deferred || interaction.replied) throw new Error('interaksi sudah dijawab');
      interaction.deferred = true;
      ops.push({ op: 'deferReply', opts });
    },
    editReply: async (payload) => {
      if (failEditReply) throw new Error('editReply gagal');
      if (!interaction.deferred && !interaction.replied) throw new Error('interaksi belum dijawab');
      interaction.replied = true;
      ops.push({ op: 'editReply', payload });
    },
    followUp: async (payload) => {
      if (!interaction.deferred && !interaction.replied) throw new Error('interaksi belum dijawab');
      interaction.replied = true;
      ops.push({ op: 'followUp', payload });
    },
    reply: async (payload) => {
      if (interaction.deferred || interaction.replied) throw new Error('interaksi sudah dijawab');
      interaction.replied = true;
      ops.push({ op: 'reply', payload });
    },
    respond: async (choices) => {
      ops.push({ op: 'respond', choices });
    },
  };

  return { interaction, ops };
}

export function embedJson(payload) {
  return payload.embeds?.[0]?.toJSON?.() ?? payload.embeds?.[0] ?? null;
}
