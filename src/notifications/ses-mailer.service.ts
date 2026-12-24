import { Injectable, Logger } from '@nestjs/common';
import { SendEmailCommand, SendEmailCommandInput, SESClient } from '@aws-sdk/client-ses';
import { MailService, SendMailParams } from './mail.service.js';
import { stripCrLf } from './safe-mail-text.helper.js';

/**
 * TOK-BUG-006: real SES transport for MailService. Port of svc's
 * `mail/sesMailer.service.ts`, trimmed to token-svc's simpler contract — the
 * abstract `MailService.send({to,subject,body})` has no template method here
 * (token-svc's two mail callers, IntegrityCheckService's ops drift alert and
 * BillingDeliveryService's customer failure notice, are both plain text) —
 * so this ships a single Text part, same as svc's `send()`.
 *
 * Credentials resolve from the default AWS provider chain (IAM role) —
 * deliberately no `credentials:` override, no long-lived keys stored anywhere.
 */
@Injectable()
export class SesMailerService extends MailService {
  private readonly logger = new Logger(SesMailerService.name);
  private readonly client: SESClient;
  private readonly fromAddress: string;

  constructor() {
    super();
    const region = process.env.AWS_REGION;
    if (!region) {
      throw new Error("SesMailerService: AWS_REGION must be set when MAILER_PROVIDER='ses'.");
    }
    const fromAddress = process.env.MAIL_FROM_ADDRESS;
    if (!fromAddress) {
      throw new Error("SesMailerService: MAIL_FROM_ADDRESS must be set when MAILER_PROVIDER='ses'.");
    }
    this.fromAddress = fromAddress;
    this.client = new SESClient({ region });
  }

  async send(params: SendMailParams): Promise<void> {
    const input: SendEmailCommandInput = {
      Source: this.fromAddress,
      Destination: { ToAddresses: [stripCrLf(params.to)] },
      Message: {
        Subject: { Data: stripCrLf(params.subject), Charset: 'UTF-8' },
        // Intentionally the only body part — token-svc's two mail callers
        // (integrity-drift ops alert, billing-export-failure customer notice)
        // compose plain text only; no HTML template layer exists here.
        Body: { Text: { Data: params.body, Charset: 'UTF-8' } },
      },
    };

    this.logger.debug(`Sending SES email to=${params.to}`);
    try {
      await this.client.send(new SendEmailCommand(input));
    } catch (err) {
      this.logger.error(`SES send failed for to=${params.to}: ${err instanceof Error ? err.message : 'unknown error'}`);
      throw err;
    }
  }
}
