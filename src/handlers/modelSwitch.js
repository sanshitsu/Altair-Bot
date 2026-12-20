import { config } from '../config.js';
import { UserFacingError } from '../errors.js';
import {
  ANTIGRAVITY_MODES,
  checkAntigravityHealth,
  setActiveAntigravityModel,
  setAntigravityMode,
  verifyAntigravityModel,
} from '../services/antigravityBridge.js';
import { setActiveModel, verifyModel } from '../services/llm.js';
import { describeError } from '../ui/messages.js';
import { isValidModelName } from '../utils/parseUtility.js';
import { logger } from '../utils/logger.js';

const MODE_LABELS = Object.freeze({
  direct: 'obrolan utama langsung via akun Gemini Pro AI (`agy`)',
  auto: 'Gemini Pro AI aktif otomatis sebagai pendamping analitis',
  always: 'Gemini Pro AI mendampingi seluruh obrolan non-sapaan',
  tool: 'Gemini Pro AI hanya dipanggil lewat tool konsultasi',
});

/**
 * Mengganti model AI aktif (LLM API, model Antigravity/Gemini Pro AI, atau mode Antigravity)
 * dengan aman: nama divalidasi dan diuji sebelum benar-benar diaktifkan.
 * Pemanggil wajib memeriksa izin admin lebih dulu.
 *
 * Format yang didukung:
 * - `<nama-model-api>` (mis. `gemini-3.5-flash-lite`, `gemini-3.6-flash`)
 * - `antigravity:default` atau `antigravity:<nama-model>` (model akun Gemini Pro AI)
 * - `mode:direct` | `mode:auto` | `mode:always` | `mode:tool` (mode integrasi Gemini Pro AI)
 *
 * @param {string} modelName
 * @param {{
 *   verify?: typeof verifyModel,
 *   activate?: typeof setActiveModel,
 *   verifyAntigravity?: typeof verifyAntigravityModel,
 *   activateAntigravity?: typeof setActiveAntigravityModel,
 *   activateAntigravityMode?: typeof setAntigravityMode,
 *   checkAntigravity?: typeof checkAntigravityHealth,
 * }} [deps]
 * @returns {Promise<{ ok: boolean, text: string, target?: 'api' | 'antigravity-model' | 'antigravity-mode' }>}
 */
export async function switchModel(
  modelName,
  {
    verify = verifyModel,
    activate = setActiveModel,
    verifyAntigravity = verifyAntigravityModel,
    activateAntigravity = setActiveAntigravityModel,
    activateAntigravityMode = setAntigravityMode,
    checkAntigravity = checkAntigravityHealth,
  } = {}
) {
  const name = String(modelName || '').trim();

  if (!isValidModelName(name)) {
    return {
      ok: false,
      text: 'Nama model tidak valid. Gunakan huruf, angka, titik, titik dua, garis miring, atau tanda hubung.',
    };
  }

  // 1. Pergantian mode obrolan Antigravity (mode:direct | mode:auto | mode:always | mode:tool)
  if (/^mode:/i.test(name)) {
    const requestedMode = name.slice('mode:'.length).trim().toLowerCase();
    if (!ANTIGRAVITY_MODES.includes(requestedMode)) {
      return {
        ok: false,
        text: `Mode \`${requestedMode || '(kosong)'}\` tidak dikenal. Pilihan yang valid: ${ANTIGRAVITY_MODES.map((m) => `\`mode:${m}\``).join(', ')}.`,
      };
    }
    if (!config.antigravityEnabled) {
      return {
        ok: false,
        text: 'Integrasi akun Gemini Pro AI (Antigravity) sedang nonaktif (`ANTIGRAVITY_ENABLED=false`).',
      };
    }
    if (requestedMode === 'direct') {
      const health = await checkAntigravity({ force: true });
      if (!health?.available) {
        return {
          ok: false,
          text: `Mode \`direct\` tidak dapat diaktifkan karena CLI Google Antigravity (\`${config.antigravityExecutable}\`) tidak terdeteksi.`,
        };
      }
    }
    const activeMode = activateAntigravityMode(requestedMode);
    logger.info('Mode Antigravity diganti oleh administrator', { mode: activeMode });
    return {
      ok: true,
      target: 'antigravity-mode',
      text: `Mode Gemini Pro AI (Antigravity) saya ubah menjadi \`${activeMode}\` (${MODE_LABELS[activeMode]}). Berlaku hingga sesi dimulai ulang.`,
    };
  }

  // 2. Pergantian model pada akun Gemini Pro AI (antigravity:default | antigravity:<model>)
  if (/^antigravity:/i.test(name)) {
    const requestedModel = name.slice('antigravity:'.length).trim();
    if (!config.antigravityEnabled) {
      return {
        ok: false,
        text: 'Integrasi akun Gemini Pro AI (Antigravity) sedang nonaktif (`ANTIGRAVITY_ENABLED=false`).',
      };
    }
    if (!requestedModel || !isValidModelName(requestedModel)) {
      return {
        ok: false,
        text: 'Nama model Antigravity tidak valid. Gunakan `antigravity:default` atau `antigravity:<id-model>`.',
      };
    }

    const check = await verifyAntigravity(requestedModel);
    if (!check.ok) {
      logger.warn('Pergantian model Antigravity dibatalkan: model gagal diuji', {
        model: requestedModel,
        error: check.error?.message,
      });
      const currentLabel = config.antigravityModel || 'bawaan akun';
      return {
        ok: false,
        text: `Model Gemini Pro AI \`${requestedModel}\` gagal pengujian dan tidak saya aktifkan. Tetap menggunakan \`${currentLabel}\`.\n${describeError(check.error)}`,
      };
    }

    const activeAgyModel = activateAntigravity(requestedModel);
    logger.info('Model Antigravity diganti oleh administrator', { model: activeAgyModel || 'default' });
    return {
      ok: true,
      target: 'antigravity-model',
      text: activeAgyModel
        ? `Model Gemini Pro AI (Antigravity) saya ubah menjadi \`${activeAgyModel}\`. Berlaku hingga sesi dimulai ulang.`
        : 'Model Gemini Pro AI (Antigravity) saya kembalikan ke bawaan akun (`default`). Berlaku hingga sesi dimulai ulang.',
    };
  }

  // 3. Pergantian model LLM API (Gemini API / Groq / OpenRouter / OpenAI)
  const check = await verify(name);
  if (!check.ok) {
    logger.warn('Pergantian model dibatalkan: model gagal diuji', { model: name, kind: check.error?.kind });
    return {
      ok: false,
      text: `Model \`${name}\` gagal pengujian dan tidak saya aktifkan. Saya tetap menggunakan \`${config.llmModel}\`.\n${describeError(check.error)}`,
    };
  }

  try {
    const active = activate(name);
    logger.info('Model aktif diganti oleh administrator', { model: active });
    return {
      ok: true,
      target: 'api',
      text: `Model aktif saya ubah menjadi \`${active}\`. Berlaku hingga sesi dimulai ulang.`,
    };
  } catch (err) {
    if (err instanceof UserFacingError) return { ok: false, text: err.message };
    throw err;
  }
}
