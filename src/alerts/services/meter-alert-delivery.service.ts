import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookEventTypeENUM, type MeterAlertWebhookEventDTO } from '@redbricksoftware/token-svc-sdk/types';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import type { DeliverMeterAlertJob } from '../../jobs/job-payloads.js';
import { formatMicroToDecimal } from '../../meters/services/meter-rating.service.js';
import { MailService } from '../../notifications/mail.service.js';
import { safeOrgName } from '../../notifications/safe-mail-text.helper.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { MeterAlertState } from '../entities/meter-alert-state.entity.js';
import { mailOutstanding } from '../shared/alert-email.js';
import { WebhookDeliveriesService } from './webhook-deliveries.service.js';

export function deriveMeterAlertEventId(orgId: string, capId: string, windowKey: string, thresholdKind: string): string {
  const hash = createHash('sha256').update(`meter:${orgId}:${capId}:${windowKey}:${thresholdKind}`).digest('hex').slice(0, 24);
  return `malert_${hash}`;
}

@Injectable()
export class MeterAlertDeliveryService {
  private readonly logger = new Logger(MeterAlertDeliveryService.name);

  constructor(
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(MeterAlertState) private readonly stateRepo: Repository<MeterAlertState>,
    private readonly mail: MailService,
    private readonly webhookDeliveries: WebhookDeliveriesService,
  ) {}

  async deliver(job: DeliverMeterAlertJob, attempt = 1): Promise<void> {
    const org = await this.orgRepo.findOne({ where: { id: job.orgId } });
    if (!org) throw new Error(`Organization ${job.orgId} not found`);

    const usedDecimal = formatMicroToDecimal(BigInt(job.usedMicro));
    const limitDecimal = formatMicroToDecimal(BigInt(job.limitMicro));
    const payload: MeterAlertWebhookEventDTO = {
      eventType: job.eventType,
      occurredAt: new Date().toISOString(),
      orgId: job.orgId,
      capId: job.capId,
      meterSlug: job.meterSlug,
      window: job.window,
      windowKey: job.windowKey,
      thresholdKind: job.thresholdKind,
      dimensionKey: job.dimensionKey,
      dimensionValue: job.dimensionValue,
      usedMicro: job.usedMicro,
      limitMicro: job.limitMicro,
      usedDecimal,
      limitDecimal,
      ...(job.percent !== undefined ? { percent: job.percent } : {}),
    };

    const key = {
      orgId: job.orgId,
      capId: job.capId,
      windowKey: job.windowKey,
      thresholdKind: job.thresholdKind,
    };
    const state = await this.stateRepo.findOne({ where: key });

    let mailError: Error | null = null;
    if (state?.deliveredAt == null) {
      const { title, text } = this.composeMessage(job, safeOrgName(org.name), usedDecimal, limitDecimal);
      mailError = await mailOutstanding(
        this.mail,
        org.emailRecipients,
        state?.emailedTo ?? [],
        { subject: title, body: text },
        (emailedTo) => this.stateRepo.update(key, { emailedTo }),
        (reason) => this.logger.warn(`Meter alert email failed: org=${job.orgId} meter=${job.meterSlug} kind=${job.thresholdKind} attempt=${attempt}: ${reason}`),
      );
      if (!mailError) await this.stateRepo.update(key, { deliveredAt: new Date() });
    }

    if (org.alertWebhookUrl && state?.webhookDeliveredAt == null) {
      const eventId = deriveMeterAlertEventId(job.orgId, job.capId, job.windowKey, job.thresholdKind);
      await this.webhookDeliveries.deliverAndLog({
        org,
        eventId,
        eventType: job.eventType,
        payload: payload as unknown as Record<string, unknown>,
        attempt,
      });
      await this.stateRepo.update(key, { webhookDeliveredAt: new Date() });
    }

    if (mailError) throw mailError;
    this.logger.log(
      `Meter alert delivered: org=${job.orgId} meter=${job.meterSlug} window=${job.windowKey} kind=${job.thresholdKind} attempt=${attempt}`,
    );
  }

  private composeMessage(
    job: DeliverMeterAlertJob,
    safeName: string,
    usedDecimal: string,
    limitDecimal: string,
  ): { title: string; text: string } {
    const dimNote = job.dimensionKey ? ` (${job.dimensionKey}=${job.dimensionValue})` : '';
    if (job.eventType === WebhookEventTypeENUM.METER_HARD_CAP_REACHED) {
      return {
        title: `[token-svc] Hard cap reached for ${job.meterSlug}${dimNote} (${safeName})`,
        text: `Org ${safeName} reached the hard cap for meter '${job.meterSlug}'${dimNote} in window ${job.windowKey}.\nUsed: ${usedDecimal}\nHard cap: ${limitDecimal}`,
      };
    }
    if (job.eventType === WebhookEventTypeENUM.METER_SOFT_CAP_REACHED) {
      return {
        title: `[token-svc] Soft cap reached for ${job.meterSlug}${dimNote} (${safeName})`,
        text: `Org ${safeName} reached the soft cap for meter '${job.meterSlug}'${dimNote} in window ${job.windowKey}.\nUsed: ${usedDecimal}\nSoft cap: ${limitDecimal}`,
      };
    }
    const pctLabel = job.percent != null ? `${job.percent}%` : job.thresholdKind;
    return {
      title: `[token-svc] ${pctLabel} threshold reached for ${job.meterSlug}${dimNote} (${safeName})`,
      text: `Org ${safeName} crossed the ${pctLabel} threshold for meter '${job.meterSlug}'${dimNote} in window ${job.windowKey}.\nUsed: ${usedDecimal}\nCap: ${limitDecimal}`,
    };
  }
}
