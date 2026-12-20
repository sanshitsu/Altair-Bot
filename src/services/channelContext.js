import { ChannelType } from 'discord.js';
import { config } from '../config.js';
import { describeNow } from './prompt.js';

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;
const VIDEO_EXTENSIONS = /\.(?:mp4|m4v|mov|webm|avi|mpeg|mpg|wmv|flv|3gp)$/i;

function compactInline(value, maxChars = 80) {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned;
}

/**
 * Mengekstrak teks terbaca dari embed Discord (judul, deskripsi, field).
 * Berguna ketika bot lain atau Altair mengirim balasan berbentuk embed tanpa content polos.
 */
export function extractEmbedText(embeds) {
  if (!Array.isArray(embeds) || embeds.length === 0) return '';
  const blocks = [];
  for (const embed of embeds) {
    if (!embed) continue;
    const data = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
    const parts = [];
    if (data.title) parts.push(String(data.title).trim());
    if (data.description) parts.push(String(data.description).trim());
    if (Array.isArray(data.fields)) {
      for (const field of data.fields) {
        if (!field) continue;
        const name = String(field.name ?? '').trim();
        const value = String(field.value ?? '').trim();
        if (name && value) parts.push(`${name}: ${value}`);
        else if (value) parts.push(value);
        else if (name) parts.push(name);
      }
    }
    const text = parts.filter(Boolean).join('\n').trim();
    if (text) blocks.push(text);
  }
  return blocks.join('\n\n').trim();
}

function stickerItems(message) {
  if (!message?.stickers) return [];
  if (Array.isArray(message.stickers)) return message.stickers;
  if (typeof message.stickers.values === 'function') return [...message.stickers.values()];
  return [];
}

function attachmentMarkers(message) {
  const markers = new Set();
  for (const attachment of message?.attachments?.values?.() ?? []) {
    const type = String(attachment.contentType ?? '').toLowerCase();
    const name = String(attachment.name ?? '');
    if (type.startsWith('image/') || IMAGE_EXTENSIONS.test(name)) markers.add('[gambar]');
    else if (type.startsWith('video/') || VIDEO_EXTENSIONS.test(name)) markers.add('[video]');
    else markers.add('[berkas]');
  }
  if (Array.isArray(message?.embeds) && message.embeds.length > 0) markers.add('[embed]');
  if (stickerItems(message).length > 0) markers.add('[stiker]');
  return [...markers];
}

export function summarizeMessageAssets(message, referenced = null) {
  let images = 0;
  let videos = 0;
  let files = 0;
  const seenIds = new Set();
  for (const src of [message, referenced]) {
    for (const att of src?.attachments?.values?.() ?? []) {
      const id = att.id ?? att.url ?? att.name;
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      const type = String(att.contentType ?? '').toLowerCase();
      const name = String(att.name ?? '');
      if (type.startsWith('image/') || IMAGE_EXTENSIONS.test(name)) images++;
      else if (type.startsWith('video/') || VIDEO_EXTENSIONS.test(name)) videos++;
      else files++;
    }
  }
  const embeds = (message?.embeds?.length ?? 0) + (referenced?.embeds?.length ?? 0);
  const stickers = [...stickerItems(message), ...stickerItems(referenced)];

  const parts = [];
  if (images > 0) parts.push(`${images} gambar`);
  if (videos > 0) parts.push(`${videos} video`);
  if (files > 0) parts.push(`${files} berkas`);
  if (embeds > 0) parts.push(`${embeds} embed`);
  if (stickers.length > 0) {
    const names = stickers.map((s) => compactInline(s?.name, 24)).filter(Boolean).slice(0, 2);
    parts.push(names.length ? `stiker(${names.join(',')})` : `${stickers.length} stiker`);
  }
  return parts.join(', ');
}

export function detectDiscordRoomKind(channel) {
  if (!channel) return 'Text';
  const type = channel.type;
  if (type === ChannelType.PrivateThread) return 'PrivateThread';
  if (type === ChannelType.PublicThread || type === ChannelType.AnnouncementThread) {
    return channel.parent?.type === ChannelType.GuildForum ? 'ForumPost' : 'Thread';
  }
  if (typeof channel.isThread === 'function' && channel.isThread()) {
    return channel.parent?.type === ChannelType.GuildForum ? 'ForumPost' : 'Thread';
  }
  if (type === ChannelType.GuildForum) return 'Forum';
  if (type === ChannelType.GuildAnnouncement) return 'Announcement';
  if (type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice) return 'VoiceChat';
  return 'Text';
}

function collectMentionTargets(message, botId) {
  const targets = [];
  const users = message?.mentions?.users;
  if (users && typeof users.values === 'function') {
    for (const user of users.values()) {
      if (!user || user.id === botId) continue;
      targets.push(`@${user.globalName || user.username || user.id}`);
      if (targets.length >= 4) break;
    }
  }
  const roles = message?.mentions?.roles;
  if (roles && typeof roles.values === 'function' && targets.length < 6) {
    for (const role of roles.values()) {
      if (!role?.name) continue;
      targets.push(`@${role.name}`);
      if (targets.length >= 6) break;
    }
  }
  return targets.join(', ');
}

/**
 * Baris metadata lingkungan Discord 1-baris yang super hemat token namun lengkap.
 */
