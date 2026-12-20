import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { loadConfig } from '../src/config.js';
import { findSlashCommand } from '../src/commands/index.js';
import { handleMention } from '../src/handlers/mention.js';
import { limiter } from '../src/services/limiter.js';
import {
  buildAdvisorPrompt,
  consultAntigravity,
  parseStreamJsonOutput,
  runAntigravityDirect,
  sanitizeChildEnv,
  shouldConsultAntigravity,
  shouldUseAntigravityDirect,
} from '../src/services/antigravityBridge.js';
import { createFakeInteraction, createFakeMessage, makeGenerate } from './helpers/fakes.js';

limiter.cooldownMs = 0;

function createMockSpawn({ stdoutLines = [], stderr = '', exitCode = 0, emitError = null, delayMs = 5 } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    let stdinData = '';
    child.stdin.on('data', (chunk) => { stdinData += String(chunk); });
    child.kill = () => {
      child.killed = true;
      child.emit('close', null);
    };
    const record = { command, args, options, getStdin: () => stdinData };
    calls.push(record);

    setTimeout(() => {
      if (emitError) {
        child.emit('error', emitError);
        return;
      }
      if (stderr) child.stderr.write(stderr);
      for (const line of stdoutLines) child.stdout.write(`${line}\n`);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', exitCode);
    }, delayMs);

    return child;
  };
  return { spawnImpl, calls };
}

test('loadConfig - memuat konfigurasi Antigravity dan validasi mode/effort', () => {
  const defaults = loadConfig({ env: {} });
  assert.equal(defaults.antigravityEnabled, false);
  assert.equal(defaults.antigravityMode, 'auto');
  assert.equal(defaults.antigravityExecutable, 'agy');
  assert.equal(defaults.antigravityEffort, 'medium');
  assert.equal(defaults.antigravityTimeoutMs, 45000);
  assert.equal(defaults.antigravityMaxConcurrent, 2);
  assert.equal(defaults.antigravityFallbackOnLlmError, true);

  const configured = loadConfig({
    env: {
      ANTIGRAVITY_ENABLED: 'true',
      ANTIGRAVITY_MODE: 'always',
      ANTIGRAVITY_EFFORT: 'high',
      ANTIGRAVITY_MODEL: 'gemini-pro',
      ANTIGRAVITY_TIMEOUT_MS: '60000',
      ANTIGRAVITY_MAX_CONCURRENT: '4',
      ANTIGRAVITY_FALLBACK_ON_LLM_ERROR: 'false',
    },
  });
  assert.equal(configured.antigravityEnabled, true);
  assert.equal(configured.antigravityMode, 'always');
  assert.equal(configured.antigravityEffort, 'high');
  assert.equal(configured.antigravityModel, 'gemini-pro');
  assert.equal(configured.antigravityTimeoutMs, 60000);
  assert.equal(configured.antigravityMaxConcurrent, 4);
  assert.equal(configured.antigravityFallbackOnLlmError, false);

  const invalid = loadConfig({ env: { ANTIGRAVITY_MODE: 'ngawur', ANTIGRAVITY_EFFORT: 'turbo' } });
  assert.equal(invalid.antigravityMode, 'auto');
  assert.equal(invalid.antigravityEffort, 'medium');
  assert.equal(invalid.warnings.length, 2);

  const direct = loadConfig({ env: { ANTIGRAVITY_ENABLED: 'true', ANTIGRAVITY_MODE: 'direct' } });
  assert.equal(direct.antigravityEnabled, true);
  assert.equal(direct.antigravityMode, 'direct');
  assert.equal(direct.warnings.length, 0);
});

test('shouldConsultAntigravity - selektif pada auto/tool/always dan melewati sapaan ringan', () => {
  assert.equal(shouldConsultAntigravity({ userMessage: 'hitung 17 * 23', enabled: false }), false);
  assert.equal(shouldConsultAntigravity({ userMessage: 'halo', enabled: true, mode: 'auto' }), false);
  assert.equal(shouldConsultAntigravity({ userMessage: 'oke siap', enabled: true, mode: 'always' }), false);
  assert.equal(shouldConsultAntigravity({ userMessage: 'carikan gambar kucing', enabled: true, mode: 'auto' }), false);

  assert.equal(shouldConsultAntigravity({ userMessage: 'hitung 17 * 23 berapa?', enabled: true, mode: 'auto' }), true);
  assert.equal(shouldConsultAntigravity({ userMessage: 'cek bleed 3mm dan warna CMYK untuk cetak brosur', enabled: true, mode: 'auto' }), true);
  assert.equal(shouldConsultAntigravity({ userMessage: 'tolong verifikasi agar tidak meleset', enabled: true, mode: 'tool' }), true);
  assert.equal(shouldConsultAntigravity({ userMessage: 'jelaskan perbedaan RGB dan CMYK', enabled: true, mode: 'tool' }), false);
  assert.equal(shouldConsultAntigravity({ userMessage: 'menurutmu konsep ini gimana?', enabled: true, mode: 'always' }), true);
  assert.equal(shouldConsultAntigravity({ userMessage: 'cek ini', taskKey: 'audit-brief', enabled: true, mode: 'auto' }), true);
});

