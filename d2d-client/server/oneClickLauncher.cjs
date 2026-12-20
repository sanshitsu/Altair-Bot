// All-in-One 1-Klik Launcher untuk PC Server D2D Multimedia:
// Otomatis cek & buka Firewall 3847 + pasang Autostart + nyalakan Server LAN Hub & OTA di background.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');

const CLIENT_ROOT = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(__dirname, 'updateServer.cjs');
const FIREWALL_RULE_NAME = 'D2D Multimedia OTA Update Server';
const PORT = Number(process.env.D2D_UPDATE_PORT) || 3847;
const HEALTH_URL = `http://127.0.0.1:${PORT}/health`;

function getAppDataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'D2D-Multimedia');
}

function getStartupVbsPath() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'D2D-Multimedia-Update-Server.vbs');
}

function buildHiddenVbsContent() {
  const safeRoot = CLIENT_ROOT.replace(/"/g, '""');
  const safeScript = SERVER_SCRIPT.replace(/"/g, '""');
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.CurrentDirectory = "${safeRoot}"`,
    `WshShell.Run "node """ & "${safeScript}" & """", 0, False`,
    '',
  ].join('\r\n');
}

function ensureAutostartInstalled() {
  try {
    const vbsPath = getStartupVbsPath();
    const expected = buildHiddenVbsContent();
    const current = fs.existsSync(vbsPath) ? fs.readFileSync(vbsPath, 'utf8') : '';
    if (current !== expected) {
      fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
      fs.writeFileSync(vbsPath, expected, 'utf8');
      return { ok: true, status: 'BARU DIPASANG', path: vbsPath };
    }
    return { ok: true, status: 'AKTIF', path: vbsPath };
  } catch (error) {
    return { ok: false, status: `Gagal (${error.message})` };
  }
}

function checkFirewallRule() {
  if (process.platform !== 'win32') return { exists: true, allowsPublic: true, status: 'Non-Windows' };
  const res = spawnSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const out = String(res.stdout || '');
  const exists = res.status === 0 && out.includes(FIREWALL_RULE_NAME);
  const allowsPublic = exists && /Profiles:\s*.*(?:Public|Any)/i.test(out);
  return {
    exists,
    allowsPublic,
    status: allowsPublic
      ? 'TERBUKA (Port 3847 · Private & Public LAN)'
      : (exists ? 'PERLU UPDATE (Belum izinkan profil Public Ethernet)' : 'BELUM DIBUKA'),
  };
}

function ensureFirewallRule() {
  const check = checkFirewallRule();
  if (check.exists && check.allowsPublic) return { ok: true, status: check.status };

  console.log('  [Setup] Membuka Windows Firewall port 3847 untuk semua profil LAN (klik Yes pada pop-up UAC)...');
  const netshCmd = check.exists
    ? `advfirewall firewall set rule name="${FIREWALL_RULE_NAME}" new profile=any`
    : `advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow protocol=TCP localport=${PORT} profile=any`;
  spawnSync('powershell', [
    '-NoProfile',
    '-Command',
    `Start-Process -FilePath 'netsh' -ArgumentList '${netshCmd}' -Verb RunAs -Wait`,
  ], { stdio: 'ignore', windowsHide: true });

  const after = checkFirewallRule();
  return {
    ok: after.exists && after.allowsPublic,
    status: after.allowsPublic
      ? after.status
      : 'Belum diizinkan (klik Yes pada UAC atau jalankan sebagai Admin)',
  };
}

async function fetchHealth(timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(HEALTH_URL, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function computeDiskServerCodeHash() {
  const hash = crypto.createHash('sha256');
  try {
    const files = fs.readdirSync(__dirname)
      .filter((f) => f.endsWith('.cjs') || f.endsWith('.js'))
      .sort();
    for (const f of files) {
      hash.update(f);
      hash.update(fs.readFileSync(path.join(__dirname, f)));
    }
  } catch {
    /* ignore */
  }
  return hash.digest('hex').slice(0, 12);
}

async function startServerDetached() {
  const diskCodeHash = computeDiskServerCodeHash();
  const existing = await fetchHealth(1200);
  if (existing?.ok && existing.serverCodeHash && existing.serverCodeHash === diskCodeHash) {
    return { startedNow: false, restarted: false, health: existing };
  }

  let restarted = false;
  if (existing?.ok) {
    console.log('  [Update] Versi server baru terdeteksi — me-restart server background otomatis...');
    stopBackgroundServer();
    restarted = true;
    await new Promise((r) => setTimeout(r, 600));
  }

  if (process.platform === 'win32') {
    const helperVbs = path.join(getAppDataDir(), 'run-d2d-server-hidden.vbs');
    fs.mkdirSync(path.dirname(helperVbs), { recursive: true });
    fs.writeFileSync(helperVbs, buildHiddenVbsContent(), 'utf8');
    const child = spawn('wscript.exe', ['//nologo', helperVbs], {
      cwd: CLIENT_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } else {
    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      cwd: CLIENT_ROOT,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }

  for (let i = 0; i < 16; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const health = await fetchHealth(1000);
    if (health?.ok) {
      return { startedNow: true, restarted, health };
    }
  }
  return { startedNow: false, restarted, health: null };
}

function stopBackgroundServer() {
  if (process.platform !== 'win32') return false;
  const cmd = `Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`;
  const res = spawnSync('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true });
  return res.status === 0;
}

function openExternal(target) {
  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  }
}

async function runInteractive() {
  const args = process.argv.slice(2);
  if (args.includes('--stop')) {
    stopBackgroundServer();
    console.log('[D2D-Server] Server background pada port 3847 telah dihentikan.');
    return;
  }

  console.log('');
  console.log('==============================================================');
  console.log('  D2D MULTIMEDIA — 1-KLIK SERVER & AUTO-UPDATE MANAGER');
  console.log('==============================================================');

  const autostart = ensureAutostartInstalled();
  const firewall = ensureFirewallRule();
  const serverRes = await startServerDetached();

  if (serverRes.health?.ok) {
    const h = serverRes.health;
    const statusLabel = serverRes.restarted
      ? '(Di-restart ke versi terbaru)'
      : (serverRes.startedNow ? '(Baru dinyalakan di background)' : '(Sudah berjalan)');
    console.log(`  Server LAN  : ONLINE ${statusLabel}`);
    console.log(`  Versi Aktif : v${h.appVersion} (#${h.shortHash} — ${h.fileCount} file, ${(h.totalBytes / 1024).toFixed(1)} KB)`);
    console.log(`  Config Tim  : #${h.configVersion || 'ok'}`);
    console.log(`  Alamat LAN  : ${(h.urls || []).join('  |  ')}`);
  } else {
    console.log('  Server LAN  : GAGAL START (pastikan Node.js terpasang dan port 3847 tidak bentrok)');
  }
  console.log(`  Firewall    : ${firewall.status}`);
  console.log(`  Autostart   : ${autostart.status} (otomatis jalan tiap PC nyala)`);
  console.log('--------------------------------------------------------------');
  console.log('  Semua PC member & PC ini otomatis menerima update dalam ~15d');
  console.log('  setiap kali file di d2d-client/src/ diubah (tanpa build .exe).');
  console.log('--------------------------------------------------------------');

  if (args.includes('--quiet') || !process.stdin.isTTY) {
    return;
  }

  console.log('  [1] Buka D2D Multimedia sekarang');
  console.log('  [2] Buka Dashboard Status di Browser');
  console.log('  [3] Build Ulang D2D-Multimedia.exe (untuk PC baru)');
  console.log('  [4] Hentikan Server Background');
  console.log('  [Enter] Tutup jendela ini (server tetap aktif di background)');
  console.log('==============================================================');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question('  Pilih aksi [1-4 / Enter]: ', resolve));
  rl.close();

  const choice = String(answer || '').trim();
  if (choice === '1') {
    const fastExePath = path.join(CLIENT_ROOT, 'dist', 'win-unpacked', 'D2D Multimedia.exe');
    const portableExePath = path.join(CLIENT_ROOT, 'dist', 'D2D-Multimedia.exe');
    const exePath = fs.existsSync(fastExePath) ? fastExePath : portableExePath;
    if (fs.existsSync(exePath)) {
      openExternal(exePath);
      console.log(`  Membuka ${path.basename(exePath)}...`);
    } else {
      console.log('  File dist\\D2D-Multimedia.exe belum ditemukan.');
    }
  } else if (choice === '2') {
    openExternal(`http://localhost:${PORT}`);
  } else if (choice === '3') {
    console.log('  Memulai build D2D-Multimedia.exe...');
    spawnSync(process.execPath, [path.join(CLIENT_ROOT, 'scripts', 'build-exe.cjs')], {
      cwd: CLIENT_ROOT,
      stdio: 'inherit',
    });
  } else if (choice === '4') {
    stopBackgroundServer();
    console.log('  Server background dihentikan.');
  }
}

runInteractive().catch((err) => {
  console.error('[D2D-Server] Error:', err.message);
  process.exit(1);
});
