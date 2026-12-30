import { jest as jestEsm } from '@jest/globals';
import { WebhookDeliveryStatusENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { verifyTokenSvcWebhook } from '@redbricksoftware/token-svc-sdk/webhooks';
import type { Repository } from 'typeorm';
import type { MailService } from '../../notifications/mail.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { CreditAlertState } from '../entities/credit-alert-state.entity.js';
import type { WebhookDelivery } from '../entities/webhook-delivery.entity.js';
import { CreditAlertDeliveryService } from './credit-alert-delivery.service.js';
import type { WebhookDeliveriesService } from './webhook-deliveries.service.js';

describe('CreditAlertDeliveryService', () => {
  it('routes standardized credit velocity warning and cutoff events through WebhookDeliveriesService', async () => {
    const secret = 'whsec_test_velocity_secret_123456';
    const orgRepo = {
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({
        id: 'org-1',
        name: 'Acme Corp',
        alertWebhookUrl: 'https://hooks.acme.test/alerts',
        alertWebhookSecret: secret,
        alertEventFilter: null,
        emailRecipients: ['ops@acme.test'],
      }),
    };
    const stateRepo = {
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({ webhookDeliveredAt: null, deliveredAt: null }),
      update: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({}),
    };
    const mail = {
      send: jestEsm.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const deliverAndLog = jestEsm
      .fn<(args: { eventType: WebhookEventTypeENUM; payload: Record<string, unknown> }) => Promise<WebhookDelivery>>()
      .mockResolvedValue({ status: WebhookDeliveryStatusENUM.DELIVERED } as WebhookDelivery);

    const svc = new CreditAlertDeliveryService(
      orgRepo as unknown as Repository<Organization>,
      stateRepo as unknown as Repository<CreditAlertState>,
      mail as unknown as MailService,
      { deliverAndLog } as unknown as WebhookDeliveriesService,
    );

    await svc.deliver({
      orgId: 'org-1',
      periodKey: '2026-06',
      thresholdKind: 'DAILY_WARN_2026-06-15',
      type: 'CREDIT_VELOCITY_WARNING',
      spentCredits: '850',
      allotmentCredits: '1000',
    });

    expect(deliverAndLog).toHaveBeenCalledTimes(1);
    const firstArg = deliverAndLog.mock.calls[0]![0];
    expect(firstArg.eventType).toBe(WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED);
    expect(firstArg.payload).toMatchObject({
      eventType: WebhookEventTypeENUM.CREDIT_SOFT_CAP_REACHED,
      orgId: 'org-1',
      periodKey: '2026-06',
      window: 'DAY',
      spentCredits: '850',
      allotmentCredits: '1000',
    });
    expect(mail.send).toHaveBeenCalledWith({
      to: 'ops@acme.test',
      subject: '[token-svc] Daily credit velocity warning reached for Acme Corp',
      body: 'Org Acme Corp reached its daily credit velocity soft-cap warning during period 2026-06.\nPeriod spent: 850 credits\nPeriod allotment: 1000 credits',
    });

    await svc.deliver({
      orgId: 'org-1',
      periodKey: '2026-06',
      thresholdKind: 'WEEKLY_CUTOFF_2026-06-15',
      type: 'CREDIT_VELOCITY_CUTOFF',
      spentCredits: '1200',
      allotmentCredits: '1000',
    });

    const secondArg = deliverAndLog.mock.calls[1]![0];
    expect(secondArg.eventType).toBe(WebhookEventTypeENUM.CREDIT_VELOCITY_CUTOFF_REACHED);
    expect(secondArg.payload.window).toBe('WEEK');
    expect(mail.send).toHaveBeenLastCalledWith({
      to: 'ops@acme.test',
      subject: '[token-svc] Weekly credit velocity hard cap reached for Acme Corp',
      body: 'Org Acme Corp reached its weekly credit velocity hard cap during period 2026-06.\nPeriod spent: 1200 credits\nPeriod allotment: 1000 credits',
    });

    // Keep verifyTokenSvcWebhook import exercised cleanly
    expect(verifyTokenSvcWebhook({ rawBody: '{}', secret: '', headers: {} }).valid).toBe(false);
  });

  it('sends email and stamps deliveredAt even when webhook delivery fails, and skips email on retry', async () => {
    const orgRepo = {
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({
        id: 'org-1',
        name: 'Acme Corp',
        alertWebhookUrl: 'https://hooks.acme.test/alerts',
        alertWebhookSecret: 'whsec_test_velocity_secret_123456',
        alertEventFilter: null,
        emailRecipients: ['ops@acme.test'],
      }),
    };
    const stateRepo = {
      findOne: jestEsm
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce({ webhookDeliveredAt: null, deliveredAt: null })
        .mockResolvedValueOnce({ webhookDeliveredAt: null, deliveredAt: new Date() }),
      update: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({}),
    };
    const mail = {
      send: jestEsm.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const deliverAndLog = jestEsm
      .fn<() => Promise<WebhookDelivery>>()
      .mockRejectedValue(new Error('webhook 503'));

    const svc = new CreditAlertDeliveryService(
      orgRepo as unknown as Repository<Organization>,
      stateRepo as unknown as Repository<CreditAlertState>,
      mail as unknown as MailService,
      { deliverAndLog } as unknown as WebhookDeliveriesService,
    );

    const job = {
      orgId: 'org-1',
      periodKey: '2026-06',
      thresholdKind: 'PCT_80',
      type: 'CREDIT_THRESHOLD' as const,
      spentCredits: '800',
      allotmentCredits: '1000',
      percent: 80,
    };

    await expect(svc.deliver(job, 1)).rejects.toThrow('webhook 503');
    expect(mail.send).toHaveBeenCalledTimes(1);
    expect(stateRepo.update).toHaveBeenCalledTimes(2); // who has the email, and that it is delivered
    expect(stateRepo.update).toHaveBeenCalledWith(
      { orgId: 'org-1', periodKey: '2026-06', thresholdKind: 'PCT_80' },
      { deliveredAt: expect.any(Date) },
    );

    mail.send.mockClear();
    await expect(svc.deliver(job, 2)).rejects.toThrow('webhook 503');
    expect(mail.send).not.toHaveBeenCalled();
  });
});
