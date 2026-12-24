import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Organization } from '../../organizations/entities/organization.entity.js';

export type PeriodTypeEnum = 'day' | 'week' | 'month' | 'year';

@Entity({ name: 'usage_rollups' })
export class UsageRollup {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK.
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;
  @PrimaryColumn({ name: 'period_type', type: 'enum', enum: ['day', 'week', 'month', 'year'], enumName: 'period_type' }) periodType!: PeriodTypeEnum;
  @PrimaryColumn({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @PrimaryColumn({ name: 'source_type', type: 'varchar', length: 20, default: 'llm' }) sourceType!: string;

  @Column({ name: 'total_cost_cents', type: 'bigint', default: '0', transformer: bigintTransformer }) totalCostCents!: bigint;
  @Column({ name: 'event_count', type: 'bigint', default: '0', transformer: bigintTransformer }) eventCount!: bigint;

  // Flux Credit Core (Task 8): accumulated sum of credits_charged_micro across
  // the events rolled into this period/source_type bucket.
  @Column({ name: 'credits_charged_micro', type: 'bigint', default: '0', transformer: bigintTransformer }) creditsChargedMicro!: bigint;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
