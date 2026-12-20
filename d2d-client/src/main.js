// Electron Main Bootstrapper — D2D Multimedia (dengan OTA Hot-Update dari PC Server LAN).
// File ini tetap minimal & stabil di dalam .exe; seluruh UI & logika berjalan dari appMain.js (bisa di-update OTA).
const electron = require('electron');
const { app } = electron;
app.commandLine.appendSwitch('lang', 'id-ID');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  computeLocalBundleHash,
  markReleaseFailed,
  normalizeUpdateServerUrls,
  readActiveRelease,
  syncOtaUpdate,
} = require('./otaUpdater.cjs');

const BUNDLED_ROOT_DIR = path.resolve(__dirname, '..');

function getAppDataDir(env = process.env) {
  const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'D2D-Multimedia');
}

function getPrimaryConfigDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
  if (app.isPackaged && process.execPath) return path.dirname(process.execPath);
  return BUNDLED_ROOT_DIR;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveUpdateServerUrls() {
  const searchDirs = [
    getPrimaryConfigDir(),
    ...(app.isPackaged ? [] : [BUNDLED_ROOT_DIR]),
    process.cwd(),
    getAppDataDir(),
  ];
  const exampleConfig = readJsonSafe(path.join(BUNDLED_ROOT_DIR, 'config.example.json')) || {};
  for (const dir of [...new Set(searchDirs.filter(Boolean))]) {
    const candidate = path.join(dir, 'config.json');
    if (!fs.existsSync(candidate)) continue;
    const raw = readJsonSafe(candidate);
    if (!raw || typeof raw !== 'object') continue;
    const urls = normalizeUpdateServerUrls(raw, {});
    if (urls.length > 0) return urls;
  }
  return normalizeUpdateServerUrls({}, exampleConfig);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(() => {
    app.setAppUserModelId('com.altair.d2d.multimedia');
    if (electron.Menu?.setApplicationMenu) {
      electron.Menu.setApplicationMenu(null);
    }

    const appDataDir = getAppDataDir();
    const otaRootDir = path.join(appDataDir, 'ota-app');
    const otaEnabled = app.isPackaged || process.env.D2D_FORCE_OTA === '1';
    const bundledHash = computeLocalBundleHash(BUNDLED_ROOT_DIR);

    // Non-blocking startup: langsung jalankan rilis aktif/lokal agar jendela tampil instan (<1 dtk).
    // Pengecekan update OTA dilakukan asinkron di background sesudah jendela muncul.
    const initialSyncResult = { ok: false, checked: false, updated: false, deferred: true };
    const activeRelease = otaEnabled ? readActiveRelease(otaRootDir) : null;
    const runtimeRootDir = activeRelease ? activeRelease.releaseDir : BUNDLED_ROOT_DIR;
    const runningHash = activeRelease ? activeRelease.bundleHash : bundledHash;

    const createOtaContext = (actualRuntimeRoot, actualHash, usedOta, startupSync) => ({
      enabled: otaEnabled,
      source: usedOta ? 'ota' : 'bundled',
      runningHash: actualHash,
      shortHash: actualHash ? actualHash.slice(0, 8) : '',
      appVersion: app.getVersion(),
      otaRootDir,
      bundledRootDir: BUNDLED_ROOT_DIR,
      runtimeRootDir: actualRuntimeRoot,
      startupSync,
      getServerUrls: resolveUpdateServerUrls,
      async checkForUpdate({ timeoutMs = 3500, currentRunningHash = '', currentRuntimeRootDir = '' } = {}) {
        const urls = resolveUpdateServerUrls();
        if (urls.length === 0) {
          return {
            ok: false,
            checked: false,
            updated: false,
            reason: 'no-server-url',
            error: 'Alamat updateServerUrl belum diatur di config.json.',
          };
        }
        return syncOtaUpdate({
          serverUrls: urls,
          otaRootDir,
          bundledRootDir: BUNDLED_ROOT_DIR,
          currentRunningHash: currentRunningHash || this.runningHash || actualHash,
          currentRuntimeRootDir: currentRuntimeRootDir || this.runtimeRootDir || actualRuntimeRoot,
          timeoutMs,
        });
      },
      relaunchApp() {
        const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
        if (portableExe && fs.existsSync(portableExe)) {
          app.relaunch({ execPath: portableExe });
        } else {
          app.relaunch();
        }
        app.exit(0);
      },
    });

    const launchRuntime = (targetRootDir, targetHash, usedOta) => {
      const entryPath = path.join(targetRootDir, 'src', 'appMain.js');
      const runtimeModule = require(entryPath);
      if (typeof runtimeModule?.startApp !== 'function') {
        throw new Error(`Entry point ${entryPath} tidak mengekspor startApp().`);
      }
      runtimeModule.startApp({
        electron,
        runtimeRootDir: targetRootDir,
        bundledRootDir: BUNDLED_ROOT_DIR,
        otaContext: createOtaContext(targetRootDir, targetHash, usedOta, initialSyncResult),
      });
    };

    if (activeRelease) {
      try {
        launchRuntime(runtimeRootDir, runningHash, true);
        return;
      } catch (error) {
        markReleaseFailed(otaRootDir, activeRelease.bundleHash, error?.message || 'Error runtime OTA');
      }
    }

    launchRuntime(BUNDLED_ROOT_DIR, bundledHash, false);
  });
}
