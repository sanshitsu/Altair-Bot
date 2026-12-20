import test from 'node:test';
import assert from 'node:assert/strict';
import { registerCommands } from '../src/bot/registerCommands.js';
import { getAllCommandsData } from '../src/commands/index.js';

function makeClient({ knownGuilds = ['g1'] } = {}) {
  const calls = [];
  const client = {
    guilds: {
      cache: new Map(knownGuilds.map((id) => [id, { commands: { set: async (data) => calls.push({ scope: 'guild', id, count: data.length }) } }])),
      fetch: async () => {
        throw new Error('Unknown Guild');
      },
    },
    application: { commands: { set: async (data) => calls.push({ scope: 'global', count: data.length }) } },
  };
  return { client, calls };
}

const TOTAL = getAllCommandsData().length;

test('registerCommands - dengan guildId: hanya ke server tsb (TIDAK ganda dengan global)', async () => {
  const { client, calls } = makeClient();
  const result = await registerCommands(client, { guildId: 'g1' });

  assert.deepEqual(result, { scope: 'guild', count: TOTAL, guildId: 'g1' });
  assert.deepEqual(calls, [{ scope: 'guild', id: 'g1', count: TOTAL }]);
});

test('registerCommands - tanpa guildId: global', async () => {
  const { client, calls } = makeClient();
  const result = await registerCommands(client, { guildId: '' });

  assert.equal(result.scope, 'global');
  assert.deepEqual(calls, [{ scope: 'global', count: TOTAL }]);
});

test('registerCommands - guildId tidak dikenal: beralih ke global, bukan gagal diam-diam', async () => {
  const { client, calls } = makeClient();
  const result = await registerCommands(client, { guildId: 'tidak-ada' });

  assert.equal(result.scope, 'global');
  assert.deepEqual(calls, [{ scope: 'global', count: TOTAL }]);
});

test('registerCommands - menyertakan slash command DAN menu konteks', () => {
  const names = getAllCommandsData().map((c) => c.name);
  assert.ok(names.includes('kolase'));
  assert.ok(names.includes('QC Gambar Ini'));
});
