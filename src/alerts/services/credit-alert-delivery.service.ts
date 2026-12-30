import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { DeliverCreditAlertJob, type CreditAlertNotificationType } from '../../jobs/job-payloads.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { safeOrgName } from '../../notifications/safe-mail-text.helper.js';
import { MailService } from '../../notifications/mail.service.js';
import { deriveCreditAlertEventId } from '../../shared/billing-event-id.helper.js';
import { CreditAlertState, OVERAGE_CLOSED } from '../entities/credit-alert-state.entity.js';
import { mailOutstanding } from '../shared/alert-email.js';
import { WebhookDeliveriesService } from './webhook-deliveries.service.js';

function mapCreditEventType(type: CreditAlertNotificationType): WebhookEventTypeENUM {
  switch (type) {
    case 'CREDIT_THRESHOLD':
      return WebhookEventTypeENUM.CREDIT_THRESHOLD_REACHED;
    case 'CREDIT_VELOCITY_WARNING':
      return WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED;
    case 'CREDIT_VELOCITY_CUTOFF':
      return WebhookEventTypeENUM.CREDIT_VELOCITY_CUTOFF_REACHED;
    case 'CREDIT_EXHAUSTED':
      return WebhookEventTypeENUM.CREDIT_HARD_CAP_REACHED;
    case 'CREDIT_OVERAGE_STARTED':
      return WebhookEventTypeENUM.CREDIT_OVERAGE_STARTED;
    case 'CREDIT_OVERAGE_CAP':
      return WebhookEventTypeENUM.CREDIT_OVERAGE_CAP_REACHED;
    case 'CREDIT_OVERAGE_CLOSED':
      return WebhookEventTypeENUM.CREDIT_OVERAGE_CLOSED;
  }
}

function inferCreditWindow(thresholdKind: string): 'DAY' | 'WEEK' | 'PERIOD' {
  if (thresholdKind.startsWith('DAILY_')) return 'DAY';
  if (thresholdKind.startsWith('WEEKLY_')) return 'WEEK';
  return 'PERIOD';
}

interface CreditAlertWebhookPayload {
  [key: string]: unknown;
  eventType: WebhookEventTypeENUM;
  occurredAt: string;
  orgId: string;
  periodKey: string;
  thresholdKind: string;
  spentCredits: string;
  allotmentCredits: string;
  percent?: number;
  window: 'DAY' | 'WEEK' | 'PERIOD';
}

/**
 * Delivers fired credit threshold alerts via:
 *  1. Optional HMAC-signed org webhook (`org.alertWebhookUrl`, SSRF-pinned via `WebhookDeliveriesService`).
 *  2. Email to `org.emailRecipients` via `MailService`.
 * `delivered_at` is only set once everybody has the email. Until then the job fails and is tried
 * again, and the reconcile sweep keeps sending it. Neither channel waits for the other.
 */
@Injectable()
export class CreditAlertDeliveryService {
  private readonly logger = new Logger(CreditAlertDeliveryService.name);

  constructor(
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(CreditAlertState) private readonly stateRepo: Repository<CreditAlertState>,
    private readonly mail: MailService,
    private readonly webhookDeliveries: WebhookDeliveriesService,
  ) {}

  async deliver(job: DeliverCreditAlertJob, attempt = 1): Promise<void> {
    const org = await this.orgRepo.findOne({ where: { id: job.orgId } });
    if (!org) throw new Error(`Organization ${job.orgId} not found`);

    const eventType = mapCreditEventType(job.type);
    const payload: CreditAlertWebhookPayload = {
      eventType,
      occurredAt: new Date().toISOString(),
      orgId: job.orgId,
      periodKey: job.periodKey,
      thresholdKind: job.thresholdKind,
      spentCredits: job.spentCredits,
      allotmentCredits: job.allotmentCredits,
      percent: job.percent,
      window: inferCreditWindow(job.thresholdKind),
    };
    const eventId = deriveCreditAlertEventId(job.orgId, job.periodKey, job.thresholdKind);
    const key = { orgId: job.orgId, periodKey: job.periodKey, thresholdKind: job.thresholdKind };
    const state = await this.stateRepo.findOne({ where: key });

    let mailError: Error | null = null;
    if (state?.deliveredAt == null) {
      const { title, text } = this.composeMessage(job, safeOrgName(org.name));
      mailError = await mailOutstanding(
        this.mail,
        org.emailRecipients,
        state?.emailedTo ?? [],
        { subject: title, body: text },
        (emailedTo) => this.stateRepo.update(key, { emailedTo }),
        (reason) => this.logger.warn(`Credit alert email failed: org=${job.orgId} period=${job.periodKey} kind=${job.thresholdKind} attempt=${attempt}: ${reason}`),
      );
      if (!mailError) await this.stateRepo.update(key, { deliveredAt: new Date() });
    }

    if (org.alertWebhookUrl && job.thresholdKind !== OVERAGE_CLOSED && state?.webhookDeliveredAt == null) {
      await this.webhookDeliveries.deliverAndLog({
        org,
        eventId,
        eventType,
        payload,
        attempt,
      });
      await this.stateRepo.update(key, { webhookDeliveredAt: new Date() });
    }

    if (mailError) throw mailError;
    this.logger.log(`Credit alert delivered: org=${job.orgId} period=${job.periodKey} kind=${job.thresholdKind} attempt=${attempt}`);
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
    if (job.type === 'CREDIT_VELOCITY_CUTOFF') {
      const windowLabel = job.thresholdKind.startsWith('WEEKLY_CUTOFF_') ? 'Weekly' : 'Daily';
      return {
        title: `[token-svc] ${windowLabel} credit velocity hard cap reached for ${safeName}`,
        text: `Org ${safeName} reached its ${windowLabel.toLowerCase()} credit velocity hard cap during period ${job.periodKey}.\nPeriod spent: ${job.spentCredits} credits\nPeriod allotment: ${job.allotmentCredits} credits`,
      };
    }
    const title = `[token-svc] Credit ${job.thresholdKind} crossed for ${safeName}`;
    const pctLine = job.percent != null ? `\nPercent of allotment: ${job.percent}%` : '';
    const text = `Org ${safeName} crossed the ${job.thresholdKind} credit threshold for period ${job.periodKey}.\nSpent: ${job.spentCredits} credits\nAllotment: ${job.allotmentCredits} credits${pctLine}`;
    return { title, text };
  }
}
