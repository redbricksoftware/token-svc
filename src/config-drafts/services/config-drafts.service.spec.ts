import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  BillingModeENUM,
  ChargeCadenceENUM,
  ChargeKindENUM,
  MeterAggregationENUM,
  MeterCapWindowENUM,
  PricingModelENUM,
} from '@redbricksoftware/token-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import type { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import type { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import type { CreditPolicyService } from '../../credit-policy/services/credit-policy.service.js';
import type { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import type { DiscountsService } from '../../discounts/services/discounts.service.js';
import type { MeterCapService } from '../../meters/services/meter-cap.service.js';
import type { MetersService } from '../../meters/services/meters.service.js';
import type { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import type { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { FeatureValueTypeENUM } from '../../plans/entities/feature-definition.entity.js';
import type { FeatureDefinitionsService } from '../../plans/services/feature-definitions.service.js';
import type { PlansService } from '../../plans/services/plans.service.js';
import { ConfigDraftKindENUM, ConfigDraftStatusENUM } from '../dto/config-drafts.dto.js';
import type { ConfigDraft } from '../entities/config-draft.entity.js';
import { ConfigDraftsService } from './config-drafts.service.js';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const DRAFT_ID = '01900000-0000-7000-8000-000000002001';
const ORG_ID = '01900000-0000-7000-8000-000000002002';

function makeDraft(overrides: Partial<ConfigDraft> = {}): ConfigDraft {
  return {
    id: DRAFT_ID,
    kind: ConfigDraftKindENUM.PLATFORM_SETUP,
    status: ConfigDraftStatusENUM.DRAFT,
    title: 'Initial Setup',
    description: null,
    sourceSummary: 'Order #42',
    orgId: null,
    payload: {},
    appliedSummary: null,
    createdBy: 'actor-1',
    updatedBy: 'actor-1',
    appliedBy: null,
    appliedAt: null,
    discardedAt: null,
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('ConfigDraftsService', () => {
  const repo = {
    find: jest.fn(),
    findOneBy: jest.fn(),
    create: jest.fn((x: Partial<ConfigDraft>) => ({ ...makeDraft(), ...x })),
    save: jest.fn(async (x: ConfigDraft) => x),
  };
  const creditPricing = { currentOrNull: jest.fn(), setPeg: jest.fn() };
  const creditRateCards = { createDraft: jest.fn(), publish: jest.fn() };
  const features = { listFeatures: jest.fn(), createFeature: jest.fn(), updateFeature: jest.fn() };
  const meters = {
    listMeters: jest.fn(),
    createMeter: jest.fn(),
    updateMeter: jest.fn(),
    createRateCard: jest.fn(),
    publishRateCard: jest.fn(),
  };
  const plans = {
    listPlans: jest.fn(),
    createPlan: jest.fn(),
    updatePlan: jest.fn(),
    getOrgPlan: jest.fn(),
    assignPlanToOrg: jest.fn(),
  };
  const orgs = { get: jest.fn(), create: jest.fn() };
  const creditPolicy = { upsert: jest.fn() };
  const periodClose = { changeTerms: jest.fn() };
  const feeSchedules = { create: jest.fn() };
  const meterCaps = { create: jest.fn() };
  const creditGrants = { grant: jest.fn() };
  const discounts = { assignOrgDiscount: jest.fn() };

  let svc: ConfigDraftsService;

  beforeEach(() => {
    jest.clearAllMocks();
    features.listFeatures.mockResolvedValue([]);
    meters.listMeters.mockResolvedValue([]);
    plans.listPlans.mockResolvedValue([]);
    creditPricing.currentOrNull.mockResolvedValue(null);
    orgs.get.mockResolvedValue({ id: ORG_ID, name: 'Acme' });
    plans.getOrgPlan.mockResolvedValue(null);

    svc = new ConfigDraftsService(
      repo as unknown as Repository<ConfigDraft>,
      creditPricing as unknown as CreditPricingService,
      creditRateCards as unknown as CreditRateCardService,
      features as unknown as FeatureDefinitionsService,
      meters as unknown as MetersService,
      plans as unknown as PlansService,
      orgs as unknown as OrganizationsService,
      creditPolicy as unknown as CreditPolicyService,
      periodClose as unknown as PeriodCloseService,
      feeSchedules as unknown as OrgFeeSchedulesService,
      meterCaps as unknown as MeterCapService,
      creditGrants as unknown as CreditGrantService,
      discounts as unknown as DiscountsService,
    );
  });

  it('validates create/update/discard invariants and revision locking', async () => {
    await expect(
      svc.createDraft({ kind: ConfigDraftKindENUM.PLATFORM_SETUP, title: '  ', payload: {} }, 'a'),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.createDraft(
        {
          kind: ConfigDraftKindENUM.PLATFORM_SETUP,
          title: 'Bad peg',
          payload: { creditPegMicroCents: 'abc' },
        },
        'a',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.createDraft(
        {
          kind: ConfigDraftKindENUM.PLATFORM_SETUP,
          title: 'No tiers',
          payload: {
            meters: [
              {
                slug: 's',
                displayName: 'S',
                unit: 'u',
                aggregation: MeterAggregationENUM.SUM,
                rateCard: { version: 'v1', pricingModel: PricingModelENUM.GRADUATED, tiers: [] },
              },
            ],
          },
        },
        'a',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    repo.findOneBy.mockResolvedValue(null);
    await expect(svc.getDraftById(DRAFT_ID)).rejects.toBeInstanceOf(NotFoundException);

    const created = await svc.createDraft(
      { kind: ConfigDraftKindENUM.ORG_DEAL, title: 'Deal 1', orgId: ORG_ID, payload: {} },
      'actor-1',
    );
    expect(created.revision).toBe(1);
    expect(orgs.get).toHaveBeenCalledWith(ORG_ID);

    repo.findOneBy.mockResolvedValue(makeDraft({ revision: 2 }));
    await expect(
      svc.updateDraft(DRAFT_ID, { title: 'X', expectedRevision: 1 }, 'actor-2'),
    ).rejects.toBeInstanceOf(ConflictException);

    const updated = await svc.updateDraft(
      DRAFT_ID,
      { title: 'Updated Deal', description: 'd', sourceSummary: 's', expectedRevision: 2, payload: {} },
      'actor-2',
    );
    expect(updated.revision).toBe(3);

    repo.findOneBy.mockResolvedValue(makeDraft({ status: ConfigDraftStatusENUM.APPLIED }));
    await expect(svc.discardDraft(DRAFT_ID, 'actor-2')).rejects.toBeInstanceOf(ConflictException);

    repo.findOneBy.mockResolvedValue(makeDraft());
    const discarded = await svc.discardDraft(DRAFT_ID, 'actor-2');
    expect(discarded.status).toBe(ConfigDraftStatusENUM.DISCARDED);
    expect(discarded.discardedAt).toBeInstanceOf(Date);
  });

  it('computes diff across platform setup and org deal items', async () => {
    creditPricing.currentOrNull.mockResolvedValue(1_000_000n);
    features.listFeatures.mockResolvedValue([
      { id: 'f1', key: 'sso', name: 'SSO', valueType: FeatureValueTypeENUM.BOOLEAN, defaultValue: false },
    ]);
    meters.listMeters.mockResolvedValue([
      { id: 'm1', slug: 'seats', displayName: 'Seats', unit: 'seat', aggregation: MeterAggregationENUM.MAX },
    ]);
    plans.listPlans.mockResolvedValue([]);

    const draft = makeDraft({
      kind: ConfigDraftKindENUM.ORG_DEAL,
      payload: {
        creditPegMicroCents: '1000000',
        creditRateCard: {
          slug: 'std',
          version: 'v1',
          llmSlug: 'anthropic',
          modelSlug: 'claude',
          inPerCredit: 100,
          outPerCredit: 50,
          cacheReadPerCredit: 500,
          cacheWritePerCredit: 80,
          publishImmediately: true,
        },
        features: [
          { key: 'sso', name: 'SSO Pro', valueType: FeatureValueTypeENUM.BOOLEAN, defaultValue: true },
        ],
        meters: [
          {
            slug: 'seats',
            displayName: 'Active Seats',
            unit: 'seat',
            aggregation: MeterAggregationENUM.MAX,
            rateCard: {
              version: 'v2',
              pricingModel: PricingModelENUM.PER_UNIT,
              unitPriceMicroCents: '500000000',
            },
          },
        ],
        plan: { slug: 'pro', name: 'Pro' },
        orgDeal: {
          orgName: 'New Co',
          planSlug: 'pro',
          creditPolicyOverrides: { allotmentCredits: '5000' },
          customFeeSchedules: [
            {
              kind: ChargeKindENUM.BASE_FEE,
              cadence: ChargeCadenceENUM.MONTHLY,
              sku: 'base',
              name: 'Base',
              amountCents: '5000',
            },
          ],
          customMeterCaps: [
            { meterSlug: 'seats', window: MeterCapWindowENUM.MONTH, hardCap: '100' },
          ],
          discounts: [{ templateCode: 'LAUNCH' }],
          creditGrants: [{ amountCredits: '1000', reason: 'Welcome' }],
        },
      },
    });

    const diff = await svc.computeDiff(draft);
    expect(diff.counts.unchanged).toBe(1); // credit peg unchanged
    expect(diff.counts.create).toBeGreaterThanOrEqual(5);
    expect(diff.counts.update).toBe(3); // feature + meter + credit policy overrides
    expect(diff.counts.attach).toBe(2); // plan assignment + discount
  });

  it('supports dryRun apply and executes full dependency-ordered live apply', async () => {
    const draft = makeDraft({
      kind: ConfigDraftKindENUM.ORG_DEAL,
      payload: {
        creditPegMicroCents: '1000000',
        features: [{ key: 'sso', name: 'SSO', valueType: FeatureValueTypeENUM.BOOLEAN, defaultValue: true }],
        creditRateCard: {
          slug: 'std',
          version: 'v1',
          llmSlug: 'anthropic',
          modelSlug: 'claude',
          inPerCredit: 100,
          outPerCredit: 50,
          cacheReadPerCredit: 500,
          cacheWritePerCredit: 80,
          publishImmediately: true,
        },
        meters: [
          {
            slug: 'seats',
            displayName: 'Seats',
            unit: 'seat',
            aggregation: MeterAggregationENUM.MAX,
            rateCard: {
              version: 'v1',
              pricingModel: PricingModelENUM.PER_UNIT,
              unitPriceMicroCents: '500000000',
              publishImmediately: true,
            },
          },
        ],
        plan: { slug: 'pro', name: 'Pro' },
        orgDeal: {
          orgName: 'New Co',
          planSlug: 'pro',
          creditPolicyOverrides: { billingMode: BillingModeENUM.PREPAID, allotmentCredits: '5000' },
          customFeeSchedules: [
            {
              kind: ChargeKindENUM.BASE_FEE,
              cadence: ChargeCadenceENUM.MONTHLY,
              sku: 'base',
              name: 'Base',
              amountCents: '5000',
            },
          ],
          customMeterCaps: [{ meterSlug: 'seats', window: MeterCapWindowENUM.MONTH, hardCap: '50' }],
          discounts: [{ templateCode: 'LAUNCH' }],
          creditGrants: [{ amountCredits: '250', reason: 'Onboarding' }],
        },
      },
    });
    repo.findOneBy.mockResolvedValue(draft);
    creditRateCards.createDraft.mockResolvedValue({ id: 'crc-1', revision: 1 });
    meters.createMeter.mockResolvedValue({ id: 'm-1' });
    meters.createRateCard.mockResolvedValue({ id: 'mrc-1' });
    plans.createPlan.mockResolvedValue({ id: 'p-1' });
    orgs.create.mockResolvedValue({ id: ORG_ID, name: 'New Co' });
    plans.assignPlanToOrg.mockResolvedValue({ id: 'pa-1' });
    feeSchedules.create.mockResolvedValue({ id: 'fs-1' });
    meterCaps.create.mockResolvedValue({ id: 'mc-1' });
    creditGrants.grant.mockResolvedValue({ id: 'cg-1' });

    const dry = await svc.applyDraft(DRAFT_ID, 'admin-1', { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(orgs.create).not.toHaveBeenCalled();

    const applied = await svc.applyDraft(DRAFT_ID, 'admin-1', { expectedRevision: 1 });
    expect(applied.dryRun).toBe(false);
    expect(applied.draft.status).toBe(ConfigDraftStatusENUM.APPLIED);
    expect(creditPricing.setPeg).toHaveBeenCalledTimes(1);
    expect(features.createFeature).toHaveBeenCalledTimes(1);
    expect(creditRateCards.publish).toHaveBeenCalledWith('crc-1', { expectedRevision: 1 });
    expect(meters.publishRateCard).toHaveBeenCalledWith('mrc-1');
    expect(plans.assignPlanToOrg).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ planSlug: 'pro', discounts: [{ templateCode: 'LAUNCH' }] }),
    );
    expect(periodClose.changeTerms).toHaveBeenCalledTimes(1);
    expect(feeSchedules.create).toHaveBeenCalledTimes(1);
    expect(meterCaps.create).toHaveBeenCalledTimes(1);
    expect(creditGrants.grant).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: `draft:${DRAFT_ID}:grant:0` }),
    );
  });

  it('assigns standalone discounts when ORG_DEAL has no plan assignment', async () => {
    repo.findOneBy.mockResolvedValue(
      makeDraft({
        kind: ConfigDraftKindENUM.ORG_DEAL,
        orgId: ORG_ID,
        payload: {
          orgDeal: { orgId: ORG_ID, discounts: [{ templateCode: 'VIP' }] },
        },
      }),
    );
    discounts.assignOrgDiscount.mockResolvedValue({ id: 'd-1' });

    const res = await svc.applyDraft(DRAFT_ID, 'admin-1');
    expect(res.appliedSummary?.discounts).toEqual(['d-1']);
    expect(discounts.assignOrgDiscount).toHaveBeenCalledTimes(1);
  });
});
