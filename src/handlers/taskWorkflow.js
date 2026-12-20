import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  UserSelectMenuBuilder,
} from 'discord.js';
import { config } from '../config.js';
import { UserFacingError } from '../errors.js';
import { isAdmin } from '../guards/adminOnly.js';
import { runAssistant } from '../services/assistant.js';
import { analyzeAttachments } from '../services/analysis.js';
import { runIntentClassifier } from '../services/intentClassifier.js';
import { generatePersonaText } from '../services/personaText.js';
import { limiter } from '../services/limiter.js';
import { limiterText } from '../ui/messages.js';
import { logger } from '../utils/logger.js';
import { parseCommand } from '../utils/parseCommand.js';

export const TASK_TICKET_PREFIX = 'altair-task:';

async function quickTaskPersonaText({ prompt, fallback }, deps = {}) {
  if (typeof deps.generatePersonaText === 'function') {
    return generatePersonaText({ prompt, fallback }, { generate: deps.generatePersonaText });
  }
  return fallback;
}
const TASK_TICKET_FOOTER = 'Altair Task Ticket';
const MAX_COPIED_ATTACHMENTS = 10;
const MAX_COPIED_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_COPIED_TOTAL_BYTES = 50 * 1024 * 1024;
const SAFE_MENTIONS = { parse: [] };
const EXPLICIT_WORK_KEYWORD = /\b(?:cek\s+(?:desain|design|layout)|review\s+(?:desain|design)|audit\s+(?:desain|design)|qc\s+(?:desain|design)|buat\s+(?:task|tiket)|bikin\s+(?:task|tiket)|revisi\s+(?:desain|design|layout))\b/i;
const TASK_KEYWORD = /\b(?:buat|bikin)\s+(?:task|tiket)\b/i;
const GREETING_ONLY = /^(?:(?:halo|hai|hi|hello|pagi|siang|sore|malam|tes|test|permisi|apa kabar|selamat\s+(?:pagi|siang|sore|malam))(?:\s+altair)?[\s!.,?]*)+$/i;
const GENERAL_QUESTION = /^\s*(?:apa\s+(?:itu|yang\s+dimaksud)|berapa|bagaimana|gimana|kenapa|mengapa|kapan|di\s+mana|dimana|ukuran|cara\s+(?:membuat|menggunakan|melakukan))\b/i;
const WORK_CONTEXT = /\b(?:desain|design|visual|poster|banner|layout|logo|brief|qc|task|tugas|tiket|revisi|kampanye|campaign|materi|feed|story|carousel|cetak|print|gambar|draft)\b/i;
const WORK_ACTION = /\b(?:buat|bikin|rancang|susun|kerjakan|revisi|perbaiki|evaluasi|cek|check|review|audit|qc|periksa|tinjau|nilai|bantu|tolong|minta|butuh|perlu|ingin|mau|jadikan)\b/i;

function listAttachments(source) {
  return [...(source?.attachments?.values?.() ?? [])];
}

function displayName(source) {
  return source.member?.displayName || source.author?.globalName || source.author?.username || 'Pengguna';
}

function collectMessageAttachments(...sources) {
  const found = [];
  const seen = new Set();
  for (const source of sources) {
    for (const attachment of listAttachments(source)) {
      const key = attachment.id ?? attachment.url ?? attachment.name;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      found.push(attachment);
    }
  }
  return found;
}

function getReplyContext(referencedMessage) {
  if (!referencedMessage) return '';
  const author = displayName(referencedMessage);
  const content = String(referencedMessage.content ?? '').trim() || '(Pesan hanya berisi lampiran.)';
  return `[PESAN YANG DIBALAS — ${author}]\n${content}`;
}

