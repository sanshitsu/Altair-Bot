// Layanan Auto-Delete DM Khusus D2D (Privasi):
// Hanya menghapus pesan DM D2D yang dikirim oleh Altair sendiri (OTP, Overdue, Rekap)
// dengan antrean persisten di disk agar jadwal hapus tetap berjalan meski bot/PC restart.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { logger as defaultLogger } from '../utils/logger.js';

export const D2D_DM_DELETE_DELAYS_MS = Object.freeze({
  otp: Number(process.env.D2D_DM_DELETE_OTP_MS) || 5 * 60 * 1000, // 5 menit (fallback jika belum verifikasi)
  overdue: Number(process.env.D2D_DM_DELETE_OVERDUE_MS) || 5 * 60 * 60 * 1000, // 5 jam
  recap: Number(process.env.D2D_DM_DELETE_RECAP_MS) || 6 * 60 * 60 * 1000, // 6 jam
});

const QUEUE_FILENAME = 'd2d-dm-autodelete.json';
const MAX_RETRY_ATTEMPTS = 5;
const PERMANENT_DELETE_ERROR_CODES = new Set([10008, 10003, 50001, 50007, 50013]);

function getQueuePath(dataDir = config.dataDir) {
  return path.join(dataDir || config.dataDir, QUEUE_FILENAME);
}

function readQueue(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && Array.isArray(raw.items)) {
      return { version: 1, items: raw.items };
    }
  } catch {
    /* file belum ada atau rusak */
  }
  return { version: 1, items: [] };
}

function writeQueueAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function resolveD2DDmDelayMs(kind, explicitTtlMs = null) {
  if (Number.isFinite(explicitTtlMs) && explicitTtlMs >= 0) {
    return explicitTtlMs;
  }
  return D2D_DM_DELETE_DELAYS_MS[kind] ?? D2D_DM_DELETE_DELAYS_MS.recap;
}

export function scheduleD2DDmAutoDelete({
  channelId,
  messageId,
  kind = 'recap',
  ttlMs = null,
  now = Date.now(),
  dataDir = config.dataDir,
} = {}) {
  const cleanChannelId = String(channelId || '').trim();
  const cleanMessageId = String(messageId || '').trim();
  if (!cleanChannelId || !cleanMessageId) {
    return null;
  }

  const delayMs = resolveD2DDmDelayMs(kind, ttlMs);
  const filePath = getQueuePath(dataDir);
  const queue = readQueue(filePath);
  const existing = queue.items.find(
    (item) => item?.channelId === cleanChannelId && item?.messageId === cleanMessageId
  );

  const deleteAt = now + delayMs;
  if (existing) {
    existing.deleteAt = Math.min(Number(existing.deleteAt || deleteAt), deleteAt);
    existing.kind = kind;
    writeQueueAtomic(filePath, queue);
    return existing;
  }

  const entry = {
    id: `dm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    channelId: cleanChannelId,
    messageId: cleanMessageId,
    kind,
    createdAt: now,
    deleteAt,
    attempts: 0,
  };
  queue.items.push(entry);
  if (queue.items.length > 500) {
    queue.items = queue.items.slice(-500);
  }
  writeQueueAtomic(filePath, queue);
  return entry;
}

export function cancelD2DDmAutoDelete({ channelId, messageId, dataDir = config.dataDir } = {}) {
  const cleanChannelId = String(channelId || '').trim();
  const cleanMessageId = String(messageId || '').trim();
  if (!cleanChannelId || !cleanMessageId) return false;
  const filePath = getQueuePath(dataDir);
  if (!fs.existsSync(filePath)) return false;

  const queue = readQueue(filePath);
  const nextItems = queue.items.filter(
    (item) => !(item?.channelId === cleanChannelId && item?.messageId === cleanMessageId)
  );
  if (nextItems.length === queue.items.length) return false;
  writeQueueAtomic(filePath, { version: 1, items: nextItems });
  return true;
}

export async function processDueD2DDmDeletes(
  client,
  {
    dataDir = config.dataDir,
    now = Date.now(),
    logger = defaultLogger,
  } = {}
) {
  const filePath = getQueuePath(dataDir);
  if (!client || !fs.existsSync(filePath)) {
    return { checked: 0, deleted: 0, remaining: 0 };
  }

  const queue = readQueue(filePath);
  if (queue.items.length === 0) {
    return { checked: 0, deleted: 0, remaining: 0 };
  }

  let deleted = 0;
  let checked = 0;
  let changed = false;
  const remainingItems = [];

  for (const item of queue.items) {
    if (!item?.channelId || !item?.messageId) {
      changed = true;
      continue;
    }
    if (Number(item.deleteAt || 0) > now) {
      remainingItems.push(item);
      continue;
    }

    checked += 1;
    try {
      const channel = await client.channels.fetch(item.channelId);
      if (channel?.messages && typeof channel.messages.delete === 'function') {
        await channel.messages.delete(item.messageId);
      } else if (typeof channel?.messages?.fetch === 'function') {
        const msg = await channel.messages.fetch(item.messageId);
        if (msg && typeof msg.delete === 'function') await msg.delete();
      }
      deleted += 1;
      changed = true;
      logger?.info?.('DM privasi D2D otomatis dihapus', {
        kind: item.kind,
        channelId: item.channelId,
        messageId: item.messageId,
      });
    } catch (err) {
      const code = Number(err?.code || err?.status || 0);
      if (PERMANENT_DELETE_ERROR_CODES.has(code) || code === 404 || code === 403) {
        // Pesan sudah dihapus duluan atau channel tidak dapat diakses — bersihkan dari antrean
        changed = true;
      } else {
        item.attempts = Number(item.attempts || 0) + 1;
        changed = true;
        if (item.attempts < MAX_RETRY_ATTEMPTS) {
          remainingItems.push(item);
        } else {
          logger?.warn?.('Gagal menghapus DM privasi D2D setelah beberapa percobaan', {
            kind: item.kind,
            channelId: item.channelId,
            messageId: item.messageId,
            error: err?.message,
          });
        }
      }
    }
  }

  if (changed) {
    writeQueueAtomic(filePath, { version: 1, items: remainingItems });
  }

  return { checked, deleted, remaining: remainingItems.length };
}

export function startD2DDmAutoDeleteWatcher(
  client,
  {
    dataDir = config.dataDir,
    intervalMs = 30_000,
    logger = defaultLogger,
  } = {}
) {
  let inFlight = false;
  const runSweep = async () => {
    if (inFlight || !client) return;
    inFlight = true;
    try {
      await processDueD2DDmDeletes(client, { dataDir, logger });
    } catch (err) {
      logger?.warn?.('Gagal menjalankan pembersihan DM privasi D2D', { error: err?.message });
    } finally {
      inFlight = false;
    }
  };

  void runSweep();
  const timer = setInterval(() => {
    void runSweep();
  }, Math.max(5_000, Number(intervalMs) || 30_000));
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runSweep,
  };
}
