import { MigrationInterface, QueryRunner } from 'typeorm';

export class AiSettings1700000000006 implements MigrationInterface {
  name = 'AiSettings1700000000006';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "ai_settings" (
        "id" smallint PRIMARY KEY DEFAULT 1,
        "enabled" boolean NOT NULL DEFAULT false,
        "provider" varchar(32),
        "model" varchar(128),
        "api_key_enc" text,
        "base_url" text,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ai_settings_singleton_chk" CHECK ("id" = 1)
      )
    `);
    await q.query(`
      INSERT INTO "ai_settings" ("id", "enabled")
      VALUES (1, false)
      ON CONFLICT ("id") DO NOTHING
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "ai_settings"`);
  }
}
