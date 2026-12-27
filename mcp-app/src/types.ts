export interface AppliedDiscountLine {
  orgDiscountId: string;
  code: string | null;
  name: string;
  discountType: string;
  scopeType: string;
  amountCents: string;
  amountUsd: string;
  bonusQuantityDecimal?: string;
}

export interface AppliedDiscountSummary {
  orgDiscountId: string;
  code: string | null;
  name: string;
  discountType: string;
  scopeType: string;
  totalDiscountCents: string;
  totalDiscountUsd: string;
  capReached?: boolean;
}

export interface ConfigDraftDTO {
  id: string;
  kind: 'PLATFORM_SETUP' | 'ORG_DEAL';
  status: 'DRAFT' | 'APPLIED' | 'DISCARDED';
  title: string;
  description: string | null;
  sourceSummary: string | null;
  orgId: string | null;
  payload: Record<string, unknown> & {
    creditPegMicroCents?: string | null;
    meters?: Array<{
      slug: string;
      displayName: string;
      unit: string;
      aggregation: string;
      featureKey?: string | null;
      rateCard?: {
        version: string;
        pricingModel: string;
        unitPriceMicroCents?: string;
        includedQuantity?: string;
        tiers?: Array<{
          upToUnitsMicro: string | null;
          unitPriceMicroCents: string;
          flatFeeCents?: string;
        }> | null;
      } | null;
    }>;
    plan?: {
      slug: string;
      name: string;
      creditPolicyDefaults?: {
        billingMode?: string;
        billingPeriod?: string;
        allotmentCredits?: string;
      } | null;
      feeDefaults?: Array<{
        kind: string;
        cadence: string;
        sku: string;
        name: string;
        amountCents: string;
        featureKey?: string | null;
      }>;
    } | null;
    orgDeal?: {
      orgId?: string | null;
      orgName?: string | null;
      planSlug?: string | null;
      planId?: string | null;
      creditPolicyOverrides?: {
        allotmentCredits?: string;
        billingPeriod?: string;
      } | null;
      customFeeSchedules?: Array<{
        kind: string;
        cadence: string;
        sku: string;
        name: string;
        amountCents: string;
        featureKey?: string | null;
      }>;
      discounts?: Array<{
        templateCode?: string;
        code?: string | null;
        name?: string;
        discountType?: string;
        percentBps?: number | null;
        amountCents?: string | null;
        scopeType?: string;
      }>;
    } | null;
  };
  appliedSummary: Record<string, unknown> | null;
  revision: number;
  appliedAt: string | null;
  discardedAt: string | null;
  updatedAt: string;
}

export interface ConfigDraftDiffItem {
  category: string;
  key: string;
  label: string;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'ATTACH';
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}

export interface ConfigDraftDiff {
  draftId: string;
  revision: number;
  items: ConfigDraftDiffItem[];
  warnings: string[];
  counts: {
    create: number;
    update: number;
    attach: number;
    unchanged: number;
  };
}

export interface ConfigDraftSimulationLine {
  kind: 'LLM' | 'METER' | 'BASE_FEE' | 'FLAT_FEE';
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
  appliedDiscounts: AppliedDiscountLine[];
  source: 'DRAFT' | 'LIVE' | 'PLAN_DEFAULT';
}

export interface ConfigDraftBoundaryPoint {
  label: string;
  quantityDecimal: string;
  grossCents: string;
  grossUsd: string;
  discountCents: string;
  discountUsd: string;
  netCents: string;
  netUsd: string;
}

export interface ConfigDraftBoundaryScenario {
  meterSlug: string;
  meterName: string;
  unit: string;
  pricingModel: string;
  points: ConfigDraftBoundaryPoint[];
}

export interface ConfigDraftSimulation {
  draftId: string;
  currency: string;
  creditPegMicroCents: string | null;
  period: 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY';
  meterQuantities: Record<string, string>;
  aiCredits: string;
  aiOverageCredits: string;
  totals: {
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
  };
  lines: ConfigDraftSimulationLine[];
  discountBreakdown: AppliedDiscountSummary[];
  boundaryScenarios: ConfigDraftBoundaryScenario[];
  warnings: string[];
}

export interface StudioPayload {
  activeDraft: ConfigDraftDTO | null;
  diff: ConfigDraftDiff | null;
  simulation: ConfigDraftSimulation | null;
  drafts: ConfigDraftDTO[];
  appliedReceipt?: Record<string, unknown> | null;
}
