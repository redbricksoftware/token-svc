import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import {
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  type DiscountScopeTargetsDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

@Entity({ name: 'discounts' })
export class DiscountTemplate {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'code', type: 'varchar', length: 64, unique: true })
  code!: string;

  @Column({ name: 'name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'description', type: 'text', nullable: true })
  description!: string | null;

  @Column({ name: 'discount_type', type: 'enum', enum: DiscountTypeENUM, enumName: 'discount_type' })
  discountType!: DiscountTypeENUM;

  @Column({ name: 'percent_bps', type: 'integer', nullable: true })
  percentBps!: number | null;

  @Column({ name: 'amount_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  amountCents!: bigint | null;

  @Column({ name: 'bonus_quantity_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  bonusQuantityMicro!: bigint | null;

  @Column({ name: 'override_unit_price_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  overrideUnitPriceMicroCents!: bigint | null;

  @Column({ name: 'currency', type: 'varchar', length: 8, default: 'USD' })
  currency!: string;

  @Column({ name: 'scope_type', type: 'enum', enum: DiscountScopeTypeENUM, enumName: 'discount_scope_type' })
  scopeType!: DiscountScopeTypeENUM;

  @Column({ name: 'scope_targets', type: 'jsonb', default: () => "'{}'::jsonb" })
  scopeTargets!: DiscountScopeTargetsDTO;

  @Column({ name: 'max_discount_cents_per_period', type: 'bigint', nullable: true, transformer: bigintTransformer })
  maxDiscountCentsPerPeriod!: bigint | null;

  @Column({ name: 'max_total_discount_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  maxTotalDiscountCents!: bigint | null;

  @Column({ name: 'min_subtotal_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  minSubtotalCents!: bigint | null;

  @Column({
    name: 'stacking_mode',
    type: 'enum',
    enum: DiscountStackingModeENUM,
    enumName: 'discount_stacking_mode',
    default: DiscountStackingModeENUM.STACKABLE,
  })
  stackingMode!: DiscountStackingModeENUM;

  @Column({
    name: 'compound_mode',
    type: 'enum',
    enum: DiscountCompoundModeENUM,
    enumName: 'discount_compound_mode',
    default: DiscountCompoundModeENUM.COMPOUND,
  })
  compoundMode!: DiscountCompoundModeENUM;

  @Column({ name: 'apply_order', type: 'integer', default: 30 })
  applyOrder!: number;

  @Column({ name: 'applies_to_custom_rates', type: 'boolean', default: false })
  appliesToCustomRates!: boolean;

  @Column({
    name: 'credit_impact',
    type: 'enum',
    enum: DiscountCreditImpactENUM,
    enumName: 'discount_credit_impact',
    default: DiscountCreditImpactENUM.BILLING_ONLY,
  })
  creditImpact!: DiscountCreditImpactENUM;

  @Column({
    name: 'duration_type',
    type: 'enum',
    enum: DiscountDurationTypeENUM,
    enumName: 'discount_duration_type',
    default: DiscountDurationTypeENUM.FOREVER,
  })
  durationType!: DiscountDurationTypeENUM;

  @Column({ name: 'duration_periods', type: 'integer', nullable: true })
  durationPeriods!: number | null;

  @Column({ name: 'eligible_plan_slugs', type: 'text', array: true, nullable: true })
  eligiblePlanSlugs!: string[] | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
