// Mengelola sesi pseudo-terminal (PTY) untuk shell sistem dan Google Antigravity CLI (agy).
// Target utama Windows 10 (1809+) / 11 lewat ConPTY dengan guard process.platform untuk OS lain.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const ANTIGRAVITY_PROFILE = {
  id: 'antigravity',
  label: 'Antigravity CLI (agy)',
  command: 'agy',
  installCommandWin: 'winget install Google.AntigravityCLI',
  docsUrl: 'https://antigravity.google/docs/cli/reference',
};

const WINDOWS_SHELL_PROFILES = [
  { id: 'powershell', label: 'PowerShell', command: 'powershell.exe' },
  { id: 'cmd', label: 'CMD', command: 'cmd.exe' },
  { id: 'git-bash', label: 'Git Bash', command: 'bash.exe' },
  { id: 'wsl', label: 'WSL', command: 'wsl.exe' },
];

const POSIX_SHELL_PROFILES = [
  { id: 'shell', label: 'Default Shell', command: '' },
  { id: 'bash', label: 'Bash', command: 'bash' },
  { id: 'sh', label: 'sh', command: 'sh' },
];

function getShellDefinitions(environment = process.env, platform = process.platform) {
  if (platform === 'win32') return WINDOWS_SHELL_PROFILES;
  const userShell = typeof environment.SHELL === 'string' && environment.SHELL.trim()
    ? environment.SHELL.trim()
    : 'sh';
  return POSIX_SHELL_PROFILES.map((profile) => (
    profile.id === 'shell'
      ? { ...profile, label: path.basename(userShell) || 'Shell', command: userShell }
      : profile
  ));
}

function executableCandidates(command, environment = process.env, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const trimmed = command.trim();
  const candidates = [];

  if (path.isAbsolute(trimmed)) {
    candidates.push(trimmed);
  } else {
    const pathDelimiter = platform === 'win32' ? ';' : ':';
    const pathValue = environment.PATH || environment.Path || '';
    const directories = pathValue.split(pathDelimiter).filter(Boolean);
    const extensions = platform === 'win32'
      ? (environment.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];
    for (const directory of directories) {
      candidates.push(path.join(directory, trimmed));
      if (platform === 'win32' && !path.extname(trimmed)) {
        for (const extension of extensions) {
          candidates.push(path.join(directory, `${trimmed}${extension.toLowerCase()}`));
        }
      }
    }
  }

  if (platform === 'win32') {
    const localAppData = environment.LOCALAPPDATA || '';
    const userProfile = environment.USERPROFILE || '';
    const systemRoot = environment.SystemRoot || 'C:\\Windows';
    const programFiles = [environment.ProgramFiles, environment['ProgramFiles(x86)']].filter(Boolean);
    const lower = trimmed.toLowerCase();

    if (lower === 'agy' || lower === 'agy.exe') {
      if (localAppData) {
        candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
        candidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
        candidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'agy.cmd'));
        candidates.push(path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'));
        candidates.push(path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd'));
      }
      if (userProfile) {
        candidates.push(path.join(userProfile, '.antigravity', 'bin', 'agy.exe'));
      }
    }
    if (lower === 'bash' || lower === 'bash.exe') {
      for (const directory of programFiles) {
        candidates.push(path.join(directory, 'Git', 'bin', 'bash.exe'));
      }
    }
    if (lower === 'powershell' || lower === 'powershell.exe') {
      candidates.push(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    }
    if (lower === 'wsl' || lower === 'wsl.exe') {
      candidates.push(path.join(systemRoot, 'System32', 'wsl.exe'));
    }
    if (lower === 'cmd' || lower === 'cmd.exe') {
      candidates.push(path.join(systemRoot, 'System32', 'cmd.exe'));
    }
  } else {
    const home = environment.HOME || os.homedir();
    const lower = trimmed.toLowerCase();
    if (lower === 'agy') {
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'agy'));
        candidates.push(path.join(home, '.antigravity', 'bin', 'agy'));
      }
      candidates.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy');
    }
  }

  return [...new Set(candidates)];
}

function findExecutable(command, environment = process.env, platform = process.platform) {
  for (const candidate of executableCandidates(command, environment, platform)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES') throw error;
    }
  }
  return null;
}

function findAntigravityExecutable(environment = process.env, platform = process.platform) {
  return findExecutable(ANTIGRAVITY_PROFILE.command, environment, platform);
}

