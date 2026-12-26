import type { Job } from 'bullmq';
import type { CreditAlertDeliveryService } from '../alerts/services/credit-alert-delivery.service.js';
import type { CreditThresholdEvaluatorService } from '../alerts/services/credit-threshold-evaluator.service.js';
import type { MeterAlertDeliveryService } from '../alerts/services/meter-alert-delivery.service.js';
import type { MeterThresholdEvaluatorService } from '../alerts/services/meter-threshold-evaluator.service.js';
import type { BillingDeliveryService } from '../billing-export/services/billing-delivery.service.js';
import { JOB_NAMES } from './queue.constants.js';
import { JobsDispatcher } from './jobs.dispatcher.js';

describe('JobsDispatcher', () => {
  function setup() {
    const billingDelivery = { deliver: jest.fn().mockResolvedValue(undefined) } as unknown as BillingDeliveryService;
    const creditEvaluator = { evaluate: jest.fn().mockResolvedValue(undefined) } as unknown as CreditThresholdEvaluatorService;
    const creditAlertDelivery = { deliver: jest.fn().mockResolvedValue(undefined) } as unknown as CreditAlertDeliveryService;
    const meterEvaluator = { evaluate: jest.fn().mockResolvedValue(undefined) } as unknown as MeterThresholdEvaluatorService;
    const meterAlertDelivery = { deliver: jest.fn().mockResolvedValue(undefined) } as unknown as MeterAlertDeliveryService;

    const dispatcher = new JobsDispatcher(
      billingDelivery,
      creditEvaluator,
      creditAlertDelivery,
      meterEvaluator,
      meterAlertDelivery,
    );
    return { dispatcher, billingDelivery, creditEvaluator, creditAlertDelivery, meterEvaluator, meterAlertDelivery };
  }

  it('routes all known job types with org RLS context and attempt number', async () => {
    const { dispatcher, billingDelivery, creditEvaluator, creditAlertDelivery, meterEvaluator, meterAlertDelivery } = setup();

    await dispatcher.process({ name: JOB_NAMES.DELIVER_BILLING, data: { orgId: 'o1', exportRunId: 'r1' }, attemptsMade: 2 } as Job);
    expect(billingDelivery.deliver).toHaveBeenCalledWith({ orgId: 'o1', exportRunId: 'r1' }, 3);

    await dispatcher.process({ name: JOB_NAMES.EVALUATE_CREDIT_THRESHOLDS, data: { orgId: 'o1' }, attemptsMade: 0 } as Job);
    expect(creditEvaluator.evaluate).toHaveBeenCalledWith({ orgId: 'o1' });

    await dispatcher.process({ name: JOB_NAMES.DELIVER_CREDIT_ALERT, data: { orgId: 'o1', kind: 'PCT_80' }, attemptsMade: 1 } as Job);
    expect(creditAlertDelivery.deliver).toHaveBeenCalledWith({ orgId: 'o1', kind: 'PCT_80' }, 2);

    await dispatcher.process({ name: JOB_NAMES.EVALUATE_METER_THRESHOLDS, data: { orgId: 'o1', meter: 'm1' }, attemptsMade: 0 } as Job);
    expect(meterEvaluator.evaluate).toHaveBeenCalledWith({ orgId: 'o1', meter: 'm1' });

    await dispatcher.process({ name: JOB_NAMES.DELIVER_METER_ALERT, data: { orgId: 'o1', meter: 'm1' }, attemptsMade: 0 } as Job);
    expect(meterAlertDelivery.deliver).toHaveBeenCalledWith({ orgId: 'o1', meter: 'm1' }, 1);
  });

  it('logs warning and returns cleanly on unknown job name', async () => {
    const { dispatcher, billingDelivery, creditEvaluator, creditAlertDelivery, meterEvaluator, meterAlertDelivery } = setup();
    await expect(dispatcher.process({ name: 'unknown-job', data: {}, attemptsMade: 0 } as Job)).resolves.toBeUndefined();
    expect(billingDelivery.deliver).not.toHaveBeenCalled();
    expect(creditEvaluator.evaluate).not.toHaveBeenCalled();
    expect(creditAlertDelivery.deliver).not.toHaveBeenCalled();
    expect(meterEvaluator.evaluate).not.toHaveBeenCalled();
    expect(meterAlertDelivery.deliver).not.toHaveBeenCalled();
  });
});
