import { Logger, type INestApplication } from '@nestjs/common';

/** The orchestrator kills the process 30 s after SIGTERM, without a word in the log. */
export const SHUTDOWN_LIMIT_MS = 25_000;

/**
 * SIGTERM and SIGINT close the app, and end the process when that takes too long.
 * A Redis that accepts connections but no longer answers holds up the closing of
 * BullMQ's queues and worker for as long as it hangs, and BullMQ has no limit for
 * it. A job that is cut off by this is taken up again by another worker.
 */
export function enableShutdown(app: Pick<INestApplication, 'enableShutdownHooks'>, exit: (code: number) => void = (code) => process.exit(code)): void {
  app.enableShutdownHooks();
  let started = false;
  const limit = (signal: NodeJS.Signals): void => {
    if (started) return;
    started = true;
    setTimeout(() => {
      new Logger('Shutdown').error(`still closing ${SHUTDOWN_LIMIT_MS / 1000} s after ${signal}, giving up`);
      exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
  };
  process.once('SIGTERM', limit);
  process.once('SIGINT', limit);
}
