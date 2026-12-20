import { auditBriefCommand } from './auditBrief.js';
import { brainstormCommand } from './brainstorm.js';
import { chatCommand } from './chat.js';
import { d2dCommand } from './d2d.js';
import { rekapD2DCommand } from './d2dRecap.js';
import { buatTaskCommand, cekDesainCommand } from './designTickets.js';
import { gifCommand } from './gif.js';
import { helpCommand } from './help.js';
import { kodeCommand } from './kode.js';
import { modelCommand } from './model.js';
import { planeCommand } from './plane.js';
import { qcContextCommand } from './qcContext.js';
import { resetCommand } from './reset.js';
import { statusCommand } from './status.js';
import { taskTicketCommand } from './taskTicket.js';
import { taskCommands } from './tasks.js';
import { teknisCommand } from './teknis.js';

/**
 * Registry perintah Altair. Setiap modul perintah memiliki bentuk:
 *   { data: SlashCommandBuilder | ContextMenuCommandBuilder, execute(interaction), autocomplete?(interaction) }
 * Menambah perintah baru = membuat modul baru lalu mendaftarkannya di daftar berikut.
 */
export const slashCommandModules = [
  ...taskCommands,
  auditBriefCommand,
  brainstormCommand,
  teknisCommand,
  chatCommand,
  kodeCommand,
  gifCommand,
  d2dCommand,
  rekapD2DCommand,
  planeCommand,
  resetCommand,
  modelCommand,
  statusCommand,
  cekDesainCommand,
  buatTaskCommand,
  taskTicketCommand,
  helpCommand,
];

export const contextCommandModules = [qcContextCommand];

export function findSlashCommand(name) {
  return slashCommandModules.find((command) => command.data.name === name) ?? null;
}

export function findContextCommand(name) {
  return contextCommandModules.find((command) => command.data.name === name) ?? null;
}

export function getSlashCommandsData() {
  return slashCommandModules.map((command) => command.data.toJSON());
}

export function getContextMenuData() {
  return contextCommandModules.map((command) => command.data.toJSON());
}

/** Seluruh perintah (slash + menu konteks) untuk didaftarkan ke Discord. */
export function getAllCommandsData() {
  return [...getSlashCommandsData(), ...getContextMenuData()];
}
