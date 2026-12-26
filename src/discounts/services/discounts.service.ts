import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
  type AssignOrgDiscountInputDTO,
  type CreateDiscountTemplateDTO,
  type CreateOrgDiscountDTO,
  type OrgPeriodRatingSummaryDTO,
  type UpdateDiscountTemplateDTO,
  type UpdateOrgDiscountDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { EntityManager, In, Repository } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { FeatureDefinition } from '../../plans/entities/feature-definition.entity.js';
import { DiscountTemplate } from '../entities/discount-template.entity.js';
import { OrgDiscountApplication } from '../entities/org-discount-application.entity.js';
import { OrgDiscount } from '../entities/org-discount.entity.js';
import type { DiscountRule } from './discount-rating.service.js';

function defaultApplyOrder(type: DiscountTypeENUM, scope: DiscountScopeTypeENUM): number {
  if (type === DiscountTypeENUM.BONUS_UNITS) return 10;
  if (type === DiscountTypeENUM.FIXED_UNIT_PRICE) return 20;
  if (scope === DiscountScopeTypeENUM.ALL_CHARGES) {
    return type === DiscountTypeENUM.PERCENTAGE ? 50 : 60;
  }
  return type === DiscountTypeENUM.PERCENTAGE ? 30 : 40;
}

export function orgDiscountToRule(d: OrgDiscount): DiscountRule {
  return {
    id: d.id,
    code: d.code,
    name: d.name,
    discountType: d.discountType,
    percentBps: d.percentBps,
    amountCents: d.amountCents,
    bonusQuantityMicro: d.bonusQuantityMicro,
    overrideUnitPriceMicroCents: d.overrideUnitPriceMicroCents,
    currency: d.currency,
    scopeType: d.scopeType,
    scopeTargets: d.scopeTargets ?? {},
    maxDiscountCentsPerPeriod: d.maxDiscountCentsPerPeriod,
    maxTotalDiscountCents: d.maxTotalDiscountCents,
    minSubtotalCents: d.minSubtotalCents,
    stackingMode: d.stackingMode,
    compoundMode: d.compoundMode,
    applyOrder: d.applyOrder,
    appliesToCustomRates: Boolean(d.appliesToCustomRates),
    creditImpact: d.creditImpact,
    durationType: d.durationType,
    durationPeriods: d.durationPeriods,
    effectiveFrom: d.effectiveFrom,
    effectiveTo: d.effectiveTo,
    status: d.status,
  };
}

@Injectable()
export class DiscountsService {
  constructor(
    @InjectRepository(DiscountTemplate) private readonly templatesRepo: Repository<DiscountTemplate>,
    @InjectRepository(OrgDiscount) private readonly orgDiscountsRepo: Repository<OrgDiscount>,
    @InjectRepository(OrgDiscountApplication) private readonly appsRepo: Repository<OrgDiscountApplication>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @Optional() @InjectRepository(FeatureDefinition) private readonly featuresRepo?: Repository<FeatureDefinition>,
  ) {}

  private validateDiscountValues(input: {
    discountType: DiscountTypeENUM;
    percentBps?: number | null;
    amountCents?: bigint | null;
    bonusQuantityMicro?: bigint | null;
    overrideUnitPriceMicroCents?: bigint | null;
    scopeType: DiscountScopeTypeENUM;
    scopeTargets?: Record<string, unknown> | null;
    durationType?: DiscountDurationTypeENUM;
    durationPeriods?: number | null;
  }): void {
    switch (input.discountType) {
      case DiscountTypeENUM.PERCENTAGE:
        if (!input.percentBps || input.percentBps < 1 || input.percentBps > 10_000) {
          throw new BadRequestException('percentBps must be between 1 and 10000 for PERCENTAGE discounts');
        }
        break;
      case DiscountTypeENUM.FIXED_AMOUNT:
        if (input.amountCents === null || input.amountCents === undefined || input.amountCents <= 0n) {
          throw new BadRequestException('amountCents must be positive for FIXED_AMOUNT discounts');
        }
        break;
      case DiscountTypeENUM.BONUS_UNITS:
        if (input.bonusQuantityMicro === null || input.bonusQuantityMicro === undefined || input.bonusQuantityMicro <= 0n) {
          throw new BadRequestException('bonusQuantityMicro must be positive for BONUS_UNITS discounts');
        }
        if (input.scopeType !== DiscountScopeTypeENUM.METER && input.scopeType !== DiscountScopeTypeENUM.ALL_METERS && input.scopeType !== DiscountScopeTypeENUM.FEATURE_TAG) {
          throw new BadRequestException('BONUS_UNITS discounts must target METER, ALL_METERS, or FEATURE_TAG');
        }
        break;
      case DiscountTypeENUM.FIXED_UNIT_PRICE:
        if (input.overrideUnitPriceMicroCents === null || input.overrideUnitPriceMicroCents === undefined || input.overrideUnitPriceMicroCents < 0n) {
          throw new BadRequestException('overrideUnitPriceMicroCents must be non-negative for FIXED_UNIT_PRICE discounts');
        }
        if (input.scopeType !== DiscountScopeTypeENUM.METER && input.scopeType !== DiscountScopeTypeENUM.FEATURE_TAG) {
          throw new BadRequestException('FIXED_UNIT_PRICE discounts must target METER or FEATURE_TAG');
        }
        break;
    }

    if (input.durationType === DiscountDurationTypeENUM.FIXED_PERIODS && (!input.durationPeriods || input.durationPeriods < 1)) {
      throw new BadRequestException('durationPeriods must be >= 1 when durationType is FIXED_PERIODS');
    }
  }

