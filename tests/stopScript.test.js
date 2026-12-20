import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive, stopBot } from '../scripts/stop.js';

const PID_FILE = path.resolve('.bot.pid');

test('isPidAlive - mengembalikan false untuk pid invalid / null', () => {
  assert.equal(isPidAlive(null), false);
  assert.equal(isPidAlive(undefined), false);
  assert.equal(isPidAlive(NaN), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(0), false);
});

test('isPidAlive - mengenali pid proses yang sedang berjalan (current process)', () => {
  assert.equal(isPidAlive(process.pid), true);
});

test('stopBot - menangani kondisi ketika tidak ada bot yang berjalan tanpa error', () => {
  // Pastikan file pid tidak ada
  if (fs.existsSync(PID_FILE)) {
    fs.unlinkSync(PID_FILE);
  }

  const result = stopBot({ silent: true });
  assert.equal(typeof result, 'boolean');
});

test('stopBot - membersihkan file .bot.pid kadaluarsa (stale PID)', () => {
  // Buat file pid dengan PID yang hampir pasti tidak ada (misal: 999999999)
  const deadPid = 999999999;
  fs.writeFileSync(PID_FILE, String(deadPid), 'utf-8');

  assert.equal(fs.existsSync(PID_FILE), true);
  stopBot({ silent: true });

  // Setelah stopBot berjalan, file pid kadaluarsa harus sudah dihapus
  assert.equal(fs.existsSync(PID_FILE), false);
});
