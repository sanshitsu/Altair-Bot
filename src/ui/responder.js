import { performance } from 'node:perf_hooks';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { DISCORD_LIMITS } from '../constants.js';
import { logger } from '../utils/logger.js';
import { generatePersonaText } from '../services/personaText.js';

const REPLY_MENTIONS = { parse: [], repliedUser: false };
const SAFE_MENTIONS = { parse: [] };
const SNOWFLAKE_ID_RE = /^\d{17,20}$/;
const MAX_SAFE_MENTION_USERS = 10;
const PROGRESS_INTERVAL_MS = 1000;

export function withSafeMentions(payload) {
  const existing = payload?.allowedMentions;
  if (existing && Array.isArray(existing.users) && existing.users.length > 0) {
    const safeUsers = [
      ...new Set(existing.users.filter((id) => typeof id === 'string' && SNOWFLAKE_ID_RE.test(id))),
    ].slice(0, MAX_SAFE_MENTION_USERS);
    if (safeUsers.length > 0) {
      return {
        ...payload,
        allowedMentions: {
          parse: [],
          users: safeUsers,
          ...(typeof existing.repliedUser === 'boolean' ? { repliedUser: existing.repliedUser } : {}),
        },
      };
    }
  }
  return { ...payload, allowedMentions: SAFE_MENTIONS };
}

function createProgressPublisher(publish) {
  let current = '';
  let published = '';
  let lastAttemptAt = 0;
  let initialAttempted = false;
  let timer = null;
  let inFlight = Promise.resolve();

  const send = async () => {
    const text = current;
    if (!text || text === published) return;
    initialAttempted = true;
    lastAttemptAt = Date.now();
    try {
      await publish(text);
      published = text;
    } catch (err) {
      logger.debug('Gagal memperbarui jawaban streaming', { error: err.message });
    }
  };

  return {
    push(text) {
      current = String(text).slice(0, DISCORD_LIMITS.content);
      if (!current || current === published) return Promise.resolve();

      if (!initialAttempted) {
        inFlight = inFlight.then(send);
        return inFlight;
      }

      if (!timer) {
        const delay = Math.max(0, PROGRESS_INTERVAL_MS - (Date.now() - lastAttemptAt));
        timer = setTimeout(() => {
          timer = null;
          inFlight = inFlight.then(send);
        }, delay);
      }
      return Promise.resolve();
    },

    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await inFlight;
      if (current !== published) {
        inFlight = inFlight.then(send);
        await inFlight;
      }
    },
  };
}

/**
 * Apakah Altair memiliki izin melihat dan mengirim pesan di channel/thread ini?
 */
export function canSendInChannel(channel) {
  try {
    const me = channel?.guild?.members?.me;
    if (!me || typeof channel?.permissionsFor !== 'function') return true;
    const permissions = channel.permissionsFor(me);
    if (!permissions) return true;
    if (!permissions.has(PermissionFlagsBits.ViewChannel)) return false;
    const isThread = typeof channel?.isThread === 'function' && channel.isThread();
    return permissions.has(isThread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages);
  } catch {
    return true;
  }
}

/**
 * Apakah Altair boleh mengirim embed di channel ini? (Tanpa izin Embed Links,
 * embed tampil kosong; pada kasus itu Altair beralih ke teks biasa.)
 */
export function canEmbedInChannel(channel) {
  try {
    const me = channel?.guild?.members?.me;
    if (!me || typeof channel?.permissionsFor !== 'function') return true;
    const permissions = channel.permissionsFor(me);
    if (!permissions) return true;
    return permissions.has(PermissionFlagsBits.EmbedLinks);
  } catch {
    return true;
  }
}

/**
 * Responder untuk jalur mention: mengirim jawaban setelah selesai diproses.
 *
 * Prinsip ketahanan:
 * - jika penyuntingan gagal (pesan dihapus, dll.), jawaban dikirim ulang sebagai pesan baru;
 * - kegagalan setelah jawaban terkirim TIDAK PERNAH menimpa jawaban dengan pesan galat.
 */
