import { MigrationInterface, QueryRunner } from 'typeorm';

/** Who already has the email of an alert, so that a retry for one address does not mail the others again. */
export class AlertEmailedTo1700000000018 implements MigrationInterface {
  name = 'AlertEmailedTo1700000000018';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "credit_alert_state" ADD COLUMN "emailed_to" text[] NOT NULL DEFAULT '{}'`);
    await q.query(`ALTER TABLE "meter_alert_state" ADD COLUMN "emailed_to" text[] NOT NULL DEFAULT '{}'`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "meter_alert_state" DROP COLUMN "emailed_to"`);
    await q.query(`ALTER TABLE "credit_alert_state" DROP COLUMN "emailed_to"`);
  }
}
