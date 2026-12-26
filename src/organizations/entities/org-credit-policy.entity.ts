import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { BillingModeENUM, CreditBillingPeriodENUM, CreditOutagePolicyENUM } from '@redbricksoftware/token-svc-sdk/types';
import { CreditMeteringENUM } from '../../credit/shared/credit-metering.enum.js';
import { Organization } from './organization.entity.js';

export interface StoredBillingTerms {
  billingMode: BillingModeENUM;
  billingPeriod: CreditBillingPeriodENUM;
  allotmentCredits: string;
  overageCapCredits: string | null;
  rolloverPercent: number;
  negotiatedOverageRateMicroCents: string | null;
}

// C writes this row (billing terms), D reads it (threshold/true-up/notification enforcement).
@Entity({ name: 'org_credit_policy' })
export class OrgCreditPolicy {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK.
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'billing_mode', type: 'enum', enum: BillingModeENUM, enumName: 'billing_mode', default: BillingModeENUM.PREPAID })
  billingMode!: BillingModeENUM;

  @Column({ name: 'billing_period', type: 'enum', enum: CreditBillingPeriodENUM, enumName: 'credit_billing_period', default: CreditBillingPeriodENUM.MONTHLY })
  billingPeriod!: CreditBillingPeriodENUM;

  // JS-level default (not just the DB DEFAULT 0) — bigintTransformer.to() maps an
  // omitted `undefined` value to explicit NULL, which would violate this column's
  // NOT NULL constraint on insert instead of falling through to the DB default.
  @Column({ name: 'allotment_credits', type: 'bigint', default: 0, transformer: bigintTransformer })
  allotmentCredits: bigint = 0n;

  @Column({ name: 'overage_cap_credits', type: 'bigint', nullable: true, transformer: bigintTransformer })
  overageCapCredits!: bigint | null;

  @Column({ name: 'rollover_percent', type: 'integer', default: 0 })
  rolloverPercent!: number;

  @Column({ name: 'threshold_percents', type: 'integer', array: true, default: () => "'{80,95}'" })
  thresholdPercents!: number[];

  @Column({ name: 'negotiated_overage_rate_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  negotiatedOverageRateMicroCents!: bigint | null;

  // FLUX-UX-1 C1 velocity caps (migration 1781110000000) — sub-billing-period
  // spend cutoffs in WHOLE credits, carrying over the capability the retiring
  // cents `org_budget_configs` uniquely owned. NULL = no cap for that window,
  // which is what keeps every pre-existing row behaving exactly as before.
  // Cutoffs block; warnings are advisory only and never enter the verdict.
  @Column({ name: 'daily_cutoff_credits', type: 'bigint', nullable: true, transformer: bigintTransformer })
  dailyCutoffCredits!: bigint | null;

  @Column({ name: 'weekly_cutoff_credits', type: 'bigint', nullable: true, transformer: bigintTransformer })
  weeklyCutoffCredits!: bigint | null;

  @Column({ name: 'daily_warning_credits', type: 'bigint', nullable: true, transformer: bigintTransformer })
  dailyWarningCredits!: bigint | null;

  @Column({ name: 'weekly_warning_credits', type: 'bigint', nullable: true, transformer: bigintTransformer })
  weeklyWarningCredits!: bigint | null;

  /** When billing terms were first written. NULL: they never were (the row may hold only caps), so plan defaults still apply. */
  @Column({ name: 'billing_terms_set_at', type: 'timestamptz', nullable: true })
  billingTermsSetAt!: Date | null;

  /** Whether credits limit this org; see {@link CreditMeteringENUM}. Never derived from its grants. */
  @Column({ name: 'metering', type: 'varchar', length: 16, default: CreditMeteringENUM.NONE })
  metering!: CreditMeteringENUM;

  /** Terms that still hold until `priorTermsUntil`, while a billing period switch waits; amounts as strings. */
  @Column({ name: 'prior_terms', type: 'jsonb', nullable: true })
  priorTerms!: StoredBillingTerms | null;

  @Column({ name: 'prior_terms_until', type: 'timestamptz', nullable: true })
  priorTermsUntil!: Date | null;

  @Column({
    name: 'outage_policy',
    type: 'enum',
    enum: CreditOutagePolicyENUM,
    enumName: 'credit_outage_policy',
    default: CreditOutagePolicyENUM.FAIL_CLOSED,
  })
  outagePolicy!: CreditOutagePolicyENUM;

  @Column({ name: 'degraded_cap_credits_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  degradedCapCreditsMicro!: bigint | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
