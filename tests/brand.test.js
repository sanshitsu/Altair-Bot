// Menguji normalisasi pedoman, pemeriksaan brand, dan pemrosesan aset Altair.
// Dipanggil oleh runner `npm test`; menggunakan utilitas di src/services/brand.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cmykToRgb, deltaE2000, deltaEHex, extractPalette, hexToRgb, labToRgb, rgbToHex, rgbToLab } from '../src/services/brand/color.js';
import { describeGuidelineForPrompt, getBrandGuideline, isEmptyGuideline, normalizeGuideline } from '../src/services/brand/guideline.js';
import { checkFonts, normalizeFontName } from '../src/services/brand/fonts.js';
import { fingerprintBuffer, loadAssetRegistry, matchAssetName, matchFingerprint, normalizeAssetName } from '../src/services/brand/assets.js';
import { classifyColor, formatBrandBlock, validateBrand } from '../src/services/brand/validate.js';
import { loadSharp } from '../src/services/imageTools.js';

const sharp = await loadSharp();
const needSharp = { skip: sharp ? false : 'sharp tidak tersedia' };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'altair-brand-'));

const GUIDE = normalizeGuideline(
  {
    brand: 'Toko Uji',
    tolerance: 6,
    colors: [
      { name: 'Biru Utama', hex: '#1E40AF', role: 'primary', cmyk: [100, 80, 0, 10] },
      { name: 'Kuning Aksen', hex: '#FACC15' },
    ],
    fonts: [{ family: 'Montserrat', license: 'SIL OFL', use: 'judul' }, { family: 'Open Sans' }],
    forbiddenFonts: ['Comic Sans MS'],
    assets: [{ name: 'Logo Utama', file: 'logo.png', aliases: ['brand-mark.png'] }],
  },
  { baseDir: '/tmp/brand-uji' }
);

