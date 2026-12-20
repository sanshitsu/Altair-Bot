import { getSlashCommandsData as buildSlashCommandsData, slashCommandModules } from './index.js';

/**
 * Fasad kompatibilitas: definisi slash command (chat input) Altair.
 * Sumber kebenaran ada di ./index.js dan modul perintah masing-masing.
 */
export const slashCommands = slashCommandModules.map((command) => command.data);

export function getSlashCommandsData() {
  return buildSlashCommandsData();
}
