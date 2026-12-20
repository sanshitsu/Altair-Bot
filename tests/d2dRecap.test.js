import test from 'node:test';
import assert from 'node:assert/strict';
import { D2D_MEMBERS, D2DReportStore } from '../src/services/d2dReports.js';
import { deliverD2DRecap } from '../src/services/d2dRecap.js';

const guildId = 'guild-recap';
const dateKey = '2026-12-02';
const RECAP_DM_USERS = ['100000000000000001', '100000000000000002'];
const noLog = { info() {}, warn() {}, error() {} };

function createStore() {
  return new D2DReportStore({
    filePath: null,
    now: () => new Date('2026-12-02T18:50:00+07:00'),
    loggerInstance: noLog,
  });
}

function createClient({ onSend } = {}) {
  const sent = [];
  const dmSent = [];
  return {
    sent,
    dmSent,
    client: {
      channels: {
        fetch: async (id) => ({
          id,
          isTextBased: () => true,
          send: async (payload) => {
            if (onSend) await onSend(id);
            sent.push({ channelId: id, payload });
            return { id: `message-${sent.length}` };
          },
        }),
      },
      users: {
        fetch: async (id) => ({
          id,
          send: async (payload) => {
            if (onSend) await onSend(id);
            dmSent.push({ userId: id, payload });
            return { id: `dm-${dmSent.length}` };
          },
        }),
      },
    },
  };
}

function fakePlaintextRecap({ dateKey: targetDate }) {
  return Promise.resolve({
    content: `LAPORAN D2D DIVISI MULTIMEDIA - ${targetDate}\r\n===`,
    filePath: `/exports/d2d/D2D_Multimedia_${targetDate}.txt`,
  });
}

test('rekap menunggu semua anggota, lalu mengirim DM (embed + .txt) ke penerima tanpa channel', async () => {
  const store = createStore();
  const memberIds = Object.keys(D2D_MEMBERS);
  for (const userId of memberIds.slice(0, -1)) store.markSubmitted(guildId, userId, 'Anggota');
  const { client, sent, dmSent } = createClient();
  const dependencies = {
    guildId,
    dateKey,
    reportStore: store,
    recipientUserIds: RECAP_DM_USERS,
    generatePlaintextRecap: fakePlaintextRecap,
    loggerInstance: noLog,
  };

  const waiting = await deliverD2DRecap(client, dependencies);
  assert.equal(waiting.waitingForMembers, true);
  assert.equal(sent.length, 0);
  assert.equal(dmSent.length, 0);

  store.markSubmitted(guildId, memberIds.at(-1), 'Anggota');
  const results = await Promise.all([
    deliverD2DRecap(client, dependencies),
    deliverD2DRecap(client, dependencies),
  ]);
  assert.equal(sent.length, 0);
  assert.deepEqual(dmSent.map(({ userId }) => userId), RECAP_DM_USERS);
  assert.match(dmSent[0].payload.embeds[0].data.description, /5\/5 anggota/);
  assert.equal(dmSent[0].payload.embeds.length, 6);
  assert.equal(dmSent[0].payload.files.length, 1);
  assert.equal(dmSent[0].payload.files[0].name, `D2D_Multimedia_${dateKey}.txt`);
  assert.ok(results.some(({ deliveredCount }) => deliveredCount === 2));
  assert.ok(results.some(({ alreadyInFlight }) => alreadyInFlight));

  const duplicate = await deliverD2DRecap(client, { ...dependencies, force: true });
  assert.equal(duplicate.alreadyDelivered, true);
  assert.equal(dmSent.length, 2);
});

test('rekap fallback terjadwal mengirim DM ke semua penerima sebelum semua anggota submit', async () => {
  const store = createStore();
  const { client, sent, dmSent } = createClient();
  const result = await deliverD2DRecap(client, {
    guildId,
    dateKey,
    force: true,
    reportStore: store,
    recipientUserIds: RECAP_DM_USERS,
    generatePlaintextRecap: fakePlaintextRecap,
    loggerInstance: noLog,
  });

  assert.equal(result.deliveredCount, 2);
  assert.equal(sent.length, 0);
  assert.deepEqual(dmSent.map(({ userId }) => userId), RECAP_DM_USERS);
  assert.match(dmSent[0].payload.embeds[0].data.description, /0\/5 anggota/);
  assert.deepEqual(
    dmSent[0].payload.embeds.slice(1).map(({ data }) => data.title),
    Object.values(D2D_MEMBERS).map((name) => `${name} — Belum Lapor`)
  );
  assert.equal(dmSent[1].payload.files[0].name, `D2D_Multimedia_${dateKey}.txt`);
});

test('rekap tetap terkirim ke penerima lain jika satu DM gagal, dan retry hanya mengirim ke yang gagal', async () => {
  const store = createStore();
  for (const userId of Object.keys(D2D_MEMBERS)) store.markSubmitted(guildId, userId, 'Anggota');
  let blocked = true;
  const { client, sent, dmSent } = createClient({
    onSend: async (id) => {
      if (id === RECAP_DM_USERS[0] && blocked) {
        const error = new Error('Cannot send messages to this user');
        error.code = 50007;
        throw error;
      }
    },
  });
  const dependencies = {
    guildId,
    dateKey,
    force: true,
    reportStore: store,
    recipientUserIds: RECAP_DM_USERS,
    generatePlaintextRecap: fakePlaintextRecap,
    loggerInstance: noLog,
  };

  const firstAttempt = await deliverD2DRecap(client, dependencies);
  assert.equal(sent.length, 0);
  assert.equal(firstAttempt.deliveredCount, 1);
  assert.deepEqual(firstAttempt.deliveredUserIds, [RECAP_DM_USERS[1]]);
  assert.deepEqual(firstAttempt.failedUserIds, [RECAP_DM_USERS[0]]);
  assert.deepEqual(dmSent.map(({ userId }) => userId), [RECAP_DM_USERS[1]]);

  blocked = false;
  const retryAttempt = await deliverD2DRecap(client, dependencies);
  assert.equal(retryAttempt.deliveredCount, 1);
  assert.deepEqual(retryAttempt.deliveredUserIds, [RECAP_DM_USERS[0]]);
  assert.deepEqual(dmSent.map(({ userId }) => userId), [RECAP_DM_USERS[1], RECAP_DM_USERS[0]]);
});
