import { deltaE2000, hexToRgb, labToRgb, rgbToHex, rgbToLab } from './color.js';
import { checkFonts } from './fonts.js';
import { matchAssetName, matchFingerprint } from './assets.js';

/**
 * Validasi brand otomatis: warna (CIEDE2000), font berlisensi, dan aset resmi.
 *
 * Prinsip penilaian warna: yang berbahaya bukan warna yang jauh berbeda (biasanya foto atau ilustrasi
 * bebas), melainkan warna yang MENDEKATI warna brand namun bukan persis (salah ketik Hex, "kira-kira"
 * biru). Karena itu:
 *   ΔE ≤ toleransi          → cocok ✅
 *   toleransi < ΔE ≤ 3×tol. → hampir sama tetapi salah ❌
 *   lebih jauh              → dianggap warna lain (tidak dinilai)
 */

const SIGNIFICANT_SHARE = 0.02;
const icon = { ok: '✅', warn: '⚠️', error: '❌' };

const isNeutral = (lab) => Math.hypot(lab[1], lab[2]) < 8 && (lab[0] > 92 || lab[0] < 12);

function nearestBrandColor(lab, colors) {
  let best = null;
  for (const color of colors) {
    const distance = deltaE2000(lab, rgbToLab(hexToRgb(color.hex)));
    if (!best || distance < best.distance) best = { color, distance };
  }
  return best;
}

/** Klasifikasi satu warna terhadap palet resmi. */
export function classifyColor(rgb, guideline) {
  const lab = rgbToLab(rgb);
  if (guideline.ignoreNeutrals && isNeutral(lab)) return { kind: 'neutral' };
  const nearest = nearestBrandColor(lab, guideline.colors);
  if (!nearest) return { kind: 'other' };
  const { color, distance } = nearest;
  if (distance <= guideline.tolerance) return { kind: 'match', color, distance };
  if (distance <= guideline.tolerance * 3) return { kind: 'near', color, distance };
  return { kind: 'other', color, distance };
}

const fmt = (n) => n.toFixed(1);
const pct = (share) => `${Math.round(share * 100)}%`;

/** Temuan warna dari palet dominan sebuah gambar. */
function paletteFindings(source, palette, guideline) {
  const findings = [];
  const matched = new Map();
  const near = [];
  let considered = 0;

  for (const entry of palette.filter((p) => p.share >= SIGNIFICANT_SHARE)) {
    const result = classifyColor(entry.rgb, guideline);
    if (result.kind === 'neutral') continue;
    considered += 1;
    if (result.kind === 'match') matched.set(result.color.name, { ...result, entry });
    else if (result.kind === 'near') near.push({ ...result, entry });
  }

  for (const item of near.slice(0, 3)) {
    findings.push({
      status: 'error',
      area: 'brand-warna',
      text: `${source}: warna \`${item.entry.hex}\` (${pct(item.entry.share)}) mendekati ${item.color.name} \`${item.color.hex}\` (ΔE ${fmt(item.distance)}) tetapi bukan warna resmi. Gunakan \`${item.color.hex}\` persis.`,
    });
  }
  if (matched.size > 0) {
    const list = [...matched.values()].map((m) => `${m.color.name} \`${m.color.hex}\` ≈ \`${m.entry.hex}\` (ΔE ${fmt(m.distance)}, ${pct(m.entry.share)})`).join('; ');
    findings.push({ status: 'ok', area: 'brand-warna', text: `${source}: warna brand terdeteksi — ${list}.` });
  } else if (near.length === 0 && considered > 0) {
    const dominant = palette.slice(0, 3).map((p) => `\`${p.hex}\` (${pct(p.share)})`).join(', ');
    findings.push({
      status: 'warn',
      area: 'brand-warna',
      text: `${source}: tidak ada warna dominan yang cocok dengan palet resmi (dominan: ${dominant}). Abaikan bila ini foto atau ilustrasi bebas; periksa bila ini elemen brand.`,
    });
  }
  return findings;
}

