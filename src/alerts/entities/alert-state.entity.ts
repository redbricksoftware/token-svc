import { CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import type { PeriodType } from '../../shared/period.helpers.js';

export type ThresholdKind = 'warning' | 'cutoff';

// Table created in 1778331783000-initial-schema.ts (Plan 1). Entity added in Plan 2 — no migration here.
@Entity({ name: 'alert_state' })
export class AlertState {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK.
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;
  @PrimaryColumn({
    name: 'period_type',
    type: 'enum',
    enum: ['day', 'week', 'month', 'year'],
    enumName: 'period_type',
  })
  periodType!: PeriodType;
  @PrimaryColumn({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @PrimaryColumn({
    name: 'threshold_kind',
    type: 'enum',
    enum: ['warning', 'cutoff'],
    enumName: 'threshold_kind',
  })
  thresholdKind!: ThresholdKind;

  @CreateDateColumn({ name: 'fired_at', type: 'timestamptz' }) firedAt!: Date;
}
