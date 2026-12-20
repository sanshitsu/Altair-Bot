// Client-side LAN OTA Updater khusus D2D Multimedia.
// Memverifikasi SHA-256 tiap file, atomic release folder di %APPDATA%, dan auto-rollback bila rusak.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html', '.css', '.json', '.svg', '.png']);
const EXCLUDED_SRC_FILES = new Set(['main.js', 'otaUpdater.cjs']);
const BLOCKED_BASENAMES = new Set(['config.json', '.env']);
const REQUIRED_RELEASE_FILES = ['src/appMain.js', 'src/preload.js', 'src/index.html'];
const MAIN_PROCESS_FILES = new Set([
  'src/appMain.js',
  'src/preload.js',
  'src/storage.cjs',
  'src/webhookClient.cjs',
  'src/planeClient.cjs',
  'src/planeFilter.cjs',
  'src/teamClient.cjs',
]);
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_KEPT_RELEASES = 2;

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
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
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function isSafeRelativeBundlePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false;
  if (relPath.includes('\\') || relPath.startsWith('/') || relPath.includes(':')) return false;
  const segments = relPath.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return false;

  const base = segments[segments.length - 1].toLowerCase();
  if (base.startsWith('.') || BLOCKED_BASENAMES.has(base)) return false;

  if (relPath === 'config.example.json') return true;
  if (segments[0] !== 'src') return false;
  if (segments.length === 2 && EXCLUDED_SRC_FILES.has(segments[1])) return false;

  const ext = path.extname(base);
  return ALLOWED_EXTENSIONS.has(ext);
}

function normalizeServerUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function normalizeUpdateServerUrls(rawConfig = {}, exampleConfig = {}) {
  const candidates = [];
  const collect = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    if (typeof cfg.updateServerUrl === 'string') candidates.push(cfg.updateServerUrl);
    if (Array.isArray(cfg.updateServerUrl)) candidates.push(...cfg.updateServerUrl);
    if (Array.isArray(cfg.updateServerUrls)) candidates.push(...cfg.updateServerUrls);
  };

  collect(rawConfig);
  if (candidates.length === 0) {
    collect(exampleConfig);
  }

  const seen = new Set();
  const normalized = [];
  for (const item of candidates) {
    const clean = normalizeServerUrl(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function collectLocalHashEntries(baseDir, relPrefix, outList) {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    const name = entry.name;
    if (!name || name.startsWith('.') || BLOCKED_BASENAMES.has(name.toLowerCase())) continue;
    const fullPath = path.join(baseDir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;

    if (entry.isDirectory()) {
      collectLocalHashEntries(fullPath, relPath, outList);
      continue;
    }
    if (!entry.isFile()) continue;
    if (relPrefix === 'src' && EXCLUDED_SRC_FILES.has(name)) continue;

    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) continue;

    const buffer = fs.readFileSync(fullPath);
    outList.push({ path: relPath, sha256: sha256Buffer(buffer) });
  }
}

function computeLocalBundleHash(rootDir) {
  try {
    const entries = [];
    collectLocalHashEntries(path.join(rootDir, 'src'), 'src', entries);
    const examplePath = path.join(rootDir, 'config.example.json');
    if (fs.existsSync(examplePath)) {
      entries.push({ path: 'config.example.json', sha256: sha256Buffer(fs.readFileSync(examplePath)) });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const hashInput = entries.map((item) => `${item.path}:${item.sha256}`).join('\n');
    return sha256Buffer(Buffer.from(hashInput, 'utf8'));
  } catch {
    return '';
  }
}

function getOtaPaths(otaRootDir) {
  return {
    rootDir: otaRootDir,
    releasesDir: path.join(otaRootDir, 'releases'),
    activePath: path.join(otaRootDir, 'active.json'),
    failedPath: path.join(otaRootDir, 'failed.json'),
  };
}

function hasRequiredReleaseFiles(releaseDir) {
  return REQUIRED_RELEASE_FILES.every((rel) => fs.existsSync(path.join(releaseDir, rel)));
}

function readActiveRelease(otaRootDir) {
  const { activePath, releasesDir } = getOtaPaths(otaRootDir);
  const meta = readJsonSafe(activePath, null);
  if (!meta || typeof meta !== 'object' || !meta.bundleHash || !meta.releaseName) {
    return null;
  }
  const releaseDir = path.join(releasesDir, String(meta.releaseName));
  if (!hasRequiredReleaseFiles(releaseDir)) {
    return null;
  }
  return {
    ...meta,
    releaseDir,
  };
}

function readFailedHashes(otaRootDir) {
  const { failedPath } = getOtaPaths(otaRootDir);
  const raw = readJsonSafe(failedPath, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function markReleaseFailed(otaRootDir, bundleHash, reason = 'Gagal memuat modul OTA') {
  const { activePath, failedPath } = getOtaPaths(otaRootDir);
  if (bundleHash) {
    const failed = readFailedHashes(otaRootDir);
    failed[bundleHash] = {
      reason: String(reason || 'Gagal memuat modul OTA'),
      failedAt: new Date().toISOString(),
    };
    try {
      writeJsonAtomic(failedPath, failed);
    } catch {}
  }
  try {
    if (fs.existsSync(activePath)) fs.unlinkSync(activePath);
  } catch {}
}

function clearActiveRelease(otaRootDir) {
  const { activePath } = getOtaPaths(otaRootDir);
  try {
    if (fs.existsSync(activePath)) fs.unlinkSync(activePath);
  } catch {}
}

function pruneOldReleases(otaRootDir, keepReleaseNames = []) {
  const { releasesDir } = getOtaPaths(otaRootDir);
  if (!fs.existsSync(releasesDir)) return;
  const keepSet = new Set(keepReleaseNames.filter(Boolean));
  const dirs = fs.readdirSync(releasesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(releasesDir, entry.name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(fullPath).mtimeMs; } catch {}
      return { name: entry.name, fullPath, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let keptExtra = 0;
  for (const dir of dirs) {
    if (keepSet.has(dir.name)) continue;
    if (keptExtra < Math.max(0, MAX_KEPT_RELEASES - keepSet.size)) {
      keptExtra += 1;
      continue;
    }
    try {
      fs.rmSync(dir.fullPath, { recursive: true, force: true });
    } catch {}
  }
}

async function fetchJsonWithTimeout(url, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function verifyAndMaterializeBundle(bundle, otaRootDir) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('Format bundle OTA tidak valid.');
  }
  if (bundle.schemaVersion !== 1 || bundle.app !== 'd2d-multimedia') {
    throw new Error('Bundle bukan milik aplikasi D2D Multimedia.');
  }
  if (!Array.isArray(bundle.files) || bundle.files.length === 0) {
    throw new Error('Daftar file pada bundle OTA kosong.');
  }
  if (typeof bundle.bundleHash !== 'string' || !/^[a-f0-9]{64}$/i.test(bundle.bundleHash)) {
    throw new Error('Hash bundle OTA tidak valid.');
  }

  let totalBytes = 0;
  const decodedFiles = [];
  for (const item of bundle.files) {
    if (!isSafeRelativeBundlePath(item?.path)) {
      throw new Error(`Path file OTA ditolak: ${item?.path}`);
    }
    if (item.encoding !== 'base64' || typeof item.content !== 'string') {
      throw new Error(`Encoding file OTA tidak valid: ${item.path}`);
    }
    const buffer = Buffer.from(item.content, 'base64');
    totalBytes += buffer.length;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new Error('Ukuran bundle OTA melebihi batas aman.');
    }
    const actualSha = sha256Buffer(buffer);
    if (actualSha !== item.sha256) {
      throw new Error(`Checksum SHA-256 gagal pada file ${item.path}.`);
    }
    decodedFiles.push({ path: item.path, sha256: actualSha, buffer });
  }

  decodedFiles.sort((a, b) => a.path.localeCompare(b.path));
  const computedBundleHash = sha256Buffer(
    Buffer.from(decodedFiles.map((f) => `${f.path}:${f.sha256}`).join('\n'), 'utf8')
  );
  if (computedBundleHash !== bundle.bundleHash) {
    throw new Error('Checksum keseluruhan bundle OTA tidak cocok.');
  }

  const filePathSet = new Set(decodedFiles.map((f) => f.path));
  for (const requiredFile of REQUIRED_RELEASE_FILES) {
    if (!filePathSet.has(requiredFile)) {
      throw new Error(`File wajib tidak ditemukan dalam bundle OTA: ${requiredFile}`);
    }
  }

  const { releasesDir, activePath } = getOtaPaths(otaRootDir);
  fs.mkdirSync(releasesDir, { recursive: true });
  const shortHash = bundle.bundleHash.slice(0, 12);
  const releaseName = `r-${shortHash}`;
  const finalReleaseDir = path.join(releasesDir, releaseName);
  const stagingDir = path.join(releasesDir, `.tmp-${shortHash}-${process.pid}-${crypto.randomUUID().slice(0, 6)}`);

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const file of decodedFiles) {
      const targetPath = path.join(stagingDir, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, file.buffer);
    }

    if (fs.existsSync(finalReleaseDir)) {
      fs.rmSync(finalReleaseDir, { recursive: true, force: true });
    }
    fs.renameSync(stagingDir, finalReleaseDir);
  } catch (error) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    throw error;
  }

  const activeMeta = {
    schemaVersion: 1,
    app: 'd2d-multimedia',
    appVersion: String(bundle.appVersion || '1.0.0'),
    bundleHash: bundle.bundleHash,
    shortHash: bundle.bundleHash.slice(0, 8),
    releaseName,
    updatedAt: bundle.updatedAt || new Date().toISOString(),
    installedAt: new Date().toISOString(),
    fileCount: decodedFiles.length,
    totalBytes,
  };
  writeJsonAtomic(activePath, activeMeta);
  pruneOldReleases(otaRootDir, [releaseName]);

  return {
    ...activeMeta,
    releaseDir: finalReleaseDir,
  };
}

function collectFileHashMap(rootDir) {
  const entries = [];
  collectLocalHashEntries(path.join(rootDir, 'src'), 'src', entries);
  const examplePath = path.join(rootDir, 'config.example.json');
  if (fs.existsSync(examplePath)) {
    entries.push({ path: 'config.example.json', sha256: sha256Buffer(fs.readFileSync(examplePath)) });
  }
  return new Map(entries.map((item) => [item.path, item.sha256]));
}

function isRendererOnlyDiff(previousRootDir, bundleFiles = []) {
  if (!previousRootDir || !fs.existsSync(previousRootDir)) return false;
  const prevMap = collectFileHashMap(previousRootDir);
  const nextPaths = new Set();
  for (const item of bundleFiles) {
    nextPaths.add(item.path);
    const prevSha = prevMap.get(item.path);
    if (prevSha !== item.sha256 && MAIN_PROCESS_FILES.has(item.path)) {
      return false;
    }
  }
  for (const oldPath of prevMap.keys()) {
    if (!nextPaths.has(oldPath) && MAIN_PROCESS_FILES.has(oldPath)) {
      return false;
    }
  }
  return true;
}

async function syncOtaUpdate({
  serverUrls = [],
  otaRootDir,
  bundledRootDir,
  currentRunningHash = '',
  currentRuntimeRootDir = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const urls = Array.isArray(serverUrls) ? serverUrls.map(normalizeServerUrl).filter(Boolean) : [];
  if (urls.length === 0) {
    return {
      ok: false,
      checked: false,
      updated: false,
      reason: 'no-server-url',
      error: 'updateServerUrl belum diatur di config.json.',
    };
  }

  const bundledHash = bundledRootDir ? computeLocalBundleHash(bundledRootDir) : '';
  const activeRelease = readActiveRelease(otaRootDir);
  const effectiveHash = currentRunningHash || activeRelease?.bundleHash || bundledHash;
  const failedHashes = readFailedHashes(otaRootDir);

  let connectedUrl = '';
  let manifest = null;
  let lastError = '';

  if (urls.length > 1) {
    try {
      const winner = await Promise.any(urls.map(async (baseUrl) => {
        const candidate = await fetchJsonWithTimeout(`${baseUrl}/d2d-update/manifest.json`, {
          timeoutMs,
          fetchImpl,
        });
        if (candidate && candidate.schemaVersion === 1 && candidate.app === 'd2d-multimedia' && candidate.bundleHash) {
          return { baseUrl, manifest: candidate };
        }
        throw new Error(`Respons manifest tidak valid dari ${baseUrl}`);
      }));
      connectedUrl = winner.baseUrl;
      manifest = winner.manifest;
    } catch (aggError) {
      const firstErr = Array.isArray(aggError?.errors) ? aggError.errors[0] : aggError;
      lastError = firstErr?.name === 'AbortError'
        ? `Timeout menghubungi server update`
        : (firstErr?.message || 'Server update PC tidak dapat dijangkau.');
    }
  } else {
    for (const baseUrl of urls) {
      try {
        const candidate = await fetchJsonWithTimeout(`${baseUrl}/d2d-update/manifest.json`, {
          timeoutMs,
          fetchImpl,
        });
        if (candidate && candidate.schemaVersion === 1 && candidate.app === 'd2d-multimedia' && candidate.bundleHash) {
          connectedUrl = baseUrl;
          manifest = candidate;
          break;
        }
        lastError = `Respons manifest tidak valid dari ${baseUrl}`;
      } catch (error) {
        lastError = error?.name === 'AbortError'
          ? `Timeout menghubungi ${baseUrl}`
          : `${baseUrl}: ${error.message || 'tidak dapat dijangkau'}`;
      }
    }
  }

  if (!manifest) {
    return {
      ok: false,
      checked: true,
      updated: false,
      serverReachable: false,
      currentHash: effectiveHash,
      error: lastError || 'Server update PC tidak dapat dijangkau (mode offline).',
    };
  }

  if (failedHashes[manifest.bundleHash]) {
    return {
      ok: false,
      checked: true,
      updated: false,
      serverReachable: true,
      serverUrl: connectedUrl,
      currentHash: effectiveHash,
      remoteHash: manifest.bundleHash,
      error: `Versi #${String(manifest.bundleHash).slice(0, 8)} sebelumnya gagal dimuat; menunggu perbaikan di server.`,
    };
  }

  if (manifest.bundleHash === effectiveHash) {
    return {
      ok: true,
      checked: true,
      updated: false,
      upToDate: true,
      serverReachable: true,
      serverUrl: connectedUrl,
      currentHash: effectiveHash,
      remoteHash: manifest.bundleHash,
      shortHash: manifest.bundleHash.slice(0, 8),
      appVersion: manifest.appVersion || '1.0.0',
    };
  }

  // Jika server sama persis dengan versi bawaan di dalam .exe, bersihkan override lama
  if (bundledHash && manifest.bundleHash === bundledHash) {
    clearActiveRelease(otaRootDir);
    return {
      ok: true,
      checked: true,
      updated: Boolean(activeRelease),
      revertedToBundled: Boolean(activeRelease),
      serverReachable: true,
      serverUrl: connectedUrl,
      currentHash: bundledHash,
      remoteHash: manifest.bundleHash,
      shortHash: manifest.bundleHash.slice(0, 8),
      appVersion: manifest.appVersion || '1.0.0',
    };
  }

  const bundleTimeout = Math.max(timeoutMs, 6000);
  const bundle = await fetchJsonWithTimeout(`${connectedUrl}/d2d-update/bundle.json`, {
    timeoutMs: bundleTimeout,
    fetchImpl,
  });

  if (bundle?.bundleHash !== manifest.bundleHash) {
    throw new Error('Versi bundle berubah saat mengunduh, akan dicoba lagi pada cek berikutnya.');
  }

  const rendererOnly = isRendererOnlyDiff(currentRuntimeRootDir || activeRelease?.releaseDir || bundledRootDir, bundle.files);
  const installed = verifyAndMaterializeBundle(bundle, otaRootDir);
  return {
    ok: true,
    checked: true,
    updated: true,
    rendererOnly,
    serverReachable: true,
    serverUrl: connectedUrl,
    currentHash: installed.bundleHash,
    remoteHash: installed.bundleHash,
    shortHash: installed.shortHash,
    appVersion: installed.appVersion,
    fileCount: installed.fileCount,
    totalBytes: installed.totalBytes,
    releaseDir: installed.releaseDir,
  };
}

module.exports = {
  ALLOWED_EXTENSIONS,
  EXCLUDED_SRC_FILES,
  REQUIRED_RELEASE_FILES,
  sha256Buffer,
  isSafeRelativeBundlePath,
  normalizeServerUrl,
  normalizeUpdateServerUrls,
  computeLocalBundleHash,
  getOtaPaths,
  readActiveRelease,
  readFailedHashes,
  markReleaseFailed,
  clearActiveRelease,
  verifyAndMaterializeBundle,
  syncOtaUpdate,
};