function parseMessageIntent(rawText) {
  if (typeof rawText !== 'string') throw new Error('Analisis maksud tidak menghasilkan teks JSON.');
  const start = rawText.indexOf('{');
  const end = rawText.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Analisis maksud tidak mengembalikan objek JSON.');

  let value;
  try {
    value = JSON.parse(rawText.slice(start, end + 1));
  } catch (err) {
    throw new Error(`JSON analisis maksud tidak valid: ${err.message}`);
  }

  const validTypes = ['CEK_DESAIN', 'TASK_BARU', 'OBROLAN'];
  if (
    typeof value?.is_work_task !== 'boolean' ||
    !validTypes.includes(value.ticket_type) ||
    typeof value.thread_title !== 'string' ||
    typeof value.response !== 'string' ||
    value.response.length > 2000
  ) {
    throw new Error('Analisis maksud memiliki format atau nilai yang tidak valid.');
  }
  if (value.is_work_task !== (value.ticket_type !== 'OBROLAN')) {
    throw new Error('Jenis tiket tidak konsisten dengan hasil analisis maksud.');
  }

  const titleWords = value.thread_title.trim().split(/\s+/).filter(Boolean);
  if (value.is_work_task && (titleWords.length < 3 || titleWords.length > 4)) {
    throw new Error('Judul thread hasil analisis harus berisi 3–4 kata.');
  }

  return {
    is_work_task: value.is_work_task,
    ticket_type: value.ticket_type,
    thread_title: titleWords.join(' '),
    response: value.response.trim(),
  };
}

export async function analyzeMessageIntent(message, {
  text = '',
  referencedMessage = null,
  classifier = runIntentClassifier,
} = {}) {
  const attachments = collectMessageAttachments(message, referencedMessage);
  const memberText = String(text).trim();
  const referencedText = String(referencedMessage?.content ?? '').trim();
  const sourceText = `${memberText}\n${referencedText}`.trim();
  const chatIntent = {
    is_work_task: false,
    ticket_type: 'OBROLAN',
    thread_title: '',
    response: '',
  };

  if (GREETING_ONLY.test(memberText) || GENERAL_QUESTION.test(memberText)) {
    return chatIntent;
  }

  if ((!WORK_CONTEXT.test(sourceText) && attachments.length === 0) || !WORK_ACTION.test(sourceText)) {
    return chatIntent;
  }

  if (EXPLICIT_WORK_KEYWORD.test(sourceText)) {
    let localResult = null;
    try {
      localResult = await classifier({
        text: memberText,
        referenced_text: referencedText,
        attachments: attachments.map((attachment) => ({
          name: attachment.name || 'lampiran',
        })),
      });
    } catch (error) {
      logger.warn('Python intent router gagal; memakai kata kunci kerja eksplisit', {
        error: error.message,
      });
    }

    const ticketType = TASK_KEYWORD.test(sourceText) ? 'TASK_BARU' : 'CEK_DESAIN';
    const titleWords = typeof localResult?.thread_title === 'string'
      ? localResult.thread_title.trim().split(/\s+/).filter(Boolean)
      : [];
    return {
      is_work_task: true,
      ticket_type: ticketType,
      thread_title: titleWords.length >= 3 && titleWords.length <= 4
        ? titleWords.join(' ')
        : ticketType === 'TASK_BARU' ? 'Task Desain Baru' : 'Desain QC Baru',
      response: '',
    };
  }

  // Ambiguitas kerja diselesaikan oleh classifier lokal; obrolan umum tidak menunggu panggilan LLM kedua.
  try {
    const result = await classifier({
      text: memberText,
      referenced_text: referencedText,
      attachments: attachments.map((attachment) => ({
        name: attachment.name || 'lampiran',
      })),
    });
    return parseMessageIntent(JSON.stringify(result));
  } catch (error) {
    logger.warn('Classifier intent lokal gagal atau hasilnya tidak valid; default ke obrolan', {
      guildId: message.guildId,
      channelId: message.channelId,
      userId: message.author?.id,
      error: error.message,
    });
    return chatIntent;
  }
}

export function isDesignTicketThread(channel) {
  return Boolean(
    channel?.isThread?.() &&
    (channel.parentId === config.taskChannelId || channel.parent?.name === 'altair-room')
  );
}

export function makeTaskThreadName(name, text, attachments = [], ticketType = 'Cek Desain', threadTitle = null) {
  const attachmentNames = attachments.map((attachment) => attachment.name ?? '');
  const words = (threadTitle
    ? String(threadTitle).match(/[\p{L}\p{N}]+/gu)
    : `${text ?? ''} ${attachmentNames.join(' ')}`.match(/[\p{L}\p{N}]+/gu))
    ?.slice(0, 4)
    .map((word) => word.slice(0, 16)) ?? [];

  if (words.length === 0) words.push('Lampiran', 'Desain', 'Baru');
  while (words.length < 3) words.push(words.length === 1 ? 'Desain' : 'Task');

  const summary = words.join(' ');
  const prefix = `[OPEN] ${ticketType} - `;
  const suffix = ` - ${summary}`;
  const maxNameLength = Math.max(0, 100 - prefix.length - suffix.length);
  const memberName = String(name).slice(0, maxNameLength).trim() || 'Member';
  return `${prefix}${memberName}${suffix}`;
}

