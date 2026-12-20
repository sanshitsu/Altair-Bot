import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Memangkas riwayat dengan jendela geser (sliding window):
 * 1. paling banyak `maxMessages` pesan terakhir,
 * 2. total karakter tidak melebihi `maxChars` (pesan terlama dibuang lebih dulu),
 * 3. riwayat selalu diawali pesan `user` (agar valid untuk semua provider).
 *
 * @param {Array<{ role: string, text: string }>} messages
 * @param {{ maxMessages: number, maxChars: number }} limits
 */
export function trimMessages(messages, { maxMessages, maxChars }) {
  if (maxMessages <= 0) return [];

  const list = messages.length > maxMessages ? messages.slice(-maxMessages) : [...messages];
  let total = list.reduce((sum, m) => sum + m.text.length, 0);

  while (list.length > 1 && total > maxChars) {
    total -= list[0].text.length;
    list.shift();
  }
  while (list.length > 0 && list[0].role !== 'user') {
    list.shift();
  }

  return list;
}

/**
 * Penyimpanan riwayat percakapan di memori.
 * - scope "user"    : kunci `guild:channel:user` (memori pribadi per channel)
 * - scope "channel" : kunci `guild:channel`      (memori bersama satu channel)
 * Dilengkapi TTL, batas karakter, dan batas jumlah sesi (LRU) agar memori tidak membengkak.
 */
export class SessionStore {
  /**
   * @param {{
   *   maxMessages: number, ttlMs: number, maxChars: number, maxSessions: number,
   *   maxTopicChars?: number,
   *   scope?: 'user' | 'channel', onChange?: (() => void) | null, now?: () => number
   * }} options
   */
  constructor({
    maxMessages,
    ttlMs,
    maxChars,
    maxSessions,
    maxTopicChars = Math.min(6000, Math.max(1000, Math.floor(maxChars / 2))),
    scope = 'user',
    onChange = null,
    now = Date.now,
  }) {
    this.maxMessages = maxMessages;
    this.ttlMs = ttlMs;
    this.maxChars = maxChars;
    this.maxSessions = maxSessions;
    this.maxTopicChars = maxTopicChars;
    this.scope = scope;
    this.onChange = onChange;
    this.now = now;
    /** @type {Map<string, { messages: Array<{ role: string, text: string, author?: string }>, topicMessages: Array<{ role: string, text: string, author?: string }>, updatedAt: number }>} */
    this.sessions = new Map();
    /** @type {Map<string, { messages: Array<{ role: string, text: string, messageId?: string }>, updatedAt: number }>} */
    this.channelMessages = new Map();
  }

  keyFor(guildId, channelId, userId) {
    const guild = guildId ?? 'dm';
    return this.scope === 'channel' ? `${guild}:${channelId}` : `${guild}:${channelId}:${userId}`;
  }

  channelKeyFor(guildId, channelId) {
    return `${guildId ?? 'dm'}:${channelId}`;
  }

