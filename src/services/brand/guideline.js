import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../config.js';
import { resolveFromRoot } from '../../paths.js';
import { logger } from '../../utils/logger.js';
import { hexToRgb, rgbToHex } from './color.js';
import { normalizeFontName } from './fonts.js';

/**
 * Pedoman brand tim (database warna, font berlisensi, dan aset resmi), dimuat dari JSON.
 * Berkas dibaca ulang otomatis bila berubah, sehingga tim dapat menyuntingnya tanpa memulai ulang bot.
 * Bila berkas tidak ada, validasi brand dinonaktifkan secara senyap (bukan galat).
 */

const DEFAULT_TOLERANCE = 6;

/**
 * @param {any} raw isi JSON mentah
 * @param {{ baseDir: string }} options
 */
export function normalizeGuideline(raw, { baseDir }) {
  const warnings = [];
  const colors = [];
  for (const [i, item] of (Array.isArray(raw?.colors) ? raw.colors : []).entries()) {
    const rgb = hexToRgb(item?.hex);
    if (!item?.name || !rgb) {
      warnings.push(`colors[${i}] dilewati: butuh "name" dan "hex" yang valid.`);
      continue;
    }
    const cmyk = Array.isArray(item.cmyk) && item.cmyk.length === 4 && item.cmyk.every((v) => Number.isFinite(v)) ? item.cmyk : null;
    colors.push({ name: String(item.name), hex: rgbToHex(rgb), role: item.role ? String(item.role) : null, cmyk });
  }

  const fonts = [];
  for (const [i, item] of (Array.isArray(raw?.fonts) ? raw.fonts : []).entries()) {
    if (!item?.family) {
      warnings.push(`fonts[${i}] dilewati: butuh "family".`);
      continue;
    }
    fonts.push({ family: String(item.family), license: item.license ? String(item.license) : null, use: item.use ? String(item.use) : null, key: normalizeFontName(item.family) });
  }

  const forbiddenFonts = (Array.isArray(raw?.forbiddenFonts) ? raw.forbiddenFonts : [])
    .filter((f) => typeof f === 'string' && f.trim())
    .map((family) => ({ family, key: normalizeFontName(family) }));

  const assets = [];
  for (const [i, item] of (Array.isArray(raw?.assets) ? raw.assets : []).entries()) {
    if (!item?.name) {
      warnings.push(`assets[${i}] dilewati: butuh "name".`);
      continue;
    }
    assets.push({
      name: String(item.name),
      file: item.file ? path.resolve(baseDir, String(item.file)) : null,
      aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
    });
  }

  const tolerance = Number.isFinite(raw?.tolerance) ? Math.max(1, Math.min(20, raw.tolerance)) : DEFAULT_TOLERANCE;
  return {
    brand: raw?.brand ? String(raw.brand) : 'Brand',
    tolerance,
    ignoreNeutrals: raw?.ignoreNeutrals !== false,
    colors,
    fonts,
    forbiddenFonts,
    assets,
    warnings,
  };
}

export const isEmptyGuideline = (g) => !g || (g.colors.length === 0 && g.fonts.length === 0 && g.forbiddenFonts.length === 0 && g.assets.length === 0);

const cache = { file: null, mtimeMs: -1, value: null, warnedMissing: false };

/** @returns {ReturnType<typeof normalizeGuideline> | null} */
export async function getBrandGuideline(configuredPath = config.brandGuidelinePath) {
  if (!configuredPath) return null;
  const file = resolveFromRoot(configuredPath);

  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    if (!cache.warnedMissing) {
      logger.info('Pedoman brand belum dikonfigurasi (validasi brand nonaktif)', { path: file });
      cache.warnedMissing = true;
    }
    cache.file = file;
    cache.mtimeMs = -1;
    cache.value = null;
    return null;
  }

  if (cache.file === file && cache.mtimeMs === stat.mtimeMs) return cache.value;

  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf-8'));
    const value = normalizeGuideline(raw, { baseDir: path.dirname(file) });
    for (const warning of value.warnings) logger.warn(`Pedoman brand: ${warning}`);
    logger.info('Pedoman brand dimuat', { brand: value.brand, colors: value.colors.length, fonts: value.fonts.length, assets: value.assets.length });
    cache.file = file;
    cache.mtimeMs = stat.mtimeMs;
    cache.value = isEmptyGuideline(value) ? null : value;
  } catch (err) {
    logger.error('Pedoman brand tidak dapat dibaca; validasi brand dinonaktifkan', { path: file, error: err.message });
    cache.file = file;
    cache.mtimeMs = stat.mtimeMs;
    cache.value = null;
  }
  return cache.value;
}

/** Ringkasan pedoman untuk disisipkan ke prompt. */
export function describeGuidelineForPrompt(guideline, { maxChars = 1400 } = {}) {
  const lines = [`[PEDOMAN BRAND: ${guideline.brand}]`];
  if (guideline.colors.length) lines.push(`Warna resmi: ${guideline.colors.map((c) => `${c.name} ${c.hex}${c.role ? ` (${c.role})` : ''}`).join('; ')}`);
  if (guideline.fonts.length) lines.push(`Font berlisensi: ${guideline.fonts.map((f) => `${f.family}${f.use ? ` (${f.use})` : ''}`).join('; ')}`);
  if (guideline.forbiddenFonts.length) lines.push(`Font terlarang: ${guideline.forbiddenFonts.map((f) => f.family).join('; ')}`);
  if (guideline.assets.length) lines.push(`Aset resmi terdaftar: ${guideline.assets.map((a) => a.name).join('; ')}`);
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
