const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;

/**
 * Membersihkan penanda (n/N) yang ditulis sendiri oleh model, agar tidak terduplikasi
 * dengan penomoran Altair. Hanya baris yang berisi penanda murni yang dihapus,
 * sehingga teks seperti "(1/2) cangkir gula" tidak ikut rusak.
 */
export function cleanModelChunkMarkers(text) {
  return text.replace(/^[ \t]*\(\d+\/\d+\)[ \t]*(?:\r?\n|$)/gm, '').trim();
}

/**
 * Memecah teks menjadi beberapa bagian tanpa penomoran.
 * Menjaga integritas blok kode markdown (```) dan tidak memutus emoji.
 *
 * @param {string} text Teks lengkap
 * @param {number} [limit] Batas panjang per bagian
 * @param {{ maxLimit?: number, reserve?: number }} [options]
 *   - maxLimit: plafon batas panjang (mis. 1950 untuk pesan biasa, 4000 untuk embed)
 *   - reserve: ruang cadangan untuk penanda (n/N) dan penutup/pembuka blok kode
 * @returns {string[]}
 */
export function splitIntoChunks(text, limit = 1800, { maxLimit = 1950, reserve = 0 } = {}) {
  if (!text || typeof text !== 'string') return [''];

  const cleaned = cleanModelChunkMarkers(text.replace(/\r\n/g, '\n'));
  // `limit` tidak boleh melampaui plafon platform (mis. 2000 untuk pesan biasa)
  if (cleaned.length <= Math.min(limit, maxLimit)) {
    return [cleaned];
  }

  const effectiveLimit = Math.max(Math.min(Math.max(limit, 500), maxLimit) - reserve, 200);
  const rawParts = [];
  let remaining = cleaned;

  while (remaining.length > 0) {
    if (remaining.length <= effectiveLimit) {
      rawParts.push(remaining);
      break;
    }

    let splitIndex = -1;

    // 1. Pecah di paragraf ganda, 2. baris baru, 3. spasi, 4. potong keras
    const doubleNewlineIndex = remaining.lastIndexOf('\n\n', effectiveLimit);
    if (doubleNewlineIndex > 0) {
      splitIndex = doubleNewlineIndex;
    } else {
      const newlineIndex = remaining.lastIndexOf('\n', effectiveLimit);
      if (newlineIndex > 0) {
        splitIndex = newlineIndex;
      } else {
        const spaceIndex = remaining.lastIndexOf(' ', effectiveLimit);
        if (spaceIndex > 0) {
          splitIndex = spaceIndex;
        } else {
          splitIndex = effectiveLimit;
          if (isHighSurrogate(remaining.charCodeAt(splitIndex - 1))) splitIndex -= 1;
        }
      }
    }

    const chunk = remaining.slice(0, splitIndex).trim();
    if (chunk) rawParts.push(chunk);
    remaining = remaining.slice(splitIndex).trim();
  }

  // Tutup & buka kembali blok kode yang terbelah di antara dua bagian
  const preserved = [];
  let openCodeBlockLang = null;

  for (const rawPart of rawParts) {
    let currentPart = rawPart;

    if (openCodeBlockLang !== null) {
      currentPart = '```' + openCodeBlockLang + '\n' + currentPart;
    }

    const fences = [...currentPart.matchAll(/```([a-zA-Z0-9_+.-]*)/g)];
    if (fences.length % 2 !== 0) {
      openCodeBlockLang = fences[fences.length - 1][1] || '';
      currentPart = currentPart + '\n```';
    } else {
      openCodeBlockLang = null;
    }

    preserved.push(currentPart);
  }

  return preserved;
}

/**
 * Memecah teks agar muat dalam batas 2.000 karakter Discord, lengkap dengan penomoran (i/N).
 *
 * @param {string} text Teks respon lengkap
 * @param {number} [limit] Batas panjang per pecahan (default 1800, maks 1950)
 * @returns {string[]}
 */
export function splitMessage(text, limit = 1800) {
  const chunks = splitIntoChunks(text, limit, { maxLimit: 1920, reserve: 70 });
  if (chunks.length <= 1) {
    const single = chunks[0] ?? '';
    return single.length <= 2000 ? chunks : splitIntoChunks(single, 1900, { maxLimit: 1900, reserve: 40 });
  }

  return chunks.map((part, index) => {
    const numbered = `(${index + 1}/${chunks.length})\n${part}`;
    return numbered.length <= 2000 ? numbered : `${numbered.slice(0, 1999)}…`;
  });
}