  private async validateFeatureKeys(featureKeys?: string[] | null): Promise<void> {
    if (!this.featuresRepo || !featureKeys?.length) return;
    const found = await this.featuresRepo.find({ where: { key: In(featureKeys) } });
    const foundSet = new Set(found.map((f) => f.key));
    const missing = featureKeys.filter((k) => !foundSet.has(k));
    if (missing.length > 0) {
      throw new BadRequestException(`Unknown featureKey(s): ${missing.join(', ')}`);
    }
  }

  // --- Template Catalog ---

  listTemplates(opts: { isActive?: boolean } = {}): Promise<DiscountTemplate[]> {
    return this.templatesRepo.find({
      where: opts.isActive !== undefined ? { isActive: opts.isActive } : {},
      order: { code: 'ASC' },
    });
  }

  async getTemplateById(id: string): Promise<DiscountTemplate> {
    const t = await this.templatesRepo.findOneBy({ id });
    if (!t) throw new NotFoundException(`discount template ${id} not found`);
    return t;
  }

  async getTemplateByCode(code: string): Promise<DiscountTemplate> {
    const t = await this.templatesRepo.findOneBy({ code });
    if (!t) throw new NotFoundException(`discount template '${code}' not found`);
    return t;
  }

  async createTemplate(dto: CreateDiscountTemplateDTO): Promise<DiscountTemplate> {
    const existing = await this.templatesRepo.findOneBy({ code: dto.code });
    if (existing) throw new ConflictException(`discount template '${dto.code}' already exists`);

    const amountCents = dto.amountCents != null ? BigInt(dto.amountCents) : null;
    const bonusQuantityMicro = dto.bonusQuantityMicro != null ? BigInt(dto.bonusQuantityMicro) : null;
    const overrideUnitPriceMicroCents = dto.overrideUnitPriceMicroCents != null ? BigInt(dto.overrideUnitPriceMicroCents) : null;

    this.validateDiscountValues({
      discountType: dto.discountType,
      percentBps: dto.percentBps ?? null,
      amountCents,
      bonusQuantityMicro,
      overrideUnitPriceMicroCents,
      scopeType: dto.scopeType,
      scopeTargets: (dto.scopeTargets ?? {}) as Record<string, unknown>,
      durationType: dto.durationType ?? DiscountDurationTypeENUM.FOREVER,
      durationPeriods: dto.durationPeriods ?? null,
    });
    await this.validateFeatureKeys(dto.scopeTargets?.featureKeys);

    const entity = this.templatesRepo.create({
      code: dto.code,
      name: dto.name,
      description: dto.description ?? null,
      discountType: dto.discountType,
      percentBps: dto.percentBps ?? null,
      amountCents,
      bonusQuantityMicro,
      overrideUnitPriceMicroCents,
      currency: dto.currency ?? 'USD',
      scopeType: dto.scopeType,
      scopeTargets: dto.scopeTargets ?? {},
      maxDiscountCentsPerPeriod: dto.maxDiscountCentsPerPeriod != null ? BigInt(dto.maxDiscountCentsPerPeriod) : null,
      maxTotalDiscountCents: dto.maxTotalDiscountCents != null ? BigInt(dto.maxTotalDiscountCents) : null,
      minSubtotalCents: dto.minSubtotalCents != null ? BigInt(dto.minSubtotalCents) : null,
      stackingMode: dto.stackingMode ?? DiscountStackingModeENUM.STACKABLE,
      compoundMode: dto.compoundMode ?? DiscountCompoundModeENUM.COMPOUND,
      applyOrder: dto.applyOrder ?? defaultApplyOrder(dto.discountType, dto.scopeType),
      appliesToCustomRates: Boolean(dto.appliesToCustomRates),
      creditImpact: dto.creditImpact ?? DiscountCreditImpactENUM.BILLING_ONLY,
      durationType: dto.durationType ?? DiscountDurationTypeENUM.FOREVER,
      durationPeriods: dto.durationPeriods ?? null,
      eligiblePlanSlugs: dto.eligiblePlanSlugs ?? null,
      isActive: dto.isActive ?? true,
    });
    return this.templatesRepo.save(entity);
  }

