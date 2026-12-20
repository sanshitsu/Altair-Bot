const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  detectKeyProvider,
  getPrimaryApiKey,
  resolveBotFolder,
} = require('../src/botEnv.cjs');

test('resolveBotFolder switches away from stale V3 path when launched from V5 dist/win-unpacked', () => {
  const v3 = path.resolve('D:\\Altair V3\\Altair');
  const v5 = path.resolve('D:\\V5\\Altair');
  const existing = new Set([
    path.join(v3, 'Altair.cmd').toLowerCase(),
    path.join(v3, 'package.json').toLowerCase(),
    path.join(v5, 'Altair.cmd').toLowerCase(),
    path.join(v5, 'package.json').toLowerCase(),
  ]);
  const existsSync = (p) => existing.has(path.resolve(p).toLowerCase());

  const resolved = resolveBotFolder({
    savedBotPath: v3,
    savedLauncherRoot: '',
    startDirs: [path.join(v5, 'altair-launcher', 'dist', 'win-unpacked')],
    existsSync,
  });

  assert.equal(resolved.botRoot.toLowerCase(), v5.toLowerCase());
  assert.equal(resolved.launcherRoot.toLowerCase(), v5.toLowerCase());
});

test('resolveBotFolder preserves manual selection made from the same launcher root', () => {
  const v5 = path.resolve('D:\\V5\\Altair');
  const custom = path.resolve('D:\\Custom\\Altair');
  const existing = new Set([
    path.join(v5, 'Altair.cmd').toLowerCase(),
    path.join(v5, 'package.json').toLowerCase(),
    path.join(custom, 'Altair.cmd').toLowerCase(),
    path.join(custom, 'package.json').toLowerCase(),
  ]);
  const existsSync = (p) => existing.has(path.resolve(p).toLowerCase());

  const resolved = resolveBotFolder({
    savedBotPath: custom,
    savedLauncherRoot: v5,
    startDirs: [path.join(v5, 'altair-launcher', 'dist', 'win-unpacked')],
    existsSync,
  });

  assert.equal(resolved.botRoot.toLowerCase(), custom.toLowerCase());
  assert.equal(resolved.launcherRoot.toLowerCase(), v5.toLowerCase());
});

test('getPrimaryApiKey respects provider-specific key when LLM_PROVIDER switches to groq', () => {
  const geminiKey = 'AQ.' + 'A'.repeat(45);
  const groqKey = 'gsk_' + 'B'.repeat(45);
  const envText = `LLM_PROVIDER=groq\nLLM_API_KEY=${geminiKey}\nGROQ_API_KEY=${groqKey}\n`;

  const picked = getPrimaryApiKey(envText);
  assert.equal(picked.source, 'GROQ_API_KEY');
  assert.equal(picked.value, groqKey);
  assert.equal(detectKeyProvider(picked.value), 'groq');
});
