// Menghentikan Altair dari CLI dengan verifikasi PID dan fallback lintas platform.
// Dipanggil oleh `npm run stop`; meminta shutdown lembut sebelum menghentikan pohon proses.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PID_FILE } from '../src/paths.js';
import { isAltairProcess, isPidAlive, sleepSync } from '../src/utils/process.js';

export { isPidAlive };

/**
 * Menghentikan proses Altair berdasarkan PID.
 * POSIX: SIGTERM (shutdown rapi), lalu SIGKILL bila belum berhenti dalam 5 detik. Windows: taskkill.
 *
 * @param {number} pid
 * @returns {boolean} true jika proses sudah berhenti
 */
export function killPid(pid) {
  if (!isPidAlive(pid) || pid === process.pid) return false;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      return !isPidAlive(pid);
    } catch {
      return false;
    }
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }

  for (let i = 0; i < 50 && isPidAlive(pid); i++) sleepSync(100);

  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* abaikan */
    }
    for (let i = 0; i < 10 && isPidAlive(pid); i++) sleepSync(100);
  }

  return !isPidAlive(pid);
}

function removePidFile(pidFile = PID_FILE) {
  try {
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
  } catch {
    /* abaikan */
  }
}

/**
 * Menghentikan Altair yang tercatat di file .bot.pid.
 *
 * Perlindungan "PID basi": sebelum menghentikan, proses diverifikasi benar-benar menjalankan
 * src/index.js. Jika PID itu sudah dipakai ulang oleh proses lain, proses tersebut TIDAK disentuh.
 *
 * @param {{ silent?: boolean, force?: boolean, pidFile?: string }} [options]
 * @returns {boolean} true jika ada proses Altair yang berhasil dihentikan
 */
export function stopBot({ silent = false, force = false, pidFile = PID_FILE } = {}) {
  const log = (message) => {
    if (!silent) console.log(message);
  };

  let pid = null;
  try {
    const parsed = Number.parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
    pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    pid = null;
  }

  if (!pid) {
    removePidFile(pidFile);
    log('ℹ️ Tidak ada Altair yang tercatat berjalan.');
    return false;
  }

  if (!isPidAlive(pid)) {
    removePidFile(pidFile);
    log(`ℹ️ PID ${pid} sudah tidak aktif. File .bot.pid yang kedaluwarsa dibersihkan.`);
    return false;
  }

  const verdict = isAltairProcess(pid);

  if (verdict === false) {
    removePidFile(pidFile);
    log(`ℹ️ PID ${pid} kini dipakai proses lain (bukan Altair). Proses itu tidak disentuh; .bot.pid dibersihkan.`);
    return false;
  }

  if (verdict === null && !force) {
    log(`⚠️ Tidak dapat memastikan PID ${pid} adalah Altair. Jika yakin, jalankan: npm run stop -- --force`);
    return false;
  }

  log(`Menghentikan Altair (PID: ${pid})...`);
  if (process.platform === 'win32') {
    const stopFile = path.join(path.dirname(pidFile), '.bot.stop');
    try {
      fs.writeFileSync(stopFile, JSON.stringify({ pid, requestedAt: Date.now() }), 'utf8');
      log('Permintaan shutdown bersih Altair dikirim; menunggu hingga 5 detik.');
      for (let attempt = 0; attempt < 50 && isPidAlive(pid); attempt += 1) sleepSync(100);
    } catch (error) {
      log(`Permintaan shutdown bersih Altair gagal: ${error.message}`);
    }
    if (!isPidAlive(pid)) {
      removePidFile(pidFile);
      try { fs.unlinkSync(stopFile); } catch {}
      log('✅ Altair dihentikan dengan bersih.');
      return true;
    }
  }
  const stopped = killPid(pid);
  if (stopped) removePidFile(pidFile);
  if (stopped && process.platform === 'win32') {
    try { fs.unlinkSync(path.join(path.dirname(pidFile), '.bot.stop')); } catch {}
  }
  log(stopped ? '✅ Altair dihentikan.' : '⚠️ Altair belum berhenti sepenuhnya. Periksa proses secara manual.');
  return stopped;
}

// Jalankan hanya bila file ini dipanggil langsung (`npm stop`), bukan saat di-import oleh tes
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  stopBot({ force: process.argv.includes('--force') });
}
