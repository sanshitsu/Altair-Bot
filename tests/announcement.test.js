import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateAnnouncementDraft,
  MAX_ANNOUNCEMENT_INPUT_CHARS,
  MAX_ANNOUNCEMENT_MESSAGE_CHARS,
  listAnnouncementTargets,
  sendAnnouncement,
} from '../src/services/announcement.js';

test('announcement - generate membuat draf dengan instruksi format yang rapi', async () => {
  let request;
  const draft = await generateAnnouncementDraft('Besok ada rapat desain jam 10.', {
    generate: async (params) => {
      request = params;
      return { text: '## Pengumuman\n\nRapat desain akan berlangsung besok pukul 10.00.' };
    },
  });

  assert.match(request.system, /baris kosong/);
  assert.match(request.system, /tanpa mengarang fakta/);
  assert.match(request.system, /• Poin 1:/);
  assert.match(request.messages[0].text, /Bahan pengumuman:\nBesok ada rapat desain jam 10\./);
  assert.match(draft, /\n\n/);
});

test('announcement - input kosong dan input terlalu panjang ditolak sebelum generate', async () => {
  let calls = 0;
  const generate = async () => { calls += 1; return { text: 'Draf' }; };

  await assert.rejects(generateAnnouncementDraft('  ', { generate }), /Masukkan inti/);
  await assert.rejects(generateAnnouncementDraft('a'.repeat(MAX_ANNOUNCEMENT_INPUT_CHARS + 1), { generate }), /maksimal/);
  assert.equal(calls, 0);
});

test('announcement - draf kosong atau melewati batas Discord ditolak', async () => {
  await assert.rejects(
    generateAnnouncementDraft('Info', { generate: async () => ({ text: '  ' }) }),
    /tidak menghasilkan draf/
  );
  await assert.rejects(
    generateAnnouncementDraft('Info', {
      generate: async () => ({ text: 'x'.repeat(MAX_ANNOUNCEMENT_MESSAGE_CHARS + 1) }),
    }),
    /melebihi batas/
  );
  await assert.rejects(
    generateAnnouncementDraft('Info', { generate: async () => ({ text: 'Draf terpotong', truncated: true }) }),
    /terpotong/
  );
});

const ALLOWED_TEST_CHANNELS = [
  '111111111111111111',
  '222222222222222222',
  '333333333333333333',
];

test('announcement - mengirim ke target pilihan dan mematikan mention otomatis', async () => {
  let sentPayload;
  const channel = {
    id: '111111111111111111',
    name: 'announcements',
    isTextBased: () => true,
    isThread: () => false,
    send: async (payload) => {
      sentPayload = payload;
      return { id: 'message-id' };
    },
  };
  const client = {
    channels: { fetch: async () => channel },
  };

  const result = await sendAnnouncement(client, '## Info\n\nRincian.', {
    channelId: channel.id,
    allowedChannelIds: ALLOWED_TEST_CHANNELS,
  });

  assert.deepEqual(result, { channelId: channel.id, messageId: 'message-id' });
  assert.equal(sentPayload.content, '## Info\n\nRincian.');
  assert.deepEqual(sentPayload.allowedMentions, { parse: [] });
});

test('announcement - daftar target hanya menampilkan ID yang ditentukan', async () => {
  const targets = await listAnnouncementTargets({
    channels: { cache: new Map() },
    guilds: { cache: new Map() },
  }, { allowedChannelIds: ALLOWED_TEST_CHANNELS });
  assert.deepEqual(targets.map(({ channelId }) => channelId), ALLOWED_TEST_CHANNELS);
  assert.equal(targets.length, 3);
});

test('announcement - daftar target tidak terpengaruh entri cache channel null', async () => {
  const targets = await listAnnouncementTargets({
    channels: { cache: new Map([['stale-channel', null]]) },
    guilds: { cache: new Map() },
  }, { allowedChannelIds: ALLOWED_TEST_CHANNELS });
  assert.equal(targets.length, 3);
  assert.deepEqual(targets.map(({ channelId }) => channelId), ALLOWED_TEST_CHANNELS);
});

test('announcement - mengirim ke ID channel pilihan tanpa mensyaratkan nama #general', async () => {
  let sentPayload;
  const channel = {
    id: '222222222222222222',
    name: 'd2d-recap',
    guildId: 'guild-id',
    isTextBased: () => true,
    isThread: () => false,
    send: async (payload) => {
      sentPayload = payload;
      return { id: 'message-id' };
    },
  };
  const result = await sendAnnouncement({
    channels: { fetch: async (id) => id === channel.id ? channel : null },
    guilds: { cache: new Map() },
  }, 'Draft', { guildId: '', channelId: channel.id, allowedChannelIds: ALLOWED_TEST_CHANNELS });

  assert.deepEqual(result, { channelId: channel.id, messageId: 'message-id' });
  assert.equal(sentPayload.content, 'Draft');
  assert.deepEqual(sentPayload.allowedMentions, { parse: [] });
});

test('announcement - hanya menerima ID channel yang telah ditentukan', async () => {
  await assert.rejects(
    sendAnnouncement({ channels: { fetch: async () => null } }, 'Draft', {
      channelId: 'other-channel',
      allowedChannelIds: ALLOWED_TEST_CHANNELS,
    }),
    /hanya dapat dikirim/
  );
});

test('announcement - pesan gagal menjelaskan izin Discord yang kurang', async () => {
  const channel = {
    id: '111111111111111111',
    isTextBased: () => true,
    isThread: () => false,
    send: async () => {
      const error = new Error('Missing Permissions');
      error.code = 50013;
      throw error;
    },
  };
  await assert.rejects(
    sendAnnouncement({ channels: { fetch: async () => channel } }, 'Draft', {
      channelId: channel.id,
      allowedChannelIds: ALLOWED_TEST_CHANNELS,
    }),
    /izin View Channel dan Send Messages/
  );
});

test('announcement - melaporkan channel yang tidak ditemukan', async () => {
  const client = { channels: { fetch: async () => null } };

  await assert.rejects(
    sendAnnouncement(client, 'Draft', {
      channelId: '222222222222222222',
      allowedChannelIds: ALLOWED_TEST_CHANNELS,
    }),
    /bukan channel teks Discord yang valid/
  );
});

test('announcement - validasi isi dan status bot siap tetap ditegakkan', async () => {
  const client = { channels: { fetch: async () => null } };
  await assert.rejects(sendAnnouncement(client, '  ', { channelId: '222222222222222222', allowedChannelIds: ALLOWED_TEST_CHANNELS }), /kosong/);
  await assert.rejects(
    sendAnnouncement(client, 'x'.repeat(MAX_ANNOUNCEMENT_MESSAGE_CHARS + 1), { channelId: '222222222222222222', allowedChannelIds: ALLOWED_TEST_CHANNELS }),
    /melebihi batas/
  );
  await assert.rejects(
    sendAnnouncement({ ...client, isReady: () => false }, 'Info', { channelId: '222222222222222222', allowedChannelIds: ALLOWED_TEST_CHANNELS }),
    /belum terhubung/
  );
});
