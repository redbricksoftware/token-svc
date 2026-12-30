import { MeterCapWindowENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';
import { ENTITIES } from '../../data-source.js';
import type { DeliverCreditAlertJob, DeliverMeterAlertJob } from '../../jobs/job-payloads.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { CreditAlertState } from '../entities/credit-alert-state.entity.js';
import { MeterAlertState } from '../entities/meter-alert-state.entity.js';
import { CreditAlertDeliveryService } from './credit-alert-delivery.service.js';
import { MeterAlertDeliveryService } from './meter-alert-delivery.service.js';

jest.setTimeout(180_000);

/** An alert whose email failed counted as delivered, and nobody ever got it. */
describe('alerts while the mail server is away (int)', () => {
  let ds: DataSource;
  let orgId: string;
  let refuses: Set<string>;
  let sent: string[];
  let webhooks: number;
  let webhookFails: boolean;

  const mail = {
    send: ({ to }: { to: string }) => {
      if (refuses.has(to)) return Promise.reject(new Error('mail server is away'));
      sent.push(to);
      return Promise.resolve();
    },
  };
  const hooks = {
    deliverAndLog: () => {
      webhooks++;
      return webhookFails ? Promise.reject(new Error('webhook returned 500')) : Promise.resolve({});
    },
  };

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl, entities: ENTITIES });
    await ds.initialize();
  });
  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    [refuses, sent, webhooks, webhookFails] = [new Set(), [], 0, false];
    ({ id: orgId } = await seedOrganization(ds, { emailRecipients: ['a@example.com', 'b@example.com', 'c@example.com'] }));
  });

  const credit = async () => {
    const job: DeliverCreditAlertJob = { orgId, periodKey: '2026-07', thresholdKind: 'PCT_80', type: 'CREDIT_THRESHOLD', spentCredits: '800', allotmentCredits: '1000', percent: 80 };
    await ds.query(`INSERT INTO credit_alert_state (org_id, period_key, threshold_kind) VALUES ($1, '2026-07', 'PCT_80')`, [orgId]);
    const svc = new CreditAlertDeliveryService(ds.getRepository(Organization), ds.getRepository(CreditAlertState), mail as never, hooks as never);
    return { deliver: (attempt: number) => svc.deliver(job, attempt), state: () => ds.getRepository(CreditAlertState).findOneByOrFail({ orgId }) };
  };
  const meter = async () => {
    const capId = randomUUID();
    await ds.query(`INSERT INTO org_meter_caps (id, org_id, meter_slug, "window", hard_cap_micro) VALUES ($1, $2, 'calls', 'MONTH', 10)`, [capId, orgId]);
    await ds.query(`INSERT INTO meter_alert_state (org_id, cap_id, window_key, threshold_kind, meter_slug, used_micro, limit_micro) VALUES ($1, $2, '2026-07', 'HARD_CAP', 'calls', 10, 10)`, [orgId, capId]);
    const job: DeliverMeterAlertJob = {
      orgId, capId, meterSlug: 'calls', window: MeterCapWindowENUM.MONTH, windowKey: '2026-07', thresholdKind: 'HARD_CAP',
      eventType: WebhookEventTypeENUM.METER_HARD_CAP_REACHED, dimensionKey: null, dimensionValue: null, usedMicro: '10', limitMicro: '10',
    };
    const svc = new MeterAlertDeliveryService(ds.getRepository(Organization), ds.getRepository(MeterAlertState), mail as never, hooks as never);
    return { deliver: (attempt: number) => svc.deliver(job, attempt), state: () => ds.getRepository(MeterAlertState).findOneByOrFail({ orgId }) };
  };

  describe.each([
    ['credit', credit],
    ['meter', meter],
  ])('%s alert', (_name, make) => {
    it('stays undelivered and fails, so that it is sent again', async () => {
      const alert = await make();
      refuses = new Set(['a@example.com', 'b@example.com', 'c@example.com']);
      await expect(alert.deliver(1)).rejects.toThrow('mail server is away');
      expect((await alert.state()).deliveredAt).toBeNull();

      refuses.clear();
      await alert.deliver(2);
      expect(sent).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
      expect((await alert.state()).deliveredAt).toBeInstanceOf(Date);
    });

    it('goes once to each address, however often one of them fails', async () => {
      const alert = await make();
      refuses = new Set(['b@example.com']);
      for (const attempt of [1, 2, 3]) await expect(alert.deliver(attempt)).rejects.toThrow('mail server is away');
      expect(sent).toEqual(['a@example.com', 'c@example.com']);
      refuses.clear();
      await alert.deliver(4);
      expect(sent).toEqual(['a@example.com', 'c@example.com', 'b@example.com']);
    });

    it('calls the webhook all the same, and once only', async () => {
      await ds.query(`UPDATE organizations SET alert_webhook_url = 'https://hooks.example.com' WHERE id = $1`, [orgId]);
      const alert = await make();
      refuses = new Set(['a@example.com']);
      webhookFails = true;
      await expect(alert.deliver(1)).rejects.toThrow();
      webhookFails = false;
      for (const attempt of [2, 3, 4]) await expect(alert.deliver(attempt)).rejects.toThrow('mail server is away');
      expect(webhooks).toBe(2); // the one that failed, and one more
    });
  });
});
