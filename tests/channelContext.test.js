import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import {
  buildCompactDiscordContext,
  buildMentionContext,
  detectDiscordRoomKind,
  extractEmbedText,
  fetchChannelHistory,
} from '../src/services/channelContext.js';

const entry = (id, username, content, createdTimestamp, extra = {}) => ({
  id,
  content,
  createdTimestamp,
  author: { id: username, username, bot: false },
  member: { displayName: username },
  attachments: new Map(),
  ...extra,
});

test('Riwayat channel - disusun lama ke baru, mengecualikan pesan pemanggil dan bot lain', async () => {
  const caller = entry('current', 'rina', 'yang tadi?', 4);
  caller.client = { user: { id: 'altair' } };
  caller.channel = { messages: { fetch: async (options) => {
    assert.deepEqual(options, { limit: 4 });
    return new Map([
      ['other', entry('other', 'bot-lain', 'promosi', 3, { author: { id: 'bot-lain', username: 'PromoBot', bot: true } })],
      ['altair', entry('altair', 'altair', 'Saya ingat.', 2, { author: { id: 'altair', username: 'Altair', bot: true } })],
      ['new', entry('new', 'budi', 'topik akhir', 3)],
      ['old', entry('old', 'rina', 'topik awal', 1)],
      ['current', caller],
    ]);
  } } };

  const messages = await fetchChannelHistory(caller, { limit: 3 });
  assert.deepEqual(messages.map((message) => message.id), ['old', 'altair', 'new']);
});

test('Blok konteks - format tetap, lampiran diberi penanda, pesan panjang dipotong, dan reply lama tetap ada', () => {
  const caller = {
    guildId: 'guild-id',
    guild: { name: 'Server Uji' },
    channelId: 'channel-id',
    channel: { name: 'santai', topic: 'obrolan umum' },
    client: { user: { id: 'altair' } },
    reference: { messageId: 'outside-window' },
  };
  const history = [
    entry('1', 'rina', 'x'.repeat(20), 1, {
      attachments: new Map([['image', { name: 'foto.png', contentType: 'image/png' }]]),
    }),
    entry('2', 'Altair', 'Jawaban lama', 2, { author: { id: 'altair', username: 'bot', bot: true } }),
  ];
  const referenced = entry('outside-window', 'Budi', 'pesan yang dibalas', 0);

  const context = buildMentionContext(caller, 'Rina', history, referenced, { maxMessageChars: 20 });
  assert.equal(context, [
    '[KONTEKS]',
    'Server: Server Uji',
    'Channel: #santai | Topik: obrolan umum',
    'Pengirim: Rina',
    'Riwayat (lama ke baru):',
    'Budi: pesan yang dibalas',
    'rina: xxxxxxxxxx… [gambar]',
    'Altair: Jawaban lama',
  ].join('\n'));
});

test('buildCompactDiscordContext - merangkum lokasi thread/forum, mention, aset media, dan rujukan reply dalam 1 baris', () => {
  const message = {
    guild: { name: 'Multimedia HQ' },
    author: { id: 'u1', username: 'rina_dsgn' },
    client: { user: { id: 'altair' } },
    channel: {
      name: 'revisi-poster-summer',
      type: ChannelType.PublicThread,
      parent: { name: 'promotional-design', type: ChannelType.GuildText, topic: 'Brief campaign promo' },
    },
    mentions: {
      users: new Map([
        ['altair', { id: 'altair', username: 'Altair' }],
        ['u2', { id: 'u2', username: 'budi_pm', globalName: 'Budi PM' }],
      ]),
      roles: new Map([['r1', { id: 'r1', name: 'Desainer' }]]),
    },
    attachments: new Map([['a1', { id: 'a1', name: 'slide1.png', contentType: 'image/png' }]]),
    embeds: [{ title: 'Preview' }],
    stickers: new Map([['s1', { name: 'jempol' }]]),
  };
  const referenced = entry('ref1', 'Budi', 'Tolong cek kontras headline merah di bagian atas', 0);

  assert.equal(detectDiscordRoomKind(message.channel), 'Thread');
  const line = buildCompactDiscordContext(message, 'Rina', referenced);
  assert.ok(!line.includes('\n'), 'harus tepat 1 baris');
  assert.match(line, /^\[Ctx: Server=Multimedia HQ \| #revisi-poster-summer \(Thread di #promotional-design\)/);
  assert.match(line, /Topik: Brief campaign promo/);
  assert.match(line, /Pengirim: Rina \(@rina_dsgn\)/);
  assert.match(line, /Mention: @Budi PM, @Desainer/);
  assert.match(line, /Media: 1 gambar, 1 embed, stiker\(jempol\)/);
  assert.match(line, /ReplyKe: Budi: "Tolong cek kontras headline merah/);
});

test('Riwayat channel - saat pemanggil adalah bot lain, riwayat bot tersebut ikut disertakan sambil tetap mengecualikan bot ketiga', async () => {
  const caller = entry('current', 'PartnerBot', 'lanjutan obrolan', 5, {
    author: { id: 'partner-bot', username: 'PartnerBot', bot: true },
  });
  caller.client = { user: { id: 'altair' } };
  caller.channel = {
    messages: {
      fetch: async () => new Map([
        ['third', entry('third', 'PromoBot', 'iklan', 4, { author: { id: 'promo-bot', username: 'PromoBot', bot: true } })],
        ['partner', entry('partner', 'PartnerBot', 'sapaan awal', 2, { author: { id: 'partner-bot', username: 'PartnerBot', bot: true } })],
        ['altair', entry('altair', 'Altair', 'Balasan Altair', 3, { author: { id: 'altair', username: 'Altair', bot: true } })],
        ['human', entry('human', 'rina', 'halo', 1)],
        ['current', caller],
      ]),
    },
  };

  const messages = await fetchChannelHistory(caller, { limit: 4 });
  assert.deepEqual(messages.map((message) => message.id), ['human', 'partner', 'altair']);
});

test('extractEmbedText - mengekstrak judul, deskripsi, dan field embed dengan rapi', () => {
  const text = extractEmbedText([
    {
      title: 'Ringkasan',
      description: 'Isi utama embed',
      fields: [{ name: 'Topik', value: 'Desain' }],
    },
  ]);
  assert.equal(text, 'Ringkasan\nIsi utama embed\nTopik: Desain');
});
