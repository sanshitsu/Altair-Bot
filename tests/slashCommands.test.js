import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationCommandType, ApplicationIntegrationType, InteractionContextType } from 'discord.js';
import { config } from '../src/config.js';
import { getAllCommandsData, getContextMenuData } from '../src/commands/index.js';
import { getSlashCommandsData, slashCommands } from '../src/commands/slashCommands.js';

const EXPECTED = [
  'kolase',
  'digital-design',
  'single-printing',
  'promo-design',
  'offset-printing',
  'event-design',
  'audit-brief',
  'brainstorm',
  'teknis',
  'chat',
  'kode',
  'gif',
  'd2d',
  'rekap-d2d',
  'plane',
  'reset',
  'model',
  'status',
  'cek-desain',
  'buat-task',
  'task-ticket',
  'help',
];

const byName = (name) => getSlashCommandsData().find((c) => c.name === name);

test('slashCommands - mendefinisikan 22 perintah slash termasuk kode, GIF, D2D, rekap D2D, Plane, dan tiket desain', () => {
  assert.equal(slashCommands.length, EXPECTED.length);
  assert.deepEqual(getSlashCommandsData().map((c) => c.name), EXPECTED);
});

test('slashCommands - /cek-desain dan /buat-task memiliki opsi wajib dan opsional yang tepat', () => {
  const qc = byName('cek-desain');
  assert.deepEqual(qc.options.map(({ name, required, type }) => [name, required, type]), [
    ['catatan', true, 3],
    ['file_desain', false, 11],
    ['deadline', false, 3],
  ]);

  const task = byName('buat-task');
  assert.deepEqual(task.options.map(({ name, required, type }) => [name, required, type]), [
    ['brief', true, 3],
    ['referensi', false, 11],
    ['deadline', false, 3],
  ]);
});

test('slashCommands - nama valid, tanpa duplikat, deskripsi ≤ 100 karakter', () => {
  const names = new Set();
  for (const cmd of getAllCommandsData()) {
    assert.ok(!names.has(cmd.name), `nama ganda: ${cmd.name}`);
    names.add(cmd.name);
    assert.ok(cmd.name.length >= 1 && cmd.name.length <= 32);
    assert.ok((cmd.description ?? '').length <= 100, `deskripsi ${cmd.name} terlalu panjang`);
    for (const opt of cmd.options ?? []) {
      assert.ok(opt.description.length <= 100, `opsi ${opt.name} terlalu panjang`);
      for (const choice of opt.choices ?? []) assert.ok(choice.name.length <= 100);
    }
  }
  for (const cmd of getSlashCommandsData()) assert.match(cmd.name, /^[a-z0-9_-]{1,32}$/);
  assert.ok(getAllCommandsData().length <= 100);
});

test('slashCommands - perintah task memiliki "jenis" wajib (dengan pilihan) dan lampiran "draft"', () => {
  for (const name of ['kolase', 'digital-design', 'single-printing', 'promo-design', 'offset-printing', 'event-design']) {
    const cmd = byName(name);
    const jenis = cmd.options.find((o) => o.name === 'jenis');
    const draft = cmd.options.find((o) => o.name === 'draft');

    assert.equal(jenis.required, true, name);
    assert.ok(jenis.choices.length >= 3, name);
    assert.equal(draft.type, 11, `${name}: draft harus bertipe attachment`);
    assert.ok(!draft.required);
  }
});

test('slashCommands - audit-brief, brainstorm, teknis, chat memiliki opsi wajib', () => {
  assert.equal(byName('audit-brief').options.find((o) => o.name === 'brief').required, true);
  assert.equal(byName('brainstorm').options.find((o) => o.name === 'topik').required, true);
  assert.equal(byName('teknis').options.find((o) => o.name === 'software').required, true);
  assert.equal(byName('teknis').options.find((o) => o.name === 'kendala').required, true);
  assert.equal(byName('chat').options.find((o) => o.name === 'pesan').required, true);
  assert.equal(byName('kode').options.find((o) => o.name === 'perintah').required, true);
});

test('slashCommands - opsi wajib selalu mendahului opsi opsional (aturan Discord)', () => {
  for (const cmd of getSlashCommandsData()) {
    const flags = (cmd.options ?? []).map((o) => Boolean(o.required));
    assert.deepEqual(flags, [...flags].sort((a, b) => Number(b) - Number(a)), cmd.name);
  }
});

test('slashCommands - semua perintah terbuka bagi seluruh member (izin diperiksa di handler)', () => {
  for (const cmd of getAllCommandsData()) {
    assert.equal(cmd.default_member_permissions ?? null, null, cmd.name);
  }
});

test('slashCommands - semua perintah hanya untuk server (setContexts), bukan DM', () => {
  for (const cmd of getAllCommandsData()) {
    assert.deepEqual(cmd.contexts, [InteractionContextType.Guild], cmd.name);
    assert.deepEqual(cmd.integration_types, [ApplicationIntegrationType.GuildInstall], cmd.name);
  }
});

test('slashCommands - opsi teks memiliki validasi panjang (min 1, max sesuai MAX_INPUT_CHARS ≤ 6000)', () => {
  const expectedMax = Math.min(config.maxInputChars, 6000);
  const textOptions = [
    ['kolase', 'catatan'],
    ['digital-design', 'brief'],
    ['single-printing', 'ukuran'],
    ['offset-printing', 'spesifikasi'],
    ['audit-brief', 'brief'],
    ['brainstorm', 'topik'],
    ['teknis', 'kendala'],
    ['chat', 'pesan'],
    ['kode', 'perintah'],
  ];

  for (const [command, option] of textOptions) {
    const opt = byName(command).options.find((o) => o.name === option);
    assert.equal(opt.min_length, 1, `${command}.${option}`);
    assert.equal(opt.max_length, expectedMax, `${command}.${option}`);
  }
});

test('slashCommands - /model memakai autocomplete (bukan pilihan statis khusus Gemini)', () => {
  const pilihan = byName('model').options.find((o) => o.name === 'pilihan');
  assert.equal(pilihan.autocomplete, true);
  assert.equal(pilihan.choices, undefined);
  assert.equal(pilihan.required ?? false, false);
});

test('slashCommands - menu konteks "QC Gambar Ini" bertipe pesan dan hanya untuk server', () => {
  const [menu, ...rest] = getContextMenuData();
  assert.equal(rest.length, 0);
  assert.equal(menu.name, 'QC Gambar Ini');
  assert.equal(menu.type, ApplicationCommandType.Message);
  assert.deepEqual(menu.contexts, [InteractionContextType.Guild]);
});

test('slashCommands - nama Altair dipakai pada deskripsi yang menyebut identitas (tanpa "Asisten AI")', () => {
  assert.ok(!JSON.stringify(getAllCommandsData()).includes('Asisten AI'));
  assert.match(byName('chat').description, /Altair/);
});