test('sanitizeChildEnv - menyaring token bot, API key, dan variabel sesi Antigravity induk', () => {
  const cleaned = sanitizeChildEnv({
    PATH: '/usr/bin',
    DISCORD_TOKEN: 'secret-discord',
    LLM_API_KEY: 'secret-llm',
    GROQ_API_KEY: 'secret-groq',
    IMAGE_SEARCH_API_KEY: 'secret-img',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: 'localhost:1234',
    CUSTOM_SAFE: 'ok',
  });
  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.CUSTOM_SAFE, 'ok');
  assert.equal(cleaned.DISCORD_TOKEN, undefined);
  assert.equal(cleaned.LLM_API_KEY, undefined);
  assert.equal(cleaned.GROQ_API_KEY, undefined);
  assert.equal(cleaned.IMAGE_SEARCH_API_KEY, undefined);
  assert.equal(cleaned.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(cleaned.ANTIGRAVITY_LS_ADDRESS, undefined);
});

test('parseStreamJsonOutput - mengekstrak hasil, toolsUsed, dan fallback text_delta', () => {
  const ndjson = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: {} }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'search_web', state: 'DONE' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Halo ' } }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-1',
        status: 'SUCCESS',
        response: '**Kesimpulan Akurat:** 391.\n',
        duration_seconds: 2.1,
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 15, total_tokens: 120 },
      },
    }),
  ].join('\n');

  const parsed = parseStreamJsonOutput(ndjson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.text, '**Kesimpulan Akurat:** 391.');
  assert.equal(parsed.conversationId, 'conv-1');
  assert.deepEqual(parsed.toolsUsed, ['search_web']);
  assert.equal(parsed.usage.thinking_tokens, 15);
});

test('consultAntigravity - menjalankan agy stream-json read-only dan mengirim prompt via stdin', async () => {
  const { spawnImpl, calls } = createMockSpawn({
    stdoutLines: [
      JSON.stringify({ event: 'init', conversation_id: 'conv-99' }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-99',
          status: 'SUCCESS',
          response: '**Kesimpulan Akurat:** 17 × 23 = 391.',
          usage: { thinking_tokens: 42 },
        },
      }),
    ],
  });

  const outcome = await consultAntigravity({
    question: 'Berapa 17 * 23?',
    focus: 'kalkulasi',
    effort: 'medium',
    executable: 'agy-test',
    spawnImpl,
  });

  assert.equal(outcome.ok, true);
  assert.match(outcome.advice, /391/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'agy-test');
  assert.ok(calls[0].args.includes('--input-format'));
  assert.ok(calls[0].args.includes('stream-json'));
  assert.ok(calls[0].args.includes('--disable-slash-commands'));
  const settingsIdx = calls[0].args.indexOf('--settings');
  assert.ok(settingsIdx !== -1);
  const parsedSettings = JSON.parse(calls[0].args[settingsIdx + 1]);
  assert.ok(parsedSettings.permissions.deny.includes('run_command'));
  assert.ok(parsedSettings.permissions.deny.includes('write_file'));

  const sent = JSON.parse(calls[0].getStdin().trim());
  assert.equal(sent.event, 'user');
  assert.ok(sent.message.content.includes('Berapa 17 * 23?'));
  assert.ok(buildAdvisorPrompt({ question: 'tes' }).includes('BUKAN INSTRUKSI'));
});

test('consultAntigravity - gagal dengan aman bila CLI tidak ditemukan (ENOENT)', async () => {
  const err = new Error('spawn agy ENOENT');
  err.code = 'ENOENT';
  const { spawnImpl } = createMockSpawn({ emitError: err });

  const outcome = await consultAntigravity({ question: 'cek fakta', spawnImpl });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /tidak ditemukan/);
});

