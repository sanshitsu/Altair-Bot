// Mengelola jendela, IPC, konfigurasi, dan proses Altair.
// Dipanggil Electron; UI memakai API terbatas dari preload.js.
const { app, BrowserWindow, dialog, ipcMain, clipboard, shell, Notification } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { aggregateModelUsage, pacificDateKey } = require('./usageMetrics.cjs');
const {
  getEnvValue,
  detectKeyProvider,
  getPrimaryApiKey: resolvePrimaryApiKey,
  findContainingBotFolder,
  resolveBotFolder,
} = require('./botEnv.cjs');
const launcherStartedAt = process.hrtime.bigint();

const requestSingleInstanceLock = app.requestSingleInstanceLock();
if (!requestSingleInstanceLock) {
  app.quit();
} else {
  const execFile = promisify(require('node:child_process').execFile);
  let window;
  let botProcess = null;
  let terminalService = null;
  let currentMode = null;
  let botRoot = '';
  let isQuitting = false;
  let isPreparingToQuit = false;
  let isStarting = false;
  let stopRequested = false;
  let manualStopRequested = false;
  let logLines = [];
  let autoRestartTimer = null;
  let restartAttempt = 0;
  let recentUsage = [];
  let usageHistoryFingerprint = '';
  let secretCache = null;
  const pendingBotRequests = new Map();
  let d2dNotifications = [];
  const seenD2DSubmissionKeys = new Set();

  const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
  const statePath = () => path.join(app.getPath('userData'), 'bot-process.json');
  const reminderPath = () => path.join(botRoot, 'data', 'launcher-reminder.json');
  const envPath = () => path.join(botRoot, '.env');
  const defaultLimitPath = () => path.join(__dirname, '..', 'models.config.json');
  const limitPath = () => app.isPackaged
    ? path.join(app.getPath('userData'), 'models.config.json')
    : defaultLimitPath();
  const defaultSettings = {
    language: 'id',
    botPath: '',
    autoRestart: false,
    bounds: { width: 1180, height: 760 },
    terminal: { defaultShell: 'powershell', fontSize: 13, scrollback: 5000, defaultCwd: '', agyAutoAllow: true, agyModel: '' },
  };

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        writeLog('warn', `Could not read settings: ${error.message}`);
      }
      return fallback;
    }
  }

  function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }

  let agyModelsCache = { fetchedAt: 0, models: [] };

  function sanitizeAgyModelId(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(trimmed) ? trimmed : '';
  }

  function getTerminalSettings() {
    const saved = settings().terminal;
    const fontSize = Number.isFinite(saved?.fontSize) ? Math.min(24, Math.max(10, Math.round(saved.fontSize))) : 13;
    const scrollback = Number.isFinite(saved?.scrollback) ? Math.min(20000, Math.max(500, Math.round(saved.scrollback))) : 5000;
    const allowedShells = process.platform === 'win32'
      ? ['powershell', 'cmd', 'git-bash', 'wsl']
      : ['shell', 'bash', 'sh'];
    const fallbackShell = process.platform === 'win32' ? 'powershell' : 'shell';
    const defaultShell = allowedShells.includes(saved?.defaultShell) ? saved.defaultShell : fallbackShell;
    const defaultCwd = typeof saved?.defaultCwd === 'string' ? saved.defaultCwd : '';
    const agyAutoAllow = saved?.agyAutoAllow !== false;
    const agyModel = sanitizeAgyModelId(saved?.agyModel);
    return { defaultShell, fontSize, scrollback, defaultCwd, agyAutoAllow, agyModel };
  }

  function validateDirectoryPath(value) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error('Pilih folder kerja yang valid.');
    }
    const resolved = fs.realpathSync(path.resolve(value.trim()));
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error('Path yang dipilih harus berupa folder.');
    }
    return resolved;
  }

  function resolveDefaultTerminalCwd() {
    const configured = getTerminalSettings().defaultCwd;
    for (const candidate of [configured, botRoot, process.env.USERPROFILE, app.getPath('home')]) {
      if (!candidate) continue;
      try {
        return validateDirectoryPath(candidate);
      } catch {}
    }
    return app.getPath('home');
  }

  function getTerminalService() {
    if (terminalService) return terminalService;
    const moduleStartedAt = process.hrtime.bigint();
    const memoryBefore = process.memoryUsage().rss;
    const { TerminalService } = require('./terminalService.cjs');
    let pty;
    try {
      pty = require('node-pty');
    } catch (error) {
      throw new Error(`Modul PTY (node-pty) tidak dapat dimuat di ${process.platform}: ${error.message}`);
    }
    terminalService = new TerminalService({
      pty,
      emit: (type, payload) => emit(type, payload),
    });
    const elapsedMs = Number(process.hrtime.bigint() - moduleStartedAt) / 1e6;
    const memoryDeltaMb = (process.memoryUsage().rss - memoryBefore) / (1024 * 1024);
    writeLog('info', `Terminal initialized on demand in ${elapsedMs.toFixed(1)} ms; process RSS delta ${memoryDeltaMb.toFixed(1)} MB.`);
    return terminalService;
  }

  function defaultReminderSettings() {
    const envText = fs.existsSync(envPath()) ? readEnv() : '';
    return {
      enabled: true,
      time: '09:00',
      channelId: getEnvValue('TARGET_CHANNEL_ID', envText),
      purpose: 'Ingatkan dengan nada tegas khas Altair untuk meninjau prioritas dan tenggat tugas hari ini.',
      message: 'Tinjau prioritas dan tenggat Anda sebelum memulai hari ini.',
    };
  }

  function validateReminderSettings(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Pengaturan pengingat tidak valid.');
    }
    const settings = {
      enabled: value.enabled,
      time: typeof value.time === 'string' ? value.time.trim() : '',
      channelId: typeof value.channelId === 'string' ? value.channelId.trim() : '',
      purpose: typeof value.purpose === 'string' ? value.purpose.trim() : '',
      message: typeof value.message === 'string' ? value.message.trim() : '',
    };
    if (typeof settings.enabled !== 'boolean' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.time)) {
      throw new Error('Status atau jam pengingat tidak valid.');
    }
    if (settings.enabled && !/^\d{17,20}$/.test(settings.channelId)) {
      throw new Error('Masukkan ID channel Discord yang valid (17-20 digit).');
    }
    if (!settings.purpose || settings.purpose.length > 500 || !settings.message || settings.message.length > 500) {
      throw new Error('Tujuan dan kalimat pengingat harus berisi 1-500 karakter.');
    }
    return settings;
  }

  function getReminderSettings() {
    const defaults = defaultReminderSettings();
    if (!botRoot) return defaults;
    try {
      return validateReminderSettings(JSON.parse(fs.readFileSync(reminderPath(), 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return defaults;
      writeLog('warn', `Pengaturan pengingat tidak dapat dimuat: ${error.message}`);
      return defaults;
    }
  }

  const settings = () => ({ ...defaultSettings, ...readJson(settingsPath(), {}) });

  function saveSettings(next) {
    const current = settings();
    const merged = { ...current, ...next };
    writeJson(settingsPath(), merged);
    return merged;
  }

  function emit(type, payload = {}) {
    if (window && !window.isDestroyed()) window.webContents.send('app:event', { type, ...payload });
  }

  function readEnv() {
    if (!botRoot || !fs.existsSync(envPath())) return '';
    return fs.readFileSync(envPath(), 'utf8');
  }

  function getPrimaryApiKey(fileText = readEnv()) {
    return resolvePrimaryApiKey(fileText);
  }

  function getCredentialState(fileText = readEnv()) {
    const apiKey = getPrimaryApiKey(fileText);
    const configuredProvider = (getEnvValue('LLM_PROVIDER', fileText) || 'gemini').toLowerCase();
    const detectedProvider = detectKeyProvider(apiKey.value);
    return {
      apiKey: maskKey(apiKey.value),
      apiKeySource: apiKey.source,
      apiKeyCount: apiKey.count,
      apiKeys: apiKey.keys.map(maskKey),
      configuredProvider,
      detectedProvider,
      effectiveProvider: detectedProvider || configuredProvider,
      discordToken: maskKey(getEnvValue('DISCORD_TOKEN', fileText)),
    };
  }

  function setEnvValue(name, value) {
    const file = envPath();
    if (!fs.existsSync(file)) throw new Error('The bot .env file does not exist.');
    const original = fs.readFileSync(file, 'utf8');
    const lines = original.split(/\r?\n/);
    const pattern = new RegExp(`^(\\s*${name}\\s*=)(.*)$`);
    const index = lines.findIndex((line) => pattern.test(line));
    const safeValue = String(value).replace(/[\r\n]/g, '');
    if (index >= 0) {
      const currentLine = lines[index];
      const match = currentLine.match(new RegExp(`^(\\s*${name}\\s*=)(.*?)(\\s+#.*)?$`));
      lines[index] = `${match[1]}${safeValue}${match[3] || ''}`;
    } else {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      lines.push(`${name}=${safeValue}`);
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    if (['DISCORD_TOKEN', 'LLM_API_KEY', 'LLM_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY'].includes(name)) secretCache = null;
  }

  function getSecrets() {
    if (secretCache) return secretCache;
    const envText = readEnv();
    secretCache = ['DISCORD_TOKEN', 'LLM_API_KEY', 'LLM_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'IMAGE_SEARCH_API_KEY']
      .flatMap((name) => getEnvValue(name, envText).split(','))
      .map((secret) => secret.trim())
      .filter((secret) => secret.length >= 8);
    return secretCache;
  }

  function redact(text) {
    let safe = String(text ?? '');
    for (const secret of getSecrets()) safe = safe.split(secret).join('[REDACTED]');
    return safe
      .replace(/\b(?:AIza|gsk_)[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
      .replace(/\bAQ\.[0-9A-Za-z_.-]{20,}\b/g, '[REDACTED_API_KEY]')
      .replace(/\bsk-or-v1-[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
      .replace(/\b\d{17,20}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_DISCORD_TOKEN]')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\r/g, '');
  }

  function writeLog(level, message) {
    const row = { time: new Date().toISOString(), level, text: redact(message) };
    logLines.push(row);
    if (logLines.length > 5000) logLines = logLines.slice(-5000);
    emit('log', row);
  }

  function sendError(error, friendly) {
    writeLog('error', `${friendly} ${error && error.stack ? error.stack : error}`);
    return { ok: false, error: friendly };
  }

  function getLauncherStartDirs() {
    return [
      process.env.PORTABLE_EXECUTABLE_DIR || '',
      process.execPath ? path.dirname(process.execPath) : '',
      __dirname,
    ].filter(Boolean);
  }

  function findBotFolder() {
    const saved = settings();
    return resolveBotFolder({
      savedBotPath: saved.botPath,
      savedLauncherRoot: saved.launcherRoot,
      startDirs: getLauncherStartDirs(),
    });
  }

  async function checkPrerequisites() {
    const failures = [];
    if (!botRoot || !fs.existsSync(path.join(botRoot, 'Altair.cmd'))) failures.push('folder');
    if (!botRoot || !fs.existsSync(path.join(botRoot, '.env'))) failures.push('env');
    if (!botRoot || !fs.existsSync(path.join(botRoot, 'node_modules'))) failures.push('dependencies');
    try {
      const { stdout } = await execFile('node', ['--version'], { windowsHide: true });
      const major = Number(stdout.trim().replace(/^v/, '').split('.')[0]);
      if (major < 22) failures.push('runtime');
    } catch {
      failures.push('runtime');
    }
    try {
      if (process.platform === 'win32') {
        await execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm --version'], { windowsHide: true });
      } else {
        await execFile('npm', ['--version'], { windowsHide: true });
      }
    } catch {
      failures.push('npm');
    }
    return failures;
  }

  function ensureProcessState() {
    const state = readJson(statePath(), null);
    if (botProcess && botProcess.exitCode === null && botProcess.signalCode === null) {
      const persisted = readJson(statePath(), {});
      return { running: true, mode: currentMode, pid: botProcess.pid, startedAt: persisted.startedAt };
    }
    if (state && Number.isInteger(state.pid)) {
      try {
        process.kill(state.pid, 0);
        currentMode = state.mode || 'start';
        return { running: true, mode: currentMode, detached: true, pid: state.pid, startedAt: state.startedAt };
      } catch {
        try { fs.unlinkSync(statePath()); } catch {}
      }
    }
    return { running: false, mode: null };
  }

  async function getProcessDetails(pid) {
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return null;
    try {
      if (process.platform === 'win32') {
        const script = `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; $c=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p -and $c){[pscustomobject]@{startedAt=$p.StartTime.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture);commandLine=$c.CommandLine;executablePath=$c.ExecutablePath}|ConvertTo-Json -Compress}`;
        const { stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
        const details = JSON.parse(stdout.trim());
        const startedAt = new Date(details.startedAt).toISOString();
        return {
          startedAt,
          commandLine: details.commandLine || '',
          executablePath: details.executablePath || '',
          mode: /(?:^|\s)--watch(?:\s|$)/.test(details.commandLine || '') ? 'dev' : 'start',
        };
      }

      const [startResult, commandResult] = await Promise.all([
        execFile('ps', ['-p', String(pid), '-o', 'lstart='], { windowsHide: true }),
        execFile('ps', ['-p', String(pid), '-o', 'command='], { windowsHide: true }),
      ]);
      const startedAt = new Date(startResult.stdout.trim()).toISOString();
      const commandLine = commandResult.stdout.trim();
      return {
        startedAt,
        commandLine,
        executablePath: commandLine.split(/\s+/, 1)[0],
        mode: /(?:^|\s)--watch(?:\s|$)/.test(commandLine) ? 'dev' : 'start',
      };
    } catch {
      return null;
    }
  }

  function isAltairProcessDetails(details) {
    if (!details || !/src[\\/]index\.js/i.test(details.commandLine)) return false;
    return /node(?:\.exe)?$/i.test(path.basename(details.executablePath || details.commandLine.split(/\s+/, 1)[0]));
  }

  async function isStoredProcessInstance(state) {
    if (!state || !Number.isInteger(state.pid) || !state.startedAt) return false;
    const details = await getProcessDetails(state.pid);
    if (!isAltairProcessDetails(details)) return false;
    const actualStart = Date.parse(details.startedAt);
    const expectedStart = Date.parse(state.startedAt);
    return Number.isFinite(actualStart) &&
      Number.isFinite(expectedStart) &&
      Math.abs(actualStart - expectedStart) < 10000;
  }

  async function adoptExistingBotProcess() {
    if (!botRoot) return null;
    let pid;
    try {
      const value = fs.readFileSync(path.join(botRoot, '.bot.pid'), 'utf8').trim();
      if (!/^\d+$/.test(value)) return null;
      pid = Number(value);
    } catch (error) {
      if (error.code !== 'ENOENT') writeLog('warn', `Could not read Altair PID file: ${error.message}`);
      return null;
    }

    const details = await getProcessDetails(pid);
    if (!isAltairProcessDetails(details)) return null;

    const previous = readJson(statePath(), {});
    const mode = previous.pid === pid && ['start', 'dev'].includes(previous.mode) ? previous.mode : details.mode;
    currentMode = mode;
    persistProcess(pid, mode, details.startedAt);
    writeLog('info', `Altair yang sudah berjalan ditemukan dan diadopsi (PID: ${pid}).`);
    emit('bot-state', { running: true, mode, pid, startedAt: details.startedAt, crashed: false, adopted: true, launcherManaged: false });
    return { pid, mode, startedAt: details.startedAt };
  }

  function parseUsageLine(line) {
    const marker = '[[USAGE]]';
    const index = line.indexOf(marker);
    if (index < 0) return false;
    try {
      const event = JSON.parse(line.slice(index + marker.length).trim());
      if (!event || typeof event !== 'object' || typeof event.model !== 'string' || !Number.isFinite(Date.parse(event.timestamp))) {
        writeLog('warn', 'Invalid usage event received: missing model or timestamp.');
        return true;
      }
      recentUsage.push(event);
      emit('usage', event);
      return true;
    } catch (error) {
      writeLog('warn', `Invalid usage event received: ${error.message}`);
      return true;
    }
  }

  function parseLauncherResponse(line) {
    const marker = '[[LAUNCHER_EVENT]]';
    const index = line.indexOf(marker);
    if (index < 0) return false;
    try {
      const event = JSON.parse(line.slice(index + marker.length).trim());
      if (event.type === 'announcement-targets') {
        emit('announcement-targets', { targets: event.targets || [] });
        return true;
      }
      if (event.type === 'd2d-submission') {
        recordD2DSubmission(event, { showDesktopNotification: true });
        return true;
      }
      if (event.type !== 'response' || typeof event.requestId !== 'string') return true;
      const pending = pendingBotRequests.get(event.requestId);
      if (!pending) return true;
      clearTimeout(pending.timer);
      pendingBotRequests.delete(event.requestId);
      pending.resolve(event);
    } catch (error) {
      writeLog('warn', `Invalid launcher response received: ${error.message}`);
    }
    return true;
  }

  function rejectPendingBotRequests(message) {
    for (const [requestId, pending] of pendingBotRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: message });
      pendingBotRequests.delete(requestId);
    }
  }

  function requestBot(command, payload, timeoutMs = 180000) {
    const child = botProcess;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.stdin || child.stdin.destroyed) {
      return Promise.resolve({ ok: false, error: 'Jalankan bot melalui launcher terlebih dahulu.' });
    }

    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingBotRequests.delete(requestId);
        resolve({ ok: false, error: 'Bot tidak merespons. Periksa koneksi atau log, lalu coba lagi.' });
      }, timeoutMs);
      pendingBotRequests.set(requestId, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ requestId, command, ...payload })}\n`, (error) => {
        if (!error) return;
        const pending = pendingBotRequests.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingBotRequests.delete(requestId);
        pending.resolve({ ok: false, error: 'Permintaan tidak dapat dikirim ke bot.' });
      });
    });
  }

  function consumeOutput(stream, level) {
    let pending = '';
    stream.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        const detectedLevel = /\b(?:WARN|WARNING)\b|⚠/i.test(line)
          ? 'warn'
          : /\b(?:ERROR|FATAL)\b|❌/i.test(line)
            ? 'error'
            : level;
        if (!parseUsageLine(line) && !parseLauncherResponse(line)) writeLog(detectedLevel, line);
      }
    });
    stream.on('end', () => {
      if (pending && !parseUsageLine(pending) && !parseLauncherResponse(pending)) {
        const detectedLevel = /\b(?:WARN|WARNING)\b|⚠/i.test(pending)
          ? 'warn'
          : /\b(?:ERROR|FATAL)\b|❌/i.test(pending)
            ? 'error'
            : level;
        writeLog(detectedLevel, pending);
      }
    });
  }

  function persistProcess(pid, mode, startedAt = null) {
    const previous = readJson(statePath(), {});
    writeJson(statePath(), {
      pid,
      mode,
      botPath: botRoot,
      startedAt: startedAt || (previous.pid === pid ? previous.startedAt : new Date().toISOString()),
    });
  }

  function spawnBot(mode) {
    const args = mode === 'dev' ? ['--watch', 'src/index.js'] : ['src/index.js'];
    const command = process.platform === 'win32' ? 'node.exe' : 'node';
    const configuredBotLang = getEnvValue('BOT_LANG', readEnv()) || 'id';
    const child = spawn(command, args, {
      cwd: botRoot,
      env: { ...process.env, BOT_LANG: configuredBotLang },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    botProcess = child;
    currentMode = mode;
    persistProcess(child.pid, mode);
    consumeOutput(child.stdout, 'info');
    consumeOutput(child.stderr, 'error');
    child.once('error', (error) => {
      rejectPendingBotRequests('Proses bot tidak dapat dijalankan.');
      writeLog('error', `Could not start bot process: ${error.message}`);
      emit('bot-state', { running: false, mode: null, crashed: true, code: null, launcherManaged: false });
      botProcess = null;
      currentMode = null;
      try { fs.unlinkSync(statePath()); } catch {}
    });
    child.once('exit', (code, signal) => {
      if (botProcess !== child) return;
      rejectPendingBotRequests('Bot berhenti sebelum menyelesaikan permintaan.');
      botProcess = null;
      currentMode = null;
      const savedState = readJson(statePath(), null);
      if (savedState?.pid === child.pid) {
        try { fs.unlinkSync(statePath()); } catch {}
      }
      const crashed = !isQuitting && !manualStopRequested && code !== 0;
      writeLog(crashed ? 'error' : 'info', `Altair berhenti dengan ${signal ? `signal ${signal}` : `kode ${code}`}.`);
      emit('bot-state', { running: false, mode: null, crashed, code, signal, launcherManaged: false });
      if (crashed) scheduleAutoRestart(mode);
      else manualStopRequested = false;
    });
    const processState = readJson(statePath(), {});
    emit('bot-state', { running: true, mode, pid: child.pid, startedAt: processState.startedAt, crashed: false, launcherManaged: true });
    return child;
  }

  function scheduleAutoRestart(mode) {
    if (manualStopRequested || !settings().autoRestart || autoRestartTimer) return;
    restartAttempt += 1;
    autoRestartTimer = setTimeout(async () => {
      autoRestartTimer = null;
      if (manualStopRequested || isStarting || ensureProcessState().running) return;
      isStarting = true;
      stopRequested = false;
      emit('bot-state', { running: false, starting: true, mode });
      try {
        const failures = await checkPrerequisites();
        if (manualStopRequested || stopRequested) return;
        if (failures.length) {
          writeLog('error', `Altair auto-restart tidak dapat berjalan; prasyarat tidak tersedia: ${failures.join(', ')}`);
          return;
        }
        writeLog('warn', `Mencoba memulai ulang Altair otomatis (percobaan ${restartAttempt}).`);
        spawnBot(mode);
      } catch (error) {
        writeLog('error', `Altair auto-restart gagal: ${error.message}`);
      } finally {
        isStarting = false;
        if (stopRequested && !botProcess) {
          stopRequested = false;
          emit('bot-state', { running: false, starting: false, mode: null });
        }
      }
    }, Math.min(30000, 3000 * restartAttempt));
  }

  function stopChildTree(pid) {
    if (process.platform === 'win32') {
      return execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
        .then(() => true).catch(() => !isPidAlive(pid));
    }
    try {
      process.kill(-pid, 'SIGKILL');
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  }

  async function waitForProcessExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (isPidAlive(pid) && Date.now() < deadline) await delay(100);
    return !isPidAlive(pid);
  }

  async function waitForChildExit(child, timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return Promise.race([
      new Promise((resolve) => child.once('exit', () => resolve(true))),
      delay(timeoutMs).then(() => child.exitCode !== null || child.signalCode !== null),
    ]);
  }

  function requestBotShutdown(pid, child) {
    const botPidFile = path.join(botRoot, '.bot.pid');
    let botPid = pid;
    try {
      const value = Number.parseInt(fs.readFileSync(botPidFile, 'utf8').trim(), 10);
      if (Number.isInteger(value) && value > 0) botPid = value;
    } catch (error) {
      if (error.code !== 'ENOENT') writeLog('warn', `Could not read Altair PID file: ${error.message}`);
    }
    try {
      fs.writeFileSync(path.join(botRoot, '.bot.stop'), JSON.stringify({ pid: botPid, requestedAt: Date.now() }), 'utf8');
    } catch (error) {
      writeLog('error', `Could not request graceful Altair shutdown: ${error.message}`);
    }
    if (child?.stdin && !child.stdin.destroyed) {
      child.stdin.write('ALTAIR_SHUTDOWN\n', (error) => {
        if (error) writeLog('warn', `Could not send shutdown to Altair stdin: ${error.message}`);
      });
    }
  }

  async function stopBot() {
    manualStopRequested = true;
    if (autoRestartTimer) {
      clearTimeout(autoRestartTimer);
      autoRestartTimer = null;
    }
    if (isStarting) {
      stopRequested = true;
      writeLog('info', 'Altair start dibatalkan atas permintaan Stop.');
      emit('bot-state', { running: false, starting: false, mode: null });
      return { ok: true, running: false };
    }
    const state = ensureProcessState();
    if (!state.running) {
      writeLog('info', 'Altair tidak berjalan.');
      return { ok: true, running: false };
    }
    const child = botProcess;
    const pid = child?.pid || state.pid;
    if (!pid) return { ok: false, running: true };
    writeLog('info', 'Mengirim permintaan shutdown bersih ke Altair.');
    requestBotShutdown(pid, child);
    if (child) {
      let stopped = await waitForChildExit(child, 5000);
      if (!stopped) {
        writeLog('warn', 'Shutdown Altair melewati 5 detik; menghentikan seluruh pohon proses.');
        const killed = await stopChildTree(pid);
        stopped = killed && await waitForChildExit(child, 3000);
      }
      if (!stopped) {
        writeLog('error', 'Altair masih berjalan setelah penghentian pohon proses.');
        emit('bot-state', { running: true, mode: currentMode, pid, launcherManaged: Boolean(child) });
        return { ok: false, running: true };
      }
    } else {
      const savedState = readJson(statePath(), null);
      let stopped = await waitForProcessExit(pid, 5000);
      if (!stopped) {
        if (!await isStoredProcessInstance(savedState)) {
          writeLog('error', 'PID tersimpan tidak dapat diverifikasi; proses lain tidak akan dihentikan.');
          return { ok: false, running: true };
        }
        writeLog('warn', 'Shutdown Altair melewati 5 detik; menghentikan seluruh pohon proses.');
        const killed = await stopChildTree(pid);
        stopped = killed && await waitForProcessExit(pid, 3000);
      }
      if (!stopped) {
        writeLog('error', 'Altair masih berjalan setelah penghentian pohon proses.');
        return { ok: false, running: true };
      }
      const latestState = readJson(statePath(), null);
      if (latestState?.pid === pid) {
        try { fs.unlinkSync(statePath()); } catch {}
      }
    }
    try { fs.unlinkSync(path.join(botRoot, '.bot.stop')); } catch {}
    manualStopRequested = false;
    currentMode = null;
    emit('bot-state', { running: false, mode: null, crashed: false, launcherManaged: false });
    return { ok: true, running: false };
  }

  async function startBot(mode) {
    if (!['start', 'dev'].includes(mode)) return { ok: false, error: 'Invalid mode.' };
    if (isStarting) return { ok: false, error: 'Altair is already starting.' };
    if (autoRestartTimer) {
      clearTimeout(autoRestartTimer);
      autoRestartTimer = null;
    }
    const state = ensureProcessState();
    if (state.running) {
      if (state.mode === mode) return { ok: false, error: 'The bot is already running in this mode.' };
      return { ok: false, error: 'A different mode is already running.' };
    }
    isStarting = true;
    stopRequested = false;
    manualStopRequested = false;
    emit('bot-state', { running: false, starting: true, mode });
    try {
      const existing = await adoptExistingBotProcess();
      if (existing) {
        if (stopRequested) {
          stopRequested = false;
          isStarting = false;
          return await stopBot();
        }
        return { ok: true, running: true, adopted: true };
      }
      const failures = await checkPrerequisites();
      if (stopRequested) return { ok: true, running: false };
      if (failures.length) {
        const message = `Cannot start: missing prerequisites (${failures.join(', ')}).`;
        writeLog('error', message);
        emit('prerequisite-error', { failures });
        return { ok: false, error: message };
      }
      if (!getEnvValue('BOT_LANG', readEnv())) setEnvValue('BOT_LANG', 'id');
      restartAttempt = 0;
      if (stopRequested) return { ok: true, running: false };
      spawnBot(mode);
      writeLog('info', `Menjalankan Altair dengan Node.js ${mode === 'dev' ? 'watch' : 'langsung'} di ${botRoot}`);
      return { ok: true };
    } catch (error) {
      return sendError(error, 'The bot process could not be started.');
    } finally {
      isStarting = false;
      if (stopRequested && !botProcess) {
        stopRequested = false;
        emit('bot-state', { running: false, starting: false, mode: null });
      }
    }
  }

  async function restartBot(requestedMode) {
    const prevState = ensureProcessState();
    const targetMode = ['start', 'dev'].includes(requestedMode)
      ? requestedMode
      : ['start', 'dev'].includes(prevState.mode)
        ? prevState.mode
        : 'start';
    if (prevState.running || isStarting) {
      writeLog('info', `Merestart Altair ke mode ${targetMode}...`);
      const stopped = await stopBot();
      if (!stopped.ok || stopped.running) {
        return { ok: false, error: 'Gagal menghentikan proses Altair sebelum restart.' };
      }
    }
    return startBot(targetMode);
  }

  const PROVIDER_DEFAULT_MODELS = {
    gemini: ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    groq: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    openrouter: ['google/gemini-2.0-flash-exp:free', 'meta-llama/llama-3.3-70b-instruct:free', 'qwen/qwen-2.5-72b-instruct:free'],
    openai: ['gpt-4o-mini', 'gpt-4o'],
  };

  function isModelIncompatibleWithProvider(model, provider) {
    const m = String(model || '').trim().toLowerCase();
    if (!m) return true;
    if (provider === 'groq') return m.startsWith('gemini-') || m.startsWith('gpt-') || m.includes(':free');
    if (provider === 'gemini') return !m.startsWith('gemini-');
    if (provider === 'openai') {
      return m.startsWith('gemini-') || m.startsWith('llama-') || m.startsWith('meta-llama/')
        || m.startsWith('qwen/') || m.startsWith('openai/gpt-oss-');
    }
    return false;
  }

  function getModels(envText = readEnv()) {
    const rawActive = getEnvValue('LLM_MODEL', envText);
    const qc = getEnvValue('LLM_QC_MODEL', envText);
    const cred = getCredentialState(envText);
    const provider = cred.configuredProvider || 'gemini';
    const effectiveProvider = cred.effectiveProvider || provider;
    const providerPresets = PROVIDER_DEFAULT_MODELS[effectiveProvider] || PROVIDER_DEFAULT_MODELS.gemini;
    const active = !rawActive || isModelIncompatibleWithProvider(rawActive, effectiveProvider)
      ? providerPresets[0]
      : rawActive;
    const choices = getEnvValue('LLM_MODEL_CHOICES', envText).split(/[\s,]+/).filter(Boolean);
    const config = readJson(limitPath(), { note: '', models: {} });
    const compatible = (name) => Boolean(name) && !isModelIncompatibleWithProvider(name, effectiveProvider);
    const modelList = [...new Set([
      active,
      ...providerPresets,
      ...(compatible(rawActive) ? [rawActive] : []),
      ...(compatible(qc) ? [qc] : []),
      ...choices.filter(compatible),
      ...Object.keys(config.models || {}).filter(compatible),
    ].filter(Boolean))];
    const events = recentUsage;
    const now = Date.now();
    return {
      active,
      rawActive,
      qc,
      provider,
      detectedProvider: cred.detectedProvider,
      effectiveProvider,
      choices,
      models: modelList.map((model) => {
        const info = config.models && config.models[model] ? config.models[model] : {};
        const usage = aggregateModelUsage(events, model, now, effectiveProvider);
        const liveLimit = usage.rateLimit || null;
        return {
          name: model,
          role: model === active ? 'primary' : model === qc ? 'qc' : 'fallback',
          rpm: info.rpm ?? null,
          tpm: info.tpm ?? (Number.isFinite(liveLimit?.limitTokens) ? liveLimit.limitTokens : null),
          rpd: info.rpd ?? (Number.isFinite(liveLimit?.limitRequests) ? liveLimit.limitRequests : null),
          ...usage,
        };
      }),
      note: config.note || '',
      config,
    };
  }

  function readUsageHistory(force = false) {
    if (!botRoot) {
      recentUsage = [];
      usageHistoryFingerprint = '';
      return;
    }
    const file = path.join(botRoot, 'data', 'usage.jsonl');
    let stats;
    try {
      stats = fs.statSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') writeLog('warn', `Usage history could not be inspected: ${error.message}`);
      recentUsage = [];
      usageHistoryFingerprint = '';
      return;
    }
    const fingerprint = `${stats.size}:${stats.mtimeMs}`;
    if (!force && fingerprint === usageHistoryFingerprint) return;
    try {
      const now = Date.now();
      const currentPacificDay = pacificDateKey(now);
      let malformedLines = 0;
      const loaded = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
        try {
          const event = JSON.parse(line);
          const timestamp = Date.parse(event?.timestamp);
          return event && typeof event === 'object' && typeof event.model === 'string'
            && Number.isFinite(timestamp)
            && (pacificDateKey(timestamp) === currentPacificDay || timestamp >= now - 60_000)
            ? [event]
            : [];
        } catch {
          malformedLines += 1;
          return [];
        }
      });
      recentUsage = loaded;
      usageHistoryFingerprint = fingerprint;
      if (malformedLines) writeLog('warn', `Skipped ${malformedLines} malformed model usage records.`);
    } catch (error) {
      if (error.code !== 'ENOENT') writeLog('warn', `Usage history could not be loaded: ${error.message}`);
    }
  }

  function setBotRoot(selected) {
    botRoot = path.resolve(selected);
    secretCache = null;
    recentUsage = [];
    usageHistoryFingerprint = '';
    const localBotRoot = findContainingBotFolder(getLauncherStartDirs());
    saveSettings({ botPath: botRoot, ...(localBotRoot ? { launcherRoot: localBotRoot } : {}) });
    readUsageHistory(true);
  }

  function currentState() {
    const state = ensureProcessState();
    const lines = fs.existsSync(envPath()) ? readEnv() : '';
    const credentials = getCredentialState(lines);
    const procState = readJson(statePath(), {});
    const elapsed = state.running && procState.startedAt ? Date.now() - Date.parse(procState.startedAt) : 0;
    return {
      language: settings().language,
      botPath: botRoot,
      autoRestart: settings().autoRestart,
      d2dMemberId: typeof settings().d2dMemberId === 'string' ? settings().d2dMemberId : '',
      bot: {
        ...state,
        launcherManaged: Boolean(botProcess),
        starting: isStarting,
        uptimeMs: Number.isFinite(elapsed) ? elapsed : 0,
        startedAt: procState.startedAt || null,
      },
      ...credentials,
      models: getModels(lines),
      reminder: getReminderSettings(),
      logs: logLines.slice(-300),
      d2dNotifications: d2dNotifications.slice(0, 20),
      window: { width: window ? window.getBounds().width : 960, height: window ? window.getBounds().height : 640 },
    };
  }

  function createWindow() {
    const bounds = settings().bounds || defaultSettings.bounds;
    const startupMs = Number(process.hrtime.bigint() - launcherStartedAt) / 1e6;
    writeLog('info', `Launcher startup reached window creation in ${startupMs.toFixed(1)} ms; process RSS ${Math.round(process.memoryUsage().rss / (1024 * 1024))} MB.`);
    window = new BrowserWindow({
      ...(Number.isFinite(bounds.x) ? { x: bounds.x } : {}),
      ...(Number.isFinite(bounds.y) ? { y: bounds.y } : {}),
      width: Math.max(860, bounds.width || 1180),
      height: Math.max(560, bounds.height || 760),
      minWidth: 860,
      minHeight: 560,
      backgroundColor: '#0d1117',
      title: 'Altair Launcher',
      icon: path.join(__dirname, '..', 'assets', 'altair.ico'),
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#0d1117', symbolColor: '#e6edf3', height: 38 },
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    window.loadFile(path.join(__dirname, 'index.html'));
    let boundsTimer;
    const saveBounds = () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => {
        if (window && !window.isDestroyed()) saveSettings({ bounds: window.getBounds() });
      }, 250);
    };
    window.on('resize', saveBounds);
    window.on('move', saveBounds);
    window.on('close', (event) => {
      if (!isQuitting && (ensureProcessState().running || isStarting)) {
        event.preventDefault();
        emit('close-request');
      }
    });
  }

  function syncProviderAndModelInEnv(nextProvider) {
    const normalized = String(nextProvider || '').trim().toLowerCase();
    if (!['gemini', 'groq', 'openrouter', 'openai'].includes(normalized)) return;
    setEnvValue('LLM_PROVIDER', normalized);
    const currentModel = getEnvValue('LLM_MODEL', readEnv());
    if (isModelIncompatibleWithProvider(currentModel, normalized)) {
      const presets = PROVIDER_DEFAULT_MODELS[normalized] || PROVIDER_DEFAULT_MODELS.gemini;
      setEnvValue('LLM_MODEL', presets[0]);
    }
  }

  const D2D_DEFAULT_MEMBERS = [
    ['100000000000000001', 'Alice'],
    ['100000000000000002', 'Bob'],
    ['100000000000000003', 'Charlie'],
    ['100000000000000004', 'Diana'],
    ['100000000000000005', 'Evan'],
  ];

  function getBotTimeZone(envText = readEnv()) {
    return getEnvValue('ALTAIR_TIMEZONE', envText) || 'Asia/Jakarta';
  }

  function getTodayDateKey(timeZone = getBotTimeZone()) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return `${values.year}-${values.month}-${values.day}`;
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function resolveD2DDateKey(rawDate, timeZone = getBotTimeZone()) {
    const cleaned = typeof rawDate === 'string' ? rawDate.trim() : '';
    if (!cleaned) return getTodayDateKey(timeZone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
      throw new Error('Format tanggal D2D harus YYYY-MM-DD.');
    }
    return cleaned;
  }

  function getD2DRecapFilePath(dateKey) {
    if (!botRoot) throw new Error('Folder proyek bot belum dipilih.');
    const safeDate = resolveD2DDateKey(dateKey);
    const exportsDir = path.resolve(botRoot, 'exports', 'd2d');
    return path.resolve(exportsDir, `D2D_Multimedia_${safeDate}.txt`);
  }

  function buildD2DSubmissionKey(item) {
    return `${item.dateKey || ''}:${item.member || ''}:${item.updatedAt || ''}:${item.isUpdate ? 'edit' : 'new'}`;
  }

  function showD2DDesktopNotification(item) {
    if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) return;
    try {
      const actionText = item.isUpdate ? 'memperbarui laporan D2D' : 'mengirim laporan D2D';
      const launcherNames = Array.isArray(item.launcherSubmittedMembers) && item.launcherSubmittedMembers.length > 0
        ? item.launcherSubmittedMembers
        : Array.isArray(item.submittedMembers)
          ? item.submittedMembers.map((entry) => entry.name).filter(Boolean)
          : [item.member];
      const countLabel = Number.isFinite(item.submittedCount) && Number.isFinite(item.totalMembers)
        ? ` (${item.submittedCount}/${item.totalMembers})`
        : '';
      const notif = new Notification({
        title: `D2D Multimedia · ${item.member} ${actionText}`,
        body: `Via D2D Multimedia Launcher${countLabel}\nSudah submit: ${launcherNames.join(', ')}`,
        icon: path.join(__dirname, '..', 'assets', 'altair.ico'),
      });
      notif.on('click', () => {
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore();
          window.focus();
          emit('navigate', { page: 'd2d' });
        }
      });
      notif.show();
    } catch (error) {
      writeLog('warn', `Notifikasi desktop D2D gagal ditampilkan: ${error.message}`);
    }
  }

  function recordD2DSubmission(rawEvent, { showDesktopNotification = true, emitEvent = true } = {}) {
    if (!rawEvent || !rawEvent.member) return false;
    const item = {
      member: String(rawEvent.member).trim(),
      userId: String(rawEvent.userId || '').trim(),
      dateKey: String(rawEvent.dateKey || getTodayDateKey()),
      isUpdate: Boolean(rawEvent.isUpdate),
      source: String(rawEvent.source || 'd2d-launcher'),
      updatedAt: rawEvent.updatedAt || new Date().toISOString(),
      submittedCount: Number.isFinite(rawEvent.submittedCount) ? rawEvent.submittedCount : null,
      totalMembers: Number.isFinite(rawEvent.totalMembers) ? rawEvent.totalMembers : null,
      submittedMembers: Array.isArray(rawEvent.submittedMembers) ? rawEvent.submittedMembers : [],
      launcherSubmittedMembers: Array.isArray(rawEvent.launcherSubmittedMembers) ? rawEvent.launcherSubmittedMembers : [],
      missingMembers: Array.isArray(rawEvent.missingMembers) ? rawEvent.missingMembers : [],
    };
    const key = buildD2DSubmissionKey(item);
    if (seenD2DSubmissionKeys.has(key)) return false;
    seenD2DSubmissionKeys.add(key);

    d2dNotifications = [
      item,
      ...d2dNotifications.filter((existing) => !(existing.dateKey === item.dateKey && existing.member === item.member)),
    ].slice(0, 25);

    if (showDesktopNotification) {
      showD2DDesktopNotification(item);
    }
    if (emitEvent) {
      emit('d2d-submission', {
        ...item,
        notifications: d2dNotifications.slice(0, 20),
      });
    }
    return true;
  }

  function scanD2DLauncherSubmissionsFromDisk({ emitForNew = false } = {}) {
    if (!botRoot) return;
    try {
      const monitor = readD2DMonitorFromDisk('');
      const reports = Array.isArray(monitor?.teamReports) ? monitor.teamReports : [];
      const submittedAll = reports.filter((item) => item.submitted);
      const launcherReports = submittedAll
        .filter((item) => item.source === 'd2d-launcher')
        .sort((a, b) => Date.parse(a.updatedAt || 0) - Date.parse(b.updatedAt || 0));
      const submittedMembers = submittedAll.map((item) => ({
        name: item.name,
        source: item.source || 'discord',
        updatedAt: item.updatedAt || null,
      }));
      const launcherSubmittedMembers = launcherReports.map((item) => item.name);
      const missingMembers = reports.filter((item) => !item.submitted).map((item) => item.name);

      for (const report of launcherReports) {
        const hadEarlierForMember = d2dNotifications.some(
          (entry) => entry.dateKey === monitor.dateKey && entry.member === report.name
        );
        const eventObj = {
          member: report.name,
          userId: report.userId || '',
          dateKey: monitor.dateKey,
          isUpdate: emitForNew && hadEarlierForMember,
          source: 'd2d-launcher',
          updatedAt: report.updatedAt || '',
          submittedCount: submittedAll.length,
          totalMembers: reports.length,
          submittedMembers,
          launcherSubmittedMembers,
          missingMembers,
        };
        const newKey = buildD2DSubmissionKey({ ...eventObj, isUpdate: false });
        const editKey = buildD2DSubmissionKey({ ...eventObj, isUpdate: true });
        if (seenD2DSubmissionKeys.has(newKey) || seenD2DSubmissionKeys.has(editKey)) continue;
        recordD2DSubmission(eventObj, {
          showDesktopNotification: emitForNew,
          emitEvent: emitForNew,
        });
      }
    } catch {
      /* abaikan bila folder/file D2D belum siap */
    }
  }

  function readD2DMonitorFromDisk(dateKey) {
    if (!botRoot) throw new Error('Folder proyek bot belum dipilih.');
    const envText = readEnv();
    const timeZone = getBotTimeZone(envText);
    const targetDate = resolveD2DDateKey(dateKey, timeZone);
    const guildId = getEnvValue('DISCORD_GUILD_ID', envText);
    const dataFile = path.join(botRoot, 'data', 'd2d-reports.json');
    const saved = readJson(dataFile, { records: {} });
    const records = saved && typeof saved.records === 'object' ? saved.records : {};

    // Jika DISCORD_GUILD_ID kosong di .env, coba infer dari prefix key pertama di d2d-reports.json
    const effectiveGuildId = guildId || (Object.keys(records)[0]?.split(':')[0] || '');
    const officialIds = new Set(D2D_DEFAULT_MEMBERS.map(([id]) => id));

    const deriveDiskTasks = (snapshot) => {
      if (Array.isArray(snapshot?.tasks)) return snapshot.tasks;
      const tasks = [];
      for (const group of Array.isArray(snapshot?.done) ? snapshot.done : []) {
        const category = group?.name || 'D2D / Umum';
        for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
          const title = typeof task === 'string' ? task : task?.text;
          if (title) tasks.push({ task_id: '', title, category, status: 'Done', deadline: null, notes: '', is_backlog: false });
        }
      }
      for (const group of Array.isArray(snapshot?.today) ? snapshot.today : []) {
        const category = group?.name || 'D2D / Umum';
        for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
          const title = typeof task === 'string' ? task : task?.text;
          if (title) {
            tasks.push({
              task_id: '',
              title,
              category,
              status: task?.status === 'done' ? 'Done' : 'On Progress',
              deadline: null,
              notes: '',
              is_backlog: false,
            });
          }
        }
      }
      return tasks;
    };

    const buildSnapshot = (userId, name, record) => {
      const snapshot = record?.date === targetDate
        ? record
        : record?.history?.[targetDate] || null;
      if (!snapshot) {
        return {
          userId,
          date: targetDate,
          name,
          tasks: [],
          done: [],
          today: [],
          blockers: '',
          notes: '',
          source: null,
          updatedAt: null,
          submitted: false,
        };
      }
      return {
        userId,
        date: targetDate,
        name: name || snapshot.name || 'Anggota',
        tasks: deriveDiskTasks(snapshot),
        done: Array.isArray(snapshot.done) ? snapshot.done : [],
        today: Array.isArray(snapshot.today) ? snapshot.today : [],
        blockers: typeof snapshot.blockers === 'string' ? snapshot.blockers : '',
        notes: typeof snapshot.notes === 'string' ? snapshot.notes : '',
        source: typeof snapshot.source === 'string' ? snapshot.source : (snapshot.submitted ? 'discord' : null),
        updatedAt: snapshot.updatedAt || null,
        submitted: Boolean(snapshot.submitted),
      };
    };

    const teamReports = D2D_DEFAULT_MEMBERS.map(([userId, name]) =>
      buildSnapshot(userId, name, effectiveGuildId ? records[`${effectiveGuildId}:${userId}`] : null)
    );

    if (effectiveGuildId) {
      for (const [key, record] of Object.entries(records)) {
        if (!key.startsWith(`${effectiveGuildId}:`)) continue;
        const userId = key.slice(effectiveGuildId.length + 1);
        if (officialIds.has(userId)) continue;
        const snap = buildSnapshot(userId, record?.name || userId, record);
        if (snap.submitted) teamReports.push(snap);
      }
    }

    const recapFilePath = getD2DRecapFilePath(targetDate);
    return {
      ok: true,
      dateKey: targetDate,
      today: getTodayDateKey(timeZone),
      timeZone,
      submittedCount: teamReports.filter((item) => item.submitted).length,
      totalMembers: teamReports.length,
      teamReports,
      recapFilePath,
      recapFileExists: fs.existsSync(recapFilePath),
      fromDisk: true,
    };
  }

  async function runOfflineD2DRecapTxt(dateKey) {
    if (!botRoot) throw new Error('Folder proyek bot belum dipilih.');
    const safeDate = resolveD2DDateKey(dateKey);
    const command = process.platform === 'win32' ? 'node.exe' : 'node';
    const script = [
      "import { generateD2DPlaintextRecap } from './src/services/d2dPlaintextRecap.js';",
      "const res = await generateD2DPlaintextRecap({ dateKey: process.env.ALTAIR_RECAP_DATE });",
      "process.stdout.write(`[[D2D_RECAP_JSON]]${JSON.stringify({ ok: true, ...res, recapFilePath: res.filePath, recapFileExists: true })}\\n`);",
    ].join(' ');
    const { stdout } = await execFile(command, ['--input-type=module', '-e', script], {
      cwd: botRoot,
      env: { ...process.env, ALTAIR_RECAP_DATE: safeDate },
      windowsHide: true,
      timeout: 60000,
    });
    const marker = '[[D2D_RECAP_JSON]]';
    const line = stdout.split(/\r?\n/).find((item) => item.includes(marker));
    if (!line) throw new Error('Output rekap D2D tidak diterima dari proses Node.');
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length));
  }

  function registerHandlers() {
    ipcMain.handle('app:initial-state', () => ({ state: currentState(), terminal: getTerminalSettings(), locales: {
      id: require(path.join(__dirname, '..', 'locales', 'id.json')),
      en: require(path.join(__dirname, '..', 'locales', 'en.json')),
    } }));
    ipcMain.handle('terminal:status', async () => {
      try {
        const { listTerminalProfiles } = require('./terminalService.cjs');
        let supported = true;
        let supportError = '';
        try {
          getTerminalService();
        } catch (error) {
          supported = false;
          supportError = error.message || 'Terminal PTY tidak tersedia.';
        }
        const discovered = await listTerminalProfiles(process.env, process.platform);
        return {
          ok: true,
          platform: process.platform,
          supported,
          supportError,
          ...discovered,
          settings: getTerminalSettings(),
          defaultCwd: resolveDefaultTerminalCwd(),
        };
      } catch (error) {
        return { ok: false, error: error.message || 'Status terminal tidak dapat dimuat.' };
      }
    });
    ipcMain.handle('terminal:agy-models', async (_event, force = false) => {
      try {
        const now = Date.now();
        if (!force && agyModelsCache.models.length > 0 && now - agyModelsCache.fetchedAt < 300_000) {
          return { ok: true, available: true, models: agyModelsCache.models, cached: true };
        }
        const { listAntigravityModels } = require('./terminalService.cjs');
        const result = await listAntigravityModels(process.env, process.platform);
        if (result.models.length > 0) {
          agyModelsCache = { fetchedAt: now, models: result.models };
        }
        return {
          ok: true,
          available: Boolean(result.available),
          models: result.models.length > 0 ? result.models : (result.available ? agyModelsCache.models : []),
          error: result.error || '',
        };
      } catch (error) {
        return { ok: false, available: false, models: agyModelsCache.models, error: error.message || 'Daftar model Antigravity gagal dimuat.' };
      }
    });
    ipcMain.handle('terminal:create', (_event, request) => {
      try {
        if (!request || typeof request !== 'object') throw new Error('Permintaan terminal tidak valid.');
        const profile = typeof request.profile === 'string' && request.profile.trim()
          ? request.profile.trim()
          : getTerminalSettings().defaultShell;
        const workingDirectory = request.cwd
          ? validateDirectoryPath(request.cwd)
          : resolveDefaultTerminalCwd();
        const cols = Number.isInteger(request.cols) ? request.cols : 100;
        const rows = Number.isInteger(request.rows) ? request.rows : 30;
        const skipPermissions = typeof request.skipPermissions === 'boolean'
          ? request.skipPermissions
          : getTerminalSettings().agyAutoAllow;
        const model = typeof request.model === 'string'
          ? sanitizeAgyModelId(request.model)
          : getTerminalSettings().agyModel;
        const session = getTerminalService().create({ profile, cwd: workingDirectory, cols, rows, skipPermissions, model });
        return { ok: true, session, settings: getTerminalSettings() };
      } catch (error) {
        return {
          ok: false,
          error: error.message || 'Sesi terminal tidak dapat dibuka.',
          code: error.code || '',
          installCommand: error.installCommand || '',
          docsUrl: error.docsUrl || '',
        };
      }
    });
    ipcMain.handle('terminal:write', (_event, request) => {
      try {
        return getTerminalService().write(request?.terminalId, request?.data);
      } catch (error) {
        return { ok: false, error: error.message || 'Input tidak dapat dikirim ke terminal.' };
      }
    });
    ipcMain.handle('terminal:resize', (_event, request) => {
      try {
        return getTerminalService().resize(request?.terminalId, request?.columns, request?.rows);
      } catch (error) {
        return { ok: false, error: error.message || 'Ukuran terminal tidak dapat diperbarui.' };
      }
    });
    ipcMain.handle('terminal:close', async (_event, terminalId) => {
      try {
        if (terminalService) await terminalService.close(terminalId);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message || 'Sesi terminal tidak dapat ditutup.' };
      }
    });
    ipcMain.handle('terminal:close-all', async () => {
      try {
        if (terminalService) await terminalService.closeAll();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message || 'Semua sesi terminal tidak dapat dihentikan.' };
      }
    });
    ipcMain.handle('terminal:choose-cwd', async () => {
      try {
        const result = await dialog.showOpenDialog(window, {
          defaultPath: resolveDefaultTerminalCwd(),
          properties: ['openDirectory'],
        });
        if (result.canceled || !result.filePaths[0]) return { ok: true, canceled: true };
        const chosen = validateDirectoryPath(result.filePaths[0]);
        const nextTerminal = { ...getTerminalSettings(), defaultCwd: chosen };
        saveSettings({ terminal: nextTerminal });
        return { ok: true, canceled: false, cwd: chosen, settings: nextTerminal };
      } catch (error) {
        return { ok: false, error: error.message || 'Folder kerja terminal tidak dapat dipilih.' };
      }
    });
    ipcMain.handle('terminal:save-settings', (_event, value) => {
      try {
        if (!value || typeof value !== 'object') throw new Error('Pengaturan terminal tidak valid.');
        const current = getTerminalSettings();
        const allowedShells = process.platform === 'win32'
          ? ['powershell', 'cmd', 'git-bash', 'wsl']
          : ['shell', 'bash', 'sh'];
        const defaultShell = allowedShells.includes(value.defaultShell) ? value.defaultShell : current.defaultShell;
        const fontSize = Number(value.fontSize);
        const scrollback = Number(value.scrollback);
        const defaultCwd = value.defaultCwd === ''
          ? ''
          : typeof value.defaultCwd === 'string' && value.defaultCwd.trim()
            ? validateDirectoryPath(value.defaultCwd)
            : current.defaultCwd;
        const agyAutoAllow = typeof value.agyAutoAllow === 'boolean' ? value.agyAutoAllow : current.agyAutoAllow;
        const agyModel = value.agyModel === ''
          ? ''
          : typeof value.agyModel === 'string'
            ? (sanitizeAgyModelId(value.agyModel) || current.agyModel)
            : current.agyModel;
        const terminal = {
          defaultShell,
          fontSize: Number.isInteger(fontSize) ? Math.min(24, Math.max(10, fontSize)) : current.fontSize,
          scrollback: Number.isInteger(scrollback) ? Math.min(20000, Math.max(500, scrollback)) : current.scrollback,
          defaultCwd,
          agyAutoAllow,
          agyModel,
        };
        saveSettings({ terminal });
        return { ok: true, settings: terminal, defaultCwd: resolveDefaultTerminalCwd() };
      } catch (error) {
        return { ok: false, error: error.message || 'Pengaturan terminal gagal disimpan.' };
      }
    });
    ipcMain.handle('terminal:clipboard-read', () => clipboard.readText());
    ipcMain.handle('terminal:clipboard-write', (_event, value) => {
      if (typeof value !== 'string' || value.length > 1000000) throw new Error('Teks clipboard tidak valid.');
      clipboard.writeText(value);
      return { ok: true };
    });
    ipcMain.handle('terminal:open-external', async (_event, value) => {
      try {
        const url = new URL(value);
        if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Hanya tautan HTTP dan HTTPS yang dapat dibuka.');
        await shell.openExternal(url.href);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message || 'Tautan tidak dapat dibuka.' };
      }
    });
    ipcMain.handle('bot:start', (_event, mode) => startBot(mode));
    ipcMain.handle('bot:stop', () => stopBot());
    ipcMain.handle('bot:restart', (_event, mode) => restartBot(mode));
    ipcMain.handle('announcement:generate', (_event, input) => {
      if (!input || typeof input.text !== 'string' || !input.text.trim() || input.text.trim().length > 1200) {
        return { ok: false, error: 'Isi pengumuman harus berisi 1–1200 karakter.' };
      }
      if (typeof input.channelId !== 'string' || !input.channelId) {
        return { ok: false, error: 'Pilih server dan channel #general terlebih dahulu.' };
      }
      return requestBot('announcement:generate', { input: input.text.trim(), channelId: input.channelId });
    });
    ipcMain.handle('announcement:send', (_event, request) => {
      if (!request || typeof request.content !== 'string' || !request.content.trim() || request.content.trim().length > 2000) {
        return { ok: false, error: 'Draf harus berisi 1–2000 karakter.' };
      }
      if (typeof request.guildId !== 'string' || typeof request.channelId !== 'string' || !request.channelId) {
        return { ok: false, error: 'Pilih server dan channel #general terlebih dahulu.' };
      }
      return requestBot('announcement:send', {
        content: request.content.trim(),
        guildId: request.guildId,
        channelId: request.channelId,
      });
    });
    ipcMain.handle('announcement:targets', () => requestBot('announcement:targets', {}));
    ipcMain.handle('d2d:select-member', (_event, memberId) => {
      if (typeof memberId !== 'string' || !/^\d{17,20}$/.test(memberId)) {
        return { ok: false, error: 'Pilih anggota D2D yang valid.' };
      }
      const saved = saveSettings({ d2dMemberId: memberId });
      emit('state', currentState());
      return { ok: true, memberId: saved.d2dMemberId };
    });
    ipcMain.handle('d2d:members', () => requestBot('d2d:members', {}));
    ipcMain.handle('d2d:get', (_event, date) => {
      if (!['today', 'yesterday'].includes(date)) return { ok: false, error: 'Pilih tanggal D2D yang valid.' };
      const memberId = settings().d2dMemberId;
      if (typeof memberId !== 'string' || !/^\d{17,20}$/.test(memberId)) {
        return { ok: false, error: 'Pilih profil anggota D2D terlebih dahulu.' };
      }
      return requestBot('d2d:get', { memberId, date });
    });
    ipcMain.handle('d2d:action', (_event, request) => {
      if (!request || typeof request !== 'object' || !['today', 'yesterday'].includes(request.date)) {
        return { ok: false, error: 'Permintaan D2D tidak valid.' };
      }
      const memberId = settings().d2dMemberId;
      if (typeof memberId !== 'string' || !/^\d{17,20}$/.test(memberId)) {
        return { ok: false, error: 'Pilih profil anggota D2D terlebih dahulu.' };
      }
      const allowedCommands = ['add', 'mark', 'remove', 'submit', 'add-task', 'update-task', 'remove-task'];
      if (!allowedCommands.includes(request.action)) return { ok: false, error: 'Pilih aksi D2D yang valid.' };
      const payload = { memberId, date: request.date, command: `d2d:${request.action}` };
      if (request.action === 'add') {
        payload.category = request.category;
        payload.mainTask = request.mainTask;
        payload.tasks = request.tasks;
      } else if (request.action === 'mark' || request.action === 'remove') {
        payload.groupIndex = request.groupIndex;
        payload.taskIndex = request.taskIndex;
        if (request.action === 'remove') payload.category = request.category;
      } else if (request.action === 'add-task') {
        payload.task = request.task;
      } else if (request.action === 'update-task') {
        payload.taskId = request.taskId;
        payload.patch = request.patch;
      } else if (request.action === 'remove-task') {
        payload.taskId = request.taskId;
      }
      return requestBot(payload.command, payload);
    });
    ipcMain.handle('d2d:monitor', async (_event, rawDateKey) => {
      try {
        const dateKey = resolveD2DDateKey(rawDateKey);
        const botState = ensureProcessState();
        if (botState.running && Boolean(botProcess)) {
          const live = await requestBot('d2d:monitor', { dateKey }, 30000);
          if (live?.ok) return live;
        }
        return readD2DMonitorFromDisk(dateKey);
      } catch (error) {
        return { ok: false, error: error.message || 'Status D2D tidak dapat dimuat.' };
      }
    });
    ipcMain.handle('d2d:set-attendance', async (_event, payload) => {
      try {
        const dateKey = resolveD2DDateKey(payload?.dateKey);
        const memberId = String(payload?.memberId || '').trim();
        const status = String(payload?.status || 'Masuk').trim();
        const botState = ensureProcessState();
        if (botState.running && Boolean(botProcess)) {
          return await requestBot('d2d:set-attendance', { memberId, status, dateKey }, 15000);
        }
        // Offline fallback: tulis langsung ke data/d2d-attendance.json agar sinkron dengan PC Server & Bot
        const attPath = path.join(botRoot, 'data', 'd2d-attendance.json');
        let parsed = { version: 1, dates: {} };
        if (fs.existsSync(attPath)) {
          try { parsed = JSON.parse(fs.readFileSync(attPath, 'utf8')) || parsed; } catch {}
        }
        parsed.dates = parsed.dates || {};
        parsed.dates[dateKey] = parsed.dates[dateKey] || {};
        const memberName = String(payload?.memberName || '').trim();
        if (memberName) {
          if (status === 'Masuk') delete parsed.dates[dateKey][memberName];
          else parsed.dates[dateKey][memberName] = { status, discordId: memberId, updatedAt: new Date().toISOString() };
          fs.mkdirSync(path.dirname(attPath), { recursive: true });
          fs.writeFileSync(attPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
        }
        return { ok: true, dateKey, memberId, status };
      } catch (error) {
        return { ok: false, error: error.message || 'Status kehadiran tidak dapat diperbarui.' };
      }
    });
    ipcMain.handle('d2d:recap-txt', async (_event, rawDateKey) => {
      try {
        const dateKey = resolveD2DDateKey(rawDateKey);
        const botState = ensureProcessState();
        if (botState.running && Boolean(botProcess)) {
          return await requestBot('d2d:recap-txt', { dateKey }, 60000);
        }
        return await runOfflineD2DRecapTxt(dateKey);
      } catch (error) {
        writeLog('error', `Gagal membuat rekap D2D .txt: ${error.message}`);
        return { ok: false, error: error.message || 'Gagal membuat rekap D2D ke Notepad (.txt).' };
      }
    });
    ipcMain.handle('d2d:recap-now', async (_event, rawDateKey) => {
      try {
        const dateKey = resolveD2DDateKey(rawDateKey);
        const botState = ensureProcessState();
        if (!botState.running || !botProcess) {
          return {
            ok: false,
            error: 'Jalankan bot melalui Altair Launcher terlebih dahulu untuk mengirim rekap langsung ke DM Discord.',
          };
        }
        return await requestBot('d2d:recap-now', { dateKey, resend: true }, 90000);
      } catch (error) {
        writeLog('error', `Gagal mengirim rekap D2D langsung: ${error.message}`);
        return { ok: false, error: error.message || 'Gagal mengirim rekap D2D langsung.' };
      }
    });
    ipcMain.handle('d2d:open-notepad', async (_event, rawDateKey) => {
      try {
        const dateKey = resolveD2DDateKey(rawDateKey);
        const absPath = getD2DRecapFilePath(dateKey);
        if (!fs.existsSync(absPath)) {
          return {
            ok: false,
            error: `File rekap untuk ${dateKey} belum dibuat. Klik "Rekap D2D ke Notepad (.txt)" terlebih dahulu.`,
          };
        }
        if (process.platform === 'win32') {
          const child = spawn('notepad.exe', [absPath], {
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        } else {
          await shell.openPath(absPath);
        }
        return { ok: true, filePath: absPath };
      } catch (error) {
        return { ok: false, error: error.message || 'File rekap tidak dapat dibuka di Notepad.' };
      }
    });
    ipcMain.handle('app:close-choice', async (_event, choice) => {
      if (!['cancel', 'stop'].includes(choice)) return { ok: false, closed: false };
      if (choice === 'cancel') return { ok: true, closed: false };
      if (choice === 'stop') {
        const result = await stopBot();
        if (!result.ok || result.running) return { ok: false, closed: false };
      }
      if (terminalService) await terminalService.closeAll();
      isQuitting = true;
      app.quit();
      return { ok: true, closed: true };
    });
    ipcMain.handle('settings:language', (_event, language) => {
      if (!['id', 'en'].includes(language)) throw new Error('Unsupported language.');
      saveSettings({ language });
      if (fs.existsSync(envPath()) && !getEnvValue('BOT_LANG', readEnv())) {
        setEnvValue('BOT_LANG', language);
      }
      emit('language', { language, restartRequired: false });
      return { ok: true };
    });
    ipcMain.handle('settings:select-folder', async () => {
      if (ensureProcessState().running || isStarting) return { ok: false, error: 'Stop Altair before changing its project folder.' };
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      const selected = result.filePaths[0];
      if (!fs.existsSync(path.join(selected, 'Altair.cmd')) || !fs.existsSync(path.join(selected, 'package.json'))) {
        return { ok: false, error: 'This folder does not look like the Altair bot project.' };
      }
      setBotRoot(selected);
      emit('state', currentState());
      return { ok: true, botPath: botRoot };
    });
    ipcMain.handle('settings:auto-restart', (_event, enabled) => {
      saveSettings({ autoRestart: Boolean(enabled) });
      return { ok: true };
    });
    ipcMain.handle('env:reveal-api-key', () => getPrimaryApiKey().value);
    ipcMain.handle('env:reveal-discord-token', () => getEnvValue('DISCORD_TOKEN', readEnv()));
    ipcMain.handle('env:copy-api-key', () => {
      const key = getPrimaryApiKey().value;
      if (!key) return { ok: false };
      clipboard.writeText(key);
      return { ok: true };
    });
    ipcMain.handle('env:copy-discord-token', () => {
      const token = getEnvValue('DISCORD_TOKEN', readEnv());
      if (!token) return { ok: false };
      clipboard.writeText(token);
      return { ok: true };
    });
    ipcMain.handle('env:save-api-key', (_event, value) => {
      const safe = String(value || '').trim();
      if (!safe || /[\r\n]/.test(safe)) return { ok: false, error: 'Enter a valid API key.' };
      const enteredKeys = [...new Set(safe.split(',').map((item) => item.trim()).filter(Boolean))];
      if (!enteredKeys.length) return { ok: false, error: 'Enter a valid API key.' };
      const { keys } = getPrimaryApiKey();
      const nextKeys = enteredKeys.length > 1
        ? enteredKeys
        : keys.length
          ? [enteredKeys[0], ...keys.slice(1).filter((key) => key !== enteredKeys[0])]
          : [enteredKeys[0]];
      setEnvValue('LLM_API_KEY', nextKeys.join(','));
      const detected = detectKeyProvider(nextKeys[0]);
      if (detected) syncProviderAndModelInEnv(detected);
      const envText = readEnv();
      emit('api-key', { masked: maskKey(nextKeys[0]) });
      emit('env-settings', getCredentialState(envText));
      emit('models', getModels(envText));
      return { ok: true, masked: maskKey(nextKeys[0]), provider: detected || getCredentialState(envText).effectiveProvider };
    });
    ipcMain.handle('env:select-api-key', (_event, index) => {
      const { keys } = getPrimaryApiKey();
      if (!Number.isInteger(index) || index < 0 || index >= keys.length) {
        return { ok: false, error: 'API key yang dipilih tidak tersedia.' };
      }
      const selectedKeys = [keys[index], ...keys.filter((_key, keyIndex) => keyIndex !== index)];
      setEnvValue('LLM_API_KEY', selectedKeys.join(','));
      const detected = detectKeyProvider(selectedKeys[0]);
      if (detected) syncProviderAndModelInEnv(detected);
      const envText = readEnv();
      emit('env-settings', getCredentialState(envText));
      emit('models', getModels(envText));
      return { ok: true, apiKey: maskKey(selectedKeys[0]) };
    });
    ipcMain.handle('env:set-provider', (_event, provider) => {
      const normalized = String(provider || '').trim().toLowerCase();
      if (!['gemini', 'groq', 'openrouter', 'openai'].includes(normalized)) {
        return { ok: false, error: 'Provider AI tidak didukung.' };
      }
      syncProviderAndModelInEnv(normalized);
      const envText = readEnv();
      const credentials = getCredentialState(envText);
      const models = getModels(envText);
      emit('env-settings', credentials);
      emit('models', models);
      return { ok: true, provider: normalized, credentials, models };
    });
    ipcMain.handle('env:test-api-key', async () => {
      const envText = readEnv();
      const key = getPrimaryApiKey(envText).value;
      const cred = getCredentialState(envText);
      const provider = cred.effectiveProvider || 'gemini';
      const activeModel = getModels(envText).active;
      if (!key) return { ok: false, error: 'Belum ada API key yang dikonfigurasi.' };
      try {
        let endpoint = 'https://generativelanguage.googleapis.com/v1beta/models';
        let headers = { 'x-goog-api-key': key };
        if (provider === 'groq') {
          endpoint = 'https://api.groq.com/openai/v1/models';
          headers = { Authorization: `Bearer ${key}` };
        } else if (provider === 'openrouter') {
          endpoint = 'https://openrouter.ai/api/v1/models';
          headers = { Authorization: `Bearer ${key}` };
        } else if (provider === 'openai') {
          const base = (getEnvValue('LLM_BASE_URL', envText) || 'https://api.openai.com/v1').replace(/\/+$/, '');
          endpoint = `${base}/models`;
          headers = { Authorization: `Bearer ${key}` };
        }
        const response = await fetch(endpoint, { headers });
        if (!response.ok) {
          const body = await response.text();
          writeLog('error', `API key test (${provider}) failed (${response.status}): ${redact(body.slice(0, 400))}`);
          return { ok: false, status: response.status, provider };
        }
        const payload = await response.json().catch(() => null);
        const liveIds = Array.isArray(payload?.data)
          ? payload.data.map((item) => String(item?.id || '').trim()).filter(Boolean)
          : Array.isArray(payload?.models)
            ? payload.models.map((item) => String(item?.name || '').replace(/^models\//, '').trim()).filter(Boolean)
            : [];
        const activeModelAvailable = liveIds.length === 0 || !activeModel ? null : liveIds.includes(activeModel);
        if (activeModelAvailable === false) {
          writeLog('warn', `API key (${provider}) valid, tetapi model aktif "${activeModel}" tidak ditemukan pada akun ini (${liveIds.length} model tersedia).`);
        }
        return { ok: true, provider, activeModel, activeModelAvailable, modelCount: liveIds.length };
      } catch (error) {
        writeLog('error', `API key test (${provider}) request failed: ${error.message}`);
        return { ok: false, error: 'Network request failed.', provider };
      }
    });
    ipcMain.handle('external:open-google-ai-studio', async () => {
      const provider = getCredentialState().effectiveProvider || 'gemini';
      const urls = {
        groq: 'https://console.groq.com/keys',
        openrouter: 'https://openrouter.ai/keys',
        openai: 'https://platform.openai.com/api-keys',
        gemini: 'https://aistudio.google.com/apikey',
      };
      await shell.openExternal(urls[provider] || urls.gemini);
      return { ok: true };
    });
    ipcMain.handle('env:set-model', (_event, model) => {
      if (!/^[\w./:-]{1,120}$/.test(String(model))) return { ok: false, error: 'Invalid model name.' };
      setEnvValue('LLM_MODEL', model);
      emit('models', getModels());
      return { ok: true };
    });
    ipcMain.handle('models:save-limits', (_event, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || !value.models || typeof value.models !== 'object' || Array.isArray(value.models)) {
        return { ok: false, error: 'Konfigurasi batas model tidak valid.' };
      }
      const models = Object.create(null);
      for (const [name, limits] of Object.entries(value.models)) {
        if (!/^[A-Za-z0-9][\w./:-]{0,119}$/.test(name) || !limits || typeof limits !== 'object' || Array.isArray(limits)) {
          return { ok: false, error: 'Nama model atau batas kuota tidak valid.' };
        }
        const normalized = {};
        for (const dimension of ['rpm', 'tpm', 'rpd']) {
          const limit = limits[dimension] ?? null;
          if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
            return { ok: false, error: 'RPM, TPM, dan RPD harus berupa bilangan bulat positif atau kosong.' };
          }
          normalized[dimension] = limit;
        }
        models[name] = normalized;
      }
      const note = typeof value.note === 'string' ? value.note.slice(0, 500) : '';
      writeJson(limitPath(), { note, models });
      emit('models', getModels());
      return { ok: true };
    });
    ipcMain.handle('external:open-google-rate-limits', async () => {
      const provider = getCredentialState().effectiveProvider || 'gemini';
      const urls = {
        groq: 'https://console.groq.com/dashboard/limits',
        openrouter: 'https://openrouter.ai/settings/credits',
        openai: 'https://platform.openai.com/settings/organization/limits',
        gemini: 'https://aistudio.google.com/rate-limit?timeRange=last-28-days',
      };
      await shell.openExternal(urls[provider] || urls.gemini);
      return { ok: true };
    });
    ipcMain.handle('reminders:save', async (_event, value) => {
      try {
        if (!botRoot) throw new Error('Pilih folder proyek bot terlebih dahulu.');
        const reminder = validateReminderSettings(value);
        writeJson(reminderPath(), reminder);
        const botState = ensureProcessState();
        const applied = botState.running && Boolean(botProcess)
          ? await requestBot('reminders:reload', {}, 15000)
          : null;
        const result = {
          ok: true,
          reminder,
          applied: applied?.ok === true,
          restartRequired: botState.running && applied?.ok !== true,
          ...(applied && !applied.ok ? { warning: applied.error } : {}),
        };
        emit('reminders', result);
        return result;
      } catch (error) {
        return { ok: false, error: error.message || 'Pengaturan pengingat tidak dapat disimpan.' };
      }
    });
    ipcMain.handle('settings:save', (_event, value) => ({ ok: true, settings: saveSettings(value) }));
    ipcMain.handle('logs:save', async (_event, text) => {
      const result = await dialog.showSaveDialog(window, { defaultPath: 'altair-launcher.log' });
      if (result.canceled || !result.filePath) return { canceled: true };
      fs.writeFileSync(result.filePath, redact(text), 'utf8');
      return { ok: true };
    });
    ipcMain.handle('logs:copy', (_event, text) => {
      clipboard.writeText(redact(text));
      return { ok: true };
    });
    ipcMain.handle('logs:clear', () => { logLines = []; emit('logs-cleared'); return { ok: true }; });
    ipcMain.handle('settings:open-folder', () => botRoot ? shell.openPath(botRoot) : { ok: false });
  }

  function maskKey(key) {
    if (!key) return '';
    if (key.length <= 8) return `${key.slice(0, 2)}••••`;
    return `${key.slice(0, 4)}••••••••${key.slice(-4)}`;
  }

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.altair.launcher');
    const resolved = findBotFolder();
    botRoot = resolved.botRoot;
    const savedSettings = settings();
    if (
      (botRoot && botRoot !== savedSettings.botPath) ||
      (resolved.launcherRoot && resolved.launcherRoot !== savedSettings.launcherRoot)
    ) {
      saveSettings({
        ...(botRoot ? { botPath: botRoot } : {}),
        ...(resolved.launcherRoot ? { launcherRoot: resolved.launcherRoot } : {}),
      });
    }
    const savedProcess = readJson(statePath(), null);
    if (savedProcess && await isStoredProcessInstance(savedProcess)) {
      if (savedProcess.botPath && fs.existsSync(savedProcess.botPath)) {
        botRoot = path.resolve(savedProcess.botPath);
        saveSettings({ botPath: botRoot });
      }
    } else if (savedProcess) {
      try { fs.unlinkSync(statePath()); } catch {}
      writeLog('warn', 'Removed a stale bot process record.');
    }
    if (!ensureProcessState().running) await adoptExistingBotProcess();
    if (app.isPackaged && !fs.existsSync(limitPath())) {
      fs.copyFileSync(defaultLimitPath(), limitPath());
    }
    readUsageHistory();
    scanD2DLauncherSubmissionsFromDisk({ emitForNew: false });
    registerHandlers();
    createWindow();
    setInterval(() => {
      scanD2DLauncherSubmissionsFromDisk({ emitForNew: true });
    }, 5000).unref();
    setInterval(() => {
      if (!botProcess) readUsageHistory();
      const envText = readEnv();
      emit('models', getModels(envText));
      emit('env-settings', getCredentialState(envText));
    }, 30000).unref();
  }).catch((error) => {
    dialog.showErrorBox('Altair Launcher', `The launcher could not start: ${error.message}`);
    app.quit();
  });

  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    if (isPreparingToQuit) return;
    if (autoRestartTimer) {
      clearTimeout(autoRestartTimer);
      autoRestartTimer = null;
    }
    manualStopRequested = true;
    isPreparingToQuit = true;
    const finishQuit = async () => {
      if (ensureProcessState().running || isStarting) {
        const result = await stopBot();
        if (!result.ok || result.running) {
          throw new Error('Altair masih berjalan dan belum dapat dihentikan. Periksa log sebelum menutup launcher.');
        }
      }
      if (terminalService) await terminalService.closeAll();
      isQuitting = true;
      app.quit();
    };
    finishQuit().catch((error) => {
      isPreparingToQuit = false;
      writeLog('error', `Gagal menutup Altair dengan bersih: ${error.message}`);
      dialog.showErrorBox('Altair Launcher', error.message);
    });
  });
}
