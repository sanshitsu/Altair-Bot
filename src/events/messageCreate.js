import { performance } from 'node:perf_hooks';
import { config } from '../config.js';
import { handleGifCommand } from '../commands/gif.js';
import { handleImageGenCommand, parseImageGenCommand } from '../commands/imageGen.js';
import { selectContextualReplyGif } from '../services/gifs.js';
import { handleMention, isUtilityMention } from '../handlers/mention.js';
import { analyzeMessageIntent, handleTaskMessage } from '../handlers/taskWorkflow.js';
import { extractEmbedText } from '../services/channelContext.js';
import { syncD2DWebhookMessage } from '../services/d2dWebhookSync.js';
import { canSendInChannel } from '../ui/responder.js';
import { parseCommand } from '../utils/parseCommand.js';
import { logger } from '../utils/logger.js';
import { createRequestTiming } from '../utils/requestTiming.js';

const MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;
const MESSAGE_DEDUP_LIMIT = 2000;
const BOT_REPLY_TRACKER_LIMIT = 500;
const processedMessageIds = new Map();
const processingUsers = new Map();
const botReplyHistory = new Map();

/**
 * Event handler untuk event messageCreate Discord.
 * Terbuka untuk seluruh member di dalam server (guild).
 *
 * @param {import('discord.js').Message} message
 */
