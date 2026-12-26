import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ChargeCadenceENUM,
  type CreateOrgFeeScheduleDTO,
  type UpdateOrgFeeScheduleDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Repository } from 'typeorm';
import { OrgFeeSchedule } from '../entities/org-fee-schedule.entity.js';

@Injectable()
export class OrgFeeSchedulesService {
  constructor(@InjectRepository(OrgFeeSchedule) private readonly repo: Repository<OrgFeeSchedule>) {}

  listForOrg(orgId: string): Promise<OrgFeeSchedule[]> {
    return this.repo.find({ where: { orgId }, order: { createdAt: 'DESC' } });
  }

  async create(orgId: string, dto: CreateOrgFeeScheduleDTO): Promise<OrgFeeSchedule> {
    const row = this.repo.create({
      orgId,
      kind: dto.kind,
      cadence: dto.cadence,
      sku: dto.sku,
      name: dto.name,
      amountCents: BigInt(dto.amountCents),
      currency: dto.currency ?? 'USD',
      featureKey: dto.featureKey ?? null,
      effectiveFrom: new Date(dto.effectiveFrom),
      effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : null,
      isActive: true,
    });
    return this.repo.save(row);
  }

  async update(orgId: string, feeId: string, dto: UpdateOrgFeeScheduleDTO): Promise<OrgFeeSchedule> {
    const row = await this.repo.findOneBy({ id: feeId, orgId });
    if (!row) throw new NotFoundException(`fee schedule ${feeId} not found`);
    if (dto.name !== undefined) row.name = dto.name;
    if (dto.amountCents !== undefined) row.amountCents = BigInt(dto.amountCents);
    if (dto.featureKey !== undefined) row.featureKey = dto.featureKey;
    if (dto.effectiveTo !== undefined) row.effectiveTo = dto.effectiveTo ? new Date(dto.effectiveTo) : null;
    if (dto.isActive !== undefined) row.isActive = dto.isActive;
    return this.repo.save(row);
  }

  async remove(orgId: string, feeId: string): Promise<void> {
    const res = await this.repo.delete({ id: feeId, orgId });
    if (!res.affected) throw new NotFoundException(`fee schedule ${feeId} not found`);
  }

  async applicableFeesForPeriod(orgId: string, from: Date, to: Date): Promise<OrgFeeSchedule[]> {
    const all = await this.repo.find({ where: { orgId, isActive: true }, order: { sku: 'ASC' } });
    return all.filter((f) => {
      if (f.effectiveTo && f.effectiveTo <= from) return false;
      if (f.effectiveFrom >= to) return false;
      if (f.cadence === ChargeCadenceENUM.ONE_TIME) {
        return f.effectiveFrom >= from && f.effectiveFrom < to;
      }
      return true;
    });
  }
}
