import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseApiKeys, parseBoolEnv, parseIntEnv, parseList } from '../src/config.js';

test('parseIntEnv - menghormati nilai 0 yang sah (tidak jatuh ke default)', () => {
  assert.equal(parseIntEnv('0', 2000, { min: 0 }), 0);
});

test('parseIntEnv - fallback untuk kosong/tidak valid dan clamp ke min/max', () => {
  assert.equal(parseIntEnv(undefined, 5), 5);
  assert.equal(parseIntEnv('', 5), 5);
  assert.equal(parseIntEnv('abc', 5), 5);
  assert.equal(parseIntEnv('9999', 5, { max: 100 }), 100);
  assert.equal(parseIntEnv('-5', 5, { min: 1 }), 1);
});

test('parseBoolEnv & parseList', () => {
  assert.equal(parseBoolEnv('true'), true);
  assert.equal(parseBoolEnv('YA'), true);
  assert.equal(parseBoolEnv('false', true), false);
  assert.equal(parseBoolEnv(undefined, true), true);
  assert.deepEqual(parseList('1, 2  3,,2'), ['1', '2', '3']);
  assert.deepEqual(parseList(''), []);
});

test('parseApiKeys - membuang duplikat dan spasi', () => {
  assert.deepEqual(parseApiKeys(' a , b,a ,, c '), ['a', 'b', 'c']);
});

test('loadConfig - default yang masuk akal saat env kosong', () => {
  const c = loadConfig({ env: {} });
  assert.equal(c.llmProvider, 'gemini');
  assert.equal(c.llmModel, 'gemini-3.5-flash-lite');
  assert.equal(c.llmQcModel, 'gemini-3.5-flash-lite');
  assert.equal(c.llmMaxAttempts, 12);
  assert.equal(c.llmMaxOutputTokens, 8192);
  assert.equal(c.pythonExecutable, 'python');
  assert.equal(c.intentClassifierTimeoutMs, 3000);
  assert.equal(c.chatCooldownMs, 2000);
  assert.equal(c.botReplyMaxTurns, 5);
  assert.equal(c.botReplyWindowMs, 60000);
  assert.equal(c.sessionScope, 'user');
  assert.equal(c.sessionMaxMessages, 8);
  assert.equal(c.sessionMaxChars, 8000);
  assert.equal(c.channelContextMessages, 6);
  assert.equal(c.channelContextMessageChars, 320);
  assert.equal(c.requestQueueWaitMs, 2000);
  assert.equal(c.imageSearchProvider, 'brave');
  assert.equal(c.imageSearchApiKey, '');
  assert.equal(c.imageSearchMaxUploadBytes, 10 * 1024 * 1024);
  assert.equal(c.responseStyle, 'auto');
  assert.equal(c.chunkSize, 1800);
  assert.equal(c.embedChunkSize, 3800);
  assert.equal(c.dailyReminderChannelId, '');
  assert.equal(c.d2dReminderChannelId, '');
  assert.equal(c.d2dRecapChannelId, '');
  assert.deepEqual(c.gifChannelIds, []);
  assert.equal(c.taskChannelId, '');
  assert.equal(Object.hasOwn(c, 'systemAddendumPath'), false);
  assert.deepEqual(c.warnings, []);
});

test('loadConfig - konteks channel dan provider gambar dapat dikonfigurasi', () => {
  const c = loadConfig({
    env: {
      CHANNEL_CONTEXT_MESSAGES: '22',
      CHANNEL_CONTEXT_MESSAGE_CHARS: '900',
      IMAGE_SEARCH_PROVIDER: 'wikimedia',
      IMAGE_SEARCH_API_KEY: 'image-key',
      IMAGE_SEARCH_TIMEOUT_MS: '7000',
      IMAGE_SEARCH_CACHE_TTL_MS: '120000',
      IMAGE_SEARCH_MAX_UPLOAD_BYTES: '5242880',
    },
  });
  assert.equal(c.channelContextMessages, 22);
  assert.equal(c.channelContextMessageChars, 900);
  assert.equal(c.imageSearchProvider, 'wikimedia');
  assert.equal(c.imageSearchApiKey, 'image-key');
  assert.equal(c.imageSearchTimeoutMs, 7000);
  assert.equal(c.imageSearchCacheTtlMs, 120000);
  assert.equal(c.imageSearchMaxUploadBytes, 5242880);
});

