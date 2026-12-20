const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildD2DBundleSnapshot,
  createUpdateServer,
} = require('../server/updateServer.cjs');
const {
  computeLocalBundleHash,
  isSafeRelativeBundlePath,
  markReleaseFailed,
  readActiveRelease,
  syncOtaUpdate,
  verifyAndMaterializeBundle,
} = require('../src/otaUpdater.cjs');
const {
  loadExternalConfig,
  saveExternalConfig,
  savePlaneConfig,
} = require('../src/storage.cjs');

function makeTempClientFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-ota-fixture-'));
  const srcDir = path.join(root, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'd2d-multimedia-launcher', version: '1.0.0' }), 'utf8');
  fs.writeFileSync(path.join(root, 'config.example.json'), JSON.stringify({ appTitle: 'D2D Multimedia', updateServerUrl: 'http://D2D-TestServer:3847' }), 'utf8');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ webhookUrl: 'https://discord.com/api/webhooks/999999999999999999/SECRET_DO_NOT_SERVE' }), 'utf8');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'main.js'), '// bootstrapper\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'otaUpdater.cjs'), '// updater\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'appMain.js'), 'module.exports = { startApp() { return "v1"; } };\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'preload.js'), '// preload v1\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'index.html'), '<html><body>v1</body></html>\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, 'renderer.js'), 'console.log("v1");\n', 'utf8');
  return root;
}

test('updateServer hanya melayani file aman d2d-client (tanpa config.json, .env, main.js, otaUpdater.cjs)', () => {
  const fixture = makeTempClientFixture();
  try {
    const snapshot = buildD2DBundleSnapshot(fixture);
    const paths = snapshot.files.map((f) => f.path);

    assert.equal(snapshot.app, 'd2d-multimedia');
    assert.ok(paths.includes('src/appMain.js'));
    assert.ok(paths.includes('src/preload.js'));
    assert.ok(paths.includes('src/index.html'));
    assert.ok(paths.includes('src/renderer.js'));
    assert.ok(paths.includes('config.example.json'));

    assert.ok(!paths.includes('config.json'));
    assert.ok(!paths.includes('.env'));
    assert.ok(!paths.includes('src/main.js'));
    assert.ok(!paths.includes('src/otaUpdater.cjs'));

    assert.equal(snapshot.bundleHash, computeLocalBundleHash(fixture));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('end-to-end OTA sync dari server ke client, deteksi live edit, dan auto-rollback hash rusak', async () => {
  const serverFixture = makeTempClientFixture();
  const bundledFixture = makeTempClientFixture();
  const otaRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-ota-appdata-'));

  // Simulasikan server memiliki versi lebih baru (v2) dibanding .exe bawaan (v1)
  fs.writeFileSync(path.join(serverFixture, 'src', 'renderer.js'), 'console.log("v2-server");\n', 'utf8');

  const server = createUpdateServer({
    clientRootDir: serverFixture,
    port: 0,
    host: '127.0.0.1',
    logger: { info() {}, error() {} },
  });

  try {
    const { port } = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Cek pertama -> mengunduh & memasang v2 ke %APPDATA%
    const first = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
    });
    assert.equal(first.ok, true);
    assert.equal(first.updated, true);
    assert.equal(first.serverReachable, true);

    const active = readActiveRelease(otaRootDir);
    assert.ok(active);
    assert.equal(active.bundleHash, first.currentHash);
    assert.equal(
      fs.readFileSync(path.join(active.releaseDir, 'src', 'renderer.js'), 'utf8'),
      'console.log("v2-server");\n'
    );

    // 2. Cek kedua tanpa perubahan -> upToDate
    const second = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
      currentRunningHash: active.bundleHash,
    });
    assert.equal(second.ok, true);
    assert.equal(second.updated, false);
    assert.equal(second.upToDate, true);

    // 3. Edit file UI saja (renderer.js) di PC server (v3) -> terdeteksi rendererOnly: true (bisa hot-reload instan!)
    fs.writeFileSync(path.join(serverFixture, 'src', 'renderer.js'), 'console.log("v3-live-edit");\n', 'utf8');
    const third = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
      currentRunningHash: active.bundleHash,
      currentRuntimeRootDir: active.releaseDir,
    });
    assert.equal(third.ok, true);
    assert.equal(third.updated, true);
    assert.equal(third.rendererOnly, true);
    assert.notEqual(third.currentHash, active.bundleHash);

    const activeV3 = readActiveRelease(otaRootDir);
    assert.equal(
      fs.readFileSync(path.join(activeV3.releaseDir, 'src', 'renderer.js'), 'utf8'),
      'console.log("v3-live-edit");\n'
    );

    // 3b. Edit file main process (appMain.js) -> terdeteksi rendererOnly: false (butuh relaunch)
    fs.writeFileSync(path.join(serverFixture, 'src', 'appMain.js'), 'module.exports = { startApp() { return "v3-main"; } };\n', 'utf8');
    const mainEdit = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
      currentRunningHash: activeV3.bundleHash,
      currentRuntimeRootDir: activeV3.releaseDir,
    });
    assert.equal(mainEdit.ok, true);
    assert.equal(mainEdit.updated, true);
    assert.equal(mainEdit.rendererOnly, false);

    // 4. Simulasi release gagal dimuat -> ditandai failed & tidak dipasang ulang sampai server diperbaiki
    markReleaseFailed(otaRootDir, mainEdit.currentHash, 'SyntaxError simulasi');
    assert.equal(readActiveRelease(otaRootDir), null);

    const blocked = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.updated, false);
    assert.match(blocked.error, /sebelumnya gagal dimuat/i);

    // 5. Server diperbaiki (v4) -> langsung pulih otomatis
    fs.writeFileSync(path.join(serverFixture, 'src', 'renderer.js'), 'console.log("v4-fixed");\n', 'utf8');
    const recovered = await syncOtaUpdate({
      serverUrls: [baseUrl],
      otaRootDir,
      bundledRootDir: bundledFixture,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.updated, true);
  } finally {
    await server.stop();
    fs.rmSync(serverFixture, { recursive: true, force: true });
    fs.rmSync(bundledFixture, { recursive: true, force: true });
    fs.rmSync(otaRootDir, { recursive: true, force: true });
  }
});

