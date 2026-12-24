import type { EntityManager } from 'typeorm';
import type { BillingWebhookLateUsage, BillingWebhookNotBilled, BillingWebhookPayload } from '../dto/billing-webhook-payload.dto.js';
import type { BillingExportRun } from '../entities/billing-export-run.entity.js';
import { BREAKDOWN_COLUMNS, BREAKDOWN_GROUP, BREAKDOWN_JOINS, mapBreakdownRows, type BreakdownRow } from './breakdown-query.js';

/** How many past months the cron looks at for an export that was never made. */
export const CATCH_UP_MONTHS = 3;

/** Usage from before this gets no export of its own month any more. */
const catchUpStart = (periodStart: Date): Date => new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() - CATCH_UP_MONTHS + 1, 1));

/**
 * An event (`ue`) of the org $1 that is in no export and goes into the next one: its month has an
 * export (`r`), or is from before $2 and will never have one. (token-svc-928-06) If the version
 * before made that export, it is not known yet which events it took. (`adoptOldRuns`)
 */
const WAITS_FOR_NEXT_EXPORT_SQL = `
  ue.org_id = $1 AND ue.billing_export_run_id IS NULL AND COALESCE(
    (SELECT bool_and(r.built_hash IS NOT DISTINCT FROM r.payload_hash) FROM billing_export_runs r WHERE r.org_id = ue.org_id AND ue.occurred_at >= r.period_start AND ue.occurred_at < r.period_end),
    ue.occurred_at < $2)`;

/** $3 = run. It is a row already, so its own month is one of those. */
const CLAIM_SQL = `UPDATE usage_events ue SET billing_export_run_id = $3 WHERE ${WAITS_FOR_NEXT_EXPORT_SQL}`;

/** Whether the version before D97 wrote the export: it knows neither `built_hash` nor which events it took. */
export const isOldRun = (run: Pick<BillingExportRun, 'payloadHash' | 'builtHash'>): boolean => run.builtHash !== run.payloadHash;

/**
 * Gives the exports that the version before made on this schema, during a roll-out or after
 * the code alone was rolled back, the events they were made of: all of the month that were
 * there, so those that were recorded first. Before anything of the org is claimed, or the
 * next export charges the month again. (token-svc-928-03) If it sent again what this version
 * had made, then without the late usage, which is free for the next export.
 *
 * Until the transaction ends, that version can send nothing of the org again: see the trigger
 * refuse_usage_exported_twice.
 */
export async function adoptOldRuns(em: EntityManager, orgId: string): Promise<void> {
  await em.query(`SELECT pg_advisory_xact_lock(hashtextextended('billing-export:' || $1, 0))`, [orgId]);
  const old: Array<{ id: string }> = await em.query(`SELECT id FROM billing_export_runs WHERE org_id = $1 AND built_hash IS DISTINCT FROM payload_hash ORDER BY id FOR UPDATE`, [orgId]);
  if (old.length === 0) return;
  const ids = [old.map((r) => r.id)];
  await em.query(`UPDATE usage_events e SET billing_export_run_id = NULL FROM billing_export_runs r WHERE r.id = ANY($1) AND e.billing_export_run_id = r.id AND (e.occurred_at < r.period_start OR e.occurred_at >= r.period_end)`, ids);
  await em.query(
    `UPDATE usage_events e SET billing_export_run_id = own.run_id
       FROM (SELECT e.id, r.id AS run_id, r.event_count, row_number() OVER (PARTITION BY r.id ORDER BY e.created_at, e.id) AS n
               FROM billing_export_runs r
               JOIN usage_events e ON e.org_id = r.org_id AND e.occurred_at >= r.period_start AND e.occurred_at < r.period_end
              WHERE r.id = ANY($1)) own
      WHERE own.id = e.id AND own.n <= own.event_count AND e.billing_export_run_id IS NULL`,
    ids,
  );
  await em.query(`UPDATE billing_export_runs SET late_json = NULL, not_billed_json = NULL, built_hash = payload_hash WHERE id = ANY($1)`, ids);
}

/** Whether there is usage to pay that waits for the next export, that of `periodStart`. */
export async function hasLateUsage(em: EntityManager, orgId: string, periodStart: Date): Promise<boolean> {
  await adoptOldRuns(em, orgId);
  const [{ present }]: Array<{ present: boolean }> = await em.query(`SELECT EXISTS(SELECT 1 FROM usage_events ue WHERE (${NOT_BILLED_KIND_SQL}) IS NULL AND ${WAITS_FOR_NEXT_EXPORT_SQL}) AS present`, [orgId, catchUpStart(periodStart)]);
  return present;
}

