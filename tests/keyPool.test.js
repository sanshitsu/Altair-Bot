import test from 'node:test';
import assert from 'node:assert/strict';
import { parseApiKeys } from '../src/config.js';
import { KeyPoolManager } from '../src/services/llm.js';

test('parseApiKeys - memisahkan beberapa key dengan koma', () => {
  const raw = 'key1, key2,key3 , key4';
  const parsed = parseApiKeys(raw);
  assert.deepEqual(parsed, ['key1', 'key2', 'key3', 'key4']);
});

test('parseApiKeys - menangani input kosong / string kosong', () => {
  assert.deepEqual(parseApiKeys(''), []);
  assert.deepEqual(parseApiKeys(null), []);
  assert.deepEqual(parseApiKeys(undefined), []);
  assert.deepEqual(parseApiKeys('   '), []);
});

test('KeyPoolManager - round robin rotasi key', () => {
  const pool = new KeyPoolManager(['keyA', 'keyB', 'keyC']);

  const first = pool.getNextKey();
  assert.equal(first.key, 'keyA');
  assert.equal(first.index, 0);

  const second = pool.getNextKey();
  assert.equal(second.key, 'keyB');
  assert.equal(second.index, 1);

  const third = pool.getNextKey();
  assert.equal(third.key, 'keyC');
  assert.equal(third.index, 2);

  const fourth = pool.getNextKey();
  assert.equal(fourth.key, 'keyA');
  assert.equal(fourth.index, 0);
});

test('KeyPoolManager - otomatis melewati key yang sedang cooldown', () => {
  const pool = new KeyPoolManager(['key1', 'key2', 'key3']);

  // Beri cooldown pada key1
  pool.markCooldown('key1', 50000);

  // Panggilan berikutnya harus langsung memilih key2 atau key3
  const next = pool.getNextKey();
  assert.notEqual(next.key, 'key1');
  assert.ok(['key2', 'key3'].includes(next.key));

  const status = pool.getStatus();
  assert.equal(status.totalKeys, 3);
  assert.equal(status.readyKeys, 2);
});

test('KeyPoolManager - cooldown per model tidak mengganggu model lain', async () => {
  const { KeyPoolManager } = await import('../src/services/keyPool.js');
  const pool = new KeyPoolManager(['kunci-a', 'kunci-b']);

  pool.markCooldown('kunci-a', 50000, 'model-x');
  pool.markCooldown('kunci-b', 50000, 'model-x');

  assert.equal(pool.hasReadyKey('model-x'), false);
  assert.equal(pool.getNextKey('model-x').coolingDown, true);
  assert.equal(pool.hasReadyKey('model-y'), true);
  assert.equal(pool.getNextKey('model-y').coolingDown, false);
  assert.ok(pool.earliestReadyInMs('model-x') > 0);
  assert.equal(pool.earliestReadyInMs('model-y'), 0);
});

test('KeyPoolManager - cooldown global berlaku untuk semua model', async () => {
  const { KeyPoolManager } = await import('../src/services/keyPool.js');
  const pool = new KeyPoolManager(['kunci-a']);
  pool.markCooldown('kunci-a', 50000);
  assert.equal(pool.hasReadyKey('model-apa-saja'), false);
});

test('KeyPoolManager - status menyamarkan key (hanya 4 karakter terakhir)', async () => {
  const { KeyPoolManager, maskKey } = await import('../src/services/keyPool.js');
  const secret = 'AQ.SANGAT-RAHASIA-1234567890';
  const pool = new KeyPoolManager([secret]);
  const snippet = pool.getStatus().keyDetails[0].snippet;

  assert.equal(snippet, '••••7890');
  assert.ok(!snippet.includes('RAHASIA'));
  assert.equal(maskKey('pendek'), '••••');
  assert.equal(maskKey(''), 'kosong');
});

test('KeyPoolManager - status per model memperhitungkan cooldown model tersebut', async () => {
  const { KeyPoolManager } = await import('../src/services/keyPool.js');
  const pool = new KeyPoolManager(['kunci-a', 'kunci-b']);
  pool.markCooldown('kunci-a', 50000, 'model-x');

  assert.equal(pool.getStatus('model-x').readyKeys, 1);
  assert.equal(pool.getStatus('model-y').readyKeys, 2);
  assert.equal(pool.getStatus().readyKeys, 2);
});
