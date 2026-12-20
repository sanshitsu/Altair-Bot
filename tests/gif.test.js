import test from 'node:test';
import assert from 'node:assert/strict';
import { handleGifCommand, gifCommand, parseGifMention, GIF_KEYWORDS } from '../src/commands/gif.js';
import {
  ALTAIR_GIF_CATALOG,
  ALL_ALTAIR_GIFS,
  GIFS,
  clearGifSearchCache,
  detectTopicStickerPlan,
  ensureAnimeGifQuery,
  executeGifTool,
  getAltairGif,
  isAnimeTenorUrl,
  isPeakGifMoment,
  parseTenorSearchHtml,
  resolveAltairMood,
  searchTenorGifs,
  selectContextualReplyGif,
  selectRelevantGif,
} from '../src/services/gifs.js';
import { onMessageCreate } from '../src/events/messageCreate.js';
import { answerAndDeliver } from '../src/handlers/deliverAnswer.js';
import { buildAltairTools, createAltairToolHandler } from '../src/handlers/tools.js';

const GIF_URLS = {
  senang: 'https://tenor.com/view/re-creators-altair-sad-depressed-anime-gif-25820850',
  sedih: 'https://tenor.com/view/altair-re-creators-gif-18982125',
  kaget: 'https://tenor.com/view/altair-re-creators-surprised-gif-19751714',
  kucing: 'https://tenor.com/view/re-creators-altair-altair-recreators-re-creators-gif-1752733864041536271',
  marah: 'https://tenor.com/view/altair-re-creators-holopsicon-sword-barrier-anime-gif-16656648',
  'sok imut': 'https://tenor.com/view/re-creator-altair-altair-anime-altair-re-creators-gif-14555716098468106771',
  'marah kedua': 'https://tenor.com/view/altair-gif-24015447',
};

function createMessage(content) {
  const replies = [];
  const botUser = { id: 'bot-gif-test' };
  return {
    message: {
      id: `gif-${content}`,
      content,
      guildId: 'guild-gif-test',
      author: { id: 'user-gif-test', bot: false },
      inGuild: () => true,
      client: { user: botUser },
      mentions: { has: (user) => user.id === botUser.id && content.includes(`<@${botUser.id}>`) },
      reply: async (payload) => replies.push(payload),
    },
    replies,
  };
}

test('gif command - kata kunci mengirim tautan Tenor yang sesuai', async () => {
  for (const [keyword, url] of Object.entries(GIF_URLS)) {
    const { message, replies } = createMessage(`<@bot-gif-test> ${keyword}`);
    assert.equal(await handleGifCommand(message), true);
    assert.equal(replies[0].content, url);
    assert.deepEqual(replies[0].allowedMentions, { parse: [] });
  }
});

test('gif command - random memilih GIF dari daftar yang tersedia', async () => {
  const { message, replies } = createMessage('<@bot-gif-test> random');

  await handleGifCommand(message, { random: () => 0.25 });

  assert.equal(replies[0].content, GIF_URLS[GIF_KEYWORDS[1]]);
});

test('gif command - mood tidak dikenal tidak mengambil alih mention chat biasa', async () => {
  const { message, replies } = createMessage('<@bot-gif-test> tidak-ada');

  assert.equal(await handleGifCommand(message), false);
  assert.equal(replies.length, 0);

  const { message: prefixMessage, replies: prefixReplies } = createMessage('!senang');
  assert.equal(await handleGifCommand(prefixMessage), false);
  assert.equal(prefixReplies.length, 0);
});

test('gif selector - memilih tautan yang tersedia berdasarkan label model', async () => {
  let request;
  const url = await selectRelevantGif(
    {
      promptText: 'Kucing baru di rumah',
      replyText: 'Selamat datang untuk si manis!',
      history: [{ role: 'user', text: 'Saya mengadopsi kucing' }],
    },
    { generate: async (params) => {
      request = params;
      return { text: 'kucing' };
    }, scope: { guildId: 'gif-select', channelId: 'context', userId: 'one' } }
  );

  assert.equal(url, GIFS.kucing);
  assert.equal(request.maxAttempts, 1);
  assert.match(request.system, /Jika ragu, pilih none/);
  assert.match(request.system, /momen puncak/);
  assert.match(request.messages[0].text, /Pengguna: Saya mengadopsi kucing/);
});

