import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CreditGrantSourceENUM,
  PricingModelENUM,
  type CreateOrgDiscountDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Repository, type FindOptionsWhere } from 'typeorm';
import { CreditGrantService } from '../../credit/services/credit-grant.service.js';
import { CreditPricingService } from '../../credit/services/credit-pricing.service.js';
import { CreditRateCardService } from '../../credit/services/credit-rate-card.service.js';
import {
  BILLING_TERMS_FIELDS,
  CreditPolicyService,
  type UpsertCreditPolicyInput,
} from '../../credit-policy/services/credit-policy.service.js';
import { PeriodCloseService } from '../../credit-policy/services/period-close.service.js';
import { DiscountsService } from '../../discounts/services/discounts.service.js';
import { MeterCapService } from '../../meters/services/meter-cap.service.js';
import { MetersService } from '../../meters/services/meters.service.js';
import { OrgFeeSchedulesService } from '../../meters/services/org-fee-schedules.service.js';
import { OrganizationsService } from '../../organizations/services/organizations.service.js';
import { FeatureDefinitionsService } from '../../plans/services/feature-definitions.service.js';
import { PlansService } from '../../plans/services/plans.service.js';
import {
  ConfigDraftKindENUM,
  ConfigDraftStatusENUM,
  toConfigDraftDTO,
  type ConfigDraftApplyResultDTO,
  type ConfigDraftDiffDTO,
  type ConfigDraftDiffItemDTO,
  type ConfigDraftPayload,
  type CreateConfigDraftInput,
  type UpdateConfigDraftInput,
} from '../dto/config-drafts.dto.js';
import { ConfigDraft } from '../entities/config-draft.entity.js';

@Injectable()
export class ConfigDraftsService {
  constructor(
    @InjectRepository(ConfigDraft) private readonly repo: Repository<ConfigDraft>,
    private readonly creditPricing: CreditPricingService,
    private readonly creditRateCards: CreditRateCardService,
    private readonly features: FeatureDefinitionsService,
    private readonly meters: MetersService,
    private readonly plans: PlansService,
    private readonly orgs: OrganizationsService,
    private readonly creditPolicy: CreditPolicyService,
    private readonly periodClose: PeriodCloseService,
    private readonly feeSchedules: OrgFeeSchedulesService,
    private readonly meterCaps: MeterCapService,
    private readonly creditGrants: CreditGrantService,
    @Optional() private readonly discounts?: DiscountsService,
  ) {}

  private validatePayload(payload: ConfigDraftPayload): void {
    if (!payload || typeof payload !== 'object') {
      throw new BadRequestException('payload must be an object');
    }
    if (payload.creditPegMicroCents != null && !/^\d+$/.test(payload.creditPegMicroCents)) {
      throw new BadRequestException('creditPegMicroCents must be a non-negative integer string');
    }
    for (const m of payload.meters ?? []) {
      if (!m.slug?.trim() || !m.displayName?.trim() || !m.unit?.trim()) {
        throw new BadRequestException('Each meter requires non-empty slug, displayName, and unit');
      }
      if (m.rateCard) {
        if (
          (m.rateCard.pricingModel === PricingModelENUM.GRADUATED ||
            m.rateCard.pricingModel === PricingModelENUM.VOLUME) &&
          (!m.rateCard.tiers || m.rateCard.tiers.length === 0)
        ) {
          throw new BadRequestException(
            `Meter '${m.slug}' with pricingModel ${m.rateCard.pricingModel} requires at least one tier`,
          );
        }
      }
    }
    for (const g of payload.orgDeal?.creditGrants ?? []) {
      if (!/^-?\d+$/.test(g.amountCredits) || !g.reason?.trim()) {
        throw new BadRequestException('Each credit grant requires integer amountCredits and non-empty reason');
      }
    }
  }

  async listDrafts(
    opts: { status?: ConfigDraftStatusENUM; kind?: ConfigDraftKindENUM; orgId?: string; limit?: number } = {},
  ): Promise<ConfigDraft[]> {
    const where: FindOptionsWhere<ConfigDraft> = {};
    if (opts.status) where.status = opts.status;
    if (opts.kind) where.kind = opts.kind;
    if (opts.orgId) where.orgId = opts.orgId;
    return this.repo.find({
      where,
      order: { updatedAt: 'DESC' },
      take: Math.min(Math.max(opts.limit ?? 50, 1), 200),
    });
  }

