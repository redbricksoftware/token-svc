import { MigrationInterface, QueryRunner } from 'typeorm';

export class PlansEntitlementsAndRateCardTerms1700000000007 implements MigrationInterface {
  name = 'PlansEntitlementsAndRateCardTerms1700000000007';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "meter_rate_cards" ADD COLUMN IF NOT EXISTS "included_quantity_micro" bigint NOT NULL DEFAULT 0`,
    );
    await q.query(
      `ALTER TABLE "meter_rate_cards" ADD COLUMN IF NOT EXISTS "minimum_charge_cents" bigint NULL`,
    );
    await q.query(
      `ALTER TABLE "meter_rate_cards" ADD COLUMN IF NOT EXISTS "maximum_charge_cents" bigint NULL`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "plans" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" varchar(64) NOT NULL UNIQUE,
        "name" varchar(160) NOT NULL,
        "description" text NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "credit_policy_defaults" jsonb NULL,
        "fee_defaults" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "meter_cap_defaults" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "entitlements" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "org_plan_assignments" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "plan_id" uuid NOT NULL REFERENCES "plans"("id") ON DELETE RESTRICT,
        "effective_from" timestamptz NOT NULL DEFAULT now(),
        "effective_to" timestamptz NULL,
        "entitlement_overrides" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "org_plan_assignments_one_active_idx" ON "org_plan_assignments" ("org_id") WHERE "is_active" = true`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "org_plan_assignments_plan_active_idx" ON "org_plan_assignments" ("plan_id", "is_active")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "org_plan_assignments_plan_active_idx"`);
    await q.query(`DROP INDEX IF EXISTS "org_plan_assignments_one_active_idx"`);
    await q.query(`DROP TABLE IF EXISTS "org_plan_assignments"`);
    await q.query(`DROP TABLE IF EXISTS "plans"`);
    await q.query(`ALTER TABLE "meter_rate_cards" DROP COLUMN IF EXISTS "maximum_charge_cents"`);
    await q.query(`ALTER TABLE "meter_rate_cards" DROP COLUMN IF EXISTS "minimum_charge_cents"`);
    await q.query(`ALTER TABLE "meter_rate_cards" DROP COLUMN IF EXISTS "included_quantity_micro"`);
  }
}
