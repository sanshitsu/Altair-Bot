import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { findContextCommand, findSlashCommand } from '../src/commands/index.js';
import { config } from '../src/config.js';
import { LlmError, LlmErrorKind } from '../src/errors.js';
import { onInteractionCreate } from '../src/events/interactionCreate.js';
import { handleButton } from '../src/handlers/buttons.js';
import { TASK_PROMPTS } from '../src/prompts/task-prompts.js';
import { limiter } from '../src/services/limiter.js';
import { addMessage, getSession } from '../src/services/session.js';
import { buildCustomId } from '../src/ui/components.js';
import { MSG } from '../src/ui/messages.js';
import { replyStore } from '../src/ui/replyStore.js';
import { createFakeInteraction, makeAttachment, makeGenerate, pngResponse, stubFetch } from './helpers/fakes.js';

config.responseStyle = 'auto';
limiter.cooldownMs = 0;

const run = (name, interaction, deps) => findSlashCommand(name).execute(interaction, deps);
const lastPayload = (ops) => ops.filter((o) => ['editReply', 'followUp', 'reply'].includes(o.op)).at(-1).payload;
const withoutUserMention = (content) => content.replace(/\n<@[^>]+>$/, '');

// ── Slash command: perintah task ───────────────────────────────────────────────────────

