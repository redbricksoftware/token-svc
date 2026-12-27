import { MigrationInterface, QueryRunner } from 'typeorm';

export class ConfigDrafts1700000000015 implements MigrationInterface {
  name = 'ConfigDrafts1700000000015';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "config_draft_kind" AS ENUM ('PLATFORM_SETUP', 'ORG_DEAL');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "config_draft_status" AS ENUM ('DRAFT', 'APPLIED', 'DISCARDED');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "config_drafts" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "kind" "config_draft_kind" NOT NULL,
        "status" "config_draft_status" NOT NULL DEFAULT 'DRAFT',
        "title" varchar(200) NOT NULL,
        "description" text NULL,
        "source_summary" text NULL,
        "org_id" uuid NULL REFERENCES "organizations"("id") ON DELETE SET NULL,
        "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "applied_summary" jsonb NULL,
        "created_by" varchar(128) NULL,
        "updated_by" varchar(128) NULL,
        "applied_by" varchar(128) NULL,
        "applied_at" timestamptz NULL,
        "discarded_at" timestamptz NULL,
        "revision" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q.query(
      `CREATE INDEX IF NOT EXISTS "config_drafts_status_updated_idx" ON "config_drafts" ("status", "updated_at" DESC)`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "config_drafts_org_idx" ON "config_drafts" ("org_id") WHERE "org_id" IS NOT NULL`,
    );

    await q.query(`ALTER TABLE "config_drafts" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "config_drafts" FORCE ROW LEVEL SECURITY`);
    await q.query(`DROP POLICY IF EXISTS "config_drafts_admin_only" ON "config_drafts"`);
    await q.query(`
      CREATE POLICY "config_drafts_admin_only" ON "config_drafts"
      FOR ALL
      USING (app_rls_is_admin())
      WITH CHECK (app_rls_is_admin())
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "config_drafts"`);
    await q.query(`DROP TYPE IF EXISTS "config_draft_status"`);
    await q.query(`DROP TYPE IF EXISTS "config_draft_kind"`);
  }
}
