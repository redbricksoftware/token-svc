import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn, type Relation } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import type { BillingWebhookBreakdownItem, BillingWebhookLateUsage, BillingWebhookNotBilled } from '../dto/billing-webhook-payload.dto.js';

export type BillingExportStatus = 'pending' | 'delivered' | 'failed';

// Table created in 1778331783000-initial-schema.ts (Plan 1). Entity added in Plan 3 — no migration here.
@Entity({ name: 'billing_export_runs' })
@Index('billing_export_runs_org_period_idx', ['orgId', 'periodStart'], { unique: true })
export class BillingExportRun {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'org_id', type: 'uuid' }) orgId!: string;
  // TOKSVC-ARCH-008: matches the migration's `ON DELETE CASCADE` FK.
  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization?: Relation<Organization>;
  @Column({ name: 'period_start', type: 'timestamptz' }) periodStart!: Date;
  @Column({ name: 'period_end', type: 'timestamptz' }) periodEnd!: Date;
  @Column({ name: 'total_cost_cents', type: 'bigint', transformer: bigintTransformer }) totalCostCents!: bigint;
  @Column({ name: 'event_count', type: 'bigint', transformer: bigintTransformer }) eventCount!: bigint;
  @Column({ type: 'enum', enum: ['pending', 'delivered', 'failed'], enumName: 'export_status' })
  status!: BillingExportStatus;
  @Column({ type: 'int', default: 0 }) attempts!: number;
  @Column({ name: 'last_error', type: 'text', nullable: true }) lastError!: string | null;
  @Column({ name: 'delivered_at', type: 'timestamptz', nullable: true }) deliveredAt!: Date | null;
  @Column({ name: 'payload_hash', type: 'text' }) payloadHash!: string;
  /** The `payload_hash` again. The version before does not write it, so its exports are known by the difference. (token-svc-928-03) */
  @Column({ name: 'built_hash', type: 'text', nullable: true }) builtHash!: string | null;
  /**
   * Per-model breakdown captured at BUILD time (BILL-4).
   * Nullable on rows created before this column was added.
   * Delivery reads this column instead of re-querying usage_events.
   */
  @Column({ name: 'breakdown_json', type: 'jsonb', nullable: true })
  breakdownJson!: BillingWebhookBreakdownItem[] | null;
  /** Usage of earlier months in this export, a line for each; null without any. (D97) */
  @Column({ name: 'late_json', type: 'jsonb', nullable: true })
  lateJson!: BillingWebhookLateUsage[] | null;
  /** Usage of the month that is not in the total; null for an export of before, whose total has it. (D101) */
  @Column({ name: 'not_billed_json', type: 'jsonb', nullable: true })
  notBilledJson!: BillingWebhookNotBilled[] | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
