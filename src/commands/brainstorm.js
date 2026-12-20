import { TASK_PROMPTS } from '../prompts/task-prompts.js';
import { buildSessionNote } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { addTextOption, createSlash, interactionHeader, readText } from './shared.js';

const data = createSlash('brainstorm', 'Brainstorming ide konsep layout, palet warna (Hex), & font pairing');
addTextOption(data, { name: 'topik', description: 'Topik desain, produk, atau tema campaign', required: true });
addTextOption(data, {
  name: 'target_media',
  description: 'Media yang dituju (mis. IG Feed, Standee, Kemasan Box, dll.)',
});

export const brainstormCommand = {
  data,

  async execute(interaction, deps = {}) {
    await runLlmInteraction(interaction, {
      deps,
      label: '/brainstorm',
      buildRequest: async () => {
        const meta = TASK_PROMPTS['brainstorm'];
        const topic = readText(interaction, 'topik', true);
        const targetMedia = readText(interaction, 'target_media');

        const lines = [
          interactionHeader(interaction),
          '[MODE: BRAINSTORMING KONSEP & PALET]',
          `[TOPIK / PRODUK: ${topic}]`,
        ];
        if (targetMedia) lines.push(`[TARGET MEDIA: ${targetMedia}]`);
        lines.push(
          '[INSTRUKSI] Berikan 2–3 opsi konsep layout, palet warna lengkap dengan Kode Hex, ' +
            'dan rekomendasi font pairing. Sesuaikan dengan target media jika disebutkan.'
        );

        return {
          taskKey: 'brainstorm',
          promptText: lines.join('\n\n'),
          images: [],
          sessionNote: buildSessionNote('[/brainstorm]', [['topik', topic], ['media', targetMedia]]),
          title: meta.name,
        };
      },
    });
  },
};
