import { config } from '../config.js';
import { buildSessionNote } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { buildAltairTools, createAltairToolHandler } from '../handlers/tools.js';
import { CODE_FILE_CHOICES, buildCodeFilePromptInstruction } from '../services/codeFiles.js';
import { addChoiceOption, addTextOption, createSlash, interactionHeader, readText } from './shared.js';

const data = createSlash('kode', 'Buat kode, skrip, alat bantu, halaman web, atau game siap pakai dan kirim ke Discord');
addTextOption(data, {
  name: 'perintah',
  description: 'Instruksi atau deskripsi kode yang ingin dibuat',
  required: true,
});
addChoiceOption(data, {
  name: 'format',
  description: 'Format/bahasa file kode (opsional, mis. HTML)',
  required: false,
  choices: CODE_FILE_CHOICES,
});
data.addStringOption((option) =>
  option
    .setName('nama_file')
    .setDescription('Nama file yang diinginkan (opsional, mis. landing-page.html)')
    .setRequired(false)
    .setMinLength(1)
    .setMaxLength(80)
);

export const kodeCommand = {
  data,

  async execute(interaction, deps = {}) {
    await runLlmInteraction(interaction, {
      deps,
      label: '/kode',
      buildRequest: async () => {
        const perintah = readText(interaction, 'perintah', true);
        const format = interaction.options.getString('format') || '';
        const namaFile = interaction.options.getString('nama_file')?.trim() || '';

        const lines = [
          interactionHeader(interaction),
          buildCodeFilePromptInstruction({ format, filename: namaFile }),
          `[PESAN]:\n${perintah}`,
        ];

        return {
          promptText: lines.join('\n\n'),
          userMessage: `Buatkan file kode ${format ? `format .${format} ` : ''}${namaFile ? `bernama ${namaFile} ` : ''}: ${perintah}`,
          sessionNote: buildSessionNote('[/kode]', [
            ['format', format || null],
            ['nama_file', namaFile || null],
            ['perintah', perintah],
          ]),
          forceCodeFile: true,
          preferredFilename: namaFile,
          preferredLanguage: format,
          tools: buildAltairTools({
            includeImageSearch: false,
            includeImageGen: false,
            includeGif: false,
            includeCodeFile: true,
            includeAntigravity: false,
          }),
          toolHandler: createAltairToolHandler({
            maxUploadBytes: Number(interaction.guild?.maximumUploadLimit) || config.imageSearchMaxUploadBytes,
            deps,
          }),
        };
      },
    });
  },
};
