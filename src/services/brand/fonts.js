/**
 * Pencocokan font. Nama font pada berkas desain beragam bentuknya: "Montserrat-Bold" (PostScript),
 * "ArialMT", "ABCDEF+Lato" (subset PDF), atau "Montserrat" (family). Semuanya disederhanakan ke
 * kunci yang sama sebelum dibandingkan dengan daftar font berlisensi tim.
 */

const STYLE_WORDS = /(regular|bold|italic|oblique|light|medium|semibold|demibold|extrabold|extralight|black|thin|heavy|condensed|narrow|book|normal)+$/;

export function normalizeFontName(name) {
  let n = String(name ?? '').toLowerCase().trim();
  n = n.replace(/^[a-z]{6}\+/, ''); // awalan subset PDF
  n = n.split(/[-,]/)[0]; // buang gaya setelah tanda hubung/koma
  n = n.replace(/[^a-z0-9]/g, '');
  n = n.replace(/(psmt|mt|ps)$/, '');
  n = n.replace(STYLE_WORDS, '');
  return n;
}

/**
 * @param {string[]} detected nama font mentah dari berkas
 * @param {{ fonts: Array<{family: string, key: string}>, forbiddenFonts: Array<{family: string, key: string}> }} guideline
 */
export function checkFonts(detected, guideline) {
  const seen = new Map();
  for (const name of detected) {
    const key = normalizeFontName(name);
    if (key && !seen.has(key)) seen.set(key, name);
  }

  const licensed = [];
  const forbidden = [];
  const unlisted = [];
  for (const [key, name] of seen) {
    const allowed = guideline.fonts.find((f) => f.key === key);
    const banned = guideline.forbiddenFonts.find((f) => f.key === key);
    if (banned) forbidden.push({ name, matched: banned.family });
    else if (allowed) licensed.push({ name, matched: allowed.family, license: allowed.license });
    else unlisted.push({ name });
  }
  return { licensed, forbidden, unlisted };
}