function taskButtons({ done = false, closed = false } = {}) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${TASK_TICKET_PREFIX}assign`)
        .setLabel('Assign To')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(done || closed),
      new ButtonBuilder()
        .setCustomId(`${TASK_TICKET_PREFIX}done`)
        .setLabel('Mark Done')
        .setStyle(ButtonStyle.Success)
        .setDisabled(done || closed),
      new ButtonBuilder()
        .setCustomId(`${TASK_TICKET_PREFIX}close`)
        .setLabel('Close Ticket')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(closed)
    ),
  ];
}

function taskEmbed({
  description,
  requesterId,
  ticketType = 'Cek Desain',
  deadline,
  status = 'Open / Unassigned',
  color = 0x5865f2,
}) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(ticketType === 'Task' ? 'Task Desain' : 'Cek Desain / QC')
    .setDescription(String(description || 'Brief hanya berisi lampiran desain.').slice(0, 3800))
    .addFields(
      { name: 'Status', value: status, inline: true },
      { name: 'Pemberi Tugas', value: `<@${requesterId}>`, inline: true },
      ...(deadline ? [{ name: 'Deadline', value: deadline.slice(0, 1024), inline: true }] : [])
    )
    .setFooter({ text: TASK_TICKET_FOOTER })
    .setTimestamp();
}

function fieldValue(embed, name) {
  return embed.fields?.find((field) => field.name === name)?.value ?? '';
}

function replaceEmbedField(embed, name, value, color) {
  const updated = EmbedBuilder.from(embed);
  const fields = (embed.fields ?? []).map((field) =>
    field.name === name ? { name, value, inline: field.inline } : field
  );
  if (!fields.some((field) => field.name === name)) fields.push({ name, value, inline: true });
  updated.setFields(fields);
  if (color) updated.setColor(color);
  return updated;
}

function isTaskEmbed(message) {
  return message?.embeds?.some((embed) => embed.footer?.text === TASK_TICKET_FOOTER) ?? false;
}

function extractMentionText(message) {
  const parsed = parseCommand(message.content ?? '', {
    botId: message.client?.user?.id,
    prefix: config.commandPrefix,
  });
  return parsed?.args ?? String(message.content ?? '').trim();
}

function hasDirectAltairMention(message) {
  const botUser = message.client?.user;
  if (!botUser) return false;
  if (typeof message.mentions?.has === 'function') return message.mentions.has(botUser);
  return Boolean(parseCommand(message.content ?? '', {
    botId: botUser.id,
    prefix: config.commandPrefix,
  }));
}

async function downloadAttachments(attachments, fetchImpl = globalThis.fetch) {
  if (attachments.length > MAX_COPIED_ATTACHMENTS) {
    throw new UserFacingError(`Maksimal ${MAX_COPIED_ATTACHMENTS} lampiran dapat disalin ke task.`);
  }

  const files = [];
  let totalBytes = 0;
  for (const attachment of attachments) {
    if (attachment.size > MAX_COPIED_ATTACHMENT_BYTES) {
      throw new UserFacingError(`Lampiran "${attachment.name}" melebihi batas salin 25 MB.`);
    }

    let url;
    try {
      url = new URL(attachment.url);
    } catch {
      throw new UserFacingError(`URL lampiran "${attachment.name}" tidak valid.`);
    }
    if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) {
      throw new UserFacingError(`Lampiran "${attachment.name}" bukan berkas Discord yang dapat disalin.`);
    }

    const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
      throw new Error(`Unduhan lampiran "${attachment.name}" gagal dengan HTTP ${response.status}.`);
    }
    const declaredBytes = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_COPIED_ATTACHMENT_BYTES) {
      throw new UserFacingError(`Lampiran "${attachment.name}" melebihi batas salin 25 MB.`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_COPIED_ATTACHMENT_BYTES) {
      throw new UserFacingError(`Lampiran "${attachment.name}" melebihi batas salin 25 MB.`);
    }
    totalBytes += buffer.length;
    if (totalBytes > MAX_COPIED_TOTAL_BYTES) {
      throw new UserFacingError('Total lampiran yang disalin tidak boleh melebihi 50 MB.');
    }

    const filename = String(attachment.name || 'lampiran').replace(/[\\/:*?"<>|]/g, '_').slice(0, 100);
    files.push(new AttachmentBuilder(buffer, { name: filename }));
  }
  return files;
}

function sourcePostContent({ name, text, sourceUrl, attachments, ticketType, deadline }) {
  const brief = text.trim() || '(Brief hanya berisi lampiran desain.)';
  const attachmentNote = attachments.length > 0
    ? `\nLampiran desain: ${attachments.map((item) => item.name).join(', ')}`
    : '';
  const sourceNote = sourceUrl ? `\nPesan sumber: ${sourceUrl}` : '';
  const deadlineNote = deadline ? `\nDeadline: ${deadline}` : '';
  const content = `${ticketType} dari ${name}:\n${brief.slice(0, 1400)}${deadlineNote}${attachmentNote}${sourceNote}`;
  return content.length > 2000 ? `${content.slice(0, 1997)}...` : content;
}

async function getTargetChannel(client, sourceChannel, taskChannelId, fetchTargetChannel, guild) {
  if (sourceChannel?.id === taskChannelId) return sourceChannel;
  const namedChannel = guild?.channels?.cache?.find?.(
    (channel) => channel.name === 'altair-room' && channel.isTextBased?.() && typeof channel.send === 'function'
  );
  if (namedChannel) return namedChannel;
  const channel = await (fetchTargetChannel ?? ((id) => client.channels.fetch(id)))(taskChannelId);
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') {
    throw new UserFacingError('Channel altair-room tidak tersedia atau bukan channel teks yang dapat menerima pesan.');
  }
  return channel;
}

function makeAnalysisSource(source, text, attachments) {
  return {
    content: text,
    guildId: source.guildId,
    author: source.author,
    member: source.member,
    attachments: new Map(attachments.map((attachment) => [attachment.id, attachment])),
  };
}

export async function generateAIResponse(message, { threadId, promptText, generate, fetchImpl, analysis } = {}) {
  const guildId = message.guildId;
  const userId = message.author.id;
  const slot = limiter.tryAcquire({
    userKey: `${guildId}:${userId}`,
    channelKey: `${guildId}:${threadId}`,
  });
  if (!slot.ok) throw new UserFacingError(limiterText(slot));

  let result;
  try {
    result = await analyzeAttachments({
      attachments: listAttachments(message),
      fetchImpl,
      deps: analysis,
    });

    const prompt = [
      `[BRIEF TASK]\n${promptText.trim() || '(Tidak ada teks; periksa lampiran desain.)'}`,
      result.metadataBlock,
      ...result.blocks,
      '[INSTRUKSI]\nBuat ringkasan singkat brief. Jika ada desain, berikan hasil Design QC awal yang paling penting dan jelas; jangan mengarang detail yang tidak terlihat.',
    ].filter(Boolean).join('\n\n');

    const response = await runAssistant({
      scope: {
        guildId,
        channelId: threadId,
        userId,
        authorName: displayName(message),
      },
      promptText: prompt,
      images: result.images,
      fileParts: result.fileParts,
      sessionNote: `[task-ticket] ${promptText.trim().slice(0, 200)}`,
      saveSession: false,
      label: 'design-ticket',
      deps: generate ? { generate } : {},
    });

    if (!response.text) throw new Error('Model tidak menghasilkan ringkasan task.');
    return response.text;
  } finally {
    slot.release();
    try {
      await result?.cleanup?.();
    } catch (err) {
      logger.warn('Pembersihan media task-ticket gagal', { error: err.message, threadId });
    }
  }
}

export async function createDesignTicket({
  source,
  text,
  ticketType = 'Cek Desain',
  threadTitle = null,
  deadline = null,
  sourceUrl = null,
  sourceChannel = source.channel,
  anchorMessage = null,
  client = source.client,
  guildId = source.guildId,
  deps = {},
}) {
  const attachments = listAttachments(source);
  const requesterName = displayName(source);
  const taskChannelId = deps.taskChannelId ?? config.taskChannelId;
  const targetChannel = await getTargetChannel(
    client,
    sourceChannel,
    taskChannelId,
    deps.fetchTargetChannel,
    source.guild
  );
  let anchor = anchorMessage;

  if (!anchor) {
    const files = await (deps.copyAttachments ?? downloadAttachments)(attachments, deps.fetchImpl);
    anchor = await targetChannel.send({
      content: sourcePostContent({ name: requesterName, text, sourceUrl, attachments, ticketType, deadline }),
      ...(files.length > 0 ? { files } : {}),
      allowedMentions: SAFE_MENTIONS,
    });
  }

  if (anchor.hasThread) {
    throw new UserFacingError('Thread task sudah pernah dibuat dari pesan ini.');
  }

  const thread = await anchor.startThread({
    name: makeTaskThreadName(requesterName, text, attachments, ticketType, threadTitle),
    autoArchiveDuration: 1440,
    reason: `Task / Design QC dibuat oleh ${requesterName}`,
  });

  const promptText = [
    `[JENIS TIKET: ${ticketType}]`,
    text.trim(),
    deadline ? `Deadline pengerjaan: ${deadline}` : '',
  ].filter(Boolean).join('\n\n');
  const analysisSource = makeAnalysisSource(source, promptText, attachments);
  const initialDescription = text.trim().slice(0, 1500) || 'Lampiran desain';
  const statusMessage = await thread.send({
    embeds: [taskEmbed({ description: initialDescription, requesterId: source.author.id, ticketType, deadline })],
    components: taskButtons(),
    allowedMentions: SAFE_MENTIONS,
  });

  let analysisText;
  try {
    analysisText = await (deps.generateAIResponse ?? generateAIResponse)(analysisSource, {
      threadId: thread.id,
      promptText,
      generate: deps.generate,
      fetchImpl: deps.fetchImpl,
      analysis: deps.analysis,
    });
  } catch (err) {
    logger.error('Analisis AI task-ticket gagal', {
      guildId,
      channelId: thread.id,
      userId: source.author.id,
      error: err.message,
      stack: err.stack,
    });
    analysisText = `⚠️ Analisis AI belum tersedia. Task tetap dapat dikelola melalui tombol di atas.\n\n${initialDescription.split('\n\n⏳')[0]}`;
  }

  try {
    await statusMessage.edit({
      embeds: [taskEmbed({ description: analysisText, requesterId: source.author.id, ticketType, deadline })],
      components: taskButtons(),
      allowedMentions: SAFE_MENTIONS,
    });
  } catch (err) {
    logger.error('Gagal memperbarui ringkasan AI pada task-ticket', {
      guildId,
      channelId: thread.id,
      messageId: statusMessage.id,
      error: err.message,
    });
    throw new Error('Thread dibuat, tetapi ringkasan AI gagal diperbarui.');
  }

  return thread;
}

async function notifyTaskFailure(message, err) {
  const text = err instanceof UserFacingError
    ? `⚠️ ${err.message}`
    : '⚠️ Task tidak dapat dibuat. Pastikan Altair memiliki izin membuat thread, mengirim pesan, dan mengunggah lampiran di altair-room.';
  const payload = { content: text, allowedMentions: SAFE_MENTIONS };

  try {
    await message.reply({ ...payload, failIfNotExists: false });
  } catch (replyError) {
    logger.warn('Gagal memberi tahu pengirim tentang task-ticket', { error: replyError.message });
    try {
      await message.channel.send(payload);
    } catch (sendError) {
      logger.error('Gagal mengirim pemberitahuan kegagalan task-ticket', { error: sendError.message });
    }
  }
}

export async function handleTaskMessage(message, deps = {}) {
  if (!message?.author || message.author.bot || message.webhookId || message.system) return false;
  if (!(typeof message.inGuild === 'function' ? message.inGuild() : Boolean(message.guildId))) return false;

  const referencedMessage = deps.referencedMessage ?? null;
  const text = deps.text ?? extractMentionText(message);
  const botId = message.client?.user?.id;
  const hasReplyToAltair = Boolean(referencedMessage && referencedMessage.author?.id === botId);
  if (!hasDirectAltairMention(message) && !hasReplyToAltair) return false;
  if (isDesignTicketThread(message.channel)) return false;

  let intent;
  try {
    intent = deps.intent ?? await (deps.analyzeMessageIntent ?? analyzeMessageIntent)(message, {
      text,
      referencedMessage,
      classifier: deps.intentClassifier,
    });
  } catch (err) {
    logger.warn('Gagal menganalisis maksud pesan member; meneruskan ke obrolan', {
      guildId: message.guildId,
      channelId: message.channelId,
      userId: message.author.id,
      error: err.message,
    });
    return false;
  }

  if (!intent.is_work_task) {
    return false;
  }

  const targetChannelId = deps.taskChannelId ?? config.taskChannelId;
  const inTaskRoom = message.channelId === targetChannelId || message.channel?.name === 'altair-room';
  const attachments = collectMessageAttachments(message, referencedMessage);
  const ticketText = [
    text.trim() ? `[PERMINTAAN MEMBER]\n${text.trim()}` : '',
    getReplyContext(referencedMessage),
  ].filter(Boolean).join('\n\n');
  const ticketType = intent.ticket_type === 'TASK_BARU' ? 'Task' : 'Cek Desain';

  try {
    const thread = await createDesignTicket({
      source: {
        author: message.author,
        member: message.member,
        guildId: message.guildId,
        guild: message.guild,
        client: message.client,
        channel: message.channel,
        attachments: new Map(attachments.map((attachment, index) => [
          attachment.id ?? attachment.url ?? String(index),
          attachment,
        ])),
      },
      text: ticketText,
      ticketType,
      threadTitle: intent.thread_title,
      sourceUrl: message.url ?? null,
      sourceChannel: message.channel,
      anchorMessage: inTaskRoom && !referencedMessage ? message : null,
      deps,
    });
    if (!inTaskRoom) {
      const notificationText = await quickTaskPersonaText({
        prompt: `Buat satu kalimat singkat yang menyatakan tiket ${ticketType === 'Task' ? 'task desain' : 'QC desain'} telah dibuat. Jangan sertakan tautan; tautan ditampilkan terpisah.`,
        fallback: `Tiket ${ticketType === 'Task' ? 'task' : 'pengecekan desain'} telah saya buat.`,
      }, deps);
      const notification = {
        content: `${notificationText}\nhttps://discord.com/channels/${message.guildId}/${thread.id}`,
        allowedMentions: SAFE_MENTIONS,
      };
      try {
        await message.reply(notification);
      } catch (replyError) {
        logger.warn('Gagal membalas pesan sumber dengan tautan tiket', { error: replyError.message });
        try {
          await message.channel.send(notification);
        } catch (sendError) {
          logger.error('Gagal mengirim tautan tiket ke channel asal', { error: sendError.message });
        }
      }
    }
  } catch (err) {
    logger.error('Gagal membuat task-ticket', {
      guildId: message.guildId,
      channelId: message.channelId,
      userId: message.author.id,
      error: err.message,
      stack: err.stack,
    });
    await notifyTaskFailure(message, err);
  }
  return true;
}