test('loadConfig - model default mengikuti provider kecuali dioverride secara eksplisit', () => {
  assert.equal(
    loadConfig({ env: { LLM_PROVIDER: 'groq' } }).llmModel,
    'qwen/qwen3.8-27b'
  );
  assert.equal(
    loadConfig({ env: { LLM_MODEL: 'gemini-3.8-flash' } }).llmModel,
    'gemini-3.8-flash'
  );
  const mismatched = loadConfig({ env: { LLM_PROVIDER: 'groq', LLM_MODEL: 'gemini-3.5-flash-lite' } });
  assert.equal(mismatched.llmModel, 'qwen/qwen3.8-27b');
  assert.ok(mismatched.warnings.some((w) => /LLM_MODEL/.test(w)));
});

test('loadConfig - auto-detect provider dari prefix key nyata (gsk_ / sk-or-v1-) dan mendukung fallback lintas-provider', () => {
  const groqKey = 'gsk_' + 'A'.repeat(48);
  const geminiKey = 'AIza' + 'B'.repeat(35);
  const aligned = loadConfig({
    env: {
      LLM_PROVIDER: 'gemini',
      LLM_API_KEY: groqKey,
    },
  });
  assert.equal(aligned.llmProvider, 'groq');
  assert.equal(aligned.llmModel, 'qwen/qwen3.8-27b');
  assert.equal(aligned.llmBaseUrl, 'https://api.groq.com/openai/v1');
  assert.ok(aligned.warnings.some((w) => /groq/i.test(w)));

  const mixed = loadConfig({
    env: {
      LLM_PROVIDER: 'gemini',
      LLM_API_KEY: `${geminiKey},${groqKey}`,
    },
  });
  assert.equal(mixed.llmProvider, 'gemini');
  assert.deepEqual(mixed.llmApiKeys, [geminiKey]);
  assert.equal(mixed.fallbackProviders.length, 1);
  assert.equal(mixed.fallbackProviders[0].provider, 'groq');
  assert.deepEqual(mixed.fallbackProviders[0].apiKeys, [groqKey]);

  const aqGeminiKey = 'AQ.' + 'C'.repeat(45);
  const aqWithGroqBackup = loadConfig({
    env: {
      LLM_PROVIDER: 'gemini',
      LLM_API_KEY: aqGeminiKey,
      GROQ_API_KEY: groqKey,
    },
  });
  assert.equal(aqWithGroqBackup.llmProvider, 'gemini');
  assert.equal(aqWithGroqBackup.llmModel, 'gemini-3.5-flash-lite');
  assert.deepEqual(aqWithGroqBackup.llmApiKeys, [aqGeminiKey]);
  assert.equal(aqWithGroqBackup.fallbackProviders.length, 1);
  assert.equal(aqWithGroqBackup.fallbackProviders[0].provider, 'groq');
  assert.deepEqual(aqWithGroqBackup.fallbackProviders[0].apiKeys, [groqKey]);

  const groqPrimaryWithAqInLlmKey = loadConfig({
    env: {
      LLM_PROVIDER: 'groq',
      LLM_API_KEY: aqGeminiKey,
      GROQ_API_KEY: groqKey,
    },
  });
  assert.equal(groqPrimaryWithAqInLlmKey.llmProvider, 'groq');
  assert.equal(groqPrimaryWithAqInLlmKey.llmModel, 'qwen/qwen3.8-27b');
  assert.deepEqual(groqPrimaryWithAqInLlmKey.llmApiKeys, [groqKey]);
  assert.equal(groqPrimaryWithAqInLlmKey.fallbackProviders.length, 1);
  assert.equal(groqPrimaryWithAqInLlmKey.fallbackProviders[0].provider, 'gemini');
  assert.deepEqual(groqPrimaryWithAqInLlmKey.fallbackProviders[0].apiKeys, [aqGeminiKey]);
});

test('loadConfig - TASK_CHANNEL_ID dapat diarahkan ulang', () => {
  assert.equal(loadConfig({ env: { TASK_CHANNEL_ID: '123456789012345678' } }).taskChannelId, '123456789012345678');
});

test('loadConfig - GIF_CHANNEL_ID menerima satu atau beberapa channel', () => {
  assert.deepEqual(
    loadConfig({ env: { GIF_CHANNEL_ID: '123456789012345678' } }).gifChannelIds,
    ['123456789012345678']
  );
  assert.deepEqual(
    loadConfig({ env: { GIF_CHANNEL_ID: '123456789012345678,987654321098765432' } }).gifChannelIds,
    ['123456789012345678', '987654321098765432']
  );
});

