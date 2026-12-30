import { MigrationInterface, QueryRunner } from 'typeorm';

/** For the sweep that looks every five minutes for credit alerts that were not delivered. */
export class UndeliveredAlertsIndex1700000000021 implements MigrationInterface {
  name = 'UndeliveredAlertsIndex1700000000021';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX "credit_alert_state_undelivered_idx" ON "credit_alert_state" ("fired_at") WHERE "delivered_at" IS NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "credit_alert_state_undelivered_idx"`);
  }
}
