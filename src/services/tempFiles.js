import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Penyimpanan sementara untuk media berukuran besar. Berkas mentah desain dan video dapat mencapai
 * ratusan MB; alih-alih dimuat ke memori, dialirkan ke disk, dibaca secara akses-acak, lalu dihapus
 * begitu permintaan selesai (dan disapu bila proses sempat mati di tengah jalan).
 */

const safeName = (name) => String(name || 'berkas').replace(/[^\w.\-]+/g, '_').slice(-80) || 'berkas';

export function newTempPath(name, dir = config.tempDir) {
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName(name)}`);
}

export async function removeQuiet(filePath) {
  if (!filePath) return;
  try {
    await fsp.rm(filePath, { force: true });
  } catch (err) {
    logger.warn('Berkas sementara tidak dapat dihapus', { path: filePath, error: err.message });
  }
}

/** Menghapus berkas sementara yang tertinggal (mis. proses sempat mati). Dipanggil saat bot menyala. */
export async function sweepStaleTempFiles({ dir = config.tempDir, maxAgeMs = 60 * 60 * 1000, now = Date.now() } = {}) {
  let removed = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    try {
      const stat = await fsp.stat(full);
      if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
        await fsp.rm(full, { force: true });
        removed += 1;
      }
    } catch {
      // diabaikan: berkas hilang di tengah penyapuan
    }
  }
  if (removed > 0) logger.info('Berkas sementara usang dibersihkan', { removed, dir });
  return removed;
}

/** Galat unduhan yang pesannya aman ditampilkan ke pengguna. */
export class DownloadError extends Error {
  constructor(message, { code = 'failed' } = {}) {
    super(message);
    this.name = 'DownloadError';
    this.code = code; // 'too_large' | 'incomplete' | 'failed'
  }
}

/**
 * Mengunduh URL langsung ke berkas di disk (streaming) dengan batas ukuran opsional,
 * pemutus bila unduhan macet, dan pemeriksaan kelengkapan terhadap Content-Length.
 *
 * @param {string} url
 * @param {string} destPath
 * @param {{ fetchImpl?: typeof fetch, maxBytes?: number, stallMs?: number, totalMs?: number }} [options]
 * @returns {Promise<{ path: string, size: number }>}
 */
export async function downloadToFile(url, destPath, { fetchImpl = globalThis.fetch, maxBytes = Infinity, stallMs = 30000, totalMs = 15 * 60 * 1000 } = {}) {
  const controller = new AbortController();
  const fail = (message) => controller.abort(new DownloadError(message, { code: 'failed' }));
  const total = setTimeout(() => fail('Waktu unduhan melebihi batas.'), totalMs);
  let stall = setTimeout(() => fail('Unduhan terhenti.'), stallMs);
  const touch = () => {
    clearTimeout(stall);
    stall = setTimeout(() => fail('Unduhan terhenti.'), stallMs);
  };

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new DownloadError(`Server menjawab HTTP ${response.status}.`);

    const declared = Number(response.headers?.get?.('content-length'));
    const encoded = Boolean(response.headers?.get?.('content-encoding'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new DownloadError('Ukuran berkas melebihi batas.', { code: 'too_large' });

    let written = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        written += chunk.length;
        touch();
        if (written > maxBytes) return callback(new DownloadError('Ukuran berkas melebihi batas.', { code: 'too_large' }));
        return callback(null, chunk);
      },
    });
    const source = response.body?.getReader ? Readable.fromWeb(response.body) : Readable.from([Buffer.from(await response.arrayBuffer())]);

    await pipeline(source, counter, fs.createWriteStream(destPath), { signal: controller.signal });

    if (Number.isFinite(declared) && !encoded && written < declared) {
      throw new DownloadError('Unduhan tidak lengkap.', { code: 'incomplete' });
    }
    return { path: destPath, size: written };
  } catch (err) {
    await removeQuiet(destPath);
    if (err instanceof DownloadError) throw err;
    const reason = controller.signal.aborted ? controller.signal.reason : null;
    if (reason instanceof DownloadError) throw reason;
    throw new DownloadError(`Gagal mengunduh berkas: ${err.message}`);
  } finally {
    clearTimeout(total);
    clearTimeout(stall);
  }
}
