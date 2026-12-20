import test from 'node:test';
import assert from 'node:assert/strict';
import { COLORS } from '../src/constants.js';
import { config } from '../src/config.js';
import { LlmError, LlmErrorKind } from '../src/errors.js';
import { answerAndDeliver } from '../src/handlers/deliverAnswer.js';
import { TASK_PROMPTS } from '../src/prompts/task-prompts.js';
import { getSession } from '../src/services/session.js';
import { parseCustomId } from '../src/ui/components.js';
import { MSG } from '../src/ui/messages.js';
import { replyStore } from '../src/ui/replyStore.js';
import { makeGenerate } from './helpers/fakes.js';

config.responseStyle = 'auto';

const uniq = () => Math.random().toString(36).slice(2, 10);
const scopeOf = () => ({ guildId: `g-${uniq()}`, channelId: `c-${uniq()}`, userId: `u-${uniq()}`, authorName: 'Rina' });

function fakeResponder() {
  const responder = {
    sent: [],
    deliver: async (payloads) => {
      responder.sent.push(...payloads);
    },
  };
  return responder;
}

const buttonIds = (payload) => payload?.components?.[0]?.toJSON().components.map((c) => c.custom_id) ?? [];

test('Pipeline - hasil QC: embed merah, tombol lengkap, memori dan reply store terisi', async () => {
  const scope = scopeOf();
  const responder = fakeResponder();
  const answer = '❌ Typo pada headline.\n[STATUS: PERLU REVISI]';
  const { generate, calls } = makeGenerate({ text: answer });

  await answerAndDeliver({
    responder,
    scope,
    taskKey: 'kolase',
    promptText: 'PROMPT LENGKAP',
    sessionNote: '[/kolase] | jenis: sensor',
    title: 'Kolase',
    deps: { generate },
  });

  const embed = responder.sent[0].embeds[0].toJSON();
  assert.equal(embed.color, COLORS.danger);
  assert.equal(embed.title, undefined);

  const ids = buttonIds(responder.sent.at(-1));
  assert.equal(ids.length, 1, 'hanya Checklist Revisi (tanpa Ulangi dan Reset Memori)');
  assert.equal(parseCustomId(ids[0]).action, 'checklist');

  const entry = replyStore.get(parseCustomId(ids[0]).token);
  assert.equal(entry.ownerId, scope.userId);
  assert.equal(entry.promptText, 'PROMPT LENGKAP');
  assert.equal(entry.answerText, answer);

  const history = getSession(scope.guildId, scope.channelId, scope.userId);
  assert.deepEqual(history.map((m) => m.role), ['user', 'assistant']);
  assert.equal(history[0].text, '[/kolase] | jenis: sensor');

  assert.ok(calls[0].system.includes(TASK_PROMPTS.kolase.systemAddon), 'addon task dipakai');
});

test('Pipeline - arsip topik disimpan bersama konteks tombol tindak lanjut QC', async () => {
  const scope = scopeOf();
  const responder = fakeResponder();
  const topicMemory = '[Pengirim Rina]\nbrief lama untuk poster';
  const { generate, calls } = makeGenerate({ text: 'Temuan revisi.' });

  await answerAndDeliver({
    responder,
    scope,
    taskKey: 'kolase',
    promptText: 'lanjutkan desain',
    history: [{ role: 'user', text: 'brief sebelumnya' }],
    topicMemory,
    deps: { generate },
  });

  const token = parseCustomId(buttonIds(responder.sent.at(-1))[0]).token;
  assert.equal(replyStore.get(token).topicMemory, topicMemory);
  assert.ok(calls[0].system.includes(JSON.stringify(topicMemory)));
});

test('Pipeline - obrolan biasa: teks polos tanpa tombol Ulangi atau Reset Memori', async () => {
  const responder = fakeResponder();
  const { generate } = makeGenerate({ text: 'Halo juga.' });

  await answerAndDeliver({ responder, scope: scopeOf(), promptText: 'halo', deps: { generate } });

  assert.equal(responder.sent[0].content, 'Halo juga.');
  assert.equal(responder.sent.at(-1).components, undefined);
  assert.equal(buttonIds(responder.sent.at(-1)).length, 0);
});

test('Pipeline - GIF kontekstual diposting setelah jawaban tanpa menambahkan tombol pada obrolan biasa', async () => {
  const responder = fakeResponder();
  const selectedContext = [];
  const { generate } = makeGenerate({ text: 'Selamat atas kabar baiknya!' });

  await answerAndDeliver({
    responder,
    scope: scopeOf(),
    promptText: 'Saya baru saja mendapat pekerjaan baru!',
    deps: {
      generate,
      selectGif: async (context) => {
        selectedContext.push(context);
        return 'https://tenor.com/view/happy-example';
      },
    },
  });

  assert.deepEqual(selectedContext, [{
    promptText: 'Saya baru saja mendapat pekerjaan baru!',
    replyText: 'Selamat atas kabar baiknya!',
    history: [],
  }]);
  assert.equal(responder.sent.length, 2);
  assert.equal(responder.sent[0].content, 'Selamat atas kabar baiknya!');
  assert.equal(responder.sent[0].components, undefined);
  assert.equal(responder.sent[1].content, 'https://tenor.com/view/happy-example');
});

