import { MeterEventSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { AdminMeterEventsController } from './admin-meter-events.controller.js';
import { MeterEventsController } from './meter-events.controller.js';
import type { MeterEventsService } from '../services/meter-events.service.js';

describe('MeterEventsController & AdminMeterEventsController', () => {
  const sampleEvent = {
    meterSlug: 'hours',
    occurredAt: '2026-06-01T00:00:00Z',
    quantity: '1.5',
  };

  it('handles single and batch org meter submissions with partial failure isolation', async () => {
    const svc = {
      record: jest
        .fn()
        .mockResolvedValueOnce({ id: 'e1', replayed: false, meterSlug: 'hours', quantityMicro: '1500000', quantityDecimal: '1.5', ratedCostMicroCents: null, ratedCreditsMicro: null })
        .mockResolvedValueOnce({ id: 'e2', replayed: false, meterSlug: 'hours', quantityMicro: '1500000', quantityDecimal: '1.5', ratedCostMicroCents: null, ratedCreditsMicro: null })
        .mockRejectedValueOnce(new Error('bad event')),
    };
    const ctrl = new MeterEventsController(svc as unknown as MeterEventsService);
    await ctrl.record('o1', sampleEvent);
    expect(svc.record).toHaveBeenCalledWith('o1', sampleEvent, { defaultSource: MeterEventSourceENUM.API });

    const batch = await ctrl.recordBatch('o1', { events: [sampleEvent, sampleEvent] });
    expect(batch.succeededCount).toBe(1);
    expect(batch.failedCount).toBe(1);
  });

  it('handles single and batch admin meter submissions defaulting to MANUAL source', async () => {
    const svc = {
      record: jest
        .fn()
        .mockResolvedValueOnce({ id: 'e1', replayed: false, meterSlug: 'hours', quantityMicro: '1500000', quantityDecimal: '1.5', ratedCostMicroCents: null, ratedCreditsMicro: null })
        .mockRejectedValueOnce(new Error('boom')),
    };
    const ctrl = new AdminMeterEventsController(svc as unknown as MeterEventsService);
    const batch = await ctrl.recordBatch({ events: [{ orgId: 'o1', ...sampleEvent }, { orgId: 'o1', ...sampleEvent }] });
    expect(batch.succeededCount).toBe(1);
    expect(batch.failedCount).toBe(1);
    expect(svc.record).toHaveBeenCalledWith('o1', sampleEvent, {
      billable: undefined,
      waivedReason: undefined,
      defaultSource: MeterEventSourceENUM.MANUAL,
      allowPastSkew: true,
    });
  });
});
