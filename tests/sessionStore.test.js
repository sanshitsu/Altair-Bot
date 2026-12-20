import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore, loadStoreFromFile, saveStoreToFile, trimMessages } from '../src/services/session.js';

const msg = (role, text) => ({ role, text });

function makeStore(overrides = {}) {
  let clock = 1_000_000;
  const store = new SessionStore({
    maxMessages: 10,
    ttlMs: 60_000,
    maxChars: 24_000,
    maxSessions: 100,
    scope: 'user',
    now: () => clock,
    ...overrides,
  });
  return { store, advance: (ms) => (clock += ms) };
}

test('trimMessages - jendela geser dan selalu diawali pesan user', () => {
  const list = [msg('user', 'a'), msg('assistant', 'b'), msg('user', 'c'), msg('assistant', 'd'), msg('user', 'e')];
  const trimmed = trimMessages(list, { maxMessages: 4, maxChars: 1000 });

  assert.equal(trimmed[0].role, 'user');
  assert.ok(trimmed.length <= 4);
  assert.equal(trimmed.at(-1).text, 'e');
});

test('trimMessages - batas karakter membuang pesan terlama lebih dulu', () => {
  const list = [msg('user', 'x'.repeat(400)), msg('assistant', 'y'.repeat(400)), msg('user', 'z'.repeat(400))];
  const trimmed = trimMessages(list, { maxMessages: 10, maxChars: 900 });

  assert.deepEqual(trimmed.map((m) => m.text[0]), ['z']);
  assert.deepEqual(trimMessages(list, { maxMessages: 0, maxChars: 900 }), []);
});

test('SessionStore - cakupan "user": riwayat terpisah per pengguna', () => {
  const { store } = makeStore();
  store.add('g', 'c', 'u1', { role: 'user', text: 'rahasia u1' });
  store.add('g', 'c', 'u2', { role: 'user', text: 'milik u2' });

  assert.equal(store.get('g', 'c', 'u1')[0].text, 'rahasia u1');
  assert.equal(store.get('g', 'c', 'u2')[0].text, 'milik u2');
});

test('SessionStore - cakupan "channel": memori bersama, pesan user diberi nama penulis', () => {
  const { store } = makeStore({ scope: 'channel' });
  store.add('g', 'c', 'u1', { role: 'user', text: 'ide A', author: 'Rina' });
  store.add('g', 'c', 'u1', { role: 'assistant', text: 'balasan untuk Rina' });
  store.add('g', 'c', 'u2', { role: 'user', text: 'ide B', author: 'Budi' });

  const history = store.get('g', 'c', 'u3');
  assert.equal(history.length, 3);
  assert.equal(history[0].text, 'Rina: ide A');
  assert.equal(history[1].text, 'balasan untuk Rina');
  assert.equal(history[2].text, 'Budi: ide B');
});

test('SessionStore - memori reminder tingkat channel tersimpan sebagai assistant tanpa bocor ke sesi user', () => {
  const { store } = makeStore({ scope: 'user' });
  store.addChannelMessage('g', 'c', {
    role: 'assistant',
    text: 'Pengingat makan siang.',
    messageId: 'reminder-1',
  });

  assert.deepEqual(store.getChannelMessages('g', 'c'), [
    { role: 'assistant', text: 'Pengingat makan siang.', messageId: 'reminder-1' },
  ]);
  assert.deepEqual(store.get('g', 'c', 'u1'), []);
});

test('SessionStore - sesi kedaluwarsa (TTL) dibersihkan', () => {
  const { store, advance } = makeStore({ ttlMs: 1000 });
  store.add('g', 'c', 'u', { role: 'user', text: 'halo' });
  advance(2000);

  assert.deepEqual(store.get('g', 'c', 'u'), []);
  assert.equal(store.sessions.size, 0);
});

