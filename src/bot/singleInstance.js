import fs from 'node:fs';
import { PID_FILE } from '../paths.js';
import { isAltairProcess, isPidAlive } from '../utils/process.js';

const EMPTY_PID_FILE_GRACE_MS = 5000;

/**
 * Membaca PID dari file penanda. Mengembalikan null jika tidak ada / tidak valid.
 *
 * @param {string} [file]
 * @returns {number | null}
 */
export function readPidFile(file = PID_FILE) {
  try {
    const raw = fs.readFileSync(file, 'utf-8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readPidRaw(file) {
  try {
    return fs.readFileSync(file, 'utf-8').trim();
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function removeIfUnchanged(file, observedValue) {
  try {
    if (readPidRaw(file) !== observedValue) return false;
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

function writePidExclusive(file, pid) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'wx');
    fs.writeFileSync(descriptor, String(pid), 'utf-8');
    fs.fsyncSync(descriptor);
    return { ok: true, unverifiedPid: null };
  } catch (error) {
    if (error?.code === 'EEXIST') return { ok: false, alreadyExists: true };
    return { ok: false, writeError: error.message };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function existingOwner(raw, pid) {
  const existingPid = Number.parseInt(raw, 10);
  if (!Number.isInteger(existingPid) || existingPid <= 0 || existingPid === pid || !isPidAlive(existingPid)) {
    return null;
  }

  const verified = isAltairProcess(existingPid);
  if (verified === false) return null;
  return {
    ok: false,
    existingPid,
    ...(verified === null ? { unverifiedPid: existingPid } : {}),
  };
}

/**
 * Menjamin hanya ada satu Altair yang berjalan (mencegah balasan ganda di Discord).
 *
 * @param {{ pidFile?: string, pid?: number }} [options]
 * @returns {{ ok: boolean, existingPid?: number, unverifiedPid?: number | null, writeError?: string }}
 */
export function acquireSingleInstance({ pidFile = PID_FILE, pid = process.pid } = {}) {
  try {
    const raw = readPidRaw(pidFile);
    if (raw !== null) {
      if (raw === '') {
        const ageMs = Date.now() - fs.statSync(pidFile).mtimeMs;
        if (ageMs < EMPTY_PID_FILE_GRACE_MS) {
          return { ok: false, writeError: 'PID file sedang ditulis oleh proses Altair lain.' };
        }
      }
      const owner = existingOwner(raw, pid);
      if (owner) return owner;
      if (Number.parseInt(raw, 10) === pid) return { ok: true, unverifiedPid: null };
      removeIfUnchanged(pidFile, raw);
    }

    const result = writePidExclusive(pidFile, pid);
    if (result.ok) return result;
    if (result.writeError) return result;

    const racedRaw = readPidRaw(pidFile);
    if (racedRaw !== null) {
      if (!racedRaw) {
        return { ok: false, writeError: 'PID file sedang ditulis oleh proses Altair lain.' };
      }
      const owner = existingOwner(racedRaw, pid);
      if (owner) return owner;
      if (Number.parseInt(racedRaw, 10) === pid) return { ok: true, unverifiedPid: null };
      if (!removeIfUnchanged(pidFile, racedRaw)) {
        return { ok: false, writeError: 'PID file berubah saat proses Altair lain mulai.' };
      }

      const retry = writePidExclusive(pidFile, pid);
      if (retry.ok || retry.writeError) return retry;
      const currentPid = readPidFile(pidFile);
      return currentPid
        ? { ok: false, existingPid: currentPid }
        : { ok: false, writeError: 'Tidak dapat memperoleh lock PID Altair.' };
    }

    return { ok: false, writeError: 'PID file tidak dapat dibaca setelah gagal dibuat.' };
  } catch (error) {
    return { ok: false, writeError: error.message };
  }
}

/**
 * Menghapus file PID hanya jika isinya masih milik proses ini.
 *
 * @param {{ pidFile?: string, pid?: number }} [options]
 */
export function releaseSingleInstance({ pidFile = PID_FILE, pid = process.pid } = {}) {
  try {
    if (readPidFile(pidFile) === pid) {
      fs.unlinkSync(pidFile);
    }
  } catch {
    /* abaikan */
  }
}
