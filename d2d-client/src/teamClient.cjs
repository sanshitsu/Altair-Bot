// Klien HTTP LAN/Tailscale Hub untuk D2D Multimedia (Config Sync, Team-Wide Sync, RBAC, Delegasi, Attendance, History, Recap).
// Menggunakan fetch bawaan Node/Electron dengan sticky URL tercepat (LAN / Tailscale) & fallback otomatis ke semua URL PC Server.

let lastWorkingServerUrl = '';

function prioritizeServerUrls(serverUrls) {
  const cleaned = Array.isArray(serverUrls)
    ? [...new Set(serverUrls.map((u) => String(u ?? '').trim().replace(/\/+$/, '')).filter(Boolean))]
    : [];
  if (lastWorkingServerUrl && cleaned.includes(lastWorkingServerUrl)) {
    return [lastWorkingServerUrl, ...cleaned.filter((u) => u !== lastWorkingServerUrl)];
  }
  return cleaned;
}

async function attemptSingleServer(baseUrl, pathname, {
  method,
  body,
  actor,
  authToken,
  timeoutMs,
  fetchImpl,
  externalSignal = null,
}) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { Accept: 'application/json' };
    const cleanToken = String(authToken || '').trim();
    if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;
    if (actor?.discordId) headers['X-D2D-Actor-Id'] = String(actor.discordId);
    if (actor?.name) headers['X-D2D-Actor-Name'] = String(actor.name);
    if (body !== null && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetchImpl(`${baseUrl}${pathname}`, {
      method,
      cache: 'no-store',
      headers,
      ...(body !== null && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const json = await response.json().catch(() => ({}));
    if (response.ok) {
      lastWorkingServerUrl = baseUrl;
      return { done: true, result: { ...json, ok: true, serverUrl: baseUrl } };
    }
    // Jangan retry ke URL lain jika server merespons 4xx atau 503 (Bot offline)
    if ((response.status >= 400 && response.status < 500) || response.status === 503) {
      lastWorkingServerUrl = baseUrl;
      return {
        done: true,
        result: {
          ok: false,
          statusCode: response.status,
          unauthorized: response.status === 401,
          forbidden: response.status === 403,
          error: json?.error || `Permintaan ditolak (HTTP ${response.status}).`,
          serverUrl: baseUrl,
        },
      };
    }
    return { done: false, error: json?.error || `HTTP ${response.status}` };
  } catch (error) {
    const errText = error?.name === 'AbortError'
      ? `Timeout menghubungi ${baseUrl}`
      : `${baseUrl}: ${error?.message || 'offline'}`;
    return { done: false, error: errText };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function requestTeamHub(serverUrls, pathname, {
  method = 'GET',
  body = null,
  actor = null,
  authToken = '',
  timeoutMs = 3000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const urls = prioritizeServerUrls(serverUrls);
  if (urls.length === 0) {
    return { ok: false, offline: true, error: 'Alamat PC Server (updateServerUrl) belum diatur.' };
  }

  // Cold-start parallel race untuk GET: langsung pilih URL tercepat (LAN / Tailscale) tanpa menunggu timeout berurutan
  const canRace = method === 'GET' && urls.length > 1 && (!lastWorkingServerUrl || !urls.includes(lastWorkingServerUrl));
  if (canRace) {
    const raceController = new AbortController();
    let lastRaceError = 'Server tim tidak dapat dijangkau.';
    try {
      const winner = await Promise.any(urls.map(async (baseUrl) => {
        const outcome = await attemptSingleServer(baseUrl, pathname, {
          method,
          body,
          actor,
          authToken,
          timeoutMs,
          fetchImpl,
          externalSignal: raceController.signal,
        });
        if (outcome.done) return outcome.result;
        lastRaceError = outcome.error || lastRaceError;
        throw new Error(lastRaceError);
      }));
      raceController.abort();
      return winner;
    } catch {
      raceController.abort();
      return { ok: false, offline: true, error: lastRaceError };
    }
  }

  let lastError = 'Server tim tidak dapat dijangkau.';
  for (const baseUrl of urls) {
    const outcome = await attemptSingleServer(baseUrl, pathname, {
      method,
      body,
      actor,
      authToken,
      timeoutMs,
      fetchImpl,
    });
    if (outcome.done) return outcome.result;
    lastError = outcome.error || lastError;
  }

  return { ok: false, offline: true, error: lastError };
}

function requestDiscordOtp(serverUrls, { discordId, deviceName = '', ...options } = {}) {
  const cleanId = String(discordId ?? '').replace(/\D+/g, '').trim();
  return requestTeamHub(serverUrls, '/api/auth/request-otp', {
    ...options,
    method: 'POST',
    timeoutMs: Math.max(options.timeoutMs || 8000, 8000),
    body: { discordId: cleanId, deviceName },
  });
}

function verifyDiscordOtp(serverUrls, { challengeId, code, deviceName = '', ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/auth/verify-otp', {
    ...options,
    method: 'POST',
    timeoutMs: Math.max(options.timeoutMs || 5000, 5000),
    body: { challengeId, code, deviceName },
  });
}

function fetchAuthMe(serverUrls, { authToken, ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/auth/me', {
    ...options,
    method: 'GET',
    authToken,
  });
}

function logoutFromHub(serverUrls, { authToken, ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/auth/logout', {
    ...options,
    method: 'POST',
    authToken,
    body: { token: authToken },
  });
}

function fetchCentralTeamConfig(serverUrls, options = {}) {
  return requestTeamHub(serverUrls, '/api/config/team', { ...options, method: 'GET' });
}

function fetchTeamState(serverUrls, { date = '', ...options } = {}) {
  const qs = date ? `?date=${encodeURIComponent(date)}` : '';
  return requestTeamHub(serverUrls, `/api/team/state${qs}`, { ...options, method: 'GET' });
}

function pushMemberTasksToHub(serverUrls, { actor, targetMember, date, tasks, submitted, messageId, ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/team/tasks', {
    ...options,
    method: 'PUT',
    actor,
    body: {
      actorId: actor?.discordId || '',
      actorName: actor?.name || '',
      targetMember,
      date,
      tasks,
      ...(submitted !== undefined ? { submitted } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
    },
  });
}

function delegateTaskViaHub(serverUrls, { actor, fromMember, targetMember, date, taskId, task, ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/team/delegate', {
    ...options,
    method: 'POST',
    actor,
    body: {
      actorId: actor?.discordId || '',
      actorName: actor?.name || '',
      fromMember: fromMember || null,
      targetMember,
      date,
      taskId: taskId || null,
      task: task || null,
    },
  });
}

function updateAttendanceViaHub(serverUrls, { actor, targetMember, date, status, ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/team/attendance', {
    ...options,
    method: 'PUT',
    actor,
    body: {
      actorId: actor?.discordId || '',
      actorName: actor?.name || '',
      targetMember,
      date,
      status,
    },
  });
}

