import { MigrationInterface, QueryRunner } from 'typeorm';

export class OrgHierarchyAndErpBilling1700000000011 implements MigrationInterface {
  name = 'OrgHierarchyAndErpBilling1700000000011';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "org_billing_mode" AS ENUM ('INDEPENDENT', 'ROLL_UP_TO_PARENT')`);
    await q.query(`CREATE TYPE "org_credit_pool_mode" AS ENUM ('ISOLATED', 'SHARED_WITH_PARENT')`);
    await q.query(`CREATE TYPE "credit_outage_policy" AS ENUM ('FAIL_CLOSED', 'FAIL_OPEN_CAPPED', 'FAIL_OPEN')`);

    // Hierarchy, billing ownership, credit pool ownership, and ERP/finance metadata on organizations.
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "parent_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "root_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "depth" integer NOT NULL DEFAULT 0 CHECK ("depth" >= 0)`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "billing_mode" "org_billing_mode" NOT NULL DEFAULT 'INDEPENDENT'`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "billing_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "credit_pool_mode" "org_credit_pool_mode" NOT NULL DEFAULT 'ISOLATED'`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "credit_pool_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "erp_entity_code" text NULL`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "cost_center_code" text NULL`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "external_billing_id" text NULL`);

    await q.query(`
      UPDATE "organizations"
      SET "root_org_id" = "id",
          "billing_org_id" = "id",
          "credit_pool_org_id" = "id"
      WHERE "root_org_id" IS NULL
         OR "billing_org_id" IS NULL
         OR "credit_pool_org_id" IS NULL
    `);

    await q.query(`ALTER TABLE "organizations" ALTER COLUMN "root_org_id" SET NOT NULL`);
    await q.query(`ALTER TABLE "organizations" ALTER COLUMN "billing_org_id" SET NOT NULL`);
    await q.query(`ALTER TABLE "organizations" ALTER COLUMN "credit_pool_org_id" SET NOT NULL`);

    await q.query(`CREATE INDEX "organizations_parent_idx" ON "organizations" ("parent_org_id")`);
    await q.query(`CREATE INDEX "organizations_root_idx" ON "organizations" ("root_org_id")`);
    await q.query(`CREATE INDEX "organizations_billing_org_idx" ON "organizations" ("billing_org_id")`);
    await q.query(`CREATE INDEX "organizations_credit_pool_org_idx" ON "organizations" ("credit_pool_org_id")`);
    await q.query(`CREATE INDEX "organizations_erp_entity_idx" ON "organizations" ("erp_entity_code") WHERE "erp_entity_code" IS NOT NULL`);

    // Closure table supporting O(1)-recursion N-level rollups and fast RLS subtree checks.
    await q.query(`
      CREATE TABLE "org_hierarchy_closures" (
        "ancestor_org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "descendant_org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "depth" integer NOT NULL CHECK ("depth" >= 0),
        PRIMARY KEY ("ancestor_org_id", "descendant_org_id")
      )
    `);
    await q.query(`CREATE INDEX "org_hierarchy_closures_desc_idx" ON "org_hierarchy_closures" ("descendant_org_id", "ancestor_org_id")`);
    await q.query(`
      INSERT INTO "org_hierarchy_closures" ("ancestor_org_id", "descendant_org_id", "depth")
      SELECT "id", "id", 0 FROM "organizations"
      ON CONFLICT DO NOTHING
    `);

    // Immutable historical billing attribution snapshot on usage_events and meter_events.
    await q.query(`ALTER TABLE "usage_events" ADD COLUMN "billing_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`UPDATE "usage_events" SET "billing_org_id" = "org_id" WHERE "billing_org_id" IS NULL`);
    await q.query(`ALTER TABLE "usage_events" ALTER COLUMN "billing_org_id" SET NOT NULL`);
    await q.query(`CREATE INDEX "usage_events_billing_org_time_idx" ON "usage_events" ("billing_org_id", "occurred_at")`);

    await q.query(`ALTER TABLE "meter_events" ADD COLUMN "billing_org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE RESTRICT`);
    await q.query(`UPDATE "meter_events" SET "billing_org_id" = "org_id" WHERE "billing_org_id" IS NULL`);
    await q.query(`ALTER TABLE "meter_events" ALTER COLUMN "billing_org_id" SET NOT NULL`);
    await q.query(`CREATE INDEX "meter_events_billing_org_time_idx" ON "meter_events" ("billing_org_id", "occurred_at")`);

    // Outage policy and degraded cap on org_credit_policy for SDK credit gate negotiation.
    await q.query(`ALTER TABLE "org_credit_policy" ADD COLUMN "outage_policy" "credit_outage_policy" NOT NULL DEFAULT 'FAIL_CLOSED'`);
    await q.query(`ALTER TABLE "org_credit_policy" ADD COLUMN "degraded_cap_credits_micro" bigint NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "org_credit_policy" DROP COLUMN IF EXISTS "degraded_cap_credits_micro"`);
    await q.query(`ALTER TABLE "org_credit_policy" DROP COLUMN IF EXISTS "outage_policy"`);

    await q.query(`DROP INDEX IF EXISTS "meter_events_billing_org_time_idx"`);
    await q.query(`ALTER TABLE "meter_events" DROP COLUMN IF EXISTS "billing_org_id"`);

    await q.query(`DROP INDEX IF EXISTS "usage_events_billing_org_time_idx"`);
    await q.query(`ALTER TABLE "usage_events" DROP COLUMN IF EXISTS "billing_org_id"`);

    await q.query(`DROP TABLE IF EXISTS "org_hierarchy_closures"`);

    await q.query(`DROP INDEX IF EXISTS "organizations_erp_entity_idx"`);
    await q.query(`DROP INDEX IF EXISTS "organizations_credit_pool_org_idx"`);
    await q.query(`DROP INDEX IF EXISTS "organizations_billing_org_idx"`);
    await q.query(`DROP INDEX IF EXISTS "organizations_root_idx"`);
    await q.query(`DROP INDEX IF EXISTS "organizations_parent_idx"`);

    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "external_billing_id"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "cost_center_code"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "erp_entity_code"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "credit_pool_org_id"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "credit_pool_mode"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "billing_org_id"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "billing_mode"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "depth"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "root_org_id"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "parent_org_id"`);

    await q.query(`DROP TYPE IF EXISTS "credit_outage_policy"`);
    await q.query(`DROP TYPE IF EXISTS "org_credit_pool_mode"`);
    await q.query(`DROP TYPE IF EXISTS "org_billing_mode"`);
  }
}
