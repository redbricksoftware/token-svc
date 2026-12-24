import { Injectable, Logger } from '@nestjs/common';
import { MailService, SendMailParams } from './mail.service.js';

@Injectable()
export class LogMailerService extends MailService {
  private readonly logger = new Logger(LogMailerService.name);

  send(params: SendMailParams): Promise<void> {
    // Intentionally omit `body` — it commonly contains password-reset tokens
    // and other single-use secrets that must never enter application logs.
    this.logger.log(`MAIL → to=${params.to} subject="${params.subject}" (body omitted)`);
    return Promise.resolve();
  }
}
