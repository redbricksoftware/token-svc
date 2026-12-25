import { jest as jestEsm } from '@jest/globals';
import { verifyTokenSvcWebhook } from '@redbricksoftware/token-svc-sdk/webhooks';
import type { Repository } from 'typeorm';
import type { MailService } from '../../notifications/mail.service.js';
import type { Organization } from '../../organizations/entities/organization.entity.js';
import type { CreditAlertState } from '../entities/credit-alert-state.entity.js';

const mockFetchPinned = jestEsm.fn<
  (
    url: string,
    init: { headers: Record<string, string>; body: string },
    consume: (res: { status: number }) => Promise<number>,
    field?: string,
  ) => Promise<number>
>();

jestEsm.unstable_mockModule('../../shared/fetch-pinned.js', () => ({
  fetchPinned: mockFetchPinned,
}));

const { CreditAlertDeliveryService } = await import('./credit-alert-delivery.service.js');

describe('CreditAlertDeliveryService', () => {
  beforeEach(() => {
    mockFetchPinned.mockReset();
    mockFetchPinned.mockImplementation(async (_url, _init, consume) => consume({ status: 200 }));
  });

  it('sends polished daily and weekly CREDIT_VELOCITY_WARNING emails and signs webhook payloads verifiable by the SDK', async () => {
    const secret = 'whsec_test_velocity_secret_123456';
    const orgRepo = {
      findOne: jestEsm.fn<() => Promise<unknown>>().mockResolvedValue({
        id: 'org-1',
        name: 'Acme Corp',
        alertWebhookUrl: 'https://hooks.acme.test/alerts',
        alertWebhookSecret: secret,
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

    const svc = new CreditAlertDeliveryService(
      orgRepo as unknown as Repository<Organization>,
      stateRepo as unknown as Repository<CreditAlertState>,
      mail as unknown as MailService,
    );

    await svc.deliver({
      orgId: 'org-1',
      periodKey: '2026-06',
      thresholdKind: 'DAILY_WARN_2026-06-15',
      type: 'CREDIT_VELOCITY_WARNING',
      spentCredits: '850',
      allotmentCredits: '1000',
    });

    expect(mail.send).toHaveBeenCalledWith({
      to: 'ops@acme.test',
      subject: '[token-svc] Daily credit velocity warning reached for Acme Corp',
      body: 'Org Acme Corp reached its daily credit velocity soft-cap warning during period 2026-06.\nPeriod spent: 850 credits\nPeriod allotment: 1000 credits',
    });

    expect(mockFetchPinned).toHaveBeenCalledTimes(1);
    const [, init] = mockFetchPinned.mock.calls[0]!;
    const verified = verifyTokenSvcWebhook({
      rawBody: init.body,
      headers: init.headers,
      secret,
    });
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.version).toBe('v2');
      expect(verified.eventId).toBeTruthy();
    }

    await svc.deliver({
      orgId: 'org-1',
      periodKey: '2026-06',
      thresholdKind: 'WEEKLY_WARN_2026-06-15',
      type: 'CREDIT_VELOCITY_WARNING',
      spentCredits: '900',
      allotmentCredits: '1000',
    });

    expect(mail.send).toHaveBeenLastCalledWith({
      to: 'ops@acme.test',
      subject: '[token-svc] Weekly credit velocity warning reached for Acme Corp',
      body: 'Org Acme Corp reached its weekly credit velocity soft-cap warning during period 2026-06.\nPeriod spent: 900 credits\nPeriod allotment: 1000 credits',
    });
  });
});
