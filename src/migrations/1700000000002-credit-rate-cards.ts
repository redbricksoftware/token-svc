import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreditRateCards1700000000002 implements MigrationInterface {
  name = 'CreditRateCards1700000000002';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "credit_rate_card_status" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED')`);

    await q.query(`
      CREATE TABLE "credit_rate_cards" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" varchar(64) NOT NULL,
        "version" varchar(16) NOT NULL,
        "status" "credit_rate_card_status" NOT NULL DEFAULT 'DRAFT',
        "llm_slug" varchar(64) NOT NULL,
        "model_slug" varchar(128) NOT NULL,
        "in_per_credit" integer NOT NULL CHECK ("in_per_credit" > 0),
        "out_per_credit" integer NOT NULL CHECK ("out_per_credit" > 0),
        "cache_read_per_credit" integer NOT NULL CHECK ("cache_read_per_credit" > 0),
        "cache_write_per_credit" integer NOT NULL CHECK ("cache_write_per_credit" > 0),
        "margin_target_bps" integer NOT NULL DEFAULT 15000,
        "margin_floor_bps" integer NOT NULL DEFAULT 12000 CHECK ("margin_floor_bps" >= 0),
        "computed_blended_margin_bps" integer,
        "model_price_id_at_publish" uuid,
        "rate_change_note" text,
        "published_at" timestamptz,
        "published_by" varchar(200),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "revision" integer NOT NULL DEFAULT 1,
        CONSTRAINT "credit_rate_cards_margin_target_ge_floor_chk" CHECK ("margin_target_bps" >= "margin_floor_bps"),
        CONSTRAINT "credit_rate_cards_slug_version_uq" UNIQUE ("slug", "version")
      )
    `);

    await q.query(`CREATE UNIQUE INDEX "credit_rate_cards_slug_published_uq" ON "credit_rate_cards" ("slug") WHERE "status" = 'PUBLISHED'`);
    await q.query(`CREATE INDEX "credit_rate_cards_model_status_idx" ON "credit_rate_cards" ("llm_slug", "model_slug", "status")`);

    await q.query(`ALTER TABLE "usage_events" ADD COLUMN "credit_rate_card_id" uuid REFERENCES "credit_rate_cards"("id") ON DELETE SET NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "usage_events" DROP COLUMN "credit_rate_card_id"`);
    await q.query(`DROP INDEX "credit_rate_cards_model_status_idx"`);
    await q.query(`DROP INDEX "credit_rate_cards_slug_published_uq"`);
    await q.query(`DROP TABLE "credit_rate_cards"`);
    await q.query(`DROP TYPE "credit_rate_card_status"`);
  }
}
