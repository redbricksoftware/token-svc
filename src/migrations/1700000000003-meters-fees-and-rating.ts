import { MigrationInterface, QueryRunner } from 'typeorm';

export class MetersFeesAndRating1700000000003 implements MigrationInterface {
  name = 'MetersFeesAndRating1700000000003';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TYPE "meter_aggregation_type" AS ENUM ('SUM', 'COUNT', 'UNIQUE_COUNT', 'MAX', 'LAST', 'TIME_WEIGHTED')`,
    );
    await q.query(`CREATE TYPE "meter_event_source" AS ENUM ('API', 'MANUAL', 'SYSTEM')`);
    await q.query(`CREATE TYPE "pricing_model_type" AS ENUM ('PER_UNIT', 'GRADUATED', 'VOLUME', 'PACKAGE')`);
    await q.query(`CREATE TYPE "charge_kind" AS ENUM ('BASE_FEE', 'FLAT_FEE')`);
    await q.query(`CREATE TYPE "charge_cadence" AS ENUM ('ONE_TIME', 'MONTHLY', 'QUARTERLY', 'ANNUALLY')`);
    await q.query(`CREATE TYPE "meter_rate_card_status" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED')`);

    await q.query(`
      CREATE TABLE "meters" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" varchar(64) NOT NULL UNIQUE,
        "display_name" varchar(128) NOT NULL,
        "unit" varchar(64) NOT NULL,
        "aggregation" "meter_aggregation_type" NOT NULL,
        "description" text,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(`
      CREATE TABLE "meter_events" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
        "meter_id" uuid NOT NULL REFERENCES "meters"("id") ON DELETE RESTRICT,
        "occurred_at" timestamptz NOT NULL,
        "quantity_micro" bigint NOT NULL CHECK ("quantity_micro" >= 0),
        "subject_id" varchar(200),
        "source" "meter_event_source" NOT NULL DEFAULT 'API',
        "description" text,
        "actor_id" varchar(200),
        "dimensions" jsonb,
        "rated_cost_micro_cents" bigint,
        "rated_credits_micro" bigint,
        "billable" boolean NOT NULL DEFAULT true,
        "waived_reason" varchar(32),
        "idempotency_key" varchar(200),
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX "meter_events_idem_idx" ON "meter_events" ("org_id", "meter_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL`,
    );
    await q.query(`CREATE INDEX "meter_events_org_meter_time_idx" ON "meter_events" ("org_id", "meter_id", "occurred_at")`);
    await q.query(
      `CREATE INDEX "meter_events_org_meter_subject_time_idx" ON "meter_events" ("org_id", "meter_id", "subject_id", "occurred_at")`,
    );

    await q.query(`
      CREATE TABLE "meter_rate_cards" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "meter_id" uuid NOT NULL REFERENCES "meters"("id") ON DELETE CASCADE,
        "org_id" uuid REFERENCES "organizations"("id") ON DELETE CASCADE,
        "version" varchar(32) NOT NULL,
        "status" "meter_rate_card_status" NOT NULL DEFAULT 'DRAFT',
        "pricing_model" "pricing_model_type" NOT NULL,
        "currency" varchar(8) NOT NULL DEFAULT 'USD',
        "unit_price_micro_cents" bigint NOT NULL DEFAULT 0 CHECK ("unit_price_micro_cents" >= 0),
        "package_size_micro" bigint CHECK ("package_size_micro" IS NULL OR "package_size_micro" > 0),
        "tiers" jsonb,
        "effective_from" timestamptz NOT NULL DEFAULT now(),
        "published_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX "meter_rate_cards_published_org_uq" ON "meter_rate_cards" ("meter_id", "org_id") WHERE "status" = 'PUBLISHED' AND "org_id" IS NOT NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "meter_rate_cards_published_global_uq" ON "meter_rate_cards" ("meter_id") WHERE "status" = 'PUBLISHED' AND "org_id" IS NULL`,
    );

    await q.query(`
      CREATE TABLE "org_fee_schedules" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "kind" "charge_kind" NOT NULL,
        "cadence" "charge_cadence" NOT NULL,
        "sku" varchar(64) NOT NULL,
        "name" varchar(200) NOT NULL,
        "amount_cents" bigint NOT NULL CHECK ("amount_cents" >= 0),
        "currency" varchar(8) NOT NULL DEFAULT 'USD',
        "effective_from" timestamptz NOT NULL,
        "effective_to" timestamptz,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE INDEX "org_fee_schedules_org_active_idx" ON "org_fee_schedules" ("org_id", "is_active")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "org_fee_schedules_org_active_idx"`);
    await q.query(`DROP TABLE "org_fee_schedules"`);
    await q.query(`DROP INDEX "meter_rate_cards_published_global_uq"`);
    await q.query(`DROP INDEX "meter_rate_cards_published_org_uq"`);
    await q.query(`DROP TABLE "meter_rate_cards"`);
    await q.query(`DROP INDEX "meter_events_org_meter_subject_time_idx"`);
    await q.query(`DROP INDEX "meter_events_org_meter_time_idx"`);
    await q.query(`DROP INDEX "meter_events_idem_idx"`);
    await q.query(`DROP TABLE "meter_events"`);
    await q.query(`DROP TABLE "meters"`);
    await q.query(`DROP TYPE "meter_rate_card_status"`);
    await q.query(`DROP TYPE "charge_cadence"`);
    await q.query(`DROP TYPE "charge_kind"`);
    await q.query(`DROP TYPE "pricing_model_type"`);
    await q.query(`DROP TYPE "meter_event_source"`);
    await q.query(`DROP TYPE "meter_aggregation_type"`);
  }
}