test('loadConfig - konfigurasi GIF auto-reply, cooldown, timeout, dan TENOR_API_KEY terbaca benar', () => {
  const defaults = loadConfig({ env: {} });
  assert.equal(defaults.gifAutoReply, true);
  assert.equal(defaults.gifReplyCooldownMs, 90000);
  assert.equal(defaults.gifSearchTimeoutMs, 4000);
  assert.equal(defaults.tenorApiKey, '');

  const custom = loadConfig({
    env: {
      GIF_AUTO_REPLY: 'false',
      GIF_REPLY_COOLDOWN_MS: '120000',
      GIF_SEARCH_TIMEOUT_MS: '6000',
      TENOR_API_KEY: '  tenor-secret-key  ',
    },
  });
  assert.equal(custom.gifAutoReply, false);
  assert.equal(custom.gifReplyCooldownMs, 120000);
  assert.equal(custom.gifSearchTimeoutMs, 6000);
  assert.equal(custom.tenorApiKey, 'tenor-secret-key');
});

test('loadConfig - Python executable dan timeout classifier dapat dikonfigurasi', () => {
  const c = loadConfig({
    env: { PYTHON_EXECUTABLE: 'C:\\Python\\python.exe', INTENT_CLASSIFIER_TIMEOUT_MS: '5000' },
  });
  assert.equal(c.pythonExecutable, 'C:\\Python\\python.exe');
  assert.equal(c.intentClassifierTimeoutMs, 5000);
});

test('loadConfig - TARGET_CHANNEL_ID mengarahkan pengingat dan alias lama tetap didukung', () => {
  assert.equal(
    loadConfig({ env: { TARGET_CHANNEL_ID: '123456789012345678' } }).dailyReminderChannelId,
    '123456789012345678'
  );
  assert.equal(
    loadConfig({ env: { DAILY_REMINDER_CHANNEL_ID: '123456789012345679' } }).dailyReminderChannelId,
    '123456789012345679'
  );
  assert.equal(
    loadConfig({
      env: {
        TARGET_CHANNEL_ID: '123456789012345678',
        DAILY_REMINDER_CHANNEL_ID: '123456789012345679',
      },
    }).dailyReminderChannelId,
    '123456789012345678'
  );
});

test('loadConfig - D2D_REMINDER_CHANNEL_ID dapat diarahkan ulang', () => {
  assert.equal(
    loadConfig({ env: { D2D_REMINDER_CHANNEL_ID: '123456789012345678' } }).d2dReminderChannelId,
    '123456789012345678'
  );
});

test('loadConfig - D2D_RECAP_CHANNEL_ID dapat diarahkan ulang', () => {
  assert.equal(
    loadConfig({ env: { D2D_RECAP_CHANNEL_ID: '123456789012345678' } }).d2dRecapChannelId,
    '123456789012345678'
  );
});

test('loadConfig - model QC menghormati override dan katalog model khusus', () => {
  assert.equal(loadConfig({ env: { LLM_QC_MODEL: 'gemini-3.8-flash' } }).llmQcModel, 'gemini-3.8-flash');
  assert.equal(
    loadConfig({ env: { LLM_MODEL_CHOICES: 'gemini-3.6-flash' } }).llmQcModel,
    '',
    'jangan pilih model QC di luar katalog yang dikonfigurasi'
  );
  assert.equal(loadConfig({ env: { LLM_PROVIDER: 'groq' } }).llmQcModel, '');
});

test('loadConfig - CHAT_COOLDOWN_MS=0 benar-benar menonaktifkan cooldown', () => {
  assert.equal(loadConfig({ env: { CHAT_COOLDOWN_MS: '0' } }).chatCooldownMs, 0);
});

test('loadConfig - CHUNK_SIZE dibatasi 500..1900 dan EMBED_CHUNK_SIZE maksimum 4000', () => {
  assert.equal(loadConfig({ env: { CHUNK_SIZE: '5000' } }).chunkSize, 1900);
  assert.equal(loadConfig({ env: { CHUNK_SIZE: '10' } }).chunkSize, 500);
  assert.equal(loadConfig({ env: { EMBED_CHUNK_SIZE: '9000' } }).embedChunkSize, 4000);
});

