import { MigrationInterface, QueryRunner } from 'typeorm';

const STRICT_TENANT_TABLES = [
  'usage_rollups',
  'org_fee_schedules',
  'org_meter_caps',
  'org_plan_assignments',
  'org_credit_policy',
  'org_alert_configs',
  'alert_state',
  'alert_delivery_log',
  'credit_alert_state',
  'meter_alert_state',
  'webhook_deliveries',
  'billing_export_runs',
  'billing_submissions',
  'credit_grants',
  'credit_grant_draws',
  'credit_limit_changes',
  'credit_metering_changes',
  'credit_period_closes',
  'credit_reservations',
  'credit_overage',
] as const;

const BILLABLE_EVENT_TABLES = ['usage_events', 'meter_events'] as const;

const REFERENCE_CATALOG_TABLES = [
  'llms',
  'models',
  'model_prices',
  'credit_pricing',
  'credit_rate_cards',
  'meters',
  'plans',
  'feature_definitions',
] as const;

const ALL_RLS_TABLES = [
  ...STRICT_TENANT_TABLES,
  ...BILLABLE_EVENT_TABLES,
  'organizations',
  'org_hierarchy_closures',
  'org_encryption_keys',
  'meter_rate_cards',
  'billing_targets',
  'api_keys',
  'ai_settings',
  ...REFERENCE_CATALOG_TABLES,
] as const;

export class RowLevelSecurity1700000000013 implements MigrationInterface {
  name = 'RowLevelSecurity1700000000013';

