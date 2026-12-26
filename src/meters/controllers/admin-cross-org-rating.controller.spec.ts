import { BadRequestException } from '@nestjs/common';
import type { MeterAnalyticsService } from '../services/meter-analytics.service.js';
import type { MeterCapService } from '../services/meter-cap.service.js';
import { AdminCrossOrgRatingController } from './admin-cross-org-rating.controller.js';
import { OrgMeterCapsController } from './org-meter-caps.controller.js';

describe('Meter controllers', () => {
  it('AdminCrossOrgRatingController validates dates and forwards onlyActive flag', async () => {
    const analytics = {
      getCrossOrgRatingSummary: jest.fn().mockResolvedValue({ items: [] }),
    } as unknown as MeterAnalyticsService;
    const ctrl = new AdminCrossOrgRatingController(analytics);

    expect(() => ctrl.getCrossOrgSummary('bad', '2026-02-01')).toThrow(BadRequestException);
    expect(() => ctrl.getCrossOrgSummary('2026-02-01', '2026-01-01')).toThrow(BadRequestException);

    await ctrl.getCrossOrgSummary('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
    expect(analytics.getCrossOrgRatingSummary).toHaveBeenLastCalledWith(
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-02-01T00:00:00.000Z'),
      { onlyActive: true },
    );

    await ctrl.getCrossOrgSummary('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'false');
    expect(analytics.getCrossOrgRatingSummary).toHaveBeenLastCalledWith(
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-02-01T00:00:00.000Z'),
      { onlyActive: false },
    );
  });

  it('OrgMeterCapsController delegates check to MeterCapService', async () => {
    const caps = { check: jest.fn().mockResolvedValue({ canProceed: true }) } as unknown as MeterCapService;
    const ctrl = new OrgMeterCapsController(caps);
    expect(await ctrl.check('org-1', 'seats', { additionalQuantity: '1' })).toEqual({ canProceed: true });
    expect(caps.check).toHaveBeenCalledWith('org-1', 'seats', { additionalQuantity: '1' });
  });
});