test('loadConfig - SESSION_SCOPE & RESPONSE_STYLE tidak valid memakai default + peringatan', () => {
  const c = loadConfig({ env: { SESSION_SCOPE: 'galaksi', RESPONSE_STYLE: 'neon' } });
  assert.equal(c.sessionScope, 'user');
  assert.equal(c.responseStyle, 'auto');
  assert.equal(c.warnings.length, 2);
});

test('loadConfig - memuat ADMIN_USER_IDS, LLM_MODEL_CHOICES, dan base URL otomatis', () => {
  const c = loadConfig({
    env: {
      ADMIN_USER_IDS: '1, 2',
      DESIGN_TEAM_ROLE_IDS: 'role-1, role-2',
      LLM_MODEL_CHOICES: 'a-1,b-2',
      LLM_PROVIDER: 'groq',
    },
  });
  assert.deepEqual(c.adminUserIds, ['1', '2']);
  assert.deepEqual(c.designTeamRoleIds, ['role-1', 'role-2']);
  assert.deepEqual(c.llmModelChoices.map((m) => m.value), ['a-1', 'b-2']);
  assert.equal(c.llmBaseUrl, 'https://api.groq.com/openai/v1');
});

test('loadConfig(validate) - menolak token kosong, key kosong, dan provider tidak dikenal', () => {
  assert.throws(() => loadConfig({ validate: true, env: {} }), /DISCORD_TOKEN/);
  assert.throws(
    () => loadConfig({ validate: true, env: { DISCORD_TOKEN: 'x', LLM_API_KEY: 'k', LLM_PROVIDER: 'gemni' } }),
    /LLM_PROVIDER "gemni" tidak dikenal/
  );
  assert.throws(() => loadConfig({ validate: true, env: { DISCORD_TOKEN: 'x' } }), /LLM_API_KEY/);
});

test('loadConfig(validate) - konfigurasi lengkap dinyatakan valid', () => {
  const c = loadConfig({ validate: true, env: { DISCORD_TOKEN: 'x', LLM_API_KEY: 'k1,k2' } });
  assert.equal(c.llmApiKeys.length, 2);
});

test('loadConfig - batas media: 0 berarti TANPA BATAS dan menjadi bawaan', () => {
  const unset = loadConfig({ validate: false, env: {} });
  assert.equal(unset.maxImageBytes, 0);
  assert.equal(unset.maxTotalImageBytes, 0);
  assert.equal(unset.maxFileBytes, 0);

  const explicitZero = loadConfig({ validate: false, env: { MAX_IMAGE_BYTES: '0', MAX_TOTAL_IMAGE_BYTES: '0', MAX_FILE_BYTES: '0' } });
  assert.equal(explicitZero.maxImageBytes, 0, '0 tidak boleh terjepit menjadi 1024');
  assert.equal(explicitZero.maxFileBytes, 0);

  const finite = loadConfig({ validate: false, env: { MAX_IMAGE_BYTES: '5242880', MAX_FILE_BYTES: '104857600' } });
  assert.equal(finite.maxImageBytes, 5242880);
  assert.equal(finite.maxFileBytes, 104857600);
});

test('loadConfig - trigger @mention murni: COMMAND_PREFIX lama diabaikan dengan peringatan', () => {
  const legacy = loadConfig({ validate: false, env: { COMMAND_PREFIX: '!chat' } });
  assert.equal(legacy.commandPrefix, '@mention');
  assert.ok(legacy.warnings.some((w) => /COMMAND_PREFIX/.test(w)));

  const plain = loadConfig({ validate: false, env: { COMMAND_PREFIX: '@mention' } });
  assert.equal(plain.commandPrefix, '@mention');
  assert.ok(!plain.warnings.some((w) => /COMMAND_PREFIX/.test(w)));
});

test('loadConfig - kunci baru bernilai wajar: anggaran inline, batas channel, jalur pedoman brand', () => {
  const cfg = loadConfig({ validate: false, env: {} });
  assert.equal(cfg.llmInlineBytes, 15 * 1024 * 1024);
  assert.equal(cfg.channelMaxConcurrent, 3);
  assert.equal(cfg.brandGuidelinePath, './brand/brand-guideline.json');
  assert.equal(cfg.brandAttachReferences, true);
  assert.ok(cfg.tempDir.includes('altair-media'));
  assert.equal(loadConfig({ validate: false, env: { LLM_INLINE_BYTES: '999999999' } }).llmInlineBytes, 19 * 1024 * 1024, 'dijepit ke batas aman muatan API');
});
