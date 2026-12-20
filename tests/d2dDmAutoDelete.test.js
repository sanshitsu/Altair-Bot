import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  D2D_DM_DELETE_DELAYS_MS,
  cancelD2DDmAutoDelete,
  processDueD2DDmDeletes,
  scheduleD2DDmAutoDelete,
} from '../src/services/d2dDmAutoDelete.js';

test('d2dDmAutoDelete - jadwal default OTP 5m, Overdue 5h, Recap 6h & eksekusi hapus persisten', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-dm-del-'));
  try {
    assert.equal(D2D_DM_DELETE_DELAYS_MS.otp, 5 * 60 * 1000);
    assert.equal(D2D_DM_DELETE_DELAYS_MS.overdue, 5 * 60 * 60 * 1000);
    assert.equal(D2D_DM_DELETE_DELAYS_MS.recap, 6 * 60 * 60 * 1000);

    const t0 = 1_700_000_000_000;
    scheduleD2DDmAutoDelete({ channelId: 'dm-1', messageId: 'msg-otp', kind: 'otp', now: t0, dataDir: tmpDir });
    scheduleD2DDmAutoDelete({ channelId: 'dm-2', messageId: 'msg-overdue', kind: 'overdue', now: t0, dataDir: tmpDir });
    scheduleD2DDmAutoDelete({ channelId: 'dm-3', messageId: 'msg-recap', kind: 'recap', now: t0, dataDir: tmpDir });
    scheduleD2DDmAutoDelete({ channelId: 'dm-4', messageId: 'msg-cancel', kind: 'recap', now: t0, dataDir: tmpDir });
    assert.equal(cancelD2DDmAutoDelete({ channelId: 'dm-4', messageId: 'msg-cancel', dataDir: tmpDir }), true);

    const deletedCalls = [];
    const fakeClient = {
      channels: {
        async fetch(chId) {
          return {
            id: chId,
            messages: {
              async delete(msgId) {
                if (msgId === 'msg-overdue') {
                  const err = new Error('Unknown Message');
                  err.code = 10008;
                  throw err;
                }
                deletedCalls.push({ chId, msgId });
              },
            },
          };
        },
      },
    };

    // Setelah 6 menit -> hanya OTP yang terhapus, Overdue & Recap tetap menunggu
    const pass1 = await processDueD2DDmDeletes(fakeClient, { dataDir: tmpDir, now: t0 + 6 * 60 * 1000, logger: { info() {}, warn() {} } });
    assert.equal(pass1.deleted, 1);
    assert.equal(pass1.remaining, 2);
    assert.deepEqual(deletedCalls, [{ chId: 'dm-1', msgId: 'msg-otp' }]);

    // Setelah 5 jam 1 menit -> Overdue (10008 already deleted) dibersihkan dari antrean, Recap tersisa 1
    const pass2 = await processDueD2DDmDeletes(fakeClient, { dataDir: tmpDir, now: t0 + 5 * 60 * 60 * 1000 + 60_000, logger: { info() {}, warn() {} } });
    assert.equal(pass2.checked, 1);
    assert.equal(pass2.remaining, 1);

    // Setelah 6 jam 1 menit -> Recap ikut terhapus, antrean kosong (0)
    const pass3 = await processDueD2DDmDeletes(fakeClient, { dataDir: tmpDir, now: t0 + 6 * 60 * 60 * 1000 + 60_000, logger: { info() {}, warn() {} } });
    assert.equal(pass3.deleted, 1);
    assert.equal(pass3.remaining, 0);
    assert.deepEqual(deletedCalls, [
      { chId: 'dm-1', msgId: 'msg-otp' },
      { chId: 'dm-3', msgId: 'msg-recap' },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