test('Pipeline - kegagalan pemilih GIF tidak menggagalkan balasan utama', async () => {
  const responder = fakeResponder();
  const { generate } = makeGenerate({ text: 'Berikut jawabannya.' });

  await answerAndDeliver({
    responder,
    scope: scopeOf(),
    promptText: 'Sebuah topik',
    deps: {
      generate,
      selectGif: async () => { throw new Error('selector gagal'); },
    },
  });

  assert.equal(responder.sent.length, 1);
  assert.equal(responder.sent[0].content, 'Berikut jawabannya.');
});

test('Pipeline - kata ganti saya-Anda dipertahankan saat streaming dan pengiriman', async () => {
  const progress = [];
  const responder = { ...fakeResponder(), progress: async (text) => progress.push(text) };
  const { generate: baseGenerate, calls } = makeGenerate({ text: 'Anda.' });
  const generate = async (params) => {
    await params.onText('Anda');
    return baseGenerate(params);
  };

  await answerAndDeliver({ responder, scope: scopeOf(), promptText: 'QC gambar', images: [{ mediaType: 'image/png', base64: 'AA==' }], deps: { generate } });

  assert.deepEqual(progress, ['Anda']);
  assert.equal(responder.sent[0].content, 'Anda.');
  assert.equal(calls[0].model, config.llmQcModel || undefined, 'QC visual memakai model cepat yang dikonfigurasi');
});

test('Pipeline - respons diblokir: pesan ramah, tanpa tombol, tidak masuk memori', async () => {
  const scope = scopeOf();
  const responder = fakeResponder();
  const { generate } = makeGenerate({ text: '', blocked: true });

  await answerAndDeliver({ responder, scope, promptText: 'x', deps: { generate } });

  assert.equal(responder.sent[0].content, MSG.blocked);
  assert.equal(responder.sent[0].components, undefined);
  assert.deepEqual(getSession(scope.guildId, scope.channelId, scope.userId), []);
});

test('Pipeline - respons kosong (bukan diblokir) memakai pesan kosong yang ramah', async () => {
  const responder = fakeResponder();
  const { generate } = makeGenerate({ text: '   ' });
  await answerAndDeliver({ responder, scope: scopeOf(), promptText: 'x', deps: { generate } });
  assert.equal(responder.sent[0].content, MSG.emptyReply);
});

test('Pipeline - jawaban terpotong diberi catatan', async () => {
  const responder = fakeResponder();
  const { generate } = makeGenerate({ text: 'Bagian awal...', truncated: true });
  await answerAndDeliver({ responder, scope: scopeOf(), promptText: 'x', deps: { generate } });
  assert.match(responder.sent[0].content, /terpotong batas panjang/);
});

test('Pipeline - riwayat percakapan dan gambar diteruskan ke model pada giliran berikutnya', async () => {
  const scope = scopeOf();
  const responder = fakeResponder();
  const { generate, calls } = makeGenerate({ text: 'jawaban pertama' });

  await answerAndDeliver({ responder, scope, promptText: 'pertanyaan 1', sessionNote: 'catatan 1', deps: { generate } });
  const images = [{ mediaType: 'image/png', base64: 'QUJD', filename: 'a.png' }];
  await answerAndDeliver({ responder, scope, promptText: 'pertanyaan 2', images, deps: { generate } });

  const second = calls[1].messages;
  assert.deepEqual(second.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(second[0].text, 'catatan 1');
  assert.equal(second[2].text, 'pertanyaan 2');
  assert.deepEqual(second[2].images, images);
});

test('Pipeline - saveSession=false tidak mengubah memori (dipakai tombol Ulangi)', async () => {
  const scope = scopeOf();
  const { generate } = makeGenerate({ text: 'x' });
  await answerAndDeliver({ responder: fakeResponder(), scope, promptText: 'x', saveSession: false, deps: { generate } });
  assert.deepEqual(getSession(scope.guildId, scope.channelId, scope.userId), []);
});

test('Pipeline - peringatan lampiran tampil di jawaban', async () => {
  const responder = fakeResponder();
  const { generate, calls } = makeGenerate({ text: 'Hasil.' });
  await answerAndDeliver({ responder, scope: scopeOf(), promptText: 'x', warnings: ['Lampiran a.pdf dilewati'], deps: { generate } });
  assert.match(calls[0].messages.at(-1).text, /\[CATATAN PEMROSESAN MEDIA\]\n- Lampiran a\.pdf dilewati/);
  assert.equal(responder.sent[0].content, 'Hasil.');
});

test('Pipeline - error dari layanan AI dilempar ke pemanggil (yang menampilkannya dengan ramah)', async () => {
  const responder = fakeResponder();
  const generate = async () => {
    throw new LlmError('limit', { kind: LlmErrorKind.RATE_LIMIT });
  };

  await assert.rejects(
    answerAndDeliver({ responder, scope: scopeOf(), promptText: 'x', deps: { generate } }),
    (err) => err.kind === LlmErrorKind.RATE_LIMIT
  );
  assert.equal(responder.sent.length, 0);
});
