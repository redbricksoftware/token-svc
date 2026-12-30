import type { DataSource } from 'typeorm';

// Rows of the alert states are never deleted, so a sweep looks only at recent ones, and at a bounded number.
const MAX_AGE_DAYS = 35;
export const SWEEP_BATCH_SIZE = 500;

const KEYS = {
  credit_alert_state: ['org_id', 'period_key', 'threshold_kind'],
  meter_alert_state: ['org_id', 'cap_id', 'window_key', 'threshold_kind'],
} as const;

/**
 * The next undelivered alerts, those first that no sweep has taken yet, then those whose turn is
 * longest ago. They go to the back of the line right away, whatever becomes of them, so alerts that
 * always fail take their turns and do not hold up the others.
 */
export function takeUndelivered<T>(ds: DataSource, table: keyof typeof KEYS): Promise<T[]> {
  return ds.query<T[]>(
    `WITH due AS (
       SELECT * FROM ${table}
        WHERE delivered_at IS NULL AND fired_at >= now() - interval '${MAX_AGE_DAYS} days'
        ORDER BY swept_at NULLS FIRST, fired_at
        LIMIT ${SWEEP_BATCH_SIZE}
     ), taken AS (
       UPDATE ${table} s SET swept_at = now() FROM due WHERE ${KEYS[table].map((k) => `s.${k} = due.${k}`).join(' AND ')}
     )
     SELECT * FROM due ORDER BY swept_at NULLS FIRST, fired_at`,
  );
}
