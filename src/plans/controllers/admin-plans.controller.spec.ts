import type { PlansService } from '../services/plans.service.js';
import { AdminPlansController } from './admin-plans.controller.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const plan = {
  id: '01900000-0000-7000-8000-000000000502',
  slug: 'enterprise',
  name: 'Enterprise',
  description: null,
  isActive: true,
  creditPolicyDefaults: null,
  feeDefaults: [],
  meterCapDefaults: [],
  entitlements: { sso: true },
  createdAt: NOW,
  updatedAt: NOW,
};

describe('AdminPlansController', () => {
  const service = {
    listPlans: jest.fn(),
    getPlanById: jest.fn(),
    createPlan: jest.fn(),
    updatePlan: jest.fn(),
    deletePlan: jest.fn(),
  };

  let controller: AdminPlansController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new AdminPlansController(service as unknown as PlansService);
  });

  it('delegates CRUD endpoints to PlansService', async () => {
    service.listPlans.mockResolvedValue([plan]);
    service.getPlanById.mockResolvedValue(plan);
    service.createPlan.mockResolvedValue(plan);
    service.updatePlan.mockResolvedValue(plan);
    service.deletePlan.mockResolvedValue(undefined);

    expect((await controller.list()).items).toHaveLength(1);
    expect((await controller.get(plan.id)).slug).toBe('enterprise');
    expect((await controller.create({ slug: 'enterprise', name: 'Enterprise' })).id).toBe(plan.id);
    expect((await controller.update(plan.id, { name: 'Enterprise+' })).id).toBe(plan.id);
    await expect(controller.remove(plan.id)).resolves.toBeUndefined();
    expect(service.deletePlan).toHaveBeenCalledWith(plan.id);
  });
});