test('/kolase - defer dulu, lalu AI, lalu embed berjudul task; prompt memuat konteks lengkap', async () => {
  const restore = stubFetch(async () => pngResponse());
  try {
    const { interaction, ops } = createFakeInteraction({
      commandName: 'kolase',
      channelName: '🖼️｜kolase-task',
      options: { jenis: 'sensor', catatan: 'Tolong cek bagian sensor', draft: makeAttachment({ name: 'figure.png' }) },
    });
    const { generate, calls } = makeGenerate(async () => {
      ops.push({ op: 'generate' });
      return { text: '❌ Sensor kurang rapat\n[STATUS: PERLU REVISI]' };
    });

    await run('kolase', interaction, { generate });

    assert.deepEqual(ops.map((o) => o.op), ['deferReply', 'generate', 'editReply'], 'deferReply WAJIB sebelum AI dipanggil');

    const prompt = calls[0].messages.at(-1).text;
    assert.match(prompt, /^\[KONTEKS\] Channel: #🖼️｜kolase-task \| Pengirim: Penguji \(username Discord: penguji\) \| Waktu: /);
    assert.ok(prompt.includes(`[TASK: ${TASK_PROMPTS.kolase.name}]`));
    assert.match(prompt, /\[SUB-TASK \/ JENIS: .+\]/);
    assert.ok(prompt.includes('[DETAIL BRIEF / CATATAN REVISI]:\nTolong cek bagian sensor'));
    assert.ok(prompt.includes('[METADATA LAMPIRAN]\n1. figure.png'));
    assert.equal(calls[0].messages.at(-1).images.length, 1);
    assert.ok(calls[0].system.includes(TASK_PROMPTS.kolase.systemAddon));

    const embed = lastPayload(ops).embeds[0].toJSON();
    assert.equal(embed.title, undefined);
    assert.equal(embed.color, 0xe74c3c);
    assert.ok(lastPayload(ops).components[0], 'tombol aksi terpasang');
    assert.equal(limiter.activeCount, 0);
  } finally {
    restore();
  }
});

test('/digital-design - format dikirim sebagai label yang mudah dibaca (bukan kode internal)', async () => {
  const { interaction } = createFakeInteraction({
    commandName: 'digital-design',
    options: { jenis: 'singpos', format: 'ig_feed_4_5', brief: 'Promo akhir tahun' },
  });
  const { generate, calls } = makeGenerate();

  await run('digital-design', interaction, { generate });

  const prompt = calls[0].messages.at(-1).text;
  assert.ok(prompt.includes('[FORMAT / RASIO YANG DIMINTA: IG Feed 4:5 (1080×1350)]'));
  assert.ok(!prompt.includes('ig_feed_4_5'));
  assert.ok(prompt.includes('Tidak ada gambar draft') === false, 'ada brief, jadi tidak perlu instruksi tanpa-draft');
});

test('/single-printing, /offset-printing - ukuran & spesifikasi masuk ke konteks; tanpa draft/brief ada instruksi panduan', async () => {
  const single = createFakeInteraction({ commandName: 'single-printing', options: { jenis: 'x_banner_rollup', ukuran: '60x160cm' } });
  const g1 = makeGenerate();
  await run('single-printing', single.interaction, { generate: g1.generate });
  assert.ok(g1.calls[0].messages.at(-1).text.includes('[UKURAN ASLI CETAK: 60x160cm]'));
  assert.ok(g1.calls[0].messages.at(-1).text.includes('Tidak ada gambar draft'));

  const offset = createFakeInteraction({ commandName: 'offset-printing', options: { jenis: 'dus_kemasan', spesifikasi: 'CMYK, bleed 3mm' } });
  const g2 = makeGenerate();
  await run('offset-printing', offset.interaction, { generate: g2.generate });
  assert.ok(g2.calls[0].messages.at(-1).text.includes('[SPESIFIKASI CETAK / DIE CUT: CMYK, bleed 3mm]'));
});

test('/audit-brief, /brainstorm, /teknis - konteks dan task sesuai', async () => {
  const audit = createFakeInteraction({ commandName: 'audit-brief', options: { brief: 'Buat poster sale', kategori_task: 'promo' } });
  const ga = makeGenerate({ text: '✅ lengkap\n[STATUS: SIAP LANJUT]' });
  await run('audit-brief', audit.interaction, { generate: ga.generate });
  const auditPrompt = ga.calls[0].messages.at(-1).text;
  assert.ok(auditPrompt.includes('[MODE: AUDIT BRIEF DESAIN]'));
  assert.ok(auditPrompt.includes('[KATEGORI TASK YANG DITUJU: Promotional Design]'));
  assert.ok(auditPrompt.includes('[DRAFT BRIEF UNTUK DIAUDIT]:\nBuat poster sale'));
  assert.equal(lastPayload(audit.ops).embeds[0].toJSON().color, 0x2ecc71);

  const brain = createFakeInteraction({ commandName: 'brainstorm', options: { topik: 'Figure Rem', target_media: 'Standee' } });
  const gb = makeGenerate();
  await run('brainstorm', brain.interaction, { generate: gb.generate });
  assert.ok(gb.calls[0].messages.at(-1).text.includes('[TOPIK / PRODUK: Figure Rem]'));
  assert.ok(gb.calls[0].messages.at(-1).text.includes('[TARGET MEDIA: Standee]'));

  const tech = createFakeInteraction({ commandName: 'teknis', options: { software: 'photoshop', kendala: 'cara bikin glow' } });
  const gt = makeGenerate();
  await run('teknis', tech.interaction, { generate: gt.generate });
  assert.ok(gt.calls[0].messages.at(-1).text.includes('[SOFTWARE YANG DIPAKAI: Adobe Photoshop]'));
});

test('/chat - tanpa gambar tidak memakai task; dengan gambar di channel task memakai aturan task tersebut', async () => {
  const plain = createFakeInteraction({ commandName: 'chat', options: { pesan: 'halo' } });
  const g1 = makeGenerate();
  await run('chat', plain.interaction, { generate: g1.generate });
  assert.ok(!g1.calls[0].system.includes(TASK_PROMPTS.kolase.systemAddon));
  assert.ok(g1.calls[0].messages.at(-1).text.includes('[PESAN]:\nhalo'));

  const restore = stubFetch(async () => pngResponse());
  try {
    const withImage = createFakeInteraction({
      commandName: 'chat',
      channelName: '📝｜offset-printing',
      options: { pesan: 'cek dieline ini', gambar: makeAttachment() },
    });
    const g2 = makeGenerate();
    await run('chat', withImage.interaction, { generate: g2.generate });
    assert.ok(g2.calls[0].system.includes(TASK_PROMPTS['offset-printing'].systemAddon));
  } finally {
    restore();
  }
});

test('Slash - cooldown/sibuk menolak SEBELUM defer (balasan ephemeral), AI tidak dipanggil', async () => {
  limiter.cooldownMs = 5000;
  try {
    const userId = 'u-spam';
    const first = createFakeInteraction({ commandName: 'chat', userId, options: { pesan: 'satu' } });
    const second = createFakeInteraction({ commandName: 'chat', userId, options: { pesan: 'dua' } });
    const { generate, calls } = makeGenerate();

    await run('chat', first.interaction, { generate });
    await run('chat', second.interaction, { generate });

    assert.equal(calls.length, 1);
    assert.deepEqual(second.ops.map((o) => o.op), ['reply']);
    assert.equal(second.ops[0].payload.flags, MessageFlags.Ephemeral);
    assert.match(second.ops[0].payload.content, /Tunggu \d+ detik/);
  } finally {
    limiter.cooldownMs = 0;
  }
});

test('Slash - gangguan layanan AI: pengguna mendapat pesan ramah (bukan "application did not respond")', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'chat', options: { pesan: 'halo' } });
  const generate = async () => {
    throw new LlmError('timeout', { kind: LlmErrorKind.TIMEOUT });
  };

  await assert.doesNotReject(run('chat', interaction, { generate }));
  assert.match(lastPayload(ops).content, /Terjadi gangguan saat saya menyusun balasan/);
  assert.equal(limiter.activeCount, 0);
});

