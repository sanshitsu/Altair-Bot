const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  TerminalService,
  buildTerminalEnvironment,
  detectAntigravityStatus,
  getShellDefinitions,
  getTerminalProfile,
  listAntigravityModels,
  listTerminalProfiles,
  parseAntigravityModelsOutput,
} = require('../src/terminalService.cjs');

test('Antigravity CLI discovery detects installed agy binary and version without running installer', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-agy-test-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const agyBinDir = path.join(tempRoot, 'agy', 'bin');
  fs.mkdirSync(agyBinDir, { recursive: true });
  const fakeAgy = path.join(agyBinDir, 'agy.exe');
  fs.writeFileSync(fakeAgy, '', 'utf8');

  let spawnedCommand = '';
  let spawnedArgs = [];
  const fakeSpawn = (command, args) => {
    spawnedCommand = command;
    spawnedArgs = args;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', '1.5.24\r\n');
      child.emit('close', 0);
    });
    return child;
  };

  const status = await detectAntigravityStatus({ LOCALAPPDATA: tempRoot, PATH: '' }, 'win32', fakeSpawn);
  assert.equal(status.available, true);
  assert.equal(status.path, fakeAgy);
  assert.equal(status.version, '1.5.24');
  assert.equal(spawnedCommand, fakeAgy);
  assert.deepEqual(spawnedArgs, ['--version']);
});

test('missing Antigravity CLI returns actionable error and never invokes installer', () => {
  assert.throws(
    () => getTerminalProfile('antigravity', { PATH: '', LOCALAPPDATA: '', USERPROFILE: '' }, 'win32'),
    (error) => error.code === 'antigravity-not-installed'
      && error.installCommand === 'winget install Google.AntigravityCLI'
      && typeof error.docsUrl === 'string' && error.docsUrl.startsWith('https://'),
  );
});

