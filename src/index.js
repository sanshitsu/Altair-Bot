// Altair memuat konfigurasi, event Discord, jadwal pengingat, dan siklus shutdown.
// Entry point dipanggil oleh npm scripts, Altair.cmd, dan Altair Launcher.
import fs from 'node:fs';
import path from 'node:path';
import { AttachmentBuilder, Client, EmbedBuilder, Events, GatewayIntentBits, Options, Partials } from 'discord.js';
import { config, loadConfig } from './config.js';
import { BOT_NAME } from './constants.js';
import { registerCommands } from './bot/registerCommands.js';
import { acquireSingleInstance, releaseSingleInstance } from './bot/singleInstance.js';
import { onInteractionCreate } from './events/interactionCreate.js';
import { onMessageCreate } from './events/messageCreate.js';
import { getSystemPrompt } from './services/prompt.js';
import { checkAntigravityHealth } from './services/antigravityBridge.js';
import { flushSessions, loadSessionsFromDisk } from './services/session.js';
import { readCustomReminder, startDailyReminders } from './services/dailyReminders.js';
import { handleD2DLauncherRequest } from './services/d2dLauncher.js';
import { deliverD2DRecap } from './services/d2dRecap.js';
import { generateD2DWeeklyPlaintextRecap } from './services/d2dPlaintextRecap.js';
import { scheduleD2DDmAutoDelete, startD2DDmAutoDeleteWatcher } from './services/d2dDmAutoDelete.js';
import { backfillD2DWebhookMessages, syncD2DWebhookMessage } from './services/d2dWebhookSync.js';
import { generateAnnouncementDraft, listAnnouncementTargets, sendAnnouncement } from './services/announcement.js';
import { sendStartupGif } from './services/startupGif.js';
import { logger } from './utils/logger.js';
import { sweepStaleTempFiles } from './services/tempFiles.js';
import { STOP_FILE } from './paths.js';

