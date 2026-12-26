import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { McpContext } from '@nestjs/mcp';
import type { MeterAggregationService } from '../../meters/services/meter-aggregation.service.js';
import type { MeterAnalyticsService } from '../../meters/services/meter-analytics.service.js';
import { FeatureValueTypeENUM } from '../../plans/entities/feature-definition.entity.js';
import type { FeatureDefinitionsService } from '../../plans/services/feature-definitions.service.js';
import type { PlansService } from '../../plans/services/plans.service.js';
import { McpPlansFeaturesTools } from './mcp-plans-features.tools.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const ID = '01900000-0000-7000-8000-000000000201';
const ORG_ID = '01900000-0000-7000-8000-000000000202';
const PLAN_ID = '01900000-0000-7000-8000-000000000203';

function orgCtx(orgId?: string): McpContext {
  return {
    request: orgId ? { mcpPrincipal: { orgId } } : {},
  } as unknown as McpContext;
}

describe('McpPlansFeaturesTools', () => {
  const features = {
    listFeatures: jest.fn(),
    getFeatureById: jest.fn(),
    createFeature: jest.fn(),
    updateFeature: jest.fn(),
    deleteFeature: jest.fn(),
  };
  const plans = {
    listPlans: jest.fn(),
    getPlanById: jest.fn(),
    createPlan: jest.fn(),
    updatePlan: jest.fn(),
    deletePlan: jest.fn(),
    getOrgPlan: jest.fn(),
    assignPlanToOrg: jest.fn(),
    unassignPlanFromOrg: jest.fn(),
    resolveOrgEntitlements: jest.fn(),
  };
  const meterAgg = { buildOrgPeriodSummary: jest.fn() };
  const meterAnalytics = { getMeterBreakdown: jest.fn() };

  let tools: McpPlansFeaturesTools;

  beforeEach(() => {
    jest.clearAllMocks();
    tools = new McpPlansFeaturesTools(
      features as unknown as FeatureDefinitionsService,
      plans as unknown as PlansService,
      meterAgg as unknown as MeterAggregationService,
      meterAnalytics as unknown as MeterAnalyticsService,
    );
  });

  it('handles feature CRUD tools', async () => {
    const feat = {
      id: ID,
      key: 'sso',
      name: 'SSO',
      description: null,
      valueType: FeatureValueTypeENUM.BOOLEAN,
      options: null,
      defaultValue: false,
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    features.listFeatures.mockResolvedValue([feat]);
    features.getFeatureById.mockResolvedValue(feat);
    features.createFeature.mockResolvedValue(feat);
    features.updateFeature.mockResolvedValue(feat);
    features.deleteFeature.mockResolvedValue(undefined);

    expect((await tools.listFeatures()).items).toHaveLength(1);
    expect((await tools.getFeature({ id: ID })).key).toBe('sso');
    await tools.createFeature({ key: 'sso', name: 'SSO', valueType: FeatureValueTypeENUM.BOOLEAN });
    await tools.updateFeature({ id: ID, name: 'Single Sign-On' });
    expect(features.updateFeature).toHaveBeenCalledWith(ID, { name: 'Single Sign-On' });
    await expect(tools.deleteFeature({ id: ID })).resolves.toEqual({ deleted: true, id: ID });
  });

  it('handles plan CRUD, org plan assignment with dryRun, and entitlements', async () => {
    const plan = {
      id: PLAN_ID,
      slug: 'pro',
      name: 'Pro',
      description: null,
      isActive: true,
      creditPolicyDefaults: null,
      feeDefaults: [],
      meterCapDefaults: [],
      entitlements: { sso: true },
      createdAt: NOW,
      updatedAt: NOW,
    };
    const assignment = {
      id: ID,
      orgId: ORG_ID,
      planId: PLAN_ID,
      plan,
      effectiveFrom: NOW,
      effectiveTo: null,
      entitlementOverrides: {},
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    plans.listPlans.mockResolvedValue([plan]);
    plans.getPlanById.mockResolvedValue(plan);
    plans.createPlan.mockResolvedValue(plan);
    plans.updatePlan.mockResolvedValue(plan);
    plans.deletePlan.mockResolvedValue(undefined);
    plans.getOrgPlan.mockResolvedValueOnce(null).mockResolvedValueOnce(assignment);
    plans.assignPlanToOrg.mockResolvedValue(assignment);
    plans.unassignPlanFromOrg.mockResolvedValue(undefined);
    plans.resolveOrgEntitlements.mockResolvedValue({ orgId: ORG_ID, entitlements: { sso: true } });

    expect((await tools.listPlans()).items).toHaveLength(1);
    expect((await tools.getPlan({ id: PLAN_ID })).slug).toBe('pro');
    await tools.createPlan({ slug: 'pro', name: 'Pro' });
    await tools.updatePlan({ id: PLAN_ID, name: 'Pro v2' });
    await expect(tools.deletePlan({ id: PLAN_ID })).resolves.toEqual({ deleted: true, id: PLAN_ID });

    await expect(tools.getOrgPlan({ orgId: ORG_ID })).resolves.toBeNull();
    const preview = await tools.assignOrgPlan({ orgId: ORG_ID, planId: PLAN_ID, dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, orgId: ORG_ID });
    expect(plans.assignPlanToOrg).not.toHaveBeenCalled();

    await tools.assignOrgPlan({ orgId: ORG_ID, planId: PLAN_ID, applyDefaults: false });
    expect(plans.assignPlanToOrg).toHaveBeenCalledWith(ORG_ID, { planId: PLAN_ID, applyDefaults: false });

    const operatorCtx = {
      request: { mcpPrincipal: { actorId: 'op-1', scopes: new Set(['token:admin:read', 'token:admin:write']) } },
    } as unknown as McpContext;
    await expect(tools.assignOrgPlan({ orgId: ORG_ID, planId: PLAN_ID }, operatorCtx)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      tools.assignOrgPlan({ orgId: ORG_ID, planId: PLAN_ID, applyDefaults: false }, operatorCtx),
    ).resolves.toBeDefined();

    const billingCtx = {
      request: {
        mcpPrincipal: {
          actorId: 'bill-1',
          scopes: new Set(['token:admin:read', 'token:admin:write', 'token:billing:admin']),
        },
      },
    } as unknown as McpContext;
    await expect(tools.assignOrgPlan({ orgId: ORG_ID, planId: PLAN_ID }, billingCtx)).resolves.toBeDefined();

    await expect(tools.unassignOrgPlan({ orgId: ORG_ID })).resolves.toEqual({ unassigned: true, orgId: ORG_ID });
    await expect(tools.getOrgEntitlements({ orgId: ORG_ID })).resolves.toMatchObject({ orgId: ORG_ID });
  });

  it('pins org self-service tools to principal.orgId and throws UnauthorizedException when missing', async () => {
    await expect(tools.orgGetEntitlements({}, orgCtx())).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      tools.orgGetMeterUsageSummary(
        { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
        orgCtx(),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      tools.orgGetMeterUsageBreakdown(
        { meterSlug: 'jobs', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
        orgCtx(),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    plans.resolveOrgEntitlements.mockResolvedValue({ orgId: ORG_ID });
    meterAgg.buildOrgPeriodSummary.mockResolvedValue({ totalCents: '0' });
    meterAnalytics.getMeterBreakdown.mockResolvedValue({ buckets: [] });

    await tools.orgGetEntitlements({}, orgCtx(ORG_ID));
    expect(plans.resolveOrgEntitlements).toHaveBeenCalledWith(ORG_ID);

    await expect(
      tools.orgGetMeterUsageSummary(
        { from: '2026-12-05T00:00:00Z', to: '2026-12-02T00:00:00Z' },
        orgCtx(ORG_ID),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await tools.orgGetMeterUsageSummary(
      { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
      orgCtx(ORG_ID),
    );
    expect(meterAgg.buildOrgPeriodSummary).toHaveBeenCalledWith(
      ORG_ID,
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-02T00:00:00Z'),
    );

    await tools.orgGetMeterUsageBreakdown(
      { meterSlug: 'jobs', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', granularity: 'day' },
      orgCtx(ORG_ID),
    );
    expect(meterAnalytics.getMeterBreakdown).toHaveBeenCalledWith(ORG_ID, {
      meterSlug: 'jobs',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      granularity: 'day',
    });
  });
});
