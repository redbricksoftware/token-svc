import { MigrationInterface, QueryRunner } from 'typeorm';

export class SubmissionIdempotencyAndVoidAudit1700000000010 implements MigrationInterface {
  name = 'SubmissionIdempotencyAndVoidAudit1700000000010';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "billing_submissions" ADD COLUMN IF NOT EXISTS "idempotency_key" varchar(200) NULL;`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "billing_submissions_target_idem_uniq" ON "billing_submissions" ("target_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;`,
    );
    await q.query(`ALTER TABLE "meter_events" ADD COLUMN IF NOT EXISTS "voided_by" varchar(200) NULL;`);
    await q.query(`ALTER TABLE "meter_events" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz NULL;`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "meter_events" DROP COLUMN IF EXISTS "voided_at";`);
    await q.query(`ALTER TABLE "meter_events" DROP COLUMN IF EXISTS "voided_by";`);
    await q.query(`DROP INDEX IF EXISTS "billing_submissions_target_idem_uniq";`);
    await q.query(`ALTER TABLE "billing_submissions" DROP COLUMN IF EXISTS "idempotency_key";`);
  }
}
