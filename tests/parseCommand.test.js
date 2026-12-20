import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../src/utils/parseCommand.js';

test('parseCommand - mengenali prefix dasar', () => {
  const result = parseCommand('!chat tolong QC gambar ini');
  assert.deepEqual(result, { args: 'tolong QC gambar ini' });
});

test('parseCommand - case-insensitive prefix', () => {
  const result = parseCommand('!CHAT tolong periksa ini');
  assert.deepEqual(result, { args: 'tolong periksa ini' });

  const resultMixed = parseCommand('!ChAt halo');
  assert.deepEqual(resultMixed, { args: 'halo' });
});

test('parseCommand - tanpa argumen', () => {
  const result = parseCommand('!chat');
  assert.deepEqual(result, { args: '' });

  const resultSpaces = parseCommand('!chat    ');
  assert.deepEqual(resultSpaces, { args: '' });
});

test('parseCommand - mencegah awalan palsu seperti !chatting', () => {
  const result1 = parseCommand('!chatting halo');
  assert.equal(result1, null);

  const result2 = parseCommand('!chatbot tolong bantu');
  assert.equal(result2, null);
});

test('parseCommand - mendukung argumen multi-baris', () => {
  const multiLine = '!chat tolong audit brief berikut:\n1. Ukuran: 1080x1350\n2. Copy: Promo 50%';
  const result = parseCommand(multiLine);
  assert.notEqual(result, null);
  assert.equal(result.args, 'tolong audit brief berikut:\n1. Ukuran: 1080x1350\n2. Copy: Promo 50%');
});

test('parseCommand - pesan non-command / teks sembarang', () => {
  assert.equal(parseCommand('halo apa kabar?'), null);
  assert.equal(parseCommand('chat tolong'), null);
  assert.equal(parseCommand(null), null);
  assert.equal(parseCommand(undefined), null);
});

test('parseCommand - prefix kustom', () => {
  const result = parseCommand('?ask bagaimana membuat gradasi di AI', '?ask');
  assert.deepEqual(result, { args: 'bagaimana membuat gradasi di AI' });
});

test('parseCommand - mengenali mention bot (@Bot)', () => {
  const botId = '123456789012345678';

  // Mention biasa <@botId>
  const res1 = parseCommand(`<@${botId}> tolong cek gambar ini`, { botId });
  assert.deepEqual(res1, { args: 'tolong cek gambar ini', isMention: true });

  // Mention nickname <@!botId>
  const res2 = parseCommand(`<@!${botId}> /kolase sensor`, { botId });
  assert.deepEqual(res2, { args: '/kolase sensor', isMention: true });

  // Mention saja tanpa teks tambahan (misal hanya mention + lampiran gambar)
  const res3 = parseCommand(`<@${botId}>`, { botId });
  assert.deepEqual(res3, { args: '', isMention: true });

  // Mention di tengah/akhir kalimat
  const res4 = parseCommand(`tolong audit brief ini <@${botId}> ya`, { botId });
  assert.deepEqual(res4, { args: 'tolong audit brief ini ya', isMention: true });

  // Bukan mention bot ini
  const res5 = parseCommand('<@999999999> halo', { botId });
  assert.equal(res5, null);
});
