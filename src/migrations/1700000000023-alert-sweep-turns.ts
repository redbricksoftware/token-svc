import { MigrationInterface, QueryRunner } from 'typeorm';

/** When a sweep last took an undelivered alert, so that they take turns; and an index for the sweep of meter alerts. */
export class AlertSweepTurns1700000000023 implements MigrationInterface {
  name = 'AlertSweepTurns1700000000023';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "credit_alert_state" ADD COLUMN "swept_at" timestamptz`);
    await q.query(`ALTER TABLE "meter_alert_state" ADD COLUMN "swept_at" timestamptz`);
    await q.query(`CREATE INDEX "meter_alert_state_undelivered_idx" ON "meter_alert_state" ("fired_at") WHERE "delivered_at" IS NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "meter_alert_state_undelivered_idx"`);
    await q.query(`ALTER TABLE "meter_alert_state" DROP COLUMN "swept_at"`);
    await q.query(`ALTER TABLE "credit_alert_state" DROP COLUMN "swept_at"`);
  }
}
