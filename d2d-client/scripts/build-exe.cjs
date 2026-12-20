// Script build satu perintah untuk menghasilkan portable D2D-Multimedia.exe + config.example.json.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const distConfigPath = path.join(distDir, 'config.json');
const existingDistConfig = fs.existsSync(distConfigPath)
  ? fs.readFileSync(distConfigPath, 'utf8')
  : null;
const launcherNodeModules = path.resolve(rootDir, '..', 'altair-launcher', 'node_modules');

const localCli = path.join(rootDir, 'node_modules', 'electron-builder', 'cli.js');
const fallbackCli = path.join(launcherNodeModules, 'electron-builder', 'cli.js');
const builderCli = fs.existsSync(localCli) ? localCli : (fs.existsSync(fallbackCli) ? fallbackCli : null);

if (!builderCli) {
  console.error('electron-builder tidak ditemukan. Jalankan "npm install" di folder d2d-client terlebih dahulu.');
  process.exit(1);
}

const args = [builderCli, '--win', 'portable'];

// Jika d2d-client belum menjalankan npm install tetapi altair-launcher sudah memiliki Electron lokal,
// gunakan binary Electron lokal tersebut agar tidak perlu mengunduh ulang.
const localElectronDist = path.join(rootDir, 'node_modules', 'electron', 'dist');
const fallbackElectronDist = path.join(launcherNodeModules, 'electron', 'dist');
const fallbackElectronPkg = path.join(launcherNodeModules, 'electron', 'package.json');
if (!fs.existsSync(localElectronDist) && fs.existsSync(fallbackElectronDist) && fs.existsSync(fallbackElectronPkg)) {
  const electronVersion = JSON.parse(fs.readFileSync(fallbackElectronPkg, 'utf8')).version;
  args.push(`-c.electronDist=${fallbackElectronDist}`, `-c.electronVersion=${electronVersion}`);
}

console.log(`Membangun D2D-Multimedia.exe memakai ${builderCli}...`);
const result = spawnSync(process.execPath, args, {
  cwd: rootDir,
  stdio: 'inherit',
});

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

fs.mkdirSync(distDir, { recursive: true });
fs.copyFileSync(
  path.join(rootDir, 'config.example.json'),
  path.join(distDir, 'config.example.json')
);
if (existingDistConfig !== null && !fs.existsSync(distConfigPath)) {
  fs.writeFileSync(distConfigPath, existingDistConfig, 'utf8');
}

// Salin config ke folder win-unpacked (mode Fast Launch tanpa ekstraksi %TEMP% tiap buka)
const unpackedDir = path.join(distDir, 'win-unpacked');
if (fs.existsSync(unpackedDir)) {
  fs.copyFileSync(
    path.join(rootDir, 'config.example.json'),
    path.join(unpackedDir, 'config.example.json')
  );
  if (fs.existsSync(distConfigPath)) {
    fs.copyFileSync(distConfigPath, path.join(unpackedDir, 'config.json'));
  }
}

console.log('\nBuild selesai! File siap distribusi tersedia di:');
console.log(`- Fast Launch (<1 dtk, tanpa ekstrak %TEMP%): ${path.join(unpackedDir, 'D2D Multimedia.exe')}`);
console.log(`- Portable 1-File: ${path.join(distDir, 'D2D-Multimedia.exe')}`);
console.log(`- ${path.join(distDir, 'config.example.json')} (salin menjadi config.json dan isi webhookUrl)`);
