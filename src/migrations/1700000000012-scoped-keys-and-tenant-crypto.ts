import { MigrationInterface, QueryRunner } from 'typeorm';

export class ScopedKeysAndTenantCrypto1700000000012 implements MigrationInterface {
  name = 'ScopedKeysAndTenantCrypto1700000000012';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "api_key_class" AS ENUM ('org_runtime', 'org_admin', 'platform_ops')`);
    await q.query(`CREATE TYPE "api_key_scope_mode" AS ENUM ('single_org', 'org_subtree', 'platform')`);

    await q.query(`ALTER TABLE "api_keys" ADD COLUMN "key_class" "api_key_class" NOT NULL DEFAULT 'org_runtime'`);
    await q.query(`ALTER TABLE "api_keys" ADD COLUMN "scope_mode" "api_key_scope_mode" NOT NULL DEFAULT 'single_org'`);
    await q.query(`ALTER TABLE "api_keys" ADD COLUMN "permissions" text[] NOT NULL DEFAULT '{}'`);
    await q.query(`ALTER TABLE "api_keys" ADD COLUMN "expires_at" timestamptz NULL`);

    // Backfill existing admin keys with platform_ops class + full permissions for zero-downtime upgrade.
    await q.query(`
      UPDATE "api_keys"
      SET "key_class" = 'platform_ops',
          "scope_mode" = 'platform',
          "permissions" = ARRAY[
            'usage:write', 'usage:read', 'meters:write', 'meters:read',
            'credit:reserve', 'credit:read', 'entitlements:read',
            'org:manage', 'org:keys:manage', 'org:caps:write', 'org:webhooks:write',
            'org:exports:read', 'org:children:manage', 'org:crypto:manage',
            'catalog:write', 'plans:write', 'orgs:provision',
            'billing:submit', 'billing:read', 'recon:read',
            'ai:settings:write', 'platform:keys:manage'
          ]::text[]
      WHERE "scope" = 'admin' AND cardinality("permissions") = 0
    `);

    // Backfill existing org keys with org_runtime permissions.
    await q.query(`
      UPDATE "api_keys"
      SET "key_class" = 'org_runtime',
          "scope_mode" = 'single_org',
          "permissions" = ARRAY[
            'usage:write', 'usage:read', 'meters:write', 'meters:read',
            'credit:reserve', 'credit:read', 'entitlements:read'
          ]::text[]
      WHERE "scope" = 'org' AND cardinality("permissions") = 0
    `);

    // Per-tenant DEK storage for envelope encryption (AES-256-GCM wrapped by KEK).
    await q.query(`
      CREATE TABLE "org_encryption_keys" (
        "org_id" uuid PRIMARY KEY REFERENCES "organizations"("id") ON DELETE CASCADE,
        "key_version" integer NOT NULL DEFAULT 1,
        "wrapped_dek" bytea NOT NULL,
        "kek_id" text NOT NULL,
        "status" text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'rotated', 'shredded')),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "rotated_at" timestamptz NULL
      )
    `);

    await q.query(`ALTER TABLE "organizations" ADD COLUMN "alert_webhook_secret_enc" bytea NULL`);
    await q.query(`ALTER TABLE "organizations" ADD COLUMN "billing_webhook_secret_enc" bytea NULL`);
    await q.query(`ALTER TABLE "billing_targets" ADD COLUMN "config_enc" bytea NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "billing_targets" DROP COLUMN IF EXISTS "config_enc"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "billing_webhook_secret_enc"`);
    await q.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "alert_webhook_secret_enc"`);
    await q.query(`DROP TABLE IF EXISTS "org_encryption_keys"`);

    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "expires_at"`);
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "permissions"`);
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "scope_mode"`);
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "key_class"`);
    await q.query(`DROP TYPE IF EXISTS "api_key_scope_mode"`);
    await q.query(`DROP TYPE IF EXISTS "api_key_class"`);
  }
}
