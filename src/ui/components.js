import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';

export const CUSTOM_ID_PREFIX = 'altair';

export const ACTIONS = Object.freeze({
  CHECKLIST: 'checklist',
});

export function buildCustomId(action, token) {
  return `${CUSTOM_ID_PREFIX}:${action}:${token}`;
}

/** @returns {{ action: string, token: string } | null} */
export function parseCustomId(customId) {
  const parts = String(customId || '').split(':');
  if (parts.length !== 3 || parts[0] !== CUSTOM_ID_PREFIX) return null;

  const [, action, token] = parts;
  if (!Object.values(ACTIONS).includes(action)) return null;
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(token)) return null;

  return { action, token };
}

/**
 * Baris tombol aksi di bawah hasil jawaban QC/audit.
 *
 * @param {string} token
 * @param {{ allowChecklist?: boolean }} [options]
 */
export function buildActionRows(token, { allowChecklist = true } = {}) {
  if (!allowChecklist) return [];

  const buttons = [
    new ButtonBuilder()
      .setCustomId(buildCustomId(ACTIONS.CHECKLIST, token))
      .setLabel('Checklist Revisi')
      .setStyle(ButtonStyle.Secondary),
  ];

  return [new ActionRowBuilder().addComponents(buttons)];
}
