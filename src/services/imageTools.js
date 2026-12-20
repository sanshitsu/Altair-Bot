import { logger } from '../utils/logger.js';

/**
 * Pembungkus tipis di atas `sharp`. Dimuat secara malas (dynamic import) agar bot tetap dapat
 * berjalan bila sharp belum terpasang; fitur yang membutuhkannya melaporkan keterbatasannya
 * dengan jelas alih-alih gagal diam-diam.
 */

let sharpPromise = null;

/** @returns {Promise<any | null>} modul sharp, atau null bila tidak tersedia */
export function loadSharp() {
  sharpPromise ??= import('sharp')
    .then((mod) => mod.default ?? mod)
    .catch((err) => {
      logger.warn('Pustaka "sharp" tidak tersedia; pengolahan gambar (perkecil, palet) dinonaktifkan', {
        error: err.message,
      });
      return null;
    });
  return sharpPromise;
}

/** Hanya untuk pengujian: mengganti (atau meniadakan) modul sharp. */
export function setSharpForTests(mod) {
  sharpPromise = mod === undefined ? null : Promise.resolve(mod);
}

/** Pixel mentah (RGB/RGBA) berukuran kecil untuk analisis warna dan sidik jari. */
export async function readRawPixels(buffer, { maxDim = 160, alpha = true } = {}) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  let pipeline = sharp(buffer, { failOn: 'none' }).rotate().resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true });
  if (!alpha) pipeline = pipeline.removeAlpha();
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/** Metadata gambar (lebar, tinggi, format, densitas). null bila sharp tidak ada atau gambar tak terbaca. */
export async function readImageMeta(buffer) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const meta = await sharp(buffer, { failOn: 'none' }).metadata();
    return { width: meta.width ?? null, height: meta.height ?? null, format: meta.format ?? null, density: meta.density ?? null, hasAlpha: Boolean(meta.hasAlpha) };
  } catch {
    return null;
  }
}

/**
 * Memperkecil gambar hingga muat di dalam `maxBytes` (menjadi JPEG, alpha diratakan di atas putih).
 * Dicoba bertahap: sisi terpanjang 2560 → 1920 → 1280 → 896 px dengan kualitas menurun.
 *
 * @returns {Promise<{ buffer: Buffer, mediaType: 'image/jpeg', width: number, height: number } | null>}
 */
export async function shrinkToFit(buffer, { maxBytes, steps = [[2560, 88], [1920, 82], [1280, 76], [896, 70]] }) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  for (const [maxDim, quality] of steps) {
    const { data, info } = await sharp(buffer, { failOn: 'none' })
      .rotate()
      .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    if (data.length <= maxBytes) return { buffer: data, mediaType: 'image/jpeg', width: info.width, height: info.height };
  }
  return null;
}

/**
 * Sidik jari perseptual (dHash 64-bit, heksadesimal 16 karakter) untuk membandingkan logo/aset
 * meski ukuran atau kompresinya berbeda. null bila sharp tidak tersedia.
 */
export async function readDHash(buffer) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  try {
    const data = await sharp(buffer, { failOn: 'none' })
      .flatten({ background: '#ffffff' })
      .resize(9, 8, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer();
    let bits = 0n;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        bits = (bits << 1n) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1n : 0n);
      }
    }
    return bits.toString(16).padStart(16, '0');
  } catch {
    return null;
  }
}

/** Jarak Hamming antara dua dHash heksadesimal. */
export function hammingDistance(hexA, hexB) {
  let diff = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let count = 0;
  while (diff > 0n) {
    count += Number(diff & 1n);
    diff >>= 1n;
  }
  return count;
}