test('Slash - opsi wajib hilang / galat tak terduga di tahap perakitan tetap berujung pesan ramah', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'audit-brief', options: {} });
  const { generate, calls } = makeGenerate();

  await assert.doesNotReject(run('audit-brief', interaction, { generate }));
  assert.equal(calls.length, 0);
  assert.match(lastPayload(ops).content, /Terjadi gangguan saat saya menyusun balasan/);
  assert.equal(limiter.activeCount, 0);
});

test('Slash - editReply gagal: jawaban tetap dikirim lewat followUp', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'chat', options: { pesan: 'halo' }, failEditReply: true });
  const { generate } = makeGenerate({ text: 'Jawaban selamat.' });

  await run('chat', interaction, { generate });
  assert.equal(ops.at(-1).op, 'followUp');
  assert.equal(withoutUserMention(ops.at(-1).payload.content), 'Jawaban selamat.');
});

test('Slash - jawaban sangat panjang: bagian pertama lewat editReply, sisanya followUp, semua dalam batas', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'chat', options: { pesan: 'tulis panjang' } });
  const long = Array.from({ length: 60 }, (_, i) => `Paragraf ${i}: ${'isi '.repeat(100)}`).join('\n\n');
  const { generate } = makeGenerate({ text: long });

  await run('chat', interaction, { generate });

  const messages = ops.filter((o) => ['editReply', 'followUp'].includes(o.op));
  assert.equal(messages[0].op, 'editReply');
  assert.ok(messages.length > 1);
  assert.ok(messages.slice(1).every((m) => m.op === 'followUp'));
  for (const m of messages) assert.ok(m.payload.embeds[0].toJSON().description.length <= 4096);
});

// ── Perintah utilitas ──────────────────────────────────────────────────────────────────

test('/reset - menghapus memori milik pengguna di channel tersebut (ephemeral)', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'reset' });
  addMessage(interaction.guildId, interaction.channelId, interaction.user.id, { role: 'user', text: 'p' });

  await run('reset', interaction);
  assert.equal(withoutUserMention(ops[0].payload.content), MSG.resetDone);
  assert.equal(ops[0].payload.flags, MessageFlags.Ephemeral);
  assert.deepEqual(getSession(interaction.guildId, interaction.channelId, interaction.user.id), []);

  const again = createFakeInteraction({ commandName: 'reset', userId: interaction.user.id });
  await run('reset', again.interaction);
  assert.equal(withoutUserMention(again.ops[0].payload.content), MSG.resetNone);
});

test('/help dan /status - panduan & status berupa embed ephemeral', async () => {
  const help = createFakeInteraction({ commandName: 'help' });
  await run('help', help.interaction);
  assert.equal(help.ops[0].payload.flags, MessageFlags.Ephemeral);
  assert.ok(help.ops[0].payload.embeds[0].toJSON().description.includes('QC Gambar Ini'));

  const status = createFakeInteraction({ commandName: 'status' });
  await run('status', status.interaction);
  assert.match(status.ops[0].payload.embeds[0].toJSON().description, /- Latensi gateway: 12 ms/);
});

