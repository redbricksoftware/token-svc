import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  type Relation,
} from 'typeorm';
import {
  DiscountCompoundModeENUM,
  DiscountCreditImpactENUM,
  DiscountDurationTypeENUM,
  DiscountScopeTypeENUM,
  DiscountStackingModeENUM,
  DiscountTypeENUM,
  OrgDiscountStatusENUM,
  type DiscountScopeTargetsDTO,
} from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { DiscountTemplate } from './discount-template.entity.js';

@Entity({ name: 'org_discounts' })
@Index('org_discounts_org_status_idx', ['orgId', 'status'])
export class OrgDiscount {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'template_id', type: 'uuid', nullable: true })
  templateId!: string | null;

  @ManyToOne(() => DiscountTemplate, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'template_id' })
  template?: Relation<DiscountTemplate> | null;

  @Column({ name: 'plan_assignment_id', type: 'uuid', nullable: true })
  planAssignmentId!: string | null;

  @Column({ name: 'keep_on_plan_change', type: 'boolean', default: false })
  keepOnPlanChange!: boolean;

  @Column({ name: 'code', type: 'varchar', length: 64, nullable: true })
  code!: string | null;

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

  @Column({ name: 'effective_from', type: 'timestamptz', default: () => 'now()' })
  effectiveFrom!: Date;

  @Column({ name: 'effective_to', type: 'timestamptz', nullable: true })
  effectiveTo!: Date | null;

  @Column({
    name: 'status',
    type: 'enum',
    enum: OrgDiscountStatusENUM,
    enumName: 'org_discount_status',
    default: OrgDiscountStatusENUM.ACTIVE,
  })
  status!: OrgDiscountStatusENUM;

  @Column({ name: 'reason', type: 'text', nullable: true })
  reason!: string | null;

  @Column({ name: 'external_ref', type: 'varchar', length: 128, nullable: true })
  externalRef!: string | null;

  @Column({ name: 'created_by', type: 'varchar', length: 128, nullable: true })
  createdBy!: string | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'revoked_by', type: 'varchar', length: 128, nullable: true })
  revokedBy!: string | null;

  @Column({ name: 'revoked_reason', type: 'text', nullable: true })
  revokedReason!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
