import { spawn } from 'node:child_process';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stopBot } from './stop.js';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENTRY_FILE = fileURLToPath(new URL('../src/index.js', import.meta.url));
const activeProcesses = new Map();

function runProcess(mode, args) {
  const child = spawn(process.execPath, args, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });
  activeProcesses.set(mode, child);

  child.once('error', (err) => {
    activeProcesses.delete(mode);
    console.error(`Gagal menjalankan mode ${mode}: ${err.message}`);
  });
  child.once('exit', (code, signal) => {
    activeProcesses.delete(mode);
    console.log(`Mode ${mode} berhenti${signal ? ` karena ${signal}` : ` (kode ${code ?? 0})`}.`);
  });
}

async function askChoice() {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    return (await terminal.question('\nPilih Aktif/Stop/Dev/Exit [1-4]: ')).trim();
  } finally {
    terminal.close();
  }
}

function hasActiveProcess() {
  return [...activeProcesses.values()].some((child) => child.exitCode === null && child.signalCode === null);
}

async function stopDevProcess() {
  const child = activeProcesses.get('dev');
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
}

async function main() {
  console.log('Altair — Pengelola Terminal');
  console.log('1. Aktif  | jalankan bot normal');
  console.log('2. Stop   | hentikan bot yang berjalan');
  console.log('3. Dev    | jalankan mode watch');
  console.log('4. Exit   | tutup menu');

  let running = true;
  while (running) {
    const choice = await askChoice();
    switch (choice) {
      case '1':
        if (hasActiveProcess()) {
          console.log('Altair sudah dijalankan dari menu ini.');
          break;
        }
        runProcess('aktif', [ENTRY_FILE]);
        break;
      case '2':
        await stopDevProcess();
        stopBot();
        break;
      case '3':
        if (hasActiveProcess()) {
          console.log('Hentikan proses Altair yang aktif sebelum memilih mode Dev.');
          break;
        }
        runProcess('dev', ['--watch', ENTRY_FILE]);
        break;
      case '4':
        if (activeProcesses.has('dev')) {
          await stopDevProcess();
          stopBot();
        }
        running = false;
        break;
      default:
        console.log('Pilihan tidak dikenal. Masukkan 1, 2, 3, atau 4.');
    }
  }

  for (const child of activeProcesses.values()) child.unref();
}

main().catch((err) => {
  console.error(`Menu pengelola Altair gagal: ${err.message}`);
  process.exitCode = 1;
});