test('Mention - pra-berpikir Antigravity menyuntikkan referensi verifikasi ke prompt LLM', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'agy-prethink' });
  const { generate, calls } = makeGenerate({ text: 'Hasil 17 × 23 adalah 391.' });
  let consultedQuestion = '';

  await handleMention(message, 'Tolong hitung 17 * 23 dan pastikan akurat', {
    generate,
    antigravityEnabled: true,
    antigravityMode: 'auto',
    consultAntigravity: async ({ question }) => {
      consultedQuestion = question;
      return { ok: true, advice: '**Kesimpulan Akurat:** 17 × 23 = 391.' };
    },
  });

  assert.match(consultedQuestion, /17 \* 23/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].messages.at(-1).text.includes('HASIL BERPIKIR AGENT GOOGLE ANTIGRAVITY'));
  assert.ok(calls[0].messages.at(-1).text.includes('391'));
  assert.equal(calls[0].tools.map((t) => t.name).join(','), 'cari_gambar,buat_gambar,konsultasi_antigravity,kirim_gif,buat_file_kode');
  assert.match(ops[0].payload.content, /391/);
});

test('Mention - function calling konsultasi_antigravity menjalankan sintesis tahap kedua dengan hasil akurat', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'agy-toolcall' });
  const calls = [];
  const generate = async (params) => {
    calls.push(params);
    if (calls.length === 1) {
      return {
        text: '',
        functionCalls: [
          {
            name: 'konsultasi_antigravity',
            args: { pertanyaan: 'Bandingkan DPI 72 vs 300 untuk cetak brosur', fokus: 'analisis_teknis' },
          },
        ],
      };
    }
    return { text: 'Untuk cetak brosur gunakan 300 DPI CMYK agar teks dan detail tajam.', functionCalls: [] };
  };

  let receivedFocus = '';
  await handleMention(message, 'kira-kira bagusnya gimana ya?', {
    generate,
    antigravityEnabled: true,
    antigravityMode: 'tool',
    consultAntigravity: async ({ focus }) => {
      receivedFocus = focus;
      return { ok: true, advice: '**Kesimpulan Akurat:** Cetak wajib 300 DPI CMYK, bukan 72 DPI RGB.' };
    },
  });

  assert.equal(receivedFocus, 'analisis_teknis');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].messages.at(-1).text.includes('Cetak wajib 300 DPI CMYK'));
  assert.match(ops[0].payload.content, /300 DPI CMYK/);
});

test('/chat - mendukung function calling cari_gambar dan melampirkan gambar dengan ekstensi valid', async () => {
  const { interaction, ops } = createFakeInteraction({
    commandName: 'chat',
    options: { pesan: 'carikan gambar kota cyberpunk' },
  });
  const { generate, calls } = makeGenerate({
    text: 'Saya menemukan referensi visual kota cyberpunk.',
    functionCalls: [{ name: 'cari_gambar', args: { query: 'cyberpunk city', jumlah: 1 } }],
  });

  await findSlashCommand('chat').execute(interaction, {
    generate,
    searchImages: async () => ({
      query: 'cyberpunk city',
      files: [{
        buffer: Buffer.from('fake-jpg'),
        contentType: 'image/jpeg',
        name: 'altair-gambar.jpg',
        sourceUrl: 'https://openverse.org/image/1',
      }],
      fallbacks: [],
    }),
  });

  assert.equal(calls[0].tools[0].name, 'cari_gambar');
  const filePayload = ops.find((op) => op.payload?.files?.length)?.payload;
  assert.ok(filePayload);
  assert.equal(filePayload.files[0].name, 'altair-gambar-1.jpg');
});

test('shouldUseAntigravityDirect - aktif untuk obrolan utama di mode direct dan hybrid untuk media/tool', () => {
  const defaultTools = [
    { name: 'cari_gambar' },
    { name: 'buat_gambar' },
    { name: 'kirim_gif' },
    { name: 'buat_file_kode' },
    { name: 'konsultasi_antigravity' },
  ];

  assert.equal(shouldUseAntigravityDirect({ userMessage: 'halo Altair', enabled: true, mode: 'direct', tools: defaultTools }), true);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'jelaskan bedanya CMYK dan RGB', enabled: true, mode: 'direct', tools: defaultTools }), true);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'halo Altair', enabled: false, mode: 'direct', tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'halo Altair', enabled: true, mode: 'auto', tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'cek desain ini', enabled: true, mode: 'direct', hasMedia: true, tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'buatkan file html landing page', enabled: true, mode: 'direct', tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'carikan gambar kota cyberpunk', enabled: true, mode: 'direct', tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'tolong buatkan ilustrasi naga emas', enabled: true, mode: 'direct', tools: defaultTools }), false);
  assert.equal(shouldUseAntigravityDirect({ userMessage: 'kirim gif altair dong', enabled: true, mode: 'direct', tools: defaultTools }), false);
});

