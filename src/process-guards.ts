import { writeSync } from 'node:fs';
import { Writable } from 'node:stream';
import { AppLogger } from './shared/logger.js';

type ExitFn = (code: number) => void;
type LogFn = (message: string, meta: Record<string, unknown>) => void;

const defaultExit: ExitFn = (code) => process.exit(code);
const WRITE_WAIT_MS = 5_000;

export function writeAll(fd: number, chunk: Buffer, waitMs = WRITE_WAIT_MS): void {
  const until = Date.now() + waitMs;
  for (let at = 0; at < chunk.length; ) {
    try {
      at += writeSync(fd, chunk, at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN' || Date.now() > until) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

const stderr = new Writable({
  write(chunk: Buffer, _encoding, done) {
    writeAll(2, chunk);
    done();
  },
});
const fatal = new AppLogger({ service: 'token-svc', level: 'error', destination: stderr });
const defaultLog: LogFn = (message, meta) => fatal.error(message, meta);

export function logFatal(message: string, err: unknown): void {
  try {
    defaultLog(message, { err });
  } catch {
    writeAll(2, Buffer.from(`${message}: ${className(err)}, which could not be logged\n`));
  }
}

function className(err: unknown): string {
  try {
    return (err as object).constructor.name;
  } catch {
    return typeof err;
  }
}

function logAndExit(log: LogFn, exit: ExitFn, message: string, err: unknown): void {
  try {
    log(message, { err });
  } catch {
    writeAll(2, Buffer.from(`${message}: ${className(err)}, which could not be logged\n`));
  } finally {
    exit(1);
  }
}

export function makeUnhandledRejectionHandler(log: LogFn, exit: ExitFn) {
  return (reason: unknown): void => {
    logAndExit(log, exit, 'FATAL unhandledRejection — exiting(1) for orchestrator restart', reason);
  };
}

export function makeUncaughtExceptionHandler(log: LogFn, exit: ExitFn) {
  return (err: Error): void => {
    logAndExit(log, exit, 'FATAL uncaughtException — exiting(1) for orchestrator restart', err);
  };
}

export function installProcessGuards(opts?: { exit?: ExitFn; log?: LogFn }): void {
  const exit = opts?.exit ?? defaultExit;
  const log = opts?.log ?? defaultLog;
  process.on('unhandledRejection', makeUnhandledRejectionHandler(log, exit));
  process.on('uncaughtException', makeUncaughtExceptionHandler(log, exit));
}
