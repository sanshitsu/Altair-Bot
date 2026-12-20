import { config } from '../config.js';
import { ANTIGRAVITY_CONSULT_FUNCTION, consultAntigravity } from '../services/antigravityBridge.js';
import { CODE_FILE_FUNCTION, buildCodeFileAttachment } from '../services/codeFiles.js';
import { GIF_SEND_FUNCTION, executeGifTool } from '../services/gifs.js';
import { IMAGE_GEN_FUNCTION, generateImage } from '../services/imageGeneration.js';
import { IMAGE_SEARCH_FUNCTION, searchAndDownloadImages } from '../services/imageSearch.js';
import { PLANE_TASKS_FUNCTION, executePlaneTasksTool, isPlaneConfigured } from '../services/plane.js';

/**
 * Daftar deklarasi function calling untuk Altair.
 * `cari_gambar` selalu berada di posisi pertama agar urutan tool konsisten.
 */
export function buildAltairTools({
  includeImageSearch = true,
  includeImageGen = true,
  includeAntigravity = config.antigravityEnabled,
  includeGif = true,
  includeCodeFile = true,
  includePlane = isPlaneConfigured(),
} = {}) {
  const tools = [];
  if (includeImageSearch) tools.push(IMAGE_SEARCH_FUNCTION);
  if (includeImageGen) tools.push(IMAGE_GEN_FUNCTION);
  if (includeAntigravity) tools.push(ANTIGRAVITY_CONSULT_FUNCTION);
  if (includeGif) tools.push(GIF_SEND_FUNCTION);
  if (includeCodeFile) tools.push(CODE_FILE_FUNCTION);
  if (includePlane) tools.push(PLANE_TASKS_FUNCTION);
  return tools;
}

/**
 * Membuat handler eksekusi tool terpadu untuk `cari_gambar`, `buat_gambar`,
 * `konsultasi_antigravity`, `kirim_gif`, dan `buat_file_kode`.
 */
export function createAltairToolHandler({
  maxUploadBytes,
  taskKey = null,
  referenceImages = [],
  requesterId = null,
  deps = {},
} = {}) {
  return async function handleToolCall(name, args = {}) {
    if (name === IMAGE_SEARCH_FUNCTION.name) {
      return (deps.searchImages ?? searchAndDownloadImages)(args?.query, args?.jumlah, {
        ...(deps.imageSearch ?? {}),
        maxUploadBytes: deps.imageSearch?.maxUploadBytes ?? maxUploadBytes ?? config.imageSearchMaxUploadBytes,
      });
    }

    if (name === IMAGE_GEN_FUNCTION.name) {
      const prompt = String(args?.prompt ?? args?.konteks_asli ?? '').trim();
      const generated = await (deps.generateImage ?? generateImage)(prompt, {
        ...(deps.imageGeneration ?? {}),
        aspectRatio: args?.rasio ?? null,
        referenceImages,
        refineWithGemini: false,
        maxUploadBytes: deps.imageGeneration?.maxUploadBytes ?? maxUploadBytes ?? config.imageGenMaxUploadBytes,
      });
      return {
        ...generated,
        summary: String(args?.konteks_asli ?? generated.summary ?? '').trim(),
      };
    }

    if (name === ANTIGRAVITY_CONSULT_FUNCTION.name) {
      return (deps.consultAntigravity ?? consultAntigravity)({
        question: args?.pertanyaan ?? args?.question ?? '',
        context: args?.konteks ?? args?.context ?? '',
        focus: args?.fokus ?? args?.focus ?? '',
        taskKey,
        ...(deps.antigravity ?? {}),
      });
    }

    if (name === GIF_SEND_FUNCTION.name) {
      return (deps.executeGifTool ?? executeGifTool)(args, {
        ...(deps.searchTenor ? { searchTenor: deps.searchTenor } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.random ? { random: deps.random } : {}),
      });
    }

    if (name === CODE_FILE_FUNCTION.name) {
      return (deps.createCodeFile ?? buildCodeFileAttachment)(args, {
        maxUploadBytes: deps.codeFile?.maxUploadBytes ?? maxUploadBytes,
      });
    }

    if (name === PLANE_TASKS_FUNCTION.name) {
      return (deps.executePlaneTool ?? executePlaneTasksTool)(args, { ...deps, requesterId });
    }

    throw new Error(`Fungsi tidak dikenal: ${name}`);
  };
}