function buildTerminalEnvironment(environment = process.env, platform = process.platform, extraBinDirs = []) {
  const result = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined || value === null) continue;
    if (/(?:TOKEN|API[_-]?KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(name)) continue;
    result[name] = String(value);
  }
  result.TERM = 'xterm-256color';
  result.COLORTERM = 'truecolor';

  const validDirs = extraBinDirs.filter((dir) => typeof dir === 'string' && dir.trim());
  if (validDirs.length) {
    const delimiter = platform === 'win32' ? ';' : ':';
    const pathKey = Object.keys(result).find((key) => key.toLowerCase() === 'path') || 'PATH';
    const currentEntries = (result[pathKey] || '').split(delimiter).filter(Boolean);
    const normalizedSet = new Set(currentEntries.map((entry) => (
      platform === 'win32' ? entry.replace(/[\\/]+$/, '').toLowerCase() : entry.replace(/\/+$/, '')
    )));
    const missing = validDirs.filter((dir) => {
      const key = platform === 'win32' ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '');
      if (normalizedSet.has(key)) return false;
      normalizedSet.add(key);
      return true;
    });
    if (missing.length) {
      result[pathKey] = [...currentEntries, ...missing].join(delimiter);
    }
  }

  return result;
}

function getShellProfile(id, environment = process.env, platform = process.platform) {
  const definitions = getShellDefinitions(environment, platform);
  const profile = definitions.find((item) => item.id === id);
  if (!profile) throw new Error('Profil terminal tidak dikenali untuk sistem operasi ini.');

  const executable = findExecutable(profile.command, environment, platform);
  if (!executable) {
    const help = platform === 'win32'
      ? {
        'git-bash': 'Pasang Git for Windows untuk menggunakan Git Bash.',
        wsl: 'Aktifkan WSL dari fitur Windows dan pasang distribusi Linux.',
        powershell: 'PowerShell tidak ditemukan. Periksa instalasi Windows.',
        cmd: 'cmd.exe tidak ditemukan. Periksa instalasi Windows.',
      }[id] || ''
      : 'Periksa ketersediaan shell di PATH sistem.';
    throw new Error(`${profile.label} tidak ditemukan. ${help}`.trim());
  }

  const args = platform === 'win32'
    ? (id === 'cmd' ? ['/d', '/q']
      : id === 'powershell' ? ['-NoLogo']
        : id === 'git-bash' ? ['--login', '-i']
          : [])
    : [];

  return { id, label: profile.label, executable, args, isAntigravity: false };
}

const ANTIGRAVITY_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

function normalizeAntigravityModel(model) {
  if (model === undefined || model === null) return '';
  const trimmed = String(model).trim();
  if (!trimmed) return '';
  if (!ANTIGRAVITY_MODEL_ID_RE.test(trimmed)) {
    throw new Error('Nama model Antigravity tidak valid.');
  }
  return trimmed;
}

function parseAntigravityModelsOutput(stdout) {
  const cleaned = String(stdout ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const seen = new Set();
  const models = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
    const id = String(parts[0] ?? '').trim();
    if (!ANTIGRAVITY_MODEL_ID_RE.test(id) || seen.has(id)) continue;
    const label = String(parts.slice(1).join(' ').trim() || id).slice(0, 140);
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

function getAntigravityProfile(
  environment = process.env,
  platform = process.platform,
  { skipPermissions = true, model = '' } = {},
) {
  const executable = findAntigravityExecutable(environment, platform);
  if (!executable) {
    const error = new Error(
      'Google Antigravity CLI (agy) belum ditemukan di sistem ini. Pasang Antigravity CLI lalu klik Muat Ulang.'
    );
    error.code = 'antigravity-not-installed';
    error.installCommand = platform === 'win32' ? ANTIGRAVITY_PROFILE.installCommandWin : '';
    error.docsUrl = ANTIGRAVITY_PROFILE.docsUrl;
    throw error;
  }

  const normalizedModel = normalizeAntigravityModel(model);
  const agyArgs = [];
  if (skipPermissions) agyArgs.push('--dangerously-skip-permissions');
  if (normalizedModel) agyArgs.push('--model', normalizedModel);

  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
    const cmdExe = findExecutable('cmd.exe', environment, platform) || environment.ComSpec || 'cmd.exe';
    const argString = agyArgs.length ? ` ${agyArgs.join(' ')}` : '';
    return {
      id: ANTIGRAVITY_PROFILE.id,
      label: ANTIGRAVITY_PROFILE.label,
      executable: cmdExe,
      args: ['/d', '/s', '/c', `"${executable}"${argString}`],
      binaryPath: executable,
      isAntigravity: true,
      skipPermissions: Boolean(skipPermissions),
      model: normalizedModel,
    };
  }

  return {
    id: ANTIGRAVITY_PROFILE.id,
    label: ANTIGRAVITY_PROFILE.label,
    executable,
    args: agyArgs,
    binaryPath: executable,
    isAntigravity: true,
    skipPermissions: Boolean(skipPermissions),
    model: normalizedModel,
  };
}

function getTerminalProfile(id, environment = process.env, platform = process.platform, options = {}) {
  if (id === ANTIGRAVITY_PROFILE.id) {
    return getAntigravityProfile(environment, platform, options);
  }
  return getShellProfile(id, environment, platform);
}

function getExecutableVersion(executable, environment = process.env, platform = process.platform, processSpawn = spawn) {
  const isWindowsScript = platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable);
  const command = isWindowsScript ? (environment.ComSpec || 'cmd.exe') : executable;
  const args = isWindowsScript ? ['/d', '/s', '/c', `"${executable}" --version`] : ['--version'];
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (version) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(version);
    };
    let child;
    try {
      child = processSpawn(command, args, {
        windowsHide: true,
        env: buildTerminalEnvironment(environment, platform),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(null);
      return;
    }
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.setEncoding('utf8');
      stream.on('data', (data) => {
        if (output.length < 4096) output += data;
      });
    }
    const timeout = setTimeout(() => {
      if (platform === 'win32' && Number.isInteger(child.pid)) {
        try {
          const killer = processSpawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.once('error', () => {});
        } catch {}
      }
      try { child.kill(); } catch {}
      finish(null);
    }, 3000);
    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const cleanLine = output
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .trim()
        .split(/\r?\n/, 1)[0];
      finish(cleanLine ? cleanLine.slice(0, 100) : null);
    });
  });
}

