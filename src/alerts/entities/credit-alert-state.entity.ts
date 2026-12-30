import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { bigintTransformer } from '../../shared/bigint.transformer.js';

// Flux D Task 14: dedup state for credit-based threshold alerts, keyed by the
// BILLING period (period_key, e.g. '2026-07' / '2026-Q3' / '2026') rather than
// alert_state's day/week/month/year cents periods. threshold_kind is a varchar
// (not an enum, unlike alert_state) because credit thresholds are
// admin-configurable percents — 'PCT_<n>' for any n — plus the fixed 'CUTOFF',
// 'OVERAGE_STARTED', 'OVERAGE_CAP' and OVERAGE_CLOSED kinds; a fixed Postgres enum can't carry an arbitrary n.
// Table created in 1781023000000-credit-alert-state.ts.
//
// CreditThresholdEvaluatorService (Task 15) claims a fire exactly once per
// (org, period, threshold) via `INSERT … ON CONFLICT (org_id, period_key,
// threshold_kind) DO NOTHING RETURNING 1` — the same dedup pattern
// threshold-evaluator.service.ts uses against alert_state. The delivery
// service (Task 22) later stamps delivered_at once the alert is sent.

/**
 * The overage of a period that ended. PeriodCloseService writes this row together with the
 * overage itself, with the overage in `spent_credits`, and the reconcile sweep sends it.
 */
export const OVERAGE_CLOSED = 'OVERAGE_CLOSED';

@Entity({ name: 'credit_alert_state' })
export class CreditAlertState {
  @PrimaryColumn({ name: 'org_id', type: 'uuid' }) orgId!: string;
  @PrimaryColumn({ name: 'period_key', type: 'varchar', length: 32 }) periodKey!: string;
  @PrimaryColumn({ name: 'threshold_kind', type: 'varchar', length: 32 }) thresholdKind!: string;
  @CreateDateColumn({ name: 'fired_at', type: 'timestamptz' }) firedAt!: Date;
  /** When everybody had the email. */
  @Column({ name: 'delivered_at', type: 'timestamptz', nullable: true }) deliveredAt!: Date | null;
  /** Who has the email already. */
  @Column({ name: 'emailed_to', type: 'text', array: true, default: () => "'{}'" }) emailedTo!: string[];
  /** When a sweep last took it, as long as it is undelivered. */
  @Column({ name: 'swept_at', type: 'timestamptz', nullable: true }) sweptAt!: Date | null;
  /** When the webhook of the org took it, if the org has one. */
  @Column({ name: 'webhook_delivered_at', type: 'timestamptz', nullable: true }) webhookDeliveredAt!: Date | null;

  // TOK-BUG-011 residual: fire-time snapshot of the values evaluate() computed
  // when this threshold crossed. reconcileUndelivered() (Task 16) replays
  // these instead of re-querying CURRENT policy/spend — see
  // credit-threshold-evaluator.service.ts's own doc comment for why replaying
  // current state produced payloads that could be stale (a cap removed
  // between fire and reconcile shows "Cap: 0¢") or, worse, internally
  // inconsistent (percent — derived from the immutable threshold_kind — no
  // longer matching a freshly re-queried spentCredits/allotmentCredits pair).
  // Nullable: rows written before this column existed have no snapshot;
  // reconcileUndelivered() falls back to the old re-query behavior for those.
  @Column({ name: 'spent_credits', type: 'bigint', nullable: true, transformer: bigintTransformer }) spentCredits!: bigint | null;
  @Column({ name: 'allotment_credits', type: 'bigint', nullable: true, transformer: bigintTransformer }) allotmentCredits!: bigint | null;
}
