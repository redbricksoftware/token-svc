import { createOtelShutdownHandler } from './otel-shutdown.js';

describe('createOtelShutdownHandler', () => {
  it('runs the SDK flush at most once across repeated signals', () => {
    const shutdownFn = jest.fn().mockResolvedValue(undefined);
    const handler = createOtelShutdownHandler(shutdownFn, () => {});
    handler();
    handler();
    expect(shutdownFn).toHaveBeenCalledTimes(1);
  });

  it('logs a single one-line warning (code + message) when the flush rejects', async () => {
    const err = Object.assign(new Error('No connection established'), { code: 14 });
    const shutdownFn = jest.fn().mockRejectedValue(err);
    const warn = jest.fn();
    const handler = createOtelShutdownHandler(shutdownFn, warn);

    handler();
    await new Promise((resolve) => setImmediate(resolve)); // let the rejection settle

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shutdown flush failed'), { code: 14, detail: 'No connection established' });
  });
});