async function detectAntigravityStatus(environment = process.env, platform = process.platform, processSpawn = spawn) {
  const executable = findAntigravityExecutable(environment, platform);
  const version = executable ? await getExecutableVersion(executable, environment, platform, processSpawn) : null;
  return {
    id: ANTIGRAVITY_PROFILE.id,
    label: ANTIGRAVITY_PROFILE.label,
    available: Boolean(executable),
    path: executable || '',
    version,
    installCommand: platform === 'win32' ? ANTIGRAVITY_PROFILE.installCommandWin : '',
    docsUrl: ANTIGRAVITY_PROFILE.docsUrl,
  };
}

function listAntigravityModels(
  environment = process.env,
  platform = process.platform,
  processSpawn = spawn,
  { executable = null, timeoutMs = 10000 } = {},
) {
  const binary = executable || findAntigravityExecutable(environment, platform);
  if (!binary) {
    return Promise.resolve({ available: false, models: [], error: '' });
  }
  const isWindowsScript = platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary);
  const command = isWindowsScript ? (environment.ComSpec || 'cmd.exe') : binary;
  const args = isWindowsScript ? ['/d', '/s', '/c', `"${binary}" models`] : ['models'];
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(payload);
    };
    let child;
    try {
      child = processSpawn(command, args, {
        windowsHide: true,
        env: buildTerminalEnvironment(environment, platform),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ available: true, models: [], error: error.message || 'Gagal menjalankan agy models.' });
      return;
    }
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data) => {
        if (stdout.length < 65536) stdout += data;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (data) => {
        if (stderr.length < 8192) stderr += data;
      });
    }
    const timeout = setTimeout(() => {
      if (platform === 'win32' && Number.isInteger(child.pid)) {
        try {
          const killer = processSpawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.once('error', () => {});
        } catch {}
      }
      try { child.kill(); } catch {}
      finish({ available: true, models: [], error: 'Waktu tunggu pemuatan daftar model Antigravity habis.' });
    }, timeoutMs);
    child.once('error', (error) => {
      finish({ available: true, models: [], error: error.message || 'Gagal memuat daftar model Antigravity.' });
    });
    child.once('close', (code) => {
      const models = parseAntigravityModelsOutput(stdout);
      if (code === 0 || models.length > 0) {
        finish({ available: true, models, error: '' });
        return;
      }
      const cleanErr = stderr
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.trim() && !/^fetching\b/i.test(line.trim()))
        .slice(-1)[0] || '';
      finish({ available: true, models: [], error: cleanErr.slice(0, 200) });
    });
  });
}

async function listTerminalProfiles(environment = process.env, platform = process.platform, processSpawn = spawn) {
  const shells = getShellDefinitions(environment, platform).map((profile) => ({
    id: profile.id,
    label: profile.label,
    available: Boolean(findExecutable(profile.command, environment, platform)),
    kind: 'shell',
  }));
  const antigravity = await detectAntigravityStatus(environment, platform, processSpawn);
  return {
    profiles: [
      {
        id: antigravity.id,
        label: antigravity.label,
        available: antigravity.available,
        version: antigravity.version,
        kind: 'cli',
      },
      ...shells,
    ],
    antigravity,
  };
}

class TerminalService {
  constructor({ pty, emit, environment = process.env, platform = process.platform, processSpawn = spawn }) {
    if (typeof pty?.spawn !== 'function') {
      throw new Error('Modul pseudo-terminal (node-pty) tidak tersedia pada lingkungan ini.');
    }
    this.pty = pty;
    this.emit = emit;
    this.environment = environment;
    this.platform = platform;
    this.processSpawn = processSpawn;
    this.sessions = new Map();
  }

