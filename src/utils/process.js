import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** Linux: proses zombie (sudah berhenti, belum dipanen induknya) sebenarnya sudah mati. */
function isZombie(pid) {
  if (process.platform !== 'linux') return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] === 'Z';
  } catch {
    return false;
  }
}

/**
 * Mengecek apakah proses dengan PID tertentu masih berjalan.
 *
 * PID harus bilangan bulat positif. Nilai seperti -1 atau 0 SENGAJA ditolak:
 * di Linux/macOS `kill(-1)` berarti "semua proses milik pengguna" dan
 * `kill(0)` berarti "seluruh grup proses", yang sangat berbahaya.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (err) {
    // EPERM = proses ada, tetapi bukan milik kita
    return err?.code === 'EPERM' && !isZombie(pid);
  }
}

/**
 * Mengambil command line sebuah proses (tanpa shell). Mengembalikan null jika tidak bisa dibaca.
 *
 * @param {number} pid
 * @returns {string | null}
 */
export function getProcessCommandLine(pid) {
  if (!isPidAlive(pid)) return null;

  try {
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      return raw.replace(/\0/g, ' ').trim() || null;
    }

    if (process.platform === 'win32') {
      const output = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf-8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return output.trim() || null;
    }

    const output = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Memeriksa apakah PID tersebut benar-benar proses Altair (menjalankan src/index.js).
 * Melindungi dari "PID basi" yang kebetulan dipakai ulang oleh proses lain.
 *
 * @param {number} pid
 * @returns {boolean | null} true/false jika terverifikasi, null jika tidak dapat diperiksa
 */
export function isAltairProcess(pid) {
  const commandLine = getProcessCommandLine(pid);
  if (commandLine === null) return null;
  return /src[\\/]index\.js/i.test(commandLine);
}

/** Tidur sinkron (hanya untuk skrip CLI singkat seperti `npm stop`). */
export function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* busy wait cadangan */
    }
  }
}
