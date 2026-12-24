import { Test } from '@nestjs/testing';
import { LogMailerService } from './log-mailer.service.js';
import { MailService } from './mail.service.js';
import { NotificationsModule } from './notifications.module.js';
import { SesMailerService } from './ses-mailer.service.js';

describe('NotificationsModule', () => {
  const original = process.env.MAILER_PROVIDER;
  const originalRegion = process.env.AWS_REGION;
  const originalFrom = process.env.MAIL_FROM_ADDRESS;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.MAILER_PROVIDER;
    } else {
      process.env.MAILER_PROVIDER = original;
    }
    if (originalRegion === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = originalRegion;
    if (originalFrom === undefined) delete process.env.MAIL_FROM_ADDRESS;
    else process.env.MAIL_FROM_ADDRESS = originalFrom;
  });

  it('provides LogMailerService when MAILER_PROVIDER is unset', async () => {
    delete process.env.MAILER_PROVIDER;
    const module = await Test.createTestingModule({ imports: [NotificationsModule] }).compile();
    expect(module.get(MailService)).toBeInstanceOf(LogMailerService);
  });

  it("provides LogMailerService when MAILER_PROVIDER='log'", async () => {
    process.env.MAILER_PROVIDER = 'log';
    const module = await Test.createTestingModule({ imports: [NotificationsModule] }).compile();
    expect(module.get(MailService)).toBeInstanceOf(LogMailerService);
  });

  it("throws when MAILER_PROVIDER='unsupported'", async () => {
    process.env.MAILER_PROVIDER = 'unsupported';
    await expect(Test.createTestingModule({ imports: [NotificationsModule] }).compile()).rejects.toThrow(/MAILER_PROVIDER='unsupported' is not implemented/);
  });

  // TOK-BUG-006
  it("provides SesMailerService when MAILER_PROVIDER='ses' and its required env is set", async () => {
    process.env.MAILER_PROVIDER = 'ses';
    process.env.AWS_REGION = 'us-east-1';
    process.env.MAIL_FROM_ADDRESS = 'noreply@kineticflux.com';
    const module = await Test.createTestingModule({ imports: [NotificationsModule] }).compile();
    expect(module.get(MailService)).toBeInstanceOf(SesMailerService);
  });

  it("MAILER_PROVIDER='ses' still throws (via SesMailerService's own ctor guard) when AWS_REGION is unset", async () => {
    process.env.MAILER_PROVIDER = 'ses';
    delete process.env.AWS_REGION;
    process.env.MAIL_FROM_ADDRESS = 'noreply@kineticflux.com';
    await expect(Test.createTestingModule({ imports: [NotificationsModule] }).compile()).rejects.toThrow(/AWS_REGION/);
  });
});
