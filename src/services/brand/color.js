/**
 * Utilitas warna: konversi sRGB ↔ CIELAB, selisih warna CIEDE2000, dan ekstraksi palet dominan.
 * CIEDE2000 dipilih karena paling mendekati persepsi mata manusia; ambang "cocok" yang wajar
 * pada gambar terkompresi JPEG adalah ΔE ≲ 6.
 */

export function hexToRgb(hex) {
  const match = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex ?? '').trim());
  if (!match) return null;
  let value = match[1];
  if (value.length === 3) value = [...value].map((c) => c + c).join('');
  const n = parseInt(value, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[r, g, b].map((v) => clamp(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

const toLinear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const fromLinear = (v) => {
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, c * 255));
};

const WHITE = [0.95047, 1.0, 1.08883];
const labF = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
const labFInv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);

/** @returns {[number, number, number]} L*, a*, b* (D65) */
export function rgbToLab([r, g, b]) {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const x = 0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb;
  const y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
  const z = 0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb;
  const fx = labF(x / WHITE[0]);
  const fy = labF(y / WHITE[1]);
  const fz = labF(z / WHITE[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToRgb([L, a, b]) {
  const fy = (L + 16) / 116;
  const x = labFInv(fy + a / 500) * WHITE[0];
  const y = labFInv(fy) * WHITE[1];
  const z = labFInv(fy - b / 200) * WHITE[2];
  const lr = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const lg = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const lb = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [fromLinear(lr), fromLinear(lg), fromLinear(lb)];
}

/** Perkiraan CMYK (0–100) → sRGB. Hanya perkiraan: konversi sebenarnya bergantung pada profil ICC. */
export function cmykToRgb([c, m, y, k]) {
  const f = (v) => 255 * (1 - v / 100) * (1 - k / 100);
  return [f(c), f(m), f(y)];
}

const rad = (deg) => (deg * Math.PI) / 180;
const hueDeg = (b, a) => {
  if (a === 0 && b === 0) return 0;
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  return h < 0 ? h + 360 : h;
};

/** Selisih warna CIEDE2000 (Sharma, Wu, Dalal 2005). */
export function deltaE2000([L1, a1, b1], [L2, a2, b2]) {
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar7 = ((C1 + C2) / 2) ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = hueDeg(b1, a1p);
  const h2p = hueDeg(b2, a2p);

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));

  const Lbp = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp;
  if (C1p * C2p === 0) hbp = h1p + h2p;
  else if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
  else if (h1p + h2p < 360) hbp = (h1p + h2p + 360) / 2;
  else hbp = (h1p + h2p - 360) / 2;

  const T =
    1 - 0.17 * Math.cos(rad(hbp - 30)) + 0.24 * Math.cos(rad(2 * hbp)) + 0.32 * Math.cos(rad(3 * hbp + 6)) - 0.2 * Math.cos(rad(4 * hbp - 63));
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(rad(2 * dTheta)) * Rc;

  const l = dLp / Sl;
  const c = dCp / Sc;
  const h = dHp / Sh;
  return Math.sqrt(l * l + c * c + h * h + Rt * c * h);
}

export const deltaEHex = (hexA, hexB) => deltaE2000(rgbToLab(hexToRgb(hexA)), rgbToLab(hexToRgb(hexB)));

/**
 * Palet dominan dengan median-cut atas histogram 5-bit per kanal.
 *
 * @param {Buffer | Uint8Array} data piksel mentah berselang-seling (RGB atau RGBA)
 * @param {{ channels?: 3 | 4, k?: number, maxSamples?: number }} [options]
 * @returns {Array<{ hex: string, rgb: [number, number, number], share: number }>} urut menurun menurut share
 */
export function extractPalette(data, { channels = 3, k = 6, maxSamples = 60000 } = {}) {
  const total = Math.floor(data.length / channels);
  const stride = Math.max(1, Math.floor(total / maxSamples));
  const bins = new Map();
  let counted = 0;

  for (let i = 0; i < total; i += stride) {
    const o = i * channels;
    if (channels === 4 && data[o + 3] < 16) continue;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let bin = bins.get(key);
    if (!bin) {
      bin = { r: 0, g: 0, b: 0, count: 0 };
      bins.set(key, bin);
    }
    bin.r += r;
    bin.g += g;
    bin.b += b;
    bin.count += 1;
    counted += 1;
  }
  if (counted === 0) return [];

  const channelValue = (bin, ch) => (ch === 0 ? bin.r : ch === 1 ? bin.g : bin.b) / bin.count;
  const boxes = [[...bins.values()]];

  while (boxes.length < k) {
    // kotak berpenduduk terbanyak yang masih dapat dibelah
    let pick = -1;
    let best = 0;
    boxes.forEach((box, index) => {
      if (box.length < 2) return;
      const population = box.reduce((sum, bin) => sum + bin.count, 0);
      if (population > best) {
        best = population;
        pick = index;
      }
    });
    if (pick < 0) break;

    const box = boxes[pick];
    let splitChannel = 0;
    let widest = -1;
    for (let ch = 0; ch < 3; ch++) {
      const values = box.map((bin) => channelValue(bin, ch));
      const range = Math.max(...values) - Math.min(...values);
      if (range > widest) {
        widest = range;
        splitChannel = ch;
      }
    }
    box.sort((a, b) => channelValue(a, splitChannel) - channelValue(b, splitChannel));
    const half = box.reduce((sum, bin) => sum + bin.count, 0) / 2;
    let running = 0;
    let cut = 1;
    for (let i = 0; i < box.length - 1; i++) {
      running += box[i].count;
      cut = i + 1;
      if (running >= half) break;
    }
    boxes.splice(pick, 1, box.slice(0, cut), box.slice(cut));
  }

  return boxes
    .map((box) => {
      const population = box.reduce((sum, bin) => sum + bin.count, 0);
      const rgb = [
        box.reduce((sum, bin) => sum + bin.r, 0) / population,
        box.reduce((sum, bin) => sum + bin.g, 0) / population,
        box.reduce((sum, bin) => sum + bin.b, 0) / population,
      ].map(Math.round);
      return { hex: rgbToHex(rgb), rgb, share: population / counted };
    })
    .sort((a, b) => b.share - a.share);
}
