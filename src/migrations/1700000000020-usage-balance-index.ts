import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Every credit check sums the usage of the period. With the two columns it reads in the index,
 * and the one that the row level security policy reads, Postgres need not fetch each event from the table. The index it replaces has the same keys.
 */
export class UsageBalanceIndex1700000000020 implements MigrationInterface {
  name = 'UsageBalanceIndex1700000000020';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX "usage_events_org_time_credits_idx" ON "usage_events" ("org_id", "occurred_at") INCLUDE ("credits_charged_micro", "admitted_at", "billing_org_id")`);
    await q.query(`DROP INDEX "usage_events_org_time_idx"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX "usage_events_org_time_idx" ON "usage_events" ("org_id", "occurred_at")`);
    await q.query(`DROP INDEX "usage_events_org_time_credits_idx"`);
  }
}
