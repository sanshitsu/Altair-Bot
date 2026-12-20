// Hot-updatable Electron Main Runtime — D2D Multimedia V3 (Dark Bento + Team Hub + RBAC + Plane 2-Way + Tray).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  LocalD2DStorage,
  formatReadableDate,
  getAppDataDir,
  getLocalDateKey,
  loadExternalConfig,
  mergeCentralTeamConfig,
  saveExternalConfig,
  savePlaneConfig,
} = require('./storage.cjs');
const {
  canEditMemberTasks,
  getMemberRole,
  isLeaderRole,
  normalizeAttendanceStatus,
  sortTasks,
  splitPlaneTasksByOwner,
} = require('./taskModel.js');
const {
  checkPlaneConnection,
  fetchPlaneTasksForMember,
  mergePlaneTasksIntoLocal,
  pushPlaneTaskStatus,
} = require('./planeClient.cjs');
const { reconcileMemberBucket, slimIssue } = require('./planeFilter.cjs');
const {
  checkWebhookConnection,
  sendOrEditWebhookReport,
} = require('./webhookClient.cjs');
const {
  delegateTaskViaHub,
  fetchAuthMe,
  fetchCentralTeamConfig,
  fetchRecapPreview,
  fetchTeamHistory,
  fetchTeamState,
  logoutFromHub,
  pushMemberTasksToHub,
  requestDiscordOtp,
  triggerSendRecapNow,
  updateAttendanceViaHub,
  verifyDiscordOtp,
} = require('./teamClient.cjs');

const OTA_POLL_INTERVAL_MS = 15_000;
const TEAM_POLL_INTERVAL_MS = 15_000;
const REMINDER_CHECK_INTERVAL_MS = 30_000;

