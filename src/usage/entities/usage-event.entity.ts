import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Model } from '../../catalog/entities/model.entity.js';
import { ModelPrice } from '../../catalog/entities/model-price.entity.js';
import { Organization } from '../../organizations/entities/organization.entity.js';

@Entity({ name: 'usage_events' })
// TypeORM cannot name the included columns; see migration 1700000000020.
@Index('usage_events_org_time_credits_idx', ['orgId', 'occurredAt'])
export class UsageEvent {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @Column({ name: 'billing_org_id', type: 'uuid' }) billingOrgId!: string;
  @ManyToOne(() => Organization, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;

  @Column({ name: 'occurred_at', type: 'timestamptz' }) occurredAt!: Date;
  @Column({ name: 'admitted_at', type: 'timestamptz', nullable: true }) admittedAt!: Date | null;
  @Column({ type: 'text' }) name!: string;
  @Column({ type: 'text', nullable: true }) description!: string | null;

  @Column({ name: 'model_id', type: 'uuid', nullable: true }) modelId!: string | null;
  @ManyToOne(() => Model) @JoinColumn({ name: 'model_id' }) model?: Relation<Model>;

  @Column({ name: 'uncatalogued_llm', type: 'text', nullable: true }) uncataloguedLlm!: string | null;
  @Column({ name: 'uncatalogued_model', type: 'text', nullable: true }) uncataloguedModel!: string | null;

  @Column({ name: 'model_price_id', type: 'uuid', nullable: true }) modelPriceId!: string | null;
  @ManyToOne(() => ModelPrice) @JoinColumn({ name: 'model_price_id' }) modelPrice?: Relation<ModelPrice>;

  @Column({ name: 'input_tokens', type: 'bigint', default: '0', transformer: bigintTransformer }) inputTokens!: bigint;
  @Column({ name: 'output_tokens', type: 'bigint', default: '0', transformer: bigintTransformer }) outputTokens!: bigint;
  @Column({ name: 'cache_write_tokens', type: 'bigint', default: '0', transformer: bigintTransformer }) cacheWriteTokens!: bigint;
  @Column({ name: 'cache_read_tokens', type: 'bigint', default: '0', transformer: bigintTransformer }) cacheReadTokens!: bigint;
  @Column({ name: 'cost_cents', type: 'bigint', nullable: true, transformer: bigintTransformer }) costCents!: bigint | null;
  @Column({ name: 'cost_micro_cents', type: 'bigint', nullable: true, transformer: bigintTransformer }) costMicroCents!: bigint | null;

  @Column({ name: 'idempotency_key', type: 'text', nullable: true }) idempotencyKey!: string | null;
  @Column({ type: 'jsonb', nullable: true }) metadata!: Record<string, unknown> | null;

  // JS-level initializer keeps TypeORM's bigint transformer from coercing undefined -> null.
  @Column({ name: 'credits_charged_micro', type: 'bigint', default: '0', transformer: bigintTransformer }) creditsChargedMicro: bigint = 0n;
  @Column({ name: 'credit_rate_card_id', type: 'uuid', nullable: true }) creditRateCardId!: string | null;
  @Column({ name: 'billable', type: 'boolean', default: true }) billable!: boolean;
  @Column({ name: 'waived_reason', type: 'varchar', length: 32, nullable: true }) waivedReason!: string | null;

  @Column({ name: 'billing_export_run_id', type: 'uuid', nullable: true }) billingExportRunId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