export class MessageResponder {
  /** @param {import('discord.js').Message} message */
  constructor(message, { timing } = {}) {
    this.message = message;
    this.timing = timing;
    this.delivered = false;
    this.deliveryStarted = false;
    this.progressMessage = null;
    this.progressPublisher = createProgressPublisher(async (content) => {
      const publishStartedAt = performance.now();
      const payload = { content, allowedMentions: REPLY_MENTIONS, failIfNotExists: false };
      if (this.progressMessage) {
        await this.progressMessage.edit(payload);
      } else {
        this.progressMessage = await this.message.reply(payload);
      }
      if (!this.progressTimingRecorded) {
        this.progressTimingRecorded = true;
        this.timing?.metric('discord_first_progress_publish_ms', this.timing.elapsed());
      }
      this.timing?.record('discord_progress_publish', publishStartedAt);
    });
  }

  get channel() {
    return this.message.channel;
  }

  progress(text) {
    return this.progressPublisher.push(text);
  }

  /** @param {Array<{ content?: string, embeds?: any[], components?: any[] }>} payloads */
  async deliver(payloads) {
    const deliveryStartedAt = performance.now();
    const deliveryPayloads = payloads.filter(Boolean);
    if (deliveryPayloads.length === 0) return;
    if (this.deliveryStarted) {
      logger.warn('Pengiriman jawaban duplikat diabaikan');
      return;
    }
    this.deliveryStarted = true;
    deliveryPayloads[deliveryPayloads.length - 1] = withSafeMentions(
      deliveryPayloads[deliveryPayloads.length - 1]
    );
    const [first, ...rest] = deliveryPayloads;

    await this.progressPublisher.flush();
    await this.#deliverFirst(first);

    for (const payload of rest) {
      try {
        await this.channel.send({ ...payload, allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS });
      } catch (err) {
        logger.warn('Gagal mengirim bagian lanjutan jawaban', { error: err.message });
        break;
      }
    }
    this.timing?.record('discord_final_delivery', deliveryStartedAt);
  }

  async #deliverFirst(payload) {
    if (this.progressMessage) {
      try {
        await this.progressMessage.edit({
          content: '',
          ...payload,
          allowedMentions: payload.allowedMentions ?? REPLY_MENTIONS,
        });
        this.delivered = true;
        return;
      } catch (err) {
        logger.warn('Menyunting jawaban streaming gagal, jawaban dikirim sebagai pesan baru', { error: err.message });
      }
    }

    try {
      await this.message.reply({
        ...payload,
        allowedMentions: payload.allowedMentions ?? REPLY_MENTIONS,
        failIfNotExists: false,
      });
      this.delivered = true;
      return;
    } catch (err) {
      logger.warn('Membalas pesan gagal, mencoba kirim langsung ke channel', { error: err.message });
    }

    await this.channel.send({ ...payload, allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS });
    this.delivered = true;
  }

  /** Menyampaikan pesan galat — hanya bila jawaban belum terkirim. */
  async fail(text) {
    await this.progressPublisher.flush();
    if (this.delivered) {
      logger.warn('Kesalahan terjadi setelah jawaban terkirim; pesan galat tidak ditampilkan', { text });
      return;
    }

    const payload = withSafeMentions({ content: text });
    if (this.progressMessage) {
      try {
        await this.progressMessage.edit({ ...payload, embeds: [], components: [] });
        return;
      } catch (err) {
        logger.warn('Menyunting jawaban streaming menjadi pesan galat gagal', { error: err.message });
      }
    }

    try {
      await this.message.reply({ ...payload, failIfNotExists: false });
      return;
    } catch {
      /* lanjut ke cadangan berikutnya */
    }

    try {
      await this.channel.send(payload);
    } catch (err) {
      logger.error('Gagal menyampaikan pesan galat ke pengguna', { error: err.message });
    }
  }
}

/**
 * Responder untuk jalur interaksi (slash command, menu konteks, tombol).
 * `begin()` memakai deferReply (status "berpikir" bawaan Discord) agar tidak terkena batas 3 detik.
 */
export class InteractionResponder {
  /**
   * @param {import('discord.js').RepliableInteraction} interaction
   * @param {{ ephemeral?: boolean }} [options]
   */
  constructor(interaction, { ephemeral = false, timing } = {}) {
    this.interaction = interaction;
    this.timing = timing;
    this.ephemeral = ephemeral;
    this.delivered = false;
    this.progressPublisher = createProgressPublisher(async (content) => {
      const publishStartedAt = performance.now();
      await this.interaction.editReply({ content, allowedMentions: SAFE_MENTIONS });
      if (!this.progressTimingRecorded) {
        this.progressTimingRecorded = true;
        this.timing?.metric('discord_first_progress_publish_ms', this.timing.elapsed());
      }
      this.timing?.record('discord_progress_publish', publishStartedAt);
    });
  }