test('/model - non-admin dilarang mengganti model (celah lama), admin diuji dulu lewat switchModel', async () => {
  const deps = {
    switchModel: async (name) => ({ ok: true, text: `🔄 aktif: ${name}` }),
  };

  const denied = createFakeInteraction({ commandName: 'model', options: { pilihan: 'gemini-3.5-flash-lite' }, isAdmin: false });
  await run('model', denied.interaction, {
    switchModel: async () => {
      throw new Error('tidak boleh dipanggil');
    },
  });
  assert.equal(withoutUserMention(denied.ops[0].payload.content), MSG.adminOnlyModel);
  assert.equal(denied.ops[0].payload.flags, MessageFlags.Ephemeral);

  const allowed = createFakeInteraction({ commandName: 'model', options: { pilihan: 'gemini-3.5-flash-lite' }, isAdmin: true });
  await run('model', allowed.interaction, deps);
  assert.equal(allowed.ops[0].op, 'deferReply');
  assert.equal(allowed.ops[0].opts.flags, MessageFlags.Ephemeral);
  assert.equal(withoutUserMention(allowed.ops[1].payload.content), 'Model baru telah saya aktifkan.\n`gemini-3.5-flash-lite`');

  const failedSwitch = createFakeInteraction({ commandName: 'model', options: { pilihan: 'model-tidak-ada' }, isAdmin: true });
  await run('model', failedSwitch.interaction, {
    switchModel: async () => ({ ok: false, text: 'Model `model-tidak-ada` gagal pengujian dan tidak saya aktifkan.' }),
  });
  assert.match(failedSwitch.ops[1].payload.content, /gagal pengujian/);
  assert.ok(!failedSwitch.ops[1].payload.content.includes('Model baru telah saya aktifkan'));
});

test('/status dan /model - menampilkan info Gemini Pro AI (Antigravity direct) untuk admin & opsi autocomplete', async () => {
  const prev = {
    enabled: config.antigravityEnabled,
    mode: config.antigravityMode,
    model: config.antigravityModel,
    imageGen: config.imageGenProvider,
    choices: config.llmModelChoices,
  };
  config.antigravityEnabled = true;
  config.antigravityMode = 'direct';
  config.antigravityModel = '';
  config.imageGenProvider = 'antigravity';
  config.llmModelChoices = [];
  try {
    const statusAdmin = createFakeInteraction({ commandName: 'status', isAdmin: true });
    await run('status', statusAdmin.interaction, {
      checkAntigravityHealth: async () => ({ available: true, version: null }),
    });
    const statusDesc = statusAdmin.ops[0].payload.embeds[0].toJSON().description;
    assert.match(statusDesc, /GEMINI PRO AI \(ANTIGRAVITY\)/);
    assert.match(statusDesc, /Agent Antigravity: terhubung/);
    assert.match(statusDesc, /Pembuatan gambar: `ANTIGRAVITY`/);

    const modelAdmin = createFakeInteraction({ commandName: 'model', isAdmin: true });
    await run('model', modelAdmin.interaction, {
      checkAntigravityHealth: async () => ({ available: true, version: null }),
    });
    const modelDesc = modelAdmin.ops[0].payload.embeds[0].toJSON().description;
    assert.match(modelDesc, /Jalur obrolan utama: Gemini Pro AI/);
    assert.match(modelDesc, /Kontrol Gemini Pro AI/);
    assert.match(modelDesc, /`mode:direct`/);

    const ac = createFakeInteraction({ commandName: 'model', options: { __focused: 'mode:' } });
    await findSlashCommand('model').autocomplete(ac.interaction);
    assert.ok(ac.ops[0].choices.some((c) => c.value === 'mode:direct'));
  } finally {
    config.antigravityEnabled = prev.enabled;
    config.antigravityMode = prev.mode;
    config.antigravityModel = prev.model;
    config.imageGenProvider = prev.imageGen;
    config.llmModelChoices = prev.choices;
  }
});

test('/model - status: detail kunci (tersamar) hanya untuk admin', async () => {
  const admin = createFakeInteraction({ commandName: 'model', isAdmin: true });
  await run('model', admin.interaction);
  assert.match(admin.ops[0].payload.embeds[0].toJSON().description, /Detail kunci/);

  const member = createFakeInteraction({ commandName: 'model', isAdmin: false });
  await run('model', member.interaction);
  const text = member.ops[0].payload.embeds[0].toJSON().description;
  assert.ok(!text.includes('Detail kunci'));
  assert.ok(!text.includes('••••'));
});