  #capText(text) {
    const cap = Math.max(500, Math.floor(this.maxChars / 3));
    const value = String(text ?? '');
    return value.length > cap ? `${value.slice(0, cap)}…` : value;
  }

  #topicSpeaker(message) {
    return message.role === 'assistant'
      ? 'Altair'
      : `Pengirim${message.author ? ` ${message.author}` : ''}`;
  }

  #topicMemoryLength(messages) {
    return messages.reduce((total, message, index) => (
      total + (index > 0 ? 2 : 0) + this.#topicSpeaker(message).length + 3 + message.text.length
    ), 0);
  }

  #trimTopicMessages(messages) {
    if (this.maxTopicChars <= 0) return [];
    const result = [...messages];
    while (result.length > 0 && this.#topicMemoryLength(result) > this.maxTopicChars) {
      if (result.length === 1) {
        const text = result[0].text;
        const availableText = Math.max(0, this.maxTopicChars - this.#topicSpeaker(result[0]).length - 3);
        if (availableText <= 1) {
          result[0].text = text.slice(-availableText);
        } else {
          const partLength = Math.floor((availableText - 1) / 2);
          result[0].text = `${text.slice(0, partLength)}…${text.slice(-partLength)}`;
        }
        if (availableText === 0) result.pop();
        break;
      }
      result.shift();
    }
    return result;
  }

  /** @returns {Array<{ role: 'user' | 'assistant', text: string }>} */
  get(guildId, channelId, userId) {
    const key = this.keyFor(guildId, channelId, userId);
    const session = this.sessions.get(key);
    if (!session) return [];

    if (this.now() - session.updatedAt > this.ttlMs) {
      this.sessions.delete(key);
      this.onChange?.();
      logger.debug('Sesi kedaluwarsa dibersihkan', { guildId, channelId, userId });
      return [];
    }

    this.sessions.delete(key);
    this.sessions.set(key, session);
    return session.messages.map((m) => ({
      role: m.role,
      text: this.scope === 'channel' && m.role === 'user' && m.author ? `${m.author}: ${m.text}` : m.text,
    }));
  }

  /** Mengambil percakapan lama yang telah keluar dari jendela aktif, selama sesi belum kedaluwarsa. */
  getTopicMemory(guildId, channelId, userId) {
    const key = this.keyFor(guildId, channelId, userId);
    const session = this.sessions.get(key);
    if (!session) return '';

    if (this.now() - session.updatedAt > this.ttlMs) {
      this.sessions.delete(key);
      this.onChange?.();
      logger.debug('Memori topik kedaluwarsa dibersihkan', { guildId, channelId, userId });
      return '';
    }

    this.sessions.delete(key);
    this.sessions.set(key, session);
    return (session.topicMessages ?? [])
      .map((message) => `[${this.#topicSpeaker(message)}]\n${message.text}`)
      .join('\n\n');
  }

  /** @param {{ role: 'user' | 'assistant', text: string, author?: string }} message */
  add(guildId, channelId, userId, message) {
    if (this.maxMessages <= 0) return;
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') {
      throw new TypeError('Pesan sesi harus memiliki role user/assistant dan text berupa string.');
    }

    const key = this.keyFor(guildId, channelId, userId);
    const now = this.now();
    let session = this.sessions.get(key);
    if (!session || now - session.updatedAt > this.ttlMs) {
      session = { messages: [], topicMessages: [], updatedAt: now };
    }

    session.topicMessages ??= [];
    const pendingMessages = [...session.messages, {
      role: message.role,
      text: this.#capText(message.text),
      ...(message.author ? { author: message.author } : {}),
    }];
    session.messages = trimMessages(pendingMessages, { maxMessages: this.maxMessages, maxChars: this.maxChars });
    const archivedCount = pendingMessages.length - session.messages.length;
    if (archivedCount > 0) {
      session.topicMessages = this.#trimTopicMessages([
        ...session.topicMessages,
        ...pendingMessages.slice(0, archivedCount),
      ]);
    }
    session.updatedAt = now;

    // Segarkan urutan (LRU) lalu pangkas sesi tertua bila melebihi batas
    this.sessions.delete(key);
    this.sessions.set(key, session);
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      this.sessions.delete(oldestKey);
    }

    this.onChange?.();
  }

  /** Menyimpan konteks sistem tingkat channel tanpa mencampurnya ke sesi pribadi pengguna. */
  addChannelMessage(guildId, channelId, message) {
    if (this.maxMessages <= 0) return;
    if (!message || message.role !== 'assistant' || typeof message.text !== 'string') {
      throw new TypeError('Pesan channel harus memiliki role assistant dan text berupa string.');
    }

    const key = this.channelKeyFor(guildId, channelId);
    const now = this.now();
    let session = this.channelMessages.get(key);
    if (!session || now - session.updatedAt > this.ttlMs) {
      session = { messages: [], updatedAt: now };
    }

    session.messages.push({
      role: message.role,
      text: this.#capText(message.text),
      ...(message.messageId ? { messageId: message.messageId } : {}),
    });

    while (session.messages.length > this.maxMessages) session.messages.shift();
    let totalChars = session.messages.reduce((total, item) => total + item.text.length, 0);
    while (session.messages.length > 1 && totalChars > this.maxChars) {
      totalChars -= session.messages.shift().text.length;
    }

    session.updatedAt = now;
    this.channelMessages.delete(key);
    this.channelMessages.set(key, session);
    while (this.channelMessages.size > this.maxSessions) {
      this.channelMessages.delete(this.channelMessages.keys().next().value);
    }
    this.onChange?.();
  }

  getChannelMessages(guildId, channelId) {
    const key = this.channelKeyFor(guildId, channelId);
    const session = this.channelMessages.get(key);
    if (!session) return [];

    if (this.now() - session.updatedAt > this.ttlMs) {
      this.channelMessages.delete(key);
      this.onChange?.();
      return [];
    }

    return session.messages.map((message) => ({ ...message }));
  }

  reset(guildId, channelId, userId) {
    const removed = this.sessions.delete(this.keyFor(guildId, channelId, userId));
    if (removed) this.onChange?.();
    return removed;
  }

  /** Membersihkan seluruh sesi kedaluwarsa. @returns {number} jumlah yang dibuang */
  sweep() {
    const now = this.now();
    let cleaned = 0;
    for (const [key, session] of this.sessions) {
      if (now - session.updatedAt > this.ttlMs) {
        this.sessions.delete(key);
        cleaned++;
      }
    }
    for (const [key, session] of this.channelMessages) {
      if (now - session.updatedAt > this.ttlMs) {
        this.channelMessages.delete(key);
        cleaned++;
      }
    }
    if (cleaned > 0) this.onChange?.();
    return cleaned;
  }

  clear() {
    this.sessions.clear();
    this.channelMessages.clear();
    this.onChange?.();
  }

  stats() {
    let messages = 0;
    for (const session of this.sessions.values()) {
      messages += session.messages.length + (session.topicMessages?.length ?? 0);
    }
    for (const session of this.channelMessages.values()) messages += session.messages.length;
    return { sessions: this.sessions.size, messages, scope: this.scope };
  }

  serialize() {
    return {
      version: 3,
      savedAt: this.now(),
      sessions: [...this.sessions.entries()],
      channelMessages: [...this.channelMessages.entries()],
    };
  }

  /** @returns {number} jumlah sesi yang dipulihkan */
  restore(data) {
    if (this.maxMessages <= 0 || !data || ![1, 2, 3].includes(data.version) || !Array.isArray(data.sessions)) return 0;

    const now = this.now();
    let restored = 0;
    for (const entry of data.sessions) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, session] = entry;
      if (typeof key !== 'string' || !session || !Array.isArray(session.messages)) continue;
      if (!Number.isFinite(session.updatedAt) || session.updatedAt > now || now - session.updatedAt > this.ttlMs) continue;

      const importedMessages = session.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
        .map((m) => ({
          role: m.role,
          text: this.#capText(m.text),
          ...(typeof m.author === 'string' ? { author: this.#capText(m.author) } : {}),
        }));
      const messages = trimMessages(importedMessages, { maxMessages: this.maxMessages, maxChars: this.maxChars });
      const topicMessages = this.#trimTopicMessages([
        ...(Array.isArray(session.topicMessages)
          ? session.topicMessages
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
            .map((m) => ({
              role: m.role,
              text: this.#capText(m.text),
              ...(typeof m.author === 'string' ? { author: this.#capText(m.author) } : {}),
            }))
          : []),
        ...importedMessages.slice(0, importedMessages.length - messages.length),
      ]);
      if (messages.length === 0 && topicMessages.length === 0) continue;

      this.sessions.set(key, { messages, topicMessages, updatedAt: session.updatedAt });
      restored++;
    }

    if (data.version >= 2 && Array.isArray(data.channelMessages)) {
      for (const entry of data.channelMessages) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, session] = entry;
        if (typeof key !== 'string' || !session || !Array.isArray(session.messages)) continue;
        if (!Number.isFinite(session.updatedAt) || session.updatedAt > now || now - session.updatedAt > this.ttlMs) continue;

        const messages = session.messages
          .filter((message) => message?.role === 'assistant' && typeof message.text === 'string')
          .map((message) => ({
            role: 'assistant',
            text: this.#capText(message.text),
            ...(typeof message.messageId === 'string' ? { messageId: message.messageId } : {}),
          }))
          .slice(-this.maxMessages);
        if (messages.length === 0) continue;
        let totalChars = messages.reduce((total, message) => total + message.text.length, 0);
        while (messages.length > 1 && totalChars > this.maxChars) {
          totalChars -= messages.shift().text.length;
        }

        this.channelMessages.set(key, { messages, updatedAt: session.updatedAt });
      }
    }

    while (this.sessions.size > this.maxSessions) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
    while (this.channelMessages.size > this.maxSessions) {
      this.channelMessages.delete(this.channelMessages.keys().next().value);
    }
    return restored;
  }
}

