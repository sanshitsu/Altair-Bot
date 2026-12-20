import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { config } from '../config.js';
import { UserFacingError } from '../errors.js';
import { analyzeAttachments } from '../services/analysis.js';
import { extractEmbedText } from '../services/channelContext.js';
import { generateImage } from '../services/imageGeneration.js';
import { limiter } from '../services/limiter.js';
import { describeError, limiterText } from '../ui/messages.js';
import { logger } from '../utils/logger.js';

const TYPING_REFRESH_MS = 8000;
const MAX_QUOTED_PROMPT_CHARS = 300;
const REPLY_MENTIONS = Object.freeze({ parse: [], repliedUser: true });

const DIRECT_IMAGE_GEN_RE = /^(?:(?:buatkan|buatin)(?:\s+(?:saya|aku|kami|dong))?(?:\s+(?:sebuah|satu|1))?\s+gambar|generate(?:kan)?(?:\s+(?:sebuah|satu|1))?\s+gambar)(?=$|[\s+:\-–—])(?:\s*[+:\-–—]\s*|\s*)([\s\S]*)$/i;
const MENTION_IMAGE_GEN_RE = /^(?:(?:halo|hai|hei|hi|permisi)[\s,!.]*)?(?:(?:tolong|coba|bisa|mau|minta|boleh)(?:\s+(?:dong|ya|bantu))?\s+)?(?:(?:buatkan|buatin|buat|bikin|bikinin|generate(?:kan)?)(?:\s+(?:saya|aku|kami|dong))?(?:\s+(?:sebuah|satu|1))?\s+(?:gambar|ilustrasi)|(?:gambar(?:kan|in)|lukis(?:kan)?|ilustrasi(?:kan)?)(?:\s+(?:saya|aku|dong))?)(?=$|[\s+:\-–—])(?:\s*[+:\-–—]\s*|\s*)([\s\S]*)$/i;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Mengenali command pembuatan gambar pada pesan Discord:
 * - Langsung: `buatkan gambar <konteks>`, `buatkan gambar + <konteks>`, `buatkan gambar: <konteks>`,
 *   `buatkan aku gambar <konteks>`, `buatin gambar <konteks>`, `generate gambar <konteks>`
 * - Dengan mention `@Altair`: termasuk tanda baca setelah mention (`@Altair, buatkan gambar ...`),
 *   sapaan/kata sopan (`tolong/coba/bisa`), dan variasi (`buat/bikin/bikinin/gambarin/ilustrasikan ...`)
 *
 * @param {string} rawContent
 * @param {{ botId?: string | null, hasBotMention?: boolean }} [options]
 * @returns {{ prompt: string, isMention: boolean } | null}
 */
export function parseImageGenCommand(rawContent, { botId = null, hasBotMention = false } = {}) {
  if (typeof rawContent !== 'string') return null;

  let text = rawContent.trim();
  if (!text) return null;

  let isMention = Boolean(hasBotMention);
  if (botId) {
    const mentionRegex = new RegExp(`<@!?${escapeRegExp(botId)}>`, 'gi');
    if (mentionRegex.test(text)) {
      isMention = true;
      text = text.replace(mentionRegex, '').replace(/^[\s,:;\-–—]+/, '').trim();
    }
  }

  const pattern = isMention ? MENTION_IMAGE_GEN_RE : DIRECT_IMAGE_GEN_RE;
  const match = text.match(pattern);
  if (!match) return null;

  const prompt = String(match[1] ?? '').trim();
  return { prompt, isMention };
}

function canAttachFilesInChannel(channel) {
  try {
    const me = channel?.guild?.members?.me;
    if (!me || typeof channel?.permissionsFor !== 'function') return true;
    const permissions = channel.permissionsFor(me);
    if (!permissions) return true;
    return permissions.has(PermissionFlagsBits.AttachFiles);
  } catch {
    return true;
  }
}

