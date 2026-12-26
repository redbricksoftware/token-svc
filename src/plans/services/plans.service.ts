import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  AssignOrgPlanDTO,
  CreatePlanDTO,
  EntitlementValue,
  OrgEntitlementsSnapshotDTO,
  OrgMeterCapEntitlementDTO,
  UpdatePlanDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { CreditGateService } from '../../credit-policy/services/credit-gate.service.js';
import { DiscountsService } from '../../discounts/services/discounts.service.js';
import {
  BILLING_TERMS_FIELDS,
  CreditPolicyService,
  type UpsertCreditPolicyInput,
} from '../../credit-policy/services/credit-policy.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { toCreditVerdictDTO } from '../../credit-policy/shared/serializers.js';
import { roundDiv } from '../../credit/shared/credit.helpers.js';
import { OrgFeeSchedule } from '../../meters/entities/org-fee-schedule.entity.js';
import { OrgMeterCap } from '../../meters/entities/org-meter-cap.entity.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { formatMicroToDecimal, parseDecimalToMicro } from '../../meters/services/meter-rating.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { FeatureDefinition, type FeatureEntitlementValue } from '../entities/feature-definition.entity.js';
import { OrgPlanAssignment } from '../entities/org-plan-assignment.entity.js';
import { Plan } from '../entities/plan.entity.js';
import { validateFeatureValue } from './feature-definitions.service.js';

const UNSAFE_ENTITLEMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateEntitlementsMap(
  raw: Record<string, unknown> | undefined,
  field: string,
): Record<string, FeatureEntitlementValue> {
  if (!raw) return {};
  const out: Record<string, FeatureEntitlementValue> = Object.create(null) as Record<string, FeatureEntitlementValue>;
  for (const [k, v] of Object.entries(raw)) {
    if (UNSAFE_ENTITLEMENT_KEYS.has(k)) {
      throw new BadRequestException(`${field}.${k} is not an allowed entitlement key`);
    }
    if (Array.isArray(v)) {
      if (!v.every((item) => typeof item === 'string')) {
        throw new BadRequestException(`${field}.${k} must be a boolean, finite number, string, or array of strings`);
      }
      out[k] = Array.from(new Set(v));
      continue;
    }
    if (typeof v !== 'boolean' && typeof v !== 'string' && (typeof v !== 'number' || !Number.isFinite(v))) {
      throw new BadRequestException(`${field}.${k} must be a boolean, finite number, string, or array of strings`);
    }
    out[k] = v;
  }
  return out;
}

@Injectable()
export class PlansService {
  constructor(
    @InjectRepository(Plan) private readonly plansRepo: Repository<Plan>,
    @InjectRepository(OrgPlanAssignment) private readonly assignmentsRepo: Repository<OrgPlanAssignment>,
    @InjectRepository(Organization) private readonly orgRepo: Repository<Organization>,
    @InjectRepository(OrgFeeSchedule) private readonly feesRepo: Repository<OrgFeeSchedule>,
    @InjectRepository(OrgMeterCap) private readonly capsRepo: Repository<OrgMeterCap>,
    private readonly meters: MetersService,
    private readonly capService: MeterCapService,
    private readonly creditPolicy: CreditPolicyService,
    private readonly creditGate: CreditGateService,
    private readonly periodClose: PeriodCloseService,
    private readonly ds: DataSource,
    @Optional() @InjectRepository(FeatureDefinition) private readonly featuresRepo?: Repository<FeatureDefinition>,
    @Optional() private readonly discounts?: DiscountsService,
  ) {}

  private async validateAgainstFeatureCatalog(
    entitlements: Record<string, FeatureEntitlementValue>,
    field: string,
  ): Promise<void> {
    if (!this.featuresRepo) return;
    const keys = Object.keys(entitlements);
    if (keys.length === 0) return;
    const defs = await this.featuresRepo.find({ where: { key: In(keys) } });
    const defsByKey = new Map(defs.map((d) => [d.key, d]));
    for (const [key, value] of Object.entries(entitlements)) {
      const def = defsByKey.get(key);
      if (!def) continue;
      entitlements[key] = validateFeatureValue(def, value, `${field}.${key}`);
    }
  }

  listPlans(): Promise<Plan[]> {
    return this.plansRepo.find({ order: { slug: 'ASC' } });
  }

  async getPlanById(id: string): Promise<Plan> {
    const plan = await this.plansRepo.findOneBy({ id });
    if (!plan) throw new NotFoundException(`plan ${id} not found`);
    return plan;
  }

  async getPlanBySlug(slug: string): Promise<Plan> {
    const plan = await this.plansRepo.findOneBy({ slug });
    if (!plan) throw new NotFoundException(`plan '${slug}' not found`);
    return plan;
  }

