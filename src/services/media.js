import fsp from 'node:fs/promises';
import { config as defaultConfig } from '../config.js';
import { VIDEO_EXTENSION_TO_MIME } from '../constants.js';
import { calculateAspectRatio, formatBytes } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { classifyAttachments, downloadImages, getFileExtension, normalizeMime, toAttachmentRef } from './attachments.js';
import { deleteUploadedFile, supportsVideo, uploadMediaFile } from './llm.js';
import { formatDuration, readMp4Info } from './mp4.js';
import { DownloadError, downloadToFile, newTempPath, removeQuiet } from './tempFiles.js';

/**
 * Pipeline media untuk jalur mention: memilah lampiran (gambar dan video), mengunduhnya
 * tanpa batas ukuran buatan, dan menyiapkan masing-masing:
 *  - gambar      → base64 inline (diperkecil otomatis bila melebihi anggaran)
 *  - video       → inline bila kecil; bila besar diunggah ke Files API penyedia model
 * Seluruh berkas sementara dan unggahan dibersihkan lewat `cleanup()`.
 */

export const MAX_VIDEOS = 2;
const MAX_INLINE_VIDEO_BYTES = 10 * 1024 * 1024;

const encodedSize = (bytes) => Math.ceil((bytes * 4) / 3);

/** Memilah lampiran menjadi gambar, video, dan yang tidak didukung. */
export function classifyMedia(list) {
  const videos = [];
  const rest = [];

  for (const att of list ?? []) {
    const ext = getFileExtension(att.name);
    const mime = normalizeMime(att.contentType);
    if (mime.startsWith('video/') || VIDEO_EXTENSION_TO_MIME[ext]) videos.push(att);
    else rest.push(att);
  }

  const { valid: images, unsupported } = classifyAttachments(rest);
  return { images, videos, unsupported };
}

/** Nama MIME video yang diterima Gemini. */
export function videoMimeFor(ref) {
  const declared = normalizeMime(ref.contentType);
  const guessed = VIDEO_EXTENSION_TO_MIME[getFileExtension(ref.name)];
  const mime = declared.startsWith('video/') ? declared : (guessed ?? 'video/mp4');
  return { 'video/quicktime': 'video/mov', 'video/x-msvideo': 'video/avi', 'video/x-ms-wmv': 'video/wmv' }[mime] ?? mime;
}

const sizeLimit = (config) => (config.maxFileBytes > 0 ? config.maxFileBytes : Infinity);

/**
 * Menyiapkan video: durasi dari kotak MP4, lalu inline (kecil) atau unggah Files API (besar).
 * Kegagalan pada satu video tidak menggagalkan permintaan; ia turun menjadi analisis metadata saja.
 *
 * @returns {Promise<{ metadata: any[], inlineMedia: any[], fileParts: any[], uploaded: any[], tempPaths: string[], errors: string[] }>}
 */