test('gif selector - pilihan none tidak menambahkan GIF', async () => {
  const url = await selectRelevantGif(
    { promptText: 'Tolong hitung ukuran file', replyText: 'Ukurannya 2 MB.' },
    { generate: async () => ({ text: 'none' }), scope: { guildId: 'gif-select', channelId: 'none', userId: 'one' } }
  );

  assert.equal(url, null);
});

test('gif selector - label model tidak valid menghasilkan error eksplisit', async () => {
  await assert.rejects(
    selectRelevantGif(
      { promptText: 'topik', replyText: 'balasan' },
      {
        generate: async () => ({ text: ' mungkin kucing ' }),
        scope: { guildId: 'gif-select', channelId: 'invalid', userId: 'one' },
      }
    ),
    /label yang tidak valid/
  );
});

test('gif selector - membatasi GIF satu kali per 15 menit per percakapan', async () => {
  let currentTime = 1000;
  let generateCalls = 0;
  const options = {
    scope: { guildId: 'gif-select', channelId: 'cooldown', userId: 'one' },
    now: () => currentTime,
    generate: async () => {
      generateCalls++;
      return { text: 'senang' };
    },
  };
  const context = { promptText: 'kabar besar', replyText: 'Selamat!' };

  assert.equal(await selectRelevantGif(context, options), GIFS.senang);
  currentTime += 14 * 60 * 1000;
  assert.equal(await selectRelevantGif(context, options), null);
  assert.equal(generateCalls, 1, 'pemilih model tidak dipanggil selama jeda');

  currentTime += 60 * 1000;
  assert.equal(await selectRelevantGif(context, options), GIFS.senang);
  assert.equal(generateCalls, 2);
});

test('messageCreate - perintah GIF ditangani tanpa memanggil handler chat', async () => {
  const { message, replies } = createMessage('<@bot-gif-test> senang');
  let chatHandlerCalled = false;

  await onMessageCreate(message, {
    handle: async () => { chatHandlerCalled = true; },
  });

  assert.equal(chatHandlerCalled, false);
  assert.equal(replies[0].content, GIF_URLS.senang);
});

test('isPeakGifMoment - melewatkan obrolan datar dan laporan QC agar 0 panggilan LLM tambahan', () => {
  assert.equal(isPeakGifMoment({ promptText: 'berapa ukuran IG Story?', replyText: 'Rasio 9:16 atau 1080×1920 px.' }), false);
  assert.equal(isPeakGifMoment({ promptText: 'kucing!!', replyText: '**QC: Poster**\n[STATUS: SIAP LANJUT]' }), false);
  assert.equal(isPeakGifMoment({ promptText: 'Saya baru adopsi anak kucing!', replyText: 'Selamat, merawat kucing sangat menyenangkan.' }), true);
});

test('resolveAltairMood & getAltairGif - memetakan alias mood dan menghindari duplikasi URL sebelumnya', () => {
  assert.equal(resolveAltairMood('smirk'), 'smug');
  assert.equal(resolveAltairMood('pedang'), 'holopsicon');
  assert.equal(resolveAltairMood('ngamuk'), 'marah');
  assert.equal(resolveAltairMood('speechless'), 'diam');
  assert.equal(resolveAltairMood('kirim gif altair kaget dong'), 'kaget');
  assert.equal(resolveAltairMood('altair re:creators'), 'random');
  assert.equal(resolveAltairMood('kopi susu'), null);

  const first = getAltairGif('holopsicon', { random: () => 0 });
  assert.equal(first, ALTAIR_GIF_CATALOG.holopsicon[0]);
  const next = getAltairGif('holopsicon', { random: () => 0, excludeUrls: [first] });
  assert.notEqual(next, first);
  assert.ok(ALTAIR_GIF_CATALOG.holopsicon.includes(next));
  assert.ok(ALL_ALTAIR_GIFS.includes(getAltairGif('random', { random: () => 0.5 })));
});