  get #flags() {
    return this.ephemeral ? { flags: MessageFlags.Ephemeral } : {};
  }

  async begin() {
    if (!this.interaction.deferred && !this.interaction.replied) {
      await this.interaction.deferReply(this.#flags);
    }
    return this;
  }

  progress(text) {
    return this.progressPublisher.push(text);
  }

  /** @param {Array<{ content?: string, embeds?: any[], components?: any[] }>} payloads */
  async deliver(payloads) {
    const deliveryStartedAt = performance.now();
    const deliveryPayloads = payloads.filter(Boolean);
    if (deliveryPayloads.length === 0) return;
    deliveryPayloads[deliveryPayloads.length - 1] = withSafeMentions(
      deliveryPayloads[deliveryPayloads.length - 1]
    );
    const [first, ...rest] = deliveryPayloads;

    await this.progressPublisher.flush();
    await this.#deliverFirst(first);

    for (const payload of rest) {
      try {
        await this.interaction.followUp({
          ...payload,
          ...this.#flags,
          allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS,
        });
      } catch (err) {
        logger.warn('Gagal mengirim bagian lanjutan jawaban (followUp)', { error: err.message });
        break;
      }
    }
    this.timing?.record('discord_final_delivery', deliveryStartedAt);
  }

  async #deliverFirst(payload) {
    try {
      await this.interaction.editReply({
        content: '',
        ...payload,
        allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS,
      });
      this.delivered = true;
      return;
    } catch (err) {
      logger.warn('editReply gagal, mencoba followUp', { error: err.message });
    }

    try {
      await this.interaction.followUp({
        ...payload,
        ...this.#flags,
        allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS,
      });
      this.delivered = true;
      return;
    } catch (err) {
      logger.warn('followUp gagal, mencoba kirim langsung ke channel', { error: err.message });
    }

    if (!this.ephemeral && typeof this.interaction.channel?.send === 'function') {
      await this.interaction.channel.send({ ...payload, allowedMentions: payload.allowedMentions ?? SAFE_MENTIONS });
      this.delivered = true;
      return;
    }

    throw new Error('Seluruh jalur pengiriman jawaban gagal.');
  }

  async fail(text) {
    await this.progressPublisher.flush();
    if (this.delivered) {
      logger.warn('Kesalahan terjadi setelah jawaban terkirim; pesan galat tidak ditampilkan', { text });
      return;
    }

    const payload = withSafeMentions({ content: text });
    try {
      await this.interaction.editReply({ ...payload, embeds: [], components: [] });
      return;
    } catch {
      /* lanjut ke cadangan */
    }

    try {
      await this.interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
    } catch (err) {
      logger.error('Gagal menyampaikan pesan galat interaksi ke pengguna', { error: err.message });
    }
  }
}

/**
 * Membalas interaksi secara ephemeral (hanya terlihat pengirim) dengan aman.
 * Tidak pernah melempar error: kegagalan hanya dicatat.
 *
 * @param {import('discord.js').RepliableInteraction} interaction
 * @param {string | { content?: string, embeds?: any[] }} content
 */
export async function safeEphemeralReply(interaction, content, { generate } = {}) {
  const replyContent = typeof content === 'string' && typeof generate === 'function'
    ? await generatePersonaText({
        prompt: `Sampaikan inti pesan operasional berikut dengan suara Altair. Pertahankan semua fakta dan instruksi:\n${content}`,
        fallback: content,
      }, { generate })
    : content;
  const payload = withSafeMentions(
    typeof replyContent === 'string'
      ? { content: replyContent, flags: MessageFlags.Ephemeral }
      : { ...replyContent, flags: MessageFlags.Ephemeral }
  );

  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
  } catch (err) {
    // 10062 = Unknown interaction (kedaluwarsa), 40060 = sudah dijawab
    logger.warn('Gagal membalas interaksi secara ephemeral', { code: err?.code, error: err?.message });
  }
}
