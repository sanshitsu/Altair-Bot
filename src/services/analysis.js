import fs from 'node:fs/promises';
import { config as defaultConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import { fingerprintBuffer, loadAssetRegistry } from './brand/assets.js';
import { extractPalette } from './brand/color.js';
import { describeGuidelineForPrompt, getBrandGuideline } from './brand/guideline.js';
import { formatBrandBlock, validateBrand } from './brand/validate.js';
import { readRawPixels, shrinkToFit } from './imageTools.js';
import { collectMedia, formatVideoLine } from './media.js';

/**
 * Orkestrator analisis lampiran untuk jalur mention: unduh media, validasi brand,
 * lalu rakit blok teks/gambar untuk LLM.
 *
 * Setiap sub-fitur bersifat "best effort": kegagalan satu modul dicatat dan dilewati, tidak pernah
 * menggagalkan permintaan secara keseluruhan.
 */

const EXTRA_IMAGE_RESERVE = 3 * 1024 * 1024;
const MAX_REFERENCE_LOGOS = 3;

const toBuffer = (image) => Buffer.from(image.base64, 'base64');

/** Aman dijalankan: mengembalikan fallback bila gagal, dan mencatat penyebabnya. */
async function attempt(label, fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`${label} gagal; dilewati`, { error: err.message });
    return fallback;
  }
}

/** Validasi brand untuk seluruh media yang tersedia. */
async function runBrandValidation({ guideline, images }) {
  const palettes = [];
  const fingerprints = [];
  const needsFingerprints = guideline.assets.some((asset) => asset.file);

  const candidates = images.slice(0, 4);
  for (let offset = 0; offset < candidates.length; offset += 2) {
    const batch = await Promise.all(candidates.slice(offset, offset + 2).map(async (image) => {
      const buffer = toBuffer(image);
      const [pixels, fingerprint] = await Promise.all([
        guideline.colors.length > 0 ? readRawPixels(buffer, { maxDim: 160 }) : null,
        needsFingerprints ? fingerprintBuffer(buffer) : null,
      ]);
      return { image, pixels, fingerprint };
    }));

    for (const { image, pixels, fingerprint } of batch) {
      if (pixels) palettes.push({ source: image.filename, palette: extractPalette(pixels.data, { channels: pixels.channels, k: 7 }) });
      if (fingerprint) fingerprints.push({ fileName: image.filename, fingerprint });
    }
  }

  const registry = await loadAssetRegistry(guideline);
  return validateBrand({ guideline, palettes, fingerprints, registry });
}

/** Logo resmi sebagai gambar REFERENSI pembanding (diperkecil). */
async function loadReferenceLogos(guideline) {
  const assets = guideline.assets.filter((a) => a.file).slice(0, MAX_REFERENCE_LOGOS);
  const references = await Promise.all(assets.map(async (asset) => {
    const source = await fs.readFile(asset.file).catch(() => null);
    if (!source) return null;
    const small = await shrinkToFit(source, { maxBytes: 150 * 1024, steps: [[512, 85], [384, 75], [256, 70]] });
    if (!small) return null;
    return { name: asset.name, image: { mediaType: small.mediaType, base64: small.buffer.toString('base64'), filename: `REFERENSI ${asset.name}` } };
  }));
  return references.filter(Boolean);
}

/**
 * @param {{
 *   attachments: any[],
 *   fetchImpl?: typeof fetch,
 *   config?: any,
 *   deps?: any,
 * }} input
 */
export async function analyzeAttachments({ attachments, fetchImpl, config = defaultConfig, deps = {} }) {
  if (!attachments?.length) {
    return {
      images: [],
      imageRefs: [],
      fileParts: [],
      metadataBlock: '',
      blocks: [],
      warnings: [],
      unsupportedFiles: [],
      counts: { images: 0, videos: 0 },
      hasMaterial: false,
      cleanup: async () => {},
    };
  }

  const startedAt = Date.now();
  const media = await collectMedia(attachments, {
    fetchImpl,
    config,
    imageOptions: { inlineBudgetBytes: Math.max(1024 * 1024, config.llmInlineBytes - EXTRA_IMAGE_RESERVE) },
    deps,
  });

  const warnings = [...media.errors];
  const blocks = [];
  const extraImages = [];
  const guideline = media.images.length > 0
    ? await attempt('Memuat pedoman brand', async () => (deps.getGuideline ?? getBrandGuideline)(), null)
    : null;

  // ---------- Validasi brand ----------
  if (guideline && media.images.length > 0) {
    blocks.push(describeGuidelineForPrompt(guideline));

    const hasAssetFiles = guideline.assets.some((asset) => asset.file);
    const hasVisualChecks = guideline.colors.length > 0 || hasAssetFiles;
    if (hasVisualChecks) {
      const [result, references] = await Promise.all([
        attempt('Validasi brand', () => runBrandValidation({ guideline, images: media.images }), null),
        config.brandAttachReferences && hasAssetFiles
          ? attempt('Memuat logo referensi', () => loadReferenceLogos(guideline), [])
          : Promise.resolve([]),
      ]);
      const brandBlock = result ? formatBrandBlock(guideline, result) : null;
      if (brandBlock) blocks.push(brandBlock);

      for (const ref of references) extraImages.push({ image: ref.image, line: `REFERENSI logo resmi "${ref.name}" (aset resmi pembanding, bukan bagian dari karya yang diperiksa)` });
    }
  }

  // ---------- Susun gambar dan metadata ----------
  const images = [...media.images, ...media.videos.inlineMedia, ...extraImages.map((e) => e.image)];
  const metadataLines = [];
  if (media.imageMetadataBlock) metadataLines.push(...media.imageMetadataBlock.split('\n').slice(1));
  let index = media.images.length;
  for (const meta of media.videos.metadata) {
    index += 1;
    metadataLines.push(formatVideoLine(meta, index));
  }
  index = media.images.length + media.videos.inlineMedia.length;
  for (const extra of extraImages) {
    index += 1;
    metadataLines.push(`${index}. ${extra.line}`);
  }
  const metadataBlock = metadataLines.length > 0 ? `[METADATA LAMPIRAN]\n${metadataLines.join('\n')}` : '';

  const hasMaterial = media.images.length > 0 || media.videos.metadata.length > 0;

  if (attachments?.length) {
    logger.info('Analisis lampiran selesai', {
      durationMs: Date.now() - startedAt,
      imageCount: media.images.length,
      videoCount: media.videos.metadata.length,
      brandValidation: Boolean(guideline && media.images.length > 0),
    });
  }

  return {
    images,
    imageRefs: media.imageRefs,
    fileParts: media.videos.fileParts,
    metadataBlock,
    blocks,
    warnings,
    unsupportedFiles: media.unsupportedFiles,
    counts: { images: media.images.length, videos: media.videos.metadata.length },
    hasMaterial,
    cleanup: media.cleanup,
  };
}