test('parseTenorSearchHtml - memprioritaskan Sticker di atas Gif dan menyaring tautan tidak aman', () => {
  const html = `
    <a href="/view/regular-anime-gif-1001"><div class="Gif"></div></a>
    <a href="/view/coffee-sticker-gif-2002"><div class="Sticker"></div></a>
    <a href="/view/coffee-sticker-gif-2002"><div class="Sticker"></div></a>
    <a href="/view/unsafe-link-no-id"><div class="Sticker"></div></a>
  `;
  const stickerFirst = parseTenorSearchHtml(html, { preferStickers: true });
  assert.deepEqual(stickerFirst, [
    { url: 'https://tenor.com/view/coffee-sticker-gif-2002', isSticker: true },
    { url: 'https://tenor.com/view/regular-anime-gif-1001', isSticker: false },
  ]);

  const gifFirst = parseTenorSearchHtml(html, { preferStickers: false });
  assert.equal(gifFirst[0].url, 'https://tenor.com/view/regular-anime-gif-1001');

  const fallbackHtml = '<a href="/view/fallback-only-gif-3003">link</a>';
  assert.deepEqual(parseTenorSearchHtml(fallbackHtml), [
    { url: 'https://tenor.com/view/fallback-only-gif-3003', isSticker: false },
  ]);
});

test('searchTenorGifs - mendukung pencarian HTML Tenor, API v2, cache, dan memblokir query terlarang', async () => {
  clearGifSearchCache();
  let fetchCalls = 0;
  let requestedUrl = '';
  const fetchHtml = async (url) => {
    fetchCalls += 1;
    requestedUrl = String(url);
    return {
      ok: true,
      status: 200,
      text: async () => '<a href="/view/anime-coffee-sticker-gif-9001"><div class="Sticker"></div></a>',
    };
  };

  let currentTime = 10_000;
  const first = await searchTenorGifs('anime coffee', {
    mode: 'sticker',
    apiKey: '',
    fetchImpl: fetchHtml,
    now: () => currentTime,
  });
  assert.equal(requestedUrl, 'https://tenor.com/search/anime-coffee-stickers');
  assert.deepEqual(first, ['https://tenor.com/view/anime-coffee-sticker-gif-9001']);

  const cached = await searchTenorGifs('anime coffee', {
    mode: 'sticker',
    apiKey: '',
    fetchImpl: fetchHtml,
    now: () => currentTime + 1000,
  });
  assert.deepEqual(cached, first);
  assert.equal(fetchCalls, 1, 'hasil kedua diambil dari cache');

  clearGifSearchCache();
  let apiRequestUrl = '';
  const apiResults = await searchTenorGifs('anime cheering', {
    mode: 'sticker',
    apiKey: 'demo-tenor-key',
    fetchImpl: async (url) => {
      apiRequestUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { itemurl: 'https://tenor.com/view/anime-cheer-gif-7777' },
            { itemurl: 'https://evil.example/view/bad-gif-1' },
          ],
        }),
      };
    },
  });
  assert.match(apiRequestUrl, /tenor\.googleapis\.com\/v2\/search/);
  assert.match(apiRequestUrl, /searchfilter=sticker/);
  assert.deepEqual(apiResults, ['https://tenor.com/view/anime-cheer-gif-7777']);

  await assert.rejects(
    searchTenorGifs('nsfw hentai', { fetchImpl: fetchHtml }),
    /konten seksual eksplisit/
  );
  clearGifSearchCache();
});

test('detectTopicStickerPlan - mengenali topik Altair, stiker topik obrolan, nama stiker, dan melewati laporan QC', () => {
  const altairPlan = detectTopicStickerPlan({ promptText: 'Altair lagi marah ya?' });
  assert.equal(altairPlan.kind, 'altair');
  assert.equal(altairPlan.mood, 'marah');

  const coffeePlan = detectTopicStickerPlan({ promptText: '[PESAN]\nLagi ngopi dulu biar melek' });
  assert.equal(coffeePlan.kind, 'sticker');
  assert.equal(coffeePlan.topic, 'kopi');
  assert.equal(coffeePlan.query, 'anime coffee');

  const customSticker = detectTopicStickerPlan({ promptText: '', replyText: '', stickerName: 'MochiWave' });
  assert.equal(customSticker.kind, 'sticker');
  assert.equal(customSticker.query, 'anime MochiWave');

  const qcReport = detectTopicStickerPlan({
    promptText: 'kopi promo',
    replyText: '**QC: Poster**\n[STATUS: SIAP LANJUT]',
  });
  assert.equal(qcReport, null);
});

