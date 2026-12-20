import { TASK_PROMPTS } from '../prompts/task-prompts.js';
import { buildSessionNote } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import {
  addAttachmentOption,
  addChoiceOption,
  addTextOption,
  collectAttachment,
  createSlash,
  interactionHeader,
  readText,
} from './shared.js';

/**
 * Perintah per channel task yang ditangani Altair.
 * Dibangun dari spesifikasi data agar menambah/mengubah task cukup di satu tempat.
 */
const TASK_SPECS = [
  {
    key: 'kolase',
    description: 'QC & arahan task Kolase, Sensor Gambar, atau Revisi Image',
    jenisDescription: 'Pilih jenis pekerjaan di channel kolase-task',
    jenisChoices: [
      { name: 'Kolase Multi-Produk', value: 'kolase' },
      { name: 'Sensor Gambar Figure/Merch', value: 'sensor' },
      { name: 'Revisi Image / Cutout', value: 'revisi_image' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload gambar draft yang ingin di-QC' },
      { kind: 'text', role: 'note', name: 'catatan', description: 'Brief, instruksi khusus, atau catatan revisi' },
    ],
  },
  {
    key: 'digital-design',
    description: 'QC & arahan task konten digital (Single Post, Announcement, Monthly Design)',
    jenisDescription: 'Pilih jenis pekerjaan di channel digital-design',
    jenisChoices: [
      { name: 'Single Post Feed', value: 'singpos' },
      { name: 'Announcement / Pengumuman', value: 'announcement' },
      { name: 'Monthly Design / Kalender Rilis', value: 'monthly_design' },
      { name: 'Kolase Feed Media Sosial', value: 'kolase_feed' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload gambar draft desain' },
      {
        kind: 'choice',
        role: 'format',
        name: 'format',
        description: 'Pilih rasio / format output',
        choices: [
          { name: 'IG Feed 4:5 (1080×1350)', value: 'ig_feed_4_5' },
          { name: 'Feed 1:1 (1080×1080)', value: 'feed_1_1' },
          { name: 'Story/Reels 9:16 (1080×1920)', value: 'story_9_16' },
          { name: 'Format/Ukuran Lainnya', value: 'custom' },
        ],
      },
      { kind: 'text', role: 'note', name: 'brief', description: 'Copywriting, detail tanggal, atau instruksi brief' },
    ],
  },
  {
    key: 'single-printing',
    description: 'QC & arahan cetak format tunggal (Standee Karakter, Banner, Store Design)',
    jenisDescription: 'Pilih jenis pekerjaan di channel single-printing',
    jenisChoices: [
      { name: 'Standee Akrilik / Karakter Figure', value: 'standee_figure' },
      { name: 'X-Banner / Roll-up Banner', value: 'x_banner_rollup' },
      { name: 'Store Design / POS Display', value: 'store_design' },
      { name: 'Wallpaper / Wall Graphic', value: 'wallpaper' },
      { name: 'Format Tunggal Lainnya', value: 'other' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload file draft desain' },
      {
        kind: 'text',
        role: 'ukuran',
        name: 'ukuran',
        description: 'Ukuran cetak asli (mis. Standee 15cm, Banner 60x160cm)',
      },
      { kind: 'text', role: 'note', name: 'catatan', description: 'Catatan garis potong/die cut, bleed, atau material' },
    ],
  },
  {
    key: 'promo-design',
    description: 'QC & arahan desain promosi (Thematic Sale, Special Sale, Campaign, Giveaway)',
    jenisDescription: 'Pilih jenis pekerjaan di channel promotional-design',
    jenisChoices: [
      { name: 'Thematic Sale (Halloween, Summer, dll.)', value: 'thematic_sale' },
      { name: 'Special Sale / Flash Sale', value: 'special_sale' },
      { name: 'Campaign / Pre-Order Launch', value: 'campaign' },
      { name: 'Giveaway & Komunitas', value: 'giveaway' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload gambar draft promo' },
      {
        kind: 'text',
        role: 'note',
        name: 'brief',
        description: 'Besaran diskon, harga coret, periode PO/sale, atau T&C',
      },
    ],
  },
  {
    key: 'offset-printing',
    description: 'QC & arahan cetak massal & packaging (Dus Kemasan, Brosur, Paper Bag, Kipas)',
    jenisDescription: 'Pilih jenis pekerjaan di channel offset-printing',
    jenisChoices: [
      { name: 'Dus Kemasan (Packaging Box)', value: 'dus_kemasan' },
      { name: 'Brosur Lipat (Bi-fold / Tri-fold)', value: 'brosur_lipat' },
      { name: 'Paper Bag Toko / Event', value: 'paper_bag' },
      { name: 'Postcard / Art Card Koleksi', value: 'postcard' },
      { name: 'Kipas Promosi / Fan', value: 'kipas' },
      { name: 'Offset Printing Lainnya', value: 'other' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload pola die cut / draft desain' },
      {
        kind: 'text',
        role: 'spesifikasi',
        name: 'spesifikasi',
        description: 'Ukuran jadi, bleed (2-3mm), mode CMYK, garis lipat',
      },
    ],
  },
  {
    key: 'event-design',
    description: 'QC & arahan desain event (Backdrop Panggung, Booth, Signage, Project Event)',
    jenisDescription: 'Pilih jenis pekerjaan di channel event-design',
    jenisChoices: [
      { name: 'Backdrop Panggung / Photo Wall', value: 'backdrop_stage' },
      { name: 'Branding Booth & Pameran', value: 'booth_visual' },
      { name: 'Signage & Petunjuk Arah', value: 'signage_wayfinding' },
      { name: 'Key Visual (KV) & Identitas Event', value: 'project_kv' },
      { name: 'Materi Event Lainnya', value: 'other' },
    ],
    options: [
      { kind: 'attachment', name: 'draft', description: 'Upload draft backdrop / visual event' },
      {
        kind: 'text',
        role: 'note',
        name: 'brief',
        description: 'Skala ukuran panggung, daftar logo sponsor, safe zone',
      },
    ],
  },
];

const ROLE_LINES = {
  format: (value) => `[FORMAT / RASIO YANG DIMINTA: ${value}]`,
  ukuran: (value) => `[UKURAN ASLI CETAK: ${value}]`,
  spesifikasi: (value) => `[SPESIFIKASI CETAK / DIE CUT: ${value}]`,
};

function createTaskCommand(spec) {
  const meta = TASK_PROMPTS[spec.key];
  const data = createSlash(spec.key, spec.description);

  addChoiceOption(data, {
    name: 'jenis',
    description: spec.jenisDescription,
    required: true,
    choices: spec.jenisChoices,
  });

  for (const option of spec.options) {
    if (option.kind === 'attachment') addAttachmentOption(data, option);
    else if (option.kind === 'choice') addChoiceOption(data, option);
    else addTextOption(data, option);
  }

  return {
    data,

    async execute(interaction, deps = {}) {
      await runLlmInteraction(interaction, {
        deps,
        label: `/${spec.key}`,
        buildRequest: async () => {
          const jenisKey = interaction.options.getString('jenis');
          const jenisChoice = spec.jenisChoices.find((choice) => choice.value === jenisKey);
          const subtaskLabel = meta.subtasks?.[jenisKey] || jenisChoice?.name || jenisKey || '-';

          const lines = [interactionHeader(interaction), `[TASK: ${meta.name}]`, `[SUB-TASK / JENIS: ${subtaskLabel}]`];
          const noteEntries = [['jenis', subtaskLabel]];
          let note = null;

          for (const option of spec.options) {
            if (option.kind === 'attachment') continue;

            const value = readText(interaction, option.name);
            if (!value) continue;

            if (option.role === 'note') {
              note = value;
              noteEntries.push([option.name, value]);
              continue;
            }

            // Pilihan bertipe choice dikirim sebagai label yang mudah dibaca model
            const shown = option.kind === 'choice' ? option.choices.find((c) => c.value === value)?.name ?? value : value;
            lines.push(ROLE_LINES[option.role](shown));
            noteEntries.push([option.name, shown]);
          }

          if (note) lines.push(`[DETAIL BRIEF / CATATAN REVISI]:\n${note}`);

          const attachment = await collectAttachment(interaction.options.getAttachment('draft'));
          if (attachment.metadataBlock) lines.push(attachment.metadataBlock);

          if (attachment.images.length === 0 && !note) {
            lines.push(
              '[INSTRUKSI]\nTidak ada gambar draft yang dilampirkan. ' +
                'Berikan panduan standar teknis dan checklist QC untuk sub-task ini, ' +
                'serta minta user melampirkan gambar/brief untuk evaluasi konkret.'
            );
          }

          return {
            taskKey: spec.key,
            promptText: lines.join('\n\n'),
            images: attachment.images,
            imageRefs: attachment.imageRefs,
            warnings: attachment.warnings,
            sessionNote: buildSessionNote(`[/${spec.key}]`, noteEntries, attachment.images),
            title: meta.name,
          };
        },
      });
    },
  };
}

export const taskCommands = TASK_SPECS.map(createTaskCommand);