test('otaUpdater menolak path traversal, app lain, dan checksum korup', () => {
  assert.equal(isSafeRelativeBundlePath('src/renderer.js'), true);
  assert.equal(isSafeRelativeBundlePath('config.example.json'), true);
  assert.equal(isSafeRelativeBundlePath('../altair-launcher/src/main.js'), false);
  assert.equal(isSafeRelativeBundlePath('src/main.js'), false);
  assert.equal(isSafeRelativeBundlePath('config.json'), false);
  assert.equal(isSafeRelativeBundlePath('/etc/passwd'), false);

  const otaRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-ota-corrupt-'));
  try {
    assert.throws(() => verifyAndMaterializeBundle({
      schemaVersion: 1,
      app: 'altair-launcher',
      bundleHash: 'a'.repeat(64),
      files: [],
    }, otaRootDir), /bukan milik aplikasi D2D Multimedia/i);

    assert.throws(() => verifyAndMaterializeBundle({
      schemaVersion: 1,
      app: 'd2d-multimedia',
      bundleHash: 'a'.repeat(64),
      files: [
        {
          path: 'src/appMain.js',
          sha256: '0'.repeat(64),
          encoding: 'base64',
          content: Buffer.from('tampered').toString('base64'),
        },
      ],
    }, otaRootDir), /Checksum SHA-256 gagal/i);
  } finally {
    fs.rmSync(otaRootDir, { recursive: true, force: true });
  }
});

test('storage.cjs membaca dan mempertahankan updateServerUrl saat saveExternalConfig dan savePlaneConfig', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2d-cfg-ota-'));
  try {
    const examplePath = path.join(dir, 'config.example.json');
    fs.writeFileSync(examplePath, JSON.stringify({
      webhookUrl: 'https://discord.com/api/webhooks/ISI_WEBHOOK_ID/ISI_WEBHOOK_TOKEN',
      updateServerUrl: 'http://D2D-TestServer:3847',
      updateServerUrls: ['http://D2D-TestServer:3847', 'http://192.0.2.10:3847'],
    }), 'utf8');

    const savedWebhook = saveExternalConfig({
      webhookUrl: 'https://discord.com/api/webhooks/123456789012345678/testTokenXYZ',
      targetDir: dir,
      examplePath,
    });
    assert.equal(savedWebhook.config.updateServerUrl, 'http://d2d-testserver:3847');
    assert.deepEqual(savedWebhook.config.updateServerUrls, [
      'http://d2d-testserver:3847',
      'http://192.0.2.10:3847',
    ]);

    savePlaneConfig({
      apiKey: 'plane_api_test_123',
      targetDir: dir,
      existingConfigPath: savedWebhook.configPath,
      examplePath,
    });

    const loaded = loadExternalConfig({ searchDirs: [dir], examplePath });
    assert.equal(loaded.updateServerUrl, 'http://d2d-testserver:3847');
    assert.deepEqual(loaded.updateServerUrls, [
      'http://d2d-testserver:3847',
      'http://192.0.2.10:3847',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