async function replyInSourceChannel(message, content) {
  const payload = { content, allowedMentions: SAFE_MENTIONS, failIfNotExists: false };
  try {
    await message.reply(payload);
  } catch (replyError) {
    logger.warn('Gagal membalas pesan sumber, mencoba mengirim ke channel', { error: replyError.message });
    try {
      const { failIfNotExists, ...channelPayload } = payload;
      await message.channel.send(channelPayload);
    } catch (sendError) {
      logger.error('Gagal mengirim respons ke channel sumber', { error: sendError.message });
    }
  }
}

export async function createDesignTicketFromInteraction(
  interaction,
  { textOption, attachmentOption, ticketType, deadlineOption = 'deadline', deps = {} }
) {
  const text = interaction.options.getString(textOption) ?? '';
  const attachment = interaction.options.getAttachment(attachmentOption);
  const deadline = interaction.options.getString(deadlineOption);
  const attachments = attachment ? [attachment] : [];
  if (!text.trim() && attachments.length === 0) {
    throw new UserFacingError('Brief atau gambar desain wajib disertakan.');
  }
  const source = {
    content: text,
    author: interaction.user,
    member: interaction.member,
    guildId: interaction.guildId,
    client: interaction.client,
    guild: interaction.guild,
    channel: interaction.channel,
    attachments: new Map(attachments.map((item) => [item.id, item])),
  };

  return createDesignTicket({
    source,
    text,
    ticketType,
    deadline,
    sourceChannel: interaction.channel,
    client: interaction.client,
    guildId: interaction.guildId,
    deps,
  });
}