test('SessionStore - mengarsipkan topik lama, mempertahankan identitas, dan menghapusnya saat reset', () => {
  const { store } = makeStore({ maxMessages: 2 });
  store.add('g', 'c', 'u', { role: 'user', text: 'Brief poster edisi musim panas', author: 'Rina' });
  store.add('g', 'c', 'u', { role: 'assistant', text: 'Gunakan palet biru laut dan krem.' });
  store.add('g', 'c', 'u', { role: 'user', text: 'Lanjutkan dengan ukuran A3.' });
  store.add('g', 'c', 'u', { role: 'assistant', text: 'Baik, saya pertahankan palet dan sesuaikan layout.' });

  assert.deepEqual(store.get('g', 'c', 'u').map((message) => message.text), [
    'Lanjutkan dengan ukuran A3.',
    'Baik, saya pertahankan palet dan sesuaikan layout.',
  ]);
  assert.match(store.getTopicMemory('g', 'c', 'u'), /\[Pengirim Rina\]\nBrief poster edisi musim panas/);
  assert.match(store.getTopicMemory('g', 'c', 'u'), /Gunakan palet biru laut dan krem/);

  assert.equal(store.reset('g', 'c', 'u'), true);
  assert.equal(store.getTopicMemory('g', 'c', 'u'), '');
});

test('SessionStore - memori topik kedaluwarsa mengikuti TTL sesi', () => {
  const { store, advance } = makeStore({ maxMessages: 2, ttlMs: 1000 });
  store.add('g', 'c', 'u', { role: 'user', text: 'topik awal' });
  store.add('g', 'c', 'u', { role: 'assistant', text: 'jawaban awal' });
  store.add('g', 'c', 'u', { role: 'user', text: 'topik lanjutan' });
  advance(2000);

  assert.equal(store.getTopicMemory('g', 'c', 'u'), '');
  assert.equal(store.sessions.size, 0);
});

test('SessionStore - sweep membuang sesi kedaluwarsa saja', () => {
  const { store, advance } = makeStore({ ttlMs: 1000 });
  store.add('g', 'c', 'lama', { role: 'user', text: 'a' });
  advance(1500);
  store.add('g', 'c', 'baru', { role: 'user', text: 'b' });

  assert.equal(store.sweep(), 1);
  assert.equal(store.sessions.size, 1);
});

test('SessionStore - pesan sangat panjang dipotong agar tidak menghabiskan anggaran konteks', () => {
  const { store } = makeStore({ maxChars: 3000 });
  store.add('g', 'c', 'u', { role: 'assistant', text: 'k'.repeat(10_000) });
  store.add('g', 'c', 'u', { role: 'user', text: 'tanya' });

  const total = store.get('g', 'c', 'u').reduce((n, m) => n + m.text.length, 0);
  assert.ok(total <= 3000 + 5);
});

test('SessionStore - batas jumlah sesi (LRU): yang paling lama tidak dipakai disingkirkan', () => {
  const { store } = makeStore({ maxSessions: 2 });
  store.add('g', 'c', 'u1', { role: 'user', text: '1' });
  store.add('g', 'c', 'u2', { role: 'user', text: '2' });
  store.get('g', 'c', 'u1');
  store.add('g', 'c', 'u1', { role: 'user', text: '1b' }); // u1 menjadi yang terbaru
  store.add('g', 'c', 'u3', { role: 'user', text: '3' });

  assert.equal(store.sessions.size, 2);
  assert.deepEqual(store.get('g', 'c', 'u2'), []);
  assert.ok(store.get('g', 'c', 'u1').length > 0);
});

test('SessionStore - reset, stats, dan DM (guildId null)', () => {
  const { store } = makeStore();
  store.add(null, 'dm1', 'u', { role: 'user', text: 'p' });

  assert.deepEqual(store.stats(), { sessions: 1, messages: 1, scope: 'user' });
  assert.equal(store.reset(null, 'dm1', 'u'), true);
  assert.equal(store.reset(null, 'dm1', 'u'), false);
});