export async function onMessageCreate(message, deps = {}) {
  const receivedAt = performance.now();
  if (!message || !message.author || message.system) return;

  if (message.webhookId) {
    await (deps.syncD2DWebhook ?? syncD2DWebhookMessage)(message, { isUpdate: false });
    return;
  }

  const inGuild = typeof message.inGuild === 'function' ? message.inGuild() : Boolean(message.guild);
  if (!inGuild) return;

  const botUser = message.client?.user;
  const botId = botUser?.id;
  const isOtherBot = Boolean(message.author?.bot);
  if (isOtherBot) {
    if (!botId || message.author.id === botId) return;
    if (!message.reference?.messageId) return;
  } else {
    resetBotReplyTurns(message.guildId, message.channelId);
  }

  if (!canSendInChannel(message.channel)) {
    logger.debug('Mengabaikan pesan di channel tanpa izin kirim', {
      guildId: message.guildId,
      channelId: message.channelId,
    });
    return;
  }
  if (!claimMessage(message.id)) {
    logger.debug('Event messageCreate duplikat diabaikan', { messageId: message.id });
    return;
  }

  if (!isOtherBot && await handleGifCommand(message, deps.gifCommand)) return;

  if (!isOtherBot) {
    const hasBotMentionForImageGen = typeof message.mentions?.has === 'function'
      ? message.mentions.has(botUser)
      : false;
    const imageGenParsed = parseImageGenCommand(message.content, {
      botId,
      hasBotMention: hasBotMentionForImageGen,
    });
    if (imageGenParsed) {
      await runWithUserLock(message, async () => {
        await (deps.handleImageGen ?? handleImageGenCommand)(message, {
          ...(deps.imageGenCommand ?? {}),
          parsed: imageGenParsed,
        });
      });
      return;
    }
  }

  const command = parseCommand(message.content, {
    botId,
    prefix: config.commandPrefix,
  });
  const hasDirectMention = !isOtherBot && (
    typeof message.mentions?.has === 'function'
      ? message.mentions.has(botUser)
      : Boolean(command?.isMention)
  );
  const isThread = typeof message.channel?.isThread === 'function' && message.channel.isThread();

  const handler = deps.handle ?? handleMention;
  const cleanedContent = hasDirectMention
    ? command?.args ?? cleanMention(message.content, botId)
    : cleanMention(message.content, botId);
  const chatArgs = cleanedContent || (isOtherBot ? cleanMention(extractEmbedText(message.embeds), botId) : '');

  let timing = hasDirectMention
    ? createRequestTiming({ requestId: message.id, kind: 'mention', startedAt: receivedAt })
    : null;
  const validationStartedAt = receivedAt;
  timing?.record('event_validation_and_routing', validationStartedAt);

  // Discord typing starts before reply lookup and intent classification.
  if (hasDirectMention && typeof message.channel?.sendTyping === 'function') {
    timing?.metric('discord_typing_started_ms', timing.elapsed());
    const typingStartedAt = performance.now();
    try {
      Promise.resolve(message.channel.sendTyping()).then(
        () => timing?.record('discord_typing_ack', typingStartedAt),
        (error) => logger.debug('Gagal mengirim indikator mengetik awal', { error: error.message })
      );
    } catch (error) {
      logger.debug('Gagal mengirim indikator mengetik awal', { error: error.message });
    }
  }

  const respondAsChat = async (referencedMessage = null) => {
    await handler(message, chatArgs, {
      ...deps.handleMentionOptions,
      ...(timing ? { timing, typingStarted: hasDirectMention } : {}),
      ...(referencedMessage ? { referencedMessage } : {}),
    });
  };

  try {
    // Thread yang sudah ada tidak pernah menjadi pemicu untuk membuat tiket baru.
    if (isThread && hasDirectMention) {
      await runWithUserLock(message, respondAsChat);
      return;
    }

    // Hindari fetchReference sia-sia untuk reply antar-member biasa bila target reply sudah diketahui dari payload Discord
    const repliedUserId = message.mentions?.repliedUser?.id;
    if (!hasDirectMention && repliedUserId && botId && repliedUserId !== botId) {
      return;
    }

    let referencedMessage = null;
    if (message.reference?.messageId) {
      const referenceStartedAt = performance.now();
      try {
        referencedMessage = await (deps.fetchReference
          ? deps.fetchReference(message)
          : typeof message.fetchReference === 'function'
            ? message.fetchReference()
            : message.channel.messages.fetch(message.reference.messageId));
        if (!timing && referencedMessage?.author?.id === botId) {
          timing = createRequestTiming({ requestId: message.id, kind: 'reply', startedAt: receivedAt });
        }
        timing?.record('reply_reference_fetch', referenceStartedAt);
      } catch (error) {
        timing?.record('reply_reference_fetch', referenceStartedAt);
        // Jangan pernah menyela percakapan member lain bila pesan ini bahkan tidak me-mention Altair
        if (!hasDirectMention) {
          logger.debug('Abaikan kegagalan baca reply pada pesan non-mention', {
            guildId: message.guildId,
            channelId: message.channelId,
            error: error.message,
          });
          return;
        }
        logger.warn('Gagal mengambil konteks pesan reply', {
          guildId: message.guildId,
          channelId: message.channelId,
          error: error.message,
        });
        try {
          await message.reply({
            content: '⚠️ Saya tidak dapat membaca pesan yang Anda balas. Kirim ulang permintaan Anda.',
            allowedMentions: { parse: [] },
            failIfNotExists: false,
          });
        } catch (replyError) {
          logger.warn('Gagal memberi tahu member bahwa konteks reply tidak tersedia', {
            error: replyError.message,
          });
        }
        return;
      }
    }

    const isReplyToAltair = Boolean(referencedMessage && referencedMessage.author?.id === botId);
    if (isOtherBot && !isReplyToAltair) return;
    if (!hasDirectMention && !isReplyToAltair) return;

    // Smart Trigger Filter: abaikan reply kosong/stiker murni tanpa teks & tanpa lampiran agar tidak boros token AI
    const hasAttachments = (message.attachments?.size ?? 0) > 0;
    const hasStickers = (message.stickers?.size ?? (Array.isArray(message.stickers) ? message.stickers.length : 0)) > 0;
    if (isOtherBot && !chatArgs && !hasAttachments) {
      logger.debug('Mengabaikan reply kosong dari bot lain tanpa teks maupun lampiran', {
        messageId: message.id,
        botAuthorId: message.author.id,
      });
      return;
    }
    if (!hasDirectMention && isReplyToAltair && !chatArgs && !hasAttachments && hasStickers) {
      const stickers = Array.isArray(message.stickers)
        ? message.stickers
        : [...(message.stickers?.values?.() ?? [])];
      const stickerName = stickers.map((item) => item?.name).filter(Boolean).join(' ');
      try {
        const selectStickerReply = deps.selectContextualReplyGif ?? selectContextualReplyGif;
        const gifUrl = await selectStickerReply(
          {
            promptText: String(referencedMessage?.content ?? ''),
            replyText: '',
            stickerName,
          },
          {
            scope: { guildId: message.guildId, channelId: message.channelId, userId: message.author.id },
            ...(deps.gifCommand ?? {}),
          }
        );
        if (gifUrl) {
          await message.reply({
            content: gifUrl,
            allowedMentions: { parse: [] },
            failIfNotExists: false,
          });
        }
      } catch (error) {
        logger.debug('Balasan sticker GIF untuk reply stiker dilewati', {
          messageId: message.id,
          error: error.message,
        });
      }
      return;
    }

    if (!timing) timing = createRequestTiming({ requestId: message.id, kind: 'reply', startedAt: receivedAt });
    await runWithUserLock(message, async () => {
      if (isOtherBot) {
        const allowed = consumeBotReplyTurn(message.guildId, message.channelId, message.author.id, {
          maxTurns: deps.botReplyMaxTurns ?? config.botReplyMaxTurns,
          windowMs: deps.botReplyWindowMs ?? config.botReplyWindowMs,
          now: deps.now,
        });
        if (!allowed) {
          logger.warn('Batas balasan beruntun ke bot lain tercapai; jeda sementara untuk mencegah loop', {
            guildId: message.guildId,
            channelId: message.channelId,
            botAuthorId: message.author.id,
          });
          return;
        }
        await respondAsChat(referencedMessage);
        return;
      }

      if (isThread) {
        await respondAsChat(referencedMessage);
        return;
      }

      if (hasDirectMention && isUtilityMention(chatArgs)) {
        await respondAsChat(referencedMessage);
        return;
      }

      let isWorkTicket = false;
      let intent = null;
      const intentStartedAt = performance.now();
      try {
        intent = await (deps.analyzeMessageIntent ?? analyzeMessageIntent)(message, {
          text: chatArgs,
          referencedMessage,
          classifier: deps.intentClassifier,
        });
        isWorkTicket = intent?.is_work_task === true
          && ['CEK_DESAIN', 'TASK_BARU'].includes(intent.ticket_type);
      } catch (error) {
        logger.warn('Intent pesan gagal divalidasi; default ke obrolan', {
          guildId: message.guildId,
          channelId: message.channelId,
          userId: message.author.id,
          error: error.message,
        });
      } finally {
        timing?.record('intent_validation', intentStartedAt);
      }

      if (isWorkTicket === false) {
        await respondAsChat(referencedMessage);
        return;
      }

      await (deps.handleTaskMessage ?? handleTaskMessage)(message, {
        ...deps.taskWorkflow,
        timing,
        text: chatArgs,
        referencedMessage,
        intent,
      });
    });
  } finally {
    timing?.finish();
  }
}

