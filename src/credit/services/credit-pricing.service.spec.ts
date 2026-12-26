import type { Repository } from 'typeorm';
import type { CreditPricing } from '../entities/credit-pricing.entity.js';
import { CreditPricingService } from './credit-pricing.service.js';

describe('CreditPricingService', () => {
  it('resolves latest effective peg or returns null / throws', async () => {
    const findOne = jest.fn().mockResolvedValueOnce({ creditValueMicroCents: 1000n }).mockResolvedValueOnce(null);
    const repo = { findOne } as unknown as Repository<CreditPricing>;
    const svc = new CreditPricingService(repo);

    expect(await svc.resolveAt(new Date('2026-01-01T00:00:00.000Z'))).toBe(1000n);
    await expect(svc.resolveAt(new Date('2020-01-01T00:00:00.000Z'))).rejects.toThrow('no credit peg effective');
  });

  it('current and currentOrNull delegate to resolveAt/resolveAtOrNull', async () => {
    const findOne = jest.fn().mockResolvedValueOnce({ creditValueMicroCents: 2500n }).mockResolvedValueOnce(null);
    const repo = { findOne } as unknown as Repository<CreditPricing>;
    const svc = new CreditPricingService(repo);

    expect(await svc.current()).toBe(2500n);
    expect(await svc.currentOrNull()).toBeNull();
  });

  it('setPeg creates and saves immutable peg row', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const create = jest.fn((d: unknown) => d);
    const save = jest.fn(async (d: unknown) => ({ id: 'peg-1', ...(d as object) }));
    const repo = { create, save } as unknown as Repository<CreditPricing>;
    const svc = new CreditPricingService(repo);

    const saved = await svc.setPeg(5000n, now, 'admin-1');
    expect(saved).toEqual({ id: 'peg-1', creditValueMicroCents: 5000n, effectiveFrom: now, createdBy: 'admin-1' });
  });
});
