/**
 * Truncates tables that e2e tests seed so each run starts clean.
 *
 * This helper is designed for use with the testcontainers setup in
 * global-setup.ts — the DB URL is already in process.env.DATABASE_URL
 * by the time this runs (injected by setup-env.ts setupFiles).
 *
 * Called with no arguments; builds its own short-lived DataSource.
 */
import { DataSource } from 'typeorm';

export async function ensureCleanDb(): Promise<void> {
  const ds = new DataSource({
    type: 'postgres',
    url: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
  });
  await ds.initialize();
  try {
    // Truncate only TENANT/run data. The catalog tables (llms, models,
    // model_prices) are reference data seeded by migrations in global-setup and
    // are expected to be present by every spec (usage-happy-path lists seeded
    // anthropic models; billing-export joins seeded model_prices). Truncating
    // them here wiped the seed and made those specs fail with an empty catalog.
    // The cross-org-cost spec seeds its own isolated `test-llm`/`test-model`
    // rows via seedModelPrice (ON CONFLICT DO NOTHING), so it does not need the
    // catalog cleared.
    // Order matters: leaf tables first to avoid FK violations.
    //
    // `org_budget_configs` is deliberately absent: the cents budget dimension was
    // retired and migration 1781120000000-drop-cents-budget-dimension DROPs that
    // table, so naming it here made this TRUNCATE fail with "relation ... does not
    // exist" and took every e2e suite that calls this helper down in beforeAll.
    await ds.query(`
      TRUNCATE TABLE
        usage_events,
        usage_rollups,
        credit_pricing,
        credit_rate_cards,
        billing_submissions,
        billing_targets,
        meter_alert_state,
        webhook_deliveries,
        org_plan_assignments,
        plans,
        org_meter_caps,
        org_fee_schedules,
        meter_rate_cards,
        meter_events,
        meters,
        alert_delivery_log,
        org_alert_configs,
        ai_settings,
        api_keys,
        organizations
      RESTART IDENTITY CASCADE
    `);
  } finally {
    await ds.destroy();
  }
}