export async function createTaskTicketFromInteraction(interaction, deps = {}) {
  return createDesignTicketFromInteraction(interaction, {
    textOption: 'brief',
    attachmentOption: 'draft',
    ticketType: 'Task',
    deps,
  });
}

function validateTicketInteraction(interaction) {
  const thread = interaction.channel;
  const isTaskRoom =
    thread?.parentId === config.taskChannelId ||
    thread?.parent?.name === 'altair-room';
  if (
    !interaction.inGuild?.() ||
    interaction.user?.bot ||
    !thread?.isThread?.() ||
    !isTaskRoom ||
    thread.guildId !== interaction.guildId
  ) {
    throw new UserFacingError('Tombol ini hanya dapat digunakan oleh anggota server di thread task Altair.');
  }
  return thread;
}

function requireTicketMessage(message, botId) {
  if (!isTaskEmbed(message) || (botId && message.author?.id !== botId)) {
    throw new UserFacingError('Pesan kontrol task tidak valid atau sudah kedaluwarsa.');
  }
  return message.embeds[0];
}

function ensureTaskActive(embed) {
  const status = fieldValue(embed, 'Status');
  if (status === 'Done / Approved' || status === 'Closed') {
    throw new UserFacingError('Task yang sudah selesai atau ditutup tidak dapat diubah.');
  }
}