  async createPlan(dto: CreatePlanDTO): Promise<Plan> {
    const existing = await this.plansRepo.findOneBy({ slug: dto.slug });
    if (existing) throw new ConflictException(`plan '${dto.slug}' already exists`);
    const entitlements = validateEntitlementsMap(dto.entitlements, 'entitlements');
    await this.validateAgainstFeatureCatalog(entitlements, 'entitlements');
    const entity = this.plansRepo.create({
      slug: dto.slug,
      name: dto.name,
      description: dto.description ?? null,
      isActive: dto.isActive ?? true,
      creditPolicyDefaults: dto.creditPolicyDefaults ?? null,
      feeDefaults: dto.feeDefaults ?? [],
      meterCapDefaults: dto.meterCapDefaults ?? [],
      entitlements: entitlements as Record<string, EntitlementValue>,
    });
    return this.plansRepo.save(entity);
  }

  async updatePlan(id: string, dto: UpdatePlanDTO): Promise<Plan> {
    const plan = await this.getPlanById(id);
    if (dto.name !== undefined) plan.name = dto.name;
    if (dto.description !== undefined) plan.description = dto.description;
    if (dto.isActive !== undefined) plan.isActive = dto.isActive;
    if (dto.creditPolicyDefaults !== undefined) plan.creditPolicyDefaults = dto.creditPolicyDefaults;
    if (dto.feeDefaults !== undefined) plan.feeDefaults = dto.feeDefaults;
    if (dto.meterCapDefaults !== undefined) plan.meterCapDefaults = dto.meterCapDefaults;
    if (dto.entitlements !== undefined) {
      const entitlements = validateEntitlementsMap(dto.entitlements, 'entitlements');
      await this.validateAgainstFeatureCatalog(entitlements, 'entitlements');
      plan.entitlements = entitlements as Record<string, EntitlementValue>;
    }
    return this.plansRepo.save(plan);
  }

  async deletePlan(id: string): Promise<void> {
    await this.getPlanById(id);
    const activeCount = await this.assignmentsRepo.count({ where: { planId: id, isActive: true } });
    if (activeCount > 0) {
      throw new ConflictException(`cannot delete plan ${id}: ${activeCount} active organization assignment(s) exist`);
    }
    const historyCount = await this.assignmentsRepo.count({ where: { planId: id } });
    if (historyCount > 0) {
      throw new ConflictException(
        `cannot delete plan ${id}: ${historyCount} historical assignment(s) exist; deactivate the plan (isActive: false) instead`,
      );
    }
    await this.plansRepo.delete({ id });
  }