test('/model - autocomplete: saran dari katalog provider + teks yang diketik, maksimum 25', async () => {
  const original = { provider: config.llmProvider, choices: config.llmModelChoices };
  config.llmProvider = 'gemini';
  config.llmModelChoices = [];
  try {
    const { interaction, ops } = createFakeInteraction({ commandName: 'model', options: { __focused: 'flash-lite' } });
    await findSlashCommand('model').autocomplete(interaction);

    const choices = ops[0].choices;
    assert.ok(choices.some((c) => c.value === 'gemini-3.5-flash-lite'));
    assert.ok(choices.some((c) => c.name.startsWith('Gunakan "flash-lite"')), 'teks bebas bisa dicoba');
    assert.ok(choices.length <= 25);
    assert.ok(choices.every((c) => c.name.length <= 100 && c.value.length <= 100));

    const fastest = createFakeInteraction({ commandName: 'model', options: { __focused: 'flash-lite' } });
    await findSlashCommand('model').autocomplete(fastest.interaction);
    assert.ok(fastest.ops[0].choices.some((c) => c.value === 'gemini-3.5-flash-lite'));

    const many = createFakeInteraction({ commandName: 'model', options: { __focused: '' } });
    config.llmModelChoices = Array.from({ length: 60 }, (_, i) => ({ value: `model-${i}`, label: `Model ${i}` }));
    await findSlashCommand('model').autocomplete(many.interaction);
    assert.ok(many.ops[0].choices.length <= 25);
  } finally {
    config.llmProvider = original.provider;
    config.llmModelChoices = original.choices;
  }
});

// ── Menu konteks "QC Gambar Ini" ───────────────────────────────────────────────────────

function targetMessage({ withImage = true, content = 'Tolong dicek ya' } = {}) {
  return {
    content,
    author: { username: 'budi' },
    member: { displayName: 'Budi' },
    attachments: new Map(withImage ? [['a1', makeAttachment({ id: 'a1', name: 'poster.png' })]] : []),
  };
}

test('Menu konteks - pesan tanpa gambar: balasan ephemeral, tanpa defer & tanpa AI', async () => {
  const { interaction, ops } = createFakeInteraction({
    commandName: 'QC Gambar Ini',
    targetMessage: targetMessage({ withImage: false }),
  });
  const { generate, calls } = makeGenerate();

  await findContextCommand('QC Gambar Ini').execute(interaction, { generate });

  assert.deepEqual(ops.map((o) => o.op), ['reply']);
  assert.equal(withoutUserMention(ops[0].payload.content), MSG.noImageInMessage);
  assert.equal(calls.length, 0);
});

test('Menu konteks - QC otomatis memakai task dari nama channel dan menyebut pemilik pesan', async () => {
  const restore = stubFetch(async () => pngResponse());
  try {
    const { interaction, ops } = createFakeInteraction({
      commandName: 'QC Gambar Ini',
      channelName: '📝｜offset-printing',
      targetMessage: targetMessage(),
    });
    const { generate, calls } = makeGenerate({ text: '✅ aman\n[STATUS: SIAP LANJUT]' });

    await findContextCommand('QC Gambar Ini').execute(interaction, { generate });

    assert.equal(ops[0].op, 'deferReply');
    const prompt = calls[0].messages.at(-1).text;
    assert.ok(prompt.includes(`[TASK KHUSUS: ${TASK_PROMPTS['offset-printing'].name}]`));
    assert.ok(prompt.includes('[PESAN YANG DI-QC] (dari Budi):\nTolong dicek ya'));
    assert.equal(calls[0].messages.at(-1).images.length, 1);
    assert.equal(lastPayload(ops).embeds[0].toJSON().color, 0x2ecc71);
  } finally {
    restore();
  }
});

test('Menu konteks - gambar tidak dapat diunduh: pesan ramah yang jelas', async () => {
  const restore = stubFetch(async () => new Response('', { status: 403 }));
  try {
    const { interaction, ops } = createFakeInteraction({ commandName: 'QC Gambar Ini', targetMessage: targetMessage() });
    const { generate, calls } = makeGenerate();

    await findContextCommand('QC Gambar Ini').execute(interaction, { generate });
    assert.equal(calls.length, 0);
    assert.match(lastPayload(ops).content, /Gambar tidak dapat diproses/);
  } finally {
    restore();
  }
});

// ── Tombol aksi ────────────────────────────────────────────────────────────────────────

function seedReply(overrides = {}) {
  const ownerId = overrides.ownerId ?? `u-${Math.random().toString(36).slice(2, 8)}`;
  const entry = {
    ownerId,
    guildId: 'g1',
    channelId: 'c1',
    taskKey: 'kolase',
    promptText: 'PROMPT ASLI',
    imageRefs: [],
    answerText: '❌ Typo\n[STATUS: PERLU REVISI]',
    history: [
      { role: 'user', text: 'riwayat lama' },
      { role: 'assistant', text: 'balasan lama' },
    ],
    title: 'Kolase',
    ...overrides,
  };
  return { token: replyStore.put(entry), ownerId, entry };
}