/**
 * Null for usage to pay (`ue`). What is charged in credits is not to be paid in money as well,
 * also when it was too little for a credit. (D108) Waived is all that is free for the org,
 * whatever our reason. (D101)
 */
export const NOT_BILLED_KIND_SQL = `CASE
  WHEN ue.billable AND ue.credits_charged_micro > 0 THEN 'credits'
  WHEN ue.billable THEN NULL
  WHEN ue.waived_reason = 'BYO' THEN 'own_key' ELSE 'waived' END`;

const CONTENTS_SQL = `
  SELECT to_char(ue.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, ${NOT_BILLED_KIND_SQL} AS not_billed, COUNT(*)::text AS event_count, ${BREAKDOWN_COLUMNS}
    FROM usage_events ue ${BREAKDOWN_JOINS}
   WHERE ue.billing_export_run_id = $1
   GROUP BY 1, 2, ${BREAKDOWN_GROUP}
   ORDER BY 1, 2, llm_slug, model_slug`;

type ContentsRow = BreakdownRow & { month: string; event_count: string; not_billed: BillingWebhookNotBilled['kind'] | null };

export type RunContents = Pick<BillingExportRun, 'totalCostCents' | 'eventCount' | 'breakdownJson' | 'lateJson' | 'notBilledJson'>;

const sum = (values: string[]): bigint => values.reduce((total, v) => total + BigInt(v), 0n);
const totalOf = (rows: ContentsRow[]): bigint => sum(rows.map((r) => r.cost_cents));
const countOf = (rows: ContentsRow[]): bigint => sum(rows.map((r) => r.event_count));

/**
 * Fixes what a new export is made of: the usage of its month, and what was recorded for an
 * earlier one after that was exported. Each event is in one export only, whatever is
 * recorded, exported or sent again afterwards.
 */
export async function claimRunContents(em: EntityManager, run: Pick<BillingExportRun, 'id' | 'orgId' | 'periodStart'>): Promise<RunContents> {
  await em.query(CLAIM_SQL, [run.orgId, catchUpStart(run.periodStart), run.id]);
  const rows: ContentsRow[] = await em.query(CONTENTS_SQL, [run.id]);
  const toPay = rows.filter((r) => r.not_billed === null);
  const ofMonth = (month: string) => {
    const own = toPay.filter((r) => r.month === month);
    return { totalCents: totalOf(own).toString(), eventCount: countOf(own).toString(), breakdownByModel: mapBreakdownRows(own) };
  };
  const notBilledOf = (month: string): BillingWebhookNotBilled[] =>
    (['credits', 'own_key', 'waived'] as const).flatMap((kind) => {
      const own = rows.filter((r) => r.month === month && r.not_billed === kind);
      const unknown = sum(own.map((r) => r.unknown_cost_events));
      return own.length === 0 ? [] : [{ kind, costCents: totalOf(own).toString(), eventCount: countOf(own).toString(), ...(unknown > 0n ? { unknownCostEventCount: unknown.toString() } : {}) }];
    });

  const month = run.periodStart.toISOString().slice(0, 7);
  const late: BillingWebhookLateUsage[] = [...new Set(rows.map((r) => r.month))]
    .filter((m) => m !== month)
    .map((m) => {
      const notBilled = notBilledOf(m);
      return { month: m, ...ofMonth(m), ...(notBilled.length > 0 ? { notBilled } : {}) };
    });
  return {
    totalCostCents: totalOf(toPay),
    eventCount: countOf(toPay),
    breakdownJson: ofMonth(month).breakdownByModel,
    lateJson: late.length > 0 ? late : null,
    notBilledJson: notBilledOf(month),
  };
}

/** What the org gets. Built the same way for the hash and for each delivery. */
export function payloadOf(run: RunContents & Pick<BillingExportRun, 'orgId' | 'periodStart' | 'periodEnd'>, currency: string, lineItemsUrl: string): BillingWebhookPayload {
  return {
    orgId: run.orgId,
    currency,
    period: { start: run.periodStart.toISOString(), end: run.periodEnd.toISOString() },
    totalCents: run.totalCostCents.toString(),
    eventCount: run.eventCount.toString(),
    breakdownByModel: run.breakdownJson ?? [],
    ...(run.lateJson ? { lateUsage: run.lateJson } : {}),
    ...(run.notBilledJson?.length ? { notBilled: run.notBilledJson } : {}),
    lineItemsUrl,
  };
}
