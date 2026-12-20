import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { chatCommand } from '../src/commands/chat.js';
import { handleMention } from '../src/handlers/mention.js';
import { limiter } from '../src/services/limiter.js';
import {
  applyServerMentionsToReply,
  attachAllowedMentionsToPayloads,
  extractRequestedTargetQueries,
  isMentionSummonRequest,
  resolveServerMentionPlan,
} from '../src/services/memberMentions.js';
import { withSafeMentions } from '../src/ui/responder.js';
import { createFakeInteraction, createFakeMessage, makeGenerate } from './helpers/fakes.js';

config.responseStyle = 'auto';
limiter.cooldownMs = 0;

const MEMBER_ID = '111111111111111111';
const BOT_PARTNER_ID = '222222222222222222';
const ALTAIR_ID = '999999999999999999';

test('isMentionSummonRequest - mengenali permintaan memanggil member/bot dan mengabaikan chat biasa', () => {
  assert.equal(isMentionSummonRequest('tolong panggil Budi ke sini'), true);
  assert.equal(isMentionSummonRequest('mention PartnerBot dong'), true);
  assert.equal(isMentionSummonRequest('tag @Rina dan bot Miku'), true);
  assert.equal(isMentionSummonRequest(`<@${MEMBER_ID}> kesini dong cek poster`), true);

  assert.equal(isMentionSummonRequest('halo Altair apa kabar?'), false);
  assert.equal(isMentionSummonRequest('bagaimana cara memakai html tag di email?'), false);
  assert.equal(isMentionSummonRequest('jelaskan tentang api call di javascript'), false);
});

test('extractRequestedTargetQueries - mengekstrak nama member dan sesama bot dari kalimat panggilan', () => {
  const queries = extractRequestedTargetQueries('tolong panggil Budi dan bot Miku untuk cek desain');
  assert.ok(queries.some((q) => /^budi$/i.test(q)));
  assert.ok(queries.some((q) => /miku/i.test(q)));

  const atQueries = extractRequestedTargetQueries('colek @Carl-bot dong');
  assert.ok(atQueries.some((q) => /^carl-bot$/i.test(q)));
});

test('resolveServerMentionPlan - menemukan member dan sesama bot dari mention langsung, riwayat mentah, dan pencarian guild', async () => {
  const { message } = createFakeMessage({ channelId: 'mention-plan-1' });
  message.client.user.id = ALTAIR_ID;
  message.mentions = {
    users: new Map([
      [ALTAIR_ID, { id: ALTAIR_ID, username: 'Altair', bot: true }],
      [MEMBER_ID, { id: MEMBER_ID, username: 'budi_dsgn', globalName: 'Budi', bot: false }],
    ]),
    members: new Map([
      [MEMBER_ID, { id: MEMBER_ID, displayName: 'Budi Desain' }],
    ]),
  };

  const rawChannelMessages = [
    {
      id: 'm-bot',
      content: 'Halo dari PartnerBot',
      author: { id: BOT_PARTNER_ID, username: 'PartnerBot', bot: true },
      member: { displayName: 'PartnerBot' },
    },
  ];

  const plan = await resolveServerMentionPlan({
    message,
    userText: `tolong panggil <@${MEMBER_ID}> dan PartnerBot`,
    rawChannelMessages,
  });

  assert.equal(plan.shouldSummon, true);
  assert.ok(plan.allowedIdSet.has(MEMBER_ID));
  assert.ok(plan.allowedIdSet.has(BOT_PARTNER_ID));
  assert.ok(!plan.allowedIdSet.has(ALTAIR_ID), 'Altair tidak boleh memasukkan dirinya sendiri');
  assert.deepEqual(
    plan.matchedTargets.map((t) => t.id).sort(),
    [MEMBER_ID, BOT_PARTNER_ID].sort()
  );
  assert.match(plan.promptBlock, /Budi Desain.*\[Member\].*<@111111111111111111>/);
  assert.match(plan.promptBlock, /PartnerBot.*\[Bot\].*<@222222222222222222>/);
});

test('applyServerMentionsToReply - mengubah @Nama ke <@ID>, memverifikasi target, dan menolak ID palsu', () => {
  const plan = {
    shouldSummon: true,
    candidates: [
      { id: MEMBER_ID, displayName: 'Budi', username: 'budi_dsgn', globalName: 'Budi', isBot: false },
      { id: BOT_PARTNER_ID, displayName: 'PartnerBot', username: 'partnerbot', globalName: 'PartnerBot', isBot: true },
    ],
    matchedTargets: [
      { id: MEMBER_ID, displayName: 'Budi', username: 'budi_dsgn', globalName: 'Budi', isBot: false },
      { id: BOT_PARTNER_ID, displayName: 'PartnerBot', username: 'partnerbot', globalName: 'PartnerBot', isBot: true },
    ],
    allowedIdSet: new Set([MEMBER_ID, BOT_PARTNER_ID]),
  };

  // 1. Upgrade @Nama menjadi <@ID> dan saring ID tidak terverifikasi
  const upgraded = applyServerMentionsToReply(
    'Halo @Budi dan @PartnerBot, abaikan <@333333333333333333> ya.',
    plan
  );
  assert.equal(upgraded.text, `Halo <@${MEMBER_ID}> dan <@${BOT_PARTNER_ID}>, abaikan <@333333333333333333> ya.`);
  assert.deepEqual(upgraded.allowedUserIds, [MEMBER_ID, BOT_PARTNER_ID]);

  // 2. Jika model lupa menuliskan <@ID> padahal target cocok, tetap di-mention otomatis
  const autoMentioned = applyServerMentionsToReply(
    'Budi dan PartnerBot, kalian dipanggil ke sini.',
    plan
  );
  assert.ok(autoMentioned.text.includes(`<@${MEMBER_ID}>`));
  assert.ok(autoMentioned.text.includes(`<@${BOT_PARTNER_ID}>`));
  assert.deepEqual(autoMentioned.allowedUserIds, [MEMBER_ID, BOT_PARTNER_ID]);
});