/** Temuan warna dari daftar warna eksak (swatch AI, isian solid Figma). */
function exactColorFindings(source, colors, guideline) {
  const findings = [];
  const matched = new Set();
  const nearList = [];
  for (const item of colors) {
    let rgb = null;
    if (item.hex) rgb = hexToRgb(item.hex);
    else if (item.mode === 'RGB' && [item.red, item.green, item.blue].every(Number.isFinite)) rgb = [item.red, item.green, item.blue];
    else if (item.mode === 'LAB' && [item.L, item.A, item.B].every(Number.isFinite)) rgb = labToRgb([item.L, item.A, item.B]);
    else if (item.mode === 'CMYK' && [item.cyan, item.magenta, item.yellow, item.black].every(Number.isFinite)) {
      // Bandingkan langsung dengan nilai CMYK resmi bila tersedia; tanpa itu, konversi ke RGB terlalu kasar.
      const official = guideline.colors.find((c) => c.cmyk);
      if (!official) continue;
      const vector = [item.cyan, item.magenta, item.yellow, item.black];
      let best = null;
      for (const color of guideline.colors.filter((c) => c.cmyk)) {
        const diff = Math.max(...color.cmyk.map((v, i) => Math.abs(v - vector[i])));
        if (!best || diff < best.diff) best = { color, diff };
      }
      const label = item.name ?? 'swatch';
      if (best.diff <= 3) matched.add(`${label} ≈ ${best.color.name}`);
      else if (best.diff <= 12) nearList.push({ label: `${label} CMYK ${vector.join('/')}`, color: best.color, text: `selisih maks ${fmt(best.diff)} poin terhadap CMYK resmi ${best.color.cmyk.join('/')}` });
      continue;
    }
    if (!rgb) continue;
    const label = item.name ?? item.hex ?? rgbToHex(rgb);
    const result = classifyColor(rgb, guideline);
    if (result.kind === 'match') matched.add(`${label} \`${rgbToHex(rgb)}\` ≈ ${result.color.name}`);
    else if (result.kind === 'near') nearList.push({ label: `${label} \`${rgbToHex(rgb)}\``, color: result.color, text: `ΔE ${fmt(result.distance)}` });
  }

  for (const item of nearList.slice(0, 4)) {
    findings.push({ status: 'error', area: 'brand-warna', text: `${source}: ${item.label} mendekati ${item.color.name} \`${item.color.hex}\` (${item.text}) tetapi bukan warna resmi.` });
  }
  if (matched.size > 0) findings.push({ status: 'ok', area: 'brand-warna', text: `${source}: ${matched.size} warna cocok dengan palet resmi (${[...matched].slice(0, 4).join('; ')}).` });
  return findings;
}

/**
 * @param {{
 *   guideline: ReturnType<import('./guideline.js').normalizeGuideline>,
 *   palettes?: Array<{ source: string, palette: Array<{hex: string, rgb: number[], share: number}> }>,
 *   exactColors?: Array<{ source: string, colors: any[] }>,
 *   fonts?: Array<{ source: string, names: string[] }>,
 *   assetNames?: Array<{ source: string, fileName: string }>,
 *   fingerprints?: Array<{ fileName: string, fingerprint: { sha256: string, dhash: string | null } }>,
 *   registry?: any[],
 * }} input
 */
export function validateBrand({ guideline, palettes = [], exactColors = [], fonts = [], assetNames = [], fingerprints = [], registry = [] }) {
  const findings = [];

  if (guideline.colors.length > 0) {
    for (const { source, palette } of palettes) findings.push(...paletteFindings(source, palette, guideline));
    for (const { source, colors } of exactColors) findings.push(...exactColorFindings(source, colors, guideline));
  }

  if (guideline.fonts.length > 0 || guideline.forbiddenFonts.length > 0) {
    for (const { source, names } of fonts) {
      if (names.length === 0) continue;
      const result = checkFonts(names, guideline);
      if (result.forbidden.length > 0) {
        findings.push({ status: 'error', area: 'brand-font', text: `${source}: font terlarang dipakai — ${result.forbidden.map((f) => `\`${f.name}\``).join(', ')}. Ganti dengan font resmi tim.` });
      }
      if (result.unlisted.length > 0) {
        findings.push({ status: 'warn', area: 'brand-font', text: `${source}: font belum terdaftar sebagai font berlisensi tim — ${result.unlisted.map((f) => `\`${f.name}\``).join(', ')}. Verifikasi lisensinya sebelum dipakai secara komersial.` });
      }
      if (result.licensed.length > 0 && result.forbidden.length === 0 && result.unlisted.length === 0) {
        findings.push({ status: 'ok', area: 'brand-font', text: `${source}: seluruh font (${result.licensed.map((f) => `\`${f.name}\``).join(', ')}) terdaftar berlisensi.` });
      }
    }
  }

  if (registry.length > 0) {
    for (const { fileName, fingerprint } of fingerprints) {
      const match = matchFingerprint(fingerprint, registry);
      if (match?.relation === 'identik') {
        findings.push({ status: 'ok', area: 'brand-aset', text: `\`${fileName}\` identik dengan aset resmi "${match.entry.name}".` });
      } else if (match) {
        findings.push({ status: 'warn', area: 'brand-aset', text: `\`${fileName}\` mirip dengan aset resmi "${match.entry.name}" (jarak ${match.distance}/64) tetapi tidak identik; kemungkinan versi atau ukuran berbeda. Gunakan berkas resmi.` });
      }
    }
    for (const { source, fileName } of assetNames) {
      const match = matchAssetName(fileName, registry);
      if (match) findings.push({ status: 'ok', area: 'brand-aset', text: `${source}: aset \`${fileName}\` terdaftar sebagai "${match.name}".` });
      else findings.push({ status: 'warn', area: 'brand-aset', text: `${source}: aset \`${fileName}\` belum terdaftar di database aset resmi. Pastikan sumber dan lisensinya.` });
    }
  }

  return { findings };
}

/** Blok teks untuk LLM. */
export function formatBrandBlock(guideline, result) {
  if (result.findings.length === 0) return null;
  return [`[VALIDASI BRAND: ${guideline.brand}]`, 'Temuan terukur:', ...result.findings.map((f) => `${icon[f.status]} ${f.text}`)].join('\n');
}
