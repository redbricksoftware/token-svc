import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Audit of every deliberate change of whether credits limit an org. The period
 * ledger reads it too: spend while an org was unmetered is not drawn or billed.
 */
@Entity({ name: 'credit_metering_changes' })
@Index('credit_metering_change_org_idx', ['orgId', 'changedAt'])
export class CreditMeteringChange {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  /** The state from `changedAt` on. */
  @Column({ name: 'metered', type: 'boolean' }) metered!: boolean;
  @Column({ name: 'reason', type: 'text' }) reason!: string;
  /** Id of the admin API key that asked for it, or 'migration'. */
  @Column({ name: 'changed_by', type: 'varchar', length: 64 }) changedBy!: string;
  @Column({ name: 'changed_at', type: 'timestamptz', default: () => 'clock_timestamp()' }) changedAt!: Date;
}
