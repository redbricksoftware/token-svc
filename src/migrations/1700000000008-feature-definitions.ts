import { MigrationInterface, QueryRunner } from 'typeorm';

export class FeatureDefinitions1700000000008 implements MigrationInterface {
  name = 'FeatureDefinitions1700000000008';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "feature_definitions" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "key" varchar(64) NOT NULL UNIQUE,
        "name" varchar(160) NOT NULL,
        "description" text NULL,
        "value_type" varchar(32) NOT NULL,
        "options" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "default_value" jsonb NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "feature_definitions"`);
  }
}
