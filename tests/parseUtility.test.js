import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidModelName, parseUtilityCommand } from '../src/utils/parseUtility.js';

test('parseUtilityCommand - perintah satu kata (dengan/tanpa garis miring, tidak peka huruf besar)', () => {
  assert.deepEqual(parseUtilityCommand('help'), { type: 'help' });
  assert.deepEqual(parseUtilityCommand('/RESET'), { type: 'reset' });
  assert.deepEqual(parseUtilityCommand(' status '), { type: 'status' });
  assert.deepEqual(parseUtilityCommand('model'), { type: 'model' });
  assert.equal(parseUtilityCommand(''), null);
  assert.equal(parseUtilityCommand(undefined), null);
});

test('parseUtilityCommand - "model <nama>" dikenali bila nama mirip nama model', () => {
  assert.deepEqual(parseUtilityCommand('model gemini-3.5-flash-lite'), { type: 'model', model: 'gemini-3.5-flash-lite' });
  assert.deepEqual(parseUtilityCommand('model gemini-3.6-flash'), { type: 'model', model: 'gemini-3.6-flash' });
  assert.deepEqual(parseUtilityCommand('model llama-3.3-70b-versatile'), { type: 'model', model: 'llama-3.3-70b-versatile' });
  assert.deepEqual(parseUtilityCommand('model google/gemini-2.0-flash-exp:free'), {
    type: 'model',
    model: 'google/gemini-2.0-flash-exp:free',
  });
});

test('parseUtilityCommand - kalimat biasa berawalan "model" TIDAK lagi dianggap perintah (bug lama)', () => {
  assert.equal(parseUtilityCommand('model kolase'), null);
  assert.equal(parseUtilityCommand('model apa yang cocok untuk poster?'), null);
  assert.equal(parseUtilityCommand('modeling karakter 3d'), null);
  assert.equal(parseUtilityCommand('modelnya kurang rapi'), null);
  assert.equal(parseUtilityCommand('help me with this poster'), null);
  assert.equal(parseUtilityCommand('reset warna background'), null);
});

test('parseUtilityCommand - nama tanpa angka tetap dikenali bila ada di katalog atau berawalan mode:/antigravity:', () => {
  assert.equal(parseUtilityCommand('model alfa', { knownModels: [] }), null);
  assert.deepEqual(parseUtilityCommand('model alfa', { knownModels: ['Alfa'] }), { type: 'model', model: 'alfa' });
  assert.deepEqual(parseUtilityCommand('model mode:direct'), { type: 'model', model: 'mode:direct' });
  assert.deepEqual(parseUtilityCommand('model antigravity:default'), { type: 'model', model: 'antigravity:default' });
  assert.deepEqual(parseUtilityCommand('model antigravity:gemini-pro'), { type: 'model', model: 'antigravity:gemini-pro' });
});

test('isValidModelName', () => {
  assert.equal(isValidModelName('gemini-3.6-flash'), true);
  assert.equal(isValidModelName('meta-llama/llama-3.3:free'), true);
  assert.equal(isValidModelName(''), false);
  assert.equal(isValidModelName('nama dengan spasi'), false);
  assert.equal(isValidModelName('rm -rf /'), false);
  assert.equal(isValidModelName('x'.repeat(101)), false);
  assert.equal(isValidModelName(123), false);
});