  async updateTemplate(id: string, dto: UpdateDiscountTemplateDTO): Promise<DiscountTemplate> {
    const t = await this.getTemplateById(id);
    if (dto.name !== undefined) t.name = dto.name;
    if (dto.description !== undefined) t.description = dto.description;
    if (dto.percentBps !== undefined) t.percentBps = dto.percentBps;
    if (dto.amountCents !== undefined) t.amountCents = dto.amountCents === null ? null : BigInt(dto.amountCents);
    if (dto.bonusQuantityMicro !== undefined) {
      t.bonusQuantityMicro = dto.bonusQuantityMicro === null ? null : BigInt(dto.bonusQuantityMicro);
    }
    if (dto.overrideUnitPriceMicroCents !== undefined) {
      t.overrideUnitPriceMicroCents =
        dto.overrideUnitPriceMicroCents === null ? null : BigInt(dto.overrideUnitPriceMicroCents);
    }
    if (dto.scopeTargets !== undefined) {
      await this.validateFeatureKeys(dto.scopeTargets.featureKeys);
      t.scopeTargets = dto.scopeTargets;
    }
    if (dto.maxDiscountCentsPerPeriod !== undefined) {
      t.maxDiscountCentsPerPeriod = dto.maxDiscountCentsPerPeriod === null ? null : BigInt(dto.maxDiscountCentsPerPeriod);
    }
    if (dto.maxTotalDiscountCents !== undefined) {
      t.maxTotalDiscountCents = dto.maxTotalDiscountCents === null ? null : BigInt(dto.maxTotalDiscountCents);
    }
    if (dto.minSubtotalCents !== undefined) {
      t.minSubtotalCents = dto.minSubtotalCents === null ? null : BigInt(dto.minSubtotalCents);
    }
    if (dto.stackingMode !== undefined) t.stackingMode = dto.stackingMode;
    if (dto.compoundMode !== undefined) t.compoundMode = dto.compoundMode;
    if (dto.applyOrder !== undefined) t.applyOrder = dto.applyOrder;
    if (dto.appliesToCustomRates !== undefined) t.appliesToCustomRates = dto.appliesToCustomRates;
    if (dto.creditImpact !== undefined) t.creditImpact = dto.creditImpact;
    if (dto.durationType !== undefined) t.durationType = dto.durationType;
    if (dto.durationPeriods !== undefined) t.durationPeriods = dto.durationPeriods;
    if (dto.eligiblePlanSlugs !== undefined) t.eligiblePlanSlugs = dto.eligiblePlanSlugs;
    if (dto.isActive !== undefined) t.isActive = dto.isActive;

    this.validateDiscountValues({
      discountType: t.discountType,
      percentBps: t.percentBps,
      amountCents: t.amountCents,
      bonusQuantityMicro: t.bonusQuantityMicro,
      overrideUnitPriceMicroCents: t.overrideUnitPriceMicroCents,
      scopeType: t.scopeType,
      scopeTargets: t.scopeTargets as Record<string, unknown>,
      durationType: t.durationType,
      durationPeriods: t.durationPeriods,
    });
    return this.templatesRepo.save(t);
  }

  async deleteTemplate(id: string): Promise<void> {
    await this.getTemplateById(id);
    const activeCount = await this.orgDiscountsRepo.count({
      where: { templateId: id, status: OrgDiscountStatusENUM.ACTIVE },
    });
    if (activeCount > 0) {
      throw new ConflictException(
        `cannot delete discount template ${id}: ${activeCount} active org discount(s) reference it; deactivate it instead`,
      );
    }
    await this.templatesRepo.delete({ id });
  }

