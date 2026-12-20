import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const SCRIPT_PATH = fileURLToPath(new URL('../../python/intent_router.py', import.meta.url));
const MAX_OUTPUT_CHARS = 32_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_LIMIT = 500;
const intentCache = new Map();

function cacheKey(payload) {
  return JSON.stringify({
    text: String(payload?.text ?? '').trim().toLowerCase(),
    referenced_text: String(payload?.referenced_text ?? '').trim().toLowerCase(),
    attachments: Array.isArray(payload?.attachments)
      ? payload.attachments.map((item) => typeof item === 'string' ? item : item?.name).filter(Boolean)
      : [],
  });
}

export function runIntentClassifier(payload, {
  pythonExecutable = config.pythonExecutable,
  timeoutMs = config.intentClassifierTimeoutMs,
} = {}) {
  const key = cacheKey(payload);
  const cached = intentCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(structuredClone(cached.value));
  }
  intentCache.delete(key);

  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable, [SCRIPT_PATH], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Python intent classifier melewati batas waktu ${timeoutMs} ms.`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_CHARS) {
        child.kill();
        finish(new Error('Output Python intent classifier melebihi batas ukuran.'));
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });

    child.on('error', (error) => {
      finish(new Error(`Python intent classifier tidak dapat dijalankan: ${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`Python intent classifier gagal (kode ${code}): ${stderr.trim() || 'tanpa detail error'}`));
        return;
      }
      try {
        const value = JSON.parse(stdout);
        intentCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
        while (intentCache.size > CACHE_LIMIT) {
          intentCache.delete(intentCache.keys().next().value);
        }
        finish(null, value);
      } catch (error) {
        finish(new Error(`Output Python intent classifier bukan JSON valid: ${error.message}`));
      }
    });

    child.stdin.on('error', (error) => {
      finish(new Error(`Gagal mengirim konteks ke Python intent classifier: ${error.message}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
