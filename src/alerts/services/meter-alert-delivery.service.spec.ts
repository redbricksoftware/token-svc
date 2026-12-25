import { MeterCapWindowENUM, WebhookDeliveryStatusENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { MailService } from '../../notifications/mail.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { MeterAlertState } from '../entities/meter-alert-state.entity.js';
import type { WebhookDelivery } from '../entities/webhook-delivery.entity.js';
import { MeterAlertDeliveryService } from './meter-alert-delivery.service.js';
import type { WebhookDeliveriesService } from './webhook-deliveries.service.js';

describe('MeterAlertDeliveryService', () => {
  it('delivers standardized MeterAlertWebhookEventDTO and updates meter_alert_state + emails', async () => {
    const orgRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'org-1',
        name: 'Acme',
        alertWebhookUrl: 'https://hooks.acme.test/alerts',
        alertWebhookSecret: 'whsec_test_meter_secret_123456',
        emailRecipients: ['ops@acme.test'],
      }),
    };
    const stateRepo = {
      findOne: jest.fn().mockResolvedValue({ webhookDeliveredAt: null, deliveredAt: null }),
      update: jest.fn().mockResolvedValue({}),
    };
    const mail = { send: jest.fn().mockResolvedValue(undefined) };
    const deliverAndLog = jest.fn().mockResolvedValue({ status: WebhookDeliveryStatusENUM.DELIVERED } as WebhookDelivery);

    const svc = new MeterAlertDeliveryService(
      orgRepo as unknown as Repository<Organization>,
      stateRepo as unknown as Repository<MeterAlertState>,
      mail as unknown as MailService,
      { deliverAndLog } as unknown as WebhookDeliveriesService,
    );

    await svc.deliver({
      orgId: 'org-1',
      capId: 'cap-1',
      meterSlug: 'outcomes',
      window: MeterCapWindowENUM.MONTH,
      windowKey: '2026-12',
      thresholdKind: 'PCT_75',
      eventType: WebhookEventTypeENUM.METER_THRESHOLD_REACHED,
      dimensionKey: null,
      dimensionValue: null,
      usedMicro: '7500000',
      limitMicro: '10000000',
      percent: 75,
    });

    expect(deliverAndLog).toHaveBeenCalledTimes(1);
    const arg = deliverAndLog.mock.calls[0]![0] as { eventType: string; payload: Record<string, unknown> };
    expect(arg.eventType).toBe(WebhookEventTypeENUM.METER_THRESHOLD_REACHED);
    expect(arg.payload).toMatchObject({
      eventType: WebhookEventTypeENUM.METER_THRESHOLD_REACHED,
      meterSlug: 'outcomes',
      usedDecimal: '7.5',
      limitDecimal: '10',
      percent: 75,
    });
    expect(mail.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ops@acme.test',
        subject: '[token-svc] 75% threshold reached for outcomes (Acme)',
      }),
    );
    expect(stateRepo.update).toHaveBeenCalledTimes(2);
  });
});
