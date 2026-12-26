import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  BillingTargetTypeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  MeterAggregationENUM,
  MeterCapWindowENUM,
  MeterEventSourceENUM,
  MeterRateCardStatusENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { BillingExportRun } from '../../billing-export/entities/billing-export-run.entity.js';
import type { BillingExportService } from '../../billing-export/services/billing-export.service.js';
import type { BillingTargetsService } from '../../billing-targets/services/billing-targets.service.js';
import type { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import type { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import type { MeterCapService } from '../../meters/services/meter-cap.service.js';
import type { MeterEventsService } from '../../meters/services/meter-events.service.js';
import type { MetersService } from '../../meters/services/meters.service.js';
import type { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import { McpMetersBillingTools } from './mcp-meters-billing.tools.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const ID = '01900000-0000-7000-8000-000000000401';
const ORG_ID = '01900000-0000-7000-8000-000000000402';
const METER_ID = '01900000-0000-7000-8000-000000000403';

function fakeMeter() {
  return {
    id: METER_ID,
    slug: 'jobs',
    displayName: 'Jobs',
    unit: 'job',
    aggregation: MeterAggregationENUM.SUM,
    description: null,
    isActive: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function fakeRateCard() {
  return {
    id: ID,
    meterId: METER_ID,
    orgId: null,
    version: 'v1',
    status: MeterRateCardStatusENUM.DRAFT,
    pricingModel: PricingModelENUM.PER_UNIT,
    currency: 'USD',
    unitPriceMicroCents: 100n,
    packageSizeMicro: null,
    includedQuantityMicro: 0n,
    minimumChargeCents: null,
    maximumChargeCents: null,
    tiers: null,
    effectiveFrom: NOW,
    publishedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('McpMetersBillingTools', () => {
  const meters = {
    listMeters: jest.fn(),
    createMeter: jest.fn(),
    updateMeter: jest.fn(),
    listRateCards: jest.fn(),
    createRateCard: jest.fn(),
    getRateCardById: jest.fn(),
    publishRateCard: jest.fn(),
    retireRateCard: jest.fn(),
    simulateRateCard: jest.fn(),
  };
  const events = { record: jest.fn(), listForOrg: jest.fn(), voidEvent: jest.fn() };
  const fees = { listForOrg: jest.fn(), create: jest.fn(), update: jest.fn(), remove: jest.fn() };
  const caps = { listForOrg: jest.fn(), create: jest.fn(), update: jest.fn(), remove: jest.fn() };
  const agg = { buildOrgPeriodSummary: jest.fn() };
  const analytics = { getMeterBreakdown: jest.fn(), getCrossOrgRatingSummary: jest.fn() };
  const billingTargets = {
    listTargets: jest.fn(),
    getTargetById: jest.fn(),
    createTarget: jest.fn(),
    updateTarget: jest.fn(),
    deleteTarget: jest.fn(),
    preview: jest.fn(),
    submit: jest.fn(),
    listSubmissions: jest.fn(),
    replaySubmission: jest.fn(),
  };
  const billingExport = {
    listAll: jest.fn(),
    currentMonthStart: jest.fn(() => new Date('2026-12-01T00:00:00.000Z')),
    enqueueRerun: jest.fn(),
  };
  const exportRunRepo = { findOne: jest.fn() };

  let tools: McpMetersBillingTools;

  beforeEach(() => {
    jest.clearAllMocks();
    tools = new McpMetersBillingTools(
      meters as unknown as MetersService,
      events as unknown as MeterEventsService,
      fees as unknown as OrgFeeSchedulesService,
      caps as unknown as MeterCapService,
      agg as unknown as MeterAggregationService,
      analytics as unknown as MeterAnalyticsService,
      billingTargets as unknown as BillingTargetsService,
      billingExport as unknown as BillingExportService,
      exportRunRepo as unknown as Repository<BillingExportRun>,
    );
  });

  it('handles meters and rate cards including dryRun on publish/retire', async () => {
    meters.listMeters.mockResolvedValue([fakeMeter()]);
    meters.createMeter.mockResolvedValue(fakeMeter());
    meters.updateMeter.mockResolvedValue(fakeMeter());
    meters.listRateCards.mockResolvedValue([fakeRateCard()]);
    meters.createRateCard.mockResolvedValue(fakeRateCard());
    meters.getRateCardById.mockResolvedValue(fakeRateCard());
    meters.publishRateCard.mockResolvedValue({ ...fakeRateCard(), status: MeterRateCardStatusENUM.PUBLISHED });
    meters.retireRateCard.mockResolvedValue({ ...fakeRateCard(), status: MeterRateCardStatusENUM.RETIRED });
    meters.simulateRateCard.mockResolvedValue({ totalCents: '10' });

    expect((await tools.listMeters()).items).toHaveLength(1);
    await tools.createMeter({
      slug: 'jobs',
      displayName: 'Jobs',
      unit: 'job',
      aggregation: MeterAggregationENUM.SUM,
    });
    await tools.updateMeter({ id: METER_ID, displayName: 'Jobs v2' });
    expect((await tools.listMeterRateCards({ meterId: METER_ID })).items).toHaveLength(1);
    await tools.createMeterRateCard({
      meterId: METER_ID,
      version: 'v1',
      pricingModel: PricingModelENUM.PER_UNIT,
      unitPriceMicroCents: '100',
    });

    expect(await tools.publishMeterRateCard({ id: ID, dryRun: true })).toMatchObject({
      dryRun: true,
      proposedStatus: MeterRateCardStatusENUM.PUBLISHED,
    });
    expect(meters.publishRateCard).not.toHaveBeenCalled();
    await tools.publishMeterRateCard({ id: ID });
    expect(meters.publishRateCard).toHaveBeenCalledWith(ID);

    expect(await tools.retireMeterRateCard({ id: ID, dryRun: true })).toMatchObject({
      dryRun: true,
      proposedStatus: MeterRateCardStatusENUM.RETIRED,
    });
    expect(meters.retireRateCard).not.toHaveBeenCalled();
    await tools.retireMeterRateCard({ id: ID });
    expect(meters.retireRateCard).toHaveBeenCalledWith(ID);
    await expect(tools.simulateMeterRateCard({ id: ID, quantity: '5' })).resolves.toEqual({ totalCents: '10' });
  });

  it('handles meter events, void, rating summaries, and date validation', async () => {
    events.record.mockResolvedValue({ id: ID, deduplicated: false });
    events.listForOrg.mockResolvedValue({ items: [], nextCursor: null });
    events.voidEvent.mockResolvedValue({
      id: ID,
      orgId: ORG_ID,
      meterSlug: 'jobs',
      occurredAt: NOW,
      quantityMicro: 1000000n,
      idempotencyKey: 'k-1',
      subjectId: null,
      source: MeterEventSourceENUM.MANUAL,
      description: null,
      actorId: null,
      dimensions: {},
      billable: false,
      waivedReason: 'VOIDED',
      ratedCostMicroCents: null,
      ratedCreditsMicro: null,
      createdAt: NOW,
    });
    agg.buildOrgPeriodSummary.mockResolvedValue({ totalCents: '0' });
    analytics.getMeterBreakdown.mockResolvedValue({ buckets: [] });
    analytics.getCrossOrgRatingSummary.mockResolvedValue({ orgs: [] });

    await tools.recordMeterEvent({
      orgId: ORG_ID,
      meterSlug: 'jobs',
      occurredAt: NOW.toISOString(),
      quantity: '1',
      idempotencyKey: 'k-1',
    });
    expect(events.record).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ meterSlug: 'jobs', idempotencyKey: 'k-1' }),
      expect.objectContaining({ defaultSource: MeterEventSourceENUM.MANUAL, allowPastSkew: true }),
    );
    expect((await tools.listOrgMeterEvents({ orgId: ORG_ID })).items).toEqual([]);
    await tools.voidMeterEvent({ orgId: ORG_ID, eventId: ID, reason: 'duplicate' });
    expect(events.voidEvent).toHaveBeenCalledWith(ORG_ID, ID, 'duplicate', null);

    await expect(
      tools.getOrgRatingSummary({ orgId: ORG_ID, from: '2026-12-05T00:00:00Z', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await tools.getOrgRatingSummary({ orgId: ORG_ID, from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' });
    await tools.getOrgMeterBreakdown({
      orgId: ORG_ID,
      meterSlug: 'jobs',
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
    });
    await expect(
      tools.crossOrgRatingSummary({ from: 'bad', to: '2026-12-01T00:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await tools.crossOrgRatingSummary({ from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' });
    expect(analytics.getCrossOrgRatingSummary).toHaveBeenCalledWith(
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-01T00:00:00Z'),
      { onlyActive: true },
    );
  });

  it('handles fee schedules and meter caps CRUD', async () => {
    const fee = {
      id: ID,
      orgId: ORG_ID,
      kind: ChargeKindENUM.BASE_FEE,
      cadence: ChargeCadenceENUM.MONTHLY,
      sku: 'platform',
      name: 'Platform',
      amountCents: 5000n,
      currency: 'USD',
      effectiveFrom: NOW,
      effectiveTo: null,
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const cap = {
      id: ID,
      orgId: ORG_ID,
      meterSlug: 'jobs',
      window: MeterCapWindowENUM.MONTH,
      dimensionKey: null,
      dimensionValue: null,
      softCapMicro: 1000000n,
      hardCapMicro: 2000000n,
      thresholdPercents: [80],
      enforceHardCap: true,
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    fees.listForOrg.mockResolvedValue([fee]);
    fees.create.mockResolvedValue(fee);
    fees.update.mockResolvedValue(fee);
    fees.remove.mockResolvedValue(undefined);
    caps.listForOrg.mockResolvedValue([cap]);
    caps.create.mockResolvedValue(cap);
    caps.update.mockResolvedValue(cap);
    caps.remove.mockResolvedValue(undefined);

    expect((await tools.listOrgFeeSchedules({ orgId: ORG_ID })).items).toHaveLength(1);
    await tools.createOrgFeeSchedule({
      orgId: ORG_ID,
      kind: ChargeKindENUM.BASE_FEE,
      cadence: ChargeCadenceENUM.MONTHLY,
      sku: 'platform',
      name: 'Platform',
      amountCents: '5000',
      effectiveFrom: NOW.toISOString(),
    });
    await tools.updateOrgFeeSchedule({ orgId: ORG_ID, feeId: ID, name: 'Platform Pro' });
    await expect(tools.deleteOrgFeeSchedule({ orgId: ORG_ID, feeId: ID })).resolves.toEqual({
      deleted: true,
      orgId: ORG_ID,
      feeId: ID,
    });

    expect((await tools.listOrgMeterCaps({ orgId: ORG_ID })).items).toHaveLength(1);
    await tools.createOrgMeterCap({ orgId: ORG_ID, meterSlug: 'jobs', window: MeterCapWindowENUM.MONTH });
    await tools.updateOrgMeterCap({ orgId: ORG_ID, capId: ID, enforceHardCap: false });
    await expect(tools.deleteOrgMeterCap({ orgId: ORG_ID, capId: ID })).resolves.toEqual({
      deleted: true,
      orgId: ORG_ID,
      capId: ID,
    });
  });

  it('handles billing targets, dryRun submission, submissions history, and billing exports', async () => {
    const target = {
      id: ID,
      orgId: ORG_ID,
      name: 'Stripe',
      type: BillingTargetTypeENUM.STRIPE,
      cadence: 'MONTHLY',
      isActive: true,
      config: {
        type: 'STRIPE',
        mode: 'BOTH',
        stripeCustomerId: 'cus_123',
        apiKey: 'sk_test_123',
        meterEventMap: {},
      },
      createdAt: NOW,
      updatedAt: NOW,
    };
    const sub = {
      id: ID,
      targetId: ID,
      orgId: ORG_ID,
      periodStart: NOW,
      periodEnd: NOW,
      status: 'SUCCEEDED',
      attempts: 1,
      externalRef: 'ext-1',
      totalCents: 0n,
      lineCount: 0,
      outputPreview: null,
      lastError: null,
      submittedAt: NOW,
      createdAt: NOW,
    };
    billingTargets.listTargets.mockResolvedValue([target]);
    billingTargets.getTargetById.mockResolvedValue(target);
    billingTargets.createTarget.mockResolvedValue(target);
    billingTargets.updateTarget.mockResolvedValue(target);
    billingTargets.deleteTarget.mockResolvedValue(undefined);
    billingTargets.preview.mockResolvedValue({ requests: [] });
    billingTargets.submit.mockResolvedValue(sub);
    billingTargets.listSubmissions.mockResolvedValue({ items: [sub], nextCursor: null });
    billingTargets.replaySubmission.mockResolvedValue(sub);

    expect((await tools.listBillingTargets({})).items).toHaveLength(1);
    await tools.getBillingTarget({ id: ID });
    await tools.createBillingTarget({ name: 'Stripe', type: BillingTargetTypeENUM.STRIPE, config: {} });
    await tools.updateBillingTarget({ id: ID, name: 'Stripe 2' });
    await expect(tools.deleteBillingTarget({ id: ID })).resolves.toEqual({ deleted: true, id: ID });
    await tools.previewBillingTarget({
      id: ID,
      orgId: ORG_ID,
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
    });

    const drySub = await tools.submitBillingTarget({
      id: ID,
      orgId: ORG_ID,
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      idempotencyKey: 'sub-1',
      dryRun: true,
    });
    expect(drySub).toMatchObject({ dryRun: true, idempotencyKey: 'sub-1' });
    expect(billingTargets.submit).not.toHaveBeenCalled();

    const liveSub = await tools.submitBillingTarget({
      id: ID,
      orgId: ORG_ID,
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      idempotencyKey: 'sub-1',
    });
    expect(liveSub).toMatchObject({ idempotencyKey: 'sub-1' });
    expect((await tools.listBillingSubmissions({})).items).toHaveLength(1);
    await tools.replayBillingSubmission({ id: ID });

    billingExport.listAll.mockResolvedValue({ items: [], nextCursor: null });
    expect((await tools.listBillingExports({})).items).toEqual([]);

    await expect(tools.triggerBillingExport({ orgId: ORG_ID, period: '1999-12' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(tools.triggerBillingExport({ orgId: ORG_ID, period: '2026-12' })).rejects.toBeInstanceOf(
      BadRequestException,
    );

    billingExport.enqueueRerun.mockResolvedValue(ID);
    exportRunRepo.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: ID,
      orgId: ORG_ID,
      periodStart: new Date('2026-11-01T00:00:00Z'),
      periodEnd: new Date('2026-12-01T00:00:00Z'),
      totalCostCents: 0n,
      eventCount: 0n,
      status: 'pending',
      attemptCount: 0,
      lastError: null,
      httpStatus: null,
      deliveredAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      payloadHash: 'abc',
      builtHash: 'abc',
      breakdownJson: [],
      lateJson: null,
      notBilledJson: [],
    });

    await expect(tools.triggerBillingExport({ orgId: ORG_ID, period: '2026-11' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(tools.triggerBillingExport({ orgId: ORG_ID, period: '2026-11' })).resolves.toMatchObject({
      id: ID,
    });
  });
});
