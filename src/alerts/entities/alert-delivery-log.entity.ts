import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { Organization } from '../../organizations/entities/organization.entity.js';
import type { PeriodType } from '../../shared/period.helpers.js';
import type { ThresholdKind } from './alert-state.entity.js';

export type AlertDeliveryStatus = 'delivered' | 'failed' | 'skipped';

@Entity({ name: 'alert_delivery_log' })
@Index('alert_delivery_log_org_time_idx', ['orgId', 'finishedAt'])
export class AlertDeliveryLog {
  @PrimaryGeneratedColumn('uuid') id!: string;

  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK
  // (1778500000000-alert-delivery-log.ts).
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({
    name: 'period_type',
    type: 'enum',
    enum: ['day', 'week', 'month', 'year'],
    enumName: 'period_type',
  })
  periodType!: PeriodType;

  @Column({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;

  @Column({
    name: 'threshold_kind',
    type: 'enum',
    enum: ['warning', 'cutoff'],
    enumName: 'threshold_kind',
  })
  thresholdKind!: ThresholdKind;

  @Column({
    name: 'status',
    type: 'enum',
    enum: ['delivered', 'failed', 'skipped'],
    enumName: 'alert_delivery_status',
  })
  status!: AlertDeliveryStatus;

  @Column({ name: 'webhook_status_code', type: 'int', nullable: true })
  webhookStatusCode!: number | null;

  @Column({ name: 'email_sent', type: 'boolean', default: false }) emailSent!: boolean;

  @Column({ name: 'attempts', type: 'int', default: 0 }) attempts!: number;

  @Column({ name: 'last_error', type: 'text', nullable: true }) lastError!: string | null;

  @Column({ name: 'finished_at', type: 'timestamptz', default: () => 'now()' }) finishedAt!: Date;
}
