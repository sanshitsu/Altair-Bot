import { ALTAIR_TEXT, BOT_NAME } from '../constants.js';
import { LlmErrorKind, UserFacingError } from '../errors.js';
import { SPECIAL_PERSONA_USER_ID } from '../services/prompt.js';

/** Teks tetap yang ditampilkan Altair dengan suara persona tegas dan lugas. */
export const MSG = Object.freeze({
  guildOnly: `${BOT_NAME} hanya beroperasi di dalam server Discord.`,
  adminOnly: 'Wewenang ini hanya milik administrator.',
  resetDone: 'Riwayat obrolan dan arsip topik sesi ini telah saya hapus. Kita mulai dari nol.',
  resetNone: 'Tidak ada riwayat obrolan maupun arsip topik pada sesi ini.',
  emptyInput: `⚠️ ${ALTAIR_TEXT.emptyInput}`,
  systemFailure: ALTAIR_TEXT.systemFailure,
  emptyReply: `⚠️ ${ALTAIR_TEXT.emptyAnswer}`,
  blocked:
    '⚠️ Isi tersebut ditolak oleh filter layanan. Ubah bagian yang sensitif jika ingin saya tanggapi.',
  truncatedNote: 'Balasan saya terpotong batas panjang. Minta lanjutannya jika masih diperlukan.',
  buttonExpired: 'Tombol ini sudah kedaluwarsa. Jalankan ulang perintahnya.',
  buttonNotOwner: 'Tombol ini hanya berlaku bagi pemilik permintaan.',
  noImageInMessage: '⚠️ Tidak ada gambar pada pesan ini untuk saya periksa.',
  noUsableImage: '⚠️ Gambar tidak dapat diproses. Kirim dalam format JPG, PNG, WEBP, atau GIF.',
  replyUnavailable: '⚠️ Pesan yang Anda balas tidak terbaca. Kirim ulang mention Anda pada pesan tersebut.',
  unknownCommand: 'Perintah tidak dikenali. Periksa `/help`.',
  adminOnlyModel: 'Penggantian model hanya menjadi wewenang administrator.',
  followUpChecklist:
    '[PERMINTAAN TINDAK LANJUT]\n' +
    'Dari hasil pemeriksaan di atas, susun checklist revisi yang ringkas dan berurutan menurut prioritas (maksimal 8 butir). ' +
    'Setiap butir berupa kalimat perintah singkat dan tegas, diawali "- [ ]". ' +
    'Hanya masukkan temuan yang memang tercantum; jangan menambah temuan baru. ' +
    'Jika tidak ada yang perlu direvisi, nyatakan dengan singkat bahwa pekerjaan sudah layak lanjut. ' +
    'Jangan menulis ulang seluruh analisis dan jangan menambahkan baris [STATUS: ...].',
});

/** Pesan saat permintaan ditolak oleh pembatas (cooldown / sibuk / penuh). */
export function limiterText({ reason, retryAfterMs = 0 }) {
  if (reason === 'cooldown') {
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return `Sebentar ya. Tunggu ${seconds} detik sebelum memanggil saya lagi.`;
  }
  if (reason === 'busy') {
    return ALTAIR_TEXT.busy;
  }
  if (reason === 'channel') {
    return 'Channel ini sedang padat. Tunggu hingga permintaan yang berjalan selesai.';
  }
  return 'Saya sedang menangani terlalu banyak permintaan sekaligus. Coba lagi sebentar lagi.';
}

export function tooLongText(length, max) {
  return `⚠️ Pesan Anda terlalu panjang (${length.toLocaleString('id-ID')} karakter; batas ${max.toLocaleString('id-ID')}). Ringkas maksud Anda.`;
}

/** Lampiran yang tidak dapat diperiksa (bukan gambar atau video yang didukung). */
export function unsupportedFilesText(files) {
  const list = files.map((f) => `\`${f}\``).join(', ');
  return `Lampiran ${list} saya abaikan karena formatnya tidak didukung. Ekspor ke JPG, PNG, atau WEBP lalu kirim ulang.`;
}

export const MENTION_GREETINGS = Object.freeze([
  'Saya di sini. Ada hal yang ingin Anda bahas?',
  'Ya, saya mendengarkan. Silakan sampaikan saja.',
  'Saya hadir. Apa yang sedang Anda kerjakan?',
  'Silakan, saya siap menyimak.',
  'Ada yang perlu didiskusikan? Sampaikan saja.',
]);

export const SPECIAL_MENTION_GREETINGS = Object.freeze([
  'Iya, aku di sini kok. Kenapa manggil?',
  'Hm? Ada apa manggil aku?',
  'Aku dengerin kok, cerita aja.',
  'Iya, ada apa? Lagi butuh sesuatu atau cuma mau ngobrol?',
  'Halo~ aku di sini. Mau ngobrolin apa nih?',
]);

export function greetingText(random = Math.random, userId = null, specialUserId = SPECIAL_PERSONA_USER_ID) {
  const configuredId = String(specialUserId ?? '').trim();
  const pool = configuredId && String(userId ?? '').trim() === configuredId
    ? SPECIAL_MENTION_GREETINGS
    : MENTION_GREETINGS;
  return pool[Math.floor(random() * pool.length)];
}

/**
 * Mengubah error apa pun menjadi pesan berbahasa Indonesia dengan suara persona Altair.
 * Tidak pernah membocorkan detail teknis (kunci, isi respons mentah, stack).
 *
 * @param {unknown} err
 * @returns {string}
 */
export function describeError(err) {
  if (err instanceof UserFacingError) return err.message;

  switch (err?.kind) {
    case LlmErrorKind.TIMEOUT:
    case LlmErrorKind.UNAVAILABLE:
    case LlmErrorKind.NETWORK:
      return MSG.systemFailure;
    case LlmErrorKind.RATE_LIMIT:
    case LlmErrorKind.QUOTA: {
      if (Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0) {
        const seconds = Math.max(1, Math.ceil(err.retryAfterMs / 1000));
        const waitLabel = seconds >= 120
          ? `sekitar ${Math.ceil(seconds / 60)} menit`
          : `sekitar ${seconds} detik`;
        return `Layanan mencapai batas kuota. Tunggu ${waitLabel} lalu coba lagi.`;
      }
      return 'Layanan mencapai batas kuota. Coba lagi sebentar lagi.';
    }
    case LlmErrorKind.NOT_FOUND:
      return 'Model yang dipilih tidak tersedia. Administrator harus menggantinya lewat `/model`.';
    case LlmErrorKind.AUTH:
      return 'Kunci layanan ditolak. Administrator harus memeriksa `LLM_API_KEY` di `.env`.';
    case LlmErrorKind.BAD_REQUEST:
      return 'Pesan atau format lampiran tidak dapat diproses. Periksa lalu kirim ulang.';
    case LlmErrorKind.EMPTY_INPUT:
      return MSG.emptyInput;
    case LlmErrorKind.BLOCKED:
      return MSG.blocked;
    default:
      return MSG.systemFailure;
  }
}
