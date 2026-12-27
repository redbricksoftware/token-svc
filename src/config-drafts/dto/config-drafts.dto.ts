import type {
  AppliedDiscountLineDTO,
  AppliedDiscountSummaryDTO,
  AssignOrgDiscountInputDTO,
  ChargeCadenceENUM,
  ChargeKindENUM,
  EntitlementValue,
  MeterAggregationENUM,
  PlanCreditPolicyDefaultsDTO,
  PlanFeeDefaultDTO,
  PlanMeterCapDefaultDTO,
  PricingModelENUM,
  PricingTierDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import {
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  IsBoolean,
  IsIn,
} from 'class-validator';
import type { FeatureValueTypeENUM } from '../../plans/entities/feature-definition.entity.js';
import {
  ConfigDraftKindENUM,
  ConfigDraftStatusENUM,
  type ConfigDraft,
} from '../entities/config-draft.entity.js';

export { ConfigDraftKindENUM, ConfigDraftStatusENUM };

export interface DraftCreditRateCard {
  slug: string;
  version: string;
  llmSlug: string;
  modelSlug: string;
  inPerCredit: number;
  outPerCredit: number;
  cacheReadPerCredit: number;
  cacheWritePerCredit: number;
  marginFloorBps?: number;
  marginTargetBps?: number;
  rateChangeNote?: string | null;
  publishImmediately?: boolean;
}

export interface DraftFeature {
  key: string;
  name: string;
  description?: string | null;
  valueType: FeatureValueTypeENUM;
  options?: string[];
  defaultValue?: boolean | number | string | string[] | null;
}

export interface DraftMeterRateCard {
  version: string;
  pricingModel: PricingModelENUM;
  currency?: string;
  unitPriceMicroCents?: string;
  packageSizeMicro?: string | null;
  includedQuantity?: string;
  minimumChargeCents?: string | null;
  maximumChargeCents?: string | null;
  tiers?: PricingTierDTO[] | null;
  publishImmediately?: boolean;
}

export interface DraftMeter {
  slug: string;
  displayName: string;
  unit: string;
  aggregation: MeterAggregationENUM;
  description?: string | null;
  featureKey?: string | null;
  rateCard?: DraftMeterRateCard | null;
}

export interface DraftPlan {
  slug: string;
  name: string;
  description?: string | null;
  creditPolicyDefaults?: PlanCreditPolicyDefaultsDTO | null;
  feeDefaults?: PlanFeeDefaultDTO[];
  meterCapDefaults?: PlanMeterCapDefaultDTO[];
  entitlements?: Record<string, EntitlementValue>;
}

export interface DraftCustomFeeSchedule {
  kind: ChargeKindENUM;
  cadence: ChargeCadenceENUM;
  sku: string;
  name: string;
  amountCents: string;
  currency?: string;
  featureKey?: string | null;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

export interface DraftCreditGrant {
  amountCredits: string;
  reason: string;
  idempotencyKey?: string;
}

export interface DraftOrgDeal {
  orgId?: string | null;
  orgName?: string | null;
  currency?: string;
  planId?: string | null;
  planSlug?: string | null;
  effectiveFrom?: string | null;
  applyDefaults?: boolean;
  entitlementOverrides?: Record<string, EntitlementValue>;
  preserveExistingDiscounts?: boolean;
  creditPolicyOverrides?: PlanCreditPolicyDefaultsDTO | null;
  customFeeSchedules?: DraftCustomFeeSchedule[];
  customMeterCaps?: PlanMeterCapDefaultDTO[];
  discounts?: AssignOrgDiscountInputDTO[];
  creditGrants?: DraftCreditGrant[];
}

export interface DraftDefaultSimulation {
  period?: 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY';
  meterQuantities?: Record<string, string>;
  aiCredits?: string;
  aiOverageCredits?: string;
}

export interface ConfigDraftPayload {
  creditPegMicroCents?: string | null;
  aiEnabled?: boolean;
  creditRateCard?: DraftCreditRateCard | null;
  features?: DraftFeature[];
  meters?: DraftMeter[];
  plan?: DraftPlan | null;
  orgDeal?: DraftOrgDeal | null;
  defaultSimulation?: DraftDefaultSimulation;
}

export interface ConfigDraftDTO {
  id: string;
  kind: ConfigDraftKindENUM;
  status: ConfigDraftStatusENUM;
  title: string;
  description: string | null;
  sourceSummary: string | null;
  orgId: string | null;
  payload: ConfigDraftPayload;
  appliedSummary: Record<string, unknown> | null;
  createdBy: string | null;
  updatedBy: string | null;
  appliedBy: string | null;
  appliedAt: string | null;
  discardedAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export function toConfigDraftDTO(d: ConfigDraft): ConfigDraftDTO {
  return {
    id: d.id,
    kind: d.kind,
    status: d.status,
    title: d.title,
    description: d.description ?? null,
    sourceSummary: d.sourceSummary ?? null,
    orgId: d.orgId ?? null,
    payload: d.payload ?? {},
    appliedSummary: d.appliedSummary ?? null,
    createdBy: d.createdBy ?? null,
    updatedBy: d.updatedBy ?? null,
    appliedBy: d.appliedBy ?? null,
    appliedAt: d.appliedAt ? d.appliedAt.toISOString() : null,
    discardedAt: d.discardedAt ? d.discardedAt.toISOString() : null,
    revision: d.revision,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

export type ConfigDraftDiffAction = 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'ATTACH';

export interface ConfigDraftDiffItemDTO {
  category:
    | 'CREDIT_PEG'
    | 'CREDIT_RATE_CARD'
    | 'FEATURE'
    | 'METER'
    | 'METER_RATE_CARD'
    | 'PLAN'
    | 'ORGANIZATION'
    | 'PLAN_ASSIGNMENT'
    | 'CREDIT_POLICY'
    | 'FEE_SCHEDULE'
    | 'METER_CAP'
    | 'DISCOUNT'
    | 'CREDIT_GRANT';
  key: string;
  label: string;
  action: ConfigDraftDiffAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}

export interface ConfigDraftDiffDTO {
  draftId: string;
  revision: number;
  items: ConfigDraftDiffItemDTO[];
  warnings: string[];
  counts: {
    create: number;
    update: number;
    attach: number;
    unchanged: number;
  };
}

export interface ConfigDraftPeriodTotalsDTO {
  monthlyGrossCents: string;
  monthlyGrossUsd: string;
  monthlyDiscountCents: string;
  monthlyDiscountUsd: string;
  monthlyNetCents: string;
  monthlyNetUsd: string;
  quarterlyGrossCents: string;
  quarterlyGrossUsd: string;
  quarterlyDiscountCents: string;
  quarterlyDiscountUsd: string;
  quarterlyNetCents: string;
  quarterlyNetUsd: string;
  annualGrossCents: string;
  annualGrossUsd: string;
  annualDiscountCents: string;
  annualDiscountUsd: string;
  annualNetCents: string;
  annualNetUsd: string;
  oneTimeGrossCents: string;
  oneTimeGrossUsd: string;
  oneTimeDiscountCents: string;
  oneTimeDiscountUsd: string;
  oneTimeNetCents: string;
  oneTimeNetUsd: string;
}

export interface ConfigDraftSimulationLineDTO {
  kind: 'LLM' | 'METER' | 'BASE_FEE' | 'FLAT_FEE' | 'DISCOUNT';
  sku: string;
  name: string;
  cadence: string;
  unit: string;
  quantityDecimal: string;
  featureKey: string | null;
  effectiveUnitPriceMicroCents: string;
  monthlyGrossCents: string;
  monthlyGrossUsd: string;
  monthlyDiscountCents: string;
  monthlyDiscountUsd: string;
  monthlyNetCents: string;
  monthlyNetUsd: string;
  annualNetCents: string;
  annualNetUsd: string;
  isOneTime: boolean;
  appliedDiscounts: AppliedDiscountLineDTO[];
  source: 'DRAFT' | 'LIVE' | 'PLAN_DEFAULT';
}

export interface ConfigDraftBoundaryPointDTO {
  label: string;
  quantityDecimal: string;
  grossCents: string;
  grossUsd: string;
  discountCents: string;
  discountUsd: string;
  netCents: string;
  netUsd: string;
}

export interface ConfigDraftBoundaryScenarioDTO {
  meterSlug: string;
  meterName: string;
  unit: string;
  pricingModel: PricingModelENUM;
  points: ConfigDraftBoundaryPointDTO[];
}

export interface ConfigDraftSimulationResultDTO {
  draftId: string;
  currency: string;
  creditPegMicroCents: string | null;
  period: 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY';
  meterQuantities: Record<string, string>;
  aiCredits: string;
  aiOverageCredits: string;
  totals: ConfigDraftPeriodTotalsDTO;
  lines: ConfigDraftSimulationLineDTO[];
  discountBreakdown: AppliedDiscountSummaryDTO[];
  boundaryScenarios: ConfigDraftBoundaryScenarioDTO[];
  warnings: string[];
}

export interface ConfigDraftApplyResultDTO {
  dryRun: boolean;
  draft: ConfigDraftDTO;
  diff?: ConfigDraftDiffDTO;
  appliedSummary?: Record<string, unknown>;
}

export interface CreateConfigDraftInput {
  kind: ConfigDraftKindENUM;
  title: string;
  description?: string | null;
  sourceSummary?: string | null;
  orgId?: string | null;
  payload: ConfigDraftPayload;
}

export interface UpdateConfigDraftInput {
  title?: string;
  description?: string | null;
  sourceSummary?: string | null;
  payload?: ConfigDraftPayload;
  expectedRevision?: number;
}

export interface ConfigDraftSimulationInput {
  period?: 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY';
  meterQuantities?: Record<string, string>;
  aiCredits?: string;
  aiOverageCredits?: string;
}

export class CreateConfigDraftDto implements CreateConfigDraftInput {
  @IsEnum(ConfigDraftKindENUM)
  kind!: ConfigDraftKindENUM;

  @IsString()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  sourceSummary?: string | null;

  @IsOptional()
  @IsUUID()
  orgId?: string | null;

  @IsObject()
  payload!: ConfigDraftPayload;
}

export class UpdateConfigDraftDto implements UpdateConfigDraftInput {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsString()
  sourceSummary?: string | null;

  @IsOptional()
  @IsObject()
  payload?: ConfigDraftPayload;

  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

export class SimulateConfigDraftDto implements ConfigDraftSimulationInput {
  @IsOptional()
  @IsIn(['MONTHLY', 'QUARTERLY', 'ANNUALLY'])
  period?: 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY';

  @IsOptional()
  @IsObject()
  meterQuantities?: Record<string, string>;

  @IsOptional()
  @IsString()
  aiCredits?: string;

  @IsOptional()
  @IsString()
  aiOverageCredits?: string;
}

export class ApplyConfigDraftDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
