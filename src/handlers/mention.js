import { performance } from 'node:perf_hooks';
import { BOT_NAME } from '../constants.js';
import { config } from '../config.js';
import { isAdmin } from '../guards/adminOnly.js';
import { analyzeAttachments } from '../services/analysis.js';
import { generatePersonaText } from '../services/personaText.js';
import { neutralizeMarkers } from '../utils/sanitize.js';
import { getModelCatalog, keyPool } from '../services/llm.js';
import { limiter } from '../services/limiter.js';
import { getTaskMeta, resolveTaskKey } from '../services/prompt.js';
import { getChannelMessages, getSession, getSessionStats, resetSession } from '../services/session.js';
import { buildModelPayload, buildHelpPayload, buildStatusPayload } from '../ui/panels.js';
import {
  MSG,
  describeError,
  greetingText,
  limiterText,
  tooLongText,
  unsupportedFilesText,
} from '../ui/messages.js';
import { withSafeMentions, MessageResponder, canEmbedInChannel } from '../ui/responder.js';
import { logger } from '../utils/logger.js';
import { parseUtilityCommand } from '../utils/parseUtility.js';
import {
  buildSessionNote,
  detectTaskFromChannel,
  logFailure,
  scopeFromMessage,
} from './context.js';
import { answerAndDeliver } from './deliverAnswer.js';
import { switchModel } from './modelSwitch.js';
import { formatSearchResults, searchWeb } from '../services/webSearch.js';
import { buildCompactDiscordContext, buildMentionContext, extractEmbedText, fetchChannelHistory } from '../services/channelContext.js';
import {
  checkAntigravityHealth,
  getAntigravityQuickChoices,
  getAntigravityStatusSummary,
} from '../services/antigravityBridge.js';
import {
  ALLOWED_CODE_EXTENSIONS,
  buildCodeFilePromptInstruction,
  isCodeFileRequest,
  isCodeRevisionFollowUp,
} from '../services/codeFiles.js';
import { resolveServerMentionPlan } from '../services/memberMentions.js';
import { buildAltairTools, createAltairToolHandler } from './tools.js';

const TYPING_REFRESH_MS = 8000;

export function parseSearchRequest(text) {
  const input = String(text ?? '').trim();
  const imageMatch = input.match(/^(?:carikan|cari|search)\s+(?:gambar|image)\s*(?:tentang|untuk|mengenai|:)?\s*(.+)$/i);
  if (imageMatch) return { type: 'image', query: imageMatch[1].trim() };
  const topicMatch = input.match(/^(?:cari|search)\s+(?:topik|informasi|info|web)\s*(?:tentang|mengenai|:)?\s*(.+)$/i);
  if (topicMatch) return { type: 'topic', query: topicMatch[1].trim() };
  return null;
}

export function isUtilityMention(args) {
  const knownModels = [
    ...getModelCatalog().map((model) => model.value),
    ...getAntigravityQuickChoices(config.antigravityEnabled).map((item) => item.value),
  ];
  return Boolean(parseUtilityCommand(args, { knownModels }));
}

/**
 * Membalas pesan dengan aman; pesan sistem/validasi/cooldown TIDAK memanggil LLM secara bawaan (0 token).
 */
async function safeReply(message, payload, deps = {}, { rewriteContent = false } = {}) {
  const replyPayload = (rewriteContent || typeof deps.generatePersonaText === 'function') && typeof payload?.content === 'string'
    ? {
        ...payload,
        content: await generatePersonaText({
          prompt: `Sampaikan inti pesan operasional berikut dengan suara Altair. Pertahankan semua fakta dan instruksi:\n${payload.content}`,
          fallback: payload.content,
        }, { generate: deps.generatePersonaText }),
      }
    : payload;
  const safePayload = withSafeMentions(replyPayload);
  try {
    return await message.reply({ ...safePayload, failIfNotExists: false });
  } catch (err) {
    logger.warn('Gagal membalas pesan, mencoba kirim langsung ke channel', { error: err.message });
    try {
      return await message.channel.send(safePayload);
    } catch (sendErr) {
      logger.error('Gagal mengirim pesan ke channel', { error: sendErr.message });
      return null;
    }
  }
}