test('SessionStore - maxMessages=0 menonaktifkan memori', () => {
  const { store } = makeStore({ maxMessages: 0 });
  store.add('g', 'c', 'u', { role: 'user', text: 'p' });
  assert.deepEqual(store.get('g', 'c', 'u'), []);
});

test('Persistensi - simpan lalu pulihkan riwayat (atomik, tanpa file sementara tersisa)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-sesi-'));
  const file = path.join(dir, 'sub', 'sessions.json');
  try {
    const { store } = makeStore();
    store.add('g', 'c', 'u', { role: 'user', text: 'pertanyaan' });
    store.add('g', 'c', 'u', { role: 'assistant', text: 'jawaban' });
    store.addChannelMessage('g', 'c', {
      role: 'assistant',
      text: 'Pengingat tersimpan.',
      messageId: 'reminder-persisted',
    });
    await saveStoreToFile(store, file);

    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['sessions.json']);

    const { store: fresh } = makeStore();
    assert.equal(loadStoreFromFile(fresh, file), 1);
    assert.deepEqual(fresh.get('g', 'c', 'u'), [msg('user', 'pertanyaan'), msg('assistant', 'jawaban')]);
    assert.deepEqual(fresh.getChannelMessages('g', 'c'), [
      { role: 'assistant', text: 'Pengingat tersimpan.', messageId: 'reminder-persisted' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Persistensi - arsip topik dipulihkan dan data masuk tetap dibatasi', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-topik-'));
  const file = path.join(dir, 'sessions.json');
  try {
    const { store } = makeStore({ maxMessages: 2 });
    store.add('g', 'c', 'u', { role: 'user', text: 'Topik lama yang harus tetap tersedia.' });
    store.add('g', 'c', 'u', { role: 'assistant', text: 'Saran awal untuk topik lama.' });
    store.add('g', 'c', 'u', { role: 'user', text: 'Pertanyaan lanjutan.' });
    store.add('g', 'c', 'u', { role: 'assistant', text: 'Jawaban lanjutan.' });
    await saveStoreToFile(store, file);

    const { store: fresh } = makeStore({ maxMessages: 2 });
    assert.equal(loadStoreFromFile(fresh, file), 1);
    assert.match(fresh.getTopicMemory('g', 'c', 'u'), /Topik lama yang harus tetap tersedia/);
    assert.deepEqual(fresh.get('g', 'c', 'u').map((message) => message.text), [
      'Pertanyaan lanjutan.',
      'Jawaban lanjutan.',
    ]);

    const bounded = makeStore({ maxMessages: 2, maxChars: 1000, maxTopicChars: 1000 }).store;
    const imported = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `pesan-${index}-` + 'x'.repeat(5000),
    }));
    bounded.restore({
      version: 3,
      sessions: [
        ['g:c:u', { updatedAt: 1_000_000, messages: imported, topicMessages: [] }],
        ['future', { updatedAt: 1_000_001, messages: [msg('user', 'timestamp masa depan')], topicMessages: [] }],
      ],
    });
    assert.ok(bounded.get('g', 'c', 'u').length <= 2);
    assert.ok(bounded.getTopicMemory('g', 'c', 'u').length <= 1000);
    assert.equal(bounded.sessions.has('future'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Persistensi - sesi kedaluwarsa tidak dipulihkan; file rusak/tidak ada tidak melempar error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-sesi-'));
  const file = path.join(dir, 'sessions.json');
  try {
    const { store, advance } = makeStore({ ttlMs: 1000 });
    store.add('g', 'c', 'u', { role: 'user', text: 'lama' });
    await saveStoreToFile(store, file);
    advance(5000);

    const { store: fresh } = makeStore({ ttlMs: 1000, now: () => Date.now() + 10_000_000 });
    assert.equal(loadStoreFromFile(fresh, file), 0);

    fs.writeFileSync(file, '{bukan json');
    assert.equal(loadStoreFromFile(fresh, file), 0);
    assert.equal(loadStoreFromFile(fresh, path.join(dir, 'tidak-ada.json')), 0);
    assert.equal(fresh.restore({ version: 99 }), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