const clickAs = (action, token, userId) =>
  createFakeInteraction({ customId: buildCustomId(action, token), userId, guildId: 'g1', channelId: 'c1' });

test('Tombol - bukan milik Altair diabaikan; kedaluwarsa dan bukan pemilik ditolak ramah', async () => {
  const foreign = createFakeInteraction({ customId: 'lain:x:y' });
  assert.equal(await handleButton(foreign.interaction), false);
  assert.equal(foreign.ops.length, 0);

  const expired = clickAs('checklist', 'TOKENHILANG1', 'u1');
  assert.equal(await handleButton(expired.interaction), true);
  assert.equal(withoutUserMention(expired.ops[0].payload.content), MSG.buttonExpired);

  const { token } = seedReply();
  const intruder = clickAs('checklist', token, 'penyusup');
  const { generate, calls } = makeGenerate();
  await handleButton(intruder.interaction, { generate });
  assert.equal(withoutUserMention(intruder.ops[0].payload.content), MSG.buttonNotOwner);
  assert.equal(calls.length, 0);
});

test('Tombol - aksi lama Ulangi dan Reset Memori tidak lagi dikenali', async () => {
  const { token, ownerId } = seedReply();
  for (const retiredAction of ['regen', 'reset']) {
    const click = clickAs(retiredAction, token, ownerId);
    assert.equal(await handleButton(click.interaction), false);
    assert.equal(click.ops.length, 0);
  }
});

test('Tombol Checklist Revisi - memakai jawaban sebelumnya sebagai konteks dan meminta checklist', async () => {
  const { token, ownerId } = seedReply();
  const click = clickAs('checklist', token, ownerId);
  const { generate, calls } = makeGenerate({ text: '- [ ] Perbaiki typo headline' });

  await handleButton(click.interaction, { generate });

  const messages = calls[0].messages;
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(messages[2].text, 'PROMPT ASLI');
  assert.equal(messages[3].text, '❌ Typo\n[STATUS: PERLU REVISI]');
  assert.equal(messages[4].text, MSG.followUpChecklist);

  assert.equal(lastPayload(click.ops).embeds[0].toJSON().title, 'Kolase — Checklist Revisi');
});

// ── Router interaksi ───────────────────────────────────────────────────────────────────

test('Router - interaksi di luar server (DM) ditolak ramah', async () => {
  const { interaction, ops } = createFakeInteraction({ commandName: 'chat', inGuild: false });
  await onInteractionCreate(interaction);
  assert.equal(withoutUserMention(ops[0].payload.content), MSG.guildOnly);
});

test('Router - perintah tak dikenal dan galat tak terduga berujung pesan ephemeral, bukan diam', async () => {
  const unknown = createFakeInteraction({ commandName: 'nama-ngawur' });
  await onInteractionCreate(unknown.interaction);
  assert.equal(withoutUserMention(unknown.ops[0].payload.content), MSG.unknownCommand);

  const boom = createFakeInteraction({ commandName: 'model' });
  boom.interaction.options.getString = () => {
    throw new Error('rahasia internal: kunci=ABC');
  };
  await assert.doesNotReject(onInteractionCreate(boom.interaction));
  assert.match(boom.ops[0].payload.content, /Terjadi gangguan saat saya menyusun balasan/);
  assert.ok(!boom.ops[0].payload.content.includes('rahasia internal'));
});

test('Router - menu konteks diarahkan ke modulnya; autocomplete dijawab', async () => {
  const ctx = createFakeInteraction({ commandName: 'QC Gambar Ini', targetMessage: targetMessage({ withImage: false }) });
  await onInteractionCreate(ctx.interaction);
  assert.equal(withoutUserMention(ctx.ops[0].payload.content), MSG.noImageInMessage);

  const auto = createFakeInteraction({ commandName: 'model', options: { __focused: 'x' } });
  auto.interaction.isAutocomplete = () => true;
  auto.interaction.isChatInputCommand = () => false;
  await onInteractionCreate(auto.interaction);
  assert.equal(auto.ops[0].op, 'respond');
});
