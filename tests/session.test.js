import test from 'node:test';
import assert from 'node:assert/strict';
import { getSession, addMessage, resetSession, sessionStore } from '../src/services/session.js';
import { runAssistant } from '../src/services/assistant.js';

test('session - menyimpan dan mengambil riwayat percakapan', () => {
  const guildId = 'g1';
  const channelId = 'c1';
  const userId = 'u1';

  resetSession(guildId, channelId, userId);

  let history = getSession(guildId, channelId, userId);
  assert.deepEqual(history, []);

  addMessage(guildId, channelId, userId, { role: 'user', text: 'Tolong cek poster ini' });
  addMessage(guildId, channelId, userId, { role: 'assistant', text: 'Poster sudah rapi' });

  history = getSession(guildId, channelId, userId);
  assert.equal(history.length, 2);
  assert.equal(history[0].role, 'user');
  assert.equal(history[0].text, 'Tolong cek poster ini');
  assert.equal(history[1].role, 'assistant');
  assert.equal(history[1].text, 'Poster sudah rapi');
});

test('session - membatasi riwayat ke jumlah maksimum (SESSION_MAX_MESSAGES)', () => {
  const guildId = 'g1';
  const channelId = 'c1';
  const userId = 'u2';

  resetSession(guildId, channelId, userId);

  for (let i = 1; i <= 15; i++) {
    addMessage(guildId, channelId, userId, { role: 'user', text: `Pesan ${i}` });
  }

  const history = getSession(guildId, channelId, userId);
  assert.ok(history.length <= 10);
  assert.equal(history[history.length - 1].text, 'Pesan 15');
});

test('session - resetSession menghapus riwayat', () => {
  const guildId = 'g1';
  const channelId = 'c1';
  const userId = 'u3';

  addMessage(guildId, channelId, userId, { role: 'user', text: 'Testing reset' });
  assert.equal(getSession(guildId, channelId, userId).length, 1);

  const resetResult = resetSession(guildId, channelId, userId);
  assert.equal(resetResult, true);
  assert.equal(getSession(guildId, channelId, userId).length, 0);
});

test('assistant - memasukkan arsip topik ke konteks model setelah jendela riwayat bergeser', async () => {
  const scope = { guildId: 'memory-guild', channelId: 'memory-channel', userId: 'memory-user' };
  const previousMaxMessages = sessionStore.maxMessages;
  sessionStore.maxMessages = 2;
  resetSession(scope.guildId, scope.channelId, scope.userId);

  for (let index = 0; index < 4; index++) {
    addMessage(scope.guildId, scope.channelId, scope.userId, {
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: index === 0 ? 'detail-topik-lama-yang-penting' : `pesan ${index}`,
    });
  }

  let generated;
  try {
    await runAssistant({
      scope,
      promptText: 'Kembangkan gagasan yang sama.',
      deps: {
        generate: async (request) => {
          generated = request;
          return { text: 'Jawaban lanjutan.' };
        },
      },
    });
    assert.match(generated.system, /ARSIP TOPIK TERDAHULU/);
    assert.ok(generated.system.includes('detail-topik-lama-yang-penting'));
  } finally {
    resetSession(scope.guildId, scope.channelId, scope.userId);
    sessionStore.maxMessages = previousMaxMessages;
  }
});
