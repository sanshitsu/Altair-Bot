import { TASK_PROMPTS } from '../prompts/task-prompts.js';
import { buildSessionNote } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { addChoiceOption, addTextOption, createSlash, interactionHeader, readText } from './shared.js';

const SOFTWARE_CHOICES = [
  { name: 'Adobe Photoshop', value: 'photoshop' },
  { name: 'Adobe Illustrator', value: 'illustrator' },
  { name: 'Adobe After Effects', value: 'after_effects' },
  { name: 'Figma', value: 'figma' },
  { name: 'Canva', value: 'canva' },
];

const data = createSlash('teknis', 'Panduan teknis langkah demi langkah kendala software desain');
addChoiceOption(data, {
  name: 'software',
  description: 'Pilih software desain yang digunakan',
  required: true,
  choices: SOFTWARE_CHOICES,
});
addTextOption(data, { name: 'kendala', description: 'Pertanyaan atau efek grafis yang ingin dibuat', required: true });

export const teknisCommand = {
  data,

  async execute(interaction, deps = {}) {
    await runLlmInteraction(interaction, {
      deps,
      label: '/teknis',
      buildRequest: async () => {
        const meta = TASK_PROMPTS['teknis'];
        const softwareValue = interaction.options.getString('software', true);
        const software = SOFTWARE_CHOICES.find((s) => s.value === softwareValue)?.name ?? softwareValue;
        const problem = readText(interaction, 'kendala', true);

        const lines = [
          interactionHeader(interaction),
          '[MODE: SOLUSI TEKNIS SOFTWARE DESAIN]',
          `[SOFTWARE YANG DIPAKAI: ${software}]`,
          `[KENDALA / EFEK YANG INGIN DIBUAT]:\n${problem}`,
          '[INSTRUKSI] Jawab dengan langkah-langkah ringkas dan praktis. ' +
            'Sertakan shortcut keyboard Windows & Mac jika relevan.',
        ];

        return {
          taskKey: 'teknis',
          promptText: lines.join('\n\n'),
          images: [],
          sessionNote: buildSessionNote('[/teknis]', [['software', software], ['kendala', problem]]),
          title: meta.name,
        };
      },
    });
  },
};