test('attachAllowedMentionsToPayloads - memasang allowedMentions.users pada teks biasa maupun embed', () => {
  const plainPayloads = attachAllowedMentionsToPayloads(
    [{ content: `Halo <@${MEMBER_ID}> dan <@${BOT_PARTNER_ID}>!` }],
    [MEMBER_ID, BOT_PARTNER_ID]
  );
  assert.deepEqual(plainPayloads[0].allowedMentions, {
    parse: [],
    users: [MEMBER_ID, BOT_PARTNER_ID],
  });

  // Embed tanpa content -> menyisipkan mention di content agar Discord benar-benar mengirim ping
  const embedPayloads = attachAllowedMentionsToPayloads(
    [{ embeds: [{ description: `Isi panjang untuk <@${BOT_PARTNER_ID}>` }] }],
    [BOT_PARTNER_ID]
  );
  assert.equal(embedPayloads[0].content, `<@${BOT_PARTNER_ID}>`);
  assert.deepEqual(embedPayloads[0].allowedMentions, {
    parse: [],
    users: [BOT_PARTNER_ID],
  });
});

test('withSafeMentions - mempertahankan allowedMentions.users valid sambil memaksa parse: []', () => {
  const safe = withSafeMentions({
    content: `<@${MEMBER_ID}> @everyone`,
    allowedMentions: { parse: ['everyone', 'roles'], users: [MEMBER_ID, 'bukan-id'] },
  });
  assert.deepEqual(safe.allowedMentions, { parse: [], users: [MEMBER_ID] });

  const defaultSafe = withSafeMentions({ content: 'halo' });
  assert.deepEqual(defaultSafe.allowedMentions, { parse: [] });
});

test('handleMention - memanggil member dan sesama bot mengirim mention aktif (<@ID>) dengan allowedMentions.users', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'summon-e2e-1' });
  message.client.user.id = ALTAIR_ID;
  message.mentions = {
    users: new Map([
      [ALTAIR_ID, { id: ALTAIR_ID, username: 'Altair', bot: true }],
      [MEMBER_ID, { id: MEMBER_ID, username: 'budi', globalName: 'Budi', bot: false }],
    ]),
    members: new Map([[MEMBER_ID, { id: MEMBER_ID, displayName: 'Budi' }]]),
  };

  const { generate, calls } = makeGenerate({
    text: `<@${MEMBER_ID}> dan <@${BOT_PARTNER_ID}>, kehadiran Anda diminta di sini.`,
  });

  await handleMention(message, `tolong panggil <@${MEMBER_ID}> dan PartnerBot`, {
    generate,
    fetchChannelMessages: async () => new Map([
      [
        'other-bot-msg',
        {
          id: 'other-bot-msg',
          createdTimestamp: 1,
          content: 'PartnerBot online!',
          author: { id: BOT_PARTNER_ID, username: 'PartnerBot', bot: true },
          member: { displayName: 'PartnerBot' },
          attachments: new Map(),
        },
      ],
    ]),
  });

  assert.equal(calls.length, 1);
  const prompt = calls[0].messages.at(-1).text;
  assert.ok(prompt.includes('[DAFTAR MENTION SERVER'));
  assert.ok(prompt.includes(`<@${MEMBER_ID}>`));
  assert.ok(prompt.includes(`<@${BOT_PARTNER_ID}>`));

  const replyOp = ops.find((op) => op.op === 'reply');
  assert.ok(replyOp);
  assert.equal(replyOp.payload.content, `<@${MEMBER_ID}> dan <@${BOT_PARTNER_ID}>, kehadiran Anda diminta di sini.`);
  assert.deepEqual(replyOp.payload.allowedMentions, {
    parse: [],
    users: [MEMBER_ID, BOT_PARTNER_ID],
  });
});

test('/chat - memanggil sesama bot lewat pencarian member guild tetap memicu mention valid', async () => {
  const { interaction, ops } = createFakeInteraction({
    commandName: 'chat',
    options: { pesan: 'tolong panggil HelperBot ke channel ini' },
    channelId: 'summon-slash-1',
  });
  interaction.client.user.id = ALTAIR_ID;

  const { generate, calls } = makeGenerate({
    text: `Baik, saya panggil HelperBot sekarang.`,
  });

  await chatCommand.execute(interaction, {
    generate,
    searchMembers: async (query) => {
      if (/helper/i.test(query)) {
        return new Map([
          [
            BOT_PARTNER_ID,
            {
              id: BOT_PARTNER_ID,
              displayName: 'HelperBot',
              user: { id: BOT_PARTNER_ID, username: 'HelperBot', bot: true },
            },
          ],
        ]);
      }
      return new Map();
    },
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].messages.at(-1).text.includes(`[Bot] [Target Diminta] → <@${BOT_PARTNER_ID}>`));
  const editOp = ops.find((op) => op.op === 'editReply');
  assert.ok(editOp);
  assert.ok(editOp.payload.content.includes(`<@${BOT_PARTNER_ID}>`));
  assert.deepEqual(editOp.payload.allowedMentions, {
    parse: [],
    users: [BOT_PARTNER_ID],
  });
});