function memberHasRole(member, roleIds) {
  const roles = member?.roles;
  if (typeof roles?.cache?.has === 'function') {
    return roleIds.some((roleId) => roles.cache.has(roleId));
  }
  return Array.isArray(roles) && roleIds.some((roleId) => roles.includes(roleId));
}

function requesterIdFromEmbed(embed) {
  const match = fieldValue(embed, 'Pemberi Tugas').match(/^<@!?(\d+)>$/);
  if (!match) throw new UserFacingError('Informasi pemberi tugas pada tiket tidak valid.');
  return match[1];
}

async function ensureTicketActor(interaction, embed) {
  const requesterId = requesterIdFromEmbed(embed);
  if (
    interaction.user?.id === requesterId ||
    await isAdmin(interaction) ||
    memberHasRole(interaction.member, config.designTeamRoleIds)
  ) return;

  throw new UserFacingError('Hanya pemberi tugas, admin, atau tim desain yang dapat mengubah tiket ini.');
}

async function handleAssignButton(interaction, thread, deps = {}) {
  const embed = requireTicketMessage(interaction.message, interaction.client?.user?.id);
  ensureTaskActive(embed);
  await ensureTicketActor(interaction, embed);
  const menu = new UserSelectMenuBuilder()
    .setCustomId(`${TASK_TICKET_PREFIX}assignee:${thread.id}:${interaction.message.id}`)
    .setPlaceholder('Pilih anggota tim desain')
    .setMinValues(1)
    .setMaxValues(1);
  const row = new ActionRowBuilder().addComponents(menu);

  const prompt = await quickTaskPersonaText({
    prompt: 'Minta pemberi tugas memilih satu anggota tim desain untuk tugas ini. Gunakan satu kalimat sopan dan ringkas.',
    fallback: 'Pilih siapa yang akan menerima task ini.',
  }, deps);
  await interaction.reply({
    content: prompt,
    components: [row],
    flags: MessageFlags.Ephemeral,
    allowedMentions: SAFE_MENTIONS,
  });
}

