/**
 * Utilitas format kecil yang dipakai bersama oleh beberapa modul Altair.
 */

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'ukuran tidak diketahui';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Menghitung rasio aspek dalam bentuk yang mudah dibaca desainer.
 *
 * @param {number | null | undefined} width
 * @param {number | null | undefined} height
 * @returns {string}
 */
export function calculateAspectRatio(width, height) {
  if (!width || !height) return 'tidak diketahui';

  const decimal = width / height;
  if (Math.abs(decimal - 1) < 0.02) return '1:1 (persegi)';
  if (Math.abs(decimal - 4 / 5) < 0.02) return '4:5 (IG Portrait)';
  if (Math.abs(decimal - 9 / 16) < 0.02) return '9:16 (Story/Reels)';
  if (Math.abs(decimal - 16 / 9) < 0.02) return '16:9 (Landscape)';
  if (Math.abs(decimal - 2 / 3) < 0.02) return '2:3 (Poster/Print)';
  if (Math.abs(decimal - 3 / 4) < 0.02) return '3:4';

  const divisor = gcd(width, height);
  return `${width / divisor}:${height / divisor}`;
}

/**
 * Memotong teks agar tidak melebihi batas, tanpa memutus pasangan surrogate (emoji).
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncate(text, max) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** Format durasi (ms) menjadi teks ringkas, mis. "2j 5m 10d". */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}h`);
  if (hours) parts.push(`${hours}j`);
  if (minutes) parts.push(`${minutes}m`);
  if (seconds || parts.length === 0) parts.push(`${seconds}d`);
  return parts.join(' ');
}
