/**
 * Mengurai penanda status penutup yang dihasilkan Altair, mis. "[STATUS: PERLU REVISI]".
 */

const STATUS_REGEX = /\[STATUS:\s*([^\]\n]+?)\s*\]/gi;

/**
 * @param {string} text
 * @returns {{ label: string, tone: 'success' | 'warning' | 'danger' } | null}
 */
export function parseStatus(text) {
  if (typeof text !== 'string') return null;

  const matches = [...text.matchAll(STATUS_REGEX)];
  if (matches.length === 0) return null;

  const label = matches[matches.length - 1][1].trim().toUpperCase();

  let tone;
  if (label.includes('REVISI')) tone = 'danger';
  else if (label.includes('DILENGKAPI')) tone = 'warning';
  else if (label.includes('SIAP')) tone = 'success';
  else tone = 'warning';

  return { label, tone };
}
