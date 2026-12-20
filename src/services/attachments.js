import fsp from 'node:fs/promises';
import { config } from '../config.js';
import { SUPPORTED_IMAGE_MIME } from '../constants.js';
import { logger } from '../utils/logger.js';
import { calculateAspectRatio, formatBytes } from '../utils/format.js';
import { shrinkToFit } from './imageTools.js';
import { downloadToFile, newTempPath, removeQuiet } from './tempFiles.js';

const SUPPORTED_MIME_TYPES = new Set(SUPPORTED_IMAGE_MIME);

const EXTENSION_TO_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

export function getFileExtension(filename = '') {
  const lastDot = filename.lastIndexOf('.');
  return lastDot !== -1 ? filename.slice(lastDot).toLowerCase() : '';
}

/** "image/PNG; charset=binary" -> "image/png" */
export function normalizeMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

/**
 * Mengenali tipe gambar sebenarnya dari "magic bytes" (bukan dari nama/label file).
 *
 * @param {Buffer} buffer
 * @returns {string | null}
 */
export function sniffImageType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  const head = buffer.toString('latin1', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Ringkasan lampiran yang aman disimpan (tanpa data biner) untuk tombol "Ulangi".
 *
 * @param {import('discord.js').Attachment | any} att
 */
export function toAttachmentRef(att) {
  return {
    id: att.id ?? null,
    name: att.name ?? 'file',
    url: att.url,
    size: att.size ?? 0,
    contentType: att.contentType ?? '',
    width: att.width ?? null,
    height: att.height ?? null,
  };
}

/**
 * Memisahkan lampiran menjadi gambar yang didukung dan berkas yang tidak didukung.
 *
 * @param {Array<any>} list
 * @returns {{ valid: any[], unsupported: string[] }}
 */
export function classifyAttachments(list) {
  const valid = [];
  const unsupported = [];

  for (const att of list) {
    const ext = getFileExtension(att.name);
    const mime = normalizeMime(att.contentType);

    if (SUPPORTED_MIME_TYPES.has(mime) || EXTENSION_TO_MIME[ext]) {
      valid.push(att);
    } else if (ext || mime) {
      unsupported.push(att.name || 'file');
    }
  }

  return { valid, unsupported };
}

async function readBodyWithLimit(response, limit) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`ukuran berkas ${formatBytes(declared)} melebihi batas`);
  }

  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw new Error('ukuran berkas melebihi batas');
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error('ukuran berkas melebihi batas');
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks);
}

/** Gambar di atas ukuran ini dialirkan ke disk, bukan dimuat utuh ke memori. */
const STREAM_TO_DISK_BYTES = 64 * 1024 * 1024;

/** Batas 0 pada konfigurasi berarti tanpa batas. */
const limitOf = (value) => (value > 0 ? value : Infinity);

/** Waktu unduh yang wajar: minimal 20 dtk, atau ukuran / 256 KB per dtk, maksimal 10 menit. */
const timeoutFor = (ref) => Math.min(10 * 60 * 1000, Math.max(20000, Math.ceil((ref.size || 0) / (256 * 1024)) * 1000));

async function sniffFile(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const head = Buffer.alloc(16);
    await handle.read(head, 0, 16, 0);
    return sniffImageType(head);
  } finally {
    await handle.close();
  }
}

