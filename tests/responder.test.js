import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { InteractionResponder, MessageResponder, canEmbedInChannel, safeEphemeralReply } from '../src/ui/responder.js';
import { createFakeInteraction, createFakeMessage } from './helpers/fakes.js';

test('MessageResponder - jawaban dikirim langsung setelah siap, tanpa pesan indikator', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.deliver([{ content: 'Jawaban final' }]);

  assert.equal(ops[0].op, 'reply');
  assert.equal(ops[0].payload.content, 'Jawaban final');
  assert.deepEqual(ops[0].payload.allowedMentions, { parse: [] });
  assert.equal(ops.length, 1);
  assert.equal(responder.delivered, true);
});

test('MessageResponder - pengiriman kedua dengan responder yang sama diabaikan', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await Promise.all([
    responder.deliver([{ content: 'Jawaban yang sama' }]),
    responder.deliver([{ content: 'Jawaban yang sama' }]),
  ]);

  assert.equal(ops.filter((operation) => operation.op === 'reply').length, 1);
});

test('MessageResponder - embed dikirim tanpa pesan indikator', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.deliver([{ embeds: [{ description: 'x' }] }]);

  assert.equal(ops[0].op, 'reply');
  assert.deepEqual(ops[0].payload.embeds, [{ description: 'x' }]);
  assert.equal(ops[0].payload.content, undefined);
});

test('MessageResponder - streaming menampilkan potongan awal lalu menggantinya dengan jawaban final', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.progress('Potongan awal');
  await responder.progress('Potongan lanjutan');
  await responder.deliver([{ content: 'Jawaban final' }]);

  assert.deepEqual(
    ops.map(({ op, payload }) => [op, payload.content]),
    [
      ['reply', 'Potongan awal'],
      ['edit', 'Potongan lanjutan'],
      ['edit', 'Jawaban final'],
    ]
  );
});

test('MessageResponder - balasan gagal → jawaban dikirim langsung ke channel', async () => {
  const { message, ops } = createFakeMessage({ failReply: true });
  const responder = new MessageResponder(message);

  await responder.deliver([{ content: 'Jawaban tetap sampai' }]);

  assert.equal(ops.at(-1).op, 'send');
  assert.equal(ops.at(-1).payload.content, 'Jawaban tetap sampai');
  assert.deepEqual(ops.at(-1).payload.allowedMentions, { parse: [] });
  assert.equal(responder.delivered, true);
});

test('MessageResponder - bagian lanjutan dikirim lewat channel; kegagalan bagian lanjutan tidak melempar error', async () => {
  const { message, ops, channel } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.deliver([{ content: '1' }, { content: '2' }, { content: '3' }]);
  assert.deepEqual(ops.filter((o) => o.op === 'send').map((o) => o.payload.content), ['2', '3']);
  assert.deepEqual(ops.at(-1).payload.allowedMentions, { parse: [] });

  channel.send = async () => {
    throw new Error('send gagal');
  };
  await assert.doesNotReject(responder.deliver([{ content: 'a' }, { content: 'b' }]));
});

test('MessageResponder - fail() mengirim pesan galat langsung', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.fail('⚠️ ada kendala');

  assert.equal(ops.at(-1).op, 'reply');
  assert.equal(ops.at(-1).payload.content, '⚠️ ada kendala');
});

test('MessageResponder - fail() SETELAH jawaban terkirim tidak menimpa jawaban', async () => {
  const { message, ops } = createFakeMessage();
  const responder = new MessageResponder(message);

  await responder.deliver([{ content: 'Jawaban bagus' }]);
  const before = ops.length;
  await responder.fail('⚠️ galat susulan');

  assert.equal(ops.length, before, 'tidak boleh ada operasi tambahan');
});

test('MessageResponder - fail() tetap sampai walau balasan langsung gagal', async () => {
  const { message, ops } = createFakeMessage({ failReply: true });
  const responder = new MessageResponder(message);

  await responder.fail('⚠️ galat');

  assert.equal(ops.at(-1).op, 'send');
  assert.equal(ops.at(-1).payload.content, '⚠️ galat');
});

