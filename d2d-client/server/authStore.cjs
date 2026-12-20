// Auth Store & Discord DM OTP Verification untuk D2D Multimedia LAN Hub.
// Menyimpan sesi terverifikasi (SHA-256 hashed 256-bit Bearer token) permanen per PC hingga Logout.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OTP_TTL_MS = 3 * 60 * 1000; // 3 menit
const OTP_COOLDOWN_MS = 20 * 1000; // anti-spam 20 detik per member
const OTP_MAX_ATTEMPTS = 5;
const OTP_DM_DELETE_FALLBACK_MS = Number(process.env.D2D_DM_DELETE_OTP_MS) || 5 * 60 * 1000; // 5 menit fallback
const DM_DELETE_MAX_ATTEMPTS = 5;
const DM_DELETE_PERMANENT_CODES = new Set([10008, 10003, 50001, 50007, 50013]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

class AuthStore {
  constructor({
    dataDir = path.resolve(__dirname, '..', '..', 'data'),
    rootEnvPath = path.resolve(__dirname, '..', '..', '.env'),
    otpDeliveryWaitMs = 4500,
    otpDeliveryMode = 'auto', // 'auto' (Discord REST via .env -> fallback bot-queue) | 'bot-queue' | 'test-auto'
    fetchImpl = null,
  } = {}) {
    this.dataDir = dataDir;
    this.rootEnvPath = rootEnvPath;
    this.sessionsPath = path.join(dataDir, 'd2d-auth-sessions.json');
    this.otpQueuePath = path.join(dataDir, 'd2d-auth-otp-queue.json');
    this.dmAutoDeletePath = path.join(dataDir, 'd2d-dm-autodelete.json');
    this.otpDeliveryWaitMs = otpDeliveryWaitMs;
    this.otpDeliveryMode = otpDeliveryMode;
    this.fetchImpl = fetchImpl;
    this.challenges = new Map(); // challengeId -> { challengeId, member, discordId, role, isLeader, salt, otpHash, expiresAt, attempts, deviceName }
    this.lastOtpRequestedAt = new Map(); // discordId -> timestamp ms
  }

  #readDiscordBotToken() {
    if (process.env.DISCORD_TOKEN && String(process.env.DISCORD_TOKEN).trim()) {
      return String(process.env.DISCORD_TOKEN).trim();
    }
    try {
      if (!this.rootEnvPath || !fs.existsSync(this.rootEnvPath)) return '';
      const raw = fs.readFileSync(this.rootEnvPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*DISCORD_TOKEN\s*=\s*(.+)\s*$/);
        if (!match) continue;
        let val = match[1].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1).trim();
        }
        if (val) return val;
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  async #sendOtpViaDiscordRest({ memberName, discordId, code, deviceName }) {
    const token = this.#readDiscordBotToken();
    if (!token) return { attempted: false, ok: false };

    const fetchFn = this.fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') return { attempted: false, ok: false };

    const headers = {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'D2D-Multimedia-Auth/1.0',
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      // 1. Buka / ambil DM channel user
      const dmRes = await fetchFn('https://discord.com/api/v10/users/@me/channels', {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipient_id: String(discordId) }),
        signal: controller.signal,
      });
      const dmData = await dmRes.json().catch(() => ({}));
      if (!dmRes.ok || !dmData?.id) {
        const msg = dmData?.code === 50007
          ? 'Discord menolak DM dari Bot Altair. Pastikan izin "Pesan langsung dari anggota server" aktif di Discord Anda.'
          : (dmData?.message || `Discord DM channel gagal (HTTP ${dmRes.status}).`);
        return { attempted: true, ok: false, error: msg };
      }

      // 2. Kirim embed kode OTP 6 digit
      const formattedCode = `${code.slice(0, 3)} ${code.slice(3)}`;
      const msgRes = await fetchFn(`https://discord.com/api/v10/channels/${dmData.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          embeds: [{
            title: '🔐 Kode Verifikasi Login D2D Multimedia',
            color: 0xd4ff2a,
            description: [
              `Halo **${memberName}**,`,
              `Ada permintaan login akun D2D Multimedia Anda dari perangkat **${deviceName}**.`,
              '',
              `Kode OTP Anda (berlaku 3 menit):`,
              `# \`${formattedCode}\``,
              '',
              '⚠️ Jangan berikan kode ini kepada siapa pun. Jika bukan Anda, abaikan pesan ini.',
            ].join('\n'),
            footer: { text: 'Altair • Keamanan D2D (DM ini terhapus otomatis setelah login / 5 menit)' },
            timestamp: new Date().toISOString(),
          }],
        }),
        signal: controller.signal,
      });
      const msgData = await msgRes.json().catch(() => ({}));
      if (!msgRes.ok) {
        const msg = msgData?.code === 50007
          ? 'Discord menolak DM dari Bot Altair. Pastikan izin "Pesan langsung dari anggota server" aktif di Discord Anda.'
          : (msgData?.message || `Gagal mengirim DM OTP (HTTP ${msgRes.status}).`);
        return { attempted: true, ok: false, error: msg };
      }
      return { attempted: true, ok: true, channelId: dmData.id, messageId: msgData.id };
    } catch (error) {
      return {
        attempted: true,
        ok: false,
        error: error?.name === 'AbortError'
          ? 'Timeout menghubungi API Discord. Periksa koneksi internet PC Server.'
          : (error?.message || 'Gagal mengirim DM OTP ke Discord.'),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  #readDmAutoDeleteQueue() {
    const raw = readJsonSafe(this.dmAutoDeletePath, null);
    if (!raw || !Array.isArray(raw.items)) return { version: 1, items: [] };
    return { version: 1, items: raw.items };
  }

  #saveDmAutoDeleteQueue(queue) {
    writeJsonAtomic(this.dmAutoDeletePath, queue);
  }

  scheduleDmAutoDelete({ channelId, messageId, kind = 'otp', ttlMs = OTP_DM_DELETE_FALLBACK_MS, now = Date.now() } = {}) {
    const cleanCh = String(channelId || '').trim();
    const cleanMsg = String(messageId || '').trim();
    if (!cleanCh || !cleanMsg) return null;

    const queue = this.#readDmAutoDeleteQueue();
    const deleteAt = now + Math.max(0, Number(ttlMs) || 0);
    const existing = queue.items.find((it) => it?.channelId === cleanCh && it?.messageId === cleanMsg);
    if (existing) {
      existing.deleteAt = Math.min(Number(existing.deleteAt || deleteAt), deleteAt);
      this.#saveDmAutoDeleteQueue(queue);
      return existing;
    }

    const entry = {
      id: `dm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      channelId: cleanCh,
      messageId: cleanMsg,
      kind,
      createdAt: now,
      deleteAt,
      attempts: 0,
    };
    queue.items.push(entry);
    if (queue.items.length > 500) queue.items = queue.items.slice(-500);
    this.#saveDmAutoDeleteQueue(queue);
    return entry;
  }

  cancelDmAutoDelete({ channelId, messageId } = {}) {
    const cleanCh = String(channelId || '').trim();
    const cleanMsg = String(messageId || '').trim();
    if (!cleanCh || !cleanMsg || !fs.existsSync(this.dmAutoDeletePath)) return false;

    const queue = this.#readDmAutoDeleteQueue();
    const next = queue.items.filter((it) => !(it?.channelId === cleanCh && it?.messageId === cleanMsg));
    if (next.length === queue.items.length) return false;
    this.#saveDmAutoDeleteQueue({ version: 1, items: next });
    return true;
  }

  async deleteDmMessageViaRest(channelId, messageId) {
    const cleanCh = String(channelId || '').trim();
    const cleanMsg = String(messageId || '').trim();
    if (!cleanCh || !cleanMsg) return { ok: false, permanent: true };

    const token = this.#readDiscordBotToken();
    const fetchFn = this.fetchImpl || globalThis.fetch;
    if (!token || typeof fetchFn !== 'function') return { ok: false, permanent: false };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetchFn(`https://discord.com/api/v10/channels/${cleanCh}/messages/${cleanMsg}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bot ${token}`,
          'User-Agent': 'D2D-Multimedia-Auth/1.0',
        },
        signal: controller.signal,
      });
      if (res.ok || res.status === 204 || res.status === 404) {
        return { ok: true, permanent: true };
      }
      const data = await res.json().catch(() => ({}));
      const code = Number(data?.code || 0);
      if (DM_DELETE_PERMANENT_CODES.has(code) || res.status === 403) {
        return { ok: false, permanent: true };
      }
      return { ok: false, permanent: false };
    } catch {
      return { ok: false, permanent: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async processDueDmDeletes({ now = Date.now() } = {}) {
    if (!fs.existsSync(this.dmAutoDeletePath)) return { checked: 0, deleted: 0, remaining: 0 };
    const queue = this.#readDmAutoDeleteQueue();
    if (queue.items.length === 0) return { checked: 0, deleted: 0, remaining: 0 };

    let checked = 0;
    let deleted = 0;
    let changed = false;
    const remaining = [];

    for (const item of queue.items) {
      if (!item?.channelId || !item?.messageId) {
        changed = true;
        continue;
      }
      if (Number(item.deleteAt || 0) > now) {
        remaining.push(item);
        continue;
      }
      checked += 1;
      const res = await this.deleteDmMessageViaRest(item.channelId, item.messageId);
      if (res.ok) {
        deleted += 1;
        changed = true;
      } else if (res.permanent) {
        changed = true;
      } else {
        item.attempts = Number(item.attempts || 0) + 1;
        changed = true;
        if (item.attempts < DM_DELETE_MAX_ATTEMPTS) remaining.push(item);
      }
    }

    if (changed) {
      this.#saveDmAutoDeleteQueue({ version: 1, items: remaining });
    }
    return { checked, deleted, remaining: remaining.length };
  }

  #triggerImmediateOtpDmDelete(ch) {
    if (!ch?.dmChannelId || !ch?.dmMessageId) return;
    const { dmChannelId, dmMessageId } = ch;
    void this.deleteDmMessageViaRest(dmChannelId, dmMessageId).then((res) => {
      if (res.ok || res.permanent) {
        this.cancelDmAutoDelete({ channelId: dmChannelId, messageId: dmMessageId });
      }
    }).catch(() => {});
  }

  #readSessions() {
    const raw = readJsonSafe(this.sessionsPath, null);
    if (!raw || typeof raw !== 'object' || typeof raw.sessions !== 'object') {
      return { version: 1, sessions: {} };
    }
    return { version: 1, sessions: raw.sessions || {} };
  }

  #saveSessions(store) {
    writeJsonAtomic(this.sessionsPath, store);
  }

  #enqueueBotOtpDelivery(entry) {
    const raw = readJsonSafe(this.otpQueuePath, { version: 1, items: [] });
    const now = Date.now();
    const items = (Array.isArray(raw?.items) ? raw.items : [])
      .filter((item) => item && now - Number(item.createdAt || 0) < 10 * 60 * 1000)
      .slice(-30);
    items.push(entry);
    writeJsonAtomic(this.otpQueuePath, { version: 1, items });
  }

  #readBotOtpStatus(requestId) {
    const raw = readJsonSafe(this.otpQueuePath, { items: [] });
    const items = Array.isArray(raw?.items) ? raw.items : [];
    return items.find((item) => item?.requestId === requestId) || null;
  }

  #pruneExpiredChallenges() {
    const now = Date.now();
    for (const [id, ch] of this.challenges.entries()) {
      if (!ch || now > ch.expiresAt) {
        this.challenges.delete(id);
      }
    }
  }

  async requestOtp({ memberObj, deviceName = 'PC Member' }) {
    if (!memberObj || !memberObj.discordId) {
      const err = new Error('Member atau Discord User ID tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    this.#pruneExpiredChallenges();
    const now = Date.now();
    const lastReq = this.lastOtpRequestedAt.get(memberObj.discordId) || 0;
    if (now - lastReq < OTP_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - lastReq)) / 1000);
      const err = new Error(`Tunggu ${waitSec} detik sebelum meminta kode OTP baru.`);
      err.statusCode = 429;
      throw err;
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const otpHash = sha256Hex(`${salt}:${code}`);
    const challengeId = `otp_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const expiresAt = now + OTP_TTL_MS;
    const cleanDevice = String(deviceName || 'PC Member').trim().slice(0, 64) || 'PC Member';

    let dmChannelId = '';
    let dmMessageId = '';

    if (this.otpDeliveryMode !== 'test-auto') {
      let delivered = false;
      let botError = '';

      // Mode 'auto': kirim langsung via Discord REST API (Bot Altair token di .env) — instan <0.5s tanpa perlu restart Bot Altair
      if (this.otpDeliveryMode === 'auto' || this.otpDeliveryMode === 'discord-rest') {
        const restRes = await this.#sendOtpViaDiscordRest({
          memberName: memberObj.name,
          discordId: memberObj.discordId,
          code,
          deviceName: cleanDevice,
        });
        if (restRes.attempted) {
          if (restRes.ok) {
            delivered = true;
            dmChannelId = restRes.channelId || '';
            dmMessageId = restRes.messageId || '';
          } else {
            const err = new Error(restRes.error || 'Gagal mengirim DM OTP ke Discord.');
            err.statusCode = 503;
            throw err;
          }
        }
      }

      // Fallback ke antrean Bot Altair (jika token tidak ditemukan atau mode 'bot-queue')
      if (!delivered) {
        this.#enqueueBotOtpDelivery({
          requestId: challengeId,
          member: memberObj.name,
          discordId: memberObj.discordId,
          code,
          deviceName: cleanDevice,
          expiresAt,
          createdAt: now,
          status: 'pending',
        });

        const deadline = Date.now() + this.otpDeliveryWaitMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          const item = this.#readBotOtpStatus(challengeId);
          if (item?.status === 'sent') {
            delivered = true;
            dmChannelId = item.dmChannelId || '';
            dmMessageId = item.dmMessageId || '';
            break;
          }
          if (item?.status === 'failed') {
            botError = item.error || 'Bot Altair gagal mengirim DM ke Discord Anda (pastikan DM dari server diizinkan).';
            break;
          }
        }
      }

      if (!delivered) {
        const err = new Error(
          botError || 'Bot Altair sedang offline atau belum merespons. Pastikan Bot Altair menyala di PC Server agar kode OTP dapat dikirim ke DM Discord.'
        );
        err.statusCode = 503;
        throw err;
      }

      // Jadwalkan auto-delete fallback 5 menit untuk DM OTP (bila tidak segera diverifikasi)
      if (dmChannelId && dmMessageId) {
        this.scheduleDmAutoDelete({
          channelId: dmChannelId,
          messageId: dmMessageId,
          kind: 'otp',
          ttlMs: OTP_DM_DELETE_FALLBACK_MS,
        });
      }
    }

    this.lastOtpRequestedAt.set(memberObj.discordId, Date.now());
    this.challenges.set(challengeId, {
      challengeId,
      member: memberObj.name,
      discordId: memberObj.discordId,
      role: memberObj.role,
      isLeader: memberObj.role === 'leader' || memberObj.role === 'co-leader',
      salt,
      otpHash,
      expiresAt,
      attempts: 0,
      deviceName: cleanDevice,
      dmChannelId,
      dmMessageId,
    });

    return {
      ok: true,
      challengeId,
      member: memberObj.name,
      expiresInSec: Math.round(OTP_TTL_MS / 1000),
      ...(this.otpDeliveryMode === 'test-auto' ? { _testCode: code } : {}),
    };
  }

  verifyOtp({ challengeId, code, deviceName = '' }) {
    this.#pruneExpiredChallenges();
    const id = String(challengeId || '').trim();
    const cleanedCode = String(code || '').replace(/\s+/g, '').trim();
    if (!id || !/^\d{6}$/.test(cleanedCode)) {
      const err = new Error('Masukkan kode verifikasi 6 digit yang valid.');
      err.statusCode = 400;
      throw err;
    }

    const ch = this.challenges.get(id);
    if (!ch) {
      const err = new Error('Kode OTP sudah kedaluwarsa atau tidak ditemukan. Silakan kirim ulang kode.');
      err.statusCode = 400;
      throw err;
    }

    ch.attempts += 1;
    const candidateHash = sha256Hex(`${ch.salt}:${cleanedCode}`);
    if (!safeEqualHex(candidateHash, ch.otpHash)) {
      if (ch.attempts >= OTP_MAX_ATTEMPTS) {
        this.challenges.delete(id);
        this.#triggerImmediateOtpDmDelete(ch);
        const err = new Error('Terlalu banyak percobaan salah. Silakan minta kode OTP baru.');
        err.statusCode = 429;
        throw err;
      }
      const remaining = OTP_MAX_ATTEMPTS - ch.attempts;
      const err = new Error(`Kode OTP salah. Sisa percobaan: ${remaining}.`);
      err.statusCode = 401;
      throw err;
    }

    // OTP valid -> hapus challenge (single-use), langsung bersihkan DM OTP untuk privasi, & terbitkan session token
    this.challenges.delete(id);
    this.#triggerImmediateOtpDmDelete(ch);
    return this.issueSession({
      name: ch.member,
      discordId: ch.discordId,
      role: ch.role,
      deviceName: deviceName || ch.deviceName,
    });
  }

  issueSession({ name, discordId, role, deviceName = 'PC Member' }) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();

    const store = this.#readSessions();
    store.sessions[tokenHash] = {
      name,
      discordId,
      role,
      deviceName: String(deviceName || 'PC Member').trim().slice(0, 64),
      createdAt: nowIso,
      lastUsedAt: nowIso,
    };
    this.#saveSessions(store);

    return {
      ok: true,
      token: rawToken,
      user: {
        name,
        discordId,
        role,
        isLeader: role === 'leader' || role === 'co-leader',
      },
    };
  }

  validateToken(rawToken, rosterResolver = null) {
    const clean = String(rawToken || '').trim();
    if (!clean || clean.length < 32) return null;
    const tokenHash = sha256Hex(clean);
    const store = this.#readSessions();
    const record = store.sessions[tokenHash];
    if (!record || !record.discordId) return null;

    // Resolve role terbaru dari roster server (jadi kalau role diubah di config, langsung berlaku)
    const resolved = typeof rosterResolver === 'function' ? rosterResolver(record.discordId) : null;
    const role = resolved?.role || record.role || 'member';
    const name = resolved?.name || record.name;

    return {
      name,
      discordId: record.discordId,
      role,
      isLeader: role === 'leader' || role === 'co-leader',
      deviceName: record.deviceName || '',
      createdAt: record.createdAt || null,
    };
  }

  revokeToken(rawToken) {
    const clean = String(rawToken || '').trim();
    if (!clean) return false;
    const tokenHash = sha256Hex(clean);
    const store = this.#readSessions();
    if (!store.sessions[tokenHash]) return false;
    delete store.sessions[tokenHash];
    this.#saveSessions(store);
    return true;
  }
}

module.exports = {
  AuthStore,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
};