/** Menampilkan indikator mengetik Discord selama permintaan diproses. */
function startTypingIndicator(channel, { sendImmediately = true } = {}) {
  let stopped = false;
  let inFlight = false;

  const sendTyping = async () => {
    if (stopped || inFlight || typeof channel?.sendTyping !== 'function') return;
    inFlight = true;
    try {
      await channel.sendTyping();
    } catch (err) {
      logger.debug('Gagal mengirim indikator mengetik', { error: err.message });
    } finally {
      inFlight = false;
    }
  };

  if (sendImmediately) void sendTyping();
  const timer = setInterval(() => void sendTyping(), TYPING_REFRESH_MS);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Seluruh lampiran dari pesan utama dan pesan yang di-reply (tanpa duplikat). */
function collectAttachments(message, referenced) {
  const all = [];
  for (const att of message?.attachments?.values?.() ?? []) all.push(att);
  for (const att of referenced?.attachments?.values?.() ?? []) {
    if (!all.some((a) => a.id === att.id)) all.push(att);
  }
  return all;
}

/** Kalimat permintaan bawaan bila pengguna hanya melampirkan media tanpa teks. */
function defaultRequestFor(analysis) {
  if (analysis.counts.images === 0 && analysis.counts.videos > 0) return '(Pengguna meminta QC / review terhadap video yang dilampirkan)';
  if (analysis.counts.images > 0 && analysis.counts.videos === 0) {
    return '(Pengguna meminta QC / review terhadap lampiran gambar di atas)';
  }
  return '(Pengguna meminta QC / review terhadap lampiran di atas)';
}

function warningsFrom({ errors = [], unsupportedFiles = [] }) {
  return [...errors, ...(unsupportedFiles.length > 0 ? [unsupportedFilesText(unsupportedFiles)] : [])];
}

/** Perintah utilitas lewat mention: help, reset, status, model [nama]. */
async function handleUtility(message, utility, deps = {}) {
  const botMention = message.client?.user ? `<@${message.client.user.id}>` : `@${BOT_NAME}`;
  const asEmbed = canEmbedInChannel(message.channel);

  switch (utility.type) {
    case 'help': {
      const defaultIntro = 'Saya Altair. Saya menangani percakapan, pemeriksaan desain, audit brief, diskusi konsep, hingga pengelolaan task.';
      const intro = typeof deps.generatePersonaText === 'function'
        ? await generatePersonaText({
            prompt: `Buat pengantar panduan Altair 1-2 kalimat dengan nada tegas dan lugas khas Altair dari Re:Creators (tidak puitis berlebihan). Fakta: Altair menangani percakapan, pemeriksaan desain, audit brief, diskusi konsep, hingga pengelolaan task. Pengguna memanggil Altair dengan mention ${botMention}; gambar/video draft dapat dilampirkan untuk QC. Jangan tulis daftar command karena akan ditampilkan terpisah.`,
            fallback: defaultIntro,
          }, { generate: deps.generatePersonaText })
        : defaultIntro;
      await safeReply(message, buildHelpPayload({ botMention, asEmbed, intro }), deps);
      return;
    }

    case 'reset': {
      const deleted = resetSession(message.guildId, message.channelId, message.author.id);
      await safeReply(message, { content: deleted ? MSG.resetDone : MSG.resetNone }, deps);
      return;
    }

    case 'status': {
      const admin = await isAdmin(message);
      let antigravity = null;
      if (admin) {
        let available;
        if (config.antigravityEnabled) {
          const health = await (deps.checkAntigravityHealth ?? checkAntigravityHealth)().catch(() => ({ available: null }));
          available = health?.available ?? null;
        }
        antigravity = getAntigravityStatusSummary({ available });
      }
      await safeReply(
        message,
        buildStatusPayload({
          uptimeMs: process.uptime() * 1000,
          pingMs: message.client?.ws?.ping,
          sessions: getSessionStats(),
          activeRequests: limiter.activeCount,
          maxConcurrent: config.maxConcurrentRequests,
          provider: admin ? config.llmProvider : null,
          model: admin ? config.llmModel : null,
          qcModel: admin ? config.llmQcModel : null,
          fallbackProviders: admin ? config.fallbackProviders : null,
          imageGenProvider: admin ? config.imageGenProvider : null,
          antigravity,
          asEmbed,
        })
      );
      return;
    }

    case 'model': {
      const admin = await isAdmin(message);

      if (!utility.model) {
        let available;
        if (config.antigravityEnabled) {
          const health = await (deps.checkAntigravityHealth ?? checkAntigravityHealth)().catch(() => ({ available: null }));
          available = health?.available ?? null;
        }
        const antigravity = getAntigravityStatusSummary({ available });
        const defaultGuidance = antigravity.enabled && antigravity.mode === 'direct'
          ? `Obrolan utama saya beroperasi langsung lewat akun Gemini Pro AI (Antigravity \`${antigravity.model || 'bawaan akun'}\`); mesin API \`${config.llmModel}\` menangani QC media, tool, dan cadangan.`
          : `Saya beroperasi menggunakan model ${config.llmModel}.`;
        const guidance = typeof deps.generatePersonaText === 'function'
          ? await generatePersonaText({
              prompt: `Berikan satu kalimat singkat dan tegas tentang status mesin Altair. Fakta: ${defaultGuidance}; jangan sebut detail API key.`,
              fallback: defaultGuidance,
            }, { generate: deps.generatePersonaText })
          : defaultGuidance;
        await safeReply(
          message,
          buildModelPayload({
            provider: config.llmProvider,
            model: config.llmModel,
            qcModel: config.llmQcModel,
            poolStatus: keyPool.getStatus(config.llmModel),
            catalog: getModelCatalog(),
            admin,
            guidance,
            antigravity,
            antigravityChoices: getAntigravityQuickChoices(config.antigravityEnabled),
            fallbackProviders: config.fallbackProviders,
            imageGenProvider: config.imageGenProvider,
            asEmbed,
          })
        );
        return;
      }

      // Mengganti model berlaku untuk seluruh server → wajib administrator
      if (!admin) {
        await safeReply(message, { content: MSG.adminOnlyModel }, deps);
        return;
      }

      const responder = new MessageResponder(message);
      try {
        const result = await (deps.switchModel ?? switchModel)(utility.model);
        await responder.deliver([{ content: result.text }]);
      } catch (err) {
        logFailure('Gagal mengganti model lewat mention', err);
        await responder.fail(describeError(err));
      }
      return;
    }

    default:
      return;
  }
}

/**
 * Handler utama jalur mention (@Altair ...).
 *
 * @param {import('discord.js').Message} message
 * @param {string} args Teks setelah mention / prefix
 */
export async function handleMention(message, args, deps = {}) {
  const handlerStartedAt = performance.now();
  const { guildId, channelId } = message;
  const userId = message.author.id;
  const botId = message.client?.user?.id;
  const isBotAuthor = Boolean(message.author?.bot);
  const rawTrimmed = String(args ?? '')
    .replace(botId ? new RegExp(`<@!?${botId}>`, 'g') : /$^/, '')
    .trim();
  const trimmed = isBotAuthor && rawTrimmed.length > config.maxInputChars
    ? rawTrimmed.slice(0, config.maxInputChars).trim()
    : rawTrimmed;

  // 1. Perintah utilitas (help, reset, status, model) — khusus member manusia
  const knownUtilityModels = [
    ...getModelCatalog().map((m) => m.value),
    ...getAntigravityQuickChoices(config.antigravityEnabled).map((item) => item.value),
  ];
  const utility = isBotAuthor
    ? null
    : parseUtilityCommand(trimmed, { knownModels: knownUtilityModels });
  if (utility) {
    await handleUtility(message, utility, deps);
    return;
  }

  const searchRequest = isBotAuthor ? null : parseSearchRequest(trimmed);
  if (searchRequest?.type === 'topic') {
    try {
      const results = await (deps.searchWeb ?? searchWeb)(searchRequest.query, { type: searchRequest.type });
      await safeReply(message, {
        content: formatSearchResults(searchRequest.query, results, searchRequest.type),
        allowedMentions: { parse: [] },
      }, deps, { rewriteContent: false });
    } catch (error) {
      await safeReply(message, {
        content: error.message || 'Pencarian internet gagal.',
        allowedMentions: { parse: [] },
      }, deps, { rewriteContent: false });
    }
    return;
  }

  // 2. Validasi cepat (tanpa menyentuh cooldown)
  if (trimmed.length > config.maxInputChars) {
    if (!isBotAuthor) {
      await safeReply(message, { content: tooLongText(trimmed.length, config.maxInputChars) }, deps);
    }
    return;
  }

  const mightHaveInput =
    trimmed.length > 0 || (message.attachments?.size ?? 0) > 0 || Boolean(message.reference?.messageId);
  if (!mightHaveInput) {
    if (!isBotAuthor) {
      await safeReply(message, { content: greetingText(Math.random, userId) }, deps);
    }
    return;
  }

  // 3. Pesan slot (sinkron secara bawaan, atau mengantre singkat saat terjadi lonjakan multi-member)
  const validationStartedAt = performance.now();
  const queueWaitMs = deps.queueWaitMs ?? config.requestQueueWaitMs ?? 0;
  const slot = queueWaitMs > 0
    ? await limiter.acquire({ userKey: `${guildId}:${userId}`, channelKey: `${guildId}:${channelId}`, maxWaitMs: queueWaitMs })
    : limiter.tryAcquire({ userKey: `${guildId}:${userId}`, channelKey: `${guildId}:${channelId}` });
  deps.timing?.record('mention_validation_and_limiter', validationStartedAt);
  if (!slot.ok) {
    if (!isBotAuthor) {
      await safeReply(message, { content: limiterText(slot) }, deps);
    }
    return;
  }

  const responder = new MessageResponder(message, { timing: deps.timing });
  const stopTyping = startTypingIndicator(message.channel, { sendImmediately: !deps.typingStarted });
  let refundCooldown = false;
  let analysis = null;

  try {
    // Riwayat dan pesan yang di-reply tidak saling bergantung; ambil secara paralel.
    let rawChannelMessages = [];
    const historyPromise = fetchChannelHistory(message, {
      limit: deps.channelContextMessages ?? config.channelContextMessages,
      fetchMessages: deps.fetchChannelMessages,
      onRawMessages: (messages) => { rawChannelMessages = messages; },
    }).catch((err) => {
      logger.warn('Gagal mengambil riwayat channel untuk konteks Altair', {
        error: err.message,
        guildId,
        channelId,
      });
      return [];
    });
    const referencePromise = (async () => {
      let referenced = deps.referencedMessage ?? null;
      if (message.reference?.messageId && !referenced) {
        const referenceStartedAt = performance.now();
        try {
          referenced = await message.channel.messages.fetch(message.reference.messageId);
        } finally {
          deps.timing?.record('reply_reference_fetch', referenceStartedAt);
        }
      }
      return { referenced };
    })().catch((error) => ({ error }));
    const [history, referenceResult] = await Promise.all([historyPromise, referencePromise]);
    if (referenceResult.error) {
      logger.warn('Gagal mengambil pesan yang di-reply; permintaan dihentikan agar konteks tidak hilang', {
        error: referenceResult.error.message,
        guildId,
        channelId,
        userId,
      });
      refundCooldown = true;
      if (!isBotAuthor) {
        await responder.fail(MSG.replyUnavailable);
      }
      return;
    }
    const referenced = referenceResult.referenced;

    // 5. Task: perintah eksplisit di awal pesan; bila tidak, dikenali dari nama channel saat ada media
    const firstToken = trimmed.split(/\s+/)[0] ?? '';
    const explicitTask = isBotAuthor ? null : resolveTaskKey(firstToken);
    const userPrompt = neutralizeMarkers(explicitTask ? trimmed.slice(firstToken.length).trim() : trimmed);
    const channelTask = detectTaskFromChannel(message.channel);

    // 6. Media: gambar/video untuk QC dan validasi brand pada gambar
    const mediaStartedAt = performance.now();
    const allAttachments = collectAttachments(message, referenced);
    analysis = await analyzeAttachments({
      attachments: allAttachments,
      fetchImpl: deps.fetchImpl,
      deps: deps.analysis,
    });
    deps.timing?.record('attachment_download_and_analysis', mediaStartedAt);
    const taskKey = explicitTask ?? (analysis.hasMaterial ? channelTask : null);
    const taskMeta = getTaskMeta(taskKey);
    const warnings = warningsFrom({ errors: analysis.warnings, unsupportedFiles: analysis.unsupportedFiles });

    const promptStartedAt = performance.now();
    const storedReminder = referenced
      ? getChannelMessages(guildId, channelId).find(
          (entry) => entry.role === 'assistant' && entry.messageId === referenced.id
        )
      : null;
    const rawReferencedContent = storedReminder?.text
      ?? (String(referenced?.content ?? '').trim() || extractEmbedText(referenced?.embeds));
    const referencedText = neutralizeMarkers(String(rawReferencedContent ?? '').trim());
    const hasUserText = userPrompt.length > 0;

    // 7. Tidak ada bahan yang bisa diperiksa
    if (!hasUserText && !analysis.hasMaterial && !referencedText) {
      refundCooldown = true;
      if (!isBotAuthor) {
        await responder.deliver([{ content: warnings.length > 0 ? warnings.map((w) => `- ⚠️ ${w}`).join('\n') : greetingText(Math.random, userId) }]);
      }
      return;
    }

    // 8. Rakit konteks untuk model (kombinasi 1-baris [Ctx: ...] ringkas + blok [KONTEKS])
    const memberContextStartedAt = performance.now();
    const authorName = message.member?.displayName || message.author.username;
    const parts = [
      buildCompactDiscordContext(message, authorName, referenced),
      buildMentionContext(message, authorName, history, referenced),
    ];
    deps.timing?.metric(
      'cached_member_and_guild_context_ms',
      performance.now() - memberContextStartedAt
    );

    if (taskMeta) parts.push(`[TASK KHUSUS: ${taskMeta.name}]`);
    if (analysis.metadataBlock) parts.push(analysis.metadataBlock);
    parts.push(...analysis.blocks);

    if (referenced) {
      const refAuthor = referenced.author?.id === botId
        ? 'Altair'
        : (referenced.member?.displayName || referenced.author?.username || 'User');
      parts.push(`[PESAN YANG DI-REPLY] (dari ${refAuthor}):\n${referencedText || '(Pesan hanya berisi lampiran media)'}`);
      const followUp = hasUserText ? userPrompt : analysis.hasMaterial ? defaultRequestFor(analysis) : '';
      parts.push(`[KETIKAN LANJUTAN USER]\n${followUp}`);
    }
    const latestMessage = hasUserText
      ? userPrompt
      : analysis.hasMaterial
        ? defaultRequestFor(analysis)
        : '';
    const mentionPlan = await resolveServerMentionPlan({
      message,
      userText: latestMessage,
      rawChannelMessages,
      history,
      referenced,
      searchMembers: deps.searchMembers,
      fetchMember: deps.fetchMember,
    });
    if (mentionPlan.promptBlock) parts.push(mentionPlan.promptBlock);
    const hasCodeAttachment = allAttachments.some((att) => {
      const ext = /\.([a-z0-9]+)$/i.exec(String(att?.name ?? '').trim())?.[1]?.toLowerCase() ?? '';
      return Boolean(ext && ALLOWED_CODE_EXTENSIONS.has(ext));
    });
    const isDirectCodeRequest = !taskKey && isCodeFileRequest(latestMessage);
    const isCodeRevision = !taskKey && !isDirectCodeRequest && isCodeRevisionFollowUp(latestMessage, {
      referencedText,
      sessionMessages: getSession(guildId, channelId, userId),
      hasCodeAttachment,
    });
    const wantsCodeFile = isDirectCodeRequest || isCodeRevision;
    if (wantsCodeFile) parts.push(buildCodeFilePromptInstruction({ isRevision: isCodeRevision }));
    parts.push(`[PESAN]\n${latestMessage}`);
    deps.timing?.record('prompt_and_context_assembly', promptStartedAt);

    // 9. Jalankan Altair dan kirim hasilnya
    await answerAndDeliver({
      responder,
      timing: deps.timing,
      scope: scopeFromMessage(message),
      taskKey,
      promptText: parts.join('\n\n'),
      userMessage: latestMessage,
      images: analysis.images,
      imageRefs: analysis.imageRefs,
      fileParts: analysis.fileParts,
      sessionNote: buildSessionNote(trimmed || '(tanpa teks)', [], analysis.images.slice(0, analysis.counts.images)),
      warnings,
      title: taskMeta?.name ?? null,
      label: 'mention',
      canEmbed: canEmbedInChannel(message.channel),
      attachButtons: !isBotAuthor,
      mentionPlan,
      forceCodeFile: wantsCodeFile,
      tools: buildAltairTools({
        includeImageSearch: !wantsCodeFile,
        includeImageGen: !wantsCodeFile,
        includeGif: !wantsCodeFile,
        includeCodeFile: true,
        includeAntigravity: wantsCodeFile ? false : (deps.antigravityEnabled ?? config.antigravityEnabled),
      }),
      toolHandler: createAltairToolHandler({
        maxUploadBytes: Number(message.guild?.maximumUploadLimit) || config.imageSearchMaxUploadBytes,
        taskKey,
        requesterId: userId,
        referenceImages: analysis.images.slice(0, 2),
        deps,
      }),
      deps,
    });
  } catch (err) {
    logFailure('Error saat memproses pesan', err, { guildId, channelId, userId });
    if (!isBotAuthor) {
      await responder.fail(describeError(err));
    }
  } finally {
    stopTyping();
    slot.release({ refundCooldown });
    await analysis?.cleanup?.().catch((err) => logger.warn('Pembersihan media sementara gagal', { error: err.message }));
    deps.timing?.metric('mention_handler_total_ms', performance.now() - handlerStartedAt);
  }
}