  async getOrgPlan(orgId: string): Promise<OrgPlanAssignment | null> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);
    return this.assignmentsRepo.findOne({
      where: { orgId, isActive: true },
      relations: { plan: true },
    });
  }

  async assignPlanToOrg(orgId: string, dto: AssignOrgPlanDTO): Promise<OrgPlanAssignment> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);

    if (!dto.planId && !dto.planSlug) {
      throw new BadRequestException('either planId or planSlug is required');
    }
    const plan = dto.planId ? await this.getPlanById(dto.planId) : await this.getPlanBySlug(dto.planSlug!);
    if (!plan.isActive) {
      throw new BadRequestException(`plan '${plan.slug}' is inactive and cannot be assigned`);
    }

    const effectiveFrom = dto.effectiveFrom ? new Date(dto.effectiveFrom) : new Date();
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom must be a valid ISO-8601 date');
    }

    const entitlementOverrides = validateEntitlementsMap(dto.entitlementOverrides, 'entitlementOverrides');
    await this.validateAgainstFeatureCatalog(entitlementOverrides, 'entitlementOverrides');
    const applyDefaults = dto.applyDefaults !== false;

    if (applyDefaults && plan.meterCapDefaults?.length) {
      for (const capDef of plan.meterCapDefaults) {
        await this.meters.getMeterBySlug(capDef.meterSlug);
      }
    }

    const saved = await this.ds.transaction(async (em) => {
      const repo = em.getRepository(OrgPlanAssignment);
      await repo.update({ orgId, isActive: true }, { isActive: false, effectiveTo: new Date() });
      const created = repo.create({
        orgId,
        planId: plan.id,
        effectiveFrom,
        effectiveTo: null,
        entitlementOverrides: entitlementOverrides as Record<string, EntitlementValue>,
        isActive: true,
      });
      const persisted = await repo.save(created);
      if (this.discounts) {
        if (!dto.preserveExistingDiscounts) {
          await this.discounts.expirePlanLinkedDiscounts(orgId, effectiveFrom, em);
        }
        if (dto.discounts?.length) {
          for (const discInput of dto.discounts) {
            await this.discounts.assignOrgDiscount(
              orgId,
              {
                ...discInput,
                planAssignmentId: persisted.id,
                effectiveFrom: discInput.effectiveFrom ?? effectiveFrom.toISOString(),
              },
              { planSlug: plan.slug, manager: em },
            );
          }
        }
      }
      return persisted;
    });

    if (applyDefaults) {
      await this.applyPlanDefaults(orgId, plan, effectiveFrom);
    }

    saved.plan = plan;
    return saved;
  }

  private async applyPlanDefaults(orgId: string, plan: Plan, effectiveFrom: Date): Promise<void> {
    if (plan.creditPolicyDefaults) {
      const d = plan.creditPolicyDefaults;
      const change: UpsertCreditPolicyInput = {
        ...(d.billingMode !== undefined ? { billingMode: d.billingMode } : {}),
        ...(d.billingPeriod !== undefined ? { billingPeriod: d.billingPeriod } : {}),
        ...(d.allotmentCredits !== undefined ? { allotmentCredits: BigInt(d.allotmentCredits) } : {}),
        ...(d.overageCapCredits !== undefined
          ? { overageCapCredits: d.overageCapCredits === null ? null : BigInt(d.overageCapCredits) }
          : {}),
        ...(d.rolloverPercent !== undefined ? { rolloverPercent: d.rolloverPercent } : {}),
        ...(d.thresholdPercents !== undefined ? { thresholdPercents: d.thresholdPercents } : {}),
        ...(d.negotiatedOverageRateMicroCents !== undefined
          ? {
              negotiatedOverageRateMicroCents:
                d.negotiatedOverageRateMicroCents === null ? null : BigInt(d.negotiatedOverageRateMicroCents),
            }
          : {}),
        ...(d.dailyCutoffCredits !== undefined
          ? { dailyCutoffCredits: d.dailyCutoffCredits === null ? null : BigInt(d.dailyCutoffCredits) }
          : {}),
        ...(d.weeklyCutoffCredits !== undefined
          ? { weeklyCutoffCredits: d.weeklyCutoffCredits === null ? null : BigInt(d.weeklyCutoffCredits) }
          : {}),
        ...(d.dailyWarningCredits !== undefined
          ? { dailyWarningCredits: d.dailyWarningCredits === null ? null : BigInt(d.dailyWarningCredits) }
          : {}),
        ...(d.weeklyWarningCredits !== undefined
          ? { weeklyWarningCredits: d.weeklyWarningCredits === null ? null : BigInt(d.weeklyWarningCredits) }
          : {}),
      };
      const touchesTerms = BILLING_TERMS_FIELDS.some((f) => change[f] !== undefined);
      if (touchesTerms) {
        await this.periodClose.changeTerms(orgId, change);
      } else if (Object.keys(change).length > 0) {
        await this.creditPolicy.upsert(orgId, change);
      }
      if (d.metered !== undefined) {
        await this.creditPolicy.setMetering(orgId, d.metered, 'plan_assignment', `plan:${plan.slug}`);
      }
    }

    for (const feeDef of plan.feeDefaults ?? []) {
      const existing = await this.feesRepo.findOneBy({ orgId, sku: feeDef.sku, isActive: true });
      if (existing) {
        existing.kind = feeDef.kind;
        existing.cadence = feeDef.cadence;
        existing.name = feeDef.name;
        existing.amountCents = BigInt(feeDef.amountCents);
        if (feeDef.currency) existing.currency = feeDef.currency;
        if (feeDef.featureKey !== undefined) existing.featureKey = feeDef.featureKey;
        await this.feesRepo.save(existing);
      } else {
        await this.feesRepo.save(
          this.feesRepo.create({
            orgId,
            kind: feeDef.kind,
            cadence: feeDef.cadence,
            sku: feeDef.sku,
            name: feeDef.name,
            amountCents: BigInt(feeDef.amountCents),
            currency: feeDef.currency ?? 'USD',
            featureKey: feeDef.featureKey ?? null,
            effectiveFrom,
            effectiveTo: null,
            isActive: true,
          }),
        );
      }
    }

    for (const capDef of plan.meterCapDefaults ?? []) {
      const dimKey = capDef.dimensionKey ?? null;
      const dimVal = capDef.dimensionValue ?? null;
      const softCapMicro = capDef.softCap != null && capDef.softCap !== '' ? parseDecimalToMicro(capDef.softCap, 'softCap') : null;
      const hardCapMicro = capDef.hardCap != null && capDef.hardCap !== '' ? parseDecimalToMicro(capDef.hardCap, 'hardCap') : null;
      if (softCapMicro === null && hardCapMicro === null) continue;

      const existing = await this.capsRepo.findOne({
        where: {
          orgId,
          meterSlug: capDef.meterSlug,
          window: capDef.window,
          dimensionKey: dimKey === null ? IsNull() : dimKey,
          dimensionValue: dimVal === null ? IsNull() : dimVal,
          isActive: true,
        },
      });
      if (existing) {
        existing.softCapMicro = softCapMicro;
        existing.hardCapMicro = hardCapMicro;
        existing.thresholdPercents = capDef.thresholdPercents ?? [];
        existing.enforceHardCap = Boolean(capDef.enforceHardCap);
        await this.capsRepo.save(existing);
      } else {
        await this.capsRepo.save(
          this.capsRepo.create({
            orgId,
            meterSlug: capDef.meterSlug,
            window: capDef.window,
            dimensionKey: dimKey,
            dimensionValue: dimVal,
            softCapMicro,
            hardCapMicro,
            thresholdPercents: capDef.thresholdPercents ?? [],
            enforceHardCap: Boolean(capDef.enforceHardCap),
            isActive: true,
          }),
        );
      }
    }
  }

  async unassignPlanFromOrg(orgId: string): Promise<void> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);
    const now = new Date();
    await this.assignmentsRepo.update({ orgId, isActive: true }, { isActive: false, effectiveTo: now });
    if (this.discounts) {
      await this.discounts.expirePlanLinkedDiscounts(orgId, now);
    }
  }

  async resolveOrgEntitlements(orgId: string): Promise<OrgEntitlementsSnapshotDTO> {
    const org = await this.orgRepo.findOneBy({ id: orgId });
    if (!org) throw new NotFoundException(`organization ${orgId} not found`);

    const assignment = await this.assignmentsRepo.findOne({
      where: { orgId, isActive: true },
      relations: { plan: true },
    });

    const entitlements: Record<string, EntitlementValue> = {
      ...(assignment?.plan?.entitlements ?? {}),
      ...(assignment?.entitlementOverrides ?? {}),
    };

    const activeCaps = await this.capsRepo.find({
      where: { orgId, isActive: true },
      order: { meterSlug: 'ASC', createdAt: 'ASC' },
    });
    const metersList = await this.meters.listMeters();
    const metersBySlug = new Map(metersList.map((m) => [m.slug, m]));

    const meterCaps: OrgMeterCapEntitlementDTO[] = [];
    const now = new Date();
    for (const cap of activeCaps) {
      const meter = metersBySlug.get(cap.meterSlug);
      const dims =
        cap.dimensionKey && cap.dimensionValue !== null ? { [cap.dimensionKey]: cap.dimensionValue } : undefined;
      const evals = await this.capService.evaluateCapsForEvent(orgId, cap.meterSlug, { dimensions: dims }, now);
      const match = evals.find((e) => e.cap.id === cap.id);
      const usedMicro = match?.currentUsed ?? 0n;
      const limitMicro = cap.hardCapMicro ?? cap.softCapMicro;
      const utilizationPercent =
        limitMicro !== null && limitMicro > 0n ? Number(roundDiv(usedMicro * 100n, limitMicro)) : null;

      meterCaps.push({
        capId: cap.id,
        meterSlug: cap.meterSlug,
        meterDisplayName: meter?.displayName ?? cap.meterSlug,
        unit: meter?.unit ?? 'unit',
        window: cap.window,
        dimensionKey: cap.dimensionKey,
        dimensionValue: cap.dimensionValue,
        usedDecimal: formatMicroToDecimal(usedMicro),
        softCapDecimal: cap.softCapMicro === null ? null : formatMicroToDecimal(cap.softCapMicro),
        hardCapDecimal: cap.hardCapMicro === null ? null : formatMicroToDecimal(cap.hardCapMicro),
        thresholdPercents: cap.thresholdPercents ?? [],
        enforceHardCap: Boolean(cap.enforceHardCap),
        softCapExceeded: match?.softCapExceeded ?? false,
        hardCapExceeded: match?.hardCapExceeded ?? false,
        utilizationPercent,
      });
    }

    const credits = toCreditVerdictDTO(await this.creditGate.creditVerdict(orgId));

    return {
      orgId,
      plan: assignment?.plan
        ? { id: assignment.plan.id, slug: assignment.plan.slug, name: assignment.plan.name }
        : null,
      assignedAt: assignment ? assignment.createdAt.toISOString() : null,
      effectiveFrom: assignment ? assignment.effectiveFrom.toISOString() : null,
      entitlements,
      meterCaps,
      credits,
    };
  }
}
