import { once } from 'node:events';
import { Logger } from '@nestjs/common';
import type { Response } from 'express';
import { parsePositiveIntEnv } from './env-int.helper.js';

const logger = new Logger('CsvHttpStream');

/** TOKSVC-PERF-003 residual default — see resolveCsvIdleTimeoutMs() below. */
const DEFAULT_CSV_STREAM_IDLE_TIMEOUT_MS = 60_000;

/**
 * Resolve CSV_STREAM_IDLE_TIMEOUT_MS. Centralized here (rather than duplicated
 * per-controller) because every CSV streaming route shares the same env var
 * and default.
 */
export function resolveCsvIdleTimeoutMs(): number {
  return parsePositiveIntEnv('CSV_STREAM_IDLE_TIMEOUT_MS', DEFAULT_CSV_STREAM_IDLE_TIMEOUT_MS);
}

export interface CsvHttpStreamOptions {
  /**
   * Idle-progress timeout in ms. Reset on every successful write() (immediate
   * or post-'drain'); if it elapses with no progress, the response is
   * destroyed and iteration stops. 0/undefined disables the guard.
   */
  idleTimeoutMs?: number;
}

/**
 * Streams every string yielded by `lines` to `res`, honoring backpressure via
 * 'drain', breaking early on client disconnect ('close'/'error'), and — the
 * TOKSVC-PERF-003 residual — enforcing a bounded idle-progress timeout.
 *
 * The original fix (dd90229) closed the "client disconnects mid-backpressure"
 * hang by racing the drain wait against 'close'/'error'. It left one gap: a
 * client that keeps the TCP connection open but never reads (or reads too
 * slowly to ever drain the buffer) never fires 'close'/'error' either, so the
 * old loop — and the pg cursor `lines`'s `finally` block holds open — could
 * still be pinned forever. The idle timer below bounds that case by force-
 * destroying `res` (which DOES emit 'close') once no write has made forward
 * progress within `idleTimeoutMs`.
 *
 * Any early exit (disconnect, idle timeout) breaks out of the for-await loop
 * so `lines`'s `finally` runs — releasing e.g. a pg cursor — instead of
 * leaking it.
 *
 * Shared by AdminCsvDownloadController (billing-export) and
 * AdminUsageCsvController (usage) — both stream a pg-cursor-backed CSV over
 * this exact shape; keeping it in one place means a future fix only lands once.
 */
export async function streamCsvLines(res: Response, lines: AsyncIterable<string>, opts: CsvHttpStreamOptions = {}): Promise<void> {
  const idleTimeoutMs = opts.idleTimeoutMs ?? 0;
  let idleTimer: NodeJS.Timeout | undefined;

  const clearIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const armIdleTimer = (): void => {
    if (!idleTimeoutMs) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      logger.warn(`CSV stream idle for ${idleTimeoutMs}ms with no write progress — destroying the response and releasing the source stream.`);
      if (!res.destroyed) res.destroy(new Error(`csv stream idle timeout (${idleTimeoutMs}ms)`));
    }, idleTimeoutMs);
  };

  try {
    armIdleTimer(); // starts the progress clock before the first write attempt too
    for await (const line of lines) {
      if (res.destroyed) break;
      if (res.write(line)) {
        armIdleTimer(); // wrote without backpressure — progress made, reset the clock
        continue;
      }

      // Backpressure: wait for the socket to drain, but race it against the
      // client disconnecting. A bare `res.once('drain', resolve)` never settles
      // once the client is gone — 'drain' cannot fire on a dead socket — which
      // would suspend this handler (and the source generator's `finally` block)
      // forever, pinning a pooled resource until process restart
      // (TOKSVC-PERF-003/004). The idle timer above closes the remaining gap:
      // a client that neither disconnects nor drains still gets bounded, since
      // the timer's res.destroy() call emits 'close' and unblocks the wait below.
      const abort = new AbortController();
      const onDisconnect = () => abort.abort();
      res.once('close', onDisconnect);
      res.once('error', onDisconnect);
      try {
        await once(res, 'drain', { signal: abort.signal });
        armIdleTimer(); // drain finally happened — progress made, reset the clock
      } catch {
        // Disconnected mid-backpressure (or idle-timed-out, or the wait itself
        // failed) — stop writing. Breaking out of the for-await calls the
        // source generator's `return()`, which runs its `finally` and destroys
        // the pg cursor instead of leaking it.
        break;
      } finally {
        res.off('close', onDisconnect);
        res.off('error', onDisconnect);
      }
    }
  } finally {
    clearIdleTimer();
  }
  // A client that disconnected (or was idle-timed-out) mid-stream already
  // destroyed the response — calling end() on it would throw.
  if (!res.destroyed) res.end();
}
