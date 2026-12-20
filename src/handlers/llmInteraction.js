import { performance } from 'node:perf_hooks';
import { config } from '../config.js';
import { limiter } from '../services/limiter.js';
import { describeError, limiterText } from '../ui/messages.js';
import { InteractionResponder, safeEphemeralReply } from '../ui/responder.js';
import { logFailure, scopeFromInteraction } from './context.js';
import { answerAndDeliver } from './deliverAnswer.js';
import { createRequestTiming } from '../utils/requestTiming.js';

/**
 * Pola standar untuk semua interaksi yang memanggil AI (slash command, menu konteks, tombol):
 *
 *  1. Pembatas (cooldown / sibuk / penuh) diperiksa SEBELUM apa pun — sinkron dan tanpa race.
 *  2. `deferReply` segera (status "berpikir") agar tidak terkena batas 3 detik Discord.
 *  3. Permintaan dirakit, dijawab, lalu dikirim. Kegagalan apa pun berujung pesan ramah, bukan diam.
 *  4. Slot selalu dilepas di `finally`.
 *
 * @param {import('discord.js').RepliableInteraction} interaction
 * @param {{
 *   label: string,
 *   deps?: { generate?: Function },
 *   buildRequest: () => Promise<Omit<Parameters<typeof answerAndDeliver>[0], 'responder' | 'scope' | 'label' | 'canEmbed'>>,
 * }} options
 */
export async function runLlmInteraction(interaction, { label, buildRequest, deps = {} }) {
  const timing = createRequestTiming({
    requestId: interaction.id,
    kind: 'slash_command',
    startedAt: performance.now(),
  });
  const limiterStartedAt = performance.now();
  // Batas antre interaksi dijaga <= 1500ms agar deferReply tidak pernah melewati batas 3 detik Discord
  const queueWaitMs = Math.min(1500, Math.max(0, config.requestQueueWaitMs ?? 0));
  const slot = queueWaitMs > 0
    ? await limiter.acquire({
        userKey: `${interaction.guildId}:${interaction.user.id}`,
        channelKey: `${interaction.guildId}:${interaction.channelId}`,
        maxWaitMs: queueWaitMs,
      })
    : limiter.tryAcquire({
        userKey: `${interaction.guildId}:${interaction.user.id}`,
        channelKey: `${interaction.guildId}:${interaction.channelId}`,
      });
  timing.record('interaction_validation_and_limiter', limiterStartedAt);
  if (!slot.ok) {
    await safeEphemeralReply(interaction, limiterText(slot));
    timing.finish({ label });
    return;
  }

  const responder = new InteractionResponder(interaction, { timing });

  try {
    const deferStartedAt = performance.now();
    await responder.begin();
    timing.record('discord_defer_reply', deferStartedAt);
    const requestBuildStartedAt = performance.now();
    const request = await buildRequest();
    timing.record('slash_request_assembly', requestBuildStartedAt);
    await answerAndDeliver({
      responder,
      timing,
      scope: scopeFromInteraction(interaction),
      label,
      canEmbed: true,
      deps,
      ...request,
    });
  } catch (err) {
    logFailure('Error saat memproses interaksi', err, { label, userId: interaction.user.id });
    await responder.fail(describeError(err));
  } finally {
    slot.release();
    timing.finish({ label });
  }
}
