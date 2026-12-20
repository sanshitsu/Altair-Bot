import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { STARTUP_GIF_URL } from './gifs.js';
import { logger } from '../utils/logger.js';

export async function sendStartupGif(client, {
  channelIds = [],
  timeZone = config.timezone,
  statePath = path.join(config.dataDir, 'startup-gif-state.json'),
  now = new Date(),
  loggerInstance = logger,
} = {}) {
  if (!Array.isArray(channelIds) || channelIds.length === 0) {
    loggerInstance.warn('GIF startup tidak dikirim: GIF_CHANNEL_ID belum diatur');
    return false;
  }

  let state;
  const date = getLocalDateKey(now, timeZone);
  try {
    state = await readState(statePath, date);
  } catch (error) {
    loggerInstance.error('Status harian GIF startup tidak dapat dibaca; pengiriman dibatalkan untuk mencegah duplikasi', {
      error: error.message,
    });
    return false;
  }

  let allSent = true;
  for (const channelId of channelIds) {
    if (state.sentChannelIds.includes(channelId)) {
      loggerInstance.info('GIF startup dilewati: sudah terkirim hari ini', { channelId, date });
      continue;
    }

    state.sentChannelIds.push(channelId);
    try {
      await writeState(statePath, state);
    } catch (error) {
      state.sentChannelIds.pop();
      allSent = false;
      loggerInstance.error('Status harian GIF startup tidak dapat disimpan; channel dilewati', {
        channelId,
        error: error.message,
      });
      continue;
    }

    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased() || typeof channel.send !== 'function') {
        throw new Error(`Channel ${channelId} bukan channel teks yang dapat menerima pesan`);
      }

      await channel.send({
        content: STARTUP_GIF_URL,
        allowedMentions: { parse: [] },
      });
      loggerInstance.info('GIF startup terkirim', { channelId });
    } catch (error) {
      allSent = false;
      loggerInstance.error('Gagal mengirim GIF startup', {
        channelId,
        date,
        error: error.message,
        errorCode: error.code,
      });
    }
  }
  return allSent;
}

async function readState(statePath, date) {
  let stored;
  try {
    stored = JSON.parse(await fs.readFile(statePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { date, sentChannelIds: [] };
    throw error;
  }

  if (
    !stored
    || typeof stored.date !== 'string'
    || !Array.isArray(stored.sentChannelIds)
    || stored.sentChannelIds.some((id) => typeof id !== 'string')
  ) {
    throw new Error('Format status GIF startup tidak valid');
  }
  return stored.date === date
    ? { date, sentChannelIds: [...new Set(stored.sentChannelIds)] }
    : { date, sentChannelIds: [] };
}

async function writeState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(temporaryPath, statePath);
}

function getLocalDateKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}