test('selectContextualReplyGif - mengirim GIF Altair/stiker sesuai topik, menghormati cooldown, dan melewati task QC', async () => {
  let nowMs = 50_000;
  const scope = { guildId: 'g-ctx', channelId: 'c-ctx', userId: 'u-ctx' };

  const stickerUrl = await selectContextualReplyGif(
    { promptText: '[PESAN]\nNgopi dulu yuk', replyText: 'Nikmati kopinya.' },
    {
      scope,
      cooldownMs: 60_000,
      enabled: true,
      now: () => nowMs,
      random: () => 0,
      searchTenor: async () => ['https://tenor.com/view/anime-coffee-gif-4242'],
    }
  );
  assert.equal(stickerUrl, 'https://tenor.com/view/anime-coffee-gif-4242');

  // Dalam masa cooldown → tidak mengirim lagi
  nowMs += 30_000;
  const duringCooldown = await selectContextualReplyGif(
    { promptText: '[PESAN]\nNgopi lagi', replyText: 'Silakan.' },
    {
      scope,
      cooldownMs: 60_000,
      enabled: true,
      now: () => nowMs,
      searchTenor: async () => ['https://tenor.com/view/anime-coffee-gif-4243'],
    }
  );
  assert.equal(duringCooldown, null);

  // Setelah cooldown habis → boleh kirim GIF Altair
  nowMs += 40_000;
  const altairUrl = await selectContextualReplyGif(
    { promptText: '[PESAN]\nAltair keren banget pakai holopsicon', replyText: 'Tentu saja.' },
    { scope, cooldownMs: 60_000, enabled: true, now: () => nowMs, random: () => 0 }
  );
  assert.ok(ALTAIR_GIF_CATALOG.holopsicon.includes(altairUrl));

  // Task QC dilewati
  const skippedTask = await selectContextualReplyGif(
    { promptText: '[PESAN]\nKucing lucu', replyText: 'Baik.', taskKey: 'kolase' },
    { scope: { guildId: 'g-ctx', channelId: 'c-task', userId: 'u-ctx' }, cooldownMs: 0, enabled: true }
  );
  assert.equal(skippedTask, null);
});

test('executeGifTool - mendukung mode altair, mode stiker Tenor, dan fallback aman', async () => {
  const altairRes = await executeGifTool({ jenis: 'altair', topik: 'smug' }, { random: () => 0 });
  assert.equal(altairRes.kind, 'altair');
  assert.equal(altairRes.url, ALTAIR_GIF_CATALOG.smug[0]);

  const stickerRes = await executeGifTool(
    { jenis: 'stiker', topik: 'semangat lembur' },
    {
      random: () => 0,
      searchTenor: async (term, opts) => {
        assert.equal(opts.mode, 'sticker');
        assert.equal(term, 'anime cheering ganbare');
        return ['https://tenor.com/view/anime-ganbare-gif-5555'];
      },
    }
  );
  assert.equal(stickerRes.kind, 'sticker');
  assert.equal(stickerRes.url, 'https://tenor.com/view/anime-ganbare-gif-5555');

  const fallbackRes = await executeGifTool(
    { jenis: 'stiker', topik: 'topik unik' },
    {
      random: () => 0,
      searchTenor: async () => { throw new Error('network down'); },
    }
  );
  assert.equal(fallbackRes.kind, 'altair');
  assert.ok(ALL_ALTAIR_GIFS.includes(fallbackRes.url));
});

