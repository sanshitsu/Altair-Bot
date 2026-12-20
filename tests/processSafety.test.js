import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquireSingleInstance, readPidFile, releaseSingleInstance } from '../src/bot/singleInstance.js';
import { getProcessCommandLine, isAltairProcess, isPidAlive } from '../src/utils/process.js';
import { killPid, stopBot } from '../scripts/stop.js';

const posixOnly = { skip: process.platform === 'win32' ? 'pengujian proses memakai /proc atau ps' : false };

function tempPidFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-pid-'));
  return { dir, file: path.join(dir, '.bot.pid') };
}

/** Menjalankan proses tidur; `asAltair` membuat command line-nya memuat "src/index.js". */
async function spawnSleeper({ asAltair }) {
  const args = ['-e', 'setInterval(() => {}, 1000)'];
  if (asAltair) args.push('src/index.js');
  const child = spawn(process.execPath, args, { stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 250));
  return child;
}

test('isPidAlive - nilai berbahaya (-1, 0, pecahan, string, NaN) selalu ditolak', () => {
  for (const bad of [-1, 0, -999, 1.5, NaN, Infinity, '123', null, undefined, {}, []]) {
    assert.equal(isPidAlive(bad), false, `harus false untuk ${String(bad)}`);
  }
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(999999999), false);
});

test('isAltairProcess - null bila proses tidak ada/tidak bisa diperiksa', () => {
  assert.equal(isAltairProcess(999999999), null);
  assert.equal(getProcessCommandLine(-1), null);
});

test('isAltairProcess - proses uji ini bukan Altair', posixOnly, () => {
  assert.equal(isAltairProcess(process.pid), false);
  assert.match(getProcessCommandLine(process.pid), /node/i);
});

test('acquireSingleInstance - file PID kosong/stale: berhasil dan mencatat PID baru', () => {
  const { dir, file } = tempPidFile();
  try {
    assert.equal(readPidFile(file), null);
    assert.deepEqual(acquireSingleInstance({ pidFile: file, pid: 4242 }), { ok: true, unverifiedPid: null });
    assert.equal(readPidFile(file), 4242);

    fs.writeFileSync(file, '999999999');
    assert.equal(acquireSingleInstance({ pidFile: file, pid: 4343 }).ok, true);
    assert.equal(readPidFile(file), 4343);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireSingleInstance - gagal tertutup bila PID file tidak dapat dikunci', () => {
  const { dir, file } = tempPidFile();
  try {
    fs.mkdirSync(file);
    const result = acquireSingleInstance({ pidFile: file, pid: 4545 });
    assert.equal(result.ok, false);
    assert.ok(result.writeError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireSingleInstance - tidak mengambil alih PID file kosong yang baru dibuat', () => {
  const { dir, file } = tempPidFile();
  try {
    fs.writeFileSync(file, '');
    const result = acquireSingleInstance({ pidFile: file, pid: 4646 });
    assert.equal(result.ok, false);
    assert.match(result.writeError, /sedang ditulis/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireSingleInstance - PID basi yang dipakai proses LAIN tidak memblokir start', posixOnly, () => {
  const { dir, file } = tempPidFile();
  try {
    fs.writeFileSync(file, String(process.pid)); // hidup, tetapi bukan Altair
    const result = acquireSingleInstance({ pidFile: file, pid: 5151 });
    assert.equal(result.ok, true);
    assert.equal(readPidFile(file), 5151);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireSingleInstance - menolak start bila Altair lain sungguh sedang berjalan', posixOnly, async () => {
  const { dir, file } = tempPidFile();
  const altair = await spawnSleeper({ asAltair: true });
  try {
    fs.writeFileSync(file, String(altair.pid));
    const result = acquireSingleInstance({ pidFile: file, pid: 6161 });

    assert.equal(result.ok, false);
    assert.equal(result.existingPid, altair.pid);
    assert.equal(readPidFile(file), altair.pid, 'file PID instans pertama tidak boleh ditimpa');
  } finally {
    altair.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('releaseSingleInstance - hanya menghapus file PID milik proses sendiri', () => {
  const { dir, file } = tempPidFile();
  try {
    fs.writeFileSync(file, '7777');
    releaseSingleInstance({ pidFile: file, pid: 1111 });
    assert.equal(fs.existsSync(file), true);

    releaseSingleInstance({ pidFile: file, pid: 7777 });
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopBot - TIDAK menghentikan proses lain yang kebetulan memakai PID tercatat (PID basi)', posixOnly, async () => {
  const { dir, file } = tempPidFile();
  const bystander = await spawnSleeper({ asAltair: false });
  try {
    fs.writeFileSync(file, String(bystander.pid));

    assert.equal(stopBot({ silent: true, pidFile: file }), false);
    assert.equal(isPidAlive(bystander.pid), true, 'proses lain tidak boleh disentuh');
    assert.equal(fs.existsSync(file), false, 'file PID basi dibersihkan');
  } finally {
    bystander.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopBot - menghentikan proses Altair yang terverifikasi', posixOnly, async () => {
  const { dir, file } = tempPidFile();
  const altair = await spawnSleeper({ asAltair: true });
  try {
    fs.writeFileSync(file, String(altair.pid));

    assert.equal(stopBot({ silent: true, pidFile: file }), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(isPidAlive(altair.pid), false);
    assert.equal(fs.existsSync(file), false);
  } finally {
    altair.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopBot - isi file PID berbahaya ("-1", "0", sampah) tidak pernah dieksekusi sebagai sinyal', () => {
  const { dir, file } = tempPidFile();
  try {
    for (const bad of ['-1', '0', '-12345', 'abc', '']) {
      fs.writeFileSync(file, bad);
      assert.equal(stopBot({ silent: true, pidFile: file }), false);
      assert.equal(fs.existsSync(file), false);
    }
    assert.equal(killPid(-1), false);
    assert.equal(killPid(process.pid), false, 'tidak boleh menghentikan dirinya sendiri');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