function cleanMention(content, botId) {
  if (!botId) return String(content ?? '').trim();
  return String(content ?? '')
    .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
    .trim();
}

function claimMessage(messageId) {
  if (!messageId) return true;

  const now = Date.now();
  for (const [id, timestamp] of processedMessageIds) {
    if (now - timestamp < MESSAGE_DEDUP_TTL_MS) break;
    processedMessageIds.delete(id);
  }

  if (processedMessageIds.has(messageId)) return false;
  processedMessageIds.set(messageId, now);
  while (processedMessageIds.size > MESSAGE_DEDUP_LIMIT) {
    processedMessageIds.delete(processedMessageIds.keys().next().value);
  }
  return true;
}

async function runWithUserLock(message, action) {
  const key = `${message.guildId ?? 'guild'}:${message.author.id}`;
  if (processingUsers.has(key)) {
    logger.debug('Pesan diabaikan karena Altair sedang memproses permintaan member ini', {
      guildId: message.guildId,
      userId: message.author.id,
      messageId: message.id,
    });
    return false;
  }

  const token = message.id ?? Symbol(key);
  processingUsers.set(key, token);
  try {
    await action();
    return true;
  } finally {
    if (processingUsers.get(key) === token) processingUsers.delete(key);
  }
}

function resetBotReplyTurns(guildId, channelId) {
  const prefix = `${guildId ?? 'guild'}:${channelId ?? 'channel'}:`;
  for (const key of botReplyHistory.keys()) {
    if (key.startsWith(prefix)) botReplyHistory.delete(key);
  }
}

function consumeBotReplyTurn(guildId, channelId, authorId, {
  maxTurns = config.botReplyMaxTurns,
  windowMs = config.botReplyWindowMs,
  now = Date.now,
} = {}) {
  if (!Number.isFinite(maxTurns) || maxTurns <= 0) return true;
  const currentTime = now();
  const key = `${guildId ?? 'guild'}:${channelId ?? 'channel'}:${authorId}`;

  for (const [entryKey, timestamps] of botReplyHistory) {
    const recent = timestamps.filter((ts) => currentTime - ts < windowMs);
    if (recent.length === 0) botReplyHistory.delete(entryKey);
    else if (recent.length !== timestamps.length) botReplyHistory.set(entryKey, recent);
  }

  const recentForBot = botReplyHistory.get(key) ?? [];
  if (recentForBot.length >= maxTurns) return false;

  recentForBot.push(currentTime);
  botReplyHistory.set(key, recentForBot);
  while (botReplyHistory.size > BOT_REPLY_TRACKER_LIMIT) {
    botReplyHistory.delete(botReplyHistory.keys().next().value);
  }
  return true;
}
