import type { PlansService } from '../services/plans.service.js';
import { AdminOrgPlanController } from './admin-org-plan.controller.js';

describe('AdminOrgPlanController', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const assignment = {
    id: 'a1',
    orgId: 'o1',
    planId: 'p1',
    plan: { id: 'p1', slug: 'pro', name: 'Pro', entitlements: {}, feeDefaults: [], meterCapDefaults: [], createdAt: now, updatedAt: now },
    effectiveFrom: now,
    effectiveTo: null,
    entitlementOverrides: {},
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };

  it('gets, assigns, unassigns, and resolves entitlements', async () => {
    const plans = {
      getOrgPlan: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(assignment),
      assignPlanToOrg: jest.fn().mockResolvedValue(assignment),
      unassignPlanFromOrg: jest.fn().mockResolvedValue(undefined),
      resolveOrgEntitlements: jest.fn().mockResolvedValue({ orgId: 'o1' }),
    } as unknown as PlansService;
    const ctrl = new AdminOrgPlanController(plans);

    expect(await ctrl.getPlan('o1')).toBeNull();
    expect((await ctrl.getPlan('o1'))?.id).toBe('a1');
    expect((await ctrl.assignPlan('o1', { planSlug: 'pro' })).id).toBe('a1');
    await ctrl.unassignPlan('o1');
    expect(plans.unassignPlanFromOrg).toHaveBeenCalledWith('o1');
    expect(await ctrl.getEntitlements('o1')).toEqual({ orgId: 'o1' });
  });
});
