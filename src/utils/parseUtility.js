const MODEL_NAME_RE = /^[a-z0-9][a-z0-9._:/-]{0,99}$/i;

/**
 * Apakah teks ini nama model yang valid secara sintaks?
 *
 * @param {string} name
 */
export function isValidModelName(name) {
  return typeof name === 'string' && MODEL_NAME_RE.test(name.trim());
}

/**
 * Mengenali perintah utilitas pada pesan mention: help, reset, status, model [nama].
 *
 * Perintah `model <nama>` hanya dikenali jika nama tersebut ada di katalog ATAU
 * memuat angka (mis. "gemini-3.6-flash"), supaya kalimat biasa seperti
 * "model kolase apa yang cocok?" tidak salah ditafsirkan sebagai pergantian model.
 *
 * @param {string} args Teks setelah mention
 * @param {{ knownModels?: string[] }} [options]
 * @returns {{ type: 'help' | 'reset' | 'status' | 'model', model?: string } | null}
 */
export function parseUtilityCommand(args, { knownModels = [] } = {}) {
  const text = String(args || '').trim().replace(/^\//, '');
  if (!text) return null;

  const tokens = text.split(/\s+/);
  const head = tokens[0].toLowerCase();

  if (tokens.length === 1) {
    if (head === 'help' || head === 'bantuan') return { type: 'help' };
    if (head === 'reset') return { type: 'reset' };
    if (head === 'status') return { type: 'status' };
    if (head === 'model') return { type: 'model' };
    return null;
  }

  if (head === 'model' && tokens.length === 2) {
    const candidate = tokens[1].replace(/^\//, '');
    const known = knownModels.some((m) => m.toLowerCase() === candidate.toLowerCase());
    const prefixedTarget = /^(?:mode|antigravity):/i.test(candidate);
    if (MODEL_NAME_RE.test(candidate) && (known || prefixedTarget || /\d/.test(candidate))) {
      return { type: 'model', model: candidate };
    }
  }

  return null;
}