test('parseGifMention & handleGifCommand - mengenali perintah mention GIF Altair dan stiker GIF topik', async () => {
  assert.deepEqual(parseGifMention('gif'), { kind: 'altair', mood: 'random' });
  assert.deepEqual(parseGifMention('kirim gif altair holopsicon'), { kind: 'altair', mood: 'holopsicon' });
  assert.deepEqual(parseGifMention('stiker gif ngopi'), { kind: 'sticker', topic: 'ngopi' });
  assert.deepEqual(parseGifMention('gif semangat kerja'), { kind: 'sticker', topic: 'semangat kerja' });

  const { message: altairMsg, replies: altairReplies } = createMessage('<@bot-gif-test> gif smug');
  assert.equal(await handleGifCommand(altairMsg, { random: () => 0 }), true);
  assert.equal(altairReplies[0].content, ALTAIR_GIF_CATALOG.smug[0]);

  const { message: stickerMsg, replies: stickerReplies } = createMessage('<@bot-gif-test> stiker gif ngopi');
  assert.equal(
    await handleGifCommand(stickerMsg, {
      random: () => 0,
      searchTenor: async () => ['https://tenor.com/view/anime-coffee-sticker-gif-8888'],
    }),
    true
  );
  assert.equal(stickerReplies[0].content, 'https://tenor.com/view/anime-coffee-sticker-gif-8888');
});

test('/gif slash command - mengirim GIF Altair berdasarkan kategori dan mencari stiker/GIF topik', async () => {
  const createInteraction = ({ kategori = null, topik = null, stiker = null } = {}) => {
    const ops = [];
    return {
      ops,
      interaction: {
        options: {
          getString: (name) => (name === 'kategori' ? kategori : name === 'topik' ? topik : null),
          getBoolean: (name) => (name === 'stiker' ? stiker : null),
        },
        reply: async (payload) => ops.push({ op: 'reply', payload }),
        deferReply: async () => ops.push({ op: 'deferReply' }),
        editReply: async (payload) => ops.push({ op: 'editReply', payload }),
      },
    };
  };

  const altairCase = createInteraction({ kategori: 'diam' });
  await gifCommand.execute(altairCase.interaction, { random: () => 0 });
  assert.equal(altairCase.ops[0].op, 'reply');
  assert.equal(altairCase.ops[0].payload.content, ALTAIR_GIF_CATALOG.diam[0]);

  const stickerCase = createInteraction({ topik: 'ngopi', stiker: true });
  await gifCommand.execute(stickerCase.interaction, {
    random: () => 0,
    searchTenor: async () => ['https://tenor.com/view/anime-coffee-slash-gif-6001'],
  });
  assert.equal(stickerCase.ops[0].op, 'deferReply');
  assert.equal(stickerCase.ops[1].payload.content, 'https://tenor.com/view/anime-coffee-slash-gif-6001');

  const gifCase = createInteraction({ topik: 'hujan', stiker: false });
  await gifCommand.execute(gifCase.interaction, {
    random: () => 0,
    searchTenor: async (q, opts) => {
      assert.equal(opts.mode, 'gif');
      assert.equal(q, 'anime rain');
      return ['https://tenor.com/view/anime-rain-slash-gif-6002'];
    },
  });
  assert.equal(gifCase.ops[1].payload.content, 'https://tenor.com/view/anime-rain-slash-gif-6002');
});

test('answerAndDeliver - mengeksekusi function calling kirim_gif dan melampirkan URL GIF ke payload', async () => {
  const delivered = [];
  const tools = buildAltairTools({ includeImageSearch: true, includeAntigravity: false, includeGif: true });
  const toolHandler = createAltairToolHandler({
    deps: {
      random: () => 0,
      searchTenor: async () => ['https://tenor.com/view/anime-coffee-tool-gif-7001'],
    },
  });

  await answerAndDeliver({
    responder: { deliver: async (payloads) => delivered.push(...payloads) },
    scope: { guildId: 'g-gif-tool', channelId: 'c-gif-tool', userId: 'u-gif-tool' },
    promptText: '[PESAN]\nLagi ngopi nih',
    tools,
    toolHandler,
    deps: {
      generate: async () => ({
        text: 'Selamat menikmati kopi Anda.',
        functionCalls: [{ name: 'kirim_gif', args: { jenis: 'stiker', topik: 'kopi' } }],
      }),
    },
  });

  assert.equal(delivered.length, 2);
  assert.match(delivered[0].content, /Selamat menikmati kopi Anda/);
  assert.equal(delivered[1].content, 'https://tenor.com/view/anime-coffee-tool-gif-7001');
  assert.deepEqual(delivered[1].allowedMentions, { parse: [] });
});

