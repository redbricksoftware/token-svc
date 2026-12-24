import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { CreditPricing } from '../entities/credit-pricing.entity.js';

/** Effective-dated credit peg resolution. Rows are append-only (immutable) — setPeg only inserts, never updates. */
@Injectable()
export class CreditPricingService {
  constructor(@InjectRepository(CreditPricing) private readonly repo: Repository<CreditPricing>) {}

  async resolveAt(at: Date): Promise<bigint> {
    const value = await this.resolveAtOrNull(at);
    if (value === null) throw new Error(`no credit peg effective at ${at.toISOString()}`);
    return value;
  }

  /** Nullable variant for callers where an unconfigured peg is an expected state (admin GET peg → 404), not a fault. */
  async resolveAtOrNull(at: Date): Promise<bigint | null> {
    const row = await this.repo.findOne({ where: { effectiveFrom: LessThanOrEqual(at) }, order: { effectiveFrom: 'DESC', createdAt: 'DESC' } });
    return row ? row.creditValueMicroCents : null;
  }

  async current(): Promise<bigint> {
    return this.resolveAt(new Date());
  }

  async currentOrNull(): Promise<bigint | null> {
    return this.resolveAtOrNull(new Date());
  }

  async setPeg(creditValueMicroCents: bigint, effectiveFrom: Date, createdBy: string): Promise<CreditPricing> {
    return this.repo.save(this.repo.create({ creditValueMicroCents, effectiveFrom, createdBy }));
  }
}
