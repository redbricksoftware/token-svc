import { Logger } from '@nestjs/common';
import { LogMailerService } from './log-mailer.service.js';

describe('LogMailerService', () => {
  let svc: LogMailerService;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    svc = new LogMailerService();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('logs to and subject but NEVER body', async () => {
    await svc.send({
      to: 'foo@bar.com',
      subject: 'Reset',
      body: 'SECRET-RESET-TOKEN-12345',
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = (logSpy.mock.calls[0] as unknown[])[0] as string;
    expect(logged).toContain('to=foo@bar.com');
    expect(logged).toContain('Reset');
    expect(logged).not.toContain('SECRET-RESET-TOKEN-12345');
    expect(logged).not.toContain('body=');
  });
});