function fetchTeamHistory(serverUrls, { member = '', date = '', days = 14, ...options } = {}) {
  const params = new URLSearchParams();
  if (member) params.set('member', member);
  if (date) params.set('date', date);
  if (days) params.set('days', String(days));
  const qs = params.toString() ? `?${params.toString()}` : '';
  return requestTeamHub(serverUrls, `/api/team/history${qs}`, { ...options, method: 'GET' });
}

function fetchRecapPreview(serverUrls, { actor, mode = 'daily', date = '', ...options } = {}) {
  const params = new URLSearchParams();
  params.set('mode', mode === 'weekly' ? 'weekly' : 'daily');
  if (date) params.set('date', date);
  return requestTeamHub(serverUrls, `/api/recap/preview?${params.toString()}`, {
    ...options,
    method: 'GET',
    actor,
    timeoutMs: Math.max(options.timeoutMs || 5000, 6000),
  });
}

function triggerSendRecapNow(serverUrls, { actor, mode = 'daily', date = '', ...options } = {}) {
  return requestTeamHub(serverUrls, '/api/recap/send-now', {
    ...options,
    method: 'POST',
    actor,
    timeoutMs: Math.max(options.timeoutMs || 6000, 8000),
    body: {
      actorId: actor?.discordId || '',
      actorName: actor?.name || '',
      mode: mode === 'weekly' ? 'weekly' : 'daily',
      date,
    },
  });
}

module.exports = {
  requestTeamHub,
  requestDiscordOtp,
  verifyDiscordOtp,
  fetchAuthMe,
  logoutFromHub,
  fetchCentralTeamConfig,
  fetchTeamState,
  pushMemberTasksToHub,
  delegateTaskViaHub,
  updateAttendanceViaHub,
  fetchTeamHistory,
  fetchRecapPreview,
  triggerSendRecapNow,
};