test('terminal environment excludes credential-like variables, sets color terms, and appends extra bin dirs', () => {
  const environment = buildTerminalEnvironment(
    {
      PATH: 'C:\\Windows\\System32',
      GITHUB_TOKEN: 'not-forwarded',
      GOOGLE_API_KEY: 'not-forwarded',
      DISCORD_TOKEN: 'not-forwarded',
      PASSWORD_CACHE: 'not-forwarded',
      USERPROFILE: 'C:\\Users\\Altair',
    },
    'win32',
    ['C:\\Users\\Altair\\AppData\\Local\\agy\\bin'],
  );
  assert.deepEqual(environment, {
    PATH: 'C:\\Windows\\System32;C:\\Users\\Altair\\AppData\\Local\\agy\\bin',
    USERPROFILE: 'C:\\Users\\Altair',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
});

test('platform guard returns OS-appropriate shell profiles without crashing on non-Windows', async () => {
  const winShells = getShellDefinitions({}, 'win32');
  assert.deepEqual(winShells.map((item) => item.id), ['powershell', 'cmd', 'git-bash', 'wsl']);

  const linuxShells = getShellDefinitions({ SHELL: '/bin/zsh' }, 'linux');
  assert.equal(linuxShells[0].id, 'shell');
  assert.equal(linuxShells[0].label, 'zsh');

  const discovered = await listTerminalProfiles({ PATH: '', HOME: '' }, 'darwin');
  assert.equal(discovered.antigravity.available, false);
  assert.equal(discovered.antigravity.installCommand, '');
  assert.equal(discovered.profiles[0].id, 'antigravity');
});

test('Windows PTY sessions use ConPTY, spawn agy directly, accept raw input/resize, and kill process tree', async (t) => {
  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-pty-test-'));
  t.after(() => fs.rmSync(workingDirectory, { recursive: true, force: true }));
  const agyDir = path.join(workingDirectory, 'agy', 'bin');
  fs.mkdirSync(agyDir, { recursive: true });
  const fakeAgy = path.join(agyDir, 'agy.exe');
  fs.writeFileSync(fakeAgy, '', 'utf8');

  const dataCallbacks = [];
  const exitCallbacks = [];
  const written = [];
  let spawnFile = '';
  let spawnArgs = [];
  let spawnOptions;
  let killed = false;
  let resized;
  let taskkillArguments;
  let taskkillExitCode = 0;

  const terminal = {
    pid: 4321,
    onData(callback) { dataCallbacks.push(callback); },
    onExit(callback) { exitCallbacks.push(callback); },
    write(data) { written.push(data); },
    resize(columns, rows) { resized = { columns, rows }; },
    kill() { killed = true; },
  };

  const events = [];
  const service = new TerminalService({
    pty: {
      spawn(executable, args, options) {
        spawnFile = executable;
        spawnArgs = args;
        spawnOptions = options;
        return terminal;
      },
    },
    emit(type, payload) { events.push({ type, payload }); },
    environment: {
      PATH: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      LOCALAPPDATA: workingDirectory,
      USERPROFILE: workingDirectory,
    },
    platform: 'win32',
    processSpawn(_command, args) {
      taskkillArguments = args;
      const proc = new EventEmitter();
      queueMicrotask(() => proc.emit('close', taskkillExitCode));
      return proc;
    },
  });

  const agySession = service.create({ profile: 'antigravity', cwd: workingDirectory, cols: 110, rows: 32 });
  assert.equal(spawnFile, fakeAgy);
  assert.deepEqual(spawnArgs, ['--dangerously-skip-permissions']);
  assert.equal(spawnOptions.useConpty, true);
  assert.equal(spawnOptions.conptyInheritCursor, false);
  assert.equal(spawnOptions.name, 'xterm-256color');
  assert.equal(spawnOptions.cols, 110);
  assert.equal(spawnOptions.rows, 32);
  assert.equal(agySession.isAntigravity, true);
  assert.equal(agySession.skipPermissions, true);

  const agySafeProfile = getTerminalProfile('antigravity', { LOCALAPPDATA: workingDirectory, PATH: '' }, 'win32', { skipPermissions: false });
  assert.deepEqual(agySafeProfile.args, []);

  dataCallbacks[0]('hello agy');
  assert.deepEqual(events[0], { type: 'terminal-data', payload: { terminalId: agySession.terminalId, data: 'hello agy' } });

  service.write(agySession.terminalId, '\u0003');
  service.resize(agySession.terminalId, 120, 40);
  assert.deepEqual(written, ['\u0003']);
  assert.deepEqual(resized, { columns: 120, rows: 40 });

  await service.close(agySession.terminalId);
  assert.deepEqual(taskkillArguments, ['/PID', '4321', '/T', '/F']);
  assert.equal(killed, false);

  taskkillExitCode = 1;
  const fallbackSession = service.create({ profile: 'cmd', cwd: workingDirectory });
  await service.close(fallbackSession.terminalId);
  assert.equal(killed, true);
});

test('Antigravity models parser and discovery return available CLI models cleanly', async (t) => {
  const parsed = parseAntigravityModelsOutput([
    'Fetching available models...',
    '\x1b[32mgemini-4-neon-high\x1b[0m\tGemini 4 Neon (High)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'gemini-4-neon-high\tDuplicate Should Be Ignored',
    'invalid line with spaces only',
  ].join('\r\n'));

  assert.deepEqual(parsed, [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  ]);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-agy-models-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const agyBinDir = path.join(tempRoot, 'agy', 'bin');
  fs.mkdirSync(agyBinDir, { recursive: true });
  const fakeAgy = path.join(agyBinDir, 'agy.exe');
  fs.writeFileSync(fakeAgy, '', 'utf8');

  let spawnedCommand = '';
  let spawnedArgs = [];
  const fakeSpawn = (command, args) => {
    spawnedCommand = command;
    spawnedArgs = args;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    queueMicrotask(() => {
      child.stderr.emit('data', 'Fetching available models...\n');
      child.stdout.emit('data', 'gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n');
      child.emit('close', 0);
    });
    return child;
  };

  const result = await listAntigravityModels({ LOCALAPPDATA: tempRoot, PATH: '' }, 'win32', fakeSpawn);
  assert.equal(spawnedCommand, fakeAgy);
  assert.deepEqual(spawnedArgs, ['models']);
  assert.equal(result.available, true);
  assert.equal(result.error, '');
  assert.deepEqual(result.models, [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  ]);
});

test('Antigravity terminal profile passes --model when selected and rejects unsafe model names', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-agy-model-arg-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const agyBinDir = path.join(tempRoot, 'agy', 'bin');
  fs.mkdirSync(agyBinDir, { recursive: true });
  const fakeAgy = path.join(agyBinDir, 'agy.exe');
  fs.writeFileSync(fakeAgy, '', 'utf8');

  const withModel = getTerminalProfile(
    'antigravity',
    { LOCALAPPDATA: tempRoot, PATH: '' },
    'win32',
    { skipPermissions: true, model: 'claude-opus-5-5-high' },
  );
  assert.deepEqual(withModel.args, ['--dangerously-skip-permissions', '--model', 'claude-opus-5-5-high']);
  assert.equal(withModel.model, 'claude-opus-5-5-high');

  const safeWithModel = getTerminalProfile(
    'antigravity',
    { LOCALAPPDATA: tempRoot, PATH: '' },
    'win32',
    { skipPermissions: false, model: 'gemini-4-neon-medium' },
  );
  assert.deepEqual(safeWithModel.args, ['--model', 'gemini-4-neon-medium']);

  assert.throws(
    () => getTerminalProfile(
      'antigravity',
      { LOCALAPPDATA: tempRoot, PATH: '' },
      'win32',
      { model: 'gemini-4 & calc.exe' },
    ),
    /tidak valid/i,
  );
});