  public async up(q: QueryRunner): Promise<void> {
    // 1. Denormalize org_id onto credit_grant_draws so its RLS policy needs no subquery join.
    await q.query(`ALTER TABLE "credit_grant_draws" ADD COLUMN IF NOT EXISTS "org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE CASCADE`);
    await q.query(`
      UPDATE "credit_grant_draws" d
      SET "org_id" = g."org_id"
      FROM "credit_grants" g
      WHERE d."grant_id" = g."id" AND d."org_id" IS NULL
    `);
    await q.query(`ALTER TABLE "credit_grant_draws" ALTER COLUMN "org_id" SET NOT NULL`);
    await q.query(`CREATE INDEX IF NOT EXISTS "credit_grant_draws_org_grant_idx" ON "credit_grant_draws" ("org_id", "grant_id")`);

    // 2. RLS helper functions (STABLE so PostgreSQL evaluates them cleanly once per statement).
    await q.query(`
      CREATE OR REPLACE FUNCTION app_rls_scope() RETURNS text
      LANGUAGE sql STABLE AS $$
        SELECT COALESCE(current_setting('app.scope', true), '')
      $$
    `);

    await q.query(`
      CREATE OR REPLACE FUNCTION app_rls_is_admin() RETURNS boolean
      LANGUAGE sql STABLE AS $$
        SELECT current_setting('app.scope', true) = 'admin'
      $$
    `);

    await q.query(`
      CREATE OR REPLACE FUNCTION app_rls_org_id() RETURNS uuid
      LANGUAGE sql STABLE AS $$
        SELECT CASE
          WHEN current_setting('app.scope', true) IN ('org', 'org_subtree')
          THEN NULLIF(current_setting('app.org_id', true), '')::uuid
          ELSE NULL
        END
      $$
    `);

    await q.query(`
      CREATE OR REPLACE FUNCTION app_rls_org_matches(p_org_id uuid) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = pg_catalog, public AS $$
        SELECT
          current_setting('app.scope', true) = 'admin'
          OR (current_setting('app.scope', true) = 'org' AND p_org_id = app_rls_org_id())
          OR (
            current_setting('app.scope', true) = 'org_subtree'
            AND EXISTS (
              SELECT 1 FROM "org_hierarchy_closures" c
              WHERE c."ancestor_org_id" = app_rls_org_id()
                AND c."descendant_org_id" = p_org_id
            )
          )
      $$
    `);

    // 3. Tightly scoped SECURITY DEFINER pre-auth lookup functions for api_keys.
    await q.query(`
      CREATE OR REPLACE FUNCTION auth_lookup_active_api_keys(p_digest text, p_prefix text)
      RETURNS SETOF "api_keys"
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = pg_catalog, public AS $$
        SELECT * FROM "api_keys"
        WHERE "revoked_at" IS NULL
          AND (
            "key_digest" = p_digest
            OR ("key_digest" IS NULL AND "key_prefix" = p_prefix)
          )
      $$
    `);

    await q.query(`
      CREATE OR REPLACE FUNCTION auth_touch_api_key_use(p_id uuid, p_digest text)
      RETURNS void
      LANGUAGE sql SECURITY DEFINER
      SET search_path = pg_catalog, public AS $$
        UPDATE "api_keys"
        SET "last_used_at" = now(),
            "key_digest" = COALESCE("key_digest", p_digest)
        WHERE "id" = p_id AND "revoked_at" IS NULL
      $$
    `);

    // 4. Strict tenant tables (20 tables).
    for (const tbl of STRICT_TENANT_TABLES) {
      await q.query(`ALTER TABLE "${tbl}" ENABLE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE "${tbl}" FORCE ROW LEVEL SECURITY`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_isolation" ON "${tbl}"`);
      await q.query(`
        CREATE POLICY "${tbl}_tenant_isolation" ON "${tbl}"
        FOR ALL
        USING (app_rls_org_matches("org_id"))
        WITH CHECK (app_rls_org_matches("org_id"))
      `);
    }

    // 5. Billable event tables (usage_events, meter_events): allow rolled-up billing_org_id reads
    //    while keeping writes strictly pinned to org_id.
    for (const tbl of BILLABLE_EVENT_TABLES) {
      await q.query(`ALTER TABLE "${tbl}" ENABLE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE "${tbl}" FORCE ROW LEVEL SECURITY`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_select" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_write" ON "${tbl}"`);
      await q.query(`
        CREATE POLICY "${tbl}_tenant_select" ON "${tbl}"
        FOR SELECT
        USING (
          app_rls_org_matches("org_id")
          OR (app_rls_scope() IN ('org', 'org_subtree') AND "billing_org_id" = app_rls_org_id())
        )
      `);
      await q.query(`
        CREATE POLICY "${tbl}_tenant_insert" ON "${tbl}"
        FOR INSERT
        WITH CHECK (app_rls_org_matches("org_id"))
      `);
      await q.query(`
        CREATE POLICY "${tbl}_tenant_update" ON "${tbl}"
        FOR UPDATE
        USING (app_rls_org_matches("org_id"))
        WITH CHECK (app_rls_org_matches("org_id"))
      `);
      await q.query(`
        CREATE POLICY "${tbl}_tenant_delete" ON "${tbl}"
        FOR DELETE
        USING (app_rls_org_matches("org_id"))
      `);
    }

    // 6. Tenant root: organizations.
    await q.query(`ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "organizations_select" ON "organizations"`);
    await q.query(`DROP POLICY IF EXISTS "organizations_write" ON "organizations"`);
    await q.query(`CREATE POLICY "organizations_select" ON "organizations" FOR SELECT USING (app_rls_org_matches("id"))`);
    await q.query(`
      CREATE POLICY "organizations_write" ON "organizations"
      FOR ALL
      USING (app_rls_is_admin() OR (app_rls_scope() = 'org_subtree' AND app_rls_org_matches("id")))
      WITH CHECK (app_rls_is_admin() OR (app_rls_scope() = 'org_subtree' AND app_rls_org_matches("id")))
    `);

    // 7. Closure table: org_hierarchy_closures.
    await q.query(`ALTER TABLE "org_hierarchy_closures" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "org_hierarchy_closures" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "org_hierarchy_closures_select" ON "org_hierarchy_closures"`);
    await q.query(`DROP POLICY IF EXISTS "org_hierarchy_closures_write" ON "org_hierarchy_closures"`);
    await q.query(`
      CREATE POLICY "org_hierarchy_closures_select" ON "org_hierarchy_closures"
      FOR SELECT
      USING (app_rls_is_admin() OR app_rls_org_matches("descendant_org_id") OR "ancestor_org_id" = app_rls_org_id())
    `);
    await q.query(`
      CREATE POLICY "org_hierarchy_closures_write" ON "org_hierarchy_closures"
      FOR ALL
      USING (app_rls_is_admin() OR (app_rls_scope() = 'org_subtree' AND app_rls_org_matches("ancestor_org_id")))
      WITH CHECK (app_rls_is_admin() OR (app_rls_scope() = 'org_subtree' AND app_rls_org_matches("ancestor_org_id")))
    `);

    // 8. Per-tenant encryption keys.
    await q.query(`ALTER TABLE "org_encryption_keys" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "org_encryption_keys" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "org_encryption_keys_select" ON "org_encryption_keys"`);
    await q.query(`DROP POLICY IF EXISTS "org_encryption_keys_write" ON "org_encryption_keys"`);
    await q.query(`CREATE POLICY "org_encryption_keys_select" ON "org_encryption_keys" FOR SELECT USING (app_rls_org_matches("org_id"))`);
    await q.query(`
      CREATE POLICY "org_encryption_keys_write" ON "org_encryption_keys"
      FOR ALL
      USING (app_rls_is_admin() OR app_rls_org_matches("org_id"))
      WITH CHECK (app_rls_is_admin() OR app_rls_org_matches("org_id"))
    `);

    // 9. Hybrid nullable org_id tables.
    await q.query(`ALTER TABLE "meter_rate_cards" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "meter_rate_cards" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "meter_rate_cards_select" ON "meter_rate_cards"`);
    await q.query(`DROP POLICY IF EXISTS "meter_rate_cards_write" ON "meter_rate_cards"`);
    await q.query(`
      CREATE POLICY "meter_rate_cards_select" ON "meter_rate_cards"
      FOR SELECT
      USING (app_rls_is_admin() OR (app_rls_org_id() IS NOT NULL AND ("org_id" IS NULL OR app_rls_org_matches("org_id"))))
    `);
    await q.query(`
      CREATE POLICY "meter_rate_cards_write" ON "meter_rate_cards"
      FOR ALL
      USING (app_rls_is_admin())
      WITH CHECK (app_rls_is_admin())
    `);

    // billing_targets: global (org_id IS NULL) credentials strictly admin-only!
    await q.query(`ALTER TABLE "billing_targets" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "billing_targets" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "billing_targets_policy" ON "billing_targets"`);
    await q.query(`
      CREATE POLICY "billing_targets_policy" ON "billing_targets"
      FOR ALL
      USING (app_rls_is_admin() OR ("org_id" IS NOT NULL AND app_rls_scope() = 'org_subtree' AND app_rls_org_matches("org_id")))
      WITH CHECK (app_rls_is_admin() OR ("org_id" IS NOT NULL AND app_rls_scope() = 'org_subtree' AND app_rls_org_matches("org_id")))
    `);

    // 10. api_keys: pre-auth reads go through SECURITY DEFINER functions only.
    await q.query(`ALTER TABLE "api_keys" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "api_keys" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "api_keys_policy" ON "api_keys"`);
    await q.query(`
      CREATE POLICY "api_keys_policy" ON "api_keys"
      FOR ALL
      USING (app_rls_is_admin() OR ("scope" = 'org' AND "org_id" IS NOT NULL AND app_rls_scope() = 'org_subtree' AND app_rls_org_matches("org_id")))
      WITH CHECK (app_rls_is_admin() OR ("scope" = 'org' AND "org_id" IS NOT NULL AND app_rls_scope() = 'org_subtree' AND app_rls_org_matches("org_id")))
    `);

    // 11. ai_settings: strictly admin-only (contains encrypted BYOK LLM keys).
    await q.query(`ALTER TABLE "ai_settings" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "ai_settings" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "ai_settings_admin_only" ON "ai_settings"`);
    await q.query(`
      CREATE POLICY "ai_settings_admin_only" ON "ai_settings"
      FOR ALL
      USING (app_rls_is_admin())
      WITH CHECK (app_rls_is_admin())
    `);

    // 12. Public/reference catalog tables: world-readable, admin-only writes.
    for (const tbl of REFERENCE_CATALOG_TABLES) {
      await q.query(`ALTER TABLE "${tbl}" ENABLE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE "${tbl}" FORCE ROW LEVEL SECURITY`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_read" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_write" ON "${tbl}"`);
      await q.query(`CREATE POLICY "${tbl}_read" ON "${tbl}" FOR SELECT USING (true)`);
      await q.query(`
        CREATE POLICY "${tbl}_write" ON "${tbl}"
        FOR ALL
        USING (app_rls_is_admin())
        WITH CHECK (app_rls_is_admin())
      `);
    }

    // 13. Grant least-privilege runtime access to token_svc_app role if present.
    await q.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'token_svc_app') THEN
          GRANT USAGE ON SCHEMA public TO token_svc_app;
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO token_svc_app;
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO token_svc_app;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO token_svc_app;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO token_svc_app;
          GRANT EXECUTE ON FUNCTION app_rls_scope() TO token_svc_app;
          GRANT EXECUTE ON FUNCTION app_rls_is_admin() TO token_svc_app;
          GRANT EXECUTE ON FUNCTION app_rls_org_id() TO token_svc_app;
          GRANT EXECUTE ON FUNCTION app_rls_org_matches(uuid) TO token_svc_app;
          GRANT EXECUTE ON FUNCTION auth_lookup_active_api_keys(text, text) TO token_svc_app;
          GRANT EXECUTE ON FUNCTION auth_touch_api_key_use(uuid, text) TO token_svc_app;
        END IF;
      END
      $$;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const tbl of ALL_RLS_TABLES) {
      await q.query(`ALTER TABLE "${tbl}" NO FORCE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE "${tbl}" DISABLE ROW LEVEL SECURITY`);
    }
    for (const tbl of STRICT_TENANT_TABLES) {
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_isolation" ON "${tbl}"`);
    }
    for (const tbl of BILLABLE_EVENT_TABLES) {
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_select" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_insert" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_update" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_tenant_delete" ON "${tbl}"`);
    }
    await q.query(`DROP POLICY IF EXISTS "organizations_select" ON "organizations"`);
    await q.query(`DROP POLICY IF EXISTS "organizations_write" ON "organizations"`);
    await q.query(`DROP POLICY IF EXISTS "org_hierarchy_closures_select" ON "org_hierarchy_closures"`);
    await q.query(`DROP POLICY IF EXISTS "org_hierarchy_closures_write" ON "org_hierarchy_closures"`);
    await q.query(`DROP POLICY IF EXISTS "org_encryption_keys_select" ON "org_encryption_keys"`);
    await q.query(`DROP POLICY IF EXISTS "org_encryption_keys_write" ON "org_encryption_keys"`);
    await q.query(`DROP POLICY IF EXISTS "meter_rate_cards_select" ON "meter_rate_cards"`);
    await q.query(`DROP POLICY IF EXISTS "meter_rate_cards_write" ON "meter_rate_cards"`);
    await q.query(`DROP POLICY IF EXISTS "billing_targets_policy" ON "billing_targets"`);
    await q.query(`DROP POLICY IF EXISTS "api_keys_policy" ON "api_keys"`);
    await q.query(`DROP POLICY IF EXISTS "ai_settings_admin_only" ON "ai_settings"`);
    for (const tbl of REFERENCE_CATALOG_TABLES) {
      await q.query(`DROP POLICY IF EXISTS "${tbl}_read" ON "${tbl}"`);
      await q.query(`DROP POLICY IF EXISTS "${tbl}_write" ON "${tbl}"`);
    }

    await q.query(`DROP FUNCTION IF EXISTS auth_touch_api_key_use(uuid, text)`);
    await q.query(`DROP FUNCTION IF EXISTS auth_lookup_active_api_keys(text, text)`);
    await q.query(`DROP FUNCTION IF EXISTS app_rls_org_matches(uuid)`);
    await q.query(`DROP FUNCTION IF EXISTS app_rls_org_id()`);
    await q.query(`DROP FUNCTION IF EXISTS app_rls_is_admin()`);
    await q.query(`DROP FUNCTION IF EXISTS app_rls_scope()`);

    await q.query(`DROP INDEX IF EXISTS "credit_grant_draws_org_grant_idx"`);
    await q.query(`ALTER TABLE "credit_grant_draws" DROP COLUMN IF EXISTS "org_id"`);
  }
}