  // --- Org Discounts ---

  async listOrgDiscounts(orgId: string, opts: { status?: OrgDiscountStatusENUM } = {}): Promise<OrgDiscount[]> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);
    return this.orgDiscountsRepo.find({
      where: { orgId, ...(opts.status ? { status: opts.status } : {}) },
      order: { createdAt: 'DESC' },
    });
  }

  async getActiveDiscountsForBillingOrg(billingOrgId: string): Promise<OrgDiscount[]> {
    return this.orgDiscountsRepo.find({
      where: { orgId: billingOrgId, status: OrgDiscountStatusENUM.ACTIVE },
      order: { applyOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  async resolveCandidateInputToRule(
    input: AssignOrgDiscountInputDTO,
    idx: number,
    planSlug?: string,
  ): Promise<DiscountRule> {
    const entity = await this.buildOrgDiscountEntity('preview-org', input, { planSlug, createdBy: 'preview' });
    entity.id = `candidate-${idx}`;
    return orgDiscountToRule(entity);
  }

  private async buildOrgDiscountEntity(
    orgId: string,
    dto: AssignOrgDiscountInputDTO,
    opts: { planAssignmentId?: string | null; planSlug?: string; createdBy?: string | null } = {},
  ): Promise<OrgDiscount> {
    let tpl: DiscountTemplate | null = null;
    if (dto.templateId) {
      tpl = await this.getTemplateById(dto.templateId);
    } else if (dto.templateCode) {
      tpl = await this.getTemplateByCode(dto.templateCode);
    }
    if (tpl) {
      if (!tpl.isActive) {
        throw new BadRequestException(`discount template '${tpl.code}' is inactive`);
      }
      if (
        opts.planSlug &&
        tpl.eligiblePlanSlugs &&
        tpl.eligiblePlanSlugs.length > 0 &&
        !tpl.eligiblePlanSlugs.includes(opts.planSlug)
      ) {
        throw new BadRequestException(`discount template '${tpl.code}' is not eligible for plan '${opts.planSlug}'`);
      }
    }

    const discountType = dto.discountType ?? tpl?.discountType;
    const scopeType = dto.scopeType ?? tpl?.scopeType;
    const name = dto.name?.trim() || tpl?.name;
    if (!discountType || !scopeType || !name) {
      throw new BadRequestException('discount requires templateId/templateCode or explicit name, discountType, and scopeType');
    }

    const percentBps = dto.percentBps !== undefined ? dto.percentBps : (tpl?.percentBps ?? null);
    const amountCents =
      dto.amountCents !== undefined
        ? (dto.amountCents === null ? null : BigInt(dto.amountCents))
        : (tpl?.amountCents ?? null);
    const bonusQuantityMicro =
      dto.bonusQuantityMicro !== undefined
        ? (dto.bonusQuantityMicro === null ? null : BigInt(dto.bonusQuantityMicro))
        : (tpl?.bonusQuantityMicro ?? null);
    const overrideUnitPriceMicroCents =
      dto.overrideUnitPriceMicroCents !== undefined
        ? (dto.overrideUnitPriceMicroCents === null ? null : BigInt(dto.overrideUnitPriceMicroCents))
        : (tpl?.overrideUnitPriceMicroCents ?? null);
    const scopeTargets = dto.scopeTargets ?? tpl?.scopeTargets ?? {};
    const durationType = dto.durationType ?? tpl?.durationType ?? DiscountDurationTypeENUM.FOREVER;
    const durationPeriods = dto.durationPeriods !== undefined ? dto.durationPeriods : (tpl?.durationPeriods ?? null);

    this.validateDiscountValues({
      discountType,
      percentBps,
      amountCents,
      bonusQuantityMicro,
      overrideUnitPriceMicroCents,
      scopeType,
      scopeTargets: scopeTargets as Record<string, unknown>,
      durationType,
      durationPeriods,
    });
    await this.validateFeatureKeys(scopeTargets.featureKeys);

    const effectiveFrom = dto.effectiveFrom ? new Date(dto.effectiveFrom) : new Date();
    const effectiveTo = dto.effectiveTo ? new Date(dto.effectiveTo) : null;
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom must be a valid ISO-8601 date');
    }
    if (effectiveTo && (Number.isNaN(effectiveTo.getTime()) || effectiveTo <= effectiveFrom)) {
      throw new BadRequestException('effectiveTo must be a valid ISO-8601 date after effectiveFrom');
    }

    return this.orgDiscountsRepo.create({
      orgId,
      templateId: tpl?.id ?? null,
      planAssignmentId: opts.planAssignmentId ?? null,
      keepOnPlanChange: Boolean(dto.keepOnPlanChange),
      code: dto.code !== undefined ? dto.code : (tpl?.code ?? null),
      name,
      description: dto.description !== undefined ? dto.description : (tpl?.description ?? null),
      discountType,
      percentBps,
      amountCents,
      bonusQuantityMicro,
      overrideUnitPriceMicroCents,
      currency: dto.currency ?? tpl?.currency ?? 'USD',
      scopeType,
      scopeTargets,
      maxDiscountCentsPerPeriod:
        dto.maxDiscountCentsPerPeriod !== undefined
          ? (dto.maxDiscountCentsPerPeriod === null ? null : BigInt(dto.maxDiscountCentsPerPeriod))
          : (tpl?.maxDiscountCentsPerPeriod ?? null),
      maxTotalDiscountCents:
        dto.maxTotalDiscountCents !== undefined
          ? (dto.maxTotalDiscountCents === null ? null : BigInt(dto.maxTotalDiscountCents))
          : (tpl?.maxTotalDiscountCents ?? null),
      minSubtotalCents:
        dto.minSubtotalCents !== undefined
          ? (dto.minSubtotalCents === null ? null : BigInt(dto.minSubtotalCents))
          : (tpl?.minSubtotalCents ?? null),
      stackingMode: dto.stackingMode ?? tpl?.stackingMode ?? DiscountStackingModeENUM.STACKABLE,
      compoundMode: dto.compoundMode ?? tpl?.compoundMode ?? DiscountCompoundModeENUM.COMPOUND,
      applyOrder: dto.applyOrder ?? tpl?.applyOrder ?? defaultApplyOrder(discountType, scopeType),
      appliesToCustomRates: dto.appliesToCustomRates ?? tpl?.appliesToCustomRates ?? false,
      creditImpact: dto.creditImpact ?? tpl?.creditImpact ?? DiscountCreditImpactENUM.BILLING_ONLY,
      durationType,
      durationPeriods,
      effectiveFrom,
      effectiveTo,
      status: OrgDiscountStatusENUM.ACTIVE,
      reason: dto.reason ?? null,
      externalRef: dto.externalRef ?? null,
      createdBy: opts.createdBy ?? null,
      revokedAt: null,
      revokedBy: null,
      revokedReason: null,
    });
  }

  async assignOrgDiscount(
    orgId: string,
    dto: CreateOrgDiscountDTO,
    opts: { planSlug?: string; createdBy?: string | null; manager?: EntityManager } = {},
  ): Promise<OrgDiscount> {
    const orgRepo = opts.manager ? opts.manager.getRepository(Organization) : this.orgRepo;
    const org = await orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);

    const entity = await this.buildOrgDiscountEntity(orgId, dto, {
      planAssignmentId: dto.planAssignmentId ?? null,
      planSlug: opts.planSlug,
      createdBy: opts.createdBy ?? null,
    });
    const repo = opts.manager ? opts.manager.getRepository(OrgDiscount) : this.orgDiscountsRepo;
    return repo.save(entity);
  }

  async updateOrgDiscount(orgId: string, discountId: string, dto: UpdateOrgDiscountDTO): Promise<OrgDiscount> {
    const row = await this.orgDiscountsRepo.findOneBy({ id: discountId, orgId });
    if (!row) throw new NotFoundException(`org discount ${discountId} not found`);
    if (row.status === OrgDiscountStatusENUM.REVOKED) {
      throw new BadRequestException('cannot update a revoked discount');
    }
    if (dto.name !== undefined) row.name = dto.name;
    if (dto.description !== undefined) row.description = dto.description;
    if (dto.status !== undefined) row.status = dto.status;
    if (dto.effectiveTo !== undefined) row.effectiveTo = dto.effectiveTo ? new Date(dto.effectiveTo) : null;
    if (dto.durationPeriods !== undefined) row.durationPeriods = dto.durationPeriods;
    if (dto.maxDiscountCentsPerPeriod !== undefined) {
      row.maxDiscountCentsPerPeriod = dto.maxDiscountCentsPerPeriod === null ? null : BigInt(dto.maxDiscountCentsPerPeriod);
    }
    if (dto.maxTotalDiscountCents !== undefined) {
      row.maxTotalDiscountCents = dto.maxTotalDiscountCents === null ? null : BigInt(dto.maxTotalDiscountCents);
    }
    if (dto.keepOnPlanChange !== undefined) row.keepOnPlanChange = dto.keepOnPlanChange;
    if (dto.reason !== undefined) row.reason = dto.reason;
    if (dto.externalRef !== undefined) row.externalRef = dto.externalRef;
    return this.orgDiscountsRepo.save(row);
  }

  async revokeOrgDiscount(
    orgId: string,
    discountId: string,
    opts: { reason?: string; revokedBy?: string | null } = {},
  ): Promise<OrgDiscount> {
    const row = await this.orgDiscountsRepo.findOneBy({ id: discountId, orgId });
    if (!row) throw new NotFoundException(`org discount ${discountId} not found`);
    row.status = OrgDiscountStatusENUM.REVOKED;
    row.revokedAt = new Date();
    row.revokedBy = opts.revokedBy ?? null;
    row.revokedReason = opts.reason ?? null;
    if (!row.effectiveTo || row.effectiveTo > row.revokedAt) {
      row.effectiveTo = row.revokedAt;
    }
    return this.orgDiscountsRepo.save(row);
  }

  async expirePlanLinkedDiscounts(
    orgId: string,
    effectiveTo: Date,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager ? manager.getRepository(OrgDiscount) : this.orgDiscountsRepo;
    await repo.update(
      { orgId, status: OrgDiscountStatusENUM.ACTIVE, keepOnPlanChange: false },
      { status: OrgDiscountStatusENUM.EXPIRED, effectiveTo },
    );
  }

  async getLifetimeAppliedByDiscountId(orgId: string): Promise<Map<string, bigint>> {
    const rows = await this.appsRepo
      .createQueryBuilder('a')
      .select('a.org_discount_id', 'id')
      .addSelect('COALESCE(SUM(a.discount_cents), 0)', 'total')
      .where('a.org_id = :orgId', { orgId })
      .groupBy('a.org_discount_id')
      .getRawMany<{ id: string; total: string }>();
    const map = new Map<string, bigint>();
    for (const r of rows) {
      map.set(r.id, BigInt(r.total));
    }
    return map;
  }

  listApplications(orgId: string): Promise<OrgDiscountApplication[]> {
    return this.appsRepo.find({ where: { orgId }, order: { periodStart: 'DESC', createdAt: 'DESC' } });
  }

  async recordApplications(
    orgId: string,
    summary: OrgPeriodRatingSummaryDTO,
    periodStart: Date,
    periodEnd: Date,
    submissionId: string | null,
  ): Promise<void> {
    const toInsert: Array<Partial<OrgDiscountApplication>> = [];
    for (const line of summary.lines) {
      if (!line.appliedDiscounts?.length) continue;
      for (const app of line.appliedDiscounts) {
        const disc = BigInt(app.amountCents);
        if (disc <= 0n) continue;
        toInsert.push({
          orgId,
          orgDiscountId: app.orgDiscountId,
          periodStart,
          periodEnd,
          targetSku: line.sku,
          grossCents: BigInt(line.grossCents ?? line.totalCents),
          discountCents: disc,
          netCents: BigInt(line.totalCents),
          submissionId,
        });
      }
    }

    // Invoice-level ALL_CHARGES discounts appear in summary.discountBreakdown with scopeType === ALL_CHARGES.
    for (const b of summary.discountBreakdown ?? []) {
      if (b.scopeType !== DiscountScopeTypeENUM.ALL_CHARGES) continue;
      const disc = BigInt(b.totalDiscountCents);
      if (disc <= 0n) continue;
      toInsert.push({
        orgId,
        orgDiscountId: b.orgDiscountId,
        periodStart,
        periodEnd,
        targetSku: 'invoice:all_charges',
        grossCents: BigInt(summary.subtotalGrossCents ?? summary.totalCents),
        discountCents: disc,
        netCents: BigInt(summary.totalCents),
        submissionId,
      });
    }

    for (const row of toInsert) {
      await this.appsRepo
        .createQueryBuilder()
        .insert()
        .into(OrgDiscountApplication)
        .values(row)
        .orIgnore()
        .execute();
    }
  }
}
