import { config } from '../config.js';
import { getPreviousD2DDate } from '../services/d2dReports.js';
import { addChoiceOption, createSlash } from './shared.js';
import { showD2DDashboard } from '../handlers/d2d.js';

export const d2dCommand = {
  data: addChoiceOption(
    createSlash('d2d', 'Buka dan kelola laporan D2D harian Anda'),
    {
      name: 'tanggal',
      description: 'Pilih laporan yang ingin dibuka',
      choices: [
        { name: 'Hari ini', value: 'hari_ini' },
        { name: 'Kemarin (untuk melengkapi sebelum rekap)', value: 'kemarin' },
      ],
    }
  ),
  async execute(interaction, deps = {}) {
    const selectedDate = interaction.options?.getString?.('tanggal');
    const reportDate = selectedDate === 'kemarin'
      ? getPreviousD2DDate((deps.now ?? (() => new Date()))(), config.timezone)
      : undefined;
    await showD2DDashboard(interaction, { ...deps, reportDate });
  },
};
