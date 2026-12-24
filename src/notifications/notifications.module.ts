import { Module } from '@nestjs/common';
import { LogMailerService } from './log-mailer.service.js';
import { MailService } from './mail.service.js';
import { SesMailerService } from './ses-mailer.service.js';

@Module({
  providers: [
    {
      provide: MailService,
      useFactory: (): MailService => {
        const provider = (process.env.MAILER_PROVIDER ?? 'log').toLowerCase().trim();
        switch (provider) {
          case 'log':
            return new LogMailerService();
          // TOK-BUG-006: real transport — was "not implemented" (silent no-op
          // in production for the ops integrity-drift alert + the customer-
          // facing billing-export-failure email). See ses-mailer.service.ts.
          case 'ses':
            return new SesMailerService();
          // Future: case 'smtp': return new SmtpMailerService(...);
          default:
            throw new Error(`MAILER_PROVIDER='${provider}' is not implemented. Supported: 'log', 'ses'.`);
        }
      },
    },
  ],
  exports: [MailService],
})
export class NotificationsModule {}