async function handleAssigneeSelect(interaction, deps = {}) {
  const [, , threadId, messageId] = interaction.customId.split(':');
  const thread = validateTicketInteraction(interaction);
  if (thread.id !== threadId) throw new UserFacingError('Pilihan ini bukan untuk thread task yang sedang dibuka.');

  const memberId = interaction.values?.[0];
  if (!memberId) throw new UserFacingError('Pilih satu anggota tim desain.');

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await interaction.guild.members.fetch(memberId);
  if (member.user.bot) throw new UserFacingError('Task hanya dapat diberikan kepada anggota manusia.');

  const statusMessage = await thread.messages.fetch(messageId);
  const currentEmbed = requireTicketMessage(statusMessage, interaction.client?.user?.id);
  await ensureTicketActor(interaction, currentEmbed);
  ensureTaskActive(currentEmbed);
  if (!config.designTeamRoleIds.length || !memberHasRole(member, config.designTeamRoleIds)) {
    throw new UserFacingError('Pilih anggota yang memiliki role tim desain yang dikonfigurasi.');
  }
  const updatedEmbed = replaceEmbedField(currentEmbed, 'Status', `In Progress - Assigned to <@${member.id}>`);

  await statusMessage.edit({ embeds: [updatedEmbed], components: taskButtons() });
  const assignmentText = await quickTaskPersonaText({
    prompt: `Sampaikan kepada anggota desain bahwa pemberi tugas telah menugaskannya ke task ini. Gunakan satu kalimat ringkas. Nama anggota: ${member.displayName}.`,
    fallback: 'Anda saya tugaskan menangani task ini.',
  }, deps);
  await thread.send({
    content: `<@${member.id}> ${assignmentText}`,
    allowedMentions: { parse: [], users: [member.id] },
  });
  await interaction.editReply({
    content: await quickTaskPersonaText({
      prompt: `Konfirmasikan bahwa ${member.displayName} telah ditugaskan pada tiket ini.`,
      fallback: `${member.displayName} ditugaskan ke task ini.`,
    }, deps),
  });
}

