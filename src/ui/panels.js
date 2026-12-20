import { BOT_NAME, COLORS } from '../constants.js';
import { formatDuration } from '../utils/format.js';
import { buildPanelPayload } from './embeds.js';

/** Panduan singkat penggunaan Altair; narasi disediakan oleh model utama. */
export function buildHelpPayload({ botMention = `@${BOT_NAME}`, intro = '', asEmbed = true } = {}) {
  return buildPanelPayload(
    {
      title: `${BOT_NAME} — Panduan Singkat`,
      lines: [
        intro,
        '',
        'Pemanggilan & konteks',
        `- Mention: ${botMention}`,
        '- Lampiran QC: gambar atau video draft',
        '- Konteks lanjutan: reply pada pesan terkait',
        '- Menu pesan: QC Gambar Ini',
        '- Cari gambar: `cari gambar [kata kunci]`',
        '- Buat gambar: `buatkan gambar [konteks]`',
        '- Cari topik: `cari topik [kata kunci]`',
        '- Buat file kode: `/kode` atau mention `buatkan file HTML ...`',
        '- GIF & stiker: `/gif`, `gif [mood/topik]`, `stiker gif [topik]`',
        '',
        'Task desain',
        '',
        '`/kolase` `/digital-design` `/single-printing`',
        '`/promo-design` `/offset-printing` `/event-design`',
        '',
        'Perintah umum',
        '`/audit-brief` `/brainstorm` `/teknis` `/chat` `/kode` `/gif`',
        '`/reset` `/status` `/model` `/help`',
        '',
        'Mention utility',
        `\`@${BOT_NAME} help\` · \`@${BOT_NAME} reset\` · \`@${BOT_NAME} status\` · \`@${BOT_NAME} model [nama]\``,
        'Tombol hasil QC: Checklist Revisi',
      ],
    },
    asEmbed
  );
}

/** Status ringkas Altair. */
export function buildStatusPayload({
  uptimeMs,
  pingMs,
  sessions,
  activeRequests,
  maxConcurrent,
  provider = null,
  model = null,
  qcModel = null,
  fallbackProviders = null,
  imageGenProvider = null,
  antigravity = null,
  asEmbed = true,
}) {
  const lines = [
    `- Uptime: ${formatDuration(uptimeMs)}`,
    `- Latensi gateway: ${Number.isFinite(pingMs) && pingMs >= 0 ? `${Math.round(pingMs)} ms` : 'belum tersedia'}`,
    `- Permintaan aktif: ${activeRequests} dari ${maxConcurrent}`,
    `- Percakapan tersimpan: ${sessions.sessions} sesi (${sessions.messages} pesan, cakupan: ${sessions.scope === 'channel' ? 'per channel' : 'per pengguna'})`,
  ];

  const isDirectGeminiPro = Boolean(antigravity?.enabled && antigravity.mode === 'direct');
  const qcSuffix = qcModel && qcModel !== model ? ` (QC: \`${qcModel}\`)` : '';

  if (isDirectGeminiPro) {
    lines.push(`- Mesin obrolan utama: \`GEMINI PRO AI (ANTIGRAVITY)\` — \`${antigravity.model || 'bawaan akun'}\``);
    if (model) {
      lines.push(`- Mesin API (QC/tool & cadangan): \`${String(provider).toUpperCase()}\` — \`${model}\`${qcSuffix}`);
    }
  } else if (model) {
    lines.push(`- Mesin: \`${String(provider).toUpperCase()}\` — \`${model}\`${qcSuffix}`);
  }

  if (Array.isArray(fallbackProviders) && fallbackProviders.length > 0) {
    const names = fallbackProviders.map((fb) => `\`${String(fb.provider).toUpperCase()}\``).join(', ');
    lines.push(`- Cadangan lintas provider: ${names}`);
  }

  if (antigravity) {
    if (antigravity.enabled) {
      const healthLabel = antigravity.available === true
        ? 'terhubung'
        : antigravity.available === false
          ? 'CLI tidak ditemukan'
          : 'aktif';
      const agyModel = antigravity.model || 'bawaan akun';
      lines.push(
        `- Agent Antigravity: ${healthLabel} (mode \`${antigravity.mode}\`, model \`${agyModel}\`, effort \`${antigravity.effort}\`, sibuk ${antigravity.activeCount}/${antigravity.maxConcurrent})`
      );
    } else {
      lines.push('- Agent Antigravity: nonaktif');
    }
  }

  if (imageGenProvider) {
    const genLabel = imageGenProvider === 'antigravity'
      ? `\`${String(imageGenProvider).toUpperCase()}\` (Gemini Pro AI / Nano Banana)`
      : `\`${String(imageGenProvider).toUpperCase()}\``;
    lines.push(`- Pembuatan gambar: ${genLabel}`);
  }

  return buildPanelPayload({ title: `${BOT_NAME} — Status`, lines, color: COLORS.info }, asEmbed);
}

