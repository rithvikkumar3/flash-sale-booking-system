import type { Logger } from 'pino';

export interface WorkerHandle {
  stop: () => Promise<void>;
}

export function startWorker(logger: Logger): Promise<WorkerHandle> {
  logger.info('Worker started (Phase 1 skeleton; jobs added in Phases 5-6)');

  return Promise.resolve({
    stop: () => {
      logger.info('Worker stopped');
      return Promise.resolve();
    },
  });
}