test('Warna - CIEDE2000 cocok dengan vektor uji Sharma et al. (2005)', () => {
  const pairs = [
    [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
    [[50, 3.1571, -77.2803], [50, 0, -82.7485], 2.8615],
    [[50, 2.8361, -74.02], [50, 0, -82.7485], 3.4412],
    [[50, 2.5, 0], [50, 0, -2.5], 4.3065],
    [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
    [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
  ];
  for (const [a, b, expected] of pairs) assert.ok(Math.abs(deltaE2000(a, b) - expected) < 5e-4, `ΔE ${expected}`);
});

test('Warna - konversi hex/RGB/Lab dan simetri ΔE', () => {
  assert.deepEqual(hexToRgb('#1E40AF'), [30, 64, 175]);
  assert.deepEqual(hexToRgb('fff'), [255, 255, 255]);
  assert.equal(hexToRgb('#12345'), null);
  assert.equal(rgbToHex([30, 64, 175]), '#1E40AF');
  const white = rgbToLab([255, 255, 255]);
  assert.ok(Math.abs(white[0] - 100) < 0.01 && Math.abs(white[1]) < 0.01);
  const red = rgbToLab([255, 0, 0]);
  assert.ok(Math.abs(red[0] - 53.24) < 0.05 && Math.abs(red[1] - 80.09) < 0.05 && Math.abs(red[2] - 67.2) < 0.05);
  assert.deepEqual(labToRgb(rgbToLab([30, 64, 175])).map(Math.round), [30, 64, 175]);
  assert.equal(deltaEHex('#1E40AF', '#1E40AF'), 0);
  assert.ok(Math.abs(deltaEHex('#1E40AF', '#FACC15') - deltaEHex('#FACC15', '#1E40AF')) < 1e-9);
  assert.deepEqual(cmykToRgb([0, 0, 0, 0]), [255, 255, 255]);
});

test('Palet - median-cut mengembalikan warna dominan beserta porsinya; piksel transparan diabaikan', () => {
  const w = 40;
  const rgba = Buffer.alloc(w * w * 4);
  for (let i = 0; i < w * w; i++) {
    const x = i % w;
    const color = x < 28 ? [30, 64, 175] : [250, 204, 21];
    const transparent = i % 10 === 0;
    rgba.set([...color, transparent ? 0 : 255], i * 4);
  }
  const palette = extractPalette(rgba, { channels: 4, k: 4 });
  assert.equal(palette[0].hex, '#1E40AF');
  assert.ok(Math.abs(palette[0].share - 0.7) < 0.03);
  assert.equal(palette[1].hex, '#FACC15');
  assert.equal(extractPalette(Buffer.alloc(0)).length, 0);
});

test('Pedoman - normalisasi membuang entri tak valid dengan peringatan dan menjepit toleransi', () => {
  const g = normalizeGuideline(
    { colors: [{ name: 'Baik', hex: '#abc' }, { name: 'Rusak', hex: 'zzz' }, { hex: '#fff' }], fonts: [{}, { family: 'Lato' }], tolerance: 99, assets: [{ name: 'Logo', file: 'a/logo.png' }, {}] },
    { baseDir: '/data/brand' }
  );
  assert.deepEqual(g.colors.map((c) => c.hex), ['#AABBCC']);
  assert.equal(g.fonts.length, 1);
  assert.equal(g.tolerance, 20);
  assert.equal(g.assets[0].file, path.resolve('/data/brand', 'a/logo.png'));
  assert.equal(g.warnings.length, 4);
  assert.equal(isEmptyGuideline(normalizeGuideline({}, { baseDir: '.' })), true);
});

test('Pedoman - dimuat dari berkas JSON, dibaca ulang saat berubah, dan tidak pernah melempar galat', async () => {
  const dir = tmp();
  const file = path.join(dir, 'g.json');
  assert.equal(await getBrandGuideline(file), null, 'berkas tidak ada → null');

  fs.writeFileSync(file, JSON.stringify({ brand: 'A', colors: [{ name: 'X', hex: '#111111' }] }));
  assert.equal((await getBrandGuideline(file)).brand, 'A');

  fs.writeFileSync(file, JSON.stringify({ brand: 'B', colors: [{ name: 'X', hex: '#111111' }] }));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal((await getBrandGuideline(file)).brand, 'B', 'perubahan berkas terbaca tanpa memulai ulang');

  fs.writeFileSync(file, '{ bukan json');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
  assert.equal(await getBrandGuideline(file), null, 'JSON rusak → null, bot tetap berjalan');
  assert.equal(await getBrandGuideline(''), null);
});

test('Pedoman - ringkasan untuk prompt memuat warna, font, font terlarang, dan aset', () => {
  const text = describeGuidelineForPrompt(GUIDE);
  assert.match(text, /^\[PEDOMAN BRAND: Toko Uji\]/);
  assert.match(text, /Biru Utama #1E40AF \(primary\)/);
  assert.match(text, /Font berlisensi: Montserrat \(judul\); Open Sans/);
  assert.match(text, /Font terlarang: Comic Sans MS/);
  assert.match(text, /Aset resmi terdaftar: Logo Utama/);
});

test('Font - nama PostScript, subset PDF, dan family disederhanakan ke kunci yang sama', () => {
  assert.equal(normalizeFontName('Montserrat-Bold'), 'montserrat');
  assert.equal(normalizeFontName('Montserrat'), 'montserrat');
  assert.equal(normalizeFontName('ArialMT'), 'arial');
  assert.equal(normalizeFontName('Arial-BoldMT'), 'arial');
  assert.equal(normalizeFontName('ABCDEF+Lato-Regular'), 'lato');
  assert.equal(normalizeFontName('TimesNewRomanPSMT'), 'timesnewroman');
  assert.equal(normalizeFontName('Open Sans'), normalizeFontName('OpenSans-Semibold'));
  assert.equal(normalizeFontName('Comic Sans MS'), normalizeFontName('ComicSansMS'));
});

test('Font - dikelompokkan menjadi berlisensi, terlarang, dan belum terdaftar tanpa duplikat', () => {
  const result = checkFonts(['Montserrat-Bold', 'Montserrat-Regular', 'ComicSansMS', 'Papyrus'], GUIDE);
  assert.deepEqual(result.licensed.map((f) => f.matched), ['Montserrat']);
  assert.deepEqual(result.forbidden.map((f) => f.name), ['ComicSansMS']);
  assert.deepEqual(result.unlisted.map((f) => f.name), ['Papyrus']);
});

test('Brand - klasifikasi warna: cocok, hampir sama (salah), lain, dan netral diabaikan', () => {
  assert.equal(classifyColor([30, 64, 175], GUIDE).kind, 'match');
  assert.equal(classifyColor([32, 68, 178], GUIDE).kind, 'match');
  const near = classifyColor(hexToRgb('#2A55C8'), GUIDE);
  assert.equal(near.kind, 'near', `ΔE ${near.distance}`);
  assert.equal(near.color.name, 'Biru Utama');
  assert.equal(classifyColor([220, 38, 38], GUIDE).kind, 'other');
  assert.equal(classifyColor([252, 252, 252], GUIDE).kind, 'neutral');
  assert.equal(classifyColor([10, 10, 10], GUIDE).kind, 'neutral');
});

test('Brand - temuan palet: ❌ untuk warna "hampir sama", ✅ untuk cocok, ⚠️ bila tak ada yang cocok', () => {
  const palettes = [
    { source: 'a.png', palette: [{ hex: '#2A55C8', rgb: hexToRgb('#2A55C8'), share: 0.4 }, { hex: '#FACC15', rgb: [250, 204, 21], share: 0.3 }, { hex: '#FFFFFF', rgb: [255, 255, 255], share: 0.3 }] },
    { source: 'foto.png', palette: [{ hex: '#8B5A2B', rgb: [139, 90, 43], share: 0.6 }] },
  ];
  const { findings } = validateBrand({ guideline: GUIDE, palettes });
  const error = findings.find((f) => f.status === 'error');
  assert.match(error.text, /a\.png: warna `#2A55C8` \(40%\) mendekati Biru Utama `#1E40AF`/);
  assert.match(error.text, /Gunakan `#1E40AF` persis/);
  assert.ok(findings.some((f) => f.status === 'ok' && /Kuning Aksen/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'warn' && /foto\.png: tidak ada warna dominan/.test(f.text)));
});

test('Brand - warna eksak dari swatch AI (RGB dan CMYK resmi) dan isian solid Figma', () => {
  const { findings } = validateBrand({
    guideline: GUIDE,
    exactColors: [
      { source: 'a.ai', colors: [{ name: 'Biru', mode: 'RGB', red: 30, green: 64, blue: 175 }, { name: 'Biru Palsu', mode: 'RGB', red: 42, green: 85, blue: 200 }, { name: 'C', mode: 'CMYK', cyan: 100, magenta: 80, black: 10, yellow: 0 }, { name: 'D', mode: 'CMYK', cyan: 100, magenta: 70, black: 10, yellow: 0 }] },
      { source: 'f.fig', colors: [{ hex: '#1E40AF', name: '#1E40AF' }] },
    ],
  });
  assert.ok(findings.some((f) => f.status === 'error' && /Biru Palsu/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'error' && /D CMYK 100\/70\/0\/10/.test(f.text)), 'CMYK hampir sama dengan CMYK resmi ditandai');
  assert.ok(findings.some((f) => f.status === 'ok' && /a\.ai: .*cocok/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'ok' && /f\.fig/.test(f.text)));
});

test('Brand - font: terlarang ❌, belum terdaftar ⚠️, semuanya berlisensi ✅', () => {
  const run = (names) => validateBrand({ guideline: GUIDE, fonts: [{ source: 'x.psd', names }] }).findings;
  assert.ok(run(['ComicSansMS', 'Montserrat-Bold']).some((f) => f.status === 'error' && /ComicSansMS/.test(f.text)));
  assert.ok(run(['Papyrus']).some((f) => f.status === 'warn' && /Papyrus/.test(f.text)));
  assert.ok(run(['Montserrat-Bold', 'OpenSans-Regular']).some((f) => f.status === 'ok'));
  assert.deepEqual(run([]), []);
});

test('Brand - tanpa data pada pedoman: tidak ada temuan (fitur diam, bukan salah)', () => {
  const empty = normalizeGuideline({ brand: 'Kosong' }, { baseDir: '.' });
  assert.deepEqual(validateBrand({ guideline: empty, palettes: [{ source: 'a', palette: [{ hex: '#000', rgb: [0, 0, 0], share: 1 }] }], fonts: [{ source: 'a', names: ['X'] }] }).findings, []);
  assert.equal(formatBrandBlock(GUIDE, { findings: [] }), null);
  assert.match(formatBrandBlock(GUIDE, { findings: [{ status: 'ok', area: 'x', text: 'baik' }] }), /^\[VALIDASI BRAND: Toko Uji\]\nTemuan terukur:\n✅ baik$/);
});

test('Aset - nama berkas dinormalkan dan dicocokkan dengan nama atau alias resmi', () => {
  assert.equal(normalizeAssetName('D:\\Desain\\Logo-Utama_v2.PNG'), 'logoutamav2');
  assert.equal(normalizeAssetName('/a/b/logo utama.png'), 'logoutama');
  const registry = [{ name: 'Logo Utama', nameKeys: new Set(['logoutama', 'brandmark']) }];
  assert.equal(matchAssetName('LOGO-UTAMA.png', registry).name, 'Logo Utama');
  assert.equal(matchAssetName('brand-mark.svg', registry).name, 'Logo Utama');
  assert.equal(matchAssetName('foto-produk.jpg', registry), null);
});

test('Aset - sidik jari: identik (SHA-256) dan mirip (dHash) terhadap logo resmi', needSharp, async () => {
  const dir = tmp();
  const logo = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#1E40AF' } })
    .composite([{ input: Buffer.from('<svg width="400" height="200"><circle cx="120" cy="100" r="70" fill="#FACC15"/><rect x="230" y="40" width="120" height="120" fill="#fff"/></svg>') }])
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(dir, 'logo.png'), logo);
  const guide = normalizeGuideline({ colors: [], assets: [{ name: 'Logo Utama', file: 'logo.png' }, { name: 'Hilang', file: 'tidak-ada.png' }] }, { baseDir: dir });
  const registry = await loadAssetRegistry(guide);
  assert.equal(registry.length, 2);
  assert.ok(registry[0].sha256 && registry[0].dhash);
  assert.equal(registry[1].sha256, null, 'aset yang berkasnya hilang tidak membuat registri gagal');

  const identical = matchFingerprint(await fingerprintBuffer(logo), registry);
  assert.equal(identical.relation, 'identik');

  const variant = await sharp(logo).resize(180).jpeg({ quality: 60 }).toBuffer();
  const similar = matchFingerprint(await fingerprintBuffer(variant), registry);
  assert.equal(similar.relation, 'mirip');
  assert.ok(similar.distance <= 10);

  const other = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#ffffff' } })
    .composite([{ input: Buffer.from('<svg width="400" height="200"><rect x="0" y="0" width="400" height="60" fill="#000"/><circle cx="300" cy="150" r="40" fill="#e11"/></svg>') }])
    .png()
    .toBuffer();
  assert.equal(matchFingerprint(await fingerprintBuffer(other), registry), null);

  const { findings } = validateBrand({ guideline: guide, registry, fingerprints: [{ fileName: 'logo.png', fingerprint: await fingerprintBuffer(logo) }, { fileName: 'logo-kecil.jpg', fingerprint: await fingerprintBuffer(variant) }], assetNames: [{ source: 'a.psd', fileName: 'D:\\x\\logo.png' }, { source: 'a.psd', fileName: 'asing.png' }] });
  assert.ok(findings.some((f) => f.status === 'ok' && /logo\.png` identik/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'warn' && /logo-kecil\.jpg` mirip/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'ok' && /terdaftar sebagai "Logo Utama"/.test(f.text)));
  assert.ok(findings.some((f) => f.status === 'warn' && /asing\.png` belum terdaftar/.test(f.text)));
});
