import { MigrationInterface, QueryRunner } from 'typeorm';

export class MeterCapsAndBillingTargets1700000000004 implements MigrationInterface {
  name = 'MeterCapsAndBillingTargets1700000000004';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "meter_cap_window" AS ENUM ('DAY', 'WEEK', 'MONTH', 'PERIOD')`);
    await q.query(`CREATE TYPE "billing_target_type" AS ENUM ('CSV_TEMPLATE', 'HTTP_MAPPED', 'STRIPE')`);
    await q.query(`CREATE TYPE "billing_target_cadence" AS ENUM ('MANUAL', 'DAILY', 'WEEKLY', 'MONTHLY')`);
    await q.query(`CREATE TYPE "billing_submission_status" AS ENUM ('PENDING', 'SUBMITTED', 'FAILED')`);

    await q.query(`
      CREATE TABLE "org_meter_caps" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "meter_slug" varchar(64) NOT NULL,
        "window" "meter_cap_window" NOT NULL,
        "dimension_key" varchar(128),
        "dimension_value" varchar(200),
        "soft_cap_micro" bigint CHECK ("soft_cap_micro" IS NULL OR "soft_cap_micro" >= 0),
        "hard_cap_micro" bigint CHECK ("hard_cap_micro" IS NULL OR "hard_cap_micro" >= 0),
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX "org_meter_caps_org_meter_idx" ON "org_meter_caps" ("org_id", "meter_slug")`);

    await q.query(`
      CREATE TABLE "billing_targets" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid REFERENCES "organizations"("id") ON DELETE CASCADE,
        "name" varchar(200) NOT NULL,
        "type" "billing_target_type" NOT NULL,
        "cadence" "billing_target_cadence" NOT NULL DEFAULT 'MANUAL',
        "is_active" boolean NOT NULL DEFAULT true,
        "config" jsonb NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX "billing_targets_org_active_idx" ON "billing_targets" ("org_id", "is_active")`);

    await q.query(`
      CREATE TABLE "billing_submissions" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "target_id" uuid NOT NULL REFERENCES "billing_targets"("id") ON DELETE CASCADE,
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "period_start" timestamptz NOT NULL,
        "period_end" timestamptz NOT NULL,
        "status" "billing_submission_status" NOT NULL DEFAULT 'PENDING',
        "attempts" integer NOT NULL DEFAULT 0,
        "external_ref" varchar(255),
        "total_cents" bigint NOT NULL DEFAULT 0,
        "line_count" integer NOT NULL DEFAULT 0,
        "output_preview" text,
        "last_error" text,
        "submitted_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX "billing_submissions_target_org_period_uq" ON "billing_submissions" ("target_id", "org_id", "period_start", "period_end")`,
    );
    await q.query(`CREATE INDEX "billing_submissions_status_idx" ON "billing_submissions" ("status", "created_at")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "billing_submissions_status_idx"`);
    await q.query(`DROP INDEX "billing_submissions_target_org_period_uq"`);
    await q.query(`DROP TABLE "billing_submissions"`);
    await q.query(`DROP INDEX "billing_targets_org_active_idx"`);
    await q.query(`DROP TABLE "billing_targets"`);
    await q.query(`DROP INDEX "org_meter_caps_org_meter_idx"`);
    await q.query(`DROP TABLE "org_meter_caps"`);
    await q.query(`DROP TYPE "billing_submission_status"`);
    await q.query(`DROP TYPE "billing_target_cadence"`);
    await q.query(`DROP TYPE "billing_target_type"`);
    await q.query(`DROP TYPE "meter_cap_window"`);
  }
}
