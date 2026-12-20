import { FileReader } from './fileReader.js';

/**
 * Membaca durasi video MP4/MOV dari kotak `mvhd` di dalam `moov`, tanpa memuat berkas (kotak `mdat`
 * yang besar dilewati lewat ukurannya). Mengembalikan null bila bukan MP4/MOV atau struktur tak terbaca.
 *
 * @param {string} filePath
 * @returns {Promise<{ durationSec: number } | null>}
 */
export async function readMp4Info(filePath) {
  let reader;
  try {
    reader = await FileReader.open(filePath);
    const head = await reader.read(0, 12);
    if (head.length < 12 || !['ftyp', 'moov', 'mdat', 'free', 'wide'].includes(head.toString('latin1', 4, 8))) return null;

    let pos = 0;
    for (let guard = 0; guard < 64 && pos + 8 <= reader.size; guard++) {
      const box = await reader.read(pos, 16);
      let size = box.readUInt32BE(0);
      const type = box.toString('latin1', 4, 8);
      let header = 8;
      if (size === 1) {
        size = Number(box.readBigUInt64BE(8));
        header = 16;
      } else if (size === 0) {
        size = reader.size - pos;
      }
      if (size < header) return null;

      if (type === 'moov') {
        const moov = await reader.read(pos + header, Math.min(size - header, 16 * 1024 * 1024));
        return parseMoov(moov);
      }
      pos += size;
    }
    return null;
  } catch {
    return null;
  } finally {
    await reader?.close();
  }
}

function parseMoov(moov) {
  let p = 0;
  while (p + 8 <= moov.length) {
    const size = moov.readUInt32BE(p);
    const type = moov.toString('latin1', p + 4, p + 8);
    if (size < 8) return null;
    if (type === 'mvhd') {
      const version = moov[p + 8];
      const timescale = version === 1 ? moov.readUInt32BE(p + 28) : moov.readUInt32BE(p + 20);
      const duration = version === 1 ? Number(moov.readBigUInt64BE(p + 32)) : moov.readUInt32BE(p + 24);
      if (!timescale) return null;
      return { durationSec: duration / timescale };
    }
    p += size;
  }
  return null;
}

/** 83.4 → "1:23" ; 3725 → "1:02:05" */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