/** Menyimpan isi store ke file secara atomik (tulis ke file sementara, lalu rename). */
export async function saveStoreToFile(store, file) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(store.serialize()), 'utf-8');
    await fs.promises.rename(tmp, file);
  } catch (error) {
    try {
      await fs.promises.unlink(tmp);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        logger.warn('Gagal membersihkan berkas sementara memori', { path: tmp, error: cleanupError.message });
      }
    }
    throw error;
  }
}

/** Memuat isi store dari file. Mengembalikan jumlah sesi yang dipulihkan (0 jika file tidak ada/rusak). */
export function loadStoreFromFile(store, file) {
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    return store.restore(JSON.parse(raw));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('Gagal memuat riwayat sesi dari disk (diabaikan)', { error: err.message });
    }
    return 0;
  }
}

// ── Store bawaan Altair (dikonfigurasi dari .env) ───────────────────────────────────────────────
const sessionFile = () => path.join(config.dataDir, 'sessions.json');
let persistTimer = null;
let persistQueue = Promise.resolve();

function schedulePersist() {
  if (!config.sessionPersist || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushSessions();
  }, 2000);
  persistTimer.unref?.();
}

export const sessionStore = new SessionStore({
  maxMessages: config.sessionMaxMessages,
  ttlMs: config.sessionTtlMs,
  maxChars: config.sessionMaxChars,
  maxSessions: config.sessionMaxSessions,
  maxTopicChars: Math.min(1800, Math.max(600, Math.floor(config.sessionMaxChars / 3))),
  scope: config.sessionScope,
  onChange: schedulePersist,
});

