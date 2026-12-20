import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STARTUP_GIF_URL } from '../src/services/gifs.js';
import { sendStartupGif } from '../src/services/startupGif.js';

function temporaryStatePath(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-startup-gif-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'state.json');
}

function createClient(channel = {}) {
  const fetchCalls = [];
  const sendCalls = [];
  return {
    client: {
      channels: {
        fetch: async (id) => {
          fetchCalls.push(id);
          return {
            isTextBased: () => true,
            send: async (payload) => sendCalls.push(payload),
            ...channel,
          };
        },
      },
    },
    fetchCalls,
    sendCalls,
  };
}

test('startup GIF - mengirim ke semua channel hanya sekali per hari dan per channel', async (t) => {
  const { client, fetchCalls, sendCalls } = createClient();
  const statePath = temporaryStatePath(t);
  const logs = [];

  const sent = await sendStartupGif(client, {
    channelIds: ['reminder-channel', 'gif-channel'],
    statePath,
    timeZone: 'Asia/Jakarta',
    now: new Date('2026-12-04T03:00:00.000Z'),
    loggerInstance: { info: (...args) => logs.push(args), warn() {}, error() {} },
  });

  assert.equal(sent, true);
  assert.deepEqual(fetchCalls, ['reminder-channel', 'gif-channel']);
  assert.equal(sendCalls.length, 2);
  for (const payload of sendCalls) {
    assert.equal(payload.content, STARTUP_GIF_URL);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  }
  assert.equal(logs.length, 2);
  assert.ok(logs.every(([message]) => message === 'GIF startup terkirim'));

  const repeated = await sendStartupGif(client, {
    channelIds: ['reminder-channel', 'gif-channel'],
    statePath,
    timeZone: 'Asia/Jakarta',
    now: new Date('2026-12-04T12:00:00.000Z'),
    loggerInstance: { info: (...args) => logs.push(args), warn() {}, error() {} },
  });
  assert.equal(repeated, true);
  assert.deepEqual(fetchCalls, ['reminder-channel', 'gif-channel']);
  assert.equal(sendCalls.length, 2);

  await sendStartupGif(client, {
    channelIds: ['reminder-channel', 'gif-channel'],
    statePath,
    timeZone: 'Asia/Jakarta',
    now: new Date('2026-12-04T17:30:00.000Z'),
    loggerInstance: { info() {}, warn() {}, error() {} },
  });
  assert.equal(sendCalls.length, 4);
});

test('startup GIF - kegagalan pengiriman dicatat dan tidak diulang pada hari yang sama', async (t) => {
  const statePath = temporaryStatePath(t);
  const fetchCalls = [];
  const client = {
    channels: {
      fetch: async (id) => {
        fetchCalls.push(id);
        if (id === 'broken-channel') {
          return {
            isTextBased: () => true,
            send: async () => { throw new Error('izin ditolak'); },
          };
        }
        return {
          isTextBased: () => true,
          send: async () => {},
        };
      },
    },
  };
  const errors = [];

  const sent = await sendStartupGif(client, {
    channelIds: ['broken-channel', 'working-channel'],
    statePath,
    now: new Date('2026-12-04T03:00:00.000Z'),
    loggerInstance: { info() {}, warn() {}, error: (...args) => errors.push(args) },
  });

  assert.equal(sent, false);
  assert.deepEqual(fetchCalls, ['broken-channel', 'working-channel']);
  assert.equal(errors[0][0], 'Gagal mengirim GIF startup');
  assert.equal(errors[0][1].error, 'izin ditolak');

  await sendStartupGif(client, {
    channelIds: ['broken-channel', 'working-channel'],
    statePath,
    now: new Date('2026-12-04T04:00:00.000Z'),
    loggerInstance: { info() {}, warn() {}, error() {} },
  });
  assert.deepEqual(fetchCalls, ['broken-channel', 'working-channel']);
});

test('startup GIF - status rusak menahan pengiriman agar tidak mengirim duplikat', async (t) => {
  const statePath = temporaryStatePath(t);
  fs.writeFileSync(statePath, '{invalid');
  const { client, fetchCalls } = createClient();
  const errors = [];

  const sent = await sendStartupGif(client, {
    channelIds: ['gif-channel'],
    statePath,
    loggerInstance: { info() {}, warn() {}, error: (...args) => errors.push(args) },
  });

  assert.equal(sent, false);
  assert.deepEqual(fetchCalls, []);
  assert.equal(errors[0][0], 'Status harian GIF startup tidak dapat dibaca; pengiriman dibatalkan untuk mencegah duplikasi');
});
