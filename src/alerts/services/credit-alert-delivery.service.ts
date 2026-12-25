import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DeliverCreditAlertJob } from '../../jobs/job-payloads.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { fetchPinned } from '../../shared/fetch-pinned.js';
import { parsePositiveIntEnv } from '../../shared/env-int.helper.js';
import { safeOrgName } from '../../notifications/safe-mail-text.helper.js';
import { MailService } from '../../notifications/mail.service.js';
import { deriveCreditAlertEventId } from '../../shared/billing-event-id.helper.js';
import { signedWebhookHeaders } from '../../shared/signed-webhook-headers.helper.js';
import { CreditAlertState, OVERAGE_CLOSED } from '../entities/credit-alert-state.entity.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

interface CreditAlertWebhookPayload {
  [key: string]: unknown;
  orgId: string;
  periodKey: string;
  thresholdKind: string;
  spentCredits: string;
  allotmentCredits: string;
  percent?: number;
}

/**
 * Delivers fired credit threshold alerts via:
 *  1. Optional HMAC-signed org webhook (`org.alertWebhookUrl`, SSRF-pinned via `fetchPinned`).
 *  2. Best-effort email to `org.emailRecipients` via `MailService`.
 */
@Injectable()
export class CreditAlertDeliveryService {
  private readonly logger = new Logger(CreditAlertDeliveryService.name);

  constructor(
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(CreditAlertState) private readonly stateRepo: Repository<CreditAlertState>,
    private readonly mail: MailService,
  ) {}

  async deliver(job: DeliverCreditAlertJob, attempt = 1): Promise<void> {
    const org = await this.orgRepo.findOne({ where: { id: job.orgId } });
    if (!org) throw new Error(`Organization ${job.orgId} not found`);

    const payload: CreditAlertWebhookPayload = {
      orgId: job.orgId,
      periodKey: job.periodKey,
      thresholdKind: job.thresholdKind,
      spentCredits: job.spentCredits,
      allotmentCredits: job.allotmentCredits,
      percent: job.percent,
    };
    const eventId = deriveCreditAlertEventId(job.orgId, job.periodKey, job.thresholdKind);
    const key = { orgId: job.orgId, periodKey: job.periodKey, thresholdKind: job.thresholdKind };
    const state = await this.stateRepo.findOne({ where: key });

    if (org.alertWebhookUrl && job.thresholdKind !== OVERAGE_CLOSED && state?.webhookDeliveredAt == null) {
      await this.callWebhook(org, org.alertWebhookUrl, JSON.stringify(payload), eventId);
      await this.stateRepo.update(key, { webhookDeliveredAt: new Date() });
    }

    if (state?.deliveredAt == null) {
      if (org.emailRecipients.length > 0) {
        const { title, text } = this.composeMessage(job, safeOrgName(org.name));
        for (const to of org.emailRecipients) {
          try {
            await this.mail.send({ to, subject: title, body: text });
          } catch (err) {
            this.logger.warn(`Credit alert email failed: org=${job.orgId} period=${job.periodKey} kind=${job.thresholdKind} attempt=${attempt}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      await this.stateRepo.update(key, { deliveredAt: new Date() });
    }

    this.logger.log(`Credit alert delivered: org=${job.orgId} period=${job.periodKey} kind=${job.thresholdKind} attempt=${attempt}`);
  }

  private async callWebhook(org: Organization, url: string, body: string, eventId: string): Promise<void> {
    if (!org.alertWebhookSecret) throw new Error(`alert_webhook_secret missing for org ${org.id}`);
    const status = await fetchPinned(
      url,
      {
        method: 'POST',
        headers: signedWebhookHeaders(body, org.alertWebhookSecret, eventId),
        body,
        signal: AbortSignal.timeout(parsePositiveIntEnv('WEBHOOK_TIMEOUT_MS', DEFAULT_WEBHOOK_TIMEOUT_MS)),
      },
      (res) => Promise.resolve(res.status),
      'alertWebhookUrl',
    );
    if (status < 200 || status >= 300) throw new Error(`webhook returned ${status}`);
  }

  private composeMessage(job: DeliverCreditAlertJob, safeName: string): { title: string; text: string } {
    if (job.thresholdKind === OVERAGE_CLOSED) {
      return {
        title: `[token-svc] Credit overage recorded for period ${job.periodKey}`,
        text: `Org ${safeName} incurred ${job.spentCredits} credits of overage for period ${job.periodKey}.`,
      };
    }
    if (job.thresholdKind === 'OVERAGE_STARTED') {
      return {
        title: `[token-svc] Credits used up, usage continues as overage for ${safeName}`,
        text: `Org ${safeName} has used up its credits for period ${job.periodKey}. Further usage continues and is billed as overage.\nSpent: ${job.spentCredits} credits\nAllotment: ${job.allotmentCredits} credits`,
      };
    }
    if (job.type === 'CREDIT_VELOCITY_WARNING') {
      const windowLabel = job.thresholdKind.startsWith('WEEKLY_WARN_') ? 'Weekly' : 'Daily';
      return {
        title: `[token-svc] ${windowLabel} credit velocity warning reached for ${safeName}`,
        text: `Org ${safeName} reached its ${windowLabel.toLowerCase()} credit velocity soft-cap warning during period ${job.periodKey}.\nPeriod spent: ${job.spentCredits} credits\nPeriod allotment: ${job.allotmentCredits} credits`,
      };
    }
    const title = `[token-svc] Credit ${job.thresholdKind} crossed for ${safeName}`;
    const pctLine = job.percent != null ? `\nPercent of allotment: ${job.percent}%` : '';
    const text = `Org ${safeName} crossed the ${job.thresholdKind} credit threshold for period ${job.periodKey}.\nSpent: ${job.spentCredits} credits\nAllotment: ${job.allotmentCredits} credits${pctLine}`;
    return { title, text };
  }
}
