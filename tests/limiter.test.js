import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestLimiter } from '../src/services/limiter.js';

function makeLimiter(overrides = {}) {
  let clock = 10_000;
  const limiter = new RequestLimiter({ cooldownMs: 2000, maxConcurrent: 2, maxHoldMs: 60_000, now: () => clock, ...overrides });
  return { limiter, advance: (ms) => (clock += ms) };
}

test('Limiter - permintaan kedua dari pengguna yang sama saat masih berjalan ditolak (busy)', () => {
  const { limiter } = makeLimiter();
  const first = limiter.tryAcquire({ userKey: 'g:u1' });
  const second = limiter.tryAcquire({ userKey: 'g:u1' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'busy');
  first.release();
});

test('Limiter - dua permintaan serentak: pemeriksaan & pemesanan atomik (tanpa race condition)', async () => {
  const { limiter } = makeLimiter();
  const results = await Promise.all([1, 2, 3, 4].map(async () => limiter.tryAcquire({ userKey: 'g:u1' })));

  assert.equal(results.filter((r) => r.ok).length, 1);
  results.find((r) => r.ok).release();
});

test('Limiter - cooldown dihitung dari awal permintaan dan berlalu seiring waktu', () => {
  const { limiter, advance } = makeLimiter();
  limiter.tryAcquire({ userKey: 'g:u1' }).release();

  const early = limiter.tryAcquire({ userKey: 'g:u1' });
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'cooldown');
  assert.ok(early.retryAfterMs > 0 && early.retryAfterMs <= 2000);

  advance(2500);
  assert.equal(limiter.tryAcquire({ userKey: 'g:u1' }).ok, true);
});

test('Limiter - cooldown 0 menonaktifkan jeda', () => {
  const { limiter } = makeLimiter({ cooldownMs: 0 });
  limiter.tryAcquire({ userKey: 'u' }).release();
  assert.equal(limiter.tryAcquire({ userKey: 'u' }).ok, true);
});

test('Limiter - kapasitas global penuh', () => {
  const { limiter } = makeLimiter({ maxConcurrent: 2, cooldownMs: 0 });
  const a = limiter.tryAcquire({ userKey: 'a' });
  const b = limiter.tryAcquire({ userKey: 'b' });
  const c = limiter.tryAcquire({ userKey: 'c' });

  assert.equal(c.ok, false);
  assert.equal(c.reason, 'full');
  assert.equal(limiter.activeCount, 2);

  a.release();
  assert.equal(limiter.tryAcquire({ userKey: 'c' }).ok, true);
  b.release();
});

test('Limiter - release idempotent dan refundCooldown mengembalikan jatah', () => {
  const { limiter } = makeLimiter();
  const slot = limiter.tryAcquire({ userKey: 'u' });
  slot.release({ refundCooldown: true });
  slot.release();

  assert.equal(limiter.activeCount, 0);
  assert.equal(limiter.tryAcquire({ userKey: 'u' }).ok, true);
});

test('Limiter - timer pengaman melepas slot yang bocor (promise macet)', async () => {
  const { limiter } = makeLimiter({ maxHoldMs: 30, cooldownMs: 0 });
  const leaked = limiter.tryAcquire({ userKey: 'u' });
  assert.equal(leaked.ok, true);

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(limiter.activeCount, 0);

  const fresh = limiter.tryAcquire({ userKey: 'u' });
  assert.equal(fresh.ok, true);

  // release() lama yang terlambat tidak boleh membebaskan slot milik permintaan baru
  leaked.release();
  assert.equal(limiter.activeCount, 1);
  fresh.release();
});

test('Limiter - sweep membuang catatan cooldown yang sudah lewat', () => {
  const { limiter, advance } = makeLimiter({ cooldownMs: 1000 });
  limiter.tryAcquire({ userKey: 'u' }).release();
  advance(10 * 60 * 1000);
  limiter.sweep();
  assert.equal(limiter.lastStart.size, 0);
});

test('Limiter - batas per channel: permintaan di atas kuota channel ditolak, channel lain tetap berjalan', () => {
  const { limiter } = makeLimiter({ maxConcurrent: 10, maxPerChannel: 2, cooldownMs: 0 });
  const a = limiter.tryAcquire({ userKey: 'g:u1', channelKey: 'g:c1' });
  const b = limiter.tryAcquire({ userKey: 'g:u2', channelKey: 'g:c1' });
  const c = limiter.tryAcquire({ userKey: 'g:u3', channelKey: 'g:c1' });
  const other = limiter.tryAcquire({ userKey: 'g:u4', channelKey: 'g:c2' });

  assert.equal(a.ok && b.ok, true);
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'channel');
  assert.equal(other.ok, true);

  a.release();
  const retry = limiter.tryAcquire({ userKey: 'g:u3', channelKey: 'g:c1' });
  assert.equal(retry.ok, true, 'slot channel kembali tersedia setelah dilepas');
  [b, other, retry].forEach((s) => s.release());
  assert.equal(limiter.channelActive.size, 0, 'hitungan channel dibersihkan');
});

test('Limiter - batas per channel nonaktif bila maxPerChannel = 0, dan pelepasan paksa ikut membebaskan channel', async () => {
  const { limiter } = makeLimiter({ maxConcurrent: 10, maxPerChannel: 0, cooldownMs: 0 });
  const slots = [1, 2, 3, 4].map((i) => limiter.tryAcquire({ userKey: `g:u${i}`, channelKey: 'g:c1' }));
  assert.ok(slots.every((s) => s.ok));
  slots.forEach((s) => s.release());

  const forced = makeLimiter({ maxConcurrent: 10, maxPerChannel: 1, cooldownMs: 0, maxHoldMs: 20 });
  assert.equal(forced.limiter.tryAcquire({ userKey: 'g:u1', channelKey: 'g:c1' }).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(forced.limiter.tryAcquire({ userKey: 'g:u2', channelKey: 'g:c1' }).ok, true, 'timer pengaman membebaskan kuota channel');
});

test('Limiter.acquire - mengantre FIFO untuk lonjakan member berbeda dan segera jalan saat slot bebas', async () => {
  const { limiter } = makeLimiter({ maxConcurrent: 1, cooldownMs: 0 });
  const first = await limiter.acquire({ userKey: 'g:u1', maxWaitMs: 500 });
  assert.equal(first.ok, true);

  let secondResolved = false;
  const secondPromise = limiter.acquire({ userKey: 'g:u2', maxWaitMs: 500 }).then((slot) => {
    secondResolved = true;
    return slot;
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(secondResolved, false);
  assert.equal(limiter.queuedCount, 1);

  first.release();
  const second = await secondPromise;
  assert.equal(second.ok, true);
  assert.equal(limiter.queuedCount, 0);
  second.release();
});