  async status() {
    const discovered = await listTerminalProfiles(this.environment, this.platform, this.processSpawn);
    return {
      platform: this.platform,
      supported: true,
      ...discovered,
    };
  }

  create({ profile, cwd, cols = 100, rows = 30, skipPermissions = true, model = '' }) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error('Pilih folder kerja yang valid sebelum membuka terminal.');
    }
    const safeCols = Number.isInteger(cols) ? Math.min(500, Math.max(2, cols)) : 100;
    const safeRows = Number.isInteger(rows) ? Math.min(300, Math.max(1, rows)) : 30;
    const definition = getTerminalProfile(profile, this.environment, this.platform, { skipPermissions, model });
    const agyBinary = definition.binaryPath || findAntigravityExecutable(this.environment, this.platform);
    const extraBinDirs = agyBinary ? [path.dirname(agyBinary)] : [];
    const env = buildTerminalEnvironment(this.environment, this.platform, extraBinDirs);

    const spawnOptions = {
      name: 'xterm-256color',
      cols: safeCols,
      rows: safeRows,
      cwd,
      env,
      ...(this.platform === 'win32'
        ? { useConpty: true, conptyInheritCursor: false }
        : {}),
    };

    const terminalId = randomUUID();
    const terminal = this.pty.spawn(definition.executable, definition.args, spawnOptions);
    const session = {
      id: terminalId,
      profile: definition.id,
      title: definition.label,
      cwd,
      isAntigravity: definition.isAntigravity,
      model: definition.model || '',
      terminal,
      closed: false,
      exited: false,
    };
    this.sessions.set(terminalId, session);
    terminal.onData((data) => {
      if (!session.closed) this.emit('terminal-data', { terminalId, data });
    });
    terminal.onExit(({ exitCode, signal }) => {
      if (session.exited) return;
      session.exited = true;
      if (session.closed) return;
      session.closed = true;
      this.sessions.delete(terminalId);
      this.emit('terminal-exit', { terminalId, exitCode, signal });
    });
    return {
      terminalId,
      profile: definition.id,
      title: session.title,
      cwd,
      isAntigravity: definition.isAntigravity,
      skipPermissions: Boolean(definition.skipPermissions),
      model: definition.model || '',
    };
  }

  write(terminalId, data) {
    const session = this.get(terminalId);
    if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > 65536) {
      throw new Error('Input terminal tidak valid atau terlalu panjang.');
    }
    session.terminal.write(data);
    return { ok: true };
  }

  resize(terminalId, columns, rows) {
    const session = this.get(terminalId);
    if (!Number.isInteger(columns) || !Number.isInteger(rows)
      || columns < 2 || columns > 500 || rows < 1 || rows > 300) {
      throw new Error('Ukuran terminal tidak valid.');
    }
    session.terminal.resize(columns, rows);
    return { ok: true };
  }

  get(terminalId) {
    const session = this.sessions.get(terminalId);
    if (!session || session.closed) throw new Error('Sesi terminal sudah ditutup.');
    return session;
  }

  async close(terminalId) {
    const session = this.sessions.get(terminalId);
    if (!session || session.closed) return { ok: true };
    session.closed = true;
    this.sessions.delete(terminalId);
    const processTreeKilled = await this.killProcessTree(session.terminal.pid);
    if (!processTreeKilled && !session.exited) {
      try {
        session.terminal.kill();
      } catch (error) {
        if (!/already exited|not found|esrch/i.test(error.message || '')) throw error;
      }
    }
    return { ok: true };
  }

  async killProcessTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (this.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    }
    return new Promise((resolve) => {
      let completed = false;
      let timeout;
      const finish = (killed) => {
        if (completed) return;
        completed = true;
        clearTimeout(timeout);
        resolve(killed);
      };
      let killer;
      try {
        killer = this.processSpawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        finish(false);
        return;
      }
      timeout = setTimeout(() => {
        try { killer.kill(); } catch {}
        finish(false);
      }, 2000);
      killer.once('error', () => finish(false));
      killer.once('close', (code) => finish(code === 0));
    });
  }

  async closeAll() {
    await Promise.all([...this.sessions.keys()].map((terminalId) => this.close(terminalId)));
  }
}

module.exports = {
  ANTIGRAVITY_MODEL_ID_RE,
  ANTIGRAVITY_PROFILE,
  TerminalService,
  buildTerminalEnvironment,
  detectAntigravityStatus,
  findAntigravityExecutable,
  findExecutable,
  getShellDefinitions,
  getTerminalProfile,
  listAntigravityModels,
  listTerminalProfiles,
  normalizeAntigravityModel,
  parseAntigravityModelsOutput,
};
