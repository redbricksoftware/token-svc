import { MigrationInterface, QueryRunner } from 'typeorm';

export class CapAlertsAndWebhookDeliveries1700000000005 implements MigrationInterface {
  name = 'CapAlertsAndWebhookDeliveries1700000000005';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "alert_event_filter" text[]`);
    await q.query(`ALTER TABLE "org_meter_caps" ADD COLUMN "threshold_percents" integer[] NOT NULL DEFAULT '{}'`);
    await q.query(`ALTER TABLE "org_meter_caps" ADD COLUMN "enforce_hard_cap" boolean NOT NULL DEFAULT false`);

    await q.query(`
      CREATE TABLE "meter_alert_state" (
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "cap_id" uuid NOT NULL REFERENCES "org_meter_caps"("id") ON DELETE CASCADE,
        "window_key" varchar(32) NOT NULL,
        "threshold_kind" varchar(32) NOT NULL,
        "meter_slug" varchar(64) NOT NULL,
        "used_micro" bigint NOT NULL,
        "limit_micro" bigint NOT NULL,
        "fired_at" timestamptz NOT NULL DEFAULT now(),
        "webhook_delivered_at" timestamptz,
        "delivered_at" timestamptz,
        PRIMARY KEY ("org_id", "cap_id", "window_key", "threshold_kind")
      )
    `);

    await q.query(`
      CREATE TABLE "webhook_deliveries" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
        "event_id" varchar(200) NOT NULL,
        "event_type" varchar(64) NOT NULL,
        "url" text NOT NULL,
        "payload" jsonb NOT NULL,
        "status" varchar(16) NOT NULL,
        "http_status" integer,
        "latency_ms" integer,
        "attempts" integer NOT NULL DEFAULT 1,
        "error_message" text,
        "delivered_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE INDEX "webhook_deliveries_org_created_idx" ON "webhook_deliveries" ("org_id", "created_at" DESC, "id" DESC)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "webhook_deliveries_org_created_idx"`);
    await q.query(`DROP TABLE "webhook_deliveries"`);
    await q.query(`DROP TABLE "meter_alert_state"`);
    await q.query(`ALTER TABLE "org_meter_caps" DROP COLUMN "enforce_hard_cap"`);
    await q.query(`ALTER TABLE "org_meter_caps" DROP COLUMN "threshold_percents"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN "alert_event_filter"`);
  }
}