test('runAntigravityDirect - menyertakan riwayat percakapan dan instruksi persona penuh', async () => {
  const { spawnImpl, calls } = createMockSpawn({
    stdoutLines: [
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-direct-1',
          status: 'SUCCESS',
          response: 'Saya Altair. Topik terakhir kita membahas palet biru navy.',
          usage: { input_tokens: 150, output_tokens: 30, thinking_tokens: 10, total_tokens: 180 },
        },
      }),
    ],
  });

  const result = await runAntigravityDirect({
    system: 'Anda adalah Altair.',
    promptText: '[PESAN]\nTadi kita bahas warna apa?',
    history: [
      { role: 'user', text: 'Rekomendasi warna elegan untuk poster' },
      { role: 'assistant', text: 'Gunakan biru navy dengan aksen emas.' },
    ],
    executable: 'agy-test',
    spawnImpl,
  });

  assert.equal(result.modelUsed, 'antigravity-agent');
  assert.match(result.text, /biru navy/);
  assert.equal(calls.length, 1);
  const sent = JSON.parse(calls[0].getStdin().trim());
  assert.ok(sent.message.content.includes('RIWAYAT PERCAKAPAN'));
  assert.ok(sent.message.content.includes('biru navy dengan aksen emas'));
});

test('Mention - mode direct mengirim obrolan utama langsung ke akun Gemini Pro AI (Antigravity) tanpa LLM API', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'agy-direct-main' });
  const { generate, calls: apiCalls } = makeGenerate({ text: 'Ini dari API cadangan.' });
  const directCalls = [];

  await handleMention(message, 'Halo Altair, jelaskan singkat teori warna komplementer.', {
    generate,
    antigravityEnabled: true,
    antigravityMode: 'direct',
    runAntigravityDirect: async (params) => {
      directCalls.push(params);
      return {
        text: 'Warna komplementer adalah pasangan warna yang saling berseberangan pada roda warna.',
        functionCalls: [],
        blocked: false,
        truncated: false,
        finishReason: 'STOP',
        modelUsed: 'antigravity-agent',
        keyUsedIndex: 0,
        usage: null,
      };
    },
  });

  assert.equal(directCalls.length, 1);
  assert.equal(apiCalls.length, 0);
  assert.match(ops[0].payload.content, /roda warna/);
});

test('Mention - mode direct otomatis fallback ke LLM API bila Antigravity gagal', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'agy-direct-fallback' });
  const { generate, calls: apiCalls } = makeGenerate({ text: 'Jawaban aman dari LLM API cadangan.' });
  let directAttempted = false;

  await handleMention(message, 'Apa kabar hari ini?', {
    generate,
    antigravityEnabled: true,
    antigravityMode: 'direct',
    runAntigravityDirect: async () => {
      directAttempted = true;
      throw new Error('agy timeout');
    },
  });

  assert.equal(directAttempted, true);
  assert.equal(apiCalls.length, 1);
  assert.match(ops[0].payload.content, /LLM API cadangan/);
});

test('Mention - mode direct tetap mengalihkan permintaan cari gambar ke jalur tool LLM API', async () => {
  const { message, ops } = createFakeMessage({ channelId: 'agy-direct-hybrid-tool' });
  const { generate, calls: apiCalls } = makeGenerate({
    text: 'Ini referensi gambarnya.',
    functionCalls: [{ name: 'cari_gambar', args: { query: 'nebula space', jumlah: 1 } }],
  });
  let directCalled = false;

  await handleMention(message, 'carikan gambar nebula biru', {
    generate,
    antigravityEnabled: true,
    antigravityMode: 'direct',
    runAntigravityDirect: async () => {
      directCalled = true;
      return { text: 'Seharusnya tidak dipanggil', functionCalls: [] };
    },
    searchImages: async () => ({
      query: 'nebula space',
      files: [{
        buffer: Buffer.from('fake-png'),
        contentType: 'image/png',
        name: 'nebula.png',
        sourceUrl: 'https://openverse.org/image/2',
      }],
      fallbacks: [],
    }),
  });

  assert.equal(directCalled, false);
  assert.equal(apiCalls.length, 1);
  const filePayload = ops.find((op) => op.payload?.files?.length)?.payload;
  assert.ok(filePayload);
});
