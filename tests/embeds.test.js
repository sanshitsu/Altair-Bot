import test from 'node:test';
import assert from 'node:assert/strict';
import { COLORS } from '../src/constants.js';
import { buildAnswerPayloads, buildPanelPayload, chooseStyle } from '../src/ui/embeds.js';
import { buildHelpPayload, buildModelPayload, buildStatusPayload } from '../src/ui/panels.js';
import { parseStatus } from '../src/utils/status.js';

const longText = (paragraphs, size = 300) =>
  Array.from({ length: paragraphs }, (_, i) => `Paragraf ${i + 1}: ${'isi '.repeat(size / 4)}`).join('\n\n');

test('parseStatus - nada warna sesuai penutup status', () => {
  assert.deepEqual(parseStatus('hasil\n[STATUS: SIAP LANJUT]'), { label: 'SIAP LANJUT', tone: 'success' });
  assert.deepEqual(parseStatus('[STATUS: PERLU REVISI]'), { label: 'PERLU REVISI', tone: 'danger' });
  assert.deepEqual(parseStatus('[STATUS: BRIEF PERLU DILENGKAPI]'), { label: 'BRIEF PERLU DILENGKAPI', tone: 'warning' });
  assert.deepEqual(parseStatus('[STATUS: BRIEF SIAP DIKIRIM]'), { label: 'BRIEF SIAP DIKIRIM', tone: 'success' });
  assert.equal(parseStatus('percakapan biasa'), null);
  assert.equal(parseStatus(undefined), null);
});

test('parseStatus - memakai penanda TERAKHIR bila ada beberapa', () => {
  assert.equal(parseStatus('[STATUS: PERLU REVISI] ... lalu [STATUS: SIAP LANJUT]').tone, 'success');
});

test('chooseStyle - auto: embed untuk QC/task/jawaban panjang, teks biasa untuk obrolan singkat', () => {
  assert.equal(chooseStyle({ style: 'auto', text: 'halo', status: null, taskKey: null }), 'plain');
  assert.equal(chooseStyle({ style: 'auto', text: 'halo', status: { tone: 'success' } }), 'embed');
  assert.equal(chooseStyle({ style: 'auto', text: 'halo', taskKey: 'kolase' }), 'embed');
  assert.equal(chooseStyle({ style: 'auto', text: 'x'.repeat(1000) }), 'embed');
  assert.equal(chooseStyle({ style: 'plain', text: 'x'.repeat(5000), taskKey: 'kolase' }), 'plain');
  assert.equal(chooseStyle({ style: 'embed', text: 'hi' }), 'embed');
});

test('buildAnswerPayloads - obrolan singkat tampil sebagai teks biasa', () => {
  const payloads = buildAnswerPayloads('Selamat siang, ada yang bisa kubantu?', { style: 'auto' });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].content, 'Selamat siang, ada yang bisa kubantu?');
  assert.equal(payloads[0].embeds, undefined);
});

test('buildAnswerPayloads - hasil QC menjadi embed berwarna tanpa judul/footer di luar format', () => {
  const revisi = buildAnswerPayloads('❌ typo\n[STATUS: PERLU REVISI]', { title: 'Kolase', style: 'auto' })[0].embeds[0].toJSON();
  assert.equal(revisi.color, COLORS.danger);
  assert.equal(revisi.title, undefined);
  assert.equal(revisi.footer, undefined);

  const aman = buildAnswerPayloads('✅ rapi\n[STATUS: SIAP LANJUT]', { style: 'auto' })[0].embeds[0].toJSON();
  assert.equal(aman.color, COLORS.success);

  const netral = buildAnswerPayloads('ide konsep', { taskKey: 'brainstorm', style: 'auto' })[0].embeds[0].toJSON();
  assert.equal(netral.color, COLORS.neutral);
});

test('buildAnswerPayloads - jawaban panjang dipecah ke beberapa embed, semuanya dalam batas Discord', () => {
  const text = `${longText(40, 400)}\n[STATUS: PERLU REVISI]`;
  const payloads = buildAnswerPayloads(text, { title: 'Judul', style: 'embed' });

  assert.ok(payloads.length > 1);
  payloads.forEach((payload, index) => {
    const json = payload.embeds[0].toJSON();
    assert.ok(json.description.length <= 4096, `embed ${index} melebihi 4096`);
    if (index < payloads.length - 1) {
      assert.match(json.footer.text, new RegExp(`Bagian ${index + 1}/${payloads.length}`));
    } else {
      assert.equal(json.footer, undefined);
    }
    assert.equal(json.title, undefined);
  });
  assert.equal(payloads.at(-1).embeds[0].toJSON().footer, undefined);
});