test('anime-only filter - menolak GIF non-anime (live-action, kartun barat, beruang stiker) dan fallback ke GIF anime Altair', async () => {
  assert.equal(ensureAnimeGifQuery('coffee'), 'anime coffee');
  assert.equal(ensureAnimeGifQuery('anime rain'), 'anime rain');
  assert.equal(ensureAnimeGifQuery('frieren smile'), 'frieren smile');

  assert.equal(isAnimeTenorUrl('https://tenor.com/view/anime-girl-drinking-coffee-gif-12345'), true);
  assert.equal(isAnimeTenorUrl('https://tenor.com/view/bocchi-the-rock-panic-gif-55555'), true);
  assert.equal(isAnimeTenorUrl('https://tenor.com/view/milk-and-mocha-bear-coffee-gif-11111'), false);
  assert.equal(isAnimeTenorUrl('https://tenor.com/view/spongebob-happy-dance-gif-22222'), false);
  assert.equal(isAnimeTenorUrl('https://tenor.com/view/coffee-morning-person-gif-33333'), false);
  assert.equal(isAnimeTenorUrl('https://tenor.com/view/milk-mocha-anime-bear-gif-44444'), false);

  // searchTenorGifs hanya meloloskan item anime dan selalu menambahkan konteks anime ke query
  clearGifSearchCache();
  let searchedUrl = '';
  const filtered = await searchTenorGifs('coffee', {
    mode: 'sticker',
    apiKey: '',
    fetchImpl: async (url) => {
      searchedUrl = String(url);
      return {
        ok: true,
        status: 200,
        text: async () => `
          <a href="/view/milk-and-mocha-coffee-gif-101"><div class="Sticker"></div></a>
          <a href="/view/spongebob-coffee-gif-102"><div class="Sticker"></div></a>
          <a href="/view/anime-girl-coffee-sip-gif-103"><div class="Sticker"></div></a>
        `,
      };
    },
  });
  assert.equal(searchedUrl, 'https://tenor.com/search/anime-coffee-stickers');
  assert.deepEqual(filtered, ['https://tenor.com/view/anime-girl-coffee-sip-gif-103']);

  // Jika Tenor hanya mengembalikan GIF non-anime, executeGifTool jatuh ke GIF Altair (Re:Creators)
  const fallbackOnly = await executeGifTool(
    { jenis: 'stiker', topik: 'kopi' },
    {
      random: () => 0,
      searchTenor: async () => [
        'https://tenor.com/view/milk-and-mocha-coffee-gif-101',
        'https://tenor.com/view/random-actor-drinking-coffee-gif-102',
      ],
    }
  );
  assert.equal(fallbackOnly.kind, 'altair');
  assert.ok(ALL_ALTAIR_GIFS.includes(fallbackOnly.url));
  clearGifSearchCache();
});

test('messageCreate - reply stiker murni ke Altair membalas dengan stiker GIF kontekstual tanpa memanggil LLM', async () => {
  const replies = [];
  let chatCalled = false;
  const botUser = { id: 'bot-sticker-reply' };
  const message = {
    id: 'msg-sticker-only-1',
    content: '',
    guildId: 'guild-sticker',
    channelId: 'channel-sticker',
    author: { id: 'user-sticker', bot: false },
    inGuild: () => true,
    client: { user: botUser },
    mentions: { has: () => false, repliedUser: { id: botUser.id } },
    reference: { messageId: 'altair-prev-msg' },
    attachments: new Map(),
    stickers: new Map([['st-1', { id: 'st-1', name: 'Ngopi Santai' }]]),
    channel: {
      messages: {
        fetch: async () => ({
          id: 'altair-prev-msg',
          content: 'Istirahat sejenak dan nikmati kopi Anda.',
          author: { id: botUser.id, bot: true },
        }),
      },
    },
    reply: async (payload) => replies.push(payload),
  };

  await onMessageCreate(message, {
    handle: async () => { chatCalled = true; },
    selectContextualReplyGif: async ({ stickerName }) => {
      assert.equal(stickerName, 'Ngopi Santai');
      return 'https://tenor.com/view/sticker-reply-coffee-gif-9999';
    },
  });

  assert.equal(chatCalled, false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, 'https://tenor.com/view/sticker-reply-coffee-gif-9999');
});
