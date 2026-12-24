import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeUnhandledRejectionHandler, makeUncaughtExceptionHandler } from './process-guards.js';

describe('process guards', () => {
  it('unhandledRejection handler logs once (the error) then exits(1)', () => {
    const exit = jest.fn();
    const log = jest.fn();
    const handler = makeUnhandledRejectionHandler(log, exit);

    const err = Object.assign(new Error('boom'), { code: 14 });
    handler(err);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unhandledRejection'), { err });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('uncaughtException handler logs then exits(1)', () => {
    const exit = jest.fn();
    const log = jest.fn();
    const handler = makeUncaughtExceptionHandler(log, exit);

    const err = new Error('kaboom');
    handler(err);

    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('uncaughtException'), { err });
  });

  it.each([makeUnhandledRejectionHandler, makeUncaughtExceptionHandler])('ends with 1 also when the error cannot be logged', (make) => {
    const exit = jest.fn();
    const written = jest.spyOn(process.stderr, 'write');
    const log = () => {
      throw new TypeError('Cannot add property');
    };
    make(log, exit)(new RangeError('a value'));
    written.mockRestore();
    expect(exit).toHaveBeenCalledWith(1);
  });
});

/** In a process of its own, whose reader begins late: a pipe holds 64 KB. */
describe('process guards in a process', () => {
  const GUARDS = fileURLToPath(new URL('../dist/process-guards.js', import.meta.url));
  // Node leaves the types out by itself.
  const end = (script: string) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `const { installProcessGuards } = await import(${JSON.stringify(GUARDS)}); installProcessGuards(); ${script}`], {
        env: { PATH: process.env.PATH, NODE_ENV: 'production' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString())).pause();
      setTimeout(() => child.stderr.resume(), 1_500).unref();
      child.on('close', (code) => resolve({ code, stderr }));
    });
  const cases = [
    ['uncaught', (error: string) => `setTimeout(() => { throw ${error}; }, 1);`],
    ['rejected', (error: string) => `Promise.reject(${error});`],
  ] as const;

  it.each(cases)(
    'has all of a long line out before it ends (%s)',
    async (_what, fail) => {
      const { code, stderr } = await end(fail(`new Error('x'.repeat(300_000) + 'END')`));
      expect(code).toBe(1);
      expect(stderr).toContain('FATAL');
      expect(stderr).toMatch(/xEND/);
    },
    20_000,
  );

  it.each(cases)(
    'names the class of an error that the logger cannot take (%s)',
    async (_what, fail) => {
      const { code, stderr } = await end(fail(`Object.defineProperty(new RangeError('secret-value'), 'stack', { get() { throw new Error('no'); } })`));
      expect(code).toBe(1);
      expect(stderr).toMatch(/FATAL.*RangeError/s);
      expect(stderr).not.toContain('secret-value');
    },
    20_000,
  );
});