/** Menulis riwayat sesi ke disk (hanya bila SESSION_PERSIST=true). */
export async function flushSessions() {
  if (!config.sessionPersist) return false;
  const startedAt = performance.now();
  const save = persistQueue.then(() => saveStoreToFile(sessionStore, sessionFile()));
  persistQueue = save.catch(() => {});
  try {
    await save;
    logger.info('Persistensi sesi selesai', { durationMs: performance.now() - startedAt });
    return true;
  } catch (err) {
    logger.warn('Gagal menyimpan riwayat sesi ke disk', { error: err.message });
    return false;
  }
}

/** Memulihkan riwayat sesi dari disk saat Altair dinyalakan (hanya bila SESSION_PERSIST=true). */
export function loadSessionsFromDisk() {
  if (!config.sessionPersist) return 0;
  return loadStoreFromFile(sessionStore, sessionFile());
}

/**
 * Mengambil riwayat percakapan di channel tertentu.
 *
 * @returns {Array<{ role: 'user' | 'assistant', text: string }>}
 */
export function getSession(guildId, channelId, userId) {
  return sessionStore.get(guildId, channelId, userId);
}

/** Mengambil arsip topik sesi yang masih berada dalam TTL aktif. */
export function getTopicMemory(guildId, channelId, userId) {
  return sessionStore.getTopicMemory(guildId, channelId, userId);
}

/** Menambahkan pesan ke sesi (dengan pemangkasan otomatis). */
export function addMessage(guildId, channelId, userId, message) {
  sessionStore.add(guildId, channelId, userId, message);
}

/** Menyimpan pesan assistant tingkat channel, misalnya pengingat terjadwal. */
export function addChannelMessage(guildId, channelId, message) {
  sessionStore.addChannelMessage(guildId, channelId, message);
}

/** Mengambil konteks assistant tingkat channel yang masih berlaku. */
export function getChannelMessages(guildId, channelId) {
  return sessionStore.getChannelMessages(guildId, channelId);
}

/** Menghapus sesi. @returns {boolean} true jika ada sesi yang dihapus */
export function resetSession(guildId, channelId, userId) {
  return sessionStore.reset(guildId, channelId, userId);
}

export function getSessionStats() {
  return sessionStore.stats();
}

// Pembersihan berkala tiap 5 menit (tidak menahan proses saat shutdown)
const cleanupTimer = setInterval(() => {
  const cleaned = sessionStore.sweep();
  if (cleaned > 0) {
    logger.debug('Pembersihan sesi periodik selesai', { cleaned, remaining: sessionStore.sessions.size });
  }
}, 5 * 60 * 1000);
cleanupTimer.unref?.();
