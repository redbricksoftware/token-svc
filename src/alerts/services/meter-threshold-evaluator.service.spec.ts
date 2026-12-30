import { MeterCapWindowENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MeterThresholdEvaluatorService } from './meter-threshold-evaluator.service.js';

describe('MeterThresholdEvaluatorService', () => {
  it('fires 75% threshold, soft cap, and hard cap alerts with dedup', async () => {
    const capService = {
      evaluateCapsForEvent: jest.fn().mockResolvedValue([
        {
          cap: {
            id: 'cap-1',
            window: MeterCapWindowENUM.MONTH,
            dimensionKey: 'region',
            dimensionValue: 'us-east',
            softCapMicro: 8_000_000n,
            hardCapMicro: 10_000_000n,
          },
          windowKey: '2026-12',
          currentUsed: 10_500_000n,
          projected: 10_500_000n,
          breachedThresholds: [75],
          thresholdLimitMicro: 10_000_000n,
          softCapExceeded: true,
          hardCapExceeded: true,
        },
      ]),
    };
    const jobs = { add: jest.fn().mockResolvedValue(undefined) };
    const ds = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };

    const svc = new MeterThresholdEvaluatorService(
      capService as unknown as MeterCapService,
      jobs as unknown as Queue,
      ds as unknown as DataSource,
      {} as Redis,
    );

    await svc.evaluate({ orgId: 'o1', meterSlug: 'outcomes', occurredAt: '2026-12-25T00:00:00Z' });
    expect(jobs.add).toHaveBeenCalledTimes(3);
    expect(jobs.add.mock.calls.map((c) => (c[1] as { eventType: string }).eventType)).toEqual([
      WebhookEventTypeENUM.METER_THRESHOLD_REACHED,
      WebhookEventTypeENUM.METER_SOFT_CAP_REACHED,
      WebhookEventTypeENUM.METER_HARD_CAP_REACHED,
    ]);

    jobs.add.mockClear();
    ds.query.mockResolvedValue([]);
    await svc.evaluate({ orgId: 'o1', meterSlug: 'outcomes', occurredAt: '2026-12-25T00:00:00Z' });
    expect(jobs.add).not.toHaveBeenCalled();
  });
});