async function downloadOne(ref, { fetchImpl, maxBytes, timeoutMs }) {
  const timeout = timeoutMs ?? timeoutFor(ref);
  try {
    // Gambar sangat besar: alirkan ke disk; sharp membacanya dari jalur berkas saat diperkecil.
    if (ref.size > STREAM_TO_DISK_BYTES) {
      const dest = newTempPath(ref.name);
      try {
        await downloadToFile(ref.url, dest, { fetchImpl, maxBytes, totalMs: timeout });
        const mediaType = await sniffFile(dest);
        if (!mediaType) {
          await removeQuiet(dest);
          return { error: `Berkas "${ref.name}" bukan gambar yang valid (JPG, PNG, WEBP, GIF).` };
        }
        return { ref, mediaType, path: dest };
      } catch (err) {
        await removeQuiet(dest);
        throw err;
      }
    }

    const response = await fetchImpl(ref.url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText ?? ''}`.trim());
    }

    const buffer = await readBodyWithLimit(response, maxBytes);
    const mediaType = sniffImageType(buffer);
    if (!mediaType) {
      return { error: `Berkas "${ref.name}" bukan gambar yang valid (JPG, PNG, WEBP, GIF).` };
    }
    return { ref, mediaType, buffer };
  } catch (err) {
    logger.error('Gagal mengunduh lampiran gambar', { attachmentName: ref.name, error: err.message });
    return { error: `Gagal mengunduh gambar "${ref.name}".` };
  }
}

/**
 * Menyesuaikan muatan gambar dengan anggaran inline ke model. Bila total (setelah base64) muat, gambar
 * dikirim apa adanya. Bila tidak, gambar yang melebihi jatah adilnya diperkecil dengan sharp; yang masih
 * tak muat (atau sharp tidak ada) dilewati dengan keterangan yang jelas.
 */
async function fitToBudget(items, budgetBytes, errors) {
  const encoded = (bytes) => Math.ceil((bytes * 4) / 3);
  const sizeOf = (item) => item.buffer?.length ?? item.sourceBytes ?? 0;
  const total = () => items.reduce((sum, item) => sum + encoded(sizeOf(item)), 0);

  const needsShrink = (item) => Boolean(item.path) || false;
  if (total() <= budgetBytes && !items.some(needsShrink)) return items;

  const share = Math.floor((budgetBytes * 0.75) / Math.max(1, items.length));
  let nextItem = 0;
  const workers = Array.from({ length: Math.min(2, items.length) }, async () => {
    while (nextItem < items.length) {
      const item = items[nextItem++];
      if (sizeOf(item) <= share && !item.path) continue;
      const shrunk = await shrinkToFit(item.path ?? item.buffer, { maxBytes: share }).catch((err) => {
        logger.warn('Gagal memperkecil gambar', { name: item.ref.name, error: err.message });
        return null;
      });
      if (shrunk) {
        item.originalBytes = item.ref.size || sizeOf(item);
        item.buffer = shrunk.buffer;
        item.mediaType = shrunk.mediaType;
        item.shrunkTo = `${shrunk.width}×${shrunk.height} px`;
        item.sourceBytes = shrunk.buffer.length;
      }
      if (item.path) {
        await removeQuiet(item.path);
        item.path = null;
      }
    }
  });
  await Promise.all(workers);

  // Yang tak berhasil diperkecil dan masih melampaui anggaran dibuang, dimulai dari yang terbesar
  let kept = items.filter((item) => item.buffer);
  for (const dropped of items.filter((item) => !item.buffer)) {
    errors.push(`Gambar "${dropped.ref.name}" terlalu besar untuk dianalisis dan tidak dapat diperkecil.`);
  }
  while (kept.length > 0 && kept.reduce((sum, item) => sum + encoded(item.buffer.length), 0) > budgetBytes) {
    kept.sort((a, b) => b.buffer.length - a.buffer.length);
    const [largest, ...rest] = kept;
    errors.push(`Gambar "${largest.ref.name}" dilewati karena melebihi anggaran muatan analisis (${formatBytes(budgetBytes)}).`);
    kept = rest;
  }
  return kept;
}

/**
 * Mengunduh gambar secara paralel. Batas ukuran bernilai 0 berarti TANPA BATAS; gambar besar dialirkan ke
 * disk dan diperkecil otomatis agar muatan ke model tetap aman.
 *
 * @param {Array<ReturnType<typeof toAttachmentRef>>} refs
 * @param {{
 *   maxImages?: number, maxImageBytes?: number, maxTotalBytes?: number, inlineBudgetBytes?: number,
 *   fetchImpl?: typeof fetch, timeoutMs?: number,
 * }} [options]
 */
export async function downloadImages(refs, options = {}) {
  const maxImages = options.maxImages ?? config.maxImages;
  const maxImageBytes = limitOf(options.maxImageBytes ?? config.maxImageBytes);
  const maxTotalBytes = limitOf(options.maxTotalBytes ?? config.maxTotalImageBytes);
  const inlineBudget = options.inlineBudgetBytes ?? config.llmInlineBytes;
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const timeoutMs = options.timeoutMs;

  const errors = [];
  const selected = [];
  let budget = 0;

  for (const ref of refs.slice(0, maxImages)) {
    if (ref.size > maxImageBytes) {
      errors.push(`Gambar "${ref.name}" melebihi batas ukuran (${formatBytes(maxImageBytes)}).`);
      continue;
    }
    if (budget + ref.size > maxTotalBytes) {
      errors.push(`Gambar "${ref.name}" dilewati karena total ukuran lampiran melebihi ${formatBytes(maxTotalBytes)}.`);
      continue;
    }
    budget += ref.size;
    selected.push(ref);
  }

  if (refs.length > maxImages) {
    errors.unshift(`Maksimal ${maxImages} gambar yang diproses. ${refs.length - maxImages} gambar lainnya dilewati.`);
  }

  const results = await Promise.all(selected.map((ref) => downloadOne(ref, { fetchImpl, maxBytes: maxImageBytes, timeoutMs })));

  let items = [];
  for (const result of results) {
    if (result.error) errors.push(result.error);
    else items.push(result);
  }
  items = await fitToBudget(items, inlineBudget, errors);

  const images = [];
  const imageRefs = [];
  const metadataLines = [];

  for (const item of items) {
    const { ref } = item;
    images.push({ mediaType: item.mediaType, base64: item.buffer.toString('base64'), filename: ref.name });
    imageRefs.push(ref);

    const dimension = ref.width && ref.height ? `${ref.width}×${ref.height} px` : 'resolusi tidak tercatat';
    const note = item.shrunkTo ? ` — diperkecil menjadi ${item.shrunkTo} untuk analisis (berkas asli ${formatBytes(item.originalBytes)})` : '';
    metadataLines.push(
      `${images.length}. ${ref.name} — ${dimension} (rasio ${calculateAspectRatio(ref.width, ref.height)}), ${formatBytes(ref.size)}, ${item.mediaType}${note}`
    );
  }

  return {
    images,
    imageRefs,
    metadataBlock: metadataLines.length > 0 ? `[METADATA LAMPIRAN]\n${metadataLines.join('\n')}` : '',
    errors,
  };
}

/**
 * Memproses daftar lampiran Discord (dari slash command, menu konteks, atau pesan).
 *
 * @param {Array<any>} attachments
 * @param {Parameters<typeof downloadImages>[1]} [options]
 * @returns {Promise<{
 *   images: Array<{ mediaType: string, base64: string, filename: string }>,
 *   imageRefs: any[], metadataBlock: string, unsupportedFiles: string[], errors: string[]
 * }>}
 */
export async function processAttachmentList(attachments, options) {
  const { valid, unsupported } = classifyAttachments(attachments ?? []);
  const downloaded = await downloadImages(valid.map(toAttachmentRef), options);
  return { ...downloaded, unsupportedFiles: unsupported };
}

/**
 * Memproses lampiran dari pesan utama dan pesan yang di-reply (jalur mention).
 *
 * @param {import('discord.js').Message} message
 * @param {import('discord.js').Message | null} [referencedMessage]
 */
export async function processAttachments(message, referencedMessage = null) {
  const all = [];

  if (message?.attachments?.size > 0) {
    for (const att of message.attachments.values()) all.push(att);
  }

  if (referencedMessage?.attachments?.size > 0) {
    for (const att of referencedMessage.attachments.values()) {
      if (!all.some((a) => a.id === att.id)) all.push(att);
    }
  }

  return processAttachmentList(all);
}