/** Login dengan percobaan ulang untuk gangguan jaringan sesaat (token salah tidak diulang). */
async function loginWithRetry(client, token, { attempts = 5, baseDelayMs = 2000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.login(token);
      return;
    } catch (err) {
      const fatal = err?.code === 'TokenInvalid' || err?.code === 'DisallowedIntents' || attempt >= attempts;
      if (fatal) throw err;

      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      logger.warn(`Login ke Discord gagal (percobaan ${attempt}/${attempts}); mencoba lagi dalam ${delayMs / 1000} detik`, {
        error: err.message,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function bootstrap() {
  // 1. Validasi konfigurasi lebih dulu (fail fast) — sebelum menyentuh file PID
  try {
    loadConfig({ validate: true });
  } catch (err) {
    logger.error(`Gagal memuat konfigurasi: ${err.message}`);
    console.error(`\n${err.message}\n`);
    process.exit(1);
  }

  for (const warning of config.warnings) logger.warn(warning);

  // 2. Pastikan hanya satu Altair yang berjalan (mencegah balasan ganda)
  const instance = acquireSingleInstance();
  if (!instance.ok) {
    if (instance.writeError) {
      logger.error(`Tidak dapat mengunci instans ${BOT_NAME}: ${instance.writeError}`);
    } else {
      logger.error(`${BOT_NAME} sudah berjalan (PID: ${instance.existingPid}). Jalankan "npm stop" terlebih dahulu.`);
    }
    process.exit(1);
  }
  try {
    const request = JSON.parse(fs.readFileSync(STOP_FILE, 'utf8'));
    const requestAge = Date.now() - request.requestedAt;
    if (
      request.pid !== process.pid ||
      !Number.isInteger(request.pid) ||
      !Number.isFinite(request.requestedAt) ||
      requestAge < 0 ||
      requestAge > 30000
    ) fs.unlinkSync(STOP_FILE);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('File permintaan stop lama tidak dapat dibersihkan', { error: err.message });
      try { fs.unlinkSync(STOP_FILE); } catch {}
    }
  }
  logger.info(`Memulai ${BOT_NAME} (PID: ${process.pid})...`);

  // 3. Preload system prompt
  try {
    getSystemPrompt();
    logger.info('System prompt berhasil dimuat');
  } catch (err) {
    logger.error('Gagal membaca system prompt', { error: err.message });
    releaseSingleInstance();
    process.exit(1);
  }

  logger.info('Konfigurasi pencarian gambar internet aktif', {
    provider: config.imageSearchProvider,
    hasApiKey: Boolean(config.imageSearchApiKey),
  });
  logger.info('Konfigurasi pembuatan gambar aktif', {
    provider: config.imageGenProvider,
    model: config.imageGenModel || 'default',
    hasApiKey: Boolean(config.imageGenApiKey),
  });
  if (config.antigravityEnabled) {
    void checkAntigravityHealth().then(({ available }) => {
      if (available) {
        logger.info('Bridge Agent Google Antigravity siap', {
          mode: config.antigravityMode,
          effort: config.antigravityEffort,
          executable: config.antigravityExecutable,
        });
      } else {
        logger.warn('ANTIGRAVITY_ENABLED aktif tetapi executable CLI tidak ditemukan; bot tetap berjalan dengan LLM utama', {
          executable: config.antigravityExecutable,
        });
      }
    });
  }

  // 4. Pulihkan riwayat percakapan (hanya bila SESSION_PERSIST=true)
  if (config.sessionPersist) {
    const restored = loadSessionsFromDisk();
    logger.info(`Riwayat percakapan dipulihkan dari disk: ${restored} sesi`);
  }

  // 5. Discord Client dengan cache terbatas, partials aman untuk thread/reply, dan mention aman
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    partials: [Partials.Channel, Partials.Message],
    allowedMentions: { parse: [], repliedUser: true },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 20,
      PresenceManager: 0,
    }),
    sweepers: {
      ...Options.DefaultSweeperSettings,
      messages: { interval: 300, lifetime: 1800 },
    },
  });

  let shuttingDown = false;
  let stopDailyReminders = () => {};
  let reminderClient = null;
  let recapTriggerInFlight = false;
  const recapTriggerFile = path.join(config.dataDir, 'd2d-recap-trigger.json');

  const recapTriggerTimer = setInterval(async () => {
    if (recapTriggerInFlight || !reminderClient || !config.discordGuildId) return;
    let trigger;
    try {
      if (!fs.existsSync(recapTriggerFile)) return;
      trigger = JSON.parse(fs.readFileSync(recapTriggerFile, 'utf8'));
    } catch {
      return;
    }
    if (!trigger || trigger.status !== 'pending') return;
    if (Date.now() - Number(trigger.requestedAt || 0) > 5 * 60 * 1000) return;

    recapTriggerInFlight = true;
    try {
      const mode = trigger.mode === 'weekly' ? 'weekly' : 'daily';
      const dateKey = String(trigger.dateKey || '').trim();
      const recipients = [...new Set((config.d2dRecapDmUserIds || []).map((id) => String(id).trim()).filter(Boolean))];
      const channelId = config.d2dReminderChannelId;

      if (mode === 'weekly') {
        const weekly = await generateD2DWeeklyPlaintextRecap({
          guildId: config.discordGuildId,
          dateKey,
          timeZone: config.timezone,
          exportsDir: config.d2dExportsDir,
        });
        const buf = Buffer.from(weekly.content, 'utf8');
        const fileName = `D2D_Multimedia_Weekly_${weekly.dateKey}.txt`;
        const summaryMsg = `📊 **Rekap Mingguan D2D Multimedia (${weekly.startDate} s/d ${weekly.endDate})** — dipicu oleh ${trigger.requestedBy?.name || 'Leader'}.`;

        if (channelId) {
          try {
            const ch = await reminderClient.channels.fetch(channelId);
            if (ch?.isTextBased() && typeof ch.send === 'function') {
              await ch.send({
                content: summaryMsg,
                files: [new AttachmentBuilder(buf, { name: fileName })],
                allowedMentions: { parse: [] },
              });
            }
          } catch (err) {
            logger.warn('Gagal kirim rekap mingguan ke channel D2D', { error: err.message });
          }
        }
        for (const uid of recipients) {
          try {
            const user = await reminderClient.users.fetch(uid);
            const sentDm = await user.send({
              content: `${summaryMsg}\n*🔒 DM privasi D2D ini akan terhapus otomatis dalam 6 jam.*`,
              files: [new AttachmentBuilder(buf, { name: fileName })],
              allowedMentions: { parse: [] },
            });
            scheduleD2DDmAutoDelete({
              channelId: sentDm?.channelId || sentDm?.channel?.id,
              messageId: sentDm?.id,
              kind: 'recap',
              dataDir: config.dataDir,
            });
          } catch (err) {
            logger.warn('Gagal kirim DM rekap mingguan D2D', { userId: uid, error: err.message });
          }
        }
      } else {
        await deliverD2DRecap(reminderClient, {
          guildId: config.discordGuildId,
          dateKey,
          force: true,
          resend: true,
          manual: true,
          alsoSendToChannel: true,
          recipientUserIds: recipients,
          channelId,
          allowedWebhookIds: config.d2dWebhookIds,
          timeZone: config.timezone,
          exportsDir: config.d2dExportsDir,
          includeTxtAttachment: true,
        });
      }

      fs.writeFileSync(recapTriggerFile, `${JSON.stringify({
        ...trigger,
        status: 'completed',
        completedAt: Date.now(),
      }, null, 2)}\n`, 'utf8');
      logger.info('Send Recap Now dari D2D Client berhasil dikirim ke Channel D2D & DM penerima rekap', {
        mode,
        dateKey,
        requestedBy: trigger.requestedBy?.name || 'Leader',
      });
    } catch (err) {
      logger.error('Gagal memproses trigger Send Recap Now dari D2D Client', { error: err.message });
      try {
        fs.writeFileSync(recapTriggerFile, `${JSON.stringify({
          ...trigger,
          status: 'failed',
          error: err.message,
          failedAt: Date.now(),
        }, null, 2)}\n`, 'utf8');
      } catch {}
    } finally {
      recapTriggerInFlight = false;
    }
  }, 2000);
  recapTriggerTimer.unref();

  let otpQueueInFlight = false;
  const otpQueueFile = path.join(config.dataDir, 'd2d-auth-otp-queue.json');
  const otpQueueTimer = setInterval(async () => {
    if (otpQueueInFlight || !reminderClient) return;
    let queueData;
    try {
      if (!fs.existsSync(otpQueueFile)) return;
      queueData = JSON.parse(fs.readFileSync(otpQueueFile, 'utf8'));
    } catch {
      return;
    }
    const items = Array.isArray(queueData?.items) ? queueData.items : [];
    const pendingItems = items.filter((item) => item?.status === 'pending' && item.discordId && item.code);
    if (pendingItems.length === 0) return;

    otpQueueInFlight = true;
    let changed = false;
    try {
      const now = Date.now();
      for (const item of pendingItems) {
        if (item.expiresAt && now > Number(item.expiresAt)) {
          item.status = 'failed';
          item.error = 'Permintaan kode OTP sudah kedaluwarsa.';
          delete item.code;
          changed = true;
          continue;
        }
        try {
          const user = await reminderClient.users.fetch(String(item.discordId).trim());
          if (!user || typeof user.send !== 'function') {
            throw new Error('Akun Discord tidak dapat menerima DM.');
          }
          const formattedCode = `${String(item.code).slice(0, 3)} ${String(item.code).slice(3)}`;
          const embed = new EmbedBuilder()
            .setColor(0xd4ff2a)
            .setTitle('🔐 Kode Verifikasi Login D2D Multimedia')
            .setDescription([
              `Halo **${item.member || 'Member'}**, ada permintaan login D2D Multimedia dari perangkat **${item.deviceName || 'PC'}**.`,
              '',
              `Kode OTP Anda: **\`${formattedCode}\`**`,
              'Berlaku selama **3 menit** (sekali pakai).',
              '',
              '⚠️ *Jika bukan Anda yang mencoba login, abaikan pesan ini — jangan berikan kode ini kepada siapa pun.*',
            ].join('\n'))
            .setTimestamp(new Date());

          const sentOtpMsg = await user.send({
            content: `🔐 Kode login D2D Multimedia: **${formattedCode}**`,
            embeds: [embed],
            allowedMentions: { parse: [] },
          });
          const dmChId = sentOtpMsg?.channelId || sentOtpMsg?.channel?.id || '';
          const dmMsgId = sentOtpMsg?.id || '';
          if (dmChId && dmMsgId) {
            scheduleD2DDmAutoDelete({
              channelId: dmChId,
              messageId: dmMsgId,
              kind: 'otp',
              dataDir: config.dataDir,
            });
          }
          item.status = 'sent';
          item.sentAt = Date.now();
          item.dmChannelId = dmChId;
          item.dmMessageId = dmMsgId;
          delete item.code;
          changed = true;
          logger.info('DM kode OTP login D2D terkirim', {
            member: item.member,
            discordId: item.discordId,
            deviceName: item.deviceName,
          });
        } catch (err) {
          item.status = 'failed';
          item.error = err?.code === 50007
            ? 'DM Discord Anda tertutup. Aktifkan "Direct Messages" dari server ini di pengaturan privasi Discord.'
            : (err?.message || 'Gagal mengirim DM kode OTP.');
          delete item.code;
          changed = true;
          logger.warn('Gagal mengirim DM kode OTP login D2D', {
            member: item.member,
            discordId: item.discordId,
            error: err?.message,
          });
        }
      }
      if (changed) {
        fs.writeFileSync(otpQueueFile, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
      }
    } finally {
      otpQueueInFlight = false;
    }
  }, 1000);
  otpQueueTimer.unref();
  const stopRequestTimer = setInterval(() => {
    try {
      const request = JSON.parse(fs.readFileSync(STOP_FILE, 'utf8'));
      if (request.pid !== process.pid) return;
      const requestAge = Date.now() - request.requestedAt;
      if (
        !Number.isInteger(request.pid) ||
        !Number.isFinite(request.requestedAt) ||
        requestAge < 0 ||
        requestAge > 30000
      ) {
        fs.unlinkSync(STOP_FILE);
        return;
      }
      fs.unlinkSync(STOP_FILE);
      shutdown('permintaan launcher');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn('Permintaan shutdown Altair tidak dapat dibaca', { error: err.message });
        try { fs.unlinkSync(STOP_FILE); } catch {}
      }
    }
  }, 1000);
  stopRequestTimer.unref();
  let stopDmAutoDelete = () => {};
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Menerima sinyal ${signal}. ${BOT_NAME} menutup koneksi...`);
    clearInterval(stopRequestTimer);
    clearInterval(recapTriggerTimer);
    clearInterval(otpQueueTimer);
    try { stopDmAutoDelete(); } catch {}

    const forceTimer = setTimeout(() => {
      logger.warn('Shutdown melewati batas waktu; keluar paksa');
      releaseSingleInstance();
      process.exit(1);
    }, 8000);
    forceTimer.unref?.();

    try {
      await flushSessions();
    } catch (err) {
      logger.error('Gagal menyimpan memori percakapan saat Altair shutdown', { error: err.message });
    }
    try {
      stopDailyReminders();
    } catch (err) {
      logger.error('Gagal menghentikan pengingat Altair', { error: err.message });
    }
    try {
      await client.destroy();
    } catch (err) {
      logger.error('Gagal menutup koneksi Discord Altair', { error: err.message });
    }
    releaseSingleInstance();
    process.exit(exitCode);
  };

  let stdinBuffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuffer += chunk;
    const commands = stdinBuffer.split(/\r?\n/);
    stdinBuffer = commands.pop() || '';
    for (const command of commands) {
      const line = command.trim();
      if (line === 'ALTAIR_SHUTDOWN') {
        shutdown('permintaan launcher');
        continue;
      }
      if (!line || line.length > 10000) continue;

      let request;
      try {
        request = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof request.requestId !== 'string' || request.requestId.length > 100) continue;
      void handleLauncherRequest(client, request);
    }
  });

  async function handleLauncherRequest(activeClient, request) {
    let response;
    try {
      if (request.command === 'announcement:generate') {
        response = {
          ok: true,
          draft: await generateAnnouncementDraft(request.input, { channelId: request.channelId }),
        };
      } else if (request.command === 'announcement:send') {
        response = {
          ok: true,
          ...(await sendAnnouncement(activeClient, request.content, {
            guildId: request.guildId,
            channelId: request.channelId,
          })),
        };
      } else if (request.command === 'announcement:targets') {
        response = {
          ok: true,
          targets: await listAnnouncementTargets(activeClient),
        };
      } else if (request.command === 'reminders:reload') {
        if (!reminderClient) throw new Error('Altair belum siap menjadwalkan pengingat.');
        stopDailyReminders();
        stopDailyReminders = startDailyReminders(reminderClient, {
          channelId: config.dailyReminderChannelId,
          d2dChannelId: config.d2dReminderChannelId,
          d2dRecapChannelId: config.d2dRecapChannelId,
          d2dRecapDmUserIds: config.d2dRecapDmUserIds,
          d2dGuildId: config.discordGuildId,
          timeZone: config.timezone,
          customReminder: readCustomReminder(),
        });
        response = { ok: true };
      } else if (request.command.startsWith('d2d:')) {
        response = await handleD2DLauncherRequest(activeClient, request);
      } else {
        response = { ok: false, error: 'Perintah launcher tidak dikenal.' };
      }
    } catch (err) {
      logger.error('Permintaan pengumuman dari launcher gagal', { error: err.message });
      response = { ok: false, error: err.message || 'Permintaan pengumuman gagal.' };
    }
    process.stdout.write(`[[LAUNCHER_EVENT]]${JSON.stringify({
      type: 'response',
      requestId: request.requestId,
      ...response,
    })}\n`);
  }

  client.once(Events.ClientReady, async (readyClient) => {
    reminderClient = readyClient;
    logger.info(`✅ ${BOT_NAME} berhasil login sebagai ${readyClient.user.tag}`);

    logger.info(`Mode trigger pesan aktif: Mention murni (@${readyClient.user.username})`);
    try {
      process.stdout.write(`[[LAUNCHER_EVENT]]${JSON.stringify({
        type: 'announcement-targets',
        targets: await listAnnouncementTargets(readyClient),
      })}\n`);
    } catch (err) {
      logger.warn('Daftar server tujuan pengumuman tidak dapat dimuat', { error: err.message });
    }
    sweepStaleTempFiles().catch((err) => logger.warn('Penyapuan berkas sementara gagal', { error: err.message }));
    logger.info(`LLM Model: ${config.llmModel} (Provider: ${config.llmProvider}, ${config.llmApiKeys.length} API key)`);
    logger.info(`Memori percakapan: cakupan ${config.sessionScope}, ${config.sessionMaxMessages} pesan / ${config.sessionMaxChars} karakter`);
    void backfillD2DWebhookMessages(readyClient, {
      channelId: config.d2dReminderChannelId,
      allowedWebhookIds: config.d2dWebhookIds,
      guildId: config.discordGuildId,
      timeZone: config.timezone,
    }).catch((err) => {
      logger.warn('Backfill otomatis laporan webhook D2D saat startup gagal', { error: err.message });
    });
    stopDailyReminders = startDailyReminders(readyClient, {
      channelId: config.dailyReminderChannelId,
      d2dChannelId: config.d2dReminderChannelId,
      d2dRecapChannelId: config.d2dRecapChannelId,
      d2dRecapDmUserIds: config.d2dRecapDmUserIds,
      d2dGuildId: config.discordGuildId,
      timeZone: config.timezone,
      customReminder: readCustomReminder(),
    });
    const dmWatcher = startD2DDmAutoDeleteWatcher(readyClient, {
      dataDir: config.dataDir,
      logger,
    });
    stopDmAutoDelete = dmWatcher.stop;
    void sendStartupGif(readyClient, { channelIds: config.gifChannelIds });

    try {
      readyClient.user.setPresence({
        status: 'online',
      });
    } catch {
      /* tidak kritis */
    }

    try {
      await registerCommands(readyClient);
    } catch (err) {
      logger.warn('Gagal sinkronisasi slash commands otomatis', { error: err.message });
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      await onMessageCreate(message);
    } catch (err) {
      logger.error('Unhandled error di messageCreate', { error: err.message, stack: err.stack });
    }
  });

  client.on(Events.MessageUpdate, async (_oldMessage, newMessage) => {
    try {
      if (!newMessage) return;
      const resolved = newMessage.partial && typeof newMessage.fetch === 'function'
        ? await newMessage.fetch()
        : newMessage;
      if (resolved?.webhookId) {
        await syncD2DWebhookMessage(resolved, { isUpdate: true });
      }
    } catch (err) {
      logger.error('Unhandled error di messageUpdate', { error: err.message, stack: err.stack });
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      await onInteractionCreate(interaction);
    } catch (err) {
      logger.error('Unhandled error di interactionCreate', { error: err.message, stack: err.stack });
    }
  });

  client.on(Events.Error, (err) => logger.error('Discord client error', { error: err.message }));
  client.on(Events.Warn, (info) => logger.warn('Discord client warning', { info }));
  client.on(Events.ShardDisconnect, (event, shardId) =>
    logger.warn('Koneksi gateway terputus', { shardId, code: event?.code })
  );
  client.on(Events.ShardReconnecting, (shardId) => logger.info('Menyambung ulang ke gateway...', { shardId }));
  client.on(Events.ShardResume, (shardId, replayed) =>
    logger.info('Koneksi gateway pulih', { shardId, replayedEvents: replayed })
  );
  client.on(Events.ShardError, (err, shardId) => logger.error('Kesalahan shard gateway', { shardId, error: err.message }));
  client.on(Events.Invalidated, () => {
    logger.error('Sesi Discord tidak lagi valid; Altair dihentikan agar dapat dimulai ulang dengan bersih');
    shutdown('invalidated', 1);
  });

  // Tangkap error global agar Altair tidak crash mendadak
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled Rejection terdeteksi', {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  // Exception tak tertangani dicatat dan Altair tetap berjalan, kecuali terjadi berulang-ulang
  // (tanda kondisi proses sudah rusak) — pada kasus itu berhenti agar process manager memulai ulang.
  const recentCrashes = [];
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception terdeteksi', { error: err.message, stack: err.stack });

    const now = Date.now();
    recentCrashes.push(now);
    while (recentCrashes.length > 0 && now - recentCrashes[0] > 60000) recentCrashes.shift();

    if (recentCrashes.length >= 5) {
      logger.error('Terlalu banyak exception berulang dalam 1 menit; menghentikan Altair');
      shutdown('uncaughtException', 1);
    }
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('exit', () => releaseSingleInstance());

  // 6. Login ke Discord Gateway
  try {
    await loginWithRetry(client, config.discordToken);
  } catch (err) {
    releaseSingleInstance();
    logger.error('Gagal login ke Discord Gateway. Periksa DISCORD_TOKEN di file .env', { error: err.message });
    process.exit(1);
  }
}

bootstrap();
