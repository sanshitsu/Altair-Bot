import { TASK_PROMPTS } from '../prompts/task-prompts.js';
import { buildSessionNote } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { addChoiceOption, addTextOption, createSlash, interactionHeader, readText } from './shared.js';

const CATEGORY_CHOICES = [
  { name: 'Kolase Task', value: 'kolase' },
  { name: 'Digital Content Design', value: 'digital' },
  { name: 'Single Printing (Standee/Banner)', value: 'single_print' },
  { name: 'Promotional Design', value: 'promo' },
  { name: 'Offset Printing (Dus/Brosur)', value: 'offset' },
  { name: 'Event Design', value: 'event' },
];

const data = createSlash('audit-brief', 'Audit kelayakan draf brief desainer berdasarkan 5 elemen wajib');
addTextOption(data, { name: 'brief', description: 'Teks lengkap brief yang ingin diaudit', required: true });
addChoiceOption(data, {
  name: 'kategori_task',
  description: 'Pilih channel/kategori task yang dituju',
  choices: CATEGORY_CHOICES,
});

export const auditBriefCommand = {
  data,

  async execute(interaction, deps = {}) {
    await runLlmInteraction(interaction, {
      deps,
      label: '/audit-brief',
      buildRequest: async () => {
        const meta = TASK_PROMPTS['audit-brief'];
        const brief = readText(interaction, 'brief', true);
        const categoryValue = interaction.options.getString('kategori_task');
        const category = CATEGORY_CHOICES.find((c) => c.value === categoryValue)?.name ?? 'Umum';

        const lines = [
          interactionHeader(interaction),
          '[MODE: AUDIT BRIEF DESAIN]',
          `[KATEGORI TASK YANG DITUJU: ${category}]`,
          `[DRAFT BRIEF UNTUK DIAUDIT]:\n${brief}`,
        ];

        return {
          taskKey: 'audit-brief',
          promptText: lines.join('\n\n'),
          images: [],
          sessionNote: buildSessionNote('[/audit-brief]', [['kategori', category], ['brief', brief]]),
          title: meta.name,
        };
      },
    });
  },
};
