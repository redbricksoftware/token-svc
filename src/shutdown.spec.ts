import { Logger } from '@nestjs/common';
import { enableShutdown, SHUTDOWN_LIMIT_MS } from './shutdown.js';

type Listener = (signal: NodeJS.Signals) => void;
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
const listeners = (signal: NodeJS.Signals) => process.rawListeners(signal) as Listener[];

describe('enableShutdown (token-svc-904-05)', () => {
  const enableShutdownHooks = jest.fn();
  const exit = jest.fn();
  let added: Record<(typeof SIGNALS)[number], Listener[]>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const before = SIGNALS.map(listeners);
    enableShutdown({ enableShutdownHooks } as never, exit);
    added = { SIGTERM: [], SIGINT: [] };
    SIGNALS.forEach((s, i) => (added[s] = listeners(s).filter((l) => !before[i].includes(l))));
  });

  afterEach(() => {
    SIGNALS.forEach((s) => added[s].forEach((l) => process.removeListener(s, l)));
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('closes the app through the shutdown hooks of Nest', () => {
    expect(enableShutdownHooks).toHaveBeenCalledTimes(1);
  });

  it('does not limit an app that nobody stops', () => {
    jest.advanceTimersByTime(10 * SHUTDOWN_LIMIT_MS);
    expect(exit).not.toHaveBeenCalled();
  });

  it.each(SIGNALS)('ends a process that is still closing long after %s, before it is killed', (signal) => {
    added[signal].forEach((l) => l(signal));
    jest.advanceTimersByTime(SHUTDOWN_LIMIT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(SHUTDOWN_LIMIT_MS).toBeLessThan(30_000);
  });
});
