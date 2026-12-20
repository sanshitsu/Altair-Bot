export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Jeda singkat dengan jitter agar retry dari banyak permintaan tidak serempak. */
export function jitter(baseMs) {
  return Math.round(baseMs + Math.random() * baseMs);
}

/**
 * Menunggu `promise`, tetapi langsung gagal jika `signal` dibatalkan.
 * Menjamin Altair tidak menunggu tanpa batas walaupun SDK mengabaikan AbortSignal.
 * Penolakan lambat dari promise yang kalah ditelan agar tidak menjadi unhandled rejection.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
export function raceWithAbort(promise, signal) {
  if (!signal) return promise;

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const error = new Error('Operasi dibatalkan karena melewati batas waktu');
      error.name = 'AbortError';
      reject(error);
    };

    if (signal.aborted) {
      promise.catch(() => {});
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}