export async function processVideos(refs, { fetchImpl, config = defaultConfig, inlineBudgetBytes = 0, canAnalyze = supportsVideo, upload = uploadMediaFile, download = downloadToFile, readInfo = readMp4Info } = {}) {
  const result = { metadata: [], inlineMedia: [], fileParts: [], uploaded: [], tempPaths: [], errors: [] };
  const limit = sizeLimit(config);
  let budget = inlineBudgetBytes;

  for (const ref of refs) {
    const mimeType = videoMimeFor(ref);
    const meta = { ref, mimeType, durationSec: null, mode: 'metadata', note: null };
    result.metadata.push(meta);

    if (ref.size > limit) {
      meta.note = `melebihi batas ukuran (${formatBytes(limit)})`;
      result.errors.push(`Video "${ref.name}" melebihi batas ukuran (${formatBytes(limit)}).`);
      continue;
    }

    const dest = newTempPath(ref.name);
    try {
      await download(ref.url, dest, { fetchImpl, maxBytes: limit });
      result.tempPaths.push(dest);
    } catch (err) {
      await removeQuiet(dest);
      meta.note = err instanceof DownloadError && err.code === 'too_large' ? `melebihi batas ukuran (${formatBytes(limit)})` : 'gagal diunduh';
      result.errors.push(`Video "${ref.name}" tidak dapat diunduh.`);
      continue;
    }

    meta.durationSec = (await readInfo(dest))?.durationSec ?? null;

    if (!canAnalyze()) {
      meta.note = 'penyedia model yang aktif tidak mendukung video; hanya metadata yang dianalisis';
      continue;
    }

    try {
      if (ref.size <= MAX_INLINE_VIDEO_BYTES && encodedSize(ref.size) <= budget) {
        const buffer = await fsp.readFile(dest);
        result.inlineMedia.push({ mediaType: mimeType, base64: buffer.toString('base64'), filename: ref.name });
        budget -= encodedSize(buffer.length);
        meta.mode = 'inline';
      } else {
        const file = await upload({ path: dest, mimeType, displayName: ref.name });
        result.fileParts.push({ fileUri: file.fileUri, mimeType: file.mimeType, name: file.name, key: file.key });
        result.uploaded.push(file);
        meta.mode = 'uploaded';
      }
    } catch (err) {
      logger.warn('Video tidak dapat disiapkan untuk model', { name: ref.name, error: err.message });
      meta.note = 'gagal disiapkan untuk analisis; hanya metadata yang dianalisis';
      result.errors.push(`Video "${ref.name}" tidak dapat dianalisis isinya; hanya metadatanya yang saya periksa.`);
    }
  }
  return result;
}

const VIDEO_MODE_TEXT = { inline: 'isi video dianalisis langsung', uploaded: 'isi video dianalisis (diunggah ke model)', metadata: 'hanya metadata' };

export function formatVideoLine(meta, index) {
  const { ref } = meta;
  const dimension = ref.width && ref.height ? `${ref.width}×${ref.height} px (rasio ${calculateAspectRatio(ref.width, ref.height)})` : 'resolusi tidak tercatat';
  const duration = meta.durationSec != null ? `, durasi ${formatDuration(meta.durationSec)}` : '';
  const mode = VIDEO_MODE_TEXT[meta.mode] + (meta.note ? ` — ${meta.note}` : '');
  return `${index}. [video] ${ref.name} — ${dimension}${duration}, ${formatBytes(ref.size)}, ${meta.mimeType} (${mode})`;
}

/**
 * Titik masuk: mengumpulkan seluruh media dari daftar lampiran Discord.
 *
 * @param {Array<any>} attachments
 * @param {{ fetchImpl?: typeof fetch, config?: any, imageOptions?: any, deps?: any }} [options]
 */
export async function collectMedia(attachments, { fetchImpl, config = defaultConfig, imageOptions = {}, deps = {} } = {}) {
  const { images: imageAtts, videos, unsupported } = classifyMedia(attachments);
  const errors = [];

  const skippedVideo = Math.max(0, videos.length - MAX_VIDEOS);
  if (skippedVideo > 0) errors.push(`Maksimal ${MAX_VIDEOS} video per permintaan; ${skippedVideo} video lainnya dilewati.`);

  const downloaded = await downloadImages(imageAtts.map(toAttachmentRef), { fetchImpl, ...imageOptions });
  errors.push(...downloaded.errors);

  const usedInline = downloaded.images.reduce((sum, img) => sum + Math.ceil(img.base64.length), 0);
  const videoResult = await processVideos(videos.slice(0, MAX_VIDEOS).map(toAttachmentRef), {
    fetchImpl,
    config,
    inlineBudgetBytes: Math.max(0, config.llmInlineBytes - usedInline),
    ...deps.video,
  });
  errors.push(...videoResult.errors);

  const cleanup = async () => {
    await Promise.all([
      ...videoResult.tempPaths.map((p) => removeQuiet(p)),
      ...videoResult.uploaded.map((file) => (deps.deleteUploaded ?? deleteUploadedFile)(file)),
    ]);
  };

  return {
    images: downloaded.images,
    imageRefs: downloaded.imageRefs,
    imageMetadataBlock: downloaded.metadataBlock,
    videos: videoResult,
    unsupportedFiles: unsupported,
    errors,
    cleanup,
  };
}
