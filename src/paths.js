// Jalur root dan file kontrol lokal Altair.
// Dipakai oleh konfigurasi, pengunci instans, serta skrip stop.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Direktori root proyek Altair (satu tingkat di atas folder `src`).
 * Dipakai agar file `.env`, `.bot.pid`, prompt, dan folder `data/` selalu
 * ditemukan walaupun Altair dijalankan dari direktori kerja yang berbeda.
 */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** File penanda PID untuk mencegah Altair berjalan ganda dan untuk `npm stop`. */
export const PID_FILE = path.join(PROJECT_ROOT, '.bot.pid');
export const STOP_FILE = path.join(PROJECT_ROOT, '.bot.stop');

/**
 * Mengubah path relatif (dari `.env`) menjadi path absolut berdasarkan root proyek.
 *
 * @param {string} target
 * @returns {string}
 */
export function resolveFromRoot(target) {
  if (!target) return PROJECT_ROOT;
  return path.isAbsolute(target) ? target : path.resolve(PROJECT_ROOT, target);
}
