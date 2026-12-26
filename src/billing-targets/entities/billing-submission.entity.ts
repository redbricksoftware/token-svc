import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { BillingSubmissionStatusENUM } from '@redbricksoftware/token-svc-sdk/types';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { BillingTarget } from './billing-target.entity.js';

@Entity({ name: 'billing_submissions' })
@Index('billing_submissions_status_idx', ['status', 'createdAt'])
export class BillingSubmission {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'target_id', type: 'uuid' })
  targetId!: string;

  @ManyToOne(() => BillingTarget, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'target_id' })
  target?: Relation<BillingTarget>;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'period_start', type: 'timestamptz' })
  periodStart!: Date;

  @Column({ name: 'period_end', type: 'timestamptz' })
  periodEnd!: Date;

  @Column({
    name: 'status',
    type: 'enum',
    enum: BillingSubmissionStatusENUM,
    enumName: 'billing_submission_status',
    default: BillingSubmissionStatusENUM.PENDING,
  })
  status!: BillingSubmissionStatusENUM;

  @Column({ name: 'attempts', type: 'integer', default: 0 })
  attempts!: number;

  @Column({ name: 'external_ref', type: 'varchar', length: 255, nullable: true })
  externalRef!: string | null;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 200, nullable: true })
  idempotencyKey!: string | null;

  @Column({ name: 'total_cents', type: 'bigint', default: '0', transformer: bigintTransformer })
  totalCents: bigint = 0n;

  @Column({ name: 'line_count', type: 'integer', default: 0 })
  lineCount!: number;

  @Column({ name: 'output_preview', type: 'text', nullable: true })
  outputPreview!: string | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'submitted_at', type: 'timestamptz', nullable: true })
  submittedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
