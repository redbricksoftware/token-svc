/**
 * Unit tests for streamCsvLines — the shared CSV-over-HTTP streaming loop used
 * by AdminCsvDownloadController (billing-export) and AdminUsageCsvController
 * (usage). Exercises backpressure, client-disconnect handling, and the
 * TOKSVC-PERF-003 residual idle-progress timeout, all against a minimal but
 * REAL EventEmitter standing in for http.ServerResponse.
 *
 * The backpressure/disconnect cases here were originally asserted against
 * AdminCsvDownloadController directly; they moved here when the controller's
 * loop was extracted into this shared helper so a second consumer
 * (AdminUsageCsvController) wouldn't have to duplicate — or re-prove — the
 * same generic streaming behavior.
 */
import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { streamCsvLines } from './csv-http-stream.js';

/**
 * A minimal but REAL EventEmitter standing in for http.ServerResponse. It
 * needs genuine 'close'/'drain' event semantics because streamCsvLines calls
 * `once(res, 'drain', { signal })`, which subscribes via
 * `res.on(...)`/`res.removeListener(...)` internally — a bare jest.fn() mock
 * that never emits real events would not satisfy that contract.
 */
class FakeResponse extends EventEmitter {
  destroyed = false;
  setHeader = jest.fn();
  end = jest.fn();
  private writeReturns: boolean[] = [];
  write = jest.fn((_line: string): boolean => (this.writeReturns.length > 0 ? this.writeReturns.shift()! : true));
  // Mirrors http.ServerResponse.destroy(): marks destroyed and emits 'close'.
  // Real Node defers the 'close' emission to the next tick; this fake emits
  // synchronously, which is an equivalent simplification for what these tests
  // assert (the *fact* the wait unblocks, not its microtask timing).
  destroy = jest.fn((_err?: Error): this => {
    this.destroyed = true;
    this.emit('close');
    return this;
  });
  /** Queue the return value(s) for the next call(s) to write(). */
  queueWriteResult(...values: boolean[]): void {
    this.writeReturns.push(...values);
  }
}

function makeCleanupTrackingLines(chunks: string[], onCleanup: () => void) {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async function* () {
    try {
      for (const c of chunks) yield c;
    } finally {
      onCleanup();
    }
  };
}

/** Poll until the fake response has recorded at least `count` write() calls. */
async function waitForWrites(res: FakeResponse, count: number): Promise<void> {
  while (res.write.mock.calls.length < count) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('streamCsvLines', () => {
  beforeEach(() => {
    // setImmediate stays real so waitForWrites's polling loop above still
    // ticks; only setTimeout/clearTimeout (the idle-timer machinery) are faked.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('writes every line and calls end() when nothing ever backpressures', async () => {
    const res = new FakeResponse();
    // eslint-disable-next-line @typescript-eslint/require-await
    const lines = (async function* () {
      yield 'a,b,c\n';
    })();

    await streamCsvLines(res as unknown as Response, lines);

    expect(res.write).toHaveBeenCalledWith('a,b,c\n');
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.destroy).not.toHaveBeenCalled();
  });

  describe('backpressure / disconnect handling (TOKSVC-PERF-003/004)', () => {
    it('waits for drain and resumes writing when backpressure clears normally', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false); // first write backpressures

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n'], cleanup)());
      await waitForWrites(res, 1);
      res.emit('drain');
      await promise;

      expect(res.write).toHaveBeenCalledTimes(2);
      expect(res.write).toHaveBeenNthCalledWith(1, 'a\n');
      expect(res.write).toHaveBeenNthCalledWith(2, 'b\n');
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('stops writing and releases the source stream when the client disconnects mid-backpressure instead of hanging', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false); // first write backpressures — 'drain' will never come

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n', 'c\n'], cleanup)());
      await waitForWrites(res, 1);
      res.destroyed = true;
      res.emit('close');
      await promise; // must resolve — this is the assertion that the handler no longer hangs forever

      expect(res.write).toHaveBeenCalledTimes(1); // never resumed past the disconnect
      expect(res.end).not.toHaveBeenCalled(); // already-destroyed socket — end() would throw
      expect(cleanup).toHaveBeenCalledTimes(1); // generator's finally ran — pg cursor released, not leaked
    });

    it('treats a response "error" during backpressure the same as a disconnect', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false);

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n'], cleanup)());
      await waitForWrites(res, 1);
      res.destroyed = true;
      res.emit('error', new Error('socket hang up'));
      await promise;

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('breaks immediately without writing when the response is already destroyed', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.destroyed = true;

      await streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n'], cleanup)());

      expect(res.write).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
      expect(cleanup).toHaveBeenCalledTimes(1);
    });
  });

  describe('idle-progress timeout (TOKSVC-PERF-003 residual)', () => {
    it('destroys the response and releases the source stream when no write makes progress within idleTimeoutMs', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false); // backpressures on the first write; 'drain' never comes on its own

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n'], cleanup)(), { idleTimeoutMs: 5000 });
      await waitForWrites(res, 1);
      jest.advanceTimersByTime(5000);
      await promise; // must resolve — a stalled-but-never-disconnecting client no longer hangs forever

      expect(res.destroy).toHaveBeenCalledTimes(1);
      expect(res.write).toHaveBeenCalledTimes(1); // never resumed past the stall
      expect(res.end).not.toHaveBeenCalled(); // already-destroyed — end() would throw
      expect(cleanup).toHaveBeenCalledTimes(1); // generator's finally ran — pg cursor released, not leaked
    });

    it('resets the idle timer on every write/drain, so a steadily-progressing stream never times out even though its total duration exceeds idleTimeoutMs', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false, false); // first two writes backpressure; third succeeds immediately

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n', 'b\n', 'c\n'], cleanup)(), { idleTimeoutMs: 1000 });

      await waitForWrites(res, 1);
      jest.advanceTimersByTime(900); // just under the timeout
      res.emit('drain'); // progress — resets the clock
      await waitForWrites(res, 2);
      jest.advanceTimersByTime(900); // under the timeout again — 900+900 > 1000 if the clock hadn't reset
      res.emit('drain');

      await promise;
      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.write).toHaveBeenCalledTimes(3);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('idleTimeoutMs=0 disables the guard entirely', async () => {
      const cleanup = jest.fn();
      const res = new FakeResponse();
      res.queueWriteResult(false); // backpressures forever until the test drains it

      const promise = streamCsvLines(res as unknown as Response, makeCleanupTrackingLines(['a\n'], cleanup)(), { idleTimeoutMs: 0 });
      await waitForWrites(res, 1);
      jest.advanceTimersByTime(10 * 60 * 1000); // 10 minutes — long past any real-world idle bound
      expect(res.destroy).not.toHaveBeenCalled();

      // Finish cleanly so the test doesn't leave a dangling promise/handle.
      res.emit('drain');
      await promise;
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('idleTimeoutMs left undefined behaves the same as 0 (guard off by default)', async () => {
      const res = new FakeResponse();
      res.queueWriteResult(false);

      const promise = streamCsvLines(
        res as unknown as Response,
        // eslint-disable-next-line @typescript-eslint/require-await
        (async function* () {
          yield 'a\n';
        })(),
      );
      await waitForWrites(res, 1);
      jest.advanceTimersByTime(10 * 60 * 1000);
      expect(res.destroy).not.toHaveBeenCalled();

      res.emit('drain');
      await promise;
    });
  });
});
