import { logger } from '../utils/logger.js';

/**
 * Menyamarkan API key untuk ditampilkan/di-log: hanya 4 karakter terakhir yang terlihat.
 *
 * @param {string} key
 * @returns {string}
 */
export function maskKey(key) {
  if (!key) return 'kosong';
  if (key.length <= 8) return '••••';
  return `••••${key.slice(-4)}`;
}

/**
 * Pengelola API Key Pool (Round-Robin & Auto-Failover jika kuota habis / 429).
 *
 * Cooldown dapat bersifat global (mis. key ditolak) atau per-model (`scope`),
 * karena kuota gratis Gemini dihitung per model: key yang kena batas di model A
 * masih bisa dipakai di model B.
 */
export class KeyPoolManager {
  constructor(keys = []) {
    this.keys = keys.length > 0 ? [...keys] : [''];
    this.cursor = 0;
    this.cooldowns = new Map(); // key -> cooldown hingga (timestamp), berlaku untuk semua model
    this.scopedCooldowns = new Map(); // `${key}\u0000${scope}` -> cooldown hingga
  }

  setKeys(keys) {
    if (Array.isArray(keys) && keys.length > 0) {
      this.keys = [...keys];
      this.cursor = 0;
      this.cooldowns.clear();
      this.scopedCooldowns.clear();
    }
  }

  #scopedKey(key, scope) {
    return `${key}\u0000${scope}`;
  }

  #cooldownUntil(key, scope = null) {
    const global = this.cooldowns.get(key) || 0;
    const scoped = scope ? this.scopedCooldowns.get(this.#scopedKey(key, scope)) || 0 : 0;
    return Math.max(global, scoped);
  }

  isReady(key, scope = null, now = Date.now()) {
    return now >= this.#cooldownUntil(key, scope);
  }

  /**
   * Mengambil API key berikutnya yang siap pakai (bebas dari cooldown).
   * Jika semua key sedang cooldown, mengembalikan key yang paling cepat pulih
   * dengan `coolingDown: true` agar pemanggil bisa memutuskan langkah berikutnya.
   *
   * @param {string | null} [scope] Biasanya nama model
   */
  getNextKey(scope = null) {
    const now = Date.now();
    for (let i = 0; i < this.keys.length; i++) {
      const idx = (this.cursor + i) % this.keys.length;
      const key = this.keys[idx];
      if (this.isReady(key, scope, now)) {
        this.cursor = (idx + 1) % this.keys.length;
        return { key, index: idx, total: this.keys.length, coolingDown: false };
      }
    }

    let earliestIdx = 0;
    let earliestTime = Infinity;
    this.keys.forEach((key, idx) => {
      const until = this.#cooldownUntil(key, scope);
      if (until < earliestTime) {
        earliestTime = until;
        earliestIdx = idx;
      }
    });
    return { key: this.keys[earliestIdx], index: earliestIdx, total: this.keys.length, coolingDown: true };
  }

  hasReadyKey(scope = null) {
    const now = Date.now();
    return this.keys.some((key) => this.isReady(key, scope, now));
  }

  /** Sisa waktu (ms) hingga ada key yang siap; 0 jika sudah ada. */
  earliestReadyInMs(scope = null) {
    const now = Date.now();
    let min = Infinity;
    for (const key of this.keys) {
      min = Math.min(min, Math.max(0, this.#cooldownUntil(key, scope) - now));
    }
    return Number.isFinite(min) ? min : 0;
  }

  markCooldown(key, durationMs = 60000, scope = null) {
    if (!key) return;
    const until = Date.now() + durationMs;
    if (scope) {
      this.scopedCooldowns.set(this.#scopedKey(key, scope), until);
    } else {
      this.cooldowns.set(key, until);
    }
    logger.warn('API Key diistirahatkan sementara karena rate-limit/kuota/penolakan', {
      keySnippet: maskKey(key),
      scope: scope ?? 'semua model',
      cooldownSeconds: Math.round(durationMs / 1000),
      totalKeysInPool: this.keys.length,
    });
  }

  /**
   * @param {string | null} [scope] Jika diisi, status "siap" dihitung untuk model tersebut.
   */
  getStatus(scope = null) {
    const now = Date.now();
    let readyCount = 0;
    const keyDetails = this.keys.map((k, i) => {
      const until = this.#cooldownUntil(k, scope);
      const isReady = now >= until;
      if (isReady) readyCount++;
      return {
        index: i + 1,
        snippet: maskKey(k),
        status: isReady ? 'Siap' : `Cooldown (${Math.ceil((until - now) / 1000)} detik)`,
      };
    });
    return {
      totalKeys: this.keys.length,
      readyKeys: readyCount,
      keyDetails,
    };
  }
}
