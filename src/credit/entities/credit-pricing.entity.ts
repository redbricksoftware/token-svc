import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

@Entity({ name: 'credit_pricing' })
@Index('credit_pricing_effective_idx', ['effectiveFrom'])
export class CreditPricing {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** USD value of one credit, in micro-cents (990000 = $0.0099). bigint (no float). */
  @Column({ name: 'credit_value_micro_cents', type: 'bigint', transformer: bigintTransformer })
  creditValueMicroCents!: bigint;

  @Column({ name: 'effective_from', type: 'timestamptz' })
  effectiveFrom!: Date;

  @Column({ name: 'created_by', type: 'varchar', length: 200, nullable: true })
  createdBy!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
