import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { MeterEventSourceENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Meter } from './meter.entity.js';

@Entity({ name: 'meter_events' })
@Index('meter_events_org_meter_time_idx', ['orgId', 'meterId', 'occurredAt'])
@Index('meter_events_org_meter_subject_time_idx', ['orgId', 'meterId', 'subjectId', 'occurredAt'])
export class MeterEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @Column({ name: 'billing_org_id', type: 'uuid' })
  billingOrgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'meter_id', type: 'uuid' })
  meterId!: string;

  @ManyToOne(() => Meter, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'meter_id' })
  meter?: Relation<Meter>;

  @Column({ name: 'occurred_at', type: 'timestamptz' })
  occurredAt!: Date;

  @Column({ name: 'quantity_micro', type: 'bigint', transformer: bigintTransformer })
  quantityMicro!: bigint;

  @Column({ name: 'subject_id', type: 'varchar', length: 200, nullable: true })
  subjectId!: string | null;

  @Column({
    name: 'source',
    type: 'enum',
    enum: MeterEventSourceENUM,
    enumName: 'meter_event_source',
    default: MeterEventSourceENUM.API,
  })
  source!: MeterEventSourceENUM;

  @Column({ name: 'description', type: 'text', nullable: true })
  description!: string | null;

  @Column({ name: 'actor_id', type: 'varchar', length: 200, nullable: true })
  actorId!: string | null;

  @Column({ name: 'dimensions', type: 'jsonb', nullable: true })
  dimensions!: Record<string, unknown> | null;

  @Column({ name: 'rated_cost_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer })
  ratedCostMicroCents!: bigint | null;

  @Column({ name: 'rated_credits_micro', type: 'bigint', nullable: true, transformer: bigintTransformer })
  ratedCreditsMicro!: bigint | null;

  @Column({ name: 'billable', type: 'boolean', default: true })
  billable!: boolean;

  @Column({ name: 'waived_reason', type: 'varchar', length: 32, nullable: true })
  waivedReason!: string | null;

  @Column({ name: 'voided_by', type: 'varchar', length: 200, nullable: true })
  voidedBy!: string | null;

  @Column({ name: 'voided_at', type: 'timestamptz', nullable: true })
  voidedAt!: Date | null;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 200, nullable: true })
  idempotencyKey!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