  async getDraftById(id: string): Promise<ConfigDraft> {
    const row = await this.repo.findOneBy({ id });
    if (!row) throw new NotFoundException(`config draft ${id} not found`);
    return row;
  }

  async createDraft(input: CreateConfigDraftInput, actorId: string | null): Promise<ConfigDraft> {
    const title = input.title?.trim();
    if (!title) throw new BadRequestException('title is required');
    this.validatePayload(input.payload);

    const effectiveOrgId = input.orgId ?? input.payload.orgDeal?.orgId ?? null;
    if (effectiveOrgId) {
      await this.orgs.get(effectiveOrgId);
    }

    const entity = this.repo.create({
      kind: input.kind,
      status: ConfigDraftStatusENUM.DRAFT,
      title,
      description: input.description ?? null,
      sourceSummary: input.sourceSummary ?? null,
      orgId: effectiveOrgId,
      payload: input.payload,
      appliedSummary: null,
      createdBy: actorId,
      updatedBy: actorId,
      appliedBy: null,
      appliedAt: null,
      discardedAt: null,
      revision: 1,
    });
    return this.repo.save(entity);
  }

  async updateDraft(
    id: string,
    patch: UpdateConfigDraftInput,
    actorId: string | null,
  ): Promise<ConfigDraft> {
    const draft = await this.getDraftById(id);
    if (draft.status !== ConfigDraftStatusENUM.DRAFT) {
      throw new ConflictException(`config draft ${id} is ${draft.status} and cannot be edited`);
    }
    if (patch.expectedRevision !== undefined && draft.revision !== patch.expectedRevision) {
      throw new ConflictException(
        `revision mismatch: expected ${patch.expectedRevision}, current ${draft.revision}`,
      );
    }

    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (!trimmed) throw new BadRequestException('title cannot be empty');
      draft.title = trimmed;
    }
    if (patch.description !== undefined) draft.description = patch.description;
    if (patch.sourceSummary !== undefined) draft.sourceSummary = patch.sourceSummary;
    if (patch.payload !== undefined) {
      this.validatePayload(patch.payload);
      draft.payload = patch.payload;
      if (patch.payload.orgDeal?.orgId !== undefined) {
        draft.orgId = patch.payload.orgDeal.orgId ?? null;
      }
    }
    draft.updatedBy = actorId;
    draft.revision += 1;
    return this.repo.save(draft);
  }

  async discardDraft(id: string, actorId: string | null): Promise<ConfigDraft> {
    const draft = await this.getDraftById(id);
    if (draft.status !== ConfigDraftStatusENUM.DRAFT) {
      throw new ConflictException(`config draft ${id} is already ${draft.status}`);
    }
    draft.status = ConfigDraftStatusENUM.DISCARDED;
    draft.discardedAt = new Date();
    draft.updatedBy = actorId;
    draft.revision += 1;
    return this.repo.save(draft);
  }

  async computeDiff(draft: ConfigDraft): Promise<ConfigDraftDiffDTO> {
    const items: ConfigDraftDiffItemDTO[] = [];
    const warnings: string[] = [];
    const payload = draft.payload ?? {};

    if (payload.creditPegMicroCents) {
      const currentPeg = await this.creditPricing.currentOrNull();
      const unchanged = currentPeg !== null && currentPeg.toString() === payload.creditPegMicroCents;
      items.push({
        category: 'CREDIT_PEG',
        key: 'credit-peg',
        label: 'Credit-to-Currency Peg',
        action: currentPeg === null ? 'CREATE' : unchanged ? 'UNCHANGED' : 'UPDATE',
        before: currentPeg !== null ? { creditPegMicroCents: currentPeg.toString() } : null,
        after: { creditPegMicroCents: payload.creditPegMicroCents },
      });
    }

    if (payload.creditRateCard) {
      const rc = payload.creditRateCard;
      items.push({
        category: 'CREDIT_RATE_CARD',
        key: `${rc.slug}@${rc.version}`,
        label: `Credit Rate Card: ${rc.slug} v${rc.version}`,
        action: 'CREATE',
        before: null,
        after: {
          llmSlug: rc.llmSlug,
          modelSlug: rc.modelSlug,
          inPerCredit: rc.inPerCredit,
          outPerCredit: rc.outPerCredit,
          publishImmediately: Boolean(rc.publishImmediately),
        },
      });
    }

    if (payload.features?.length) {
      const liveFeatures = await this.features.listFeatures();
      const byKey = new Map(liveFeatures.map((f) => [f.key, f]));
      for (const f of payload.features) {
        const existing = byKey.get(f.key);
        items.push({
          category: 'FEATURE',
          key: f.key,
          label: `Feature: ${f.name} (${f.key})`,
          action: existing ? 'UPDATE' : 'CREATE',
          before: existing
            ? { name: existing.name, valueType: existing.valueType, defaultValue: existing.defaultValue }
            : null,
          after: { name: f.name, valueType: f.valueType, defaultValue: f.defaultValue ?? null },
        });
      }
    }

    if (payload.meters?.length) {
      const liveMeters = await this.meters.listMeters();
      const bySlug = new Map(liveMeters.map((m) => [m.slug, m]));
      for (const m of payload.meters) {
        const existing = bySlug.get(m.slug);
        items.push({
          category: 'METER',
          key: m.slug,
          label: `Meter: ${m.displayName} (${m.slug})`,
          action: existing ? 'UPDATE' : 'CREATE',
          before: existing
            ? {
                displayName: existing.displayName,
                unit: existing.unit,
                aggregation: existing.aggregation,
                featureKey: existing.featureKey ?? null,
              }
            : null,
          after: {
            displayName: m.displayName,
            unit: m.unit,
            aggregation: m.aggregation,
            featureKey: m.featureKey ?? null,
          },
        });
        if (m.rateCard) {
          items.push({
            category: 'METER_RATE_CARD',
            key: `${m.slug}@${m.rateCard.version}`,
            label: `Rate Card: ${m.displayName} v${m.rateCard.version}`,
            action: 'CREATE',
            before: null,
            after: {
              pricingModel: m.rateCard.pricingModel,
              unitPriceMicroCents: m.rateCard.unitPriceMicroCents ?? null,
              includedQuantity: m.rateCard.includedQuantity ?? null,
              tierCount: m.rateCard.tiers?.length ?? 0,
              publishImmediately: Boolean(m.rateCard.publishImmediately),
            },
          });
        }
      }
    }

    if (payload.plan) {
      const livePlans = await this.plans.listPlans();
      const existing = livePlans.find((p) => p.slug === payload.plan!.slug);
      items.push({
        category: 'PLAN',
        key: payload.plan.slug,
        label: `Plan: ${payload.plan.name} (${payload.plan.slug})`,
        action: existing ? 'UPDATE' : 'CREATE',
        before: existing
          ? {
              name: existing.name,
              feeCount: existing.feeDefaults?.length ?? 0,
              capCount: existing.meterCapDefaults?.length ?? 0,
              entitlements: existing.entitlements,
            }
          : null,
        after: {
          name: payload.plan.name,
          feeCount: payload.plan.feeDefaults?.length ?? 0,
          capCount: payload.plan.meterCapDefaults?.length ?? 0,
          entitlements: payload.plan.entitlements ?? {},
        },
      });
    }

    const deal = payload.orgDeal;
    if (deal) {
      const orgId = deal.orgId ?? draft.orgId;
      let existingOrg: { id: string; name: string } | null = null;
      if (orgId) {
        try {
          const o = await this.orgs.get(orgId);
          existingOrg = { id: o.id, name: o.name };
        } catch {
          warnings.push(`Organization ${orgId} not found.`);
        }
      } else if (deal.orgName) {
        items.push({
          category: 'ORGANIZATION',
          key: deal.orgName,
          label: `Organization: ${deal.orgName}`,
          action: 'CREATE',
          before: null,
          after: { name: deal.orgName, currency: deal.currency ?? 'USD' },
        });
      }

      if (deal.planId || deal.planSlug) {
        const currentPlan = existingOrg ? await this.plans.getOrgPlan(existingOrg.id) : null;
        items.push({
          category: 'PLAN_ASSIGNMENT',
          key: existingOrg?.id ?? deal.orgName ?? 'new-org',
          label: `Assign Plan: ${deal.planSlug ?? deal.planId}`,
          action: currentPlan ? 'UPDATE' : 'ATTACH',
          before: currentPlan ? { planId: currentPlan.planId, planSlug: currentPlan.plan?.slug ?? null } : null,
          after: {
            planId: deal.planId ?? null,
            planSlug: deal.planSlug ?? null,
            applyDefaults: deal.applyDefaults !== false,
            entitlementOverrides: deal.entitlementOverrides ?? {},
            preserveExistingDiscounts: Boolean(deal.preserveExistingDiscounts),
          },
        });
      }

      if (deal.creditPolicyOverrides) {
        items.push({
          category: 'CREDIT_POLICY',
          key: existingOrg?.id ?? 'new-org',
          label: 'Credit Policy Overrides',
          action: 'UPDATE',
          before: null,
          after: { ...deal.creditPolicyOverrides },
        });
      }

      for (const fee of deal.customFeeSchedules ?? []) {
        items.push({
          category: 'FEE_SCHEDULE',
          key: fee.sku,
          label: `Fee: ${fee.name} (${fee.sku})`,
          action: 'CREATE',
          before: null,
          after: {
            kind: fee.kind,
            cadence: fee.cadence,
            amountCents: fee.amountCents,
            featureKey: fee.featureKey ?? null,
          },
        });
      }

      for (const cap of deal.customMeterCaps ?? []) {
        items.push({
          category: 'METER_CAP',
          key: `${cap.meterSlug}:${cap.window}`,
          label: `Cap: ${cap.meterSlug} (${cap.window})`,
          action: 'CREATE',
          before: null,
          after: { softCap: cap.softCap ?? null, hardCap: cap.hardCap ?? null },
        });
      }

      for (let i = 0; i < (deal.discounts ?? []).length; i += 1) {
        const d = deal.discounts![i]!;
        items.push({
          category: 'DISCOUNT',
          key: d.templateCode ?? d.code ?? `discount-${i + 1}`,
          label: `Discount: ${d.name ?? d.templateCode ?? d.code ?? `#${i + 1}`}`,
          action: 'ATTACH',
          before: null,
          after: {
            templateCode: d.templateCode ?? null,
            discountType: d.discountType ?? null,
            percentBps: d.percentBps ?? null,
            amountCents: d.amountCents ?? null,
            scopeType: d.scopeType ?? null,
            scopeTargets: d.scopeTargets ?? {},
          },
        });
      }

      for (let i = 0; i < (deal.creditGrants ?? []).length; i += 1) {
        const g = deal.creditGrants![i]!;
        items.push({
          category: 'CREDIT_GRANT',
          key: g.idempotencyKey ?? `grant-${i + 1}`,
          label: `Credit Grant: ${g.amountCredits} credits`,
          action: 'CREATE',
          before: null,
          after: { amountCredits: g.amountCredits, reason: g.reason },
        });
      }
    }

    const counts = { create: 0, update: 0, attach: 0, unchanged: 0 };
    for (const item of items) {
      if (item.action === 'CREATE') counts.create += 1;
      else if (item.action === 'UPDATE') counts.update += 1;
      else if (item.action === 'ATTACH') counts.attach += 1;
      else counts.unchanged += 1;
    }

    return { draftId: draft.id, revision: draft.revision, items, warnings, counts };
  }

  async applyDraft(
    id: string,
    actorId: string,
    opts: { expectedRevision?: number; dryRun?: boolean } = {},
  ): Promise<ConfigDraftApplyResultDTO> {
    const draft = await this.getDraftById(id);
    if (opts.dryRun) {
      return {
        dryRun: true,
        draft: toConfigDraftDTO(draft),
        diff: await this.computeDiff(draft),
      };
    }

    if (draft.status !== ConfigDraftStatusENUM.DRAFT) {
      throw new ConflictException(`config draft ${id} is ${draft.status} and cannot be applied`);
    }
    if (opts.expectedRevision !== undefined && draft.revision !== opts.expectedRevision) {
      throw new ConflictException(
        `revision mismatch: expected ${opts.expectedRevision}, current ${draft.revision}`,
      );
    }

    const payload = draft.payload ?? {};
    const summary: Record<string, unknown> = {
      features: [] as string[],
      meters: [] as string[],
      meterRateCards: [] as string[],
      creditGrants: [] as string[],
      discounts: [] as string[],
      feeSchedules: [] as string[],
      meterCaps: [] as string[],
    };

    // 1. Credit peg
    if (payload.creditPegMicroCents) {
      await this.creditPricing.setPeg(BigInt(payload.creditPegMicroCents), new Date(), actorId);
      summary.creditPegMicroCents = payload.creditPegMicroCents;
    }

    // 2. Features
    if (payload.features?.length) {
      const liveFeatures = await this.features.listFeatures();
      const byKey = new Map(liveFeatures.map((f) => [f.key, f]));
      for (const f of payload.features) {
        const existing = byKey.get(f.key);
        if (existing) {
          await this.features.updateFeature(existing.id, {
            name: f.name,
            description: f.description ?? null,
            valueType: f.valueType,
            options: f.options,
            defaultValue: f.defaultValue ?? null,
          });
        } else {
          await this.features.createFeature({
            key: f.key,
            name: f.name,
            description: f.description ?? null,
            valueType: f.valueType,
            options: f.options,
            defaultValue: f.defaultValue ?? null,
          });
        }
        (summary.features as string[]).push(f.key);
      }
    }

    // 3. Credit rate card
    if (payload.creditRateCard) {
      const rc = payload.creditRateCard;
      const created = await this.creditRateCards.createDraft({
        slug: rc.slug,
        version: rc.version,
        llmSlug: rc.llmSlug,
        modelSlug: rc.modelSlug,
        inPerCredit: rc.inPerCredit,
        outPerCredit: rc.outPerCredit,
        cacheReadPerCredit: rc.cacheReadPerCredit,
        cacheWritePerCredit: rc.cacheWritePerCredit,
        marginFloorBps: rc.marginFloorBps,
        marginTargetBps: rc.marginTargetBps,
        rateChangeNote: rc.rateChangeNote ?? undefined,
      });
      if (rc.publishImmediately) {
        await this.creditRateCards.publish(created.id, { expectedRevision: created.revision });
      }
      summary.creditRateCardId = created.id;
    }

    // 4. Meters & meter rate cards
    const dealOrgId = payload.orgDeal?.orgId ?? draft.orgId ?? null;
    if (payload.meters?.length) {
      const liveMeters = await this.meters.listMeters();
      const bySlug = new Map(liveMeters.map((m) => [m.slug, m]));
      for (const m of payload.meters) {
        const existing = bySlug.get(m.slug);
        const meterRow = existing
          ? await this.meters.updateMeter(existing.id, {
              displayName: m.displayName,
              unit: m.unit,
              description: m.description ?? null,
              featureKey: m.featureKey ?? null,
            })
          : await this.meters.createMeter({
              slug: m.slug,
              displayName: m.displayName,
              unit: m.unit,
              aggregation: m.aggregation,
              description: m.description ?? undefined,
              featureKey: m.featureKey ?? null,
            });
        (summary.meters as string[]).push(meterRow.id);
        if (m.rateCard) {
          const rc = await this.meters.createRateCard(meterRow.id, {
            orgId: draft.kind === ConfigDraftKindENUM.ORG_DEAL ? dealOrgId : null,
            version: m.rateCard.version,
            pricingModel: m.rateCard.pricingModel,
            currency: m.rateCard.currency,
            unitPriceMicroCents: m.rateCard.unitPriceMicroCents,
            packageSizeMicro: m.rateCard.packageSizeMicro,
            includedQuantity: m.rateCard.includedQuantity,
            minimumChargeCents: m.rateCard.minimumChargeCents,
            maximumChargeCents: m.rateCard.maximumChargeCents,
            tiers: m.rateCard.tiers,
          });
          if (m.rateCard.publishImmediately) {
            await this.meters.publishRateCard(rc.id);
          }
          (summary.meterRateCards as string[]).push(rc.id);
        }
      }
    }

    // 5. Plan
    if (payload.plan) {
      const livePlans = await this.plans.listPlans();
      const existing = livePlans.find((p) => p.slug === payload.plan!.slug);
      const savedPlan = existing
        ? await this.plans.updatePlan(existing.id, {
            name: payload.plan.name,
            description: payload.plan.description ?? null,
            creditPolicyDefaults: payload.plan.creditPolicyDefaults,
            feeDefaults: payload.plan.feeDefaults,
            meterCapDefaults: payload.plan.meterCapDefaults,
            entitlements: payload.plan.entitlements,
          })
        : await this.plans.createPlan({
            slug: payload.plan.slug,
            name: payload.plan.name,
            description: payload.plan.description ?? null,
            creditPolicyDefaults: payload.plan.creditPolicyDefaults,
            feeDefaults: payload.plan.feeDefaults,
            meterCapDefaults: payload.plan.meterCapDefaults,
            entitlements: payload.plan.entitlements,
          });
      summary.planId = savedPlan.id;
    }

    // 6. Org deal
    const deal = payload.orgDeal;
    if (deal) {
      let targetOrgId = deal.orgId ?? draft.orgId ?? null;
      if (!targetOrgId && deal.orgName) {
        const createdOrg = await this.orgs.create({
          name: deal.orgName,
          currency: deal.currency ?? 'USD',
        });
        targetOrgId = createdOrg.id;
        draft.orgId = createdOrg.id;
      }
      if (!targetOrgId) {
        throw new BadRequestException('ORG_DEAL draft requires either orgId or orgName');
      }
      summary.orgId = targetOrgId;

      if (deal.planId || deal.planSlug) {
        const assignment = await this.plans.assignPlanToOrg(targetOrgId, {
          planId: deal.planId ?? undefined,
          planSlug: deal.planSlug ?? undefined,
          effectiveFrom: deal.effectiveFrom ?? undefined,
          applyDefaults: deal.applyDefaults,
          entitlementOverrides: deal.entitlementOverrides,
          discounts: deal.discounts,
          preserveExistingDiscounts: deal.preserveExistingDiscounts,
        });
        summary.planAssignmentId = assignment.id;
      } else if (deal.discounts?.length && this.discounts) {
        for (const d of deal.discounts) {
          const assigned = await this.discounts.assignOrgDiscount(
            targetOrgId,
            d as CreateOrgDiscountDTO,
            { createdBy: actorId },
          );
          (summary.discounts as string[]).push(assigned.id);
        }
      }

      if (deal.creditPolicyOverrides) {
        const ov = deal.creditPolicyOverrides;
        const change: UpsertCreditPolicyInput = {
          ...(ov.billingMode !== undefined ? { billingMode: ov.billingMode } : {}),
          ...(ov.billingPeriod !== undefined ? { billingPeriod: ov.billingPeriod } : {}),
          ...(ov.allotmentCredits !== undefined ? { allotmentCredits: BigInt(ov.allotmentCredits) } : {}),
          ...(ov.overageCapCredits !== undefined
            ? { overageCapCredits: ov.overageCapCredits === null ? null : BigInt(ov.overageCapCredits) }
            : {}),
          ...(ov.rolloverPercent !== undefined ? { rolloverPercent: ov.rolloverPercent } : {}),
          ...(ov.negotiatedOverageRateMicroCents !== undefined
            ? {
                negotiatedOverageRateMicroCents:
                  ov.negotiatedOverageRateMicroCents === null
                    ? null
                    : BigInt(ov.negotiatedOverageRateMicroCents),
              }
            : {}),
          ...(ov.thresholdPercents !== undefined ? { thresholdPercents: ov.thresholdPercents } : {}),
        };
        const touchesTerms = BILLING_TERMS_FIELDS.some(
          (f) => (ov as Record<string, unknown>)[f] !== undefined,
        );
        if (touchesTerms) {
          await this.periodClose.changeTerms(targetOrgId, change);
        } else {
          await this.creditPolicy.upsert(targetOrgId, change);
        }
        summary.creditPolicyUpdated = true;
      }

      const nowIso = new Date().toISOString();
      for (const fee of deal.customFeeSchedules ?? []) {
        const created = await this.feeSchedules.create(targetOrgId, {
          kind: fee.kind,
          cadence: fee.cadence,
          sku: fee.sku,
          name: fee.name,
          amountCents: fee.amountCents,
          currency: fee.currency,
          featureKey: fee.featureKey ?? null,
          effectiveFrom: fee.effectiveFrom ?? nowIso,
          effectiveTo: fee.effectiveTo ?? null,
        });
        (summary.feeSchedules as string[]).push(created.id);
      }

      for (const cap of deal.customMeterCaps ?? []) {
        const created = await this.meterCaps.create(targetOrgId, cap);
        (summary.meterCaps as string[]).push(created.id);
      }

      for (let i = 0; i < (deal.creditGrants ?? []).length; i += 1) {
        const g = deal.creditGrants![i]!;
        const grant = await this.creditGrants.grant({
          orgId: targetOrgId,
          source: CreditGrantSourceENUM.ADJUSTMENT,
          amountCredits: BigInt(g.amountCredits),
          idempotencyKey: g.idempotencyKey ?? `draft:${draft.id}:grant:${i}`,
          metadata: {
            kind: 'CONFIG_DRAFT_APPLY',
            draftId: draft.id,
            actorUserId: actorId,
            reason: g.reason,
          },
        });
        (summary.creditGrants as string[]).push(grant.id);
      }
    }

    draft.status = ConfigDraftStatusENUM.APPLIED;
    draft.appliedBy = actorId;
    draft.appliedAt = new Date();
    draft.appliedSummary = summary;
    draft.updatedBy = actorId;
    draft.revision += 1;
    const saved = await this.repo.save(draft);

    return {
      dryRun: false,
      draft: toConfigDraftDTO(saved),
      appliedSummary: summary,
    };
  }
}
