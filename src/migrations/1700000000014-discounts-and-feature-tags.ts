import { MigrationInterface, QueryRunner } from 'typeorm';

export class DiscountsAndFeatureTags1700000000014 implements MigrationInterface {
  name = 'DiscountsAndFeatureTags1700000000014';

  public async up(q: QueryRunner): Promise<void> {
    // 1. Feature-to-billing bridge columns on meters and org_fee_schedules.
    await q.query(`ALTER TABLE "meters" ADD COLUMN IF NOT EXISTS "feature_key" varchar(64) NULL`);
    await q.query(`CREATE INDEX IF NOT EXISTS "meters_feature_key_idx" ON "meters" ("feature_key") WHERE "feature_key" IS NOT NULL`);

    await q.query(`ALTER TABLE "org_fee_schedules" ADD COLUMN IF NOT EXISTS "feature_key" varchar(64) NULL`);
    await q.query(`CREATE INDEX IF NOT EXISTS "org_fee_schedules_feature_key_idx" ON "org_fee_schedules" ("feature_key") WHERE "feature_key" IS NOT NULL`);

    // 2. PostgreSQL enums for discounts.
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_type" AS ENUM ('PERCENTAGE', 'FIXED_AMOUNT', 'BONUS_UNITS', 'FIXED_UNIT_PRICE');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_scope_type" AS ENUM (
          'ALL_CHARGES',
          'ALL_METERS',
          'METER',
          'ALL_FEES',
          'FEE_SKU',
          'FEE_KIND',
          'ALL_LLM',
          'LLM_MODEL',
          'FEATURE_TAG',
          'CREDIT_OVERAGE'
        );
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_stacking_mode" AS ENUM ('STACKABLE', 'EXCLUSIVE', 'BEST_ONLY');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_compound_mode" AS ENUM ('COMPOUND', 'ADDITIVE');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_duration_type" AS ENUM ('FOREVER', 'FIXED_PERIODS', 'DATE_RANGE', 'ONE_TIME');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "discount_credit_impact" AS ENUM ('BILLING_ONLY', 'REDUCE_CREDITS');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "org_discount_status" AS ENUM ('ACTIVE', 'PAUSED', 'EXPIRED', 'REVOKED');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    // 3. Reusable discount catalog templates.
    await q.query(`
      CREATE TABLE IF NOT EXISTS "discounts" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "code" varchar(64) NOT NULL UNIQUE,
        "name" varchar(160) NOT NULL,
        "description" text NULL,
        "discount_type" "discount_type" NOT NULL,
        "percent_bps" integer NULL,
        "amount_cents" bigint NULL,
        "bonus_quantity_micro" bigint NULL,
        "override_unit_price_micro_cents" bigint NULL,
        "currency" varchar(8) NOT NULL DEFAULT 'USD',
        "scope_type" "discount_scope_type" NOT NULL,
        "scope_targets" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "max_discount_cents_per_period" bigint NULL,
        "max_total_discount_cents" bigint NULL,
        "min_subtotal_cents" bigint NULL,
        "stacking_mode" "discount_stacking_mode" NOT NULL DEFAULT 'STACKABLE',
        "compound_mode" "discount_compound_mode" NOT NULL DEFAULT 'COMPOUND',
        "apply_order" integer NOT NULL DEFAULT 30,
        "applies_to_custom_rates" boolean NOT NULL DEFAULT false,
        "credit_impact" "discount_credit_impact" NOT NULL DEFAULT 'BILLING_ONLY',
        "duration_type" "discount_duration_type" NOT NULL DEFAULT 'FOREVER',
        "duration_periods" integer NULL,
        "eligible_plan_slugs" text[] NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    // 4. Org-assigned discounts (snapshotted terms).
    await q.query(`
      CREATE TABLE IF NOT EXISTS "org_discounts" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "template_id" uuid NULL REFERENCES "discounts"("id") ON DELETE SET NULL,
        "plan_assignment_id" uuid NULL REFERENCES "org_plan_assignments"("id") ON DELETE SET NULL,
        "keep_on_plan_change" boolean NOT NULL DEFAULT false,
        "code" varchar(64) NULL,
        "name" varchar(160) NOT NULL,
        "description" text NULL,
        "discount_type" "discount_type" NOT NULL,
        "percent_bps" integer NULL,
        "amount_cents" bigint NULL,
        "bonus_quantity_micro" bigint NULL,
        "override_unit_price_micro_cents" bigint NULL,
        "currency" varchar(8) NOT NULL DEFAULT 'USD',
        "scope_type" "discount_scope_type" NOT NULL,
        "scope_targets" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "max_discount_cents_per_period" bigint NULL,
        "max_total_discount_cents" bigint NULL,
        "min_subtotal_cents" bigint NULL,
        "stacking_mode" "discount_stacking_mode" NOT NULL DEFAULT 'STACKABLE',
        "compound_mode" "discount_compound_mode" NOT NULL DEFAULT 'COMPOUND',
        "apply_order" integer NOT NULL DEFAULT 30,
        "applies_to_custom_rates" boolean NOT NULL DEFAULT false,
        "credit_impact" "discount_credit_impact" NOT NULL DEFAULT 'BILLING_ONLY',
        "duration_type" "discount_duration_type" NOT NULL DEFAULT 'FOREVER',
        "duration_periods" integer NULL,
        "effective_from" timestamptz NOT NULL DEFAULT now(),
        "effective_to" timestamptz NULL,
        "status" "org_discount_status" NOT NULL DEFAULT 'ACTIVE',
        "reason" text NULL,
        "external_ref" varchar(128) NULL,
        "created_by" varchar(128) NULL,
        "revoked_at" timestamptz NULL,
        "revoked_by" varchar(128) NULL,
        "revoked_reason" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX IF NOT EXISTS "org_discounts_org_status_idx" ON "org_discounts" ("org_id", "status")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "org_discounts_plan_assignment_idx" ON "org_discounts" ("plan_assignment_id") WHERE "plan_assignment_id" IS NOT NULL`);

    // 5. Immutable accounting ledger of discount applications per finalized billing submission.
    await q.query(`
      CREATE TABLE IF NOT EXISTS "org_discount_applications" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "org_discount_id" uuid NOT NULL REFERENCES "org_discounts"("id") ON DELETE CASCADE,
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "target_sku" varchar(128) NOT NULL,
        "gross_cents" bigint NOT NULL,
        "discount_cents" bigint NOT NULL,
        "net_cents" bigint NOT NULL,
        "submission_id" uuid NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "org_discount_apps_unique_idx" ON "org_discount_applications" ("org_discount_id", "period_start", "period_end", "target_sku")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "org_discount_apps_org_idx" ON "org_discount_applications" ("org_id", "period_start")`);

    // 6. Row-level security matching 1700000000013-row-level-security.ts.
    await q.query(`ALTER TABLE "discounts" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "discounts" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "discounts_select" ON "discounts"`);
    await q.query(`DROP POLICY IF EXISTS "discounts_write" ON "discounts"`);
    await q.query(`
      CREATE POLICY "discounts_select" ON "discounts"
      FOR SELECT
      USING (app_rls_is_admin() OR app_rls_scope() IN ('org', 'org_subtree'))
    `);
    await q.query(`
      CREATE POLICY "discounts_write" ON "discounts"
      FOR ALL
      USING (app_rls_is_admin())
      WITH CHECK (app_rls_is_admin())
    `);

    for (const tbl of ['org_discounts', 'org_discount_applications'] as const) {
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
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "org_discount_applications"`);
    await q.query(`DROP TABLE IF EXISTS "org_discounts"`);
    await q.query(`DROP TABLE IF EXISTS "discounts"`);
    await q.query(`DROP TYPE IF EXISTS "org_discount_status"`);
    await q.query(`DROP TYPE IF EXISTS "discount_credit_impact"`);
    await q.query(`DROP TYPE IF EXISTS "discount_duration_type"`);
    await q.query(`DROP TYPE IF EXISTS "discount_compound_mode"`);
    await q.query(`DROP TYPE IF EXISTS "discount_stacking_mode"`);
    await q.query(`DROP TYPE IF EXISTS "discount_scope_type"`);
    await q.query(`DROP TYPE IF EXISTS "discount_type"`);
    await q.query(`DROP INDEX IF EXISTS "org_fee_schedules_feature_key_idx"`);
    await q.query(`ALTER TABLE "org_fee_schedules" DROP COLUMN IF EXISTS "feature_key"`);
    await q.query(`DROP INDEX IF EXISTS "meters_feature_key_idx"`);
    await q.query(`ALTER TABLE "meters" DROP COLUMN IF EXISTS "feature_key"`);
  }
}
