import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { LlmError, LlmErrorKind, UserFacingError } from '../src/errors.js';
import { switchModel } from '../src/handlers/modelSwitch.js';
import { setActiveModel } from '../src/services/llm.js';

test('switchModel - nama tidak valid ditolak tanpa menguji model', async () => {
  let verified = false;
  const result = await switchModel('rm -rf /', { verify: async () => { verified = true; return { ok: true }; } });

  assert.equal(result.ok, false);
  assert.match(result.text, /Nama model tidak valid/);
  assert.equal(verified, false);
});

test('switchModel - model gagal uji TIDAK diaktifkan; model lama dipertahankan', async () => {
  let activated = false;
  const result = await switchModel('model-ngawur-1', {
    verify: async () => ({ ok: false, error: new LlmError('x', { kind: LlmErrorKind.NOT_FOUND }) }),
    activate: () => {
      activated = true;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(activated, false);
  assert.ok(result.text.includes(config.llmModel));
  assert.match(result.text, /gagal pengujian/);
});

test('switchModel - model lulus uji diaktifkan', async () => {
  const result = await switchModel('model-baik-2', {
    verify: async (name) => ({ ok: name === 'model-baik-2' }),
    activate: (name) => name,
  });
  assert.equal(result.ok, true);
  assert.match(result.text, /model-baik-2/);
});

test('setActiveModel - memvalidasi nama (celah lama: sembarang string diterima) dan mengembalikan model aktif', () => {
  const before = config.llmModel;
  const beforeQc = config.llmQcModel;
  try {
    assert.throws(() => setActiveModel('nama dengan spasi'), UserFacingError);
    assert.throws(() => setActiveModel('x'.repeat(200)), UserFacingError);
    assert.equal(config.llmModel, before, 'model tidak berubah setelah penolakan');

    assert.equal(setActiveModel('  gemini-3.5-flash-lite  '), 'gemini-3.5-flash-lite');
    assert.equal(
      config.llmQcModel,
      config.llmQcModelExplicit ? beforeQc : 'gemini-3.5-flash-lite',
      'pilihan /model juga dipakai QC kecuali LLM_QC_MODEL ditetapkan eksplisit'
    );
    assert.equal(setActiveModel(undefined), 'gemini-3.5-flash-lite', 'input bukan string = tidak mengubah apa pun');
  } finally {
    config.llmModel = before;
    config.llmQcModel = beforeQc;
  }
});

test('switchModel - mendukung pergantian mode Antigravity (mode:direct/auto) dan validasi CLI', async () => {
  const prevEnabled = config.antigravityEnabled;
  const prevMode = config.antigravityMode;
  try {
    config.antigravityEnabled = false;
    const disabledRes = await switchModel('mode:direct');
    assert.equal(disabledRes.ok, false);
    assert.match(disabledRes.text, /nonaktif/);

    config.antigravityEnabled = true;
    const invalidMode = await switchModel('mode:turbo');
    assert.equal(invalidMode.ok, false);
    assert.match(invalidMode.text, /tidak dikenal/);

    const noCli = await switchModel('mode:direct', {
      checkAntigravity: async () => ({ available: false }),
    });
    assert.equal(noCli.ok, false);
    assert.match(noCli.text, /tidak terdeteksi/);

    const okDirect = await switchModel('mode:direct', {
      checkAntigravity: async () => ({ available: true }),
    });
    assert.equal(okDirect.ok, true);
    assert.equal(okDirect.target, 'antigravity-mode');
    assert.equal(config.antigravityMode, 'direct');

    const okAuto = await switchModel('mode:auto');
    assert.equal(okAuto.ok, true);
    assert.equal(config.antigravityMode, 'auto');
  } finally {
    config.antigravityEnabled = prevEnabled;
    config.antigravityMode = prevMode;
  }
});

test('switchModel - mendukung pergantian model Gemini Pro AI (antigravity:<model> & default)', async () => {
  const prevEnabled = config.antigravityEnabled;
  const prevModel = config.antigravityModel;
  try {
    config.antigravityEnabled = true;
    config.antigravityModel = '';

    const failed = await switchModel('antigravity:model-rusak', {
      verifyAntigravity: async () => ({ ok: false, error: new Error('tidak didukung') }),
    });
    assert.equal(failed.ok, false);
    assert.match(failed.text, /gagal pengujian/);
    assert.equal(config.antigravityModel, '');

    const okSpecific = await switchModel('antigravity:gemini-3-pro', {
      verifyAntigravity: async (name) => ({ ok: name === 'gemini-3-pro' }),
    });
    assert.equal(okSpecific.ok, true);
    assert.equal(okSpecific.target, 'antigravity-model');
    assert.equal(config.antigravityModel, 'gemini-3-pro');

    const okDefault = await switchModel('antigravity:default', {
      verifyAntigravity: async () => ({ ok: true }),
    });
    assert.equal(okDefault.ok, true);
    assert.equal(config.antigravityModel, '');
    assert.match(okDefault.text, /bawaan akun/);
  } finally {
    config.antigravityEnabled = prevEnabled;
    config.antigravityModel = prevModel;
  }
});
