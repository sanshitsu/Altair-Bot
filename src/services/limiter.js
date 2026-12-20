import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Pembatas permintaan terpadu untuk SEMUA jalur (mention, slash command, menu konteks, tombol).
 *
 * `tryAcquire` bersifat sinkron sehingga pemeriksaan dan pemesanan slot terjadi dalam satu langkah
 * (tidak ada celah race condition antar `await`). Setiap slot memiliki timer pengaman: jika
 * `release()` tidak pernah dipanggil (mis. promise macet), slot dilepas paksa agar Altair tidak
 * "diam selamanya" karena slot bocor.
 */
export class RequestLimiter {
  /**
   * @param {{
   *   cooldownMs: number, maxConcurrent: number, maxPerChannel?: number,
   *   maxHoldMs?: number, now?: () => number
   * }} options `maxPerChannel` = 0 menonaktifkan batas per channel.
   */
  constructor({ cooldownMs, maxConcurrent, maxPerChannel = 0, maxHoldMs = 120000, maxQueueSize = 12, now = Date.now }) {
    this.cooldownMs = cooldownMs;
    this.maxConcurrent = maxConcurrent;
    this.maxPerChannel = maxPerChannel;
    this.maxHoldMs = maxHoldMs;
    this.maxQueueSize = maxQueueSize;
    this.now = now;
    this.lastStart = new Map();
    this.active = new Map();
    this.channelActive = new Map();
    this.waitQueue = [];
  }

  get activeCount() {
    return this.active.size;
  }

  get queuedCount() {
    return this.waitQueue.length;
  }

  /** Melepas slot milik pengguna (dan hitungan channel-nya) bila masih entri yang sama. */
  #free(userKey, entry) {
    if (this.active.get(userKey) !== entry) return;
    this.active.delete(userKey);
    if (entry.channelKey) {
      const remaining = (this.channelActive.get(entry.channelKey) ?? 1) - 1;
      if (remaining > 0) this.channelActive.set(entry.channelKey, remaining);
      else this.channelActive.delete(entry.channelKey);
    }
    this.#drainQueue();
  }

  #drainQueue() {
    if (this.waitQueue.length === 0) return;
    for (let i = 0; i < this.waitQueue.length; i++) {
      const waiter = this.waitQueue[i];
      const slot = this.tryAcquire({ userKey: waiter.userKey, channelKey: waiter.channelKey });
      if (slot.ok || slot.reason === 'busy' || slot.reason === 'cooldown') {
        this.waitQueue.splice(i, 1);
        i--;
        clearTimeout(waiter.timer);
        waiter.resolve(slot);
      }
    }
  }

  /**
   * @param {{ userKey: string, channelKey?: string | null }} params
   * @returns {{ ok: true, release: (opts?: { refundCooldown?: boolean }) => void }
   *   | { ok: false, reason: 'busy' | 'cooldown' | 'channel' | 'full', retryAfterMs: number }}
   */
  tryAcquire({ userKey, channelKey = null }) {
    const now = this.now();

    if (this.active.has(userKey)) {
      return { ok: false, reason: 'busy', retryAfterMs: 0 };
    }

    const elapsed = now - (this.lastStart.get(userKey) ?? 0);
    if (this.cooldownMs > 0 && elapsed < this.cooldownMs) {
      return { ok: false, reason: 'cooldown', retryAfterMs: this.cooldownMs - elapsed };
    }

    if (channelKey && this.maxPerChannel > 0 && (this.channelActive.get(channelKey) ?? 0) >= this.maxPerChannel) {
      return { ok: false, reason: 'channel', retryAfterMs: 0 };
    }

    if (this.active.size >= this.maxConcurrent) {
      return { ok: false, reason: 'full', retryAfterMs: 0 };
    }

    this.lastStart.set(userKey, now);

    const entry = { timer: null, channelKey };
    entry.timer = setTimeout(() => {
      if (this.active.get(userKey) === entry) {
        this.#free(userKey, entry);
        logger.warn('Slot permintaan dilepas paksa karena tertahan terlalu lama', {
          userKey,
          heldMs: this.maxHoldMs,
        });
      }
    }, this.maxHoldMs);
    entry.timer.unref?.();
    this.active.set(userKey, entry);
    if (channelKey) this.channelActive.set(channelKey, (this.channelActive.get(channelKey) ?? 0) + 1);

    let released = false;
    return {
      ok: true,
      release: ({ refundCooldown = false } = {}) => {
        if (released) return;
        released = true;
        clearTimeout(entry.timer);
        this.#free(userKey, entry);
        if (refundCooldown) this.lastStart.delete(userKey);
      },
    };
  }

  /**
   * Versi antrean singkat (FIFO) untuk meredam lonjakan request hampir bersamaan dari member berbeda.
   * Permintaan duplikat dari user yang sama (`busy`/`cooldown`) tetap langsung ditolak tanpa mengantre.
   */
  async acquire({ userKey, channelKey = null, maxWaitMs = 0 }) {
    const immediate = this.tryAcquire({ userKey, channelKey });
    if (
      immediate.ok ||
      maxWaitMs <= 0 ||
      immediate.reason === 'busy' ||
      immediate.reason === 'cooldown' ||
      this.waitQueue.length >= this.maxQueueSize
    ) {
      return immediate;
    }

    return new Promise((resolve) => {
      const waiter = {
        userKey,
        channelKey,
        resolve,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const index = this.waitQueue.indexOf(waiter);
        if (index >= 0) this.waitQueue.splice(index, 1);
        resolve(this.tryAcquire({ userKey, channelKey }));
      }, maxWaitMs);
      waiter.timer.unref?.();
      this.waitQueue.push(waiter);
    });
  }

  /** Membuang catatan cooldown yang sudah lewat agar Map tidak membengkak. */
  sweep() {
    const now = this.now();
    const horizon = Math.max(this.cooldownMs, 60000);
    for (const [key, startedAt] of this.lastStart) {
      if (!this.active.has(key) && now - startedAt > horizon) {
        this.lastStart.delete(key);
      }
    }
  }
}

export const limiter = new RequestLimiter({
  cooldownMs: config.chatCooldownMs,
  maxConcurrent: config.maxConcurrentRequests,
  maxPerChannel: config.channelMaxConcurrent,
  maxHoldMs: config.llmTimeoutMs + config.llmUploadTimeoutMs + 60000,
});

const sweepTimer = setInterval(() => limiter.sweep(), 60000);
sweepTimer.unref?.();