/** Status mesin & pilihan model. Detail kunci hanya untuk administrator. */
export function buildModelPayload({
  provider,
  model,
  qcModel = null,
  poolStatus,
  catalog,
  admin,
  guidance = '',
  antigravity = null,
  antigravityChoices = [],
  fallbackProviders = null,
  imageGenProvider = null,
  asEmbed = true,
}) {
  const qcSuffix = qcModel && qcModel !== model ? ` (QC: \`${qcModel}\`)` : '';
  const lines = [
    ...(guidance ? [guidance] : []),
  ];

  if (antigravity?.enabled) {
    const healthSuffix = antigravity.available === true
      ? ', CLI terhubung'
      : antigravity.available === false
        ? ', CLI tidak ditemukan'
        : '';
    lines.push(
      antigravity.mode === 'direct'
        ? '- Jalur obrolan utama: Gemini Pro AI (Antigravity `agy`, mode `direct`)'
        : `- Jalur obrolan utama: API \`${String(provider).toUpperCase()}\` (Antigravity mode \`${antigravity.mode}\`)`
    );
    lines.push(
      `- Model Gemini Pro AI: \`${antigravity.model || 'bawaan akun'}\` (effort \`${antigravity.effort}\`${healthSuffix})`
    );
  }

  lines.push(
    `- Provider API: \`${String(provider).toUpperCase()}\``,
    `- Model API aktif: \`${model}\`${qcSuffix}`,
    `- Kunci siap: ${poolStatus.readyKeys} dari ${poolStatus.totalKeys}`,
  );

  if (Array.isArray(fallbackProviders) && fallbackProviders.length > 0) {
    const names = fallbackProviders.map((fb) => `\`${String(fb.provider).toUpperCase()}\``).join(', ');
    lines.push(`- Provider cadangan: ${names}`);
  }

  if (imageGenProvider) {
    const genLabel = imageGenProvider === 'antigravity'
      ? `\`${String(imageGenProvider).toUpperCase()}\` (Gemini Pro AI / Nano Banana)`
      : `\`${String(imageGenProvider).toUpperCase()}\``;
    lines.push(`- Pembuat gambar: ${genLabel}`);
  }

  if (admin) {
    lines.push('', 'Detail kunci');
    for (const key of poolStatus.keyDetails) {
      lines.push(`- ${key.index}. \`${key.snippet}\` — ${key.status}`);
    }
  }

  if (antigravity?.enabled && Array.isArray(antigravityChoices) && antigravityChoices.length > 0) {
    lines.push('', 'Kontrol Gemini Pro AI (admin)');
    for (const item of antigravityChoices) {
      lines.push(`- \`${item.value}\`${item.label && item.label !== item.value ? ` — ${item.label}` : ''}`);
    }
  }

  if (catalog.length > 0) {
    lines.push('', 'Pilihan model API');
    for (const item of catalog) {
      lines.push(`- \`${item.value}\`${item.label && item.label !== item.value ? ` — ${item.label}` : ''}`);
    }
  }

  return buildPanelPayload({ title: `${BOT_NAME} — Mesin`, lines, color: COLORS.info }, asEmbed);
}
