import { config } from '../config.js';
import { isAdmin } from '../guards/adminOnly.js';
import { checkAntigravityHealth, getAntigravityStatusSummary } from '../services/antigravityBridge.js';
import { limiter } from '../services/limiter.js';
import { getSessionStats } from '../services/session.js';
import { buildStatusPayload } from '../ui/panels.js';
import { safeEphemeralReply } from '../ui/responder.js';
import { createSlash } from './shared.js';

export const statusCommand = {
  data: createSlash('status', 'Lihat status Altair: uptime, latensi, koneksi AI, dan permintaan aktif'),

  async execute(interaction, deps = {}) {
    const admin = await isAdmin(interaction);
    let antigravity = null;
    if (admin) {
      let available;
      if (config.antigravityEnabled) {
        const health = await (deps.checkAntigravityHealth ?? checkAntigravityHealth)().catch(() => ({ available: null }));
        available = health?.available ?? null;
      }
      antigravity = getAntigravityStatusSummary({ available });
    }

    await safeEphemeralReply(
      interaction,
      buildStatusPayload({
        uptimeMs: process.uptime() * 1000,
        pingMs: interaction.client?.ws?.ping,
        sessions: getSessionStats(),
        activeRequests: limiter.activeCount,
        maxConcurrent: config.maxConcurrentRequests,
        provider: admin ? config.llmProvider : null,
        model: admin ? config.llmModel : null,
        qcModel: admin ? config.llmQcModel : null,
        fallbackProviders: admin ? config.fallbackProviders : null,
        imageGenProvider: admin ? config.imageGenProvider : null,
        antigravity,
      })
    );
  },
};