test('InteractionResponder - begin() defer sekali saja', async () => {
  const { interaction, ops } = createFakeInteraction();
  const responder = new InteractionResponder(interaction);

  await responder.begin();
  await responder.begin();

  assert.equal(ops.filter((o) => o.op === 'deferReply').length, 1);
});

test('InteractionResponder - editReply untuk bagian pertama, followUp untuk sisanya', async () => {
  const { interaction, ops } = createFakeInteraction();
  const responder = new InteractionResponder(interaction);

  await responder.begin();
  await responder.deliver([{ content: 'satu' }, { content: 'dua' }]);

  assert.equal(ops[1].op, 'editReply');
  assert.equal(ops[1].payload.content, 'satu');
  assert.equal(ops[2].op, 'followUp');
  assert.equal(ops[2].payload.content, 'dua');
  assert.deepEqual(ops[2].payload.allowedMentions, { parse: [] });
});

test('InteractionResponder - streaming menampilkan teks lalu menggantinya dengan format jawaban final', async () => {
  const { interaction, ops } = createFakeInteraction();
  const responder = new InteractionResponder(interaction);

  await responder.begin();
  await responder.progress('Potongan awal');
  await responder.deliver([{ content: 'Jawaban final' }]);

  assert.deepEqual(
    ops.map(({ op, payload }) => [op, payload?.content]),
    [
      ['deferReply', undefined],
      ['editReply', 'Potongan awal'],
      ['editReply', 'Jawaban final'],
    ]
  );
});

test('InteractionResponder - editReply gagal → followUp; fail() setelah terkirim tidak menimpa', async () => {
  const { interaction, ops } = createFakeInteraction({ failEditReply: true });
  const responder = new InteractionResponder(interaction);

  await responder.begin();
  await responder.deliver([{ content: 'tetap sampai' }]);
  assert.equal(ops.at(-1).op, 'followUp');
  assert.equal(responder.delivered, true);

  const before = ops.length;
  await responder.fail('galat');
  assert.equal(ops.length, before);
});

test('InteractionResponder - mode ephemeral meneruskan flag ke defer dan followUp', async () => {
  const { interaction, ops } = createFakeInteraction();
  const responder = new InteractionResponder(interaction, { ephemeral: true });

  await responder.begin();
  await responder.deliver([{ content: 'a' }, { content: 'b' }]);

  assert.equal(ops[0].opts.flags, MessageFlags.Ephemeral);
  assert.equal(ops.at(-1).payload.flags, MessageFlags.Ephemeral);
});

test('safeEphemeralReply - reply bila belum dijawab, followUp bila sudah, dan tidak pernah melempar', async () => {
  const fresh = createFakeInteraction();
  await safeEphemeralReply(fresh.interaction, 'halo');
  assert.equal(fresh.ops[0].op, 'reply');
  assert.equal(fresh.ops[0].payload.flags, MessageFlags.Ephemeral);
  assert.equal(fresh.ops[0].payload.content, 'halo');
  assert.deepEqual(fresh.ops[0].payload.allowedMentions, { parse: [] });

  const deferred = createFakeInteraction();
  deferred.interaction.deferred = true;
  await safeEphemeralReply(deferred.interaction, { content: 'x' });
  assert.equal(deferred.ops[0].op, 'followUp');

  const broken = createFakeInteraction();
  broken.interaction.reply = async () => {
    const error = new Error('Unknown interaction');
    error.code = 10062;
    throw error;
  };
  await assert.doesNotReject(safeEphemeralReply(broken.interaction, 'x'));
});

test('canEmbedInChannel - mengikuti izin Embed Links bot, default true bila tidak dapat ditentukan', () => {
  assert.equal(canEmbedInChannel({}), true);
  assert.equal(canEmbedInChannel(null), true);

  const tanpaIzin = { guild: { members: { me: {} } }, permissionsFor: () => ({ has: () => false }) };
  const denganIzin = { guild: { members: { me: {} } }, permissionsFor: () => ({ has: () => true }) };
  const meledak = { guild: { members: { me: {} } }, permissionsFor: () => { throw new Error('x'); } };

  assert.equal(canEmbedInChannel(tanpaIzin), false);
  assert.equal(canEmbedInChannel(denganIzin), true);
  assert.equal(canEmbedInChannel(meledak), true);
});
