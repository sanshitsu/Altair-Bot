import { performance } from 'node:perf_hooks';
import { logger } from './logger.js';

const roundMs = (value) => Math.round(value * 10) / 10;

export function createRequestTiming({ requestId, kind, startedAt = performance.now() }) {
  const stages = [];
  const metrics = {};
  let finished = false;

  return {
    start() {
      return performance.now();
    },

    elapsed() {
      return Math.max(0, performance.now() - startedAt);
    },

    record(stage, stageStartedAt) {
      if (finished || !Number.isFinite(stageStartedAt)) return;
      stages.push({ stage, ms: Math.max(0, performance.now() - stageStartedAt) });
    },

    metric(name, value) {
      if (finished || !Number.isFinite(value)) return;
      metrics[name] = roundMs(value);
    },

    finish(extra = {}) {
      if (finished) return;
      finished = true;
      const totalMs = Math.max(0, performance.now() - startedAt);
      logger.info('Pengukuran request selesai', {
        requestId,
        kind,
        totalMs: roundMs(totalMs),
        stages: stages.map(({ stage, ms }) => ({
          stage,
          ms: roundMs(ms),
          percent: totalMs > 0 ? roundMs((ms / totalMs) * 100) : 0,
        })),
        metrics,
        ...extra,
      });
    },
  };
}
