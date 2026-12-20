import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../../utils/logger.js';
import { hammingDistance, readDHash } from '../imageTools.js';

/**
 * Registri aset resmi (logo dan elemen visual berlisensi).
 *  - SHA-256  → memastikan sebuah berkas IDENTIK dengan aset resmi
 *  - dHash    → mengenali berkas yang MIRIP (ukuran/kompresi berbeda) namun tidak identik
 */

const SIMILAR_MAX_DISTANCE = 10; // dari 64 bit

export const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

export function normalizeAssetName(name) {
  return path
    .basename(String(name ?? '').replace(/\\/g, '/'))
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const registries = new WeakMap();

/**
 * Membangun (dan menyimpan sementara) registri dari berkas aset pada pedoman brand.
 * @returns {Promise<Array<{ name: string, file: string | null, nameKeys: Set<string>, sha256: string | null, dhash: string | null, buffer?: Buffer }>>}
 */
export async function loadAssetRegistry(guideline) {
  if (!guideline) return [];
  if (registries.has(guideline)) return registries.get(guideline);

  const entries = [];
  for (const asset of guideline.assets) {
    const nameKeys = new Set([normalizeAssetName(asset.name), ...asset.aliases.map(normalizeAssetName)].filter(Boolean));
    if (asset.file) nameKeys.add(normalizeAssetName(asset.file));
    const entry = { name: asset.name, file: asset.file, nameKeys, sha256: null, dhash: null };
    if (asset.file) {
      try {
        const buffer = await fs.readFile(asset.file);
        entry.sha256 = sha256(buffer);
        entry.dhash = await readDHash(buffer);
      } catch (err) {
        logger.warn('Berkas aset resmi tidak terbaca', { asset: asset.name, file: asset.file, error: err.message });
      }
    }
    entries.push(entry);
  }
  registries.set(guideline, entries);
  return entries;
}

/** @returns {Promise<{ sha256: string, dhash: string | null }>} */
export async function fingerprintBuffer(buffer) {
  return { sha256: sha256(buffer), dhash: await readDHash(buffer) };
}

/**
 * Mencocokkan sidik jari sebuah gambar dengan registri.
 * @returns {{ entry: any, relation: 'identik' | 'mirip', distance: number } | null}
 */
export function matchFingerprint(fingerprint, registry) {
  for (const entry of registry) {
    if (entry.sha256 && entry.sha256 === fingerprint.sha256) return { entry, relation: 'identik', distance: 0 };
  }
  let best = null;
  if (fingerprint.dhash) {
    for (const entry of registry) {
      if (!entry.dhash) continue;
      const distance = hammingDistance(fingerprint.dhash, entry.dhash);
      if (distance <= SIMILAR_MAX_DISTANCE && (!best || distance < best.distance)) best = { entry, relation: 'mirip', distance };
    }
  }
  return best;
}

/** Mencocokkan nama berkas tertaut/tertanam dengan nama atau alias aset terdaftar. */
export function matchAssetName(fileName, registry) {
  const key = normalizeAssetName(fileName);
  if (!key) return null;
  return registry.find((entry) => entry.nameKeys.has(key)) ?? null;
}