export function buildCompactDiscordContext(message, authorName, referenced = null) {
  const botId = message?.client?.user?.id;
  const guildName = compactInline(message?.guild?.name || message?.guildId || '-', 40);
  const channelName = compactInline(message?.channel?.name || message?.channelId || '-', 40);
  const roomKind = detectDiscordRoomKind(message?.channel);
  const parentName = message?.channel?.parent?.name ? compactInline(message.channel.parent.name, 32) : '';
  const location = parentName && (roomKind === 'Thread' || roomKind === 'PrivateThread' || roomKind === 'ForumPost')
    ? `#${channelName} (${roomKind} di #${parentName})`
    : `#${channelName} (${roomKind})`;
  const rawTopic = message?.channel?.topic || message?.channel?.parent?.topic || '';
  const topic = compactInline(rawTopic, 72) || '-';
  const username = message?.author?.username;
  const sender = username && username !== authorName ? `${authorName} (@${username})` : authorName;
  const mentions = collectMentionTargets(message, botId);
  const media = summarizeMessageAssets(message, referenced);

  const segments = [
    `Server=${guildName}`,
    location,
    `Topik: ${topic}`,
    `Pengirim: ${sender}`,
  ];
  if (mentions) segments.push(`Mention: ${mentions}`);
  if (media) segments.push(`Media: ${media}`);
  if (referenced) {
    const refAuthor = displayName(referenced, botId);
    const refContent = String(referenced.content ?? '').trim() || extractEmbedText(referenced.embeds);
    const refSnippet = compactInline(refContent, 68) || '[media]';
    segments.push(`ReplyKe: ${refAuthor}: "${refSnippet}"`);
  }
  segments.push(`Waktu: ${describeNow()}`);

  return `[Ctx: ${segments.join(' | ')}]`;
}

function displayName(message, botId) {
  if (message.author?.id === botId) return 'Altair';
  return message.member?.displayName || message.author?.globalName || message.author?.username || 'Pengirim';
}

function messageText(message, maxChars) {
  const rawContent = String(message.content ?? '').replace(/\s+/g, ' ').trim();
  const content = rawContent || extractEmbedText(message.embeds).replace(/\s+/g, ' ').trim();
  const markers = attachmentMarkers(message);
  const suffix = markers.join(' ');
  if (!content && !suffix) return '(pesan kosong)';
  const separator = content && suffix ? ' ' : '';
  const availableContent = Math.max(0, maxChars - suffix.length - separator.length);
  const clipped = content.length > availableContent
    ? `${content.slice(0, Math.max(0, availableContent - 1))}…`
    : content;
  return [clipped, suffix].filter(Boolean).join(separator);
}

function createdAt(message) {
  if (Number.isFinite(message.createdTimestamp)) return message.createdTimestamp;
  try {
    return BigInt(message.id);
  } catch {
    return null;
  }
}

function compareMessages(a, b) {
  const aTime = createdAt(a);
  const bTime = createdAt(b);
  if (typeof aTime === 'number' && typeof bTime === 'number') return aTime - bTime;
  if (typeof aTime === 'bigint' && typeof bTime === 'bigint') return aTime < bTime ? -1 : aTime > bTime ? 1 : 0;
  return 0;
}

export async function fetchChannelHistory(message, {
  limit = config.channelContextMessages,
  fetchMessages = (options) => message.channel.messages.fetch(options),
  onRawMessages = null,
} = {}) {
  if (limit <= 0 || !message.channel?.messages?.fetch) return [];
  const fetched = await fetchMessages({ limit: Math.min(100, limit + 1) });
  const values = Array.isArray(fetched) ? fetched : [...(fetched?.values?.() ?? [])];
  if (typeof onRawMessages === 'function') onRawMessages(values);
  return values
    .filter((entry) => entry?.id !== message.id)
    .filter((entry) => (
      !entry.author?.bot
      || entry.author.id === message.client?.user?.id
      || (message.author?.bot && entry.author.id === message.author.id)
    ))
    .sort(compareMessages)
    .slice(-limit);
}

export function buildMentionContext(message, authorName, history, referenced = null, {
  maxMessageChars = config.channelContextMessageChars,
} = {}) {
  const botId = message.client?.user?.id;
  const rows = [...history];
  const referencedId = referenced?.id || message.reference?.messageId;
  if (referenced && !rows.some((entry) => entry.id === referencedId)) {
    rows.unshift(referenced);
  }
  rows.sort(compareMessages);

  const guildName = message.guild?.name || message.guild?.id || message.guildId || '-';
  const channelName = message.channel?.name || message.channelId || '-';
  const rawTopic = message.channel?.topic || message.channel?.parent?.topic || '-';
  const topic = rawTopic.length > 140 ? `${rawTopic.slice(0, 139)}…` : rawTopic;
  const historyLines = rows.map((entry) => (
    `${displayName(entry, botId)}: ${messageText(entry, maxMessageChars)}`
  ));

  return [
    '[KONTEKS]',
    `Server: ${guildName}`,
    `Channel: #${channelName} | Topik: ${topic}`,
    `Pengirim: ${authorName}`,
    'Riwayat (lama ke baru):',
    ...(historyLines.length ? historyLines : ['(belum ada pesan sebelumnya)']),
  ].join('\n');
}
