/**
 * Pengerasan terhadap pemalsuan label sistem.
 *
 * Prompt ke model berisi blok berlabel yang dibuat SISTEM, mis. "[VALIDASI BRAND: ...]". Pengguna dapat menuliskan label yang
 * sama untuk menyamar sebagai hasil pemeriksaan resmi. Kurung siku pembuka pada label seperti itu diganti
 * kurung siku lebar penuh ("［") sehingga tetap terbaca manusia tetapi tidak lagi menyerupai label sistem.
 */

const SYSTEM_LABELS = [
  'KONTEKS',
  'METADATA LAMPIRAN',
  'PESAN',
  'PESAN YANG DI-REPLY',
  'KETIKAN LANJUTAN USER',
  'TASK KHUSUS',
  'VALIDASI BRAND',
  'PEDOMAN BRAND',
  'PERMINTAAN TINDAK LANJUT',
  'PERSONA KHUSUS PENGGUNA TERVERIFIKASI',
  'STATUS',
];

const MARKER_RE = new RegExp(`\\[(?=\\s*(?:${SYSTEM_LABELS.join('|')})\\b)`, 'gi');

/** Menetralkan label sistem yang ditulis oleh pengguna atau berasal dari isi berkas. */
export function neutralizeMarkers(text) {
  return String(text ?? '').replace(MARKER_RE, '［');
}