test('buildAnswerPayloads - gaya plain memecah menjadi pesan ≤ 2000 karakter dengan penomoran', () => {
  const payloads = buildAnswerPayloads(longText(30, 400), { style: 'plain' });

  assert.ok(payloads.length > 1);
  payloads.forEach((payload, index) => {
    assert.ok(payload.content.length <= 2000);
    assert.ok(payload.content.startsWith(`(${index + 1}/${payloads.length})`));
  });
});

test('buildAnswerPayloads - tanpa izin embed beralih ke teks biasa walau gaya embed', () => {
  const payloads = buildAnswerPayloads(longText(20, 400), { style: 'embed', canEmbed: false });
  assert.ok(payloads.every((p) => typeof p.content === 'string' && p.content.length <= 2000 && !p.embeds));
});

test('buildAnswerPayloads - blok kode tidak rusak saat embed terpecah', () => {
  const code = `\`\`\`css\n${'.kelas { color: red; }\n'.repeat(400)}\`\`\``;
  const payloads = buildAnswerPayloads(`Berikut kodenya:\n${code}`, { style: 'embed' });

  for (const payload of payloads) {
    const description = payload.embeds[0].toJSON().description;
    assert.equal((description.match(/```/g) ?? []).length % 2, 0);
  }
});

test('buildAnswerPayloads - peringatan lampiran tampil di awal jawaban', () => {
  const [payload] = buildAnswerPayloads('Hasil QC', { style: 'plain', warnings: ['Lampiran x dilewati'] });
  assert.match(payload.content, /^- ⚠️ Lampiran x dilewati\n\nHasil QC$/);
});

test('panel (bantuan, status, model) selalu muat dalam batas, baik sebagai embed maupun teks', () => {
  const help = buildHelpPayload({ botMention: '<@1>' });
  assert.ok(help.embeds[0].toJSON().description.length < 4096);
  assert.ok(buildHelpPayload({ botMention: '<@1>', asEmbed: false }).content.length <= 2000);

  const status = buildStatusPayload({
    uptimeMs: 3_700_000,
    pingMs: 33.4,
    sessions: { sessions: 3, messages: 9, scope: 'user' },
    activeRequests: 1,
    maxConcurrent: 6,
    provider: 'gemini',
    model: 'gemini-3.6-flash',
  });
  assert.match(status.embeds[0].toJSON().description, /- Uptime: 1j 1m 40d/);

  const poolStatus = { totalKeys: 2, readyKeys: 1, keyDetails: [{ index: 1, snippet: '••••abcd', status: 'Siap' }, { index: 2, snippet: '••••wxyz', status: 'Cooldown (30 detik)' }] };
  const catalog = [{ value: 'm-1', label: 'Model Satu' }];
  const adminView = buildModelPayload({ provider: 'gemini', model: 'm-1', poolStatus, catalog, admin: true }).embeds[0].toJSON().description;
  const userView = buildModelPayload({ provider: 'gemini', model: 'm-1', poolStatus, catalog, admin: false }).embeds[0].toJSON().description;
  const guidedView = buildModelPayload({
    provider: 'gemini',
    model: 'm-1',
    poolStatus,
    catalog,
    admin: false,
    guidance: 'Saya menggunakan model utama untuk melayani permintaan Anda.',
  }).embeds[0].toJSON().description;

  assert.match(adminView, /••••abcd/);
  assert.ok(!userView.includes('••••abcd'), 'pengguna biasa tidak boleh melihat detail kunci');
  assert.ok(!userView.includes('Pergantian model dibatasi untuk administrator.'));
  assert.match(guidedView, /Saya menggunakan model utama/);
  assert.doesNotMatch(userView, /\*\*|• |🔒|🟢|⏳/);
});

test('panel teks mengikuti sintaks Discord yang diizinkan', () => {
  const content = buildHelpPayload({ botMention: '<@1>', asEmbed: false }).content;
  assert.doesNotMatch(content, /\*\*|^#/m);
  assert.ok(content.split('\n').filter((line) => line.startsWith('- ')).length > 0);
});

test('buildPanelPayload - versi teks dipotong aman di 2000 karakter', () => {
  const payload = buildPanelPayload({ title: 'T', lines: ['x'.repeat(5000)] }, false);
  assert.ok(payload.content.length <= 2000);
});