function getLocalClockHHMM(date = new Date(), timeZone = 'Asia/Jakarta') {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.hour}:${values.minute}`;
  } catch {
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
}

function startApp({
  electron,
  runtimeRootDir = path.resolve(__dirname, '..'),
  bundledRootDir = path.resolve(__dirname, '..'),
  otaContext = null,
} = {}) {
  const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, shell } = electron;

  let mainWindow = null;
  let tray = null;
  let storage = null;
  let currentConfig = null;
  let sendingInFlight = false;
  let otaCheckInFlight = false;
  let teamPollInFlight = false;
  let currentRunningHash = otaContext?.runningHash || '';
  let currentRuntimeDir = runtimeRootDir;
  let pendingUpdate = null;
  let otaPollTimer = null;
  let teamPollTimer = null;
  let reminderTimer = null;
  let isQuitting = false;
  let hasUnsyncedChanges = false;
  let cachedTeamState = null;
  const seenDelegationIds = new Set();
  const firedReminderSlots = new Set();

  function getPrimaryConfigDir() {
    if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
    if (app.isPackaged && process.execPath) return path.dirname(process.execPath);
    return bundledRootDir;
  }

  function getExampleConfigPath() {
    const runtimeExample = path.join(runtimeRootDir, 'config.example.json');
    if (fs.existsSync(runtimeExample)) return runtimeExample;
    return path.join(bundledRootDir, 'config.example.json');
  }

  function getConfigSearchDirs() {
    const dirs = [getPrimaryConfigDir()];
    if (!app.isPackaged) {
      dirs.push(bundledRootDir);
    }
    dirs.push(process.cwd());
    dirs.push(storage?.baseDir || getAppDataDir());
    return [...new Set(dirs.filter(Boolean))];
  }

  function reloadConfig() {
    currentConfig = loadExternalConfig({
      searchDirs: getConfigSearchDirs(),
      examplePath: getExampleConfigPath(),
    });
    return currentConfig;
  }

  function getServerUrls(cfg = currentConfig || reloadConfig()) {
    if (Array.isArray(cfg?.updateServerUrls) && cfg.updateServerUrls.length > 0) {
      return cfg.updateServerUrls;
    }
    return otaContext?.getServerUrls ? otaContext.getServerUrls() : [];
  }

  function getAuthSession() {
    return storage ? storage.getAuthSession() : null;
  }

  function getAuthToken() {
    return getAuthSession()?.token || '';
  }

  function getCurrentActor(cfg = currentConfig || reloadConfig()) {
    const session = getAuthSession();
    if (!session?.user?.name) {
      return { name: '', discordId: '', role: 'member', isLeader: false, authenticated: false };
    }
    const name = session.user.name;
    const discordId = session.user.discordId || cfg.memberDiscordIds?.[name] || '';
    const role = cfg.memberRoles?.[name] || session.user.role || getMemberRole(discordId || name);
    return {
      name,
      discordId,
      role,
      isLeader: isLeaderRole(role),
      authenticated: true,
    };
  }

  function getActorPlaneUserId(actor) {
    return actor?.authenticated ? storage.getPlaneUserId(actor.discordId) : '';
  }

  /**
   * Task milik akun yang login hanya lolos bila kepemilikan Plane-nya terbukti.
   * Task member lain (dibuka leader) sudah difilter PC Server.
   */
  function filterVisibleTasks(actor, member, tasks) {
    if (member !== actor.name) return Array.isArray(tasks) ? tasks : [];
    return splitPlaneTasksByOwner(tasks, getActorPlaneUserId(actor)).owned;
  }

  /**
   * Menyimpan task tanpa menghilangkan task Plane yang sedang disembunyikan,
   * agar catatannya kembali begitu kepemilikannya terverifikasi. Mengembalikan hanya yang boleh tampil.
   */
  function saveVisibleTasks(actor, member, today, tasks, cfg) {
    const opts = { categories: cfg.categories, defaultDeadlineTime: cfg.defaultDeadlineTime };
    const visible = filterVisibleTasks(actor, member, tasks);
    const visibleIds = new Set(visible.map((t) => t?.task_id));
    const hidden = member === actor.name
      ? splitPlaneTasksByOwner(storage.getMemberWorkspace(member, today, opts).tasks, getActorPlaneUserId(actor)).hidden
        .filter((t) => !visibleIds.has(t.task_id))
      : [];
    const saved = storage.saveMemberTasks(member, today, [...visible, ...hidden], opts);
    return { ...saved, tasks: filterVisibleTasks(actor, member, saved.tasks) };
  }

  function getPlaneStatus(cfg, actor) {
    return {
      configured: Boolean(cfg.plane?.configured),
      autoSync: Boolean(cfg.plane?.autoSync),
      workspaceSlug: cfg.plane?.workspaceSlug || '',
      projectId: cfg.plane?.projectId || '',
      projectUrl: cfg.plane?.projectUrl || '',
      identityReady: Boolean(getActorPlaneUserId(actor)),
    };
  }

  /** PC Server hanya mengirim planeUserId milik akun yang login. Simpan ke user.json bila berubah. */
  function applyServerIdentity(user) {
    if (!user?.planeUserId || !user.discordId) return;
    if (storage.getPlaneUserId(user.discordId) === String(user.planeUserId).toLowerCase()) return;
    try {
      storage.saveUserIdentity({ discordId: user.discordId, planeUserId: user.planeUserId, displayName: user.name });
    } catch {
      return; // identitas tidak valid: task Plane tetap diblokir
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('d2d:config-updated', { planeIdentityReady: true });
    }
  }

  let identityRefreshInFlight = false;

  /** Mengulang pengambilan identitas sampai PC Server menyediakannya. */
  async function refreshIdentityIfMissing() {
    const cfg = currentConfig || reloadConfig();
    const actor = getCurrentActor(cfg);
    if (identityRefreshInFlight || !actor.authenticated || !cfg.plane?.configured || getActorPlaneUserId(actor)) return;
    identityRefreshInFlight = true;
    try {
      const res = await fetchAuthMe(getServerUrls(cfg), { authToken: getAuthToken(), timeoutMs: 2200 });
      if (res?.ok) applyServerIdentity(res.user);
    } catch {
      /* dicoba lagi pada polling berikutnya */
    } finally {
      identityRefreshInFlight = false;
    }
  }

  function showNativeNotification(title, body) {
    try {
      if (Notification && Notification.isSupported && Notification.isSupported()) {
        const iconPath = path.join(bundledRootDir, 'assets', 'altair.ico');
        const note = new Notification({
          title: String(title || 'D2D Multimedia'),
          body: String(body || ''),
          ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
        });
        note.on('click', () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
          }
        });
        note.show();
      }
    } catch {
      /* non-critical */
    }
  }

  async function syncCentralTeamConfigFromServer({ silent = true } = {}) {
    const cfg = reloadConfig();
    const urls = getServerUrls(cfg);
    if (urls.length === 0) return { ok: false, offline: true };

    const res = await fetchCentralTeamConfig(urls, { timeoutMs: silent ? 2200 : 4000 });
    if (!res.ok) return res;

    if (res.configVersion && res.configVersion === cfg.configVersion) {
      return { ok: true, changed: false, configVersion: res.configVersion };
    }

    try {
      const merged = mergeCentralTeamConfig({
        serverConfig: res,
        targetDir: getPrimaryConfigDir(),
        fallbackDir: storage?.baseDir || getAppDataDir(),
        existingConfigPath: cfg.configFound ? cfg.configPath : '',
        examplePath: getExampleConfigPath(),
      });
      reloadConfig();
      return {
        ok: true,
        changed: true,
        configVersion: res.configVersion,
        configPath: merged.configPath,
      };
    } catch (error) {
      return { ok: false, error: error.message || 'Gagal menggabungkan config tim dari server.' };
    }
  }

  async function refreshTeamState({ date = '', silent = true } = {}) {
    if (teamPollInFlight) return cachedTeamState || { ok: false, busy: true };
    teamPollInFlight = true;
    try {
      const cfg = currentConfig || reloadConfig();
      const today = date || getLocalDateKey(new Date(), cfg.timezone);
      const urls = getServerUrls(cfg);
      const res = await fetchTeamState(urls, { date: today, timeoutMs: silent ? 2400 : 4500 });
      if (!res.ok) return res;

      const actor = getCurrentActor(cfg);
      res.members = (res.members || []).map((m) => (
        m.name === actor.name ? { ...m, tasks: filterVisibleTasks(actor, m.name, m.tasks) } : m
      ));
      cachedTeamState = res;

      // Deteksi delegasi baru yang ditujukan ke member aktif di PC ini
      for (const del of Array.isArray(res.delegations) ? res.delegations : []) {
        if (!del?.id || seenDelegationIds.has(del.id)) continue;
        seenDelegationIds.add(del.id);
        if (del.to === actor.name && del.from !== actor.name) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('d2d:delegation-received', del);
          }
          showNativeNotification(
            'Task Didelegasikan ke Anda',
            `${del.from} mendelegasikan: "${del.title}"`
          );
        }
      }

      // Sinkronkan kehadiran & daftar task milik member aktif dari server bila ada task delegasi baru
      const myServerEntry = (res.members || []).find((m) => m.name === actor.name);
      if (myServerEntry) {
        storage.saveAttendance(today, actor.name, myServerEntry.attendance);
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('d2d:team-state-updated', res);
      }
      return res;
    } finally {
      teamPollInFlight = false;
    }
  }

  function getOtaSnapshot(cfg) {
    return {
      enabled: Boolean(otaContext?.enabled),
      source: otaContext?.source || 'bundled',
      shortHash: currentRunningHash ? currentRunningHash.slice(0, 8) : (otaContext?.shortHash || ''),
      appVersion: otaContext?.appVersion || app.getVersion(),
      serverUrls: getServerUrls(cfg),
      startupUpdated: Boolean(otaContext?.startupSync?.updated),
      startupServerUrl: otaContext?.startupSync?.serverUrl || '',
      pendingUpdate,
    };
  }

  let startupSyncInFlight = false;

  async function runStartupBackgroundSync({ today }) {
    if (startupSyncInFlight) return;
    startupSyncInFlight = true;
    try {
      const cfg = currentConfig || reloadConfig();
      const urls = getServerUrls(cfg);
      if (urls.length === 0) return;

      const existingSession = storage.getAuthSession();
      const [configRes, authRes, teamRes] = await Promise.allSettled([
        syncCentralTeamConfigFromServer({ silent: true }),
        existingSession?.token
          ? fetchAuthMe(urls, { authToken: existingSession.token, timeoutMs: 2200 })
          : Promise.resolve(null),
        existingSession?.user?.name
          ? refreshTeamState({ date: today, silent: true })
          : Promise.resolve(null),
      ]);

      if (configRes.status === 'fulfilled' && configRes.value?.ok && configRes.value.changed) {
        const updatedCfg = reloadConfig();
        const updatedRoster = updatedCfg.members.map((name) => {
          const discordId = updatedCfg.memberDiscordIds?.[name] || '';
          const role = updatedCfg.memberRoles?.[name] || getMemberRole(discordId || name);
          return { name, discordId, role };
        });
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('d2d:config-updated', {
            members: updatedCfg.members,
            memberRoles: updatedCfg.memberRoles,
            roster: updatedRoster,
            categories: updatedCfg.categories,
            configVersion: updatedCfg.configVersion || '',
          });
        }
      }

      if (authRes.status === 'fulfilled' && authRes.value) {
        if (authRes.value.unauthorized) {
          storage.clearAuthSession();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('d2d:auth-invalidated', {
              error: authRes.value.error || 'Sesi login Discord berakhir. Silakan login ulang.',
            });
          }
          return;
        }
        if (authRes.value.ok && authRes.value.user?.name && existingSession?.token) {
          storage.saveAuthSession({ token: existingSession.token, user: authRes.value.user });
          applyServerIdentity(authRes.value.user);
        }
      }

      const activeCfg = currentConfig || reloadConfig();
      const actor = getCurrentActor(activeCfg);
      const teamState = teamRes.status === 'fulfilled' ? teamRes.value : null;
      if (actor.authenticated && teamState?.ok) {
        const workspace = storage.getMemberWorkspace(actor.name, today, {
          categories: activeCfg.categories,
          defaultDeadlineTime: activeCfg.defaultDeadlineTime,
        });
        const sentToday = storage.getSentToday(today);
        const sentForMember = sentToday.entries[actor.name] || null;
        const serverSelf = (teamState.members || []).find((m) => m.name === actor.name);
        if (serverSelf && Array.isArray(serverSelf.tasks)) {
          const localIds = new Set(workspace.tasks.map((t) => t.task_id));
          const newFromServer = serverSelf.tasks.filter((t) => !localIds.has(t.task_id) && t.delegated_by);
          if (newFromServer.length > 0) {
            const merged = sortTasks([...workspace.tasks, ...newFromServer]);
            storage.saveMemberTasks(actor.name, today, merged, {
              categories: activeCfg.categories,
              defaultDeadlineTime: activeCfg.defaultDeadlineTime,
            });
          } else if (workspace.tasks.length === 0 && serverSelf.tasks.length > 0) {
            const merged = sortTasks(serverSelf.tasks);
            storage.saveMemberTasks(actor.name, today, merged, {
              categories: activeCfg.categories,
              defaultDeadlineTime: activeCfg.defaultDeadlineTime,
            });
          } else if (workspace.tasks.length > 0 && serverSelf.tasks.length === 0 && existingSession?.token) {
            void pushMemberTasksToHub(getServerUrls(activeCfg), {
              actor,
              authToken: existingSession.token,
              targetMember: actor.name,
              date: today,
              tasks: filterVisibleTasks(actor, actor.name, workspace.tasks),
              submitted: Boolean(sentForMember),
              messageId: sentForMember?.messageId || null,
              timeoutMs: 2200,
            }).catch(() => {});
          }
        }
      }
    } catch {
      /* background sync non-fatal */
    } finally {
      startupSyncInFlight = false;
    }
  }

  async function buildInitialPayload() {
    // Local-first instant startup: kembalikan data lokal segera (<20ms) tanpa menunggu jaringan!
    const cfg = reloadConfig();
    const today = getLocalDateKey(new Date(), cfg.timezone);
    const prefs = storage.getPrefs();
    const session = storage.getAuthSession();

    const roster = cfg.members.map((name) => {
      const discordId = cfg.memberDiscordIds?.[name] || '';
      const role = cfg.memberRoles?.[name] || getMemberRole(discordId || name);
      return { name, discordId, role };
    });

    setImmediate(() => {
      void runStartupBackgroundSync({ today });
    });

    if (!session?.user?.name) {
      return {
        ok: true,
        authenticated: false,
        deviceName: os.hostname() || 'PC Member',
        appTitle: cfg.appTitle,
        today,
        todayLabel: formatReadableDate(today, cfg.timezone),
        timezone: cfg.timezone,
        defaultDeadlineTime: cfg.defaultDeadlineTime,
        categories: cfg.categories,
        members: cfg.members,
        memberDiscordIds: cfg.memberDiscordIds,
        memberRoles: cfg.memberRoles,
        roster,
        selectedMember: '',
        actor: { name: '', discordId: '', role: 'member', isLeader: false, authenticated: false },
        attendance: 'Masuk',
        tasks: [],
        sentToday: {},
        sentForMember: null,
        teamState: null,
        prefs,
        configStatus: {
          found: cfg.configFound,
          valid: cfg.configValid,
          error: cfg.configError,
          configDir: cfg.configPath ? path.dirname(cfg.configPath) : getConfigSearchDirs()[0],
          configVersion: cfg.configVersion || '',
        },
        plane: getPlaneStatus(cfg, null),
        ota: getOtaSnapshot(cfg),
        appDataDir: storage.baseDir,
      };
    }

    const actor = getCurrentActor(cfg);
    const workspace = storage.getMemberWorkspace(actor.name, today, {
      categories: cfg.categories,
      defaultDeadlineTime: cfg.defaultDeadlineTime,
    });
    const sentToday = storage.getSentToday(today);
    const sentForMember = actor.name ? sentToday.entries[actor.name] || null : null;
    const localAttendance = storage.getAttendance(today, actor.name);

    return {
      ok: true,
      authenticated: true,
      deviceName: os.hostname() || 'PC Member',
      appTitle: cfg.appTitle,
      today,
      todayLabel: formatReadableDate(today, cfg.timezone),
      timezone: cfg.timezone,
      defaultDeadlineTime: cfg.defaultDeadlineTime,
      categories: cfg.categories,
      members: cfg.members,
      memberDiscordIds: cfg.memberDiscordIds,
      memberRoles: cfg.memberRoles,
      roster,
      selectedMember: actor.name,
      actor,
      attendance: localAttendance,
      tasks: filterVisibleTasks(actor, actor.name, workspace.tasks),
      tasksUpdatedAt: workspace.updatedAt,
      rolledOver: workspace.rolledOver,
      carriedCount: workspace.carriedCount,
      sentToday: sentToday.entries,
      sentForMember,
      teamState: cachedTeamState,
      prefs,
      configStatus: {
        found: cfg.configFound,
        valid: cfg.configValid,
        error: cfg.configError,
        configDir: cfg.configPath ? path.dirname(cfg.configPath) : getConfigSearchDirs()[0],
        configVersion: cfg.configVersion || '',
      },
      plane: getPlaneStatus(cfg, actor),
      ota: getOtaSnapshot(cfg),
      appDataDir: storage.baseDir,
    };
  }

  async function runOtaCheck({ silent = false } = {}) {
    if (!otaContext || typeof otaContext.checkForUpdate !== 'function') {
      return { ok: false, checked: false, updated: false, error: 'Modul OTA tidak aktif.' };
    }
    if (!otaContext.enabled) {
      return {
        ok: true,
        checked: false,
        updated: false,
        devMode: true,
        shortHash: otaContext.shortHash || '',
        appVersion: otaContext.appVersion || app.getVersion(),
        message: 'Mode development: membaca file lokal langsung.',
      };
    }
    if (otaCheckInFlight) {
      return {
        ok: true,
        checked: false,
        updated: Boolean(pendingUpdate),
        pendingUpdate,
      };
    }
    otaCheckInFlight = true;
    try {
      const result = await otaContext.checkForUpdate({
        timeoutMs: silent ? 2500 : 4500,
        currentRunningHash,
        currentRuntimeRootDir: currentRuntimeDir,
      });
      if (result?.ok && result.updated) {
        pendingUpdate = {
          bundleHash: result.currentHash || '',
          shortHash: result.shortHash || '',
          appVersion: result.appVersion || app.getVersion(),
          serverUrl: result.serverUrl || '',
          fileCount: result.fileCount || 0,
          totalBytes: result.totalBytes || 0,
          releaseDir: result.releaseDir || '',
          rendererOnly: Boolean(result.rendererOnly),
          detectedAt: new Date().toISOString(),
        };
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('d2d:update-ready', pendingUpdate);
        }
      }
      return {
        ...result,
        pendingUpdate,
      };
    } catch (error) {
      return {
        ok: false,
        checked: true,
        updated: false,
        error: error?.message || 'Gagal memeriksa update dari server PC.',
      };
    } finally {
      otaCheckInFlight = false;
    }
  }

  function checkLocalEndOfDayReminder() {
    const cfg = currentConfig || reloadConfig();
    const prefs = storage.getPrefs();
    const today = getLocalDateKey(new Date(), cfg.timezone);
    const nowHHMM = getLocalClockHHMM(new Date(), cfg.timezone);
    const reminderTimes = Array.isArray(prefs.reminderTimes) && prefs.reminderTimes.length > 0
      ? prefs.reminderTimes
      : ['16:45', '17:30'];

    if (!reminderTimes.includes(nowHHMM)) return;
    const slotKey = `${today}:${nowHHMM}`;
    if (firedReminderSlots.has(slotKey)) return;

    const actor = getCurrentActor(cfg);
    if (!actor.name) return;
    const attendance = storage.getAttendance(today, actor.name);
    if (attendance !== 'Masuk') return;

    const sentEntry = storage.getSentEntry(today, actor.name);
    const needsReport = !sentEntry || hasUnsyncedChanges;
    if (!needsReport) return;

    firedReminderSlots.add(slotKey);
    const detail = !sentEntry
      ? `Halo ${actor.name}, kamu belum mengirim laporan D2D hari ini (${nowHHMM} WIB).`
      : `Halo ${actor.name}, ada perubahan task yang belum di-update ke Discord (${nowHHMM} WIB).`;
    showNativeNotification('Pengingat Laporan D2D Multimedia', detail);
  }

  function setupSystemTray() {
    if (tray) return;
    const iconPath = path.join(bundledRootDir, 'assets', 'altair.ico');
    try {
      const icon = fs.existsSync(iconPath)
        ? nativeImage.createFromPath(iconPath)
        : nativeImage.createEmpty();
      tray = new Tray(icon);
      tray.setToolTip('D2D Multimedia — Altair');
      const contextMenu = Menu.buildFromTemplate([
        {
          label: 'Buka D2D Multimedia',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.show();
              mainWindow.focus();
            }
          },
        },
        {
          label: 'Kirim / Update Laporan',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.show();
              mainWindow.focus();
              mainWindow.webContents.send('d2d:tray-trigger-submit');
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Keluar Aplikasi',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]);
      tray.setContextMenu(contextMenu);
      tray.on('double-click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      });
    } catch {
      tray = null;
    }
  }

  function getWindowThemeColors(theme = 'dark') {
    if (theme === 'light') {
      return { backgroundColor: '#f6f8fa', symbolColor: '#1f2328' };
    }
    return { backgroundColor: '#0d1117', symbolColor: '#e6edf3' };
  }

  function applyWindowTheme(theme = 'dark') {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const colors = getWindowThemeColors(theme);
    try {
      mainWindow.setBackgroundColor(colors.backgroundColor);
      if (typeof mainWindow.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay({
          color: colors.backgroundColor,
          symbolColor: colors.symbolColor,
          height: 48,
        });
      }
    } catch {
      /* ignore on platforms without titleBarOverlay */
    }
  }

  function createWindow() {
    const iconPath = path.join(bundledRootDir, 'assets', 'altair.ico');
    const savedTheme = storage?.getPrefs?.()?.theme === 'light' ? 'light' : 'dark';
    const themeColors = getWindowThemeColors(savedTheme);
    mainWindow = new BrowserWindow({
      width: 1240,
      height: 780,
      minWidth: 920,
      minHeight: 620,
      backgroundColor: themeColors.backgroundColor,
      title: 'D2D Multimedia',
      ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: themeColors.backgroundColor, symbolColor: themeColors.symbolColor, height: 48 },
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    mainWindow.on('close', async (event) => {
      if (isQuitting) return;

      const prefs = storage.getPrefs();
      // Jika ada perubahan belum dikirim, intercept untuk mencegah lupa kirim!
      if (hasUnsyncedChanges) {
        event.preventDefault();
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Perubahan D2D Belum Dikirim',
          message: 'Kamu memiliki perubahan task yang belum dikirim/di-update ke Discord.',
          detail: 'Pilih tindakan sebelum menutup jendela D2D Multimedia:',
          buttons: ['Kirim Laporan & Tutup', 'Tutup Tanpa Kirim', 'Batal'],
          defaultId: 0,
          cancelId: 2,
        });
        if (choice.response === 2) return;
        if (choice.response === 0) {
          mainWindow.webContents.send('d2d:tray-trigger-submit', { closeAfter: true });
          return;
        }
        hasUnsyncedChanges = false;
        if (prefs.minimizeToTray && tray) {
          mainWindow.hide();
        } else {
          isQuitting = true;
          mainWindow.close();
        }
        return;
      }

      if (prefs.minimizeToTray && tray) {
        event.preventDefault();
        mainWindow.hide();
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    mainWindow.webContents.once('did-finish-load', () => {
      if (otaContext?.enabled) {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            void runOtaCheck({ silent: true });
          }
        }, 1500);
      }
    });
    mainWindow.loadFile(path.join(__dirname, 'index.html'));
  }

  function startBackgroundPolling() {
    if (otaContext?.enabled) {
      otaPollTimer = setInterval(() => {
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
        void runOtaCheck({ silent: true });
      }, OTA_POLL_INTERVAL_MS);
    }

    // Smart team polling: pause otomatis saat window di-minimize ke tray agar CPU idle < 1%
    teamPollTimer = setInterval(() => {
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return;
      void refreshTeamState({ silent: true });
      void refreshIdentityIfMissing();
    }, TEAM_POLL_INTERVAL_MS);

    // Pengingat lokal ringan (tetap jalan di tray agar notifikasi 16:45 & 17:30 tetap muncul!)
    reminderTimer = setInterval(() => {
      checkLocalEndOfDayReminder();
    }, REMINDER_CHECK_INTERVAL_MS);
  }

  function registerIpc() {
    ipcMain.handle('d2d:init', () => buildInitialPayload());

    ipcMain.handle('d2d:auth-request-otp', async (_event, input) => {
      const cfg = reloadConfig();
      const raw = typeof input === 'object' && input ? (input.discordId ?? input.userId ?? '') : input;
      const cleanId = String(raw ?? '').replace(/\D+/g, '').trim();
      if (!/^\d{17,20}$/.test(cleanId)) {
        return { ok: false, error: 'Masukkan Discord User ID yang valid (17–20 digit angka).' };
      }
      return requestDiscordOtp(getServerUrls(cfg), {
        discordId: cleanId,
        deviceName: os.hostname() || 'PC Member',
      });
    });

    ipcMain.handle('d2d:auth-verify-otp', async (_event, payload) => {
      const cfg = reloadConfig();
      const res = await verifyDiscordOtp(getServerUrls(cfg), {
        challengeId: payload?.challengeId,
        code: payload?.code,
        deviceName: os.hostname() || 'PC Member',
      });
      if (!res?.ok || !res.token || !res.user?.name) {
        return res || { ok: false, error: 'Verifikasi kode OTP gagal.' };
      }
      storage.saveAuthSession({ token: res.token, user: res.user });
      storage.savePrefs({ member: res.user.name });
      applyServerIdentity(res.user);
      return buildInitialPayload();
    });

    ipcMain.handle('d2d:auth-logout', async () => {
      const cfg = currentConfig || reloadConfig();
      const token = getAuthToken();
      if (token) {
        await logoutFromHub(getServerUrls(cfg), { authToken: token, timeoutMs: 2500 }).catch(() => {});
      }
      storage.clearAuthSession();
      hasUnsyncedChanges = false;
      return { ok: true };
    });

    ipcMain.handle('d2d:set-unsynced-state', (_event, dirty) => {
      hasUnsyncedChanges = Boolean(dirty);
      return { ok: true, hasUnsyncedChanges };
    });

    ipcMain.handle('d2d:save-prefs', (_event, prefs) => {
      const saved = storage.savePrefs(prefs || {});
      applyWindowTheme(saved.theme);
      return { ok: true, prefs: saved };
    });

    ipcMain.handle('d2d:check-connection', async () => {
      const cfg = reloadConfig();
      if (!cfg.configValid) {
        return {
          ok: false,
          online: false,
          configValid: false,
          configError: cfg.configError,
          error: cfg.configError,
        };
      }
      try {
        const result = await checkWebhookConnection(cfg.webhookUrl, { timeoutMs: cfg.timeoutMs });
        return {
          ok: true,
          online: true,
          configValid: true,
          webhookName: result.webhookName,
        };
      } catch (error) {
        return {
          ok: false,
          online: false,
          configValid: true,
          webhookInvalid: /\(HTTP (?:401|403|404)\)/.test(String(error?.message || '')),
          error: error.message || 'Gagal terhubung ke Discord Webhook.',
        };
      }
    });

    ipcMain.handle('d2d:save-webhook', async (_event, rawWebhookUrl) => {
      try {
        const current = reloadConfig();
        const saved = saveExternalConfig({
          webhookUrl: rawWebhookUrl,
          targetDir: getPrimaryConfigDir(),
          fallbackDir: storage?.baseDir || getAppDataDir(),
          existingConfigPath: current.configFound ? current.configPath : '',
          examplePath: getExampleConfigPath(),
        });
        const nextCfg = reloadConfig();
        try {
          const check = await checkWebhookConnection(nextCfg.webhookUrl, { timeoutMs: nextCfg.timeoutMs });
          return {
            ok: true,
            saved: true,
            online: true,
            configValid: nextCfg.configValid,
            configPath: saved.configPath,
            webhookName: check.webhookName,
          };
        } catch (connError) {
          return {
            ok: true,
            saved: true,
            online: false,
            configValid: nextCfg.configValid,
            configPath: saved.configPath,
            webhookInvalid: /\(HTTP (?:401|403|404)\)/.test(String(connError?.message || '')),
            error: connError.message || 'Webhook tersimpan, tetapi gagal terhubung ke Discord.',
          };
        }
      } catch (error) {
        return {
          ok: false,
          saved: false,
          online: false,
          error: error.message || 'Gagal menyimpan konfigurasi webhook.',
        };
      }
    });

    ipcMain.handle('d2d:save-tasks', async (_event, payload) => {
      const cfg = currentConfig || reloadConfig();
      const today = getLocalDateKey(new Date(), cfg.timezone);
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated) {
        return { ok: false, unauthorized: true, error: 'Silakan login via Discord terlebih dahulu.' };
      }
      const targetMember = String(payload?.targetMember ?? payload?.member ?? actor.name).trim();
      if (!cfg.members.includes(targetMember)) {
        return { ok: false, error: 'Member tidak ditemukan.' };
      }
      if (!canEditMemberTasks(actor, targetMember, cfg.memberRoles)) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: Anda hanya dapat mengubah task milik sendiri.' };
      }

      const saved = saveVisibleTasks(actor, targetMember, today, payload?.tasks || [], cfg);

      const hubRes = await pushMemberTasksToHub(getServerUrls(cfg), {
        actor,
        authToken: getAuthToken(),
        targetMember,
        date: today,
        tasks: saved.tasks,
        timeoutMs: 2500,
      }).catch(() => ({ ok: false, offline: true }));

      if (hubRes?.forbidden || hubRes?.unauthorized) {
        return { ok: false, forbidden: Boolean(hubRes.forbidden), unauthorized: Boolean(hubRes.unauthorized), error: hubRes.error };
      }
      if (hubRes?.ok) {
        void refreshTeamState({ date: today, silent: true });
      }
      return { ok: true, updatedAt: saved.updatedAt, tasks: saved.tasks, hubSynced: Boolean(hubRes?.ok) };
    });

    ipcMain.handle('d2d:check-rollover', (_event, member) => {
      const cfg = currentConfig || reloadConfig();
      const today = getLocalDateKey(new Date(), cfg.timezone);
      const safeMember = String(member ?? '').trim();
      const workspace = safeMember && cfg.members.includes(safeMember)
        ? storage.getMemberWorkspace(safeMember, today, {
            categories: cfg.categories,
            defaultDeadlineTime: cfg.defaultDeadlineTime,
          })
        : { date: today, tasks: [], updatedAt: null, rolledOver: false, carriedCount: 0 };
      const sentForMember = safeMember ? storage.getSentEntry(today, safeMember) : null;
      return {
        ok: true,
        today,
        todayLabel: formatReadableDate(today, cfg.timezone),
        tasks: filterVisibleTasks(getCurrentActor(cfg), safeMember, workspace.tasks),
        tasksUpdatedAt: workspace.updatedAt,
        rolledOver: workspace.rolledOver,
        carriedCount: workspace.carriedCount,
        sentForMember,
      };
    });

    ipcMain.handle('d2d:submit', async (_event, payload) => {
      if (sendingInFlight) {
        return { ok: false, error: 'Laporan sedang dikirim, mohon tunggu...' };
      }
      sendingInFlight = true;
      try {
        const cfg = reloadConfig();
        if (!cfg.configValid) {
          return { ok: false, error: cfg.configError };
        }
        const today = getLocalDateKey(new Date(), cfg.timezone);
        const actor = getCurrentActor(cfg);
        const member = String(payload?.member ?? actor.name).trim();
        if (!cfg.members.includes(member)) {
          return { ok: false, error: 'Pilih member Multimedia yang valid.' };
        }
        if (!canEditMemberTasks(actor, member, cfg.memberRoles)) {
          return { ok: false, forbidden: true, error: 'Akses ditolak: tidak dapat mengirim laporan atas nama member lain.' };
        }

        const discordUserId = cfg.memberDiscordIds?.[member] || null;
        const existingSent = storage.getSentEntry(today, member);
        const existingMessageId = existingSent?.messageId || null;

        const result = await sendOrEditWebhookReport({
          webhookUrl: cfg.webhookUrl,
          report: {
            member,
            discordUserId,
            date: today,
            tasks: filterVisibleTasks(actor, member, payload?.tasks),
            planeVerified: member === actor.name && Boolean(getActorPlaneUserId(actor)),
          },
          existingMessageId,
          timeoutMs: cfg.timeoutMs,
          categories: cfg.categories,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
        });

        saveVisibleTasks(actor, member, today, result.data.tasks, cfg);

        const savedEntry = storage.saveSentEntry(today, member, {
          messageId: result.messageId,
          discordUserId,
          tasks: result.data.tasks,
          sentAt: existingSent?.sentAt || new Date().toISOString(),
          revisionCount: existingMessageId ? (existingSent?.revisionCount || 0) + 1 : 0,
        }, {
          categories: cfg.categories,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
        });

        hasUnsyncedChanges = false;
        await pushMemberTasksToHub(getServerUrls(cfg), {
          actor,
          authToken: getAuthToken(),
          targetMember: member,
          date: today,
          tasks: result.data.tasks,
          submitted: true,
          messageId: result.messageId,
          timeoutMs: 2500,
        }).catch(() => {});
        const teamState = await refreshTeamState({ date: today, silent: true }).catch(() => cachedTeamState);

        if (payload?.closeAfter && mainWindow && !mainWindow.isDestroyed()) {
          setTimeout(() => {
            const prefs = storage.getPrefs();
            if (prefs.minimizeToTray && tray) mainWindow.hide();
            else {
              isQuitting = true;
              mainWindow.close();
            }
          }, 250);
        }

        return {
          ok: true,
          mode: result.mode,
          entry: savedEntry,
          tasks: result.data.tasks,
          sentToday: storage.getSentToday(today).entries,
          teamState: teamState?.ok ? teamState : cachedTeamState,
        };
      } catch (error) {
        return {
          ok: false,
          error: error.message || 'Gagal mengirim laporan D2D. Data lokal Anda tetap tersimpan.',
        };
      } finally {
        sendingInFlight = false;
      }
    });

    ipcMain.handle('d2d:sync-plane', async (_event, member) => {
      try {
        const cfg = reloadConfig();
        const safeMember = String(member ?? '').trim();
        if (!cfg.members.includes(safeMember)) {
          return { ok: false, error: 'Pilih member Multimedia terlebih dahulu.' };
        }
        const actor = getCurrentActor(cfg);
        if (!actor.authenticated || safeMember !== actor.name) {
          return { ok: false, forbidden: true, error: 'Sync Plane hanya untuk task milik akun yang sedang login.' };
        }
        if (!cfg.plane?.configured) {
          return {
            ok: false,
            notConfigured: true,
            error: 'Plane API Key belum diisi. Masukkan Personal Access Token Plane di Pengaturan atau tombol Sync Plane.',
          };
        }
        const planeUserId = getActorPlaneUserId(actor);
        if (!planeUserId) {
          return { ok: false, needsIdentity: true, error: 'Identitas Plane belum tersedia di PC ini. Cek Pengaturan → Integrasi Plane.' };
        }
        const today = getLocalDateKey(new Date(), cfg.timezone);
        const workspace = storage.getMemberWorkspace(safeMember, today, {
          categories: cfg.categories,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
        });
        const existingTaskIds = (workspace.tasks || []).map((t) => t.task_id).filter(Boolean);
        const fetched = await fetchPlaneTasksForMember({
          planeConfig: cfg.plane,
          planeUserId,
          today,
          timeZone: cfg.timezone,
          existingTaskIds,
          categories: cfg.categories,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
          timeoutMs: Math.max(cfg.timeoutMs || 10000, 12000),
        });
        if (!fetched.ok) {
          return { ok: false, notConfigured: Boolean(fetched.notConfigured), error: fetched.error || 'Gagal membaca task dari Plane.' };
        }

        const merged = mergePlaneTasksIntoLocal(workspace.tasks, fetched.tasks, {
          today,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
          planeUserId,
          releasedTaskIds: fetched.releasedTaskIds,
          complete: fetched.complete,
        });
        const visibleBefore = filterVisibleTasks(actor, safeMember, workspace.tasks);
        const saved = storage.saveMemberTasks(safeMember, today, merged.tasks, {
          categories: cfg.categories,
          defaultDeadlineTime: cfg.defaultDeadlineTime,
        });
        if (fetched.complete) {
          const { nextBucket } = reconcileMemberBucket(
            fetched.ownedIssues.map(slimIssue),
            storage.getPlaneBucket(planeUserId),
            { plane_user_id: planeUserId },
            [cfg.plane.projectId]
          );
          storage.savePlaneBucket(planeUserId, nextBucket);
        }
        const changed = JSON.stringify(visibleBefore) !== JSON.stringify(saved.tasks);
        void pushMemberTasksToHub(getServerUrls(cfg), {
          actor,
          authToken: getAuthToken(),
          targetMember: safeMember,
          date: today,
          tasks: saved.tasks,
          timeoutMs: 2500,
        }).then(() => {
          if (changed) void refreshTeamState({ date: today, silent: true });
        }).catch(() => {});
        return {
          ok: true,
          member: safeMember,
          tasks: saved.tasks,
          updatedAt: saved.updatedAt,
          changed,
          addedCount: merged.addedCount,
          updatedCount: merged.updatedCount,
          completedCount: merged.completedCount || 0,
          totalPlaneCount: merged.totalPlaneCount,
          syncedAt: fetched.syncedAt,
        };
      } catch (error) {
        return {
          ok: false,
          error: error.message || 'Gagal sinkronisasi task dari Plane.',
        };
      }
    });

    ipcMain.handle('d2d:push-plane-status', async (_event, payload) => {
      try {
        const cfg = reloadConfig();
        if (!cfg.plane?.configured) {
          return { ok: false, notConfigured: true, error: 'Plane API Key belum dikonfigurasi.' };
        }
        const planeIssueId = String(payload?.planeIssueId ?? payload?.plane_issue_id ?? '').trim();
        const status = String(payload?.status ?? '').trim();
        const actor = getCurrentActor(cfg);
        if (!actor.authenticated) {
          return { ok: false, unauthorized: true, error: 'Silakan login via Discord terlebih dahulu.' };
        }
        if (!planeIssueId) {
          return { ok: false, skipped: true, error: 'Task ini bukan berasal dari Plane.' };
        }
        return await pushPlaneTaskStatus({
          planeConfig: cfg.plane,
          planeIssueId,
          status,
          planeUserId: getActorPlaneUserId(actor),
          isLeader: actor.isLeader,
          timeoutMs: Math.max(cfg.timeoutMs || 10000, 10000),
        });
      } catch (error) {
        return {
          ok: false,
          error: error.message || 'Gagal mengirim status ke Plane.',
        };
      }
    });

    ipcMain.handle('d2d:save-plane-user-id', (_event, rawPlaneUserId) => {
      try {
        const actor = getCurrentActor();
        if (!actor.authenticated) {
          return { ok: false, unauthorized: true, error: 'Silakan login via Discord terlebih dahulu.' };
        }
        storage.saveUserIdentity({ discordId: actor.discordId, planeUserId: rawPlaneUserId, displayName: actor.name });
        return { ok: true, identityReady: true };
      } catch (error) {
        return { ok: false, error: error.message || 'Gagal menyimpan Plane User ID.' };
      }
    });

    ipcMain.handle('d2d:save-plane-key', async (_event, rawApiKey) => {
      try {
        const current = reloadConfig();
        const saved = savePlaneConfig({
          apiKey: rawApiKey,
          targetDir: getPrimaryConfigDir(),
          fallbackDir: storage?.baseDir || getAppDataDir(),
          existingConfigPath: current.configFound ? current.configPath : '',
          examplePath: getExampleConfigPath(),
        });
        const nextCfg = reloadConfig();
        try {
          const check = await checkPlaneConnection(nextCfg.plane, {
            timeoutMs: Math.max(nextCfg.timeoutMs || 10000, 12000),
          });
          return {
            ok: true,
            configured: Boolean(nextCfg.plane?.configured),
            connected: Boolean(check.ok),
            projectName: check.projectName || '',
            configPath: saved.configPath,
          };
        } catch (connError) {
          return {
            ok: true,
            configured: Boolean(nextCfg.plane?.configured),
            connected: false,
            configPath: saved.configPath,
            error: connError.message || 'Plane API Key tersimpan, tetapi gagal terhubung ke Plane.',
          };
        }
      } catch (error) {
        return {
          ok: false,
          error: error.message || 'Gagal menyimpan Plane API Key.',
        };
      }
    });

    ipcMain.handle('d2d:sync-team-config', () => syncCentralTeamConfigFromServer({ silent: false }));

    ipcMain.handle('d2d:get-team-state', (_event, date) => refreshTeamState({ date, silent: false }));

    ipcMain.handle('d2d:delegate-task', async (_event, payload) => {
      const cfg = reloadConfig();
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated || !actor.isLeader) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: fitur delegasi hanya untuk Leader & Co-Leader terverifikasi.' };
      }
      const today = getLocalDateKey(new Date(), cfg.timezone);
      const res = await delegateTaskViaHub(getServerUrls(cfg), {
        actor,
        authToken: getAuthToken(),
        fromMember: payload?.fromMember || null,
        targetMember: payload?.targetMember,
        date: payload?.date || today,
        taskId: payload?.taskId || null,
        task: payload?.task || null,
        timeoutMs: 4000,
      });
      if (res.ok) {
        const teamState = await refreshTeamState({ date: today, silent: true }).catch(() => cachedTeamState);
        return { ...res, teamState: teamState?.ok ? teamState : cachedTeamState };
      }
      return res;
    });

    ipcMain.handle('d2d:set-attendance', async (_event, payload) => {
      const cfg = reloadConfig();
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated) {
        return { ok: false, unauthorized: true, error: 'Silakan login via Discord terlebih dahulu.' };
      }
      const today = payload?.date || getLocalDateKey(new Date(), cfg.timezone);
      const targetMember = String(payload?.targetMember || actor.name).trim();
      const normalized = normalizeAttendanceStatus(payload?.status);

      if (!actor.isLeader && targetMember !== actor.name) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: hanya Leader/Co-Leader yang dapat mengubah kehadiran member lain.' };
      }

      if (targetMember === actor.name) {
        storage.saveAttendance(today, targetMember, normalized);
      }

      const res = await updateAttendanceViaHub(getServerUrls(cfg), {
        actor,
        authToken: getAuthToken(),
        targetMember,
        date: today,
        status: normalized,
        timeoutMs: 3500,
      });
      if (res.ok) {
        const teamState = await refreshTeamState({ date: today, silent: true }).catch(() => cachedTeamState);
        return { ...res, teamState: teamState?.ok ? teamState : cachedTeamState };
      }
      if (res.offline && targetMember === actor.name) {
        return { ok: true, offline: true, member: targetMember, attendance: normalized };
      }
      return res;
    });

    ipcMain.handle('d2d:get-history', async (_event, payload) => {
      const cfg = reloadConfig();
      const member = String(payload?.member || getCurrentActor(cfg).name).trim();
      const date = payload?.date || '';
      const serverRes = await fetchTeamHistory(getServerUrls(cfg), {
        member,
        date,
        days: payload?.days || 14,
        timeoutMs: 3000,
      }).catch(() => ({ ok: false, offline: true }));

      if (serverRes?.ok) {
        return { ...serverRes, source: 'server' };
      }

      // Offline fallback ke riwayat lokal di %APPDATA%
      const availableDates = storage.getHistoryDates(member);
      if (date) {
        const entry = storage.getHistoryForDate(date, member);
        return { ok: true, source: 'local', date, availableDates, entry };
      }
      const items = availableDates.slice(0, 14).map((d) => {
        const entry = storage.getHistoryForDate(d, member);
        return {
          date: d,
          member,
          attendance: storage.getAttendance(d, member),
          submitted: Boolean(storage.getSentEntry(d, member)),
          tasks: entry?.tasks || [],
        };
      });
      return { ok: true, source: 'local', availableDates, items };
    });

    ipcMain.handle('d2d:recap-preview', async (_event, payload) => {
      const cfg = reloadConfig();
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated || !actor.isLeader) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: Rekap D2D khusus Leader & Co-Leader terverifikasi.' };
      }
      const mode = payload?.mode === 'weekly' ? 'weekly' : 'daily';
      const date = payload?.date || getLocalDateKey(new Date(), cfg.timezone);
      return fetchRecapPreview(getServerUrls(cfg), { actor, authToken: getAuthToken(), mode, date });
    });

    ipcMain.handle('d2d:open-recap-notepad', async (_event, payload) => {
      const cfg = reloadConfig();
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated || !actor.isLeader) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: khusus Leader & Co-Leader terverifikasi.' };
      }
      const content = String(payload?.content ?? '');
      if (!content.trim()) {
        return { ok: false, error: 'Konten rekap kosong.' };
      }
      const mode = payload?.mode === 'weekly' ? 'Weekly' : 'Daily';
      const dateKey = String(payload?.date || getLocalDateKey(new Date(), cfg.timezone)).replace(/[^0-9-]/g, '');
      const exportDir = path.join(storage.baseDir, 'recaps');
      fs.mkdirSync(exportDir, { recursive: true });
      const filePath = path.join(exportDir, `D2D_Multimedia_${mode}_${dateKey}.txt`);
      fs.writeFileSync(filePath, content, 'utf8');
      if (process.platform === 'win32') {
        const child = spawn('notepad.exe', [filePath], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        await shell.openPath(filePath);
      }
      return { ok: true, filePath };
    });

    ipcMain.handle('d2d:send-recap-now', async (_event, payload) => {
      const cfg = reloadConfig();
      const actor = getCurrentActor(cfg);
      if (!actor.authenticated || !actor.isLeader) {
        return { ok: false, forbidden: true, error: 'Akses ditolak: tombol Send Recap Now khusus Leader & Co-Leader terverifikasi.' };
      }
      const mode = payload?.mode === 'weekly' ? 'weekly' : 'daily';
      const date = payload?.date || getLocalDateKey(new Date(), cfg.timezone);
      return triggerSendRecapNow(getServerUrls(cfg), { actor, authToken: getAuthToken(), mode, date });
    });

    ipcMain.handle('d2d:open-config-dir', async () => {
      const cfg = reloadConfig();
      const targetDir = cfg.configFound && cfg.configPath
        ? path.dirname(cfg.configPath)
        : getPrimaryConfigDir();
      if (!targetDir) return { ok: false };
      await shell.openPath(targetDir);
      return { ok: true };
    });

    ipcMain.handle('d2d:open-external-url', async (_event, rawUrl) => {
      try {
        const parsed = new URL(String(rawUrl ?? '').trim());
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return { ok: false, error: 'URL tidak diizinkan.' };
        }
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch {
        return { ok: false, error: 'URL tiket tidak valid.' };
      }
    });

    ipcMain.handle('d2d:check-update', async () => runOtaCheck({ silent: false }));

    ipcMain.handle('d2d:apply-update', async () => {
      // Jika hanya file UI (HTML/CSS/renderer/taskModel) yang berubah, hot-reload instan tanpa restart .exe!
      if (pendingUpdate?.rendererOnly && pendingUpdate?.releaseDir && mainWindow && !mainWindow.isDestroyed()) {
        const nextIndex = path.join(pendingUpdate.releaseDir, 'src', 'index.html');
        if (fs.existsSync(nextIndex)) {
          currentRunningHash = pendingUpdate.bundleHash || currentRunningHash;
          currentRuntimeDir = pendingUpdate.releaseDir;
          if (otaContext) {
            otaContext.runningHash = currentRunningHash;
            otaContext.shortHash = currentRunningHash.slice(0, 8);
            otaContext.runtimeRootDir = currentRuntimeDir;
            otaContext.source = 'ota';
          }
          pendingUpdate = null;
          await mainWindow.loadFile(nextIndex);
          return { ok: true, mode: 'hot-reload' };
        }
      }

      isQuitting = true;
      const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
      if (portableExe && fs.existsSync(portableExe)) {
        app.relaunch({ execPath: portableExe });
        app.exit(0);
        return { ok: true, mode: 'relaunch' };
      }
      if (otaContext && typeof otaContext.relaunchApp === 'function') {
        otaContext.relaunchApp();
        return { ok: true, mode: 'relaunch' };
      }
      app.relaunch();
      app.exit(0);
      return { ok: true, mode: 'relaunch' };
    });
  }

  storage = new LocalD2DStorage(getAppDataDir());
  registerIpc();
  setupSystemTray();
  createWindow();
  startBackgroundPolling();

  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && (isQuitting || !tray)) app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    sendingInFlight = false;
    if (otaPollTimer) { clearInterval(otaPollTimer); otaPollTimer = null; }
    if (teamPollTimer) { clearInterval(teamPollTimer); teamPollTimer = null; }
    if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; }
    if (tray) { try { tray.destroy(); } catch {} tray = null; }
  });
}

module.exports = { startApp };