async function handleDoneButton(interaction, thread, deps = {}) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const currentEmbed = requireTicketMessage(interaction.message, interaction.client?.user?.id);
  if (fieldValue(currentEmbed, 'Status') === 'Closed') {
    throw new UserFacingError('Task yang sudah ditutup tidak dapat ditandai selesai.');
  }
  if (fieldValue(currentEmbed, 'Status') === 'Done / Approved') {
    await interaction.editReply({
      content: await quickTaskPersonaText({
        prompt: 'Sampaikan bahwa task sudah berstatus Done / Approved dan tidak ada perubahan baru.',
        fallback: 'Task ini sudah berstatus Done / Approved.',
      }, deps),
    });
    return;
  }

  const updatedEmbed = replaceEmbedField(currentEmbed, 'Status', 'Done / Approved', 0x2ecc71);
  const originalName = thread.name;
  const doneName = originalName.startsWith('[OPEN]') ? originalName.replace('[OPEN]', '[DONE]') : originalName;

  try {
    if (doneName !== originalName) await thread.setName(doneName, 'Task ditandai selesai');
    await interaction.message.edit({ embeds: [updatedEmbed], components: taskButtons({ done: true }) });
  } catch (err) {
    if (doneName !== originalName && thread.name !== originalName) {
      await thread.setName(originalName, 'Membatalkan perubahan nama thread').catch((rollbackError) => {
        logger.error('Gagal membatalkan perubahan nama thread setelah error', { error: rollbackError.message });
      });
    }
    throw err;
  }
  await interaction.editReply({
    content: await quickTaskPersonaText({
      prompt: 'Konfirmasikan bahwa task telah ditandai Done / Approved.',
      fallback: 'Task ditandai Done / Approved.',
    }, deps),
  });
}

async function handleCloseButton(interaction, thread, deps = {}) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const currentEmbed = requireTicketMessage(interaction.message, interaction.client?.user?.id);
  const updatedEmbed = replaceEmbedField(currentEmbed, 'Status', 'Closed');

  await thread.send({
    content: await quickTaskPersonaText({
      prompt: 'Tulis satu kalimat penutup yang menyatakan tiket task telah ditutup. Sampaikan apresiasi secara elegan.',
      fallback: 'Task telah ditutup.',
    }, deps),
    allowedMentions: SAFE_MENTIONS,
  });
  await interaction.message.edit({ embeds: [updatedEmbed], components: taskButtons({ closed: true }) });
  await thread.setLocked(true, 'Task ditutup oleh anggota server');
  await thread.setArchived(true, 'Task ditutup oleh anggota server');
  await interaction.editReply({
    content: await quickTaskPersonaText({
      prompt: 'Konfirmasikan bahwa ticket telah ditutup, dikunci, dan diarsipkan.',
      fallback: 'Ticket ditutup dan thread dikunci.',
    }, deps),
  });
}

export async function handleTaskInteraction(interaction, deps = {}) {
  if (!interaction?.customId?.startsWith(TASK_TICKET_PREFIX)) return false;

  const action = interaction.customId.slice(TASK_TICKET_PREFIX.length).split(':')[0];
  if (!['assignee', 'assign', 'done', 'close'].includes(action)) return false;
  if (action === 'assignee' && interaction.isUserSelectMenu?.()) {
    await handleAssigneeSelect(interaction, deps);
    return true;
  }
  if (!interaction.isButton?.()) return false;

  const thread = validateTicketInteraction(interaction);
  const embed = requireTicketMessage(interaction.message, interaction.client?.user?.id);
  await ensureTicketActor(interaction, embed);
  if (action === 'assign') await handleAssignButton(interaction, thread, deps);
  else if (action === 'done') await handleDoneButton(interaction, thread, deps);
  else if (action === 'close') await handleCloseButton(interaction, thread, deps);
  else return false;

  return true;
}