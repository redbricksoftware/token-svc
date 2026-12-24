import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { CreditGrantSourceENUM } from '@redbricksoftware/token-svc-shared-dto/enums/creditGrantSource.enum';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Organization } from '../../organizations/entities/organization.entity.js';

@Entity({ name: 'credit_grants' })
@Index('credit_grant_org_idx', ['orgId'])
@Index('credit_grant_org_expiry_idx', ['orgId', 'expiresAt'])
@Index('credit_grant_idem_idx', ['orgId', 'idempotencyKey'], { unique: true, where: 'idempotency_key IS NOT NULL' })
export class CreditGrant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'org_id', type: 'uuid' })
  orgId!: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'source', type: 'enum', enum: CreditGrantSourceENUM, enumName: 'credit_grant_source' })
  source!: CreditGrantSourceENUM;

  /** Whole credits granted (integer; grants are always whole credits). */
  @Column({ name: 'amount_credits', type: 'bigint', transformer: bigintTransformer })
  amountCredits!: bigint;

  /** When it was written, not when its transaction began: that can be before a clawback or a purchase it waited for, and the ledger compares them. */
  @Column({ name: 'granted_at', type: 'timestamptz', default: () => 'clock_timestamp()' })
  grantedAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  @Column({ name: 'period_key', type: 'varchar', length: 64, nullable: true })
  periodKey!: string | null;

  @Column({ name: 'metadata', type: 'jsonb', default: () => `'{}'` })
  metadata!: Record<string, unknown>;

  @Column({ name: 'idempotency_key', type: 'varchar', length: 200, nullable: true })
  idempotencyKey!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
