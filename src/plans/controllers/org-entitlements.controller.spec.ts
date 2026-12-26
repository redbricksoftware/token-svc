import { BadRequestException } from '@nestjs/common';
import type { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import type { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import type { PlansService } from '../services/plans.service.js';
import { OrgEntitlementsController } from './org-entitlements.controller.js';

describe('OrgEntitlementsController', () => {
  const plans = { resolveOrgEntitlements: jest.fn() };
  const agg = { buildOrgPeriodSummary: jest.fn() };
  const analytics = { getMeterBreakdown: jest.fn() };

  let controller: OrgEntitlementsController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new OrgEntitlementsController(
      plans as unknown as PlansService,
      agg as unknown as MeterAggregationService,
      analytics as unknown as MeterAnalyticsService,
    );
  });

  it('delegates getEntitlements to PlansService', async () => {
    plans.resolveOrgEntitlements.mockResolvedValue({ orgId: 'org-1', entitlements: {} });
    await expect(controller.getEntitlements('org-1')).resolves.toEqual({ orgId: 'org-1', entitlements: {} });
    expect(plans.resolveOrgEntitlements).toHaveBeenCalledWith('org-1');
  });

  it('validates date ranges on getUsageSummary and delegates', async () => {
    expect(() => controller.getUsageSummary('org-1', 'bad', '2026-12-02T00:00:00Z')).toThrow(BadRequestException);
    expect(() =>
      controller.getUsageSummary('org-1', '2026-12-05T00:00:00Z', '2026-12-02T00:00:00Z'),
    ).toThrow(BadRequestException);

    agg.buildOrgPeriodSummary.mockResolvedValue({ totalCents: '0' });
    await expect(
      controller.getUsageSummary('org-1', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'),
    ).resolves.toEqual({ totalCents: '0' });
    expect(agg.buildOrgPeriodSummary).toHaveBeenCalledWith(
      'org-1',
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-02T00:00:00Z'),
    );
  });

  it('requires meterSlug on getUsageBreakdown and delegates', async () => {
    expect(() =>
      controller.getUsageBreakdown('org-1', '', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'),
    ).toThrow(BadRequestException);

    analytics.getMeterBreakdown.mockResolvedValue({ buckets: [] });
    await expect(
      controller.getUsageBreakdown('org-1', 'jobs', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 'hour', 'region'),
    ).resolves.toEqual({ buckets: [] });
    expect(analytics.getMeterBreakdown).toHaveBeenCalledWith('org-1', {
      meterSlug: 'jobs',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      granularity: 'hour',
      groupBy: 'region',
    });
  });
});