function startTypingIndicator(channel) {
  let stopped = false;
  let inFlight = false;

  const sendTyping = async () => {
    if (stopped || inFlight || typeof channel?.sendTyping !== 'function') return;
    inFlight = true;
    try {
      await channel.sendTyping();
    } catch (err) {
      logger.debug('Gagal mengirim indikator mengetik untuk generate gambar', { error: err.message });
    } finally {
      inFlight = false;
    }
  };

  void sendTyping();
  const timer = setInterval(() => void sendTyping(), TYPING_REFRESH_MS);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function replyToCommand(message, payload) {
  const safePayload = {
    ...payload,
    allowedMentions: REPLY_MENTIONS,
    failIfNotExists: false,
  };
  try {
    return await message.reply(safePayload);
  } catch (err) {
    logger.warn('Gagal membalas pesan command gambar, mencoba kirim ke channel', { error: err.message });
    if (typeof message.channel?.send === 'function') {
      try {
        return await message.channel.send({
          ...payload,
          allowedMentions: { parse: [] },
        });
      } catch (sendErr) {
        logger.error('Gagal mengirim hasil gambar ke channel', { error: sendErr.message });
      }
    }
    return null;
  }
}

function formatPromptPreview(prompt) {
  const singleLine = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_QUOTED_PROMPT_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_QUOTED_PROMPT_CHARS - 1).trimEnd()}…`;
}

function collectImageAttachments(message, referenced) {
  const found = [];
  for (const source of [message, referenced]) {
    for (const att of source?.attachments?.values?.() ?? []) {
      if (found.some((existing) => existing.id && existing.id === att.id)) continue;
      const contentType = String(att?.contentType ?? '').toLowerCase();
      const name = String(att?.name ?? '').toLowerCase();
      if (contentType.startsWith('image/') || /\.(?:png|jpe?g|webp|gif)$/i.test(name)) {
        found.push(att);
      }
    }
  }
  return found.slice(0, 2);
}

async function fetchReferencedMessageSafe(message, deps = {}) {
  if (!message?.reference?.messageId) return null;
  try {
    if (typeof deps.fetchReference === 'function') {
      return await deps.fetchReference(message);
    }
    if (typeof message.fetchReference === 'function') {
      return await message.fetchReference();
    }
    if (typeof message.channel?.messages?.fetch === 'function') {
      return await message.channel.messages.fetch(message.reference.messageId);
    }
  } catch (err) {
    logger.debug('Gagal mengambil pesan rujukan untuk command gambar (diabaikan)', { error: err?.message });
  }
  return null;
}

/**
 * Menangani command `buatkan gambar <konteks>` pada Discord lalu mengirim hasil gambar
 * sebagai lampiran yang membalas (reply) pesan command awal.
 *
 * @param {import('discord.js').Message} message
 * @param {{
 *   parsed?: { prompt: string, isMention: boolean } | null,
 *   generateImage?: typeof generateImage,
 *   imageGeneration?: object,
 *   fetchReference?: (msg: any) => Promise<any>,
 *   analyzeAttachments?: typeof analyzeAttachments,
 *   limiter?: typeof limiter,
 *   queueWaitMs?: number,
 * }} [deps]
 * @returns {Promise<boolean>} true jika pesan ditangani sebagai command generate gambar
 */
export async function handleImageGenCommand(message, deps = {}) {
  const botUser = message.client?.user;
  const botId = botUser?.id ?? null;
  const hasBotMention = Boolean(
    botUser && typeof message.mentions?.has === 'function' && message.mentions.has(botUser)
  );
  const parsed = deps.parsed ?? parseImageGenCommand(message.content, { botId, hasBotMention });
  if (!parsed) return false;

  const referenced = await fetchReferencedMessageSafe(message, deps);
  const referencedText = String(referenced?.content ?? '').trim() || extractEmbedText(referenced?.embeds);
  const imageAttachments = collectImageAttachments(message, referenced);

  const effectiveContext = parsed.prompt || (referencedText ? `Buat gambar berdasarkan konteks: ${referencedText.slice(0, 500)}` : '');
  if (!effectiveContext) {
    await replyToCommand(message, {
      content: 'Sertakan konteks gambar yang ingin dibuat, misalnya: `buatkan gambar kucing cyberpunk di malam hari`.',
    });
    return true;
  }

  if (!canAttachFilesInChannel(message.channel)) {
    await replyToCommand(message, {
      content: 'Saya tidak memiliki izin **Attach Files** di channel ini sehingga gambar tidak dapat dikirim.',
    });
    return true;
  }

  const activeLimiter = deps.limiter ?? limiter;
  const userKey = `${message.guildId ?? 'guild'}:${message.author.id}`;
  const channelKey = `${message.guildId ?? 'guild'}:${message.channelId ?? 'channel'}`;
  const queueWaitMs = deps.queueWaitMs ?? config.requestQueueWaitMs ?? 0;
  const slot = queueWaitMs > 0
    ? await activeLimiter.acquire({ userKey, channelKey, maxWaitMs: queueWaitMs })
    : activeLimiter.tryAcquire({ userKey, channelKey });

  if (!slot.ok) {
    await replyToCommand(message, { content: limiterText(slot) });
    return true;
  }

  const stopTyping = startTypingIndicator(message.channel);
  let refundCooldown = false;
  let analysis = null;

  try {
    let referenceImages = [];
    if (imageAttachments.length > 0) {
      try {
        analysis = await (deps.analyzeAttachments ?? analyzeAttachments)({
          attachments: imageAttachments,
        });
        referenceImages = (analysis?.images ?? []).slice(0, 2);
      } catch (attErr) {
        logger.debug('Lampiran referensi gambar tidak dapat dibaca; lanjutkan dari teks konteks', {
          error: attErr?.message,
        });
      }
    }

    const maxUploadBytes = Number(message.guild?.maximumUploadLimit) || config.imageGenMaxUploadBytes;
    const result = await (deps.generateImage ?? generateImage)(effectiveContext, {
      maxUploadBytes,
      referencedText: parsed.prompt ? referencedText : '',
      referenceImages,
      ...(deps.imageGeneration ?? {}),
    });

    const attachment = new AttachmentBuilder(result.buffer, {
      name: result.filename || 'altair-generated.png',
    });

    const caption = result.summary
      ? `${result.summary}\n> ${formatPromptPreview(parsed.prompt || effectiveContext)}`
      : `Ini hasil gambar yang Anda minta:\n> ${formatPromptPreview(result.prompt || effectiveContext)}`;

    await replyToCommand(message, {
      content: caption,
      files: [attachment],
    });
    return true;
  } catch (err) {
    if (err instanceof UserFacingError) {
      refundCooldown = true;
      await replyToCommand(message, { content: err.message });
      return true;
    }
    logger.warn('Pembuatan gambar dari command Discord gagal', {
      guildId: message.guildId,
      channelId: message.channelId,
      userId: message.author?.id,
      error: err?.message ?? String(err),
    });
    await replyToCommand(message, {
      content: describeError(err) || 'Gagal membuat gambar saat ini. Silakan coba lagi beberapa saat lagi.',
    });
    return true;
  } finally {
    stopTyping();
    slot.release({ refundCooldown });
    await analysis?.cleanup?.().catch(() => {});
  }
}
