import { randomBytes } from 'node:crypto';

/**
 * Penyimpanan sementara konteks sebuah jawaban, supaya tombol interaktif
 * ("Checklist Revisi") dapat bekerja tanpa menyimpan data apa pun di customId Discord.
 * Dilengkapi TTL dan batas jumlah entri agar memori tidak membengkak.
 */
export class ReplyStore {
  constructor({ ttlMs = 30 * 60 * 1000, maxEntries = 200, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  /** @returns {string} token pendek yang aman dipakai di customId */
  put(entry) {
    const token = randomBytes(6).toString('base64url');
    this.entries.set(token, { ...entry, createdAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
    return token;
  }

  get(token) {
    const entry = this.entries.get(token);
    if (!entry) return null;
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(token);
      return null;
    }
    return entry;
  }

  delete(token) {
    return this.entries.delete(token);
  }

  sweep() {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (now - entry.createdAt > this.ttlMs) this.entries.delete(token);
    }
  }
}

export const replyStore = new ReplyStore();

const sweepTimer = setInterval(() => replyStore.sweep(), 5 * 60 * 1000);
sweepTimer.unref?.();
